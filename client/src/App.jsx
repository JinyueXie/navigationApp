import { Logo } from './components/Logo.jsx';
import { useEffect, useState } from 'react';
import { api, setToken, refreshSession } from './lib/api.js';
import { useGeolocation } from './hooks/useGeolocation.js';
import { TripPlanner } from './components/TripPlanner.jsx';
import { History } from './components/History.jsx';
import { Preferences } from './components/Preferences.jsx';
import { Login } from './components/Login.jsx';
import { Security } from './components/Security.jsx';
import { Admin } from './components/Admin.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [health, setHealth] = useState(null);
  const [tab, setTab] = useState('plan');
  const [openTrip, setOpenTrip] = useState(null); // a trip from History to load into the planner: { id, nonce }
  const [checking, setChecking] = useState(true);
  const geo = useGeolocation();

  useEffect(() => {
    api('/health').then(setHealth).catch(() => setHealth({ status: 'down' }));
    // Restore the session from the HttpOnly refresh cookie (the access token is never persisted).
    const isEmailLink = /[?&](verify|reset)=/.test(window.location.search);
    (isEmailLink ? Promise.resolve(false) : refreshSession())
      .then((ok) => (ok ? api('/me').then((d) => setUser(d.user)) : null))
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);

  const signedOut = () => { setToken(null); setUser(null); setTab('plan'); };
  if (checking) return <p className="hint" style={{ padding: 24 }}>Loading…</p>;
  if (!user) return <Login onLogin={setUser} />;

  async function logout() {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    signedOut();
  }

  return (
    <div className="app">
      <header>
        <h1 className="brand"><Logo size={26} />Hariat Navigator</h1>
        <nav>
          <button className={tab === 'plan' ? 'active' : ''} onClick={() => setTab('plan')}>Plan</button>
          <button className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>History &amp; privacy</button>
          <button className={tab === 'security' ? 'active' : ''} onClick={() => setTab('security')}>Security</button>
          {user.role === 'admin' && <button className={tab === 'admin' ? 'active' : ''} onClick={() => setTab('admin')}>Admin</button>}
        </nav>
        <span className="status">
          {health?.ai?.enabled ? 'AI ready' : 'AI off · manual mode'} · maps: {health?.maps?.provider ?? '?'}
        </span>
        <button className="link" onClick={logout}>Sign out</button>
      </header>
      {health?.status === 'down' && <p className="error banner">Server unreachable. Check that the API is running.</p>}
      {/* The planner stays mounted on other tabs, so a plan, the AI conversation and navigation survive a tab switch. */}
      <TripPlanner geo={geo} simulated={health?.maps?.simulated} hidden={tab !== 'plan'} openTrip={openTrip} />
      {tab === 'history' && <div className="history"><Preferences /><History user={user} onUserChange={setUser} onOpen={(id) => { setOpenTrip({ id, nonce: crypto.randomUUID() }); setTab('plan'); }} /></div>}
      {tab === 'security' && <Security user={user} onUserChange={setUser} onSignedOut={signedOut} />}
      {tab === 'admin' && user.role === 'admin' && <Admin />}
    </div>
  );
}
