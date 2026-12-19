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
  // "e2e-scripted": a fixed, keyless model for browser E2E tests (never allowed in production).
  AI_PROVIDER: z.enum(['openai', 'e2e-scripted']).default('openai'),
  // Live weather for disruptions (Open-Meteo + Environment Canada, keyless). Default: live, except in tests.
  WEATHER_PROVIDER: z.enum(['live', 'off']).optional(),
  // Real road closures from 511 NL. "auto" (default): the keyed 511 NL API if NL511_API_KEY is set, otherwise the
  // keyless 511 NL Open511 OGC API. "off": not connected (tests). Key: free from https://511nl.ca/developers.
  ROAD_EVENTS_PROVIDER: z.enum(['auto', 'off']).optional(),
  NL511_API_KEY: z.string().optional().default(''),
  // Fuel prices from Statistics Canada (keyless). "off" disables the provider call (tests).
  FUEL_PRICE_PROVIDER: z.enum(['statcan', 'off']).optional(),
  // Auth: short-lived access token + rotating refresh token (one session row per device)
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().min(1).max(120).default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  // Require a verified email before password sign-in. Defaults to true in production only.
  REQUIRE_EMAIL_VERIFICATION: z.enum(['true', 'false']).optional(),
  // 32-byte key (base64) used to encrypt MFA secrets at rest. MFA is unavailable without it.
  AUTH_SECRET_KEY: z.string().optional().default(''),
  APP_BASE_URL: z.string().url().default('http://localhost:5173'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
export const config = {
  ...parsed.data,
  REQUIRE_EMAIL_VERIFICATION: parsed.data.REQUIRE_EMAIL_VERIFICATION
    ? parsed.data.REQUIRE_EMAIL_VERIFICATION === 'true'
    : parsed.data.NODE_ENV === 'production',
  WEATHER_PROVIDER: parsed.data.WEATHER_PROVIDER ?? (parsed.data.NODE_ENV === 'test' ? 'off' : 'live'),
  ROAD_EVENTS_PROVIDER: parsed.data.ROAD_EVENTS_PROVIDER ?? (parsed.data.NODE_ENV === 'test' ? 'off' : 'auto'),
  FUEL_PRICE_PROVIDER: parsed.data.FUEL_PRICE_PROVIDER ?? (parsed.data.NODE_ENV === 'test' ? 'off' : 'statcan'),
};

if (config.AUTH_SECRET_KEY && Buffer.from(config.AUTH_SECRET_KEY, 'base64').length !== 32) {
  console.error('AUTH_SECRET_KEY must be 32 bytes, base64-encoded (node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))")');
  process.exit(1);
}

if (config.AI_PROVIDER === 'e2e-scripted' && config.NODE_ENV === 'production') {
  console.error('AI_PROVIDER=e2e-scripted is for tests only and cannot run in production');
  process.exit(1);
}

if (config.MAPS_PROVIDER === 'google' && !config.GOOGLE_MAPS_API_KEY) {
  console.error('MAPS_PROVIDER=google requires GOOGLE_MAPS_API_KEY');
  process.exit(1);
}
