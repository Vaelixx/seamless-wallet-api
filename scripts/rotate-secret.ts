import crypto from 'node:crypto';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import { config } from '../src/config/env';
import { prisma } from '../src/db';
import { recordAuditLog } from '../src/services/audit.service';
import { encrypt } from '../src/utils/crypto';
import { uuidSchema } from '../src/validation';

async function resolveAppId(): Promise<string> {
  const cliArg = process.argv[2]?.trim();
  if (cliArg) {
    const parsed = uuidSchema.safeParse(cliArg);
    if (!parsed.success) {
      throw new Error(`Invalid UUID for app_id: ${cliArg}`);
    }
    return parsed.data;
  }

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const entered = (await rl.question('Target APP_ID (UUID) to rotate secret for: ')).trim();
      const parsed = uuidSchema.safeParse(entered);
      if (parsed.success) {
        return parsed.data;
      }
      console.log('Please enter a valid UUID.');
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const appId = await resolveAppId();
  const existing = await prisma.app.findUnique({
    where: { id: appId },
    select: { id: true, name: true, secretKey: true },
  });

  if (!existing) {
    console.error(`[Error] App not found for APP_ID: ${appId}`);
    process.exit(1);
  }

  const newPlainSecret = crypto.randomBytes(32).toString('hex');
  const encryptedSecret = encrypt(newPlainSecret);
  const graceHours = config.SECRET_ROTATION_GRACE_HOURS;
  const previousSecretExpiresAt =
    graceHours > 0 ? new Date(Date.now() + graceHours * 3_600_000) : null;

  await prisma.$transaction(async (tx) => {
    await tx.app.update({
      where: { id: appId },
      data: {
        secretKey: encryptedSecret,
        previousSecretKey: graceHours > 0 ? existing.secretKey : null,
        previousSecretExpiresAt,
      },
    });

    await recordAuditLog(
      {
        action: 'SECRET_ROTATED',
        targetType: 'App',
        targetId: existing.id,
        details: { appName: existing.name, graceHours },
      },
      tx,
    );
  });

  console.log('\n====================================================');
  console.log(`  Rotated Secret for App: ${existing.name}`);
  console.log('====================================================');
  console.log(`APP_ID="${existing.id}"`);
  console.log(`NEW_APP_SECRET="${newPlainSecret}"`);
  console.log('\nCopy NEW_APP_SECRET now — previous secret is invalidated and only ciphertext is stored in PostgreSQL.');
}

main()
  .catch((err: unknown) => {
    console.error('[RotateSecret Error]', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
