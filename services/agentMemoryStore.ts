import "server-only";
import { createHash, randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import {
  assertAgentTransition,
  createSnapshotHash,
  type AgentDirection,
  type AgentRunInput,
  type AgentState,
  type AssetVersionInput,
  type MarketObservationInput,
  type PolicyDecision,
  type RiskPolicy,
  type TradeProposalInput,
  validateRiskPolicy,
} from "../lib/agentControlPlane.ts";
import {
  AGENT_SESSION_TESTNET_CHAIN_ID,
  AGENT_SESSION_VALIDITY_SECONDS,
} from "../lib/agentSessionPlan.ts";
import { postgresTlsOptions } from "../lib/postgresTls.ts";

const MIGRATIONS = [{
  version: 1,
  statements: [
    `CREATE TABLE wolv_agent_asset_history (
      asset_id uuid PRIMARY KEY,
      chain_id integer NOT NULL CHECK (chain_id > 0),
      token_address text NOT NULL,
      ticker text NOT NULL,
      platform text NOT NULL,
      decimals integer CHECK (decimals BETWEEN 0 AND 255),
      share_denomination jsonb,
      metadata_source text NOT NULL,
      observed_at timestamptz NOT NULL,
      block_number numeric,
      block_hash text,
      metadata jsonb NOT NULL,
      metadata_hash char(64) NOT NULL,
      UNIQUE (chain_id, token_address, metadata_hash)
    )`,
    `CREATE INDEX wolv_agent_asset_lookup
      ON wolv_agent_asset_history (chain_id, lower(token_address), observed_at DESC)`,
    `CREATE TABLE wolv_agent_market_observations (
      observation_id uuid PRIMARY KEY,
      asset_id uuid NOT NULL REFERENCES wolv_agent_asset_history(asset_id),
      price numeric NOT NULL CHECK (price > 0),
      reference_price numeric CHECK (reference_price IS NULL OR reference_price > 0),
      bid numeric CHECK (bid IS NULL OR bid > 0),
      ask numeric CHECK (ask IS NULL OR ask > 0),
      spread_percent numeric,
      currency text NOT NULL,
      price_kind text NOT NULL CHECK (price_kind IN ('INDICATIVE','EXECUTABLE')),
      source text NOT NULL,
      provider_timestamp timestamptz NOT NULL,
      ingested_at timestamptz NOT NULL,
      freshness_ms integer NOT NULL CHECK (freshness_ms > 0),
      verification_status text NOT NULL CHECK (verification_status IN ('VERIFIED','UNVERIFIED','REJECTED')),
      provenance jsonb NOT NULL,
      idempotency_key char(64) NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX wolv_agent_observations_asset_time
      ON wolv_agent_market_observations (asset_id, provider_timestamp DESC, observation_id)`,
    `CREATE INDEX wolv_agent_observations_source_time
      ON wolv_agent_market_observations (source, provider_timestamp DESC)`,
    `CREATE TABLE wolv_agent_market_candles (
      candle_id uuid PRIMARY KEY,
      asset_id uuid NOT NULL REFERENCES wolv_agent_asset_history(asset_id),
      interval text NOT NULL,
      open_price numeric NOT NULL CHECK (open_price > 0),
      high_price numeric NOT NULL CHECK (high_price > 0),
      low_price numeric NOT NULL CHECK (low_price > 0),
      close_price numeric NOT NULL CHECK (close_price > 0),
      volume numeric CHECK (volume IS NULL OR volume >= 0),
      opening_at timestamptz NOT NULL,
      closing_at timestamptz NOT NULL,
      provider text NOT NULL,
      verification_status text NOT NULL CHECK (verification_status IN ('VERIFIED','UNVERIFIED','REJECTED')),
      provenance jsonb NOT NULL,
      CHECK (low_price <= open_price AND low_price <= close_price),
      CHECK (high_price >= open_price AND high_price >= close_price),
      CHECK (closing_at > opening_at),
      UNIQUE (asset_id, interval, opening_at, provider)
    )`,
    `CREATE INDEX wolv_agent_candles_asset_interval_time
      ON wolv_agent_market_candles (asset_id, interval, opening_at DESC)`,
    `CREATE TABLE wolv_agent_runs (
      run_id uuid PRIMARY KEY,
      agent_id text NOT NULL,
      strategy_id text NOT NULL,
      strategy_version text NOT NULL,
      trigger_type text NOT NULL,
      started_at timestamptz NOT NULL,
      ended_at timestamptz,
      run_status text NOT NULL CHECK (run_status IN (
        'IDLE','INITIALIZING','MONITORING','OBSERVATION_RECORDED','OPPORTUNITY_DETECTED',
        'ANALYZING','ANALYSIS_COMPLETED','POLICY_VALIDATION','POLICY_APPROVED',
        'POLICY_REJECTED','PROPOSAL_CREATED','AWAITING_USER_APPROVAL','USER_APPROVED',
        'USER_REJECTED','EXPIRED','EXECUTION_BLOCKED','COMPLETED','FAILED','STOPPED'
      )),
      configuration jsonb NOT NULL,
      termination_reason text
    )`,
    `CREATE INDEX wolv_agent_runs_status_started
      ON wolv_agent_runs (run_status, started_at DESC)`,
    `CREATE UNIQUE INDEX wolv_agent_run_single_flight
      ON wolv_agent_runs (agent_id)
      WHERE run_status IN (
        'INITIALIZING','MONITORING','OBSERVATION_RECORDED','OPPORTUNITY_DETECTED',
        'ANALYZING','ANALYSIS_COMPLETED','POLICY_VALIDATION','POLICY_APPROVED',
        'PROPOSAL_CREATED','AWAITING_USER_APPROVAL','USER_APPROVED'
      )`,
    `CREATE TABLE wolv_agent_events (
      event_id uuid PRIMARY KEY,
      run_id uuid REFERENCES wolv_agent_runs(run_id),
      event_type text NOT NULL,
      occurred_at timestamptz NOT NULL,
      sequence_number bigint NOT NULL,
      correlation_id text NOT NULL,
      event_payload jsonb NOT NULL,
      source_provenance jsonb NOT NULL,
      previous_event_id uuid REFERENCES wolv_agent_events(event_id),
      UNIQUE (run_id, sequence_number)
    )`,
    `CREATE INDEX wolv_agent_events_run_sequence
      ON wolv_agent_events (run_id, sequence_number)`,
    `CREATE OR REPLACE FUNCTION wolv_agent_events_are_append_only()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'wolv_agent_events is append-only';
      END;
      $$`,
    `CREATE TRIGGER wolv_agent_events_no_update
      BEFORE UPDATE OR DELETE ON wolv_agent_events
      FOR EACH ROW EXECUTE FUNCTION wolv_agent_events_are_append_only()`,
    `CREATE TABLE wolv_agent_opportunities (
      opportunity_id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES wolv_agent_runs(run_id),
      asset_id uuid NOT NULL REFERENCES wolv_agent_asset_history(asset_id),
      direction text NOT NULL CHECK (direction IN ('BUY','SELL')),
      strategy_id text NOT NULL,
      strategy_version text NOT NULL,
      detected_at timestamptz NOT NULL,
      evidence jsonb NOT NULL,
      reference_prices jsonb NOT NULL,
      spread_percent numeric NOT NULL,
      historical_context jsonb NOT NULL,
      analysis_id uuid,
      opportunity_status text NOT NULL CHECK (opportunity_status IN ('DETECTED','EXPIRED','OUTCOME_RECORDED','REJECTED')),
      expires_at timestamptz NOT NULL,
      outcome jsonb,
      detection_key char(64) NOT NULL UNIQUE
    )`,
    `CREATE INDEX wolv_agent_opportunities_asset_detected
      ON wolv_agent_opportunities (asset_id, detected_at DESC)`,
    `CREATE INDEX wolv_agent_opportunities_status_expiry
      ON wolv_agent_opportunities (opportunity_status, expires_at)`,
    `CREATE TABLE wolv_agent_analyses (
      analysis_id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES wolv_agent_runs(run_id),
      opportunity_id uuid NOT NULL REFERENCES wolv_agent_opportunities(opportunity_id),
      evidence_references jsonb NOT NULL,
      model_identifier text NOT NULL,
      model_version text,
      analyzed_at timestamptz NOT NULL,
      reasoning_summary text NOT NULL,
      recommendation text NOT NULL,
      risks jsonb NOT NULL,
      invalidating_conditions jsonb NOT NULL,
      structured_result jsonb NOT NULL,
      CHECK (length(reasoning_summary) <= 4000)
    )`,
    `CREATE INDEX wolv_agent_analyses_opportunity_time
      ON wolv_agent_analyses (opportunity_id, analyzed_at DESC)`,
    `CREATE TABLE wolv_strategy_evaluations (
      evaluation_id uuid PRIMARY KEY,
      strategy_id text NOT NULL,
      strategy_version text NOT NULL,
      window_start timestamptz NOT NULL,
      window_end timestamptz NOT NULL,
      opportunities_evaluated integer NOT NULL CHECK (opportunities_evaluated >= 0),
      expected_outcome jsonb NOT NULL,
      observed_outcome jsonb NOT NULL,
      evaluated_at timestamptz NOT NULL,
      performance_metrics jsonb NOT NULL,
      methodology text NOT NULL,
      CHECK (window_end > window_start)
    )`,
    `CREATE INDEX wolv_strategy_evaluations_version_time
      ON wolv_strategy_evaluations (strategy_id, strategy_version, evaluated_at DESC)`,
    `CREATE TABLE wolv_agent_risk_policies (
      policy_id uuid PRIMARY KEY,
      policy_name text NOT NULL,
      version text NOT NULL,
      policy_document jsonb NOT NULL,
      created_at timestamptz NOT NULL,
      active boolean NOT NULL DEFAULT false,
      UNIQUE (policy_name, version)
    )`,
    `CREATE UNIQUE INDEX wolv_agent_one_active_policy
      ON wolv_agent_risk_policies (policy_name) WHERE active`,
    `CREATE TABLE wolv_agent_policy_decisions (
      decision_id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES wolv_agent_runs(run_id),
      opportunity_id uuid REFERENCES wolv_agent_opportunities(opportunity_id),
      policy_version text NOT NULL,
      input_snapshot_hash char(64) NOT NULL,
      evaluated_at timestamptz NOT NULL,
      accepted boolean NOT NULL,
      refusal_reasons jsonb NOT NULL
    )`,
    `CREATE INDEX wolv_agent_policy_decisions_run_time
      ON wolv_agent_policy_decisions (run_id, evaluated_at DESC)`,
    `CREATE TABLE wolv_agent_proposals (
      proposal_id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES wolv_agent_runs(run_id),
      opportunity_id uuid NOT NULL REFERENCES wolv_agent_opportunities(opportunity_id),
      asset_id uuid NOT NULL REFERENCES wolv_agent_asset_history(asset_id),
      direction text NOT NULL CHECK (direction IN ('BUY','SELL')),
      intended_amount numeric NOT NULL CHECK (intended_amount > 0),
      quote_reference text,
      expected_input numeric,
      expected_output numeric,
      maximum_slippage_bps integer NOT NULL CHECK (maximum_slippage_bps BETWEEN 0 AND 10000),
      notional_value numeric NOT NULL CHECK (notional_value > 0),
      policy_result jsonb NOT NULL,
      analysis_id uuid NOT NULL REFERENCES wolv_agent_analyses(analysis_id),
      expires_at timestamptz NOT NULL,
      risks jsonb NOT NULL,
      user_explanation text NOT NULL,
      proposal_hash char(64) NOT NULL,
      proposal_status text NOT NULL CHECK (proposal_status IN (
        'AWAITING_USER_APPROVAL','USER_REJECTED','EXPIRED','REVOKED','EXECUTION_BLOCKED'
      )),
      user_decision text,
      decision_at timestamptz,
      approved_proposal_hash char(64),
      created_at timestamptz NOT NULL
    )`,
    `CREATE INDEX wolv_agent_proposals_status_expiry
      ON wolv_agent_proposals (proposal_status, expires_at)`,
    `CREATE TABLE wolv_agent_control (
      control_id boolean PRIMARY KEY DEFAULT true CHECK (control_id),
      emergency_stop boolean NOT NULL DEFAULT true,
      stop_monitoring boolean NOT NULL DEFAULT true,
      reject_new_opportunities boolean NOT NULL DEFAULT true,
      stop_reason text NOT NULL DEFAULT 'Agent control plane is disabled until explicitly configured.',
      permission_expires_at timestamptz,
      updated_at timestamptz NOT NULL
    )`,
    `INSERT INTO wolv_agent_control (control_id, updated_at)
      VALUES (true, now()) ON CONFLICT (control_id) DO NOTHING`,
    `CREATE OR REPLACE FUNCTION wolv_agent_proposals_material_immutable()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (to_jsonb(NEW) - ARRAY['proposal_status','user_decision','decision_at','approved_proposal_hash'])
          IS DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['proposal_status','user_decision','decision_at','approved_proposal_hash']) THEN
          RAISE EXCEPTION 'wolv_agent_proposals material fields are immutable';
        END IF;
        RETURN NEW;
      END;
      $$`,
    `CREATE TRIGGER wolv_agent_proposals_immutable_material
      BEFORE UPDATE ON wolv_agent_proposals
      FOR EACH ROW EXECUTE FUNCTION wolv_agent_proposals_material_immutable()`,
  ],
}, {
  version: 2,
  statements: [
    `ALTER TABLE wolv_agent_runs
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `DROP INDEX wolv_agent_run_single_flight`,
    `CREATE UNIQUE INDEX wolv_agent_run_single_flight
      ON wolv_agent_runs (owner_address, agent_id)
      WHERE run_status IN (
        'INITIALIZING','MONITORING','OBSERVATION_RECORDED','OPPORTUNITY_DETECTED',
        'ANALYZING','ANALYSIS_COMPLETED','POLICY_VALIDATION','POLICY_APPROVED',
        'PROPOSAL_CREATED','AWAITING_USER_APPROVAL','USER_APPROVED'
      )`,
    `ALTER TABLE wolv_agent_events
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `ALTER TABLE wolv_agent_events
      ADD COLUMN idempotency_key text`,
    `ALTER TABLE wolv_agent_market_observations
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `ALTER TABLE wolv_agent_market_candles
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `DO $$
      DECLARE constraint_name text;
      BEGIN
        SELECT conname INTO constraint_name FROM pg_constraint
        WHERE conrelid = 'wolv_agent_market_observations'::regclass
          AND contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (idempotency_key)';
        IF constraint_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE wolv_agent_market_observations DROP CONSTRAINT %I', constraint_name);
        END IF;
      END $$`,
    `ALTER TABLE wolv_agent_market_observations
      ADD CONSTRAINT wolv_agent_market_observations_owner_idempotency_key
      UNIQUE (owner_address, idempotency_key)`,
    `DO $$
      DECLARE constraint_name text;
      BEGIN
        SELECT conname INTO constraint_name FROM pg_constraint
        WHERE conrelid = 'wolv_agent_market_candles'::regclass
          AND contype = 'u'
          AND pg_get_constraintdef(oid) = 'UNIQUE (asset_id, interval, opening_at, provider)';
        IF constraint_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE wolv_agent_market_candles DROP CONSTRAINT %I', constraint_name);
        END IF;
      END $$`,
    `ALTER TABLE wolv_agent_market_candles
      ADD CONSTRAINT wolv_agent_candle_owner_key
      UNIQUE (owner_address, asset_id, interval, opening_at, provider)`,
    `ALTER TABLE wolv_agent_opportunities
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `DO $$
      DECLARE constraint_name text;
      BEGIN
        SELECT conname INTO constraint_name FROM pg_constraint
        WHERE conrelid = 'wolv_agent_opportunities'::regclass
          AND contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (detection_key)';
        IF constraint_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE wolv_agent_opportunities DROP CONSTRAINT %I', constraint_name);
        END IF;
      END $$`,
    `ALTER TABLE wolv_agent_opportunities
      ADD CONSTRAINT wolv_agent_opportunities_owner_detection_key
      UNIQUE (owner_address, detection_key)`,
    `ALTER TABLE wolv_strategy_evaluations
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `ALTER TABLE wolv_agent_risk_policies
      ADD COLUMN owner_address text NOT NULL DEFAULT 'legacy'`,
    `DO $$
      DECLARE constraint_name text;
      BEGIN
        SELECT conname INTO constraint_name FROM pg_constraint
        WHERE conrelid = 'wolv_agent_risk_policies'::regclass
          AND contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (policy_name, version)';
        IF constraint_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE wolv_agent_risk_policies DROP CONSTRAINT %I', constraint_name);
        END IF;
      END $$`,
    `ALTER TABLE wolv_agent_risk_policies
      ADD CONSTRAINT wolv_agent_risk_policies_owner_name_version_key
      UNIQUE (owner_address, policy_name, version)`,
    `CREATE INDEX wolv_agent_runs_owner_started
      ON wolv_agent_runs (owner_address, started_at DESC)`,
    `CREATE INDEX wolv_agent_observations_owner_asset_time
      ON wolv_agent_market_observations (owner_address, asset_id, provider_timestamp DESC)`,
    `CREATE INDEX wolv_agent_candles_owner_asset_time
      ON wolv_agent_market_candles (owner_address, asset_id, interval, opening_at DESC)`,
    `CREATE INDEX wolv_agent_events_owner_time
      ON wolv_agent_events (owner_address, occurred_at DESC, event_id DESC)`,
    `CREATE UNIQUE INDEX wolv_agent_events_owner_idempotency
      ON wolv_agent_events (owner_address, idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `DROP INDEX wolv_agent_one_active_policy`,
    `CREATE UNIQUE INDEX wolv_agent_one_active_policy
      ON wolv_agent_risk_policies (owner_address, policy_name) WHERE active`,
  ],
}, {
  version: 3,
  statements: [
    `CREATE TABLE wolv_agent_session_plans (
      session_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      provider text NOT NULL CHECK (provider = 'zerodev'),
      mode text NOT NULL CHECK (mode = 'simulation-only'),
      chain_id integer NOT NULL CHECK (chain_id = 97),
      status text NOT NULL CHECK (status IN ('PREPARED','REVOKED','EXPIRED')),
      plan_document jsonb NOT NULL,
      plan_hash char(64) NOT NULL,
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      revoked_at timestamptz,
      revocation_reason text,
      UNIQUE (owner_address, plan_hash)
    )`,
    `CREATE INDEX wolv_agent_session_plans_owner_status
      ON wolv_agent_session_plans (owner_address, status, expires_at DESC)`,
  ],
}, {
  version: 4,
  statements: [
    `CREATE TABLE wolv_dynamic_strategy_cycles (
      cycle_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      chain_id integer NOT NULL CHECK (chain_id IN (56,97)),
      observed_at timestamptz NOT NULL,
      metrics jsonb NOT NULL,
      provenance jsonb NOT NULL,
      mode text NOT NULL CHECK (mode IN ('PEAK_DEFENSE','OFF_HOURS_ALPHA')),
      market_session text NOT NULL CHECK (market_session IN ('US_REGULAR','US_CLOSED')),
      action text NOT NULL CHECK (action IN ('MONITOR','PROPOSE')),
      accepted boolean NOT NULL,
      reasons jsonb NOT NULL,
      warnings jsonb NOT NULL,
      liquidity_change_percent numeric NOT NULL,
      execution_enabled boolean NOT NULL DEFAULT false CHECK (execution_enabled = false),
      idempotency_key char(64) NOT NULL,
      evaluated_at timestamptz NOT NULL,
      UNIQUE (owner_address, idempotency_key)
    )`,
    `CREATE INDEX wolv_dynamic_strategy_cycles_owner_time
      ON wolv_dynamic_strategy_cycles (owner_address, observed_at DESC, cycle_id DESC)`,
    `CREATE INDEX wolv_dynamic_strategy_cycles_owner_chain
      ON wolv_dynamic_strategy_cycles (owner_address, chain_id, evaluated_at DESC)`,
  ],
}, {
  version: 5,
  statements: [
    `CREATE TABLE wolv_dynamic_strategy_runs (
      run_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      chain_id integer NOT NULL CHECK (chain_id IN (56,97)),
      run_key char(64) NOT NULL,
      status text NOT NULL CHECK (status IN ('RUNNING','COMPLETED','FAILED')),
      started_at timestamptz NOT NULL,
      completed_at timestamptz,
      last_error text,
      UNIQUE (owner_address, chain_id, run_key)
    )`,
    `CREATE INDEX wolv_dynamic_strategy_runs_owner_status_time
      ON wolv_dynamic_strategy_runs (owner_address, chain_id, status, started_at DESC)`,
    `CREATE OR REPLACE FUNCTION wolv_dynamic_strategy_runs_no_terminal_update()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'RUNNING' THEN
          RAISE EXCEPTION 'terminal dynamic strategy runs are immutable';
        END IF;
        RETURN NEW;
      END;
      $$`,
    `CREATE TRIGGER wolv_dynamic_strategy_runs_terminal_immutable
      BEFORE UPDATE ON wolv_dynamic_strategy_runs
      FOR EACH ROW EXECUTE FUNCTION wolv_dynamic_strategy_runs_no_terminal_update()`,
  ],
}, {
  version: 6,
  statements: [
    `CREATE TABLE wolv_agent_schedules (
      schedule_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      enabled boolean NOT NULL DEFAULT true,
      interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 60 AND 86400),
      policy_version text NOT NULL,
      policy_hash char(64) NOT NULL,
      next_run_at timestamptz NOT NULL,
      last_run_at timestamptz,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      UNIQUE (owner_address, name)
    )`,
    `CREATE INDEX wolv_agent_schedules_due
      ON wolv_agent_schedules (enabled, next_run_at, owner_address)`,
    `CREATE TABLE wolv_agent_execution_claims (
      claim_id uuid PRIMARY KEY,
      schedule_id uuid NOT NULL REFERENCES wolv_agent_schedules(schedule_id),
      owner_address text NOT NULL,
      run_key char(64) NOT NULL,
      status text NOT NULL CHECK (status IN ('CLAIMED','SIMULATED','SUBMITTED','CONFIRMED','FAILED','STOPPED')),
      policy_hash char(64) NOT NULL,
      intent_hash char(64),
      simulated_at timestamptz,
      submitted_at timestamptz,
      receipt_hash text,
      confirmed_at timestamptz,
      failed_at timestamptz,
      failure_code text,
      failure_detail text,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      UNIQUE (owner_address, run_key),
      CHECK (policy_hash ~ '^[a-f0-9]{64}$')
    )`,
    `CREATE INDEX wolv_agent_execution_claims_owner_status
      ON wolv_agent_execution_claims (owner_address, status, created_at DESC)`,
    `CREATE TABLE wolv_agent_delegated_custody (
      custody_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      provider text NOT NULL CHECK (provider = 'zerodev'),
      chain_id integer NOT NULL CHECK (chain_id = 97),
      smart_account_address text NOT NULL,
      owner_validator_address text NOT NULL,
      session_key_address text NOT NULL,
      status text NOT NULL CHECK (status IN ('PENDING','ACTIVE','REVOKED','EXPIRED')),
      policy_hash char(64) NOT NULL,
      grant_signature text,
      granted_at timestamptz,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL,
      UNIQUE (owner_address, smart_account_address)
    )`,
    `CREATE INDEX wolv_agent_delegated_custody_owner_status
      ON wolv_agent_delegated_custody (owner_address, status, expires_at DESC)`,
    `CREATE TABLE wolv_agent_alerts (
      alert_id uuid PRIMARY KEY,
      owner_address text NOT NULL,
      claim_id uuid REFERENCES wolv_agent_execution_claims(claim_id),
      severity text NOT NULL CHECK (severity IN ('INFO','WARNING','CRITICAL')),
      kind text NOT NULL,
      message text NOT NULL,
      delivered boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL,
      delivered_at timestamptz
    )`,
    `CREATE INDEX wolv_agent_alerts_owner_pending
      ON wolv_agent_alerts (owner_address, delivered, created_at DESC)`,
    `CREATE TABLE wolv_agent_market_calendar (
      calendar_id uuid PRIMARY KEY,
      source_name text NOT NULL,
      source_url text NOT NULL,
      calendar_date date NOT NULL,
      market_session text NOT NULL CHECK (market_session IN ('OPEN','CLOSED','EARLY_CLOSE')),
      session_start_ms integer,
      session_end_ms integer,
      provider_timestamp timestamptz NOT NULL,
      provenance jsonb NOT NULL,
      UNIQUE (source_name, calendar_date)
    )`,
    `CREATE INDEX wolv_agent_market_calendar_date
      ON wolv_agent_market_calendar (calendar_date DESC, source_name)`,
  ],
}, {
  version: 7,
  statements: [
    `CREATE TABLE wolv_agent_intent_nonces (
      owner_address text NOT NULL,
      smart_account_address text NOT NULL,
      nonce text NOT NULL CHECK (length(nonce) BETWEEN 16 AND 128),
      intent_hash char(64) NOT NULL CHECK (intent_hash ~ '^[a-f0-9]{64}$'),
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz NOT NULL,
      PRIMARY KEY (owner_address, nonce)
    )`,
    `CREATE INDEX wolv_agent_intent_nonces_expiry
      ON wolv_agent_intent_nonces (expires_at DESC)`,
  ],
}, {
  version: 8,
  statements: [
    `ALTER TABLE wolv_agent_schedules
      ADD COLUMN strategy_type varchar(50) NOT NULL DEFAULT 'MONITORING',
      ADD COLUMN execution_mode varchar(20) NOT NULL DEFAULT 'MANUAL',
      ADD COLUMN strategy_config jsonb NOT NULL DEFAULT '{}'::jsonb`,
    `ALTER TABLE wolv_agent_schedules
      ADD CONSTRAINT wolv_agent_schedules_strategy_type_valid
        CHECK (strategy_type ~ '^[A-Z][A-Z0-9_]{0,49}$'),
      ADD CONSTRAINT wolv_agent_schedules_execution_mode_valid
        CHECK (execution_mode IN ('MANUAL', 'AUTONOMOUS')),
      ADD CONSTRAINT wolv_agent_schedules_strategy_config_object
        CHECK (jsonb_typeof(strategy_config) = 'object'),
      ADD CONSTRAINT wolv_agent_schedules_id_owner_unique
        UNIQUE (schedule_id, owner_address)`,
    `ALTER TABLE wolv_agent_execution_claims
      ADD COLUMN run_ledger_status varchar(30),
      ADD COLUMN provider_reference text`,
    `UPDATE wolv_agent_execution_claims
      SET run_ledger_status = status`,
    `ALTER TABLE wolv_agent_execution_claims
      ALTER COLUMN run_ledger_status SET DEFAULT 'CLAIMED',
      ALTER COLUMN run_ledger_status SET NOT NULL,
      ADD CONSTRAINT wolv_agent_execution_claims_ledger_status_valid
        CHECK (run_ledger_status = status),
      ADD CONSTRAINT wolv_agent_execution_claims_provider_reference_valid
        CHECK (provider_reference IS NULL OR length(provider_reference) BETWEEN 1 AND 512),
      ADD CONSTRAINT wolv_agent_execution_claims_schedule_owner_fk
        FOREIGN KEY (schedule_id, owner_address)
        REFERENCES wolv_agent_schedules (schedule_id, owner_address)`,
    `CREATE UNIQUE INDEX wolv_agent_execution_claims_owner_provider_reference
      ON wolv_agent_execution_claims (owner_address, provider_reference)
      WHERE provider_reference IS NOT NULL`,
  ],
}, {
  version: 9,
  statements: [
    `ALTER TABLE wolv_agent_execution_claims
      ADD COLUMN notional_value numeric,
      ADD CONSTRAINT wolv_agent_execution_claims_notional_positive
        CHECK (notional_value IS NULL OR notional_value > 0)`,
    `CREATE INDEX wolv_agent_execution_claims_dca_exposure
      ON wolv_agent_execution_claims (owner_address, created_at)
      WHERE notional_value IS NOT NULL`,
  ],
}, {
  version: 10,
  statements: [
    `CREATE TABLE IF NOT EXISTS wolv_agent_worker_heartbeats (
      worker_id varchar(128) PRIMARY KEY,
      worker_mode varchar(64) NOT NULL,
      chain_id integer NOT NULL CHECK (chain_id > 0),
      last_seen_at timestamptz NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    )`,
    `CREATE INDEX IF NOT EXISTS wolv_agent_worker_heartbeats_last_seen
      ON wolv_agent_worker_heartbeats (last_seen_at DESC)`,
  ],
  // Internal agent records live in public for the direct PostgreSQL worker, but are never a public Data API.
  }, {
  version: 11,
  statements: [
    `DO $$
      DECLARE
        table_name text;
        role_name text;
      BEGIN
        FOREACH table_name IN ARRAY ARRAY[
          'wolv_agent_asset_history',
          'wolv_agent_market_observations',
          'wolv_agent_market_candles',
          'wolv_agent_runs',
          'wolv_agent_events',
          'wolv_agent_opportunities',
          'wolv_agent_analyses',
          'wolv_strategy_evaluations',
          'wolv_agent_risk_policies',
          'wolv_agent_policy_decisions',
          'wolv_agent_proposals',
          'wolv_agent_control',
          'wolv_agent_session_plans',
          'wolv_dynamic_strategy_cycles',
          'wolv_dynamic_strategy_runs',
          'wolv_agent_schedules',
          'wolv_agent_execution_claims',
          'wolv_agent_delegated_custody',
          'wolv_agent_alerts',
          'wolv_agent_market_calendar',
          'wolv_agent_intent_nonces',
          'wolv_agent_worker_heartbeats',
          'wolv_agent_memory_migrations'
        ] LOOP
          EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
          FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
              EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', table_name, role_name);
            END IF;
          END LOOP;
        END LOOP;
      END $$`,
  ],
}, {
  // Additive only: verified on-chain evidence for autonomous trades (hashes, amounts, balances).
  version: 12,
  statements: [
    `ALTER TABLE wolv_agent_execution_claims
      ADD COLUMN IF NOT EXISTS execution_evidence jsonb`,
  ],
}, {
  version: 13,
  statements: [
    // Evidence was briefly written as a JSON string inside jsonb; unwrap it (idempotent).
    `UPDATE wolv_agent_execution_claims
      SET execution_evidence = (execution_evidence #>> '{}')::jsonb
      WHERE jsonb_typeof(execution_evidence) = 'string'`,
  ],
}, {
  version: 14,
  statements: [
    `ALTER TABLE wolv_agent_schedules
      ADD COLUMN IF NOT EXISTS last_evaluation jsonb,
      ADD COLUMN IF NOT EXISTS last_evaluated_at timestamptz`,
  ],
}];

export type PublicAgentStatusSnapshot = {
  worker: { lastSeenAt: number | null; globallyPaused: boolean; pauseReason: string | null; executionGateEnabled: boolean } | null;
  control: { emergencyStop: boolean; releaseExpiresAt: number | null } | null;
  schedules: Array<{
    name: string; enabled: boolean; intervalSeconds: number; nextRunAt: number | null; lastRunAt: number | null;
    lastEvaluatedAt: number | null; lastEvaluation: Record<string, unknown> | null;
  }>;
  totals: { confirmed: number; failed: number; inFlight: number };
  recentExecutions: Array<{
    status: string; failureCode: string | null; scheduleName: string | null; transactionHash: string | null;
    blockNumber: string | null; amountIn: string | null; receivedAmount: string | null; createdAt: number | null; settledAt: number | null;
  }>;
  recentAlerts: Array<{ severity: string; kind: string; createdAt: number | null }>;
};

const MIGRATION_LOCK_ID = 7_891_230_458;
const MAX_PAGE_SIZE = 100;
// Owner-selected unattended window; on-chain caps and policy expiry remain authoritative.
const MAX_PERMISSION_TTL_MS = 24 * 60 * 60_000;
export type ProposalStatus =
  | "AWAITING_USER_APPROVAL"
  | "USER_REJECTED"
  | "EXPIRED"
  | "REVOKED"
  | "EXECUTION_BLOCKED";

export type AgentStrategyConfig = Record<string, unknown>;
export type AgentExecutionMode = "MANUAL" | "AUTONOMOUS";

export type AgentEventInput = {
  eventType: string;
  occurredAt: number;
  correlationId: string;
  payload: Record<string, unknown>;
  provenance?: Record<string, unknown>;
  idempotencyKey?: string;
};

export interface AgentMemoryStorePort {
  close(): Promise<void>;
  initialize(): Promise<void>;
  recordAssetVersion(input: AssetVersionInput): Promise<{ assetId: string; created: boolean }>;
  recordObservation(input: MarketObservationInput): Promise<{ observationId: string; created: boolean }>;
  recordCandle(input: {
    ownerAddress: string;
    assetId: string;
    interval: string;
    open: string;
    high: string;
    low: string;
    close: string;
    volume: string | null;
    openingAt: number;
    closingAt: number;
    provider: string;
    verificationStatus: string;
    provenance: Record<string, unknown>;
  }): Promise<{ candleId: string; created: boolean }>;
  createRun(input: AgentRunInput, runId?: string): Promise<string>;
  transitionRun(runId: string, nextState: AgentState, event: AgentEventInput): Promise<void>;
  appendEvent(runId: string | null, event: AgentEventInput, ownerAddress?: string): Promise<string>;
  recordOpportunity(input: {
    ownerAddress: string;
    opportunityId: string;
    runId: string;
    assetId: string;
    direction: AgentDirection;
    strategyId: string;
    strategyVersion: string;
    detectedAt: number;
    evidence: Record<string, unknown>;
    referencePrices: Record<string, unknown>;
    spreadPercent: number;
    historicalContext: Record<string, unknown>;
    status: string;
    expiresAt: number;
    detectionKey: string;
  }): Promise<{ opportunityId: string; created: boolean }>;
  recordAnalysis(input: {
    analysisId: string;
    runId: string;
    opportunityId: string;
    evidenceReferences: string[];
    modelIdentifier: string;
    modelVersion: string | null;
    analyzedAt: number;
    reasoningSummary: string;
    recommendation: string;
    risks: string[];
    invalidatingConditions: string[];
    structuredResult: Record<string, unknown>;
  }): Promise<string>;
  recordStrategyEvaluation(input: {
    ownerAddress: string;
    evaluationId: string;
    strategyId: string;
    strategyVersion: string;
    windowStart: number;
    windowEnd: number;
    opportunitiesEvaluated: number;
    expectedOutcome: Record<string, unknown>;
    observedOutcome: Record<string, unknown>;
    evaluatedAt: number;
    performanceMetrics: Record<string, unknown>;
    methodology: string;
  }): Promise<void>;
  recordPolicyDecision(input: {
    decisionId: string;
    runId: string;
    opportunityId: string | null;
    decision: PolicyDecision;
  }): Promise<void>;
  savePolicy(ownerAddress: string, name: string, policy: RiskPolicy, createdAt: number, active?: boolean): Promise<string>;
  createProposal(input: TradeProposalInput, proposalId: string, createdAt: number): Promise<{ proposalId: string; proposalHash: string }>;
  getProposal(proposalId: string, ownerAddress: string): Promise<Record<string, unknown> | null>;
  decideProposal(proposalId: string, ownerAddress: string, action: "APPROVE" | "REJECT" | "REVOKE", now: number): Promise<{ status: ProposalStatus; decision: string }>;
  expirePendingProposals(now: number, ownerAddress: string): Promise<number>;
  expireOpportunities(now: number, ownerAddress: string): Promise<number>;
  setEmergencyStop(input: {
    ownerAddress: string;
    stopped: boolean;
    reason: string;
    permissionExpiresAt: number | null;
    updatedAt: number;
    correlationId: string;
  }): Promise<void>;
  getControlState(now?: number): Promise<Record<string, unknown>>;
  prepareAgentSessionPlan(input: {
    ownerAddress: string;
    sessionId: string;
    plan: Record<string, unknown>;
    createdAt: number;
  }): Promise<{ sessionId: string; created: boolean; status: "PREPARED" }>;
  getAgentSessionPlan(sessionId: string, ownerAddress: string): Promise<Record<string, unknown> | null>;
  listAgentSessionPlans(ownerAddress: string, limit?: number): Promise<Record<string, unknown>[]>;
  revokeAgentSessionPlan(sessionId: string, ownerAddress: string, now: number, reason: string): Promise<Record<string, unknown>>;
  listActivity(input: {
    ownerAddress: string;
    limit?: number;
    cursor?: string;
    agentId?: string;
    strategyId?: string;
    eventType?: string;
    runStatus?: string;
    assetId?: string;
    since?: number;
    until?: number;
  }): Promise<{ items: Array<Record<string, unknown>>; nextCursor: string | null }>;
  getRun(runId: string, ownerAddress: string): Promise<Record<string, unknown> | null>;
  getActiveRuns(ownerAddress: string): Promise<Array<Record<string, unknown>>>;
  recoverStaleRuns(now: number, staleBefore: number, ownerAddress: string): Promise<number>;
  reconstructRun(runId: string, ownerAddress: string): Promise<{ run: Record<string, unknown>; events: Array<Record<string, unknown>> } | null>;
  getRecentObservations(input: { ownerAddress: string; assetId?: string; since?: number; limit?: number }): Promise<Array<Record<string, unknown>>>;
  getOpportunityEvidence(input: { ownerAddress: string; since?: number; limit?: number }): Promise<Array<Record<string, unknown>>>;
  getCandles(input: { ownerAddress: string; assetId: string; interval: string; since?: number; limit?: number }): Promise<Array<Record<string, unknown>>>;
  getAssetHistory(ownerAddress: string, chainId: number, tokenAddress: string): Promise<Array<Record<string, unknown>>>;
  getPriorOpportunities(ownerAddress: string, assetId: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  getPriorAnalyses(ownerAddress: string, assetId: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  getPolicyRefusals(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  listProposals(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  listOpportunities(input: { ownerAddress: string; limit?: number; status?: string; assetId?: string }): Promise<Array<Record<string, unknown>>>;
  listAnalyses(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  getStrategyEvaluations(input: { ownerAddress: string; strategyId?: string; limit?: number }): Promise<Array<Record<string, unknown>>>;
  recordDynamicStrategyCycle(input: {
    ownerAddress: string;
    chainId: number;
    observedAt: number;
    metrics: Record<string, unknown>;
    provenance: Record<string, unknown>;
    mode: string;
    marketSession: string;
    action: string;
    accepted: boolean;
    reasons: string[];
    warnings: string[];
    liquidityChangePercent: number;
    evaluatedAt: number;
  }): Promise<{ cycleId: string; created: boolean }>;
  listDynamicStrategyCycles(ownerAddress: string, limit?: number, chainId?: number): Promise<Array<Record<string, unknown>>>;
  claimDynamicStrategyRun(ownerAddress: string, chainId: number, runKey: string, startedAt: number): Promise<{ runId: string | null }>;
  completeDynamicStrategyRun(runId: string, ownerAddress: string, status: "COMPLETED" | "FAILED", completedAt: number, error?: string): Promise<void>;
  recoverStaleDynamicStrategyRuns(ownerAddress: string, chainId: number, staleBefore: number, failedAt: number): Promise<number>;
  listDynamicStrategyRuns(ownerAddress: string, chainId?: number, limit?: number): Promise<Array<Record<string, unknown>>>;
  updateOpportunityOutcome(opportunityId: string, ownerAddress: string, outcome: Record<string, unknown>): Promise<void>;
  getDailyExposure(ownerAddress: string, since: number): Promise<string>;
  getDcaRollingExposure(ownerAddress: string, since: number): Promise<string>;
  getRecentProposalCount(ownerAddress: string, since: number): Promise<number>;
  getActivePolicy(ownerAddress: string, name: string): Promise<RiskPolicy | null>;
  saveSchedule(input: {
    ownerAddress: string;
    scheduleId: string;
    name: string;
    intervalSeconds: number;
    policyVersion: string;
    policyHash: string;
    nextRunAt: number;
    strategyType?: string;
    executionMode?: AgentExecutionMode;
    strategyConfig?: AgentStrategyConfig;
    enabled?: boolean;
    createdAt?: number;
    updatedAt?: number;
  }): Promise<{ scheduleId: string }>;
  listSchedules(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  listExecutionHistory(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>>;
  recordScheduleEvaluation(input: { ownerAddress: string; scheduleId: string; evaluation: Record<string, unknown>; at: number }): Promise<void>;
  getPublicAgentStatus(chainId: number): Promise<PublicAgentStatusSnapshot>;
  setScheduleEnabled(ownerAddress: string, scheduleId: string, enabled: boolean, updatedAt: number): Promise<void>;
  claimDueSchedules(ownerAddress: string, now: number, limit?: number): Promise<Array<Record<string, unknown>>>;
  claimDueAutonomousAgentSchedules?(now: number, limit?: number): Promise<Array<Record<string, unknown>>>;
  recordWorkerHeartbeat?(input: { workerId: string; workerMode: string; chainId: number; lastSeenAt: number; metadata?: Record<string, unknown> }): Promise<void>;
  getLatestWorkerHeartbeat?(now: number, maxAgeMs?: number, chainId?: number): Promise<Record<string, unknown> | null>;
  rescheduleAutonomousAgentSchedule?(ownerAddress: string, scheduleId: string, updatedAt: number): Promise<void>;
  claimExecution(input: {
    claimId: string;
    scheduleId: string;
    ownerAddress: string;
    runKey: string;
    policyHash: string;
    createdAt: number;
    notionalValue?: string;
    rollingSince?: number;
    maxRollingExposure?: string;
  }): Promise<{ claimId: string | null }>;
  updateExecutionClaim(claimId: string, ownerAddress: string, update: {
    status: "CLAIMED" | "SIMULATED" | "SUBMITTED" | "CONFIRMED" | "FAILED" | "STOPPED";
    intentHash?: string;
    receiptHash?: string;
    failureCode?: string;
    failureDetail?: string;
    providerReference?: string;
    evidence?: Record<string, string>;
    at: number;
  }): Promise<void>;
  consumeIntentNonce(input: {
    ownerAddress: string;
    smartAccountAddress: string;
    nonce: string;
    intentHash: string;
    expiresAt: number;
    consumedAt: number;
  }): Promise<{ consumed: boolean }>;
  recordAlert(input: {
    ownerAddress: string;
    claimId?: string;
    severity: "INFO" | "WARNING" | "CRITICAL";
    kind: string;
    message: string;
    createdAt: number;
  }): Promise<string>;
}

export class AgentMemoryStoreError extends Error {
  readonly code: "NOT_CONFIGURED" | "INVALID_DATABASE_URL" | "NOT_FOUND" | "INVALID_TRANSITION" | "EMERGENCY_STOP" | "DUPLICATE" | "RATE_LIMITED" | "POLICY_CHANGED" | "EXPOSURE_LIMIT";

  constructor(
    code: AgentMemoryStoreError["code"],
  ) {
    super(`Agent memory store unavailable: ${code}`);
    this.code = code;
    this.name = "AgentMemoryStoreError";
  }
}

export class AgentMemoryStore implements AgentMemoryStorePort {
  private readonly sql: Sql;
  private readonly ready: Promise<void>;

  constructor(databaseUrl = process.env.WOLV_AGENT_DATABASE_URL ?? process.env.WOLV_TRADING_DATABASE_URL) {
    if (!databaseUrl) throw new AgentMemoryStoreError("NOT_CONFIGURED");
    if (!isPostgresUrl(databaseUrl)) throw new AgentMemoryStoreError("INVALID_DATABASE_URL");
    this.sql = postgres(databaseUrl, {
      max: 1,
      idle_timeout: 20,
      connect_timeout: 5,
      max_lifetime: 300,
      prepare: false,
      ssl: postgresTlsOptions(databaseUrl, isLocalDevelopmentUrl(databaseUrl)),
    });
    this.ready = this.runMigrations();
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  async initialize(): Promise<void> {
    await this.ready;
  }

  async recordAssetVersion(input: AssetVersionInput): Promise<{ assetId: string; created: boolean }> {
    await this.ready;
    const metadataHash = hashJson({
      chainId: input.chainId,
      tokenAddress: input.tokenAddress.toLowerCase(),
      ticker: input.ticker,
      platform: input.platform,
      decimals: input.decimals,
      shareDenomination: input.shareDenomination,
      metadataSource: input.metadataSource,
      blockNumber: input.blockNumber,
      blockHash: input.blockHash,
      metadata: input.metadata,
    });
    const assetId = randomUUID();
    const rows = await this.sql`
      INSERT INTO wolv_agent_asset_history (
        asset_id, chain_id, token_address, ticker, platform, decimals, share_denomination,
        metadata_source, observed_at, block_number, block_hash, metadata, metadata_hash
      ) VALUES (
        ${assetId}, ${input.chainId}, ${input.tokenAddress.toLowerCase()}, ${input.ticker},
        ${input.platform}, ${input.decimals}, ${input.shareDenomination ? this.sql.json(jsonValue(input.shareDenomination)) : null},
        ${input.metadataSource}, ${new Date(input.observedAt)}, ${input.blockNumber},
        ${input.blockHash}, ${this.sql.json(jsonValue(input.metadata))}, ${metadataHash}
      )
      ON CONFLICT (chain_id, token_address, metadata_hash) DO NOTHING
      RETURNING asset_id
    `;
    if (rows[0]) return { assetId: String(rows[0].asset_id), created: true };
    const existing = await this.sql`
      SELECT asset_id FROM wolv_agent_asset_history
      WHERE chain_id = ${input.chainId} AND token_address = ${input.tokenAddress.toLowerCase()}
        AND metadata_hash = ${metadataHash}
    `;
    if (!existing[0]) throw new Error("Asset version was not returned after an idempotent insert.");
    return { assetId: String(existing[0].asset_id), created: false };
  }

  async recordObservation(input: MarketObservationInput): Promise<{ observationId: string; created: boolean }> {
    await this.ready;
    const ownerAddress = requireOwnerAddress(input.ownerAddress);
    const observationId = randomUUID();
    const rows = await this.sql`
      INSERT INTO wolv_agent_market_observations (
        observation_id, asset_id, price, reference_price, bid, ask, spread_percent, currency,
        price_kind, source, provider_timestamp, ingested_at, freshness_ms, verification_status,
        provenance, idempotency_key, owner_address
      ) VALUES (
        ${observationId}, ${input.assetId}, ${input.price}, ${input.referencePrice}, ${input.bid},
        ${input.ask}, ${input.spreadPercent}, ${input.currency}, ${input.priceKind}, ${input.source},
        ${new Date(input.providerTimestamp)}, ${new Date(input.ingestedAt)}, ${input.freshnessMs},
        ${input.verificationStatus}, ${this.sql.json(jsonValue(input.provenance))}, ${input.idempotencyKey},
        ${ownerAddress}
      )
      ON CONFLICT (owner_address, idempotency_key) DO NOTHING
      RETURNING observation_id
    `;
    if (rows[0]) return { observationId: String(rows[0].observation_id), created: true };
    const existing = await this.sql`
      SELECT observation_id FROM wolv_agent_market_observations       WHERE owner_address = ${ownerAddress} AND idempotency_key = ${input.idempotencyKey}
    `;
    if (!existing[0]) throw new Error("Observation was not returned after an idempotent insert.");
    return { observationId: String(existing[0].observation_id), created: false };
  }

  async recordCandle(input: Parameters<AgentMemoryStorePort["recordCandle"]>[0]): Promise<{ candleId: string; created: boolean }> {
    await this.ready;
    const ownerAddress = requireOwnerAddress(input.ownerAddress);
    const candleId = randomUUID();
    const rows = await this.sql`
      INSERT INTO wolv_agent_market_candles (
        candle_id, asset_id, interval, open_price, high_price, low_price, close_price, volume,
        opening_at, closing_at, provider, verification_status, provenance, owner_address
      ) VALUES (
        ${candleId}, ${input.assetId}, ${input.interval}, ${input.open}, ${input.high}, ${input.low},
        ${input.close}, ${input.volume}, ${new Date(input.openingAt)}, ${new Date(input.closingAt)},
        ${input.provider}, ${input.verificationStatus}, ${this.sql.json(jsonValue(input.provenance))},
        ${ownerAddress}
      )
      ON CONFLICT (owner_address, asset_id, interval, opening_at, provider) DO NOTHING
      RETURNING candle_id
    `;
    if (rows[0]) return { candleId: String(rows[0].candle_id), created: true };
    const existing = await this.sql`
      SELECT candle_id FROM wolv_agent_market_candles
      WHERE owner_address = ${ownerAddress} AND asset_id = ${input.assetId} AND interval = ${input.interval}
        AND opening_at = ${new Date(input.openingAt)} AND provider = ${input.provider}
    `;
    if (!existing[0]) throw new Error("Candle was not returned after an idempotent insert.");
    return { candleId: String(existing[0].candle_id), created: false };
  }

  async createRun(input: AgentRunInput, runId = randomUUID()): Promise<string> {
    await this.ready;
    const ownerAddress = requireOwnerAddress(input.ownerAddress);
    try {
      await this.sql.begin(async (transaction) => {
        const controls = await transaction`
          SELECT emergency_stop, stop_monitoring, reject_new_opportunities, permission_expires_at
          FROM wolv_agent_control WHERE control_id = true FOR UPDATE
        `;
        if (!controls[0] || controls[0].emergency_stop === true ||
          controls[0].stop_monitoring === true || controls[0].reject_new_opportunities === true ||
          !controls[0].permission_expires_at ||
          new Date(String(controls[0].permission_expires_at)).getTime() <= input.startedAt) {
          throw new AgentMemoryStoreError("EMERGENCY_STOP");
        }
        await transaction`
        INSERT INTO wolv_agent_runs (
          run_id, agent_id, strategy_id, strategy_version, trigger_type, started_at,
          run_status, configuration, owner_address
        ) VALUES (
          ${runId}, ${input.agentId}, ${input.strategyId}, ${input.strategyVersion},
          ${input.triggerType}, ${new Date(input.startedAt)}, 'INITIALIZING',
          ${transaction.json(jsonValue(input.configuration))}, ${ownerAddress}
        )
        `;
        await appendEventInTransaction(transaction, runId, {
          eventType: "STATE_CHANGED",
          occurredAt: input.startedAt,
          correlationId: runId,
          payload: { from: "IDLE", to: "INITIALIZING" },
          provenance: { source: "agent-orchestrator" },
        });
      });
    } catch (error) {
      if (error instanceof AgentMemoryStoreError) throw error;
      if (isPostgresConflict(error)) throw new AgentMemoryStoreError("DUPLICATE");
      throw error;
    }
    return runId;
  }

  async transitionRun(runId: string, nextState: AgentState, event: AgentEventInput): Promise<void> {
    await this.ready;
    try {
      await this.sql.begin(async (transaction) => {
        const rows = await transaction`SELECT run_status FROM wolv_agent_runs WHERE run_id = ${runId} FOR UPDATE`;
        if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
        const current = String(rows[0].run_status) as AgentState;
        assertAgentTransition(current, nextState);
        const terminal = ["COMPLETED", "FAILED", "STOPPED"].includes(nextState);
        await transaction`
          UPDATE wolv_agent_runs
          SET run_status = ${nextState},
              ended_at = CASE WHEN ${terminal} THEN ${new Date(event.occurredAt)} ELSE ended_at END,
              termination_reason = CASE WHEN ${terminal} THEN ${String(event.payload.reason ?? nextState)} ELSE termination_reason END
          WHERE run_id = ${runId}
        `;
        await appendEventInTransaction(transaction, runId, {
          ...event,
          eventType: "STATE_CHANGED",
          payload: { ...event.payload, from: current, to: nextState },
        });
      });
    } catch (error) {
      if (error instanceof AgentMemoryStoreError) throw error;
      if (error instanceof Error && error.name === "AgentControlPlaneError") {
        throw new AgentMemoryStoreError("INVALID_TRANSITION");
      }
      throw error;
    }
  }

  async appendEvent(runId: string | null, event: AgentEventInput, ownerAddress?: string): Promise<string> {
    await this.ready;
    const normalizedOwner = runId === null
      ? requireOwnerAddress(ownerAddress)
      : undefined;
    return this.sql.begin((transaction) => appendEventInTransaction(transaction, runId, event, normalizedOwner));
  }

  async recordOpportunity(input: Parameters<AgentMemoryStorePort["recordOpportunity"]>[0]): Promise<{ opportunityId: string; created: boolean }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    return this.sql.begin(async (transaction) => {
      const ownerRows = await transaction`
        SELECT owner_address FROM wolv_agent_runs WHERE run_id = ${input.runId} FOR UPDATE
      `;
      if (!ownerRows[0] || ownerRows[0].owner_address !== owner) throw new AgentMemoryStoreError("NOT_FOUND");
      const rows = await transaction`
        INSERT INTO wolv_agent_opportunities (
          opportunity_id, run_id, asset_id, direction, strategy_id, strategy_version, detected_at,
          evidence, reference_prices, spread_percent, historical_context, opportunity_status,
          expires_at, detection_key, owner_address
        ) VALUES (
          ${input.opportunityId}, ${input.runId}, ${input.assetId}, ${input.direction}, ${input.strategyId},
          ${input.strategyVersion}, ${new Date(input.detectedAt)}, ${transaction.json(jsonValue(input.evidence))},
          ${transaction.json(jsonValue(input.referencePrices))}, ${input.spreadPercent},
          ${transaction.json(jsonValue(input.historicalContext))}, ${input.status}, ${new Date(input.expiresAt)},
          ${input.detectionKey}, ${owner}
        )
        ON CONFLICT (owner_address, detection_key) DO NOTHING
        RETURNING opportunity_id
      `;
      if (rows[0]) {
        await appendEventInTransaction(transaction, input.runId, {
          eventType: "OPPORTUNITY_DETECTED",
          occurredAt: input.detectedAt,
          correlationId: input.runId,
          payload: {
            opportunityId: String(rows[0].opportunity_id),
            detectionKey: input.detectionKey,
            spreadPercent: input.spreadPercent,
            evidence: input.evidence,
            expiresAt: input.expiresAt,
          },
          provenance: { source: "deterministic-opportunity-detector", strategyVersion: input.strategyVersion },
        });
        return { opportunityId: String(rows[0].opportunity_id), created: true };
      }
      const existing = await transaction`
        SELECT opportunity_id FROM wolv_agent_opportunities
        WHERE owner_address = ${owner} AND detection_key = ${input.detectionKey}
      `;
      if (!existing[0]) throw new Error("Opportunity was not returned after an idempotent insert.");
      return { opportunityId: String(existing[0].opportunity_id), created: false };
    });
  }

  async recordAnalysis(input: Parameters<AgentMemoryStorePort["recordAnalysis"]>[0]): Promise<string> {
    await this.ready;
    await this.sql.begin(async (transaction) => {
      await transaction`
        INSERT INTO wolv_agent_analyses (
        analysis_id, run_id, opportunity_id, evidence_references, model_identifier, model_version,
        analyzed_at, reasoning_summary, recommendation, risks, invalidating_conditions, structured_result
        ) VALUES (
        ${input.analysisId}, ${input.runId}, ${input.opportunityId},
        ${this.sql.json(jsonValue(input.evidenceReferences))}, ${input.modelIdentifier}, ${input.modelVersion},
        ${new Date(input.analyzedAt)}, ${input.reasoningSummary}, ${input.recommendation},
        ${this.sql.json(jsonValue(input.risks))}, ${this.sql.json(jsonValue(input.invalidatingConditions))},
        ${this.sql.json(jsonValue(input.structuredResult))}
        )
      `;
      await transaction`
        UPDATE wolv_agent_opportunities SET analysis_id = ${input.analysisId}
        WHERE opportunity_id = ${input.opportunityId}
      `;
      await appendEventInTransaction(transaction, input.runId, {
        eventType: "ANALYSIS_RECORDED",
        occurredAt: input.analyzedAt,
        correlationId: input.runId,
        payload: {
          analysisId: input.analysisId,
          opportunityId: input.opportunityId,
          modelIdentifier: input.modelIdentifier,
          evidenceReferences: input.evidenceReferences,
        },
        provenance: { source: "agent-analysis" },
      });
    });
    return input.analysisId;
  }

  async recordStrategyEvaluation(input: Parameters<AgentMemoryStorePort["recordStrategyEvaluation"]>[0]): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    await this.sql`
      INSERT INTO wolv_strategy_evaluations (
        evaluation_id, strategy_id, strategy_version, window_start, window_end,
        opportunities_evaluated, expected_outcome, observed_outcome, evaluated_at,
        performance_metrics, methodology, owner_address
      ) VALUES (
        ${input.evaluationId}, ${input.strategyId}, ${input.strategyVersion},
        ${new Date(input.windowStart)}, ${new Date(input.windowEnd)},
        ${input.opportunitiesEvaluated}, ${this.sql.json(jsonValue(input.expectedOutcome))},
        ${this.sql.json(jsonValue(input.observedOutcome))}, ${new Date(input.evaluatedAt)},
        ${this.sql.json(jsonValue(input.performanceMetrics))}, ${input.methodology}, ${owner}
      )
    `;
  }

  async recordPolicyDecision(input: Parameters<AgentMemoryStorePort["recordPolicyDecision"]>[0]): Promise<void> {
    await this.ready;
    const { decision } = input;
    await this.sql.begin(async (transaction) => {
      await transaction`
        INSERT INTO wolv_agent_policy_decisions (
          decision_id, run_id, opportunity_id, policy_version, input_snapshot_hash,
          evaluated_at, accepted, refusal_reasons
        ) VALUES (
          ${input.decisionId}, ${input.runId}, ${input.opportunityId}, ${decision.policyVersion},
          ${decision.inputSnapshotHash}, ${new Date(decision.evaluatedAt)}, ${decision.accepted},
          ${transaction.json(jsonValue(decision.refusalReasons))}
        )
      `;
      await appendEventInTransaction(transaction, input.runId, {
        eventType: decision.accepted ? "POLICY_ACCEPTED" : "POLICY_REJECTED",
        occurredAt: decision.evaluatedAt,
        correlationId: input.runId,
        payload: {
          policyVersion: decision.policyVersion,
          inputSnapshotHash: decision.inputSnapshotHash,
          accepted: decision.accepted,
          refusalReasons: decision.refusalReasons,
        },
        provenance: { source: "deterministic-policy-engine" },
      });
    });
  }

  async savePolicy(ownerAddress: string, name: string, policy: RiskPolicy, createdAt: number, active = false): Promise<string> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name) ||
      validateRiskPolicy(policy).length > 0 ||
      policy.permissionExpiresAt <= createdAt) {
      throw new TypeError("Risk policy name, fields, or permission expiration are invalid.");
    }
    const policyId = randomUUID();
    return this.sql.begin(async (transaction) => {
      if (active) {
        await transaction`UPDATE wolv_agent_risk_policies SET active = false WHERE owner_address = ${owner} AND policy_name = ${name}`;
      }
      const rows = await transaction`
        INSERT INTO wolv_agent_risk_policies (
          policy_id, policy_name, version, policy_document, created_at, active, owner_address
        )
        VALUES (
          ${policyId}, ${name}, ${policy.version}, ${transaction.json(jsonValue(policy))},
          ${new Date(createdAt)}, ${active}, ${owner}
        )
        ON CONFLICT (owner_address, policy_name, version) DO NOTHING
        RETURNING policy_id
      `;
      if (rows[0]) return String(rows[0].policy_id);
      const existing = await transaction`
        SELECT policy_id, policy_document FROM wolv_agent_risk_policies
        WHERE owner_address = ${owner} AND policy_name = ${name} AND version = ${policy.version}
        FOR UPDATE
      `;
      if (!existing[0] || hashJson(parseJson(existing[0].policy_document)) !== hashJson(policy)) {
        throw new Error("A policy version is immutable; create a new version instead.");
      }
      if (active) {
        await transaction`
          UPDATE wolv_agent_risk_policies SET active = true
          WHERE policy_id = ${existing[0].policy_id} AND owner_address = ${owner}
        `;
      }
      return String(existing[0].policy_id);
    });
  }

  async createProposal(input: TradeProposalInput, proposalId: string, createdAt: number): Promise<{ proposalId: string; proposalHash: string }> {
    await this.ready;
    if (!input.policyDecision.accepted) throw new AgentMemoryStoreError("INVALID_TRANSITION");
    const proposalHash = hashJson(input);
    await this.sql.begin(async (transaction) => {
      const controlRows = await transaction`
        SELECT emergency_stop, stop_monitoring, reject_new_opportunities, permission_expires_at
        FROM wolv_agent_control WHERE control_id = true FOR SHARE
      `;
      const permissionExpiresAt = controlRows[0]?.permission_expires_at === null
        ? null
        : Date.parse(String(controlRows[0]?.permission_expires_at));
      if (!controlRows[0] || controlRows[0].emergency_stop !== false ||
        controlRows[0].stop_monitoring !== false || controlRows[0].reject_new_opportunities !== false ||
        permissionExpiresAt === null || !Number.isFinite(permissionExpiresAt) || permissionExpiresAt <= createdAt) {
        throw new AgentMemoryStoreError("EMERGENCY_STOP");
      }

      const runRows = await transaction`
        SELECT owner_address FROM wolv_agent_runs WHERE run_id = ${input.runId} FOR UPDATE
      `;
      if (!runRows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
      const owner = requireOwnerAddress(String(runRows[0].owner_address));
      const policyRows = await transaction`
        SELECT policy_document FROM wolv_agent_risk_policies
        WHERE owner_address = ${owner} AND policy_name = 'default' AND active = true
        FOR UPDATE
      `;
      if (!policyRows[0]) throw new AgentMemoryStoreError("POLICY_CHANGED");
      const activePolicy = parseJson<RiskPolicy>(policyRows[0].policy_document);
      if (activePolicy.version !== input.policyDecision.policyVersion ||
        activePolicy.permissionExpiresAt <= createdAt || activePolicy.emergencyStop !== false ||
        !Number.isSafeInteger(activePolicy.maxProposalsPerHour) ||
        activePolicy.maxProposalsPerHour < 1 || activePolicy.maxProposalsPerHour > 12) {
        throw new AgentMemoryStoreError("POLICY_CHANGED");
      }
      const recentProposals = await transaction`
        SELECT COUNT(*)::integer AS proposal_count
        FROM wolv_agent_proposals p
        JOIN wolv_agent_runs r ON r.run_id = p.run_id
        WHERE r.owner_address = ${owner}
          AND p.created_at >= ${new Date(createdAt - 60 * 60_000)}
      `;
      if (Number(recentProposals[0]?.proposal_count ?? 0) >= activePolicy.maxProposalsPerHour) {
        throw new AgentMemoryStoreError("RATE_LIMITED");
      }

      await transaction`
        INSERT INTO wolv_agent_proposals (
          proposal_id, run_id, opportunity_id, asset_id, direction, intended_amount, quote_reference,
          expected_input, expected_output, maximum_slippage_bps, notional_value, policy_result, analysis_id,
          expires_at, risks, user_explanation, proposal_hash, proposal_status, created_at
        ) VALUES (
          ${proposalId}, ${input.runId}, ${input.opportunityId}, ${input.assetId}, ${input.direction},
          ${input.intendedAmount}, ${input.quoteReference}, ${input.expectedInput}, ${input.expectedOutput},
          ${input.maximumSlippageBps}, ${input.notionalValue}, ${transaction.json(jsonValue(input.policyDecision))}, ${input.analysisId},
          ${new Date(input.expiresAt)}, ${transaction.json(jsonValue(input.risks))}, ${input.explanation},
          ${proposalHash}, 'AWAITING_USER_APPROVAL', ${new Date(createdAt)}
        )
      `;
      await appendEventInTransaction(transaction, input.runId, {
        eventType: "TRADE_PROPOSAL_CREATED",
        occurredAt: createdAt,
        correlationId: input.runId,
        payload: { proposalId, proposalHash, expiresAt: input.expiresAt },
        provenance: { source: "agent-orchestrator" },
      });
      await appendEventInTransaction(transaction, input.runId, {
        eventType: "TRADE_PROPOSAL_HASHED",
        occurredAt: createdAt,
        correlationId: proposalId,
        payload: { proposalId, proposalHash },
        provenance: { source: "approval-manager" },
      });
    });
    return { proposalId, proposalHash };
  }

  async getProposal(proposalId: string, ownerAddress: string): Promise<Record<string, unknown> | null> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT p.* FROM wolv_agent_proposals p
      JOIN wolv_agent_runs r ON r.run_id = p.run_id
      WHERE p.proposal_id = ${proposalId} AND r.owner_address = ${owner}
    `;
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async decideProposal(
    proposalId: string,
    ownerAddress: string,
    action: "APPROVE" | "REJECT" | "REVOKE",
    now: number,
  ): Promise<{ status: ProposalStatus; decision: string }> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    return this.sql.begin(async (transaction) => {
      const rows = await transaction`
        SELECT p.run_id, p.proposal_status, p.user_decision, p.proposal_hash,
          p.approved_proposal_hash, p.expires_at
        FROM wolv_agent_proposals p
        JOIN wolv_agent_runs r ON r.run_id = p.run_id
        WHERE p.proposal_id = ${proposalId} AND r.owner_address = ${owner}
        FOR UPDATE OF p
      `;
      if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
      const current = String(rows[0].proposal_status) as ProposalStatus;
      const expiresAt = new Date(String(rows[0].expires_at)).getTime();
      if (current === "AWAITING_USER_APPROVAL" && now >= expiresAt) {
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = 'EXPIRED', user_decision = 'EXPIRED', decision_at = ${new Date(now)}
          WHERE proposal_id = ${proposalId}
        `;
        await appendEventInTransaction(transaction, String(rows[0].run_id), {
          eventType: "PROPOSAL_EXPIRED",
          occurredAt: now,
          correlationId: proposalId,
          payload: { proposalId, reason: "Proposal expiration reached." },
          provenance: { source: "approval-manager" },
        });
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "AWAITING_USER_APPROVAL", "EXPIRED", now, {
          proposalId,
          reason: "Proposal expiration reached.",
        });
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "EXPIRED", "COMPLETED", now, {
          proposalId,
          reason: "Expired proposal is closed; execution remains blocked.",
        });
        return { status: "EXPIRED", decision: "EXPIRED" };
      }
      let nextStatus: ProposalStatus;
      let decision: string;
      if (action === "APPROVE" && current === "AWAITING_USER_APPROVAL") {
        nextStatus = "EXECUTION_BLOCKED";
        decision = "APPROVED";
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = ${nextStatus}, user_decision = ${decision}, decision_at = ${new Date(now)},
              approved_proposal_hash = proposal_hash
          WHERE proposal_id = ${proposalId}
        `;
      } else if (action === "REJECT" && current === "AWAITING_USER_APPROVAL") {
        nextStatus = "USER_REJECTED";
        decision = "REJECTED";
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = ${nextStatus}, user_decision = ${decision}, decision_at = ${new Date(now)}
          WHERE proposal_id = ${proposalId}
        `;
      } else if (action === "REVOKE" && current === "EXECUTION_BLOCKED" && rows[0].user_decision === "APPROVED") {
        nextStatus = "REVOKED";
        decision = "REVOKED";
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = ${nextStatus}, user_decision = ${decision}, decision_at = ${new Date(now)}
          WHERE proposal_id = ${proposalId}
        `;
      } else {
        throw new AgentMemoryStoreError("INVALID_TRANSITION");
      }
      if (decision === "APPROVED") {
        const binding = await transaction`
          SELECT proposal_hash, approved_proposal_hash FROM wolv_agent_proposals
          WHERE proposal_id = ${proposalId}
        `;
        if (!binding[0] || binding[0].proposal_hash !== binding[0].approved_proposal_hash) {
          throw new AgentMemoryStoreError("INVALID_TRANSITION");
        }
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "AWAITING_USER_APPROVAL", "USER_APPROVED", now, {
          proposalId,
          proposalHash: rows[0].proposal_hash,
        });
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "USER_APPROVED", "EXECUTION_BLOCKED", now, {
          proposalId,
          reason: "Phase 4.0 does not permit transaction execution.",
        });
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "EXECUTION_BLOCKED", "COMPLETED", now, {
          proposalId,
          reason: "User approved the exact proposal; execution remains blocked.",
        });
      } else if (decision === "REJECTED") {
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "AWAITING_USER_APPROVAL", "USER_REJECTED", now, {
          proposalId,
        });
        await transitionRunInTransaction(transaction, String(rows[0].run_id), "USER_REJECTED", "COMPLETED", now, {
          proposalId,
        });
      }
      await appendEventInTransaction(transaction, String(rows[0].run_id), {
        eventType: action === "APPROVE" ? "USER_APPROVAL_RECORDED"
          : action === "REJECT" ? "USER_REJECTION_RECORDED"
            : "PROPOSAL_REVOKED",
        occurredAt: now,
        correlationId: proposalId,
        payload: {
          proposalId,
          proposalHash: rows[0].proposal_hash,
          decision,
          executionStatus: decision === "APPROVED" ? "EXECUTION_BLOCKED" : nextStatus,
        },
        provenance: { source: "approval-manager" },
      });
      return { status: nextStatus, decision };
    });
  }

  async expirePendingProposals(now: number, ownerAddress: string): Promise<number> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    return this.sql.begin(async (transaction) => {
      const expired = await transaction`
        SELECT p.proposal_id, p.run_id, p.expires_at
        FROM wolv_agent_proposals p
        JOIN wolv_agent_runs r ON r.run_id = p.run_id
        WHERE r.owner_address = ${owner}
          AND p.proposal_status = 'AWAITING_USER_APPROVAL' AND p.expires_at <= ${new Date(now)}
        ORDER BY p.expires_at ASC
        FOR UPDATE OF p SKIP LOCKED
      `;
      for (const proposal of expired) {
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = 'EXPIRED', user_decision = 'EXPIRED', decision_at = ${new Date(now)}
          WHERE proposal_id = ${String(proposal.proposal_id)}
        `;
        await appendEventInTransaction(transaction, String(proposal.run_id), {
          eventType: "PROPOSAL_EXPIRED",
          occurredAt: now,
          correlationId: String(proposal.proposal_id),
          payload: { proposalId: String(proposal.proposal_id), reason: "Proposal expiration reached." },
          provenance: { source: "approval-manager" },
        });
        await transitionRunInTransaction(transaction, String(proposal.run_id), "AWAITING_USER_APPROVAL", "EXPIRED", now, {
          proposalId: String(proposal.proposal_id),
          reason: "Proposal expiration reached.",
        });
        await transitionRunInTransaction(transaction, String(proposal.run_id), "EXPIRED", "COMPLETED", now, {
          proposalId: String(proposal.proposal_id),
          reason: "Expired proposal is closed; execution remains blocked.",
        });
      }
      return expired.length;
    });
  }

  async expireOpportunities(now: number, ownerAddress: string): Promise<number> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    return this.sql.begin(async (transaction) => {
      const expired = await transaction`
        SELECT o.opportunity_id, o.run_id
        FROM wolv_agent_opportunities o
        JOIN wolv_agent_runs r ON r.run_id = o.run_id
        WHERE r.owner_address = ${owner}
          AND o.opportunity_status = 'DETECTED' AND o.expires_at <= ${new Date(now)}
        ORDER BY o.expires_at ASC
        FOR UPDATE OF o SKIP LOCKED
      `;
      for (const opportunity of expired) {
        await transaction`
          UPDATE wolv_agent_opportunities
          SET opportunity_status = 'EXPIRED'
          WHERE opportunity_id = ${String(opportunity.opportunity_id)}
        `;
        await appendEventInTransaction(transaction, String(opportunity.run_id), {
          eventType: "OPPORTUNITY_EXPIRED",
          occurredAt: now,
          correlationId: String(opportunity.opportunity_id),
          payload: { opportunityId: String(opportunity.opportunity_id), reason: "Opportunity TTL elapsed." },
          provenance: { source: "opportunity-lifecycle" },
        });
      }
      return expired.length;
    });
  }

  async setEmergencyStop(input: Parameters<AgentMemoryStorePort["setEmergencyStop"]>[0]): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    if (!input.stopped &&
      (input.permissionExpiresAt === null ||
        input.permissionExpiresAt <= input.updatedAt ||
        input.permissionExpiresAt > input.updatedAt + MAX_PERMISSION_TTL_MS)) {
      throw new AgentMemoryStoreError("INVALID_TRANSITION");
    }
    await this.sql.begin(async (transaction) => {
      await transaction`
        UPDATE wolv_agent_control
        SET emergency_stop = ${input.stopped},
            stop_monitoring = ${input.stopped},
            reject_new_opportunities = ${input.stopped},
            stop_reason = ${input.reason},
            permission_expires_at = ${input.permissionExpiresAt === null ? null : new Date(input.permissionExpiresAt)},
            updated_at = ${new Date(input.updatedAt)}
        WHERE control_id = true
      `;
      await appendEventInTransaction(transaction, null, {
        eventType: input.stopped ? "EMERGENCY_STOP_ACTIVATED" : "EMERGENCY_STOP_CLEARED",
        occurredAt: input.updatedAt,
        correlationId: input.correlationId,
        payload: { reason: input.reason, permissionExpiresAt: input.permissionExpiresAt },
        provenance: { source: "operator-control" },
      }, owner);
      if (input.stopped) {
        const pending = await transaction`
          SELECT proposal_id, run_id FROM wolv_agent_proposals
          WHERE proposal_status = 'AWAITING_USER_APPROVAL' FOR UPDATE
        `;
        await transaction`
          UPDATE wolv_agent_proposals
          SET proposal_status = 'EXPIRED', user_decision = 'EXPIRED', decision_at = ${new Date(input.updatedAt)}
          WHERE proposal_status = 'AWAITING_USER_APPROVAL'
        `;
        for (const proposal of pending) {
          await appendEventInTransaction(transaction, String(proposal.run_id), {
            eventType: "PROPOSAL_EXPIRED",
            occurredAt: input.updatedAt,
            correlationId: String(proposal.proposal_id),
            payload: { proposalId: String(proposal.proposal_id), reason: "Emergency stop expired pending proposal." },
            provenance: { source: "emergency-control" },
          });
        }
        const activeRuns = await transaction`
          SELECT run_id, run_status FROM wolv_agent_runs
          WHERE ended_at IS NULL
          ORDER BY started_at ASC
          FOR UPDATE
        `;
        for (const run of activeRuns) {
          const current = String(run.run_status) as AgentState;
          if (current === "COMPLETED" || current === "FAILED" || current === "STOPPED") continue;
          await transitionRunInTransaction(
            transaction,
            String(run.run_id),
            current,
            "STOPPED",
            input.updatedAt,
            { reason: "Emergency stop activated; unfinished run was stopped." },
          );
        }
      }
    });
  }

  async prepareAgentSessionPlan(
    input: Parameters<AgentMemoryStorePort["prepareAgentSessionPlan"]>[0],
  ): Promise<{ sessionId: string; created: boolean; status: "PREPARED" }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const plan = input.plan;
    const permissions = isRecord(plan.permissions) ? plan.permissions : null;
    const assetAllowlist = permissions?.assetAllowlist;
    const validConfiguredScope =
      typeof permissions?.targetAddress === "string" &&
      /^0x[a-fA-F0-9]{40}$/.test(permissions.targetAddress) &&
      Array.isArray(assetAllowlist) &&
      assetAllowlist.length === 1 &&
      typeof assetAllowlist[0] === "string" &&
      /^0x[a-fA-F0-9]{40}$/.test(assetAllowlist[0]);
    const validEmptyScope =
      permissions?.targetAddress === null &&
      Array.isArray(assetAllowlist) &&
      assetAllowlist.length === 0;
    if (
      plan.provider !== "zerodev" ||
      plan.mode !== "simulation-only" ||
      plan.status !== "not-granted" ||
      plan.chainId !== AGENT_SESSION_TESTNET_CHAIN_ID ||
      plan.executionEnabled !== false ||
      permissions?.targetType !== "router" ||
      permissions?.selector !== "swapExactETHForTokens" ||
      (!validConfiguredScope && !validEmptyScope) ||
      !AGENT_SESSION_VALIDITY_SECONDS
    ) {
      throw new AgentMemoryStoreError("INVALID_TRANSITION");
    }
    const planHash = createHash("sha256")
      .update(JSON.stringify(plan))
      .digest("hex");
    const expiresAt = input.createdAt + AGENT_SESSION_VALIDITY_SECONDS * 1000;
    return this.sql.begin(async (transaction) => {
      const inserted = await transaction`
        INSERT INTO wolv_agent_session_plans (
          session_id, owner_address, provider, mode, chain_id, status,
          plan_document, plan_hash, created_at, expires_at, updated_at
        )
        VALUES (
          ${input.sessionId}, ${owner}, 'zerodev', 'simulation-only', 97, 'PREPARED',
          ${JSON.stringify(plan)}::jsonb, ${planHash}, ${new Date(input.createdAt)},
          ${new Date(expiresAt)}, ${new Date(input.createdAt)}
        )
        ON CONFLICT (owner_address, plan_hash) DO NOTHING
        RETURNING session_id, status
      `;
      if (inserted[0]) {
        await appendEventInTransaction(transaction, null, {
          eventType: "AGENT_SESSION_PLAN_PREPARED",
          occurredAt: input.createdAt,
          correlationId: input.sessionId,
          payload: {
            sessionId: input.sessionId,
            provider: "zerodev",
            chainId: AGENT_SESSION_TESTNET_CHAIN_ID,
            status: "PREPARED",
            executionEnabled: false,
          },
          provenance: { source: "operator-session-plan" },
          idempotencyKey: `session-plan-prepared:${owner}:${planHash}`,
        }, owner);
        return { sessionId: input.sessionId, created: true, status: "PREPARED" as const };
      }
      const existing = await transaction`
        SELECT session_id, status FROM wolv_agent_session_plans
        WHERE owner_address = ${owner} AND plan_hash = ${planHash} LIMIT 1
      `;
      if (!existing[0]) throw new AgentMemoryStoreError("NOT_FOUND");
      if (String(existing[0].status) === "REVOKED") {
        throw new AgentMemoryStoreError("INVALID_TRANSITION");
      }
      if (String(existing[0].status) === "EXPIRED") {
        const renewedSessionId = String(existing[0].session_id);
        await transaction`
          UPDATE wolv_agent_session_plans
          SET status = 'PREPARED', created_at = ${new Date(input.createdAt)},
              expires_at = ${new Date(expiresAt)}, updated_at = ${new Date(input.createdAt)},
              revoked_at = NULL, revocation_reason = NULL
          WHERE session_id = ${renewedSessionId} AND owner_address = ${owner}
        `;
        await appendEventInTransaction(transaction, null, {
          eventType: "AGENT_SESSION_PLAN_PREPARED",
          occurredAt: input.createdAt,
          correlationId: renewedSessionId,
          payload: { sessionId: renewedSessionId, status: "PREPARED", executionEnabled: false },
          provenance: { source: "operator-session-plan" },
          idempotencyKey: `session-plan-prepared:${owner}:${planHash}:${input.createdAt}`,
        }, owner);
        return { sessionId: renewedSessionId, created: true, status: "PREPARED" as const };
      }
      return { sessionId: String(existing[0].session_id), created: false, status: "PREPARED" as const };
    });
  }

  async getAgentSessionPlan(
    sessionId: string,
    ownerAddress: string,
  ): Promise<Record<string, unknown> | null> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT session_id, owner_address, provider, mode, chain_id, status,
             plan_document, plan_hash, created_at, expires_at, updated_at,
             revoked_at, revocation_reason
      FROM wolv_agent_session_plans
      WHERE session_id = ${sessionId} AND owner_address = ${owner} LIMIT 1
    `;
    if (!rows[0]) return null;
    const row = normalizeRow(rows[0]);
    return {
      ...row,
      created_at: Date.parse(String(row.created_at)),
      expires_at: Date.parse(String(row.expires_at)),
      updated_at: Date.parse(String(row.updated_at)),
      revoked_at: row.revoked_at === null ? null : Date.parse(String(row.revoked_at)),
    };
  }

  async listAgentSessionPlans(
    ownerAddress: string,
    limit = 20,
  ): Promise<Record<string, unknown>[]> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    return this.sql.begin(async (transaction) => {
      const expired = await transaction`
        SELECT session_id FROM wolv_agent_session_plans
        WHERE owner_address = ${owner} AND status = 'PREPARED'
          AND expires_at <= now() FOR UPDATE
      `;
      await transaction`
        UPDATE wolv_agent_session_plans
        SET status = 'EXPIRED', updated_at = now()
        WHERE owner_address = ${owner} AND status = 'PREPARED' AND expires_at <= now()
      `;
      for (const row of expired) {
        await appendEventInTransaction(transaction, null, {
          eventType: "AGENT_SESSION_PLAN_EXPIRED",
          occurredAt: Date.now(),
          correlationId: String(row.session_id),
          payload: { sessionId: String(row.session_id), status: "EXPIRED", executionEnabled: false },
          provenance: { source: "session-plan-lifecycle" },
          idempotencyKey: `session-plan-expired:${owner}:${String(row.session_id)}`,
        }, owner);
      }
      const rows = await transaction`
        SELECT session_id, owner_address, provider, mode, chain_id, status,
               plan_document, plan_hash, created_at, expires_at, updated_at,
               revoked_at, revocation_reason
        FROM wolv_agent_session_plans
        WHERE owner_address = ${owner}
        ORDER BY created_at DESC LIMIT ${boundedLimit(limit)}
      `;
      return rows.map((row) => normalizeRow(row));
    });
  }

  async revokeAgentSessionPlan(
    sessionId: string,
    ownerAddress: string,
    now: number,
    reason: string,
  ): Promise<Record<string, unknown>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    if (!reason.trim()) throw new AgentMemoryStoreError("INVALID_TRANSITION");
    return this.sql.begin(async (transaction) => {
      const rows = await transaction`
        SELECT status, expires_at FROM wolv_agent_session_plans
        WHERE session_id = ${sessionId} AND owner_address = ${owner} FOR UPDATE
      `;
      if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
      const current = String(rows[0].status);
      if (current === "REVOKED" || current === "EXPIRED") {
        return this.normalizeAgentSessionPlanRow(await transaction`
          SELECT session_id, owner_address, provider, mode, chain_id, status,
                 plan_document, plan_hash, created_at, expires_at, updated_at,
                 revoked_at, revocation_reason
          FROM wolv_agent_session_plans
          WHERE session_id = ${sessionId} AND owner_address = ${owner}
        `);
      }
      const expired = Date.parse(String(rows[0].expires_at)) <= now;
      const nextStatus = expired ? "EXPIRED" : "REVOKED";
      await transaction`
        UPDATE wolv_agent_session_plans
        SET status = ${nextStatus}, updated_at = ${new Date(now)},
            revoked_at = ${expired ? null : new Date(now)},
            revocation_reason = ${reason.trim().slice(0, 500)}
        WHERE session_id = ${sessionId} AND owner_address = ${owner}
      `;
      await appendEventInTransaction(transaction, null, {
        eventType: nextStatus === "EXPIRED"
          ? "AGENT_SESSION_PLAN_EXPIRED"
          : "AGENT_SESSION_PLAN_REVOKED",
        occurredAt: now,
        correlationId: sessionId,
        payload: { sessionId, status: nextStatus, reason: reason.trim().slice(0, 500), executionEnabled: false },
        provenance: { source: "operator-session-plan" },
        idempotencyKey: `session-plan:${nextStatus.toLowerCase()}:${owner}:${sessionId}`,
      }, owner);
      return this.normalizeAgentSessionPlanRow(await transaction`
        SELECT session_id, owner_address, provider, mode, chain_id, status,
               plan_document, plan_hash, created_at, expires_at, updated_at,
               revoked_at, revocation_reason
        FROM wolv_agent_session_plans
        WHERE session_id = ${sessionId} AND owner_address = ${owner}
      `);
    });
  }

  private normalizeAgentSessionPlanRow(
    rows: readonly Record<string, unknown>[],
  ): Record<string, unknown> {
    if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
    const row = normalizeRow(rows[0]);
    return {
      ...row,
      created_at: Date.parse(String(row.created_at)),
      expires_at: Date.parse(String(row.expires_at)),
      updated_at: Date.parse(String(row.updated_at)),
      revoked_at: row.revoked_at === null ? null : Date.parse(String(row.revoked_at)),
    };
  }

  async getControlState(now = Date.now()): Promise<Record<string, unknown>> {
    await this.ready;
    const rows = await this.sql`SELECT emergency_stop, stop_monitoring, reject_new_opportunities, stop_reason, permission_expires_at, updated_at FROM wolv_agent_control WHERE control_id = true`;
    if (!rows[0]) throw new Error("Agent control state is missing.");
    const state = normalizeRow(rows[0]);
    const permissionExpiresAt = state.permission_expires_at === null
      ? null
      : Date.parse(String(state.permission_expires_at));
    return {
      ...state,
      permission_expires_at: permissionExpiresAt,
      permission_active: state.emergency_stop === false &&
        state.stop_monitoring === false &&
        state.reject_new_opportunities === false &&
        permissionExpiresAt !== null &&
        Number.isFinite(permissionExpiresAt) &&
        permissionExpiresAt > now,
    };
  }

  async listActivity(input: Parameters<AgentMemoryStorePort["listActivity"]>[0]): Promise<{ items: Array<Record<string, unknown>>; nextCursor: string | null }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const limit = boundedLimit(input.limit);
    const cursor = input.cursor ? parseCursor(input.cursor) : null;
    const since = input.since === undefined ? null : new Date(input.since);
    const until = input.until === undefined ? null : new Date(input.until);
    const rows = await this.sql`
      SELECT e.event_id, e.run_id, e.event_type, e.occurred_at, e.sequence_number,
        e.correlation_id, e.event_payload, e.source_provenance,
        r.agent_id, r.strategy_id, r.strategy_version, r.run_status
      FROM wolv_agent_events e
      LEFT JOIN wolv_agent_runs r ON r.run_id = e.run_id
      WHERE e.owner_address = ${owner}
        AND (${input.agentId ?? null}::text IS NULL OR r.agent_id = ${input.agentId ?? null})
        AND (${input.strategyId ?? null}::text IS NULL OR r.strategy_id = ${input.strategyId ?? null})
        AND (${input.eventType ?? null}::text IS NULL OR e.event_type = ${input.eventType ?? null})
        AND (${input.runStatus ?? null}::text IS NULL OR r.run_status = ${input.runStatus ?? null})
        AND (${since}::timestamptz IS NULL OR e.occurred_at >= ${since})
        AND (${until}::timestamptz IS NULL OR e.occurred_at <= ${until})
        AND (${input.assetId ?? null}::uuid IS NULL OR EXISTS (
          SELECT 1 FROM wolv_agent_opportunities o
          WHERE o.run_id = e.run_id AND o.asset_id = ${input.assetId ?? null}::uuid
        ))
        AND (${cursor?.timestamp ?? null}::timestamptz IS NULL OR
          (e.occurred_at, e.event_id) < (${cursor?.timestamp ?? null}::timestamptz, ${cursor?.eventId ?? null}::uuid))
      ORDER BY e.occurred_at DESC, e.event_id DESC
      LIMIT ${limit + 1}
    `;
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(normalizeRow);
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last
        ? encodeCursor(new Date(String(last.occurred_at)).toISOString(), String(last.event_id))
        : null,
    };
  }

  async getRun(runId: string, ownerAddress: string): Promise<Record<string, unknown> | null> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`SELECT * FROM wolv_agent_runs WHERE run_id = ${runId} AND owner_address = ${owner}`;
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async getActiveRuns(ownerAddress: string): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_agent_runs
      WHERE owner_address = ${owner} AND ended_at IS NULL
      ORDER BY started_at ASC
      LIMIT ${MAX_PAGE_SIZE}
    `;
    return rows.map(normalizeRow);
  }

  async recoverStaleRuns(now: number, staleBefore: number, ownerAddress: string): Promise<number> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const staleRuns = await this.sql`
      SELECT run_id, run_status FROM wolv_agent_runs
      WHERE owner_address = ${owner} AND ended_at IS NULL AND started_at <= ${new Date(staleBefore)}
      ORDER BY started_at ASC
      LIMIT ${MAX_PAGE_SIZE}
    `;
    let recovered = 0;
    for (const run of staleRuns) {
      const state = String(run.run_status) as AgentState;
      if (!["INITIALIZING", "MONITORING", "OBSERVATION_RECORDED", "OPPORTUNITY_DETECTED",
        "ANALYZING", "ANALYSIS_COMPLETED", "POLICY_VALIDATION", "POLICY_APPROVED",
        "PROPOSAL_CREATED"].includes(state)) continue;
      await this.transitionRun(String(run.run_id), "FAILED", {
        eventType: "RUN_RECOVERED_AS_INTERRUPTED",
        occurredAt: now,
        correlationId: String(run.run_id),
        payload: { reason: "Run was unfinished beyond the recovery age and was closed fail-safe." },
        provenance: { source: "run-recovery" },
      });
      recovered += 1;
    }
    return recovered;
  }

  async reconstructRun(
    runId: string,
    ownerAddress: string,
  ): Promise<{ run: Record<string, unknown>; events: Array<Record<string, unknown>> } | null> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_agent_runs WHERE run_id = ${runId} AND owner_address = ${owner}
    `;
    if (!rows[0]) return null;
    const events = await this.sql`
      SELECT event_id, run_id, event_type, occurred_at, sequence_number, correlation_id,
        event_payload, source_provenance, previous_event_id
      FROM wolv_agent_events WHERE run_id = ${runId}
      ORDER BY sequence_number ASC
    `;
    const reconstructedEvents = events.map(normalizeRow);
    let previousEventId: string | null = null;
    for (let index = 0; index < reconstructedEvents.length; index += 1) {
      const event = reconstructedEvents[index];
      if (Number(event.sequence_number) !== index + 1 ||
        (event.previous_event_id === null ? null : String(event.previous_event_id)) !== previousEventId) {
        throw new AgentMemoryStoreError("INVALID_TRANSITION");
      }
      previousEventId = String(event.event_id);
    }
    const run = normalizeRow(rows[0]);
    const lastStateEvent = reconstructedEvents.filter((event) => event.event_type === "STATE_CHANGED").at(-1);
    if (!lastStateEvent ||
      !isRecord(lastStateEvent.event_payload) ||
      lastStateEvent.event_payload.to !== run.run_status) {
      throw new AgentMemoryStoreError("INVALID_TRANSITION");
    }
    return { run, events: reconstructedEvents };
  }

  async getRecentObservations(input: Parameters<AgentMemoryStorePort["getRecentObservations"]>[0]): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const limit = boundedLimit(input.limit);
    const since = input.since === undefined ? null : new Date(input.since);
    const rows = await this.sql`
      SELECT o.observation_id, o.asset_id, o.price, o.reference_price, o.bid, o.ask,
        o.spread_percent, o.currency, o.price_kind, o.source, o.provider_timestamp,
        o.ingested_at, o.freshness_ms, o.verification_status, o.provenance,
        a.ticker, a.platform, a.token_address, a.chain_id
      FROM wolv_agent_market_observations o
      JOIN wolv_agent_asset_history a ON a.asset_id = o.asset_id
      WHERE o.owner_address = ${owner}
        AND (${input.assetId ?? null}::uuid IS NULL OR o.asset_id = ${input.assetId ?? null}::uuid)
        AND (${since}::timestamptz IS NULL OR o.provider_timestamp >= ${since})
      ORDER BY o.provider_timestamp DESC, o.observation_id DESC LIMIT ${limit}
    `;
    return rows.map(normalizeRow);
  }

  async getOpportunityEvidence(input: Parameters<AgentMemoryStorePort["getOpportunityEvidence"]>[0]): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const limit = boundedLimit(input.limit);
    const since = input.since ? new Date(input.since) : null;
    const rows = await this.sql`
      SELECT o.observation_id, o.asset_id, a.token_address, a.ticker, a.platform, o.currency, o.price,
        o.reference_price, o.provider_timestamp, o.ingested_at, o.freshness_ms,
        o.verification_status, o.price_kind,
        CASE
          WHEN a.share_denomination ? 'tokenToShareRatio'
            AND (a.share_denomination->>'tokenToShareRatio') ~ '^[0-9]+(\\.[0-9]+)?$'
            AND (a.share_denomination->>'tokenToShareRatio')::numeric > 0
          THEN (o.price / (a.share_denomination->>'tokenToShareRatio')::numeric)::text
          ELSE NULL
        END AS normalized_share_price
      FROM wolv_agent_market_observations o
      JOIN wolv_agent_asset_history a ON a.asset_id = o.asset_id
      WHERE o.owner_address = ${owner}
        AND (${since}::timestamptz IS NULL OR o.provider_timestamp >= ${since})
      ORDER BY o.provider_timestamp DESC, o.observation_id DESC
      LIMIT ${limit}
    `;
    return rows.map(normalizeRow);
  }

  async getCandles(input: Parameters<AgentMemoryStorePort["getCandles"]>[0]): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const since = input.since === undefined ? null : new Date(input.since);
    const rows = await this.sql`
      SELECT * FROM wolv_agent_market_candles
      WHERE owner_address = ${owner} AND asset_id = ${input.assetId} AND interval = ${input.interval}
        AND (${since}::timestamptz IS NULL OR opening_at >= ${since})
      ORDER BY opening_at DESC
      LIMIT ${boundedLimit(input.limit)}
    `;
    return rows.map(normalizeRow);
  }

  async getAssetHistory(ownerAddress: string, chainId: number, tokenAddress: string): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_agent_asset_history
      WHERE chain_id = ${chainId} AND lower(token_address) = lower(${tokenAddress})
      ORDER BY observed_at DESC, asset_id DESC
    `;
    return rows.map(normalizeRow);
  }

  async getPriorOpportunities(ownerAddress: string, assetId: string, limit?: number): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT o.* FROM wolv_agent_opportunities o
      JOIN wolv_agent_runs r ON r.run_id = o.run_id
      WHERE r.owner_address = ${owner} AND o.asset_id = ${assetId}
      ORDER BY o.detected_at DESC, o.opportunity_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async getPriorAnalyses(ownerAddress: string, assetId: string, limit?: number): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT a.* FROM wolv_agent_analyses a
      JOIN wolv_agent_opportunities o ON o.opportunity_id = a.opportunity_id
      JOIN wolv_agent_runs r ON r.run_id = o.run_id
      WHERE r.owner_address = ${owner} AND o.asset_id = ${assetId}
      ORDER BY a.analyzed_at DESC, a.analysis_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async getPolicyRefusals(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT d.* FROM wolv_agent_policy_decisions d
      JOIN wolv_agent_runs r ON r.run_id = d.run_id
      WHERE r.owner_address = ${owner} AND d.accepted = false
      ORDER BY d.evaluated_at DESC, d.decision_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async listProposals(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT p.proposal_id, p.run_id, p.opportunity_id, p.asset_id, p.direction, p.intended_amount, p.notional_value,
        p.quote_reference, p.expected_input, p.expected_output, p.maximum_slippage_bps, p.policy_result,
        p.analysis_id, p.expires_at, p.risks, p.user_explanation, p.proposal_hash, p.proposal_status,
        p.user_decision, p.decision_at, p.created_at
      FROM wolv_agent_proposals p
      JOIN wolv_agent_runs r ON r.run_id = p.run_id
      WHERE r.owner_address = ${owner}
      ORDER BY p.created_at DESC, p.proposal_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async listOpportunities(input: Parameters<AgentMemoryStorePort["listOpportunities"]>[0]): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const rows = await this.sql`
      SELECT o.*, a.ticker, a.platform, a.token_address, r.agent_id, r.run_status
      FROM wolv_agent_opportunities o
      JOIN wolv_agent_asset_history a ON a.asset_id = o.asset_id
      JOIN wolv_agent_runs r ON r.run_id = o.run_id
      WHERE r.owner_address = ${owner}
        AND (${input.status ?? null}::text IS NULL OR o.opportunity_status = ${input.status ?? null})
        AND (${input.assetId ?? null}::uuid IS NULL OR o.asset_id = ${input.assetId ?? null}::uuid)
      ORDER BY o.detected_at DESC, o.opportunity_id DESC
      LIMIT ${boundedLimit(input.limit)}
    `;
    return rows.map(normalizeRow);
  }

  async listAnalyses(ownerAddress: string, limit?: number): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT a.*, o.asset_id, s.ticker, s.platform
      FROM wolv_agent_analyses a
      JOIN wolv_agent_opportunities o ON o.opportunity_id = a.opportunity_id
      JOIN wolv_agent_asset_history s ON s.asset_id = o.asset_id
      JOIN wolv_agent_runs r ON r.run_id = a.run_id
      WHERE r.owner_address = ${owner}
      ORDER BY a.analyzed_at DESC, a.analysis_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async getStrategyEvaluations(input: Parameters<AgentMemoryStorePort["getStrategyEvaluations"]>[0]): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_strategy_evaluations
      WHERE owner_address = ${owner}
        AND (${input.strategyId ?? null}::text IS NULL OR strategy_id = ${input.strategyId ?? null})
      ORDER BY evaluated_at DESC, evaluation_id DESC
      LIMIT ${boundedLimit(input.limit)}
    `;
    return rows.map(normalizeRow);
  }

  async recordDynamicStrategyCycle(
    input: Parameters<AgentMemoryStorePort["recordDynamicStrategyCycle"]>[0],
  ): Promise<{ cycleId: string; created: boolean }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    if (!Number.isSafeInteger(input.chainId) || ![56, 97].includes(input.chainId)) {
      throw new AgentMemoryStoreError("NOT_CONFIGURED");
    }
    const cycleId = randomUUID();
    const idempotencyKey = createHash("sha256").update(hashJson({
      ownerAddress: owner,
      chainId: input.chainId,
      observedAt: input.observedAt,
      metrics: input.metrics,
      evaluatedAt: input.evaluatedAt,
    })).digest("hex");
    const rows = await this.sql`
      INSERT INTO wolv_dynamic_strategy_cycles (
        cycle_id, owner_address, chain_id, observed_at, metrics, provenance, mode, market_session,
        action, accepted, reasons, warnings, liquidity_change_percent, execution_enabled,
        idempotency_key, evaluated_at
      ) VALUES (
        ${cycleId}, ${owner}, ${input.chainId}, to_timestamp(${input.observedAt} / 1000.0),
        ${JSON.stringify(input.metrics)}::jsonb, ${JSON.stringify(input.provenance)}::jsonb,
        ${input.mode}, ${input.marketSession}, ${input.action}, ${input.accepted},
        ${JSON.stringify(input.reasons)}::jsonb, ${JSON.stringify(input.warnings)}::jsonb,
        ${input.liquidityChangePercent}, false, ${idempotencyKey}, to_timestamp(${input.evaluatedAt} / 1000.0)
      )
      ON CONFLICT (owner_address, idempotency_key) DO NOTHING
      RETURNING cycle_id
    `;
    if (rows[0]) return { cycleId: String(rows[0].cycle_id), created: true };
    const existing = await this.sql`
      SELECT cycle_id FROM wolv_dynamic_strategy_cycles
      WHERE owner_address = ${owner} AND idempotency_key = ${idempotencyKey}
    `;
    return { cycleId: existing[0] ? String(existing[0].cycle_id) : cycleId, created: false };
  }

  async listDynamicStrategyCycles(
    ownerAddress: string,
    limit?: number,
    chainId?: number,
  ): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_dynamic_strategy_cycles
      WHERE owner_address = ${owner}
        AND (${chainId ?? null}::integer IS NULL OR chain_id = ${chainId ?? null})
      ORDER BY evaluated_at DESC, cycle_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async claimDynamicStrategyRun(
    ownerAddress: string,
    chainId: number,
    runKey: string,
    startedAt: number,
  ): Promise<{ runId: string | null }> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    if (!Number.isSafeInteger(chainId) || ![56, 97].includes(chainId) ||
      !/^[a-f0-9]{64}$/.test(runKey)) {
      throw new AgentMemoryStoreError("NOT_CONFIGURED");
    }
    const runId = randomUUID();
    const rows = await this.sql`
      INSERT INTO wolv_dynamic_strategy_runs (
        run_id, owner_address, chain_id, run_key, status, started_at
      ) VALUES (
        ${runId}, ${owner}, ${chainId}, ${runKey}, 'RUNNING',
        to_timestamp(${startedAt} / 1000.0)
      )
      ON CONFLICT (owner_address, chain_id, run_key) DO NOTHING
      RETURNING run_id
    `;
    return { runId: rows[0] ? String(rows[0].run_id) : null };
  }

  async completeDynamicStrategyRun(
    runId: string,
    ownerAddress: string,
    status: "COMPLETED" | "FAILED",
    completedAt: number,
    error?: string,
  ): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    await this.sql`
      UPDATE wolv_dynamic_strategy_runs
      SET status = ${status},
          completed_at = to_timestamp(${completedAt} / 1000.0),
          last_error = ${error?.slice(0, 500) ?? null}
      WHERE run_id = ${runId}::uuid
        AND owner_address = ${owner}
        AND status = 'RUNNING'
    `;
  }

  async recoverStaleDynamicStrategyRuns(
    ownerAddress: string,
    chainId: number,
    staleBefore: number,
    failedAt: number,
  ): Promise<number> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      UPDATE wolv_dynamic_strategy_runs
      SET status = 'FAILED',
          completed_at = to_timestamp(${failedAt} / 1000.0),
          last_error = 'Recovered stale dynamic strategy run.'
      WHERE owner_address = ${owner}
        AND chain_id = ${chainId}
        AND status = 'RUNNING'
        AND started_at < to_timestamp(${staleBefore} / 1000.0)
      RETURNING run_id
    `;
    return rows.length;
  }

  async listDynamicStrategyRuns(
    ownerAddress: string,
    chainId?: number,
    limit?: number,
  ): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT * FROM wolv_dynamic_strategy_runs
      WHERE owner_address = ${owner}
        AND (${chainId ?? null}::integer IS NULL OR chain_id = ${chainId ?? null})
      ORDER BY started_at DESC, run_id DESC
      LIMIT ${boundedLimit(limit)}
    `;
    return rows.map(normalizeRow);
  }

  async updateOpportunityOutcome(opportunityId: string, ownerAddress: string, outcome: Record<string, unknown>): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    await this.sql.begin(async (transaction) => {
      const rows = await transaction`
        UPDATE wolv_agent_opportunities
        SET outcome = ${transaction.json(jsonValue(outcome))}, opportunity_status = 'OUTCOME_RECORDED'
        WHERE opportunity_id = ${opportunityId} AND EXISTS (
          SELECT 1 FROM wolv_agent_runs r
          WHERE r.run_id = wolv_agent_opportunities.run_id AND r.owner_address = ${owner}
        )
        RETURNING run_id
      `;
      if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
      await appendEventInTransaction(transaction, String(rows[0].run_id), {
        eventType: "OPPORTUNITY_OUTCOME_RECORDED",
        occurredAt: Date.now(),
        correlationId: opportunityId,
        payload: { opportunityId, outcome },
        provenance: { source: "historical-evaluation" },
      });
    });
  }

  async getDailyExposure(ownerAddress: string, since: number): Promise<string> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT COALESCE(SUM(p.notional_value), 0)::text AS exposure
      FROM wolv_agent_proposals p
      JOIN wolv_agent_runs r ON r.run_id = p.run_id
      WHERE r.owner_address = ${owner}
        AND p.proposal_status IN ('AWAITING_USER_APPROVAL','EXECUTION_BLOCKED')
        AND p.created_at >= ${new Date(since)}
    `;
    return String(rows[0]?.exposure ?? "0");
  }

  async getDcaRollingExposure(ownerAddress: string, since: number): Promise<string> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    if (!Number.isSafeInteger(since) || since <= 0) throw new TypeError("DCA exposure window is invalid.");
    const rows = await this.sql`
      SELECT COALESCE(SUM(c.notional_value), 0)::text AS exposure
      FROM wolv_agent_execution_claims c
      JOIN wolv_agent_schedules s
        ON s.schedule_id = c.schedule_id AND s.owner_address = c.owner_address
      WHERE c.owner_address = ${owner}
        AND s.strategy_type = 'DCA'
        AND c.notional_value IS NOT NULL
        AND c.created_at >= ${new Date(since)}
    `;
    return String(rows[0]?.exposure ?? "0");
  }

  async getRecentProposalCount(ownerAddress: string, since: number): Promise<number> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT COUNT(*)::integer AS proposal_count
      FROM wolv_agent_proposals p
      JOIN wolv_agent_runs r ON r.run_id = p.run_id
      WHERE r.owner_address = ${owner} AND p.created_at >= ${new Date(since)}
    `;
    return Number(rows[0]?.proposal_count ?? 0);
  }

  async getActivePolicy(ownerAddress: string, name: string): Promise<RiskPolicy | null> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const rows = await this.sql`
      SELECT policy_document FROM wolv_agent_risk_policies
      WHERE owner_address = ${owner} AND policy_name = ${name} AND active = true
      ORDER BY created_at DESC LIMIT 1
    `;
    return rows[0] ? parseJson<RiskPolicy>(rows[0].policy_document) : null;
  }

  async saveSchedule(input: Parameters<AgentMemoryStorePort["saveSchedule"]>[0]): Promise<{ scheduleId: string }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const createdAt = input.createdAt ?? input.nextRunAt;
    const updatedAt = input.updatedAt ?? createdAt;
    const strategyType = input.strategyType ?? "MONITORING";
    const executionMode = input.executionMode ?? "MANUAL";
    const strategyConfig = serializeStrategyConfig(input.strategyConfig ?? {});
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(input.name) || !Number.isSafeInteger(input.intervalSeconds) ||
      input.intervalSeconds < 60 || input.intervalSeconds > 86400 ||
      !/^[a-f0-9]{64}$/.test(input.policyHash) ||
      typeof strategyType !== "string" || !/^[A-Z][A-Z0-9_]{0,49}$/.test(strategyType) ||
      !["MANUAL", "AUTONOMOUS"].includes(executionMode)) {
      throw new TypeError("Schedule configuration is invalid.");
    }
    const rows = await this.sql`
      INSERT INTO wolv_agent_schedules (
        schedule_id, owner_address, name, enabled, interval_seconds, policy_version, policy_hash,
        next_run_at, strategy_type, execution_mode, strategy_config, created_at, updated_at
      ) VALUES (
        ${input.scheduleId}, ${owner}, ${input.name}, ${input.enabled ?? true}, ${input.intervalSeconds},
        ${input.policyVersion}, ${input.policyHash}, ${new Date(input.nextRunAt)},
        ${strategyType}, ${executionMode}, ${this.sql.json(jsonValue(strategyConfig))},
        ${new Date(createdAt)}, ${new Date(updatedAt)}
      )
      ON CONFLICT (owner_address, name) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        interval_seconds = EXCLUDED.interval_seconds,
        policy_version = EXCLUDED.policy_version,
        policy_hash = EXCLUDED.policy_hash,
        next_run_at = EXCLUDED.next_run_at,
        strategy_type = EXCLUDED.strategy_type,
        execution_mode = EXCLUDED.execution_mode,
        strategy_config = EXCLUDED.strategy_config,
        updated_at = EXCLUDED.updated_at
      RETURNING schedule_id
    `;
    return { scheduleId: String(rows[0].schedule_id) };
  }

  async recordScheduleEvaluation(input: { ownerAddress: string; scheduleId: string; evaluation: Record<string, unknown>; at: number }): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    if (!Number.isSafeInteger(input.at) || input.at <= 0) throw new TypeError("Evaluation time is invalid.");
    await this.sql`
      UPDATE wolv_agent_schedules
      SET last_evaluation = ${this.sql.json(jsonValue(input.evaluation))}, last_evaluated_at = ${new Date(input.at)}
      WHERE schedule_id = ${input.scheduleId} AND owner_address = ${owner}
    `;
  }

  /** Owner-free snapshot of autonomous runtime state for public display. Never includes addresses. */
  async getPublicAgentStatus(chainId: number): Promise<PublicAgentStatusSnapshot> {
    await this.ready;
    const [heartbeat] = await this.sql`
      SELECT worker_id, last_seen_at, metadata FROM wolv_agent_worker_heartbeats
      WHERE chain_id = ${chainId} ORDER BY last_seen_at DESC LIMIT 1`;
    const [control] = await this.sql`
      SELECT emergency_stop, permission_expires_at FROM wolv_agent_control WHERE control_id = true`;
    const schedules = await this.sql`
      SELECT name, enabled, interval_seconds, next_run_at, last_run_at, last_evaluation, last_evaluated_at
      FROM wolv_agent_schedules
      WHERE strategy_type = 'BSC_AGENT_TRADE' AND execution_mode = 'AUTONOMOUS'
      ORDER BY updated_at DESC LIMIT 10`;
    const [counts] = await this.sql`
      SELECT count(*) FILTER (WHERE status = 'CONFIRMED')::int AS confirmed,
        count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
        count(*) FILTER (WHERE status IN ('CLAIMED', 'SUBMITTED'))::int AS in_flight
      FROM wolv_agent_execution_claims`;
    const recent = await this.sql`
      SELECT c.status, c.failure_code, c.execution_evidence, c.created_at, c.confirmed_at, c.failed_at, s.name AS schedule_name
      FROM wolv_agent_execution_claims c
      LEFT JOIN wolv_agent_schedules s ON s.schedule_id = c.schedule_id AND s.owner_address = c.owner_address
      ORDER BY c.created_at DESC LIMIT 12`;
    const alerts = await this.sql`
      SELECT severity, kind, created_at FROM wolv_agent_alerts ORDER BY created_at DESC LIMIT 5`;
    const time = (value: unknown) => value === null || value === undefined ? null : new Date(String(value)).getTime();
    const metadata = heartbeat ? parseJson<Record<string, unknown>>(heartbeat.metadata) : null;
    return {
      worker: heartbeat ? {
        lastSeenAt: time(heartbeat.last_seen_at),
        globallyPaused: metadata?.globallyPaused === true,
        pauseReason: typeof metadata?.pauseReason === "string" ? metadata.pauseReason : null,
        executionGateEnabled: metadata?.executionGateEnabled === true,
      } : null,
      control: control ? {
        emergencyStop: control.emergency_stop === true,
        releaseExpiresAt: time(control.permission_expires_at),
      } : null,
      schedules: schedules.map((row) => ({
        name: String(row.name),
        enabled: row.enabled === true,
        intervalSeconds: Number(row.interval_seconds),
        nextRunAt: time(row.next_run_at),
        lastRunAt: time(row.last_run_at),
        lastEvaluatedAt: time(row.last_evaluated_at),
        lastEvaluation: row.last_evaluation ? parseJson<Record<string, unknown>>(row.last_evaluation) : null,
      })),
      totals: {
        confirmed: Number(counts?.confirmed ?? 0),
        failed: Number(counts?.failed ?? 0),
        inFlight: Number(counts?.in_flight ?? 0),
      },
      recentExecutions: recent.map((row) => {
        const evidence = row.execution_evidence && typeof row.execution_evidence === "object"
          ? row.execution_evidence as Record<string, unknown> : null;
        const text = (value: unknown) => typeof value === "string" ? value : null;
        return {
          status: String(row.status),
          failureCode: row.failure_code === null ? null : String(row.failure_code),
          scheduleName: row.schedule_name === null ? null : String(row.schedule_name),
          transactionHash: text(evidence?.transactionHash),
          blockNumber: text(evidence?.blockNumber),
          amountIn: text(evidence?.amountIn),
          receivedAmount: text(evidence?.receivedAmount),
          createdAt: time(row.created_at),
          settledAt: time(row.confirmed_at) ?? time(row.failed_at),
        };
      }),
      recentAlerts: alerts.map((row) => ({
        severity: String(row.severity),
        kind: String(row.kind),
        createdAt: time(row.created_at),
      })),
    };
  }

  async listExecutionHistory(ownerAddress: string, limit = 25): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = await this.sql`
      SELECT c.claim_id, c.schedule_id, s.name AS schedule_name, c.status, c.failure_code,
        c.provider_reference, c.execution_evidence, c.created_at, c.submitted_at, c.confirmed_at, c.failed_at
      FROM wolv_agent_execution_claims c
      LEFT JOIN wolv_agent_schedules s ON s.schedule_id = c.schedule_id AND s.owner_address = c.owner_address
      WHERE c.owner_address = ${owner}
      ORDER BY c.created_at DESC
      LIMIT ${safeLimit}
    `;
    const time = (value: unknown) => value === null || value === undefined ? null : new Date(String(value)).getTime();
    return rows.map((row) => {
      const evidence = row.execution_evidence && typeof row.execution_evidence === "object"
        ? row.execution_evidence as Record<string, unknown>
        : null;
      return {
        claimId: String(row.claim_id),
        scheduleId: String(row.schedule_id),
        scheduleName: row.schedule_name === null ? null : String(row.schedule_name),
        status: String(row.status),
        failureCode: row.failure_code === null ? null : String(row.failure_code),
        userOperationHash: row.provider_reference === null ? null : String(row.provider_reference),
        transactionHash: typeof evidence?.transactionHash === "string" ? evidence.transactionHash : null,
        blockNumber: typeof evidence?.blockNumber === "string" ? evidence.blockNumber : null,
        amountIn: typeof evidence?.amountIn === "string" ? evidence.amountIn : null,
        receivedAmount: typeof evidence?.receivedAmount === "string" ? evidence.receivedAmount : null,
        createdAt: time(row.created_at),
        settledAt: time(row.confirmed_at) ?? time(row.failed_at),
      };
    });
  }

  async listSchedules(ownerAddress: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = await this.sql`
      SELECT schedule_id, name, enabled, interval_seconds, policy_version, policy_hash,
             strategy_type, execution_mode, strategy_config,
             next_run_at, last_run_at, created_at, updated_at,
             EXISTS (
               SELECT 1 FROM wolv_agent_execution_claims active_claim
               WHERE active_claim.schedule_id = wolv_agent_schedules.schedule_id
                 AND active_claim.owner_address = wolv_agent_schedules.owner_address
                 AND active_claim.status IN ('CLAIMED', 'SUBMITTED')
             ) AS has_active_execution_claim
      FROM wolv_agent_schedules WHERE owner_address = ${owner}
      ORDER BY updated_at DESC LIMIT ${safeLimit}
    `;
    return rows.map((row) => ({
      scheduleId: String(row.schedule_id), name: String(row.name), enabled: Boolean(row.enabled),
      intervalSeconds: Number(row.interval_seconds), policyVersion: String(row.policy_version),
      policyHash: String(row.policy_hash), nextRunAt: Number(row.next_run_at),
      strategyType: String(row.strategy_type), executionMode: String(row.execution_mode),
      strategyConfig: parseJson<AgentStrategyConfig>(row.strategy_config),
      lastRunAt: row.last_run_at ? Number(row.last_run_at) : null,
      hasActiveExecutionClaim: row.has_active_execution_claim === true,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    }));
  }

  async setScheduleEnabled(ownerAddress: string, scheduleId: string, enabled: boolean, updatedAt: number): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const result = await this.sql`
      UPDATE wolv_agent_schedules SET enabled = ${enabled}, updated_at = ${new Date(updatedAt)}
      WHERE owner_address = ${owner} AND schedule_id = ${scheduleId}
    `;
    if (result.count !== 1) throw new AgentMemoryStoreError("NOT_FOUND");
  }

  async claimDueSchedules(ownerAddress: string, now: number, limit = 20): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = await this.sql`
      UPDATE wolv_agent_schedules SET last_run_at = ${new Date(now)},
        next_run_at = ${new Date(now)} + interval_seconds * interval '1 second',
        updated_at = ${new Date(now)}
      WHERE schedule_id IN (
        SELECT schedule_id FROM wolv_agent_schedules
        WHERE owner_address = ${owner} AND enabled = true AND next_run_at <= ${new Date(now)}
        ORDER BY next_run_at ASC LIMIT ${safeLimit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING schedule_id, name, interval_seconds, policy_version, policy_hash,
        strategy_type, execution_mode, strategy_config, next_run_at, last_run_at
    `;
    return rows.map((row) => ({
      scheduleId: String(row.schedule_id), name: String(row.name),
      intervalSeconds: Number(row.interval_seconds), policyVersion: String(row.policy_version),
      policyHash: String(row.policy_hash), strategyType: String(row.strategy_type),
      executionMode: String(row.execution_mode),
      strategyConfig: parseJson<AgentStrategyConfig>(row.strategy_config),
      nextRunAt: Number(row.next_run_at),
      lastRunAt: Number(row.last_run_at),
    }));
  }

  async claimDueAutonomousAgentSchedules(now: number, limit = 20): Promise<Array<Record<string, unknown>>> {
    await this.ready;
    if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError("Schedule claim time is invalid.");
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = await this.sql`
      UPDATE wolv_agent_schedules SET last_run_at = ${new Date(now)},
        next_run_at = ${new Date(now)} + interval_seconds * interval '1 second',
        updated_at = ${new Date(now)}
      WHERE schedule_id IN (
        SELECT schedule_id FROM wolv_agent_schedules
        WHERE enabled = true
          AND execution_mode = 'AUTONOMOUS'
          AND strategy_type = 'BSC_AGENT_TRADE'
          AND next_run_at <= ${new Date(now)}
          AND NOT EXISTS (
            SELECT 1 FROM wolv_agent_execution_claims active_claim
            WHERE active_claim.schedule_id = wolv_agent_schedules.schedule_id
              AND active_claim.owner_address = wolv_agent_schedules.owner_address
              AND active_claim.status IN ('CLAIMED', 'SUBMITTED')
          )
        ORDER BY next_run_at ASC
        LIMIT ${safeLimit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING schedule_id, owner_address, name, interval_seconds, policy_version, policy_hash,
        strategy_type, execution_mode, strategy_config, next_run_at, last_run_at
    `;
    return rows.map((row) => ({
      scheduleId: String(row.schedule_id),
      ownerAddress: String(row.owner_address),
      name: String(row.name),
      intervalSeconds: Number(row.interval_seconds),
      policyVersion: String(row.policy_version),
      policyHash: String(row.policy_hash),
      strategyType: String(row.strategy_type),
      executionMode: String(row.execution_mode),
      strategyConfig: parseJson<AgentStrategyConfig>(row.strategy_config),
      nextRunAt: Number(row.next_run_at),
      lastRunAt: Number(row.last_run_at),
    }));
  }
  async rescheduleAutonomousAgentSchedule(ownerAddress: string, scheduleId: string, updatedAt: number): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    if (!/^[0-9a-f-]{36}$/i.test(scheduleId) ||
      !Number.isSafeInteger(updatedAt) || updatedAt <= 0) {
      throw new TypeError("Autonomous schedule reschedule fields are invalid.");
    }
    await this.sql`
      UPDATE wolv_agent_schedules
      SET next_run_at = ${new Date(updatedAt)} + interval_seconds * interval '1 second', updated_at = ${new Date(updatedAt)}
      WHERE owner_address = ${owner} AND schedule_id = ${scheduleId}
        AND enabled = true AND strategy_type = 'BSC_AGENT_TRADE' AND execution_mode = 'AUTONOMOUS'
    `;
  }

  async recordWorkerHeartbeat(input: {
    workerId: string;
    workerMode: string;
    chainId: number;
    lastSeenAt: number;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.ready;
    const workerId = input.workerId.trim();
    const workerMode = input.workerMode.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(workerId) ||
      !/^[A-Za-z0-9._:-]{1,64}$/.test(workerMode) ||
      !Number.isSafeInteger(input.chainId) || input.chainId <= 0 ||
      !Number.isSafeInteger(input.lastSeenAt) || input.lastSeenAt <= 0) {
      throw new TypeError("Worker heartbeat fields are invalid.");
    }
    const metadata = input.metadata ?? {};
    await this.sql`
      INSERT INTO wolv_agent_worker_heartbeats (worker_id, worker_mode, chain_id, last_seen_at, metadata)
      VALUES (${workerId}, ${workerMode}, ${input.chainId}, ${new Date(input.lastSeenAt)}, ${JSON.stringify(metadata)}::jsonb)
      ON CONFLICT (worker_id) DO UPDATE SET
        worker_mode = EXCLUDED.worker_mode,
        chain_id = EXCLUDED.chain_id,
        last_seen_at = EXCLUDED.last_seen_at,
        metadata = EXCLUDED.metadata
    `;
  }

  async getLatestWorkerHeartbeat(now: number, maxAgeMs = 20_000, chainId?: number): Promise<Record<string, unknown> | null> {
    await this.ready;
    if (!Number.isSafeInteger(now) || now <= 0 ||
      !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 300_000 ||
      (chainId !== undefined && (!Number.isSafeInteger(chainId) || chainId <= 0))) {
      throw new TypeError("Worker heartbeat freshness window is invalid.");
    }
    const rows = chainId === undefined
      ? await this.sql`
          SELECT worker_id, worker_mode, chain_id, last_seen_at, metadata
          FROM wolv_agent_worker_heartbeats
          WHERE last_seen_at >= ${new Date(now - maxAgeMs)}
          ORDER BY last_seen_at DESC
          LIMIT 1
        `
      : await this.sql`
          SELECT worker_id, worker_mode, chain_id, last_seen_at, metadata
          FROM wolv_agent_worker_heartbeats
          WHERE last_seen_at >= ${new Date(now - maxAgeMs)} AND chain_id = ${chainId}
          ORDER BY last_seen_at DESC
          LIMIT 1
        `;
    const row = rows[0];
    if (!row) return null;
    return {
      workerId: String(row.worker_id),
      workerMode: String(row.worker_mode),
      chainId: Number(row.chain_id),
      lastSeenAt: Number(row.last_seen_at),
      metadata: parseJson<Record<string, unknown>>(row.metadata),
    };
  }

  async claimExecution(input: Parameters<AgentMemoryStorePort["claimExecution"]>[0]): Promise<{ claimId: string | null }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const hasReservation = input.notionalValue !== undefined ||
      input.rollingSince !== undefined ||
      input.maxRollingExposure !== undefined;
    if (hasReservation) {
      if (typeof input.notionalValue !== "string" ||
        typeof input.maxRollingExposure !== "string" ||
        !isPositiveDecimalAmount(input.notionalValue) ||
        !isPositiveDecimalAmount(input.maxRollingExposure) ||
        typeof input.rollingSince !== "number" ||
        !Number.isSafeInteger(input.rollingSince) ||
        input.rollingSince <= 0) {
        throw new TypeError("DCA exposure reservation parameters are invalid.");
      }
      const notionalValue: string = input.notionalValue;
      const maxRollingExposure: string = input.maxRollingExposure;
      const rollingSince: number = input.rollingSince;
      return this.sql.begin(async (transaction) => {
        await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${owner}, 0))`;
        const existing = await transaction`
          SELECT claim_id FROM wolv_agent_execution_claims
          WHERE owner_address = ${owner} AND run_key = ${input.runKey}
        `;
        if (existing[0]) return { claimId: null };

        const exposureRows = await transaction`
          SELECT COALESCE(SUM(c.notional_value), 0)::text AS exposure
          FROM wolv_agent_execution_claims c
          JOIN wolv_agent_schedules s
            ON s.schedule_id = c.schedule_id AND s.owner_address = c.owner_address
          WHERE c.owner_address = ${owner}
            AND s.strategy_type = 'DCA'
            AND c.notional_value IS NOT NULL
            AND c.created_at >= ${new Date(rollingSince)}
        `;
        const exposure = String(exposureRows[0]?.exposure ?? "0");
        const withinLimit = await transaction`
          SELECT (${exposure}::numeric + ${notionalValue}::numeric)
            <= ${maxRollingExposure}::numeric AS allowed
        `;
        if (withinLimit[0]?.allowed !== true) throw new AgentMemoryStoreError("EXPOSURE_LIMIT");

        const reserved = await transaction`
          INSERT INTO wolv_agent_execution_claims (
            claim_id, schedule_id, owner_address, run_key, status, run_ledger_status,
            policy_hash, notional_value, created_at, updated_at
          ) VALUES (
            ${input.claimId}, ${input.scheduleId}, ${owner}, ${input.runKey}, 'CLAIMED', 'CLAIMED',
            ${input.policyHash}, ${notionalValue}::numeric,
            ${new Date(input.createdAt)}, ${new Date(input.createdAt)}
          )
          ON CONFLICT (owner_address, run_key) DO NOTHING
          RETURNING claim_id
        `;
        return { claimId: reserved[0] ? String(reserved[0].claim_id) : null };
      });
    }

    const rows = await this.sql`
      INSERT INTO wolv_agent_execution_claims (
        claim_id, schedule_id, owner_address, run_key, status, run_ledger_status,
        policy_hash, created_at, updated_at
      ) VALUES (
        ${input.claimId}, ${input.scheduleId}, ${owner}, ${input.runKey}, 'CLAIMED', 'CLAIMED',
        ${input.policyHash}, ${new Date(input.createdAt)}, ${new Date(input.createdAt)}
      )
      ON CONFLICT (owner_address, run_key) DO NOTHING RETURNING claim_id
    `;
    return { claimId: rows[0] ? String(rows[0].claim_id) : null };
  }

  async updateExecutionClaim(claimId: string, ownerAddress: string, update: Parameters<AgentMemoryStorePort["updateExecutionClaim"]>[2]): Promise<void> {
    await this.ready;
    const owner = requireOwnerAddress(ownerAddress);
    const providerReference = update.providerReference ?? null;
    if (providerReference !== null &&
      (typeof providerReference !== "string" || providerReference.trim() !== providerReference ||
        providerReference.length < 1 || providerReference.length > 512)) {
      throw new TypeError("Execution provider reference is invalid.");
    }
    const result = await this.sql`
      UPDATE wolv_agent_execution_claims SET status = ${update.status},
        run_ledger_status = ${update.status},
        intent_hash = COALESCE(${update.intentHash ?? null}, intent_hash),
        receipt_hash = COALESCE(${update.receiptHash ?? null}, receipt_hash),
        provider_reference = COALESCE(${providerReference}, provider_reference),
        failure_code = COALESCE(${update.failureCode ?? null}, failure_code),
        failure_detail = COALESCE(${update.failureDetail ?? null}, failure_detail),
        execution_evidence = COALESCE(${update.evidence ? this.sql.json(jsonValue(update.evidence)) : null}, execution_evidence),
        simulated_at = CASE WHEN ${update.status} = 'SIMULATED' THEN ${new Date(update.at)} ELSE simulated_at END,
        submitted_at = CASE WHEN ${update.status} = 'SUBMITTED' THEN ${new Date(update.at)} ELSE submitted_at END,
        confirmed_at = CASE WHEN ${update.status} = 'CONFIRMED' THEN ${new Date(update.at)} ELSE confirmed_at END,
        failed_at = CASE WHEN ${update.status} IN ('FAILED','STOPPED') THEN ${new Date(update.at)} ELSE failed_at END,
        updated_at = ${new Date(update.at)}
      WHERE claim_id = ${claimId} AND owner_address = ${owner}
    `;
    if (result.count !== 1) throw new AgentMemoryStoreError("NOT_FOUND");
  }

  /**
   * Releases leases held by a crashed or hung worker. Only claims that never reached
   * submission (CLAIMED, no provider reference) are expired: a SUBMITTED claim may have an
   * on-chain effect and stays locked until reconciled by an operator.
   */
  async expireStaleExecutionClaims(now: number, leaseMs: number): Promise<Array<{ claimId: string; ownerAddress: string; scheduleId: string }>> {
    await this.ready;
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 60_000) {
      throw new TypeError("Execution lease expiry parameters are invalid.");
    }
    const rows = await this.sql`
      UPDATE wolv_agent_execution_claims
      SET status = 'FAILED', run_ledger_status = 'FAILED', failure_code = 'LEASE_EXPIRED',
        failure_detail = 'Worker lease expired before UserOperation submission.',
        failed_at = ${new Date(now)}, updated_at = ${new Date(now)}
      WHERE status = 'CLAIMED' AND provider_reference IS NULL
        AND updated_at < ${new Date(now - leaseMs)}
      RETURNING claim_id, owner_address, schedule_id
    `;
    return rows.map((row) => ({
      claimId: String(row.claim_id),
      ownerAddress: String(row.owner_address),
      scheduleId: String(row.schedule_id),
    }));
  }

  async consumeIntentNonce(input: Parameters<AgentMemoryStorePort["consumeIntentNonce"]>[0]): Promise<{ consumed: boolean }> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const smartAccount = requireOwnerAddress(input.smartAccountAddress);
    if (!/^[a-zA-Z0-9_-]{16,128}$/.test(input.nonce) ||
      !/^[a-f0-9]{64}$/.test(input.intentHash)) {
      throw new TypeError("Intent nonce binding is invalid.");
    }
    const rows = await this.sql`
      INSERT INTO wolv_agent_intent_nonces (
        owner_address, smart_account_address, nonce, intent_hash, expires_at, consumed_at
      ) VALUES (
        ${owner}, ${smartAccount}, ${input.nonce}, ${input.intentHash},
        ${new Date(input.expiresAt)}, ${new Date(input.consumedAt)}
      )
      ON CONFLICT (owner_address, nonce) DO NOTHING
      RETURNING nonce
    `;
    return { consumed: rows.length === 1 };
  }

  async recordAlert(input: Parameters<AgentMemoryStorePort["recordAlert"]>[0]): Promise<string> {
    await this.ready;
    const owner = requireOwnerAddress(input.ownerAddress);
    const alertId = randomUUID();
    await this.sql`
      INSERT INTO wolv_agent_alerts (
        alert_id, owner_address, claim_id, severity, kind, message, delivered, created_at
      ) VALUES (
        ${alertId}, ${owner}, ${input.claimId ?? null}, ${input.severity},
        ${input.kind.slice(0, 64)}, ${input.message.slice(0, 2000)}, false, ${new Date(input.createdAt)}
      )
    `;
    return alertId;
  }

  private async runMigrations(): Promise<void> {
    await this.sql.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_ID})`;
      const migrationTable = await transaction`
        SELECT to_regclass('public.wolv_agent_memory_migrations') AS relation
      `;
      if (!migrationTable[0]?.relation) {
        await transaction`
          CREATE TABLE wolv_agent_memory_migrations (
            version integer PRIMARY KEY,
            applied_at timestamptz NOT NULL DEFAULT now()
          )
        `;
      }
      const existing = await transaction`SELECT version FROM wolv_agent_memory_migrations`;
      const applied = new Set(existing.map((row) => Number(row.version)));
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        for (const statement of migration.statements) await transaction.unsafe(statement);
        await transaction`INSERT INTO wolv_agent_memory_migrations (version) VALUES (${migration.version})`;
      }
    });
  }
}

export function getDefaultAgentMemoryStore(): AgentMemoryStore {
  return new AgentMemoryStore();
}

async function appendEventInTransaction(
  sql: Sql | postgres.TransactionSql,
  runId: string | null,
  event: AgentEventInput,
  explicitOwnerAddress?: string,
): Promise<string> {
  const runRows = runId === null
    ? []
    : await sql`SELECT owner_address FROM wolv_agent_runs WHERE run_id = ${runId} FOR UPDATE`;
  if (runId !== null && !runRows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
  const ownerAddress = runRows[0]
    ? String(runRows[0].owner_address)
    : requireOwnerAddress(explicitOwnerAddress);
  if (event.idempotencyKey) {
    const existing = await sql`
      SELECT event_id FROM wolv_agent_events
      WHERE owner_address = ${ownerAddress} AND idempotency_key = ${event.idempotencyKey}
    `;
    if (existing[0]) return String(existing[0].event_id);
  }
  if (runId === null) {
    const rows = await sql`
      INSERT INTO wolv_agent_events (
        event_id, run_id, event_type, occurred_at, sequence_number, correlation_id,
        event_payload, source_provenance, previous_event_id, owner_address, idempotency_key
      ) VALUES (
        ${randomUUID()}, NULL, ${event.eventType}, ${new Date(event.occurredAt)}, 0,
        ${event.correlationId}, ${sql.json(jsonValue(event.payload))}, ${sql.json(jsonValue(event.provenance ?? {}))},
        NULL, ${ownerAddress}, ${event.idempotencyKey ?? null}
      ) RETURNING event_id
    `
    return String(rows[0].event_id);
  }
  const previous = await sql`
    SELECT event_id, sequence_number FROM wolv_agent_events
    WHERE run_id = ${runId} ORDER BY sequence_number DESC LIMIT 1
  `;
  const sequence = previous[0] ? Number(previous[0].sequence_number) + 1 : 1;
  const eventId = randomUUID();
  await sql`
    INSERT INTO wolv_agent_events (
      event_id, run_id, event_type, occurred_at, sequence_number, correlation_id,
      event_payload, source_provenance, previous_event_id, owner_address, idempotency_key
    ) VALUES (
      ${eventId}, ${runId}, ${event.eventType}, ${new Date(event.occurredAt)}, ${sequence},
      ${event.correlationId}, ${sql.json(jsonValue(event.payload))}, ${sql.json(jsonValue(event.provenance ?? {}))},
      ${previous[0]?.event_id ?? null}, ${ownerAddress}, ${event.idempotencyKey ?? null}
    )
  `;
  return eventId;
}

async function transitionRunInTransaction(
  sql: Sql | postgres.TransactionSql,
  runId: string,
  expectedState: AgentState,
  nextState: AgentState,
  occurredAt: number,
  payload: Record<string, unknown>,
): Promise<void> {
  const rows = await sql`SELECT run_status FROM wolv_agent_runs WHERE run_id = ${runId} FOR UPDATE`;
  if (!rows[0]) throw new AgentMemoryStoreError("NOT_FOUND");
  const current = String(rows[0].run_status) as AgentState;
  if (current !== expectedState) throw new AgentMemoryStoreError("INVALID_TRANSITION");
  assertAgentTransition(current, nextState);
  const terminal = nextState === "COMPLETED" || nextState === "FAILED" || nextState === "STOPPED";
  await sql`
    UPDATE wolv_agent_runs
    SET run_status = ${nextState},
        ended_at = CASE WHEN ${terminal} THEN ${new Date(occurredAt)} ELSE ended_at END,
        termination_reason = CASE WHEN ${terminal} THEN ${String(payload.reason ?? nextState)} ELSE termination_reason END
    WHERE run_id = ${runId}
  `;
  await appendEventInTransaction(sql, runId, {
    eventType: "STATE_CHANGED",
    occurredAt,
    correlationId: runId,
    payload: { ...payload, from: current, to: nextState },
    provenance: { source: "agent-orchestrator" },
  });
}

function jsonValue(value: unknown): postgres.JSONValue {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Persisted JSON value is not serializable.");
  return JSON.parse(serialized) as postgres.JSONValue;
}

function hashJson(value: unknown): string {
  return createSnapshotHash(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireOwnerAddress(value: string | undefined): string {
  if (typeof value !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(value)) {
    throw new TypeError("A valid wallet owner is required to access agent memory.");
  }
  return value.toLowerCase();
}

function isPositiveDecimalAmount(value: string): boolean {
  if (!/^(?:0|[1-9]\d{0,77})(?:\.\d{1,18})?$/.test(value)) return false;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(18, "0")}`) > BigInt(0);
}

function serializeStrategyConfig(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("Strategy configuration must be a JSON object.");
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > 16_384) {
    throw new TypeError("Strategy configuration exceeds the 16 KB limit.");
  }
  return value;
}

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol) &&
      Boolean(url.hostname) && Boolean(url.pathname.slice(1));
  } catch {
    return false;
  }
}

function isLocalDevelopmentUrl(value: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "::1"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

function boundedLimit(value: number | undefined): number {
  if (value === undefined) return 50;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
  }
  return value;
}

function encodeCursor(timestamp: string, eventId: string): string {
  return Buffer.from(`${timestamp}\n${eventId}`).toString("base64url");
}

function parseCursor(value: string): { timestamp: string; eventId: string } {
  let decoded: string;
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8");
  } catch {
    throw new TypeError("Activity cursor is invalid.");
  }
  const [timestamp, eventId, extra] = decoded.split("\n");
  if (extra !== undefined || !Number.isFinite(Date.parse(timestamp)) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventId)) {
    throw new TypeError("Activity cursor is invalid.");
  }
  return { timestamp, eventId };
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key,
    value instanceof Date ? value.toISOString() : value,
  ]));
}

function parseJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  if (typeof value === "object" && value !== null) return value as T;
  throw new Error("Persisted JSON value is invalid.");
}

function isPostgresConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "23505" || error.code === "23514");
}
