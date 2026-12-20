// Capability D: usual destinations (saved places) and saved routing preferences.
// Unit (matching), planner scenarios (scripted model, simulated maps) and integration against PostgreSQL.
import crypto from 'node:crypto';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MAPS_PROVIDER = 'mock';
process.env.OPENAI_API_KEY = '';
process.env.WEATHER_PROVIDER = 'off';
process.env.FUEL_PRICE_PROVIDER = 'off';

const { labelKey, mentionedIn, savedForQuery } = await import('../src/services/savedPlaces.js');
const { runAgent, LIMITS } = await import('../src/ai/orchestrator.js');
const { createScriptedAdapter } = await import('../src/ai/modelAdapter.js');
const { createMockAdapter } = await import('../src/adapters/maps/mock.js');
const { createApp } = await import('../src/app.js');
const { pool, query } = await import('../src/db/pool.js');

LIMITS.retryBaseMs = 1;
const maps = createMockAdapter();
const HERE = { lat: 47.5750, lng: -52.7300 };
const NOW = new Date('2026-12-19T12:00:00Z');
const [AVALON] = await maps.geocode('Avalon Mall');
const HOME = { id: 'h1', label: 'Home', labelKey: 'home', place: { placeId: AVALON.placeId, name: AVALON.name, address: AVALON.address, lat: AVALON.lat, lng: AVALON.lng, source: AVALON.source, provider: 'mock' } };
const WORK = { id: 'w1', label: 'Work', labelKey: 'work', place: { ...HOME.place, placeId: 'mock-village-mall', name: 'Village Shopping Centre' } };

describe('matching saved labels', () => {
  test('labels are normalized; "my"/"the" ignored; whole words only', () => {
    expect(labelKey('  My Home! ')).toBe('home');
    expect(labelKey("Mom's place")).toBe('mom place');
    expect(mentionedIn('Take me home, then to my work', [HOME, WORK]).map((s) => s.label)).toEqual(['Home', 'Work']);
    expect(mentionedIn('Drive to Homestead Road', [HOME])).toEqual([]);
    expect(savedForQuery('my home', [HOME])?.label).toBe('Home');
    expect(savedForQuery('Avalon Mall', [HOME])).toBeNull();
  });

  test('everyday variations of a label: synonyms, possessives, renamed labels; exact label wins; "near work" is not Work', () => {
    const S = (label) => ({ id: label, label, labelKey: labelKey(label), place: HOME.place });
    const all = [S('Home'), S('Work'), S('Grandma'), S("Mom's place"), S('Gym')];
    const said = (t) => mentionedIn(t, all).map((s) => s.label);
    expect(said('drive to my workplace')).toEqual(['Work']);
    expect(said('take me to the office')).toEqual(['Work']);
    expect(said("go to grandma's")).toEqual(['Grandma']);
    expect(said("to my mom's place")).toEqual(["Mom's place"]);
    expect(said('my house please')).toEqual(['Home']);
    expect(savedForQuery('My workplace', all)?.label).toBe('Work');
    expect(savedForQuery("Gym, St. John's", all)?.label).toBe('Gym');
    expect(savedForQuery('Starbucks near work', all)).toBeNull();
    expect(savedForQuery('office', [S('Work'), S('Office')])?.label).toBe('Office');
    // A renamed place matches by its new label, also for rows whose stored key predates a rename.
    expect(mentionedIn('take me to the studio', [{ ...S('Studio'), labelKey: 'work' }]).map((s) => s.label)).toEqual(['Studio']);
  });
});

describe('planner: usual destinations and saved routing preferences', () => {
  const propose = (dest) => ({ tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: dest, stops: [], arriveByLocalTime: null, maxDetourMin: null, budgetCad: null, objective: 'fastest', summary: 'Plan.' } });
  const run = (script, extra = {}) => {
    const model = createScriptedAdapter(script);
    return { model, result: runAgent({ model, maps, user: { id: 'u-d' }, prefs: {}, message: 'Take me home', location: HERE, utcOffsetMin: -210, now: () => NOW, timeoutMs: 500, ...extra }) };
  };

  test('"Take me home" resolves to the saved place, says so, and only the mentioned place reaches the model', async () => {
    const { model, result } = run([{ tool: 'geocode_place', args: { query: 'home' } }, propose(AVALON.placeId)], { savedPlaces: [HOME] });
    const r = await result;
    expect(r.status).toBe('proposed');
    expect(r.plan.destination.placeId).toBe(AVALON.placeId);
    expect(r.usedSavedPlaces).toEqual([{ label: 'Home', name: AVALON.name }]);
    expect(r.explanation[0]).toBe(`"Home" is one of your saved places: ${AVALON.name}.`);
    const system = model.calls[0].find((m) => m.role === 'system').content;
    expect(system).toContain('Saved places the user mentioned');
    expect(system).toContain('"Home"');
    expect(system).not.toContain('Work');           // not mentioned -> not retrieved
    expect(system).not.toMatch(/47\.\d{3}/);         // never coordinates
  });

  test('a mentioned saved place is usable by placeId without geocoding; any saved place is found by geocode on the server', async () => {
    const direct = await run([propose(AVALON.placeId)], { savedPlaces: [HOME] }).result;
    expect(direct.status).toBe('proposed');
    expect(direct.usedSavedPlaces).toEqual([{ label: 'Home', name: AVALON.name }]);
    // Not mentioned in the message (so not in the prompt), but the model geocodes "my workplace": the server checks all saved places.
    const { model, result } = run([{ tool: 'geocode_place', args: { query: 'my workplace' } }, propose('mock-village-mall')], { message: 'take me to my workplace', savedPlaces: [], allSavedPlaces: [HOME, WORK] });
    const r = await result;
    expect(r.status).toBe('proposed');
    expect(r.usedSavedPlaces).toEqual([{ label: 'Work', name: 'Village Shopping Centre' }]);
    expect(model.calls[0].find((m) => m.role === 'system').content).not.toContain('Home');
  });

  test('no saved "home": the server says so and nothing is guessed', async () => {
    const { model, result } = run([{ tool: 'geocode_place', args: { query: 'home' } }, { tool: 'ask_clarification', args: { question: 'What is your home address?', optionPlaceIds: [] } }]);
    const r = await result;
    expect(r.status).toBe('clarify');
    const toolMsg = JSON.parse(model.calls.at(-1).filter((m) => m.role === 'tool').at(-1).content);
    expect(toolMsg).toMatchObject({ resolution: 'none', count: 0 });
    expect(toolMsg.note).toMatch(/no saved place called "home"/);
  });

  test('saved avoid-tolls / avoid-highways are reported honestly (simulated maps cannot apply them)', async () => {
    const { result } = run([{ tool: 'geocode_place', args: { query: 'Avalon Mall' } }, propose(AVALON.placeId)], { prefs: { avoid_tolls: true, avoid_highways: true }, message: 'Avalon Mall' });
    const r = await result;
    expect(r.constraints).toEqual(expect.arrayContaining([
      expect.objectContaining({ constraint: 'Avoid tolls (your saved preference)', status: 'unknown' }),
      expect.objectContaining({ constraint: 'Avoid highways (your saved preference)', status: 'unknown', detail: expect.stringMatching(/not applied/) }),
    ]));
  });
});

describe('API: usual destinations (PostgreSQL)', () => {
  const app = createApp();
  let token;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  beforeAll(async () => { token = (await request(app).post('/api/auth/dev-login').send({ email: `saved-${crypto.randomUUID()}@hariat.test` })).body.token; });
  afterAll(async () => { await request(app).delete('/api/me').set(auth()); await pool.end(); });

  test('save a verified place, inspect, rename, delete; coordinates always come from the provider', async () => {
    const put = await request(app).put('/api/saved-places').set(auth()).send({ label: 'Home', placeId: AVALON.placeId, name: AVALON.name, lat: 1, lng: 2 });
    expect(put.status).toBe(200);
    expect(put.body.place).toMatchObject({ label: 'Home', place: { placeId: AVALON.placeId, lat: AVALON.lat, lng: AVALON.lng, source: 'simulated' } });

    const fake = await request(app).put('/api/saved-places').set(auth()).send({ label: 'Gym', placeId: 'made-up-id', name: 'Avalon Mall' });
    expect(fake.status).toBe(422);  // not verifiable -> not saved

    const list = await request(app).get('/api/saved-places').set(auth());
    expect(list.body.places.map((p) => p.label)).toEqual(['Home']);

    const id = put.body.place.id;
    expect((await request(app).patch(`/api/saved-places/${id}`).set(auth()).send({ label: 'My Place' })).body.place.label).toBe('My Place');
    await request(app).put('/api/saved-places').set(auth()).send({ label: 'Home', placeId: AVALON.placeId, name: AVALON.name });
    expect((await request(app).patch(`/api/saved-places/${id}`).set(auth()).send({ label: 'home' })).status).toBe(409); // label taken

    expect((await request(app).delete(`/api/saved-places/${id}`).set(auth())).status).toBe(204);
    expect((await request(app).get('/api/saved-places').set(auth())).body.places.map((p) => p.label)).toEqual(['Home']);
  });

  test('"delete all memory" removes preferences and saved places; session context is separate', async () => {
    await request(app).put('/api/preferences/avoid_highways').set(auth()).send({ value: true });
    await request(app).put('/api/saved-places').set(auth()).send({ label: 'Work', placeId: AVALON.placeId, name: AVALON.name });
    expect((await request(app).delete('/api/preferences').set(auth())).status).toBe(204);
    expect((await request(app).get('/api/preferences').set(auth())).body.preferences).toEqual([]);
    expect((await request(app).get('/api/saved-places').set(auth())).body.places).toEqual([]);
  });

  test('a saved preference influences a later manual route and the response says whether it was applied', async () => {
    await request(app).put('/api/preferences/avoid_tolls').set(auth()).send({ value: true });
    const r = await request(app).post('/api/routes').set(auth()).send({ origin: { label: 'Here', ...HERE }, destination: { placeId: AVALON.placeId, label: AVALON.name, lat: AVALON.lat, lng: AVALON.lng } });
    expect(r.body.appliedPreferences).toEqual([{ key: 'avoid_tolls', label: 'Avoid tolls', applied: false, note: 'simulated maps cannot avoid road types' }]);
    expect((await request(app).put('/api/preferences/home_label').set(auth()).send({ value: 'x' })).status).toBe(400); // old free-text keys are gone
  });

  test('deleting the account deletes saved places (cascade)', async () => {
    const email = `saved-del-${crypto.randomUUID()}@hariat.test`;
    const t = (await request(app).post('/api/auth/dev-login').send({ email })).body.token;
    await request(app).put('/api/saved-places').set({ Authorization: `Bearer ${t}` }).send({ label: 'Home', placeId: AVALON.placeId, name: AVALON.name });
    const { rows: [u] } = await query('SELECT id FROM users WHERE email = $1', [email]);
    await request(app).delete('/api/me').set({ Authorization: `Bearer ${t}` });
    expect((await query('SELECT 1 FROM saved_places WHERE user_id = $1', [u.id])).rows).toEqual([]);
  });
});
