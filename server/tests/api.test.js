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

describe('AI planner endpoints (scripted model, real DB)', () => {
  test('AI disabled -> fallback keeps the request', async () => {
    const r = await request(app).post('/api/agent/plan').set(auth()).send({ message: 'Take me to the mall', location: origin });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'fallback', reason: 'AI_DISABLED' });
  });

  test('plan -> confirm saves the trip, logs the run, links it, and records the agent as author', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const { query } = await import('../src/db/pool.js');

    const model = createScriptedAdapter([
      { tools: [{ tool: 'geocode_place', args: { query: 'Avalon Mall' } }, { tool: 'search_nearby_places', args: { nearPlaceId: 'current_location', searches: [{ category: 'gas_station', requireAccessibleParking: false }] } }] },
      { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: null, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Gas then mall.' } },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);

    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Avalon Mall, stop for gas. My email is a@b.com', location: origin, utcOffsetMin: -210 });
    expect(plan.body.status).toBe('proposed');

    const key = crypto.randomUUID();
    const c1 = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', key).send({ conversationId: plan.body.conversationId });
    expect(c1.status).toBe(201);
    expect(c1.body.trip.stops.map((s) => s.label)).toEqual(['Current location', 'Kenmount Fuel (simulated)', 'Avalon Mall']);
    const c2 = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', key).send({ conversationId: plan.body.conversationId });
    expect(c2.body.trip.id).toBe(c1.body.trip.id); // double-tap safe

    const { rows: [rev] } = await query('SELECT author FROM trip_revisions WHERE trip_id=$1', [c1.body.trip.id]);
    expect(rev.author).toBe('agent');
    const { rows: [runRow] } = await query('SELECT status, trip_id, request_redacted, steps FROM agent_runs WHERE trip_id=$1', [c1.body.trip.id]);
    expect(runRow).toMatchObject({ status: 'succeeded', steps: 3 });
    expect(runRow.request_redacted).toContain('[email]');
    expect(runRow.request_redacted).not.toContain('a@b.com');
  });
});

describe('live endpoints: ETA range and disruptions', () => {
  test('navigation update returns an ETA range and the disruption ahead; evaluate recommends a reroute', async () => {
    const { encodePolyline } = await import('../src/lib/geo.js');
    const polyline = encodePolyline([{ lat: 47.575, lng: -52.73 }, { lat: 47.5617, lng: -52.751 }]);
    const pos = { lat: 47.575, lng: -52.73 };
    const sim = await request(app).post('/api/disruptions/simulate').set(auth()).send({ type: 'road_closure', position: pos, polyline, aheadM: 800 });
    expect(sim.status).toBe(201);
    const u = await request(app).post('/api/navigation/update').set(auth()).send({ position: pos, polyline, routeDurationS: 300, utcOffsetMin: -210 });
    expect(u.body.etaRange).toMatchObject({ confidence: expect.any(String) });
    expect(new Date(u.body.etaRange.earliest) <= new Date(u.body.etaRange.latest)).toBe(true);
    expect(u.body.disruptionsAhead).toEqual([expect.objectContaining({ id: sim.body.event.id, source: 'simulated', blocking: true })]);
    const ev = await request(app).post(`/api/disruptions/${sim.body.event.id}/evaluate`).set(auth())
      .send({ position: pos, destination: { label: 'Avalon Mall', lat: 47.5617, lng: -52.751 }, polyline, routeDurationS: 300, remainingDriveS: 300 });
    expect(ev.status).toBe(200);
    expect(ev.body).toMatchObject({ reroute: true, evidence: { source: 'simulated' } });
    expect(ev.body.alternative.etaRange.model).toMatch(/Prototype/);
    // other users never see this user's events
    const other = await request(app).get('/api/disruptions').set(auth(otherToken));
    expect(other.body.events).toEqual([]);
  });

  test('manual route preview includes an ETA range', async () => {
    const r = await request(app).post('/api/routes').set(auth()).send({ origin, destination: avalon, utcOffsetMin: -210 });
    expect(r.body.etaRange.model).toMatch(/Prototype/);
  });
});
