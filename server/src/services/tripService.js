import { query, withTx } from '../db/pool.js';
import { maps } from '../adapters/maps/index.js';
import { checkFeasibility } from './planning.js';
import { predictRange } from './etaModel.js';
import { notFound, conflict } from '../lib/errors.js';

// The server decides provenance; a client cannot label its own coordinates as "verified".
const isOsm = (p) => typeof p.placeId === 'string' && p.placeId.startsWith('osm:'); // scenic via-point (OpenStreetMap)
// Point on a shorter alternative route (lowest-energy goal): a coordinate taken from the provider's route, not a place.
const isRouteVia = (p) => typeof p.placeId === 'string' && p.placeId.startsWith('energy-via:');
const sourceOf = (p) => (!p.placeId ? 'user' : isOsm(p) ? 'provider' : maps.name === 'mock' ? 'simulated' : 'provider');
const providerOf = (p) => (!p.placeId ? null : isOsm(p) ? 'openstreetmap' : isRouteVia(p) ? 'route' : maps.name);
// Privacy: a start point that is the user's own position (no placeId) is stored rounded to ~100 m,
// so trip history is not a precise location history. Verified places keep their exact coordinates.
const round3 = (v) => Math.round(v * 1000) / 1000;
const storedPoint = (s) => (s.kind === 'origin' && !s.placeId ? { ...s, lat: round3(s.lat), lng: round3(s.lng) } : s);

/** Compute a route through the provider and attach the deterministic feasibility check. */
export async function planRoute({ origin, destination, waypoints = [], departAt, arriveBy, avoidTolls, avoidHighways = false, utcOffsetMin = 0 }) {
  const route = await maps.computeRoute({ origin, destination, waypoints, departAt, avoidTolls, avoidHighways });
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
  ].map(storedPoint);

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
        [trip.id, i, s.kind, s.category ?? null, s.label, s.address ?? null, providerOf(s),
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

/**
 * Change a saved trip (e.g. a stop added during navigation) as a NEW REVISION: the route is recomputed from
 * the current position, the stops ahead are replaced, trips.version goes up by one and the full plan is
 * kept in trip_revisions. `expectedVersion` (optimistic concurrency) stops a stale plan from overwriting a
 * newer one; the HTTP layer adds an Idempotency-Key so a double tap cannot create two revisions.
 * The current position is used for routing only and is not stored as a stop.
 */
export async function reviseTrip(user, tripId, expectedVersion, body, { author = 'user', reason = 'Plan changed' } = {}) {
  const { route, feasibility } = await planRoute(body);
  const ahead = [
    ...body.waypoints.map((w) => ({ ...w, kind: 'waypoint' })),
    { ...body.destination, kind: 'destination' },
  ];
  return withTx(async (c) => {
    const { rows: [cur] } = await c.query('SELECT id, version FROM trips WHERE id=$1 AND user_id=$2 FOR UPDATE', [tripId, user.id]);
    if (!cur) throw notFound('Trip not found');
    if (cur.version !== expectedVersion) throw conflict('This trip was changed in the meantime. Please ask for the change again.');
    const version = cur.version + 1;
    await c.query(
      `UPDATE trips SET route_provider=$3, route_polyline=$4, distance_m=$5, duration_s=$6, route_computed_at=now(),
              feasibility=$7, arrive_by=$8, objective=$9, version=$10
        WHERE id=$1 AND user_id=$2`,
      [tripId, user.id, route.provider, route.polyline, route.distanceM, route.durationS, feasibility, body.arriveBy ?? null, body.objective, version],
    );
    // Keep the original start; replace everything ahead (stops already passed live on in the earlier revision).
    await c.query(`DELETE FROM stops WHERE trip_id=$1 AND kind <> 'origin'`, [tripId]);
    for (const [i, s] of ahead.entries()) {
      await c.query(
        `INSERT INTO stops (trip_id, seq, kind, category, label, address, provider, provider_place_id, lat, lng, source, dwell_s)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [tripId, i + 1, s.kind, s.category ?? null, s.label, s.address ?? null, providerOf(s),
          s.placeId ?? null, s.lat, s.lng, sourceOf(s), (s.dwellMin ?? 0) * 60],
      );
    }
    await c.query(
      `INSERT INTO trip_revisions (trip_id, version, author, reason, plan, confirmed) VALUES ($1, $2, $3, $4, $5, true)`,
      [tripId, version, author, reason, { from: 'current position (not stored)', stops: ahead, objective: body.objective, arriveBy: body.arriveBy ?? null }],
    );
    return { ...(await getTrip(user, tripId, c)), route, feasibility };
  });
}

export async function listRevisions(user, tripId) {
  await getTrip(user, tripId); // ownership check (404 for someone else's trip)
  const { rows } = await query('SELECT version, author, reason, plan, confirmed, created_at FROM trip_revisions WHERE trip_id=$1 ORDER BY version', [tripId]);
  return rows;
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
