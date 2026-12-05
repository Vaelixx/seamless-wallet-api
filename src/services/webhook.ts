import crypto from 'node:crypto';
import net from 'node:net';
import type { Prisma } from '@prisma/client';
import { config } from '../config/env';
import { prisma } from '../db';
import { AppError } from '../errors';
import { logger } from '../logger';
import { decrypt } from '../utils/crypto';
import type { TransactionResponse } from './wallet.service';

export type WebhookEventType =
  | 'wallet.debited'
  | 'wallet.credited'
  | 'wallet.rollback'
  | 'wallet.held'
  | 'wallet.captured'
  | 'wallet.released'
  | 'wallet.transferred';

export interface WebhookEnvelope {
  event_id: string;
  event: WebhookEventType;
  created_at: string;
  data: TransactionResponse;
}

export interface WebhookRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

export interface WebhookDeliveryOutcome {
  delivered: boolean;
  attempts: number;
  statusCode: number | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    return isPrivateIpv4(lower);
  }
  if (ipVersion === 6) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIpv4(lower.slice(7));
    }
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

export function assertSafeWebhookUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(400, 'INVALID_WEBHOOK_URL', 'Webhook URL is malformed');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError(400, 'INVALID_WEBHOOK_URL', 'Webhook URL must use http or https');
  }

  if (config.ALLOW_PRIVATE_WEBHOOKS || config.NODE_ENV === 'test') {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new AppError(400, 'INVALID_WEBHOOK_URL', 'Production webhook URLs must use HTTPS');
  }

  if (isPrivateHost(parsed.hostname)) {
    throw new AppError(400, 'WEBHOOK_SSRF_BLOCKED', 'Webhook URL targets a private or loopback host');
  }
}

export function signWebhookPayload(
  secretKey: string,
  rawBody: string,
  timestamp?: string,
): string {
  const payload = timestamp ? `${timestamp}.${rawBody}` : rawBody;
  return crypto.createHmac('sha256', secretKey).update(payload, 'utf8').digest('hex');
}

export async function deliverWebhookWithRetryOutcome(
  webhookUrl: string,
  rawBody: string,
  signature: string,
  event: WebhookEventType,
  options: WebhookRetryOptions = {},
  timestamp?: string,
): Promise<WebhookDeliveryOutcome> {
  try {
    assertSafeWebhookUrl(webhookUrl);
  } catch {
    logger.warn({ webhookEvent: event }, 'webhook_ssrf_blocked');
    return { delivered: false, attempts: 0, statusCode: null };
  }

  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let lastStatusCode: number | null = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts += 1;
    if (attempt > 0) {
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-webhook-event': event,
        'x-webhook-signature': signature,
      };
      if (timestamp) {
        headers['x-webhook-timestamp'] = timestamp;
      }

      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
      });

      lastStatusCode = response.status;
      if (response.ok) {
        return { delivered: true, attempts, statusCode: response.status };
      }
    } catch {
      lastStatusCode = null;
    }
  }

  return { delivered: false, attempts, statusCode: lastStatusCode };
}

export async function deliverWebhookWithRetry(
  webhookUrl: string,
  rawBody: string,
  signature: string,
  event: WebhookEventType,
  options: WebhookRetryOptions = {},
): Promise<boolean> {
  const outcome = await deliverWebhookWithRetryOutcome(webhookUrl, rawBody, signature, event, options);
  return outcome.delivered;
}

/**
 * Asynchronously signs, delivers, and persists a webhook delivery record (outbox).
 * Never blocks or throws into the HTTP request lifecycle.
 */
export function dispatchWebhook(
  appId: string,
  event: WebhookEventType,
  data: TransactionResponse,
  options?: WebhookRetryOptions,
): void {
  void (async () => {
    try {
      const app = await prisma.app.findUnique({
        where: { id: appId },
        select: { isActive: true, webhookUrl: true, secretKey: true },
      });

      if (!app || !app.isActive || !app.webhookUrl) {
        return;
      }

      const secretKey = decrypt(app.secretKey);
      const envelope: WebhookEnvelope = {
        event_id: crypto.randomUUID(),
        event,
        created_at: new Date().toISOString(),
        data,
      };
      const rawBody = JSON.stringify(envelope);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = signWebhookPayload(secretKey, rawBody, timestamp);

      const outcome = await deliverWebhookWithRetryOutcome(
        app.webhookUrl,
        rawBody,
        signature,
        event,
        options,
        timestamp,
      );

      await prisma.webhookDelivery
        .create({
          data: {
            appId,
            walletId: data.wallet_id,
            transactionId: data.transaction_id,
            event,
            targetUrl: app.webhookUrl,
            statusCode: outcome.statusCode,
            delivered: outcome.delivered,
            attempts: outcome.attempts,
            payload: envelope as unknown as Prisma.InputJsonValue,
            nextRetryAt: outcome.delivered ? null : new Date(Date.now() + 60_000),
          },
        })
        .catch(() => undefined);

      if (!outcome.delivered) {
        logger.warn(
          { appId, webhookEvent: event, transactionId: data.transaction_id },
          'webhook_delivery_exhausted',
        );
      }
    } catch (err) {
      const errorName = err instanceof Error ? err.name : 'UnknownError';
      logger.error({ appId, webhookEvent: event, errorName }, 'webhook_dispatch_error');
    }
  })();
}

export async function retryWebhookDelivery(
  deliveryId: string,
  walletId: string,
  appId: string,
  options?: WebhookRetryOptions,
) {
  const existing = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
  });

  if (!existing || existing.walletId !== walletId || existing.appId !== appId) {
    throw new AppError(404, 'WEBHOOK_DELIVERY_NOT_FOUND', 'Webhook delivery record not found');
  }

  const app = await prisma.app.findUnique({
    where: { id: appId },
    select: { isActive: true, webhookUrl: true, secretKey: true },
  });

  if (!app || !app.isActive) {
    throw new AppError(403, 'APP_INACTIVE', 'App is inactive');
  }

  const targetUrl = app.webhookUrl ?? existing.targetUrl;
  assertSafeWebhookUrl(targetUrl);

  const secretKey = decrypt(app.secretKey);
  const rawBody = JSON.stringify(
    existing.payload ?? {
      event_id: existing.id,
      event: existing.event,
      created_at: existing.createdAt.toISOString(),
      data: { transaction_id: existing.transactionId, wallet_id: existing.walletId },
    },
  );
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(secretKey, rawBody, timestamp);

  const outcome = await deliverWebhookWithRetryOutcome(
    targetUrl,
    rawBody,
    signature,
    existing.event as WebhookEventType,
    options,
    timestamp,
  );

  const updated = await prisma.webhookDelivery.update({
    where: { id: existing.id },
    data: {
      targetUrl,
      statusCode: outcome.statusCode,
      delivered: outcome.delivered,
      attempts: existing.attempts + outcome.attempts,
      nextRetryAt: outcome.delivered ? null : new Date(Date.now() + 60_000),
    },
  });

  return {
    id: updated.id,
    transaction_id: updated.transactionId,
    wallet_id: updated.walletId,
    event: updated.event,
    target_url: updated.targetUrl,
    status_code: updated.statusCode,
    delivered: updated.delivered,
    attempts: updated.attempts,
    created_at: updated.createdAt.toISOString(),
  };
}
