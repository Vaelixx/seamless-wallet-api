import crypto from 'node:crypto';
import net from 'node:net';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import { prisma } from '../src/db';
import { normalizeIp } from '../src/middleware/verifyHmac';
import { recordAuditLog } from '../src/services/audit.service';
import { encrypt } from '../src/utils/crypto';

const DEFAULT_SCOPES = [
  'wallet:read',
  'wallet:debit',
  'wallet:credit',
  'wallet:rollback',
  'wallet:hold',
  'wallet:batch',
];

function parseScopes(raw: string): string[] {
  const valid = new Set([...DEFAULT_SCOPES, '*']);
  const parsed = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parsed.length === 0) {
    return DEFAULT_SCOPES;
  }
  for (const s of parsed) {
    if (!valid.has(s)) {
      throw new Error(`Invalid scope "${s}". Valid scopes: ${DEFAULT_SCOPES.join(', ')}, *`);
    }
  }
  return Array.from(new Set(parsed));
}

function parseAllowedIps(raw: string): string[] {
  const items = raw
    .split(',')
    .map((ip) => normalizeIp(ip))
    .filter(Boolean);

  for (const ip of items) {
    if (net.isIP(ip) === 0) {
      throw new Error(`Invalid IPv4/IPv6 address in allowedIps: "${ip}"`);
    }
  }
  return Array.from(new Set(items));
}

async function resolveAppInputs(): Promise<{
  name: string;
  isSandbox: boolean;
  allowedIps: string[];
  scopes: string[];
}> {
  const rawArgs = process.argv.slice(2);
  const sandboxFlag = rawArgs.includes('--sandbox');
  const prodFlag = rawArgs.includes('--production');
  const ipsFlag = rawArgs.find((arg) => arg.startsWith('--ips='));
  const scopesFlag = rawArgs.find((arg) => arg.startsWith('--scopes='));
  const nameArgs = rawArgs.filter(
    (arg) =>
      arg !== '--sandbox' &&
      arg !== '--production' &&
      !arg.startsWith('--ips=') &&
      !arg.startsWith('--scopes='),
  );
  const cliName = nameArgs.join(' ').trim();

  if (cliName && (sandboxFlag || prodFlag)) {
    const allowedIps = ipsFlag ? parseAllowedIps(ipsFlag.slice(6)) : [];
    const scopes = scopesFlag ? parseScopes(scopesFlag.slice(9)) : DEFAULT_SCOPES;
    return { name: cliName, isSandbox: sandboxFlag, allowedIps, scopes };
  }

  const rl = readline.createInterface({ input, output });
  try {
    let name = cliName;
    while (!name) {
      name = (await rl.question('Third-party application name: ')).trim();
      if (!name) {
        console.log('Application name cannot be empty.');
      }
    }

    let isSandbox = false;
    while (true) {
      const envChoice = (
        await rl.question('Environment — (1) Production or (2) Sandbox? [1]: ')
      )
        .trim()
        .toLowerCase();

      if (!envChoice || envChoice === '1' || envChoice === 'p' || envChoice === 'production') {
        isSandbox = false;
        break;
      }
      if (envChoice === '2' || envChoice === 's' || envChoice === 'sandbox') {
        isSandbox = true;
        break;
      }
      console.log('Please enter 1 (Production) or 2 (Sandbox).');
    }

    let allowedIps: string[] = [];
    while (true) {
      const rawIps = (
        await rl.question('Allowed client IPs (comma-separated, leave blank to allow all): ')
      ).trim();
      if (!rawIps) {
        break;
      }
      try {
        allowedIps = parseAllowedIps(rawIps);
        break;
      } catch (err) {
        console.log(err instanceof Error ? err.message : 'Invalid IP list.');
      }
    }

    const rawScopes = (
      await rl.question(`Scopes (comma-separated, blank for all [${DEFAULT_SCOPES.join(',')}]): `)
    ).trim();
    const scopes = rawScopes ? parseScopes(rawScopes) : DEFAULT_SCOPES;

    return { name, isSandbox, allowedIps, scopes };
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const { name, isSandbox, allowedIps, scopes } = await resolveAppInputs();
  const appId = crypto.randomUUID();
  const plainSecret = crypto.randomBytes(32).toString('hex');
  const encryptedSecret = encrypt(plainSecret);

  const created = await prisma.$transaction(async (tx) => {
    const app = await tx.app.create({
      data: {
        id: appId,
        name,
        secretKey: encryptedSecret,
        isActive: true,
        isSandbox,
        scopes,
        allowedIps,
      },
    });

    await recordAuditLog(
      {
        action: 'APP_CREATED',
        targetType: 'App',
        targetId: app.id,
        details: {
          name: app.name,
          isSandbox: app.isSandbox,
          scopes: app.scopes,
          allowedIps: app.allowedIps,
        },
      },
      tx,
    );

    return app;
  });

  console.log('\n====================================================');
  console.log(`  Registered Partner App: ${created.name}`);
  console.log('====================================================');
  console.log(`APP_ID="${created.id}"`);
  console.log(`APP_SECRET="${plainSecret}"`);
  console.log(`ENVIRONMENT="${created.isSandbox ? 'SANDBOX' : 'PRODUCTION'}"`);
  console.log(`SCOPES="${created.scopes.join(',')}"`);
  console.log(
    `ALLOWED_IPS="${created.allowedIps.length > 0 ? created.allowedIps.join(',') : '*'}"`,
  );
  console.log('\nSave APP_SECRET now — it is encrypted with AES-256-GCM in PostgreSQL and will not be shown again.');
}

main()
  .catch((err: unknown) => {
    console.error('[CreateApp Error]', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
