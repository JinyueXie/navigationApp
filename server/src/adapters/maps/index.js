// Maps adapter factory. The rest of the app only sees this interface:
//   geocode(text, near?)                         -> Place[]
//   searchNearby({category, near, radiusM, limit}) -> Place[]
//   computeRoute({origin, destination, waypoints, departAt, avoidTolls}) -> Route
// Place = { provider, placeId, name, address, lat, lng, types, description, accessibility, source }
// Route = { provider, source, trafficAware, distanceM, durationS, polyline, legs[] }
import { config } from '../../config/index.js';
import { createGoogleAdapter } from './google.js';
import { createMockAdapter } from './mock.js';

import { dedupePlaces } from '../../lib/places.js';

const raw = config.MAPS_PROVIDER === 'google'
  ? createGoogleAdapter({ apiKey: config.GOOGLE_MAPS_API_KEY })
  : createMockAdapter();

// Every caller (AI tools and REST endpoints) gets de-duplicated places: one entry per location.
export const maps = {
  ...raw,
  async geocode(...a) { return dedupePlaces(await raw.geocode(...a)); },
  async searchNearby(...a) { return dedupePlaces(await raw.searchNearby(...a)); },
};

// Categories the app (and later the AI) is allowed to search for.
export const ALLOWED_CATEGORIES = ['gas_station', 'electric_vehicle_charging_station', 'cafe', 'pharmacy', 'restaurant', 'parking', 'shopping_mall', 'grocery_store'];
