import assert from "node:assert/strict";
import test from "node:test";
import { BinanceApiError, createBinanceGet } from "../lib/binanceRequest.ts";

process.env.BINANCE_API_KEY = "test-key";
process.env.BINANCE_SECRET_KEY = "test-secret";

/** A clock that only moves when something sleeps. */
function fakeClock() {
  let time = 0;
  return { now: () => time, sleep: async (ms) => { time += ms; } };
}

const ok = () => Response.json({ code: 0, data: [] });
const refused = (code, msg = "refused") => () => Response.json({ code, msg });

test("spaces request starts by the minimum interval", async () => {
  const clock = fakeClock();
  const starts = [];
  const get = createBinanceGet({ ...clock, minIntervalMs: 500, fetchImpl: async () => { starts.push(clock.now()); return ok(); } });
  await Promise.all([get("/a"), get("/b"), get("/c")]);
  assert.deepEqual(starts, [0, 500, 1000]);
});

test("signs the path without a trailing question mark when there are no parameters", async () => {
  const urls = [];
  const get = createBinanceGet({ ...fakeClock(), minIntervalMs: 0, fetchImpl: async (url) => { urls.push(String(url)); return ok(); } });
  await get("/api/v1/tokens");
  await get("/api/v1/tokens", { a: "1" });
  assert.deepEqual(urls, [
    "https://web3.binance.com/build/api/v1/tokens",
    "https://web3.binance.com/build/api/v1/tokens?a=1",
  ]);
});

test("retries a 42900 refusal twice, after 2 s and 4 s, then throws", async () => {
  const clock = fakeClock();
  const starts = [];
  const get = createBinanceGet({ ...clock, minIntervalMs: 500, fetchImpl: async () => { starts.push(clock.now()); return refused(42900)(); } });
  await assert.rejects(get("/a"), (error) => error instanceof BinanceApiError && error.code === 42900);
  assert.deepEqual(starts, [0, 2000, 6000]);
});

test("a refusal also holds back the requests queued behind it", async () => {
  const clock = fakeClock();
  const starts = [];
  const get = createBinanceGet({
    ...clock, minIntervalMs: 500,
    fetchImpl: async (url) => {
      starts.push([String(url).slice(-1), clock.now()]);
      return starts.length === 1 ? refused(42900)() : ok();
    },
  });
  await get("/a");
  await get("/b");
  assert.deepEqual(starts, [["a", 0], ["a", 2000], ["b", 2500]]);
});

test("does not retry 40374", async () => {
  let calls = 0;
  const get = createBinanceGet({ ...fakeClock(), minIntervalMs: 0, fetchImpl: async () => { calls += 1; return refused(40374)(); } });
  await assert.rejects(get("/a"), (error) => error.code === 40374);
  assert.equal(calls, 1);
});
