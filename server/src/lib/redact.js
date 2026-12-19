// Redaction for logs and traces. Applied before anything is written to agent_runs / tool_calls.
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const COORD = /-?\d{1,3}\.\d{3,}/g; // long decimals look like coordinates

export function redactText(s) {
  if (typeof s !== 'string') return s;
  return s.replace(EMAIL, '[email]').replace(PHONE, '[phone]').replace(COORD, (m) => String(Math.round(Number(m) * 100) / 100));
}

/** Deep-redact an object: round lat/lng to ~1 km, redact strings. */
export function redactValue(v) {
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = (k === 'lat' || k === 'lng') && typeof val === 'number' ? Math.round(val * 100) / 100 : redactValue(val);
    }
    return out;
  }
  return redactText(v);
}
