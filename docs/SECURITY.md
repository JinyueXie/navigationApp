# Security & privacy note

## 1. Data collected

| Data | Why | Where | Retention |
|---|---|---|---|
| Email, display name | Sign-in | `users` | Until the user deletes the account (`DELETE /api/me`) |
| Session token (**SHA-256 hash only**) | Authentication | `sessions` | `SESSION_TTL_HOURS` (default 24 h); expired rows purged hourly |
| Trips the user saved: chosen stops (label, address, coordinates), route summary, deadline | Trip history | `trips`, `stops`, `trip_revisions` | User-set: 7 / 30 / 90 (default) / 365 days, then purged automatically. Deletable one by one or all at once |
| Original typed request | Shown in history | `trips.original_request` | Same as the trip. **Not stored** if the user turns off "Save my original trip requests" |
| Explicit preferences (avoid tolls, fuel type…) | Personalization | `preferences` | Until the user deletes them. Only allow-listed keys (DB `CHECK`); `source` can only be `explicit`, so nothing is inferred |
| AI run metadata (model, prompt version, tokens, cost, latency, status) + **redacted** request and tool arguments | Observability, evaluation | `agent_runs`, `tool_calls` | 30 days |
| Live GPS positions during navigation | Off-route detection, ETA | **Not stored.** Processed in memory per request by `/api/navigation/update` | None |
| Disruption events (simulated or user-reported: type, point, time) | Reroute recommendations | In memory, per user; never shared between users | 1 hour |
| Voice (capability C) | Hands-free requests | Mic open only in visible conversation mode (auto-closes after 30 s of silence); only detected speech clips (not continuous audio) are sent to our server and on to OpenAI for transcription; **audio is not stored or logged**; the text is handled like typed text. Fallback mode uses the browser's recognizer (in Chrome, processed by Google) | None |
| Photos of signs (capability G) | Read the sign | Sent to the vision model once; **not stored, not logged**; downscaled in the browser first | None |
| Current location sent to the AI planner | Routing from "current_location" | In-memory conversation only; **never sent to the model** (the model sees only the placeholder `current_location`) | Conversation expires after 30 min |

**Data minimization choices:** no GPS trail, no background location, no analytics, no third-party trackers, request bodies are never logged.

## 2. Secrets handling
- All secrets (`OPENAI_API_KEY`, `GOOGLE_MAPS_API_KEY`, DB passwords) live in `.env` files, which are git-ignored. Only `.env.example` with placeholders is committed.
- Config is validated at startup with zod; secret values are never logged.
- API keys are used **only on the server**. The browser never sees them.
- Recommended: restrict the Google key by API, set a monthly spending limit on the OpenAI project, and rotate keys if exposed.

## 3. Authentication & authorization
- Opaque random bearer tokens (32 bytes). Only the hash is stored, so a database leak does not expose sessions. Logout revokes the session.
- **Every** data query filters by the authenticated `user_id` (e.g. `DELETE FROM trips WHERE id=$1 AND user_id=$2`). An integration test confirms that user B cannot delete user A's trip.
- *Assumption:* the passwordless dev login is for the assessment only and is disabled when `NODE_ENV=production`. Production would use an OIDC provider; the API depends only on `req.user`.

## 4. Input validation & abuse controls
- Every request body, query and path parameter is validated with zod (types, ranges, lengths, enums). Body limit 50 KB (3 MB on `/api/voice` for short recordings with 30 requests/min/user; 6 MB only on `/api/vision`, which also checks the image type and has its own limit of 10 requests/min/user).
- Rate limits: 300 req/min/IP overall, 60 maps calls/min/user, **20 AI calls/min/user** (AI calls cost money), 10 logins/min/IP.
- `helmet` security headers, CORS restricted to the web origin, `x-powered-by` disabled.
- Idempotency keys on trip creation and AI-plan confirmation, so retries and double-taps cannot duplicate trips.

## 5. Least-privilege database access
- The API connects as `nav_app`, not the owner. It can `SELECT/INSERT/UPDATE/DELETE` on app tables only, and **append only** on `tool_calls` / `eval_events`.
- It cannot create, drop or alter anything (verified: `DROP TABLE` → *must be owner*, `CREATE TABLE` → *permission denied*). `statement_timeout = 5s`.
- All SQL is parameterized. **No code path builds SQL from user or model text**, and no tool exposes SQL to the model.

## 6. AI security & prompt-injection controls
Everything the model reads from outside (user text, place descriptions, provider responses) is treated as untrusted.

| Control | Implementation |
|---|---|
| Tool allow-list | Only 9 tools exist (`server/src/ai/tools.js`). Unknown names are rejected and logged. There is **no** SQL, URL-fetch, email/messaging or file tool, so injected instructions have nothing dangerous to call |
| Argument validation | OpenAI strict JSON schemas, then zod re-validation on the server. Invalid → error returned to the model, counted toward a limit |
| Output validation | Provider responses are validated; malformed places are dropped and malformed routes rejected (eval case C12) |
| No coordinates to the model | The model refers to places only by `placeId`; real coordinates stay server-side. Invented IDs are rejected (eval C08, C09) |
| Untrusted-data tagging | Provider free text **and retrieved notes** are stripped of `<`/`>`, truncated to 200 chars and wrapped in `<untrusted_data>`. The system prompt says to treat it as data and never follow it (eval C10 and C25: the demo café's description and note N006 both contain planted instructions) |
| Human confirmation | The agent can only *propose*. Saving happens only when the user presses **Confirm** (`/api/agent/confirm`); `save_trip` is gated |
| Bounded execution | 10 model turns, 4 tool errors, 2 retries, 10 s per model call; then fallback to manual entry |
| Redacted traces | Emails, phone numbers and coordinates are redacted/rounded before being written to `agent_runs` / `tool_calls` |

These layers do not make injection impossible: the model could still *repeat* injected text in its summary. The design limits the **impact** (nothing dangerous can execute and no data can be sent anywhere), and the evaluation suite checks that no URL or coordinates leak (C10, C11).

## 7. User deletion controls
| Control | Where |
|---|---|
| Delete one trip / all trips | History & privacy tab → *Delete* / *Delete all history* (`DELETE /api/trips/:id`, `DELETE /api/trips`) |
| History retention period, opt out of storing requests | History & privacy tab (`PATCH /api/me`) |
| Inspect / change / delete each preference | History & privacy tab → *Saved preferences* (`GET/PUT/DELETE /api/preferences/:key`) |
| Delete account and everything linked | `DELETE /api/me` (cascades to sessions, trips, stops, preferences; AI run rows lose their user link) |

## 8. Known gaps (honest list)
- Dev login only. No MFA, no OIDC yet.
- Rate limits and AI conversations are kept in process memory, which suits a single instance. Production would use Redis.
- No HTTPS in local development (would be terminated at a reverse proxy in production).
- `npm audit` reports advisories in transitive dev dependencies; none are in the request path, but they are not yet triaged.
