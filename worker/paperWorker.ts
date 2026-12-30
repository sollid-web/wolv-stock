import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createBinanceGet } from "../lib/binanceRequest.ts";
import { requestViews } from "../services/paperAgentViews.ts";
import { PaperAgentStore } from "../services/paperAgentStore.ts";
import { runCycle } from "../services/paperCycle.ts";
import { PaperMarket } from "../services/paperMarket.ts";

const CHECK_MS = 30_000;
const DAY_MS = 86_400_000;
const KEEP_PRICES_MS = 90 * DAY_MS;
/** Two requests a second, the most Binance accepts without refusals. */
const BINANCE_INTERVAL_MS = 500;

type Environment = Record<string, string | undefined>;

export type PaperWorkerDependencies = {
  store: Pick<PaperAgentStore, "heartbeat" | "prune" | "close">;
  runCycle: () => Promise<unknown>;
  workerId: string;
  now?: () => number;
};

/** Everything that stops the worker from starting, in plain words. Never includes a setting's value. */
export function checkPaperWorkerEnvironment(env: Environment): string[] {
  const problems: string[] = [];
  if (env.WOLV_PAPER_AGENTS_ENABLED !== "true") {
    problems.push("Pretend-money agents are switched off. Set WOLV_PAPER_AGENTS_ENABLED=true to run them.");
  }
  for (const name of ["AGENT_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY"]) {
    if (env[name]) problems.push(`Remove ${name}. This worker only uses pretend money and must never hold a wallet key.`);
  }
  if (!env.WOLV_AGENT_DATABASE_URL && !env.WOLV_TRADING_DATABASE_URL) {
    problems.push("Set WOLV_AGENT_DATABASE_URL so that agents have somewhere to save their work.");
  }
  for (const name of ["BINANCE_API_KEY", "BINANCE_SECRET_KEY"]) {
    if (!env[name]) problems.push(`Set ${name} so that agents can read live prices.`);
  }
  return problems;
}

/** Checks for a due cycle every 30 seconds. The database decides whether there is one to run. */
export function startPaperWorker(deps: PaperWorkerDependencies): { stop(): Promise<void> } {
  const now = deps.now ?? Date.now;
  let current: Promise<void> | null = null;
  let stopped: Promise<void> | null = null;
  let lastPrunedAt: number | null = null;

  async function cycle(): Promise<void> {
    try {
      const outcome = await deps.runCycle();
      if (outcome !== "ALREADY_DONE") console.info(JSON.stringify({ event: "paper_cycle_finished", outcome }));
      if (lastPrunedAt === null || now() - lastPrunedAt >= DAY_MS) {
        await deps.store.prune(now() - KEEP_PRICES_MS);
        lastPrunedAt = now();
      }
    } catch (error) {
      report("The cycle failed and will be tried again.", error);
    }
  }

  function check(): void {
    // Separate from the cycle, so a long one does not make the worker look dead.
    void deps.store.heartbeat(deps.workerId, now()).catch((error) => report("Could not record that the worker is alive.", error));
    current ??= cycle().finally(() => { current = null; });
  }

  const timer = setInterval(check, CHECK_MS);
  check();
  return {
    stop() {
      stopped ??= (async () => {
        clearInterval(timer);
        await current;
        await deps.store.close();
      })();
      return stopped;
    },
  };
}

async function main(): Promise<void> {
  // Settings come only from the process. .env.worker is not read: it can hold the testnet agent's key.
  const problems = checkPaperWorkerEnvironment(process.env);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
    return;
  }
  if (!process.env.WOLV_AI_API_KEY && !process.env.GROQ_API_KEY && !process.env.OPENAI_API_KEY) {
    console.warn("No AI key is set, so agents will not make new buys. Set WOLV_AI_API_KEY to let them form views.");
  }

  const store = new PaperAgentStore();
  await prepare(store);
  const workerId = `paper-worker-${randomUUID()}`;
  const market = new PaperMarket(createBinanceGet({ minIntervalMs: BINANCE_INTERVAL_MS }));
  const worker = startPaperWorker({
    store, workerId,
    runCycle: () => runCycle({ store, market, views: requestViews, now: Date.now, workerId }),
  });
  console.info(JSON.stringify({ event: "paper_worker_started", workerId }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      worker.stop().then(() => process.exit(0), (error) => {
        report("The worker did not close cleanly.", error);
        process.exit(1);
      });
    });
  }
}

/** Waits for the database instead of relying on the host to restart the worker. */
async function prepare(store: PaperAgentStore): Promise<void> {
  for (let delayMs = 5_000; ; delayMs = Math.min(delayMs * 2, 300_000)) {
    try {
      await store.initialize();
      await store.seedHouseAgents(Date.now());
      return;
    } catch (error) {
      report(`The database is not ready. Trying again in ${delayMs / 1000} seconds.`, error);
      await new Promise((done) => setTimeout(done, delayMs));
    }
  }
}

function report(message: string, error: unknown): void {
  console.error(JSON.stringify({ event: "paper_worker_problem", message, cause: error instanceof Error ? error.message.slice(0, 200) : "Unknown error" }));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    report("The worker could not start.", error);
    process.exitCode = 1;
  });
}
