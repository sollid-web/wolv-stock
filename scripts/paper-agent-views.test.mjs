import assert from "node:assert/strict";
import test from "node:test";
import { parseViews, requestViews } from "../services/paperAgentViews.ts";

const token = (n) => `0x${String(n).padStart(40, "0")}`;
const snap = (n, ticker, facts = {}) => ({
  token: token(n), ticker, tokenDecimals: 18, tradable: true, buyPriceMicros: 1n, sellPriceMicros: 1n, referencePriceMicros: 1n,
  facts: { change24hPercent: -4, change7dPercent: 2, gapPercent: -1, roundTripCostPercent: 0.1, ...facts }, observedAt: 1,
});
const entry = (ticker, overrides = {}) => ({ ticker, action: "BUY", confidence: 4, reason: "Down 4% today", facts: ["change24hPercent"], ...overrides });
const json = (...views) => JSON.stringify({ views });
const one = (value, style = "DIP_BUYER", facts) => parseViews(json(value), [snap(1, "AAA", facts)], style)[0];
const reply = (content) => async () => Response.json({ choices: [{ message: { content } }] });

process.env.WOLV_AI_API_KEY = "secret-test-key";
process.env.WOLV_AI_BASE_URL = "https://ai.example.com/v1";

test("returns one view per snapshot, with WAIT for any the model left out", () => {
  const views = parseViews(json(entry("AAA")), [snap(1, "AAA"), snap(2, "BBB")], "DIP_BUYER");
  assert.deepEqual(views.map((view) => [view.token, view.action, view.confidence]), [[token(1), "BUY", 4], [token(2), "WAIT", 1]]);
  assert.equal(views[0].reason, "Down 4% today");
});

test("ignores a ticker that is not listed", () => {
  assert.deepEqual(parseViews(json(entry("ZZZ"), entry("AAA")), [snap(1, "AAA")], "DIP_BUYER").map((view) => view.token), [token(1)]);
});

test("a ticker given twice becomes WAIT, because the two answers may disagree", () => {
  assert.equal(parseViews(json(entry("AAA"), entry("AAA", { action: "SELL" })), [snap(1, "AAA")], "DIP_BUYER")[0].action, "WAIT");
});

test("an entry citing an unknown fact, a missing fact, or no fact becomes WAIT", () => {
  assert.equal(one(entry("AAA", { facts: ["earnings"] })).action, "WAIT");
  assert.equal(one(entry("AAA", { facts: ["change7dPercent"] }), "DIP_BUYER", { change7dPercent: null }).action, "WAIT");
  assert.equal(one(entry("AAA", { facts: [] })).action, "WAIT");
});

test("a bad confidence, action or reason becomes WAIT", () => {
  for (const wrong of [{ confidence: 0 }, { confidence: 6 }, { confidence: 2.5 }, { confidence: "4" }, { action: "HOLD" }, { reason: "" }, { reason: "x".repeat(201) }]) {
    assert.equal(one(entry("AAA", wrong)).action, "WAIT", JSON.stringify(wrong));
  }
  assert.equal(one(entry("AAA", { reason: "x".repeat(200) })).action, "BUY");
});

test("Dip buyer and Trend follower cannot BUY while the 24h change is unknown; Gap finder can", () => {
  const value = entry("AAA", { facts: ["gapPercent"] });
  const unknown = { change24hPercent: null };
  assert.equal(one(value, "DIP_BUYER", unknown).action, "WAIT");
  assert.match(one(value, "DIP_BUYER", unknown).reason, /24 hours of prices/);
  assert.equal(one(value, "TREND_FOLLOWER", unknown).action, "WAIT");
  assert.equal(one(value, "GAP_FINDER", unknown).action, "BUY");
  assert.equal(one({ ...value, action: "SELL" }, "DIP_BUYER", unknown).action, "SELL");
});

test("throws on text that is not the expected JSON", () => {
  for (const text of ["", "hello", "[]", '{"views":{}}']) assert.throws(() => parseViews(text, [snap(1, "AAA")], "DIP_BUYER"));
});

test("requestViews returns the parsed views", async () => {
  const views = await requestViews("DIP_BUYER", [snap(1, "AAA")], { fetchImpl: reply(json(entry("AAA"))) });
  assert.equal(views[0].action, "BUY");
});

test("requestViews returns null on timeout, HTTP 500, bad JSON or no key, and never logs the key", async (t) => {
  const logged = [];
  t.mock.method(console, "warn", (...args) => logged.push(args.join(" ")));
  // The timer keeps Node running until the abort arrives, as an open connection would.
  const hang = (_url, init) => new Promise((_resolve, reject) => {
    const open = setTimeout(() => {}, 5_000);
    init.signal.addEventListener("abort", () => { clearTimeout(open); reject(init.signal.reason); });
  });
  const failures = [
    [hang, 20],
    [async () => new Response("secret-test-key is invalid", { status: 500 })],
    [reply("not json")],
    [async () => { throw new Error("connect failed for secret-test-key"); }],
  ];
  for (const [fetchImpl, timeoutMs] of failures) assert.equal(await requestViews("DIP_BUYER", [snap(1, "AAA")], { fetchImpl, timeoutMs }), null);
  const saved = { ...process.env };
  for (const name of ["WOLV_AI_API_KEY", "GROQ_API_KEY", "OPENAI_API_KEY"]) delete process.env[name];
  assert.equal(await requestViews("DIP_BUYER", [snap(1, "AAA")], { fetchImpl: () => assert.fail("must not call") }), null);
  Object.assign(process.env, saved);
  assert.equal(logged.length, 5);
  assert.equal(logged.some((line) => line.includes("secret-test-key")), false);
});

test("with nothing to look at, it returns no views without calling the model", async () => {
  assert.deepEqual(await requestViews("DIP_BUYER", [], { fetchImpl: () => assert.fail("must not call") }), []);
});

test("the request holds tickers and facts only: no token address", async () => {
  let body = "";
  await requestViews("GAP_FINDER", [snap(1, "AAA")], { fetchImpl: async (_url, init) => { body = init.body; return reply(json(entry("AAA")))(); } });
  assert.equal(body.includes(token(1)), false);
  const sent = JSON.parse(JSON.parse(body).messages[1].content);
  assert.deepEqual(sent, { stocks: [{ ticker: "AAA", facts: { change24hPercent: -4, change7dPercent: 2, gapPercent: -1, roundTripCostPercent: 0.1 } }] });
});

test("two issuers' tokens for one stock get separate labels, and an unlabelled answer applies to neither", async () => {
  const pair = [snap(1, "NVDA", { gapPercent: 3 }), snap(2, "NVDA", { gapPercent: -4 })];
  let sent;
  const answer = (...views) => requestViews("GAP_FINDER", pair, { fetchImpl: async (_url, init) => {
    sent = JSON.parse(JSON.parse(init.body).messages[1].content);
    return reply(json(...views))();
  } });
  const views = await answer(entry("NVDA (1)", { action: "SELL" }), entry("NVDA (2)"));
  assert.deepEqual(sent.stocks.map((stock) => stock.ticker), ["NVDA (1)", "NVDA (2)"]);
  assert.deepEqual(views.map((view) => [view.token, view.action]), [[token(1), "SELL"], [token(2), "BUY"]]);
  assert.deepEqual((await answer(entry("NVDA"))).map((view) => view.action), ["WAIT", "WAIT"]);
});
