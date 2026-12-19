import { predictRange, simulateTrips, fit } from '../src/services/etaModel.js';
import { simulateAhead, eventsAhead, evaluateDisruption, addEvent, clearEvents } from '../src/services/disruptions.js';
import { createMockAdapter } from '../src/adapters/maps/mock.js';
import { encodePolyline } from '../src/lib/geo.js';

const OFF = -210;
const at = (localHour) => new Date(Date.UTC(2026, 11, 19, localHour, 30) - OFF * 60_000); // local hh:30

describe('prototype ETA model (simulated dataset)', () => {
  test('dataset and fit are reproducible (fixed seed)', () => {
    expect(fit(simulateTrips())).toEqual(fit(simulateTrips()));
    expect(simulateTrips(3)).toEqual(simulateTrips(3));
  });
  test('rush hour gives a later and wider range than night', () => {
    const rush = predictRange({ remainingDriveS: 1200, now: at(8), utcOffsetMin: OFF });
    const night = predictRange({ remainingDriveS: 1200, now: at(2), utcOffsetMin: OFF });
    expect(rush.p50S).toBeGreaterThan(night.p50S);
    expect(rush.p90S - rush.p10S).toBeGreaterThan(night.p90S - night.p10S);
    expect(rush.p10S).toBeLessThan(rush.p50S);
    expect(rush.p50S).toBeLessThan(rush.p90S);
    expect(rush.model).toMatch(/Prototype .* simulated dataset/);
  });
  test('live traffic narrows the range and is named as a driver', () => {
    const none = predictRange({ remainingDriveS: 1200, now: at(8), utcOffsetMin: OFF });
    const live = predictRange({ remainingDriveS: 1200, routeDurationS: 1200, staticDurationS: 900, trafficAware: true, now: at(8), utcOffsetMin: OFF });
    expect(live.p90S - live.p10S).toBeLessThan(none.p90S - none.p10S);
    expect(live.drivers.map((d) => d.driver)).toContain('Live traffic');
    expect(none.drivers.map((d) => d.driver)).toContain('No live traffic data');
  });
  test('running slower than planned shifts the prediction later', () => {
    const base = predictRange({ remainingDriveS: 1200, trafficAware: true, now: at(13), utcOffsetMin: OFF });
    const slow = predictRange({ remainingDriveS: 1200, trafficAware: true, elapsedS: 780, plannedElapsedS: 600, now: at(13), utcOffsetMin: OFF });
    expect(slow.p50S).toBeGreaterThan(base.p50S);
    expect(slow.drivers.find((d) => d.driver === 'Your progress so far').detail).toMatch(/30% slower/);
  });
  test('deadline risk uses the range: on time / at risk / likely late', () => {
    const now = at(13);
    const r = predictRange({ remainingDriveS: 1200, trafficAware: true, now, utcOffsetMin: OFF });
    const dl = (s) => new Date(now.getTime() + s * 1000).toISOString();
    expect(predictRange({ remainingDriveS: 1200, trafficAware: true, now, utcOffsetMin: OFF, arriveBy: dl(r.p90S + 60) }).deadlineRisk).toBe('on_time');
    expect(predictRange({ remainingDriveS: 1200, trafficAware: true, now, utcOffsetMin: OFF, arriveBy: dl((r.p50S + r.p90S) / 2) }).deadlineRisk).toBe('at_risk');
    expect(predictRange({ remainingDriveS: 1200, trafficAware: true, now, utcOffsetMin: OFF, arriveBy: dl(r.p10S) }).deadlineRisk).toBe('likely_late');
  });
});

describe('disruptions', () => {
  const maps = createMockAdapter();
  const A = { lat: 47.56, lng: -52.76 }, B = { lat: 47.56, lng: -52.70 };
  const polyline = encodePolyline([A, B]);
  const dest = { label: 'B', lat: B.lat, lng: B.lng };
  afterEach(() => clearEvents('u1'));

  test('a simulated closure is placed ahead on the route and detected only while it is ahead', () => {
    const e = simulateAhead('u1', { type: 'road_closure', position: A, polyline, aheadM: 1000 });
    expect(e).toMatchObject({ source: 'simulated', verified: false, blocking: true });
    expect(eventsAhead('u1', { position: A, polyline }).map((x) => x.id)).toEqual([e.id]);
    expect(eventsAhead('u1', { position: { lat: 47.56, lng: -52.72 }, polyline })).toEqual([]); // already passed
  });

  test('events far from the route are ignored', () => {
    addEvent('u1', { type: 'road_closure', location: { lat: 47.60, lng: -52.73 }, source: 'user' });
    expect(eventsAhead('u1', { position: A, polyline })).toEqual([]);
  });

  test('closure: current route blocked -> recommends a bypass that avoids it, with evidence and impact', async () => {
    const e = simulateAhead('u1', { type: 'road_closure', position: A, polyline, aheadM: 2000 });
    const ev = await evaluateDisruption({ event: e, position: A, destination: dest, waypoints: [], polyline, routeDurationS: 420, remainingDriveS: 420, maps });
    expect(ev.current.blocked).toBe(true);
    expect(ev.reroute).toBe(true);
    expect(ev.alternative.avoids).toBe(true);
    expect(ev.alternative.durationS).toBeGreaterThan(420);
    expect(ev.evidence).toMatchObject({ source: 'simulated', verified: false, sourceLabel: 'Simulated event (demo data)' });
    expect(ev.recommendation).toMatch(/blocked/);
  });

  test('congestion: compares current delay with the bypass and recommends the faster one', async () => {
    const e = simulateAhead('u1', { type: 'congestion', position: A, polyline, aheadM: 2000 });
    const ev = await evaluateDisruption({ event: e, position: A, destination: dest, waypoints: [], polyline, routeDurationS: 420, remainingDriveS: 420, maps });
    expect(ev.current).toMatchObject({ blocked: false, durationS: 420 + 8 * 60 });
    expect(typeof ev.reroute).toBe('boolean');
    expect(ev.recommendation).toMatch(ev.reroute ? /saves/ : /Keep the current route/);
  });
});
