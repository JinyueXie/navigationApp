import { z } from 'zod';

// Fail fast on bad configuration; never log secret values.
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().url(),
  MAPS_PROVIDER: z.enum(['google', 'mock']).default('mock'),
  GOOGLE_MAPS_API_KEY: z.string().optional().default(''),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().optional().default(''),
  OPENAI_VISION_MODEL: z.string().optional().default(''), // optional: a separate image-capable model
  OPENAI_TRANSCRIBE_MODEL: z.string().optional().default('gpt-4o-mini-transcribe'), // speech-to-text for voice
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
export const config = parsed.data;

if (config.MAPS_PROVIDER === 'google' && !config.GOOGLE_MAPS_API_KEY) {
  console.error('MAPS_PROVIDER=google requires GOOGLE_MAPS_API_KEY');
  process.exit(1);
}
