import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { fmtDistance, fmtDuration } from '../lib/polyline.js';

// Trip history with user controls: view, delete one, delete all, retention setting.
export function History({ user, onUserChange, onOpen }) {
  const [trips, setTrips] = useState(null);
  const [error, setError] = useState(null);

  const load = () => api('/trips').then((d) => setTrips(d.trips)).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  async function remove(id) {
    await api(`/trips/${id}`, { method: 'DELETE' });
    setTrips((t) => t.filter((x) => x.id !== id));
  }
  async function removeAll() {
    if (!confirm('Delete your entire trip history? This cannot be undone.')) return;
    await api('/trips', { method: 'DELETE' });
    setTrips([]);
  }
  async function updateSettings(patch) {
    const { user: u } = await api('/me', { method: 'PATCH', body: patch });
    onUserChange((prev) => ({ ...prev, ...u }));
  }

  return (
    <div>
      <h2>Trip history</h2>
      <div className="settings">
        <label><input type="checkbox" checked={user.save_history}
          onChange={(e) => updateSettings({ saveHistory: e.target.checked })} /> Save my original trip requests</label>
        <label>Keep history for{' '}
          <select value={user.history_retention_days} onChange={(e) => updateSettings({ historyRetentionDays: Number(e.target.value) })}>
            {[7, 30, 90, 365].map((d) => <option key={d} value={d}>{d} days</option>)}
          </select></label>
      </div>
      {error && <p className="error">{error}</p>}
      {trips?.length === 0 && <p className="hint">No saved trips.</p>}
      {trips?.length > 0 && (
        <>
          <p className="hint">Open a trip to see it on the map and start navigation. The route is recalculated with current traffic.</p>
          <table>
            <thead><tr><th>Date</th><th>Destination</th><th>Stops</th><th>Distance</th><th>Duration</th><th /></tr></thead>
            <tbody>
              {trips.map((t) => (
                <tr key={t.id}>
                  <td>{new Date(t.created_at).toLocaleString()}</td>
                  <td>{t.destination}</td>
                  <td>{t.waypoint_count}</td>
                  <td>{t.distance_m != null && fmtDistance(t.distance_m)}</td>
                  <td>{t.duration_s != null && fmtDuration(t.duration_s)}</td>
                  <td className="row-actions">
                    {onOpen && <button className="primary" onClick={() => onOpen(t.id)} aria-label={`Open the trip to ${t.destination} in the planner`}>Open</button>}
                    <button onClick={() => remove(t.id)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="danger" onClick={removeAll}>Delete all history</button>
        </>
      )}
    </div>
  );
}
