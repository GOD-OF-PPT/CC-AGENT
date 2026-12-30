import crypto from 'node:crypto';
import {
  createWSFrame,
  type ArtifactReadCommand,
  type ArtifactWriteCommand,
  type HarnessKind,
  type WorktreeReadFileCommand,
} from '@cc-agent/protocol';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  automations,
  hostEvents,
  projects,
  sessions,
  tasks,
  type TaskRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { PushService } from '../push/service.js';
import type { SessionService, TaskTurnSettledInfo } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import {
  buildGoalContinuationPrompts,
  clampMaxIterations,
  clampRotatePercent,
  createInitialGoalContract,
  extractDefaultAcceptanceCriteria,
  extractSessionContextPercent,
  hasGoalCompletionSentinel,
  mergeAgentGoalJsonWithRatchet,
  type GoalAcceptanceCriterion,
  type GoalIterationRecord,
  type TaskGoalContract,
} from './types.js';

export const GOAL_ARTIFACT_REL_PATH = 'goal.json';

export interface GoalEngineDeps {
  db: AppDb;
  hub: HostHub;
  taskService: TaskService;
  sessionService: SessionService;
  contextService?: ContextService;
  pushService?: PushService;
  selectFallbackTarget?: (
    hostId: string,
    currentHarness: string,
    currentModel: string,
    currentChannelId?: string | null,
  ) => Promise<{ harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string } | null>;
  settleDelayMs?: number;
  sweepIntervalMs?: number;
}

export interface ConfigureGoalInput {
  action?: 'arm' | 'update' | 'pause' | 'resume' | 'stop' | 'verify_now';
  objective?: string;
  acceptanceCriteria?: Array<{
    id?: string;
    title: string;
    passes?: boolean;
    evidence?: string;
    locked?: boolean;
  }>;
  verifyCommand?: string | null;
  maxIterations?: number;
  autoRotateContext?: boolean;
  contextRotatePercent?: number;
  completionPromise?: string;
  reviveNow?: boolean;
  actor: string;
  ip?: string;
  userAgent?: string;
}

function isSideChannelRole(role: string | null | undefined): boolean {
  return role === 'supervisor' || role === 'cross_reviewer';
}

function shortHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 12);
}

function appendGoalHistory(
  history: GoalIterationRecord[],
  entry: GoalIterationRecord,
): GoalIterationRecord[] {
  return [...history.slice(-19), entry];
}

type GoalVerifyResult = Omit<Awaited<ReturnType<TaskService['verifyWorktreeCommand']>>, 'exitCode'> & {
  exitCode: number | null;
};

const VERIFY_HOST_OFFLINE = '验证门禁等待宿主机恢复在线';
const clearedVerification = {
  lastVerifiedAt: null,
  lastVerifyOk: null,
  lastVerifyOutput: null,
  lastVerifyFailureHash: null,
};

export class GoalEngine {
  private readonly deps: GoalEngineDeps;
  private readonly settleDelayMs: number;
  private readonly sweepIntervalMs: number;
  private readonly activeEvaluations = new Set<string>();
  private readonly activeVerifications = new Set<string>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingReevaluations = new Map<string, TaskTurnSettledInfo>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(deps: GoalEngineDeps) {
    this.deps = deps;
    this.settleDelayMs = deps.settleDelayMs ?? 250;
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 60_000;

    this.deps.sessionService.onTaskTurnSettled((info) => {
      if (this.stopped) return;
      if (isSideChannelRole(info.sessionRole)) return;
      this.scheduleTurnEvaluation(info);
    });

    this.deps.hub.onHostOnline?.((hostId) => {
      if (this.stopped) return;
      const timer = setTimeout(() => {
        if (this.stopped) return;
        void this.runSafetyNetSweep(hostId).catch(() => {});
      }, Math.min(250, this.settleDelayMs));
      timer.unref?.();
    });
  }

  start(): void {
    this.stopped = false;
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.runSafetyNetSweep().catch(() => {});
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.pendingReevaluations.clear();
  }

  private scheduleTurnEvaluation(info: TaskTurnSettledInfo): void {
    const existing = this.pendingTimers.get(info.taskId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(info.taskId);
      if (this.stopped) return;
      void this.evaluateSettledTurn(info).catch(() => {});
    }, this.settleDelayMs);
    timer.unref?.();
    this.pendingTimers.set(info.taskId, timer);
  }

  /**
   * Crash/reconnect recovery safety net: picks up active goals stuck in `review`/`failed`
   * or orphaned in `verifying` across a Cloud restart / Host reconnect.
   */
  async runSafetyNetSweep(targetHostId?: string): Promise<void> {
    if (this.stopped) return;
    const whereClause = targetHostId
      ? and(
          eq(tasks.hostId, targetHostId),
          inArray(tasks.status, ['review', 'failed']),
          isNull(tasks.archivedAt),
        )
      : and(inArray(tasks.status, ['review', 'failed']), isNull(tasks.archivedAt));
    const rows = await this.deps.db.select().from(tasks).where(whereClause);
    const nowMs = Date.now();
    for (const row of rows) {
      const goal = row.goalJson as TaskGoalContract | null | undefined;
      const isOrphanedVerifying =
        goal?.status === 'verifying' && !this.activeVerifications.has(row.id);
      if (!goal || (goal.status !== 'active' && !isOrphanedVerifying)) continue;
      if (this.activeEvaluations.has(row.id) || this.pendingTimers.has(row.id)) continue;
      const updatedMs = row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0;
      const minAgeMs = targetHostId || isOrphanedVerifying ? 0 : 45_000;
      if (nowMs - updatedMs < minAgeMs) continue;
      if (!this.deps.hub.isHostOnline(row.hostId)) continue;
      await this.evaluateSettledTurn({
        hostId: row.hostId,
        taskId: row.id,
        status: row.status === 'failed' ? 'failed' : 'idle',
      }).catch(() => {});
    }
  }

  async syncGoalArtifactToWorktree(task: TaskRow, goal: TaskGoalContract | null): Promise<void> {
    if (!task.worktreePath) return;
    if (!this.deps.hub.isHostOnline(task.hostId)) return;
    if (this.deps.hub.hasHostCapability(task.hostId, 'git.artifact.write')) {
      const serialized = goal
        ? JSON.stringify(
            {
              version: goal.version,
              status: goal.status,
              objective: goal.objective,
              verifyCommand: goal.verifyCommand ?? null,
              completionPromise: goal.completionPromise,
              currentIteration: goal.currentIteration,
              maxIterations: goal.maxIterations,
              acceptanceCriteria: goal.acceptanceCriteria,
              updatedAt: goal.updatedAt,
            },
            null,
            2,
          ) + '\n'
        : JSON.stringify({ status: 'stopped', updatedAt: new Date().toISOString() }, null, 2) + '\n';
      await this.deps.hub
        .requestHost(
          task.hostId,
          createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
            worktreePath: task.worktreePath,
            relPath: GOAL_ARTIFACT_REL_PATH,
            content: serialized,
          }),
          15_000,
        )
        .catch(() => {});
    }
    if (this.deps.contextService) {
      await this.deps.contextService
        .refreshTaskLedger(task, { trigger: 'manual_refresh' })
        .catch(() => {});
    }
  }

  async readAndMergeWorktreeGoalJson(
    task: TaskRow,
    goal: TaskGoalContract,
  ): Promise<{
    contract: TaskGoalContract;
    rejectedEmptyEvidenceIds: string[];
    newlyPassedCount: number;
  }> {
    if (
      !task.worktreePath ||
      !this.deps.hub.isHostOnline(task.hostId) ||
      !this.deps.hub.hasHostCapability(task.hostId, 'git.artifact.read')
    ) {
      return { contract: goal, rejectedEmptyEvidenceIds: [], newlyPassedCount: 0 };
    }
    try {
      const readRes = await this.deps.hub.requestHost<{
        exists?: boolean;
        content?: string;
      }>(
        task.hostId,
        createWSFrame<ArtifactReadCommand>('git.artifact.read', {
          worktreePath: task.worktreePath,
          relPath: GOAL_ARTIFACT_REL_PATH,
          asBase64: false,
        }),
        10_000,
      );
      if (!readRes?.exists || !readRes.content?.trim()) {
        return { contract: goal, rejectedEmptyEvidenceIds: [], newlyPassedCount: 0 };
      }
      const parsed = JSON.parse(readRes.content);
      return mergeAgentGoalJsonWithRatchet(goal, parsed);
    } catch {
      return { contract: goal, rejectedEmptyEvidenceIds: [], newlyPassedCount: 0 };
    }
  }

  private async persistAndBroadcastGoal(
    task: TaskRow,
    nextGoal: TaskGoalContract | null,
    opts?: {
      syncArtifact?: boolean;
      timelineSummary?: string;
      timelineStatus?: string;
      disableWatchdog?: boolean;
      expectedGoal?: TaskGoalContract | null;
    },
  ): Promise<TaskRow> {
    const now = new Date();
    const updates: Partial<typeof tasks.$inferInsert> = {
      goalJson: nextGoal,
      updatedAt: now,
    };
    if (opts?.disableWatchdog) {
      updates.watchdogEnabled = false;
    }
    const expected = opts?.expectedGoal;
    const goalUnchanged = expected === undefined ? undefined : and(
      eq(tasks.status, task.status),
      isNull(tasks.archivedAt),
      expected
        ? sql`${tasks.goalJson}->>'status' = ${expected.status} and ${tasks.goalJson}->>'updatedAt' = ${expected.updatedAt}`
        : isNull(tasks.goalJson),
    );
    const [updated] = await this.deps.db.update(tasks).set(updates)
      .where(and(eq(tasks.id, task.id), goalUnchanged)).returning({ id: tasks.id });
    if (!updated) throw new Error('目标状态已变化，请重新验证');

    if (opts?.disableWatchdog) {
      await this.deps.db
        .update(automations)
        .set({ enabled: false })
        .where(
          and(eq(automations.mode, 'watchdog_task'), eq(automations.targetTaskId, task.id)),
        )
        .catch(() => {});
    }

    const updatedTask: TaskRow = {
      ...task,
      goalJson: nextGoal,
      ...(opts?.disableWatchdog ? { watchdogEnabled: false } : {}),
      updatedAt: now,
    };

    const wsPatch: Record<string, unknown> = {
      taskId: task.id,
      goal: nextGoal,
    };
    if (opts?.disableWatchdog) {
      wsPatch.watchdogEnabled = false;
    }
    this.deps.hub.broadcastToClients(createWSFrame('task.updated', wsPatch));

    if (opts?.timelineSummary) {
      const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
      const evId = `ev_goal_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const payload = {
        kind: 'goal_status',
        status: opts.timelineStatus ?? nextGoal?.status ?? 'stopped',
        summary: opts.timelineSummary,
        round: nextGoal?.currentIteration ?? 0,
        maxIterations: nextGoal?.maxIterations ?? 0,
        passedCount: nextGoal ? nextGoal.acceptanceCriteria.filter((c) => c.passes).length : 0,
        totalCount: nextGoal ? nextGoal.acceptanceCriteria.length : 0,
      };
      await this.deps.db
        .insert(hostEvents)
        .values({
          id: evId,
          hostId: task.hostId,
          seq: virtualSeq,
          taskId: task.id,
          sessionId: null,
          eventType: 'status',
          payloadJson: payload,
          createdAt: now,
        })
        .catch(() => {});
      this.deps.hub.broadcastToClients(
        createWSFrame('host.event', {
          id: evId,
          seq: virtualSeq,
          hostId: task.hostId,
          taskId: task.id,
          eventType: 'status',
          ts: now.toISOString(),
          payload,
        }),
      );
    }

    if (opts?.syncArtifact !== false) {
      await this.syncGoalArtifactToWorktree(updatedTask, nextGoal).catch(() => {});
    }

    return updatedTask;
  }

  async applyAgentProgressUpdate(
    taskId: string,
    update: {
      criteriaUpdates?: Array<{ id: string; passes: boolean; evidence?: string }>;
      newCriteria?: Array<{ title: string; passes?: boolean; evidence?: string }>;
      note?: string;
    },
  ): Promise<{
    ok: true;
    goal: TaskGoalContract | null;
    rejectedEmptyEvidenceIds: string[];
    newlyPassedCount: number;
  }> {
    const [task] = await this.deps.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) throw new Error('Task not found');
    const existing = task.goalJson as TaskGoalContract | null | undefined;
    if (!existing) {
      throw new Error('Goal Mode is not armed on this task');
    }

    const merged = mergeAgentGoalJsonWithRatchet(existing, {
      criteriaUpdates: update.criteriaUpdates ?? [],
      newCriteria: update.newCriteria ?? [],
    });

    const nextGoal: TaskGoalContract = {
      ...merged.contract,
      ...(update.note?.trim()
        ? { lastDecisionReason: `进展更新：${update.note.trim().slice(0, 200)}` }
        : {}),
      updatedAt: new Date().toISOString(),
    };

    await this.persistAndBroadcastGoal(task, nextGoal, { syncArtifact: true });
    return {
      ok: true,
      goal: nextGoal,
      rejectedEmptyEvidenceIds: merged.rejectedEmptyEvidenceIds,
      newlyPassedCount: merged.newlyPassedCount,
    };
  }

  async suggestVerifyCommands(task: TaskRow): Promise<string[]> {
    const suggestions: string[] = [];
    const seen = new Set<string>();
    const add = (cmd: string) => {
      const trimmed = cmd.trim();
      if (!trimmed || seen.has(trimmed)) return;
      // Avoid pipes/subshells rejected by Go VerifyWorktreeCommand
      if (/[|`><\n\r]/.test(trimmed) || trimmed.includes('$(')) return;
      seen.add(trimmed);
      suggestions.push(trimmed);
    };

    const [project] = await this.deps.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (Array.isArray(project?.safeCommandsJson)) {
      for (const sc of project.safeCommandsJson) {
        if (typeof sc === 'string') add(sc);
      }
    }

    const effectivePath = task.worktreePath || project?.repoPath;
    if (
      effectivePath &&
      this.deps.hub.isHostOnline(task.hostId) &&
      this.deps.hub.hasHostCapability(task.hostId, 'git.worktree.read_file')
    ) {
      const readProbe = async (relPath: string): Promise<string | null> => {
        try {
          const r = await this.deps.hub.requestHost<{ exists?: boolean; content?: string }>(
            task.hostId,
            createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
              worktreePath: effectivePath,
              relPath,
            }),
            5_000,
          );
          return r?.exists && typeof r.content === 'string' ? r.content : null;
        } catch {
          return null;
        }
      };

      const [pkgRaw, goModRaw, cargoRaw, pyRaw] = await Promise.all([
        readProbe('package.json'),
        readProbe('go.mod'),
        readProbe('Cargo.toml'),
        readProbe('pyproject.toml'),
      ]);

      if (pkgRaw) {
        try {
          const pkg = JSON.parse(pkgRaw) as {
            packageManager?: string;
            scripts?: Record<string, string>;
          };
          const pm =
            typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm')
              ? 'pnpm'
              : typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('yarn')
                ? 'yarn'
                : 'npm';
          const runPrefix = pm === 'npm' ? 'npm run' : pm;
          const scripts = pkg.scripts ?? {};
          if (scripts.typecheck && scripts.test) {
            add(`${runPrefix} typecheck && ${pm === 'npm' ? 'npm test' : `${pm} test`}`);
          }
          if (scripts.test) add(pm === 'npm' ? 'npm test' : `${pm} test`);
          if (scripts.typecheck) add(`${runPrefix} typecheck`);
          if (scripts.build) add(`${runPrefix} build`);
        } catch {
          // ignore invalid package.json
        }
      }
      if (goModRaw) {
        add('go test ./...');
      }
      if (cargoRaw) {
        add('cargo test');
      }
      if (pyRaw) {
        add('pytest');
      }
    }

    if (suggestions.length === 0) {
      add('pnpm test');
      add('pnpm typecheck');
      add('go test ./...');
    }
    return suggestions.slice(0, 8);
  }

  async configureGoal(
    taskId: string,
    input: ConfigureGoalInput,
  ): Promise<{ ok: true; goal: TaskGoalContract | null; verifyResult?: Record<string, unknown> }> {
    const [task] = await this.deps.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) throw new Error('Task not found');

    const existing = (task.goalJson as TaskGoalContract | null | undefined) ?? null;
    const action = input.action ?? (existing ? 'update' : 'arm');
    const nowIso = new Date().toISOString();

    if (action === 'stop') {
      await this.persistAndBroadcastGoal(task, null, {
        syncArtifact: true,
        timelineStatus: 'stopped',
        timelineSummary: '目标模式已退出',
        disableWatchdog: true,
      });
      await recordAudit(this.deps.db, {
        actor: input.actor,
        action: 'task.goal.stopped',
        targetType: 'task',
        targetId: task.id,
        ip: input.ip,
        userAgent: input.userAgent,
      });
      return { ok: true, goal: null };
    }

    if (action === 'pause') {
      if (!existing) return { ok: true, goal: null };
      const paused: TaskGoalContract = {
        ...existing,
        status: 'paused',
        lastDecisionReason: '目标模式已由用户手动暂停（可随时一键恢复推进）',
        updatedAt: nowIso,
      };
      await this.persistAndBroadcastGoal(task, paused, {
        syncArtifact: true,
        timelineStatus: 'paused',
        timelineSummary: '目标模式已暂停',
      });
      return { ok: true, goal: paused };
    }

    if (action === 'verify_now') {
      const cmd = (input.verifyCommand ?? existing?.verifyCommand ?? '').trim();
      if (!cmd) {
        throw new Error('请先配置验证命令（如 pnpm test 或 go test ./...）');
      }
      if (this.activeEvaluations.has(task.id) || this.activeVerifications.has(task.id)) {
        throw new Error('目标正在判定或验证，请稍后重试');
      }
      if (existing && task.status === 'review' && cmd === existing.verifyCommand?.trim()) {
        const retry = await this.evaluateSettledTurn({ taskId: task.id, hostId: task.hostId, status: 'idle' }, cmd);
        if (retry) return { ok: true, goal: retry.goal, verifyResult: { ...retry.result } };
      }
      const baseGoal: TaskGoalContract =
        existing ??
        createInitialGoalContract({
          objective: input.objective?.trim() || task.description?.trim() || task.title,
          verifyCommand: cmd,
        });
      const attempt = await this.runGoalVerification(task, { ...baseGoal, verifyCommand: cmd }, cmd);
      const { goal: verifiedGoal, result } = attempt;
      const commandChanged = cmd !== existing?.verifyCommand?.trim();
      const nextStatus = baseGoal.status === 'completed' && (
        !verifiedGoal.lastVerifyOk || commandChanged || baseGoal.history.at(-1)?.verifyExitCode !== 0
      )
        ? 'blocked'
        : baseGoal.status === 'verifying' ? 'active' : baseGoal.status;
      const afterGoal: TaskGoalContract = {
        ...verifiedGoal,
        status: nextStatus,
        completedAt: nextStatus === 'completed' ? baseGoal.completedAt : null,
      };
      await this.persistAndBroadcastGoal(task, afterGoal, {
        expectedGoal: attempt.verifying,
        syncArtifact: true,
        timelineStatus: afterGoal.lastVerifyOk ? 'verified' : 'verify_failed',
        timelineSummary: afterGoal.lastDecisionReason ?? undefined,
      });
      return { ok: true, goal: afterGoal, verifyResult: { ...result } };
    }

    // arm / update / resume
    let nextGoal: TaskGoalContract;
    if (!existing || action === 'arm') {
      const objective = (input.objective ?? existing?.objective ?? task.description ?? task.title).trim();
      if (!objective) {
        throw new Error('请填写目标内容');
      }
      nextGoal = createInitialGoalContract({
        objective,
        acceptanceCriteria: input.acceptanceCriteria,
        verifyCommand:
          input.verifyCommand !== undefined ? input.verifyCommand : (existing?.verifyCommand ?? null),
        maxIterations: input.maxIterations ?? existing?.maxIterations ?? 15,
        autoRotateContext: input.autoRotateContext ?? existing?.autoRotateContext ?? true,
        contextRotatePercent: input.contextRotatePercent ?? existing?.contextRotatePercent ?? 75,
        completionPromise: input.completionPromise ?? existing?.completionPromise ?? 'GOAL_COMPLETE',
      });
    } else {
      const nextObjective =
        input.objective !== undefined && input.objective.trim()
          ? input.objective.trim().slice(0, 20_000)
          : existing.objective;
      let nextCriteria: GoalAcceptanceCriterion[] = existing.acceptanceCriteria;
      if (Array.isArray(input.acceptanceCriteria)) {
        nextCriteria = input.acceptanceCriteria
          .map((item, idx) => {
            const title = (item.title ?? '').trim().slice(0, 280);
            if (!title) return null;
            const evidence =
              typeof item.evidence === 'string' && item.evidence.trim()
                ? item.evidence.trim().slice(0, 500)
                : item.passes
                  ? '人工确认通过'
                  : undefined;
            return {
              id: (item.id ?? '').trim() || `ac-${idx + 1}`,
              title,
              passes: Boolean(item.passes),
              ...(evidence ? { evidence } : {}),
              locked: item.locked !== false,
              updatedAt: nowIso,
            } satisfies GoalAcceptanceCriterion;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .slice(0, 24);
        if (nextCriteria.length === 0) {
          nextCriteria = extractDefaultAcceptanceCriteria(nextObjective);
        }
      }
      let nextMaxIterations =
        input.maxIterations !== undefined
          ? clampMaxIterations(input.maxIterations, existing.maxIterations)
          : existing.maxIterations;
      let nextStatus = existing.status;
      let nextNoProgress = existing.consecutiveNoProgress;
      let nextReason = existing.lastDecisionReason ?? null;

      if (action === 'resume') {
        nextStatus = 'active';
        nextNoProgress = 0;
        if (existing.currentIteration >= nextMaxIterations) {
          nextMaxIterations = clampMaxIterations(existing.currentIteration + 10, 25);
        }
        nextReason = '目标模式已恢复，将继续自主推进直至验收闭环';
      }

      nextGoal = {
        ...existing,
        status: nextStatus,
        objective: nextObjective,
        acceptanceCriteria: nextCriteria,
        verifyCommand:
          input.verifyCommand !== undefined
            ? input.verifyCommand?.trim() || null
            : existing.verifyCommand ?? null,
        maxIterations: nextMaxIterations,
        autoRotateContext:
          input.autoRotateContext !== undefined
            ? Boolean(input.autoRotateContext)
            : existing.autoRotateContext,
        contextRotatePercent:
          input.contextRotatePercent !== undefined
            ? clampRotatePercent(input.contextRotatePercent, existing.contextRotatePercent)
            : existing.contextRotatePercent,
        consecutiveNoProgress: nextNoProgress,
        lastDecisionReason: nextReason,
        updatedAt: nowIso,
      };
      if (nextGoal.verifyCommand !== (existing.verifyCommand?.trim() || null)) {
        nextGoal = {
          ...nextGoal,
          ...clearedVerification,
          status: nextGoal.status === 'completed' || nextGoal.status === 'verifying' ? 'active' : nextGoal.status,
          completedAt: null,
          lastDecisionReason: nextGoal.verifyCommand ? '验证命令已更新，等待验证' : '验证命令已移除',
        };
      }
    }

    const updatedTask = await this.persistAndBroadcastGoal(task, nextGoal, {
      syncArtifact: true,
      timelineStatus: nextGoal.status,
      timelineSummary:
        action === 'resume'
          ? `目标模式已恢复（第 ${nextGoal.currentIteration}/${nextGoal.maxIterations} 轮）`
          : action === 'arm'
            ? `已启动目标模式（${nextGoal.acceptanceCriteria.length} 项验收标准${nextGoal.verifyCommand ? ` · 验证门禁：${nextGoal.verifyCommand}` : ''}）`
            : undefined,
    });

    await recordAudit(this.deps.db, {
      actor: input.actor,
      action: `task.goal.${action}`,
      targetType: 'task',
      targetId: task.id,
      detail: {
        status: nextGoal.status,
        criteriaCount: nextGoal.acceptanceCriteria.length,
        verifyCommand: nextGoal.verifyCommand,
        maxIterations: nextGoal.maxIterations,
      },
      ip: input.ip,
      userAgent: input.userAgent,
    });

    if (
      input.reviveNow &&
      nextGoal.status === 'active' &&
      updatedTask.status === 'review' &&
      this.deps.hub.isHostOnline(updatedTask.hostId)
    ) {
      const built = buildGoalContinuationPrompts({
        goal: nextGoal,
        reasonCode: 'missing_sentinel',
      });
      await this.deps.sessionService
        .sendMessage(
          updatedTask,
          built.visiblePrompt,
          undefined,
          'system:goal-engine',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { wirePromptOverride: built.wirePrompt },
        )
        .catch(() => {});
    }

    return { ok: true, goal: nextGoal };
  }

  private async collectLatestTurnAssistantText(
    taskId: string,
    sessionId: string | null,
    goalArmedAtMs: number,
  ): Promise<string> {
    const whereClause = sessionId
      ? and(
          eq(hostEvents.taskId, taskId),
          eq(hostEvents.sessionId, sessionId),
          eq(hostEvents.eventType, 'message'),
        )
      : and(eq(hostEvents.taskId, taskId), eq(hostEvents.eventType, 'message'));

    const recentMsgs = await this.deps.db
      .select({ payloadJson: hostEvents.payloadJson, createdAt: hostEvents.createdAt })
      .from(hostEvents)
      .where(whereClause)
      .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
      .limit(80);

    const turnAssistantChunks: string[] = [];
    for (const row of recentMsgs) {
      const p = (row.payloadJson ?? {}) as Record<string, unknown>;
      const role = typeof p.role === 'string' ? p.role : '';
      if (role === 'user') {
        // Stop at the latest user/continuation prompt boundary so prior-turn sentinels never leak!
        break;
      }
      const evMs = row.createdAt instanceof Date ? row.createdAt.getTime() : 0;
      if (goalArmedAtMs > 0 && evMs > 0 && evMs + 1000 < goalArmedAtMs) {
        break;
      }
      if (role === 'assistant' && typeof p.text === 'string') {
        turnAssistantChunks.push(p.text);
      }
    }
    return turnAssistantChunks.reverse().join('');
  }

  private async computeDiffFingerprint(
    task: TaskRow,
    passedCount: number,
    verifyFailureSnippet?: string,
  ): Promise<string> {
    const diff = await this.deps.taskService
      .getDiff(task)
      .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 }));
    const fileSig = Array.isArray(diff.files)
      ? (diff.files as Array<{ path?: string; status?: string; additions?: number; deletions?: number }>)
          .map((f) => `${f.path ?? ''}:${f.status ?? ''}:${f.additions ?? 0}:${f.deletions ?? 0}`)
          .sort()
          .join('|')
      : '';
    const raw = `diff:${fileSig}|add:${diff.totalAdditions}|del:${diff.totalDeletions}|ac:${passedCount}|vfail:${(verifyFailureSnippet ?? '').slice(0, 400)}`;
    return shortHash(raw);
  }

  private async runGoalVerification(task: TaskRow, goal: TaskGoalContract, command: string) {
    if (this.activeVerifications.has(task.id)) throw new Error('目标正在验证，请稍后重试');
    this.activeVerifications.add(task.id);
    const verifying: TaskGoalContract = {
      ...goal,
      ...clearedVerification,
      status: 'verifying',
      completedAt: null,
      lastDecisionReason: `正在宿主机执行验证命令：${command}`,
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.persistAndBroadcastGoal(task, verifying, {
        expectedGoal: (task.goalJson as TaskGoalContract | null) ?? null,
        syncArtifact: false,
      });
      let blockedReason = !this.deps.hub.isHostOnline(task.hostId)
        ? VERIFY_HOST_OFFLINE
        : !this.deps.hub.hasHostCapability(task.hostId, 'git.worktree.verify')
          ? '当前宿主机缺少验证能力，请升级 cc-host 后重试验证'
          : null;
      let result: GoalVerifyResult;
      if (blockedReason) {
        result = { ok: false, exitCode: null, output: blockedReason };
      } else {
        try {
          result = await this.deps.taskService.verifyWorktreeCommand(task, command, 180);
        } catch (err) {
          const output = err instanceof Error ? err.message : String(err);
          result = { ok: false, exitCode: null, output };
          blockedReason = /\b(?:timed?\s*out|timeout)\b/i.test(output)
            ? '验证门禁请求超时，请重试验证'
            : '验证门禁执行失败，请查看错误后重试验证';
        }
      }
      const passed = result.ok && result.exitCode === 0 && !result.timedOut;
      const offline = !passed && (
        blockedReason === VERIFY_HOST_OFFLINE || !this.deps.hub.isHostOnline(task.hostId) ||
        (result.exitCode === null && /\b(?:host .* disconnected|offline|not connected|cannot reach host)\b/i.test(result.output))
      );
      if (offline) blockedReason = VERIFY_HOST_OFFLINE;
      else if (result.timedOut) blockedReason = `验证命令执行超时（exit ${result.exitCode}），请重试验证`;
      const output = (result.output ?? '').slice(-3000);
      const updatedAt = new Date().toISOString();
      return {
        result,
        blockedReason,
        offline,
        verifying,
        goal: {
          ...verifying,
          status: 'active',
          lastVerifiedAt: updatedAt,
          lastVerifyOk: passed,
          lastVerifyOutput: output,
          lastVerifyFailureHash: passed ? null : shortHash(output.slice(0, 500)),
          lastDecisionReason: passed
            ? `验证命令通过（exit 0）：${command}`
            : blockedReason ?? `验证命令失败（exit ${result.exitCode}）：${command}`,
          updatedAt,
        } satisfies TaskGoalContract,
      };
    } finally {
      this.activeVerifications.delete(task.id);
    }
  }

  async evaluateSettledTurn(
    info: TaskTurnSettledInfo,
    manualCommand?: string,
  ): Promise<{ goal: TaskGoalContract; result: GoalVerifyResult } | undefined> {
    if (this.stopped) return;
    if (this.activeEvaluations.has(info.taskId) || this.activeVerifications.has(info.taskId)) {
      this.pendingReevaluations.set(info.taskId, info);
      return;
    }
    this.activeEvaluations.add(info.taskId);

    try {
      const [task] = await this.deps.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, info.taskId))
        .limit(1);
      if (!task) return;

      const rawGoal = task.goalJson as TaskGoalContract | null | undefined;
      const isOrphanedVerifying =
        rawGoal?.status === 'verifying' && !this.activeVerifications.has(task.id);
      const mayRetry = manualCommand && (rawGoal?.status === 'blocked' || rawGoal?.status === 'completed');
      if (!rawGoal || (rawGoal.status !== 'active' && !isOrphanedVerifying && !mayRetry)) return;
      const goal: TaskGoalContract = isOrphanedVerifying
        ? { ...rawGoal, status: 'active', updatedAt: new Date().toISOString() }
        : rawGoal;
      if (
        task.status === 'completed' ||
        task.status === 'cancelled' ||
        task.archivedAt != null
      ) {
        return;
      }

      // Guard 1: Pending queued user/system messages take priority
      const remainingQueue = await this.deps.sessionService
        .listQueue(task.id, { includeSystem: true })
        .catch(() => []);
      if (remainingQueue.some((q) => q.status === 'queued')) {
        return;
      }

      // Guard 2: Human approval / plan review gate
      const [[pendingApproval], taskSessions] = await Promise.all([
        this.deps.db
          .select({ id: approvals.id })
          .from(approvals)
          .where(and(eq(approvals.taskId, task.id), eq(approvals.status, 'pending')))
          .limit(1),
        this.deps.db
          .select()
          .from(sessions)
          .where(eq(sessions.taskId, task.id))
          .orderBy(desc(sessions.startedAt))
          .limit(15),
      ]);

      const latestPrimary = taskSessions.find((s) => !isSideChannelRole(s.role)) ?? null;
      // Avoid stale events from replaced/older sessions triggering evaluation while a newer session runs
      if (info.sessionId && latestPrimary && info.sessionId !== latestPrimary.id) {
        return;
      }
      if (
        latestPrimary &&
        ['starting', 'running'].includes(latestPrimary.status) &&
        task.status === 'running'
      ) {
        return;
      }

      if (
        pendingApproval ||
        task.status === 'waiting_approval' ||
        task.status === 'plan_review'
      ) {
        if (manualCommand) return;
        const pausedReason = '等待人工审批或计划确认，确认后自动继续推进';
        if (goal.lastDecisionReason !== pausedReason) {
          await this.persistAndBroadcastGoal(
            task,
            { ...goal, lastDecisionReason: pausedReason, updatedAt: new Date().toISOString() },
            { syncArtifact: false },
          );
        }
        return;
      }

      // Guard 3: Manual user interrupt auto-pauses Goal Mode instead of fighting the user
      if (latestPrimary?.status === 'interrupted') {
        const [latestStatusEv] = await this.deps.db
          .select({ payloadJson: hostEvents.payloadJson })
          .from(hostEvents)
          .where(
            and(
              eq(hostEvents.taskId, task.id),
              eq(hostEvents.sessionId, latestPrimary.id),
              eq(hostEvents.eventType, 'status'),
            ),
          )
          .orderBy(desc(hostEvents.createdAt))
          .limit(1);
        const statusPayload = (latestStatusEv?.payloadJson ?? {}) as Record<string, unknown>;
        const isInfraInterrupt =
          statusPayload.kind === 'host_interrupted' ||
          statusPayload.reason === 'host_process_restarted' ||
          statusPayload.reason === 'host_disconnected' ||
          statusPayload.reason === 'host_offline' ||
          statusPayload.reason === 'startup_host_offline';
        if (!isInfraInterrupt) {
          if (manualCommand) return;
          const pausedGoal: TaskGoalContract = {
            ...goal,
            status: 'paused',
            lastDecisionReason: '检测到用户手动中断，目标模式已自动暂停（可一键恢复）',
            updatedAt: new Date().toISOString(),
          };
          await this.persistAndBroadcastGoal(task, pausedGoal, {
            syncArtifact: true,
            timelineStatus: 'paused',
            timelineSummary: pausedGoal.lastDecisionReason ?? '',
          });
          return;
        }
      }

      // Guard 3.5: Failed primary turn (quota 429 / upstream 5xx / auth / CLI error)
      if (latestPrimary?.status === 'failed' || task.status === 'failed' || (!latestPrimary && info.status === 'failed')) {
        if (manualCommand) return;
        const recentFailEvents = latestPrimary
          ? await this.deps.db
              .select({ eventType: hostEvents.eventType, payloadJson: hostEvents.payloadJson })
              .from(hostEvents)
              .where(and(eq(hostEvents.taskId, task.id), eq(hostEvents.sessionId, latestPrimary.id)))
              .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
              .limit(12)
          : [];
        let errExcerpt = '';
        let fallbackStatusReason = '';
        for (const ev of recentFailEvents) {
          const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
          const candidate = String(p.message ?? p.error ?? p.detail ?? p.reason ?? p.text ?? '').trim();
          if (!candidate || candidate === 'failed') continue;
          if (ev.eventType === 'rate_limit' || ev.eventType === 'error') {
            errExcerpt = candidate;
            break;
          }
          if (ev.eventType === 'status' && p.status === 'failed' && !fallbackStatusReason) {
            fallbackStatusReason = candidate;
          }
        }
        if (!errExcerpt) errExcerpt = fallbackStatusReason;
        const ratchetOnFail = await this.readAndMergeWorktreeGoalJson(task, goal);
        const preservedGoal = ratchetOnFail.contract;
        const isHardConfigErr =
          /invalid model|unknown model|unsupported model|authentication required|not logged in|binary not found/i.test(errExcerpt);

        if (Boolean(task.autoSwitchEnabled) && !isHardConfigErr && this.deps.selectFallbackTarget && this.deps.hub.isHostOnline(task.hostId)) {
          const fb = await this.deps.selectFallbackTarget(task.hostId, task.harness, task.model, task.channelId ?? null).catch(() => null);
          if (fb) {
            if (!task.originalHarness) {
              await this.deps.db
                .update(tasks)
                .set({ originalHarness: task.harness, originalChannelId: task.channelId ?? null, originalModel: task.model, updatedAt: new Date() })
                .where(eq(tasks.id, task.id));
            }
            const nextRound = Math.min(preservedGoal.maxIterations, preservedGoal.currentIteration + 1);
            const nowIso = new Date().toISOString();
            const provisionalGoal: TaskGoalContract = { ...preservedGoal, currentIteration: nextRound, updatedAt: nowIso };
            const built = buildGoalContinuationPrompts({
              goal: provisionalGoal,
              reasonCode: 'missing_sentinel',
              rejectedEmptyEvidenceIds: ratchetOnFail.rejectedEmptyEvidenceIds,
            });
            const switchReason = `执行器触发限流或异常${errExcerpt ? `（${errExcerpt.slice(0, 100)}）` : ''}，已自动轮转至备选 ${fb.harness}/${fb.model} 继续推进`;
            const switchedGoal: TaskGoalContract = {
              ...provisionalGoal,
              lastDecisionReason: switchReason,
              history: appendGoalHistory(preservedGoal.history, {
                round: nextRound,
                ts: nowIso,
                sessionId: latestPrimary?.id ?? null,
                outcome: 'continued_fallback_switch',
                reason: switchReason,
              }),
            };
            try {
              await this.deps.sessionService.switchExecutor(task, this.deps.taskService, {
                targetHarness: fb.harness,
                targetChannelId: fb.channelId,
                targetModel: fb.model,
                targetEffort: fb.effort,
                executionMode: 'execute',
                followUpPrompt: built.wirePrompt,
                reason: `目标模式异常/限流自动轮转 (${fb.via})`,
                actor: 'system:goal-engine',
              });
              const [updatedAfterSwitch] = await this.deps.db
                .select()
                .from(tasks)
                .where(eq(tasks.id, task.id))
                .limit(1);
              await this.persistAndBroadcastGoal(updatedAfterSwitch ?? task, switchedGoal, {
                syncArtifact: true,
                timelineStatus: 'active',
                timelineSummary: switchReason,
              });
              return;
            } catch (switchErr) {
              const switchMsg = switchErr instanceof Error ? switchErr.message : String(switchErr);
              errExcerpt = errExcerpt
                ? `${errExcerpt}; 备选轮转失败: ${switchMsg}`
                : `备选轮转失败: ${switchMsg}`;
            }
          }
        }

        const pausedAt = new Date().toISOString();
        const pauseReason = errExcerpt
          ? `执行器异常中断（${errExcerpt.slice(0, 140)}），目标模式已自动暂停以避免空耗重试；待配额恢复或切换可用模型后可一键继续推进`
          : '执行器会话异常失败，目标模式已自动暂停以避免空耗重试；排查或切换模型后可一键继续推进';
        const pausedGoal: TaskGoalContract = {
          ...preservedGoal,
          status: 'paused',
          lastDecisionReason: pauseReason,
          history: appendGoalHistory(preservedGoal.history, {
            round: preservedGoal.currentIteration,
            ts: pausedAt,
            sessionId: latestPrimary?.id ?? null,
            outcome: 'paused_executor_error',
            reason: pauseReason,
          }),
          updatedAt: pausedAt,
        };
        await this.persistAndBroadcastGoal(task, pausedGoal, {
          syncArtifact: true,
          timelineStatus: 'paused',
          timelineSummary: pauseReason,
        });
        return;
      }

      // Guard 4: Active child subtasks (helper awareness)
      const childTasks = await this.deps.db
        .select({ id: tasks.id, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.parentTaskId, task.id), isNull(tasks.archivedAt)));
      const activeChildren = childTasks.filter((c) =>
        ['queued', 'running', 'waiting_approval', 'plan_review'].includes(c.status),
      );
      if (activeChildren.length > 0) {
        return;
      }

      // Guard 5: Host must be online to evaluate/continue
      if (!manualCommand && !this.deps.hub.isHostOnline(task.hostId)) {
        if (goal.verifyCommand?.trim() && goal.lastDecisionReason !== VERIFY_HOST_OFFLINE) {
          await this.persistAndBroadcastGoal(task, {
            ...goal,
            ...clearedVerification,
            status: 'active',
            lastVerifyOk: false,
            lastDecisionReason: VERIFY_HOST_OFFLINE,
            updatedAt: new Date().toISOString(),
          }, { expectedGoal: rawGoal, syncArtifact: false });
        }
        return;
      }

      // Sync `.agents/task/goal.json` from worktree with Anthropic Test-Ratchet
      const ratchetMerged = await this.readAndMergeWorktreeGoalJson(task, goal);
      let workingGoal = ratchetMerged.contract;
      if (!manualCommand && workingGoal.lastVerifyOk === true) {
        workingGoal = { ...workingGoal, ...clearedVerification };
      }
      const rejectedEmptyEvidenceIds = ratchetMerged.rejectedEmptyEvidenceIds;

      // Inspect ONLY the latest turn's assistant text for completion sentinel
      const createdAtMs = Date.parse(workingGoal.createdAt);
      const latestTurnAssistantText = await this.collectLatestTurnAssistantText(
        task.id,
        latestPrimary?.id ?? null,
        Number.isFinite(createdAtMs) ? createdAtMs : 0,
      );
      const sentinelFound = hasGoalCompletionSentinel(
        latestTurnAssistantText,
        workingGoal.completionPromise,
      );

      let reasonCode: 'missing_sentinel' | 'unchecked_ac' | 'verify_failed' = 'missing_sentinel';
      let verifyOutputForFollowup: string | undefined;
      let verifyExitCodeForFollowup: number | null | undefined;
      let verificationSnapshot: TaskGoalContract | undefined;

      if (sentinelFound) {
        // Free-chat single-criterion convenience when worktree/MCP isn't used
        if (
          !task.worktreePath &&
          workingGoal.acceptanceCriteria.length === 1 &&
          !workingGoal.acceptanceCriteria[0]!.passes &&
          rejectedEmptyEvidenceIds.length === 0 &&
          latestTurnAssistantText.trim().length > 20
        ) {
          workingGoal = {
            ...workingGoal,
            acceptanceCriteria: [
              {
                ...workingGoal.acceptanceCriteria[0]!,
                passes: true,
                evidence: latestTurnAssistantText.replace(/\s+/g, ' ').trim().slice(0, 180),
                updatedAt: new Date().toISOString(),
              },
            ],
          };
        }

        const unchecked = workingGoal.acceptanceCriteria.filter((c) => !c.passes);
        if (unchecked.length > 0 || rejectedEmptyEvidenceIds.length > 0) {
          reasonCode = 'unchecked_ac';
        } else if (workingGoal.verifyCommand?.trim()) {
          const verifyCmd = workingGoal.verifyCommand.trim();
          if (manualCommand && manualCommand !== verifyCmd) return;
          const attempt = await this.runGoalVerification(task, workingGoal, verifyCmd);
          workingGoal = attempt.goal;
          verificationSnapshot = attempt.verifying;
          if (!workingGoal.lastVerifyOk) {
            if (attempt.blockedReason || manualCommand) {
              const holdGoal: TaskGoalContract = {
                ...workingGoal,
                status: attempt.offline && rawGoal.status !== 'completed' ? 'active' : 'blocked',
              };
              await this.persistAndBroadcastGoal(task, holdGoal, {
                expectedGoal: verificationSnapshot,
                syncArtifact: !attempt.offline,
                timelineStatus: 'verify_failed',
                timelineSummary: holdGoal.lastDecisionReason ?? undefined,
              });
              return manualCommand ? { goal: holdGoal, result: attempt.result } : undefined;
            }
            reasonCode = 'verify_failed';
            verifyOutputForFollowup = workingGoal.lastVerifyOutput ?? '';
            verifyExitCodeForFollowup = attempt.result.exitCode;
          } else {
            // All ACs passed + deterministic verifyCommand exited 0 => COMPLETED!
            const completedAt = new Date().toISOString();
            const completedGoal: TaskGoalContract = {
              ...workingGoal,
              status: 'completed',
              completedAt,
              updatedAt: completedAt,
              lastDecisionReason: `全部 ${workingGoal.acceptanceCriteria.length} 项验收标准及验证门禁（${verifyCmd}）均已通过，目标达成`,
              history: appendGoalHistory(workingGoal.history, {
                round: workingGoal.currentIteration,
                ts: completedAt,
                sessionId: latestPrimary?.id ?? null,
                outcome: 'completed',
                reason: `验收全通过且 ${verifyCmd} 退出码 0`,
                verifyExitCode: 0,
              }),
            };
            await this.persistAndBroadcastGoal(task, completedGoal, {
              expectedGoal: verificationSnapshot,
              syncArtifact: true,
              disableWatchdog: true,
              timelineStatus: 'completed',
              timelineSummary: completedGoal.lastDecisionReason ?? '目标已达成',
            });
            if (rawGoal.status !== 'completed') await this.deps.pushService
              ?.notifyOwner({
                title: `🎯 目标达成：${task.title}`,
                body: completedGoal.lastDecisionReason ?? '全部验收项与验证门禁均已通过',
                tag: `goal-complete-${task.id}`,
                url: `/?taskId=${task.id}`,
              })
              .catch(() => {});
            return manualCommand ? { goal: completedGoal, result: attempt.result } : undefined;
          }
        } else {
          if (manualCommand) return;
          // No verifyCommand configured & all ACs passed with evidence + sentinel => COMPLETED!
          const completedAt = new Date().toISOString();
          const completedGoal: TaskGoalContract = {
            ...workingGoal,
            status: 'completed',
            completedAt,
            updatedAt: completedAt,
            lastDecisionReason: `全部 ${workingGoal.acceptanceCriteria.length} 项验收标准已附证据通过，目标达成`,
            history: appendGoalHistory(workingGoal.history, {
              round: workingGoal.currentIteration,
              ts: completedAt,
              sessionId: latestPrimary?.id ?? null,
              outcome: 'completed',
              reason: '全部验收标准已附证据通过并输出完成信标',
            }),
          };
          await this.persistAndBroadcastGoal(task, completedGoal, {
            expectedGoal: rawGoal,
            syncArtifact: true,
            disableWatchdog: true,
            timelineStatus: 'completed',
            timelineSummary: completedGoal.lastDecisionReason ?? '目标已达成',
          });
          await this.deps.pushService
            ?.notifyOwner({
              title: `🎯 目标达成：${task.title}`,
              body: completedGoal.lastDecisionReason ?? '全部验收项已通过',
              tag: `goal-complete-${task.id}`,
              url: `/?taskId=${task.id}`,
            })
            .catch(() => {});
          return;
        }
      }

      if (manualCommand) return;

      // Not completed yet -> Anti-Thrash & Max-Iterations checks
      const verifyFailurePrefix = reasonCode === 'verify_failed' ? `${workingGoal.lastDecisionReason}。` : '';
      const passedCount = workingGoal.acceptanceCriteria.filter((c) => c.passes).length;
      const diffFingerprint = await this.computeDiffFingerprint(
        task,
        passedCount,
        verifyOutputForFollowup,
      );
      const madeProgress =
        ratchetMerged.newlyPassedCount > 0 ||
        (workingGoal.lastDiffFingerprint != null && diffFingerprint !== workingGoal.lastDiffFingerprint);
      const nextConsecutiveNoProgress =
        workingGoal.lastDiffFingerprint == null
          ? 0
          : madeProgress
            ? 0
            : workingGoal.consecutiveNoProgress + 1;

      if (workingGoal.currentIteration >= workingGoal.maxIterations) {
        const blockedAt = new Date().toISOString();
        const blockedGoal: TaskGoalContract = {
          ...workingGoal,
          status: 'blocked',
          consecutiveNoProgress: nextConsecutiveNoProgress,
          lastDiffFingerprint: diffFingerprint,
          lastDecisionReason: `${verifyFailurePrefix}已达到最大自治轮次上限 (${workingGoal.maxIterations}/${workingGoal.maxIterations})，已自动熔断等待人工确认`,
          history: appendGoalHistory(workingGoal.history, {
            round: workingGoal.currentIteration,
            ts: blockedAt,
            sessionId: latestPrimary?.id ?? null,
            outcome: 'blocked_max_iterations',
            reason: '达到最大自治轮次上限',
            diffFingerprint,
          }),
          updatedAt: blockedAt,
        };
        await this.persistAndBroadcastGoal(task, blockedGoal, {
          expectedGoal: verificationSnapshot,
          syncArtifact: true,
          timelineStatus: 'blocked',
          timelineSummary: blockedGoal.lastDecisionReason ?? '',
        });
        return;
      }

      if (nextConsecutiveNoProgress >= 3) {
        const blockedAt = new Date().toISOString();
        const blockedGoal: TaskGoalContract = {
          ...workingGoal,
          status: 'blocked',
          consecutiveNoProgress: nextConsecutiveNoProgress,
          lastDiffFingerprint: diffFingerprint,
          lastDecisionReason: `${verifyFailurePrefix}连续 3 轮无代码变更或验收进展（疑似环境阻塞或死循环），已自动熔断暂停`,
          history: appendGoalHistory(workingGoal.history, {
            round: workingGoal.currentIteration,
            ts: blockedAt,
            sessionId: latestPrimary?.id ?? null,
            outcome: 'blocked_thrash',
            reason: '连续 3 轮无进展，防死循环熔断',
            diffFingerprint,
          }),
          updatedAt: blockedAt,
        };
        await this.persistAndBroadcastGoal(task, blockedGoal, {
          expectedGoal: verificationSnapshot,
          syncArtifact: true,
          timelineStatus: 'blocked',
          timelineSummary: blockedGoal.lastDecisionReason ?? '',
        });
        return;
      }

      // Advance to next autonomous iteration immediately (0-cron wait!)
      const nextRound = workingGoal.currentIteration + 1;
      const nowIso = new Date().toISOString();
      const outcome =
        reasonCode === 'verify_failed'
          ? 'continued_verify_failed'
          : reasonCode === 'unchecked_ac'
            ? 'continued_unchecked_ac'
            : 'continued_missing_sentinel';

      const ctxUsage = extractSessionContextPercent(
        (latestPrimary?.tokenUsageJson ?? null) as Record<string, unknown> | null,
        task.harness,
      );
      const shouldRotateContext = Boolean(
        workingGoal.autoRotateContext &&
          ctxUsage &&
          ctxUsage.percent >= workingGoal.contextRotatePercent,
      );

      const provisionalGoal: TaskGoalContract = {
        ...workingGoal,
        currentIteration: nextRound,
        consecutiveNoProgress: nextConsecutiveNoProgress,
        lastDiffFingerprint: diffFingerprint,
        updatedAt: nowIso,
      };
      const built = buildGoalContinuationPrompts({
        goal: provisionalGoal,
        reasonCode,
        rejectedEmptyEvidenceIds,
        verifyExitCode: verifyExitCodeForFollowup,
        verifyOutput: verifyOutputForFollowup,
      });

      const finalReason = shouldRotateContext && ctxUsage
        ? `${verifyFailurePrefix}上下文达 ${ctxUsage.percent}%（阈值 ${provisionalGoal.contextRotatePercent}%），已自动通过便携 Handoff 换新会话接力第 ${nextRound}/${provisionalGoal.maxIterations} 轮`
        : built.decisionSummary;

      const updatedGoal: TaskGoalContract = {
        ...provisionalGoal,
        lastDecisionReason: finalReason,
        history: appendGoalHistory(workingGoal.history, {
          round: nextRound,
          ts: nowIso,
          sessionId: latestPrimary?.id ?? null,
          outcome: shouldRotateContext ? 'context_rotated' : outcome,
          reason: finalReason,
          ...(verifyExitCodeForFollowup !== undefined ? { verifyExitCode: verifyExitCodeForFollowup } : {}),
          ...(verifyOutputForFollowup ? { verifyOutputSnippet: verifyOutputForFollowup.slice(-400) } : {}),
          diffFingerprint,
        }),
      };

      const persistedTask = await this.persistAndBroadcastGoal(task, updatedGoal, {
        expectedGoal: verificationSnapshot,
        syncArtifact: true,
        ...(shouldRotateContext
          ? {
              timelineStatus: 'context_rotated',
              timelineSummary: finalReason,
            }
          : {}),
      });

      if (shouldRotateContext) {
        await this.deps.sessionService.switchExecutor(persistedTask, this.deps.taskService, {
          targetHarness: persistedTask.harness as HarnessKind,
          targetChannelId: persistedTask.channelId ?? null,
          targetModel: persistedTask.model,
          targetEffort: persistedTask.effort,
          forceFreshSession: true,
          followUpPrompt: built.wirePrompt,
          reason: `目标模式高水位自动换窗接力 (${ctxUsage?.percent ?? 0}%)`,
          actor: 'system:goal-engine',
        });
      } else {
        await this.deps.sessionService.sendMessage(
          persistedTask,
          built.visiblePrompt,
          undefined,
          'system:goal-engine',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { wirePromptOverride: built.wirePrompt },
        );
      }
    } finally {
      this.activeEvaluations.delete(info.taskId);
      const pendingNext = this.pendingReevaluations.get(info.taskId);
      if (pendingNext) {
        this.pendingReevaluations.delete(info.taskId);
        if (!this.stopped) {
          this.scheduleTurnEvaluation(pendingNext);
        }
      }
    }
  }
}
