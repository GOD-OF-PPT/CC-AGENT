import crypto from 'node:crypto';
import {
  APPROVAL_DECISION_KINDS,
  createWSFrame,
  type ApprovalDecisionCommand,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { approvals, tasks } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { PushService } from '../push/service.js';

const decideSchema = z.object({
  decision: z.enum(APPROVAL_DECISION_KINDS),
  note: z.string().max(16000).optional(),
});

export class ApprovalService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly push: PushService;

  constructor(db: AppDb, hub: HostHub, push: PushService) {
    this.db = db;
    this.hub = hub;
    this.push = push;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
  }

  private async handleHostEvent(hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (env.eventType !== 'approval_request' || !env.taskId || !env.sessionId) return;
    const p = (env.payload ?? {}) as Record<string, unknown>;
    const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const rpcRequestId = String(p.rpcRequestId ?? approvalId);
    const harness = String(p.harness ?? 'codex');
    const category = String(p.category ?? 'tool_permission');
    const title = String(p.title ?? '请求执行高危操作');
    const commandText = typeof p.commandText === 'string' ? p.commandText : null;
    const filePath = typeof p.filePath === 'string' ? p.filePath : null;

    await this.db.insert(approvals).values({
      id: approvalId,
      taskId: env.taskId,
      sessionId: env.sessionId,
      hostId,
      harness,
      rpcRequestId,
      category,
      title,
      commandText,
      filePath,
      rawInputJson: p.rawInput ?? {},
      status: 'pending',
    });

    await this.db
      .update(tasks)
      .set({ status: 'waiting_approval', updatedAt: new Date() })
      .where(eq(tasks.id, env.taskId));

    this.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId,
        taskId: env.taskId,
        sessionId: env.sessionId,
        status: 'pending',
        category,
        title,
        commandText,
        filePath,
        rawInput: p.rawInput ?? {},
        harness,
      }),
    );

    await this.push.notifyOwner({
      title: category === 'user_question' ? `待回答：${title}` : `待审批：${title}`,
      body:
        commandText ||
        filePath ||
        (category === 'user_question'
          ? `${harness} 需要你确认交互式问题`
          : `${harness} 请求执行高危操作`),
      url: `/?task=${encodeURIComponent(env.taskId)}&approval=${encodeURIComponent(approvalId)}`,
      tag: `approval-${approvalId}`,
      urgent: true,
    });
  }

  async decide(
    approvalId: string,
    decision: 'allow_once' | 'deny' | 'deny_with_note',
    note: string | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
  ) {
    const [row] = await this.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .limit(1);
    if (!row) throw new Error('Approval not found');
    if (row.status !== 'pending') {
      throw new Error(`Approval already resolved as ${row.status}`);
    }

    const nextStatus = decision === 'allow_once' ? 'allowed' : 'denied';
    const now = new Date();
    await this.db
      .update(approvals)
      .set({
        status: nextStatus,
        decisionNote: note ?? null,
        resolvedAt: now,
      })
      .where(eq(approvals.id, approvalId));

    await this.db
      .update(tasks)
      .set({ status: 'running', updatedAt: now })
      .where(eq(tasks.id, row.taskId));

    // Forward resolution to suspended Host adapter channel
    await this.hub
      .requestHost(
        row.hostId,
        createWSFrame<ApprovalDecisionCommand>('session.approve', {
          approvalId: row.id,
          sessionId: row.sessionId,
          rpcRequestId: row.rpcRequestId,
          decision,
          note,
        }),
        10_000,
      )
      .catch(() => {});

    await recordAudit(this.db, {
      actor,
      action: 'approval.decided',
      targetType: 'approval',
      targetId: approvalId,
      detail: {
        taskId: row.taskId,
        sessionId: row.sessionId,
        decision,
        note: note ?? null,
        commandText: row.commandText,
      },
      ip,
      userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId,
        taskId: row.taskId,
        status: nextStatus,
        decision,
        note: note ?? null,
      }),
    );

    return { ok: true, id: approvalId, status: nextStatus, decision };
  }
}

export function createApprovalRoutes(db: AppDb, approvalService: ApprovalService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const status = c.req.query('status')?.trim();
    const rows = status
      ? await db.select().from(approvals).where(eq(approvals.status, status)).orderBy(desc(approvals.requestedAt))
      : await db.select().from(approvals).orderBy(desc(approvals.requestedAt));

    return c.json({
      items: rows.map((r) => ({
        id: r.id,
        taskId: r.taskId,
        sessionId: r.sessionId,
        hostId: r.hostId,
        harness: r.harness,
        category: r.category,
        title: r.title,
        commandText: r.commandText,
        filePath: r.filePath,
        rawInputJson: r.rawInputJson,
        status: r.status,
        decisionNote: r.decisionNote,
        requestedAt: r.requestedAt instanceof Date ? r.requestedAt.toISOString() : String(r.requestedAt),
        resolvedAt: r.resolvedAt instanceof Date ? r.resolvedAt.toISOString() : r.resolvedAt,
      })),
    });
  });

  router.post('/:id/decide', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = decideSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid approval decision' }, 400);
    }

    try {
      const res = await approvalService.decide(
        id,
        parsed.data.decision,
        parsed.data.note,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
