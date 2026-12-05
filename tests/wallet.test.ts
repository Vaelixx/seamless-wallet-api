import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type {
  AuditAction,
  AuditLog,
  Transaction,
  TransactionStatus,
  TransactionType,
  WalletStatus,
  WebhookDelivery,
} from '@prisma/client';
import { auditWallets } from '../scripts/reconcile';
import { WalletApiError, WalletClient } from '../sdk/WalletClient';
import { deliverWebhookWithRetry, signWebhookPayload } from '../src/services/webhook';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY = '1';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@localhost:5432/seamless_wallet_test';
process.env.JWT_SECRET ??= 'test-jwt-secret-with-at-least-32-characters!!';
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.ADMIN_API_KEY ??= 'test-admin-api-key-with-high-entropy-12345';
process.env.SESSION_TTL_SECONDS ??= '900';
process.env.ALLOWED_ORIGINS ??= 'https://partner.example.com';
process.env.RATE_LIMIT_MAX_REQUESTS ??= '10000';

const ADMIN_KEY = process.env.ADMIN_API_KEY;
const USER_ID = '11111111-1111-4111-8111-111111111111';
const EUR_WALLET_ID = '22222222-2222-4222-8222-222222222222';
const USD_WALLET_ID = '88888888-8888-4888-8888-888888888888';
const CREDITS_SANDBOX_WALLET_ID = '66666666-6666-4666-8666-666666666666';
const APP_A_ID = '33333333-3333-4333-8333-333333333333';
const APP_READONLY_ID = '99999999-9999-4999-8999-999999999999';
const APP_SANDBOX_ID = '44444444-4444-4444-8444-444444444444';
const GENESIS_EUR_TX_ID = '55555555-5555-4555-8555-555555555555';
const GENESIS_USD_TX_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GENESIS_CREDITS_TX_ID = '77777777-7777-4777-8777-777777777777';
const APP_A_SECRET = 'super-secret-hmac-key-app-a';
const APP_READONLY_SECRET = 'super-secret-hmac-key-readonly';
const APP_SANDBOX_SECRET = 'super-secret-hmac-key-sandbox-app';

const ALL_SCOPES = [
  'wallet:read',
  'wallet:debit',
  'wallet:credit',
  'wallet:rollback',
  'wallet:hold',
  'wallet:batch',
  'wallet:transfer',
];

interface WalletRecord {
  id: string;
  userId: string;
  balance: bigint;
  heldBalance: bigint;
  currency: string;
  status: WalletStatus;
  isSandbox: boolean;
  maxTransactionAmount: bigint | null;
  dailySpendLimit: bigint | null;
  createdAt: Date;
  updatedAt: Date;
}

interface AppRecord {
  id: string;
  name: string;
  secretKey: string;
  previousSecretKey: string | null;
  previousSecretExpiresAt: Date | null;
  isActive: boolean;
  isSandbox: boolean;
  scopes: string[];
  allowedIps: string[];
  maxTransactionAmount: bigint | null;
  dailySpendLimit: bigint | null;
  webhookUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

describe('Seamless Wallet API - Enterprise+ Full Production Suite', () => {
  let baseUrl = '';
  let sessionToken = '';
  let closeServer: () => Promise<void>;
  let encryptFn!: (plaintext: string) => string;
  let decryptFn!: (ciphertext: string) => string;
  let expireOverdueHoldsFn!: (
    now?: Date,
    batchSize?: number,
  ) => Promise<{ expiredCount: number; releasedAmountTotal: bigint }>;
  let recordAuditLogFn!: (input: {
    action: AuditAction;
    targetType: string;
    targetId: string;
    details: Record<string, unknown>;
  }) => Promise<void>;

  const wallets = new Map<string, WalletRecord>();
  const apps = new Map<string, AppRecord>();
  const sessions = new Map<
    string,
    {
      id: string;
      tokenHash: string;
      userId: string;
      walletId: string;
      appId: string;
      expiresAt: Date;
      revokedAt: Date | null;
    }
  >();
  const ledgerByTxId = new Map<string, Transaction>();
  const ledgerByOriginalId = new Map<string, Transaction>();
  const webhookDeliveries: WebhookDelivery[] = [];
  const auditLogs: AuditLog[] = [];
  const genesisTimestamp = new Date(Date.now() - 2 * 86_400_000);

  let walletLockChain = Promise.resolve();

  before(async () => {
    const cryptoUtils = await import('../src/utils/crypto');
    encryptFn = cryptoUtils.encrypt;
    decryptFn = cryptoUtils.decrypt;

    const walletService = await import('../src/services/wallet.service');
    expireOverdueHoldsFn = walletService.expireOverdueHolds;

    const auditService = await import('../src/services/audit.service');
    recordAuditLogFn = auditService.recordAuditLog;

    const { prisma } = await import('../src/db');
    const { app } = await import('../src/app');

    wallets.set(EUR_WALLET_ID, {
      id: EUR_WALLET_ID,
      userId: USER_ID,
      balance: 12500n,
      heldBalance: 0n,
      currency: 'EUR',
      status: 'ACTIVE',
      isSandbox: false,
      maxTransactionAmount: null,
      dailySpendLimit: null,
      createdAt: genesisTimestamp,
      updatedAt: genesisTimestamp,
    });

    wallets.set(USD_WALLET_ID, {
      id: USD_WALLET_ID,
      userId: USER_ID,
      balance: 6000n,
      heldBalance: 0n,
      currency: 'USD',
      status: 'ACTIVE',
      isSandbox: false,
      maxTransactionAmount: null,
      dailySpendLimit: null,
      createdAt: genesisTimestamp,
      updatedAt: genesisTimestamp,
    });

    wallets.set(CREDITS_SANDBOX_WALLET_ID, {
      id: CREDITS_SANDBOX_WALLET_ID,
      userId: USER_ID,
      balance: 50000n,
      heldBalance: 0n,
      currency: 'CREDITS',
      status: 'ACTIVE',
      isSandbox: true,
      maxTransactionAmount: null,
      dailySpendLimit: null,
      createdAt: genesisTimestamp,
      updatedAt: genesisTimestamp,
    });

    apps.set(APP_A_ID, {
      id: APP_A_ID,
      name: 'Production Partner App A',
      secretKey: encryptFn(APP_A_SECRET),
      previousSecretKey: null,
      previousSecretExpiresAt: null,
      isActive: true,
      isSandbox: false,
      scopes: [...ALL_SCOPES],
      allowedIps: [],
      maxTransactionAmount: null,
      dailySpendLimit: null,
      webhookUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    apps.set(APP_READONLY_ID, {
      id: APP_READONLY_ID,
      name: 'Analytics Read-Only Key',
      secretKey: encryptFn(APP_READONLY_SECRET),
      previousSecretKey: null,
      previousSecretExpiresAt: null,
      isActive: true,
      isSandbox: false,
      scopes: ['wallet:read'],
      allowedIps: [],
      maxTransactionAmount: null,
      dailySpendLimit: null,
      webhookUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    apps.set(APP_SANDBOX_ID, {
      id: APP_SANDBOX_ID,
      name: 'Sandbox Partner App',
      secretKey: encryptFn(APP_SANDBOX_SECRET),
      previousSecretKey: null,
      previousSecretExpiresAt: null,
      isActive: true,
      isSandbox: true,
      scopes: [...ALL_SCOPES],
      allowedIps: [],
      maxTransactionAmount: null,
      dailySpendLimit: null,
      webhookUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    ledgerByTxId.set(GENESIS_EUR_TX_ID, {
      id: crypto.randomUUID(),
      transactionId: GENESIS_EUR_TX_ID,
      originalTransactionId: null,
      requestHash: null,
      walletId: EUR_WALLET_ID,
      appId: APP_A_ID,
      sessionId: null,
      type: 'CREDIT',
      status: 'COMPLETED',
      amount: 12500n,
      balanceBefore: 0n,
      balanceAfter: 12500n,
      heldBalanceBefore: 0n,
      heldBalanceAfter: 0n,
      currency: 'EUR',
      metadata: { source: 'genesis_eur' },
      expiresAt: null,
      createdAt: genesisTimestamp,
    });

    ledgerByTxId.set(GENESIS_USD_TX_ID, {
      id: crypto.randomUUID(),
      transactionId: GENESIS_USD_TX_ID,
      originalTransactionId: null,
      requestHash: null,
      walletId: USD_WALLET_ID,
      appId: APP_A_ID,
      sessionId: null,
      type: 'CREDIT',
      status: 'COMPLETED',
      amount: 6000n,
      balanceBefore: 0n,
      balanceAfter: 6000n,
      heldBalanceBefore: 0n,
      heldBalanceAfter: 0n,
      currency: 'USD',
      metadata: { source: 'genesis_usd' },
      expiresAt: null,
      createdAt: genesisTimestamp,
    });

    ledgerByTxId.set(GENESIS_CREDITS_TX_ID, {
      id: crypto.randomUUID(),
      transactionId: GENESIS_CREDITS_TX_ID,
      originalTransactionId: null,
      requestHash: null,
      walletId: CREDITS_SANDBOX_WALLET_ID,
      appId: APP_SANDBOX_ID,
      sessionId: null,
      type: 'CREDIT',
      status: 'COMPLETED',
      amount: 50000n,
      balanceBefore: 0n,
      balanceAfter: 50000n,
      heldBalanceBefore: 0n,
      heldBalanceAfter: 0n,
      currency: 'CREDITS',
      metadata: { source: 'genesis_credits' },
      expiresAt: null,
      createdAt: genesisTimestamp,
    });

    Object.assign(prisma.app, {
      findUnique: async ({ where }: { where: { id: string } }) => apps.get(where.id) ?? null,
    });

    Object.assign(prisma.user, {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === USER_ID ? { id: USER_ID, isActive: true } : null,
    });

    Object.assign(prisma.auditLog, {
      create: async ({
        data,
      }: {
        data: {
          action: AuditAction;
          actor: string;
          targetType: string;
          targetId: string;
          details: AuditLog['details'];
        };
      }) => {
        const entry: AuditLog = {
          id: crypto.randomUUID(),
          action: data.action,
          actor: data.actor,
          targetType: data.targetType,
          targetId: data.targetId,
          details: data.details,
          createdAt: new Date(),
        };
        auditLogs.push(entry);
        return entry;
      },
      findMany: async ({
        take,
        skip,
        cursor,
      }: {
        take?: number;
        skip?: number;
        cursor?: { id: string };
      }) => {
        const sorted = [...auditLogs].sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
        );
        let start = 0;
        if (cursor) {
          const idx = sorted.findIndex((x) => x.id === cursor.id);
          start = idx >= 0 ? idx + (skip ?? 0) : sorted.length;
        }
        return take !== undefined ? sorted.slice(start, start + take) : sorted.slice(start);
      },
    });

    Object.assign(prisma.webhookDelivery, {
      create: async ({ data }: { data: Omit<WebhookDelivery, 'id' | 'createdAt'> }) => {
        const entry: WebhookDelivery = {
          id: crypto.randomUUID(),
          ...data,
          payload: data.payload ?? null,
          nextRetryAt: data.nextRetryAt ?? null,
          createdAt: new Date(),
        };
        webhookDeliveries.push(entry);
        return entry;
      },
      findUnique: async ({ where }: { where: { id: string } }) =>
        webhookDeliveries.find((w) => w.id === where.id) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<WebhookDelivery>;
      }) => {
        const found = webhookDeliveries.find((w) => w.id === where.id)!;
        Object.assign(found, data);
        return { ...found };
      },
      findMany: async ({
        where,
        take,
        skip,
        cursor,
      }: {
        where?: { walletId?: string; appId?: string };
        take?: number;
        skip?: number;
        cursor?: { id: string };
      }) => {
        const sorted = webhookDeliveries
          .filter(
            (w) =>
              (!where?.walletId || w.walletId === where.walletId) &&
              (!where?.appId || w.appId === where.appId),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
        let start = 0;
        if (cursor) {
          const idx = sorted.findIndex((x) => x.id === cursor.id);
          start = idx >= 0 ? idx + (skip ?? 0) : sorted.length;
        }
        return take !== undefined ? sorted.slice(start, start + take) : sorted.slice(start);
      },
    });

    Object.assign(prisma.wallet, {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; userId_currency?: { userId: string; currency: string } };
      }) => {
        if (where.id) {
          const found = wallets.get(where.id);
          return found ? { ...found } : null;
        }
        if (where.userId_currency) {
          for (const w of wallets.values()) {
            if (
              w.userId === where.userId_currency.userId &&
              w.currency === where.userId_currency.currency
            ) {
              return { ...w };
            }
          }
        }
        return null;
      },
      findMany: async () => {
        const allTxs = Array.from(ledgerByTxId.values()).sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        );
        return Array.from(wallets.values()).map((w) => ({
          ...w,
          transactions: allTxs.filter((t) => t.walletId === w.id),
        }));
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: {
          balance?: bigint;
          heldBalance?: bigint;
          status?: WalletStatus;
          maxTransactionAmount?: bigint | null;
          dailySpendLimit?: bigint | null;
        };
      }) => {
        const target = wallets.get(where.id)!;
        if (data.balance !== undefined) target.balance = data.balance;
        if (data.heldBalance !== undefined) target.heldBalance = data.heldBalance;
        if (data.status !== undefined) target.status = data.status;
        if (data.maxTransactionAmount !== undefined) {
          target.maxTransactionAmount = data.maxTransactionAmount;
        }
        if (data.dailySpendLimit !== undefined) target.dailySpendLimit = data.dailySpendLimit;
        target.updatedAt = new Date();
        return { ...target };
      },
    });

    Object.assign(prisma.session, {
      create: async ({
        data,
      }: {
        data: {
          id?: string;
          tokenHash: string;
          userId: string;
          walletId: string;
          appId: string;
          expiresAt: Date;
        };
      }) => {
        const record = {
          id: data.id ?? crypto.randomUUID(),
          tokenHash: data.tokenHash,
          userId: data.userId,
          walletId: data.walletId,
          appId: data.appId,
          expiresAt: data.expiresAt,
          revokedAt: null,
          createdAt: new Date(),
        };
        sessions.set(record.id, record);
        return record;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const record = sessions.get(where.id);
        if (!record) return null;
        const w = wallets.get(record.walletId);
        if (!w) return null;
        return {
          ...record,
          user: { isActive: true },
          wallet: {
            id: w.id,
            status: w.status,
            currency: w.currency,
            isSandbox: w.isSandbox,
          },
        };
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { revokedAt?: Date | null };
      }) => {
        const record = sessions.get(where.id)!;
        if (data.revokedAt !== undefined) record.revokedAt = data.revokedAt;
        return { ...record };
      },
    });

    Object.assign(prisma.transaction, {
      count: async ({
        where,
      }: {
        where?: { walletId?: string; createdAt?: { gte?: Date } };
      } = {}) => {
        return Array.from(ledgerByTxId.values()).filter((row) => {
          if (where?.walletId && row.walletId !== where.walletId) return false;
          if (where?.createdAt?.gte && row.createdAt < where.createdAt.gte) return false;
          return true;
        }).length;
      },
      groupBy: async ({
        where,
      }: {
        by: ['type'];
        where?: {
          walletId?: string;
          status?: TransactionStatus;
          createdAt?: { lte?: Date };
        };
      }) => {
        const buckets = new Map<TransactionType, { sum: bigint; count: number }>();
        for (const row of ledgerByTxId.values()) {
          if (where?.walletId && row.walletId !== where.walletId) continue;
          if (where?.status && row.status !== where.status) continue;
          if (where?.createdAt?.lte && row.createdAt > where.createdAt.lte) continue;
          const prev = buckets.get(row.type) ?? { sum: 0n, count: 0 };
          buckets.set(row.type, { sum: prev.sum + row.amount, count: prev.count + 1 });
        }
        return Array.from(buckets.entries()).map(([type, v]) => ({
          type,
          _sum: { amount: v.sum },
          _count: { _all: v.count },
        }));
      },
      findMany: async ({
        where,
        take,
        skip,
        cursor,
      }: {
        where?: { walletId?: string; type?: TransactionType };
        take?: number;
        skip?: number;
        cursor?: { id: string };
      }) => {
        const sorted = Array.from(ledgerByTxId.values())
          .filter((row) => {
            if (where?.walletId && row.walletId !== where.walletId) return false;
            if (where?.type && row.type !== where.type) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));

        let startIndex = 0;
        if (cursor) {
          const cursorIndex = sorted.findIndex((r) => r.id === cursor.id);
          startIndex = cursorIndex >= 0 ? cursorIndex + (skip ?? 0) : sorted.length;
        } else if (skip !== undefined) {
          startIndex = skip;
        }

        return take !== undefined ? sorted.slice(startIndex, startIndex + take) : sorted.slice(startIndex);
      },
    });

    Object.assign(prisma, {
      $queryRaw: async (strings: TemplateStringsArray, param1?: unknown, param2?: unknown) => {
        const sql = strings.join(' ');
        if (sql.includes('SELECT 1')) {
          return [{ '?column?': 1 }];
        }
        if (sql.includes('pg_stat_activity')) {
          return [{ count: 3n }];
        }
        const nowParam = param1 as Date;
        const batchSizeParam = param2 as number;
        return Array.from(ledgerByTxId.values())
          .filter(
            (t) =>
              t.type === 'HOLD' &&
              t.status === 'COMPLETED' &&
              t.expiresAt !== null &&
              t.expiresAt <= nowParam &&
              !ledgerByOriginalId.has(t.transactionId),
          )
          .slice(0, batchSizeParam)
          .map((t) => ({
            id: t.id,
            transaction_id: t.transactionId,
            wallet_id: t.walletId,
            app_id: t.appId,
            amount: t.amount,
            currency: t.currency,
          }));
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        let releaseLock!: () => void;
        const prevLock = walletLockChain;
        walletLockChain = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });

        await prevLock;

        const balanceSnapshot = new Map<string, { balance: bigint; heldBalance: bigint }>();
        for (const [id, w] of wallets.entries()) {
          balanceSnapshot.set(id, { balance: w.balance, heldBalance: w.heldBalance });
        }
        const stagedTxs: Transaction[] = [];

        const txClient = {
          $queryRaw: async (strings: TemplateStringsArray, param: unknown) => {
            await new Promise((resolve) => setImmediate(resolve));
            const sql = strings.join(' ');
            if (sql.includes('FROM apps')) {
              const a = apps.get(param as string);
              return a ? [{ id: a.id }] : [];
            }
            if (Array.isArray(param)) {
              const sortedIds = [...(param as string[])].sort();
              return sortedIds
                .map((id) => wallets.get(id))
                .filter((w): w is WalletRecord => w !== undefined)
                .map((w) => ({
                  id: w.id,
                  user_id: w.userId,
                  balance: w.balance,
                  held_balance: w.heldBalance,
                  currency: w.currency,
                  status: w.status,
                  is_sandbox: w.isSandbox,
                  max_transaction_amount: w.maxTransactionAmount,
                  daily_spend_limit: w.dailySpendLimit,
                  created_at: w.createdAt,
                  updated_at: w.updatedAt,
                }));
            }
            const w = wallets.get(param as string);
            if (!w) return [];
            return [
              {
                id: w.id,
                user_id: w.userId,
                balance: w.balance,
                held_balance: w.heldBalance,
                currency: w.currency,
                status: w.status,
                is_sandbox: w.isSandbox,
                max_transaction_amount: w.maxTransactionAmount,
                daily_spend_limit: w.dailySpendLimit,
                created_at: w.createdAt,
                updated_at: w.updatedAt,
              },
            ];
          },
          app: {
            findUnique: async ({ where }: { where: { id: string } }) => apps.get(where.id) ?? null,
            create: async ({ data }: { data: Partial<AppRecord> & { name: string; secretKey: string } }) => {
              const created: AppRecord = {
                id: crypto.randomUUID(),
                name: data.name,
                secretKey: data.secretKey,
                previousSecretKey: null,
                previousSecretExpiresAt: null,
                isActive: true,
                isSandbox: Boolean(data.isSandbox),
                scopes: data.scopes ?? [...ALL_SCOPES],
                allowedIps: data.allowedIps ?? [],
                maxTransactionAmount: data.maxTransactionAmount ?? null,
                dailySpendLimit: data.dailySpendLimit ?? null,
                webhookUrl: data.webhookUrl ?? null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              apps.set(created.id, created);
              return { ...created };
            },
            update: async ({ where, data }: { where: { id: string }; data: Partial<AppRecord> }) => {
              const target = apps.get(where.id)!;
              Object.assign(target, data, { updatedAt: new Date() });
              return { ...target };
            },
          },
          auditLog: {
            create: async ({
              data,
            }: {
              data: {
                action: AuditAction;
                actor: string;
                targetType: string;
                targetId: string;
                details: AuditLog['details'];
              };
            }) => {
              const entry: AuditLog = {
                id: crypto.randomUUID(),
                action: data.action,
                actor: data.actor,
                targetType: data.targetType,
                targetId: data.targetId,
                details: data.details,
                createdAt: new Date(),
              };
              auditLogs.push(entry);
              return entry;
            },
          },
          wallet: {
            update: async ({
              where,
              data,
            }: {
              where: { id: string };
              data: { balance?: bigint; heldBalance?: bigint; status?: WalletStatus };
            }) => {
              const target = wallets.get(where.id)!;
              if (data.balance !== undefined) target.balance = data.balance;
              if (data.heldBalance !== undefined) target.heldBalance = data.heldBalance;
              if (data.status !== undefined) target.status = data.status;
              target.updatedAt = new Date();
              return { ...target };
            },
          },
          transaction: {
            findUnique: async ({
              where,
            }: {
              where: { transactionId?: string; originalTransactionId?: string };
            }) => {
              if (where.transactionId) return ledgerByTxId.get(where.transactionId) ?? null;
              if (where.originalTransactionId) {
                return ledgerByOriginalId.get(where.originalTransactionId) ?? null;
              }
              return null;
            },
            findMany: async ({
              where,
            }: {
              where: {
                transactionId?: { in: string[] };
                appId?: string;
                walletId?: string;
                status?: TransactionStatus;
                createdAt?: { gte: Date };
                type?: { in: TransactionType[] };
              };
            }) => {
              return Array.from(ledgerByTxId.values()).filter((row) => {
                if (where.transactionId && !where.transactionId.in.includes(row.transactionId)) {
                  return false;
                }
                if (where.appId && row.appId !== where.appId) return false;
                if (where.walletId && row.walletId !== where.walletId) return false;
                if (where.status && row.status !== where.status) return false;
                if (where.createdAt && row.createdAt < where.createdAt.gte) return false;
                if (where.type && !where.type.in.includes(row.type)) return false;
                return true;
              });
            },
            create: async ({
              data,
            }: {
              data: {
                transactionId: string;
                originalTransactionId?: string | null;
                requestHash?: string | null;
                walletId: string;
                appId: string;
                sessionId?: string | null;
                type: TransactionType;
                status?: TransactionStatus;
                amount: bigint;
                balanceBefore: bigint;
                balanceAfter: bigint;
                heldBalanceBefore?: bigint;
                heldBalanceAfter?: bigint;
                currency: string;
                expiresAt?: Date | null;
                metadata?: unknown;
              };
            }) => {
              const row: Transaction = {
                id: crypto.randomUUID(),
                transactionId: data.transactionId,
                originalTransactionId: data.originalTransactionId ?? null,
                requestHash: data.requestHash ?? null,
                walletId: data.walletId,
                appId: data.appId,
                sessionId: data.sessionId ?? null,
                type: data.type,
                status: data.status ?? 'COMPLETED',
                amount: data.amount,
                balanceBefore: data.balanceBefore,
                balanceAfter: data.balanceAfter,
                heldBalanceBefore: data.heldBalanceBefore ?? 0n,
                heldBalanceAfter: data.heldBalanceAfter ?? 0n,
                currency: data.currency,
                metadata: (data.metadata as Transaction['metadata']) ?? null,
                expiresAt: data.expiresAt ?? null,
                createdAt: new Date(),
              };
              stagedTxs.push(row);
              return row;
            },
          },
        };

        try {
          const result = await fn(txClient);
          for (const row of stagedTxs) {
            ledgerByTxId.set(row.transactionId, row);
            if (row.originalTransactionId) {
              ledgerByOriginalId.set(row.originalTransactionId, row);
            }
          }
          return result;
        } catch (err) {
          for (const [id, snap] of balanceSnapshot.entries()) {
            const w = wallets.get(id)!;
            w.balance = snap.balance;
            w.heldBalance = snap.heldBalance;
          }
          throw err;
        } finally {
          releaseLock();
        }
      },
    });

    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  after(async () => {
    await closeServer();
  });

  it('exposes /health, X-API-Version, X-Response-Time, Prometheus /metrics, and /admin/audit-logs', async () => {
    await recordAuditLogFn({
      action: 'APP_CREATED',
      targetType: 'App',
      targetId: APP_A_ID,
      details: { name: 'Production Partner App A' },
    });

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-api-version'), '1.0');
    assert.ok(healthRes.headers.get('x-response-time')?.endsWith('ms'));

    // /metrics requires valid X-Admin-Key
    const unauthMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(unauthMetrics.status, 401);

    const metricsRes = await fetch(`${baseUrl}/metrics`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.ok(metricsText.includes('wallet_http_requests_total'));
    assert.ok(metricsText.includes('wallet_db_active_connections 3'));
    assert.ok(metricsText.includes('wallet_transactions_total{type="CREDIT"} 3'));

    // /api/v1/admin/audit-logs returns consistent { data, nextCursor, hasMore }
    const auditRes = await fetch(`${baseUrl}/api/v1/admin/audit-logs?limit=10`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as {
      success: boolean;
      data: Array<{ action: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    assert.equal(auditBody.success, true);
    assert.equal(auditBody.data.length, 1);
    assert.equal(auditBody.hasMore, false);

    const collectionRaw = await fs.readFile(
      path.resolve(__dirname, '..', 'docs', 'postman_collection.json'),
      'utf8',
    );
    assert.equal((JSON.parse(collectionRaw) as { item: unknown[] }).item.length, 12);
  });

  it('enforces granular RBAC scopes (403 INSUFFICIENT_SCOPE) on read-only keys', async () => {
    const readOnlyClient = new WalletClient({
      baseUrl,
      appId: APP_READONLY_ID,
      secretKey: APP_READONLY_SECRET,
    });

    const roSession = await readOnlyClient.createSession(USER_ID, 'EUR');
    const bal = await readOnlyClient.getBalance(roSession.token);
    assert.equal(bal.balance, '12500');

    // Read-only key must be rejected on debit and batch
    await assert.rejects(
      () => readOnlyClient.debit(roSession.token, { amount: 100n }),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 403 && err.code === 'INSUFFICIENT_SCOPE',
    );
    await assert.rejects(
      () =>
        readOnlyClient.batch({
          items: [{ walletId: EUR_WALLET_ID, type: 'CREDIT', amount: 100n }],
        }),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 403 && err.code === 'INSUFFICIENT_SCOPE',
    );
  });

  it('executes deadlock-free multi-wallet /batch transfers, replays idempotently, and rolls back atomically on 402', async () => {
    const client = new WalletClient({
      baseUrl,
      appId: APP_A_ID,
      secretKey: APP_A_SECRET,
    });

    const eurSession = await client.createSession(USER_ID, 'EUR');
    sessionToken = eurSession.token;

    const batchId = crypto.randomUUID();
    const txEurId = crypto.randomUUID();
    const txUsdId = crypto.randomUUID();

    // Pass USD_WALLET_ID before EUR_WALLET_ID so service sorts UUIDs ascending (`EUR` < `USD`) before FOR UPDATE
    const batchRes = await client.batch({
      batchId,
      items: [
        { transactionId: txUsdId, walletId: USD_WALLET_ID, type: 'CREDIT', amount: 1500n, currency: 'USD' },
        {
          transactionId: txEurId,
          walletId: EUR_WALLET_ID,
          type: 'DEBIT',
          amount: 2500n,
          currency: 'EUR',
          metadata: { orderId: 'ord_123', description: 'Batch Settlement' },
        },
      ],
    });
    assert.equal(batchRes.count, 2);
    assert.equal(wallets.get(EUR_WALLET_ID)!.balance, 10000n);
    assert.equal(wallets.get(USD_WALLET_ID)!.balance, 7500n);

    // Exact batch retry -> 200 OK idempotent replay without mutating balances again
    const replayBatch = await client.batch({
      batchId,
      items: [
        { transactionId: txUsdId, walletId: USD_WALLET_ID, type: 'CREDIT', amount: 1500n, currency: 'USD' },
        { transactionId: txEurId, walletId: EUR_WALLET_ID, type: 'DEBIT', amount: 2500n, currency: 'EUR' },
      ],
    });
    assert.equal(replayBatch.count, 2);
    assert.equal(wallets.get(EUR_WALLET_ID)!.balance, 10000n);

    // Altered amount on reused batch transactionId -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        client.batch({
          batchId,
          items: [
            { transactionId: txUsdId, walletId: USD_WALLET_ID, type: 'CREDIT', amount: 9999n, currency: 'USD' },
            { transactionId: txEurId, walletId: EUR_WALLET_ID, type: 'DEBIT', amount: 2500n, currency: 'EUR' },
          ],
        }),
      (err: unknown) =>
        err instanceof WalletApiError && err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    // Atomic rollback of entire batch when second item exceeds balance (402)
    await assert.rejects(
      () =>
        client.batch({
          items: [
            { walletId: USD_WALLET_ID, type: 'CREDIT', amount: 5000n },
            { walletId: EUR_WALLET_ID, type: 'DEBIT', amount: 999_999n },
          ],
        }),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 402,
    );
    // USD_WALLET_ID must remain 7500n (first item rolled back cleanly!)
    assert.equal(wallets.get(USD_WALLET_ID)!.balance, 7500n);
  });

  it('reconstructs exact point-in-time historical balances via /balance-at and paginates with { data, nextCursor, hasMore }', async () => {
    const client = new WalletClient({
      baseUrl,
      appId: APP_A_ID,
      secretKey: APP_A_SECRET,
    });

    // At genesisTimestamp + 1s (before today's 2500n batch debit), EUR balance was 12500
    const historical = await client.getBalanceAt(
      sessionToken,
      new Date(genesisTimestamp.getTime() + 1_000),
      'EUR',
    );
    assert.equal(historical.balance, '12500');
    assert.equal(historical.held_balance, '0');

    // Place a short-TTL HOLD, verify /balance-at now shows 8000 available + 2000 held, then auto-expire
    const shortHold = await client.hold(sessionToken, { amount: 2000n, currency: 'EUR', ttlSeconds: 5 });
    const duringHold = await client.getBalanceAt(sessionToken, new Date(Date.now() + 500));
    assert.equal(duringHold.balance, '8000');
    assert.equal(duringHold.held_balance, '2000');

    ledgerByTxId.get(shortHold.transaction_id)!.expiresAt = new Date(Date.now() - 1_000);
    const sweep = await expireOverdueHoldsFn(new Date());
    assert.equal(sweep.expiredCount, 1);
    assert.equal(wallets.get(EUR_WALLET_ID)!.balance, 10000n);

    // Cursor pagination returns { data, nextCursor, hasMore }
    const page1 = await client.listTransactions(sessionToken, { limit: 2 });
    assert.equal(page1.data.length, 2);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = await client.listTransactions(sessionToken, { limit: 2, cursor: page1.nextCursor });
    assert.ok(page2.data.length >= 1);
  });

  it('enforces 423 WALLET_FROZEN, exports CSV, verifies webhook backoff, and reconciles all 3 currency wallets', async () => {
    const client = new WalletClient({
      baseUrl,
      appId: APP_A_ID,
      secretKey: APP_A_SECRET,
    });

    wallets.get(EUR_WALLET_ID)!.status = 'FROZEN';
    await assert.rejects(
      () => client.debit(sessionToken, { amount: 100n }),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 423 && err.code === 'WALLET_FROZEN',
    );

    const credited = await client.credit(sessionToken, { amount: 500n });
    assert.equal(credited.balance, '10500');
    wallets.get(EUR_WALLET_ID)!.status = 'ACTIVE';

    const csv = await client.exportTransactionsCsv(sessionToken);
    assert.ok(csv.startsWith('id,type,amount,currency,status,createdAt,metadata'));
    assert.ok(csv.includes('"{""orderId"":""ord_123""'));

    let attempts = 0;
    const whServer = http.createServer((req, res) => {
      attempts += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(attempts < 3 ? 500 : 200);
        res.end();
      });
    });

    await new Promise<void>((resolve) => whServer.listen(0, resolve));
    const { port: whPort } = whServer.address() as AddressInfo;
    try {
      const body = JSON.stringify({ event: 'wallet.credited' });
      const ok = await deliverWebhookWithRetry(
        `http://127.0.0.1:${whPort}/wh`,
        body,
        signWebhookPayload(APP_A_SECRET, body),
        'wallet.credited',
        { maxRetries: 3, baseDelayMs: 5 },
      );
      assert.equal(ok, true);
      assert.equal(attempts, 3);
    } finally {
      await new Promise<void>((resolve, reject) =>
        whServer.close((err) => (err ? reject(err) : resolve())),
      );
    }

    const allTxs = Array.from(ledgerByTxId.values());
    const cleanAudit = auditWallets(
      Array.from(wallets.values()).map((w) => ({
        id: w.id,
        currency: w.currency,
        balance: w.balance,
        heldBalance: w.heldBalance,
        transactions: allTxs.filter((tx) => tx.walletId === w.id),
      })),
    );
    assert.equal(cleanAudit.totalWalletsChecked, 3);
    assert.equal(cleanAudit.discrepancies.length, 0);
  });

  it('supports v1.1 features: /livez & /readyz, session HMAC + revoke, partial capture, atomic transfer, wallet limits, secret rotation grace window, and admin API', async () => {
    // 1. /livez & /readyz
    const liveRes = await fetch(`${baseUrl}/livez`);
    assert.equal(liveRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);

    // 2. Unauthenticated POST /api/v1/sessions must be rejected (401)
    const unauthSession = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: USER_ID, app_id: APP_A_ID, currency: 'EUR' }),
    });
    assert.equal(unauthSession.status, 401);

    // 3. Session revocation
    const client = new WalletClient({ baseUrl, appId: APP_A_ID, secretKey: APP_A_SECRET });
    const tempSession = await client.createSession(USER_ID, 'EUR');
    const revoked = await client.revokeSession(tempSession.token);
    assert.equal(revoked.revoked, true);
    await assert.rejects(
      () => client.getBalance(tempSession.token),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 401,
    );

    // 4. Partial capture on HOLD (hold 1000, capture 600 -> 400 auto-released)
    const beforeBal = wallets.get(EUR_WALLET_ID)!.balance;
    const holdTx = await client.hold(sessionToken, { amount: 1000n, currency: 'EUR' });
    const capTx = await client.capture(sessionToken, {
      holdTransactionId: holdTx.transaction_id,
      amount: 600n,
      currency: 'EUR',
    });
    assert.equal(capTx.amount, '600');
    assert.equal(wallets.get(EUR_WALLET_ID)!.balance, beforeBal - 600n);
    assert.equal(wallets.get(EUR_WALLET_ID)!.heldBalance, 0n);

    // 5. Atomic wallet-to-wallet transfer (EUR -> EUR_WALLET_2)
    const EUR_WALLET_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    wallets.set(EUR_WALLET_2, {
      id: EUR_WALLET_2,
      userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      balance: 0n,
      heldBalance: 0n,
      currency: 'EUR',
      status: 'ACTIVE',
      isSandbox: false,
      maxTransactionAmount: null,
      dailySpendLimit: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const transferRes = await client.transfer(sessionToken, {
      destinationWalletId: EUR_WALLET_2,
      amount: 500n,
      currency: 'EUR',
    });
    assert.equal(transferRes.source.type, 'TRANSFER_OUT');
    assert.equal(transferRes.destination.type, 'TRANSFER_IN');
    assert.equal(wallets.get(EUR_WALLET_2)!.balance, 500n);

    // 6. Per-wallet spending limit via Admin API
    const limitRes = await fetch(`${baseUrl}/api/v1/admin/wallets/${EUR_WALLET_ID}/limits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ max_transaction_amount: 100 }),
    });
    assert.equal(limitRes.status, 200);
    await assert.rejects(
      () => client.debit(sessionToken, { amount: 200n, currency: 'EUR' }),
      (err: unknown) => err instanceof WalletApiError && err.statusCode === 403 && err.code === 'WALLET_LIMIT_EXCEEDED',
    );
    await fetch(`${baseUrl}/api/v1/admin/wallets/${EUR_WALLET_ID}/limits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ max_transaction_amount: null }),
    });

    // 7. Zero-downtime secret rotation via Admin API (both old and new secret work during grace window)
    const rotRes = await fetch(`${baseUrl}/api/v1/admin/apps/${APP_A_ID}/rotate-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ grace_hours: 24 }),
    });
    assert.equal(rotRes.status, 200);
    const rotBody = (await rotRes.json()) as { data: { secret_key: string } };
    const rotatedClient = new WalletClient({
      baseUrl,
      appId: APP_A_ID,
      secretKey: rotBody.data.secret_key,
    });
    const balWithOld = await client.getBalance(sessionToken);
    const balWithNew = await rotatedClient.getBalance(sessionToken);
    assert.equal(balWithOld.balance, balWithNew.balance);

    // 8. Admin reconcile endpoint confirms 0 discrepancies after partial capture + transfer
    const recRes = await fetch(`${baseUrl}/api/v1/admin/reconcile`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(recRes.status, 200);
    const recBody = (await recRes.json()) as { data: { ok: boolean; discrepancies: unknown[] } };
    assert.equal(recBody.data.ok, true);
    assert.equal(recBody.data.discrepancies.length, 0);
  });
});
