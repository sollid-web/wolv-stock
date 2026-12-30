import assert from "node:assert/strict";
import test from "node:test";
import { holdingKey } from "../lib/paperAgentRules.ts";
import { runCycle } from "../services/paperCycle.ts";

const USD = 1_000_000n;
const ONE = 10n ** 18n;
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 12, 0);
const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;

const agent = (overrides = {}) => ({
  id: "gap", publicName: "Gap", ownerAddress: null, style: "GAP_FINDER", risk: "BALANCED", status: "ACTIVE", allowedTokens: null,
  cashMicros: 10_000n * USD, dayUtc: "2026-12-30", dayStartValueMicros: 10_000n * USD, version: 1, ...overrides,
});
const holding = (token, ticker, value, cost = value) => ({
  token, ticker, tokenDecimals: 18, quantity: BigInt(value) * ONE / 100n, costMicros: BigInt(cost) * USD, lastValueMicros: BigInt(value) * USD, valuedAt: 1,
});
const view = (token, action, confidence = 5) => ({ token, action, confidence, reason: `${action} because of the gap`, facts: ["gapPercent"] });

/** Follows the PaperStore contract in memory, including versioned saves and slot leases. */
class MemoryStore {
  slots = new Map(); candidates = []; snapshots = []; views = new Map(); decisions = []; accounts = new Map();
  constructor(...accounts) { for (const account of accounts) this.accounts.set(account.agent.id, { positions: [], ordersToday: 0, ...account }); }
  async claimSlot(slot, workerId, now) {
    const row = this.slots.get(slot);
    if (row && (row.outcome || row.leaseUntil > now)) return null;
    this.slots.set(slot, { workerId, leaseUntil: now + 5 * MINUTE, outcome: null });
    return { scanId: `scan-${slot}` };
  }
  async completeSlot(scanId, _workerId, outcome) { this.slots.get(Number(scanId.slice(5))).outcome = outcome; }
  async loadCandidates() { return this.candidates; }
  async saveCandidates(rows) { this.candidates = rows; }
  async loadHistory() { return new Map(); }
  async saveSnapshots(scanId, rows) { this.snapshots.push({ scanId, rows }); }
  async saveViews(scanId, style, views) { this.views.set(`${scanId}:${style}`, { views }); }
  async loadViews(scanId, style) { return this.views.get(`${scanId}:${style}`) ?? null; }
  async listRunnableAgents(scanId, dayUtc) {
    this.askedDay = dayUtc;
    return [...this.accounts.values()].filter((row) => ["ACTIVE", "STOPPING"].includes(row.agent.status) &&
      !this.decisions.some((decision) => decision.scanId === scanId && decision.agent.id === row.agent.id));
  }
  async commitDecision(decision) {
    const row = this.accounts.get(decision.agent.id);
    if (row.agent.version !== decision.agent.version || row.agent.status !== decision.agent.status) return false;
    this.decisions.push(decision);
    row.agent = { ...row.agent, cashMicros: decision.cashMicros, status: decision.status, dayUtc: decision.dayUtc, dayStartValueMicros: decision.dayStartValueMicros, version: row.agent.version + 1 };
    row.positions = decision.positions;
    return true;
  }
  async heartbeat() {} async prune() {}
}

/** Two stocks at 100 USDT with no trading cost, unless a test says otherwise. */
class FakeMarket {
  constructor(now, overrides = {}) { this.now = now; this.prices = { [A]: 100n, [B]: 100n }; this.listed = [A]; this.noQuote = new Set(); this.unpriced = new Set(); Object.assign(this, overrides); }
  async loadAssets() { return [{ tokenContractAddress: A, underlyingTicker: "AAA", referencePrice: "100" }, { tokenContractAddress: B, underlyingTicker: "BBB", referencePrice: "100" }]; }
  async testCandidates() { return [[A, "AAA"], [B, "BBB"]].map(([token, ticker]) => ({ token, ticker, issuer: "bstock", lastTestedAt: 1, returnedMicros: this.listed.includes(token) ? 100n * USD : null, listed: false })); }
  async snapshot(_assets, tokens) {
    this.asked = tokens;
    return tokens.filter((token) => !this.unpriced.has(token)).map((token) => ({
      token, ticker: token === A ? "AAA" : "BBB", tokenDecimals: 18, tradable: true,
      buyPriceMicros: this.prices[token] * USD, sellPriceMicros: this.listed.includes(token) ? this.prices[token] * USD : this.prices[token] * USD * 98n / 100n,
      referencePriceMicros: this.prices[token] * USD,
      facts: { change24hPercent: null, change7dPercent: null, gapPercent: -1, roundTripCostPercent: 0 }, observedAt: this.now(),
    }));
  }
  async valueHoldings(_assets, holdings) {
    return new Map(holdings.filter((row) => !this.noQuote.has(row.token)).map((row) =>
      [holdingKey(row.token, row.quantity), { valueMicros: row.quantity * this.prices[row.token] * USD / ONE, observedAt: this.now() }]));
  }
  async quote(direction, token, amountIn) {
    if (this.noQuote.has(token)) return null;
    if (this.fail?.has(token)) throw new Error("socket hang up");
    const amountOut = direction === "BUY" ? amountIn * ONE / (this.prices[token] * USD) : amountIn * this.prices[token] * USD / ONE;
    return { direction, token, amountIn, amountOut, tokenDecimals: 18, fetchedAt: this.now() };
  }
}

function setup(accounts, { market = {}, views = [view(A, "BUY")] } = {}) {
  const clock = { time: START };
  const now = () => clock.time;
  const store = new MemoryStore(...accounts);
  const fakeMarket = new FakeMarket(now, market);
  const asked = [];
  const run = () => runCycle({
    store, market: fakeMarket, now, workerId: "w1",
    views: async (style, snapshots) => { asked.push({ style, tickers: snapshots.map((row) => row.ticker) }); return typeof views === "function" ? views(style) : views; },
  });
  return { clock, store, market: fakeMarket, asked, run };
}

test("buys for a house agent and records quote, view and reason", async () => {
  const { store, run, asked } = setup([{ agent: agent() }]);
  assert.equal(await run(), "RAN");
  const [decision] = store.decisions;
  assert.equal(decision.fills.length, 1);
  assert.equal(decision.fills[0].amountIn, 500n * USD);
  assert.equal(decision.fills[0].quoteAmountOut, 5n * ONE);
  assert.equal(decision.cashMicros, 9_499_900_000n);
  assert.equal(decision.positions[0].quantity, 4_995_000_000_000_000_000n);
  assert.equal(decision.summary, "Bought AAA with 500.00 USDT: BUY because of the gap");
  assert.deepEqual(asked.map((row) => row.style).sort(), ["DIP_BUYER", "GAP_FINDER", "TREND_FOLLOWER"]);
  assert.equal(store.slots.get(START / (15 * MINUTE)).outcome, "DONE");
  assert.equal(await run(), "ALREADY_DONE");
  assert.equal(store.decisions.length, 1);
});

test("records why it did nothing", async () => {
  const { store, run } = setup([{ agent: agent() }], { views: [view(A, "WAIT", 1)] });
  await run();
  assert.equal(store.decisions[0].fills.length, 0);
  assert.equal(store.decisions[0].summary, "Nothing looked good enough to buy.");
});

test("a held stock that left the list is still priced and can be sold, but not bought", async () => {
  const { store, run, market, asked } = setup([{ agent: agent({ cashMicros: 9_500n * USD }), positions: [holding(B, "BBB", 500)] }], { views: [view(B, "SELL")] });
  await run();
  assert.ok(market.asked.includes(B));
  assert.deepEqual(asked[0].tickers, ["AAA", "BBB"]);
  assert.deepEqual(store.decisions[0].fills.map((fill) => [fill.direction, fill.ticker]), [["SELL", "BBB"]]);
  assert.deepEqual(store.decisions[0].positions, []);

  const again = setup([{ agent: agent({ cashMicros: 9_500n * USD }), positions: [holding(B, "BBB", 500)] }], { views: [view(B, "BUY")] });
  await again.run();
  assert.equal(again.store.decisions[0].fills.length, 0);
  assert.equal(again.store.views.values().next().value.views[0].action, "WAIT");
});

test("no liquidity records a missed order, leaves the balance alone and is planned again next cycle", async () => {
  const { store, run, market, clock } = setup([{ agent: agent() }], { market: { noQuote: new Set([A]) } });
  await run();
  assert.equal(store.decisions[0].fills.length, 0);
  assert.equal(store.decisions[0].cashMicros, 10_000n * USD);
  assert.deepEqual(store.decisions[0].missed, ["Wanted to buy AAA, but nobody was offering to trade it."]);
  assert.match(store.decisions[0].summary, /nobody was offering/);
  market.noQuote.clear();
  clock.time += 15 * MINUTE;
  await run();
  assert.equal(store.decisions[1].fills.length, 1);
});

test("a failed quote request is a missed order in plain words", async () => {
  const { store, run } = setup([{ agent: agent() }], { market: { fail: new Set([A]) } });
  await run();
  assert.deepEqual(store.decisions[0].missed, ["Wanted to buy AAA, but its price could not be checked."]);
});

test("no stock data ends the slot as NO_DATA with no decisions", async () => {
  for (const market of [{ loadAssets: async () => { throw new Error("down"); } }, { loadAssets: async () => [] }, { unpriced: new Set([A, B]) }]) {
    const { store, run } = setup([{ agent: agent() }], { market });
    assert.equal(await run(), "NO_DATA");
    assert.equal(store.decisions.length, 0);
    assert.equal([...store.slots.values()][0].outcome, "NO_DATA");
  }
});

test("AI failure still runs loss-limit sells", async () => {
  const { store, run } = setup([{ agent: agent({ cashMicros: 9_000n * USD }), positions: [holding(A, "AAA", 900, 1000)] }], { views: null });
  await run();
  assert.equal(store.decisions[0].fills[0].cause, "LOSS_LIMIT");
  assert.match(store.decisions[0].summary, /^Sold AAA for /);
});

test("cash from a sell can pay for a buy in the same cycle, but never of the same stock", async () => {
  const positions = [holding(A, "AAA", 900, 1000)];
  const same = setup([{ agent: agent({ cashMicros: 0n, dayStartValueMicros: 900n * USD }), positions }]);
  await same.run();
  assert.deepEqual(same.store.decisions[0].fills.map((fill) => fill.direction), ["SELL"]);
  const other = setup([{ agent: agent({ cashMicros: 0n, dayStartValueMicros: 900n * USD }), positions }], { market: { listed: [A, B] }, views: [view(B, "BUY")] });
  await other.run();
  assert.deepEqual(other.store.decisions[0].fills.map((fill) => [fill.direction, fill.ticker]), [["SELL", "AAA"], ["BUY", "BBB"]]);
});

test("a restart mid-cycle reuses saved views and skips agents already decided", async () => {
  const { store, run, clock, asked } = setup([{ agent: agent() }, { agent: agent({ id: "second" }) }]);
  const commit = store.commitDecision.bind(store);
  store.completeSlot = async () => { throw new Error("crashed"); };
  store.commitDecision = async (decision) => decision.agent.id === "second" ? Promise.reject(new Error("crashed")) : commit(decision);
  await assert.rejects(run());
  assert.equal(asked.length, 3);
  clock.time += 5 * MINUTE + 1;
  delete store.completeSlot;
  store.commitDecision = commit;
  assert.equal(await run(), "RAN");
  assert.equal(asked.length, 3, "views were not requested again");
  assert.deepEqual(store.decisions.map((decision) => decision.agent.id), ["gap", "second"]);
});

test("after six hours down, only the current slot runs", async () => {
  const { store, run, clock } = setup([{ agent: agent() }], { views: [view(A, "WAIT")] });
  await run();
  clock.time += 6 * 60 * MINUTE;
  await run();
  assert.equal(await run(), "ALREADY_DONE");
  assert.equal(store.decisions.length, 2);
  assert.equal(store.slots.size, 2);
});

test("one agent failing does not stop the others", async () => {
  const { store, run } = setup([{ agent: agent({ id: "bad" }) }, { agent: agent({ id: "good" }) }]);
  const commit = store.commitDecision.bind(store);
  store.commitDecision = async (decision) => decision.agent.id === "bad" ? Promise.reject(new Error("write failed")) : commit(decision);
  assert.equal(await run(), "RAN");
  assert.deepEqual(store.decisions.map((decision) => decision.agent.id), ["good"]);
});

test("a new UTC day resets the day's starting value; the same day keeps it", async () => {
  const yesterday = setup([{ agent: agent({ cashMicros: 9_000n * USD, dayUtc: "2026-12-29" }) }]);
  await yesterday.run();
  assert.equal(yesterday.store.decisions[0].dayStartValueMicros, 9_000n * USD);
  assert.equal(yesterday.store.decisions[0].dayUtc, "2026-12-30");
  assert.equal(yesterday.store.decisions[0].fills.length, 1);
  assert.equal(yesterday.store.askedDay, "2026-12-30");
  const today = setup([{ agent: agent({ cashMicros: 9_000n * USD }) }]);
  await today.run();
  assert.equal(today.store.decisions[0].dayStartValueMicros, 10_000n * USD);
  assert.equal(today.store.decisions[0].fills.length, 0);
});

test("a stopping agent retires once it holds nothing, and stays STOPPING while a holding has no quote", async () => {
  const { store, run, clock, market } = setup([{ agent: agent({ status: "STOPPING" }), positions: [holding(A, "AAA", 500), holding(B, "BBB", 500)] }], { market: { noQuote: new Set([B]) } });
  await run();
  assert.equal(store.decisions[0].status, "STOPPING");
  assert.deepEqual(store.decisions[0].positions.map((position) => position.ticker), ["BBB"]);
  market.noQuote.clear();
  clock.time += 15 * MINUTE;
  await run();
  assert.equal(store.decisions[1].status, "RETIRED");
  assert.deepEqual(store.decisions[1].positions, []);
});

test("a holding that cannot be priced keeps its last value and is reported when it cannot be sold", async () => {
  const kept = holding(B, "BBB", 500);
  const { store, run } = setup([{ agent: agent({ status: "STOPPING" }), positions: [kept] }], { market: { unpriced: new Set([B]), noQuote: new Set([B]) } });
  await run();
  assert.deepEqual(store.decisions[0].positions, [kept]);
  assert.deepEqual(store.decisions[0].missed, ["Wanted to sell BBB, but nobody was offering to trade it."]);
});

test("a listed stock whose trading cost jumps above 1% leaves the list at once", async () => {
  const { store, run } = setup([{ agent: agent() }], { market: { snapshot: async function (_assets, tokens) {
    return tokens.map((token) => ({ token, ticker: "AAA", tokenDecimals: 18, tradable: true, buyPriceMicros: 100n * USD, sellPriceMicros: 98n * USD, referencePriceMicros: 100n * USD,
      facts: { change24hPercent: null, change7dPercent: null, gapPercent: -2, roundTripCostPercent: 2 }, observedAt: START }));
  } } });
  await run();
  assert.equal(store.decisions[0].fills.length, 0);
  assert.equal(store.candidates.some((row) => row.listed), false);
});

test("a holding nobody sells any more is still valued and sold at its loss limit, even with no other data", async () => {
  for (const unpriced of [new Set([B]), new Set([A, B])]) {
    const { store, run } = setup([{ agent: agent({ cashMicros: 9_000n * USD }), positions: [holding(B, "BBB", 900, 1000)] }], { market: { unpriced }, views: [] });
    assert.equal(await run(), "RAN");
    assert.deepEqual(store.decisions[0].fills.map((fill) => [fill.ticker, fill.cause]), [["BBB", "LOSS_LIMIT"]]);
  }
});

test("a stock without a reference price is not traded, and the reason says why", async () => {
  const assets = [{ tokenContractAddress: A, underlyingTicker: "AAA", referencePrice: null }];
  const { store, run } = setup([{ agent: agent() }], { market: { loadAssets: async () => assets } });
  await run();
  assert.deepEqual(store.decisions[0].missed, ["Wanted to buy AAA, but its price could not be checked."]);
});
