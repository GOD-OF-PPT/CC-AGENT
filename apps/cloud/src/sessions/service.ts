import crypto from 'node:crypto';
import {
  createWSFrame,
  type AttachmentPayload,
  type HarnessKind,
  type PermissionLevel,
  type SequencedEventEnvelope,
  type SessionInterruptCommand,
  type SessionSendCommand,
  type SessionStartCommand,
} from '@cc-agent/protocol';
import { desc, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import { hostEvents, projects, sessions, tasks, type ProjectRow, type SessionRow, type TaskRow } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';

export class SessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
  }

  async startSessionForTask(
    task: TaskRow,
    project: ProjectRow,
    opts: {
      harness?: HarnessKind;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      initialPrompt?: string;
      attachments?: AttachmentPayload[];
      resumeThreadId?: string;
      parentSessionId?: string;
      handoffSummary?: string;
    } = {},
  ): Promise<SessionRow> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }

    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const harness = (opts.harness ?? task.harness) as HarnessKind;
    const model = opts.model ?? task.model;
    const effort = opts.effort ?? task.effort;
    const permissionLevel = (opts.permissionLevel ?? task.permissionLevel) as PermissionLevel;

    await this.db.insert(sessions).values({
      id: sessionId,
      taskId: task.id,
      hostId: task.hostId,
      harness,
      model,
      effort,
      permissionLevel,
      externalThreadId: opts.resumeThreadId ?? null,
      status: 'starting',
      parentSessionId: opts.parentSessionId ?? null,
      handoffSummary: opts.handoffSummary ?? null,
    });

    // Persist initial user prompt into host_events (negative/virtual seq? No — use a client event record or emit directly)
    const prompt = opts.initialPrompt ?? task.description;
    if (prompt && prompt.trim() !== '') {
      await this.recordUserMessageEvent(task.hostId, task.id, sessionId, prompt);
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

    await this.recordUserMessageEvent(task.hostId, task.id, latest.id, prompt);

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

  private async recordUserMessageEvent(
    hostId: string,
    taskId: string,
    sessionId: string,
    text: string,
  ): Promise<void> {
    // Use negative monotonic timestamp-based seq so user messages never collide with positive host seqs
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    await this.db.insert(hostEvents).values({
      id: `uev_${crypto.randomUUID().replace(/-/g, '')}`,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'message',
      payloadJson: { role: 'user', text },
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        seq: virtualSeq,
        hostId,
        sessionId,
        taskId,
        eventType: 'message',
        ts: new Date().toISOString(),
        payload: { role: 'user', text },
      }),
    );
  }

  private async handleHostEvent(_hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (!env.sessionId && !env.taskId) return;
    const payload = (env.payload ?? {}) as Record<string, unknown>;

    if (env.eventType === 'status') {
      const extThread = typeof payload.externalThreadId === 'string' ? payload.externalThreadId : undefined;
      const statusStr = typeof payload.status === 'string' ? payload.status : undefined;

      if (env.sessionId && (extThread || statusStr)) {
        const upd: Record<string, unknown> = {};
        if (extThread) upd.externalThreadId = extThread;
        if (statusStr === 'idle') upd.status = 'idle';
        if (Object.keys(upd).length > 0) {
          await this.db.update(sessions).set(upd).where(eq(sessions.id, env.sessionId));
        }
      }

      if (env.taskId && statusStr === 'idle') {
        await this.db
          .update(tasks)
          .set({ status: 'review', updatedAt: new Date() })
          .where(eq(tasks.id, env.taskId));
        this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: env.taskId, status: 'review' }));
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
