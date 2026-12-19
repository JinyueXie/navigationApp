// Checks the CONFIGURED maps provider end to end (use it after setting MAPS_PROVIDER=google).
// Usage (from server/):  npm run maps:check  [-- "destination" "start address"]
import { maps } from '../src/adapters/maps/index.js';

const dest = process.argv[2] ?? "Avalon Mall, St. John's, NL";
const start = process.argv[3] ?? "Memorial University, St. John's, NL";
console.log(`Provider: ${maps.name}\n`);
try {
  const [from] = await maps.geocode(start);
  const [to] = await maps.geocode(dest, from);
  if (!from || !to) { console.log('Geocoding found nothing for', !from ? start : dest); process.exit(1); }
  console.log(`Start: ${from.name} — ${from.address}  [${from.source}]`);
  console.log(`Dest:  ${to.name} — ${to.address}  [${to.source}]`);
  const gas = await maps.searchNearby({ category: 'gas_station', near: from, radiusM: 5000, limit: 3 });
  console.log(`\nGas stations near start: ${gas.map((g) => `${g.name} (${(g.distanceM / 1000).toFixed(1)} km)`).join(', ') || 'none'}`);
  const route = await maps.computeRoute({ origin: from, destination: to, waypoints: gas.slice(0, 1) });
  console.log(`\nRoute via ${gas[0]?.name ?? 'no stop'}: ${(route.distanceM / 1000).toFixed(1)} km, ${Math.round(route.durationS / 60)} min${route.trafficAware ? ' (traffic-aware)' : ''}, ${route.legs.length} legs  [${route.source}]`);
  console.log('\n✅ Maps provider works.');
} catch (e) {
  console.error('❌', e.message, e.details ?? '');
  process.exit(1);
}
