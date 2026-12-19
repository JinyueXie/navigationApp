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
import { GeocodeBody, NearbyBody, RouteBody, CreateTripBody, IdParam, PrefParam, PrefBody } from '../lib/schemas.js';
import * as trips from '../services/tripService.js';
import { agentRouter } from './agent.js';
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
  res.json(await trips.planRoute(req.body));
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
  const { rows: [p] } = await query(
    `INSERT INTO preferences (user_id, key, value) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value
     RETURNING key, value, source, updated_at`,
    [req.user.id, req.params.key, JSON.stringify(req.body.value)],
  );
  res.json({ preference: p });
}));

api.delete('/preferences/:key', validate({ params: PrefParam }), wrap(async (req, res) => {
  await query('DELETE FROM preferences WHERE user_id=$1 AND key=$2', [req.user.id, req.params.key]);
  res.status(204).end();
}));
