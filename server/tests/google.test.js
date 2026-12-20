// Google adapter contract test with a stubbed fetch (no network, no key needed).
import { createGoogleAdapter } from '../src/adapters/maps/google.js';

const calls = [];
const place = (id, name, lat, lng, extra = {}) => ({ id, displayName: { text: name }, formattedAddress: `${name}, St. John's`, location: { latitude: lat, longitude: lng }, types: ['gas_station'], ...extra });
global.fetch = async (url, opts) => {
  calls.push({ url, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
  const json = url.includes('searchText') ? { places: [place('g-avalon', 'Avalon Mall', 47.5617, -52.751, { types: ['shopping_mall'] })] }
    : url.includes('searchNearby') ? { places: [place('g-far', 'Far Gas', 47.60, -52.80), place('g-near', 'Near Gas', 47.576, -52.731)] }
    : { routes: [{ duration: '754s', staticDuration: '690s', distanceMeters: 6123, polyline: { encodedPolyline: '_p~iF~ps|U' }, legs: [{ duration: '300s', distanceMeters: 2500 }, { duration: '454s', distanceMeters: 3623 }] }] };
  return { ok: true, status: 200, json: async () => json };
};

const g = createGoogleAdapter({ apiKey: 'test-key' });
const here = { placeId: 'current_location', lat: 47.575, lng: -52.73, source: 'user' };

test('text search: Places API (New), key in header, field mask, location bias; normalized result', async () => {
  const [p] = await g.geocode('Avalon Mall', here);
  const c = calls.at(-1);
  expect(c.url).toBe('https://places.googleapis.com/v1/places:searchText');
  expect(c.headers['X-Goog-Api-Key']).toBe('test-key');
  expect(c.headers['X-Goog-FieldMask']).toMatch(/places\.id/);
  expect(c.body).toMatchObject({ textQuery: 'Avalon Mall', locationBias: { circle: { center: { latitude: 47.575, longitude: -52.73 } } } });
  expect(p).toMatchObject({ provider: 'google', placeId: 'g-avalon', name: 'Avalon Mall', lat: 47.5617, source: 'provider' });
});

test('nearby search: primary types + circle; results sorted by distance', async () => {
  const r = await g.searchNearby({ category: 'gas_station', near: here, radiusM: 5000, limit: 3 });
  expect(calls.at(-1).body).toMatchObject({ includedPrimaryTypes: ['gas_station'], maxResultCount: 3, locationRestriction: { circle: { radius: 5000 } } });
  expect(calls.at(-1).body.includedTypes).toBeUndefined();
  expect(r.map((x) => x.name)).toEqual(['Near Gas', 'Far Gas']);
  expect(r[0].distanceM).toBeLessThan(200);
});

test('nearby search: a coffee stop must mainly be a cafe or coffee shop; falls back to secondary types only when none', async () => {
  const real = global.fetch;
  const bodies = [];
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body); bodies.push(body);
    const places = body.includedPrimaryTypes ? [] : [place('g-cafe', 'Corner Cafe', 47.576, -52.731, { types: ['cafe'] })];
    return { ok: true, status: 200, json: async () => ({ places }) };
  };
  try {
    const r = await g.searchNearby({ category: 'cafe', near: here });
    expect(bodies[0].includedPrimaryTypes).toEqual(['cafe', 'coffee_shop']);
    expect(bodies[1].includedTypes).toEqual(['cafe']);
    expect(r.map((x) => x.name)).toEqual(['Corner Cafe']);
  } finally { global.fetch = real; }
});

test('routes: a zero-length route or leg (Google omits distanceMeters) is 0 m, not malformed', async () => {
  const real = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ routes: [{ duration: '0s', polyline: { encodedPolyline: '_p~iF~ps|U' }, legs: [{ duration: '0s' }] }] }) });
  try {
    const r = await g.computeRoute({ origin: here, destination: here });
    expect(r).toMatchObject({ distanceM: 0, durationS: 0, legs: [{ distanceM: 0, durationS: 0 }] });
  } finally { global.fetch = real; }
});

test('routes: current location sent as coordinates, Google places by placeId; durations parsed', async () => {
  const r = await g.computeRoute({ origin: here, destination: { placeId: 'g-avalon', provider: 'google', lat: 47.56, lng: -52.75 }, waypoints: [{ placeId: 'g-near', provider: 'google', lat: 1, lng: 1 }], avoidTolls: true, avoidHighways: true });
  const c = calls.at(-1);
  expect(c.url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
  expect(c.body.origin).toEqual({ location: { latLng: { latitude: 47.575, longitude: -52.73 } } });
  expect(c.body.destination).toEqual({ placeId: 'g-avalon' });
  expect(c.body.intermediates).toEqual([{ placeId: 'g-near' }]);
  expect(c.body).toMatchObject({ travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', routeModifiers: { avoidTolls: true, avoidHighways: true } });
  expect(r).toMatchObject({ provider: 'google', source: 'provider', trafficAware: true, distanceM: 6123, durationS: 754, staticDurationS: 690 });
  expect(r.legs).toEqual([{ distanceM: 2500, durationS: 300 }, { distanceM: 3623, durationS: 454 }]);
});

test('provider HTTP error becomes a clear 502 for the app', async () => {
  const saved = global.fetch;
  global.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await expect(g.geocode('x y')).rejects.toMatchObject({ status: 502, message: 'Maps provider error (403)' });
  global.fetch = saved;
});

test('opening hours, fuel types and EV connectors are normalized from Google fields', async () => {
  const saved = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ places: [{
    id: 'g1', displayName: { text: 'Esso' }, location: { latitude: 47.57, longitude: -52.73 }, types: ['gas_station'],
    regularOpeningHours: { periods: [{ open: { day: 0, hour: 0, minute: 0 } }] },
    fuelOptions: { fuelPrices: [{ type: 'REGULAR_UNLEADED' }, { type: 'DIESEL' }, { type: 'PREMIUM' }] },
    evChargeOptions: { connectorAggregation: [{ type: 'EV_CONNECTOR_TYPE_CCS_COMBO_1' }] },
  }] }) });
  const [p] = await g.searchNearby({ category: 'gas_station', near: here });
  global.fetch = saved;
  expect(p.openingHours).toEqual({ periods: [{ open: { day: 0, hour: 0, minute: 0 } }] });
  expect(p.fuelTypes).toEqual(['regular', 'diesel', 'premium']);
  expect(p.evConnectors).toEqual(['ccs_combo_1']);
});
