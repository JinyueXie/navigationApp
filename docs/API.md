# REST API

Base URL: `http://localhost:4000/api` · JSON only · body limit 50 KB

## Authentication (assumption)
Day-1 uses a **passwordless development login** that issues an opaque bearer token (32 random bytes; only the SHA-256 hash is stored). It is disabled when `NODE_ENV=production`. In production this would be swapped for an OIDC provider (e.g. Auth0/Cognito); the rest of the API only depends on `req.user`. All routes except `/health` and `/auth/dev-login` require `Authorization: Bearer <token>`. Every query filters by `user_id`, so users can only see or delete their own data.

## Errors
```json
{ "error": { "code": "BAD_REQUEST", "message": "Invalid body", "details": { "fieldErrors": { "text": ["String must contain at least 2 character(s)"] } } }, "traceId": "…" }
```
Codes: `BAD_REQUEST` 400 · `UNAUTHORIZED` 401 · `NOT_FOUND` 404 · `CONFLICT` 409 · `UPSTREAM_ERROR` 502 (maps provider failed) · `INTERNAL` 500. Rate limited: 300 req/min/IP overall, 60 maps calls/min/user, 10 logins/min/IP → 429.

## Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/health` | DB status, maps provider (and whether simulated), AI enabled |
| POST | `/auth/dev-login` | `{email}` → `{user, token, expiresAt}` |
| POST | `/auth/logout` | Revoke current session |
| GET / PATCH / DELETE | `/me` | View, update privacy settings, or delete account and all data |
| POST | `/places/geocode` | Resolve text to verified place candidates |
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
  "candidates": [
    { "provider": "mock", "placeId": "mock-avalon-mall", "name": "Avalon Mall", "address": "48 Kenmount Rd, St. John's, NL", "lat": 47.5617, "lng": -52.751, "source": "simulated" },
    { "provider": "mock", "placeId": "mock-village-mall", "name": "Village Shopping Centre", "...": "…" } ] }
```
`ambiguous: true` ⇒ the client must ask the user to choose. Zero candidates ⇒ "no verified match". Nothing is ever guessed.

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
