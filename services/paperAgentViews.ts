import "server-only";
import type { FactName, StockSnapshot, StockView, Style } from "../lib/paperAgentTypes.ts";
import { readModelContent, resolveModelConfig } from "./agentAnalysis.ts";

const TIMEOUT_MS = 30_000;
const MAX_REASON_LENGTH = 200;
const ACTIONS = ["BUY", "SELL", "WAIT"] as const;

const STYLE_GOALS: Record<Style, string> = {
  DIP_BUYER: "Buy good falls that are not collapses: down over 24 hours while the week still looks healthy. Sell once the price has recovered or the fall keeps deepening.",
  TREND_FOLLOWER: "Buy steady strength: rising over both 24 hours and 7 days. Sell when that strength fades.",
  GAP_FINDER: "Buy when the token price is below its reference price by clearly more than the round-trip cost (gapPercent well below zero). Sell when the gap has closed.",
};

const RULES = [
  "You form trading views for a simulation that uses pretend money.",
  'Return only JSON: {"views":[{"ticker","action","confidence","reason","facts"}]} with one entry for every stock supplied.',
  'action is "BUY", "SELL" or "WAIT". confidence is a whole number from 1 (weak) to 5 (strong).',
  "reason is one plain sentence of at most 200 characters that a beginner understands, using only the supplied numbers.",
  "Copy each ticker exactly as supplied, including any number in brackets.",
  "facts lists the names of the supplied facts you relied on, and at least one. A null fact is unknown: never rely on it.",
  "roundTripCostPercent is lost by buying and selling. An expected move must be clearly larger than it.",
  "Waiting is a good answer and usually the right one. Do not use outside knowledge, news or predictions of certainty.",
].join(" ");

/**
 * One shared view per stock for a style. Returns null on any failure, which callers must treat as
 * "no new buys". The model sees tickers and numbers only, never addresses, agents or people.
 */
export async function requestViews(
  style: Style,
  snapshots: StockSnapshot[],
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<StockView[] | null> {
  if (snapshots.length === 0) return [];
  const labels = stockLabels(snapshots);
  const config = resolveModelConfig();
  if (!config) return fail(style, "No AI provider key is configured.");
  try {
    const response = await (options.fetchImpl ?? fetch)(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: `${RULES} Your style: ${STYLE_GOALS[style]}` },
          { role: "user", content: JSON.stringify({ stocks: snapshots.map(({ facts }, index) => ({ ticker: labels[index], facts })) }) },
        ],
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (!response.ok) return fail(style, `The AI provider returned HTTP ${response.status}.`);
    const content = readModelContent(await response.json());
    if (!content) return fail(style, "The AI provider returned no text.");
    return parseViews(content, snapshots, style);
  } catch (error) {
    // The message could quote the request, so the key is removed before logging.
    const cause = error instanceof Error ? error.message : "Unknown error";
    return fail(style, cause.replaceAll(config.apiKey, "[key]").slice(0, 200));
  }
}

/** Anything unlisted is ignored and anything invalid becomes WAIT, so a bad answer cannot trade. */
export function parseViews(content: string, snapshots: StockSnapshot[], style: Style): StockView[] {
  const decoded: unknown = JSON.parse(content);
  if (!isRecord(decoded) || !Array.isArray(decoded.views)) throw new Error("The AI answer did not have the expected shape.");
  const entries = decoded.views.filter(isRecord);
  const labels = stockLabels(snapshots);
  return snapshots.map((snapshot, index) => {
    const matches = entries.filter((entry) => String(entry.ticker).trim().toUpperCase() === labels[index]);
    return matches.length === 1 ? parseEntry(matches[0], snapshot, style) : wait(snapshot, "No clear view this time.");
  });
}

/** Two issuers can offer the same stock at different prices, so those are numbered: "NVDA (1)", "NVDA (2)". */
function stockLabels(snapshots: StockSnapshot[]): string[] {
  const names = snapshots.map((snapshot) => snapshot.ticker.trim().toUpperCase());
  return names.map((name, index) => names.indexOf(name) === names.lastIndexOf(name)
    ? name
    : `${name} (${names.slice(0, index + 1).filter((other) => other === name).length})`);
}

function parseEntry(entry: Record<string, unknown>, snapshot: StockSnapshot, style: Style): StockView {
  const action = ACTIONS.find((value) => value === entry.action);
  const reason = typeof entry.reason === "string" ? entry.reason.replace(/\s+/g, " ").trim() : "";
  const facts = Array.isArray(entry.facts) ? entry.facts : [];
  const factsAreKnown = facts.length > 0 && facts.every((name) =>
    typeof name === "string" && Object.hasOwn(snapshot.facts, name) && snapshot.facts[name as FactName] !== null);
  if (
    !action || !reason || reason.length > MAX_REASON_LENGTH || !factsAreKnown ||
    typeof entry.confidence !== "number" || !Number.isInteger(entry.confidence) || entry.confidence < 1 || entry.confidence > 5
  ) return wait(snapshot, "No clear view this time.");
  if (action === "BUY" && style !== "GAP_FINDER" && snapshot.facts.change24hPercent === null) {
    return wait(snapshot, "Still collecting the 24 hours of prices this style needs.");
  }
  return { token: snapshot.token, action, confidence: entry.confidence, reason, facts: facts as FactName[] };
}

function wait(snapshot: StockSnapshot, reason: string): StockView {
  return { token: snapshot.token, action: "WAIT", confidence: 1, reason, facts: [] };
}

function fail(style: Style, cause: string): null {
  console.warn(JSON.stringify({ event: "paper_views_unavailable", style, cause }));
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
