// Live navigation endpoints. Positions are used for the calculation only and are never stored or logged.
import { Router } from 'express';
import { z } from 'zod';
import { maps } from '../adapters/maps/index.js';
import { validate } from '../middleware/validate.js';
import { LatLng, PlaceRef } from '../lib/schemas.js';
import { notFound } from '../lib/errors.js';
import { navigationUpdate } from '../services/navigation.js';
import { predictRange, modelTable, MODEL_LABEL } from '../services/etaModel.js';
import { simulateAhead, addEvent, listEvents, clearEvents, removeEvent, eventsAhead, evaluateDisruption, blockingEvents, routeAvoiding, EVENT_TYPES, hydrate, persist } from '../services/disruptions.js';
import { createWeatherService } from '../services/weather.js';
import { createRoadEvents } from '../services/roadEvents.js';
import { config } from '../config/index.js';
import { limit } from '../middleware/rateLimits.js';

const mapsLimiter = limit('maps'); // paid routing calls

const defaultWeather = createWeatherService({ enabled: config.WEATHER_PROVIDER === 'live' });
const defaultRoadEvents = createRoadEvents({ apiKey: config.NL511_API_KEY, enabled: config.ROAD_EVENTS_PROVIDER !== 'off' });
const roadSummary = (r) => ({ status: r.status, provider: r.provider, providerUrl: r.providerUrl ?? null, fetchedAt: r.fetchedAt ?? null, count: r.events.length, reason: r.reason ?? r.error ?? null });
/** Compact weather status for the navigation panel. */
const weatherSummary = (w) => ({
  status: w.status, fetchedAt: w.fetchedAt, sources: w.sources, errors: w.errors,
  conditions: w.conditions, hazards: w.hazards,
  alerts: w.alerts.map(({ type, name, area, colour, issuedAt, expiresAt }) => ({ type, name, area, colour, issuedAt, expiresAt })),
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const Polyline = z.string().min(2).max(50_000);
const EventType = z.enum(Object.keys(EVENT_TYPES));

export function liveRouter({ weather = defaultWeather, roadEvents = defaultRoadEvents } = {}) {
  const r = Router();

  // Real road events (511 NL) — or why they are not available. Labelled provider / verified.
  r.get('/road-events', wrap(async (_req, res) => {
    const re = await roadEvents.current();
    res.json({ ...roadSummary(re), events: re.events });
  }));

  // Live weather and official alerts near a point (real provider data, labelled; never throws).
  r.get('/weather', validate({ query: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }) }),
    wrap(async (req, res) => {
      const w = await weather.report(req.query);
      res.json({ ...weatherSummary(w), alerts: w.alerts, events: w.events });
    }));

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
  }) }), wrap(async (req, res) => {
    const b = req.body;
    const u = navigationUpdate(b);
    await hydrate(req.user.id);
    const [w, re] = await Promise.all([weather.report(b.position), roadEvents.current()]);
    const ahead = eventsAhead(req.user.id, { position: b.position, polyline: b.polyline, remainingDriveS: u.remainingDriveS, providerEvents: w.events, roadEvents: re.events });
    const etaRange = predictRange({
      remainingDriveS: u.remainingDriveS, dwellS: b.remainingDwellS, staticDurationS: b.staticDurationS, routeDurationS: b.routeDurationS,
      trafficAware: b.trafficAware, elapsedS: b.elapsedS, plannedElapsedS: b.routeDurationS - u.remainingDriveS,
      disruptionDelayS: ahead.reduce((s, e) => s + (e.blocking ? 0 : e.delayS), 0), now: new Date(), utcOffsetMin: b.utcOffsetMin, arriveBy: b.arriveBy,
    });
    res.json({
      ...u, etaRange, weather: weatherSummary(w), roadEvents: roadSummary(re),
      disruptionsAhead: ahead.map(({ id, type, title, blocking, area, delayS, source, verified, provider, note, reportedAt }) => ({ id, type, title, blocking, area: Boolean(area), delayS, source, verified, provider: provider ?? null, note, reportedAt })),
    });
  }));

  r.get('/eta/model', (_req, res) => res.json({ model: MODEL_LABEL, table: modelTable() }));

  r.get('/disruptions', wrap(async (req, res) => { await hydrate(req.user.id); res.json({ events: listEvents(req.user.id) }); }));
  r.delete('/disruptions', wrap(async (req, res) => { await clearEvents(req.user.id); res.status(204).end(); }));
  // Remove one simulated / reported event (only the user's own; provider events cannot be deleted).
  r.delete('/disruptions/:id', validate({ params: z.object({ id: z.string().uuid() }) }), wrap(async (req, res) => {
    await hydrate(req.user.id);
    if (!(await removeEvent(req.user.id, req.params.id))) throw notFound('Disruption not found or not yours');
    res.status(204).end();
  }));

  // Demo: put a SIMULATED event on the route ahead of the user.
  r.post('/disruptions/simulate', validate({ body: z.object({ type: EventType, position: LatLng, polyline: Polyline, aheadM: z.number().int().min(100).max(10_000).default(700) }) }),
    wrap(async (req, res) => { await hydrate(req.user.id); res.status(201).json({ event: await persist(req.user.id, simulateAhead(req.user.id, req.body)) }); }));

  // A user can report something they see (stored as unverified, source "user").
  r.post('/disruptions/report', validate({ body: z.object({ type: EventType, location: LatLng, note: z.string().max(200).optional() }) }),
    wrap(async (req, res) => { await hydrate(req.user.id); res.status(201).json({ event: await persist(req.user.id, addEvent(req.user.id, { ...req.body, source: 'user' })) }); }));

  r.post('/disruptions/:id/evaluate', mapsLimiter, validate({
    params: z.object({ id: z.string().uuid() }),
    body: z.object({
      position: LatLng, destination: PlaceRef, waypoints: z.array(PlaceRef).max(8).default([]), polyline: Polyline,
      routeDurationS: z.number().int().min(0), remainingDriveS: z.number().int().min(0), remainingDwellS: z.number().int().min(0).default(0),
      utcOffsetMin: z.number().int().min(-840).max(840).default(0),
    }),
  }), wrap(async (req, res) => {
    await hydrate(req.user.id);
    const event = [...listEvents(req.user.id), ...weather.recentEvents(), ...(await roadEvents.current()).events].find((e) => e.id === req.params.id);
    if (!event) throw notFound('Disruption not found or expired');
    const ev = await evaluateDisruption({ event, maps, ...req.body, obstacles: blockingEvents(req.user.id, (await roadEvents.current()).events) });
    if (ev.alternative) {
      ev.alternative.etaRange = predictRange({ remainingDriveS: ev.alternative.durationS, dwellS: req.body.remainingDwellS, staticDurationS: ev.alternative.route.staticDurationS, routeDurationS: ev.alternative.route.durationS, trafficAware: ev.alternative.route.trafficAware, now: new Date(), utcOffsetMin: req.body.utcOffsetMin });
    }
    res.json(ev);
  }));

  // Recalculate from the current position (off route) around every active closure: a reroute must never lead back
  // through a road the user was just rerouted around. If no route avoids them, the plain route is returned, flagged.
  r.post('/navigation/reroute', mapsLimiter, validate({ body: z.object({
    position: LatLng, destination: PlaceRef, waypoints: z.array(PlaceRef).max(8).default([]), utcOffsetMin: z.number().int().min(-840).max(840).default(0),
  }) }), wrap(async (req, res) => {
    await hydrate(req.user.id);
    const obstacles = blockingEvents(req.user.id, (await roadEvents.current()).events);
    const { position, destination, waypoints } = req.body;
    const best = await routeAvoiding({ maps, origin: position, destination, waypoints, obstacles });
    if (best) return res.json({ route: best.route, avoidedClosures: best.vias, blocked: false });
    const route = await maps.computeRoute({ origin: { ...position, label: 'Current position' }, destination, waypoints });
    res.json({ route, avoidedClosures: 0, blocked: obstacles.length > 0 });
  }));

  return r;
}
