import os from 'node:os';
import type { AuditAction, Prisma } from '@prisma/client';
import { prisma } from '../db';

export interface CreateAuditLogInput {
  action: AuditAction;
  actor?: string;
  targetType: string;
  targetId: string;
  details: Record<string, unknown>;
}

export interface AuditLogResponse {
  id: string;
  action: AuditAction;
  actor: string;
  target_type: string;
  target_id: string;
  details: Prisma.JsonValue;
  created_at: string;
}

export interface CursorPage<T> {
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export function resolveAdminActor(): string {
  const envActor = process.env.ADMIN_ACTOR?.trim();
  if (envActor) {
    return envActor;
  }
  try {
    return `cli:${os.userInfo().username}`;
  } catch {
    return 'cli:admin';
  }
}

export async function recordAuditLog(
  input: CreateAuditLogInput,
  tx: Prisma.TransactionClient = prisma,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      action: input.action,
      actor: input.actor ?? resolveAdminActor(),
      targetType: input.targetType,
      targetId: input.targetId,
      details: input.details as Prisma.InputJsonValue,
    },
  });
}

export async function listAuditLogs(params: {
  limit: number;
  cursor?: string | undefined;
}): Promise<CursorPage<AuditLogResponse>> {
  const { limit, cursor } = params;
  const rows = await prisma.auditLog.findMany({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];

  return {
    data: slice.map((r) => ({
      id: r.id,
      action: r.action,
      actor: r.actor,
      target_type: r.targetType,
      target_id: r.targetId,
      details: r.details,
      created_at: r.createdAt.toISOString(),
    })),
    nextCursor: hasMore && last ? last.id : null,
    hasMore,
  };
}
