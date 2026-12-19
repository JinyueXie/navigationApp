import { searchNotes, notesForPlaces } from '../src/services/retrieval.js';

const NOW = new Date('2026-12-19T12:00:00Z');

test('finds the right note and returns a citation (id, source, date)', () => {
  const r = searchNotes({ query: 'accessible entrance', placeNames: ['Avalon Mall'], now: NOW });
  expect(r.abstain).toBe(false);
  expect(r.passages[0]).toMatchObject({ noteId: 'N001', source: expect.stringMatching(/curated/), updatedAt: '2026-11-20' });
});

test('abstains when nothing relevant exists', () => {
  const r = searchNotes({ query: 'helicopter landing pad rooftop', now: NOW });
  expect(r).toMatchObject({ abstain: true, passages: [], reason: 'No relevant local notes.' });
});

test('stale notes are excluded from answers but reported', () => {
  const r = searchNotes({ query: 'parking', placeNames: ['Village Shopping Centre'], now: NOW });
  expect(r.passages.map((p) => p.noteId)).not.toContain('N003');
  expect(r.stale.map((p) => p.noteId)).toContain('N003');
  expect(r.abstain).toBe(true);
  expect(r.reason).toMatch(/out-of-date/);
});

test('notes about other places are not returned for a place-specific question', () => {
  const r = searchNotes({ query: 'accessible parking', placeNames: ['Avalon Mall'], now: NOW });
  expect(r.passages.every((p) => ['N001', 'N002', 'N008'].includes(p.noteId))).toBe(true);
});

test('notesForPlaces attaches fresh notes for plan places (handles "(simulated)" names)', () => {
  expect(notesForPlaces(['Avalon Mall', 'Kenmount Fuel (simulated)'], NOW).map((n) => n.noteId)).toEqual(['N001', 'N002', 'N007']);
});
