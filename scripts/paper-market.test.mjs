import assert from "node:assert/strict";
import test from "node:test";
import { holdingKey } from "../lib/paperAgentRules.ts";
import { BinanceApiError } from "../lib/binanceRequest.ts";
import { changePercent, chooseList, LEVERAGED_TICKERS, PaperMarket } from "../services/paperMarket.ts";

const USDT = "0x55d398326f99059fF775485246999027B3197955";
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const address = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const asset = (n, ticker, overrides = {}) => ({
  tokenContractAddress: address(n), underlyingTicker: ticker, platformId: "bstock", tokenName: `${ticker} Corp`,
  referencePrice: "100", statusInfo: { openState: true, marketStatus: null }, ...overrides,
});
const route = (params, toTokenAmount, overrides = {}) => ({
  binanceChainId: "56", fromTokenAmount: params.amount, toTokenAmount,
  fromToken: { tokenContractAddress: params.fromTokenAddress, decimal: "18" },
  toToken: { tokenContractAddress: params.toTokenAddress, decimal: "18" }, ...overrides,
});
/** 100 USDT buys one token; selling it returns `back` USDT. */
function fakeGet({ assets = [], back = () => 99.9, calls = [] } = {}) {
  return async (path, params) => {
    if (path.endsWith("/rwa/tokens")) return { code: 0, data: assets };
    calls.push(params);
    const buying = params.fromTokenAddress === USDT;
    const token = buying ? params.toTokenAddress : params.fromTokenAddress;
    const result = back(token, buying);
    if (result instanceof Error) throw result;
    return { code: 0, data: [route(params, buying ? "1000000000000000000" : `${Math.round(result * 1e6)}000000000000`)] };
  };
}
const refusal = (code) => new BinanceApiError("refused", code, 200);
const market = (options) => new PaperMarket(fakeGet(options), () => NOW);
const candidate = (n, ticker, returned, overrides = {}) => ({
  token: address(n), ticker, issuer: "bstock", lastTestedAt: 1, returnedMicros: returned === null ? null : BigInt(Math.round(returned * 1e6)), listed: false, ...overrides,
});

test("converts 18-decimal USDT to micros and keeps token base units", async () => {
  const buy = await market().quote("BUY", address(1), 100_000_000n);
  assert.deepEqual(buy, { direction: "BUY", token: address(1), amountIn: 100_000_000n, amountOut: 10n ** 18n, tokenDecimals: 18, fetchedAt: NOW });
  const sell = await market().quote("SELL", address(1), 10n ** 18n);
  assert.equal(sell.amountOut, 99_900_000n);
  assert.equal(sell.amountIn, 10n ** 18n);
});

test("picks the route with the largest output using BigInt", async () => {
  const get = async (_path, params) => ({ data: [route(params, "9007199254740993000"), route(params, "9007199254740993001"), route(params, "9007199254740992999")] });
  assert.equal((await new PaperMarket(get, () => NOW).quote("BUY", address(1), 1n)).amountOut, 9007199254740993001n);
});

test("rejects a route for the wrong chain, token or amount", async () => {
  for (const wrong of [{ binanceChainId: "1" }, { fromTokenAmount: "5" }, { toToken: { tokenContractAddress: address(9), decimal: "18" } }]) {
    const get = async (_path, params) => ({ data: [route(params, "1", wrong)] });
    await assert.rejects(new PaperMarket(get, () => NOW).quote("BUY", address(1), 1n), /unexpected/i);
  }
});

test("returns null when there is no liquidity and throws for other errors", async () => {
  for (const code of [40374, 40367]) assert.equal(await market({ back: () => refusal(code) }).quote("BUY", address(1), 1n), null);
  await assert.rejects(market({ back: () => refusal(42900) }).quote("BUY", address(1), 1n), (error) => error.code === 42900);
});

test("tests 40 candidates, oldest first, alternating issuers between equals", async () => {
  const assets = [
    ...Array.from({ length: 50 }, (_, i) => asset(i + 1, `O${i}`, { platformId: "ondo" })),
    ...Array.from({ length: 50 }, (_, i) => asset(i + 101, `B${i}`)),
  ];
  const known = [candidate(1, "O0", 99.9, { issuer: "ondo", lastTestedAt: 5 })];
  const result = await market().testCandidates(assets, known);
  const tested = result.filter((row) => row.lastTestedAt === NOW);
  assert.equal(result.length, 100);
  assert.equal(tested.length, 40);
  assert.equal(tested.filter((row) => row.issuer === "ondo").length, 20);
  assert.equal(result.find((row) => row.token === address(1)).lastTestedAt, 5, "already tested, so it waits behind untested ones");
});

test("a refused candidate keeps its earlier result and goes to the back of the queue", async () => {
  const [row] = await market({ back: () => refusal(42900) }).testCandidates([asset(1, "AAA")], [candidate(1, "AAA", 99.9, { listed: true })]);
  assert.equal(row.returnedMicros, 99_900_000n);
  assert.equal(row.lastTestedAt, NOW);
  assert.equal(row.listed, true);
});

test("a candidate with no liquidity in either direction fails the cost test", async () => {
  for (const back of [() => refusal(40374), (_token, buying) => (buying ? 100 : refusal(40374))]) {
    const [row] = await market({ back }).testCandidates([asset(1, "AAA")], []);
    assert.equal(row.returnedMicros, null);
  }
});

test("tokens worth less than the 5 USDT minimum to sell back replace an earlier pass", async () => {
  const back = (_token, buying) => (buying ? 100 : refusal(40375));
  const [row] = await market({ back }).testCandidates([asset(1, "AAA")], [candidate(1, "AAA", 99.9)]);
  assert.equal(row.returnedMicros, null);
});

test("lists tokens returning at least 99 of 100 USDT, cheapest first, at most 20, one per ticker", () => {
  const list = chooseList([
    candidate(1, "AAA", 99), candidate(2, "BBB", 98.99), candidate(3, "CCC", 99.9), candidate(4, "CCC", 99.8, { issuer: "ondo" }), candidate(5, "DDD", null),
  ]);
  assert.deepEqual(list, [address(3), address(1)]);
  assert.equal(chooseList(Array.from({ length: 30 }, (_, i) => candidate(i + 1, `T${i}`, 99.5))).length, 20);
});

test("keeps a listed token that still passes ahead of a cheaper newcomer", () => {
  const listed = Array.from({ length: 20 }, (_, i) => candidate(i + 1, `T${i}`, 99.1, { listed: true }));
  const list = chooseList([candidate(99, "NEW", 99.99), ...listed]);
  assert.equal(list.includes(address(99)), false);
  assert.equal(chooseList([candidate(99, "NEW", 99.99), ...listed.slice(1), candidate(1, "T0", 98, { listed: true })]).includes(address(99)), true);
});

test("excludes leveraged funds by ticker and by name", async () => {
  for (const ticker of ["TQQQ", "SQQQ", "PSQ", "SOXL", "SOXS", "UPRO", "SPXU", "TNA", "TZA"]) assert.ok(LEVERAGED_TICKERS.has(ticker));
  const assets = [asset(1, "TQQQ", { tokenName: "ProShares UltraPro QQQ" }), asset(2, "XYZ", { tokenName: "XYZ 2x Long" }), asset(3, "NVDA")];
  assert.deepEqual((await market({ assets }).loadAssets()).map((row) => row.underlyingTicker), ["NVDA"]);
});

test("a catalogue with an unexpected shape is an error, not an empty market", async () => {
  await assert.rejects(new PaperMarket(async () => ({ data: "x" }), () => NOW).loadAssets(), /catalogue/i);
});

test("tradable only when the market is open and not paused or closed", async () => {
  const states = [
    [{ openState: true, marketStatus: null }, true], [{ openState: true, marketStatus: "premarket" }, true],
    [{ openState: false, marketStatus: "premarket" }, false], [{ openState: true, marketStatus: "Paused" }, false],
    [{ openState: true, marketStatus: "closed" }, false], [undefined, false],
  ];
  for (const [statusInfo, expected] of states) {
    const [row] = await market().snapshot([asset(1, "AAA", { statusInfo })], [address(1)], new Map());
    assert.equal(row.tradable, expected, JSON.stringify(statusInfo));
  }
});

test("a snapshot holds buy, sell and reference prices and the facts agents use", async () => {
  const history = new Map([[address(1), [{ observedAt: NOW - 24 * HOUR, sellPriceMicros: 111_000_000n }]]]);
  const [row] = await market().snapshot([asset(1, "AAA", { referencePrice: "102" })], [address(1)], history);
  assert.equal(row.buyPriceMicros, 100_000_000n);
  assert.equal(row.sellPriceMicros, 99_900_000n);
  assert.equal(row.referencePriceMicros, 102_000_000n);
  assert.deepEqual(row.facts, { change24hPercent: -10, change7dPercent: null, gapPercent: -2.06, roundTripCostPercent: 0.1 });
});

test("24h change needs a point within 1 hour of 24 hours ago, and 7 days within 6 hours", () => {
  const at = (age) => [{ observedAt: NOW - age, sellPriceMicros: 100n }];
  const day = (age) => changePercent(at(age), 110n, NOW, 24 * HOUR, HOUR);
  assert.deepEqual([day(23 * HOUR), day(25 * HOUR), day(23 * HOUR - 1), day(25 * HOUR + 1)], [10, 10, null, null]);
  assert.equal(changePercent([], 110n, NOW, 24 * HOUR, HOUR), null);
  const nearest = [{ observedAt: NOW - 24.5 * HOUR, sellPriceMicros: 50n }, { observedAt: NOW - 24 * HOUR, sellPriceMicros: 100n }];
  assert.equal(changePercent(nearest, 110n, NOW, 24 * HOUR, HOUR), 10);
});

test("a token that is refused, has no buyer, or is priced far from its reference is left out, not priced at zero", async () => {
  const back = (token, buying) => token === address(1) ? refusal(42900)
    : token === address(2) && !buying ? refusal(40374)
      : token === address(3) ? 7.78 : 99.9;
  const assets = [1, 2, 3, 4].map((n) => asset(n, `T${n}`));
  const rows = await market({ back }).snapshot(assets, assets.map((row) => row.tokenContractAddress), new Map());
  assert.deepEqual(rows.map((row) => row.ticker), ["T4"]);
});

test("a stock that can never be priced fails the cost test instead of holding a list place", async () => {
  const assets = [asset(1, "NOREF", { referencePrice: null }), asset(2, "FAR", { referencePrice: "200" }), asset(3, "GOOD")];
  const known = [candidate(1, "NOREF", 99.9, { listed: true }), candidate(2, "FAR", 99.9, { listed: true })];
  const rows = await market().testCandidates(assets, known);
  assert.deepEqual(chooseList(rows), [address(3)]);
});

test("a stock that loses its reference price leaves the list without waiting for its turn to be tested", async () => {
  const assets = Array.from({ length: 45 }, (_, i) => asset(i + 1, `T${i + 1}`, i === 44 ? { referencePrice: null } : {}));
  const rows = await market().testCandidates(assets, [candidate(45, "T45", 99.9, { listed: true, lastTestedAt: NOW })]);
  assert.equal(rows.find((row) => row.ticker === "T45").returnedMicros, null);
});

test("the same token listed twice in the catalogue counts once", async () => {
  const mixed = `0x${"Ab".repeat(20)}`;
  const assets = [asset(1, "AAA", { tokenContractAddress: mixed }), asset(1, "AAA", { tokenContractAddress: mixed.toLowerCase() })];
  assert.equal((await market({ assets }).loadAssets()).length, 1);
});

test("a holding is valued by a quote for its whole amount, even when nobody sells the stock any more", async () => {
  const calls = [];
  const back = (_token, buying) => (buying ? refusal(40374) : 450);
  const quantity = 5n * 10n ** 18n;
  const holding = { token: address(1), quantity, ticker: "AAA" };
  const values = await market({ back, calls }).valueHoldings([asset(1, "AAA")], [holding, holding]);
  assert.deepEqual([...values], [[holdingKey(address(1), quantity), { valueMicros: 450_000_000n, observedAt: NOW }]]);
  assert.deepEqual(calls.map((call) => call.amount), [quantity.toString()], "one request for equal holdings");
});

test("a holding is not valued from a broken, refused or missing price", async () => {
  const holding = (n) => ({ token: address(n), quantity: 10n ** 18n, ticker: `T${n}` });
  const back = (token) => token === address(1) ? 7.78 : token === address(2) ? refusal(42900) : token === address(3) ? refusal(40374) : 99.9;
  const assets = [1, 2, 3].map((n) => asset(n, `T${n}`)).concat(asset(4, "T4", { referencePrice: null }));
  assert.equal((await market({ back }).valueHoldings(assets, [1, 2, 3, 4, 5].map(holding))).size, 0);
});

test("a slow catalogue is asked for again, three times at most", async () => {
  const flaky = (failures) => {
    let calls = 0;
    const get = async (...args) => { calls += 1; if (calls <= failures) throw new Error("timeout"); return fakeGet({ assets: [asset(1, "AAA")] })(...args); };
    return { market: new PaperMarket(get, () => NOW), calls: () => calls };
  };
  assert.equal((await flaky(2).market.loadAssets()).length, 1);
  const down = flaky(9);
  await assert.rejects(down.market.loadAssets(), /timeout/);
  assert.equal(down.calls(), 3);
});
