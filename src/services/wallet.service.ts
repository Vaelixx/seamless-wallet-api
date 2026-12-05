import crypto from 'node:crypto';
import {
  Prisma,
  type Transaction,
  type TransactionStatus,
  type TransactionType,
  type WalletStatus,
} from '@prisma/client';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { prisma } from '../db';
import { AppError } from '../errors';
import { hasAppScope } from '../middleware/requireScope';
import { hashToken } from '../utils/crypto';
import { DEFAULT_HOLD_TTL_SECONDS, MAX_PG_BIGINT } from '../validation';
import type { CursorPage } from './audit.service';
import { dispatchWebhook } from './webhook';

interface LockedWalletRow {
  id: string;
  user_id: string;
  balance: bigint;
  held_balance: bigint;
  currency: string;
  status: WalletStatus;
  is_sandbox: boolean;
  max_transaction_amount?: bigint | null;
  daily_spend_limit?: bigint | null;
  created_at: Date;
  updated_at: Date;
}

interface OverdueHoldRow {
  id: string;
  transaction_id: string;
  wallet_id: string;
  app_id: string;
  amount: bigint;
  currency: string;
}

export interface MutationContext {
  walletId: string;
  appId: string;
  sessionId: string;
  appIsSandbox: boolean;
}

export interface DebitOrCreditInput extends MutationContext {
  transactionId: string;
  amount: bigint;
  currency?: string | undefined;
  ttlSeconds?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface HoldResolutionInput extends MutationContext {
  transactionId: string;
  holdTransactionId: string;
  amount?: bigint | undefined;
  currency?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface TransferInput extends MutationContext {
  transactionId: string;
  destinationWalletId: string;
  amount: bigint;
  currency?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface TransferResponse {
  transaction_id: string;
  source: TransactionResponse;
  destination: TransactionResponse;
}

export interface RollbackInput extends MutationContext {
  transactionId: string;
  originalTransactionId: string;
  currency?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface BatchMutationItemInput {
  transaction_id: string;
  wallet_id: string;
  type: 'DEBIT' | 'CREDIT';
  amount: bigint;
  currency?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface BatchMutationInput {
  appId: string;
  appIsSandbox: boolean;
  appScopes: readonly string[];
  batchId: string;
  items: BatchMutationItemInput[];
}

export interface ListTransactionsQuery {
  limit: number;
  cursor?: string | undefined;
  type?: TransactionType | undefined;
}

export interface TransactionResponse {
  id: string;
  transaction_id: string;
  original_transaction_id: string | null;
  wallet_id: string;
  type: TransactionType;
  status: TransactionStatus;
  amount: string;
  balance_before: string;
  balance_after: string;
  balance: string;
  held_balance_before: string;
  held_balance_after: string;
  held_balance: string;
  currency: string;
  metadata: Prisma.JsonValue;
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

export interface WalletSummaryResponse {
  wallet_id: string;
  balance: string;
  held_balance: string;
  total_balance: string;
  currency: string;
  status: WalletStatus;
  is_sandbox: boolean;
  recent_transaction_count_24h: number;
  total_transaction_count: number;
  updated_at: string;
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

export interface BatchMutationResponse {
  batch_id: string;
  count: number;
  items: TransactionResponse[];
}

interface CanonicalRequestSpec {
  walletId: string;
  appId: string;
  type: TransactionType;
  requestAmount: bigint | null;
  currency: string;
  originalTransactionId: string | null;
}

const HEX_SHA256_REGEX = /^[0-9a-fA-F]{64}$/;

export function computeCanonicalRequestHash(spec: CanonicalRequestSpec): string {
  const canonical = JSON.stringify({
    walletId: spec.walletId,
    appId: spec.appId,
    type: spec.type,
    amount: spec.requestAmount !== null ? spec.requestAmount.toString() : null,
    currency: spec.currency,
    originalTransactionId: spec.originalTransactionId,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function hashesMatchConstantTime(hashA: string, hashB: string): boolean {
  if (!HEX_SHA256_REGEX.test(hashA) || !HEX_SHA256_REGEX.test(hashB)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(hashA, 'hex'), Buffer.from(hashB, 'hex'));
}

function formatTransactionResponse(tx: Transaction): TransactionResponse {
  return {
    id: tx.id,
    transaction_id: tx.transactionId,
    original_transaction_id: tx.originalTransactionId,
    wallet_id: tx.walletId,
    type: tx.type,
    status: tx.status,
    amount: tx.amount.toString(),
    balance_before: tx.balanceBefore.toString(),
    balance_after: tx.balanceAfter.toString(),
    balance: tx.balanceAfter.toString(),
    held_balance_before: tx.heldBalanceBefore.toString(),
    held_balance_after: tx.heldBalanceAfter.toString(),
    held_balance: tx.heldBalanceAfter.toString(),
    currency: tx.currency,
    metadata: tx.metadata,
    expires_at: tx.expiresAt ? tx.expiresAt.toISOString() : null,
    created_at: tx.createdAt.toISOString(),
  };
}

function assertCurrencyMatch(walletCurrency: string, requestedCurrency?: string): void {
  if (requestedCurrency !== undefined && requestedCurrency !== walletCurrency) {
    throw new AppError(
      400,
      'CURRENCY_MISMATCH',
      `Request currency (${requestedCurrency}) does not match wallet currency (${walletCurrency})`,
    );
  }
}

function assertEnvironmentMatch(appIsSandbox: boolean, walletIsSandbox: boolean): void {
  if (appIsSandbox !== walletIsSandbox) {
    throw new AppError(
      403,
      'ENVIRONMENT_MISMATCH',
      'Sandbox apps can only access sandbox wallets, and production apps can only access production wallets',
    );
  }
}

export function escapeCsvCell(raw: string): string {
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

async function lockWalletForUpdate(
  tx: Prisma.TransactionClient,
  walletId: string,
  options?: { appIsSandbox?: boolean; requestedCurrency?: string | undefined },
) {
  const rows = await tx.$queryRaw<LockedWalletRow[]>`
    SELECT * FROM wallets WHERE id = ${walletId}::uuid FOR UPDATE
  `;

  const wallet = rows[0];
  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
  }

  const isSandbox = Boolean(wallet.is_sandbox);
  if (options?.appIsSandbox !== undefined) {
    assertEnvironmentMatch(options.appIsSandbox, isSandbox);
  }
  if (options?.requestedCurrency !== undefined) {
    assertCurrencyMatch(wallet.currency, options.requestedCurrency);
  }

  return {
    id: wallet.id,
    balance: typeof wallet.balance === 'bigint' ? wallet.balance : BigInt(wallet.balance),
    heldBalance:
      typeof wallet.held_balance === 'bigint' ? wallet.held_balance : BigInt(wallet.held_balance ?? 0),
    currency: wallet.currency,
    status: wallet.status,
    isSandbox,
    maxTransactionAmount:
      wallet.max_transaction_amount != null
        ? typeof wallet.max_transaction_amount === 'bigint'
          ? wallet.max_transaction_amount
          : BigInt(wallet.max_transaction_amount)
        : null,
    dailySpendLimit:
      wallet.daily_spend_limit != null
        ? typeof wallet.daily_spend_limit === 'bigint'
          ? wallet.daily_spend_limit
          : BigInt(wallet.daily_spend_limit)
        : null,
  };
}

async function enforceWalletSpendingLimits(
  tx: Prisma.TransactionClient,
  wallet: {
    id: string;
    maxTransactionAmount: bigint | null;
    dailySpendLimit: bigint | null;
  },
  totalRequestedSpend: bigint,
  perItemAmounts: readonly bigint[] = [totalRequestedSpend],
): Promise<void> {
  if (wallet.maxTransactionAmount !== null) {
    for (const itemAmt of perItemAmounts) {
      if (itemAmt > wallet.maxTransactionAmount) {
        throw new AppError(
          403,
          'WALLET_LIMIT_EXCEEDED',
          `Amount exceeds wallet per-transaction limit of ${wallet.maxTransactionAmount.toString()} minor units`,
        );
      }
    }
  }

  if (wallet.dailySpendLimit !== null && totalRequestedSpend > 0n) {
    const now = new Date();
    const startOfUtcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    const todaysRows = await tx.transaction.findMany({
      where: {
        walletId: wallet.id,
        status: 'COMPLETED',
        createdAt: { gte: startOfUtcDay },
        type: { in: ['DEBIT', 'HOLD', 'TRANSFER_OUT', 'ROLLBACK', 'RELEASE'] },
      },
      select: {
        transactionId: true,
        originalTransactionId: true,
        type: true,
        amount: true,
      },
    });

    const todaysSpendIds = new Set<string>();
    let netDailySpend = 0n;

    for (const row of todaysRows) {
      if (row.type === 'DEBIT' || row.type === 'HOLD' || row.type === 'TRANSFER_OUT') {
        todaysSpendIds.add(row.transactionId);
        netDailySpend += row.amount;
      }
    }

    for (const row of todaysRows) {
      if (
        (row.type === 'ROLLBACK' || row.type === 'RELEASE') &&
        row.originalTransactionId !== null &&
        todaysSpendIds.has(row.originalTransactionId)
      ) {
        netDailySpend -= row.amount;
      }
    }

    if (netDailySpend < 0n) {
      netDailySpend = 0n;
    }

    if (netDailySpend + totalRequestedSpend > wallet.dailySpendLimit) {
      throw new AppError(
        403,
        'WALLET_LIMIT_EXCEEDED',
        `Transaction exceeds wallet daily spend limit of ${wallet.dailySpendLimit.toString()} minor units`,
      );
    }
  }
}

async function enforceAppSpendingLimits(
  tx: Prisma.TransactionClient,
  appId: string,
  totalRequestedSpend: bigint,
  perItemAmounts: readonly bigint[] = [totalRequestedSpend],
): Promise<void> {
  const app = await tx.app.findUnique({
    where: { id: appId },
    select: { maxTransactionAmount: true, dailySpendLimit: true },
  });

  if (!app) {
    throw new AppError(404, 'APP_NOT_FOUND', 'App not found');
  }

  if (app.maxTransactionAmount !== null) {
    const maxLimit = app.maxTransactionAmount;
    for (const itemAmt of perItemAmounts) {
      if (itemAmt > maxLimit) {
        throw new AppError(
          403,
          'LIMIT_EXCEEDED',
          `Amount exceeds per-transaction limit of ${maxLimit.toString()} minor units`,
        );
      }
    }
  }

  if (app.dailySpendLimit !== null && totalRequestedSpend > 0n) {
    await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId}::uuid FOR UPDATE`;

    const now = new Date();
    const startOfUtcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    const todaysRows = await tx.transaction.findMany({
      where: {
        appId,
        status: 'COMPLETED',
        createdAt: { gte: startOfUtcDay },
        type: { in: ['DEBIT', 'HOLD', 'TRANSFER_OUT', 'ROLLBACK', 'RELEASE'] },
      },
      select: {
        transactionId: true,
        originalTransactionId: true,
        type: true,
        amount: true,
      },
    });

    const todaysSpendIds = new Set<string>();
    let netDailySpend = 0n;

    for (const row of todaysRows) {
      if (row.type === 'DEBIT' || row.type === 'HOLD' || row.type === 'TRANSFER_OUT') {
        todaysSpendIds.add(row.transactionId);
        netDailySpend += row.amount;
      }
    }

    for (const row of todaysRows) {
      if (
        (row.type === 'ROLLBACK' || row.type === 'RELEASE') &&
        row.originalTransactionId !== null &&
        todaysSpendIds.has(row.originalTransactionId)
      ) {
        netDailySpend -= row.amount;
      }
    }

    if (netDailySpend < 0n) {
      netDailySpend = 0n;
    }

    if (netDailySpend + totalRequestedSpend > app.dailySpendLimit) {
      throw new AppError(
        403,
        'LIMIT_EXCEEDED',
        `Transaction exceeds daily spend limit of ${app.dailySpendLimit.toString()} minor units`,
      );
    }
  }
}

function assertIdempotentMatch(
  existing: Transaction,
  spec: CanonicalRequestSpec,
  incomingRequestHash: string,
): TransactionResponse {
  if (existing.requestHash !== null) {
    if (!hashesMatchConstantTime(existing.requestHash, incomingRequestHash)) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'transaction_id was already processed with a different request payload',
      );
    }
    return formatTransactionResponse(existing);
  }

  const matchesLegacy =
    existing.walletId === spec.walletId &&
    existing.appId === spec.appId &&
    existing.type === spec.type &&
    existing.currency === spec.currency &&
    (spec.requestAmount === null || existing.amount === spec.requestAmount) &&
    existing.originalTransactionId === spec.originalTransactionId;

  if (!matchesLegacy) {
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'transaction_id was already processed with a different request payload',
    );
  }

  return formatTransactionResponse(existing);
}

async function handleUniqueConstraintRace(
  err: unknown,
  transactionId: string,
  spec: CanonicalRequestSpec,
  incomingRequestHash: string,
): Promise<TransactionResponse> {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const existing = await prisma.transaction.findUnique({ where: { transactionId } });
    if (existing) {
      return assertIdempotentMatch(existing, spec, incomingRequestHash);
    }
    if (spec.originalTransactionId) {
      const existingLinked = await prisma.transaction.findUnique({
        where: { originalTransactionId: spec.originalTransactionId },
      });
      if (existingLinked) {
        if (existingLinked.walletId !== spec.walletId || existingLinked.appId !== spec.appId) {
          throw new AppError(
            403,
            'TRANSACTION_OWNERSHIP_MISMATCH',
            'Referenced transaction belongs to another wallet or app',
          );
        }
        if (existingLinked.type !== spec.type) {
          throw new AppError(
            409,
            'HOLD_ALREADY_FINALIZED',
            `Transaction already finalized as ${existingLinked.type}`,
          );
        }
        return formatTransactionResponse(existingLinked);
      }
    }
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Concurrent duplicate transaction conflict');
  }
  throw err;
}

export async function createSession(userId: string, appId: string, currency: string) {
  const [user, wallet, app] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true },
    }),
    prisma.wallet.findUnique({
      where: { userId_currency: { userId, currency } },
      select: { id: true, currency: true, status: true, isSandbox: true },
    }),
    prisma.app.findUnique({
      where: { id: appId },
      select: { id: true, isActive: true, isSandbox: true },
    }),
  ]);

  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }
  if (!user.isActive) {
    throw new AppError(403, 'USER_INACTIVE', 'User account is inactive');
  }
  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', `Wallet not found for user in currency ${currency}`);
  }
  if (!app) {
    throw new AppError(404, 'APP_NOT_FOUND', 'App not found');
  }
  if (!app.isActive) {
    throw new AppError(403, 'APP_INACTIVE', 'App is inactive');
  }

  assertEnvironmentMatch(app.isSandbox, wallet.isSandbox);

  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + config.SESSION_TTL_SECONDS * 1000);

  const token = jwt.sign(
    {
      sub: user.id,
      wallet_id: wallet.id,
      app_id: app.id,
      currency: wallet.currency,
      jti: sessionId,
    },
    config.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: config.SESSION_TTL_SECONDS,
    },
  );

  const session = await prisma.session.create({
    data: {
      id: sessionId,
      tokenHash: hashToken(token),
      userId: user.id,
      walletId: wallet.id,
      appId: app.id,
      expiresAt,
    },
  });

  return {
    session_id: session.id,
    token,
    wallet_id: wallet.id,
    currency: wallet.currency,
    is_sandbox: wallet.isSandbox,
    expires_at: session.expiresAt.toISOString(),
    expires_in: config.SESSION_TTL_SECONDS,
  };
}

export async function revokeSession(sessionId: string, appId: string) {
  const existing = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { id: true, appId: true, revokedAt: true },
  });

  if (!existing || existing.appId !== appId) {
    throw new AppError(404, 'SESSION_NOT_FOUND', 'Session not found');
  }

  const revokedAt = existing.revokedAt ?? new Date();
  if (!existing.revokedAt) {
    await prisma.session.update({
      where: { id: sessionId },
      data: { revokedAt },
    });
  }

  return {
    session_id: sessionId,
    revoked: true,
    revoked_at: revokedAt.toISOString(),
  };
}

export async function getBalance(walletId: string, requestedCurrency?: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { id: walletId },
    select: {
      id: true,
      balance: true,
      heldBalance: true,
      currency: true,
      status: true,
      isSandbox: true,
    },
  });

  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
  }

  assertCurrencyMatch(wallet.currency, requestedCurrency);

  return {
    wallet_id: wallet.id,
    balance: wallet.balance.toString(),
    held_balance: wallet.heldBalance.toString(),
    currency: wallet.currency,
    status: wallet.status,
    is_sandbox: wallet.isSandbox,
  };
}

export async function getWalletBalanceAt(
  walletId: string,
  asOfDate: Date,
  requestedCurrency?: string,
): Promise<PointInTimeBalanceResponse> {
  const wallet = await prisma.wallet.findUnique({
    where: { id: walletId },
    select: { id: true, currency: true },
  });

  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
  }

  assertCurrencyMatch(wallet.currency, requestedCurrency);

  const buckets = await prisma.transaction.groupBy({
    by: ['type'],
    where: {
      walletId,
      status: 'COMPLETED',
      createdAt: { lte: asOfDate },
    },
    _sum: { amount: true },
    _count: { _all: true },
  });

  let availableBalance = 0n;
  let heldBalance = 0n;
  let transactionsCount = 0;

  for (const bucket of buckets) {
    const sum = bucket._sum.amount ?? 0n;
    transactionsCount += bucket._count._all;

    switch (bucket.type) {
      case 'CREDIT':
      case 'ROLLBACK':
      case 'TRANSFER_IN':
        availableBalance += sum;
        break;
      case 'DEBIT':
      case 'TRANSFER_OUT':
        availableBalance -= sum;
        break;
      case 'HOLD':
        availableBalance -= sum;
        heldBalance += sum;
        break;
      case 'CAPTURE':
        heldBalance -= sum;
        break;
      case 'RELEASE':
        availableBalance += sum;
        heldBalance -= sum;
        break;
    }
  }

  return {
    wallet_id: wallet.id,
    currency: wallet.currency,
    timestamp: asOfDate.toISOString(),
    balance: availableBalance.toString(),
    held_balance: heldBalance.toString(),
    total_balance: (availableBalance + heldBalance).toString(),
    transactions_count: transactionsCount,
  };
}

export async function getWalletSummary(walletId: string): Promise<WalletSummaryResponse> {
  const since24h = new Date(Date.now() - 86_400_000);

  const [wallet, recentCount, totalCount] = await Promise.all([
    prisma.wallet.findUnique({
      where: { id: walletId },
      select: {
        id: true,
        balance: true,
        heldBalance: true,
        currency: true,
        status: true,
        isSandbox: true,
        updatedAt: true,
      },
    }),
    prisma.transaction.count({
      where: { walletId, createdAt: { gte: since24h } },
    }),
    prisma.transaction.count({
      where: { walletId },
    }),
  ]);

  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
  }

  return {
    wallet_id: wallet.id,
    balance: wallet.balance.toString(),
    held_balance: wallet.heldBalance.toString(),
    total_balance: (wallet.balance + wallet.heldBalance).toString(),
    currency: wallet.currency,
    status: wallet.status,
    is_sandbox: wallet.isSandbox,
    recent_transaction_count_24h: recentCount,
    total_transaction_count: totalCount,
    updated_at: wallet.updatedAt.toISOString(),
  };
}

export async function listWalletTransactions(
  walletId: string,
  query: ListTransactionsQuery,
): Promise<CursorPage<TransactionResponse>> {
  const { limit, cursor, type } = query;

  const where: Prisma.TransactionWhereInput = {
    walletId,
    ...(type !== undefined ? { type } : {}),
  };

  const rows = await prisma.transaction.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const pageItems = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = pageItems[pageItems.length - 1];

  return {
    data: pageItems.map(formatTransactionResponse),
    nextCursor: hasMore && lastItem ? lastItem.id : null,
    hasMore,
  };
}

export async function listWalletWebhooks(
  walletId: string,
  appId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<CursorPage<WebhookDeliveryResponse>> {
  const { limit, cursor } = query;
  const rows = await prisma.webhookDelivery.findMany({
    where: { walletId, appId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];

  return {
    data: slice.map((r) => ({
      id: r.id,
      transaction_id: r.transactionId,
      wallet_id: r.walletId,
      event: r.event,
      target_url: r.targetUrl,
      status_code: r.statusCode,
      delivered: r.delivered,
      attempts: r.attempts,
      created_at: r.createdAt.toISOString(),
    })),
    nextCursor: hasMore && last ? last.id : null,
    hasMore,
  };
}

export async function exportWalletTransactionsCsv(
  walletId: string,
  type?: TransactionType,
): Promise<string> {
  const rows = await prisma.transaction.findMany({
    where: {
      walletId,
      ...(type !== undefined ? { type } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });

  const header = 'id,type,amount,currency,status,createdAt,metadata';
  const lines = rows.map((tx) => {
    const serializedMetadata =
      tx.metadata !== null && tx.metadata !== undefined ? JSON.stringify(tx.metadata) : '';
    return [
      escapeCsvCell(tx.id),
      escapeCsvCell(tx.type),
      escapeCsvCell(tx.amount.toString()),
      escapeCsvCell(tx.currency),
      escapeCsvCell(tx.status),
      escapeCsvCell(tx.createdAt.toISOString()),
      escapeCsvCell(serializedMetadata),
    ].join(',');
  });

  return [header, ...lines].join('\n');
}

export async function exportWalletTransactionsJson(walletId: string, type?: TransactionType) {
  const [wallet, rows] = await Promise.all([
    prisma.wallet.findUnique({
      where: { id: walletId },
      select: { id: true, currency: true },
    }),
    prisma.transaction.findMany({
      where: {
        walletId,
        ...(type !== undefined ? { type } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ]);

  if (!wallet) {
    throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
  }

  return {
    wallet_id: wallet.id,
    currency: wallet.currency,
    exported_at: new Date().toISOString(),
    items: rows.map(formatTransactionResponse),
  };
}

export async function debitWallet(input: DebitOrCreditInput): Promise<TransactionResponse> {
  const { walletId, appId, sessionId, appIsSandbox, transactionId, amount, currency, metadata } = input;
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, walletId, {
        appIsSandbox,
        requestedCurrency: currency,
      });

      capturedSpec = {
        walletId,
        appId,
        type: 'DEBIT',
        requestAmount: amount,
        currency: wallet.currency,
        originalTransactionId: null,
      };
      capturedHash = computeCanonicalRequestHash(capturedSpec);

      const existing = await tx.transaction.findUnique({ where: { transactionId } });
      if (existing) {
        return { response: assertIdempotentMatch(existing, capturedSpec, capturedHash), isNew: false };
      }

      if (wallet.status === 'FROZEN') {
        throw new AppError(423, 'WALLET_FROZEN', 'Wallet is frozen; outgoing debits and holds are locked');
      }

      const tombstonedByRollback = await tx.transaction.findUnique({
        where: { originalTransactionId: transactionId },
      });
      if (tombstonedByRollback) {
        throw new AppError(
          409,
          'TRANSACTION_ALREADY_ROLLED_BACK',
          'Transaction was already rolled back before debit arrived',
        );
      }

      await enforceAppSpendingLimits(tx, appId, amount);
      await enforceWalletSpendingLimits(tx, wallet, amount);

      if (wallet.balance < amount) {
        throw new AppError(402, 'INSUFFICIENT_FUNDS', 'Insufficient wallet balance');
      }

      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore - amount;
      const heldSnapshot = wallet.heldBalance;

      await tx.wallet.update({
        where: { id: walletId },
        data: { balance: balanceAfter },
      });

      const created = await tx.transaction.create({
        data: {
          transactionId,
          requestHash: capturedHash,
          walletId,
          appId,
          sessionId,
          type: 'DEBIT',
          status: 'COMPLETED',
          amount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore: heldSnapshot,
          heldBalanceAfter: heldSnapshot,
          currency: wallet.currency,
          ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
      });

      return { response: formatTransactionResponse(created), isNew: true };
    });

    if (outcome.isNew) {
      dispatchWebhook(appId, 'wallet.debited', outcome.response);
    }
    return outcome.response;
  } catch (err) {
    if (!capturedHash) throw err;
    return handleUniqueConstraintRace(err, transactionId, capturedSpec, capturedHash);
  }
}

export async function creditWallet(input: DebitOrCreditInput): Promise<TransactionResponse> {
  const { walletId, appId, sessionId, appIsSandbox, transactionId, amount, currency, metadata } = input;
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, walletId, {
        appIsSandbox,
        requestedCurrency: currency,
      });

      capturedSpec = {
        walletId,
        appId,
        type: 'CREDIT',
        requestAmount: amount,
        currency: wallet.currency,
        originalTransactionId: null,
      };
      capturedHash = computeCanonicalRequestHash(capturedSpec);

      const existing = await tx.transaction.findUnique({ where: { transactionId } });
      if (existing) {
        return { response: assertIdempotentMatch(existing, capturedSpec, capturedHash), isNew: false };
      }

      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore + amount;
      const heldSnapshot = wallet.heldBalance;

      if (balanceAfter > MAX_PG_BIGINT) {
        throw new AppError(422, 'BALANCE_OVERFLOW', 'Resulting wallet balance exceeds maximum limit');
      }

      await tx.wallet.update({
        where: { id: walletId },
        data: { balance: balanceAfter },
      });

      const created = await tx.transaction.create({
        data: {
          transactionId,
          requestHash: capturedHash,
          walletId,
          appId,
          sessionId,
          type: 'CREDIT',
          status: 'COMPLETED',
          amount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore: heldSnapshot,
          heldBalanceAfter: heldSnapshot,
          currency: wallet.currency,
          ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
      });

      return { response: formatTransactionResponse(created), isNew: true };
    });

    if (outcome.isNew) {
      dispatchWebhook(appId, 'wallet.credited', outcome.response);
    }
    return outcome.response;
  } catch (err) {
    if (!capturedHash) throw err;
    return handleUniqueConstraintRace(err, transactionId, capturedSpec, capturedHash);
  }
}

export async function rollbackWallet(input: RollbackInput): Promise<TransactionResponse> {
  const {
    walletId,
    appId,
    sessionId,
    appIsSandbox,
    transactionId,
    originalTransactionId,
    currency,
    metadata,
  } = input;
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, walletId, {
        appIsSandbox,
        requestedCurrency: currency,
      });

      capturedSpec = {
        walletId,
        appId,
        type: 'ROLLBACK',
        requestAmount: null,
        currency: wallet.currency,
        originalTransactionId,
      };
      capturedHash = computeCanonicalRequestHash(capturedSpec);

      const existingByTxId = await tx.transaction.findUnique({ where: { transactionId } });
      if (existingByTxId) {
        return { response: assertIdempotentMatch(existingByTxId, capturedSpec, capturedHash), isNew: false };
      }

      const existingByOriginalId = await tx.transaction.findUnique({
        where: { originalTransactionId },
      });
      if (existingByOriginalId) {
        if (existingByOriginalId.walletId !== walletId || existingByOriginalId.appId !== appId) {
          throw new AppError(
            403,
            'TRANSACTION_OWNERSHIP_MISMATCH',
            'Rollback target belongs to another wallet or app',
          );
        }
        if (existingByOriginalId.type !== 'ROLLBACK') {
          throw new AppError(422, 'INVALID_ROLLBACK_TARGET', 'Only DEBIT transactions can be rolled back');
        }
        return { response: formatTransactionResponse(existingByOriginalId), isNew: false };
      }

      const originalTx = await tx.transaction.findUnique({
        where: { transactionId: originalTransactionId },
      });

      const heldSnapshot = wallet.heldBalance;

      if (!originalTx) {
        const balanceSnapshot = wallet.balance;
        const tombstone = await tx.transaction.create({
          data: {
            transactionId,
            originalTransactionId,
            requestHash: capturedHash,
            walletId,
            appId,
            sessionId,
            type: 'ROLLBACK',
            status: 'NO_OP',
            amount: 0n,
            balanceBefore: balanceSnapshot,
            balanceAfter: balanceSnapshot,
            heldBalanceBefore: heldSnapshot,
            heldBalanceAfter: heldSnapshot,
            currency: wallet.currency,
            ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
          },
        });
        return { response: formatTransactionResponse(tombstone), isNew: true };
      }

      if (originalTx.walletId !== walletId || originalTx.appId !== appId) {
        throw new AppError(
          403,
          'TRANSACTION_OWNERSHIP_MISMATCH',
          'Original transaction does not belong to this wallet and app',
        );
      }

      if (originalTx.type !== 'DEBIT') {
        throw new AppError(422, 'INVALID_ROLLBACK_TARGET', 'Only DEBIT transactions can be rolled back');
      }

      const refundAmount = originalTx.amount;
      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore + refundAmount;

      if (balanceAfter > MAX_PG_BIGINT) {
        throw new AppError(422, 'BALANCE_OVERFLOW', 'Resulting wallet balance exceeds maximum limit');
      }

      await tx.wallet.update({
        where: { id: walletId },
        data: { balance: balanceAfter },
      });

      const reversed = await tx.transaction.create({
        data: {
          transactionId,
          originalTransactionId,
          requestHash: capturedHash,
          walletId,
          appId,
          sessionId,
          type: 'ROLLBACK',
          status: 'COMPLETED',
          amount: refundAmount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore: heldSnapshot,
          heldBalanceAfter: heldSnapshot,
          currency: wallet.currency,
          ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
      });

      return { response: formatTransactionResponse(reversed), isNew: true };
    });

    if (outcome.isNew) {
      dispatchWebhook(appId, 'wallet.rollback', outcome.response);
    }
    return outcome.response;
  } catch (err) {
    if (!capturedHash) throw err;
    return handleUniqueConstraintRace(err, transactionId, capturedSpec, capturedHash);
  }
}

export async function holdWallet(input: DebitOrCreditInput): Promise<TransactionResponse> {
  const {
    walletId,
    appId,
    sessionId,
    appIsSandbox,
    transactionId,
    amount,
    currency,
    ttlSeconds,
    metadata,
  } = input;
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, walletId, {
        appIsSandbox,
        requestedCurrency: currency,
      });

      capturedSpec = {
        walletId,
        appId,
        type: 'HOLD',
        requestAmount: amount,
        currency: wallet.currency,
        originalTransactionId: null,
      };
      capturedHash = computeCanonicalRequestHash(capturedSpec);

      const existing = await tx.transaction.findUnique({ where: { transactionId } });
      if (existing) {
        return { response: assertIdempotentMatch(existing, capturedSpec, capturedHash), isNew: false };
      }

      if (wallet.status === 'FROZEN') {
        throw new AppError(423, 'WALLET_FROZEN', 'Wallet is frozen; outgoing debits and holds are locked');
      }

      const tombstonedByRollback = await tx.transaction.findUnique({
        where: { originalTransactionId: transactionId },
      });
      if (tombstonedByRollback) {
        throw new AppError(
          409,
          'TRANSACTION_ALREADY_ROLLED_BACK',
          'Transaction was already rolled back before hold arrived',
        );
      }

      await enforceAppSpendingLimits(tx, appId, amount);
      await enforceWalletSpendingLimits(tx, wallet, amount);

      if (wallet.balance < amount) {
        throw new AppError(402, 'INSUFFICIENT_FUNDS', 'Insufficient available wallet balance for hold');
      }

      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore - amount;
      const heldBalanceBefore = wallet.heldBalance;
      const heldBalanceAfter = heldBalanceBefore + amount;

      if (heldBalanceAfter > MAX_PG_BIGINT) {
        throw new AppError(422, 'BALANCE_OVERFLOW', 'Resulting held balance exceeds maximum limit');
      }

      const effectiveTtl = ttlSeconds ?? DEFAULT_HOLD_TTL_SECONDS;
      const expiresAt = new Date(Date.now() + effectiveTtl * 1000);

      await tx.wallet.update({
        where: { id: walletId },
        data: {
          balance: balanceAfter,
          heldBalance: heldBalanceAfter,
        },
      });

      const created = await tx.transaction.create({
        data: {
          transactionId,
          requestHash: capturedHash,
          walletId,
          appId,
          sessionId,
          type: 'HOLD',
          status: 'COMPLETED',
          amount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore,
          heldBalanceAfter,
          currency: wallet.currency,
          expiresAt,
          ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
      });

      return { response: formatTransactionResponse(created), isNew: true };
    });

    if (outcome.isNew) {
      dispatchWebhook(appId, 'wallet.held', outcome.response);
    }
    return outcome.response;
  } catch (err) {
    if (!capturedHash) throw err;
    return handleUniqueConstraintRace(err, transactionId, capturedSpec, capturedHash);
  }
}

async function resolveHoldWallet(
  input: HoldResolutionInput,
  resolutionType: 'CAPTURE' | 'RELEASE',
): Promise<TransactionResponse> {
  const {
    walletId,
    appId,
    sessionId,
    appIsSandbox,
    transactionId,
    holdTransactionId,
    amount: requestedCaptureAmount,
    currency,
    metadata,
  } = input;
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, walletId, {
        appIsSandbox,
        requestedCurrency: currency,
      });

      capturedSpec = {
        walletId,
        appId,
        type: resolutionType,
        requestAmount: resolutionType === 'CAPTURE' ? (requestedCaptureAmount ?? null) : null,
        currency: wallet.currency,
        originalTransactionId: holdTransactionId,
      };
      capturedHash = computeCanonicalRequestHash(capturedSpec);

      const existingByTxId = await tx.transaction.findUnique({ where: { transactionId } });
      if (existingByTxId) {
        return { response: assertIdempotentMatch(existingByTxId, capturedSpec, capturedHash), isNew: false };
      }

      const existingResolution = await tx.transaction.findUnique({
        where: { originalTransactionId: holdTransactionId },
      });
      if (existingResolution) {
        if (existingResolution.walletId !== walletId || existingResolution.appId !== appId) {
          throw new AppError(
            403,
            'TRANSACTION_OWNERSHIP_MISMATCH',
            'Hold transaction belongs to another wallet or app',
          );
        }
        if (existingResolution.type !== resolutionType) {
          throw new AppError(
            409,
            'HOLD_ALREADY_FINALIZED',
            `Hold transaction was already finalized with ${existingResolution.type}`,
          );
        }
        return { response: formatTransactionResponse(existingResolution), isNew: false };
      }

      const holdTx = await tx.transaction.findUnique({
        where: { transactionId: holdTransactionId },
      });

      if (!holdTx) {
        throw new AppError(404, 'HOLD_NOT_FOUND', 'Referenced HOLD transaction does not exist');
      }

      if (holdTx.walletId !== walletId || holdTx.appId !== appId) {
        throw new AppError(
          403,
          'TRANSACTION_OWNERSHIP_MISMATCH',
          'Hold transaction does not belong to this wallet and app',
        );
      }

      if (holdTx.type !== 'HOLD') {
        throw new AppError(422, 'INVALID_HOLD_TARGET', 'Only HOLD transactions can be captured or released');
      }

      if (resolutionType === 'CAPTURE' && holdTx.expiresAt !== null && holdTx.expiresAt <= new Date()) {
        throw new AppError(409, 'HOLD_EXPIRED', 'Cannot capture an expired HOLD transaction');
      }

      const holdAmount = holdTx.amount;
      const effectiveAmount =
        resolutionType === 'CAPTURE' && requestedCaptureAmount !== undefined
          ? requestedCaptureAmount
          : holdAmount;

      if (resolutionType === 'CAPTURE' && effectiveAmount > holdAmount) {
        throw new AppError(
          422,
          'INVALID_CAPTURE_AMOUNT',
          `Capture amount (${effectiveAmount.toString()}) cannot exceed held amount (${holdAmount.toString()})`,
        );
      }

      if (wallet.heldBalance < holdAmount) {
        throw new AppError(409, 'INSUFFICIENT_HELD_BALANCE', 'Held balance is lower than hold amount');
      }

      const partialRemainder = resolutionType === 'CAPTURE' ? holdAmount - effectiveAmount : 0n;
      const balanceBefore = wallet.balance;
      const balanceAfter =
        resolutionType === 'RELEASE'
          ? balanceBefore + holdAmount
          : balanceBefore + partialRemainder;
      const heldBalanceBefore = wallet.heldBalance;
      const heldBalanceAfter = heldBalanceBefore - holdAmount;

      if (balanceAfter > MAX_PG_BIGINT) {
        throw new AppError(422, 'BALANCE_OVERFLOW', 'Resulting wallet balance exceeds maximum limit');
      }

      await tx.wallet.update({
        where: { id: walletId },
        data: {
          balance: balanceAfter,
          heldBalance: heldBalanceAfter,
        },
      });

      const captureHeldAfter =
        partialRemainder > 0n ? heldBalanceBefore - effectiveAmount : heldBalanceAfter;

      const resolved = await tx.transaction.create({
        data: {
          transactionId,
          originalTransactionId: holdTransactionId,
          requestHash: capturedHash,
          walletId,
          appId,
          sessionId,
          type: resolutionType,
          status: 'COMPLETED',
          amount: effectiveAmount,
          balanceBefore,
          balanceAfter: partialRemainder > 0n ? balanceBefore : balanceAfter,
          heldBalanceBefore,
          heldBalanceAfter: captureHeldAfter,
          currency: wallet.currency,
          ...(metadata !== undefined ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
      });

      if (partialRemainder > 0n) {
        const autoReleaseTxId = crypto.randomUUID();
        const releaseHash = computeCanonicalRequestHash({
          walletId,
          appId,
          type: 'RELEASE',
          requestAmount: partialRemainder,
          currency: wallet.currency,
          originalTransactionId: transactionId,
        });

        await tx.transaction.create({
          data: {
            transactionId: autoReleaseTxId,
            originalTransactionId: transactionId,
            requestHash: releaseHash,
            walletId,
            appId,
            sessionId,
            type: 'RELEASE',
            status: 'COMPLETED',
            amount: partialRemainder,
            balanceBefore,
            balanceAfter,
            heldBalanceBefore: captureHeldAfter,
            heldBalanceAfter,
            currency: wallet.currency,
            metadata: {
              reason: 'partial_capture_remainder',
              hold_transaction_id: holdTransactionId,
              capture_transaction_id: transactionId,
            },
          },
        });
      }

      return { response: formatTransactionResponse(resolved), isNew: true };
    });

    if (outcome.isNew) {
      dispatchWebhook(
        appId,
        resolutionType === 'CAPTURE' ? 'wallet.captured' : 'wallet.released',
        outcome.response,
      );
    }
    return outcome.response;
  } catch (err) {
    if (!capturedHash) throw err;
    return handleUniqueConstraintRace(err, transactionId, capturedSpec, capturedHash);
  }
}

export function captureWallet(input: HoldResolutionInput): Promise<TransactionResponse> {
  return resolveHoldWallet(input, 'CAPTURE');
}

export function releaseWallet(input: HoldResolutionInput): Promise<TransactionResponse> {
  return resolveHoldWallet(input, 'RELEASE');
}

/**
 * Atomically transfers funds between two wallets of the same currency.
 * Locks both wallets in deterministic ascending UUID order to prevent deadlocks.
 */
export async function transferWallet(input: TransferInput): Promise<TransferResponse> {
  const {
    walletId: sourceWalletId,
    destinationWalletId,
    appId,
    sessionId,
    appIsSandbox,
    transactionId,
    amount,
    currency,
    metadata,
  } = input;

  if (sourceWalletId === destinationWalletId) {
    throw new AppError(400, 'INVALID_TRANSFER_TARGET', 'Source and destination wallets must differ');
  }

  const sortedWalletIds = [sourceWalletId, destinationWalletId].sort();
  let capturedSpec!: CanonicalRequestSpec;
  let capturedHash = '';

  const outcome = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<LockedWalletRow[]>`
      SELECT * FROM wallets
      WHERE id = ANY(${sortedWalletIds}::uuid[])
      ORDER BY id ASC
      FOR UPDATE
    `;

    const rowMap = new Map(lockedRows.map((r) => [r.id, r]));
    const srcRow = rowMap.get(sourceWalletId);
    const dstRow = rowMap.get(destinationWalletId);

    if (!srcRow) {
      throw new AppError(404, 'WALLET_NOT_FOUND', 'Source wallet not found');
    }
    if (!dstRow) {
      throw new AppError(404, 'DESTINATION_WALLET_NOT_FOUND', 'Destination wallet not found');
    }

    const srcIsSandbox = Boolean(srcRow.is_sandbox);
    const dstIsSandbox = Boolean(dstRow.is_sandbox);
    assertEnvironmentMatch(appIsSandbox, srcIsSandbox);
    assertEnvironmentMatch(appIsSandbox, dstIsSandbox);
    assertCurrencyMatch(srcRow.currency, currency);
    if (srcRow.currency !== dstRow.currency) {
      throw new AppError(
        400,
        'CURRENCY_MISMATCH',
        `Destination wallet currency (${dstRow.currency}) does not match source wallet currency (${srcRow.currency})`,
      );
    }

    capturedSpec = {
      walletId: sourceWalletId,
      appId,
      type: 'TRANSFER_OUT',
      requestAmount: amount,
      currency: srcRow.currency,
      originalTransactionId: destinationWalletId,
    };
    capturedHash = computeCanonicalRequestHash(capturedSpec);

    const existingOut = await tx.transaction.findUnique({ where: { transactionId } });
    if (existingOut) {
      const sourceRes = assertIdempotentMatch(existingOut, capturedSpec, capturedHash);
      const existingIn = await tx.transaction.findUnique({
        where: { originalTransactionId: transactionId },
      });
      if (!existingIn) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Transfer destination ledger record missing');
      }
      return {
        source: sourceRes,
        destination: formatTransactionResponse(existingIn),
        isNew: false,
      };
    }

    if (srcRow.status === 'FROZEN') {
      throw new AppError(423, 'WALLET_FROZEN', 'Source wallet is frozen; outgoing transfers are locked');
    }

    const srcBalance = typeof srcRow.balance === 'bigint' ? srcRow.balance : BigInt(srcRow.balance);
    const srcHeld =
      typeof srcRow.held_balance === 'bigint' ? srcRow.held_balance : BigInt(srcRow.held_balance ?? 0);
    const dstBalance = typeof dstRow.balance === 'bigint' ? dstRow.balance : BigInt(dstRow.balance);
    const dstHeld =
      typeof dstRow.held_balance === 'bigint' ? dstRow.held_balance : BigInt(dstRow.held_balance ?? 0);

    const srcMaxTx =
      srcRow.max_transaction_amount != null
        ? typeof srcRow.max_transaction_amount === 'bigint'
          ? srcRow.max_transaction_amount
          : BigInt(srcRow.max_transaction_amount)
        : null;
    const srcDailyLimit =
      srcRow.daily_spend_limit != null
        ? typeof srcRow.daily_spend_limit === 'bigint'
          ? srcRow.daily_spend_limit
          : BigInt(srcRow.daily_spend_limit)
        : null;

    await enforceAppSpendingLimits(tx, appId, amount);
    await enforceWalletSpendingLimits(
      tx,
      { id: sourceWalletId, maxTransactionAmount: srcMaxTx, dailySpendLimit: srcDailyLimit },
      amount,
    );

    if (srcBalance < amount) {
      throw new AppError(402, 'INSUFFICIENT_FUNDS', 'Insufficient source wallet balance for transfer');
    }

    const srcBalanceAfter = srcBalance - amount;
    const dstBalanceAfter = dstBalance + amount;

    if (dstBalanceAfter > MAX_PG_BIGINT) {
      throw new AppError(422, 'BALANCE_OVERFLOW', 'Destination wallet balance exceeds maximum limit');
    }

    await tx.wallet.update({
      where: { id: sourceWalletId },
      data: { balance: srcBalanceAfter },
    });
    await tx.wallet.update({
      where: { id: destinationWalletId },
      data: { balance: dstBalanceAfter },
    });

    const outMeta = { ...(metadata ?? {}), destination_wallet_id: destinationWalletId };
    const inMeta = { ...(metadata ?? {}), source_wallet_id: sourceWalletId };

    const outTx = await tx.transaction.create({
      data: {
        transactionId,
        requestHash: capturedHash,
        walletId: sourceWalletId,
        appId,
        sessionId,
        type: 'TRANSFER_OUT',
        status: 'COMPLETED',
        amount,
        balanceBefore: srcBalance,
        balanceAfter: srcBalanceAfter,
        heldBalanceBefore: srcHeld,
        heldBalanceAfter: srcHeld,
        currency: srcRow.currency,
        metadata: outMeta as Prisma.InputJsonValue,
      },
    });

    const inTxId = crypto.randomUUID();
    const inHash = computeCanonicalRequestHash({
      walletId: destinationWalletId,
      appId,
      type: 'TRANSFER_IN',
      requestAmount: amount,
      currency: dstRow.currency,
      originalTransactionId: transactionId,
    });

    const inTx = await tx.transaction.create({
      data: {
        transactionId: inTxId,
        originalTransactionId: transactionId,
        requestHash: inHash,
        walletId: destinationWalletId,
        appId,
        sessionId,
        type: 'TRANSFER_IN',
        status: 'COMPLETED',
        amount,
        balanceBefore: dstBalance,
        balanceAfter: dstBalanceAfter,
        heldBalanceBefore: dstHeld,
        heldBalanceAfter: dstHeld,
        currency: dstRow.currency,
        metadata: inMeta as Prisma.InputJsonValue,
      },
    });

    return {
      source: formatTransactionResponse(outTx),
      destination: formatTransactionResponse(inTx),
      isNew: true,
    };
  });

  if (outcome.isNew) {
    dispatchWebhook(appId, 'wallet.transferred', outcome.source);
  }

  return {
    transaction_id: transactionId,
    source: outcome.source,
    destination: outcome.destination,
  };
}

/**
 * Atomically executes up to 100 DEBIT/CREDIT mutations across one or more wallets.
 * Locks all affected wallets in deterministic ascending UUID order (`ORDER BY id ASC FOR UPDATE`) to prevent deadlocks.
 */
export async function batchWalletMutations(input: BatchMutationInput): Promise<BatchMutationResponse> {
  const { appId, appIsSandbox, appScopes, batchId, items } = input;

  const hasDebit = items.some((i) => i.type === 'DEBIT');
  const hasCredit = items.some((i) => i.type === 'CREDIT');

  if (hasDebit && !hasAppScope(appScopes, 'wallet:debit')) {
    throw new AppError(403, 'INSUFFICIENT_SCOPE', 'App requires wallet:debit scope for batch DEBIT items');
  }
  if (hasCredit && !hasAppScope(appScopes, 'wallet:credit')) {
    throw new AppError(
      403,
      'INSUFFICIENT_SCOPE',
      'App requires wallet:credit scope for batch CREDIT items',
    );
  }

  const sortedWalletIds = Array.from(new Set(items.map((i) => i.wallet_id))).sort();

  let outcome: { items: TransactionResponse[]; isNew: boolean };
  try {
    outcome = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<LockedWalletRow[]>`
      SELECT * FROM wallets
      WHERE id = ANY(${sortedWalletIds}::uuid[])
      ORDER BY id ASC
      FOR UPDATE
    `;

    const walletMap = new Map<
      string,
      {
        id: string;
        balance: bigint;
        heldBalance: bigint;
        currency: string;
        status: WalletStatus;
        isSandbox: boolean;
      }
    >();

    for (const row of lockedRows) {
      const isSandbox = Boolean(row.is_sandbox);
      assertEnvironmentMatch(appIsSandbox, isSandbox);
      walletMap.set(row.id, {
        id: row.id,
        balance: typeof row.balance === 'bigint' ? row.balance : BigInt(row.balance),
        heldBalance:
          typeof row.held_balance === 'bigint' ? row.held_balance : BigInt(row.held_balance ?? 0),
        currency: row.currency,
        status: row.status,
        isSandbox,
      });
    }

    for (const wid of sortedWalletIds) {
      if (!walletMap.has(wid)) {
        throw new AppError(404, 'WALLET_NOT_FOUND', `Wallet not found: ${wid}`);
      }
    }

    const itemSpecs = items.map((item) => {
      const w = walletMap.get(item.wallet_id)!;
      assertCurrencyMatch(w.currency, item.currency);
      const spec: CanonicalRequestSpec = {
        walletId: w.id,
        appId,
        type: item.type,
        requestAmount: item.amount,
        currency: w.currency,
        originalTransactionId: batchId,
      };
      return {
        item,
        wallet: w,
        spec,
        hash: computeCanonicalRequestHash(spec),
      };
    });

    const existingRows = await tx.transaction.findMany({
      where: { transactionId: { in: items.map((i) => i.transaction_id) } },
    });

    if (existingRows.length > 0) {
      if (existingRows.length !== items.length) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Partial transaction_id collision detected in batch payload',
        );
      }

      const existingByTxId = new Map(existingRows.map((r) => [r.transactionId, r]));
      const replayed = itemSpecs.map(({ item, spec, hash }) => {
        const found = existingByTxId.get(item.transaction_id);
        if (!found) {
          throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Batch transaction_id mismatch');
        }
        return assertIdempotentMatch(found, spec, hash);
      });

      return { items: replayed, isNew: false };
    }

    const debitAmounts = items.filter((i) => i.type === 'DEBIT').map((i) => i.amount);
    if (debitAmounts.length > 0) {
      const totalBatchDebit = debitAmounts.reduce((acc, a) => acc + a, 0n);
      await enforceAppSpendingLimits(tx, appId, totalBatchDebit, debitAmounts);
    }

    const createdResponses: TransactionResponse[] = [];
    const touchedWalletIds = new Set<string>();

    for (const { item, wallet, hash } of itemSpecs) {
      if (item.type === 'DEBIT') {
        if (wallet.status === 'FROZEN') {
          throw new AppError(
            423,
            'WALLET_FROZEN',
            `Wallet ${wallet.id} is frozen; outgoing debits are locked`,
          );
        }

        const tombstoned = await tx.transaction.findUnique({
          where: { originalTransactionId: item.transaction_id },
        });
        if (tombstoned) {
          throw new AppError(
            409,
            'TRANSACTION_ALREADY_ROLLED_BACK',
            `Transaction ${item.transaction_id} was already rolled back`,
          );
        }

        if (wallet.balance < item.amount) {
          throw new AppError(
            402,
            'INSUFFICIENT_FUNDS',
            `Insufficient wallet balance for wallet ${wallet.id}`,
          );
        }
      }

      const balanceBefore = wallet.balance;
      const balanceAfter =
        item.type === 'DEBIT' ? balanceBefore - item.amount : balanceBefore + item.amount;

      if (balanceAfter > MAX_PG_BIGINT) {
        throw new AppError(422, 'BALANCE_OVERFLOW', 'Resulting wallet balance exceeds maximum limit');
      }

      wallet.balance = balanceAfter;
      touchedWalletIds.add(wallet.id);

      const mergedMetadata = {
        ...(item.metadata ?? {}),
        batch_id: batchId,
      };

      const created = await tx.transaction.create({
        data: {
          transactionId: item.transaction_id,
          requestHash: hash,
          walletId: wallet.id,
          appId,
          sessionId: null,
          type: item.type,
          status: 'COMPLETED',
          amount: item.amount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore: wallet.heldBalance,
          heldBalanceAfter: wallet.heldBalance,
          currency: wallet.currency,
          metadata: mergedMetadata as Prisma.InputJsonValue,
        },
      });

      createdResponses.push(formatTransactionResponse(created));
    }

    for (const wid of touchedWalletIds) {
      const w = walletMap.get(wid)!;
      await tx.wallet.update({
        where: { id: wid },
        data: { balance: w.balance },
      });
    }

      return { items: createdResponses, isNew: true };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Concurrent batch transaction_id conflict detected',
      );
    }
    throw err;
  }

  if (outcome.isNew) {
    for (const txRes of outcome.items) {
      dispatchWebhook(
        appId,
        txRes.type === 'DEBIT' ? 'wallet.debited' : 'wallet.credited',
        txRes,
      );
    }
  }

  return {
    batch_id: batchId,
    count: outcome.items.length,
    items: outcome.items,
  };
}

export async function expireOverdueHolds(
  now = new Date(),
  batchSize = 100,
): Promise<{ expiredCount: number; releasedAmountTotal: bigint }> {
  const candidates = await prisma.$queryRaw<OverdueHoldRow[]>`
    SELECT t.id, t.transaction_id, t.wallet_id, t.app_id, t.amount, t.currency
    FROM transactions t
    LEFT JOIN transactions r ON r.original_transaction_id = t.transaction_id
    WHERE t.type = 'HOLD'
      AND t.status = 'COMPLETED'
      AND t.expires_at IS NOT NULL
      AND t.expires_at <= ${now}
      AND r.id IS NULL
    ORDER BY t.expires_at ASC
    LIMIT ${batchSize}
  `;

  let expiredCount = 0;
  let releasedAmountTotal = 0n;

  for (const candidate of candidates) {
    const holdAmount =
      typeof candidate.amount === 'bigint' ? candidate.amount : BigInt(candidate.amount);

    const released = await prisma.$transaction(async (tx) => {
      const wallet = await lockWalletForUpdate(tx, candidate.wallet_id);

      const alreadyResolved = await tx.transaction.findUnique({
        where: { originalTransactionId: candidate.transaction_id },
      });
      if (alreadyResolved) {
        return false;
      }

      if (wallet.heldBalance < holdAmount) {
        return false;
      }

      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore + holdAmount;
      const heldBalanceBefore = wallet.heldBalance;
      const heldBalanceAfter = heldBalanceBefore - holdAmount;

      await tx.wallet.update({
        where: { id: wallet.id },
        data: {
          balance: balanceAfter,
          heldBalance: heldBalanceAfter,
        },
      });

      const autoReleaseTxId = crypto.randomUUID();
      const requestHash = computeCanonicalRequestHash({
        walletId: wallet.id,
        appId: candidate.app_id,
        type: 'RELEASE',
        requestAmount: null,
        currency: wallet.currency,
        originalTransactionId: candidate.transaction_id,
      });

      await tx.transaction.create({
        data: {
          transactionId: autoReleaseTxId,
          originalTransactionId: candidate.transaction_id,
          requestHash,
          walletId: wallet.id,
          appId: candidate.app_id,
          sessionId: null,
          type: 'RELEASE',
          status: 'COMPLETED',
          amount: holdAmount,
          balanceBefore,
          balanceAfter,
          heldBalanceBefore,
          heldBalanceAfter,
          currency: wallet.currency,
          metadata: { reason: 'hold_expired', expired_at: now.toISOString() },
        },
      });

      return true;
    });

    if (released) {
      expiredCount += 1;
      releasedAmountTotal += holdAmount;
    }
  }

  return { expiredCount, releasedAmountTotal };
}
