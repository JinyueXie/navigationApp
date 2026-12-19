import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { decodePolyline, fmtDistance, fmtDuration, fmtTime } from '../lib/polyline.js';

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
/** Resample a line into points roughly every `step` metres (for a smooth simulated drive). */
function resample(line, step) {
  const out = [line[0]];
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const n = Math.max(1, Math.round(dist(a, b) / step));
    for (let k = 1; k <= n; k++) out.push({ lat: a.lat + ((b.lat - a.lat) * k) / n, lng: a.lng + ((b.lng - a.lng) * k) / n });
  }
  return out;
}

/**
 * Live navigation: follows the position (real GPS or a simulated drive), asks the server whether the
 * user is off-route, refreshes the ETA, and recalculates the route from the current position when needed.
 * Positions are sent only to compute progress; the server does not store them.
 */
export function NavigationPanel({ active, onView, onExit }) {
  const [mode, setMode] = useState(null);           // 'sim' | 'gps' | null
  const [status, setStatus] = useState(null);       // last server update
  const [route, setRoute] = useState(active.route); // current route (changes after reroute)
  const [remaining, setRemaining] = useState(active.stops.filter((s) => s.kind === 'waypoint'));
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  // Live values live in a ref so timer/GPS callbacks always see the latest route and stops.
  const s = useRef({ streak: 0, idx: 0, path: [], detour: 0, lastGps: 0, busy: false, rerouting: false, route: active.route, remaining: active.stops.filter((x) => x.kind === 'waypoint') });
  const destination = active.stops.find((x) => x.kind === 'destination');

  const log = (msg) => setEvents((e) => [{ t: new Date().toLocaleTimeString(), msg }, ...e].slice(0, 8));

  useEffect(() => { s.current.path = resample(decodePolyline(route.polyline).map(([lat, lng]) => ({ lat, lng })), SIM_STEP_M); s.current.idx = 0; }, [route.polyline]);
  useEffect(() => () => stop(), []);

  async function update(position, accuracyM) {
    if (s.current.busy || s.current.rerouting) return;
    s.current.busy = true;
    try {
      // mark waypoints as visited when we pass close to them
      const cur = s.current.remaining;
      const still = cur.filter((w) => dist(position, w) > VISITED_WITHIN_M);
      if (still.length !== cur.length) { cur.filter((w) => !still.includes(w)).forEach((w) => log(`Reached ${w.label}`)); s.current.remaining = still; setRemaining(still); }
      const route = s.current.route;
      const dwellS = still.reduce((t, w) => t + (w.dwellMin ?? 0) * 60, 0);
      const u = await api('/navigation/update', { method: 'POST', body: { position, accuracyM, polyline: route.polyline, routeDurationS: route.durationS, remainingDwellS: dwellS, offRouteStreak: s.current.streak } });
      s.current.streak = u.offRouteStreak;
      setStatus({ ...u, position });
      onView({ polyline: route.polyline, me: { ...position, accuracyM } });
      if (u.offRoute && u.offRouteStreak === 1) log(`Off route by ${u.distanceToRouteM} m — checking…`);
      if (u.reroute) await reroute(position, still);
      if (u.arrived && !still.length) { log(`Arrived at ${destination.label}`); stop(); }
    } catch (e) { setError(e.message); }
    finally { s.current.busy = false; }
  }

  async function reroute(position, still) {
    s.current.rerouting = true;
    log('Recalculating route from your current position…');
    try {
      const strip = (w) => ({ ...(w.placeId && w.placeId !== 'current_location' ? { placeId: w.placeId } : {}), label: w.label, lat: w.lat, lng: w.lng, ...(w.category ? { category: w.category } : {}), dwellMin: w.dwellMin ?? 0 });
      const r = await api('/routes', { method: 'POST', body: { origin: { label: 'Current position', lat: position.lat, lng: position.lng }, destination: strip(destination), waypoints: still.map(strip) } });
      s.current.route = r.route; setRoute(r.route);
      onView({ polyline: r.route.polyline, me: { ...position, accuracyM: 10 } });
      s.current.streak = 0; s.current.detour = 0;
      log(`New route: ${fmtDuration(r.route.durationS)}, ${fmtDistance(r.route.distanceM)} (${r.route.source === 'simulated' ? 'simulated data' : 'provider'})`);
    } catch (e) {
      log(`Could not recalculate: ${e.message}. Keeping the previous route.`);
    } finally { s.current.rerouting = false; }
  }

  function startSim() {
    stop(); setMode('sim'); log('Simulated drive started');
    s.current.timer = setInterval(() => {
      const st = s.current;
      if (st.rerouting) return;
      st.idx = Math.min(st.idx + 1, st.path.length - 1);
      let p = st.path[st.idx];
      if (st.detour > 0) { p = { lat: p.lat + 0.004, lng: p.lng }; st.detour--; } // ~450 m north of the route
      update(p, 10);
    }, TICK_MS);
  }

  function startGps() {
    stop();
    if (!('geolocation' in navigator)) { setError('This device cannot share location.'); return; }
    setMode('gps'); log('Following your GPS position');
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
    s.current.timer = null; s.current.watch = null;
    setMode(null);
  }

  return (
    <section className="nav-panel">
      <div className="row between">
        <h3>Navigation</h3>
        <button className="link" onClick={() => { stop(); onExit(); }}>Close</button>
      </div>
      {status ? (
        <div className={`nav-status ${status.offRoute ? 'off' : ''}`}>
          <div className="big">ETA {fmtTime(status.eta)}</div>
          <div>{fmtDuration(status.remainingDriveS)} · {fmtDistance(status.remainingM)} left · {status.progressPct}%</div>
          {status.remainingDwellS > 0 && <div className="hint">incl. {Math.round(status.remainingDwellS / 60)} min at {remaining.length} remaining stop(s)</div>}
          <div className="hint">{status.offRoute ? `⚠ ${status.distanceToRouteM} m off route (limit ${status.thresholdM} m)` : `On route (${status.distanceToRouteM} m)`}</div>
          {route.source === 'simulated' && <div className="hint">ETA based on simulated route data, no live traffic.</div>}
        </div>
      ) : <p className="hint">Next: {remaining[0]?.label ?? destination.label}. Start a drive to see live progress.</p>}

      <div className="row wrap">
        {mode ? <button onClick={stop}>Stop</button> : <>
          <button className="primary" onClick={startSim}>Simulate drive</button>
          <button onClick={startGps}>Use my GPS</button>
        </>}
        {mode === 'sim' && <button onClick={() => { s.current.detour = 4; log('Taking a wrong turn (simulated)'); }}>Go off route</button>}
      </div>
      {error && <p className="error">{error}</p>}
      <p className="hint safety">For safety, set up your trip before driving. Don't use the app while driving.</p>
      {events.length > 0 && <ul className="nav-log">{events.map((e, i) => <li key={i}><span>{e.t}</span> {e.msg}</li>)}</ul>}
    </section>
  );
}
