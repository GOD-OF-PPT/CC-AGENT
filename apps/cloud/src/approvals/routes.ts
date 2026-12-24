import crypto from 'node:crypto';
import {
  APPROVAL_DECISION_KINDS,
  createWSFrame,
  type ApprovalDecisionCommand,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { approvals, tasks } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { LearningAndEvolutionService } from '../learning/service.js';
import type { PushService } from '../push/service.js';

const decideSchema = z.object({
  decision: z.enum(APPROVAL_DECISION_KINDS),
  note: z.string().max(16000).optional(),
});

interface SecretQuestionMatchers {
  hasSecret: boolean;
  secretIds: Set<string>;
  secretIndices: Set<number>;
  secretQuestions: Set<string>;
  secretHeaders: Set<string>;
}

function collectSecretQuestionMatchers(rawInputJson: unknown): SecretQuestionMatchers {
  const result: SecretQuestionMatchers = {
    hasSecret: false,
    secretIds: new Set<string>(),
    secretIndices: new Set<number>(),
    secretQuestions: new Set<string>(),
    secretHeaders: new Set<string>(),
  };
  if (!rawInputJson || typeof rawInputJson !== 'object' || Array.isArray(rawInputJson)) {
    return result;
  }
  const obj = rawInputJson as Record<string, unknown>;
  const inputObj =
    obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)
      ? (obj.input as Record<string, unknown>)
      : null;
  const toolCallObj =
    obj.toolCall && typeof obj.toolCall === 'object' && !Array.isArray(obj.toolCall)
      ? (obj.toolCall as Record<string, unknown>)
      : null;
  const toolCallRaw =
    toolCallObj?.rawInput && typeof toolCallObj.rawInput === 'object' && !Array.isArray(toolCallObj.rawInput)
      ? (toolCallObj.rawInput as Record<string, unknown>)
      : null;
  const paramsObj =
    obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
      ? (obj.params as Record<string, unknown>)
      : null;

  const list =
    (Array.isArray(obj.questions) && obj.questions) ||
    (Array.isArray(inputObj?.questions) && inputObj.questions) ||
    (Array.isArray(toolCallRaw?.questions) && toolCallRaw.questions) ||
    (Array.isArray(paramsObj?.questions) && paramsObj.questions) ||
    null;
  if (!list) return result;

  list.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const q = entry as Record<string, unknown>;
    const isSecret = q.isSecret === true || q.is_secret === true;
    if (!isSecret) return;
    result.hasSecret = true;
    result.secretIndices.add(idx);
    if (typeof q.id === 'string' && q.id.trim()) result.secretIds.add(q.id.trim());
    const text = String(q.question ?? q.prompt ?? q.title ?? q.text ?? '').trim();
    if (text) result.secretQuestions.add(text);
    if (typeof q.header === 'string' && q.header.trim()) result.secretHeaders.add(q.header.trim());
  });
  return result;
}

/**
 * Redacts answers to `isSecret: true` questions before persisting `decisionNote`
 * in DB, recording audit logs, or broadcasting `approval.updated` receipts to clients.
 * The original unredacted note is sent strictly over Host RPC (`session.approve`).
 */
export function redactSecretQuestionNote(
  note: string | undefined,
  rawInputJson: unknown,
): string | null {
  if (!note) return note ?? null;
  const matchers = collectSecretQuestionMatchers(rawInputJson);
  if (!matchers.hasSecret) return note;

  const trimmed = note.trim();
  if (!trimmed) return note;
  if (!trimmed.startsWith('{')) {
    return '••••••';
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return '••••••';
    }
    const clone: Record<string, unknown> = { ...parsed };

    if (clone.answersById && typeof clone.answersById === 'object' && !Array.isArray(clone.answersById)) {
      const nextById: Record<string, unknown> = { ...(clone.answersById as Record<string, unknown>) };
      for (const id of Object.keys(nextById)) {
        if (matchers.secretIds.has(id)) {
          nextById[id] = ['••••••'];
        }
      }
      clone.answersById = nextById;
    }

    const summaryLines: string[] = [];
    if (Array.isArray(clone.answersByIndex)) {
      clone.answersByIndex = clone.answersByIndex.map((entry, idx) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const item = { ...(entry as Record<string, unknown>) };
        const itemIndex = typeof item.index === 'number' ? item.index : idx;
        const itemId = typeof item.id === 'string' ? item.id.trim() : '';
        const itemQ = typeof item.question === 'string' ? item.question.trim() : '';
        const itemHeader = typeof item.header === 'string' ? item.header.trim() : '';
        const isSecret =
          matchers.secretIndices.has(itemIndex) ||
          (itemId && matchers.secretIds.has(itemId)) ||
          (itemQ && matchers.secretQuestions.has(itemQ)) ||
          (itemHeader && matchers.secretHeaders.has(itemHeader));
        if (isSecret) {
          item.answers = ['••••••'];
          item.isSecret = true;
        }
        const ansList = Array.isArray(item.answers)
          ? item.answers.map((x) => String(x ?? '').trim()).filter(Boolean)
          : [];
        const label = itemHeader || itemQ || `问题 ${itemIndex + 1}`;
        if (ansList.length > 0) {
          summaryLines.push(`- ${label}: ${ansList.join('、')}`);
        }
        return item;
      });
    }

    if (clone.answers && typeof clone.answers === 'object' && !Array.isArray(clone.answers)) {
      const nextAnswers: Record<string, unknown> = { ...(clone.answers as Record<string, unknown>) };
      for (const k of Object.keys(nextAnswers)) {
        if (
          matchers.secretQuestions.has(k) ||
          matchers.secretIds.has(k) ||
          matchers.secretHeaders.has(k)
        ) {
          nextAnswers[k] = '••••••';
        }
      }
      clone.answers = nextAnswers;
    }

    if (summaryLines.length > 0) {
      clone.summary = summaryLines.join('\n');
    } else if (typeof clone.summary === 'string') {
      clone.summary = '已提交敏感回答（已脱敏）';
    }
    return JSON.stringify(clone);
  } catch {
    return '••••••';
  }
}

export type CustomApprovalDecisionHandler = (info: {
  approval: typeof approvals.$inferSelect;
  decision: 'allow_once' | 'deny' | 'deny_with_note';
  note?: string;
  actor: string;
  ip?: string;
  userAgent?: string;
}) => Promise<boolean | void>;

export class ApprovalService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly push: PushService;
  private readonly customHandlers: CustomApprovalDecisionHandler[] = [];
  private learningService: LearningAndEvolutionService | null = null;

  constructor(db: AppDb, hub: HostHub, push: PushService) {
    this.db = db;
    this.hub = hub;
    this.push = push;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
  }

  setLearningService(service: LearningAndEvolutionService): void {
    this.learningService = service;
  }

  onCustomApprovalDecided(handler: CustomApprovalDecisionHandler): void {
    this.customHandlers.push(handler);
  }

  private async handleHostEvent(hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (env.eventType === 'status' && env.sessionId) {
      const sp = (env.payload ?? {}) as Record<string, unknown>;
      if (sp.kind === 'approval_resolved_remotely') {
        const targetRpcId = typeof sp.rpcRequestId === 'string' ? sp.rpcRequestId.trim() : '';
        const pendingRows = await this.db
          .select()
          .from(approvals)
          .where(and(eq(approvals.sessionId, env.sessionId), eq(approvals.status, 'pending')));
        const matched = targetRpcId
          ? pendingRows.filter((r) => r.rpcRequestId === targetRpcId)
          : pendingRows;
        if (matched.length === 0) return;

        const now = new Date();
        const remoteNote = '已在远端/桌面端处理';
        const touchedTaskIds = new Set<string>();
        for (const row of matched) {
          const claimed = await this.db
            .update(approvals)
            .set({
              status: 'denied',
              decisionNote: remoteNote,
              resolvedAt: now,
            })
            .where(and(eq(approvals.id, row.id), eq(approvals.status, 'pending')))
            .returning({ id: approvals.id });
          if (claimed.length === 0) continue;
          touchedTaskIds.add(row.taskId);
          this.hub.broadcastToClients(
            createWSFrame('approval.updated', {
              approvalId: row.id,
              taskId: row.taskId,
              status: 'denied',
              decision: 'deny',
              note: remoteNote,
            }),
          );
        }

        for (const tid of touchedTaskIds) {
          const remaining = await this.db
            .select({ id: approvals.id })
            .from(approvals)
            .where(and(eq(approvals.taskId, tid), eq(approvals.status, 'pending')))
            .limit(1);
          if (remaining.length === 0) {
            await this.db
              .update(tasks)
              .set({ status: 'running', updatedAt: now })
              .where(and(eq(tasks.id, tid), eq(tasks.status, 'waiting_approval')));
            this.hub.broadcastToClients(
              createWSFrame('task.updated', {
                taskId: tid,
                status: 'running',
              }),
            );
          }
        }
      }
      return;
    }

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
    const [existing] = await this.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .limit(1);
    if (!existing) throw new Error('Approval not found');
    if (existing.status !== 'pending') {
      throw new Error(`Approval already resolved as ${existing.status}`);
    }

    const nextStatus = decision === 'allow_once' ? 'allowed' : 'denied';
    const now = new Date();
    const storedNote =
      existing.category === 'user_question'
        ? redactSecretQuestionNote(note, existing.rawInputJson)
        : (note ?? null);

    const claimed = await this.db
      .update(approvals)
      .set({
        status: nextStatus,
        decisionNote: storedNote,
        resolvedAt: now,
      })
      .where(and(eq(approvals.id, approvalId), eq(approvals.status, 'pending')))
      .returning({ id: approvals.id });

    if (claimed.length === 0) {
      const [latest] = await this.db
        .select({ status: approvals.status })
        .from(approvals)
        .where(eq(approvals.id, approvalId))
        .limit(1);
      throw new Error(
        latest ? `Approval already resolved as ${latest.status}` : 'Approval not found',
      );
    }

    const row = existing;

    let handledByCustom = false;
    for (const handler of this.customHandlers) {
      const consumed = await handler({
        approval: row,
        decision,
        note,
        actor,
        ip,
        userAgent,
      });
      if (consumed === true) {
        handledByCustom = true;
      }
    }

    if (!handledByCustom) {
      const remaining = await this.db
        .select({ id: approvals.id })
        .from(approvals)
        .where(and(eq(approvals.taskId, row.taskId), eq(approvals.status, 'pending')))
        .limit(1);
      if (remaining.length === 0) {
        const transitioned = await this.db
          .update(tasks)
          .set({ status: 'running', updatedAt: now })
          .where(and(eq(tasks.id, row.taskId), eq(tasks.status, 'waiting_approval')))
          .returning({ id: tasks.id });
        if (transitioned.length > 0) {
          this.hub.broadcastToClients(
            createWSFrame('task.updated', {
              taskId: row.taskId,
              status: 'running',
            }),
          );
        }
      }

      // Forward resolution (with unredacted note for secret questions) to suspended Host adapter channel
      if (!row.rpcRequestId.startsWith('mcp_')) {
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
      }
    }

    await recordAudit(this.db, {
      actor,
      action: 'approval.decided',
      targetType: 'approval',
      targetId: approvalId,
      detail: {
        taskId: row.taskId,
        sessionId: row.sessionId,
        decision,
        note: storedNote,
        commandText: row.commandText,
      },
      ip,
      userAgent,
    });

    if (decision !== 'allow_once' && storedNote?.trim()) {
      void this.learningService
        ?.ingestLiveOperationSignal({
          hostId: row.hostId,
          taskId: row.taskId,
          sessionId: row.sessionId,
          harness: row.harness,
          text: `拒绝授权（${row.title}）：${storedNote}`,
          signalTypeOverride: 'review_rejection',
        })
        .catch(() => {});
    }

    this.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId,
        taskId: row.taskId,
        status: nextStatus,
        decision,
        note: storedNote,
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
