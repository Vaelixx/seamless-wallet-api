import crypto from 'node:crypto';
import { Router } from 'express';
import { auditWallets } from '../../scripts/reconcile';
import { config } from '../config/env';
import { prisma } from '../db';
import { AppError, asyncHandler, sendPaginated, sendSuccess } from '../errors';
import { requireAdminKey } from '../middleware/requireAdminKey';
import { listAuditLogs, recordAuditLog } from '../services/audit.service';
import { assertSafeWebhookUrl } from '../services/webhook';
import { encrypt } from '../utils/crypto';
import {
  adminCreateAppSchema,
  adminRotateSecretSchema,
  adminWalletLimitsSchema,
  adminWalletStatusSchema,
  cursorPaginationSchema,
  uuidSchema,
} from '../validation';

const DEFAULT_SCOPES = [
  'wallet:read',
  'wallet:debit',
  'wallet:credit',
  'wallet:rollback',
  'wallet:hold',
  'wallet:batch',
  'wallet:transfer',
];

export const adminRouter = Router();

adminRouter.use(requireAdminKey);

adminRouter.get(
  '/audit-logs',
  asyncHandler(async (req, res) => {
    const query = cursorPaginationSchema.parse(req.query);
    const page = await listAuditLogs(query);
    sendPaginated(res, page);
  }),
);

adminRouter.post(
  '/apps',
  asyncHandler(async (req, res) => {
    const body = adminCreateAppSchema.parse(req.body);
    if (body.webhook_url) {
      assertSafeWebhookUrl(body.webhook_url);
    }

    const plainSecret = crypto.randomBytes(32).toString('hex');
    const encryptedSecret = encrypt(plainSecret);

    const created = await prisma.$transaction(async (tx) => {
      const app = await tx.app.create({
        data: {
          name: body.name,
          secretKey: encryptedSecret,
          isSandbox: body.is_sandbox,
          scopes: body.scopes ?? DEFAULT_SCOPES,
          allowedIps: body.allowed_ips ?? [],
          maxTransactionAmount: body.max_transaction_amount ?? null,
          dailySpendLimit: body.daily_spend_limit ?? null,
          webhookUrl: body.webhook_url ?? null,
        },
      });

      await recordAuditLog(
        {
          action: 'APP_CREATED',
          actor: 'api:admin',
          targetType: 'App',
          targetId: app.id,
          details: { name: app.name, isSandbox: app.isSandbox, scopes: app.scopes },
        },
        tx,
      );

      return app;
    });

    sendSuccess(
      res,
      {
        app_id: created.id,
        name: created.name,
        secret_key: plainSecret,
        is_sandbox: created.isSandbox,
        scopes: created.scopes,
        allowed_ips: created.allowedIps,
        webhook_url: created.webhookUrl,
        created_at: created.createdAt.toISOString(),
      },
      201,
    );
  }),
);

adminRouter.post(
  '/apps/:appId/rotate-secret',
  asyncHandler(async (req, res) => {
    const appId = uuidSchema.parse(req.params.appId);
    const body = adminRotateSecretSchema.parse(req.body ?? {});
    const graceHours = body.grace_hours ?? config.SECRET_ROTATION_GRACE_HOURS;

    const existing = await prisma.app.findUnique({
      where: { id: appId },
      select: { id: true, name: true, secretKey: true },
    });

    if (!existing) {
      throw new AppError(404, 'APP_NOT_FOUND', 'App not found');
    }

    const newPlainSecret = crypto.randomBytes(32).toString('hex');
    const newEncryptedSecret = encrypt(newPlainSecret);
    const previousSecretExpiresAt =
      graceHours > 0 ? new Date(Date.now() + graceHours * 3_600_000) : null;

    await prisma.$transaction(async (tx) => {
      await tx.app.update({
        where: { id: appId },
        data: {
          secretKey: newEncryptedSecret,
          previousSecretKey: graceHours > 0 ? existing.secretKey : null,
          previousSecretExpiresAt,
        },
      });

      await recordAuditLog(
        {
          action: 'SECRET_ROTATED',
          actor: 'api:admin',
          targetType: 'App',
          targetId: existing.id,
          details: { appName: existing.name, graceHours },
        },
        tx,
      );
    });

    sendSuccess(res, {
      app_id: existing.id,
      secret_key: newPlainSecret,
      grace_hours: graceHours,
      previous_secret_expires_at: previousSecretExpiresAt ? previousSecretExpiresAt.toISOString() : null,
    });
  }),
);

adminRouter.post(
  '/wallets/:walletId/status',
  asyncHandler(async (req, res) => {
    const walletId = uuidSchema.parse(req.params.walletId);
    const body = adminWalletStatusSchema.parse(req.body);

    const existing = await prisma.wallet.findUnique({
      where: { id: walletId },
      select: { id: true, status: true, currency: true },
    });

    if (!existing) {
      throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const wallet = await tx.wallet.update({
        where: { id: walletId },
        data: { status: body.status },
      });

      await recordAuditLog(
        {
          action: 'WALLET_STATUS_CHANGED',
          actor: 'api:admin',
          targetType: 'Wallet',
          targetId: wallet.id,
          details: {
            previousStatus: existing.status,
            newStatus: body.status,
            ...(body.reason ? { reason: body.reason } : {}),
          },
        },
        tx,
      );

      return wallet;
    });

    sendSuccess(res, {
      wallet_id: updated.id,
      status: updated.status,
      currency: updated.currency,
    });
  }),
);

adminRouter.post(
  '/wallets/:walletId/limits',
  asyncHandler(async (req, res) => {
    const walletId = uuidSchema.parse(req.params.walletId);
    const body = adminWalletLimitsSchema.parse(req.body);

    const existing = await prisma.wallet.findUnique({
      where: { id: walletId },
      select: { id: true, currency: true, maxTransactionAmount: true, dailySpendLimit: true },
    });

    if (!existing) {
      throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found');
    }

    const updated = await prisma.wallet.update({
      where: { id: walletId },
      data: {
        ...(body.max_transaction_amount !== undefined
          ? { maxTransactionAmount: body.max_transaction_amount }
          : {}),
        ...(body.daily_spend_limit !== undefined ? { dailySpendLimit: body.daily_spend_limit } : {}),
      },
    });

    sendSuccess(res, {
      wallet_id: updated.id,
      currency: updated.currency,
      max_transaction_amount:
        updated.maxTransactionAmount !== null ? updated.maxTransactionAmount.toString() : null,
      daily_spend_limit: updated.dailySpendLimit !== null ? updated.dailySpendLimit.toString() : null,
    });
  }),
);

adminRouter.post(
  '/reconcile',
  asyncHandler(async (_req, res) => {
    const walletRecords = await prisma.wallet.findMany({
      select: {
        id: true,
        currency: true,
        balance: true,
        heldBalance: true,
        transactions: {
          select: { type: true, status: true, amount: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    const summary = auditWallets(walletRecords);

    await recordAuditLog({
      action: 'RECONCILIATION_RUN',
      actor: 'api:admin',
      targetType: 'System',
      targetId: 'ledger',
      details: {
        totalWalletsChecked: summary.totalWalletsChecked,
        totalTransactionsAudited: summary.totalTransactionsAudited,
        totalVolume: summary.totalVolume.toString(),
        discrepanciesFound: summary.discrepancies.length,
      },
    });

    sendSuccess(res, {
      ok: summary.discrepancies.length === 0,
      total_wallets_checked: summary.totalWalletsChecked,
      total_transactions_audited: summary.totalTransactionsAudited,
      total_volume: summary.totalVolume.toString(),
      discrepancies: summary.discrepancies.map((d) => ({
        wallet_id: d.walletId,
        currency: d.currency,
        stored_balance: d.storedBalance.toString(),
        expected_balance: d.expectedBalance.toString(),
        stored_held_balance: d.storedHeldBalance.toString(),
        expected_held_balance: d.expectedHeldBalance.toString(),
      })),
    });
  }),
);
