# Security & privacy note

## 1. Data collected

| Data | Why | Where | Retention |
|---|---|---|---|
| Email, display name | Sign-in | `users` | Until the user deletes the account (`DELETE /api/me`) |
| Password (**scrypt hash only**), MFA secret (**AES-256-GCM encrypted**), recovery codes (**hashes**) | Authentication | `users` | Until changed or the account is deleted |
| Access / refresh tokens (**SHA-256 hashes only**), device label, browser, **IP prefix** (/24 or /48) | Device sessions | `sessions` | Access 15 min, refresh 30 days (rotated); purged 1 day after expiry / 30 days after revocation |
| Email-verification and reset links (**hash only**) | Account recovery | `auth_tokens` | 24 h / 30 min, single use; purged after expiry |
| Security events (type, time, IP prefix, browser) | Audit, "was this you?" | `security_events` | 180 days; user link set to NULL when the account is deleted |
| Trips the user saved: chosen stops (label, address, coordinates; a start that is the user's own position is rounded to ~100 m), route summary, deadline, and each confirmed change as a revision | Trip history | `trips`, `stops`, `trip_revisions` | User-set: 7 / 30 / 90 (default) / 365 days, then purged automatically. Deletable one by one or all at once |
| Original typed request | Shown in history | `trips.original_request` | Same as the trip. **Not stored** if the user turns off "Save my original trip requests" |
| Explicit preferences (avoid tolls, fuel type…) | Personalization | `preferences` | Until the user deletes them. Only allow-listed keys (DB `CHECK`); `source` can only be `explicit`, so nothing is inferred |
| Usual destinations (label + verified place) | "Take me home" | `saved_places` | Until the user deletes them (one, all, or with the account). Created only by the user, never learned from trips; only the place a message mentions is given to the AI (no coordinates) |
| AI run metadata (model, prompt version, tokens, cost, latency, status) + **redacted** request and tool arguments | Observability, evaluation | `agent_runs`, `tool_calls` | 30 days |
| Live GPS positions during navigation | Off-route detection, ETA | **Not stored.** Processed in memory per request by `/api/navigation/update` | None |
| Disruption events (simulated or user-reported: type, point, time) | Reroute recommendations | PostgreSQL `disruption_events`, per user; never shared between users | 1 hour (`expires_at`) |
| 511 NL road events (public data) | Real closures during navigation | PostgreSQL, shared (no user id); replaced on each refresh | Until the provider stops listing them |
| Fuel prices | Budget estimate | StatCan averages (public, shared); a price you enter is stored with your user id and used only for you | Yours: 14 days or until you delete it (`DELETE /api/fuel-prices`); deleted with the account |
| Rounded position (0.1°, ~10 km) sent to Open-Meteo and Environment Canada | Live weather and alerts | Not stored; the service caches the public weather answer by rounded point for 10 min. No identifiers or keys are sent | — |
| Voice (capability C) | Hands-free requests | Mic open only in visible conversation mode (auto-closes after 30 s of silence); only detected speech clips (not continuous audio) are sent to our server and on to OpenAI for transcription; **audio is not stored or logged**; the text is handled like typed text. Fallback mode uses the browser's recognizer (in Chrome, processed by Google) | None |
| Photos of signs (capability G) | Read the sign | Sent to the vision model once; **not stored, not logged**; downscaled in the browser first | None |
| Current location sent to the AI planner | Routing from "current_location" | Conversation state in PostgreSQL `agent_conversations` (so a plan survives a restart), **rounded to 3 decimals (~100 m)** when stored; **never sent to the model** (the model sees only the placeholder `current_location`) | Conversation expires after 30 min; deleted with the account |

**Data minimization choices:** no GPS trail, no background location, no analytics, no third-party trackers, request bodies are never logged.

## 2. Secrets handling
- All secrets (`OPENAI_API_KEY`, `GOOGLE_MAPS_API_KEY`, DB passwords, `AUTH_SECRET_KEY` for MFA secrets) live in `.env` files, which are git-ignored. Only `.env.example` with placeholders is committed.
- Config is validated at startup with zod; secret values are never logged.
- API keys are used **only on the server**. The browser never sees them.
- Recommended: restrict the Google key by API, set a monthly spending limit on the OpenAI project, and rotate keys if exposed.

## 3. Authentication & authorization
Code: `server/src/services/authService.js`, `server/src/middleware/auth.js`, `server/src/routes/auth.js`, `server/src/routes/admin.js`, `server/src/lib/authCrypto.js` (only `node:crypto`, no extra dependencies). Tests: `server/tests/auth.test.js` (24 integration tests), `server/tests/authCrypto.test.js` (7 unit tests, incl. the RFC 6238 test vector), `server/tests/authCrypto.test.js`.

| Question | Answer in this build |
|---|---|
| **1. How do users register and sign in safely?** | Email + password. Passwords: 12–128 characters, common passwords and the email name refused (NIST 800-63B style), stored as **scrypt** (N=2^14, r=8, p=1, 16-byte salt) and compared in constant time. Email confirmation via a single-use 24 h link (required when `REQUIRE_EMAIL_VERIFICATION=true`, the production default). Every sign-in sends a "new sign-in" email. |
| **2. How do users recover the account?** | "Forgot password" emails a single-use link valid 30 min (a new request invalidates older links). Resetting **signs out every device** and emails a "password changed" notice. If the user lost their phone, one of 10 one-time **recovery codes** replaces the MFA code. |
| **3. How do users sign out?** | `POST /auth/logout` revokes this device's session row and clears the cookie; works even with an expired access token (uses the refresh cookie). |
| **4. How do users manage several devices?** | One `sessions` row per device with label ("Chrome on Windows"), sign-in method, network prefix and last activity. Security tab: sign out any single device or all other devices. |
| **5. What if a token is stolen?** | Access tokens live 15 min. Refresh tokens are **rotated on every use**; if an already-used refresh token is replayed, the server assumes theft, **revokes that device** and logs `refresh_token_reuse` (10 s grace for two tabs refreshing at once). Refresh tokens are in an `HttpOnly; SameSite=Strict; Path=/api/auth` cookie, so page scripts (XSS) cannot read them and other sites cannot send them; the access token is kept in memory only. The user can see and revoke devices. |
| **6. What if the password or email is attacked?** | Brute force: see 9. Password change requires the current password and signs out other devices; reset requires inbox access. **Optional TOTP two-step verification** (set up by scanning a QR code that the browser draws itself, so the secret is never sent to a third-party QR service; RFC 6238, ±30 s drift, replay-protected, secret encrypted at rest with `AUTH_SECRET_KEY`); turning it off needs password + code. Emails on sign-in, lockout, password change and MFA change let the owner react. Deleting the account needs the password again. *Not built:* changing the email address (design: confirm the new address and notify the old one). |
| **7. Can users access other people's data?** | No. Authorization is on the server only: every query filters by the authenticated `user_id` (`... WHERE id=$1 AND user_id=$2`), including session revocation. Tests confirm user B cannot delete A's trip or revoke A's session. Admins have **no** endpoint for trips, stops or preferences. |
| **8. How do admins control accounts?** | `role` column (`user`/`admin`, DB CHECK). `/api/admin/*` checks the role server-side. Admins can search accounts, **disable** (all sessions revoked immediately; sign-in refused), re-enable, sign a user out everywhere and read the security log. Admins cannot disable themselves. The admin role can only be granted with the operator CLI `npm run admin:grant -- <email>`, never through the API. |
| **9. How do we stop brute force and account enumeration?** | Per-IP limit on auth routes (20/min); per-account limit (5 failures / 15 min) that applies **identically to unknown emails**; DB lockout for 15 min after 5 consecutive failures, with an email to the owner. Login returns one generic error for unknown email and wrong password and runs scrypt in both cases (no timing difference). Register, forgot-password and resend-verification always return the same 202 response; an existing owner is told by email instead. |
| **10. How do we record and investigate security events?** | `security_events` table, **append-only** for the API role: register, verify, sign-in success/failure, lockout, MFA failure, token reuse, logout, device revocation, password change/reset, MFA on/off, recovery-code use, role change and admin actions with `actor_id`. Only IP prefix and browser are kept, never passwords, tokens or codes. Users see their own activity in the Security tab; admins filter by user or event type. Retention 180 days. |

**Dev shortcuts (clearly labelled):** the passwordless `POST /auth/dev-login` and the **simulated email inbox** (`GET /api/auth/dev/outbox`, shown on the sign-in page) exist because there is no mail provider in this assessment. Both return 403/404 when `NODE_ENV=production`; the mail adapter (`services/mailer.js`) would call SES/SendGrid there.

## 4. Input validation & abuse controls
- Every request body, query and path parameter is validated with zod (types, ranges, lengths, enums). Body limit 50 KB (3 MB on `/api/voice` for short recordings with 30 requests/min/user; 6 MB only on `/api/vision`, which also checks the image type and has its own limit of 10 requests/min/user).
- **Rate limits by cost** (`middleware/rateLimits.js`): endpoints are grouped by what an abuser could cost us, each with a per-minute limit and, for paid APIs, a **daily quota per user**: global 300/min/IP · auth 20/min/IP + 5 failed logins/15 min/account · standard 120/min/user · maps 60/min and 2,000/day · AI planner 20/min and 300/day · voice 30/min and 400/day · vision 10/min and 60/day. A 429 says which tier was hit. The daily quota stops one account from slowly running up a model or Maps bill while staying under the per-minute limit.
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
| Inspect / rename / delete usual destinations | History & privacy tab → *Usual destinations* (`/api/saved-places`) |
| Delete all long-term memory at once | History & privacy tab → *Delete all preferences and saved places* (`DELETE /api/preferences`) |
| Sign out one device / all other devices | Security tab (`DELETE /api/auth/sessions/:id`, `POST /api/auth/logout-all`) |
| Delete account and everything linked | Security tab → *Delete my account* (`DELETE /api/me`, password required; cascades to sessions, auth links, trips, stops, preferences, saved places, conversations, own disruption events and own fuel prices; AI run and security-event rows lose their user link) |

## 8. Known gaps (honest list)
- No external identity provider (OIDC/SSO) and no passkeys (WebAuthn) yet; the API depends only on `req.user`, so either can be added behind `requireAuth`. No email-address change flow.
- Emails are simulated (in-memory dev inbox); a real provider is needed before production.
- No breached-password check (Have I Been Pwned k-anonymity API) yet; only a small local deny-list.
- External data calls are minimal and carry no user data: StatCan (≤ 1/day, no parameters about the user), 511 NL Open511 / Events API (≤ 1 per 2 min, shared; keyless by default), OpenStreetMap (one-time import, none at runtime). The 511 key lives only in `server/.env`.
- Rate-limit counters and the per-account login throttle are kept in process memory, which suits a single instance. Production would use Redis so limits hold across replicas (the DB lockout already does).
- No HTTPS in local development (would be terminated at a reverse proxy in production).
- `npm audit` reports advisories in transitive dev dependencies; none are in the request path, but they are not yet triaged.
