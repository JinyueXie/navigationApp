// Pure voice-turn logic (capability C). No browser APIs here, so it can be unit-tested.

export const MIN_CONFIDENCE = 0.6;        // below this, ask "did you say…?"
export const CONFIRM_MIN_CONFIDENCE = 0.75; // saving needs a clearer "confirm"

const words = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
// "confirm", "confirm the route", "yes, confirm it", "save the trip please"… (an explicit word is still required: a bare "yes" does not save).
// Also "OK, let's confirm", "alright, go ahead and confirm it", "I confirm", "yes I want to save the trip".
const CONFIRM = /^(?:(?:yes|ok|okay|alright|all right|sure|please|right) )*(?:(?:let's|lets|let us|go ahead and|i|i want to|i'd like to|please) )?(?:confirm|confirmed|save)(?: (?:it|that|this|the trip|the route|the plan|route|trip|plan))?(?: (?:please|now))?$/;
// Also short phrasings built only from a confirm word and filler: "confirm change" (the button's own words),
// "okay, confirm the change, and…", "apply it", "accept the new route". Found in user testing: "Confirm change."
// was sent to the planner as a new request, so nothing changed. Any other word ("not", a place, "add") keeps it a request.
const CONFIRM_VERBS = new Set(['confirm', 'confirmed', 'save', 'apply', 'accept']);
const CONFIRM_FILLER = new Set(("yes yeah yep ok okay alright all right sure please right so um uh well let's lets let us go ahead and " +
  "i i'd want to like do the it that this my trip route plan change changes new update updated now thanks thank you").split(' '));
export const isConfirmPhrase = (norm) => {
  const w = norm.split(' ').filter(Boolean);
  return CONFIRM.test(norm) || (w.length > 0 && w.length <= 8 && w.some((x) => CONFIRM_VERBS.has(x)) && w.every((x) => CONFIRM_VERBS.has(x) || CONFIRM_FILLER.has(x)));
};
const CANCEL = /^(cancel|stop|never mind|nevermind|no thanks)$/;
// Answer to "Do you want to start navigation?"
const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|go|go ahead|do it|please do|let's go|lets go|start|start it|start now|yes please|sure thing)(?: (?:please|start|start it|start navigation|start the navigation|let's go|go))?(?: please)?$/;
const NO = /^(?:no|nope|not now|not yet|no thanks|no thank you|later|maybe later|wait)$/;
// Asked for directly at any time while a route is on screen.
const START_NAV = /^(?:(?:ok|okay|yes|please) )?(?:start|begin)(?: the)? (?:navigation|navigating|driving|trip|route)(?: now)?(?: please)?$|^navigate(?: now)?$|^take me there$/;
// "Let's go" / "start now" while a plan is on screen: start driving it (a bare "yes" is not enough).
const GO = /^(?:(?:ok|okay|alright|all right|yes|so) )?(?:to |just )?(?:let's go|lets go|let us go|let's drive|start now|go now|start|start it|start driving|go go|off we go)(?: now)?(?: please)?$/;

/**
 * Decide what a recognised utterance means in the current conversation state.
 * @param {{ transcript: string, confidence: number|undefined, alternatives?: string[] }} heard
 * @param {object|null} result  the last agent result shown to the user
 * @param {{ awaiting?: 'start_navigation'|null, saved?: boolean }} [ctx]  what the app just asked, if anything
 * @returns {{ action: 'confirm'|'select'|'send'|'cancel'|'repeat'|'ask_again'|'ignore'|'start_navigation'|'decline', placeId?, text?, reason?, alternatives? }}
 */
export function interpret(heard, result, { awaiting = null, planPending = false } = {}) {
  const text = String(heard.transcript ?? '').trim();
  const norm = words(text).join(' ');
  if (!norm) return { action: 'ignore', reason: 'nothing heard' };
  // Chrome sometimes reports confidence 0 for final results; treat 0/undefined as unknown (= acceptable for normal text).
  const conf = heard.confidence > 0 ? heard.confidence : 0.8;

  // "Do you want to start navigation?" — yes / no.
  if (awaiting === 'start_navigation') {
    if (NO.test(norm) || CANCEL.test(norm)) return { action: 'decline' };
    if (YES.test(norm) || START_NAV.test(norm)) return conf < MIN_CONFIDENCE ? { action: 'ask_again', reason: 'Sorry, should I start navigation? Say yes or no.' } : { action: 'start_navigation' };
  }
  if (CANCEL.test(norm)) return { action: 'cancel' };
  if (/^(repeat|say (that|it) again|what)$/.test(norm)) return { action: 'repeat' };

  // Consequential action: saving requires an explicit, clearly heard "confirm" while a plan is waiting.
  if (isConfirmPhrase(norm)) {
    if (result?.status !== 'proposed' && !planPending) return { action: 'ask_again', reason: 'There is no plan to confirm yet.' };
    if (conf < CONFIRM_MIN_CONFIDENCE) return { action: 'ask_again', reason: 'I did not catch that clearly. Say "confirm" again, or tap Confirm.' };
    return { action: 'confirm' };
  }

  if (START_NAV.test(norm) || (GO.test(norm) && (result?.status === 'proposed' || planPending))) {
    if (result?.status !== 'proposed' && !planPending) return { action: 'ask_again', reason: 'There is no route to start yet.' };
    if (conf >= MIN_CONFIDENCE) return { action: 'start_navigation' };
  }

  if (conf < MIN_CONFIDENCE) {
    return { action: 'ask_again', reason: 'I may have misheard.', alternatives: [text, ...(heard.alternatives ?? [])].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 3) };
  }

  // Choosing one of the offered places by name ("Avalon", "the first one").
  if (result?.status === 'clarify' && result.options?.length) {
    // "number two", "option 3", "the second one", "last", or just "2" / "two" on its own.
    const NUM = { one: 0, two: 1, three: 2, four: 3, '1': 0, '2': 1, '3': 2, '4': 3 };
    const ORD = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3 }; // not "one": "the village one" is a name
    const w = words(text);
    let idx;
    const m = norm.match(/\b(?:number|option|choice|no)\s+(one|two|three|four|[1-4])\b/);
    if (m) idx = NUM[m[1]];
    else if (w.length <= 2 && w.some((x) => x in NUM)) idx = NUM[w.find((x) => x in NUM)];
    else if (w.some((x) => x in ORD)) idx = ORD[w.find((x) => x in ORD)];
    else if (w.includes('last')) idx = result.options.length - 1;
    if (idx !== undefined && result.options[idx]) return { action: 'select', placeId: result.options[idx].placeId };
    const scored = result.options.map((o) => {
      const nameWords = words(o.name).filter((w) => w.length > 2 && !['the', 'simulated', 'centre', 'center', 'shopping', 'mall'].includes(w));
      return { o, hits: nameWords.filter((w) => norm.includes(w)).length };
    }).filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
    if (scored.length === 1 || (scored.length > 1 && scored[0].hits > scored[1].hits)) return { action: 'select', placeId: scored[0].o.placeId };
  }
  return { action: 'send', text };
}

/**
 * Remove what the app itself just said from a transcript: without headphones the mic can pick up the
 * spoken reply ("Visit the gas. I found a nearby gas stop on the way…"). Any run of 7+ words copied from
 * the last spoken reply is cut (shorter runs are kept: "number 2, Village Shopping Centre" repeats the options on purpose). Returns the user's own words ('' if it was all echo).
 */
const ECHO_MIN_WORDS = 7;
export function stripEcho(transcript, spoken) {
  const raw = String(transcript ?? '').trim();
  const said = words(spoken);
  if (!raw || said.length < ECHO_MIN_WORDS) return raw;
  let toks = raw.split(/\s+/);
  const key = (t) => words(t).join(' ');
  for (;;) {
    let best = { len: 0, at: -1 };
    for (let i = 0; i < toks.length; i++) {
      for (let j = 0; j < said.length; j++) {
        let k = 0;
        while (i + k < toks.length && j + k < said.length && key(toks[i + k]) === said[j + k]) k++;
        if (k > best.len) best = { len: k, at: i };
      }
    }
    if (best.len < ECHO_MIN_WORDS) break;
    toks = [...toks.slice(0, best.at), ...toks.slice(best.at + best.len)];
  }
  return toks.join(' ').replace(/^[\s,.;:!?-]+|[\s,;:-]+$/g, '').trim();
}

/** Short spoken version of an agent result (drivers should not need to read the screen). */
export function spokenReply(result, { driving = false } = {}) {
  if (!result) return '';
  const clean = (s) => String(s ?? '').replace(/\[N\d{3}\]/g, '').replace(/\(simulated\)/g, '').replace(/\s+/g, ' ').replace(/\s+([,.?!])/g, '$1').trim();
  switch (result.status) {
    case 'clarify': {
      const opts = (result.options ?? []).map((o) => clean(o.name));
      if (!opts.length) return clean(result.question);
      if (opts.length === 2) return `${clean(result.question)} ${opts[0]}, or ${opts[1]}?`;
      // 3+ choices: number them so the user can just say "number two".
      return `${clean(result.question)} ${opts.slice(0, 4).map((o, i) => `Number ${i + 1}: ${o}.`).join(' ')} Say the number or the name.`;
    }
    case 'proposed': {
      const summary = driving ? clean(result.summary).split(/(?<=[.!?])\s/)[0] : clean(result.summary); // shorter while driving
      if (result.feasibility?.feasible === false) {
        // Constraint conflict: say WHY (the server's deadline check) and the options (server-computed alternatives).
        const opts = (result.alternatives ?? []).slice(0, 3).map((a) => clean(a.label));
        const options = opts.length ? ` Your options: ${opts.map((o, i) => `${i + 1}, ${o}`).join('. ')}.` : '';
        return `This plan cannot meet your deadline: ${clean(result.feasibility.reason)}.${options} Tell me what to change, for example "skip the coffee", or say "confirm" to keep this plan.`;
      }
      if (result.revisesActiveRoute) return `${summary} Say "confirm" to change the route${driving ? '' : ', or tap Confirm change'}.`;
      return `${summary} Say "confirm" to save it${driving ? '' : ', or tap Confirm'}.`;
    }
    case 'answer': return clean(result.answer);
    case 'fallback': return 'The AI planner is not available right now. Please use the manual planner on screen when it is safe.';
    default: return '';
  }
}
