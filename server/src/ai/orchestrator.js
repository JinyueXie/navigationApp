// Agentic trip-planning orchestrator (capability A).
//
//   user text ──► model proposes a tool call ──► server validates (allow-list + zod)
//        ▲                                            │
//        └──── tool result (sanitized) ◄── server executes (bounded retries)
//
// The loop ends when the model calls a terminal tool (ask_clarification / propose_plan),
// or a safety limit is hit (steps, errors, time). Any AI failure returns status "fallback"
// so the UI switches to the manual planner and keeps the user's text.
import crypto from 'node:crypto';
import { tools, openAiToolDefs } from './tools.js';
import { PROMPT_VERSION, systemPrompt } from './prompts.js';
import { ModelTimeoutError } from './modelAdapter.js';
import { AppError } from '../lib/errors.js';
import { redactText, redactValue } from '../lib/redact.js';
import { isoToLocalLabel } from '../lib/time.js';
import { checkFeasibility } from '../services/planning.js';
import { constraintReport, PARKING_FLAG_NOT_FOR_FUELING } from '../services/constraints.js';
import { predictRange } from '../services/etaModel.js';
import { notesForPlaces } from '../services/retrieval.js';
import { planScenic } from '../services/scenic.js';
import { GOALS, effectiveGoal, goalLine, lowestEnergyRoute, priorityFromWords, STOP_CATEGORIES } from '../services/routeGoal.js';
import { costOf, routeOpts } from './tools.js';
import { isConfirmPhrase } from './confirmPhrase.js';

export const LIMITS = {
  maxSteps: 10,         // model turns per user message (a typical plan needs 4)
  maxToolErrors: 4,     // invalid/rejected/failed tool calls per user message
  toolRetries: 2,       // extra attempts for transient provider errors
  retryBaseMs: 150,
};

// ---------------- short-lived conversation (session) context ----------------
// In memory, written through to PostgreSQL when a store is configured (the app does; unit tests do not),
// so a restart keeps a plan waiting for Confirm. Expires after 30 min. Long-term preferences are separate.
const conversations = new Map();
const TTL_MS = 30 * 60_000;
let store = null;
export function useConversationStore(s) { store = s; }

export function getConversation(id, userId) {
  const c = conversations.get(id);
  if (!c || c.userId !== userId || Date.now() - c.updatedAt > TTL_MS) return null;
  return c;
}
/** Memory first, then the database (e.g. after a server restart). */
export async function loadConversation(id, userId) {
  const c = getConversation(id, userId);
  if (c || !store) return c;
  const saved = await store.load(id, userId).catch(() => null);
  if (!saved || Date.now() - saved.updatedAt > TTL_MS) return null;
  conversations.set(saved.id, saved);
  return saved;
}
export async function saveConversation(c) {
  if (store) await store.save(c).catch(() => {}); // persistence is best effort: the request itself already worked
}
function newConversation(userId) {
  const c = { id: crypto.randomUUID(), userId, messages: [], places: new Map(), pending: null, originalRequest: null, updatedAt: Date.now() };
  conversations.set(c.id, c);
  return c;
}
setInterval(() => {
  for (const [id, c] of conversations) if (Date.now() - c.updatedAt > TTL_MS) conversations.delete(id);
}, 60_000).unref();

// ---------------- helpers ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new ModelTimeoutError(ms)), ms); })])
    .finally(() => clearTimeout(t));
}

const isTransient = (e) => e instanceof AppError && e.status === 502;

/**
 * @param {object} p
 * @param {object} p.model     model adapter (chat)
 * @param {object} p.maps      maps adapter
 * @param {object} p.user      { id }
 * @param {object} p.prefs     { key: value } explicit preferences
 * @param {string} p.message   user text
 * @param {string} [p.conversationId]
 * @param {string} [p.selectedPlaceId]  user tapped a clarification option
 * @param {{lat:number,lng:number}} [p.location]
 * @param {number} [p.utcOffsetMin]
 * @param {object} [p.activeTrip] trip being navigated, loaded by the server from the DB (trusted):
 *                               { tripId, version, title, arriveBy, destination: place, waypoints: [place] (remaining) }
 * @param {object} [p.cost]    { price, consumptionLPer100 } for the deterministic fuel-cost estimate (from the DB)
 * @param {object} [p.scenic]  indexed scenic features (OpenStreetMap import), or null
 * @param {object} [p.log]     { startRun, toolCall, finishRun } persistence hooks
 * @param {number} [p.timeoutMs]
 * @param {() => Date} [p.now]
 */
export async function runAgent(p) {
  const now = p.now ?? (() => new Date());
  const log = p.log ?? { startRun: async () => null, toolCall: async () => {}, finishRun: async () => {} };
  const started = Date.now();

  let convo = p.conversationId ? await loadConversation(p.conversationId, p.user.id) : null;
  if (!convo) convo = newConversation(p.user.id);
  convo.updatedAt = Date.now();
  if (!convo.originalRequest) convo.originalRequest = p.message;

  const base = { conversationId: convo.id, activePreferences: p.prefs };
  // "Confirm (change)" while a plan is waiting: never sent to the model (it could claim a change that was not made).
  // The waiting plan is returned as is, marked so the client applies it through the Confirm endpoint.
  if (convo.pending && !p.selectedPlaceId && isConfirmPhrase(p.message)) {
    await saveConversation(convo);
    return { ...base, ...proposedResult(convo.pending), confirmRequested: true, citations: [], retrieval: null, trace: [], usage: { input: 0, output: 0 }, latencyMs: Date.now() - started };
  }
  if (!p.model) { await saveConversation(convo); return { ...base, status: 'fallback', reason: 'AI_DISABLED', message: 'The AI planner is not available. Please plan your trip manually below.' }; }

  // Origin comes from the device, never from the model.
  if (p.location) convo.places.set('current_location', { placeId: 'current_location', name: 'Current location', lat: p.location.lat, lng: p.location.lng, source: 'user', types: [] });
  // Mid-trip change: the trip being driven, from the database (its stops keep their stored provenance).
  convo.activeTrip = p.activeTrip ?? null;
  if (p.activeTrip) [p.activeTrip.destination, ...p.activeTrip.waypoints, ...(p.activeTrip.origin ? [p.activeTrip.origin] : [])].forEach((pl) => convo.places.set(pl.placeId, pl));
  // Usual destinations this message mentions: already verified, so the model can use their placeId directly.
  (p.savedPlaces ?? []).forEach((s) => convo.places.set(s.place.placeId, { ...s.place, types: [], savedLabel: s.label }));

  const ctx = {
    maps: p.maps, prefs: p.prefs, places: convo.places, utcOffsetMin: p.utcOffsetMin ?? 0, now,
    cost: p.cost ?? null, scenic: p.scenic ?? null,
    savedPlaces: p.savedPlaces ?? [], // only the usual destinations this message mentions (relevant-only memory)
    allSavedPlaces: p.allSavedPlaces ?? p.savedPlaces ?? [], // server-side lookup for geocode_place; never put in the prompt
    citations: [], lookups: 0, // retrieval (capability H): passages used in this turn, for citations in the UI
  };

  // Build the user turn. A tapped option is sent as a verified placeId, not free text.
  let userText = p.message;
  if (p.selectedPlaceId) {
    const chosen = convo.places.get(p.selectedPlaceId);
    if (!chosen) throw new AppError(400, 'BAD_REQUEST', 'Selected option is not part of this conversation');
    userText = `I choose ${chosen.name} (placeId ${chosen.placeId}).${p.message ? ' ' + p.message : ''}`;
  }
  convo.messages.push({ role: 'user', content: userText });

  const system = { role: 'system', content: systemPrompt({ prefs: p.prefs, savedPlaces: (p.savedPlaces ?? []).map((s) => ({ label: s.label, placeId: s.place.placeId, name: s.place.name })), hasLocation: convo.places.has('current_location'), localTimeLabel: isoToLocalLabel(now().toISOString(), ctx.utcOffsetMin), voice: p.inputMode === 'voice', activeTrip: convo.activeTrip, utcOffsetMin: ctx.utcOffsetMin }) };
  const runId = await log.startRun({ model: p.model.model, promptVersion: PROMPT_VERSION, request: redactText(userText) }).catch(() => null);
  convo.lastRunId = runId;

  const usage = { input: 0, output: 0 };
  let toolErrors = 0;
  const trace = []; // returned to the client for transparency (no coordinates)

  const finish = async (result) => {
    const latencyMs = Date.now() - started;
    await log.finishRun(runId, { status: result.status, steps: trace.length, usage, latencyMs, errorCode: result.reason ?? null }).catch(() => {});
    convo.updatedAt = Date.now();
    await saveConversation(convo);
    let citations = [...new Map(ctx.citations.map((c) => [c.noteId, c])).values()];
    // In a text answer, show only the notes the answer actually cites (if it cites any).
    const cited = result.answer ? [...result.answer.matchAll(/\[(N\d{3})\]/g)].map((m) => m[1]) : [];
    if (cited.length) citations = citations.filter((c) => cited.includes(c.noteId));
    return { ...base, ...result, citations, retrieval: ctx.lookups ? { lookups: ctx.lookups, abstained: ctx.citations.length === 0 } : null, trace, usage, latencyMs };
  };

  for (let step = 1; step <= LIMITS.maxSteps; step++) {
    let res;
    try {
      res = await withTimeout(p.model.chat({ messages: [system, ...convo.messages], tools: openAiToolDefs }), p.timeoutMs ?? 10_000);
    } catch (e) {
      const timeout = e instanceof ModelTimeoutError || e?.code === 'MODEL_TIMEOUT';
      return finish({
        status: 'fallback', reason: timeout ? 'MODEL_TIMEOUT' : 'MODEL_UNAVAILABLE',
        message: timeout ? 'The AI took too long to respond. Your request is kept — you can plan it manually below.' : 'The AI service is unavailable. Your request is kept — you can plan it manually below.',
      });
    }
    usage.input += res.usage.input; usage.output += res.usage.output;
    convo.messages.push(res.message);

    // Plain text with no tool call: an answer (after a notes lookup) or a question to the user.
    if (!res.toolCalls.length) {
      const { text, mentioned } = humanizeText(res.message.content ?? 'Could you clarify your request?', convo.places);
      if (ctx.lookups) return finish({ status: 'answer', answer: text });
      // A plain-text "which one?" that names places becomes a real choice (buttons + voice), not raw text.
      const options = dedupeOptions(mentioned).map(optionView);
      return finish({ status: 'clarify', question: options.length > 1 ? text.split('\n')[0].replace(/[:\s]+$/, '') : text, options: options.length > 1 ? options : [] });
    }

    let terminal = null;
    for (const call of res.toolCalls) {
      const t0 = Date.now();
      const outcome = await executeCall(call, ctx, convo);
      trace.push({ step, tool: call.name, args: redactValue(outcome.args ?? null), status: outcome.status, attempts: outcome.attempts, ms: Date.now() - t0, error: outcome.error });
      await log.toolCall(runId, { step, tool: call.name, args: redactValue(outcome.args ?? call.rawArgs), status: outcome.status, attempt: outcome.attempts, latencyMs: Date.now() - t0, error: outcome.error }).catch(() => {});

      convo.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(outcome.status === 'ok' ? outcome.modelView : { error: outcome.error }) });
      if (outcome.status !== 'ok') toolErrors++;
      if (outcome.status === 'ok' && outcome.terminal) terminal = outcome;
    }

    if (terminal) return finish(terminal.result);
    if (toolErrors >= LIMITS.maxToolErrors) {
      return finish({ status: 'fallback', reason: 'TOO_MANY_TOOL_ERRORS', message: 'I could not complete the plan reliably. Please plan this trip manually below.' });
    }
  }
  return finish({ status: 'fallback', reason: 'STEP_LIMIT', message: 'The plan took too many steps. Please plan this trip manually below.' });
}

// ---------- user-facing text guard ----------
// The model must refer to places by name. If it leaks internal placeIds into text the user sees or hears,
// replace them with names; if a plain-text reply lists places, turn it into a proper choice with buttons.
const GOOGLE_ID = /\bChIJ[\w-]{10,}\b/g;
export function humanizeText(text, places) {
  if (!text) return { text, mentioned: [] };
  const mentioned = [];
  let out = text;
  for (const [id, p] of places) {
    if (id === 'current_location' || !out.includes(id)) continue;
    mentioned.push(p);
    out = out.split(id).join(p.address ? `${p.name} (${p.address})` : p.name);
  }
  out = out.replace(GOOGLE_ID, 'a place').replace(/\(placeId[^)]*\)/gi, '');
  return { text: out.replace(/[ \t]{2,}/g, ' ').trim(), mentioned };
}
const optionView = (p) => ({ placeId: p.placeId, name: p.name, address: p.address ?? null, dataSource: p.source });
function dedupeOptions(list) {
  const out = [];
  for (const o of list) if (!out.some((k) => k.placeId === o.placeId || (k.lat != null && Math.abs(k.lat - o.lat) < 0.0005 && Math.abs(k.lng - o.lng) < 0.0007))) out.push(o);
  return out;
}

/** Validate and execute one tool call. Never throws. */
async function executeCall(call, ctx, convo) {
  const tool = Object.hasOwn(tools, call.name) ? tools[call.name] : null;
  if (!tool) return { status: 'rejected', attempts: 0, error: `Tool "${call.name}" is not allowed. Available tools: ${Object.keys(tools).join(', ')}` };

  let raw;
  try { raw = JSON.parse(call.rawArgs || '{}'); } catch { return { status: 'invalid_args', attempts: 0, error: 'Arguments were not valid JSON' }; }
  const parsed = tool.schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ');
    return { status: 'invalid_args', attempts: 0, args: raw, error: `Invalid arguments — ${msg}` };
  }
  const args = parsed.data;
  // Route goal decided by the server, not the model: the user's words, else their saved default (capability B).
  const userTexts = convo.messages.filter((m) => m.role === 'user' && typeof m.content === 'string').map((m) => m.content);
  if (typeof args.objective === 'string') {
    ctx.goal = effectiveGoal({ requested: args.objective, texts: userTexts, prefs: ctx.prefs });
    args.objective = ctx.goal.objective;
  }
  // Required vs optional stop: from the user's words when they mention the stop ("coffee if possible").
  if (Array.isArray(args.stops)) {
    for (const st of args.stops) {
      const place = ctx.places.get(st.placeId);
      const category = st.category ?? place?.category ?? STOP_CATEGORIES.find((c) => place?.types?.includes(c));
      const said = category ? priorityFromWords(category, userTexts) : null;
      if (said && 'priority' in st) st.priority = said;
    }
  }

  // Material change gate: saving is only ever done by the user's Confirm button.
  if (tool.requiresConfirmation) {
    if (!convo.pending) return { status: 'error', attempts: 0, args, error: 'Nothing to save yet. Call propose_plan first.' };
    return { status: 'ok', attempts: 0, args, terminal: true, result: proposedResult(convo.pending), modelView: { awaitingUserConfirmation: true } };
  }

  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      const out = await tool.run(args, ctx);
      if (call.name === 'ask_clarification') {
        const opts = dedupeOptions(out.options.map((o) => ({ ...o, ...(ctx.places.get(o.placeId) ?? {}) }))).map(optionView);
        return { status: 'ok', attempts, args, terminal: true, modelView: { asked: true }, result: { status: 'clarify', question: humanizeText(out.question, ctx.places).text, options: opts } };
      }
      if (call.name === 'propose_plan') {
        const plan = await finalizePlan(out, ctx, convo);
        convo.pending = plan;
        return { status: 'ok', attempts, args, terminal: true, modelView: { proposed: true }, result: proposedResult(plan) };
      }
      return { status: 'ok', attempts, args, modelView: out };
    } catch (e) {
      if (isTransient(e) && attempts <= LIMITS.toolRetries) { await sleep(LIMITS.retryBaseMs * attempts); continue; }
      return { status: 'error', attempts, args, error: e.message ?? 'Tool failed' };
    }
  }
}

/** Deterministic post-processing of a proposed plan: constraint report + alternatives (capability B, light). */
async function finalizePlan(out, ctx, convo) {
  const { computed } = out;
  let { stops } = out;
  let { route, feasibility, dest, wps } = computed;

  // Scenic objective: look for a REAL different route past viewpoints / coast / parks (deterministic, OSM data).
  let scenic = null;
  if (out.objective === 'scenic') {
    const maxExtraMin = out.maxDetourMin ?? ctx.prefs.max_detour_min ?? 15;
    scenic = await planScenic({ index: ctx.scenic, maps: ctx.maps, origin: computed.origin, dest, waypoints: wps, fastestRoute: route, maxExtraMin, ...routeOpts(ctx.prefs) })
      .catch((e) => ({ available: false, reason: `Scenic search failed (${e.message}). Showing the fastest route.`, tried: 0 }));
    if (scenic.available) {
      const viaAt = scenic.waypoints.indexOf(scenic.via);
      stops = [...stops.slice(0, viaAt), { placeId: scenic.via.placeId, dwellMin: 0, priority: 'prefer' }, ...stops.slice(viaAt)];
      wps = scenic.waypoints; route = scenic.route;
      feasibility = checkFeasibility({ driveS: route.durationS, dwellMinutes: wps.map((w) => w.dwellMin ?? 0), arriveBy: computed.arriveBy, now: ctx.now() });
      ctx.places.set(scenic.via.placeId, scenic.via);
    }
  }
  // Lowest estimated energy/fuel, trip without stops: compare the provider's alternative routes by distance.
  let energy = null;
  if (out.objective === 'lowest_energy' && !wps.length) {
    energy = await lowestEnergyRoute({ maps: ctx.maps, origin: computed.origin, dest, fastest: route, routeOpts: routeOpts(ctx.prefs),
      consumption: ctx.prefs.fuel_consumption_l_per_100km ?? null,
      arriveByOk: (r) => checkFeasibility({ driveS: r.durationS, dwellMinutes: [], arriveBy: computed.arriveBy, now: ctx.now() }).feasible !== false });
    if (energy.via) {
      stops = [{ placeId: energy.via.placeId, dwellMin: 0, priority: 'prefer' }];
      wps = [energy.via]; route = energy.route;
      feasibility = checkFeasibility({ driveS: route.durationS, dwellMinutes: [0], arriveBy: computed.arriveBy, now: ctx.now() });
      ctx.places.set(energy.via.placeId, energy.via);
    }
  }
  const plan = {
    summary: out.summary,
    summaryText: humanizeText(out.summary, ctx.places).text,
    objective: out.objective,
    arriveBy: computed.arriveBy ?? null,
    origin: computed.origin,
    destination: dest,
    waypoints: wps.map((w, i) => ({ ...w, priority: stops[i].priority })),
    route, feasibility,
    alternatives: [],
    originalRequest: convo.originalRequest,
    // Set when this plan changes the trip being navigated: Confirm saves it as a new revision of that trip.
    activeTrip: convo.activeTrip ? { tripId: convo.activeTrip.tripId, version: convo.activeTrip.version, planning: Boolean(convo.activeTrip.planning) } : null,
    budgetCad: out.budgetCad ?? null,
  };

  // Constraint report + "why this route" (capability B). Reuse the optimizer's reasoning when the plan matches it.
  const opt = ctx.lastOptimization;
  const matches = opt && opt.destinationPlaceId === dest.placeId && JSON.stringify(opt.placeIds) === JSON.stringify(wps.map((w) => w.placeId));
  let directRoute = matches ? opt.directRoute : null;
  if (!directRoute && wps.length) {
    try {
      const r = await ctx.maps.computeRoute({ origin: computed.origin, destination: dest, waypoints: [], ...routeOpts(ctx.prefs) });
      if (Number.isFinite(r?.durationS)) directRoute = r;
    } catch { /* direct route is only for the explanation */ }
  }
  const maxDetourMin = out.maxDetourMin ?? (matches ? opt.maxDetourMin : null);
  plan.constraints = constraintReport({
    waypoints: plan.waypoints, route, directRoute, feasibility, arriveBy: computed.arriveBy, maxDetourMin,
    departMs: ctx.now().getTime(), utcOffsetMin: ctx.utcOffsetMin,
    requests: matches ? opt.requests : [], dropped: matches ? opt.dropped : [],
  });
  plan.etaRange = predictRange({
    remainingDriveS: route.durationS, dwellS: feasibility.dwellS, staticDurationS: route.staticDurationS, routeDurationS: route.durationS,
    trafficAware: route.trafficAware, now: ctx.now(), utcOffsetMin: ctx.utcOffsetMin, arriveBy: computed.arriveBy,
  });
  // Local tips for the places in the plan, attached by the server (retrieval; untrusted text, shown with source and date).
  plan.localNotes = notesForPlaces([dest.name, ...plan.waypoints.map((w) => w.name)], ctx.now());
  plan.explanation = matches ? [...opt.explanation] : [];
  if (energy) plan.explanation.unshift(energy.note);
  if (out.objective === 'lowest_energy' && wps.some((w) => w.category !== 'route_via')) plan.explanation.unshift('Lowest estimated fuel: stops and their order were compared by total driving distance (fuel use grows with distance), not by time.');
  if (out.objective === 'fewest_stops' && !(matches && opt.dropped.length)) plan.explanation.unshift('Fewest stops: every stop in this plan was required, so none could be left out.');
  plan.goal = { objective: out.objective, source: ctx.goal?.source ?? 'request', label: GOALS[out.objective]?.label ?? out.objective };

  // Scenic result, in plain words (with the evidence: share of the route near scenic features, extra time).
  if (scenic) {
    plan.scenic = scenic.available
      ? { available: true, via: scenic.via.name, viaKind: scenic.via.scenicKind, extraMin: scenic.chosen.extraMin, sharePct: Math.round(scenic.chosen.share * 100), fastestSharePct: Math.round(scenic.fastest.share * 100), scenicKm: scenic.chosen.scenicKm, passes: scenic.chosen.passes, tried: scenic.tried, attribution: scenic.attribution }
      : { available: false, reason: scenic.reason, fastestSharePct: scenic.fastest ? Math.round(scenic.fastest.share * 100) : null, tried: scenic.tried, attribution: scenic.attribution ?? null };
    plan.explanation.unshift(scenic.available
      ? `Scenic route via ${scenic.via.name}: ${plan.scenic.sharePct}% of the drive is near the coast, parks or viewpoints (fastest route: ${plan.scenic.fastestSharePct}%), for about ${scenic.chosen.extraMin} min more.`
      : scenic.reason);
    plan.constraints.push({ constraint: 'Scenic route', priority: 'prefer', status: scenic.available ? 'met' : 'violated', detail: scenic.available ? `${plan.scenic.sharePct}% scenic vs ${plan.scenic.fastestSharePct}% on the fastest route (+${scenic.chosen.extraMin} min)` : 'No real scenic alternative; fastest route kept' });
  }

  // Fuel cost and budget: computed here from the route distance, the stored fuel price (with source and date)
  // and the user's own consumption. Unknown inputs stay unknown.
  // Long-term memory used for this plan, said explicitly (capability D).
  plan.usedSavedPlaces = [dest, ...plan.waypoints].filter((x) => x.savedLabel).map((x) => ({ label: x.savedLabel, name: x.name }));
  plan.usedSavedPlaces.forEach((u) => plan.explanation.unshift(`"${u.label}" is one of your saved places: ${u.name}.`));
  for (const [key, name] of [['avoid_tolls', 'Avoid tolls'], ['avoid_highways', 'Avoid highways']]) {
    if (ctx.prefs[key] !== true) continue;
    const real = route.source === 'provider';
    plan.constraints.push({ constraint: `${name} (your saved preference)`, priority: 'prefer', status: real ? 'met' : 'unknown',
      detail: real ? `Requested from ${route.provider ?? 'the routing provider'}` : 'Simulated maps cannot avoid road types; not applied' });
  }

  plan.cost = costOf(ctx, route, plan.budgetCad);
  if (plan.budgetCad != null) {
    const c = plan.cost;
    plan.constraints.push({ constraint: `Fuel budget $${plan.budgetCad}`, priority: 'must',
      status: c.withinBudget == null ? 'unknown' : c.withinBudget ? 'met' : 'violated',
      detail: c.status === 'estimated' ? `Estimated fuel $${c.fuelCostCad.toFixed(2)} (${c.formula})` : c.note });
    if (c.withinBudget === false) {
      for (const [i, w] of wps.entries()) {
        if (w.category === 'scenic_via' || w.category === 'route_via') continue;
        const rest = wps.filter((_, j) => j !== i);
        try {
          const r = await ctx.maps.computeRoute({ origin: computed.origin, destination: dest, waypoints: rest, ...routeOpts(ctx.prefs) });
          const rc = costOf(ctx, r, plan.budgetCad);
          plan.alternatives.push({ kind: 'skip_stop', skipPlaceId: w.placeId, priority: stops[i]?.priority ?? 'must', label: `Skip ${w.name}: fuel about $${rc.fuelCostCad.toFixed(2)} (${rc.withinBudget ? 'within' : 'still over'} budget)`, feasible: rc.withinBudget });
        } catch { /* alternative not available */ }
      }
    }
  }
  // Accessible goal: say what is known about the destination itself (provider flag; "not reported" is not "no").
  if (out.objective === 'accessible' && !PARKING_FLAG_NOT_FOR_FUELING.has(dest.category)) {
    const a = dest.accessibility?.wheelchairAccessibleParking;
    plan.constraints.push({ constraint: `${dest.name} accessible parking`, priority: 'prefer', status: a == null ? 'unknown' : a ? 'met' : 'violated', detail: a == null ? 'Not reported by the provider: check on arrival' : a ? 'Reported by the provider' : 'Not available according to the provider' });
  }
  // Accessible goal: accessible parking for every stop too (when the stop request did not already ask for it).
  if (out.objective === 'accessible') {
    for (const w of plan.waypoints) {
      if (w.category === 'scenic_via' || w.category === 'route_via' || plan.constraints.some((c) => c.constraint.startsWith(`${w.name} accessible parking`) || c.constraint.startsWith(`${w.name}: refuel`))) continue;
      if (PARKING_FLAG_NOT_FOR_FUELING.has(w.category)) {
        plan.constraints.push({ constraint: `${w.name}: refuel without leaving the car`, priority: 'prefer', status: 'unknown', detail: 'Ask at the pump: the provider\'s accessible-parking flag covers the store\'s stalls, not the fuel lanes [N009]' });
        continue;
      }
      const a = w.accessibility?.wheelchairAccessibleParking;
      plan.constraints.push({ constraint: `${w.name} accessible parking`, priority: 'prefer', status: a == null ? 'unknown' : a ? 'met' : 'violated', detail: a == null ? 'Not reported by the provider: check on arrival' : a ? 'Reported by the provider' : 'Not available according to the provider' });
    }
  }
  if (!matches && directRoute && wps.length) plan.explanation.push(`The stops add ${Math.max(0, Math.round((route.durationS - directRoute.durationS) / 60))} min of driving compared with going straight to ${dest.name}.`);
  if (matches && opt.rejected.length) plan.rejected = opt.rejected.slice(0, 6);

  if (feasibility.feasible === false) {
    const lateMin = Math.ceil(-feasibility.slackS / 60);
    plan.alternatives.push({ kind: 'later_deadline', label: `Keep all stops and arrive about ${lateMin} min later (${isoToLocalLabel(feasibility.eta, ctx.utcOffsetMin)})` });
    // Try dropping optional stops first, then any stop, recomputing with the provider each time.
    const order = [...wps.keys()].sort((a, b) => (stops[a].priority === 'prefer' ? -1 : 1) - (stops[b].priority === 'prefer' ? -1 : 1));
    for (const i of order.slice(0, 3)) {
      const rest = wps.filter((_, j) => j !== i);
      try {
        const r = await ctx.maps.computeRoute({ origin: computed.origin, destination: dest, waypoints: rest, ...routeOpts(ctx.prefs) });
        if (!Number.isFinite(r?.durationS)) continue;
        const f = checkFeasibility({ driveS: r.durationS, dwellMinutes: rest.map((w) => w.dwellMin), arriveBy: computed.arriveBy, now: ctx.now() });
        plan.alternatives.push({
          kind: 'skip_stop', skipPlaceId: wps[i].placeId, priority: stops[i].priority,
          label: `Skip ${wps[i].name}: ${f.feasible ? 'arrives on time' : 'still late'} (ETA ${isoToLocalLabel(f.eta, ctx.utcOffsetMin)})`,
          feasible: f.feasible,
        });
      } catch { /* alternative not available; skip */ }
    }
  }
  plan.explanation.unshift(goalLine(ctx.goal ?? { objective: out.objective, source: 'request' }));
  return plan;
}

/** Client-facing view of a plan (coordinates included for the map; provenance labelled). */
function proposedResult(plan) {
  const place = (p) => ({ placeId: p.placeId, label: p.name, address: p.address ?? null, lat: p.lat, lng: p.lng, source: p.source, category: p.category ?? null, dwellMin: p.dwellMin ?? null, priority: p.priority ?? null });
  return {
    status: 'proposed',
    summary: plan.summaryText ?? plan.summary,
    plan: {
      objective: plan.objective,
      arriveBy: plan.arriveBy,
      origin: place(plan.origin),
      destination: place(plan.destination),
      waypoints: plan.waypoints.map(place),
    },
    route: plan.route,
    feasibility: plan.feasibility,
    alternatives: plan.alternatives,
    etaRange: plan.etaRange ?? null,
    localNotes: plan.localNotes ?? [],
    constraints: plan.constraints ?? [],
    explanation: plan.explanation ?? [],
    rejected: plan.rejected ?? [],
    requiresConfirmation: true,
    revisesTripId: plan.activeTrip?.tripId ?? null,
    revisesActiveRoute: Boolean(plan.activeTrip) && !plan.activeTrip.planning, // changes the route being driven (saved trip or not)
    revisesPlan: Boolean(plan.activeTrip?.planning), // changes the plan on screen (before driving)
    cost: plan.cost ?? null,
    scenic: plan.scenic ?? null,
    goal: plan.goal ?? null,
    usedSavedPlaces: plan.usedSavedPlaces ?? [],
  };
}

export const _test = { conversations };
