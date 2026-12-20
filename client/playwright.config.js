// End-to-end browser tests for the key journeys (`npm run test:e2e`).
// Starts its own API (port 4100) and web app (port 5174), so it never touches a dev server you have running.
// No API keys: simulated maps (MAPS_PROVIDER=mock) and the keyless scripted model (AI_PROVIDER=e2e-scripted).
// Needs PostgreSQL: DATABASE_URL from the environment, else from server/.env (e.g. `docker compose up -d db`).
import crypto from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

// Override with E2E_API_PORT / E2E_WEB_PORT if these ports are busy (e.g. a Playwright UI session is open).
const API_PORT = Number(process.env.E2E_API_PORT ?? 4100);
const E2E_AUTH_KEY = crypto.randomBytes(32).toString('base64');
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5174);

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,                       // one API instance; keeps the dev-login rate limit and logs simple
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // A fixed position in St. John's, NL (where the simulated places are).
    geolocation: { latitude: 47.5750, longitude: -52.7300 },
    permissions: ['geolocation'],
  },
  // Windows: use installed Google Chrome (Smart App Control can block Playwright's unsigned Chromium).
  // Elsewhere (CI on Linux): Playwright's own Chromium, installed by the workflow.
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: process.platform === 'win32' ? 'chrome' : undefined } }],
  webServer: [
    {
      // Existing environment variables win over server/.env, so these override a developer's local settings.
      command: 'node --env-file-if-exists=.env src/server.js',
      cwd: '../server',
      url: `http://localhost:${API_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PORT: String(API_PORT),
        NODE_ENV: 'development',          // dev-login is only available outside production
        MAPS_PROVIDER: 'mock',
        AI_PROVIDER: 'e2e-scripted',
        WEATHER_PROVIDER: 'off',          // deterministic: no live weather calls (covered by unit tests with mocked fetch)
        FUEL_PRICE_PROVIDER: 'off',       // no live Statistics Canada call: cost shows "unknown" with fill-in fields
        ROAD_EVENTS_PROVIDER: 'off',      // no live 511 NL call: real road closures "not connected" in E2E (labelled in the UI)
        NL511_API_KEY: '',
        OPENAI_API_KEY: '',
        GOOGLE_MAPS_API_KEY: '',
        CORS_ORIGIN: `http://localhost:${WEB_PORT}`,
        APP_BASE_URL: `http://localhost:${WEB_PORT}`,
        AUTH_SECRET_KEY: E2E_AUTH_KEY,           // a throwaway key per run, so two-step verification works in CI too
        REQUIRE_EMAIL_VERIFICATION: 'false',      // the E2E journey signs in right after creating an account
        ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
      },
    },
    {
      command: `npx vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { API_PROXY_TARGET: `http://localhost:${API_PORT}` },
    },
  ],
});
