// Integration (real PostgreSQL): state that must survive a server restart, and provider data cached in the DB.
// A "restart" is simulated by wiping the in-memory caches; everything must come back from the database.
import crypto from 'node:crypto';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MAPS_PROVIDER = 'mock';
process.env.OPENAI_API_KEY = '';
process.env.WEATHER_PROVIDER = 'off';
process.env.FUEL_PRICE_PROVIDER = 'off';

const { createApp } = await import('../src/app.js');
const { pool, query } = await import('../src/db/pool.js');
const { _test: orchestratorMemory } = await import('../src/ai/orchestrator.js');
const { _test: eventMemory } = await import('../src/services/disruptions.js');
const { createFuelPriceService } = await import('../src/services/fuelPrices.js');
const { createRoadEvents } = await import('../src/services/roadEvents.js');
const { encodePolyline } = await import('../src/lib/geo.js');

const app = createApp();
const email = `persist-${crypto.randomUUID()}@hariat.test`;
let token, userId;
const auth = () => ({ Authorization: `Bearer ${token}` });
const RUN = crypto.randomUUID().slice(0, 8);
const TEST_REGION = `test-region-${RUN}`, FUEL_KEY = `statcan-test-${RUN}`, ROAD_KEY = `nl511-test-${RUN}`, ROAD_PROVIDER = `Test 511 ${RUN}`;
const HERE = { lat: 47.5750, lng: -52.7300 };

/** Simulate a server restart: forget everything kept in memory. */
function restart() {
  orchestratorMemory.conversations.clear();
  eventMemory.feeds.clear();
  eventMemory.loaded.clear();
}

beforeAll(async () => {
  const r = await request(app).post('/api/auth/dev-login').send({ email });
  token = r.body.token;
  userId = (await request(app).get('/api/me').set(auth())).body.user?.id ?? (await query('SELECT id FROM users WHERE email=$1', [email])).rows[0].id;
});
afterAll(async () => {
  await request(app).delete('/api/me').set(auth());
  await query('DELETE FROM fuel_prices WHERE region = $1', [TEST_REGION]);
  await query('DELETE FROM disruption_events WHERE provider = $1', [ROAD_PROVIDER]);
  await query('DELETE FROM provider_fetches WHERE provider = ANY($1)', [[FUEL_KEY, ROAD_KEY]]);
  await pool.end();
});

describe('survives a server restart', () => {
  test('a plan waiting for Confirm can still be confirmed after a restart; the stored position is coarse', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const model = createScriptedAdapter([
      { tool: 'geocode_place', args: { query: 'Avalon Mall' } },
      { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'To Avalon Mall.' } },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);

    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Take me to Avalon Mall', location: { lat: 47.575123, lng: -52.730987 } });
    expect(plan.body.status).toBe('proposed');

    const { rows: [saved] } = await query('SELECT state FROM agent_conversations WHERE id = $1', [plan.body.conversationId]);
    const here = saved.state.places.find(([k]) => k === 'current_location')[1];
    expect([here.lat, here.lng]).toEqual([47.575, -52.731]); // ~100 m, not the exact position

    restart();
    const c = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ conversationId: plan.body.conversationId });
    expect(c.status).toBe(201);
    expect(c.body.trip.stops.at(-1).label).toBe('Avalon Mall');
  });

  test('simulated and reported disruption events are still there after a restart, with their source', async () => {
    const polyline = encodePolyline([HERE, { lat: 47.5617, lng: -52.751 }]);
    const sim = await request(app).post('/api/disruptions/simulate').set(auth()).send({ type: 'road_closure', position: HERE, polyline });
    const rep = await request(app).post('/api/disruptions/report').set(auth()).send({ type: 'congestion', location: HERE, note: 'Busy' });
    expect(sim.status).toBe(201);
    restart();
    const list = await request(app).get('/api/disruptions').set(auth());
    expect(list.body.events.map((e) => [e.id, e.source, e.verified]).sort()).toEqual([[sim.body.event.id, 'simulated', false], [rep.body.event.id, 'user', false]].sort());
    const ahead = await request(app).post('/api/navigation/update').set(auth()).send({ position: HERE, polyline, routeDurationS: 300 });
    expect(ahead.body.disruptionsAhead).toContainEqual(expect.objectContaining({ id: sim.body.event.id, source: 'simulated', verified: false }));
    expect(ahead.body.roadEvents).toMatchObject({ status: 'off' }); // no 511 key in tests: says real closures are not connected
    await request(app).delete('/api/disruptions').set(auth());
    restart();
    expect((await request(app).get('/api/disruptions').set(auth())).body.events).toEqual([]);
  });
});

describe('fuel prices cached in PostgreSQL (provider mocked)', () => {
  const day = (d) => () => new Date(`2026-12-${d}T12:00:00Z`);
  let calls = 0;
  const provider = { latest: async () => { calls++; return [{ fuelType: 'regular', centsPerLitre: 177.3, period: '2026-11-01', releasedAt: '2026-12-14T11:30:00.000Z', sourceRef: 'StatCan 18-10-0001-01, vector v735082' }]; } };

  test('first use fetches and stores; later uses read the DB (one provider call a day)', async () => {
    const fuel = createFuelPriceService({ provider, region: TEST_REGION, fetchKey: FUEL_KEY, now: day(19) });
    const p1 = await fuel.priceFor({ userId, fuelType: 'regular', near: HERE });
    const p2 = await fuel.priceFor({ userId, fuelType: 'regular', near: HERE });
    expect(calls).toBe(1);
    expect(p1).toEqual(p2);
    expect(p1).toMatchObject({ status: 'known', centsPerLitre: 177.3, source: 'statcan', verified: true, period: '2026-11', asOf: '2026-12-14T11:30:00.000Z', sourceUrl: expect.stringContaining('statcan.gc.ca') });
  });
  test('provider down later: the stored price is still used (with its date)', async () => {
    const fuel = createFuelPriceService({ provider: { latest: async () => { throw new Error('offline'); } }, region: TEST_REGION, fetchKey: FUEL_KEY, now: day(21) });
    expect(await fuel.priceFor({ userId, fuelType: 'regular' })).toMatchObject({ status: 'known', centsPerLitre: 177.3, period: '2026-11' });
  });
  test('no data at all -> "unknown" with a reason (never a guess)', async () => {
    const fuel = createFuelPriceService({ provider: { latest: async () => { throw new Error('offline'); } }, region: `${TEST_REGION}-empty`, fetchKey: `${FUEL_KEY}-empty`, now: day(19) });
    expect(await fuel.priceFor({ userId, fuelType: 'regular' })).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/Enter the price/) });
    expect(await fuel.priceFor({ userId, fuelType: 'lpg' })).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/No published price for lpg/) });
    expect(await fuel.priceFor({ userId, fuelType: 'regular', near: { lat: 45.5, lng: -73.6 } })).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/elsewhere/) });
    await query('DELETE FROM provider_fetches WHERE provider = $1', [`${FUEL_KEY}-empty`]);
  });
  test('provider off: no call and no "failed" marker (a later real provider is not blocked)', async () => {
    const fuel = createFuelPriceService({ provider: null, region: `${TEST_REGION}-off`, fetchKey: `${FUEL_KEY}-off` });
    expect(await fuel.priceFor({ userId, fuelType: 'regular' })).toMatchObject({ status: 'unknown' });
    expect((await query('SELECT 1 FROM provider_fetches WHERE provider = $1', [`${FUEL_KEY}-off`])).rows).toEqual([]);
  });
  test('after a failed fetch it retries in an hour, not a day', async () => {
    const key = `${FUEL_KEY}-retry`, region = `${TEST_REGION}-retry`;
    let calls = 0;
    const flaky = { latest: async () => { calls++; if (calls === 1) throw new Error('timeout'); return [{ fuelType: 'regular', centsPerLitre: 170, period: '2026-11-01', releasedAt: null, sourceRef: 'x' }]; } };
    const at = (iso) => createFuelPriceService({ provider: flaky, region, fetchKey: key, now: () => new Date(iso) });
    expect((await at('2026-12-19T12:00:00Z').priceFor({ userId, fuelType: 'regular' })).status).toBe('unknown');
    await at('2026-12-19T12:30:00Z').priceFor({ userId, fuelType: 'regular' });
    expect(calls).toBe(1);
    expect((await at('2026-12-19T13:05:00Z').priceFor({ userId, fuelType: 'regular' })).centsPerLitre).toBe(170);
    expect(calls).toBe(2);
    await query('DELETE FROM fuel_prices WHERE region = $1', [region]);
    await query('DELETE FROM provider_fetches WHERE provider = $1', [key]);
  });
  test('a price the user enters is used for them only, labelled unverified', async () => {
    const put = await request(app).put('/api/fuel-prices').set(auth()).send({ fuelType: 'premium', centsPerLitre: 189.9 });
    expect(put.body.price).toMatchObject({ status: 'known', centsPerLitre: 189.9, source: 'user', verified: false, sourceLabel: 'Entered by you (unverified)' });
    const bad = await request(app).put('/api/fuel-prices').set(auth()).send({ fuelType: 'premium', centsPerLitre: 5 });
    expect(bad.status).toBe(400);
    await request(app).delete('/api/fuel-prices').set(auth());
    const after = await request(app).get('/api/fuel-prices?fuelType=premium').set(auth());
    expect(after.body.price.source).not.toBe('user');
  });
  test('manual route preview includes the cost estimate (unknown until consumption is set)', async () => {
    const r1 = await request(app).post('/api/routes').set(auth()).send({ origin: { label: 'Here', ...HERE }, destination: { placeId: 'mock-avalon-mall', label: 'Avalon Mall', lat: 47.5617, lng: -52.751 } });
    expect(r1.body.cost).toMatchObject({ status: 'unknown', missing: expect.arrayContaining(['fuel_consumption']) });
    expect((await request(app).put('/api/preferences/fuel_consumption_l_per_100km').set(auth()).send({ value: 99 })).status).toBe(400);
    expect((await request(app).put('/api/preferences/fuel_consumption_l_per_100km').set(auth()).send({ value: 8.5 })).status).toBe(200);
    await request(app).put('/api/fuel-prices').set(auth()).send({ fuelType: 'regular', centsPerLitre: 160 });
    const r2 = await request(app).post('/api/routes').set(auth()).send({ origin: { label: 'Here', ...HERE }, destination: { placeId: 'mock-avalon-mall', label: 'Avalon Mall', lat: 47.5617, lng: -52.751 } });
    expect(r2.body.cost).toMatchObject({ status: 'estimated', consumption: { lPer100km: 8.5 }, price: { source: 'user', centsPerLitre: 160 } });
    expect(r2.body.cost.fuelCostCad).toBeCloseTo(Math.round(r2.body.route.distanceM / 1000 * 0.085 * 160) / 100, 2);
  });
});

describe('real road events (511 NL) cached in PostgreSQL (provider mocked)', () => {
  test('events are stored once, served from the DB, labelled provider/verified, and dropped when the provider stops listing them', async () => {
    let list = [{ providerRef: 'R1', type: 'road_closure', blocking: true, title: 'Road closed: Route 1', lat: 47.55, lng: -52.75, note: 'Collision', reportedAt: '2026-12-19T11:00:00.000Z', endsAt: null }];
    let calls = 0;
    const provider = { enabled: true, events: async () => { calls++; return list; } };
    let t = new Date('2026-12-19T12:00:00Z');
    const road = createRoadEvents({ provider, providerName: ROAD_PROVIDER, fetchKey: ROAD_KEY, now: () => t });
    const a = await road.current();
    await road.current();
    expect(calls).toBe(1); // cached for 2 minutes
    expect(a).toMatchObject({ status: 'live', provider: ROAD_PROVIDER });
    expect(a.events).toEqual([expect.objectContaining({ title: 'Road closed: Route 1', blocking: true, source: 'provider', verified: true, provider: ROAD_PROVIDER })]);

    t = new Date('2026-12-19T12:03:00Z'); list = [];
    expect((await road.current()).events).toEqual([]); // cleared by the provider

    t = new Date('2026-12-19T12:06:00Z');
    list = [{ ...list[0] ?? {}, providerRef: 'R2', type: 'roadwork', blocking: false, title: 'Roadwork: Kenmount Rd', lat: 47.56, lng: -52.76, note: null, reportedAt: '2026-12-19T12:05:00.000Z', endsAt: null }];
    await road.current();
    const down = createRoadEvents({ provider: { enabled: true, events: async () => { throw new Error('offline'); } }, providerName: ROAD_PROVIDER, fetchKey: ROAD_KEY, now: () => new Date('2026-12-19T12:10:00Z') });
    const cached = await down.current();
    expect(cached.status).toBe('cached'); // provider down: last known events, labelled as such
    expect(cached.events.map((e) => e.title)).toEqual(['Roadwork: Kenmount Rd']);
  });
});
