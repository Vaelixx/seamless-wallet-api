import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { prisma } from '../db';
import { AppError, asyncHandler } from '../errors';
import { verifyTokenHash } from '../utils/crypto';
import { jwtClaimsSchema } from '../validation';

export const verifySession = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const authHeader = req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'MISSING_SESSION_TOKEN', 'Missing or malformed Authorization Bearer token');
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    throw new AppError(401, 'MISSING_SESSION_TOKEN', 'Empty session token');
  }

  let decoded: unknown;
  try {
    decoded = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    throw new AppError(401, 'INVALID_SESSION_TOKEN', 'Invalid or expired session token');
  }

  const parsedClaims = jwtClaimsSchema.safeParse(decoded);
  if (!parsedClaims.success) {
    throw new AppError(401, 'INVALID_SESSION_TOKEN', 'Malformed session token claims');
  }

  const claims = parsedClaims.data;

  if (req.appClient && claims.app_id !== req.appClient.id) {
    throw new AppError(403, 'APP_SESSION_MISMATCH', 'Session token does not belong to X-App-Id');
  }

  const session = await prisma.session.findUnique({
    where: { id: claims.jti },
    include: {
      user: { select: { isActive: true } },
      wallet: { select: { id: true, status: true, currency: true, isSandbox: true } },
    },
  });

  const tokenHashMatches = session ? verifyTokenHash(token, session.tokenHash) : false;

  if (
    !session ||
    !tokenHashMatches ||
    session.revokedAt !== null ||
    session.expiresAt <= new Date() ||
    session.userId !== claims.sub ||
    session.walletId !== claims.wallet_id ||
    session.appId !== claims.app_id ||
    session.wallet.currency !== claims.currency
  ) {
    throw new AppError(401, 'SESSION_EXPIRED_OR_REVOKED', 'Session is expired, revoked, or invalid');
  }

  if (!session.user.isActive) {
    throw new AppError(403, 'USER_INACTIVE', 'User account is inactive');
  }

  if (req.appClient && req.appClient.isSandbox !== session.wallet.isSandbox) {
    throw new AppError(
      403,
      'ENVIRONMENT_MISMATCH',
      'Sandbox apps can only access sandbox wallets, and production apps can only access production wallets',
    );
  }

  req.sessionAuth = {
    sessionId: session.id,
    userId: session.userId,
    walletId: session.walletId,
    appId: session.appId,
    currency: session.wallet.currency,
    isSandbox: session.wallet.isSandbox,
  };

  next();
});
