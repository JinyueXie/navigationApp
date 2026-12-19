-- =====================================================================
-- v2: real authentication, device sessions, account recovery, MFA,
--     admin controls and a security audit log.
--
-- New databases: applied automatically by docker (runs after 002_roles.sh).
-- Existing database: apply once as the owner role, e.g.
--   docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/004_auth_security.sql
-- Idempotent (IF NOT EXISTS everywhere) so re-running is safe.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Users: credentials, role, account state, MFA
-- ---------------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash        text,                 -- scrypt$N$r$p$salt$hash; NULL = no password set
  ADD COLUMN IF NOT EXISTS password_changed_at  timestamptz,
  ADD COLUMN IF NOT EXISTS email_verified_at    timestamptz,
  ADD COLUMN IF NOT EXISTS role                 text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS status               text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS status_reason        text,
  ADD COLUMN IF NOT EXISTS failed_logins        integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until         timestamptz,
  ADD COLUMN IF NOT EXISTS mfa_enabled          boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS mfa_secret_enc       text,                 -- AES-256-GCM encrypted TOTP secret
  ADD COLUMN IF NOT EXISTS mfa_last_step        bigint,               -- last accepted TOTP step (replay guard)
  ADD COLUMN IF NOT EXISTS mfa_recovery_hashes  text[] NOT NULL DEFAULT '{}';

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_role_chk   CHECK (role IN ('user','admin'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_status_chk CHECK (status IN ('active','disabled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------
-- Sessions = one row per signed-in device.
--   token_hash / expires_at       : short-lived ACCESS token (minutes)
--   refresh_hash / refresh_expires: long-lived REFRESH token, rotated on every use
--   prev_refresh_hash             : the refresh token we just rotated away. If it is ever
--                                   presented again, the token was stolen -> revoke the device.
-- ---------------------------------------------------------------------
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS refresh_hash       bytea UNIQUE,
  ADD COLUMN IF NOT EXISTS prev_refresh_hash  bytea,
  ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS device_label       text CHECK (char_length(device_label) <= 80),
  ADD COLUMN IF NOT EXISTS user_agent         text CHECK (char_length(user_agent) <= 200),
  ADD COLUMN IF NOT EXISTS ip_prefix          text,                   -- /24 (IPv4) or /48 (IPv6) only
  ADD COLUMN IF NOT EXISTS auth_method        text,                   -- password | password+mfa | dev
  ADD COLUMN IF NOT EXISTS last_used_at       timestamptz,
  ADD COLUMN IF NOT EXISTS revoke_reason      text;
CREATE INDEX IF NOT EXISTS idx_sessions_prev_refresh ON sessions(prev_refresh_hash);

-- ---------------------------------------------------------------------
-- One-time tokens for email verification and password reset (hash only, single use)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('verify_email','password_reset')),
  token_hash  bytea NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, purpose);

-- ---------------------------------------------------------------------
-- Security audit log (append-only for the app role)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS security_events (
  id          bigserial PRIMARY KEY,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,   -- admin who acted, if different
  type        text NOT NULL CHECK (char_length(type) <= 60),
  session_id  uuid,
  ip_prefix   text,
  user_agent  text CHECK (char_length(user_agent) <= 200),
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sec_events_user ON security_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sec_events_type ON security_events(type, created_at DESC);

-- ---------------------------------------------------------------------
-- Retention (replaces v1): sessions live until the refresh token expires.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION purge_expired_data() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM sessions
   WHERE COALESCE(refresh_expires_at, expires_at) < now() - interval '1 day'
      OR revoked_at < now() - interval '30 days';
  DELETE FROM auth_tokens WHERE expires_at < now() - interval '1 day';
  DELETE FROM idempotency_keys WHERE expires_at < now();
  DELETE FROM trips t USING users u
    WHERE t.user_id = u.id
      AND t.created_at < now() - make_interval(days => u.history_retention_days);
  DELETE FROM agent_runs WHERE created_at < now() - interval '30 days';
  DELETE FROM security_events WHERE created_at < now() - interval '180 days';
END $$;

-- ---------------------------------------------------------------------
-- Least privilege for the API role
-- ---------------------------------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nav_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON auth_tokens TO nav_app;
    GRANT SELECT, INSERT ON security_events TO nav_app;            -- append-only audit log
    GRANT USAGE ON SEQUENCE security_events_id_seq TO nav_app;
  END IF;
END $$;
