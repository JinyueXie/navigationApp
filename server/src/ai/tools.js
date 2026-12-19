// Tool registry (capability A + J).
//
// Design rules
//  * The model never sees or sends coordinates. It refers to places only by `placeId`
//    values that a tool returned earlier in the same conversation. The server keeps the
//    real coordinates in ctx.places, so a hallucinated place cannot get onto the route.
//  * Every tool has a JSON Schema (sent to OpenAI with strict mode) AND a zod schema
//    (re-validated server-side; never trust the model's arguments).
//  * Only tools in this registry exist. There is no SQL tool, no URL fetch, no messaging.
//  * Text from providers (place descriptions) is wrapped in <untrusted_data> tags.
import { z } from 'zod';
import { ALLOWED_CATEGORIES } from '../adapters/maps/index.js';
import { checkFeasibility } from '../services/planning.js';
import { localTimeToIso, isoToLocalLabel } from '../lib/time.js';

export const OBJECTIVES = ['fastest', 'fewest_stops', 'lowest_energy', 'accessible', 'scenic'];

// Deterministic stop-duration table (minutes). Documented heuristic, not AI-generated.
export const STOP_MINUTES = {
  gas_station: 5, electric_vehicle_charging_station: 25, cafe: 15, pharmacy: 10,
  restaurant: 45, grocery_store: 20, parking: 2, shopping_mall: 0,
};

const PlaceId = z.string().min(1).max(300);
const LocalTime = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'Use 24h HH:MM');

/** Sanitize third-party free text before the model sees it. */
export function untrusted(text, max = 200) {
  if (!text) return null;
  const clean = String(text).replace(/[<>]/g, '').slice(0, max);
  return `<untrusted_data>${clean}</untrusted_data>`;
}

function categoryOf(place) {
  return ALLOWED_CATEGORIES.find((c) => place.types?.includes(c)) ?? null;
}

function publicPlace(p, extra = {}) {
  // What the model is allowed to see: no coordinates.
  return {
    placeId: p.placeId,
    name: p.name,
    address: p.address ?? null,
    category: categoryOf(p),
    dataSource: p.source,
    accessibleParking: p.accessibility?.wheelchairAccessibleParking ?? null,
    description: untrusted(p.description),
    ...extra,
  };
}

function requirePlace(ctx, placeId) {
  const p = ctx.places.get(placeId);
  if (!p) {
    const err = new Error(`Unknown placeId "${placeId}". Only use placeIds returned by geocode_place or search_nearby_places in this conversation.`);
    err.code = 'UNKNOWN_PLACE';
    throw err;
  }
  return p;
}

/** Shared by compute_route and plan finalization. */
export async function routeFor(ctx, { destinationPlaceId, stops, arriveByLocalTime }) {
  if (!ctx.places.has('current_location')) {
    const err = new Error('No starting point: the user has not shared their location. Ask the user for a starting address.');
    err.code = 'NO_ORIGIN';
    throw err;
  }
  const origin = ctx.places.get('current_location');
  const dest = requirePlace(ctx, destinationPlaceId);
  const wps = stops.map((s) => {
    const p = requirePlace(ctx, s.placeId);
    const cat = categoryOf(p);
    return { ...p, category: cat, dwellMin: s.dwellMin ?? STOP_MINUTES[cat] ?? 10 };
  });
  const arriveBy = arriveByLocalTime ? localTimeToIso(arriveByLocalTime, ctx.utcOffsetMin, ctx.now()) : undefined;
  const route = await ctx.maps.computeRoute({
    origin, destination: dest, waypoints: wps, avoidTolls: ctx.prefs.avoid_tolls === true,
  });
  const feasibility = checkFeasibility({ driveS: route.durationS, dwellMinutes: wps.map((w) => w.dwellMin), arriveBy, now: ctx.now() });
  return { origin, dest, wps, route, feasibility, arriveBy };
}

function routeSummary({ route, feasibility }, ctx) {
  return {
    distanceKm: Math.round(route.distanceM / 100) / 10,
    driveMinutes: Math.round(route.durationS / 60),
    stopMinutes: Math.round(feasibility.dwellS / 60),
    eta: isoToLocalLabel(feasibility.eta, ctx.utcOffsetMin),
    meetsDeadline: feasibility.feasible,
    deadlineNote: feasibility.reason,
    dataSource: route.source,
    liveTraffic: route.trafficAware,
  };
}

// ---------------------------------------------------------------------------
export const tools = {
  geocode_place: {
    description: 'Find verified places matching a name or address (e.g. "Avalon Mall", "the mall", "123 Water St"). Returns candidates with placeIds. If more than one plausible candidate is returned, ask the user to choose.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', description: 'Place name or address, as the user said it' } },
    },
    schema: z.object({ query: z.string().trim().min(2).max(200) }),
    async run({ query }, ctx) {
      const found = await ctx.maps.geocode(query, ctx.places.get('current_location'));
      found.forEach((p) => ctx.places.set(p.placeId, p));
      ctx.lastAmbiguous = found.length > 1 ? found.map((p) => p.placeId) : null;
      return { candidates: found.map((p) => publicPlace(p)), count: found.length, ambiguous: found.length > 1 };
    },
  },

  search_nearby_places: {
    description: 'Find verified places near a known place, for one or more stop types in ONE call (e.g. fuel + pharmacy + coffee together). Use "current_location" for the user\'s position, or a placeId from an earlier result (e.g. the destination).',
    parameters: {
      type: 'object', additionalProperties: false, required: ['nearPlaceId', 'searches'],
      properties: {
        nearPlaceId: { type: 'string' },
        searches: {
          type: 'array',
          description: 'One entry per stop type the user asked for (at most 4)',
          items: {
            type: 'object', additionalProperties: false, required: ['category', 'requireAccessibleParking'],
            properties: {
              category: { type: 'string', enum: ALLOWED_CATEGORIES },
              requireAccessibleParking: { type: 'boolean', description: 'true only if the user asked for accessible parking for this stop' },
            },
          },
        },
      },
    },
    schema: z.object({
      nearPlaceId: PlaceId,
      searches: z.array(z.object({ category: z.enum(ALLOWED_CATEGORIES), requireAccessibleParking: z.boolean() })).min(1).max(4),
    }),
    async run({ nearPlaceId, searches }, ctx) {
      const near = requirePlace(ctx, nearPlaceId);
      const results = [];
      for (const { category, requireAccessibleParking } of searches) {
        let found = await ctx.maps.searchNearby({ category, near, radiusM: 10000, limit: 5 });
        if (requireAccessibleParking) found = found.filter((p) => p.accessibility?.wheelchairAccessibleParking === true);
        found.forEach((p) => ctx.places.set(p.placeId, p));
        results.push({
          category,
          places: found.map((p) => publicPlace(p, { distanceKm: p.distanceM != null ? Math.round(p.distanceM / 100) / 10 : null })),
          count: found.length,
          ...(found.length ? {} : { note: 'No verified match. Tell the user; do not invent a place.' }),
        });
      }
      return { results };
    },
  },

  estimate_stop_duration: {
    description: 'Typical minutes spent at a stop of this category (fixed table). Only needed if the user asks how long a stop takes: compute_route already applies these durations automatically.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['category'],
      properties: { category: { type: 'string', enum: ALLOWED_CATEGORIES } },
    },
    schema: z.object({ category: z.enum(ALLOWED_CATEGORIES) }),
    async run({ category }) {
      return { minutes: STOP_MINUTES[category] ?? 10, source: 'fixed heuristic table' };
    },
  },

  compute_route: {
    description: 'Compute the driving route from the user\'s current location through the stops (in order) to the destination, with ETA and a deadline check calculated by the server. Never calculate times yourself.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['destinationPlaceId', 'stops', 'arriveByLocalTime'],
      properties: {
        destinationPlaceId: { type: 'string' },
        stops: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['placeId', 'dwellMin'],
            properties: { placeId: { type: 'string' }, dwellMin: { type: ['integer', 'null'], description: 'null = use the standard duration' } },
          },
        },
        arriveByLocalTime: { type: ['string', 'null'], description: '24h local time "HH:MM" if the user gave a deadline, else null' },
      },
    },
    schema: z.object({
      destinationPlaceId: PlaceId,
      stops: z.array(z.object({ placeId: PlaceId, dwellMin: z.number().int().min(0).max(240).nullable() })).max(8),
      arriveByLocalTime: LocalTime.nullable(),
    }),
    async run(args, ctx) {
      return routeSummary(await routeFor(ctx, args), ctx);
    },
  },

  ask_clarification: {
    terminal: true,
    description: 'Ask the user ONE targeted question when the request is ambiguous or information is missing. If the question is "which one?", you MUST list the candidate placeIds in optionPlaceIds.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['question', 'optionPlaceIds'],
      properties: {
        question: { type: 'string' },
        optionPlaceIds: { type: 'array', items: { type: 'string' } },
      },
    },
    schema: z.object({ question: z.string().trim().min(3).max(300), optionPlaceIds: z.array(PlaceId).max(6) }),
    async run({ question, optionPlaceIds }, ctx) {
      // Safety net: if the model asks "which one?" but forgets the options, attach the verified
      // candidates from the last ambiguous search so the user always gets buttons to tap.
      const ids = optionPlaceIds.length ? optionPlaceIds : (ctx.lastAmbiguous ?? []);
      const options = ids.map((id) => requirePlace(ctx, id)); // options must be verified places
      return { question, options: options.map((p) => publicPlace(p)) };
    },
  },

  propose_plan: {
    terminal: true,
    description: 'Submit the final trip plan for the user to review. Call compute_route first. The server re-checks everything and the user must press Confirm before anything is saved.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['destinationPlaceId', 'stops', 'arriveByLocalTime', 'objective', 'summary'],
      properties: {
        destinationPlaceId: { type: 'string' },
        stops: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['placeId', 'dwellMin', 'priority'],
            properties: {
              placeId: { type: 'string' },
              dwellMin: { type: ['integer', 'null'] },
              priority: { type: 'string', enum: ['must', 'prefer'], description: '"must" if the user required this stop, "prefer" if optional' },
            },
          },
        },
        arriveByLocalTime: { type: ['string', 'null'] },
        objective: { type: 'string', enum: OBJECTIVES },
        summary: { type: 'string', description: 'One or two sentences for the user explaining the plan and any trade-off' },
      },
    },
    schema: z.object({
      destinationPlaceId: PlaceId,
      stops: z.array(z.object({ placeId: PlaceId, dwellMin: z.number().int().min(0).max(240).nullable(), priority: z.enum(['must', 'prefer']) })).max(8),
      arriveByLocalTime: LocalTime.nullable(),
      objective: z.enum(OBJECTIVES),
      summary: z.string().trim().min(1).max(500),
    }),
    async run(args, ctx) {
      const r = await routeFor(ctx, args);
      return { ...args, computed: r };
    },
  },

  save_trip: {
    requiresConfirmation: true,
    description: 'Save the proposed trip. This NEVER runs automatically: the user must press Confirm in the app. Calling it only tells the app the plan is ready to confirm.',
    parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
    schema: z.object({}),
    async run() { /* never executed by the orchestrator */ },
  },
};

export const TOOL_NAMES = Object.keys(tools);

/** OpenAI function-calling definitions (strict mode = schema-constrained arguments). */
export const openAiToolDefs = TOOL_NAMES.map((name) => ({
  type: 'function',
  function: { name, description: tools[name].description, parameters: tools[name].parameters, strict: true },
}));
