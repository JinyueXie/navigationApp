# REST API

Base URL: `http://localhost:4000/api` · JSON only · body limit 50 KB

## Authentication
Email + password accounts (scrypt-hashed), optional two-step verification (TOTP), one **session per device**.
- **Access token**: opaque, 32 random bytes, valid 15 min (`ACCESS_TOKEN_TTL_MIN`), sent as `Authorization: Bearer <token>`.
- **Refresh token**: opaque, valid 30 days (`REFRESH_TOKEN_TTL_DAYS`), **rotated on every use**. Browsers receive it only as an `HttpOnly; SameSite=Strict; Path=/api/auth` cookie (`hn_refresh`); native clients can send `X-Token-Delivery: body` to receive it in JSON. Replaying an already-rotated refresh token revokes that device (stolen-token detection).
- Only SHA-256 hashes of tokens are stored. All routes except `/health` and the public `/auth/*` routes require a valid access token. An expired access token returns `401 TOKEN_EXPIRED`; the client calls `/auth/refresh` once and retries.
- Authorization is server-side: every data query filters by `user_id`; `/admin/*` requires `role = 'admin'` (granted only by `npm run admin:grant`, never through the API). Admins cannot read trips, stops or preferences.
- `POST /auth/dev-login` (passwordless) still exists for tests and quick demos and is **disabled when `NODE_ENV=production`**.

## Errors
```json
{ "error": { "code": "BAD_REQUEST", "message": "Invalid body", "details": { "fieldErrors": { "text": ["String must contain at least 2 character(s)"] } } }, "traceId": "…" }
```
Codes: `BAD_REQUEST` 400 · `WEAK_PASSWORD` 400 · `UNAUTHORIZED` / `TOKEN_EXPIRED` / `INVALID_CREDENTIALS` / `INVALID_MFA_CODE` / `REAUTH_REQUIRED` 401 · `ACCOUNT_DISABLED` / `EMAIL_NOT_VERIFIED` / `FORBIDDEN` 403 · `NOT_FOUND` 404 · `CONFLICT` / `REFRESH_RACE` 409 · `RATE_LIMITED` / `DAILY_QUOTA_EXCEEDED` / `TOO_MANY_ATTEMPTS` 429 · `UPSTREAM_ERROR` 502 · `INTERNAL` 500.

**Rate limits by cost tier** (`server/src/middleware/rateLimits.js`); a 429 names the tier in `error.details.tier`:

| Tier | Key | Per minute | Per day | Endpoints |
|---|---|---|---|---|
| global | IP | 300 | – | everything (flood guard) |
| auth | IP | 20 | – | register, login, verify, resend, forgot/reset, dev-login, password change, MFA enable/disable |
| login per account | email | 5 failures / 15 min | – | login (same for unknown emails, so no enumeration) |
| standard | user | 120 | – | trips, preferences, /me, sessions, admin |
| maps | user | 60 | 2,000 | places, routes (paid provider calls) |
| ai | user | 20 | 300 | `/agent/plan` (model tokens) |
| voice | user | 30 | 400 | `/voice/transcribe` |
| vision | user | 10 | 60 | `/vision/sign` (most expensive per call) |

## Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/health` | DB status, maps provider (and whether simulated), AI enabled |
| POST | `/auth/register` | `{email, password, displayName?}` → always `202` with the same message (no enumeration); sends a confirmation link |
| POST | `/auth/verify-email` | `{token}` from the emailed link (single use, 24 h) |
| POST | `/auth/resend-verification` | `{email}` → always `202` |
| POST | `/auth/login` | `{email, password, mfaCode?, deviceLabel?}` → tokens, or `{mfaRequired: true}` |
| POST | `/auth/refresh` | Refresh cookie (or `{refreshToken}`) → new access + rotated refresh token |
| POST | `/auth/logout` | Revoke this device (works with the access token or the refresh cookie) |
| POST | `/auth/password/forgot` | `{email}` → always `202`; emails a single-use link valid 30 min |
| POST | `/auth/password/reset` | `{token, newPassword}` → sets password, **signs out every device** |
| POST | `/auth/password/change` | `{currentPassword, newPassword}` → signs out every **other** device |
| GET | `/auth/sessions` | Signed-in devices (label, sign-in method, network prefix, last active, `current`) |
| DELETE | `/auth/sessions/:id` | Sign out one device (own sessions only) |
| POST | `/auth/logout-all` | `{includeThisDevice?}` → sign out other devices |
| POST | `/auth/mfa/setup` · `/auth/mfa/enable` · `/auth/mfa/disable` | TOTP setup (secret + `otpauth://` URI) → enable with a code (returns 10 one-time recovery codes once) → disable with password + code |
| GET | `/auth/events` | The user's own recent security activity |
| GET | `/auth/dev/outbox` | **Simulated** email inbox (dev/test only; 404 in production) |
| POST | `/auth/dev-login` | Passwordless dev login (disabled in production) |
| GET / PATCH / DELETE | `/me` | View, update privacy settings, or delete account and all data (`DELETE` needs `{password}` if the account has one) |
| GET | `/admin/users?q=` | Admin: find accounts (no trip data) |
| POST | `/admin/users/:id/status` | Admin: `{status: "disabled" \| "active", reason?}`; disabling revokes all sessions at once |
| POST | `/admin/users/:id/revoke-sessions` | Admin: sign a user out everywhere |
| GET | `/admin/security-events?userId=&type=` | Admin: security audit log |
| POST | `/places/geocode` | Resolve text to verified navigation targets + a `resolution` decision (`unique` / `multiple` / `none`) |
| POST | `/places/nearby` | Category search (allow-listed categories) near a point |
| POST | `/routes` | Compute a multi-stop route + deadline feasibility (no save) |
| POST | `/agent/plan` | AI planner: `{message, conversationId?, selectedPlaceId?, location?, utcOffsetMin}` → `clarify` / `proposed` / `fallback` |
| POST | `/agent/confirm` | Save the proposed AI plan — **requires `Idempotency-Key`** |
| POST | `/navigation/update` | Live progress: `{position, accuracyM, polyline, routeDurationS, remainingDwellS, offRouteStreak}` → off-route, reroute flag, ETA. Position is not stored |
| GET | `/trips` | Trip history (`?limit=&before=`) |
| POST | `/trips` | Save a trip — **requires `Idempotency-Key`** |
| GET / DELETE | `/trips/:id` | View or delete one trip |
| DELETE | `/trips` | Delete all history |
| GET | `/preferences` | List explicit preferences |
| PUT / DELETE | `/preferences/:key` | Set or delete one preference |

### POST /places/geocode
```http
POST /api/places/geocode
{ "text": "mall", "near": { "lat": 47.57, "lng": -52.73 } }
```
```json
{ "ambiguous": true, "provider": "mock",
  "resolution": { "status": "multiple", "selectedPlaceId": null,
                  "reason": "Several different places match: the user must choose.",
                  "stats": { "raw": 5, "afterIdDedupe": 5, "afterMerge": 4, "grouped": 2, "targets": 2 } },
  "candidates": [
    { "placeId": "mock-avalon-mall", "name": "Avalon Mall", "address": "48 Kenmount Rd, St. John's, NL", "lat": 47.5617, "lng": -52.751, "source": "simulated",
      "mergedFrom": ["mock-avalon-mall-listing2"], "aliases": ["Avalon Mall Shopping Centre (simulated)"],
      "within": [ { "placeId": "mock-avalon-food-court", "name": "Avalon Mall Food Court (simulated)" } ],
      "accessPoints": [ { "placeId": "mock-avalon-north-entrance", "name": "Avalon Mall North Entrance (simulated)" } ] },
    { "placeId": "mock-village-mall", "name": "Village Shopping Centre", "...": "…" } ] }
```
The provider returned 5 records; the server merged a duplicate listing, grouped the food court inside the mall, kept the entrance as a separate target, and left **2 real destinations**, so the user must choose. `unique` ⇒ continue with `selectedPlaceId`. `none` ⇒ "no verified match". Nothing is ever guessed. See `server/src/lib/placeResolution.js`.

### POST /routes
_Values below are illustrative._
```http
POST /api/routes
{ "origin": { "label": "Current location", "lat": 47.575, "lng": -52.73 },
  "waypoints": [ { "placeId": "mock-gas-kenmount", "label": "Kenmount Fuel", "lat": 47.559, "lng": -52.758, "category": "gas_station", "dwellMin": 5 } ],
  "destination": { "placeId": "mock-avalon-mall", "label": "Avalon Mall", "lat": 47.5617, "lng": -52.751 },
  "arriveBy": "2026-12-19T16:30:00-03:30" }
```
```json
{ "route": { "provider": "mock", "source": "simulated", "trafficAware": false, "distanceM": 3512, "durationS": 316,
             "polyline": "…", "legs": [ { "distanceM": 2641, "durationS": 238 }, { "distanceM": 871, "durationS": 78 } ] },
  "feasibility": { "feasible": true, "departAt": "…", "eta": "…", "driveS": 316, "dwellS": 300, "totalS": 616, "slackS": 5400,
                   "reason": "Arrives 90 min before the deadline" } }
```
The ETA and feasibility come from deterministic code (`services/planning.js`), not from a model.

### POST /trips
Same body as `/routes` plus optional `title`, `originalRequest`, `objective`. Header `Idempotency-Key: <uuid>`.
- First call → `201 { trip }` (the route is recomputed server-side; a client-supplied route is never trusted)
- Same key and body → same `201` response with `Idempotent-Replay: true` (no duplicate trip)
- Same key, different body → `409 CONFLICT`

### PUT /preferences/:key
`key` ∈ `avoid_tolls, avoid_highways, avoid_ferries, fuel_type, accessibility, default_objective, max_detour_min, home_label, work_label`
```http
PUT /api/preferences/avoid_tolls
{ "value": true }
```

### POST /agent/plan
```http
POST /api/agent/plan
{ "message": "Take me to the mall and stop for gas", "location": { "lat": 47.575, "lng": -52.73 }, "utcOffsetMin": -210 }
```
```json
{ "conversationId": "…", "status": "clarify", "question": "Which mall do you mean?",
  "options": [ { "placeId": "mock-avalon-mall", "name": "Avalon Mall", "dataSource": "simulated" }, { "placeId": "mock-village-mall", "name": "Village Shopping Centre" } ],
  "activePreferences": { "avoid_tolls": true },
  "trace": [ { "step": 1, "tool": "geocode_place", "args": { "query": "the mall" }, "status": "ok", "attempts": 1 } ],
  "usage": { "input": 2891, "output": 61 }, "latencyMs": 2510 }
```
Next turn: `{ "conversationId": "…", "selectedPlaceId": "mock-avalon-mall" }` → `status: "proposed"` with `plan`, `route`, `feasibility`, `alternatives`, `requiresConfirmation: true`. On AI failure: `status: "fallback"`, `reason` ∈ `AI_DISABLED, MODEL_TIMEOUT, MODEL_UNAVAILABLE, STEP_LIMIT, TOO_MANY_TOOL_ERRORS`.

### POST /navigation/update
```json
{ "distanceToRouteM": 363, "thresholdM": 50, "offRoute": true, "offRouteStreak": 2, "reroute": true,
  "progressPct": 22, "remainingM": 2100, "remainingDriveS": 240, "remainingDwellS": 300, "eta": "…", "arrived": false }
```
The client recalculates via `POST /routes` from the current position when `reroute` is true (after 2 consecutive off-route readings, to ignore GPS jitter).
