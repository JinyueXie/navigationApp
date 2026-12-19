import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';

// Explicit, user-controlled preferences (capability D). Only these keys exist; nothing is inferred.
const FIELDS = [
  { key: 'avoid_tolls', label: 'Avoid tolls', type: 'bool' },
  { key: 'avoid_highways', label: 'Avoid highways', type: 'bool' },
  { key: 'fuel_type', label: 'Preferred fuel', type: 'select', options: ['regular', 'premium', 'diesel', 'electric'] },
  { key: 'accessibility', label: 'Accessibility needs', type: 'select', options: ['accessible_parking', 'step_free_entrance'] },
  { key: 'default_objective', label: 'Default route goal', type: 'select', options: ['fastest', 'fewest_stops', 'lowest_energy', 'accessible', 'scenic'] },
];

export function Preferences() {
  const [prefs, setPrefs] = useState(null);
  const [error, setError] = useState(null);

  const load = () => api('/preferences').then((d) => setPrefs(Object.fromEntries(d.preferences.map((p) => [p.key, p])))).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  async function save(key, value) {
    setError(null);
    try { await api(`/preferences/${key}`, { method: 'PUT', body: { value } }); await load(); } catch (e) { setError(e.message); }
  }
  async function remove(key) {
    await api(`/preferences/${key}`, { method: 'DELETE' });
    await load();
  }

  if (!prefs) return null;
  return (
    <section className="prefs">
      <h2>Saved preferences</h2>
      <p className="hint">Only what you set here is remembered. The AI planner uses these and shows which ones it applied. No precise location history is kept.</p>
      <table>
        <tbody>
          {FIELDS.map((f) => {
            const cur = prefs[f.key];
            return (
              <tr key={f.key}>
                <td>{f.label}</td>
                <td>
                  {f.type === 'bool'
                    ? <input type="checkbox" checked={cur?.value === true} onChange={(e) => save(f.key, e.target.checked)} aria-label={f.label} />
                    : (
                      <select value={cur?.value ?? ''} onChange={(e) => (e.target.value ? save(f.key, e.target.value) : remove(f.key))} aria-label={f.label}>
                        <option value="">— not set —</option>
                        {f.options.map((o) => <option key={o} value={o}>{o.replace(/_/g, ' ')}</option>)}
                      </select>
                    )}
                </td>
                <td>{cur ? <span className="hint">saved {new Date(cur.updated_at).toLocaleDateString()}</span> : <span className="hint">not set</span>}</td>
                <td>{cur && <button onClick={() => remove(f.key)}>Delete</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
