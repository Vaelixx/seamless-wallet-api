-- Add TRANSFER_OUT and TRANSFER_IN to transaction_type enum
ALTER TYPE "transaction_type" ADD VALUE IF NOT EXISTS 'TRANSFER_OUT';
ALTER TYPE "transaction_type" ADD VALUE IF NOT EXISTS 'TRANSFER_IN';

-- Per-wallet spending limits
ALTER TABLE "wallets"
  ADD COLUMN IF NOT EXISTS "max_transaction_amount" BIGINT,
  ADD COLUMN IF NOT EXISTS "daily_spend_limit" BIGINT;

-- Zero-downtime secret rotation & wallet:transfer default scope
ALTER TABLE "apps"
  ADD COLUMN IF NOT EXISTS "previous_secret_key" TEXT,
  ADD COLUMN IF NOT EXISTS "previous_secret_expires_at" TIMESTAMPTZ(6);

ALTER TABLE "apps"
  ALTER COLUMN "scopes" SET DEFAULT ARRAY['wallet:read', 'wallet:debit', 'wallet:credit', 'wallet:rollback', 'wallet:hold', 'wallet:batch', 'wallet:transfer']::TEXT[];

-- Webhook outbox payload and retry scheduling
ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "payload" JSONB,
  ADD COLUMN IF NOT EXISTS "next_retry_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "webhook_deliveries_delivered_next_retry_at_idx"
  ON "webhook_deliveries" ("delivered", "next_retry_at");
