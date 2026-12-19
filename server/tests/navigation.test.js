import { navigationUpdate, progressOnRoute, offRouteThresholdM } from '../src/services/navigation.js';
import { encodePolyline } from '../src/lib/geo.js';

// Straight west→east route, ~4.5 km, 10 minutes
const A = { lat: 47.56, lng: -52.76 };
const B = { lat: 47.56, lng: -52.70 };
const polyline = encodePolyline([A, B]);
const now = new Date('2026-12-19T12:00:00Z');
const base = { polyline, routeDurationS: 600, now };

describe('live navigation', () => {
  test('progress halfway along the route halves remaining time', () => {
    const r = navigationUpdate({ ...base, position: { lat: 47.56, lng: -52.73 } });
    expect(r.offRoute).toBe(false);
    expect(r.progressPct).toBe(50);
    expect(r.remainingDriveS).toBe(300);
    expect(r.eta).toBe('2026-12-19T12:05:00.000Z');
  });

  test('remaining stop time is added to the ETA', () => {
    const r = navigationUpdate({ ...base, position: { lat: 47.56, lng: -52.73 }, remainingDwellS: 600 });
    expect(r.eta).toBe('2026-12-19T12:15:00.000Z');
  });

  test('one off-route reading does not reroute (GPS jitter); two in a row do', () => {
    const off = { lat: 47.565, lng: -52.73 }; // ~555 m north of the route
    const r1 = navigationUpdate({ ...base, position: off });
    expect(r1).toMatchObject({ offRoute: true, offRouteStreak: 1, reroute: false });
    const r2 = navigationUpdate({ ...base, position: off, offRouteStreak: r1.offRouteStreak });
    expect(r2).toMatchObject({ offRoute: true, offRouteStreak: 2, reroute: true });
  });

  test('coming back onto the route resets the streak', () => {
    const r = navigationUpdate({ ...base, position: { lat: 47.56, lng: -52.72 }, offRouteStreak: 1 });
    expect(r).toMatchObject({ offRoute: false, offRouteStreak: 0, reroute: false });
  });

  test('threshold widens with poor GPS accuracy, within bounds', () => {
    expect(offRouteThresholdM(5)).toBe(50);
    expect(offRouteThresholdM(80)).toBe(120);
    expect(offRouteThresholdM(1000)).toBe(150);
    // 100 m away with 80 m accuracy is NOT off-route
    expect(navigationUpdate({ ...base, position: { lat: 47.5609, lng: -52.73 }, accuracyM: 80 }).offRoute).toBe(false);
  });

  test('arrival is detected near the end of the route', () => {
    const r = navigationUpdate({ ...base, position: { lat: 47.5601, lng: -52.7003 } });
    expect(r.arrived).toBe(true);
    expect(r.remainingDriveS).toBeLessThan(10);
  });

  test('progressOnRoute handles multi-segment lines', () => {
    const line = [A, { lat: 47.56, lng: -52.73 }, B];
    const p = progressOnRoute({ lat: 47.56, lng: -52.715 }, line);
    expect(p.distanceToRouteM).toBeLessThan(2);
    expect(p.alongM / p.totalM).toBeCloseTo(0.75, 2);
  });
});
