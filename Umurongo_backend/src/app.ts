import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import type { HealthResponse } from '@umurongo/shared';
import { corsOrigins, devRoutesEnabled } from './env';
import { prisma } from './db';
import { HttpError } from './http';
import { authRoutes } from './routes/auth';
import { staffRoutes } from './routes/staff';
import { journeyRoutes } from './routes/journeys';
import { publicRoutes } from './routes/public';
import { adminRoutes } from './routes/admin';
import { checkInRoutes } from './routes/checkin';
import { smsRoutes } from './routes/sms';
import { devRoutes } from './routes/dev';

// The Express app is built separately from the HTTP server so tests can use it with Supertest.
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render/Railway put one proxy in front; needed for per-IP rate limits
  // Security headers. The API only answers JSON, so the content policy allows nothing at all.
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      referrerPolicy: { policy: 'no-referrer' }, // patient link tokens must not leak in Referer
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: { maxAge: 15_552_000, includeSubDomains: true },
    }),
  );
  app.use(cors({ origin: corsOrigins, credentials: false, maxAge: 600 }));
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' })); // SMS provider webhooks post forms
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store'); // staff data and patient views are never cached
    next();
  });

  const api = express.Router();

  api.get('/health', async (_req, res) => {
    let db = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      db = true;
    } catch {
      db = false;
    }
    const body: HealthResponse = { ok: true, db, time: new Date().toISOString() };
    res.status(db ? 200 : 503).json(body);
  });

  api.use(authRoutes);
  api.use(publicRoutes);
  api.use(checkInRoutes);
  api.use(smsRoutes);
  api.use(adminRoutes);
  api.use(journeyRoutes);
  api.use(staffRoutes);
  if (devRoutesEnabled) api.use(devRoutes);

  app.use('/api', api);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      return res.status(400).json({ error: first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input', issues: err.issues });
    }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return res.status(404).json({ error: 'Not found' });
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  };
  app.use(onError);

  return app;
}
