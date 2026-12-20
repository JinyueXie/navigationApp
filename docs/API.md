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
| POST | `/auth/mfa/setup` · `/auth/mfa/enable` · `/auth/mfa/disable` | TOTP setup (secret + `otpauth://` URI, which the client shows as a QR code drawn locally, so the secret never goes to a QR service) → enable with a code (returns 10 one-time recovery codes once) → disable with password + code |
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
| POST | `/routes` | Compute a multi-stop route + deadline feasibility (no save), plus `cost` (fuel estimate, see below) and `appliedPreferences` |
| GET | `/fuel-prices` | `?fuelType=&lat=&lng=` → `{price}`: your own price (≤ 14 days, `source:"user"`, unverified), else the Statistics Canada monthly average for St. John's (`source:"statcan"`, verified, with `period`, `asOf` release date, `sourceRef` vector, `sourceUrl`), else `{status:"unknown", reason}` |
| PUT | `/fuel-prices` | `{fuelType, centsPerLitre (50–500)}` → store the price you pay (used only for you) |
| DELETE | `/fuel-prices` | Remove your own prices |
| POST | `/cost-estimate` | `{distanceM, budgetCad?, near?}` → `{cost}` recomputed with your current price and consumption |
| GET | `/road-events` | Real road closures / roadwork from 511 NL (keyless Open511 OGC API, or the keyed API when `NL511_API_KEY` is set): `{status: live / cached / unavailable / off, provider, providerUrl, fetchedAt, events}` (`off` = disabled with `ROAD_EVENTS_PROVIDER=off`) |
| POST | `/agent/plan` | AI planner: `{message, conversationId?, selectedPlaceId?, location?, utcOffsetMin, inputMode?, activeTrip?}` → `clarify` / `proposed` / `fallback`. A proposal includes `usedSavedPlaces` (usual destinations it used), `revisesTripId` / `revisesActiveRoute` (it changes the route being driven), `cost` (fuel estimate and budget check) and, for `objective:"scenic"`, `scenic` (`available`, `via`, `sharePct` vs `fastestSharePct`, `extraMin`, `passes`, OSM attribution, or the reason there is none). `activeTrip: {tripId, remainingPlaceIds?}` while navigating a saved trip: the server loads it (404 if not yours) and the proposal carries `revisesTripId`; or `activeTrip: {route: {destination, waypoints[], arriveBy?}}` for a route driven without saving: each place is re-verified with the maps provider (otherwise kept as user-entered), the proposal carries `revisesActiveRoute: true`, and `/agent/confirm` saves it as a new trip (`revised: true, newTrip: true`). **While planning** (not driving) add `planning: true` to either form, and `route.origin` for a typed start: the request changes the plan on screen, the proposal carries `revisesPlan: true` (`revisesActiveRoute: false`), and `/agent/confirm` returns `planning: true` (a saved trip becomes a new version, an unsaved plan a new trip). A short confirm phrase ("confirm", "confirm change", "apply it") while a plan is waiting is not sent to the model: the waiting plan is returned unchanged with `confirmRequested: true`, and the client calls `/agent/confirm` |
| POST | `/agent/confirm` | Save the proposed AI plan — **requires `Idempotency-Key`**. New trip → `201 {trip, revised:false, version:1}`; change to the active trip → `200 {trip, revised:true, version:2}` (new `trip_revisions` row; `409 CONFLICT` if the trip changed meanwhile; same key replays the same answer) |
| POST | `/navigation/update` | Live progress: `{position, accuracyM, polyline, routeDurationS, remainingDwellS, offRouteStreak}` → off-route, reroute flag, ETA range, `weather` summary, `roadEvents` (511 NL feed status), and `disruptionsAhead` (simulated, user, provider-weather and 511 NL events, each with `source`, `verified`, `provider`, `area`, `delayS`). Position is not stored |
| GET | `/trips` | Trip history (`?limit=&before=`) |
| POST | `/trips` | Save a trip — **requires `Idempotency-Key`** |
| GET / DELETE | `/trips/:id` | View or delete one trip |
| GET | `/trips/:id/revisions` | All versions of a trip `{revisions:[{version, author, reason, plan, confirmed, created_at}]}` |
| DELETE | `/trips` | Delete all history |
| GET | `/preferences` | List explicit preferences |
| PUT / DELETE | `/preferences/:key` | Set or delete one preference |
| DELETE | `/preferences` | Delete all long-term memory: every preference **and** every saved place |
| GET | `/saved-places` | Usual destinations `{places:[{id, label, place:{placeId, name, address, lat, lng, source, provider}}]}` |
| PUT | `/saved-places` | `{label, placeId, name}` → save or replace the place under that label. The server looks it up again with the maps provider (maps rate tier); unknown → `422 PLACE_NOT_VERIFIED`. Max 20 |
| PATCH | `/saved-places/:id` | `{label}` → rename (`409` if the label is taken) |
| DELETE | `/saved-places/:id` · `/saved-places` | Delete one / all saved places |
| GET | `/eta/model` | The prototype ETA model: label (simulated dataset, seed 42) and fitted per-hour P10/P50/P90 table |
| GET | `/weather` | `?lat=&lng=` → **real** weather near the point: Open-Meteo conditions + Environment Canada alerts, `status` (`live` / `partial` / `unavailable` / `off`), `sources`, `hazards`, and the derived provider events (`source:"provider"`, `verified:true`). Never fails because a provider is down |
| GET | `/disruptions` | The user's simulated / user-reported events, each with `source` and `verified` (provider weather events come from `/weather` and `/navigation/update`) |
| DELETE | `/disruptions` | Clear the user's disruption events |
| DELETE | `/disruptions/:id` | Remove one of the user's own simulated / reported events (`204`; `404` if it is not theirs or already gone). 511 NL and weather events cannot be removed |
| POST | `/disruptions/simulate` | Demo: `{type, position, polyline, aheadM?}` → places a **simulated** event on the route ahead (`201`) |
| POST | `/disruptions/report` | `{type, location, note?}` → a user-reported event, stored as **unverified** (`201`) |
| POST | `/disruptions/:id/evaluate` | `{position, destination, waypoints?, polyline, routeDurationS, remainingDriveS, remainingDwellS?, utcOffsetMin}` → impact on the current route, best bypass (re-routed by the provider; it must avoid **every** active closure, not only this one), evidence and a recommendation; the user decides |
| POST | `/navigation/reroute` | `{position, destination, waypoints?, utcOffsetMin}` → `{route, avoidedClosures, blocked}`: recalculation from the current position (off route) around every active closure (yours and 511 NL); `blocked: true` if no route avoids them all |
| GET | `/voice/status` | Whether server speech-to-text is configured, and the model |
| POST | `/voice/transcribe` | `{audio (base64 16 kHz mono WAV, ≤ ~2 MB), hints?}` → `{text, model, audioStored: false}` (voice rate tier) |
| POST | `/vision/sign` | `{image (data URL: JPEG/PNG/WebP, ≤ ~4 MB), hint?, at?, utcOffsetMin}` → transcription + deterministic interpretation (vision rate tier) |

`type` for simulated/reported disruptions ∈ `road_closure, congestion, severe_weather`; provider weather events are `weather_alert` or `weather_conditions`. 511 NL events are `road_closure` (blocking when fully closed), `roadwork` or `incident`, with `source:"provider"`, `verified:true`, `provider:"511 NL (Open511)"` (or `"511 Newfoundland and Labrador"` with the keyed API). Simulated and user-reported events are stored in PostgreSQL (`disruption_events`) for up to 1 hour so they survive a restart. Voice and vision input are never written to the database; audio and images are processed in memory only.

**Fuel cost (`cost`).** Computed by the server, never by the model: `fuelCostCad = km × L/100 km ÷ 100 × ¢/L ÷ 100`. Fields: `status` (`estimated` / `unknown`), `missing` (`fuel_price`, `fuel_consumption`), `distanceKm`, `litres`, `fuelCostCad`, `budgetCad`, `withinBudget`, `formula`, `price` (with source and date), `consumption` (from the `fuel_consumption_l_per_100km` preference), `notIncluded: ["tolls","parking"]`.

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
`key` ∈ `avoid_tolls, avoid_highways, avoid_ferries, fuel_type, accessibility, default_objective, max_detour_min, fuel_consumption_l_per_100km` (usual destinations are `/saved-places`). Saved `avoid_tolls` / `avoid_highways` also apply to `POST /routes`, which returns `appliedPreferences: [{key, label, applied, note}]`.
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

### POST /disruptions/:id/evaluate
```json
{ "event": { "id": "…", "type": "road_closure", "title": "Road closure", "blocking": true, "source": "simulated", "verified": false },
  "current": { "blocked": true, "durationS": null },
  "alternative": { "route": { "…": "provider route" }, "durationS": 540, "avoids": true, "extraVsPlanMin": 3,
                   "etaRange": { "earliest": "…", "likely": "…", "latest": "…", "confidence": "medium", "drivers": [ "…" ], "deadlineRisk": null, "model": "Prototype ETA model …" } },
  "impactMin": null,
  "evidence": { "source": "simulated", "verified": false, "sourceLabel": "Simulated event (demo data)", "reportedAt": "…" },
  "recommendation": "Reroute: the current route is blocked. The bypass adds about 3 min.", "reroute": true }
```
`alternative` is `null` when no bypass avoids the event; the recommendation then says so. Nothing is rerouted until the user chooses **Reroute**.

For an area-wide **provider weather** event (real data) there is no bypass; the answer is advice:
```json
{ "event": { "type": "weather_alert", "title": "Wind warning", "area": true, "source": "provider", "verified": true, "provider": "Environment Canada" },
  "current": { "blocked": false, "durationS": 1320 }, "alternative": null, "impactMin": 2, "advisory": true, "reroute": false,
  "evidence": { "source": "provider", "verified": true, "sourceLabel": "Environment Canada (verified provider data)", "providerUrl": "https://weather.gc.ca", "reportedAt": "…", "expiresAt": "…" },
  "recommendation": "No reroute avoids an area-wide weather alert. Allow about 2 extra min (estimate) and drive to the conditions." }
```

### GET /weather
```json
{ "status": "live", "fetchedAt": "…", "point": { "lat": 47.6, "lng": -52.7 },
  "sources": [ { "name": "Open-Meteo", "source": "provider", "verified": true }, { "name": "Environment Canada", "source": "provider", "verified": true } ],
  "conditions": { "temperatureC": 3.4, "description": "overcast", "gustKmh": 30.6, "visibilityM": 25860 },
  "hazards": { "factor": 0, "reasons": [] },
  "alerts": [ { "type": "warning", "name": "wind", "area": "St. John's and vicinity", "expiresAt": "…" } ],
  "events": [ { "type": "weather_alert", "title": "Wind warning", "source": "provider", "verified": true, "delayFactor": 0.1 } ], "errors": [] }
```

### POST /voice/transcribe
```http
POST /api/voice/transcribe
{ "audio": "UklGRi…", "hints": ["Avalon Mall", "Village Shopping Centre"] }
```
```json
{ "text": "Take me to Avalon Mall", "model": "gpt-4o-mini-transcribe", "audioStored": false }
```
Errors: `503 TRANSCRIPTION_UNAVAILABLE` (no key: the browser recognizer is used instead), `400 BAD_AUDIO` (not a WAV), `502 TRANSCRIPTION_FAILED`.

### POST /vision/sign
```http
POST /api/vision/sign
{ "image": "data:image/png;base64,iVBOR…", "hint": "parking_sign", "utcOffsetMin": -210 }
```
```json
{ "reading": { "kind": "parking_sign", "readableText": "NO PARKING 8AM-6PM MON-FRI", "overallConfidence": 0.9, "uncertainties": [],
               "rules": [ { "type": "no_parking", "text": "NO PARKING 8AM-6PM MON-FRI", "days": "Mon-Fri", "startTime": "8:00", "endTime": "18:00", "limitMinutes": null, "confidence": 0.9 } ] },
  "interpretation": { "decision": "likely_not_allowed", "summary": "No parking applies at that time (\"NO PARKING 8AM-6PM MON-FRI\").",
                      "requiresConfirmation": true, "lowConfidence": false, "disclaimer": "Automatic reading of a photo can be wrong. …" },
  "at": "2026-12-19T15:00:00.000Z", "model": "…", "usage": { "input": 1200, "output": 180 }, "imageStored": false }
```
The model only transcribes; the server computes `decision` (`likely_allowed` / `likely_not_allowed` / `unclear` / `info`), and low confidence (< 0.6) always gives `unclear`. Errors: `503 VISION_UNAVAILABLE`, `502 VISION_FAILED`, `502 VISION_MALFORMED`.

### GET /eta/model
```json
{ "model": "Prototype ETA model — fitted on a simulated dataset (seed 42, 5,000 trips); not production-grade",
  "table": [ { "hour": 8, "n": 208, "p10": 0.97, "p50": 1.14, "p90": 1.31, "label": "rush hour" } ] }
```
`p10` / `p50` / `p90` are ratios of actual ÷ provider travel time for that hour of the day, from the simulated dataset (`n` trips); the numbers above are illustrative.
