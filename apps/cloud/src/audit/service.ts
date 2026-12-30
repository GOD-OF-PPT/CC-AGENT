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

/**
 * Best-effort audit writer for workflows whose business commit has already succeeded.
 * A failed audit insert is recorded separately and never rolls back or fails the caller.
 */
export async function recordAuditBestEffort(
  db: AppDb,
  input: AuditEntryInput,
  opts?: { failureAction?: string; onError?: (err: unknown) => void },
): Promise<string | null> {
  try {
    return await recordAudit(db, input);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const failureAction = opts?.failureAction ?? 'audit.write_failed';
    try {
      await db.insert(auditLogs).values({
        id: `aud_${crypto.randomUUID().replace(/-/g, '')}`,
        actor: input.actor,
        action: failureAction,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        detailJson: {
          failedAction: input.action,
          error: errorMessage.slice(0, 500),
          targetId: input.targetId ?? null,
          occurredAt: new Date().toISOString(),
        },
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
      });
    } catch {
      // The audit store itself may be unavailable; the structured warning below still records the failure.
    }
    console.error('[cc-cloud] audit write failed after commit', {
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      error: errorMessage,
    });
    opts?.onError?.(err);
    return null;
  }
}
