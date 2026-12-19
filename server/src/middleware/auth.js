// Authentication middleware.
//   Access token : opaque, 32 random bytes, ACCESS_TOKEN_TTL_MIN (15 min), sent as "Authorization: Bearer".
//   Refresh token: opaque, rotated on every use, REFRESH_TOKEN_TTL_DAYS (30 d). Browsers get it in an
//                  HttpOnly + SameSite=Strict cookie scoped to /api/auth, so page scripts cannot read it.
// Only SHA-256 hashes of either token are stored. One `sessions` row = one signed-in device.
import { query } from '../db/pool.js';
import { AppError, unauthorized } from '../lib/errors.js';
import { hashToken } from '../lib/authCrypto.js';
import { config } from '../config/index.js';

export { hashToken };
export { issueSession } from '../services/authService.js';

const TOUCH_EVERY_MS = 5 * 60_000; // update last_used_at at most every 5 min (no write per request)

export async function requireAuth(req, _res, next) {
  try {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw unauthorized();
    const h = hashToken(token);
    const { rows: [row] } = await query(
      `SELECT s.id AS session_id, (s.expires_at <= now()) AS expired, s.revoked_at, s.last_used_at,
              u.id, u.email, u.display_name, u.role, u.status, u.email_verified_at, u.mfa_enabled,
              u.save_history, u.history_retention_days
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1`, [h]);
    if (!row || row.revoked_at) throw unauthorized('Session expired or invalid');
    if (row.expired) throw new AppError(401, 'TOKEN_EXPIRED', 'Access token expired; refresh it');
    if (row.status !== 'active') throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled. Contact support.');

    const { session_id: sessionId, expired: _e, revoked_at: _r, last_used_at: lastUsed, ...user } = row;
    req.user = user;
    req.sessionId = sessionId;
    req.tokenHash = h;
    if (!lastUsed || Date.now() - lastUsed.getTime() > TOUCH_EVERY_MS) {
      query('UPDATE sessions SET last_used_at = now() WHERE id = $1', [sessionId]).catch(() => {});
    }
    next();
  } catch (e) { next(e); }
}

/** Role check. Runs after requireAuth. Authorization is always decided on the server. */
export const requireRole = (role) => (req, _res, next) =>
  next(req.user?.role === role ? undefined : new AppError(403, 'FORBIDDEN', 'You do not have permission to do this.'));

// ---------- refresh-token cookie ----------
export const REFRESH_COOKIE = 'hn_refresh';

export function setRefreshCookie(res, token, expiresAt) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.NODE_ENV === 'production',
    path: '/api/auth',
    expires: new Date(expiresAt),
  });
}

export const clearRefreshCookie = (res) =>
  res.clearCookie(REFRESH_COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.NODE_ENV === 'production', path: '/api/auth' });

export function readCookie(req, name) {
  for (const part of (req.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
