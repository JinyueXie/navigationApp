import {
  hashPassword, verifyPassword, passwordProblem, totpAt, verifyTotp, base32Encode, base32Decode,
  seal, unseal, ipPrefix, newRecoveryCodes, hashRecoveryCode,
} from '../src/lib/authCrypto.js';
import crypto from 'node:crypto';

test('scrypt hashes verify, reject wrong passwords, and are salted', async () => {
  const a = await hashPassword('correct horse battery staple');
  const b = await hashPassword('correct horse battery staple');
  expect(a).not.toBe(b);
  expect(a.startsWith('scrypt$')).toBe(true);
  expect(await verifyPassword('correct horse battery staple', a)).toBe(true);
  expect(await verifyPassword('wrong horse battery staple', a)).toBe(false);
  expect(await verifyPassword('anything', null)).toBe(false); // unknown account: still does the work, still false
});

test('password policy: length, common passwords, email name', () => {
  expect(passwordProblem('short')).toMatch(/12/);
  expect(passwordProblem('password123')).toBeTruthy();
  expect(passwordProblem('aaaaaaaaaaaaaaa')).toBeTruthy();
  expect(passwordProblem('jordan-likes-maps', 'jordan@example.com')).toMatch(/email/);
  expect(passwordProblem('blue kettle on a red stove')).toBeNull();
});

test('TOTP matches the RFC 6238 SHA-1 test vector', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  expect(base32Decode(secret).toString()).toBe('12345678901234567890');
  // RFC 6238 Appendix B: T=59s -> 94287082 (8 digits); 6-digit form is the last 6 digits
  expect(totpAt(secret, Math.floor(59 / 30), 8)).toBe('94287082');
  expect(totpAt(secret, Math.floor(1111111109 / 30), 8)).toBe('07081804');
});

test('TOTP accepts +/-1 step, rejects replays and wrong codes', () => {
  const secret = base32Encode(crypto.randomBytes(20));
  const now = 1_700_000_000_000;
  const step = Math.floor(now / 30_000);
  expect(verifyTotp(secret, totpAt(secret, step), { nowMs: now })).toBe(step);
  expect(verifyTotp(secret, totpAt(secret, step - 1), { nowMs: now })).toBe(step - 1);
  expect(verifyTotp(secret, totpAt(secret, step - 3), { nowMs: now })).toBeNull();
  expect(verifyTotp(secret, totpAt(secret, step), { nowMs: now, lastStep: step })).toBeNull(); // replay
  expect(verifyTotp(secret, 'abcdef', { nowMs: now })).toBeNull();
});

test('secrets are sealed with AES-GCM and tampering is detected', () => {
  const key = crypto.randomBytes(32).toString('base64');
  const sealed = seal('JBSWY3DPEHPK3PXP', key);
  expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
  expect(unseal(sealed, key)).toBe('JBSWY3DPEHPK3PXP');
  const parts = sealed.split('.');
  parts[3] = Buffer.from('tampered').toString('base64');
  expect(() => unseal(parts.join('.'), key)).toThrow();
});

test('audit records keep only a network prefix, never the full IP', () => {
  expect(ipPrefix('203.0.113.77')).toBe('203.0.113.0/24');
  expect(ipPrefix('::ffff:198.51.100.9')).toBe('198.51.100.0/24');
  expect(ipPrefix('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48');
  expect(ipPrefix('2001:db8::1')).toBe('2001:db8:0::/48');
  expect(ipPrefix('::1')).toBe('0:0:0::/48');
});

test('recovery codes are unique and hashed case-insensitively', () => {
  const codes = newRecoveryCodes();
  expect(new Set(codes).size).toBe(10);
  expect(hashRecoveryCode(codes[0].toUpperCase())).toBe(hashRecoveryCode(codes[0]));
});
