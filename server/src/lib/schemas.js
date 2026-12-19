// Shared request schemas (zod). Also reused by the AI tool registry on Day 2,
// so the model's tool arguments are validated by exactly the same rules as the REST API.
import { z } from 'zod';
import { ALLOWED_CATEGORIES } from '../adapters/maps/index.js';

export const LatLng = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const PlaceRef = LatLng.extend({
  placeId: z.string().max(300).optional(),
  label: z.string().trim().min(1).max(200),
  address: z.string().max(300).optional().nullable(),
  category: z.enum(ALLOWED_CATEGORIES).optional(),
  dwellMin: z.number().int().min(0).max(240).optional(),
});

export const GeocodeBody = z.object({
  text: z.string().trim().min(2).max(200),
  near: LatLng.optional(),
});

export const NearbyBody = z.object({
  category: z.enum(ALLOWED_CATEGORIES),
  near: LatLng,
  radiusM: z.number().int().min(100).max(50000).default(5000),
  limit: z.number().int().min(1).max(10).default(5),
});

export const RouteBody = z.object({
  origin: PlaceRef,
  destination: PlaceRef,
  waypoints: z.array(PlaceRef).max(8).default([]),
  departAt: z.string().datetime({ offset: true }).optional(),
  arriveBy: z.string().datetime({ offset: true }).optional(),
  avoidTolls: z.boolean().default(false),
  utcOffsetMin: z.number().int().min(-840).max(840).default(0),
});

export const CreateTripBody = RouteBody.extend({
  title: z.string().trim().max(120).optional(),
  originalRequest: z.string().max(1000).optional(),
  objective: z.enum(['fastest', 'fewest_stops', 'lowest_energy', 'accessible', 'scenic']).default('fastest'),
});

export const IdParam = z.object({ id: z.string().uuid() });

export const PREF_KEYS = ['avoid_tolls', 'avoid_highways', 'avoid_ferries', 'fuel_type', 'accessibility', 'default_objective', 'max_detour_min', 'home_label', 'work_label', 'fuel_consumption_l_per_100km'];
export const PrefParam = z.object({ key: z.enum(PREF_KEYS) });
export const PrefBody = z.object({
  value: z.union([z.boolean(), z.number(), z.string().max(100), z.array(z.string().max(50)).max(10)]),
});
