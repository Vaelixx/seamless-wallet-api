import type { TransactionStatus, TransactionType } from '@prisma/client';
import { prisma } from '../src/db';
import { recordAuditLog } from '../src/services/audit.service';

export interface ReconcilableTransaction {
  type: TransactionType;
  status: TransactionStatus;
  amount: bigint;
}

export interface ReconcilableWallet {
  id: string;
  currency: string;
  balance: bigint;
  heldBalance: bigint;
  transactions: ReconcilableTransaction[];
}

export interface WalletDiscrepancy {
  walletId: string;
  currency: string;
  storedBalance: bigint;
  expectedBalance: bigint;
  storedHeldBalance: bigint;
  expectedHeldBalance: bigint;
}

export interface ReconciliationSummary {
  totalWalletsChecked: number;
  totalTransactionsAudited: number;
  totalVolume: bigint;
  discrepancies: WalletDiscrepancy[];
}

export function auditWallets(wallets: ReconcilableWallet[]): ReconciliationSummary {
  let totalTransactionsAudited = 0;
  let totalVolume = 0n;
  const discrepancies: WalletDiscrepancy[] = [];

  for (const wallet of wallets) {
    let expectedBalance = 0n;
    let expectedHeldBalance = 0n;

    for (const tx of wallet.transactions) {
      totalTransactionsAudited += 1;
      if (tx.status !== 'COMPLETED') {
        continue;
      }

      totalVolume += tx.amount;

      switch (tx.type) {
        case 'CREDIT':
        case 'TRANSFER_IN':
          expectedBalance += tx.amount;
          break;
        case 'DEBIT':
        case 'TRANSFER_OUT':
          expectedBalance -= tx.amount;
          break;
        case 'ROLLBACK':
          expectedBalance += tx.amount;
          break;
        case 'HOLD':
          expectedBalance -= tx.amount;
          expectedHeldBalance += tx.amount;
          break;
        case 'CAPTURE':
          expectedHeldBalance -= tx.amount;
          break;
        case 'RELEASE':
          expectedBalance += tx.amount;
          expectedHeldBalance -= tx.amount;
          break;
      }
    }

    if (expectedBalance !== wallet.balance || expectedHeldBalance !== wallet.heldBalance) {
      discrepancies.push({
        walletId: wallet.id,
        currency: wallet.currency,
        storedBalance: wallet.balance,
        expectedBalance,
        storedHeldBalance: wallet.heldBalance,
        expectedHeldBalance,
      });
    }
  }

  return {
    totalWalletsChecked: wallets.length,
    totalTransactionsAudited,
    totalVolume,
    discrepancies,
  };
}

function formatTable(rows: Array<[string, string]>): string {
  const col1Width = Math.max(...rows.map(([k]) => k.length), 6);
  const col2Width = Math.max(...rows.map(([, v]) => v.length), 5);
  const border = `+${'-'.repeat(col1Width + 2)}+${'-'.repeat(col2Width + 2)}+`;
  const header = `| ${'Metric'.padEnd(col1Width)} | ${'Value'.padEnd(col2Width)} |`;
  const body = rows.map(([k, v]) => `| ${k.padEnd(col1Width)} | ${v.padEnd(col2Width)} |`);
  return [border, header, border, ...body, border].join('\n');
}

async function main(): Promise<void> {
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
    targetType: 'System',
    targetId: 'ledger',
    details: {
      totalWalletsChecked: summary.totalWalletsChecked,
      totalTransactionsAudited: summary.totalTransactionsAudited,
      totalVolume: summary.totalVolume.toString(),
      discrepanciesFound: summary.discrepancies.length,
    },
  });

  console.log('\nSeamless Wallet — Ledger Reconciliation Audit\n');
  console.log(
    formatTable([
      ['Total Wallets Checked', summary.totalWalletsChecked.toString()],
      ['Total Transactions Audited', summary.totalTransactionsAudited.toString()],
      ['Discrepancies Found', summary.discrepancies.length.toString()],
      ['Total Volume (Minor Units)', summary.totalVolume.toString()],
    ]),
  );

  if (summary.discrepancies.length > 0) {
    console.error('\n[CRITICAL] Ledger balance mismatch detected:');
    for (const d of summary.discrepancies) {
      console.error(
        `  Wallet ${d.walletId} (${d.currency}): stored=(balance:${d.storedBalance}, held:${d.storedHeldBalance}) vs expected=(balance:${d.expectedBalance}, held:${d.expectedHeldBalance})`,
      );
    }
    process.exitCode = 1;
    return;
  }

  console.log('\n[OK] All wallet balances match the immutable ledger.');
}

if (require.main === module) {
  main()
    .catch((err: unknown) => {
      console.error('[Reconcile Error]', err);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
