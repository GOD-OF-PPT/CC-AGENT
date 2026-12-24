import crypto from 'node:crypto';
import {
  createWSFrame,
  HARNESS_KINDS,
  type HarnessKind,
  type WorktreeCreateCommand,
  type WorktreeReadFileCommand,
  type WorktreeVerifyCommand,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  automations,
  hostEvents,
  hosts,
  learningItems,
  projects,
  projectOptimizationConfigs,
  projectOptimizationRuns,
  sessions,
  tasks,
  type ApprovalRow,
  type ExecutorFallbackSlot,
  type ProjectOptimizationConfigRow,
  type ProjectOptimizationRunRow,
  type ProjectRow,
  type TaskRow,
} from '../db/schema.js';
import type { ApprovalService } from '../approvals/routes.js';
import type { HostHub } from '../hosts/hub.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import type { PushService } from '../push/service.js';
import type { SessionService } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import {
  GLOBAL_SCOPE_KEY,
  neutralizeEmbeddedSlashCommands,
  redactLearningSecrets,
} from './persona.js';
import { computeJaccardSimilarity, extractSemanticTokens } from './rsiKernel.js';

export const PROJECT_OPTIMIZER_SOURCE = 'project_self_optimizer';
export const PROJECT_OPTIMIZER_ROLE = 'project_optimizer';

export type ProjectExecutionMode = 'isolated_worktree' | 'main_dir_readonly_report';
export type ProjectDisposalPolicy = 'auto_merge_low_risk' | 'review_card';

export interface DeclarativeCoChangePair {
  trigger: string;
  requiredAny: string[];
  reason: string;
}

export interface DeclarativeForbiddenPattern {
  pathPrefix: string;
  regex: string;
  reason: string;
}

export interface ProjectInvariantsSpec {
  coChangePairs: DeclarativeCoChangePair[];
  forbiddenPatterns: DeclarativeForbiddenPattern[];
  budget: {
    maxTouchedFiles: number;
    maxNetAdditions: number;
  };
}

export interface ProjectHotspotEntry {
  path: string;
  fixCommits: number;
  totalCommits: number;
  riskScore: number;
}

export interface ProjectHotspotSummary {
  commitsAnalyzed: number;
  topDirectories: ProjectHotspotEntry[];
  topFiles: ProjectHotspotEntry[];
  synthesizedAt: string | null;
}

export interface ProjectOptimizationConfigView {
  projectId: string;
  projectName: string;
  hostId: string | null;
  hostOnline: boolean;
  enabled: boolean;
  residentTaskId: string | null;
  automationId: string | null;
  cronExpr: string;
  executionMode: ProjectExecutionMode;
  disposalPolicy: ProjectDisposalPolicy;
  primaryExecutor: ExecutorFallbackSlot | null;
  fallbackExecutors: ExecutorFallbackSlot[];
  autoPoolFallbackEnabled: boolean;
  verifyCommands: string[];
  invariants: ProjectInvariantsSpec;
  hotspotSummary: ProjectHotspotSummary;
  failureBlacklistCount: number;
  rotationCursor: number;
  lastSynthesizedAt: string | null;
  updatedAt: string;
}

export interface ProjectOptimizationRunView {
  id: string;
  projectId: string;
  hostId: string | null;
  candidateTaskId: string | null;
  sessionId: string | null;
  auditDimension: string;
  branchName: string | null;
  worktreePath: string | null;
  harness: string;
  channelId: string | null;
  model: string;
  usedFallback: boolean;
  status: string;
  disposalPolicy: ProjectDisposalPolicy;
  touchedFilesCount: number;
  additions: number;
  deletions: number;
  gateReport: Record<string, unknown>;
  summary: string;
  mergedCommitSha: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ManagedProjectOptimizerSummary {
  projectId: string;
  projectName: string;
  repoPath: string;
  hostId: string;
  hostName?: string | null;
  hostOnline: boolean;
  enabled: boolean;
  disposalPolicy: ProjectDisposalPolicy;
  executionMode: ProjectExecutionMode;
  verifyCommandsCount: number;
  lastRunStatus: string | null;
  lastRunAt: string | null;
  autoMergedCount: number;
  reviewReadyCount: number;
}

export interface ProjectOptimizerHostBridge {
  getAuditDimensions(): ReadonlyArray<{
    index: number;
    slug: string;
    title: string;
    focusHint: string;
  }>;
  buildFoundationBriefMarkdown(): Promise<string>;
  buildSelfEvolutionDigestMarkdown(opts?: {
    projectId?: string | null;
    auditCycleIndex?: number;
    includeFoundationBrief?: boolean;
  }): Promise<string>;
  resolveExecutorForProject(opts: {
    hostId: string;
    primary: {
      hostId?: string | null;
      harness: HarnessKind;
      channelId: string | null;
      model: string;
      effort: string;
    };
    fallbackChain: ExecutorFallbackSlot[];
    autoPoolFallbackEnabled: boolean;
    allowedCrossHostIds?: ReadonlySet<string>;
  }): Promise<{
    hostId?: string | null;
    hostName?: string | null;
    harness: HarnessKind;
    channelId: string | null;
    channelName: string | null;
    model: string;
    effort: string;
    usedFallback: boolean;
    fallbackReason: string | null;
  }>;
  ensureResidentForProject(opts: {
    projectId: string;
    cronExpr?: string;
    actor: string;
  }): Promise<{
    task: {
      id: string;
      harness: string;
      channelId?: string | null;
      model: string;
      effort: string;
    } | null;
    automation: { id: string; cronExpr: string; enabled: boolean } | null;
  } | null>;
  recordPromotedGlobalLearning(opts: {
    kind: 'rule' | 'skill';
    slug: string;
    title: string;
    problemSummary: string;
    rootCause: string;
    fixSummary: string;
    contentMarkdown: string;
    triggerGlobs: string[];
    actor: string;
  }): Promise<{ id: string; slug: string; title: string }>;
  ingestRejectionSignal?(opts: {
    hostId: string;
    taskId: string;
    sessionId: string | null;
    harness: string;
    text: string;
  }): Promise<void>;
}

export interface ProjectOptimizationRunDiffView {
  runId: string;
  projectId: string;
  branchName: string | null;
  status: string;
  totalAdditions: number;
  totalDeletions: number;
  cleaned?: boolean;
  files: Array<{
    path: string;
    status?: string;
    additions: number;
    deletions: number;
    patch: string;
  }>;
}

const DEFAULT_INVARIANTS: ProjectInvariantsSpec = {
  coChangePairs: [
    {
      trigger: 'AGENTS.md',
      requiredAny: ['CLAUDE.md', 'GEMINI.md'],
      reason: '修改 AGENTS.md 必须同步更新 CLAUDE.md 与 GEMINI.md',
    },
  ],
  forbiddenPatterns: [],
  budget: {
    maxTouchedFiles: 12,
    maxNetAdditions: 800,
  },
};

function parseInvariants(raw: unknown): ProjectInvariantsSpec {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const coChangePairs = Array.isArray(obj.coChangePairs)
    ? (obj.coChangePairs as DeclarativeCoChangePair[])
    : DEFAULT_INVARIANTS.coChangePairs;
  const forbiddenPatterns = Array.isArray(obj.forbiddenPatterns)
    ? (obj.forbiddenPatterns as DeclarativeForbiddenPattern[])
    : [];
  const budgetObj = obj.budget && typeof obj.budget === 'object' ? (obj.budget as Record<string, unknown>) : {};
  return {
    coChangePairs,
    forbiddenPatterns,
    budget: {
      maxTouchedFiles:
        typeof budgetObj.maxTouchedFiles === 'number' && budgetObj.maxTouchedFiles > 0
          ? budgetObj.maxTouchedFiles
          : 12,
      maxNetAdditions:
        typeof budgetObj.maxNetAdditions === 'number' && budgetObj.maxNetAdditions > 0
          ? budgetObj.maxNetAdditions
          : 800,
    },
  };
}

function parseHotspots(raw: unknown): ProjectHotspotSummary {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    commitsAnalyzed: typeof obj.commitsAnalyzed === 'number' ? obj.commitsAnalyzed : 0,
    topDirectories: Array.isArray(obj.topDirectories) ? (obj.topDirectories as ProjectHotspotEntry[]) : [],
    topFiles: Array.isArray(obj.topFiles) ? (obj.topFiles as ProjectHotspotEntry[]) : [],
    synthesizedAt: typeof obj.synthesizedAt === 'string' ? obj.synthesizedAt : null,
  };
}

export function serializeProjectOptimizationRun(
  row: ProjectOptimizationRunRow,
): ProjectOptimizationRunView {
  return {
    id: row.id,
    projectId: row.projectId,
    hostId: row.hostId ?? null,
    candidateTaskId: row.candidateTaskId ?? null,
    sessionId: row.sessionId ?? null,
    auditDimension: row.auditDimension,
    branchName: row.branchName ?? null,
    worktreePath: row.worktreePath ?? null,
    harness: row.harness,
    channelId: row.channelId ?? null,
    model: row.model,
    usedFallback: Boolean(row.usedFallback),
    status: row.status,
    disposalPolicy:
      row.disposalPolicy === 'review_card' ? 'review_card' : 'auto_merge_low_risk',
    touchedFilesCount: row.touchedFilesCount ?? 0,
    additions: row.additions ?? 0,
    deletions: row.deletions ?? 0,
    gateReport:
      row.gateReportJson && typeof row.gateReportJson === 'object'
        ? (row.gateReportJson as Record<string, unknown>)
        : {},
    summary: row.summary || '',
    mergedCommitSha: row.mergedCommitSha ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    completedAt:
      row.completedAt instanceof Date ? row.completedAt.toISOString() : (row.completedAt ?? null),
  };
}

function isSensitiveFilePath(filePath: string): boolean {
  const lower = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    /(?:^|\/)\.env(?:\.|$)/i.test(lower) ||
    /\.(?:pem|key|p12|pfx|crt)$/i.test(lower) ||
    /(?:id_rsa|id_ed25519|secrets?\.(?:json|yaml|yml|toml))$/i.test(lower)
  );
}

/**
 * Reconstructs a unified diff patch string from either explicit `patch`/`diff`/`hunks`
 * or `cc-host`'s structured `GitDiffFile.lines` (`{ kind: 'add'|'del'|'hunk'|'ctx', text }`).
 */
function formatDiffFilePatch(rec: Record<string, unknown>): string {
  if (typeof rec.patch === 'string' && rec.patch.length > 0) return rec.patch;
  if (typeof rec.diff === 'string' && rec.diff.length > 0) return rec.diff;
  if (typeof rec.hunks === 'string' && rec.hunks.length > 0) return rec.hunks;
  if (Array.isArray(rec.lines) && rec.lines.length > 0) {
    return rec.lines
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return '';
        const ln = entry as { kind?: unknown; text?: unknown };
        const text = typeof ln.text === 'string' ? ln.text : '';
        if (ln.kind === 'add') return `+${text}`;
        if (ln.kind === 'del') return `-${text}`;
        if (ln.kind === 'hunk') return text;
        return ` ${text}`;
      })
      .join('\n');
  }
  return '';
}

function isCcAgentRepo(project: Pick<ProjectRow, 'name' | 'repoPath'>): boolean {
  return (
    project.name.toLowerCase().includes('cc-agent') ||
    project.repoPath.toLowerCase().includes('cc-agent')
  );
}

function defaultVerifyCommandsForProject(project: ProjectRow): string[] {
  const safe = Array.isArray(project.safeCommandsJson)
    ? (project.safeCommandsJson as string[]).filter((s) => typeof s === 'string' && s.trim())
    : [];
  if (safe.length > 0) return safe.slice(0, 4);
  if (isCcAgentRepo(project)) {
    return ['pnpm protocol:check', 'pnpm typecheck'];
  }
  return [];
}

const CLOUD_MODULE_DEFAULT_TEST_SUITES: ReadonlyArray<{ prefix: string; suite: string }> = [
  { prefix: 'apps/cloud/src/learning/', suite: 'test/learn-and-resident-evolution.test.ts' },
  { prefix: 'apps/cloud/src/hosts/', suite: 'test/pg-safe-json-and-hub.test.ts' },
  { prefix: 'apps/cloud/src/lib/', suite: 'test/pg-safe-json-and-hub.test.ts' },
  { prefix: 'apps/cloud/src/channels/', suite: 'test/model-channels.test.ts' },
  { prefix: 'apps/cloud/src/workflows/', suite: 'test/cross-harness-boundaries.test.ts' },
  { prefix: 'apps/cloud/src/quotas/', suite: 'test/cross-harness-boundaries.test.ts' },
  { prefix: 'apps/cloud/src/approvals/', suite: 'test/codex-interactive-questions.test.ts' },
  { prefix: 'apps/cloud/src/automations/', suite: 'test/automation-watchdog.test.ts' },
  { prefix: 'apps/cloud/src/context/', suite: 'test/goal-and-authoritative-handoff.test.ts' },
  { prefix: 'apps/cloud/src/goals/', suite: 'test/goal-and-authoritative-handoff.test.ts' },
  { prefix: 'apps/cloud/src/mcp/', suite: 'test/cross-session-acceptance.test.ts' },
  { prefix: 'apps/cloud/src/usage/', suite: 'test/subscription-quota-dashboard.test.ts' },
  { prefix: 'apps/cloud/src/sessions/', suite: 'test/codex-session-lock-release.test.ts' },
  { prefix: 'apps/cloud/src/tasks/', suite: 'test/codex-session-lock-release.test.ts' },
  { prefix: 'apps/cloud/src/projects/', suite: 'test/host-explorer.test.ts' },
  { prefix: 'apps/cloud/src/models/', suite: 'test/models-and-transcript.test.ts' },
];

/**
 * Derives diff-targeted, cross-platform automated test commands for Gate 4 on CC-AGENT
 * repositories so every isolated optimization candidate executes real unit/regression tests
 * on the selected host (including Windows `cmd /c` without `cd`/`&&` shell chaining).
 */
export function deriveDiffTargetedTestCommands(
  project: Pick<ProjectRow, 'name' | 'repoPath'> | null | undefined,
  touchedPaths: ReadonlyArray<string>,
  baseVerifyCommands: ReadonlyArray<string> = [],
): string[] {
  if (!project || !isCcAgentRepo(project) || touchedPaths.length === 0) {
    return [];
  }
  const normalizedPaths = touchedPaths
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim())
    .filter(Boolean);
  if (normalizedPaths.length === 0) return [];

  const existingSet = new Set(baseVerifyCommands.map((c) => c.trim().toLowerCase()));
  const derived: string[] = [];
  const pushUnique = (cmd: string) => {
    const clean = cmd.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (existingSet.has(key)) return;
    existingSet.add(key);
    derived.push(clean);
  };

  if (normalizedPaths.some((p) => p.startsWith('packages/protocol/'))) {
    pushUnique('pnpm --filter @cc-agent/protocol run test');
  }

  const webTouched = normalizedPaths.filter((p) => p.startsWith('apps/web/'));
  if (webTouched.length > 0) {
    const webTests = Array.from(
      new Set(
        webTouched
          .filter((p) => /\.test\.tsx?$/i.test(p))
          .map((p) => p.slice('apps/web/'.length)),
      ),
    );
    if (webTests.length > 0 && webTests.length <= 6) {
      pushUnique(`pnpm --filter @cc-agent/web exec vitest run ${webTests.join(' ')}`);
    } else {
      pushUnique('pnpm --filter @cc-agent/web run test');
    }
  }

  const cloudTouched = normalizedPaths.filter((p) => p.startsWith('apps/cloud/'));
  if (cloudTouched.length > 0) {
    const explicitCloudTests = Array.from(
      new Set(
        cloudTouched
          .filter((p) => /^apps\/cloud\/test\/[^/]+\.test\.ts$/i.test(p))
          .map((p) => p.slice('apps/cloud/'.length)),
      ),
    );
    let targetSuites = explicitCloudTests;
    if (targetSuites.length === 0) {
      const mapped = new Set<string>();
      for (const p of cloudTouched) {
        for (const rule of CLOUD_MODULE_DEFAULT_TEST_SUITES) {
          if (p.startsWith(rule.prefix)) {
            mapped.add(rule.suite);
          }
        }
      }
      if (mapped.size === 0 && cloudTouched.some((p) => p.startsWith('apps/cloud/src/'))) {
        mapped.add('test/pg-safe-json-and-hub.test.ts');
      }
      targetSuites = Array.from(mapped);
    }
    if (targetSuites.length > 0) {
      pushUnique(
        `pnpm --filter @cc-agent/cloud exec vitest run ${targetSuites.slice(0, 6).join(' ')}`,
      );
    }
  }

  if (normalizedPaths.some((p) => p.startsWith('host/'))) {
    // Single-segment `go -C host test ./...` avoids `cd`/`&&` so cc-host VerifyWorktreeCommand
    // allowlists and executes it cleanly under both Windows `cmd /c` and POSIX `sh -c`.
    pushUnique('go -C host test ./...');
  }

  return derived;
}

/**
 * Universal Project Self-Optimization Engine (Agent 2):
 * - Generalizes self-optimization to ANY registered non-scratch project.
 * - Synthesizes cold-start Git Hotspots & Declarative Invariants via Host WSS `git.worktree.verify`.
 * - Runs autonomous optimization candidates inside isolated `git worktree` sandboxes.
 * - Enforces the 4-Gate Combined Metrics Verifier (Diff Safety -> Invariants & Secrets -> Budget -> Executable Verifiers).
 * - Supports `auto_merge_low_risk` (全绿自动合入) with dirty-main-tree conflict fallback to `review_card`.
 * - Executes cross-project promotion (`Specialized -> General`) into System 1 Personal Meta-Harness.
 */
export class ProjectSelfOptimizationEngine {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService?: TaskService;
  private readonly sessionService: SessionService;
  private readonly approvalService?: ApprovalService;
  private readonly pushService?: PushService;
  private readonly bridge: ProjectOptimizerHostBridge;
  private readonly activeProjectLocks = new Set<string>();
  private readonly verifyingRunIds = new Set<string>();
  private readonly disposingRunIds = new Set<string>();

  constructor(deps: {
    db: AppDb;
    hub: HostHub;
    taskService?: TaskService;
    sessionService: SessionService;
    approvalService?: ApprovalService;
    pushService?: PushService;
    bridge: ProjectOptimizerHostBridge;
  }) {
    this.db = deps.db;
    this.hub = deps.hub;
    this.taskService = deps.taskService;
    this.sessionService = deps.sessionService;
    this.approvalService = deps.approvalService;
    this.pushService = deps.pushService;
    this.bridge = deps.bridge;
    if (this.approvalService) {
      this.approvalService.onCustomApprovalDecided((info) =>
        this.handleOptimizationReviewApproval(info),
      );
    }
  }

  private async releaseCandidateSessions(
    task: Pick<TaskRow, 'id' | 'hostId'>,
    reason: string,
  ): Promise<void> {
    if (typeof this.sessionService.closeAllSessionsForTask === 'function') {
      await this.sessionService
        .closeAllSessionsForTask(task.id, task.hostId, reason)
        .catch(() => {});
    }
  }

  private serializeConfig(
    row: ProjectOptimizationConfigRow,
    project: ProjectRow,
  ): ProjectOptimizationConfigView {
    return {
      projectId: row.projectId,
      projectName: project.name,
      hostId: row.hostId ?? project.hostId,
      hostOnline: this.hub.isHostOnline(row.hostId ?? project.hostId),
      enabled: row.enabled,
      residentTaskId: row.residentTaskId ?? null,
      automationId: row.automationId ?? null,
      cronExpr: row.cronExpr || '0 */6 * * *',
      executionMode:
        row.executionMode === 'main_dir_readonly_report'
          ? 'main_dir_readonly_report'
          : 'isolated_worktree',
      disposalPolicy:
        row.disposalPolicy === 'review_card' ? 'review_card' : 'auto_merge_low_risk',
      primaryExecutor:
        row.primaryExecutorJson && typeof row.primaryExecutorJson === 'object'
          ? (row.primaryExecutorJson as ExecutorFallbackSlot)
          : null,
      fallbackExecutors: Array.isArray(row.fallbackExecutorsJson)
        ? (row.fallbackExecutorsJson as ExecutorFallbackSlot[])
        : [],
      autoPoolFallbackEnabled: row.autoPoolFallbackEnabled ?? true,
      verifyCommands: Array.isArray(row.verifyCommandsJson)
        ? (row.verifyCommandsJson as string[])
        : [],
      invariants: parseInvariants(row.invariantsJson),
      hotspotSummary: parseHotspots(row.hotspotSummaryJson),
      failureBlacklistCount: Array.isArray(row.failureBlacklistJson)
        ? row.failureBlacklistJson.length
        : 0,
      rotationCursor: row.rotationCursor ?? 0,
      lastSynthesizedAt:
        row.lastSynthesizedAt instanceof Date
          ? row.lastSynthesizedAt.toISOString()
          : (row.lastSynthesizedAt ?? null),
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    };
  }

  async ensureConfig(
    projectId: string,
    opts?: {
      enabled?: boolean;
      residentTaskId?: string | null;
      automationId?: string | null;
      cronExpr?: string;
      executionMode?: ProjectExecutionMode;
      disposalPolicy?: ProjectDisposalPolicy;
      primaryExecutor?: ExecutorFallbackSlot | null;
      fallbackExecutors?: ExecutorFallbackSlot[];
      autoPoolFallbackEnabled?: boolean;
      verifyCommands?: string[];
      invariants?: Partial<ProjectInvariantsSpec>;
      provisionResident?: boolean;
      actor?: string;
    },
  ): Promise<ProjectOptimizationConfigView> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found or is a scratch free-chat project');
    }

    const [existing] = await this.db
      .select()
      .from(projectOptimizationConfigs)
      .where(eq(projectOptimizationConfigs.projectId, project.id))
      .limit(1);

    const now = new Date();
    const isCcAgent =
      project.name.toLowerCase().includes('cc-agent') ||
      project.repoPath.toLowerCase().includes('cc-agent');
    const defaultInvariants: ProjectInvariantsSpec = {
      coChangePairs: [
        ...DEFAULT_INVARIANTS.coChangePairs,
        ...(isCcAgent
          ? [
              {
                trigger: 'host/cmd/cc-host/main.go',
                requiredAny: ['apps/web/src/features/settings/SettingsPage.tsx'],
                reason: '修改 HostVersion 须同步更新 LATEST_HOST_VERSION',
              },
            ]
          : []),
      ],
      forbiddenPatterns: isCcAgent
        ? [
            {
              pathPrefix: 'apps/cloud/src/',
              regex: 'from\\s+[\'"]node:fs[\'"]',
              reason: 'FR-SEC-06: Cloud 控制面严禁直接用 node:fs 访问宿主机项目目录',
            },
          ]
        : [],
      budget: { maxTouchedFiles: 12, maxNetAdditions: 800 },
    };

    let residentTaskId =
      opts?.residentTaskId !== undefined ? opts.residentTaskId : (existing?.residentTaskId ?? null);
    let automationId =
      opts?.automationId !== undefined ? opts.automationId : (existing?.automationId ?? null);
    let primaryExecutor =
      opts?.primaryExecutor !== undefined
        ? opts.primaryExecutor
        : ((existing?.primaryExecutorJson as ExecutorFallbackSlot | null) ?? null);

    const nextEnabled = opts?.enabled !== undefined ? opts.enabled : (existing?.enabled ?? true);
    const nextCron = opts?.cronExpr?.trim() || existing?.cronExpr || '0 */6 * * *';

    if (opts?.provisionResident !== false && nextEnabled && (!residentTaskId || !automationId)) {
      const ensured = await this.bridge
        .ensureResidentForProject({
          projectId: project.id,
          cronExpr: nextCron,
          actor: opts?.actor || 'system:project-optimizer',
        })
        .catch(() => null);
      if (ensured?.task) {
        residentTaskId = ensured.task.id;
        if (!primaryExecutor) {
          primaryExecutor = {
            harness: ensured.task.harness,
            channelId: ensured.task.channelId ?? null,
            model: ensured.task.model,
            effort: ensured.task.effort || 'high',
          };
        }
      }
      if (ensured?.automation) {
        automationId = ensured.automation.id;
      }
    }

    if (!existing) {
      const initialVerify =
        opts?.verifyCommands !== undefined
          ? opts.verifyCommands.filter((c) => c.trim()).slice(0, 8)
          : defaultVerifyCommandsForProject(project);
      await this.db
        .insert(projectOptimizationConfigs)
        .values({
          projectId: project.id,
          hostId: project.hostId,
          enabled: nextEnabled,
          residentTaskId,
          automationId,
          cronExpr: nextCron,
          executionMode: opts?.executionMode ?? 'isolated_worktree',
          disposalPolicy: opts?.disposalPolicy ?? 'auto_merge_low_risk',
          primaryExecutorJson: primaryExecutor
            ? (sanitizePgValue(primaryExecutor) as ExecutorFallbackSlot)
            : null,
          fallbackExecutorsJson: sanitizePgValue(opts?.fallbackExecutors ?? []) as ExecutorFallbackSlot[],
          autoPoolFallbackEnabled: opts?.autoPoolFallbackEnabled ?? true,
          verifyCommandsJson: initialVerify,
          invariantsJson: sanitizePgValue(
            opts?.invariants ? { ...defaultInvariants, ...opts.invariants } : defaultInvariants,
          ) as unknown as Record<string, unknown>,
          hotspotSummaryJson: {},
          failureBlacklistJson: [],
          rotationCursor: 0,
          updatedAt: now,
        })
        .onConflictDoNothing();
    } else {
      const mergedInvariants = opts?.invariants
        ? { ...parseInvariants(existing.invariantsJson), ...opts.invariants }
        : undefined;
      await this.db
        .update(projectOptimizationConfigs)
        .set({
          hostId: project.hostId,
          enabled: nextEnabled,
          residentTaskId,
          automationId,
          cronExpr: nextCron,
          ...(opts?.executionMode ? { executionMode: opts.executionMode } : {}),
          ...(opts?.disposalPolicy ? { disposalPolicy: opts.disposalPolicy } : {}),
          ...(primaryExecutor !== undefined
            ? {
                primaryExecutorJson: primaryExecutor
                  ? (sanitizePgValue(primaryExecutor) as ExecutorFallbackSlot)
                  : null,
              }
            : {}),
          ...(opts?.fallbackExecutors !== undefined
            ? {
                fallbackExecutorsJson: sanitizePgValue(opts.fallbackExecutors) as ExecutorFallbackSlot[],
              }
            : {}),
          ...(typeof opts?.autoPoolFallbackEnabled === 'boolean'
            ? { autoPoolFallbackEnabled: opts.autoPoolFallbackEnabled }
            : {}),
          ...(opts?.verifyCommands !== undefined
            ? { verifyCommandsJson: opts.verifyCommands.filter((c) => c.trim()).slice(0, 8) }
            : {}),
          ...(mergedInvariants
            ? { invariantsJson: sanitizePgValue(mergedInvariants) as Record<string, unknown> }
            : {}),
          updatedAt: now,
        })
        .where(eq(projectOptimizationConfigs.projectId, project.id));
    }

    if (automationId && (opts?.enabled !== undefined || opts?.cronExpr !== undefined)) {
      await this.db
        .update(automations)
        .set({
          enabled: nextEnabled,
          cronExpr: nextCron,
        })
        .where(eq(automations.id, automationId))
        .catch(() => {});
    }

    const [saved] = await this.db
      .select()
      .from(projectOptimizationConfigs)
      .where(eq(projectOptimizationConfigs.projectId, project.id))
      .limit(1);
    return this.serializeConfig(saved!, project);
  }

  /**
   * Reconciles orphaned `running`/`verifying` optimization runs whose session was
   * interrupted by a host or Cloud restart, preventing permanent single-flight deadlocks
   * while rescuing completed (`idle`) turns into the 4-Gate verifier.
   */
  async reconcileStaleRuns(projectId?: string): Promise<number> {
    const whereClause = projectId
      ? and(
          eq(projectOptimizationRuns.projectId, projectId),
          inArray(projectOptimizationRuns.status, ['running', 'verifying']),
        )
      : inArray(projectOptimizationRuns.status, ['running', 'verifying']);
    const activeRuns = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(whereClause)
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(20);
    if (activeRuns.length === 0) return 0;

    let reconciled = 0;
    const nowMs = Date.now();
    for (const run of activeRuns) {
      if (this.verifyingRunIds.has(run.id) || this.activeProjectLocks.has(run.projectId)) {
        continue;
      }
      const createdMs =
        run.createdAt instanceof Date ? run.createdAt.getTime() : Date.parse(String(run.createdAt));
      const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;

      if (run.status === 'verifying') {
        if (ageMs < 5 * 60_000) continue;
        // Wait for an offline host to reconnect within the 45m grace window before re-running
        // Gate 1–4 verification so a transient disconnect does not force an infra error.
        if (run.hostId && !this.hub.isHostOnline(run.hostId) && ageMs < 45 * 60_000) {
          continue;
        }
        if (run.candidateTaskId) {
          await this.db
            .update(projectOptimizationRuns)
            .set({ status: 'running' })
            .where(eq(projectOptimizationRuns.id, run.id));
          void this.handleProjectOptimizerTurnSettled({
            taskId: run.candidateTaskId,
            sessionId: run.sessionId ?? undefined,
            status: 'idle',
          }).catch(() => {});
          reconciled++;
        } else {
          await this.db
            .update(projectOptimizationRuns)
            .set({
              status: 'gate_failed',
              summary: '四重门禁验证因服务重启中断，已自动释放巡检锁',
              completedAt: new Date(),
            })
            .where(eq(projectOptimizationRuns.id, run.id));
          reconciled++;
        }
        continue;
      }

      // status === 'running'
      const [ses] = run.sessionId
        ? await this.db
            .select({ id: sessions.id, status: sessions.status })
            .from(sessions)
            .where(eq(sessions.id, run.sessionId))
            .limit(1)
        : run.candidateTaskId
          ? await this.db
              .select({ id: sessions.id, status: sessions.status })
              .from(sessions)
              .where(eq(sessions.taskId, run.candidateTaskId))
              .orderBy(desc(sessions.startedAt))
              .limit(1)
          : [];

      if (ses?.status === 'idle' && run.candidateTaskId) {
        if (run.hostId && !this.hub.isHostOnline(run.hostId) && ageMs < 45 * 60_000) {
          continue;
        }
        void this.handleProjectOptimizerTurnSettled({
          taskId: run.candidateTaskId,
          sessionId: ses.id,
          status: 'idle',
        }).catch(() => {});
        reconciled++;
        continue;
      }

      const sessionDead =
        !ses ||
        ses.status === 'interrupted' ||
        ses.status === 'failed' ||
        ses.status === 'cancelled' ||
        ses.status === 'stopped';
      if (!sessionDead && ageMs < 45 * 60_000) {
        continue;
      }

      if (run.candidateTaskId) {
        const [candTask] = await this.db
          .select()
          .from(tasks)
          .where(eq(tasks.id, run.candidateTaskId))
          .limit(1);
        if (candTask) {
          await this.releaseCandidateSessions(candTask, 'optimizer_stale_reconcile');
          if (
            this.taskService &&
            candTask.mode === 'worktree' &&
            this.hub.isHostOnline(candTask.hostId)
          ) {
            await this.taskService
              .finishTask(candTask, 'discard', undefined, 'system:project-optimizer')
              .catch(() => {});
          }
          await this.db
            .update(tasks)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(tasks.id, candTask.id))
            .catch(() => {});
        }
      }

      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          summary: sessionDead
            ? `隔离沙箱会话因宿主机或云端重启中断（${ses?.status ?? 'missing'}），已自动回收并释放巡检锁`
            : '隔离沙箱巡检超时未结束，已自动回收并释放巡检锁',
          gateReportJson: sanitizePgValue({
            interrupted: true,
            sessionStatus: ses?.status ?? 'missing',
          }) as Record<string, unknown>,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      reconciled++;
    }
    return reconciled;
  }

  async getConfigAndRuns(projectId: string): Promise<{
    config: ProjectOptimizationConfigView;
    runs: ProjectOptimizationRunView[];
  }> {
    await this.reconcileStaleRuns(projectId).catch(() => {});
    const config = await this.ensureConfig(projectId, { provisionResident: false });
    const runsRaw = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(eq(projectOptimizationRuns.projectId, projectId))
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(12);
    return {
      config,
      runs: runsRaw.map(serializeProjectOptimizationRun),
    };
  }

  async listManagedProjects(): Promise<ManagedProjectOptimizerSummary[]> {
    const [allProjects, allHosts, allConfigs, recentRuns] = await Promise.all([
      this.db.select().from(projects).orderBy(asc(projects.createdAt)),
      this.db.select({ id: hosts.id, name: hosts.name }).from(hosts),
      this.db.select().from(projectOptimizationConfigs),
      this.db
        .select()
        .from(projectOptimizationRuns)
        .orderBy(desc(projectOptimizationRuns.createdAt))
        .limit(120),
    ]);

    const hostNameById = new Map(allHosts.map((h) => [h.id, h.name]));
    const cfgByProj = new Map(allConfigs.map((c) => [c.projectId, c]));
    const runsByProj = new Map<string, ProjectOptimizationRunRow[]>();
    for (const r of recentRuns) {
      const list = runsByProj.get(r.projectId) ?? [];
      list.push(r);
      runsByProj.set(r.projectId, list);
    }

    return allProjects
      .filter((p) => {
        if (p.id.startsWith('proj_chat_')) return false;
        if (!cfgByProj.has(p.id) && /[\\/]\.cc-worktrees[\\/]/i.test(p.repoPath)) return false;
        return true;
      })
      .map((p): ManagedProjectOptimizerSummary => {
        const cfg = cfgByProj.get(p.id);
        const pRuns = runsByProj.get(p.id) ?? [];
        const latest = pRuns[0] ?? null;
        return {
          projectId: p.id,
          projectName: p.name,
          repoPath: p.repoPath,
          hostId: p.hostId,
          hostName: hostNameById.get(p.hostId) ?? null,
          hostOnline: this.hub.isHostOnline(p.hostId),
          enabled: cfg?.enabled ?? false,
          disposalPolicy:
            cfg?.disposalPolicy === 'review_card' ? 'review_card' : 'auto_merge_low_risk',
          executionMode:
            cfg?.executionMode === 'main_dir_readonly_report'
              ? 'main_dir_readonly_report'
              : 'isolated_worktree',
          verifyCommandsCount: Array.isArray(cfg?.verifyCommandsJson)
            ? cfg!.verifyCommandsJson.length
            : defaultVerifyCommandsForProject(p).length,
          lastRunStatus: latest?.status ?? null,
          lastRunAt: latest
            ? latest.createdAt instanceof Date
              ? latest.createdAt.toISOString()
              : String(latest.createdAt)
            : null,
          autoMergedCount: pRuns.filter((r) => r.status === 'auto_merged' || r.status === 'merged_manual').length,
          reviewReadyCount: pRuns.filter((r) => r.status === 'review_ready').length,
        };
      })
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        const aIsCc = /cc-agent/i.test(a.projectName) || /cc-agent/i.test(a.repoPath) ? 1 : 0;
        const bIsCc = /cc-agent/i.test(b.projectName) || /cc-agent/i.test(b.repoPath) ? 1 : 0;
        if (aIsCc !== bIsCc) return bIsCc - aIsCc;
        if (a.hostOnline !== b.hostOnline) return a.hostOnline ? -1 : 1;
        return a.projectName.localeCompare(b.projectName);
      });
  }

  /**
   * Module A2-1: Cold-start Git Hotspot & Declarative Invariant Bench Synthesizer.
   * Uses Host WSS `git.worktree.verify` (`git log`) + `git.worktree.read_file` (`package.json`, `go.mod`, `AGENTS.md`)
   * with zero Cloud-side `fs` access (`FR-SEC-06`).
   */
  async synthesizeProjectBench(
    projectId: string,
    actor = 'system:project-optimizer',
  ): Promise<ProjectOptimizationConfigView> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }

    const currentCfg = await this.ensureConfig(project.id, { provisionResident: false });
    const hostOnline = this.hub.isHostOnline(project.hostId);
    const dirStats = new Map<string, { fix: number; total: number }>();
    const fileStats = new Map<string, { fix: number; total: number }>();
    const coPairCounts = new Map<string, number>();
    const fileAppearances = new Map<string, number>();
    let commitsAnalyzed = 0;

    if (hostOnline && this.hub.hasHostCapability(project.hostId, 'git.worktree.verify')) {
      const logRes = await this.hub
        .requestHost<{ ok?: boolean; exitCode?: number; output?: string }>(
          project.hostId,
          createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
            worktreePath: project.repoPath,
            command: 'git log -n 60 --name-only --pretty=format:COMMIT:%H|%s',
            safeCommands: ['git log'],
            timeoutSeconds: 25,
          }),
          30_000,
        )
        .catch(() => null);

      if (logRes?.ok && typeof logRes.output === 'string' && logRes.output.trim()) {
        let currentIsFix = false;
        let currentFiles: string[] = [];

        const flushCommit = () => {
          if (currentFiles.length === 0) return;
          commitsAnalyzed++;
          const uniq = Array.from(new Set(currentFiles)).slice(0, 25);
          for (const f of uniq) {
            fileAppearances.set(f, (fileAppearances.get(f) ?? 0) + 1);
            const fs = fileStats.get(f) ?? { fix: 0, total: 0 };
            fs.total += 1;
            if (currentIsFix) fs.fix += 1;
            fileStats.set(f, fs);

            const parts = f.split('/');
            const dir = parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0] || '.';
            const ds = dirStats.get(dir) ?? { fix: 0, total: 0 };
            ds.total += 1;
            if (currentIsFix) ds.fix += 1;
            dirStats.set(dir, ds);
          }
          if (uniq.length >= 2 && uniq.length <= 8) {
            for (let i = 0; i < uniq.length; i++) {
              for (let j = i + 1; j < uniq.length; j++) {
                const pairKey = [uniq[i]!, uniq[j]!].sort().join('||');
                coPairCounts.set(pairKey, (coPairCounts.get(pairKey) ?? 0) + 1);
              }
            }
          }
          currentFiles = [];
        };

        for (const rawLine of logRes.output.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line.startsWith('COMMIT:')) {
            flushCommit();
            const subject = line.slice('COMMIT:'.length).split('|').slice(1).join('|');
            currentIsFix = /\b(?:fix|bug|revert|hotfix|regression|patch)\b|修复|报错|回归|边界|兜底/i.test(
              subject,
            );
          } else if (!line.startsWith('commit ') && line.includes('/')) {
            currentFiles.push(line);
          } else if (!line.startsWith('commit ') && /\.[a-z0-9]{1,6}$/i.test(line)) {
            currentFiles.push(line);
          }
        }
        flushCommit();
      }
    }

    // Auto-infer verifyCommands from package.json / go.mod when none configured
    let verifyCommands = [...currentCfg.verifyCommands];
    if (verifyCommands.length === 0 && hostOnline) {
      const [pkgRes, goRes] = await Promise.all([
        this.hub
          .requestHost<{ content?: string }>(
            project.hostId,
            createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
              worktreePath: project.repoPath,
              relPath: 'package.json',
            }),
            8_000,
          )
          .catch(() => null),
        this.hub
          .requestHost<{ content?: string }>(
            project.hostId,
            createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
              worktreePath: project.repoPath,
              relPath: 'go.mod',
            }),
            8_000,
          )
          .catch(() => null),
      ]);
      if (pkgRes?.content) {
        try {
          const pkg = JSON.parse(pkgRes.content) as { scripts?: Record<string, string> };
          if (pkg.scripts?.typecheck) verifyCommands.push('pnpm typecheck');
          if (pkg.scripts?.test) verifyCommands.push('pnpm test');
        } catch {
          // ignore malformed package.json
        }
      }
      if (goRes?.content) {
        verifyCommands.push('go test ./...');
      }
      verifyCommands = Array.from(new Set(verifyCommands)).slice(0, 4);
    }

    const toEntries = (m: Map<string, { fix: number; total: number }>): ProjectHotspotEntry[] =>
      Array.from(m.entries())
        .map(([p, s]) => ({
          path: p,
          fixCommits: s.fix,
          totalCommits: s.total,
          riskScore: s.fix * 3 + s.total,
        }))
        .sort((a, b) => b.riskScore - a.riskScore)
        .slice(0, 8);

    const hotspotSummary: ProjectHotspotSummary = {
      commitsAnalyzed,
      topDirectories: toEntries(dirStats),
      topFiles: toEntries(fileStats),
      synthesizedAt: new Date().toISOString(),
    };

    // Merge empirically discovered high-confidence co-change pairs (>=4 co-commits & >=0.85 ratio)
    const invariants = parseInvariants(currentCfg.invariants);
    const existingTriggers = new Set(invariants.coChangePairs.map((c) => c.trigger));
    for (const [pairKey, count] of coPairCounts.entries()) {
      if (count < 4) continue;
      const [a, b] = pairKey.split('||');
      if (!a || !b) continue;
      const aTotal = fileAppearances.get(a) ?? count;
      if (count / aTotal >= 0.85 && !existingTriggers.has(a)) {
        invariants.coChangePairs.push({
          trigger: a,
          requiredAny: [b],
          reason: `Git 历史强耦合 (${count}/${aTotal} 次同步提交)：修改 ${a} 时通常需核查 ${b}`,
        });
        existingTriggers.add(a);
        if (invariants.coChangePairs.length >= 8) break;
      }
    }

    const now = new Date();
    await this.db
      .update(projectOptimizationConfigs)
      .set({
        verifyCommandsJson: verifyCommands,
        invariantsJson: sanitizePgValue(invariants) as unknown as Record<string, unknown>,
        hotspotSummaryJson: sanitizePgValue(hotspotSummary) as unknown as Record<string, unknown>,
        lastSynthesizedAt: now,
        updatedAt: now,
      })
      .where(eq(projectOptimizationConfigs.projectId, project.id));

    await recordAudit(this.db, {
      actor,
      action: 'project_optimizer.bench_synthesized',
      targetType: 'project',
      targetId: project.id,
      detail: {
        commitsAnalyzed,
        hotspots: hotspotSummary.topDirectories.slice(0, 4).map((d) => d.path),
        verifyCommands,
        invariantsCount: invariants.coChangePairs.length + invariants.forbiddenPatterns.length,
      },
    });

    const [saved] = await this.db
      .select()
      .from(projectOptimizationConfigs)
      .where(eq(projectOptimizationConfigs.projectId, project.id))
      .limit(1);
    return this.serializeConfig(saved!, project);
  }

  /**
   * Module A2-2: Starts an isolated `git worktree` autonomous optimization run for ANY project.
   * Never touches the user's `main_dir` dirty working tree!
   */
  async startIsolatedOptimizationRun(opts: {
    projectId: string;
    auditDimensionSlug?: string | null;
    customFocus?: string | null;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<ProjectOptimizationRunView> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }

    const repoKey = canonicalProjectRepoKey(project);
    const allProjects = await this.db.select().from(projects).orderBy(asc(projects.createdAt));
    const siblingByHostId = new Map<string, ProjectRow>();
    for (const cand of allProjects) {
      if (cand.id.startsWith('proj_chat_') || /[\\/]\.cc-worktrees(?:[\\/]|$)/i.test(cand.repoPath)) {
        continue;
      }
      if (canonicalProjectRepoKey(cand) !== repoKey) continue;
      if (!this.hub.isHostOnline(cand.hostId)) continue;
      if (!siblingByHostId.has(cand.hostId) || cand.id === project.id) {
        siblingByHostId.set(cand.hostId, cand);
      }
    }

    await this.reconcileStaleRuns(project.id).catch(() => {});

    // Single-flight guard per project
    if (this.activeProjectLocks.has(project.id)) {
      const [active] = await this.db
        .select()
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, project.id),
            inArray(projectOptimizationRuns.status, ['running', 'verifying']),
          ),
        )
        .orderBy(desc(projectOptimizationRuns.createdAt))
        .limit(1);
      if (active) return serializeProjectOptimizationRun(active);
    }

    const [existingActive] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, project.id),
          inArray(projectOptimizationRuns.status, ['running', 'verifying']),
        ),
      )
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(1);
    if (existingActive) {
      return serializeProjectOptimizationRun(existingActive);
    }

    this.activeProjectLocks.add(project.id);
    let createdCandidateTask: TaskRow | null = null;
    let createdRunRow = false;
    try {
      const cfg = await this.ensureConfig(project.id, { provisionResident: false });
      const explicitCrossHostIds = new Set<string>();
      const primaryHostId =
        !cfg.primaryExecutor?.channelId && cfg.primaryExecutor?.hostId?.trim()
          ? cfg.primaryExecutor.hostId.trim()
          : null;
      if (primaryHostId && primaryHostId !== project.hostId && siblingByHostId.has(primaryHostId)) {
        explicitCrossHostIds.add(primaryHostId);
      }
      for (const fb of cfg.fallbackExecutors) {
        if (!fb.channelId && fb.hostId?.trim()) {
          const fbHostId = fb.hostId.trim();
          if (fbHostId !== project.hostId && siblingByHostId.has(fbHostId)) {
            explicitCrossHostIds.add(fbHostId);
          }
        }
      }
      if (!this.hub.isHostOnline(project.hostId) && explicitCrossHostIds.size === 0) {
        throw new Error('Target host is currently offline; cannot launch isolated optimization worktree');
      }

      const dims = this.bridge.getAuditDimensions();
      const chosenDim =
        (opts.auditDimensionSlug
          ? dims.find((d) => d.slug === opts.auditDimensionSlug)
          : undefined) ?? dims[cfg.rotationCursor % dims.length]!;

      const primarySpec = cfg.primaryExecutor
        ? {
            hostId:
              !cfg.primaryExecutor.channelId && cfg.primaryExecutor.hostId?.trim()
                ? cfg.primaryExecutor.hostId.trim()
                : project.hostId,
            harness: ((HARNESS_KINDS as readonly string[]).includes(cfg.primaryExecutor.harness)
              ? cfg.primaryExecutor.harness
              : 'codex') as HarnessKind,
            channelId: cfg.primaryExecutor.channelId ?? null,
            model: cfg.primaryExecutor.model || 'gpt-5.4',
            effort: cfg.primaryExecutor.effort || 'high',
          }
        : {
            hostId: project.hostId,
            harness: 'codex' as HarnessKind,
            channelId: null,
            model: 'gpt-5.4',
            effort: 'high',
          };

      // Strictly pin execution to the selected project's host unless the user explicitly
      // configured a cross-host slot in `primaryExecutor` or `fallbackExecutors`.
      const resolvedExec = await this.bridge.resolveExecutorForProject({
        hostId: project.hostId,
        primary: primarySpec,
        fallbackChain: cfg.fallbackExecutors,
        autoPoolFallbackEnabled: cfg.autoPoolFallbackEnabled,
        allowedCrossHostIds: explicitCrossHostIds,
      });

      const resolvedHostId = resolvedExec.hostId?.trim() || project.hostId;
      const execProject =
        resolvedHostId !== project.hostId && explicitCrossHostIds.has(resolvedHostId)
          ? (siblingByHostId.get(resolvedHostId) ?? project)
          : project;
      if (!this.hub.isHostOnline(execProject.hostId)) {
        throw new Error('Target host is currently offline; cannot launch isolated optimization worktree');
      }

      const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const candidateTaskId = `t-opt-${shortId}`;
      const baseBranch = execProject.defaultBranch || 'main';
      let worktreePath = execProject.repoPath;
      let branchName: string | null = `evo/${execProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 18)}-${shortId}`;
      let worktreeMode: 'worktree' | 'main_dir' = 'worktree';

      if (cfg.executionMode === 'isolated_worktree') {
        const wtRes = await this.hub.requestHost<{
          worktreePath: string;
          branchName: string;
          baseBranch: string;
          mode: string;
        }>(
          execProject.hostId,
          createWSFrame<WorktreeCreateCommand>('git.worktree.create', {
            taskId: candidateTaskId,
            repoPath: execProject.repoPath,
            baseBranch,
            mode: 'worktree',
            skipSetupScript: true,
          }),
          90_000,
        );
        worktreePath = wtRes.worktreePath || execProject.repoPath;
        branchName = wtRes.branchName?.trim() || branchName;
        if (wtRes.mode === 'main_dir') worktreeMode = 'main_dir';
      } else {
        worktreeMode = 'main_dir';
        branchName = baseBranch;
      }

      const now = new Date();
      const hiddenArchiveTs = new Date(0);
      await this.db.insert(tasks).values({
        id: candidateTaskId,
        projectId: execProject.id,
        hostId: execProject.hostId,
        title: `自优化沙箱 · ${execProject.name} (${chosenDim.slug})`,
        description: `Isolated self-optimization sandbox for ${execProject.name} [${chosenDim.title}]`,
        status: 'running',
        mode: worktreeMode,
        branchName,
        worktreePath,
        baseBranch,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        effort: resolvedExec.effort,
        permissionLevel:
          cfg.executionMode === 'main_dir_readonly_report' ? 'read_only' : 'auto_in_worktree',
        queueOrder: 0,
        queuedOffline: false,
        source: PROJECT_OPTIMIZER_SOURCE,
        sourceRefJson: {
          projectOptimizerRun: true,
          auditDimension: chosenDim.slug,
          disposalPolicy: cfg.disposalPolicy,
        },
        role: PROJECT_OPTIMIZER_ROLE,
        lifecycleState: 'settled',
        originKind: 'managed',
        archivedAt: hiddenArchiveTs,
        createdAt: now,
        updatedAt: now,
      });

      const [candidateTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, candidateTaskId))
        .limit(1);
      createdCandidateTask = candidateTask ?? null;

      const [foundationBrief, digestMd] = await Promise.all([
        this.bridge.buildFoundationBriefMarkdown().catch(() => ''),
        this.bridge
          .buildSelfEvolutionDigestMarkdown({
            projectId: project.id,
            auditCycleIndex: chosenDim.index,
            includeFoundationBrief: false,
          })
          .catch(() => ''),
      ]);

      const hotspotLines = cfg.hotspotSummary.topDirectories
        .slice(0, 5)
        .map((h) => `  - \`${h.path}\`（修复提交 ${h.fixCommits} / 总提交 ${h.totalCommits}）`);
      const verifyLines = cfg.verifyCommands.map((c) => `  - \`${c}\``);
      const blacklistRows = (
        await this.db
          .select({ failureBlacklistJson: projectOptimizationConfigs.failureBlacklistJson })
          .from(projectOptimizationConfigs)
          .where(eq(projectOptimizationConfigs.projectId, project.id))
          .limit(1)
      )[0]?.failureBlacklistJson;
      const blacklistEntries = Array.isArray(blacklistRows) ? blacklistRows.slice(-5) : [];

      const safeProjectName = neutralizeEmbeddedSlashCommands(project.name);
      const safeDimTitle = neutralizeEmbeddedSlashCommands(chosenDim.title);
      const prompt = [
        `【通用项目自优化隔离沙箱 · ${safeProjectName} · 维度 ${chosenDim.index + 1}/5：${safeDimTitle}】`,
        `当前处于物理隔离的 Git Worktree（分支 \`${branchName}\`），不会干扰主目录开发。`,
        `目标处置策略：${cfg.disposalPolicy === 'auto_merge_low_risk' ? '全绿自动合入主分支（四重组合门禁全绿即自动合入）' : '四重门禁验证通过后生成待确认合入卡片'}。`,
        '',
        ...(foundationBrief ? [foundationBrief, ''] : []),
        ...(digestMd ? [digestMd, ''] : []),
        ...(hotspotLines.length > 0 ? ['### 历史高危返工热点模块（优先核查）', ...hotspotLines, ''] : []),
        ...(verifyLines.length > 0
          ? [
              '### 必过可执行验证器（合入门禁，Gate 4 会按改动模块在当前宿主机自动加跑对应 vitest / `go -C host test ./...` 回归测试）',
              ...verifyLines,
              '',
            ]
          : []),
        ...(blacklistEntries.length > 0
          ? [
              '### 历史失败修改黑名单（严禁重复相同错误）',
              ...blacklistEntries.map((b) => `  - ${neutralizeEmbeddedSlashCommands(JSON.stringify(b)).slice(0, 180)}`),
              '',
            ]
          : []),
        ...(opts.customFocus?.trim()
          ? [`### 本次定向焦点：${neutralizeEmbeddedSlashCommands(opts.customFocus.trim())}`, '']
          : []),
        '### 严格执行守则（SkillSmith 代码护栏优先于文档说教）',
        '1. 本轮聚焦 1–2 个高确定性的真实边界缺陷或缺失回归测试，改动文件总数严控在 <= 12 个、净增 <= 800 行。',
        '2. 优先优先级：① 补齐覆盖失败/异常/边界路径的自动化单测与最小根因代码修复 > ② 声明式不变量 > ③ 精修项目规范/Skill（绝不制造重复碎片规则）。',
        '3. 修改后在当前 worktree 内自测确认通过（新 worktree 跑 vitest 前可先执行一次 `pnpm --filter @cc-agent/protocol run build`，且保持 Windows / POSIX 跨平台路径与进程语义兼容）；若未发现确切缺陷则不做无意义改动，直接汇报排查结论即可。',
        '4. 严禁写入密钥字面量、严禁触发 `／handoff` 或其他内嵌斜杠技能。',
      ].join('\n');

      const started = await this.sessionService.startSessionForTask(candidateTask!, execProject, {
        role: PROJECT_OPTIMIZER_ROLE,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        effort: resolvedExec.effort,
        permissionLevel:
          cfg.executionMode === 'main_dir_readonly_report' ? 'read_only' : 'auto_in_worktree',
        initialPrompt: prompt,
        userVisiblePrompt: null,
        skipInitialUserEvent: true,
        preserveTaskStatus: true,
      });

      const runId = `por_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await this.db.insert(projectOptimizationRuns).values({
        id: runId,
        projectId: project.id,
        hostId: execProject.hostId,
        candidateTaskId,
        sessionId: started.id,
        auditDimension: chosenDim.slug,
        branchName,
        worktreePath,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        usedFallback: resolvedExec.usedFallback,
        status: 'running',
        disposalPolicy: cfg.disposalPolicy,
        touchedFilesCount: 0,
        additions: 0,
        deletions: 0,
        gateReportJson: {},
        summary: `隔离沙箱已启动（${resolvedExec.hostName && execProject.hostId !== project.hostId ? `[${resolvedExec.hostName}] ` : ''}${resolvedExec.harness}/${resolvedExec.model}${resolvedExec.usedFallback ? ' · 轮转备选' : ''}）`,
        createdAt: now,
      });
      createdRunRow = true;

      const shouldAdvanceCursor =
        !opts.auditDimensionSlug || chosenDim.index === cfg.rotationCursor % dims.length;
      if (shouldAdvanceCursor) {
        await this.db
          .update(projectOptimizationConfigs)
          .set({
            rotationCursor: (cfg.rotationCursor + 1) % dims.length,
            updatedAt: now,
          })
          .where(eq(projectOptimizationConfigs.projectId, project.id));
      }

      await recordAudit(this.db, {
        actor: opts.actor,
        action: 'project_optimizer.run_started',
        targetType: 'project_optimization_run',
        targetId: runId,
        detail: {
          projectId: project.id,
          candidateTaskId,
          sessionId: started.id,
          auditDimension: chosenDim.slug,
          disposalPolicy: cfg.disposalPolicy,
          executor: resolvedExec,
        },
        ip: opts.ip,
        userAgent: opts.userAgent,
      });

      const [created] = await this.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, runId))
        .limit(1);
      return serializeProjectOptimizationRun(created!);
    } catch (launchErr) {
      // Never leak an orphaned physical worktree or zombie `running` task when session launch fails.
      if (!createdRunRow && createdCandidateTask) {
        await this.releaseCandidateSessions(createdCandidateTask, 'optimizer_launch_failed');
        if (this.taskService && createdCandidateTask.mode === 'worktree') {
          await this.taskService
            .finishTask(createdCandidateTask, 'discard', undefined, 'system:project-optimizer')
            .catch(() => {});
        }
        await this.db
          .update(tasks)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(tasks.id, createdCandidateTask.id))
          .catch(() => {});
      }
      throw launchErr;
    } finally {
      this.activeProjectLocks.delete(project.id);
    }
  }

  /**
   * Module A2-4: Automatic 4-Gate Combined Metrics Verifier + `auto_merge_low_risk` Auto-Merge
   * executed automatically when an isolated `project_optimizer` candidate turn settles.
   */
  async handleProjectOptimizerTurnSettled(info: {
    taskId: string;
    sessionId?: string;
    status: 'idle' | 'failed';
  }): Promise<void> {
    const [run] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.candidateTaskId, info.taskId),
          eq(projectOptimizationRuns.status, 'running'),
        ),
      )
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(1);
    if (!run) return;
    if (this.verifyingRunIds.has(run.id)) return;
    this.verifyingRunIds.add(run.id);
    try {
      await this.runProjectOptimizerTurnSettledInner(run, info);
    } finally {
      this.verifyingRunIds.delete(run.id);
    }
  }

  private async runProjectOptimizerTurnSettledInner(
    run: ProjectOptimizationRunRow,
    info: {
      taskId: string;
      sessionId?: string;
      status: 'idle' | 'failed';
    },
  ): Promise<void> {
    const [candidateTask] = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, info.taskId))
      .limit(1);
    if (!candidateTask) return;

    const now = new Date();
    // Always terminate the candidate's live CLI session BEFORE Gate 4 and worktree disposal.
    // All events are already persisted in `host_events`, and on Windows NTFS releasing the
    // subprocess's `cwd` handle prevents `git worktree remove --force` lock failures.
    await this.releaseCandidateSessions(candidateTask, 'optimizer_turn_settled');

    const cleanupDiscard = async () => {
      await this.releaseCandidateSessions(candidateTask, 'optimizer_discard');
      if (this.taskService && candidateTask.mode === 'worktree') {
        await this.taskService
          .finishTask(candidateTask, 'discard', undefined, 'system:project-optimizer')
          .catch(() => {});
      }
    };

    if (info.status === 'failed') {
      await cleanupDiscard();
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          summary: '沙箱执行会话异常失败，已自动回收隔离 Worktree',
          gateReportJson: { sessionFailed: true },
          completedAt: now,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    await this.db
      .update(projectOptimizationRuns)
      .set({ status: 'verifying' })
      .where(eq(projectOptimizationRuns.id, run.id));

    const cfg = await this.ensureConfig(run.projectId, { provisionResident: false });
    let diff: { files: unknown[]; totalAdditions: number; totalDeletions: number };
    let diffError: string | null = null;
    if (!this.taskService) {
      diff = { files: [], totalAdditions: 0, totalDeletions: 0 };
      diffError = 'task_service_unavailable';
    } else {
      try {
        diff = await this.taskService.getDiff(candidateTask);
      } catch (err) {
        diff = { files: [], totalAdditions: 0, totalDeletions: 0 };
        diffError =
          (err instanceof Error ? err.message : String(err)).slice(0, 300) || 'get_diff_failed';
      }
    }

    if (diffError) {
      const missingWorktree =
        /no such file|does not exist|not a git repository|enoent|removed/i.test(diffError);
      const aiSummary = await this.extractSessionAssistantExcerpt(
        candidateTask.id,
        run.sessionId,
      ).catch(() => null);
      if (missingWorktree) {
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            touchedFilesCount: 0,
            additions: 0,
            deletions: 0,
            gateReportJson: sanitizePgValue({
              gate1Diff: { passed: false, error: diffError, missingWorktree: true },
              ...(aiSummary ? { aiSummary } : {}),
            }) as Record<string, unknown>,
            summary: `隔离沙箱目录不可用，无法校验变更（${diffError.slice(0, 120)}）`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }

      // Transient host disconnect / WSS timeout / RPC error during diff fetch MUST NEVER
      // call `cleanupDiscard()` or falsely mark the run as `clean_noop`. Preserve the sandbox
      // in `review_ready` with an honest receipt so valid candidate edits are never destroyed.
      const holdReason = `获取沙箱 Diff 异常（${diffError.slice(0, 120)}），未完成四重门禁校验，已保留隔离沙箱待人工审查或重试`;
      const gateReport: Record<string, unknown> = {
        gate1Diff: { passed: false, infraError: true, error: diffError },
        ...(aiSummary ? { aiSummary } : {}),
      };
      const pendingApprovalId = await this.createOptimizationReviewApproval({
        run,
        candidateTask,
        touchedPaths: [],
        totalAdditions: 0,
        totalDeletions: 0,
        gateReport,
        aiSummary,
        holdReason,
      }).catch(() => null);
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'review_ready',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReportJson: sanitizePgValue({
            ...gateReport,
            ...(pendingApprovalId ? { pendingApprovalId } : {}),
          }) as Record<string, unknown>,
          summary: holdReason,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    const diffFiles = (Array.isArray(diff.files) ? diff.files : []).map((f) => {
      const rec = f && typeof f === 'object' ? (f as Record<string, unknown>) : {};
      return {
        path: String(rec.path ?? rec.filePath ?? rec.newPath ?? '')
          .trim()
          .replace(/\\/g, '/'),
        patch: formatDiffFilePatch(rec),
        additions: Number(rec.additions ?? 0),
        deletions: Number(rec.deletions ?? 0),
      };
    });
    const touchedPaths = diffFiles.map((f) => f.path).filter(Boolean);
    const totalAdditions = Number(diff.totalAdditions ?? 0);
    const totalDeletions = Number(diff.totalDeletions ?? 0);

    // Gate 1: Diff existence & sensitive file check
    if (touchedPaths.length === 0) {
      await cleanupDiscard();
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'clean_noop',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReportJson: {
            gate1Diff: { passed: true, noop: true },
          },
          summary: '本轮隔离巡检未产生代码变更（仓库健康或无需修改），已自动清理沙箱',
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    const sensitiveTouched = touchedPaths.filter(isSensitiveFilePath);
    const gate1Passed = sensitiveTouched.length === 0;

    // Gate 2: Declarative Invariants & Secret Hygiene
    const invariantViolations: string[] = [];
    const touchedSet = new Set(touchedPaths);
    for (const pair of cfg.invariants.coChangePairs) {
      if (touchedSet.has(pair.trigger)) {
        const hasCompanion = pair.requiredAny.some((req) => touchedSet.has(req));
        if (!hasCompanion) {
          invariantViolations.push(`未满足耦合不变量：${pair.reason} (修改了 ${pair.trigger} 但未同步 ${pair.requiredAny.join('/')})`);
        }
      }
    }
    for (const df of diffFiles) {
      const addedLines = df.patch
        .split(/\r?\n/)
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .join('\n');
      if (addedLines && redactLearningSecrets(addedLines).hadSecret) {
        invariantViolations.push(`疑似密钥泄露：${df.path} 新增行命中敏感凭证模式`);
      }
      for (const fp of cfg.invariants.forbiddenPatterns) {
        if (!df.path.startsWith(fp.pathPrefix)) continue;
        try {
          if (new RegExp(fp.regex, 'i').test(addedLines)) {
            invariantViolations.push(`违反禁止模式 (${df.path})：${fp.reason}`);
          }
        } catch {
          // ignore invalid custom regex
        }
      }
    }
    const gate2Passed = invariantViolations.length === 0;

    // Gate 3: Patch complexity & budget gate (compare net additions against maxNetAdditions)
    const maxFiles = cfg.invariants.budget.maxTouchedFiles;
    const maxAdds = cfg.invariants.budget.maxNetAdditions;
    const netAdditions = Math.max(0, totalAdditions - totalDeletions);
    const gate3Passed = touchedPaths.length <= maxFiles && netAdditions <= maxAdds;

    // Gate 4: Executable Verifiers (`git.worktree.verify`), augmented with diff-targeted
    // automated test suites on the target host (`vitest` / `go -C host test ./...`).
    const [runProjectRow] = await this.db
      .select({ name: projects.name, repoPath: projects.repoPath })
      .from(projects)
      .where(eq(projects.id, candidateTask.projectId))
      .limit(1);
    const targetedTestCommands = deriveDiffTargetedTestCommands(
      runProjectRow,
      touchedPaths,
      cfg.verifyCommands,
    );
    const effectiveVerifyCommands = [...cfg.verifyCommands, ...targetedTestCommands];

    const verifyResults: Array<{ command: string; ok: boolean; exitCode: number; excerpt: string }> = [];
    let gate4Passed = false;
    let gate4Reason: string | null = null;

    if (effectiveVerifyCommands.length === 0) {
      gate4Passed = false;
      gate4Reason = 'no_verify_commands_configured';
    } else if (!this.taskService || !gate1Passed || !gate2Passed) {
      gate4Passed = false;
      gate4Reason = !gate1Passed || !gate2Passed ? 'skipped_prior_gate_failed' : 'task_service_unavailable';
    } else {
      gate4Passed = true;
      for (const cmd of effectiveVerifyCommands) {
        try {
          const res = await this.taskService.verifyWorktreeCommand(
            candidateTask,
            cmd,
            240,
            effectiveVerifyCommands,
          );
          const ok = Boolean(res.ok && res.exitCode === 0);
          verifyResults.push({
            command: cmd,
            ok,
            exitCode: res.exitCode ?? (ok ? 0 : 1),
            excerpt: String(res.output || '').slice(-400),
          });
          if (!ok) {
            gate4Passed = false;
            gate4Reason = `command_failed:${cmd}`;
            break;
          }
        } catch (err) {
          gate4Passed = false;
          gate4Reason = `command_error:${cmd}`;
          verifyResults.push({
            command: cmd,
            ok: false,
            exitCode: -1,
            excerpt: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          });
          break;
        }
      }
    }

    const gateReport: Record<string, unknown> = {
      gate1Diff: {
        passed: gate1Passed,
        touchedFiles: touchedPaths.slice(0, 20),
        sensitiveTouched,
      },
      gate2Invariants: {
        passed: gate2Passed,
        violations: invariantViolations,
      },
      gate3Budget: {
        passed: gate3Passed,
        touchedFilesCount: touchedPaths.length,
        maxTouchedFiles: maxFiles,
        additions: totalAdditions,
        deletions: totalDeletions,
        netAdditions,
        maxNetAdditions: maxAdds,
      },
      gate4Verifiers: {
        passed: gate4Passed,
        reason: gate4Reason,
        results: verifyResults,
      },
    };

    const appendBlacklist = async (reason: string) => {
      const [row] = await this.db
        .select({ failureBlacklistJson: projectOptimizationConfigs.failureBlacklistJson })
        .from(projectOptimizationConfigs)
        .where(eq(projectOptimizationConfigs.projectId, run.projectId))
        .limit(1);
      const prev = Array.isArray(row?.failureBlacklistJson) ? row!.failureBlacklistJson : [];
      const next = [
        ...prev.slice(-14),
        {
          at: new Date().toISOString(),
          dimension: run.auditDimension,
          files: touchedPaths.slice(0, 5),
          reason: reason.slice(0, 220),
        },
      ];
      await this.db
        .update(projectOptimizationConfigs)
        .set({ failureBlacklistJson: sanitizePgValue(next) as unknown[], updatedAt: new Date() })
        .where(eq(projectOptimizationConfigs.projectId, run.projectId));
    };

    // Hard failures: Gate 1 sensitive file, Gate 2 invariant/secret violation, or Gate 4 actual
    // command test failure (`command_failed:*`). Infrastructure/RPC/allowlist errors
    // (`command_error:*`) must NOT destroy the worktree or falsely blacklist healthy files —
    // hold those safely in `review_ready` for human inspection!
    const isGate4InfraError = Boolean(gate4Reason && gate4Reason.startsWith('command_error:'));
    const hardGateFailed =
      !gate1Passed ||
      !gate2Passed ||
      (!gate4Passed && gate4Reason !== 'no_verify_commands_configured' && !isGate4InfraError);
    if (hardGateFailed) {
      const failReason = !gate1Passed
        ? `触及敏感文件：${sensitiveTouched.join(', ')}`
        : !gate2Passed
          ? invariantViolations[0] || '违反项目声明式不变量'
          : `验证命令未通过 (${gate4Reason})`;
      await appendBlacklist(failReason).catch(() => {});
      await cleanupDiscard();
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          touchedFilesCount: touchedPaths.length,
          additions: totalAdditions,
          deletions: totalDeletions,
          gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
          summary: `门禁拦截并已回收沙箱：${failReason}`,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    // All verification gates passed! Extract AI repair summary before disposing or creating review card.
    const aiSummary = await this.extractSessionAssistantExcerpt(
      candidateTask.id,
      run.sessionId,
    ).catch(() => null);
    if (aiSummary) {
      gateReport.aiSummary = aiSummary;
    }

    // Decide auto-merge vs review_card
    const canAutoMerge =
      run.disposalPolicy === 'auto_merge_low_risk' &&
      gate1Passed &&
      gate2Passed &&
      gate3Passed &&
      gate4Passed &&
      candidateTask.mode === 'worktree' &&
      Boolean(this.taskService);

    if (canAutoMerge) {
      try {
        await this.releaseCandidateSessions(candidateTask, 'optimizer_auto_merge');
        const commitMsg = `chore(self-optimize): verified autonomous optimization [${run.auditDimension}]`;
        const finishRes = await this.taskService!.finishTask(
          candidateTask,
          'merge',
          commitMsg,
          'system:project-optimizer',
        );
        const pickNonEmptySha = (...vals: unknown[]): string | null => {
          for (const v of vals) {
            if (typeof v === 'string' && v.trim()) return v.trim();
          }
          return null;
        };
        const mergedSha = pickNonEmptySha(
          finishRes.result?.mergedHead,
          finishRes.result?.commitSha,
          finishRes.result?.mergeCommit,
          finishRes.result?.sha,
        );
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'auto_merged',
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
            summary: `四重组合门禁全绿，已自动合入主分支（${touchedPaths.length} 个文件，+${totalAdditions}/-${totalDeletions}）`,
            mergedCommitSha: mergedSha,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      } catch (mergeErr) {
        const errMsg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
        const fallbackReason = `四重门禁全绿，但自动合入遇阻（${errMsg.slice(0, 120)}），已保留隔离沙箱转为待人工确认卡片`;
        const pendingApprovalId = await this.createOptimizationReviewApproval({
          run,
          candidateTask,
          touchedPaths,
          totalAdditions,
          totalDeletions,
          gateReport,
          aiSummary,
          holdReason: fallbackReason,
        }).catch(() => null);
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'review_ready',
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue({
              ...gateReport,
              ...(pendingApprovalId ? { pendingApprovalId } : {}),
              autoMergeFallback: { conflictOrError: errMsg.slice(0, 300) },
            }) as Record<string, unknown>,
            summary: fallbackReason,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }
    }

    // Hold verified candidate in `review_ready` (either `review_card` policy, budget overflow,
    // no verify commands configured, or verifier execution infrastructure error)
    const holdReason = isGate4InfraError
      ? `验证器执行异常 (${gate4Reason})，已保留隔离沙箱转为人工审查确认`
      : gate4Reason === 'no_verify_commands_configured'
        ? '未配置可执行验证命令，安全转为人工确认卡片'
        : !gate3Passed
          ? `改动规模超出自动合入预算（${touchedPaths.length} 文件/+${totalAdditions} 行），安全转为人工确认卡片`
          : '已通过全部门禁校验，待人工审查 Diff 后确认合入主分支';
    const pendingApprovalId = await this.createOptimizationReviewApproval({
      run,
      candidateTask,
      touchedPaths,
      totalAdditions,
      totalDeletions,
      gateReport,
      aiSummary,
      holdReason,
    }).catch(() => null);
    await this.db
      .update(projectOptimizationRuns)
      .set({
        status: 'review_ready',
        touchedFilesCount: touchedPaths.length,
        additions: totalAdditions,
        deletions: totalDeletions,
        gateReportJson: sanitizePgValue({
          ...gateReport,
          ...(pendingApprovalId ? { pendingApprovalId } : {}),
        }) as Record<string, unknown>,
        summary: aiSummary
          ? `${isGate4InfraError ? '验证器执行异常，已保留沙箱待人工确认' : '已通过全部门禁，待人工确认'}：${aiSummary.slice(0, 140)}`
          : holdReason,
        completedAt: new Date(),
      })
      .where(eq(projectOptimizationRuns.id, run.id));
  }

  private async extractSessionAssistantExcerpt(
    taskId: string,
    sessionId?: string | null,
  ): Promise<string | null> {
    const whereClause = sessionId
      ? and(
          eq(hostEvents.taskId, taskId),
          eq(hostEvents.sessionId, sessionId),
          inArray(hostEvents.eventType, ['message', 'tool_call', 'tool_result']),
        )
      : and(
          eq(hostEvents.taskId, taskId),
          inArray(hostEvents.eventType, ['message', 'tool_call', 'tool_result']),
        );
    const rows = await this.db
      .select({
        seq: hostEvents.seq,
        eventType: hostEvents.eventType,
        payloadJson: hostEvents.payloadJson,
      })
      .from(hostEvents)
      .where(whereClause)
      .orderBy(desc(hostEvents.seq))
      .limit(360);
    if (rows.length === 0) return null;
    const ordered = [...rows].reverse();
    let lastUserIdx = -1;
    let lastToolIdx = -1;
    for (let i = 0; i < ordered.length; i++) {
      const ev = ordered[i]!;
      if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result') {
        lastToolIdx = i;
        continue;
      }
      const p =
        ev.payloadJson && typeof ev.payloadJson === 'object'
          ? (ev.payloadJson as Record<string, unknown>)
          : null;
      if (p?.role === 'user') lastUserIdx = i;
    }

    const collectFrom = (startIdx: number): string => {
      const chunks: string[] = [];
      let prevWasDelta = false;
      for (let i = startIdx + 1; i < ordered.length; i++) {
        const ev = ordered[i]!;
        if (ev.eventType !== 'message') continue;
        const p =
          ev.payloadJson && typeof ev.payloadJson === 'object'
            ? (ev.payloadJson as Record<string, unknown>)
            : null;
        if (!p || p.role !== 'assistant' || typeof p.text !== 'string' || !p.text) continue;
        const isDelta = Boolean(p.delta);
        if (chunks.length > 0 && !(isDelta && prevWasDelta)) {
          chunks.push('\n');
        }
        chunks.push(p.text);
        prevWasDelta = isDelta;
      }
      return chunks.join('').trim();
    };

    // Prefer the final summary emitted AFTER the last tool call (avoiding stale mid-turn
    // progress blurbs), falling back to the full turn only if no post-tool text exists.
    const postToolRaw = lastToolIdx >= lastUserIdx ? collectFrom(lastToolIdx) : '';
    const raw = postToolRaw || collectFrom(lastUserIdx);
    if (!raw) return null;
    const compact = raw
      .replace(/^#{1,6}\s*/gm, '')
      .replace(/\*\*/g, '')
      .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '$1')
      .replace(/\n{2,}/g, ' · ')
      .replace(/\n/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return compact.length > 360 ? `${compact.slice(0, 359)}…` : compact;
  }

  private async createOptimizationReviewApproval(opts: {
    run: ProjectOptimizationRunRow;
    candidateTask: TaskRow;
    touchedPaths: string[];
    totalAdditions: number;
    totalDeletions: number;
    gateReport: Record<string, unknown>;
    aiSummary: string | null;
    holdReason: string;
  }): Promise<string> {
    const { run, candidateTask, touchedPaths, totalAdditions, totalDeletions, gateReport, aiSummary, holdReason } = opts;
    const [project] = await this.db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, run.projectId))
      .limit(1);
    const projectName = project?.name || run.projectId;

    // Attach to visible resident task (`t-evo-*`) when present so approval is reachable from
    // both the global ApprovalSheet and the resident session without exposing hidden sandboxes.
    const [residentTask] = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.projectId, run.projectId), eq(tasks.source, 'resident_evolution')))
      .orderBy(desc(tasks.updatedAt))
      .limit(1);
    const visibleTaskId = residentTask?.id ?? candidateTask.id;

    const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const title = `自优化合入待人工确认 · ${projectName} (${run.auditDimension})`;
    const verifierObj =
      gateReport.gate4Verifiers && typeof gateReport.gate4Verifiers === 'object'
        ? (gateReport.gate4Verifiers as { passed?: boolean; results?: Array<{ command?: string; ok?: boolean }> })
        : null;
    const verifiedCmds = Array.isArray(verifierObj?.results)
      ? verifierObj!.results.map((r) => `${r.ok ? '✓' : '✗'} ${r.command || ''}`.trim()).join(' | ')
      : '';
    const commandLines = [
      `沙箱分支：${run.branchName || '(isolated worktree)'} · 改动 ${touchedPaths.length} 个文件 (+${totalAdditions}/-${totalDeletions})`,
      touchedPaths.length > 0
        ? `触及文件：${touchedPaths.slice(0, 8).join(', ')}${touchedPaths.length > 8 ? ` 等 ${touchedPaths.length} 个` : ''}`
        : '触及文件：待宿主机恢复后在 Diff 面板查看',
      verifiedCmds ? `门禁校验：${verifiedCmds}` : `门禁状态：${holdReason}`,
      ...(aiSummary ? [`修复摘要：${aiSummary}`] : []),
    ];
    const commandText = commandLines.join('\n');
    const rawInput = sanitizePgValue({
      source: 'project_optimizer.review_card',
      runId: run.id,
      projectId: run.projectId,
      candidateTaskId: candidateTask.id,
      branchName: run.branchName ?? null,
      auditDimension: run.auditDimension,
      touchedFiles: touchedPaths.slice(0, 20),
      additions: totalAdditions,
      deletions: totalDeletions,
      aiSummary,
    });

    await this.db.insert(approvals).values({
      id: approvalId,
      taskId: visibleTaskId,
      sessionId: run.sessionId || candidateTask.id,
      hostId: run.hostId || candidateTask.hostId,
      harness: run.harness || candidateTask.harness || 'codex',
      rpcRequestId: `mcp_opt_${run.id}`,
      category: 'optimization_review',
      title,
      commandText,
      filePath: touchedPaths[0] ?? null,
      rawInputJson: rawInput,
      status: 'pending',
    });

    this.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId,
        taskId: visibleTaskId,
        sessionId: run.sessionId || candidateTask.id,
        status: 'pending',
        category: 'optimization_review',
        title,
        commandText,
        filePath: touchedPaths[0] ?? null,
        rawInput,
        harness: run.harness || candidateTask.harness || 'codex',
      }),
    );

    if (this.pushService) {
      await this.pushService
        .notifyOwner({
          title: `待确认合入：${projectName} 自优化提案`,
          body: `${touchedPaths.length} 个文件 (+${totalAdditions}/-${totalDeletions}) 已通过门禁，请前往审查 Diff 并确认合入`,
          url: `/?task=${encodeURIComponent(visibleTaskId)}&approval=${encodeURIComponent(approvalId)}`,
          tag: `opt-review-${run.id}`,
          urgent: true,
        })
        .catch(() => {});
    }

    return approvalId;
  }

  private async handleOptimizationReviewApproval(info: {
    approval: ApprovalRow;
    decision: 'allow_once' | 'deny' | 'deny_with_note';
    note?: string;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<boolean> {
    if (info.approval.category !== 'optimization_review') return false;
    const raw =
      info.approval.rawInputJson && typeof info.approval.rawInputJson === 'object'
        ? (info.approval.rawInputJson as Record<string, unknown>)
        : {};
    const runId = typeof raw.runId === 'string' ? raw.runId.trim() : '';
    if (!runId) return true;

    const action: 'merge' | 'discard' = info.decision === 'allow_once' ? 'merge' : 'discard';
    try {
      await this.disposeOptimizationRun(runId, action, info.actor, info.ip, info.userAgent, {
        fromApprovalId: info.approval.id,
        note: info.note,
      });
    } catch (err) {
      // Merge conflict / dirty main_dir must NOT consume the pending approval!
      await this.db
        .update(approvals)
        .set({
          status: 'pending',
          decisionNote: null,
          resolvedAt: null,
        })
        .where(eq(approvals.id, info.approval.id))
        .catch(() => {});
      this.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId: info.approval.id,
          taskId: info.approval.taskId,
          status: 'pending',
          category: info.approval.category,
        }),
      );
      throw err;
    }
    return true;
  }

  async getOptimizationRunDiff(runId: string): Promise<ProjectOptimizationRunDiffView> {
    const [run] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(eq(projectOptimizationRuns.id, runId))
      .limit(1);
    if (!run) throw new Error('Optimization run not found');

    const cleanedStatuses = new Set([
      'discarded',
      'auto_merged',
      'merged_manual',
      'clean_noop',
      'gate_failed',
    ]);
    if (cleanedStatuses.has(run.status) || !run.candidateTaskId || !this.taskService) {
      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions: run.additions ?? 0,
        totalDeletions: run.deletions ?? 0,
        cleaned: true,
        files: [],
      };
    }

    const [candidateTask] = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, run.candidateTaskId))
      .limit(1);
    if (!candidateTask) {
      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions: run.additions ?? 0,
        totalDeletions: run.deletions ?? 0,
        cleaned: true,
        files: [],
      };
    }

    try {
      const diff = await this.taskService.getDiff(candidateTask);
      const files = (Array.isArray(diff.files) ? diff.files : [])
        .map((f) => {
          const rec = f && typeof f === 'object' ? (f as Record<string, unknown>) : {};
          return {
            path: String(rec.path ?? rec.filePath ?? rec.newPath ?? '').trim(),
            status: typeof rec.status === 'string' ? rec.status : undefined,
            additions: Number(rec.additions ?? 0),
            deletions: Number(rec.deletions ?? 0),
            patch: formatDiffFilePatch(rec),
          };
        })
        .filter((f) => Boolean(f.path));
      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions: Number(diff.totalAdditions ?? run.additions ?? 0),
        totalDeletions: Number(diff.totalDeletions ?? run.deletions ?? 0),
        cleaned: false,
        files,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no such file|does not exist|not a git repository|enoent|removed/i.test(msg)) {
        return {
          runId: run.id,
          projectId: run.projectId,
          branchName: run.branchName ?? null,
          status: run.status,
          totalAdditions: run.additions ?? 0,
          totalDeletions: run.deletions ?? 0,
          cleaned: true,
          files: [],
        };
      }
      throw err;
    }
  }

  private async syncLinkedReviewApprovals(
    run: ProjectOptimizationRunRow,
    action: 'merge' | 'discard',
    note?: string,
  ): Promise<void> {
    const reportObj =
      run.gateReportJson && typeof run.gateReportJson === 'object'
        ? (run.gateReportJson as Record<string, unknown>)
        : {};
    const pendingId = typeof reportObj.pendingApprovalId === 'string' ? reportObj.pendingApprovalId : null;
    const rpcKey = `mcp_opt_${run.id}`;

    const linkedRows = await this.db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.status, 'pending'),
          pendingId ? inArray(approvals.id, [pendingId]) : eq(approvals.rpcRequestId, rpcKey),
        ),
      );
    const byRpcRows = pendingId
      ? await this.db
          .select()
          .from(approvals)
          .where(and(eq(approvals.status, 'pending'), eq(approvals.rpcRequestId, rpcKey)))
      : [];

    const allPending = new Map<string, ApprovalRow>();
    for (const r of [...linkedRows, ...byRpcRows]) allPending.set(r.id, r);
    if (allPending.size === 0) return;

    const nextStatus = action === 'merge' ? 'allowed' : 'denied';
    const decision = action === 'merge' ? 'allow_once' : note?.trim() ? 'deny_with_note' : 'deny';
    const resolvedNote =
      note?.trim() || (action === 'merge' ? '已在自优化面板批准并合入主分支' : '已在自优化面板驳回并丢弃沙箱');
    const now = new Date();

    for (const row of allPending.values()) {
      await this.db
        .update(approvals)
        .set({
          status: nextStatus,
          decisionNote: resolvedNote,
          resolvedAt: now,
        })
        .where(eq(approvals.id, row.id));
      this.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId: row.id,
          taskId: row.taskId,
          status: nextStatus,
          decision,
          note: resolvedNote,
        }),
      );
    }
  }

  async disposeOptimizationRun(
    runId: string,
    action: 'merge' | 'discard',
    actor: string,
    ip?: string,
    userAgent?: string,
    opts?: { note?: string; fromApprovalId?: string },
  ): Promise<ProjectOptimizationRunView> {
    if (this.disposingRunIds.has(runId)) {
      throw new Error('该优化提案正在处理中，请勿重复提交');
    }
    this.disposingRunIds.add(runId);
    try {
      return await this.disposeOptimizationRunInner(runId, action, actor, ip, userAgent, opts);
    } finally {
      this.disposingRunIds.delete(runId);
    }
  }

  private async disposeOptimizationRunInner(
    runId: string,
    action: 'merge' | 'discard',
    actor: string,
    ip?: string,
    userAgent?: string,
    opts?: { note?: string; fromApprovalId?: string },
  ): Promise<ProjectOptimizationRunView> {
    const [run] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(eq(projectOptimizationRuns.id, runId))
      .limit(1);
    if (!run) throw new Error('Optimization run not found');

    // Terminal & in-flight state guards (single-flight + 4-Gate integrity)
    if (run.status === 'merged_manual' || run.status === 'auto_merged') {
      if (action === 'discard') {
        throw new Error('该优化提案已合入主分支，无法再丢弃');
      }
      if (!opts?.fromApprovalId) {
        await this.syncLinkedReviewApprovals(run, 'merge', opts?.note).catch(() => {});
      }
      return serializeProjectOptimizationRun(run);
    }
    if (run.status === 'discarded') {
      if (action === 'merge') {
        throw new Error('该优化沙箱已被丢弃回收，无法合入');
      }
      if (!opts?.fromApprovalId) {
        await this.syncLinkedReviewApprovals(run, 'discard', opts?.note).catch(() => {});
      }
      return serializeProjectOptimizationRun(run);
    }
    if (run.status === 'gate_failed' || run.status === 'clean_noop') {
      if (action === 'merge') {
        throw new Error('该巡检沙箱未通过门禁或无代码变更，已自动回收，无法合入');
      }
      if (!opts?.fromApprovalId) {
        await this.syncLinkedReviewApprovals(run, 'discard', opts?.note).catch(() => {});
      }
      return serializeProjectOptimizationRun(run);
    }
    if (run.status === 'running' || run.status === 'verifying') {
      if (action === 'merge') {
        throw new Error('隔离沙箱尚在执行或四重门禁验证中，禁止跳过门禁直接合入');
      }
      if (run.status === 'verifying' || this.verifyingRunIds.has(run.id)) {
        throw new Error('该沙箱正在执行四重门禁验证，请稍候再操作');
      }
    }

    if (!run.candidateTaskId || !this.taskService) {
      throw new Error('Optimization run has no active worktree task to dispose');
    }
    const [candidateTask] = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, run.candidateTaskId))
      .limit(1);
    if (!candidateTask) {
      throw new Error('Optimization run candidate task no longer exists');
    }

    const trimmedNote = opts?.note?.trim() || '';

    if (action === 'merge') {
      try {
        await this.releaseCandidateSessions(candidateTask, 'optimizer_manual_merge');
        const res = await this.taskService.finishTask(
          candidateTask,
          'merge',
          `chore(self-optimize): apply verified optimization [${run.auditDimension}]`,
          actor,
          ip,
          userAgent,
        );
        const pickNonEmptySha = (...vals: unknown[]): string | null => {
          for (const v of vals) {
            if (typeof v === 'string' && v.trim()) return v.trim();
          }
          return null;
        };
        const mergedSha = pickNonEmptySha(
          res.result?.mergedHead,
          res.result?.commitSha,
          res.result?.mergeCommit,
          res.result?.sha,
        );
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'merged_manual',
            mergedCommitSha: mergedSha,
            summary: `已由 ${actor} 人工确认并合入主分支`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
      } catch (mergeErr) {
        const rawErr = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
        const isDirtyOrConflict =
          /uncommitted|dirty|local changes|would be overwritten|conflict|merge/i.test(rawErr);
        const friendly = isDirtyOrConflict
          ? `合入主分支受阻（主目录可能存在未提交改动或分支冲突），隔离沙箱与待确认状态已保留，请先处理主目录改动后重试：${rawErr.slice(0, 180)}`
          : `合入主分支失败，隔离沙箱已保留以便重试：${rawErr.slice(0, 180)}`;
        const prevReport =
          run.gateReportJson && typeof run.gateReportJson === 'object'
            ? (run.gateReportJson as Record<string, unknown>)
            : {};
        await this.db
          .update(projectOptimizationRuns)
          .set({
            gateReportJson: sanitizePgValue({
              ...prevReport,
              lastMergeError: { at: new Date().toISOString(), message: rawErr.slice(0, 300) },
            }) as Record<string, unknown>,
          })
          .where(eq(projectOptimizationRuns.id, run.id))
          .catch(() => {});
        throw new Error(friendly);
      }
    } else {
      await this.releaseCandidateSessions(candidateTask, 'optimizer_manual_discard');
      await this.taskService
        .finishTask(candidateTask, 'discard', undefined, actor, ip, userAgent)
        .catch(() => {});

      if (trimmedNote) {
        const reportObj =
          run.gateReportJson && typeof run.gateReportJson === 'object'
            ? (run.gateReportJson as Record<string, unknown>)
            : {};
        const gate1 =
          reportObj.gate1Diff && typeof reportObj.gate1Diff === 'object'
            ? (reportObj.gate1Diff as { touchedFiles?: unknown })
            : null;
        const touchedFiles = Array.isArray(gate1?.touchedFiles)
          ? (gate1!.touchedFiles as unknown[]).map((f) => String(f)).slice(0, 5)
          : [];
        const [cfgRow] = await this.db
          .select({ failureBlacklistJson: projectOptimizationConfigs.failureBlacklistJson })
          .from(projectOptimizationConfigs)
          .where(eq(projectOptimizationConfigs.projectId, run.projectId))
          .limit(1);
        const prevBlacklist = Array.isArray(cfgRow?.failureBlacklistJson)
          ? cfgRow!.failureBlacklistJson
          : [];
        const nextBlacklist = [
          ...prevBlacklist.slice(-14),
          {
            at: new Date().toISOString(),
            dimension: run.auditDimension,
            files: touchedFiles,
            reason: `人工驳回：${trimmedNote.slice(0, 200)}`,
          },
        ];
        await this.db
          .update(projectOptimizationConfigs)
          .set({
            failureBlacklistJson: sanitizePgValue(nextBlacklist) as unknown[],
            updatedAt: new Date(),
          })
          .where(eq(projectOptimizationConfigs.projectId, run.projectId))
          .catch(() => {});

        // When invoked directly from the self-optimization panel (not via ApprovalService.decide,
        // which already ingests review_rejection signals), record a review_rejection signal too.
        if (!opts?.fromApprovalId) {
          void this.bridge
            .ingestRejectionSignal?.({
              hostId: run.hostId || candidateTask.hostId,
              taskId: candidateTask.id,
              sessionId: run.sessionId ?? null,
              harness: run.harness || candidateTask.harness || 'codex',
              text: `人工驳回自优化合入提案（${run.auditDimension}）：${trimmedNote}`,
            })
            .catch(() => {});
        }
      }

      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'discarded',
          summary: trimmedNote
            ? `已由 ${actor} 驳回并清理隔离沙箱：${trimmedNote.slice(0, 140)}`
            : `已由 ${actor} 丢弃并清理隔离沙箱`,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    }

    if (!opts?.fromApprovalId) {
      await this.syncLinkedReviewApprovals(run, action, trimmedNote || undefined).catch(() => {});
    }

    const [updated] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(eq(projectOptimizationRuns.id, run.id))
      .limit(1);
    return serializeProjectOptimizationRun(updated!);
  }

  /**
   * Milestone 4: Cross-Project Promotion Protocol (`Specialized -> General`).
   * Scans `applied` project-scoped learnings across all distinct canonical repositories (`>= 2`
   * distinct repos, utilityScore >= 0.55) that share normalized slug stems or semantic similarity
   * >= 0.48, strips project-specific paths, and promotes them into System 1 global memory.
   * Multi-host registrations of the same repo (e.g. `CC-AGENT` on Mac + `cc-agent` on Windows)
   * collapse to one canonical repository key and never self-promote.
   */
  async promoteCrossProjectLearnings(
    actor = 'system:cross-project-promotion',
  ): Promise<{
    promotedCount: number;
    promotedItems: Array<{ id: string; slug: string; title: string; sourceProjects: string[] }>;
  }> {
    const [allProjectLearnings, allProjects, existingGlobal] = await Promise.all([
      this.db
        .select()
        .from(learningItems)
        .where(and(eq(learningItems.scope, 'project'), eq(learningItems.status, 'applied'))),
      this.db.select().from(projects),
      this.db
        .select()
        .from(learningItems)
        .where(and(eq(learningItems.scopeKey, GLOBAL_SCOPE_KEY), eq(learningItems.status, 'applied'))),
    ]);

    const projById = new Map(allProjects.map((p) => [p.id, p]));
    const existingGlobalSlugs = new Set(existingGlobal.map((g) => g.slug));
    const existingGlobalTokens = existingGlobal.map((g) =>
      extractSemanticTokens(`${g.title} ${g.fixSummary}`),
    );

    const eligible = allProjectLearnings.filter(
      (item) =>
        item.projectId &&
        !item.projectId.startsWith('proj_chat_') &&
        (item.utilityScore ?? 0.6) >= 0.55,
    );

    // Group isomorphic learnings across distinct canonical repositories
    interface Cluster {
      members: typeof eligible;
      repoKeys: Map<string, string>;
      tokens: Set<string>;
      slugStem: string;
    }
    const clusters: Cluster[] = [];

    const normalizeStem = (slug: string) =>
      slug
        .toLowerCase()
        .replace(/^(?:cc-agent|project|repo|app)-/, '')
        .replace(/-(?:v\d+|\d+)$/, '');

    for (const item of eligible) {
      const stem = normalizeStem(item.slug);
      const tokens = extractSemanticTokens(`${item.title} ${item.fixSummary} ${item.problemSummary}`);
      const projRow = projById.get(item.projectId!);
      const repoKey = projRow ? canonicalProjectRepoKey(projRow) : `proj:${item.projectId!}`;
      const repoDisplayName = projRow?.name?.trim() || item.projectId!;
      let matched: Cluster | null = null;
      for (const cl of clusters) {
        if (cl.members[0]?.kind !== item.kind) continue;
        const sim = computeJaccardSimilarity(tokens, cl.tokens);
        if (cl.slugStem === stem || sim >= 0.48) {
          matched = cl;
          break;
        }
      }
      if (matched) {
        matched.members.push(item);
        if (!matched.repoKeys.has(repoKey)) {
          matched.repoKeys.set(repoKey, repoDisplayName);
        }
        for (const t of tokens) matched.tokens.add(t);
      } else {
        clusters.push({
          members: [item],
          repoKeys: new Map([[repoKey, repoDisplayName]]),
          tokens,
          slugStem: stem,
        });
      }
    }

    const promotedItems: Array<{ id: string; slug: string; title: string; sourceProjects: string[] }> = [];
    const stripProjectPaths = (raw: string) =>
      neutralizeEmbeddedSlashCommands(redactLearningSecrets(raw).text)
        .replace(/(?:apps|packages|services|host)\/[A-Za-z0-9._/-]+/g, '<module-path>')
        .trim();

    for (const cl of clusters) {
      if (cl.repoKeys.size < 2) continue;
      const rep = cl.members[0]!;
      const promotedSlug = `promoted-${cl.slugStem}`.slice(0, 72);
      if (existingGlobalSlugs.has(promotedSlug) || existingGlobalSlugs.has(cl.slugStem)) continue;
      if (existingGlobalTokens.some((gt) => computeJaccardSimilarity(cl.tokens, gt) >= 0.58)) {
        continue;
      }

      const sourceProjectNames = Array.from(cl.repoKeys.values());
      const cleanTitle = stripProjectPaths(rep.title);
      const cleanProblem = stripProjectPaths(rep.problemSummary || `在多个项目（${sourceProjectNames.join(' / ')}）中重复出现的同类问题`);
      const cleanRoot = stripProjectPaths(rep.rootCause || '跨项目复现的通用工程/边界模式');
      const cleanFix = stripProjectPaths(rep.fixSummary || rep.title);
      const isSkill = rep.kind === 'skill';
      const bodyLines = [
        `# ${isSkill ? '跨项目晋升技能' : '跨项目晋升护栏'}：${cleanTitle}`,
        '',
        `- **来源项目验证**：${sourceProjectNames.join('、')}（共 ${cl.repoKeys.size} 个独立项目实证有效）`,
        `- **共性现象**：${cleanProblem}`,
        `- **根因**：${cleanRoot}`,
        `- **通用执行约定**：${cleanFix}`,
      ];
      const md = isSkill
        ? [
            '---',
            `name: ${promotedSlug}`,
            `description: ${buildPromotedSkillDescription(promotedSlug, cleanTitle, cleanFix)}`,
            '---',
            '',
            ...bodyLines,
          ].join('\n')
        : bodyLines.join('\n');

      const created = await this.bridge.recordPromotedGlobalLearning({
        kind: isSkill ? 'skill' : 'rule',
        slug: promotedSlug,
        title: cleanTitle,
        problemSummary: cleanProblem,
        rootCause: cleanRoot,
        fixSummary: cleanFix,
        contentMarkdown: md,
        triggerGlobs: [],
        actor,
      });
      existingGlobalSlugs.add(promotedSlug);
      promotedItems.push({
        id: created.id,
        slug: created.slug,
        title: created.title,
        sourceProjects: sourceProjectNames,
      });
    }

    return {
      promotedCount: promotedItems.length,
      promotedItems,
    };
  }
}

/**
 * Collapses multi-host registrations of the same Git repository (e.g. `CC-AGENT` on Mac and
 * `cc-agent` on Windows, or matching `githubRepo`) into one canonical repository identity so
 * cross-project promotion requires genuinely independent repositories.
 */
export function canonicalProjectRepoKey(project: {
  id: string;
  name?: string | null;
  repoPath?: string | null;
  githubRepo?: string | null;
}): string {
  const gh = (project.githubRepo ?? '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  if (gh) return `gh:${gh}`;

  const normalizeSlug = (raw: string): string =>
    raw
      .trim()
      .replace(/\.git$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const nameSlug = normalizeSlug(project.name ?? '');
  if (nameSlug) return `repo:${nameSlug}`;

  const cleanPath = (project.repoPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const base = cleanPath.slice(cleanPath.lastIndexOf('/') + 1);
  const pathSlug = normalizeSlug(base);
  if (pathSlug) return `repo:${pathSlug}`;

  return `proj:${project.id}`;
}

function buildPromotedSkillDescription(slug: string, title: string, fixSummary: string): string {
  const raw = `${title || slug} — ${fixSummary || 'Apply cross-project verified engineering workflow'}`
    .replace(/[\r\n]+/g, ' ')
    .replace(/:\s+/g, ' - ')
    .replace(/["`]+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const suffix = ' Use when working on matching tasks.';
  const maxBody = Math.max(24, 168 - suffix.length);
  const body = raw.length > maxBody ? `${raw.slice(0, maxBody - 1).trim()}…` : raw;
  return `${body}${suffix}`;
}
