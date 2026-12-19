import { isOpenAt, permutations, chooseStops, estimateLegS } from '../src/services/constraints.js';

const day = (d, oh, ch) => ({ open: { day: d, hour: oh, minute: 0 }, close: { day: ch < oh ? (d + 1) % 7 : d, hour: ch, minute: 0 } });
const week = (oh, ch) => ({ periods: [0, 1, 2, 3, 4, 5, 6].map((d) => day(d, oh, ch)) });
const OFF = -210; // St. John's

describe('isOpenAt', () => {
  test('inside / outside daily hours in local time', () => {
    const h = week(9, 21);
    expect(isOpenAt(h, '2026-12-19T12:00:00Z', OFF)).toBe(false); // 08:30 local
    expect(isOpenAt(h, '2026-12-19T13:00:00Z', OFF)).toBe(true);  // 09:30 local
  });
  test('overnight hours (22:00-02:00) and 24h', () => {
    expect(isOpenAt(week(22, 2), '2026-12-20T03:30:00Z', OFF)).toBe(true); // 00:00 local Sunday
    expect(isOpenAt({ periods: [{ open: { day: 0, hour: 0, minute: 0 } }] }, '2026-12-19T12:00:00Z', OFF)).toBe(true);
  });
  test('Saturday-night period wrapping into Sunday', () => {
    const h = { periods: [{ open: { day: 6, hour: 20, minute: 0 }, close: { day: 0, hour: 2, minute: 0 } }] };
    expect(isOpenAt(h, '2026-12-20T04:30:00Z', OFF)).toBe(true); // Sun 01:00 local
  });
  test('no data -> unknown (null), never guessed', () => {
    expect(isOpenAt(null, '2026-12-19T12:00:00Z', OFF)).toBeNull();
  });
});

describe('order and candidate choice', () => {
  test('permutations', () => {
    expect(permutations([1, 2, 3])).toHaveLength(6);
  });
  test('picks the order with the least estimated driving', () => {
    const o = { lat: 47.50, lng: -52.80 }, d = { lat: 47.50, lng: -52.70 };
    const near = { placeId: 'n', name: 'Near', lat: 47.50, lng: -52.78 }, far = { placeId: 'f', name: 'Far', lat: 47.50, lng: -52.72 };
    const r = chooseStops({ origin: o, dest: d, keepOrder: false, departMs: 0,
      requests: [{ category: 'cafe', priority: 'must', dwellMin: 0, candidates: [far] }, { category: 'pharmacy', priority: 'must', dwellMin: 0, candidates: [near] }] });
    expect(r.chosen.map((c) => c.place.name)).toEqual(['Near', 'Far']);
    expect(r.explanation.join(' ')).toMatch(/saves about \d+ min/);
  });
  test('fewest_stops drops optional stops', () => {
    const o = { lat: 47.5, lng: -52.8 }, d = { lat: 47.5, lng: -52.7 };
    const r = chooseStops({ origin: o, dest: d, keepOrder: true, objective: 'fewest_stops', departMs: 0,
      requests: [{ category: 'cafe', priority: 'prefer', dwellMin: 10, candidates: [{ placeId: 'c', name: 'C', lat: 47.5, lng: -52.75 }] }] });
    expect(r.chosen).toEqual([]);
    expect(r.dropped[0].reason).toMatch(/fewest stops/);
  });
  test('estimator is symmetric and positive', () => {
    const a = { lat: 47.5, lng: -52.8 }, b = { lat: 47.6, lng: -52.7 };
    expect(estimateLegS(a, b)).toBeCloseTo(estimateLegS(b, a));
    expect(estimateLegS(a, b)).toBeGreaterThan(0);
  });
});

test('a required stop with every option closed is dropped alone; the other stops are still planned', () => {
  const o = { lat: 47.5, lng: -52.8 }, d = { lat: 47.5, lng: -52.7 };
  const closedNow = { periods: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ open: { day, hour: 7, minute: 0 }, close: { day, hour: 18, minute: 0 } })) };
  const always = { periods: [{ open: { day: 0, hour: 0, minute: 0 } }] };
  const r = chooseStops({ origin: o, dest: d, keepOrder: false, departMs: Date.parse('2026-12-20T02:50:00Z'), utcOffsetMin: -210, // 23:20 local
    requests: [
      { category: 'gas_station', priority: 'must', dwellMin: 5, candidates: [{ placeId: 'g', name: 'Gas 24h', lat: 47.5, lng: -52.75, openingHours: always }] },
      { category: 'cafe', priority: 'must', dwellMin: 15, candidates: [{ placeId: 'c', name: 'Day Cafe', lat: 47.5, lng: -52.76, openingHours: closedNow }] },
    ] });
  expect(r.chosen.map((c) => c.place.name)).toEqual(['Gas 24h']);
  expect(r.dropped.map((x) => x.request.category)).toEqual(['cafe']);
  expect(r.rejected).toEqual([{ name: 'Day Cafe', reason: 'closed at the planned arrival time' }]);
  expect(r.explanation[0]).toMatch(/No open cafe/);
});
