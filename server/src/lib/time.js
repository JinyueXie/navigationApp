// Deterministic time helpers. The model gives a local clock time ("16:30");
// the server turns it into an exact timestamp using the user's UTC offset.

/**
 * @param {string} hhmm        "16:30"
 * @param {number} utcOffsetMin minutes east of UTC (St. John's winter = -210)
 * @param {Date}   now
 * @returns {string|null} ISO timestamp of the next occurrence of that local time
 */
export function localTimeToIso(hhmm, utcOffsetMin = 0, now = new Date()) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm ?? '');
  if (!m) return null;
  const localNow = new Date(now.getTime() + utcOffsetMin * 60_000); // shift so UTC getters = local
  let ts = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), +m[1], +m[2]) - utcOffsetMin * 60_000;
  if (ts <= now.getTime()) ts += 24 * 3600_000; // already passed today -> tomorrow
  return new Date(ts).toISOString();
}

/** ISO -> "4:30 PM" in the user's offset (for messages shown to the model/user). */
export function isoToLocalLabel(iso, utcOffsetMin = 0) {
  const d = new Date(new Date(iso).getTime() + utcOffsetMin * 60_000);
  let h = d.getUTCHours();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ap}`;
}
