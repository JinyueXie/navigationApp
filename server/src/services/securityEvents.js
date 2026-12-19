// Security audit log: who did what to which account, when, from which network (prefix only).
// Append-only for the API role (GRANT SELECT, INSERT). Kept 180 days (purge_expired_data).
// Never store passwords, tokens, codes or full IP addresses here.
import { query } from '../db/pool.js';
import { ipPrefix } from '../lib/authCrypto.js';

export const EVENT_TYPES = [
  'register', 'email_verified', 'login_succeeded', 'login_failed', 'login_blocked', 'account_locked',
  'mfa_failed', 'token_refreshed', 'refresh_token_reuse', 'logout', 'session_revoked', 'sessions_revoked_all',
  'password_changed', 'password_reset_requested', 'password_reset', 'mfa_enabled', 'mfa_disabled',
  'recovery_code_used', 'role_changed', 'admin_disabled_user', 'admin_enabled_user', 'admin_revoked_sessions', 'account_deleted',
];

export async function logSecurityEvent({ type, userId = null, actorId = null, sessionId = null, req = null, details = {} }) {
  try {
    await query(
      `INSERT INTO security_events (user_id, actor_id, type, session_id, ip_prefix, user_agent, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId, actorId, type, sessionId, req ? ipPrefix(req.ip) : null, req?.get?.('user-agent')?.slice(0, 200) ?? null, details],
    );
  } catch (err) {
    // Audit failure must be visible to operators but must not leak to the client.
    req?.log?.error({ err, type }, 'security event write failed');
  }
}

export async function listSecurityEvents({ userId, type, limit = 50 }) {
  const { rows } = await query(
    `SELECT id, user_id, actor_id, type, session_id, ip_prefix, user_agent, details, created_at
       FROM security_events
      WHERE ($1::uuid IS NULL OR user_id = $1) AND ($2::text IS NULL OR type = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [userId ?? null, type ?? null, limit],
  );
  return rows;
}
