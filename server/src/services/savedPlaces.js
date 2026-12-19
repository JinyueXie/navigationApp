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
  .replace(/['\u2019]/g, '')
  .replace(/[^a-z0-9-]+/g, ' ')
  .trim();

/** "  My Home! " -> "home"; "the Office" -> "office"; "Mom's place" -> "moms place". Unique per user; used for matching. */
export function labelKey(label) {
  return words(label).replace(/^(my|the|our) /, '').slice(0, 40).trim();
}

/** Saved places whose label the text mentions as a whole word/phrase ("take me home" -> Home, not "homestead"). */
export function mentionedIn(text, saved) {
  const t = ` ${words(text)} `;
  return saved.filter((s) => s.labelKey && t.includes(` ${s.labelKey} `));
}

/** The saved place a geocode query refers to, if the whole query is a saved label ("home", "my work"). */
export function savedForQuery(q, saved) {
  const k = labelKey(q);
  return saved.find((s) => s.labelKey === k) ?? null;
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
