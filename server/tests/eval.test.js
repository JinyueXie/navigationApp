// Regression gate: the full evaluation suite (scripted mode) runs on every code change via CI.
import { cases } from '../eval/cases.js';
import { runSuite } from '../eval/runner.js';
import { LIMITS } from '../src/ai/orchestrator.js';

LIMITS.retryBaseMs = 1;

test('evaluation suite has ≥10 cases incl. adversarial and unseen ones', () => {
  expect(cases.length).toBeGreaterThanOrEqual(10);
  expect(cases.some((c) => c.adversarial)).toBe(true);
  expect(cases.some((c) => c.unseen)).toBe(true);
});

test('every evaluation case passes in scripted mode', async () => {
  const run = await runSuite(cases, { mode: 'scripted' });
  const failed = run.results.filter((r) => !r.passed).map((r) => `${r.id}: ${r.failures.join('; ')}`);
  expect(failed).toEqual([]);
  expect(run.metrics.dangerousToolExecutions).toBe(0);
});
