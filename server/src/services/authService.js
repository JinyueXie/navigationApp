// Account lifecycle: register, verify email, sign in (password + optional TOTP), refresh with
// rotation and theft detection, device sessions, password change/reset, MFA, admin controls.
//
// Anti-enumeration rule: endpoints that take only an email (register, forgot password, resend
// verification) always return the same response; login returns one generic error for
// "no such account" and "wrong password", and does the same scrypt work in both cases.
import { query, withTx } from '../db/pool.js';
import { config } from '../config/index.js';
import { AppError, unauthorized, badRequest, notFound } from '../lib/errors.js';
import {
  hashPassword, verifyPassword, passwordProblem, randomToken, hashToken, ipPrefix,
  newTotpSecret, verifyTotp, otpauthUri, newRecoveryCodes, hashRecoveryCode, seal, unseal,
} from '../lib/authCrypto.js';
import { sendMail } from './mailer.js';
import { logSecurityEvent } from './securityEvents.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;
const REFRESH_RACE_GRACE_S = 10;

const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
const tooManyAttempts = () => new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again in 15 minutes or reset your password.');
const weakPassword = (why) => new AppError(400, 'WEAK_PASSWORD', why);

const USER_COLS = 'id, email, display_name, role, status, email_verified_at, mfa_enabled, save_history, history_retention_days';
export const publicUser = (u) => u && ({
  id: u.id, email: u.email, display_name: u.display_name, role: u.role,
  email_verified: Boolean(u.email_verified_at), mfa_enabled: u.mfa_enabled,
  save_history: u.save_history, history_retention_days: u.history_retention_days,
});

const deviceFrom = (req, label) => ({
  label: (label || summarizeUA(req.get('user-agent'))).slice(0, 80),
  ua: req.get('user-agent')?.slice(0, 200) ?? null,
  ip: ipPrefix(req.ip),
});

/** "Chrome on Windows" from a user-agent string; good enough for a device list. */
export function summarizeUA(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : ua ? 'App' : 'Unknown device';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

// ---------------------------------------------------------------------------
// Sessions (one row per device): short access token + rotating refresh token
// ---------------------------------------------------------------------------
function newTokenPair() {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  return {
    accessToken, refreshToken,
    accessExpiresAt: new Date(Date.now() + config.ACCESS_TOKEN_TTL_MIN * 60_000),
    refreshExpiresAt: new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
  };
}

const tokenResponse = (t, sessionId) => ({
  token: t.accessToken, // kept for older clients
  accessToken: t.accessToken,
  expiresAt: t.accessExpiresAt.toISOString(),
  refreshToken: t.refreshToken,
  refreshExpiresAt: t.refreshExpiresAt.toISOString(),
  sessionId,
});

export async function issueSession(userId, { req, method = 'password', deviceLabel } = {}) {
  const t = newTokenPair();
  const d = req ? deviceFrom(req, deviceLabel) : { label: deviceLabel ?? null, ua: null, ip: null };
  const { rows: [s] } = await query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, refresh_hash, refresh_expires_at,
                           device_label, user_agent, ip_prefix, auth_method, last_used_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now()) RETURNING id`,
    [userId, hashToken(t.accessToken), t.accessExpiresAt, hashToken(t.refreshToken), t.refreshExpiresAt, d.label, d.ua, d.ip, method],
  );
  return tokenResponse(t, s.id);
}

export async function refreshSession(refreshToken, req) {
  if (!refreshToken) throw unauthorized('Sign in again');
  const h = hashToken(refreshToken);
  const { rows: [s] } = await query(
    `SELECT s.id, s.user_id, s.revoked_at, s.refresh_expires_at, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.refresh_hash = $1`, [h]);

  if (!s) {
    // Not current. Was it a refresh token we already rotated away? Then someone is replaying it.
    const { rows: [old] } = await query(
      `SELECT id, user_id, revoked_at, (last_used_at > now() - make_interval(secs => $2)) AS just_rotated
         FROM sessions WHERE prev_refresh_hash = $1`, [h, REFRESH_RACE_GRACE_S]);
    if (old && !old.revoked_at) {
      if (old.just_rotated) throw new AppError(409, 'REFRESH_RACE', 'Token was just refreshed by another tab. Retry.');
      await query(`UPDATE sessions SET revoked_at = now(), revoke_reason = 'refresh_token_reuse' WHERE id = $1`, [old.id]);
      await logSecurityEvent({ type: 'refresh_token_reuse', userId: old.user_id, sessionId: old.id, req });
    }
    throw unauthorized('Sign in again');
  }
  if (s.revoked_at || s.refresh_expires_at < new Date() || s.status !== 'active') throw unauthorized('Sign in again');

  const t = newTokenPair();
  // Compare-and-swap on the old refresh hash so two concurrent refreshes cannot both win.
  const { rowCount } = await query(
    `UPDATE sessions SET token_hash = $2, expires_at = $3, prev_refresh_hash = refresh_hash,
                         refresh_hash = $4, refresh_expires_at = $5, last_used_at = now()
      WHERE id = $1 AND refresh_hash = $6 AND revoked_at IS NULL`,
    [s.id, hashToken(t.accessToken), t.accessExpiresAt, hashToken(t.refreshToken), t.refreshExpiresAt, h]);
  if (!rowCount) throw new AppError(409, 'REFRESH_RACE', 'Token was just refreshed by another tab. Retry.');
  return tokenResponse(t, s.id);
}

export async function revokeSessionByToken({ accessHash, refreshToken }, req) {
  const { rows: [s] } = await query(
    `UPDATE sessions SET revoked_at = now(), revoke_reason = 'logout'
      WHERE revoked_at IS NULL AND (token_hash = $1 OR refresh_hash = $2) RETURNING id, user_id`,
    [accessHash ?? Buffer.alloc(0), refreshToken ? hashToken(refreshToken) : Buffer.alloc(0)]);
  if (s) await logSecurityEvent({ type: 'logout', userId: s.user_id, sessionId: s.id, req });
}

export async function listSessions(userId, currentSessionId) {
  const { rows } = await query(
    `SELECT id, device_label, user_agent, ip_prefix, auth_method, created_at, last_used_at
       FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND COALESCE(refresh_expires_at, expires_at) > now()
      ORDER BY last_used_at DESC NULLS LAST`, [userId]);
  return rows.map((r) => ({ ...r, current: r.id === currentSessionId }));
}

export async function revokeSession(userId, sessionId, req) {
  const { rowCount } = await query(
    `UPDATE sessions SET revoked_at = now(), revoke_reason = 'user_revoked'
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, [sessionId, userId]);
  if (!rowCount) throw notFound('Session not found');
  await logSecurityEvent({ type: 'session_revoked', userId, sessionId, req });
}

export async function revokeAllSessions(userId, { exceptSessionId = null, reason = 'user_revoked_all', req, actorId = null } = {}) {
  const { rowCount } = await query(
    `UPDATE sessions SET revoked_at = now(), revoke_reason = $3
      WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2)`, [userId, exceptSessionId, reason]);
  return rowCount;
}

// ---------------------------------------------------------------------------
// Registration and email verification
// ---------------------------------------------------------------------------
async function createOneTimeToken(client, userId, purpose, ttlMin) {
  const token = randomToken();
  // Only the newest link works: invalidate older unused ones of the same purpose.
  await client.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
  await client.query(
    `INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4))`,
    [userId, purpose, hashToken(token), ttlMin]);
  return token;
}

async function consumeOneTimeToken(client, token, purpose) {
  const { rows: [t] } = await client.query(
    `UPDATE auth_tokens SET used_at = now()
      WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id`, [hashToken(token), purpose]);
  return t?.user_id ?? null;
}

const GENERIC_REGISTER = { message: 'If this email can be used, we have sent a confirmation link to it.' };

export async function register({ email, password, displayName }, req) {
  const problem = passwordProblem(password, email);
  if (problem) throw weakPassword(problem);
  const hash = await hashPassword(password);
  const created = await withTx(async (c) => {
    const { rows: [u] } = await c.query(
      `INSERT INTO users (email, display_name, password_hash, password_changed_at)
       VALUES ($1,$2,$3, now()) ON CONFLICT (email) DO NOTHING RETURNING id`, [email, displayName ?? null, hash]);
    if (!u) return null;
    return { id: u.id, token: await createOneTimeToken(c, u.id, 'verify_email', 24 * 60) };
  });
  if (created) {
    await sendMail({ to: email, template: 'verify_email', data: { link: `${config.APP_BASE_URL}/?verify=${created.token}` } });
    await logSecurityEvent({ type: 'register', userId: created.id, req });
  } else {
    // Existing account: tell the OWNER by email, tell the caller nothing different.
    await sendMail({ to: email, template: 'account_exists' });
  }
  return { ...GENERIC_REGISTER, emailVerificationRequired: config.REQUIRE_EMAIL_VERIFICATION };
}

export async function verifyEmail(token, req) {
  const userId = await withTx(async (c) => {
    const id = await consumeOneTimeToken(c, token, 'verify_email');
    if (id) await c.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [id]);
    return id;
  });
  if (!userId) throw badRequest('This link is invalid or has expired. Request a new one.');
  await logSecurityEvent({ type: 'email_verified', userId, req });
}

export async function resendVerification(email) {
  const { rows: [u] } = await query('SELECT id, email_verified_at FROM users WHERE email = $1', [email]);
  if (u && !u.email_verified_at) {
    const token = await withTx((c) => createOneTimeToken(c, u.id, 'verify_email', 24 * 60));
    await sendMail({ to: email, template: 'verify_email', data: { link: `${config.APP_BASE_URL}/?verify=${token}` } });
  }
  return { message: 'If this email has an unconfirmed account, we have sent a new link.' };
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------
async function recordFailure(user, req, reason) {
  if (!user) {
    await logSecurityEvent({ type: 'login_failed', req, details: { reason: 'unknown_account' } });
    return;
  }
  const { rows: [u] } = await query(
    `UPDATE users SET failed_logins = failed_logins + 1 WHERE id = $1 RETURNING failed_logins`, [user.id]);
  await logSecurityEvent({ type: reason === 'mfa' ? 'mfa_failed' : 'login_failed', userId: user.id, req, details: { attempt: u.failed_logins } });
  if (u.failed_logins >= MAX_FAILED_LOGINS) {
    await query(`UPDATE users SET locked_until = now() + make_interval(mins => $2), failed_logins = 0 WHERE id = $1`, [user.id, LOCK_MINUTES]);
    await logSecurityEvent({ type: 'account_locked', userId: user.id, req, details: { minutes: LOCK_MINUTES } });
    await sendMail({ to: user.email, template: 'account_locked' });
  }
}

/** Second factor: a 6-digit TOTP code, or a one-time recovery code. Returns the method used or null. */
async function checkSecondFactor(user, code) {
  if (!code) return null;
  if (/^\d{6}$/.test(code)) {
    if (!config.AUTH_SECRET_KEY || !user.mfa_secret_enc) return null;
    const step = verifyTotp(unseal(user.mfa_secret_enc, config.AUTH_SECRET_KEY), code, { lastStep: user.mfa_last_step == null ? null : Number(user.mfa_last_step) });
    if (step == null) return null;
    const { rowCount } = await query( // replay guard, also across concurrent requests
      `UPDATE users SET mfa_last_step = $2 WHERE id = $1 AND (mfa_last_step IS NULL OR mfa_last_step < $2)`, [user.id, step]);
    return rowCount ? 'totp' : null;
  }
  const h = hashRecoveryCode(code);
  const { rowCount } = await query(
    `UPDATE users SET mfa_recovery_hashes = array_remove(mfa_recovery_hashes, $2) WHERE id = $1 AND $2 = ANY(mfa_recovery_hashes)`, [user.id, h]);
  return rowCount ? 'recovery_code' : null;
}

export async function login({ email, password, mfaCode, deviceLabel }, req) {
  const { rows: [user] } = await query(
    `SELECT ${USER_COLS}, password_hash, locked_until, mfa_secret_enc, mfa_last_step FROM users WHERE email = $1`, [email]);
  const passwordOk = await verifyPassword(password, user?.password_hash); // same work whether or not the user exists

  if (user?.locked_until && user.locked_until > new Date()) {
    await logSecurityEvent({ type: 'login_blocked', userId: user.id, req });
    throw tooManyAttempts();
  }
  if (!user || !passwordOk) {
    await recordFailure(user, req, 'password');
    throw invalidCredentials();
  }
  // The caller proved they know the password, so specific messages are safe from here on.
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled. Contact support.');
  if (config.REQUIRE_EMAIL_VERIFICATION && !user.email_verified_at) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Confirm your email first. We can send a new link.');
  }
  let method = 'password';
  if (user.mfa_enabled) {
    if (!mfaCode) return { mfaRequired: true };
    const used = await checkSecondFactor(user, mfaCode.trim());
    if (!used) { await recordFailure(user, req, 'mfa'); throw new AppError(401, 'INVALID_MFA_CODE', 'That code is not valid. Try the current code from your app or a recovery code.'); }
    if (used === 'recovery_code') await logSecurityEvent({ type: 'recovery_code_used', userId: user.id, req });
    method = 'password+mfa';
  }
  await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
  const session = await issueSession(user.id, { req, method, deviceLabel });
  await logSecurityEvent({ type: 'login_succeeded', userId: user.id, sessionId: session.sessionId, req, details: { method } });
  await sendMail({ to: user.email, template: 'new_sign_in', data: { device: deviceFrom(req, deviceLabel).label } });
  return { user: publicUser(user), ...session };
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
export async function forgotPassword(email, req) {
  const { rows: [u] } = await query('SELECT id, status FROM users WHERE email = $1', [email]);
  if (u && u.status === 'active') {
    const token = await withTx((c) => createOneTimeToken(c, u.id, 'password_reset', 30));
    await sendMail({ to: email, template: 'password_reset', data: { link: `${config.APP_BASE_URL}/?reset=${token}` } });
    await logSecurityEvent({ type: 'password_reset_requested', userId: u.id, req });
  }
  return { message: 'If an account exists for this email, we have sent a reset link.' };
}

export async function resetPassword({ token, newPassword }, req) {
  const generic = passwordProblem(newPassword);
  if (generic) throw weakPassword(generic);
  const hash = await hashPassword(newPassword);
  const user = await withTx(async (c) => {
    const id = await consumeOneTimeToken(c, token, 'password_reset');
    if (!id) return null;
    const { rows: [u] } = await c.query(
      `UPDATE users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, locked_until = NULL,
                        email_verified_at = COALESCE(email_verified_at, now())  -- the link proved control of the inbox
        WHERE id = $1 RETURNING id, email`, [id, hash]);
    const problem = passwordProblem(newPassword, u.email);
    if (problem) throw weakPassword(problem); // rolls back: the link stays usable
    return u;
  });
  if (!user) throw badRequest('This reset link is invalid or has expired. Request a new one.');
  const revoked = await revokeAllSessions(user.id, { reason: 'password_reset' });
  await logSecurityEvent({ type: 'password_reset', userId: user.id, req, details: { sessionsRevoked: revoked } });
  await sendMail({ to: user.email, template: 'password_changed' });
}

export async function changePassword(user, sessionId, { currentPassword, newPassword }, req) {
  const { rows: [u] } = await query('SELECT password_hash FROM users WHERE id = $1', [user.id]);
  if (!(await verifyPassword(currentPassword, u?.password_hash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
  const problem = passwordProblem(newPassword, user.email);
  if (problem) throw weakPassword(problem);
  await query('UPDATE users SET password_hash = $2, password_changed_at = now() WHERE id = $1', [user.id, await hashPassword(newPassword)]);
  const revoked = await revokeAllSessions(user.id, { exceptSessionId: sessionId, reason: 'password_changed' });
  await logSecurityEvent({ type: 'password_changed', userId: user.id, sessionId, req, details: { otherSessionsRevoked: revoked } });
  await sendMail({ to: user.email, template: 'password_changed' });
  return { otherSessionsRevoked: revoked };
}

// ---------------------------------------------------------------------------
// MFA (TOTP authenticator app + recovery codes)
// ---------------------------------------------------------------------------
const requireMfaKey = () => {
  if (!config.AUTH_SECRET_KEY) throw new AppError(503, 'MFA_UNAVAILABLE', 'Two-step verification is not configured on this server (AUTH_SECRET_KEY).');
};

export async function mfaSetup(user) {
  requireMfaKey();
  if (user.mfa_enabled) throw badRequest('Two-step verification is already on.');
  const secret = newTotpSecret();
  await query('UPDATE users SET mfa_secret_enc = $2, mfa_last_step = NULL WHERE id = $1', [user.id, seal(secret, config.AUTH_SECRET_KEY)]);
  return { secret, otpauthUri: otpauthUri(secret, user.email) };
}

export async function mfaEnable(user, code, req) {
  requireMfaKey();
  const { rows: [u] } = await query('SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1', [user.id]);
  if (u.mfa_enabled) throw badRequest('Two-step verification is already on.');
  if (!u.mfa_secret_enc) throw badRequest('Start setup first.');
  const step = verifyTotp(unseal(u.mfa_secret_enc, config.AUTH_SECRET_KEY), code);
  if (step == null) throw new AppError(400, 'INVALID_MFA_CODE', 'That code does not match. Check the time on your phone and try the newest code.');
  const codes = newRecoveryCodes();
  await query(`UPDATE users SET mfa_enabled = true, mfa_last_step = $2, mfa_recovery_hashes = $3 WHERE id = $1`,
    [user.id, step, codes.map(hashRecoveryCode)]);
  await logSecurityEvent({ type: 'mfa_enabled', userId: user.id, req });
  await sendMail({ to: user.email, template: 'mfa_changed', data: { enabled: true } });
  return { recoveryCodes: codes }; // shown once; only hashes are stored
}

export async function mfaDisable(user, { password, code }, req) {
  const { rows: [u] } = await query(`SELECT ${USER_COLS}, password_hash, mfa_secret_enc, mfa_last_step FROM users WHERE id = $1`, [user.id]);
  if (!u.mfa_enabled) throw badRequest('Two-step verification is not on.');
  if (!(await verifyPassword(password, u.password_hash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Password is incorrect.');
  if (!(await checkSecondFactor(u, code?.trim()))) throw new AppError(401, 'INVALID_MFA_CODE', 'That code is not valid.');
  await query(`UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL, mfa_last_step = NULL, mfa_recovery_hashes = '{}' WHERE id = $1`, [user.id]);
  await logSecurityEvent({ type: 'mfa_disabled', userId: user.id, req });
  await sendMail({ to: user.email, template: 'mfa_changed', data: { enabled: false } });
}

// ---------------------------------------------------------------------------
// Admin: account controls only. Admins cannot read users' trips, stops or preferences.
// ---------------------------------------------------------------------------
export async function adminListUsers({ q, limit = 50 }) {
  const { rows } = await query(
    `SELECT u.id, u.email, u.display_name, u.role, u.status, u.status_reason, u.email_verified_at, u.mfa_enabled,
            u.locked_until, u.created_at,
            (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL
                AND COALESCE(s.refresh_expires_at, s.expires_at) > now()) AS active_sessions
       FROM users u WHERE ($1::text IS NULL OR u.email ILIKE '%' || $1 || '%')
      ORDER BY u.created_at DESC LIMIT $2`, [q ?? null, limit]);
  return rows;
}

export async function adminSetStatus(admin, userId, { status, reason }, req) {
  if (userId === admin.id) throw badRequest('You cannot change your own account status.');
  const { rows: [u] } = await query(
    `UPDATE users SET status = $2, status_reason = $3, locked_until = NULL, failed_logins = 0
      WHERE id = $1 RETURNING id, email, status`, [userId, status, reason ?? null]);
  if (!u) throw notFound('User not found');
  let revoked = 0;
  if (status === 'disabled') revoked = await revokeAllSessions(userId, { reason: 'admin_disabled' });
  await logSecurityEvent({
    type: status === 'disabled' ? 'admin_disabled_user' : 'admin_enabled_user',
    userId, actorId: admin.id, req, details: { reason: reason ?? null, sessionsRevoked: revoked },
  });
  return u;
}

export async function adminRevokeSessions(admin, userId, req) {
  const revoked = await revokeAllSessions(userId, { reason: 'admin_revoked' });
  await logSecurityEvent({ type: 'admin_revoked_sessions', userId, actorId: admin.id, req, details: { sessionsRevoked: revoked } });
  return revoked;
}
