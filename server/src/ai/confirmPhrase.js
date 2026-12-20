// "Confirm", "confirm change", "okay, confirm the change, and…", "apply it": a request to confirm the plan that is
// waiting, not a new trip request. Same rule as the client's voice intent (client/src/lib/voiceIntent.js).
// Found in user testing: "Confirm change." reached the model, which replied as if the change had been made
// ("Your trip is set to …") although nothing was saved. Only the Confirm endpoint saves or changes a trip.
const VERBS = new Set(['confirm', 'confirmed', 'save', 'apply', 'accept']);
const FILLER = new Set(("yes yeah yep ok okay alright all right sure please right so um uh well let's lets let us go ahead and " +
  "i i'd want to like do the it that this my trip route plan change changes new update updated now thanks thank you").split(' '));

export function isConfirmPhrase(text) {
  const w = String(text ?? '').toLowerCase().replace(/[’]/g, "'").replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
  return w.length > 0 && w.length <= 8 && w.some((x) => VERBS.has(x)) && w.every((x) => VERBS.has(x) || FILLER.has(x));
}
