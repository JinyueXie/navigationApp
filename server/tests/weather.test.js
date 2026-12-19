// Live weather (capability F) with MOCKED fetch: no network in tests.
import { createOpenMeteo } from '../src/adapters/weather/openMeteo.js';
import { createEcccAlerts, containsPoint } from '../src/adapters/weather/eccc.js';
import { createWeatherService, classifyConditions, stableId } from '../src/services/weather.js';
import { addEvent, eventsAhead, evaluateDisruption, clearEvents } from '../src/services/disruptions.js';
import { encodePolyline } from '../src/lib/geo.js';

const ST_JOHNS = { lat: 47.56, lng: -52.71 };
const NOW = new Date('2026-12-19T16:00:00Z');
const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const square = (lat, lng, d = 0.5) => ({ type: 'Polygon', coordinates: [[[lng - d, lat - d], [lng + d, lat - d], [lng + d, lat + d], [lng - d, lat + d], [lng - d, lat - d]]] });

const meteo = (current) => ({ current: { time: '2026-12-19T15:45', weather_code: 3, temperature_2m: 3.7, precipitation: 0, snowfall: 0, wind_speed_10m: 14, wind_gusts_10m: 30, visibility: 25000, ...current } });
const alert = (props, geometry = square(47.56, -52.71)) => ({ id: props.id ?? 'a1', type: 'Feature', geometry, properties: {
  alert_code: 'WDW', alert_type: 'warning', alert_short_name_en: 'wind', status_en: 'issued', feature_name_en: "St. John's and vicinity",
  risk_colour_en: 'yellow', publication_datetime: '2026-12-19T11:41:00Z', expiration_datetime: '2026-12-20T11:41:00Z', alert_text_en: 'Strong winds.', ...props } });

/** fetch stub routing by host. */
function fakeFetch({ meteoBody = meteo({}), alerts = [], meteoFail = false, ecccFail = false } = {}) {
  const calls = [];
  const fn = (url) => {
    calls.push(url);
    if (url.includes('open-meteo')) return meteoFail ? Promise.reject(new TypeError('fetch failed')) : json(meteoBody);
    if (url.includes('weather.gc.ca')) return ecccFail ? json({}, 503) : json({ type: 'FeatureCollection', features: alerts });
    return Promise.reject(new Error(`unexpected URL ${url}`));
  };
  fn.calls = calls;
  return fn;
}
const service = (f) => createWeatherService({ conditions: createOpenMeteo({ fetchImpl: f }), alerts: createEcccAlerts({ fetchImpl: f }), now: () => NOW });

describe('Open-Meteo adapter', () => {
  test('normalizes current conditions', async () => {
    const c = await createOpenMeteo({ fetchImpl: fakeFetch({ meteoBody: meteo({ weather_code: 73, snowfall: 0.8 }) }) }).current(ST_JOHNS);
    expect(c).toMatchObject({ weatherCode: 73, description: 'snow', snowfallCm: 0.8, temperatureC: 3.7, observedAt: '2026-12-19T15:45:00.000Z' });
  });
  test('HTTP errors and malformed bodies throw (the service turns them into "unavailable")', async () => {
    await expect(createOpenMeteo({ fetchImpl: () => json({}, 500) }).current(ST_JOHNS)).rejects.toThrow(/HTTP 500/);
    await expect(createOpenMeteo({ fetchImpl: () => json({ nope: 1 }) }).current(ST_JOHNS)).rejects.toThrow(/no current conditions/);
  });
});

describe('Environment Canada alerts adapter', () => {
  test('keeps only active alerts whose area contains the point, one per alert', async () => {
    const alerts = [
      alert({ id: 'a1' }),
      alert({ id: 'a1-region2', feature_name_en: 'Avalon Peninsula North' }),          // same alert, other region -> deduped
      alert({ id: 'far', alert_code: 'SQW' }, square(49.0, -55.0, 0.2)),                // does not contain the point
      alert({ id: 'ended', alert_code: 'FRW', status_en: 'ended' }),
      alert({ id: 'old', alert_code: 'SWW', expiration_datetime: '2026-12-18T00:00:00Z' }),
      alert({ id: 'sps', alert_code: 'SPS', alert_type: 'statement', alert_short_name_en: 'special weather' }),
    ];
    const out = await createEcccAlerts({ fetchImpl: fakeFetch({ alerts }) }).alerts(ST_JOHNS, NOW);
    expect(out.map((a) => `${a.code}:${a.type}`)).toEqual(['WDW:warning', 'SPS:statement']);
    expect(out[0]).toMatchObject({ name: 'wind', area: "St. John's and vicinity", colour: 'yellow' });
  });
  test('point-in-polygon handles holes and multipolygons', () => {
    const withHole = { type: 'Polygon', coordinates: [square(0, 0, 1).coordinates[0], square(0, 0, 0.2).coordinates[0]] };
    expect(containsPoint(withHole, { lat: 0.5, lng: 0.5 })).toBe(true);
    expect(containsPoint(withHole, { lat: 0, lng: 0 })).toBe(false);
    expect(containsPoint({ type: 'MultiPolygon', coordinates: [square(10, 10, 1).coordinates, square(0, 0, 1).coordinates] }, { lat: 0, lng: 0 })).toBe(true);
  });
});

describe('weather service', () => {
  test('live alerts and hazardous conditions become VERIFIED provider events', async () => {
    const w = await service(fakeFetch({ meteoBody: meteo({ weather_code: 66, visibility: 600 }), alerts: [alert({})] })).report(ST_JOHNS);
    expect(w.status).toBe('live');
    expect(w.sources.map((s) => s.name)).toEqual(['Open-Meteo', 'Environment Canada']);
    expect(w.events).toHaveLength(2);
    for (const e of w.events) expect(e).toMatchObject({ source: 'provider', verified: true, area: true, blocking: false });
    expect(w.events[0]).toMatchObject({ type: 'weather_alert', title: 'Wind warning', provider: 'Environment Canada', delayFactor: 0.1 });
    expect(w.events[1]).toMatchObject({ type: 'weather_conditions', provider: 'Open-Meteo', delayFactor: 0.4 }); // freezing rain + fog, capped
  });
  test('only a coarse point (0.1°) is sent to the providers', async () => {
    const f = fakeFetch();
    await service(f).report({ lat: 47.56789, lng: -52.71234 });
    expect(f.calls[0]).toContain('latitude=47.6&longitude=-52.7');
    expect(f.calls.join(' ')).not.toMatch(/47\.567|52\.712/);
  });
  test('offline: both providers fail -> "unavailable", no events, never throws', async () => {
    const w = await service(fakeFetch({ meteoFail: true, ecccFail: true })).report(ST_JOHNS);
    expect(w).toMatchObject({ status: 'unavailable', events: [], alerts: [], conditions: null });
    expect(w.errors).toHaveLength(2);
  });
  test('one provider down -> "partial": the other still works', async () => {
    const w = await service(fakeFetch({ ecccFail: true, meteoBody: meteo({ weather_code: 75, snowfall: 2 }) })).report(ST_JOHNS);
    expect(w.status).toBe('partial');
    expect(w.events.map((e) => e.provider)).toEqual(['Open-Meteo']);
  });
  test('results are cached (no request per navigation tick)', async () => {
    const f = fakeFetch();
    const s = service(f);
    await s.report(ST_JOHNS); await s.report({ lat: 47.561, lng: -52.709 });
    expect(f.calls).toHaveLength(2); // one Open-Meteo + one ECCC request for both calls
  });
  test('disabled (tests / WEATHER_PROVIDER=off) makes no requests', async () => {
    const f = fakeFetch();
    const w = await createWeatherService({ conditions: createOpenMeteo({ fetchImpl: f }), alerts: createEcccAlerts({ fetchImpl: f }), enabled: false }).report(ST_JOHNS);
    expect(w.status).toBe('off');
    expect(f.calls).toHaveLength(0);
  });
  test('hazard classification is deterministic', () => {
    expect(classifyConditions({ weatherCode: 3, gustKmh: 30 })).toEqual({ factor: 0, reasons: [] });
    expect(classifyConditions({ weatherCode: 73, description: 'snow', gustKmh: 80 }).factor).toBe(0.25);
    expect(stableId('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('disruptions: provider vs simulated vs user', () => {
  const line = encodePolyline([{ lat: 47.55, lng: -52.80 }, { lat: 47.55, lng: -52.70 }]);
  afterEach(() => clearEvents('u1'));

  test('area weather events affect the whole remaining route; delay is a capped share of driving time', async () => {
    const w = await service(fakeFetch({ meteoBody: meteo({ weather_code: 66 }), alerts: [alert({})] })).report(ST_JOHNS);
    const ahead = eventsAhead('u1', { position: { lat: 47.55, lng: -52.79 }, polyline: line, remainingDriveS: 1000, providerEvents: w.events });
    expect(ahead.map((e) => e.delayS)).toEqual([100, 300]); // 10% + 30%, total capped at 40%
  });

  test('evaluating a provider weather alert: advisory with evidence, no reroute', async () => {
    const w = await service(fakeFetch({ alerts: [alert({})] })).report(ST_JOHNS);
    const ev = await evaluateDisruption({ event: w.events[0], remainingDriveS: 1200, maps: null });
    expect(ev).toMatchObject({ advisory: true, reroute: false, alternative: null, impactMin: 2 });
    expect(ev.evidence).toMatchObject({ source: 'provider', verified: true, sourceLabel: 'Environment Canada (verified provider data)', providerUrl: 'https://weather.gc.ca' });
  });

  test('simulated and user-reported events stay unverified and are labelled that way', () => {
    const sim = addEvent('u1', { type: 'road_closure', location: { lat: 47.55, lng: -52.75 }, source: 'simulated' });
    const usr = addEvent('u1', { type: 'road_closure', location: { lat: 47.55, lng: -52.74 }, source: 'user' });
    expect(sim).toMatchObject({ source: 'simulated', verified: false });
    expect(usr).toMatchObject({ source: 'user', verified: false });
  });
});
