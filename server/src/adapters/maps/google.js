// Google Maps Platform adapter. All provider-specific logic stays in this file.
// Uses: Geocoding API, Places API (New), Routes API (computeRoutes).
import { upstream } from '../../lib/errors.js';
import { haversine } from '../../lib/geo.js';

const TIMEOUT_MS = 6000;
// Google fuel types -> app fuel types
const FUEL = { REGULAR_UNLEADED: 'regular', MIDGRADE: 'midgrade', PREMIUM: 'premium', SP91: 'regular', SP95: 'premium', SP98: 'premium', DIESEL: 'diesel', TRUCK_DIESEL: 'diesel', E85: 'e85', LPG: 'lpg' };

// Primary place types (Places API (New), table A) that count as each stop category.
export const PRIMARY_TYPES = {
  gas_station: ['gas_station'],
  cafe: ['cafe', 'coffee_shop'],
  pharmacy: ['pharmacy', 'drugstore'],
  grocery_store: ['grocery_store', 'supermarket'],
  restaurant: ['restaurant'],
  parking: ['parking'],
  shopping_mall: ['shopping_mall'],
  electric_vehicle_charging_station: ['electric_vehicle_charging_station'],
};

export function createGoogleAdapter({ apiKey }) {
  async function call(url, { method = 'GET', body, fieldMask } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (fieldMask) headers['X-Goog-FieldMask'] = fieldMask;
    if (!url.includes('key=')) headers['X-Goog-Api-Key'] = apiKey;
    let res;
    try {
      res = await fetch(url, {
        method, headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw upstream('Maps provider unreachable', { reason: e.name });
    }
    if (!res.ok) throw upstream(`Maps provider error (${res.status})`);
    return res.json();
  }

  const toPlace = (p) => ({
    provider: 'google',
    placeId: p.id,
    name: p.displayName?.text ?? p.formattedAddress,
    address: p.formattedAddress ?? null,
    lat: p.location.latitude,
    lng: p.location.longitude,
    types: p.types ?? [],
    description: p.editorialSummary?.text ?? null, // UNTRUSTED text
    accessibility: p.accessibilityOptions ?? null,
    openingHours: p.regularOpeningHours?.periods ? { periods: p.regularOpeningHours.periods } : null,
    fuelTypes: p.fuelOptions?.fuelPrices ? [...new Set(p.fuelOptions.fuelPrices.map((f) => FUEL[f.type]).filter(Boolean))] : null,
    evConnectors: p.evChargeOptions?.connectorAggregation ? p.evChargeOptions.connectorAggregation.map((c) => String(c.type).replace('EV_CONNECTOR_TYPE_', '').toLowerCase()) : null,
    source: 'provider',
  });

  const PLACE_FIELDS = 'places.id,places.displayName,places.formattedAddress,places.location,places.types,places.editorialSummary,places.accessibilityOptions,places.regularOpeningHours,places.fuelOptions,places.evChargeOptions';

  return {
    name: 'google',

    async geocode(text, near) {
      // Text Search handles both addresses and POI names ("Avalon Mall").
      const body = { textQuery: text, pageSize: 5 };
      if (near) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 50000 } };
      const data = await call('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body, fieldMask: PLACE_FIELDS });
      return (data.places ?? []).map(toPlace);
    },

    async searchNearby({ category, near, radiusM = 5000, limit = 5 }) {
      // Match what the place mainly IS (its primary type): "includedTypes" also matches secondary types, which
      // returned e.g. a marketing office tagged "cafe" as a coffee stop. Close synonyms are included; only if
      // nothing is found does it fall back to the broader secondary-type match.
      const base = {
        maxResultCount: limit,
        // Nearest first. Google's default (POPULARITY) returns a popular store anywhere in the circle,
        // which hides the one that is actually on the way.
        rankPreference: 'DISTANCE',
        locationRestriction: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: radiusM } },
      };
      const search = (types) => call('https://places.googleapis.com/v1/places:searchNearby', { method: 'POST', body: { ...base, ...types }, fieldMask: PLACE_FIELDS });
      let data = null;
      try { data = await search({ includedPrimaryTypes: PRIMARY_TYPES[category] ?? [category] }); } catch { data = null; }
      if (!data?.places?.length) data = await search({ includedTypes: [category] });
      return (data.places ?? []).map(toPlace)
        .map((p) => ({ ...p, distanceM: Math.round(haversine(near, p)) }))
        .sort((a, b) => a.distanceM - b.distanceM);
    },

    async computeRoute({ origin, destination, waypoints = [], departAt, avoidTolls = false, avoidHighways = false, alternatives = false }) {
      // Use Google's placeId only for Google places; everything else (current location, typed points) by coordinates.
      const wp = (p) => (p.placeId && p.provider === 'google' ? { placeId: p.placeId } : { location: { latLng: { latitude: p.lat, longitude: p.lng } } });
      const body = {
        origin: wp(origin),
        destination: wp(destination),
        intermediates: waypoints.map(wp),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        routeModifiers: { avoidTolls, avoidHighways },
        units: 'METRIC',
      };
      if (departAt && new Date(departAt) > new Date()) body.departureTime = new Date(departAt).toISOString();
      // Alternative routes (Google allows them only without intermediate stops); same request, same price.
      if (alternatives && !waypoints.length) body.computeAlternativeRoutes = true;
      const data = await call('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST', body,
        fieldMask: 'routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters',
      });
      const r = data.routes?.[0];
      if (!r) throw upstream('No route found between these points');
      const secs = (s) => parseInt(String(s ?? '0').replace('s', ''), 10);
      // Google omits zero values (proto3 JSON): a 0 m route or leg (e.g. a round trip's direct "start = end" baseline,
      // or a stop at the start point) has no distanceMeters field. That is 0, not malformed data.
      const metres = (m) => (m == null ? 0 : m);
      const others = (data.routes ?? []).slice(1).filter((a) => a?.polyline?.encodedPolyline)
        .map((a) => ({ distanceM: metres(a.distanceMeters), durationS: secs(a.duration), polyline: a.polyline.encodedPolyline }));
      return {
        ...(alternatives ? { alternatives: others } : {}),
        provider: 'google',
        source: 'provider',
        trafficAware: true,
        distanceM: metres(r.distanceMeters),
        durationS: secs(r.duration),
        staticDurationS: secs(r.staticDuration),
        polyline: r.polyline.encodedPolyline,
        legs: (r.legs ?? []).map((l) => ({ distanceM: metres(l.distanceMeters), durationS: secs(l.duration) })),
      };
    },
  };
}
