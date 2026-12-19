import { useState } from 'react';
import { api } from '../lib/api.js';

// Fuel cost and budget for a route (capability B). Every number comes from the server: the price has a source and a
// date (Statistics Canada, or entered by you); when something is missing it says "unknown" and lets you fill it in.
export function CostBox({ cost: initial, distanceM, budgetCad = null, near = null, alternatives = [] }) {
  const [cost, setCost] = useState(initial);
  const [price, setPrice] = useState('');
  const [cons, setCons] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  if (!cost) return null;
  const fuelType = cost.price?.fuelType ?? 'regular';
  if (fuelType === 'electric') {
    return <div className="cost"><strong>⚡ Charging cost not estimated</strong><div className="hint">Your preferred fuel is electric: the app has no verified charging prices, so it does not guess a cost{budgetCad != null ? ` and cannot check your $${budgetCad} budget` : ''}.</div></div>;
  }

  async function save(e) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (price) await api('/fuel-prices', { method: 'PUT', body: { fuelType, centsPerLitre: Number(price) } });
      if (cons) await api('/preferences/fuel_consumption_l_per_100km', { method: 'PUT', body: { value: Number(cons) } });
      const r = await api('/cost-estimate', { method: 'POST', body: { distanceM, budgetCad, ...(near ? { near: { lat: near.lat, lng: near.lng } } : {}) } });
      setCost(r.cost); setPrice(''); setCons('');
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const p = cost.price;
  const known = p?.status === 'known';
  const overBudget = cost.withinBudget === false;
  return (
    <div className={`cost ${overBudget ? 'over' : ''}`}>
      <div className="cost-head">
        <strong>⛽ Fuel {cost.status === 'estimated' ? `≈ $${cost.fuelCostCad.toFixed(2)}` : 'cost unknown'}</strong>
        {budgetCad != null && <span className={`badge ${cost.withinBudget == null ? 'badge-mixed' : cost.withinBudget ? 'badge-provider' : 'badge-must'}`}>
          {cost.withinBudget == null ? `budget $${budgetCad}: unknown` : cost.withinBudget ? `within $${budgetCad} budget` : `over $${budgetCad} budget`}</span>}
      </div>
      {cost.status === 'estimated' && <div className="hint">{cost.formula} · {cost.litres} L</div>}
      {known ? (
        <div className="hint">
          Price {p.centsPerLitre}¢/L {p.fuelType} · <span className={`badge ${p.source === 'user' ? 'badge-user' : 'badge-provider'}`}>{p.sourceLabel}</span>
          {' · '}{p.source === 'user' ? `entered ${new Date(p.asOf).toLocaleDateString()}` : `${p.period} average, published ${new Date(p.asOf).toLocaleDateString()}`}
          {p.sourceUrl && <> · <a href={p.sourceUrl} target="_blank" rel="noreferrer">source</a></>}
        </div>
      ) : <div className="hint">Fuel price unknown: {p?.reason ?? 'no data'}</div>}
      {!cost.consumption && <div className="hint">Your vehicle's fuel consumption is not set.</div>}
      <div className="hint">Not included: {cost.notIncluded.join(', ')}.</div>
      {overBudget && alternatives.length > 0 && (
        <ul className="cost-alts">{alternatives.filter((a) => /fuel about/.test(a.label)).map((a, i) => <li key={i}>{a.label}</li>)}</ul>
      )}
      <form className="cost-fill" onSubmit={save}>
        <input type="number" step="0.1" min="50" max="500" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)}
               aria-label="Fuel price in cents per litre" title="The price you pay (¢/L)" placeholder={known ? 'Your price ¢/L' : 'Price ¢/L'} />
        <input type="number" step="0.1" min="2" max="40" inputMode="decimal" value={cons} onChange={(e) => setCons(e.target.value)}
               aria-label="Fuel consumption in litres per 100 km" placeholder={cost.consumption ? `${cost.consumption.lPer100km} L/100km` : 'L/100 km'} />
        <button type="submit" disabled={busy || (!price && !cons)}>Update</button>
      </form>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** Scenic route result: what it passes and what it costs in time, or why there is none. */
export function ScenicNote({ scenic }) {
  if (!scenic) return null;
  return scenic.available ? (
    <div className="scenic ok-box">
      <strong>🌊 Scenic route via {scenic.via}</strong>
      <div className="hint">{scenic.sharePct}% of the drive near coast, parks or viewpoints (fastest route: {scenic.fastestSharePct}%) · +{scenic.extraMin} min
        {scenic.passes?.length > 0 && <> · passes {scenic.passes.map((x) => x.name).join(', ')}</>}</div>
      <div className="hint"><span className="badge badge-provider">OpenStreetMap data</span> {scenic.attribution}</div>
    </div>
  ) : (
    <div className="scenic">
      <strong>Scenic route not available</strong>
      <div className="hint">{scenic.reason}</div>
    </div>
  );
}
