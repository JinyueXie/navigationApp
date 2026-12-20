// Capability B: fuel cost / budget (deterministic, sourced prices) and scenic routing (OSM features, real alternative
// routes). Unit level: mocked fetch, scripted model, simulated maps. No network, no DB.
import { createStatCan } from '../src/adapters/fuel/statcan.js';
import { createNl511 } from '../src/adapters/traffic/nl511.js';
import { createOpen511, OPEN511_BASE } from '../src/adapters/traffic/open511.js';
import { createRoadEvents } from '../src/services/roadEvents.js';
import { estimateTripCost } from '../src/services/fuelPrices.js';
import { indexFeatures, planScenic, scoreRoute, resample, viaCandidates } from '../src/services/scenic.js';
import { runAgent, LIMITS } from '../src/ai/orchestrator.js';
import { createScriptedAdapter } from '../src/ai/modelAdapter.js';
import { createMockAdapter } from '../src/adapters/maps/mock.js';
import { decodePolyline } from '../src/lib/geo.js';

LIMITS.retryBaseMs = 1;
const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const HERE = { lat: 47.5750, lng: -52.7300 };
const AVALON = { lat: 47.5617, lng: -52.7510 };
const NOW = new Date('2026-12-19T12:00:00Z');
const STATCAN_PRICE = { status: 'known', fuelType: 'regular', centsPerLitre: 177.3, source: 'statcan', verified: true, sourceLabel: 'Statistics Canada 18-10-0001-01 (monthly average, St. John\'s, NL)', period: '2026-11', asOf: '2026-12-14T11:30:00.000Z' };

describe('Statistics Canada fuel prices (mocked fetch)', () => {
  const point = (vectorId, refPer, value) => ({ status: 'SUCCESS', object: { vectorId, vectorDataPoint: [{ refPer, value, releaseTime: '2026-12-14T08:30' }] } });
  test('parses the St. John\'s monthly prices per fuel type with period, release date and vector', async () => {
    let sent;
    const statcan = createStatCan({ fetchImpl: (url, opts) => { sent = JSON.parse(opts.body); return json([point(735082, '2026-11-01', 177.3), point(735100, '2026-11-01', 183.4), point(65584802, '2026-11-01', 249.4)]); } });
    const prices = await statcan.latest();
    expect(sent.map((s) => s.coordinate)).toEqual(['2.2.0.0.0.0.0.0.0.0', '2.4.0.0.0.0.0.0.0.0', '2.6.0.0.0.0.0.0.0.0']); // St. John's × regular/premium/diesel
    expect(prices[0]).toMatchObject({ fuelType: 'regular', centsPerLitre: 177.3, period: '2026-11-01', sourceRef: 'StatCan 18-10-0001-01, vector v735082' });
    expect(prices.map((p) => p.fuelType)).toEqual(['regular', 'premium', 'diesel']);
  });
  test('bad values are dropped; nothing usable or HTTP errors throw (the service then uses the cache or "unknown")', async () => {
    await expect(createStatCan({ fetchImpl: () => json([{ status: 'FAILED' }]) }).latest()).rejects.toThrow(/no prices/);
    await expect(createStatCan({ fetchImpl: () => json({}, 503) }).latest()).rejects.toThrow(/HTTP 503/);
    const one = await createStatCan({ fetchImpl: () => json([point(1, '2026-11-01', -5), point(2, '2026-11-01', 180), point(3, '2026-11-01', 'x')]) }).latest();
    expect(one).toEqual([expect.objectContaining({ fuelType: 'premium', centsPerLitre: 180 })]);
  });
});

describe('fuel cost estimate (deterministic, never by the AI)', () => {
  test('distance × consumption × price, rounded to cents, with the formula and source shown', () => {
    const c = estimateTripCost({ distanceM: 10_000, price: { ...STATCAN_PRICE, centsPerLitre: 150 }, consumptionLPer100: 8, budgetCad: 2 });
    expect(c).toMatchObject({ status: 'estimated', litres: 0.8, fuelCostCad: 1.2, withinBudget: true, formula: '10 km × 8 L/100 km × 150¢/L', notIncluded: ['tolls', 'parking'] });
    expect(c.price.source).toBe('statcan');
    expect(estimateTripCost({ distanceM: 10_000, price: { ...STATCAN_PRICE, centsPerLitre: 150 }, consumptionLPer100: 8, budgetCad: 1 }).withinBudget).toBe(false);
  });
  test('missing price or consumption -> "unknown" with what is missing (never a guess)', () => {
    const noPrice = estimateTripCost({ distanceM: 5000, price: { status: 'unknown', reason: 'No published price for lpg.' }, consumptionLPer100: 8, budgetCad: 5 });
    expect(noPrice).toMatchObject({ status: 'unknown', missing: ['fuel_price'], fuelCostCad: null, withinBudget: null, note: 'No published price for lpg.' });
    const noCons = estimateTripCost({ distanceM: 5000, price: STATCAN_PRICE, consumptionLPer100: null });
    expect(noCons).toMatchObject({ status: 'unknown', missing: ['fuel_consumption'] });
  });
});

describe('511 NL Open511 OGC API, keyless (mocked fetch, shapes from a real response)', () => {
  const feature = (id, props, geometry = { type: 'Point', coordinates: [-52.75, 47.55] }) => ({ type: 'Feature', id, geometry, properties: { Id: id, ...props } });
  const page = (features, next) => ({ type: 'FeatureCollection', numberMatched: features.length, numberReturned: features.length, features, links: next ? [{ rel: 'next', type: 'application/geo+json', href: next }] : [] });

  test('maps closures, roadwork and incidents; skips truck weight limits; "1969" end date = none', async () => {
    const feed = createOpen511({ fetchImpl: (url) => {
      expect(url).toContain('/collections/nfld_open511_events/items?f=json');
      return json(page([
        feature(10, { Event_Type: 'closures', Full_Closure: 'Y', Roadway_Name: 'Topsail Rd', Direction_Of_Travel: 'Both', Description: 'Water main break.\r\n', Lanes_Affected: 'No Data', Last_Updated: '2026-12-19T10:00:00-03:30', Planned_End_Date: '2026-12-20T18:00:00-03:30' }),
        feature(11, { Event_Type: 'roadwork', Full_Closure: 'N', Roadway_Name: 'HWY-1', Direction_Of_Travel: 'Eastbound', Lanes_Affected: 'One lane closed', Reported: '2026-12-18T08:00:00-03:30', Planned_End_Date: '1969-12-31T20:30:00-03:30' }),
        feature(12, { Event_Type: 'accidentsAndIncidents', Full_Closure: 'N', Roadway_Name: 'Kenmount Rd' }),
        feature(2, { Event_Type: 'restrictionClass', Event_Sub_Type: 'BridgeRestriction', Full_Closure: 'N', Roadway_Name: 'HWY-90' }),
        feature(13, { Event_Type: 'roadwork', Full_Closure: 'N' }, null),
      ]));
    } });
    const ev = await feed.events();
    expect(ev.map((e) => e.providerRef)).toEqual(['10', '11', '12']);
    expect(ev[0]).toMatchObject({ type: 'road_closure', blocking: true, title: 'Road closed: Topsail Rd Both', note: 'Water main break.', reportedAt: '2026-12-19T13:30:00.000Z', endsAt: '2026-12-20T21:30:00.000Z', radiusM: null });
    expect(ev[1]).toMatchObject({ type: 'roadwork', blocking: false, title: 'Roadwork: HWY-1 Eastbound', note: 'One lane closed', endsAt: null });
    expect(ev[2]).toMatchObject({ type: 'incident', title: 'Incident: Kenmount Rd' });
    expect(feed.enabled).toBe(true); // keyless
  });
  test('a line event becomes its middle point with a radius covering it; follows "next" pages on the same server only', async () => {
    const urls = [];
    const line = { type: 'LineString', coordinates: [[-52.80, 47.55], [-52.78, 47.55], [-52.76, 47.55]] }; // ~3 km
    const feed = createOpen511({ fetchImpl: (url) => {
      urls.push(url);
      if (urls.length === 1) return json(page([feature(20, { Event_Type: 'roadwork', Full_Closure: 'N' }, line)], `${OPEN511_BASE}/collections/nfld_open511_events/items?f=json&offset=500`));
      return json(page([feature(21, { Event_Type: 'roadwork', Full_Closure: 'N' })], 'https://evil.example/items'));
    } });
    const ev = await feed.events();
    expect(urls).toHaveLength(2);
    expect(ev[0]).toMatchObject({ lat: 47.55, lng: -52.78 });
    expect(ev[0].radiusM).toBeGreaterThan(1400);
    expect(ev[0].radiusM).toBeLessThan(1700);
  });
  test('feed choice: no key -> keyless Open511; key -> keyed API; disabled -> "off" with the reason', async () => {
    const noDb = async () => { throw new Error('no db in this test'); };
    expect(createRoadEvents({ apiKey: '', query: noDb }).enabled).toBe(true);
    const off = await createRoadEvents({ apiKey: '', enabled: false, query: noDb }).current();
    expect(off).toMatchObject({ status: 'off', events: [] });
    expect(off.reason).toMatch(/not connected/);
  });
  test('errors throw (the service then serves the cached events, labelled "last known")', async () => {
    await expect(createOpen511({ fetchImpl: () => json({}, 502) }).events()).rejects.toThrow(/HTTP 502/);
    await expect(createOpen511({ fetchImpl: () => json({ hello: 1 }) }).events()).rejects.toThrow(/unexpected format/);
  });
});

describe('511 NL road events (mocked fetch)', () => {
  test('normalizes closures and roadwork; drops events without a valid position', async () => {
    const feed = createNl511({ apiKey: 'k', fetchImpl: (url) => {
      expect(url).toContain('key=k');
      return json([
        { ID: 'E1', RoadwayName: 'Route 1', DirectionOfTravel: 'Eastbound', EventType: 'closures', IsFullClosure: true, Latitude: 47.55, Longitude: -52.75, LastUpdated: 1766145600, Description: 'Collision', LanesAffected: 'All lanes closed' },
        { ID: 'E2', RoadwayName: 'Kenmount Rd', EventType: 'roadwork', IsFullClosure: false, Latitude: 47.56, Longitude: -52.76, Reported: 1766145600 },
        { ID: 'E3', EventType: 'closures', Latitude: null, Longitude: -52.7 },
      ]);
    } });
    const ev = await feed.events();
    expect(ev).toHaveLength(2);
    expect(ev[0]).toMatchObject({ providerRef: 'E1', type: 'road_closure', blocking: true, title: 'Road closed: Route 1 Eastbound', note: 'Collision · All lanes closed' });
    expect(ev[1]).toMatchObject({ type: 'roadwork', blocking: false, title: 'Roadwork: Kenmount Rd' });
  });
  test('keyed adapter without a key is disabled (the keyless Open511 feed is used instead)', () => {
    expect(createNl511({ apiKey: '' }).enabled).toBe(false);
  });
});

// ---------------- scenic ----------------
const maps = createMockAdapter();
const VIEWPOINT = { lat: 47.5815, lng: -52.7560 }; // about 1.5 km off the direct line
function scenicIndex() {
  // A coastline along HERE -> viewpoint -> Avalon, and a named lookout: the via route is scenic, the direct one is not.
  const coast = resample([HERE, VIEWPOINT, AVALON], 120).map((p) => ({ kind: 'coastline', name: null, lat: p.lat, lng: p.lng, osmRef: 'way/1' }));
  return indexFeatures([...coast, { kind: 'viewpoint', name: 'Test Lookout', ...VIEWPOINT, osmRef: 'node/9' }]);
}

describe('scenic routing (OSM features, real alternative routes)', () => {
  test('finds a DIFFERENT, more scenic route via a viewpoint within the extra-time limit', async () => {
    const index = scenicIndex();
    const fastest = await maps.computeRoute({ origin: HERE, destination: AVALON, waypoints: [] });
    const r = await planScenic({ index, maps, origin: HERE, dest: AVALON, waypoints: [], fastestRoute: fastest, maxExtraMin: 15 });
    expect(r.available).toBe(true);
    expect(r.via).toMatchObject({ name: 'Test Lookout', placeId: 'osm:node/9', category: 'scenic_via', provider: 'openstreetmap' });
    expect(r.route.polyline).not.toBe(fastest.polyline); // a real different road, not a relabel
    expect(r.chosen.share).toBeGreaterThan(r.fastest.share + 0.1);
    expect(r.chosen.extraMin).toBeLessThanOrEqual(15);
    expect(r.attribution).toMatch(/OpenStreetMap/);
  });
  test('no scenic feature near the route -> says so and keeps the fastest route', async () => {
    const far = indexFeatures([{ kind: 'viewpoint', name: 'Far Away', lat: 47.70, lng: -52.60, osmRef: 'node/1' }]);
    const fastest = await maps.computeRoute({ origin: HERE, destination: AVALON, waypoints: [] });
    const r = await planScenic({ index: far, maps, origin: HERE, dest: AVALON, waypoints: [], fastestRoute: fastest });
    expect(r).toMatchObject({ available: false, tried: 0 });
    expect(r.reason).toMatch(/No viewpoint, coastline or park/);
  });
  test('scenic options that cost too much time are refused, with the reason', async () => {
    const fastest = await maps.computeRoute({ origin: HERE, destination: AVALON, waypoints: [] });
    const r = await planScenic({ index: scenicIndex(), maps, origin: HERE, dest: AVALON, waypoints: [], fastestRoute: fastest, maxExtraMin: 0 });
    expect(r.available).toBe(false);
    expect(r.reason).toMatch(/adds more than 0 min/);
  });
  test('no imported data -> honest message', async () => {
    const r = await planScenic({ index: null, maps, origin: HERE, dest: AVALON, waypoints: [], fastestRoute: { polyline: '', durationS: 1 } });
    expect(r.reason).toMatch(/not loaded/);
  });
  test('scoring and candidates are deterministic', async () => {
    const index = scenicIndex();
    const fastest = await maps.computeRoute({ origin: HERE, destination: AVALON, waypoints: [] });
    expect(scoreRoute(index, fastest.polyline)).toEqual(scoreRoute(index, fastest.polyline));
    expect(viaCandidates(index, fastest.polyline).map((c) => c.name)).toContain('Test Lookout');
  });
});

describe('planner: budget and scenic in the proposed plan', () => {
  const propose = (extra) => ({ tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: null, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Plan.', ...extra } });
  const run = (script, extra = {}) => runAgent({
    model: createScriptedAdapter([{ tools: [{ tool: 'geocode_place', args: { query: 'Avalon Mall' } }, { tool: 'search_nearby_places', args: { nearPlaceId: 'current_location', searches: [{ category: 'gas_station', requireAccessibleParking: false }] } }] }, script]),
    maps, user: { id: 'u-b' }, prefs: {}, message: 'test', location: HERE, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500, ...extra,
  });

  test('budget met: the server computes the cost from the sourced price; the model only passed the budget', async () => {
    const r = await run(propose({ budgetCad: 50 }), { cost: { price: STATCAN_PRICE, consumptionLPer100: 9 } });
    expect(r.status).toBe('proposed');
    expect(r.cost).toMatchObject({ status: 'estimated', withinBudget: true, budgetCad: 50, price: { source: 'statcan', period: '2026-11' } });
    expect(r.cost.fuelCostCad).toBeCloseTo(Math.round(r.route.distanceM / 1000 * 0.09 * 177.3) / 100, 2);
    expect(r.constraints).toContainEqual(expect.objectContaining({ constraint: 'Fuel budget $50', status: 'met' }));
  });
  test('over budget: constraint violated and cheaper alternatives offered (skip a stop), computed on real routes', async () => {
    const r = await run(propose({ budgetCad: 0.5 }), { cost: { price: STATCAN_PRICE, consumptionLPer100: 9 } });
    expect(r.constraints).toContainEqual(expect.objectContaining({ constraint: 'Fuel budget $0.5', status: 'violated' }));
    expect(r.alternatives).toContainEqual(expect.objectContaining({ kind: 'skip_stop', skipPlaceId: 'mock-gas-kenmount', label: expect.stringMatching(/^Skip Kenmount Fuel .*: fuel about \$\d+\.\d\d/) }));
  });
  test('unknown price: budget status "unknown", nothing invented', async () => {
    const r = await run(propose({ budgetCad: 10 }), { cost: { price: { status: 'unknown', reason: 'No fuel price is available.' }, consumptionLPer100: 9 } });
    expect(r.cost).toMatchObject({ status: 'unknown', fuelCostCad: null, missing: ['fuel_price'] });
    expect(r.constraints).toContainEqual(expect.objectContaining({ constraint: 'Fuel budget $10', status: 'unknown' }));
  });
  test('scenic objective: the plan follows a real scenic route through a viewpoint and explains it', async () => {
    const r = await run(propose({ objective: 'scenic', stops: [] }), { scenic: scenicIndex() });
    expect(r.scenic).toMatchObject({ available: true, via: 'Test Lookout' });
    expect(r.plan.waypoints).toContainEqual(expect.objectContaining({ placeId: 'osm:node/9', category: 'scenic_via' }));
    expect(r.explanation[0]).toMatch(/^Route goal: Scenic/);
    expect(r.explanation[1]).toMatch(/^Scenic route via Test Lookout: \d+% of the drive/);
    const path = decodePolyline(r.route.polyline);
    expect(path.some((p) => Math.abs(p.lat - 47.5815) < 0.001 && Math.abs(p.lng + 52.756) < 0.001)).toBe(true);
  });
  test('scenic objective without a scenic option: says "No scenic alternative" and keeps the fastest route', async () => {
    const r = await run(propose({ objective: 'scenic', stops: [] }), { scenic: indexFeatures([{ kind: 'park', name: 'Far Park', lat: 47.75, lng: -52.6, osmRef: 'way/2' }]) });
    expect(r.scenic.available).toBe(false);
    expect(r.constraints).toContainEqual(expect.objectContaining({ constraint: 'Scenic route', status: 'violated' }));
    expect(r.plan.waypoints).toEqual([]);
  });
});
