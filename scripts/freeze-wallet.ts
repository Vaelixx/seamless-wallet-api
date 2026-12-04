import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import type { WalletStatus } from '@prisma/client';
import { prisma } from '../src/db';
import { recordAuditLog } from '../src/services/audit.service';
import { uuidSchema } from '../src/validation';

async function resolveInputs(): Promise<{ walletId: string; desiredStatus?: WalletStatus }> {
  const cliWalletId = process.argv[2]?.trim();
  const cliStatus = process.argv[3]?.trim().toUpperCase();

  if (cliWalletId) {
    const parsedId = uuidSchema.safeParse(cliWalletId);
    if (!parsedId.success) {
      throw new Error(`Invalid WALLET_ID UUID: ${cliWalletId}`);
    }
    if (cliStatus && cliStatus !== 'ACTIVE' && cliStatus !== 'FROZEN') {
      throw new Error(`Invalid status "${cliStatus}". Expected ACTIVE or FROZEN.`);
    }
    return {
      walletId: parsedId.data,
      ...(cliStatus ? { desiredStatus: cliStatus as WalletStatus } : {}),
    };
  }

  const rl = readline.createInterface({ input, output });
  try {
    let walletId = '';
    while (!walletId) {
      const entered = (await rl.question('Target WALLET_ID (UUID): ')).trim();
      const parsed = uuidSchema.safeParse(entered);
      if (parsed.success) {
        walletId = parsed.data;
      } else {
        console.log('Please enter a valid UUID.');
      }
    }

    const statusAnswer = (
      await rl.question('Target status — ACTIVE, FROZEN, or leave blank to toggle: ')
    )
      .trim()
      .toUpperCase();

    if (statusAnswer && statusAnswer !== 'ACTIVE' && statusAnswer !== 'FROZEN') {
      throw new Error('Status must be ACTIVE, FROZEN, or blank.');
    }

    return {
      walletId,
      ...(statusAnswer ? { desiredStatus: statusAnswer as WalletStatus } : {}),
    };
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const { walletId, desiredStatus } = await resolveInputs();

  const existing = await prisma.wallet.findUnique({
    where: { id: walletId },
    select: { id: true, userId: true, currency: true, status: true, balance: true },
  });

  if (!existing) {
    console.error(`[Error] Wallet not found for WALLET_ID: ${walletId}`);
    process.exit(1);
  }

  const nextStatus: WalletStatus =
    desiredStatus ?? (existing.status === 'ACTIVE' ? 'FROZEN' : 'ACTIVE');

  const updated = await prisma.$transaction(async (tx) => {
    const w = await tx.wallet.update({
      where: { id: walletId },
      data: { status: nextStatus },
    });

    await recordAuditLog(
      {
        action: 'WALLET_STATUS_CHANGED',
        targetType: 'Wallet',
        targetId: w.id,
        details: {
          userId: existing.userId,
          currency: existing.currency,
          previousStatus: existing.status,
          newStatus: w.status,
        },
      },
      tx,
    );

    return w;
  });

  console.log('\n====================================================');
  console.log(`  Wallet Status Updated (${updated.currency})`);
  console.log('====================================================');
  console.log(`WALLET_ID = "${updated.id}"`);
  console.log(`STATUS    = ${existing.status} -> ${updated.status}`);
}

main()
  .catch((err: unknown) => {
    console.error('[FreezeWallet Error]', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
