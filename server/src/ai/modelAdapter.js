// Model adapter abstraction. The orchestrator (Day 2) depends on this interface only,
// so the provider can be swapped (OpenAI, local model, a scripted mock for tests).
//
//   chat({ messages, tools, signal }) -> { message, toolCalls[], usage:{input,output}, model, latencyMs }
//
import OpenAI from 'openai';
import { config } from '../config/index.js';

export class ModelTimeoutError extends Error {
  constructor(ms) { super(`Model did not respond within ${ms} ms`); this.code = 'MODEL_TIMEOUT'; }
}
export class ModelUnavailableError extends Error {
  constructor(msg) { super(msg); this.code = 'MODEL_UNAVAILABLE'; }
}

export function createOpenAIAdapter({ apiKey, model, timeoutMs }) {
  // SDK retries disabled: retries are bounded and controlled by the orchestrator.
  const client = new OpenAI({ apiKey, maxRetries: 0, timeout: timeoutMs });

  return {
    name: 'openai',
    model,
    async chat({ messages, tools, temperature = 0 }) {
      const started = Date.now();
      try {
        const res = await client.chat.completions.create({
          model,
          messages,
          temperature,                    // deterministic-leaning planning
          ...(tools?.length ? { tools, tool_choice: 'auto', parallel_tool_calls: false } : {}),
        });
        const msg = res.choices[0].message;
        return {
          message: msg,
          toolCalls: (msg.tool_calls ?? []).map((t) => ({ id: t.id, name: t.function.name, rawArgs: t.function.arguments })),
          usage: { input: res.usage?.prompt_tokens ?? 0, output: res.usage?.completion_tokens ?? 0 },
          model: res.model,
          latencyMs: Date.now() - started,
        };
      } catch (e) {
        if (e?.name === 'APIConnectionTimeoutError' || e?.code === 'ETIMEDOUT') throw new ModelTimeoutError(timeoutMs);
        throw new ModelUnavailableError(e?.message ?? 'Model call failed');
      }
    },
  };
}

/**
 * Scripted adapter for tests and the eval suite (reproducible, no network, no cost).
 * Each queued item is one model turn:
 *   { tool: 'geocode_place', args: {...} }      -> one tool call
 *   { tools: [{tool, args}, ...] }              -> several tool calls
 *   { content: 'text' }                         -> plain reply
 *   'TIMEOUT' | 'HANG' | 'ERROR'                -> failure modes
 *   (messages) => item                          -> computed from the conversation so far
 */
export function createScriptedAdapter(responses = []) {
  const queue = [...responses];
  let n = 0;
  const adapter = {
    name: 'scripted',
    model: 'scripted-v1',
    calls: [],
    async chat({ messages }) {
      adapter.calls.push(messages);
      let next = queue.shift();
      if (typeof next === 'function') next = next(messages);
      if (!next) throw new ModelUnavailableError('Scripted adapter exhausted');
      if (next === 'TIMEOUT') throw new ModelTimeoutError(config.AI_TIMEOUT_MS);
      if (next === 'HANG') return new Promise(() => {});
      if (next === 'ERROR') throw new ModelUnavailableError('Scripted model error');
      const list = next.tools ?? (next.tool ? [{ tool: next.tool, args: next.args, raw: next.raw }] : []);
      const toolCalls = list.map((t) => ({ id: `call_${++n}`, name: t.tool, rawArgs: t.raw ?? JSON.stringify(t.args ?? {}) }));
      const message = toolCalls.length
        ? { role: 'assistant', content: null, tool_calls: toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.rawArgs } })) }
        : { role: 'assistant', content: next.content ?? '' };
      return { message, toolCalls, usage: { input: 100, output: 20 }, model: 'scripted-v1', latencyMs: 1 };
    },
  };
  return adapter;
}

export const model = config.OPENAI_API_KEY && config.OPENAI_MODEL
  ? createOpenAIAdapter({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL, timeoutMs: config.AI_TIMEOUT_MS })
  : null; // null => AI disabled, app falls back to manual address entry
