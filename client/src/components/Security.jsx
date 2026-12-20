import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import QRCode from 'qrcode';

const EVENT_LABELS = {
  login_succeeded: 'Signed in', login_failed: 'Failed sign-in', login_blocked: 'Sign-in blocked (locked)',
  account_locked: 'Account locked after failed attempts', mfa_failed: 'Wrong two-step code', logout: 'Signed out',
  session_revoked: 'Device signed out', sessions_revoked_all: 'Signed out other devices', refresh_token_reuse: 'Stolen session token detected; device signed out',
  password_changed: 'Password changed', password_reset_requested: 'Password reset requested', password_reset: 'Password reset',
  mfa_enabled: 'Two-step verification on', mfa_disabled: 'Two-step verification off', recovery_code_used: 'Recovery code used',
  register: 'Account created', email_verified: 'Email confirmed', admin_disabled_user: 'Disabled by an administrator',
  admin_enabled_user: 'Re-enabled by an administrator', admin_revoked_sessions: 'Signed out by an administrator',
};

// Security settings: devices, password, two-step verification, recent activity.
export function Security({ user, onUserChange, onSignedOut }) {
  return (
    <div className="history security">
      <h2>Security</h2>
      <Devices onSignedOut={onSignedOut} />
      <PasswordChange />
      <Mfa user={user} onUserChange={onUserChange} />
      <Activity />
      <DeleteAccount onSignedOut={onSignedOut} />
    </div>
  );
}

function Devices({ onSignedOut }) {
  const [sessions, setSessions] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = () => api('/auth/sessions').then((d) => setSessions(d.sessions));
  useEffect(() => { load(); }, []);

  async function revoke(s) {
    await api(`/auth/sessions/${s.id}`, { method: 'DELETE' });
    if (s.current) return onSignedOut();
    load();
  }
  async function revokeOthers() {
    const d = await api('/auth/logout-all', { method: 'POST', body: {} });
    setMsg(`Signed out ${d.revoked} other device(s).`); load();
  }
  return (
    <section>
      <h3>Signed-in devices</h3>
      <table>
        <thead><tr><th>Device</th><th>Sign-in method</th><th>Network</th><th>Last active</th><th /></tr></thead>
        <tbody>{sessions?.map((s) => (
          <tr key={s.id}>
            <td>{s.device_label ?? 'Unknown device'} {s.current && <span className="badge badge-provider">this device</span>}</td>
            <td>{s.auth_method}</td>
            <td><small>{s.ip_prefix ?? '—'}</small></td>
            <td>{s.last_used_at ? new Date(s.last_used_at).toLocaleString() : '—'}</td>
            <td><button onClick={() => revoke(s)}>Sign out</button></td>
          </tr>))}</tbody>
      </table>
      <button className="danger" onClick={revokeOthers}>Sign out all other devices</button>
      {msg && <p className="ok">{msg}</p>}
    </section>
  );
}

function PasswordChange() {
  const [cur, setCur] = useState(''); const [next, setNext] = useState('');
  const [msg, setMsg] = useState(null); const [err, setErr] = useState(null);
  async function submit(e) {
    e.preventDefault(); setMsg(null); setErr(null);
    try {
      const d = await api('/auth/password/change', { method: 'POST', body: { currentPassword: cur, newPassword: next } });
      setMsg(`Password changed. ${d.otherSessionsRevoked} other device(s) signed out.`); setCur(''); setNext('');
    } catch (e2) { setErr(e2.message); }
  }
  return (
    <section>
      <h3>Password</h3>
      <form className="inline-form" onSubmit={submit}>
        <input type="password" placeholder="Current password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} required />
        <input type="password" placeholder="New password (12+ characters)" autoComplete="new-password" minLength={12} value={next} onChange={(e) => setNext(e.target.value)} required />
        <button>Change password</button>
      </form>
      <p className="hint">Signed in without a password (dev login)? Use "Forgot password" on the sign-in page to set one.</p>
      {msg && <p className="ok">{msg}</p>}{err && <p className="error">{err}</p>}
    </section>
  );
}

function Mfa({ user, onUserChange }) {
  const [setup, setSetup] = useState(null);
  const [qr, setQr] = useState(null);
  // The QR code is drawn in the browser: the secret is never sent to a third-party QR service.
  useEffect(() => {
    if (!setup?.otpauthUri) { setQr(null); return; }
    let live = true;
    QRCode.toDataURL(setup.otpauthUri, { margin: 1, width: 220, errorCorrectionLevel: 'M' }).then((url) => { if (live) setQr(url); }).catch(() => setQr(null));
    return () => { live = false; };
  }, [setup?.otpauthUri]);
  const [code, setCode] = useState(''); const [password, setPassword] = useState('');
  const [codes, setCodes] = useState(null); const [err, setErr] = useState(null);
  const act = (fn) => async (e) => { e?.preventDefault(); setErr(null); try { await fn(); } catch (e2) { setErr(e2.message); } };

  const start = act(async () => setSetup(await api('/auth/mfa/setup', { method: 'POST' })));
  const enable = act(async () => {
    const d = await api('/auth/mfa/enable', { method: 'POST', body: { code } });
    setCodes(d.recoveryCodes); setSetup(null); setCode(''); onUserChange((u) => ({ ...u, mfa_enabled: true }));
  });
  const disable = act(async () => {
    await api('/auth/mfa/disable', { method: 'POST', body: { password, code } });
    setPassword(''); setCode(''); onUserChange((u) => ({ ...u, mfa_enabled: false }));
  });

  return (
    <section>
      <h3>Two-step verification</h3>
      {!user.mfa_enabled && !setup && !codes && <>
        <p className="hint">Ask for a code from an authenticator app (Google Authenticator, 1Password, Authy…) at sign-in.</p>
        <button onClick={start}>Turn on</button>
      </>}
      {setup && (
        <form onSubmit={enable}>
          <p>1. Scan this QR code with your authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy…).</p>
          {qr ? <img className="mfa-qr" src={qr} width="220" height="220" alt="QR code to add Hariat Navigator to your authenticator app" /> : <p className="hint">Preparing the QR code…</p>}
          <details className="mfa-manual">
            <summary>Can't scan? Enter the key instead</summary>
            <p><code className="secret">{setup.secret.match(/.{1,4}/g).join(' ')}</code></p>
            <p className="hint">Time-based, 6 digits, 30 seconds. Or paste this setup link into an app that accepts it: <code>{setup.otpauthUri}</code></p>
          </details>
          <p>2. Enter the 6-digit code the app shows.</p>
          <div className="inline-form">
            <input inputMode="numeric" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} required />
            <button>Verify and turn on</button>
          </div>
        </form>
      )}
      {codes && (
        <div className="fallback">
          <strong>Save these recovery codes now.</strong> Each works once if you lose your phone. They will not be shown again.
          <pre>{codes.join('\n')}</pre>
          <button onClick={() => setCodes(null)}>I have saved them</button>
        </div>
      )}
      {user.mfa_enabled && !codes && (
        <form className="inline-form" onSubmit={disable}>
          <span className="ok">On</span>
          <input type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <input placeholder="Code or recovery code" value={code} onChange={(e) => setCode(e.target.value)} required />
          <button>Turn off</button>
        </form>
      )}
      {err && <p className="error">{err}</p>}
    </section>
  );
}

function Activity() {
  const [events, setEvents] = useState(null);
  useEffect(() => { api('/auth/events').then((d) => setEvents(d.events)); }, []);
  return (
    <section>
      <h3>Recent security activity</h3>
      <p className="hint">If you do not recognise something here, change your password and sign out other devices. Networks are shown as a prefix only; full IP addresses are not stored.</p>
      <table>
        <tbody>{events?.map((e) => (
          <tr key={e.id}>
            <td>{new Date(e.created_at).toLocaleString()}</td>
            <td>{EVENT_LABELS[e.type] ?? e.type}{e.byAdmin && ' (admin)'}</td>
            <td><small>{e.ip_prefix ?? ''}</small></td>
          </tr>))}</tbody>
      </table>
    </section>
  );
}

function DeleteAccount({ onSignedOut }) {
  const [password, setPassword] = useState(''); const [err, setErr] = useState(null);
  async function submit(e) {
    e.preventDefault();
    if (!confirm('Delete your account, trips and preferences permanently? This cannot be undone.')) return;
    try { await api('/me', { method: 'DELETE', body: { password } }); onSignedOut(); } catch (e2) { setErr(e2.message); }
  }
  return (
    <section>
      <h3>Delete account</h3>
      <form className="inline-form" onSubmit={submit}>
        <input type="password" placeholder="Password (leave empty for dev accounts)" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="danger">Delete my account</button>
      </form>
      {err && <p className="error">{err}</p>}
    </section>
  );
}
