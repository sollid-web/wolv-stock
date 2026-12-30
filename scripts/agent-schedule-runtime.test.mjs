import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashAgentPolicy } from "../lib/agentPolicyHash.ts";
import { AgentExecutorError } from "../services/agentExecutor.ts";
import { createPersistentWorkerRuntime } from "../worker/agentWorker.ts";

const OWNER = "0x0000000000000000000000000000000000000111";
const ACCOUNT = "0x0000000000000000000000000000000000000789";
const TARGET = "0x0000000000000000000000000000000000000456";
const SCHEDULE_ID = "11111111-1111-4111-8111-111111111111";
const agentAccount = privateKeyToAccount(`0x${"01".padStart(64, "0")}`);
const POLICY_EXPIRY = 4_000_000_000n;
const POLICY_HASH = hashAgentPolicy({
  strategyId: "aapl-entry",
  ownerAddress: OWNER,
  account: ACCOUNT,
  targetToken: TARGET,
  maxTradeValue: parseEther("0.5"),
  expiresAt: POLICY_EXPIRY,
  intentSigner: agentAccount.address,
  amountBnb: parseEther("0.1"),
  entryPriceMicros: 100_000_000n,
  slippageBps: 100,
  maxPriceImpactBps: 300,
});

const FLAGS = { WOLV_AUTONOMOUS_TRADING_ENABLED: "true", ENABLE_LIVE_USEROP_SUBMISSION: "true", WOLV_ALERT_WEBHOOK_URL: undefined };
const saved = {};
const consoleMethods = ["info", "warn", "error"];

beforeEach(() => {
  for (const [name, value] of Object.entries(FLAGS)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const method of consoleMethods) {
    saved[method] = console[method];
    console[method] = () => {};
  }
});
afterEach(() => {
  for (const name of Object.keys(FLAGS)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  for (const method of consoleMethods) console[method] = saved[method];
});

/** In-memory stand-in for the durable store: one schedule that is due whenever it is enabled. */
function createStore() {
  const state = { enabled: true, runs: 0, claims: [], alerts: [], failDisable: false, failClaimUpdates: 0 };
  return {
    state,
    initialize: async () => {},
    close: async () => {},
    getControlState: async () => ({ permission_active: true }),
    recordWorkerHeartbeat: async () => {},
    recordScheduleEvaluation: async () => {},
    expireStaleExecutionClaims: async () => [],
    rescheduleAutonomousAgentSchedule: async () => {},
    claimDueAutonomousAgentSchedules: async () => {
      if (!state.enabled) return [];
      state.runs += 1;
      return [{
        scheduleId: SCHEDULE_ID,
        ownerAddress: OWNER,
        policyVersion: "WOLV_AGENT_POLICY_V4",
        policyHash: POLICY_HASH.slice(2),
        lastRunAt: state.runs,
        strategyConfig: {
          id: "aapl-entry", ownerAddress: OWNER, account: ACCOUNT, targetToken: TARGET,
          amountBnb: "0.1", entryPriceMicros: "100000000", slippageBps: 100, maxPriceImpactBps: 300,
        },
      }];
    },
    claimExecution: async ({ claimId }) => {
      state.claims.push({ claimId, status: "CLAIMED" });
      return { claimId };
    },
    updateExecutionClaim: async (claimId, _owner, update) => {
      if (state.failClaimUpdates > 0) {
        state.failClaimUpdates -= 1;
        throw new Error("database unavailable");
      }
      Object.assign(state.claims.find((claim) => claim.claimId === claimId), update);
    },
    setScheduleEnabled: async (_owner, _id, enabled) => {
      if (!enabled && state.failDisable) throw new Error("database unavailable");
      state.enabled = enabled;
    },
    recordAlert: async (alert) => { state.alerts.push(alert); return "alert"; },
  };
}

async function createHarness({ execute }) {
  const store = createStore();
  const market = { healthy: true };
  const executions = [];
  const runtime = await createPersistentWorkerRuntime({
    config: { chain: { id: 97 }, rpcUrl: "http://127.0.0.1:1", targetTokenAddress: TARGET },
    agentAccount,
    store,
    readMarket: async () => {
      if (!market.healthy) throw new Error("RPC unavailable");
      return {
        priceMicros: 90_000_000n,
        reserves: { reserveIn: parseEther("1000"), reserveOut: parseEther("1000000") },
        observedAt: Date.now(),
      };
    },
    readValidator: async () => ({
      paused: false, installed: true, revoked: false, targetToken: TARGET,
      rollingVolume: 0n, policyConfigured: true, policyHash: POLICY_HASH,
      maxTradeValue: parseEther("0.5"), policyExpiresAt: POLICY_EXPIRY,
      intentSigner: agentAccount.address, entryPriceMicros: 100_000_000n,
      maxSlippageBps: 100, maxPriceImpactBps: 300,
    }),
    createExecutor: (dependencies) => ({
      executeUserOperation: async (intent) => {
        executions.push(intent);
        try {
          return await execute();
        } catch (error) {
          dependencies.onFailure(intent, error.code, error);
          throw error;
        }
      },
    }),
  });
  return { runtime, store, market, executions };
}

const confirmed = async () => ({ userOperationHash: "0xaa", transactionHash: "0xbb", evidence: {} });
const rejected = async () => { throw new AgentExecutorError("BUNDLER_MEMPOOL_REJECTED", "AA21 didn't pay prefund"); };

async function pollTimes(runtime, count) {
  for (let index = 0; index < count; index += 1) await runtime.poll();
}

test("a schedule re-enabled after a panic stop trades again without a worker restart", async () => {
  const { runtime, store, market } = await createHarness({ execute: confirmed });
  market.healthy = false;
  await pollTimes(runtime, 3);
  assert.equal(store.state.enabled, false);
  assert.equal(store.state.alerts.at(-1).kind, "WORKER_PANIC_STOP");

  market.healthy = true;
  store.state.enabled = true;
  await runtime.poll();
  assert.equal(store.state.claims.at(-1).status, "CONFIRMED");
});

test("a panic stop that could not be saved keeps the schedule from trading until it is", async () => {
  const { runtime, store, market, executions } = await createHarness({ execute: confirmed });
  market.healthy = false;
  store.state.failDisable = true;
  await pollTimes(runtime, 3);
  assert.equal(store.state.enabled, true);

  market.healthy = true;
  await runtime.poll();
  assert.equal(executions.length, 0);
  assert.equal(store.state.claims.at(-1).status, "STOPPED");
  assert.equal(store.state.claims.at(-1).failureCode, "SCHEDULE_DISABLE_PENDING");

  store.state.failDisable = false;
  await runtime.poll();
  assert.equal(executions.length, 0);
  assert.equal(store.state.enabled, false);
});

test("three consecutive rejected submissions panic-stop and disable the schedule", async () => {
  const { runtime, store, executions } = await createHarness({ execute: rejected });
  await pollTimes(runtime, 2);
  assert.equal(store.state.enabled, true);
  await pollTimes(runtime, 3);
  assert.equal(executions.length, 3);
  assert.equal(store.state.enabled, false);
  assert.equal(store.state.alerts.filter((alert) => alert.kind === "WORKER_PANIC_STOP").length, 1);
});

test("a submission the bundler may have accepted stops the schedule for review", async () => {
  const { runtime, store, executions } = await createHarness({
    execute: async () => { throw new AgentExecutorError("USEROP_SUBMISSION_UNCERTAIN", "no reply"); },
  });
  await pollTimes(runtime, 2);
  assert.equal(executions.length, 1);
  assert.equal(store.state.enabled, false);
  assert.equal(store.state.claims[0].status, "STOPPED");
  assert.equal(store.state.claims[0].failureCode, "USEROP_SUBMISSION_UNCERTAIN");
  assert.equal(store.state.alerts[0].severity, "CRITICAL");
  assert.equal(store.state.alerts[0].kind, "USEROP_SUBMISSION_UNCERTAIN");
});

test("an uncertain submission stops trading even when its result cannot be saved", async () => {
  const { runtime, store, executions } = await createHarness({
    execute: async () => { throw new AgentExecutorError("USEROP_SUBMISSION_UNCERTAIN", "no reply"); },
  });
  store.state.failClaimUpdates = 1;
  await pollTimes(runtime, 3);
  assert.equal(executions.length, 1);
  assert.equal(store.state.enabled, false);
});
