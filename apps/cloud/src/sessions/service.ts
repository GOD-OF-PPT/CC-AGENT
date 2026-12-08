import crypto from 'node:crypto';
import {
  createWSFrame,
  type AttachmentPayload,
  type HarnessKind,
  type PermissionLevel,
  type SequencedEventEnvelope,
  type SessionInterruptCommand,
  type SessionSendCommand,
  type SessionSetModelCommand,
  type SessionSetPermissionCommand,
  type SessionStartCommand,
  type WriteHandoffCommand,
} from '@cc-agent/protocol';
import { asc, desc, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  artifacts,
  executorSwitches,
  hostEvents,
  projects,
  sessions,
  tasks,
  type ProjectRow,
  type SessionRow,
  type TaskRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { TaskService } from '../tasks/service.js';

export type TaskTurnSettledListener = (info: {
  hostId: string;
  taskId: string;
  sessionId?: string;
  sessionRole?: string | null;
  status: 'idle' | 'failed';
}) => Promise<void> | void;

export class SessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly turnSettledListeners: TaskTurnSettledListener[] = [];

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
  }

  onTaskTurnSettled(listener: TaskTurnSettledListener): void {
    this.turnSettledListeners.push(listener);
  }

  async startSessionForTask(
    task: TaskRow,
    project: ProjectRow,
    opts: {
      sessionId?: string;
      harness?: HarnessKind;
      role?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      initialPrompt?: string;
      attachments?: AttachmentPayload[];
      resumeThreadId?: string;
      parentSessionId?: string;
      handoffSummary?: string;
      preserveTaskStatus?: boolean;
    } = {},
  ): Promise<SessionRow> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }

    const sessionId = opts.sessionId ?? `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const harness = (opts.harness ?? task.harness) as HarnessKind;
    const role = opts.role !== undefined ? opts.role : (task.role ?? null);
    const model = opts.model ?? task.model;
    const effort = opts.effort ?? task.effort;
    const permissionLevel = (opts.permissionLevel ?? task.permissionLevel) as PermissionLevel;

    await this.db.insert(sessions).values({
      id: sessionId,
      taskId: task.id,
      hostId: task.hostId,
      harness,
      role,
      model,
      effort,
      permissionLevel,
      externalThreadId: opts.resumeThreadId ?? null,
      status: 'starting',
      parentSessionId: opts.parentSessionId ?? null,
      handoffSummary: opts.handoffSummary ?? null,
    });

    // Persist initial user prompt (including image/file attachment previews) into host_events
    const prompt = opts.initialPrompt ?? task.description;
    if ((prompt && prompt.trim() !== '') || (opts.attachments && opts.attachments.length > 0)) {
      await this.recordUserMessageEvent(
        task.hostId,
        task.id,
        sessionId,
        prompt || '（附件消息）',
        opts.attachments,
      );
    }

    try {
      const resp = await this.hub.requestHost<{
        sessionId: string;
        externalThreadId?: string;
      }>(
        task.hostId,
        createWSFrame<SessionStartCommand>('session.start', {
          sessionId,
          taskId: task.id,
          harness,
          worktreePath: task.worktreePath,
          model,
          effort,
          permissionLevel,
          safeCommands: project.safeCommandsJson ?? [],
          resumeThreadId: opts.resumeThreadId,
          initialPrompt: prompt || undefined,
          attachments: opts.attachments,
        }),
        45_000,
      );

      await this.db
        .update(sessions)
        .set({
          externalThreadId: resp.externalThreadId || opts.resumeThreadId || null,
          status: prompt ? 'running' : 'idle',
        })
        .where(eq(sessions.id, sessionId));

      if (!opts.preserveTaskStatus && role !== 'supervisor') {
        await this.db
          .update(tasks)
          .set({
            harness,
            model,
            effort,
            permissionLevel,
            status: prompt ? 'running' : 'review',
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id));
      }
    } catch (err) {
      await this.db
        .update(sessions)
        .set({ status: 'failed', endedAt: new Date() })
        .where(eq(sessions.id, sessionId));
      throw err;
    }

    const [row] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    return row;
  }

  async sendMessage(
    task: TaskRow,
    prompt: string,
    attachments: AttachmentPayload[] | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ sessionId: string }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const latest = await this.getLatestSession(task.id);
    if (!latest || latest.status === 'failed' || latest.status === 'completed') {
      const created = await this.startSessionForTask(task, project, {
        initialPrompt: prompt,
        attachments,
        resumeThreadId: latest?.externalThreadId ?? undefined,
        parentSessionId: latest?.id,
      });
      return { sessionId: created.id };
    }

    await this.recordUserMessageEvent(task.hostId, task.id, latest.id, prompt, attachments);

    try {
      await this.hub.requestHost(
        task.hostId,
        createWSFrame<SessionSendCommand>('session.send', {
          sessionId: latest.id,
          taskId: task.id,
          prompt,
          attachments,
        }),
        30_000,
      );
    } catch {
      // Session process may have exited after Host restart -> stateless resume (FR-HOST-04 / D39)
      const resumed = await this.startSessionForTask(task, project, {
        initialPrompt: prompt,
        attachments,
        resumeThreadId: latest.externalThreadId ?? undefined,
        parentSessionId: latest.id,
      });
      return { sessionId: resumed.id };
    }

    await this.db
      .update(tasks)
      .set({ status: 'running', updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

    await recordAudit(this.db, {
      actor,
      action: 'session.message.sent',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id, length: prompt.length, attachments: attachments?.length ?? 0 },
      ip,
      userAgent,
    });

    return { sessionId: latest.id };
  }

  async interruptTask(task: TaskRow, actor: string): Promise<void> {
    const latest = await this.getLatestSession(task.id);
    if (!latest) return;

    await this.hub
      .requestHost(
        task.hostId,
        createWSFrame<SessionInterruptCommand>('session.interrupt', {
          sessionId: latest.id,
          taskId: task.id,
        }),
        10_000,
      )
      .catch(() => {});

    await this.db
      .update(sessions)
      .set({ status: 'interrupted' })
      .where(eq(sessions.id, latest.id));
    await this.db
      .update(tasks)
      .set({ status: 'review', updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

    await recordAudit(this.db, {
      actor,
      action: 'session.interrupted',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id },
    });
  }

  async getLatestSession(taskId: string): Promise<SessionRow | null> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Persist live model / effort / permission changes to the active session row and
   * forward `session.set_model` / `session.set_permission` over WSS to the running Host adapter.
   */
  async applyLiveSettings(
    task: TaskRow,
    patch: { model?: string; effort?: string; permissionLevel?: PermissionLevel },
  ): Promise<{ forwarded: boolean }> {
    const latest = await this.getLatestSession(task.id);
    if (!latest) return { forwarded: false };

    const sesUpd: Record<string, unknown> = {};
    if (patch.model) sesUpd.model = patch.model;
    if (patch.effort) sesUpd.effort = patch.effort;
    if (patch.permissionLevel) sesUpd.permissionLevel = patch.permissionLevel;
    if (Object.keys(sesUpd).length > 0) {
      await this.db.update(sessions).set(sesUpd).where(eq(sessions.id, latest.id));
    }

    const isLive =
      this.hub.isHostOnline(task.hostId) &&
      (latest.status === 'running' || latest.status === 'idle' || latest.status === 'starting');
    if (!isLive) return { forwarded: false };

    let forwarded = false;
    if (patch.model || patch.effort) {
      try {
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionSetModelCommand>('session.set_model', {
            sessionId: latest.id,
            taskId: task.id,
            model: patch.model ?? latest.model,
            effort: patch.effort ?? latest.effort,
          }),
          5_000,
        );
        forwarded = true;
      } catch {
        // Legacy host or exited process will pick up DB values on next stateless resume
      }
    }
    if (patch.permissionLevel) {
      try {
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionSetPermissionCommand>('session.set_permission', {
            sessionId: latest.id,
            taskId: task.id,
            permissionLevel: patch.permissionLevel,
          }),
          5_000,
        );
        forwarded = true;
      } catch {
        // Ignore on legacy host or exited process
      }
    }
    return { forwarded };
  }

  /**
   * One-click cross-executor handoff inside the SAME worktree (FR-QUO-04, FR-QUO-08).
   * Synthesizes `.agents/task/handoff.md` from Cloud persisted events + live git diff
   * so switching succeeds even when the source harness is completely rate-limited.
   */
  async switchExecutor(
    task: TaskRow,
    taskService: TaskService,
    opts: {
      targetHarness: HarnessKind;
      targetModel?: string;
      targetEffort?: string;
      reason?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ sessionId: string; handoffPath: string; handoffMarkdown: string }> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const prevSession = await this.getLatestSession(task.id);
    if (prevSession) {
      await this.interruptTask(task, opts.actor);
    }

    // Gather recent persisted conversation & live worktree diff summary
    const [recentEvents, diffSummary] = await Promise.all([
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt)),
      taskService.getDiff(task).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
    ]);

    const recentMsgLines: string[] = [];
    for (const ev of recentEvents.slice(-20)) {
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message' && typeof p.text === 'string') {
        const who = p.role === 'user' ? 'User' : task.harness;
        recentMsgLines.push(`- **${who}**: ${p.text.slice(0, 400)}`);
      }
    }

    const changedFiles = Array.isArray(diffSummary.files)
      ? diffSummary.files.map((f) => {
          const obj = f as { path?: string; additions?: number; deletions?: number };
          return `- \`${obj.path ?? 'unknown'}\` (+${obj.additions ?? 0} / -${obj.deletions ?? 0})`;
        })
      : [];

    const reason = opts.reason?.trim() || 'Manual or quota-triggered cross-executor switch';
    const handoffMarkdown = [
      `# CC-AGENT Cross-Executor Handoff (${task.id})`,
      '',
      `- **Task**: ${task.title}`,
      `- **From**: ${task.harness} (${task.model}) → **To**: ${opts.targetHarness} (${opts.targetModel || 'default'})`,
      `- **Reason**: ${reason}`,
      `- **Branch / Worktree**: \`${task.branchName ?? task.baseBranch}\` (\`${task.worktreePath}\`)`,
      '',
      '## Original Goal',
      task.description || task.title,
      '',
      '## Current Worktree Diff Summary',
      changedFiles.length > 0 ? changedFiles.join('\n') : '- (No uncommitted diffs yet)',
      '',
      '## Recent Context Summary',
      recentMsgLines.length > 0 ? recentMsgLines.join('\n') : '- (First turn handoff)',
      '',
      '## Instructions for Incoming Agent',
      'Inspect the current worktree state and continue completing the goal above without repeating already-finished changes.',
      '',
    ].join('\n');

    const writeRes = await this.hub.requestHost<{ path: string }>(
      task.hostId,
      createWSFrame<WriteHandoffCommand>('git.write_handoff', {
        worktreePath: task.worktreePath,
        content: handoffMarkdown,
      }),
    );

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini4-carbon', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    const nextModel = opts.targetModel?.trim() || defaultModels[opts.targetHarness].model;
    const nextEffort = opts.targetEffort?.trim() || defaultModels[opts.targetHarness].effort;

    const handoffPrompt = `你正在接手任务 ${task.id}（由 ${task.harness} 切换至 ${opts.targetHarness}，沿用同一 worktree）。请先阅读 \`.agents/task/handoff.md\` 了解上下文与当前改动，并继续完成任务：${task.title}`;

    const newSession = await this.startSessionForTask(task, project, {
      harness: opts.targetHarness,
      model: nextModel,
      effort: nextEffort,
      initialPrompt: handoffPrompt,
      parentSessionId: prevSession?.id,
      handoffSummary: handoffMarkdown,
    });

    const swId = `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(executorSwitches).values({
      id: swId,
      taskId: task.id,
      fromSessionId: prevSession?.id ?? null,
      toSessionId: newSession.id,
      fromHarness: task.harness,
      toHarness: opts.targetHarness,
      reason,
      handoffMarkdown,
    });

    await this.db.insert(artifacts).values({
      id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      taskId: task.id,
      sessionId: newSession.id,
      kind: 'handoff',
      title: `交接摘要 (${task.harness} → ${opts.targetHarness})`,
      filePath: '.agents/task/handoff.md',
      mimeType: 'text/markdown',
      contentText: handoffMarkdown,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.executor.switched',
      targetType: 'task',
      targetId: task.id,
      detail: {
        fromHarness: task.harness,
        toHarness: opts.targetHarness,
        toModel: nextModel,
        reason,
        handoffPath: writeRes.path,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        harness: opts.targetHarness,
        model: nextModel,
        switchedFrom: task.harness,
      }),
    );

    return {
      sessionId: newSession.id,
      handoffPath: writeRes.path,
      handoffMarkdown,
    };
  }

  private async recordUserMessageEvent(
    hostId: string,
    taskId: string,
    sessionId: string,
    text: string,
    attachments?: AttachmentPayload[],
  ): Promise<void> {
    // Use negative monotonic timestamp-based seq so user messages never collide with positive host seqs
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const savedAttachments =
      Array.isArray(attachments) && attachments.length > 0
        ? attachments.slice(0, 8).map((att) => {
            const isImg = att.mimeType.toLowerCase().startsWith('image/');
            if (isImg && att.dataBase64 && att.dataBase64.length <= 5_500_000) {
              return {
                name: att.name,
                mimeType: att.mimeType,
                dataUrl: `data:${att.mimeType};base64,${att.dataBase64}`,
              };
            }
            return {
              name: att.name,
              mimeType: att.mimeType,
            };
          })
        : undefined;

    const payload: Record<string, unknown> = {
      role: 'user',
      text,
      ...(savedAttachments ? { attachments: savedAttachments } : {}),
    };

    await this.db.insert(hostEvents).values({
      id: `uev_${crypto.randomUUID().replace(/-/g, '')}`,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'message',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        seq: virtualSeq,
        hostId,
        sessionId,
        taskId,
        eventType: 'message',
        ts: new Date().toISOString(),
        payload,
      }),
    );
  }

  private async handleHostEvent(hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (!env.sessionId && !env.taskId) return;
    const payload = (env.payload ?? {}) as Record<string, unknown>;

    if (env.eventType === 'status') {
      const extThread = typeof payload.externalThreadId === 'string' ? payload.externalThreadId : undefined;
      const statusStr = typeof payload.status === 'string' ? payload.status : undefined;

      let sessionRole: string | null = null;
      if (env.sessionId) {
        const [sesRow] = await this.db
          .select({ role: sessions.role })
          .from(sessions)
          .where(eq(sessions.id, env.sessionId))
          .limit(1);
        sessionRole = sesRow?.role ?? null;
      }

      if (env.sessionId && (extThread || statusStr)) {
        const upd: Record<string, unknown> = {};
        if (extThread) upd.externalThreadId = extThread;
        if (statusStr === 'idle') upd.status = 'idle';
        if (statusStr === 'failed') upd.status = 'failed';
        if (Object.keys(upd).length > 0) {
          await this.db.update(sessions).set(upd).where(eq(sessions.id, env.sessionId));
        }
      }

      if (env.taskId && (statusStr === 'idle' || statusStr === 'failed')) {
        // Never overwrite task status when an independent read-only supervisor session finishes,
        // or if the task has already transitioned to plan_review / completed / cancelled.
        if (sessionRole !== 'supervisor') {
          const [currentTask] = await this.db
            .select({ status: tasks.status })
            .from(tasks)
            .where(eq(tasks.id, env.taskId))
            .limit(1);
          const nextStatus = statusStr === 'failed' ? 'failed' : 'review';
          if (
            currentTask &&
            currentTask.status !== 'plan_review' &&
            currentTask.status !== 'completed' &&
            currentTask.status !== 'cancelled'
          ) {
            await this.db
              .update(tasks)
              .set({ status: nextStatus, updatedAt: new Date() })
              .where(eq(tasks.id, env.taskId));
            this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: env.taskId, status: nextStatus }));
          }
        }

        for (const listener of this.turnSettledListeners) {
          void Promise.resolve(
            listener({
              hostId,
              taskId: env.taskId,
              sessionId: env.sessionId,
              sessionRole,
              status: statusStr === 'failed' ? 'failed' : 'idle',
            }),
          ).catch(() => {});
        }
      }
    }

    if (env.eventType === 'usage' && env.sessionId) {
      await this.db
        .update(sessions)
        .set({ tokenUsageJson: payload })
        .where(eq(sessions.id, env.sessionId));
    }
  }
}
