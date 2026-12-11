import crypto from 'node:crypto';
import {
  createWSFrame,
  type HarnessKind,
  type PermissionLevel,
  type WorktreeCreateCommand,
  type WorktreeDiffCommand,
  type WorktreeFilesCommand,
  type WorktreeFinishCommand,
  type WorktreeMode,
  type WorktreeReadFileCommand,
} from '@cc-agent/protocol';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import { hosts, projects, tasks, type ProjectRow, type TaskRow } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import {
  resolveCodexWorktreesDir,
  resolveWorkspaceFileTargets,
} from '../lib/workspaceFilePath.js';
import { readWorkspaceFileWithFallback } from '../skills/routes.js';
import type { TeamService } from '../teams/routes.js';

export type TaskDispatchedHook = (task: TaskRow, project: ProjectRow) => Promise<void> | void;

export interface CreateTaskInput {
  projectId: string;
  title: string;
  description?: string;
  mode?: WorktreeMode;
  baseBranch?: string;
  harness?: HarnessKind;
  channelId?: string | null;
  model?: string;
  effort?: string;
  permissionLevel?: PermissionLevel;
  autoStart?: boolean;
  autoSwitchEnabled?: boolean;
  safeReturnEnabled?: boolean;
  imageBudgetLimit?: number | null;
  parentTaskId?: string | null;
  role?: string | null;
  teamTemplateId?: string | null;
  source?: string;
  sourceRefJson?: Record<string, unknown>;
  approveSetupHash?: string;
  skipSetupScript?: boolean;
  collaborationMode?: 'plan' | 'default';
  actor: string;
  ip?: string;
  userAgent?: string;
}

const ACTIVE_CONCURRENCY_STATUSES = ['running', 'waiting_approval', 'plan_review'] as const;

export class TaskService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private teamService: TeamService | null = null;
  private onTaskDispatched: TaskDispatchedHook | null = null;
  private readonly drainingHosts = new Set<string>();
  private readonly dispatchingTasks = new Set<string>();

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.onHostOnline((hostId) => this.drainConcurrencyQueue(hostId));
  }

  setTeamService(teamService: TeamService): void {
    this.teamService = teamService;
  }

  setOnTaskDispatched(hook: TaskDispatchedHook): void {
    this.onTaskDispatched = hook;
  }

  notifyTaskUpdated(taskId: string, extra?: Record<string, unknown>): void {
    this.hub.broadcastToClients(createWSFrame('task.updated', { taskId, ...(extra ?? {}) }));
  }

  async hasConcurrencyCapacity(hostId: string, projectId: string): Promise<boolean> {
    const [[host], [project]] = await Promise.all([
      this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1),
      this.db.select().from(projects).where(eq(projects.id, projectId)).limit(1),
    ]);

    if (host?.maxConcurrentTasks != null && host.maxConcurrentTasks > 0) {
      const activeOnHost = await this.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.hostId, hostId), inArray(tasks.status, [...ACTIVE_CONCURRENCY_STATUSES])));
      if (activeOnHost.length >= host.maxConcurrentTasks) {
        return false;
      }
    }

    if (project?.maxConcurrentTasks != null && project.maxConcurrentTasks > 0) {
      const activeOnProject = await this.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), inArray(tasks.status, [...ACTIVE_CONCURRENCY_STATUSES])));
      if (activeOnProject.length >= project.maxConcurrentTasks) {
        return false;
      }
    }

    return true;
  }

  async createTask(input: CreateTaskInput): Promise<TaskRow> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!project) {
      throw new Error('Project not found');
    }

    const mode: WorktreeMode = input.mode ?? 'worktree';
    const baseBranch = input.baseBranch?.trim() || project.defaultBranch || 'main';
    const taskId = `t-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;

    // Compute queue order
    const existingQueued = await this.db
      .select({ id: tasks.id, queueOrder: tasks.queueOrder })
      .from(tasks)
      .where(and(eq(tasks.hostId, project.hostId), eq(tasks.status, 'queued')));
    const nextOrder = existingQueued.reduce((m, r) => Math.max(m, r.queueOrder), 0) + 1;

    const hostOnline = this.hub.isHostOnline(project.hostId);

    // Resolve role-based executor when teamTemplateId is supplied without explicit harness override (FR-ROLE-03)
    let resolvedHarness: HarnessKind = input.harness ?? 'codex';
    let resolvedChannelId: string | null = input.channelId?.trim() ? input.channelId.trim() : null;
    let resolvedModel = input.model ?? 'gpt-6.2-sol';
    let resolvedEffort = input.effort ?? 'xhigh';
    let resolvedPermission: PermissionLevel = input.permissionLevel ?? 'auto_in_worktree';
    const effectiveRole = input.role ?? (input.teamTemplateId ? 'orchestrator' : null);

    if (input.teamTemplateId && !input.harness && !resolvedChannelId && this.teamService && effectiveRole) {
      const resolved = await this.teamService.resolveRoleExecutor(
        project.hostId,
        input.teamTemplateId,
        effectiveRole,
      );
      resolvedHarness = resolved.harness;
      resolvedChannelId = resolved.channelId ?? null;
      resolvedModel = input.model ?? resolved.model;
      resolvedEffort = input.effort ?? resolved.effort;
      resolvedPermission = input.permissionLevel ?? resolved.permissionLevel;
    }

    if (resolvedChannelId && hostOnline && !this.hub.hasHostCapability(project.hostId, 'channels.custom')) {
      throw new Error(
        '目标宿主机 cc-host 版本过旧（缺少 channels.custom 能力），请升级宿主机 cc-host 至 v0.4.0+，以防静默回退扣取官方订阅额度',
      );
    }

    // Guard against drainConcurrencyQueue double-dispatching this task while worktree/session init is in flight
    this.dispatchingTasks.add(taskId);
    try {
      await this.db.insert(tasks).values({
        id: taskId,
        projectId: project.id,
        hostId: project.hostId,
        title: input.title,
        description: input.description ?? '',
        status: 'queued',
        mode,
        baseBranch,
        harness: resolvedHarness,
        channelId: resolvedChannelId,
        model: resolvedModel,
        effort: resolvedEffort,
        permissionLevel: resolvedPermission,
        queueOrder: nextOrder,
        queuedOffline: !hostOnline,
        autoSwitchEnabled: Boolean(input.autoSwitchEnabled),
        safeReturnEnabled: Boolean(input.safeReturnEnabled),
        imageBudgetLimit: input.imageBudgetLimit ?? null,
        parentTaskId: input.parentTaskId ?? null,
        role: effectiveRole,
        teamTemplateId: input.teamTemplateId ?? null,
        source: input.source ?? 'manual',
        sourceRefJson: {
          ...(input.sourceRefJson ?? {}),
          ...(input.collaborationMode ? { collaborationMode: input.collaborationMode } : {}),
        },
      });

      await recordAudit(this.db, {
        actor: input.actor,
        action: hostOnline ? 'task.created' : 'task.queued_offline',
        targetType: 'task',
        targetId: taskId,
        detail: {
          projectId: project.id,
          hostId: project.hostId,
          harness: resolvedHarness,
          channelId: resolvedChannelId,
          mode,
          role: effectiveRole,
          teamTemplateId: input.teamTemplateId ?? null,
          parentTaskId: input.parentTaskId ?? null,
          queuedOffline: !hostOnline,
        },
        ip: input.ip,
        userAgent: input.userAgent,
      });

      const [created] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!hostOnline) {
        this.hub.broadcastToClients(createWSFrame('task.updated', { taskId, status: 'queued', queuedOffline: true }));
        return created;
      }

      // Optional concurrency slot guard (FR-ORC-07, default null = unlimited per D34)
      const hasSlot = await this.hasConcurrencyCapacity(project.hostId, project.id);
      if (!hasSlot) {
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId, status: 'queued', queuedOffline: false, reason: 'concurrency_limit' }),
        );
        queueMicrotask(() => {
          void this.drainConcurrencyQueue(project.hostId).catch(() => {});
        });
        return created;
      }

      return await this.dispatchTask(created, project, input.autoStart !== false, {
        approveSetupHash: input.approveSetupHash,
        skipSetupScript: input.skipSetupScript,
      });
    } finally {
      this.dispatchingTasks.delete(taskId);
    }
  }

  async dispatchTask(
    task: TaskRow,
    project: ProjectRow,
    autoStartSession = true,
    worktreeOpts?: { approveSetupHash?: string; skipSetupScript?: boolean },
  ): Promise<TaskRow> {
    const wtRes = await this.hub.requestHost<{
      worktreePath: string;
      branchName: string;
      baseBranch: string;
      mode: string;
    }>(
      task.hostId,
      createWSFrame<WorktreeCreateCommand>('git.worktree.create', {
        taskId: task.id,
        repoPath: project.repoPath,
        baseBranch: task.baseBranch,
        mode: (task.mode as WorktreeMode) || 'worktree',
        ...(worktreeOpts?.approveSetupHash ? { approveSetupHash: worktreeOpts.approveSetupHash } : {}),
        ...(worktreeOpts?.skipSetupScript ? { skipSetupScript: true } : {}),
      }),
    );

    const now = new Date();
    const shouldStart = autoStartSession && Boolean(this.onTaskDispatched) && task.description.trim() !== '';
    const nextStatus = shouldStart ? 'running' : 'review';
    await this.db
      .update(tasks)
      .set({
        worktreePath: wtRes.worktreePath,
        branchName: wtRes.branchName,
        baseBranch: wtRes.baseBranch,
        status: nextStatus,
        queuedOffline: false,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id));

    const [updated] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: updated.id,
        status: updated.status,
        branchName: updated.branchName,
        worktreePath: updated.worktreePath,
      }),
    );

    if (autoStartSession && this.onTaskDispatched) {
      try {
        await Promise.resolve(this.onTaskDispatched(updated, project));
      } catch {
        const [failedRow] = await this.db
          .update(tasks)
          .set({ status: 'failed', updatedAt: new Date() })
          .where(eq(tasks.id, updated.id))
          .returning();
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: updated.id,
            status: 'failed',
          }),
        );
        if (failedRow) return failedRow;
      }
    }

    return updated;
  }

  /**
   * Automatically drains offline-queued & concurrency-slot-queued tasks in FIFO queueOrder
   * whenever the host reconnects or an active slot frees up (FR-OFF-02, FR-ORC-07).
   */
  async drainConcurrencyQueue(hostId: string): Promise<void> {
    if (this.drainingHosts.has(hostId)) return;
    if (!this.hub.isHostOnline(hostId)) return;
    this.drainingHosts.add(hostId);
    try {
      const queued = await this.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.hostId, hostId), eq(tasks.status, 'queued')))
        .orderBy(asc(tasks.queueOrder), asc(tasks.createdAt));

      for (const t of queued) {
        if (!this.hub.isHostOnline(hostId)) break;
        if (this.dispatchingTasks.has(t.id)) continue;
        const [proj] = await this.db.select().from(projects).where(eq(projects.id, t.projectId)).limit(1);
        if (!proj) continue;
        const hasSlot = await this.hasConcurrencyCapacity(hostId, proj.id);
        if (!hasSlot) continue;
        this.dispatchingTasks.add(t.id);
        try {
          await this.dispatchTask(t, proj, true);
        } catch (err) {
          await this.db
            .update(tasks)
            .set({ status: 'failed', updatedAt: new Date() })
            .where(eq(tasks.id, t.id));
          await recordAudit(this.db, {
            actor: 'system',
            action: 'task.dispatch.failed',
            targetType: 'task',
            targetId: t.id,
            detail: { error: (err as Error).message },
          });
        } finally {
          this.dispatchingTasks.delete(t.id);
        }
      }
    } finally {
      this.drainingHosts.delete(hostId);
    }
  }

  async drainOfflineQueue(hostId: string): Promise<void> {
    return this.drainConcurrencyQueue(hostId);
  }

  async getTaskDiff(taskId: string) {
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) throw new Error('Task not found');
    return this.getDiff(task);
  }

  async reorderQueue(taskIds: string[]): Promise<void> {
    for (let i = 0; i < taskIds.length; i++) {
      await this.db
        .update(tasks)
        .set({ queueOrder: i + 1, updatedAt: new Date() })
        .where(eq(tasks.id, taskIds[i]));
    }
  }

  async getDiff(task: TaskRow) {
    if (!task.worktreePath) {
      return { files: [], totalAdditions: 0, totalDeletions: 0 };
    }
    return this.hub.requestHost<{
      files: unknown[];
      totalAdditions: number;
      totalDeletions: number;
    }>(
      task.hostId,
      createWSFrame<WorktreeDiffCommand>('git.worktree.diff', {
        worktreePath: task.worktreePath,
        baseBranch: task.baseBranch,
      }),
    );
  }

  async listFiles(task: TaskRow, subPath?: string) {
    if (!task.worktreePath) return [];
    return this.hub.requestHost<unknown[]>(
      task.hostId,
      createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
        worktreePath: task.worktreePath,
        subPath,
      }),
    );
  }

  async readFile(task: TaskRow, requestedPath: string) {
    const [hostRow] = await this.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, task.hostId))
      .limit(1);
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const hostProjects = await this.db
      .select()
      .from(projects)
      .where(eq(projects.hostId, task.hostId));
    const taskProject = hostProjects.find((p) => p.id === task.projectId);

    const relativeRoots = [task.worktreePath, taskProject?.repoPath];
    const allowedAbsoluteRoots = [
      ...hostProjects.map((p) => p.repoPath),
      hostRow?.cloneRoot,
      resolveCodexWorktreesDir(hostRow?.clisJson, isWin),
    ];

    if (!task.worktreePath && !taskProject?.repoPath) {
      throw new Error('Task worktree is not initialized yet');
    }

    const resolved = resolveWorkspaceFileTargets(requestedPath, {
      relativeRoots,
      allowedAbsoluteRoots,
      isWin,
    });
    if (resolved.attempts.length === 0) {
      throw new Error('Task worktree is not initialized yet');
    }

    return readWorkspaceFileWithFallback({
      hub: this.hub,
      hostId: task.hostId,
      requestedPath,
      attempts: resolved.attempts,
      allowSearchFallback: !resolved.isAbsolute,
      isWin,
    });
  }

  async finishTask(
    task: TaskRow,
    action: 'commit' | 'merge' | 'discard',
    commitMessage: string | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
  ) {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project || !task.worktreePath || !task.branchName) {
      throw new Error('Task worktree is not initialized');
    }

    const res = await this.hub.requestHost<Record<string, unknown>>(
      task.hostId,
      createWSFrame<WorktreeFinishCommand>('git.worktree.finish', {
        repoPath: project.repoPath,
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        baseBranch: task.baseBranch,
        action,
        commitMessage,
      }),
    );

    const nextStatus = action === 'discard' ? 'cancelled' : action === 'merge' ? 'completed' : task.status;
    await this.db
      .update(tasks)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

    await recordAudit(this.db, {
      actor,
      action: `task.finish.${action}`,
      targetType: 'task',
      targetId: task.id,
      detail: res,
      ip,
      userAgent,
    });

    this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: task.id, status: nextStatus }));
    if (nextStatus === 'completed' || nextStatus === 'cancelled') {
      void this.drainConcurrencyQueue(task.hostId).catch(() => {});
    }
    return { ok: true, status: nextStatus, result: res };
  }
}
