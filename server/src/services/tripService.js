import { query, withTx } from '../db/pool.js';
import { maps } from '../adapters/maps/index.js';
import { checkFeasibility } from './planning.js';
import { predictRange } from './etaModel.js';
import { notFound } from '../lib/errors.js';

// The server decides provenance; a client cannot label its own coordinates as "verified".
const sourceOf = (p) => (!p.placeId ? 'user' : maps.name === 'mock' ? 'simulated' : 'provider');

/** Compute a route through the provider and attach the deterministic feasibility check. */
export async function planRoute({ origin, destination, waypoints = [], departAt, arriveBy, avoidTolls, utcOffsetMin = 0 }) {
  const route = await maps.computeRoute({ origin, destination, waypoints, departAt, avoidTolls });
  const feasibility = checkFeasibility({
    driveS: route.durationS,
    dwellMinutes: waypoints.map((w) => w.dwellMin ?? 0),
    departAt, arriveBy,
  });
  const etaRange = predictRange({
    remainingDriveS: route.durationS, dwellS: feasibility.dwellS, staticDurationS: route.staticDurationS, routeDurationS: route.durationS,
    trafficAware: route.trafficAware, now: departAt ? new Date(departAt) : new Date(), utcOffsetMin, arriveBy,
  });
  return { route, feasibility, etaRange };
}

export async function createTrip(user, body, { author = 'user', reason = 'Initial plan' } = {}) {
  // Never trust a client-provided route: recompute server-side.
  const { route, feasibility } = await planRoute(body);
  const stops = [
    { ...body.origin, kind: 'origin' },
    ...body.waypoints.map((w) => ({ ...w, kind: 'waypoint' })),
    { ...body.destination, kind: 'destination' },
  ];

  return withTx(async (c) => {
    const { rows: [trip] } = await c.query(
      `INSERT INTO trips (user_id, title, status, original_request, objective, arrive_by, depart_at,
                          route_provider, route_polyline, distance_m, duration_s, route_computed_at, feasibility)
       VALUES ($1,$2,'planned',$3,$4,$5,$6,$7,$8,$9,$10,now(),$11)
       RETURNING *`,
      [user.id, body.title ?? `To ${body.destination.label}`, user.save_history ? body.originalRequest ?? null : null,
        body.objective, body.arriveBy ?? null, feasibility.departAt, route.provider, route.polyline,
        route.distanceM, route.durationS, feasibility],
    );
    for (const [i, s] of stops.entries()) {
      await c.query(
        `INSERT INTO stops (trip_id, seq, kind, category, label, address, provider, provider_place_id, lat, lng, source, dwell_s)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [trip.id, i, s.kind, s.category ?? null, s.label, s.address ?? null, s.placeId ? maps.name : null,
          s.placeId ?? null, s.lat, s.lng, sourceOf(s), (s.dwellMin ?? 0) * 60],
      );
    }
    await c.query(
      `INSERT INTO trip_revisions (trip_id, version, author, reason, plan, confirmed) VALUES ($1, 1, $3, $4, $2, true)`,
      [trip.id, { stops, objective: body.objective, arriveBy: body.arriveBy ?? null }, author, reason],
    );
    return { ...(await getTrip(user, trip.id, c)), route, feasibility };
  });
}

export async function getTrip(user, id, c = { query }) {
  const { rows: [trip] } = await c.query('SELECT * FROM trips WHERE id=$1 AND user_id=$2', [id, user.id]);
  if (!trip) throw notFound('Trip not found');
  const { rows: stops } = await c.query('SELECT * FROM stops WHERE trip_id=$1 ORDER BY seq', [id]);
  return { ...trip, stops };
}

export async function listTrips(user, { limit = 20, before } = {}) {
  const { rows } = await query(
    `SELECT t.id, t.title, t.status, t.distance_m, t.duration_s, t.arrive_by, t.created_at,
            (SELECT label FROM stops s WHERE s.trip_id=t.id AND s.kind='destination' LIMIT 1) AS destination,
            (SELECT count(*)::int FROM stops s WHERE s.trip_id=t.id AND s.kind='waypoint') AS waypoint_count
       FROM trips t
      WHERE t.user_id=$1 AND ($2::timestamptz IS NULL OR t.created_at < $2)
      ORDER BY t.created_at DESC LIMIT $3`,
    [user.id, before ?? null, limit],
  );
  return rows;
}

// Authorization is enforced in SQL: user_id must match, so one user can never delete another's trip.
export async function deleteTrip(user, id) {
  const r = await query('DELETE FROM trips WHERE id=$1 AND user_id=$2', [id, user.id]);
  if (!r.rowCount) throw notFound('Trip not found');
}

export async function deleteAllTrips(user) {
  const r = await query('DELETE FROM trips WHERE user_id=$1', [user.id]);
  return r.rowCount;
}
