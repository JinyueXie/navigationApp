import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import crypto from 'node:crypto';
import { limit } from './middleware/rateLimits.js';
import pinoHttp from 'pino-http';
import { config } from './config/index.js';
import { api } from './routes/index.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { useConversationStore } from './ai/orchestrator.js';
import { createConversationStore } from './services/conversationStore.js';
import { useEventStore } from './services/disruptions.js';
import { createEventStore } from './services/eventStore.js';

export function createApp() {
  // Session state that must survive a restart lives in PostgreSQL (planner conversations, the user's disruption events).
  useConversationStore(createConversationStore());
  useEventStore(createEventStore());

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(pinoHttp({
    genReqId: (req) => req.get('x-request-id') ?? crypto.randomUUID(),
    // Redact secrets and personal data from logs. Bodies (which contain locations) are never logged.
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    autoLogging: config.NODE_ENV !== 'test',
    level: config.NODE_ENV === 'test' ? 'silent' : 'info',
  }));
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGIN.split(','), allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'] }));
  app.use('/api/vision', express.json({ limit: '6mb' })); // photos only; everything else stays small
  app.use('/api/voice', express.json({ limit: '3mb' }));  // short voice recordings
  app.use(express.json({ limit: '50kb' }));
  app.use(limit('global'));             // per-IP flood guard; per-user cost tiers are on each route

  app.use('/api', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
