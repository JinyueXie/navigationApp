// Route goal (capability B): fastest / fewest stops / lowest energy / accessible / scenic.
// The goal is decided by the server (words > saved default > fastest), and each one changes the plan or says why not.
import { runAgent, LIMITS } from '../src/ai/orchestrator.js';
import { createScriptedAdapter } from '../src/ai/modelAdapter.js';
import { goalFromWords, effectiveGoal, lowestEnergyRoute, priorityFromWords } from '../src/services/routeGoal.js';
import { haversine, encodePolyline } from '../src/lib/geo.js';

LIMITS.retryBaseMs = 1;
const NOW = new Date('2026-12-19T15:00:00Z');
const HOME = { lat: 47.50, lng: -52.90 };
const DEST = { placeId: 'dest', name: 'Airport', lat: 47.50, lng: -52.70, types: ['airport'], source: 'simulated' };
const line = (pts) => encodePolyline(pts);

describe('which goal applies', () => {
  test('words in the request win; newest message first', () => {
    expect(goalFromWords('take the scenic way')).toBe('scenic');
    expect(goalFromWords('the most fuel efficient route please')).toBe('lowest_energy');
    expect(goalFromWords('I use a wheelchair')).toBe('accessible');
    expect(goalFromWords('as few stops as possible')).toBe('fewest_stops');
    expect(goalFromWords('to the mall')).toBe(null);
    expect(effectiveGoal({ requested: 'fastest', texts: ['scenic drive to the mall', 'actually I am in a hurry'], prefs: { default_objective: 'scenic' } })).toEqual({ objective: 'fastest', source: 'request' });
  });
  test('the saved default applies when the request names no goal, even if the model picked "fastest"', () => {
    expect(effectiveGoal({ requested: 'fastest', texts: ['to the airport'], prefs: { default_objective: 'lowest_energy' } })).toEqual({ objective: 'lowest_energy', source: 'saved' });
    expect(effectiveGoal({ requested: 'fastest', texts: ['to the airport'], prefs: {} })).toEqual({ objective: 'fastest', source: 'default' });
  });
});

// Fake provider: a fast highway that bends north (longer), and a shorter direct road that is slower.
function twoRoads() {
  const north = { lat: 47.55, lng: -52.80 };
  const highway = { distanceM: 23_000, durationS: 900, polyline: line([HOME, north, DEST]) };
  const direct = { distanceM: 17_000, durationS: 1080, polyline: line([HOME, { lat: 47.50, lng: -52.80 }, DEST]) };
  return {
    name: 'test',
    async geocode(text) { return [DEST].filter((p) => p.name.toLowerCase().includes(text.toLowerCase())); },
    async searchNearby() { return []; },
    async computeRoute({ waypoints = [], alternatives = false }) {
      const via = waypoints[0];
      // Through a point on the direct road: the direct road; otherwise the highway (the fastest).
      const r = via && haversine(via, { lat: 47.50, lng: -52.80 }) < 3000 ? direct : highway;
      return { ...r, source: 'simulated', legs: [{ distanceM: r.distanceM, durationS: r.durationS }], ...(alternatives ? { alternatives: [direct] } : {}) };
    },
  };
}

test('lowest energy: the shorter alternative is chosen, pinned with a via point, and explained in km/litres', async () => {
  const maps = twoRoads();
  const fastest = await maps.computeRoute({});
  const r = await lowestEnergyRoute({ maps, origin: HOME, dest: DEST, fastest, consumption: 8 });
  expect(r.route.distanceM).toBe(17_000);
  expect(r.via.category).toBe('route_via');
  expect(r.note).toBe('Lowest estimated fuel: 17.0 km (≈1.36 L) instead of 23.0 km (≈1.84 L) on the fastest route, 3 min longer.');
  // A shorter road that misses the deadline is not taken.
  const late = await lowestEnergyRoute({ maps, origin: HOME, dest: DEST, fastest, arriveByOk: () => false });
  expect(late.via).toBe(null);
  expect(late.note).toMatch(/would miss your deadline/);
});

const planTo = (maps, prefs, message = 'Take me to the airport') => {
  const model = createScriptedAdapter([
    { tool: 'geocode_place', args: { query: 'Airport' } },
    { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'dest', stops: [], arriveByLocalTime: null, maxDetourMin: null, budgetCad: null, objective: 'fastest', summary: 'Route ready.' } },
  ]);
  return runAgent({ model, maps, user: { id: 'u1' }, prefs, message, location: HOME, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500 });
};

test('saved default "lowest energy" changes the route even though the model asked for "fastest"', async () => {
  const r = await planTo(twoRoads(), { default_objective: 'lowest_energy' });
  expect(r.status).toBe('proposed');
  expect(r.goal).toEqual({ objective: 'lowest_energy', source: 'saved', label: 'Lowest estimated energy/fuel' });
  expect(r.route.distanceM).toBe(17_000);
  expect(r.explanation[0]).toMatch(/^Route goal: Lowest estimated energy\/fuel \(your saved preference\)/);
  expect(r.explanation[1]).toMatch(/^Lowest estimated fuel: 17\.0 km instead of 23\.0 km/);
});

test('saved default "fastest" keeps the fastest road and says so', async () => {
  const r = await planTo(twoRoads(), { default_objective: 'fastest' });
  expect(r.route.distanceM).toBe(23_000);
  expect(r.explanation[0]).toMatch(/^Route goal: Fastest \(your saved preference\)/);
});

test('"accessible" reports what is known about the destination ("not reported" is not "no")', async () => {
  const r = await planTo(twoRoads(), { default_objective: 'accessible' });
  expect(r.constraints).toContainEqual(expect.objectContaining({ constraint: 'Airport accessible parking', status: 'unknown' }));
});

describe('required or optional stop, from the user\'s words', () => {
  const p = priorityFromWords;
  test('"if possible" makes only its own stop optional', () => {
    const t = ['Take me to Avalon Mall, get gas, and coffee if possible'];
    expect(p('gas_station', t)).toBe('must');
    expect(p('cafe', t)).toBe('prefer');
    expect(p('pharmacy', t)).toBe(null);                                  // not mentioned: the model's choice stays
    expect(p('cafe', ['coffee if there is time', 'actually I need coffee'])).toBe('must'); // newest message wins
  });
});

test('"fewest stops" keeps a stop the user required even when the model marked it optional', async () => {
  const GAS = { placeId: 'g1', name: 'Gas One', lat: 47.501, lng: -52.80, types: ['gas_station'], source: 'simulated' };
  const CAFE = { placeId: 'c1', name: 'Cafe One', lat: 47.501, lng: -52.79, types: ['cafe'], source: 'simulated' };
  const maps = { ...twoRoads(), async searchNearby({ category }) { return [GAS, CAFE].filter((p) => p.types.includes(category)).map((p) => ({ ...p, distanceM: 1000 })); } };
  const model = createScriptedAdapter([
    { tool: 'geocode_place', args: { query: 'Airport' } },
    { tool: 'optimize_stops', args: { originPlaceId: 'current_location', destinationPlaceId: 'dest', keepOrder: false, objective: 'fastest', arriveByLocalTime: null, maxDetourMin: null, budgetCad: null,
      stops: [{ category: 'gas_station', priority: 'prefer', requireAccessibleParking: false, fuelType: null, dwellMin: null }, { category: 'cafe', priority: 'prefer', requireAccessibleParking: false, fuelType: null, dwellMin: null }] } },
    { content: 'done' },
  ]);
  await runAgent({ model, maps, user: { id: 'u1' }, prefs: { default_objective: 'fewest_stops' }, message: 'Take me to the airport, get gas, and coffee if possible', location: HOME, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500 });
  const out = JSON.parse(model.calls.at(-1).filter((m) => m.role === 'tool').at(-1).content);
  expect(out.recommendedStops.map((s) => s.name)).toEqual(['Gas One']);
});
