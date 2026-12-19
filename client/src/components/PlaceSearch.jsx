import { useState } from 'react';
import { api } from '../lib/api.js';

const CATEGORIES = [
  ['gas_station', 'Fuel'], ['electric_vehicle_charging_station', 'EV charging'], ['cafe', 'Coffee'],
  ['pharmacy', 'Pharmacy'], ['restaurant', 'Food'], ['grocery_store', 'Grocery'], ['parking', 'Parking'],
];

export const SourceBadge = ({ source }) => (
  <span className={`badge badge-${source}`} title="Where this data came from">
    {source === 'provider' ? 'Verified provider' : source === 'simulated' ? 'Simulated' : 'User entered'}
  </span>
);

/**
 * Search by address/name OR by category near a point.
 * Never auto-selects when there are several matches: the user must choose (ambiguity handling).
 */
export function PlaceSearch({ label, near, onSelect, allowCategory = false, placeholder }) {
  const [text, setText] = useState('');
  const [category, setCategory] = useState('');
  const [results, setResults] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function search(e) {
    e.preventDefault();
    setBusy(true); setError(null); setResults(null);
    try {
      const data = category
        ? await api('/places/nearby', { method: 'POST', body: { category, near, radiusM: 10000 } })
        : await api('/places/geocode', { method: 'POST', body: { text, ...(near ? { near } : {}) } });
      setResults(data.candidates ?? data.places);
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  }

  function choose(p) {
    onSelect({
      placeId: p.placeId, label: p.name, address: p.address, lat: p.lat, lng: p.lng,
      source: p.source, ...(category ? { category, dwellMin: category === 'gas_station' ? 5 : 10 } : {}),
    });
    setResults(null); setText(''); setCategory('');
  }

  return (
    <div className="place-search">
      <form onSubmit={search} className="row">
        <label className="sr-only" htmlFor={`ps-${label}`}>{label}</label>
        {allowCategory && (
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Stop type">
            <option value="">Address / name</option>
            {CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l} nearby</option>)}
          </select>
        )}
        {!category && (
          <input id={`ps-${label}`} value={text} onChange={(e) => setText(e.target.value)}
                 placeholder={placeholder ?? label} minLength={2} maxLength={200} required />
        )}
        <button disabled={busy || (category && !near)}>{busy ? '…' : 'Search'}</button>
      </form>
      {category && !near && <p className="hint">Set a starting point first to search nearby.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {results && results.length === 0 && (
        <p className="hint">No verified match found. Try a more specific name or full address.</p>
      )}
      {results && results.length > 1 && <p className="hint">Several matches — please choose one:</p>}
      {results && results.length > 0 && (
        <ul className="candidates">
          {results.map((p) => (
            <li key={p.placeId}>
              <button type="button" onClick={() => choose(p)}>
                <strong>{p.name}</strong>
                <span>{p.address}{p.distanceM != null && ` · ${(p.distanceM / 1000).toFixed(1)} km`}</span>
                <SourceBadge source={p.source} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
