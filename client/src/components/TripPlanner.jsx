import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { PlaceSearch, SourceBadge } from './PlaceSearch.jsx';
import { MapView } from './MapView.jsx';
import { AgentPanel } from './AgentPanel.jsx';
import { NavigationPanel } from './NavigationPanel.jsx';
import { EtaRange } from './EtaRange.jsx';
import { SignCheck } from './SignCheck.jsx';
import { CostBox } from './CostBox.jsx';
import { fmtDistance, fmtDuration, fmtTime } from '../lib/polyline.js';

// Manual (non-AI) trip planner. This is also the fallback UI when the AI is unavailable.
export function TripPlanner({ geo, simulated }) {
  const [origin, setOrigin] = useState(null);
  const [destination, setDestination] = useState(null);
  const [waypoints, setWaypoints] = useState([]);
  const [arriveBy, setArriveBy] = useState('');
  const [plan, setPlan] = useState(null);
  const [saved, setSaved] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // One idempotency key per draft: double-clicking "Save" cannot create two trips.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  const [aiPreview, setAiPreview] = useState(null); // AI-proposed route shown on the map (not saved)
  const [navigating, setNavigating] = useState(null); // { stops, route, arriveBy, tripId?, version?, revision, session } while navigating
  const [aiSaved, setAiSaved] = useState(null);       // the trip saved from the AI plan (so changes while driving revise it)
  const [navView, setNavView] = useState(null);       // { polyline, me } from the navigation panel

  // Use current location as origin when permission is granted.
  useEffect(() => {
    if (geo.position && !origin) setOrigin({ label: 'Current location', ...geo.position, source: 'user' });
  }, [geo.position]);

  // Any edit invalidates the computed plan and starts a new draft.
  useEffect(() => { setPlan(null); setSaved(null); setIdemKey(crypto.randomUUID()); }, [origin, destination, waypoints, arriveBy]);

  const stops = useMemo(() => [
    origin && { ...origin, kind: 'origin' },
    ...waypoints.map((w) => ({ ...w, kind: 'waypoint' })),
    destination && { ...destination, kind: 'destination' },
  ].filter(Boolean), [origin, destination, waypoints]);

  const strip = ({ source, kind, ...p }) => p; // server decides provenance

  // The route that "Start navigation" will follow: the manual plan, or else the AI-proposed one.
  const activeRoute = plan ? { stops, route: plan.route, arriveBy: arriveBy ? todayAt(arriveBy) : null } : aiPreview?.route ? { stops: aiPreview.stops, route: aiPreview.route, arriveBy: aiPreview.arriveBy ?? null } : null;
  const body = () => ({
    origin: strip(origin), destination: strip(destination), waypoints: waypoints.map(strip),
    ...(arriveBy ? { arriveBy: todayAt(arriveBy) } : {}),
    utcOffsetMin: -new Date().getTimezoneOffset(),
  });

  async function computeRoute() {
    setBusy(true); setError(null);
    try { setPlan(await api('/routes', { method: 'POST', body: body() })); }
    catch (e) { setError(`Could not calculate the route: ${e.message}. Your stops are kept — try again.`); }
    finally { setBusy(false); }
  }

  async function saveTrip() {
    setBusy(true); setError(null);
    try {
      const { trip } = await api('/trips', { method: 'POST', body: body(), headers: { 'Idempotency-Key': idemKey } });
      setSaved(trip);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  // Voice "yes, start navigation": the same action as the Start navigation button, for the AI-proposed route.
  function startAiNavigation() {
    if (navigating || !aiPreview?.route) return false;
    setNavigating({ stops: aiPreview.stops, route: aiPreview.route, arriveBy: aiPreview.arriveBy ?? null, tripId: aiSaved?.id, version: aiSaved?.version, revision: 0, session: crypto.randomUUID() });
    return true;
  }

  // A change confirmed while driving was saved as a new revision of the active trip: follow the new route.
  function onRouteChanged({ trip, stops, route, arriveBy }) {
    setNavigating((n) => (n ? { ...n, stops, route, arriveBy: arriveBy ?? n.arriveBy, tripId: trip.id, version: trip.version, revision: (n.revision ?? 0) + 1 } : n));
    setAiPreview(null);
  }
  // While navigating, a request to the AI changes the route being driven: a saved trip by id (the server loads it),
  // or, if it was never saved, its remaining stops (the server re-verifies each place).
  const activeTrip = !navigating ? null
    : navigating.tripId ? { tripId: navigating.tripId, ...(navView?.remainingIds ? { remainingPlaceIds: navView.remainingIds } : {}) }
      : { route: unsavedRoute(navigating, navView) };

  // "Edit manually": copy the AI plan into the manual form (the user stays in control).
  function loadPlan(p) {
    const toRef = (x) => ({ ...(x.placeId && x.placeId !== 'current_location' ? { placeId: x.placeId } : {}), label: x.label, address: x.address, lat: x.lat, lng: x.lng, source: x.source, ...(x.category ? { category: x.category, dwellMin: x.dwellMin } : {}) });
    setOrigin(toRef(p.origin));
    setDestination(toRef(p.destination));
    setWaypoints(p.waypoints.map(toRef));
    if (p.arriveBy) { const d = new Date(p.arriveBy); setArriveBy(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`); }
    setAiPreview(null);
  }

  const move = (i, d) => setWaypoints((w) => { const c = [...w]; [c[i], c[i + d]] = [c[i + d], c[i]]; return c; });

  return (
    <div className="planner">
      <aside className="panel">
        {navigating ? (
          <NavigationPanel key={navigating.session} active={navigating} onView={setNavView} onExit={() => { setNavigating(null); setNavView(null); }} />
        ) : activeRoute && (
          <button className="primary start-nav" onClick={() => setNavigating({ ...activeRoute, tripId: plan ? saved?.id : aiSaved?.id, version: plan ? saved?.version : aiSaved?.version, revision: 0, session: crypto.randomUUID() })}>▶ Start navigation</button>
        )}
        <AgentPanel location={navView?.me ?? geo.position} onPreview={(p) => { setAiPreview(p); if (!p) setAiSaved(null); }} onUseManually={loadPlan} onStartNavigation={startAiNavigation}
                    onSaved={setAiSaved} activeTrip={activeTrip} onRouteChanged={onRouteChanged} driving={Boolean(navigating && navView)} />
        <SignCheck location={geo.position} />
        <h2 className="divider"><span>or plan manually</span></h2>
        <section>
          <h3>Start</h3>
          {origin ? (
            <div className="chosen"><span>{origin.label}</span><SourceBadge source={origin.source} />
              <button className="link" onClick={() => setOrigin(null)}>Change</button></div>
          ) : (
            <>
              <LocationNotice geo={geo} />
              <PlaceSearch label="Starting address" onSelect={setOrigin} />
            </>
          )}
        </section>

        <section>
          <h3>Stops <small>(optional, in order)</small></h3>
          <ol className="stops">
            {waypoints.map((w, i) => (
              <li key={`${w.placeId}-${i}`}>
                <span>{w.label}</span> <SourceBadge source={w.source} />
                <label className="dwell">stay <input type="number" min="0" max="240" value={w.dwellMin ?? 0}
                  onChange={(e) => setWaypoints((ws) => ws.map((x, j) => (j === i ? { ...x, dwellMin: Number(e.target.value) } : x)))} /> min</label>
                <span className="actions">
                  <button disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</button>
                  <button disabled={i === waypoints.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</button>
                  <button onClick={() => setWaypoints((ws) => ws.filter((_, j) => j !== i))} aria-label="Remove">✕</button>
                </span>
              </li>
            ))}
          </ol>
          {waypoints.length < 8 && (
            <PlaceSearch label="Add a stop" allowCategory near={origin ?? geo.position}
                         onSelect={(p) => setWaypoints((w) => [...w, p])} placeholder="Add a stop (name or address)" />
          )}
        </section>

        <section>
          <h3>Destination</h3>
          {destination ? (
            <div className="chosen"><span>{destination.label}</span><SourceBadge source={destination.source} />
              <button className="link" onClick={() => setDestination(null)}>Change</button></div>
          ) : (
            <>
              <PlaceSearch label="Destination" near={origin ?? geo.position} onSelect={setDestination} placeholder="e.g. Avalon Mall" />
              <SavedPlaceChips onPick={setDestination} />
            </>
          )}
        </section>

        <section>
          <h3>Arrive by <small>(optional)</small></h3>
          <input type="time" value={arriveBy} onChange={(e) => setArriveBy(e.target.value)} />
        </section>

        <button className="primary" disabled={!origin || !destination || busy} onClick={computeRoute}>
          {busy && !plan ? 'Calculating…' : 'Calculate route'}
        </button>
        {error && <p className="error" role="alert">{error}</p>}

        {plan && (
          <section className="summary">
            <div className="big">{fmtDuration(plan.route.durationS)} · {fmtDistance(plan.route.distanceM)}</div>
            <div>ETA {fmtTime(plan.feasibility.eta)}
              {plan.feasibility.dwellS > 0 && <> (incl. {Math.round(plan.feasibility.dwellS / 60)} min at stops)</>}</div>
            <EtaRange range={plan.etaRange} />
            <CostBox key={plan.route.polyline} cost={plan.cost} distanceM={plan.route.distanceM} near={origin} />
            {plan.feasibility.feasible === true && <p className="ok">✓ {plan.feasibility.reason}</p>}
            {plan.feasibility.feasible === false && <p className="error">✗ {plan.feasibility.reason}</p>}
            <p className="hint">
              {plan.appliedPreferences?.length > 0 && (
                <span className="applied-prefs">Your saved preferences: {plan.appliedPreferences.map((p) => `${p.label} (${p.applied ? 'applied' : `not applied: ${p.note}`})`).join(', ')}<br /></span>
              )}
              Route source: <SourceBadge source={plan.route.source} />
              {!plan.route.trafficAware && ' · no live traffic'}
            </p>
            {saved
              ? <p className="ok">Saved to history.</p>
              : <button className="primary" disabled={busy} onClick={saveTrip}>Confirm &amp; save trip</button>}
          </section>
        )}
        {simulated && <p className="sim-banner">Maps provider is in SIMULATED mode — places and times are demo data.</p>}
      </aside>
      <MapView stops={navigating ? navigating.stops : aiPreview && !plan ? aiPreview.stops : stops} polyline={navView?.polyline ?? (plan ? plan.route.polyline : aiPreview?.polyline)} me={navView?.me ?? geo.position} follow={Boolean(navView)} hazards={navView?.hazards ?? []} />
    </div>
  );
}

function LocationNotice({ geo }) {
  if (geo.status === 'requesting') return <p className="hint">Getting your location…</p>;
  if (geo.status === 'denied') return <p className="hint">Location access is off. Enter a starting address instead (you can enable it in browser settings).</p>;
  if (geo.status === 'unavailable') return <p className="hint">This device can't share location. Enter a starting address.</p>;
  if (geo.status === 'error') return <p className="hint">{geo.error}. <button className="link" onClick={geo.request}>Retry</button> or enter an address.</p>;
  return <p><button onClick={geo.request}>Use my current location</button> <span className="hint">or enter an address:</span></p>;
}

// "16:30" -> ISO timestamp today (or tomorrow if already past) in the user's local timezone
function todayAt(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(); d.setHours(h, m, 0, 0);
  if (d < new Date()) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

/** Usual destinations as one-tap buttons (saved by the user in Preferences). */
function SavedPlaceChips({ onPick }) {
  const [places, setPlaces] = useState([]);
  useEffect(() => {
    const load = () => api('/saved-places').then((d) => setPlaces(d.places)).catch(() => setPlaces([]));
    load();
    window.addEventListener('saved-places-changed', load);
    return () => window.removeEventListener('saved-places-changed', load);
  }, []);
  if (!places.length) return null;
  return (
    <div className="chips" aria-label="Saved places">
      <span className="hint">Saved:</span>
      {places.map((s) => (
        <button key={s.id} type="button" className="chip" title={s.place.name}
                onClick={() => onPick({ placeId: s.place.placeId, label: s.place.name, address: s.place.address, lat: s.place.lat, lng: s.place.lng, source: s.place.source })}>
          {s.label}
        </button>
      ))}
    </div>
  );
}

/** The remaining part of an unsaved route being driven, for a mid-trip change (no position history, just the stops). */
function unsavedRoute(nav, view) {
  const stop = (x) => ({ ...(x.placeId ? { placeId: x.placeId } : {}), name: String(x.label ?? x.name ?? 'Stop').slice(0, 200), lat: x.lat, lng: x.lng,
    ...(x.dwellMin != null ? { dwellMin: Math.round(Number(x.dwellMin)) || 0 } : {}), ...(x.category ? { category: x.category } : {}) });
  const wps = nav.stops.filter((x) => x.kind === 'waypoint' && Number.isFinite(x.lat));
  const left = view?.remainingIds ? wps.filter((w) => !w.placeId || view.remainingIds.includes(w.placeId)) : wps;
  return { destination: stop(nav.stops.find((x) => x.kind === 'destination')), waypoints: left.slice(0, 8).map(stop), arriveBy: nav.arriveBy ?? null };
}
