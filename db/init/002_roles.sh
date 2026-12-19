#!/bin/bash
# Least-privilege application role (capability J).
# The API connects as `nav_app`, which can only read/write the tables it needs.
# It cannot CREATE/DROP/ALTER, cannot touch other schemas, and is not a superuser.
set -euo pipefail

: "${APP_DB_PASSWORD:?APP_DB_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
     -v app_pw="$APP_DB_PASSWORD" -v db="$POSTGRES_DB" <<'EOSQL'
CREATE ROLE nav_app LOGIN PASSWORD :'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO nav_app;
GRANT USAGE ON SCHEMA public TO nav_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  users, sessions, trips, stops, trip_revisions, preferences, idempotency_keys
TO nav_app;

-- observability tables are append-only for the app
GRANT SELECT, INSERT, UPDATE ON agent_runs TO nav_app;
GRANT SELECT, INSERT ON tool_calls, eval_events TO nav_app;
GRANT USAGE ON SEQUENCE tool_calls_id_seq, eval_events_id_seq TO nav_app;

GRANT EXECUTE ON FUNCTION purge_expired_data() TO nav_app;

-- guard against runaway queries
ALTER ROLE nav_app SET statement_timeout = '5s';
EOSQL
