// Usual destinations (capability D): places the user saves explicitly under a label ("Home", "Work", "Gym").
// - Only verified places: on save the server looks the place up again with the maps provider and stores the
//   provider's record (never coordinates typed or edited by the client).
// - Never inferred from trips or location history.
// - Relevant-only retrieval: the planner only receives the saved places the user's message actually mentions.
import crypto from 'node:crypto';
import { query as dbQuery } from '../db/pool.js';
import { AppError } from '../lib/errors.js';

export const MAX_SAVED_PLACES = 20;

const words = (s) => String(s ?? '')
  .toLowerCase()
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/['\u2019]s\b/g, '')            // possessive: "grandma's" -> "grandma"
  .replace(/['\u2019]/g, '')
  .replace(/[^a-z0-9-]+/g, ' ')
  .trim();

/** "  My Home! " -> "home"; "the Office" -> "office"; "Mom's place" -> "mom place". Unique per user; used for matching. */
export function labelKey(label) {
  return words(label).replace(/^(my|the|our) /, '').slice(0, 40).trim();
}

// Everyday words for the same usual destination: "my workplace" finds a place saved as "Work", "my house" finds "Home".
// An exact label always wins over a synonym (a user with both "Work" and "Office" gets the one they said).
const SYNONYMS = [
  ['home', 'house', 'my place', 'apartment', 'flat', 'condo'],
  ['work', 'workplace', 'office', 'job', 'my job', 'the office'],
  ['school', 'campus', 'university', 'college'],
  ['gym', 'fitness centre', 'fitness center'],
];
const variants = (key) => {
  const group = SYNONYMS.find((g) => g.includes(key));
  return group ? [key, ...group.filter((w) => w !== key)] : [key];
};
const has = (text, phrase) => ` ${text} `.includes(` ${phrase} `);
const keyOf = (s) => labelKey(s.label ?? s.labelKey); // recomputed from the label, so older rows match the same way

/** Saved places the text mentions, by label or an everyday synonym ("take me home", "drive to my workplace"). */
export function mentionedIn(text, saved) {
  const t = words(text);
  const exact = saved.filter((s) => keyOf(s) && has(t, keyOf(s)));
  const taken = new Set(exact.map(keyOf).flatMap(variants));
  const bySynonym = saved.filter((s) => !exact.includes(s) && keyOf(s) && !taken.has(keyOf(s)) && variants(keyOf(s)).slice(1).some((v) => has(t, v)));
  return [...exact, ...bySynonym];
}

// Words that can surround a label in a place query without making it a different place ("Gym, St. John's").
const FILLER = new Set(['my', 'the', 'our', 'to', 'at', 'place', 'st', 'saint', 'john', 'johns', 'nl', 'newfoundland', 'canada', 'address', 'location', 'please']);

/** The saved place a geocode query refers to ("home", "my workplace", "Gym, St. John's"), or null. */
export function savedForQuery(q, saved) {
  const k = labelKey(q);
  const exact = saved.find((s) => keyOf(s) === k);
  if (exact) return exact;
  const hits = mentionedIn(q, saved);
  if (hits.length !== 1) return null;
  // Only when the rest of the query is filler: "coffee near work" is a coffee shop, not Work.
  const hit = hits[0];
  const said = variants(keyOf(hit)).find((v) => has(words(q), v));
  const rest = ` ${words(q)} `.replace(` ${said} `, ' ').trim().split(/\s+/).filter(Boolean);
  return rest.every((w) => FILLER.has(w)) ? hit : null;
}

const rowToPlace = (r) => ({
  id: r.id, label: r.label, labelKey: r.label_key,
  place: { placeId: r.place_id, name: r.name, address: r.address, lat: r.lat, lng: r.lng, source: r.source, provider: r.provider },
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});

export function createSavedPlaces({ query = dbQuery } = {}) {
  return {
    async list(userId) {
      const { rows } = await query('SELECT * FROM saved_places WHERE user_id = $1 ORDER BY label', [userId]);
      return rows.map(rowToPlace);
    },

    /**
     * Save (or replace) a usual destination. `maps` re-verifies the place: it must come back from the provider with
     * the same placeId when searching for its name, otherwise nothing is saved.
     */
    async save(userId, { label, placeId, name }, maps) {
      const key = labelKey(label);
      if (!key) throw new AppError(400, 'BAD_REQUEST', 'Give the place a name, like "Home" or "Work".');
      const found = (await maps.geocode(name)).find((p) => p.placeId === placeId);
      if (!found || !Number.isFinite(found.lat) || !Number.isFinite(found.lng)) {
        throw new AppError(422, 'PLACE_NOT_VERIFIED', 'This place could not be verified with the maps provider, so it was not saved. Search for it again and pick a result.');
      }
      const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM saved_places WHERE user_id = $1 AND label_key <> $2', [userId, key]);
      if (n >= MAX_SAVED_PLACES) throw new AppError(400, 'TOO_MANY', `You can save up to ${MAX_SAVED_PLACES} places. Delete one first.`);
      const { rows: [r] } = await query(
        `INSERT INTO saved_places (id, user_id, label, label_key, place_id, name, address, lat, lng, source, provider)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (user_id, label_key) DO UPDATE SET label = EXCLUDED.label, place_id = EXCLUDED.place_id, name = EXCLUDED.name,
           address = EXCLUDED.address, lat = EXCLUDED.lat, lng = EXCLUDED.lng, source = EXCLUDED.source, provider = EXCLUDED.provider, updated_at = now()
         RETURNING *`,
        [crypto.randomUUID(), userId, String(label).trim().slice(0, 40), key, found.placeId, String(found.name).slice(0, 200),
          found.address ? String(found.address).slice(0, 300) : null, found.lat, found.lng, found.source === 'simulated' ? 'simulated' : 'provider', found.provider ?? null],
      );
      return rowToPlace(r);
    },

    async rename(userId, id, label) {
      const key = labelKey(label);
      if (!key) throw new AppError(400, 'BAD_REQUEST', 'Give the place a name, like "Home" or "Work".');
      try {
        const { rows: [r] } = await query(
          'UPDATE saved_places SET label = $3, label_key = $4, updated_at = now() WHERE id = $2 AND user_id = $1 RETURNING *',
          [userId, id, String(label).trim().slice(0, 40), key]);
        if (!r) throw new AppError(404, 'NOT_FOUND', 'Saved place not found.');
        return rowToPlace(r);
      } catch (e) {
        if (e.code === '23505') throw new AppError(409, 'CONFLICT', `You already have a saved place called "${label}".`);
        throw e;
      }
    },

    async remove(userId, id) {
      const { rowCount } = await query('DELETE FROM saved_places WHERE id = $2 AND user_id = $1', [userId, id]);
      return rowCount > 0;
    },

    async removeAll(userId) {
      await query('DELETE FROM saved_places WHERE user_id = $1', [userId]);
    },
  };
}
