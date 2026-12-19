// /api/admin/* — account administration (role 'admin' only, checked on the server).
// Least privilege: admins can find accounts, disable/enable them, sign them out and read the
// security log. There is deliberately NO admin endpoint for a user's trips, stops or preferences.
// Granting admin is not possible through the API: run `npm run admin:grant -- <email>`.
import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { requireRole } from '../middleware/auth.js';
import { limit } from '../middleware/rateLimits.js';
import * as auth from '../services/authService.js';
import { listSecurityEvents, EVENT_TYPES } from '../services/securityEvents.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const UserId = z.object({ id: z.string().uuid() });

export function adminRouter() {
  const r = Router();
  r.use(requireRole('admin'), limit('standard'));

  r.get('/users', validate({ query: z.object({ q: z.string().trim().max(254).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }) }),
    wrap(async (req, res) => res.json({ users: await auth.adminListUsers(req.validQuery) })));

  r.post('/users/:id/status', validate({ params: UserId, body: z.object({
    status: z.enum(['active', 'disabled']), reason: z.string().trim().max(300).optional(),
  }) }), wrap(async (req, res) => res.json({ user: await auth.adminSetStatus(req.user, req.params.id, req.body, req) })));

  r.post('/users/:id/revoke-sessions', validate({ params: UserId }),
    wrap(async (req, res) => res.json({ revoked: await auth.adminRevokeSessions(req.user, req.params.id, req) })));

  r.get('/security-events', validate({ query: z.object({
    userId: z.string().uuid().optional(), type: z.enum(EVENT_TYPES).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  }) }), wrap(async (req, res) => res.json({ events: await listSecurityEvents(req.validQuery) })));

  return r;
}
