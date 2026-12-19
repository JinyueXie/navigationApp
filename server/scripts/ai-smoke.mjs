// Real-model smoke test: runs the planner once against OpenAI with SIMULATED maps.
// Usage (from server/):  npm run ai:smoke  [-- "your request"]
import { runAgent } from '../src/ai/orchestrator.js';
import { model } from '../src/ai/modelAdapter.js';
import { createMockAdapter } from '../src/adapters/maps/mock.js';

if (!model) { console.error('Set OPENAI_API_KEY and OPENAI_MODEL in server/.env first.'); process.exit(1); }
const message = process.argv[2] ?? 'Take me to the mall and stop for gas';
const r = await runAgent({
  model, maps: createMockAdapter(), user: { id: 'smoke' }, prefs: {},
  message, location: { lat: 47.575, lng: -52.73 }, utcOffsetMin: -new Date().getTimezoneOffset(), timeoutMs: 10_000,
});
console.log(`\nRequest: ${message}\nStatus:  ${r.status}${r.reason ? ' (' + r.reason + ')' : ''}  |  ${r.latencyMs} ms  |  tokens in/out ${r.usage?.input}/${r.usage?.output}`);
console.log('Trace:'); (r.trace ?? []).forEach((t) => console.log(`  ${t.step}. ${t.tool}(${JSON.stringify(t.args ?? {})}) -> ${t.status}${t.error ? ': ' + t.error : ''}`));
if (r.status === 'clarify') console.log('Question:', r.question, '\nOptions:', (r.options ?? []).map((o) => o.name).join(' | '));
if (r.status === 'proposed') console.log('Plan:', r.summary, '\nStops:', r.plan.waypoints.map((w) => w.label).join(' -> '), '->', r.plan.destination.label, '\nFeasible:', r.feasibility.feasible, '-', r.feasibility.reason);
if (r.status === 'fallback') console.log('Message:', r.message);
process.exit(0);
