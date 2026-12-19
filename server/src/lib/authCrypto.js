// Crypto primitives for authentication. Only node:crypto is used (no extra dependencies).
//   - Passwords: scrypt (memory-hard), per-user random salt, constant-time compare.
//   - Tokens: 32 random bytes, only the SHA-256 hash is stored.
//   - TOTP (RFC 6238) for MFA, with a replay guard (the caller stores the last accepted step).
//   - AES-256-GCM to encrypt MFA secrets at rest.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

// ---------- passwords ----------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  // Always do the work, even with no stored hash, so response time does not reveal
  // whether the account exists (account enumeration via timing).
  const parts = (stored ?? '').split('$');
  const ok = parts.length === 6 && parts[0] === 'scrypt';
  const [N, r, p] = ok ? parts.slice(1, 4).map(Number) : [SCRYPT.N, SCRYPT.r, SCRYPT.p];
  const salt = ok ? Buffer.from(parts[4], 'base64') : crypto.randomBytes(16);
  const expected = ok ? Buffer.from(parts[5], 'base64') : crypto.randomBytes(SCRYPT.keylen);
  const key = await scrypt(String(password).normalize('NFKC'), salt, expected.length, { N, r, p });
  return ok && crypto.timingSafeEqual(key, expected);
}

// Small deny-list of the most common passwords. Production: also check Have I Been Pwned (k-anonymity API).
const COMMON = new Set(['password', 'password1', 'password123', '123456789012', 'qwertyuiop', '1234567890', 'iloveyou', 'letmein', 'welcome', 'admin', 'changeme', 'passw0rd', 'qwerty123', '111111111111']);

/** Returns null if acceptable, else a user-facing reason. NIST 800-63B style: length over complexity rules. */
export function passwordProblem(password, email = '') {
  if (typeof password !== 'string' || password.length < 12) return 'Use at least 12 characters.';
  if (password.length > 128) return 'Use at most 128 characters.';
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || COMMON.has(lower.replace(/\d+$/, ''))) return 'This password is too common.';
  const local = email.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return 'Do not include your email name in the password.';
  if (/^(.)\1+$/.test(password)) return 'This password is too easy to guess.';
  return null;
}

// ---------- opaque tokens ----------
export const randomToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest();

// ---------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = str.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0, value = 0; const out = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('Invalid base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function totpAt(secretB32, step, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 10 ** digits).toString();
  return code.padStart(digits, '0');
}

export const totpStep = (nowMs = Date.now()) => Math.floor(nowMs / 1000 / 30);

/**
 * Check a code against the current step +/- 1 (clock drift). Returns the matching step or null.
 * Rejects steps <= lastStep so a code cannot be replayed.
 */
export function verifyTotp(secretB32, code, { lastStep = null, nowMs = Date.now() } = {}) {
  if (!/^\d{6}$/.test(String(code ?? ''))) return null;
  const now = totpStep(nowMs);
  for (const s of [now - 1, now, now + 1]) {
    if (lastStep != null && s <= lastStep) continue;
    const expected = Buffer.from(totpAt(secretB32, s));
    if (crypto.timingSafeEqual(expected, Buffer.from(String(code)))) return s;
  }
  return null;
}

export const otpauthUri = (secret, email, issuer = 'Hariat Navigator') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// Recovery codes: 10 one-time codes like "k3p9-x7m2-q4tn"; only hashes are stored.
export function newRecoveryCodes(n = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => Array.from({ length: 3 }, () =>
    Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join('')).join('-'));
}
export const hashRecoveryCode = (c) => crypto.createHash('sha256').update(String(c).trim().toLowerCase()).digest('hex');

// ---------- AES-256-GCM for secrets at rest ----------
export function seal(plaintext, keyB64) {
  const key = Buffer.from(keyB64, 'base64');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

export function unseal(sealed, keyB64) {
  const [v, iv, tag, enc] = String(sealed).split('.');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

// ---------- privacy helpers for audit records ----------
/** Keep only the network part of an IP: /24 for IPv4, /48 for IPv6. Enough to spot patterns, not to locate a person. */
export function ipPrefix(ip = '') {
  const v4 = ip.replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return v4.split('.').slice(0, 3).join('.') + '.0/24';
  if (ip.includes(':')) {
    // Expand "::" so the first three groups are real groups (e.g. "::1" -> 0:0:0:...:1)
    const [head, tail = ''] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    return groups.slice(0, 3).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/48';
  }
  return null;
}
