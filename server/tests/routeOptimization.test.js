// Regression: stop choice must be globally best for the WHOLE trip, not the stop closest to the start.
// "Go to a grocery store, and after that go to the airport" used to pick the grocery store nearest the start
// (candidates were only searched near the two ends, and ranked by straight lines).
import { runAgent, LIMITS } from '../src/ai/orchestrator.js';
import { createScriptedAdapter } from '../src/ai/modelAdapter.js';
import { haversine, encodePolyline } from '../src/lib/geo.js';

LIMITS.retryBaseMs = 1;
const NOW = new Date('2026-12-19T15:00:00Z');
const SPEED = 40_000 / 3600, ROAD = 1.3;

/** Small fake provider: nearby = places within the radius, nearest first; routes = straight lines (+ optional slow access). */
function fakeMaps(places) {
  return {
    name: 'test',
    async geocode(text) { return places.filter((p) => p.name.toLowerCase().includes(text.toLowerCase())); },
    async searchNearby({ category, near, radiusM, limit }) {
      return places.filter((p) => p.types.includes(category))
        .map((p) => ({ ...p, distanceM: Math.round(haversine(near, p)) }))
        .filter((p) => p.distanceM <= radiusM).sort((a, b) => a.distanceM - b.distanceM).slice(0, limit);
    },
    async computeRoute({ origin, destination, waypoints = [] }) {
      const pts = [origin, ...waypoints, destination];
      const legs = pts.slice(1).map((b, i) => {
        const d = haversine(pts[i], b) * ROAD;
        const slow = (places.find((p) => p.placeId === b.placeId)?.slowAccessS ?? 0) + (places.find((p) => p.placeId === pts[i].placeId)?.slowAccessS ?? 0);
        return { distanceM: Math.round(d), durationS: Math.round(d / SPEED) + slow };
      });
      const line = [];
      pts.slice(1).forEach((b, i) => { for (let s = 0; s < 10; s++) line.push({ lat: pts[i].lat + (b.lat - pts[i].lat) * s / 10, lng: pts[i].lng + (b.lng - pts[i].lng) * s / 10 }); });
      line.push(pts.at(-1));
      return { distanceM: legs.reduce((s, l) => s + l.distanceM, 0), durationS: legs.reduce((s, l) => s + l.durationS, 0), polyline: encodePolyline(line), legs, source: 'simulated' };
    },
  };
}

const HOME = { lat: 47.50, lng: -52.90 };
const AIRPORT = { placeId: 'airport', name: 'Airport', lat: 47.50, lng: -52.50, types: ['airport'], source: 'simulated' };
const grocery = (placeId, name, lat, lng, extra = {}) => ({ placeId, name, lat, lng, types: ['grocery_store'], source: 'simulated', ...extra });

const plan = (maps, { keepOrder = true } = {}) => {
  const model = createScriptedAdapter([
    { tool: 'geocode_place', args: { query: 'Airport' } },
    { tool: 'optimize_stops', args: { originPlaceId: 'current_location', destinationPlaceId: 'airport', stops: [{ category: 'grocery_store', priority: 'must', requireAccessibleParking: false, fuelType: null, dwellMin: null }], keepOrder, objective: 'fastest', arriveByLocalTime: null, maxDetourMin: null } },
    { content: 'done' },
  ]);
  return runAgent({ model, maps, user: { id: 'u1' }, prefs: {}, message: 'Go to a grocery store, and after that go to the airport', location: HOME, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500 })
    .then(() => JSON.parse(model.calls.at(-1).filter((m) => m.role === 'tool').at(-1).content));
};

test('a grocery store ON THE WAY beats the one nearest the start that is in the wrong direction', async () => {
  // 30 km trip east. "Behind" is 1.5 km west of home (wrong way); "Halfway" sits on the route, 15 km from both ends,
  // so a search near only the start and the destination (10 km) never even sees it.
  const maps = fakeMaps([AIRPORT, grocery('behind', 'Behind Grocery', 47.50, -52.92), grocery('halfway', 'Halfway Grocery', 47.501, -52.70)]);
  const out = await plan(maps);
  expect(out.recommendedStops.map((s) => s.name)).toEqual(['Halfway Grocery']);
  expect(out.detourMinutes).toBeLessThanOrEqual(1);
});

test('when straight lines and real roads disagree, the real driving time decides', async () => {
  // "Riverside" looks best on a straight line, but the real road to it is slow (e.g. across a river): +12 min each way.
  const maps = fakeMaps([AIRPORT,
    grocery('riverside', 'Riverside Grocery', 47.500, -52.70, { slowAccessS: 720 }),
    grocery('highway', 'Highway Grocery', 47.508, -52.69)]);
  const out = await plan(maps);
  expect(out.recommendedStops.map((s) => s.name)).toEqual(['Highway Grocery']);
  expect(out.explanation.join(' ')).toMatch(/Compared \d+ route options on real roads: Highway Grocery takes \d+ min .* via Riverside Grocery/);
});
