-- 005: capability B data (fuel prices, scenic features) and restart-safe session state.
-- Apply to an existing database:
--   docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/005_budget_scenic_persistence.sql
-- Idempotent: safe to run more than once.

-- ---------------------------------------------------------------------
-- Fuel prices: real published prices, cached so the provider is called rarely.
--   source 'statcan' = Statistics Canada table 18-10-0001-01 (monthly average, St. John's), verified
--   source 'user'    = a price the user typed in (only used for that user), unverified
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fuel_prices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region           text NOT NULL CHECK (char_length(region) <= 80),
  fuel_type        text NOT NULL CHECK (fuel_type IN ('regular','midgrade','premium','diesel','e85','lpg')),
  cents_per_litre  numeric(6,1) NOT NULL CHECK (cents_per_litre > 0 AND cents_per_litre < 1000),
  period           date NOT NULL,                 -- month (statcan) or day (user) the price applies to
  source           text NOT NULL CHECK (source IN ('statcan','user')),
  source_ref       text CHECK (char_length(source_ref) <= 300),   -- table / vector id, or "entered by you"
  verified         boolean NOT NULL,
  user_id          uuid REFERENCES users(id) ON DELETE CASCADE,   -- only for source 'user'
  released_at      timestamptz,                    -- when the provider published it
  fetched_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'user') = (user_id IS NOT NULL)),
  CHECK (verified = (source <> 'user'))
);
CREATE UNIQUE INDEX IF NOT EXISTS fuel_prices_statcan_uq ON fuel_prices (region, fuel_type, period) WHERE source = 'statcan';
CREATE INDEX IF NOT EXISTS fuel_prices_user_idx ON fuel_prices (user_id, fuel_type, fetched_at DESC) WHERE source = 'user';

-- ---------------------------------------------------------------------
-- Scenic features: viewpoints, coastline, parks, water, historic sites from OpenStreetMap (ODbL),
-- imported once from server/data/scenic-stjohns.json (npm run scenic:import). No runtime API calls.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scenic_features (
  id        bigserial PRIMARY KEY,
  osm_ref   text NOT NULL,                         -- e.g. node/123, way/456
  kind      text NOT NULL CHECK (kind IN ('viewpoint','coastline','park','water','historic')),
  name      text CHECK (char_length(name) <= 200),
  lat       double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng       double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scenic_features_kind_idx ON scenic_features (kind);

-- ---------------------------------------------------------------------
-- Planner conversations (short-lived session context): survive a server restart.
-- The user's own position is stored rounded (~100 m). Expires after 30 minutes.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_conversations (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_conversations_expiry_idx ON agent_conversations (expires_at);

-- ---------------------------------------------------------------------
-- Disruption events. user_id NULL = shared provider events (511 NL road events);
-- otherwise the user's own simulated / reported events. Always labelled with source.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS disruption_events (
  id           uuid PRIMARY KEY,
  user_id      uuid REFERENCES users(id) ON DELETE CASCADE,
  type         text NOT NULL CHECK (type IN ('road_closure','congestion','severe_weather','roadwork','incident')),
  title        text NOT NULL CHECK (char_length(title) <= 200),
  lat          double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng          double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  radius_m     integer NOT NULL CHECK (radius_m BETWEEN 10 AND 5000),
  blocking     boolean NOT NULL,
  delay_s      integer NOT NULL DEFAULT 0 CHECK (delay_s BETWEEN 0 AND 86400),
  source       data_source NOT NULL,
  verified     boolean NOT NULL,
  provider     text CHECK (char_length(provider) <= 80),
  provider_ref text CHECK (char_length(provider_ref) <= 120),
  note         text CHECK (char_length(note) <= 500),
  reported_at  timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  CHECK (verified = (source = 'provider')),
  CHECK ((source = 'provider') = (user_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS disruption_events_provider_uq ON disruption_events (provider, provider_ref) WHERE user_id IS NULL;
CREATE INDEX IF NOT EXISTS disruption_events_user_idx ON disruption_events (user_id, expires_at);

-- Provider fetch bookkeeping (when a shared feed was last refreshed, and whether it worked).
CREATE TABLE IF NOT EXISTS provider_fetches (
  provider    text PRIMARY KEY,
  fetched_at  timestamptz NOT NULL,
  ok          boolean NOT NULL,
  detail      text CHECK (char_length(detail) <= 300)
);

-- New explicit preference: the vehicle's fuel consumption, for the deterministic fuel-cost estimate.
ALTER TABLE preferences DROP CONSTRAINT IF EXISTS preferences_key_check;
ALTER TABLE preferences ADD CONSTRAINT preferences_key_check CHECK (key IN (
  'avoid_tolls','avoid_highways','avoid_ferries','fuel_type','accessibility','default_objective',
  'max_detour_min','home_label','work_label','fuel_consumption_l_per_100km'));

-- ---------------------------------------------------------------------
-- Least privilege for the API role
-- ---------------------------------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nav_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON fuel_prices, agent_conversations, disruption_events, provider_fetches TO nav_app;
    GRANT SELECT ON scenic_features TO nav_app;                     -- read-only at runtime
  END IF;
END $$;
