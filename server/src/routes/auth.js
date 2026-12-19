// /api/auth/* — account lifecycle. See docs/SECURITY.md §3 for the threat model.
// Public: register, verify-email, resend-verification, login, refresh, logout, password/forgot, password/reset
// Signed in: sessions (devices), logout-all, password/change, mfa/*, events (own security activity)
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config/index.js';
import { query } from '../db/pool.js';
import { validate } from '../middleware/validate.js';
import { limit } from '../middleware/rateLimits.js';
import { requireAuth, setRefreshCookie, clearRefreshCookie, readCookie, REFRESH_COOKIE, hashToken } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import * as auth from '../services/authService.js';
import { listSecurityEvents, logSecurityEvent } from '../services/securityEvents.js';
import { readOutbox, devOutboxEnabled } from '../services/mailer.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const Email = z.string().trim().toLowerCase().email().max(254);
const Password = z.string().min(1).max(128);
const Token = z.string().min(20).max(200);

/** Browsers get the refresh token only as an HttpOnly cookie; native apps can ask for it in the body. */
function sendTokens(req, res, status, payload) {
  setRefreshCookie(res, payload.refreshToken, payload.refreshExpiresAt);
  const wantsBody = req.get('x-token-delivery') === 'body';
  const rest = { ...payload };
  if (!wantsBody) delete rest.refreshToken;
  res.status(status).json(rest);
}

export function authRouter() {
  const r = Router();
  const ipLimit = limit('auth');
  // Per-account throttle that behaves identically for existing and unknown emails (no enumeration).
  // Successful sign-ins do not count. Complements the DB lockout in authService.login.
  const perEmail = rateLimit({
    windowMs: 15 * 60_000, limit: auth.MAX_FAILED_LOGINS, skipSuccessfulRequests: true,
    keyGenerator: (req) => `login:${String(req.body?.email ?? '').trim().toLowerCase()}`,
    standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many failed attempts. Try again in 15 minutes or reset your password.' }, traceId: req.id }),
  });

  // ---------------- public ----------------
  r.post('/register', ipLimit, validate({ body: z.object({
    email: Email, password: Password, displayName: z.string().trim().max(80).optional(),
  }) }), wrap(async (req, res) => {
    res.status(202).json(await auth.register(req.body, req));
  }));

  r.post('/verify-email', ipLimit, validate({ body: z.object({ token: Token }) }), wrap(async (req, res) => {
    await auth.verifyEmail(req.body.token, req);
    res.json({ message: 'Email confirmed. You can sign in now.' });
  }));

  r.post('/resend-verification', ipLimit, validate({ body: z.object({ email: Email }) }), wrap(async (req, res) => {
    res.status(202).json(await auth.resendVerification(req.body.email));
  }));

  r.post('/login', ipLimit, perEmail, validate({ body: z.object({
    email: Email, password: Password,
    mfaCode: z.string().trim().max(20).optional(),
    deviceLabel: z.string().trim().max(80).optional(),
  }) }), wrap(async (req, res) => {
    const out = await auth.login(req.body, req);
    if (out.mfaRequired) return res.json({ mfaRequired: true, message: 'Enter the 6-digit code from your authenticator app (or a recovery code).' });
    sendTokens(req, res, 200, out);
  }));

  r.post('/refresh', validate({ body: z.object({ refreshToken: Token.optional() }).default({}) }), wrap(async (req, res) => {
    const token = req.body.refreshToken ?? readCookie(req, REFRESH_COOKIE);
    try {
      sendTokens(req, res, 200, await auth.refreshSession(token, req));
    } catch (e) {
      if (e.status === 401) clearRefreshCookie(res);
      throw e;
    }
  }));

  // Works with either the access token or the refresh cookie, so an expired access token can still log out.
  r.post('/logout', wrap(async (req, res) => {
    const [scheme, token] = (req.get('authorization') ?? '').split(' ');
    await auth.revokeSessionByToken({
      accessHash: scheme === 'Bearer' && token ? hashToken(token) : null,
      refreshToken: req.body?.refreshToken ?? readCookie(req, REFRESH_COOKIE),
    }, req);
    clearRefreshCookie(res);
    res.status(204).end();
  }));

  r.post('/password/forgot', ipLimit, validate({ body: z.object({ email: Email }) }), wrap(async (req, res) => {
    res.status(202).json(await auth.forgotPassword(req.body.email, req));
  }));

  r.post('/password/reset', ipLimit, validate({ body: z.object({ token: Token, newPassword: Password }) }), wrap(async (req, res) => {
    await auth.resetPassword(req.body, req);
    clearRefreshCookie(res);
    res.json({ message: 'Password updated. All devices were signed out; sign in with your new password.' });
  }));

  // Passwordless development login (kept for quick demos and tests). Disabled in production.
  r.post('/dev-login', ipLimit, validate({ body: z.object({ email: Email, displayName: z.string().max(80).optional() }) }),
    wrap(async (req, res) => {
      if (config.NODE_ENV === 'production') throw new AppError(403, 'DISABLED', 'Dev login is disabled in production');
      const { rows: [user] } = await query(
        `INSERT INTO users (email, display_name, email_verified_at) VALUES ($1, $2, now())
         ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id, email, display_name, status`,
        [req.body.email, req.body.displayName ?? null]);
      if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled. Contact support.');
      const session = await auth.issueSession(user.id, { req, method: 'dev' });
      sendTokens(req, res, 201, { user, ...session });
    }));

  // SIMULATED email inbox for development (there is no mail provider in this assessment).
  r.get('/dev/outbox', validate({ query: z.object({ email: Email.optional() }) }), (req, res, next) => {
    if (!devOutboxEnabled()) return next(new AppError(404, 'NOT_FOUND', 'Not found'));
    res.json({ simulated: true, messages: readOutbox(req.validQuery.email) });
  });

  // ---------------- signed in ----------------
  const std = limit('standard');
  r.get('/sessions', requireAuth, std, wrap(async (req, res) => {
    res.json({ sessions: await auth.listSessions(req.user.id, req.sessionId) });
  }));

  r.delete('/sessions/:id', requireAuth, std, validate({ params: z.object({ id: z.string().uuid() }) }), wrap(async (req, res) => {
    await auth.revokeSession(req.user.id, req.params.id, req);
    if (req.params.id === req.sessionId) clearRefreshCookie(res);
    res.status(204).end();
  }));

  r.post('/logout-all', requireAuth, std, validate({ body: z.object({ includeThisDevice: z.boolean().default(false) }).default({}) }),
    wrap(async (req, res) => {
      const revoked = await auth.revokeAllSessions(req.user.id, {
        exceptSessionId: req.body.includeThisDevice ? null : req.sessionId, reason: 'user_revoked_all',
      });
      await logSecurityEvent({ type: 'sessions_revoked_all', userId: req.user.id, sessionId: req.sessionId, req, details: { revoked } });
      if (req.body.includeThisDevice) clearRefreshCookie(res);
      res.json({ revoked });
    }));

  r.post('/password/change', requireAuth, ipLimit, validate({ body: z.object({ currentPassword: Password, newPassword: Password }) }),
    wrap(async (req, res) => {
      res.json(await auth.changePassword(req.user, req.sessionId, req.body, req));
    }));

  r.post('/mfa/setup', requireAuth, std, wrap(async (req, res) => res.json(await auth.mfaSetup(req.user))));
  r.post('/mfa/enable', requireAuth, ipLimit, validate({ body: z.object({ code: z.string().trim().regex(/^\d{6}$/) }) }),
    wrap(async (req, res) => res.json(await auth.mfaEnable(req.user, req.body.code, req))));
  r.post('/mfa/disable', requireAuth, ipLimit, validate({ body: z.object({ password: Password, code: z.string().trim().max(20) }) }),
    wrap(async (req, res) => { await auth.mfaDisable(req.user, req.body, req); res.status(204).end(); }));

  // The user's own recent security activity ("Was this you?").
  r.get('/events', requireAuth, std, wrap(async (req, res) => {
    const events = await listSecurityEvents({ userId: req.user.id, limit: 30 });
    res.json({ events: events.map(({ actor_id, user_id, ...e }) => ({ ...e, byAdmin: Boolean(actor_id) && actor_id !== user_id })) });
  }));

  return r;
}
