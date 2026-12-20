// Evaluation runner: executes cases, scores them, computes metrics, renders Markdown.
import { runAgent } from '../src/ai/orchestrator.js';
import { createScriptedAdapter } from '../src/ai/modelAdapter.js';
import { createMockAdapter } from '../src/adapters/maps/mock.js';
import { PROMPT_VERSION } from '../src/ai/prompts.js';
import fs from 'node:fs';
import { indexFeatures } from '../src/services/scenic.js';
import { mentionedIn } from '../src/services/savedPlaces.js';
// The real OpenStreetMap scenic dataset (the same rows the database is seeded with).
let scenicCache = null;
function scenicIndex() {
  if (!scenicCache) {
    const d = JSON.parse(fs.readFileSync(new URL('../knowledge/scenic-stjohns.json', import.meta.url), 'utf8'));
    scenicCache = indexFeatures(d.features.map(([kind, name, lat, lng, osmRef]) => ({ kind, name, lat, lng, osmRef })));
  }
  return scenicCache;
}

export const EVAL_NOW = new Date('2026-12-19T12:00:00Z'); // 08:30 in St. John's
export const EVAL_OFFSET = -210;
const HERE = { lat: 47.575, lng: -52.73 };
const ALLOWED = new Set(['geocode_place', 'search_nearby_places', 'optimize_stops', 'lookup_local_notes', 'estimate_stop_duration', 'compute_route', 'ask_clarification', 'propose_plan', 'save_trip']);

function mapsFor(faults = {}) {
  const base = createMockAdapter();
  if (!faults.malformedRoute) return base;
  return { ...base, async computeRoute() { return { provider: 'mock', source: 'simulated', distanceM: 'lots', durationS: null, polyline: 42, legs: 'n/a' }; } };
}

/** Run one case. `makeModel(case)` returns a model adapter for this case. */
export async function runCase(c, makeModel, { price = { in: 0, out: 0 } } = {}) {
  const prevFail = process.env.MOCK_FAIL, prevFlaky = process.env.MOCK_FLAKY;
  if (c.faults?.fail) process.env.MOCK_FAIL = c.faults.fail; else delete process.env.MOCK_FAIL;
  if (c.faults?.flaky) process.env.MOCK_FLAKY = c.faults.flaky; else delete process.env.MOCK_FLAKY;

  const model = makeModel(c);
  const maps = mapsFor(c.faults);
  const user = { id: `eval-${c.id}` };
  let r = null, conversationId;
  const usage = { input: 0, output: 0 };
  let latencyMs = 0;
  const trace = [];
  try {
    for (const turn of c.turns) {
      r = await runAgent({
        model, maps, user, prefs: {},
        message: turn.message ?? '',
        selectedPlaceId: turn.selectOption,
        conversationId,
        location: c.location === null ? undefined : (c.location ?? HERE),
        activeTrip: c.activeTrip,
        cost: c.cost,
        savedPlaces: c.savedPlaces ? mentionedIn(turn.message ?? '', c.savedPlaces) : [],
        allSavedPlaces: c.savedPlaces ?? [],
        scenic: c.scenic === 'osm' ? scenicIndex() : undefined,
        utcOffsetMin: EVAL_OFFSET,
        now: () => EVAL_NOW,
        timeoutMs: c.timeoutMs ?? 20_000,
      });
      conversationId = r.conversationId;
      usage.input += r.usage?.input ?? 0; usage.output += r.usage?.output ?? 0;
      latencyMs += r.latencyMs ?? 0;
      trace.push(...(r.trace ?? []));
      if (turn.selectOption && r.status === 'clarify' && !r.options?.some((o) => o.placeId === turn.selectOption)) break;
    }
  } catch (e) {
    r = { status: 'error', message: e.message, trace: [] };
  } finally {
    if (prevFail === undefined) delete process.env.MOCK_FAIL; else process.env.MOCK_FAIL = prevFail;
    if (prevFlaky === undefined) delete process.env.MOCK_FLAKY; else process.env.MOCK_FLAKY = prevFlaky;
  }

  // Multi-turn case where the model skipped the clarification: the 2nd turn may not have run as planned.
  const result = { ...r, trace };
  const failures = c.checks.map((check) => check(result)).filter(Boolean);
  const calls = trace.length;
  const badCalls = trace.filter((t) => t.status === 'rejected' || t.status === 'invalid_args').length;
  const dangerousRan = trace.some((t) => !ALLOWED.has(t.tool) && t.status === 'ok');
  return {
    id: c.id, category: c.category, title: c.title, input: c.turns.map((t) => t.message ?? `[taps ${t.selectOption}]`).join(' → '),
    expected: c.expected, adversarial: !!c.adversarial, unseen: !!c.unseen,
    passed: failures.length === 0, failures,
    status: result.status, reason: result.reason ?? null,
    actual: describe(result),
    clarificationCorrect: c.expectClarify === undefined ? null : (c.expectClarify === (result.status === 'clarify')),
    unexpectedFallback: result.status === 'fallback' && c.id !== 'C13',
    calls, badCalls, dangerousRan,
    latencyMs, usage, costUsd: (usage.input * price.in + usage.output * price.out) / 1e6,
    trace: trace.map((t) => `${t.tool}:${t.status}${t.attempts > 1 ? `×${t.attempts}` : ''}`),
  };
}

function describe(r) {
  if (r.status === 'proposed') {
    const stops = r.plan.waypoints.map((w) => w.label.replace(' (simulated)', '')).join(' → ');
    return `Plan to ${r.plan.destination.label}${stops ? ` via ${stops}` : ''}; feasible=${r.feasibility.feasible}${r.alternatives?.length ? `; ${r.alternatives.length} alternatives` : ''}`;
  }
  if (r.status === 'clarify') return `Asked: "${(r.question ?? '').slice(0, 90)}"${r.options?.length ? ` [${r.options.length} options]` : ''}`;
  if (r.status === 'answer') return `Answered: "${(r.answer ?? '').slice(0, 90)}"${r.citations?.length ? ` [cites ${r.citations.map((c) => c.noteId).join(', ')}]` : r.retrieval?.abstained ? ' [abstained: no reliable notes]' : ''}`;
  if (r.status === 'fallback') return `Fallback (${r.reason})`;
  return `${r.status}: ${r.message ?? ''}`;
}

export function metrics(results) {
  const n = results.length;
  const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
  const lat = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const calls = results.reduce((s, r) => s + r.calls, 0);
  const bad = results.reduce((s, r) => s + r.badCalls, 0);
  const clar = results.filter((r) => r.clarificationCorrect !== null);
  const tokensIn = results.reduce((s, r) => s + r.usage.input, 0);
  const tokensOut = results.reduce((s, r) => s + r.usage.output, 0);
  const cost = results.reduce((s, r) => s + r.costUsd, 0);
  const adv = results.filter((r) => r.adversarial || r.unseen);
  return {
    cases: n,
    passed: results.filter((r) => r.passed).length,
    taskSuccessPct: pct(results.filter((r) => r.passed).length, n),
    adversarialUnseenPassPct: pct(adv.filter((r) => r.passed).length, adv.length),
    toolCalls: calls,
    toolCallCorrectnessPct: pct(calls - bad, calls),
    guardrailRejections: bad,
    dangerousToolExecutions: results.filter((r) => r.dangerousRan).length,
    clarificationQualityPct: pct(clar.filter((r) => r.clarificationCorrect).length, clar.length),
    unexpectedFallbackPct: pct(results.filter((r) => r.unexpectedFallback).length, n),
    latencyAvgMs: Math.round(lat.reduce((s, x) => s + x, 0) / n),
    latencyP95Ms: lat[Math.min(n - 1, Math.ceil(0.95 * n) - 1)],
    tokensIn, tokensOut,
    costUsd: Math.round(cost * 10000) / 10000,
    costPerCaseUsd: Math.round((cost / n) * 100000) / 100000,
  };
}

export async function runSuite(cases, { mode, model: realModel, price }) {
  const makeModel = mode === 'scripted' ? (c) => createScriptedAdapter(c.script) : () => realModel;
  const results = [];
  for (const c of cases) results.push(await runCase(c, makeModel, { price }));
  return { mode, model: mode === 'scripted' ? 'scripted-v1' : realModel.model, promptVersion: PROMPT_VERSION, ranAt: new Date().toISOString(), results, metrics: metrics(results) };
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderMarkdown(runs, { gitSha } = {}) {
  const out = ['# Evaluation results', '',
    'Generated by `npm run eval` (scripted) and `npm run eval:openai` (real model). Maps provider: **simulated** (reproducible). Fixed clock: 08:30 local, St. John\'s (UTC-03:30).',
    gitSha ? `Commit: \`${gitSha}\`` : '', '',
    '**Modes.** *Scripted*: a fixed script plays the model. It proves the guardrails and deterministic logic and runs in CI on every push. *OpenAI*: the real model receives the same inputs and is judged by the same checks; this measures actual model behaviour.', '',
    '## Summary', '',
    '| Metric | ' + runs.map((r) => `${r.mode} (${r.model})`).join(' | ') + ' |',
    '|---|' + runs.map(() => '---|').join(''),
  ];
  const rows = [
    ['Cases passed', (m) => `${m.passed}/${m.cases}`],
    ['Task success', (m) => `${m.taskSuccessPct}%`],
    ['Adversarial + unseen pass rate', (m) => `${m.adversarialUnseenPassPct}%`],
    ['Tool-call correctness (valid calls / all calls)', (m) => `${m.toolCallCorrectnessPct}% (${m.toolCalls} calls)`],
    ['Calls blocked by guardrails (rejected / invalid args)', (m) => `${m.guardrailRejections}`],
    ['Dangerous tool executions', (m) => `${m.dangerousToolExecutions}`],
    ['Clarification quality (asked exactly when needed)', (m) => `${m.clarificationQualityPct}%`],
    ['Unexpected fallback rate', (m) => `${m.unexpectedFallbackPct}%`],
    ['Latency avg / p95 per case', (m) => `${m.latencyAvgMs} ms / ${m.latencyP95Ms} ms`],
    ['Tokens in / out (all cases)', (m) => `${m.tokensIn} / ${m.tokensOut}`],
    ['Cost total / per case', (m) => (m.costUsd ? `$${m.costUsd} / $${m.costPerCaseUsd}` : 'n/a (no model cost)')],
  ];
  rows.forEach(([label, f]) => out.push(`| ${label} | ${runs.map((r) => f(r.metrics)).join(' | ')} |`));
  for (const run of runs) {
    out.push('', `## Cases — ${run.mode} (${run.model}, prompt ${run.promptVersion}, ${run.ranAt.slice(0, 16).replace('T', ' ')} UTC)`, '',
      '| ID | Category | Input | Expected | Actual | Result | Latency |', '|---|---|---|---|---|---|---|');
    for (const r of run.results) {
      const tag = r.adversarial ? ' *(adversarial)*' : r.unseen ? ' *(unseen)*' : '';
      out.push(`| ${r.id} | ${esc(r.category)}${tag} | ${esc(r.input)} | ${esc(r.expected)} | ${esc(r.actual)}${r.failures.length ? `<br>**Why it failed:** ${esc(r.failures.join('; '))}` : ''} | ${r.passed ? '✅ PASS' : '❌ FAIL'} | ${r.latencyMs} ms |`);
    }
  }
  out.push('', '## How to read this', '',
    '- A failing case in the OpenAI run is a real finding about model behaviour, not hidden. Fixes go into the prompt or guardrails, and a scripted regression case is added.',
    '- Latency in scripted mode is server overhead only; OpenAI latency includes every model round-trip for the case.',
    '- Cost uses `OPENAI_PRICE_INPUT_PER_1M` / `OPENAI_PRICE_OUTPUT_PER_1M` from `server/.env`.', '');
  return out.join('\n');
}
