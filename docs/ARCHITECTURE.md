# Architecture (Day 1 baseline — AI orchestration is added on Day 2)

```mermaid
flowchart LR
  subgraph Client["Browser (React + Leaflet) — UNTRUSTED"]
    UI[Trip planner / History UI]
    GEO[Geolocation hook<br/>permission + fallback]
  end

  subgraph Server["Express API (Node.js) — TRUSTED"]
    MW[Middleware<br/>helmet · CORS · rate limit<br/>auth · zod validation · idempotency]
    SVC[Trip service<br/>deterministic planning<br/>feasibility / ETA]
    ORCH[AI orchestrator<br/>tool registry + allow-list<br/><i>Day 2</i>]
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
  ORCH --> MA --> OAI
  ORCH -- validated tool calls only --> SVC
  SVC --> MAPS --> GMP
  SVC -- parameterized SQL --> DB
```

## Trust boundaries
1. **Browser → API:** everything from the client is untrusted. Every body/query/param is validated with zod; the server recomputes routes and decides data provenance itself.
2. **API → providers:** Maps and model responses are untrusted *data*. Maps results are normalized by the adapter; free-text fields (place descriptions) will be wrapped as `<untrusted_data>` before reaching the model.
3. **Model → tools (Day 2):** the model can only *propose* calls to allow-listed tools; arguments are validated with the same zod schemas as the REST API; no tool runs SQL, fetches arbitrary URLs or sends data out.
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
