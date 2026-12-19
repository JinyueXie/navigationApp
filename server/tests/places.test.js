import { dedupePlaces, resolvePlaces } from '../src/lib/places.js';
import { normalizeAddress, normalizeName, distinguishers } from '../src/lib/placeResolution.js';

const mall = { provider: 'google', placeId: 'mall', name: 'Avalon Mall', address: '48 Kenmount Rd, St. John\'s, NL', lat: 47.5617, lng: -52.7510, types: ['shopping_mall'] };
const village = { provider: 'google', placeId: 'village', name: 'Village Shopping Centre', address: '430 Topsail Rd', lat: 47.5370, lng: -52.7600, types: ['shopping_mall'] };

describe('standardization', () => {
  test('addresses: abbreviations, case, punctuation, city/postal code dropped', () => {
    expect(normalizeAddress('48 Kenmount Rd., St. John\'s, NL A1B 1W3')).toBe('48 kenmount road');
    expect(normalizeAddress('48 KENMOUNT ROAD')).toBe('48 kenmount road');
  });
  test('names: accents, "&", filler words', () => {
    expect(normalizeName('The Café & Bakery (simulated)')).toBe('cafe bakery');
  });
  test('distinguishing words are detected', () => {
    expect(distinguishers('MUN North Campus')).toEqual(['campus', 'north']);
    expect(distinguishers('YYT Terminal 2')).toEqual(['terminal 2']);
    expect(distinguishers('Avalon Mall')).toEqual([]);
  });
});

describe('dedupe and merge', () => {
  test('same provider placeId twice -> one target', () => {
    const r = resolvePlaces([mall, { ...mall }]);
    expect(r.candidates).toHaveLength(1);
    expect(r.stats).toMatchObject({ raw: 2, afterIdDedupe: 1 });
  });

  test('same place listed under another id and name (same street address) -> merged, alias kept', () => {
    const dup = { ...mall, placeId: 'mall-2', name: 'Avalon Mall Shopping Centre', address: '48 Kenmount Road', lat: 47.5619, lng: -52.7513, openingHours: { periods: [] } };
    const r = resolvePlaces([mall, dup]);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]).toMatchObject({ placeId: 'mall', mergedFrom: ['mall-2'], aliases: ['Avalon Mall Shopping Centre'] });
    expect(r.candidates[0].openingHours).toEqual({ periods: [] }); // gap filled from the duplicate
  });

  test('different businesses at the same spot are NOT merged', () => {
    const a = { placeId: 'tim', name: 'Tim Hortons', lat: 47.56, lng: -52.75, types: ['cafe'] };
    const b = { placeId: 'shell', name: 'Shell', lat: 47.5601, lng: -52.75, types: ['gas_station'] };
    expect(dedupePlaces([a, b])).toHaveLength(2);
  });

  test('same chain name at two locations far apart stays two targets', () => {
    const a = { placeId: 'a', name: 'Tim Hortons', lat: 47.56, lng: -52.75, types: ['cafe'] };
    const b = { placeId: 'b', name: 'Tim Hortons', lat: 47.58, lng: -52.70, types: ['cafe'] };
    const r = resolvePlaces([a, b], 'Tim Hortons');
    expect(r.status).toBe('multiple');
  });

  test('different campuses / entrances of one place are never merged', () => {
    const n = { placeId: 'n', name: 'Memorial University North Campus', lat: 47.5737, lng: -52.7329, types: ['university'] };
    const s = { placeId: 's', name: 'Memorial University South Campus', lat: 47.5738, lng: -52.7330, types: ['university'] };
    const r = resolvePlaces([n, s], 'Memorial University');
    expect(r.candidates).toHaveLength(2);
    expect(r.status).toBe('multiple');
    expect(r.reason).toMatch(/campuses|buildings|entrances/);
  });
});

describe('grouping inside a place', () => {
  test('shops inside a mall are grouped under it; entrances are kept as access points', () => {
    const list = [
      mall,
      { placeId: 'food', name: 'Avalon Mall Food Court', lat: 47.5619, lng: -52.7512, types: ['restaurant'] },
      { placeId: 'rx', name: 'Pharmacy (Avalon Mall)', lat: 47.5615, lng: -52.7507, types: ['pharmacy'] },
      { placeId: 'north', name: 'Avalon Mall North Entrance', lat: 47.5631, lng: -52.7507, types: ['entrance'] },
      village,
    ];
    const r = resolvePlaces(list, 'mall');
    expect(r.candidates.map((p) => p.placeId)).toEqual(['mall', 'village']);
    expect(r.candidates[0].within.map((p) => p.placeId)).toEqual(['food', 'rx']);
    expect(r.candidates[0].accessPoints.map((p) => p.placeId)).toEqual(['north']);
    expect(r.status).toBe('multiple'); // "the mall" is still ambiguous: two different malls
  });

  test('a pharmacy search (no mall in the results) is not grouped', () => {
    const rx = { placeId: 'rx', name: 'Pharmacy (Avalon Mall)', lat: 47.5615, lng: -52.7507, types: ['pharmacy'] };
    expect(resolvePlaces([rx]).candidates[0]).not.toHaveProperty('within');
  });
});

describe('decision: continue or ask', () => {
  test('nothing -> none', () => expect(resolvePlaces([], 'Atlantis').status).toBe('none'));
  test('one target after cleanup -> unique, continue', () => {
    const r = resolvePlaces([mall, { ...mall, placeId: 'x', name: 'Avalon Mall', lat: 47.5618 }], 'Avalon Mall');
    expect(r).toMatchObject({ status: 'unique', selectedPlaceId: 'mall' });
  });
  test('exact name match among unrelated keyword matches -> unique, others are alternatives', () => {
    const r = resolvePlaces([village, mall], 'Avalon Mall');
    expect(r).toMatchObject({ status: 'unique', selectedPlaceId: 'mall' });
    expect(r.candidates).toHaveLength(2);
  });
  test('generic words ("the mall") -> multiple, ask', () => {
    expect(resolvePlaces([mall, village], 'the mall').status).toBe('multiple');
  });
});
