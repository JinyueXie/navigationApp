// Unit tests for the browser's voice-turn logic (pure module shared with the client).
import { interpret, spokenReply } from '../../client/src/lib/voiceIntent.js';

const clarify = { status: 'clarify', question: 'Which mall do you mean?', options: [{ placeId: 'a', name: 'Avalon Mall' }, { placeId: 'v', name: 'Village Shopping Centre' }] };
const proposed = { status: 'proposed', summary: 'Gas at Kenmount Fuel (simulated), then Avalon Mall.', feasibility: { feasible: true } };

test('picks a clarification option by name or ordinal', () => {
  expect(interpret({ transcript: 'Avalon please', confidence: 0.9 }, clarify)).toEqual({ action: 'select', placeId: 'a' });
  expect(interpret({ transcript: 'the village one', confidence: 0.9 }, clarify)).toEqual({ action: 'select', placeId: 'v' });
  expect(interpret({ transcript: 'the second one', confidence: 0.9 }, clarify)).toEqual({ action: 'select', placeId: 'v' });
});

test('anything else is sent to the agent as a normal request', () => {
  expect(interpret({ transcript: "Add a pharmacy after the gas station but don't change my arrival deadline", confidence: 0.9 }, proposed))
    .toEqual({ action: 'send', text: "Add a pharmacy after the gas station but don't change my arrival deadline" });
});

test('saving needs an explicit, clearly heard "confirm" while a plan is waiting', () => {
  expect(interpret({ transcript: 'Confirm', confidence: 0.92 }, proposed)).toEqual({ action: 'confirm' });
  expect(interpret({ transcript: 'confirm', confidence: 0.6 }, proposed).action).toBe('ask_again');
  expect(interpret({ transcript: 'confirm', confidence: 0.95 }, clarify).action).toBe('ask_again');
  expect(interpret({ transcript: 'yeah sure whatever', confidence: 0.9 }, proposed).action).toBe('send'); // not a confirmation
});

test('noisy / low-confidence speech asks again and offers what it may have heard', () => {
  const r = interpret({ transcript: 'take me to the mole', confidence: 0.35, alternatives: ['take me to the mall'] }, null);
  expect(r).toMatchObject({ action: 'ask_again', alternatives: ['take me to the mole', 'take me to the mall'] });
});

test('cancel, repeat and silence', () => {
  expect(interpret({ transcript: 'never mind', confidence: 0.9 }, proposed).action).toBe('cancel');
  expect(interpret({ transcript: 'say that again', confidence: 0.9 }, proposed).action).toBe('repeat');
  expect(interpret({ transcript: '  ', confidence: 0.9 }, proposed).action).toBe('ignore');
});

test('spoken replies are short and drop citations and "(simulated)"', () => {
  expect(spokenReply(clarify)).toBe('Which mall do you mean? Avalon Mall, or Village Shopping Centre?');
  expect(spokenReply(proposed)).toBe('Gas at Kenmount Fuel, then Avalon Mall. Say "confirm" to save it, or tap Confirm.');
  expect(spokenReply({ status: 'answer', answer: 'Use the main entrance [N001].' })).toBe('Use the main entrance.');
});

test('choose by number: "number two", "option 3", a bare "2", "last"', () => {
  const four = { status: 'clarify', question: 'Which campus?', options: ['a', 'b', 'c', 'd'].map((id) => ({ placeId: id, name: `Campus ${id}` })) };
  expect(interpret({ transcript: 'number two', confidence: 0.9 }, four)).toEqual({ action: 'select', placeId: 'b' });
  expect(interpret({ transcript: 'option 3 please', confidence: 0.9 }, four)).toEqual({ action: 'select', placeId: 'c' });
  expect(interpret({ transcript: '2', confidence: 0.9 }, four)).toEqual({ action: 'select', placeId: 'b' });
  expect(interpret({ transcript: 'the last one', confidence: 0.9 }, four)).toEqual({ action: 'select', placeId: 'd' });
});

test('3+ options are read with numbers; driving mode shortens plan replies', () => {
  const three = { status: 'clarify', question: 'Which campus?', options: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] };
  expect(spokenReply(three)).toBe('Which campus? Number 1: A. Number 2: B. Number 3: C. Say the number or the name.');
  const plan = { status: 'proposed', summary: 'Gas first. Then the mall, arriving at 5.', feasibility: { feasible: true } };
  expect(spokenReply(plan, { driving: true })).toBe('Gas first. Say "confirm" to save it.');
});
