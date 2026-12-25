import crypto from 'node:crypto';
import {
  createWSFrame,
  HARNESS_KINDS,
  type HarnessKind,
  type WorktreeCreateCommand,
  type WorktreeReadFileCommand,
  type WorktreeVerifyCommand,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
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
  projectOptimizationFindings,
  projectOptimizationRuns,
  sessions,
  tasks,
  type ApprovalRow,
  type ExecutorFallbackSlot,
  type ProjectOptimizationConfigRow,
  type ProjectOptimizationFindingRow,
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
export const PROJECT_DISCOVERY_ROLE = 'project_discovery_scanner';
export const BROAD_DISCOVERY_DIMENSION = 'global-broad-discovery';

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
  resolved: number;
  dismissed: number;
  openBySurface: Record<OptimizationFindingSurface, number>;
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
  return raw
    .replace(/<OPTIMIZATION_FINDINGS_JSON>[\s\S]*?(?:<\/OPTIMIZATION_FINDINGS_JSON>|$)/gi, '')
    .replace(/<DEFERRED_FINDINGS_JSON>[\s\S]*?(?:<\/DEFERRED_FINDINGS_JSON>|$)/gi, '')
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

export function extractStructuredFindingsFromText(
  rawText: string,
  tagName: 'OPTIMIZATION_FINDINGS_JSON' | 'DEFERRED_FINDINGS_JSON',
  defaultDimension = 'detail-and-boundary-completeness',
): ParsedOptimizationFindingInput[] {
  if (!rawText) return [];
  const openTag = `<${tagName}>`;
  const closeTag = `</${tagName}>`;
  const openIdx = rawText.toUpperCase().indexOf(openTag.toUpperCase());
  if (openIdx < 0) return [];
  const bodyStart = openIdx + openTag.length;
  const closeIdx = rawText.toUpperCase().indexOf(closeTag.toUpperCase(), bodyStart);
  let jsonBody = (closeIdx >= 0 ? rawText.slice(bodyStart, closeIdx) : rawText.slice(bodyStart)).trim();
  const fenceMatch = jsonBody.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    jsonBody = fenceMatch[1].trim();
  }
  const arrStart = jsonBody.indexOf('[');
  const arrEnd = jsonBody.lastIndexOf(']');
  if (arrStart < 0 || arrEnd <= arrStart) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBody.slice(arrStart, arrEnd + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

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
  return out;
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
): ProjectOptimizationFindingsSummary {
  const openBySurface: Record<OptimizationFindingSurface, number> = {
    ui_ux: 0,
    cloud: 0,
    host: 0,
    tests: 0,
    boundary: 0,
  };
  let open = 0;
  let inProgress = 0;
  let resolved = 0;
  let dismissed = 0;
  for (const f of items) {
    if (f.status === 'open') {
      open++;
      openBySurface[f.surface] = (openBySurface[f.surface] ?? 0) + 1;
    } else if (f.status === 'in_progress') {
      inProgress++;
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
    resolved,
    dismissed,
    openBySurface,
  };
}

export function serializeProjectOptimizationRun(
  row: ProjectOptimizationRunRow,
  pendingToolApproval: PendingSandboxToolApproval | null = null,
): ProjectOptimizationRunView {
  const gateReport =
    row.gateReportJson && typeof row.gateReportJson === 'object'
      ? (row.gateReportJson as Record<string, unknown>)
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
  { prefix: 'apps/web/src/features/automations/', suites: ['src/features/workbench/WatchdogAndScheduleUI.test.tsx', 'src/features/workbench/InteractionBoundaries.test.tsx'] },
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
      uiDisposalPolicy:
        row.uiDisposalPolicy === 'auto_merge_low_risk' ? 'auto_merge_low_risk' : 'review_card',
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
      uiDisposalPolicy?: ProjectDisposalPolicy;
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
          uiDisposalPolicy: opts?.uiDisposalPolicy ?? 'review_card',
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
          ...(opts?.uiDisposalPolicy ? { uiDisposalPolicy: opts.uiDisposalPolicy } : {}),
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
   * while rescuing completed (`idle` / `released` / `completed`) turns into the 4-Gate verifier.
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
        const [candTask] = run.candidateTaskId
          ? await this.db
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, run.candidateTaskId))
              .limit(1)
          : [];
        if (candTask && run.candidateTaskId) {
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
          await this.releaseClaimedFindings(
            run.id,
            '四重门禁验证因服务重启中断，问题已释放回待修池',
          ).catch(() => {});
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
      const [latestTaskSes] = run.candidateTaskId
        ? await this.db
            .select({ id: sessions.id, status: sessions.status })
            .from(sessions)
            .where(eq(sessions.taskId, run.candidateTaskId))
            .orderBy(desc(sessions.startedAt))
            .limit(1)
        : [];
      const [ses] = latestTaskSes
        ? [latestTaskSes]
        : run.sessionId
          ? await this.db
              .select({ id: sessions.id, status: sessions.status })
              .from(sessions)
              .where(eq(sessions.id, run.sessionId))
              .limit(1)
          : [];

      const gateReportObj =
        run.gateReportJson && typeof run.gateReportJson === 'object'
          ? (run.gateReportJson as Record<string, unknown>)
          : {};
      const isDiscoveryRun =
        gateReportObj.runKind === 'broad_discovery' ||
        run.auditDimension === BROAD_DISCOVERY_DIMENSION;

      const sessionSettled =
        ses?.status === 'idle' || ses?.status === 'released' || ses?.status === 'completed';
      if (sessionSettled && run.candidateTaskId) {
        if (!isDiscoveryRun && run.hostId && !this.hub.isHostOnline(run.hostId) && ageMs < 45 * 60_000) {
          continue;
        }
        if (isDiscoveryRun) {
          void this.handleBroadDiscoveryTurnSettled({
            taskId: run.candidateTaskId,
            sessionId: ses!.id,
            status: 'idle',
          }).catch(() => {});
        } else {
          void this.handleProjectOptimizerTurnSettled({
            taskId: run.candidateTaskId,
            sessionId: ses!.id,
            status: 'idle',
          }).catch(() => {});
        }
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

      if (!isDiscoveryRun) {
        await this.releaseClaimedFindings(
          run.id,
          sessionDead
            ? `隔离沙箱会话异常中断（${ses?.status ?? 'missing'}），问题已释放回待修池`
            : '隔离沙箱巡检超时未结束，问题已释放回待修池',
        ).catch(() => {});
      }

      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          summary: isDiscoveryRun
            ? sessionDead
              ? `全仓深度扫描会话异常中断（${ses?.status ?? 'missing'}），已保留既有问题池并释放锁`
              : '全仓深度扫描超时未结束，已保留既有问题池并释放锁'
            : sessionDead
              ? `隔离沙箱会话因宿主机或云端重启中断（${ses?.status ?? 'missing'}），已自动回收并释放巡检锁`
              : '隔离沙箱巡检超时未结束，已自动回收并释放巡检锁',
          gateReportJson: sanitizePgValue({
            ...gateReportObj,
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

  async getConfigAndRuns(projectId: string): Promise<{
    config: ProjectOptimizationConfigView;
    runs: ProjectOptimizationRunView[];
    findings: ProjectOptimizationFindingView[];
    findingsSummary: ProjectOptimizationFindingsSummary;
  }> {
    await this.reconcileStaleRuns(projectId).catch(() => {});
    const [config, runsRaw, findingsRes] = await Promise.all([
      this.ensureConfig(projectId, { provisionResident: false }),
      this.db
        .select()
        .from(projectOptimizationRuns)
        .where(eq(projectOptimizationRuns.projectId, projectId))
        .orderBy(desc(projectOptimizationRuns.createdAt))
        .limit(20),
      this.listFindings(projectId).catch(() => ({
        items: [] as ProjectOptimizationFindingView[],
        summary: summarizeOptimizationFindings([]),
      })),
    ]);
    const pendingToolMap = await this.loadPendingToolApprovalsForRuns(runsRaw).catch(
      () => new Map<string, PendingSandboxToolApproval>(),
    );
    return {
      config,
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
    opts?: { status?: OptimizationFindingStatus | null; surface?: OptimizationFindingSurface | null; limit?: number },
  ): Promise<{
    items: ProjectOptimizationFindingView[];
    summary: ProjectOptimizationFindingsSummary;
  }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) {
      return { items: [], summary: summarizeOptimizationFindings([]) };
    }
    const repoKey = canonicalProjectRepoKey(project);
    const allRows = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.canonicalRepoKey, repoKey))
      .orderBy(desc(projectOptimizationFindings.createdAt))
      .limit(120);

    const sevWeight: Record<string, number> = { high: 0, medium: 1, low: 2 };
    const statusWeight: Record<string, number> = {
      in_progress: 0,
      open: 1,
      resolved: 2,
      dismissed: 3,
    };
    const serializedAll = allRows
      .map(serializeProjectOptimizationFinding)
      .sort((a, b) => {
        const sw = (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9);
        if (sw !== 0) return sw;
        const sv = (sevWeight[a.severity] ?? 9) - (sevWeight[b.severity] ?? 9);
        if (sv !== 0) return sv;
        return b.createdAt.localeCompare(a.createdAt);
      });

    const summary = summarizeOptimizationFindings(serializedAll);
    const filtered = serializedAll.filter((f) => {
      if (opts?.status && f.status !== opts.status) return false;
      if (opts?.surface && f.surface !== opts.surface) return false;
      return true;
    });
    const cap = Math.max(1, Math.min(opts?.limit ?? 80, 120));
    return {
      items: filtered.slice(0, cap),
      summary,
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

    const existingRows = await this.db
      .select()
      .from(projectOptimizationFindings)
      .where(eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey))
      .orderBy(desc(projectOptimizationFindings.updatedAt))
      .limit(200);

    const existingFingerprints = new Set(existingRows.map((r) => r.fingerprint));
    const thirtyDaysAgoMs = Date.now() - 30 * 24 * 3600_000;
    const activeDedupCorpus = existingRows
      .filter((r) => {
        if (r.status === 'open' || r.status === 'in_progress' || r.status === 'dismissed') {
          return true;
        }
        const updMs =
          r.updatedAt instanceof Date ? r.updatedAt.getTime() : Date.parse(String(r.updatedAt));
        return Number.isFinite(updMs) && updMs >= thirtyDaysAgoMs;
      })
      .map((r) => ({
        primaryFile: (Array.isArray(r.filePathsJson) ? String(r.filePathsJson[0] ?? '') : '').toLowerCase(),
        tokens: extractSemanticTokens(`${r.title} ${r.description}`),
      }));

    let insertedCount = 0;
    let skippedDuplicates = 0;
    const insertedIds: string[] = [];
    const now = new Date();

    for (const item of opts.parsed) {
      const primaryFile = (item.filePaths[0] ?? '').toLowerCase();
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
      const itemTokens = extractSemanticTokens(`${item.title} ${item.description}`);
      const isSemanticDup = activeDedupCorpus.some(
        (ex) =>
          ex.primaryFile === primaryFile &&
          computeJaccardSimilarity(itemTokens, ex.tokens) >= 0.62,
      );
      if (isSemanticDup) {
        skippedDuplicates++;
        continue;
      }

      const id = `pof_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await this.db
        .insert(projectOptimizationFindings)
        .values({
          id,
          projectId: opts.projectId,
          canonicalRepoKey: opts.canonicalRepoKey,
          fingerprint: fp,
          auditDimension: item.auditDimension,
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
      activeDedupCorpus.push({ primaryFile, tokens: itemTokens });
      insertedCount++;
      insertedIds.push(id);
      bySurface[item.surface] = (bySurface[item.surface] ?? 0) + 1;
    }

    return { insertedCount, skippedDuplicates, bySurface, insertedIds };
  }

  private async claimFindingsForRun(opts: {
    canonicalRepoKey: string;
    runId: string;
    auditDimensionSlug: string;
    explicitFindingIds?: string[] | null;
  }): Promise<ProjectOptimizationFindingView[]> {
    const now = new Date();
    let candidates: ProjectOptimizationFindingRow[] = [];

    if (opts.explicitFindingIds && opts.explicitFindingIds.length > 0) {
      const rows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey),
            inArray(projectOptimizationFindings.id, opts.explicitFindingIds.slice(0, 4)),
            eq(projectOptimizationFindings.status, 'open'),
          ),
        );
      candidates = rows.slice(0, 3);
    } else {
      const openRows = await this.db
        .select()
        .from(projectOptimizationFindings)
        .where(
          and(
            eq(projectOptimizationFindings.canonicalRepoKey, opts.canonicalRepoKey),
            eq(projectOptimizationFindings.status, 'open'),
          ),
        )
        .orderBy(asc(projectOptimizationFindings.createdAt))
        .limit(50);

      // Anti-poison guard: skip findings that already failed >= 3 unattended gate attempts
      const eligible = openRows.filter((r) => (r.attemptCount ?? 0) < 3);
      const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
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
        candidates = dimMatched
          .filter((r) => r.disposalTrack === lead.disposalTrack)
          .slice(0, 2);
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
          attemptCount: (row.attemptCount ?? 0) + 1,
          updatedAt: now,
        })
        .where(eq(projectOptimizationFindings.id, row.id));
      claimed.push(
        serializeProjectOptimizationFinding({
          ...row,
          status: 'in_progress',
          claimedRunId: opts.runId,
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
  ): Promise<string[]> {
    const claimed = await this.db
      .select({ id: projectOptimizationFindings.id })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.claimedRunId, runId),
          eq(projectOptimizationFindings.status, 'in_progress'),
        ),
      );
    if (claimed.length === 0) return [];
    const ids = claimed.map((c) => c.id);
    await this.db
      .update(projectOptimizationFindings)
      .set({
        status: 'resolved',
        resolvedRunId: runId,
        resolvedCommitSha: mergedCommitSha,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(inArray(projectOptimizationFindings.id, ids));
    return ids;
  }

  private async releaseClaimedFindings(
    runId: string,
    errorReason: string | null,
    markDismissed = false,
  ): Promise<string[]> {
    const claimed = await this.db
      .select({ id: projectOptimizationFindings.id })
      .from(projectOptimizationFindings)
      .where(
        and(
          eq(projectOptimizationFindings.claimedRunId, runId),
          eq(projectOptimizationFindings.status, 'in_progress'),
        ),
      );
    if (claimed.length === 0) return [];
    const ids = claimed.map((c) => c.id);
    await this.db
      .update(projectOptimizationFindings)
      .set({
        status: markDismissed ? 'dismissed' : 'open',
        claimedRunId: null,
        lastError: errorReason ? errorReason.slice(0, 260) : null,
        updatedAt: new Date(),
      })
      .where(inArray(projectOptimizationFindings.id, ids));
    return ids;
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
    let createdTask: TaskRow | null = null;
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
        throw new Error('Target host is currently offline; cannot launch broad discovery scan');
      }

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
      return serializeProjectOptimizationRun(created!);
    } catch (launchErr) {
      if (!createdRunRow && createdTask) {
        await this.releaseCandidateSessions(createdTask, 'discovery_launch_failed');
        if (this.taskService && createdTask.mode === 'worktree') {
          await this.taskService
            .finishTask(createdTask, 'discard', undefined, 'system:project-optimizer')
            .catch(() => {});
        }
        await this.db
          .update(tasks)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(tasks.id, createdTask.id))
          .catch(() => {});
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
    if (this.verifyingRunIds.has(run.id)) return;
    this.verifyingRunIds.add(run.id);
    try {
      const [candTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, info.taskId))
        .limit(1);
      if (candTask) {
        await this.releaseCandidateSessions(candTask, 'discovery_turn_settled');
        if (this.taskService && candTask.mode === 'worktree') {
          await this.taskService
            .finishTask(candTask, 'discard', undefined, 'system:project-optimizer')
            .catch(() => {});
        }
      }

      const [project] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, run.projectId))
        .limit(1);
      const now = new Date();

      if (info.status === 'failed' || !project) {
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'gate_failed',
            summary: '全仓深度扫描会话异常失败，既有问题池未受影响',
            gateReportJson: sanitizePgValue({
              runKind: 'broad_discovery',
              sessionFailed: true,
              discoveredFindingsCount: 0,
            }) as Record<string, unknown>,
            completedAt: now,
          })
          .where(eq(projectOptimizationRuns.id, run.id));
        return;
      }

      const fullText = await this.extractSessionFullAssistantText(
        info.taskId,
        info.sessionId ?? run.sessionId ?? null,
      ).catch(() => '');
      const aiSummary = this.compactAssistantExcerpt(fullText);
      const parsed = extractStructuredFindingsFromText(fullText, 'OPTIMIZATION_FINDINGS_JSON');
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
            : '全仓深度扫描完成：未解析出新的结构化问题条目（既有问题池保持完好）';

      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'clean_noop',
          gateReportJson: sanitizePgValue({
            runKind: 'broad_discovery',
            discoveredFindingsCount: ingested.insertedCount,
            skippedDuplicates: ingested.skippedDuplicates,
            bySurface: ingested.bySurface,
            insertedFindingIds: ingested.insertedIds,
            ...(aiSummary ? { aiSummary } : {}),
          }) as Record<string, unknown>,
          summary,
          completedAt: now,
        })
        .where(eq(projectOptimizationRuns.id, run.id));
    } finally {
      this.verifyingRunIds.delete(run.id);
    }
  }

  /**
   * Module A2-2: Starts an isolated `git worktree` autonomous optimization run for ANY project.
   * Never touches the user's `main_dir` dirty working tree!
   */
  async startIsolatedOptimizationRun(opts: {
    projectId: string;
    auditDimensionSlug?: string | null;
    customFocus?: string | null;
    findingIds?: string[] | null;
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
    const runId = `por_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let claimedFindings: ProjectOptimizationFindingView[] = [];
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
      // If explicit findingIds were chosen by the user, align dimension with the lead finding when unset.
      let explicitDimSlug = opts.auditDimensionSlug ?? null;
      if (!explicitDimSlug && opts.findingIds && opts.findingIds.length > 0) {
        const [leadFinding] = await this.db
          .select({ auditDimension: projectOptimizationFindings.auditDimension })
          .from(projectOptimizationFindings)
          .where(inArray(projectOptimizationFindings.id, opts.findingIds.slice(0, 4)))
          .limit(1);
        if (leadFinding?.auditDimension) {
          explicitDimSlug = leadFinding.auditDimension;
        }
      }
      const chosenDim =
        (explicitDimSlug ? dims.find((d) => d.slug === explicitDimSlug) : undefined) ??
        dims[cfg.rotationCursor % dims.length]!;

      claimedFindings = await this.claimFindingsForRun({
        canonicalRepoKey: repoKey,
        runId,
        auditDimensionSlug: chosenDim.slug,
        explicitFindingIds: opts.findingIds,
      }).catch(() => []);

      const isVisibleUiTrack =
        chosenDim.slug === 'web-visible-ui-ux' ||
        claimedFindings.some((f) => f.disposalTrack === 'ui_review_card');
      const effectiveDisposalPolicy: ProjectDisposalPolicy =
        isVisibleUiTrack && cfg.uiDisposalPolicy === 'review_card'
          ? 'review_card'
          : cfg.disposalPolicy;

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
          disposalPolicy: effectiveDisposalPolicy,
          isVisibleUiTrack,
          claimedFindingIds: claimedFindings.map((f) => f.id),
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
      const claimedLines = claimedFindings.map((f, idx) =>
        [
          `  ${idx + 1}. **[${f.severity.toUpperCase()} · ${f.surface}] ${neutralizeEmbeddedSlashCommands(f.title)}**`,
          `     - 目标文件：${f.filePaths.map((p) => `\`${p}\``).join(', ')}`,
          `     - 问题描述与改动目标：${neutralizeEmbeddedSlashCommands(f.description).slice(0, 320)}`,
          ...(f.evidence ? [`     - 源码实证：${neutralizeEmbeddedSlashCommands(f.evidence).slice(0, 220)}`] : []),
        ].join('\n'),
      );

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

      const prompt = [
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
        disposalPolicy: effectiveDisposalPolicy,
        touchedFilesCount: 0,
        additions: 0,
        deletions: 0,
        gateReportJson: sanitizePgValue({
          runKind: 'sandbox_repair',
          isVisibleUiTrack,
          claimedFindingIds: claimedFindings.map((f) => f.id),
        }) as Record<string, unknown>,
        summary: `隔离沙箱已启动（${resolvedExec.hostName && execProject.hostId !== project.hostId ? `[${resolvedExec.hostName}] ` : ''}${resolvedExec.harness}/${resolvedExec.model}${resolvedExec.usedFallback ? ' · 轮转备选' : ''}${claimedFindings.length > 0 ? ` · 已认领问题池 ${claimedFindings.length} 项` : ''}${isVisibleUiTrack ? ' · 显性界面轨道' : ''}）`,
        createdAt: now,
      });
      createdRunRow = true;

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
          auditDimension: chosenDim.slug,
          disposalPolicy: effectiveDisposalPolicy,
          isVisibleUiTrack,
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
      return serializeProjectOptimizationRun(created!);
    } catch (launchErr) {
      // Never leak an orphaned physical worktree, claimed findings, or zombie `running` task when session launch fails.
      if (!createdRunRow && claimedFindings.length > 0) {
        await this.releaseClaimedFindings(runId, '隔离沙箱启动失败，已释放认领问题').catch(() => {});
      }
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
    if (!candidateTask) {
      await this.releaseClaimedFindings(
        run.id,
        '隔离沙箱关联任务已不存在，问题已释放回待修池',
      ).catch(() => {});
      await this.db
        .update(projectOptimizationRuns)
        .set({
          status: 'gate_failed',
          summary: '隔离沙箱关联任务不存在，已自动释放巡检锁与认领问题',
          completedAt: new Date(),
        })
        .where(eq(projectOptimizationRuns.id, run.id));
      return;
    }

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

    const prevGateReport =
      run.gateReportJson && typeof run.gateReportJson === 'object'
        ? (run.gateReportJson as Record<string, unknown>)
        : {};
    const isVisibleUiTrack =
      run.auditDimension === 'web-visible-ui-ux' || prevGateReport.isVisibleUiTrack === true;
    const claimedFindingIds = Array.isArray(prevGateReport.claimedFindingIds)
      ? (prevGateReport.claimedFindingIds as unknown[]).filter((x): x is string => typeof x === 'string')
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

    const ingestDeferredFindings = async (): Promise<number> => {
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

    // Gate 2: Declarative Invariants, Visible-UI Production Touch Guard & Secret Hygiene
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
    if (isVisibleUiTrack && productionUiFiles.length === 0) {
      invariantViolations.push(
        '显性界面与交互维度未修改任何前端生产组件/样式文件，禁止仅提交测试充数',
      );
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
        const resolvedIds = await this.resolveClaimedFindings(run.id, mergedSha).catch(() => []);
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
            touchedFilesCount: touchedPaths.length,
            additions: totalAdditions,
            deletions: totalDeletions,
            gateReportJson: sanitizePgValue(gateReport) as Record<string, unknown>,
            summary: summaryText,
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
      .limit(500);
    if (rows.length === 0) return '';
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

    // Prefer the final summary emitted AFTER the last tool call, falling back to full turn
    // if post-tool text is missing or lacks structured findings tags present earlier.
    const postToolRaw = lastToolIdx >= lastUserIdx ? collectFrom(lastToolIdx) : '';
    const fullTurnRaw = collectFrom(lastUserIdx);
    const chosen =
      postToolRaw &&
      (postToolRaw.includes('FINDINGS_JSON>') || !fullTurnRaw.includes('FINDINGS_JSON>'))
        ? postToolRaw
        : fullTurnRaw || postToolRaw;
    return chosen.length > 64_000 ? chosen.slice(-64_000) : chosen;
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
        const resolvedIds = await this.resolveClaimedFindings(run.id, mergedSha).catch(() => []);
        const prevReport =
          run.gateReportJson && typeof run.gateReportJson === 'object'
            ? (run.gateReportJson as Record<string, unknown>)
            : {};
        const cleanAi =
          typeof prevReport.aiSummary === 'string'
            ? stripStructuredFindingsTags(prevReport.aiSummary)
            : '';
        await this.db
          .update(projectOptimizationRuns)
          .set({
            status: 'merged_manual',
            mergedCommitSha: mergedSha,
            ...(resolvedIds.length > 0
              ? {
                  gateReportJson: sanitizePgValue({
                    ...prevReport,
                    resolvedFindingIds: resolvedIds,
                  }) as Record<string, unknown>,
                }
              : {}),
            summary: cleanAi
              ? `已由 ${actor} 人工确认合入主分支：${cleanAi.slice(0, 150)}`
              : `已由 ${actor} 人工确认并合入主分支`,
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

      await this.releaseClaimedFindings(
        run.id,
        trimmedNote ? `人工驳回：${trimmedNote}` : '用户丢弃沙箱，问题已释放回待修池',
        Boolean(trimmedNote),
      ).catch(() => {});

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
