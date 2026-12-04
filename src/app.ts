import type { IncomingMessage } from 'node:http';
import compression from 'compression';
import cors from 'cors';
import express, { type Request } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { config } from './config/env';
import { prisma } from './db';
import { openApiDocument } from './docs/openapi';
import { AppError, asyncHandler, errorHandler, sendPaginated, sendSuccess } from './errors';
import { renderPrometheusMetrics } from './metrics';
import { attachRequestId } from './middleware/requestId';
import { requireAdminKey } from './middleware/requireAdminKey';
import { sessionRouter } from './routes/session.routes';
import { walletRouter } from './routes/wallet.routes';
import { listAuditLogs } from './services/audit.service';
import type {} from './types/express';
import { cursorPaginationSchema } from './validation';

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
    exposedHeaders: ['X-Request-Id', 'X-API-Version', 'X-Response-Time'],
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

app.get(
  '/health',
  asyncHandler(async (_req, res) => {
    let dbHealthy = true;
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      dbHealthy = false;
    }

    sendSuccess(
      res,
      {
        status: dbHealthy ? 'ok' : 'degraded',
        version: '1.0',
        uptimeSeconds: Math.floor(process.uptime()),
      },
      dbHealthy ? 200 : 503,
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

app.get(
  '/api/v1/admin/audit-logs',
  requireAdminKey,
  asyncHandler(async (req, res) => {
    const query = cursorPaginationSchema.parse(req.query);
    const page = await listAuditLogs(query);
    sendPaginated(res, page);
  }),
);

app.get('/docs.json', (_req, res) => {
  res.status(200).json(openApiDocument);
});
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));

app.use('/api/v1/sessions', sessionRouter);
app.use('/api/v1/wallet', walletRouter);

app.use((_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Route not found'));
});

app.use(errorHandler);
