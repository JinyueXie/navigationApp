import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { PlaceSearch, SourceBadge } from './PlaceSearch.jsx';

// Explicit, user-controlled preferences (capability D). Only these keys exist; nothing is inferred.
const FIELDS = [
  { key: 'avoid_tolls', label: 'Avoid tolls', type: 'bool' },
  { key: 'avoid_highways', label: 'Avoid highways', type: 'bool' },
  { key: 'fuel_type', label: 'Preferred fuel', type: 'select', options: ['regular', 'premium', 'diesel', 'electric'] },
  { key: 'accessibility', label: 'Accessibility needs', type: 'select', options: ['accessible_parking', 'step_free_entrance'] },
  { key: 'default_objective', label: 'Default route goal', type: 'select', options: ['fastest', 'fewest_stops', 'lowest_energy', 'accessible', 'scenic'] },
  { key: 'max_detour_min', label: 'Max detour for stops (min)', type: 'number', min: 1, max: 60, step: 1 },
  { key: 'fuel_consumption_l_per_100km', label: 'Fuel consumption (L/100 km)', type: 'number', min: 2, max: 40, step: 0.1 },
];

export function Preferences() {
  const [prefs, setPrefs] = useState(null);
  const [error, setError] = useState(null);
  const [drafts, setDrafts] = useState({});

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
  async function removeAll() {
    if (!window.confirm('Delete all saved preferences and usual destinations?')) return;
    await api('/preferences', { method: 'DELETE' });
    await load();
    window.dispatchEvent(new Event('saved-places-changed'));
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
                  {f.type === 'bool' && <input type="checkbox" checked={cur?.value === true} onChange={(e) => save(f.key, e.target.checked)} aria-label={f.label} />}
                  {f.type === 'select' && (
                    <select value={cur?.value ?? ''} onChange={(e) => (e.target.value ? save(f.key, e.target.value) : remove(f.key))} aria-label={f.label}>
                      <option value="">— not set —</option>
                      {f.options.map((o) => <option key={o} value={o}>{o.replace(/_/g, ' ')}</option>)}
                    </select>
                  )}
                  {f.type === 'number' && (
                    <form className="row pref-num" onSubmit={(e) => { e.preventDefault(); const v = Number(drafts[f.key]); if (Number.isFinite(v)) save(f.key, v).then(() => setDrafts((d) => ({ ...d, [f.key]: '' }))); }}>
                      <input type="number" min={f.min} max={f.max} step={f.step} aria-label={f.label} placeholder={cur ? String(cur.value) : 'not set'}
                             value={drafts[f.key] ?? ''} onChange={(e) => setDrafts((d) => ({ ...d, [f.key]: e.target.value }))} />
                      <button disabled={drafts[f.key] === undefined || drafts[f.key] === ''}>Set</button>
                    </form>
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
      <UsualDestinations />
      <p><button className="danger" onClick={removeAll}>Delete all preferences and saved places</button></p>
    </section>
  );
}

/** Usual destinations: verified places saved under a label ("Home", "Work"). Say "take me home" to the planner. */
function UsualDestinations() {
  const [places, setPlaces] = useState(null);
  const [label, setLabel] = useState('');
  const [picked, setPicked] = useState(null);
  const [renaming, setRenaming] = useState({});
  const [error, setError] = useState(null);

  const load = () => api('/saved-places').then((d) => setPlaces(d.places)).catch((e) => setError(e.message));
  useEffect(() => {
    load();
    const reload = () => load();
    window.addEventListener('saved-places-changed', reload);
    return () => window.removeEventListener('saved-places-changed', reload);
  }, []);
  const changed = async () => { await load(); window.dispatchEvent(new Event('saved-places-changed')); };

  async function add(e) {
    e.preventDefault();
    setError(null);
    try {
      await api('/saved-places', { method: 'PUT', body: { label: label.trim(), placeId: picked.placeId, name: picked.label } });
      setLabel(''); setPicked(null); await changed();
    } catch (err) { setError(err.message); }
  }
  async function rename(p) {
    setError(null);
    try { await api(`/saved-places/${p.id}`, { method: 'PATCH', body: { label: renaming[p.id] } }); setRenaming((r) => ({ ...r, [p.id]: undefined })); await changed(); }
    catch (err) { setError(err.message); }
  }
  async function remove(p) {
    await api(`/saved-places/${p.id}`, { method: 'DELETE' });
    await changed();
  }

  if (!places) return null;
  return (
    <div className="usual">
      <h3>Usual destinations</h3>
      <p className="hint">Places you save yourself, e.g. "Home" or "Work" (never learned from your trips). Then ask the planner "take me home".
        Only the place you mention is shared with the AI, and never its coordinates.</p>
      {places.length > 0 && (
        <table>
          <tbody>
            {places.map((p) => (
              <tr key={p.id}>
                <td>
                  {renaming[p.id] !== undefined
                    ? <input value={renaming[p.id]} maxLength={40} aria-label={`New name for ${p.label}`} onChange={(e) => setRenaming((r) => ({ ...r, [p.id]: e.target.value }))} />
                    : <strong>{p.label}</strong>}
                </td>
                <td>{p.place.name} <SourceBadge source={p.place.source} />{p.place.address && <span className="hint"> · {p.place.address}</span>}</td>
                <td>
                  {renaming[p.id] !== undefined
                    ? <><button onClick={() => rename(p)} disabled={!renaming[p.id]?.trim()}>Save</button> <button onClick={() => setRenaming((r) => ({ ...r, [p.id]: undefined }))}>Cancel</button></>
                    : <button onClick={() => setRenaming((r) => ({ ...r, [p.id]: p.label }))}>Rename</button>}
                </td>
                <td><button onClick={() => remove(p)}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {places.length === 0 && <p className="hint">No saved places yet.</p>}
      <div className="usual-add">
        {!picked
          ? <PlaceSearch label="Place to save" placeholder="Search a place to save, e.g. Village Shopping Centre" onSelect={setPicked} />
          : (
            <form className="row" onSubmit={add}>
              <span>{picked.label} <SourceBadge source={picked.source} /></span>
              <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} placeholder='Name, e.g. "Home"' aria-label="Name for this place" required />
              <button disabled={!label.trim()}>Save place</button>
              <button type="button" onClick={() => setPicked(null)}>Cancel</button>
            </form>
          )}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
