import "server-only";
import { accountValue, planOrders, revalue } from "../lib/paperAgentRules.ts";
import {
  CYCLE_MS,
  STYLES,
  type AgentStatus,
  type Fill,
  type HoldingValue,
  type PaperAgent,
  type PlannedOrder,
  type Position,
  type StockSnapshot,
  type StockView,
  type Style,
} from "../lib/paperAgentTypes.ts";
import { applyFill, fillOrder } from "../lib/paperFills.ts";
import type { requestViews } from "./paperAgentViews.ts";
import { chooseList, PROBE_MICROS, referencePrices, type Candidate, type PaperMarket, type PricePoint } from "./paperMarket.ts";

export type RunnableAgent = { agent: PaperAgent; positions: Position[]; ordersToday: number };
export type DecisionInput = {
  scanId: string;
  /** As it was read. The save is refused if the agent has changed since. */
  agent: PaperAgent;
  cashMicros: bigint;
  positions: Position[];
  fills: Fill[];
  missed: string[];
  summary: string;
  dayUtc: string;
  dayStartValueMicros: bigint;
  status: AgentStatus;
  now: number;
};

export interface PaperStore {
  /** null when another worker holds the slot or it is already finished. */
  claimSlot(slot: number, workerId: string, now: number): Promise<{ scanId: string } | null>;
  completeSlot(scanId: string, workerId: string, outcome: "DONE" | "NO_DATA", now: number): Promise<void>;
  loadCandidates(): Promise<Candidate[]>;
  saveCandidates(rows: Candidate[]): Promise<void>;
  loadHistory(tokens: string[], since: number): Promise<Map<string, PricePoint[]>>;
  saveSnapshots(scanId: string, rows: StockSnapshot[]): Promise<void>;
  saveViews(scanId: string, style: Style, views: StockView[] | null): Promise<void>;
  /** The outer null means not saved yet; `views: null` means the AI failed for this scan. */
  loadViews(scanId: string, style: Style): Promise<{ views: StockView[] | null } | null>;
  /** Active or stopping agents with no decision for this scan. ordersToday leaves out loss-limit and stop sells. */
  listRunnableAgents(scanId: string, dayUtc: string): Promise<RunnableAgent[]>;
  commitDecision(input: DecisionInput): Promise<boolean>;
  heartbeat(workerId: string, now: number): Promise<void>;
  prune(before: number): Promise<void>;
}

export type CycleDependencies = {
  store: PaperStore;
  market: Pick<PaperMarket, "loadAssets" | "testCandidates" | "snapshot" | "valueHoldings" | "quote">;
  views: typeof requestViews;
  now: () => number;
  workerId: string;
};

type Watched = {
  snapshots: StockSnapshot[];
  listed: Set<string>;
  /** What each holding could be sold for, by holdingKey. */
  values: Map<string, HoldingValue>;
  references: Map<string, bigint>;
};

const HISTORY_MS = (7 * 24 + 6) * 3_600_000;

/** One pass of watch, think, check limits, act and verify. Only ever runs the current slot. */
export async function runCycle(deps: CycleDependencies): Promise<"RAN" | "ALREADY_DONE" | "NO_DATA"> {
  const { store, workerId, now } = deps;
  const claim = await store.claimSlot(Math.floor(now() / CYCLE_MS), workerId, now());
  if (!claim) return "ALREADY_DONE";
  const { scanId } = claim;
  const dayUtc = new Date(now()).toISOString().slice(0, 10);
  const agents = await store.listRunnableAgents(scanId, dayUtc);

  const watched = await watch(deps, scanId, agents);
  if (!watched) {
    await store.completeSlot(scanId, workerId, "NO_DATA", now());
    return "NO_DATA";
  }
  const viewsByStyle = await think(deps, scanId, watched.snapshots, watched.listed);
  for (const runnable of agents) {
    try {
      const decision = await decide(deps, scanId, dayUtc, runnable, watched, viewsByStyle.get(runnable.agent.style) ?? null);
      if (!await store.commitDecision(decision)) log("paper_decision_discarded", { agentId: runnable.agent.id });
    } catch (error) {
      log("paper_agent_failed", { agentId: runnable.agent.id, cause: message(error) });
    }
  }
  await store.completeSlot(scanId, workerId, "DONE", now());
  return "RAN";
}

/** Prices the tradable list and everything held. null means there is nothing reliable to act on. */
async function watch(
  { store, market, now }: CycleDependencies,
  scanId: string,
  agents: RunnableAgent[],
): Promise<Watched | null> {
  let assets: Awaited<ReturnType<PaperMarket["loadAssets"]>>;
  try {
    assets = await market.loadAssets();
  } catch (error) {
    log("paper_catalogue_unavailable", { cause: message(error) });
    return null;
  }
  if (assets.length === 0) return null;
  const tested = await market.testCandidates(assets, await store.loadCandidates());
  const holdings = agents.flatMap(({ positions }) => positions);
  const byLowerCase = new Map([...chooseList(tested), ...holdings.map((position) => position.token)].map((token) => [token.toLowerCase(), token]));
  const tokens = [...byLowerCase.values()];
  const snapshots = await market.snapshot(assets, tokens, await store.loadHistory(tokens, now() - HISTORY_MS));

  // The list uses this cycle's prices, so a stock that has become expensive to trade leaves at once.
  const priced = new Map(snapshots.map((row) => [row.token.toLowerCase(), row]));
  const candidates = tested.map((row) => {
    const snapshot = priced.get(row.token.toLowerCase());
    return snapshot ? { ...row, returnedMicros: PROBE_MICROS * snapshot.sellPriceMicros / snapshot.buyPriceMicros } : row;
  });
  const listed = new Set(chooseList(candidates).map((token) => token.toLowerCase()));
  await store.saveCandidates(candidates.map((row) => ({ ...row, listed: listed.has(row.token.toLowerCase()) })));
  const values = await market.valueHoldings(assets, holdings);
  if (snapshots.length === 0 && values.size === 0) return null;
  await store.saveSnapshots(scanId, snapshots);
  return { snapshots, listed, values, references: referencePrices(assets) };
}

async function think(
  { store, views: request }: CycleDependencies,
  scanId: string,
  snapshots: StockSnapshot[],
  listed: Set<string>,
): Promise<Map<Style, StockView[] | null>> {
  // Held stocks that left the list still need a view on whether to sell.
  const entries = await Promise.all(STYLES.map(async (style): Promise<[Style, StockView[] | null]> => {
    const saved = await store.loadViews(scanId, style);
    if (saved) return [style, saved.views];
    const views = (await request(style, snapshots))?.map((view): StockView =>
      view.action === "BUY" && !listed.has(view.token.toLowerCase())
        ? { ...view, action: "WAIT", confidence: 1, reason: "It now costs too much to trade.", facts: [] }
        : view) ?? null;
    await store.saveViews(scanId, style, views);
    return [style, views];
  }));
  return new Map(entries);
}

async function decide(
  deps: CycleDependencies,
  scanId: string,
  dayUtc: string,
  runnable: RunnableAgent,
  { snapshots, values, references }: Watched,
  views: StockView[] | null,
): Promise<DecisionInput> {
  const now = deps.now();
  let positions = revalue(runnable.positions, values);
  let ordersToday = runnable.ordersToday;
  const value = accountValue(runnable.agent, positions);
  let agent = runnable.agent.dayUtc === dayUtc ? runnable.agent : { ...runnable.agent, dayUtc, dayStartValueMicros: value };
  const fills: Fill[] = [];
  const missed: string[] = [];

  async function execute(order: PlannedOrder): Promise<void> {
    const result = await quoteAndFill(deps, order, references);
    if (!result.ok) {
      missed.push(`Wanted to ${order.direction === "BUY" ? "buy" : "sell"} ${order.ticker}, but ${result.reason}`);
      return;
    }
    const held = positions.find((position) => sameToken(position, order)) ?? null;
    const after = applyFill(agent.cashMicros, held, result.fill, result.tokenDecimals);
    agent = { ...agent, cashMicros: after.cashMicros };
    positions = [...positions.filter((position) => !sameToken(position, order)), ...(after.position ? [after.position] : [])];
    fills.push(result.fill);
    if (order.cause === "VIEW") ordersToday += 1;
  }

  // Sells go first, then the buy is planned again with the cash they actually raised.
  const sells = planOrders({ agent, positions, snapshots, views, ordersToday, now }).orders.filter((order) => order.direction === "SELL");
  for (const order of sells) await execute(order);
  const plan = planOrders({ agent, positions, snapshots, views, ordersToday, now, soldTickers: sells.map((order) => order.ticker) });
  for (const order of plan.orders) if (order.direction === "BUY") await execute(order);

  const stopping = agent.status === "STOPPING";
  const happened = [...fills.map(describeFill), ...missed];
  return {
    scanId,
    agent: runnable.agent,
    cashMicros: agent.cashMicros,
    positions, fills, missed,
    summary: happened.length ? happened.join(" ") : plan.summary,
    dayUtc: agent.dayUtc,
    dayStartValueMicros: agent.dayStartValueMicros,
    status: stopping && positions.length === 0 ? "RETIRED" : agent.status,
    now: deps.now(),
  };
}

async function quoteAndFill(
  { market, now }: CycleDependencies,
  order: PlannedOrder,
  references: Map<string, bigint>,
): Promise<{ ok: true; fill: Fill; tokenDecimals: number } | { ok: false; reason: string }> {
  const unchecked = { ok: false as const, reason: "its price could not be checked." };
  const reference = references.get(order.token.toLowerCase());
  if (reference === undefined) return unchecked;
  try {
    const quote = await market.quote(order.direction, order.token, order.amountIn);
    if (!quote) return { ok: false, reason: "nobody was offering to trade it." };
    const result = fillOrder(order, quote, reference, now());
    return result.ok
      ? { ...result, tokenDecimals: quote.tokenDecimals }
      : { ok: false, reason: `the price offered was not safe to use. ${result.reason}` };
  } catch (error) {
    log("paper_quote_failed", { ticker: order.ticker, cause: message(error) });
    return unchecked;
  }
}

function describeFill(fill: Fill): string {
  return fill.direction === "BUY"
    ? `Bought ${fill.ticker} with ${usdt(fill.amountIn)} USDT: ${fill.reason}`
    : `Sold ${fill.ticker} for ${usdt(fill.amountOut)} USDT: ${fill.reason}`;
}

function usdt(micros: bigint): string {
  const cents = micros / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

function sameToken(a: { token: string }, b: { token: string }): boolean {
  return a.token.toLowerCase() === b.token.toLowerCase();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "Unknown error";
}

function log(event: string, detail: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event, ...detail }));
}
