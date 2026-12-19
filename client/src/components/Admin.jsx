import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';

// Admin console: account controls and the security log only. Admins cannot see users' trips.
export function Admin() {
  const [q, setQ] = useState('');
  const [users, setUsers] = useState([]);
  const [events, setEvents] = useState([]);
  const [selected, setSelected] = useState(null);
  const [err, setErr] = useState(null);

  const search = (e) => { e?.preventDefault(); api(`/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((d) => setUsers(d.users)).catch((e2) => setErr(e2.message)); };
  const loadEvents = (userId) => api(`/admin/security-events${userId ? `?userId=${userId}` : ''}`).then((d) => setEvents(d.events));
  useEffect(() => { search(); loadEvents(); }, []);

  async function setStatus(u, status) {
    const reason = status === 'disabled' ? prompt(`Reason for disabling ${u.email}?`) : null;
    if (status === 'disabled' && reason === null) return;
    try { await api(`/admin/users/${u.id}/status`, { method: 'POST', body: { status, ...(reason ? { reason } : {}) } }); search(); loadEvents(selected); }
    catch (e) { setErr(e.message); }
  }
  async function signOut(u) {
    const d = await api(`/admin/users/${u.id}/revoke-sessions`, { method: 'POST' });
    alert(`Signed out ${d.revoked} session(s) for ${u.email}.`); search(); loadEvents(selected);
  }

  return (
    <div className="history">
      <h2>Admin · accounts</h2>
      <p className="hint">Admins can disable accounts, sign users out and read the security log. They cannot read anyone's trips, stops or preferences.</p>
      <form className="inline-form" onSubmit={search}>
        <input placeholder="Search email" value={q} onChange={(e) => setQ(e.target.value)} />
        <button>Search</button>
      </form>
      {err && <p className="error">{err}</p>}
      <table>
        <thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Verified</th><th>2-step</th><th>Devices</th><th /></tr></thead>
        <tbody>{users.map((u) => (
          <tr key={u.id} className={selected === u.id ? 'selected' : ''}>
            <td><button className="link" onClick={() => { setSelected(u.id); loadEvents(u.id); }}>{u.email}</button></td>
            <td>{u.role}</td>
            <td>{u.status}{u.locked_until && new Date(u.locked_until) > new Date() ? ' (locked)' : ''}{u.status_reason ? ` · ${u.status_reason}` : ''}</td>
            <td>{u.email_verified_at ? 'yes' : 'no'}</td>
            <td>{u.mfa_enabled ? 'on' : 'off'}</td>
            <td>{u.active_sessions}</td>
            <td>
              {u.status === 'active'
                ? <button onClick={() => setStatus(u, 'disabled')}>Disable</button>
                : <button onClick={() => setStatus(u, 'active')}>Enable</button>}
              <button onClick={() => signOut(u)}>Sign out everywhere</button>
            </td>
          </tr>))}</tbody>
      </table>

      <h3>Security log {selected && <button className="link" onClick={() => { setSelected(null); loadEvents(); }}>(show all)</button>}</h3>
      <table>
        <thead><tr><th>Time</th><th>Event</th><th>User</th><th>By admin</th><th>Network</th><th>Details</th></tr></thead>
        <tbody>{events.map((e) => (
          <tr key={e.id}>
            <td>{new Date(e.created_at).toLocaleString()}</td>
            <td>{e.type}</td>
            <td><small>{e.user_id?.slice(0, 8) ?? '—'}</small></td>
            <td><small>{e.actor_id?.slice(0, 8) ?? ''}</small></td>
            <td><small>{e.ip_prefix ?? ''}</small></td>
            <td><small>{Object.keys(e.details ?? {}).length ? JSON.stringify(e.details) : ''}</small></td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}
