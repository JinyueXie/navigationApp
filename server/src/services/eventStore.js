// PostgreSQL persistence for the user's simulated / reported disruption events (survive a server restart).
import { query as dbQuery } from '../db/pool.js';
import { rowToEvent } from './roadEvents.js';

export function createEventStore({ query = dbQuery } = {}) {
  return {
    async load(userId) {
      const { rows } = await query('SELECT * FROM disruption_events WHERE user_id = $1 AND expires_at > now()', [userId]);
      return rows.map(rowToEvent);
    },
    async save(userId, e) {
      await query(
        `INSERT INTO disruption_events (id, user_id, type, title, lat, lng, radius_m, blocking, delay_s, source, verified, note, reported_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12,$13) ON CONFLICT (id) DO NOTHING`,
        [e.id, userId, e.type, e.title, e.location.lat, e.location.lng, e.radiusM, e.blocking, e.delayS, e.source, e.note, e.reportedAt, e.expiresAt],
      );
    },
    async remove(userId, id) {
      const { rowCount } = await query('DELETE FROM disruption_events WHERE user_id = $1 AND id = $2', [userId, id]);
      return rowCount > 0;
    },
    async clear(userId) { await query('DELETE FROM disruption_events WHERE user_id = $1', [userId]); },
  };
}
