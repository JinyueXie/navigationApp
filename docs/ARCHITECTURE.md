# Architecture

```mermaid
flowchart LR
  subgraph Client["Browser (React + Leaflet) — UNTRUSTED"]
    UI[Trip planner / History UI]
    GEO[Geolocation hook<br/>permission + fallback]
  end

  subgraph Server["Express API (Node.js) — TRUSTED"]
    MW[Middleware<br/>helmet · CORS · rate limit<br/>auth · zod validation · idempotency]
    SVC[Trip service<br/>deterministic planning<br/>feasibility / ETA]
    ORCH[AI orchestrator<br/>tool registry + allow-list]
    NAV[Navigation service<br/>off-route · ETA refresh]
    MA[Model adapter<br/>OpenAI · scripted mock]
    MAPS[Maps adapter<br/>Google · simulated mock]
  end

  DB[(PostgreSQL<br/>role: nav_app<br/>least privilege)]
  OAI[[OpenAI API]]
  GMP[[Google Maps Platform<br/>Places · Routes]]

  UI -- REST /api + Bearer token --> MW
  GEO -. coordinates (memory only) .-> UI
  MW --> SVC
  MW --> ORCH
  MW --> NAV
  ORCH --> MA --> OAI
  ORCH -- validated tool calls only --> SVC
  SVC --> MAPS --> GMP
  SVC -- parameterized SQL --> DB
```

## Trust boundaries
1. **Browser → API:** everything from the client is untrusted. Every body/query/param is validated with zod; the server recomputes routes and decides data provenance itself.
2. **API → providers:** Maps and model responses are untrusted *data*. Maps results are normalized by the adapter; free-text fields (place descriptions, retrieved local notes) are stripped of `<`/`>`, truncated and wrapped in `<untrusted_data>` before reaching the model (`untrusted()` in `server/src/ai/tools.js`).
3. **Model → tools:** the model can only *propose* calls to allow-listed tools; arguments are validated with the same zod schemas as the REST API; no tool runs SQL, fetches arbitrary URLs or sends data out.
4. **API → database:** least-privilege role, parameterized queries only, 5 s statement timeout.

## Key decisions
| Decision | Why |
|---|---|
| Provider adapters (maps + model) | Swap Google ↔ simulated, OpenAI ↔ scripted, without touching business logic; enables offline, reproducible tests |
| Simulated maps provider as a first-class mode | Reproducible tests/eval and a demo that works without API keys; always labelled "Simulated" in the UI |
| Deterministic feasibility/ETA code | The brief forbids LLM arithmetic; unit-tested |
| Server-side provenance (`provider`/`simulated`/`user`) | AI or client cannot pass invented coordinates off as verified |
| Idempotency keys on trip creation | Double-taps and retries never duplicate trips |
| No GPS trail in DB | Data minimization; off-route detection runs on live, in-memory positions |
| OSM tiles for display | Free and keyless for development. **If you submit with `MAPS_PROVIDER=google`, check Google's terms on showing Places/Routes content on non-Google maps; switching `MapView` to the Google Maps JS API is a single-component change.** |

---

# AI orchestration

```mermaid
sequenceDiagram
  participant U as User (browser)
  participant API as /api/agent/plan
  participant O as Orchestrator
  participant M as Model (OpenAI)
  participant T as Tool registry
  participant P as Maps adapter

  U->>API: "Take me to the mall and stop for gas" + location
  API->>O: runAgent(prefs, location, text)
  loop max 10 steps, max 4 tool errors, 10 s per model call
    O->>M: system prompt + history + strict tool schemas
    M-->>O: tool call (name + JSON args)
    O->>T: allow-list check → JSON parse → zod validation
    T->>P: geocode / nearby / route (≤ 2 retries on 502)
    P-->>T: provider data
    T-->>O: sanitized result (no coordinates, descriptions in <untrusted_data>)
    O->>M: tool result
  end
  M-->>O: ask_clarification or propose_plan (terminal)
  O->>O: re-route + deterministic feasibility + alternatives
  O-->>U: clarify (verified options) | proposed (needs Confirm) | fallback
  U->>API: POST /api/agent/confirm (Idempotency-Key)
  API->>API: createTrip (author = agent) → DB
```

## Tools
| Tool | What it does | Guardrail |
|---|---|---|
| `geocode_place` | Name/address → verified candidates | Results stored server-side by `placeId`; model never sees coordinates |
| `search_nearby_places` | Up to 4 stop categories near a known place in one call | Category allow-list; per-stop `requireAccessibleParking` filter; "no match" is reported, never invented |
| `optimize_stops` | Picks places and order for all requested stops | Deterministic (`constraints.js`): hard filters, opening hours at arrival, detour, deadline; exact numbers from the provider |
| `estimate_stop_duration` | Minutes per stop category | Fixed table, no AI guessing |
| `compute_route` | Route + ETA + deadline check | All arithmetic in `planning.js`; model passes "HH:MM", server converts with the user's UTC offset |
| `ask_clarification` | One question + options | Options must be verified `placeId`s; if the model forgets them after an ambiguous search, the server attaches the candidates |
| `propose_plan` | Final plan | Server re-routes, re-validates, adds alternatives if infeasible; **does not save** |
| `save_trip` | — | Gated: the orchestrator never executes it; saving only happens via the user's Confirm |

## Reliability controls
- **Schema-constrained output:** OpenAI function calling with `strict: true`; every argument is validated again with zod.
- **Bounded:** 10 model turns, 4 tool errors, 2 retries for transient provider errors, 10 s model timeout.
- **Hallucination defence:** unknown `placeId` → error back to the model; coordinates and times only from providers and deterministic code.
- **Fallback:** model disabled, timeout, error, step limit or repeated tool errors → `status: "fallback"`; the UI keeps the typed text and the manual planner is right below.
- **Untrusted content:** provider text is stripped of `<`/`>`, truncated, and wrapped in `<untrusted_data>`; the system prompt says to treat it as data. No tool can send data out, fetch URLs or run SQL.
- **Context separation:** conversation context is in memory with a 30-minute expiry; only explicit, allow-listed preferences come from the database.
- **Observability:** each run is stored in `agent_runs` (model, prompt version, steps, tokens, cost, latency, status) and each call in `tool_calls` (redacted args, status, attempts). The UI shows the trace under "Show how this was planned".

## Findings from testing with the real model (prompt v1.0 → v1.1)
| Finding | Cause | Fix | Regression test |
|---|---|---|---|
| "Which mall?" was asked with no options to tap | Model left `optionPlaceIds` empty | Server attaches the last ambiguous candidates; tool description says options are required | `model asks "which mall?" but forgets the options` |
| 3-stop deadline request hit the step limit (8 steps, no plan) | One search per stop type, plus unneeded `estimate_stop_duration` calls; strict mode needs `parallel_tool_calls: false` | `search_nearby_places` takes up to 4 categories in one call; prompt says to batch and skip duration estimates; step limit raised to 10 | `all stop types are searched in ONE call` |
