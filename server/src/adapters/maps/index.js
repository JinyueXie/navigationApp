// Maps adapter factory. The rest of the app only sees this interface:
//   geocode(text, near?)                         -> Place[]
//   searchNearby({category, near, radiusM, limit}) -> Place[]
//   computeRoute({origin, destination, waypoints, departAt, avoidTolls, avoidHighways}) -> Route
// Place = { provider, placeId, name, address, lat, lng, types, description, accessibility, source }
// Route = { provider, source, trafficAware, distanceM, durationS, polyline, legs[] }
import { config } from '../../config/index.js';
import { createGoogleAdapter } from './google.js';
import { createMockAdapter } from './mock.js';

import { resolvePlaces } from '../../lib/placeResolution.js';

const raw = config.MAPS_PROVIDER === 'google'
  ? createGoogleAdapter({ apiKey: config.GOOGLE_MAPS_API_KEY })
  : createMockAdapter();

// Every caller (AI tools and REST endpoints) gets RESOLVED places: duplicates merged, shops inside a
// mall grouped under it, entrances kept as access points (see lib/placeResolution.js).
export const maps = {
  ...raw,
  /** Full resolution with the continue/ask decision: { status, selectedPlaceId, candidates, reason, stats } */
  async resolve(text, near) { return resolvePlaces(await raw.geocode(text, near), text); },
  async geocode(text, near) { return (await maps.resolve(text, near)).candidates; },
  async searchNearby(...a) { return resolvePlaces(await raw.searchNearby(...a)).candidates; },
};

// Categories the app (and later the AI) is allowed to search for.
export const ALLOWED_CATEGORIES = ['gas_station', 'electric_vehicle_charging_station', 'cafe', 'pharmacy', 'restaurant', 'parking', 'shopping_mall', 'grocery_store'];
