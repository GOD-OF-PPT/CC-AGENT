import crypto from 'node:crypto';
import {
  createWSFrame,
  HARNESS_KINDS,
  type ArtifactWriteCommand,
  type AttachmentPayload,
  type HarnessKind,
  type SessionCloseCommand,
  type SessionInterruptCommand,
  type WorktreeCreateCommand,
  type WorktreeReadFileCommand,
  type WorktreeVerifyCommand,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, gt, inArray, lt, ne, or } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  automations,
  hostEvents,
  hosts,
  learningEpisodes,
  learningItems,
  projects,
  projectFeatureNodes,
  projectOptimizationConfigs,
  projectOptimizationFindings,
  projectOptimizationRuns,
  sessions,
  tasks,
  type ApprovalRow,
  type BacklogDrainMode,
  type BacklogDrainState,
  type ExecutorFallbackSlot,
  type FeedbackClientContext,
  type FeedbackKind,
  type OptimizationAgentRole,
  type OptimizationPipelineStage,
  type OptimizationStageRecord,
  type ProjectFeatureNodeRow,
  type ProjectOptimizationConfigRow,
  type ProjectOptimizationFindingRow,
  type ProjectOptimizationRunRow,
  type ProjectRow,
  type RoleExecutorOverrides,
  type TaskRow,
} from '../db/schema.js';
import type { ApprovalService } from '../approvals/routes.js';
import type { HostHub } from '../hosts/hub.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import type { PushService } from '../push/service.js';
import {
  detectTerminalUpstreamErrorText,
  type SessionService,
} from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import {
  CC_AGENT_BUILTIN_ALL_FEATURE_NODES,
  OPTIMIZATION_AGENT_ROLES,
  OPTIMIZATION_ROLE_SESSION_NAMES,
  agentRoleFromSessionRole,
  buildFeatureTreeView,
  buildSiblingMicroSpecSummaries,
  computeFeatureNodeRowId,
  flattenFeatureTreeNodes,
  isForbiddenPerSliceSlowE2eCommand,
  isNonFrontendFeatureSlice,
  mapFeatureNodeToAuditDimensionSlug,
  matchPathsToFeatureNodeKey,
  parseFeatureMicroSpecCard,
  selectNextFeatureNodeForScan,
  serializeFeatureNodeRow,
  synthesizeThirdPartyFeatureNodes,
  type FeatureMicroSpecCard,
  type ProjectFeatureNodeView,
  type ProjectFeatureTreeView,
  type SiblingMicroSpecSummary,
} from './featureTree.js';
import {
  CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS,
  changedDiffPaths,
  evaluateGate2Invariants,
  snapshotDiffHashes,
  isSafeRegexPattern,
  type DeclarativeLearningCheckItem,
} from './gateInvariants.js';
import {
  DEFAULT_MEGA_BATCH_FINDINGS,
  MAX_MEGA_BATCH_FINDINGS,
  MAX_MEGA_BATCH_PROD_FILES,
  MAX_MEGA_BATCH_SHARDS,
  MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS,
  MAX_MEGA_BATCH_TOTAL_REWORK_ROUNDS,
  MAX_PIPELINE_REWORK_ROUNDS,
  MAX_PLAN_ALLOWED_PROD_FILES,
  MAX_TESTER_REWORK_ROUNDS,
  MAX_TOTAL_PIPELINE_REWORK_ROUNDS,
  MEGA_BATCH_MANIFEST_REL_PATH,
  buildArchitectRolePrompt,
  buildEpicPipelineContext,
  buildEvolverRolePrompt,
  buildImplementerRolePrompt,
  buildMegaBatchFindingsManifestMarkdown,
  buildMegaBatchWorkerImplementerPrompt,
  buildReviewerRolePrompt,
  buildScannerRolePrompt,
  buildTesterRolePrompt,
  capPlanAllowedFiles,
  containsAnyMultiAgentTag,
  createInitialEpicSliceReceipts,
  createInitialMegaBatchShardReceipts,
  createInitialPipelineStages,
  extractDiagnosticFailureExcerpt,
  findOutOfScopeTouchedFiles,
  isOutOfScopeReviewDemand,
  parseEvolverFeedbackFromText,
  parseImplementReportFromText,
  parseMicroSpecBatchFromText,
  parsePlanSpecFromText,
  parseReviewVerdictFromText,
  parseScanReportFromText,
  parseTestVerdictFromText,
  pickNextRunnableMegaShards,
  repairUnescapedJsonQuotes,
  resolveActiveSlicePlanSpec,
  stripMultiAgentTags,
  synthesizeDeterministicMegaShardsFromFindings,
  updatePipelineStage,
  type DeferredOptimizationFindingItem,
  type EpicSliceExecutionReceipt,
  type EvolverFeedbackArtifact,
  type MegaBatchContext,
  type MegaBatchFindingInput,
  type MegaBatchShardReceipt,
  type MegaBatchShardSpec,
  type OptimizationBaselineSyncInfo,
  type OptimizationChangeKind,
  type PlanSpecArtifact,
  type ReviewVerdictArtifact,
  type ScanReportArtifact,
  type ScanReportFinding,
  type TestVerdictArtifact,
  type UserFeedbackPipelineContext,
} from './multiAgentPipeline.js';
import {
  buildFeedbackBriefMarkdown,
  formatFeedbackContextSummary,
  inferFeatureNodeKeyForFeedback,
  inferFeedbackSurface,
} from './feedback.js';
import {
  GLOBAL_SCOPE_KEY,
  neutralizeEmbeddedSlashCommands,
  redactLearningSecrets,
} from './persona.js';
import { computeJaccardSimilarity, extractSemanticTokens } from './rsiKernel.js';

export type ProjectPipelineMode = 'multi_agent_6role' | 'legacy_single_agent';

export const PROJECT_OPTIMIZER_SOURCE = 'project_self_optimizer';
export const PROJECT_OPTIMIZER_ROLE = 'project_optimizer';
export const PROJECT_DISCOVERY_ROLE = 'project_discovery_scanner';
export const BROAD_DISCOVERY_DIMENSION = 'global-broad-discovery';
export const BACKLOG_LOW_WATERMARK = 4;
export const BACKLOG_SPILLOVER_HIGH_WATERMARK = 30;
export const MAX_PENDING_REVIEW_CARDS_GLOBAL = 3;
export const MAX_PENDING_REVIEW_CARDS_DURING_DRAIN = MAX_PENDING_REVIEW_CARDS_GLOBAL;
export const MAX_CONSECUTIVE_DRAIN_FAILURES = 4;
export const MAX_DRAIN_PARALLEL_CONCURRENCY = 3;
export const DEFAULT_MEGA_BATCH_IN_WORKTREE_CONCURRENCY = 3;
export const MAX_NORMAL_STAGE_DEFERRED_FINDINGS = 2;
export { DEFAULT_MEGA_BATCH_FINDINGS, MAX_MEGA_BATCH_FINDINGS };

export function normalizeMegaBatchSize(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MEGA_BATCH_FINDINGS;
  }
  return Math.max(1, Math.min(MAX_MEGA_BATCH_FINDINGS, Math.floor(raw)));
}

export function resolveMegaBatchInWorktreeConcurrency(opts: {
  mode?: BacklogDrainMode | null;
  maxConcurrency?: number | null;
  findingCount: number;
}): number {
  const norm = normalizeDrainModeAndConcurrency(opts.mode, opts.maxConcurrency);
  // Single-Worktree Mega-Batch runs strictly 1 worktree at a time across serial rounds;
  // when the outer drain is set to `serial`, keep file-disjoint inner shard workers parallel
  // (default 3) so a 50-finding 8-shard batch finishes in ~3 waves instead of 8 sequential waves.
  if (opts.findingCount >= 4 && norm.mode === 'serial') {
    return Math.min(MAX_DRAIN_PARALLEL_CONCURRENCY, DEFAULT_MEGA_BATCH_IN_WORKTREE_CONCURRENCY);
  }
  return norm.maxConcurrency;
}

export interface PipelineTimeoutBudget {
  stageSoftMs: number;
  stageHardMs: number;
  heartbeatWindowMs: number;
  totalSoftMs: number;
  totalHardMs: number;
}

export function computePipelineTimeouts(opts: {
  isMultiAgent: boolean;
  isMegaBatch: boolean;
  shardCount?: number;
  inWorktreeConcurrency?: number;
  reworkRound?: number;
}): PipelineTimeoutBudget {
  if (!opts.isMultiAgent) {
    return {
      stageSoftMs: 45 * 60_000,
      stageHardMs: 45 * 60_000,
      heartbeatWindowMs: 8 * 60_000,
      totalSoftMs: 45 * 60_000,
      totalHardMs: 45 * 60_000,
    };
  }
  if (!opts.isMegaBatch) {
    return {
      stageSoftMs: 35 * 60_000,
      stageHardMs: 60 * 60_000,
      heartbeatWindowMs: 8 * 60_000,
      totalSoftMs: 120 * 60_000,
      totalHardMs: 160 * 60_000,
    };
  }
  const shards = Math.max(1, Math.floor(opts.shardCount ?? 1));
  const conc = Math.max(
    1,
    Math.min(MAX_DRAIN_PARALLEL_CONCURRENCY, Math.floor(opts.inWorktreeConcurrency ?? 2)),
  );
  const estimatedWaves = Math.max(1, Math.ceil(shards / conc));
  const reworkBonusMs = Math.min(
    180 * 60_000,
    Math.max(0, Math.floor(opts.reworkRound ?? 0)) * 60 * 60_000,
  );
  const totalSoftMs = Math.min(
    540 * 60_000,
    Math.max(240 * 60_000, estimatedWaves * 75 * 60_000 + 60 * 60_000) + reworkBonusMs,
  );
  const totalHardMs = Math.min(660 * 60_000, Math.max(360 * 60_000, totalSoftMs + 90 * 60_000));
  return {
    stageSoftMs: 45 * 60_000,
    stageHardMs: 120 * 60_000,
    heartbeatWindowMs: 10 * 60_000,
    totalSoftMs,
    totalHardMs,
  };
}

export function computeMegaBatchDiffBudget(
  baseBudget: { maxTouchedFiles: number; maxNetAdditions: number },
  megaBatch: MegaBatchContext | null | undefined,
): { maxTouchedFiles: number; maxNetAdditions: number } {
  if (!megaBatch?.enabled) return baseBudget;
  const n = Math.max(1, megaBatch.findingCount);
  return {
    maxTouchedFiles: Math.max(
      baseBudget.maxTouchedFiles,
      Math.min(MAX_MEGA_BATCH_PROD_FILES, Math.max(12, Math.ceil(n * 1.2))),
    ),
    maxNetAdditions: Math.max(
      baseBudget.maxNetAdditions,
      Math.min(8_000, Math.max(1_600, n * 120)),
    ),
  };
}

function collectExplicitResolvedFindingIds(
  gateReport: Record<string, unknown>,
  extra?: ReadonlyArray<string> | null,
): string[] {
  const out = new Set<string>();
  const addList = (val: unknown) => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      if (typeof item === 'string' && item.trim()) out.add(item.trim());
    }
  };
  addList(gateReport.megaAlreadyFixedFindingIds);
  addList(gateReport.megaResolvedFindingIds);
  const scanObj = gateReport.scanReport as { alreadyFixedFindingIds?: unknown } | undefined;
  addList(scanObj?.alreadyFixedFindingIds);
  const revObj = gateReport.reviewVerdict as
    | { resolvedFindingIds?: unknown; alreadyFixedFindingIds?: unknown }
    | undefined;
  addList(revObj?.resolvedFindingIds);
  addList(revObj?.alreadyFixedFindingIds);
  const evoObj = gateReport.evolverFeedback as
    | { resolvedFindingIds?: unknown; alreadyFixedFindingIds?: unknown }
    | undefined;
  addList(evoObj?.resolvedFindingIds);
  addList(evoObj?.alreadyFixedFindingIds);
  if (extra) addList(extra);
  return Array.from(out);
}

function normalizeFindingFilePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
}

function normalizeFindingTitleKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[`'"“”‘’()（）[\]【】{}<>《》:：;；,，.。!?！？/\\_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface FindingDedupEntry {
  id?: string;
  primaryFile: string;
  filePaths: string[];
  normTitle: string;
  tokens: Set<string>;
  titleTokens: Set<string>;
}

function buildFindingDedupEntry(input: {
  id?: string;
  title: string;
  description?: string | null;
  filePaths: ReadonlyArray<string>;
}): FindingDedupEntry {
  const normFiles = Array.from(
    new Set(
      input.filePaths
        .map((fp) => normalizeFindingFilePath(fp))
        .filter((fp) => fp.length > 0),
    ),
  );
  const title = input.title || '';
  const desc = input.description || '';
  return {
    ...(input.id ? { id: input.id } : {}),
    primaryFile: normFiles[0] ?? '',
    filePaths: normFiles,
    normTitle: normalizeFindingTitleKey(title),
    tokens: extractSemanticTokens(`${title} ${desc}`),
    titleTokens: extractSemanticTokens(title),
  };
}

function areFindingsSemanticDuplicates(
  a: FindingDedupEntry,
  b: FindingDedupEntry,
): boolean {
  const samePrimary = Boolean(a.primaryFile && b.primaryFile && a.primaryFile === b.primaryFile);
  const hasFileOverlap =
    samePrimary ||
    (a.filePaths.length > 0 &&
      b.filePaths.length > 0 &&
      a.filePaths.some((fp) => b.filePaths.includes(fp)));
  const eitherMissingFile = a.filePaths.length === 0 || b.filePaths.length === 0;

  if (a.normTitle && b.normTitle && a.normTitle === b.normTitle) {
    if (hasFileOverlap || eitherMissingFile || a.normTitle.length >= 16) return true;
  }

  if (hasFileOverlap) {
    if (computeJaccardSimilarity(a.tokens, b.tokens) >= 0.58) return true;
    if (samePrimary && computeJaccardSimilarity(a.titleTokens, b.titleTokens) >= 0.65) {
      return true;
    }
    if (samePrimary && a.normTitle.length >= 14 && b.normTitle.length >= 14) {
      if (a.normTitle.includes(b.normTitle) || b.normTitle.includes(a.normTitle)) {
        return true;
      }
    }
  }

  // Only allow fuzzy title-only match across findings when at least one side omitted `filePaths`,
  // so two distinct findings targeting completely disjoint files are never falsely collapsed.
  if (
    eitherMissingFile &&
    Math.min(a.titleTokens.size, b.titleTokens.size) >= 4 &&
    computeJaccardSimilarity(a.titleTokens, b.titleTokens) >= 0.82
  ) {
    return true;
  }

  return false;
}

/**
 * Derives module/directory conflict-isolation scope keys for a finding so parallel worktree
 * sandboxes never edit the same file, feature directory, or backend package concurrently.
 */
export function extractFindingConflictScopes(finding: {
  filePaths?: ReadonlyArray<string>;
  featureNodeKey?: string | null;
  surface?: string;
  auditDimension?: string;
}): { files: string[]; scopes: string[]; nodeKeys: string[] } {
  const files: string[] = [];
  const scopes = new Set<string>();
  const nodeKeys: string[] = [];
  if (finding.featureNodeKey && finding.featureNodeKey.trim()) {
    nodeKeys.push(finding.featureNodeKey.trim().toLowerCase());
  }
  const rawFiles = Array.isArray(finding.filePaths) ? finding.filePaths : [];
  for (const fp of rawFiles) {
    if (typeof fp !== 'string') continue;
    const norm = normalizeFindingFilePath(fp);
    if (!norm) continue;
    files.push(norm);
    const parts = norm.split('/').filter(Boolean);
    if (parts[0] === 'apps' && parts[1] === 'web' && parts[2] === 'src' && parts[3] === 'features' && parts[4]) {
      scopes.add(`dir:apps/web/src/features/${parts[4]}`);
    } else if (parts[0] === 'apps' && parts[2] === 'src' && parts[3]) {
      scopes.add(`dir:${parts[0]}/${parts[1]}/src/${parts[3]}`);
    } else if (parts[0] === 'host' && parts[1] === 'internal' && parts[2]) {
      scopes.add(`dir:host/internal/${parts[2]}`);
    } else if (parts[0] === 'host' && parts[1] === 'cmd' && parts[2]) {
      scopes.add(`dir:host/cmd/${parts[2]}`);
    } else if (parts[0] === 'packages' && parts[1]) {
      scopes.add(`dir:packages/${parts[1]}`);
    } else if (parts.length >= 2) {
      scopes.add(`dir:${parts[0]}/${parts[1]}`);
    } else {
      scopes.add(`file:${norm}`);
    }
  }
  if (files.length === 0) {
    const dim = (finding.auditDimension || 'general').trim().toLowerCase();
    const surf = (finding.surface || 'boundary').trim().toLowerCase();
    scopes.add(`dim:${surf}:${dim}`);
  }
  return { files, scopes: Array.from(scopes), nodeKeys };
}

export function normalizeDrainModeAndConcurrency(
  mode?: BacklogDrainMode | null,
  maxConcurrency?: number | null,
): { mode: BacklogDrainMode; maxConcurrency: number } {
  const resolvedMode: BacklogDrainMode = mode === 'parallel' ? 'parallel' : 'serial';
  if (resolvedMode === 'serial') {
    return { mode: 'serial', maxConcurrency: 1 };
  }
  const rawC =
    typeof maxConcurrency === 'number' && Number.isFinite(maxConcurrency)
      ? Math.floor(maxConcurrency)
      : 2;
  return {
    mode: 'parallel',
    maxConcurrency: Math.max(2, Math.min(MAX_DRAIN_PARALLEL_CONCURRENCY, rawC)),
  };
}

export function rotationSlotExactKey(
  slot: { hostId?: string | null; harness: string; channelId?: string | null; model: string },
  defaultHostId?: string | null,
): string {
  const ch = slot.channelId?.trim() || null;
  const hId = ch ? 'shared' : (slot.hostId?.trim() || defaultHostId?.trim() || '');
  return `${hId}::${slot.harness.trim().toLowerCase()}::${ch ?? 'native'}::${slot.model.trim().toLowerCase()}`;
}

/**
 * Removes fallback slots that duplicate the primary executor (e.g. after switching primary to
 * a model that previously lived in the fallback chain) and deduplicates remaining slots.
 */
export function pruneFallbackSlotsMatchingPrimary(
  defaultHostId: string | null | undefined,
  primary: { hostId?: string | null; harness: string; channelId?: string | null; model: string } | null | undefined,
  fallbacks: ReadonlyArray<ExecutorFallbackSlot>,
): { cleaned: ExecutorFallbackSlot[]; removedCount: number } {
  const primaryKey = primary?.model?.trim()
    ? rotationSlotExactKey(primary, defaultHostId)
    : null;
  const seen = new Set<string>();
  const cleaned: ExecutorFallbackSlot[] = [];
  let removedCount = 0;
  for (const fb of fallbacks) {
    if (!fb || !fb.model?.trim()) {
      removedCount++;
      continue;
    }
    const key = rotationSlotExactKey(fb, defaultHostId);
    if ((primaryKey && key === primaryKey) || seen.has(key)) {
      removedCount++;
      continue;
    }
    seen.add(key);
    cleaned.push(fb);
    if (cleaned.length >= 5) break;
  }
  return { cleaned, removedCount };
}
export const BROAD_DISCOVERY_COOLDOWN_MS = 18 * 3_600_000;
export const MAX_PER_RUN_SPILLOVER_FINDINGS = 6;
export const MAX_REVIEWER_DEFERRED_FINDINGS = 3;
export const MAX_STAGE_PROMPT_PREVIEW_CHARS = 6_000;
export const MAX_STAGE_PROMPT_FULL_CHARS = 48_000;

function stripEphemeralGateFields(report: Record<string, unknown>): Record<string, unknown> {
  if (!('lastStagePromptFull' in report)) return report;
  const { lastStagePromptFull: _drop, ...rest } = report;
  return rest;
}

export type ProjectExecutionMode = 'isolated_worktree' | 'main_dir_readonly_report';
export type ProjectDisposalPolicy = 'auto_merge_low_risk' | 'review_card';
export type OptimizationModuleTag =
  | 'ui-ux'
  | 'cloud'
  | 'host-go'
  | 'protocol'
  | 'tests'
  | 'docs-rules';
export type OptimizationFindingSurface = 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary';
export type OptimizationFindingTrack = 'auto_fix' | 'ui_review_card';
export type OptimizationFindingSeverity = 'high' | 'medium' | 'low';
export type OptimizationFindingStatus = 'open' | 'in_progress' | 'resolved' | 'dismissed';

export interface PendingSandboxToolApproval {
  approvalId: string;
  title: string;
  commandText: string;
  category: string;
  taskId: string;
  createdAt: string;
}

export interface ProjectOptimizationFindingView {
  id: string;
  projectId: string;
  canonicalRepoKey: string;
  auditDimension: string;
  featureNodeKey: string | null;
  surface: OptimizationFindingSurface;
  disposalTrack: OptimizationFindingTrack;
  severity: OptimizationFindingSeverity;
  title: string;
  description: string;
  evidence: string;
  filePaths: string[];
  status: OptimizationFindingStatus;
  claimedRunId: string | null;
  sourceRunId: string | null;
  resolvedRunId: string | null;
  resolvedCommitSha: string | null;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectOptimizationFindingsSummary {
  total: number;
  open: number;
  inProgress: number;
  activeInProgress?: number;
  pendingReview?: number;
  resolved: number;
  dismissed: number;
  openBySurface: Record<OptimizationFindingSurface, number>;
  openBySeverity?: { high: number; medium: number; low: number };
  openPoisonedCount?: number;
}

function findingCreatedAtMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

const FINDING_SEVERITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

export function compareOptimizationFindingPriority(
  a: { severity?: string | null; attemptCount?: number | null; createdAt?: Date | string | null },
  b: { severity?: string | null; attemptCount?: number | null; createdAt?: Date | string | null },
): number {
  const sv =
    (FINDING_SEVERITY_RANK[String(a.severity ?? '')] ?? 9) -
    (FINDING_SEVERITY_RANK[String(b.severity ?? '')] ?? 9);
  if (sv !== 0) return sv;
  const av = (a.attemptCount ?? 0) - (b.attemptCount ?? 0);
  if (av !== 0) return av;
  return findingCreatedAtMs(a.createdAt) - findingCreatedAtMs(b.createdAt);
}

/**
 * Associates a scanner-verified finding with an already-claimed feedback finding whose stale
 * filePaths/featureNodeKey pointed at a different slice. Prefers semantic overlap and falls back
 * to the single-claim/single-cross-slice explicit feedback run case.
 */
export function matchScanFindingToClaimedFeedback(
  scanFinding: { title: string; description?: string | null; evidence?: string | null },
  claimedRows: ReadonlyArray<{
    id: string;
    title: string;
    description?: string | null;
    evidence?: string | null;
  }>,
): { row: (typeof claimedRows)[number]; score: number } | null {
  const scanTokens = extractSemanticTokens(
    `${scanFinding.title} ${scanFinding.description ?? ''}`.trim(),
  );
  if (scanTokens.size === 0) return null;
  let best: { row: (typeof claimedRows)[number]; score: number } | null = null;
  const normScanTitle = scanFinding.title.toLowerCase().replace(/\s+/g, '');
  for (const row of claimedRows) {
    const claimedTokens = extractSemanticTokens(`${row.title} ${row.description ?? ''}`.trim());
    if (claimedTokens.size === 0) continue;
    const jaccard = computeJaccardSimilarity(scanTokens, claimedTokens);
    let inter = 0;
    for (const tok of scanTokens) {
      if (claimedTokens.has(tok)) inter++;
    }
    const overlapMin = inter / Math.min(scanTokens.size, claimedTokens.size);
    const normClaimedTitle = row.title.toLowerCase().replace(/\s+/g, '');
    const titleContained =
      normClaimedTitle.length >= 6 &&
      normScanTitle.length >= 6 &&
      (normScanTitle.includes(normClaimedTitle) || normClaimedTitle.includes(normScanTitle));
    const score = titleContained ? 1 : jaccard + overlapMin;
    const threshold = titleContained ? 0.5 : jaccard >= 0.18 || overlapMin >= 0.34 ? 0.18 : 0;
    if (threshold > 0 && score >= threshold && (!best || score > best.score)) {
      best = { row, score };
    }
  }
  return best;
}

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
  uiDisposalPolicy: ProjectDisposalPolicy;
  pipelineMode: ProjectPipelineMode;
  syncRemoteBeforeRun: boolean;
  primaryExecutor: ExecutorFallbackSlot | null;
  fallbackExecutors: ExecutorFallbackSlot[];
  roleExecutors: RoleExecutorOverrides;
  autoPoolFallbackEnabled: boolean;
  verifyCommands: string[];
  invariants: ProjectInvariantsSpec;
  hotspotSummary: ProjectHotspotSummary;
  failureBlacklistCount: number;
  backlogDrainState: BacklogDrainState | null;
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
  featureNodeKey: string | null;
  featureNodeTitle: string | null;
  pipelineStage: OptimizationPipelineStage;
  reworkRound: number;
  stages: OptimizationStageRecord[];
  baselineSync: OptimizationBaselineSyncInfo | null;
  changeKind: OptimizationChangeKind | null;
  microSpecCard: FeatureMicroSpecCard | null;
  branchName: string | null;
  worktreePath: string | null;
  harness: string;
  channelId: string | null;
  model: string;
  usedFallback: boolean;
  status: string;
  disposalPolicy: ProjectDisposalPolicy;
  runKind: 'sandbox_repair' | 'broad_discovery';
  touchedFilesCount: number;
  additions: number;
  deletions: number;
  gateReport: Record<string, unknown>;
  summary: string;
  aiSummary: string | null;
  touchedFiles: string[];
  moduleTags: OptimizationModuleTag[];
  resolvedFindingIds: string[];
  discoveredFindingsCount: number;
  activeEpicSliceIndex?: number | null;
  totalEpicSlices?: number | null;
  epicSliceReceipts?: EpicSliceExecutionReceipt[];
  megaBatch?: MegaBatchContext | null;
  megaBatchShards?: MegaBatchShardReceipt[];
  pendingToolApproval: PendingSandboxToolApproval | null;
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
  onOptimizationRunUpdated?(runId: string): Promise<void> | void;
}

export interface ProjectOptimizationRunDiffView {
  runId: string;
  projectId: string;
  branchName: string | null;
  status: string;
  totalAdditions: number;
  totalDeletions: number;
  cleaned?: boolean;
  offlineHost?: boolean;
  source?: 'worktree' | 'snapshot' | 'commit';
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

export function isTestFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return (
    /(?:^|\/)(?:__tests__\/|test\/)/i.test(norm) ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(norm) ||
    /_test\.go$/i.test(norm)
  );
}

export function isProductionFrontendUiPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!norm || isTestFilePath(norm)) return false;
  if (norm.startsWith('apps/web/src/') || norm.startsWith('apps/web/public/')) {
    return true;
  }
  return /\.(?:tsx|jsx|vue|svelte|css|scss|less|html)$/i.test(norm);
}

export function classifyOptimizationModuleTags(
  touchedFiles: ReadonlyArray<string>,
): OptimizationModuleTag[] {
  const tags = new Set<OptimizationModuleTag>();
  for (const raw of touchedFiles) {
    const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm) continue;
    if (isTestFilePath(norm)) {
      tags.add('tests');
      continue;
    }
    if (isProductionFrontendUiPath(norm)) {
      tags.add('ui-ux');
    } else if (norm.startsWith('apps/cloud/src/')) {
      tags.add('cloud');
    } else if (norm.startsWith('host/')) {
      tags.add('host-go');
    } else if (norm.startsWith('packages/protocol/')) {
      tags.add('protocol');
    } else if (/^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(norm) || norm.startsWith('.agents/')) {
      tags.add('docs-rules');
    }
  }
  const order: OptimizationModuleTag[] = [
    'ui-ux',
    'cloud',
    'host-go',
    'protocol',
    'tests',
    'docs-rules',
  ];
  return order.filter((t) => tags.has(t));
}

export function stripStructuredFindingsTags(raw: string): string {
  return stripMultiAgentTags(
    raw
      .replace(/<OPTIMIZATION_FINDINGS_JSON>[\s\S]*?(?:<\/OPTIMIZATION_FINDINGS_JSON>|$)/gi, '')
      .replace(/<DEFERRED_FINDINGS_JSON>[\s\S]*?(?:<\/DEFERRED_FINDINGS_JSON>|$)/gi, '')
      .replace(/```OPTIMIZATION_FINDINGS_JSON\b[\s\S]*?(?:```|$)/gi, '')
      .replace(/```DEFERRED_FINDINGS_JSON\b[\s\S]*?(?:```|$)/gi, ''),
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ParsedOptimizationFindingInput {
  auditDimension: string;
  surface: OptimizationFindingSurface;
  disposalTrack: OptimizationFindingTrack;
  severity: OptimizationFindingSeverity;
  title: string;
  description: string;
  evidence: string;
  filePaths: string[];
}

const SAFE_REPO_REL_PATH_RE = /^[A-Za-z0-9._/@+\-]+$/;

export function sanitizeRepoRelativePath(raw: string): string | null {
  const clean = raw
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/:(\d+)(?::\d+)?$/, '')
    .trim();
  if (!clean || clean.length > 260) return null;
  if (clean.startsWith('/') || clean.startsWith('-') || clean.includes('..')) return null;
  if (!SAFE_REPO_REL_PATH_RE.test(clean)) return null;
  if (isSensitiveFilePath(clean)) return null;
  return clean;
}

export function computeFindingFingerprint(
  canonicalRepoKey: string,
  surface: string,
  primaryFile: string,
  title: string,
): string {
  const tokens = Array.from(extractSemanticTokens(title)).sort().slice(0, 6);
  const basis = `${canonicalRepoKey.toLowerCase()}|${surface.toLowerCase()}|${primaryFile.toLowerCase()}|${tokens.join(',')}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 20);
}

export type StructuredFindingsParseStatus =
  | 'parsed'
  | 'empty_output'
  | 'missing_block'
  | 'invalid_json'
  | 'no_valid_entries';

export interface StructuredFindingsParseResult {
  status: StructuredFindingsParseStatus;
  items: ParsedOptimizationFindingInput[];
  rawEntryCount: number;
}

export function parseStructuredFindingsFromText(
  rawText: string,
  tagName: 'OPTIMIZATION_FINDINGS_JSON' | 'DEFERRED_FINDINGS_JSON',
  defaultDimension = 'detail-and-boundary-completeness',
): StructuredFindingsParseResult {
  if (!rawText || !rawText.trim()) {
    return { status: 'empty_output', items: [], rawEntryCount: 0 };
  }
  const tryParseJsonArray = (rawBody: string): unknown[] | null => {
    let jsonBody = rawBody.trim();
    const fenceMatch = jsonBody.match(/```(?:[a-z0-9_-]+)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
      jsonBody = fenceMatch[1].trim();
    }
    const arrStart = jsonBody.indexOf('[');
    const arrEnd = jsonBody.lastIndexOf(']');
    if (arrStart < 0 || arrEnd <= arrStart) return null;
    const arrSlice = jsonBody.slice(arrStart, arrEnd + 1);
    try {
      const p = JSON.parse(arrSlice);
      if (Array.isArray(p)) return p;
    } catch {
      try {
        const p = JSON.parse(repairUnescapedJsonQuotes(arrSlice));
        if (Array.isArray(p)) return p;
      } catch {
        return null;
      }
    }
    return null;
  };

  let parsed: unknown[] | null = null;
  let sawBlock = false;
  const openTag = `<${tagName}>`;
  const closeTag = `</${tagName}>`;
  const openIdx = rawText.toUpperCase().indexOf(openTag.toUpperCase());
  if (openIdx >= 0) {
    sawBlock = true;
    const bodyStart = openIdx + openTag.length;
    const closeIdx = rawText.toUpperCase().indexOf(closeTag.toUpperCase(), bodyStart);
    parsed = tryParseJsonArray(
      closeIdx >= 0 ? rawText.slice(bodyStart, closeIdx) : rawText.slice(bodyStart),
    );
  }
  if (!parsed) {
    const fencePatterns = [
      new RegExp('```' + tagName + '\\b[^\\n]*\\n([\\s\\S]*?)(?:```|$)', 'i'),
      new RegExp(
        `(?:^|\\n)[^\\n]*\\b${tagName}\\b[^\\n]*\\n+\`\`\`(?:json)?\\s*\\n([\\s\\S]*?)(?:\`\`\`|$)`,
        'i',
      ),
    ];
    for (const re of fencePatterns) {
      const m = rawText.match(re);
      if (m) {
        sawBlock = true;
        if (m[1]) {
          parsed = tryParseJsonArray(m[1]);
          if (parsed) break;
        }
      }
    }
  }
  if (!parsed && tagName === 'OPTIMIZATION_FINDINGS_JSON') {
    const fencedBlocks = Array.from(rawText.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi));
    for (let i = fencedBlocks.length - 1; i >= 0; i--) {
      const candidate = fencedBlocks[i]?.[1] ? tryParseJsonArray(fencedBlocks[i]![1]!) : null;
      if (
        candidate &&
        candidate.some(
          (item) =>
            item &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>).title === 'string' &&
            (Array.isArray((item as Record<string, unknown>).filePaths) ||
              Array.isArray((item as Record<string, unknown>).files)),
        )
      ) {
        parsed = candidate;
        break;
      }
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      status: sawBlock ? 'invalid_json' : 'missing_block',
      items: [],
      rawEntryCount: 0,
    };
  }

  const validSurfaces = new Set<OptimizationFindingSurface>([
    'ui_ux',
    'cloud',
    'host',
    'tests',
    'boundary',
  ]);
  const validSeverities = new Set<OptimizationFindingSeverity>(['high', 'medium', 'low']);
  const out: ParsedOptimizationFindingInput[] = [];

  for (const item of parsed.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
    const cleanTitle = neutralizeEmbeddedSlashCommands(redactLearningSecrets(rawTitle).text)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    if (cleanTitle.length < 4) continue;

    const rawFiles = Array.isArray(rec.filePaths)
      ? rec.filePaths
      : Array.isArray(rec.files)
        ? rec.files
        : typeof rec.filePath === 'string'
          ? [rec.filePath]
          : [];
    const filePaths = Array.from(
      new Set(
        rawFiles
          .map((f) => (typeof f === 'string' ? sanitizeRepoRelativePath(f) : null))
          .filter((f): f is string => Boolean(f)),
      ),
    ).slice(0, 8);
    if (filePaths.length === 0) continue;

    const rawDesc = typeof rec.description === 'string' ? rec.description.trim() : '';
    const cleanDesc = neutralizeEmbeddedSlashCommands(redactLearningSecrets(rawDesc).text)
      .trim()
      .slice(0, 1200);
    const rawEvidence = typeof rec.evidence === 'string' ? rec.evidence.trim() : '';
    const cleanEvidence = neutralizeEmbeddedSlashCommands(redactLearningSecrets(rawEvidence).text)
      .trim()
      .slice(0, 600);

    const hasProdUi = filePaths.some(isProductionFrontendUiPath);
    const hasCloud = filePaths.some((p) => p.startsWith('apps/cloud/src/') && !isTestFilePath(p));
    const hasHost = filePaths.some((p) => p.startsWith('host/') && !isTestFilePath(p));
    const allTests = filePaths.every(isTestFilePath);

    let surface: OptimizationFindingSurface;
    if (typeof rec.surface === 'string' && validSurfaces.has(rec.surface as OptimizationFindingSurface)) {
      surface = rec.surface as OptimizationFindingSurface;
      if (surface === 'ui_ux' && !hasProdUi) {
        surface = allTests ? 'tests' : 'boundary';
      }
    } else if (hasProdUi) {
      surface = 'ui_ux';
    } else if (hasCloud) {
      surface = 'cloud';
    } else if (hasHost) {
      surface = 'host';
    } else if (allTests) {
      surface = 'tests';
    } else {
      surface = 'boundary';
    }

    const severity: OptimizationFindingSeverity =
      typeof rec.severity === 'string' && validSeverities.has(rec.severity as OptimizationFindingSeverity)
        ? (rec.severity as OptimizationFindingSeverity)
        : 'medium';

    const rawDim = typeof rec.auditDimension === 'string' ? rec.auditDimension.trim() : '';
    const auditDimension =
      rawDim ||
      (surface === 'ui_ux'
        ? 'web-visible-ui-ux'
        : surface === 'cloud'
          ? 'cloud-reliability'
          : surface === 'host'
            ? 'host-adapters-safety'
            : surface === 'tests'
              ? 'tests-and-memory-hygiene'
              : defaultDimension);

    const disposalTrack: OptimizationFindingTrack =
      rec.disposalTrack === 'ui_review_card' ||
      (surface === 'ui_ux' && hasProdUi && auditDimension !== 'web-pwa-ux')
        ? 'ui_review_card'
        : 'auto_fix';

    out.push({
      auditDimension,
      surface,
      disposalTrack,
      severity,
      title: cleanTitle,
      description: cleanDesc || cleanTitle,
      evidence: cleanEvidence,
      filePaths,
    });
  }
  if (parsed.length > 0 && out.length === 0) {
    return {
      status: 'no_valid_entries',
      items: [],
      rawEntryCount: parsed.length,
    };
  }
  return { status: 'parsed', items: out, rawEntryCount: parsed.length };
}

export function extractStructuredFindingsFromText(
  rawText: string,
  tagName: 'OPTIMIZATION_FINDINGS_JSON' | 'DEFERRED_FINDINGS_JSON',
  defaultDimension = 'detail-and-boundary-completeness',
): ParsedOptimizationFindingInput[] {
  return parseStructuredFindingsFromText(rawText, tagName, defaultDimension).items;
}

function convertScanFindingToParsedInput(
  f: ScanReportFinding,
  defaultDimension = 'detail-and-boundary-completeness',
): ParsedOptimizationFindingInput | null {
  const cleanTitle = neutralizeEmbeddedSlashCommands(redactLearningSecrets(f.title).text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  if (cleanTitle.length < 4) return null;

  const filePaths = Array.from(
    new Set(
      (f.filePaths ?? [])
        .map((p) => sanitizeRepoRelativePath(p))
        .filter((p): p is string => Boolean(p)),
    ),
  ).slice(0, 8);
  if (filePaths.length === 0) return null;

  const cleanDesc = neutralizeEmbeddedSlashCommands(redactLearningSecrets(f.description || '').text)
    .trim()
    .slice(0, 1200);
  const cleanEvidence = neutralizeEmbeddedSlashCommands(redactLearningSecrets(f.evidence || '').text)
    .trim()
    .slice(0, 600);

  const hasProdUi = filePaths.some(isProductionFrontendUiPath);
  const hasCloud = filePaths.some((p) => p.startsWith('apps/cloud/src/') && !isTestFilePath(p));
  const hasHost = filePaths.some((p) => p.startsWith('host/') && !isTestFilePath(p));
  const allTests = filePaths.every(isTestFilePath);

  let surface: OptimizationFindingSurface = f.surface;
  if (surface === 'ui_ux' && !hasProdUi) {
    surface = allTests ? 'tests' : hasCloud ? 'cloud' : hasHost ? 'host' : 'boundary';
  } else if (hasProdUi && surface === 'boundary') {
    surface = 'ui_ux';
  }

  const auditDimension =
    surface === 'ui_ux'
      ? 'web-visible-ui-ux'
      : surface === 'cloud'
        ? 'cloud-reliability'
        : surface === 'host'
          ? 'host-adapters-safety'
          : surface === 'tests'
            ? 'tests-and-memory-hygiene'
            : defaultDimension;

  const disposalTrack: OptimizationFindingTrack =
    surface === 'ui_ux' && hasProdUi ? 'ui_review_card' : 'auto_fix';

  return {
    auditDimension,
    surface,
    disposalTrack,
    severity: f.severity,
    title: cleanTitle,
    description: cleanDesc || cleanTitle,
    evidence: cleanEvidence,
    filePaths,
  };
}

export function parseGitNumstatOutput(
  rawNumstat: string,
): Array<{ path: string; additions: number; deletions: number }> {
  const results: Array<{ path: string; additions: number; deletions: number }> = [];
  for (const rawLine of rawNumstat.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const adds = parts[0] === '-' ? 0 : Number.parseInt(parts[0]!, 10);
    const dels = parts[1] === '-' ? 0 : Number.parseInt(parts[1]!, 10);
    let filePath = parts.slice(2).join('\t').trim();
    // Handle git rename notation `dir/{old => new}` or `old => new`
    if (filePath.includes(' => ')) {
      filePath = filePath
        .replace(/\{[^{}]*? => ([^{}]*?)\}/g, '$1')
        .replace(/^.* => /, '')
        .replace(/\/+/g, '/');
    }
    const clean = filePath.replace(/\\/g, '/').replace(/^"|"$/g, '').trim();
    if (!clean) continue;
    results.push({
      path: clean,
      additions: Number.isFinite(adds) ? Math.max(0, adds) : 0,
      deletions: Number.isFinite(dels) ? Math.max(0, dels) : 0,
    });
  }
  return results;
}

export function parseGitUnifiedDiffOutput(
  rawPatch: string,
): Map<string, { status?: string; additions: number; deletions: number; patch: string }> {
  const byPath = new Map<
    string,
    { status?: string; additions: number; deletions: number; patch: string }
  >();
  if (!rawPatch.trim()) return byPath;

  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  let curPath: string | null = null;
  let curStatus: string | undefined;
  let curAdds = 0;
  let curDels = 0;
  let curLines: string[] = [];

  const flush = () => {
    if (!curPath) return;
    byPath.set(curPath, {
      status: curStatus,
      additions: curAdds,
      deletions: curDels,
      patch: curLines.join('\n').trim(),
    });
    curPath = null;
    curStatus = undefined;
    curAdds = 0;
    curDels = 0;
    curLines = [];
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      curPath = (m?.[2] ?? m?.[1] ?? '').replace(/\\/g, '/').trim();
      curStatus = 'modified';
      curLines = [line];
      continue;
    }
    if (!curPath) continue;
    curLines.push(line);
    if (line.startsWith('new file mode ')) {
      curStatus = 'added';
    } else if (line.startsWith('deleted file mode ')) {
      curStatus = 'deleted';
    } else if (line.startsWith('rename to ')) {
      curStatus = 'renamed';
      const renamed = line.slice('rename to '.length).trim().replace(/\\/g, '/');
      if (renamed) curPath = renamed;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      curAdds++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      curDels++;
    }
  }
  flush();
  return byPath;
}

export function serializeProjectOptimizationFinding(
  row: ProjectOptimizationFindingRow,
): ProjectOptimizationFindingView {
  const validSurfaces = new Set<OptimizationFindingSurface>([
    'ui_ux',
    'cloud',
    'host',
    'tests',
    'boundary',
  ]);
  const validSeverities = new Set<OptimizationFindingSeverity>(['high', 'medium', 'low']);
  const validStatuses = new Set<OptimizationFindingStatus>([
    'open',
    'in_progress',
    'resolved',
    'dismissed',
  ]);
  return {
    id: row.id,
    projectId: row.projectId,
    canonicalRepoKey: row.canonicalRepoKey,
    auditDimension: row.auditDimension,
    featureNodeKey: row.featureNodeKey ?? null,
    surface: validSurfaces.has(row.surface as OptimizationFindingSurface)
      ? (row.surface as OptimizationFindingSurface)
      : 'boundary',
    disposalTrack: row.disposalTrack === 'ui_review_card' ? 'ui_review_card' : 'auto_fix',
    severity: validSeverities.has(row.severity as OptimizationFindingSeverity)
      ? (row.severity as OptimizationFindingSeverity)
      : 'medium',
    title: row.title,
    description: row.description || '',
    evidence: row.evidence || '',
    filePaths: Array.isArray(row.filePathsJson)
      ? (row.filePathsJson as unknown[]).filter((p): p is string => typeof p === 'string')
      : [],
    status: validStatuses.has(row.status as OptimizationFindingStatus)
      ? (row.status as OptimizationFindingStatus)
      : 'open',
    claimedRunId: row.claimedRunId ?? null,
    sourceRunId: row.sourceRunId ?? null,
    resolvedRunId: row.resolvedRunId ?? null,
    resolvedCommitSha: row.resolvedCommitSha ?? null,
    attemptCount: row.attemptCount ?? 0,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

export function summarizeOptimizationFindings(
  items: ReadonlyArray<ProjectOptimizationFindingView>,
  claimedRunStatusById?: ReadonlyMap<string, string>,
): ProjectOptimizationFindingsSummary {
  const openBySurface: Record<OptimizationFindingSurface, number> = {
    ui_ux: 0,
    cloud: 0,
    host: 0,
    tests: 0,
    boundary: 0,
  };
  const openBySeverity = { high: 0, medium: 0, low: 0 };
  let open = 0;
  let openPoisonedCount = 0;
  let inProgress = 0;
  let activeInProgress = 0;
  let pendingReview = 0;
  let resolved = 0;
  let dismissed = 0;
  for (const f of items) {
    if (f.status === 'open') {
      open++;
      openBySurface[f.surface] = (openBySurface[f.surface] ?? 0) + 1;
      if (f.severity === 'high' || f.severity === 'medium' || f.severity === 'low') {
        openBySeverity[f.severity]++;
      }
      if ((f.attemptCount ?? 0) >= 3) {
        openPoisonedCount++;
      }
    } else if (f.status === 'in_progress') {
      inProgress++;
      const runSt =
        f.claimedRunId && claimedRunStatusById
          ? claimedRunStatusById.get(f.claimedRunId)
          : undefined;
      if (runSt === 'review_ready') {
        pendingReview++;
      } else if (!claimedRunStatusById || runSt === 'running' || runSt === 'verifying') {
        activeInProgress++;
      }
    } else if (f.status === 'resolved') {
      resolved++;
    } else if (f.status === 'dismissed') {
      dismissed++;
    }
  }
  return {
    total: items.length,
    open,
    inProgress,
    activeInProgress,
    pendingReview,
    resolved,
    dismissed,
    openBySurface,
    openBySeverity,
    openPoisonedCount,
  };
}

export function serializeProjectOptimizationRun(
  row: ProjectOptimizationRunRow,
  pendingToolApproval: PendingSandboxToolApproval | null = null,
): ProjectOptimizationRunView {
  const gateReport =
    row.gateReportJson && typeof row.gateReportJson === 'object'
      ? stripEphemeralGateFields(row.gateReportJson as Record<string, unknown>)
      : {};
  const gate1 =
    gateReport.gate1Diff && typeof gateReport.gate1Diff === 'object'
      ? (gateReport.gate1Diff as { touchedFiles?: unknown })
      : null;
  const snapshotFiles = Array.isArray(gateReport.diffSnapshot)
    ? (gateReport.diffSnapshot as Array<{ path?: unknown }>)
        .map((f) => (typeof f?.path === 'string' ? f.path.trim() : ''))
        .filter(Boolean)
    : [];
  const rawTouched = Array.isArray(gate1?.touchedFiles)
    ? (gate1!.touchedFiles as unknown[]).filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : snapshotFiles;
  const touchedFiles = Array.from(new Set(rawTouched.map((p) => p.replace(/\\/g, '/').trim()))).slice(0, 20);
  const rawAiSummary = typeof gateReport.aiSummary === 'string' ? gateReport.aiSummary : '';
  const cleanedAiSummary = rawAiSummary ? stripStructuredFindingsTags(rawAiSummary) : '';
  const resolvedFindingIds = Array.isArray(gateReport.resolvedFindingIds)
    ? (gateReport.resolvedFindingIds as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const discoveredFindingsCount =
    typeof gateReport.discoveredFindingsCount === 'number' && Number.isFinite(gateReport.discoveredFindingsCount)
      ? gateReport.discoveredFindingsCount
      : 0;
  const runKind: 'sandbox_repair' | 'broad_discovery' =
    gateReport.runKind === 'broad_discovery' || row.auditDimension === BROAD_DISCOVERY_DIMENSION
      ? 'broad_discovery'
      : 'sandbox_repair';
  const rawStages = Array.isArray(row.stagesJson)
    ? (row.stagesJson as OptimizationStageRecord[])
    : [];
  const rawBaseline =
    gateReport.baselineSync && typeof gateReport.baselineSync === 'object'
      ? (gateReport.baselineSync as OptimizationBaselineSyncInfo)
      : null;
  const planSpecObj =
    gateReport.planSpec && typeof gateReport.planSpec === 'object'
      ? (gateReport.planSpec as { changeKind?: unknown })
      : null;
  const rawChangeKind =
    typeof planSpecObj?.changeKind === 'string' &&
    ['ui_ux', 'arch_consolidation', 'bug_boundary', 'test_gap'].includes(planSpecObj.changeKind)
      ? (planSpecObj.changeKind as OptimizationChangeKind)
      : null;
  const microSpecCard = parseFeatureMicroSpecCard(gateReport.activeMicroSpecCard);
  const epicSliceReceipts = Array.isArray(gateReport.epicSliceReceipts)
    ? (gateReport.epicSliceReceipts as EpicSliceExecutionReceipt[])
    : [];
  const totalEpicSlices =
    epicSliceReceipts.length >= 2
      ? epicSliceReceipts.length
      : Array.isArray(
            (gateReport.planSpec as { epicSlices?: unknown[] } | undefined)?.epicSlices,
          ) &&
          ((gateReport.planSpec as { epicSlices: unknown[] }).epicSlices?.length ?? 0) >= 2
        ? (gateReport.planSpec as { epicSlices: unknown[] }).epicSlices.length
        : null;
  const activeEpicSliceIndex =
    totalEpicSlices !== null && typeof gateReport.activeEpicSliceIndex === 'number'
      ? gateReport.activeEpicSliceIndex
      : null;
  const rawMegaBatch =
    gateReport.megaBatch &&
    typeof gateReport.megaBatch === 'object' &&
    (gateReport.megaBatch as { enabled?: unknown }).enabled === true
      ? (gateReport.megaBatch as MegaBatchContext)
      : null;
  const megaBatchShards = Array.isArray(gateReport.megaBatchShards)
    ? (gateReport.megaBatchShards as MegaBatchShardReceipt[])
    : [];

  return {
    id: row.id,
    projectId: row.projectId,
    hostId: row.hostId ?? null,
    candidateTaskId: row.candidateTaskId ?? null,
    sessionId: row.sessionId ?? null,
    auditDimension: row.auditDimension,
    featureNodeKey: row.featureNodeKey ?? null,
    featureNodeTitle: row.featureNodeTitle ?? null,
    pipelineStage: (
      [
        'scanning',
        'planning',
        'implementing',
        'reviewing',
        'testing',
        'verifying',
        'feedback',
        'settled',
      ].includes(row.pipelineStage)
        ? row.pipelineStage
        : 'scanning'
    ) as OptimizationPipelineStage,
    reworkRound: row.reworkRound ?? 0,
    stages: rawStages,
    baselineSync: rawBaseline,
    changeKind: rawChangeKind,
    microSpecCard,
    branchName: row.branchName ?? null,
    worktreePath: row.worktreePath ?? null,
    harness: row.harness,
    channelId: row.channelId ?? null,
    model: row.model,
    usedFallback: Boolean(row.usedFallback),
    status: row.status,
    disposalPolicy:
      row.disposalPolicy === 'review_card' ? 'review_card' : 'auto_merge_low_risk',
    runKind,
    touchedFilesCount: row.touchedFilesCount ?? touchedFiles.length,
    additions: row.additions ?? 0,
    deletions: row.deletions ?? 0,
    gateReport,
    summary: row.summary || '',
    aiSummary: cleanedAiSummary || null,
    touchedFiles,
    moduleTags: classifyOptimizationModuleTags(touchedFiles),
    resolvedFindingIds,
    discoveredFindingsCount,
    ...(activeEpicSliceIndex !== null ? { activeEpicSliceIndex } : {}),
    ...(totalEpicSlices !== null ? { totalEpicSlices } : {}),
    ...(epicSliceReceipts.length >= 2 ? { epicSliceReceipts } : {}),
    ...(rawMegaBatch ? { megaBatch: rawMegaBatch } : {}),
    ...(megaBatchShards.length > 0 ? { megaBatchShards } : {}),
    pendingToolApproval,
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

function readDiffBaseline(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Object.values(value).every((hash) => typeof hash === 'string' && /^[a-f0-9]{16}$/.test(hash))) {
    return null;
  }
  return value as Record<string, string>;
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
  { prefix: 'apps/cloud/src/workflows/', suite: 'test/workflow-studio-boundaries.test.ts' },
  { prefix: 'apps/cloud/src/quotas/', suite: 'test/cross-harness-boundaries.test.ts' },
  { prefix: 'apps/cloud/src/approvals/', suite: 'test/codex-interactive-questions.test.ts' },
  { prefix: 'apps/cloud/src/automations/', suite: 'test/automation-watchdog.test.ts' },
  { prefix: 'apps/cloud/src/context/', suite: 'test/goal-and-authoritative-handoff.test.ts' },
  { prefix: 'apps/cloud/src/goals/', suite: 'test/goal-mode-v2.test.ts' },
  { prefix: 'apps/cloud/src/mcp/', suite: 'test/cross-session-acceptance.test.ts' },
  { prefix: 'apps/cloud/src/usage/', suite: 'test/token-usage-analytics.test.ts' },
  { prefix: 'apps/cloud/src/sessions/', suite: 'test/codex-session-lock-release.test.ts' },
  { prefix: 'apps/cloud/src/tasks/', suite: 'test/codex-session-lock-release.test.ts' },
  { prefix: 'apps/cloud/src/projects/', suite: 'test/host-explorer.test.ts' },
  { prefix: 'apps/cloud/src/models/', suite: 'test/models-and-transcript.test.ts' },
];

/**
 * Ordered from specific file/submodule prefixes to broader directory prefixes (first match wins per
 * touched file) so production component or CSS edits in `apps/web` run fast targeted Vitest suites
 * instead of degrading to full-package `pnpm --filter @cc-agent/web run test` in Gate 4.
 */
const WEB_MODULE_DEFAULT_TEST_SUITES: ReadonlyArray<{
  prefix: string;
  suites: ReadonlyArray<string>;
}> = [
  { prefix: 'apps/web/index.html', suites: ['src/lib/theme.test.tsx'] },
  { prefix: 'apps/web/src/styles/dharma-light.css', suites: ['src/components/dharma/DharmaTheme.test.tsx', 'src/components/layout/mobileResponsive.test.tsx'] },
  { prefix: 'apps/web/src/styles/timeline-typography.css', suites: ['src/components/ui/MarkdownContent.test.tsx'] },
  { prefix: 'apps/web/src/styles/', suites: ['src/lib/theme.test.tsx', 'src/components/layout/mobileResponsive.test.tsx'] },
  { prefix: 'apps/web/src/components/dharma/diamondSutraFullText', suites: ['src/components/dharma/diamondSutraFullText.test.ts'] },
  { prefix: 'apps/web/src/components/dharma/', suites: ['src/components/dharma/DharmaTheme.test.tsx'] },
  { prefix: 'apps/web/src/components/layout/', suites: ['src/components/layout/iconFirstUnified.test.tsx', 'src/components/layout/mobileResponsive.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/HostOfflineNotifications', suites: ['src/components/ui/HostOfflineNotifications.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/MarkdownContent', suites: ['src/components/ui/MarkdownContent.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/CodeHighlight', suites: ['src/components/ui/MarkdownContent.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/primitives', suites: ['src/components/ui/StudioSelect.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/IconFirst', suites: ['src/components/layout/iconFirstUnified.test.tsx'] },
  { prefix: 'apps/web/src/components/ui/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/approvals/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/automations/', suites: ['src/features/workbench/LearnAndResidentFeedback.test.tsx', 'src/features/workbench/WatchdogAndScheduleUI.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/board/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/channels/', suites: ['src/features/channels/modelChannels.test.tsx'] },
  { prefix: 'apps/web/src/features/modals/SettingsModal', suites: ['src/lib/theme.test.tsx', 'src/features/workbench/ComposerAndSettingsInteractions.test.tsx'] },
  { prefix: 'apps/web/src/features/modals/', suites: ['src/features/workbench/WebMobilePwaBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/plans/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/projects/', suites: ['src/features/projects/AddProjectAndMultiHost.test.tsx'] },
  { prefix: 'apps/web/src/features/pwa/', suites: ['src/components/layout/mobileResponsive.test.tsx'] },
  { prefix: 'apps/web/src/features/quotas/CodexQuotaInfoPopover', suites: ['src/features/quotas/CodexQuotaInfoPopover.test.tsx'] },
  { prefix: 'apps/web/src/features/quotas/', suites: ['src/features/quotas/SubscriptionQuotaDashboard.test.tsx'] },
  { prefix: 'apps/web/src/features/review/', suites: ['src/features/review/DiffReviewView.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/settings/', suites: ['src/features/settings/SettingsPage.test.tsx'] },
  { prefix: 'apps/web/src/features/tasks/', suites: ['src/features/workbench/WatchdogAndScheduleUI.test.tsx'] },
  { prefix: 'apps/web/src/features/timeline/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/usage/', suites: ['src/features/usage/UsageAnalyticsPage.test.tsx'] },
  { prefix: 'apps/web/src/features/workflows/', suites: ['src/features/workflows/WorkflowPage.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/composerTriggers', suites: ['src/features/workbench/composer/composerTriggers.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/composer/ContextUsageRing', suites: ['src/features/workbench/composer/contextUsage.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/composer/DockedQuestionTray', suites: ['src/features/workbench/composer/DockedQuestionTray.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/GoalHudPanel', suites: ['src/features/workbench/composer/GoalHudPanel.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/ModelPicker', suites: ['src/features/workbench/composer/ModelPicker.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/ModelTpsBadge', suites: ['src/features/workbench/composer/ModelTpsBadge.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/QueueTray', suites: ['src/features/workbench/QueueTrayStability.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/composer/stashStore', suites: ['src/features/workbench/composer/stashStore.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/composer/', suites: ['src/features/workbench/Composer.test.ts', 'src/features/workbench/ComposerAndSettingsInteractions.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/timeline/structuredTools', suites: ['src/features/workbench/timeline/structuredTools.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/timeline/timelineFormat', suites: ['src/features/workbench/timeline/timelineFormat.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/timeline/timelineModel', suites: ['src/features/workbench/timeline/timelineModel.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/timeline/', suites: ['src/features/workbench/timeline/historyPagination.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/Composer', suites: ['src/features/workbench/Composer.test.ts', 'src/features/workbench/ComposerAndSettingsInteractions.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/ConversationTimeline', suites: ['src/features/workbench/ConversationTimeline.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/RightInspectorDock', suites: ['src/features/workbench/RightInspectorDock.test.ts', 'src/features/workbench/RightInspectorDockPreview.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/SwitchPreflightUI', suites: ['src/features/workbench/SwitchPreflightUI.test.tsx'] },
  { prefix: 'apps/web/src/features/workbench/sessionGrouping', suites: ['src/features/workbench/sessionGrouping.test.ts'] },
  { prefix: 'apps/web/src/features/workbench/', suites: ['src/features/workbench/WebMobilePwaBoundaries.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/lib/mobileTouch', suites: ['src/lib/mobileAuditFixes.test.tsx'] },
  { prefix: 'apps/web/src/lib/modelTps', suites: ['src/lib/modelTps.test.ts'] },
  { prefix: 'apps/web/src/lib/useLiveModelTps', suites: ['src/lib/modelTps.test.ts'] },
  { prefix: 'apps/web/src/lib/quotaDisplay', suites: ['src/lib/quotaDisplay.test.ts'] },
  { prefix: 'apps/web/src/lib/theme', suites: ['src/lib/theme.test.tsx'] },
  { prefix: 'apps/web/src/lib/useModalFocus', suites: ['src/features/workbench/WebMobilePwaBoundaries.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/lib/useWorkspaceFocusCycle', suites: ['src/lib/useWorkspaceFocusCycle.test.ts'] },
  { prefix: 'apps/web/src/lib/ws', suites: ['src/lib/wsSupervisor.test.ts'] },
  { prefix: 'apps/web/src/lib/', suites: ['src/features/workbench/InteractionBoundaries.test.tsx'] },
  { prefix: 'apps/web/src/App.tsx', suites: ['src/features/workbench/SendAndArchiveRegression.test.tsx'] },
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
  extraNodeTestSuites: ReadonlyArray<string> = [],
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
    const explicitWebTests = Array.from(
      new Set(
        webTouched
          .filter((p) => /\.test\.tsx?$/i.test(p))
          .map((p) => p.slice('apps/web/'.length)),
      ),
    );
    if (explicitWebTests.length > 6) {
      pushUnique('pnpm --filter @cc-agent/web run test');
    } else {
      let targetWebSuites = explicitWebTests;
      if (targetWebSuites.length === 0) {
        const mapped = new Set<string>();
        let hasUnmappedRootConfig = false;
        for (const p of webTouched) {
          let matched = false;
          for (const rule of WEB_MODULE_DEFAULT_TEST_SUITES) {
            if (p.startsWith(rule.prefix)) {
              for (const s of rule.suites) mapped.add(s);
              matched = true;
              break;
            }
          }
          if (!matched && !p.startsWith('apps/web/src/')) {
            hasUnmappedRootConfig = true;
          }
        }
        if (!hasUnmappedRootConfig && mapped.size === 0 && webTouched.some((p) => p.startsWith('apps/web/src/'))) {
          mapped.add('src/features/workbench/InteractionBoundaries.test.tsx');
        }
        targetWebSuites = hasUnmappedRootConfig ? [] : Array.from(mapped);
      }
      if (targetWebSuites.length > 0 && targetWebSuites.length <= 6) {
        pushUnique(`pnpm --filter @cc-agent/web exec vitest run ${targetWebSuites.join(' ')}`);
      } else {
        pushUnique('pnpm --filter @cc-agent/web run test');
      }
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

  const hostTouched = normalizedPaths.filter((p) => p.startsWith('host/'));
  if (hostTouched.length > 0) {
    // Derive exact touched Go sub-packages and cap each `git.worktree.verify` invocation to
    // at most 4 packages with `-timeout 150s` so large multi-module Mega-Batches on Windows
    // never exceed the 240s Host verify / 255s RPC deadline while running cold `go test ./...`.
    // Single-segment `go -C host test ...` avoids `cd`/`&&` so cc-host VerifyWorktreeCommand
    // allowlists and executes it cleanly under both Windows `cmd /c` and POSIX `sh -c`.
    const touchedGoModuleRoot = hostTouched.some(
      (p) => p === 'host/go.mod' || p === 'host/go.sum',
    );
    const goPackageDirs = new Set<string>();
    for (const p of hostTouched) {
      const m = p.match(/^host\/(.+)\/[^/]+\.go$/);
      if (m && m[1]) {
        goPackageDirs.add(`./${m[1]}`);
      }
    }
    if (touchedGoModuleRoot || goPackageDirs.size === 0) {
      pushUnique('go -C host test -timeout 180s ./...');
    } else {
      const sortedPkgs = Array.from(goPackageDirs).sort();
      const MAX_GO_TEST_PACKAGES_PER_CMD = 4;
      for (let i = 0; i < sortedPkgs.length; i += MAX_GO_TEST_PACKAGES_PER_CMD) {
        const batch = sortedPkgs.slice(i, i + MAX_GO_TEST_PACKAGES_PER_CMD);
        pushUnique(`go -C host test -timeout 150s ${batch.join(' ')}`);
      }
    }
  }

  // Append node-scoped fast targeted test suites when not already covered
  if (derived.length === 0 && extraNodeTestSuites.length > 0) {
    for (const suiteCmd of extraNodeTestSuites.slice(0, 3)) {
      pushUnique(suiteCmd);
    }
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
export function sanitizeRoleExecutorsMap(raw: unknown): RoleExecutorOverrides {
  const rawRoles = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const roleExecutors: RoleExecutorOverrides = {};
  const validHarnesses = new Set<string>(HARNESS_KINDS);
  for (const role of OPTIMIZATION_AGENT_ROLES) {
    const entry = rawRoles[role];
    if (!entry || typeof entry !== 'object') continue;
    const slot = entry as Partial<ExecutorFallbackSlot> & { harness?: unknown };
    const model = typeof slot.model === 'string' ? slot.model.trim() : '';
    if (!model) continue;
    const rawHarness = typeof slot.harness === 'string' ? slot.harness.trim() : '';
    let recoveredChannelId: string | null = null;
    let strippedHarness = rawHarness;
    if (rawHarness.startsWith('channel:')) {
      recoveredChannelId = rawHarness.slice('channel:'.length).trim() || null;
      strippedHarness = '';
    } else if (rawHarness.startsWith('ch:')) {
      recoveredChannelId = rawHarness.slice('ch:'.length).trim() || null;
      strippedHarness = '';
    } else {
      strippedHarness = rawHarness.replace(/^(?::?builtin:|native:)+/, '');
    }
    const hadCorruptedPrefix = strippedHarness !== rawHarness;
    const cleanHarness: HarnessKind = validHarnesses.has(strippedHarness)
      ? (strippedHarness as HarnessKind)
      : 'codex';
    const channelId =
      (typeof slot.channelId === 'string' && slot.channelId.trim()
        ? slot.channelId.trim()
        : null) ?? recoveredChannelId;
    if (hadCorruptedPrefix && !channelId && cleanHarness !== 'codex' && model === 'gpt-6.2-sol') {
      continue;
    }
    roleExecutors[role] = {
      ...slot,
      hostId: channelId
        ? null
        : typeof slot.hostId === 'string' && slot.hostId.trim()
          ? slot.hostId.trim()
          : null,
      harness: cleanHarness,
      channelId,
      model,
      effort: typeof slot.effort === 'string' && slot.effort.trim() ? slot.effort.trim() : 'high',
    };
  }
  return roleExecutors;
}

export function parseBacklogDrainState(raw: unknown): BacklogDrainState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const validReasons = new Set([
    'completed',
    'manual_pause',
    'circuit_breaker',
    'review_backlog_cap',
    'host_offline_waiting',
  ]);
  const pausedReason =
    typeof r.pausedReason === 'string' && validReasons.has(r.pausedReason)
      ? (r.pausedReason as BacklogDrainState['pausedReason'])
      : null;
  const normExec = normalizeDrainModeAndConcurrency(
    r.mode === 'parallel' ? 'parallel' : 'serial',
    typeof r.maxConcurrency === 'number' ? r.maxConcurrency : undefined,
  );
  return {
    active: Boolean(r.active),
    mode: normExec.mode,
    maxConcurrency: normExec.maxConcurrency,
    batchSize: normalizeMegaBatchSize(typeof r.batchSize === 'number' ? r.batchSize : undefined),
    ...(typeof r.totalPlannedBatches === 'number' && Number.isFinite(r.totalPlannedBatches)
      ? { totalPlannedBatches: Math.max(0, Math.floor(r.totalPlannedBatches)) }
      : {}),
    ...(typeof r.currentBatchIndex === 'number' && Number.isFinite(r.currentBatchIndex)
      ? { currentBatchIndex: Math.max(0, Math.floor(r.currentBatchIndex)) }
      : {}),
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : null,
    startedBy: typeof r.startedBy === 'string' ? r.startedBy : null,
    initialEligibleCount:
      typeof r.initialEligibleCount === 'number' && Number.isFinite(r.initialEligibleCount)
        ? Math.max(0, Math.floor(r.initialEligibleCount))
        : 0,
    processedRunsCount:
      typeof r.processedRunsCount === 'number' && Number.isFinite(r.processedRunsCount)
        ? Math.max(0, Math.floor(r.processedRunsCount))
        : 0,
    resolvedCount:
      typeof r.resolvedCount === 'number' && Number.isFinite(r.resolvedCount)
        ? Math.max(0, Math.floor(r.resolvedCount))
        : 0,
    reviewReadyCount:
      typeof r.reviewReadyCount === 'number' && Number.isFinite(r.reviewReadyCount)
        ? Math.max(0, Math.floor(r.reviewReadyCount))
        : 0,
    consecutiveFailures:
      typeof r.consecutiveFailures === 'number' && Number.isFinite(r.consecutiveFailures)
        ? Math.max(0, Math.floor(r.consecutiveFailures))
        : 0,
    lastRunId: typeof r.lastRunId === 'string' ? r.lastRunId : null,
    lastEventAt: typeof r.lastEventAt === 'string' ? r.lastEventAt : null,
    pausedReason,
    pausedNote: typeof r.pausedNote === 'string' ? r.pausedNote : null,
  };
}

export class ProjectSelfOptimizationEngine {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService?: TaskService;
  private readonly sessionService: SessionService;
  private readonly approvalService?: ApprovalService;
  private readonly pushService?: PushService;
  private readonly bridge: ProjectOptimizerHostBridge;
  private readonly activeProjectLocks = new Set<string>();
  private readonly pendingStarts = new Map<string, Promise<ProjectOptimizationRunView>>();
  private readonly verifyingRunIds = new Set<string>();
  private readonly runTurnQueues = new Map<string, Promise<void>>();
  private readonly disposingRunIds = new Set<string>();
  private readonly drainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeDrainKicks = new Set<string>();
  private readonly projectMergeLocks = new Map<string, Promise<void>>();
  private readonly projectDrainStateLocks = new Map<string, Promise<void>>();
  private stopped = false;

  // Publish the promise before the first DB read. Scheduled and manual launches share
  // this flight through reconciliation, host handshake, insertion and failure cleanup.
  private startOnce(projectId: string, launch: () => Promise<ProjectOptimizationRunView>) {
    const pending = this.pendingStarts.get(projectId);
    if (pending) return pending;
    const start = Promise.resolve()
      .then(launch)
      .finally(() => {
        this.pendingStarts.delete(projectId);
      });
    this.pendingStarts.set(projectId, start);
    return start;
  }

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
    // Proactively reconcile orphaned `running`/`verifying` runs after Cloud startup and whenever
    // a host reconnects, instead of waiting for the next panel fetch/timer tick.
    if (typeof this.hub.onHostOnline === 'function') {
      this.hub.onHostOnline(() => {
        void this.reconcileStaleRuns().catch(() => {});
      });
      void Promise.resolve()
        .then(() => this.reconcileStaleRuns())
        .catch(() => {});
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.drainTimers.values()) {
      clearTimeout(timer);
    }
    this.drainTimers.clear();
  }

  /**
   * Serializes all git merge operations into a project's main branch so concurrent
   * parallel worktree sandboxes never collide on `.git/index.lock` during merge settlement.
   */
  private async withProjectMergeLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.projectMergeLocks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.projectMergeLocks.set(projectId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.projectMergeLocks.get(projectId) === chained) {
        this.projectMergeLocks.delete(projectId);
      }
    }
  }

  private clearDrainTimer(projectId: string): void {
    const existing = this.drainTimers.get(projectId);
    if (existing) {
      clearTimeout(existing);
      this.drainTimers.delete(projectId);
    }
  }

  private scheduleDrainKick(projectId: string, trigger: string, delayMs?: number): void {
    if (this.stopped) return;
    this.clearDrainTimer(projectId);
    const waitMs =
      typeof delayMs === 'number'
        ? Math.max(20, delayMs)
        : process.env.VITEST
          ? 120
          : 3_000;
    const timer = setTimeout(() => {
      this.drainTimers.delete(projectId);
      if (this.stopped) return;
      void this.kickBacklogDrain(projectId, trigger).catch(() => {});
    }, waitMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.drainTimers.set(projectId, timer);
  }

  private async readDrainState(projectId: string): Promise<BacklogDrainState | null> {
    const [row] = await this.db
      .select({ backlogDrainStateJson: projectOptimizationConfigs.backlogDrainStateJson })
      .from(projectOptimizationConfigs)
      .where(eq(projectOptimizationConfigs.projectId, projectId))
      .limit(1);
    return parseBacklogDrainState(row?.backlogDrainStateJson);
  }

  private async writeDrainState(
    projectId: string,
    state: BacklogDrainState | null,
  ): Promise<BacklogDrainState | null> {
    await this.db
      .update(projectOptimizationConfigs)
      .set({
        backlogDrainStateJson: (state ? sanitizePgValue(state) : null) as BacklogDrainState | null,
        updatedAt: new Date(),
      })
      .where(eq(projectOptimizationConfigs.projectId, projectId));
    return state;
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

  /**
   * Releases ONLY a single parallel worker session inside a shared worktree so sibling
   * in-worktree Implementer workers continue editing disjoint files uninterrupted.
   */
  private async releaseSingleCandidateSession(
    task: Pick<TaskRow, 'id' | 'hostId'>,
    sessionId: string | undefined,
    reason: string,
  ): Promise<void> {
    if (!sessionId) return;
    const hostOnline = this.hub.isHostOnline(task.hostId);
    const supportsClose =
      hostOnline && this.hub.hasHostCapability(task.hostId, 'session.release_lock');
    if (supportsClose) {
      // CRITICAL: omit `taskId` when targeting a single parallel worker session so Host's
      // `CloseSessionByCommand` can never fall back to closing sibling workers sharing `task.id`
      // if `sessionId` was already torn down by an earlier timeout/exit event.
      await this.hub
        .requestHost(
          task.hostId,
          createWSFrame<SessionCloseCommand>('session.close', {
            sessionId,
            reason,
          }),
          8_000,
        )
        .catch(() => {});
    } else if (hostOnline) {
      await this.hub
        .requestHost(
          task.hostId,
          createWSFrame<SessionInterruptCommand>('session.interrupt', {
            sessionId,
            taskId: task.id,
          }),
          4_000,
        )
        .catch(() => {});
    }
    const [existingSes] = await this.db
      .select({ id: sessions.id, status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1)
      .catch(() => []);
    if (existingSes) {
      const isTerminal =
        existingSes.status === 'failed' ||
        existingSes.status === 'interrupted' ||
        existingSes.status === 'completed' ||
        existingSes.status === 'released';
      await this.db
        .update(sessions)
        .set({
          status: isTerminal ? existingSes.status : 'released',
          endedAt: new Date(),
        })
        .where(eq(sessions.id, sessionId))
        .catch(() => {});
    }
  }

  /**
   * Discards a candidate worktree task using the `finishTask` cleanup receipt.
   * Only writes `cancelled` when cleanup succeeds; otherwise keeps the task out of the
   * cancelled state, marks it failed and persists the cleanup diagnostics for operators.
   */
  private async discardCandidateTaskForCleanup(
    task: TaskRow,
    reasonTag: string,
  ): Promise<{ ok: boolean; error: string | null }> {
    const now = new Date();
    let cleanupError: string | null = null;
    if (this.taskService && task.mode === 'worktree') {
      try {
        const finishRes = await this.taskService.finishTask(
          task,
          'discard',
          undefined,
          'system:project-optimizer',
        );
        if (finishRes && finishRes.ok === false) {
          cleanupError = 'TaskService.finishTask returned ok=false';
        } else if (finishRes?.result?.cleaned === false) {
          cleanupError = 'Host did not confirm worktree cleanup (cleaned=false)';
        }
      } catch (err) {
        cleanupError = err instanceof Error ? err.message : String(err);
      }
    }

    if (cleanupError) {
      const prevSourceRef =
        task.sourceRefJson && typeof task.sourceRefJson === 'object'
          ? (task.sourceRefJson as Record<string, unknown>)
          : {};
      await this.db
        .update(tasks)
        .set({
          status: 'failed',
          sourceRefJson: sanitizePgValue({
            ...prevSourceRef,
            cleanupFailed: true,
            cleanupFailureTag: reasonTag,
            cleanupError: cleanupError.slice(0, 300),
            cleanupFailedAt: now.toISOString(),
          }) as Record<string, unknown>,
          updatedAt: now,
        })
        .where(eq(tasks.id, task.id))
        .catch(() => {});
      return { ok: false, error: cleanupError };
    }

    await this.db
      .update(tasks)
      .set({ status: 'cancelled', updatedAt: now })
      .where(eq(tasks.id, task.id))
      .catch(() => {});
    return { ok: true, error: null };
  }

  private serializeConfig(
    row: ProjectOptimizationConfigRow,
    project: ProjectRow,
  ): ProjectOptimizationConfigView {
    const roleExecutors = sanitizeRoleExecutorsMap(row.roleExecutorsJson);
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
      uiDisposalPolicy:
        row.uiDisposalPolicy === 'auto_merge_low_risk' ? 'auto_merge_low_risk' : 'review_card',
      pipelineMode:
        row.pipelineMode === 'legacy_single_agent' ? 'legacy_single_agent' : 'multi_agent_6role',
      syncRemoteBeforeRun: row.syncRemoteBeforeRun ?? true,
      primaryExecutor:
        row.primaryExecutorJson && typeof row.primaryExecutorJson === 'object'
          ? (row.primaryExecutorJson as ExecutorFallbackSlot)
          : null,
      fallbackExecutors: Array.isArray(row.fallbackExecutorsJson)
        ? (row.fallbackExecutorsJson as ExecutorFallbackSlot[])
        : [],
      roleExecutors,
      autoPoolFallbackEnabled: row.autoPoolFallbackEnabled ?? true,
      verifyCommands: Array.isArray(row.verifyCommandsJson)
        ? (row.verifyCommandsJson as string[])
        : [],
      invariants: parseInvariants(row.invariantsJson),
      hotspotSummary: parseHotspots(row.hotspotSummaryJson),
      failureBlacklistCount: Array.isArray(row.failureBlacklistJson)
        ? row.failureBlacklistJson.length
        : 0,
      backlogDrainState: parseBacklogDrainState(row.backlogDrainStateJson),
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
      uiDisposalPolicy?: ProjectDisposalPolicy;
      pipelineMode?: ProjectPipelineMode;
      syncRemoteBeforeRun?: boolean;
      primaryExecutor?: ExecutorFallbackSlot | null;
      fallbackExecutors?: ExecutorFallbackSlot[];
      roleExecutors?: RoleExecutorOverrides;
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
      forbiddenPatterns: isCcAgent ? [...CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS] : [],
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
          uiDisposalPolicy: opts?.uiDisposalPolicy ?? 'review_card',
          pipelineMode: opts?.pipelineMode ?? 'multi_agent_6role',
          syncRemoteBeforeRun: opts?.syncRemoteBeforeRun ?? true,
          primaryExecutorJson: primaryExecutor
            ? (sanitizePgValue(primaryExecutor) as ExecutorFallbackSlot)
            : null,
          fallbackExecutorsJson: sanitizePgValue(opts?.fallbackExecutors ?? []) as ExecutorFallbackSlot[],
          roleExecutorsJson: sanitizePgValue(
            sanitizeRoleExecutorsMap(opts?.roleExecutors),
          ) as RoleExecutorOverrides,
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
      const existingPrimary = (existing.primaryExecutorJson as ExecutorFallbackSlot | null) ?? null;
      const existingPrimaryKey = existingPrimary?.model?.trim()
        ? rotationSlotExactKey(existingPrimary, project.hostId)
        : null;
      const nextPrimaryKey =
        opts?.primaryExecutor && opts.primaryExecutor.model?.trim()
          ? rotationSlotExactKey(opts.primaryExecutor, project.hostId)
          : null;
      const primaryExecutorChanged =
        opts?.primaryExecutor !== undefined && existingPrimaryKey !== nextPrimaryKey;
      let resolvedFallbacksToWrite: ExecutorFallbackSlot[] | undefined;
      if (opts?.fallbackExecutors !== undefined) {
        resolvedFallbacksToWrite = pruneFallbackSlotsMatchingPrimary(
          project.hostId,
          null,
          opts.fallbackExecutors,
        ).cleaned;
      } else if (primaryExecutorChanged && opts?.primaryExecutor) {
        const currentFallbacks = Array.isArray(existing.fallbackExecutorsJson)
          ? (existing.fallbackExecutorsJson as ExecutorFallbackSlot[])
          : [];
        const pruned = pruneFallbackSlotsMatchingPrimary(
          project.hostId,
          opts.primaryExecutor,
          currentFallbacks,
        );
        if (pruned.removedCount > 0) {
          resolvedFallbacksToWrite = pruned.cleaned;
        }
      }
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
          ...(opts?.uiDisposalPolicy ? { uiDisposalPolicy: opts.uiDisposalPolicy } : {}),
          ...(opts?.pipelineMode ? { pipelineMode: opts.pipelineMode } : {}),
          ...(typeof opts?.syncRemoteBeforeRun === 'boolean'
            ? { syncRemoteBeforeRun: opts.syncRemoteBeforeRun }
            : {}),
          ...(primaryExecutor !== undefined
            ? {
                primaryExecutorJson: primaryExecutor
                  ? (sanitizePgValue(primaryExecutor) as ExecutorFallbackSlot)
                  : null,
              }
            : {}),
          ...(resolvedFallbacksToWrite !== undefined
            ? {
                fallbackExecutorsJson: sanitizePgValue(resolvedFallbacksToWrite) as ExecutorFallbackSlot[],
              }
            : {}),
          ...(opts?.roleExecutors !== undefined
            ? {
                roleExecutorsJson: sanitizePgValue(
                  sanitizeRoleExecutorsMap(opts.roleExecutors),
                ) as RoleExecutorOverrides,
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
   * while rescuing completed (`idle` / `released` / `completed`) turns into the 4-Gate verifier.
   */
  private async reconcileOrphanedInProgressFindings(projectId?: string): Promise<number> {
    if (projectId && this.activeProjectLocks.has(projectId)) return 0;

    let inProgressRows: Array<typeof projectOptimizationFindings.$inferSelect>;
    if (projectId) {
      const [proj] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!proj) return 0;
      const repoKey = canonicalProjectRepoKey(proj);
      inProgressRows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
            eq(projectOptimizationFindings.status, 'in_progress'),
          ),
        )
        .limit(500);
    } else {
      inProgressRows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(eq(projectOptimizationFindings.status, 'in_progress'))
        .limit(500);
    }
    if (inProgressRows.length === 0) return 0;

    const claimedRunIds = Array.from(
      new Set(
        inProgressRows
          .map((r) => r.claimedRunId?.trim() || '')
          .filter((id) => id.length > 0),
      ),
    );
    const runRows =
      claimedRunIds.length > 0
        ? await this.db
            .select({
              id: projectOptimizationRuns.id,
              status: projectOptimizationRuns.status,
              mergedCommitSha: projectOptimizationRuns.mergedCommitSha,
              gateReportJson: projectOptimizationRuns.gateReportJson,
            })
            .from(projectOptimizationRuns)
            .where(inArray(projectOptimizationRuns.id, claimedRunIds))
        : [];
    const runById = new Map(runRows.map((r) => [r.id, r]));

    const nowMs = Date.now();
    const mergedRunsToResolve = new Map<
      string,
      { mergedCommitSha: string | null; gateReportJson: unknown }
    >();
    const orphanedToRelease: Array<{ id: string; attemptCount: number | null }> = [];

    for (const row of inProgressRows) {
      if (this.activeProjectLocks.has(row.projectId)) continue;
      const runId = row.claimedRunId?.trim() || '';
      if (runId && (this.verifyingRunIds.has(runId) || this.disposingRunIds.has(runId))) {
        continue;
      }
      const run = runId ? runById.get(runId) : undefined;
      if (run) {
        if (
          run.status === 'running' ||
          run.status === 'verifying' ||
          run.status === 'review_ready'
        ) {
          continue;
        }
        if (run.status === 'auto_merged' || run.status === 'merged_manual') {
          if (!mergedRunsToResolve.has(run.id)) {
            mergedRunsToResolve.set(run.id, {
              mergedCommitSha: run.mergedCommitSha ?? null,
              gateReportJson: run.gateReportJson,
            });
          }
          continue;
        }
        orphanedToRelease.push({ id: row.id, attemptCount: row.attemptCount });
      } else {
        // Guard against releasing an in-flight claim before `projectOptimizationRuns` insert finishes
        if (runId && this.activeProjectLocks.size > 0) {
          const updatedMs =
            row.updatedAt instanceof Date
              ? row.updatedAt.getTime()
              : Date.parse(String(row.updatedAt));
          if (Number.isFinite(updatedMs) && nowMs - updatedMs < 2 * 60_000) {
            continue;
          }
        }
        orphanedToRelease.push({ id: row.id, attemptCount: row.attemptCount });
      }
    }

    let reconciledCount = 0;
    for (const [mRunId, mRun] of mergedRunsToResolve.entries()) {
      const prevReport =
        mRun.gateReportJson && typeof mRun.gateReportJson === 'object'
          ? (mRun.gateReportJson as Record<string, unknown>)
          : {};
      const verifiedMeta =
        prevReport.verifiedDiffMeta && typeof prevReport.verifiedDiffMeta === 'object'
          ? (prevReport.verifiedDiffMeta as { touchedPaths?: unknown })
          : null;
      const gate1Obj =
        prevReport.gate1Diff && typeof prevReport.gate1Diff === 'object'
          ? (prevReport.gate1Diff as { touchedFiles?: unknown })
          : null;
      const mergedTouched = Array.isArray(verifiedMeta?.touchedPaths)
        ? (verifiedMeta!.touchedPaths as unknown[]).filter((x): x is string => typeof x === 'string')
        : Array.isArray(gate1Obj?.touchedFiles)
          ? (gate1Obj!.touchedFiles as unknown[]).filter((x): x is string => typeof x === 'string')
          : undefined;
      const resolvedIds = await this.resolveClaimedFindings(
        mRunId,
        mRun.mergedCommitSha,
        mergedTouched,
        collectExplicitResolvedFindingIds(prevReport),
      ).catch(() => []);
      reconciledCount += Math.max(1, resolvedIds.length);
    }

    if (orphanedToRelease.length > 0) {
      const now = new Date();
      const grouped = new Map<number, string[]>();
      for (const item of orphanedToRelease) {
        const nextCount = Math.max(0, (item.attemptCount ?? 1) - 1);
        const list = grouped.get(nextCount) ?? [];
        list.push(item.id);
        grouped.set(nextCount, list);
      }
      for (const [nextCount, ids] of grouped.entries()) {
        await this.db
          .update(projectOptimizationFindings)
          .set({
            status: 'open',
            claimedRunId: null,
            attemptCount: nextCount,
            lastError: '原认领运行已结束，问题已自动释放回待修池',
            updatedAt: now,
          })
          .where(inArray(projectOptimizationFindings.id, ids));
      }
      reconciledCount += orphanedToRelease.length;
    }

    return reconciledCount;
  }

  async reconcileStaleRuns(projectId?: string): Promise<number> {
    const orphanFindingsReconciled = await this.reconcileOrphanedInProgressFindings(projectId).catch(
      () => 0,
    );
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
      .limit(100);
    if (activeRuns.length === 0) return orphanFindingsReconciled;

    let reconciled = orphanFindingsReconciled;
    const nowMs = Date.now();
    for (const candidateRun of activeRuns) {
      if (this.verifyingRunIds.has(candidateRun.id) || this.activeProjectLocks.has(candidateRun.projectId)) {
        continue;
      }
      this.verifyingRunIds.add(candidateRun.id);
      let ownsLock = true;
      try {
        const [run] = await this.db
          .select()
          .from(projectOptimizationRuns)
          .where(eq(projectOptimizationRuns.id, candidateRun.id))
          .limit(1);
        if (!run || (run.status !== 'running' && run.status !== 'verifying')) {
          continue;
        }
        const createdMs =
          run.createdAt instanceof Date ? run.createdAt.getTime() : Date.parse(String(run.createdAt));
        const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;

        if (run.status === 'verifying') {
          const [candTask] = run.candidateTaskId
            ? await this.db
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, run.candidateTaskId))
                .limit(1)
            : [];
          if (!candTask || !run.candidateTaskId) {
            // Missing candidate task can never be verified; release claims / converge immediately
            // even while the host is offline so restarts never leak finding locks.
            await this.releaseClaimedFindings(
              run.id,
              '四重门禁验证因服务重启中断，问题已释放回待修池',
              { decrementAttemptCount: true },
            ).catch(() => {});
            const verifyingGateReport =
              run.gateReportJson && typeof run.gateReportJson === 'object'
                ? (run.gateReportJson as Record<string, unknown>)
                : {};
            await this.db
              .update(projectOptimizationRuns)
              .set({
                status: 'gate_failed',
                pipelineStage: 'settled',
                gateReportJson: sanitizePgValue(
                  stripEphemeralGateFields(verifyingGateReport),
                ) as Record<string, unknown>,
                summary: '四重门禁验证因服务重启中断，已自动释放巡检锁',
                completedAt: new Date(),
              })
              .where(eq(projectOptimizationRuns.id, run.id));
            await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
            await this.handleRunSettledForBacklogDrain(run.projectId, run.id).catch(() => {});
            reconciled++;
            continue;
          }
          // Wait for an offline host to reconnect within the 45m grace window before re-running
          // Gate 1–4 verification so a transient disconnect does not force an infra error.
          if (run.hostId && !this.hub.isHostOnline(run.hostId) && ageMs < 45 * 60_000) {
            continue;
          }
          await this.db
            .update(projectOptimizationRuns)
            .set({ status: 'running' })
            .where(eq(projectOptimizationRuns.id, run.id));
          this.verifyingRunIds.delete(candidateRun.id);
          ownsLock = false;
          void this.handleProjectOptimizerTurnSettled({
            taskId: run.candidateTaskId,
            sessionId: run.sessionId ?? undefined,
            status: 'idle',
          }).catch(() => {});
          reconciled++;
          continue;
        }

        // status === 'running'
        const gateReportObj =
          run.gateReportJson && typeof run.gateReportJson === 'object'
            ? (run.gateReportJson as Record<string, unknown>)
            : {};
        const isDiscoveryRun =
          gateReportObj.runKind === 'broad_discovery' ||
          run.auditDimension === BROAD_DISCOVERY_DIMENSION;
        const isMultiAgent = gateReportObj.pipelineMode === 'multi_agent_6role';
        const megaBatchObj =
          gateReportObj.megaBatch &&
          typeof gateReportObj.megaBatch === 'object' &&
          (gateReportObj.megaBatch as { enabled?: unknown }).enabled === true
            ? (gateReportObj.megaBatch as MegaBatchContext)
            : null;
        const rawMegaShardsReconcile = Array.isArray(gateReportObj.megaBatchShards)
          ? (gateReportObj.megaBatchShards as MegaBatchShardReceipt[])
          : [];
        const isMegaBatch = Boolean(megaBatchObj) || rawMegaShardsReconcile.length > 0;
        const timeouts = computePipelineTimeouts({
          isMultiAgent,
          isMegaBatch,
          shardCount: Math.max(rawMegaShardsReconcile.length, 1),
          inWorktreeConcurrency: megaBatchObj?.inWorktreeConcurrency,
          reworkRound: run.reworkRound ?? 0,
        });

        const runningMegaShardsReconcile =
          run.pipelineStage === 'implementing'
            ? rawMegaShardsReconcile.filter((s) => s.status === 'running' && Boolean(s.sessionId))
            : [];
        if (runningMegaShardsReconcile.length > 0 && run.candidateTaskId) {
          const workerSesIds = runningMegaShardsReconcile
            .map((s) => s.sessionId!)
            .filter(Boolean);
          const workerSesRows = await this.db
            .select({ id: sessions.id, status: sessions.status, startedAt: sessions.startedAt })
            .from(sessions)
            .where(inArray(sessions.id, workerSesIds));
          const workerRowById = new Map(workerSesRows.map((r) => [r.id, r]));
          const settledWorkers = workerSesRows.filter(
            (r) =>
              r.status === 'idle' ||
              r.status === 'released' ||
              r.status === 'completed' ||
              r.status === 'failed' ||
              r.status === 'interrupted' ||
              r.status === 'cancelled' ||
              r.status === 'stopped',
          );
          if (settledWorkers.length > 0) {
            this.verifyingRunIds.delete(candidateRun.id);
            ownsLock = false;
            const taskIdForSettle = run.candidateTaskId;
            // Drain ALL settled/interrupted parallel workers in a single reconcile tick
            // (serialized cleanly via runTurnQueues inside handleProjectOptimizerTurnSettled)
            // so a host reconnect interrupting 2-3 shards rescues every shard immediately.
            void (async () => {
              for (const sw of settledWorkers) {
                const okSettle =
                  sw.status === 'idle' ||
                  sw.status === 'released' ||
                  sw.status === 'completed';
                await this.handleProjectOptimizerTurnSettled({
                  taskId: taskIdForSettle,
                  sessionId: sw.id,
                  status: okSettle ? 'idle' : 'failed',
                }).catch(() => {});
              }
            })();
            reconciled += settledWorkers.length;
            continue;
          }
          // Per-worker activity-aware check inside the shared Mega-Batch worktree:
          // never nuke completed shards at the old 160m single-run cap; instead evaluate each
          // running worker's own elapsed time + heartbeat up to the scaled Mega-Batch ceiling.
          if (ageMs < timeouts.totalHardMs) {
            const hostOnline = !run.hostId || this.hub.isHostOnline(run.hostId);
            let stalledWorkerId: string | null = null;
            for (const shard of runningMegaShardsReconcile) {
              const sid = shard.sessionId!;
              const wRow = workerRowById.get(sid);
              const wStartMs =
                wRow?.startedAt instanceof Date
                  ? wRow.startedAt.getTime()
                  : wRow?.startedAt
                    ? Date.parse(String(wRow.startedAt))
                    : shard.startedAt
                      ? Date.parse(shard.startedAt)
                      : createdMs;
              const workerAgeMs = Number.isFinite(wStartMs) ? Math.max(0, nowMs - wStartMs) : 0;
              if (workerAgeMs >= timeouts.stageHardMs) {
                stalledWorkerId = sid;
                break;
              }
              if (workerAgeMs >= timeouts.stageSoftMs) {
                if (!hostOnline) {
                  stalledWorkerId = sid;
                  break;
                }
                const [latestEv] = await this.db
                  .select({ createdAt: hostEvents.createdAt })
                  .from(hostEvents)
                  .where(eq(hostEvents.sessionId, sid))
                  .orderBy(desc(hostEvents.createdAt))
                  .limit(1);
                const lastEvMs =
                  latestEv?.createdAt instanceof Date
                    ? latestEv.createdAt.getTime()
                    : latestEv?.createdAt
                      ? Date.parse(String(latestEv.createdAt))
                      : NaN;
                const hasRecentHeartbeat =
                  Number.isFinite(lastEvMs) &&
                  Math.max(0, nowMs - lastEvMs) < timeouts.heartbeatWindowMs;
                if (!hasRecentHeartbeat) {
                  stalledWorkerId = sid;
                  break;
                }
              }
            }
            if (stalledWorkerId) {
              if (run.hostId) {
                await this.releaseSingleCandidateSession(
                  { id: run.candidateTaskId, hostId: run.hostId },
                  stalledWorkerId,
                  'mega_shard_worker_timeout',
                ).catch(() => {});
              }
              await this.db
                .update(sessions)
                .set({ status: 'failed', endedAt: new Date() })
                .where(eq(sessions.id, stalledWorkerId))
                .catch(() => {});
              this.verifyingRunIds.delete(candidateRun.id);
              ownsLock = false;
              void this.handleProjectOptimizerTurnSettled({
                taskId: run.candidateTaskId,
                sessionId: stalledWorkerId,
                status: 'failed',
              }).catch(() => {});
              reconciled++;
              continue;
            }
            // All running shard workers are healthy within per-worker & Mega-Batch budgets
            continue;
          }
        }

        const [ses] = run.sessionId
          ? await this.db
              .select({ id: sessions.id, status: sessions.status, startedAt: sessions.startedAt })
              .from(sessions)
              .where(eq(sessions.id, run.sessionId))
              .limit(1)
          : run.candidateTaskId
            ? await this.db
                .select({ id: sessions.id, status: sessions.status, startedAt: sessions.startedAt })
                .from(sessions)
                .where(eq(sessions.taskId, run.candidateTaskId))
                .orderBy(desc(sessions.startedAt))
                .limit(1)
            : [];
        const [candidateTaskExists] = run.candidateTaskId
          ? await this.db
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, run.candidateTaskId))
              .limit(1)
          : [];
        const candidateTaskMissing = !run.candidateTaskId || !candidateTaskExists;

        // Activity-aware stage timeout calculation: for normal 6-role pipelines, 35m/60m per-stage
        // and 120m/160m total; for Single-Worktree Mega-Batches, scaled 45m/95m per-stage and
        // 240-480m total while the active stage on an online host emits recent host_events.
        const rawStages: OptimizationStageRecord[] = Array.isArray(run.stagesJson)
          ? (run.stagesJson as OptimizationStageRecord[])
          : [];
        const activeStageEntry = rawStages.find((s) => s.status === 'running') ?? null;
        const activeStageStartMs = activeStageEntry?.startedAt
          ? Date.parse(activeStageEntry.startedAt)
          : ses?.startedAt instanceof Date
            ? ses.startedAt.getTime()
            : ses?.startedAt
              ? Date.parse(String(ses.startedAt))
              : createdMs;
        const stageAgeMs = Number.isFinite(activeStageStartMs)
          ? Math.max(0, nowMs - activeStageStartMs)
          : ageMs;

        let timedOut = false;
        if (!isMultiAgent) {
          timedOut = ageMs >= timeouts.totalHardMs;
        } else if (
          stageAgeMs >= timeouts.stageHardMs ||
          ageMs >= timeouts.totalHardMs
        ) {
          timedOut = true;
        } else if (
          stageAgeMs >= timeouts.stageSoftMs ||
          ageMs >= timeouts.totalSoftMs
        ) {
          const canCheckHeartbeat =
            Boolean(ses?.id) &&
            ses?.status === 'running' &&
            (!run.hostId || this.hub.isHostOnline(run.hostId));
          if (canCheckHeartbeat && ses?.id) {
            const [latestEv] = await this.db
              .select({ createdAt: hostEvents.createdAt })
              .from(hostEvents)
              .where(eq(hostEvents.sessionId, ses.id))
              .orderBy(desc(hostEvents.createdAt))
              .limit(1);
            const lastEventMs =
              latestEv?.createdAt instanceof Date
                ? latestEv.createdAt.getTime()
                : latestEv?.createdAt
                  ? Date.parse(String(latestEv.createdAt))
                  : NaN;
            const hasRecentHeartbeat =
              Number.isFinite(lastEventMs) &&
              Math.max(0, nowMs - lastEventMs) < timeouts.heartbeatWindowMs;
            timedOut = !hasRecentHeartbeat;
          } else {
            timedOut = true;
          }
        }

        const sessionSettledOk =
          ses?.status === 'idle' || ses?.status === 'released' || ses?.status === 'completed';
        if (sessionSettledOk && run.candidateTaskId && !candidateTaskMissing) {
          if (!isDiscoveryRun && run.hostId && !this.hub.isHostOnline(run.hostId) && ageMs < 45 * 60_000) {
            continue;
          }
          this.verifyingRunIds.delete(candidateRun.id);
          ownsLock = false;
          if (isDiscoveryRun) {
            void this.handleBroadDiscoveryTurnSettled({
              taskId: run.candidateTaskId,
              sessionId: ses.id,
              status: 'idle',
            }).catch(() => {});
          } else {
            void this.handleProjectOptimizerTurnSettled({
              taskId: run.candidateTaskId,
              sessionId: ses.id,
              status: 'idle',
            }).catch(() => {});
          }
          reconciled++;
          continue;
        }

        // Route recent `failed` turns in online 6-role runs through the single stage state machine
        // so 1-time per-stage fallback retry runs cleanly without reconcileStaleRuns discarding the worktree!
        if (
          ses?.status === 'failed' &&
          !isDiscoveryRun &&
          isMultiAgent &&
          !timedOut &&
          !candidateTaskMissing &&
          run.candidateTaskId &&
          (!run.hostId || this.hub.isHostOnline(run.hostId))
        ) {
          this.verifyingRunIds.delete(candidateRun.id);
          ownsLock = false;
          void this.handleProjectOptimizerTurnSettled({
            taskId: run.candidateTaskId,
            sessionId: ses.id,
            status: 'failed',
          }).catch(() => {});
          reconciled++;
          continue;
        }

        const sessionDead =
          candidateTaskMissing ||
          !ses ||
          ses.status === 'interrupted' ||
          ses.status === 'failed' ||
          ses.status === 'cancelled' ||
          ses.status === 'stopped';
        if (!sessionDead && !timedOut) {
          continue;
        }

        let cleanupFailure: string | null = null;
        if (run.candidateTaskId) {
          const [candTask] = await this.db
            .select()
            .from(tasks)
            .where(eq(tasks.id, run.candidateTaskId))
            .limit(1);
          if (candTask) {
            await this.releaseCandidateSessions(candTask, 'optimizer_stale_reconcile');
            if (this.taskService && candTask.mode === 'worktree') {
              const cleanup = await this.discardCandidateTaskForCleanup(
                candTask,
                'optimizer_stale_reconcile',
              );
              if (!cleanup.ok) cleanupFailure = cleanup.error;
            } else {
              await this.db
                .update(tasks)
                .set({ status: 'cancelled', updatedAt: new Date() })
                .where(eq(tasks.id, candTask.id))
                .catch(() => {});
            }
          }
        }

        const softMin = Math.round(timeouts.stageSoftMs / 60_000);
        const hardMin = Math.round(timeouts.stageHardMs / 60_000);
        const totalHardMin = Math.round(timeouts.totalHardMs / 60_000);
        const abortReason = sessionDead
          ? `隔离沙箱会话异常中断（${ses?.status ?? 'missing'}），问题已释放回待修池（不计入失败次数）`
          : isMultiAgent
            ? `单阶段执行超过 ${softMin} 分钟且无近期活动（或达 ${hardMin} 分钟单阶段上限 / ${totalHardMin} 分钟总上限），已自动回收沙箱并释放问题${isMegaBatch ? '（不计入失败次数）' : ''}`
            : '隔离沙箱巡检超时未结束，问题已释放回待修池';
        if (!isDiscoveryRun) {
          await this.releaseClaimedFindings(run.id, abortReason, {
            decrementAttemptCount: sessionDead || isMegaBatch,
          }).catch(() => {});
        }

        const nowDate = new Date();
        const nowIso = nowDate.toISOString();
        let settledStages: OptimizationStageRecord[] = rawStages.map((s) => ({ ...s }));
        if (settledStages.length > 0) {
          for (const stage of rawStages) {
            if (stage.status === 'running') {
              const stStart = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
              const dur = Number.isFinite(stStart) ? Math.max(0, nowDate.getTime() - stStart) : null;
              settledStages = updatePipelineStage(settledStages, stage.role, {
                status: 'failed',
                verdict: sessionDead ? 'INTERRUPTED' : 'STAGE_TIMEOUT',
                summary: abortReason,
                completedAt: nowIso,
                durationMs: dur,
              });
            }
          }
          settledStages = settledStages.map((s) =>
            s.status === 'pending'
              ? {
                  ...s,
                  status: 'skipped' as const,
                  summary: '前置阶段中断，已跳过',
                }
              : s,
          );
        }

        const staleObservedDiff =
          gateReportObj.lastObservedDiffCounts &&
          typeof gateReportObj.lastObservedDiffCounts === 'object'
            ? (gateReportObj.lastObservedDiffCounts as {
                touchedFilesCount?: number;
                additions?: number;
                deletions?: number;
              })
            : null;
        const staleTouchedFiles = Math.max(
          run.touchedFilesCount ?? 0,
          Number(staleObservedDiff?.touchedFilesCount ?? 0) || 0,
        );
        const staleAdditions = Math.max(
          run.additions ?? 0,
          Number(staleObservedDiff?.additions ?? 0) || 0,
        );
        const staleDeletions = Math.max(
          run.deletions ?? 0,
          Number(staleObservedDiff?.deletions ?? 0) || 0,
        );

        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            touchedFilesCount: staleTouchedFiles,
            additions: staleAdditions,
            deletions: staleDeletions,
            ...(settledStages.length > 0
              ? { stagesJson: sanitizePgValue(settledStages) as OptimizationStageRecord[] }
              : {}),
            summary: `${
              isDiscoveryRun
                ? sessionDead
                  ? `全仓深度扫描会话异常中断（${ses?.status ?? 'missing'}），已保留既有问题池并释放锁`
                  : '全仓深度扫描超时未结束，已保留既有问题池并释放锁'
                : sessionDead
                  ? `隔离沙箱会话因宿主机或云端重启中断（${ses?.status ?? 'missing'}），已自动回收并释放巡检锁`
                  : isMultiAgent
                    ? '6 角色流水线单阶段超时未结束，已自动回收沙箱并释放巡检锁'
                    : '隔离沙箱巡检超时未结束，已自动回收并释放巡检锁'
            }${cleanupFailure ? `；沙箱回收失败（${cleanupFailure.slice(0, 160)}），任务未标记取消并已保留诊断` : ''}`,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...gateReportObj,
                interrupted: true,
                sessionStatus: ses?.status ?? 'missing',
                ...(cleanupFailure
                  ? {
                      cleanupFailure: {
                        at: nowDate.toISOString(),
                        error: cleanupFailure.slice(0, 300),
                      },
                    }
                  : {}),
              }),
            ) as Record<string, unknown>,
            completedAt: nowDate,
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        if (run.featureNodeKey) {
          await this.restoreFeatureNodeAfterAbort(run.projectId, run.featureNodeKey, undefined, {
            applyFailureBackoff: true,
          }).catch(() => {});
        }
        await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
        await this.handleRunSettledForBacklogDrain(run.projectId, run.id).catch(() => {});
        reconciled++;
      } finally {
        if (ownsLock) {
          this.verifyingRunIds.delete(candidateRun.id);
        }
      }
    }
    return reconciled;
  }

  private async loadPendingToolApprovalsForRuns(
    runs: ReadonlyArray<ProjectOptimizationRunRow>,
  ): Promise<Map<string, PendingSandboxToolApproval>> {
    const activeTaskIds = Array.from(
      new Set(
        runs
          .filter(
            (r) =>
              (r.status === 'running' || r.status === 'verifying') &&
              typeof r.candidateTaskId === 'string' &&
              r.candidateTaskId.trim().length > 0,
          )
          .map((r) => r.candidateTaskId!),
      ),
    );
    const map = new Map<string, PendingSandboxToolApproval>();
    if (activeTaskIds.length === 0) return map;

    const pendingRows = await this.db
      .select()
      .from(approvals)
      .where(
        and(
          inArray(approvals.taskId, activeTaskIds),
          eq(approvals.status, 'pending'),
          ne(approvals.category, 'optimization_review'),
        ),
      )
      .orderBy(desc(approvals.requestedAt));

    for (const row of pendingRows) {
      if (map.has(row.taskId)) continue;
      map.set(row.taskId, {
        approvalId: row.id,
        title: row.title || '沙箱工具权限审批',
        commandText: row.commandText || row.filePath || '',
        category: row.category || 'tool_permission',
        taskId: row.taskId,
        createdAt:
          row.requestedAt instanceof Date ? row.requestedAt.toISOString() : String(row.requestedAt),
      });
    }
    return map;
  }

  async ensureFeatureTree(
    projectId: string,
    opts?: { forceResync?: boolean; refreshSignals?: boolean },
  ): Promise<ProjectFeatureTreeView> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }

    const repoKey = canonicalProjectRepoKey(project);
    const existingRows = await this.db
      .select()
      .from(projectFeatureNodes)
      .where(eq(projectFeatureNodes.projectId, project.id))
      .orderBy(asc(projectFeatureNodes.domainOrder), asc(projectFeatureNodes.nodeOrder));

    const now = new Date();
    const mergeVerifiedSpecMeta = (
      existingRaw: unknown,
      freshSpec: FeatureMicroSpecCard | null | undefined,
    ): Record<string, unknown> => {
      if (!freshSpec) {
        return existingRaw && typeof existingRaw === 'object'
          ? (existingRaw as Record<string, unknown>)
          : {};
      }
      const prev = parseFeatureMicroSpecCard(existingRaw);
      return sanitizePgValue({
        ...freshSpec,
        ...(prev?.verifiedAt ? { verifiedAt: prev.verifiedAt } : {}),
        ...(prev?.lastVerifiedRunId ? { lastVerifiedRunId: prev.lastVerifiedRunId } : {}),
      }) as unknown as Record<string, unknown>;
    };

    if (isCcAgentRepo(project)) {
      const existingByKey = new Map(existingRows.map((r) => [r.nodeKey, r]));
      const missingRows = CC_AGENT_BUILTIN_ALL_FEATURE_NODES.filter(
        (def) => !existingByKey.has(def.nodeKey),
      ).map((def) => ({
        id: computeFeatureNodeRowId(project.id, def.nodeKey),
        projectId: project.id,
        canonicalRepoKey: repoKey,
        nodeKey: def.nodeKey,
        parentNodeKey: def.parentNodeKey ?? null,
        depth: def.depth ?? 2,
        domainKey: def.domainKey,
        domainTitle: def.domainTitle,
        domainOrder: def.domainOrder,
        nodeOrder: def.nodeOrder,
        title: def.title,
        description: def.description,
        sourceKind: 'builtin' as const,
        defaultTrack: def.defaultTrack,
        webPathsJson: sanitizePgValue(def.webPaths) as string[],
        cloudPathsJson: sanitizePgValue(def.cloudPaths) as string[],
        hostPathsJson: sanitizePgValue(def.hostPaths) as string[],
        testSuitesJson: sanitizePgValue(def.testSuites) as string[],
        userScenariosJson: sanitizePgValue(def.userScenarios) as string[],
        microSpecJson: def.microSpec
          ? (sanitizePgValue(def.microSpec) as unknown as Record<string, unknown>)
          : {},
        healthStatus: 'unscanned' as const,
        healthScore: 100,
        createdAt: now,
        updatedAt: now,
      }));
      if (missingRows.length > 0) {
        await this.db
          .insert(projectFeatureNodes)
          .values(missingRows)
          .onConflictDoNothing();
      }
      for (const def of CC_AGENT_BUILTIN_ALL_FEATURE_NODES) {
        const cur = existingByKey.get(def.nodeKey);
        if (!cur) continue;
        const mergedSpec = mergeVerifiedSpecMeta(cur.microSpecJson, def.microSpec);
        const pathsDrifted =
          (cur.parentNodeKey ?? null) !== (def.parentNodeKey ?? null) ||
          (cur.depth ?? 2) !== (def.depth ?? 2) ||
          cur.defaultTrack !== def.defaultTrack ||
          JSON.stringify(cur.webPathsJson ?? []) !== JSON.stringify(def.webPaths) ||
          JSON.stringify(cur.cloudPathsJson ?? []) !== JSON.stringify(def.cloudPaths) ||
          JSON.stringify(cur.hostPathsJson ?? []) !== JSON.stringify(def.hostPaths) ||
          JSON.stringify(cur.testSuitesJson ?? []) !== JSON.stringify(def.testSuites) ||
          (Boolean(def.microSpec) &&
            JSON.stringify(cur.microSpecJson ?? {}) !== JSON.stringify(mergedSpec));
        if (!opts?.forceResync && !pathsDrifted) continue;
        await this.db
          .update(projectFeatureNodes)
          .set({
            canonicalRepoKey: repoKey,
            parentNodeKey: def.parentNodeKey ?? null,
            depth: def.depth ?? 2,
            domainKey: def.domainKey,
            domainTitle: def.domainTitle,
            domainOrder: def.domainOrder,
            nodeOrder: def.nodeOrder,
            title: def.title,
            description: def.description,
            defaultTrack: def.defaultTrack,
            webPathsJson: sanitizePgValue(def.webPaths) as string[],
            cloudPathsJson: sanitizePgValue(def.cloudPaths) as string[],
            hostPathsJson: sanitizePgValue(def.hostPaths) as string[],
            testSuitesJson: sanitizePgValue(def.testSuites) as string[],
            userScenariosJson: sanitizePgValue(def.userScenarios) as string[],
            microSpecJson: mergedSpec,
            updatedAt: now,
          })
          .where(eq(projectFeatureNodes.id, cur.id));
      }
    } else if (existingRows.length === 0 || opts?.forceResync) {
      let trackedFiles: string[] = [];
      if (opts?.forceResync && this.hub.isHostOnline(project.hostId)) {
        const listRes = await this.hub
          .requestHost<{ files?: Array<{ path?: string; name?: string; isDir?: boolean }> }>(
            project.hostId,
            createWSFrame('git.worktree.files', {
              worktreePath: project.repoPath,
            }),
            3_000,
          )
          .catch(() => null);
        if (listRes && Array.isArray(listRes.files)) {
          trackedFiles = listRes.files
            .map((f) => String(f?.path ?? f?.name ?? '').trim())
            .filter(Boolean);
        }
      }
      if (trackedFiles.length === 0) {
        const [cfgRow] = await this.db
          .select({ hotspotSummaryJson: projectOptimizationConfigs.hotspotSummaryJson })
          .from(projectOptimizationConfigs)
          .where(eq(projectOptimizationConfigs.projectId, project.id))
          .limit(1);
        const hs = parseHotspots(cfgRow?.hotspotSummaryJson);
        trackedFiles = [
          ...hs.topFiles.map((f) => f.path),
          ...hs.topDirectories.map((d) => `${d.path.replace(/\/+$/, '')}/index.ts`),
        ];
      }
      const defs = synthesizeThirdPartyFeatureNodes(project.name, trackedFiles);
      const existingByKey = new Map(existingRows.map((r) => [r.nodeKey, r]));
      const missingThirdParty = defs
        .filter((def) => !existingByKey.has(def.nodeKey))
        .map((def) => ({
          id: computeFeatureNodeRowId(project.id, def.nodeKey),
          projectId: project.id,
          canonicalRepoKey: repoKey,
          nodeKey: def.nodeKey,
          parentNodeKey: def.parentNodeKey ?? null,
          depth: def.depth ?? 2,
          domainKey: def.domainKey,
          domainTitle: def.domainTitle,
          domainOrder: def.domainOrder,
          nodeOrder: def.nodeOrder,
          title: def.title,
          description: def.description,
          sourceKind: 'synthesized' as const,
          defaultTrack: def.defaultTrack,
          webPathsJson: sanitizePgValue(def.webPaths) as string[],
          cloudPathsJson: sanitizePgValue(def.cloudPaths) as string[],
          hostPathsJson: sanitizePgValue(def.hostPaths) as string[],
          testSuitesJson: sanitizePgValue(def.testSuites) as string[],
          userScenariosJson: sanitizePgValue(def.userScenarios) as string[],
          microSpecJson: def.microSpec
            ? (sanitizePgValue(def.microSpec) as unknown as Record<string, unknown>)
            : {},
          healthStatus: 'unscanned' as const,
          healthScore: 100,
          createdAt: now,
          updatedAt: now,
        }));
      if (missingThirdParty.length > 0) {
        await this.db
          .insert(projectFeatureNodes)
          .values(missingThirdParty)
          .onConflictDoNothing();
      }
    }

    if (opts?.refreshSignals !== false) {
      await this.refreshFeatureNodeSignals(project.id, repoKey).catch(() => {});
    }

    const [freshRows, pendingReviewRows] = await Promise.all([
      this.db
        .select()
        .from(projectFeatureNodes)
        .where(eq(projectFeatureNodes.projectId, project.id))
        .orderBy(asc(projectFeatureNodes.domainOrder), asc(projectFeatureNodes.nodeOrder)),
      this.db
        .select({ featureNodeKey: projectOptimizationRuns.featureNodeKey })
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, project.id),
            eq(projectOptimizationRuns.status, 'review_ready'),
          ),
        ),
    ]);
    const pendingReviewNodeKeys = new Set(
      pendingReviewRows
        .map((r) => r.featureNodeKey)
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0),
    );
    return buildFeatureTreeView(project.id, freshRows, Date.now(), pendingReviewNodeKeys);
  }

  private async refreshFeatureNodeSignals(projectId: string, repoKey: string): Promise<void> {
    const rows = await this.db
      .select()
      .from(projectFeatureNodes)
      .where(eq(projectFeatureNodes.projectId, projectId));
    if (rows.length === 0) return;

    const views = rows.map((r) => serializeFeatureNodeRow(r));
    const [openFindings, activeRuns, recentEpisodes] = await Promise.all([
      this.db
        .select({
          id: projectOptimizationFindings.id,
          featureNodeKey: projectOptimizationFindings.featureNodeKey,
          filePathsJson: projectOptimizationFindings.filePathsJson,
        })
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
            eq(projectOptimizationFindings.status, 'open'),
            lt(projectOptimizationFindings.attemptCount, 3),
          ),
        ),
      this.db
        .select({
          id: projectOptimizationRuns.id,
          featureNodeKey: projectOptimizationRuns.featureNodeKey,
        })
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, projectId),
            inArray(projectOptimizationRuns.status, ['running', 'verifying']),
          ),
        )
        .limit(10),
      this.db
        .select({
          signalType: learningEpisodes.signalType,
          arcJson: learningEpisodes.arcJson,
          createdAt: learningEpisodes.createdAt,
        })
        .from(learningEpisodes)
        .where(eq(learningEpisodes.projectId, projectId))
        .orderBy(desc(learningEpisodes.createdAt))
        .limit(120),
    ]);

    const openCountByNode = new Map<string, number>();
    for (const f of openFindings) {
      const files = Array.isArray(f.filePathsJson)
        ? (f.filePathsJson as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      const key = f.featureNodeKey || matchPathsToFeatureNodeKey(views, files);
      if (key) {
        openCountByNode.set(key, (openCountByNode.get(key) ?? 0) + 1);
        if (!f.featureNodeKey) {
          await this.db
            .update(projectOptimizationFindings)
            .set({ featureNodeKey: key })
            .where(eq(projectOptimizationFindings.id, f.id))
            .catch(() => {});
        }
      }
    }

    const cutoffMs = Date.now() - 72 * 3_600_000;
    const errorCountByNode = new Map<string, number>();
    const signalTypes = new Set([
      'user_correction',
      'tool_error',
      'boundary_omission',
      'review_rejection',
      'interrupt_redirect',
      'checkpoint_rewind',
    ]);
    for (const ep of recentEpisodes) {
      if (!signalTypes.has(ep.signalType)) continue;
      const ts = ep.createdAt instanceof Date ? ep.createdAt.getTime() : Date.parse(String(ep.createdAt));
      if (Number.isFinite(ts) && ts < cutoffMs) continue;
      const arc = ep.arcJson && typeof ep.arcJson === 'object' ? (ep.arcJson as Record<string, unknown>) : {};
      const rawFiles = Array.isArray(arc.touchedFiles)
        ? arc.touchedFiles
        : Array.isArray(arc.files)
          ? arc.files
          : [];
      const files = rawFiles.filter((x): x is string => typeof x === 'string');
      const key = matchPathsToFeatureNodeKey(views, files);
      if (key) {
        errorCountByNode.set(key, (errorCountByNode.get(key) ?? 0) + 1);
      }
    }

    const activeRunKeys = new Set(
      activeRuns.map((r) => r.featureNodeKey).filter((k): k is string => Boolean(k)),
    );
    const now = new Date();
    for (const row of rows) {
      const nextOpen = openCountByNode.get(row.nodeKey) ?? 0;
      const nextErr = errorCountByNode.get(row.nodeKey) ?? 0;
      let nextHealth = row.healthStatus;
      if (row.healthStatus === 'running' && !activeRunKeys.has(row.nodeKey)) {
        nextHealth =
          row.consecPatchCount >= 3
            ? 'consolidate_arch'
            : nextOpen > 0 || nextErr > 0
              ? 'needs_attention'
              : row.scanCount > 0
                ? 'healthy_cooldown'
                : 'unscanned';
      } else if (
        row.healthStatus === 'healthy_cooldown' &&
        (nextOpen > 0 || nextErr > 0)
      ) {
        nextHealth = 'needs_attention';
      }
      if (
        nextOpen !== (row.openFindingsCount ?? 0) ||
        nextErr !== (row.recentErrorSignals ?? 0) ||
        nextHealth !== row.healthStatus
      ) {
        await this.db
          .update(projectFeatureNodes)
          .set({
            openFindingsCount: nextOpen,
            recentErrorSignals: nextErr,
            healthStatus: nextHealth,
            updatedAt: now,
          })
          .where(eq(projectFeatureNodes.id, row.id));
      }
    }
  }

  private async loadAppliedDeclarativeLearnings(
    projectId: string,
  ): Promise<DeclarativeLearningCheckItem[]> {
    const rows = await this.db
      .select({
        id: learningItems.id,
        slug: learningItems.slug,
        title: learningItems.title,
        status: learningItems.status,
        declarativeCheckJson: learningItems.declarativeCheckJson,
      })
      .from(learningItems)
      .where(
        and(
          eq(learningItems.status, 'applied'),
          or(eq(learningItems.scope, 'global'), eq(learningItems.projectId, projectId)),
        ),
      )
      .limit(120)
      .catch(() => [] as DeclarativeLearningCheckItem[]);
    return rows.filter(
      (r) =>
        r.declarativeCheckJson &&
        typeof r.declarativeCheckJson === 'object' &&
        Object.keys(r.declarativeCheckJson).length > 0,
    );
  }

  private async restoreFeatureNodeAfterAbort(
    projectId: string,
    nodeKey: string,
    summaryNote?: string,
    opts?: { applyFailureBackoff?: boolean; runId?: string | null },
  ): Promise<void> {
    const [row] = await this.db
      .select()
      .from(projectFeatureNodes)
      .where(and(eq(projectFeatureNodes.projectId, projectId), eq(projectFeatureNodes.nodeKey, nodeKey)))
      .limit(1);
    if (!row) return;
    const now = new Date();
    if (opts?.applyFailureBackoff) {
      const nextFailCount = (row.consecFailCount ?? 0) + 1;
      const backoffMs = nextFailCount >= 2 ? 18 * 3_600_000 : 30 * 60_000;
      const nextHealth = row.consecPatchCount >= 3 ? 'consolidate_arch' : 'needs_attention';
      await this.db
        .update(projectFeatureNodes)
        .set({
          healthStatus: nextHealth,
          scanCount: (row.scanCount ?? 0) + 1,
          consecFailCount: nextFailCount,
          cooldownUntil: new Date(now.getTime() + backoffMs),
          lastScannedAt: now,
          ...(opts.runId ? { lastRunId: opts.runId } : {}),
          lastSummary: (
            summaryNote ||
            `巡检未通过（连续失败 ${nextFailCount} 次），进入 ${nextFailCount >= 2 ? '18 小时' : '30 分钟'} 退避冷却`
          ).slice(0, 320),
          updatedAt: now,
        })
        .where(eq(projectFeatureNodes.id, row.id));
      return;
    }
    const nextHealth =
      row.consecPatchCount >= 3
        ? 'consolidate_arch'
        : (row.openFindingsCount ?? 0) > 0 || (row.recentErrorSignals ?? 0) > 0
          ? 'needs_attention'
          : row.scanCount > 0
            ? 'needs_attention'
            : 'unscanned';
    await this.db
      .update(projectFeatureNodes)
      .set({
        healthStatus: nextHealth,
        ...(summaryNote ? { lastSummary: summaryNote.slice(0, 320) } : {}),
        updatedAt: now,
      })
      .where(eq(projectFeatureNodes.id, row.id));
  }

  private async updateFeatureNodeOnOutcome(opts: {
    projectId: string;
    nodeKey: string | null | undefined;
    runId: string;
    outcome: 'healthy_noop' | 'merged' | 'review_ready' | 'failed';
    changeKind?: OptimizationChangeKind | null;
    healthScore?: number;
    summary?: string;
  }): Promise<void> {
    if (!opts.nodeKey) return;
    const [row] = await this.db
      .select()
      .from(projectFeatureNodes)
      .where(
        and(
          eq(projectFeatureNodes.projectId, opts.projectId),
          eq(projectFeatureNodes.nodeKey, opts.nodeKey),
        ),
      )
      .limit(1);
    if (!row) return;
    const now = new Date();
    const existingSpec = parseFeatureMicroSpecCard(row.microSpecJson);
    const verifiedSpecPatch = existingSpec
      ? {
          microSpecJson: sanitizePgValue({
            ...existingSpec,
            verifiedAt: now.toISOString(),
            lastVerifiedRunId: opts.runId,
          }) as unknown as Record<string, unknown>,
        }
      : {};
    if (opts.outcome === 'healthy_noop') {
      await this.db
        .update(projectFeatureNodes)
        .set({
          healthStatus: 'healthy_cooldown',
          healthScore: opts.healthScore ?? 95,
          scanCount: (row.scanCount ?? 0) + 1,
          consecPatchCount: 0,
          consecFailCount: 0,
          cooldownUntil: new Date(now.getTime() + 24 * 3_600_000),
          lastScannedAt: now,
          lastRunId: opts.runId,
          lastSummary: (opts.summary || '功能节点主链路健康，进入 24 小时冷却期').slice(0, 320),
          ...verifiedSpecPatch,
          updatedAt: now,
        })
        .where(eq(projectFeatureNodes.id, row.id));
      return;
    }
    if (opts.outcome === 'merged') {
      const nextConsec =
        opts.changeKind === 'arch_consolidation' ? 1 : (row.consecPatchCount ?? 0) + 1;
      const nextHealth = nextConsec >= 3 ? 'consolidate_arch' : 'healthy_cooldown';
      await this.db
        .update(projectFeatureNodes)
        .set({
          healthStatus: nextHealth,
          healthScore: opts.healthScore ?? (nextConsec >= 3 ? 72 : 92),
          scanCount: (row.scanCount ?? 0) + 1,
          repairCount: (row.repairCount ?? 0) + 1,
          consecPatchCount: nextConsec,
          consecFailCount: 0,
          cooldownUntil:
            nextHealth === 'healthy_cooldown' ? new Date(now.getTime() + 12 * 3_600_000) : null,
          lastScannedAt: now,
          lastRunId: opts.runId,
          lastSummary: (opts.summary || '已完成闭环优化并合入主分支').slice(0, 320),
          ...verifiedSpecPatch,
          updatedAt: now,
        })
        .where(eq(projectFeatureNodes.id, row.id));
      return;
    }
    if (opts.outcome === 'review_ready') {
      await this.db
        .update(projectFeatureNodes)
        .set({
          healthStatus: 'needs_attention',
          healthScore: opts.healthScore ?? 85,
          scanCount: (row.scanCount ?? 0) + 1,
          consecFailCount: 0,
          cooldownUntil: new Date(now.getTime() + 12 * 3_600_000),
          lastScannedAt: now,
          lastRunId: opts.runId,
          lastSummary: (opts.summary || '已生成待人工确认的 6 角色优化提案').slice(0, 320),
          updatedAt: now,
        })
        .where(eq(projectFeatureNodes.id, row.id));
      return;
    }
    await this.restoreFeatureNodeAfterAbort(opts.projectId, opts.nodeKey, opts.summary, {
      applyFailureBackoff: true,
      runId: opts.runId,
    });
  }

  private async resolveExecutorForRole(opts: {
    role: OptimizationAgentRole;
    cfg: ProjectOptimizationConfigView;
    project: ProjectRow;
    explicitCrossHostIds: ReadonlySet<string>;
    excludedSlotKeys?: ReadonlySet<string>;
    excludedHarnessKeys?: ReadonlySet<string>;
  }) {
    const slotKeyOf = (s: { hostId?: string | null; harness: string; channelId?: string | null; model: string }) =>
      `${(s.hostId || opts.project.hostId).trim()}::${s.harness.toLowerCase()}::${s.channelId || 'native'}::${s.model.toLowerCase()}`;
    const harnessKeyOf = (s: { hostId?: string | null; harness: string }) =>
      `${(s.hostId || opts.project.hostId).trim()}::${s.harness.toLowerCase()}`;

    const roleOverride = opts.cfg.roleExecutors?.[opts.role] ?? null;
    const rawOrdered: ExecutorFallbackSlot[] = [];
    if (roleOverride?.model) rawOrdered.push(roleOverride);
    if (opts.cfg.primaryExecutor?.model) rawOrdered.push(opts.cfg.primaryExecutor);
    for (const fb of opts.cfg.fallbackExecutors) {
      if (fb?.model) rawOrdered.push(fb);
    }

    const collectCandidates = (honorExcludedHarnesses: boolean): ExecutorFallbackSlot[] => {
      const out: ExecutorFallbackSlot[] = [];
      const seen = new Set<string>();
      for (const s of rawOrdered) {
        const k = slotKeyOf(s);
        if (seen.has(k)) continue;
        if (opts.excludedSlotKeys?.has(k)) continue;
        if (honorExcludedHarnesses && opts.excludedHarnessKeys?.has(harnessKeyOf(s))) continue;
        seen.add(k);
        out.push(s);
      }
      return out;
    };

    let deduped = collectCandidates(true);
    if (deduped.length === 0 && (opts.excludedHarnessKeys?.size ?? 0) > 0) {
      deduped = collectCandidates(false);
    }

    const lead = deduped[0] ?? opts.cfg.primaryExecutor;
    const primarySpec = lead
      ? {
          hostId:
            !lead.channelId && lead.hostId?.trim() ? lead.hostId.trim() : opts.project.hostId,
          harness: ((HARNESS_KINDS as readonly string[]).includes(lead.harness)
            ? lead.harness
            : 'codex') as HarnessKind,
          channelId: lead.channelId ?? null,
          model: lead.model || 'gpt-5.4',
          effort: lead.effort || 'high',
        }
      : {
          hostId: opts.project.hostId,
          harness: 'codex' as HarnessKind,
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
        };
    const fallbackChain = deduped.slice(1);

    return this.bridge.resolveExecutorForProject({
      hostId: opts.project.hostId,
      primary: primarySpec,
      fallbackChain,
      autoPoolFallbackEnabled: opts.cfg.autoPoolFallbackEnabled,
      allowedCrossHostIds: opts.explicitCrossHostIds,
    });
  }

  async getConfigAndRuns(projectId: string): Promise<{
    config: ProjectOptimizationConfigView;
    featureTree: ProjectFeatureTreeView;
    runs: ProjectOptimizationRunView[];
    findings: ProjectOptimizationFindingView[];
    findingsSummary: ProjectOptimizationFindingsSummary;
  }> {
    await this.reconcileStaleRuns(projectId).catch(() => {});
    const [config, featureTree, runsRaw, findingsRes] = await Promise.all([
      this.ensureConfig(projectId, { provisionResident: false }),
      this.ensureFeatureTree(projectId, { refreshSignals: true }),
      this.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.projectId, projectId))
        .orderBy(desc(projectOptimizationRuns.createdAt))
        .limit(20),
      this.listFindings(projectId).catch(() => ({
        items: [] as ProjectOptimizationFindingView[],
        summary: summarizeOptimizationFindings([]),
        total: 0,
        allTotal: 0,
        limit: 300,
        offset: 0,
        hasMore: false,
      })),
    ]);
    const pendingToolMap = await this.loadPendingToolApprovalsForRuns(runsRaw).catch(
      () => new Map<string, PendingSandboxToolApproval>(),
    );
    return {
      config,
      featureTree,
      runs: runsRaw.map((r) =>
        serializeProjectOptimizationRun(
          r,
          r.candidateTaskId ? (pendingToolMap.get(r.candidateTaskId) ?? null) : null,
        ),
      ),
      findings: findingsRes.items,
      findingsSummary: findingsRes.summary,
    };
  }

  async listFindings(
    projectId: string,
    opts?: {
      status?: OptimizationFindingStatus | null;
      surface?: OptimizationFindingSurface | null;
      limit?: number;
      offset?: number;
    },
  ): Promise<{
    items: ProjectOptimizationFindingView[];
    summary: ProjectOptimizationFindingsSummary;
    total: number;
    allTotal: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }> {
    const summaryEmpty = summarizeOptimizationFindings([]);
    const requestedLimit = Number.isFinite(opts?.limit) ? Number(opts?.limit) : 300;
    const limit = Math.max(1, Math.min(Math.floor(requestedLimit), 500));
    const requestedOffset = Number.isFinite(opts?.offset) ? Number(opts?.offset) : 0;
    const offset = Math.max(0, Math.floor(requestedOffset));
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) {
      return {
        items: [],
        summary: summaryEmpty,
        total: 0,
        allTotal: 0,
        limit,
        offset,
        hasMore: false,
      };
    }
    const repoKey = canonicalProjectRepoKey(project);
    // Summary and list share the exact same full-dataset source so status badges never overcount
    // rows that are beyond the first page.
    const allRows = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.canonicalRepoKey, repoKey));

    const claimedRunIds = Array.from(
      new Set(
        allRows
          .filter((r) => r.status === 'in_progress' && Boolean(r.claimedRunId))
          .map((r) => r.claimedRunId!),
      ),
    );
    const claimedRunRows =
      claimedRunIds.length > 0
        ? await this.db
            .select({
              id: projectOptimizationRuns.id,
              status: projectOptimizationRuns.status,
            })
            .from(projectOptimizationRuns)
            .where(inArray(projectOptimizationRuns.id, claimedRunIds))
        : [];
    const claimedRunStatusById = new Map(claimedRunRows.map((r) => [r.id, r.status]));

    const sevWeight: Record<string, number> = { high: 0, medium: 1, low: 2 };
    const computeFindingSortBucket = (f: ProjectOptimizationFindingView): number => {
      if (f.status === 'in_progress') {
        const runSt = f.claimedRunId ? claimedRunStatusById.get(f.claimedRunId) : undefined;
        return runSt === 'review_ready' ? 2 : 0;
      }
      if (f.status === 'open') return 1;
      if (f.status === 'resolved') return 3;
      return 4;
    };
    const serializedAll = allRows
      .map(serializeProjectOptimizationFinding)
      .sort((a, b) => {
        const sw = computeFindingSortBucket(a) - computeFindingSortBucket(b);
        if (sw !== 0) return sw;
        const sv = (sevWeight[a.severity] ?? 9) - (sevWeight[b.severity] ?? 9);
        if (sv !== 0) return sv;
        const ct = b.createdAt.localeCompare(a.createdAt);
        if (ct !== 0) return ct;
        return a.id.localeCompare(b.id);
      });

    const summary = summarizeOptimizationFindings(serializedAll, claimedRunStatusById);
    const filtered = serializedAll.filter((f) => {
      if (opts?.status && f.status !== opts.status) return false;
      if (opts?.surface && f.surface !== opts.surface) return false;
      return true;
    });
    const items = filtered.slice(offset, offset + limit);
    return {
      items,
      summary,
      total: filtered.length,
      allTotal: serializedAll.length,
      limit,
      offset,
      hasMore: offset + items.length < filtered.length,
    };
  }

  async updateFindingStatus(
    findingId: string,
    nextStatus: 'open' | 'dismissed',
    actor: string,
  ): Promise<ProjectOptimizationFindingView> {
    const [row] = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.id, findingId))
      .limit(1);
    if (!row) throw new Error('Optimization finding not found');
    if (row.status === 'in_progress') {
      throw new Error('该问题正在隔离沙箱中修复，请等待沙箱结束后再变更状态');
    }
    const now = new Date();
    await this.db
      .update(projectOptimizationFindings)
      .set({
        status: nextStatus,
        ...(nextStatus === 'open' ? { claimedRunId: null, lastError: null, attemptCount: 0 } : {}),
        updatedAt: now,
      })
      .where(eq(projectOptimizationFindings.id, findingId));
    await recordAudit(this.db, {
      actor,
      action: 'project_optimizer.finding_status_updated',
      targetType: 'project_optimization_finding',
      targetId: findingId,
      detail: { from: row.status, to: nextStatus },
    }).catch(() => {});
    const [updated] = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.id, findingId))
      .limit(1);
    return serializeProjectOptimizationFinding(updated!);
  }

  async batchUpdateFindingStatus(
    projectId: string,
    findingIds: ReadonlyArray<string>,
    nextStatus: 'open' | 'dismissed',
    actor: string,
  ): Promise<{
    updatedIds: string[];
    unchangedIds: string[];
    skipped: Array<{ id: string; reason: string }>;
    updatedCount: number;
    skippedCount: number;
    summary: ProjectOptimizationFindingsSummary;
  }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');
    const repoKey = canonicalProjectRepoKey(project);

    const uniqueIds = Array.from(
      new Set(findingIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    ).slice(0, 200);
    if (uniqueIds.length === 0) {
      const current = await this.listFindings(projectId, { limit: 1 });
      return {
        updatedIds: [],
        unchangedIds: [],
        skipped: [],
        updatedCount: 0,
        skippedCount: 0,
        summary: current.summary,
      };
    }

    const rows = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
          inArray(projectOptimizationFindings.id, uniqueIds),
        ),
      );
    const rowById = new Map(rows.map((r) => [r.id, r]));

    const eligibleIds: string[] = [];
    const unchangedIds: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];

    for (const id of uniqueIds) {
      const row = rowById.get(id);
      if (!row) {
        skipped.push({ id, reason: '未找到或不属于当前项目' });
        continue;
      }
      if (row.status === 'in_progress') {
        skipped.push({ id, reason: '沙箱修复中，暂不可变更状态' });
        continue;
      }
      if (row.status === nextStatus) {
        unchangedIds.push(id);
        continue;
      }
      eligibleIds.push(id);
    }

    if (eligibleIds.length > 0) {
      const now = new Date();
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: nextStatus,
          ...(nextStatus === 'open' ? { claimedRunId: null, lastError: null, attemptCount: 0 } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
            inArray(projectOptimizationFindings.id, eligibleIds),
          ),
        );
      await recordAudit(this.db, {
        actor,
        action: 'project_optimizer.findings_batch_status_updated',
        targetType: 'project',
        targetId: projectId,
        detail: {
          to: nextStatus,
          updatedCount: eligibleIds.length,
          unchangedCount: unchangedIds.length,
          skippedCount: skipped.length,
          findingIds: eligibleIds.slice(0, 50),
        },
      }).catch(() => {});
    }

    const refreshed = await this.listFindings(projectId, { limit: 1 });
    return {
      updatedIds: eligibleIds,
      unchangedIds,
      skipped,
      updatedCount: eligibleIds.length,
      skippedCount: skipped.length,
      summary: refreshed.summary,
    };
  }

  /**
   * Valve 2: Full-inventory deduplication across ALL findings in `canonicalRepoKey` (no 200-row cap).
   * Dismisses `open` findings that duplicate an active `in_progress` item, a recently `resolved` (30d)
   * or `dismissed` item, or a higher-priority canonical `open` item.
   */
  async dedupeFindings(
    projectId: string,
    actor: string,
  ): Promise<{
    scannedOpenCount: number;
    deduplicatedCount: number;
    remainingOpenCount: number;
    mergedIntoExistingActiveOrResolved: number;
    mergedOpenDuplicates: number;
    summary: ProjectOptimizationFindingsSummary;
    message: string;
  }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }
    const repoKey = canonicalProjectRepoKey(project);
    const allRows = await this.db
      .select({
        id: projectOptimizationFindings.id,
        status: projectOptimizationFindings.status,
        severity: projectOptimizationFindings.severity,
        attemptCount: projectOptimizationFindings.attemptCount,
        title: projectOptimizationFindings.title,
        description: projectOptimizationFindings.description,
        evidence: projectOptimizationFindings.evidence,
        filePathsJson: projectOptimizationFindings.filePathsJson,
        createdAt: projectOptimizationFindings.createdAt,
        updatedAt: projectOptimizationFindings.updatedAt,
      })
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.canonicalRepoKey, repoKey));

    const thirtyDaysAgoMs = Date.now() - 30 * 24 * 3600_000;
    const referenceCorpus: FindingDedupEntry[] = [];
    const openRows: typeof allRows = [];

    const toStringArray = (raw: unknown): string[] =>
      Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];

    for (const row of allRows) {
      if (row.status === 'open') {
        openRows.push(row);
        continue;
      }
      if (row.status === 'in_progress' || row.status === 'dismissed') {
        referenceCorpus.push(
          buildFindingDedupEntry({
            id: row.id,
            title: row.title,
            description: row.description,
            filePaths: toStringArray(row.filePathsJson),
          }),
        );
        continue;
      }
      if (row.status === 'resolved') {
        const updMs =
          row.updatedAt instanceof Date ? row.updatedAt.getTime() : Date.parse(String(row.updatedAt));
        if (Number.isFinite(updMs) && updMs >= thirtyDaysAgoMs) {
          referenceCorpus.push(
            buildFindingDedupEntry({
              id: row.id,
              title: row.title,
              description: row.description,
              filePaths: toStringArray(row.filePathsJson),
            }),
          );
        }
      }
    }

    const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
    openRows.sort((a, b) => {
      const sv = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
      if (sv !== 0) return sv;
      const ac = (a.attemptCount ?? 0) - (b.attemptCount ?? 0);
      if (ac !== 0) return ac;
      const fpDiff = toStringArray(b.filePathsJson).length - toStringArray(a.filePathsJson).length;
      if (fpDiff !== 0) return fpDiff;
      const evDiff = (b.evidence?.length ?? 0) - (a.evidence?.length ?? 0);
      if (evDiff !== 0) return evDiff;
      const aTs = a.createdAt instanceof Date ? a.createdAt.getTime() : Date.parse(String(a.createdAt));
      const bTs = b.createdAt instanceof Date ? b.createdAt.getTime() : Date.parse(String(b.createdAt));
      return (Number.isFinite(aTs) ? aTs : 0) - (Number.isFinite(bTs) ? bTs : 0);
    });

    const keptOpenCorpus: FindingDedupEntry[] = [];
    const dupAgainstRefIds: string[] = [];
    const dupAgainstOpen: Array<{ id: string; keeperId: string }> = [];

    for (const row of openRows) {
      const entry = buildFindingDedupEntry({
        id: row.id,
        title: row.title,
        description: row.description,
        filePaths: toStringArray(row.filePathsJson),
      });
      if (referenceCorpus.some((ref) => areFindingsSemanticDuplicates(entry, ref))) {
        dupAgainstRefIds.push(row.id);
        continue;
      }
      const keeper = keptOpenCorpus.find((kept) => areFindingsSemanticDuplicates(entry, kept));
      if (keeper) {
        dupAgainstOpen.push({ id: row.id, keeperId: keeper.id ?? '' });
        continue;
      }
      keptOpenCorpus.push(entry);
    }

    const now = new Date();
    for (let i = 0; i < dupAgainstRefIds.length; i += 100) {
      const chunk = dupAgainstRefIds.slice(i, i + 100);
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: 'dismissed',
          claimedRunId: null,
          lastError: '问题池去重：已存在进行中 / 近 30 天已解决 / 已忽略同类项',
          updatedAt: now,
        })
        .where(inArray(projectOptimizationFindings.id, chunk));
    }

    // Group open-vs-open duplicates by keeperId (or batch chunk) for clean audit notes
    const byKeeper = new Map<string, string[]>();
    for (const d of dupAgainstOpen) {
      const list = byKeeper.get(d.keeperId) ?? [];
      list.push(d.id);
      byKeeper.set(d.keeperId, list);
    }
    for (const [keeperId, ids] of byKeeper.entries()) {
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        await this.db
          .update(projectOptimizationFindings)
          .set({
            status: 'dismissed',
            claimedRunId: null,
            lastError: keeperId
              ? `问题池去重：合并至同类主条目 (${keeperId})`
              : '问题池去重：合并至同类主条目',
            updatedAt: now,
          })
          .where(inArray(projectOptimizationFindings.id, chunk));
      }
    }

    const deduplicatedCount = dupAgainstRefIds.length + dupAgainstOpen.length;
    if (deduplicatedCount > 0) {
      await this.refreshFeatureNodeSignals(project.id, repoKey).catch(() => {});
      await recordAudit(this.db, {
        actor,
        action: 'learning.findings.deduped',
        targetType: 'project',
        targetId: project.id,
        detail: {
          scannedOpenCount: openRows.length,
          deduplicatedCount,
          mergedIntoExistingActiveOrResolved: dupAgainstRefIds.length,
          mergedOpenDuplicates: dupAgainstOpen.length,
          remainingOpenCount: keptOpenCorpus.length,
        },
      }).catch(() => {});
    }

    const refreshed = await this.listFindings(projectId, { limit: 1 });
    const message =
      deduplicatedCount > 0
        ? `问题池去重完成：扫描 ${openRows.length} 项待修，清理 ${deduplicatedCount} 项重复/过期项（同类合并 ${dupAgainstOpen.length}、已存在已修/进行中/已忽略 ${dupAgainstRefIds.length}），剩余 ${refreshed.summary.open} 项待修`
        : `问题池扫描 ${openRows.length} 项待修，未发现重复条目（剩余 ${refreshed.summary.open} 项待修）`;

    return {
      scannedOpenCount: openRows.length,
      deduplicatedCount,
      remainingOpenCount: refreshed.summary.open,
      mergedIntoExistingActiveOrResolved: dupAgainstRefIds.length,
      mergedOpenDuplicates: dupAgainstOpen.length,
      summary: refreshed.summary,
      message,
    };
  }

  private async ingestParsedFindings(opts: {
    projectId: string;
    canonicalRepoKey: string;
    sourceRunId: string;
    parsed: ReadonlyArray<ParsedOptimizationFindingInput>;
  }): Promise<{
    insertedCount: number;
    skippedDuplicates: number;
    bySurface: Record<OptimizationFindingSurface, number>;
    insertedIds: string[];
  }> {
    const bySurface: Record<OptimizationFindingSurface, number> = {
      ui_ux: 0,
      cloud: 0,
      host: 0,
      tests: 0,
      boundary: 0,
    };
    if (opts.parsed.length === 0) {
      return { insertedCount: 0, skippedDuplicates: 0, bySurface, insertedIds: [] };
    }

    // Valve 2: Query ALL findings for this canonical repo (zero `.limit(200)` blindspot)
    // selecting only compact dedup fields so semantic dedup never goes blind beyond 200 rows.
    const existingRows = await this.db
      .select({
        fingerprint: projectOptimizationFindings.fingerprint,
        status: projectOptimizationFindings.status,
        title: projectOptimizationFindings.title,
        description: projectOptimizationFindings.description,
        filePathsJson: projectOptimizationFindings.filePathsJson,
        updatedAt: projectOptimizationFindings.updatedAt,
      })
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey));

    const existingFingerprints = new Set(existingRows.map((r) => r.fingerprint));
    const thirtyDaysAgoMs = Date.now() - 30 * 24 * 3600_000;
    const activeDedupCorpus: FindingDedupEntry[] = existingRows
      .filter((r) => {
        if (r.status === 'open' || r.status === 'in_progress' || r.status === 'dismissed') {
          return true;
        }
        const updMs =
          r.updatedAt instanceof Date ? r.updatedAt.getTime() : Date.parse(String(r.updatedAt));
        return Number.isFinite(updMs) && updMs >= thirtyDaysAgoMs;
      })
      .map((r) =>
        buildFindingDedupEntry({
          title: r.title,
          description: r.description,
          filePaths: Array.isArray(r.filePathsJson)
            ? (r.filePathsJson as unknown[]).filter((x): x is string => typeof x === 'string')
            : [],
        }),
      );

    let insertedCount = 0;
    let skippedDuplicates = 0;
    const insertedIds: string[] = [];
    const now = new Date();
    const featureNodeRows = await this.db
      .select()
      .from(projectFeatureNodes)
      .where(eq(projectFeatureNodes.projectId, opts.projectId))
      .catch(() => [] as ProjectFeatureNodeRow[]);
    const featureNodeViews = featureNodeRows.map((r) => serializeFeatureNodeRow(r));

    for (const item of opts.parsed) {
      const primaryFile = normalizeFindingFilePath(item.filePaths[0] ?? '');
      const fp = computeFindingFingerprint(
        opts.canonicalRepoKey,
        item.surface,
        primaryFile,
        item.title,
      );
      if (existingFingerprints.has(fp)) {
        skippedDuplicates++;
        continue;
      }
      const itemEntry = buildFindingDedupEntry({
        title: item.title,
        description: item.description,
        filePaths: item.filePaths,
      });
      const isSemanticDup = activeDedupCorpus.some((ex) =>
        areFindingsSemanticDuplicates(itemEntry, ex),
      );
      if (isSemanticDup) {
        skippedDuplicates++;
        continue;
      }

      const id = `pof_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const matchedNodeKey = matchPathsToFeatureNodeKey(featureNodeViews, item.filePaths);
      await this.db
        .insert(projectOptimizationFindings)
        .values({
          id,
          projectId: opts.projectId,
          canonicalRepoKey: opts.canonicalRepoKey,
          fingerprint: fp,
          auditDimension: item.auditDimension,
          featureNodeKey: matchedNodeKey,
          surface: item.surface,
          disposalTrack: item.disposalTrack,
          severity: item.severity,
          title: item.title,
          description: item.description,
          evidence: item.evidence,
          filePathsJson: sanitizePgValue(item.filePaths) as string[],
          status: 'open',
          sourceRunId: opts.sourceRunId,
          attemptCount: 0,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();

      existingFingerprints.add(fp);
      activeDedupCorpus.push(itemEntry);
      insertedCount++;
      insertedIds.push(id);
      bySurface[item.surface] = (bySurface[item.surface] ?? 0) + 1;
    }

    if (insertedCount > 0) {
      await this.refreshFeatureNodeSignals(opts.projectId, opts.canonicalRepoKey).catch(() => {});
    }

    return { insertedCount, skippedDuplicates, bySurface, insertedIds };
  }

  private async claimFindingsForRun(opts: {
    canonicalRepoKey: string;
    runId: string;
    auditDimensionSlug: string;
    explicitFindingIds?: string[] | null;
    allowMultiClaim?: boolean;
    featureNode?: ProjectFeatureNodeView | null;
    allFeatureNodes?: ReadonlyArray<ProjectFeatureNodeView>;
  }): Promise<ProjectOptimizationFindingView[]> {
    const now = new Date();
    let candidates: ProjectOptimizationFindingRow[] = [];

    if (opts.explicitFindingIds && opts.explicitFindingIds.length > 0) {
      const cappedIds = opts.explicitFindingIds.slice(
        0,
        opts.allowMultiClaim ? MAX_MEGA_BATCH_FINDINGS : 8,
      );
      const rows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey),
            inArray(projectOptimizationFindings.id, cappedIds),
            eq(projectOptimizationFindings.status, 'open'),
          ),
        );
      if (opts.allowMultiClaim) {
        // Preserve explicit caller priority order while supporting up to 50 findings in 1 Mega-Batch
        const orderIdx = new Map(cappedIds.map((id, idx) => [id, idx]));
        candidates = rows
          .sort((a, b) => (orderIdx.get(a.id) ?? 9999) - (orderIdx.get(b.id) ?? 9999))
          .slice(0, MAX_MEGA_BATCH_FINDINGS);
      } else {
        // Single-root-cause discipline: even if a manual caller submitted findings spanning multiple
        // slices/tracks, claim only the highest-priority executable finding from the lead slice.
        const lead = [...rows].sort(compareOptimizationFindingPriority)[0] ?? null;
        candidates = lead ? [lead] : [];
      }
    } else {
      // Apply the actionable condition (attemptCount < 3) in SQL BEFORE any candidate cap so
      // paused findings can never push claimable findings out of the candidate window.
      const eligible = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey),
            eq(projectOptimizationFindings.status, 'open'),
            lt(projectOptimizationFindings.attemptCount, 3),
          ),
        )
        .orderBy(asc(projectOptimizationFindings.createdAt));
      const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };

      if (opts.featureNode) {
        // Strictly scope claimed findings to the target Feature Tree node so Domain-1 runs never
        // claim unrelated findings from other domains/pages.
        const matchCorpus =
          opts.allFeatureNodes && opts.allFeatureNodes.length > 0
            ? opts.allFeatureNodes
            : [opts.featureNode];
        const nodeMatched = eligible
          .filter((r) => {
            if (r.featureNodeKey === opts.featureNode!.nodeKey) return true;
            if (
              r.featureNodeKey &&
              opts.featureNode!.parentNodeKey &&
              r.featureNodeKey !== opts.featureNode!.parentNodeKey
            ) {
              return false;
            }
            if (r.featureNodeKey && !opts.featureNode!.parentNodeKey) {
              return false;
            }
            const rFiles = Array.isArray(r.filePathsJson)
              ? (r.filePathsJson as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            return matchPathsToFeatureNodeKey(matchCorpus, rFiles) === opts.featureNode!.nodeKey;
          })
          .sort((a, b) => {
            const sv = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
            if (sv !== 0) return sv;
            return (a.attemptCount ?? 0) - (b.attemptCount ?? 0);
          });
        if (nodeMatched.length > 0) {
          const lead = nodeMatched[0]!;
          // Single-root-cause 6-role alignment: claim 1 highest-priority finding on this slice
          // so a 2nd finding never sits in_progress untouched while Architect focuses on #1.
          candidates = [lead];
        }
      } else {
        const preferredSurfaces = new Set<string>(
          opts.auditDimensionSlug === 'web-visible-ui-ux'
            ? ['ui_ux']
            : opts.auditDimensionSlug === 'web-pwa-ux'
              ? ['ui_ux', 'boundary']
              : opts.auditDimensionSlug === 'cloud-reliability'
                ? ['cloud', 'boundary']
                : opts.auditDimensionSlug === 'host-adapters-safety'
                  ? ['host', 'boundary']
                  : opts.auditDimensionSlug === 'tests-and-memory-hygiene'
                    ? ['tests', 'boundary']
                    : ['boundary', 'ui_ux', 'cloud', 'host', 'tests'],
        );

        const dimMatched = eligible
          .filter(
            (r) =>
              r.auditDimension === opts.auditDimensionSlug || preferredSurfaces.has(r.surface),
          )
          .sort((a, b) => {
            const exactA = a.auditDimension === opts.auditDimensionSlug ? 0 : 1;
            const exactB = b.auditDimension === opts.auditDimensionSlug ? 0 : 1;
            if (exactA !== exactB) return exactA - exactB;
            const sv = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
            if (sv !== 0) return sv;
            return (a.attemptCount ?? 0) - (b.attemptCount ?? 0);
          });

        // Keep same disposal track within a single worktree batch so visible-UI review items
        // don't accidentally get mixed with auto-merge backend fixes unless explicitly chosen.
        if (dimMatched.length > 0) {
          const lead = dimMatched[0]!;
          // Claim exactly one highest-priority finding so a single-root-cause plan can never
          // leave a second cross-slice finding in_progress untouched.
          const sameTrack = dimMatched.filter((r) => r.disposalTrack === lead.disposalTrack);
          candidates = [sameTrack[0] ?? lead];
        }
      }
    }

    if (candidates.length === 0) return [];
    const claimed: ProjectOptimizationFindingView[] = [];
    for (const row of candidates) {
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: 'in_progress',
          claimedRunId: opts.runId,
          ...(opts.featureNode && !row.featureNodeKey ? { featureNodeKey: opts.featureNode.nodeKey } : {}),
          attemptCount: (row.attemptCount ?? 0) + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(projectOptimizationFindings.id, row.id),
            eq(projectOptimizationFindings.status, 'open'),
          ),
        );
      claimed.push(
        serializeProjectOptimizationFinding({
          ...row,
          status: 'in_progress',
          claimedRunId: opts.runId,
          ...(opts.featureNode && !row.featureNodeKey ? { featureNodeKey: opts.featureNode.nodeKey } : {}),
          attemptCount: (row.attemptCount ?? 0) + 1,
          updatedAt: now,
        }),
      );
    }
    return claimed;
  }

  private async resolveClaimedFindings(
    runId: string,
    mergedCommitSha: string | null,
    touchedPaths?: ReadonlyArray<string>,
    explicitResolvedIds?: ReadonlyArray<string> | null,
  ): Promise<string[]> {
    const claimed = await this.db
      .select({
        id: projectOptimizationFindings.id,
        filePathsJson: projectOptimizationFindings.filePathsJson,
        attemptCount: projectOptimizationFindings.attemptCount,
      })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.claimedRunId, runId),
          eq(projectOptimizationFindings.status, 'in_progress'),
        ),
      );
    if (claimed.length === 0) return [];

    const normTouched = (touchedPaths ?? [])
      .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
      .filter(Boolean);
    const explicitResolvedSet = new Set(
      (explicitResolvedIds ?? []).map((id) => id.trim()).filter(Boolean),
    );

    const matchedIds: string[] = [];
    const unmatchedRows: Array<{ id: string; attemptCount: number | null }> = [];
    for (const row of claimed) {
      if (explicitResolvedSet.has(row.id)) {
        matchedIds.push(row.id);
        continue;
      }
      if (normTouched.length === 0) {
        if (explicitResolvedSet.size > 0) {
          unmatchedRows.push({ id: row.id, attemptCount: row.attemptCount });
        } else {
          matchedIds.push(row.id);
        }
        continue;
      }
      const findingFiles = Array.isArray(row.filePathsJson)
        ? (row.filePathsJson as unknown[])
            .filter((x): x is string => typeof x === 'string')
            .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
            .filter(Boolean)
        : [];
      if (findingFiles.length === 0) {
        matchedIds.push(row.id);
        continue;
      }
      // Require exact file match or explicit directory-prefix match so editing `foo.ts` never
      // falsely marks an untouched sibling file `bar.ts` in the same directory as resolved.
      const overlaps = findingFiles.some((fp) =>
        normTouched.some(
          (tp) =>
            tp === fp ||
            (fp.endsWith('/') && tp.startsWith(fp)) ||
            (tp.endsWith('/') && fp.startsWith(tp)),
        ),
      );
      if (overlaps) {
        matchedIds.push(row.id);
      } else {
        unmatchedRows.push({ id: row.id, attemptCount: row.attemptCount });
      }
    }

    const now = new Date();
    if (matchedIds.length > 0) {
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: 'resolved',
          resolvedRunId: runId,
          resolvedCommitSha: mergedCommitSha,
          lastError: null,
          updatedAt: now,
        })
        .where(inArray(projectOptimizationFindings.id, matchedIds));
    }
    for (const u of unmatchedRows) {
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: 'open',
          claimedRunId: null,
          attemptCount: Math.max(0, (u.attemptCount ?? 1) - 1),
          lastError: null,
          updatedAt: now,
        })
        .where(eq(projectOptimizationFindings.id, u.id));
    }
    return matchedIds;
  }

  private async releaseClaimedFindings(
    runId: string,
    errorReason: string | null,
    markDismissedOrOpts:
      | boolean
      | { markDismissed?: boolean; decrementAttemptCount?: boolean } = false,
  ): Promise<string[]> {
    const opts =
      typeof markDismissedOrOpts === 'boolean'
        ? { markDismissed: markDismissedOrOpts, decrementAttemptCount: false }
        : {
            markDismissed: Boolean(markDismissedOrOpts.markDismissed),
            decrementAttemptCount: Boolean(markDismissedOrOpts.decrementAttemptCount),
          };
    const claimed = await this.db
      .select({
        id: projectOptimizationFindings.id,
        attemptCount: projectOptimizationFindings.attemptCount,
      })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.claimedRunId, runId),
          eq(projectOptimizationFindings.status, 'in_progress'),
        ),
      );
    if (claimed.length === 0) return [];
    const ids = claimed.map((c) => c.id);
    const now = new Date();
    if (opts.decrementAttemptCount && !opts.markDismissed) {
      // Group by decremented attemptCount (usually 1-2 distinct values) to avoid N individual updates
      const grouped = new Map<number, string[]>();
      for (const c of claimed) {
        const nextCount = Math.max(0, (c.attemptCount ?? 1) - 1);
        const list = grouped.get(nextCount) ?? [];
        list.push(c.id);
        grouped.set(nextCount, list);
      }
      for (const [nextCount, groupIds] of grouped.entries()) {
        await this.db
          .update(projectOptimizationFindings)
          .set({
            status: 'open',
            claimedRunId: null,
            attemptCount: nextCount,
            lastError: errorReason ? errorReason.slice(0, 260) : null,
            updatedAt: now,
          })
          .where(inArray(projectOptimizationFindings.id, groupIds));
      }
    } else {
      await this.db
        .update(projectOptimizationFindings)
        .set({
          status: opts.markDismissed ? 'dismissed' : 'open',
          claimedRunId: null,
          lastError: errorReason ? errorReason.slice(0, 260) : null,
          updatedAt: now,
        })
        .where(inArray(projectOptimizationFindings.id, ids));
    }
    return ids;
  }

  /**
   * Valve 3 helper: count pending human-review proposals (`status = 'review_ready'`) for a project.
   */
  async countPendingReviewRuns(projectId: string): Promise<number> {
    const rows = await this.db
      .select({ id: projectOptimizationRuns.id })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, projectId),
          eq(projectOptimizationRuns.status, 'review_ready'),
        ),
      );
    return rows.length;
  }

  /**
   * Valve 3 helper: gate scheduled `system:cron` wakeups against active backlog drain AND global review cap.
   */
  async checkAutoCronLaunchGate(projectId: string): Promise<{
    allow: boolean;
    reason?: 'drain_active' | 'review_backlog_cap';
    note?: string;
    pendingReviewCount: number;
  }> {
    const [drainState, pendingReviewCount] = await Promise.all([
      this.readDrainState(projectId).catch(() => null),
      this.countPendingReviewRuns(projectId).catch(() => 0),
    ]);
    if (drainState?.active) {
      return {
        allow: false,
        reason: 'drain_active',
        note: '当前项目正在执行管家持续清池，定时巡检已交由清池引擎统一调度',
        pendingReviewCount,
      };
    }
    if (pendingReviewCount >= MAX_PENDING_REVIEW_CARDS_GLOBAL) {
      return {
        allow: false,
        reason: 'review_backlog_cap',
        note: `已有 ${pendingReviewCount} 个待人工确认合入提案（全局上限 ${MAX_PENDING_REVIEW_CARDS_GLOBAL}），已暂缓自动巡检，请先合入或清理提案`,
        pendingReviewCount,
      };
    }
    return { allow: true, pendingReviewCount };
  }

  private async countActionableOpenFindings(canonicalRepoKey: string): Promise<number> {
    const rows = await this.db
      .select({ attemptCount: projectOptimizationFindings.attemptCount })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.canonicalRepoKey, canonicalRepoKey),
          eq(projectOptimizationFindings.status, 'open'),
        ),
      );
    return rows.filter((r) => (r.attemptCount ?? 0) < 3).length;
  }

  /**
   * Valve 1: Suppress secondary backlog spillover whenever:
   *  1) Current run is a Mega-Batch drain run (`megaBatchCtx.enabled`), OR
   *  2) Project backlog drain mode is active (`drainState.active === true`), OR
   *  3) Actionable `open` backlog has already reached `BACKLOG_SPILLOVER_HIGH_WATERMARK` (30).
   */
  private async shouldSuppressSpilloverFindings(
    projectId: string,
    canonicalRepoKey: string,
    megaBatchCtx?: MegaBatchContext | null,
  ): Promise<{ suppress: boolean; reason: string | null }> {
    if (megaBatchCtx?.enabled) {
      return { suppress: true, reason: 'mega_batch_drain' };
    }
    const drainState = await this.readDrainState(projectId).catch(() => null);
    if (drainState?.active) {
      return { suppress: true, reason: 'backlog_drain_active' };
    }
    const actionableOpen = await this.countActionableOpenFindings(canonicalRepoKey).catch(() => 0);
    if (actionableOpen >= BACKLOG_SPILLOVER_HIGH_WATERMARK) {
      return { suppress: true, reason: 'backlog_high_watermark' };
    }
    return { suppress: false, reason: null };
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
   * Decoupled Broad Multi-Dimension Discovery Scan (Read-Only):
   * Audits ALL key surfaces (`ui_ux` visible interface/workflow, `web-pwa-ux`, `cloud`, `host`,
   * `boundary`) in one fast read-only sweep on the pinned host without creating a throwaway
   * worktree, persisting 8–14 code-verified findings into `project_optimization_findings`.
   */
  async startBroadDiscoveryScan(opts: {
    projectId: string;
    customFocus?: string | null;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<ProjectOptimizationRunView> {
    return this.startOnce(opts.projectId, () => this.startBroadDiscoveryScanInner(opts));
  }

  private async startBroadDiscoveryScanInner(
    opts: Parameters<ProjectSelfOptimizationEngine['startBroadDiscoveryScan']>[0],
  ): Promise<ProjectOptimizationRunView> {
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

    // Single-flight guard shared with sandbox repair runs
    if (this.activeProjectLocks.has(project.id)) {
      return this.resolveConcurrentStartLock(project.id);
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
    if (this.activeProjectLocks.has(project.id)) {
      return this.resolveConcurrentStartLock(project.id);
    }

    this.activeProjectLocks.add(project.id);
    let createdTask: TaskRow | null = null;
    let createdRunRow = false;
    try {
      const cfg = await this.ensureConfig(project.id, { provisionResident: false });
      const explicitCrossHostIds = new Set<string>();
      const addCrossHostIfPresent = (slot?: ExecutorFallbackSlot | null) => {
        if (!slot || slot.channelId || !slot.hostId?.trim()) return;
        const hId = slot.hostId.trim();
        if (hId !== project.hostId && siblingByHostId.has(hId)) {
          explicitCrossHostIds.add(hId);
        }
      };
      addCrossHostIfPresent(cfg.primaryExecutor);
      for (const fb of cfg.fallbackExecutors) addCrossHostIfPresent(fb);
      for (const role of OPTIMIZATION_AGENT_ROLES) {
        addCrossHostIfPresent(cfg.roleExecutors?.[role] ?? null);
      }
      if (!this.hub.isHostOnline(project.hostId) && explicitCrossHostIds.size === 0) {
        throw new Error('Target host is currently offline; cannot launch broad discovery scan');
      }

      const resolvedExec = await this.resolveExecutorForRole({
        role: 'scanner',
        cfg,
        project,
        explicitCrossHostIds,
      });

      const resolvedHostId = resolvedExec.hostId?.trim() || project.hostId;
      const execProject =
        resolvedHostId !== project.hostId && explicitCrossHostIds.has(resolvedHostId)
          ? (siblingByHostId.get(resolvedHostId) ?? project)
          : project;
      if (!this.hub.isHostOnline(execProject.hostId)) {
        throw new Error('Target host is currently offline; cannot launch broad discovery scan');
      }

      const shortId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const candidateTaskId = `t-disc-${shortId}`;
      const baseBranch = execProject.defaultBranch || 'main';
      let worktreePath = execProject.repoPath;
      let branchName: string | null = `disc/${execProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 18)}-${shortId}`;
      let worktreeMode: 'worktree' | 'main_dir' = 'worktree';

      // Use a physically isolated discard-on-settle git worktree with `auto_in_worktree`
      // permission so read-only search commands (`rg`, `Get-ChildItem`, `git log`) never get
      // blocked/aborted by `read_only` policy (especially in Antigravity ACP) while guaranteeing
      // zero mutation of the developer's `main_dir`.
      // Note: `git.worktree.create` is a baseline built-in cc-host RPC (not listed in
      // `HostCapabilities`), so call it directly just like `startIsolatedOptimizationRun`.
      const wtRes = await this.hub
        .requestHost<{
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
            syncRemote: cfg.syncRemoteBeforeRun !== false,
          }),
          90_000,
        )
        .catch(() => null);
      if (wtRes?.worktreePath) {
        worktreePath = wtRes.worktreePath;
        branchName = wtRes.branchName?.trim() || branchName;
        if (wtRes.mode === 'main_dir') worktreeMode = 'main_dir';
      } else {
        worktreeMode = 'main_dir';
        branchName = baseBranch;
      }

      const discoveryPermLevel = worktreeMode === 'worktree' ? 'auto_in_worktree' : 'read_only';
      const now = new Date();
      const hiddenArchiveTs = new Date(0);

      await this.db.insert(tasks).values({
        id: candidateTaskId,
        projectId: execProject.id,
        hostId: execProject.hostId,
        title: `全仓深度扫描问题池 · ${execProject.name}`,
        description: `Isolated multi-dimension broad discovery scan for ${execProject.name}`,
        status: 'running',
        mode: worktreeMode,
        branchName,
        worktreePath,
        baseBranch,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        effort: resolvedExec.effort,
        permissionLevel: discoveryPermLevel,
        queueOrder: 0,
        queuedOffline: false,
        source: PROJECT_OPTIMIZER_SOURCE,
        sourceRefJson: {
          projectOptimizerRun: true,
          runKind: 'broad_discovery',
          auditDimension: BROAD_DISCOVERY_DIMENSION,
        },
        role: PROJECT_DISCOVERY_ROLE,
        lifecycleState: 'settled',
        originKind: 'managed',
        archivedAt: hiddenArchiveTs,
        createdAt: now,
        updatedAt: now,
      });

      const [candRow] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, candidateTaskId))
        .limit(1);
      createdTask = candRow ?? null;

      const [foundationBrief, existingFindingsRes] = await Promise.all([
        this.bridge.buildFoundationBriefMarkdown().catch(() => ''),
        this.listFindings(project.id, { limit: 30 }).catch(() => ({
          items: [] as ProjectOptimizationFindingView[],
          summary: summarizeOptimizationFindings([]),
        })),
      ]);

      const existingTitles = existingFindingsRes.items
        .filter((f) => f.status === 'open' || f.status === 'in_progress' || f.status === 'resolved')
        .slice(0, 15)
        .map((f) => `  - [${f.status}/${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title)} (${f.filePaths[0] ?? ''})`);

      const safeProjectName = neutralizeEmbeddedSlashCommands(project.name);
      const isCcAgent = isCcAgentRepo(execProject);
      const prompt = [
        `【全仓深度广度扫描 · 扫修分离问题池入池 · ${safeProjectName}】`,
        '当前为**纯只读全局体检模式（严禁修改任何代码文件、严禁执行写操作）**，目标是一次性扫出 **8–14 条高价值、带源码实证的真实可优化项**，存入「待优化问题池」供后续分批沙箱修复。',
        '',
        ...(foundationBrief ? [foundationBrief, ''] : []),
        ...(existingTitles.length > 0
          ? ['### 问题池已有或近期已解决条目（请勿重复汇报相同问题）', ...existingTitles, '']
          : []),
        ...(opts.customFocus?.trim()
          ? [`### 本次定向重点：${neutralizeEmbeddedSlashCommands(opts.customFocus.trim())}`, '']
          : []),
        '### 强制四象限均衡覆盖要求（严禁只扫后端忽略前端！）',
        isCcAgent
          ? '1. **`ui_ux`（至少 3–5 条 · 显性界面呈现与交互体验短板）**：重点实查 `apps/web/src/features/`（如 Workbench、AutomationsUsagePage、SettingsPage、WorkflowPage、UsageAnalyticsPage、Modals、Sidebar、Composer）与 `apps/web/src/styles/theme.css`——寻找**用户肉眼可感知**的状态黑盒、信息层级混乱、交互绕路、阻塞/错误/空态缺少一键恢复 CTA、6 套主题视觉违和或 `320px/375px` 拥挤体验问题（不要只写 `keyCode === 229` 或纯单测！`disposalTrack` 设为 `"ui_review_card"`）。'
          : '1. **`ui_ux`（至少 3 条 · 显性界面与交互体验短板）**：寻找用户可直观感知的界面信息层级、操作闭环、空/错/加载态反馈与响应式布局体验痛点（`disposalTrack` 设为 `"ui_review_card"`）。',
        isCcAgent
          ? '2. **`cloud`（2–3 条 · 控制面与数据/并发/配额可靠性）**：实查 `apps/cloud/src/` 中的异常自愈、并发竞态、配额轮转、JSONB 清洗与 API 边界。'
          : '2. **`cloud`（2–3 条 · 后端/服务可靠性）**：实查服务端并发、持久化、异常恢复与接口边界缺陷。',
        isCcAgent
          ? '3. **`host`（2–3 条 · Go Host 适配器、Windows/POSIX 跨平台与安全边界）**：实查 `host/internal/` 中的进程句柄、超时看门狗、权限审批与 Worktree 边界。'
          : '3. **`host`（1–2 条 · 运行时/CLI/基础设施边界）**：实查工具链、进程、文件系统与跨平台兼容问题。',
        '4. **`boundary` / `tests`（2–3 条 · 六维极端边界缺失与高价值回归缺口）**：断连自愈、空数据/连点幂等、0 产出防误删、提示词/输入注入安全等。',
        '',
        '### 严格输出格式要求',
        '1. 先阅读关键源码核实每条发现真实存在（必须包含真实存在的相对路径 `filePaths` 和具体函数/组件名 `evidence`，严禁编造不存在的文件或泛泛而谈）；高效推进：控制在 3–6 批源码搜索与关键文件精读内完成核实，不要运行耗时测试/编译或派发子代理，核实后直接输出 `<OPTIMIZATION_FINDINGS_JSON>`。',
        '2. 输出简洁中文总结后，**必须在回复末尾附上严格可解析的 JSON 代码块**，包裹在 `<OPTIMIZATION_FINDINGS_JSON>` 与 `</OPTIMIZATION_FINDINGS_JSON>` 标签之间：',
        '<OPTIMIZATION_FINDINGS_JSON>',
        '[',
        '  {',
        '    "title": "简明问题标题（<=60字，直指用户痛点或代码缺陷）",',
        '    "description": "具体现象、对用户或系统的影响，以及明确的改动方案",',
        '    "evidence": "真实组件/函数名与当前代码表现",',
        '    "filePaths": ["apps/web/src/features/.../Foo.tsx"],',
        '    "surface": "ui_ux",',
        '    "severity": "high",',
        '    "auditDimension": "web-visible-ui-ux",',
        '    "disposalTrack": "ui_review_card"',
        '  }',
        ']',
        '</OPTIMIZATION_FINDINGS_JSON>',
        '3. `surface` 仅允许 `"ui_ux" | "cloud" | "host" | "tests" | "boundary"`；`severity` 仅允许 `"high" | "medium" | "low"`；`disposalTrack` 仅允许 `"ui_review_card"`（可见界面/交互改进）或 `"auto_fix"`（后端/底层防御/测试）。',
        '4. 严禁修改文件、严禁写入密钥、严禁触发 `／handoff` 等内嵌斜杠命令。',
      ].join('\n');

      const started = await this.sessionService.startSessionForTask(createdTask!, execProject, {
        role: PROJECT_DISCOVERY_ROLE,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        effort: resolvedExec.effort,
        permissionLevel: discoveryPermLevel,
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
        auditDimension: BROAD_DISCOVERY_DIMENSION,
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
        gateReportJson: sanitizePgValue({
          runKind: 'broad_discovery',
          discoveredFindingsCount: 0,
          discoveryRetryCount: 0,
          discoveryPrompt: prompt.slice(0, 8000),
        }) as Record<string, unknown>,
        summary: `全仓深度广度扫描已启动（隔离只读体检 · ${resolvedExec.hostName && execProject.hostId !== project.hostId ? `[${resolvedExec.hostName}] ` : ''}${resolvedExec.harness}/${resolvedExec.model}${resolvedExec.usedFallback ? ' · 轮转备选' : ''}）`,
        createdAt: now,
      });
      createdRunRow = true;

      await recordAudit(this.db, {
        actor: opts.actor,
        action: 'project_optimizer.broad_discovery_started',
        targetType: 'project_optimization_run',
        targetId: runId,
        detail: {
          projectId: project.id,
          candidateTaskId,
          sessionId: started.id,
          executor: resolvedExec,
        },
        ip: opts.ip,
        userAgent: opts.userAgent,
      }).catch(() => {});

      const [created] = await this.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, runId))
        .limit(1);
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(runId)).catch(() => {});
      return serializeProjectOptimizationRun(created!);
    } catch (launchErr) {
      let cleanupFailure: string | null = null;
      if (!createdRunRow && createdTask) {
        await this.releaseCandidateSessions(createdTask, 'discovery_launch_failed');
        if (this.taskService && createdTask.mode === 'worktree') {
          const cleanup = await this.discardCandidateTaskForCleanup(
            createdTask,
            'discovery_launch_failed',
          );
          if (!cleanup.ok) cleanupFailure = cleanup.error;
        } else {
          await this.db
            .update(tasks)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(tasks.id, createdTask.id))
            .catch(() => {});
        }
      }
      if (cleanupFailure) {
        const baseMsg = launchErr instanceof Error ? launchErr.message : String(launchErr);
        throw new Error(
          `隔离沙箱启动失败且工作树回收失败（${cleanupFailure.slice(0, 200)}）：${baseMsg}`,
        );
      }
      throw launchErr;
    } finally {
      this.activeProjectLocks.delete(project.id);
    }
  }

  /**
   * Settles a completed read-only `broad_discovery` turn, parsing `<OPTIMIZATION_FINDINGS_JSON>`
   * and persisting deduplicated findings into `project_optimization_findings` without ever
   * wiping or harming existing backlog entries on failure or empty output.
   */
  async handleBroadDiscoveryTurnSettled(info: {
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
    if (info.sessionId && run.sessionId && info.sessionId !== run.sessionId) {
      return;
    }
    if (this.verifyingRunIds.has(run.id)) return;
    this.verifyingRunIds.add(run.id);
    try {
      const [candTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, info.taskId))
        .limit(1);
      const [project] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, run.projectId))
        .limit(1);
      const [execProjectRow] =
        candTask && project && candTask.projectId !== project.id
          ? await this.db
              .select()
              .from(projects)
              .where(eq(projects.id, candTask.projectId))
              .limit(1)
          : [project];
      const execProject = execProjectRow ?? project ?? null;

      const prevReport =
        run.gateReportJson && typeof run.gateReportJson === 'object'
          ? (run.gateReportJson as Record<string, unknown>)
          : {};
      const retryCount = Number(prevReport.discoveryRetryCount ?? 0);
      const savedPrompt =
        typeof prevReport.discoveryPrompt === 'string' && prevReport.discoveryPrompt.trim()
          ? prevReport.discoveryPrompt
          : null;

      let fullText = '';
      let textExtractionFailed = false;
      if (info.status !== 'failed') {
        try {
          fullText = await this.extractSessionFullAssistantText(
            info.taskId,
            info.sessionId ?? run.sessionId ?? null,
          );
        } catch {
          textExtractionFailed = true;
        }
      }
      const parsedOutcome =
        info.status === 'failed' || textExtractionFailed
          ? null
          : parseStructuredFindingsFromText(fullText, 'OPTIMIZATION_FINDINGS_JSON');
      const discoveryOutcomeStatus:
        | 'parsed'
        | 'session_failed'
        | 'text_extraction_failed'
        | StructuredFindingsParseStatus =
        info.status === 'failed'
          ? 'session_failed'
          : textExtractionFailed
            ? 'text_extraction_failed'
            : (parsedOutcome?.status ?? 'empty_output');

      const discoveryOutcomeLabel =
        discoveryOutcomeStatus === 'session_failed'
          ? '执行异常'
          : discoveryOutcomeStatus === 'empty_output'
            ? '空输出'
            : discoveryOutcomeStatus === 'text_extraction_failed'
              ? '输出文本提取失败'
              : discoveryOutcomeStatus === 'missing_block'
                ? '缺少结构化问题块'
                : discoveryOutcomeStatus === 'invalid_json'
                  ? '结构化问题块 JSON 无法解析'
                  : discoveryOutcomeStatus === 'no_valid_entries'
                    ? '结构化问题块无可解析条目'
                    : '输出异常';

      // 1-time fallback retry when broad discovery fails, emits empty output, or has no
      // extractable structured findings block (a valid empty array `[]` is NOT retried)
      const shouldRetryDiscovery =
        Boolean(project && execProject && candTask && savedPrompt) &&
        retryCount < 1 &&
        discoveryOutcomeStatus !== 'parsed' &&
        this.hub.isHostOnline(candTask!.hostId);

      if (shouldRetryDiscovery && project && execProject && candTask && savedPrompt) {
        const cfg = await this.ensureConfig(project.id, { provisionResident: false }).catch(
          () => null,
        );
        if (cfg) {
          const failedSlotKey = `${execProject.hostId}::${String(run.harness || '').toLowerCase()}::${run.channelId || 'native'}::${String(run.model || '').toLowerCase()}`;
          const excluded = new Set<string>([failedSlotKey]);
          let nextExec = await this.resolveExecutorForRole({
            role: 'scanner',
            cfg,
            project: execProject,
            explicitCrossHostIds: new Set<string>(),
            excludedSlotKeys: excluded,
          }).catch(() => null);
          const nextSlotKey = nextExec
            ? `${execProject.hostId}::${nextExec.harness.toLowerCase()}::${nextExec.channelId || 'native'}::${nextExec.model.toLowerCase()}`
            : null;
          const allowSameSlotRetry = info.status !== 'failed';
          if ((!nextExec || nextSlotKey === failedSlotKey) && allowSameSlotRetry) {
            nextExec = await this.resolveExecutorForRole({
              role: 'scanner',
              cfg,
              project: execProject,
              explicitCrossHostIds: new Set<string>(),
            }).catch(() => null);
          }
          if (nextExec && (allowSameSlotRetry || nextSlotKey !== failedSlotKey)) {
            await this.releaseCandidateSessions(candTask, 'discovery_retry');
            const retryStarted = await this.sessionService.startSessionForTask(
              candTask,
              execProject,
              {
                role: PROJECT_DISCOVERY_ROLE,
                harness: nextExec.harness,
                channelId: nextExec.channelId,
                model: nextExec.model,
                effort: nextExec.effort,
                permissionLevel:
                  candTask.mode === 'worktree' ? 'auto_in_worktree' : 'read_only',
                initialPrompt: savedPrompt,
                userVisiblePrompt: null,
                skipInitialUserEvent: true,
                preserveTaskStatus: true,
              },
            );
            await this.db
              .update(projectOptimizationRuns)
              .set({
                sessionId: retryStarted.id,
                harness: nextExec.harness,
                channelId: nextExec.channelId,
                model: nextExec.model,
                usedFallback: nextExec.usedFallback || nextSlotKey !== failedSlotKey,
                gateReportJson: sanitizePgValue({
                  ...prevReport,
                  runKind: 'broad_discovery',
                  discoveryRetryCount: retryCount + 1,
                  lastDiscoveryOutcome: discoveryOutcomeStatus,
                }) as Record<string, unknown>,
                summary: `全仓深度扫描遭遇${discoveryOutcomeLabel}，已自动切换 ${nextExec.harness}/${nextExec.model} 重试…`,
              })
              .where(eq(projectOptimizationRuns.id, run.id));
            return;
          }
        }
      }

      let cleanupFailure: string | null = null;
      if (candTask) {
        await this.releaseCandidateSessions(candTask, 'discovery_turn_settled');
        if (this.taskService && candTask.mode === 'worktree') {
          const cleanup = await this.discardCandidateTaskForCleanup(
            candTask,
            'discovery_turn_settled',
          );
          if (!cleanup.ok) cleanupFailure = cleanup.error;
        } else {
          await this.db
            .update(tasks)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(tasks.id, candTask.id))
            .catch(() => {});
        }
      }

      const now = new Date();
      const aiSummary = this.compactAssistantExcerpt(fullText);

      if (discoveryOutcomeStatus !== 'parsed' || !project) {
        const finalFailureKind =
          discoveryOutcomeStatus !== 'parsed'
            ? discoveryOutcomeStatus
            : 'project_missing';
        const failureSummary =
          finalFailureKind === 'session_failed'
            ? '全仓深度扫描会话异常失败，既有问题池未受影响'
            : finalFailureKind === 'project_missing'
              ? '全仓深度扫描对应项目已不存在，既有问题池未受影响'
              : finalFailureKind === 'empty_output'
                ? `全仓深度扫描未完成：连续输出为空${retryCount > 0 ? `（已重试 ${retryCount} 次仍未取得有效结果）` : ''}，未确认仓库完成检查，既有问题池保持完好`
                : finalFailureKind === 'text_extraction_failed'
                  ? `全仓深度扫描未完成：输出文本提取失败${retryCount > 0 ? `（已重试 ${retryCount} 次）` : ''}，既有问题池保持完好`
                  : finalFailureKind === 'missing_block'
                    ? `全仓深度扫描未完成：未输出 <OPTIMIZATION_FINDINGS_JSON> 结构化问题块${retryCount > 0 ? `（已重试 ${retryCount} 次）` : ''}，未确认仓库完成检查，既有问题池保持完好`
                    : finalFailureKind === 'invalid_json'
                      ? `全仓深度扫描未完成：结构化问题块 JSON 无法解析${retryCount > 0 ? `（已重试 ${retryCount} 次）` : ''}，未确认仓库完成检查，既有问题池保持完好`
                      : `全仓深度扫描未完成：结构化问题块无可解析条目${retryCount > 0 ? `（已重试 ${retryCount} 次）` : ''}，未确认仓库完成检查，既有问题池保持完好`;
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            summary: failureSummary,
            gateReportJson: sanitizePgValue({
              runKind: 'broad_discovery',
              sessionFailed: finalFailureKind === 'session_failed',
              discoveryFailureKind: finalFailureKind,
              discoveryFailureReason: failureSummary,
              discoveredFindingsCount: 0,
              discoveryRetryCount: retryCount,
              ...(aiSummary ? { aiSummary } : {}),
              ...(cleanupFailure
                ? { cleanupFailure: { at: now.toISOString(), error: cleanupFailure.slice(0, 300) } }
                : {}),
            }) as Record<string, unknown>,
            completedAt: now,
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }

      const parsed = parsedOutcome?.items ?? [];
      const repoKey = canonicalProjectRepoKey(project);
      const ingested = await this.ingestParsedFindings({
        projectId: project.id,
        canonicalRepoKey: repoKey,
        sourceRunId: run.id,
        parsed,
      });

      const surfaceDesc = [
        ingested.bySurface.ui_ux > 0 ? `界面/交互 ${ingested.bySurface.ui_ux}` : null,
        ingested.bySurface.cloud > 0 ? `Cloud ${ingested.bySurface.cloud}` : null,
        ingested.bySurface.host > 0 ? `Go Host ${ingested.bySurface.host}` : null,
        ingested.bySurface.boundary + ingested.bySurface.tests > 0
          ? `边界/测试 ${ingested.bySurface.boundary + ingested.bySurface.tests}`
          : null,
      ]
        .filter(Boolean)
        .join(' · ');

      const summary =
        ingested.insertedCount > 0
          ? `全仓深度扫描完成：新入池 ${ingested.insertedCount} 项待优化问题（${surfaceDesc || '多维度'}）${ingested.skippedDuplicates > 0 ? `，自动去重 ${ingested.skippedDuplicates} 项` : ''}`
          : ingested.skippedDuplicates > 0
            ? `全仓深度扫描完成：识别 ${ingested.skippedDuplicates} 项问题均已在问题池或近期已解决（零重复入池）`
            : '全仓深度扫描完成：本次检查未发现需入池的问题（合法零发现，既有问题池保持完好）';

      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'clean_noop',
          gateReportJson: sanitizePgValue({
            runKind: 'broad_discovery',
            discoveryOutcome: 'parsed',
            parsedEntryCount: parsedOutcome?.rawEntryCount ?? 0,
            discoveredFindingsCount: ingested.insertedCount,
            skippedDuplicates: ingested.skippedDuplicates,
            bySurface: ingested.bySurface,
            insertedFindingIds: ingested.insertedIds,
            discoveryRetryCount: retryCount,
            ...(aiSummary ? { aiSummary } : {}),
            ...(cleanupFailure
              ? { cleanupFailure: { at: now.toISOString(), error: cleanupFailure.slice(0, 300) } }
              : {}),
          }) as Record<string, unknown>,
          summary,
          completedAt: now,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    } finally {
      this.verifyingRunIds.delete(run.id);
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
    }
  }

  /**
   * Low-watermark scheduled backlog refill predicate (`system:cron` only):
   * triggers a read-only 4-quadrant `broad_discovery` run (8-14 findings) when actionable
   * `open` findings drop below `BACKLOG_LOW_WATERMARK` (4) AND no `broad_discovery` run
   * has been attempted within `BROAD_DISCOVERY_COOLDOWN_MS` (18h, preventing infinite loops
   * on clean repositories).
   */
  async shouldAutoRunBroadDiscovery(projectId: string, nowMs = Date.now()): Promise<boolean> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) return false;

    const cfg = await this.ensureConfig(project.id, { provisionResident: false }).catch(() => null);
    if (
      !cfg ||
      !cfg.enabled ||
      cfg.pipelineMode !== 'multi_agent_6role' ||
      cfg.executionMode !== 'isolated_worktree'
    ) {
      return false;
    }

    const [activeRun] = await this.db
      .select({ id: projectOptimizationRuns.id })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, project.id),
          inArray(projectOptimizationRuns.status, ['running', 'verifying']),
        ),
      )
      .limit(1);
    if (activeRun) return false;

    // Valve 1 + Valve 3: Never trigger broad discovery while draining backlog or when pending review queue is capped
    const [drainState, pendingReviewCount] = await Promise.all([
      this.readDrainState(project.id).catch(() => null),
      this.countPendingReviewRuns(project.id).catch(() => 0),
    ]);
    if (drainState?.active) return false;
    if (pendingReviewCount >= MAX_PENDING_REVIEW_CARDS_GLOBAL) return false;

    const repoKey = canonicalProjectRepoKey(project);
    // Filter attemptCount < 3 in SQL BEFORE the low-watermark cap; otherwise a prefix of
    // paused attemptCount >= 3 rows could hide later actionable findings and cause extra refills.
    const actionableOpenRows = await this.db
      .select({ id: projectOptimizationFindings.id })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
          eq(projectOptimizationFindings.status, 'open'),
          lt(projectOptimizationFindings.attemptCount, 3),
        ),
      )
      .limit(BACKLOG_LOW_WATERMARK);
    if (actionableOpenRows.length >= BACKLOG_LOW_WATERMARK) return false;

    const [latestDiscovery] = await this.db
      .select({ createdAt: projectOptimizationRuns.createdAt })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, project.id),
          eq(projectOptimizationRuns.auditDimension, BROAD_DISCOVERY_DIMENSION),
        ),
      )
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(1);
    if (latestDiscovery?.createdAt) {
      const ts =
        latestDiscovery.createdAt instanceof Date
          ? latestDiscovery.createdAt.getTime()
          : Date.parse(String(latestDiscovery.createdAt));
      if (Number.isFinite(ts) && nowMs - ts < BROAD_DISCOVERY_COOLDOWN_MS) {
        return false;
      }
    }

    return true;
  }

  async hasActiveRunForProject(projectId: string): Promise<boolean> {
    await this.reconcileStaleRuns(projectId).catch(() => {});
    if (this.activeProjectLocks.has(projectId)) return true;
    const [existing] = await this.db
      .select({ id: projectOptimizationRuns.id })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, projectId),
          inArray(projectOptimizationRuns.status, ['running', 'verifying']),
        ),
      )
      .limit(1);
    return Boolean(existing);
  }

  async createFeedbackFinding(opts: {
    projectId: string;
    feedbackId: string;
    kind: FeedbackKind;
    message: string;
    hasAttachments: boolean;
    context?: FeedbackClientContext | null;
  }): Promise<{ findingId: string; featureNodeKey: string | null; surface: OptimizationFindingSurface }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .limit(1);
    if (!project) {
      throw new Error('Target project not found');
    }
    const repoKey = canonicalProjectRepoKey(project);
    const featureTree = await this.ensureFeatureTree(project.id, { refreshSignals: false }).catch(
      () => null,
    );
    const allNodes = featureTree ? flattenFeatureTreeNodes(featureTree) : [];
    const featureNodeKey = inferFeatureNodeKeyForFeedback(allNodes, {
      message: opts.message,
      kind: opts.kind,
      hasAttachments: opts.hasAttachments,
      context: opts.context,
    });
    const matchedNode = featureNodeKey
      ? (allNodes.find((n) => n.nodeKey === featureNodeKey) ?? null)
      : null;
    const surface = inferFeedbackSurface({
      message: opts.message,
      kind: opts.kind,
      hasAttachments: opts.hasAttachments,
      context: opts.context,
    });
    const disposalTrack: OptimizationFindingTrack =
      surface === 'ui_ux' || opts.hasAttachments ? 'ui_review_card' : 'auto_fix';
    const auditDimension = matchedNode
      ? mapFeatureNodeToAuditDimensionSlug(matchedNode)
      : surface === 'ui_ux'
        ? 'web-visible-ui-ux'
        : 'edge-boundary-resilience';
    const kindPrefix = opts.kind === 'optimization' ? '[用户优化建议]' : '[用户问题反馈]';
    const redactedMsg = redactLearningSecrets(opts.message.trim()).text;
    const cleanSnippet = neutralizeEmbeddedSlashCommands(redactedMsg).replace(/\s+/g, ' ');
    const title = `${kindPrefix} ${cleanSnippet.slice(0, 120)}`;
    const ctxLine = formatFeedbackContextSummary(opts.context);
    const description = [
      neutralizeEmbeddedSlashCommands(redactedMsg).slice(0, 1600),
      ...(ctxLine ? [`上下文：${neutralizeEmbeddedSlashCommands(redactLearningSecrets(ctxLine).text)}`] : []),
    ].join('\n');
    const filePaths = matchedNode
      ? [...matchedNode.webPaths, ...matchedNode.cloudPaths, ...matchedNode.hostPaths].slice(0, 4)
      : [];
    const findingId = `pof_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();
    await this.db
      .insert(projectOptimizationFindings)
      .values({
        id: findingId,
        projectId: project.id,
        canonicalRepoKey: repoKey,
        fingerprint: `fb:${opts.feedbackId}`,
        auditDimension,
        featureNodeKey,
        surface,
        disposalTrack,
        severity: 'high',
        title,
        description,
        evidence: `feedback:${opts.feedbackId}${opts.hasAttachments ? ' (含截图附件)' : ''}`,
        filePathsJson: sanitizePgValue(filePaths) as string[],
        status: 'open',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    return { findingId, featureNodeKey, surface };
  }

  private async resolveConcurrentStartLock(
    projectId: string,
  ): Promise<ProjectOptimizationRunView> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const [active] = await this.db
        .select()
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, projectId),
            inArray(projectOptimizationRuns.status, ['running', 'verifying']),
          ),
        )
        .orderBy(desc(projectOptimizationRuns.createdAt))
        .limit(1);
      if (active) return serializeProjectOptimizationRun(active);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('该项目自优化运行正在启动中，请稍后重试');
  }

  /**
   * Module A2-2: Starts an isolated `git worktree` autonomous optimization run for ANY project.
   * Never touches the user's `main_dir` dirty working tree!
   */
  async startIsolatedOptimizationRun(opts: {
    projectId: string;
    auditDimensionSlug?: string | null;
    featureNodeKey?: string | null;
    domainKey?: string | null;
    pipelineMode?: ProjectPipelineMode | null;
    customFocus?: string | null;
    findingIds?: string[] | null;
    attachments?: AttachmentPayload[] | null;
    feedbackMeta?: {
      feedbackId: string;
      kind: FeedbackKind;
      message: string;
      context?: FeedbackClientContext | null;
    } | null;
    maxConcurrentRuns?: number;
    /** In-worktree parallel Implementer worker concurrency (1=serial, 2-3=parallel file-disjoint shards). */
    inWorktreeConcurrency?: number | null;
    megaBatchMeta?: {
      batchSize: number;
      batchIndex?: number;
      totalPlannedBatches?: number;
    } | null;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<ProjectOptimizationRunView> {
    return this.startOnce(opts.projectId, () => this.startIsolatedOptimizationRunInner(opts));
  }

  private async startIsolatedOptimizationRunInner(
    opts: Parameters<ProjectSelfOptimizationEngine['startIsolatedOptimizationRun']>[0],
  ): Promise<ProjectOptimizationRunView> {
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

    // Valve 3: Global pending-review hard cap & active-drain mutual exclusion for ALL automatic `system:*` callers
    // (explicit manual human clicks & interactive `/feedback` runs remain unrestricted).
    const isAutoSystemCaller = opts.actor.startsWith('system:') && !opts.feedbackMeta;
    if (isAutoSystemCaller) {
      const pendingReviewCount = await this.countPendingReviewRuns(project.id).catch(() => 0);
      if (pendingReviewCount >= MAX_PENDING_REVIEW_CARDS_GLOBAL) {
        throw new Error(
          `待人工确认的自优化提案已达全局上限 (${pendingReviewCount}/${MAX_PENDING_REVIEW_CARDS_GLOBAL})，已暂缓自动巡检，请先合入或清理提案`,
        );
      }
      if (!opts.megaBatchMeta) {
        const drainState = await this.readDrainState(project.id).catch(() => null);
        if (drainState?.active) {
          throw new Error('当前项目正在执行管家持续清池，已拦截重复的自动巡检启动');
        }
      }
    }

    // Single-flight guard per project
    if (this.activeProjectLocks.has(project.id)) {
      return this.resolveConcurrentStartLock(project.id);
    }

    const effectiveMaxConcurrent = Math.max(
      1,
      Math.min(
        MAX_DRAIN_PARALLEL_CONCURRENCY,
        Math.floor(opts.maxConcurrentRuns ?? 1),
      ),
    );

    const existingActiveRows = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, project.id),
          inArray(projectOptimizationRuns.status, ['running', 'verifying']),
        ),
      )
      .orderBy(desc(projectOptimizationRuns.createdAt))
      .limit(effectiveMaxConcurrent + 1);
    if (existingActiveRows.length >= effectiveMaxConcurrent) {
      return serializeProjectOptimizationRun(existingActiveRows[0]!);
    }
    if (this.activeProjectLocks.has(project.id)) {
      return this.resolveConcurrentStartLock(project.id);
    }

    this.activeProjectLocks.add(project.id);
    let createdCandidateTask: TaskRow | null = null;
    let createdRunRow = false;
    const runId = `por_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let claimedFindings: ProjectOptimizationFindingView[] = [];
    let markedFeatureNodeKey: string | null = null;
    try {
      const cfg = await this.ensureConfig(project.id, { provisionResident: false });
      const explicitCrossHostIds = new Set<string>();
      const addCrossHostIfPresent = (slot?: ExecutorFallbackSlot | null) => {
        if (!slot || slot.channelId || !slot.hostId?.trim()) return;
        const hId = slot.hostId.trim();
        if (hId !== project.hostId && siblingByHostId.has(hId)) {
          explicitCrossHostIds.add(hId);
        }
      };
      addCrossHostIfPresent(cfg.primaryExecutor);
      for (const fb of cfg.fallbackExecutors) addCrossHostIfPresent(fb);
      for (const role of OPTIMIZATION_AGENT_ROLES) {
        addCrossHostIfPresent(cfg.roleExecutors?.[role] ?? null);
      }
      if (!this.hub.isHostOnline(project.hostId) && explicitCrossHostIds.size === 0) {
        throw new Error('Target host is currently offline; cannot launch isolated optimization worktree');
      }

      // Ensure Feature Tree and pick target executable leaf (explicit L3 slice > L2 module auto-routes to best L3 slice > L1 domain > finding > cold-zone weighted auto pick)
      const [featureTree, pendingReviewRows] = await Promise.all([
        this.ensureFeatureTree(project.id, { refreshSignals: true }),
        this.db
          .select({ featureNodeKey: projectOptimizationRuns.featureNodeKey })
          .from(projectOptimizationRuns)
          .where(
            and(
              eq(projectOptimizationRuns.projectId, project.id),
              eq(projectOptimizationRuns.status, 'review_ready'),
            ),
          ),
      ]);
      const pendingReviewNodeKeys = new Set(
        pendingReviewRows
          .map((r) => r.featureNodeKey)
          .filter((k): k is string => typeof k === 'string' && k.trim().length > 0),
      );
      const allNodes = featureTree ? flattenFeatureTreeNodes(featureTree) : [];
      const activePipelineMode: ProjectPipelineMode =
        opts.pipelineMode ?? cfg.pipelineMode ?? 'multi_agent_6role';
      const explicitFindingRows =
        opts.findingIds && opts.findingIds.length > 0
          ? await this.db
              .select({
                featureNodeKey: projectOptimizationFindings.featureNodeKey,
                filePathsJson: projectOptimizationFindings.filePathsJson,
                auditDimension: projectOptimizationFindings.auditDimension,
                severity: projectOptimizationFindings.severity,
                attemptCount: projectOptimizationFindings.attemptCount,
                createdAt: projectOptimizationFindings.createdAt,
              })
              .from(projectOptimizationFindings)
              .where(
                inArray(
                  projectOptimizationFindings.id,
                  opts.findingIds.slice(0, opts.megaBatchMeta ? MAX_MEGA_BATCH_FINDINGS : 8),
                ),
              )
          : [];
      const explicitLeadFinding =
        [...explicitFindingRows].sort(compareOptimizationFindingPriority)[0] ?? null;
      let chosenFeatureNode: ProjectFeatureNodeView | null = null;
      let nodeSelectionReason: string | null = null;

      if (opts.featureNodeKey?.trim()) {
        const directMatch =
          allNodes.find((n) => n.nodeKey === opts.featureNodeKey!.trim()) ?? null;
        if (!directMatch) {
          throw new Error(`Feature tree node not found: ${opts.featureNodeKey}`);
        }
        if (directMatch.children && directMatch.children.length > 0) {
          const pickedChild = selectNextFeatureNodeForScan(allNodes, {
            parentNodeKey: directMatch.nodeKey,
            allowCooldownFallback: true,
            pendingReviewNodeKeys,
          });
          if (!pickedChild) throw new Error('No available feature slice in this module');
          chosenFeatureNode = pickedChild.node;
          nodeSelectionReason = `模块定向巡检 → 路由至优先 L3 切片（${pickedChild.reason}）`;
        } else {
          chosenFeatureNode = directMatch;
          nodeSelectionReason =
            directMatch.depth === 3 ? '人工定向点选 L3 原子切片与微规格卡' : '人工定向点选功能节点';
        }
      } else if (opts.domainKey?.trim()) {
        const picked = selectNextFeatureNodeForScan(allNodes, {
          domainKey: opts.domainKey.trim(),
          allowCooldownFallback: true,
          pendingReviewNodeKeys,
        });
        if (!picked) {
          throw new Error(`No available feature node found in domain: ${opts.domainKey}`);
        }
        chosenFeatureNode = picked.node;
        nodeSelectionReason = `功能域定向巡检（${picked.reason}）`;
      } else if (opts.feedbackMeta && allNodes.length > 0) {
        const inferredKey = inferFeatureNodeKeyForFeedback(allNodes, {
          message: opts.feedbackMeta.message,
          kind: opts.feedbackMeta.kind,
          hasAttachments: Boolean(opts.attachments && opts.attachments.length > 0),
          context: opts.feedbackMeta.context,
        });
        const matched = inferredKey ? (allNodes.find((n) => n.nodeKey === inferredKey) ?? null) : null;
        chosenFeatureNode =
          matched ??
          selectNextFeatureNodeForScan(allNodes, {
            allowCooldownFallback: true,
            pendingReviewNodeKeys,
          })?.node ??
          null;
        nodeSelectionReason = `用户反馈智能路由（${opts.feedbackMeta.feedbackId}）`;
      } else if (opts.findingIds && opts.findingIds.length > 0) {
        const leadFiles = Array.isArray(explicitLeadFinding?.filePathsJson)
          ? (explicitLeadFinding!.filePathsJson as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        const fileMatchedKey = matchPathsToFeatureNodeKey(allNodes, leadFiles);
        const rawKey =
          fileMatchedKey || explicitLeadFinding?.featureNodeKey || null;
        const matched = rawKey ? (allNodes.find((n) => n.nodeKey === rawKey) ?? null) : null;
        const parentNodeKey = matched?.children?.length ? matched.nodeKey : null;
        const candidates = matched && !parentNodeKey ? [matched] : allNodes;
        chosenFeatureNode =
          selectNextFeatureNodeForScan(candidates, {
            parentNodeKey,
            allowCooldownFallback: true,
            pendingReviewNodeKeys,
          })?.node ?? null;
        if (!chosenFeatureNode && !isAutoSystemCaller) {
          // Manual owner-triggered repair of an explicit finding may override slice failure backoff
          chosenFeatureNode =
            matched && !parentNodeKey
              ? matched
              : (matched?.children?.[0] ?? matched ?? allNodes[0] ?? null);
        }
        nodeSelectionReason = '围绕待修问题池关联功能节点';
      } else if (allNodes.length > 0) {
        const picked = selectNextFeatureNodeForScan(allNodes, {
          allowCooldownFallback: true,
          pendingReviewNodeKeys,
        });
        if (picked) {
          chosenFeatureNode = picked.node;
          nodeSelectionReason = picked.reason;
        } else if (!isAutoSystemCaller) {
          // Manual owner-triggered run may explicitly override failure backoff / pending-review dedup
          chosenFeatureNode = allNodes[0]!;
          nodeSelectionReason = '人工手动触发巡检（覆盖冷却/退避）';
        }
      }
      if (!chosenFeatureNode && activePipelineMode === 'multi_agent_6role') {
        throw new Error('No available feature node for this scan');
      }
      if (
        isAutoSystemCaller &&
        !opts.featureNodeKey?.trim() &&
        !opts.domainKey?.trim() &&
        !(opts.findingIds && opts.findingIds.length > 0) &&
        chosenFeatureNode &&
        pendingReviewNodeKeys.has(chosenFeatureNode.nodeKey)
      ) {
        throw new Error(
          `功能节点 ${chosenFeatureNode.nodeKey} 已有待人工确认的合入提案，已跳过重复自动巡检`,
        );
      }
      const activeMicroSpecCard: FeatureMicroSpecCard | null = chosenFeatureNode?.microSpec ?? null;
      const siblingMicroSpecs: SiblingMicroSpecSummary[] = chosenFeatureNode
        ? buildSiblingMicroSpecSummaries(allNodes, chosenFeatureNode)
        : [];

      const dims = this.bridge.getAuditDimensions();
      let explicitDimSlug = opts.auditDimensionSlug ?? null;
      if (!explicitDimSlug && opts.findingIds && opts.findingIds.length > 0) {
        if (explicitLeadFinding?.auditDimension) {
          explicitDimSlug = explicitLeadFinding.auditDimension;
        }
      }
      if (
        !explicitDimSlug &&
        chosenFeatureNode &&
        (activePipelineMode === 'multi_agent_6role' || opts.featureNodeKey || opts.domainKey)
      ) {
        explicitDimSlug = mapFeatureNodeToAuditDimensionSlug(chosenFeatureNode);
      }
      const chosenDim =
        (explicitDimSlug ? dims.find((d) => d.slug === explicitDimSlug) : undefined) ??
        dims[cfg.rotationCursor % dims.length]!;

      claimedFindings = await this.claimFindingsForRun({
        canonicalRepoKey: repoKey,
        runId,
        auditDimensionSlug: chosenDim.slug,
        explicitFindingIds: opts.findingIds,
        allowMultiClaim: Boolean(opts.megaBatchMeta),
        featureNode: activePipelineMode === 'multi_agent_6role' ? chosenFeatureNode : null,
        allFeatureNodes: allNodes,
      }).catch(() => []);

      if (opts.findingIds && opts.findingIds.length > 0 && claimedFindings.length === 0) {
        throw new Error('所选问题已被其他运行认领、已关闭或不可重复执行，请刷新问题池后重试');
      }

      const nonFrontendSlice = isNonFrontendFeatureSlice(chosenFeatureNode, activeMicroSpecCard);
      const hasFeedbackAttachments = Boolean(opts.attachments && opts.attachments.length > 0);
      const feedbackSurface = opts.feedbackMeta
        ? inferFeedbackSurface({
            message: opts.feedbackMeta.message,
            kind: opts.feedbackMeta.kind,
            hasAttachments: hasFeedbackAttachments,
            context: opts.feedbackMeta.context,
          })
        : null;
      const isVisibleUiTrack =
        (!nonFrontendSlice &&
          (chosenDim.slug === 'web-visible-ui-ux' ||
            claimedFindings.some((f) => f.disposalTrack === 'ui_review_card'))) ||
        feedbackSurface === 'ui_ux' ||
        hasFeedbackAttachments;

      const resolvedExec = await this.resolveExecutorForRole({
        role: 'scanner',
        cfg,
        project,
        explicitCrossHostIds,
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
      let baselineSync: OptimizationBaselineSyncInfo | null = null;

      if (cfg.executionMode === 'isolated_worktree') {
        const wtRes = await this.hub.requestHost<{
          worktreePath: string;
          branchName: string;
          baseBranch: string;
          mode: string;
          baselineSyncStatus?: string;
          baselineLocalAhead?: number;
          baselineRemoteAhead?: number;
          baselineHeadSha?: string;
        }>(
          execProject.hostId,
          createWSFrame<WorktreeCreateCommand>('git.worktree.create', {
            taskId: candidateTaskId,
            repoPath: execProject.repoPath,
            baseBranch,
            mode: 'worktree',
            skipSetupScript: true,
            syncRemote: cfg.syncRemoteBeforeRun !== false,
          }),
          90_000,
        );
        worktreePath = wtRes.worktreePath || execProject.repoPath;
        branchName = wtRes.branchName?.trim() || branchName;
        if (wtRes.mode === 'main_dir') worktreeMode = 'main_dir';
        if (wtRes.baselineSyncStatus) {
          const validStatuses = new Set([
            'synced',
            'fast_forwarded',
            'branched_from_origin',
            'local_ahead',
            'diverged',
            'fetch_skipped',
          ]);
          baselineSync = {
            status: (validStatuses.has(wtRes.baselineSyncStatus)
              ? wtRes.baselineSyncStatus
              : 'fetch_skipped') as OptimizationBaselineSyncInfo['status'],
            localAhead: Number(wtRes.baselineLocalAhead ?? 0),
            remoteAhead: Number(wtRes.baselineRemoteAhead ?? 0),
            headSha: wtRes.baselineHeadSha ?? null,
          };
        }
      } else {
        worktreeMode = 'main_dir';
        branchName = baseBranch;
      }

      const effectiveDisposalPolicy: ProjectDisposalPolicy =
        baselineSync?.status === 'diverged'
          ? 'review_card'
          : isVisibleUiTrack && cfg.uiDisposalPolicy === 'review_card'
            ? 'review_card'
            : cfg.disposalPolicy;

      // Stage user feedback screenshots & brief into git-excluded `.agents/task/` inside the isolated worktree
      // so every role in the 6-agent pipeline can inspect them without ever polluting `git diff`!
      const stagedAttachmentPaths: string[] = [];
      const feedbackAttachments = Array.isArray(opts.attachments) ? opts.attachments.slice(0, 4) : [];
      if (
        (feedbackAttachments.length > 0 || opts.feedbackMeta) &&
        worktreePath &&
        this.hub.isHostOnline(execProject.hostId)
      ) {
        const fbTag = opts.feedbackMeta?.feedbackId
          ? opts.feedbackMeta.feedbackId.replace(/[^a-zA-Z0-9_-]+/g, '')
          : shortId;
        for (let i = 0; i < feedbackAttachments.length; i++) {
          const att = feedbackAttachments[i]!;
          const extMatch = att.name.match(/\.(png|jpe?g|webp|gif)$/i);
          const ext = extMatch
            ? extMatch[1]!.toLowerCase()
            : att.mimeType.toLowerCase().includes('jpeg')
              ? 'jpg'
              : 'png';
          const relPath = `attachments/${fbTag}_${i + 1}.${ext}`;
          const written = await this.hub
            .requestHost<{ path?: string }>(
              execProject.hostId,
              createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                worktreePath,
                relPath,
                content: att.dataBase64,
                isBase64: true,
              }),
              20_000,
            )
            .catch(() => null);
          if (written?.path) {
            stagedAttachmentPaths.push(`.agents/task/${relPath}`);
          }
        }
        if (opts.feedbackMeta) {
          const briefMd = buildFeedbackBriefMarkdown({
            feedbackId: opts.feedbackMeta.feedbackId,
            kind: opts.feedbackMeta.kind,
            message: opts.feedbackMeta.message,
            context: opts.feedbackMeta.context,
            stagedAttachmentPaths,
          });
          await this.hub
            .requestHost<{ path?: string }>(
              execProject.hostId,
              createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                worktreePath,
                relPath: 'feedback-brief.md',
                content: briefMd,
                isBase64: false,
              }),
              10_000,
            )
            .catch(() => null);
        }
      }
      const userFeedbackCtx: UserFeedbackPipelineContext | null = opts.feedbackMeta
        ? {
            feedbackId: opts.feedbackMeta.feedbackId,
            kind: opts.feedbackMeta.kind,
            message: redactLearningSecrets(opts.feedbackMeta.message.trim()).text,
            contextSummary: formatFeedbackContextSummary(opts.feedbackMeta.context) || null,
            stagedAttachmentPaths,
          }
        : null;

      // Single-Worktree Mega-Batch mode: active whenever >= 4 findings are merged OR explicitly launched from
      // the 50-finding serial drain (with >= 2 findings or batchSize context). Stages the full up-to-50
      // findings manifest into git-excluded `.agents/task/mega-batch-findings.md` inside the shared worktree.
      const resolvedInWorktreeConcurrency = Math.max(
        1,
        Math.min(
          MAX_DRAIN_PARALLEL_CONCURRENCY,
          typeof opts.inWorktreeConcurrency === 'number' && Number.isFinite(opts.inWorktreeConcurrency)
            ? Math.floor(opts.inWorktreeConcurrency)
            : claimedFindings.length >= 4
              ? 3
              : 1,
        ),
      );
      const isMegaBatchRun =
        claimedFindings.length >= 4 ||
        (Boolean(opts.megaBatchMeta) && claimedFindings.length >= 2);
      const megaBatchCtx: MegaBatchContext | null = isMegaBatchRun
        ? {
            enabled: true,
            findingCount: claimedFindings.length,
            inWorktreeConcurrency: resolvedInWorktreeConcurrency,
            batchSize: normalizeMegaBatchSize(opts.megaBatchMeta?.batchSize),
            ...(opts.megaBatchMeta?.batchIndex ? { batchIndex: opts.megaBatchMeta.batchIndex } : {}),
            ...(opts.megaBatchMeta?.totalPlannedBatches
              ? { totalPlannedBatches: opts.megaBatchMeta.totalPlannedBatches }
              : {}),
            manifestPath: MEGA_BATCH_MANIFEST_REL_PATH,
          }
        : null;
      if (megaBatchCtx && worktreePath && this.hub.isHostOnline(execProject.hostId)) {
        const manifestMd = buildMegaBatchFindingsManifestMarkdown(
          claimedFindings.map((f) => ({
            id: f.id,
            severity: f.severity,
            surface: f.surface,
            auditDimension: f.auditDimension,
            featureNodeKey: f.featureNodeKey ?? null,
            title: f.title,
            description: f.description,
            evidence: f.evidence,
            filePaths: f.filePaths,
          })),
          {
            projectName: project.name,
            runId,
            batchIndex: megaBatchCtx.batchIndex,
            totalPlannedBatches: megaBatchCtx.totalPlannedBatches,
            inWorktreeConcurrency: megaBatchCtx.inWorktreeConcurrency,
          },
        );
        await this.hub
          .requestHost<{ path?: string }>(
            execProject.hostId,
            createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
              worktreePath,
              relPath: 'mega-batch-findings.md',
              content: manifestMd,
              isBase64: false,
            }),
            5_000,
          )
          .catch(() => null);
      }

      const now = new Date();
      const hiddenArchiveTs = new Date(0);
      await this.db.insert(tasks).values({
        id: candidateTaskId,
        projectId: execProject.id,
        hostId: execProject.hostId,
        title: `自优化沙箱 · ${execProject.name} (${chosenFeatureNode?.nodeKey || chosenDim.slug})`,
        description: `Isolated self-optimization sandbox for ${execProject.name} [${chosenFeatureNode?.title || chosenDim.title}]`,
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
          pipelineMode: activePipelineMode,
          auditDimension: chosenDim.slug,
          featureNodeKey: chosenFeatureNode?.nodeKey ?? null,
          disposalPolicy: effectiveDisposalPolicy,
          isVisibleUiTrack,
          claimedFindingIds: claimedFindings.map((f) => f.id),
        },
        role:
          activePipelineMode === 'multi_agent_6role'
            ? OPTIMIZATION_ROLE_SESSION_NAMES.scanner
            : PROJECT_OPTIMIZER_ROLE,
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
      const claimedLines =
        megaBatchCtx && claimedFindings.length > 6
          ? claimedFindings.map(
              (f, idx) =>
                `  ${idx + 1}. \`${f.id}\` [${f.severity.toUpperCase()} · ${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title).slice(0, 96)}${f.filePaths.length > 0 ? ` (${f.filePaths.slice(0, 2).map((p) => `\`${p}\``).join(', ')})` : ''}`,
            )
          : claimedFindings.map((f, idx) =>
              [
                `  ${idx + 1}. **[${f.severity.toUpperCase()} · ${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title)}**`,
                `     - 目标文件：${f.filePaths.map((p) => `\`${p}\``).join(', ')}`,
                `     - 问题描述与改动目标：${neutralizeEmbeddedSlashCommands(f.description).slice(0, 320)}`,
                ...(f.evidence ? [`     - 源码实证：${neutralizeEmbeddedSlashCommands(f.evidence).slice(0, 220)}`] : []),
              ].join('\n'),
            );

      let prompt: string;
      let stage1RoleName: string;
      let stage1Permission: 'read_only' | 'auto_in_worktree';
      if (activePipelineMode === 'multi_agent_6role' && chosenFeatureNode) {
        stage1RoleName = OPTIMIZATION_ROLE_SESSION_NAMES.scanner;
        // Run read-only roles with `auto_in_worktree` inside physically isolated worktrees so
        // Antigravity ACP never aborts read-only search commands (`Get-ChildItem`/`Select-String`/`rg`)
        // mid-turn with 0-byte output; Cloud enforces deterministic zero-diff file immutability.
        stage1Permission =
          worktreeMode === 'worktree' && cfg.executionMode !== 'main_dir_readonly_report'
            ? 'auto_in_worktree'
            : 'read_only';
        // Surface existing open/in-progress module findings so Stage ① L2 co-scan never re-reports duplicates
        const moduleExistingRows = await this.db
          .select({
            id: projectOptimizationFindings.id,
            status: projectOptimizationFindings.status,
            surface: projectOptimizationFindings.surface,
            title: projectOptimizationFindings.title,
            featureNodeKey: projectOptimizationFindings.featureNodeKey,
            filePathsJson: projectOptimizationFindings.filePathsJson,
          })
          .from(projectOptimizationFindings)
          .where(
            and(
              eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
              inArray(projectOptimizationFindings.status, ['open', 'in_progress']),
            ),
          )
          .orderBy(desc(projectOptimizationFindings.createdAt))
          .limit(60)
          .catch(() => []);
        const claimedIdSet = new Set(claimedFindings.map((c) => c.id));
        const modParentPrefix = chosenFeatureNode.parentNodeKey
          ? `${chosenFeatureNode.parentNodeKey}.`
          : null;
        const existingModuleFindingLines = moduleExistingRows
          .filter((r) => {
            if (claimedIdSet.has(r.id)) return false;
            if (r.featureNodeKey === chosenFeatureNode.nodeKey) return true;
            if (modParentPrefix && r.featureNodeKey?.startsWith(modParentPrefix)) return true;
            if (
              chosenFeatureNode.parentNodeKey &&
              r.featureNodeKey === chosenFeatureNode.parentNodeKey
            ) {
              return true;
            }
            return false;
          })
          .slice(0, 10)
          .map((r) => {
            const firstFile =
              Array.isArray(r.filePathsJson) && typeof r.filePathsJson[0] === 'string'
                ? r.filePathsJson[0]
                : '';
            return `  - [${r.status}/${r.surface}] ${neutralizeEmbeddedSlashCommands(r.title)}${firstFile ? ` (\`${firstFile}\`)` : ''}`;
          });
        prompt = buildScannerRolePrompt({
          projectName: project.name,
          branchName,
          featureNode: chosenFeatureNode,
          activeMicroSpecCard,
          siblingMicroSpecs,
          auditDimensionTitle: chosenDim.title,
          auditDimensionIndex: chosenDim.index,
          totalDimensions: dims.length,
          disposalPolicy: effectiveDisposalPolicy,
          claimedLines,
          existingModuleFindingLines,
          foundationBrief,
          digestMd,
          hotspotLines,
          blacklistEntries,
          customFocus: opts.customFocus,
          userFeedback: userFeedbackCtx,
          megaBatch: megaBatchCtx,
        });
      } else {
        stage1RoleName = PROJECT_OPTIMIZER_ROLE;
        stage1Permission =
          cfg.executionMode === 'main_dir_readonly_report' ? 'read_only' : 'auto_in_worktree';
        const rulesSection = isVisibleUiTrack
          ? [
              '### 显性界面呈现与交互体验升级守则（`web-visible-ui-ux` 专属轨道）',
              '1. **必须产出用户肉眼可感知的前端 UI 或交互流程升级**：必须真实修改 `apps/web/src/` 下的生产组件（`.tsx`）或主题样式（`theme.css`），严禁只提交 `*.test.*` 单测文件或仅加 1 行不可见键盘防御充数（Gate 2 将校验非测试前端生产文件改动）。',
              '2. **聚焦高体感体验痛点**：优先解决状态黑盒与可观测性缺失、操作路径绕路/断裂、异常/阻塞/空态缺少直观反馈与一键恢复 CTA、信息层级拥挤，以及 Desktop `1280px` 与 Mobile `375px/320px` 舒适排版；颜色全部使用语义 CSS 变量以兼容 6 套主题，严守 `.v5-mobile-icon-dock` 严格 5 个直接子节点与输入框 `isComposing || keyCode === 229` 红线。',
              '3. 改动文件总数严控在 <= 12 个、净增 <= 800 行，同时为新增/改进的可见界面元素补齐对应前端组件回归测试，并在当前 worktree 自测通过（新 worktree 跑 vitest 前可先执行 `pnpm --filter @cc-agent/protocol run build`）。',
              '4. 若排查中顺带发现超出本轮预算的其他问题，请勿强塞进本次提交，改在回复末尾用 `<DEFERRED_FINDINGS_JSON>[...]</DEFERRED_FINDINGS_JSON>` 输出以便自动存入「待优化问题池」。',
              '5. 严禁写入密钥字面量、严禁触发 `／handoff` 或其他内嵌斜杠技能。',
            ]
          : [
              '### 严格执行守则（SkillSmith 代码护栏优先于文档说教）',
              '1. 本轮聚焦 1–3 个高确定性的真实边界缺陷或问题池认领项，改动文件总数严控在 <= 12 个、净增 <= 800 行。',
              '2. 优先优先级：① 修复已认领问题池条目或补齐覆盖失败/异常/边界路径的根因代码修复与自动化单测 > ② 声明式不变量 > ③ 精修项目规范/Skill（绝不制造重复碎片规则）。',
              '3. 修改后在当前 worktree 内自测确认通过（新 worktree 跑 vitest 前可先执行一次 `pnpm --filter @cc-agent/protocol run build`，且保持 Windows / POSIX 跨平台路径与进程语义兼容）；若未发现确切缺陷则不做无意义改动，直接汇报排查结论即可。',
              '4. 若排查中顺带发现超出本轮预算的其他真实隐患，请勿丢弃，在回复末尾用 `<DEFERRED_FINDINGS_JSON>[{"title":"...","description":"...","evidence":"...","filePaths":["..."],"surface":"ui_ux|cloud|host|tests|boundary","severity":"high|medium|low","disposalTrack":"auto_fix|ui_review_card"}]</DEFERRED_FINDINGS_JSON>` 记录以便自动存入「待优化问题池」。',
              '5. 严禁写入密钥字面量、严禁触发 `／handoff` 或其他内嵌斜杠技能。',
            ];
        prompt = [
          `【通用项目自优化隔离沙箱 · ${safeProjectName} · 维度 ${chosenDim.index + 1}/${dims.length}：${safeDimTitle}】`,
          `当前处于物理隔离的 Git Worktree（分支 \`${branchName}\`），不会干扰主目录开发。`,
          `目标处置策略：${effectiveDisposalPolicy === 'auto_merge_low_risk' ? '全绿自动合入主分支（四重组合门禁全绿即自动合入）' : '四重门禁验证通过后生成待确认合入卡片（人工审查 Diff 后一键合入）'}。`,
          '',
          ...(claimedLines.length > 0
            ? ['### 本轮已从「待优化问题池」认领的优先修复目标（请优先完成并验证）', ...claimedLines, '']
            : []),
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
          ...rulesSection,
        ].join('\n');
      }

      const started = await this.sessionService.startSessionForTask(candidateTask!, execProject, {
        role: stage1RoleName,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        effort: resolvedExec.effort,
        permissionLevel: stage1Permission,
        initialPrompt: prompt,
        userVisiblePrompt: null,
        skipInitialUserEvent: true,
        preserveTaskStatus: true,
        ...(feedbackAttachments.length > 0 ? { attachments: feedbackAttachments } : {}),
      });

      const initialStages =
        activePipelineMode === 'multi_agent_6role'
          ? updatePipelineStage(createInitialPipelineStages(), 'scanner', {
              status: 'running',
              round: 0,
              sessionId: started.id,
              harness: resolvedExec.harness,
              channelId: resolvedExec.channelId,
              model: resolvedExec.model,
              usedFallback: resolvedExec.usedFallback,
              fallbackReason: resolvedExec.fallbackReason ?? null,
              startedAt: now.toISOString(),
            })
          : [];

      await this.db.insert(projectOptimizationRuns).values({
        id: runId,
        projectId: project.id,
        hostId: execProject.hostId,
        candidateTaskId,
        sessionId: started.id,
        auditDimension: chosenDim.slug,
        featureNodeKey: chosenFeatureNode?.nodeKey ?? null,
        featureNodeTitle: chosenFeatureNode?.title ?? null,
        pipelineStage: activePipelineMode === 'multi_agent_6role' ? 'scanning' : 'implementing',
        reworkRound: 0,
        stagesJson: sanitizePgValue(initialStages) as OptimizationStageRecord[],
        branchName,
        worktreePath,
        harness: resolvedExec.harness,
        channelId: resolvedExec.channelId,
        model: resolvedExec.model,
        usedFallback: resolvedExec.usedFallback,
        status: 'running',
        disposalPolicy: effectiveDisposalPolicy,
        touchedFilesCount: 0,
        additions: 0,
        deletions: 0,
        gateReportJson: sanitizePgValue({
          runKind: 'sandbox_repair',
          pipelineMode: activePipelineMode,
          isVisibleUiTrack,
          explicitFindingRun: Boolean(
            (opts.findingIds && opts.findingIds.length > 0) || Boolean(userFeedbackCtx),
          ),
          ...(userFeedbackCtx ? { isFeedbackRun: true, userFeedback: userFeedbackCtx } : {}),
          ...(megaBatchCtx ? { megaBatch: megaBatchCtx } : {}),
          claimedFindingIds: claimedFindings.map((f) => f.id),
          lastStagePrompt: prompt.slice(0, MAX_STAGE_PROMPT_PREVIEW_CHARS),
          ...(activePipelineMode === 'multi_agent_6role'
            ? { lastStagePromptFull: prompt.slice(0, MAX_STAGE_PROMPT_FULL_CHARS) }
            : {}),
          ...(chosenFeatureNode ? { featureNodeKey: chosenFeatureNode.nodeKey, nodeSelectionReason } : {}),
          ...(activeMicroSpecCard ? { activeMicroSpecCard } : {}),
          ...(siblingMicroSpecs.length > 0 ? { siblingMicroSpecs } : {}),
          ...(baselineSync ? { baselineSync } : {}),
        }) as Record<string, unknown>,
        summary:
          megaBatchCtx
            ? `单 Worktree 大问题 6 角色启动${megaBatchCtx.batchIndex && megaBatchCtx.totalPlannedBatches ? `（第 ${megaBatchCtx.batchIndex}/${megaBatchCtx.totalPlannedBatches} 轮` : '（'} · 合并 ${megaBatchCtx.findingCount} 项 · 同沙箱并行 ${megaBatchCtx.inWorktreeConcurrency} 路）· ① 核验去重中`
            : activePipelineMode === 'multi_agent_6role' && chosenFeatureNode
              ? `6 角色流水线已启动 · ① 扫描 [${chosenFeatureNode.title}]（${resolvedExec.hostName && execProject.hostId !== project.hostId ? `[${resolvedExec.hostName}] ` : ''}${resolvedExec.harness}/${resolvedExec.model}${resolvedExec.usedFallback ? ' · 轮转备选' : ''}${nodeSelectionReason ? ` · ${nodeSelectionReason}` : ''}）`
              : `隔离沙箱已启动（${resolvedExec.hostName && execProject.hostId !== project.hostId ? `[${resolvedExec.hostName}] ` : ''}${resolvedExec.harness}/${resolvedExec.model}${resolvedExec.usedFallback ? ' · 轮转备选' : ''}${claimedFindings.length > 0 ? ` · 已认领问题池 ${claimedFindings.length} 项` : ''}${isVisibleUiTrack ? ' · 显性界面轨道' : ''}）`,
        createdAt: now,
      });
      createdRunRow = true;

      if (chosenFeatureNode) {
        markedFeatureNodeKey = chosenFeatureNode.nodeKey;
        await this.db
          .update(projectFeatureNodes)
          .set({
            healthStatus: 'running',
            lastRunId: runId,
            updatedAt: now,
          })
          .where(
            and(
              eq(projectFeatureNodes.projectId, project.id),
              eq(projectFeatureNodes.nodeKey, chosenFeatureNode.nodeKey),
            ),
          )
          .catch(() => {});
      }

      const shouldAdvanceCursor =
        (!explicitDimSlug || chosenDim.index === cfg.rotationCursor % dims.length) &&
        !(opts.findingIds && opts.findingIds.length > 0);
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
          pipelineMode: activePipelineMode,
          featureNodeKey: chosenFeatureNode?.nodeKey ?? null,
          auditDimension: chosenDim.slug,
          disposalPolicy: effectiveDisposalPolicy,
          isVisibleUiTrack,
          baselineSync,
          claimedFindingIds: claimedFindings.map((f) => f.id),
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
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(runId)).catch(() => {});
      return serializeProjectOptimizationRun(created!);
    } catch (launchErr) {
      if (!createdRunRow && markedFeatureNodeKey) {
        await this.restoreFeatureNodeAfterAbort(project.id, markedFeatureNodeKey).catch(() => {});
      }
      // Never leak an orphaned physical worktree, claimed findings, or zombie `running` task when session launch fails.
      if (!createdRunRow && claimedFindings.length > 0) {
        await this.releaseClaimedFindings(runId, '隔离沙箱启动失败，已释放认领问题', {
          decrementAttemptCount: true,
        }).catch(() => {});
      }
      let cleanupFailure: string | null = null;
      if (!createdRunRow && createdCandidateTask) {
        await this.releaseCandidateSessions(createdCandidateTask, 'optimizer_launch_failed');
        if (this.taskService && createdCandidateTask.mode === 'worktree') {
          const cleanup = await this.discardCandidateTaskForCleanup(
            createdCandidateTask,
            'optimizer_launch_failed',
          );
          if (!cleanup.ok) cleanupFailure = cleanup.error;
        } else {
          await this.db
            .update(tasks)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(tasks.id, createdCandidateTask.id))
            .catch(() => {});
        }
      }
      if (cleanupFailure) {
        const baseMsg = launchErr instanceof Error ? launchErr.message : String(launchErr);
        throw new Error(
          `隔离沙箱启动失败且工作树回收失败（${cleanupFailure.slice(0, 200)}）：${baseMsg}`,
        );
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
    if (info.sessionId) {
      const gateObj =
        run.gateReportJson && typeof run.gateReportJson === 'object'
          ? (run.gateReportJson as Record<string, unknown>)
          : {};
      const shards = Array.isArray(gateObj.megaBatchShards)
        ? (gateObj.megaBatchShards as MegaBatchShardReceipt[])
        : [];
      const matchesPrimary = !run.sessionId || info.sessionId === run.sessionId;
      const matchesWorker = shards.some(
        (s) => s.status === 'running' && s.sessionId === info.sessionId,
      );
      if (!matchesPrimary && !matchesWorker) {
        return;
      }
    }

    // Serialize concurrent turn settlements for the same run (crucial when 2–3 parallel
    // in-worktree Implementer workers finish within milliseconds of each other).
    const prevQueue = this.runTurnQueues.get(run.id) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const nextQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const chained = prevQueue.catch(() => {}).then(() => nextQueue);
    this.runTurnQueues.set(run.id, chained);
    await prevQueue.catch(() => {});

    this.verifyingRunIds.add(run.id);
    try {
      await this.runProjectOptimizerTurnSettledInner(run, info);
    } finally {
      this.verifyingRunIds.delete(run.id);
      releaseQueue();
      if (this.runTurnQueues.get(run.id) === chained) {
        this.runTurnQueues.delete(run.id);
      }
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
      await this.handleRunSettledForBacklogDrain(run.projectId, run.id).catch(() => {});
    }
  }

  async startBacklogDrain(opts: {
    projectId: string;
    mode?: BacklogDrainMode | null;
    maxConcurrency?: number | null;
    batchSize?: number | null;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<{
    drainState: BacklogDrainState;
    startedRun: ProjectOptimizationRunView | null;
    startedRuns: ProjectOptimizationRunView[];
    eligibleCount: number;
    poisonedCount: number;
    alreadyRunning: boolean;
    message: string;
  }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }

    await this.ensureConfig(project.id, { provisionResident: false });
    await this.reconcileStaleRuns(project.id).catch(() => {});

    const repoKey = canonicalProjectRepoKey(project);
    const openRows = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
          eq(projectOptimizationFindings.status, 'open'),
        ),
      )
      .limit(500);
    const eligibleCount = openRows.filter((r) => (r.attemptCount ?? 0) < 3).length;
    const poisonedCount = openRows.length - eligibleCount;

    if (eligibleCount === 0) {
      if (poisonedCount > 0) {
        throw new Error(
          `当前剩余 ${poisonedCount} 项均为多次门禁失败卡住项，不再自动认领；请先勾选「批量重新打开」重置或人工审查`,
        );
      }
      throw new Error('当前没有待修复的问题条目');
    }

    const prevState = await this.readDrainState(project.id);
    const normExec = normalizeDrainModeAndConcurrency(
      opts.mode ?? prevState?.mode ?? 'parallel',
      opts.maxConcurrency ?? prevState?.maxConcurrency,
    );
    const batchSize = normalizeMegaBatchSize(opts.batchSize ?? prevState?.batchSize);
    const nowIso = new Date().toISOString();
    const keepCounters = Boolean(prevState?.active);
    const baseEligible = keepCounters
      ? Math.max(prevState?.initialEligibleCount ?? eligibleCount, eligibleCount)
      : eligibleCount;
    const processedRunsSoFar = keepCounters ? (prevState?.processedRunsCount ?? 0) : 0;
    const remainingBatches = Math.max(1, Math.ceil(eligibleCount / batchSize));
    const totalPlannedBatches = Math.max(
      remainingBatches,
      processedRunsSoFar + remainingBatches,
      Math.ceil(baseEligible / batchSize),
    );
    const initialState: BacklogDrainState = {
      active: true,
      mode: normExec.mode,
      maxConcurrency: normExec.maxConcurrency,
      batchSize,
      totalPlannedBatches,
      currentBatchIndex: Math.min(totalPlannedBatches, processedRunsSoFar + 1),
      startedAt: keepCounters ? (prevState?.startedAt ?? nowIso) : nowIso,
      startedBy: keepCounters ? (prevState?.startedBy ?? opts.actor) : opts.actor,
      initialEligibleCount: baseEligible,
      processedRunsCount: processedRunsSoFar,
      resolvedCount: keepCounters ? (prevState?.resolvedCount ?? 0) : 0,
      reviewReadyCount: keepCounters ? (prevState?.reviewReadyCount ?? 0) : 0,
      consecutiveFailures: 0,
      lastRunId: keepCounters ? (prevState?.lastRunId ?? null) : null,
      lastEventAt: nowIso,
      pausedReason: null,
      pausedNote: null,
    };
    this.clearDrainTimer(project.id);
    await this.writeDrainState(project.id, initialState);

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'project_optimizer.backlog_drain_started',
      targetType: 'project',
      targetId: project.id,
      detail: {
        eligibleCount,
        poisonedCount,
        mode: normExec.mode,
        maxConcurrency: normExec.maxConcurrency,
        batchSize,
        totalPlannedBatches,
        switchedLive: keepCounters,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    }).catch(() => {});

    const kick = await this.kickBacklogDrain(project.id, 'manual_start', {
      actor: opts.actor,
      ip: opts.ip,
      userAgent: opts.userAgent,
    });
    const finalState = kick.drainState ?? initialState;
    const effBatchSize = normalizeMegaBatchSize(finalState.batchSize);
    const effTotalRounds = finalState.totalPlannedBatches ?? Math.max(1, Math.ceil(eligibleCount / effBatchSize));
    const modeLabel =
      finalState.mode === 'parallel'
        ? `单 Worktree 内并行 ${finalState.maxConcurrency} 路（每轮合并最多 ${effBatchSize} 项 · 分 ${effTotalRounds} 轮串行）`
        : `单 Worktree 串行 1 路（每轮合并最多 ${effBatchSize} 项 · 分 ${effTotalRounds} 轮串行）`;
    let message: string;
    if (kick.startedRuns.length >= 1) {
      const firstRun = kick.startedRuns[0]!;
      const claimedNow =
        firstRun.megaBatch?.findingCount ??
        (Array.isArray((firstRun.gateReport as { claimedFindingIds?: unknown } | undefined)?.claimedFindingIds)
          ? ((firstRun.gateReport as { claimedFindingIds: unknown[] }).claimedFindingIds.length)
          : Math.min(eligibleCount, effBatchSize));
      message = `已按${modeLabel}委托管家清池（共 ${eligibleCount} 项），已启动第 ${finalState.currentBatchIndex ?? 1}/${effTotalRounds} 轮沙箱（本批合并 ${claimedNow} 项执行 1 次 6 角色），完成后自动串行接力下一轮`;
    } else if (kick.alreadyRunning) {
      message = `已切换为${modeLabel}持续清池委托（共 ${eligibleCount} 项待修），当前在跑沙箱结束后将自动串行接力下一批`;
    } else if (finalState.pausedReason === 'host_offline_waiting') {
      message = `已按${modeLabel}委托管家持续清池（共 ${eligibleCount} 项待修），当前宿主机离线，重连上线后将自动开始调度`;
    } else if (finalState.pausedReason === 'review_backlog_cap') {
      message = finalState.pausedNote || '已开启委托模式，处理任一待确认合入提案后管家将自动继续清池';
    } else {
      message = finalState.pausedNote || `已按${modeLabel}开启管家持续清池委托（共 ${eligibleCount} 项待修）`;
    }

    return {
      drainState: finalState,
      startedRun: kick.startedRuns[0] ?? null,
      startedRuns: kick.startedRuns,
      eligibleCount,
      poisonedCount,
      alreadyRunning: kick.alreadyRunning,
      message,
    };
  }

  async pauseBacklogDrain(opts: {
    projectId: string;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<{ drainState: BacklogDrainState }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .limit(1);
    if (!project) throw new Error('Target project not found');
    await this.ensureConfig(project.id, { provisionResident: false });

    this.clearDrainTimer(project.id);
    const prev = await this.readDrainState(project.id);
    const nowIso = new Date().toISOString();
    const normExec = normalizeDrainModeAndConcurrency(prev?.mode, prev?.maxConcurrency);
    const nextState: BacklogDrainState = {
      active: false,
      mode: normExec.mode,
      maxConcurrency: normExec.maxConcurrency,
      batchSize: normalizeMegaBatchSize(prev?.batchSize),
      ...(prev?.totalPlannedBatches ? { totalPlannedBatches: prev.totalPlannedBatches } : {}),
      ...(prev?.currentBatchIndex ? { currentBatchIndex: prev.currentBatchIndex } : {}),
      startedAt: prev?.startedAt ?? null,
      startedBy: prev?.startedBy ?? opts.actor,
      initialEligibleCount: prev?.initialEligibleCount ?? 0,
      processedRunsCount: prev?.processedRunsCount ?? 0,
      resolvedCount: prev?.resolvedCount ?? 0,
      reviewReadyCount: prev?.reviewReadyCount ?? 0,
      consecutiveFailures: prev?.consecutiveFailures ?? 0,
      lastRunId: prev?.lastRunId ?? null,
      lastEventAt: nowIso,
      pausedReason: 'manual_pause',
      pausedNote: '已手动暂停管家清池（若当前有运行中沙箱将自然收尾，结束后不再自动派发下一批）',
    };
    await this.writeDrainState(project.id, nextState);
    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'project_optimizer.backlog_drain_paused',
      targetType: 'project',
      targetId: project.id,
      detail: {
        processedRunsCount: nextState.processedRunsCount,
        resolvedCount: nextState.resolvedCount,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    }).catch(() => {});
    return { drainState: nextState };
  }

  async kickBacklogDrain(
    projectId: string,
    _trigger: string,
    ctx?: { actor?: string; ip?: string; userAgent?: string },
  ): Promise<{
    startedRun: ProjectOptimizationRunView | null;
    startedRuns: ProjectOptimizationRunView[];
    drainState: BacklogDrainState | null;
    alreadyRunning: boolean;
  }> {
    if (this.stopped || this.activeDrainKicks.has(projectId)) {
      return {
        startedRun: null,
        startedRuns: [],
        drainState: await this.readDrainState(projectId).catch(() => null),
        alreadyRunning: false,
      };
    }
    this.activeDrainKicks.add(projectId);
    try {
      const state = await this.readDrainState(projectId);
      if (!state?.active) {
        return { startedRun: null, startedRuns: [], drainState: state, alreadyRunning: false };
      }

      const [project] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project) {
        const stopped = await this.writeDrainState(projectId, {
          ...state,
          active: false,
          pausedReason: 'manual_pause',
          pausedNote: '目标项目已不存在，自动停止清池委托',
          lastEventAt: new Date().toISOString(),
        });
        return { startedRun: null, startedRuns: [], drainState: stopped, alreadyRunning: false };
      }

      const normExec = normalizeDrainModeAndConcurrency(state.mode, state.maxConcurrency);
      const batchSize = normalizeMegaBatchSize(state.batchSize);

      const activeRuns = await this.db
        .select()
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, projectId),
            or(
              eq(projectOptimizationRuns.status, 'running'),
              eq(projectOptimizationRuns.status, 'verifying'),
            ),
          ),
        )
        .limit(MAX_DRAIN_PARALLEL_CONCURRENCY + 2);

      // Single-Worktree Serial Mega-Batch Drain: strictly 1 active worktree per project at a time!
      // Concurrency (`inWorktreeConcurrency = 1..3`) runs inside that 1 shared worktree across
      // file-disjoint Stage ③ Implementer workers.
      if (activeRuns.length >= 1 || this.activeProjectLocks.has(projectId)) {
        const clearedState: BacklogDrainState =
          state.pausedReason !== null
            ? {
                ...state,
                batchSize,
                pausedReason: null,
                pausedNote: null,
                lastEventAt: new Date().toISOString(),
              }
            : state;
        if (clearedState !== state) {
          await this.writeDrainState(projectId, clearedState);
        }
        return {
          startedRun: null,
          startedRuns: [],
          drainState: clearedState,
          alreadyRunning: true,
        };
      }

      const repoKey = canonicalProjectRepoKey(project);
      const openRows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
            eq(projectOptimizationFindings.status, 'open'),
          ),
        )
        .orderBy(asc(projectOptimizationFindings.createdAt))
        .limit(500);
      const eligible = openRows.filter((r) => (r.attemptCount ?? 0) < 3);
      const poisonedCount = openRows.length - eligible.length;

      if (eligible.length === 0) {
        if (activeRuns.length > 0) {
          return { startedRun: null, startedRuns: [], drainState: state, alreadyRunning: true };
        }
        const completedState: BacklogDrainState = {
          ...state,
          active: false,
          batchSize,
          pausedReason: 'completed',
          pausedNote:
            poisonedCount > 0
              ? `所有可自动修复项已调度完毕（本轮共调度 ${state.processedRunsCount} 轮，剩余 ${poisonedCount} 项多次门禁未过卡住项需人工审查）`
              : `待修问题池已全部清空（共调度 ${state.processedRunsCount} 轮）`,
          lastEventAt: new Date().toISOString(),
        };
        await this.writeDrainState(projectId, completedState);
        return { startedRun: null, startedRuns: [], drainState: completedState, alreadyRunning: false };
      }

      const pendingReviewRows = await this.db
        .select({ id: projectOptimizationRuns.id })
        .from(projectOptimizationRuns)
        .where(
          and(
            eq(projectOptimizationRuns.projectId, projectId),
            eq(projectOptimizationRuns.status, 'review_ready'),
          ),
        )
        .limit(MAX_PENDING_REVIEW_CARDS_DURING_DRAIN + 1);
      const pendingReviewCount = pendingReviewRows.length;
      if (pendingReviewCount >= MAX_PENDING_REVIEW_CARDS_DURING_DRAIN) {
        const cappedState: BacklogDrainState = {
          ...state,
          active: true,
          batchSize,
          pausedReason: 'review_backlog_cap',
          pausedNote: `已有 ${pendingReviewCount} 个待确认合入提案等待审查，请先合入或驳回任一提案，管家将自动继续清池（剩余 ${eligible.length} 项）`,
          lastEventAt: new Date().toISOString(),
        };
        await this.writeDrainState(projectId, cappedState);
        return { startedRun: null, startedRuns: [], drainState: cappedState, alreadyRunning: false };
      }

      const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
      const pool = [...eligible].sort((a, b) => {
        const sv = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
        if (sv !== 0) return sv;
        if (pendingReviewCount > 0 && a.disposalTrack !== b.disposalTrack) {
          return a.disposalTrack === 'auto_fix' ? -1 : 1;
        }
        const ac = (a.attemptCount ?? 0) - (b.attemptCount ?? 0);
        if (ac !== 0) return ac;
        return (a.createdAt?.getTime?.() ?? 0) - (b.createdAt?.getTime?.() ?? 0);
      });

      // Pack up to `batchSize` (default 50) eligible findings into ONE single-worktree Mega-Batch round!
      // e.g. 238 eligible findings -> 5 serial rounds (50 + 50 + 50 + 50 + 38).
      const batch = pool.slice(0, batchSize);
      const inWorktreeConcurrency = resolveMegaBatchInWorktreeConcurrency({
        mode: normExec.mode,
        maxConcurrency: normExec.maxConcurrency,
        findingCount: batch.length,
      });
      const lead = batch[0]!;
      const remainingBatches = Math.max(1, Math.ceil(eligible.length / batchSize));
      const nextBatchIndex = state.processedRunsCount + 1;
      const totalPlannedBatches = Math.max(
        state.totalPlannedBatches ?? 0,
        state.processedRunsCount + remainingBatches,
      );
      const sharedNodeKey =
        lead.featureNodeKey && batch.every((b) => b.featureNodeKey === lead.featureNodeKey)
          ? lead.featureNodeKey
          : null;
      const startedRuns: ProjectOptimizationRunView[] = [];

      try {
        const startedRun = await this.startIsolatedOptimizationRun({
          projectId,
          findingIds: batch.map((b) => b.id),
          auditDimensionSlug: lead.auditDimension,
          ...(sharedNodeKey ? { featureNodeKey: sharedNodeKey } : {}),
          maxConcurrentRuns: 1,
          inWorktreeConcurrency,
          megaBatchMeta: {
            batchSize,
            batchIndex: nextBatchIndex,
            totalPlannedBatches,
          },
          actor: ctx?.actor || state.startedBy || 'system:backlog_drain',
          ip: ctx?.ip,
          userAgent: ctx?.userAgent,
        });
        startedRuns.push(startedRun);
      } catch (launchErr) {
        const msg = launchErr instanceof Error ? launchErr.message : String(launchErr);
        if (/offline|离线/i.test(msg)) {
          const offlineState: BacklogDrainState = {
            ...state,
            active: true,
            batchSize,
            totalPlannedBatches,
            currentBatchIndex: nextBatchIndex,
            pausedReason: 'host_offline_waiting',
            pausedNote: `目标宿主机当前离线，上线重连后管家将自动继续清池（剩余 ${eligible.length} 项 · 约 ${remainingBatches} 轮）`,
            lastEventAt: new Date().toISOString(),
          };
          await this.writeDrainState(projectId, offlineState);
          return {
            startedRun: null,
            startedRuns: [],
            drainState: offlineState,
            alreadyRunning: false,
          };
        }
        if (/already.*running|single-flight|运行中/i.test(msg)) {
          return {
            startedRun: null,
            startedRuns: [],
            drainState: state,
            alreadyRunning: true,
          };
        }
        const nextFails = state.consecutiveFailures + 1;
        if (nextFails >= MAX_CONSECUTIVE_DRAIN_FAILURES) {
          const brokenState: BacklogDrainState = {
            ...state,
            active: false,
            batchSize,
            consecutiveFailures: nextFails,
            pausedReason: 'circuit_breaker',
            pausedNote: `连续 ${nextFails} 次启动或执行失败（${msg.slice(0, 120)}），已自动熔断暂停以避免空耗额度`,
            lastEventAt: new Date().toISOString(),
          };
          await this.writeDrainState(projectId, brokenState);
          return { startedRun: null, startedRuns: [], drainState: brokenState, alreadyRunning: false };
        }
        const retryState: BacklogDrainState = {
          ...state,
          active: true,
          batchSize,
          consecutiveFailures: nextFails,
          pausedReason: null,
          pausedNote: `上一轮启动遇阻（${msg.slice(0, 100)}），即将自动重试（${nextFails}/${MAX_CONSECUTIVE_DRAIN_FAILURES}）`,
          lastEventAt: new Date().toISOString(),
        };
        await this.writeDrainState(projectId, retryState);
        this.scheduleDrainKick(projectId, 'launch_retry', process.env.VITEST ? 200 : 30_000);
        return { startedRun: null, startedRuns: [], drainState: retryState, alreadyRunning: false };
      }

      const updatedState: BacklogDrainState = {
        ...state,
        active: true,
        batchSize,
        totalPlannedBatches,
        currentBatchIndex: nextBatchIndex,
        pausedReason: null,
        pausedNote: null,
        lastEventAt: new Date().toISOString(),
      };
      await this.writeDrainState(projectId, updatedState);
      return {
        startedRun: startedRuns[0] ?? null,
        startedRuns,
        drainState: updatedState,
        alreadyRunning: false,
      };
    } finally {
      this.activeDrainKicks.delete(projectId);
    }
  }

  private async handleRunSettledForBacklogDrain(projectId: string, runId: string): Promise<void> {
    if (this.stopped) return;
    const prev = this.projectDrainStateLocks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.projectDrainStateLocks.set(projectId, chained);
    await prev;
    try {
      await this.handleRunSettledForBacklogDrainInner(projectId, runId);
    } finally {
      release();
      if (this.projectDrainStateLocks.get(projectId) === chained) {
        this.projectDrainStateLocks.delete(projectId);
      }
    }
  }

  private async handleRunSettledForBacklogDrainInner(
    projectId: string,
    runId: string,
  ): Promise<void> {
    if (this.stopped) return;
    const [runRow] = await this.db
      .select()
      .from(projectOptimizationRuns)
      .where(eq(projectOptimizationRuns.id, runId))
      .limit(1);
    if (!runRow) return;
    if (runRow.status === 'running' || runRow.status === 'verifying') return;

    const state = await this.readDrainState(projectId);
    if (!state?.active) return;
    if (state.lastRunId === runRow.id) return;

    const report =
      runRow.gateReportJson && typeof runRow.gateReportJson === 'object'
        ? (runRow.gateReportJson as Record<string, unknown>)
        : {};
    const resolvedIds = Array.isArray(report.resolvedFindingIds) ? report.resolvedFindingIds : [];
    const nextProcessed = state.processedRunsCount + 1;
    const nextResolved = state.resolvedCount + resolvedIds.length;
    const nextReviewReady = state.reviewReadyCount + (runRow.status === 'review_ready' ? 1 : 0);
    const nextConsecFailures = runRow.status === 'gate_failed' ? state.consecutiveFailures + 1 : 0;
    const nowIso = new Date().toISOString();

    if (nextConsecFailures >= MAX_CONSECUTIVE_DRAIN_FAILURES) {
      await this.writeDrainState(projectId, {
        ...state,
        active: false,
        processedRunsCount: nextProcessed,
        resolvedCount: nextResolved,
        reviewReadyCount: nextReviewReady,
        consecutiveFailures: nextConsecFailures,
        lastRunId: runRow.id,
        lastEventAt: nowIso,
        pausedReason: 'circuit_breaker',
        pausedNote: `连续 ${nextConsecFailures} 轮沙箱门禁未通过，已自动熔断暂停以避免空耗额度；排查原因后可随时重新委托`,
      });
      return;
    }

    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) return;
    const repoKey = canonicalProjectRepoKey(project);
    const openRows = await this.db
      .select({ attemptCount: projectOptimizationFindings.attemptCount })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.canonicalRepoKey, repoKey),
          eq(projectOptimizationFindings.status, 'open'),
        ),
      )
      .limit(500);
    const remainingEligible = openRows.filter((r) => (r.attemptCount ?? 0) < 3).length;
    const remainingPoisoned = openRows.length - remainingEligible;

    // In parallel mode, another sibling sandbox may still be running when the last open finding finishes claiming
    const [otherActiveRun] = await this.db
      .select({ id: projectOptimizationRuns.id })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, projectId),
          or(
            eq(projectOptimizationRuns.status, 'running'),
            eq(projectOptimizationRuns.status, 'verifying'),
          ),
        ),
      )
      .limit(1);

    if (remainingEligible === 0 && !otherActiveRun) {
      await this.writeDrainState(projectId, {
        ...state,
        active: false,
        processedRunsCount: nextProcessed,
        resolvedCount: nextResolved,
        reviewReadyCount: nextReviewReady,
        consecutiveFailures: nextConsecFailures,
        lastRunId: runRow.id,
        lastEventAt: nowIso,
        pausedReason: 'completed',
        pausedNote:
          remainingPoisoned > 0
            ? `所有可自动修复项已调度完毕（共调度 ${nextProcessed} 轮，解决 ${nextResolved} 项；剩余 ${remainingPoisoned} 项多次失败卡住项需人工审查）`
            : `待修问题池已全部清空（共调度 ${nextProcessed} 轮，解决 ${nextResolved} 项）`,
      });
      return;
    }

    const effBatchSize = normalizeMegaBatchSize(state.batchSize);
    const remainingBatchesAfterSettle =
      remainingEligible > 0 ? Math.ceil(remainingEligible / effBatchSize) : 0;
    const nextTotalPlannedBatches = Math.max(
      state.totalPlannedBatches ?? 0,
      nextProcessed + remainingBatchesAfterSettle,
    );
    await this.writeDrainState(projectId, {
      ...state,
      active: true,
      batchSize: effBatchSize,
      totalPlannedBatches: nextTotalPlannedBatches,
      currentBatchIndex:
        remainingEligible > 0
          ? Math.min(nextTotalPlannedBatches, nextProcessed + 1)
          : nextProcessed,
      processedRunsCount: nextProcessed,
      resolvedCount: nextResolved,
      reviewReadyCount: nextReviewReady,
      consecutiveFailures: nextConsecFailures,
      lastRunId: runRow.id,
      lastEventAt: nowIso,
      pausedReason: null,
      pausedNote: null,
    });
    if (remainingEligible > 0) {
      this.scheduleDrainKick(projectId, 'post_settle');
    }
  }

  async resumeActiveBacklogDrainsForHost(hostId: string): Promise<number> {
    if (this.stopped || !hostId) return 0;
    const hostProjects = await this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.hostId, hostId));
    if (hostProjects.length === 0) return 0;
    const projIds = hostProjects.map((p) => p.id);
    const configs = await this.db
      .select({
        projectId: projectOptimizationConfigs.projectId,
        backlogDrainStateJson: projectOptimizationConfigs.backlogDrainStateJson,
      })
      .from(projectOptimizationConfigs)
      .where(inArray(projectOptimizationConfigs.projectId, projIds));
    let resumed = 0;
    for (const row of configs) {
      const st = parseBacklogDrainState(row.backlogDrainStateJson);
      if (st?.active) {
        this.scheduleDrainKick(row.projectId, 'host_online', process.env.VITEST ? 100 : 2_000);
        resumed++;
      }
    }
    return resumed;
  }

  private async advanceMultiAgentPipelineStage(
    run: ProjectOptimizationRunRow,
    candidateTask: TaskRow,
    info: { taskId: string; sessionId?: string; status: 'idle' | 'failed' },
  ): Promise<boolean> {
    const prevGateReport =
      run.gateReportJson && typeof run.gateReportJson === 'object'
        ? (run.gateReportJson as Record<string, unknown>)
        : {};
    if (prevGateReport.pipelineMode !== 'multi_agent_6role') {
      return false;
    }

    const [runProject] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, run.projectId))
      .limit(1);
    if (!runProject) return false;

    const [execProjectRow] =
      candidateTask.projectId === runProject.id
        ? [runProject]
        : await this.db
            .select()
            .from(projects)
            .where(eq(projects.id, candidateTask.projectId))
            .limit(1);
    const execProject = execProjectRow ?? runProject;

    const cfg = await this.ensureConfig(run.projectId, { provisionResident: false });
    const repoKey = canonicalProjectRepoKey(runProject);
    const featureNodeRow = run.featureNodeKey
      ? (
          await this.db
            .select()
            .from(projectFeatureNodes)
            .where(
              and(
                eq(projectFeatureNodes.projectId, run.projectId),
                eq(projectFeatureNodes.nodeKey, run.featureNodeKey),
              ),
            )
            .limit(1)
        )[0] ?? null
      : null;
    const featureNode: ProjectFeatureNodeView = featureNodeRow
      ? serializeFeatureNodeRow(featureNodeRow)
      : {
          id: 'pfn_fallback',
          projectId: run.projectId,
          nodeKey: run.featureNodeKey || run.auditDimension,
          domainKey: 'core',
          domainTitle: '核心模块',
          domainOrder: 1,
          nodeOrder: 1,
          title: run.featureNodeTitle || run.auditDimension,
          description: '',
          sourceKind: 'synthesized',
          defaultTrack: prevGateReport.isVisibleUiTrack === true ? 'ui_review_card' : 'auto_fix',
          webPaths: [],
          cloudPaths: [],
          hostPaths: [],
          testSuites: [],
          userScenarios: [],
          healthStatus: 'running',
          healthScore: 85,
          scanCount: 0,
          repairCount: 0,
          consecPatchCount: 0,
          openFindingsCount: 0,
          recentErrorSignals: 0,
          cooldownUntil: null,
          inCooldown: false,
          lastScannedAt: null,
          lastRunId: run.id,
          lastSummary: '',
          updatedAt: new Date().toISOString(),
        };

    const now = new Date();
    const activeStage = (run.pipelineStage || 'scanning') as OptimizationPipelineStage;
    const currentStages: OptimizationStageRecord[] = Array.isArray(run.stagesJson)
      ? (run.stagesJson as OptimizationStageRecord[]).map((s) => ({ ...s }))
      : createInitialPipelineStages();
    const reworkRound = run.reworkRound ?? 0;
    const claimedFindingIds = Array.isArray(prevGateReport.claimedFindingIds)
      ? (prevGateReport.claimedFindingIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const megaBatchCtx: MegaBatchContext | null =
      prevGateReport.megaBatch &&
      typeof prevGateReport.megaBatch === 'object' &&
      (prevGateReport.megaBatch as { enabled?: unknown }).enabled === true
        ? (prevGateReport.megaBatch as MegaBatchContext)
        : null;
    let megaBatchShardsState: MegaBatchShardReceipt[] = Array.isArray(prevGateReport.megaBatchShards)
      ? (prevGateReport.megaBatchShards as MegaBatchShardReceipt[]).map((s) => ({ ...s }))
      : [];
    let activeMicroSpecCard: FeatureMicroSpecCard | null =
      parseFeatureMicroSpecCard(prevGateReport.activeMicroSpecCard) ??
      featureNode.microSpec ??
      null;
    const nonFrontendSlice = isNonFrontendFeatureSlice(featureNode, activeMicroSpecCard);
    const isVisibleUiTrack =
      !nonFrontendSlice &&
      (run.auditDimension === 'web-visible-ui-ux' || prevGateReport.isVisibleUiTrack === true);
    const baselineSync =
      prevGateReport.baselineSync && typeof prevGateReport.baselineSync === 'object'
        ? (prevGateReport.baselineSync as OptimizationBaselineSyncInfo)
        : null;

    let siblingMicroSpecs: SiblingMicroSpecSummary[] = Array.isArray(prevGateReport.siblingMicroSpecs)
      ? (prevGateReport.siblingMicroSpecs as SiblingMicroSpecSummary[])
      : [];
    if (siblingMicroSpecs.length === 0 && featureNode.parentNodeKey) {
      const siblingRows = await this.db
        .select()
        .from(projectFeatureNodes)
        .where(
          and(
            eq(projectFeatureNodes.projectId, run.projectId),
            eq(projectFeatureNodes.parentNodeKey, featureNode.parentNodeKey),
          ),
        )
        .catch(() => [] as ProjectFeatureNodeRow[]);
      siblingMicroSpecs = buildSiblingMicroSpecSummaries(
        siblingRows.map((r) => serializeFeatureNodeRow(r)),
        featureNode,
      );
    }

    const cleanupDiscard = async () => {
      await this.releaseCandidateSessions(candidateTask, 'optimizer_discard');
      if (this.taskService && candidateTask.mode === 'worktree') {
        await this.taskService
          .finishTask(candidateTask, 'discard', undefined, 'system:project-optimizer')
          .catch(() => {});
      }
    };

    const appendBlacklist = async (files: string[], reason: string) => {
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
          featureNodeKey: run.featureNodeKey ?? null,
          files: files.slice(0, 5),
          reason: reason.slice(0, 220),
        },
      ];
      await this.db
        .update(projectOptimizationConfigs)
        .set({ failureBlacklistJson: sanitizePgValue(next) as unknown[], updatedAt: new Date() })
        .where(eq(projectOptimizationConfigs.projectId, run.projectId))
        .catch(() => {});
    };

    const explicitCrossHostIds = new Set<string>();
    const addCrossHostIfSameHost = (slot?: ExecutorFallbackSlot | null) => {
      if (!slot || slot.channelId || !slot.hostId?.trim()) return;
      if (slot.hostId.trim() === execProject.hostId) {
        explicitCrossHostIds.add(execProject.hostId);
      }
    };
    addCrossHostIfSameHost(cfg.primaryExecutor);
    for (const fb of cfg.fallbackExecutors) addCrossHostIfSameHost(fb);
    for (const r of OPTIMIZATION_AGENT_ROLES) addCrossHostIfSameHost(cfg.roleExecutors?.[r] ?? null);

    const roleForStage = (st: OptimizationPipelineStage): OptimizationAgentRole => {
      if (st === 'scanning') return 'scanner';
      if (st === 'planning') return 'architect';
      if (st === 'implementing') return 'implementer';
      if (st === 'reviewing') return 'reviewer';
      if (st === 'testing') return 'tester';
      return 'evolver';
    };

    const computeStageDuration = (role: OptimizationAgentRole): number | null => {
      const prev = currentStages.find((s) => s.role === role);
      if (!prev?.startedAt) return null;
      const ms = Date.now() - Date.parse(prev.startedAt);
      return Number.isFinite(ms) && ms >= 0 ? ms : null;
    };

    const launchNextRole = async (params: {
      nextRole: OptimizationAgentRole;
      nextStage: OptimizationPipelineStage;
      prompt: string;
      stages: OptimizationStageRecord[];
      gatePatch: Record<string, unknown>;
      nextReworkRound: number;
      summary: string;
      excludedSlotKeys?: ReadonlySet<string>;
      excludedHarnessKeys?: ReadonlySet<string>;
      resumeAnchor?: { externalThreadId: string; slotKey: string } | null;
      resumedPrompt?: string | null;
      isRetry?: boolean;
    }) => {
      // Guard: never launch a next/retry role session into an already cancelled/discarded task.
      const [latestTask] = await this.db
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.id, candidateTask.id))
        .limit(1);
      if (!latestTask || latestTask.status === 'cancelled') {
        throw new Error('Candidate worktree task was already cancelled');
      }
      // Use `auto_in_worktree` across all 6 roles inside physically isolated worktrees so
      // Antigravity ACP never aborts read-only search commands mid-turn; Cloud deterministically
      // enforces file-hash immutability on `scanner`/`architect`/`reviewer`/`evolver`.
      const permLevel =
        candidateTask.mode === 'worktree' && cfg.executionMode !== 'main_dir_readonly_report'
          ? 'auto_in_worktree'
          : 'read_only';
      const attemptedSlotKeys = new Set<string>(params.excludedSlotKeys ?? []);
      const persistedFailedHarnesses = Array.isArray(prevGateReport.runFailedHarnessKeys)
        ? (prevGateReport.runFailedHarnessKeys as unknown[]).filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0,
          )
        : [];
      const effectiveExcludedHarnesses = new Set<string>([
        ...persistedFailedHarnesses,
        ...(params.excludedHarnessKeys ?? []),
      ]);
      const MAX_LAUNCH_SLOT_ATTEMPTS = 4;
      let resolved: Awaited<ReturnType<typeof this.resolveExecutorForRole>> | null = null;
      let started: { id: string } | null = null;
      let usedResume = false;
      let clearedBrokenAnchor = false;
      let usedLaunchFailover = false;
      let lastLaunchErr: unknown = null;

      for (let attempt = 0; attempt < MAX_LAUNCH_SLOT_ATTEMPTS; attempt++) {
        let candidateExec: Awaited<ReturnType<typeof this.resolveExecutorForRole>>;
        try {
          // Pin subsequent role sessions to the SAME host holding the physical git worktree!
          candidateExec = await this.resolveExecutorForRole({
            role: params.nextRole,
            cfg,
            project: execProject,
            explicitCrossHostIds: new Set<string>(),
            excludedSlotKeys: attemptedSlotKeys,
            excludedHarnessKeys: effectiveExcludedHarnesses,
          });
        } catch (resolveErr) {
          lastLaunchErr = resolveErr;
          break;
        }
        const candidateSlotKey = `${execProject.hostId}::${candidateExec.harness.toLowerCase()}::${candidateExec.channelId || 'native'}::${candidateExec.model.toLowerCase()}`;
        if (attemptedSlotKeys.has(candidateSlotKey)) {
          break;
        }
        attemptedSlotKeys.add(candidateSlotKey);

        // Hard isolation invariant (O-5): ONLY `implementer` rework rounds may hot-resume the same
        // thread when the resolved (host, harness, channel, model) slot matches identically.
        // Reviewer / Tester / Scanner / Architect / Evolver NEVER receive `resumeThreadId`.
        const canHotResume =
          params.nextRole === 'implementer' &&
          !params.isRetry &&
          Boolean(params.resumeAnchor?.externalThreadId?.trim()) &&
          params.resumeAnchor?.slotKey === candidateSlotKey;
        try {
          if (canHotResume && params.resumeAnchor) {
            try {
              started = await this.sessionService.startSessionForTask(candidateTask, execProject, {
                role: OPTIMIZATION_ROLE_SESSION_NAMES[params.nextRole],
                harness: candidateExec.harness,
                channelId: candidateExec.channelId,
                model: candidateExec.model,
                effort: candidateExec.effort,
                permissionLevel: permLevel,
                resumeThreadId: params.resumeAnchor.externalThreadId,
                disableInternalResumeFallback: true,
                initialPrompt: params.resumedPrompt?.trim() ? params.resumedPrompt : params.prompt,
                userVisiblePrompt: null,
                skipInitialUserEvent: true,
                preserveTaskStatus: true,
              });
              usedResume = true;
            } catch {
              // Release any partially-spawned hot-resume CLI before cold-starting on the same worktree
              await this.releaseCandidateSessions(
                candidateTask,
                'optimizer_hot_resume_fallback',
              ).catch(() => {});
              // Seamless cold-start fallback with full self-contained `params.prompt`
              clearedBrokenAnchor = true;
              started = await this.sessionService.startSessionForTask(candidateTask, execProject, {
                role: OPTIMIZATION_ROLE_SESSION_NAMES[params.nextRole],
                harness: candidateExec.harness,
                channelId: candidateExec.channelId,
                model: candidateExec.model,
                effort: candidateExec.effort,
                permissionLevel: permLevel,
                initialPrompt: params.prompt,
                userVisiblePrompt: null,
                skipInitialUserEvent: true,
                preserveTaskStatus: true,
              });
            }
          } else {
            started = await this.sessionService.startSessionForTask(candidateTask, execProject, {
              role: OPTIMIZATION_ROLE_SESSION_NAMES[params.nextRole],
              harness: candidateExec.harness,
              channelId: candidateExec.channelId,
              model: candidateExec.model,
              effort: candidateExec.effort,
              permissionLevel: permLevel,
              initialPrompt: params.prompt,
              userVisiblePrompt: null,
              skipInitialUserEvent: true,
              preserveTaskStatus: true,
            });
          }
          resolved = candidateExec;
          break;
        } catch (launchErr) {
          lastLaunchErr = launchErr;
          usedLaunchFailover = true;
          usedResume = false;
          await this.releaseCandidateSessions(
            candidateTask,
            'optimizer_role_launch_failover',
          ).catch(() => {});
        }
      }

      if (!started || !resolved) {
        if (params.nextRole === 'evolver' || params.isRetry) {
          throw lastLaunchErr instanceof Error
            ? lastLaunchErr
            : new Error(String(lastLaunchErr || `Failed to launch role ${params.nextRole}`));
        }
        const errMsg =
          lastLaunchErr instanceof Error
            ? lastLaunchErr.message
            : String(lastLaunchErr || 'unknown session.start error');
        Object.assign(prevGateReport, params.gatePatch);
        currentStages.splice(0, currentStages.length, ...params.stages);
        await abortPipelineWithStageFailure(
          params.nextRole,
          'ROLE_LAUNCH_FAILED',
          `阶段 ${params.nextRole} 启动会话失败（主选与备选池均不可用）：${errMsg.slice(0, 140)}`,
          { roleLaunchFailed: errMsg.slice(0, 240) },
        );
        return;
      }

      const startIso = new Date().toISOString();
      const updatedStages = updatePipelineStage(params.stages, params.nextRole, {
        status: 'running',
        round: params.nextReworkRound,
        sessionId: started.id,
        harness: resolved.harness,
        channelId: resolved.channelId,
        model: resolved.model,
        usedFallback: resolved.usedFallback || usedLaunchFailover,
        fallbackReason:
          resolved.fallbackReason ??
          (usedLaunchFailover
            ? `原选模型启动会话失败，已自动切换至 ${resolved.harness}/${resolved.model}`
            : null),
        startedAt: startIso,
        completedAt: null,
        durationMs: null,
      });
      await this.db
        .update(projectOptimizationRuns)
        .set({
          sessionId: started.id,
          pipelineStage: params.nextStage,
          reworkRound: params.nextReworkRound,
          stagesJson: sanitizePgValue(updatedStages) as OptimizationStageRecord[],
          gateReportJson: sanitizePgValue({
            ...prevGateReport,
            ...params.gatePatch,
            lastStagePrompt: params.prompt.slice(0, MAX_STAGE_PROMPT_PREVIEW_CHARS),
            lastStagePromptFull: params.prompt.slice(0, MAX_STAGE_PROMPT_FULL_CHARS),
            lastLaunchUsedResume: usedResume,
            ...(clearedBrokenAnchor ? { lastImplementerAnchor: null } : {}),
          }) as Record<string, unknown>,
          status: 'running',
          completedAt: null,
          summary: usedLaunchFailover
            ? `${params.summary}（主槽位启动异常，已自动切至 ${resolved.harness}/${resolved.model}）`
            : params.summary,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
    };

    const loadClaimedFindingsDetailed = async (): Promise<MegaBatchFindingInput[]> => {
      if (claimedFindingIds.length === 0) return [];
      const rows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(inArray(projectOptimizationFindings.id, claimedFindingIds))
        .catch(() => [] as ProjectOptimizationFindingRow[]);
      const orderIdx = new Map(claimedFindingIds.map((id, idx) => [id, idx]));
      return rows
        .sort((a, b) => (orderIdx.get(a.id) ?? 9999) - (orderIdx.get(b.id) ?? 9999))
        .map((f) => ({
          id: f.id,
          severity: f.severity,
          surface: f.surface,
          auditDimension: f.auditDimension,
          featureNodeKey: f.featureNodeKey ?? null,
          title: f.title,
          description: f.description || '',
          evidence: f.evidence || null,
          filePaths: Array.isArray(f.filePathsJson)
            ? (f.filePathsJson as unknown[]).filter((x): x is string => typeof x === 'string')
            : [],
        }));
    };

    const loadClaimedLines = async (): Promise<string[]> => {
      const detailed = await loadClaimedFindingsDetailed();
      if (megaBatchCtx && detailed.length > 6) {
        return detailed.map(
          (f, idx) =>
            `  ${idx + 1}. \`${f.id}\` [${f.severity.toUpperCase()} · ${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title).slice(0, 96)}${f.filePaths.length > 0 ? ` (${f.filePaths.slice(0, 2).map((p) => `\`${p}\``).join(', ')})` : ''}`,
        );
      }
      return detailed.map((f, idx) =>
        [
          `  ${idx + 1}. **[${f.severity.toUpperCase()} · ${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title)}**`,
          `     - 目标文件：${f.filePaths.map((p) => `\`${p}\``).join(', ')}`,
          `     - 问题描述：${neutralizeEmbeddedSlashCommands(f.description || '').slice(0, 320)}`,
          ...(f.evidence ? [`     - 源码实证：${neutralizeEmbeddedSlashCommands(f.evidence).slice(0, 220)}`] : []),
        ].join('\n'),
      );
    };

    /**
     * Dispatches 1..inWorktreeConcurrency file-disjoint Implementer worker sessions in parallel
     * inside the SAME physical git worktree (`candidateTask.worktreePath`).
     */
    const launchMegaBatchWorkerWave = async (params: {
      shards: MegaBatchShardReceipt[];
      planSpec: PlanSpecArtifact;
      stages: OptimizationStageRecord[];
      gatePatch?: Record<string, unknown>;
      excludedSlotKeysByShard?: Record<string, ReadonlySet<string>>;
    }): Promise<{ updatedShards: MegaBatchShardReceipt[]; launchedCount: number }> => {
      const mb = megaBatchCtx!;
      const nextShards = params.shards.map((s) => ({ ...s }));
      const runnable = pickNextRunnableMegaShards(nextShards, mb.inWorktreeConcurrency);
      if (runnable.length === 0) {
        return { updatedShards: nextShards, launchedCount: 0 };
      }

      const [latestTask] = await this.db
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.id, candidateTask.id))
        .limit(1);
      if (!latestTask || latestTask.status === 'cancelled') {
        throw new Error('Candidate worktree task was already cancelled');
      }

      const allDetailed = await loadClaimedFindingsDetailed();
      const detailedById = new Map(allDetailed.map((f) => [f.id, f]));
      const permLevel =
        candidateTask.mode === 'worktree' && cfg.executionMode !== 'main_dir_readonly_report'
          ? 'auto_in_worktree'
          : 'read_only';
      const usedSlots = new Set<number>(
        nextShards
          .filter((s) => s.status === 'running' && typeof s.workerSlot === 'number')
          .map((s) => s.workerSlot!),
      );
      const allocSlot = (): number => {
        for (let slot = 1; slot <= Math.max(mb.inWorktreeConcurrency, MAX_DRAIN_PARALLEL_CONCURRENCY); slot++) {
          if (!usedSlots.has(slot)) {
            usedSlots.add(slot);
            return slot;
          }
        }
        return usedSlots.size + 1;
      };

      const persistedFailedHarnesses = Array.isArray(prevGateReport.runFailedHarnessKeys)
        ? (prevGateReport.runFailedHarnessKeys as unknown[]).filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0,
          )
        : [];
      let launchedCount = 0;
      let latestSessionId = run.sessionId;
      let latestResolved: Awaited<ReturnType<typeof this.resolveExecutorForRole>> | null = null;

      for (const target of runnable) {
        const idx = nextShards.findIndex((s) => s.shardId === target.shardId);
        if (idx < 0) continue;
        const slot = allocSlot();
        const siblingLockedFiles = Array.from(
          new Set([
            ...nextShards
              .filter((s) => s.shardId !== target.shardId && s.status === 'running')
              .flatMap((s) => s.allowedFiles),
            ...runnable
              .filter((s) => s.shardId !== target.shardId)
              .flatMap((s) => s.allowedFiles),
          ]),
        );
        const shardFindings = target.findingIds
          .map((id) => detailedById.get(id))
          .filter((f): f is MegaBatchFindingInput => Boolean(f));
        const workerPrompt = buildMegaBatchWorkerImplementerPrompt({
          projectName: runProject.name,
          branchName: run.branchName ?? null,
          megaBatch: mb,
          shard: target,
          totalShards: nextShards.length,
          shardFindings,
          siblingLockedFiles,
          planSpec: params.planSpec,
          ...(target.error ? { reworkIssues: [target.error] } : {}),
        });

        const attemptedSlots = new Set<string>(params.excludedSlotKeysByShard?.[target.shardId] ?? []);
        const excludedHarnesses = new Set<string>(persistedFailedHarnesses);
        let startedSes: { id: string } | null = null;
        let resolvedExec: Awaited<ReturnType<typeof this.resolveExecutorForRole>> | null = null;
        let lastErr: unknown = null;

        for (let attempt = 0; attempt < 4; attempt++) {
          let candExec: Awaited<ReturnType<typeof this.resolveExecutorForRole>>;
          try {
            candExec = await this.resolveExecutorForRole({
              role: 'implementer',
              cfg,
              project: execProject,
              explicitCrossHostIds: new Set<string>(),
              excludedSlotKeys: attemptedSlots,
              excludedHarnessKeys: excludedHarnesses,
            });
          } catch (resErr) {
            lastErr = resErr;
            break;
          }
          const slotKey = `${execProject.hostId}::${candExec.harness.toLowerCase()}::${candExec.channelId || 'native'}::${candExec.model.toLowerCase()}`;
          if (attemptedSlots.has(slotKey)) break;
          attemptedSlots.add(slotKey);
          try {
            startedSes = await this.sessionService.startSessionForTask(candidateTask, execProject, {
              role: `project_opt_impl_w${slot}`,
              harness: candExec.harness,
              channelId: candExec.channelId,
              model: candExec.model,
              effort: candExec.effort,
              permissionLevel: permLevel,
              initialPrompt: workerPrompt,
              userVisiblePrompt: null,
              skipInitialUserEvent: true,
              preserveTaskStatus: true,
            });
            resolvedExec = candExec;
            break;
          } catch (startErr) {
            lastErr = startErr;
          }
        }

        if (startedSes && resolvedExec) {
          nextShards[idx] = {
            ...nextShards[idx]!,
            status: 'running',
            workerSlot: slot,
            sessionId: startedSes.id,
            harness: resolvedExec.harness,
            model: resolvedExec.model,
            error: null,
            startedAt: new Date().toISOString(),
            completedAt: null,
          };
          latestSessionId = startedSes.id;
          latestResolved = resolvedExec;
          launchedCount++;
        } else {
          usedSlots.delete(slot);
          nextShards[idx] = {
            ...nextShards[idx]!,
            status: 'failed',
            error:
              (lastErr instanceof Error ? lastErr.message : String(lastErr || 'worker_launch_failed')).slice(
                0,
                200,
              ),
            completedAt: new Date().toISOString(),
          };
        }
      }

      const runningNow = nextShards.filter((s) => s.status === 'running');
      const passedNow = nextShards.filter((s) => s.status === 'passed').length;
      const failedNow = nextShards.filter((s) => s.status === 'failed').length;
      const stageSummary = `③ 单 Worktree 并行修复中（合并 ${mb.findingCount} 项 · 已完成 ${passedNow}/${nextShards.length} 分片${failedNow > 0 ? ` · 失败 ${failedNow}` : ''} · 当前并行 ${runningNow.length}/${mb.inWorktreeConcurrency} 路）`;
      const updatedStages = updatePipelineStage(params.stages, 'implementer', {
        status: 'running',
        round: reworkRound,
        sessionId: latestSessionId ?? undefined,
        ...(latestResolved
          ? {
              harness: latestResolved.harness,
              channelId: latestResolved.channelId,
              model: latestResolved.model,
            }
          : {}),
        summary: stageSummary,
        startedAt:
          params.stages.find((s) => s.role === 'implementer')?.startedAt ??
          new Date().toISOString(),
        completedAt: null,
        durationMs: null,
      });

      await this.db
        .update(projectOptimizationRuns)
        .set({
          sessionId: latestSessionId,
          pipelineStage: 'implementing',
          stagesJson: sanitizePgValue(updatedStages) as OptimizationStageRecord[],
          gateReportJson: sanitizePgValue({
            ...prevGateReport,
            ...(params.gatePatch ?? {}),
            megaBatchShards: nextShards,
          }) as Record<string, unknown>,
          status: 'running',
          completedAt: null,
          summary: stageSummary,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});
      return { updatedShards: nextShards, launchedCount };
    };

    const fetchNormalizedDiff = async () => {
      if (!this.taskService) {
        return {
          diffFiles: [] as Array<{ path: string; status?: string; patch: string; additions: number; deletions: number }>,
          touchedPaths: [] as string[],
          totalAdditions: 0,
          totalDeletions: 0,
          diffError: 'task_service_unavailable' as string | null,
        };
      }
      try {
        const diff = await this.taskService.getDiff(candidateTask);
        if (!Array.isArray(diff.files)) throw new Error('invalid_diff_files');
        if (!diff.files.length && (diff.totalAdditions || diff.totalDeletions)) {
          throw new Error('incomplete_diff_files');
        }
        const diffFiles = diff.files.map((f) => {
          const rec = f && typeof f === 'object' ? (f as Record<string, unknown>) : {};
          const path = rec.path ?? rec.filePath ?? rec.newPath;
          if (typeof path !== 'string') throw new Error('invalid_diff_path');
          return {
            path: path.trim().replace(/\\/g, '/'),
            status: typeof rec.status === 'string' ? rec.status : undefined,
            patch: formatDiffFilePatch(rec),
            additions: Number(rec.additions ?? 0),
            deletions: Number(rec.deletions ?? 0),
          };
        });
        const touchedPaths = diffFiles.map((f) => f.path);
        if (touchedPaths.includes('') || new Set(touchedPaths).size !== touchedPaths.length) {
          throw new Error('invalid_diff_paths');
        }
        return {
          diffFiles,
          touchedPaths,
          totalAdditions: Number(diff.totalAdditions ?? 0),
          totalDeletions: Number(diff.totalDeletions ?? 0),
          diffError: null as string | null,
        };
      } catch (err) {
        return {
          diffFiles: [] as Array<{ path: string; status?: string; patch: string; additions: number; deletions: number }>,
          touchedPaths: [] as string[],
          totalAdditions: 0,
          totalDeletions: 0,
          diffError:
            (err instanceof Error ? err.message : String(err)).slice(0, 300) || 'get_diff_failed',
        };
      }
    };

    const holdForDiffInspection = async (error: string) => {
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'review_ready',
          pipelineStage: 'settled',
          summary: `阶段 ${activeStage} 获取沙箱 Diff 异常（${error.slice(0, 120)}），已保留沙箱和原始基线待检查`,
          gateReportJson: sanitizePgValue(stripEphemeralGateFields({
            ...prevGateReport,
            gate1Diff: { passed: false, infraError: true, error, stage: activeStage },
          })) as Record<string, unknown>,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    };

    const finalizeStage6Disposal = async (
      evolverFeedback: EvolverFeedbackArtifact | null,
      evolverStageNote: string,
    ) => {
      const stagesDone = updatePipelineStage(currentStages, 'evolver', {
        status: 'passed',
        round: reworkRound,
        verdict: evolverFeedback ? 'DISTILLED' : 'DETERMINISTIC',
        summary: evolverFeedback?.summary || evolverStageNote,
        artifactJson: evolverFeedback
          ? (sanitizePgValue(evolverFeedback) as unknown as Record<string, unknown>)
          : null,
        completedAt: new Date().toISOString(),
        durationMs: computeStageDuration('evolver'),
      });

      const planSpec = (prevGateReport.planSpec ?? null) as PlanSpecArtifact | null;
      const verifiedDiff = (prevGateReport.verifiedDiffMeta ?? null) as {
        touchedPaths?: string[];
        totalAdditions?: number;
        totalDeletions?: number;
        gate3Passed?: boolean;
        gate4Passed?: boolean;
      } | null;
      const touchedPaths = Array.isArray(verifiedDiff?.touchedPaths)
        ? verifiedDiff!.touchedPaths
        : Array.isArray((prevGateReport.gate1Diff as { touchedFiles?: unknown } | undefined)?.touchedFiles)
          ? ((prevGateReport.gate1Diff as { touchedFiles: string[] }).touchedFiles ?? [])
          : [];
      const totalAdditions = verifiedDiff?.totalAdditions ?? run.additions ?? 0;
      const totalDeletions = verifiedDiff?.totalDeletions ?? run.deletions ?? 0;
      const gate3Passed = verifiedDiff?.gate3Passed !== false;
      const gate4Passed = verifiedDiff?.gate4Passed !== false;

      // Record distilled engineering lesson into `learning_items` (`proposed` project rule) when Evolver surfaced one
      if (evolverFeedback?.lessonTitle && evolverFeedback?.lessonRuleMarkdown) {
        const slug = evolverRuleSlug(evolverFeedback.lessonTitle);
        const validatedDeclCheck =
          evolverFeedback.lessonDeclarativeCheck &&
          isSafeRegexPattern(evolverFeedback.lessonDeclarativeCheck.regex).ok
            ? (sanitizePgValue(evolverFeedback.lessonDeclarativeCheck) as unknown as Record<string, unknown>)
            : null;
        await this.db
          .insert(learningItems)
          .values({
            id: `lrn_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            scope: 'project',
            scopeKey: run.projectId,
            category: 'project_rule',
            projectId: run.projectId,
            hostId: run.hostId ?? candidateTask.hostId,
            sourceTaskId: candidateTask.id,
            sourceSessionId: run.sessionId ?? null,
            kind: 'rule',
            slug,
            title: evolverFeedback.lessonTitle,
            targetPath: `.agents/rules/${slug}.md`,
            problemSummary: evolverFeedback.lessonRootCause || '',
            rootCause: evolverFeedback.lessonRootCause || '',
            fixSummary: evolverFeedback.lessonFixSummary || '',
            contentMarkdown: evolverFeedback.lessonRuleMarkdown,
            declarativeCheckJson: validatedDeclCheck,
            confidence: reworkRound > 0 ? 82 : 74,
            evidenceJson: sanitizePgValue([
              {
                source: 'evolver_6role',
                runId: run.id,
                featureNodeKey: run.featureNodeKey ?? null,
                reworkRound,
                ...(evolverFeedback.lessonDeclarativeCheckRejectedReason
                  ? {
                      declarativeCheckRejectedReason:
                        evolverFeedback.lessonDeclarativeCheckRejectedReason,
                    }
                  : {}),
              },
            ]) as unknown[],
            status: 'proposed',
            injectionTier: 'domain_triggered',
            triggerGlobsJson: sanitizePgValue(touchedPaths.slice(0, 6)) as string[],
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoNothing()
          .catch(() => {});
      }

      // Valve 1: Same-file proliferation damping + Zero-Spillover gate during drain / mega-batch / high watermark
      const touchedLowerSet = new Set(touchedPaths.map((p) => p.toLowerCase()));
      const stage6SpillGate = await this.shouldSuppressSpilloverFindings(
        run.projectId,
        repoKey,
        megaBatchCtx,
      );
      let discoveredCount = 0;
      if (
        !stage6SpillGate.suppress &&
        evolverFeedback?.deferredFindings &&
        evolverFeedback.deferredFindings.length > 0
      ) {
        const damped = evolverFeedback.deferredFindings
          .filter((df) => {
            const first = normalizeFindingFilePath(df.filePaths[0] ?? '');
            return first && !touchedLowerSet.has(first);
          })
          .slice(0, MAX_NORMAL_STAGE_DEFERRED_FINDINGS)
          .map((df) => ({
            auditDimension: run.auditDimension,
            surface: df.surface ?? 'boundary',
            disposalTrack: df.disposalTrack ?? 'auto_fix',
            severity: df.severity ?? 'medium',
            title: df.title,
            description: df.description,
            evidence: df.evidence ?? '',
            filePaths: df.filePaths,
          }));
        if (damped.length > 0) {
          const ing = await this.ingestParsedFindings({
            projectId: run.projectId,
            canonicalRepoKey: repoKey,
            sourceRunId: run.id,
            parsed: damped,
          }).catch(() => ({ insertedCount: 0 }));
          discoveredCount = ing.insertedCount;
        }
      }

      const priorDiscoveredStage6 =
        typeof prevGateReport.discoveredFindingsCount === 'number' &&
        Number.isFinite(prevGateReport.discoveredFindingsCount)
          ? prevGateReport.discoveredFindingsCount
          : 0;
      const totalDiscoveredStage6 = priorDiscoveredStage6 + discoveredCount;

      const finalSummaryText =
        evolverFeedback?.summary ||
        planSpec?.title ||
        `${featureNode.title} 6 角色流水线优化完成`;

      const gateReport: Record<string, unknown> = stripEphemeralGateFields({
        ...prevGateReport,
        ...(evolverFeedback ? { evolverFeedback } : {}),
        ...(totalDiscoveredStage6 > 0 ? { discoveredFindingsCount: totalDiscoveredStage6 } : {}),
        aiSummary: finalSummaryText,
      });

      const epicReceiptsStage6 = Array.isArray(prevGateReport.epicSliceReceipts)
        ? (prevGateReport.epicSliceReceipts as EpicSliceExecutionReceipt[])
        : [];
      const isEpicMultiSlice =
        epicReceiptsStage6.length >= 2 || (planSpec?.epicSlices?.length ?? 0) >= 2;

      const mustReviewCard =
        isEpicMultiSlice ||
        planSpec?.changeKind === 'ui_ux' ||
        planSpec?.changeKind === 'arch_consolidation' ||
        (isVisibleUiTrack && cfg.uiDisposalPolicy === 'review_card') ||
        cfg.disposalPolicy === 'review_card' ||
        run.disposalPolicy === 'review_card' ||
        !gate3Passed ||
        !gate4Passed ||
        baselineSync?.status === 'diverged';

      const canAutoMerge =
        !mustReviewCard &&
        candidateTask.mode === 'worktree' &&
        Boolean(this.taskService);

      if (canAutoMerge) {
        try {
          await this.releaseCandidateSessions(candidateTask, 'optimizer_auto_merge');
          const commitMsg = `chore(self-optimize): verified 6-agent optimization [${featureNode.nodeKey}]`;
          const finishRes = await this.withProjectMergeLock(run.projectId, () =>
            this.taskService!.finishTask(
              candidateTask,
              'merge',
              commitMsg,
              'system:project-optimizer',
            ),
          );
          const pickSha = (...vals: unknown[]): string | null => {
            for (const v of vals) {
              if (typeof v === 'string' && v.trim()) return v.trim();
            }
            return null;
          };
          const mergedSha = pickSha(
            finishRes.result?.mergedHead,
            finishRes.result?.commitSha,
            finishRes.result?.mergeCommit,
            finishRes.result?.sha,
          );
          const explicitResolvedIds = collectExplicitResolvedFindingIds(gateReport, [
            ...(evolverFeedback?.resolvedFindingIds ?? []),
            ...(evolverFeedback?.alreadyFixedFindingIds ?? []),
          ]);
          const resolvedIds = await this.resolveClaimedFindings(
            run.id,
            mergedSha,
            touchedPaths,
            explicitResolvedIds,
          ).catch(() => []);
          if (resolvedIds.length > 0) {
            gateReport.resolvedFindingIds = resolvedIds;
          }
          await this.updateFeatureNodeOnOutcome({
            projectId: run.projectId,
            nodeKey: run.featureNodeKey,
            runId: run.id,
            outcome: 'merged',
            changeKind: planSpec?.changeKind ?? null,
            healthScore: evolverFeedback?.nodeHealthScore ?? 92,
            summary: finalSummaryText,
          }).catch(() => {});
          await this.db
            .update(projectOptimizationRuns)
            .set({
              status: 'auto_merged',
              pipelineStage: 'settled',
              stagesJson: sanitizePgValue(stagesDone) as OptimizationStageRecord[],
              touchedFilesCount: touchedPaths.length,
              additions: totalAdditions,
              deletions: totalDeletions,
              gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
              summary: `6 角色全绿自动合入（${touchedPaths.length} 文件，+${totalAdditions}/-${totalDeletions}）：${finalSummaryText.slice(0, 150)}`,
              mergedCommitSha: mergedSha,
              completedAt: new Date(),
            })
            .where(eq(projectOptimizationRuns.id, run.id));
          return;
        } catch (mergeErr) {
          const errMsg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
          const fallbackReason = `6 角色审核与门禁全绿，但自动合入遇阻（${errMsg.slice(0, 120)}），已保留沙箱转为待人工确认卡片`;
          const pendingApprovalId = await this.createOptimizationReviewApproval({
            run: { ...run, stagesJson: stagesDone },
            candidateTask,
            touchedPaths,
            totalAdditions,
            totalDeletions,
            gateReport,
            aiSummary: finalSummaryText,
            holdReason: fallbackReason,
          }).catch(() => null);
          await this.updateFeatureNodeOnOutcome({
            projectId: run.projectId,
            nodeKey: run.featureNodeKey,
            runId: run.id,
            outcome: 'review_ready',
            healthScore: evolverFeedback?.nodeHealthScore ?? 88,
            summary: fallbackReason,
          }).catch(() => {});
          await this.db
            .update(projectOptimizationRuns)
            .set({
              status: 'review_ready',
              pipelineStage: 'settled',
              stagesJson: sanitizePgValue(stagesDone) as OptimizationStageRecord[],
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

      const passedEpicCount = epicReceiptsStage6.filter((r) => r.status === 'passed').length;
      const holdReason =
        baselineSync?.status === 'diverged'
          ? `本地分支与 origin/${candidateTask.baseBranch || 'main'} 存在分叉（领先 ${baselineSync.localAhead} / 落后 ${baselineSync.remoteAhead}），6 角色验证已全绿，安全转为人工确认卡片`
          : isEpicMultiSlice
            ? `已完成 ${passedEpicCount || (planSpec?.epicSlices?.length ?? 2)}/${epicReceiptsStage6.length || (planSpec?.epicSlices?.length ?? 2)} 个子功能纵深切片协作与四重门禁校验，汇总生成完整功能验收卡待确认合入`
            : planSpec?.changeKind === 'arch_consolidation'
              ? '跨模块架构收敛提案已通过 6 角色审核与定向测试，待人工审查 Diff 后确认合入'
              : planSpec?.changeKind === 'ui_ux' || isVisibleUiTrack
                ? '显性 UI/交互升级已通过 6 角色审核与定向测试，待人工审查 Diff 后确认合入'
                : !gate3Passed
                  ? `改动规模超出自动合入预算（${touchedPaths.length} 文件/+${totalAdditions} 行），安全转为人工确认卡片`
                  : '已完成 6 角色协作与四重门禁校验，待人工审查回执与 Diff 后确认合入';
      const pendingApprovalId = await this.createOptimizationReviewApproval({
        run: { ...run, stagesJson: stagesDone },
        candidateTask,
        touchedPaths,
        totalAdditions,
        totalDeletions,
        gateReport,
        aiSummary: finalSummaryText,
        holdReason,
      }).catch(() => null);
      await this.updateFeatureNodeOnOutcome({
        projectId: run.projectId,
        nodeKey: run.featureNodeKey,
        runId: run.id,
        outcome: 'review_ready',
        healthScore: evolverFeedback?.nodeHealthScore ?? 88,
        summary: finalSummaryText,
      }).catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'review_ready',
          pipelineStage: 'settled',
          disposalPolicy: 'review_card',
          stagesJson: sanitizePgValue(stagesDone) as OptimizationStageRecord[],
          touchedFilesCount: touchedPaths.length,
          additions: totalAdditions,
          deletions: totalDeletions,
          gateReportJson: sanitizePgValue({
            ...gateReport,
            ...(pendingApprovalId ? { pendingApprovalId } : {}),
          }) as Record<string, unknown>,
          summary: `${holdReason}：${finalSummaryText.slice(0, 120)}`,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    };

    const tryRetryStageOnce = async (
      failedRole: OptimizationAgentRole,
      stageKey: OptimizationPipelineStage,
      reasonLabel: string,
      allowSameSlotFallback = false,
      preferSameSlotColdFallback = false,
      opts?: { isUpstreamFailure?: boolean; markHarnessFailed?: boolean },
    ): Promise<boolean> => {
      const MAX_UPSTREAM_FAILOVER_RETRIES = 3;
      const stageRetries =
        prevGateReport.stageRetries && typeof prevGateReport.stageRetries === 'object'
          ? { ...(prevGateReport.stageRetries as Record<string, number>) }
          : {};
      const stageUpstreamRetries =
        prevGateReport.stageUpstreamRetries &&
        typeof prevGateReport.stageUpstreamRetries === 'object'
          ? { ...(prevGateReport.stageUpstreamRetries as Record<string, number>) }
          : {};
      const stageFailedSlotKeysRaw =
        prevGateReport.stageFailedSlotKeys &&
        typeof prevGateReport.stageFailedSlotKeys === 'object'
          ? (prevGateReport.stageFailedSlotKeys as Record<string, unknown>)
          : {};
      const stageFailedSlotKeys: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(stageFailedSlotKeysRaw)) {
        if (Array.isArray(v)) {
          stageFailedSlotKeys[k] = v.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      }
      const runFailedHarnessKeys = new Set<string>(
        Array.isArray(prevGateReport.runFailedHarnessKeys)
          ? (prevGateReport.runFailedHarnessKeys as unknown[]).filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0,
            )
          : [],
      );
      const resumeColdFallbackRounds =
        prevGateReport.resumeColdFallbackRounds &&
        typeof prevGateReport.resumeColdFallbackRounds === 'object'
          ? { ...(prevGateReport.resumeColdFallbackRounds as Record<string, number>) }
          : {};
      const roundRetryKey = `${failedRole}:r${reworkRound}`;
      const priorRetries = Number(stageRetries[roundRetryKey] ?? 0);
      const priorUpstreamRetries = Number(stageUpstreamRetries[roundRetryKey] ?? 0);
      const priorResumeColdFallbacks = Number(resumeColdFallbackRounds[roundRetryKey] ?? 0);
      const prevStageEntry = currentStages.find((s) => s.role === failedRole);
      const failedSlotKey =
        prevStageEntry?.harness && prevStageEntry?.model
          ? `${execProject.hostId}::${prevStageEntry.harness.toLowerCase()}::${prevStageEntry.channelId || 'native'}::${prevStageEntry.model.toLowerCase()}`
          : null;
      const cumulativeExcludedSlots = new Set<string>(stageFailedSlotKeys[roundRetryKey] ?? []);
      if (failedSlotKey) {
        cumulativeExcludedSlots.add(failedSlotKey);
      }
      if (opts?.markHarnessFailed && prevStageEntry?.harness) {
        runFailedHarnessKeys.add(`${execProject.hostId}::${prevStageEntry.harness.toLowerCase()}`);
      }
      stageFailedSlotKeys[roundRetryKey] = Array.from(cumulativeExcludedSlots);
      const nextRunFailedHarnesses = Array.from(runFailedHarnessKeys);
      const lastPrompt =
        typeof prevGateReport.lastStagePromptFull === 'string' &&
        prevGateReport.lastStagePromptFull.trim()
          ? prevGateReport.lastStagePromptFull
          : typeof prevGateReport.lastStagePrompt === 'string' &&
              prevGateReport.lastStagePrompt.trim()
            ? prevGateReport.lastStagePrompt
            : null;
      if (!lastPrompt) return false;

      // Accumulate elapsed duration from the failed/malformed attempt before relaunching
      const failedDurMs = computeStageDuration(failedRole);
      const stagesWithAttemptDuration =
        failedDurMs !== null
          ? updatePipelineStage(currentStages, failedRole, {
              status: 'rework',
              round: reworkRound,
              durationMs: failedDurMs,
              completedAt: new Date().toISOString(),
            })
          : currentStages;

      let triedSameSlotColdFallback = false;
      if (preferSameSlotColdFallback && allowSameSlotFallback) {
        if (priorResumeColdFallbacks < 1) {
          triedSameSlotColdFallback = true;
          try {
            resumeColdFallbackRounds[roundRetryKey] = priorResumeColdFallbacks + 1;
            await this.releaseCandidateSessions(
              candidateTask,
              'optimizer_hot_resume_fallback',
            ).catch(() => {});
            await launchNextRole({
              nextRole: failedRole,
              nextStage: stageKey,
              prompt: lastPrompt,
              stages: stagesWithAttemptDuration,
              gatePatch: {
                stageRetries,
                stageUpstreamRetries,
                stageFailedSlotKeys,
                runFailedHarnessKeys: nextRunFailedHarnesses,
                resumeColdFallbackRounds,
                lastImplementerAnchor: null,
                lastLaunchUsedResume: false,
              },
              nextReworkRound: reworkRound,
              summary: `阶段 ${failedRole} ${reasonLabel}，正在同槽位冷启重试一次（携带完整上下文）…`,
              isRetry: true,
            });
            return true;
          } catch {
            // Fall through to cross-slot fallback below without duplicating same-slot retry
          }
        }
      }

      const isUpstreamFail = Boolean(opts?.isUpstreamFailure);
      if (isUpstreamFail) {
        if (priorUpstreamRetries >= MAX_UPSTREAM_FAILOVER_RETRIES) return false;
      } else if (priorRetries >= 1) {
        return false;
      }

      if (failedSlotKey) {
        try {
          const altExec = await this.resolveExecutorForRole({
            role: failedRole,
            cfg,
            project: execProject,
            explicitCrossHostIds: new Set<string>(),
            excludedSlotKeys: cumulativeExcludedSlots,
            excludedHarnessKeys: runFailedHarnessKeys,
          });
          const altKey = `${execProject.hostId}::${altExec.harness.toLowerCase()}::${altExec.channelId || 'native'}::${altExec.model.toLowerCase()}`;
          if (!cumulativeExcludedSlots.has(altKey)) {
            if (isUpstreamFail) {
              stageUpstreamRetries[roundRetryKey] = priorUpstreamRetries + 1;
            } else {
              stageRetries[roundRetryKey] = priorRetries + 1;
            }
            await launchNextRole({
              nextRole: failedRole,
              nextStage: stageKey,
              prompt: lastPrompt,
              stages: stagesWithAttemptDuration,
              gatePatch: {
                stageRetries,
                stageUpstreamRetries,
                stageFailedSlotKeys,
                runFailedHarnessKeys: nextRunFailedHarnesses,
                resumeColdFallbackRounds,
                ...(failedRole === 'implementer'
                  ? { lastImplementerAnchor: null, lastLaunchUsedResume: false }
                  : {}),
              },
              nextReworkRound: reworkRound,
              summary: `阶段 ${failedRole} ${reasonLabel}，已自动切换备选模型 ${altExec.harness}/${altExec.model} 重试…`,
              excludedSlotKeys: cumulativeExcludedSlots,
              excludedHarnessKeys: runFailedHarnessKeys,
              isRetry: true,
            });
            return true;
          }
        } catch {
          // Fall through to same-slot retry when explicitly permitted
        }
      }

      if (allowSameSlotFallback && !triedSameSlotColdFallback && priorRetries < 1) {
        try {
          stageRetries[roundRetryKey] = priorRetries + 1;
          await launchNextRole({
            nextRole: failedRole,
            nextStage: stageKey,
            prompt: lastPrompt,
            stages: stagesWithAttemptDuration,
            gatePatch: {
              stageRetries,
              stageUpstreamRetries,
              stageFailedSlotKeys,
              runFailedHarnessKeys: nextRunFailedHarnesses,
              resumeColdFallbackRounds,
              ...(failedRole === 'implementer'
                ? { lastImplementerAnchor: null, lastLaunchUsedResume: false }
                : {}),
            },
            nextReworkRound: reworkRound,
            summary: `阶段 ${failedRole} ${reasonLabel}，正在同槽位自动重试一次…`,
            isRetry: true,
          });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    const abortPipelineWithStageFailure = async (
      failedRole: OptimizationAgentRole,
      verdictCode: string,
      reason: string,
      extraGatePatch: Record<string, unknown> = {},
      diffCounts?: {
        touchedFilesCount: number;
        additions: number;
        deletions: number;
        touchedPaths?: string[];
      } | null,
    ) => {
      let failedStages = updatePipelineStage(currentStages, failedRole, {
        status: 'failed',
        round: reworkRound,
        verdict: verdictCode,
        summary: reason,
        completedAt: new Date().toISOString(),
        durationMs: computeStageDuration(failedRole),
      });
      for (const s of failedStages) {
        if (s.status === 'pending') {
          failedStages = updatePipelineStage(failedStages, s.role, {
            status: 'skipped',
            round: reworkRound,
            summary: `前置阶段 ${failedRole} 中止，已跳过`,
          });
        }
      }
      const fallbackDiffCounts =
        prevGateReport.lastObservedDiffCounts &&
        typeof prevGateReport.lastObservedDiffCounts === 'object'
          ? (prevGateReport.lastObservedDiffCounts as {
              touchedFilesCount?: number;
              additions?: number;
              deletions?: number;
            })
          : null;
      const persistedTouched =
        diffCounts?.touchedFilesCount ?? fallbackDiffCounts?.touchedFilesCount ?? run.touchedFilesCount ?? 0;
      const persistedAdditions =
        diffCounts?.additions ?? fallbackDiffCounts?.additions ?? run.additions ?? 0;
      const persistedDeletions =
        diffCounts?.deletions ?? fallbackDiffCounts?.deletions ?? run.deletions ?? 0;

      // Zero-loss Epic Partial Hold: if >=1 prior sub-feature slice already passed Stage ⑤ Tester + Gate 1/2/4
      // and a subsequent slice hits a non-sensitive stage failure, NEVER destroy verified prior-slice edits!
      const priorReceiptsForAbort = Array.isArray(prevGateReport.epicSliceReceipts)
        ? (prevGateReport.epicSliceReceipts as EpicSliceExecutionReceipt[]).map((r) => ({ ...r }))
        : [];
      const curEpicIdxForAbort = Number(prevGateReport.activeEpicSliceIndex ?? 0);
      const hasPriorVerifiedSlice =
        verdictCode !== 'SENSITIVE_FILE_BLOCKED' &&
        curEpicIdxForAbort > 0 &&
        priorReceiptsForAbort.some((r) => r.status === 'passed');
      if (hasPriorVerifiedSlice) {
        if (priorReceiptsForAbort[curEpicIdxForAbort]) {
          priorReceiptsForAbort[curEpicIdxForAbort] = {
            ...priorReceiptsForAbort[curEpicIdxForAbort]!,
            status: 'blocked',
            blockedReason: reason.slice(0, 220),
          };
        }
        const passedCnt = priorReceiptsForAbort.filter((r) => r.status === 'passed').length;
        const roleLabelMap: Record<string, string> = {
          scanner: '扫描',
          architect: '方案',
          implementer: '修复',
          reviewer: '审核',
          tester: '测试',
          evolver: '反馈',
        };
        const failedRoleLabel = roleLabelMap[failedRole] ?? failedRole;
        const conciseHoldHeadline = `子功能纵深修复 (${passedCnt}/${priorReceiptsForAbort.length} 片) · S${curEpicIdxForAbort + 1} ${failedRoleLabel}遇阻待审`;
        const holdMsg = `已完成前 ${passedCnt}/${priorReceiptsForAbort.length} 个子功能切片验证，子切片 S${curEpicIdxForAbort + 1} 在阶段 ${failedRole} 遇阻（已保留全部已完成代码转为完整验收卡待人工检视）：${reason.slice(0, 140)}`;
        const holdGateReport = stripEphemeralGateFields({
          ...prevGateReport,
          ...extraGatePatch,
          failedRole,
          aiSummary: conciseHoldHeadline,
          epicPartialHold: true,
          epicSliceReceipts: priorReceiptsForAbort,
          gate2Invariants: {
            passed: false,
            violations: [`子功能切片 S${curEpicIdxForAbort + 1} 未收口：${reason.slice(0, 160)}`],
          },
        });
        const pendingApprovalId = await this.createOptimizationReviewApproval({
          run: { ...run, stagesJson: failedStages },
          candidateTask,
          touchedPaths: [],
          totalAdditions: persistedAdditions,
          totalDeletions: persistedDeletions,
          gateReport: holdGateReport,
          aiSummary: conciseHoldHeadline,
          holdReason: holdMsg,
        }).catch(() => null);
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'review_ready',
          summary: holdMsg,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'review_ready',
            pipelineStage: 'settled',
            disposalPolicy: 'review_card',
            stagesJson: sanitizePgValue(failedStages) as OptimizationStageRecord[],
            touchedFilesCount: persistedTouched,
            additions: persistedAdditions,
            deletions: persistedDeletions,
            summary: holdMsg,
            gateReportJson: sanitizePgValue({
              ...holdGateReport,
              ...(pendingApprovalId ? { pendingApprovalId } : {}),
            }) as Record<string, unknown>,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }

      // Zero-loss Mega-Batch Partial Hold: when a Single-Worktree 50-finding Mega-Batch has already
      // completed >=1 parallel shard and hits a non-sensitive stage failure (e.g. Reviewer/Tester
      // REWORK_LIMIT_REACHED on 1 stubborn baseline assertion), NEVER destroy hours of verified
      // multi-shard code via `cleanupDiscard()`! Preserve the worktree branch as a `review_ready`
      // proposal card so the owner can inspect, patch the single remaining blocker, and merge safely.
      const megaShardsForAbort = Array.isArray(extraGatePatch.megaBatchShards)
        ? (extraGatePatch.megaBatchShards as MegaBatchShardReceipt[])
        : Array.isArray(prevGateReport.megaBatchShards)
          ? (prevGateReport.megaBatchShards as MegaBatchShardReceipt[])
          : [];
      const passedMegaShardsCount = megaShardsForAbort.filter((s) => s.status === 'passed').length;
      const hasPriorVerifiedMegaBatch =
        verdictCode !== 'SENSITIVE_FILE_BLOCKED' &&
        Boolean(megaBatchCtx?.enabled) &&
        passedMegaShardsCount > 0 &&
        (failedRole === 'implementer' ||
          failedRole === 'reviewer' ||
          failedRole === 'tester' ||
          failedRole === 'evolver');
      if (hasPriorVerifiedMegaBatch) {
        const heldTouchedPaths =
          Array.isArray(diffCounts?.touchedPaths) && diffCounts.touchedPaths.length > 0
            ? diffCounts.touchedPaths
            : Array.from(new Set(megaShardsForAbort.flatMap((s) => s.touchedFiles ?? [])));
        const roleLabelMap: Record<string, string> = {
          scanner: '扫描',
          architect: '方案',
          implementer: '修复',
          reviewer: '审核',
          tester: '测试',
          evolver: '反馈',
        };
        const failedRoleLabel = roleLabelMap[failedRole] ?? failedRole;
        const conciseHoldHeadline = `大合并并行修复 (${passedMegaShardsCount}/${megaShardsForAbort.length} 分片 · ${megaBatchCtx!.findingCount} 项) · ${failedRoleLabel}阶段遇阻待审`;
        const holdMsg = `已完成 ${passedMegaShardsCount}/${megaShardsForAbort.length} 个大合并并行修复分片（共 ${megaBatchCtx!.findingCount} 项，${persistedTouched} 文件），但在阶段 ${failedRole} 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：${reason.slice(0, 140)}`;
        const existingGate2 =
          extraGatePatch.gate2Invariants && typeof extraGatePatch.gate2Invariants === 'object'
            ? (extraGatePatch.gate2Invariants as Record<string, unknown>)
            : null;
        const holdGateReport = stripEphemeralGateFields({
          ...prevGateReport,
          ...extraGatePatch,
          failedRole,
          aiSummary: conciseHoldHeadline,
          megaBatchPartialHold: true,
          megaBatchHoldReason: reason.slice(0, 240),
          megaBatchShards: megaShardsForAbort,
          gate2Invariants: existingGate2 ?? {
            passed: false,
            violations: [`大合并阶段 ${failedRole} 遇阻待人工补平：${reason.slice(0, 160)}`],
          },
        });
        const pendingApprovalId = await this.createOptimizationReviewApproval({
          run: { ...run, stagesJson: failedStages },
          candidateTask,
          touchedPaths: heldTouchedPaths,
          totalAdditions: persistedAdditions,
          totalDeletions: persistedDeletions,
          gateReport: holdGateReport,
          aiSummary: conciseHoldHeadline,
          holdReason: holdMsg,
        }).catch(() => null);
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'review_ready',
          summary: holdMsg,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'review_ready',
            pipelineStage: 'settled',
            disposalPolicy: 'review_card',
            stagesJson: sanitizePgValue(failedStages) as OptimizationStageRecord[],
            touchedFilesCount: persistedTouched,
            additions: persistedAdditions,
            deletions: persistedDeletions,
            summary: holdMsg,
            gateReportJson: sanitizePgValue({
              ...holdGateReport,
              ...(pendingApprovalId ? { pendingApprovalId } : {}),
            }) as Record<string, unknown>,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }

      await cleanupDiscard();
      await this.releaseClaimedFindings(run.id, reason).catch(() => {});
      await this.updateFeatureNodeOnOutcome({
        projectId: run.projectId,
        nodeKey: run.featureNodeKey,
        runId: run.id,
        outcome: 'failed',
        summary: reason,
      }).catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          pipelineStage: 'settled',
          stagesJson: sanitizePgValue(failedStages) as OptimizationStageRecord[],
          touchedFilesCount: persistedTouched,
          additions: persistedAdditions,
          deletions: persistedDeletions,
          summary: reason,
          gateReportJson: sanitizePgValue(
            stripEphemeralGateFields({
              ...prevGateReport,
              ...extraGatePatch,
              failedRole,
            }),
          ) as Record<string, unknown>,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    };

    const inspectSessionUpstreamError = async (
      assistantTextHint?: string,
    ): Promise<{ summary: string; harnessWide: boolean } | null> => {
      const fromAssistant = assistantTextHint
        ? detectTerminalUpstreamErrorText(assistantTextHint)
        : null;
      if (fromAssistant) {
        return { summary: fromAssistant.summary, harnessWide: fromAssistant.harnessWide };
      }
      if (!run.sessionId) return null;
      const errRows = await this.db
        .select({
          eventType: hostEvents.eventType,
          payloadJson: hostEvents.payloadJson,
        })
        .from(hostEvents)
        .where(
          and(
            eq(hostEvents.sessionId, run.sessionId),
            inArray(hostEvents.eventType, ['error', 'rate_limit', 'status', 'message']),
          ),
        )
        .orderBy(desc(hostEvents.seq))
        .limit(12);
      for (const row of errRows) {
        const p = (row.payloadJson ?? {}) as Record<string, unknown>;
        if (row.eventType === 'message') {
          if (p.role === 'assistant' && typeof p.text === 'string') {
            const det = detectTerminalUpstreamErrorText(p.text);
            if (det) return { summary: det.summary, harnessWide: det.harnessWide };
          }
          continue;
        }
        const rawMsg =
          typeof p.message === 'string'
            ? p.message
            : typeof p.error === 'string'
              ? p.error
              : '';
        if (!rawMsg.trim()) continue;
        const det = detectTerminalUpstreamErrorText(rawMsg);
        if (det) return { summary: det.summary, harnessWide: det.harnessWide };
        if (row.eventType === 'rate_limit' || row.eventType === 'error' || p.status === 'failed') {
          const compact = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 180);
          return {
            summary: compact,
            harnessWide: /user location is not supported|UNAUTHENTICATED|PERMISSION_DENIED/i.test(compact),
          };
        }
      }
      return null;
    };

    // ==================== Parallel Mega-Batch Stage ③ Worker Settlement ====================
    // Must execute BEFORE single-session failure/text handling so sibling parallel workers
    // inside the same worktree settle independently, dispatch next file-disjoint waves, and
    // transition ONCE to Stage ④ Unified Reviewer only when ALL shards have settled.
    let megaBatchParallelCompleted = false;
    if (
      activeStage === 'implementing' &&
      megaBatchCtx?.enabled &&
      megaBatchShardsState.length > 0 &&
      reworkRound === 0 &&
      megaBatchShardsState.some((s) => s.status === 'running')
    ) {
      const settledIdx = megaBatchShardsState.findIndex(
        (s) => s.status === 'running' && (!info.sessionId || s.sessionId === info.sessionId),
      );
      if (settledIdx >= 0) {
        const settledShard = megaBatchShardsState[settledIdx]!;
        const workerText = await this.extractSessionFullAssistantText(
          candidateTask.id,
          settledShard.sessionId ?? info.sessionId ?? run.sessionId,
        ).catch(() => '');
        const workerExcerpt = this.compactAssistantExcerpt(workerText);
        const inlineUpstream = detectTerminalUpstreamErrorText(workerText);
        const workerFailed = info.status === 'failed' || Boolean(inlineUpstream);
        const planSpecForWave = (prevGateReport.planSpec ?? null) as PlanSpecArtifact | null;

        if (workerFailed && (settledShard.retryCount ?? 0) < 1 && planSpecForWave) {
          const failedSlotKey =
            settledShard.harness && settledShard.model
              ? `${execProject.hostId}::${settledShard.harness.toLowerCase()}::native::${settledShard.model.toLowerCase()}`
              : null;
          megaBatchShardsState[settledIdx] = {
            ...settledShard,
            status: 'pending',
            sessionId: null,
            retryCount: (settledShard.retryCount ?? 0) + 1,
            error: inlineUpstream?.summary || '并行子 Worker 遭遇临时异常，已自动换槽位重试一次',
          };
          const retryWave = await launchMegaBatchWorkerWave({
            shards: megaBatchShardsState,
            planSpec: planSpecForWave,
            stages: currentStages,
            ...(failedSlotKey
              ? { excludedSlotKeysByShard: { [settledShard.shardId]: new Set([failedSlotKey]) } }
              : {}),
          });
          megaBatchShardsState = retryWave.updatedShards;
          if (megaBatchShardsState.some((s) => s.status === 'running')) {
            return true;
          }
        } else if (workerFailed) {
          megaBatchShardsState[settledIdx] = {
            ...settledShard,
            status: 'failed',
            error: inlineUpstream?.summary || workerExcerpt || '并行分片执行异常，未触及问题将安全回退至待修池',
            completedAt: now.toISOString(),
          };
        } else {
          const workerImpl = parseImplementReportFromText(workerText);
          megaBatchShardsState[settledIdx] = {
            ...settledShard,
            status: 'passed',
            touchedFiles:
              workerImpl && workerImpl.touchedFiles.length > 0
                ? workerImpl.touchedFiles
                : settledShard.allowedFiles,
            summary: workerImpl?.summary || workerExcerpt || `分片 ${settledShard.shardId} 已完成修复`,
            error: null,
            completedAt: now.toISOString(),
          };
        }

        // Launch any newly unblocked file-disjoint shards onto freed concurrency slots!
        if (planSpecForWave && megaBatchShardsState.some((s) => s.status === 'pending')) {
          const nextWave = await launchMegaBatchWorkerWave({
            shards: megaBatchShardsState,
            planSpec: planSpecForWave,
            stages: currentStages,
          });
          megaBatchShardsState = nextWave.updatedShards;
          if (megaBatchShardsState.some((s) => s.status === 'running')) {
            return true;
          }
        }

        // If sibling parallel workers are STILL running inside this worktree, persist receipt and wait!
        const stillRunning = megaBatchShardsState.filter((s) => s.status === 'running');
        if (stillRunning.length > 0) {
          const passedCnt = megaBatchShardsState.filter((s) => s.status === 'passed').length;
          const failedCnt = megaBatchShardsState.filter((s) => s.status === 'failed').length;
          const waitSummary = `③ 单 Worktree 并行修复中（合并 ${megaBatchCtx.findingCount} 项 · 已完成 ${passedCnt}/${megaBatchShardsState.length} 分片${failedCnt > 0 ? ` · 失败 ${failedCnt}` : ''} · 仍在跑 ${stillRunning.length} 路）`;
          const stagesWait = updatePipelineStage(currentStages, 'implementer', {
            status: 'running',
            round: reworkRound,
            summary: waitSummary,
          });
          await this.db
            .update(projectOptimizationRuns)
            .set({
              stagesJson: sanitizePgValue(stagesWait) as OptimizationStageRecord[],
              gateReportJson: sanitizePgValue({
                ...prevGateReport,
                megaBatchShards: megaBatchShardsState,
              }) as Record<string, unknown>,
              summary: waitSummary,
            })
            .where(eq(projectOptimizationRuns.id, run.id));
          return true;
        }

        // ALL parallel shards settled! Release any remaining handles and fall through ONCE to Stage ④ Unified Reviewer!
        await this.releaseCandidateSessions(candidateTask, 'mega_batch_impl_done');
        prevGateReport.megaBatchShards = megaBatchShardsState;
        megaBatchParallelCompleted = true;
      }
    }

    // Failed feedback sessions also reach disposal and must preserve the verified edits.
    if (activeStage === 'feedback') {
      const verified = prevGateReport.verifiedDiffMeta as { fileHashes?: unknown } | null;
      const baseline = readDiffBaseline(verified?.fileHashes);
      const probe = await fetchNormalizedDiff();
      if (probe.diffError || !baseline) {
        await holdForDiffInspection(probe.diffError || 'missing_verified_diff');
        return true;
      }
      const changed = changedDiffPaths(baseline, snapshotDiffHashes(probe.diffFiles));
      if (changed.length) {
        await abortPipelineWithStageFailure(
          'evolver',
          'EVOLVER_MUTATED_WORKTREE',
          '反馈阶段修改了已验证文件，已拦截处置并回收沙箱',
          { readOnlyMutation: { role: 'evolver', files: changed.slice(0, 12) } },
        );
        return true;
      }
    }

    // ==================== Handle Role Failure with Multi-Slot Upstream Failover ====================
    if (!megaBatchParallelCompleted && info.status === 'failed') {
      if (activeStage === 'feedback') {
        await finalizeStage6Disposal(
          null,
          '反馈 Agent 会话异常，已由云端确定性完成节点健康度回写与提案收口（已验证改动未丢失）',
        );
        return true;
      }
      const failedRole = roleForStage(activeStage);
      const wasResumedImpl =
        failedRole === 'implementer' && prevGateReport.lastLaunchUsedResume === true;
      const upstreamErr = await inspectSessionUpstreamError().catch(() => null);
      const retryReason = wasResumedImpl
        ? '热恢复会话异常'
        : upstreamErr?.summary
          ? `遭遇上游异常（${upstreamErr.summary.slice(0, 80)}）`
          : '遭遇执行异常';
      if (
        await tryRetryStageOnce(
          failedRole,
          activeStage,
          retryReason,
          wasResumedImpl,
          wasResumedImpl,
          {
            isUpstreamFailure: true,
            markHarnessFailed: Boolean(upstreamErr?.harnessWide),
          },
        )
      ) {
        return true;
      }
      const failReasonText = upstreamErr?.summary
        ? `6 角色流水线在阶段 ${failedRole} 遭遇上游执行异常（${upstreamErr.summary.slice(0, 140)}），备选槽位均不可用，已回收沙箱并释放认领问题`
        : `6 角色流水线在阶段 ${failedRole} 执行失败，已回收沙箱并释放认领问题`;
      await abortPipelineWithStageFailure(
        failedRole,
        upstreamErr ? 'UPSTREAM_EXECUTOR_ERROR' : 'SESSION_FAILED',
        failReasonText,
        {
          sessionFailed: true,
          ...(upstreamErr ? { upstreamErrorSummary: upstreamErr.summary } : {}),
        },
      );
      return true;
    }

    const fullAssistantText = megaBatchParallelCompleted
      ? ''
      : await this.extractSessionFullAssistantText(
          candidateTask.id,
          run.sessionId,
        ).catch(() => '');
    const aiExcerpt = megaBatchParallelCompleted
      ? (() => {
          const passedCnt = megaBatchShardsState.filter((s) => s.status === 'passed').length;
          const failedCnt = megaBatchShardsState.filter((s) => s.status === 'failed').length;
          return `单 Worktree 大问题并行修复收口：通过 ${passedCnt}/${megaBatchShardsState.length} 个分片${failedCnt > 0 ? `（失败 ${failedCnt} 个分片，未触及项将安全退回待修池）` : ''}`;
        })()
      : this.compactAssistantExcerpt(fullAssistantText);

    // Defense-in-depth: if an ACP CLI emitted a standalone upstream error banner (e.g.
    // `⚠ FAILED_PRECONDITION (code 400): User location is not supported...`) without
    // setting `status: failed`, treat it as an upstream executor failure instead of
    // misclassifying it as MALFORMED_TEST_VERDICT / MALFORMED_REVIEW_VERDICT.
    if (!megaBatchParallelCompleted && activeStage !== 'feedback') {
      const inlineUpstream = detectTerminalUpstreamErrorText(fullAssistantText);
      if (inlineUpstream) {
        const failedRole = roleForStage(activeStage);
        if (
          await tryRetryStageOnce(
            failedRole,
            activeStage,
            `遭遇上游异常（${inlineUpstream.summary.slice(0, 80)}）`,
            false,
            false,
            {
              isUpstreamFailure: true,
              markHarnessFailed: inlineUpstream.harnessWide,
            },
          )
        ) {
          return true;
        }
        await abortPipelineWithStageFailure(
          failedRole,
          'UPSTREAM_EXECUTOR_ERROR',
          `6 角色流水线在阶段 ${failedRole} 遭遇上游执行异常（${inlineUpstream.summary.slice(0, 140)}），备选槽位均不可用，已回收沙箱并释放认领问题`,
          {
            sessionFailed: true,
            upstreamErrorSummary: inlineUpstream.summary,
          },
        );
        return true;
      }
    }

    // ==================== Stage 1: ① Scanner ====================
    if (activeStage === 'scanning') {
      let scanReport = parseScanReportFromText(fullAssistantText);
      const probe = await fetchNormalizedDiff();
      if (probe.diffError) {
        await holdForDiffInspection(probe.diffError);
        return true;
      }
      if (probe.touchedPaths.length > 0) {
        // Legacy direct edits without a scan artifact still require the caller's four gates.
        if (!scanReport) return false;
        await abortPipelineWithStageFailure(
          'scanner',
          'SCANNER_MUTATED_WORKTREE',
          `① 扫描 Agent 越权修改了工作区文件（${probe.touchedPaths.slice(0, 4).join(', ')}），已拦截中止并回收沙箱`,
          { readOnlyMutation: { role: 'scanner', files: probe.touchedPaths.slice(0, 12) } },
        );
        return true;
      }
      if (!scanReport) {
        if (fullAssistantText.trim().length === 0) {
          if (
            await tryRetryStageOnce(
              'scanner',
              'scanning',
              '输出为空（疑似工具中止）',
              true,
            )
          ) {
            return true;
          }
          await abortPipelineWithStageFailure(
            'scanner',
            'EMPTY_SCAN_OUTPUT',
            '① 扫描 Agent 未输出有效诊断结果（严禁对空输出误判健康冷却），已安全回收沙箱并释放认领问题',
            { emptyStageOutput: 'scanner' },
          );
          return true;
        }
        if (claimedFindingIds.length > 0) {
          scanReport = {
            verdict: 'NEEDS_OPTIMIZATION',
            healthScore: 70,
            summary: aiExcerpt || '围绕已认领问题池条目进入方案设计与修复',
            findings: [],
          };
        } else {
          if (
            await tryRetryStageOnce(
              'scanner',
              'scanning',
              '未输出可解析的结构化 SCAN_REPORT_JSON',
              true,
            )
          ) {
            return true;
          }
          await abortPipelineWithStageFailure(
            'scanner',
            'INVALID_SCAN_REPORT_FORMAT',
            '① 扫描 Agent 未输出可解析的 <SCAN_REPORT_JSON> 结构化诊断（严禁将未解析输出误判为 24h 健康冷却），已安全回收沙箱',
            { unparseableStageOutput: 'scanner' },
          );
          return true;
        }
      }

      // Stage ① Cross-Slice Split & Zero-Loss Backlog Spill-Over:
      // Partition L2 co-scan findings into target-slice vs cross-slice findings (except when
      // NEEDS_ARCH_CONSOLIDATION explicitly spans the L2 module). Cross-slice findings are
      // immediately persisted onto their owning L3 slices so sibling discoveries never evaporate
      // and never contaminate this slice's disposal track.
      let inSliceFindings: ScanReportFinding[] = scanReport.findings;
      let stage1CrossSliceInserted = 0;
      let stage1CrossSliceTitles: string[] = [];
      const reassociatedClaimedFindings: Array<{
        findingId: string;
        title: string;
        fromFeatureNodeKey: string | null;
        toFeatureNodeKey: string;
        fromFilePaths: string[];
        toFilePaths: string[];
        scanFindingTitle: string;
      }> = [];
      const priorDiscoveredStage1 =
        typeof prevGateReport.discoveredFindingsCount === 'number' &&
        Number.isFinite(prevGateReport.discoveredFindingsCount)
          ? prevGateReport.discoveredFindingsCount
          : 0;

      const isFeedbackRun = prevGateReport.isFeedbackRun === true;
      const storedUserFeedback =
        prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
          ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
          : null;

      if (
        !isFeedbackRun &&
        !megaBatchCtx?.enabled &&
        scanReport.findings.length > 0 &&
        scanReport.verdict !== 'NEEDS_ARCH_CONSOLIDATION' &&
        run.featureNodeKey
      ) {
        const allNodeRows = await this.db
          .select()
          .from(projectFeatureNodes)
          .where(eq(projectFeatureNodes.projectId, run.projectId))
          .catch(() => [] as ProjectFeatureNodeRow[]);
        const allNodeViews = allNodeRows.map((r) => serializeFeatureNodeRow(r));
        const orderedNodeViews =
          allNodeViews.length > 0
            ? [featureNode, ...allNodeViews.filter((n) => n.nodeKey !== featureNode.nodeKey)]
            : [];
        const claimedRowsForLink =
          claimedFindingIds.length > 0
            ? await this.db
                .select()
                .from(projectOptimizationFindings)
                .where(inArray(projectOptimizationFindings.id, claimedFindingIds))
                .catch(() => [] as ProjectOptimizationFindingRow[])
            : [];
        let unlinkedClaimedRows = [...claimedRowsForLink];
        const matchedEntries = scanReport.findings.map((f) => ({
          f,
          matchedKey:
            orderedNodeViews.length > 0
              ? matchPathsToFeatureNodeKey(orderedNodeViews, f.filePaths)
              : null,
        }));
        const crossCandidateCount = matchedEntries.filter(
          (e) => e.matchedKey && e.matchedKey !== featureNode.nodeKey,
        ).length;
        const keptInSlice: ScanReportFinding[] = [];
        const crossSlice: ScanReportFinding[] = [];
        for (const { f, matchedKey } of matchedEntries) {
          let linkedRow: ProjectOptimizationFindingRow | null = null;
          if (matchedKey) {
            const semanticMatch = matchScanFindingToClaimedFeedback(f, unlinkedClaimedRows);
            if (semanticMatch) {
              linkedRow = semanticMatch.row as ProjectOptimizationFindingRow;
            } else if (
              unlinkedClaimedRows.length === 1 &&
              crossCandidateCount === 1 &&
              prevGateReport.explicitFindingRun === true &&
              matchedKey !== featureNode.nodeKey
            ) {
              // Explicit feedback repair run: scanner verified a single cross-slice root cause,
              // so bind it to the claimed feedback record even when wording differs.
              linkedRow = unlinkedClaimedRows[0]!;
            }
          }
          if (linkedRow && matchedKey) {
            const verifiedFiles = Array.from(
              new Set(
                f.filePaths
                  .map((p) => sanitizeRepoRelativePath(p))
                  .filter((p): p is string => Boolean(p)),
              ),
            ).slice(0, 8);
            const targetFiles = verifiedFiles.length > 0 ? verifiedFiles : f.filePaths;
            const previousFiles = Array.isArray(linkedRow.filePathsJson)
              ? (linkedRow.filePathsJson as unknown[]).filter(
                  (p): p is string => typeof p === 'string',
                )
              : [];
            let reassociated = true;
            await this.db
              .update(projectOptimizationFindings)
              .set({
                featureNodeKey: matchedKey,
                filePathsJson: sanitizePgValue(targetFiles) as string[],
                updatedAt: new Date(),
              })
              .where(eq(projectOptimizationFindings.id, linkedRow.id))
              .catch(() => {
                reassociated = false;
              });
            if (reassociated) {
              reassociatedClaimedFindings.push({
                findingId: linkedRow.id,
                title: linkedRow.title,
                fromFeatureNodeKey: linkedRow.featureNodeKey ?? null,
                toFeatureNodeKey: matchedKey,
                fromFilePaths: previousFiles,
                toFilePaths: targetFiles,
                scanFindingTitle: f.title,
              });
              unlinkedClaimedRows = unlinkedClaimedRows.filter((r) => r.id !== linkedRow!.id);
              keptInSlice.push({ ...f, linkedClaimedFindingId: linkedRow.id });
              continue;
            }
          }
          if (matchedKey && matchedKey !== featureNode.nodeKey) {
            crossSlice.push(f);
          } else {
            keptInSlice.push(f);
          }
        }
        inSliceFindings = keptInSlice;
        if (crossSlice.length > 0) {
          stage1CrossSliceTitles = crossSlice
            .map((f) => neutralizeEmbeddedSlashCommands(f.title.trim()).slice(0, 140))
            .filter(Boolean)
            .slice(0, 8);
          const stage1SpillGate = await this.shouldSuppressSpilloverFindings(
            run.projectId,
            repoKey,
            megaBatchCtx,
          );
          const parsedCross = stage1SpillGate.suppress
            ? []
            : crossSlice
                .slice(0, MAX_PER_RUN_SPILLOVER_FINDINGS)
                .map((f) => convertScanFindingToParsedInput(f, run.auditDimension))
                .filter((x): x is ParsedOptimizationFindingInput => Boolean(x));
          if (parsedCross.length > 0) {
            const ing = await this.ingestParsedFindings({
              projectId: run.projectId,
              canonicalRepoKey: repoKey,
              sourceRunId: run.id,
              parsed: parsedCross,
            }).catch(() => ({ insertedCount: 0 }));
            stage1CrossSliceInserted = ing.insertedCount;
          }
        }
      }

      const totalDiscoveredAfterStage1 = priorDiscoveredStage1 + stage1CrossSliceInserted;
      const onlyCrossSliceDiscovered =
        scanReport.verdict !== 'NEEDS_ARCH_CONSOLIDATION' &&
        scanReport.findings.length > 0 &&
        inSliceFindings.length === 0 &&
        claimedFindingIds.length === 0;

      if (
        (scanReport.verdict === 'HEALTHY_NOOP' || onlyCrossSliceDiscovered) &&
        (prevGateReport.explicitFindingRun !== true ||
          (megaBatchCtx?.enabled &&
            Array.isArray(scanReport.alreadyFixedFindingIds) &&
            scanReport.alreadyFixedFindingIds.length > 0 &&
            inSliceFindings.length === 0))
      ) {
        const healthySummary =
          stage1CrossSliceInserted > 0
            ? `${scanReport.summary}（本切片健康，顺带将同模块邻卡 ${stage1CrossSliceInserted} 项问题分流入池）`
            : scanReport.summary;
        let stagesDone = updatePipelineStage(currentStages, 'scanner', {
          status: 'passed',
          round: 0,
          verdict: 'HEALTHY_NOOP',
          summary: healthySummary,
          artifactJson: sanitizePgValue(scanReport) as unknown as Record<string, unknown>,
          completedAt: now.toISOString(),
          durationMs: computeStageDuration('scanner'),
        });
        for (const skipRole of ['architect', 'implementer', 'reviewer', 'tester'] as const) {
          stagesDone = updatePipelineStage(stagesDone, skipRole, {
            status: 'skipped',
            round: 0,
            verdict: 'SKIPPED_HEALTHY',
            summary: '① 扫描判定功能节点健康，免打扰跳过',
          });
        }
        stagesDone = updatePipelineStage(stagesDone, 'evolver', {
          status: 'passed',
          round: 0,
          verdict: 'COOLDOWN_24H',
          summary: `节点已置入 24 小时健康冷却期（健康分 ${scanReport.healthScore}）${stage1CrossSliceInserted > 0 ? ` · 新入池 +${stage1CrossSliceInserted}` : ''}`,
          completedAt: now.toISOString(),
          durationMs: 0,
        });
        await cleanupDiscard();
        let earlyResolvedIds: string[] = [];
        if (megaBatchCtx?.enabled && scanReport.alreadyFixedFindingIds?.length) {
          earlyResolvedIds = await this.resolveClaimedFindings(
            run.id,
            null,
            [],
            scanReport.alreadyFixedFindingIds,
          ).catch(() => []);
        } else {
          await this.releaseClaimedFindings(run.id, '① 扫描判定功能节点健康无需修改').catch(() => {});
        }
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'healthy_noop',
          healthScore: scanReport.healthScore,
          summary: healthySummary,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'clean_noop',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesDone) as OptimizationStageRecord[],
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                scanReport,
                aiSummary: healthySummary,
                ...(earlyResolvedIds.length > 0 ? { resolvedFindingIds: earlyResolvedIds } : {}),
                ...(totalDiscoveredAfterStage1 > 0
                  ? {
                      discoveredFindingsCount: totalDiscoveredAfterStage1,
                      stage1CrossSliceInserted,
                    }
                  : {}),
                gate1Diff: { passed: true, noop: true, healthyEarlyStop: true },
              }),
            ) as Record<string, unknown>,
            summary: `① 扫描判定 [${featureNode.title}] 健康（${scanReport.healthScore}分），已秒停免打扰并置入 24h 冷却期${stage1CrossSliceInserted > 0 ? `（邻卡新入池 +${stage1CrossSliceInserted}）` : ''}：${scanReport.summary.slice(0, 120)}`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      const scopedScanReport: ScanReportArtifact = {
        ...scanReport,
        findings: inSliceFindings,
      };
      const stagesAfterScan = updatePipelineStage(currentStages, 'scanner', {
        status: 'passed',
        round: 0,
        verdict: scanReport.verdict,
        summary:
          stage1CrossSliceInserted > 0
            ? `${scanReport.summary}（本切片 ${inSliceFindings.length} 项进入方案 · 邻卡 ${stage1CrossSliceInserted} 项已自动入池）`
            : scanReport.summary,
        artifactJson: sanitizePgValue(scanReport) as unknown as Record<string, unknown>,
        completedAt: now.toISOString(),
        durationMs: computeStageDuration('scanner'),
      });
      const [claimedLines, foundationBrief] = await Promise.all([
        loadClaimedLines(),
        this.bridge.buildFoundationBriefMarkdown().catch(() => ''),
      ]);
      const archPrompt = buildArchitectRolePrompt({
        projectName: runProject.name,
        featureNode,
        activeMicroSpecCard,
        siblingMicroSpecs,
        scanReport: scopedScanReport,
        claimedLines,
        foundationBrief,
        userFeedback: storedUserFeedback,
        megaBatch: megaBatchCtx,
      });
      await launchNextRole({
        nextRole: 'architect',
        nextStage: 'planning',
        prompt: archPrompt,
        stages: stagesAfterScan,
        gatePatch: {
          scanReport: scopedScanReport,
          ...(scanReport.alreadyFixedFindingIds && scanReport.alreadyFixedFindingIds.length > 0
            ? { megaAlreadyFixedFindingIds: scanReport.alreadyFixedFindingIds }
            : {}),
          ...(reassociatedClaimedFindings.length > 0
            ? { reassociatedClaimedFindings }
            : {}),
          ...(stage1CrossSliceTitles.length > 0
            ? { deferredSameSliceTitles: stage1CrossSliceTitles }
            : {}),
          ...(totalDiscoveredAfterStage1 > 0
            ? {
                discoveredFindingsCount: totalDiscoveredAfterStage1,
                stage1CrossSliceInserted,
              }
            : {}),
        },
        nextReworkRound: 0,
        summary: megaBatchCtx
          ? `② 大问题分片方案设计中（合并 ${megaBatchCtx.findingCount} 项 · 文件互斥切分并行分片）`
          : `② 方案设计中 [${featureNode.title}]（本切片 ${inSliceFindings.length || claimedFindingIds.length} 项待定方案${stage1CrossSliceInserted > 0 ? ` · 邻卡新入池 +${stage1CrossSliceInserted}` : ''}）`,
      });
      return true;
    }

    // ==================== Stage 2: ② Architect ====================
    if (activeStage === 'planning') {
      const archProbe = await fetchNormalizedDiff();
      if (archProbe.diffError) {
        await holdForDiffInspection(archProbe.diffError);
        return true;
      }
      if (archProbe.touchedPaths.length > 0) {
        await abortPipelineWithStageFailure(
          'architect',
          'ARCHITECT_MUTATED_WORKTREE',
          `② 方案 Agent 越权修改了工作区文件（${archProbe.touchedPaths.slice(0, 4).join(', ')}），已拦截中止并回收沙箱`,
          { readOnlyMutation: { role: 'architect', files: archProbe.touchedPaths.slice(0, 12) } },
        );
        return true;
      }
      const scanReport = (prevGateReport.scanReport ?? null) as ScanReportArtifact | null;
      let planSpec = parsePlanSpecFromText(
        fullAssistantText,
        featureNode,
        scanReport?.findings ?? null,
        megaBatchCtx
          ? { isMegaBatch: true, claimedFindingCount: megaBatchCtx.findingCount }
          : null,
      );
      let architectFallbackDegraded = false;
      if (!planSpec) {
        const isEmpty = fullAssistantText.trim().length === 0;
        if (
          await tryRetryStageOnce(
            'architect',
            'planning',
            isEmpty ? '输出为空（疑似工具中止）' : '未输出合法 <PLAN_SPEC_JSON> 方案块',
            true,
          )
        ) {
          return true;
        }
        architectFallbackDegraded = true;
        // Degraded fallback after retry exhaustion: ONLY target top finding (never dump all 6-7 scan files!)
        const primaryFinding = scanReport?.findings[0] ?? null;
        const primaryFiles = primaryFinding
          ? primaryFinding.filePaths.filter(Boolean)
          : (scanReport?.findings ?? []).flatMap((f) => f.filePaths).filter(Boolean);
        const cappedFallbackFiles = capPlanAllowedFiles(
          primaryFiles.length > 0
            ? primaryFiles
            : [...featureNode.webPaths, ...featureNode.cloudPaths, ...featureNode.hostPaths],
          {
            fallbackNode: featureNode,
            scanFindings: scanReport?.findings ?? null,
            selectedFindingIndices: [0],
            maxProdFiles: MAX_PLAN_ALLOWED_PROD_FILES,
          },
        );
        planSpec = {
          changeKind:
            scanReport?.verdict === 'NEEDS_ARCH_CONSOLIDATION' || featureNode.consecPatchCount >= 3
              ? 'arch_consolidation'
              : !nonFrontendSlice && (featureNode.defaultTrack === 'ui_review_card' || isVisibleUiTrack)
                ? 'ui_ux'
                : 'bug_boundary',
          title: primaryFinding?.title || `${featureNode.title} 根因优化`,
          rootCause:
            primaryFinding?.description ||
            aiExcerpt ||
            scanReport?.summary ||
            '修复扫描发现的根因缺陷',
          antiBandAidCheck: '围绕功能节点根因做单一清晰收敛，不叠加微补丁',
          allowedFiles: cappedFallbackFiles,
          nonGoals: ['仅聚焦首条最高优根因缺陷，不改动其他未选中项及无关模块'],
          sevenStateContract: '覆盖正常、空态、错误与边界恢复路径',
          targetedTests: featureNode.testSuites.slice(0, 3),
          ...(primaryFinding ? { selectedFindingIndices: [0] } : {}),
        };
      }
      if (planSpec.allowedFiles.length === 0) {
        const primaryFallback =
          scanReport?.findings[0]?.filePaths.filter(Boolean) ??
          (scanReport?.findings ?? []).flatMap((f) => f.filePaths).filter(Boolean);
        planSpec.allowedFiles = capPlanAllowedFiles(
          primaryFallback.length > 0
            ? primaryFallback
            : [...featureNode.webPaths, ...featureNode.cloudPaths, ...featureNode.hostPaths],
          {
            fallbackNode: featureNode,
            scanFindings: scanReport?.findings ?? null,
            selectedFindingIndices: planSpec.selectedFindingIndices ?? [0],
            maxProdFiles: MAX_PLAN_ALLOWED_PROD_FILES,
          },
        );
      }
      if (
        (scanReport?.verdict === 'NEEDS_ARCH_CONSOLIDATION' || featureNode.consecPatchCount >= 3) &&
        planSpec.changeKind !== 'ui_ux'
      ) {
        planSpec.changeKind = 'arch_consolidation';
      }
      if (
        nonFrontendSlice &&
        planSpec.changeKind === 'ui_ux' &&
        !planSpec.allowedFiles.some(isProductionFrontendUiPath)
      ) {
        planSpec.changeKind = 'bug_boundary';
      }

      // Persist any AI-refined `<MICRO_SPEC_BATCH_JSON>` cards back onto `project_feature_nodes`
      // so sibling slices and subsequent runs reuse concrete FD thresholds & Tier-1 tests.
      const batchParentKey = featureNode.parentNodeKey || featureNode.nodeKey;
      const refinedBatchCards = parseMicroSpecBatchFromText(
        fullAssistantText,
        batchParentKey,
        activeMicroSpecCard?.surfaceKind ??
          (featureNode.defaultTrack === 'ui_review_card'
            ? 'fullstack_ui'
            : featureNode.hostPaths.length > 0
              ? 'host_runtime'
              : 'backend_state'),
      );
      if (refinedBatchCards.length > 0) {
        for (const card of refinedBatchCards) {
          const targetKey = card.sliceNodeKey || featureNode.nodeKey;
          await this.db
            .update(projectFeatureNodes)
            .set({
              microSpecJson: sanitizePgValue(card) as unknown as Record<string, unknown>,
              updatedAt: now,
            })
            .where(
              and(
                eq(projectFeatureNodes.projectId, run.projectId),
                eq(projectFeatureNodes.nodeKey, targetKey),
              ),
            )
            .catch(() => {});
          if (targetKey === featureNode.nodeKey) {
            activeMicroSpecCard = card;
          }
        }
      }

      // Stage ② Same-Slice Spill-Over: deterministically bank unselected in-slice findings
      // into `project_optimization_findings` BEFORE Stage ③ runs so nothing is lost even if
      // Stage ③/④/⑤ hits rework cap or failure.
      let stage2SpilloverInserted = 0;
      const priorDeferredTitlesStage2 = Array.isArray(prevGateReport.deferredSameSliceTitles)
        ? (prevGateReport.deferredSameSliceTitles as unknown[])
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 8)
        : [];
      let deferredSameSliceTitles: string[] = [...priorDeferredTitlesStage2];
      const priorDiscoveredStage2 =
        typeof prevGateReport.discoveredFindingsCount === 'number' &&
        Number.isFinite(prevGateReport.discoveredFindingsCount)
          ? prevGateReport.discoveredFindingsCount
          : 0;
      const inSliceCandidates = scanReport?.findings ?? [];
      const allPlannedAllowedFiles =
        planSpec.epicSlices && planSpec.epicSlices.length >= 2
          ? Array.from(new Set(planSpec.epicSlices.flatMap((s) => s.allowedFiles)))
          : planSpec.allowedFiles;
      if (!megaBatchCtx?.enabled && inSliceCandidates.length > 1) {
        const normAllowed = allPlannedAllowedFiles
          .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
          .filter(Boolean);
        const overlapsAllowed = (f: ScanReportFinding): boolean => {
          if (normAllowed.length === 0 || f.filePaths.length === 0) return false;
          return f.filePaths.some((fp) => {
            const normFp = fp.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
            return normAllowed.some((ap) =>
              ap.endsWith('/')
                ? normFp.startsWith(ap)
                : normFp === ap || normFp.startsWith(`${ap}/`),
            );
          });
        };

        const coveredIndices = new Set<number>();
        const explicitSel = planSpec.selectedFindingIndices ?? [];
        if (explicitSel.length > 0) {
          for (const idx of explicitSel) {
            if (idx < 0 || idx >= inSliceCandidates.length) continue;
            if (
              explicitSel.length === 1 ||
              normAllowed.length === 0 ||
              overlapsAllowed(inSliceCandidates[idx]!)
            ) {
              coveredIndices.add(idx);
            }
          }
        }
        if (coveredIndices.size === 0) {
          const planTokens = extractSemanticTokens(`${planSpec.title} ${planSpec.rootCause}`);
          let bestIdx = 0;
          let bestScore = -1;
          const scored = inSliceCandidates.map((f, idx) => {
            const ov = overlapsAllowed(f);
            const jac = computeJaccardSimilarity(
              extractSemanticTokens(`${f.title} ${f.description}`),
              planTokens,
            );
            const score = (ov ? 2 : 0) + jac;
            if (score > bestScore) {
              bestScore = score;
              bestIdx = idx;
            }
            return { idx, ov, jac };
          });
          coveredIndices.add(bestIdx);
          for (const s of scored) {
            if (s.ov && s.jac >= 0.45) {
              coveredIndices.add(s.idx);
            }
          }
        }

        const unselectedCandidates = inSliceCandidates.filter(
          (f, idx) => !coveredIndices.has(idx) && !f.linkedClaimedFindingId,
        );
        const stage2UnselectedTitles = unselectedCandidates
          .map((f) => neutralizeEmbeddedSlashCommands(f.title.trim()).slice(0, 140))
          .filter(Boolean);
        deferredSameSliceTitles = Array.from(
          new Set([...stage2UnselectedTitles, ...priorDeferredTitlesStage2]),
        ).slice(0, 8);

        const stage2SpillGate = await this.shouldSuppressSpilloverFindings(
          run.projectId,
          repoKey,
          megaBatchCtx,
        );
        const remainingSpillBudget = stage2SpillGate.suppress
          ? 0
          : Math.max(0, MAX_PER_RUN_SPILLOVER_FINDINGS - priorDiscoveredStage2);
        const unselectedInSlice = unselectedCandidates
          .slice(0, remainingSpillBudget)
          .map((f) => convertScanFindingToParsedInput(f, run.auditDimension))
          .filter((x): x is ParsedOptimizationFindingInput => Boolean(x));

        if (unselectedInSlice.length > 0) {
          const ing = await this.ingestParsedFindings({
            projectId: run.projectId,
            canonicalRepoKey: repoKey,
            sourceRunId: run.id,
            parsed: unselectedInSlice,
          }).catch(() => ({ insertedCount: 0 }));
          stage2SpilloverInserted = ing.insertedCount;
        }
      }
      const totalDiscoveredAfterStage2 = priorDiscoveredStage2 + stage2SpilloverInserted;

      const epicSliceReceiptsInit = createInitialEpicSliceReceipts(planSpec);
      const isEpicMultiSlicePlan = !megaBatchCtx && epicSliceReceiptsInit.length >= 2;
      const epicContextInit = isEpicMultiSlicePlan
        ? buildEpicPipelineContext(planSpec, 0, epicSliceReceiptsInit)
        : null;

      // Single-Worktree Mega-Batch Parallel Fan-Out: partition claimed findings into guaranteed
      // file-disjoint shards and launch 1..inWorktreeConcurrency parallel Implementer workers
      // inside the SAME physical git worktree!
      if (megaBatchCtx?.enabled) {
        const detailedClaimed = await loadClaimedFindingsDetailed();
        const alreadyFixedSet = new Set<string>(
          Array.isArray(prevGateReport.megaAlreadyFixedFindingIds)
            ? (prevGateReport.megaAlreadyFixedFindingIds as unknown[]).filter(
                (x): x is string => typeof x === 'string',
              )
            : [],
        );
        const actionableClaimed = detailedClaimed.filter((f) => !alreadyFixedSet.has(f.id));
        const effectiveClaimedForShards =
          actionableClaimed.length > 0 ? actionableClaimed : detailedClaimed;
        let finalMegaShards: MegaBatchShardSpec[] = [];
        if (planSpec.megaShards && planSpec.megaShards.length > 0) {
          finalMegaShards = planSpec.megaShards.map((s) => ({
            ...s,
            findingIds: s.findingIds.filter((id) => !alreadyFixedSet.has(id)),
          }));
          const coveredIds = new Set(finalMegaShards.flatMap((s) => s.findingIds));
          const uncovered = effectiveClaimedForShards.filter((f) => !coveredIds.has(f.id));
          if (uncovered.length > 0) {
            const extraShards = synthesizeDeterministicMegaShardsFromFindings(
              uncovered,
              Math.max(1, MAX_MEGA_BATCH_SHARDS - finalMegaShards.length),
            );
            for (const ex of extraShards) {
              if (finalMegaShards.length < MAX_MEGA_BATCH_SHARDS) {
                finalMegaShards.push({
                  ...ex,
                  shardId: `W${finalMegaShards.length + 1}`,
                });
              } else if (finalMegaShards.length > 0) {
                const last = finalMegaShards[finalMegaShards.length - 1]!;
                last.findingIds = Array.from(new Set([...last.findingIds, ...ex.findingIds]));
                last.allowedFiles = Array.from(new Set([...last.allowedFiles, ...ex.allowedFiles]));
              }
            }
          }
        } else {
          finalMegaShards = synthesizeDeterministicMegaShardsFromFindings(
            effectiveClaimedForShards,
            MAX_MEGA_BATCH_SHARDS,
          );
        }
        if (finalMegaShards.length === 0) {
          finalMegaShards = [
            {
              shardId: 'W1',
              title: planSpec.title,
              goal: planSpec.rootCause,
              findingIds: effectiveClaimedForShards.map((f) => f.id),
              allowedFiles: planSpec.allowedFiles,
              targetedTests: planSpec.targetedTests,
            },
          ];
        }
        planSpec = {
          ...planSpec,
          megaShards: finalMegaShards,
          megaBatchFindingCount: megaBatchCtx.findingCount,
          allowedFiles: Array.from(
            new Set([...planSpec.allowedFiles, ...finalMegaShards.flatMap((s) => s.allowedFiles)]),
          ).slice(0, MAX_MEGA_BATCH_PROD_FILES + 20),
        };
        const initialMegaShardReceipts = createInitialMegaBatchShardReceipts(finalMegaShards);
        const stagesAfterMegaArch = updatePipelineStage(currentStages, 'architect', {
          status: 'passed',
          round: 0,
          verdict: `${planSpec.changeKind}:MEGA_${finalMegaShards.length}`,
          summary: `${planSpec.title}（单 Worktree 合并 ${megaBatchCtx.findingCount} 项 → 切分为 ${finalMegaShards.length} 个文件互斥分片 · 并行 ${megaBatchCtx.inWorktreeConcurrency} 路）`,
          artifactJson: sanitizePgValue(planSpec) as unknown as Record<string, unknown>,
          completedAt: now.toISOString(),
          durationMs: computeStageDuration('architect'),
        });
        await launchMegaBatchWorkerWave({
          shards: initialMegaShardReceipts,
          planSpec,
          stages: stagesAfterMegaArch,
          gatePatch: {
            planSpec,
            ...(architectFallbackDegraded ? { architectFallbackDegraded: true } : {}),
            ...(activeMicroSpecCard ? { activeMicroSpecCard } : {}),
            ...(refinedBatchCards.length > 0 ? { refinedMicroSpecCount: refinedBatchCards.length } : {}),
          },
        });
        return true;
      }
      const stagesAfterArch = updatePipelineStage(currentStages, 'architect', {
        status: 'passed',
        round: 0,
        verdict: isEpicMultiSlicePlan ? `${planSpec.changeKind}:EPIC_${epicSliceReceiptsInit.length}` : planSpec.changeKind,
        summary: `${planSpec.title}（${isEpicMultiSlicePlan ? `纵深拆分为 ${epicSliceReceiptsInit.length} 个子功能切片 · 首片白名单 ${planSpec.allowedFiles.length} 个路径` : `白名单 ${planSpec.allowedFiles.length} 个路径`}${activeMicroSpecCard ? ` · 规格卡 ${activeMicroSpecCard.cardId}` : ''}${stage2SpilloverInserted > 0 ? ` · 其余 ${stage2SpilloverInserted} 项已转入待修池` : ''}）`,
        artifactJson: sanitizePgValue(planSpec) as unknown as Record<string, unknown>,
        completedAt: now.toISOString(),
        durationMs: computeStageDuration('architect'),
      });
      const storedUserFeedbackArch =
        prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
          ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
          : null;
      const implPrompt = buildImplementerRolePrompt({
        projectName: runProject.name,
        branchName: run.branchName ?? null,
        featureNode,
        activeMicroSpecCard,
        siblingMicroSpecs,
        planSpec,
        reworkRound: 0,
        deferredSameSliceTitles,
        userFeedback: storedUserFeedbackArch,
        epicContext: epicContextInit,
      });
      await launchNextRole({
        nextRole: 'implementer',
        nextStage: 'implementing',
        prompt: implPrompt,
        stages: stagesAfterArch,
        gatePatch: {
          planSpec,
          ...(isEpicMultiSlicePlan
            ? {
                activeEpicSliceIndex: 0,
                epicSliceReceipts: epicSliceReceiptsInit,
                epicSliceBaseHashes: {},
                epicSliceBaseLineCounts: {},
              }
            : {}),
          ...(architectFallbackDegraded ? { architectFallbackDegraded: true } : {}),
          ...(deferredSameSliceTitles.length > 0 ? { deferredSameSliceTitles } : {}),
          ...(activeMicroSpecCard ? { activeMicroSpecCard } : {}),
          ...(refinedBatchCards.length > 0 ? { refinedMicroSpecCount: refinedBatchCards.length } : {}),
          ...(totalDiscoveredAfterStage2 > 0
            ? {
                discoveredFindingsCount: totalDiscoveredAfterStage2,
                stage2SpilloverInserted,
              }
            : {}),
        },
        nextReworkRound: 0,
        summary: isEpicMultiSlicePlan
          ? `③ 子功能切片 [S1/${epicSliceReceiptsInit.length}] 实施中 [${featureNode.title}]（${epicSliceReceiptsInit[0]!.title.slice(0, 52)}${stage2SpilloverInserted > 0 ? ` · 其余 ${stage2SpilloverInserted} 项入池` : ''}）`
          : `③ 代码修复实施中 [${featureNode.title}]（${planSpec.changeKind} · ${planSpec.title.slice(0, 60)}${stage2SpilloverInserted > 0 ? ` · 其余 ${stage2SpilloverInserted} 项入池` : ''}）`,
      });
      return true;
    }

    // ==================== Stage 3: ③ Implementer ====================
    if (activeStage === 'implementing') {
      const planSpec = (prevGateReport.planSpec ?? null) as PlanSpecArtifact | null;
      const epicSliceReceiptsStage3 = Array.isArray(prevGateReport.epicSliceReceipts)
        ? (prevGateReport.epicSliceReceipts as EpicSliceExecutionReceipt[])
        : [];
      const isEpicStage3 =
        Boolean(planSpec?.epicSlices && planSpec.epicSlices.length >= 2) &&
        epicSliceReceiptsStage3.length >= 2;
      const activeEpicSliceIndex = isEpicStage3
        ? Math.max(
            0,
            Math.min(
              planSpec!.epicSlices!.length - 1,
              Number(prevGateReport.activeEpicSliceIndex ?? 0),
            ),
          )
        : 0;
      const totalEpicSlicesStage3 = isEpicStage3 ? planSpec!.epicSlices!.length : 1;
      const activeSlicePlanStage3 = planSpec
        ? resolveActiveSlicePlanSpec(planSpec, activeEpicSliceIndex)
        : null;
      const epicContextStage3 = isEpicStage3
        ? buildEpicPipelineContext(planSpec, activeEpicSliceIndex, epicSliceReceiptsStage3)
        : null;
      const epicBaseHashesStage3 =
        isEpicStage3 &&
        prevGateReport.epicSliceBaseHashes &&
        typeof prevGateReport.epicSliceBaseHashes === 'object'
          ? (prevGateReport.epicSliceBaseHashes as Record<string, string>)
          : {};
      const epicBaseLineCountsStage3 =
        isEpicStage3 &&
        prevGateReport.epicSliceBaseLineCounts &&
        typeof prevGateReport.epicSliceBaseLineCounts === 'object'
          ? (prevGateReport.epicSliceBaseLineCounts as Record<
              string,
              { additions: number; deletions: number }
            >)
          : {};
      const implReport = megaBatchParallelCompleted
        ? {
            summary: aiExcerpt,
            touchedFiles: Array.from(
              new Set(megaBatchShardsState.flatMap((s) => s.touchedFiles)),
            ),
            selfTestNotes: megaBatchShardsState
              .map((s) => `${s.shardId}[${s.status}]: ${s.summary || s.error || ''}`)
              .join(' | ')
              .slice(0, 600),
          }
        : parseImplementReportFromText(fullAssistantText);
      const { diffFiles, touchedPaths, totalAdditions, totalDeletions, diffError } =
        await fetchNormalizedDiff();

      if (diffError) {
        const missingWorktree =
          /no such file|does not exist|not a git repository|enoent|removed/i.test(diffError);
        const shouldMegaHoldStage3Diff =
          !missingWorktree &&
          ((isEpicStage3 && activeEpicSliceIndex > 0) ||
            (Boolean(megaBatchCtx?.enabled) &&
              megaBatchShardsState.some((s) => s.status === 'passed')));
        if (shouldMegaHoldStage3Diff) {
          await abortPipelineWithStageFailure(
            'implementer',
            'INFRA_ERROR',
            `阶段 ③ 获取沙箱 Diff 基础设施异常（${diffError.slice(0, 120)}），已零丢弃保留沙箱待人工检视`,
            {
              megaBatchShards: megaBatchShardsState,
              gate1Diff: {
                passed: false,
                infraError: true,
                error: diffError,
                stage: activeStage,
              },
            },
          );
          return true;
        }
        const errSummary = missingWorktree
          ? `隔离沙箱目录不可用（${diffError.slice(0, 120)}）`
          : `阶段 ③ 获取沙箱 Diff 基础设施异常（${diffError.slice(0, 120)}），已安全回收沙箱并释放问题（不计入失败次数）`;
        await cleanupDiscard();
        await this.releaseClaimedFindings(run.id, errSummary, {
          decrementAttemptCount: true,
        }).catch(() => {});
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'failed',
          summary: diffError,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                gate1Diff: {
                  passed: false,
                  infraError: true,
                  ...(missingWorktree ? { missingWorktree: true } : {}),
                  error: diffError,
                  stage: activeStage,
                },
              }),
            ) as Record<string, unknown>,
            summary: errSummary,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      if (touchedPaths.length === 0 && reworkRound === 0) {
        const stagesNoop = updatePipelineStage(currentStages, 'implementer', {
          status: 'passed',
          round: 0,
          verdict: 'NO_CHANGES',
          summary: implReport?.summary || aiExcerpt || '实施阶段确认无需修改代码',
          completedAt: now.toISOString(),
          durationMs: computeStageDuration('implementer'),
        });
        await cleanupDiscard();
        await this.releaseClaimedFindings(run.id, '③ 修复阶段未产生代码变更').catch(() => {});
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'healthy_noop',
          healthScore: 92,
          summary: implReport?.summary || '实施阶段复核确认无需代码修改',
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'clean_noop',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesNoop) as OptimizationStageRecord[],
            gateReportJson: sanitizePgValue(stripEphemeralGateFields(prevGateReport)) as Record<
              string,
              unknown
            >,
            summary: `③ 修复阶段复核确认 [${featureNode.title}] 无需代码修改，已清理沙箱`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      // Capture Implementer thread anchor for O-5 hot-context rework resume
      let capturedImplementerAnchor: { externalThreadId: string; slotKey: string } | null =
        prevGateReport.lastImplementerAnchor &&
        typeof prevGateReport.lastImplementerAnchor === 'object'
          ? (prevGateReport.lastImplementerAnchor as {
              externalThreadId: string;
              slotKey: string;
            })
          : null;
      if (run.sessionId) {
        const [implSes] = await this.db
          .select({
            hostId: sessions.hostId,
            harness: sessions.harness,
            channelId: sessions.channelId,
            model: sessions.model,
            externalThreadId: sessions.externalThreadId,
          })
          .from(sessions)
          .where(eq(sessions.id, run.sessionId))
          .limit(1);
        if (implSes?.externalThreadId?.trim() && implSes.harness && implSes.model) {
          capturedImplementerAnchor = {
            externalThreadId: implSes.externalThreadId.trim(),
            slotKey: `${implSes.hostId}::${implSes.harness.toLowerCase()}::${implSes.channelId || 'native'}::${implSes.model.toLowerCase()}`,
          };
        }
      }

      const lastObservedDiffCounts = {
        touchedFilesCount: touchedPaths.length,
        additions: totalAdditions,
        deletions: totalDeletions,
      };

      // Pre-Review Gate 1 (O-6): immediately abort on sensitive file edits without burning Reviewer/Tester tokens
      const preSensitiveTouched = touchedPaths.filter(isSensitiveFilePath);
      if (preSensitiveTouched.length > 0) {
        const sensMsg = `③ 修复阶段触及敏感文件（${preSensitiveTouched.join(', ')}），Gate 1 已前置拦截中止并回收沙箱`;
        await appendBlacklist(touchedPaths, sensMsg);
        await abortPipelineWithStageFailure(
          'implementer',
          'SENSITIVE_FILE_BLOCKED',
          sensMsg,
          {
            gate1Diff: {
              passed: false,
              touchedFiles: touchedPaths.slice(0, 20),
              sensitiveTouched: preSensitiveTouched,
            },
            lastObservedDiffCounts,
          },
          lastObservedDiffCounts,
        );
        return true;
      }

      const preReviewerFileHashes = snapshotDiffHashes(diffFiles);
      const sliceDeltaDiffFilesStage3 =
        isEpicStage3 && activeEpicSliceIndex > 0
          ? diffFiles.filter(
              (df) => Boolean(df.path) && epicBaseHashesStage3[df.path] !== preReviewerFileHashes[df.path],
            )
          : diffFiles;
      const sliceDeltaTouchedPathsStage3 = sliceDeltaDiffFilesStage3
        .map((df) => df.path)
        .filter(Boolean);

      if (isEpicStage3 && sliceDeltaTouchedPathsStage3.length === 0 && reworkRound === 0) {
        if (activeEpicSliceIndex + 1 < totalEpicSlicesStage3 && planSpec) {
          const nextIdx = activeEpicSliceIndex + 1;
          const nextReceipts = epicSliceReceiptsStage3.map((r, idx) =>
            idx === activeEpicSliceIndex
              ? {
                  ...r,
                  status: 'passed' as const,
                  implementSummary: implReport?.summary || '前序实现已满足本子切片，无需增量改动',
                  completedAt: now.toISOString(),
                }
              : idx === nextIdx
                ? { ...r, status: 'running' as const }
                : r,
          );
          const nextEpicCtx = buildEpicPipelineContext(planSpec, nextIdx, nextReceipts);
          const storedFbNext =
            prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
              ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
              : null;
          const nextImplPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: 0,
            deferredSameSliceTitles: Array.isArray(prevGateReport.deferredSameSliceTitles)
              ? (prevGateReport.deferredSameSliceTitles as string[])
              : [],
            userFeedback: storedFbNext,
            epicContext: nextEpicCtx,
          });
          await launchNextRole({
            nextRole: 'implementer',
            nextStage: 'implementing',
            prompt: nextImplPrompt,
            stages: currentStages,
            gatePatch: {
              activeEpicSliceIndex: nextIdx,
              epicSliceReceipts: nextReceipts,
              lastImplementerAnchor: null,
            },
            nextReworkRound: 0,
            summary: `③ 子功能切片 [S${nextIdx + 1}/${totalEpicSlicesStage3}] 实施中 [${featureNode.title}]（${nextReceipts[nextIdx]!.title.slice(0, 52)}）`,
          });
          return true;
        }
      }

      const coChangeCompanions = cfg.invariants.coChangePairs.flatMap((p) => p.requiredAny);
      const outOfScopeFiles = activeSlicePlanStage3
        ? findOutOfScopeTouchedFiles(
            sliceDeltaTouchedPathsStage3,
            activeSlicePlanStage3.allowedFiles,
            isTestFilePath,
            ['CLAUDE.md', 'GEMINI.md', ...coChangeCompanions],
          )
        : [];

      const deferredSameSliceTitles = Array.isArray(prevGateReport.deferredSameSliceTitles)
        ? (prevGateReport.deferredSameSliceTitles as unknown[])
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 8)
        : [];
      const prodDiffFilesForBudget = sliceDeltaDiffFilesStage3.filter(
        (f) => Boolean(f.path) && !isTestFilePath(f.path),
      );
      const prodAddsForBudget = prodDiffFilesForBudget.reduce(
        (acc, f) => acc + Math.max(0, f.additions - (epicBaseLineCountsStage3[f.path]?.additions ?? 0)),
        0,
      );
      const prodDelsForBudget = prodDiffFilesForBudget.reduce(
        (acc, f) => acc + Math.max(0, f.deletions - (epicBaseLineCountsStage3[f.path]?.deletions ?? 0)),
        0,
      );
      const currentDiffBudget = {
        prodNetAdditions: Math.max(0, prodAddsForBudget - prodDelsForBudget),
        maxNetAdditions: cfg.invariants.budget.maxNetAdditions,
        totalAdditions,
        totalDeletions,
      };

      // Pre-Review Gate 3 (O-6): catch bloated production diffs BEFORE wasting ④ Reviewer & ⑤ Tester!
      const reviewerReworkRound = Number(prevGateReport.reviewerReworkRound ?? reworkRound);
      const scaledStage3Budget = computeMegaBatchDiffBudget(cfg.invariants.budget, megaBatchCtx);
      const maxProdFilesBudget = scaledStage3Budget.maxTouchedFiles;
      const maxProdNetBudget = scaledStage3Budget.maxNetAdditions;
      currentDiffBudget.maxNetAdditions = maxProdNetBudget;
      const preGate3Exceeded =
        prodDiffFilesForBudget.length > maxProdFilesBudget ||
        currentDiffBudget.prodNetAdditions > maxProdNetBudget;
      const preGate3HardExceeded =
        currentDiffBudget.prodNetAdditions > Math.round(maxProdNetBudget * 1.5) ||
        prodDiffFilesForBudget.length > maxProdFilesBudget + 4;
      if (preGate3Exceeded && planSpec) {
        const budgetIssue = `Gate 3 预算前置拦截：当前生产代码净增 +${currentDiffBudget.prodNetAdditions} 行（${prodDiffFilesForBudget.length} 文件）超出单轮预算上限 ${maxProdNetBudget} 行（${maxProdFilesBudget} 文件）。请在不删减核心根因修复与单测的前提下精简冗余实现或拆分非必要逻辑，将生产净增收敛至 <= ${maxProdNetBudget} 行。`;
        if (reviewerReworkRound < MAX_PIPELINE_REWORK_ROUNDS) {
          const nextRound = reworkRound + 1;
          const nextRevRound = reviewerReworkRound + 1;
          const stagesPreBudgetBounce = updatePipelineStage(currentStages, 'implementer', {
            status: 'rework',
            round: reworkRound,
            verdict: 'PRE_GATE3_BUDGET_EXCEEDED',
            summary: budgetIssue,
            completedAt: now.toISOString(),
            durationMs: computeStageDuration('implementer'),
          });
          const storedFbStage3 =
            prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
              ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
              : null;
          const coldSlimPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource: 'gate',
            reworkIssues: [budgetIssue],
            deferredSameSliceTitles,
            currentDiffBudget,
            isResumedThread: false,
            userFeedback: storedFbStage3,
            epicContext: epicContextStage3,
          });
          const resumedSlimPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource: 'gate',
            reworkIssues: [budgetIssue],
            deferredSameSliceTitles,
            currentDiffBudget,
            isResumedThread: true,
            userFeedback: storedFbStage3,
            epicContext: epicContextStage3,
          });
          await launchNextRole({
            nextRole: 'implementer',
            nextStage: 'implementing',
            prompt: coldSlimPrompt,
            resumedPrompt: resumedSlimPrompt,
            resumeAnchor: capturedImplementerAnchor,
            stages: stagesPreBudgetBounce,
            gatePatch: {
              lastImplementerAnchor: capturedImplementerAnchor,
              lastObservedDiffCounts,
              lastReworkSource: 'gate',
              lastReworkIssues: [budgetIssue],
              reviewerReworkRound: nextRevRound,
              preReviewBudgetBounced: true,
            },
            nextReworkRound: nextRound,
            summary: `③ Gate 3 预算前置打回精简（生产净增 +${currentDiffBudget.prodNetAdditions}/${maxProdNetBudget} · 第 ${nextRevRound}/${MAX_PIPELINE_REWORK_ROUNDS} 轮）`,
          });
          return true;
        }
        if (preGate3HardExceeded) {
          const hardFailMsg = `③ 生产代码净增严重超标（+${currentDiffBudget.prodNetAdditions} 行 > 1.5×上限 ${Math.round(maxProdNetBudget * 1.5)} 行）且已达返工上限，Gate 3 已前置拦截并回收沙箱（避免空耗审核与测试）`;
          await appendBlacklist(touchedPaths, hardFailMsg);
          await abortPipelineWithStageFailure(
            'implementer',
            'GATE3_BUDGET_EXCEEDED',
            hardFailMsg,
            {
              gate3Budget: {
                passed: false,
                touchedFilesCount: touchedPaths.length,
                prodTouchedFilesCount: prodDiffFilesForBudget.length,
                maxTouchedFiles: maxProdFilesBudget,
                additions: totalAdditions,
                deletions: totalDeletions,
                netAdditions: Math.max(0, totalAdditions - totalDeletions),
                prodNetAdditions: currentDiffBudget.prodNetAdditions,
                maxNetAdditions: maxProdNetBudget,
              },
              lastObservedDiffCounts,
            },
            lastObservedDiffCounts,
          );
          return true;
        }
      }

      const prevApprovedHashes =
        prevGateReport.lastApprovedFileHashes &&
        typeof prevGateReport.lastApprovedFileHashes === 'object'
          ? (prevGateReport.lastApprovedFileHashes as Record<string, string>)
          : null;
      const prevReviewedHashes =
        prevGateReport.lastReviewedFileHashes &&
        typeof prevGateReport.lastReviewedFileHashes === 'object'
          ? (prevGateReport.lastReviewedFileHashes as Record<string, string>)
          : null;
      const prevReworkSource = prevGateReport.lastReworkSource;
      const computeDeltaFiles = (baselineHashes: Record<string, string>) =>
        changedDiffPaths(baselineHashes, preReviewerFileHashes);
      const prevReworkIssuesList = Array.isArray(prevGateReport.lastReworkIssues)
        ? (prevGateReport.lastReworkIssues as unknown[])
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 6)
        : [];

      let priorApprovalContext:
        | {
            approvedRound: number;
            reworkSource: 'tester' | 'gate';
            reworkIssues: string[];
            deltaChangedFiles: string[];
          }
        | null = null;
      let priorReviewerReworkContext:
        | {
            previousRound: number;
            reworkIssues: string[];
            deltaChangedFiles: string[];
          }
        | null = null;
      if (
        reworkRound > 0 &&
        prevApprovedHashes &&
        (prevReworkSource === 'tester' || prevReworkSource === 'gate')
      ) {
        priorApprovalContext = {
          approvedRound: Number(prevGateReport.lastApprovedReviewRound ?? 0),
          reworkSource: prevReworkSource,
          reworkIssues: prevReworkIssuesList,
          deltaChangedFiles: computeDeltaFiles(prevApprovedHashes),
        };
      } else if (reworkRound > 0 && prevReworkSource === 'reviewer') {
        priorReviewerReworkContext = {
          previousRound: Number(
            prevGateReport.lastReviewedRound ?? Math.max(0, reworkRound - 1),
          ),
          reworkIssues: prevReworkIssuesList,
          deltaChangedFiles: prevReviewedHashes ? computeDeltaFiles(prevReviewedHashes) : [],
        };
      }

      const deltaSet = new Set(
        priorApprovalContext?.deltaChangedFiles ??
          priorReviewerReworkContext?.deltaChangedFiles ??
          [],
      );
      const isIncrementalTrim = Boolean(priorApprovalContext && deltaSet.size > 0);
      const hasReviewerDeltaOrdering = Boolean(priorReviewerReworkContext && deltaSet.size > 0);
      const baseScopedDiffFiles =
        isEpicStage3 && activeEpicSliceIndex > 0 ? sliceDeltaDiffFilesStage3 : diffFiles;
      const orderedDiffFiles =
        isIncrementalTrim || hasReviewerDeltaOrdering
          ? [
              ...baseScopedDiffFiles.filter((df) => deltaSet.has(df.path)),
              ...baseScopedDiffFiles.filter((df) => !deltaSet.has(df.path)),
            ]
          : baseScopedDiffFiles;
      const diffStatLines = orderedDiffFiles.map((f) => {
        if (isIncrementalTrim) {
          return deltaSet.has(f.path)
            ? `\`${f.path}\` (+${f.additions}/-${f.deletions}) [本轮返工增量变更]`
            : `\`${f.path}\` (+${f.additions}/-${f.deletions}) [未变更·已于第 ${priorApprovalContext!.approvedRound} 轮通过]`;
        }
        if (hasReviewerDeltaOrdering) {
          return deltaSet.has(f.path)
            ? `\`${f.path}\` (+${f.additions}/-${f.deletions}) [本轮返工增量变更]`
            : `\`${f.path}\` (+${f.additions}/-${f.deletions}) [本轮未再改动]`;
        }
        return `\`${f.path}\` (+${f.additions}/-${f.deletions})`;
      });
      const filesForDiffExcerpt = isIncrementalTrim
        ? baseScopedDiffFiles.filter((df) => deltaSet.has(df.path))
        : orderedDiffFiles;
      const perFileSliceChars = isIncrementalTrim || hasReviewerDeltaOrdering ? 3600 : 2600;
      let diffExcerpt = '';
      for (const df of filesForDiffExcerpt) {
        const chunk = `--- ${df.path} (+${df.additions}/-${df.deletions})\n${df.patch.slice(0, perFileSliceChars)}\n`;
        if (diffExcerpt.length + chunk.length > 13_500) break;
        diffExcerpt += chunk;
      }
      if (isIncrementalTrim && !diffExcerpt) {
        diffExcerpt = '（本轮返工增量文件无新增差异片段）\n';
      }

      const stagesAfterImpl = updatePipelineStage(currentStages, 'implementer', {
        status: 'passed',
        round: reworkRound,
        verdict: `TOUCHED_${touchedPaths.length}_FILES`,
        summary:
          implReport?.summary ||
          aiExcerpt ||
          `改动 ${touchedPaths.length} 个文件 (+${totalAdditions}/-${totalDeletions})`,
        artifactJson: sanitizePgValue({
          summary: implReport?.summary || aiExcerpt || '',
          touchedFiles: touchedPaths.slice(0, 20),
          selfTestNotes: implReport?.selfTestNotes || '',
        }) as Record<string, unknown>,
        completedAt: now.toISOString(),
        durationMs: computeStageDuration('implementer'),
      });

      const storedUserFeedbackRev =
        prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
          ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
          : null;
      const reviewerPrompt = buildReviewerRolePrompt({
        projectName: runProject.name,
        featureNode,
        activeMicroSpecCard,
        siblingMicroSpecs,
        planSpec:
          planSpec ?? {
            changeKind: 'bug_boundary',
            title: featureNode.title,
            rootCause: '',
            antiBandAidCheck: '',
            allowedFiles: [],
            nonGoals: [],
            sevenStateContract: '',
            targetedTests: [],
          },
        diffStatLines,
        diffExcerpt,
        outOfScopeFiles,
        reworkRound,
        reviewerReworkRound,
        deferredSameSliceTitles,
        currentDiffBudget,
        priorApprovalContext,
        priorReviewerReworkContext,
        userFeedback: storedUserFeedbackRev,
        epicContext: epicContextStage3,
        megaBatch: megaBatchCtx,
        megaShardReceipts: megaBatchShardsState.length > 0 ? megaBatchShardsState : null,
      });
      await launchNextRole({
        nextRole: 'reviewer',
        nextStage: 'reviewing',
        prompt: reviewerPrompt,
        stages: stagesAfterImpl,
        gatePatch: {
          outOfScopeFiles,
          implementReport: implReport,
          preReviewerFileHashes,
          lastObservedDiffCounts,
          ...(capturedImplementerAnchor ? { lastImplementerAnchor: capturedImplementerAnchor } : {}),
        },
        nextReworkRound: reworkRound,
        summary: `④ ${isEpicStage3 ? `子切片 [S${activeEpicSliceIndex + 1}/${totalEpicSlicesStage3}] ` : ''}${priorApprovalContext || priorReviewerReworkContext ? '增量盲审复核中' : '独立双轴盲审中'} [${featureNode.title}]（${sliceDeltaTouchedPathsStage3.length} 文件，+${totalAdditions}/-${totalDeletions}${reworkRound > 0 ? ` · 返工轮 ${reworkRound}/${megaBatchCtx?.enabled ? MAX_MEGA_BATCH_TOTAL_REWORK_ROUNDS : MAX_TOTAL_PIPELINE_REWORK_ROUNDS}` : ''}）`,
      });
      return true;
    }

    // ==================== Stage 4: ④ Reviewer ====================
    if (activeStage === 'reviewing') {
      const planSpec = (prevGateReport.planSpec ?? null) as PlanSpecArtifact | null;
      const epicSliceReceiptsStage4 = Array.isArray(prevGateReport.epicSliceReceipts)
        ? (prevGateReport.epicSliceReceipts as EpicSliceExecutionReceipt[])
        : [];
      const isEpicStage4 =
        Boolean(planSpec?.epicSlices && planSpec.epicSlices.length >= 2) &&
        epicSliceReceiptsStage4.length >= 2;
      const activeEpicSliceIndexStage4 = isEpicStage4
        ? Math.max(
            0,
            Math.min(
              planSpec!.epicSlices!.length - 1,
              Number(prevGateReport.activeEpicSliceIndex ?? 0),
            ),
          )
        : 0;
      const totalEpicSlicesStage4 = isEpicStage4 ? planSpec!.epicSlices!.length : 1;
      const activeSlicePlanStage4 = planSpec
        ? resolveActiveSlicePlanSpec(planSpec, activeEpicSliceIndexStage4)
        : null;
      const epicContextStage4 = isEpicStage4
        ? buildEpicPipelineContext(planSpec, activeEpicSliceIndexStage4, epicSliceReceiptsStage4)
        : null;
      const deferredSameSliceTitles = Array.isArray(prevGateReport.deferredSameSliceTitles)
        ? (prevGateReport.deferredSameSliceTitles as unknown[])
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 8)
        : [];
      const outOfScopeFiles = Array.isArray(prevGateReport.outOfScopeFiles)
        ? (prevGateReport.outOfScopeFiles as string[])
        : [];
      const preReviewerHashes = readDiffBaseline(prevGateReport.preReviewerFileHashes);
      const postReviewDiff = await fetchNormalizedDiff();
      if (postReviewDiff.diffError || !preReviewerHashes) {
        await holdForDiffInspection(postReviewDiff.diffError || 'missing_reviewer_baseline');
        return true;
      }
      const reviewerMutatedFiles = changedDiffPaths(
        preReviewerHashes,
        snapshotDiffHashes(postReviewDiff.diffFiles),
      );
      if (reviewerMutatedFiles.length > 0) {
        await abortPipelineWithStageFailure(
          'reviewer',
          'REVIEWER_MUTATED_WORKTREE',
          `④ 审核 Agent 越权修改了工作区文件（${reviewerMutatedFiles.slice(0, 4).join(', ')}），已拦截中止并回收沙箱`,
          { readOnlyMutation: { role: 'reviewer', files: reviewerMutatedFiles.slice(0, 12) } },
        );
        return true;
      }
      const parsedReview = parseReviewVerdictFromText(fullAssistantText);
      if (!parsedReview) {
        const isEmpty = fullAssistantText.trim().length === 0;
        if (
          await tryRetryStageOnce(
            'reviewer',
            'reviewing',
            isEmpty ? '输出为空（疑似工具中止）' : '未输出合法 <REVIEW_VERDICT_JSON> 裁决块',
            true,
          )
        ) {
          return true;
        }
        await abortPipelineWithStageFailure(
          'reviewer',
          isEmpty ? 'EMPTY_REVIEW_OUTPUT' : 'MALFORMED_REVIEW_VERDICT',
          isEmpty
            ? '④ 审核 Agent 未输出有效盲审裁决（严禁对空输出盲目放行 PASS），已安全回收沙箱并释放认领问题'
            : '④ 审核 Agent 未输出结构化 <REVIEW_VERDICT_JSON> 裁决（严禁对无契约散文盲目放行 PASS），已安全回收沙箱并释放认领问题',
          { [isEmpty ? 'emptyStageOutput' : 'malformedStageVerdict']: 'reviewer' },
        );
        return true;
      }
      const reviewVerdict: ReviewVerdictArtifact = parsedReview;
      if (outOfScopeFiles.length > 0) {
        reviewVerdict.verdict = 'REWORK';
        reviewVerdict.scopeOk = false;
        reviewVerdict.hasDeterministicBlocker = true;
        reviewVerdict.issues = [
          `存在超出方案白名单 allowedFiles 的生产文件改动：${outOfScopeFiles.join(', ')}（请还原越界文件或严格收敛在白名单内）`,
          ...reviewVerdict.issues,
        ];
      }

      const priorDiscoveredStage4 =
        typeof prevGateReport.discoveredFindingsCount === 'number' &&
        Number.isFinite(prevGateReport.discoveredFindingsCount)
          ? prevGateReport.discoveredFindingsCount
          : 0;
      const defaultDeferredSurface: OptimizationFindingSurface = isVisibleUiTrack
        ? 'ui_ux'
        : featureNode.hostPaths.length > 0 && featureNode.cloudPaths.length === 0
          ? 'host'
          : featureNode.cloudPaths.length > 0
            ? 'cloud'
            : 'boundary';
      const fallbackProdFiles = (
        planSpec?.allowedFiles && planSpec.allowedFiles.length > 0
          ? planSpec.allowedFiles
          : postReviewDiff.touchedPaths.filter((p) => !isTestFilePath(p))
      ).slice(0, 3);

      const stage4SpillGate = await this.shouldSuppressSpilloverFindings(
        run.projectId,
        repoKey,
        megaBatchCtx,
      );
      const ingestReviewerDeferred = async (
        items: ReadonlyArray<DeferredOptimizationFindingItem>,
      ): Promise<number> => {
        if (stage4SpillGate.suppress || items.length === 0) return 0;
        const parsedItems = items
          .slice(0, MAX_NORMAL_STAGE_DEFERRED_FINDINGS)
          .map((df) =>
            convertScanFindingToParsedInput(
              {
                title: df.title,
                severity: df.severity ?? 'medium',
                surface: df.surface ?? defaultDeferredSurface,
                filePaths: df.filePaths.length > 0 ? df.filePaths : fallbackProdFiles,
                evidence: df.evidence ?? '',
                description: df.description || df.title,
              },
              run.auditDimension,
            ),
          )
          .filter((x): x is ParsedOptimizationFindingInput => Boolean(x));
        if (parsedItems.length === 0) return 0;
        const ing = await this.ingestParsedFindings({
          projectId: run.projectId,
          canonicalRepoKey: repoKey,
          sourceRunId: run.id,
          parsed: parsedItems,
        }).catch(() => ({ insertedCount: 0 }));
        return ing.insertedCount;
      };

      const synthesizeDeferredFromIssues = (
        issues: ReadonlyArray<string>,
      ): DeferredOptimizationFindingItem[] => {
        const out: DeferredOptimizationFindingItem[] = [];
        for (const rawIssue of issues.slice(0, MAX_REVIEWER_DEFERRED_FINDINGS)) {
          const clean = neutralizeEmbeddedSlashCommands(rawIssue.trim());
          if (!clean) continue;
          const pathMatches = Array.from(
            clean.matchAll(/(?:apps|host|packages|scripts)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g),
          ).map((m) => m[0]!);
          const uniquePaths = Array.from(new Set(pathMatches)).slice(0, 4);
          const filePaths = uniquePaths.length > 0 ? uniquePaths : fallbackProdFiles;
          if (filePaths.length === 0) continue;
          out.push({
            title: clean.slice(0, 140),
            description: clean.slice(0, 400),
            evidence: uniquePaths[0] ?? '阶段 ④ 最终轮审核分流',
            filePaths,
            surface: defaultDeferredSurface,
            severity: 'medium',
          });
        }
        return out;
      };

      const reviewerReworkRound = Number(prevGateReport.reviewerReworkRound ?? reworkRound);
      const testerReworkRound = Number(prevGateReport.testerReworkRound ?? 0);
      const lastImplementerAnchor =
        prevGateReport.lastImplementerAnchor &&
        typeof prevGateReport.lastImplementerAnchor === 'object'
          ? (prevGateReport.lastImplementerAnchor as {
              externalThreadId: string;
              slotKey: string;
            })
          : null;
      const postRevProdDiff = postReviewDiff.diffFiles.filter(
        (f) => Boolean(f.path) && !isTestFilePath(f.path),
      );
      const postRevProdNet = Math.max(
        0,
        postRevProdDiff.reduce((acc, f) => acc + f.additions, 0) -
          postRevProdDiff.reduce((acc, f) => acc + f.deletions, 0),
      );
      const postReviewBudgetHardExceeded =
        postRevProdNet >
          Math.round(cfg.invariants.budget.maxNetAdditions * 1.5 * totalEpicSlicesStage4) ||
        postRevProdDiff.length > cfg.invariants.budget.maxTouchedFiles * totalEpicSlicesStage4 + 4;

      let promotedFromFinalRoundNonBlocker = false;
      let promotedFromOutOfScopeDemand = false;
      if (
        reviewVerdict.verdict === 'REWORK' &&
        outOfScopeFiles.length === 0 &&
        reviewVerdict.scopeOk !== false &&
        reviewVerdict.coreLoopCompleteOk !== false &&
        !postReviewBudgetHardExceeded &&
        activeSlicePlanStage4 &&
        activeSlicePlanStage4.allowedFiles.length > 0 &&
        isOutOfScopeReviewDemand(
          reviewVerdict.issues,
          activeSlicePlanStage4.allowedFiles,
          isTestFilePath,
        )
      ) {
        promotedFromOutOfScopeDemand = true;
        const existingDeferred = reviewVerdict.deferredFindings ?? [];
        const synthesizedOutOfScope =
          existingDeferred.length >= MAX_REVIEWER_DEFERRED_FINDINGS
            ? []
            : synthesizeDeferredFromIssues(reviewVerdict.issues);
        reviewVerdict.deferredFindings = [
          ...existingDeferred,
          ...synthesizedOutOfScope,
        ].slice(0, MAX_REVIEWER_DEFERRED_FINDINGS);
        reviewVerdict.verdict = 'PASS';
        reviewVerdict.hasDeterministicBlocker = false;
      }
      if (reviewVerdict.verdict === 'REWORK') {
        if (reviewerReworkRound < MAX_PIPELINE_REWORK_ROUNDS && planSpec) {
          // Valve 1: Do not multiply backlog findings during intermediate REWORK turns;
          // secondary findings are only banked once the Reviewer converges on PASS.
          const stage4ReworkDeferredInserted = 0;
          const totalDiscoveredAfterStage4Rework =
            priorDiscoveredStage4 + stage4ReworkDeferredInserted;
          const nextRound = reworkRound + 1;
          const nextReviewerRound = reviewerReworkRound + 1;
          const cappedReworkIssues = reviewVerdict.issues.slice(0, 4);
          const reworkDiffBudget = {
            prodNetAdditions: postRevProdNet,
            maxNetAdditions: cfg.invariants.budget.maxNetAdditions,
            totalAdditions: postReviewDiff.totalAdditions,
            totalDeletions: postReviewDiff.totalDeletions,
          };
          const stagesRework = updatePipelineStage(currentStages, 'reviewer', {
            status: 'rework',
            round: reworkRound,
            verdict: 'REWORK',
            summary: `${reviewVerdict.summary || cappedReworkIssues[0] || '审核打回返工'}${stage4ReworkDeferredInserted > 0 ? `（次级边界新入池 +${stage4ReworkDeferredInserted}）` : ''}`,
            artifactJson: sanitizePgValue(reviewVerdict) as unknown as Record<string, unknown>,
            completedAt: now.toISOString(),
            durationMs: computeStageDuration('reviewer'),
          });
          const storedFbStage4 =
            prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
              ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
              : null;
          const reworkPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource: 'reviewer',
            reworkIssues:
              cappedReworkIssues.length > 0
                ? cappedReworkIssues
                : [reviewVerdict.summary || '请依据审核意见修正问题'],
            deferredSameSliceTitles,
            currentDiffBudget: reworkDiffBudget,
            isResumedThread: false,
            userFeedback: storedFbStage4,
            epicContext: epicContextStage4,
          });
          const resumedReworkPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource: 'reviewer',
            reworkIssues:
              cappedReworkIssues.length > 0
                ? cappedReworkIssues
                : [reviewVerdict.summary || '请依据审核意见修正问题'],
            deferredSameSliceTitles,
            currentDiffBudget: reworkDiffBudget,
            isResumedThread: true,
            userFeedback: storedFbStage4,
            epicContext: epicContextStage4,
          });
          await launchNextRole({
            nextRole: 'implementer',
            nextStage: 'implementing',
            prompt: reworkPrompt,
            resumedPrompt: resumedReworkPrompt,
            resumeAnchor: lastImplementerAnchor,
            stages: stagesRework,
            gatePatch: {
              lastReviewVerdict: reviewVerdict,
              lastReviewedRound: reworkRound,
              lastReviewedFileHashes: preReviewerHashes,
              lastReworkSource: 'reviewer',
              lastReworkIssues: cappedReworkIssues,
              reviewerReworkRound: nextReviewerRound,
              testerReworkRound,
              ...(totalDiscoveredAfterStage4Rework > 0
                ? {
                    discoveredFindingsCount: totalDiscoveredAfterStage4Rework,
                    stage4DeferredInserted:
                      (Number(prevGateReport.stage4DeferredInserted ?? 0) || 0) +
                      stage4ReworkDeferredInserted,
                  }
                : {}),
            },
            nextReworkRound: nextRound,
            summary: `③ 审核打回返工（第 ${nextReviewerRound}/${MAX_PIPELINE_REWORK_ROUNDS} 轮）：${(cappedReworkIssues[0] || reviewVerdict.summary).slice(0, 100)}`,
          });
          return true;
        }

        // Terminal rework round deterministic non-blocker convergence:
        // When Reviewer confirms no out-of-scope edits, no severe budget overflow, and `hasDeterministicBlocker === false`,
        // convert non-blocking issues to backlog findings and advance to Stage ⑤ Tester + Gate 1–4
        // instead of discarding verified work.
        if (
          outOfScopeFiles.length === 0 &&
          reviewVerdict.scopeOk !== false &&
          reviewVerdict.hasDeterministicBlocker === false &&
          !postReviewBudgetHardExceeded
        ) {
          promotedFromFinalRoundNonBlocker = true;
          const existingDeferred = reviewVerdict.deferredFindings ?? [];
          const promotedFromIssues =
            existingDeferred.length >= MAX_REVIEWER_DEFERRED_FINDINGS
              ? []
              : synthesizeDeferredFromIssues(reviewVerdict.issues);
          reviewVerdict.deferredFindings = [
            ...existingDeferred,
            ...promotedFromIssues,
          ].slice(0, MAX_REVIEWER_DEFERRED_FINDINGS);
          reviewVerdict.verdict = 'PASS';
        } else {
          // Valve 1: Rework cap reached with deterministic blocker -> honest abort with ZERO spillover inflation
          const stage4AbortDeferredInserted = 0;
          const totalDiscoveredOnAbort = priorDiscoveredStage4 + stage4AbortDeferredInserted;
          let stagesAborted = updatePipelineStage(currentStages, 'reviewer', {
            status: 'failed',
            round: reworkRound,
            verdict: 'REWORK_LIMIT_REACHED',
            summary: `返工已达上限 ${MAX_PIPELINE_REWORK_ROUNDS} 轮仍未通过盲审：${reviewVerdict.issues[0] || reviewVerdict.summary}`,
            artifactJson: sanitizePgValue(reviewVerdict) as unknown as Record<string, unknown>,
            completedAt: now.toISOString(),
            durationMs: computeStageDuration('reviewer'),
          });
          stagesAborted = updatePipelineStage(stagesAborted, 'tester', {
            status: 'skipped',
            round: reworkRound,
            summary: '审核超返工上限，中止流水线',
          });
          stagesAborted = updatePipelineStage(stagesAborted, 'evolver', {
            status: 'skipped',
            round: reworkRound,
            summary: '审核超返工上限，中止流水线',
          });
          const failMsg = `④ 审核 Agent 连续打回已达返工上限 (${MAX_PIPELINE_REWORK_ROUNDS} 轮)，已诚实中止：${(reviewVerdict.issues[0] || reviewVerdict.summary).slice(0, 140)}`;
          const shouldMegaHoldStage4 =
            Boolean(megaBatchCtx?.enabled) &&
            megaBatchShardsState.some((s) => s.status === 'passed');
          if (!shouldMegaHoldStage4) {
            await appendBlacklist(activeSlicePlanStage4?.allowedFiles ?? [], failMsg);
          }
          if ((isEpicStage4 && activeEpicSliceIndexStage4 > 0) || shouldMegaHoldStage4) {
            await abortPipelineWithStageFailure(
              'reviewer',
              'REWORK_LIMIT_REACHED',
              failMsg,
              {
                reviewVerdict,
                reworkLimitExceeded: true,
                ...(totalDiscoveredOnAbort > 0
                  ? { discoveredFindingsCount: totalDiscoveredOnAbort }
                  : {}),
              },
              {
                touchedFilesCount: postReviewDiff.touchedPaths.length,
                additions: postReviewDiff.totalAdditions,
                deletions: postReviewDiff.totalDeletions,
                touchedPaths: postReviewDiff.touchedPaths,
              },
            );
            return true;
          }
          await this.releaseClaimedFindings(run.id, failMsg).catch(() => {});
          await cleanupDiscard();
          await this.updateFeatureNodeOnOutcome({
            projectId: run.projectId,
            nodeKey: run.featureNodeKey,
            runId: run.id,
            outcome: 'failed',
            summary: failMsg,
          }).catch(() => {});
          await this.db
            .update(projectOptimizationRuns)
            .set({
              status: 'gate_failed',
              pipelineStage: 'settled',
              stagesJson: sanitizePgValue(stagesAborted) as OptimizationStageRecord[],
              touchedFilesCount: postReviewDiff.touchedPaths.length,
              additions: postReviewDiff.totalAdditions,
              deletions: postReviewDiff.totalDeletions,
              gateReportJson: sanitizePgValue(
                stripEphemeralGateFields({
                  ...prevGateReport,
                  reviewVerdict,
                  reworkLimitExceeded: true,
                  ...(totalDiscoveredOnAbort > 0
                    ? { discoveredFindingsCount: totalDiscoveredOnAbort }
                    : {}),
                }),
              ) as Record<string, unknown>,
              summary: failMsg,
              completedAt: new Date(),
            })
            .where(eq(projectOptimizationRuns.id, run.id));
          return true;
        }
      }

      // Reviewer PASS (native PASS or final-round non-blocker convergence) ->
      // Bank secondary deferred findings before launching the tester.
      const stage4PassDeferredInserted = await ingestReviewerDeferred(
        reviewVerdict.deferredFindings ?? [],
      );
      const totalDiscoveredAfterStage4 = priorDiscoveredStage4 + stage4PassDeferredInserted;
      // Pass the exact approved snapshot to the tester, even if the host changes mid-handoff.
      const { touchedPaths } = postReviewDiff;
      const preTesterProdHashes = Object.fromEntries(
        Object.entries(preReviewerHashes).filter(([path]) => !isTestFilePath(path)),
      );

      const microSpecTier1Cmds = (activeMicroSpecCard?.tier1VerifyCommands ?? []).filter(
        (c) => !isForbiddenPerSliceSlowE2eCommand(c),
      );
      const targetedCmds = deriveDiffTargetedTestCommands(
        runProject,
        touchedPaths,
        cfg.verifyCommands,
        [...featureNode.testSuites, ...microSpecTier1Cmds],
      );
      const recommendedTestCommands = Array.from(
        new Set([
          ...cfg.verifyCommands,
          ...targetedCmds,
          ...microSpecTier1Cmds,
          ...(activeSlicePlanStage4?.targetedTests ?? []),
        ]),
      )
        .filter((c) => !isForbiddenPerSliceSlowE2eCommand(c))
        .slice(0, 6);

      const promotedNonBlocker =
        promotedFromFinalRoundNonBlocker || promotedFromOutOfScopeDemand;
      const stage4PassSummary = promotedFromOutOfScopeDemand
        ? `审核仅要求修改白名单外文件，已自动分流至待修池并放行进入 ⑤ 定向测试与四重门禁${stage4PassDeferredInserted > 0 ? `（次级边界新入池 +${stage4PassDeferredInserted}）` : ''}：${reviewVerdict.summary || '白名单外需求已分流'}`
        : promotedFromFinalRoundNonBlocker
          ? `最终轮无确定性阻断回归，已放行进入 ⑤ 定向测试与四重门禁${stage4PassDeferredInserted > 0 ? `（次级边界新入池 +${stage4PassDeferredInserted}）` : ''}：${reviewVerdict.summary || '次级边界已分流'}`
          : `${reviewVerdict.summary || '双轴盲审通过'}${stage4PassDeferredInserted > 0 ? `（次级边界新入池 +${stage4PassDeferredInserted}）` : ''}`;

      const stagesAfterReview = updatePipelineStage(currentStages, 'reviewer', {
        status: 'passed',
        round: reworkRound,
        verdict: promotedNonBlocker ? 'PASS_DEFERRED_EDGES' : 'PASS',
        summary: stage4PassSummary,
        artifactJson: sanitizePgValue(reviewVerdict) as unknown as Record<string, unknown>,
        completedAt: now.toISOString(),
        durationMs: computeStageDuration('reviewer'),
      });
      const testerPrompt = buildTesterRolePrompt({
        projectName: runProject.name,
        featureNode,
        activeMicroSpecCard,
        siblingMicroSpecs,
        planSpec:
          planSpec ?? {
            changeKind: 'bug_boundary',
            title: featureNode.title,
            rootCause: '',
            antiBandAidCheck: '',
            allowedFiles: [],
            nonGoals: [],
            sevenStateContract: '',
            targetedTests: [],
          },
        touchedFiles: touchedPaths,
        recommendedTestCommands,
        reworkRound,
        remainingTesterReworkRounds: Math.max(
          0,
          (megaBatchCtx?.enabled ? MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS : MAX_TESTER_REWORK_ROUNDS) -
            testerReworkRound,
        ),
        deferredSameSliceTitles,
        epicContext: epicContextStage4,
        megaBatch: megaBatchCtx,
        megaShardReceipts: megaBatchShardsState.length > 0 ? megaBatchShardsState : null,
      });
      await launchNextRole({
        nextRole: 'tester',
        nextStage: 'testing',
        prompt: testerPrompt,
        stages: stagesAfterReview,
        gatePatch: {
          reviewVerdict,
          preTesterProdHashes,
          lastApprovedReviewRound: reworkRound,
          lastApprovedFileHashes: preReviewerHashes,
          lastReworkSource: null,
          lastReworkIssues: [],
          ...(promotedFromFinalRoundNonBlocker ? { reviewerFinalRoundPromoted: true } : {}),
          ...(promotedFromOutOfScopeDemand ? { reviewerOutOfScopePromoted: true } : {}),
          ...(totalDiscoveredAfterStage4 > 0
            ? {
                discoveredFindingsCount: totalDiscoveredAfterStage4,
                stage4DeferredInserted:
                  (Number(prevGateReport.stage4DeferredInserted ?? 0) || 0) +
                  stage4PassDeferredInserted,
              }
            : {}),
        },
        nextReworkRound: reworkRound,
        summary: `⑤ 定向测试与门禁验证中 [${featureNode.title}]（${promotedFromOutOfScopeDemand ? '④ 白名单外需求已分流放行' : promotedFromFinalRoundNonBlocker ? '④ 无阻断放行·次级边界已入池' : '④ 审核通过'}，执行模块快测内环${stage4PassDeferredInserted > 0 ? ` · 新入池 +${stage4PassDeferredInserted}` : ''}）`,
      });
      return true;
    }

    // ==================== Stage 5: ⑤ Tester + Cloud Deterministic 4-Gate ====================
    if (activeStage === 'testing') {
      const planSpec = (prevGateReport.planSpec ?? null) as PlanSpecArtifact | null;
      const epicSliceReceiptsStage5 = Array.isArray(prevGateReport.epicSliceReceipts)
        ? (prevGateReport.epicSliceReceipts as EpicSliceExecutionReceipt[])
        : [];
      const isEpicStage5 =
        Boolean(planSpec?.epicSlices && planSpec.epicSlices.length >= 2) &&
        epicSliceReceiptsStage5.length >= 2;
      const activeEpicSliceIndexStage5 = isEpicStage5
        ? Math.max(
            0,
            Math.min(
              planSpec!.epicSlices!.length - 1,
              Number(prevGateReport.activeEpicSliceIndex ?? 0),
            ),
          )
        : 0;
      const totalEpicSlicesStage5 = isEpicStage5 ? planSpec!.epicSlices!.length : 1;
      const hasMoreEpicSlices =
        isEpicStage5 && activeEpicSliceIndexStage5 + 1 < totalEpicSlicesStage5;
      const activeSlicePlanStage5 = planSpec
        ? resolveActiveSlicePlanSpec(planSpec, activeEpicSliceIndexStage5)
        : null;
      const epicContextStage5 = isEpicStage5
        ? buildEpicPipelineContext(planSpec, activeEpicSliceIndexStage5, epicSliceReceiptsStage5)
        : null;
      const epicBaseHashesStage5 =
        isEpicStage5 &&
        prevGateReport.epicSliceBaseHashes &&
        typeof prevGateReport.epicSliceBaseHashes === 'object'
          ? (prevGateReport.epicSliceBaseHashes as Record<string, string>)
          : {};
      const epicBaseLineCountsStage5 =
        isEpicStage5 &&
        prevGateReport.epicSliceBaseLineCounts &&
        typeof prevGateReport.epicSliceBaseLineCounts === 'object'
          ? (prevGateReport.epicSliceBaseLineCounts as Record<
              string,
              { additions: number; deletions: number }
            >)
          : {};
      const parsedTest = parseTestVerdictFromText(fullAssistantText);
      if (!parsedTest) {
        const isEmpty = fullAssistantText.trim().length === 0;
        if (
          await tryRetryStageOnce(
            'tester',
            'testing',
            isEmpty ? '输出为空（疑似工具中止）' : '未输出合法 <TEST_VERDICT_JSON> 裁决块',
            true,
          )
        ) {
          return true;
        }
        await abortPipelineWithStageFailure(
          'tester',
          isEmpty ? 'EMPTY_TEST_OUTPUT' : 'MALFORMED_TEST_VERDICT',
          isEmpty
            ? '⑤ 测试 Agent 未输出有效测试裁决（严禁对空输出盲目放行 PASS），已安全回收沙箱并释放认领问题'
            : '⑤ 测试 Agent 未输出结构化 <TEST_VERDICT_JSON> 裁决（严禁对无契约散文盲目放行 PASS），已安全回收沙箱并释放认领问题',
          { [isEmpty ? 'emptyStageOutput' : 'malformedStageVerdict']: 'tester' },
        );
        return true;
      }
      const testVerdict = parsedTest;

      await this.db
        .update(projectOptimizationRuns)
        .set({ status: 'verifying' })
        .where(eq(projectOptimizationRuns.id, run.id));

      const { diffFiles, touchedPaths, totalAdditions, totalDeletions, diffError } =
        await fetchNormalizedDiff();
      const shouldMegaHoldStage5 =
        Boolean(megaBatchCtx?.enabled) &&
        megaBatchShardsState.some((s) => s.status === 'passed');
      if (diffError) {
        const missingWorktreeStage5 =
          /no such file|does not exist|not a git repository|enoent|removed/i.test(diffError);
        if (
          !missingWorktreeStage5 &&
          ((isEpicStage5 && activeEpicSliceIndexStage5 > 0) || shouldMegaHoldStage5)
        ) {
          await abortPipelineWithStageFailure(
            'tester',
            'INFRA_ERROR',
            `⑤ 测试后获取沙箱 Diff 基础设施异常（${diffError.slice(0, 120)}），已零丢弃保留沙箱待人工检视`,
            {
              testVerdict,
              gate1Diff: { passed: false, infraError: true, error: diffError, stage: activeStage },
            },
          );
          return true;
        }
        // Valve 4: Pure diff-fetch infra error at Stage ⑤ -> clean `gate_failed` + release claimed findings (no `review_ready` pollution)
        const infraSummary = `⑤ 测试后获取沙箱 Diff 基础设施异常（${diffError.slice(0, 120)}），已安全回收沙箱并释放问题（不计入失败次数）`;
        const stagesInfraDiff = updatePipelineStage(currentStages, 'tester', {
          status: 'failed',
          round: reworkRound,
          verdict: 'INFRA_ERROR',
          summary: infraSummary,
          completedAt: new Date().toISOString(),
          durationMs: computeStageDuration('tester'),
        });
        await cleanupDiscard();
        await this.releaseClaimedFindings(run.id, infraSummary, {
          decrementAttemptCount: true,
        }).catch(() => {});
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'failed',
          summary: infraSummary,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesInfraDiff) as OptimizationStageRecord[],
            summary: infraSummary,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                testVerdict,
                gate1Diff: { passed: false, infraError: true, error: diffError, stage: activeStage },
              }),
            ) as Record<string, unknown>,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }
      const before = readDiffBaseline(prevGateReport.preTesterProdHashes);
      if (!before) {
        await holdForDiffInspection('missing_tester_baseline');
        return true;
      }
      const testedHashes = snapshotDiffHashes(diffFiles);
      const testerMutatedProdFiles = changedDiffPaths(before, testedHashes)
        .filter((path) => !isTestFilePath(path));

      const diffSnapshot = diffFiles
        .filter((f) => Boolean(f.path))
        .slice(0, 16)
        .map((f) => ({
          path: f.path,
          ...(f.status ? { status: f.status } : {}),
          additions: f.additions,
          deletions: f.deletions,
          patch:
            f.patch.length > 3600
              ? `${f.patch.slice(0, 3600)}\n… (已截断超出预览上限)`
              : f.patch,
        }));

      const sensitiveTouched = touchedPaths.filter(isSensitiveFilePath);
      const gate1Passed = sensitiveTouched.length === 0;

      const nonTestProdDiffCount = diffFiles.filter(
        (f) => Boolean(f.path) && !isTestFilePath(f.path),
      ).length;
      // Fullstack slices (`fullstack_ui`, e.g. S-1.3.2) own both `apps/web/` and `apps/cloud/` paths.
      // When Stage ② Architect legitimately scopes a slice to a pure-backend `bug_boundary` /
      // `arch_consolidation` fix (`allowedFiles` contains zero frontend paths) and Stage ③ modifies
      // real backend production code (`nonTestProdDiffCount > 0`), do NOT falsely accuse the run of
      // a test-only UI submission; still enforce `needsVisibleUiGuard` if 0 prod files were touched
      // or if `planSpec` promised `ui_ux` / frontend files.
      const planHasBackendOnlyScope = Boolean(
        activeSlicePlanStage5 &&
          (activeSlicePlanStage5.changeKind !== 'ui_ux' || hasMoreEpicSlices) &&
          activeSlicePlanStage5.allowedFiles.length > 0 &&
          !activeSlicePlanStage5.allowedFiles.some(isProductionFrontendUiPath) &&
          nonTestProdDiffCount > 0,
      );
      const laterEpicSliceOwnsFrontend = Boolean(
        hasMoreEpicSlices &&
          planSpec?.epicSlices
            ?.slice(activeEpicSliceIndexStage5 + 1)
            .some((s) => s.allowedFiles.some(isProductionFrontendUiPath)),
      );
      const needsVisibleUiGuard =
        !laterEpicSliceOwnsFrontend &&
        ((!nonFrontendSlice &&
          !planHasBackendOnlyScope &&
          (planSpec?.changeKind === 'ui_ux' || isVisibleUiTrack)) ||
          (planSpec?.changeKind === 'ui_ux' &&
            Boolean(activeSlicePlanStage5?.allowedFiles.some(isProductionFrontendUiPath))));
      const productionUiFiles = touchedPaths.filter(isProductionFrontendUiPath);
      const appliedDeclarativeLearnings = await this.loadAppliedDeclarativeLearnings(run.projectId);
      const gate2Res = evaluateGate2Invariants({
        diffFiles,
        touchedPaths,
        coChangePairs: cfg.invariants.coChangePairs,
        forbiddenPatterns: cfg.invariants.forbiddenPatterns,
        needsVisibleUiGuard,
        productionUiFiles,
        testerMutatedProdFiles,
        isTestFn: isTestFilePath,
        appliedLearnings: appliedDeclarativeLearnings,
        enableProtectTests: true,
      });
      const invariantViolations = gate2Res.violations;
      const gate2Passed = gate2Res.passed;

      const epicBudgetScale = isEpicStage5
        ? Math.min(2.8, 1 + (totalEpicSlicesStage5 - 1) * 0.7)
        : 1;
      const scaledStage5Budget = computeMegaBatchDiffBudget(cfg.invariants.budget, megaBatchCtx);
      const maxFiles = Math.round(scaledStage5Budget.maxTouchedFiles * epicBudgetScale);
      const maxAdds = Math.round(scaledStage5Budget.maxNetAdditions * epicBudgetScale);
      const netAdditions = Math.max(0, totalAdditions - totalDeletions);
      const prodDiffFiles = diffFiles.filter((f) => Boolean(f.path) && !isTestFilePath(f.path));
      const prodAdditions = prodDiffFiles.reduce((acc, f) => acc + f.additions, 0);
      const prodDeletions = prodDiffFiles.reduce((acc, f) => acc + f.deletions, 0);
      const prodNetAdditions = Math.max(0, prodAdditions - prodDeletions);
      // Production-scoped Gate 3 budget: never penalize thorough unit tests written by ⑤ Tester,
      // while keeping a generous total sanity ceiling (maxFiles + 8 files, maxAdds * 3 net lines).
      const gate3Passed =
        prodDiffFiles.length <= maxFiles &&
        prodNetAdditions <= maxAdds &&
        touchedPaths.length <= maxFiles + 8 &&
        netAdditions <= maxAdds * 3;

      const microSpecTier1ForGate = (activeMicroSpecCard?.tier1VerifyCommands ?? []).filter(
        (c) => !isForbiddenPerSliceSlowE2eCommand(c),
      );
      const targetedTestCommands = deriveDiffTargetedTestCommands(
        execProject,
        touchedPaths,
        cfg.verifyCommands,
        [...featureNode.testSuites, ...microSpecTier1ForGate],
      );
      const effectiveVerifyCommands = [...cfg.verifyCommands, ...targetedTestCommands];
      const verifyResults: Array<{ command: string; ok: boolean; exitCode: number; excerpt: string }> = [];
      let gate4Passed = false;
      let gate4Reason: string | null = null;

      const testerReworkRound = Number(prevGateReport.testerReworkRound ?? 0);
      const reviewerReworkRound = Number(prevGateReport.reviewerReworkRound ?? reworkRound);
      const lastImplementerAnchor =
        prevGateReport.lastImplementerAnchor &&
        typeof prevGateReport.lastImplementerAnchor === 'object'
          ? (prevGateReport.lastImplementerAnchor as {
              externalThreadId: string;
              slotKey: string;
            })
          : null;
      // Decoupled Tester rework budget (O-6): ⑤ Tester retains its own dedicated repair budget
      // (1 round for normal slices; 3 rounds for 50-finding Single-Worktree Mega-Batches)
      // even if ④ Reviewer already exhausted 2/2 review rework rounds!
      const effectiveMaxTesterReworkRounds = megaBatchCtx?.enabled
        ? MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS
        : MAX_TESTER_REWORK_ROUNDS;
      const canTesterRework =
        testerReworkRound < effectiveMaxTesterReworkRounds && Boolean(planSpec);

      // Valve 1: Bank secondary deferredFindings surfaced by ⑤ Tester ONLY when not suppressed & Tester passed
      const stage5SpillGate = await this.shouldSuppressSpilloverFindings(
        run.projectId,
        repoKey,
        megaBatchCtx,
      );
      let stage5DeferredInserted = 0;
      if (
        !stage5SpillGate.suppress &&
        testVerdict.verdict !== 'REWORK' &&
        testVerdict.deferredFindings &&
        testVerdict.deferredFindings.length > 0
      ) {
        const parsedTesterDeferred = testVerdict.deferredFindings
          .slice(0, MAX_NORMAL_STAGE_DEFERRED_FINDINGS)
          .map((df) =>
            convertScanFindingToParsedInput(
              {
                title: df.title,
                severity: df.severity ?? 'low',
                surface: df.surface ?? 'tests',
                filePaths:
                  df.filePaths.length > 0
                    ? df.filePaths
                    : touchedPaths.filter((p) => !isTestFilePath(p)).slice(0, 3),
                evidence: df.evidence ?? '阶段 ⑤ 测试分流',
                description: df.description || df.title,
              },
              run.auditDimension,
            ),
          )
          .filter((x): x is ParsedOptimizationFindingInput => Boolean(x));
        if (parsedTesterDeferred.length > 0) {
          const ing = await this.ingestParsedFindings({
            projectId: run.projectId,
            canonicalRepoKey: repoKey,
            sourceRunId: run.id,
            parsed: parsedTesterDeferred,
          }).catch(() => ({ insertedCount: 0 }));
          stage5DeferredInserted = ing.insertedCount;
        }
      }
      const priorDiscoveredStage5 =
        typeof prevGateReport.discoveredFindingsCount === 'number' &&
        Number.isFinite(prevGateReport.discoveredFindingsCount)
          ? prevGateReport.discoveredFindingsCount
          : 0;
      const totalDiscoveredAfterStage5 = priorDiscoveredStage5 + stage5DeferredInserted;

      // Fast-path when ⑤ Tester already ran tests, reproduced defects, and requested REWORK
      // with remaining tester rework budget — avoid wasting 30–60s re-running failing Gate 4 commands.
      const testerReworkFastPath =
        gate1Passed &&
        gate2Passed &&
        testVerdict.verdict === 'REWORK' &&
        testVerdict.issues.length > 0 &&
        canTesterRework;

      if (testerReworkFastPath) {
        gate4Passed = false;
        gate4Reason = 'tester_requested_rework';
      } else if (effectiveVerifyCommands.length === 0) {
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
              excerpt: ok
                ? String(res.output || '').slice(-320)
                : extractDiagnosticFailureExcerpt(String(res.output || ''), 1100),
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

      const gateReportPatch: Record<string, unknown> = {
        testVerdict,
        diffSnapshot,
        verifiedDiffMeta: {
          fileHashes: testedHashes,
          touchedPaths,
          totalAdditions,
          totalDeletions,
          gate3Passed,
          gate4Passed,
        },
        uiVisibilityCheck: {
          required: needsVisibleUiGuard,
          passed: !needsVisibleUiGuard || productionUiFiles.length > 0,
          productionUiFiles,
        },
        gate1Diff: {
          passed: gate1Passed,
          touchedFiles: touchedPaths.slice(0, 20),
          sensitiveTouched,
        },
        gate2Invariants: {
          passed: gate2Passed,
          violations: invariantViolations,
          testTamperViolations: gate2Res.testTamperViolations,
          declarativeChecksRun: gate2Res.declarativeChecksRun,
          declarativeViolations: gate2Res.declarativeViolations,
          skippedInvalidChecks: gate2Res.skippedInvalidChecks,
        },
        gate3Budget: {
          passed: gate3Passed,
          touchedFilesCount: touchedPaths.length,
          prodTouchedFilesCount: prodDiffFiles.length,
          maxTouchedFiles: maxFiles,
          additions: totalAdditions,
          deletions: totalDeletions,
          netAdditions,
          prodNetAdditions,
          maxNetAdditions: maxAdds,
        },
        gate4Verifiers: {
          passed: gate4Passed,
          reason: gate4Reason,
          results: verifyResults,
        },
        ...(totalDiscoveredAfterStage5 > 0
          ? { discoveredFindingsCount: totalDiscoveredAfterStage5 }
          : {}),
      };

      const isGate4InfraError = Boolean(gate4Reason && gate4Reason.startsWith('command_error:'));
      const needsCodeRework =
        gate1Passed &&
        (testVerdict.verdict === 'REWORK' ||
          !gate2Passed ||
          (!gate4Passed &&
            gate4Reason !== 'no_verify_commands_configured' &&
            !isGate4InfraError));

      if (!gate1Passed) {
        const failReason = `触及敏感文件：${sensitiveTouched.join(', ')}`;
        const stagesFailed = updatePipelineStage(currentStages, 'tester', {
          status: 'failed',
          round: reworkRound,
          verdict: 'SENSITIVE_FILE_BLOCKED',
          summary: failReason,
          completedAt: new Date().toISOString(),
          durationMs: computeStageDuration('tester'),
        });
        await appendBlacklist(touchedPaths, failReason);
        await this.releaseClaimedFindings(run.id, failReason).catch(() => {});
        await cleanupDiscard();
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'failed',
          summary: failReason,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesFailed) as OptimizationStageRecord[],
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                ...gateReportPatch,
              }),
            ) as Record<string, unknown>,
            summary: `门禁拦截并已回收沙箱：${failReason}`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      if (needsCodeRework) {
        const failureIssues: string[] = [
          ...testVerdict.issues,
          ...invariantViolations,
          ...verifyResults
            .filter((r) => !r.ok)
            .map((r) => `命令失败 \`${r.command}\` (exit=${r.exitCode}): ${r.excerpt.slice(0, 900)}`),
        ];
        if (canTesterRework && planSpec) {
          const nextRound = reworkRound + 1;
          const nextTesterRound = testerReworkRound + 1;
          const reworkSource: 'tester' | 'gate' =
            testVerdict.verdict === 'REWORK' && gate2Passed ? 'tester' : 'gate';
          const stagesRework = updatePipelineStage(currentStages, 'tester', {
            status: 'rework',
            round: reworkRound,
            verdict: 'REWORK',
            summary: failureIssues[0] || testVerdict.summary || '测试或门禁未通过，打回修复',
            artifactJson: sanitizePgValue(testVerdict) as unknown as Record<string, unknown>,
            completedAt: new Date().toISOString(),
            durationMs: computeStageDuration('tester'),
          });
          const stage5DeferredTitles = Array.isArray(prevGateReport.deferredSameSliceTitles)
            ? (prevGateReport.deferredSameSliceTitles as unknown[])
                .filter((x): x is string => typeof x === 'string')
                .slice(0, 8)
            : [];
          const storedFbStage5 =
            prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
              ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
              : null;
          const reworkPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource,
            reworkIssues:
              failureIssues.length > 0 ? failureIssues : ['定向测试或门禁验证未通过，请排查修复'],
            deferredSameSliceTitles: stage5DeferredTitles,
            currentDiffBudget: {
              prodNetAdditions,
              maxNetAdditions: maxAdds,
              totalAdditions,
              totalDeletions,
            },
            isResumedThread: false,
            userFeedback: storedFbStage5,
            epicContext: epicContextStage5,
          });
          const resumedReworkPrompt = buildImplementerRolePrompt({
            projectName: runProject.name,
            branchName: run.branchName ?? null,
            featureNode,
            activeMicroSpecCard,
            siblingMicroSpecs,
            planSpec,
            reworkRound: nextRound,
            reworkSource,
            reworkIssues:
              failureIssues.length > 0 ? failureIssues : ['定向测试或门禁验证未通过，请排查修复'],
            deferredSameSliceTitles: stage5DeferredTitles,
            currentDiffBudget: {
              prodNetAdditions,
              maxNetAdditions: maxAdds,
              totalAdditions,
              totalDeletions,
            },
            isResumedThread: true,
            userFeedback: storedFbStage5,
            epicContext: epicContextStage5,
          });
          await launchNextRole({
            nextRole: 'implementer',
            nextStage: 'implementing',
            prompt: reworkPrompt,
            resumedPrompt: resumedReworkPrompt,
            resumeAnchor: lastImplementerAnchor,
            stages: stagesRework,
            gatePatch: {
              ...gateReportPatch,
              lastReworkSource: reworkSource,
              lastReworkIssues: failureIssues.slice(0, 6),
              reviewerReworkRound,
              testerReworkRound: nextTesterRound,
            },
            nextReworkRound: nextRound,
            summary: `③ 测试/门禁打回返工（独立测试修复 ${nextTesterRound}/${effectiveMaxTesterReworkRounds} · 总第 ${nextRound} 轮）：${(failureIssues[0] || '定向测试失败').slice(0, 100)}`,
          });
          return true;
        }

        const failReason = failureIssues[0] || `验证未通过 (${gate4Reason || 'tester_rework'})`;
        if ((isEpicStage5 && activeEpicSliceIndexStage5 > 0) || shouldMegaHoldStage5) {
          if (!shouldMegaHoldStage5) {
            await appendBlacklist(activeSlicePlanStage5?.allowedFiles ?? [], failReason);
          }
          await abortPipelineWithStageFailure(
            'tester',
            'REWORK_LIMIT_REACHED',
            `⑤ 测试与门禁拦截（返工已达上限）：${failReason.slice(0, 150)}`,
            gateReportPatch,
            {
              touchedFilesCount: touchedPaths.length,
              additions: totalAdditions,
              deletions: totalDeletions,
              touchedPaths,
            },
          );
          return true;
        }
        let stagesFailed = updatePipelineStage(currentStages, 'tester', {
          status: 'failed',
          round: reworkRound,
          verdict: 'REWORK_LIMIT_REACHED',
          summary: failReason,
          artifactJson: sanitizePgValue(testVerdict) as unknown as Record<string, unknown>,
          completedAt: new Date().toISOString(),
          durationMs: computeStageDuration('tester'),
        });
        stagesFailed = updatePipelineStage(stagesFailed, 'evolver', {
          status: 'skipped',
          round: reworkRound,
          summary: '测试/门禁未通过且已达返工上限',
        });
        await appendBlacklist(touchedPaths, failReason);
        await this.releaseClaimedFindings(run.id, failReason).catch(() => {});
        await cleanupDiscard();
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'failed',
          summary: failReason,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesFailed) as OptimizationStageRecord[],
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                ...gateReportPatch,
              }),
            ) as Record<string, unknown>,
            summary: `⑤ 测试与门禁拦截（返工已达上限）并已回收沙箱：${failReason.slice(0, 150)}`,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      if (isGate4InfraError) {
        // Zero-loss protection for multi-shard Mega-Batches / multi-slice Epics:
        // when >=1 shard/slice already completed and Gate 4 hits a Host RPC / timeout infra error
        // (`command_error:*`), NEVER call `cleanupDiscard()` and throw away hours of verified work!
        // Route through `abortPipelineWithStageFailure` to preserve the worktree as `review_ready`.
        if ((isEpicStage5 && activeEpicSliceIndexStage5 > 0) || shouldMegaHoldStage5) {
          await abortPipelineWithStageFailure(
            'tester',
            'INFRA_ERROR',
            `验证器执行基础设施异常 (${gate4Reason})，已零丢弃保留大合并 Worktree 待人工检视/复验`,
            {
              ...gateReportPatch,
              gate4Verifiers: {
                ...(gateReportPatch.gate4Verifiers as Record<string, unknown>),
                infraError: true,
              },
            },
            {
              touchedFilesCount: touchedPaths.length,
              additions: totalAdditions,
              deletions: totalDeletions,
              touchedPaths,
            },
          );
          return true;
        }
        // Valve 4: Pure Gate 4 verifier infrastructure/RPC crash (`command_error:*`) ->
        // cleanly discard worktree, release claimed findings with decremented attemptCount (no poisoning),
        // and settle as `gate_failed` (`infraError: true`) instead of polluting `review_ready`!
        const infraSummary = `验证器执行基础设施异常 (${gate4Reason})，已自动回收沙箱并释放问题（不计入失败次数）`;
        let stagesInfra = updatePipelineStage(currentStages, 'tester', {
          status: 'failed',
          round: reworkRound,
          verdict: 'INFRA_ERROR',
          summary: infraSummary,
          completedAt: new Date().toISOString(),
          durationMs: computeStageDuration('tester'),
        });
        stagesInfra = updatePipelineStage(stagesInfra, 'evolver', {
          status: 'skipped',
          round: reworkRound,
          summary: '验证器执行基础设施异常，中止流水线',
        });
        await cleanupDiscard();
        await this.releaseClaimedFindings(run.id, infraSummary, {
          decrementAttemptCount: true,
        }).catch(() => {});
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'failed',
          summary: infraSummary,
        }).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            pipelineStage: 'settled',
            stagesJson: sanitizePgValue(stagesInfra) as OptimizationStageRecord[],
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevGateReport,
                ...gateReportPatch,
                gate4Verifiers: {
                  ...(gateReportPatch.gate4Verifiers as Record<string, unknown>),
                  infraError: true,
                },
              }),
            ) as Record<string, unknown>,
            summary: infraSummary,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return true;
      }

      // Compute per-slice completion receipt & updated base snapshots for Epic multi-slice runs
      const postTestAllHashes: Record<string, string> = {};
      const postTestLineCounts: Record<string, { additions: number; deletions: number }> = {};
      for (const df of diffFiles) {
        if (!df.path) continue;
        postTestAllHashes[df.path] = crypto
          .createHash('sha256')
          .update(df.patch)
          .digest('hex')
          .slice(0, 16);
        postTestLineCounts[df.path] = { additions: df.additions, deletions: df.deletions };
      }
      let updatedEpicReceiptsStage5: EpicSliceExecutionReceipt[] | undefined;
      if (isEpicStage5) {
        const sliceChangedFiles = diffFiles.filter(
          (df) => Boolean(df.path) && epicBaseHashesStage5[df.path] !== postTestAllHashes[df.path],
        );
        const sliceAddDelta = sliceChangedFiles.reduce(
          (acc, df) => acc + Math.max(0, df.additions - (epicBaseLineCountsStage5[df.path]?.additions ?? 0)),
          0,
        );
        const sliceDelDelta = sliceChangedFiles.reduce(
          (acc, df) => acc + Math.max(0, df.deletions - (epicBaseLineCountsStage5[df.path]?.deletions ?? 0)),
          0,
        );
        const prevImplObj =
          prevGateReport.implementReport && typeof prevGateReport.implementReport === 'object'
            ? (prevGateReport.implementReport as { summary?: string })
            : null;
        const prevRevObj =
          prevGateReport.reviewVerdict && typeof prevGateReport.reviewVerdict === 'object'
            ? (prevGateReport.reviewVerdict as ReviewVerdictArtifact)
            : null;
        updatedEpicReceiptsStage5 = epicSliceReceiptsStage5.map((rec, idx) => {
          if (idx === activeEpicSliceIndexStage5) {
            return {
              ...rec,
              status: 'passed' as const,
              touchedFiles: sliceChangedFiles.map((f) => f.path),
              additions: sliceAddDelta,
              deletions: sliceDelDelta,
              implementSummary: prevImplObj?.summary || '',
              reviewSummary: prevRevObj?.summary || '',
              coreLoopCompleteOk: prevRevObj?.coreLoopCompleteOk !== false,
              testSummary: testVerdict.summary,
              executedCommands: testVerdict.executedCommands,
              reworkRoundsUsed: reworkRound,
              completedAt: new Date().toISOString(),
            };
          }
          if (hasMoreEpicSlices && idx === activeEpicSliceIndexStage5 + 1) {
            return { ...rec, status: 'running' as const };
          }
          return rec;
        });
        gateReportPatch.epicSliceReceipts = updatedEpicReceiptsStage5;
      }

      // If more Epic sub-feature slices remain, advance immediately to Slice i+1 in the SAME shared worktree!
      if (hasMoreEpicSlices && planSpec && updatedEpicReceiptsStage5) {
        const nextSliceIdx = activeEpicSliceIndexStage5 + 1;
        const nextSliceMeta = updatedEpicReceiptsStage5[nextSliceIdx]!;
        let stagesNextSlice = updatePipelineStage(currentStages, 'tester', {
          status: 'passed',
          round: reworkRound,
          verdict: `SLICE_S${activeEpicSliceIndexStage5 + 1}_PASS`,
          summary: `✓ S${activeEpicSliceIndexStage5 + 1}/${totalEpicSlicesStage5} 通过测试与门禁，推进至 S${nextSliceIdx + 1}（${nextSliceMeta.title.slice(0, 48)}）`,
          artifactJson: sanitizePgValue(testVerdict) as unknown as Record<string, unknown>,
          completedAt: new Date().toISOString(),
          durationMs: computeStageDuration('tester'),
        });
        stagesNextSlice = updatePipelineStage(stagesNextSlice, 'reviewer', {
          status: 'pending',
          round: 0,
          verdict: undefined,
          summary: `等待子功能切片 S${nextSliceIdx + 1}/${totalEpicSlicesStage5} 实施完成`,
        });
        await this.db
          .update(projectOptimizationRuns)
          .set({ status: 'running' })
          .where(eq(projectOptimizationRuns.id, run.id));
        const nextEpicContext = buildEpicPipelineContext(
          planSpec,
          nextSliceIdx,
          updatedEpicReceiptsStage5,
        );
        const storedFbNextSlice =
          prevGateReport.userFeedback && typeof prevGateReport.userFeedback === 'object'
            ? (prevGateReport.userFeedback as UserFeedbackPipelineContext)
            : null;
        const nextSliceImplPrompt = buildImplementerRolePrompt({
          projectName: runProject.name,
          branchName: run.branchName ?? null,
          featureNode,
          activeMicroSpecCard,
          siblingMicroSpecs,
          planSpec,
          reworkRound: 0,
          deferredSameSliceTitles: Array.isArray(prevGateReport.deferredSameSliceTitles)
            ? (prevGateReport.deferredSameSliceTitles as string[])
            : [],
          userFeedback: storedFbNextSlice,
          epicContext: nextEpicContext,
        });
        await launchNextRole({
          nextRole: 'implementer',
          nextStage: 'implementing',
          prompt: nextSliceImplPrompt,
          stages: stagesNextSlice,
          gatePatch: {
            ...gateReportPatch,
            activeEpicSliceIndex: nextSliceIdx,
            epicSliceReceipts: updatedEpicReceiptsStage5,
            epicSliceBaseHashes: postTestAllHashes,
            epicSliceBaseLineCounts: postTestLineCounts,
            reviewerReworkRound: 0,
            testerReworkRound: 0,
            lastImplementerAnchor: null,
            lastApprovedFileHashes: null,
            lastReviewedFileHashes: null,
            lastReworkSource: null,
            lastReworkIssues: [],
            stageRetries: {},
            stageUpstreamRetries: {},
          },
          nextReworkRound: 0,
          summary: `③ 子功能切片 [S${nextSliceIdx + 1}/${totalEpicSlicesStage5}] 实施中 [${featureNode.title}]（${nextSliceMeta.title.slice(0, 52)} · 已完成前 ${nextSliceIdx} 片）`,
        });
        return true;
      }

      // Stage 5 PASS + Gate 1–4 PASS -> Launch Stage 6: ⑥ Evolver
      const stagesAfterTest = updatePipelineStage(currentStages, 'tester', {
        status: 'passed',
        round: reworkRound,
        verdict: 'PASS',
        summary: `${testVerdict.summary}（Gate 4 验证 ${verifyResults.length} 项全绿${isEpicStage5 ? ` · 全 ${totalEpicSlicesStage5} 个子功能切片收口` : ''}）`,
        artifactJson: sanitizePgValue(testVerdict) as unknown as Record<string, unknown>,
        completedAt: new Date().toISOString(),
        durationMs: computeStageDuration('tester'),
      });
      const evolverPrompt = buildEvolverRolePrompt({
        projectName: runProject.name,
        featureNode,
        scanReport: (prevGateReport.scanReport ?? null) as ScanReportArtifact | null,
        planSpec,
        reviewVerdict: (prevGateReport.reviewVerdict ?? null) as ReviewVerdictArtifact | null,
        testVerdict,
        reworkRound,
        touchedFiles: touchedPaths,
        totalAdditions,
        totalDeletions,
        epicSliceReceipts: updatedEpicReceiptsStage5 ?? null,
        megaBatch: megaBatchCtx,
        megaShardReceipts: megaBatchShardsState.length > 0 ? megaBatchShardsState : null,
      });
      try {
        await launchNextRole({
          nextRole: 'evolver',
          nextStage: 'feedback',
          prompt: evolverPrompt,
          stages: stagesAfterTest,
          gatePatch: gateReportPatch,
          nextReworkRound: reworkRound,
          summary: `⑥ 反馈总结与健康度沉淀中 [${featureNode.title}]（审核 + 定向测试 + 四重门禁全绿）`,
        });
      } catch {
        // If Evolver fails to launch (e.g. host hiccup), NEVER lose verified edits!
        Object.assign(prevGateReport, gateReportPatch);
        currentStages.splice(0, currentStages.length, ...stagesAfterTest);
        await finalizeStage6Disposal(
          null,
          '反馈 Agent 启动受阻，已由云端确定性完成回写与提案收口（已验证改动未丢失）',
        );
      }
      return true;
    }

    // ==================== Stage 6: ⑥ Evolver ====================
    if (activeStage === 'feedback') {
      const evolverFeedback = parseEvolverFeedbackFromText(fullAssistantText);
      await finalizeStage6Disposal(
        evolverFeedback,
        aiExcerpt || '已完成 6 角色闭环验证与功能节点健康度回写',
      );
      return true;
    }

    return false;
  }

  private async runProjectOptimizerTurnSettledInner(
    run: ProjectOptimizationRunRow,
    info: {
      taskId: string;
      sessionId?: string;
      status: 'idle' | 'failed';
    },
  ): Promise<void> {
    const [[freshRun], [candidateTask]] = await Promise.all([
      this.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.id, run.id))
        .limit(1),
      this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, info.taskId))
        .limit(1),
    ]);
    if (!freshRun || freshRun.status !== 'running') return;
    if (!candidateTask) {
      await this.releaseClaimedFindings(
        freshRun.id,
        '隔离沙箱关联任务已不存在，问题已释放回待修池',
      ).catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          pipelineStage: 'settled',
          summary: '隔离沙箱关联任务不存在，已自动释放巡检锁与认领问题',
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, freshRun.id));
      return;
    }
    if (candidateTask.status === 'cancelled') return;

    const now = new Date();
    // Always terminate the settled CLI session BEFORE Gate 4 and worktree disposal.
    // CRITICAL for Single-Worktree Parallel Mega-Batch: when sibling parallel Implementer
    // workers are STILL running inside the same worktree, release ONLY the settled sessionId
    // so sibling workers continue editing disjoint files uninterrupted!
    const preInnerGate =
      freshRun.gateReportJson && typeof freshRun.gateReportJson === 'object'
        ? (freshRun.gateReportJson as Record<string, unknown>)
        : {};
    const preInnerShards = Array.isArray(preInnerGate.megaBatchShards)
      ? (preInnerGate.megaBatchShards as MegaBatchShardReceipt[])
      : [];
    const hasSiblingRunningMegaWorkers =
      freshRun.pipelineStage === 'implementing' &&
      Boolean(info.sessionId) &&
      preInnerShards.some(
        (s) => s.status === 'running' && Boolean(s.sessionId) && s.sessionId !== info.sessionId,
      );
    if (hasSiblingRunningMegaWorkers) {
      await this.releaseSingleCandidateSession(
        candidateTask,
        info.sessionId,
        'mega_batch_worker_settled',
      );
    } else {
      await this.releaseCandidateSessions(candidateTask, 'optimizer_turn_settled');
    }

    // Run the 6-Role Multi-Agent State Machine when active; falls through cleanly on legacy single-turn runs.
    const handledByPipeline = await this.advanceMultiAgentPipelineStage(freshRun, candidateTask, info);
    if (handledByPipeline) {
      return;
    }

    const cleanupDiscard = async () => {
      await this.releaseCandidateSessions(candidateTask, 'optimizer_discard');
      if (this.taskService && candidateTask.mode === 'worktree') {
        await this.taskService
          .finishTask(candidateTask, 'discard', undefined, 'system:project-optimizer')
          .catch(() => {});
      }
    };

    const prevGateReport =
      run.gateReportJson && typeof run.gateReportJson === 'object'
        ? (run.gateReportJson as Record<string, unknown>)
        : {};
    const isVisibleUiTrack =
      run.auditDimension === 'web-visible-ui-ux' || prevGateReport.isVisibleUiTrack === true;
    const claimedFindingIds = Array.isArray(prevGateReport.claimedFindingIds)
      ? (prevGateReport.claimedFindingIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const megaBatchCtx: MegaBatchContext | null =
      prevGateReport.megaBatch &&
      typeof prevGateReport.megaBatch === 'object' &&
      (prevGateReport.megaBatch as { enabled?: unknown }).enabled === true
        ? (prevGateReport.megaBatch as MegaBatchContext)
        : null;
    let megaBatchShardsState: MegaBatchShardReceipt[] = Array.isArray(prevGateReport.megaBatchShards)
      ? (prevGateReport.megaBatchShards as MegaBatchShardReceipt[]).map((s) => ({ ...s }))
      : [];

    if (info.status === 'failed') {
      await cleanupDiscard();
      await this.releaseClaimedFindings(run.id, '沙箱执行会话异常失败').catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          summary: '沙箱执行会话异常失败，已自动回收隔离 Worktree 并释放认领问题',
          gateReportJson: sanitizePgValue({
            ...prevGateReport,
            sessionFailed: true,
          }) as Record<string, unknown>,
          completedAt: now,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    await this.db
      .update(projectOptimizationRuns)
      .set({ status: 'verifying' })
      .where(eq(projectOptimizationRuns.id, run.id));

    const [runProjectMeta] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, run.projectId))
      .limit(1);
    const repoKey = runProjectMeta ? canonicalProjectRepoKey(runProjectMeta) : `proj:${run.projectId}`;

    const fullAssistantText = await this.extractSessionFullAssistantText(
      candidateTask.id,
      info.sessionId ?? run.sessionId,
    ).catch(() => '');
    const aiSummary = this.compactAssistantExcerpt(fullAssistantText);

    const legacyMegaBatchEarly =
      prevGateReport.megaBatch &&
      typeof prevGateReport.megaBatch === 'object' &&
      (prevGateReport.megaBatch as { enabled?: unknown }).enabled === true
        ? (prevGateReport.megaBatch as MegaBatchContext)
        : null;
    const ingestDeferredFindings = async (): Promise<number> => {
      const spillGate = await this.shouldSuppressSpilloverFindings(
        run.projectId,
        repoKey,
        legacyMegaBatchEarly,
      );
      if (spillGate.suppress) return 0;
      const parsedDeferred = extractStructuredFindingsFromText(
        fullAssistantText,
        'DEFERRED_FINDINGS_JSON',
        run.auditDimension,
      );
      if (parsedDeferred.length === 0) return 0;
      const res = await this.ingestParsedFindings({
        projectId: run.projectId,
        canonicalRepoKey: repoKey,
        sourceRunId: run.id,
        parsed: parsedDeferred,
      }).catch(() => ({ insertedCount: 0 }));
      return res.insertedCount;
    };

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
      if (missingWorktree) {
        await this.releaseClaimedFindings(run.id, `隔离沙箱目录不可用：${diffError.slice(0, 120)}`).catch(() => {});
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            touchedFilesCount: 0,
            additions: 0,
            deletions: 0,
            gateReportJson: sanitizePgValue({
              ...prevGateReport,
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
        ...prevGateReport,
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
        status: typeof rec.status === 'string' ? rec.status : undefined,
        patch: formatDiffFilePatch(rec),
        additions: Number(rec.additions ?? 0),
        deletions: Number(rec.deletions ?? 0),
      };
    });
    const touchedPaths = diffFiles.map((f) => f.path).filter(Boolean);
    const totalAdditions = Number(diff.totalAdditions ?? 0);
    const totalDeletions = Number(diff.totalDeletions ?? 0);

    // Compact offline-readable diff snapshot persisted on gateReportJson (max 16 files / 3600 chars each)
    const diffSnapshot = diffFiles
      .filter((f) => Boolean(f.path))
      .slice(0, 16)
      .map((f) => ({
        path: f.path,
        ...(f.status ? { status: f.status } : {}),
        additions: f.additions,
        deletions: f.deletions,
        patch:
          f.patch.length > 3600
            ? `${f.patch.slice(0, 3600)}\n… (已截断超出预览上限)`
            : f.patch,
      }));

    // Gate 1: Diff existence & sensitive file check
    if (touchedPaths.length === 0) {
      const deferredCount = await ingestDeferredFindings();
      await cleanupDiscard();
      await this.releaseClaimedFindings(run.id, '沙箱巡检未产生代码变更').catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'clean_noop',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReportJson: sanitizePgValue({
            ...prevGateReport,
            gate1Diff: { passed: true, noop: true },
            discoveredFindingsCount: deferredCount,
            ...(aiSummary ? { aiSummary } : {}),
          }) as Record<string, unknown>,
          summary:
            deferredCount > 0
              ? `本轮未修改代码，但顺带发现 ${deferredCount} 项待优化问题已入池`
              : '本轮隔离巡检未产生代码变更（仓库健康或无需修改），已自动清理沙箱',
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

    const sensitiveTouched = touchedPaths.filter(isSensitiveFilePath);
    const gate1Passed = sensitiveTouched.length === 0;

    // Gate 2: Declarative Invariants, Visible-UI Production Touch Guard, protect-tests & Secret Hygiene
    const productionUiFiles = touchedPaths.filter(isProductionFrontendUiPath);
    const uiVisibilityCheck = isVisibleUiTrack
      ? {
          required: true,
          passed: productionUiFiles.length > 0,
          productionUiFiles,
        }
      : {
          required: false,
          passed: true,
          productionUiFiles,
        };
    const legacyAppliedDeclarative = await this.loadAppliedDeclarativeLearnings(run.projectId);
    const legacyGate2Res = evaluateGate2Invariants({
      diffFiles,
      touchedPaths,
      coChangePairs: cfg.invariants.coChangePairs,
      forbiddenPatterns: cfg.invariants.forbiddenPatterns,
      needsVisibleUiGuard: isVisibleUiTrack,
      productionUiFiles,
      isTestFn: isTestFilePath,
      appliedLearnings: legacyAppliedDeclarative,
      enableProtectTests: true,
    });
    const invariantViolations = legacyGate2Res.violations;
    const gate2Passed = legacyGate2Res.passed;

    // Gate 3: Patch complexity & budget gate (compare net additions against maxNetAdditions; scales for Mega-Batch)
    const legacyMegaBatch =
      prevGateReport.megaBatch &&
      typeof prevGateReport.megaBatch === 'object' &&
      (prevGateReport.megaBatch as { enabled?: unknown }).enabled === true
        ? (prevGateReport.megaBatch as MegaBatchContext)
        : null;
    const legacyBudget = computeMegaBatchDiffBudget(cfg.invariants.budget, legacyMegaBatch);
    const maxFiles = legacyBudget.maxTouchedFiles;
    const maxAdds = legacyBudget.maxNetAdditions;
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
            excerpt: ok
              ? String(res.output || '').slice(-320)
              : extractDiagnosticFailureExcerpt(String(res.output || ''), 1100),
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
      ...prevGateReport,
      runKind: 'sandbox_repair',
      isVisibleUiTrack,
      claimedFindingIds,
      uiVisibilityCheck,
      diffSnapshot,
      ...(aiSummary ? { aiSummary } : {}),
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

    // Hard failures: Gate 1 sensitive file, Gate 2 invariant/secret/visible-UI violation, or Gate 4 actual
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
      await this.releaseClaimedFindings(run.id, failReason).catch(() => {});
      await cleanupDiscard();
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          pipelineStage: 'settled',
          touchedFilesCount: touchedPaths.length,
          additions: totalAdditions,
          deletions: totalDeletions,
          gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
          summary: `门禁拦截并已回收沙箱：${failReason}`,
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      await this.updateFeatureNodeOnOutcome({
        projectId: run.projectId,
        nodeKey: run.featureNodeKey,
        runId: run.id,
        outcome: 'failed',
        summary: failReason,
      }).catch(() => {});
      return;
    }

    // All verification gates passed! Capture any overflow findings reported by the agent.
    const deferredCount = await ingestDeferredFindings();
    if (deferredCount > 0) {
      gateReport.discoveredFindingsCount = deferredCount;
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
        const finishRes = await this.withProjectMergeLock(run.projectId, () =>
          this.taskService!.finishTask(
            candidateTask,
            'merge',
            commitMsg,
            'system:project-optimizer',
          ),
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
        const resolvedIds = await this.resolveClaimedFindings(
          run.id,
          mergedSha,
          touchedPaths,
          collectExplicitResolvedFindingIds(gateReport),
        ).catch(() => []);
        if (resolvedIds.length > 0) {
          gateReport.resolvedFindingIds = resolvedIds;
        }
        const summaryText = aiSummary
          ? `四重门禁全绿已自动合入（${touchedPaths.length} 个文件，+${totalAdditions}/-${totalDeletions}）：${aiSummary.slice(0, 150)}`
          : `四重组合门禁全绿，已自动合入主分支（${touchedPaths.length} 个文件，+${totalAdditions}/-${totalDeletions}）`;
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'auto_merged',
            pipelineStage: 'settled',
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
            summary: summaryText,
            mergedCommitSha: mergedSha,
            completedAt: new Date(),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'merged',
          summary: summaryText,
        }).catch(() => {});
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
        pipelineStage: 'settled',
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
    await this.updateFeatureNodeOnOutcome({
      projectId: run.projectId,
      nodeKey: run.featureNodeKey,
      runId: run.id,
      outcome: 'review_ready',
      summary: aiSummary || holdReason,
    }).catch(() => {});
  }

  private compactAssistantExcerpt(rawFull: string): string | null {
    const cleaned = stripStructuredFindingsTags(rawFull);
    if (!cleaned) return null;
    const compact = cleaned
      .replace(/^#{1,6}\s*/gm, '')
      .replace(/\*\*/g, '')
      .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '$1')
      .replace(/\n{2,}/g, ' · ')
      .replace(/\n/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!compact) return null;
    return compact.length > 360 ? `${compact.slice(0, 359)}…` : compact;
  }

  private async extractSessionFullAssistantText(
    taskId: string,
    sessionId?: string | null,
  ): Promise<string> {
    const MAX_MESSAGE_ROWS = 8_000;
    const MAX_OUTPUT_CHARS = 128_000;
    const baseScope = sessionId
      ? and(eq(hostEvents.taskId, taskId), eq(hostEvents.sessionId, sessionId))
      : eq(hostEvents.taskId, taskId);

    const assembleAfterLastUser = (
      orderedRows: ReadonlyArray<{ payloadJson: unknown }>,
    ): string => {
      let lastUserIdx = -1;
      for (let i = 0; i < orderedRows.length; i++) {
        const p =
          orderedRows[i]?.payloadJson && typeof orderedRows[i]!.payloadJson === 'object'
            ? (orderedRows[i]!.payloadJson as Record<string, unknown>)
            : null;
        if (p?.role === 'user') lastUserIdx = i;
      }
      const chunks: string[] = [];
      let prevWasDelta = false;
      for (let i = lastUserIdx + 1; i < orderedRows.length; i++) {
        const p =
          orderedRows[i]?.payloadJson && typeof orderedRows[i]!.payloadJson === 'object'
            ? (orderedRows[i]!.payloadJson as Record<string, unknown>)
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

    // Step 1: Locate the latest tool boundary (tool_call / tool_result) with a 1-row index lookup.
    const [lastToolRow] = await this.db
      .select({ seq: hostEvents.seq })
      .from(hostEvents)
      .where(and(baseScope, inArray(hostEvents.eventType, ['tool_call', 'tool_result'])))
      .orderBy(desc(hostEvents.seq))
      .limit(1);
    const lastToolSeq = lastToolRow?.seq ?? null;

    // Step 2: Fast-path post-tool messages in tail-preserving descending order (handles up to 8,000 single-token deltas!).
    let postToolRaw = '';
    if (lastToolSeq !== null) {
      const postToolRowsDesc = await this.db
        .select({ payloadJson: hostEvents.payloadJson })
        .from(hostEvents)
        .where(
          and(
            baseScope,
            eq(hostEvents.eventType, 'message'),
            gt(hostEvents.seq, lastToolSeq),
          ),
        )
        .orderBy(desc(hostEvents.seq))
        .limit(MAX_MESSAGE_ROWS);
      postToolRaw = assembleAfterLastUser([...postToolRowsDesc].reverse());
      if (postToolRaw && containsAnyMultiAgentTag(postToolRaw)) {
        return postToolRaw.length > MAX_OUTPUT_CHARS
          ? postToolRaw.slice(-MAX_OUTPUT_CHARS)
          : postToolRaw;
      }
    }

    // Step 3: Full-turn message fetch (no tool calls, or structured tag appeared before the final tool call).
    const recentMsgRows = await this.db
      .select({ payloadJson: hostEvents.payloadJson })
      .from(hostEvents)
      .where(and(baseScope, eq(hostEvents.eventType, 'message')))
      .orderBy(desc(hostEvents.seq))
      .limit(MAX_MESSAGE_ROWS);
    if (recentMsgRows.length === 0) {
      return postToolRaw.length > MAX_OUTPUT_CHARS
        ? postToolRaw.slice(-MAX_OUTPUT_CHARS)
        : postToolRaw;
    }
    const orderedAll = [...recentMsgRows].reverse();
    const fullTurnRaw = assembleAfterLastUser(orderedAll);
    const chosen =
      postToolRaw &&
      (containsAnyMultiAgentTag(postToolRaw) || !containsAnyMultiAgentTag(fullTurnRaw))
        ? postToolRaw
        : fullTurnRaw || postToolRaw;
    return chosen.length > MAX_OUTPUT_CHARS ? chosen.slice(-MAX_OUTPUT_CHARS) : chosen;
  }

  private async extractSessionAssistantExcerpt(
    taskId: string,
    sessionId?: string | null,
  ): Promise<string | null> {
    const raw = await this.extractSessionFullAssistantText(taskId, sessionId);
    return this.compactAssistantExcerpt(raw);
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
    const stagesSummary =
      Array.isArray(run.stagesJson) && run.stagesJson.length > 0
        ? (run.stagesJson as OptimizationStageRecord[])
            .map((s) => `${s.role}:${s.verdict || s.status}`)
            .join(' → ')
        : '';
    const commandLines = [
      `沙箱分支：${run.branchName || '(isolated worktree)'} · 改动 ${touchedPaths.length} 个文件 (+${totalAdditions}/-${totalDeletions})`,
      ...(run.featureNodeTitle ? [`功能节点：${run.featureNodeTitle} (${run.featureNodeKey || ''})`] : []),
      ...(stagesSummary ? [`6 角色回执：${stagesSummary}`] : []),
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

  private readDiffSnapshotFromGateReport(
    gateReportJson: unknown,
  ): Array<{ path: string; status?: string; additions: number; deletions: number; patch: string }> {
    const report =
      gateReportJson && typeof gateReportJson === 'object'
        ? (gateReportJson as Record<string, unknown>)
        : {};
    if (!Array.isArray(report.diffSnapshot)) return [];
    return (report.diffSnapshot as unknown[])
      .map((entry) => {
        const rec = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
        const p = String(rec.path ?? '').trim().replace(/\\/g, '/');
        if (!p) return null;
        return {
          path: p,
          ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
          additions: Number(rec.additions ?? 0),
          deletions: Number(rec.deletions ?? 0),
          patch: typeof rec.patch === 'string' ? rec.patch : '',
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }

  private async fetchMergedCommitDiffViaHost(
    run: ProjectOptimizationRunRow,
    sha: string,
  ): Promise<ProjectOptimizationRunDiffView | null> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, run.projectId))
      .limit(1);
    if (!project) return null;

    const repoKey = canonicalProjectRepoKey(project);
    const allProjects = await this.db.select().from(projects).orderBy(asc(projects.createdAt));
    const candidateRepos: Array<{ hostId: string; repoPath: string }> = [];
    const seenHosts = new Set<string>();
    const pushCandidate = (hostId: string | null | undefined, repoPath: string | null | undefined) => {
      if (!hostId || !repoPath || seenHosts.has(hostId)) return;
      if (!this.hub.isHostOnline(hostId)) return;
      if (!this.hub.hasHostCapability(hostId, 'git.worktree.verify')) return;
      seenHosts.add(hostId);
      candidateRepos.push({ hostId, repoPath });
    };

    if (run.hostId) {
      const runHostProj = allProjects.find(
        (p) =>
          p.hostId === run.hostId &&
          !p.id.startsWith('proj_chat_') &&
          !/[\\/]\.cc-worktrees(?:[\\/]|$)/i.test(p.repoPath) &&
          canonicalProjectRepoKey(p) === repoKey,
      );
      if (runHostProj) pushCandidate(runHostProj.hostId, runHostProj.repoPath);
    }
    pushCandidate(project.hostId, project.repoPath);
    for (const p of allProjects) {
      if (p.id.startsWith('proj_chat_') || /[\\/]\.cc-worktrees(?:[\\/]|$)/i.test(p.repoPath)) {
        continue;
      }
      if (canonicalProjectRepoKey(p) === repoKey) {
        pushCandidate(p.hostId, p.repoPath);
      }
    }

    if (candidateRepos.length === 0) {
      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions: run.additions ?? 0,
        totalDeletions: run.deletions ?? 0,
        cleaned: true,
        offlineHost: true,
        files: [],
      };
    }

    for (const target of candidateRepos) {
      const numstatRes = await this.hub
        .requestHost<{ ok?: boolean; output?: string }>(
          target.hostId,
          createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
            worktreePath: target.repoPath,
            command: `git log -n 1 -m --first-parent --numstat --format= ${sha}`,
            safeCommands: ['git log'],
            timeoutSeconds: 20,
          }),
          25_000,
        )
        .catch(() => null);
      if (!numstatRes?.ok) continue;

      const numstatFiles = parseGitNumstatOutput(String(numstatRes.output || ''));
      const fullPatchRes = await this.hub
        .requestHost<{ ok?: boolean; output?: string }>(
          target.hostId,
          createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
            worktreePath: target.repoPath,
            command: `git log -n 1 -m --first-parent -p --no-color --format= -U3 ${sha}`,
            safeCommands: ['git log'],
            timeoutSeconds: 25,
          }),
          30_000,
        )
        .catch(() => null);

      const rawFullPatch = String(fullPatchRes?.output || '');
      const wasHeadTruncated = rawFullPatch.startsWith('…(truncated head)');
      const patchByPath = parseGitUnifiedDiffOutput(rawFullPatch);

      const targetList =
        numstatFiles.length > 0
          ? numstatFiles
          : Array.from(patchByPath.entries()).map(([p, v]) => ({
              path: p,
              additions: v.additions,
              deletions: v.deletions,
            }));

      // If `cc-host` truncated head (>12KB), fetch per-file patches for missing files (capped at 12)
      const missingPaths = targetList
        .slice(0, 12)
        .map((f) => f.path)
        .filter((p) => {
          const parsed = patchByPath.get(p);
          return !parsed || !parsed.patch || (wasHeadTruncated && !parsed.patch.includes('diff --git '));
        });

      for (let i = 0; i < missingPaths.length; i += 3) {
        const batch = missingPaths.slice(i, i + 3);
        await Promise.all(
          batch.map(async (relPath) => {
            const safePath = sanitizeRepoRelativePath(relPath);
            if (!safePath) return;
            const fileRes = await this.hub
              .requestHost<{ ok?: boolean; output?: string }>(
                target.hostId,
                createWSFrame<WorktreeVerifyCommand>('git.worktree.verify', {
                  worktreePath: target.repoPath,
                  command: `git log -n 1 -m --first-parent -p --no-color --format= -U3 ${sha} -- ${safePath}`,
                  safeCommands: ['git log'],
                  timeoutSeconds: 20,
                }),
                25_000,
              )
              .catch(() => null);
            if (fileRes?.ok && typeof fileRes.output === 'string' && fileRes.output.trim()) {
              const singleMap = parseGitUnifiedDiffOutput(fileRes.output);
              const hit = singleMap.get(relPath) ?? Array.from(singleMap.values())[0];
              if (hit) {
                patchByPath.set(relPath, hit);
              }
            }
          }),
        );
      }

      const files = targetList.slice(0, 20).map((entry) => {
        const parsed = patchByPath.get(entry.path);
        const rawPatch = parsed?.patch || '';
        return {
          path: entry.path,
          ...(parsed?.status ? { status: parsed.status } : {}),
          additions: entry.additions || parsed?.additions || 0,
          deletions: entry.deletions || parsed?.deletions || 0,
          patch:
            rawPatch.length > 3600
              ? `${rawPatch.slice(0, 3600)}\n… (已截断超出预览上限)`
              : rawPatch,
        };
      });

      if (files.length === 0) continue;

      const totalAdditions =
        run.additions || files.reduce((acc, f) => acc + f.additions, 0);
      const totalDeletions =
        run.deletions || files.reduce((acc, f) => acc + f.deletions, 0);

      // Cache back into gateReportJson.diffSnapshot so subsequent opens are instant & offline-safe
      const prevReport =
        run.gateReportJson && typeof run.gateReportJson === 'object'
          ? (run.gateReportJson as Record<string, unknown>)
          : {};
      await this.db
        .update(projectOptimizationRuns)
        .set({
          gateReportJson: sanitizePgValue({
            ...prevReport,
            diffSnapshot: files.slice(0, 16),
          }) as Record<string, unknown>,
        })
        .where(eq(projectOptimizationRuns.id, run.id))
        .catch(() => {});

      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions,
        totalDeletions,
        cleaned: false,
        source: 'commit',
        files,
      };
    }

    return null;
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

    // Tier 1: Live worktree diff while active or review_ready
    if (!cleanedStatuses.has(run.status) && run.candidateTaskId && this.taskService) {
      const [candidateTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, run.candidateTaskId))
        .limit(1);
      if (candidateTask) {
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
            source: 'worktree',
            files,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/no such file|does not exist|not a git repository|enoent|removed/i.test(msg)) {
            throw err;
          }
          // Worktree already cleaned -> fall through to Tier 2 / Tier 3!
        }
      }
    }

    // Tier 2: Persisted offline-capable `gateReportJson.diffSnapshot`
    const snapshotFiles = this.readDiffSnapshotFromGateReport(run.gateReportJson);
    if (snapshotFiles.length > 0) {
      return {
        runId: run.id,
        projectId: run.projectId,
        branchName: run.branchName ?? null,
        status: run.status,
        totalAdditions: run.additions ?? snapshotFiles.reduce((s, f) => s + f.additions, 0),
        totalDeletions: run.deletions ?? snapshotFiles.reduce((s, f) => s + f.deletions, 0),
        cleaned: false,
        source: 'snapshot',
        files: snapshotFiles,
      };
    }

    // Tier 3: Live Host `git log -n 1` commit diff fallback for historical merged runs
    const sha = (run.mergedCommitSha ?? '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(sha)) {
      const commitDiff = await this.fetchMergedCommitDiffViaHost(run, sha).catch(() => null);
      if (commitDiff) return commitDiff;
    }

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
    opts?: {
      note?: string;
      fromApprovalId?: string;
      skipDrainResume?: boolean;
      isBatchCleanup?: boolean;
    },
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

  /**
   * Valve 4: Batch-discard all stale `review_ready` proposals for a project cleanly:
   * discards throwaway worktrees, syncs linked approvals, releases claimed findings back to `open`
   * without poisoning `failureBlacklistJson` or permanently dismissing findings, and kicks active
   * drain once after the batch completes.
   */
  async batchDiscardPendingReviewRuns(
    projectId: string,
    opts: {
      actor: string;
      note?: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    discardedCount: number;
    failedCount: number;
    discardedRunIds: string[];
    failed: Array<{ runId: string; error: string }>;
    message: string;
  }> {
    const [project] = await this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.id.startsWith('proj_chat_')) {
      throw new Error('Target project not found');
    }

    const pendingRows = await this.db
      .select({ id: projectOptimizationRuns.id })
      .from(projectOptimizationRuns)
      .where(
        and(
          eq(projectOptimizationRuns.projectId, projectId),
          eq(projectOptimizationRuns.status, 'review_ready'),
        ),
      )
      .orderBy(asc(projectOptimizationRuns.createdAt));

    if (pendingRows.length === 0) {
      return {
        discardedCount: 0,
        failedCount: 0,
        discardedRunIds: [],
        failed: [],
        message: '当前没有待人工确认的自优化提案需要清理',
      };
    }

    const discardedRunIds: string[] = [];
    const failed: Array<{ runId: string; error: string }> = [];
    const cleanupNote = opts.note?.trim() || '批量清理历史待确认提案并释放问题池';

    for (const row of pendingRows) {
      try {
        await this.disposeOptimizationRun(
          row.id,
          'discard',
          opts.actor,
          opts.ip,
          opts.userAgent,
          {
            note: cleanupNote,
            skipDrainResume: true,
            isBatchCleanup: true,
          },
        );
        discardedRunIds.push(row.id);
      } catch (err) {
        failed.push({
          runId: row.id,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      }
    }

    const drainStateAfter = await this.readDrainState(projectId).catch(() => null);
    if (drainStateAfter?.active && discardedRunIds.length > 0) {
      this.scheduleDrainKick(
        projectId,
        'post_batch_discard',
        process.env.VITEST ? 120 : 1_500,
      );
    }

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'learning.optimization_runs.batch_discarded',
      targetType: 'project',
      targetId: projectId,
      detail: {
        discardedCount: discardedRunIds.length,
        failedCount: failed.length,
        note: cleanupNote,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    }).catch(() => {});

    const message =
      failed.length === 0
        ? `已批量清空 ${discardedRunIds.length} 项待确认提案，回收对应隔离沙箱并释放关联待修问题`
        : `已批量清空 ${discardedRunIds.length} 项待确认提案，${failed.length} 项清理失败（${failed[0]?.error ?? ''}）`;

    return {
      discardedCount: discardedRunIds.length,
      failedCount: failed.length,
      discardedRunIds,
      failed,
      message,
    };
  }

  private async disposeOptimizationRunInner(
    runId: string,
    action: 'merge' | 'discard',
    actor: string,
    ip?: string,
    userAgent?: string,
    opts?: {
      note?: string;
      fromApprovalId?: string;
      skipDrainResume?: boolean;
      isBatchCleanup?: boolean;
    },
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

    const trimmedNote = opts?.note?.trim() || '';
    let candidateTask: TaskRow | null = null;
    if (run.candidateTaskId) {
      const [foundTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, run.candidateTaskId))
        .limit(1);
      candidateTask = foundTask ?? null;
    }

    if (action === 'merge') {
      if (!candidateTask || !this.taskService) {
        throw new Error(
          !run.candidateTaskId || !candidateTask
            ? 'Optimization run candidate task no longer exists'
            : 'Optimization run has no active worktree task to dispose',
        );
      }
      const report = run.gateReportJson as { gate1Diff?: { infraError?: boolean } } | null;
      if (report?.gate1Diff?.infraError) {
        throw new Error('沙箱 Diff 尚未核验，禁止合入');
      }
      const mergeTask = candidateTask;
      const taskService = this.taskService;
      try {
        await this.releaseCandidateSessions(mergeTask, 'optimizer_manual_merge');
        const res = await this.withProjectMergeLock(run.projectId, () =>
          taskService.finishTask(
            mergeTask,
            'merge',
            `chore(self-optimize): apply verified optimization [${run.auditDimension}]`,
            actor,
            ip,
            userAgent,
          ),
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
        const prevReport =
          run.gateReportJson && typeof run.gateReportJson === 'object'
            ? (run.gateReportJson as Record<string, unknown>)
            : {};
        const verifiedMeta =
          prevReport.verifiedDiffMeta && typeof prevReport.verifiedDiffMeta === 'object'
            ? (prevReport.verifiedDiffMeta as { touchedPaths?: unknown })
            : null;
        const gate1Obj =
          prevReport.gate1Diff && typeof prevReport.gate1Diff === 'object'
            ? (prevReport.gate1Diff as { touchedFiles?: unknown })
            : null;
        const mergedTouched = Array.isArray(verifiedMeta?.touchedPaths)
          ? (verifiedMeta!.touchedPaths as unknown[]).filter((x): x is string => typeof x === 'string')
          : Array.isArray(gate1Obj?.touchedFiles)
            ? (gate1Obj!.touchedFiles as unknown[]).filter((x): x is string => typeof x === 'string')
            : undefined;
        const resolvedIds = await this.resolveClaimedFindings(
          run.id,
          mergedSha,
          mergedTouched,
          collectExplicitResolvedFindingIds(prevReport),
        ).catch(() => []);
        const cleanAi =
          typeof prevReport.aiSummary === 'string'
            ? stripStructuredFindingsTags(prevReport.aiSummary)
            : '';
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'merged_manual',
            mergedCommitSha: mergedSha,
            gateReportJson: sanitizePgValue(
              stripEphemeralGateFields({
                ...prevReport,
                ...(resolvedIds.length > 0 ? { resolvedFindingIds: resolvedIds } : {}),
                manualMergedAt: new Date().toISOString(),
              }),
            ) as Record<string, unknown>,
            summary: cleanAi
              ? `已由 ${actor} 人工确认合入主分支：${cleanAi.slice(0, 150)}`
              : `已由 ${actor} 人工确认并合入主分支`,
            ...(run.completedAt ? {} : { completedAt: new Date() }),
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        const planSpecObj =
          prevReport.planSpec && typeof prevReport.planSpec === 'object'
            ? (prevReport.planSpec as { changeKind?: OptimizationChangeKind })
            : null;
        await this.updateFeatureNodeOnOutcome({
          projectId: run.projectId,
          nodeKey: run.featureNodeKey,
          runId: run.id,
          outcome: 'merged',
          changeKind: planSpecObj?.changeKind ?? null,
          summary: cleanAi || `已由 ${actor} 人工确认合入主分支`,
        }).catch(() => {});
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
      // Discard must always release claimed findings and converge run state, even when the
      // candidate task was already recycled/deleted before cleanup.
      if (candidateTask) {
        await this.releaseCandidateSessions(candidateTask, 'optimizer_manual_discard');
        if (this.taskService) {
          await this.taskService
            .finishTask(candidateTask, 'discard', undefined, actor, ip, userAgent)
            .catch(() => {});
        }
      } else if (run.candidateTaskId) {
        await this.releaseCandidateSessions(
          { id: run.candidateTaskId, hostId: run.hostId || '' },
          'optimizer_manual_discard',
        ).catch(() => {});
      }

      if (trimmedNote && !opts?.isBatchCleanup) {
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
          const signalTaskId = candidateTask?.id ?? run.candidateTaskId ?? null;
          const signalHostId = run.hostId || candidateTask?.hostId || '';
          if (signalTaskId && signalHostId) {
            void this.bridge
              .ingestRejectionSignal?.({
                hostId: signalHostId,
                taskId: signalTaskId,
                sessionId: run.sessionId ?? null,
                harness: run.harness || candidateTask?.harness || 'codex',
                text: `人工驳回自优化合入提案（${run.auditDimension}）：${trimmedNote}`,
              })
              .catch(() => {});
          }
        }
      }

      await this.releaseClaimedFindings(
        run.id,
        opts?.isBatchCleanup
          ? `批量清理待确认提案：${trimmedNote || '已释放回待修池'}`
          : trimmedNote
            ? `人工驳回：${trimmedNote}`
            : '用户丢弃沙箱，问题已释放回待修池',
        opts?.isBatchCleanup
          ? { markDismissed: false, decrementAttemptCount: true }
          : Boolean(trimmedNote),
      ).catch(() => {});

      const prevDiscardReport =
        run.gateReportJson && typeof run.gateReportJson === 'object'
          ? (run.gateReportJson as Record<string, unknown>)
          : {};
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'discarded',
          pipelineStage: 'settled',
          gateReportJson: sanitizePgValue(
            stripEphemeralGateFields({
              ...prevDiscardReport,
              manualDiscardedAt: new Date().toISOString(),
            }),
          ) as Record<string, unknown>,
          summary: trimmedNote
            ? `已由 ${actor} 驳回并清理隔离沙箱：${trimmedNote.slice(0, 140)}`
            : `已由 ${actor} 丢弃并清理隔离沙箱`,
          ...(run.completedAt ? {} : { completedAt: new Date() }),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      await this.updateFeatureNodeOnOutcome({
        projectId: run.projectId,
        nodeKey: run.featureNodeKey,
        runId: run.id,
        outcome: 'failed',
        summary: trimmedNote ? `人工驳回：${trimmedNote}` : '用户丢弃沙箱',
      }).catch(() => {});
    }

    if (!opts?.fromApprovalId) {
      await this.syncLinkedReviewApprovals(run, action, trimmedNote || undefined).catch(() => {});
    }

    await Promise.resolve(this.bridge.onOptimizationRunUpdated?.(run.id)).catch(() => {});

    // If Butler auto-drain is active (e.g. paused on review_backlog_cap), resume automatically after human review disposal
    if (!opts?.skipDrainResume) {
      const drainStateAfterDispose = await this.readDrainState(run.projectId).catch(() => null);
      if (drainStateAfterDispose?.active) {
        if (action === 'merge') {
          const [latestRunRow] = await this.db
            .select({ gateReportJson: projectOptimizationRuns.gateReportJson })
            .from(projectOptimizationRuns)
            .where(eq(projectOptimizationRuns.id, run.id))
            .limit(1);
          const rep =
            latestRunRow?.gateReportJson && typeof latestRunRow.gateReportJson === 'object'
              ? (latestRunRow.gateReportJson as Record<string, unknown>)
              : {};
          const mergedResolvedCount = Array.isArray(rep.resolvedFindingIds)
            ? rep.resolvedFindingIds.length
            : 0;
          if (mergedResolvedCount > 0) {
            await this.writeDrainState(run.projectId, {
              ...drainStateAfterDispose,
              resolvedCount: drainStateAfterDispose.resolvedCount + mergedResolvedCount,
              lastEventAt: new Date().toISOString(),
            }).catch(() => {});
          }
        }
        this.scheduleDrainKick(
          run.projectId,
          'post_dispose',
          process.env.VITEST ? 120 : 1_500,
        );
      }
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
      sources: ProjectRow[];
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
      if (!projRow) continue;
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
        matched.sources.push(projRow);
        for (const t of tokens) matched.tokens.add(t);
      } else {
        clusters.push({
          members: [item],
          sources: [projRow],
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
      const repoKeys = independentLearningSources(cl.sources);
      if (repoKeys.size < 2) continue;
      const rep = cl.members[0]!;
      const promotedSlug = `promoted-${cl.slugStem}`.slice(0, 72);
      if (existingGlobalSlugs.has(promotedSlug) || existingGlobalSlugs.has(cl.slugStem)) continue;
      if (existingGlobalTokens.some((gt) => computeJaccardSimilarity(cl.tokens, gt) >= 0.58)) {
        continue;
      }

      const sourceProjectNames = Array.from(repoKeys.values());
      const cleanTitle = stripProjectPaths(rep.title);
      const cleanProblem = stripProjectPaths(rep.problemSummary || `在多个项目（${sourceProjectNames.join(' / ')}）中重复出现的同类问题`);
      const cleanRoot = stripProjectPaths(rep.rootCause || '跨项目复现的通用工程/边界模式');
      const cleanFix = stripProjectPaths(rep.fixSummary || rep.title);
      const isSkill = rep.kind === 'skill';
      const bodyLines = [
        `# ${isSkill ? '跨项目晋升技能' : '跨项目晋升护栏'}：${cleanTitle}`,
        '',
        `- **来源项目验证**：${sourceProjectNames.join('、')}（共 ${repoKeys.size} 个独立项目实证有效）`,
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

// Shared with approval of historical opt-6role-<Chinese slug> proposals. Keep
// the old normalized key when representable, but never hash a truncated prefix.
export function evolverRuleSlug(title: string): string {
  const stem = title.toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-|-$/g, '');
  const seed = stem && stem.length <= 48 ? 'opt-6role-' + stem : title;
  return 'opt-6role-' + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 20);
}

interface RepoIdentity {
  id: string;
  name?: string | null;
  repoPath?: string | null;
  githubRepo?: string | null;
}

function githubIdentity(project: RepoIdentity): string | null {
  const repo = (project.githubRepo ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//, '')
    .replace(/^(?:ssh:\/\/)?git@github\.com[:/]/, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/, '');
  return /^[a-z0-9-]+\/[a-z0-9._-]+$/.test(repo) ? repo : null;
}

function repoAlias(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.git$/, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function localRepoAliases(project: RepoIdentity): string[] {
  const path = (project.repoPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return [repoAlias(project.name ?? ''), repoAlias(path.slice(path.lastIndexOf('/') + 1))].filter(Boolean);
}

// Keep host routing owner-qualified. A local alias is evidence for deduplication only,
// never authorization to execute on a different owner's checkout.
export function canonicalProjectRepoKey(project: RepoIdentity): string {
  const github = githubIdentity(project);
  if (github) return 'gh:' + github;
  const [alias] = localRepoAliases(project);
  return alias ? 'repo:' + alias : 'proj:' + project.id;
}

export function independentLearningSources(sources: readonly RepoIdentity[]): Map<string, string> {
  const repos = new Map<string, string>();
  const knownAliases = new Set<string>();
  const localGroups: Set<string>[] = [];
  for (const source of sources) {
    const remote = githubIdentity(source);
    const aliases = localRepoAliases(source);
    if (remote) {
      repos.set('gh:' + remote, remote);
      knownAliases.add(repoAlias(remote.split('/')[1]!));
      for (const alias of aliases) knownAliases.add(alias);
    } else if (aliases.length) {
      // A renamed local registration can connect two aliases, in either input order.
      const group = new Set(aliases);
      for (let i = localGroups.length - 1; i >= 0; i--) {
        const existing = localGroups[i]!;
        if (!aliases.some((alias) => existing.has(alias))) continue;
        for (const alias of existing) group.add(alias);
        localGroups.splice(i, 1);
      }
      localGroups.push(group);
    }
  }
  for (const group of localGroups) {
    const aliases = [...group].sort();
    if (aliases.some((alias) => knownAliases.has(alias))) continue;
    const alias = aliases[0]!;
    repos.set('repo:' + alias, alias);
  }
  return repos;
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
