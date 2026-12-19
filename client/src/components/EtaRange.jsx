import { fmtTime } from '../lib/polyline.js';

// ETA range from the prototype model (capability E). Always labelled as a prototype on simulated data.
export function EtaRange({ range, compact = false }) {
  if (!range) return null;
  const risk = { on_time: ['ok', 'On time even in the slow case'], at_risk: ['warn', 'Deadline at risk'], likely_late: ['error', 'Likely late'] }[range.deadlineRisk];
  return (
    <div className="eta-range">
      <div><strong>Likely {fmtTime(range.likely)}</strong> <span className="hint">(range {fmtTime(range.earliest)}–{fmtTime(range.latest)}, {range.confidence} confidence)</span></div>
      {risk && <div className={risk[0]}>{risk[1]}</div>}
      {!compact && range.drivers?.length > 0 && (
        <ul className="drivers">{range.drivers.map((d) => <li key={d.driver}><strong>{d.driver}</strong>: {d.detail}</li>)}</ul>
      )}
      <div className="hint model-label">{range.model}</div>
    </div>
  );
}
