import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { checkPaperWorkerEnvironment, startPaperWorker } from "../worker/paperWorker.ts";

const ready = {
  WOLV_PAPER_AGENTS_ENABLED: "true",
  WOLV_AGENT_DATABASE_URL: "postgres://user:pass@db.example.com/wolv",
  BINANCE_API_KEY: "key", BINANCE_SECRET_KEY: "secret",
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, runCycle) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(console, "error", () => {});
  const calls = { heartbeat: 0, prune: [], closed: 0 };
  const clock = { now: Date.UTC(2026, 11, 30, 12) };
  const store = {
    heartbeat: async () => { calls.heartbeat += 1; },
    prune: async (before) => { calls.prune.push(before); },
    close: async () => { calls.closed += 1; },
  };
  const worker = startPaperWorker({ store, runCycle, workerId: "w1", now: () => clock.now });
  const advance = async (ms) => { clock.now += ms; t.mock.timers.tick(ms); await tick(); };
  return { worker, calls, clock, advance };
}

test("refuses to start with AGENT_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY set", () => {
  assert.deepEqual(checkPaperWorkerEnvironment(ready), []);
  for (const name of ["AGENT_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY"]) {
    const problems = checkPaperWorkerEnvironment({ ...ready, [name]: "0xverysecret" });
    assert.equal(problems.length, 1);
    assert.match(problems[0], new RegExp(name));
    assert.equal(problems[0].includes("0xverysecret"), false);
  }
});

test("refuses to start when not enabled, or without a database or Binance credentials", () => {
  for (const name of ["WOLV_PAPER_AGENTS_ENABLED", "WOLV_AGENT_DATABASE_URL", "BINANCE_API_KEY", "BINANCE_SECRET_KEY"]) {
    const problems = checkPaperWorkerEnvironment({ ...ready, [name]: "" });
    assert.equal(problems.length, 1, name);
    assert.match(problems[0], new RegExp(name));
  }
  assert.equal(checkPaperWorkerEnvironment({ ...ready, WOLV_PAPER_AGENTS_ENABLED: "TRUE " }).length, 1);
  assert.deepEqual(checkPaperWorkerEnvironment({ ...ready, WOLV_AGENT_DATABASE_URL: "", WOLV_TRADING_DATABASE_URL: "postgres://u:p@h/d" }), []);
});

test("never overlaps cycles, and a failed cycle does not stop the next", async (t) => {
  let started = 0;
  let release;
  const { worker, advance } = setup(t, () => { started += 1; return new Promise((_resolve, reject) => { release = () => reject(new Error("database down")); }); });
  await tick();
  assert.equal(started, 1, "checks as soon as it starts");
  await advance(30_000);
  await advance(30_000);
  assert.equal(started, 1);
  release();
  await tick();
  await advance(30_000);
  assert.equal(started, 2);
  release();
  await worker.stop();
});

test("stop waits for the current cycle, then closes the store", async (t) => {
  let release;
  const { worker, calls, advance } = setup(t, () => new Promise((resolve) => { release = () => resolve("RAN"); }));
  await tick();
  const stopped = worker.stop();
  await tick();
  assert.equal(calls.closed, 0);
  release();
  await stopped;
  assert.equal(calls.closed, 1);
  const beats = calls.heartbeat;
  await advance(60_000);
  assert.equal(calls.heartbeat, beats, "nothing runs after stopping");
  await worker.stop();
  assert.equal(calls.closed, 1, "stopping twice is harmless");
});

test("reports it is alive even during a long cycle, and prunes 90-day-old prices once a day", async (t) => {
  let release;
  let cycles = 0;
  const { worker, calls, clock, advance } = setup(t, () => { cycles += 1; return cycles === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve("ALREADY_DONE"); });
  await tick();
  await advance(30_000);
  assert.equal(calls.heartbeat, 2);
  release("RAN");
  await tick(); await tick();
  assert.deepEqual(calls.prune, [clock.now - 90 * 86_400_000]);
  await advance(30_000);
  assert.equal(calls.prune.length, 1);
  await advance(86_400_000);
  assert.equal(calls.prune.length, 2);
  await worker.stop();
});

test("loads under plain Node", () => {
  const result = spawnSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--experimental-strip-types", "-e", "import('./worker/paperWorker.ts')"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
});

test("run directly without settings, it exits with plain words", () => {
  const result = spawnSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--experimental-strip-types", "worker/paperWorker.ts"], { encoding: "utf8", env: { PATH: process.env.PATH, AGENT_PRIVATE_KEY: "0xverysecret" } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WOLV_PAPER_AGENTS_ENABLED/);
  assert.equal((result.stderr + result.stdout).includes("0xverysecret"), false);
});
