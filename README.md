<div align="center">

# Seamless Wallet API

**Enterprise-Grade, Headless Multi-Currency Unified Balance Layer**
Real-time shared wallets, immutable double-verified ledgers, two-phase holds, deadlock-free batch payouts, and defense-in-depth cryptography — built with **Node.js, TypeScript (Strict), Express, PostgreSQL, Prisma, Pino, and Zod**.

[![CI](https://img.shields.io/github/actions/workflow/status/Vaelixx/seamless-wallet-api/ci.yml?branch=main&label=CI&logo=github)](https://github.com/Vaelixx/seamless-wallet-api/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8%20Strict-3178C6?logo=typescript&logoColor=white)](./tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](./package.json)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-14%2B-4169E1?logo=postgresql&logoColor=white)](./prisma/schema.prisma)
[![Encryption](https://img.shields.io/badge/Secrets-AES--256--GCM-0A7EA4)](#security--cryptography)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Vaelixx/seamless-wallet-api)

[**Quickstart**](#quickstart-under-2-minutes--no-docker) · [**Architecture**](#architecture) · [**TypeScript SDK**](#typescript-sdk-walletclient) · [**API Reference**](#api-reference) · [**Security**](#security--cryptography) · [**Self-Hosting**](./docs/SELF_HOSTING.md) · [**User Manual**](./docs/USER_GUIDE.md)

</div>

---

## Why Seamless Wallet API?

Multi-app platforms (marketplaces, FinTech super-apps, SaaS credit systems, gaming ecosystems, loyalty networks) need **one unified wallet balance per user** accessible across multiple partner services in real time — without forcing users to transfer funds between silos.

Naive wallet implementations fail under real production traffic. **Seamless Wallet API** eliminates every classic failure mode out of the box:

| Production Failure Mode | Naive Implementation | Seamless Wallet API |
| :--- | :--- | :--- |
| **Precision & Rounding Drift** | `FLOAT` / `DOUBLE` or JS `number` math | **64-bit `BigInt` minor units** (`€10.00 = "1000"`), lossless string JSON serialization |
| **Concurrent Double-Spending** | `read balance -> check -> update` race | Interactive `prisma.$transaction` + PostgreSQL **`SELECT ... FOR UPDATE`** row locks |
| **Multi-Wallet Batch Deadlocks** | Locking wallets in request array order | Deterministic ascending UUID locking (**`ORDER BY id ASC FOR UPDATE`**) |
| **Network Retries & Tampering** | Duplicate charges on client retry | Canonical SHA-256 **`requestHash`** (`200 OK` exact replay, **`409 Conflict`** on altered params) |
| **Timeout / Out-of-Order Rollbacks** | Crash on missing debit or late charge | Safe **`NO_OP` rollback tombstones** that automatically block delayed debit/hold packets |
| **Leaked DB Backups** | Plaintext API keys & raw JWTs in tables | **`AES-256-GCM`** encrypted `secret_key`s at rest + **`SHA-256`** hashed session tokens |

---

## Architecture

```mermaid
flowchart LR
    subgraph Clients["Partner Services & Custom UIs"]
        BFF["Next.js / Express BFF\n(WalletClient SDK)"]
        SVC["Partner Backend\n(Batch / Webhooks)"]
    end

    subgraph Perimeter["Zero-Trust Security Perimeter"]
        HMAC["HMAC-SHA256 + X-Timestamp (±300s)\ncrypto.timingSafeEqual + IP Allowlist"]
        RBAC["Granular Scopes (RBAC)\n+ Sandbox/Prod Isolation"]
        SESS["HS256 JWT + SHA-256 Token Hash"]
    end

    subgraph Core["Transactional Ledger Engine"]
        LOCK["prisma.$transaction\nSELECT ... FOR UPDATE (Sorted UUIDs)"]
        IDEM["SHA-256 requestHash Idempotency\n+ App Spend Limits + 423 Freeze Check"]
    end

    subgraph Storage["PostgreSQL (Source of Truth)"]
        W[("wallets\nbalance + held_balance")]
        T[("transactions\nImmutable Append-Only Ledger")]
        A[("audit_logs &\nwebhook_deliveries")]
    end

    BFF --> HMAC
    SVC --> HMAC
    HMAC --> RBAC --> SESS --> LOCK --> IDEM
    IDEM --> W
    IDEM --> T
    IDEM -. "Post-Commit Signed Webhook\n(3x Exponential Backoff)" .-> SVC
    IDEM --> A
```

---

## Enterprise Feature Highlights

- **Multi-Currency Wallets (`@@unique([userId, currency])`):** Native support for fiat (`EUR`, `USD`, `GBP`) and virtual units (`CREDITS`, `POINTS`) with strict `400 CURRENCY_MISMATCH` guards.
- **Two-Phase Holds with Auto-Expiry (`HOLD` -> `CAPTURE` | `RELEASE`):** Escrow funds in `heldBalance` with configurable `ttlSeconds` (default 24h). Background worker (`ENABLE_HOLD_CLEANUP=true`) and `npm run expire-holds` automatically release expired holds under `FOR UPDATE` locks.
- **Deadlock-Free Batch Payouts (`POST /api/v1/wallet/batch`):** Execute up to 100 debits/credits across distinct wallets in a single atomic, idempotent call.
- **Point-in-Time Historical Balance (`GET /api/v1/wallet/balance-at`):** Reconstruct exact spendable and held balances at any ISO-8601 timestamp directly from `transactions` for audits and dispute resolution.
- **Granular RBAC Scopes & IP Allowlisting:** Issue read-only analytics keys (`wallet:read`), payout-only keys (`wallet:batch,wallet:credit`), or full keys (`403 INSUFFICIENT_SCOPE`), optionally locked to partner server IPs (`allowedIps` -> `403 IP_NOT_ALLOWED`).
- **Risk Controls & Wallet Freeze (`423 Locked`):** Per-app `maxTransactionAmount` and net UTC-day `dailySpendLimit` (`403 LIMIT_EXCEEDED`), plus instant `npm run freeze-wallet` locking outgoing `debit`/`hold` calls while keeping reads, `credit`, and `release` active.
- **Headless UI Ready:** Standardized `{ success, data, error }` envelopes, consistent `{ data, nextCursor, hasMore }` cursor pagination, `2KB`-validated custom `metadata`, and formula-safe RFC 4180 CSV/JSON exports (`/transactions/export`).
- **Observability & Auditability:** `X-Request-Id`, `X-API-Version`, and `X-Response-Time` headers, secret-redacted `pino` JSON logs, `/health`, `X-Admin-Key`-protected Prometheus `/metrics`, and immutable `audit_logs`.

---

## Quickstart (Under 2 Minutes — No Docker)

Requires **Node.js v20+** and any PostgreSQL URL (free serverless [Neon](https://neon.tech) / [Supabase](https://supabase.com) or local Postgres).

```bash
git clone https://github.com/Vaelixx/seamless-wallet-api.git
cd seamless-wallet-api
npm install
npm run setup
npm run dev
```

What `npm run setup` does automatically:
1. Prompts for `DATABASE_URL` and `PORT` (warns before overwriting `.env`).
2. Generates 256-bit CSPRNG keys for `JWT_SECRET`, `ENCRYPTION_KEY`, `ADMIN_API_KEY`, and `APP_SECRET`.
3. Pushes the Prisma schema to PostgreSQL and seeds reconcilable demo `EUR` (`10000` cents) and `USD` (`5000` cents) wallets plus an AES-256-GCM encrypted partner app.

Once running, open:
- **Interactive Swagger UI:** `http://localhost:3000/docs` (raw OpenAPI 3.0 spec: `/docs.json`)
- **Health Check:** `http://localhost:3000/health`
- **Postman Collection:** Import [`docs/postman_collection.json`](./docs/postman_collection.json) (includes automatic `CryptoJS` HMAC Pre-request signing!)

---

## TypeScript SDK (`WalletClient`)

Zero-dependency client ([`sdk/WalletClient.ts`](./sdk/WalletClient.ts)) built on native Node 20 `fetch` and `node:crypto`. Automatically manages `X-App-Id`, `X-Timestamp`, and `X-Signature` signing:

```ts
import { WalletApiError, WalletClient } from './sdk/WalletClient';

const wallet = new WalletClient({
  baseUrl: 'http://localhost:3000',
  appId: process.env.APP_ID!,
  secretKey: process.env.APP_SECRET!, // Keep server-side only (never in browser bundles)
});

// 1. Open a currency-scoped user session
const { token } = await wallet.createSession('00000000-0000-4000-8000-000000000001', 'EUR');

// 2. Dashboard summary & cursor-paginated history ({ data, nextCursor, hasMore })
const summary = await wallet.getSummary(token);
const page1 = await wallet.listTransactions(token, { limit: 20 });

// 3. Atomic Debit / Credit / Rollback with validated JSON metadata (max 2KB)
const debitTx = await wallet.debit(token, {
  amount: 2500n, // €25.00 in minor units
  currency: 'EUR',
  metadata: { orderId: 'ord_123', plan: 'Pro Annual' },
});
await wallet.credit(token, { amount: 5000n, currency: 'EUR' });
await wallet.rollback(token, { originalTransactionId: debitTx.transaction_id });

// 4. Two-Phase Hold -> Capture (or Release) with custom TTL
const holdTx = await wallet.hold(token, { amount: 3000n, currency: 'EUR', ttlSeconds: 3600 });
await wallet.capture(token, { holdTransactionId: holdTx.transaction_id });

// 5. Deadlock-free Atomic Batch Payouts (up to 100 wallets per call)
await wallet.batch({
  items: [
    { walletId: '00000000-0000-4000-8000-000000000002', type: 'CREDIT', amount: 1500n, currency: 'EUR' },
    { walletId: '00000000-0000-4000-8000-000000000005', type: 'CREDIT', amount: 2000n, currency: 'USD' },
  ],
});

// 6. Point-in-Time Historical Balance Reconstruction
const yesterday = await wallet.getBalanceAt(token, '2026-12-03T00:00:00.000Z', 'EUR');

// 7. Constant-time verification of incoming X-Webhook-Signature headers
const isValid = WalletClient.verifyWebhookSignature(rawBody, signatureHeader, process.env.APP_SECRET!);
```

---

## API Reference

Every endpoint returns `{ "success": true, "data": ... }` (or `{ "success": false, "error": { "code", "message", "requestId" } }`) along with `X-Request-Id`, `X-API-Version: 1.0`, and `X-Response-Time` headers.

| Method | Endpoint | Auth / Scope | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Liveness & PostgreSQL connectivity check |
| `GET` | `/metrics` | `X-Admin-Key` | Prometheus metrics (HTTP status counts, latency, DB pool, tx totals) |
| `GET` | `/api/v1/admin/audit-logs` | `X-Admin-Key` | Cursor-paginated immutable admin audit trail |
| `POST` | `/api/v1/sessions` | JSON (`user_id`, `app_id`, `currency`) | Issues short-lived HS256 JWT & stores `SHA-256(token)` |
| `GET` | `/api/v1/wallet/balance` | HMAC + `Bearer` (`wallet:read`) | Real-time `balance`, `held_balance`, `currency`, and `status` |
| `GET` | `/api/v1/wallet/balance-at` | HMAC + `Bearer` (`wallet:read`) | Exact historical balance reconstructed at `?timestamp=ISO_DATE` |
| `GET` | `/api/v1/wallet/summary` | HMAC + `Bearer` (`wallet:read`) | Balances, status, sandbox flag, and 24h/total tx counts |
| `GET` | `/api/v1/wallet/transactions` | HMAC + `Bearer` (`wallet:read`) | Cursor-paginated ledger (`{ data, nextCursor, hasMore }`) |
| `GET` | `/api/v1/wallet/transactions/export` | HMAC + `Bearer` (`wallet:read`) | Downloads `ledger.csv` (RFC 4180) or `ledger.json` |
| `GET` | `/api/v1/wallet/webhooks` | HMAC + `Bearer` (`wallet:read`) | Cursor-paginated outbound webhook delivery logs |
| `POST` | `/api/v1/wallet/debit` | HMAC + `Bearer` (`wallet:debit`) | Deducts minor units (`402` funds, `403` limit, `423` frozen) |
| `POST` | `/api/v1/wallet/credit` | HMAC + `Bearer` (`wallet:credit`) | Credits minor units (permitted even while wallet is `FROZEN`) |
| `POST` | `/api/v1/wallet/rollback` | HMAC + `Bearer` (`wallet:rollback`) | Idempotently reverses a `DEBIT` or writes a `NO_OP` tombstone |
| `POST` | `/api/v1/wallet/hold` | HMAC + `Bearer` (`wallet:hold`) | Escrows minor units into `held_balance` (`ttlSeconds`, `423` frozen) |
| `POST` | `/api/v1/wallet/capture` | HMAC + `Bearer` (`wallet:hold`) | Finalizes an active, non-expired `HOLD` (`409 HOLD_EXPIRED` if past TTL) |
| `POST` | `/api/v1/wallet/release` | HMAC + `Bearer` (`wallet:hold`) | Cancels an active `HOLD` and restores `balance` |
| `POST` | `/api/v1/wallet/batch` | HMAC (`wallet:batch`) | Atomically processes 1–100 `DEBIT`/`CREDIT` items across wallets |

---

## CLI & Operations Toolkit

| Command | Purpose |
| :--- | :--- |
| `npm run setup` | Interactive `.env` wizard + Prisma schema push + multi-currency demo seed |
| `npm run create-app` | Registers a Sandbox/Production app with scopes, IP allowlist, & encrypted secret |
| `npm run rotate-secret` | Rotates an app's `secret_key` (AES-256-GCM encrypted) and logs `SECRET_ROTATED` |
| `npm run freeze-wallet` | Toggles or sets a wallet between `ACTIVE` and `FROZEN` (`423 Locked`) |
| `npm run expire-holds` | Sweeps overdue `HOLD` transactions and releases funds back to `balance` |
| `npm run reconcile` | Verifies every wallet's `balance` & `held_balance` against `transactions` (exits `1` on drift) |
| `npm run simulate` | Fires concurrent multi-worker debits, holds, rollbacks & verifies zero ledger drift |
| `npm run upgrade` | Zero-Docker updater: `git pull` -> `npm install` -> `prisma migrate deploy` -> `build` -> `/health` |
| `npm test` | Runs the end-to-end FinTech concurrency, idempotency, RBAC, and cryptography test suite |

---

## Security & Cryptography

1. **AES-256-GCM Encryption at Rest ([`src/utils/crypto.ts`](./src/utils/crypto.ts)):** Partner `secret_key`s are encrypted with a random 96-bit IV and enforced 128-bit authentication tag (`iv:authTag:ciphertext`) under the 32-byte `ENCRYPTION_KEY` validated at startup ([`src/config/env.ts`](./src/config/env.ts)). Plaintext keys exist only transiently in local stack variables during HMAC verification.
2. **SHA-256 Hashed Session Tokens:** Raw JWTs are never stored in PostgreSQL. `sessions.token_hash` stores `SHA-256(token)` verified via `crypto.timingSafeEqual`, bound to `X-App-Id`, `currency`, and `isSandbox`.
3. **Constant-Time HMAC-SHA256 & Replay Window:** `/api/v1/wallet/*` captures raw wire bytes before JSON parsing, enforces a **±300s `X-Timestamp` window**, runs a dummy HMAC when an app is missing/inactive to prevent `app_id` timing enumeration, and checks digests via `crypto.timingSafeEqual`.
4. **HTTP & Database Defense-in-Depth:** Protected by `helmet`, allowlist `cors` (`ALLOWED_ORIGINS`), `16kb` payload limits (`413`), SQL `CHECK (balance >= 0 AND held_balance >= 0)` constraints, `onDelete: Restrict` foreign keys, and stack-free production error responses.

---

## Deployment (Cloud & Docker-Free VPS)

- **1-Click Render Cloud:** Click **Deploy to Render** at the top of this README — [`render.yaml`](./render.yaml) provisions managed PostgreSQL + Node.js with auto-generated 256-bit secrets and automatic `prisma migrate deploy`.
- **Linux VPS without Docker (Hetzner / DigitalOcean / Ubuntu):** Ready-to-use PM2 cluster config ([`ecosystem.config.cjs`](./ecosystem.config.cjs)), hardened `systemd` unit ([`deploy/wallet-api.service`](./deploy/wallet-api.service)), and 5-line automatic HTTPS Caddy proxy ([`deploy/Caddyfile`](./deploy/Caddyfile)). Follow [**`docs/SELF_HOSTING.md`**](./docs/SELF_HOSTING.md).

---

## Project Structure

```text
seamless-wallet-api/
├── .github/workflows/ci.yml        # Automated Prisma + strict tsc + test + simulator CI
├── deploy/                         # systemd service & automatic HTTPS Caddyfile
├── docs/                           # USER_GUIDE.md, SELF_HOSTING.md & Postman Collection
├── prisma/
│   ├── migrations/                 # Baseline SQL migration with non-negative CHECK constraints
│   ├── schema.prisma               # User, Wallet, App, Session, Transaction, WebhookDelivery, AuditLog
│   └── seed.ts                     # Reconcilable EUR + USD genesis ledger seed
├── scripts/                        # setup, create-app, rotate-secret, freeze-wallet, expire-holds, reconcile, simulate, upgrade
├── sdk/WalletClient.ts             # Zero-dependency TypeScript client SDK
├── src/
│   ├── config/env.ts               # Fail-fast Zod environment validation
│   ├── docs/openapi.ts             # OpenAPI 3.0.3 specification served at /docs
│   ├── middleware/                 # verifyHmac, verifySession, requireScope, requireAdminKey, requestId
│   ├── routes/                     # session.routes.ts & wallet.routes.ts
│   ├── services/                   # wallet.service.ts, webhook.ts, audit.service.ts
│   ├── utils/crypto.ts             # AES-256-GCM & constant-time SHA-256 helpers
│   ├── app.ts                      # Express pipeline (Helmet, CORS, Compression, Routes, Error Handler)
│   ├── metrics.ts                  # Prometheus /metrics exporter
│   └── server.ts                   # Graceful SIGINT/SIGTERM drain & hold-expiry worker
├── tests/wallet.test.ts            # End-to-end concurrency, RBAC, batch, crypto & reconciliation suite
├── ecosystem.config.cjs            # PM2 cluster configuration
└── render.yaml                     # One-click Render Cloud Blueprint
```

---

## Documentation & Community

- [**User & Custom Frontend (BFF) Manual**](./docs/USER_GUIDE.md)
- [**Linux VPS Self-Hosting Guide (No Docker)**](./docs/SELF_HOSTING.md)
- [**Auto-Signed Postman Collection v2.1**](./docs/postman_collection.json)
- [**Security Policy**](./SECURITY.md) · [**Contributing Guide**](./CONTRIBUTING.md) · [**MIT License**](./LICENSE)
