// Tiered rate limits: endpoints are grouped by what an abuser could cost us.
//
//   tier        key        per minute   per day   why
//   global      IP         300          -         flood protection before auth runs
//   auth        IP         20           -           login / register / reset: brute force + enumeration
//   standard    user       120          -         cheap DB reads/writes (trips, preferences, /me)
//   maps        user       60           2000      every call may hit a paid Maps/Places/Routes API
//   ai          user       20           300       model tokens (planner)
//   voice       user       30           400       transcription minutes
//   vision      user       10           60        image tokens (most expensive per call)
//
// The per-day quota stops one account from running up a bill slowly under the per-minute limit.
// Counters are in process memory (fine for one instance); production would use a shared store
// (e.g. rate-limit-redis) so limits hold across replicas.
import rateLimit from 'express-rate-limit';

export const TIERS = {
  global:   { minute: 300, key: 'ip' },
  // The test suite signs in many times from 127.0.0.1; per-account lockout is still tested there.
  auth:     { minute: process.env.NODE_ENV === 'test' ? 1000 : 20, key: 'ip' },
  standard: { minute: 120, key: 'user' },
  maps:     { minute: 60, day: 2000, key: 'user' },
  ai:       { minute: 20, day: 300, key: 'user' },
  voice:    { minute: 30, day: 400, key: 'user' },
  vision:   { minute: 10, day: 60, key: 'user' },
};

const DAY_MS = 24 * 3600_000;

function make(tier, window, limit, keyKind) {
  return rateLimit({
    windowMs: window === 'day' ? DAY_MS : 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Per-user tiers run after requireAuth; fall back to IP if there is no user.
    keyGenerator: keyKind === 'user' ? (req) => (req.user?.id ? `u:${req.user.id}` : `ip:${req.ip}`) : undefined,
    handler: (req, res, _next, options) => {
      res.status(429).json({
        error: {
          code: window === 'day' ? 'DAILY_QUOTA_EXCEEDED' : 'RATE_LIMITED',
          message: window === 'day'
            ? `Daily limit reached for ${tier} requests. It resets within 24 hours.`
            : 'Too many requests. Please wait a moment and try again.',
          details: { tier, window, limit },
        },
        traceId: req.id,
      });
      req.log?.warn({ tier, window }, 'rate limit hit');
    },
  });
}

/** limit('ai') -> [per-minute limiter, per-day limiter?]. Each call creates independent counters. */
export function limit(tier) {
  const t = TIERS[tier];
  if (!t) throw new Error(`Unknown rate-limit tier ${tier}`);
  const out = [make(tier, 'minute', t.minute, t.key)];
  if (t.day) out.push(make(tier, 'day', t.day, t.key));
  return out;
}
