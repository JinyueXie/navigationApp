// Live navigation logic (deterministic, unit-tested): progress on route, off-route detection, ETA refresh.
// Privacy: positions passed here are used for this calculation only and are never stored.
import { decodePolyline, haversine } from '../lib/geo.js';

const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

/** Project p onto the polyline: distance to the route and how far along it the user is (metres). */
export function progressOnRoute(p, line) {
  if (!line.length) return { distanceToRouteM: Infinity, alongM: 0, totalM: 0 };
  const cosLat = Math.cos(toRad(p.lat));
  const xy = (pt) => [toRad(pt.lng) * cosLat * R, toRad(pt.lat) * R];
  const [px, py] = xy(p);
  let best = { d: Infinity, along: 0 };
  let cum = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, ay] = xy(line[i]);
    const [bx, by] = xy(line[i + 1]);
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len)));
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (d < best.d) best = { d, along: cum + t * len };
    cum += len;
  }
  if (line.length === 1) best = { d: haversine(p, line[0]), along: 0 };
  return { distanceToRouteM: Math.round(best.d), alongM: Math.round(best.along), totalM: Math.round(cum) };
}

/** Off-route threshold grows with GPS inaccuracy, within sane bounds. */
export const offRouteThresholdM = (accuracyM) => Math.min(150, Math.max(50, Math.round((accuracyM ?? 0) * 1.5)));
export const REROUTE_AFTER = 2;      // consecutive off-route readings before rerouting (avoids GPS jitter)
export const ARRIVED_WITHIN_M = 40;

/**
 * One live update.
 * @returns {{distanceToRouteM, offRoute, offRouteStreak, reroute, progressPct, remainingM, remainingDriveS, remainingDwellS, eta, arrived, thresholdM}}
 */
export function navigationUpdate({ position, accuracyM, polyline, routeDurationS, remainingDwellS = 0, offRouteStreak = 0, now = new Date() }) {
  const line = decodePolyline(polyline);
  const prog = progressOnRoute(position, line);
  const thresholdM = offRouteThresholdM(accuracyM);
  const offRoute = prog.distanceToRouteM > thresholdM;
  const streak = offRoute ? offRouteStreak + 1 : 0;
  const fractionLeft = prog.totalM ? Math.max(0, 1 - prog.alongM / prog.totalM) : 0;
  const remainingDriveS = Math.round(routeDurationS * fractionLeft);
  const end = line.at(-1);
  const arrived = !offRoute && end ? haversine(position, end) <= ARRIVED_WITHIN_M : false;
  return {
    distanceToRouteM: prog.distanceToRouteM,
    thresholdM,
    offRoute,
    offRouteStreak: streak,
    reroute: streak >= REROUTE_AFTER,
    progressPct: prog.totalM ? Math.round((prog.alongM / prog.totalM) * 100) : 0,
    remainingM: Math.round(prog.totalM * fractionLeft),
    remainingDriveS,
    remainingDwellS,
    eta: new Date(now.getTime() + (remainingDriveS + remainingDwellS) * 1000).toISOString(),
    arrived,
  };
}
