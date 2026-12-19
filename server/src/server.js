import { createApp } from './app.js';
import { config } from './config/index.js';
import { pool, query } from './db/pool.js';

const app = createApp();
const server = app.listen(config.PORT, () => {
  console.log(`API listening on http://localhost:${config.PORT} (maps=${config.MAPS_PROVIDER})`);
});

// Retention job: purge expired sessions, idempotency keys and old trip history every hour.
const purge = () => query('SELECT purge_expired_data()').catch((e) => console.error('purge failed', e.message));
purge();
const timer = setInterval(purge, 3600_000);

const shutdown = () => {
  clearInterval(timer);
  server.close(() => pool.end().then(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
