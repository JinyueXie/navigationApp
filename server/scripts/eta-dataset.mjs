// Exports the simulated ETA dataset and the fitted model table (reproducible: fixed seed).
// Usage (from server/): npm run eta:dataset
import fs from 'node:fs';
import { simulateTrips, fit, MODEL_LABEL } from '../src/services/etaModel.js';
const trips = simulateTrips();
fs.mkdirSync('data', { recursive: true });
fs.writeFileSync('data/eta_simulated_trips.csv', 'hour,provider_s,actual_s\n' + trips.map((t) => `${t.hour},${t.providerS},${t.actualS}`).join('\n'));
const table = fit(trips);
console.log(MODEL_LABEL + '\n\nhour  n    p10    p50    p90   pattern');
table.forEach((b) => console.log(`${String(b.hour).padStart(2)}  ${String(b.n).padStart(4)}  ${b.p10.toFixed(3)}  ${b.p50.toFixed(3)}  ${b.p90.toFixed(3)}  ${b.label}`));
console.log('\nWrote data/eta_simulated_trips.csv');
