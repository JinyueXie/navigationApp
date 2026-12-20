// Disruption intelligence (capability F).
// Three kinds of events, always labelled with their source:
//   - provider  (verified)   REAL weather alerts / hazardous conditions from Environment Canada and Open-Meteo
//                            (services/weather.js). Area-wide: no bypass avoids them; they add an estimated delay.
//   - provider  (verified)   REAL road closures / roadwork / incidents from 511 NL (services/roadEvents.js), when a key is set
//   - simulated (unverified) demo road closures / congestion placed on the route, per user
//   - user      (unverified) things the user reported (e.g. a road-closure notice from a photo), per user
// Simulated and user events are kept in memory AND in PostgreSQL (disruption_events), so a restart keeps them.
import crypto from 'node:crypto';
import { decodePolyline, encodePolyline } from '../lib/geo.js';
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
function bypassPoints(line, event) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180, toDeg = (r) => (r * 180) / Math.PI;
  const at = progressOnRoute(event.location, line).alongM;
  const a = pointAlong(line, Math.max(0, at - 50)), b = pointAlong(line, at + 50);
  const dx = toRad(b.lng - a.lng) * Math.cos(toRad(event.location.lat)), dy = toRad(b.lat - a.lat);
  const len = Math.hypot(dx, dy) || 1;
  const off = Math.max(700, event.radiusM * 4) / R; // radians
  const nx = -dy / len, ny = dx / len; // unit normal
  return [1, -1].map((s) => ({
    label: 'Bypass point', lat: event.location.lat + toDeg(s * ny * off), lng: event.location.lng + toDeg((s * nx * off) / Math.cos(toRad(event.location.lat))),
  }));
}

/**
 * Evaluate a disruption: impact on the current route vs. the best bypass, using the routing provider.
 * @returns {{ event, current:{blocked, durationS}, alternative:{route, durationS, avoids}|null, impactMin, recommendation, evidence }}
 */
export async function evaluateDisruption({ event, position, destination, waypoints, polyline, routeDurationS, remainingDriveS, maps }) {
  if (event.area) return evaluateArea(event, remainingDriveS);
  const line = decodePolyline(polyline);
  const currentS = event.blocking ? Infinity : remainingDriveS + event.delayS;

  let best = null;
  for (const via of bypassPoints(line, event)) {
    try {
      const r = await maps.computeRoute({ origin: { ...position, label: 'Current position' }, destination, waypoints: [via, ...waypoints] });
      if (!Number.isFinite(r?.durationS)) continue;
      const altLine = decodePolyline(r.polyline);
      const clear = progressOnRoute(event.location, altLine).distanceToRouteM > event.radiusM;
      if (clear && (!best || r.durationS < best.durationS)) best = { route: r, durationS: r.durationS, avoids: true };
    } catch { /* try the other side */ }
  }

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
