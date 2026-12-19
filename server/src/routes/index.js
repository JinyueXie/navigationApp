import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { maps } from '../adapters/maps/index.js';
import { model } from '../ai/modelAdapter.js';
import { requireAuth } from '../middleware/auth.js';
import { limit } from '../middleware/rateLimits.js';
import { verifyPassword } from '../lib/authCrypto.js';
import { publicUser } from '../services/authService.js';
import { logSecurityEvent } from '../services/securityEvents.js';
import { authRouter } from './auth.js';
import { adminRouter } from './admin.js';
import { validate } from '../middleware/validate.js';
import { idempotent } from '../middleware/idempotency.js';
import { AppError } from '../lib/errors.js';
import { GeocodeBody, NearbyBody, RouteBody, CreateTripBody, IdParam, PrefParam, PrefBody, LatLng } from '../lib/schemas.js';
import * as trips from '../services/tripService.js';
import { agentRouter, costInputs } from './agent.js';
import { fuelPrices, estimateTripCost } from '../services/fuelPrices.js';
import { createSavedPlaces } from '../services/savedPlaces.js';
import { liveRouter } from './live.js';
import { visionRouter } from './vision.js';
import { voiceRouter } from './voice.js';

export const api = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- health ----------
api.get('/health', wrap(async (_req, res) => {
  let db = 'ok';
  try { await query('SELECT 1'); } catch { db = 'down'; }
  res.status(db === 'ok' ? 200 : 503).json({
    status: db === 'ok' ? 'ok' : 'degraded',
    db,
    maps: { provider: maps.name, simulated: maps.name === 'mock' },
    ai: { enabled: Boolean(model), model: model?.model ?? null, timeoutMs: config.AI_TIMEOUT_MS },
  });
}));

// ---------- auth (public part handles its own rate limits; private part calls requireAuth) ----------
api.use('/auth', authRouter());

api.use(requireAuth); // ----- everything below requires a valid session -----
api.use(limit('standard')); // cheap endpoints: 120/min/user; costly groups add their own tier below
api.use('/admin', adminRouter());

api.get('/me', (req, res) => res.json({ user: publicUser(req.user) }));

api.patch('/me', validate({ body: z.object({
  saveHistory: z.boolean().optional(),
  historyRetentionDays: z.number().int().min(1).max(365).optional(),
}) }), wrap(async (req, res) => {
  const { rows: [u] } = await query(
    `UPDATE users SET save_history = COALESCE($2, save_history),
                      history_retention_days = COALESCE($3, history_retention_days)
      WHERE id = $1 RETURNING id, email, save_history, history_retention_days`,
    [req.user.id, req.body.saveHistory ?? null, req.body.historyRetentionDays ?? null],
  );
  res.json({ user: u });
}));

// Right to erasure: deletes the user and (by cascade) all sessions, trips, stops, preferences.
// Re-authentication: accounts with a password must confirm it, so a stolen access token alone cannot erase the account.
api.delete('/me', validate({ body: z.object({ password: z.string().max(128).optional() }).default({}) }), wrap(async (req, res) => {
  const { rows: [u] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (u?.password_hash && !(await verifyPassword(req.body.password ?? '', u.password_hash))) {
    throw new AppError(401, 'REAUTH_REQUIRED', 'Enter your password to delete your account.');
  }
  await logSecurityEvent({ type: 'account_deleted', userId: req.user.id, req });
  await query('DELETE FROM users WHERE id = $1', [req.user.id]);
  res.status(204).end();
}));

// ---------- AI planner ----------
api.use('/agent', agentRouter());
api.use('/vision', visionRouter());
api.use('/voice', voiceRouter());

// ---------- places & routing ----------
const mapsLimiter = limit('maps'); // paid provider calls: 60/min and 2000/day per user

api.post('/places/geocode', mapsLimiter, validate({ body: GeocodeBody }), wrap(async (req, res) => {
  const r = await maps.resolve(req.body.text, req.body.near);
  res.json({
    candidates: r.candidates,
    ambiguous: r.status === 'multiple',   // UI must ask the user to choose; never auto-pick
    resolution: { status: r.status, selectedPlaceId: r.selectedPlaceId, reason: r.reason, stats: r.stats },
    provider: maps.name,
  });
}));

api.post('/places/nearby', mapsLimiter, validate({ body: NearbyBody }), wrap(async (req, res) => {
  res.json({ places: await maps.searchNearby(req.body), provider: maps.name });
}));

api.post('/routes', mapsLimiter, validate({ body: RouteBody }), wrap(async (req, res) => {
  const { rows } = await query(`SELECT key, value FROM preferences WHERE user_id=$1 AND key IN ('fuel_type','fuel_consumption_l_per_100km','avoid_tolls','avoid_highways')`, [req.user.id]);
  const prefs = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  // Saved routing preferences apply to manual routes too, and the response says which ones were applied.
  const avoidTolls = req.body.avoidTolls || prefs.avoid_tolls === true, avoidHighways = prefs.avoid_highways === true;
  const plan = await trips.planRoute({ ...req.body, avoidTolls, avoidHighways });
  plan.appliedPreferences = [
    ...(avoidTolls ? [{ key: 'avoid_tolls', label: 'Avoid tolls' }] : []),
    ...(avoidHighways ? [{ key: 'avoid_highways', label: 'Avoid highways' }] : []),
  ].map((p) => ({ ...p, applied: plan.route.source === 'provider', note: plan.route.source === 'provider' ? `requested from ${plan.route.provider}` : 'simulated maps cannot avoid road types' }));
  // Deterministic fuel-cost estimate for the manual planner too (price with source and date, or unknown).
  const inputs = await costInputs(fuelPrices(), req.user.id, prefs, req.body.origin);
  res.json({ ...plan, cost: estimateTripCost({ distanceM: plan.route.distanceM, price: inputs.price, consumptionLPer100: inputs.consumptionLPer100 }) });
}));

// ---------- fuel prices (real, cached in PostgreSQL; or entered by the user) ----------
const FuelType = z.enum(['regular', 'midgrade', 'premium', 'diesel', 'e85', 'lpg']);
api.get('/fuel-prices', validate({ query: z.object({ fuelType: FuelType.default('regular'), lat: z.coerce.number().min(-90).max(90).optional(), lng: z.coerce.number().min(-180).max(180).optional() }) }), wrap(async (req, res) => {
  const q = req.validQuery ?? req.query;
  res.json({ price: await fuelPrices().priceFor({ userId: req.user.id, fuelType: q.fuelType, near: q.lat != null && q.lng != null ? { lat: q.lat, lng: q.lng } : null }) });
}));
// The user enters the price they pay (used only for them, labelled "entered by you", unverified).
api.put('/fuel-prices', validate({ body: z.object({ fuelType: FuelType, centsPerLitre: z.number().min(50).max(500) }) }), wrap(async (req, res) => {
  await fuelPrices().setUserPrice({ userId: req.user.id, ...req.body });
  res.json({ price: await fuelPrices().priceFor({ userId: req.user.id, fuelType: req.body.fuelType }) });
}));
api.delete('/fuel-prices', wrap(async (req, res) => { await fuelPrices().clearUserPrices(req.user.id); res.status(204).end(); }));
// Recompute the fuel-cost estimate for a route already shown (after the user enters a price or consumption).
api.post('/cost-estimate', validate({ body: z.object({ distanceM: z.number().min(0).max(5_000_000), budgetCad: z.number().min(0).max(10_000).nullable().default(null), near: LatLng.optional() }) }), wrap(async (req, res) => {
  const { rows } = await query(`SELECT key, value FROM preferences WHERE user_id=$1 AND key IN ('fuel_type','fuel_consumption_l_per_100km')`, [req.user.id]);
  const inputs = await costInputs(fuelPrices(), req.user.id, Object.fromEntries(rows.map((r) => [r.key, r.value])), req.body.near ?? null);
  res.json({ cost: estimateTripCost({ distanceM: req.body.distanceM, price: inputs.price, consumptionLPer100: inputs.consumptionLPer100, budgetCad: req.body.budgetCad }) });
}));

// ---------- live navigation, ETA range, disruptions (positions are NOT stored) ----------
api.use(liveRouter());

// ---------- trips / history ----------
api.get('/trips', validate({ query: z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.string().datetime({ offset: true }).optional(),
}) }), wrap(async (req, res) => {
  res.json({ trips: await trips.listTrips(req.user, req.validQuery) });
}));

api.post('/trips', idempotent(), validate({ body: CreateTripBody }), wrap(async (req, res) => {
  res.status(201).json({ trip: await trips.createTrip(req.user, req.body) });
}));

api.get('/trips/:id', validate({ params: IdParam }), wrap(async (req, res) => {
  res.json({ trip: await trips.getTrip(req.user, req.params.id) });
}));

api.get('/trips/:id/revisions', validate({ params: IdParam }), wrap(async (req, res) => {
  res.json({ revisions: await trips.listRevisions(req.user, req.params.id) });
}));

api.delete('/trips/:id', validate({ params: IdParam }), wrap(async (req, res) => {
  await trips.deleteTrip(req.user, req.params.id);
  res.status(204).end();
}));

api.delete('/trips', wrap(async (req, res) => {
  res.json({ deleted: await trips.deleteAllTrips(req.user) });
}));

// ---------- preferences (explicit only; inspect / edit / delete) ----------
api.get('/preferences', wrap(async (req, res) => {
  const { rows } = await query('SELECT key, value, source, updated_at FROM preferences WHERE user_id=$1 ORDER BY key', [req.user.id]);
  res.json({ preferences: rows });
}));

api.put('/preferences/:key', validate({ params: PrefParam, body: PrefBody }), wrap(async (req, res) => {
  if (req.params.key === 'fuel_consumption_l_per_100km' && !(typeof req.body.value === 'number' && req.body.value >= 2 && req.body.value <= 40)) {
    throw new AppError(400, 'BAD_REQUEST', 'Fuel consumption must be a number of litres per 100 km between 2 and 40.');
  }
  const { rows: [p] } = await query(
    `INSERT INTO preferences (user_id, key, value) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value
     RETURNING key, value, source, updated_at`,
    [req.user.id, req.params.key, JSON.stringify(req.body.value)],
  );
  res.json({ preference: p });
}));

// Delete all long-term memory: preferences and usual destinations (session context is separate and expires on its own).
api.delete('/preferences', wrap(async (req, res) => {
  await query('DELETE FROM preferences WHERE user_id=$1', [req.user.id]);
  await savedPlaces.removeAll(req.user.id);
  res.status(204).end();
}));

// ---------- usual destinations (saved places, capability D) ----------
const savedPlaces = createSavedPlaces();
const SavedLabel = z.string().trim().min(1).max(40);
api.get('/saved-places', wrap(async (req, res) => { res.json({ places: await savedPlaces.list(req.user.id) }); }));
// Save a place the user picked from search results; the server re-verifies it with the maps provider.
api.put('/saved-places', mapsLimiter, validate({ body: z.object({ label: SavedLabel, placeId: z.string().min(1).max(300), name: z.string().trim().min(2).max(200) }) }), wrap(async (req, res) => {
  res.json({ place: await savedPlaces.save(req.user.id, req.body, maps) });
}));
api.patch('/saved-places/:id', validate({ params: IdParam, body: z.object({ label: SavedLabel }) }), wrap(async (req, res) => {
  res.json({ place: await savedPlaces.rename(req.user.id, req.params.id, req.body.label) });
}));
api.delete('/saved-places/:id', validate({ params: IdParam }), wrap(async (req, res) => {
  if (!(await savedPlaces.remove(req.user.id, req.params.id))) throw new AppError(404, 'NOT_FOUND', 'Saved place not found.');
  res.status(204).end();
}));
api.delete('/saved-places', wrap(async (req, res) => { await savedPlaces.removeAll(req.user.id); res.status(204).end(); }));

api.delete('/preferences/:key', validate({ params: PrefParam }), wrap(async (req, res) => {
  await query('DELETE FROM preferences WHERE user_id=$1 AND key=$2', [req.user.id, req.params.key]);
  res.status(204).end();
}));
