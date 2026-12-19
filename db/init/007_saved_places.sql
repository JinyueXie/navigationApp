-- 007: usual destinations (capability D). Explicit, user-created, verified places under a label ("Home", "Work",
-- "Gym"). Never inferred from trips or location history. Deleted with the account (ON DELETE CASCADE) or by the user.
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS saved_places (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
  label_key   text NOT NULL CHECK (char_length(label_key) BETWEEN 1 AND 40),   -- normalized label, for matching
  place_id    text NOT NULL CHECK (char_length(place_id) BETWEEN 1 AND 300),   -- provider place id (re-verified on save)
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  address     text CHECK (char_length(address) <= 300),
  lat         double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  source      data_source NOT NULL,                                          -- provider (real) or simulated (mock maps)
  provider    text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, label_key)
);
CREATE INDEX IF NOT EXISTS idx_saved_places_user ON saved_places(user_id);

-- The old free-text home_label / work_label preferences had no verified place behind them and were never used by
-- the planner; usual destinations replace them.
DELETE FROM preferences WHERE key IN ('home_label', 'work_label');
ALTER TABLE preferences DROP CONSTRAINT IF EXISTS preferences_key_check;
ALTER TABLE preferences ADD CONSTRAINT preferences_key_check CHECK (key IN (
  'avoid_tolls','avoid_highways','avoid_ferries','fuel_type','accessibility','default_objective',
  'max_detour_min','fuel_consumption_l_per_100km'));

GRANT SELECT, INSERT, UPDATE, DELETE ON saved_places TO nav_app;
