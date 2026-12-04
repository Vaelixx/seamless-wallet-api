import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(__dirname, '..');

function runStep(command: string, label: string, allowFailure = false): boolean {
  console.log(`\n> ${label} (${command})...`);
  const result = spawnSync(command, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: true,
  });

  if (result.status !== 0) {
    if (allowFailure) {
      console.warn(`[WARN] Optional step skipped or returned non-zero: ${command}`);
      return false;
    }
    console.error(`[ERROR] Upgrade halted at step: ${command}`);
    process.exit(result.status ?? 1);
  }
  return true;
}

async function verifyHealthEndpoint(port: number): Promise<void> {
  const url = `http://127.0.0.1:${port}/health`;
  console.log(`\n> Verifying live health check (${url})...`);

  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) {
        const body = (await res.json()) as { success?: boolean; data?: { status?: string } };
        if (body.success && body.data?.status === 'ok') {
          console.log('[OK] /health returned 200 OK (database reachable).');
          return;
        }
      }
    } catch {
      if (attempt === 5) {
        console.warn(
          `[INFO] No running server answered at ${url} (start or reload your PM2/systemd service to serve the new build).`,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

async function main(): Promise<void> {
  console.log('====================================================');
  console.log('  Seamless Wallet API — Zero-Docker Upgrade Runner');
  console.log('====================================================');

  runStep('git pull --ff-only', 'Pulling latest git commits', true);
  runStep('npm install', 'Installing Node.js dependencies');
  runStep('npx prisma generate', 'Regenerating Prisma Client');
  runStep('npx prisma migrate deploy', 'Applying pending PostgreSQL migrations');
  runStep('npm run build', 'Compiling strict TypeScript to dist/');

  const port = Number(process.env.PORT ?? 3000);
  await verifyHealthEndpoint(port);

  console.log('\n====================================================');
  console.log('  Upgrade complete!');
  console.log('  Reload PM2:     npx pm2 reload ecosystem.config.cjs');
  console.log('  Reload systemd: sudo systemctl restart wallet-api');
  console.log('====================================================');
}

main().catch((err: unknown) => {
  console.error('[Upgrade Error]', err);
  process.exit(1);
});
