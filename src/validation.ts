import { z } from 'zod';

export const MAX_PG_BIGINT = 9223372036854775807n;
export const MAX_METADATA_BYTES = 2048;
export const DEFAULT_HOLD_TTL_SECONDS = 86_400;
export const MAX_HOLD_TTL_SECONDS = 2_592_000;

export const uuidSchema = z.string().uuid();

export const currencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z0-9_]{2,16}$/,
    'Currency must be 2-16 uppercase alphanumeric characters (e.g. EUR, USD, CREDITS)',
  );

export const transactionTypeSchema = z.enum([
  'DEBIT',
  'CREDIT',
  'ROLLBACK',
  'HOLD',
  'CAPTURE',
  'RELEASE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
]);

const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const metadataSchema = z
  .record(z.string(), jsonValueSchema)
  .refine(
    (obj) => !Array.isArray(obj) && Buffer.byteLength(JSON.stringify(obj), 'utf8') <= MAX_METADATA_BYTES,
    { message: `metadata must be a JSON object of at most ${MAX_METADATA_BYTES} bytes (2KB) serialized` },
  )
  .optional();

export const minorUnitAmountSchema = z
  .union([
    z
      .number()
      .int('Amount must be an integer in minor units (never float)')
      .positive('Amount must be greater than zero')
      .safe('Numeric amount exceeds MAX_SAFE_INTEGER; pass large minor units as string'),
    z.string().regex(/^[1-9]\d*$/, 'Amount string must be a positive integer in minor units'),
  ])
  .transform((val, ctx) => {
    const parsed = BigInt(val);
    if (parsed <= 0n || parsed > MAX_PG_BIGINT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Amount out of valid 64-bit positive integer range',
      });
      return z.NEVER;
    }
    return parsed;
  });

export const createSessionSchema = z
  .object({
    user_id: uuidSchema,
    app_id: uuidSchema,
    currency: currencySchema,
  })
  .strict();

export const jwtClaimsSchema = z.object({
  sub: uuidSchema,
  wallet_id: uuidSchema,
  app_id: uuidSchema,
  currency: currencySchema,
  jti: uuidSchema,
});

export const balanceQuerySchema = z
  .object({
    currency: currencySchema.optional(),
  })
  .strict();

export const balanceAtQuerySchema = z
  .object({
    timestamp: z
      .string()
      .min(1, 'timestamp query parameter is required')
      .refine((val) => !Number.isNaN(Date.parse(val)), 'timestamp must be a valid ISO 8601 date string')
      .transform((val) => new Date(val)),
    currency: currencySchema.optional(),
  })
  .strict();

export const cursorPaginationSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: uuidSchema.optional(),
  })
  .strict();

export const listTransactionsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: uuidSchema.optional(),
    type: transactionTypeSchema.optional(),
  })
  .strict();

export const exportTransactionsQuerySchema = z
  .object({
    format: z.enum(['csv', 'json']).default('csv'),
    type: transactionTypeSchema.optional(),
  })
  .strict();

export const debitSchema = z
  .object({
    transaction_id: uuidSchema,
    amount: minorUnitAmountSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict();

export const creditSchema = z
  .object({
    transaction_id: uuidSchema,
    amount: minorUnitAmountSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict();

export const holdSchema = z
  .object({
    transaction_id: uuidSchema,
    amount: minorUnitAmountSchema,
    currency: currencySchema.optional(),
    ttlSeconds: z.number().int().min(1).max(MAX_HOLD_TTL_SECONDS).optional(),
    metadata: metadataSchema,
  })
  .strict();

export const holdResolutionSchema = z
  .object({
    transaction_id: uuidSchema,
    hold_transaction_id: uuidSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict()
  .refine((data) => data.transaction_id !== data.hold_transaction_id, {
    message: 'transaction_id must differ from hold_transaction_id',
    path: ['hold_transaction_id'],
  });

export const captureSchema = z
  .object({
    transaction_id: uuidSchema,
    hold_transaction_id: uuidSchema,
    amount: minorUnitAmountSchema.optional(),
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict()
  .refine((data) => data.transaction_id !== data.hold_transaction_id, {
    message: 'transaction_id must differ from hold_transaction_id',
    path: ['hold_transaction_id'],
  });

export const transferSchema = z
  .object({
    transaction_id: uuidSchema,
    destination_wallet_id: uuidSchema,
    amount: minorUnitAmountSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict();

export const rollbackSchema = z
  .object({
    transaction_id: uuidSchema,
    original_transaction_id: uuidSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict()
  .refine((data) => data.transaction_id !== data.original_transaction_id, {
    message: 'transaction_id must differ from original_transaction_id',
    path: ['original_transaction_id'],
  });

export const batchItemSchema = z
  .object({
    transaction_id: uuidSchema,
    wallet_id: uuidSchema,
    type: z.enum(['DEBIT', 'CREDIT']),
    amount: minorUnitAmountSchema,
    currency: currencySchema.optional(),
    metadata: metadataSchema,
  })
  .strict();

export const batchSchema = z
  .object({
    batch_id: uuidSchema,
    items: z.array(batchItemSchema).min(1).max(100),
  })
  .strict()
  .refine(
    (payload) => new Set(payload.items.map((item) => item.transaction_id)).size === payload.items.length,
    {
      message: 'Each item in a batch must have a distinct transaction_id',
      path: ['items'],
    },
  );

export const adminCreateAppSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    is_sandbox: z.boolean().default(false),
    scopes: z.array(z.string().min(1)).min(1).optional(),
    allowed_ips: z.array(z.string().min(1)).optional(),
    max_transaction_amount: minorUnitAmountSchema.nullable().optional(),
    daily_spend_limit: minorUnitAmountSchema.nullable().optional(),
    webhook_url: z.string().url().nullable().optional(),
  })
  .strict();

export const adminRotateSecretSchema = z
  .object({
    grace_hours: z.number().int().min(0).max(720).optional(),
  })
  .strict();

export const adminWalletStatusSchema = z
  .object({
    status: z.enum(['ACTIVE', 'FROZEN']),
    reason: z.string().trim().max(256).optional(),
  })
  .strict();

export const adminWalletLimitsSchema = z
  .object({
    max_transaction_amount: minorUnitAmountSchema.nullable().optional(),
    daily_spend_limit: minorUnitAmountSchema.nullable().optional(),
  })
  .strict();
