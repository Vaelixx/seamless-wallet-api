import type { IncomingMessage } from 'node:http';
import compression from 'compression';
import cors from 'cors';
import express, { type Request } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { config } from './config/env';
import { prisma } from './db';
import { openApiDocument } from './docs/openapi';
import { AppError, asyncHandler, errorHandler, sendSuccess } from './errors';
import { renderPrometheusMetrics } from './metrics';
import { createRateLimiter } from './middleware/rateLimit';
import { attachRequestId } from './middleware/requestId';
import { requireAdminKey } from './middleware/requireAdminKey';
import { adminRouter } from './routes/admin.routes';
import { sessionRouter } from './routes/session.routes';
import { walletRouter } from './routes/wallet.routes';
import type {} from './types/express';

let shuttingDown = false;

export function setShuttingDown(value: boolean): void {
  shuttingDown = value;
}

export function isServerShuttingDown(): boolean {
  return shuttingDown;
}

export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', config.TRUST_PROXY);
app.use(attachRequestId);
app.use(helmet());
app.use(compression());

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || config.ALLOWED_ORIGINS.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new AppError(403, 'CORS_ORIGIN_FORBIDDEN', 'Origin is not permitted by CORS policy'));
    },
    methods: ['GET', 'POST'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-App-Id',
      'X-Signature',
      'X-Timestamp',
      'X-Request-Id',
      'X-Admin-Key',
    ],
    exposedHeaders: [
      'X-Request-Id',
      'X-API-Version',
      'X-Response-Time',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
    maxAge: 600,
  }),
);

app.use(
  express.json({
    limit: '16kb',
    verify: (req: IncomingMessage, _res, buf: Buffer) => {
      (req as Request).rawBody = buf;
    },
  }),
);

app.get('/livez', (_req, res) => {
  sendSuccess(res, {
    status: 'ok',
    version: '1.1',
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

async function checkReadiness(): Promise<{ ready: boolean; dbHealthy: boolean }> {
  if (shuttingDown) {
    return { ready: false, dbHealthy: true };
  }
  let dbHealthy = true;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    dbHealthy = false;
  }
  return { ready: dbHealthy, dbHealthy };
}

app.get(
  '/readyz',
  asyncHandler(async (_req, res) => {
    const { ready, dbHealthy } = await checkReadiness();
    sendSuccess(
      res,
      {
        status: ready ? 'ready' : shuttingDown ? 'shutting_down' : 'degraded',
        db: dbHealthy ? 'ok' : 'error',
        version: '1.1',
      },
      ready ? 200 : 503,
    );
  }),
);

app.get(
  '/health',
  asyncHandler(async (_req, res) => {
    const { ready } = await checkReadiness();

    sendSuccess(
      res,
      {
        status: ready ? 'ok' : shuttingDown ? 'shutting_down' : 'degraded',
        version: '1.1',
        uptimeSeconds: Math.floor(process.uptime()),
      },
      ready ? 200 : 503,
    );
  }),
);

app.get(
  '/metrics',
  requireAdminKey,
  asyncHandler(async (_req, res) => {
    const metricsPayload = await renderPrometheusMetrics();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(metricsPayload);
  }),
);

app.get('/docs.json', (_req, res) => {
  res.status(200).json(openApiDocument);
});
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));

const apiRateLimiter = createRateLimiter();

app.use('/api/v1/admin', adminRouter);
app.use('/api/v1/sessions', apiRateLimiter, sessionRouter);
app.use('/api/v1/wallet', apiRateLimiter, walletRouter);

app.use((_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Route not found'));
});

app.use(errorHandler);
