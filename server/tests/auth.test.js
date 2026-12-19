// Integration tests for the account system: real Express app + real PostgreSQL.
// Covers: registration without enumeration, email verification, login + lockout, refresh rotation
// and stolen-token detection, multi-device sessions, password reset/change, MFA, admin controls,
// cross-user isolation, audit log and tiered rate limits.
import crypto from 'node:crypto';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MAPS_PROVIDER = 'mock';
process.env.AUTH_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.REQUIRE_EMAIL_VERIFICATION = 'true';

const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db/pool.js');
const { totpAt, totpStep } = await import('../src/lib/authCrypto.js');
const app = createApp();

const run = crypto.randomUUID().slice(0, 8);
const mail = (name) => `${name}-${run}@hariat.test`;
const PW = 'blue kettle on a red stove';
const PW2 = 'green lantern by the harbour';
const BODY = { 'X-Token-Delivery': 'body' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const created = [];

async function outbox(email, template) {
  const r = await request(app).get('/api/auth/dev/outbox').query({ email });
  return r.body.messages.filter((m) => !template || m.template === template);
}
const tokenFrom = (link) => new URL(link).searchParams.values().next().value;

async function registerVerified(email, password = PW) {
  await request(app).post('/api/auth/register').send({ email, password });
  const [m] = await outbox(email, 'verify_email');
  await request(app).post('/api/auth/verify-email').send({ token: tokenFrom(m.link) });
  created.push(email);
}
const login = (email, password = PW, extra = {}) =>
  request(app).post('/api/auth/login').set(BODY).set('User-Agent', extra.ua ?? 'Mozilla/5.0 (Windows NT 10.0) Chrome/120').send({ email, password, ...extra.body });

afterAll(async () => {
  await pool.query('DELETE FROM users WHERE email = ANY($1)', [created]);
  await pool.end();
});

describe('registration and verification', () => {
  test('same response for new and existing emails (no account enumeration)', async () => {
    const email = mail('reg');
    const a = await request(app).post('/api/auth/register').send({ email, password: PW });
    const b = await request(app).post('/api/auth/register').send({ email, password: PW2 });
    created.push(email);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(b.body).toEqual(a.body);
    // The real owner is told by email instead.
    expect((await outbox(email, 'account_exists')).length).toBe(1);
  });

  test('weak passwords are rejected before anything is stored', async () => {
    const r = await request(app).post('/api/auth/register').send({ email: mail('weak'), password: 'password123' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('WEAK_PASSWORD');
  });

  test('unverified email cannot sign in; the emailed link verifies it once', async () => {
    const email = mail('verify');
    await request(app).post('/api/auth/register').send({ email, password: PW });
    created.push(email);
    expect((await login(email)).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const [m] = await outbox(email, 'verify_email');
    const token = tokenFrom(m.link);
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200);
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(400); // single use
    expect((await login(email)).status).toBe(200);
  });
});

describe('login, lockout and enumeration', () => {
  const email = mail('lock');
  beforeAll(() => registerVerified(email));

  test('unknown email and wrong password give the identical error', async () => {
    const a = await login(mail('nobody'), PW);
    const b = await login(email, 'not the right password');
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error).toEqual(b.body.error);
  });

  test('5 failures lock the account; even the right password is refused while locked', async () => {
    for (let i = 0; i < 4; i += 1) await login(email, 'not the right password'); // 1 already failed above
    const r = await login(email, PW);
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect((await outbox(email, 'account_locked')).length).toBe(1);
    const { rows: [u] } = await pool.query('SELECT locked_until FROM users WHERE email=$1', [email]);
    expect(u.locked_until > new Date()).toBe(true);
  });

  test('an unknown email is throttled the same way (no lockout oracle)', async () => {
    const ghost = mail('ghost');
    for (let i = 0; i < 5; i += 1) await login(ghost, 'whatever password');
    const r = await login(ghost, 'whatever password');
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });
});

describe('tokens, refresh rotation and devices', () => {
  const email = mail('devices');
  let laptop, phone;
  beforeAll(async () => {
    await registerVerified(email);
    laptop = (await login(email, PW, { body: { deviceLabel: 'Laptop' } })).body;
    phone = (await login(email, PW, { body: { deviceLabel: 'Phone' } })).body;
  });

  test('login returns a short access token, a refresh token and an HttpOnly refresh cookie', async () => {
    const r = await login(email);
    expect(r.body.accessToken).toBeTruthy();
    expect(new Date(r.body.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000);
    const cookie = r.headers['set-cookie'].join(';');
    expect(cookie).toMatch(/hn_refresh=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
    // Browsers do not get the refresh token in the body unless they ask for it
    const plain = await request(app).post('/api/auth/login').send({ email, password: PW });
    expect(plain.body.refreshToken).toBeUndefined();
  });

  test('refresh rotates the token; replaying an old one revokes that device (theft detection)', async () => {
    const r1 = await request(app).post('/api/auth/refresh').set(BODY).send({ refreshToken: laptop.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(laptop.refreshToken);
    // Old access token still works until it expires; new one works too
    expect((await request(app).get('/api/me').set(bearer(r1.body.accessToken))).status).toBe(200);

    // Pretend the rotation was long ago, then an attacker replays the stolen old token
    await pool.query(`UPDATE sessions SET last_used_at = now() - interval '1 minute' WHERE id = $1`, [laptop.sessionId]);
    const replay = await request(app).post('/api/auth/refresh').send({ refreshToken: laptop.refreshToken });
    expect(replay.status).toBe(401);
    // The whole device session is now dead, including the legitimately rotated tokens
    expect((await request(app).get('/api/me').set(bearer(r1.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: r1.body.refreshToken })).status).toBe(401);
    const { rows } = await pool.query(`SELECT 1 FROM security_events WHERE type='refresh_token_reuse' AND session_id=$1`, [laptop.sessionId]);
    expect(rows).toHaveLength(1);
  });

  test('refresh works from the cookie alone', async () => {
    const r = await login(email);
    const cookie = r.headers['set-cookie'][0].split(';')[0];
    const r2 = await request(app).post('/api/auth/refresh').set('Cookie', cookie).send({});
    expect(r2.status).toBe(200);
    expect(r2.body.accessToken).toBeTruthy();
  });

  test('expired access token gets TOKEN_EXPIRED so the client knows to refresh', async () => {
    const r = await login(email);
    await pool.query(`UPDATE sessions SET created_at = now() - interval '20 minutes', expires_at = now() - interval '1 second' WHERE id = $1`, [r.body.sessionId]);
    const me = await request(app).get('/api/me').set(bearer(r.body.accessToken));
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('TOKEN_EXPIRED');
  });

  test('list devices, sign out one device, sign out everywhere else', async () => {
    const list = await request(app).get('/api/auth/sessions').set(bearer(phone.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.sessions.find((s) => s.current).device_label).toBe('Phone');
    const other = list.body.sessions.find((s) => !s.current);
    expect((await request(app).delete(`/api/auth/sessions/${other.id}`).set(bearer(phone.accessToken))).status).toBe(204);

    const all = await request(app).post('/api/auth/logout-all').set(bearer(phone.accessToken)).send({});
    expect(all.status).toBe(200);
    const after = await request(app).get('/api/auth/sessions').set(bearer(phone.accessToken));
    expect(after.body.sessions).toHaveLength(1);
    expect(after.body.sessions[0].current).toBe(true);
  });

  test('a user cannot revoke another user\'s session', async () => {
    const otherEmail = mail('other');
    await registerVerified(otherEmail);
    const other = (await login(otherEmail)).body;
    const r = await request(app).delete(`/api/auth/sessions/${other.sessionId}`).set(bearer(phone.accessToken));
    expect(r.status).toBe(404);
    expect((await request(app).get('/api/me').set(bearer(other.accessToken))).status).toBe(200);
  });

  test('logout revokes the session', async () => {
    const s = (await login(email)).body;
    expect((await request(app).post('/api/auth/logout').set(bearer(s.accessToken))).status).toBe(204);
    expect((await request(app).get('/api/me').set(bearer(s.accessToken))).status).toBe(401);
  });
});

describe('account recovery and password change', () => {
  const email = mail('recover');
  beforeAll(() => registerVerified(email));

  test('forgot password: same response for unknown emails; reset link works once and signs out every device', async () => {
    const s = (await login(email)).body;
    const a = await request(app).post('/api/auth/password/forgot').send({ email });
    const b = await request(app).post('/api/auth/password/forgot').send({ email: mail('unknown') });
    expect(a.status).toBe(202);
    expect(b.body).toEqual(a.body);

    const [m] = await outbox(email, 'password_reset');
    const token = tokenFrom(m.link);
    expect((await request(app).post('/api/auth/password/reset').send({ token, newPassword: 'short' })).status).toBe(400);
    expect((await request(app).post('/api/auth/password/reset').send({ token, newPassword: PW2 })).status).toBe(200); // weak attempt did not burn the link
    expect((await request(app).post('/api/auth/password/reset').send({ token, newPassword: PW })).status).toBe(400);   // single use
    expect((await request(app).get('/api/me').set(bearer(s.accessToken))).status).toBe(401);                          // old device signed out
    expect((await login(email, PW)).status).toBe(401);
    expect((await login(email, PW2)).status).toBe(200);
  });

  test('change password needs the current password and signs out other devices only', async () => {
    const here = (await login(email, PW2)).body;
    const there = (await login(email, PW2)).body;
    expect((await request(app).post('/api/auth/password/change').set(bearer(here.accessToken)).send({ currentPassword: 'wrong one here', newPassword: PW })).status).toBe(401);
    const r = await request(app).post('/api/auth/password/change').set(bearer(here.accessToken)).send({ currentPassword: PW2, newPassword: PW });
    expect(r.status).toBe(200);
    expect(r.body.otherSessionsRevoked).toBeGreaterThanOrEqual(1);
    expect((await request(app).get('/api/me').set(bearer(here.accessToken))).status).toBe(200);
    expect((await request(app).get('/api/me').set(bearer(there.accessToken))).status).toBe(401);
  });

  test('deleting an account with a password requires re-entering it', async () => {
    const e = mail('delete');
    await registerVerified(e);
    const s = (await login(e)).body;
    expect((await request(app).delete('/api/me').set(bearer(s.accessToken)).send({})).status).toBe(401);
    expect((await request(app).delete('/api/me').set(bearer(s.accessToken)).send({ password: PW })).status).toBe(204);
  });
});

describe('two-step verification (TOTP)', () => {
  const email = mail('mfa');
  let secret, recoveryCodes, session;
  beforeAll(async () => { await registerVerified(email); session = (await login(email)).body; });

  test('setup -> enable with a code -> recovery codes shown once', async () => {
    const setup = await request(app).post('/api/auth/mfa/setup').set(bearer(session.accessToken));
    expect(setup.status).toBe(200);
    secret = setup.body.secret;
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const { rows: [u] } = await pool.query('SELECT mfa_secret_enc FROM users WHERE email=$1', [email]);
    expect(u.mfa_secret_enc).not.toContain(secret); // encrypted at rest

    expect((await request(app).post('/api/auth/mfa/enable').set(bearer(session.accessToken)).send({ code: '000000' })).status).toBe(400);
    const en = await request(app).post('/api/auth/mfa/enable').set(bearer(session.accessToken)).send({ code: totpAt(secret, totpStep()) });
    expect(en.status).toBe(200);
    recoveryCodes = en.body.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
  });

  test('password alone is not enough; a fresh code signs in; the same code cannot be replayed', async () => {
    const step1 = await login(email);
    expect(step1.body).toMatchObject({ mfaRequired: true });
    expect(step1.body.accessToken).toBeUndefined();

    // The enable step consumed the current step; use the next one (still within the +/-1 window)
    const code = totpAt(secret, totpStep() + 1);
    const ok = await login(email, PW, { body: { mfaCode: code } });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toBeTruthy();
    const replay = await login(email, PW, { body: { mfaCode: code } });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_MFA_CODE');
  });

  test('a recovery code works exactly once', async () => {
    const r1 = await login(email, PW, { body: { mfaCode: recoveryCodes[0] } });
    expect(r1.status).toBe(200);
    const r2 = await login(email, PW, { body: { mfaCode: recoveryCodes[0] } });
    expect(r2.status).toBe(401);
  });
});

describe('admin controls and audit log', () => {
  const adminEmail = mail('admin');
  const userEmail = mail('member');
  let admin, member;
  beforeAll(async () => {
    await registerVerified(adminEmail);
    await registerVerified(userEmail);
    await pool.query(`UPDATE users SET role='admin' WHERE email=$1`, [adminEmail]); // what `npm run admin:grant` does
    admin = (await login(adminEmail)).body;
    member = (await login(userEmail)).body;
  });

  test('non-admins get 403 on admin endpoints', async () => {
    expect((await request(app).get('/api/admin/users').set(bearer(member.accessToken))).status).toBe(403);
  });

  test('admin disables an account: sessions die at once and sign-in is refused; re-enable restores access', async () => {
    const found = await request(app).get('/api/admin/users').query({ q: userEmail }).set(bearer(admin.accessToken));
    const target = found.body.users[0];
    expect(target.email).toBe(userEmail);
    expect(target).not.toHaveProperty('password_hash');

    const dis = await request(app).post(`/api/admin/users/${target.id}/status`).set(bearer(admin.accessToken)).send({ status: 'disabled', reason: 'test' });
    expect(dis.status).toBe(200);
    expect((await request(app).get('/api/me').set(bearer(member.accessToken))).status).toBe(401);
    const blocked = await login(userEmail);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('ACCOUNT_DISABLED');

    await request(app).post(`/api/admin/users/${target.id}/status`).set(bearer(admin.accessToken)).send({ status: 'active' });
    expect((await login(userEmail)).status).toBe(200);
  });

  test('admin cannot disable themselves; admin actions are audited with the actor', async () => {
    const self = await request(app).get('/api/me').set(bearer(admin.accessToken));
    expect((await request(app).post(`/api/admin/users/${self.body.user.id}/status`).set(bearer(admin.accessToken)).send({ status: 'disabled' })).status).toBe(400);
    const ev = await request(app).get('/api/admin/security-events').query({ type: 'admin_disabled_user' }).set(bearer(admin.accessToken));
    expect(ev.body.events.some((e) => e.actor_id === self.body.user.id)).toBe(true);
  });

  test('users see their own security activity, with no full IPs or secrets', async () => {
    const r = await request(app).get('/api/auth/events').set(bearer(admin.accessToken));
    expect(r.status).toBe(200);
    const types = r.body.events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['login_succeeded', 'register', 'email_verified']));
    const text = JSON.stringify(r.body);
    expect(text).not.toContain(PW);
    expect(text).not.toMatch(/refresh_hash|token_hash|password_hash|mfa_secret/i);
    r.body.events.filter((e) => e.ip_prefix).forEach((e) => expect(e.ip_prefix).toMatch(/\/(24|48)$/));
  });
});

describe('tiered rate limits', () => {
  test('vision (expensive) is limited per user well below cheap endpoints', async () => {
    const email = mail('rl');
    await registerVerified(email);
    const s = (await login(email)).body;
    const img = 'data:image/png;base64,iVBORw0KGgo=';
    const statuses = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await request(app).post('/api/vision/sign').set(bearer(s.accessToken)).send({ image: img })).status);
    expect(statuses.slice(0, 10)).not.toContain(429);
    const last = await request(app).post('/api/vision/sign').set(bearer(s.accessToken)).send({ image: img });
    expect(last.status).toBe(429);
    expect(last.body.error).toMatchObject({ code: 'RATE_LIMITED', details: { tier: 'vision' } });
    // A cheap endpoint is still available to the same user
    expect((await request(app).get('/api/preferences').set(bearer(s.accessToken))).status).toBe(200);
  });
});
