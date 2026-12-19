// AI planner endpoints.
//   POST /api/agent/plan     user text (or a tapped option) -> clarify | proposed | fallback
//   POST /api/agent/confirm  user presses Confirm -> trip is saved (the ONLY way the agent's plan is saved)
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { maps } from '../adapters/maps/index.js';
import { model as defaultModel } from '../ai/modelAdapter.js';
import { runAgent, getConversation } from '../ai/orchestrator.js';
import { dbLogger } from '../services/agentLog.js';
import { createTrip } from '../services/tripService.js';
import { validate } from '../middleware/validate.js';
import { idempotent } from '../middleware/idempotency.js';
import { LatLng } from '../lib/schemas.js';
import { notFound, badRequest } from '../lib/errors.js';

// Preferences the planner may use. Only these are sent to the model (relevance + minimization).
const PLANNER_PREF_KEYS = ['avoid_tolls', 'avoid_highways', 'fuel_type', 'accessibility', 'default_objective', 'max_detour_min'];

async function loadPrefs(userId) {
  const { rows } = await query('SELECT key, value FROM preferences WHERE user_id=$1 AND key = ANY($2)', [userId, PLANNER_PREF_KEYS]);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function agentRouter({ model = defaultModel } = {}) {
  const r = Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  // AI calls cost money: tighter per-user limit.
  const aiLimiter = rateLimit({ windowMs: 60_000, limit: 20, keyGenerator: (req) => req.user.id, standardHeaders: 'draft-7', legacyHeaders: false });

  r.post('/plan', aiLimiter, validate({ body: z.object({
    message: z.string().trim().max(1000).default(''),
    conversationId: z.string().uuid().optional(),
    selectedPlaceId: z.string().max(300).optional(),
    location: LatLng.optional(),
    utcOffsetMin: z.number().int().min(-840).max(840).default(0),
    inputMode: z.enum(['text', 'voice']).default('text'),
  }).refine((b) => b.message.length >= 2 || b.selectedPlaceId, { message: 'Type a request (at least 2 characters)' }) }),
  wrap(async (req, res) => {
    const result = await runAgent({
      model, maps,
      user: req.user,
      prefs: await loadPrefs(req.user.id),
      message: req.body.message,
      conversationId: req.body.conversationId,
      selectedPlaceId: req.body.selectedPlaceId,
      location: req.body.location,
      utcOffsetMin: req.body.utcOffsetMin,
      inputMode: req.body.inputMode,
      timeoutMs: config.AI_TIMEOUT_MS,
      log: dbLogger({ userId: req.user.id, traceId: req.id }),
    });
    res.json(result);
  }));

  r.post('/confirm', idempotent(), validate({ body: z.object({ conversationId: z.string().uuid() }) }), wrap(async (req, res) => {
    const convo = getConversation(req.body.conversationId, req.user.id);
    if (!convo) throw notFound('This plan has expired. Please ask again.');
    if (!convo.pending) throw badRequest('There is no proposed plan to confirm.');
    const p = convo.pending;
    const ref = (x, extra = {}) => ({ placeId: x.placeId === 'current_location' ? undefined : x.placeId, label: x.name, address: x.address ?? null, lat: x.lat, lng: x.lng, ...extra });
    const trip = await createTrip(req.user, {
      origin: ref(p.origin),
      destination: ref(p.destination),
      waypoints: p.waypoints.map((w) => ref(w, { category: w.category ?? undefined, dwellMin: w.dwellMin })),
      arriveBy: p.arriveBy ?? undefined,
      objective: p.objective,
      originalRequest: p.originalRequest?.slice(0, 1000),
      title: `To ${p.destination.name}`,
      avoidTolls: false,
    }, { author: 'agent', reason: 'AI plan confirmed by user' });
    if (convo.lastRunId) await query('UPDATE agent_runs SET trip_id=$1 WHERE id=$2 AND user_id=$3', [trip.id, convo.lastRunId, req.user.id]).catch(() => {});
    convo.pending = null;
    res.status(201).json({ trip });
  }));

  return r;
}
