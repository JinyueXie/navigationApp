// Deterministic constraint logic (capability B). The model never does this arithmetic.
//  - opening hours at the planned arrival time
//  - stop-order optimization (exact search over permutations, small n)
//  - candidate selection per stop type under hard constraints and an objective
//  - constraint report: every constraint is met / violated / unknown, with "must" vs "prefer"
import { haversine } from '../lib/geo.js';

// Rough leg estimate used ONLY to rank options. Exact numbers always come from the routing provider.
const EST_SPEED_MS = 40_000 / 3600;
const EST_ROAD_FACTOR = 1.3;
export const estimateLegS = (a, b) => (haversine(a, b) * EST_ROAD_FACTOR) / EST_SPEED_MS;
export const estimateLegM = (a, b) => haversine(a, b) * EST_ROAD_FACTOR;

/**
 * Is a place open at a given instant? Google-style periods:
 *   [{ open: {day 0-6 (Sun), hour, minute}, close: {day, hour, minute} | undefined }]
 * A single period with no close = open 24 hours.
 * @returns {true|false|null} null = unknown (no hours data)
 */
export function isOpenAt(openingHours, iso, utcOffsetMin = 0) {
  const periods = openingHours?.periods;
  if (!Array.isArray(periods) || !periods.length) return null;
  if (periods.length === 1 && !periods[0].close) return true;
  const local = new Date(new Date(iso).getTime() + utcOffsetMin * 60_000);
  const WEEK = 7 * 1440;
  const t = local.getUTCDay() * 1440 + local.getUTCHours() * 60 + local.getUTCMinutes();
  for (const p of periods) {
    if (!p.open || !p.close) continue;
    const o = p.open.day * 1440 + p.open.hour * 60 + (p.open.minute ?? 0);
    let c = p.close.day * 1440 + p.close.hour * 60 + (p.close.minute ?? 0);
    if (c <= o) c += WEEK; // wraps past Saturday night
    if ((t >= o && t < c) || (t + WEEK >= o && t + WEEK < c)) return true;
  }
  return false;
}

/** All permutations of an array (n ≤ 6). */
export function permutations(arr) {
  if (arr.length <= 1) return [arr.slice()];
  const out = [];
  arr.forEach((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).forEach((p) => out.push([x, ...p])));
  return out;
}

/** Estimated timeline for origin -> stops (in order) -> destination, departing at `departMs`. */
export function estimateTimeline(origin, stops, dest, departMs) {
  let t = departMs, distM = 0, driveS = 0, prev = origin;
  const arrivals = [];
  for (const s of stops) {
    const leg = estimateLegS(prev, s.place);
    driveS += leg; distM += estimateLegM(prev, s.place); t += leg * 1000;
    arrivals.push(new Date(t).toISOString());
    t += (s.dwellMin ?? 0) * 60_000;
    prev = s.place;
  }
  driveS += estimateLegS(prev, dest); distM += estimateLegM(prev, dest); t += estimateLegS(prev, dest) * 1000;
  return { driveS, distM, arrivals, endMs: t };
}

const ACCESSIBLE_PENALTY_S = 600;
// Accessible parking requested, provider has no data: allowed (the provider has data for few places), but a
// place where it is confirmed wins unless it is clearly further out of the way.
const ACCESS_UNKNOWN_PENALTY_S = 300;
// Gas station, accessibility requested: a station that likely offers full-service pumping is preferred.
const NO_FULL_SERVICE_PENALTY_S = 180;

/**
 * At a gas station the provider's "accessible parking" flag describes the marked stalls at the store
 * entrance, not the fuel lanes: it does not tell whether someone can refuel without leaving the vehicle.
 * So it never excludes a gas station; full-service pumping is what matters (curated local note N009).
 */
export const PARKING_FLAG_NOT_FOR_FUELING = new Set(['gas_station']);
/** Brands that offer full-service pumping at several St. John's locations (local note N009; not verified per station). */
const FULL_SERVICE_BRANDS = /\bnorth atlantic\b/i;
export const likelyFullService = (place) => FULL_SERVICE_BRANDS.test(String(place?.name ?? ''));
const parkingFlag = (place) => place?.accessibility?.wheelchairAccessibleParking ?? null;
const CLOSED_OPTIONAL_PENALTY_S = 3600;
// Candidates kept per stop before the exhaustive search. Ranking by detour alone is only a pre-filter
// (it ignores the other stops), so keep enough that the globally best combination survives it.
const KEEP_PER_STOP = 6;

/** Score penalty for one stop at an arrival time (closed optional stop, inaccessible under "accessible"). */
export function stopPenalty(s, arrivalIso, objective, utcOffsetMin) {
  const open = isOpenAt(s.place.openingHours, arrivalIso, utcOffsetMin);
  let penalty = 0;
  if (open === false && s.request.priority !== 'must') penalty += CLOSED_OPTIONAL_PENALTY_S;
  if (objective === 'accessible' && s.place.accessibility?.wheelchairAccessibleParking !== true) penalty += ACCESSIBLE_PENALTY_S;
  if (s.request.requireAccessibleParking) {
    if (PARKING_FLAG_NOT_FOR_FUELING.has(s.request.category)) { if (!likelyFullService(s.place)) penalty += NO_FULL_SERVICE_PENALTY_S; }
    else if (parkingFlag(s.place) !== true) penalty += ACCESS_UNKNOWN_PENALTY_S;
  }
  return { penalty, closedMust: open === false && s.request.priority === 'must' };
}

/**
 * Choose candidates and order for the requested stop types.
 * @param {object} p
 * @param {object} p.origin, p.dest            places with lat/lng
 * @param {Array}  p.requests  [{ category, priority:'must'|'prefer', requireAccessibleParking, fuelType, dwellMin, candidates:[place] }]
 * @param {boolean} p.keepOrder                 user fixed the order
 * @param {string} p.objective                  fastest | fewest_stops | lowest_energy | accessible | scenic
 * @param {number} p.departMs, p.utcOffsetMin
 * @param {number} p.shortlistSize             how many of the best options to return for checking with real routes
 * @returns {{ chosen:[{request, place, arrival}], dropped:[{request, reason}], rejected:[{name, reason}], explanation:[string],
 *             notes:[string], shortlist:[{combo, score}], score }}
 *   explanation: estimator-based reasons; notes: reasons that stay true whichever shortlisted option wins.
 */
export function chooseStops({ origin, dest, requests, keepOrder, objective = 'fastest', departMs, utcOffsetMin = 0, shortlistSize = 4 }) {
  const rejected = [];
  const dropped = [];
  const explanation = [];
  const notes = [];

  // 1. Hard filters per request (accessibility, fuel type). Opening hours are checked later at the planned arrival.
  let active = [];
  for (const r of requests) {
    if (objective === 'fewest_stops' && r.priority === 'prefer') { dropped.push({ request: r, reason: 'optional stop removed for the "fewest stops" goal' }); continue; }
    const ok = r.candidates.filter((c) => {
      // Only a confirmed "no" excludes a place ("not reported" is not "no"); never at a gas station (see above).
      if (r.requireAccessibleParking && !PARKING_FLAG_NOT_FOR_FUELING.has(r.category) && parkingFlag(c) === false) { rejected.push({ name: c.name, reason: 'no accessible parking' }); return false; }
      if (r.fuelType && Array.isArray(c.fuelTypes) && !c.fuelTypes.includes(r.fuelType)) { rejected.push({ name: c.name, reason: `no ${r.fuelType}` }); return false; }
      return true;
    });
    if (!ok.length) {
      if (r.priority === 'must') rejected.push({ name: `(${r.category})`, reason: 'no candidate meets the requirements' });
      dropped.push({ request: r, reason: 'no verified place meets the requirements' });
      continue;
    }
    // keep the smallest-detour candidates (pre-filter only; the combination search below decides)
    const direct = estimateLegS(origin, dest);
    const accessPenalty = (c) => !r.requireAccessibleParking ? 0
      : PARKING_FLAG_NOT_FOR_FUELING.has(r.category) ? (likelyFullService(c) ? 0 : NO_FULL_SERVICE_PENALTY_S)
        : parkingFlag(c) === true ? 0 : ACCESS_UNKNOWN_PENALTY_S;
    const ranked = ok.map((c) => ({ c, detour: estimateLegS(origin, c) + estimateLegS(c, dest) - direct + accessPenalty(c) })).sort((a, b) => a.detour - b.detour);
    active.push({ ...r, ranked: ranked.slice(0, KEEP_PER_STOP) });
  }

  // 2. Search every combination (candidate per request × order) with the estimator: the whole trip is scored,
  //    so a stop on the way beats one that is close to the start but in the wrong direction.
  const orders = keepOrder ? [active] : permutations(active).slice(0, 720);
  let best = null;
  const scored = [];
  const choices = (reqs) => reqs.reduce((acc, r) => acc.flatMap((combo) => r.ranked.map((x) => [...combo, { request: r, place: x.c }])), [[]]);
  for (const order of orders) {
    for (const combo of choices(order)) {
      const tl = estimateTimeline(origin, combo.map((s) => ({ place: s.place, dwellMin: s.request.dwellMin })), dest, departMs);
      let closedMust = false, penalty = 0;
      combo.forEach((s, i) => {
        const p = stopPenalty(s, tl.arrivals[i], objective, utcOffsetMin);
        closedMust ||= p.closedMust; penalty += p.penalty;
      });
      if (closedMust) continue;
      const base = objective === 'lowest_energy' ? tl.distM / EST_SPEED_MS : tl.driveS; // compare in "seconds"
      const score = base + penalty;
      scored.push({ combo, score });
      if (!best || score < best.score) best = { combo, tl, score, order };
    }
  }

  if (!best) {
    // Some required stop has no candidate open at arrival. Drop only those stops (with the reason)
    // and plan the rest, instead of giving up on the whole trip.
    const closedReqs = active.filter((r) => r.ranked.every((x) => isOpenAt(x.c.openingHours, new Date(departMs + estimateLegS(origin, x.c) * 1000).toISOString(), utcOffsetMin) === false));
    if (!closedReqs.length || closedReqs.length === active.length && active.length === 0) {
      const why = ['No combination keeps every required stop open at arrival.'];
      return { chosen: [], dropped, rejected: dedupe(rejected), explanation: why, notes: why, shortlist: [], score: null };
    }
    closedReqs.forEach((r) => {
      r.ranked.forEach((x) => rejected.push({ name: x.c.name, reason: 'closed at the planned arrival time' }));
      dropped.push({ request: r, reason: 'every nearby option is closed at the planned arrival time' });
    });
    const rest = active.filter((r) => !closedReqs.includes(r)).map(({ ranked, ...r }) => r);
    if (!rest.length) {
      const why = [`No open ${closedReqs.map((r) => r.category.replace(/_/g, ' ')).join(' or ')} at the planned arrival time.`];
      return { chosen: [], dropped, rejected: dedupe(rejected), explanation: why, notes: why, shortlist: [], score: null };
    }
    const sub = chooseStops({ origin, dest, requests: rest, keepOrder, objective, departMs, utcOffsetMin });
    const why = `No open ${closedReqs.map((r) => r.category.replace(/_/g, ' ')).join(' or ')} at the planned arrival time, so that stop is left out.`;
    return {
      ...sub,
      dropped: [...dropped, ...sub.dropped],
      rejected: dedupe([...rejected, ...sub.rejected]),
      explanation: [why, ...sub.explanation],
      notes: [why, ...sub.notes],
    };
  }

  // 3. Explain the choice (numbers from the deterministic estimator; final times come from the provider).
  const chosen = best.combo.map((s, i) => ({ ...s, arrival: best.tl.arrivals[i] }));
  for (const s of chosen) {
    const r = active.find((a) => a.category === s.request.category && a === s.request) ?? s.request;
    const alts = r.ranked.filter((x) => x.c.placeId !== s.place.placeId);
    const mine = r.ranked.find((x) => x.c.placeId === s.place.placeId);
    if (alts.length) explanation.push(`${s.place.name}: about ${Math.max(0, Math.round(mine.detour / 60))} min detour vs ${Math.round(alts[0].detour / 60)} min for ${alts[0].c.name}.`);
    const open = isOpenAt(s.place.openingHours, s.arrival, utcOffsetMin);
    if (open === false) { const n = `${s.place.name} looks closed at the planned arrival (optional stop kept with a warning).`; explanation.push(n); notes.push(n); }
  }
  // closed alternatives at their own arrival
  if (!keepOrder && active.length > 1) {
    const userOrder = estimateTimeline(origin, active.map((r) => ({ place: best.combo.find((s) => s.request === r).place, dwellMin: r.dwellMin })), dest, departMs);
    const saved = Math.round((userOrder.driveS - best.tl.driveS) / 60);
    explanation.push(saved > 0 ? `Stop order ${chosen.map((s) => s.place.name).join(' → ')} saves about ${saved} min of driving.` : `Stop order ${chosen.map((s) => s.place.name).join(' → ')} is already the shortest.`);
  } else if (keepOrder && active.length > 1) {
    explanation.push('Stops kept in the order you asked for.'); notes.push('Stops kept in the order you asked for.');
  }
  // The best few distinct options, to be compared on real roads (the estimator is straight-line based).
  const key = (combo) => combo.map((s) => s.place.placeId).join('>');
  const shortlist = [];
  for (const o of scored.sort((a, b) => a.score - b.score)) {
    if (shortlist.length >= shortlistSize) break;
    if (!shortlist.some((x) => key(x.combo) === key(o.combo))) shortlist.push(o);
  }
  return { chosen, dropped, rejected: dedupe(rejected), explanation, notes, shortlist, score: best.score };
}

const dedupe = (list) => [...new Map(list.map((x) => [`${x.name}|${x.reason}`, x])).values()];

/**
 * Constraint report for a final plan, using provider route legs for arrival times.
 * @returns [{ constraint, priority, status: 'met'|'violated'|'unknown', detail }]
 */
export function constraintReport({ waypoints, route, directRoute, feasibility, arriveBy, maxDetourMin, departMs, utcOffsetMin = 0, requests = [], dropped = [] }) {
  const report = [];
  if (arriveBy) report.push({ constraint: 'Arrival deadline', priority: 'must', status: feasibility.feasible ? 'met' : 'violated', detail: feasibility.reason });
  if (maxDetourMin != null && directRoute) {
    const detourMin = Math.round((route.durationS + feasibility.dwellS - directRoute.durationS) / 60);
    const driveDetour = Math.round((route.durationS - directRoute.durationS) / 60);
    report.push({ constraint: `Max detour ${maxDetourMin} min`, priority: 'must', status: route.durationS - directRoute.durationS <= maxDetourMin * 60 ? 'met' : 'violated', detail: `Stops add ${driveDetour} min of driving (${detourMin} min including time at stops) vs the direct route` });
  }
  // arrival at each stop from provider leg durations
  let t = departMs;
  waypoints.forEach((w, i) => {
    t += (route.legs?.[i]?.durationS ?? 0) * 1000;
    const iso = new Date(t).toISOString();
    const open = isOpenAt(w.openingHours, iso, utcOffsetMin);
    report.push({ constraint: `${w.name} open at arrival`, priority: w.priority ?? 'must', status: open === null ? 'unknown' : open ? 'met' : 'violated', detail: open === null ? 'No opening-hours data from the provider' : open ? 'Open when you arrive' : 'Closed when you arrive' });
    const req = requests.find((r) => r.category === w.category);
    if (req?.requireAccessibleParking && PARKING_FLAG_NOT_FOR_FUELING.has(w.category)) {
      report.push({ constraint: `${w.name}: refuel without leaving the car`, priority: req.priority, status: 'unknown',
        detail: likelyFullService(w)
          ? 'Several North Atlantic stations in St. John\'s offer full-service pumping [N009] (not verified for this station: ask at the pump)'
          : 'Full-service pumping not reported. The provider\'s accessible-parking flag covers the store\'s stalls, not the fuel lanes [N009]' });
    } else if (req?.requireAccessibleParking) {
      const a = w.accessibility?.wheelchairAccessibleParking;
      report.push({ constraint: `${w.name} accessible parking`, priority: req.priority, status: a == null ? 'unknown' : a ? 'met' : 'violated', detail: a == null ? 'Not reported by the provider: check on arrival' : a ? 'Reported by the provider' : 'Not available' });
    }
    if (req?.fuelType) {
      const has = Array.isArray(w.fuelTypes) ? w.fuelTypes.includes(req.fuelType) : null;
      report.push({ constraint: `${req.fuelType} at ${w.name}`, priority: req.priority, status: has == null ? 'unknown' : has ? 'met' : 'violated', detail: has == null ? 'Fuel types not reported' : has ? 'Available' : 'Not available' });
    }
    t += (w.dwellMin ?? 0) * 60_000;
  });
  dropped.forEach((d) => report.push({ constraint: `${d.request.category.replace(/_/g, ' ')} stop`, priority: d.request.priority, status: 'violated', detail: `Not included: ${d.reason}` }));
  return report;
}
