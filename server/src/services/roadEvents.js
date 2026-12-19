// Real road events (closures, roadwork, incidents) from 511 NL, shared by all users, cached in PostgreSQL.
// Feed: the keyed 511 NL API when NL511_API_KEY is set, otherwise the keyless 511 NL Open511 OGC API (same data).
// The provider is called at most every REFRESH_MS; otherwise (and when it is down) the cached rows are used.
// Disabled (ROAD_EVENTS_PROVIDER=off, tests) -> "off", and the UI says real road closures are not connected.
import crypto from 'node:crypto';
import { query as dbQuery } from '../db/pool.js';
import { createNl511, NL511_NAME, NL511_URL } from '../adapters/traffic/nl511.js';
import { createOpen511, OPEN511_NAME, OPEN511_URL } from '../adapters/traffic/open511.js';

const PROVIDER_URLS = { [NL511_NAME]: NL511_URL, [OPEN511_NAME]: OPEN511_URL };

const REFRESH_MS = 2 * 60_000;
const DEFAULT_TTL_MS = 6 * 3600_000; // events without a planned end are kept until the next refresh drops them
const RADIUS = { road_closure: 150, roadwork: 120, incident: 200 };
const DELAY_S = { road_closure: 0, roadwork: 4 * 60, incident: 6 * 60 };

export function createRoadEvents({ apiKey = process.env.NL511_API_KEY, enabled = true, provider, query = dbQuery, now = () => new Date(), providerName, fetchKey } = {}) {
  const feed = provider ?? (!enabled ? { enabled: false, name: OPEN511_NAME } : apiKey ? createNl511({ apiKey }) : createOpen511());
  providerName ??= feed.name ?? NL511_NAME;
  fetchKey ??= feed.key ?? 'nl511';
  const providerUrl = feed.url ?? PROVIDER_URLS[providerName] ?? null;
  let refreshing = null;

  async function refreshIfStale() {
    if (!feed.enabled) return;
    const { rows: [f] } = await query('SELECT fetched_at FROM provider_fetches WHERE provider = $1', [fetchKey]);
    if (f && now() - new Date(f.fetched_at) < REFRESH_MS) return;
    refreshing ??= (async () => {
      try {
        const events = await feed.events();
        const refs = events.map((e) => e.providerRef);
        for (const e of events) {
          const expires = e.endsAt && Date.parse(e.endsAt) > now().getTime() ? e.endsAt : new Date(now().getTime() + DEFAULT_TTL_MS).toISOString();
          await query(
            `INSERT INTO disruption_events (id, user_id, type, title, lat, lng, radius_m, blocking, delay_s, source, verified, provider, provider_ref, note, reported_at, expires_at)
             VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, 'provider', true, $9, $10, $11, $12, $13)
             ON CONFLICT (provider, provider_ref) WHERE user_id IS NULL DO UPDATE SET
               type = EXCLUDED.type, title = EXCLUDED.title, lat = EXCLUDED.lat, lng = EXCLUDED.lng, radius_m = EXCLUDED.radius_m, blocking = EXCLUDED.blocking,
               delay_s = EXCLUDED.delay_s, note = EXCLUDED.note, reported_at = EXCLUDED.reported_at, expires_at = EXCLUDED.expires_at`,
            [crypto.randomUUID(), e.type, e.title, e.lat, e.lng, e.radiusM ?? RADIUS[e.type], e.blocking, e.blocking ? 0 : DELAY_S[e.type], providerName, e.providerRef, e.note, e.reportedAt, expires],
          );
        }
        // Events the provider no longer lists are over.
        await query(`DELETE FROM disruption_events WHERE user_id IS NULL AND provider = $1 AND NOT (provider_ref = ANY($2::text[]))`, [providerName, refs]);
        await mark(true, `${events.length} events`);
      } catch (e) {
        await mark(false, String(e.message).slice(0, 300)); // keep serving the cached events
      } finally { refreshing = null; }
    })();
    await refreshing;
  }
  const mark = (ok, detail) => query(
    `INSERT INTO provider_fetches (provider, fetched_at, ok, detail) VALUES ($4, $1, $2, $3)
     ON CONFLICT (provider) DO UPDATE SET fetched_at = EXCLUDED.fetched_at, ok = EXCLUDED.ok, detail = EXCLUDED.detail`, [now(), ok, detail, fetchKey]);

  return {
    enabled: feed.enabled,
    /** Active real road events + feed status. Never throws. */
    async current() {
      if (!feed.enabled) return { status: 'off', provider: providerName, reason: 'Real road closures are not connected (ROAD_EVENTS_PROVIDER=off). Closures you see are simulated or reported by you.', events: [] };
      try {
        await refreshIfStale();
        const [{ rows }, { rows: [f] }] = await Promise.all([
          query(`SELECT * FROM disruption_events WHERE user_id IS NULL AND provider = $1 AND expires_at > $2`, [providerName, now()]),
          query('SELECT fetched_at, ok, detail FROM provider_fetches WHERE provider = $1', [fetchKey]),
        ]);
        return {
          status: f?.ok ? 'live' : rows.length ? 'cached' : 'unavailable', provider: providerName, providerUrl,
          fetchedAt: f ? new Date(f.fetched_at).toISOString() : null, error: f?.ok ? null : f?.detail ?? null,
          events: rows.map(rowToEvent),
        };
      } catch (e) {
        return { status: 'unavailable', provider: providerName, reason: e.message, events: [] };
      }
    },
  };
}

export function rowToEvent(r) {
  return {
    id: r.id, type: r.type, title: r.title, blocking: r.blocking, delayS: r.delay_s, radiusM: r.radius_m,
    location: { lat: r.lat, lng: r.lng }, source: r.source, verified: r.verified,
    provider: r.provider ?? null, providerUrl: r.provider ? PROVIDER_URLS[r.provider] ?? null : null, note: r.note,
    reportedAt: new Date(r.reported_at).toISOString(), expiresAt: new Date(r.expires_at).toISOString(),
  };
}
