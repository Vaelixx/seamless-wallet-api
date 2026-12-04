import { prisma } from '../src/db';
import { expireOverdueHolds } from '../src/services/wallet.service';

async function main(): Promise<void> {
  let totalExpired = 0;
  let totalReleased = 0n;

  while (true) {
    const { expiredCount, releasedAmountTotal } = await expireOverdueHolds(new Date(), 100);
    totalExpired += expiredCount;
    totalReleased += releasedAmountTotal;
    if (expiredCount < 100) {
      break;
    }
  }

  console.log('\n====================================================');
  console.log('  Expired Holds Cleanup Summary');
  console.log('====================================================');
  console.log(`EXPIRED_HOLDS_RELEASED = ${totalExpired}`);
  console.log(`TOTAL_MINOR_UNITS      = ${totalReleased.toString()}`);
}

main()
  .catch((err: unknown) => {
    console.error('[ExpireHolds Error]', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
