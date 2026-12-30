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
  type WorktreeVerifyCommand,
} from '@cc-agent/protocol';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import { hostEvents, hosts, projects, tasks, type ProjectRow, type TaskRow } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import { resolveInheritedPermissionLevel } from '../lib/defaultPermission.js';
import {
  inferHostUserHomeDir,
  resolveCliGeneratedMediaDirs,
  resolveCodexWorktreesDir,
  resolveWorkspaceFileTargets,
} from '../lib/workspaceFilePath.js';
import type { TaskGoalContract } from '../goals/types.js';
import { readWorkspaceFileWithFallback } from '../skills/routes.js';
import type { TeamService } from '../teams/routes.js';

export type TaskDispatchedHook = (task: TaskRow, project: ProjectRow) => Promise<void> | void;

const WINDOWS_DETACH_JUNCTIONS_JS = [
  'const fs = require("fs");',
  'const path = require("path");',
  'const cp = require("child_process");',
  'function isTracked(p) {',
  '  try { cp.execFileSync("git", ["ls-files", "--error-unmatch", p], { stdio: "ignore" }); return true; } catch { return false; }',
  '}',
  'function detach(p) {',
  '  try { fs.rmdirSync(p); } catch { try { fs.unlinkSync(p); } catch {} }',
  '  try { if (fs.lstatSync(p).isSymbolicLink()) process.exit(2); } catch {}',
  '}',
  'function walk(dir, depth, inNm) {',
  '  if (depth <= 0) return;',
  '  let entries; try { entries = fs.readdirSync(dir); } catch { return; }',
  '  for (const name of entries) {',
  '    if (name === ".git") continue;',
  '    const full = path.join(dir, name);',
  '    const nextNm = inNm || name === "node_modules";',
  '    let st; try { st = fs.lstatSync(full); } catch { continue; }',
  '    if (st.isSymbolicLink()) { if (nextNm || !isTracked(full)) detach(full); continue; }',
  '    if (st.isDirectory()) walk(full, depth - 1, nextNm);',
  '  }',
  '}',
  'walk(".", 8, false);',
].join('\n');

function buildZeroQuoteWindowsDetachVerifyCmd(rawJs: string): string {
  let padded = rawJs;
  while (Buffer.byteLength(padded, 'utf8') % 3 !== 0) {
    padded += ' ';
  }
  const b64 = Buffer.from(padded, 'utf8').toString('base64');
  return `node -e eval(Buffer.from('${b64}','base64').toString())`;
}

/**
 * Single-line, zero-double-quote, zero-space-argument, unpadded-base64 Node script
 * accepted by `cc-host` `VerifyWorktreeCommand` (v0.4.19–v0.4.29) via Go's
 * `exec.Command("cmd", "/c", trimmed)` without `syscall.EscapeArg` `\"` quote corruption.
 * Detaches untracked `node_modules` and `sharedDirectories` NTFS directory junctions /
 * symlinks inside a worktree WITHOUT traversing into targets or removing git-tracked
 * symlinks, preventing `git worktree remove --force` on `cc-host < 0.4.30` from wiping
 * main-repo `node_modules` or pnpm workspace packages (e.g. `packages/protocol`).
 * Exits with code 2 if any targeted junction remains attached so callers can fail closed.
 */
export const WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD =
  buildZeroQuoteWindowsDetachVerifyCmd(WINDOWS_DETACH_JUNCTIONS_JS);

export function isHostVersionBelow(current: string | null | undefined, target: string): boolean {
  const parse = (raw: string | null | undefined): [number, number, number] => {
    const parts = String(raw ?? '')
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .slice(0, 3)
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      });
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };
  const a = parse(current);
  const b = parse(target);
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return false;
}

function normalizeComparablePath(p: string): string {
  const normalized = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

export interface CreateTaskInput {
  projectId?: string | null;
  hostId?: string | null;
  title?: string;
  description?: string;
  chatOnly?: boolean;
  mode?: WorktreeMode;
  baseBranch?: string;
  harness?: HarnessKind;
  channelId?: string | null;
  model?: string;
  effort?: string;
  permissionLevel?: PermissionLevel;
  autoStart?: boolean;
  asyncStart?: boolean;
  autoSwitchEnabled?: boolean;
  safeReturnEnabled?: boolean;
  watchdogEnabled?: boolean;
  goalJson?: TaskGoalContract | null;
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

export const SCRATCH_CHAT_PROJECT_PREFIX = 'proj_chat_';

export function isNotGitRepoError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /not a git repository|is not a git repository|not inside a work tree/i.test(msg);
}

function parentDirOfHostPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  // Windows drive root (e.g. E: or E:/)
  if (/^[a-zA-Z]:$/.test(trimmed)) return `${trimmed}/`;
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx <= 0) return null;
  const parent = trimmed.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}/`;
  return parent;
}

function deriveDefaultTaskTitle(
  explicitTitle: string | undefined,
  description: string | undefined,
  isFreeChat: boolean,
): string {
  const cleanTitle = explicitTitle?.trim();
  if (cleanTitle) return cleanTitle.slice(0, 200);
  const firstLine = (description ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) return firstLine.slice(0, 48);
  return isFreeChat ? '自由对话' : '新会话';
}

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

  /**
   * Resolves or creates a lightweight per-host scratch workspace project so users
   * can launch instant free-form chat sessions without binding to a Git repository
   * or deciding on a concrete project upfront.
   */
  async resolveOrCreateChatProject(preferredHostId?: string | null): Promise<ProjectRow> {
    const activeHosts = await this.db
      .select()
      .from(hosts)
      .where(isNull(hosts.revokedAt))
      .orderBy(asc(hosts.createdAt));

    if (activeHosts.length === 0) {
      throw new Error('暂无已配对的宿主机，请先在「设置」中配对一台在线主机后再开启对话。');
    }

    const host =
      (preferredHostId ? activeHosts.find((h) => h.id === preferredHostId) : undefined) ??
      activeHosts.find((h) => this.hub.isHostOnline(h.id)) ??
      activeHosts[0]!;

    const scratchId = `${SCRATCH_CHAT_PROJECT_PREFIX}${host.id}`;
    const [existing] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, scratchId))
      .limit(1);
    if (existing) {
      return existing;
    }

    const hostProjects = await this.db
      .select()
      .from(projects)
      .where(eq(projects.hostId, host.id))
      .orderBy(asc(projects.createdAt));
    const firstRealProj = hostProjects.find((p) => !p.id.startsWith(SCRATCH_CHAT_PROJECT_PREFIX));

    const repoPath =
      host.cloneRoot?.trim() ||
      (firstRealProj ? parentDirOfHostPath(firstRealProj.repoPath) : null) ||
      firstRealProj?.repoPath?.trim() ||
      '.';

    await this.db
      .insert(projects)
      .values({
        id: scratchId,
        hostId: host.id,
        name: '自由对话',
        repoPath,
        defaultBranch: 'main',
      })
      .onConflictDoNothing();

    const [created] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, scratchId))
      .limit(1);
    if (!created) {
      throw new Error('无法初始化自由对话工作区');
    }
    return created;
  }

  async createTask(input: CreateTaskInput): Promise<TaskRow> {
    const explicitProjectId = input.projectId?.trim() || null;
    const explicitHostId = input.hostId?.trim() || null;
    let project: ProjectRow | undefined;
    if (explicitProjectId) {
      const [found] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, explicitProjectId))
        .limit(1);
      project = found;
      if (!project) {
        throw new Error('Project not found');
      }
      if (explicitHostId && explicitHostId !== project.hostId) {
        throw new Error(
          `项目「${project.name}」绑定在宿主机 ${project.hostId}，不能落盘到宿主机 ${explicitHostId}；请先切回自由对话或在目标宿主机登记该项目`,
        );
      }
    } else {
      project = await this.resolveOrCreateChatProject(input.hostId);
    }

    const isFreeChat =
      Boolean(input.chatOnly) ||
      !explicitProjectId ||
      project.id.startsWith(SCRATCH_CHAT_PROJECT_PREFIX);

    const mode: WorktreeMode = isFreeChat ? 'main_dir' : (input.mode ?? 'worktree');
    const baseBranch = input.baseBranch?.trim() || project.defaultBranch || 'main';
    const taskId = `t-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const resolvedTitle = deriveDefaultTaskTitle(input.title, input.description, isFreeChat);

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
    const effectiveRole = input.role ?? (input.teamTemplateId ? 'orchestrator' : null);
    const isForcedReadOnlyRole =
      effectiveRole === 'supervisor' || effectiveRole === 'learning_distiller';
    const inheritedPermission = await resolveInheritedPermissionLevel(this.db, {
      projectDefault: project.defaultPermissionLevel,
    });
    let resolvedPermission: PermissionLevel =
      input.permissionLevel ?? (isForcedReadOnlyRole ? 'read_only' : inheritedPermission);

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
      resolvedPermission =
        input.permissionLevel ??
        (isForcedReadOnlyRole || resolved.permissionLevel === 'read_only'
          ? 'read_only'
          : inheritedPermission);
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
        title: resolvedTitle,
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
        watchdogEnabled: Boolean(input.watchdogEnabled),
        goalJson: input.goalJson ?? null,
        imageBudgetLimit: input.imageBudgetLimit ?? null,
        parentTaskId: input.parentTaskId ?? null,
        role: effectiveRole,
        teamTemplateId: input.teamTemplateId ?? null,
        source: input.source ?? (isFreeChat ? 'chat' : 'manual'),
        sourceRefJson: {
          ...(input.sourceRefJson ?? {}),
          ...(isFreeChat ? { freeChat: true } : {}),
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

      try {
        return await this.dispatchTask(created, project, input.autoStart !== false, {
          approveSetupHash: input.approveSetupHash,
          skipSetupScript: input.skipSetupScript,
          asyncStart: input.asyncStart,
        });
      } catch (dispatchErr) {
        // Avoid leaving dead ghost rows in `queued` status when immediate dispatch fails
        await this.db.delete(tasks).where(eq(tasks.id, taskId)).catch(() => {});
        throw dispatchErr;
      }
    } finally {
      this.dispatchingTasks.delete(taskId);
    }
  }

  async dispatchTask(
    task: TaskRow,
    project: ProjectRow,
    autoStartSession = true,
    worktreeOpts?: { approveSetupHash?: string; skipSetupScript?: boolean; asyncStart?: boolean },
  ): Promise<TaskRow> {
    const existingRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : {};
    const isFreeChat =
      task.source === 'chat' ||
      existingRef.freeChat === true ||
      project.id.startsWith(SCRATCH_CHAT_PROJECT_PREFIX);

    let resolvedWorktreePath: string;
    let resolvedBranchName: string | null;
    let resolvedBaseBranch: string = task.baseBranch;
    let resolvedMode: WorktreeMode = (task.mode as WorktreeMode) || 'worktree';
    let nextSourceRef: Record<string, unknown> = existingRef;

    if (isFreeChat) {
      resolvedWorktreePath = project.repoPath;
      resolvedBranchName = null;
      resolvedMode = 'main_dir';
      nextSourceRef = { ...existingRef, freeChat: true };
    } else {
      try {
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
            mode: resolvedMode,
            ...(worktreeOpts?.approveSetupHash ? { approveSetupHash: worktreeOpts.approveSetupHash } : {}),
            ...(worktreeOpts?.skipSetupScript ? { skipSetupScript: true } : {}),
          }),
        );
        resolvedWorktreePath = wtRes.worktreePath;
        resolvedBranchName = wtRes.branchName?.trim() || null;
        resolvedBaseBranch = wtRes.baseBranch?.trim() || task.baseBranch;
        if (wtRes.mode === 'main_dir' || wtRes.mode === 'worktree') {
          resolvedMode = wtRes.mode;
        }
        if (!resolvedBranchName && resolvedMode === 'main_dir') {
          nextSourceRef = { ...existingRef, nonGitFallback: true };
        }
      } catch (err) {
        if (!isNotGitRepoError(err)) {
          throw err;
        }
        // Gracefully bind non-Git directories directly in main_dir mode instead of blocking chat/task startup
        resolvedWorktreePath = project.repoPath;
        resolvedBranchName = null;
        resolvedMode = 'main_dir';
        nextSourceRef = { ...existingRef, nonGitFallback: true };
        await recordAudit(this.db, {
          actor: 'system',
          action: 'task.non_git_fallback',
          targetType: 'task',
          targetId: task.id,
          detail: { repoPath: project.repoPath, requestedMode: task.mode },
        }).catch(() => {});
      }
    }

    const now = new Date();
    const shouldStart = autoStartSession && Boolean(this.onTaskDispatched) && task.description.trim() !== '';
    const nextStatus = shouldStart ? 'running' : 'review';
    await this.db
      .update(tasks)
      .set({
        mode: resolvedMode,
        worktreePath: resolvedWorktreePath,
        branchName: resolvedBranchName,
        baseBranch: resolvedBaseBranch,
        sourceRefJson: nextSourceRef,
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
      const runStart = async (): Promise<TaskRow> => {
        try {
          await Promise.resolve(this.onTaskDispatched!(updated, project));
          return updated;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err ?? '启动会话失败');
          const errSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
          await this.db
            .insert(hostEvents)
            .values({
              id: `uev_err_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              hostId: updated.hostId,
              seq: errSeq,
              sessionId: null,
              taskId: updated.id,
              eventType: 'error',
              payloadJson: { message: errMsg },
            })
            .catch(() => {});
          this.hub.broadcastToClients(
            createWSFrame('host.event', {
              seq: errSeq,
              hostId: updated.hostId,
              sessionId: null,
              taskId: updated.id,
              eventType: 'error',
              ts: new Date().toISOString(),
              payload: { message: errMsg },
            }),
          );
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
          return failedRow ?? updated;
        }
      };

      if (worktreeOpts?.asyncStart) {
        // Return the running task immediately so the Web UI jumps into the live thread without
        // blocking 2–6s on host CLI boot (while WS streams the user prompt, output, or any error).
        void runStart();
        return updated;
      }
      return await runStart();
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
    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    if (!task.worktreePath || ref?.freeChat === true || ref?.nonGitFallback === true) {
      return { files: [], totalAdditions: 0, totalDeletions: 0 };
    }
    try {
      return await this.hub.requestHost<{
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
    } catch (err) {
      if (isNotGitRepoError(err)) {
        return { files: [], totalAdditions: 0, totalDeletions: 0 };
      }
      throw err;
    }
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
      ...resolveCliGeneratedMediaDirs(hostRow?.clisJson, isWin),
    ];

    const userHomeDir = inferHostUserHomeDir(
      hostRow?.clisJson,
      [task.worktreePath, taskProject?.repoPath, hostRow?.cloneRoot],
      isWin,
    );

    const resolved = resolveWorkspaceFileTargets(requestedPath, {
      relativeRoots,
      allowedAbsoluteRoots,
      userHomeDir,
      allowSafeTempRoots: true,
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
    action:
      | 'commit'
      | 'commit_and_push'
      | 'merge'
      | 'merge_and_push'
      | 'merge_push_deploy'
      | 'discard',
    commitMessage: string | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
    finishOpts?: { push?: boolean; deployCommand?: string | null },
  ) {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    const effectiveWorktreePath = task.worktreePath || project?.repoPath;
    const effectiveBaseBranch = task.baseBranch || project?.defaultBranch || 'main';
    const effectiveBranchName = task.branchName || effectiveBaseBranch;
    if (!project || !effectiveWorktreePath) {
      throw new Error('Task worktree is not initialized');
    }

    const hostSupportsPushDeploy = this.hub.hasHostCapability(task.hostId, 'git.worktree.push_deploy');
    const wantsPush =
      Boolean(finishOpts?.push) ||
      action === 'commit_and_push' ||
      action === 'merge_and_push' ||
      action === 'merge_push_deploy';
    const effectiveDeployCmd =
      finishOpts?.deployCommand?.trim() ||
      (action === 'merge_push_deploy' ? project.deployCommand?.trim() : '') ||
      undefined;

    let wireAction: string = action;
    let downgradedPushDeploy = false;
    if (!hostSupportsPushDeploy && (wantsPush || effectiveDeployCmd)) {
      downgradedPushDeploy = true;
      wireAction = action.startsWith('commit') ? 'commit' : 'merge';
    }

    let preCommitSha = '';
    const isRemovingWorktree =
      wireAction === 'merge' ||
      wireAction === 'merge_and_push' ||
      wireAction === 'merge_push_deploy' ||
      wireAction === 'discard';
    const isDistinctWorktree =
      task.mode === 'worktree' &&
      normalizeComparablePath(effectiveWorktreePath) !== normalizeComparablePath(project.repoPath);

    if (isRemovingWorktree && isDistinctWorktree) {
      const [hostRow] = await this.db
        .select({ os: hosts.os, version: hosts.version })
        .from(hosts)
        .where(eq(hosts.id, task.hostId))
        .limit(1);
      const isWindowsTarget =
        /^[a-zA-Z]:[\\/]/.test(effectiveWorktreePath) ||
        /^win/i.test((hostRow?.os ?? '').trim());

      if (isWindowsTarget && this.hub.isHostOnline(task.hostId)) {
        const needsStrictPreDetach = isHostVersionBelow(hostRow?.version, '0.4.30');
        const supportsVerify = this.hub.hasHostCapability(task.hostId, 'git.worktree.verify');

        if (!supportsVerify) {
          if (needsStrictPreDetach) {
            throw new Error(
              'Refusing to remove Windows worktree on cc-host < 0.4.30 without git.worktree.verify capability; please upgrade cc-host to >= 0.4.30 first',
            );
          }
        } else {
          // For merges, commit any dirty candidate edits FIRST while `node_modules` junctions
          // remain mounted (preserving repos with pre-commit hooks and avoiding aborting mid-detach).
          if (wireAction !== 'discard') {
            const preCommitRes = await this.hub.requestHost<Record<string, unknown>>(
              task.hostId,
              createWSFrame<WorktreeFinishCommand>('git.worktree.finish', {
                repoPath: project.repoPath,
                worktreePath: effectiveWorktreePath,
                branchName: effectiveBranchName,
                baseBranch: effectiveBaseBranch,
                action: 'commit',
                commitMessage,
              }),
              60_000,
            );
            if (typeof preCommitRes?.commitSha === 'string' && preCommitRes.commitSha.trim()) {
              preCommitSha = preCommitRes.commitSha.trim();
            }
          }

          let detachRes: { ok?: boolean; exitCode?: number; output?: string } | null = null;
          let detachErr: unknown = null;
          try {
            detachRes = await this.hub.requestHost<{
              ok?: boolean;
              exitCode?: number;
              output?: string;
            }>(
              task.hostId,
              createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
                worktreePath: effectiveWorktreePath,
                command: WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD,
                safeCommands: ['node -e'],
                timeoutSeconds: 25,
              }),
              35_000,
            );
          } catch (err) {
            detachErr = err;
          }

          if (needsStrictPreDetach && (detachErr || !detachRes?.ok || detachRes.exitCode !== 0)) {
            const detail =
              detachErr instanceof Error
                ? detachErr.message
                : `exitCode=${detachRes?.exitCode ?? 'unknown'} ${String(detachRes?.output ?? '').slice(-200)}`.trim();
            throw new Error(
              `Refusing to remove Windows worktree on cc-host < 0.4.30 because NTFS junction pre-detach failed (${detail})`,
            );
          }
        }
      }
    }

    const res = await this.hub.requestHost<Record<string, unknown>>(
      task.hostId,
      createWSFrame<WorktreeFinishCommand>('git.worktree.finish', {
        repoPath: project.repoPath,
        worktreePath: effectiveWorktreePath,
        branchName: effectiveBranchName,
        baseBranch: effectiveBaseBranch,
        action: wireAction,
        commitMessage,
        ...(hostSupportsPushDeploy && wantsPush ? { push: true } : {}),
        ...(hostSupportsPushDeploy && effectiveDeployCmd ? { deployCommand: effectiveDeployCmd } : {}),
      }),
      effectiveDeployCmd || action === 'merge_push_deploy' ? 320_000 : 60_000,
    );

    if (preCommitSha && (typeof res.commitSha !== 'string' || !res.commitSha.trim())) {
      res.commitSha = preCommitSha;
    }

    if (downgradedPushDeploy) {
      res.pushed = false;
      res.pushSkippedReason = 'host_upgrade_required_v0.4.19';
      if (action === 'merge_push_deploy' || effectiveDeployCmd) {
        res.deployed = false;
        res.deploySkippedReason = 'host_upgrade_required_v0.4.19';
      }
    }

    const isMergeKind =
      action === 'merge' || action === 'merge_and_push' || action === 'merge_push_deploy';
    const nextStatus = action === 'discard' ? 'cancelled' : isMergeKind ? 'completed' : task.status;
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

  async verifyWorktreeCommand(
    task: TaskRow,
    command: string,
    timeoutSeconds = 120,
    extraSafeCommands?: string[],
  ): Promise<{
    ok: boolean;
    exitCode: number;
    timedOut?: boolean;
    durationMs?: number;
    output: string;
  }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    const effectiveWorktreePath = task.worktreePath || project?.repoPath;
    if (!effectiveWorktreePath) {
      throw new Error('Task worktree is not initialized');
    }
    if (!this.hub.isHostOnline(task.hostId)) {
      throw new Error('Target host is currently offline');
    }
    if (!this.hub.hasHostCapability(task.hostId, 'git.worktree.verify')) {
      throw new Error(
        'Target host cc-host version is older than v0.4.19 (missing git.worktree.verify capability); please upgrade cc-host',
      );
    }
    const clampedTimeout = Math.max(5, Math.min(300, Math.floor(timeoutSeconds || 120)));
    const mergedSafeCommands = Array.from(
      new Set(
        [
          ...(Array.isArray(project?.safeCommandsJson) ? project.safeCommandsJson : []),
          ...(Array.isArray(extraSafeCommands) ? extraSafeCommands : []),
        ]
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim()),
      ),
    );
    return this.hub.requestHost(
      task.hostId,
      createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
        worktreePath: effectiveWorktreePath,
        command: command.trim(),
        safeCommands: mergedSafeCommands,
        timeoutSeconds: clampedTimeout,
      }),
      (clampedTimeout + 15) * 1000,
    );
  }
}
