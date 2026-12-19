// Speech-to-text adapter (capability C): OpenAI transcription with context hints.
import OpenAI, { toFile } from 'openai';

export function createOpenAITranscriber({ apiKey, model, timeoutMs = 15_000 }) {
  const client = new OpenAI({ apiKey, maxRetries: 0, timeout: timeoutMs });
  return {
    name: 'openai',
    model,
    async transcribe({ wav, hints = [] }) {
      // The prompt biases recognition toward names the user is likely to say (places on screen, local names).
      const prompt = `Navigation request in St. John's, Newfoundland. Names that may be spoken: ${hints.join(', ')}.`;
      const res = await client.audio.transcriptions.create({ file: await toFile(wav, 'speech.wav', { type: 'audio/wav' }), model, prompt });
      return { text: (res.text ?? '').trim(), model };
    },
  };
}

/** Test adapter (no network). */
export function createFixedTranscriber(text) {
  return { name: 'fixed', model: 'fixed-v1', async transcribe() { return { text, model: 'fixed-v1' }; } };
}
