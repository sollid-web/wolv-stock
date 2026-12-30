import "server-only";
import { BinanceApiError, type BinanceGet } from "../lib/binanceRequest.ts";
import { isSpotEligibleAsset } from "../lib/compliance.ts";
import { MAX_RELIABLE_GAP_PERCENT } from "../lib/marketThresholds.js";
import { holdingKey } from "../lib/paperAgentRules.ts";
import { USDT, type HoldingValue, type PaperQuote, type Position, type StockSnapshot } from "../lib/paperAgentTypes.ts";
import { isRwaAssetListResponse, parseRwaAssetRecords, type RwaAssetRecord } from "../lib/rwaAssetResponse.ts";

export type Candidate = {
  token: string;
  ticker: string;
  issuer: string;
  lastTestedAt: number | null;
  /** USDT micros left after buying 100 USDT and selling straight back; null when it cannot be traded. */
  returnedMicros: bigint | null;
  listed: boolean;
};
export type PricePoint = { observedAt: number; sellPriceMicros: bigint };

export const MAX_LISTED = 20;
export const CANDIDATES_PER_CYCLE = 40;
export const PROBE_MICROS = 100n * USDT;
export const MIN_RETURNED_MICROS = 99n * USDT;
/** Leveraged and inverse funds whose names do not say so in a way isSpotEligibleAsset detects. */
export const LEVERAGED_TICKERS = new Set([
  "TQQQ", "SQQQ", "QLD", "QID", "PSQ", "SOXL", "SOXS", "UPRO", "SPXU", "SPXL", "SPXS", "SSO", "SDS", "SH",
  "TNA", "TZA", "UDOW", "SDOW", "DOG", "RWM", "FAS", "FAZ", "LABU", "LABD", "TMF", "TMV", "YINN", "YANG", "UVXY", "SVXY",
]);

const USDT_ADDRESS = "0x55d398326f99059fF775485246999027B3197955";
/** Quotes need a wallet address; nothing is ever sent from this one. */
const QUOTE_WALLET = "0x000000000000000000000000000000000000dEaD";
const USDT_UNITS_PER_MICRO = 10n ** 12n;
/** No route, no pool, or worth less than the 5 USDT minimum order. */
const NO_LIQUIDITY_CODES = new Set([40374, 40367, 40375]);
const CLOSED_STATUSES = new Set(["paused", "closed", "halted", "suspended"]);
const PARALLEL_TOKENS = 4;
const CATALOGUE_ATTEMPTS = 3;
const HOUR_MS = 3_600_000;

/** Reads the live market for pretend-money agents. It can only ask for quotes, never trade. */
export class PaperMarket {
  private readonly get: BinanceGet;
  private readonly now: () => number;

  constructor(get: BinanceGet, now: () => number = Date.now) {
    this.get = get;
    this.now = now;
  }

  async loadAssets(): Promise<RwaAssetRecord[]> {
    const response = await this.getCatalogue();
    if (!isRwaAssetListResponse(response)) throw new Error("The Binance stock catalogue had an unexpected shape.");
    const eligible = parseRwaAssetRecords(response).filter((asset) =>
      isSpotEligibleAsset(asset) && !LEVERAGED_TICKERS.has(asset.underlyingTicker.trim().toUpperCase()));
    return [...new Map(eligible.map((asset) => [asset.tokenContractAddress.toLowerCase(), asset])).values()];
  }

  /** Nothing can run without the catalogue, so one slow answer must not cost a whole cycle. */
  private async getCatalogue(): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.get("/api/v1/dex/market/rwa/tokens");
      } catch (error) {
        if (attempt >= CATALOGUE_ATTEMPTS) throw error;
      }
    }
  }

  /** The best live quote, or null when nobody will take the other side. */
  async quote(direction: "BUY" | "SELL", token: string, amountIn: bigint): Promise<PaperQuote | null> {
    const from = direction === "BUY" ? USDT_ADDRESS : token;
    const to = direction === "BUY" ? token : USDT_ADDRESS;
    const amount = (direction === "BUY" ? amountIn * USDT_UNITS_PER_MICRO : amountIn).toString();
    let response: Record<string, unknown>;
    try {
      response = await this.get("/api/v1/dex/aggregator/quote", {
        binanceChainId: "56", fromTokenAddress: from, toTokenAddress: to, amount, userWalletAddress: QUOTE_WALLET,
      });
    } catch (error) {
      if (error instanceof BinanceApiError && error.code !== null && NO_LIQUIDITY_CODES.has(error.code)) return null;
      throw error;
    }
    const routes = Array.isArray(response.data) ? response.data : [];
    if (routes.length === 0) return null;
    let best: { amountOut: bigint; tokenDecimals: number } | null = null;
    for (const route of routes) {
      const parsed = parseRoute(route, { from, to, amount, direction });
      if (parsed && (!best || parsed.amountOut > best.amountOut)) best = parsed;
    }
    if (!best) throw new Error("Binance returned a quote with unexpected details.");
    return {
      direction, token, amountIn,
      amountOut: direction === "SELL" ? best.amountOut / USDT_UNITS_PER_MICRO : best.amountOut,
      tokenDecimals: best.tokenDecimals,
      fetchedAt: this.now(),
    };
  }

  /**
   * Re-tests the 40 candidates that have waited longest. Without a reference price a stock can never
   * be traded, so it fails at once instead of holding a place on the list.
   */
  async testCandidates(assets: RwaAssetRecord[], known: Candidate[]): Promise<Candidate[]> {
    const knownByToken = new Map(known.map((row) => [row.token.toLowerCase(), row]));
    const seenPerIssuer = new Map<string, number>();
    const queue = assets.map((asset) => {
      const turn = seenPerIssuer.get(asset.platformId) ?? 0;
      seenPerIssuer.set(asset.platformId, turn + 1);
      const previous = knownByToken.get(asset.tokenContractAddress.toLowerCase());
      const row: Candidate = {
        token: asset.tokenContractAddress,
        ticker: asset.underlyingTicker,
        issuer: asset.platformId,
        lastTestedAt: previous?.lastTestedAt ?? null,
        returnedMicros: referencePrice(asset) === null ? null : previous?.returnedMicros ?? null,
        listed: previous?.listed ?? false,
      };
      return { row, turn, reference: referencePrice(asset) };
    }).sort((a, b) => (a.row.lastTestedAt ?? 0) - (b.row.lastTestedAt ?? 0) || a.turn - b.turn);

    const tested = await mapLanes(queue.slice(0, CANDIDATES_PER_CYCLE), async ({ row, reference }) => {
      try {
        const trip = await this.roundTrip(row.token);
        return { ...row, returnedMicros: trip && nearReference(trip.sell, reference) ? trip.sell.amountOut : null, lastTestedAt: this.now() };
      } catch (error) {
        // Unknown is not a failure: keep the earlier result, but let the others go first next time.
        warn("Could not test a stock", row.ticker, error);
        return { ...row, lastTestedAt: this.now() };
      }
    });
    return [...tested, ...queue.slice(CANDIDATES_PER_CYCLE).map(({ row }) => row)];
  }

  /** Prices each token. A token that cannot be priced reliably is left out, never priced at zero. */
  async snapshot(assets: RwaAssetRecord[], tokens: string[], history: Map<string, PricePoint[]>): Promise<StockSnapshot[]> {
    const wanted = new Set(tokens.map((token) => token.toLowerCase()));
    const selected = assets.filter((asset) => wanted.has(asset.tokenContractAddress.toLowerCase()));
    const rows = await mapLanes(selected, async (asset): Promise<StockSnapshot | null> => {
      try {
        const referencePriceMicros = referencePrice(asset);
        const trip = await this.roundTrip(asset.tokenContractAddress);
        if (!trip || referencePriceMicros === null || !nearReference(trip.sell, referencePriceMicros)) return null;
        const one = 10n ** BigInt(trip.buy.tokenDecimals);
        const buyPriceMicros = PROBE_MICROS * one / trip.buy.amountOut;
        const sellPriceMicros = trip.sell.amountOut * one / trip.sell.amountIn;
        const observedAt = this.now();
        const points = history.get(asset.tokenContractAddress) ?? history.get(asset.tokenContractAddress.toLowerCase()) ?? [];
        return {
          token: asset.tokenContractAddress,
          ticker: asset.underlyingTicker,
          tokenDecimals: trip.buy.tokenDecimals,
          tradable: asset.statusInfo?.openState === true &&
            !CLOSED_STATUSES.has((asset.statusInfo.marketStatus ?? "").trim().toLowerCase()),
          buyPriceMicros, sellPriceMicros, referencePriceMicros,
          facts: {
            change24hPercent: changePercent(points, sellPriceMicros, observedAt, 24 * HOUR_MS, HOUR_MS),
            change7dPercent: changePercent(points, sellPriceMicros, observedAt, 7 * 24 * HOUR_MS, 6 * HOUR_MS),
            gapPercent: percentChange(sellPriceMicros, referencePriceMicros),
            roundTripCostPercent: percentChange(PROBE_MICROS * 2n - trip.sell.amountOut, PROBE_MICROS),
          },
          observedAt,
        };
      } catch (error) {
        warn("Could not price a stock", asset.underlyingTicker, error);
        return null;
      }
    });
    return rows.filter((row): row is StockSnapshot => row !== null);
  }

  /**
   * What each whole holding could be sold for, by holdingKey. Asks only for the sell side, so a stock
   * nobody sells any more still has a value. One without a reliable quote is left out.
   */
  async valueHoldings(assets: RwaAssetRecord[], holdings: Array<Pick<Position, "token" | "ticker" | "quantity">>): Promise<Map<string, HoldingValue>> {
    const references = referencePrices(assets);
    const distinct = new Map(holdings.map((holding) => [holdingKey(holding.token, holding.quantity), holding]));
    const values = new Map<string, HoldingValue>();
    await mapLanes([...distinct], async ([key, { token, ticker, quantity }]) => {
      const reference = references.get(token.toLowerCase());
      if (reference === undefined) return;
      try {
        const sell = await this.quote("SELL", token, quantity);
        if (sell && nearReference(sell, reference)) values.set(key, { valueMicros: sell.amountOut, observedAt: sell.fetchedAt });
      } catch (error) {
        warn("Could not value a holding", ticker, error);
      }
    });
    return values;
  }

  /** Buys 100 USDT and prices selling exactly that amount straight back. */
  private async roundTrip(token: string): Promise<{ buy: PaperQuote; sell: PaperQuote } | null> {
    const buy = await this.quote("BUY", token, PROBE_MICROS);
    if (!buy) return null;
    const sell = await this.quote("SELL", token, buy.amountOut);
    return sell ? { buy, sell } : null;
  }
}

/** Reference price per whole token, by lower-case address. Stocks without one are left out. */
export function referencePrices(assets: RwaAssetRecord[]): Map<string, bigint> {
  return new Map(assets.flatMap((asset): Array<[string, bigint]> => {
    const price = referencePrice(asset);
    return price === null ? [] : [[asset.tokenContractAddress.toLowerCase(), price]];
  }));
}

/** Up to 20 tokens that pass the cost test: current ones first, then cheapest, one per ticker. */
export function chooseList(candidates: Candidate[]): string[] {
  const passing = candidates
    .filter((row) => row.returnedMicros !== null && row.returnedMicros >= MIN_RETURNED_MICROS)
    .sort((a, b) => Number(b.listed) - Number(a.listed) || Number(b.returnedMicros! - a.returnedMicros!));
  const byTicker = new Map<string, string>();
  for (const row of passing) {
    const ticker = row.ticker.trim().toUpperCase();
    if (!byTicker.has(ticker)) byTicker.set(ticker, row.token);
  }
  return [...byTicker.values()].slice(0, MAX_LISTED);
}

/** Change since the point nearest to `windowMs` ago, or null when none is close enough to be fair. */
export function changePercent(
  history: PricePoint[],
  current: bigint,
  now: number,
  windowMs: number,
  toleranceMs: number,
): number | null {
  const target = now - windowMs;
  let nearest: PricePoint | null = null;
  for (const point of history) {
    const distance = Math.abs(point.observedAt - target);
    if (distance <= toleranceMs && (!nearest || distance < Math.abs(nearest.observedAt - target))) nearest = point;
  }
  return nearest && nearest.sellPriceMicros > 0n ? percentChange(current, nearest.sellPriceMicros) : null;
}

/** Two decimal places, for people and the AI to read. Never used to size or fill an order. */
function percentChange(value: bigint, base: bigint): number {
  return Math.round((Number(value) / Number(base) - 1) * 10_000) / 100;
}

function parseRoute(
  value: unknown,
  expected: { from: string; to: string; amount: string; direction: "BUY" | "SELL" },
): { amountOut: bigint; tokenDecimals: number } | null {
  if (!isRecord(value) || !isRecord(value.fromToken) || !isRecord(value.toToken)) return null;
  const { fromToken, toToken, toTokenAmount } = value;
  if (
    value.binanceChainId !== "56" || value.fromTokenAmount !== expected.amount ||
    !sameAddress(fromToken.tokenContractAddress, expected.from) || !sameAddress(toToken.tokenContractAddress, expected.to) ||
    typeof toTokenAmount !== "string" || !/^\d{1,78}$/.test(toTokenAmount)
  ) return null;
  const [usdt, token] = expected.direction === "BUY" ? [fromToken, toToken] : [toToken, fromToken];
  const tokenDecimals = Number(token.decimal);
  const amountOut = BigInt(toTokenAmount);
  if (usdt.decimal !== "18" || !/^\d{1,2}$/.test(String(token.decimal)) || tokenDecimals > 36 || amountOut <= 0n) return null;
  return { amountOut, tokenDecimals };
}

/** A quote far from the reference price usually means a broken route, not a real price. */
function nearReference(sell: PaperQuote, reference: bigint | null): boolean {
  if (reference === null) return false;
  const quoted = sell.amountOut * 10n ** BigInt(sell.tokenDecimals) * 100n;
  const expected = sell.amountIn * reference;
  const limit = BigInt(MAX_RELIABLE_GAP_PERCENT);
  return quoted >= expected * (100n - limit) && quoted <= expected * (100n + limit);
}

function referencePrice(asset: RwaAssetRecord): bigint | null {
  const match = /^(\d{1,18})(?:\.(\d+))?$/.exec(String(asset.referencePrice ?? "").trim());
  if (!match) return null;
  const micros = BigInt(match[1]) * USDT + BigInt((match[2] ?? "").slice(0, 6).padEnd(6, "0"));
  return micros > 0n ? micros : null;
}

/** Runs a few tokens side by side; the request client still spaces out the actual calls. */
async function mapLanes<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL_TOKENS, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  }));
  return results;
}

function warn(message: string, ticker: string, error: unknown): void {
  console.warn(JSON.stringify({ event: "paper_market_warning", message, ticker, cause: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
}

function sameAddress(value: unknown, expected: string): boolean {
  return typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
