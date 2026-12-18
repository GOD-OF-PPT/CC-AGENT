import crypto from 'node:crypto';
import {
  createWSFrame,
  type HarnessKind,
  type PermissionLevel,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import { isDroidCoreModel } from '../channels/factorySubscription.js';
import type { ModelChannelService } from '../channels/service.js';
import { isExhaustedRateLimitEventPayload } from '../context/ledger.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  hosts,
  modelChannels,
  modelGroups,
  projects,
  quotaStates,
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
import type { SessionService } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import {
  resolveLiveHarnessModel,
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

  const worst = rows.find((r) => r.status === 'exhausted') ?? rows.find((r) => r.status === 'warning') ?? rows[0];
  const status = worst?.status ?? 'normal';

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
    maxLoops: null, // D34: unlimited by default until review passes
  },
];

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
  private readonly switchingTasks = new Set<string>();
  private readonly handledAutoSwitchSessions = new Set<string>();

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
    this.sessionService.onSoftBudgetExceeded(({ taskId, sessionId }) => {
      void this.maybeAutoSwitch(taskId, sessionId).catch(() => {});
    });
  }

  setTeamService(teamService: TeamService): void {
    this.teamService = teamService;
  }

  setChannelService(channelService: ModelChannelService): void {
    this.channelService = channelService;
  }

  async seedBuiltins(): Promise<void> {
    await this.db
      .insert(workflows)
      .values({
        id: 'wf_builtin_pirf',
        slug: 'builtin-plan-impl-review-fix',
        name: '规划 → 实现 → 审查 → 修复（循环）',
        description:
          '标准多 Agent 确定性流水线：Claude 规划 → Codex 实现 → Factory Droid 审查 → Codex 修复，自动循环直至审查通过（默认不限循环次数，D34）。',
        stepsJson: BUILTIN_WORKFLOW_STEPS,
        isBuiltin: true,
      })
      .onConflictDoNothing({ target: workflows.slug });
  }

  /**
   * Collects ranked fallback executor candidates following FR-QUO-04 priority:
   * 1) Equivalence model group (e.g. `opus-5.5`: claude <-> droid <-> antigravity)
   * 2) Project/default fallback chain (`gpt-6.2-sol` xhigh -> `gemini-4-neon` high -> `claude-opus-5-5` high)
   * 3) Any remaining installed, non-exhausted harness.
   */
  private async collectFallbackCandidates(
    hostId: string,
    currentHarness: string,
    currentModel: string,
    currentChannelId: string | null = null,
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
    const hostSupportsChannels =
      !this.hub.isHostOnline(hostId) || this.hub.hasHostCapability(hostId, 'channels.custom');
    const hostSupportsFactorySub =
      !this.hub.isHostOnline(hostId) ||
      this.hub.hasHostCapability(hostId, 'channels.factory_subscription');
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

    const isSameExec = (h: string, ch: string | null | undefined) =>
      h === currentHarness && (ch ?? null) === (currentChannelId ?? null);

    const isUnavailable = (harness: string, channelId?: string | null, candidateModel?: string) => {
      if (installedByHarness.get(harness) === false) {
        return true;
      }
      const cid = channelId ?? null;
      if (cid) {
        if (!hostSupportsChannels) return true;
        const ch = channelsById.get(cid);
        if (!ch || !ch.enabled) return true;
        if (ch.wireProtocol === 'factory_subscription') {
          if (!hostSupportsFactorySub) return true;
          const qRow = quotas.find((q) => q.modelKey === `channel:${cid}`);
          const fp = (qRow?.detailJson as Record<string, unknown> | null | undefined)?.factoryPools as
            | { standard?: { exhausted?: boolean }; core?: { exhausted?: boolean } }
            | undefined;
          if (fp?.standard && fp?.core) {
            return isDroidCoreModel(candidateModel)
              ? Boolean(fp.core.exhausted)
              : Boolean(fp.standard.exhausted);
          }
          return qRow?.status === 'exhausted';
        }
        return quotas.some((q) => q.modelKey === `channel:${cid}` && q.status === 'exhausted');
      }
      const harnessRows = quotas.filter(
        (q) => q.harness === harness && !q.modelKey.startsWith('channel:'),
      );
      if (harnessRows.length === 0) return false;
      // Antigravity splits Gemini and Claude/GPT into independent quota pools;
      // match the candidate model's pool when available instead of blocking the entire harness.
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
          if (poolRow) return poolRow.status === 'exhausted';
        }
        return harnessRows.every((q) => q.status === 'exhausted');
      }
      if (harness === 'droid') {
        const targetPool = isDroidCoreModel(candidateModel) ? 'core-models' : 'standard-models';
        const poolRow = harnessRows.find((q) => q.modelKey === targetPool);
        if (poolRow) return poolRow.status === 'exhausted';
      }
      return harnessRows.some((q) => q.status === 'exhausted');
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

    // 0. Factory Droid multi-subscription account rotation (same model, zero-handoff thread resume!)
    if (currentHarness === 'droid' && factorySubChannels.length > 0) {
      const targetModel = currentModel.trim() || 'claude-opus-5-5';
      for (const ch of factorySubChannels) {
        if (!isSameExec('droid', ch.id) && !isUnavailable('droid', ch.id, targetModel)) {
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
          if (!isSameExec(candHarness, candCh) && !isUnavailable(candHarness, candCh, cand.model)) {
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
              if (!isSameExec('droid', fch.id) && !isUnavailable('droid', fch.id, cand.model)) {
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
        if (!isSameExec(candHarness, candCh) && !isUnavailable(candHarness, candCh, cand.model)) {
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
            if (!isSameExec('droid', fch.id) && !isUnavailable('droid', fch.id, cand.model)) {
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
      const alreadyOnSameCore = isSameExec('droid', fch.id) && isDroidCoreModel(currentModel);
      if (!alreadyOnSameCore && !isUnavailable('droid', fch.id, coreModel)) {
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
      if (!isSameExec(d.harness, null) && !isUnavailable(d.harness, null, d.model)) {
        pushCandidate(await resolveBuiltIn(d.harness, d.model, d.effort, 'any_available'));
      }
    }
    return results;
  }

  async selectFallbackTarget(
    hostId: string,
    currentHarness: string,
    currentModel: string,
    currentChannelId: string | null = null,
  ): Promise<{ harness: HarnessKind; channelId: string | null; model: string; effort: string; via: string } | null> {
    const candidates = await this.collectFallbackCandidates(
      hostId,
      currentHarness,
      currentModel,
      currentChannelId,
    );
    return candidates[0] ?? null;
  }

  async startWorkflowRun(input: {
    workflowId: string;
    projectId: string;
    title: string;
    description?: string;
    teamTemplateId?: string | null;
    autoSwitchEnabled?: boolean;
    safeReturnEnabled?: boolean;
    actor: string;
    ip?: string;
    userAgent?: string;
  }) {
    await this.seedBuiltins();
    const [[wf], [proj]] = await Promise.all([
      this.db.select().from(workflows).where(eq(workflows.id, input.workflowId)).limit(1),
      this.db.select().from(projects).where(eq(projects.id, input.projectId)).limit(1),
    ]);
    if (!wf) throw new Error('Workflow not found');
    if (!proj) throw new Error('Project not found');

    const steps = (wf.stepsJson ?? []) as WorkflowStepDef[];
    if (steps.length === 0) throw new Error('Workflow has no steps');

    const first = steps[0];
    const effectiveTeamTemplateId = input.teamTemplateId?.trim() ? input.teamTemplateId.trim() : null;
    let firstHarness: HarnessKind = first.harness;
    let firstChannelId: string | null = first.channelId ?? null;
    let firstModel = first.model;
    let firstEffort = first.effort;
    let firstPerm: PermissionLevel = first.permissionLevel;

    if (first.role && effectiveTeamTemplateId && !firstChannelId && this.teamService) {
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

    const task = await this.taskService.createTask({
      projectId: input.projectId,
      title: input.title,
      description: input.description ?? input.title,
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
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));

    const runId = `wfr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(workflowRuns).values({
      id: runId,
      workflowId: wf.id,
      taskId: task.id,
      status: 'running',
      currentStepIndex: 0,
      loopCount: 0,
      autoSwitchEnabled: Boolean(input.autoSwitchEnabled),
    });

    await recordAudit(this.db, {
      actor: input.actor,
      action: 'workflow.run.started',
      targetType: 'workflow_run',
      targetId: runId,
      detail: { workflowId: wf.id, taskId: task.id, stepsCount: steps.length },
      ip: input.ip,
      userAgent: input.userAgent,
    });

    const [freshTask] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    if (freshTask.worktreePath) {
      await this.launchStep(runId, freshTask, steps, 0, 1);
    }

    return { runId, taskId: task.id, workflowId: wf.id, status: 'running' };
  }

  private async launchStep(
    workflowRunId: string,
    task: TaskRow,
    steps: WorkflowStepDef[],
    stepIndex: number,
    iteration: number,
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

    // Resolve step executor from Team Template when task has teamTemplateId & step defines role (FR-ROLE-04)
    let chosenHarness: HarnessKind = step.harness;
    let chosenChannelId: string | null = step.channelId ?? null;
    let chosenModel = step.model;
    let chosenEffort = step.effort;
    let chosenPerm: PermissionLevel = step.permissionLevel;
    if (step.role && task.teamTemplateId && !chosenChannelId && this.teamService) {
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
    if (isQuotaTrigger && env.taskId) {
      await this.maybeAutoSwitch(env.taskId, env.sessionId);
      return;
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

  private async maybeAutoSwitch(taskId: string, failedSessionId?: string): Promise<void> {
    if (this.switchingTasks.has(taskId)) return;
    if (failedSessionId && this.handledAutoSwitchSessions.has(failedSessionId)) return;

    this.switchingTasks.add(taskId);
    let markedSessionHandled = false;
    try {
      const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!task || !task.autoSwitchEnabled || !task.worktreePath) return;

      // Ignore trailing error/failed events from a session that has already been superseded
      if (failedSessionId) {
        const latest = await this.sessionService.getLatestSession(taskId);
        if (latest && latest.id !== failedSessionId) {
          this.handledAutoSwitchSessions.add(failedSessionId);
          return;
        }
      }

      // Refresh live Factory Droid dual-pool quotas before choosing a fallback candidate
      if (this.channelService && (task.harness === 'droid' || task.channelId)) {
        await this.channelService.pollFactorySubscriptionQuotas().catch(() => {});
      }

      const candidates = await this.collectFallbackCandidates(
        task.hostId,
        task.harness,
        task.model,
        task.channelId ?? null,
      );
      if (candidates.length === 0) return;

      // Score candidates within the highest-priority fallback tier (equivalence > fallback_chain > any_available)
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
        reason: `额度自动切换 (${target.via})`,
        actor: 'system:auto_switch',
      });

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
   * once the original preferred executor's quota recovers to `normal`.
   */
  private async maybeSafePointReturn(taskId: string, settledSessionId?: string): Promise<void> {
    if (this.switchingTasks.has(taskId)) return;
    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (
      !task ||
      !task.safeReturnEnabled ||
      !task.originalHarness ||
      (task.originalHarness === task.harness &&
        (task.originalChannelId ?? null) === (task.channelId ?? null)) ||
      !task.worktreePath
    ) {
      return;
    }

    if (settledSessionId) {
      const latest = await this.sessionService.getLatestSession(taskId);
      if (latest && latest.id !== settledSessionId) {
        return;
      }
    }

    const origCh = task.originalChannelId ?? null;
    const allHostQuotas = await this.db
      .select()
      .from(quotaStates)
      .where(eq(quotaStates.hostId, task.hostId));
    const qRows = origCh
      ? allHostQuotas.filter((q) => q.modelKey === `channel:${origCh}`)
      : allHostQuotas.filter(
          (q) => q.harness === task.originalHarness && !q.modelKey.startsWith('channel:'),
        );
    const recovered =
      qRows.length > 0 &&
      qRows.every((q) => q.status === 'normal' || (q.resetAt && q.resetAt.getTime() <= Date.now()));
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

      await this.db
        .update(tasks)
        .set({ originalHarness: null, originalChannelId: null, originalModel: null, updatedAt: new Date() })
        .where(eq(tasks.id, task.id));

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

      await recordAudit(this.db, {
        actor: 'system:safe_return',
        action: 'quota.safe_return.executed',
        targetType: 'task',
        targetId: task.id,
        detail: {
          fromHarness: task.harness,
          toHarness: targetHarness,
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

      if (step.maxLoops === null || step.maxLoops === undefined || nextLoops < step.maxLoops) {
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

  private async finishWorkflowRun(workflowRunId: string, taskId: string, status: 'completed' | 'failed'): Promise<void> {
    const now = new Date();
    await this.db
      .update(workflowRuns)
      .set({ status, endedAt: now })
      .where(eq(workflowRuns.id, workflowRunId));
    await this.db
      .update(tasks)
      .set({ status: status === 'completed' ? 'review' : 'failed', updatedAt: now })
      .where(eq(tasks.id, taskId));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        workflowRunId,
        workflowStatus: status,
        status: status === 'completed' ? 'review' : 'failed',
      }),
    );
  }
}
