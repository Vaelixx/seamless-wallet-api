import pino from 'pino';
import { config } from './config/env';

const defaultLevel = config.NODE_ENV === 'test' ? 'silent' : 'info';

export const logger = pino({
  level: config.LOG_LEVEL ?? defaultLevel,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'secretKey',
      'token',
      'ENCRYPTION_KEY',
      'JWT_SECRET',
    ],
    censor: '[REDACTED]',
  },
});
