import { useRef, useState } from 'react';
import { useVoice } from '../hooks/useVoice.js';
import { interpret, spokenReply, stripEcho } from '../lib/voiceIntent.js';
import { api } from '../lib/api.js';
import { SourceBadge } from './PlaceSearch.jsx';
import { fmtDistance, fmtDuration, fmtTime } from '../lib/polyline.js';
import { EtaRange } from './EtaRange.jsx';
import { CostBox, ScenicNote } from './CostBox.jsx';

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
export function AgentPanel({ location, onPreview, onUseManually, onStartNavigation, onSaved = () => {}, activeTrip = null, onRouteChanged = () => {}, driving = false, onNewTrip = null, canReset = false, onActive = () => {} }) {
  const [text, setText] = useState('');
  const [convId, setConvId] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(null);
  const [confirmKey, setConfirmKey] = useState(null);
  const [showTrace, setShowTrace] = useState(false);
  // The last proposed plan. It stays on the server until confirmed, so a follow-up question or a misheard
  // reply does not lose it: the user can still see it, confirm it, or start it.
  const [lastPlan, setLastPlan] = useState(null);
  const lastPlanRef = useRef(null);
  const savedRef = useRef(false);
  const voice = useVoice({ getHints: () => {
    // Bias speech recognition toward names currently on screen (options, plan stops).
    const r = resultRef.current;
    return [...(r?.options ?? []).map((o) => o.name), ...(r?.plan ? [r.plan.destination.label, ...r.plan.waypoints.map((w) => w.label)] : [])].map((n) => n.replace(' (simulated)', ''));
  } });
  const voiceTurn = useRef(false);     // was the last turn spoken?
  const resultRef = useRef(null);       // latest result, for voice callbacks
  const convIdRef = useRef(null);       // latest conversation id (callbacks may come from an older render)
  const confirmKeyRef = useRef(null);
  const lastSpoken = useRef({ text: '', listen: false });
  // What the last spoken question expects (voice turn-taking): null = nothing, the mic stays closed.
  // 'answer' (pick a place / answer a question), 'confirm' (save the plan), 'start_navigation' (yes / no).
  const awaiting = useRef(null);
  const [voiceNote, setVoiceNote] = useState(null); // "did you say…?" when speech was unclear

  // Speak; if the reply is a question, the mic reopens on its own for the answer.
  function say(text, { expect = null } = {}) {
    awaiting.current = expect;
    lastSpoken.current = { text, expect };
    voice.speak(text, { listen: expect !== null });
  }
  voice.updateHandler(onHeard);

  // One spoken turn: interpret what was heard in the current state, then act (capability C).
  function onHeard(heard) {
    setVoiceNote(null);
    voiceTurn.current = true;
    const expected = awaiting.current;
    awaiting.current = null;
    // Drop the app's own words if the mic picked up the spoken reply (no headphones).
    const own = stripEcho(heard.transcript, lastSpoken.current.text);
    if (!own) { if (expected) awaiting.current = expected; voiceTurn.current = false; return; }
    heard = { ...heard, transcript: own };
    const planPending = Boolean(lastPlanRef.current) && !savedRef.current && resultRef.current?.status !== 'proposed';
    const it = interpret(heard, resultRef.current, { awaiting: expected, planPending });
    if ((it.action === 'confirm' || it.action === 'start_navigation') && planPending) showPlan();
    if (it.action === 'confirm') return confirm(true);
    if (it.action === 'start_navigation') return startNavigation();
    if (it.action === 'decline') return say('Okay. Tap Start navigation when you are ready.');
    if (it.action === 'select') return send({ message: '', selectedPlaceId: it.placeId });
    if (it.action === 'send') { setText(it.text); return send({ message: it.text }); }
    if (it.action === 'cancel') return say('Okay, cancelled.');
    if (it.action === 'repeat') return lastSpoken.current.text ? say(lastSpoken.current.text, { expect: lastSpoken.current.expect }) : say('Nothing to repeat yet.');
    if (it.action === 'ask_again') {
      setVoiceNote(it);
      // Still waiting for the same answer (or a clearer one): keep the question open.
      return say(it.alternatives?.length > 1 ? `${it.reason} Did you mean: ${it.alternatives[0]}, or ${it.alternatives[1]}? You can also tap or type.` : it.reason, { expect: expected ?? 'answer' });
    }
    if (it.action === 'ignore' && expected) awaiting.current = expected;
  }

  // "Yes" to "Do you want to start navigation?" (or "start navigation"): same as tapping the button.
  function startNavigation() {
    const r = resultRef.current;
    if (driving) return say('Navigation is already running.');
    if (r?.status !== 'proposed' || !onStartNavigation?.()) return say('There is no route to start yet.');
    say('Starting navigation. Drive safely.');
  }

  async function send({ message = text, selectedPlaceId } = {}) {
    setBusy(true); setError(null); setSaved(null);
    if (!voiceTurn.current) awaiting.current = null; // typing or tapping answers any pending spoken question
    try {
      const r = await api('/agent/plan', {
        method: 'POST',
        body: {
          message, selectedPlaceId,
          ...(convIdRef.current ? { conversationId: convIdRef.current } : {}),
          ...(location ? { location: { lat: location.lat, lng: location.lng } } : {}),
          utcOffsetMin: -new Date().getTimezoneOffset(),
          inputMode: voiceTurn.current ? 'voice' : 'text',
          // While navigating a saved trip, a request changes THAT trip (the server loads it; position = simulated or GPS).
          ...(activeTrip ? { activeTrip } : {}),
        },
      });
      setConvId(r.conversationId);
      convIdRef.current = r.conversationId;
      if (r.confirmRequested) {
        // "Confirm change" typed or said while a plan was waiting: the server returned that plan unchanged, without
        // asking the model. Apply it exactly as the Confirm button does.
        setResult(r); resultRef.current = r; setLastPlan(r); lastPlanRef.current = r; savedRef.current = false; setText('');
        const key = crypto.randomUUID(); setConfirmKey(key); confirmKeyRef.current = key;
        const spoken = voiceTurn.current;
        voiceTurn.current = false;
        return await confirm(spoken);
      }
      setResult(r); onActive(true);
      if (r.status === 'proposed') { setLastPlan(r); lastPlanRef.current = r; savedRef.current = false; }
      resultRef.current = r;
      if (voiceTurn.current) {
        // Speak a short reply. If it asks something (which place? / say "confirm"), the mic reopens for the
        // answer; otherwise it stays closed until the user taps it again.
        say(spokenReply(r, { driving }), { expect: r.status === 'clarify' ? 'answer' : r.status === 'proposed' ? 'confirm' : null });
      }
      if (r.status === 'proposed') {
        const key = crypto.randomUUID(); // one key per proposal: double-tap safe
        setConfirmKey(key); confirmKeyRef.current = key;
        // A change to the trip being driven is not previewed over the live route; it applies on Confirm.
        // A change to the plan on screen (while planning) is previewed on the map until the user decides.
        if (!r.revisesActiveRoute) onPreview(previewOf(r));
        setText('');
      } else if (r.status === 'clarify') {
        setText('');
      }
      // fallback: keep the user's text so nothing is lost
    } catch (e) {
      setError(`${e.message}. Your request is kept — you can also plan manually below.`);
      if (voiceTurn.current) say('Sorry, something went wrong. Your request is kept on screen.');
    } finally { setBusy(false); voiceTurn.current = false; }
  }

  async function confirm(byVoice = false) {
    setBusy(true); setError(null);
    try {
      const r = resultRef.current;
      const { trip, revised, newTrip, planning } = await api('/agent/confirm', { method: 'POST', body: { conversationId: convIdRef.current }, headers: { 'Idempotency-Key': confirmKeyRef.current } });
      setSaved(trip); savedRef.current = true;
      if (revised) {
        const p = previewOf(r);
        onRouteChanged({ trip, stops: p.stops, route: trip.route ?? r.route, arriveBy: p.arriveBy, newTrip, planning });
        if (planning) { onSaved(trip); if (byVoice === true) say('Plan updated and saved. Do you want to start navigation?', { expect: 'start_navigation' }); }
        else if (byVoice === true) say('Route updated.');
      } else {
        onSaved(trip);
        if (byVoice === true) say('Saved. Do you want to start navigation?', { expect: 'start_navigation' });
      }
    } catch (e) { setError(e.message); if (byVoice === true) say('Sorry, I could not save it.'); }
    finally { setBusy(false); }
  }

  // Back to the plan that is still waiting (after a follow-up question or a misheard reply).
  function showPlan() {
    const p = lastPlanRef.current;
    if (!p) return;
    setResult(p); resultRef.current = p;
  }

  function reset() {
    awaiting.current = null; setLastPlan(null); lastPlanRef.current = null; savedRef.current = false;
    setConvId(null); convIdRef.current = null; resultRef.current = null; setResult(null); setSaved(null); setText(''); setError(null); onPreview(null);
    onActive(false);
  }
  // "New trip" clears everything (AI plan, manual planner, navigation) when the page provides it.
  const newTrip = () => { voice.stopSpeaking(); if (onNewTrip) onNewTrip(); else reset(); };

  return (
    <section className="agent">
      <h3>Plan with AI</h3>
      {driving && <p className="driving-banner">🚗 Driving mode: use voice (tap 🎤 once, or a steering-wheel / hands-free button). Typing and details are hidden. Pull over to read or type.</p>}
      {!location && <p className="hint">Tip: share your location so the planner can route from where you are.</p>}
      <form onSubmit={(e) => { e.preventDefault(); if (text.trim().length >= 2) send(); }}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={driving ? 1 : 3} maxLength={1000} disabled={driving}
                  placeholder={driving ? 'Pull over to type — voice is available' : result?.status === 'clarify' ? 'Type your answer…' : result?.status === 'proposed' ? 'Change something, e.g. "add a pharmacy after the gas station"' : 'Where do you want to go?'} />
        <div className="row">
          <button className="primary" disabled={busy || text.trim().length < 2}>{busy ? 'Planning…' : result ? 'Send' : 'Plan trip'}</button>
          {voice.supported && (
            <button type="button" className={`mic ${voice.active ? 'on' : ''}`}
                    onClick={() => (voice.active ? voice.stop() : voice.start(onHeard))}
                    aria-label={voice.active ? 'Stop listening' : 'Speak'}
                    title="Tap and speak: the mic closes by itself when you finish, and reopens when I ask you something">
              {voice.active ? '■' : '🎤'}
            </button>
          )}
          {(result || canReset) && <button type="button" onClick={newTrip}>New trip</button>}
        </div>
      </form>
      {(voice.active || voice.transcribing) && (
        <p className="listening">
          {voice.active && <span className="dot" />} {voice.hearing ? 'Hearing you…' : voice.transcribing ? 'Understanding…' : voice.speaking ? 'Listening (you can interrupt me)…' : 'Listening…'}
          {voice.interim && <em> “{voice.interim}”</em>}
        </p>
      )}
      {voice.speaking && <p className="hint">Speaking… <button type="button" className="link" onClick={() => { awaiting.current = null; voice.stopSpeaking(); voice.stop(); }}>Stop</button>{voice.continuous && voice.active ? ' or just start talking' : ' (or tap the mic to interrupt)'}</p>}
      {voice.error && <p className="error">{voice.error}</p>}
      {voiceNote?.alternatives?.length > 0 && (
        <div className="did-you-mean"><span className="hint">Did you say:</span>
          {voiceNote.alternatives.map((a) => <button key={a} type="button" onClick={() => { setVoiceNote(null); setText(a); send({ message: a }); }}>{a}</button>)}
        </div>
      )}
      {voice.engine === 'none' && <p className="hint">Voice input needs a microphone and Chrome or Edge. You can always type.</p>}
      {voice.supported && !result && !voice.active && (
        <p className="hint">🎤 Tap and speak; the mic closes when you finish and reopens when I ask you something{voice.continuous ? ` (speech recognition: ${voice.engineModel})` : ' (basic browser speech recognition)'}. Voice is for hands-free use: don't handle your phone while driving.</p>
      )}
      {!result && !driving && (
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
              {result.options.map((o, i) => (
                <li key={o.placeId}>
                  <button type="button" disabled={busy} className={driving ? 'big' : ''} onClick={() => send({ message: '', selectedPlaceId: o.placeId })}>
                    <strong>{i + 1}. {o.name}</strong>{!driving && <span>{o.address}</span>}{!driving && <SourceBadge source={o.dataSource} />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {result?.status === 'answer' && (
        <div className="bubble">
          <p>{result.answer}</p>
          <Sources citations={result.citations} abstained={result.retrieval?.abstained} />
        </div>
      )}

      {lastPlan && !savedRef.current && (result?.status === 'clarify' || result?.status === 'answer') && (
        <div className="pending-plan hint">
          Your plan is unchanged: {[lastPlan.plan.origin.label, ...lastPlan.plan.waypoints.map((w) => w.label), lastPlan.plan.destination.label].join(' → ')}.
          {' '}<button type="button" className="link" onClick={showPlan}>Show plan</button>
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
          <ScenicNote scenic={result.scenic} />
          {!driving && <CostBox key={result.route.polyline} cost={result.cost} distanceM={result.route.distanceM} budgetCad={result.cost?.budgetCad ?? null} near={location} alternatives={result.alternatives} />}
          {result.feasibility.feasible === true && <p className="ok">✓ {result.feasibility.reason}</p>}
          {result.feasibility.feasible === false && (
            <div className="conflict">
              <p className="error">✗ {result.feasibility.reason}</p>
              <p className="hint">Options:</p>
              <ul>{result.alternatives.map((a, i) => <li key={i}>{a.label}</li>)}</ul>
            </div>
          )}
          {!driving && (result.explanation?.length > 0 || result.constraints?.length > 0) && (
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
          {!driving && result.localNotes?.length > 0 && (
            <details className="why">
              <summary>Local notes ({result.localNotes.length})</summary>
              <Sources citations={result.localNotes} showText />
            </details>
          )}
          <p className="hint">Route data: <SourceBadge source={result.route.source} />{!result.route.trafficAware && ' · no live traffic'}</p>
          {result.revisesPlan && !saved && <p className="hint">This changes your current plan. Confirm to replace it ({result.revisesTripId ? 'saved as a new version of the trip' : 'and save it to history'}).</p>}
          {result.revisesActiveRoute && !saved && <p className="hint">This changes the trip you are driving. Confirm to switch to the new route from where you are now ({result.revisesTripId ? 'saved as a new version of the trip' : 'and save it to history'}).</p>}
          {saved ? <p className="ok">{result.revisesPlan ? (result.revisesTripId ? `Plan updated — saved as version ${saved.version} of this trip.` : 'Plan updated — saved to history.') : result.revisesTripId ? `Route updated — saved as version ${saved.version} of this trip.` : result.revisesActiveRoute ? 'Route updated — you are now following the new route. Saved to history.' : 'Saved to history.'}</p> : (
            <div className="row">
              <button className={`primary ${driving ? 'big' : ''}`} disabled={busy} onClick={confirm}>{result.revisesTripId || result.revisesActiveRoute || result.revisesPlan ? 'Confirm change' : 'Confirm & save'}</button>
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
          {!driving && result.trace?.length > 0 && (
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

/** Citations for retrieved local notes (capability H): note id, title, source and last-reviewed date. */
function Sources({ citations = [], abstained, showText = false }) {
  if (!citations.length) return abstained ? <p className="hint">No reliable local information was found (missing or out of date).</p> : null;
  return (
    <div className="sources">
      {!showText && <div className="hint">Sources</div>}
      <ul>
        {citations.map((c) => (
          <li key={c.noteId}>
            <strong>[{c.noteId}]</strong> {c.title}
            {showText && <div className="note-text">{c.text}</div>}
            <div className="hint">{c.source} · last reviewed {c.updatedAt} · not verified on site</div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The map preview / navigation stops of a proposed plan. */
function previewOf(r) {
  const p = r.plan;
  return {
    stops: [{ ...p.origin, kind: 'origin' }, ...p.waypoints.map((w) => ({ ...w, kind: 'waypoint' })), { ...p.destination, kind: 'destination' }],
    polyline: r.route.polyline,
    route: r.route,
    arriveBy: p.arriveBy,
    revises: Boolean(r.revisesPlan), // a proposed change to the plan on screen
  };
}
