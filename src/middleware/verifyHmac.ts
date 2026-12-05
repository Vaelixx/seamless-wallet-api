import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config/env';
import { prisma } from '../db';
import { AppError, asyncHandler } from '../errors';
import { decrypt } from '../utils/crypto';
import { uuidSchema } from '../validation';

const HEX_SHA256_REGEX = /^[0-9a-fA-F]{64}$/;
const TIMESTAMP_REGEX = /^\d{1,12}$/;
const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const DUMMY_SECRET = '0000000000000000000000000000000000000000000000000000000000000000';

export function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) {
    return '';
  }
  const trimmed = rawIp.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function resolveRawBody(req: Request): Buffer {
  if (req.rawBody !== undefined) {
    return req.rawBody;
  }

  const methodAllowsEmptyBody = req.method === 'GET' || req.method === 'HEAD';
  const contentLength = req.header('content-length');
  const hasTransferEncoding = req.header('transfer-encoding') !== undefined;
  const hasPayload = (contentLength !== undefined && contentLength !== '0') || hasTransferEncoding;

  if (!methodAllowsEmptyBody || hasPayload) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }

  return Buffer.alloc(0);
}

function buildSigningPayload(rawBody: Buffer, timestampHeader: string | undefined): Buffer {
  if (timestampHeader === undefined) {
    if (config.REQUIRE_HMAC_TIMESTAMP) {
      throw new AppError(401, 'MISSING_TIMESTAMP', 'X-Timestamp header is required');
    }
    return rawBody;
  }

  if (!TIMESTAMP_REGEX.test(timestampHeader)) {
    throw new AppError(401, 'INVALID_TIMESTAMP', 'Malformed X-Timestamp header');
  }

  const timestampSec = Number(timestampHeader);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > MAX_TIMESTAMP_SKEW_SECONDS) {
    throw new AppError(401, 'STALE_TIMESTAMP', 'X-Timestamp is outside the 300s replay window');
  }

  return Buffer.concat([Buffer.from(`${timestampHeader}.`, 'utf8'), rawBody]);
}

export function computeHmacSignature(secretKey: string, payload: Buffer): Buffer {
  return crypto.createHmac('sha256', secretKey).update(payload).digest();
}

export const verifyHmac = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const appIdHeader = req.header('x-app-id');
  const signatureHeader = req.header('x-signature');
  const timestampHeader = req.header('x-timestamp');

  if (!appIdHeader || !signatureHeader) {
    throw new AppError(401, 'MISSING_AUTH_HEADERS', 'Missing X-App-Id or X-Signature header');
  }

  const parsedAppId = uuidSchema.safeParse(appIdHeader);
  if (!parsedAppId.success || !HEX_SHA256_REGEX.test(signatureHeader)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid X-App-Id or X-Signature');
  }

  const rawBody = resolveRawBody(req);
  const signingPayload = buildSigningPayload(rawBody, timestampHeader);
  const app = await prisma.app.findUnique({ where: { id: parsedAppId.data } });

  let secretKey = DUMMY_SECRET;
  let decryptedOk = false;
  if (app && app.isActive) {
    try {
      secretKey = decrypt(app.secretKey);
      decryptedOk = true;
    } catch {
      secretKey = DUMMY_SECRET;
    }
  }

  const expectedDigest = computeHmacSignature(secretKey, signingPayload);
  const providedDigest = Buffer.from(signatureHeader, 'hex');

  let isValidSignature =
    providedDigest.length === expectedDigest.length &&
    crypto.timingSafeEqual(providedDigest, expectedDigest);

  // Zero-downtime secret rotation grace window
  if (
    !isValidSignature &&
    app &&
    app.isActive &&
    app.previousSecretKey &&
    app.previousSecretExpiresAt &&
    app.previousSecretExpiresAt.getTime() > Date.now()
  ) {
    try {
      const prevSecret = decrypt(app.previousSecretKey);
      const prevExpected = computeHmacSignature(prevSecret, signingPayload);
      isValidSignature =
        providedDigest.length === prevExpected.length &&
        crypto.timingSafeEqual(providedDigest, prevExpected);
      if (isValidSignature) {
        decryptedOk = true;
      }
    } catch {
      isValidSignature = false;
    }
  }

  if (!app || !app.isActive || !decryptedOk || !isValidSignature) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid X-App-Id or X-Signature');
  }

  if (app.allowedIps.length > 0) {
    const clientIp = normalizeIp(req.ip ?? req.socket.remoteAddress);
    const isAllowed = app.allowedIps.some((allowed) => normalizeIp(allowed) === clientIp);
    if (!isAllowed) {
      throw new AppError(403, 'IP_NOT_ALLOWED', 'Client IP address is not allowlisted for this app');
    }
  }

  req.appClient = {
    id: app.id,
    name: app.name,
    isActive: app.isActive,
    isSandbox: app.isSandbox,
    scopes: app.scopes,
  };
  next();
});
