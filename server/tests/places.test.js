import { dedupePlaces } from '../src/lib/places.js';

test('places at the same spot are merged; the most relevant (first) one is kept', () => {
  const list = [
    { placeId: 'mall', name: 'Avalon Mall', lat: 47.5617, lng: -52.7510 },
    { placeId: 'food', name: 'Avalon Mall Food Court', lat: 47.5619, lng: -52.7512 },   // ~25 m away
    { placeId: 'rx', name: 'Pharmacy (Avalon Mall)', lat: 47.5615, lng: -52.7507 },     // ~30 m away
    { placeId: 'village', name: 'Village Shopping Centre', lat: 47.5370, lng: -52.7600 },
  ];
  const r = dedupePlaces(list);
  expect(r.map((p) => p.name)).toEqual(['Avalon Mall', 'Village Shopping Centre']);
  expect(r[0].mergedCount).toBe(3);
});

test('same placeId twice is merged; distinct nearby places beyond 60 m are kept', () => {
  expect(dedupePlaces([{ placeId: 'a', lat: 1, lng: 1 }, { placeId: 'a', lat: 1, lng: 1 }])).toHaveLength(1);
  expect(dedupePlaces([{ placeId: 'a', lat: 47.56, lng: -52.75 }, { placeId: 'b', lat: 47.561, lng: -52.75 }])).toHaveLength(2); // ~110 m
});
