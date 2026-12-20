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

/**
 * Keyless model for browser E2E tests (AI_PROVIDER=e2e-scripted, simulated maps). Stateless: each turn is
 * decided from the conversation, so any number of browser sessions can use it at once.
 *  - "…the mall and stop for gas"  -> geocode_place("mall") -> ask_clarification (which mall?)
 *  - the user taps a mall           -> optimize_stops (gas) -> propose_plan
 *  - anything else                  -> the model is "unavailable", so the app's real fallback path runs
 */
export function createE2EModel() {
  const tail = (messages) => {
    const i = messages.map((m) => m.role).lastIndexOf('user');
    return { user: String(messages[i]?.content ?? ''), tools: messages.slice(i + 1).filter((m) => m.role === 'tool') };
  };
  const next = (messages) => {
    const { user, tools } = tail(messages);
    if (/the mall and stop for gas/i.test(user)) {
      return tools.length === 0
        ? { tool: 'geocode_place', args: { query: 'mall' } }
        : { tool: 'ask_clarification', args: { question: 'Which mall?', optionPlaceIds: ['mock-avalon-mall', 'mock-village-mall'] } };
    }
    // Mid-trip change: only when the server passed the active trip (system prompt says ACTIVE NAVIGATION).
    if (/add a pharmacy after the gas station/i.test(user) && /ACTIVE NAVIGATION|PLAN ON SCREEN/.test(String(messages[0]?.content))) {
      const gas = String(messages[0].content).match(/Remaining stops in order: .*?\(placeId ([^,)\s]+)/)?.[1];
      const dest = String(messages[0].content).match(/Destination: .*?\(placeId ([^)\s]+)\)/)?.[1];
      if (tools.length === 0) return { tool: 'search_nearby_places', args: { nearPlaceId: gas, searches: [{ category: 'pharmacy', requireAccessibleParking: false }] } };
      const pharmacy = JSON.parse(tools.at(-1).content).results?.[0]?.places?.[0]?.placeId;
      return { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: dest, arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest',
        stops: [{ placeId: gas, dwellMin: null, priority: 'must' }, { placeId: pharmacy, dwellMin: null, priority: 'must' }], summary: 'Added a pharmacy after the gas station.' } };
    }
    // Usual destination: the server resolves "home" from the user's saved places (or says none is saved).
    if (/^take me home$/i.test(user.trim())) {
      if (tools.length === 0) return { tool: 'geocode_place', args: { query: 'home' } };
      const g = JSON.parse(tools.at(-1).content);
      if (!g.selectedPlaceId) return { tool: 'ask_clarification', args: { question: 'I don\'t know where home is. What is the address?', optionPlaceIds: [] } };
      return { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: g.selectedPlaceId, stops: [], arriveByLocalTime: null, maxDetourMin: null, budgetCad: null, objective: 'fastest', summary: 'Heading home.' } };
    }
    // Mid-trip change to a route with no stops yet (e.g. an unsaved manual route): a pharmacy on the way.
    if (/add a pharmacy on the way/i.test(user) && /ACTIVE NAVIGATION|PLAN ON SCREEN/.test(String(messages[0]?.content))) {
      const dest = String(messages[0].content).match(/Destination: .*?\(placeId ([^)\s]+)\)/)?.[1];
      const origin = String(messages[0].content).match(/Start: .*?\(placeId ([^)\s]+)\)/)?.[1] ?? 'current_location';
      if (tools.length === 0) return { tool: 'search_nearby_places', args: { nearPlaceId: dest, searches: [{ category: 'pharmacy', requireAccessibleParking: false }] } };
      const pharmacy = JSON.parse(tools.at(-1).content).results?.[0]?.places?.[0]?.placeId;
      return { tool: 'propose_plan', args: { originPlaceId: origin, destinationPlaceId: dest, arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest',
        stops: [{ placeId: pharmacy, dwellMin: null, priority: 'must' }], summary: 'Added a pharmacy on the way.' } };
    }
    const picked = user.match(/^I choose .+ \(placeId ([^)\s]+)\)/);
    if (picked) {
      const dest = picked[1];
      if (tools.length === 0) {
        return { tool: 'optimize_stops', args: { originPlaceId: 'current_location', destinationPlaceId: dest, keepOrder: false, objective: 'fastest', arriveByLocalTime: null, maxDetourMin: null,
          stops: [{ category: 'gas_station', priority: 'must', requireAccessibleParking: false, fuelType: null, dwellMin: null }] } };
      }
      const rec = JSON.parse(tools.at(-1).content).recommendedStops ?? [];
      return { tool: 'propose_plan', args: { originPlaceId: 'current_location', destinationPlaceId: dest, arriveByLocalTime: null, maxDetourMin: null, objective: 'fastest',
        stops: rec.map((r) => ({ placeId: r.placeId, dwellMin: r.dwellMin, priority: r.priority })), summary: 'Gas on the way, then the mall.' } };
    }
    return 'ERROR'; // not scripted: behave like an unavailable model
  };
  // A fresh one-turn adapter per call: nothing is kept between requests.
  return { name: 'scripted', model: 'e2e-scripted', chat: ({ messages }) => createScriptedAdapter([next(messages)]).chat({ messages }) };
}

export const model = config.AI_PROVIDER === 'e2e-scripted'
  ? createE2EModel()
  : config.OPENAI_API_KEY && config.OPENAI_MODEL
    ? createOpenAIAdapter({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL, timeoutMs: config.AI_TIMEOUT_MS })
    : null; // null => AI disabled, app falls back to manual address entry
