import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { AppError, forbidden, fromDbError, notFound } from './lib/errors.js';
import { openApiDocument, router } from './lib/route.js';
import './modules/auth/routes.js';
import './modules/billing/routes.js';
import './modules/diagnostics/routes.js';
import './modules/notifications/routes.js';
import './modules/patients/routes.js';
import './modules/queue/routes.js';
import './modules/reporting/routes.js';
import './modules/scheduling/routes.js';
import { authenticate } from './modules/auth/session.js';
import { events } from './modules/realtime/sse.js';

const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));

export function createApp() {
  const app = express();
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(helmet());
  // Credentialed CORS for a web app hosted on another site (e.g. Vercel); same-origin needs none of it.
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && config.origins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.set('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
        res.set('Access-Control-Max-Age', '600');
        return void res.status(204).end();
      }
    }
    next();
  });
  if (!config.isTest) {
    // Request bodies, cookies and query strings (patient searches) stay out of the logs.
    app.use(
      pinoHttp({
        serializers: {
          req: (req) => ({ id: req.id, method: req.method, url: req.url.split('?')[0] }),
          res: (res) => ({ status: res.statusCode }),
        },
      }),
    );
  }

  app.get('/healthz', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  app.use('/api', express.json({ limit: '50kb' }), cookieParser());
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store'); // patient data must not linger in shared caches
    // CSRF defence on top of SameSite=Strict: a browser always sends Origin on cross-site writes.
    const origin = req.get('origin');
    const sameHost = origin && URL.canParse(origin) && new URL(origin).host === req.get('host');
    if (req.method !== 'GET' && origin && !sameHost && !config.origins.includes(origin))
      throw forbidden('Request from an unknown origin.');
    next();
  });
  app.get('/api/openapi.json', (_req, res) => void res.json(openApiDocument()));
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(undefined, { swaggerUrl: '/api/openapi.json' }));
  app.use('/api', authenticate);
  app.get('/api/events', events);
  app.use('/api', router);
  app.use('/api', () => {
    throw notFound('Endpoint');
  });

  if (existsSync(webDist)) {
    app.use(express.static(webDist));
    app.use((req, res, next) =>
      req.method === 'GET' ? res.sendFile('index.html', { root: webDist }) : next(),
    );
  }

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    if (res.headersSent) return void res.end();
    let error: AppError;
    if (err instanceof AppError) error = err;
    else if (err instanceof z.ZodError)
      error = new AppError(
        400,
        'VALIDATION',
        err.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; '),
      );
    else if (err.type === 'entity.parse.failed') error = new AppError(400, 'BAD_JSON', 'Malformed JSON.');
    else if (err.type === 'entity.too.large') error = new AppError(413, 'TOO_LARGE', 'Request is too large.');
    else
      error =
        fromDbError(err) ??
        new AppError(500, 'INTERNAL', 'Something went wrong on our side. Please try again.');
    // Unexpected errors are logged in full but never shown to the client.
    if (error.status === 500) {
      if (req.log) req.log.error(err);
      else console.error(err);
    }
    res
      .status(error.status)
      .json({ error: { code: error.code, message: error.message, details: error.details } });
  };
  app.use(onError);
  return app;
}
