# Database design (PostgreSQL 16)

Schema source: [`db/init/001_schema.sql`](../db/init/001_schema.sql) · Roles: [`db/init/002_roles.sh`](../db/init/002_roles.sh)

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ trips : owns
  users ||--o{ preferences : sets
  users ||--o{ idempotency_keys : sends
  trips ||--|{ stops : "ordered by seq"
  trips ||--o{ trip_revisions : "versioned plans"
  users ||--o{ agent_runs : triggers
  trips ||--o{ agent_runs : "planned by"
  agent_runs ||--o{ tool_calls : makes

  users { uuid id PK; citext email UK; bool save_history; int history_retention_days }
  sessions { uuid id PK; uuid user_id FK; bytea token_hash UK; timestamptz expires_at; timestamptz revoked_at }
  trips { uuid id PK; uuid user_id FK; trip_status status; timestamptz arrive_by; text route_polyline; int distance_m; int duration_s; jsonb feasibility; int version }
  stops { uuid id PK; uuid trip_id FK; smallint seq; stop_kind kind; text provider_place_id; float lat; float lng; data_source source; int dwell_s; jsonb constraints }
  trip_revisions { uuid id PK; uuid trip_id FK; int version; revision_author author; jsonb plan; bool confirmed }
  preferences { uuid id PK; uuid user_id FK; text key; jsonb value; text source }
  idempotency_keys { uuid user_id PK; text key PK; text request_hash; jsonb response_body }
  agent_runs { uuid id PK; text trace_id; text model; text prompt_version; run_status status; int input_tokens; int output_tokens; numeric cost_usd; int latency_ms }
  tool_calls { bigint id PK; uuid run_id FK; text tool_name; jsonb args_redacted; tool_call_status status; int attempt }
  eval_events { bigint id PK; text suite; text case_id; bool passed; jsonb expected; jsonb actual }
```

## Tables

| Table | Purpose | Key decisions |
|---|---|---|
| `users` | Account + privacy settings | User-controlled `history_retention_days` (1–365) and `save_history` opt-out |
| `sessions` | Bearer sessions | Only the **SHA-256 hash** of the token is stored; expiry + revocation |
| `trips` | A planned/active journey | Route summary comes **only from the routing provider**; `feasibility` holds the deterministic deadline check; `version` for optimistic concurrency |
| `stops` | Ordered origin/waypoints/destination | `source` = `provider` / `simulated` / `user` so the UI labels provenance honestly; a `provider` stop must have a `provider_place_id` (DB check) so places can't be invented; `constraints` = `{must:[], prefer:[]}` |
| `trip_revisions` | Every plan change, by user or agent | Supports "confirm before committing material changes" and audit of AI edits |
| `preferences` | Long-term explicit preferences | `key` is an allow-list (CHECK) — no free-form or inferred sensitive traits; `source` can only be `explicit` |
| `idempotency_keys` | Safe retries of trip mutations | Same key + same body ⇒ replay; different body ⇒ 409; 24 h expiry |
| `agent_runs` / `tool_calls` | AI observability | Model, prompt version, tokens, cost, latency, status; arguments stored **redacted** |
| `eval_events` | Evaluation results | One row per test-case run, with git SHA, model and prompt version for regression tracking |

## Privacy by design
- **No GPS trail.** Live location updates are processed in memory for off-route detection and never written to the database. Only the stops the user chose are stored.
- **Deletion:** `DELETE /api/trips/:id`, `DELETE /api/trips`, `DELETE /api/preferences/:key`, `DELETE /api/me`. Everything cascades from `users`/`trips`.
- **Retention:** `purge_expired_data()` runs hourly and removes trips older than each user's retention, expired sessions and idempotency keys, and agent traces older than 30 days.

## Least privilege
The API connects as `nav_app`, not the owner:
- `SELECT/INSERT/UPDATE/DELETE` only on the application tables; append-only on `tool_calls` and `eval_events`.
- No DDL (`CREATE`, `DROP`, `ALTER`), no superuser, `statement_timeout = 5s`.
- All queries are parameterized; there is no code path that builds SQL from user or model text.

Verified: `DROP TABLE users` → *must be owner*; `CREATE TABLE` → *permission denied*; `DELETE FROM eval_events` → *permission denied*.
