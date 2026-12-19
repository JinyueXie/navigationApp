// Maps adapter factory. The rest of the app only sees this interface:
//   geocode(text, near?)                         -> Place[]
//   searchNearby({category, near, radiusM, limit}) -> Place[]
//   computeRoute({origin, destination, waypoints, departAt, avoidTolls}) -> Route
// Place = { provider, placeId, name, address, lat, lng, types, description, accessibility, source }
// Route = { provider, source, trafficAware, distanceM, durationS, polyline, legs[] }
import { config } from '../../config/index.js';
import { createGoogleAdapter } from './google.js';
import { createMockAdapter } from './mock.js';

export const maps = config.MAPS_PROVIDER === 'google'
  ? createGoogleAdapter({ apiKey: config.GOOGLE_MAPS_API_KEY })
  : createMockAdapter();

// Categories the app (and later the AI) is allowed to search for.
export const ALLOWED_CATEGORIES = ['gas_station', 'electric_vehicle_charging_station', 'cafe', 'pharmacy', 'restaurant', 'parking', 'shopping_mall', 'grocery_store'];
