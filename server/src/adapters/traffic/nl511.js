// 511 Newfoundland and Labrador (official provincial traveller information, https://511nl.ca).
// Events API v2: closures, roadwork, incidents with position and dates. Needs a FREE developer key
// (register at https://511nl.ca/developers). Throttled by the provider to 10 calls / 60 s; we call it at most
// once every 2 minutes and cache the result in PostgreSQL. Provider-specific parsing stays in this file.

const URL = 'https://511nl.ca/api/v2/get/event';
export const NL511_NAME = '511 Newfoundland and Labrador';
export const NL511_URL = 'https://511nl.ca';

const typeOf = (e) => {
  const t = String(e.EventType ?? '').toLowerCase();
  if (t.includes('closure') || e.IsFullClosure === true) return 'road_closure';
  if (t.includes('roadwork') || t.includes('construction')) return 'roadwork';
  return 'incident';
};

export function createNl511({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  return {
    name: NL511_NAME,
    key: 'nl511',
    url: NL511_URL,
    enabled: Boolean(apiKey),
    /** Current events, normalized. Throws on network/HTTP/format errors. */
    async events() {
      const res = await fetchImpl(`${URL}?format=json&lang=en&key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`511 NL HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('511 NL returned an unexpected format');
      return data.flatMap((e) => {
        const coord = (v) => (v == null || v === '' ? NaN : Number(v)); // Number(null) would be 0: never place an event at 0°
        const lat = coord(e.Latitude), lng = coord(e.Longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return [];
        const type = typeOf(e);
        const blocking = e.IsFullClosure === true;
        const unix = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? new Date(Number(s) * 1000).toISOString() : null);
        const road = [e.RoadwayName, e.DirectionOfTravel && e.DirectionOfTravel !== 'None' ? e.DirectionOfTravel : null].filter(Boolean).join(' ');
        return [{
          providerRef: String(e.ID ?? e.Id ?? `${lat},${lng}`).slice(0, 120),
          type, blocking,
          title: `${blocking ? 'Road closed' : type === 'roadwork' ? 'Roadwork' : 'Incident'}${road ? `: ${road}` : ''}`.slice(0, 200),
          lat, lng,
          // Third-party text: truncated and shown as data only (never sent to the model).
          note: [e.Description, e.LanesAffected && e.LanesAffected !== 'No Data' ? e.LanesAffected : null].filter(Boolean).join(' · ').slice(0, 500) || null,
          reportedAt: unix(e.LastUpdated) ?? unix(e.Reported) ?? new Date().toISOString(),
          endsAt: unix(e.PlannedEndDate),
        }];
      });
    },
  };
}
