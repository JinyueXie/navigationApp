// Live navigation endpoints. Positions are used for the calculation only and are never stored or logged.
import { Router } from 'express';
import { z } from 'zod';
import { maps } from '../adapters/maps/index.js';
import { validate } from '../middleware/validate.js';
import { LatLng, PlaceRef } from '../lib/schemas.js';
import { notFound } from '../lib/errors.js';
import { navigationUpdate } from '../services/navigation.js';
import { predictRange, modelTable, MODEL_LABEL } from '../services/etaModel.js';
import { simulateAhead, addEvent, listEvents, clearEvents, eventsAhead, evaluateDisruption, EVENT_TYPES } from '../services/disruptions.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const Polyline = z.string().min(2).max(50_000);
const EventType = z.enum(Object.keys(EVENT_TYPES));

export function liveRouter() {
  const r = Router();

  r.post('/navigation/update', validate({ body: z.object({
    position: LatLng,
    accuracyM: z.number().min(0).max(5000).optional(),
    polyline: Polyline,
    routeDurationS: z.number().int().min(0).max(7 * 24 * 3600),
    staticDurationS: z.number().int().min(0).max(7 * 24 * 3600).optional(),
    trafficAware: z.boolean().default(false),
    remainingDwellS: z.number().int().min(0).max(24 * 3600).default(0),
    offRouteStreak: z.number().int().min(0).max(100).default(0),
    elapsedS: z.number().int().min(0).max(7 * 24 * 3600).optional(),
    utcOffsetMin: z.number().int().min(-840).max(840).default(0),
    arriveBy: z.string().datetime({ offset: true }).optional(),
  }) }), (req, res) => {
    const b = req.body;
    const u = navigationUpdate(b);
    const ahead = eventsAhead(req.user.id, { position: b.position, polyline: b.polyline });
    const etaRange = predictRange({
      remainingDriveS: u.remainingDriveS, dwellS: b.remainingDwellS, staticDurationS: b.staticDurationS, routeDurationS: b.routeDurationS,
      trafficAware: b.trafficAware, elapsedS: b.elapsedS, plannedElapsedS: b.routeDurationS - u.remainingDriveS,
      disruptionDelayS: ahead.reduce((s, e) => s + (e.blocking ? 0 : e.delayS), 0), now: new Date(), utcOffsetMin: b.utcOffsetMin, arriveBy: b.arriveBy,
    });
    res.json({ ...u, etaRange, disruptionsAhead: ahead.map(({ id, type, title, blocking, source, verified, reportedAt }) => ({ id, type, title, blocking, source, verified, reportedAt })) });
  });

  r.get('/eta/model', (_req, res) => res.json({ model: MODEL_LABEL, table: modelTable() }));

  r.get('/disruptions', (req, res) => res.json({ events: listEvents(req.user.id) }));
  r.delete('/disruptions', (req, res) => { clearEvents(req.user.id); res.status(204).end(); });

  // Demo: put a SIMULATED event on the route ahead of the user.
  r.post('/disruptions/simulate', validate({ body: z.object({ type: EventType, position: LatLng, polyline: Polyline, aheadM: z.number().int().min(100).max(10_000).default(700) }) }),
    (req, res) => res.status(201).json({ event: simulateAhead(req.user.id, req.body) }));

  // A user can report something they see (stored as unverified, source "user").
  r.post('/disruptions/report', validate({ body: z.object({ type: EventType, location: LatLng, note: z.string().max(200).optional() }) }),
    (req, res) => res.status(201).json({ event: addEvent(req.user.id, { ...req.body, source: 'user' }) }));

  r.post('/disruptions/:id/evaluate', validate({
    params: z.object({ id: z.string().uuid() }),
    body: z.object({
      position: LatLng, destination: PlaceRef, waypoints: z.array(PlaceRef).max(8).default([]), polyline: Polyline,
      routeDurationS: z.number().int().min(0), remainingDriveS: z.number().int().min(0), remainingDwellS: z.number().int().min(0).default(0),
      utcOffsetMin: z.number().int().min(-840).max(840).default(0),
    }),
  }), wrap(async (req, res) => {
    const event = listEvents(req.user.id).find((e) => e.id === req.params.id);
    if (!event) throw notFound('Disruption not found or expired');
    const ev = await evaluateDisruption({ event, maps, ...req.body });
    if (ev.alternative) {
      ev.alternative.etaRange = predictRange({ remainingDriveS: ev.alternative.durationS, dwellS: req.body.remainingDwellS, staticDurationS: ev.alternative.route.staticDurationS, routeDurationS: ev.alternative.route.durationS, trafficAware: ev.alternative.route.trafficAware, now: new Date(), utcOffsetMin: req.body.utcOffsetMin });
    }
    res.json(ev);
  }));

  return r;
}
