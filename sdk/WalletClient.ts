import crypto from 'node:crypto';

export interface WalletClientOptions {
  baseUrl: string;
  appId: string;
  secretKey: string;
  timeoutMs?: number;
}

export interface SessionResponse {
  session_id: string;
  token: string;
  wallet_id: string;
  currency: string;
  is_sandbox: boolean;
  expires_at: string;
  expires_in: number;
}

export interface BalanceResponse {
  wallet_id: string;
  balance: string;
  held_balance: string;
  currency: string;
  status: 'ACTIVE' | 'FROZEN';
  is_sandbox: boolean;
}

export interface PointInTimeBalanceResponse {
  wallet_id: string;
  currency: string;
  timestamp: string;
  balance: string;
  held_balance: string;
  total_balance: string;
  transactions_count: number;
}

export interface WalletSummaryResponse {
  wallet_id: string;
  balance: string;
  held_balance: string;
  total_balance: string;
  currency: string;
  status: 'ACTIVE' | 'FROZEN';
  is_sandbox: boolean;
  recent_transaction_count_24h: number;
  total_transaction_count: number;
  updated_at: string;
}

export type WalletTransactionType =
  | 'DEBIT'
  | 'CREDIT'
  | 'ROLLBACK'
  | 'HOLD'
  | 'CAPTURE'
  | 'RELEASE'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN';

export interface WalletTransactionResponse {
  id: string;
  transaction_id: string;
  original_transaction_id: string | null;
  wallet_id: string;
  type: WalletTransactionType;
  status: 'COMPLETED' | 'NO_OP';
  amount: string;
  balance_before: string;
  balance_after: string;
  balance: string;
  held_balance_before: string;
  held_balance_after: string;
  held_balance: string;
  currency: string;
  metadata: unknown;
  expires_at: string | null;
  created_at: string;
}

export interface WebhookDeliveryResponse {
  id: string;
  transaction_id: string;
  wallet_id: string;
  event: string;
  target_url: string;
  status_code: number | null;
  delivered: boolean;
  attempts: number;
  created_at: string;
}

export interface CursorPaginatedResponse<T> {
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface JsonLedgerExportResponse {
  wallet_id: string;
  currency: string;
  exported_at: string;
  items: WalletTransactionResponse[];
}

export interface CursorPaginationParams {
  limit?: number;
  cursor?: string;
}

export interface ListTransactionsParams extends CursorPaginationParams {
  type?: WalletTransactionType;
}

export interface AmountMutationParams {
  amount: bigint | number | string;
  currency?: string;
  ttlSeconds?: number;
  transactionId?: string;
  metadata?: Record<string, unknown>;
}

export interface HoldResolutionParams {
  holdTransactionId: string;
  amount?: bigint | number | string;
  currency?: string;
  transactionId?: string;
  metadata?: Record<string, unknown>;
}

export interface TransferParams {
  destinationWalletId: string;
  amount: bigint | number | string;
  currency?: string;
  transactionId?: string;
  metadata?: Record<string, unknown>;
}

export interface TransferResponse {
  transaction_id: string;
  source: WalletTransactionResponse;
  destination: WalletTransactionResponse;
}

export interface RevokeSessionResponse {
  session_id: string;
  revoked: boolean;
  revoked_at: string;
}

export interface RollbackParams {
  originalTransactionId: string;
  currency?: string;
  transactionId?: string;
  metadata?: Record<string, unknown>;
}

export interface BatchItemParams {
  walletId: string;
  type: 'DEBIT' | 'CREDIT';
  amount: bigint | number | string;
  currency?: string;
  transactionId?: string;
  metadata?: Record<string, unknown>;
}

export interface BatchParams {
  batchId?: string;
  items: BatchItemParams[];
}

export interface BatchMutationResponse {
  batch_id: string;
  count: number;
  items: WalletTransactionResponse[];
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
  nextCursor?: string | null;
  hasMore?: boolean;
  error?: {
    code?: string;
    message?: string;
    requestId?: string;
    details?: unknown;
  };
}

const HEX_SHA256_REGEX = /^[0-9a-fA-F]{64}$/;

export class WalletApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'WalletApiError';
  }
}

export class WalletClient {
  private readonly baseUrl: string;
  private readonly appId: string;
  private readonly secretKey: string;
  private readonly timeoutMs: number;

  constructor(options: WalletClientOptions) {
    if (!options.baseUrl || !options.appId || !options.secretKey) {
      throw new Error('WalletClient requires baseUrl, appId, and secretKey');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.appId = options.appId;
    this.secretKey = options.secretKey;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  static verifyWebhookSignature(
    rawBody: string | Buffer,
    signatureHeader: string,
    secretKey: string,
    timestampHeader?: string,
  ): boolean {
    if (!HEX_SHA256_REGEX.test(signatureHeader)) {
      return false;
    }
    const payload = timestampHeader
      ? Buffer.concat([
          Buffer.from(`${timestampHeader}.`, 'utf8'),
          typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody,
        ])
      : rawBody;
    const expected = crypto.createHmac('sha256', secretKey).update(payload).digest();
    const provided = Buffer.from(signatureHeader, 'hex');
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  }

  async createSession(userId: string, currency = 'EUR'): Promise<SessionResponse> {
    return this.request<SessionResponse>('/api/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, app_id: this.appId, currency }),
      signed: true,
    });
  }

  async revokeSession(sessionToken: string): Promise<RevokeSessionResponse> {
    return this.request<RevokeSessionResponse>('/api/v1/sessions/revoke', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify({}),
      signed: true,
    });
  }

  async getBalance(sessionToken: string, currency?: string): Promise<BalanceResponse> {
    const qs = currency ? `?currency=${encodeURIComponent(currency)}` : '';
    return this.request<BalanceResponse>(`/api/v1/wallet/balance${qs}`, {
      method: 'GET',
      sessionToken,
      signed: true,
    });
  }

  async getBalanceAt(
    sessionToken: string,
    timestamp: string | Date,
    currency?: string,
  ): Promise<PointInTimeBalanceResponse> {
    const iso = timestamp instanceof Date ? timestamp.toISOString() : timestamp;
    const qs = new URLSearchParams({ timestamp: iso });
    if (currency !== undefined) qs.set('currency', currency);
    return this.request<PointInTimeBalanceResponse>(`/api/v1/wallet/balance-at?${qs.toString()}`, {
      method: 'GET',
      sessionToken,
      signed: true,
    });
  }

  async getSummary(sessionToken: string): Promise<WalletSummaryResponse> {
    return this.request<WalletSummaryResponse>('/api/v1/wallet/summary', {
      method: 'GET',
      sessionToken,
      signed: true,
    });
  }

  async listTransactions(
    sessionToken: string,
    params: ListTransactionsParams = {},
  ): Promise<CursorPaginatedResponse<WalletTransactionResponse>> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.cursor !== undefined) qs.set('cursor', params.cursor);
    if (params.type !== undefined) qs.set('type', params.type);
    const querySuffix = qs.size > 0 ? `?${qs.toString()}` : '';

    return this.requestPage<WalletTransactionResponse>(
      `/api/v1/wallet/transactions${querySuffix}`,
      sessionToken,
    );
  }

  async listWebhooks(
    sessionToken: string,
    params: CursorPaginationParams = {},
  ): Promise<CursorPaginatedResponse<WebhookDeliveryResponse>> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.cursor !== undefined) qs.set('cursor', params.cursor);
    const querySuffix = qs.size > 0 ? `?${qs.toString()}` : '';

    return this.requestPage<WebhookDeliveryResponse>(
      `/api/v1/wallet/webhooks${querySuffix}`,
      sessionToken,
    );
  }

  async exportTransactionsCsv(sessionToken: string, type?: WalletTransactionType): Promise<string> {
    const qs = new URLSearchParams({ format: 'csv' });
    if (type !== undefined) qs.set('type', type);
    return this.requestText(`/api/v1/wallet/transactions/export?${qs.toString()}`, sessionToken);
  }

  async exportTransactionsJson(
    sessionToken: string,
    type?: WalletTransactionType,
  ): Promise<JsonLedgerExportResponse> {
    const qs = new URLSearchParams({ format: 'json' });
    if (type !== undefined) qs.set('type', type);
    return this.request<JsonLedgerExportResponse>(`/api/v1/wallet/transactions/export?${qs.toString()}`, {
      method: 'GET',
      sessionToken,
      signed: true,
    });
  }

  async debit(sessionToken: string, params: AmountMutationParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      amount: typeof params.amount === 'bigint' ? params.amount.toString() : params.amount,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/debit', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async credit(sessionToken: string, params: AmountMutationParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      amount: typeof params.amount === 'bigint' ? params.amount.toString() : params.amount,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/credit', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async rollback(sessionToken: string, params: RollbackParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      original_transaction_id: params.originalTransactionId,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/rollback', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async hold(sessionToken: string, params: AmountMutationParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      amount: typeof params.amount === 'bigint' ? params.amount.toString() : params.amount,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.ttlSeconds !== undefined ? { ttlSeconds: params.ttlSeconds } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/hold', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async capture(sessionToken: string, params: HoldResolutionParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      hold_transaction_id: params.holdTransactionId,
      ...(params.amount !== undefined
        ? { amount: typeof params.amount === 'bigint' ? params.amount.toString() : params.amount }
        : {}),
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/capture', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async transfer(sessionToken: string, params: TransferParams): Promise<TransferResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      destination_wallet_id: params.destinationWalletId,
      amount: typeof params.amount === 'bigint' ? params.amount.toString() : params.amount,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<TransferResponse>('/api/v1/wallet/transfer', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async retryWebhook(sessionToken: string, deliveryId: string): Promise<WebhookDeliveryResponse> {
    return this.request<WebhookDeliveryResponse>(`/api/v1/wallet/webhooks/${deliveryId}/retry`, {
      method: 'POST',
      sessionToken,
      body: JSON.stringify({}),
      signed: true,
    });
  }

  async release(sessionToken: string, params: HoldResolutionParams): Promise<WalletTransactionResponse> {
    const payload = {
      transaction_id: params.transactionId ?? crypto.randomUUID(),
      hold_transaction_id: params.holdTransactionId,
      ...(params.currency !== undefined ? { currency: params.currency } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    };

    return this.request<WalletTransactionResponse>('/api/v1/wallet/release', {
      method: 'POST',
      sessionToken,
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  async batch(params: BatchParams): Promise<BatchMutationResponse> {
    const payload = {
      batch_id: params.batchId ?? crypto.randomUUID(),
      items: params.items.map((item) => ({
        transaction_id: item.transactionId ?? crypto.randomUUID(),
        wallet_id: item.walletId,
        type: item.type,
        amount: typeof item.amount === 'bigint' ? item.amount.toString() : item.amount,
        ...(item.currency !== undefined ? { currency: item.currency } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
      })),
    };

    return this.request<BatchMutationResponse>('/api/v1/wallet/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
      signed: true,
    });
  }

  private sign(timestamp: string, rawBody: string): string {
    return crypto
      .createHmac('sha256', this.secretKey)
      .update(`${timestamp}.${rawBody}`, 'utf8')
      .digest('hex');
  }

  private buildSignedHeaders(sessionToken?: string, body?: string): Record<string, string> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (sessionToken) {
      headers['authorization'] = `Bearer ${sessionToken}`;
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    headers['x-app-id'] = this.appId;
    headers['x-timestamp'] = timestamp;
    headers['x-signature'] = this.sign(timestamp, body ?? '');
    return headers;
  }

  private async requestText(endpoint: string, sessionToken: string): Promise<string> {
    const headers = this.buildSignedHeaders(sessionToken);
    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const parsed = (await response.json().catch(() => ({}))) as ApiEnvelope<unknown>;
      throw new WalletApiError(
        response.status,
        parsed.error?.code ?? 'HTTP_ERROR',
        parsed.error?.message ?? `Request failed with status ${response.status}`,
        parsed.error?.requestId ?? response.headers.get('x-request-id') ?? undefined,
        parsed.error?.details,
      );
    }

    return response.text();
  }

  private async requestPage<T>(
    endpoint: string,
    sessionToken: string,
  ): Promise<CursorPaginatedResponse<T>> {
    const headers = { accept: 'application/json', ...this.buildSignedHeaders(sessionToken) };
    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const parsed = (await response.json().catch(() => ({}))) as ApiEnvelope<T[]>;
    const headerRequestId = response.headers.get('x-request-id') ?? undefined;

    if (!response.ok || parsed.success === false) {
      throw new WalletApiError(
        response.status,
        parsed.error?.code ?? 'HTTP_ERROR',
        parsed.error?.message ?? `Request failed with status ${response.status}`,
        parsed.error?.requestId ?? headerRequestId,
        parsed.error?.details,
      );
    }

    return {
      data: parsed.data ?? [],
      nextCursor: parsed.nextCursor ?? null,
      hasMore: Boolean(parsed.hasMore),
    };
  }

  private async request<T>(
    endpoint: string,
    options: {
      method: 'GET' | 'POST';
      sessionToken?: string;
      body?: string;
      signed: boolean;
    },
  ): Promise<T> {
    const headers: Record<string, string> = options.signed
      ? { accept: 'application/json', ...this.buildSignedHeaders(options.sessionToken, options.body) }
      : {
          accept: 'application/json',
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.sessionToken ? { authorization: `Bearer ${options.sessionToken}` } : {}),
        };

    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method: options.method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const parsed = (await response.json().catch(() => ({}))) as ApiEnvelope<T>;
    const headerRequestId = response.headers.get('x-request-id') ?? undefined;

    if (!response.ok || parsed.success === false) {
      throw new WalletApiError(
        response.status,
        parsed.error?.code ?? 'HTTP_ERROR',
        parsed.error?.message ?? `Request failed with status ${response.status}`,
        parsed.error?.requestId ?? headerRequestId,
        parsed.error?.details,
      );
    }

    return parsed.data !== undefined ? parsed.data : (parsed as unknown as T);
  }
}
