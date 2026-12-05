import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Transaction, TransactionStatus, TransactionType, WalletStatus } from '@prisma/client';
import { WalletApiError, WalletClient } from '../sdk/WalletClient';
import { auditWallets } from './reconcile';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.RATE_LIMIT_MAX_REQUESTS ??= '10000';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@localhost:5432/seamless_wallet_sim';
process.env.JWT_SECRET ??= 'sim-jwt-secret-with-at-least-32-characters-entropy';
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_ID = '22222222-2222-4222-8222-222222222222';
const APP_ID = '33333333-3333-4333-8333-333333333333';
const GENESIS_TX_ID = '55555555-5555-4555-8555-555555555555';
const APP_SECRET = 'simulator-partner-app-hmac-secret-key';

async function runSimulation(): Promise<void> {
  const { encrypt } = await import('../src/utils/crypto');
  const { prisma } = await import('../src/db');
  const { app } = await import('../src/app');

  const walletState = {
    id: WALLET_ID,
    userId: USER_ID,
    balance: 50_000n,
    heldBalance: 0n,
    currency: 'EUR',
    status: 'ACTIVE' as WalletStatus,
    isSandbox: false,
    maxTransactionAmount: null as bigint | null,
    dailySpendLimit: null as bigint | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const appRecord = {
    id: APP_ID,
    name: 'Chaos Simulator App',
    secretKey: encrypt(APP_SECRET),
    previousSecretKey: null as string | null,
    previousSecretExpiresAt: null as Date | null,
    isActive: true,
    isSandbox: false,
    scopes: [
      'wallet:read',
      'wallet:debit',
      'wallet:credit',
      'wallet:rollback',
      'wallet:hold',
      'wallet:batch',
      'wallet:transfer',
    ],
    allowedIps: [] as string[],
    maxTransactionAmount: null,
    dailySpendLimit: null,
    webhookUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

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
  let walletLockChain = Promise.resolve();

  ledgerByTxId.set(GENESIS_TX_ID, {
    id: crypto.randomUUID(),
    transactionId: GENESIS_TX_ID,
    originalTransactionId: null,
    requestHash: null,
    walletId: WALLET_ID,
    appId: APP_ID,
    sessionId: null,
    type: 'CREDIT',
    status: 'COMPLETED',
    amount: 50_000n,
    balanceBefore: 0n,
    balanceAfter: 50_000n,
    heldBalanceBefore: 0n,
    heldBalanceAfter: 0n,
    currency: 'EUR',
    metadata: { source: 'genesis_simulation' },
    expiresAt: null,
    createdAt: new Date(),
  });

  Object.assign(prisma.app, {
    findUnique: async ({ where }: { where: { id: string } }) => (where.id === APP_ID ? appRecord : null),
  });

  Object.assign(prisma.user, {
    findUnique: async ({ where }: { where: { id: string } }) =>
      where.id === USER_ID ? { id: USER_ID, isActive: true } : null,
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
      return {
        ...record,
        user: { isActive: true },
        wallet: {
          id: WALLET_ID,
          status: walletState.status,
          currency: walletState.currency,
          isSandbox: walletState.isSandbox,
        },
      };
    },
  });

  Object.assign(prisma.wallet, {
    findUnique: async ({
      where,
    }: {
      where: { id?: string; userId_currency?: { userId: string; currency: string } };
    }) => {
      if (where.id === WALLET_ID) return { ...walletState };
      if (
        where.userId_currency?.userId === USER_ID &&
        where.userId_currency?.currency === walletState.currency
      ) {
        return { ...walletState };
      }
      return null;
    },
  });

  Object.assign(prisma.transaction, {
    count: async () => ledgerByTxId.size,
  });

  Object.assign(prisma, {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      let releaseLock!: () => void;
      const prevLock = walletLockChain;
      walletLockChain = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevLock;

      let draftBalance = walletState.balance;
      let draftHeld = walletState.heldBalance;
      const staged: Transaction[] = [];

      const txClient = {
        $queryRaw: async (strings: TemplateStringsArray) => {
          await new Promise((resolve) => setImmediate(resolve));
          if (strings[0]?.includes('FROM apps')) {
            return [{ id: APP_ID }];
          }
          return [
            {
              id: walletState.id,
              user_id: walletState.userId,
              balance: draftBalance,
              held_balance: draftHeld,
              currency: walletState.currency,
              status: walletState.status,
              is_sandbox: walletState.isSandbox,
              created_at: walletState.createdAt,
              updated_at: walletState.updatedAt,
            },
          ];
        },
        app: {
          findUnique: async ({ where }: { where: { id: string } }) =>
            where.id === APP_ID ? appRecord : null,
        },
        wallet: {
          update: async ({ data }: { data: { balance?: bigint; heldBalance?: bigint } }) => {
            if (data.balance !== undefined) draftBalance = data.balance;
            if (data.heldBalance !== undefined) draftHeld = data.heldBalance;
            walletState.updatedAt = new Date();
            return { ...walletState, balance: draftBalance, heldBalance: draftHeld };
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
          findMany: async () => Array.from(ledgerByTxId.values()),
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
            staged.push(row);
            return row;
          },
        },
      };

      try {
        const result = await fn(txClient);
        walletState.balance = draftBalance;
        walletState.heldBalance = draftHeld;
        for (const row of staged) {
          ledgerByTxId.set(row.transactionId, row);
          if (row.originalTransactionId) {
            ledgerByOriginalId.set(row.originalTransactionId, row);
          }
        }
        return result;
      } finally {
        releaseLock();
      }
    },
  });

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const client = new WalletClient({
    baseUrl: `http://127.0.0.1:${port}`,
    appId: APP_ID,
    secretKey: APP_SECRET,
  });

  try {
    console.log('Running Seamless Wallet Concurrency & Chaos Simulation...');
    const { token } = await client.createSession(USER_ID, 'EUR');

    const sharedIdempotentDebitId = crypto.randomUUID();

    const tasks: Array<Promise<unknown>> = [
      client.debit(token, { amount: 12_000n, currency: 'EUR', transactionId: sharedIdempotentDebitId }),
      client.debit(token, { amount: 12_000n, currency: 'EUR', transactionId: sharedIdempotentDebitId }),
      ...Array.from({ length: 6 }, () =>
        client.debit(token, { amount: 9_000n, currency: 'EUR' }).catch((err: unknown) => {
          if (err instanceof WalletApiError && err.statusCode === 402) return 'EXPECTED_402';
          throw err;
        }),
      ),
      ...Array.from({ length: 4 }, () => client.credit(token, { amount: 2_500n, currency: 'EUR' })),
      (async () => {
        const h = await client.hold(token, { amount: 4_000n, currency: 'EUR' });
        return client.capture(token, { holdTransactionId: h.transaction_id });
      })(),
      (async () => {
        const h = await client.hold(token, { amount: 3_000n, currency: 'EUR' });
        return client.release(token, { holdTransactionId: h.transaction_id });
      })(),
      (async () => {
        const d = await client.debit(token, { amount: 1_500n, currency: 'EUR' });
        return client.rollback(token, { originalTransactionId: d.transaction_id });
      })(),
      client.rollback(token, { originalTransactionId: crypto.randomUUID() }),
    ];

    await Promise.all(tasks);

    const summary = await client.getSummary(token);
    const audit = auditWallets([
      {
        id: walletState.id,
        currency: walletState.currency,
        balance: walletState.balance,
        heldBalance: walletState.heldBalance,
        transactions: Array.from(ledgerByTxId.values()),
      },
    ]);

    console.log(`  Final Available Balance : ${summary.balance} ${summary.currency} minor units`);
    console.log(`  Final Held Balance      : ${summary.held_balance} ${summary.currency} minor units`);
    console.log(`  Transactions Audited    : ${audit.totalTransactionsAudited}`);
    console.log(`  Total Volume Processed  : ${audit.totalVolume.toString()} minor units`);
    console.log(`  Discrepancies Found     : ${audit.discrepancies.length}`);

    if (audit.discrepancies.length > 0 || walletState.balance < 0n || walletState.heldBalance < 0n) {
      console.error('[FAIL] Simulation detected a ledger or negative-balance violation!');
      process.exitCode = 1;
      return;
    }

    console.log('[OK] Simulation passed with 100% ledger consistency.');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

runSimulation().catch((err: unknown) => {
  console.error('[Simulation Error]', err);
  process.exit(1);
});
