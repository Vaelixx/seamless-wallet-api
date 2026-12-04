import type { TransactionType } from '@prisma/client';
import { prisma } from './db';

const ALL_TX_TYPES: readonly TransactionType[] = [
  'DEBIT',
  'CREDIT',
  'ROLLBACK',
  'HOLD',
  'CAPTURE',
  'RELEASE',
];

const httpRequestsByMethodStatus = new Map<string, number>();
let totalHttpRequests = 0;
let totalHttpDurationMs = 0;

export function recordHttpRequestMetric(method: string, statusCode: number, durationMs: number): void {
  const key = `${method.toUpperCase()}:${statusCode}`;
  httpRequestsByMethodStatus.set(key, (httpRequestsByMethodStatus.get(key) ?? 0) + 1);
  totalHttpRequests += 1;
  totalHttpDurationMs += durationMs;
}

export async function renderPrometheusMetrics(): Promise<string> {
  let activeDbConnections = 0;
  try {
    const connRows = await prisma.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COUNT(*)::bigint AS count FROM pg_stat_activity WHERE datname = current_database()
    `;
    const rawCount = connRows[0]?.count ?? 0;
    activeDbConnections = Number(rawCount);
  } catch {
    activeDbConnections = 0;
  }

  const txCounts = new Map<TransactionType, number>();
  for (const t of ALL_TX_TYPES) {
    txCounts.set(t, 0);
  }

  try {
    const grouped = await prisma.transaction.groupBy({
      by: ['type'],
      _count: { _all: true },
    });
    for (const g of grouped) {
      txCounts.set(g.type, g._count._all);
    }
  } catch {
    // Keep 0 fallback if DB is unreachable
  }

  const avgLatencyMs = totalHttpRequests > 0 ? totalHttpDurationMs / totalHttpRequests : 0;

  const lines: string[] = [
    '# HELP wallet_http_requests_total Total HTTP requests processed by method and status code.',
    '# TYPE wallet_http_requests_total counter',
  ];

  for (const [key, count] of httpRequestsByMethodStatus.entries()) {
    const [method, status] = key.split(':') as [string, string];
    lines.push(`wallet_http_requests_total{method="${method}",status="${status}"} ${count}`);
  }

  lines.push(
    '# HELP wallet_http_request_duration_ms_avg Average HTTP request latency in milliseconds.',
    '# TYPE wallet_http_request_duration_ms_avg gauge',
    `wallet_http_request_duration_ms_avg ${avgLatencyMs.toFixed(3)}`,
    '# HELP wallet_http_request_duration_ms_sum Cumulative HTTP request duration in milliseconds.',
    '# TYPE wallet_http_request_duration_ms_sum counter',
    `wallet_http_request_duration_ms_sum ${totalHttpDurationMs.toFixed(3)}`,
    '# HELP wallet_http_request_duration_ms_count Total measured HTTP requests.',
    '# TYPE wallet_http_request_duration_ms_count counter',
    `wallet_http_request_duration_ms_count ${totalHttpRequests}`,
    '# HELP wallet_db_active_connections Active PostgreSQL connections to current database.',
    '# TYPE wallet_db_active_connections gauge',
    `wallet_db_active_connections ${activeDbConnections}`,
    '# HELP wallet_transactions_total Total ledger transactions recorded by type.',
    '# TYPE wallet_transactions_total counter',
  );

  for (const [type, count] of txCounts.entries()) {
    lines.push(`wallet_transactions_total{type="${type}"} ${count}`);
  }

  lines.push('');
  return lines.join('\n');
}
