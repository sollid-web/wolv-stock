import assert from "node:assert/strict";
import test from "node:test";
import { accountValue, holdingKey, planOrders, revalue } from "../lib/paperAgentRules.ts";

const USD = 1_000_000n;
const ONE = 10n ** 18n;
const NOW = 5_000_000;
const A = "0x000000000000000000000000000000000000000A";
const B = "0x000000000000000000000000000000000000000b";
const C = "0x000000000000000000000000000000000000000c";

const agent = (overrides = {}) => ({
  id: "a1", publicName: "House", ownerAddress: null, style: "GAP_FINDER", risk: "BALANCED", status: "ACTIVE",
  allowedTokens: null, cashMicros: 10_000n * USD, dayUtc: "2026-12-30", dayStartValueMicros: 10_000n * USD, version: 1, ...overrides,
});
const snap = (token, ticker, overrides = {}) => ({
  token, ticker, tokenDecimals: 18, tradable: true, buyPriceMicros: 100n * USD, sellPriceMicros: 100n * USD,
  referencePriceMicros: 100n * USD, facts: { change24hPercent: 0, change7dPercent: 0, gapPercent: -1, roundTripCostPercent: 0.1 }, observedAt: NOW, ...overrides,
});
const view = (token, action = "BUY", confidence = 5) => ({ token, action, confidence, reason: `${action} reason`, facts: ["gapPercent"] });
/** A holding worth `value` USDT that cost `cost`. */
const held = (token, ticker, value, cost = value) => ({
  token, ticker, tokenDecimals: 18, quantity: BigInt(value) * ONE / 100n, costMicros: BigInt(cost) * USD, lastValueMicros: BigInt(value) * USD, valuedAt: NOW,
});
const plan = (overrides = {}) => planOrders({
  agent: agent(), positions: [], snapshots: [snap(A, "AAA")], views: [view(A)], ordersToday: 0, now: NOW, ...overrides,
});
const buys = (result) => result.orders.filter((order) => order.direction === "BUY");
const sells = (result) => result.orders.filter((order) => order.direction === "SELL");

test("sizes a buy at 3, 5 and 10 percent by risk level", () => {
  const size = (risk) => buys(plan({ agent: agent({ risk }) }))[0].amountIn;
  assert.deepEqual(["CAREFUL", "BALANCED", "BOLD"].map(size), [300n * USD, 500n * USD, 1000n * USD]);
});

test("shrinks a buy to the room left in one stock", () => {
  const result = plan({ agent: agent({ cashMicros: 8_200n * USD }), positions: [held(A, "AAA", 1800)] });
  assert.equal(buys(result)[0].amountIn, 200n * USD);
});

test("shrinks a buy to cash less the network cost", () => {
  const result = plan({ agent: agent({ cashMicros: 100n * USD }), positions: [held(B, "BBB", 9900)] });
  assert.equal(buys(result)[0].amountIn, 99_900_000n);
});

test("skips a buy under 10 USDT", () => {
  const enough = plan({ agent: agent({ cashMicros: 10_100_000n }), positions: [held(B, "BBB", 9900)] });
  const short = plan({ agent: agent({ cashMicros: 10_099_999n }), positions: [held(B, "BBB", 9900)] });
  assert.equal(buys(enough)[0].amountIn, 10n * USD);
  assert.equal(buys(short).length, 0);
  assert.match(short.summary, /not enough cash/i);
});

test("needs confidence 4 for Careful and 3 for Balanced", () => {
  const count = (risk, confidence) => buys(plan({ agent: agent({ risk }), views: [view(A, "BUY", confidence)] })).length;
  assert.deepEqual([count("CAREFUL", 3), count("CAREFUL", 4), count("BALANCED", 2), count("BALANCED", 3)], [0, 1, 0, 1]);
});

test("picks the most confident buy, then the cheapest to trade, then by ticker", () => {
  const cost = (roundTripCostPercent) => ({ facts: { change24hPercent: 0, change7dPercent: 0, gapPercent: -1, roundTripCostPercent } });
  const pick = (snapshots, views) => buys(plan({ snapshots, views })).map((order) => order.ticker);
  assert.deepEqual(pick([snap(A, "AAA"), snap(B, "BBB")], [view(A, "BUY", 4), view(B, "BUY", 5)]), ["BBB"]);
  assert.deepEqual(pick([snap(A, "AAA", cost(0.5)), snap(B, "BBB", cost(0.1))], [view(A), view(B)]), ["BBB"]);
  assert.deepEqual(pick([snap(B, "BBB"), snap(A, "AAA")], [view(B), view(A)]), ["AAA"]);
});

test("moves on to the next stock when the best one is already full", () => {
  const result = plan({
    agent: agent({ cashMicros: 8_000n * USD }), positions: [held(A, "AAA", 2000)],
    snapshots: [snap(A, "AAA"), snap(B, "BBB")], views: [view(A, "BUY", 5), view(B, "BUY", 4)],
  });
  assert.deepEqual(buys(result).map((order) => order.ticker), ["BBB"]);
});

test("sells the whole holding on a SELL view at or above the minimum confidence", () => {
  const position = held(A, "AAA", 500);
  const at = (confidence) => sells(plan({ positions: [position], views: [view(A, "SELL", confidence)] }));
  assert.equal(at(3)[0].amountIn, position.quantity);
  assert.equal(at(3)[0].cause, "VIEW");
  assert.equal(at(2).length, 0);
});

test("sells at an 8% loss for Balanced, not at 7.99%", () => {
  const at = (lastValueMicros) => sells(plan({ positions: [{ ...held(A, "AAA", 1000), lastValueMicros }], views: [] }));
  assert.equal(at(920_000_000n)[0].cause, "LOSS_LIMIT");
  assert.equal(at(920_100_000n).length, 0);
});

test("loss-limit sells still run with no views, after 10 orders, and after the daily loss", () => {
  const positions = [held(A, "AAA", 500, 1000)];
  for (const extra of [{ views: null }, { ordersToday: 10 }, { agent: agent({ cashMicros: 1_000n * USD }) }]) {
    assert.equal(sells(plan({ positions, ...extra }))[0]?.cause, "LOSS_LIMIT");
  }
});

test("no buy after 10 orders today, counting sells made in this cycle", () => {
  assert.equal(buys(plan({ ordersToday: 9 })).length, 1);
  const full = plan({ ordersToday: 10 });
  assert.equal(full.orders.length, 0);
  assert.match(full.summary, /10 orders/);
  const selling = plan({ ordersToday: 9, positions: [held(B, "BBB", 500)], snapshots: [snap(A, "AAA"), snap(B, "BBB")], views: [view(A), view(B, "SELL")] });
  assert.deepEqual(selling.orders.map((order) => order.direction), ["SELL"]);
});

test("no buy after a 5% daily loss", () => {
  assert.equal(buys(plan({ agent: agent({ cashMicros: 9_501n * USD }) })).length, 1);
  const stopped = plan({ agent: agent({ cashMicros: 9_500n * USD }) });
  assert.equal(buys(stopped).length, 0);
  assert.match(stopped.summary, /5%/);
});

test("no buy when the market is not tradable", () => {
  const result = plan({ snapshots: [snap(A, "AAA", { tradable: false })] });
  assert.equal(result.orders.length, 0);
  assert.match(result.summary, /closed or paused/i);
});

test("no buy outside the allowed stocks, compared without regard to case", () => {
  assert.equal(buys(plan({ agent: agent({ allowedTokens: [B] }) })).length, 0);
  assert.equal(buys(plan({ agent: agent({ allowedTokens: [A.toLowerCase()] }) })).length, 1);
});

test("no buy and sell of the same stock in one cycle", () => {
  const result = plan({ positions: [held(A, "AAA", 500, 1000)], views: [view(A, "BUY", 5)] });
  assert.deepEqual(result.orders.map((order) => order.direction), ["SELL"]);
  assert.equal(buys(plan({ soldTickers: ["aaa"] })).length, 0);
});

test("paused agents do nothing, including loss-limit sells", () => {
  for (const status of ["PAUSED", "RETIRED"]) {
    assert.equal(plan({ agent: agent({ status }), positions: [held(A, "AAA", 500, 1000)] }).orders.length, 0);
  }
});

test("stopping agents sell everything and never buy", () => {
  const result = plan({ agent: agent({ status: "STOPPING" }), ordersToday: 10, positions: [held(A, "AAA", 500), held(B, "BBB", 500)], views: [view(C)] });
  assert.deepEqual(result.orders.map((order) => [order.direction, order.ticker, order.cause]), [["SELL", "AAA", "STOP"], ["SELL", "BBB", "STOP"]]);
});

test("values each holding by its own sell quote; with none they keep the last value and its time", () => {
  const old = { ...held(B, "BBB", 700), valuedAt: 1 };
  const [fresh, kept] = revalue([held(A, "AAA", 500), old], new Map([[holdingKey(A, 5n * ONE), { valueMicros: 450n * USD, observedAt: NOW }]]));
  assert.equal(fresh.lastValueMicros, 450n * USD);
  assert.equal(fresh.valuedAt, NOW);
  assert.deepEqual(kept, old);
  assert.equal(accountValue(agent({ cashMicros: USD }), [fresh, kept]), 1_151n * USD);
});

test("without views it explains itself and does not buy", () => {
  const result = plan({ views: null });
  assert.equal(result.orders.length, 0);
  assert.equal(result.summary, "Could not form a view this time, so no new buys.");
});

test("waiting is explained", () => {
  assert.match(plan({ views: [view(A, "WAIT", 1)] }).summary, /nothing looked good enough/i);
});

test("the per-stock limit counts every issuer's token for that stock", () => {
  const other = { positions: [held(A, "NVDA", 2000)], snapshots: [snap(A, "NVDA"), snap(B, "nvda")], views: [view(B)] };
  assert.equal(buys(plan({ agent: agent({ cashMicros: 8_000n * USD }), ...other })).length, 0);
});

test("a stock sold this cycle is not bought back through another issuer", () => {
  const result = plan({
    agent: agent({ cashMicros: 9_000n * USD }), positions: [held(A, "NVDA", 900, 1000)],
    snapshots: [snap(A, "NVDA"), snap(B, "NVDA")], views: [view(B)],
  });
  assert.deepEqual(result.orders.map((order) => order.direction), ["SELL"]);
});
