import crypto from 'node:crypto';
import { prisma } from '../db';
import { logger } from '../logger';
import { decrypt } from '../utils/crypto';
import type { TransactionResponse } from './wallet.service';

export type WebhookEventType = 'wallet.debited' | 'wallet.credited' | 'wallet.rollback';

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

export function signWebhookPayload(secretKey: string, rawBody: string): string {
  return crypto.createHmac('sha256', secretKey).update(rawBody, 'utf8').digest('hex');
}

export async function deliverWebhookWithRetryOutcome(
  webhookUrl: string,
  rawBody: string,
  signature: string,
  event: WebhookEventType,
  options: WebhookRetryOptions = {},
): Promise<WebhookDeliveryOutcome> {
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
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-event': event,
          'x-webhook-signature': signature,
        },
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
 * Asynchronously signs, delivers, and logs a webhook after a ledger transaction commits.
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
      const signature = signWebhookPayload(secretKey, rawBody);

      const outcome = await deliverWebhookWithRetryOutcome(
        app.webhookUrl,
        rawBody,
        signature,
        event,
        options,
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
      logger.error({ appId, errorName }, 'webhook_dispatch_error');
    }
  })();
}
