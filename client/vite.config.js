import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev proxy: the browser talks to /api on the same origin; Vite forwards to Express.
export default defineConfig({
  plugins: [react()],
  // API_PROXY_TARGET lets the E2E tests point the proxy at their own API instance.
  server: { port: 5173, proxy: { '/api': process.env.API_PROXY_TARGET ?? 'http://localhost:4000' } },
});
