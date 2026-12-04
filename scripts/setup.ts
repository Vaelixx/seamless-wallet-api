import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(PROJECT_ROOT, '.env');

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function runCommand(command: string, label: string): void {
  console.log(`\n> ${label} (${command})...`);
  const result = spawnSync(command, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: true,
  });

  if (result.status !== 0) {
    console.error(`\n[ERROR] Step failed: ${command}`);
    process.exit(result.status ?? 1);
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input, output });

  try {
    console.log('====================================================');
    console.log('  Seamless Wallet API — Interactive Setup Wizard');
    console.log('====================================================\n');

    if (await fileExists(ENV_PATH)) {
      const overwrite = (
        await rl.question('Warning: .env already exists. Overwrite it? (y/N): ')
      )
        .trim()
        .toLowerCase();

      if (overwrite !== 'y' && overwrite !== 'yes') {
        console.log('Setup aborted. Existing .env was not modified.');
        return;
      }
      console.log('');
    }

    console.log(
      'Hint: Use a free serverless PostgreSQL URL from Neon (https://neon.tech) or Supabase (https://supabase.com),',
    );
    console.log(
      '      or a local instance (e.g. postgresql://postgres:postgres@localhost:5432/seamless_wallet).\n',
    );

    let databaseUrl = '';
    while (!databaseUrl) {
      const rawUrl = stripSurroundingQuotes(await rl.question('PostgreSQL DATABASE_URL: '));
      if (rawUrl.startsWith('postgresql://') || rawUrl.startsWith('postgres://')) {
        databaseUrl = rawUrl;
      } else {
        console.log('Please enter a valid PostgreSQL URL starting with postgresql:// or postgres://');
      }
    }

    let port = 3000;
    while (true) {
      const rawPort = (await rl.question('Server PORT [3000]: ')).trim();
      if (!rawPort) {
        port = 3000;
        break;
      }
      const parsed = Number(rawPort);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
        break;
      }
      console.log('Please enter a valid port number between 1 and 65535.');
    }

    const jwtSecret = crypto.randomBytes(32).toString('hex');
    const encryptionKey = crypto.randomBytes(32).toString('hex');
    const adminApiKey = crypto.randomBytes(32).toString('hex');
    const appSecret = crypto.randomBytes(32).toString('hex');

    const envContent = [
      'NODE_ENV="development"',
      `PORT=${port}`,
      `DATABASE_URL="${databaseUrl}"`,
      `JWT_SECRET="${jwtSecret}"`,
      `ENCRYPTION_KEY="${encryptionKey}"`,
      `ADMIN_API_KEY="${adminApiKey}"`,
      `APP_SECRET="${appSecret}"`,
      'SESSION_TTL_SECONDS=900',
      `ALLOWED_ORIGINS="http://localhost:${port}"`,
      'TRUST_PROXY="false"',
      'ENABLE_HOLD_CLEANUP="true"',
      'HOLD_CLEANUP_INTERVAL_MS=60000',
      '',
    ].join('\n');

    await fs.writeFile(ENV_PATH, envContent, 'utf8');
    console.log('\n[OK] Wrote .env with generated 256-bit JWT_SECRET, ENCRYPTION_KEY, and APP_SECRET.');
  } finally {
    rl.close();
  }

  runCommand('npx prisma db push', 'Pushing Prisma schema to PostgreSQL');
  runCommand('npm run db:seed', 'Seeding demo user, wallet, and encrypted partner app');

  console.log('\n====================================================');
  console.log('  Setup complete! Start the server with: npm run dev');
  console.log('====================================================');
}

main().catch((err: unknown) => {
  console.error('[Setup Error]', err);
  process.exit(1);
});
