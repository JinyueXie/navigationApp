// Integration tests: real Express app + real PostgreSQL + simulated maps provider.
// Requires DATABASE_URL (see README). Run: npm test
import crypto from 'node:crypto';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MAPS_PROVIDER = 'mock';
// Hermetic: the default app must have NO model, whatever the developer's .env holds (no network, no cost).
process.env.OPENAI_API_KEY = '';
process.env.AI_PROVIDER = 'openai';
process.env.WEATHER_PROVIDER = 'off';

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

describe('changing the active trip during navigation (trip revisions)', () => {
  test('a confirmed change while driving becomes version 2 of the same trip; replays and stale plans are safe', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const { query } = await import('../src/db/pool.js');

    // A saved trip being navigated: gas -> Avalon Mall.
    const saved = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ origin, destination: avalon, waypoints: [gas], objective: 'fastest', utcOffsetMin: -210 });
    expect(saved.status).toBe(201);
    const tripId = saved.body.trip.id;
    expect(saved.body.trip.version).toBe(1);

    const seen = [];
    const model = createScriptedAdapter([
      (messages) => { seen.push(messages[0].content); return { tool: 'search_nearby_places', args: { nearPlaceId: 'mock-gas-kenmount', searches: [{ category: 'pharmacy', requireAccessibleParking: false }] } }; },
      { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: 5, priority: 'must' }, { placeId: 'mock-pharmacy', dwellMin: null, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Added a pharmacy after the gas station.' } },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);
    const here = { lat: 47.5700, lng: -52.7400 }; // simulated position along the route

    // Someone else cannot pass this trip as their active trip.
    const foreign = await request(ai).post('/agent/plan').set(auth(otherToken)).send({ message: 'add a pharmacy', location: here, activeTrip: { tripId } });
    expect(foreign.status).toBe(404);

    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Add a pharmacy after the gas station', location: here, utcOffsetMin: -210, activeTrip: { tripId, remainingPlaceIds: ['mock-gas-kenmount'] } });
    expect(plan.body).toMatchObject({ status: 'proposed', revisesTripId: tripId, requiresConfirmation: true });
    expect(seen[0]).toContain('ACTIVE NAVIGATION');
    expect(seen[0]).toContain('Kenmount Fuel');

    const key = crypto.randomUUID();
    const c1 = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', key).send({ conversationId: plan.body.conversationId });
    expect(c1.status).toBe(200);
    expect(c1.body).toMatchObject({ revised: true, version: 2 });
    expect(c1.body.trip.id).toBe(tripId);
    expect(c1.body.trip.stops.map((s) => s.kind)).toEqual(['origin', 'waypoint', 'waypoint', 'destination']);
    expect(c1.body.trip.stops.map((s) => s.category)).toEqual([null, 'gas_station', 'pharmacy', null]);
    const c2 = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', key).send({ conversationId: plan.body.conversationId });
    expect(c2.body.version).toBe(2); // replayed, not version 3

    const revs = await request(app).get(`/api/trips/${tripId}/revisions`).set(auth());
    expect(revs.body.revisions.map((r) => [r.version, r.author])).toEqual([[1, 'user'], [2, 'agent']]);
    expect(revs.body.revisions[1].reason).toMatch(/Changed during navigation/);
    const { rows } = await query('SELECT count(*)::int AS n FROM trip_revisions WHERE trip_id=$1', [tripId]);
    expect(rows[0].n).toBe(2);

    // A stale change (based on version 1) is refused instead of overwriting version 2.
    const { reviseTrip } = await import('../src/services/tripService.js');
    await expect(reviseTrip({ id: saved.body.trip.user_id ?? (await query('SELECT user_id FROM trips WHERE id=$1', [tripId])).rows[0].user_id }, tripId, 1,
      { origin: here, destination: avalon, waypoints: [], objective: 'fastest' })).rejects.toMatchObject({ status: 409 });
  });

  test('a change while driving a route that was never saved: plans from the current position, re-verifies the stops, Confirm switches and saves it', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const seen = [];
    const model = createScriptedAdapter([
      (messages) => { seen.push(messages[0].content); return { tool: 'search_nearby_places', args: { nearPlaceId: 'mock-gas-kenmount', searches: [{ category: 'pharmacy', requireAccessibleParking: false }] } }; },
      { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: 5, priority: 'must' }, { placeId: 'mock-pharmacy', dwellMin: null, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Added a pharmacy after the gas station.' } },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);
    const here = { lat: 47.5700, lng: -52.7400 };
    const route = {
      destination: { placeId: 'mock-avalon-mall', name: 'Avalon Mall', lat: 1, lng: 1 },               // client coordinates are ignored
      waypoints: [{ placeId: 'mock-gas-kenmount', name: 'Kenmount Fuel (simulated)', lat: 47.55, lng: -52.75, dwellMin: 5, category: 'gas_station' }],
      arriveBy: null,
    };
    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Add a pharmacy after the gas station', location: here, utcOffsetMin: -210, activeTrip: { route } });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ status: 'proposed', revisesTripId: null, revisesActiveRoute: true });
    expect(seen[0]).toContain('ACTIVE NAVIGATION');
    expect(seen[0]).not.toContain('already saved');
    expect(plan.body.plan.origin).toMatchObject({ placeId: 'current_location', lat: here.lat, lng: here.lng });
    expect(plan.body.plan.destination.lat).not.toBe(1);                                              // provider's record
    expect(plan.body.plan.waypoints.map((w) => w.placeId)).toEqual(['mock-gas-kenmount', 'mock-pharmacy']);

    const c = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ conversationId: plan.body.conversationId });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ revised: true, newTrip: true, version: 1 });
    expect(c.body.trip.stops.map((s) => s.kind)).toEqual(['origin', 'waypoint', 'waypoint', 'destination']);
  });

  test('while planning (not driving): a change to the manual plan on screen keeps its typed start and saves a new trip', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const seen = [];
    const model = createScriptedAdapter([
      (messages) => { seen.push(messages[0].content); return { tool: 'search_nearby_places', args: { nearPlaceId: 'mock-gas-kenmount', searches: [{ category: 'pharmacy', requireAccessibleParking: false }] } }; },
      { tool: 'propose_plan', args: { originPlaceId: 'mock-village-mall', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: 5, priority: 'must' }, { placeId: 'mock-pharmacy', dwellMin: null, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Added a pharmacy after the gas station.' } },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);
    const route = {
      origin: { placeId: 'mock-village-mall', name: 'Village Shopping Centre', lat: 1, lng: 1 },          // a typed start (re-verified)
      destination: { placeId: 'mock-avalon-mall', name: 'Avalon Mall', lat: 1, lng: 1 },
      waypoints: [{ placeId: 'mock-gas-kenmount', name: 'Kenmount Fuel (simulated)', lat: 47.55, lng: -52.75, dwellMin: 5, category: 'gas_station' }],
      arriveBy: null,
    };
    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Add a pharmacy after the gas station', location: { lat: 47.57, lng: -52.74 }, utcOffsetMin: -210, activeTrip: { route, planning: true } });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ status: 'proposed', revisesPlan: true, revisesActiveRoute: false, revisesTripId: null });
    expect(seen[0]).toContain('PLAN ON SCREEN');
    expect(seen[0]).not.toContain('ACTIVE NAVIGATION');
    expect(seen[0]).toContain('Start: Village Shopping Centre (placeId mock-village-mall)');
    expect(plan.body.plan.origin).toMatchObject({ placeId: 'mock-village-mall' });
    expect(plan.body.plan.origin.lat).not.toBe(1);                                                      // provider's record
    expect(plan.body.plan.waypoints.map((w) => w.placeId)).toEqual(['mock-gas-kenmount', 'mock-pharmacy']);
    const c = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ conversationId: plan.body.conversationId });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ revised: true, newTrip: true, planning: true });
    expect(c.body.trip.stops.map((s) => s.label)).toEqual(['Village Shopping Centre', 'Kenmount Fuel (simulated)', 'Kenmount Pharmacy (simulated)', 'Avalon Mall']);
  });

  test('while planning: a change to a saved plan becomes version 2 of that trip ("changed while planning")', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const saved = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ origin, destination: avalon, waypoints: [gas], objective: 'fastest', utcOffsetMin: -210 });
    const tripId = saved.body.trip.id;
    const seen = [];
    const model = createScriptedAdapter([
      (messages) => { seen.push(messages[0].content); return { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'mock-avalon-mall', stops: [{ placeId: 'mock-gas-kenmount', dwellMin: 15, priority: 'must' }], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Longer stop at the gas station.' } }; },
    ]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);
    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'Make the gas stop 15 minutes', location: { lat: 47.57, lng: -52.74 }, utcOffsetMin: -210, activeTrip: { tripId, planning: true } });
    expect(plan.body).toMatchObject({ status: 'proposed', revisesPlan: true, revisesActiveRoute: false, revisesTripId: tripId });
    expect(seen[0]).toContain('PLAN ON SCREEN');
    expect(seen[0]).toContain('has saved it');
    const c = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ conversationId: plan.body.conversationId });
    expect(c.body).toMatchObject({ revised: true, version: 2, planning: true, newTrip: false });
    const revs = await request(app).get(`/api/trips/${tripId}/revisions`).set(auth());
    expect(revs.body.revisions[1].reason).toMatch(/Changed while planning/);
  });

  test('an unsaved route with a stop that cannot be re-verified keeps it, labelled as entered by the user', async () => {
    const express = (await import('express')).default;
    const { agentRouter } = await import('../src/routes/agent.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
    const model = createScriptedAdapter([(messages) => ({ tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: 'route-stop-dest', stops: [], arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest', summary: 'Same destination.' } })]);
    const ai = express().use(express.json()).use(requireAuth).use('/agent', agentRouter({ model })).use(errorHandler);
    const route = { destination: { placeId: 'made-up-id', name: 'Somewhere I typed', lat: 47.56, lng: -52.71 }, waypoints: [] };
    const plan = await request(ai).post('/agent/plan').set(auth()).send({ message: 'skip the stops', location: { lat: 47.57, lng: -52.74 }, activeTrip: { route } });
    expect(plan.body.status).toBe('proposed');
    expect(plan.body.plan.destination).toMatchObject({ source: 'user' }); expect(JSON.stringify(plan.body.plan.destination)).toContain('Somewhere I typed');
    const c = await request(ai).post('/agent/confirm').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ conversationId: plan.body.conversationId });
    expect(c.body.trip.stops.at(-1)).toMatchObject({ source: 'user', provider_place_id: null });
  });

  test('the user\'s own start position is stored rounded (~100 m), verified places exactly', async () => {
    const r = await request(app).post('/api/trips').set(auth()).set('Idempotency-Key', crypto.randomUUID()).send({ origin: { label: 'Current location', lat: 47.575123, lng: -52.730987 }, destination: avalon, objective: 'fastest' });
    const [o, d] = [r.body.trip.stops[0], r.body.trip.stops.at(-1)];
    expect([o.lat, o.lng]).toEqual([47.575, -52.731]);
    expect([d.lat, d.lng]).toEqual([avalon.lat, avalon.lng]);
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

  test('a user can remove one of their own simulated events; not someone else\'s, and not twice', async () => {
    const { encodePolyline } = await import('../src/lib/geo.js');
    const polyline = encodePolyline([{ lat: 47.575, lng: -52.73 }, { lat: 47.5617, lng: -52.751 }]);
    const pos = { lat: 47.575, lng: -52.73 };
    const a = (await request(app).post('/api/disruptions/simulate').set(auth()).send({ type: 'road_closure', position: pos, polyline })).body.event;
    const b = (await request(app).post('/api/disruptions/simulate').set(auth()).send({ type: 'congestion', position: pos, polyline })).body.event;
    expect((await request(app).delete(`/api/disruptions/${a.id}`).set(auth(otherToken))).status).toBe(404); // not theirs
    expect((await request(app).delete(`/api/disruptions/${a.id}`).set(auth())).status).toBe(204);
    expect((await request(app).delete(`/api/disruptions/${a.id}`).set(auth())).status).toBe(404);          // already gone
    const ids = (await request(app).get('/api/disruptions').set(auth())).body.events.map((e) => e.id);
    expect(ids).not.toContain(a.id);
    expect(ids).toContain(b.id);
    const u = await request(app).post('/api/navigation/update').set(auth()).send({ position: pos, polyline, routeDurationS: 300, utcOffsetMin: -210 });
    expect(u.body.disruptionsAhead.map((e) => e.id)).not.toContain(a.id);
    expect((await request(app).delete('/api/disruptions/not-a-uuid').set(auth())).status).toBe(400);
    await request(app).delete('/api/disruptions').set(auth());
  });

  test('manual route preview includes an ETA range', async () => {
    const r = await request(app).post('/api/routes').set(auth()).send({ origin, destination: avalon, utcOffsetMin: -210 });
    expect(r.body.etaRange.model).toMatch(/Prototype/);
  });
});

describe('vision endpoint (fixed vision adapter, no network)', () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const mk = async (vision) => {
    const express = (await import('express')).default;
    const { visionRouter } = await import('../src/routes/vision.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    return express().use(express.json({ limit: '6mb' })).use(requireAuth).use('/vision', visionRouter({ vision })).use(errorHandler);
  };
  test('reads a sign, interprets it deterministically, never stores the image', async () => {
    const { createFixedVision } = await import('../src/adapters/vision/openai.js');
    const app2 = await mk(createFixedVision({ kind: 'parking_sign', readableText: 'NO PARKING 8AM-6PM MON-FRI', rules: [{ type: 'no_parking', text: 'No parking 8am-6pm Mon-Fri', days: 'Mon-Fri', startTime: '08:00', endTime: '18:00', limitMinutes: null, confidence: 0.92 }], overallConfidence: 0.9, uncertainties: [] }));
    const r = await request(app2).post('/vision/sign').set(auth()).send({ image: tinyPng, hint: 'parking_sign', at: '2026-12-18T13:30:00Z', utcOffsetMin: -210 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ imageStored: false, interpretation: { decision: 'likely_not_allowed', requiresConfirmation: true } });
  });
  test('malformed model output is rejected; non-images are rejected; no model -> 503', async () => {
    const { createFixedVision } = await import('../src/adapters/vision/openai.js');
    const bad = await mk(createFixedVision({ kind: 'parking_sign', rules: 'lots' }));
    expect((await request(bad).post('/vision/sign').set(auth()).send({ image: tinyPng })).body.error.code).toBe('VISION_MALFORMED');
    expect((await request(bad).post('/vision/sign').set(auth()).send({ image: 'data:text/html;base64,PHNjcmlwdD4=' })).status).toBe(400);
    const none = await mk(null);
    expect((await request(none).post('/vision/sign').set(auth()).send({ image: tinyPng })).status).toBe(503);
  });
});

describe('voice transcription endpoint (fixed transcriber, no network)', () => {
  const wavB64 = (() => { const b = Buffer.alloc(44 + 3200); b.write('RIFF', 0); b.writeUInt32LE(36 + 3200, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(3200, 40); return b.toString('base64'); })();
  const mk = async (transcriber) => {
    const express = (await import('express')).default;
    const { voiceRouter } = await import('../src/routes/voice.js');
    const { requireAuth } = await import('../src/middleware/auth.js');
    const { errorHandler } = await import('../src/middleware/errors.js');
    return express().use(express.json({ limit: '3mb' })).use(requireAuth).use('/voice', voiceRouter({ transcriber })).use(errorHandler);
  };
  test('transcribes a WAV and passes place-name hints; audio not stored', async () => {
    let seenHints;
    const app2 = await mk({ model: 'fixed', async transcribe({ hints }) { seenHints = hints; return { text: 'take me to Avalon Mall', model: 'fixed' }; } });
    const r = await request(app2).post('/voice/transcribe').set(auth()).send({ audio: wavB64, hints: ['Kenmount Fuel'] });
    expect(r.body).toEqual({ text: 'take me to Avalon Mall', model: 'fixed', audioStored: false });
    expect(seenHints).toEqual(expect.arrayContaining(['Kenmount Fuel', 'Avalon Mall']));
  });
  test('rejects non-WAV data; 503 when not configured', async () => {
    const app2 = await mk({ model: 'x', async transcribe() { return { text: 'x' }; } });
    expect((await request(app2).post('/voice/transcribe').set(auth()).send({ audio: Buffer.from('hello world, definitely not a wav file at all!!').toString('base64').repeat(4) })).body.error.code).toBe('BAD_AUDIO');
    expect((await request(await mk(null)).post('/voice/transcribe').set(auth()).send({ audio: wavB64 })).status).toBe(503);
  });
});
