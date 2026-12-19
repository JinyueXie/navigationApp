-- =====================================================================
-- Hariat Navigation Platform — PostgreSQL schema (v1)
-- Target: PostgreSQL 15+
--
-- Design principles
--   * Privacy by default: no raw GPS trail is stored. Live location is
--     processed in memory; only trip endpoints/stops the user chose are kept.
--   * Every row that belongs to a user is deletable by that user
--     (ON DELETE CASCADE from users / trips).
--   * Data provenance: every place/stop records WHERE its data came from
--     (provider | simulated | user) so the UI can label it honestly.
--   * AI auditability: agent runs, tool calls and plan revisions are logged
--     with redacted payloads for evaluation and observability.
--   * Reliability: idempotency keys + optimistic version column on trips.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid(), digest()
CREATE EXTENSION IF NOT EXISTS citext;     -- case-insensitive email

-- ---------------------------------------------------------------------
-- Enumerated types
-- ---------------------------------------------------------------------
CREATE TYPE trip_status      AS ENUM ('draft','planned','confirmed','active','completed','cancelled');
CREATE TYPE stop_kind        AS ENUM ('origin','waypoint','destination');
CREATE TYPE data_source      AS ENUM ('provider','simulated','user');
CREATE TYPE route_objective  AS ENUM ('fastest','fewest_stops','lowest_energy','accessible','scenic');
CREATE TYPE revision_author  AS ENUM ('user','agent','system');
CREATE TYPE run_status       AS ENUM ('running','succeeded','needs_clarification','failed','timeout','fallback');
CREATE TYPE tool_call_status AS ENUM ('ok','rejected','invalid_args','error','timeout');

-- Shared trigger: keep updated_at current
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- Users & sessions
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           citext NOT NULL UNIQUE,
  display_name    text CHECK (char_length(display_name) <= 80),
  -- retention setting the user controls (days). Trips older than this are purged.
  history_retention_days integer NOT NULL DEFAULT 90 CHECK (history_retention_days BETWEEN 1 AND 365),
  save_history    boolean NOT NULL DEFAULT true,   -- user can opt out of history entirely
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Opaque bearer tokens. Only the SHA-256 hash is stored, never the token.
CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    bytea NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- ---------------------------------------------------------------------
-- Trips & stops
-- ---------------------------------------------------------------------
CREATE TABLE trips (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text CHECK (char_length(title) <= 120),
  status             trip_status NOT NULL DEFAULT 'draft',
  original_request   text CHECK (char_length(original_request) <= 1000), -- NL request (redactable)
  objective          route_objective NOT NULL DEFAULT 'fastest',
  arrive_by          timestamptz,                    -- hard deadline (nullable)
  depart_at          timestamptz,
  travel_mode        text NOT NULL DEFAULT 'DRIVE' CHECK (travel_mode IN ('DRIVE','WALK','BICYCLE','TRANSIT')),
  -- route summary as returned by the routing provider (never AI-generated)
  route_provider     text,
  route_polyline     text,                           -- encoded polyline
  distance_m         integer CHECK (distance_m >= 0),
  duration_s         integer CHECK (duration_s >= 0),
  route_computed_at  timestamptz,
  feasibility        jsonb,                          -- deterministic deadline check result
  version            integer NOT NULL DEFAULT 1,     -- optimistic concurrency
  confirmed_at       timestamptz,
  completed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'confirmed' OR confirmed_at IS NOT NULL)
);
CREATE TRIGGER trg_trips_updated BEFORE UPDATE ON trips
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX idx_trips_user_created ON trips(user_id, created_at DESC);
CREATE INDEX idx_trips_status ON trips(status);

CREATE TABLE stops (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id            uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  seq                smallint NOT NULL CHECK (seq >= 0),
  kind               stop_kind NOT NULL,
  category           text CHECK (char_length(category) <= 40),  -- e.g. fuel, coffee, pharmacy
  label              text NOT NULL CHECK (char_length(label) <= 200),
  address            text CHECK (char_length(address) <= 300),
  provider           text,                 -- e.g. google, mock
  provider_place_id  text,                 -- stable ID from provider (allowed to store)
  lat                double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng                double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  source             data_source NOT NULL DEFAULT 'provider',
  dwell_s            integer NOT NULL DEFAULT 0 CHECK (dwell_s BETWEEN 0 AND 86400),
  constraints        jsonb NOT NULL DEFAULT '{"must":[],"prefer":[]}'::jsonb,
  planned_arrival    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- a stop must have a verified origin: provider data needs a provider id
  CHECK (source <> 'provider' OR provider_place_id IS NOT NULL OR kind = 'origin'),
  CHECK (jsonb_typeof(constraints) = 'object'),
  -- DEFERRABLE so stops can be reordered inside one transaction
  CONSTRAINT uq_stop_order UNIQUE (trip_id, seq) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX idx_stops_trip ON stops(trip_id, seq);

-- Every change to a trip plan (by user or agent) is versioned.
-- Supports "explicit user confirmation before committing material changes".
CREATE TABLE trip_revisions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id       uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  version       integer NOT NULL,
  author        revision_author NOT NULL,
  reason        text CHECK (char_length(reason) <= 300),
  plan          jsonb NOT NULL,                  -- full typed plan snapshot
  confirmed     boolean NOT NULL DEFAULT false,  -- user approved this revision
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, version)
);

-- ---------------------------------------------------------------------
-- Preferences (long-term, explicit only — capability D)
-- ---------------------------------------------------------------------
CREATE TABLE preferences (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key         text NOT NULL CHECK (key IN (
                'avoid_tolls','avoid_highways','avoid_ferries','fuel_type',
                'accessibility','default_objective','max_detour_min','home_label','work_label')),
  value       jsonb NOT NULL,
  source      text NOT NULL DEFAULT 'explicit' CHECK (source IN ('explicit')), -- never inferred
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, key)
);
CREATE TRIGGER trg_prefs_updated BEFORE UPDATE ON preferences
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- Reliability: idempotency for trip mutations
-- ---------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key              text NOT NULL CHECK (char_length(key) BETWEEN 8 AND 128),
  request_hash     text NOT NULL,             -- sha256 of method+path+body
  response_status  smallint,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idx_idem_expires ON idempotency_keys(expires_at);

-- ---------------------------------------------------------------------
-- AI observability & evaluation (capability A + I)
-- ---------------------------------------------------------------------
CREATE TABLE agent_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trace_id        text NOT NULL,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  trip_id         uuid REFERENCES trips(id) ON DELETE SET NULL,
  model           text NOT NULL,
  prompt_version  text NOT NULL,
  status          run_status NOT NULL DEFAULT 'running',
  steps           smallint NOT NULL DEFAULT 0,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  cost_usd        numeric(10,6) NOT NULL DEFAULT 0,
  latency_ms      integer,
  error_code      text,
  request_redacted text,                      -- PII-redacted user request
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE INDEX idx_runs_trace ON agent_runs(trace_id);
CREATE INDEX idx_runs_created ON agent_runs(created_at DESC);

CREATE TABLE tool_calls (
  id            bigserial PRIMARY KEY,
  run_id        uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  step          smallint NOT NULL,
  tool_name     text NOT NULL,
  args_redacted jsonb,
  status        tool_call_status NOT NULL,
  attempt       smallint NOT NULL DEFAULT 1,
  latency_ms    integer,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_tool_calls_run ON tool_calls(run_id, step);

CREATE TABLE eval_events (
  id            bigserial PRIMARY KEY,
  suite         text NOT NULL,               -- e.g. 'regression', 'adversarial'
  case_id       text NOT NULL,
  git_sha       text,
  model         text,
  prompt_version text,
  passed        boolean NOT NULL,
  expected      jsonb NOT NULL,
  actual        jsonb,
  latency_ms    integer,
  cost_usd      numeric(10,6),
  tool_call_correct boolean,
  clarification_ok  boolean,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_eval_suite_case ON eval_events(suite, case_id, created_at DESC);

-- ---------------------------------------------------------------------
-- Retention: purge expired data. Run on a schedule (cron / pg_cron / app timer).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION purge_expired_data() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM sessions WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day';
  DELETE FROM idempotency_keys WHERE expires_at < now();
  DELETE FROM trips t USING users u
    WHERE t.user_id = u.id
      AND t.created_at < now() - make_interval(days => u.history_retention_days);
  DELETE FROM agent_runs WHERE created_at < now() - interval '30 days';
END $$;
