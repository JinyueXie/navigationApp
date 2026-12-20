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

// ---- Found in user testing: "I still couldn't add a verified gas stop with accessible parking" ----
// Google reports accessible parking for almost no gas station (0 of 39 around St. John's), and at a gas station
// that flag is about the store's stalls, not the fuel lanes.
const gas = (placeId, name, lat, lng, accessible = null) => ({ placeId, name, lat, lng, types: ['gas_station'], source: 'simulated', ...(accessible === null ? {} : { accessibility: { wheelchairAccessibleParking: accessible } }) });
const cafe = (placeId, name, lat, lng, accessible = null) => ({ placeId, name, lat, lng, types: ['cafe'], source: 'simulated', ...(accessible === null ? {} : { accessibility: { wheelchairAccessibleParking: accessible } }) });
const planStop = (maps, category, { requireAccessibleParking = true } = {}) => {
  const model = createScriptedAdapter([
    { tool: 'geocode_place', args: { query: 'Airport' } },
    { tool: 'optimize_stops', args: { originPlaceId: 'current_location', destinationPlaceId: 'airport', stops: [{ category, priority: 'must', requireAccessibleParking, fuelType: null, dwellMin: null }], keepOrder: true, objective: 'fastest', arriveByLocalTime: null, maxDetourMin: null } },
    { content: 'done' },
  ]);
  return runAgent({ model, maps, user: { id: 'u1' }, prefs: {}, message: 'stop on the way to the airport', location: HOME, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500 })
    .then(() => JSON.parse(model.calls.at(-1).filter((m) => m.role === 'tool').at(-1).content));
};

test('accessible parking asked: a gas station is never excluded by the store-parking flag; full-service (North Atlantic) is preferred', async () => {
  const maps = fakeMaps([AIRPORT, gas('irving', 'Irving Oil', 47.501, -52.70, false), gas('na', 'North Atlantic', 47.503, -52.69), gas('esso', 'Esso', 47.502, -52.71)]);
  const out = await planStop(maps, 'gas_station');
  expect(out.recommendedStops.map((s) => s.name)).toEqual(['North Atlantic']);
  expect(out.rejectedCandidates).toEqual([]);                                   // nobody excluded for "no accessible parking"
  expect(out.constraints).toContainEqual(expect.objectContaining({ constraint: 'North Atlantic: refuel without leaving the car', status: 'unknown' }));
});

test('accessible parking asked: confirmed beats "not reported", "not reported" beats nothing, a confirmed "no" is excluded', async () => {
  const both = await planStop(fakeMaps([AIRPORT, cafe('unknown', 'Unknown Cafe', 47.501, -52.70), cafe('yes', 'Accessible Cafe', 47.503, -52.69, true)]), 'cafe');
  expect(both.recommendedStops.map((s) => s.name)).toEqual(['Accessible Cafe']);
  const onlyUnknown = await planStop(fakeMaps([AIRPORT, cafe('no', 'No Access Cafe', 47.501, -52.70, false), cafe('unknown', 'Unknown Cafe', 47.503, -52.69)]), 'cafe');
  expect(onlyUnknown.recommendedStops.map((s) => s.name)).toEqual(['Unknown Cafe']);
  expect(onlyUnknown.rejectedCandidates).toContainEqual({ name: 'No Access Cafe', reason: 'no accessible parking' });
  expect(onlyUnknown.constraints).toContainEqual(expect.objectContaining({ constraint: 'Unknown Cafe accessible parking', status: 'unknown' }));
});

test('nothing usable on the way: searches wider around both ends, even in the other direction, instead of giving up', async () => {
  // Trip east; the only gas station is 20 km WEST of home (outside the normal 10 km search), i.e. the wrong direction.
  const maps = fakeMaps([AIRPORT, gas('west', 'West Gas', 47.50, -53.165)]);
  const out = await planStop(maps, 'gas_station', { requireAccessibleParking: false });
  expect(out.recommendedStops.map((s) => s.name)).toEqual(['West Gas']);
  expect(out.detourMinutes).toBeGreaterThan(30);                                // the extra time is shown, not hidden
});
