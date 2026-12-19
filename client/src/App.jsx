import { useEffect, useState } from 'react';
import { api, setToken, hasToken } from './lib/api.js';
import { useGeolocation } from './hooks/useGeolocation.js';
import { TripPlanner } from './components/TripPlanner.jsx';
import { History } from './components/History.jsx';
import { Preferences } from './components/Preferences.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [health, setHealth] = useState(null);
  const [tab, setTab] = useState('plan');
  const geo = useGeolocation();

  useEffect(() => {
    api('/health').then(setHealth).catch(() => setHealth({ status: 'down' }));
    if (hasToken()) api('/me').then((d) => setUser(d.user)).catch(() => {});
  }, []);

  if (!user) return <Login onLogin={setUser} />;

  async function logout() {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    setToken(null); setUser(null);
  }

  return (
    <div className="app">
      <header>
        <h1>Hariat Navigator</h1>
        <nav>
          <button className={tab === 'plan' ? 'active' : ''} onClick={() => setTab('plan')}>Plan</button>
          <button className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>History &amp; privacy</button>
        </nav>
        <span className="status">
          {health?.ai?.enabled ? 'AI ready' : 'AI off · manual mode'} · maps: {health?.maps?.provider ?? '?'}
        </span>
        <button className="link" onClick={logout}>Sign out</button>
      </header>
      {health?.status === 'down' && <p className="error banner">Server unreachable. Check that the API is running.</p>}
      {tab === 'plan'
        ? <TripPlanner geo={geo} simulated={health?.maps?.simulated} />
        : <div className="history"><Preferences /><History user={user} onUserChange={setUser} /></div>}
    </div>
  );
}

function Login({ onLogin }) {
  const [email, setEmail] = useState('demo@hariat.test');
  const [error, setError] = useState(null);
  async function submit(e) {
    e.preventDefault();
    try {
      const d = await api('/auth/dev-login', { method: 'POST', body: { email } });
      setToken(d.token);
      onLogin((await api('/me')).user);
    } catch (err) { setError(err.message); }
  }
  return (
    <form className="login" onSubmit={submit}>
      <h1>Hariat Navigator</h1>
      <p className="hint">Development sign-in (no password). Production would use an identity provider.</p>
      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      <button className="primary">Sign in</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
