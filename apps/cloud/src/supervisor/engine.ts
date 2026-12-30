import crypto from 'node:crypto';
import { createWSFrame, type HarnessKind } from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
  executorSwitches,
  hostEvents,
  projects,
  quotaStates,
  sessions,
  supervisorNotes,
  taskPlans,
  tasks,
  type TaskRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { McpCallContext, PlanStepItem, SupervisorToolHandler } from '../mcp/server.js';
import { neutralizeEmbeddedSlashCommands } from '../learning/persona.js';
import type { PushService } from '../push/service.js';
import type { SessionService } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import type { TeamService } from '../teams/routes.js';
import { evaluateSharedQuotaProtection, type SharedQuotaDecision } from '../workflows/engine.js';

export type SupervisorActionKind =
  | 'post_note'
  | 'request_changes'
  | 'pause_task'
  | 'escalate'
  | 'approve_milestone';

export type SupervisorWakeReason = 'event' | 'periodic' | 'stall' | 'manual';

export interface SupervisorEngineDeps {
  db: AppDb;
  hub: HostHub;
  taskService: TaskService;
  sessionService: SessionService;
  contextService: ContextService;
  teamService: TeamService;
  pushService: PushService;
  periodicIntervalMs?: number;
  stallThresholdMs?: number;
}

export interface TimelineItem {
  id: string;
  ts: string;
  kind: 'task' | 'plan' | 'subtask' | 'switch' | 'approval' | 'design' | 'supervisor';
  tone: 'default' | 'blue' | 'purple' | 'amber' | 'green' | 'red';
  title: string;
  detail: string;
  meta?: Record<string, unknown>;
}

const addNoteSchema = z.object({
  action: z.enum(['post_note', 'request_changes', 'pause_task', 'escalate', 'approve_milestone']),
  summary: z.string().min(1).max(4000),
  targetRole: z.string().max(40).optional(),
  requiresConfirmation: z.boolean().optional(),
});

const wakeSchema = z.object({
  reason: z.enum(['event', 'periodic', 'stall', 'manual']).default('manual'),
});

export class SupervisorEngine implements SupervisorToolHandler {
  private readonly deps: SupervisorEngineDeps;
  private readonly periodicIntervalMs: number;
  private readonly stallThresholdMs: number;
  private timer: NodeJS.Timeout | null = null;
  private readonly lastCheckedSeqByTask = new Map<string, number>();
  private readonly lastWakeAtByTask = new Map<string, number>();
  private readonly activeWakes = new Set<string>();

  constructor(deps: SupervisorEngineDeps) {
    this.deps = deps;
    this.periodicIntervalMs = deps.periodicIntervalMs ?? 15 * 60_000; // D35 default 15m
    this.stallThresholdMs = deps.stallThresholdMs ?? 20 * 60_000; // D35 default 20m

    // Trigger 1 (FR-SUP-02): Event-driven supervisor wakeup on child subtask completion/failure
    this.deps.sessionService.onTaskTurnSettled((info) => {
      if (info.sessionRole === 'supervisor') return;
      void this.handleEventTrigger(info.taskId, info.status).catch(() => {});
    });
  }

  start(): void {
    if (this.timer) return;
    // Check periodic/stall candidates every 60s (actual wakes respect periodicIntervalMs & stallThresholdMs)
    const tickMs = Math.min(60_000, Math.max(5_000, Math.floor(this.periodicIntervalMs / 2)));
    this.timer = setInterval(() => {
      void this.runPeriodicAndStallSweep().catch(() => {});
    }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async handleEventTrigger(taskId: string, status: 'idle' | 'failed'): Promise<void> {
    const { db } = this.deps;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    // Only wake on child subtask events so root orchestrator wakeup turns never recursively re-wake Supervisor
    if (!task || !task.parentTaskId) return;
    const [rootTask] = await db.select().from(tasks).where(eq(tasks.id, task.parentTaskId)).limit(1);
    if (!rootTask || !rootTask.teamTemplateId) return;
    if (!this.deps.hub.isHostOnline(rootTask.hostId)) return;
    if (this.activeWakes.has(rootTask.id)) return;

    await this.wakeSupervisor(
      rootTask.id,
      'event',
      `子任务 ${task.id} (${task.role ?? 'worker'}) 状态更新为 ${status}`,
      'supervisor-event',
    ).catch(() => {});
  }

  private async runPeriodicAndStallSweep(): Promise<void> {
    const { db } = this.deps;
    const activeTeamRoots = await db
      .select()
      .from(tasks)
      .where(
        and(
          isNull(tasks.parentTaskId),
          isNotNull(tasks.teamTemplateId),
          isNull(tasks.archivedAt),
          inArray(tasks.status, ['running', 'waiting_approval', 'plan_review']),
        ),
      );

    // Prune completed/archived task tracking state to keep long-lived memory bounded
    const activeIds = new Set(activeTeamRoots.map((t) => t.id));
    for (const tid of this.lastCheckedSeqByTask.keys()) {
      if (!activeIds.has(tid) && !this.activeWakes.has(tid)) {
        this.lastCheckedSeqByTask.delete(tid);
      }
    }
    for (const tid of this.lastWakeAtByTask.keys()) {
      if (!activeIds.has(tid) && !this.activeWakes.has(tid)) {
        this.lastWakeAtByTask.delete(tid);
      }
    }

    const now = Date.now();
    for (const root of activeTeamRoots) {
      if (!this.deps.hub.isHostOnline(root.hostId)) continue;
      const evs = await db
        .select({ seq: hostEvents.seq, createdAt: hostEvents.createdAt })
        .from(hostEvents)
        .where(eq(hostEvents.taskId, root.id))
        .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
        .limit(1);

      const latestSeq = Number(evs[0]?.seq ?? 0);
      const latestAt = evs[0]?.createdAt instanceof Date ? evs[0].createdAt.getTime() : root.updatedAt.getTime();
      const prevSeq = this.lastCheckedSeqByTask.get(root.id) ?? 0;
      const lastWake = this.lastWakeAtByTask.get(root.id) ?? 0;

      // Trigger 3 (FR-SUP-02): Stall detector (default 20m zero progress while running)
      if (root.status === 'running' && now - latestAt >= this.stallThresholdMs && now - lastWake >= this.stallThresholdMs) {
        await this.wakeSupervisor(root.id, 'stall', '检测到任务长时间无新进展，触发卡住巡检', 'supervisor-stall').catch(
          () => {},
        );
        continue;
      }

      // Trigger 2 (FR-SUP-02): Periodic check (default 15m, ONLY wakes if event seq advanced!)
      if (latestSeq > prevSeq && now - lastWake >= this.periodicIntervalMs) {
        await this.wakeSupervisor(root.id, 'periodic', '定时巡检：检测到新事件进展', 'supervisor-periodic').catch(
          () => {},
        );
      }
    }
  }

  /**
   * Builds a compact structured progress digest for the Supervisor without dumping raw stdout logs (FR-SUP-03).
   */
  async buildProgressDigest(taskId: string): Promise<{
    rootTask: TaskRow;
    digestMarkdown: string;
    completedSteps: number;
    totalSteps: number;
    latestEventSeq: number;
    sharedQuota: SharedQuotaDecision;
  }> {
    const { db } = this.deps;
    const [rootTask] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!rootTask) throw new Error('Task not found');

    const [[plan], subtasks, recentEvents, notes, quotas, diffSummary] = await Promise.all([
      db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.parentTaskId, taskId)).orderBy(asc(tasks.createdAt)),
      db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId)).orderBy(desc(hostEvents.createdAt)).limit(8),
      db.select().from(supervisorNotes).where(eq(supervisorNotes.taskId, taskId)).orderBy(desc(supervisorNotes.createdAt)).limit(6),
      db.select().from(quotaStates).where(eq(quotaStates.hostId, rootTask.hostId)),
      this.deps.taskService.getDiff(rootTask).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
    ]);

    const steps = ((plan?.stepsJson ?? []) as PlanStepItem[]);
    const completedSteps = steps.filter((s) => s.status === 'completed').length;
    const totalSteps = steps.length;
    const latestEventSeq = recentEvents.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);

    const supBinding = await this.deps.teamService.resolveRoleExecutor(
      rootTask.hostId,
      rootTask.teamTemplateId,
      'supervisor',
    );
    const sharedQuota = await evaluateSharedQuotaProtection(
      db,
      rootTask.hostId,
      supBinding.harness,
      'supervisor',
    );

    const diffFiles = (diffSummary.files as Array<{ path?: string }>).slice(0, 10).map((f) => f.path || 'unknown');

    const lines: string[] = [
      `# 监督者进度摘要 (${rootTask.id})`,
      '',
      `- **任务目标**: ${neutralizeEmbeddedSlashCommands(rootTask.title)}`,
      `- **当前状态**: \`${rootTask.status}\` · 分支 \`${rootTask.branchName ?? rootTask.baseBranch}\``,
      `- **计划进度**: ${completedSteps} / ${totalSteps} 步`,
      `- **共享额度保护 (FR-QUO-07)**: ${sharedQuota.active ? `已激活 (${sharedQuota.reason})` : '正常'}`,
      `- **代码变更统计**: +${diffSummary.totalAdditions} / -${diffSummary.totalDeletions}${diffFiles.length ? ` (${diffFiles.join(', ')})` : ''}`,
      '',
      '## 计划步骤与子任务状态',
      ...(steps.length > 0
        ? steps.map(
            (s) =>
              `- **${String(s.stepNo).padStart(2, '0')} [${s.role}] ${neutralizeEmbeddedSlashCommands(s.title)}**: \`${s.status ?? 'pending'}\`` +
              (s.subtaskId ? ` (subtask: \`${s.subtaskId}\`)` : ''),
          )
        : subtasks.length > 0
          ? subtasks.map((st) => `- [${st.role ?? 'worker'}] ${neutralizeEmbeddedSlashCommands(st.title)} (\`${st.id}\`): \`${st.status}\` via ${st.harness}/${st.model}`)
          : ['- 暂无拆解步骤或子任务']),
      '',
      '## 主机额度概览',
      ...(quotas.length > 0
        ? quotas.map((q) => `- ${q.harness}/${q.modelKey}: ${q.usedPercent ?? '?'}% (\`${q.status}\`)`)
        : ['- 暂无额度快照']),
      '',
      '## 最近监督笔记',
      ...(notes.length > 0
        ? notes.map((n) => `- **[${n.action}]** ${neutralizeEmbeddedSlashCommands(n.summary)}${n.targetRole ? ` (target: ${n.targetRole})` : ''}`)
        : ['- 暂无监督记录']),
      '',
      '## 近期关键事件（精简）',
      ...(recentEvents.length > 0
        ? recentEvents.map((e) => {
            const p = (e.payloadJson ?? {}) as Record<string, unknown>;
            const snippet = typeof p.text === 'string' ? p.text.slice(0, 100) : JSON.stringify(p).slice(0, 100);
            return `- [${e.eventType}] ${neutralizeEmbeddedSlashCommands(snippet)}`;
          })
        : ['- 暂无近期事件']),
      '',
    ];

    return {
      rootTask,
      digestMarkdown: lines.join('\n'),
      completedSteps,
      totalSteps,
      latestEventSeq,
      sharedQuota,
    };
  }

  /**
   * Statelessly wakes the independent read-only Supervisor session via `resume` (FR-SUP-01/02/03/05, D39),
   * respecting FR-QUO-07 shared quota protection and updating `.agents/task/supervisor.md`.
   */
  async wakeSupervisor(
    taskId: string,
    reason: SupervisorWakeReason = 'manual',
    triggerNote = '',
    actor = 'supervisor-engine',
  ): Promise<Record<string, unknown>> {
    if (reason !== 'manual' && this.activeWakes.has(taskId)) {
      return { ok: true, coalesced: true };
    }
    this.activeWakes.add(taskId);
    try {
      return await this.runWakeSupervisor(taskId, reason, triggerNote, actor);
    } finally {
      this.activeWakes.delete(taskId);
    }
  }

  private async runWakeSupervisor(
    taskId: string,
    reason: SupervisorWakeReason,
    triggerNote: string,
    actor: string,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const digest = await this.buildProgressDigest(taskId);
    const { rootTask, sharedQuota } = digest;

    if (reason !== 'manual' && !this.deps.hub.isHostOnline(rootTask.hostId)) {
      return {
        ok: true,
        skippedHostOffline: true,
        sharedQuotaProtection: sharedQuota,
        progress: { completedSteps: digest.completedSteps, totalSteps: digest.totalSteps },
      };
    }

    this.lastCheckedSeqByTask.set(taskId, digest.latestEventSeq);
    this.lastWakeAtByTask.set(taskId, Date.now());

    // Always sync `.agents/task/supervisor.md` if worktree exists (FR-SUP-05)
    if (rootTask.worktreePath) {
      await this.deps.contextService
        .writeTaskArtifact(rootTask, {
          relPath: 'supervisor.md',
          content: digest.digestMarkdown,
          kind: 'supervisor',
          title: '监督者进度摘要',
        })
        .catch(() => {});
    }

    // FR-QUO-07: If shared subscription is exhausted & trigger is low-priority periodic, skip waking LLM session
    if (sharedQuota.active && sharedQuota.quotaStatus === 'exhausted' && reason === 'periodic') {
      return {
        ok: true,
        skippedByQuotaProtection: true,
        sharedQuotaProtection: sharedQuota,
        progress: { completedSteps: digest.completedSteps, totalSteps: digest.totalSteps },
      };
    }

    const [proj] = await db.select().from(projects).where(eq(projects.id, rootTask.projectId)).limit(1);
    if (!proj || !rootTask.worktreePath) {
      return {
        ok: true,
        sessionId: null,
        sharedQuotaProtection: sharedQuota,
        progress: { completedSteps: digest.completedSteps, totalSteps: digest.totalSteps },
      };
    }

    const resolved = await this.deps.teamService.resolveRoleExecutor(
      rootTask.hostId,
      rootTask.teamTemplateId,
      'supervisor',
    );
    let effectiveHarness = resolved.harness;
    let effectiveChannelId = resolved.channelId ?? null;
    let chosenModel = (sharedQuota.active && sharedQuota.downgradeModel) || resolved.model;
    let chosenEffort = (sharedQuota.active && sharedQuota.downgradeEffort) || resolved.effort;

    // Look for prior independent Supervisor session on this task for stateless `resume` (FR-ROLE-05, D39)
    const existingSessions = await db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, rootTask.id))
      .orderBy(desc(sessions.startedAt));
    const supervisorSessions = existingSessions.filter((s) => s.role === 'supervisor');
    const prevSup = supervisorSessions[0];

    let prevPrimaryFailed = false;
    if (
      prevSup &&
      prevSup.harness === effectiveHarness &&
      (prevSup.channelId ?? null) === effectiveChannelId &&
      prevSup.model === chosenModel
    ) {
      if (prevSup.status === 'failed') {
        prevPrimaryFailed = true;
      } else {
        const [prevErrEv] = await db
          .select({ id: hostEvents.id })
          .from(hostEvents)
          .where(and(eq(hostEvents.sessionId, prevSup.id), eq(hostEvents.eventType, 'error')))
          .limit(1);
        prevPrimaryFailed = Boolean(prevErrEv);
      }
    }

    if (prevPrimaryFailed) {
      const tpl = await this.deps.teamService
        .getTemplate(rootTask.teamTemplateId)
        .catch(() => null);
      const roles = Array.isArray(tpl?.rolesJson)
        ? (tpl.rolesJson as Array<{
            role: string;
            fallbacks?: Array<{
              harness: HarnessKind;
              channelId?: string | null;
              model: string;
              effort?: string;
            }>;
          }>)
        : [];
      const supRole = roles.find((r) => r.role === 'supervisor');
      for (const fb of supRole?.fallbacks ?? []) {
        if (!fb.model?.trim()) continue;
        const fbCid = fb.channelId ?? null;
        if (
          fb.harness === effectiveHarness &&
          fbCid === effectiveChannelId &&
          fb.model.trim() === chosenModel
        ) {
          continue;
        }
        effectiveHarness = fb.harness;
        effectiveChannelId = fbCid;
        chosenModel = fb.model.trim();
        chosenEffort = fb.effort || chosenEffort || 'high';
        break;
      }
    }

    // Only reuse externalThreadId when harness & channel match and the thread did not fail on model rejection
    const resumablePrevSup = supervisorSessions.find(
      (s) =>
        s.status !== 'failed' &&
        Boolean(s.externalThreadId) &&
        s.harness === effectiveHarness &&
        ((s.channelId ?? null) === effectiveChannelId || effectiveHarness === 'droid') &&
        !(s.id === prevSup?.id && prevPrimaryFailed),
    );

    const safeTriggerNote = triggerNote ? neutralizeEmbeddedSlashCommands(triggerNote) : '';
    const prompt =
      `[SUPERVISOR_WAKE] reason=${reason}${safeTriggerNote ? ` note="${safeTriggerNote}"` : ''}\n` +
      `你是独立只读监督者（不得修改业务代码）。你可通过已注入的 \`cc_agent\` MCP 工具（\`post_note\` / \`request_changes\` / \`pause_task\` / \`escalate\` / \`approve_milestone\` / \`get_diff\` / \`get_artifact\`；如启用延迟工具发现可先 \`ToolSearch\` 搜索 \`cc_agent\`）记录进度、发出纠偏或上报阻塞。请基于以下精简进度摘要评估进展、风险和是否需要纠偏：\n\n` +
      digest.digestMarkdown;

    const supSession = await this.deps.sessionService.startSessionForTask(rootTask, proj, {
      harness: effectiveHarness,
      channelId: effectiveChannelId,
      role: 'supervisor',
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: 'read_only',
      resumeThreadId: resumablePrevSup?.externalThreadId ?? undefined,
      parentSessionId: resumablePrevSup?.id ?? prevSup?.id,
      initialPrompt: prompt,
      preserveTaskStatus: true,
    });

    await recordAudit(db, {
      actor,
      action: 'supervisor.woken',
      targetType: 'task',
      targetId: rootTask.id,
      detail: {
        reason,
        sessionId: supSession.id,
        harness: effectiveHarness,
        model: chosenModel,
        effort: chosenEffort,
        sharedQuotaActive: sharedQuota.active,
        resumedFromThreadId: resumablePrevSup?.externalThreadId ?? null,
      },
    });

    return {
      ok: true,
      sessionId: supSession.id,
      harness: effectiveHarness,
      model: chosenModel,
      effort: chosenEffort,
      sharedQuotaProtection: sharedQuota,
      progress: { completedSteps: digest.completedSteps, totalSteps: digest.totalSteps },
      artifactPath: '.agents/task/supervisor.md',
    };
  }

  /**
   * Executes one of the 5 structured Supervisor tools (`FR-SUP-04`) via MCP or REST.
   */
  async handleTool(
    action: SupervisorActionKind,
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const taskId = (typeof args.taskId === 'string' && args.taskId) || ctx.taskId;
    if (!taskId) throw new Error(`${action} requires taskId`);
    const summary = typeof args.summary === 'string' ? args.summary.trim() : action;
    const targetRole = typeof args.targetRole === 'string' ? args.targetRole : undefined;
    const requiresConfirmation = Boolean(args.requiresConfirmation);

    return this.recordAction(taskId, {
      action,
      summary,
      targetRole,
      requiresConfirmation,
      sessionId: ctx.sessionId,
      actor: ctx.actor || 'supervisor',
    });
  }

  async recordAction(
    taskId: string,
    opts: {
      action: SupervisorActionKind;
      summary: string;
      targetRole?: string;
      requiresConfirmation?: boolean;
      sessionId?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) throw new Error('Task not found');

    const noteId = `sup_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const requiresConfirmation = Boolean(opts.requiresConfirmation);
    await db.insert(supervisorNotes).values({
      id: noteId,
      taskId: task.id,
      sessionId: opts.sessionId ?? null,
      action: opts.action,
      summary: opts.summary,
      targetRole: opts.targetRole ?? null,
      requiresConfirmation,
      confirmed: !requiresConfirmation,
    });

    let notifiedSubtaskId: string | null = null;

    if (opts.action === 'request_changes') {
      const children = await db
        .select()
        .from(tasks)
        .where(eq(tasks.parentTaskId, task.id))
        .orderBy(desc(tasks.updatedAt));
      const targetTask =
        (opts.targetRole ? children.find((c) => c.role === opts.targetRole) : children[0]) ?? task;
      if (targetTask.worktreePath) {
        await this.deps.sessionService
          .sendMessage(
            targetTask,
            `[SUPERVISOR_REQUEST_CHANGES] 监督者纠偏意见：\n${opts.summary}`,
            undefined,
            opts.actor,
            opts.ip,
            opts.userAgent,
          )
          .catch(() => {});
        notifiedSubtaskId = targetTask.id;
      }
    } else if (opts.action === 'pause_task' && !requiresConfirmation) {
      await this.deps.sessionService.interruptTask(task, opts.actor).catch(() => {});
      const children = await db.select().from(tasks).where(eq(tasks.parentTaskId, task.id));
      for (const ch of children) {
        if (ch.status === 'running') {
          await this.deps.sessionService.interruptTask(ch, opts.actor).catch(() => {});
        }
      }
    } else if (opts.action === 'escalate') {
      await this.deps.pushService
        .notifyOwner({
          title: `CC-AGENT · 监督者升级告警 (${task.title})`,
          body: opts.summary.slice(0, 140),
          url: `/?task=${encodeURIComponent(task.id)}`,
          urgent: true,
        })
        .catch(() => {});
    }

    // Re-sync `.agents/task/supervisor.md` with newly added note (FR-SUP-05)
    const digest = await this.buildProgressDigest(task.id).catch(() => null);
    if (digest && task.worktreePath) {
      await this.deps.contextService
        .writeTaskArtifact(task, {
          relPath: 'supervisor.md',
          content: digest.digestMarkdown,
          kind: 'supervisor',
          title: '监督者进度摘要',
        })
        .catch(() => {});
    }

    await recordAudit(db, {
      actor: opts.actor,
      action: `supervisor.${opts.action}`,
      targetType: 'task',
      targetId: task.id,
      detail: {
        noteId,
        targetRole: opts.targetRole ?? null,
        notifiedSubtaskId,
        summary: opts.summary.slice(0, 200),
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        supervisorNoteId: noteId,
        supervisorAction: opts.action,
      }),
    );

    return {
      ok: true,
      noteId,
      taskId: task.id,
      action: opts.action,
      summary: opts.summary,
      targetRole: opts.targetRole ?? null,
      notifiedSubtaskId,
    };
  }

  async getTaskTimeline(taskId: string) {
    const { db } = this.deps;
    const digest = await this.buildProgressDigest(taskId);
    const { rootTask } = digest;

    const [[plan], subtasks, switches, taskApprovals, taskArts, notes] = await Promise.all([
      db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.parentTaskId, taskId)).orderBy(asc(tasks.createdAt)),
      db.select().from(executorSwitches).where(eq(executorSwitches.taskId, taskId)).orderBy(asc(executorSwitches.createdAt)),
      db.select().from(approvals).where(eq(approvals.taskId, taskId)).orderBy(asc(approvals.requestedAt)),
      db.select().from(artifacts).where(eq(artifacts.taskId, taskId)).orderBy(asc(artifacts.createdAt)),
      db.select().from(supervisorNotes).where(eq(supervisorNotes.taskId, taskId)).orderBy(asc(supervisorNotes.createdAt)),
    ]);

    const toIso = (d: Date | string) => (d instanceof Date ? d.toISOString() : String(d));
    const items: TimelineItem[] = [
      {
        id: `tl_task_${rootTask.id}`,
        ts: toIso(rootTask.createdAt),
        kind: 'task',
        tone: 'blue',
        title: `任务创建：${rootTask.title}`,
        detail: `${rootTask.harness}/${rootTask.model}${rootTask.teamTemplateId ? ` · 团队模板 ${rootTask.teamTemplateId}` : ''}`,
      },
    ];

    if (plan) {
      items.push({
        id: `tl_plan_${plan.id}`,
        ts: toIso(plan.updatedAt),
        kind: 'plan',
        tone: plan.status === 'approved' ? 'green' : plan.status === 'rejected' ? 'red' : 'purple',
        title:
          plan.status === 'approved'
            ? '经理计划已确认并派发'
            : plan.status === 'rejected'
              ? '经理计划已退回修改'
              : '经理计划待确认',
        detail: `共 ${digest.totalSteps} 步，已完成 ${digest.completedSteps} 步${plan.feedbackNote ? ` · ${plan.feedbackNote}` : ''}`,
      });
    }

    for (const st of subtasks) {
      items.push({
        id: `tl_sub_${st.id}`,
        ts: toIso(st.createdAt),
        kind: 'subtask',
        tone: st.status === 'completed' || st.status === 'review' ? 'green' : st.status === 'failed' ? 'red' : 'blue',
        title: `子任务 [${st.role ?? 'worker'}] ${st.title}`,
        detail: `${st.harness}/${st.model} · 状态 ${st.status} · 分支 ${st.branchName ?? st.baseBranch}`,
        meta: { subtaskId: st.id, role: st.role, status: st.status },
      });
    }

    for (const sw of switches) {
      items.push({
        id: `tl_sw_${sw.id}`,
        ts: toIso(sw.createdAt),
        kind: 'switch',
        tone: 'amber',
        title: `执行器切换：${sw.fromHarness} → ${sw.toHarness}`,
        detail: sw.reason,
      });
    }

    for (const ap of taskApprovals) {
      items.push({
        id: `tl_apr_${ap.id}`,
        ts: toIso(ap.requestedAt),
        kind: 'approval',
        tone: ap.status === 'allowed' ? 'green' : ap.status === 'denied' ? 'red' : 'amber',
        title: `高危审批 (${ap.status})：${ap.title}`,
        detail: ap.commandText || ap.filePath || ap.category,
      });
    }

    for (const art of taskArts) {
      if (art.kind === 'image') {
        const adopted = (art.metaJson as Record<string, unknown>)?.status === 'adopted';
        items.push({
          id: `tl_img_${art.id}`,
          ts: toIso(art.createdAt),
          kind: 'design',
          tone: adopted ? 'green' : 'purple',
          title: `设计稿 ${art.title}${adopted ? '（已采用）' : ''}`,
          detail: art.filePath || '.agents/task/assets/',
        });
      }
    }

    for (const n of notes) {
      items.push({
        id: `tl_sup_${n.id}`,
        ts: toIso(n.createdAt),
        kind: 'supervisor',
        tone:
          n.action === 'escalate' || n.action === 'pause_task'
            ? 'red'
            : n.action === 'request_changes'
              ? 'amber'
              : n.action === 'approve_milestone'
                ? 'green'
                : 'purple',
        title: `监督者 [${n.action}]${n.targetRole ? ` → ${n.targetRole}` : ''}`,
        detail: n.summary,
      });
    }

    items.sort((a, b) => a.ts.localeCompare(b.ts));

    return {
      taskId: rootTask.id,
      title: rootTask.title,
      status: rootTask.status,
      progress: {
        completedSteps: digest.completedSteps,
        totalSteps: digest.totalSteps,
      },
      sharedQuotaProtection: digest.sharedQuota,
      supervisorMarkdown: digest.digestMarkdown,
      notes: notes.map((n) => ({
        id: n.id,
        action: n.action,
        summary: n.summary,
        targetRole: n.targetRole,
        requiresConfirmation: n.requiresConfirmation,
        confirmed: n.confirmed,
        createdAt: toIso(n.createdAt),
      })),
      items,
    };
  }
}

export function mountSupervisorRoutes(router: Hono<AuthEnv>, supervisorEngine: SupervisorEngine): void {
  router.get('/:id/timeline', async (c) => {
    const id = c.req.param('id');
    try {
      const timeline = await supervisorEngine.getTaskTimeline(id);
      return c.json(timeline);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  router.post('/:id/supervisor/wake', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = wakeSchema.safeParse(await c.req.json().catch(() => ({})));
    const reason = parsed.success ? parsed.data.reason : 'manual';
    try {
      const res = await supervisorEngine.wakeSupervisor(id, reason, '手动触发监督巡检', auth.user.username);
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/:id/supervisor/notes', async (c) => {
    const id = c.req.param('id');
    try {
      const timeline = await supervisorEngine.getTaskTimeline(id);
      return c.json({ items: timeline.notes });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  router.post('/:id/supervisor/notes', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = addNoteSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid supervisor note payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await supervisorEngine.recordAction(id, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
}
