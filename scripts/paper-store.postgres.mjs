import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import postgres from "postgres";
import { PaperAgentStore } from "../services/paperAgentStore.ts";

const url = process.env.TEST_POSTGRES_URL;
if (!url) throw new Error("Set TEST_POSTGRES_URL to a disposable local database before running this suite.");
const target = new URL(url);
if (!["localhost", "127.0.0.1", "::1"].includes(target.hostname) || !target.pathname.slice(1).toLowerCase().split(/[_-]/).includes("test")) {
  throw new Error("TEST_POSTGRES_URL must be a local database whose name contains a test component.");
}

const USD = 1_000_000n;
const ONE = 10n ** 18n;
const NOW = Date.UTC(2026, 11, 30, 12);
const DAY = "2026-12-30";
const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;
const sql = postgres(url, { max: 2, onnotice: () => {} });
let store;
let other;

async function dropPaperTables() {
  const rows = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'wolv_paper_%'`;
  for (const { tablename } of rows) await sql`DROP TABLE IF EXISTS ${sql(tablename)} CASCADE`;
}

before(async () => {
  await dropPaperTables();
  store = new PaperAgentStore(url);
  other = new PaperAgentStore(url);
  await Promise.all([store.initialize(), other.initialize()]);
});
beforeEach(async () => {
  await sql`TRUNCATE wolv_paper_agents, wolv_paper_scans, wolv_paper_candidates CASCADE`;
  await store.seedHouseAgents(NOW);
});
after(async () => {
  await store.close();
  await other.close();
  await dropPaperTables();
  await sql.end();
});

const fill = (overrides = {}) => ({
  direction: "BUY", token: A, ticker: "AAA", amountIn: 500n * USD, cause: "VIEW", reason: "Below its reference price",
  amountOut: 4_995_000_000_000_000_000n, networkCostMicros: 100_000n, quoteAmountOut: 5n * ONE, quoteFetchedAt: NOW, ...overrides,
});
const position = (overrides = {}) => ({
  token: A, ticker: "AAA", tokenDecimals: 18, quantity: 4_995_000_000_000_000_000n, costMicros: 500_100_000n, lastValueMicros: 500n * USD, valuedAt: NOW, ...overrides,
});
const buyDecision = (scanId, agent, overrides = {}) => ({
  scanId, agent, cashMicros: 9_499_900_000n, positions: [position()], fills: [fill()], missed: [], summary: "Bought AAA",
  dayUtc: DAY, dayStartValueMicros: 10_000n * USD, status: "ACTIVE", now: NOW, ...overrides,
});
const scan = async (slot = 1) => (await store.claimSlot(slot, "w1", NOW)).scanId;
const count = async (table) => Number((await sql`SELECT count(*) FROM ${sql(table)}`)[0].count);
const snapshot = (token, observedAt, sellPriceMicros = 100n * USD) => ({
  token, ticker: "AAA", tokenDecimals: 18, tradable: true, buyPriceMicros: 101n * USD, sellPriceMicros, referencePriceMicros: 100n * USD,
  facts: { change24hPercent: null, change7dPercent: null, gapPercent: -1.5, roundTripCostPercent: 0.1 }, observedAt,
});

test("migrations run twice and from two connections at once", async () => {
  const again = new PaperAgentStore(url);
  await again.initialize();
  await again.close();
  assert.equal(await count("wolv_paper_agents"), 3);
});

test("every table is closed to the public database API", async () => {
  const open = await sql`SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'wolv_paper_%' AND NOT relrowsecurity`;
  assert.deepEqual([...open], []);
});

test("seeding twice leaves three house agents with 10,000 USDT, Balanced, one per style", async () => {
  await store.seedHouseAgents(NOW + 1);
  const agents = (await store.listRunnableAgents(await scan(), DAY)).map((row) => row.agent);
  assert.deepEqual(agents.map((agent) => agent.style).sort(), ["DIP_BUYER", "GAP_FINDER", "TREND_FOLLOWER"]);
  for (const agent of agents) {
    assert.equal(agent.cashMicros, 10_000n * USD);
    assert.equal(agent.risk, "BALANCED");
    assert.equal(agent.ownerAddress, null);
    assert.equal(agent.allowedTokens, null);
  }
});

test("two workers claiming one slot: exactly one wins", async () => {
  const claims = await Promise.all([store.claimSlot(7, "w1", NOW), other.claimSlot(7, "w2", NOW)]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test("a slot is claimable again 5 minutes after an unfinished claim, never after completion", async () => {
  const first = await store.claimSlot(7, "w1", NOW);
  assert.equal(await other.claimSlot(7, "w2", NOW + 299_999), null);
  const second = await other.claimSlot(7, "w2", NOW + 300_000);
  assert.equal(second.scanId, first.scanId);
  await store.completeSlot(first.scanId, "w1", "DONE", NOW + 300_001);
  assert.equal(await store.claimSlot(7, "w1", NOW + 300_002), null, "the old worker cannot finish a slot it lost, and the lease still holds");
  await other.completeSlot(second.scanId, "w2", "DONE", NOW + 300_003);
  assert.equal(await store.claimSlot(7, "w1", NOW + 9_000_000), null);
});

test("a decision saves cash, holdings and orders, and reads back exactly", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  assert.equal(await store.commitDecision(buyDecision(scanId, agent, { missed: ["Wanted to buy BBB, but nobody was offering to trade it."] })), true);
  assert.equal((await store.listRunnableAgents(scanId, DAY)).some((row) => row.agent.id === agent.id), false, "already decided for this scan");
  const next = (await store.listRunnableAgents(await scan(2), DAY)).find((row) => row.agent.id === agent.id);
  assert.equal(next.agent.cashMicros, 9_499_900_000n);
  assert.equal(next.agent.version, agent.version + 1);
  assert.deepEqual(next.positions, [position()]);
  assert.equal(next.ordersToday, 1);
});

test("today's order count leaves out loss-limit and stop sells, and other days", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  const fills = ["VIEW", "LOSS_LIMIT", "STOP"].map((cause) => fill({ cause }));
  await store.commitDecision(buyDecision(scanId, agent, { fills }));
  const nextScan = await scan(2);
  const ordersOn = async (day) => (await store.listRunnableAgents(nextScan, day)).find((row) => row.agent.id === agent.id).ordersToday;
  assert.equal(await ordersOn(DAY), 1);
  assert.equal(await ordersOn("2026-12-31"), 0);
});

test("two simultaneous commits for one agent and scan: one saves, one returns false, one set of orders", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  const results = await Promise.all([store.commitDecision(buyDecision(scanId, agent)), other.commitDecision(buyDecision(scanId, agent))]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await count("wolv_paper_orders"), 1);
  assert.equal(await count("wolv_paper_decisions"), 1);
});

test("an agent paused after it was read: commit returns false and writes nothing", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  await sql`UPDATE wolv_paper_agents SET status = 'PAUSED' WHERE agent_id = ${agent.id}`;
  assert.equal(await store.commitDecision(buyDecision(scanId, agent)), false);
  assert.deepEqual([await count("wolv_paper_decisions"), await count("wolv_paper_orders"), await count("wolv_paper_positions")], [0, 0, 0]);
  assert.equal((await store.listRunnableAgents(scanId, DAY)).length, 2, "paused agents are not run");
});

test("a failure part-way through a commit leaves cash, orders and positions unchanged", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  await assert.rejects(store.commitDecision(buyDecision(scanId, agent, { cashMicros: -1n })));
  await assert.rejects(store.commitDecision(buyDecision(scanId, agent, { positions: [position({ quantity: 0n })] })));
  assert.deepEqual([await count("wolv_paper_decisions"), await count("wolv_paper_orders"), await count("wolv_paper_positions")], [0, 0, 0]);
  const same = (await store.listRunnableAgents(scanId, DAY)).find((row) => row.agent.id === agent.id);
  assert.deepEqual(same.agent, agent);
});

test("cash and holdings rebuilt from orders match the saved account", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  assert.equal(await store.reconcile(agent.id), true, "a new account matches");
  await store.commitDecision(buyDecision(scanId, agent));
  assert.equal(await store.reconcile(agent.id), true);
  const secondScan = await scan(2);
  const next = (await store.listRunnableAgents(secondScan, DAY)).find((row) => row.agent.id === agent.id).agent;
  const sold = fill({ direction: "SELL", amountIn: 4_995_000_000_000_000_000n, amountOut: 499n * USD, quoteAmountOut: 500n * USD });
  await store.commitDecision(buyDecision(secondScan, next, { fills: [sold], positions: [], cashMicros: 9_998_800_000n }));
  assert.equal(await store.reconcile(agent.id), true);
  await sql`UPDATE wolv_paper_agents SET cash_micros = cash_micros + 1 WHERE agent_id = ${agent.id}`;
  assert.equal(await store.reconcile(agent.id), false);
  await assert.rejects(store.reconcile(randomUUID()));
});

test("views round-trip, and a failed AI answer is told apart from one not asked for", async () => {
  const scanId = await scan();
  const views = [{ token: A, action: "BUY", confidence: 4, reason: "Below its reference price", facts: ["gapPercent"] }];
  assert.equal(await store.loadViews(scanId, "GAP_FINDER"), null);
  await store.saveViews(scanId, "GAP_FINDER", views);
  await store.saveViews(scanId, "DIP_BUYER", null);
  assert.deepEqual(await store.loadViews(scanId, "GAP_FINDER"), { views });
  assert.deepEqual(await store.loadViews(scanId, "DIP_BUYER"), { views: null });
});

test("candidates round-trip and update in place", async () => {
  const row = { token: A, ticker: "AAA", issuer: "bstock", lastTestedAt: NOW, returnedMicros: 99_900_000n, listed: true };
  await store.saveCandidates([row, { ...row, token: B, lastTestedAt: null, returnedMicros: null, listed: false }]);
  await store.saveCandidates([{ ...row, listed: false }]);
  const saved = await store.loadCandidates();
  assert.deepEqual(saved.find((item) => item.token === A), { ...row, listed: false });
  assert.equal(saved.length, 2);
});

test("history returns prices since a time, for the asked tokens only, and a repeated scan replaces its prices", async () => {
  const scanId = await scan();
  await store.saveSnapshots(scanId, [snapshot(A, NOW - 10), snapshot(B, NOW)]);
  await store.saveSnapshots(scanId, [snapshot(A, NOW, 90n * USD)]);
  const history = await store.loadHistory([A.toUpperCase().replace("0X", "0x")], NOW - 5);
  assert.deepEqual([...history], [[A, [{ observedAt: NOW, sellPriceMicros: 90n * USD }]]]);
  assert.equal((await store.loadHistory([A], NOW + 1)).size, 0);
  assert.equal((await store.loadHistory([], 0)).size, 0);
});

test("prune removes old scan prices and keeps decisions and orders", async () => {
  const scanId = await scan();
  const [{ agent }] = await store.listRunnableAgents(scanId, DAY);
  await store.commitDecision(buyDecision(scanId, agent));
  await store.saveSnapshots(scanId, [snapshot(A, NOW - 1), snapshot(B, NOW)]);
  await store.prune(NOW);
  assert.deepEqual([await count("wolv_paper_scan_prices"), await count("wolv_paper_decisions"), await count("wolv_paper_orders")], [1, 1, 1]);
});

test("heartbeat keeps one row per worker", async () => {
  await store.heartbeat("w1", NOW);
  await store.heartbeat("w1", NOW + 1);
  const rows = await sql`SELECT last_seen_at FROM wolv_paper_heartbeats WHERE worker_id = 'w1'`;
  assert.deepEqual(rows.map((row) => Number(row.last_seen_at)), [NOW + 1]);
});

test("a missing or unusable database address is refused in plain words", () => {
  for (const bad of ["", "https://example.com", "postgres://localhost/db"]) assert.throws(() => new PaperAgentStore(bad), /database address/i);
});
