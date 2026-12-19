// Persistence hooks for agent observability (agent_runs, tool_calls).
// Everything written here is already redacted by the orchestrator.
import crypto from 'node:crypto';
import { query } from '../db/pool.js';

const PRICE_IN = Number(process.env.OPENAI_PRICE_INPUT_PER_1M ?? 0);   // USD per 1M input tokens (optional)
const PRICE_OUT = Number(process.env.OPENAI_PRICE_OUTPUT_PER_1M ?? 0); // USD per 1M output tokens (optional)
export const estimateCost = ({ input, output }) => (input * PRICE_IN + output * PRICE_OUT) / 1e6;

export function dbLogger({ userId, traceId = crypto.randomUUID() }) {
  return {
    async startRun({ model, promptVersion, request }) {
      const { rows } = await query(
        'INSERT INTO agent_runs (trace_id, user_id, model, prompt_version, request_redacted) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [traceId, userId, model, promptVersion, request?.slice(0, 1000) ?? null],
      );
      return rows[0].id;
    },
    async toolCall(runId, { step, tool, args, status, attempt, latencyMs, error }) {
      if (!runId) return;
      await query(
        'INSERT INTO tool_calls (run_id, step, tool_name, args_redacted, status, attempt, latency_ms, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [runId, step, tool.slice(0, 80), JSON.stringify(args ?? null), status, Math.max(1, attempt ?? 1), latencyMs, error?.slice(0, 500) ?? null],
      );
    },
    async finishRun(runId, { status, steps, usage, latencyMs, errorCode }) {
      if (!runId) return;
      const dbStatus = status === 'clarify' ? 'needs_clarification' : status === 'proposed' ? 'succeeded' : status === 'fallback' ? (errorCode === 'MODEL_TIMEOUT' ? 'timeout' : 'fallback') : 'failed';
      await query(
        `UPDATE agent_runs SET status=$2, steps=$3, input_tokens=$4, output_tokens=$5, cost_usd=$6, latency_ms=$7, error_code=$8, finished_at=now() WHERE id=$1`,
        [runId, dbStatus, steps, usage.input, usage.output, estimateCost(usage), latencyMs, errorCode],
      );
    },
  };
}
