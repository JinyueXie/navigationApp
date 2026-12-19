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
  const [resolution, setResolution] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function search(e) {
    e.preventDefault();
    setBusy(true); setError(null); setResults(null); setResolution(null);
    try {
      const data = category
        ? await api('/places/nearby', { method: 'POST', body: { category, near, radiusM: 10000 } })
        : await api('/places/geocode', { method: 'POST', body: { text, ...(near ? { near } : {}) } });
      setResults(data.candidates ?? data.places);
      setResolution(data.resolution ?? null);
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
      {resolution && resolution.stats.raw > resolution.stats.targets && (
        <p className="hint" title={resolution.reason}>
          {resolution.stats.raw} provider results → {resolution.stats.targets} destination{resolution.stats.targets === 1 ? '' : 's'}
          {' '}({resolution.stats.raw - resolution.stats.afterMerge} duplicate{resolution.stats.raw - resolution.stats.afterMerge === 1 ? '' : 's'} merged, {resolution.stats.grouped} grouped inside a place)
        </p>
      )}
      {results && results.length > 1 && (resolution?.status === 'unique'
        ? <p className="hint">Best match first; the others are alternatives.</p>
        : <p className="hint">Several different places match. Please choose one:</p>)}
      {results && results.length > 0 && (
        <ul className="candidates">
          {results.map((p) => (
            <li key={p.placeId}>
              <button type="button" onClick={() => choose(p)} className={resolution?.selectedPlaceId === p.placeId ? 'best' : ''}>
                <strong>{p.name}</strong>
                <span>{p.address}{p.distanceM != null && ` · ${(p.distanceM / 1000).toFixed(1)} km`}</span>
                {p.aliases?.length > 0 && <span>Also listed as: {p.aliases.join(', ')}</span>}
                {p.within?.length > 0 && <span>Includes {p.within.length} place{p.within.length === 1 ? '' : 's'} inside ({p.within.map((w) => w.name).join(', ')})</span>}
                <SourceBadge source={p.source} />
              </button>
              {p.accessPoints?.map((a) => (
                <button type="button" key={a.placeId} className="access-point" onClick={() => choose({ ...p, ...a })}>
                  ↳ {a.name}
                </button>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
