// Deterministic geometry helpers. The AI never does this arithmetic.

const R = 6371000; // earth radius, metres
const toRad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Distance (m) from point p to segment a-b using a local equirectangular projection. */
export function pointToSegment(p, a, b) {
  const x = (pt) => toRad(pt.lng) * Math.cos(toRad(p.lat)) * R;
  const y = (pt) => toRad(pt.lat) * R;
  const [px, py, ax, ay, bx, by] = [x(p), y(p), x(a), y(a), x(b), y(b)];
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Minimum distance (m) from a point to a polyline [{lat,lng},...]. */
export function distanceToRoute(p, line) {
  if (!line?.length) return Infinity;
  if (line.length === 1) return haversine(p, line[0]);
  let min = Infinity;
  for (let i = 0; i < line.length - 1; i++) min = Math.min(min, pointToSegment(p, line[i], line[i + 1]));
  return min;
}

/** Google encoded polyline -> [{lat,lng}] */
export function decodePolyline(str) {
  const pts = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const which of ['lat', 'lng']) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 'lat') lat += delta; else lng += delta;
    }
    pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return pts;
}

/** [{lat,lng}] -> Google encoded polyline */
export function encodePolyline(points) {
  let out = '', pLat = 0, pLng = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const { lat, lng } of points) {
    const iLat = Math.round(lat * 1e5), iLng = Math.round(lng * 1e5);
    out += enc(iLat - pLat) + enc(iLng - pLng);
    pLat = iLat; pLng = iLng;
  }
  return out;
}

/** Round coordinates for logs (≈1 km) — privacy-preserving redaction. */
export const coarse = (v) => Math.round(v * 100) / 100;
