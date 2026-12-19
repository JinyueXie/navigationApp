// Idempotency for trip mutations. Client sends `Idempotency-Key: <uuid>`.
// Same key + same request  -> replay stored response (no duplicate trip).
// Same key + different body -> 409.
import crypto from 'node:crypto';
import { query } from '../db/pool.js';
import { badRequest, conflict } from '../lib/errors.js';

export function idempotent({ required = true } = {}) {
  return async (req, res, next) => {
    const key = req.get('idempotency-key');
    if (!key) return required ? next(badRequest('Idempotency-Key header is required')) : next();
    if (key.length < 8 || key.length > 128) return next(badRequest('Invalid Idempotency-Key'));

    const hash = crypto.createHash('sha256').update(`${req.method} ${req.originalUrl} ${JSON.stringify(req.body ?? {})}`).digest('hex');
    try {
      const ins = await query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
        [req.user.id, key, hash],
      );
      if (!ins.rowCount) {
        const { rows } = await query('SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE user_id=$1 AND key=$2', [req.user.id, key]);
        const prev = rows[0];
        if (prev.request_hash !== hash) return next(conflict('Idempotency-Key reused with a different request'));
        if (prev.response_status == null) return next(conflict('Request with this Idempotency-Key is still in progress'));
        res.set('Idempotent-Replay', 'true');
        return res.status(prev.response_status).json(prev.response_body);
      }
      // capture the response so it can be replayed
      const json = res.json.bind(res);
      res.json = (body) => {
        const store = res.statusCode < 500
          ? query('UPDATE idempotency_keys SET response_status=$3, response_body=$4 WHERE user_id=$1 AND key=$2', [req.user.id, key, res.statusCode, body])
          : query('DELETE FROM idempotency_keys WHERE user_id=$1 AND key=$2', [req.user.id, key]); // allow retry after server error
        store.catch(() => {}).finally(() => json(body));
        return res;
      };
      next();
    } catch (e) { next(e); }
  };
}
