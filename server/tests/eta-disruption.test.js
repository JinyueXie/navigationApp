import { predictRange, simulateTrips, fit } from '../src/services/etaModel.js';
import { simulateAhead, eventsAhead, evaluateDisruption, addEvent, clearEvents, blockingEvents, routeAvoiding } from '../src/services/disruptions.js';
import { progressOnRoute } from '../src/services/navigation.js';
import { createMockAdapter } from '../src/adapters/maps/mock.js';
import { encodePolyline, decodePolyline } from '../src/lib/geo.js';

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

  // Found in UI testing (real roads): after rerouting around one closure, the bypass of a second closure could lead
  // back through the first one, or find no bypass at all (the point beside the closure snapped onto the closed road).
  // A small fake road network that behaves like that: one main road west -> east; a side road around a point leaves
  // the main road 0.5 km before it and rejoins 1 km after it; a point closer than `snapM` to the main road is on it.
  const LAT = 47.56, KM_LNG = 1 / (111.32 * Math.cos((LAT * Math.PI) / 180)), x = (km) => -52.76 + km * KM_LNG;
  const roads = ({ snapM = 300 } = {}) => ({
    name: 'test',
    async computeRoute({ origin, destination, waypoints = [] }) {
      const pts = [origin];
      for (const w of waypoints) {
        if (Math.abs(w.lat - LAT) * 111_320 < snapM) { pts.push({ lat: LAT, lng: w.lng }); continue; }
        pts.push({ lat: LAT, lng: w.lng - 0.5 * KM_LNG }, w, { lat: LAT, lng: w.lng + 1 * KM_LNG });
      }
      pts.push(destination);
      const path = pts.map((p) => ({ lat: p.lat, lng: p.lng }));
      let m = 0; for (let i = 1; i < path.length; i++) m += Math.hypot((path[i].lat - path[i - 1].lat) * 111_320, (path[i].lng - path[i - 1].lng) / KM_LNG * 1000);
      return { distanceM: Math.round(m), durationS: Math.round(m / 11), polyline: encodePolyline(path), source: 'simulated', legs: [] };
    },
  });
  const START = { lat: LAT, lng: x(0) }, END = { label: 'End', lat: LAT, lng: x(6) };
  const mainRoad = encodePolyline([START, END]);
  const clearOf = (route, e) => progressOnRoute(e.location, decodePolyline(route.polyline)).distanceToRouteM > e.radiusM;

  test('a second closure: the bypass avoids BOTH closures, not only the newest', async () => {
    const first = addEvent('u1', { type: 'road_closure', location: { lat: LAT, lng: x(3.3) }, source: 'simulated' });  // rerouted around earlier
    const second = addEvent('u1', { type: 'road_closure', location: { lat: LAT, lng: x(2) }, source: 'simulated' });
    const args = { event: second, position: START, destination: END, waypoints: [], polyline: mainRoad, routeDurationS: 550, remainingDriveS: 550, maps: roads() };
    // Before the fix (only the newest closure checked): the side road rejoins the main road right before the first closure.
    const old = await evaluateDisruption({ ...args, obstacles: [] });
    expect(clearOf(old.alternative.route, second)).toBe(true);
    expect(clearOf(old.alternative.route, first)).toBe(false);
    // Now: every active closure is avoided.
    const ev = await evaluateDisruption({ ...args, obstacles: blockingEvents('u1') });
    expect(ev.reroute).toBe(true);
    expect(clearOf(ev.alternative.route, second)).toBe(true);
    expect(clearOf(ev.alternative.route, first)).toBe(true);
  });

  test('a bypass point that snaps back onto the closed road: tries farther out instead of giving up', async () => {
    const e = addEvent('u1', { type: 'road_closure', location: { lat: LAT, lng: x(2) }, source: 'simulated' });
    const ev = await evaluateDisruption({ event: e, position: START, destination: END, waypoints: [], polyline: mainRoad, routeDurationS: 550, remainingDriveS: 550, maps: roads({ snapM: 1000 }), obstacles: blockingEvents('u1') });
    expect(ev.reroute).toBe(true);
    expect(clearOf(ev.alternative.route, e)).toBe(true);
  });

  test('off-route recalculation goes around an active closure instead of straight through it', async () => {
    const e = addEvent('u1', { type: 'road_closure', location: { lat: LAT, lng: x(2) }, source: 'simulated' });
    const direct = await roads().computeRoute({ origin: START, destination: END });
    expect(clearOf(direct, e)).toBe(false);                       // the plain route would drive through it
    const best = await routeAvoiding({ maps: roads(), origin: START, destination: END, obstacles: blockingEvents('u1') });
    expect(clearOf(best.route, e)).toBe(true);
    expect(best.vias).toBe(1);
  });
});
