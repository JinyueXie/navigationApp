// Disruption intelligence (capability F).
// Three kinds of events, always labelled with their source:
//   - provider  (verified)   REAL weather alerts / hazardous conditions from Environment Canada and Open-Meteo
//                            (services/weather.js). Area-wide: no bypass avoids them; they add an estimated delay.
//   - provider  (verified)   REAL road closures / roadwork / incidents from 511 NL (services/roadEvents.js), when a key is set
//   - simulated (unverified) demo road closures / congestion placed on the route, per user
//   - user      (unverified) things the user reported (e.g. a road-closure notice from a photo), per user
// Simulated and user events are kept in memory AND in PostgreSQL (disruption_events), so a restart keeps them.
import crypto from 'node:crypto';
import { decodePolyline, encodePolyline, haversine } from '../lib/geo.js';
import { progressOnRoute } from './navigation.js';

const EVENT_TTL_MS = 60 * 60_000;
const feeds = new Map(); // userId -> Map(eventId -> event)

export const EVENT_TYPES = {
  road_closure: { title: 'Road closure', blocking: true, delayS: 0, radiusM: 120 },
  congestion: { title: 'Event congestion', blocking: false, delayS: 8 * 60, radiusM: 300 },
  severe_weather: { title: 'Severe weather alert', blocking: false, delayS: 5 * 60, radiusM: 1500 },
};

function feed(userId) {
  if (!feeds.has(userId)) feeds.set(userId, new Map());
  const f = feeds.get(userId);
  for (const [id, e] of f) if (Date.now() - Date.parse(e.reportedAt) > EVENT_TTL_MS) f.delete(id);
  return f;
}

// Optional persistence (the app uses PostgreSQL; unit tests run in memory).
let store = null;
const loaded = new Set();
export function useEventStore(s) { store = s; loaded.clear(); }
/** Load the user's saved events after a restart (once per process). */
export async function hydrate(userId) {
  if (!store || loaded.has(userId)) return;
  const f = feed(userId);
  for (const e of await store.load(userId)) if (!f.has(e.id)) f.set(e.id, e);
  loaded.add(userId);
}
/** Save an event created by addEvent / simulateAhead. */
export async function persist(userId, e) { if (store) await store.save(userId, e); return e; }

export function listEvents(userId) { return [...feed(userId).values()]; }
export const _test = { feeds, loaded };
export async function clearEvents(userId) { feeds.delete(userId); if (store) await store.clear(userId); }
/** Delete one of the user's own simulated / reported events. Returns false if the user has no such event. */
export async function removeEvent(userId, id) {
  const had = feed(userId).delete(id);
  const stored = store ? await store.remove(userId, id) : false;
  return had || stored;
}

export function addEvent(userId, { type, location, source, note }) {
  const t = EVENT_TYPES[type];
  const e = {
    id: crypto.randomUUID(), type, title: t.title, blocking: t.blocking, delayS: t.delayS, radiusM: t.radiusM,
    location, source, verified: source === 'provider', note: note ?? null, reportedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + EVENT_TTL_MS).toISOString(),
  };
  feed(userId).set(e.id, e);
  return e;
}

/** Place a simulated event on the route, `aheadM` metres ahead of the current position. */
export function simulateAhead(userId, { type, position, polyline, aheadM = 700 }) {
  const line = decodePolyline(polyline);
  const here = progressOnRoute(position, line).alongM;
  const target = Math.min(here + aheadM, Math.max(0, progressOnRoute(line.at(-1), line).alongM - 150));
  return addEvent(userId, { type, location: pointAlong(line, target), source: 'simulated', note: `Simulated ${EVENT_TYPES[type].title.toLowerCase()} for the demo` });
}

function pointAlong(line, targetM) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const seg = Math.hypot(toRad(b.lat - a.lat) * R, toRad(b.lng - a.lng) * R * Math.cos(toRad(a.lat)));
    if (acc + seg >= targetM) { const t = seg ? (targetM - acc) / seg : 0; return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t }; }
    acc += seg;
  }
  return line.at(-1);
}

/**
 * Events that affect the REMAINING part of the route: point events ahead of the user, plus area-wide
 * provider weather events (their delay = share of the remaining driving time, capped in total).
 */
export function eventsAhead(userId, { position, polyline, remainingDriveS = 0, providerEvents = [], roadEvents = [] }) {
  const line = decodePolyline(polyline);
  const here = progressOnRoute(position, line).alongM;
  const points = [...listEvents(userId), ...roadEvents].filter((e) => {
    const p = progressOnRoute(e.location, line);
    return p.distanceToRouteM <= e.radiusM && p.alongM > here + 20;
  });
  let budget = MAX_AREA_FACTOR;
  const area = providerEvents.filter((e) => e.area).map((e) => {
    const f = Math.min(e.delayFactor ?? 0, budget); budget -= f;
    return { ...e, delayS: Math.round(remainingDriveS * f) };
  });
  return [...points, ...area];
}
const MAX_AREA_FACTOR = 0.4;

/** Two candidate via-points beside the event, perpendicular to the route direction there. */
function bypassPoints(line, event, scale = 1, sides = [1, -1]) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180, toDeg = (r) => (r * 180) / Math.PI;
  const at = progressOnRoute(event.location, line).alongM;
  const a = pointAlong(line, Math.max(0, at - 50)), b = pointAlong(line, at + 50);
  const dx = toRad(b.lng - a.lng) * Math.cos(toRad(event.location.lat)), dy = toRad(b.lat - a.lat);
  const len = Math.hypot(dx, dy) || 1;
  const off = (Math.max(700, event.radiusM * 4) * scale) / R; // radians
  const nx = -dy / len, ny = dx / len; // unit normal
  return sides.map((s) => ({
    label: 'Bypass point', side: s, scale, lat: event.location.lat + toDeg(s * ny * off), lng: event.location.lng + toDeg((s * nx * off) / Math.cos(toRad(event.location.lat))),
  }));
}

/** Point events that close the road: the user's own (simulated / reported) and real road closures. A route must avoid all of them. */
export function blockingEvents(userId, roadEvents = []) {
  return [...listEvents(userId), ...roadEvents].filter((e) => e.blocking && !e.area && e.location);
}
const crosses = (line, e) => progressOnRoute(e.location, line).distanceToRouteM <= e.radiusM;

/**
 * The fastest route that avoids EVERY obstacle (not only the newest closure): each candidate is checked against all
 * of them, and when the provider's route still crosses one, a bypass point beside that one is added (each side) and
 * the route is asked for again. Obstacles where the user already is are ignored (no route can avoid them).
 * Bounded provider calls (cost). Bypass points are inserted in driving order among the user's stops.
 * @returns {{ route, durationS, vias:number }|null}
 */
export async function routeAvoiding({ maps, origin, destination, waypoints = [], obstacles = [], seeds = [waypoints], maxCalls = 8, routeOpts = {} }) {
  const avoid = obstacles.filter((e) => haversine(e.location, origin) > e.radiusM + 30);
  const queue = [...seeds];
  let best = null, calls = 0;
  while (queue.length && calls < maxCalls) {
    const list = queue.shift();
    let r;
    try { calls++; r = await maps.computeRoute({ origin: { ...origin, label: 'Current position' }, destination, waypoints: list, ...routeOpts }); } catch { continue; }
    if (!Number.isFinite(r?.durationS) || !r.polyline) continue;
    const line = decodePolyline(r.polyline);
    const hit = avoid.find((e) => crosses(line, e));
    if (!hit) {
      if (!best || r.durationS < best.durationS) best = { route: r, durationS: r.durationS, vias: list.filter((x) => x.bypassOf).length };
      continue;
    }
    // Still crosses a closure it already tried to go around (the point snapped back onto the closed road): the same
    // side, twice as far out. Up to 4x.
    const tried = list.findIndex((x) => x.bypassOf === hit.id);
    if (tried >= 0) {
      const v = list[tried];
      if (v.scale < 4) { const next = [...list]; next[tried] = { ...bypassPoints(line, hit, v.scale * 2, [v.side])[0], bypassOf: hit.id }; queue.push(next); }
      continue;
    }
    // Crosses another closure: go around that one too (bounded, so a detour cannot grow without limit).
    if (list.filter((x) => x.bypassOf).length >= 3) continue;
    const at = progressOnRoute(hit.location, line).alongM;
    const pos = list.findIndex((x) => progressOnRoute(x, line).alongM > at);
    for (const via of bypassPoints(line, hit)) {
      const next = [...list]; next.splice(pos < 0 ? list.length : pos, 0, { ...via, bypassOf: hit.id });
      queue.push(next);
    }
  }
  return best;
}

/**
 * Evaluate a disruption: impact on the current route vs. the best bypass, using the routing provider.
 * @returns {{ event, current:{blocked, durationS}, alternative:{route, durationS, avoids}|null, impactMin, recommendation, evidence }}
 */
export async function evaluateDisruption({ event, position, destination, waypoints, polyline, routeDurationS, remainingDriveS, maps, obstacles = [] }) {
  if (event.area) return evaluateArea(event, remainingDriveS);
  const line = decodePolyline(polyline);
  const currentS = event.blocking ? Infinity : remainingDriveS + event.delayS;

  // The bypass must avoid this event AND every other closure still active (e.g. one rerouted around earlier).
  const others = obstacles.filter((e) => e.id !== event.id);
  const best = await routeAvoiding({ maps, origin: position, destination, waypoints, obstacles: [event, ...others],
    seeds: bypassPoints(line, event).map((via) => [{ ...via, bypassOf: event.id }, ...waypoints]) });

  const evidence = evidenceOf(event);

  if (!best) {
    return { event, current: { blocked: event.blocking, durationS: Number.isFinite(currentS) ? currentS : null }, alternative: null, impactMin: event.blocking ? null : Math.round(event.delayS / 60), evidence,
      recommendation: event.blocking ? 'No clear bypass found. Consider a different destination or wait.' : 'Keep the current route; no faster bypass found.' };
  }
  const deltaMin = Number.isFinite(currentS) ? Math.round((best.durationS - currentS) / 60) : null;
  const reroute = !Number.isFinite(currentS) || best.durationS < currentS;
  return {
    event,
    current: { blocked: event.blocking, durationS: Number.isFinite(currentS) ? Math.round(currentS) : null },
    alternative: { route: best.route, durationS: best.durationS, avoids: true, extraVsPlanMin: Math.round((best.durationS - remainingDriveS) / 60) },
    impactMin: deltaMin,
    evidence,
    recommendation: reroute
      ? (event.blocking ? `Reroute: the current route is blocked. The bypass adds about ${Math.max(0, Math.round((best.durationS - remainingDriveS) / 60))} min.` : `Reroute: saves about ${Math.abs(deltaMin)} min.`)
      : `Keep the current route: the bypass is about ${deltaMin} min slower.`,
    reroute,
  };
}

/** Where an event came from, for the UI. Verified only when it comes from a provider. */
export function evidenceOf(event) {
  return {
    source: event.source, verified: event.verified, reportedAt: event.reportedAt, note: event.note,
    provider: event.provider ?? null, providerUrl: event.providerUrl ?? null, expiresAt: event.expiresAt ?? null,
    sourceLabel: event.source === 'provider' ? `${event.provider ?? 'Provider'} (verified provider data)` : event.source === 'user' ? 'Reported by you (unverified)' : 'Simulated event (demo data)',
  };
}

/** Area-wide weather: no detour avoids it, so the honest advice is extra time, not a reroute. */
function evaluateArea(event, remainingDriveS) {
  const delayS = Math.round(remainingDriveS * (event.delayFactor ?? 0));
  return {
    event, current: { blocked: false, durationS: Math.round(remainingDriveS + delayS) }, alternative: null,
    impactMin: Math.round(delayS / 60), evidence: evidenceOf(event), reroute: false, advisory: true,
    recommendation: delayS > 0
      ? `No reroute avoids an area-wide weather alert. Allow about ${Math.max(1, Math.round(delayS / 60))} extra min (estimate) and drive to the conditions.`
      : 'Weather advisory for this area. No change to the route is needed; drive to the conditions.',
  };
}

export const _internal = { pointAlong, bypassPoints, encodePolyline };
