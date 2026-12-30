// Shared types for pretend-money agents. USDT amounts are bigint micros (6 decimals); token
// amounts are bigint base units. Balances, sizes and fills never use floating point.

export type Style = "DIP_BUYER" | "TREND_FOLLOWER" | "GAP_FINDER";
export type RiskLevel = "CAREFUL" | "BALANCED" | "BOLD";
/** STOPPING: selling everything before it retires. */
export type AgentStatus = "ACTIVE" | "PAUSED" | "STOPPING" | "RETIRED";
export type FactName = "change24hPercent" | "change7dPercent" | "gapPercent" | "roundTripCostPercent";

/** The USDT side is in micros and the token side in base units. */
export type PaperQuote = {
  direction: "BUY" | "SELL";
  token: string;
  amountIn: bigint;
  amountOut: bigint;
  tokenDecimals: number;
  fetchedAt: number;
};

export type StockSnapshot = {
  token: string;
  ticker: string;
  tokenDecimals: number;
  /** The market is open and trading is not paused. */
  tradable: boolean;
  /** Prices are per whole token. */
  buyPriceMicros: bigint;
  sellPriceMicros: bigint;
  referencePriceMicros: bigint | null;
  facts: Record<FactName, number | null>;
  observedAt: number;
};

/** What one whole holding could be sold for. */
export type HoldingValue = { valueMicros: bigint; observedAt: number };
export type StockView = {
  token: string;
  action: "BUY" | "SELL" | "WAIT";
  confidence: number;
  reason: string;
  facts: FactName[];
};

export type Position = {
  token: string;
  ticker: string;
  tokenDecimals: number;
  quantity: bigint;
  costMicros: bigint;
  /** What the holding could last be sold for, and when that was known. */
  lastValueMicros: bigint;
  valuedAt: number;
};

export type PaperAgent = {
  id: string;
  publicName: string;
  ownerAddress: string | null;
  style: Style;
  risk: RiskLevel;
  status: AgentStatus;
  /** null allows every stock on the tradable list. */
  allowedTokens: string[] | null;
  cashMicros: bigint;
  dayUtc: string;
  dayStartValueMicros: bigint;
  version: number;
};

export type PlannedOrder = {
  direction: "BUY" | "SELL";
  token: string;
  ticker: string;
  amountIn: bigint;
  cause: "VIEW" | "LOSS_LIMIT" | "STOP";
  reason: string;
};

export type Fill = PlannedOrder & {
  amountOut: bigint;
  networkCostMicros: bigint;
  quoteAmountOut: bigint;
  quoteFetchedAt: number;
};

export const STYLES: readonly Style[] = ["DIP_BUYER", "TREND_FOLLOWER", "GAP_FINDER"];

export const RISK_LIMITS: Record<RiskLevel, {
  minConfidence: number;
  orderPercent: number;
  maxStockPercent: number;
  lossPercent: number;
}> = {
  CAREFUL: { minConfidence: 4, orderPercent: 3, maxStockPercent: 10, lossPercent: 5 },
  BALANCED: { minConfidence: 3, orderPercent: 5, maxStockPercent: 20, lossPercent: 8 },
  BOLD: { minConfidence: 3, orderPercent: 10, maxStockPercent: 30, lossPercent: 12 },
};

export const USDT = 1_000_000n;
export const START_CASH_MICROS = 10_000n * USDT;
export const MIN_ORDER_MICROS = 10n * USDT;
/** An assumption, shown as one in the app. */
export const NETWORK_COST_MICROS = 100_000n;
export const MAX_ORDERS_PER_DAY = 10;
export const DAILY_LOSS_PERCENT = 5;
export const MAX_QUOTE_AGE_MS = 30_000;
export const CYCLE_MS = 15 * 60_000;
