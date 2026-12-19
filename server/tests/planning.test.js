import { checkFeasibility } from '../src/services/planning.js';
import { haversine, distanceToRoute, encodePolyline, decodePolyline } from '../src/lib/geo.js';

describe('checkFeasibility (deterministic deadline logic)', () => {
  const departAt = '2026-12-19T15:00:00-03:30';

  test('feasible when drive + dwell fits before deadline', () => {
    const r = checkFeasibility({ driveS: 20 * 60, dwellMinutes: [5, 10], departAt, arriveBy: '2026-12-19T16:00:00-03:30' });
    expect(r.feasible).toBe(true);
    expect(r.totalS).toBe(35 * 60);
    expect(r.slackS).toBe(25 * 60);
  });

  test('infeasible: 3 stops cannot fit in 20 minutes', () => {
    const r = checkFeasibility({ driveS: 18 * 60, dwellMinutes: [5, 5, 10], departAt, arriveBy: '2026-12-19T15:20:00-03:30' });
    expect(r.feasible).toBe(false);
    expect(r.slackS).toBe(-18 * 60);
    expect(r.reason).toMatch(/Misses the deadline by 18 min/);
  });

  test('no deadline -> feasible is null, ETA still computed', () => {
    const r = checkFeasibility({ driveS: 600, departAt });
    expect(r.feasible).toBeNull();
    expect(new Date(r.eta) - new Date(departAt)).toBe(600_000);
  });

  test('exactly on time is feasible', () => {
    const r = checkFeasibility({ driveS: 3600, departAt, arriveBy: '2026-12-19T16:00:00-03:30' });
    expect(r.feasible).toBe(true);
    expect(r.slackS).toBe(0);
  });
});

describe('geo helpers', () => {
  test('haversine: ~111 km per degree of latitude', () => {
    expect(haversine({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111195, -2);
  });

  test('polyline encode/decode round trip (Google reference example)', () => {
    const pts = [{ lat: 38.5, lng: -120.2 }, { lat: 40.7, lng: -120.95 }, { lat: 43.252, lng: -126.453 }];
    expect(encodePolyline(pts)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual(pts);
  });

  test('distanceToRoute: on-route vs off-route', () => {
    const line = [{ lat: 47.56, lng: -52.76 }, { lat: 47.56, lng: -52.70 }];
    expect(distanceToRoute({ lat: 47.56, lng: -52.73 }, line)).toBeLessThan(1);
    const off = distanceToRoute({ lat: 47.565, lng: -52.73 }, line);
    expect(off).toBeGreaterThan(500);
    expect(off).toBeLessThan(600);
  });
});
