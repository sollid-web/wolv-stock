import assert from "node:assert/strict";
import { test } from "node:test";
import { createHeartbeatWatchdog, HeartbeatTimeoutError, withTimeout } from "../worker/heartbeatWatchdog.ts";

test("watchdog reports a stall only after the stall window passes without success", () => {
  let clock = 0;
  const watchdog = createHeartbeatWatchdog({ stallMs: 1000, now: () => clock });
  clock = 999;
  assert.equal(watchdog.isStalled(), false);
  clock = 1000;
  assert.equal(watchdog.isStalled(), true);
  watchdog.recordSuccess();
  assert.equal(watchdog.isStalled(), false);
  assert.equal(watchdog.msSinceSuccess(), 0);
});

test("withTimeout rejects a heartbeat that never settles", async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), HeartbeatTimeoutError);
});

test("withTimeout passes through a heartbeat that finishes in time", async () => {
  assert.equal(await withTimeout(Promise.resolve("ok"), 1000), "ok");
});
