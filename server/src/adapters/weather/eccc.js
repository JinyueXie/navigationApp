// Environment and Climate Change Canada (ECCC) public weather alerts via the MSC GeoMet OGC API
// (https://api.weather.gc.ca/collections/weather-alerts) — free, keyless, official data.
// Provider-specific parsing stays in this file.

const URL_BASE = 'https://api.weather.gc.ca/collections/weather-alerts/items';
const BBOX_DEG = 0.3;
const TYPES = new Set(['warning', 'watch', 'advisory', 'statement']);

/** Ray casting for one linear ring of [lng, lat] pairs. */
function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** Is the point inside a GeoJSON Polygon / MultiPolygon (outer ring minus holes)? */
export function containsPoint(geometry, { lat, lng }) {
  const polys = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
  return polys.some(([outer, ...holes]) => Array.isArray(outer) && inRing(lng, lat, outer) && !holes.some((h) => inRing(lng, lat, h)));
}

export function createEcccAlerts({ fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  return {
    name: 'Environment Canada',
    url: 'https://weather.gc.ca',
    /** Active alerts whose area contains the point. Throws on network/HTTP/format errors. */
    async alerts({ lat, lng }, now = new Date()) {
      const bbox = [lng - BBOX_DEG, lat - BBOX_DEG, lng + BBOX_DEG, lat + BBOX_DEG].map((v) => v.toFixed(3)).join(',');
      const res = await fetchImpl(`${URL_BASE}?f=json&lang=en&limit=100&bbox=${bbox}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Environment Canada HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data?.features)) throw new Error('Environment Canada returned an unexpected format');
      const seen = new Map();
      for (const f of data.features) {
        const p = f?.properties ?? {};
        if (!TYPES.has(p.alert_type)) continue;
        if (['ended', 'cancelled'].includes(String(p.status_en).toLowerCase())) continue;
        if (p.expiration_datetime && Date.parse(p.expiration_datetime) < now.getTime()) continue;
        if (!containsPoint(f.geometry, { lat, lng })) continue;
        const key = `${p.alert_code}|${p.alert_type}`;
        if (seen.has(key)) continue; // the same alert is published once per forecast region
        seen.set(key, {
          id: String(f.id ?? key),
          code: p.alert_code ?? null,
          type: p.alert_type,
          name: p.alert_short_name_en ?? p.alert_name_en ?? 'Weather alert',
          area: p.feature_name_en ?? null,
          colour: p.risk_colour_en ?? null,
          status: p.status_en ?? null,
          issuedAt: p.publication_datetime ?? null,
          expiresAt: p.expiration_datetime ?? null,
          // Official text is still third-party content: truncated, shown as data, never sent to the model.
          text: String(p.alert_text_en ?? '').slice(0, 600),
        });
      }
      return [...seen.values()];
    },
  };
}
