# Changelog

All notable changes to **Seamless Wallet API** are documented in this file.

## [1.1.0] - 2026-12-05

### Security
- **HMAC-protected Session Creation**: `POST /api/v1/sessions` now requires `verifyHmac` and verifies `X-App-Id === body.app_id` (`403 APP_ID_MISMATCH`).
- **Session Revocation**: Added `POST /api/v1/sessions/revoke` to immediately revoke an active session (`revokedAt`).
- **Mandatory Replay Protection**: `X-Timestamp` is now required by default on all HMAC-signed endpoints (`REQUIRE_HMAC_TIMESTAMP=true`, returns `401 MISSING_TIMESTAMP` if omitted).
- **Rate Limiting**: Added zero-dependency per-app/IP rate limiter (`src/middleware/rateLimit.ts`) with `X-RateLimit-*` and `Retry-After` headers (`RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS`).
- **Webhook SSRF Protection & Timestamped Signatures**: Blocked private/loopback webhook targets in production (`ALLOW_PRIVATE_WEBHOOKS=false`) and added `x-webhook-timestamp` signing support.
- **Zero-Downtime Secret Rotation**: Added `previousSecretKey` + `previousSecretExpiresAt` on `App` (`SECRET_ROTATION_GRACE_HOURS=24`) so old and new HMAC secrets work seamlessly during rotation windows.

### Features
- **Atomic Wallet-to-Wallet Transfers**: Added `POST /api/v1/wallet/transfer` (`wallet:transfer` scope) with deterministic UUID-ordered `SELECT ... FOR UPDATE` row locking and `TRANSFER_OUT` / `TRANSFER_IN` ledger entries.
- **Partial Hold Capture**: `POST /api/v1/wallet/capture` now accepts an optional `amount` (`<= hold.amount`) and automatically creates a balancing `RELEASE` entry for the remaining held amount.
- **Per-Wallet Spending Limits**: Added `max_transaction_amount` and `daily_spend_limit` columns on `wallets`, enforced alongside app-level limits on debits, holds, and transfers (`403 WALLET_LIMIT_EXCEEDED`).
- **Webhook Outbox & Replay**: Persisted webhook payloads and `next_retry_at` in `webhook_deliveries`, added `POST /api/v1/wallet/webhooks/:id/retry`, and expanded webhook events with `wallet.held`, `wallet.captured`, `wallet.released`, and `wallet.transferred`.
- **Admin HTTP API**: Added `/api/v1/admin/apps`, `/api/v1/admin/apps/:appId/rotate-secret`, `/api/v1/admin/wallets/:walletId/status`, `/api/v1/admin/wallets/:walletId/limits`, and `/api/v1/admin/reconcile` behind `X-Admin-Key`.
- **Kubernetes / Cloud Probes**: Added `/livez` (liveness) and `/readyz` (readiness, returns `503` on DB failure or graceful shutdown).

### SDK, Docs & Database
- Added Prisma migration `20261205000000_v1_1_improvements`.
- Updated `sdk/WalletClient.ts` (`createSession` HMAC-signed, `revokeSession`, `transfer`, partial `capture`, `retryWebhook`, timestamped `verifyWebhookSignature`).
- Updated OpenAPI spec (`src/docs/openapi.ts`), `.env.example`, `scripts/rotate-secret.ts`, `scripts/reconcile.ts`, and `tests/wallet.test.ts`.

## [1.0.0] - 2026-12-04
- Initial enterprise multi-currency seamless wallet API release.
