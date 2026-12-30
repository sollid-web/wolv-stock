import { MAX_RELIABLE_GAP_PERCENT } from "./marketThresholds.js";
import {
  MAX_QUOTE_AGE_MS,
  NETWORK_COST_MICROS,
  type Fill,
  type PaperQuote,
  type PlannedOrder,
  type Position,
} from "./paperAgentTypes.ts";

const GAP_LIMIT = BigInt(MAX_RELIABLE_GAP_PERCENT);

/** Fills an order at a live quote less 0.1% for slippage. Every rounding goes against the agent. */
export function fillOrder(
  order: PlannedOrder,
  quote: PaperQuote,
  referencePriceMicros: bigint | null,
  now: number,
): { ok: true; fill: Fill } | { ok: false; reason: string } {
  if (
    quote.direction !== order.direction || quote.token.toLowerCase() !== order.token.toLowerCase() ||
    quote.amountIn !== order.amountIn || quote.amountIn <= 0n || quote.amountOut <= 0n
  ) return { ok: false, reason: "The quote did not match the order." };
  if (now - quote.fetchedAt > MAX_QUOTE_AGE_MS) return { ok: false, reason: "The quote was too old to use." };
  if (referencePriceMicros === null || referencePriceMicros <= 0n) {
    return { ok: false, reason: "There was no reference price to check the quote against." };
  }

  // Compare usdt / tokens with the reference price by cross-multiplying, so nothing is rounded.
  const usdtMicros = order.direction === "BUY" ? quote.amountIn : quote.amountOut;
  const tokenUnits = order.direction === "BUY" ? quote.amountOut : quote.amountIn;
  const quoted = usdtMicros * 10n ** BigInt(quote.tokenDecimals) * 100n;
  const reference = tokenUnits * referencePriceMicros;
  if (quoted > reference * (100n + GAP_LIMIT) || quoted < reference * (100n - GAP_LIMIT)) {
    return { ok: false, reason: `The quote was more than ${GAP_LIMIT}% away from the reference price.` };
  }

  return {
    ok: true,
    fill: {
      ...order,
      amountOut: quote.amountOut * 999n / 1000n,
      networkCostMicros: NETWORK_COST_MICROS,
      quoteAmountOut: quote.amountOut,
      quoteFetchedAt: quote.fetchedAt,
    },
  };
}

/** Network cost counts towards the cost of a buy, so profit and loss include it. */
export function applyFill(
  cashMicros: bigint,
  position: Position | null,
  fill: Fill,
  tokenDecimals: number,
): { cashMicros: bigint; position: Position | null } {
  if (fill.direction === "BUY") {
    const spent = fill.amountIn + fill.networkCostMicros;
    if (spent > cashMicros) throw new RangeError("A buy cannot spend more cash than the agent has.");
    return {
      cashMicros: cashMicros - spent,
      position: {
        token: fill.token,
        ticker: fill.ticker,
        tokenDecimals,
        quantity: (position?.quantity ?? 0n) + fill.amountOut,
        costMicros: (position?.costMicros ?? 0n) + spent,
        // Until the next sell quote, a new holding is worth what was paid before network cost.
        lastValueMicros: (position?.lastValueMicros ?? 0n) + fill.amountIn,
        valuedAt: position?.valuedAt ?? fill.quoteFetchedAt,
      },
    };
  }

  if (!position || fill.amountIn > position.quantity) throw new RangeError("A sell cannot exceed the holding.");
  const cashAfter = cashMicros + fill.amountOut - fill.networkCostMicros;
  if (cashAfter < 0n) throw new RangeError("A sell cannot leave cash below zero.");
  const quantity = position.quantity - fill.amountIn;
  if (quantity === 0n) return { cashMicros: cashAfter, position: null };
  return {
    cashMicros: cashAfter,
    position: {
      ...position,
      quantity,
      costMicros: position.costMicros * quantity / position.quantity,
      lastValueMicros: position.lastValueMicros * quantity / position.quantity,
    },
  };
}
