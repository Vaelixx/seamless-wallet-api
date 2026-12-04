import type { RequestHandler } from 'express';
import { AppError } from '../errors';
import type { AppScope } from '../types/express';

export function hasAppScope(grantedScopes: readonly string[] | undefined, required: AppScope): boolean {
  if (!Array.isArray(grantedScopes)) {
    return false;
  }
  return grantedScopes.includes('*') || grantedScopes.includes(required);
}

export function requireScope(...requiredScopes: AppScope[]): RequestHandler {
  return (req, _res, next) => {
    const app = req.appClient;
    if (!app) {
      next(new AppError(401, 'MISSING_APP_CONTEXT', 'Authenticated app context required'));
      return;
    }

    const missing = requiredScopes.find((scope) => !hasAppScope(app.scopes, scope));
    if (missing) {
      next(
        new AppError(
          403,
          'INSUFFICIENT_SCOPE',
          `App does not have required permission scope: ${missing}`,
        ),
      );
      return;
    }

    next();
  };
}
