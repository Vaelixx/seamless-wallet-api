# Seamless Wallet API — Complete User & Developer Manual

This guide covers setup without Docker, multi-currency wallets, sandbox vs. production isolation, wallet freeze controls, CSV/JSON ledger exports, Postman testing, custom frontend integration, and troubleshooting.

---

## 1. Installation, Setup & Schema Migration

### Fresh Setup (< 2 Minutes, No Docker)
1. **Install dependencies:**
   ```bash
   git clone https://github.com/Vaelixx/seamless-wallet-api.git
   cd seamless-wallet-api
   npm install
   ```
2. **Run the interactive setup wizard:**
   ```bash
   npm run setup
   ```
   Prompts for `DATABASE_URL` (local PostgreSQL or free [Neon](https://neon.tech) / [Supabase](https://supabase.com)) and `PORT`, generates 256-bit `JWT_SECRET`, `ENCRYPTION_KEY`, and `APP_SECRET`, pushes the Prisma schema, and seeds demo `EUR` (`10000` minor units) and `USD` (`5000` minor units) wallets.
3. **Start the server:**
   ```bash
   npm run dev
   ```
   - Interactive Swagger UI: `http://localhost:3000/docs`

### Migrating an Existing Database (Multi-Currency + Sandbox Upgrade)
If upgrading from an earlier single-wallet schema:
```bash
# 1. Generate and apply the Prisma SQL migration (drops single-column wallets.user_id unique index,
#    widens currency to VARCHAR(16), adds wallets_user_id_currency_key, and adds is_sandbox)
npx prisma migrate dev --name multi_currency_and_sandbox

# 2. Regenerate Prisma Client types
npx prisma generate

# 3. Verify zero ledger discrepancies
npm run reconcile
```

---

## 2. Multi-Currency, Sandbox Mode, Freeze Controls & Exports

### Register a New Partner App (`npm run create-app`)
Registers a Sandbox or Production partner app, optionally restricts caller IPs (`allowedIps`), encrypts its `secret_key` with **AES-256-GCM**, and records an immutable `APP_CREATED` entry in `audit_logs`:
```bash
npm run create-app -- "Checkout Storefront" --production --ips=203.0.113.10,198.51.100.5 --scopes=wallet:read,wallet:debit,wallet:hold
```
For analytics/BI dashboards, issue read-only keys with `--scopes=wallet:read` (any mutation attempt is rejected with `403 INSUFFICIENT_SCOPE`).

### Atomic Batch Payouts & Point-in-Time Balance Audits
- **Batch Transfers (`POST /api/v1/wallet/batch`):** Process 1–100 `DEBIT`/`CREDIT` items across multiple wallets in one transaction (`ORDER BY id ASC FOR UPDATE` prevents deadlocks).
- **Historical Balance (`GET /api/v1/wallet/balance-at?timestamp=2026-12-04T12:00:00Z`):** Recomputes exact available and held balances as of any ISO timestamp from immutable `transactions`.
- **Consistent Cursor Pagination:** `/api/v1/wallet/transactions`, `/api/v1/wallet/webhooks`, and `/api/v1/admin/audit-logs` all accept `?limit=20&cursor=<uuid>` and return `{ success: true, data: [...], nextCursor, hasMore }`.
- **Self-Hosting without Docker:** See [`docs/SELF_HOSTING.md`](./SELF_HOSTING.md) for PM2 (`ecosystem.config.cjs`), `systemd` (`deploy/wallet-api.service`), Caddy HTTPS (`deploy/Caddyfile`), and `npm run upgrade`.

### Auto-Expiring Holds (`ttlSeconds` & `npm run expire-holds`)
Every `HOLD` transaction defaults to a **24-hour expiration** (`ttlSeconds: 86400`, configurable from `1` to `2592000` seconds in `POST /api/v1/wallet/hold`).
- Attempting to `capture` an expired hold returns `409 Conflict` (`HOLD_EXPIRED`).
- Run `npm run expire-holds` via cron OR set `ENABLE_HOLD_CLEANUP="true"` in `.env` so the server automatically sweeps overdue holds under `SELECT ... FOR UPDATE` locks and appends `RELEASE` entries returning funds to `balance`.

### Immutable Admin Audit Log (`audit_logs`)
Every administrative CLI mutation atomically appends an immutable row to `audit_logs` (`action`, `actor`, `target_type`, `target_id`, `details`, `created_at`):
- `APP_CREATED` (`npm run create-app`)
- `SECRET_ROTATED` (`npm run rotate-secret`)
- `WALLET_STATUS_CHANGED` (`npm run freeze-wallet`)
- `RECONCILIATION_RUN` (`npm run reconcile`)
### Multi-Currency Wallets (`EUR`, `USD`, `CREDITS`)
Each user can hold multiple isolated wallets keyed by `@@unique([userId, currency])`:
- Pass `currency` when creating a session (`POST /api/v1/sessions` with `{ user_id, app_id, currency: "EUR" }`).
- Passing a mismatched `currency` on `/balance` or any mutation returns `400 Bad Request` (`CURRENCY_MISMATCH`).

### Sandbox vs. Production Isolation (`isSandbox`)
Both `App` and `Wallet` carry an `isSandbox` boolean:
- Sandbox apps (`isSandbox: true`) can **only** transact with sandbox wallets.
- Production apps (`isSandbox: false`) can **only** transact with production wallets.
- Cross-environment calls are blocked at both session creation and request verification with `403 Forbidden` (`ENVIRONMENT_MISMATCH`).

### Wallet Freeze / Lock Status (`ACTIVE` / `FROZEN`)
Toggle or set any wallet's lock status via CLI:
```bash
# Toggle ACTIVE <-> FROZEN interactively or by WALLET_ID:
npm run freeze-wallet -- 00000000-0000-4000-8000-000000000002 FROZEN
npm run freeze-wallet -- 00000000-0000-4000-8000-000000000002 ACTIVE
```
- When `FROZEN`, outgoing **`debit`** and **`hold`** requests are rejected with **`423 Locked` (`WALLET_FROZEN`)**.
- Read endpoints (`/balance`, `/summary`, `/transactions`, `/transactions/export`) and inbound/settlement operations (`credit`, `release`, `capture`, `rollback`) continue to work normally.

### Custom Transaction Metadata (Max `2KB`)
Attach structured context (`metadata`) to any mutation:
```json
{
  "transaction_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "amount": 1500,
  "currency": "EUR",
  "metadata": { "orderId": "ord_123", "description": "Pro Plan" }
}
```
Zod validates that `metadata` is a JSON object `<= 2048` UTF-8 bytes serialized (`400 VALIDATION_ERROR` if exceeded) and returns it in `/api/v1/wallet/transactions`.

### Ledger Export (`CSV` & `JSON`)
Download full or type-filtered wallet statements via `GET /api/v1/wallet/transactions/export`:
- **CSV (`?format=csv`):** Returns `Content-Disposition: attachment; filename="ledger.csv"` with RFC 4180 + formula-safe escaping and headers `id,type,amount,currency,status,createdAt,metadata`.
- **JSON (`?format=json`):** Returns `Content-Disposition: attachment; filename="ledger.json"` with `{ success: true, data: { wallet_id, currency, exported_at, items } }`.

---

## 3. Testing with Postman (`docs/postman_collection.json`)

1. Open Postman -> **Import** -> select [`docs/postman_collection.json`](./postman_collection.json).
2. Open the collection's **Variables** tab and paste `APP_SECRET` from your `.env` into `app_secret`.
3. Click **Send** on **`1. Create Session`** — a test script automatically stores the returned JWT in `{{session_token}}`.
4. Click **Send** on any other request (`Get Balance`, `Debit`, `Hold`, `Export Ledger CSV`, etc.) — the collection-level **Pre-request Script** automatically generates `{{tx_id}}`, `X-Timestamp`, and `X-Signature` (`CryptoJS.HmacSHA256`) on every click!

---

## 4. Building Your Own Custom Web UI (Headless BFF Architecture)

**Never expose `APP_SECRET` in browser JavaScript.** Route frontend calls through your server / Next.js Route Handler using [`sdk/WalletClient.ts`](../sdk/WalletClient.ts):

```ts
import { NextResponse } from 'next/server';
import { WalletApiError, WalletClient } from '@/lib/WalletClient';

const walletClient = new WalletClient({
  baseUrl: process.env.WALLET_API_URL!,
  appId: process.env.WALLET_APP_ID!,
  secretKey: process.env.WALLET_APP_SECRET!, // Server-only!
});

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const currency = searchParams.get('currency') ?? 'EUR';
  const cursor = searchParams.get('cursor') ?? undefined;

  try {
    const { token } = await walletClient.createSession('00000000-0000-4000-8000-000000000001', currency);
    const [summary, history] = await Promise.all([
      walletClient.getSummary(token),
      walletClient.listTransactions(token, { limit: 20, cursor }),
    ]);

    return NextResponse.json({ success: true, data: { summary, history } });
  } catch (err) {
    if (err instanceof WalletApiError) {
      return NextResponse.json(
        { success: false, error: { code: err.code, message: err.message, requestId: err.requestId } },
        { status: err.statusCode },
      );
    }
    throw err;
  }
}
```

---

## 5. Troubleshooting Guide

| HTTP | Error Code | Common Cause & Fix |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Float `amount`, `amount <= 0`, `metadata > 2KB`, missing `currency` on `/sessions`, or invalid UUID. |
| `400` | `CURRENCY_MISMATCH` | Request `currency` (e.g. `USD`) differs from the session wallet's currency (e.g. `EUR`). Issue a session for the target currency. |
| `401` | `INVALID_SIGNATURE` | Wrong `APP_SECRET`, modified body whitespace after signing, or secret was rotated (`npm run rotate-secret`). |
| `401` | `STALE_TIMESTAMP` | `X-Timestamp` differs from server clock by `> 300s`. Sync system clocks via NTP. |
| `402` | `INSUFFICIENT_FUNDS` | Spendable `balance` (excluding `held_balance`) is lower than requested `debit` or `hold` `amount`. |
| `403` | `INSUFFICIENT_SCOPE` | App lacks required permission scope (`wallet:read`, `wallet:debit`, `wallet:credit`, `wallet:rollback`, `wallet:hold`, `wallet:batch`). |
| `403` | `IP_NOT_ALLOWED` | Partner server IP is not in `App.allowedIps` (configure `TRUST_PROXY=1` when running behind 1 reverse-proxy hop). |
| `403` | `ENVIRONMENT_MISMATCH` | Sandbox app tried to access a Production wallet (or vice versa). Match `isSandbox` across app and wallet. |
| `403` | `LIMIT_EXCEEDED` | Request exceeded `App.maxTransactionAmount` or net UTC-day `App.dailySpendLimit`. |
| `409` | `IDEMPOTENCY_CONFLICT` | Same `transaction_id` reused with a different SHA-256 `requestHash` (`amount`, `type`, `currency`, or target ID). |
| `409` | `HOLD_EXPIRED` | Attempted to `capture` a `HOLD` past its `expiresAt` (`ttlSeconds`) deadline. |
| `409` | `HOLD_ALREADY_FINALIZED` | Tried to `release` an already-`capture`d hold (or vice versa). |
| `423` | `WALLET_FROZEN` | Wallet status is `FROZEN` (blocks `debit` and `hold`). Unfreeze with `npm run freeze-wallet -- <wallet_id> ACTIVE`. |
