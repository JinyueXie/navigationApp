import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { decodePolyline, fmtDistance, fmtDuration, fmtTime } from '../lib/polyline.js';
import { EtaRange } from './EtaRange.jsx';

const TICK_MS = 1000;        // simulated drive: one position per second
const SIM_STEP_M = 120;      // distance travelled per simulated tick
const GPS_MIN_INTERVAL = 3000;
const VISITED_WITHIN_M = 80;

const toRad = (d) => (d * Math.PI) / 180;
function dist(a, b) {
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function resample(line, step) {
  const out = [line[0]];
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const n = Math.max(1, Math.round(dist(a, b) / step));
    for (let k = 1; k <= n; k++) out.push({ lat: a.lat + ((b.lat - a.lat) * k) / n, lng: a.lng + ((b.lng - a.lng) * k) / n });
  }
  return out;
}
const strip = (w) => ({ ...(w.placeId && w.placeId !== 'current_location' ? { placeId: w.placeId } : {}), label: w.label, lat: w.lat, lng: w.lng, ...(w.category ? { category: w.category } : {}), dwellMin: w.dwellMin ?? 0 });

/**
 * Live navigation: real GPS or a simulated drive. The server decides off-route, ETA range and whether a
 * disruption lies ahead; the user confirms any disruption reroute. Positions are not stored.
 */
export function NavigationPanel({ active, onView, onExit, onFinish = onExit }) {
  const [mode, setMode] = useState(null);           // 'sim' | 'gps' | null
  const [status, setStatus] = useState(null);
  const [route, setRoute] = useState(active.route);
  const [remaining, setRemaining] = useState(active.stops.filter((s) => s.kind === 'waypoint'));
  const [alert, setAlert] = useState(null);         // disruption evaluation awaiting the user's decision
  const [slow, setSlow] = useState(false);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  const [arrived, setArrived] = useState(null);     // arrival time: the trip is finished
  const [myEvents, setMyEvents] = useState([]);     // the user's own simulated / reported events (removable)
  const s = useRef({ streak: 0, idx: 0, path: [], detour: 0, lastGps: 0, busy: false, rerouting: false, startedAt: 0, slow: false,
    route: active.route, remaining: active.stops.filter((x) => x.kind === 'waypoint'), seenEvents: new Set(), lastPos: null });
  const destination = active.stops.find((x) => x.kind === 'destination');
  const offset = -new Date().getTimezoneOffset();

  const log = (msg) => setEvents((e) => [{ t: new Date().toLocaleTimeString(), msg }, ...e].slice(0, 10));
  const setLiveRoute = (r) => {
    s.current.route = r; setRoute(r);
    s.current.path = resample(decodePolyline(r.polyline).map(([lat, lng]) => ({ lat, lng })), SIM_STEP_M);
    s.current.idx = 0; s.current.startedAt = Date.now(); s.current.streak = 0;
  };

  useEffect(() => { setLiveRoute(active.route); return () => stop(); }, []);
  // Simulated and reported events last up to 1 hour: list them so the user can remove any of them.
  useEffect(() => { api('/disruptions').then((d) => setMyEvents(d.events ?? [])).catch(() => {}); }, []);

  // The trip was changed while driving (e.g. "add a pharmacy after the gas station", confirmed by the user):
  // follow the new route from here without restarting navigation.
  const firstRevision = useRef(active.revision ?? 0);
  useEffect(() => {
    if ((active.revision ?? 0) === firstRevision.current) return;
    firstRevision.current = active.revision;
    const wps = active.stops.filter((x) => x.kind === 'waypoint');
    s.current.remaining = wps; setRemaining(wps); setAlert(null);
    setLiveRoute(active.route);
    log(`Route updated${active.version ? ` (trip version ${active.version})` : ''}: ${wps.map((w) => w.label).concat(active.stops.find((x) => x.kind === 'destination')?.label ?? []).join(' → ')}`);
    onView({ remainingIds: wps.map((w) => w.placeId).filter(Boolean), polyline: active.route.polyline, me: s.current.lastPos ?? active.stops[0], hazards: s.current.hazards ?? [] });
  }, [active.revision]);

  async function update(position, accuracyM) {
    if (s.current.busy || s.current.rerouting) return;
    s.current.busy = true;
    s.current.lastPos = position;
    try {
      const cur = s.current.remaining;
      const still = cur.filter((w) => dist(position, w) > VISITED_WITHIN_M);
      if (still.length !== cur.length) { cur.filter((w) => !still.includes(w)).forEach((w) => log(`Reached ${w.label}`)); s.current.remaining = still; setRemaining(still); }
      const r = s.current.route;
      const dwellS = still.reduce((t, w) => t + (w.dwellMin ?? 0) * 60, 0);
      // Elapsed time: real clock for GPS; for the simulated drive, "planned" time scaled by the slow-traffic toggle.
      const plannedSoFar = r.durationS * (s.current.idx / Math.max(1, s.current.path.length - 1));
      const elapsedS = mode === 'gps' || s.current.mode === 'gps' ? Math.round((Date.now() - s.current.startedAt) / 1000) : Math.round(plannedSoFar * (s.current.slow ? 1.3 : 1));
      const u = await api('/navigation/update', { method: 'POST', body: {
        position, accuracyM, polyline: r.polyline, routeDurationS: r.durationS, staticDurationS: r.staticDurationS, trafficAware: Boolean(r.trafficAware),
        remainingDwellS: dwellS, offRouteStreak: s.current.streak, elapsedS, utcOffsetMin: offset, ...(active.arriveBy ? { arriveBy: active.arriveBy } : {}),
      } });
      s.current.streak = u.offRouteStreak;
      setStatus(u);
      onView({ remainingIds: s.current.remaining.map((w) => w.placeId).filter(Boolean), polyline: r.polyline, me: { ...position, accuracyM }, hazards: s.current.hazards ?? [] });
      if (u.offRoute && u.offRouteStreak === 1) log(`Off route by ${u.distanceToRouteM} m — checking…`);
      if (u.reroute) await reroute(position, still, 'Recalculating route from your current position…');
      const fresh = (u.disruptionsAhead ?? []).find((e) => !s.current.seenEvents.has(e.id));
      if (fresh) { s.current.seenEvents.add(fresh.id); await evaluate(fresh, position, still, u); }
      if (u.arrived && !still.length) { log(`Arrived at ${destination.label}`); stop(); setAlert(null); setArrived(new Date()); }
    } catch (e) { setError(e.message); }
    finally { s.current.busy = false; }
  }

  async function evaluate(event, position, still, u) {
    log(event.area
      ? `${event.title} for this area (${event.provider ?? 'provider'}, verified)`
      : `${event.title} ahead (${event.source === 'simulated' ? 'simulated' : event.source}) — evaluating alternatives…`);
    // Hold the simulated car only when there is a route decision to make (not for area-wide weather advisories).
    const pause = s.current.mode === 'sim' && !event.area;
    if (pause) s.current.rerouting = true; // hold the simulated car while the user decides
    try {
      const ev = await api(`/disruptions/${event.id}/evaluate`, { method: 'POST', body: {
        position, destination: strip(destination), waypoints: still.map(strip), polyline: s.current.route.polyline,
        routeDurationS: s.current.route.durationS, remainingDriveS: u.remainingDriveS, remainingDwellS: u.remainingDwellS, utcOffsetMin: offset,
      } });
      setAlert({ ...ev, position, still });
      if (!event.area) s.current.hazards = [...(s.current.hazards ?? []), ev.event];
      onView({ remainingIds: s.current.remaining.map((w) => w.placeId).filter(Boolean), polyline: s.current.route.polyline, me: position, hazards: s.current.hazards });
    } catch (e) { log(`Could not evaluate: ${e.message}`); if (pause) s.current.rerouting = false; }
  }

  function decide(accept) {
    const a = alert; setAlert(null);
    if (accept && a.alternative) {
      setLiveRoute(a.alternative.route);
      onView({ remainingIds: s.current.remaining.map((w) => w.placeId).filter(Boolean), polyline: a.alternative.route.polyline, me: a.position, hazards: s.current.hazards ?? [] });
      log(`Rerouted around ${a.event.title.toLowerCase()}: ${fmtDuration(a.alternative.durationS)} to go`);
    } else log(`Kept the current route${a.current.blocked ? ' — warning: it is reported as blocked' : ''}`);
    s.current.rerouting = false;
  }

  async function reroute(position, still, msg) {
    s.current.rerouting = true;
    log(msg);
    try {
      // The server routes around every active closure, so a recalculation never leads back through one.
      const r = await api('/navigation/reroute', { method: 'POST', body: { position: { lat: position.lat, lng: position.lng }, destination: strip(destination), waypoints: still.map(strip), utcOffsetMin: offset } });
      setLiveRoute(r.route);
      s.current.detour = 0;
      onView({ remainingIds: s.current.remaining.map((w) => w.placeId).filter(Boolean), polyline: r.route.polyline, me: position, hazards: s.current.hazards ?? [] });
      log(`New route: ${fmtDuration(r.route.durationS)}, ${fmtDistance(r.route.distanceM)} (${r.route.source === 'simulated' ? 'simulated data' : 'provider'})${r.avoidedClosures ? ` · goes around ${r.avoidedClosures} closure${r.avoidedClosures > 1 ? 's' : ''}` : ''}`);
      if (r.blocked) log('Warning: no route found that avoids every closure. Take care, or remove a simulated closure.');
    } catch (e) {
      log(`Could not recalculate: ${e.message}. Keeping the previous route.`);
    } finally { s.current.rerouting = false; }
  }

  async function simulate(type) {
    const pos = s.current.lastPos ?? s.current.path[0];
    try {
      const { event } = await api('/disruptions/simulate', { method: 'POST', body: { type, position: pos, polyline: s.current.route.polyline, aheadM: 700 } });
      setMyEvents((list) => [...list, event]);
      log(`Simulated ${type.replace('_', ' ')} placed ~700 m ahead`);
    } catch (e) { setError(e.message); }
  }

  // Remove a simulated / reported event: from the server, the map and any open alert about it.
  async function removeEvent(ev) {
    try {
      await api(`/disruptions/${ev.id}`, { method: 'DELETE' });
    } catch (e) { if (e.status !== 404) { setError(e.message); return; } } // already gone (expired) is fine
    setMyEvents((list) => list.filter((x) => x.id !== ev.id));
    s.current.hazards = (s.current.hazards ?? []).filter((h) => h.id !== ev.id);
    if (alert?.event?.id === ev.id) { setAlert(null); s.current.rerouting = false; }
    onView({ remainingIds: s.current.remaining.map((w) => w.placeId).filter(Boolean), polyline: s.current.route.polyline, me: s.current.lastPos ?? active.stops[0], hazards: s.current.hazards });
    log(`Removed ${ev.title.toLowerCase()} (${ev.source === 'user' ? 'reported by you' : 'simulated'})`);
  }

  function startSim() {
    stop(); setMode('sim'); s.current.mode = 'sim'; s.current.startedAt = Date.now(); log('Simulated drive started');
    s.current.timer = setInterval(() => {
      const st = s.current;
      if (st.rerouting) return;
      st.idx = Math.min(st.idx + 1, st.path.length - 1);
      let p = st.path[st.idx];
      if (st.detour > 0) { p = { lat: p.lat + 0.004, lng: p.lng }; st.detour--; }
      update(p, 10);
    }, TICK_MS);
  }

  function startGps() {
    stop();
    if (!('geolocation' in navigator)) { setError('This device cannot share location.'); return; }
    setMode('gps'); s.current.mode = 'gps'; s.current.startedAt = Date.now(); log('Following your GPS position');
    s.current.watch = navigator.geolocation.watchPosition(
      (pos) => {
        if (Date.now() - s.current.lastGps < GPS_MIN_INTERVAL) return;
        s.current.lastGps = Date.now();
        update({ lat: pos.coords.latitude, lng: pos.coords.longitude }, Math.round(pos.coords.accuracy));
      },
      (e) => { setError(e.code === e.PERMISSION_DENIED ? 'Location permission denied. Use the simulated drive or enable location.' : e.message); stop(); },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 },
    );
  }

  function stop() {
    clearInterval(s.current.timer);
    if (s.current.watch != null) navigator.geolocation.clearWatch(s.current.watch);
    s.current.timer = null; s.current.watch = null; s.current.mode = null;
    setMode(null);
  }

  return (
    <section className="nav-panel">
      <div className="row between">
        <h3>Navigation</h3>
        <button className="link" onClick={() => { stop(); onExit(); }}>Close</button>
      </div>

      {alert && (
        <div className="disruption" role="alert">
          <strong>⚠ {alert.event.title}{alert.advisory ? '' : ' ahead'}</strong>
          {alert.event.note && <div className="hint">{alert.event.note}</div>}
          <div>{alert.recommendation}</div>
          {alert.alternative && <div className="hint">Bypass: {fmtDuration(alert.alternative.durationS)} to go{alert.alternative.etaRange ? `, arriving ${fmtTime(alert.alternative.etaRange.earliest)}–${fmtTime(alert.alternative.etaRange.latest)}` : ''}</div>}
          <div className="hint">Source: <span className={`badge badge-${alert.evidence.source === 'provider' ? 'provider' : alert.evidence.source === 'user' ? 'user' : 'simulated'}`}>{alert.evidence.sourceLabel}</span>
            {' · '}{alert.evidence.source === 'provider' ? 'issued' : 'reported'} {new Date(alert.evidence.reportedAt).toLocaleString()}
            {alert.evidence.expiresAt && <> · until {new Date(alert.evidence.expiresAt).toLocaleString()}</>}
            {alert.evidence.providerUrl && <> · <a href={alert.evidence.providerUrl} target="_blank" rel="noreferrer">{new URL(alert.evidence.providerUrl).host}</a></>}</div>
          <div className="row">
            {alert.alternative && <button className="primary" onClick={() => decide(true)}>Reroute</button>}
            {(alert.evidence.source === 'simulated' || alert.evidence.source === 'user') && <button onClick={() => removeEvent(alert.event)}>Remove this {alert.evidence.source === 'user' ? 'report' : 'simulated event'}</button>}
            {alert.advisory ? <button onClick={() => { setAlert(null); log('Weather advisory noted'); }}>OK</button> : <button onClick={() => decide(false)}>Keep current route</button>}
          </div>
        </div>
      )}

      {arrived ? (
        <div className="nav-status arrived">
          <div className="big">✓ You have arrived</div>
          <div>{destination.label} · {fmtTime(arrived.toISOString())}</div>
          <p className="hint">Navigation has ended.</p>
          <button className="primary" onClick={onFinish}>Done — plan a new trip</button>
        </div>
      ) : status ? (
        <div className={`nav-status ${status.offRoute ? 'off' : ''}`}>
          <div className="big">ETA {fmtTime(status.eta)}</div>
          <div>{fmtDuration(status.remainingDriveS)} · {fmtDistance(status.remainingM)} left · {status.progressPct}%</div>
          {status.remainingDwellS > 0 && <div className="hint">incl. {Math.round(status.remainingDwellS / 60)} min at {remaining.length} remaining stop(s)</div>}
          <div className="hint">{status.offRoute ? `⚠ ${status.distanceToRouteM} m off route (limit ${status.thresholdM} m)` : `On route (${status.distanceToRouteM} m)`}</div>
          <EtaRange range={status.etaRange} />
          <WeatherLine weather={status.weather} />
          <RoadLine road={status.roadEvents} />
        </div>
      ) : <p className="hint">Next: {remaining[0]?.label ?? destination.label}. Start a drive to see live progress.</p>}

      {!arrived && <div className="row wrap">
        {mode ? <button onClick={stop}>Stop</button> : <>
          <button className="primary" onClick={startSim}>Simulate drive</button>
          <button onClick={startGps}>Use my GPS</button>
        </>}
      </div>}
      {mode === 'sim' && (
        <div className="row wrap sim-controls">
          <button onClick={() => { s.current.detour = 4; log('Taking a wrong turn (simulated)'); }}>Go off route</button>
          <button onClick={() => simulate('road_closure')}>Road closure ahead</button>
          <button onClick={() => simulate('congestion')}>Congestion ahead</button>
          <label><input type="checkbox" checked={slow} onChange={(e) => { setSlow(e.target.checked); s.current.slow = e.target.checked; log(e.target.checked ? 'Slow traffic (simulated): driving 30% slower than planned' : 'Traffic back to normal'); }} /> Slow traffic</label>
        </div>
      )}
      {myEvents.length > 0 && (
        <div className="my-events">
          <div className="hint">Your simulated / reported events (they expire after 1 hour):</div>
          <ul>
            {myEvents.map((e) => (
              <li key={e.id}>{e.title} <span className={`badge badge-${e.source === 'user' ? 'user' : 'simulated'}`}>{e.source === 'user' ? 'reported by you' : 'simulated'}</span>
                {' '}<button className="link" onClick={() => removeEvent(e)} aria-label={`Remove ${e.title}`}>Remove</button></li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <p className="hint safety">For safety, set up your trip before driving. Don't use the app while driving.</p>
      {events.length > 0 && <ul className="nav-log">{events.map((e, i) => <li key={i}><span>{e.t}</span> {e.msg}</li>)}</ul>}
    </section>
  );
}

/** Live weather near the car: real provider data (Open-Meteo, Environment Canada), labelled; or why it is missing. */
function WeatherLine({ weather: w }) {
  if (!w || w.status === 'off') return null;
  if (w.status === 'unavailable') return <p className="hint">Live weather unavailable right now (offline or provider down). Simulated and reported events still work.</p>;
  const c = w.conditions;
  return (
    <div className="weather hint">
      {c && <div>Weather: {Math.round(c.temperatureC)} °C, {c.description}{c.gustKmh != null ? `, gusts ${Math.round(c.gustKmh)} km/h` : ''}
        {w.hazards?.reasons?.length > 0 && <strong> · {w.hazards.reasons.join(', ')}</strong>} <span className="badge badge-provider">Open-Meteo · verified</span></div>}
      {w.alerts?.filter((a) => a.type !== 'statement').map((a) => (
        <div key={`${a.type}-${a.name}`}>⚠ {a.name} {a.type}{a.area ? ` — ${a.area}` : ''} <span className="badge badge-provider">Environment Canada · verified</span></div>
      ))}
      {w.alerts?.some((a) => a.type === 'statement') && <div>ℹ {w.alerts.filter((a) => a.type === 'statement').map((a) => `${a.name} statement`).join(', ')} <span className="badge badge-provider">Environment Canada</span></div>}
      {w.status === 'partial' && <div>Some weather data is unavailable: {w.errors.join('; ')}</div>}
    </div>
  );
}

/** Real road closures (511 NL, keyless Open511 or keyed API): live, cached, or not connected (then closures shown are simulated/reported). */
function RoadLine({ road: r }) {
  if (!r) return null;
  if (r.status === 'off') return <p className="hint road-feed">Real road closures: not connected. Closures shown are <span className="badge badge-simulated">simulated</span> or <span className="badge badge-user">reported by you</span>.</p>;
  if (r.status === 'unavailable') return <p className="hint road-feed">Real road closures: {r.provider} unavailable right now{r.reason ? ` (${r.reason})` : ''}.</p>;
  return <p className="hint road-feed">Real road closures: <span className="badge badge-provider">{r.provider} · verified</span> {r.status === 'cached' ? 'last known' : 'live'} · {r.count} active in the province{r.fetchedAt ? ` · checked ${new Date(r.fetchedAt).toLocaleTimeString()}` : ''}</p>;
}
