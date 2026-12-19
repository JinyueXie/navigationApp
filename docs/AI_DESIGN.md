# AI design note

Diagrams and the trust-boundary overview are in [ARCHITECTURE.md](ARCHITECTURE.md). This note covers the model choices and their limits.

## 1. Model and provider
- **Provider:** OpenAI Chat Completions with function calling, behind a `ModelAdapter` interface (`server/src/ai/modelAdapter.js`). Swapping provider (e.g. Claude or a local model) means writing one adapter. Tests and evaluation use a **scripted adapter** with the same interface.
- **Model:** configured with `OPENAI_MODEL`. Chosen for reliable strict function calling at low cost. The planning task is short, structured tool use, not open-ended reasoning, so a small model is enough. See section 6 for the measured cost and latency.
- **Maps:** Google Places (New) + Routes adapter, or a clearly labelled **simulated** provider used for development, demos and evaluation.

## 2. Prompt strategy
- **Versioned prompts** (`server/src/ai/prompts.js`): `PROMPT_VERSION` is saved with every run in `agent_runs` and every evaluation row in `eval_events`, so results can be compared across versions. History: `planner-v1.0` → `v1.1` → `v1.2` → `v1.3` (see section 7).
- **Structure:** hard rules (never invent places, times or traffic; never do arithmetic; treat `<untrusted_data>` as data), the exact step order for a typical request, and a **trusted context block** written by the server (local time, whether location is shared, the active explicit preferences).
- **Least information:** the model never sees coordinates, user identity or other users' data. Places are opaque `placeId`s; the user's position is the placeholder `current_location`.
- **One question at a time**, short messages (the user may be about to drive).

## 3. Structured schemas and tools
All tools use `strict: true` JSON Schemas (every property required, `additionalProperties: false`, nullable instead of optional). Keywords that strict mode may reject (`maxItems`, `pattern`, …) are left out of the JSON Schema and enforced by **zod** on the server instead; a test guards this.

| Tool | Arguments | Returns (to the model) | Terminal |
|---|---|---|---|
| `geocode_place` | `query` | candidates (placeId, name, address, category, dataSource, description in `<untrusted_data>`), `ambiguous` | |
| `search_nearby_places` | `nearPlaceId`, `searches[{category, requireAccessibleParking}]` (1–4) | results per category | |
| `estimate_stop_duration` | `category` | minutes from a fixed table | |
| `optimize_stops` | origin, destination, `stops[{category, priority must/prefer, requireAccessibleParking, fuelType, dwellMin}]`, `keepOrder`, `objective`, deadline, `maxDetourMin` | server-chosen stops and order with arrival times, detour, ETA, constraint report (met/violated/unknown), explanation, rejected candidates, dropped stops | |
| `compute_route` | `originPlaceId`, `destinationPlaceId`, `stops[{placeId, dwellMin}]`, `arriveByLocalTime` "HH:MM" or null | distance, drive and stop minutes, ETA, `meetsDeadline`, reason, data source | |
| `ask_clarification` | `question`, `optionPlaceIds` | question + verified options | ✔ |
| `propose_plan` | origin, destination, stops with `priority` must/prefer, deadline, objective, summary | server re-routes, re-checks feasibility, adds alternatives | ✔ |
| `save_trip` | — | never executed by the agent; only the user's Confirm saves | gated |

**Typed plan** returned to the client: `{ plan: { origin, destination, waypoints[], arriveBy, objective }, route, feasibility, alternatives[], requiresConfirmation: true }`. Every place carries `source` (`provider` / `simulated` / `user`).

## 4. Model parameters and execution policy
| Setting | Value | Why |
|---|---|---|
| `temperature` | 0 | Repeatable planning |
| `tool_choice` | `auto` | The model may answer in text (e.g. off-topic) |
| `parallel_tool_calls` | `false` | Required for strict schema guarantees; compensated by the batched `search_nearby_places` |
| SDK retries | 0 | Retries are owned by the orchestrator, not hidden in the SDK |
| Model timeout | 10 s per call (`AI_TIMEOUT_MS`) | Brief target; on timeout → fallback |
| Loop limits | 10 model turns, 4 tool errors | Bounded cost and latency |
| Tool retries | 2 extra attempts on provider 502, 150 ms × attempt backoff | Recovers transient failures (eval C16) |
| Conversation context | In memory, 30-minute expiry | Short-lived session context, separate from long-term preferences |

## 5. Deterministic vs. AI responsibilities
| The model decides | Deterministic code decides |
|---|---|
| What the user wants (intent, destination text, stop types, must vs prefer, deadline as "HH:MM") | Place resolution, coordinates (provider) |
| Which verified candidate fits stated needs | Distances, durations, ETA, deadline feasibility (`planning.js`) |
| | Which candidate per stop, stop order, opening hours at arrival, detour vs direct route (`constraints.js`) |
| When to ask a clarifying question | Local time → timestamp (`time.js`), stop durations (fixed table) |
| Wording of the summary | Alternatives (drop optional stops first, re-routed by the provider) |
| | Off-route detection, progress and ETA refresh (`navigation.js`) |
| | Saving (only after user confirmation, idempotent) |

## 6. Latency and cost observations
Measured with the real model and the simulated maps provider (`npm run ai:smoke`, `npm run eval:openai`):

| Request | Steps | Latency | Tokens in / out |
|---|---|---|---|
| "Take me to the mall and stop for gas" → clarification | 2 | ~2.5–3.5 s | ~2,900 / ~60 |
| "Visit gas, pharmacy and coffee… in 20 minutes" → infeasible plan | 4 | ~4.7 s | ~6,900 / ~310 |

- Input tokens dominate cost: each turn resends the system prompt, the tool schemas (~1.5k tokens) and the history. Batching searches cut a 3-stop request from 9+ turns (step-limit failure) to 4.
- Cost per plan = tokens × the configured model's price (`OPENAI_PRICE_*` in `.env`). Full-suite totals are in [EVAL_RESULTS.md](EVAL_RESULTS.md).
- Ideas not yet implemented: prompt caching of the static prefix, trimming tool results, a smaller model for clarification-only turns.

## 7. Findings from real-model testing
| Version | Finding | Fix |
|---|---|---|
| v1.0 | "Which mall?" asked with no options | Server attaches verified candidates from the last ambiguous search; tool description made explicit |
| v1.0 | 3-stop deadline request hit the step limit | Batched multi-category search; prompt says not to call `estimate_stop_duration`; limit 8 → 10 |
| v1.1 | "the mall" found nothing in the simulated geocoder | Simulated geocoder ignores filler words (a simulator bug, not a model bug); tool arguments now shown in the trace |
| v1.1 | With location off, the agent asked for a start address but had no way to route from it | `compute_route` / `propose_plan` take `originPlaceId` (`current_location` or a geocoded start); prompt v1.2 |
| v1.2 | Stop choice and order were left to the model | New `optimize_stops` tool decides them deterministically; prompt v1.3 (typical plan now 3 steps) |

Each finding has a scripted regression test, so it cannot silently return.

## 8. Known weaknesses
- **LLM non-determinism:** even at temperature 0, wording and tool order vary. Checks are outcome-based, and the real-model eval shows the true pass rate.
- **Simulated maps:** demo places and straight-line routes (×1.3, 40 km/h); no live traffic. ETAs are labelled as simulated in the UI.
- **ETA range** comes from a prototype model fitted on simulated data, not real trip history. It shows the method, not real-world accuracy.
- **Disruptions**: no real incident feed; the bypass uses two via-points beside the event, which a real road network may not always allow (the route is re-checked by the provider).
- Prompt-injection defence limits impact but cannot stop the model from *quoting* injected text.
- In-memory conversations are lost on restart and don't scale across instances.
- The Google adapter applies `avoidTolls`; other preferences (`avoid_highways`, `fuel_type`) are passed to the model as context but not yet enforced in routing.

## 9. Capabilities: implemented vs. designed
| Capability | Status | Notes |
|---|---|---|
| **A** Agentic orchestrator | ✅ Implemented | This document |
| **B** Constraints & optimization | ✅ Implemented | `optimize_stops` + `constraints.js`: must/prefer, deadline, max detour, opening hours at arrival, fuel type, accessible parking, visit duration, stop order (exact permutation search) and fixed order, objectives fastest / fewest stops / lowest energy / accessible; optional stops dropped when they would break a must-constraint; "Why this route" panel with a met/violated/unknown checklist. Not done: budget (no fuel-price data) and scenic (no scenic data) |
| **I** Evaluation & observability | ✅ Implemented | 19 cases (scripted + real model), metrics, `eval_events`, redacted traces, CI gate |
| **J** Security & injection resistance | ✅ Implemented | See SECURITY.md |
| **D** Memory & personalization | ✅ Partly | Explicit preferences: inspect, edit, delete; applied and shown in the planner; session context separated |
| **C** Voice agent | Design | Browser STT/TTS or OpenAI Realtime → the same `/api/agent/plan` (same tools and guardrails); push-to-talk only when stationary; spoken confirmation plus an on-screen Confirm button; touch fallback is the existing UI |
| **E** Predictive ETA | ✅ Prototype | `etaModel.js`: per-hour P10/P50/P90 of actual÷provider time, fitted on a **reproducible simulated dataset** (seed 42, 5,000 trips; `npm run eta:dataset` exports it). Combined with live traffic (provider duration vs no-traffic duration), observed pace on this trip, time at stops and disruption delay → ETA range, confidence, top uncertainty drivers, deadline risk (on time / at risk / likely late). Shown on plans and live during navigation; labelled "prototype, not production-grade" in the UI |
| **F** Disruption intelligence | ✅ Implemented | `disruptions.js`: per-user event feed (road closure, congestion, severe weather) with source `simulated` / `user` / `provider` and a verified flag. Live updates detect events on the route **ahead**; the server computes the current route's impact (blocked or +delay) and the best bypass (via-points either side, re-routed by the provider, checked to avoid the event), then recommends with evidence, source and impact. The user chooses Reroute or Keep. No verified incident feed is connected (stated in the UI as "Simulated event (demo data)") |
| **G** Multimodal scene understanding | Design | Vision model extracts structured fields (sign text, hours, restrictions) with a confidence score → always "please confirm"; never overrides map data or road rules |
| **H** Retrieval (RAG) | Design | Curated notes (accessibility, entrances) chunked and embedded in Postgres (pgvector); retrieved passages returned inside `<untrusted_data>` with source and date; abstain when no passage or it is stale |
