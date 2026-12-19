// Live weather for disruption intelligence (capability F): REAL provider data, no API key.
//   - Open-Meteo: current conditions (snow, freezing rain, fog, wind)        -> source "provider", verified
//   - Environment Canada: official weather alerts (warnings, watches, ...) -> source "provider", verified
// Both are turned into AREA-WIDE events (no bypass can avoid them) with a deterministic delay estimate,
// so the ETA range and the navigation panel react to real conditions. Simulated road closures and
// user-reported events stay in disruptions.js with their own (unverified) sources.
//
// Privacy: only a coarse point (rounded to 0.1°, about 10 km) is sent, with no identifiers.
// Reliability: results are cached; any provider failure degrades to "unavailable" and never breaks navigation.
import crypto from 'node:crypto';
import { createOpenMeteo } from '../adapters/weather/openMeteo.js';
import { createEcccAlerts } from '../adapters/weather/eccc.js';

const TTL_MS = 10 * 60_000;
const FAIL_TTL_MS = 2 * 60_000;
const coarse = (v) => Math.round(v * 10) / 10;

// Delay heuristics (share of remaining driving time). Documented prototype values, not measured.
const ALERT_FACTOR = { warning: 0.10, watch: 0.05, advisory: 0.05, statement: 0 };
export const MAX_WEATHER_FACTOR = 0.4;

/** Deterministic hazard assessment of current conditions -> { factor, reasons[] }. */
export function classifyConditions(c) {
  if (!c) return { factor: 0, reasons: [] };
  const reasons = [];
  let factor = 0;
  const add = (f, why) => { factor += f; reasons.push(why); };
  const code = c.weatherCode;
  if ([56, 57, 66, 67].includes(code)) add(0.3, `freezing precipitation (${c.description})`);
  else if ((c.snowfallCm ?? 0) > 0 || [71, 73, 75, 77, 85, 86].includes(code)) add(0.2, `snow (${c.description})`);
  else if ([65, 82].includes(code) || (c.precipitationMm ?? 0) >= 4) add(0.1, `heavy rain (${c.description})`);
  if ([45, 48].includes(code) || (c.visibilityM != null && c.visibilityM < 1000)) add(0.15, `low visibility${c.visibilityM != null ? ` (${Math.round(c.visibilityM)} m)` : ''}`);
  if ((c.gustKmh ?? 0) >= 70) add(0.05, `strong wind gusts (${Math.round(c.gustKmh)} km/h)`);
  return { factor: Math.min(MAX_WEATHER_FACTOR, +factor.toFixed(2)), reasons };
}

/** Stable UUID-shaped id from a string (so the same alert keeps its id across refreshes). */
export function stableId(s) {
  const h = crypto.createHash('sha1').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createWeatherService({ conditions = createOpenMeteo(), alerts = createEcccAlerts(), enabled = true, now = () => new Date() } = {}) {
  const cache = new Map();   // coarse key -> { at, ttl, report }
  const recent = new Map();  // event id -> event (so /disruptions/:id/evaluate can find provider events)

  function toEvents(report, point) {
    const events = [];
    for (const a of report.alerts) {
      const factor = ALERT_FACTOR[a.type] ?? 0;
      if (a.type === 'statement') continue; // informational: shown in the weather panel, not a disruption
      events.push({
        id: stableId(`eccc|${a.id}`), type: 'weather_alert', title: `${cap(a.name)} ${a.type}`, blocking: false, area: true,
        delayFactor: factor, delayS: 0, radiusM: null, location: point,
        source: 'provider', verified: true, provider: alerts.name, providerUrl: alerts.url,
        note: [a.area, a.colour ? `${a.colour} alert` : null].filter(Boolean).join(' · ') || null,
        reportedAt: a.issuedAt ?? report.fetchedAt, expiresAt: a.expiresAt,
      });
    }
    const hz = classifyConditions(report.conditions);
    if (hz.factor > 0) {
      events.push({
        id: stableId(`open-meteo|${point.lat},${point.lng}|${hz.reasons.join(',')}`), type: 'weather_conditions',
        title: `Hazardous driving weather: ${hz.reasons.join(', ')}`, blocking: false, area: true,
        delayFactor: hz.factor, delayS: 0, radiusM: null, location: point,
        source: 'provider', verified: true, provider: conditions.name, providerUrl: conditions.url,
        note: null, reportedAt: report.conditions.observedAt ?? report.fetchedAt, expiresAt: null,
      });
    }
    return events;
  }

  return {
    enabled,
    /**
     * Weather report near a point. Never throws.
     * @returns {{ status:'live'|'partial'|'unavailable'|'off', fetchedAt, point, conditions, hazards, alerts, events, sources, errors }}
     */
    async report({ lat, lng }) {
      if (!enabled) return { status: 'off', fetchedAt: null, point: null, conditions: null, hazards: { factor: 0, reasons: [] }, alerts: [], events: [], sources: [], errors: [] };
      const point = { lat: coarse(lat), lng: coarse(lng) };
      const key = `${point.lat},${point.lng}`;
      const hit = cache.get(key);
      if (hit && now().getTime() - hit.at < hit.ttl) return hit.report;

      const [c, a] = await Promise.allSettled([conditions.current(point), alerts.alerts(point, now())]);
      const errors = [];
      if (c.status === 'rejected') errors.push(`${conditions.name}: ${c.reason?.message ?? 'unreachable'}`);
      if (a.status === 'rejected') errors.push(`${alerts.name}: ${a.reason?.message ?? 'unreachable'}`);
      const report = {
        status: errors.length === 0 ? 'live' : errors.length === 2 ? 'unavailable' : 'partial',
        fetchedAt: now().toISOString(), point,
        conditions: c.status === 'fulfilled' ? c.value : null,
        alerts: a.status === 'fulfilled' ? a.value : [],
        sources: [
          ...(c.status === 'fulfilled' ? [{ name: conditions.name, url: conditions.url, source: 'provider', verified: true }] : []),
          ...(a.status === 'fulfilled' ? [{ name: alerts.name, url: alerts.url, source: 'provider', verified: true }] : []),
        ],
        errors,
      };
      report.hazards = classifyConditions(report.conditions);
      report.events = toEvents(report, point);
      report.events.forEach((e) => recent.set(e.id, e));
      cache.set(key, { at: now().getTime(), ttl: report.status === 'unavailable' ? FAIL_TTL_MS : TTL_MS, report });
      return report;
    },
    /** Provider events seen recently (for evaluation by id). */
    recentEvents() {
      const t = now().getTime();
      for (const [id, e] of recent) if (t - Date.parse(e.reportedAt) > 24 * 3600_000 || (e.expiresAt && Date.parse(e.expiresAt) < t)) recent.delete(id);
      return [...recent.values()];
    },
    _clear() { cache.clear(); recent.clear(); },
  };
}

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
