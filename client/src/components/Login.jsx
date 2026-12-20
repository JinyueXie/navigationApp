import { Logo, RouteArt } from './Logo.jsx';
import { useEffect, useState } from 'react';
import { api, setToken } from '../lib/api.js';

// Sign in / create account / forgot password / reset password / confirm email.
// Links in emails come back as ?verify=<token> or ?reset=<token>.
export function Login({ onLogin }) {
  const params = new URLSearchParams(window.location.search);
  const [mode, setMode] = useState(params.get('reset') ? 'reset' : 'signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState(''); // "confirm password" when creating or resetting a password
  const [mfaCode, setMfaCode] = useState('');
  const [needMfa, setNeedMfa] = useState(false);
  const [msg, setMsg] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  // Email confirmation link
  useEffect(() => {
    const verify = params.get('verify');
    if (!verify) return;
    window.history.replaceState(null, '', '/');
    api('/auth/verify-email', { method: 'POST', body: { token: verify } })
      .then((d) => setMsg(d.message)).catch((e) => setError(e.message));
  }, []);

  const go = (m) => { setMode(m); setError(null); setMsg(null); setNeedMfa(false); setMfaCode(''); setPassword2(''); };
  const mismatch = password2.length > 0 && password !== password2;
  // A new password must be typed twice: a typo would otherwise lock the user out of the new account.
  const checkTwice = () => { if (password !== password2) throw new Error('The two passwords do not match. Type the same password in both fields.'); };

  async function run(fn) {
    setBusy(true); setError(null); setMsg(null);
    try { await fn(); } catch (e) { setError(e.message); if (e.code === 'EMAIL_NOT_VERIFIED') setMode('unverified'); }
    finally { setBusy(false); }
  }

  const signIn = (e) => { e.preventDefault(); run(async () => {
    const d = await api('/auth/login', { method: 'POST', body: { email, password, ...(needMfa ? { mfaCode } : {}) } });
    if (d.mfaRequired) { setNeedMfa(true); setMsg(d.message); return; }
    setToken(d.accessToken);
    onLogin((await api('/me')).user);
  }); };

  const register = (e) => { e.preventDefault(); run(async () => {
    checkTwice();
    const d = await api('/auth/register', { method: 'POST', body: { email, password } });
    setMsg(`${d.message}${d.emailVerificationRequired ? '' : ' (Confirmation is optional on this dev server; you can sign in now.)'}`);
    setMode('signin'); setPassword2('');
  }); };

  const forgot = (e) => { e.preventDefault(); run(async () => {
    setMsg((await api('/auth/password/forgot', { method: 'POST', body: { email } })).message);
  }); };

  const reset = (e) => { e.preventDefault(); run(async () => {
    checkTwice();
    const d = await api('/auth/password/reset', { method: 'POST', body: { token: params.get('reset'), newPassword: password } });
    window.history.replaceState(null, '', '/');
    setPassword(''); setPassword2(''); setMode('signin'); setMsg(d.message);
  }); };

  const resend = () => run(async () => {
    setMsg((await api('/auth/resend-verification', { method: 'POST', body: { email } })).message);
  });

  const devLogin = () => run(async () => {
    const d = await api('/auth/dev-login', { method: 'POST', body: { email: email || 'demo@hariat.test' } });
    setToken(d.accessToken);
    onLogin((await api('/me')).user);
  });

  const emailInput = <input type="email" placeholder="Email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />;
  const pw2Input = (label) => <>
    <input type="password" placeholder={label} autoComplete="new-password" value={password2} onChange={(e) => setPassword2(e.target.value)} required aria-invalid={mismatch} />
    {mismatch && <p className="error" role="alert">The passwords do not match.</p>}
  </>;
  const pwInput = (label, ac) => <input type="password" placeholder={label} autoComplete={ac} minLength={mode === 'signin' ? 1 : 12} value={password} onChange={(e) => setPassword(e.target.value)} required />;

  return (
    <div className="login-wrap">
      <aside className="login-hero">
        <h1 className="brand"><Logo size={32} />Hariat Navigator</h1>
        <p className="hero-title">Plan smarter.<br /><span className="hl">Adapt live.</span></p>
        <p className="tagline">AI trip planning and live navigation for St. John's, NL.</p>
        <RouteArt />
      </aside>
      <div className="login-side">
      <form className="login" onSubmit={{ signin: signIn, register, forgot, reset, unverified: signIn }[mode]}>
        <p className="form-title">{{ signin: 'Welcome back', register: 'Create your account', forgot: 'Reset your password', reset: 'Choose a new password', unverified: 'Confirm your email' }[mode]}</p>
        {mode === 'signin' && <>
          {emailInput}{pwInput('Password', 'current-password')}
          {needMfa && <input inputMode="numeric" placeholder="6-digit code or recovery code" autoComplete="one-time-code" value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} autoFocus required />}
          <button className="primary" disabled={busy}>Sign in</button>
          <div className="login-links">
            <button type="button" className="link" onClick={() => go('register')}>Create account</button>
            <button type="button" className="link" onClick={() => go('forgot')}>Forgot password?</button>
          </div>
        </>}
        {mode === 'register' && <>
          {emailInput}{pwInput('Password (12+ characters)', 'new-password')}{pw2Input('Confirm password')}
          <p className="hint">Use a long passphrase. Common passwords and ones containing your email name are refused.</p>
          <button className="primary" disabled={busy}>Create account</button>
          <button type="button" className="link" onClick={() => go('signin')}>Back to sign in</button>
        </>}
        {mode === 'forgot' && <>
          <p className="hint">We will email you a link that works once, for 30 minutes.</p>
          {emailInput}
          <button className="primary" disabled={busy}>Send reset link</button>
          <button type="button" className="link" onClick={() => go('signin')}>Back to sign in</button>
        </>}
        {mode === 'reset' && <>
          <p className="hint">Choose a new password. Every device will be signed out.</p>
          {pwInput('New password (12+ characters)', 'new-password')}{pw2Input('Confirm new password')}
          <button className="primary" disabled={busy}>Set new password</button>
        </>}
        {mode === 'unverified' && <>
          <p className="hint">Confirm your email before signing in.</p>
          <button type="button" onClick={resend} disabled={busy}>Send a new confirmation link</button>
          <button type="button" className="link" onClick={() => go('signin')}>Back to sign in</button>
        </>}
        {msg && <p className="ok">{msg}</p>}
        {error && <p className="error">{error}</p>}
        {import.meta.env.DEV && (
          <details className="dev-tools">
            <summary>Developer tools (not in production)</summary>
            <button type="button" onClick={devLogin} disabled={busy}>Quick demo sign-in (no password)</button>
            <DevOutbox email={email} />
          </details>
        )}
      </form>
      </div>
    </div>
  );
}

// SIMULATED inbox: there is no email provider in this assessment, so the server keeps sent mail in memory.
function DevOutbox({ email }) {
  const [messages, setMessages] = useState(null);
  const load = () => api(`/auth/dev/outbox${email ? `?email=${encodeURIComponent(email)}` : ''}`).then((d) => setMessages(d.messages)).catch(() => setMessages([]));
  return (
    <div className="outbox">
      <button type="button" onClick={load}>Open simulated email inbox{email ? ` for ${email}` : ''}</button>
      {messages?.length === 0 && <p className="hint">No messages.</p>}
      {messages?.map((m) => (
        <div key={m.id} className="mail">
          <strong>{m.subject}</strong> <small>{new Date(m.at).toLocaleTimeString()} · to {m.to}</small>
          {m.link ? <p><a href={m.link}>{m.template === 'verify_email' ? 'Confirm email' : 'Reset password'}</a></p> : <p className="hint">{m.body}</p>}
        </div>
      ))}
    </div>
  );
}
