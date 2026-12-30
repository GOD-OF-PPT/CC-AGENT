import crypto from 'node:crypto';
import {
  APPROVAL_DECISION_KINDS,
  createWSFrame,
  type ApprovalDecisionCommand,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, desc, eq, inArray, isNotNull, isNull, ne, notExists, notInArray, notLike, or, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit, recordAuditBestEffort } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { approvals, sessions, tasks } from '../db/schema.js';
import { HostRpcError, type HostHub } from '../hosts/hub.js';
import type { LearningAndEvolutionService } from '../learning/service.js';
import type { PushService } from '../push/service.js';

const decideSchema = z.object({
  decision: z.enum(APPROVAL_DECISION_KINDS),
  note: z.string().max(16000).optional(),
});

const maskedAnswer = '••••••';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function questionIsSecret(item: Record<string, unknown>): boolean {
  return item.isSecret === true || item.is_secret === true || item.sensitive === true ||
    item.password === true || item.secret === true;
}

function originalQuestions(rawInputJson: unknown) {
  const raw = asRecord(rawInputJson);
  const toolCall = asRecord(raw?.toolCall);
  for (const source of [raw, asRecord(raw?.input), asRecord(toolCall?.rawInput), asRecord(raw?.params)]) {
    if (!Array.isArray(source?.questions)) continue;
    const questions = source.questions.flatMap((entry) => {
      const q = asRecord(entry);
      if (!q) return [];
      const question = String(q.question ?? q.prompt ?? q.title ?? q.text ?? '').trim();
      const id = typeof q.id === 'string' ? q.id.trim() : '';
      const header = typeof q.header === 'string' ? q.header.trim() : '';
      return [{ id, question, header, isSecret: questionIsSecret(q) }];
    });
    if (questions.some((q) => q.question || q.isSecret)) return questions;
  }
  return [];
}

function answerList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()));
}

/** Only the Host RPC gets the original note. Rebuild receipts from known fields and
 * the original questions, never from client labels, free-form summaries or extra keys. */
export function redactSecretQuestionNote(
  note: string | undefined,
  rawInputJson: unknown,
): string | null {
  if (!note) return note ?? null;
  const questions = originalQuestions(rawInputJson);
  if (!questions.some((q) => q.isSecret)) return note;
  if (/^(?:用户跳过提问|已跳过提问|skipped)$/i.test(note)) return note;

  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(note));
  } catch {
    return maskedAnswer;
  }
  if (!payload) return maskedAnswer;

  const byId = asRecord(payload.answersById);
  const byLabel = asRecord(payload.answers);
  const rows = Array.isArray(payload.answersByIndex) ? payload.answersByIndex : [];
  const indexed = new Map<number, string[]>();
  const secretIds = new Set(questions.filter((q) => q.isSecret && q.id).map((q) => q.id));
  const visible = questions.filter((q) => q.question);
  const ids = new Map<string, number>();
  const labels = new Map<string, Set<number>>();
  visible.forEach((q, index) => {
    if (q.id) ids.set(q.id, index);
    for (const key of [q.id, q.header, q.question]) {
      if (!key) continue;
      const matches = labels.get(key) ?? new Set<number>();
      matches.add(index);
      labels.set(key, matches);
    }
  });

  const flagged = new Set<number>();
  rows.forEach((entry, position) => {
    const row = asRecord(entry);
    if (!row) return;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const index = id ? ids.get(id) : row.index ?? position;
    if (typeof index !== 'number' || !visible[index]) return;
    if (typeof row.index === 'number' && row.index !== index) return;
    const q = visible[index];
    const prompt = typeof row.question === 'string' ? row.question.trim() : '';
    if (!id && prompt && prompt !== q.question) return;
    if (questionIsSecret(row)) {
      flagged.add(index);
      if (q.id) secretIds.add(q.id);
    }
    const values = answerList(row.answers);
    if (values.length) indexed.set(index, values);
  });

  // Label maps lose identity when two prompts share text. Keep the public row
  // through ID/index only and always mask an ambiguous legacy label.
  const answersById: Record<string, string[]> = Object.create(null);
  const answers: Record<string, string> = Object.create(null);
  const summary: string[] = [];
  const answersByIndex = visible.map((q, index) => {
    const isSecret = q.isSecret || secretIds.has(q.id) || flagged.has(index);
    let values = indexed.get(index) ?? [];
    if (!values.length && q.id) values = answerList(byId?.[q.id]);
    for (const key of [q.question, q.header, q.id]) {
      if (!key || !Object.hasOwn(byLabel ?? {}, key)) continue;
      const safe = !isSecret && labels.get(key)?.size === 1;
      const legacy = answerList(byLabel?.[key]);
      answers[key] = safe ? legacy.join('、') : maskedAnswer;
      if (!values.length && safe) values = legacy;
    }
    if (values.length && isSecret) values = [maskedAnswer];
    if (values.length) {
      if (q.id) answersById[q.id] = values;
      const label = q.header || q.question;
      summary.push(`- ${label}: ${values.join('、')}`);
    }
    return {
      index,
      ...(q.id ? { id: q.id } : {}),
      ...(q.header ? { header: q.header } : {}),
      question: q.question,
      answers: values,
      ...(isSecret ? { isSecret: true } : {}),
    };
  });
  if (!summary.length && !Object.keys(answers).length) return maskedAnswer;
  return JSON.stringify({
    answers, answersById, answersByIndex,
    summary: summary.join('\n') || '已提交敏感回答（已脱敏）',
  });
}

export type ApprovalHttpErrorStatus = 400 | 404 | 409 | 502 | 503 | 504;

export class ApprovalDecisionError extends Error {
  readonly httpStatus: ApprovalHttpErrorStatus;
  readonly code: string;

  constructor(
    httpStatus: ApprovalHttpErrorStatus,
    message: string,
    code = 'approval_decision_failed',
  ) {
    super(message);
    this.name = 'ApprovalDecisionError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

type HostApproveRpcFailure =
  | { kind: 'offline'; httpStatus: 503; code: 'host_offline'; message: string }
  | { kind: 'unconfirmed'; httpStatus: 503; code: 'host_ack_interrupted'; message: string }
  | { kind: 'timeout'; httpStatus: 504; code: 'host_rpc_timeout'; message: string }
  | {
      kind: 'remote_resolved';
      httpStatus: 409;
      code: 'approval_not_pending';
      message: string;
      persistedNote: string;
    }
  | {
      kind: 'session_inactive';
      httpStatus: 409;
      code: 'session_inactive';
      message: string;
      persistedNote: string;
    }
  | { kind: 'rpc_failed'; httpStatus: 502; code: 'host_rpc_failed'; message: string };

const inactiveSession = {
  kind: 'session_inactive',
  httpStatus: 409,
  code: 'session_inactive',
  persistedNote: '已失效（宿主机会话已结束）',
  message: '宿主机会话已结束或中断，该审批单已失效；请关闭弹层并在对话中发送消息继续恢复。',
} as const;

const remoteResolution = {
  kind: 'remote_resolved',
  httpStatus: 409,
  code: 'approval_not_pending',
  persistedNote: '已在远端/桌面端处理',
  message: '该审批或提问已在远端处理或不再挂起，当前卡片已同步最新状态。',
} as const;

const activeSessionStatuses = ['starting', 'running', 'waiting_approval'];
const terminalSessionStatuses = ['interrupted', 'released', 'completed', 'failed'];
const terminalTaskStatuses = ['cancelled', 'completed', 'failed'];

function resolveRemoteSettledTaskStatus(session?: { status: string; endedAt: Date | null }) {
  if (session?.status === 'failed') return 'failed';
  if (session && !session.endedAt && activeSessionStatuses.includes(session.status)) return 'running';
  return 'review';
}

function approvalConflict(decisionNote?: string | null) {
  const conflict = decisionNote?.startsWith('已失效') ? inactiveSession : remoteResolution;
  return new ApprovalDecisionError(409, conflict.message, conflict.code);
}

function classifyHostApproveRpcFailure(
  err: unknown,
  hostOnline: boolean,
): HostApproveRpcFailure {
  const raw = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (
    /approval request .* not pending|already resolved|unknown approval|no pending approval/i.test(
      raw,
    )
  ) {
    return remoteResolution;
  }
  if (
    /session .* not active|session .* is not active|session not found|no such session|unknown session|process is not running|subprocess exited/i.test(
      raw,
    )
  ) {
    return inactiveSession;
  }
  if (/timed?\s*out|timeout|deadline exceeded/i.test(raw)) {
    return {
      kind: 'timeout',
      httpStatus: 504,
      code: 'host_rpc_timeout',
      message: '等待宿主机确认审批超时，已保留待处理状态与输入草稿，请稍后重试。',
    };
  }
  const disconnectedAfterSend =
    err instanceof HostRpcError
      ? err.delivered
      : /\bdisconnected\b|server shutting down/i.test(raw);
  if (disconnectedAfterSend) {
    return {
      kind: 'unconfirmed',
      httpStatus: 503,
      code: 'host_ack_interrupted',
      message: '审批已发送，但在宿主机确认前连接中断，未收到宿主机确认；审批可能已送达，请刷新卡片状态或稍后原位重试。',
    };
  }
  if (
    !hostOnline ||
    /\b(?:offline|not connected)\b|cannot reach host/i.test(raw)
  ) {
    return {
      kind: 'offline',
      httpStatus: 503,
      code: 'host_offline',
      message: '目标宿主机当前离线，审批尚未投递，请确认 cc-host 在线后原位重试。',
    };
  }
  return {
    kind: 'rpc_failed',
    httpStatus: 502,
    code: 'host_rpc_failed',
    message: `宿主机审批投递失败（${raw || '未知错误'}），已回滚为待处理，请重试。`,
  };
}

export async function expirePendingCliApprovals(
  db: AppDb,
  hub: HostHub,
  filter: { hostId?: string; taskId?: string; sessionId?: string; sessionIds?: string[] },
  decisionNote: string,
  now = new Date(),
) {
  const expired = await db
    .update(approvals)
    .set({ status: 'denied', decisionNote, resolvedAt: now })
    .where(and(
      eq(approvals.status, 'pending'),
      notLike(approvals.rpcRequestId, 'mcp\\_%'),
      filter.hostId !== undefined ? eq(approvals.hostId, filter.hostId) : undefined,
      filter.taskId !== undefined ? eq(approvals.taskId, filter.taskId) : undefined,
      filter.sessionId !== undefined ? eq(approvals.sessionId, filter.sessionId) : undefined,
      filter.sessionIds ? inArray(approvals.sessionId, filter.sessionIds) : undefined,
    ))
    .returning({ id: approvals.id, taskId: approvals.taskId, sessionId: approvals.sessionId });

  for (const row of expired) {
    hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId: row.id,
        taskId: row.taskId,
        sessionId: row.sessionId,
        status: 'denied',
        decision: 'deny',
        note: decisionNote,
        decisionNote,
      }),
    );
  }
  return { expiredCount: expired.length, affectedTaskIds: new Set(expired.map((row) => row.taskId)) };
}

export async function settleWaitingApprovalTask(
  db: AppDb,
  hub: HostHub,
  taskId: string,
  status: 'running' | 'review' | 'failed',
  now: Date,
) {
  const blocking = db.select({ id: approvals.id }).from(approvals).where(and(
    eq(approvals.taskId, taskId),
    eq(approvals.status, 'pending'),
    ne(approvals.category, 'optimization_review'),
  ));
  const changed = await db
    .update(tasks)
    .set({ status, updatedAt: now })
    .where(and(eq(tasks.id, taskId), eq(tasks.status, 'waiting_approval'), notExists(blocking)))
    .returning({ id: tasks.id });
  if (changed.length) {
    hub.broadcastToClients(createWSFrame('task.updated', { taskId, status }));
  }
  return changed.length;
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
  private readonly inFlightDecisions = new Set<string>();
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
        await this.settleRemoteApprovals(
          env.sessionId,
          targetRpcId ? eq(approvals.rpcRequestId, targetRpcId) : undefined,
          env.taskId,
        );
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
    const now = new Date();

    const [task] = await this.db
      .select({
        id: tasks.id,
        hostId: tasks.hostId,
        status: tasks.status,
        archivedAt: tasks.archivedAt,
      })
      .from(tasks)
      .where(eq(tasks.id, env.taskId))
      .limit(1);
    const [session] = await this.db
      .select({
        id: sessions.id,
        taskId: sessions.taskId,
        status: sessions.status,
        endedAt: sessions.endedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, env.sessionId))
      .limit(1);
    const [existing] = await this.db
      .select()
      .from(approvals)
      .where(and(
        eq(approvals.hostId, hostId),
        eq(approvals.sessionId, env.sessionId),
        eq(approvals.rpcRequestId, rpcRequestId),
      ))
      .limit(1);

    const taskTerminal =
      !task ||
      task.hostId !== hostId ||
      task.archivedAt != null ||
      terminalTaskStatuses.includes(task.status);
    const sessionTerminal =
      !session ||
      session.taskId !== env.taskId ||
      session.endedAt != null ||
      terminalSessionStatuses.includes(session.status);
    if (taskTerminal || sessionTerminal) {
      if (existing?.status === 'pending') {
        const expired = await this.db
          .update(approvals)
          .set({
            status: 'denied',
            decisionNote: '已失效（任务或会话已终止）',
            resolvedAt: now,
          })
          .where(and(eq(approvals.id, existing.id), eq(approvals.status, 'pending')))
          .returning({ id: approvals.id });
        if (expired.length) {
          const note = '已失效（任务或会话已终止）';
          this.hub.broadcastToClients(
            createWSFrame('approval.updated', {
              approvalId: existing.id,
              taskId: existing.taskId,
              sessionId: existing.sessionId,
              status: 'denied',
              decision: 'deny',
              note,
              decisionNote: note,
            }),
          );
        }
      }
      return;
    }

    if (existing && existing.status !== 'pending') {
      // Replayed stale approval_request after a decision must never reopen the gate.
      return;
    }

    let created = false;
    const approvalRowId = existing?.id ?? approvalId;
    if (!existing) {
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
      created = true;
    }

    const taskChanged = await this.db
      .update(tasks)
      .set({ status: 'waiting_approval', updatedAt: now })
      .where(and(
        eq(tasks.id, env.taskId),
        isNull(tasks.archivedAt),
        notInArray(tasks.status, terminalTaskStatuses),
      ))
      .returning({ id: tasks.id });
    if (!taskChanged.length) {
      if (created) {
        await this.db
          .delete(approvals)
          .where(and(eq(approvals.id, approvalRowId), eq(approvals.status, 'pending')));
      } else {
        const expired = await this.db
          .update(approvals)
          .set({
            status: 'denied',
            decisionNote: '已失效（任务或会话已终止）',
            resolvedAt: now,
          })
          .where(and(eq(approvals.id, approvalRowId), eq(approvals.status, 'pending')))
          .returning({ id: approvals.id });
        if (expired.length) {
          const note = '已失效（任务或会话已终止）';
          this.hub.broadcastToClients(
            createWSFrame('approval.updated', {
              approvalId: approvalRowId,
              taskId: env.taskId,
              sessionId: env.sessionId,
              status: 'denied',
              decision: 'deny',
              note,
              decisionNote: note,
            }),
          );
        }
      }
      return;
    }

    this.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId: approvalRowId,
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
    if (task.status !== 'waiting_approval') {
      this.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId: env.taskId, status: 'waiting_approval' }),
      );
    }

    await this.push
      .notifyOwner({
        title: category === 'user_question' ? `待回答：${title}` : `待审批：${title}`,
        body:
          commandText ||
          filePath ||
          (category === 'user_question'
            ? `${harness} 需要你确认交互式问题`
            : `${harness} 请求执行高危操作`),
        url: `/?task=${encodeURIComponent(env.taskId)}&approval=${encodeURIComponent(approvalRowId)}`,
        tag: `approval-${approvalRowId}`,
        urgent: true,
      })
      .catch(() => {});
  }

  async decide(
    approvalId: string,
    decision: 'allow_once' | 'deny' | 'deny_with_note',
    note: string | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
  ) {
    if (this.inFlightDecisions.has(approvalId)) {
      throw new ApprovalDecisionError(409, '该审批正在等待确认，请稍后刷新查看结果。', 'approval_in_flight');
    }
    this.inFlightDecisions.add(approvalId);
    try {
      return await this.decideOnce(approvalId, decision, note, actor, ip, userAgent);
    } finally {
      this.inFlightDecisions.delete(approvalId);
    }
  }

  private async decideOnce(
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
    const isMcp = row.rpcRequestId.startsWith('mcp_');
    if (row.status !== 'pending') {
      if (isMcp) throw new Error(`Approval already resolved as ${row.status}`);
      throw approvalConflict(row.decisionNote);
    }

    const storedNote = redactSecretQuestionNote(note, row.rawInputJson);
    let handledByCustom = false;
    for (const handler of this.customHandlers) {
      const consumed = await handler({ approval: row, decision, note: storedNote ?? undefined, actor, ip, userAgent });
      if (consumed === true) handledByCustom = true;
    }

    if (!handledByCustom && !isMcp) {
      const isHostCurrentlyOnline = () =>
        typeof this.hub.isHostOnline === 'function' ? this.hub.isHostOnline(row.hostId) : true;
      try {
        if (!isHostCurrentlyOnline()) throw new Error(`Host ${row.hostId} is offline`);
        await this.hub.requestHost(
          row.hostId,
          createWSFrame<ApprovalDecisionCommand>('session.approve', {
            approvalId: row.id,
            sessionId: row.sessionId,
            rpcRequestId: row.rpcRequestId,
            decision,
            note,
          }),
          10_000,
        );
      } catch (err) {
        const failure = classifyHostApproveRpcFailure(err, isHostCurrentlyOnline());
        // Host diagnostics may echo the submitted RPC payload.
        if (failure.httpStatus === 502 && originalQuestions(row.rawInputJson).some((q) => q.isSecret)) {
          failure.message = '宿主机审批投递失败，已保留待处理状态，请重试。';
        }
        return this.handleRpcFailure(row, failure);
      }
    }

    // The approval remains pending until confirmation. A close can precede its expiry sweep.
    const ended = this.db.select({ id: sessions.id }).from(sessions).where(and(
      eq(sessions.id, row.sessionId),
      or(isNotNull(sessions.endedAt), inArray(sessions.status, terminalSessionStatuses)),
    ));
    const nextStatus = decision === 'allow_once' ? 'allowed' : 'denied';
    const now = new Date();
    const claimed = await this.db
      .update(approvals)
      .set({ status: nextStatus, decisionNote: storedNote, resolvedAt: now })
      .where(and(
        eq(approvals.id, approvalId),
        eq(approvals.status, 'pending'),
        isMcp ? undefined : notExists(ended),
      ))
      .returning({ id: approvals.id });
    if (!claimed.length) {
      if (isMcp) throw approvalConflict();
      return this.handleRpcFailure(row);
    }

    if (!handledByCustom) {
      await settleWaitingApprovalTask(this.db, this.hub, row.taskId, 'running', now).catch((err) => {
        console.error('[cc-cloud] settle waiting approval task failed after approval commit', {
          approvalId,
          taskId: row.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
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

    await recordAuditBestEffort(this.db, {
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

    return { ok: true, id: approvalId, status: nextStatus, decision };
  }

  private async settleRemoteApprovals(sessionId: string, target?: SQL, fallbackTaskId?: string) {
    const now = new Date();
    const outcome = await this.db.transaction(async (tx) => {
      const claimed = await tx
        .update(approvals)
        .set({ status: 'denied', decisionNote: remoteResolution.persistedNote, resolvedAt: now })
        .where(and(
          eq(approvals.sessionId, sessionId),
          eq(approvals.status, 'pending'),
          notLike(approvals.rpcRequestId, 'mcp\\_%'),
          target,
        ))
        .returning({
          id: approvals.id,
          taskId: approvals.taskId,
          sessionId: approvals.sessionId,
          decisionNote: approvals.decisionNote,
        });
      const taskChanges: Array<{ taskId: string; status: 'running' | 'review' | 'failed' }> = [];
      let taskIdsToSettle = new Set(claimed.map((row) => row.taskId));
      if (!claimed.length) {
        if (!fallbackTaskId) return { claimed, taskChanges };
        const [alreadyRemoteResolved] = await tx
          .select({ id: approvals.id })
          .from(approvals)
          .where(and(
            eq(approvals.sessionId, sessionId),
            eq(approvals.taskId, fallbackTaskId),
            eq(approvals.status, 'denied'),
            eq(approvals.decisionNote, remoteResolution.persistedNote),
            target,
          ))
          .limit(1);
        if (!alreadyRemoteResolved) return { claimed, taskChanges };
        taskIdsToSettle = new Set([fallbackTaskId]);
      }

      const [session] = await tx
        .select({ status: sessions.status, endedAt: sessions.endedAt })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const nextStatus = resolveRemoteSettledTaskStatus(session);
      for (const taskId of taskIdsToSettle) {
        const blocking = tx.select({ id: approvals.id }).from(approvals).where(and(
          eq(approvals.taskId, taskId),
          eq(approvals.status, 'pending'),
          ne(approvals.category, 'optimization_review'),
        ));
        const changed = await tx
          .update(tasks)
          .set({ status: nextStatus, updatedAt: now })
          .where(and(
            eq(tasks.id, taskId),
            eq(tasks.status, 'waiting_approval'),
            notExists(blocking),
          ))
          .returning({ id: tasks.id });
        if (changed.length) {
          taskChanges.push({ taskId, status: nextStatus });
        }
      }
      return { claimed, taskChanges };
    });
    if (!outcome.claimed.length && !outcome.taskChanges.length) return;

    for (const row of outcome.claimed) {
      this.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId: row.id,
          taskId: row.taskId,
          sessionId: row.sessionId,
          status: 'denied',
          decision: 'deny',
          note: row.decisionNote,
          decisionNote: row.decisionNote,
        }),
      );
    }
    for (const change of outcome.taskChanges) {
      this.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId: change.taskId, status: change.status }),
      );
    }
  }

  private async handleRpcFailure(
    row: typeof approvals.$inferSelect,
    failure?: HostApproveRpcFailure,
  ): Promise<never> {
    const [latest] = await this.db
      .select({
        status: approvals.status,
        decisionNote: approvals.decisionNote,
        sessionStatus: sessions.status,
        endedAt: sessions.endedAt,
      })
      .from(approvals)
      .leftJoin(sessions, eq(sessions.id, approvals.sessionId))
      .where(eq(approvals.id, row.id))
      .limit(1);
    if (!latest || latest.status !== 'pending') throw approvalConflict(latest?.decisionNote);
    const ended = latest.endedAt != null || terminalSessionStatuses.includes(latest.sessionStatus ?? '');
    if (ended) failure = inactiveSession;
    if (!failure) throw approvalConflict();
    if (failure.httpStatus !== 409) {
      // Retryable errors require no rollback write. The pending row still owns the gate.
      throw new ApprovalDecisionError(failure.httpStatus, failure.message, failure.code);
    }

    if (failure.kind === 'session_inactive') {
      const now = new Date();
      if (!ended) {
        await this.db
          .update(sessions)
          .set({ status: 'interrupted', endedAt: now })
          .where(and(
            eq(sessions.id, row.sessionId),
            inArray(sessions.status, activeSessionStatuses),
          ));
      }
      await expirePendingCliApprovals(
        this.db, this.hub, { sessionId: row.sessionId }, failure.persistedNote, now,
      );
      const nextStatus = latest.sessionStatus === 'failed' ? 'failed' : 'review';
      await settleWaitingApprovalTask(this.db, this.hub, row.taskId, nextStatus, now);
    } else {
      await this.settleRemoteApprovals(row.sessionId, eq(approvals.id, row.id), row.taskId);
    }

    throw new ApprovalDecisionError(failure.httpStatus, failure.message, failure.code);
  }
}

// Preserve only known system reasons when reading pre-redaction denials.
const systemQuestionNotes = new Set([
  remoteResolution.persistedNote, inactiveSession.persistedNote,
  'superseded_by_executor_switch', 'session cancelled',
  '已失效（宿主机会话已释放）', '已失效（宿主机中断）', '已失效（宿主机进程已重启）',
  '已失效（会话异常终止）', '已失效（任务已手动中断）', '已失效（会话已中断）',
  '已失效（会话配额耗尽已终止）', '已失效（本轮对话已结束）',
]);

function receiptForClient(row: typeof approvals.$inferSelect): string | null {
  const note = row.decisionNote;
  if (!note || (row.status === 'denied' && systemQuestionNotes.has(note))) return note;
  return redactSecretQuestionNote(note, row.rawInputJson);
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
        decisionNote: receiptForClient(r),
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
      if (err instanceof ApprovalDecisionError) {
        return c.json({ error: err.message, code: err.code }, err.httpStatus);
      }
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
