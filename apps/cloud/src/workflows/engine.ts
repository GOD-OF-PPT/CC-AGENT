import crypto from 'node:crypto';
import {
  createWSFrame,
  type HarnessKind,
  type PermissionLevel,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import { isDroidCoreModel } from '../channels/factorySubscription.js';
import type { ModelChannelService } from '../channels/service.js';
import { isExhaustedRateLimitEventPayload } from '../context/ledger.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  hostEvents,
  hosts,
  modelChannels,
  modelGroups,
  projects,
  quotaStates,
  sessions,
  stepRuns,
  tasks,
  threadQueueItems,
  workflowRuns,
  workflows,
  type TaskRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { PushService } from '../push/service.js';
import { DEFAULT_MODEL_GROUPS, type ModelGroupMember } from '../quotas/routes.js';
import { SessionHandoffAbortedError, type SessionService } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import {
  resolveLiveHarnessModel,
  type RoleBinding,
  type RoleFallbackTarget,
  type TeamService,
} from '../teams/routes.js';

export interface WorkflowStepDef {
  name: string;
  role?: string;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  promptTemplate: string;
  outputArtifact?: string;
  reviewGate?: boolean;
  loopBackToStep?: number;
  maxLoops?: number | null; // null = unlimited (D34)
  fallbacks?: RoleFallbackTarget[];
}

export interface SharedQuotaDecision {
  active: boolean;
  role: string;
  priority: number;
  quotaStatus: string;
  throttleMultiplier: number;
  downgradeModel?: string;
  downgradeEffort?: string;
  reason: string;
}

const QUOTA_ERROR_TEXT_RE =
  /rate[_ -]?limit|quota|too many requests|\b429\b|usage limit|credit balance|exhausted/i;

function isQuotaErrorPayload(p: Record<string, unknown>): boolean {
  const candidates = [p.message, p.error, p.reason, p.detail, p.text];
  for (const c of candidates) {
    if (typeof c === 'string' && QUOTA_ERROR_TEXT_RE.test(c)) return true;
  }
  return false;
}

function isQuotaRowStillExhausted(row: { status: string; resetAt?: Date | string | null }): boolean {
  if (row.status !== 'exhausted') return false;
  if (row.resetAt) {
    const ts = row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
    if (Number.isFinite(ts) && ts <= Date.now()) {
      return false;
    }
  }
  return true;
}

function isIsoFutureOrUnknown(iso?: string | null): boolean {
  if (!iso || !iso.trim()) return true;
  const ts = Date.parse(iso);
  return !Number.isFinite(ts) || ts > Date.now();
}

export interface ExecutorAvailabilityResult {
  available: boolean;
  exhausted: boolean;
  autoSwitchAllowed: boolean;
  reason: string | null;
  channelName?: string;
}

const ROLE_PRIORITIES: Record<string, number> = {
  orchestrator: 1,
  implementer: 2,
  designer: 2,
  reviewer: 3,
  supervisor: 4,
};

/**
 * Shared Quota Protection (FR-QUO-07):
 * When multiple roles share the same subscription harness and quota hits `warning` (>=80%)
 * or `exhausted`, lower-priority roles (default `supervisor`) throttle polling frequency
 * and/or downgrade to a lighter model/effort to preserve quota for critical roles.
 */
export async function evaluateSharedQuotaProtection(
  db: AppDb,
  hostId: string,
  harness: string,
  role: string,
): Promise<SharedQuotaDecision> {
  const normRole = role.toLowerCase();
  const priority = ROLE_PRIORITIES[normRole] ?? 3;
  const rows = (
    await db
      .select()
      .from(quotaStates)
      .where(and(eq(quotaStates.hostId, hostId), eq(quotaStates.harness, harness)))
  ).filter((r) => !r.modelKey.startsWith('channel:'));

  const nowMs = Date.now();
  const isRowStillWarning = (row: { status: string; resetAt?: Date | string | null }): boolean => {
    if (row.status !== 'warning') return false;
    if (row.resetAt) {
      const ts = row.resetAt instanceof Date ? row.resetAt.getTime() : Date.parse(String(row.resetAt));
      if (Number.isFinite(ts) && ts <= nowMs) return false;
    }
    return true;
  };
  const worstExhausted = rows.find((r) => isQuotaRowStillExhausted(r));
  const worstWarning = rows.find((r) => isRowStillWarning(r));
  const status = worstExhausted ? 'exhausted' : worstWarning ? 'warning' : 'normal';

  if (status === 'warning' || status === 'exhausted') {
    if (priority >= 4) {
      return {
        active: true,
        role: normRole,
        priority,
        quotaStatus: status,
        throttleMultiplier: status === 'exhausted' ? 4 : 2,
        downgradeModel: harness === 'claude' ? 'sonnet' : undefined,
        downgradeEffort: 'low',
        reason: `Shared ${harness} subscription in ${status} state; throttling ${normRole} and downgrading effort to protect higher-priority roles`,
      };
    }
    if (priority === 3) {
      return {
        active: true,
        role: normRole,
        priority,
        quotaStatus: status,
        throttleMultiplier: 1.5,
        downgradeEffort: 'medium',
        reason: `Shared ${harness} subscription in ${status} state; reducing ${normRole} effort to medium`,
      };
    }
  }

  return {
    active: false,
    role: normRole,
    priority,
    quotaStatus: status,
    throttleMultiplier: 1,
    reason: 'Quota healthy or high-priority role protected',
  };
}

export function validateWorkflowSteps(steps: WorkflowStepDef[]): string | null {
  if (!Array.isArray(steps) || steps.length === 0) {
    return '工作流至少需要包含 1 个步骤';
  }
  if (steps.length > 12) {
    return '工作流步骤数量不能超过 12 步';
  }
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s.name !== 'string' || !s.name.trim()) {
      return `第 ${i + 1} 步缺少步骤名称`;
    }
    if (typeof s.promptTemplate !== 'string' || !s.promptTemplate.trim()) {
      return `步骤「${s.name.trim()}」缺少 Prompt 模板`;
    }
    if (s.loopBackToStep !== undefined && s.loopBackToStep !== null) {
      if (!Number.isInteger(s.loopBackToStep) || s.loopBackToStep < 0 || s.loopBackToStep >= i) {
        return `步骤「${s.name.trim()}」的循环回跳目标必须指向更早的步骤（01 ~ ${String(i).padStart(2, '0')}）`;
      }
    }
    if (s.maxLoops !== undefined && s.maxLoops !== null) {
      if (!Number.isInteger(s.maxLoops) || s.maxLoops < 1 || s.maxLoops > 50) {
        return `步骤「${s.name.trim()}」的最大循环次数必须为 1~50 的整数或不限`;
      }
    }
    if (s.fallbacks !== undefined) {
      if (!Array.isArray(s.fallbacks) || s.fallbacks.length > 6) {
        return `步骤「${s.name.trim()}」的备选模型最多配置 6 个`;
      }
      for (const fb of s.fallbacks) {
        if (!fb || typeof fb.model !== 'string' || !fb.model.trim()) {
          return `步骤「${s.name.trim()}」存在缺少模型名称的备选配置`;
        }
      }
    }
  }
  return null;
}

const BUILTIN_WORKFLOW_STEPS: WorkflowStepDef[] = [
  {
    name: '规划',
    role: 'orchestrator',
    harness: 'claude',
    model: 'opus',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_PLAN] 请分析任务「{{task_title}}」的目标并输出详细实施计划：\n\n{{task_goal}}',
    outputArtifact: 'plan.md',
  },
  {
    name: '实现',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_IMPL] 请按照以下规划在当前 worktree 中实现代码与测试：\n\n{{plan}}',
  },
  {
    name: '审查',
    role: 'reviewer',
    harness: 'droid',
    model: 'claude-opus-5-5',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_REVIEW] 请独立审查以下变更并在末尾输出 `VERDICT: PASS` 或 `VERDICT: NEEDS_CHANGES`：\n\n{{diff_summary}}',
    outputArtifact: 'review.md',
    reviewGate: true,
  },
  {
    name: '修复',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_FIX] 请根据审查报告逐条修复问题：\n\n{{review}}',
    loopBackToStep: 2,
    maxLoops: 3,
  },
];

const BUILTIN_BUGFIX_STEPS: WorkflowStepDef[] = [
  {
    name: '根因诊断',
    role: 'orchestrator',
    harness: 'claude',
    model: 'opus',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_DIAGNOSE] 请针对缺陷「{{task_title}}」进行只读复现与根因排查，定位触发条件、影响范围并给出最小修复方案与回归测试点：\n\n{{task_goal}}',
    outputArtifact: 'plan.md',
  },
  {
    name: '最小修复与测试',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_IMPL] 请依据以下根因诊断实施最小化修复，并补充可稳定复现与验证的回归测试：\n\n{{plan}}',
  },
  {
    name: '独立回归审查',
    role: 'reviewer',
    harness: 'droid',
    model: 'claude-opus-5-5',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_REVIEW] 请严格审查以下缺陷修复的边界条件、副作用及回归测试覆盖，并在末尾输出 `VERDICT: PASS` 或 `VERDICT: NEEDS_CHANGES`：\n\n{{diff_summary}}',
    outputArtifact: 'review.md',
    reviewGate: true,
  },
  {
    name: '补充修复',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_FIX] 请根据审查意见补充修复与测试验证：\n\n{{review}}',
    loopBackToStep: 2,
    maxLoops: 3,
  },
];

const BUILTIN_AUDIT_STEPS: WorkflowStepDef[] = [
  {
    name: '架构与实现审查',
    role: 'reviewer',
    harness: 'claude',
    model: 'opus',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_AUDIT_ARCH] 请在只读模式下审查任务「{{task_title}}」涉及的架构设计、代码规范、可维护性与潜在缺陷，不要修改仓库文件：\n\n{{task_goal}}',
    outputArtifact: 'plan.md',
  },
  {
    name: '边界与安全终审',
    role: 'orchestrator',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_AUDIT_SECURITY] 请基于初审结论进一步交叉复核并发边界、异常兜底、安全风险与性能隐患，输出带优先级与文件路径的最终审查报告：\n\n{{plan}}\n\n原始审查目标：\n{{task_goal}}',
    outputArtifact: 'review.md',
  },
];

const BUILTIN_REFACTOR_STEPS: WorkflowStepDef[] = [
  {
    name: '重构方案与基线',
    role: 'orchestrator',
    harness: 'claude',
    model: 'opus',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_REFACTOR_PLAN] 请针对重构目标「{{task_title}}」梳理现有依赖、不变量与分步迁移方案，并列出必须通过的基线测试命令：\n\n{{task_goal}}',
    outputArtifact: 'plan.md',
  },
  {
    name: '小步重构与验证',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_REFACTOR_IMPL] 请按方案小步实施重构，保持对外行为等价并运行类型检查与测试套件：\n\n{{plan}}',
  },
  {
    name: '行为等价审查',
    role: 'reviewer',
    harness: 'droid',
    model: 'claude-opus-5-5',
    effort: 'high',
    permissionLevel: 'read_only',
    promptTemplate:
      '[WORKFLOW_REVIEW] 请核对以下重构变更是否破坏兼容接口、引入隐蔽行为回归或遗漏测试，并在末尾输出 `VERDICT: PASS` 或 `VERDICT: NEEDS_CHANGES`：\n\n{{diff_summary}}',
    outputArtifact: 'review.md',
    reviewGate: true,
  },
  {
    name: '回归修正',
    role: 'implementer',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    promptTemplate:
      '[WORKFLOW_FIX] 请根据行为等价审查报告逐项修正并重新验证测试：\n\n{{review}}',
    loopBackToStep: 2,
    maxLoops: 3,
  },
];

const BUILTIN_WORKFLOW_TEMPLATES = [
  {
    id: 'wf_builtin_pirf',
    slug: 'builtin-plan-impl-review-fix',
    name: '规划 → 实现 → 审查 → 修复（循环）',
    description:
      '标准功能研发闭环：规划方案 → Worktree 编码实现 → 异构独立审查 → 打回自动修复（默认最多 3 轮防无限烧钱）。',
    stepsJson: BUILTIN_WORKFLOW_STEPS,
    isBuiltin: true,
  },
  {
    id: 'wf_builtin_bugfix',
    slug: 'builtin-bugfix-diagnose-verify',
    name: '缺陷诊断 → 最小修复 → 独立审查',
    description:
      '疑难 Bug 修复闭环：只读复现定位根因 → 最小化改动并补齐回归测试 → 独立审查验证（默认最多 3 轮）。',
    stepsJson: BUILTIN_BUGFIX_STEPS,
    isBuiltin: true,
  },
  {
    id: 'wf_builtin_audit',
    slug: 'builtin-readonly-code-audit',
    name: '只读代码审查（架构规范 + 边界安全）',
    description:
      '双模型只读审计流水线：不改写任何文件，默认当前目录原地运行，依次输出架构规范与边界安全终审报告。',
    stepsJson: BUILTIN_AUDIT_STEPS,
    isBuiltin: true,
  },
  {
    id: 'wf_builtin_refactor',
    slug: 'builtin-safe-refactor-loop',
    name: '安全重构流水线（基线 → 重构 → 审查）',
    description:
      '可控增量重构：先定边界与基线测试 → Worktree 小步实施 → 独立审查行为等价性并循环收敛。',
    stepsJson: BUILTIN_REFACTOR_STEPS,
    isBuiltin: true,
  },
] as const;

interface ActiveStepTracker {
  workflowRunId: string;
  stepRunId: string;
  taskId: string;
  stepIndex: number;
  iteration: number;
  steps: WorkflowStepDef[];
  collectedText: string[];
}

export class WorkflowEngine {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService: TaskService;
  private readonly sessionService: SessionService;
  private readonly contextService: ContextService;
  private readonly push: PushService;
  private teamService: TeamService | null = null;
  private channelService: ModelChannelService | null = null;
  private readonly activeStepsBySession = new Map<string, ActiveStepTracker>();
  private readonly reconcilingRunIds = new Set<string>();
  private readonly switchingTasks = new Set<string>();
  private readonly handledAutoSwitchSessions = new Set<string>();
  private readonly runHandoffChains = new Map<string, Promise<unknown>>();
  private readonly cancellingRuns = new Set<string>();

  /** Serializes auto-switch handoffs and cancellation for the same workflow run. */
  private withRunHandoff<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.runHandoffChains.get(runId) ?? Promise.resolve();
    const chained = previous.catch(() => {}).then(fn);
    this.runHandoffChains.set(runId, chained);
    return chained.finally(() => {
      if (this.runHandoffChains.get(runId) === chained) {
        this.runHandoffChains.delete(runId);
      }
    });
  }

  private async isWorkflowRunCancelled(runId: string): Promise<boolean> {
    if (this.cancellingRuns.has(runId)) return true;
    const [run] = await this.db
      .select({ status: workflowRuns.status })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, runId))
      .limit(1);
    return !run || run.status === 'cancelled';
  }

  constructor(
    db: AppDb,
    hub: HostHub,
    taskService: TaskService,
    sessionService: SessionService,
    contextService: ContextService,
    push: PushService,
  ) {
    this.db = db;
    this.hub = hub;
    this.taskService = taskService;
    this.sessionService = sessionService;
    this.contextService = contextService;
    this.push = push;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
    this.hub.onHostOnline?.((hostId, meta) => {
      void this.reconcileRunningWorkflows(hostId, {
        hostProcessRestarted: Boolean(meta?.processRestarted),
      }).catch(() => {});
    });
    this.sessionService.onSoftBudgetExceeded(({ taskId, sessionId }) => {
      void (async () => {
        const trackerBefore = sessionId ? this.activeStepsBySession.get(sessionId) : undefined;
        const switched = await this.maybeAutoSwitch(taskId, sessionId, trackerBefore?.workflowRunId);
        if (!switched && sessionId) {
          const tracker = this.activeStepsBySession.get(sessionId);
          if (tracker) {
            this.activeStepsBySession.delete(sessionId);
            const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
            if (task) {
              await this.sessionService.interruptTask(task, 'system:quota_pause').catch(() => {});
            }
            await this.pauseWorkflowRunForQuota(
              tracker.workflowRunId,
              tracker.taskId,
              '当前自定义渠道已达到预算上限且无可用备选渠道，工作流已暂停',
              tracker.stepRunId,
            );
          }
        }
      })().catch(() => {});
    });
  }

  setTeamService(teamService: TeamService): void {
    this.teamService = teamService;
  }

  setChannelService(channelService: ModelChannelService): void {
    this.channelService = channelService;
  }

  private async loadWorkflowStepsForTask(task: TaskRow, workflowId: string): Promise<WorkflowStepDef[]> {
    const ref = task.sourceRefJson && typeof task.sourceRefJson === 'object' ? (task.sourceRefJson as Record<string, unknown>) : null;
    if (Array.isArray(ref?.stepsSnapshot) && ref.stepsSnapshot.length > 0) return ref.stepsSnapshot as WorkflowStepDef[];
    const [wf] = await this.db.select().from(workflows).where(eq(workflows.id, workflowId)).limit(1);
    return (wf?.stepsJson ?? []) as WorkflowStepDef[];
  }

  private async loadPersistedSessionAssistantText(sessionId: string): Promise<string[]> {
    const evRows = await this.db
      .select({ payloadJson: hostEvents.payloadJson })
      .from(hostEvents)
      .where(and(eq(hostEvents.sessionId, sessionId), eq(hostEvents.eventType, 'message')))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
    const out: string[] = [];
    for (const r of evRows) {
      const p = (r.payloadJson ?? {}) as Record<string, unknown>;
      if (p.role !== 'user' && typeof p.text === 'string' && p.text) out.push(p.text);
    }
    return out;
  }

  private async rehydrateStepTrackerForSession(sessionId: string): Promise<ActiveStepTracker | null> {
    const existing = this.activeStepsBySession.get(sessionId);
    if (existing) return existing;
    const [activeStepRun] = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.sessionId, sessionId), eq(stepRuns.status, 'running')))
      .orderBy(desc(stepRuns.startedAt))
      .limit(1);
    if (!activeStepRun) return null;
    const [run] = await this.db
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.id, activeStepRun.workflowRunId), eq(workflowRuns.status, 'running')))
      .limit(1);
    if (!run) return null;
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1);
    if (!task) return null;
    const steps = await this.loadWorkflowStepsForTask(task, run.workflowId);
    if (steps.length === 0) return null;
    const collectedText = await this.loadPersistedSessionAssistantText(sessionId);
    const tracker: ActiveStepTracker = {
      workflowRunId: run.id,
      stepRunId: activeStepRun.id,
      taskId: task.id,
      stepIndex: activeStepRun.stepIndex,
      iteration: activeStepRun.iteration,
      steps,
      collectedText,
    };
    this.activeStepsBySession.set(sessionId, tracker);
    return tracker;
  }

  /** Self-heals `running` workflow runs across Cloud restarts and Host disconnects. */
  async reconcileRunningWorkflows(
    hostId?: string,
    opts?: { hostProcessRestarted?: boolean },
  ): Promise<{ rehydrated: number; pausedInterrupted: number; advancedSettled: number }> {
    const runningRuns = await this.db.select().from(workflowRuns).where(eq(workflowRuns.status, 'running'));
    if (runningRuns.length === 0) return { rehydrated: 0, pausedInterrupted: 0, advancedSettled: 0 };

    const hostProcessRestarted = Boolean(opts?.hostProcessRestarted);
    let rehydrated = 0;
    let pausedInterrupted = 0;
    let advancedSettled = 0;

    const pauseInterruptedRun = async (runId: string, taskId: string, stepIndex: number, stepRunId?: string) => {
      for (const [sid, tracker] of this.activeStepsBySession.entries()) {
        if (tracker.workflowRunId === runId) this.activeStepsBySession.delete(sid);
      }
      const now = new Date();
      if (stepRunId) {
        await this.db
          .update(stepRuns)
          .set({ status: 'paused', verdict: 'INTERRUPTED', endedAt: now })
          .where(and(eq(stepRuns.id, stepRunId), eq(stepRuns.status, 'running')));
      }
      const transitioned = await this.db
        .update(workflowRuns)
        .set({ status: 'paused', currentStepIndex: stepIndex })
        .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'running')))
        .returning({ id: workflowRuns.id });
      if (transitioned.length === 0) return;
      await this.db.update(tasks).set({ status: 'review', updatedAt: now }).where(eq(tasks.id, taskId));
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId,
          workflowRunId: runId,
          workflowStatus: 'paused',
          status: 'review',
          pauseReason: hostProcessRestarted
            ? '宿主机进程重启导致当前步骤中断，工作流已安全暂停，可一键继续运行'
            : '宿主机断连或服务重启导致当前步骤中断，工作流已安全暂停，可一键继续运行',
        }),
      );
      pausedInterrupted += 1;
    };

    for (const run of runningRuns) {
      if (this.reconcilingRunIds.has(run.id)) continue;
      this.reconcilingRunIds.add(run.id);
      try {
        const [task] = await this.db.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1);
        if (!task) {
          for (const [sid, tracker] of this.activeStepsBySession.entries()) {
            if (tracker.workflowRunId === run.id) this.activeStepsBySession.delete(sid);
          }
          await this.db.update(workflowRuns).set({ status: 'cancelled', endedAt: new Date() }).where(eq(workflowRuns.id, run.id));
          continue;
        }
        if (hostId && task.hostId !== hostId) continue;

        const [activeStepRun] = await this.db
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.workflowRunId, run.id), eq(stepRuns.status, 'running')))
          .orderBy(desc(stepRuns.startedAt))
          .limit(1);
        if (!activeStepRun || !activeStepRun.sessionId) {
          await pauseInterruptedRun(run.id, task.id, run.currentStepIndex ?? 0, activeStepRun?.id);
          continue;
        }

        const [ses] = await this.db.select().from(sessions).where(eq(sessions.id, activeStepRun.sessionId)).limit(1);
        const isLiveSessionStatus =
          Boolean(ses) &&
          (ses!.status === 'starting' || ses!.status === 'running' || ses!.status === 'waiting_approval');
        if (isLiveSessionStatus && !hostProcessRestarted) {
          if (!this.activeStepsBySession.has(ses!.id) && (await this.rehydrateStepTrackerForSession(ses!.id))) {
            rehydrated += 1;
          }
          continue;
        }

        if (ses && (ses.status === 'idle' || ses.status === 'completed' || ses.status === 'released')) {
          if (!this.hub.isHostOnline(task.hostId)) continue;
          const existingTracker = this.activeStepsBySession.get(ses.id);
          this.activeStepsBySession.delete(ses.id);
          const steps = existingTracker?.steps ?? (await this.loadWorkflowStepsForTask(task, run.workflowId));
          if (steps.length > 0) {
            const collectedText =
              existingTracker && existingTracker.collectedText.length > 0
                ? existingTracker.collectedText
                : await this.loadPersistedSessionAssistantText(ses.id);
            await this.completeWorkflowStep({
              workflowRunId: run.id,
              stepRunId: activeStepRun.id,
              taskId: task.id,
              stepIndex: activeStepRun.stepIndex,
              iteration: activeStepRun.iteration,
              steps,
              collectedText,
            });
            advancedSettled += 1;
          }
          continue;
        }

        await pauseInterruptedRun(run.id, task.id, activeStepRun.stepIndex, activeStepRun.id);
      } finally {
        this.reconcilingRunIds.delete(run.id);
      }
    }

    return { rehydrated, pausedInterrupted, advancedSettled };
  }

  async seedBuiltins(): Promise<void> {
    for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
      await this.db
        .insert(workflows)
        .values({
          id: tpl.id,
          slug: tpl.slug,
          name: tpl.name,
          description: tpl.description,
          stepsJson: [...tpl.stepsJson],
          isBuiltin: tpl.isBuiltin,
        })
        .onConflictDoNothing({ target: workflows.slug });
    }
  }

  private evaluateExecutorAvailabilityFromSnapshots(
    hostId: string,
    harness: string,
    channelId: string | null | undefined,
    candidateModel: string | undefined,
    snapshots: {
      installedByHarness: Map<string, boolean>;
      quotas: Array<typeof quotaStates.$inferSelect>;
      channelsById: Map<string, typeof modelChannels.$inferSelect>;
    },
  ): ExecutorAvailabilityResult {
    const cid = channelId?.trim() ? channelId.trim() : null;
    const hostSupportsChannels =
      !this.hub.isHostOnline(hostId) || this.hub.hasHostCapability(hostId, 'channels.custom');
    const hostSupportsFactorySub =
      !this.hub.isHostOnline(hostId) ||
      this.hub.hasHostCapability(hostId, 'channels.factory_subscription');

    if (cid) {
      if (!hostSupportsChannels) {
        return {
          available: false,
          exhausted: false,
          autoSwitchAllowed: true,
          reason: '目标宿主机版本过旧，不支持自定义模型渠道 (channels.custom)',
        };
      }
      const ch = snapshots.channelsById.get(cid);
      if (!ch || !ch.enabled) {
        return {
          available: false,
          exhausted: false,
          autoSwitchAllowed: true,
          reason: '指定的自定义渠道不存在或已停用',
        };
      }
      if (snapshots.installedByHarness.get(ch.carrierHarness) === false) {
        return {
          available: false,
          exhausted: false,
          autoSwitchAllowed: true,
          channelName: ch.name,
          reason: `渠道「${ch.name}」的承载 CLI (${ch.carrierHarness}) 未在目标宿主机安装`,
        };
      }
      const qRows = snapshots.quotas.filter((q) => q.modelKey === `channel:${cid}`);
      if (ch.wireProtocol === 'factory_subscription') {
        if (!hostSupportsFactorySub) {
          return {
            available: false,
            exhausted: false,
            autoSwitchAllowed: true,
            channelName: ch.name,
            reason: `目标宿主机不支持 Factory 订阅渠道「${ch.name}」`,
          };
        }
        const qRow = qRows[0];
        const fp = (qRow?.detailJson as Record<string, unknown> | null | undefined)?.factoryPools as
          | {
              standard?: { exhausted?: boolean; primaryResetAt?: string | null; resetAt?: string | null };
              core?: { exhausted?: boolean; primaryResetAt?: string | null; resetAt?: string | null };
            }
          | undefined;
        if (fp?.standard && fp?.core) {
          const isCore = isDroidCoreModel(candidateModel);
          const pool = isCore ? fp.core : fp.standard;
          if (pool.exhausted && isIsoFutureOrUnknown(pool.primaryResetAt ?? pool.resetAt)) {
            return {
              available: false,
              exhausted: true,
              autoSwitchAllowed: true,
              channelName: ch.name,
              reason: `渠道「${ch.name}」的 ${isCore ? 'Droid Core' : 'Standard'} 配额池已耗尽`,
            };
          }
          return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null, channelName: ch.name };
        }
        if (qRow && isQuotaRowStillExhausted(qRow)) {
          return {
            available: false,
            exhausted: true,
            autoSwitchAllowed: true,
            channelName: ch.name,
            reason: `渠道「${ch.name}」订阅额度已耗尽`,
          };
        }
        return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null, channelName: ch.name };
      }

      const exhaustedRows = qRows.filter((q) => isQuotaRowStillExhausted(q));
      if (exhaustedRows.length > 0) {
        const softOnly = exhaustedRows.every((q) => q.source === 'soft_budget');
        return {
          available: false,
          exhausted: true,
          autoSwitchAllowed: softOnly ? ch.budgetJson?.autoSwitchOnExceed !== false : true,
          channelName: ch.name,
          reason: softOnly
            ? `渠道「${ch.name}」已达到软预算上限`
            : `渠道「${ch.name}」上游额度已耗尽`,
        };
      }
      return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null, channelName: ch.name };
    }

    if (snapshots.installedByHarness.get(harness) === false) {
      return {
        available: false,
        exhausted: false,
        autoSwitchAllowed: true,
        reason: `宿主机未安装 ${harness} CLI`,
      };
    }

    const harnessRows = snapshots.quotas.filter(
      (q) => q.harness === harness && !q.modelKey.startsWith('channel:'),
    );
    if (harnessRows.length === 0) {
      return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null };
    }

    if (harness === 'antigravity') {
      const lowModel = (candidateModel ?? '').toLowerCase();
      const targetPool =
        lowModel.includes('claude') || lowModel.includes('gpt')
          ? 'claude-gpt-models'
          : lowModel.includes('gemini')
            ? 'gemini-models'
            : '';
      if (targetPool) {
        const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
        if (poolRow) {
          if (isQuotaRowStillExhausted(poolRow)) {
            return {
              available: false,
              exhausted: true,
              autoSwitchAllowed: true,
              reason: `Antigravity (${targetPool === 'claude-gpt-models' ? 'Claude/GPT 池' : 'Gemini 池'}) 额度已耗尽`,
            };
          }
          return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null };
        }
      }
      if (harnessRows.every((q) => isQuotaRowStillExhausted(q))) {
        return {
          available: false,
          exhausted: true,
          autoSwitchAllowed: true,
          reason: 'Antigravity 全部模型池额度已耗尽',
        };
      }
      return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null };
    }

    if (harness === 'droid') {
      const isCore = isDroidCoreModel(candidateModel);
      const targetPool = isCore ? 'core-models' : 'standard-models';
      const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
      if (poolRow) {
        if (isQuotaRowStillExhausted(poolRow)) {
          return {
            available: false,
            exhausted: true,
            autoSwitchAllowed: true,
            reason: `Factory Droid (${isCore ? 'Droid Core 池' : 'Standard 池'}) 额度已耗尽`,
          };
        }
        return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null };
      }
    }

    if (harnessRows.some((q) => isQuotaRowStillExhausted(q))) {
      return {
        available: false,
        exhausted: true,
        autoSwitchAllowed: true,
        reason: `${harness} 订阅额度已耗尽`,
      };
    }
    return { available: true, exhausted: false, autoSwitchAllowed: true, reason: null };
  }

  async checkExecutorAvailability(
    hostId: string,
    harness: string,
    channelId: string | null | undefined,
    candidateModel?: string,
  ): Promise<ExecutorAvailabilityResult> {
    const [quotas, channels, hostRows] = await Promise.all([
      this.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId)),
      this.db.select().from(modelChannels),
      this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1),
    ]);
    const installedByHarness = new Map<string, boolean>();
    const rawClis = hostRows[0]?.clisJson;
    if (Array.isArray(rawClis)) {
      for (const cli of rawClis) {
        if (!cli || typeof cli !== 'object') continue;
        const obj = cli as { kind?: unknown; installed?: unknown };
        if (typeof obj.kind === 'string' && typeof obj.installed === 'boolean') {
          installedByHarness.set(obj.kind, obj.installed);
        }
      }
    }
    const channelsById = new Map(channels.map((c) => [c.id, c]));
    const base = this.evaluateExecutorAvailabilityFromSnapshots(hostId, harness, channelId, candidateModel, {
      installedByHarness,
      quotas,
      channelsById,
    });
    if (!base.available) return base;

    const cid = channelId?.trim() ? channelId.trim() : null;
    if (cid && this.channelService) {
      const ch = channelsById.get(cid);
      if (
        ch &&
        ch.wireProtocol !== 'factory_subscription' &&
        ((ch.budgetJson?.maxTokens ?? 0) > 0 || (ch.budgetJson?.maxCostUsd ?? 0) > 0)
      ) {
        const soft = await this.channelService.evaluateSoftBudget(cid, hostId).catch(() => null);
        if (soft?.status === 'exhausted') {
          return {
            available: false,
            exhausted: true,
            autoSwitchAllowed: ch.budgetJson?.autoSwitchOnExceed !== false,
            channelName: ch.name,
            reason: `渠道「${ch.name}」已达到预算上限`,
          };
        }
      }
    }
    return base;
  }

  /**
   * Collects ranked fallback executor candidates following FR-QUO-04 priority:
   * -2) Explicit per-step `fallbacks` configured on the workflow step itself
   * -1) Team Role `fallbacks` (when running with a Team Template & Role)
   * 0) Factory Droid multi-subscription account rotation
   * 1) Equivalence model group (e.g. `opus-5.5`: claude <-> droid <-> antigravity)
   * 2) Project/default fallback chain (`gpt-6.2-sol` xhigh -> `gemini-4-neon` high -> `claude-opus-5-5` high)
   * 2.5) Factory Droid Standard -> Droid Core dual-pool fallback
   * 3) Any remaining installed, non-exhausted built-in harness or healthy custom channel.
   */
  private async collectFallbackCandidates(
    hostId: string,
    currentHarness: string,
    currentModel: string,
    currentChannelId: string | null = null,
    context?: {
      stepFallbacks?: RoleFallbackTarget[] | null;
      teamTemplateId?: string | null;
      role?: string | null;
    },
  ): Promise<Array<{ harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string }>> {
    const [dbGroups, quotas, channels, hostRows] = await Promise.all([
      this.db.select().from(modelGroups),
      this.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId)),
      this.db.select().from(modelChannels),
      this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1),
    ]);
    const groups =
      dbGroups.length > 0
        ? dbGroups
        : DEFAULT_MODEL_GROUPS.map((g) => ({
            id: `grp_${g.slug.replace(/[^a-z0-9]/g, '_')}`,
            slug: g.slug,
            name: g.name,
            kind: g.kind,
            membersJson: g.members,
          }));

    const channelsById = new Map(channels.map((c) => [c.id, c]));
    const factorySubChannels = channels
      .filter((c) => c.enabled && c.wireProtocol === 'factory_subscription')
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

    const installedByHarness = new Map<string, boolean>();
    const rawClis = hostRows[0]?.clisJson;
    if (Array.isArray(rawClis)) {
      for (const cli of rawClis) {
        if (!cli || typeof cli !== 'object') continue;
        const obj = cli as { kind?: unknown; installed?: unknown };
        if (typeof obj.kind === 'string' && typeof obj.installed === 'boolean') {
          installedByHarness.set(obj.kind, obj.installed);
        }
      }
    }

    const snapshots = { installedByHarness, quotas, channelsById };
    const softBudgetCache = new Map<string, boolean>();

    const isSameExec = (h: string, ch: string | null | undefined, candidateModel?: string) => {
      if (h !== currentHarness || (ch ?? null) !== (currentChannelId ?? null)) return false;
      if (candidateModel) {
        if (h === 'droid') {
          return isDroidCoreModel(candidateModel) === isDroidCoreModel(currentModel);
        }
        if (h === 'antigravity' && !(ch ?? null)) {
          const curIsCg =
            currentModel.toLowerCase().includes('claude') || currentModel.toLowerCase().includes('gpt');
          const candIsCg =
            candidateModel.toLowerCase().includes('claude') || candidateModel.toLowerCase().includes('gpt');
          return curIsCg === candIsCg;
        }
      }
      return true;
    };

    const isUnavailableAsync = async (
      harness: string,
      channelId?: string | null,
      candidateModel?: string,
    ): Promise<boolean> => {
      const base = this.evaluateExecutorAvailabilityFromSnapshots(
        hostId,
        harness,
        channelId,
        candidateModel,
        snapshots,
      );
      if (!base.available) return true;
      const cid = channelId?.trim() ? channelId.trim() : null;
      if (cid && this.channelService) {
        const ch = channelsById.get(cid);
        if (
          ch &&
          ch.wireProtocol !== 'factory_subscription' &&
          ((ch.budgetJson?.maxTokens ?? 0) > 0 || (ch.budgetJson?.maxCostUsd ?? 0) > 0)
        ) {
          let cached = softBudgetCache.get(cid);
          if (cached === undefined) {
            const soft = await this.channelService.evaluateSoftBudget(cid, hostId).catch(() => null);
            cached = soft?.status === 'exhausted';
            softBudgetCache.set(cid, cached);
          }
          if (cached) return true;
        }
      }
      return false;
    };

    const resolveBuiltIn = async (
      harness: HarnessKind,
      model: string,
      effort: string,
      via: string,
    ) => {
      const live = await resolveLiveHarnessModel(this.db, hostId, harness, model, effort).catch(() => ({
        model,
        effort,
      }));
      return {
        harness,
        channelId: null as string | null,
        model: live.model || model,
        effort: live.effort || effort,
        via,
      };
    };

    const seen = new Set<string>();
    const results: Array<{ harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string }> = [];
    const pushCandidate = (cand: { harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string }) => {
      const key = `${cand.harness}::${cand.channelId ?? 'native'}::${cand.model.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(cand);
    };

    // -2. Explicit per-step fallbacks configured directly on the workflow step take highest priority
    if (Array.isArray(context?.stepFallbacks) && context.stepFallbacks.length > 0) {
      for (const fb of context.stepFallbacks) {
        const fbCh = fb.channelId?.trim() ? fb.channelId.trim() : null;
        const fbHarness = fbCh
          ? ((channelsById.get(fbCh)?.carrierHarness as HarnessKind | undefined) ?? fb.harness)
          : fb.harness;
        if (!isSameExec(fbHarness, fbCh, fb.model) && !(await isUnavailableAsync(fbHarness, fbCh, fb.model))) {
          if (fbCh) {
            pushCandidate({
              harness: fbHarness,
              channelId: fbCh,
              model: fb.model,
              effort: fb.effort || 'high',
              via: 'step_fallback',
            });
          } else {
            pushCandidate(await resolveBuiltIn(fbHarness, fb.model, fb.effort || 'high', 'step_fallback'));
          }
        }
      }
    }

    // -1. Team Template Role fallbacks take priority when role context is known
    if (this.teamService && context?.role) {
      const tpl = await this.teamService.getTemplate(context.teamTemplateId).catch(() => null);
      const roleBindings = (tpl?.rolesJson ?? []) as RoleBinding[];
      const roleBinding = roleBindings.find((r) => r.role === context.role);
      if (roleBinding && Array.isArray(roleBinding.fallbacks)) {
        for (const fb of roleBinding.fallbacks) {
          const fbCh = fb.channelId?.trim() ? fb.channelId.trim() : null;
          const fbHarness = fbCh
            ? ((channelsById.get(fbCh)?.carrierHarness as HarnessKind | undefined) ?? fb.harness)
            : fb.harness;
          if (!isSameExec(fbHarness, fbCh, fb.model) && !(await isUnavailableAsync(fbHarness, fbCh, fb.model))) {
            if (fbCh) {
              pushCandidate({
                harness: fbHarness,
                channelId: fbCh,
                model: fb.model,
                effort: fb.effort || 'high',
                via: `role_fallback:${context.role}`,
              });
            } else {
              pushCandidate(await resolveBuiltIn(fbHarness, fb.model, fb.effort || 'high', `role_fallback:${context.role}`));
            }
          }
        }
      }
    }

    // 0. Factory Droid multi-subscription account rotation (same model, zero-handoff thread resume!)
    if (currentHarness === 'droid' && factorySubChannels.length > 0) {
      const targetModel = currentModel.trim() || 'claude-opus-5-5';
      for (const ch of factorySubChannels) {
        if (!isSameExec('droid', ch.id, targetModel) && !(await isUnavailableAsync('droid', ch.id, targetModel))) {
          pushCandidate({
            harness: 'droid',
            channelId: ch.id,
            model: targetModel,
            effort: 'high',
            via: `droid_account_rotation:${ch.slug}`,
          });
        }
      }
    }

    // 1. Same equivalence group first
    for (const grp of groups.filter((g) => g.kind === 'equivalence')) {
      const members = (grp.membersJson ?? []) as ModelGroupMember[];
      const belongs = members.some(
        (m) =>
          m.harness === currentHarness &&
          ((m.channelId ?? null) === (currentChannelId ?? null) ||
            (currentHarness === 'droid' &&
              Boolean(currentChannelId && channelsById.get(currentChannelId)?.wireProtocol === 'factory_subscription') &&
              !m.channelId)) &&
          (m.model.toLowerCase() === currentModel.toLowerCase() ||
            currentModel.toLowerCase().includes('opus') ||
            m.model.toLowerCase().includes('opus')),
      );
      if (belongs) {
        for (const cand of members) {
          const candCh = cand.channelId ?? null;
          const candHarness = candCh
            ? ((channelsById.get(candCh)?.carrierHarness as HarnessKind | undefined) ?? (cand.harness as HarnessKind))
            : (cand.harness as HarnessKind);
          if (!isSameExec(candHarness, candCh, cand.model) && !(await isUnavailableAsync(candHarness, candCh, cand.model))) {
            if (candCh) {
              pushCandidate({
                harness: candHarness,
                channelId: candCh,
                model: cand.model,
                effort: cand.effort || 'high',
                via: `equivalence:${grp.slug}`,
              });
            } else {
              pushCandidate(await resolveBuiltIn(candHarness, cand.model, cand.effort || 'high', `equivalence:${grp.slug}`));
            }
          }
          if (candHarness === 'droid' && !candCh) {
            for (const fch of factorySubChannels) {
              if (!isSameExec('droid', fch.id, cand.model) && !(await isUnavailableAsync('droid', fch.id, cand.model))) {
                pushCandidate({
                  harness: 'droid',
                  channelId: fch.id,
                  model: cand.model,
                  effort: cand.effort || 'high',
                  via: `equivalence:${grp.slug}`,
                });
              }
            }
          }
        }
      }
    }

    // 2. Fallback chain
    for (const grp of groups.filter((g) => g.kind === 'fallback_chain')) {
      const members = (grp.membersJson ?? []) as ModelGroupMember[];
      for (const cand of members) {
        const candCh = cand.channelId ?? null;
        const candHarness = candCh
          ? ((channelsById.get(candCh)?.carrierHarness as HarnessKind | undefined) ?? (cand.harness as HarnessKind))
          : (cand.harness as HarnessKind);
        if (!isSameExec(candHarness, candCh, cand.model) && !(await isUnavailableAsync(candHarness, candCh, cand.model))) {
          if (candCh) {
            pushCandidate({
              harness: candHarness,
              channelId: candCh,
              model: cand.model,
              effort: cand.effort || 'high',
              via: `fallback_chain:${grp.slug}`,
            });
          } else {
            pushCandidate(await resolveBuiltIn(candHarness, cand.model, cand.effort || 'high', `fallback_chain:${grp.slug}`));
          }
        }
        if (candHarness === 'droid' && !candCh) {
          for (const fch of factorySubChannels) {
            if (!isSameExec('droid', fch.id, cand.model) && !(await isUnavailableAsync('droid', fch.id, cand.model))) {
              pushCandidate({
                harness: 'droid',
                channelId: fch.id,
                model: cand.model,
                effort: cand.effort || 'high',
                via: `fallback_chain:${grp.slug}`,
              });
            }
          }
        }
      }
    }

    // 2.5 Factory Droid Standard -> Droid Core dual-pool fallback (open-weight pool)
    const pickCoreModelForChannel = (modelsJson: unknown): string => {
      if (Array.isArray(modelsJson)) {
        const preferred = modelsJson.find(
          (m) =>
            m &&
            typeof m === 'object' &&
            typeof (m as { id?: unknown }).id === 'string' &&
            (m as { id: string }).id.toLowerCase().includes('deepseek-v4.1-flash-1017'),
        ) as { id: string } | undefined;
        if (preferred) return preferred.id;
        const anyCore = modelsJson.find(
          (m) =>
            m &&
            typeof m === 'object' &&
            typeof (m as { id?: unknown }).id === 'string' &&
            isDroidCoreModel((m as { id: string }).id),
        ) as { id: string } | undefined;
        if (anyCore) return anyCore.id;
      }
      return 'deepseek-v4.1-flash-1017';
    };
    for (const fch of factorySubChannels) {
      const coreModel = pickCoreModelForChannel(fch.modelsJson);
      const alreadyOnSameCore = isSameExec('droid', fch.id, coreModel);
      if (!alreadyOnSameCore && !(await isUnavailableAsync('droid', fch.id, coreModel))) {
        pushCandidate({
          harness: 'droid',
          channelId: fch.id,
          model: coreModel,
          effort: 'high',
          via: `droid_core_pool:${fch.slug}`,
        });
      }
    }

    // 3. Any other installed, non-exhausted built-in harness
    const defaults: Array<{ harness: HarnessKind; model: string; effort: string }> = [
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
      { harness: 'droid', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      { harness: 'claude', model: 'opus', effort: 'high' },
      { harness: 'dsh', model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
    ];
    for (const d of defaults) {
      if (!isSameExec(d.harness, null, d.model) && !(await isUnavailableAsync(d.harness, null, d.model))) {
        pushCandidate(await resolveBuiltIn(d.harness, d.model, d.effort, 'any_available'));
      }
    }

    // 3.5 Healthy enabled custom channels as last-resort fallback when built-in CLIs are exhausted
    const sortedCustomChannels = channels
      .filter((c) => c.enabled)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    for (const ch of sortedCustomChannels) {
      const rawModels = Array.isArray(ch.modelsJson) ? ch.modelsJson : [];
      const firstModel =
        (rawModels.find((m) => m && typeof m === 'object' && (m as { isDefault?: boolean }).isDefault) as { id?: string; defaultEffort?: string } | undefined) ??
        (rawModels[0] as { id?: string; defaultEffort?: string } | undefined);
      const modelId = firstModel?.id?.trim() || (ch.slotMappingJson as { defaultModel?: string } | null)?.defaultModel?.trim() || '';
      if (!modelId) continue;
      const carrier = ch.carrierHarness as HarnessKind;
      if (!isSameExec(carrier, ch.id, modelId) && !(await isUnavailableAsync(carrier, ch.id, modelId))) {
        pushCandidate({
          harness: carrier,
          channelId: ch.id,
          model: modelId,
          effort: firstModel?.defaultEffort || 'high',
          via: `any_available_channel:${ch.slug}`,
        });
      }
    }
    return results;
  }

  async selectFallbackTarget(
    hostId: string,
    currentHarness: string,
    currentModel: string,
    currentChannelId: string | null = null,
    context?: {
      stepFallbacks?: RoleFallbackTarget[] | null;
      teamTemplateId?: string | null;
      role?: string | null;
    },
  ): Promise<{ harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string } | null> {
    const candidates = await this.collectFallbackCandidates(
      hostId,
      currentHarness,
      currentModel,
      currentChannelId,
      context,
    );
    return candidates[0] ?? null;
  }

  async startWorkflowRun(input: {
    workflowId: string;
    projectId: string;
    title: string;
    description?: string;
    teamTemplateId?: string | null;
    mode?: 'worktree' | 'main_dir';
    maxLoops?: number | null;
    stepsOverride?: WorkflowStepDef[];
    autoSwitchEnabled?: boolean;
    safeReturnEnabled?: boolean;
    allowOfflineQueue?: boolean;
    actor: string;
    ip?: string;
    userAgent?: string;
  }) {
    await this.seedBuiltins();
    if (input.projectId.startsWith('proj_chat_')) {
      throw new Error('工作流需要绑定真实项目目录，不能在临时自由对话伪项目上运行');
    }
    const [[wf], [proj]] = await Promise.all([
      this.db.select().from(workflows).where(eq(workflows.id, input.workflowId)).limit(1),
      this.db.select().from(projects).where(eq(projects.id, input.projectId)).limit(1),
    ]);
    if (!wf) throw new Error('Workflow not found');
    if (!proj) throw new Error('Project not found');
    const hostOnline = this.hub.isHostOnline(proj.hostId);
    if (!hostOnline && !input.allowOfflineQueue) {
      throw new Error('目标项目所属宿主机当前离线，请待宿主机在线后再启动多步工作流');
    }

    const stepsAuthoritative = Boolean(input.stepsOverride && input.stepsOverride.length > 0);
    const rawSteps = stepsAuthoritative
      ? input.stepsOverride!.map((s) => ({ ...s }))
      : ((wf.stepsJson ?? []) as WorkflowStepDef[]).map((s) => ({ ...s }));
    const effectiveSteps =
      input.maxLoops !== undefined
        ? rawSteps.map((s) => (typeof s.loopBackToStep === 'number' ? { ...s, maxLoops: input.maxLoops } : s))
        : rawSteps;
    const validationError = validateWorkflowSteps(effectiveSteps);
    if (validationError) {
      throw new Error(validationError);
    }

    const effectiveMode: 'worktree' | 'main_dir' =
      input.mode ?? (effectiveSteps.every((s) => s.permissionLevel === 'read_only') ? 'main_dir' : 'worktree');
    const first = effectiveSteps[0];
    const effectiveTeamTemplateId = input.teamTemplateId?.trim() ? input.teamTemplateId.trim() : null;
    let firstHarness: HarnessKind = first.harness;
    let firstChannelId: string | null = first.channelId ?? null;
    let firstModel = first.model;
    let firstEffort = first.effort;
    let firstPerm: PermissionLevel = first.permissionLevel;

    if (!stepsAuthoritative && first.role && effectiveTeamTemplateId && !firstChannelId && this.teamService) {
      const resolved = await this.teamService.resolveRoleExecutor(
        proj.hostId,
        effectiveTeamTemplateId,
        first.role,
      );
      firstHarness = resolved.harness;
      firstChannelId = resolved.channelId ?? null;
      firstModel = resolved.model;
      firstEffort = resolved.effort;
      firstPerm = first.permissionLevel ?? resolved.permissionLevel;
    } else if (!firstChannelId) {
      const live = await resolveLiveHarnessModel(
        this.db,
        proj.hostId,
        firstHarness,
        firstModel,
        firstEffort,
      );
      firstModel = live.model;
      firstEffort = live.effort;
    }

    // Step 0 proactive quota & availability boundary guard BEFORE creating task/workflow_run.
    // When queueing offline (`allowOfflineQueue && !hostOnline`), still block impossible hard-config
    // errors (disabled channel / uninstalled CLI), while deferring transient quota checks to live
    // `launchStep` upon host reconnect so quota resets during offline downtime are honored cleanly.
    let proactiveOriginal: { harness: HarnessKind; channelId: string | null; model: string } | null = null;
    const firstAvail = await this.checkExecutorAvailability(
      proj.hostId,
      firstHarness,
      firstChannelId,
      firstModel,
    );
    if (!firstAvail.available && (hostOnline || !firstAvail.exhausted)) {
      if (Boolean(input.autoSwitchEnabled) && firstAvail.autoSwitchAllowed) {
        const candidates = await this.collectFallbackCandidates(
          proj.hostId,
          firstHarness,
          firstModel,
          firstChannelId,
          {
            stepFallbacks: first.fallbacks ?? null,
            teamTemplateId: effectiveTeamTemplateId,
            role: first.role ?? null,
          },
        );
        if (candidates.length === 0) {
          throw new Error(
            `${firstAvail.reason || '步骤 1 首选渠道额度已耗尽'}，且本机无可用的健康备选渠道，已阻止启动`,
          );
        }
        const fb = candidates[0]!;
        proactiveOriginal = { harness: firstHarness, channelId: firstChannelId, model: firstModel };
        firstHarness = fb.harness;
        firstChannelId = fb.channelId;
        firstModel = fb.model;
        firstEffort = fb.effort;
      } else {
        const suffix = firstAvail.exhausted
          ? '（当前未开启自动切换或该渠道禁止超额自动切换，请切换至其他可用渠道/模型或开启「限流/故障自动切换」后重试）'
          : '';
        throw new Error(`${firstAvail.reason || '步骤 1 首选执行器不可用'}${suffix}`);
      }
    }

    const task = await this.taskService.createTask({
      projectId: input.projectId,
      title: input.title,
      description: input.description ?? input.title,
      mode: effectiveMode,
      harness: firstHarness,
      channelId: firstChannelId,
      model: firstModel,
      effort: firstEffort,
      permissionLevel: firstPerm,
      role: first.role ?? undefined,
      teamTemplateId: effectiveTeamTemplateId,
      autoStart: false,
      source: 'workflow',
      sourceRefJson: {
        workflowId: wf.id,
        workflowSlug: wf.slug,
        stepsSnapshot: effectiveSteps,
        stepsAuthoritative,
        ...(effectiveTeamTemplateId ? { teamTemplateId: effectiveTeamTemplateId } : {}),
      },
      actor: input.actor,
      ip: input.ip,
      userAgent: input.userAgent,
    });

    await this.db
      .update(tasks)
      .set({
        autoSwitchEnabled: Boolean(input.autoSwitchEnabled),
        safeReturnEnabled: Boolean(input.safeReturnEnabled),
        ...(proactiveOriginal
          ? {
              originalHarness: proactiveOriginal.harness,
              originalChannelId: proactiveOriginal.channelId,
              originalModel: proactiveOriginal.model,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));

    const [freshTask] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    const initialRunStatus = freshTask?.worktreePath ? 'running' : 'queued';
    const runId = `wfr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(workflowRuns).values({
      id: runId,
      workflowId: wf.id,
      taskId: task.id,
      status: initialRunStatus,
      currentStepIndex: 0,
      loopCount: 0,
      autoSwitchEnabled: Boolean(input.autoSwitchEnabled),
    });

    await recordAudit(this.db, {
      actor: input.actor,
      action: 'workflow.run.started',
      targetType: 'workflow_run',
      targetId: runId,
      detail: {
        workflowId: wf.id,
        taskId: task.id,
        stepsCount: effectiveSteps.length,
        mode: effectiveMode,
        stepsAuthoritative,
        status: initialRunStatus,
        ...(proactiveOriginal
          ? {
              proactiveFailover: {
                fromHarness: proactiveOriginal.harness,
                fromChannelId: proactiveOriginal.channelId,
                fromModel: proactiveOriginal.model,
                toHarness: firstHarness,
                toChannelId: firstChannelId,
                toModel: firstModel,
              },
            }
          : {}),
      },
      ip: input.ip,
      userAgent: input.userAgent,
    });

    if (freshTask?.worktreePath) {
      await this.launchStep(
        runId,
        freshTask,
        effectiveSteps,
        0,
        1,
        proactiveOriginal
          ? { harness: firstHarness, channelId: firstChannelId, model: firstModel, effort: firstEffort }
          : undefined,
      );
    }

    return { runId, taskId: task.id, workflowId: wf.id, status: initialRunStatus };
  }

  async resumeQueuedWorkflowForTask(task: TaskRow): Promise<boolean> {
    const [run] = await this.db
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.taskId, task.id), eq(workflowRuns.status, 'queued')))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(1);
    if (!run || !task.worktreePath) return false;

    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    let steps: WorkflowStepDef[] = Array.isArray(ref?.stepsSnapshot)
      ? (ref!.stepsSnapshot as WorkflowStepDef[])
      : [];
    if (steps.length === 0) {
      const [wf] = await this.db.select().from(workflows).where(eq(workflows.id, run.workflowId)).limit(1);
      steps = ((wf?.stepsJson ?? []) as WorkflowStepDef[]);
    }
    if (steps.length === 0) return false;

    await this.db.update(workflowRuns).set({ status: 'running' }).where(eq(workflowRuns.id, run.id));
    await this.launchStep(run.id, task, steps, 0, 1);
    return true;
  }

  async cancelWorkflowRun(
    runId: string,
    opts: { actor: string; ip?: string; userAgent?: string },
  ): Promise<{ ok: true; id: string; status: string }> {
    // Mark cancellation intent before any await so an in-flight auto-switch cannot slip
    // through its pre-session guard while the cancellation transaction is being committed.
    this.cancellingRuns.add(runId);
    try {
      const [run] = await this.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
      if (!run) {
        throw new Error('Workflow run not found');
      }
      if (run.status !== 'running' && run.status !== 'queued' && run.status !== 'paused') {
        return { ok: true, id: runId, status: run.status };
      }

      // Publish cancellation before awaiting the per-run handoff lock so any in-flight
      // auto-switch re-checks this state and refuses to start a new session.
      await this.db
        .update(workflowRuns)
        .set({ status: 'cancelled', endedAt: new Date() })
        .where(and(
          eq(workflowRuns.id, runId),
          inArray(workflowRuns.status, ['running', 'queued', 'paused']),
        ));

      // Detach active trackers first so trailing session stop events never advance to the next step
      for (const [sid, tracker] of this.activeStepsBySession.entries()) {
        if (tracker.workflowRunId === runId) {
          this.activeStepsBySession.delete(sid);
        }
      }

      await this.withRunHandoff(runId, async () => {
        const [task] = await this.db.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1);
        if (task) {
          await this.sessionService.interruptTask(task, opts.actor).catch(() => {});
        }

        const now = new Date();
        await this.db
          .update(stepRuns)
          .set({ status: 'cancelled', endedAt: now })
          .where(and(eq(stepRuns.workflowRunId, runId), eq(stepRuns.status, 'running')));

        await this.finishWorkflowRun(runId, run.taskId, 'cancelled');

        await recordAudit(this.db, {
          actor: opts.actor,
          action: 'workflow.run.cancelled',
          targetType: 'workflow_run',
          targetId: runId,
          detail: { taskId: run.taskId, workflowId: run.workflowId },
          ip: opts.ip,
          userAgent: opts.userAgent,
        });
      });

      return { ok: true, id: runId, status: 'cancelled' };
    } finally {
      this.cancellingRuns.delete(runId);
    }
  }

  async resumeWorkflowRun(
    runId: string,
    opts: {
      overrideHarness?: HarnessKind;
      overrideChannelId?: string | null;
      overrideModel?: string;
      overrideEffort?: string;
      autoSwitchEnabled?: boolean;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    ok: true;
    id: string;
    status: string;
    stepIndex: number;
    harness: HarnessKind;
    channelId: string | null;
    model: string;
  }> {
    const [run] = await this.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
    if (!run) {
      throw new Error('Workflow run not found');
    }
    if (run.status !== 'paused') {
      throw new Error('仅处于暂停状态的工作流实例支持继续运行');
    }
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1);
    if (!task) {
      throw new Error('关联任务不存在');
    }
    if (!this.hub.isHostOnline(task.hostId)) {
      throw new Error('目标宿主机当前离线，请待宿主机在线后再继续运行');
    }

    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    let steps: WorkflowStepDef[] = Array.isArray(ref?.stepsSnapshot)
      ? (ref!.stepsSnapshot as WorkflowStepDef[])
      : [];
    if (steps.length === 0) {
      const [wf] = await this.db.select().from(workflows).where(eq(workflows.id, run.workflowId)).limit(1);
      steps = (wf?.stepsJson ?? []) as WorkflowStepDef[];
    }
    if (steps.length === 0) {
      throw new Error('工作流步骤快照缺失，无法继续运行');
    }

    const stepIndex = Math.max(0, Math.min(run.currentStepIndex ?? 0, steps.length - 1));
    const step = steps[stepIndex]!;
    const existingStepRuns = await this.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.workflowRunId, runId), eq(stepRuns.stepIndex, stepIndex)))
      .orderBy(desc(stepRuns.startedAt))
      .limit(1);
    const iteration = existingStepRuns[0]?.iteration ?? (run.loopCount ?? 0) + 1;

    const effectiveAutoSwitch =
      opts.autoSwitchEnabled !== undefined
        ? Boolean(opts.autoSwitchEnabled)
        : Boolean(task.autoSwitchEnabled || run.autoSwitchEnabled);

    const hasExplicitOverride =
      opts.overrideHarness !== undefined ||
      opts.overrideChannelId !== undefined ||
      (opts.overrideModel !== undefined && opts.overrideModel.trim() !== '');

    let targetHarness: HarnessKind = opts.overrideHarness ?? step.harness;
    let targetChannelId: string | null =
      opts.overrideChannelId !== undefined ? (opts.overrideChannelId ?? null) : (step.channelId ?? null);
    let targetModel = (opts.overrideModel?.trim() || step.model).trim();
    let targetEffort = (opts.overrideEffort?.trim() || step.effort || 'high').trim();

    if (targetChannelId) {
      const [ch] = await this.db
        .select()
        .from(modelChannels)
        .where(eq(modelChannels.id, targetChannelId))
        .limit(1);
      if (!ch || !ch.enabled) {
        throw new Error('指定的自定义渠道不存在或已停用');
      }
      targetHarness = ch.carrierHarness as HarnessKind;
    } else if (!hasExplicitOverride) {
      const stepsAuthoritative = ref?.stepsAuthoritative === true;
      if (!stepsAuthoritative && step.role && task.teamTemplateId && this.teamService) {
        const resolved = await this.teamService.resolveRoleExecutor(task.hostId, task.teamTemplateId, step.role);
        targetHarness = resolved.harness;
        targetChannelId = resolved.channelId ?? null;
        targetModel = resolved.model;
        targetEffort = resolved.effort;
      } else {
        const live = await resolveLiveHarnessModel(
          this.db,
          task.hostId,
          targetHarness,
          targetModel,
          targetEffort,
        );
        targetModel = live.model;
        targetEffort = live.effort;
      }
    } else {
      const live = await resolveLiveHarnessModel(
        this.db,
        task.hostId,
        targetHarness,
        targetModel,
        targetEffort,
      );
      targetModel = live.model;
      targetEffort = live.effort;
    }

    const avail = await this.checkExecutorAvailability(
      task.hostId,
      targetHarness,
      targetChannelId,
      targetModel,
    );
    if (!avail.available) {
      if (!hasExplicitOverride && effectiveAutoSwitch && avail.autoSwitchAllowed) {
        const candidates = await this.collectFallbackCandidates(
          task.hostId,
          targetHarness,
          targetModel,
          targetChannelId,
          {
            stepFallbacks: step.fallbacks ?? null,
            teamTemplateId: task.teamTemplateId,
            role: step.role ?? task.role ?? null,
          },
        );
        if (candidates.length === 0) {
          throw new Error(
            `${avail.reason || '当前步骤首选渠道仍处于耗尽状态'}，且本机无可用的健康备选渠道，请等待重置或改选其他渠道后继续`,
          );
        }
        const fb = candidates[0]!;
        if (!task.originalHarness) {
          await this.db
            .update(tasks)
            .set({
              originalHarness: targetHarness,
              originalChannelId: targetChannelId,
              originalModel: targetModel,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, task.id));
        }
        targetHarness = fb.harness;
        targetChannelId = fb.channelId;
        targetModel = fb.model;
        targetEffort = fb.effort;
      } else {
        throw new Error(
          `${avail.reason || '所选执行器仍不可用'}，请等待配额重置、切换至其他可用渠道或开启自动切换后再继续`,
        );
      }
    }

    const now = new Date();
    await this.db
      .update(workflowRuns)
      .set({
        status: 'running',
        endedAt: null,
        autoSwitchEnabled: effectiveAutoSwitch,
      })
      .where(eq(workflowRuns.id, runId));
    await this.db
      .update(tasks)
      .set({
        status: 'running',
        autoSwitchEnabled: effectiveAutoSwitch,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id));

    const [freshTask] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    await this.launchStep(runId, freshTask ?? task, steps, stepIndex, iteration, {
      harness: targetHarness,
      channelId: targetChannelId,
      model: targetModel,
      effort: targetEffort,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'workflow.run.resumed',
      targetType: 'workflow_run',
      targetId: runId,
      detail: {
        taskId: task.id,
        stepIndex,
        harness: targetHarness,
        channelId: targetChannelId,
        model: targetModel,
        autoSwitchEnabled: effectiveAutoSwitch,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return {
      ok: true,
      id: runId,
      status: 'running',
      stepIndex,
      harness: targetHarness,
      channelId: targetChannelId,
      model: targetModel,
    };
  }

  private async launchStep(
    workflowRunId: string,
    task: TaskRow,
    steps: WorkflowStepDef[],
    stepIndex: number,
    iteration: number,
    overrideExecutor?: { harness: HarnessKind; channelId: string | null; model: string; effort: string },
  ): Promise<void> {
    const step = steps[stepIndex];
    if (!step) return;
    const [proj] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!proj) return;

    const resolvedPrompt = await this.contextService.resolvePromptVariables(step.promptTemplate, task);
    const stepRunId = `sr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const taskRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const stepsAuthoritative = taskRef?.stepsAuthoritative === true;

    // Resolve step executor from Team Template when task has teamTemplateId & step defines role (FR-ROLE-04),
    // unless caller provided authoritative per-step overrides (`stepsOverride`) for WYSIWYG execution.
    let chosenHarness: HarnessKind = overrideExecutor?.harness ?? step.harness;
    let chosenChannelId: string | null =
      overrideExecutor !== undefined ? overrideExecutor.channelId : (step.channelId ?? null);
    let chosenModel = overrideExecutor?.model ?? step.model;
    let chosenEffort = overrideExecutor?.effort ?? step.effort;
    let chosenPerm: PermissionLevel = step.permissionLevel;
    if (!overrideExecutor) {
      if (!stepsAuthoritative && step.role && task.teamTemplateId && !chosenChannelId && this.teamService) {
        const resolved = await this.teamService.resolveRoleExecutor(task.hostId, task.teamTemplateId, step.role);
        chosenHarness = resolved.harness;
        chosenChannelId = resolved.channelId ?? null;
        chosenModel = resolved.model;
        chosenEffort = resolved.effort;
        chosenPerm = step.permissionLevel ?? resolved.permissionLevel;
      } else if (!chosenChannelId) {
        const live = await resolveLiveHarnessModel(
          this.db,
          task.hostId,
          chosenHarness,
          chosenModel,
          chosenEffort,
        );
        chosenModel = live.model;
        chosenEffort = live.effort;
      }

      // Apply shared quota protection if applicable (FR-QUO-07)
      if (step.role && !chosenChannelId) {
        const sq = await evaluateSharedQuotaProtection(this.db, task.hostId, chosenHarness, step.role);
        if (sq.active) {
          if (sq.downgradeModel) chosenModel = sq.downgradeModel;
          if (sq.downgradeEffort) chosenEffort = sq.downgradeEffort;
        }
      }

      // Inter-step proactive quota guard (handles steps 0..N even under stepsOverride / stepsAuthoritative)
      const stepAvail = await this.checkExecutorAvailability(
        task.hostId,
        chosenHarness,
        chosenChannelId,
        chosenModel,
      );
      if (!stepAvail.available) {
        const autoSwitch = Boolean(task.autoSwitchEnabled);
        if (autoSwitch && stepAvail.autoSwitchAllowed) {
          const candidates = await this.collectFallbackCandidates(
            task.hostId,
            chosenHarness,
            chosenModel,
            chosenChannelId,
            {
              stepFallbacks: step.fallbacks ?? null,
              teamTemplateId: task.teamTemplateId,
              role: step.role ?? task.role ?? null,
            },
          );
          if (candidates.length > 0) {
            const fb = candidates[0]!;
            if (!task.originalHarness) {
              await this.db
                .update(tasks)
                .set({
                  originalHarness: chosenHarness,
                  originalChannelId: chosenChannelId,
                  originalModel: chosenModel,
                  updatedAt: new Date(),
                })
                .where(eq(tasks.id, task.id));
            }
            await recordAudit(this.db, {
              actor: 'system:proactive_failover',
              action: 'workflow.step.proactive_failover',
              targetType: 'workflow_run',
              targetId: workflowRunId,
              detail: {
                stepIndex,
                stepName: step.name,
                reason: stepAvail.reason,
                fromHarness: chosenHarness,
                fromChannelId: chosenChannelId,
                fromModel: chosenModel,
                toHarness: fb.harness,
                toChannelId: fb.channelId,
                toModel: fb.model,
                via: fb.via,
              },
            });
            chosenHarness = fb.harness;
            chosenChannelId = fb.channelId;
            chosenModel = fb.model;
            chosenEffort = fb.effort;
          } else {
            const now = new Date();
            await this.db.insert(stepRuns).values({
              id: stepRunId,
              workflowRunId,
              stepIndex,
              stepName: step.name,
              sessionId: null,
              harness: chosenHarness,
              channelId: chosenChannelId,
              role: step.role ?? null,
              model: chosenModel,
              status: 'paused',
              verdict: 'QUOTA_EXHAUSTED',
              iteration,
              endedAt: now,
            });
            await this.db
              .update(workflowRuns)
              .set({ currentStepIndex: stepIndex })
              .where(eq(workflowRuns.id, workflowRunId));
            await this.pauseWorkflowRunForQuota(
              workflowRunId,
              task.id,
              `步骤「${step.name}」：${stepAvail.reason || '渠道额度已耗尽'}，且本机无可用的健康备选渠道`,
            );
            return;
          }
        } else {
          const now = new Date();
          await this.db.insert(stepRuns).values({
            id: stepRunId,
            workflowRunId,
            stepIndex,
            stepName: step.name,
            sessionId: null,
            harness: chosenHarness,
            channelId: chosenChannelId,
            role: step.role ?? null,
            model: chosenModel,
            status: 'paused',
            verdict: 'QUOTA_EXHAUSTED',
            iteration,
            endedAt: now,
          });
          await this.db
            .update(workflowRuns)
            .set({ currentStepIndex: stepIndex })
            .where(eq(workflowRuns.id, workflowRunId));
          await this.pauseWorkflowRunForQuota(
            workflowRunId,
            task.id,
            `步骤「${step.name}」：${stepAvail.reason || '渠道额度已耗尽'}（未开启自动切换或渠道禁止自动切换）`,
          );
          return;
        }
      }
    }

    // Sync active task executor metadata so the Workbench header & sidebar reflect the current workflow step
    await this.db
      .update(tasks)
      .set({
        harness: chosenHarness,
        channelId: chosenChannelId,
        model: chosenModel,
        effort: chosenEffort,
        role: step.role ?? task.role,
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        harness: chosenHarness,
        channelId: chosenChannelId,
        model: chosenModel,
        effort: chosenEffort,
        role: step.role ?? task.role,
        workflowRunId,
        stepIndex,
        stepName: step.name,
      }),
    );

    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(stepRuns).values({
      id: stepRunId,
      workflowRunId,
      stepIndex,
      stepName: step.name,
      sessionId,
      harness: chosenHarness,
      channelId: chosenChannelId,
      role: step.role ?? null,
      model: chosenModel,
      status: 'running',
      iteration,
    });

    await this.db
      .update(workflowRuns)
      .set({ currentStepIndex: stepIndex })
      .where(eq(workflowRuns.id, workflowRunId));

    // Register tracker BEFORE dispatching session.start so fast turns never race ahead of registration!
    this.activeStepsBySession.set(sessionId, {
      workflowRunId,
      stepRunId,
      taskId: task.id,
      stepIndex,
      iteration,
      steps,
      collectedText: [],
    });

    // For subsequent workflow steps crossing harnesses, refresh `.agents/task/ledger.md`
    // and auto-bridge missing MCP servers / skills so every workflow step has full parity.
    let stepBridgeMcps: string[] | undefined;
    let stepBridgeSkills: string[] | undefined;
    if (stepIndex > 0) {
      await this.contextService.refreshTaskLedger(task, { trigger: 'executor_switch' }).catch(() => {});
      const stepPreflight = await this.sessionService
        .evaluateTaskSwitchPreflight(task, {
          targetHarness: chosenHarness,
          targetChannelId: chosenChannelId,
          targetModel: chosenModel,
        })
        .catch(() => null);
      if (stepPreflight) {
        if (stepPreflight.autoBridgeMcps.length > 0) stepBridgeMcps = stepPreflight.autoBridgeMcps;
        if (stepPreflight.autoBridgeSkills.length > 0) stepBridgeSkills = stepPreflight.autoBridgeSkills;
      }
    }

    try {
      await this.sessionService.startSessionForTask(task, proj, {
        sessionId,
        harness: chosenHarness,
        channelId: chosenChannelId,
        role: step.role ?? null,
        model: chosenModel,
        effort: chosenEffort,
        permissionLevel: chosenPerm,
        initialPrompt: resolvedPrompt,
        ...(stepIndex > 0 ? { userVisiblePrompt: null } : {}),
        ...(stepBridgeMcps ? { bridgeMcpNames: stepBridgeMcps } : {}),
        ...(stepBridgeSkills ? { bridgeSkillSlugs: stepBridgeSkills } : {}),
      });
    } catch (err) {
      this.activeStepsBySession.delete(sessionId);
      throw err;
    }
  }

  private async handleHostEvent(_hostId: string, env: SequencedEventEnvelope): Promise<void> {
    const p = (env.payload ?? {}) as Record<string, unknown>;

    // 1. Auto Quota Switch on genuine exhausted rate_limit, status=failed(rate_limit), or quota-classified terminal error (FR-ORC-05, FR-QUO-05)
    const isQuotaTrigger =
      (env.eventType === 'rate_limit' && isExhaustedRateLimitEventPayload(p)) ||
      (env.eventType === 'status' && p.status === 'failed' && p.reason === 'rate_limit') ||
      (env.eventType === 'error' &&
        p.blocked !== true &&
        p.willRetry !== true &&
        p.will_retry !== true &&
        isQuotaErrorPayload(p));
    if (
      env.sessionId &&
      !this.activeStepsBySession.has(env.sessionId) &&
      (isQuotaTrigger || env.eventType === 'status')
    ) {
      await this.rehydrateStepTrackerForSession(env.sessionId).catch(() => null);
    }
    if (isQuotaTrigger && env.taskId) {
      const [task] = await this.db.select().from(tasks).where(eq(tasks.id, env.taskId)).limit(1);
      if (task) {
        await this.markPassiveQuotaExhausted(_hostId || task.hostId, task, env.sessionId, p).catch(() => {});
      }
      const quotaTracker = env.sessionId ? this.activeStepsBySession.get(env.sessionId) : undefined;
      const switched = await this.maybeAutoSwitch(env.taskId, env.sessionId, quotaTracker?.workflowRunId);
      if (!switched && env.sessionId) {
        const tracker = this.activeStepsBySession.get(env.sessionId);
        if (tracker) {
          this.activeStepsBySession.delete(env.sessionId);
          if (task) {
            await this.sessionService.interruptTask(task, 'system:quota_pause').catch(() => {});
          }
          const detailMsg = String(p.message ?? p.error ?? p.reason ?? '').trim();
          const autoHint = task?.autoSwitchEnabled
            ? '本机无可用的健康备选渠道'
            : '未开启额度耗尽自动切换';
          const stepName = tracker.steps[tracker.stepIndex]?.name ?? `步骤 ${tracker.stepIndex + 1}`;
          const pauseReason = detailMsg
            ? `步骤「${stepName}」触发额度耗尽（${autoHint}）：${detailMsg.slice(0, 160)}`
            : `步骤「${stepName}」触发额度耗尽（${autoHint}），工作流已暂停`;
          await this.pauseWorkflowRunForQuota(
            tracker.workflowRunId,
            tracker.taskId,
            pauseReason,
            tracker.stepRunId,
          );
        }
      }
      return;
    }

    // 1.5 Non-quota terminal step failures / cancellations must converge step_runs & workflow_runs (zero zombie runs)
    if (
      env.eventType === 'status' &&
      (p.status === 'failed' || p.status === 'interrupted' || p.status === 'cancelled') &&
      env.sessionId
    ) {
      const tracker = this.activeStepsBySession.get(env.sessionId);
      if (tracker) {
        this.activeStepsBySession.delete(env.sessionId);
        const termStatus: 'failed' | 'cancelled' = p.status === 'failed' ? 'failed' : 'cancelled';
        await this.db
          .update(stepRuns)
          .set({ status: termStatus, endedAt: new Date() })
          .where(eq(stepRuns.id, tracker.stepRunId));
        await this.finishWorkflowRun(tracker.workflowRunId, tracker.taskId, termStatus);
        return;
      }
    }

    // Track workflow step output messages
    if (env.sessionId && env.eventType === 'message' && p.role !== 'user' && typeof p.text === 'string') {
      const tracker = this.activeStepsBySession.get(env.sessionId);
      if (tracker) {
        tracker.collectedText.push(p.text);
      }
    }

    // 2. On turn idle -> check Safe-Point Return (FR-QUO-06) and advance Workflow Step
    if (env.eventType === 'status' && p.status === 'idle') {
      if (env.sessionId) {
        const tracker = this.activeStepsBySession.get(env.sessionId);
        if (tracker) {
          this.activeStepsBySession.delete(env.sessionId);
          await this.completeWorkflowStep(tracker);
          return;
        }
      }
      if (env.taskId) {
        await this.maybeSafePointReturn(env.taskId, env.sessionId);
      }
    }
  }

  private async markPassiveQuotaExhausted(
    hostId: string,
    task: TaskRow,
    sessionId: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<void> {
    let harness = task.harness;
    let channelId = task.channelId ?? null;
    let model = task.model;
    if (sessionId) {
      const ses = await this.sessionService.getLatestSession(task.id).catch(() => null);
      if (ses && ses.id === sessionId) {
        harness = ses.harness || harness;
        channelId = ses.channelId ?? channelId;
        model = ses.model || model;
      }
    }

    const lowModel = (model ?? '').toLowerCase();
    let modelKey: string;
    if (channelId) {
      modelKey = `channel:${channelId}`;
    } else if (harness === 'codex') {
      modelKey = 'codex-account';
    } else if (harness === 'claude') {
      modelKey = 'claude-account';
    } else if (harness === 'antigravity') {
      modelKey =
        lowModel.includes('claude') || lowModel.includes('gpt')
          ? 'claude-gpt-models'
          : 'gemini-models';
    } else if (harness === 'droid') {
      modelKey = isDroidCoreModel(model) ? 'core-models' : 'standard-models';
    } else {
      modelKey = model || `${harness}-account`;
    }

    let resetAt: Date | null = null;
    const rawReset = payload.resetAt ?? payload.reset_at;
    if (typeof rawReset === 'string' && rawReset.trim()) {
      const ts = Date.parse(rawReset);
      if (Number.isFinite(ts) && ts > Date.now()) resetAt = new Date(ts);
    } else if (typeof payload.retryAfter === 'number' && payload.retryAfter > 0) {
      resetAt = new Date(Date.now() + payload.retryAfter * 1000);
    } else if (typeof payload.retry_after === 'number' && payload.retry_after > 0) {
      resetAt = new Date(Date.now() + payload.retry_after * 1000);
    }

    const now = new Date();
    const reasonText = String(payload.message ?? payload.error ?? payload.reason ?? 'rate_limit').slice(0, 240);
    const [existing] = await this.db
      .select()
      .from(quotaStates)
      .where(
        and(
          eq(quotaStates.hostId, hostId),
          eq(quotaStates.harness, harness),
          eq(quotaStates.modelKey, modelKey),
        ),
      )
      .limit(1);

    const prevDetail =
      existing?.detailJson && typeof existing.detailJson === 'object'
        ? { ...(existing.detailJson as Record<string, unknown>) }
        : {};
    const nextDetail: Record<string, unknown> = {
      ...prevDetail,
      reason: reasonText,
      taskId: task.id,
      ...(sessionId ? { sessionId } : {}),
    };
    if (channelId && prevDetail.factoryPools && typeof prevDetail.factoryPools === 'object') {
      const fp = { ...(prevDetail.factoryPools as Record<string, unknown>) };
      const poolKey = isDroidCoreModel(model) ? 'core' : 'standard';
      const prevPool =
        fp[poolKey] && typeof fp[poolKey] === 'object'
          ? { ...(fp[poolKey] as Record<string, unknown>) }
          : {};
      fp[poolKey] = { ...prevPool, exhausted: true, effectiveRemainingPct: 0 };
      nextDetail.factoryPools = fp;
    }

    if (existing) {
      await this.db
        .update(quotaStates)
        .set({
          usedPercent: 100,
          status: 'exhausted',
          source: 'passive_event',
          resetAt: resetAt ?? existing.resetAt ?? null,
          detailJson: nextDetail,
          updatedAt: now,
        })
        .where(eq(quotaStates.id, existing.id));
    } else {
      await this.db.insert(quotaStates).values({
        id: `quo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        hostId,
        harness,
        modelKey,
        usedPercent: 100,
        status: 'exhausted',
        source: 'passive_event',
        resetAt,
        detailJson: nextDetail,
        updatedAt: now,
      });
    }

    this.hub.broadcastToClients(
      createWSFrame('quota.report', {
        hostId,
        harness,
        modelKey,
        status: 'exhausted',
        source: 'passive_event',
      }),
    );
  }

  private async pauseWorkflowRunForQuota(
    workflowRunId: string,
    taskId: string,
    reason: string,
    stepRunId?: string,
  ): Promise<void> {
    if (this.cancellingRuns.has(workflowRunId)) return;
    for (const [sid, tracker] of this.activeStepsBySession.entries()) {
      if (tracker.workflowRunId === workflowRunId) {
        this.activeStepsBySession.delete(sid);
      }
    }
    const now = new Date();
    const transitioned = await this.db
      .update(workflowRuns)
      .set({ status: 'paused' })
      .where(and(
        eq(workflowRuns.id, workflowRunId),
        eq(workflowRuns.status, 'running'),
      ))
      .returning({ id: workflowRuns.id });
    if (transitioned.length === 0) return;
    if (stepRunId) {
      await this.db
        .update(stepRuns)
        .set({
          status: 'paused',
          verdict: 'QUOTA_EXHAUSTED',
          endedAt: now,
        })
        .where(and(eq(stepRuns.id, stepRunId), eq(stepRuns.status, 'running')));
    }
    await this.db
      .update(tasks)
      .set({ status: 'review', updatedAt: now })
      .where(eq(tasks.id, taskId));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        workflowRunId,
        workflowStatus: 'paused',
        status: 'review',
        pauseReason: reason,
      }),
    );
    await recordAudit(this.db, {
      actor: 'system:quota_pause',
      action: 'workflow.run.paused_quota',
      targetType: 'workflow_run',
      targetId: workflowRunId,
      detail: { taskId, reason, ...(stepRunId ? { stepRunId } : {}) },
    });
    await this.push
      .notifyOwner({
        title: '工作流因额度耗尽已暂停',
        body: reason,
        url: `/?task=${encodeURIComponent(taskId)}`,
        tag: `wf-paused-${workflowRunId}`,
        urgent: true,
      })
      .catch(() => {});
  }

  private async maybeAutoSwitch(
    taskId: string,
    failedSessionId?: string,
    workflowRunIdOverride?: string,
  ): Promise<boolean> {
    if (this.switchingTasks.has(taskId)) return true;
    if (failedSessionId && this.handledAutoSwitchSessions.has(failedSessionId)) return true;

    this.switchingTasks.add(taskId);
    let markedSessionHandled = false;
    try {
      const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!task || !task.autoSwitchEnabled || !task.worktreePath) return false;

      // Ignore trailing error/failed events from a session that has already been superseded
      if (failedSessionId) {
        const latest = await this.sessionService.getLatestSession(taskId);
        if (latest && latest.id !== failedSessionId) {
          this.handledAutoSwitchSessions.add(failedSessionId);
          return true;
        }
      }

      // Refresh live Factory Droid dual-pool quotas before choosing a fallback candidate
      if (this.channelService && (task.harness === 'droid' || task.channelId)) {
        await this.channelService.pollFactorySubscriptionQuotas().catch(() => {});
      }

      const activeTracker =
        (failedSessionId ? this.activeStepsBySession.get(failedSessionId) : undefined) ??
        Array.from(this.activeStepsBySession.values()).find((t) => t.taskId === taskId);
      let workflowRunId = workflowRunIdOverride ?? activeTracker?.workflowRunId;
      if (!workflowRunId) {
        const [activeRun] = await this.db
          .select({ id: workflowRuns.id })
          .from(workflowRuns)
          .where(and(eq(workflowRuns.taskId, taskId), eq(workflowRuns.status, 'running')))
          .limit(1);
        workflowRunId = activeRun?.id;
      }
      if (workflowRunId && (await this.isWorkflowRunCancelled(workflowRunId))) {
        if (failedSessionId) this.handledAutoSwitchSessions.add(failedSessionId);
        return true;
      }

      const activeStep = activeTracker?.steps[activeTracker.stepIndex];

      const performSwitch = async (): Promise<boolean> => {
        if (workflowRunId && (await this.isWorkflowRunCancelled(workflowRunId))) {
          return true;
        }
        const candidates = await this.collectFallbackCandidates(
          task.hostId,
          task.harness,
          task.model,
          task.channelId ?? null,
          {
            stepFallbacks: activeStep?.fallbacks ?? null,
            teamTemplateId: task.teamTemplateId,
            role: activeStep?.role ?? task.role,
          },
        );
        if (candidates.length === 0) return false;

        // Score candidates within the highest-priority fallback tier (step_fallback > role_fallback > equivalence > fallback_chain > any_available)
        // through capability preflight so we prefer a 0-warning target without letting lower tiers jump ahead.
        const primaryTier = candidates[0]!.via.split(':')[0] || candidates[0]!.via;
        const tierCandidates = candidates.filter((c) => (c.via.split(':')[0] || c.via) === primaryTier);

        let target = tierCandidates[0]!;
        let chosenBridgeMcps: string[] | undefined;
        let chosenBridgeSkills: string[] | undefined;
        let bestWarningCount = Number.POSITIVE_INFINITY;
        for (const cand of tierCandidates.slice(0, 5)) {
          const pf = await this.sessionService
            .evaluateTaskSwitchPreflight(task, {
              targetHarness: cand.harness,
              targetChannelId: cand.channelId,
              targetModel: cand.model,
            })
            .catch(() => null);
          if (pf?.status === 'blocked') continue;
          const warnCount = pf ? pf.warnings.length : 0;
          if (warnCount < bestWarningCount) {
            bestWarningCount = warnCount;
            target = cand;
            chosenBridgeMcps = pf?.autoBridgeMcps;
            chosenBridgeSkills = pf?.autoBridgeSkills;
          }
          if (warnCount === 0) break;
        }

        if (failedSessionId) {
          this.handledAutoSwitchSessions.add(failedSessionId);
          markedSessionHandled = true;
        }

        // Preserve original primary executor so safe-point return (FR-QUO-06) knows where to return
        if (!task.originalHarness) {
          await this.db
            .update(tasks)
            .set({
              originalHarness: task.harness,
              originalChannelId: task.channelId ?? null,
              originalModel: task.model,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, task.id));
        }

        const sw = await this.sessionService.switchExecutor(task, this.taskService, {
          targetHarness: target.harness,
          targetChannelId: target.channelId,
          targetModel: target.model,
          targetEffort: target.effort,
          executionMode: 'resume_interrupted',
          ...(chosenBridgeMcps ? { bridgeMcpNames: chosenBridgeMcps } : {}),
          ...(chosenBridgeSkills ? { bridgeSkillSlugs: chosenBridgeSkills } : {}),
          shouldAbortSessionStart: workflowRunId
            ? () => this.isWorkflowRunCancelled(workflowRunId!)
            : undefined,
          reason: `额度自动切换 (${target.via})`,
          actor: 'system:auto_switch',
        });

        // If cancellation arrived while the switch was in flight, leave teardown/finalization to cancelWorkflowRun.
        if (workflowRunId && (await this.isWorkflowRunCancelled(workflowRunId))) {
          return true;
        }

        // Re-attach workflow step tracker to the newly switched session if part of a workflow
        if (failedSessionId) {
          const tracker = this.activeStepsBySession.get(failedSessionId);
          if (tracker) {
            this.activeStepsBySession.delete(failedSessionId);
            this.activeStepsBySession.set(sw.sessionId, tracker);
            await this.db
              .update(stepRuns)
              .set({
                sessionId: sw.sessionId,
                harness: target.harness,
                channelId: target.channelId,
                model: target.model,
              })
              .where(eq(stepRuns.id, tracker.stepRunId));
          }
        }

        await this.push.notifyOwner({
          title: `已自动切换执行器：${task.harness} → ${target.harness}`,
          body: `任务「${task.title}」因额度耗尽自动切换至 ${target.harness} (${target.model})，沿用同一 worktree。`,
          url: `/?task=${encodeURIComponent(task.id)}`,
          tag: `autoswitch-${task.id}`,
          urgent: true,
        });
        return true;
      };

      try {
        return workflowRunId
          ? await this.withRunHandoff(workflowRunId, performSwitch)
          : await performSwitch();
      } catch (abortErr) {
        if (abortErr instanceof SessionHandoffAbortedError) return true;
        throw abortErr;
      }
    } catch (err) {
      if (markedSessionHandled && failedSessionId) {
        this.handledAutoSwitchSessions.delete(failedSessionId);
      }
      throw err;
    } finally {
      this.switchingTasks.delete(taskId);
    }
  }

  /**
   * Safe-Point Return (FR-QUO-06): only executes at turn completion (never mid-turn!)
   * once the original preferred executor's specific quota pool recovers to `normal`.
   * Supports cross-harness, cross-channel, and same-harness dual-pool failover
   * (e.g. Droid Standard <-> Core, Antigravity Gemini <-> Claude/GPT), and preserves
   * `originalHarness`/`originalChannelId`/`originalModel` if `switchExecutor` fails.
   */
  private async maybeSafePointReturn(taskId: string, settledSessionId?: string): Promise<void> {
    if (this.switchingTasks.has(taskId)) return;
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task || !task.safeReturnEnabled || !task.originalHarness || !task.worktreePath) {
      return;
    }
    const origCh = task.originalChannelId ?? null;
    const origModelNorm = (task.originalModel ?? '').trim().toLowerCase();
    const curModelNorm = (task.model ?? '').trim().toLowerCase();
    const stillOnFallback =
      task.originalHarness !== task.harness ||
      origCh !== (task.channelId ?? null) ||
      Boolean(origModelNorm && origModelNorm !== curModelNorm);
    if (!stillOnFallback) {
      return;
    }

    if (settledSessionId) {
      const latest = await this.sessionService.getLatestSession(taskId);
      if (latest && latest.id !== settledSessionId) {
        return;
      }
    }

    const allHostQuotas = await this.db
      .select()
      .from(quotaStates)
      .where(eq(quotaStates.hostId, task.hostId));
    const nowMs = Date.now();

    const evalStandardRows = (rows: Array<typeof quotaStates.$inferSelect>): boolean => {
      if (rows.length === 0) return false;
      const hasBlockingRow = rows.some(
        (q) =>
          (q.status === 'exhausted' || q.status === 'warning') &&
          !(q.resetAt && q.resetAt.getTime() <= nowMs),
      );
      const hasRecoveredSignal = rows.some(
        (q) => q.status === 'normal' || Boolean(q.resetAt && q.resetAt.getTime() <= nowMs),
      );
      return hasRecoveredSignal && !hasBlockingRow;
    };

    let recovered = false;
    if (origCh) {
      const qRows = allHostQuotas.filter((q) => q.modelKey === `channel:${origCh}`);
      const factoryRow = qRows.find((q) => {
        const fp = (q.detailJson as Record<string, unknown> | null | undefined)?.factoryPools as
          | { standard?: unknown; core?: unknown }
          | undefined;
        return Boolean(fp?.standard && fp?.core);
      });
      if (factoryRow) {
        const fp = (factoryRow.detailJson as Record<string, unknown>).factoryPools as {
          standard: {
            exhausted?: boolean;
            warning?: boolean;
            primaryResetAt?: string | null;
            resetAt?: string | null;
          };
          core: {
            exhausted?: boolean;
            warning?: boolean;
            primaryResetAt?: string | null;
            resetAt?: string | null;
          };
        };
        const pool = isDroidCoreModel(task.originalModel) ? fp.core : fp.standard;
        const poolResetIso =
          pool.primaryResetAt ??
          pool.resetAt ??
          (factoryRow.resetAt instanceof Date ? factoryRow.resetAt.toISOString() : null);
        const poolResetTs = poolResetIso ? Date.parse(poolResetIso) : Number.NaN;
        const poolResetPassed = Number.isFinite(poolResetTs) && poolResetTs <= nowMs;
        recovered = !Boolean((pool.exhausted || pool.warning) && !poolResetPassed);
      } else {
        recovered = evalStandardRows(qRows);
      }
    } else {
      const harnessRows = allHostQuotas.filter(
        (q) => q.harness === task.originalHarness && !q.modelKey.startsWith('channel:'),
      );
      let qRows = harnessRows;
      if (task.originalHarness === 'antigravity') {
        const lowModel = origModelNorm;
        const targetPool =
          lowModel.includes('claude') ||
          lowModel.includes('gpt') ||
          /^(?:opus|sonnet|haiku|o[134](?:$|-))/.test(lowModel)
            ? 'claude-gpt-models'
            : lowModel.includes('gemini') || lowModel.includes('orchestrator')
              ? 'gemini-models'
              : '';
        if (targetPool) {
          const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
          if (poolRow) qRows = [poolRow];
        }
      } else if (task.originalHarness === 'droid' && origModelNorm) {
        const targetPool = isDroidCoreModel(task.originalModel) ? 'core-models' : 'standard-models';
        const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
        if (poolRow) qRows = [poolRow];
      }
      recovered = evalStandardRows(qRows);
    }
    if (!recovered) return;

    this.switchingTasks.add(taskId);
    try {
      const targetHarness = task.originalHarness as HarnessKind;
      const targetChannelId = task.originalChannelId ?? null;
      const targetModel = task.originalModel || undefined;

      // Determine whether this task has active unattended work (running workflow or queued prompts).
      // When idle with no pending queue/workflow, return in silent standby mode (`stage`) to burn zero tokens!
      const [activeRuns, pendingQueue] = await Promise.all([
        this.db
          .select({ id: workflowRuns.id })
          .from(workflowRuns)
          .where(and(eq(workflowRuns.taskId, task.id), eq(workflowRuns.status, 'running')))
          .limit(1),
        this.db
          .select({ id: threadQueueItems.id })
          .from(threadQueueItems)
          .where(and(eq(threadQueueItems.taskId, task.id), eq(threadQueueItems.status, 'queued')))
          .limit(1),
      ]);
      const hasPendingWork = activeRuns.length > 0 || pendingQueue.length > 0;
      if (hasPendingWork && !this.hub.isHostOnline(task.hostId)) {
        return;
      }

      await this.sessionService.switchExecutor(task, this.taskService, {
        targetHarness,
        targetChannelId,
        targetModel,
        executionMode: hasPendingWork ? 'resume_interrupted' : 'stage',
        recordSwitchHistory: true,
        reason: hasPendingWork
          ? '首选执行器额度已重置，安全点自动切回继续推进 (FR-QUO-06)'
          : '首选执行器额度已重置，安全点静默切回待命 (FR-QUO-06)',
        actor: 'system:safe_return',
      });

      // Clear primary return markers ONLY after switchExecutor succeeds so transient
      // disconnect/startup/429 failures never wipe the user's original preferred executor.
      await this.db
        .update(tasks)
        .set({
          originalHarness: null,
          originalChannelId: null,
          originalModel: null,
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, task.id));

      await recordAudit(this.db, {
        actor: 'system:safe_return',
        action: 'quota.safe_return.executed',
        targetType: 'task',
        targetId: task.id,
        detail: {
          fromHarness: task.harness,
          fromModel: task.model,
          toHarness: targetHarness,
          toChannelId: targetChannelId,
          toModel: targetModel,
          executionMode: hasPendingWork ? 'resume_interrupted' : 'stage',
        },
      });
    } finally {
      this.switchingTasks.delete(taskId);
    }
  }

  private async completeWorkflowStep(tracker: ActiveStepTracker): Promise<void> {
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, tracker.taskId)).limit(1);
    if (!task) return;

    const step = tracker.steps[tracker.stepIndex];
    const outputText = tracker.collectedText.join('\n').trim();
    let verdict: string | null = null;

    if (step.outputArtifact) {
      await this.contextService
        .writeTaskArtifact(task, {
          relPath: step.outputArtifact,
          content: outputText || `# ${step.name} output (iteration ${tracker.iteration})\n`,
          kind: step.outputArtifact.includes('review') ? 'review' : 'plan',
          title: `${step.name}产物 (${step.outputArtifact} #${tracker.iteration})`,
        })
        .catch(() => {});
    }

    if (step.reviewGate) {
      const upper = outputText.toUpperCase();
      const passed = upper.includes('VERDICT: PASS') || outputText.includes('审查通过');
      verdict = passed ? 'PASS' : 'NEEDS_CHANGES';
    }

    await this.db
      .update(stepRuns)
      .set({
        status: 'completed',
        outputArtifactPath: step.outputArtifact ? `.agents/task/${step.outputArtifact}` : null,
        verdict,
        endedAt: new Date(),
      })
      .where(eq(stepRuns.id, tracker.stepRunId));

    // If review gate passed -> terminate loop cleanly and complete workflow!
    if (step.reviewGate && verdict === 'PASS') {
      await this.finishWorkflowRun(tracker.workflowRunId, task.id, 'completed');
      return;
    }

    // If review gate returned NEEDS_CHANGES and the following fix-loop step has already hit its maxLoops cap,
    // stop cleanly here for human review instead of launching an extra repair round beyond maxLoops.
    if (step.reviewGate && verdict === 'NEEDS_CHANGES') {
      const nextStep = tracker.steps[tracker.stepIndex + 1];
      if (
        nextStep &&
        typeof nextStep.loopBackToStep === 'number' &&
        typeof nextStep.maxLoops === 'number' &&
        nextStep.maxLoops >= 1
      ) {
        const [run] = await this.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, tracker.workflowRunId))
          .limit(1);
        if ((run?.loopCount ?? 0) >= nextStep.maxLoops) {
          await this.db
            .update(stepRuns)
            .set({ verdict: 'MAX_LOOPS_REACHED' })
            .where(eq(stepRuns.id, tracker.stepRunId));
          await this.finishWorkflowRun(tracker.workflowRunId, task.id, 'completed');
          return;
        }
      }
    }

    // If step loops back (e.g., Fix -> Review)
    if (typeof step.loopBackToStep === 'number' && step.loopBackToStep >= 0 && step.loopBackToStep < tracker.steps.length) {
      const [run] = await this.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.id, tracker.workflowRunId))
        .limit(1);
      const nextLoops = (run?.loopCount ?? 0) + 1;
      await this.db
        .update(workflowRuns)
        .set({ loopCount: nextLoops })
        .where(eq(workflowRuns.id, tracker.workflowRunId));

      const targetHasGate = Boolean(tracker.steps[step.loopBackToStep]?.reviewGate);
      const withinCap =
        step.maxLoops === null ||
        step.maxLoops === undefined ||
        (targetHasGate ? nextLoops <= step.maxLoops : nextLoops < step.maxLoops);

      if (withinCap) {
        await this.launchStep(tracker.workflowRunId, task, tracker.steps, step.loopBackToStep, nextLoops + 1);
        return;
      }
      await this.finishWorkflowRun(tracker.workflowRunId, task.id, 'completed');
      return;
    }

    const nextIdx = tracker.stepIndex + 1;
    if (nextIdx < tracker.steps.length) {
      await this.launchStep(tracker.workflowRunId, task, tracker.steps, nextIdx, tracker.iteration);
    } else {
      await this.finishWorkflowRun(tracker.workflowRunId, task.id, 'completed');
    }
  }

  private async finishWorkflowRun(
    workflowRunId: string,
    taskId: string,
    status: 'completed' | 'failed' | 'cancelled',
  ): Promise<void> {
    const now = new Date();
    await this.db
      .update(workflowRuns)
      .set({ status, endedAt: now })
      .where(eq(workflowRuns.id, workflowRunId));
    const nextTaskStatus = status === 'failed' ? 'failed' : 'review';
    await this.db
      .update(tasks)
      .set({ status: nextTaskStatus, updatedAt: now })
      .where(eq(tasks.id, taskId));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        workflowRunId,
        workflowStatus: status,
        status: nextTaskStatus,
      }),
    );
  }
}
