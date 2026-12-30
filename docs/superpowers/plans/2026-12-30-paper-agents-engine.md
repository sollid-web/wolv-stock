# Paper Agents Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Three house agents that trade tokenized stocks with pretend money every 15 minutes, unattended, on live Binance quotes.

**Architecture:** A keyless worker runs watch → think → check limits → act → verify. Rules and fills are pure functions. Network, AI and database sit behind small interfaces, so the cycle can be tested without them. PostgreSQL guarantees one cycle per slot and one decision per agent per cycle.

**Tech Stack:** TypeScript under Node 22 type stripping, `postgres` 3, `node:test`, an OpenAI-compatible chat API. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-paper-agents-design.md` (stage 1 only; pages and public sign-in get their own plans)

## Global Constraints

- Start from `main` after PR #31 is merged. Read the relevant guide in `node_modules/next/dist/docs/` before changing code that Next.js loads.
- Pretend money only. Never set or read mainnet trading flags. The worker refuses to start if `AGENT_PRIVATE_KEY` or `DEPLOYER_PRIVATE_KEY` is set.
- Off unless `WOLV_PAPER_AGENTS_ENABLED=true`.
- Worker-loaded files use relative imports with `.ts` extensions, no `next/*` imports, and no syntax that needs compiling (enums, parameter properties).
- Money is `bigint`: USDT in micros (6 decimals), tokens in base units. Database columns are `numeric`. No floating point in balances, sizes or fills.
- Cycle 15 min · list at most 20 · 40 candidates tested per cycle · probe size 100 USDT · cost limit 1% · quote age at most 30 s · reference gap at most 20% (`MAX_RELIABLE_GAP_PERCENT`) · 2 Binance requests a second.
- Start 10,000 USDT · 10 orders per UTC day · 5% daily loss stops buys · slippage 0.1% · network cost 0.10 USDT · smallest order 10 USDT · price history kept 90 days.
- User-visible reasons are plain words, with no codes or raw errors.
- Logic tests: `scripts/*.test.mjs`, run by `pnpm test:logic`. For one file: `node --conditions=react-server --no-warnings --experimental-strip-types --test scripts/<file>`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Push only when the owner asks.

## Review Focus

1. **A holding loses its sell quote** (NBIS returned 7.78 of 100): keep the last value with its age, retry each cycle, never value it at zero or at the reference price. Task 3, Task 6.
2. **Binance refuses requests mid-scan (42900):** back off, then skip that token. A partial scan must not look like a price fall. Task 1, Task 4.
3. **The worker was down for hours:** run only the current slot, never catch up missed ones, and do not compute "24-hour change" across a gap. Task 4, Task 6.
4. **The AI returns a stock that is not listed, or cites a fact it was not given:** that entry becomes `WAIT`. Task 5.
5. **An agent is paused between deciding and saving:** nothing is written. Task 7.

## Files

| File | Responsibility |
|---|---|
| `lib/binanceRequest.ts` | Signed, rate-limited GET with back-off. No Next.js |
| `lib/paperAgentTypes.ts` | Shared types and constants |
| `lib/paperFills.ts` | Quote to fill arithmetic |
| `lib/paperAgentRules.ts` | Views + account + limits → orders |
| `services/paperMarket.ts` | Tradable list, snapshots, quotes |
| `services/paperAgentViews.ts` | AI prompt, call, validation |
| `services/paperAgentStore.ts` | Tables, leases, atomic saves |
| `services/paperCycle.ts` | One full cycle |
| `worker/paperWorker.ts` | Start-up checks, timer, shutdown |

## Shared types (`lib/paperAgentTypes.ts`, created in Task 2)

```ts
export type Style = "DIP_BUYER" | "TREND_FOLLOWER" | "GAP_FINDER"
export type RiskLevel = "CAREFUL" | "BALANCED" | "BOLD"
export type AgentStatus = "ACTIVE" | "PAUSED" | "STOPPING" | "RETIRED"
export type FactName = "change24hPercent" | "change7dPercent" | "gapPercent" | "roundTripCostPercent"
export type PaperQuote = { direction: "BUY" | "SELL"; token: string; amountIn: bigint; amountOut: bigint; tokenDecimals: number; fetchedAt: number }
// amountIn/amountOut: USDT side in micros, token side in base units
export type StockSnapshot = {
  token: string; ticker: string; tokenDecimals: number; tradable: boolean // tradable = market open and not paused
  buyPriceMicros: bigint; sellPriceMicros: bigint; referencePriceMicros: bigint | null // per whole token
  facts: Record<FactName, number | null>; observedAt: number
}
export type StockView = { token: string; action: "BUY" | "SELL" | "WAIT"; confidence: number; reason: string; facts: FactName[] }
export type Position = { token: string; ticker: string; tokenDecimals: number; quantity: bigint; costMicros: bigint; lastValueMicros: bigint; valuedAt: number }
export type PaperAgent = {
  id: string; publicName: string; ownerAddress: string | null; style: Style; risk: RiskLevel; status: AgentStatus
  allowedTokens: string[] | null; cashMicros: bigint; dayUtc: string; dayStartValueMicros: bigint; version: number
}
export type PlannedOrder = { direction: "BUY" | "SELL"; token: string; ticker: string; amountIn: bigint; cause: "VIEW" | "LOSS_LIMIT" | "STOP"; reason: string }
export type Fill = PlannedOrder & { amountOut: bigint; networkCostMicros: bigint; quoteAmountOut: bigint; quoteFetchedAt: number }
export const RISK_LIMITS: Record<RiskLevel, { minConfidence: number; orderPercent: number; maxStockPercent: number; lossPercent: number }>
// CAREFUL 4/3/10/5 · BALANCED 3/5/20/8 · BOLD 3/10/30/12
```

---

### Task 1: Binance client that works outside Next.js

**Files:** Create `lib/binanceRequest.ts`, `scripts/binance-request.test.mjs`. Modify `lib/binance.ts`.

**Interfaces — Produces:**
- `class BinanceApiError` (moved unchanged; `lib/binance.ts` re-exports it), `readBinanceResponse(response: Response): Promise<Record<string, unknown>>` (moved)
- `createBinanceGet(options: { minIntervalMs: number; fetchImpl?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void> }): (path: string, params?: Record<string, string>) => Promise<Record<string, unknown>>`

- [ ] **Step 1: Write failing tests** with a fake clock and fetch:
  - `"spaces request starts by the minimum interval"`: three parallel calls at 500 start at 0, 500, 1000.
  - `"signs the path without a trailing question mark when there are no parameters"`: the URL ends in `/tokens` (a trailing `?` returned "Invalid signature" on 30 Dec).
  - `"retries a 42900 refusal twice, after 2 s and 4 s, then throws"`: 3 fetches, `error.code === 42900`.
  - `"does not retry 40374"`: 1 fetch.
- [ ] **Step 2: Run them.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement**, and make `lib/binance.ts` import the moved pieces. Its own `get`/`post` timing and caching stay as they are.
- [ ] **Step 4: Run** the new file, `pnpm exec tsc --noEmit` and `pnpm test:logic` in parallel. Expected: all pass.
- [ ] **Step 5: Commit** `refactor: share the Binance request code with workers`

### Task 2: Fills

**Files:** Create `lib/paperAgentTypes.ts`, `lib/paperFills.ts`, `scripts/paper-fills.test.mjs`.

**Interfaces — Produces:**
- `fillOrder(order: PlannedOrder, quote: PaperQuote, referencePriceMicros: bigint | null, now: number): { ok: true; fill: Fill } | { ok: false; reason: string }`
- `applyFill(cashMicros: bigint, position: Position | null, fill: Fill, tokenDecimals: number): { cashMicros: bigint; position: Position | null }`

- [ ] **Step 1: Write failing tests:**
  - `"buy takes 0.1% off the tokens and charges 0.10 USDT"`: 500 USDT in, quote `3_500_000_000_000_000_000n` → `amountOut === 3_496_500_000_000_000_000n`; cash 10,000 → `9_499_900_000n`.
  - `"sell takes 0.1% and 0.10 USDT off the proceeds"`: quote 500 USDT → cash rises by `499_400_000n`.
  - `"buying more adds quantity and cost"`; `"selling everything removes the position"`; `"a partial sell reduces cost in proportion, rounded down"`.
  - `"refuses a quote 30,001 ms old"`, accepts 30,000.
  - `"refuses a price more than 20% from the reference"`, both directions; also refuses when the reference is `null`.
  - `"refuses a quote whose token, direction or amountIn differs from the order"`.
  - `"refuses a buy that would take cash below zero"`: `applyFill` throws `RangeError`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with integer arithmetic, rounding against the agent.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(paper): fill orders from live quotes`

### Task 3: Rules

**Files:** Create `lib/paperAgentRules.ts`, `scripts/paper-agent-rules.test.mjs`.

**Interfaces — Consumes:** Task 2 types. **Produces:**
- `accountValue(agent: PaperAgent, positions: Position[]): bigint`
- `revalue(positions: Position[], snapshots: StockSnapshot[], now: number): Position[]` (sell price; no snapshot leaves the position unchanged)
- `planOrders(input: { agent: PaperAgent; positions: Position[]; snapshots: StockSnapshot[]; views: StockView[] | null; ordersToday: number; now: number }): { orders: PlannedOrder[]; summary: string }`

Order of evaluation: `PAUSED`/`RETIRED` → nothing. `STOPPING` → sell everything. Otherwise loss-limit sells, then view sells, then at most one buy.

- [ ] **Step 1: Write failing tests**, one per rule, for an agent worth 10,000 USDT:
  - `"sizes a buy at 3, 5 and 10 percent by risk level"` → 300, 500, 1,000 USDT.
  - `"shrinks a buy to the room left in one stock"`: Balanced, 1,800 held → 200.
  - `"shrinks a buy to cash less the network cost"`; `"skips a buy under 10 USDT"`.
  - `"needs confidence 4 for Careful and 3 for Balanced"`.
  - `"picks the most confident buy, then the cheapest to trade, then by ticker"`.
  - `"sells the whole holding on a SELL view at or above the minimum confidence"`.
  - `"sells at an 8% loss for Balanced, not at 7.99%"`.
  - `"loss-limit sells still run with no views, after 10 orders, and after the daily loss"`.
  - `"no buy after 10 orders today"`; `"no buy after a 5% daily loss"`; `"no buy when the market is not tradable"`; `"no buy outside the allowed stocks"`; `"no buy and sell of the same stock in one cycle"`.
  - `"paused agents do nothing, including loss-limit sells"`; `"stopping agents sell everything"`.
  - `"a holding with no snapshot keeps its last value and its valuedAt"` (Review Focus 1).
  - `"views null gives the summary 'Could not form a view this time, so no new buys.'"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Every "no buy" outcome sets a plain-word `summary` naming the rule.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(paper): enforce agent limits`

### Task 4: Market snapshots and the tradable list

**Files:** Create `services/paperMarket.ts`, `scripts/paper-market.test.mjs`.

**Interfaces — Consumes:** `createBinanceGet` result, `parseRwaAssetRecords`, `isSpotEligibleAsset`. **Produces:**
```ts
type Candidate = { token: string; ticker: string; issuer: string; lastTestedAt: number | null; returnedMicros: bigint | null; listed: boolean }
type PricePoint = { observedAt: number; sellPriceMicros: bigint }
class PaperMarket {
  constructor(get: ReturnType<typeof createBinanceGet>, now?: () => number)
  loadAssets(): Promise<RwaAssetRecord[]>
  quote(direction: "BUY" | "SELL", token: string, amountIn: bigint): Promise<PaperQuote | null> // null = no liquidity
  testCandidates(assets: RwaAssetRecord[], known: Candidate[]): Promise<Candidate[]>
  snapshot(assets: RwaAssetRecord[], tokens: string[], history: Map<string, PricePoint[]>): Promise<StockSnapshot[]>
}
function chooseList(candidates: Candidate[]): string[]
function changePercent(history: PricePoint[], current: bigint, now: number, windowMs: number, toleranceMs: number): number | null
```

- [ ] **Step 1: Write failing tests** using a fake `get`:
  - `"converts 18-decimal USDT to micros and keeps token base units"`.
  - `"picks the route with the largest output using BigInt"`; `"rejects a route for the wrong chain, token or amount"`.
  - `"returns null for 40374 and 40367"`; other errors throw.
  - `"tests 40 candidates, oldest first, alternating issuers"`.
  - `"lists tokens returning at least 99 of 100 USDT, cheapest first, at most 20, one per ticker"`; 98.99 is excluded.
  - `"keeps a listed token that still passes ahead of a cheaper newcomer"`.
  - `"excludes TQQQ, SQQQ, SOXL, SOXS, UPRO, SPXU, TNA, TZA"` via `LEVERAGED_TICKERS`, on top of `isSpotEligibleAsset`.
  - `"tradable is false when openState is not true or the status is paused or closed"`; `openState: true` with a null status is tradable.
  - `"24h change needs a point within 1 hour of 24 hours ago, 7d within 6 hours"`, otherwise `null` (Review Focus 3).
  - `"a token whose quote is refused is left out, not priced at zero"` (Review Focus 2).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Gap = sell price against reference price, in percent.
- [ ] **Step 4: Run** the tests. Then run a one-off live check of 5 tokens with `.env.local`. Expected: at least one token returns 99 USDT or more.
- [ ] **Step 5: Commit** `feat(paper): choose and price stocks that can really be traded`

### Task 5: AI views

**Files:** Create `services/paperAgentViews.ts`, `scripts/paper-agent-views.test.mjs`. Modify `services/agentAnalysis.ts` (export `resolveModelConfig`, `readModelContent`).

**Interfaces — Produces:**
- `parseViews(content: string, snapshots: StockSnapshot[], style: Style): StockView[]`
- `requestViews(style: Style, snapshots: StockSnapshot[], options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<StockView[] | null>` (`null` on any failure; 30 s timeout; logs the cause without the key)

The model gets ticker and facts only. Expected JSON: `{"views":[{"ticker","action","confidence","reason","facts"}]}`. The prompt states the style's goal from the spec, that `null` means unknown, that waiting is a good answer, and that a move must exceed the round-trip cost.

- [ ] **Step 1: Write failing tests:**
  - `"returns one view per snapshot, with WAIT for any the model left out"`.
  - `"ignores a ticker that is not listed"`; `"an entry citing a null or unknown fact becomes WAIT"` (Review Focus 4).
  - `"an entry with confidence 0, 6 or 2.5, or a reason over 200 characters, becomes WAIT"`.
  - `"Dip buyer and Trend follower cannot BUY while 24h change is null; Gap finder can"`.
  - `"throws on text that is not the expected JSON"`; `"requestViews returns null on timeout, HTTP 500, bad JSON or no key"`.
  - `"the request holds no token address, agent or owner data"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** this file and `scripts/agent-control-plane.test.mjs` in parallel. Expected: PASS.
- [ ] **Step 5: Commit** `feat(paper): one shared AI view per style`

### Task 6: The cycle

**Files:** Create `services/paperCycle.ts`, `scripts/paper-cycle.test.mjs`.

**Interfaces — Consumes:** Tasks 2–5. **Produces:**
```ts
interface PaperStore {
  claimSlot(slot: number, workerId: string, now: number): Promise<{ scanId: string } | null>
  completeSlot(scanId: string, workerId: string, outcome: "DONE" | "NO_DATA", now: number): Promise<void>
  loadCandidates(): Promise<Candidate[]>; saveCandidates(rows: Candidate[]): Promise<void>
  loadHistory(tokens: string[], since: number): Promise<Map<string, PricePoint[]>>
  saveSnapshots(scanId: string, rows: StockSnapshot[]): Promise<void>
  saveViews(scanId: string, style: Style, views: StockView[] | null): Promise<void>
  loadViews(scanId: string, style: Style): Promise<{ views: StockView[] | null } | null> // outer null = not saved yet
  listRunnableAgents(scanId: string): Promise<Array<{ agent: PaperAgent; positions: Position[]; ordersToday: number }>> // ACTIVE or STOPPING, not yet decided
  commitDecision(input: { scanId: string; agent: PaperAgent; cashMicros: bigint; positions: Position[]; fills: Fill[]; missed: string[]; summary: string; dayUtc: string; dayStartValueMicros: bigint; status: AgentStatus; now: number }): Promise<boolean>
  heartbeat(workerId: string, now: number): Promise<void>; prune(before: number): Promise<void>
}
function runCycle(deps: { store: PaperStore; market: PaperMarket; views: typeof requestViews; now: () => number; workerId: string }): Promise<"RAN" | "ALREADY_DONE" | "NO_DATA">
```

- [ ] **Step 1: Write failing tests** with an in-memory store:
  - `"buys for a house agent and records quote, view and reason"`.
  - `"a held stock that left the list is still priced and can be sold"`.
  - `"no liquidity records a missed order and leaves the balance alone"`; it is planned again next cycle.
  - `"no stock data ends the slot as NO_DATA with no decisions"`.
  - `"AI failure still runs loss-limit sells"`.
  - `"a restart mid-cycle reuses saved views and skips agents already decided"`.
  - `"after six hours down, only the current slot runs"` (Review Focus 3).
  - `"one agent failing does not stop the others"`.
  - `"a new UTC day resets the day's starting value"`.
  - `"a stopping agent retires once it holds nothing, and stays STOPPING while a holding has no quote"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Slot = `Math.floor(now / 900_000)`. Quote sells first, then plan the buy again with the updated cash.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(paper): run the full agent cycle`

### Task 7: Store

**Files:** Create `services/paperAgentStore.ts`, `scripts/paper-store.postgres.mjs`. Modify `package.json` (`test:paper-postgres`), `.github/workflows/autonomous-agent-ci.yml` (PostgreSQL 16 service job running it).

**Interfaces — Produces:** `class PaperAgentStore implements PaperStore` with `constructor(databaseUrl?: string)`, `initialize()`, `close()`, `seedHouseAgents(now: number)`, `reconcile(agentId: string): Promise<boolean>`. URL from `WOLV_AGENT_DATABASE_URL`, then `WOLV_TRADING_DATABASE_URL`. Follow `services/browserTradeIntentStore.ts` for connection, TLS and migrations, with its own migration table and lock ID.

Tables, prefix `wolv_paper_`: `agents`, `scans` (`slot` unique, worker, lease expiry, outcome), `candidates`, `scan_prices`, `views` (unique scan+style+token), `decisions` (unique agent+scan), `orders` (references decision and scan; quote output, fill output, cost, cause, reason), `positions` (primary key agent+token), `heartbeats`. Checks: cash ≥ 0, quantity > 0.

- [ ] **Step 1: Write failing tests**, with the local-only, "test"-named database guard from `scripts/postgres-integration.test.mjs`. Drop only `wolv_paper_*` tables:
  - `"migrations run twice and from two connections at once"`.
  - `"two workers claiming one slot: exactly one wins"`; `"a slot is claimable again 5 minutes after an unfinished claim, never after completion"`.
  - `"two simultaneous commits for one agent and scan: one saves, one returns false, one set of orders"`.
  - `"an agent paused after it was read: commit returns false and writes nothing"` (Review Focus 5, by `version` and `status` under a row lock).
  - `"a failure part-way through a commit leaves cash, orders and positions unchanged"`.
  - `"seeding twice leaves three house agents with 10,000 USDT, Balanced, one per style"`.
  - `"cash and holdings rebuilt from orders match the saved account"`.
  - `"prune removes scan prices past 90 days and keeps decisions and orders"`.
- [ ] **Step 2: Run** against a disposable `postgres:16` container. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** this suite and `pnpm test:postgres` in parallel, each in its own container and port. Expected: PASS.
- [ ] **Step 5: Commit** `feat(paper): store agents, decisions and orders`

### Task 8: Worker

**Files:** Create `worker/paperWorker.ts`, `scripts/paper-worker.test.mjs`, `docs/paper-worker-deployment.md`. Modify `package.json` (`paper:worker`), `.env.example`.

**Interfaces — Produces:** `checkPaperWorkerEnvironment(env: Record<string, string | undefined>): string[]` (plain-word problems, empty = ready); `startPaperWorker(deps): { stop(): Promise<void> }`.

- [ ] **Step 1: Write failing tests:**
  - `"refuses to start with AGENT_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY set"`, without printing the value.
  - `"refuses to start when not enabled, or without a database or Binance credentials"`; a missing AI key is only a warning.
  - `"never overlaps cycles, and a failed cycle does not stop the next"`.
  - `"stop waits for the current cycle, then closes the store"`.
  - `"loads under plain Node"`: a child process with the worker flags imports the file and exits 0.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Check every 30 s, heartbeat every 30 s, prune daily. Do not load `.env.worker`, which holds the testnet agent's key.
- [ ] **Step 4: Write the deployment guide:** the existing image with start command `pnpm paper:worker`, needed variables, one instance, how to switch off.
- [ ] **Step 5: Run in parallel:** `pnpm test:logic`, `pnpm exec tsc --noEmit`, `pnpm lint`. Then `pnpm build`. Expected: all pass.
- [ ] **Step 6: Live check on a disposable local database:** run one real cycle with `.env.local`. Expected: a list of 1 to 20 stocks, three decisions with reasons, `reconcile` true for each agent. With no AI key, the reason is "Could not form a view this time, so no new buys." Report that as AI not tested live.
- [ ] **Step 7: Commit** `feat(paper): always-on worker for pretend-money agents`

## After this plan

The 7-day house-agent run needs a host, the production database setting and an AI key from the owner. Stage 2 (pages) can start once Task 7 is merged.
