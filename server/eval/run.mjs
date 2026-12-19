// CLI:  npm run eval            -> scripted mode (free, deterministic)
//       npm run eval:openai     -> real model from server/.env (costs a few cents)
// Options: --db (also store results in eval_events), --only C05,C10
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cases as allCases } from './cases.js';
import { runSuite, renderMarkdown } from './runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.resolve(here, '../../docs/eval');
fs.mkdirSync(docsDir, { recursive: true });

const args = process.argv.slice(2);
const mode = args.includes('--openai') ? 'openai' : 'scripted';
const only = args.find((a) => a.startsWith('--only='))?.split('=')[1]?.split(',');
const cases = only ? allCases.filter((c) => only.includes(c.id)) : allCases;

let model = null;
if (mode === 'openai') {
  ({ model } = await import('../src/ai/modelAdapter.js'));
  if (!model) { console.error('Set OPENAI_API_KEY and OPENAI_MODEL in server/.env'); process.exit(1); }
}
const price = { in: Number(process.env.OPENAI_PRICE_INPUT_PER_1M ?? 0), out: Number(process.env.OPENAI_PRICE_OUTPUT_PER_1M ?? 0) };
if (mode === 'scripted') { price.in = 0; price.out = 0; }

console.log(`Running ${cases.length} cases in ${mode} mode${model ? ` (${model.model})` : ''}…`);
const run = await runSuite(cases, { mode, model, price });
for (const r of run.results) console.log(`${r.passed ? 'PASS' : 'FAIL'}  ${r.id}  ${r.title.padEnd(42)} ${String(r.latencyMs).padStart(6)} ms  ${r.actual}${r.failures.length ? `\n        -> ${r.failures.join('; ')}` : ''}`);
console.log('\nMetrics:', run.metrics);

fs.writeFileSync(path.join(docsDir, `results-${mode}.json`), JSON.stringify(run, null, 2));

// Combined report from every mode that has been run.
const runs = ['scripted', 'openai'].map((m) => path.join(docsDir, `results-${m}.json`)).filter(fs.existsSync).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
let gitSha = null;
try { gitSha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* not a git checkout */ }
fs.writeFileSync(path.resolve(here, '../../docs/EVAL_RESULTS.md'), renderMarkdown(runs, { gitSha }));
console.log('\nWrote docs/EVAL_RESULTS.md');

if (args.includes('--db')) {
  const { query, pool } = await import('../src/db/pool.js');
  for (const r of run.results) {
    await query(
      `INSERT INTO eval_events (suite, case_id, git_sha, model, prompt_version, passed, expected, actual, latency_ms, cost_usd, tool_call_correct, clarification_ok)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [mode, r.id, gitSha, run.model, run.promptVersion, r.passed, JSON.stringify({ expected: r.expected }), JSON.stringify({ actual: r.actual, failures: r.failures, trace: r.trace }), r.latencyMs, r.costUsd, r.badCalls === 0, r.clarificationCorrect],
    );
  }
  await pool.end();
  console.log(`Stored ${run.results.length} rows in eval_events`);
}
process.exit(run.metrics.passed === run.metrics.cases ? 0 : 1);
