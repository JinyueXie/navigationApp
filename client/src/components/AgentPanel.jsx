import { useState } from 'react';
import { api } from '../lib/api.js';
import { SourceBadge } from './PlaceSearch.jsx';
import { fmtDistance, fmtDuration, fmtTime } from '../lib/polyline.js';
import { EtaRange } from './EtaRange.jsx';

const EXAMPLES = [
  'Take me to the mall and stop for gas',
  'Take me to Avalon Mall, stop for fuel, find a quiet coffee shop with accessible parking, and arrive before 4:30 pm',
  'Visit gas, pharmacy and coffee, and arrive at Avalon Mall in 20 minutes',
];

/**
 * Natural-language trip planner. Shows the agent's question, options or proposed plan.
 * Nothing is saved until the user presses Confirm. On any AI failure the user's text is kept
 * and the manual planner below stays available.
 */
export function AgentPanel({ location, onPreview, onUseManually }) {
  const [text, setText] = useState('');
  const [convId, setConvId] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(null);
  const [confirmKey, setConfirmKey] = useState(null);
  const [showTrace, setShowTrace] = useState(false);

  async function send({ message = text, selectedPlaceId } = {}) {
    setBusy(true); setError(null); setSaved(null);
    try {
      const r = await api('/agent/plan', {
        method: 'POST',
        body: {
          message, selectedPlaceId,
          ...(convId ? { conversationId: convId } : {}),
          ...(location ? { location: { lat: location.lat, lng: location.lng } } : {}),
          utcOffsetMin: -new Date().getTimezoneOffset(),
        },
      });
      setConvId(r.conversationId);
      setResult(r);
      if (r.status === 'proposed') {
        setConfirmKey(crypto.randomUUID()); // one key per proposal: double-tap safe
        const p = r.plan;
        onPreview({
          stops: [{ ...p.origin, kind: 'origin' }, ...p.waypoints.map((w) => ({ ...w, kind: 'waypoint' })), { ...p.destination, kind: 'destination' }],
          polyline: r.route.polyline,
          route: r.route,
          arriveBy: p.arriveBy,
        });
        setText('');
      } else if (r.status === 'clarify') {
        setText('');
      }
      // fallback: keep the user's text so nothing is lost
    } catch (e) {
      setError(`${e.message}. Your request is kept — you can also plan manually below.`);
    } finally { setBusy(false); }
  }

  async function confirm() {
    setBusy(true); setError(null);
    try {
      const { trip } = await api('/agent/confirm', { method: 'POST', body: { conversationId: convId }, headers: { 'Idempotency-Key': confirmKey } });
      setSaved(trip);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  function reset() {
    setConvId(null); setResult(null); setSaved(null); setText(''); setError(null); onPreview(null);
  }

  return (
    <section className="agent">
      <h3>Plan with AI</h3>
      {!location && <p className="hint">Tip: share your location so the planner can route from where you are.</p>}
      <form onSubmit={(e) => { e.preventDefault(); if (text.trim().length >= 2) send(); }}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={1000}
                  placeholder={result?.status === 'clarify' ? 'Type your answer…' : result?.status === 'proposed' ? 'Change something, e.g. "add a pharmacy after the gas station"' : 'Where do you want to go?'} />
        <div className="row">
          <button className="primary" disabled={busy || text.trim().length < 2}>{busy ? 'Planning…' : result ? 'Send' : 'Plan trip'}</button>
          {result && <button type="button" onClick={reset}>New trip</button>}
        </div>
      </form>
      {!result && (
        <div className="examples">
          {EXAMPLES.map((ex) => <button key={ex} type="button" className="link" onClick={() => setText(ex)}>“{ex}”</button>)}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}

      {result?.status === 'fallback' && (
        <div className="fallback" role="alert">
          <strong>AI unavailable</strong> — {result.message}
          <div className="hint">Reason: {result.reason}</div>
        </div>
      )}

      {result?.status === 'clarify' && (
        <div className="bubble">
          <p>{result.question}</p>
          {result.options?.length > 0 && (
            <ul className="candidates">
              {result.options.map((o) => (
                <li key={o.placeId}>
                  <button type="button" disabled={busy} onClick={() => send({ message: '', selectedPlaceId: o.placeId })}>
                    <strong>{o.name}</strong><span>{o.address}</span><SourceBadge source={o.dataSource} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {result?.status === 'proposed' && (
        <div className="bubble">
          <p>{result.summary}</p>
          <ol className="plan-stops">
            <li>Start: {result.plan.origin.label}</li>
            {result.plan.waypoints.map((w) => (
              <li key={w.placeId}>{w.label} <SourceBadge source={w.source} />
                <span className="hint"> · {w.dwellMin} min · {w.priority === 'must' ? 'required' : 'optional'}</span></li>
            ))}
            <li><strong>{result.plan.destination.label}</strong> <SourceBadge source={result.plan.destination.source} /></li>
          </ol>
          <div className="big">{fmtDuration(result.route.durationS)} driving · {fmtDistance(result.route.distanceM)}</div>
          <div>ETA {fmtTime(result.feasibility.eta)}{result.feasibility.dwellS > 0 && <> (incl. {Math.round(result.feasibility.dwellS / 60)} min at stops)</>}</div>
          <EtaRange range={result.etaRange} compact />
          {result.feasibility.feasible === true && <p className="ok">✓ {result.feasibility.reason}</p>}
          {result.feasibility.feasible === false && (
            <div className="conflict">
              <p className="error">✗ {result.feasibility.reason}</p>
              <p className="hint">Options:</p>
              <ul>{result.alternatives.map((a, i) => <li key={i}>{a.label}</li>)}</ul>
            </div>
          )}
          {(result.explanation?.length > 0 || result.constraints?.length > 0) && (
            <details className="why" open>
              <summary>Why this route</summary>
              {result.explanation?.length > 0 && <ul>{result.explanation.map((e, i) => <li key={i}>{e}</li>)}</ul>}
              {result.constraints?.length > 0 && (
                <table className="checks"><tbody>
                  {result.constraints.map((c, i) => (
                    <tr key={i} className={c.status}>
                      <td>{c.status === 'met' ? '✓' : c.status === 'violated' ? '✗' : '?'}</td>
                      <td>{c.constraint}<div className="hint">{c.detail}</div></td>
                      <td><span className={`badge badge-${c.priority}`}>{c.priority}</span></td>
                    </tr>
                  ))}
                </tbody></table>
              )}
              {result.rejected?.length > 0 && <p className="hint">Not chosen: {result.rejected.map((r) => `${r.name.replace(' (simulated)', '')} (${r.reason})`).join(', ')}</p>}
            </details>
          )}
          <p className="hint">Route data: <SourceBadge source={result.route.source} />{!result.route.trafficAware && ' · no live traffic'}</p>
          {saved ? <p className="ok">Saved to history.</p> : (
            <div className="row">
              <button className="primary" disabled={busy} onClick={confirm}>Confirm &amp; save</button>
              <button type="button" onClick={() => onUseManually(result.plan)}>Edit manually</button>
            </div>
          )}
        </div>
      )}

      {result && (
        <div className="meta">
          {Object.keys(result.activePreferences ?? {}).length > 0 && (
            <p className="hint">Using your saved preferences: {Object.entries(result.activePreferences).map(([k, v]) => `${k.replace(/_/g, ' ')} = ${JSON.stringify(v)}`).join(', ')}</p>
          )}
          {result.trace?.length > 0 && (
            <>
              <button type="button" className="link" onClick={() => setShowTrace((s) => !s)}>{showTrace ? 'Hide' : 'Show'} how this was planned ({result.trace.length} steps, {result.latencyMs} ms)</button>
              {showTrace && (
                <ol className="trace">
                  {result.trace.map((t, i) => (
                    <li key={i} className={t.status === 'ok' ? '' : 'error'}>
                      {t.tool}{t.args ? ` ${JSON.stringify(t.args)}` : ''} — {t.status}{t.attempts > 1 ? ` after ${t.attempts} attempts` : ''} ({t.ms} ms){t.error ? `: ${t.error}` : ''}
                    </li>
                  ))}
                </ol>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
