// POST /api/voice/transcribe — speech to text for the voice agent (capability C).
// Audio (16 kHz mono WAV recorded in the browser) is sent to the transcription model and NOT stored or logged.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config/index.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../lib/errors.js';
import { createOpenAITranscriber } from '../adapters/speech/openai.js';

export const LOCAL_HINTS = ['Avalon Mall', 'Village Shopping Centre', 'Kenmount Road', 'Topsail Road', 'Elizabeth Avenue', 'Water Street', "St. John's", 'Mount Pearl', 'gas station', 'pharmacy', 'coffee'];
const MAX_B64 = 2_800_000; // ~2 MB WAV ≈ 60 s at 16 kHz mono

const defaultTranscriber = config.OPENAI_API_KEY
  ? createOpenAITranscriber({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_TRANSCRIBE_MODEL })
  : null;

export function voiceRouter({ transcriber = defaultTranscriber } = {}) {
  const r = Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: 30, keyGenerator: (req) => req.user.id, standardHeaders: 'draft-7', legacyHeaders: false });

  r.get('/status', (_req, res) => res.json({ transcription: Boolean(transcriber), model: transcriber?.model ?? null }));

  r.post('/transcribe', limiter, validate({ body: z.object({
    audio: z.string().min(100).max(MAX_B64).regex(/^[A-Za-z0-9+/=]+$/),
    hints: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  }) }), async (req, res, next) => {
    try {
      if (!transcriber) throw new AppError(503, 'TRANSCRIPTION_UNAVAILABLE', 'Server speech recognition is not configured; the browser recognizer will be used.');
      const wav = Buffer.from(req.body.audio, 'base64');
      if (wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') throw new AppError(400, 'BAD_AUDIO', 'Expected a WAV recording');
      const hints = [...new Set([...req.body.hints, ...LOCAL_HINTS])].slice(0, 30);
      let out;
      try { out = await transcriber.transcribe({ wav, hints }); } catch (e) { throw new AppError(502, 'TRANSCRIPTION_FAILED', `Speech recognition failed: ${e.message?.slice(0, 120) ?? 'error'}`); }
      res.json({ text: out.text, model: out.model, audioStored: false });
    } catch (e) { next(e); }
  });
  return r;
}
