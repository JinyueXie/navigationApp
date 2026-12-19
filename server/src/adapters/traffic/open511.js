// 511 Newfoundland and Labrador — Open511 OGC API (Features), keyless. Official provincial data (Department of
// Transportation and Infrastructure), served by Compusult WES. Same events as the keyed 511 NL API: closures,
// roadwork, incidents. We read only the "nfld_open511_events" collection, at most once every 2 minutes, and cache
// it in PostgreSQL. Provider-specific parsing stays in this file.

export const OPEN511_BASE = 'https://dbwms-srv1.compusult.com/ServiceDBWMS/webservices/geodb/Nfld511/ogcapi';
export const OPEN511_NAME = '511 NL (Open511)';
export const OPEN511_URL = `${OPEN511_BASE}/collections/nfld_open511_events/items?f=html`;
const ITEMS = `${OPEN511_BASE}/collections/nfld_open511_events/items`;
const PAGE = 500, MAX_PAGES = 5;

// Event_Type values seen: roadwork, accidentsAndIncidents, restrictionClass (bridge weight limits), closures.
function typeOf(p, blocking) {
  const t = String(p.Event_Type ?? '').toLowerCase();
  if (blocking || t.includes('closure')) return 'road_closure';
  if (t.includes('roadwork') || t.includes('construction') || t.includes('maintenance')) return 'roadwork';
  if (t.includes('restriction')) return null; // weight/height limits for trucks: not a delay for a car (unless fully closed)
  return 'incident';
}

const iso = (s) => {
  const t = Date.parse(s ?? '');
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) ? new Date(t).toISOString() : null; // "1969-12-31" = no date
};
const metres = (a, b) => {
  const r = Math.PI / 180, x = (b[0] - a[0]) * r * Math.cos(((a[1] + b[1]) / 2) * r), y = (b[1] - a[1]) * r;
  return Math.hypot(x, y) * 6_371_000;
};

/** A point and radius covering the geometry: Point as is; a line → its middle vertex, radius = half its length. */
function placeOf(g) {
  if (!g) return null;
  const lines = g.type === 'Point' ? null : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : null;
  if (g.type === 'Point') return { lng: g.coordinates?.[0], lat: g.coordinates?.[1], radiusM: null };
  if (!lines?.length) return null;
  const pts = lines.flat();
  if (!pts.length) return null;
  let len = 0;
  for (const l of lines) for (let i = 1; i < l.length; i++) len += metres(l[i - 1], l[i]);
  const mid = pts[Math.floor(pts.length / 2)];
  return { lng: mid[0], lat: mid[1], radiusM: Math.round(Math.min(5000, Math.max(120, len / 2))) };
}

export function createOpen511({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return {
    name: OPEN511_NAME,
    key: 'open511',
    url: OPEN511_URL,
    enabled: true,
    /** Current events, normalized. Throws on network/HTTP/format errors. */
    async events() {
      const features = [];
      let url = `${ITEMS}?f=json&limit=${PAGE}`;
      for (let page = 0; url && page < MAX_PAGES; page++) {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/geo+json' } });
        if (!res.ok) throw new Error(`511 NL Open511 HTTP ${res.status}`);
        const data = await res.json();
        if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw new Error('511 NL Open511 returned an unexpected format');
        features.push(...data.features);
        const next = (data.links ?? []).find((l) => l.rel === 'next' && /json/.test(l.type ?? 'json'))?.href;
        url = next && next.startsWith(OPEN511_BASE) ? next : null; // only follow links on the same server
      }
      return features.flatMap((f) => {
        const p = f.properties ?? {};
        const at = placeOf(f.geometry);
        const lat = Number(at?.lat), lng = Number(at?.lng);
        if (!at || at.lat == null || at.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)
            || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return [];
        const blocking = String(p.Full_Closure ?? '').trim().toUpperCase() === 'Y';
        const type = typeOf(p, blocking);
        if (!type) return [];
        const dir = p.Direction_Of_Travel && !/^(none|not specified|unknown)$/i.test(p.Direction_Of_Travel) ? p.Direction_Of_Travel : null;
        const road = [p.Roadway_Name, dir].filter(Boolean).join(' ');
        const clean = (s) => (s && !/^no data$/i.test(String(s).trim()) ? String(s).replace(/\s+/g, ' ').trim() : null);
        return [{
          providerRef: String(p.Id ?? f.id ?? `${lat},${lng}`).slice(0, 120),
          type, blocking,
          title: `${blocking ? 'Road closed' : type === 'roadwork' ? 'Roadwork' : 'Incident'}${road ? `: ${road}` : ''}`.slice(0, 200),
          lat, lng,
          radiusM: at.radiusM,
          // Third-party text: truncated and shown as data only (never sent to the model). TITLE (HTML) is not used.
          note: [clean(p.Description), clean(p.Lanes_Affected)].filter(Boolean).join(' · ').slice(0, 500) || null,
          reportedAt: iso(p.Last_Updated) ?? iso(p.Reported) ?? new Date().toISOString(),
          endsAt: iso(p.Planned_End_Date),
        }];
      });
    },
  };
}
