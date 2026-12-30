import "server-only";
import { makeBinanceAuthHeaders } from "./binanceAuth.ts";

// Shared by the website (lib/binance.ts) and by workers that run outside Next.js, so this module
// must not import anything from "next".
export const BINANCE_BASE_URL = "https://web3.binance.com/build";
export const BINANCE_TIMEOUT_MS = 10_000;
const RATE_LIMITED_CODE = 42900;
const RETRY_DELAYS_MS = [2_000, 4_000];

export class BinanceApiError extends Error {
  readonly code: number | null;
  readonly httpStatus: number;

  constructor(
    message: string,
    code: number | null,
    httpStatus: number,
  ) {
    super(message);
    this.name = "BinanceApiError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export async function readBinanceResponse(response: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new BinanceApiError("Binance Web3 API returned invalid JSON.", null, response.status);
  }
  if (!isRecord(body)) {
    throw new BinanceApiError("Binance Web3 API returned an invalid response envelope.", null, response.status);
  }
  const code = typeof body.code === "number" && Number.isInteger(body.code) ? body.code : null;
  if (!response.ok || (code !== null && code !== 0) ||
    (code === null && body.success !== true)) {
    const message = typeof body.msg === "string" && body.msg.length <= 1_000
      ? body.msg
      : response.statusText || "Request failed";
    throw new BinanceApiError(
      `API error ${code ?? response.status}: ${message}`,
      code,
      response.status,
    );
  }
  return body;
}

export type BinanceGet = (path: string, params?: Record<string, string>) => Promise<Record<string, unknown>>;

/**
 * Signed GET client that starts at most one request per `minIntervalMs`. When Binance refuses a
 * request for rate reasons, every queued request waits too, because they share one allowance.
 */
export function createBinanceGet(options: {
  minIntervalMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): BinanceGet {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let nextStartAt = 0;
  let queue: Promise<void> = Promise.resolve();

  function waitForTurn(): Promise<void> {
    const turn = queue.then(async () => {
      for (let wait = nextStartAt - now(); wait > 0; wait = nextStartAt - now()) await sleep(wait);
      nextStartAt = now() + options.minIntervalMs;
    });
    queue = turn.catch(() => undefined);
    return turn;
  }

  return async (path, params = {}) => {
    const query = new URLSearchParams(params).toString();
    const fullPath = query ? `${path}?${query}` : path;
    for (let attempt = 0; ; attempt += 1) {
      await waitForTurn();
      try {
        // Signed after the wait so the timestamp is current.
        const response = await fetchImpl(`${BINANCE_BASE_URL}${fullPath}`, {
          headers: { ...makeBinanceAuthHeaders("GET", fullPath), "Cache-Control": "no-store" },
          signal: AbortSignal.timeout(BINANCE_TIMEOUT_MS),
          cache: "no-store",
        });
        return await readBinanceResponse(response);
      } catch (error) {
        const rateLimited = error instanceof BinanceApiError &&
          (error.code === RATE_LIMITED_CODE || error.httpStatus === 429);
        if (!rateLimited || attempt >= RETRY_DELAYS_MS.length) throw error;
        nextStartAt = Math.max(nextStartAt, now() + RETRY_DELAYS_MS[attempt]);
      }
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
