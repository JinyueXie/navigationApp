import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { maps } from '../adapters/maps/index.js';
import { model } from '../ai/modelAdapter.js';
import { requireAuth, issueSession } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { idempotent } from '../middleware/idempotency.js';
import { AppError } from '../lib/errors.js';
import { GeocodeBody, NearbyBody, RouteBody, CreateTripBody, IdParam, PrefParam, PrefBody } from '../lib/schemas.js';
import * as trips from '../services/tripService.js';
import { agentRouter } from './agent.js';
import { navigationUpdate } from '../services/navigation.js';
import { LatLng } from '../lib/schemas.js';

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

// ---------- auth (dev) ----------
const loginLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });

api.post('/auth/dev-login', loginLimiter,
  validate({ body: z.object({ email: z.string().email().max(254), displayName: z.string().max(80).optional() }) }),
  wrap(async (req, res) => {
    if (config.NODE_ENV === 'production') throw new AppError(403, 'DISABLED', 'Dev login is disabled in production');
    const { rows: [user] } = await query(
      `INSERT INTO users (email, display_name) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id, email, display_name`,
      [req.body.email, req.body.displayName ?? null],
    );
    res.status(201).json({ user, ...(await issueSession(user.id)) });
  }));

api.use(requireAuth); // ----- everything below requires a valid session -----

api.post('/auth/logout', wrap(async (req, res) => {
  await query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [req.tokenHash]);
  res.status(204).end();
}));

api.get('/me', (req, res) => res.json({ user: req.user }));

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
api.delete('/me', wrap(async (req, res) => {
  await query('DELETE FROM users WHERE id = $1', [req.user.id]);
  res.status(204).end();
}));

// ---------- AI planner ----------
api.use('/agent', agentRouter());

// ---------- places & routing ----------
const mapsLimiter = rateLimit({ windowMs: 60_000, limit: 60, keyGenerator: (req) => req.user.id, standardHeaders: 'draft-7', legacyHeaders: false });

api.post('/places/geocode', mapsLimiter, validate({ body: GeocodeBody }), wrap(async (req, res) => {
  const candidates = await maps.geocode(req.body.text, req.body.near);
  res.json({
    candidates,
    ambiguous: candidates.length > 1,   // UI must ask the user to choose; never auto-pick
    provider: maps.name,
  });
}));

api.post('/places/nearby', mapsLimiter, validate({ body: NearbyBody }), wrap(async (req, res) => {
  res.json({ places: await maps.searchNearby(req.body), provider: maps.name });
}));

api.post('/routes', mapsLimiter, validate({ body: RouteBody }), wrap(async (req, res) => {
  res.json(await trips.planRoute(req.body));
}));

// ---------- live navigation (stateless; positions are NOT stored) ----------
api.post('/navigation/update', validate({ body: z.object({
  position: LatLng,
  accuracyM: z.number().min(0).max(5000).optional(),
  polyline: z.string().min(2).max(50_000),
  routeDurationS: z.number().int().min(0).max(7 * 24 * 3600),
  remainingDwellS: z.number().int().min(0).max(24 * 3600).default(0),
  offRouteStreak: z.number().int().min(0).max(100).default(0),
}) }), (req, res) => {
  res.json(navigationUpdate(req.body));
});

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
