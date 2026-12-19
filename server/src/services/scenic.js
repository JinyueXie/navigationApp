// Scenic routing (capability B, objective "scenic"). Deterministic; the AI only asks for it.
//
// Data: viewpoints, coastline, parks, water and historic sites from OpenStreetMap (© OpenStreetMap contributors,
// ODbL), imported once into PostgreSQL (scenic_features). No API call at request time.
// Method:
//   1. Score a route = share of its length within SCENIC_RADIUS_M of a scenic feature (sampled every 100 m).
//   2. Pick up to MAX_TRIES scenic via-points near the fastest route (named viewpoints first, then coast/parks).
//   3. Ask the routing provider for a REAL route through each (a different road, not a relabelled one).
//   4. Keep the most scenic option within the extra-time limit, only if it is clearly more scenic;
//      otherwise say there is no scenic alternative and keep the fastest route.
// Cost: at most MAX_TRIES extra routing calls per scenic plan.
import { query as dbQuery } from '../db/pool.js';
import { haversine, decodePolyline } from '../lib/geo.js';

export const SCENIC_RADIUS_M = 300;
export const MAX_TRIES = 3;
const SAMPLE_M = 100;
const MIN_GAIN = 0.10;           // at least 10 percentage points more of the route must be scenic
const CANDIDATE_RANGE_M = 4000;  // via-points considered within 4 km of the fastest route
const WEIGHT = { viewpoint: 3, historic: 2, coastline: 2, park: 1.5, water: 1 };
export const ATTRIBUTION = '© OpenStreetMap contributors (ODbL)';

/** Load the imported features once (static data). Returns null if none were imported. */
export function createScenicData({ query = dbQuery } = {}) {
  let cached = null;
  return async () => {
    if (cached) return cached;
    const { rows } = await query('SELECT kind, name, lat, lng, osm_ref FROM scenic_features');
    if (!rows.length) return null;
    cached = indexFeatures(rows.map((r) => ({ kind: r.kind, name: r.name, lat: r.lat, lng: r.lng, osmRef: r.osm_ref })));
    return cached;
  };
}

const CELL = 0.005; // ~550 m north-south
const key = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
export function indexFeatures(features) {
  const grid = new Map();
  for (const f of features) { const k = key(f.lat, f.lng); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(f); }
  return { features, grid, count: features.length };
}
function nearest(index, p, maxM) {
  const ci = Math.floor(p.lat / CELL), cj = Math.floor(p.lng / CELL);
  const span = Math.ceil(maxM / 300) + 1;
  let best = null, bestD = Infinity;
  for (let i = ci - span; i <= ci + span; i++) for (let j = cj - span; j <= cj + span; j++) {
    for (const f of index.grid.get(`${i}:${j}`) ?? []) { const d = haversine(p, f); if (d < bestD) { bestD = d; best = f; } }
  }
  return bestD <= maxM ? { feature: best, distanceM: bestD } : null;
}

/** Points every `stepM` metres along a decoded polyline. */
export function resample(line, stepM = SAMPLE_M) {
  if (line.length < 2) return line.slice();
  const out = [line[0]];
  let carry = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], seg = haversine(a, b);
    let t = stepM - carry;
    while (t <= seg) { const f = t / seg; out.push({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f }); t += stepM; }
    carry = (carry + seg) % stepM;
  }
  return out;
}

/** How scenic a route is: share and km near scenic features, and the named places it passes. */
export function scoreRoute(index, polyline) {
  const pts = resample(decodePolyline(polyline));
  let hits = 0;
  const names = new Map();
  for (const p of pts) {
    const n = nearest(index, p, SCENIC_RADIUS_M);
    if (n) { hits++; if (n.feature.name) names.set(n.feature.name, n.feature.kind); }
  }
  const share = pts.length ? hits / pts.length : 0;
  return { share: Math.round(share * 1000) / 1000, scenicKm: Math.round(hits * SAMPLE_M / 100) / 10, passes: [...names].slice(0, 6).map(([name, kind]) => ({ name, kind })) };
}

/** Scenic via-point candidates near the fastest route, best first, spread apart. */
export function viaCandidates(index, polyline, { max = MAX_TRIES } = {}) {
  const line = resample(decodePolyline(polyline), 400);
  const byName = new Map();
  for (const f of index.features) {
    if (!f.name) continue;
    let d = Infinity;
    for (const p of line) { const x = haversine(p, f); if (x < d) d = x; if (d < SCENIC_RADIUS_M) break; }
    if (d < SCENIC_RADIUS_M || d > CANDIDATE_RANGE_M) continue; // already on the route, or too far
    const score = (WEIGHT[f.kind] ?? 1) / (1 + d / 1000);
    const prev = byName.get(f.name);
    if (!prev || score > prev.score) byName.set(f.name, { ...f, score, distanceM: Math.round(d) });
  }
  const picked = [];
  for (const c of [...byName.values()].sort((a, b) => b.score - a.score)) {
    if (picked.every((p) => haversine(p, c) > 1000)) picked.push(c);
    if (picked.length >= max) break;
  }
  return picked;
}

/** Where to insert a via-point among the stops: the position that adds the least straight-line distance. */
function insertVia(origin, stops, dest, via) {
  const pts = [origin, ...stops, dest];
  let bestI = 0, bestAdd = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const add = haversine(pts[i], via) + haversine(via, pts[i + 1]) - haversine(pts[i], pts[i + 1]);
    if (add < bestAdd) { bestAdd = add; bestI = i; }
  }
  return [...stops.slice(0, bestI), via, ...stops.slice(bestI)];
}

/**
 * Try to find a real scenic route. Never throws for "no alternative"; provider errors on single options are skipped.
 * @returns {{ available, reason?, route?, waypoints?, via?, fastest, chosen?, tried, attribution }}
 */
export async function planScenic({ index, maps, origin, dest, waypoints, fastestRoute, maxExtraMin = 15, avoidTolls = false, avoidHighways = false }) {
  if (!index) return { available: false, reason: 'Scenic data is not loaded (run the scenic import). Showing the fastest route.', tried: 0, attribution: ATTRIBUTION };
  const fastest = scoreRoute(index, fastestRoute.polyline);
  const candidates = viaCandidates(index, fastestRoute.polyline);
  if (!candidates.length) return { available: false, reason: 'No viewpoint, coastline or park lies near this route, so there is no scenic alternative. Showing the fastest route.', fastest, tried: 0, attribution: ATTRIBUTION };

  const tried = await Promise.allSettled(candidates.map(async (c) => {
    const via = { placeId: `osm:${c.osmRef}`, name: c.name, lat: c.lat, lng: c.lng, source: 'provider', provider: 'openstreetmap', types: [], category: 'scenic_via', dwellMin: 0, priority: 'prefer', scenicKind: c.kind };
    const list = insertVia(origin, waypoints, dest, via);
    const route = await maps.computeRoute({ origin, destination: dest, waypoints: list, avoidTolls, avoidHighways });
    if (!Number.isFinite(route?.durationS) || typeof route?.polyline !== 'string') throw new Error('bad route');
    return { via, list, route, score: scoreRoute(index, route.polyline), extraMin: (route.durationS - fastestRoute.durationS) / 60 };
  }));
  const ok = tried.filter((t) => t.status === 'fulfilled').map((t) => t.value);
  const fits = ok.filter((o) => o.extraMin <= maxExtraMin && o.score.share >= fastest.share + MIN_GAIN && o.score.scenicKm > fastest.scenicKm)
    .sort((a, b) => b.score.share - a.score.share || a.extraMin - b.extraMin);
  if (!fits.length) {
    const why = !ok.length ? 'the routing provider could not compute any scenic option'
      : ok.every((o) => o.extraMin > maxExtraMin) ? `every scenic option adds more than ${maxExtraMin} min`
        : 'none of the options is clearly more scenic than the fastest route';
    return { available: false, reason: `No scenic alternative: ${why}. Showing the fastest route.`, fastest, tried: ok.length, attribution: ATTRIBUTION };
  }
  const win = fits[0];
  return {
    available: true, route: win.route, waypoints: win.list, via: win.via, fastest, tried: ok.length, attribution: ATTRIBUTION,
    chosen: { ...win.score, extraMin: Math.max(0, Math.round(win.extraMin)) },
  };
}
