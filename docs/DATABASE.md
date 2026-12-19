# Database design (PostgreSQL 16)

Schema source: [`db/init/001_schema.sql`](../db/init/001_schema.sql) · Roles: [`db/init/002_roles.sh`](../db/init/002_roles.sh) · Auth v2: [`db/init/004_auth_security.sql`](../db/init/004_auth_security.sql) · Budget/scenic/persistence: [`005`](../db/init/005_budget_scenic_persistence.sql), OSM seed [`006`](../db/init/006_scenic_seed.sql) · Usual destinations: [`007`](../db/init/007_saved_places.sql) (all idempotent; apply once to an existing database, see README)

```mermaid
erDiagram
  users ||--o{ sessions : "one per device"
  users ||--o{ auth_tokens : "verify / reset links"
  users ||--o{ security_events : "audit log"
  users ||--o{ trips : owns
  users ||--o{ preferences : sets
  users ||--o{ saved_places : "usual destinations"
  users ||--o{ agent_conversations : "short-lived session"
  users ||--o{ disruption_events : "simulated / reported"
  users ||--o{ fuel_prices : "own price (optional)"
  users ||--o{ idempotency_keys : sends
  trips ||--|{ stops : "ordered by seq"
  trips ||--o{ trip_revisions : "versioned plans"
  users ||--o{ agent_runs : triggers
  trips ||--o{ agent_runs : "planned by"
  agent_runs ||--o{ tool_calls : makes

  users { uuid id PK; citext email UK; text password_hash; text role; text status; int failed_logins; timestamptz locked_until; bool mfa_enabled; text mfa_secret_enc; bool save_history; int history_retention_days }
  sessions { uuid id PK; uuid user_id FK; bytea token_hash UK; bytea refresh_hash UK; bytea prev_refresh_hash; timestamptz expires_at; timestamptz refresh_expires_at; text device_label; text ip_prefix; timestamptz revoked_at }
  auth_tokens { uuid id PK; uuid user_id FK; text purpose; bytea token_hash UK; timestamptz expires_at; timestamptz used_at }
  security_events { bigint id PK; uuid user_id FK; uuid actor_id FK; text type; text ip_prefix; jsonb details }
  trips { uuid id PK; uuid user_id FK; trip_status status; timestamptz arrive_by; text route_polyline; int distance_m; int duration_s; jsonb feasibility; int version }
  stops { uuid id PK; uuid trip_id FK; smallint seq; stop_kind kind; text provider_place_id; float lat; float lng; data_source source; int dwell_s; jsonb constraints }
  trip_revisions { uuid id PK; uuid trip_id FK; int version; revision_author author; jsonb plan; bool confirmed }
  preferences { uuid id PK; uuid user_id FK; text key; jsonb value; text source }
  saved_places { uuid id PK; uuid user_id FK; text label; text label_key; text place_id; text name; float lat; float lng; data_source source }
  agent_conversations { uuid id PK; uuid user_id FK; jsonb state; timestamptz expires_at }
  disruption_events { uuid id PK; uuid user_id FK; text type; float lat; float lng; int radius_m; bool blocking; data_source source; bool verified; text provider; text provider_ref; timestamptz expires_at }
  fuel_prices { bigint id PK; text region; text fuel_type; numeric cents_per_litre; date period; text source; bool verified; uuid user_id FK; timestamptz released_at }
  scenic_features { bigint id PK; text osm_ref; text kind; text name; float lat; float lng }
  provider_fetches { text provider PK; timestamptz fetched_at; bool ok; text detail }
  idempotency_keys { uuid user_id PK; text key PK; text request_hash; jsonb response_body }
  agent_runs { uuid id PK; text trace_id; text model; text prompt_version; run_status status; int input_tokens; int output_tokens; numeric cost_usd; int latency_ms }
  tool_calls { bigint id PK; uuid run_id FK; text tool_name; jsonb args_redacted; tool_call_status status; int attempt }
  eval_events { bigint id PK; text suite; text case_id; bool passed; jsonb expected; jsonb actual }
```

## Tables

| Table | Purpose | Key decisions |
|---|---|---|
| `users` | Account, credentials, privacy settings | `password_hash` is scrypt with a per-user salt; `role` ∈ user/admin and `status` ∈ active/disabled (CHECK); `failed_logins` + `locked_until` for lockout; MFA secret **AES-256-GCM encrypted**, recovery codes stored as hashes; user-controlled `history_retention_days` (1–365) and `save_history` opt-out |
| `sessions` | One row per signed-in device | Only **SHA-256 hashes** of the access and refresh tokens; `prev_refresh_hash` detects replay of a rotated refresh token; device label, user agent and an IP **prefix** (/24 or /48) for the device list; revocation reason |
| `auth_tokens` | Email-verification and password-reset links | Hash only, single use (`used_at`), short expiry (24 h / 30 min); requesting a new link invalidates older ones |
| `security_events` | Security audit log | Sign-ins, failures, lockouts, token theft, password/MFA changes, admin actions (`actor_id`); IP prefix only, never passwords or tokens; **append-only** for the app role; kept 180 days |
| `trips` | A planned/active journey | Route summary comes **only from the routing provider**; `feasibility` holds the deterministic deadline check; `version` for optimistic concurrency |
| `stops` | Ordered origin/waypoints/destination | `source` = `provider` / `simulated` / `user` so the UI labels provenance honestly; a `provider` stop must have a `provider_place_id` (DB check) so places can't be invented; `constraints` = `{must:[], prefer:[]}` |
| `trip_revisions` | Every plan change, by user or agent | Supports "confirm before committing material changes" and audit of AI edits |
| `preferences` | Long-term explicit preferences | `key` is an allow-list (CHECK) — no free-form or inferred sensitive traits; `source` can only be `explicit` |
| `saved_places` | Usual destinations ("Home", "Work") | Created only by the user; the place is **re-verified with the maps provider** on save (coordinates never come from the client); unique label per user; max 20; only places the message mentions reach the planner; deleted by the user, by "delete all", or with the account |
| `agent_conversations` | Short-lived planner session (a plan waiting for Confirm survives a restart) | Separate from long-term memory; 30-min `expires_at`; the user's position inside is **rounded to 3 decimals (~100 m)** |
| `disruption_events` | Simulated / user-reported events (per user) and real 511 NL events (shared, `user_id` NULL) | `verified = (source = 'provider')` and `(source = 'provider') = (user_id IS NULL)` enforced by CHECKs, so a user report can never look verified |
| `fuel_prices` | StatCan monthly averages (shared) and a price the user entered (own) | `source` ∈ statcan/user; `verified = (source <> 'user')`; period, release date and vector id kept as the source |
| `scenic_features` | OpenStreetMap viewpoints, coast, parks, water, historic sites (St. John's) | Imported once (ODbL); read-only for the app role |
| `provider_fetches` | Last call per external provider | Throttling and "last known" labels (StatCan ≤ 1/day, 511 NL ≤ 1 per 2 min) |
| `idempotency_keys` | Safe retries of trip mutations | Same key + same body ⇒ replay; different body ⇒ 409; 24 h expiry |
| `agent_runs` / `tool_calls` | AI observability | Model, prompt version, tokens, cost, latency, status; arguments stored **redacted** |
| `eval_events` | Evaluation results | One row per test-case run, with git SHA, model and prompt version for regression tracking |

## Privacy by design
- **No GPS trail.** Live location updates are processed in memory for off-route detection and never written to the database. Only the stops the user chose are stored.
- **Deletion:** `DELETE /api/trips/:id`, `DELETE /api/trips`, `DELETE /api/preferences/:key`, `DELETE /api/preferences` (all preferences + saved places), `DELETE /api/saved-places/:id`, `DELETE /api/fuel-prices`, `DELETE /api/disruptions`, `DELETE /api/me`. Everything cascades from `users`/`trips`.
- **Retention:** `purge_expired_data()` runs hourly and removes trips older than each user's retention, sessions whose refresh token expired, used/expired auth links, idempotency keys, agent traces older than 30 days and security events older than 180 days.

## Least privilege
The API connects as `nav_app`, not the owner:
- `SELECT/INSERT/UPDATE/DELETE` only on the application tables; append-only on `tool_calls`, `eval_events` and `security_events` (a compromised API cannot erase the audit trail).
- No DDL (`CREATE`, `DROP`, `ALTER`), no superuser, `statement_timeout = 5s`.
- All queries are parameterized; there is no code path that builds SQL from user or model text.

Verified: `DROP TABLE users` → *must be owner*; `CREATE TABLE` → *permission denied*; `DELETE FROM eval_events` → *permission denied*.
