import crypto from 'node:crypto';
import type { RequestHandler } from 'express';
import { config } from '../config/env';
import { AppError } from '../errors';

export const requireAdminKey: RequestHandler = (req, _res, next) => {
  if (!config.ADMIN_API_KEY) {
    next(new AppError(401, 'ADMIN_KEY_NOT_CONFIGURED', 'ADMIN_API_KEY is not configured on this server'));
    return;
  }

  const provided = req.header('x-admin-key');
  if (!provided) {
    next(new AppError(401, 'UNAUTHORIZED_ADMIN', 'Missing X-Admin-Key header'));
    return;
  }

  // Hash both strings to fixed 32-byte SHA-256 buffers so timingSafeEqual never leaks ADMIN_API_KEY length.
  const expectedHash = crypto.createHash('sha256').update(config.ADMIN_API_KEY, 'utf8').digest();
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();

  if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
    next(new AppError(401, 'UNAUTHORIZED_ADMIN', 'Invalid X-Admin-Key header'));
    return;
  }

  next();
};
