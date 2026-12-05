import 'dotenv/config';
import { z } from 'zod';

const HEX_32_BYTES_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_32_BYTES_REGEX = /^[A-Za-z0-9+/]{43}=$/;

const encryptionKeySchema = z
  .string({ required_error: 'ENCRYPTION_KEY is required' })
  .min(1, 'ENCRYPTION_KEY is required')
  .transform((val, ctx) => {
    if (HEX_32_BYTES_REGEX.test(val)) {
      return Buffer.from(val, 'hex');
    }
    if (BASE64_32_BYTES_REGEX.test(val)) {
      const decoded = Buffer.from(val, 'base64');
      if (decoded.length === 32) {
        return decoded;
      }
    }
    if (Buffer.byteLength(val, 'utf8') === 32) {
      return Buffer.from(val, 'utf8');
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'ENCRYPTION_KEY must be a 64-char hex string, 44-char base64 key, or exact 32-byte UTF-8 key',
    });
    return z.NEVER;
  });

const trustProxySchema = z
  .string()
  .default('false')
  .transform((raw): boolean | number => {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false' || normalized === '') return false;
    const hops = Number(normalized);
    return Number.isInteger(hops) && hops >= 0 ? hops : false;
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string({ required_error: 'DATABASE_URL is required' })
    .refine(
      (url) => url.startsWith('postgresql://') || url.startsWith('postgres://'),
      'DATABASE_URL must start with postgresql:// or postgres://',
    ),
  JWT_SECRET: z
    .string({ required_error: 'JWT_SECRET is required' })
    .min(32, 'JWT_SECRET must be at least 32 characters'),
  ENCRYPTION_KEY: encryptionKeySchema,
  ADMIN_API_KEY: z.string().min(16, 'ADMIN_API_KEY must be at least 16 characters').optional(),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  ALLOWED_ORIGINS: z
    .string()
    .default('')
    .transform((raw) =>
      raw
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  TRUST_PROXY: trustProxySchema,
  ENABLE_HOLD_CLEANUP: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true' || v.trim() === '1'),
  HOLD_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(0).default(300),
  REQUIRE_HMAC_TIMESTAMP: z
    .string()
    .default('true')
    .transform((v) => v.trim().toLowerCase() !== 'false' && v.trim() !== '0'),
  ALLOW_PRIVATE_WEBHOOKS: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true' || v.trim() === '1'),
  SECRET_ROTATION_GRACE_HOURS: z.coerce.number().int().min(0).max(720).default(24),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .optional(),
});

export type EnvConfig = z.infer<typeof envSchema>;

function loadEnv(): EnvConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');
    console.error(`[Startup Error] Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  return parsed.data;
}

export const config = loadEnv();
