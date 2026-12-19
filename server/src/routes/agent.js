// AI planner endpoints.
//   POST /api/agent/plan     user text (or a tapped option) -> clarify | proposed | fallback
//   POST /api/agent/confirm  user presses Confirm -> trip is saved (the ONLY way the agent's plan is saved)
import { createSavedPlaces, mentionedIn } from '../services/savedPlaces.js';
import { Router } from 'express';
import { limit } from '../middleware/rateLimits.js';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { maps } from '../adapters/maps/index.js';
import { model as defaultModel } from '../ai/modelAdapter.js';
import { runAgent, loadConversation, saveConversation } from '../ai/orchestrator.js';
import { dbLogger } from '../services/agentLog.js';
import { createTrip, reviseTrip, getTrip } from '../services/tripService.js';
import { fuelPrices, estimateTripCost } from '../services/fuelPrices.js';
import { createScenicData } from '../services/scenic.js';
import { validate } from '../middleware/validate.js';
import { idempotent } from '../middleware/idempotency.js';
import { LatLng } from '../lib/schemas.js';
import { notFound, badRequest } from '../lib/errors.js';

// Preferences the planner may use. Only these are sent to the model (relevance + minimization).
const PLANNER_PREF_KEYS = ['avoid_tolls', 'avoid_highways', 'fuel_type', 'accessibility', 'default_objective', 'max_detour_min', 'fuel_consumption_l_per_100km'];

async function loadPrefs(userId) {
  const { rows } = await query('SELECT key, value FROM preferences WHERE user_id=$1 AND key = ANY($2)', [userId, PLANNER_PREF_KEYS]);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** The trip being navigated, from the DB (ownership enforced), as planner places with their stored provenance. */
async function loadActiveTrip(user, { tripId, remainingPlaceIds }) {
  const t = await getTrip(user, tripId);
  const place = (s) => ({
    placeId: s.provider_place_id ?? `trip-stop-${s.seq}`, name: s.label, address: s.address, lat: s.lat, lng: s.lng,
    source: s.source, provider: s.provider, types: s.category ? [s.category] : [], category: s.category, dwellMin: Math.round(s.dwell_s / 60),
  });
  const dest = t.stops.find((s) => s.kind === 'destination');
  let wps = t.stops.filter((s) => s.kind === 'waypoint').map(place);
  if (remainingPlaceIds) wps = wps.filter((w) => remainingPlaceIds.includes(w.placeId));
  return { tripId: t.id, version: t.version, title: t.title, arriveBy: t.arrive_by ? new Date(t.arrive_by).toISOString() : null, destination: place(dest), waypoints: wps };
}

const defaultScenic = createScenicData();

/** Inputs for the deterministic fuel-cost estimate: the stored price (with source/date) and the user's own consumption. */
export async function costInputs(fuel, userId, prefs, near) {
  const price = await fuel.priceFor({ userId, fuelType: prefs.fuel_type ?? 'regular', near }).catch((e) => ({ status: 'unknown', reason: e.message }));
  return { price, consumptionLPer100: Number(prefs.fuel_consumption_l_per_100km) > 0 ? Number(prefs.fuel_consumption_l_per_100km) : null };
}

const savedPlacesStore = createSavedPlaces();

export function agentRouter({ model = defaultModel, fuel = fuelPrices(), scenicData = defaultScenic } = {}) {
  const r = Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  // AI calls cost money: tighter per-user limit.
  const aiLimiter = limit('ai'); // per-user per-minute + daily quota (see middleware/rateLimits.js)

  r.post('/plan', aiLimiter, validate({ body: z.object({
    message: z.string().trim().max(1000).default(''),
    conversationId: z.string().uuid().optional(),
    selectedPlaceId: z.string().max(300).optional(),
    location: LatLng.optional(),
    utcOffsetMin: z.number().int().min(-840).max(840).default(0),
    inputMode: z.enum(['text', 'voice']).default('text'),
    // Set while navigating a saved trip: the server loads that trip (it never trusts client coordinates for it).
    activeTrip: z.object({ tripId: z.string().uuid(), remainingPlaceIds: z.array(z.string().max(300)).max(8).optional() }).optional(),
  }).refine((b) => b.message.length >= 2 || b.selectedPlaceId, { message: 'Type a request (at least 2 characters)' }) }),
  wrap(async (req, res) => {
    const prefs = await loadPrefs(req.user.id);
    // Usual destinations: only the ones this message mentions are passed on (relevant-only memory).
    const savedPlaces = mentionedIn(req.body.message, await savedPlacesStore.list(req.user.id));
    const result = await runAgent({
      model, maps,
      user: req.user,
      prefs,
      savedPlaces,
      cost: await costInputs(fuel, req.user.id, prefs, req.body.location ?? null),
      scenic: await scenicData().catch(() => null),
      message: req.body.message,
      conversationId: req.body.conversationId,
      selectedPlaceId: req.body.selectedPlaceId,
      location: req.body.location,
      utcOffsetMin: req.body.utcOffsetMin,
      inputMode: req.body.inputMode,
      activeTrip: req.body.activeTrip ? await loadActiveTrip(req.user, req.body.activeTrip) : undefined,
      timeoutMs: config.AI_TIMEOUT_MS,
      log: dbLogger({ userId: req.user.id, traceId: req.id }),
    });
    res.json(result);
  }));

  r.post('/confirm', idempotent(), validate({ body: z.object({ conversationId: z.string().uuid() }) }), wrap(async (req, res) => {
    const convo = await loadConversation(req.body.conversationId, req.user.id);
    if (!convo) throw notFound('This plan has expired. Please ask again.');
    if (!convo.pending) throw badRequest('There is no proposed plan to confirm.');
    const p = convo.pending;
    const ref = (x, extra = {}) => ({ placeId: x.placeId === 'current_location' ? undefined : x.placeId, label: x.name, address: x.address ?? null, lat: x.lat, lng: x.lng, ...extra });
    const body = {
      origin: ref(p.origin),
      destination: ref(p.destination),
      waypoints: p.waypoints.map((w) => ref(w, { category: w.category ?? undefined, dwellMin: w.dwellMin })),
      arriveBy: p.arriveBy ?? undefined,
      objective: p.objective,
      originalRequest: p.originalRequest?.slice(0, 1000),
      title: `To ${p.destination.name}`,
      avoidTolls: (await loadPrefs(req.user.id)).avoid_tolls === true,
      utcOffsetMin: 0,
    };
    // A change made while navigating becomes a new revision of that trip; otherwise a new trip is saved.
    const trip = p.activeTrip
      ? await reviseTrip(req.user, p.activeTrip.tripId, p.activeTrip.version, body, { author: 'agent', reason: `Changed during navigation: ${String(p.originalRequest ?? '').slice(0, 200)}` })
      : await createTrip(req.user, body, { author: 'agent', reason: 'AI plan confirmed by user' });
    if (convo.lastRunId) await query('UPDATE agent_runs SET trip_id=$1 WHERE id=$2 AND user_id=$3', [trip.id, convo.lastRunId, req.user.id]).catch(() => {});
    convo.pending = null;
    if (p.activeTrip && convo.activeTrip?.tripId === trip.id) convo.activeTrip.version = trip.version;
    await saveConversation(convo);
    res.status(p.activeTrip ? 200 : 201).json({ trip, revised: Boolean(p.activeTrip), version: trip.version });
  }));

  return r;
}
