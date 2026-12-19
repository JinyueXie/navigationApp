// Place resolution: turn raw provider results into the set of REAL navigation targets, then decide
// whether we can continue or must ask the user.
//
//   provider results
//     -> 1. standardize   (normalized name, address, distinguishing words such as campus/entrance)
//     -> 2. exact dedupe  (same provider + placeId)
//     -> 3. merge         (same place listed twice: similar name/address AND close together)
//     -> 4. group         (shops inside a mall -> `within`; entrances/terminals/parking -> `accessPoints`)
//     -> 5. decide        none | unique (continue) | multiple (ask the user to choose)
//
// Deterministic, no AI. Rule of thumb: merge only when we are confident it is the same target;
// different campuses, buildings, entrances or terminals stay separate because they are different
// places to drive to. When in doubt, we ask (the assessment's "never guess" rule).
import { haversine } from './geo.js';

export const MERGE_RADIUS_M = 150;    // same listing reported twice is usually within this
export const SAME_SPOT_M = 30;        // very close + somewhat similar name -> same place
export const CONTAINER_RADIUS_M = 400; // a shop "in" a mall is within this of the mall's point

// Results that ARE an address or street (not a business at one).
const ADDRESS_TYPES = new Set(['route', 'street_address', 'premise', 'subpremise', 'intersection']);
const CONTAINER_TYPES = new Set(['shopping_mall', 'university', 'airport', 'hospital', 'stadium', 'campus', 'school', 'park']);

// Words that make two otherwise-identical names DIFFERENT navigation targets.
const DISTINGUISHER = /\b(north|south|east|west|upper|lower|campus|building|bldg|tower|terminal|entrance|entry|gate|door|wing|level|parking|lot|garage|block|annex|pavilion)\b(\s+(?:[a-z]|\d+)\b)?/g;
const ACCESS_POINT = /\b(entrance|entry|gate|door|terminal|parking|lot|garage)\b/;

const ADDRESS_ABBR = {
  rd: 'road', st: 'street', ave: 'avenue', av: 'avenue', blvd: 'boulevard', dr: 'drive', hwy: 'highway',
  ln: 'lane', ct: 'court', pl: 'place', cres: 'crescent', pkwy: 'parkway', n: 'north', s: 'south', e: 'east', w: 'west',
};
const NAME_STOP = new Set(['the', 'of', 'and', 'at', 'a', 'an', 'simulated', 'inc', 'ltd']);

const fold = (s = '') => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function normalizeName(name = '') {
  return fold(name).split(' ').filter((w) => w && !NAME_STOP.has(w)).join(' ');
}

export function normalizeAddress(address = '') {
  // Keep the street part only: "48 Kenmount Rd, St. John's, NL A1B 1W3" -> "48 kenmount road"
  const street = String(address).split(',')[0];
  return fold(street).split(' ').map((w) => ADDRESS_ABBR[w] ?? w).join(' ');
}

export function distinguishers(name = '') {
  const n = fold(name);
  return [...n.matchAll(DISTINGUISHER)].map((m) => m[0].trim()).sort();
}

const tokens = (s) => new Set(s.split(' ').filter(Boolean));
export function nameSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;
  const A = tokens(a), B = tokens(b);
  const inter = [...A].filter((t) => B.has(t)).length;
  return inter / (A.size + B.size - inter);
}

const typesOverlap = (a, b) => !a.types?.length || !b.types?.length || a.types.some((t) => b.types.includes(t));
const hasPoint = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng);
const dist = (a, b) => (hasPoint(a) && hasPoint(b) ? haversine(a, b) : Infinity);
const sameStreetAddress = (a, b) => Boolean(a._addr && a._addr === b._addr && /^\d/.test(a._addr));

/** 1. Standardize: add private comparison keys (removed before returning). */
function standardize(p) {
  const nameKey = normalizeName(p.name);
  const base = nameKey.replace(DISTINGUISHER, ' ').replace(/\s+/g, ' ').trim();
  return {
    ...p,
    _name: nameKey,
    _base: base || nameKey, // name without campus/entrance words, e.g. "avalon mall"
    _addr: normalizeAddress(p.address),
    _dist: distinguishers(p.name).join('|'),
    _aliases: new Set([nameKey, ...(p.aliases ?? []).map(normalizeName)]),
  };
}

/** 3. Same real-world target? */
export function isSamePlace(a, b) {
  if (a._dist !== b._dist) return false; // North Campus vs South Campus, Gate A vs Gate B: different targets
  if (!typesOverlap(a, b)) return false;  // a mall and the food court inside it are not the same target
  const d = dist(a, b);
  const sim = Math.max(...[...a._aliases].flatMap((x) => [...b._aliases].map((y) => nameSimilarity(x, y))));
  if (sameStreetAddress(a, b) && d <= MERGE_RADIUS_M && sim >= 0.3) return true;
  if (d <= MERGE_RADIUS_M && sim >= 0.85) return true;
  if (d <= SAME_SPOT_M && sim >= 0.5) return true;
  return false;
}

function mergeInto(keep, dup) {
  keep.mergedFrom = [...(keep.mergedFrom ?? []), dup.placeId].filter((id, i, arr) => id !== keep.placeId && arr.indexOf(id) === i);
  dup._aliases.forEach((a) => keep._aliases.add(a));
  if (dup.name && normalizeName(dup.name) !== keep._name) keep.aliases = [...new Set([...(keep.aliases ?? []), dup.name])];
  // Fill gaps from the duplicate, never overwrite what the better-ranked record says
  for (const k of ['address', 'openingHours', 'accessibility', 'fuelTypes', 'evConnectors', 'description']) {
    if (keep[k] == null && dup[k] != null) keep[k] = dup[k];
  }
  keep.mergedCount = (keep.mergedCount ?? 1) + (dup.mergedCount ?? 1);
}

const isContainer = (p) => (p.types ?? []).some((t) => CONTAINER_TYPES.has(t));

/** 4. Is `child` inside / an access point of `parent`? */
function belongsTo(child, parent) {
  // Only a main listing (no campus/entrance words) can be a parent. Another campus/building that is
  // itself a container (e.g. "North Campus") is a separate destination, never a child.
  if (child === parent || !isContainer(parent) || parent._dist !== '' || isContainer(child)) return false;
  if (dist(child, parent) > CONTAINER_RADIUS_M) return false;
  const named = child._name.includes(parent._base) || [...parent._aliases].some((a) => child._name.includes(a));
  return named || sameStreetAddress(child, parent);
}

const strip = ({ _name, _base, _addr, _dist, _aliases, ...p }) => p;

/**
 * Resolve raw provider places for a query.
 * Returns { status, selectedPlaceId, candidates, reason, stats }.
 *   candidates: top-level navigation targets, best first; each may carry
 *     mergedFrom (duplicate listings merged into it), aliases,
 *     within (places inside it, e.g. shops in a mall), accessPoints (entrances/terminals/parking).
 */
export function resolvePlaces(list, query = '') {
  const raw = Array.isArray(list) ? list : [];
  // 2. exact duplicates by provider id
  const byId = new Map();
  const ordered = [];
  for (const p of raw) {
    const s = standardize(p);
    const key = `${p.provider ?? ''}:${p.placeId ?? ''}`;
    if (p.placeId && byId.has(key)) { mergeInto(byId.get(key), s); continue; }
    if (p.placeId) byId.set(key, s);
    ordered.push(s);
  }
  const afterId = ordered.length;

  // 3. fuzzy merge of the same place listed more than once
  const merged = [];
  for (const p of ordered) {
    const same = merged.find((k) => isSamePlace(k, p));
    if (same) mergeInto(same, p); else merged.push(p);
  }
  const afterMerge = merged.length;

  // 4. group places that are inside / an access point of a container in the same result list
  const top = [];
  const children = new Map(); // parent placeId -> { within, accessPoints }
  for (const p of merged) {
    const parent = merged.find((c) => c !== p && belongsTo(p, c));
    if (!parent) { top.push(p); continue; }
    const g = children.get(parent.placeId) ?? { within: [], accessPoints: [] };
    const slim = { placeId: p.placeId, name: p.name, address: p.address ?? null, lat: p.lat, lng: p.lng, source: p.source, provider: p.provider };
    (ACCESS_POINT.test(p._name) ? g.accessPoints : g.within).push(slim);
    children.set(parent.placeId, g);
  }
  const candidates = top.map((p) => {
    const g = children.get(p.placeId);
    return strip({ ...p, ...(g?.within.length ? { within: g.within } : {}), ...(g?.accessPoints.length ? { accessPoints: g.accessPoints } : {}) });
  });

  // 5. decide
  const stats = { raw: raw.length, afterIdDedupe: afterId, afterMerge, grouped: afterMerge - top.length, targets: top.length };
  if (!top.length) return { status: 'none', selectedPlaceId: null, candidates, reason: 'No verified place matched.', stats };
  if (top.length === 1) return { status: 'unique', selectedPlaceId: top[0].placeId, candidates, reason: 'One navigation target after removing duplicates.', stats };

  // Several targets: continue only if exactly one is an exact name/alias match for what the user typed.
  const q = normalizeName(query);
  const exact = q ? top.filter((p) => p._aliases.has(q)) : [];
  // ...and no other target is a variant of the same name (another campus/building of it): then we must ask.
  const variants = exact.length === 1 ? top.filter((p) => p !== exact[0] && p._base.includes(q)) : [];
  if (exact.length === 1 && variants.length === 0) {
    return { status: 'unique', selectedPlaceId: exact[0].placeId, candidates, reason: `Exact name match for "${query}"; others are listed as alternatives.`, stats };
  }
  // The user typed a street/address ("Elizabeth Ave"): if exactly one result IS that street or address,
  // that is the target; businesses located on the street are only alternatives (a start point needs no business).
  const qAddr = normalizeAddress(query);
  const addressHits = qAddr ? top.filter((p) => (p.types ?? []).some((t) => ADDRESS_TYPES.has(t)) && (normalizeAddress(p.name) === qAddr || p._addr === qAddr)) : [];
  if (addressHits.length === 1) {
    return { status: 'unique', selectedPlaceId: addressHits[0].placeId, candidates, reason: `"${query}" is an address/street and one result is exactly that; places on it are alternatives.`, stats };
  }
  const sameBase = top.every((p) => p._base.includes(top[0]._base) || top[0]._base.includes(p._base));
  return {
    status: 'multiple', selectedPlaceId: null, candidates, stats,
    reason: !sameBase ? 'Several different places match: the user must choose.'
      : top.some((p) => p._dist) ? 'Same place name, but different campuses/buildings/entrances: the user must choose.'
        : 'Several locations with this name (e.g. branches of a chain): the user must choose.',
  };
}

/** Back-compat helper: just the de-duplicated, grouped list. */
export const dedupePlaces = (list) => resolvePlaces(list).candidates;
