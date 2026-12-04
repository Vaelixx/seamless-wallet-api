import 'dotenv/config';
import crypto from 'node:crypto';
import { prisma } from '../src/db';
import { encrypt } from '../src/utils/crypto';

const DEMO_USER_ID = '00000000-0000-4000-8000-000000000001';
const DEMO_EUR_WALLET_ID = '00000000-0000-4000-8000-000000000002';
const DEMO_APP_ID = '00000000-0000-4000-8000-000000000003';
const DEMO_EUR_GENESIS_TX_ID = '00000000-0000-4000-8000-000000000004';
const DEMO_USD_WALLET_ID = '00000000-0000-4000-8000-000000000005';
const DEMO_USD_GENESIS_TX_ID = '00000000-0000-4000-8000-000000000006';

async function ensureSeededWallet(params: {
  walletId: string;
  userId: string;
  appId: string;
  currency: string;
  genesisTxId: string;
  initialFunding: bigint;
}) {
  return prisma.$transaction(async (tx) => {
    const wallet = await tx.wallet.upsert({
      where: { userId_currency: { userId: params.userId, currency: params.currency } },
      update: {},
      create: {
        id: params.walletId,
        userId: params.userId,
        balance: 0n,
        heldBalance: 0n,
        currency: params.currency,
        status: 'ACTIVE',
        isSandbox: false,
      },
    });

    const genesisTx = await tx.transaction.findUnique({
      where: { transactionId: params.genesisTxId },
    });

    if (!genesisTx) {
      const updated = await tx.wallet.update({
        where: { id: wallet.id },
        data: { balance: wallet.balance + params.initialFunding },
      });

      await tx.transaction.create({
        data: {
          transactionId: params.genesisTxId,
          walletId: wallet.id,
          appId: params.appId,
          type: 'CREDIT',
          status: 'COMPLETED',
          amount: params.initialFunding,
          balanceBefore: wallet.balance,
          balanceAfter: updated.balance,
          heldBalanceBefore: wallet.heldBalance,
          heldBalanceAfter: wallet.heldBalance,
          currency: wallet.currency,
          metadata: { source: 'genesis_seed' },
        },
      });

      return updated;
    }

    return wallet;
  });
}

async function main(): Promise<void> {
  const plainAppSecret = process.env.APP_SECRET || crypto.randomBytes(32).toString('hex');
  const encryptedAppSecret = encrypt(plainAppSecret);

  const defaultScopes = [
    'wallet:read',
    'wallet:debit',
    'wallet:credit',
    'wallet:rollback',
    'wallet:hold',
    'wallet:batch',
  ];

  const app = await prisma.app.upsert({
    where: { id: DEMO_APP_ID },
    update: { secretKey: encryptedAppSecret, isActive: true, scopes: defaultScopes },
    create: {
      id: DEMO_APP_ID,
      name: 'Default Demo App',
      secretKey: encryptedAppSecret,
      isActive: true,
      isSandbox: false,
      scopes: defaultScopes,
    },
  });

  const user = await prisma.user.upsert({
    where: { email: 'demo@seamlesswallet.local' },
    update: {},
    create: {
      id: DEMO_USER_ID,
      email: 'demo@seamlesswallet.local',
      isActive: true,
    },
  });

  const eurWallet = await ensureSeededWallet({
    walletId: DEMO_EUR_WALLET_ID,
    userId: user.id,
    appId: app.id,
    currency: 'EUR',
    genesisTxId: DEMO_EUR_GENESIS_TX_ID,
    initialFunding: 10_000n,
  });

  const usdWallet = await ensureSeededWallet({
    walletId: DEMO_USD_WALLET_ID,
    userId: user.id,
    appId: app.id,
    currency: 'USD',
    genesisTxId: DEMO_USD_GENESIS_TX_ID,
    initialFunding: 5_000n,
  });

  console.log('\nSeeded multi-currency demo records (reconcilable genesis ledger + AES-256-GCM secret):');
  console.log(`  USER_ID       = ${user.id}`);
  console.log(`  EUR_WALLET_ID = ${eurWallet.id} (balance: ${eurWallet.balance.toString()} EUR minor units)`);
  console.log(`  USD_WALLET_ID = ${usdWallet.id} (balance: ${usdWallet.balance.toString()} USD minor units)`);
  console.log(`  APP_ID        = ${app.id}`);
  console.log('  SECRET        = (plaintext stored locally in .env as APP_SECRET; AES-256-GCM ciphertext stored in DB)');
}

main()
  .catch((err: unknown) => {
    console.error('[Seed Error]', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
