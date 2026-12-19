// Merge results that are really the same location (e.g. "Avalon Mall" + shops inside it at the same spot).
import { haversine } from './geo.js';

export const SAME_PLACE_M = 60;

/** Keep the first (most relevant) place of each cluster within SAME_PLACE_M metres. */
export function dedupePlaces(list, radiusM = SAME_PLACE_M) {
  const kept = [];
  for (const p of list ?? []) {
    if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lng)) { kept.push(p); continue; }
    const dup = kept.find((k) => Number.isFinite(k?.lat) && (k.placeId === p.placeId || haversine(k, p) <= radiusM));
    if (dup) { dup.mergedCount = (dup.mergedCount ?? 1) + 1; continue; }
    kept.push({ ...p });
  }
  return kept;
}
