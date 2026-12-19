// PostgreSQL persistence for planner conversations (short-lived session context), so a server restart keeps
// a plan that is waiting for Confirm, the places found so far and the chat history. Expires after 30 minutes.
// Privacy: the user's own position ("current_location") is stored rounded to ~100 m; nothing else is added.
import { query as dbQuery } from '../db/pool.js';

const round3 = (v) => Math.round(v * 1000) / 1000;
const coarse = (p) => (p && p.placeId === 'current_location' ? { ...p, lat: round3(p.lat), lng: round3(p.lng) } : p);

export function serialize(c) {
  return {
    v: 1, messages: c.messages, originalRequest: c.originalRequest, lastRunId: c.lastRunId ?? null,
    places: [...c.places.entries()].map(([k, p]) => [k, coarse(p)]),
    pending: c.pending ? { ...c.pending, origin: coarse(c.pending.origin) } : null,
    activeTrip: c.activeTrip ?? null, updatedAt: c.updatedAt,
  };
}
export function deserialize(id, userId, s) {
  return {
    id, userId, messages: s.messages ?? [], places: new Map(s.places ?? []), pending: s.pending ?? null,
    originalRequest: s.originalRequest ?? null, activeTrip: s.activeTrip ?? null, lastRunId: s.lastRunId ?? null, updatedAt: s.updatedAt ?? Date.now(),
  };
}

export function createConversationStore({ query = dbQuery, ttlMs = 30 * 60_000 } = {}) {
  return {
    async load(id, userId) {
      const { rows: [r] } = await query('SELECT state FROM agent_conversations WHERE id = $1 AND user_id = $2 AND expires_at > now()', [id, userId]);
      return r ? deserialize(id, userId, r.state) : null;
    },
    async save(c) {
      await query(
        `INSERT INTO agent_conversations (id, user_id, state, updated_at, expires_at) VALUES ($1, $2, $3, now(), now() + make_interval(secs => $4))
         ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now(), expires_at = EXCLUDED.expires_at
         WHERE agent_conversations.user_id = EXCLUDED.user_id`,
        [c.id, c.userId, serialize(c), ttlMs / 1000],
      );
    },
    async purgeExpired() { await query('DELETE FROM agent_conversations WHERE expires_at < now()'); },
  };
}
