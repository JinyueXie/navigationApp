// Disruption intelligence (capability F).
// Event feed adapter: SIMULATED events (for demos/tests) and USER-reported events are stored in memory per
// user and always carry their source. (No verified incident feed is connected; Google Routes' traffic-aware
// durations are the only verified "live" signal, and they are labelled as provider data.)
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

export function listEvents(userId) { return [...feed(userId).values()]; }
export function clearEvents(userId) { feeds.delete(userId); }

export function addEvent(userId, { type, location, source, note }) {
  const t = EVENT_TYPES[type];
  const e = {
    id: crypto.randomUUID(), type, title: t.title, blocking: t.blocking, delayS: t.delayS, radiusM: t.radiusM,
    location, source, verified: source === 'provider', note: note ?? null, reportedAt: new Date().toISOString(),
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

/** Events that touch the REMAINING part of the route (ahead of the user). */
export function eventsAhead(userId, { position, polyline }) {
  const line = decodePolyline(polyline);
  const here = progressOnRoute(position, line).alongM;
  return listEvents(userId).filter((e) => {
    const p = progressOnRoute(e.location, line);
    return p.distanceToRouteM <= e.radiusM && p.alongM > here + 20;
  });
}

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

  const evidence = {
    source: event.source, verified: event.verified, reportedAt: event.reportedAt, note: event.note,
    sourceLabel: event.source === 'provider' ? 'Verified provider data' : event.source === 'user' ? 'Reported by you (unverified)' : 'Simulated event (demo data)',
  };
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

export const _internal = { pointAlong, bypassPoints, encodePolyline };
