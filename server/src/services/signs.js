// Deterministic interpretation of a sign reading (capability G).
// The vision model only transcribes. This code decides what the reading means at a given time,
// treats low confidence as "unclear", always asks the user to confirm, and never overrides
// official road rules or verified map data.
import { z } from 'zod';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const MIN_RULE_CONFIDENCE = 0.6;

// Validate the model's output (external output is untrusted).
const Rule = z.object({
  type: z.enum(['no_parking', 'no_stopping', 'time_limit', 'permit_only', 'tow_away', 'paid_parking', 'road_closed', 'detour', 'entrance_info', 'other']),
  text: z.string().max(300), days: z.string().max(40).nullable(),
  startTime: z.string().regex(/^\d{1,2}:\d{2}$/).nullable(), endTime: z.string().regex(/^\d{1,2}:\d{2}$/).nullable(),
  limitMinutes: z.number().int().min(1).max(1440).nullable(), confidence: z.number().min(0).max(1),
});
export const Reading = z.object({
  kind: z.enum(['parking_sign', 'road_notice', 'entrance', 'other', 'unreadable']),
  readableText: z.string().max(2000), rules: z.array(Rule).max(12),
  overallConfidence: z.number().min(0).max(1), uncertainties: z.array(z.string().max(200)).max(10),
});

/** "Mon-Fri", "Sat,Sun", "weekdays", null -> Set of day indexes (0=Sun). */
export function parseDays(str) {
  if (!str) return new Set([0, 1, 2, 3, 4, 5, 6]);
  const s = str.toLowerCase();
  if (/weekday/.test(s)) return new Set([1, 2, 3, 4, 5]);
  if (/weekend/.test(s)) return new Set([0, 6]);
  const out = new Set();
  for (const part of s.split(/[,&/]| and /)) {
    const m = part.trim().match(/^([a-z]{3})[a-z]*\s*(?:-|to|–)\s*([a-z]{3})[a-z]*$/);
    if (m && DAYS.includes(m[1]) && DAYS.includes(m[2])) {
      for (let d = DAYS.indexOf(m[1]); ; d = (d + 1) % 7) { out.add(d); if (d === DAYS.indexOf(m[2])) break; }
    } else {
      const d = DAYS.indexOf(part.trim().slice(0, 3));
      if (d >= 0) out.add(d);
    }
  }
  return out.size ? out : null; // null = could not parse
}

function inWindow(rule, local) {
  const days = parseDays(rule.days);
  if (days === null) return null;
  if (!days.has(local.day)) return false;
  if (!rule.startTime || !rule.endTime) return true;
  const toMin = (t) => +t.split(':')[0] * 60 + +t.split(':')[1];
  const s = toMin(rule.startTime), e = toMin(rule.endTime), t = local.minutes;
  return s <= e ? t >= s && t < e : t >= s || t < e;
}

const BLOCKING = { no_parking: 'No parking', no_stopping: 'No stopping', permit_only: 'Permit holders only', tow_away: 'Tow-away zone' };

/**
 * @param {object} reading  validated model output
 * @param {string} atIso    when the user plans to park (now or ETA)
 * @param {number} utcOffsetMin
 */
export function interpretSign(reading, atIso, utcOffsetMin = 0) {
  const d = new Date(new Date(atIso).getTime() + utcOffsetMin * 60_000);
  const local = { day: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
  const lowConfidence = reading.overallConfidence < MIN_RULE_CONFIDENCE || reading.rules.some((r) => r.confidence < MIN_RULE_CONFIDENCE);
  const base = {
    requiresConfirmation: true,
    disclaimer: 'Automatic reading of a photo can be wrong. The posted sign, local road rules and verified map data always take priority. Please check before you park or drive.',
    lowConfidence,
  };

  if (reading.kind === 'unreadable') return { ...base, decision: 'unclear', summary: 'The image could not be read. Try a closer, sharper photo.' };

  if (reading.kind === 'parking_sign') {
    if (lowConfidence) return { ...base, decision: 'unclear', summary: 'Parts of this sign may be misread, so no conclusion is given. Please read the sign yourself.' };
    const active = reading.rules.map((r) => ({ r, on: inWindow(r, local) }));
    if (active.some((x) => x.on === null)) return { ...base, decision: 'unclear', summary: 'The days on the sign could not be interpreted reliably. Please read the sign yourself.' };
    const block = active.find((x) => x.on && BLOCKING[x.r.type]);
    if (block) return { ...base, decision: 'likely_not_allowed', summary: `${BLOCKING[block.r.type]} applies at that time ("${block.r.text}").` };
    const limit = active.find((x) => x.on && x.r.type === 'time_limit');
    const paid = active.find((x) => x.on && x.r.type === 'paid_parking');
    if (limit) return { ...base, decision: 'likely_allowed', limitMinutes: limit.r.limitMinutes, summary: `Parking looks allowed for up to ${limit.r.limitMinutes ?? '?'} min at that time${paid ? ', and it is paid parking' : ''}.` };
    return { ...base, decision: 'likely_allowed', summary: `No restriction on this sign seems to apply at that time${paid ? ' (paid parking)' : ''}.` };
  }

  if (reading.kind === 'road_notice') {
    const closure = reading.rules.find((r) => r.type === 'road_closed' && (inWindow(r, local) ?? true));
    return {
      ...base,
      decision: closure && !lowConfidence ? 'possible_closure' : 'unclear',
      canReportAsDisruption: Boolean(closure),
      summary: closure
        ? 'The notice may describe a road closure. It is not treated as verified: routing is unchanged unless you report it, and it then shows as "Reported by you (unverified)".'
        : 'No closure was identified with confidence. Routing is unchanged.',
    };
  }

  if (reading.kind === 'entrance') {
    return { ...base, decision: 'info', summary: reading.rules.filter((r) => r.type === 'entrance_info').map((r) => r.text).join(' ') || 'Entrance information read from the photo; please confirm on site.' };
  }
  return { ...base, decision: 'unclear', summary: 'This does not look like a sign or notice the app can interpret.' };
}
