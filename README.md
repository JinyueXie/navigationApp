# Hariat Navigator — Agentic, multi-stop navigation web app

Take-home assessment for Hariat Technologies (Associate AI Engineer).
**Stack:** React + Leaflet · Node.js + Express · PostgreSQL 16 · OpenAI function calling · Google Maps Platform adapter (or a clearly labelled **simulated** provider).

Type *"Take me to the mall and stop for gas"*. The agent asks **which** mall (verified options), finds a fuel stop, computes the route and deadline on the server, and proposes a plan. Nothing is saved until you press **Confirm**. Then you can navigate (real GPS or a simulated drive); going off route triggers a recalculation and the ETA refreshes.

## Summary of what is implemented

| Feature | Acceptance scenario | Where |
|---|---|---|
| Location permission, denial fallback to typed address | — (baseline) | `client/src/hooks/useGeolocation.js` |
| Verified place search; ambiguity → user chooses | **Ambiguous request** | `tools.js` `geocode_place`, `ask_clarification` |
| Multi-stop route, distance, ETA, map | — (baseline) | `routes/index.js`, `MapView.jsx` |
| **A. AI trip-planning agent**: strict schemas, tool allow-list, zod validation, bounded retries, failed-tool recovery, confirm-before-save; **changes while navigating** (the active trip + current/simulated position go to the planner; on Confirm the live route is replaced and saved as trip revision v2, idempotent, version-checked); **the same changes while planning** ("add a pharmacy after the gas station" changes the manual or AI plan on screen, keeping its start; Confirm replaces it) | **Ambiguous request**, **Mid-trip change** | `server/src/ai/`, `routes/agent.js`, `tripService.reviseTrip` |
| **B. Constraints & optimization**: must/prefer, deadline, max detour, opening hours, fuel type, accessible parking, stop-order optimization, **route goals decided by the server** (your words, else the saved *Default route goal*, else fastest): *fastest* (shortest real driving time), *fewest stops* (optional "if possible" stops left out), *lowest estimated energy/fuel* (stops by total distance; without stops, Google's alternative routes compared by km and litres), *accessible* (accessible parking first, reported for every place; gas stations by full-service pumping), *scenic*; "Why this route" starts with the goal and its source; **fuel budget** (the server computes km × L/100 km × ¢/L from a **real Statistics Canada price** stored in PostgreSQL, shown with source and date; "unknown" + fill-in fields when data is missing; the AI only passes the user's budget); **scenic route** (a real different route via an OpenStreetMap viewpoint / coast / park, scored by share of the drive near scenery, or "No scenic alternative") | **Constraint conflict** | `constraints.js`, `services/routeGoal.js`, `tools.js` `optimize_stops`, `services/fuelPrices.js`, `services/scenic.js`, `CostBox.jsx` |
| **Place resolution**: provider results standardized, de-duplicated by id, duplicate listings merged, shops grouped inside a mall, entrances/campuses kept as separate targets; server decides *continue* vs *ask the user* | **Ambiguous request** | `lib/placeResolution.js`, `PlaceSearch.jsx` |
| **J. Security**: untrusted-data tagging, no dangerous tools, output validation, least-privilege DB, **rate limits and daily quotas by cost tier** (AI, voice, vision, maps) | **Untrusted place content** | `tools.js`, `middleware/rateLimits.js`, `docs/SECURITY.md` |
| **Accounts & auth**: email + password (scrypt; typed twice when creating or resetting it), email confirmation, 15-min access + rotating refresh tokens (HttpOnly cookie) with stolen-token detection, multi-device sign-out, password reset, lockout + anti-enumeration, optional TOTP two-step set up by **QR code** (drawn in the browser) + recovery codes, admin disable/sign-out, security audit log | — (security) | `services/authService.js`, `routes/auth.js`, `routes/admin.js`, `Login.jsx`, `Security.jsx`, `Admin.jsx` |
| AI timeout / error / provider outage → manual fallback, input kept | **Provider/model outage** | `orchestrator.js`, `AgentPanel.jsx` |
| **I. Evaluation suite**: 35 cases (incl. adversarial, unseen, a mid-trip change, budget, scenic and usual destinations), scripted + real-model runs (both 35/35), metrics, CI regression; 11 Playwright browser journeys | — | `server/eval/`, `docs/EVAL_RESULTS.md` |
| Live navigation: GPS or simulated drive, off-route detection (with jitter guard), reroute, ETA refresh, arrival | — (baseline) | `navigation.js`, `NavigationPanel.jsx` |
| **D. Memory & personalization**: explicit preferences (inspect, edit, delete one / all) applied to AI and manual routes with an applied / not-applied note; **usual destinations** ("Home", "Work": verified places you save; "take me home", "my workplace", "grandma's" find them, no guessing when none is saved); only the saved places a request mentions reach the AI; session context separate; nothing inferred | **Personalization control** | `Preferences.jsx`, `services/savedPlaces.js`, `routes/agent.js` |
| **F. Disruptions**: **real** weather for St. John's from Open-Meteo (conditions) and Environment Canada (official alerts), keyless, tagged `provider` / verified; **real road closures / roadwork from 511 NL** (keyless Open511 OGC API, or the keyed API if a key is set; tagged `provider` / verified, cached in PostgreSQL), **simulated** road closures / congestion and **user-reported** events tagged unverified (all stored in PostgreSQL, so they survive a restart); events ahead detected during navigation, impact vs bypass (or extra-time advice for area-wide weather), recommendation with labelled evidence, user decides; offline → "weather unavailable", navigation keeps working | **Disruption and uncertainty** | `services/weather.js`, `adapters/weather/`, `disruptions.js`, `NavigationPanel.jsx` |
| **H. Retrieval**: curated local notes (entrances, accessible parking, EV chargers), cited answers [N001], abstains on missing or stale evidence, notes treated as untrusted | **Untrusted place content** | `retrieval.js`, `knowledge/notes.json` |
| **G. Photo of a sign**: vision model transcribes a parking sign / road notice into structured rules with confidence; server decides "allowed / not allowed / unclear" for the time; always asks to confirm; can report a closure as unverified | — | `routes/vision.js`, `signs.js`, `SignCheck.jsx` |
| **C. Voice (prototype)**: turn-based listening (mic closes at end of speech, reopens only for an answer), voice-activity detection, spoken "confirm" → "start navigation?" → "yes" starts it, OpenAI transcription with place-name hints, barge-in (talk over the assistant to interrupt), "did you say…?", choose by name or "number two", saving needs a spoken "confirm"; touch alternative always available; **driving mode** hides typing and details while navigating | **Mid-trip change** (by voice) | `useVoice.js`, `routes/voice.js`, `voiceIntent.js` |
| **E. ETA range (prototype)**: likely arrival + range + confidence + uncertainty drivers + deadline risk, from a model fitted on a reproducible simulated dataset | **Disruption and uncertainty** | `etaModel.js`, `EtaRange.jsx` |
| Trip history: **Open** a past trip (route recalculated with current traffic, then navigate it; changes revise that trip), delete one / delete all / retention setting | — (baseline) | `History.jsx`, `TripPlanner.jsx` |

All seven acceptance scenarios are demonstrated, and all ten capabilities A–J have a working implementation (C and E as labelled prototypes); see `docs/AI_DESIGN.md` §9.

## Documents
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): system and AI-orchestration diagrams, trust boundaries, key decisions
- [docs/AI_DESIGN.md](docs/AI_DESIGN.md): model, prompts, schemas, tools, parameters, latency and cost, weaknesses, designed capabilities
- [docs/SECURITY.md](docs/SECURITY.md): data collected, retention, secrets, prompt-injection controls, deletion
- [docs/EVAL_RESULTS.md](docs/EVAL_RESULTS.md): test cases with expected vs actual results, pass/fail, metrics
- [docs/DATABASE.md](docs/DATABASE.md): schema (ER diagram), privacy and least-privilege design
- [docs/API.md](docs/API.md): REST endpoints with request and response examples

## Quick start
Prerequisites: Node 22+, Docker.

```bash
# 1. Secrets (never committed)
cp .env.example .env                 # set DB_OWNER_PASSWORD and APP_DB_PASSWORD
cp server/.env.example server/.env   # same APP_DB_PASSWORD in DATABASE_URL; add OPENAI_API_KEY + OPENAI_MODEL

# 2. Database: schema, least-privilege role and demo seed are applied on first start
docker compose up -d db
#    Database created before the auth update? Apply the v2 auth tables once (safe to re-run):
#    docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/004_auth_security.sql
#    Database created before the budget/scenic update? Apply these once too (safe to re-run):
#    docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/005_budget_scenic_persistence.sql
#    docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/006_scenic_seed.sql
#    docker compose exec -T db psql -U nav_owner -d hariat_nav -v ON_ERROR_STOP=1 < db/init/007_saved_places.sql

# 3. API  -> http://localhost:4000/api/health
cd server && npm install && npm run dev

# 4. Web app (new terminal) -> http://localhost:5173
cd client && npm install && npm run dev
```
Create an account (email + password of 12+ characters). There is no mail provider, so confirmation and reset emails appear in the **simulated inbox** under *Developer tools* on the sign-in page; the same panel has a passwordless *quick demo sign-in*. For two-step verification set `AUTH_SECRET_KEY` in `server/.env` (see `.env.example`). To make an account admin: `cd server && npm run admin:grant -- you@example.com`. Docker's database is mapped to port **5433** so it doesn't clash with a locally installed PostgreSQL. Reset the database with `docker compose down -v && docker compose up -d db`.

Without an OpenAI key the app runs in manual mode, which is also the AI fallback. For **real places and traffic-aware routes** set `MAPS_PROVIDER=google` and `GOOGLE_MAPS_API_KEY` (enable Places API (New) + Routes API), then check it with `npm run maps:check`. With `MAPS_PROVIDER=mock`, every place and route is **simulated** and labelled that way in the UI.

## Tests and evaluation
```bash
cd server
npm test               # 258 tests: unit (planning, geo, navigation, place resolution, auth crypto), orchestrator scenarios, API + auth + real PostgreSQL, eval gate
npm run eval           # 35 evaluation cases, scripted model (free, deterministic) -> docs/EVAL_RESULTS.md
npm run eval:openai    # same cases with the real model (a few cents) -> adds a column to docs/EVAL_RESULTS.md
npm run ai:smoke       # one real-model run with the full trace (simulated maps)
npm run maps:check     # checks the configured maps provider (geocode, nearby, route)
npm run vision:smoke -- ../docs/demo/parking-sign.png   # reads a sign photo with your real model
npm run eta:dataset    # exports the simulated ETA dataset (seed 42) and the fitted model table
```
Browser end-to-end tests (Playwright; simulated maps + a keyless scripted model, needs the database):
```bash
cd client
npx playwright install chromium   # once
npm run test:e2e                  # 11 key journeys; starts its own API (:4100) and web app (:5174); busy ports: set E2E_API_PORT / E2E_WEB_PORT
```
Integration tests need the database and `DATABASE_URL`. GitHub Actions runs everything on every push: unit + integration tests, then the E2E job (Playwright report uploaded on failure).

**Fault injection for demos** (PowerShell: `$env:MOCK_FLAKY="nearby"; npm run dev`):
- `MOCK_FAIL=route|geocode|nearby` → provider outage
- `MOCK_FLAKY=nearby` → first call fails, the agent's bounded retry recovers

## Mocked / simulated components
- **Maps (`MAPS_PROVIDER=mock`)**: demo places in St. John's, NL with approximate coordinates, including deliberately messy records for the place-resolution demo (a duplicate mall listing, a food court inside the mall, a mall entrance, a university listed twice plus a second campus). Route time = straight line × 1.3 at 40 km/h. **No live traffic.** One café deliberately contains a prompt-injection string for the security demo.
- **Simulated drive**: moves along the route about 120 m per second; "Go off route" shifts the position about 450 m; "Slow traffic" reports 30% slower progress; "Road closure / Congestion ahead" places a **simulated** event 700 m ahead.
- **ETA range model**: fitted on a simulated dataset (seed 42, 5,000 trips), labelled as a prototype in the UI.
- **Disruption feed**: weather is **real** (Open-Meteo current conditions + Environment Canada alerts, no key; only a ~10 km rounded point is sent; cached 10 min; `WEATHER_PROVIDER=off` disables it and tests never call it). Road closures: **real** from 511 Newfoundland and Labrador (provincial Department of Transportation and Infrastructure): by default the **keyless Open511 OGC API** (`nfld_open511_events`); if `NL511_API_KEY` is set, the keyed 511 NL Events API instead (free key at https://511nl.ca/developers). One call per 2 min at most, shared by all users, stored in PostgreSQL; if the feed is down the last known events are shown as "last known". Bridge weight limits (truck restrictions) are skipped. With `ROAD_EVENTS_PROVIDER=off` (tests, E2E) the panel says "Real road closures: not connected". **Simulated** demo closures and **user reports** (unverified) remain available and labelled.
- **Fuel prices**: **real** monthly average for St. John's from Statistics Canada table 18-10-0001-01 (no key; fetched at most once a day, stored in PostgreSQL with period, release date and vector id). Not a live pump price; the user can enter their own price (labelled "entered by you", unverified). No price → cost shows "unknown". Tolls and parking are not estimated.
- **Scenic data**: **real** OpenStreetMap features (viewpoints, coastline, parks, water, historic sites; ODbL) for the St. John's area, imported once into PostgreSQL (`db/init/006_scenic_seed.sql`, rebuilt with `npm run scenic:build`); no runtime API calls.
- **Voice** needs a microphone and permission; with `OPENAI_API_KEY` it uses OpenAI transcription (`OPENAI_TRANSCRIBE_MODEL`, default `gpt-4o-mini-transcribe`), otherwise Chrome/Edge's built-in recognizer. Headphones help barge-in (no echo).
- **Local notes** (`server/knowledge/notes.json`): demo content written for this assessment, not verified on site; one note contains a planted prompt injection for testing.
- **Email**: simulated in-memory inbox (dev only). **Dev login**: passwordless, disabled in production.
- Not claimed: live traffic, predictive accuracy, safety certification or production readiness.

## Known limitations
- **Budget is fuel only**: a monthly regional average (StatCan), not today's pump price; no toll or parking costs. Outside ~150 km of St. John's the price is "unknown" unless the user enters one.
- **Scenic** covers the St. John's area only (imported OSM extract) and tries at most 3 via points; it accepts a scenic route only if it is clearly more scenic (+10 points) within the extra-time limit (default 15 min).
- **Real closures are point-based**: an event is a point (or a line's midpoint) with a radius; whether it blocks your route is decided by distance to the route, not lane-level geometry. 511 NL covers provincial highways; city streets are not always listed.
- More in [docs/AI_DESIGN.md §8](docs/AI_DESIGN.md) (model non-determinism, simulated data, ETA prototype, disruption bypass, sign reading).

## Project layout
```
db/init/              schema, least-privilege role, dev seed
server/src/ai/        orchestrator, tool registry, prompts (versioned), model adapter
server/src/services/  planning (deadlines), navigation (off-route/ETA), trips, agent logging
server/src/adapters/  maps: google.js (real) · mock.js (simulated)
server/eval/          evaluation cases, runner, CLI
server/tests/         unit, scenario, integration, eval-gate tests
client/src/           React app: AI panel, manual planner, navigation, map, history and preferences
docs/                 architecture, AI design, security, evaluation, database, API
```

## My role and AI coding tools used

**Summary:** I owned the product: scope, decisions, data sources, testing and verification. Most of the code and the first drafts of the documents were written by Claude Code while I directed and reviewed the work.

- **Designed (decisions I made):**
  - Which capabilities to build beyond A: B (constraints, budget, scenic), D (memory) and the others, and how far to take each in five days.
  - Free or low-cost data wherever possible, to keep API cost down:
    - Statistics Canada fuel prices, called at most once a day.
    - OpenStreetMap scenic data, imported once.
    - Road closures from 511 NL. I found the keyless Open511 API myself while my 511 NL API key was pending. The key was approved on December 22, 2026: the app now uses the keyed 511 NL Events API when `NL511_API_KEY` is set in `server/.env` (never committed), and the keyless feed otherwise, so a fresh clone still gets real closures without a key.
  - Privacy rules: explicit preferences only, nothing inferred, no location history, deletion everywhere. The assessment PDF stays out of the repository.
  - What the UI should look like and feel like, e.g. the map-inspired sign-in page and the driving-mode behaviour.
- **Implemented (with Claude Code):**
  - I set up the accounts and keys (OpenAI, Google Maps), the local PostgreSQL in Docker and the environment.
  - I ran the app and gave Claude Code the requirements, then reviewed its changes, asked for changes, and decided what was committed and pushed.
  - The code was written mostly by Claude Code to my instructions.
- **Verified:**
  - I tested the app by hand in the browser with real Google data and with simulated data, and found bugs that the automated tests had missed:
    - raw place ids shown in the planner's replies
    - the same place listed several times
    - speech misheard, and replies that could not be interrupted
    - the mic button behaviour
    - a stop-ordering bug
    - a change made while driving that did not update navigation
    - saved places found only by their exact name
    - "New trip" that did not clear the manual planner or end navigation, no clear end on arrival, and simulated closures that could not be removed
    - the constraint-conflict request without a destination ("visit gas, pharmacy and coffee, and arrive in 20 minutes") failing as "malformed data" with real Google routes, and voice that did not explain the conflict, missed "OK, let's confirm" / "let's go", and heard its own replies
    - no gas stop found when accessible parking was required: Google reports it for almost no gas station, and at a gas station it describes the store's parking stalls, not the pumps
    - the saved *Default route goal* was only a hint to the model ("lowest energy" gave the same route as "fastest"), and the model marked the same stop required in one run and optional in the next, so "fewest stops" could drop a stop you asked for
    - a saved plan was lost after visiting another tab (the planner was unmounted, which also ended navigation); now the planner stays mounted, and a trip can be reopened from History
    - after rerouting around one road closure, the bypass for a second closure led back through the first (real roads: the side road rejoins the main road), or no bypass was found; now every reroute avoids all active closures, adds a bypass for each closure it would still cross, and tries farther out when a bypass point snaps back onto the closed road
    - saying or typing "Confirm change" (the button's own words) reached the AI as a new request, and it replied "your trip is set to…" although nothing was changed; now any short confirm phrase applies the waiting plan exactly as the button does, and the server never sends it to the model

    Each one was fixed and given a regression test (see `docs/AI_DESIGN.md` §7).
  - I ran the test suites, the evaluation suite and the real-model evaluation (35/35, cost about $0.24 a run).
  - I compared the app against the assessment brief several times and had the gaps closed.
- **AI tools used:**
  - **Claude Code (Anthropic):** writing and changing code, tests, evaluation cases and documentation; running the tests and builds; making the git commits I approved.
  - **ChatGPT (OpenAI) and Google Gemini:** used like a search engine, to look up information, understand concepts and APIs, and compare options. Not used to write code in this repository.
  - **OpenAI API:** the models inside the app: the trip planner (gpt-5.4-mini), speech transcription and sign reading. This is part of the product, not a coding tool.
