import type { Request, RequestHandler } from 'express';
import { config } from '../config/env';
import { AppError } from '../errors';
import { normalizeIp } from './verifyHmac';

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs?: number;
  maxRequests?: number;
}

const buckets = new Map<string, Bucket>();

export function resetRateLimitStore(): void {
  buckets.clear();
}

function getClientKey(req: Request): string {
  const appId = req.header('x-app-id')?.trim();
  const ip = normalizeIp(req.ip ?? req.socket.remoteAddress) || 'unknown';
  return appId ? `app:${appId}:${ip}` : `ip:${ip}`;
}

export function createRateLimiter(options: RateLimitOptions = {}): RequestHandler {
  return (req, res, next) => {
    const windowMs = options.windowMs ?? config.RATE_LIMIT_WINDOW_MS;
    const maxRequests = options.maxRequests ?? config.RATE_LIMIT_MAX_REQUESTS;

    if (maxRequests <= 0) {
      next();
      return;
    }

    const now = Date.now();
    // Opportunistic pruning when map grows large
    if (buckets.size > 10_000) {
      for (const [k, b] of buckets) {
        if (b.resetAt <= now) {
          buckets.delete(k);
        }
      }
    }

    const key = getClientKey(req);
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, maxRequests - bucket.count);
    const resetSeconds = Math.ceil((bucket.resetAt - now) / 1000);

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > maxRequests) {
      res.setHeader('Retry-After', String(Math.max(1, resetSeconds)));
      next(new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests; retry after cooldown'));
      return;
    }

    next();
  };
}
