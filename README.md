# Hariat Navigator — Agentic Real-Time Navigation Platform

Take-home assessment for Hariat Technologies (Associate AI Engineer).
Stack: **React + Leaflet** · **Node.js + Express** · **PostgreSQL 16** · **OpenAI API** · **Google Maps Platform** (or a clearly labelled simulated provider).

> Status: Day 2 — AI trip-planning agent (capability A) added on top of the Day 1 foundation.

## Quick start

Prerequisites: Node 20+, Docker.

```bash
# 1. Secrets (never committed)
cp .env.example .env                 # set DB_OWNER_PASSWORD and APP_DB_PASSWORD
cp server/.env.example server/.env   # put the same APP_DB_PASSWORD in DATABASE_URL

# 2. Database (schema + least-privilege role + demo seed are applied automatically on first start)
docker compose up -d db

# 3. API
cd server && npm install && npm run dev      # http://localhost:4000/api/health

# 4. Web app (new terminal)
cd client && npm install && npm run dev      # http://localhost:5173
```

Sign in with any email (dev login).
If you already have PostgreSQL installed locally on port 5432, this project maps Docker's database to port 5433 to avoid a conflict. To reset the database: `docker compose down -v && docker compose up -d db`.

### Using real Google Maps data
In `server/.env` set `MAPS_PROVIDER=google` and `GOOGLE_MAPS_API_KEY=…`, with **Places API (New)** and **Routes API** enabled on the key. Restrict the key by API. With `MAPS_PROVIDER=mock` every place and route is **simulated** and labelled that way in the UI.

### Enabling the AI (Day 2)
Set `OPENAI_API_KEY` and `OPENAI_MODEL` (any current model that supports function calling) in `server/.env`. Without them the app runs in manual mode, which is also the AI fallback.

## Tests
```bash
cd server && npm test     # unit (planning/geo) + integration (API + real PostgreSQL)
```
Integration tests need the database running and `DATABASE_URL` set. GitHub Actions runs everything on every push (`.github/workflows/ci.yml`).

Fault injection for demos (PowerShell: `$env:MOCK_FAIL="route"; npm run dev`):
- `MOCK_FAIL=route|geocode|nearby` → provider outage
- `MOCK_FLAKY=nearby` → first call fails, the agent's bounded retry recovers

Real-model check: `npm run ai:smoke` (or `npm run ai:smoke -- "your request"`) runs the planner once against OpenAI with simulated maps.

## Project layout
```
db/init/            schema.sql, least-privilege role, dev seed
server/src/
  adapters/maps/    google.js (real) · mock.js (simulated) · index.js (interface + category allow-list)
  ai/               modelAdapter.js (OpenAI + scripted) · prompts.js (versioned)
  middleware/       auth · validate (zod) · idempotency · errors
  services/         planning.js (deterministic feasibility) · tripService.js
  routes/           REST endpoints
server/tests/       unit + integration tests
client/src/         React app (planner, map, history, geolocation hook)
docs/               ARCHITECTURE.md · DATABASE.md · API.md
```

## Implemented features (updated daily)
| Feature | Acceptance scenario | Status |
|---|---|---|
| Location permission + denial fallback to typed address | — (baseline) | ✅ |
| Verified place search; ambiguous results must be chosen by the user | Ambiguous request | ✅ manual flow (AI on Day 2) |
| Multi-stop route, distance, ETA, deadline feasibility | Constraint conflict | ✅ deterministic check |
| Provider outage → clear error, stops preserved | Provider/model outage | ✅ routing (AI on Day 2) |
| Trip history: view, delete one, delete all, retention setting | — (baseline) | ✅ |
| Preferences API: set, inspect, delete | Personalization control | ✅ API; active preferences shown in AI panel |
| **AI trip-planning agent** (OpenAI function calling, strict schemas, tool allow-list, zod validation, bounded retries, confirm-before-save) | Ambiguous request, Mid-trip change | ✅ |
| Deterministic deadline check + alternatives (skip optional stop / later arrival) | Constraint conflict | ✅ |
| Place descriptions handled as untrusted data | Untrusted place content | ✅ |
| AI timeout / error → manual fallback, text preserved | Provider/model outage | ✅ |

## Mocked / simulated components
- `MAPS_PROVIDER=mock`: places around St. John's, NL with approximate coordinates; route time = straight line × 1.3 at 40 km/h; **no live traffic**.
- Dev login is passwordless and disabled in production.
 
## AI coding tools used
- **Claude**: Used for initial boilerplate scaffolding (Express/TypeScript handlers, test templates), edge-case brainstorming, and documentation drafting.
- **Human ownership & verification**: Designed the system boundaries, PostgreSQL schema, and deterministic validation/fallback logic; reviewed all diffs; verified CI/tests pass; audited for secrets (no `.env` committed) and prompt-injection/tool-execution guardrails.

