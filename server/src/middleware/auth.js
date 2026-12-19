// Authentication: opaque bearer tokens, SHA-256 hashed at rest.
// ASSUMPTION (documented in README): Day-1 uses a passwordless dev login. In production this
// would be replaced by an OIDC provider; the rest of the API only relies on req.user.
import crypto from 'node:crypto';
import { query } from '../db/pool.js';
import { unauthorized } from '../lib/errors.js';
import { config } from '../config/index.js';

export const hashToken = (t) => crypto.createHash('sha256').update(t).digest();

export async function issueSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.SESSION_TTL_HOURS * 3600_000);
  await query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [userId, hashToken(token), expires]);
  return { token, expiresAt: expires.toISOString() };
}

export async function requireAuth(req, _res, next) {
  try {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw unauthorized();
    const { rows } = await query(
      `SELECT u.id, u.email, u.display_name, u.save_history, u.history_retention_days
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [hashToken(token)],
    );
    if (!rows[0]) throw unauthorized('Session expired or invalid');
    req.user = rows[0];
    req.tokenHash = hashToken(token);
    next();
  } catch (e) { next(e); }
}
