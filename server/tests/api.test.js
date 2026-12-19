// Integration tests: real Express app + real PostgreSQL + simulated maps provider.
// Requires DATABASE_URL (see README). Run: npm test
import crypto from 'node:crypto';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MAPS_PROVIDER = 'mock';

const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db/pool.js');
const app = createApp();

let token, otherToken;
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });
const email = `test-${crypto.randomUUID()}@hariat.test`;

beforeAll(async () => {
  token = (await request(app).post('/api/auth/dev-login').send({ email })).body.token;
  otherToken = (await request(app).post('/api/auth/dev-login').send({ email: `other-${email}` })).body.token;
});
afterAll(async () => {
  await request(app).delete('/api/me').set(auth());
  await request(app).delete('/api/me').set(auth(otherToken));
  await pool.end();
});

const avalon = { placeId: 'mock-avalon-mall', label: 'Avalon Mall', lat: 47.5617, lng: -52.7510 };
const origin = { label: 'Current location', lat: 47.5750, lng: -52.7300 };
const gas = { placeId: 'mock-gas-kenmount', label: 'Kenmount Fuel', lat: 47.5590, lng: -52.7580, category: 'gas_station', dwellMin: 5 };

describe('auth', () => {
  test('rejects requests without a token', async () => {
    const r = await request(app).get('/api/trips');
    expect(r.status).toBe(401);
  });
  test('rejects a forged token', async () => {
    const r = await request(app).get('/api/trips').set(auth('not-a-real-token'));
    expect(r.status).toBe(401);
  });
});

describe('places', () => {
  test('ambiguous "mall" returns multiple verified candidates, flagged ambiguous', async () => {
    const r = await request(app).post('/api/places/geocode').set(auth()).send({ text: 'mall' });
    expect(r.status).toBe(200);
    expect(r.body.ambiguous).toBe(true);
    expect(r.body.candidates.length).toBeGreaterThan(1);
    r.body.candidates.forEach((c) => expect(c.source).toBe('simulated'));
  });
  test('unknown place returns no candidates (never fabricated)', async () => {
    const r = await request(app).post('/api/places/geocode').set(auth()).send({ text: 'Fake Street 999 Atlantis' });
    expect(r.body.candidates).toEqual([]);
  });
  test('validation rejects bad input', async () => {
    const r = await request(app).post('/api/places/geocode').set(auth()).send({ text: 'x', near: { lat: 999, lng: 0 } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('BAD_REQUEST');
  });
  test('category not on allow-list is rejected', async () => {
    const r = await request(app).post('/api/places/nearby').set(auth()).send({ category: 'casino', near: origin });
    expect(r.status).toBe(400);
  });
});

describe('routes & trips', () => {
  test('multi-stop route with infeasible deadline', async () => {
    const r = await request(app).post('/api/routes').set(auth()).send({
      origin, destination: avalon, waypoints: [gas],
      departAt: '2030-01-01T15:00:00Z', arriveBy: '2030-01-01T15:03:00Z',
    });
    expect(r.status).toBe(200);
    expect(r.body.route.legs).toHaveLength(2);
    expect(r.body.feasibility.feasible).toBe(false);
  });

  test('create trip is idempotent; history list; ownership enforced; delete', async () => {
    const key = crypto.randomUUID();
    const body = { origin, destination: avalon, waypoints: [gas] };
    const a = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', key).send(body);
    expect(a.status).toBe(201);
    expect(a.body.trip.stops).toHaveLength(3);
    expect(a.body.trip.stops[0].source).toBe('user');        // manual origin
    expect(a.body.trip.stops[2].source).toBe('simulated');   // mock provider

    const b = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', key).send(body);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(b.body.trip.id).toBe(a.body.trip.id);

    const c = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', key).send({ ...body, waypoints: [] });
    expect(c.status).toBe(409);

    const list = await request(app).get('/api/trips').set(auth());
    expect(list.body.trips.map((t) => t.id)).toContain(a.body.trip.id);

    const stolen = await request(app).delete(`/api/trips/${a.body.trip.id}`).set(auth(otherToken));
    expect(stolen.status).toBe(404);

    const del = await request(app).delete(`/api/trips/${a.body.trip.id}`).set(auth());
    expect(del.status).toBe(204);
  });

  test('trip creation requires Idempotency-Key', async () => {
    const r = await request(app).post('/api/trips').set(auth()).send({ origin, destination: avalon });
    expect(r.status).toBe(400);
  });

  test('routing provider outage returns a clear 502', async () => {
    process.env.MOCK_FAIL = 'route';
    const r = await request(app).post('/api/routes').set(auth()).send({ origin, destination: avalon });
    delete process.env.MOCK_FAIL;
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('UPSTREAM_ERROR');
  });
});

describe('preferences', () => {
  test('set, inspect, delete', async () => {
    await request(app).put('/api/preferences/avoid_tolls').set(auth()).send({ value: true }).expect(200);
    const g = await request(app).get('/api/preferences').set(auth());
    expect(g.body.preferences).toEqual([expect.objectContaining({ key: 'avoid_tolls', value: true })]);
    await request(app).delete('/api/preferences/avoid_tolls').set(auth()).expect(204);
    const g2 = await request(app).get('/api/preferences').set(auth());
    expect(g2.body.preferences).toEqual([]);
  });
  test('unknown preference key is rejected (no sensitive-trait storage)', async () => {
    await request(app).put('/api/preferences/religion').set(auth()).send({ value: 'x' }).expect(400);
  });
});
