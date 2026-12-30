import {
  DAILY_LOSS_PERCENT,
  MAX_ORDERS_PER_DAY,
  MIN_ORDER_MICROS,
  NETWORK_COST_MICROS,
  RISK_LIMITS,
  type HoldingValue,
  type PaperAgent,
  type PlannedOrder,
  type Position,
  type StockSnapshot,
  type StockView,
} from "./paperAgentTypes.ts";

export function accountValue(agent: Pick<PaperAgent, "cashMicros">, positions: Position[]): bigint {
  return positions.reduce((total, position) => total + position.lastValueMicros, agent.cashMicros);
}

/** Values holdings at what they could be sold for. Without a fresh price the last value stands. */
export function revalue(positions: Position[], values: Map<string, HoldingValue>): Position[] {
  return positions.map((position) => {
    const value = values.get(holdingKey(position.token, position.quantity));
    return value ? { ...position, lastValueMicros: value.valueMicros, valuedAt: value.observedAt } : position;
  });
}

/**
 * Turns the shared views into orders for one agent. This is fixed code, not AI: it can refuse or
 * shrink an order but never enlarge one. `positions` must already be revalued.
 */
export function planOrders(input: {
  agent: PaperAgent;
  positions: Position[];
  snapshots: StockSnapshot[];
  views: StockView[] | null;
  /** Orders already made today, not counting loss-limit and stop sells. */
  ordersToday: number;
  now: number;
  /** Stocks already sold in this cycle, which must not be bought straight back. Tickers, because two issuers can offer one stock. */
  soldTickers?: string[];
}): { orders: PlannedOrder[]; summary: string } {
  const { agent, positions, views } = input;
  if (agent.status === "PAUSED") return { orders: [], summary: "Paused, so nothing was traded." };
  if (agent.status === "RETIRED") return { orders: [], summary: "Stopped for good, so nothing was traded." };
  if (agent.status === "STOPPING") {
    return {
      orders: positions.map((position) => sellAll(position, "STOP", "The agent is being stopped.")),
      summary: positions.length ? "Selling everything before stopping." : "Everything is sold. The agent has stopped.",
    };
  }

  const limits = RISK_LIMITS[agent.risk];
  const viewByToken = indexByToken(views ?? []);
  const orders: PlannedOrder[] = [];
  let ordersLeft = MAX_ORDERS_PER_DAY - input.ordersToday;

  for (const position of positions) {
    const lossLimitReached = position.lastValueMicros * 100n <= position.costMicros * BigInt(100 - limits.lossPercent);
    if (lossLimitReached) {
      orders.push(sellAll(position, "LOSS_LIMIT", `Down ${limits.lossPercent}% or more, which is this agent's loss limit.`));
      continue;
    }
    const view = viewByToken.get(position.token.toLowerCase());
    if (view?.action === "SELL" && view.confidence >= limits.minConfidence && ordersLeft > 0) {
      orders.push(sellAll(position, "VIEW", view.reason));
      ordersLeft -= 1;
    }
  }

  const buy = planBuy(input, new Set([...orders.map((order) => order.ticker), ...(input.soldTickers ?? [])].map(stockName)), ordersLeft);
  if (typeof buy === "string") return { orders, summary: buy };
  return { orders: [...orders, buy], summary: buy.reason };
}

/** Returns the one buy for this cycle, or a plain reason why there is none. */
function planBuy(
  input: Parameters<typeof planOrders>[0],
  sold: Set<string>,
  ordersLeft: number,
): PlannedOrder | string {
  const { agent, positions, views } = input;
  const limits = RISK_LIMITS[agent.risk];
  if (views === null) return "Could not form a view this time, so no new buys.";
  if (ordersLeft <= 0) return `Already made ${MAX_ORDERS_PER_DAY} orders today, which is the limit.`;
  const value = accountValue(agent, positions);
  if (value * 100n <= agent.dayStartValueMicros * BigInt(100 - DAILY_LOSS_PERCENT)) {
    return `Down ${DAILY_LOSS_PERCENT}% or more today, so no new buys until tomorrow (UTC).`;
  }

  const allowed = agent.allowedTokens ? new Set(agent.allowedTokens.map(lower)) : null;
  const snapshots = indexByToken(input.snapshots);
  const wanted = views.flatMap((view) => {
    const token = view.token.toLowerCase();
    const snapshot = snapshots.get(token);
    return view.action === "BUY" && view.confidence >= limits.minConfidence && snapshot &&
      !sold.has(stockName(snapshot.ticker)) && (!allowed || allowed.has(token)) ? [{ view, snapshot }] : [];
  });
  if (wanted.length === 0) return "Nothing looked good enough to buy.";
  const open = wanted.filter(({ snapshot }) => snapshot.tradable);
  if (open.length === 0) return "The market for the stocks it wanted is closed or paused.";
  open.sort((a, b) =>
    b.view.confidence - a.view.confidence ||
    cost(a.snapshot) - cost(b.snapshot) ||
    (a.snapshot.ticker < b.snapshot.ticker ? -1 : 1));

  const spendable = agent.cashMicros - NETWORK_COST_MICROS;
  if (spendable < MIN_ORDER_MICROS) return "Not enough cash left for a new buy.";
  for (const { view, snapshot } of open) {
    const heldValue = positions
      .filter((position) => stockName(position.ticker) === stockName(snapshot.ticker))
      .reduce((total, position) => total + position.lastValueMicros, 0n);
    const room = value * BigInt(limits.maxStockPercent) / 100n - heldValue;
    const amountIn = [value * BigInt(limits.orderPercent) / 100n, room, spendable].reduce((a, b) => (b < a ? b : a));
    if (amountIn >= MIN_ORDER_MICROS) {
      return { direction: "BUY", token: snapshot.token, ticker: snapshot.ticker, amountIn, cause: "VIEW", reason: view.reason };
    }
  }
  return `Already holds as much as it may of the stocks it likes (${limits.maxStockPercent}% each).`;
}

function sellAll(position: Position, cause: PlannedOrder["cause"], reason: string): PlannedOrder {
  return { direction: "SELL", token: position.token, ticker: position.ticker, amountIn: position.quantity, cause, reason };
}

function cost(snapshot: StockSnapshot): number {
  return snapshot.facts.roundTripCostPercent ?? Number.POSITIVE_INFINITY;
}

function stockName(ticker: string): string {
  return ticker.trim().toUpperCase();
}

function lower(value: string): string {
  return value.toLowerCase();
}

function indexByToken<T extends { token: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [row.token.toLowerCase(), row]));
}

/** Two agents holding the same amount of a stock share one valuation. */
export function holdingKey(token: string, quantity: bigint): string {
  return `${token.toLowerCase()}:${quantity}`;
}
