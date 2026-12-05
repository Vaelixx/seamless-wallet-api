import { Router, type Request } from 'express';
import { AppError, asyncHandler, sendPaginated, sendSuccess } from '../errors';
import { requireScope } from '../middleware/requireScope';
import { verifyHmac } from '../middleware/verifyHmac';
import { verifySession } from '../middleware/verifySession';
import {
  batchWalletMutations,
  captureWallet,
  creditWallet,
  debitWallet,
  exportWalletTransactionsCsv,
  exportWalletTransactionsJson,
  getBalance,
  getWalletBalanceAt,
  getWalletSummary,
  holdWallet,
  listWalletTransactions,
  listWalletWebhooks,
  releaseWallet,
  rollbackWallet,
  transferWallet,
} from '../services/wallet.service';
import { retryWebhookDelivery } from '../services/webhook';
import type { AuthenticatedApp, SessionAuthContext } from '../types/express';
import {
  balanceAtQuerySchema,
  balanceQuerySchema,
  batchSchema,
  captureSchema,
  creditSchema,
  cursorPaginationSchema,
  debitSchema,
  exportTransactionsQuerySchema,
  holdResolutionSchema,
  holdSchema,
  listTransactionsQuerySchema,
  rollbackSchema,
  transferSchema,
  uuidSchema,
} from '../validation';

export const walletRouter = Router();

walletRouter.use(verifyHmac);

function requireApp(req: Request): AuthenticatedApp {
  if (!req.appClient) {
    throw new AppError(401, 'MISSING_APP_CONTEXT', 'Authenticated app context not initialized');
  }
  return req.appClient;
}

function requireSession(req: Request): SessionAuthContext {
  if (!req.sessionAuth) {
    throw new AppError(401, 'MISSING_SESSION_CONTEXT', 'Session context not initialized');
  }
  return req.sessionAuth;
}

walletRouter.post(
  '/batch',
  requireScope('wallet:batch'),
  asyncHandler(async (req, res) => {
    const appClient = requireApp(req);
    const body = batchSchema.parse(req.body);
    const result = await batchWalletMutations({
      appId: appClient.id,
      appIsSandbox: appClient.isSandbox,
      appScopes: appClient.scopes,
      batchId: body.batch_id,
      items: body.items,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.get(
  '/balance',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const { currency } = balanceQuerySchema.parse(req.query);
    const result = await getBalance(session.walletId, currency);
    sendSuccess(res, result);
  }),
);

walletRouter.get(
  '/balance-at',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const { timestamp, currency } = balanceAtQuerySchema.parse(req.query);
    const result = await getWalletBalanceAt(session.walletId, timestamp, currency);
    sendSuccess(res, result);
  }),
);

walletRouter.get(
  '/summary',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const result = await getWalletSummary(session.walletId);
    sendSuccess(res, result);
  }),
);

walletRouter.get(
  '/transactions/export',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const { format, type } = exportTransactionsQuerySchema.parse(req.query);

    if (format === 'csv') {
      const csv = await exportWalletTransactionsCsv(session.walletId, type);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="ledger.csv"');
      res.status(200).send(csv);
      return;
    }

    const jsonExport = await exportWalletTransactionsJson(session.walletId, type);
    res.setHeader('Content-Disposition', 'attachment; filename="ledger.json"');
    sendSuccess(res, jsonExport);
  }),
);

walletRouter.get(
  '/transactions',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const query = listTransactionsQuerySchema.parse(req.query);
    const page = await listWalletTransactions(session.walletId, query);
    sendPaginated(res, page);
  }),
);

walletRouter.get(
  '/webhooks',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const query = cursorPaginationSchema.parse(req.query);
    const page = await listWalletWebhooks(session.walletId, session.appId, query);
    sendPaginated(res, page);
  }),
);

walletRouter.post(
  '/webhooks/:id/retry',
  verifySession,
  requireScope('wallet:read'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const deliveryId = uuidSchema.parse(req.params.id);
    const result = await retryWebhookDelivery(deliveryId, session.walletId, session.appId);
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/transfer',
  verifySession,
  requireScope('wallet:transfer'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = transferSchema.parse(req.body);
    const result = await transferWallet({
      walletId: session.walletId,
      destinationWalletId: body.destination_wallet_id,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      amount: body.amount,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/debit',
  verifySession,
  requireScope('wallet:debit'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = debitSchema.parse(req.body);
    const result = await debitWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      amount: body.amount,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/credit',
  verifySession,
  requireScope('wallet:credit'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = creditSchema.parse(req.body);
    const result = await creditWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      amount: body.amount,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/rollback',
  verifySession,
  requireScope('wallet:rollback'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = rollbackSchema.parse(req.body);
    const result = await rollbackWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      originalTransactionId: body.original_transaction_id,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/hold',
  verifySession,
  requireScope('wallet:hold'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = holdSchema.parse(req.body);
    const result = await holdWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      amount: body.amount,
      currency: body.currency,
      ttlSeconds: body.ttlSeconds,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/capture',
  verifySession,
  requireScope('wallet:hold'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = captureSchema.parse(req.body);
    const result = await captureWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      holdTransactionId: body.hold_transaction_id,
      amount: body.amount,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);

walletRouter.post(
  '/release',
  verifySession,
  requireScope('wallet:hold'),
  asyncHandler(async (req, res) => {
    const session = requireSession(req);
    const body = holdResolutionSchema.parse(req.body);
    const result = await releaseWallet({
      walletId: session.walletId,
      appId: session.appId,
      sessionId: session.sessionId,
      appIsSandbox: session.isSandbox,
      transactionId: body.transaction_id,
      holdTransactionId: body.hold_transaction_id,
      currency: body.currency,
      metadata: body.metadata,
    });
    sendSuccess(res, result);
  }),
);
