import crypto from 'node:crypto';
import type { AppDb } from '../db/index.js';
import { auditLogs } from '../db/schema.js';

export interface AuditEntryInput {
  actor: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  detail?: Record<string, unknown>;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Append-only audit log writer (FR-SEC-06).
 * Audit entries are immutable and never updated or deleted by application code.
 */
export async function recordAudit(db: AppDb, input: AuditEntryInput): Promise<string> {
  const id = `aud_${crypto.randomUUID().replace(/-/g, '')}`;
  await db.insert(auditLogs).values({
    id,
    actor: input.actor,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    detailJson: input.detail ?? {},
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
  });
  return id;
}
