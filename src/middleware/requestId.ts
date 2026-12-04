import crypto from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { logger } from '../logger';
import { recordHttpRequestMetric } from '../metrics';
import { uuidSchema } from '../validation';

export const attachRequestId: RequestHandler = (req, res, next) => {
  const incoming = req.header('x-request-id');
  const parsed = incoming ? uuidSchema.safeParse(incoming) : null;
  const requestId = parsed?.success ? parsed.data : crypto.randomUUID();

  req.requestId = requestId;
  req.log = logger.child({ requestId });
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-API-Version', '1.0');

  const startedAt = process.hrtime.bigint();
  const originalWriteHead = res.writeHead.bind(res);

  res.writeHead = ((statusCode: number, ...args: unknown[]): Response => {
    if (!res.headersSent) {
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      res.setHeader('X-Response-Time', `${elapsedMs.toFixed(2)}ms`);
    }
    return (originalWriteHead as (...a: unknown[]) => Response)(statusCode, ...args);
  }) as typeof res.writeHead;

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    recordHttpRequestMetric(req.method, res.statusCode, durationMs);
    req.log.info(
      {
        method: req.method,
        path: req.originalUrl,
        statusCode: res.statusCode,
        durationMs: Number(durationMs.toFixed(2)),
      },
      'http_request_completed',
    );
  });

  next();
};
