import { randomUUID } from "node:crypto";
import postgres, { type Sql, type TransactionSql } from "postgres";
import {
  START_CASH_MICROS,
  type AgentStatus,
  type FactName,
  type PaperAgent,
  type Position,
  type RiskLevel,
  type StockSnapshot,
  type StockView,
  type Style,
} from "../lib/paperAgentTypes.ts";
import { postgresTlsOptions } from "../lib/postgresTls.ts";
import type { DecisionInput, PaperStore, RunnableAgent } from "./paperCycle.ts";
import type { Candidate, PricePoint } from "./paperMarket.ts";

const MIGRATION_LOCK_ID = 7_891_230_461;
const LEASE_MS = 5 * 60_000;

const HOUSE_AGENTS: ReadonlyArray<{ id: string; name: string; style: Style }> = [
  { id: "00000000-0000-4000-8000-000000000001", name: "WOLV Dip Buyer", style: "DIP_BUYER" },
  { id: "00000000-0000-4000-8000-000000000002", name: "WOLV Trend Follower", style: "TREND_FOLLOWER" },
  { id: "00000000-0000-4000-8000-000000000003", name: "WOLV Gap Finder", style: "GAP_FINDER" },
];

const TABLES = ["agents", "scans", "candidates", "scan_prices", "view_sets", "views", "decisions", "orders", "positions", "heartbeats"];
const STYLE_CHECK = "CHECK (style IN ('DIP_BUYER','TREND_FOLLOWER','GAP_FINDER'))";

const MIGRATIONS = [{
  version: 1,
  statements: [
    `CREATE TABLE wolv_paper_agents (
      agent_id uuid PRIMARY KEY,
      public_name text NOT NULL,
      owner_address text CHECK (owner_address = lower(owner_address)),
      style text NOT NULL ${STYLE_CHECK},
      risk text NOT NULL CHECK (risk IN ('CAREFUL','BALANCED','BOLD')),
      status text NOT NULL CHECK (status IN ('ACTIVE','PAUSED','STOPPING','RETIRED')),
      allowed_tokens text[],
      start_cash_micros numeric NOT NULL CHECK (start_cash_micros > 0),
      cash_micros numeric NOT NULL CHECK (cash_micros >= 0),
      day_utc date NOT NULL,
      day_start_value_micros numeric NOT NULL CHECK (day_start_value_micros >= 0),
      version integer NOT NULL DEFAULT 1,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL
    )`,
    `CREATE TABLE wolv_paper_scans (
      scan_id uuid PRIMARY KEY,
      slot bigint NOT NULL UNIQUE,
      worker_id text NOT NULL,
      lease_expires_at bigint NOT NULL,
      outcome text CHECK (outcome IN ('DONE','NO_DATA')),
      started_at bigint NOT NULL,
      completed_at bigint
    )`,
    `CREATE TABLE wolv_paper_candidates (
      token text PRIMARY KEY CHECK (token = lower(token)),
      ticker text NOT NULL,
      issuer text NOT NULL,
      last_tested_at bigint,
      returned_micros numeric,
      listed boolean NOT NULL
    )`,
    `CREATE TABLE wolv_paper_scan_prices (
      scan_id uuid NOT NULL REFERENCES wolv_paper_scans ON DELETE CASCADE,
      token text NOT NULL CHECK (token = lower(token)),
      ticker text NOT NULL,
      token_decimals integer NOT NULL,
      tradable boolean NOT NULL,
      buy_price_micros numeric NOT NULL CHECK (buy_price_micros > 0),
      sell_price_micros numeric NOT NULL CHECK (sell_price_micros > 0),
      reference_price_micros numeric,
      facts jsonb NOT NULL,
      observed_at bigint NOT NULL,
      PRIMARY KEY (scan_id, token)
    )`,
    "CREATE INDEX wolv_paper_scan_prices_history ON wolv_paper_scan_prices (token, observed_at)",
    `CREATE TABLE wolv_paper_view_sets (
      scan_id uuid NOT NULL REFERENCES wolv_paper_scans ON DELETE CASCADE,
      style text NOT NULL ${STYLE_CHECK},
      available boolean NOT NULL,
      PRIMARY KEY (scan_id, style)
    )`,
    `CREATE TABLE wolv_paper_views (
      scan_id uuid NOT NULL,
      style text NOT NULL,
      token text NOT NULL CHECK (token = lower(token)),
      action text NOT NULL CHECK (action IN ('BUY','SELL','WAIT')),
      confidence integer NOT NULL CHECK (confidence BETWEEN 1 AND 5),
      reason text NOT NULL,
      facts text[] NOT NULL,
      PRIMARY KEY (scan_id, style, token),
      FOREIGN KEY (scan_id, style) REFERENCES wolv_paper_view_sets ON DELETE CASCADE
    )`,
    `CREATE TABLE wolv_paper_decisions (
      decision_id uuid PRIMARY KEY,
      agent_id uuid NOT NULL REFERENCES wolv_paper_agents ON DELETE CASCADE,
      scan_id uuid NOT NULL REFERENCES wolv_paper_scans ON DELETE CASCADE,
      summary text NOT NULL,
      missed text[] NOT NULL,
      cash_micros numeric NOT NULL,
      value_micros numeric NOT NULL,
      day_utc date NOT NULL,
      decided_at bigint NOT NULL,
      UNIQUE (agent_id, scan_id)
    )`,
    "CREATE INDEX wolv_paper_decisions_recent ON wolv_paper_decisions (agent_id, decided_at DESC)",
    `CREATE TABLE wolv_paper_orders (
      order_id uuid PRIMARY KEY,
      decision_id uuid NOT NULL REFERENCES wolv_paper_decisions ON DELETE CASCADE,
      agent_id uuid NOT NULL REFERENCES wolv_paper_agents ON DELETE CASCADE,
      sequence integer NOT NULL,
      direction text NOT NULL CHECK (direction IN ('BUY','SELL')),
      token text NOT NULL CHECK (token = lower(token)),
      ticker text NOT NULL,
      amount_in numeric NOT NULL CHECK (amount_in > 0),
      quote_amount_out numeric NOT NULL CHECK (quote_amount_out > 0),
      amount_out numeric NOT NULL CHECK (amount_out >= 0),
      network_cost_micros numeric NOT NULL CHECK (network_cost_micros >= 0),
      cause text NOT NULL CHECK (cause IN ('VIEW','LOSS_LIMIT','STOP')),
      reason text NOT NULL,
      quote_fetched_at bigint NOT NULL,
      day_utc date NOT NULL,
      created_at bigint NOT NULL,
      UNIQUE (decision_id, sequence)
    )`,
    "CREATE INDEX wolv_paper_orders_day ON wolv_paper_orders (agent_id, day_utc)",
    `CREATE TABLE wolv_paper_positions (
      agent_id uuid NOT NULL REFERENCES wolv_paper_agents ON DELETE CASCADE,
      token text NOT NULL CHECK (token = lower(token)),
      ticker text NOT NULL,
      token_decimals integer NOT NULL,
      quantity numeric NOT NULL CHECK (quantity > 0),
      cost_micros numeric NOT NULL CHECK (cost_micros >= 0),
      last_value_micros numeric NOT NULL CHECK (last_value_micros >= 0),
      valued_at bigint NOT NULL,
      PRIMARY KEY (agent_id, token)
    )`,
    "CREATE TABLE wolv_paper_heartbeats (worker_id text PRIMARY KEY, last_seen_at bigint NOT NULL)",
    // Supabase can serve public-schema tables to browsers. No policies means nobody but the owner role reads them.
    ...TABLES.map((name) => `ALTER TABLE wolv_paper_${name} ENABLE ROW LEVEL SECURITY`),
  ],
}];

/** Durable record of pretend-money agents. The database enforces one decision per agent per scan. */
export class PaperAgentStore implements PaperStore {
  private readonly sql: Sql;
  private ready: Promise<void> | null = null;

  constructor(databaseUrl = process.env.WOLV_AGENT_DATABASE_URL || process.env.WOLV_TRADING_DATABASE_URL) {
    if (!databaseUrl || !isSafePostgresUrl(databaseUrl)) {
      throw new Error("The database address is missing or not usable. Set WOLV_AGENT_DATABASE_URL to a PostgreSQL address with a user and password.");
    }
    this.sql = postgres(databaseUrl, {
      max: 4, idle_timeout: 20, connect_timeout: 5, max_lifetime: 300, prepare: false,
      ssl: postgresTlsOptions(databaseUrl, isLocalDevelopmentUrl(databaseUrl)),
    });
  }

  initialize(): Promise<void> {
    this.ready ??= this.runMigrations().catch((error) => { this.ready = null; throw error; });
    return this.ready;
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  async seedHouseAgents(now: number): Promise<void> {
    const cash = START_CASH_MICROS.toString();
    for (const house of HOUSE_AGENTS) {
      await this.sql`
        INSERT INTO wolv_paper_agents (agent_id, public_name, style, risk, status, start_cash_micros, cash_micros, day_utc, day_start_value_micros, created_at, updated_at)
        VALUES (${house.id}, ${house.name}, ${house.style}, 'BALANCED', 'ACTIVE', ${cash}, ${cash}, ${utcDay(now)}, ${cash}, ${now}, ${now})
        ON CONFLICT (agent_id) DO NOTHING`;
    }
  }

  async claimSlot(slot: number, workerId: string, now: number): Promise<{ scanId: string } | null> {
    const rows = await this.sql`
      INSERT INTO wolv_paper_scans (scan_id, slot, worker_id, lease_expires_at, started_at)
      VALUES (${randomUUID()}, ${slot}, ${workerId}, ${now + LEASE_MS}, ${now})
      ON CONFLICT (slot) DO UPDATE SET worker_id = EXCLUDED.worker_id, lease_expires_at = EXCLUDED.lease_expires_at
        WHERE wolv_paper_scans.outcome IS NULL AND wolv_paper_scans.lease_expires_at <= ${now}
      RETURNING scan_id`;
    return rows.length ? { scanId: String(rows[0].scan_id) } : null;
  }

  async completeSlot(scanId: string, workerId: string, outcome: "DONE" | "NO_DATA", now: number): Promise<void> {
    await this.sql`
      UPDATE wolv_paper_scans SET outcome = ${outcome}, completed_at = ${now}
      WHERE scan_id = ${scanId} AND worker_id = ${workerId} AND outcome IS NULL`;
  }

  async loadCandidates(): Promise<Candidate[]> {
    const rows = await this.sql`SELECT * FROM wolv_paper_candidates`;
    return rows.map((row) => ({
      token: String(row.token), ticker: String(row.ticker), issuer: String(row.issuer),
      lastTestedAt: row.last_tested_at === null ? null : Number(row.last_tested_at),
      returnedMicros: row.returned_micros === null ? null : BigInt(row.returned_micros),
      listed: row.listed === true,
    }));
  }

  async saveCandidates(rows: Candidate[]): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map((row) => ({
      token: row.token.toLowerCase(), ticker: row.ticker, issuer: row.issuer, last_tested_at: row.lastTestedAt,
      returned_micros: row.returnedMicros?.toString() ?? null, listed: row.listed,
    }));
    await this.sql`
      INSERT INTO wolv_paper_candidates ${this.sql(values)}
      ON CONFLICT (token) DO UPDATE SET ticker = EXCLUDED.ticker, issuer = EXCLUDED.issuer,
        last_tested_at = EXCLUDED.last_tested_at, returned_micros = EXCLUDED.returned_micros, listed = EXCLUDED.listed`;
  }

  async loadHistory(tokens: string[], since: number): Promise<Map<string, PricePoint[]>> {
    const history = new Map<string, PricePoint[]>();
    if (tokens.length === 0) return history;
    const rows = await this.sql`
      SELECT token, observed_at, sell_price_micros FROM wolv_paper_scan_prices
      WHERE token IN ${this.sql(tokens.map((token) => token.toLowerCase()))} AND observed_at >= ${since}
      ORDER BY observed_at`;
    for (const row of rows) {
      const points = history.get(String(row.token)) ?? [];
      points.push({ observedAt: Number(row.observed_at), sellPriceMicros: BigInt(row.sell_price_micros) });
      history.set(String(row.token), points);
    }
    return history;
  }

  async saveSnapshots(scanId: string, rows: StockSnapshot[]): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map((row) => ({
      scan_id: scanId, token: row.token.toLowerCase(), ticker: row.ticker, token_decimals: row.tokenDecimals, tradable: row.tradable,
      buy_price_micros: row.buyPriceMicros.toString(), sell_price_micros: row.sellPriceMicros.toString(),
      reference_price_micros: row.referencePriceMicros?.toString() ?? null,
      facts: this.sql.json(row.facts), observed_at: row.observedAt,
    }));
    await this.sql`
      INSERT INTO wolv_paper_scan_prices ${this.sql(values)}
      ON CONFLICT (scan_id, token) DO UPDATE SET tradable = EXCLUDED.tradable, buy_price_micros = EXCLUDED.buy_price_micros,
        sell_price_micros = EXCLUDED.sell_price_micros, reference_price_micros = EXCLUDED.reference_price_micros,
        facts = EXCLUDED.facts, observed_at = EXCLUDED.observed_at`;
  }

  async saveViews(scanId: string, style: Style, views: StockView[] | null): Promise<void> {
    await this.sql.begin(async (transaction) => {
      const created = await transaction`
        INSERT INTO wolv_paper_view_sets (scan_id, style, available) VALUES (${scanId}, ${style}, ${views !== null})
        ON CONFLICT DO NOTHING RETURNING scan_id`;
      if (created.length === 0) return;
      for (const view of views ?? []) {
        await transaction`
          INSERT INTO wolv_paper_views (scan_id, style, token, action, confidence, reason, facts)
          VALUES (${scanId}, ${style}, ${view.token.toLowerCase()}, ${view.action}, ${view.confidence}, ${view.reason}, ${view.facts})`;
      }
    });
  }

  async loadViews(scanId: string, style: Style): Promise<{ views: StockView[] | null } | null> {
    const [set] = await this.sql`SELECT available FROM wolv_paper_view_sets WHERE scan_id = ${scanId} AND style = ${style}`;
    if (!set) return null;
    if (set.available !== true) return { views: null };
    const rows = await this.sql`SELECT * FROM wolv_paper_views WHERE scan_id = ${scanId} AND style = ${style} ORDER BY token`;
    return {
      views: rows.map((row) => ({
        token: String(row.token), action: row.action as StockView["action"], confidence: Number(row.confidence),
        reason: String(row.reason), facts: row.facts as FactName[],
      })),
    };
  }

  async listRunnableAgents(scanId: string, dayUtc: string): Promise<RunnableAgent[]> {
    // One snapshot, so an agent's cash and holdings always belong together.
    return this.sql.begin("isolation level repeatable read read only", async (transaction) => {
      const agents = await transaction`
        SELECT a.*, a.day_utc::text AS day, (
          SELECT count(*) FROM wolv_paper_orders o WHERE o.agent_id = a.agent_id AND o.day_utc = ${dayUtc}::date AND o.cause = 'VIEW'
        ) AS orders_today
        FROM wolv_paper_agents a
        WHERE a.status IN ('ACTIVE','STOPPING')
          AND NOT EXISTS (SELECT 1 FROM wolv_paper_decisions d WHERE d.agent_id = a.agent_id AND d.scan_id = ${scanId})
        ORDER BY a.created_at, a.agent_id`;
      const positions = await transaction`SELECT * FROM wolv_paper_positions ORDER BY token`;
      return agents.map((row) => ({
        agent: parseAgent(row),
        positions: positions.filter((position) => position.agent_id === row.agent_id).map(parsePosition),
        ordersToday: Number(row.orders_today),
      }));
    }) as Promise<RunnableAgent[]>;
  }

  /** Saves everything or nothing. false means the agent changed, or this scan was already decided. */
  async commitDecision(input: DecisionInput): Promise<boolean> {
    return this.sql.begin(async (transaction) => {
      const [current] = await transaction`SELECT version, status FROM wolv_paper_agents WHERE agent_id = ${input.agent.id} FOR UPDATE`;
      if (!current || Number(current.version) !== input.agent.version || current.status !== input.agent.status) return false;
      const value = input.positions.reduce((total, position) => total + position.lastValueMicros, input.cashMicros);
      const decisionId = randomUUID();
      const decided = await transaction`
        INSERT INTO wolv_paper_decisions (decision_id, agent_id, scan_id, summary, missed, cash_micros, value_micros, day_utc, decided_at)
        VALUES (${decisionId}, ${input.agent.id}, ${input.scanId}, ${input.summary}, ${input.missed}, ${input.cashMicros.toString()}, ${value.toString()}, ${input.dayUtc}, ${input.now})
        ON CONFLICT (agent_id, scan_id) DO NOTHING RETURNING decision_id`;
      if (decided.length === 0) return false;
      await insertOrders(transaction, decisionId, input);
      await transaction`DELETE FROM wolv_paper_positions WHERE agent_id = ${input.agent.id}`;
      for (const position of input.positions) {
        await transaction`
          INSERT INTO wolv_paper_positions (agent_id, token, ticker, token_decimals, quantity, cost_micros, last_value_micros, valued_at)
          VALUES (${input.agent.id}, ${position.token.toLowerCase()}, ${position.ticker}, ${position.tokenDecimals}, ${position.quantity.toString()},
            ${position.costMicros.toString()}, ${position.lastValueMicros.toString()}, ${position.valuedAt})`;
      }
      await transaction`
        UPDATE wolv_paper_agents SET cash_micros = ${input.cashMicros.toString()}, status = ${input.status}, day_utc = ${input.dayUtc},
          day_start_value_micros = ${input.dayStartValueMicros.toString()}, version = version + 1, updated_at = ${input.now}
        WHERE agent_id = ${input.agent.id}`;
      return true;
    }) as Promise<boolean>;
  }

  /** Rebuilds cash and holdings from the order history and compares them with the saved account. */
  async reconcile(agentId: string): Promise<boolean> {
    const [agent] = await this.sql`
      SELECT a.cash_micros = a.start_cash_micros + coalesce(sum(CASE o.direction
          WHEN 'BUY' THEN -(o.amount_in + o.network_cost_micros)
          WHEN 'SELL' THEN o.amount_out - o.network_cost_micros END), 0) AS cash_matches
      FROM wolv_paper_agents a LEFT JOIN wolv_paper_orders o USING (agent_id)
      WHERE a.agent_id = ${agentId} GROUP BY a.agent_id`;
    if (!agent) throw new Error("That agent does not exist.");
    const differences = await this.sql`
      WITH traded AS (
        SELECT token, sum(CASE direction WHEN 'BUY' THEN amount_out ELSE -amount_in END) AS quantity
        FROM wolv_paper_orders WHERE agent_id = ${agentId} GROUP BY token
      ), held AS (SELECT token, quantity FROM wolv_paper_positions WHERE agent_id = ${agentId})
      SELECT 1 FROM traded FULL JOIN held USING (token)
      WHERE coalesce(traded.quantity, 0) <> coalesce(held.quantity, 0) LIMIT 1`;
    return agent.cash_matches === true && differences.length === 0;
  }

  async heartbeat(workerId: string, now: number): Promise<void> {
    await this.sql`
      INSERT INTO wolv_paper_heartbeats (worker_id, last_seen_at) VALUES (${workerId}, ${now})
      ON CONFLICT (worker_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`;
  }

  async prune(before: number): Promise<void> {
    await this.sql`DELETE FROM wolv_paper_scan_prices WHERE observed_at < ${before}`;
  }

  private async runMigrations(): Promise<void> {
    await this.sql.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_ID})`;
      const [table] = await transaction`SELECT to_regclass('public.wolv_paper_schema_migrations') AS relation`;
      if (!table?.relation) {
        await transaction`CREATE TABLE wolv_paper_schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        await transaction`ALTER TABLE wolv_paper_schema_migrations ENABLE ROW LEVEL SECURITY`;
      }
      for (const migration of MIGRATIONS) {
        const applied = await transaction`SELECT version FROM wolv_paper_schema_migrations WHERE version = ${migration.version}`;
        if (applied.length) continue;
        for (const statement of migration.statements) await transaction.unsafe(statement);
        await transaction`INSERT INTO wolv_paper_schema_migrations (version) VALUES (${migration.version})`;
      }
    });
  }
}

async function insertOrders(transaction: TransactionSql, decisionId: string, input: DecisionInput): Promise<void> {
  for (const [sequence, fill] of input.fills.entries()) {
    await transaction`
      INSERT INTO wolv_paper_orders (order_id, decision_id, agent_id, sequence, direction, token, ticker, amount_in, quote_amount_out, amount_out,
        network_cost_micros, cause, reason, quote_fetched_at, day_utc, created_at)
      VALUES (${randomUUID()}, ${decisionId}, ${input.agent.id}, ${sequence}, ${fill.direction}, ${fill.token.toLowerCase()}, ${fill.ticker},
        ${fill.amountIn.toString()}, ${fill.quoteAmountOut.toString()}, ${fill.amountOut.toString()}, ${fill.networkCostMicros.toString()},
        ${fill.cause}, ${fill.reason}, ${fill.quoteFetchedAt}, ${input.dayUtc}, ${input.now})`;
  }
}

function parseAgent(row: Record<string, unknown>): PaperAgent {
  return {
    id: String(row.agent_id),
    publicName: String(row.public_name),
    ownerAddress: row.owner_address === null ? null : String(row.owner_address),
    style: row.style as Style,
    risk: row.risk as RiskLevel,
    status: row.status as AgentStatus,
    allowedTokens: row.allowed_tokens as string[] | null,
    cashMicros: BigInt(String(row.cash_micros)),
    dayUtc: String(row.day),
    dayStartValueMicros: BigInt(String(row.day_start_value_micros)),
    version: Number(row.version),
  };
}

function parsePosition(row: Record<string, unknown>): Position {
  return {
    token: String(row.token),
    ticker: String(row.ticker),
    tokenDecimals: Number(row.token_decimals),
    quantity: BigInt(String(row.quantity)),
    costMicros: BigInt(String(row.cost_micros)),
    lastValueMicros: BigInt(String(row.last_value_micros)),
    valuedAt: Number(row.valued_at),
  };
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function isSafePostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol) && url.hostname.length > 0 && url.username.length > 0 &&
      url.password.length > 0 && !["disable", "allow", "prefer"].includes(url.searchParams.get("sslmode") ?? "");
  } catch {
    return false;
  }
}

function isLocalDevelopmentUrl(value: string): boolean {
  if (process.env.NODE_ENV === "production") return false;
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(value).hostname);
}
