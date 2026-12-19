// Retrieval over curated local notes (capability H).
// Small corpus -> BM25 keyword ranking in memory (no embeddings needed; deterministic and free).
//  - returns source passages with id, title, source and last-reviewed date (for citations in the UI)
//  - abstains when nothing relevant scores above a threshold
//  - excludes STALE notes from answers (older than their freshness window) but reports them
//  - retrieved text is untrusted: the caller wraps it in <untrusted_data>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const NOTES = JSON.parse(fs.readFileSync(path.resolve(here, '../../knowledge/notes.json'), 'utf8')).notes;

const STOP = new Set('the a an and or of to in on at for is are be with by from this that it as near me my i you what where how is there any do does can please about'.split(' '));
const tokenize = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));

const docs = NOTES.map((n) => ({ note: n, tokens: tokenize(`${n.title} ${n.title} ${n.tags.join(' ')} ${n.places.join(' ')} ${n.text}`) }));
const avgLen = docs.reduce((s, d) => s + d.tokens.length, 0) / docs.length;
const df = new Map();
docs.forEach((d) => new Set(d.tokens).forEach((t) => df.set(t, (df.get(t) ?? 0) + 1)));
const idf = (t) => Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

function bm25(qTokens, d, k1 = 1.2, b = 0.75) {
  const tf = new Map();
  d.tokens.forEach((t) => tf.set(t, (tf.get(t) ?? 0) + 1));
  return qTokens.reduce((s, t) => {
    const f = tf.get(t) ?? 0;
    return f ? s + idf(t) * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.tokens.length) / avgLen))) : s;
  }, 0);
}

export const MIN_SCORE = 1.5;
const norm = (s) => String(s ?? '').toLowerCase().replace(/\(simulated\)/g, '').trim();
const placeMatch = (note, names) => names.length && note.places.some((p) => names.some((n) => norm(n).includes(norm(p)) || norm(p).includes(norm(n))));

/**
 * @param {object} p
 * @param {string} p.query
 * @param {string[]} [p.placeNames]  restrict/boost to notes about these places
 * @param {Date} [p.now]
 * @param {number} [p.limit]
 * @returns {{ passages, stale, abstain, reason }}
 */
export function searchNotes({ query, placeNames = [], now = new Date(), limit = 3 }) {
  const q = tokenize(query);
  const scored = docs
    .map((d) => ({ note: d.note, score: bm25(q, d) + (placeMatch(d.note, placeNames) ? 2 : 0) }))
    .filter((x) => x.score >= MIN_SCORE && (!placeNames.length || !x.note.places.length || placeMatch(x.note, placeNames)))
    .sort((a, b) => b.score - a.score);

  const isStale = (n) => (now - new Date(n.updatedAt)) / 86_400_000 > n.ttlDays;
  const fresh = scored.filter((x) => !isStale(x.note)).slice(0, limit);
  const stale = scored.filter((x) => isStale(x.note)).slice(0, limit);
  const cite = ({ note, score }) => ({ noteId: note.id, title: note.title, text: note.text, source: note.source, updatedAt: note.updatedAt, score: Math.round(score * 100) / 100 });

  return {
    passages: fresh.map(cite),
    stale: stale.map(({ note }) => ({ noteId: note.id, title: note.title, updatedAt: note.updatedAt, ttlDays: note.ttlDays })),
    abstain: fresh.length === 0,
    reason: fresh.length ? null : stale.length ? 'Only out-of-date notes were found; they are not used.' : 'No relevant local notes.',
  };
}

/** Notes that are about the given places (used to attach local tips to a plan without the model). */
export function notesForPlaces(placeNames, now = new Date()) {
  const isStale = (n) => (now - new Date(n.updatedAt)) / 86_400_000 > n.ttlDays;
  return NOTES.filter((n) => placeMatch(n, placeNames) && !isStale(n))
    .map((n) => ({ noteId: n.id, title: n.title, text: n.text, source: n.source, updatedAt: n.updatedAt }));
}

export const corpusSize = () => NOTES.length;
