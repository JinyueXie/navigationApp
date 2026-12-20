// Route goal (capability B): fastest, fewest stops, lowest estimated energy/fuel, accessible, scenic.
// Which goal applies is decided by the server: the user's words first, then their saved default, then "fastest".
// Every comparison below is deterministic arithmetic on provider data; the model never computes it.
import { decodePolyline, distanceToRoute } from '../lib/geo.js';

export const GOALS = {
  fastest: { label: 'Fastest', does: 'stops, stop order and route with the shortest real driving time' },
  fewest_stops: { label: 'Fewest stops', does: 'only the stops you require: optional ("if possible") stops are left out' },
  lowest_energy: { label: 'Lowest estimated energy/fuel', does: 'the shortest total distance, so the lowest estimated fuel use, even if it takes a little longer' },
  accessible: { label: 'Accessible', does: 'stops with accessible parking reported by the provider come first (at gas stations: full-service pumping), and accessibility is reported for every place' },
  scenic: { label: 'Scenic', does: 'a real alternative route past the coast, parks or viewpoints (OpenStreetMap), within your extra-time limit' },
};

// Words that state a goal for THIS request; they win over the saved default.
const WORDS = [
  ['scenic', /\b(scenic|pretty|nice drive|coast(al)?|views?|viewpoints?|sightseeing)\b/i],
  ['lowest_energy', /\b(fuel[- ]efficient|save (fuel|gas|energy)|lowest (fuel|energy)|least (fuel|gas|energy)|eco|economical|cheapest)\b/i],
  ['accessible', /\b(accessible|wheelchair|step[- ]free|disabled parking|mobility)\b/i],
  ['fewest_stops', /\b(fewest|fewer|minimum|min(imal)?) stops\b|\bas few stops\b/i],
  ['fastest', /\b(fastest|quickest|asap|as fast as possible|in a hurry|hurry)\b/i],
];
export function goalFromWords(text = '') {
  for (const [goal, re] of WORDS) if (re.test(text)) return goal;
  return null;
}
/** Newest message first: "actually, the fastest" overrides an earlier "scenic". */
const goalFromMessages = (texts) => { for (const t of [...texts].reverse()) { const g = goalFromWords(t); if (g) return g; } return null; };

/**
 * The goal that applies: what the user said in this conversation, else their saved default, else fastest.
 * The model's own choice is used only when the user's words name a goal the regexes above do not catch.
 */
export function effectiveGoal({ requested, texts = [], prefs = {} }) {
  const said = goalFromMessages(texts);
  if (said) return { objective: said, source: 'request' };
  if (GOALS[prefs.default_objective]) return { objective: prefs.default_objective, source: 'saved' };
  if (requested && requested !== 'fastest' && GOALS[requested]) return { objective: requested, source: 'request' };
  return { objective: 'fastest', source: 'default' };
}

export function goalLine({ objective, source }) {
  const g = GOALS[objective] ?? GOALS.fastest;
  const from = source === 'saved' ? 'your saved preference' : source === 'request' ? 'from your request' : 'default';
  return `Route goal: ${g.label} (${from}): ${g.does}.`;
}

/** Estimated litres for a distance (deterministic; null when the user's consumption is unknown). */
export const litres = (distanceM, lPer100) => (lPer100 > 0 ? Math.round((distanceM / 1000) * lPer100) / 100 : null);

/**
 * Lowest estimated energy for a trip WITHOUT stops: compare the provider's alternative routes by distance
 * (fuel ≈ distance × consumption) and keep one only if it is really shorter. To make the choice reproducible
 * (saving recomputes the route from its stops), the shorter route is pinned with a via point where it leaves
 * the fastest route, and checked again with the provider.
 * @returns {{ route, via|null, note, fastest, chosen }}
 */
export async function lowestEnergyRoute({ maps, origin, dest, fastest, routeOpts = {}, consumption = null, arriveByOk = () => true, minSavingPct = 2 }) {
  const fmt = (r) => `${(r.distanceM / 1000).toFixed(1)} km${consumption ? ` (≈${litres(r.distanceM, consumption).toFixed(2)} L)` : ''}`;
  let alts = [];
  try {
    const r = await maps.computeRoute({ origin, destination: dest, waypoints: [], alternatives: true, ...routeOpts });
    alts = (r.alternatives ?? []).filter((a) => Number.isFinite(a?.distanceM) && a.polyline);
  } catch { /* no alternatives: keep the fastest */ }
  const shorter = alts.filter((a) => a.distanceM <= fastest.distanceM * (1 - minSavingPct / 100)).sort((a, b) => a.distanceM - b.distanceM)[0];
  if (!shorter) {
    return { route: fastest, via: null, fastest, chosen: fastest,
      note: alts.length ? `Lowest estimated fuel: the fastest route is also the shortest of ${alts.length + 1} routes compared, ${fmt(fastest)}.`
        : `Lowest estimated fuel: the provider offered one route for this trip, ${fmt(fastest)}; no shorter alternative.` };
  }
  // Pin the shorter route: its point farthest from the fastest route.
  const fastLine = decodePolyline(fastest.polyline);
  const pts = decodePolyline(shorter.polyline);
  let far = null, farM = -1;
  for (const p of pts) { const d = distanceToRoute(p, fastLine); if (d > farM) { farM = d; far = p; } }
  const via = { placeId: `energy-via:${far.lat.toFixed(5)},${far.lng.toFixed(5)}`, name: 'Via the shorter road (no stop)', lat: far.lat, lng: far.lng, source: 'provider', types: [], category: 'route_via', dwellMin: 0, priority: 'prefer' };
  let pinned;
  try { pinned = await maps.computeRoute({ origin, destination: dest, waypoints: [via], ...routeOpts }); } catch { pinned = null; }
  if (!pinned || !(pinned.distanceM < fastest.distanceM)) {
    return { route: fastest, via: null, fastest, chosen: fastest, note: `Lowest estimated fuel: a shorter route was offered but could not be confirmed, so the fastest route is kept (${fmt(fastest)}).` };
  }
  if (!arriveByOk(pinned)) {
    return { route: fastest, via: null, fastest, chosen: pinned, note: `Lowest estimated fuel: a shorter route (${fmt(pinned)}) would miss your deadline, so the fastest route is kept (${fmt(fastest)}).` };
  }
  const extraMin = Math.round((pinned.durationS - fastest.durationS) / 60);
  return { route: pinned, via, fastest, chosen: pinned,
    note: `Lowest estimated fuel: ${fmt(pinned)} instead of ${fmt(fastest)} on the fastest route, ${extraMin > 0 ? `${extraMin} min longer` : 'no slower'}.` };
}

// ---- Required or optional stop, from the user's own words (not the model's guess) ----
// "Get gas, and coffee if possible": gas is required, coffee optional. The model labelled the same sentence
// differently from one run to the next, and "fewest stops" removes optional stops, so this must be reliable.
const STOP_WORDS = {
  gas_station: /\b(gas|fuel|petrol|fill(ing)? up|refuel)\b/i,
  electric_vehicle_charging_station: /\b(charg(e|ing|er)|ev)\b/i,
  cafe: /\b(coffee|caf[eé]|tea|tim hortons|starbucks)\b/i,
  pharmacy: /\b(pharmacy|drug ?store|drugs|medicine|prescription)\b/i,
  restaurant: /\b(restaurant|lunch|dinner|breakfast|eat|food)\b/i,
  grocery_store: /\b(grocer(y|ies)|supermarket)\b/i,
  parking: /\bparking\b/i,
  shopping_mall: /\bmall\b/i,
};
export const STOP_CATEGORIES = Object.keys(STOP_WORDS);
const OPTIONAL = /\b(if possible|if (there'?s|there is|we have|i have) time|if time (allows|permits)|maybe|perhaps|optional(ly)?|ideally|would be nice|if you can|if convenient|if it'?s on the way|if on the way|not required|nice to have)\b/i;
const clauses = (t) => String(t).split(/[,.;!?]|\band\b|\bthen\b|\bafter that\b|\bplus\b/i);

/** 'must' | 'prefer' from the words, newest message first; null when the user's words do not mention the stop. */
export function priorityFromWords(category, texts = []) {
  const re = STOP_WORDS[category];
  if (!re) return null;
  for (const t of [...texts].reverse()) {
    const c = clauses(t).find((x) => re.test(x));
    if (c != null) return OPTIONAL.test(c) ? 'prefer' : 'must';
  }
  return null;
}
