export const openApiDocument: Record<string, unknown> = {
  openapi: '3.0.3',
  info: {
    title: 'Seamless Wallet API (Multi-Currency Unified Balance Layer)',
    version: '1.1.0',
    description:
      'Headless multi-currency FinTech wallet ledger API with PostgreSQL SELECT ... FOR UPDATE locking, strict idempotency, two-phase holds, wallet freeze locks (423), sandbox isolation, CSV/JSON ledger export, signed webhooks, and AES-256-GCM encryption.',
  },
  servers: [{ url: '/', description: 'Current instance' }],
  components: {
    securitySchemes: {
      BearerSession: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
      AppIdHeader: {
        type: 'apiKey',
        in: 'header',
        name: 'X-App-Id',
      },
      HmacSignatureHeader: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Signature',
        description: 'Hex HMAC-SHA256 over `${X-Timestamp}.${rawBody}` using app secret_key',
      },
      TimestampHeader: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Timestamp',
        description: 'Unix epoch seconds (accepted within ±300s replay window)',
      },
      AdminKeyHeader: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Admin-Key',
        description: 'Admin API key matching ADMIN_API_KEY for /metrics and /api/v1/admin/*',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        required: ['success', 'error'],
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            required: ['code', 'message', 'requestId'],
            properties: {
              code: { type: 'string', example: 'WALLET_FROZEN' },
              message: { type: 'string', example: 'Wallet is frozen; outgoing debits and holds are locked' },
              requestId: { type: 'string', format: 'uuid' },
            },
          },
        },
      },
      AmountRequest: {
        type: 'object',
        required: ['transaction_id', 'amount'],
        properties: {
          transaction_id: { type: 'string', format: 'uuid' },
          amount: {
            oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', example: '2500' }],
            description: 'Positive integer in minor units (never float)',
          },
          currency: {
            type: 'string',
            example: 'EUR',
            description: 'Optional currency guard; returns 400 CURRENCY_MISMATCH if different from session wallet',
          },
          ttlSeconds: {
            type: 'integer',
            minimum: 1,
            maximum: 2592000,
            example: 86400,
            description: 'Hold expiration TTL in seconds (used on POST /api/v1/wallet/hold; default 86400 = 24h)',
          },
          metadata: {
            type: 'object',
            additionalProperties: true,
            description: 'Custom JSON object (max 2KB serialized)',
          },
        },
      },
      HoldResolutionRequest: {
        type: 'object',
        required: ['transaction_id', 'hold_transaction_id'],
        properties: {
          transaction_id: { type: 'string', format: 'uuid' },
          hold_transaction_id: { type: 'string', format: 'uuid' },
          currency: { type: 'string', example: 'EUR' },
          metadata: { type: 'object', additionalProperties: true, description: 'Max 2KB JSON object' },
        },
      },
      RollbackRequest: {
        type: 'object',
        required: ['transaction_id', 'original_transaction_id'],
        properties: {
          transaction_id: { type: 'string', format: 'uuid' },
          original_transaction_id: { type: 'string', format: 'uuid' },
          currency: { type: 'string', example: 'EUR' },
          metadata: { type: 'object', additionalProperties: true, description: 'Max 2KB JSON object' },
        },
      },
      TransactionData: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          transaction_id: { type: 'string', format: 'uuid' },
          original_transaction_id: { type: 'string', format: 'uuid', nullable: true },
          wallet_id: { type: 'string', format: 'uuid' },
          type: {
            type: 'string',
            enum: ['DEBIT', 'CREDIT', 'ROLLBACK', 'HOLD', 'CAPTURE', 'RELEASE', 'TRANSFER_OUT', 'TRANSFER_IN'],
          },
          status: { type: 'string', enum: ['COMPLETED', 'NO_OP'] },
          amount: { type: 'string', example: '2500' },
          balance_before: { type: 'string', example: '10000' },
          balance_after: { type: 'string', example: '7500' },
          balance: { type: 'string', example: '7500' },
          held_balance_before: { type: 'string', example: '0' },
          held_balance_after: { type: 'string', example: '2500' },
          held_balance: { type: 'string', example: '2500' },
          currency: { type: 'string', example: 'EUR' },
          metadata: { type: 'object', nullable: true, additionalProperties: true },
          expires_at: { type: 'string', format: 'date-time', nullable: true },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      TransactionEnvelope: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          data: { $ref: '#/components/schemas/TransactionData' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Operations'],
        summary: 'Liveness and database connectivity check',
        responses: { '200': { description: 'Healthy' }, '503': { description: 'Database unreachable' } },
      },
    },
    '/metrics': {
      get: {
        tags: ['Operations'],
        summary: 'Prometheus operational metrics (HTTP status counts, latency, active DB connections, tx totals)',
        security: [{ AdminKeyHeader: [] }],
        responses: { '200': { description: 'Prometheus text/plain exposition format' }, '401': { description: 'Invalid X-Admin-Key' } },
      },
    },
    '/api/v1/admin/audit-logs': {
      get: {
        tags: ['Operations'],
        summary: 'Cursor-paginated immutable admin audit logs (`{ success, data, nextCursor, hasMore }`)',
        security: [{ AdminKeyHeader: [] }],
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'cursor', in: 'query', schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Cursor-paginated audit logs' } },
      },
    },
    '/api/v1/sessions': {
      post: {
        tags: ['Sessions'],
        summary: 'Create a short-lived user session JWT for a specific (user_id, currency) wallet',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['user_id', 'app_id', 'currency'],
                properties: {
                  user_id: { type: 'string', format: 'uuid' },
                  app_id: { type: 'string', format: 'uuid' },
                  currency: { type: 'string', example: 'EUR' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Session created (`{ success: true, data }`)' },
          '403': { description: 'Sandbox/Production mismatch (`ENVIRONMENT_MISMATCH`) or inactive user/app' },
          '404': { description: 'User, currency wallet, or app not found' },
        },
      },
    },
    '/api/v1/wallet/balance': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Get real-time available and held wallet balance (works on ACTIVE and FROZEN wallets)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        parameters: [{ name: 'currency', in: 'query', schema: { type: 'string', example: 'EUR' } }],
        responses: {
          '200': { description: 'Current wallet balances in minor units' },
          '400': { description: 'Currency mismatch (`CURRENCY_MISMATCH`)' },
        },
      },
    },
    '/api/v1/wallet/balance-at': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Reconstruct exact point-in-time historical wallet balance at any ISO timestamp',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        parameters: [
          { name: 'timestamp', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } },
          { name: 'currency', in: 'query', schema: { type: 'string', example: 'EUR' } },
        ],
        responses: { '200': { description: 'Point-in-time reconstructed available and held balance' } },
      },
    },
    '/api/v1/wallet/summary': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Get wallet balances, currency, status, sandbox flag, and 24h/total transaction counts',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        responses: {
          '200': { description: 'Dashboard summary payload' },
        },
      },
    },
    '/api/v1/wallet/transactions': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Cursor-paginated wallet ledger history (`{ success, data, nextCursor, hasMore }`)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'cursor', in: 'query', schema: { type: 'string', format: 'uuid' } },
          {
            name: 'type',
            in: 'query',
            schema: { type: 'string', enum: ['DEBIT', 'CREDIT', 'ROLLBACK', 'HOLD', 'CAPTURE', 'RELEASE'] },
          },
        ],
        responses: {
          '200': { description: 'Cursor-paginated transaction list' },
        },
      },
    },
    '/api/v1/wallet/webhooks': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Cursor-paginated webhook delivery logs (`{ success, data, nextCursor, hasMore }`)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'cursor', in: 'query', schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Cursor-paginated webhook deliveries' } },
      },
    },
    '/api/v1/wallet/batch': {
      post: {
        tags: ['Mutations'],
        summary: 'Atomically execute up to 100 DEBIT/CREDIT items across multiple wallets (deadlock-free sorted FOR UPDATE)',
        security: [{ AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['batch_id', 'items'],
                properties: {
                  batch_id: { type: 'string', format: 'uuid' },
                  items: { type: 'array', minItems: 1, maxItems: 100 },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Batch applied atomically or replayed idempotently' },
          '402': { description: 'Insufficient funds on at least one item (entire batch rolled back)' },
          '403': { description: '`INSUFFICIENT_SCOPE`, `LIMIT_EXCEEDED`, `ENVIRONMENT_MISMATCH`, or `IP_NOT_ALLOWED`' },
          '409': { description: 'Batch idempotency conflict (`IDEMPOTENCY_CONFLICT`)' },
        },
      },
    },
    '/api/v1/wallet/transactions/export': {
      get: {
        tags: ['Headless UI & Reads'],
        summary: 'Export wallet ledger history as RFC 4180 CSV (`ledger.csv`) or JSON (`ledger.json`)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        parameters: [
          { name: 'format', in: 'query', schema: { type: 'string', enum: ['csv', 'json'], default: 'csv' } },
          {
            name: 'type',
            in: 'query',
            schema: { type: 'string', enum: ['DEBIT', 'CREDIT', 'ROLLBACK', 'HOLD', 'CAPTURE', 'RELEASE'] },
          },
        ],
        responses: {
          '200': { description: 'Downloadable `ledger.csv` or `ledger.json` attachment' },
        },
      },
    },
    '/api/v1/wallet/debit': {
      post: {
        tags: ['Mutations'],
        summary: 'Atomically deduct minor units (returns 423 WALLET_FROZEN if frozen, 403 LIMIT_EXCEEDED if over cap)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/AmountRequest' } } },
        },
        responses: {
          '200': {
            description: 'Debit applied or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
          '400': { description: 'Validation error or `CURRENCY_MISMATCH`' },
          '402': { description: 'Insufficient available balance' },
          '403': { description: '`LIMIT_EXCEEDED`, `ENVIRONMENT_MISMATCH`, or `IP_NOT_ALLOWED`' },
          '409': { description: 'Payload mismatch on reused `transaction_id` (`IDEMPOTENCY_CONFLICT`)' },
          '423': { description: 'Wallet is frozen (`WALLET_FROZEN`)' },
        },
      },
    },
    '/api/v1/wallet/credit': {
      post: {
        tags: ['Mutations'],
        summary: 'Atomically credit minor units (permitted even while wallet is FROZEN)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/AmountRequest' } } },
        },
        responses: {
          '200': {
            description: 'Credit applied or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
        },
      },
    },
    '/api/v1/wallet/rollback': {
      post: {
        tags: ['Mutations'],
        summary: 'Idempotently reverse a DEBIT or record a safe NO_OP tombstone',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/RollbackRequest' } } },
        },
        responses: {
          '200': {
            description: 'Rollback applied, tombstoned, or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
        },
      },
    },
    '/api/v1/wallet/hold': {
      post: {
        tags: ['Two-Phase Holds'],
        summary: 'Move minor units from available balance into heldBalance (returns 423 WALLET_FROZEN if frozen)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/AmountRequest' } } },
        },
        responses: {
          '200': {
            description: 'Hold created or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
          '423': { description: 'Wallet is frozen (`WALLET_FROZEN`)' },
        },
      },
    },
    '/api/v1/wallet/capture': {
      post: {
        tags: ['Two-Phase Holds'],
        summary: 'Finalize an active HOLD by deducting its amount from heldBalance',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/HoldResolutionRequest' } } },
        },
        responses: {
          '200': {
            description: 'Hold captured or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
        },
      },
    },
    '/api/v1/wallet/release': {
      post: {
        tags: ['Two-Phase Holds'],
        summary: 'Cancel an active HOLD and return its amount back to available balance (permitted while FROZEN)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/HoldResolutionRequest' } } },
        },
        responses: {
          '200': {
            description: 'Hold released or replayed idempotently',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TransactionEnvelope' } } },
          },
        },
      },
    },
    '/api/v1/wallet/transfer': {
      post: {
        tags: ['Transfers'],
        summary: 'Atomically transfer minor units to another wallet in the same currency (requires wallet:transfer)',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        responses: { '200': { description: 'Transfer completed or replayed idempotently' } },
      },
    },
    '/api/v1/wallet/webhooks/{id}/retry': {
      post: {
        tags: ['Webhooks'],
        summary: 'Replay a persisted webhook delivery record',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        responses: { '200': { description: 'Webhook delivery retried' } },
      },
    },
    '/api/v1/sessions/revoke': {
      post: {
        tags: ['Sessions'],
        summary: 'Revoke the active bearer session immediately',
        security: [{ BearerSession: [], AppIdHeader: [], HmacSignatureHeader: [], TimestampHeader: [] }],
        responses: { '200': { description: 'Session revoked' } },
      },
    },
    '/api/v1/admin/apps': {
      post: {
        tags: ['Admin'],
        summary: 'Create a partner app via Admin API',
        security: [{ AdminKeyHeader: [] }],
        responses: { '201': { description: 'App created' } },
      },
    },
    '/api/v1/admin/apps/{appId}/rotate-secret': {
      post: {
        tags: ['Admin'],
        summary: 'Rotate app HMAC secret with zero-downtime grace window',
        security: [{ AdminKeyHeader: [] }],
        responses: { '200': { description: 'Secret rotated' } },
      },
    },
    '/api/v1/admin/wallets/{walletId}/status': {
      post: {
        tags: ['Admin'],
        summary: 'Freeze or unfreeze a wallet',
        security: [{ AdminKeyHeader: [] }],
        responses: { '200': { description: 'Wallet status updated' } },
      },
    },
    '/api/v1/admin/wallets/{walletId}/limits': {
      post: {
        tags: ['Admin'],
        summary: 'Update per-wallet transaction and daily spending limits',
        security: [{ AdminKeyHeader: [] }],
        responses: { '200': { description: 'Wallet limits updated' } },
      },
    },
    '/api/v1/admin/reconcile': {
      post: {
        tags: ['Admin'],
        summary: 'Run full ledger reconciliation audit',
        security: [{ AdminKeyHeader: [] }],
        responses: { '200': { description: 'Reconciliation summary' } },
      },
    },
    '/livez': {
      get: { tags: ['System'], summary: 'Liveness probe', responses: { '200': { description: 'Alive' } } },
    },
    '/readyz': {
      get: {
        tags: ['System'],
        summary: 'Readiness probe (503 on DB error or graceful shutdown)',
        responses: { '200': { description: 'Ready' }, '503': { description: 'Not ready' } },
      },
    },
  },
};
