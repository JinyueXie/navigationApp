// Grant or remove the admin role. Deliberately a CLI run by an operator, not an API endpoint,
// so no web request (or compromised admin token) can create new admins.
//   npm run admin:grant -- someone@example.com          -> admin
//   npm run admin:grant -- someone@example.com --revoke -> user
const email = process.argv[2];
const role = process.argv.includes('--revoke') ? 'user' : 'admin';
if (!email) { console.error('Usage: npm run admin:grant -- <email> [--revoke]'); process.exit(1); }
const { pool } = await import('../src/db/pool.js');
const { logSecurityEvent } = await import('../src/services/securityEvents.js');
const { rows: [u] } = await pool.query('UPDATE users SET role = $2 WHERE email = $1 RETURNING id, email, role', [email, role]);
if (!u) { console.error(`No user with email ${email}`); process.exitCode = 1; }
else {
  await logSecurityEvent({ type: 'role_changed', userId: u.id, details: { roleChange: role, via: 'cli' } });
  console.log(`${u.email} is now ${u.role}`);
}
await pool.end();
