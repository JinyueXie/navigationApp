// POST /api/vision/sign — read a photo of a sign / road notice / entrance (capability G).
// The image is processed in memory and NOT stored or logged.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config/index.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../lib/errors.js';
import { createOpenAIVision } from '../adapters/vision/openai.js';
import { Reading, interpretSign } from '../services/signs.js';

const defaultVision = config.OPENAI_API_KEY && (config.OPENAI_VISION_MODEL || config.OPENAI_MODEL)
  ? createOpenAIVision({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_VISION_MODEL || config.OPENAI_MODEL })
  : null;

const MAX_IMAGE_CHARS = 5_500_000; // ~4 MB image as base64

export function visionRouter({ vision = defaultVision } = {}) {
  const r = Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: (req) => req.user.id, standardHeaders: 'draft-7', legacyHeaders: false });

  r.post('/sign', limiter, validate({ body: z.object({
    image: z.string().max(MAX_IMAGE_CHARS).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/, 'Expected a JPEG, PNG or WebP image'),
    hint: z.enum(['auto', 'parking_sign', 'road_notice', 'entrance']).default('auto'),
    at: z.string().datetime({ offset: true }).optional(),
    utcOffsetMin: z.number().int().min(-840).max(840).default(0),
  }) }), async (req, res, next) => {
    try {
      if (!vision) throw new AppError(503, 'VISION_UNAVAILABLE', 'Photo reading is not available (no vision model configured).');
      let out;
      try {
        out = await vision.readSign({ imageDataUrl: req.body.image, hint: req.body.hint });
      } catch (e) {
        throw new AppError(502, 'VISION_FAILED', `The vision model could not read the photo: ${e.message?.slice(0, 120) ?? 'error'}`);
      }
      const parsed = Reading.safeParse(out.reading);
      if (!parsed.success) throw new AppError(502, 'VISION_MALFORMED', 'The vision model returned an unexpected format, so it was discarded.');
      const at = req.body.at ?? new Date().toISOString();
      res.json({
        reading: parsed.data,
        interpretation: interpretSign(parsed.data, at, req.body.utcOffsetMin),
        at,
        model: out.model, usage: out.usage,
        imageStored: false,
      });
    } catch (e) { next(e); }
  });
  return r;
}
