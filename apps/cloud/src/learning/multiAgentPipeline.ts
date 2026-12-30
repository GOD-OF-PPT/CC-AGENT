import type {
  OptimizationAgentRole,
  OptimizationStageRecord,
  OptimizationStageStatus,
} from '../db/schema.js';
import {
  OPTIMIZATION_AGENT_ROLES,
  isForbiddenPerSliceSlowE2eCommand,
  isNonFrontendFeatureSlice,
  sanitizeFeatureMicroSpecCard,
  type FeatureMicroSpecCard,
  type ProjectFeatureNodeView,
  type SiblingMicroSpecSummary,
} from './featureTree.js';
import { isSafeRegexPattern } from './gateInvariants.js';
import {
  FUNCTIONAL_ARCHETYPE_BASELINES,
  neutralizeEmbeddedSlashCommands,
  redactLearningSecrets,
} from './persona.js';

export const MAX_PIPELINE_REWORK_ROUNDS = 2;
export const MAX_TESTER_REWORK_ROUNDS = 1;
export const MAX_TOTAL_PIPELINE_REWORK_ROUNDS =
  MAX_PIPELINE_REWORK_ROUNDS + MAX_TESTER_REWORK_ROUNDS;
export const MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS = 3;
export const MAX_MEGA_BATCH_TOTAL_REWORK_ROUNDS =
  MAX_PIPELINE_REWORK_ROUNDS + MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS;
export const MAX_PLAN_ALLOWED_PROD_FILES = 3;
export const MAX_EPIC_SLICES = 4;
export const DEFAULT_MEGA_BATCH_FINDINGS = 50;
export const MAX_MEGA_BATCH_FINDINGS = 50;
export const MAX_MEGA_BATCH_SHARDS = 12;
export const MAX_MEGA_SHARD_PROD_FILES = 8;
export const MAX_MEGA_BATCH_PROD_FILES = 60;
export const MEGA_BATCH_MANIFEST_REL_PATH = '.agents/task/mega-batch-findings.md';

export type OptimizationChangeKind =
  | 'ui_ux'
  | 'arch_consolidation'
  | 'bug_boundary'
  | 'test_gap';

export interface OptimizationBaselineSyncInfo {
  status:
    | 'synced'
    | 'fast_forwarded'
    | 'branched_from_origin'
    | 'local_ahead'
    | 'diverged'
    | 'fetch_skipped';
  localAhead: number;
  remoteAhead: number;
  headSha?: string | null;
}

export interface ScanReportFinding {
  title: string;
  severity: 'high' | 'medium' | 'low';
  surface: 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary';
  gapKind?: 'core_loop_incomplete' | 'bug_boundary' | 'ui_ux' | 'arch_hotspot' | 'test_gap';
  filePaths: string[];
  evidence: string;
  description: string;
  /** Set by Cloud when a cross-slice scan finding is linked to an already-claimed feedback record. */
  linkedClaimedFindingId?: string;
}

export interface ScanReportArtifact {
  verdict: 'HEALTHY_NOOP' | 'NEEDS_OPTIMIZATION' | 'NEEDS_ARCH_CONSOLIDATION';
  healthScore: number;
  summary: string;
  findings: ScanReportFinding[];
  alreadyFixedFindingIds?: string[];
}

export interface MegaBatchContext {
  enabled: true;
  findingCount: number;
  inWorktreeConcurrency: number;
  batchSize: number;
  batchIndex?: number;
  totalPlannedBatches?: number;
  manifestPath: string;
}

export interface MegaBatchShardSpec {
  shardId: string;
  title: string;
  goal: string;
  findingIds: string[];
  allowedFiles: string[];
  targetedTests: string[];
}

export interface MegaBatchShardReceipt {
  shardIndex: number;
  shardId: string;
  title: string;
  goal: string;
  findingIds: string[];
  allowedFiles: string[];
  targetedTests: string[];
  status: 'pending' | 'running' | 'passed' | 'failed';
  workerSlot?: number;
  sessionId?: string | null;
  harness?: string | null;
  model?: string | null;
  touchedFiles: string[];
  summary?: string;
  error?: string | null;
  retryCount?: number;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface MegaBatchFindingInput {
  id: string;
  severity: string;
  surface: string;
  auditDimension?: string;
  featureNodeKey?: string | null;
  title: string;
  description: string;
  evidence?: string | null;
  filePaths: string[];
}

export interface EpicSliceSpec {
  sliceId: string;
  title: string;
  goal: string;
  allowedFiles: string[];
  coreLoopChecklist: string[];
  targetedTests: string[];
}

export interface EpicSliceExecutionReceipt {
  sliceIndex: number;
  sliceId: string;
  title: string;
  goal: string;
  status: 'pending' | 'running' | 'passed' | 'blocked';
  coreLoopChecklist: string[];
  allowedFiles: string[];
  touchedFiles: string[];
  additions: number;
  deletions: number;
  implementSummary?: string;
  reviewSummary?: string;
  coreLoopCompleteOk?: boolean;
  testSummary?: string;
  executedCommands?: string[];
  reworkRoundsUsed?: number;
  completedAt?: string;
  blockedReason?: string;
}

export interface EpicSlicePromptContext {
  sliceIndex: number;
  totalSlices: number;
  sliceId: string;
  sliceTitle: string;
  epicTitle: string;
  completedSlices: Array<{
    sliceId: string;
    title: string;
    summary: string;
    touchedFiles: string[];
  }>;
  upcomingSlices: Array<{
    sliceId: string;
    title: string;
  }>;
}

export interface PlanSpecArtifact {
  changeKind: OptimizationChangeKind;
  title: string;
  rootCause: string;
  antiBandAidCheck: string;
  allowedFiles: string[];
  nonGoals: string[];
  sevenStateContract: string;
  targetedTests: string[];
  coreLoopChecklist?: string[];
  epicSlices?: EpicSliceSpec[];
  megaShards?: MegaBatchShardSpec[];
  megaBatchFindingCount?: number;
  selectedFindingIndices?: number[];
  microSpecCardId?: string | null;
  zeroStubAudit?: string;
  siblingGuardCheck?: string;
}

export interface ImplementReportArtifact {
  summary: string;
  touchedFiles: string[];
  selfTestNotes: string;
}

export interface DeferredOptimizationFindingItem {
  title: string;
  description: string;
  evidence?: string;
  filePaths: string[];
  surface?: 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary';
  severity?: 'high' | 'medium' | 'low';
  disposalTrack?: 'auto_fix' | 'ui_review_card';
}

export interface ReviewVerdictArtifact {
  verdict: 'PASS' | 'REWORK';
  summary: string;
  scopeOk: boolean;
  antiBandAidOk: boolean;
  coreLoopCompleteOk?: boolean;
  hasDeterministicBlocker?: boolean;
  issues: string[];
  resolvedFindingIds?: string[];
  alreadyFixedFindingIds?: string[];
  deferredFindings?: DeferredOptimizationFindingItem[];
}

export interface TestVerdictArtifact {
  verdict: 'PASS' | 'REWORK';
  summary: string;
  executedCommands: string[];
  addedTests: string[];
  issues: string[];
  deferredFindings?: DeferredOptimizationFindingItem[];
}

export interface EvolverDeclarativeCheckSpec {
  pathPrefix: string;
  excludePathPrefix?: string;
  regex: string;
  reason: string;
}

export interface EvolverFeedbackArtifact {
  nodeHealthScore: number;
  summary: string;
  lessonTitle?: string | null;
  lessonRootCause?: string | null;
  lessonFixSummary?: string | null;
  lessonRuleMarkdown?: string | null;
  lessonDeclarativeCheck?: EvolverDeclarativeCheckSpec | null;
  lessonDeclarativeCheckRejectedReason?: string | null;
  resolvedFindingIds?: string[];
  alreadyFixedFindingIds?: string[];
  deferredFindings?: DeferredOptimizationFindingItem[];
}

export const MULTI_AGENT_TAG_NAMES = [
  'SCAN_REPORT_JSON',
  'PLAN_SPEC_JSON',
  'MICRO_SPEC_BATCH_JSON',
  'IMPLEMENT_REPORT_JSON',
  'REVIEW_VERDICT_JSON',
  'TEST_VERDICT_JSON',
  'EVOLVER_FEEDBACK_JSON',
] as const;

export function containsAnyMultiAgentTag(raw: string): boolean {
  if (!raw) return false;
  if (raw.includes('FINDINGS_JSON>') || raw.includes('DEFERRED_FINDINGS_JSON>')) {
    return true;
  }
  const upper = raw.toUpperCase();
  for (const tag of MULTI_AGENT_TAG_NAMES) {
    if (
      upper.includes(`<${tag}>`) ||
      upper.includes(`</${tag}>`) ||
      upper.includes('```' + tag)
    ) {
      return true;
    }
  }
  return false;
}

export function stripMultiAgentTags(raw: string): string {
  let out = raw;
  for (const tag of MULTI_AGENT_TAG_NAMES) {
    out = out.replace(new RegExp(`<${tag}>[\\s\\S]*?(?:<\\/${tag}>|$)`, 'gi'), '');
    out = out.replace(new RegExp('```' + tag + '\\b[\\s\\S]*?(?:```|$)', 'gi'), '');
  }
  return out.trim();
}

function stripTrailingCommasOutsideStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) j++;
      if (j < input.length && (input[j] === '}' || input[j] === ']')) {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function repairUnescapedJsonQuotes(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let stringIsObjectKey = false;
  const stack: Array<{ kind: '{' | '['; expectingKey: boolean }> = [];

  const isValueStartAfterComma = (idx: number): boolean => {
    let k = idx;
    while (k < input.length && /\s/.test(input[k]!)) k++;
    if (k >= input.length) return false;
    const c = input[k]!;
    if (
      c === '"' ||
      c === '{' ||
      c === '[' ||
      c === '}' ||
      c === ']' ||
      c === '-' ||
      (c >= '0' && c <= '9')
    ) {
      return true;
    }
    return /^(?:true|false|null)(?:[\s,}\]]|$)/.test(input.slice(k));
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (!inString) {
      if (ch === '"') {
        inString = true;
        escaped = false;
        const top = stack[stack.length - 1];
        stringIsObjectKey = Boolean(top && top.kind === '{' && top.expectingKey);
        out += ch;
      } else {
        if (ch === '{') {
          stack.push({ kind: '{', expectingKey: true });
        } else if (ch === '[') {
          stack.push({ kind: '[', expectingKey: false });
        } else if (ch === '}' || ch === ']') {
          stack.pop();
        } else if (ch === ':') {
          const top = stack[stack.length - 1];
          if (top && top.kind === '{') top.expectingKey = false;
        } else if (ch === ',') {
          const top = stack[stack.length - 1];
          if (top && top.kind === '{') top.expectingKey = true;
        }
        out += ch;
      }
      continue;
    }

    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      if (input[i + 1] !== '\n') out += '\\r';
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) j++;
      const nextCh = j < input.length ? input[j]! : '';
      const isClosingQuote =
        nextCh === '' ||
        nextCh === '}' ||
        nextCh === ']' ||
        (nextCh === ':' && stringIsObjectKey) ||
        (nextCh === ',' && isValueStartAfterComma(j + 1));
      if (isClosingQuote) {
        inString = false;
        out += '"';
      } else {
        out += '\\"';
      }
      continue;
    }
    out += ch;
  }
  return stripTrailingCommasOutsideStrings(out);
}

function matchesTaggedObjectSchema(tagName: string, obj: Record<string, unknown>): boolean {
  const validVerdict =
    typeof obj.verdict === 'string' && /^(PASS|REWORK)$/i.test(obj.verdict.trim());
  const stringList = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string');
  switch (tagName.toUpperCase()) {
    case 'SCAN_REPORT_JSON': {
      const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
      const hasKnownVerdict =
        verdict === 'HEALTHY_NOOP' ||
        verdict === 'NEEDS_OPTIMIZATION' ||
        verdict === 'NEEDS_ARCH_CONSOLIDATION';
      return (
        hasKnownVerdict &&
        (Array.isArray(obj.findings) || typeof obj.healthScore === 'number')
      );
    }
    case 'PLAN_SPEC_JSON':
      return (
        (Array.isArray(obj.allowedFiles) ||
          Array.isArray(obj.epicSlices) ||
          Array.isArray(obj.megaShards)) &&
        (typeof obj.changeKind === 'string' ||
          typeof obj.rootCause === 'string' ||
          typeof obj.title === 'string')
      );
    case 'MICRO_SPEC_BATCH_JSON':
      return Array.isArray(obj.cards);
    case 'IMPLEMENT_REPORT_JSON':
      return Array.isArray(obj.touchedFiles);
    case 'REVIEW_VERDICT_JSON':
      return (
        validVerdict &&
        typeof obj.scopeOk === 'boolean' &&
        typeof obj.antiBandAidOk === 'boolean' &&
        (obj.hasDeterministicBlocker === undefined || typeof obj.hasDeterministicBlocker === 'boolean') &&
        (obj.issues === undefined || stringList(obj.issues))
      );
    case 'TEST_VERDICT_JSON':
      return (
        validVerdict &&
        (stringList(obj.executedCommands) || stringList(obj.addedTests)) &&
        (obj.executedCommands === undefined || stringList(obj.executedCommands)) &&
        (obj.addedTests === undefined || stringList(obj.addedTests)) &&
        (obj.issues === undefined || stringList(obj.issues))
      );
    case 'EVOLVER_FEEDBACK_JSON':
      return typeof obj.nodeHealthScore === 'number';
    default:
      return true;
  }
}

/**
 * Conservative bracket-balance repair for LLM JSON blocks that omit 1–2 trailing closing
 * delimiters right before the closing XML tag (e.g. Droid emitting `...}]</SCAN_REPORT_JSON>`
 * without the outer `}`). Refuses to fabricate if truncated mid-string or missing > 2 levels.
 */
export function repairUnclosedTrailingDelimiters(input: string): string | null {
  let inString = false;
  let escaped = false;
  const stack: Array<'{' | '['> = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const top = stack[stack.length - 1];
      if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) {
        stack.pop();
      } else {
        return null;
      }
    }
  }
  if (inString || stack.length === 0 || stack.length > 2) return null;
  let trimmed = input.trimEnd();
  if (trimmed.endsWith(',')) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  let suffix = '';
  for (let i = stack.length - 1; i >= 0; i--) {
    suffix += stack[i] === '{' ? '}' : ']';
  }
  return stripTrailingCommasOutsideStrings(`${trimmed}${suffix}`);
}

function parseJsonObjectBody(rawBody: string): Record<string, unknown> | null {
  let body = rawBody.trim();
  body = body.replace(/^```(?:[a-z0-9_-]+)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(body);
  if (direct) return direct;
  const firstBrace = body.indexOf('{');
  const lastBrace = body.lastIndexOf('}');
  const slice =
    firstBrace >= 0 && lastBrace > firstBrace ? body.slice(firstBrace, lastBrace + 1) : body;
  const sliced = tryParse(slice);
  if (sliced) return sliced;
  // Resilient fallback 1: repair unescaped interior ASCII quotes inside Chinese/English prose and trailing commas
  const repairedSlice = repairUnescapedJsonQuotes(slice);
  const repairedParsed = tryParse(repairedSlice);
  if (repairedParsed) return repairedParsed;
  // Resilient fallback 2: repair 1–2 missing outer closing braces/brackets from firstBrace to EOF
  if (firstBrace >= 0) {
    const tailFromFirst = repairUnescapedJsonQuotes(body.slice(firstBrace));
    const closed = repairUnclosedTrailingDelimiters(tailFromFirst);
    if (closed) {
      const closedParsed = tryParse(closed);
      if (closedParsed) return closedParsed;
    }
  }
  return null;
}

function extractTaggedJsonObject(raw: string, tagName: string): Record<string, unknown> | null {
  if (!raw) return null;
  // 1. XML tags (closed or unclosed at EOF), markdown fenced ```TAG_NAME ... ```, or label + ```json
  const candidatePatterns: RegExp[] = [
    new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i'),
    new RegExp('```' + tagName + '\\b[^\\n]*\\n([\\s\\S]*?)(?:```|$)', 'i'),
    new RegExp(`<${tagName}>([\\s\\S]*)$`, 'i'),
    new RegExp(
      `(?:^|\\n)[^\\n]*\\b${tagName}\\b[^\\n]*\\n+\`\`\`(?:json)?\\s*\\n([\\s\\S]*?)(?:\`\`\`|$)`,
      'i',
    ),
  ];
  for (const re of candidatePatterns) {
    const match = raw.match(re);
    if (!match) continue;
    const parsed = parseJsonObjectBody(match[1] ?? '');
    // Closed tags, quote repairs, and trailing-delimiter repairs MUST all pass structural
    // validation so empty objects like `<SCAN_REPORT_JSON>{}</SCAN_REPORT_JSON>` can never be
    // defaulted into NEEDS_OPTIMIZATION, and an explicit invalid artifact must not be replaced
    // by an unrelated fenced example.
    return parsed && matchesTaggedObjectSchema(tagName, parsed) ? parsed : null;
  }

  // 2. Schema-keyed trailing ```json ... ``` fallback (only accepts objects matching tagName's schema)
  const fencedMatches = Array.from(raw.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi));
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const body = fencedMatches[i]?.[1];
    if (!body) continue;
    const parsed = parseJsonObjectBody(body);
    if (parsed && matchesTaggedObjectSchema(tagName, parsed)) {
      return parsed;
    }
  }
  return null;
}

function isLikelyTestRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.endsWith('_test.go') ||
    lower.startsWith('apps/cloud/test/') ||
    lower.includes('/__tests__/')
  );
}

const DIAGNOSTIC_FAILURE_ANCHOR_RE =
  /^\s*(?:---\s*FAIL:|FAIL\t|FAIL\s+\S|×\s|✕\s|●\s|AssertionError\b|TypeError:|ReferenceError:|SyntaxError:|panic:|fatal error:|.*error TS\d+:|.*:\d+:\d+:\s+(?:undefined|cannot|expected|syntax error|not enough arguments|too many arguments)|Test Files\s+[1-9]\d*\s+failed|Tests\s+[1-9]\d*\s+failed)/i;

/**
 * Extracts high-signal failure diagnostic blocks (`--- FAIL:`, `FAIL\t`, Vitest `×`,
 * `AssertionError`, `error TS`, `panic:`) so failing packages/tests are never hidden by
 * tail-truncating long `go test ./...` or Vitest outputs to alphabetically later passing suites.
 */
export function extractDiagnosticFailureExcerpt(rawOutput: string, maxChars = 1100): string {
  const stripped = String(rawOutput || '')
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!stripped) return '';
  if (stripped.length <= maxChars) return stripped;

  const lines = stripped.split('\n');
  const anchorIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (DIAGNOSTIC_FAILURE_ANCHOR_RE.test(lines[i]!)) {
      anchorIndices.push(i);
    }
  }
  if (anchorIndices.length === 0) {
    return stripped.slice(-maxChars);
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of anchorIndices) {
    const start = Math.max(0, idx - 1);
    const end = Math.min(lines.length - 1, idx + 12);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
      if (ranges.length >= 4) break;
    }
  }

  const bodyBudget = Math.max(300, Math.floor(maxChars * 0.78));
  let extracted = '';
  for (const [s, e] of ranges) {
    const block = lines.slice(s, e + 1).join('\n');
    const sep = extracted ? '\n...\n' : '';
    if (extracted.length + sep.length + block.length > bodyBudget) {
      const remain = bodyBudget - extracted.length - sep.length;
      if (remain > 60) {
        extracted += sep + block.slice(0, remain);
      }
      break;
    }
    extracted += sep + block;
  }

  const tailBudget = Math.max(160, maxChars - extracted.length - 20);
  const tail = stripped.slice(-tailBudget).trim();
  const lastCapturedLine = lines[ranges[ranges.length - 1]![1]] ?? '';
  if (tail && !extracted.includes(tail.slice(-80)) && !tail.includes(lastCapturedLine)) {
    return `${extracted}\n...\n${tail}`.slice(0, maxChars);
  }
  return extracted.slice(0, maxChars);
}

function cleanRelFileList(raw: unknown, maxCount = 24): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const p = item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!p || p.includes('..') || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= maxCount) break;
  }
  return out;
}

function cleanStringList(raw: unknown, maxCount = 12, maxLen = 280): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const s = neutralizeEmbeddedSlashCommands(item.trim()).slice(0, maxLen);
    if (s) out.push(s);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function parseScanReportFromText(raw: string): ScanReportArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'SCAN_REPORT_JSON');
  if (!obj) return null;
  const rawVerdict = String(obj.verdict ?? '').trim().toUpperCase();
  const verdict: ScanReportArtifact['verdict'] =
    rawVerdict === 'HEALTHY_NOOP'
      ? 'HEALTHY_NOOP'
      : rawVerdict === 'NEEDS_ARCH_CONSOLIDATION'
        ? 'NEEDS_ARCH_CONSOLIDATION'
        : 'NEEDS_OPTIMIZATION';
  const rawScore = Number(obj.healthScore);
  const healthScore = Number.isFinite(rawScore)
    ? Math.max(0, Math.min(100, Math.round(rawScore)))
    : verdict === 'HEALTHY_NOOP'
      ? 95
      : 72;
  const summary = neutralizeEmbeddedSlashCommands(String(obj.summary ?? '').trim()).slice(0, 600);
  const findings: ScanReportFinding[] = [];
  if (Array.isArray(obj.findings)) {
    for (const f of obj.findings.slice(0, 10)) {
      if (!f || typeof f !== 'object') continue;
      const rec = f as Record<string, unknown>;
      const title = neutralizeEmbeddedSlashCommands(String(rec.title ?? '').trim()).slice(0, 180);
      if (!title) continue;
      const sevRaw = String(rec.severity ?? 'medium').toLowerCase();
      const surfRaw = String(rec.surface ?? 'boundary').toLowerCase();
      const gapRaw = String(rec.gapKind ?? '').trim().toLowerCase();
      const gapKind = (
        [
          'core_loop_incomplete',
          'bug_boundary',
          'ui_ux',
          'arch_hotspot',
          'test_gap',
        ] as const
      ).find((k) => k === gapRaw);
      findings.push({
        title,
        severity: sevRaw === 'high' || sevRaw === 'low' ? sevRaw : 'medium',
        surface: (['ui_ux', 'cloud', 'host', 'tests', 'boundary'].includes(surfRaw)
          ? surfRaw
          : 'boundary') as ScanReportFinding['surface'],
        ...(gapKind ? { gapKind } : {}),
        filePaths: cleanRelFileList(rec.filePaths, 8),
        evidence: neutralizeEmbeddedSlashCommands(String(rec.evidence ?? '').trim()).slice(0, 320),
        description: neutralizeEmbeddedSlashCommands(String(rec.description ?? '').trim()).slice(
          0,
          480,
        ),
      });
    }
  }
  const alreadyFixedFindingIds = cleanStringList(obj.alreadyFixedFindingIds, MAX_MEGA_BATCH_FINDINGS, 80);
  return {
    verdict,
    healthScore,
    summary: summary || (verdict === 'HEALTHY_NOOP' ? '该功能节点端到端主链路健康，无需修改' : '发现可优化项'),
    findings,
    ...(alreadyFixedFindingIds.length > 0 ? { alreadyFixedFindingIds } : {}),
  };
}

function classifyRepoLayer(relPath: string): 'web' | 'cloud' | 'host' | 'other' {
  const lower = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
  if (lower.startsWith('apps/web/')) return 'web';
  if (lower.startsWith('apps/cloud/')) return 'cloud';
  if (lower.startsWith('host/')) return 'host';
  return 'other';
}

/**
 * Normalizes and caps production files in `planSpec.allowedFiles`:
 *  1. Expands bare directory prefixes (ending with `/`) into concrete files from scan findings when available.
 *  2. Enforces <= 2 architecture layers (prevents single-round Host + Cloud + Web 3-layer mega-plans).
 *  3. Hard-caps production files to `maxProdFiles` (default `MAX_PLAN_ALLOWED_PROD_FILES = 3`),
 *     prioritizing files belonging to the target feature node slice while keeping up to 6 test files.
 */
export function capPlanAllowedFiles(
  rawFiles: ReadonlyArray<string>,
  opts?: {
    fallbackNode?:
      | Pick<ProjectFeatureNodeView, 'webPaths' | 'cloudPaths' | 'hostPaths'>
      | null;
    scanFindings?: ReadonlyArray<Pick<ScanReportFinding, 'filePaths'>> | null;
    selectedFindingIndices?: ReadonlyArray<number>;
    maxProdFiles?: number;
    allowCrossLayer?: boolean;
  },
): string[] {
  const maxProd = opts?.maxProdFiles ?? MAX_PLAN_ALLOWED_PROD_FILES;
  const normalizedRaw = cleanRelFileList(rawFiles, Math.max(20, maxProd + 16));
  const rawTestAllowed = normalizedRaw.filter((p) => isLikelyTestRelPath(p));
  if (maxProd <= 0) {
    return rawTestAllowed.slice(0, 6);
  }
  const rawProdEntries = normalizedRaw.filter((p) => !isLikelyTestRelPath(p));

  const findings = opts?.scanFindings ?? [];
  const selectedSet = new Set(
    (opts?.selectedFindingIndices ?? []).filter((i) => i >= 0 && i < findings.length),
  );
  const selectedConcreteFiles: string[] = [];
  const unselectedConcreteFiles: string[] = [];
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    if (!f) continue;
    const targetList =
      selectedSet.size === 0 || selectedSet.has(i) ? selectedConcreteFiles : unselectedConcreteFiles;
    for (const fp of cleanRelFileList(f.filePaths, 12)) {
      if (!isLikelyTestRelPath(fp) && !fp.endsWith('/') && !targetList.includes(fp)) {
        targetList.push(fp);
      }
    }
  }

  // Replace bare directory prefixes (e.g. `apps/web/src/features/pwa/`) with concrete finding paths:
  // prefer selected findings first; never leak unmatched bare dirs alongside concrete prod files!
  const concreteProd: string[] = [];
  const unmatchedBareDirs: string[] = [];
  const pushUnique = (list: string[], p: string) => {
    if (p && !list.includes(p)) list.push(p);
  };
  for (const entry of rawProdEntries) {
    if (entry.endsWith('/')) {
      const lowerDir = entry.toLowerCase();
      const matchedSelected = selectedConcreteFiles.filter((cf) =>
        cf.toLowerCase().startsWith(lowerDir),
      );
      const matchedConcrete =
        matchedSelected.length > 0
          ? matchedSelected
          : unselectedConcreteFiles.filter((cf) => cf.toLowerCase().startsWith(lowerDir));
      if (matchedConcrete.length > 0) {
        for (const cf of matchedConcrete.slice(0, maxProd)) pushUnique(concreteProd, cf);
      } else {
        pushUnique(unmatchedBareDirs, entry);
      }
    } else {
      pushUnique(concreteProd, entry);
    }
  }
  // If concrete files exist, drop all unmatched bare dirs; otherwise keep at most 1 bare dir entry
  const expandedProd =
    concreteProd.length > 0 ? concreteProd : unmatchedBareDirs.slice(0, 1);

  // Prioritize files within the target feature node slice
  const nodePrefixes = [
    ...(opts?.fallbackNode?.webPaths ?? []),
    ...(opts?.fallbackNode?.cloudPaths ?? []),
    ...(opts?.fallbackNode?.hostPaths ?? []),
  ]
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim().toLowerCase())
    .filter(Boolean);
  const inNodeSlice: string[] = [];
  const outsideNodeSlice: string[] = [];
  for (const p of expandedProd) {
    const lower = p.toLowerCase();
    const hitsNode =
      nodePrefixes.length > 0 &&
      nodePrefixes.some((pref) =>
        pref.endsWith('/') ? lower.startsWith(pref) : lower === pref || lower.startsWith(`${pref}/`),
      );
    if (hitsNode) {
      inNodeSlice.push(p);
    } else {
      outsideNodeSlice.push(p);
    }
  }
  const orderedProd = [...inNodeSlice, ...outsideNodeSlice];

  // Enforce <= 2 distinct runtime layers among (`web`, `cloud`, `host`) unless Mega-Batch cross-layer is explicitly enabled
  const keptLayers = new Set<'web' | 'cloud' | 'host'>();
  const layerBounded: string[] = [];
  for (const p of orderedProd) {
    if (layerBounded.length >= maxProd) break;
    const layer = classifyRepoLayer(p);
    if (!opts?.allowCrossLayer && layer !== 'other') {
      if (!keptLayers.has(layer) && keptLayers.size >= 2) {
        continue;
      }
      keptLayers.add(layer);
    }
    layerBounded.push(p);
  }

  return [...layerBounded, ...rawTestAllowed.slice(0, opts?.allowCrossLayer ? 20 : 6)];
}

function normalizeShardRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim().toLowerCase();
}

/**
 * Returns true if two file/directory path lists overlap (exact file match or directory prefix overlap).
 * Used to guarantee concurrent in-worktree Implementer workers NEVER edit the same file simultaneously.
 */
export function shardsShareAnyFile(
  filesA: ReadonlyArray<string>,
  filesB: ReadonlyArray<string>,
): boolean {
  const normA = filesA.map(normalizeShardRelPath).filter(Boolean);
  const normB = filesB.map(normalizeShardRelPath).filter(Boolean);
  if (normA.length === 0 || normB.length === 0) return true;
  for (const a of normA) {
    for (const b of normB) {
      if (
        a === b ||
        (a.endsWith('/') && b.startsWith(a)) ||
        (b.endsWith('/') && a.startsWith(b)) ||
        b.startsWith(`${a}/`) ||
        a.startsWith(`${b}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function createInitialMegaBatchShardReceipts(
  shards: ReadonlyArray<MegaBatchShardSpec>,
): MegaBatchShardReceipt[] {
  return shards.map((s, idx) => ({
    shardIndex: idx,
    shardId: s.shardId || `W${idx + 1}`,
    title: s.title,
    goal: s.goal,
    findingIds: [...s.findingIds],
    allowedFiles: [...s.allowedFiles],
    targetedTests: [...s.targetedTests],
    status: 'pending',
    touchedFiles: [],
    retryCount: 0,
  }));
}

/**
 * Deterministic file-disjoint wave scheduler for parallel Implementer workers inside ONE shared git worktree.
 * Guarantees no two concurrently running workers ever touch overlapping files, while keeping up to
 * `maxConcurrency` disjoint shards busy in parallel.
 */
export function pickNextRunnableMegaShards(
  shards: ReadonlyArray<MegaBatchShardReceipt>,
  maxConcurrency: number,
): MegaBatchShardReceipt[] {
  const cap = Math.max(1, Math.floor(Number.isFinite(maxConcurrency) ? maxConcurrency : 1));
  const running = shards.filter((s) => s.status === 'running');
  const freeSlots = Math.max(0, cap - running.length);
  if (freeSlots === 0) return [];

  const lockedFiles: string[] = [];
  let exclusiveRunning = false;
  for (const r of running) {
    if (r.allowedFiles.length === 0) {
      exclusiveRunning = true;
    } else {
      lockedFiles.push(...r.allowedFiles);
    }
  }
  if (exclusiveRunning) return [];

  const picked: MegaBatchShardReceipt[] = [];
  for (const cand of shards) {
    if (cand.status !== 'pending') continue;
    if (picked.length >= freeSlots) break;
    if (cand.allowedFiles.length === 0) {
      // Unscoped shard runs exclusively when no other worker is running or picked in this wave
      if (running.length === 0 && picked.length === 0) {
        picked.push(cand);
        break;
      }
      continue;
    }
    if (lockedFiles.length > 0 && shardsShareAnyFile(cand.allowedFiles, lockedFiles)) {
      continue;
    }
    picked.push(cand);
    lockedFiles.push(...cand.allowedFiles);
  }
  return picked;
}

/**
 * Deterministically partitions up to 50 findings into <= `maxShards` guaranteed file-disjoint work shards
 * using Union-Find connected components on exact normalized file paths (so findings sharing a file like
 * `theme.css` always coalesce into the same shard and never race inside the shared worktree).
 */
export function synthesizeDeterministicMegaShardsFromFindings(
  findings: ReadonlyArray<MegaBatchFindingInput>,
  maxShards = MAX_MEGA_BATCH_SHARDS,
): MegaBatchShardSpec[] {
  if (findings.length === 0) return [];
  const cap = Math.max(1, Math.min(MAX_MEGA_BATCH_SHARDS, Math.floor(maxShards)));

  // Build Union-Find over findings based on shared normalized files (or module key when filePaths empty)
  const parent = findings.map((_, i) => i);
  const findRoot = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const ownerByFile = new Map<string, number>();
  const ownerByFallbackKey = new Map<string, number>();
  const normFilesPerFinding: string[][] = findings.map((f) =>
    cleanRelFileList(f.filePaths, 12).filter((p) => !isLikelyTestRelPath(p)),
  );

  for (let i = 0; i < findings.length; i++) {
    const files = normFilesPerFinding[i]!;
    if (files.length > 0) {
      for (const fp of files) {
        const key = normalizeShardRelPath(fp);
        const prev = ownerByFile.get(key);
        if (prev !== undefined) {
          union(prev, i);
        } else {
          ownerByFile.set(key, i);
        }
      }
    } else {
      const fallbackKey = (
        findings[i]!.featureNodeKey?.trim() ||
        findings[i]!.auditDimension?.trim() ||
        findings[i]!.surface ||
        'general'
      ).toLowerCase();
      const prev = ownerByFallbackKey.get(fallbackKey);
      if (prev !== undefined) {
        union(prev, i);
      } else {
        ownerByFallbackKey.set(fallbackKey, i);
      }
    }
  }

  // Group connected components
  const groupsMap = new Map<number, number[]>();
  for (let i = 0; i < findings.length; i++) {
    const r = findRoot(i);
    const list = groupsMap.get(r) ?? [];
    list.push(i);
    groupsMap.set(r, list);
  }

  interface GroupBucket {
    indices: number[];
    files: string[];
    moduleHint: string;
  }

  const deriveModuleHint = (indices: number[], files: string[]): string => {
    if (files.length > 0) {
      const parts = files[0]!.split('/').filter(Boolean);
      if (parts[0] === 'apps' && parts[1] === 'web' && parts[2] === 'src' && parts[3] === 'features' && parts[4]) {
        return `web/features/${parts[4]}`;
      }
      if (parts[0] === 'apps' && parts[2] === 'src' && parts[3]) {
        return `${parts[1]}/${parts[3]}`;
      }
      if (parts[0] === 'host' && parts[1] && parts[2]) {
        return `host/${parts[2]}`;
      }
      return parts.slice(0, 2).join('/');
    }
    const first = findings[indices[0]!]!;
    return first.featureNodeKey || first.auditDimension || first.surface || 'core';
  };

  const buckets: GroupBucket[] = Array.from(groupsMap.values()).map((indices) => {
    const fileSet = new Set<string>();
    for (const idx of indices) {
      for (const fp of normFilesPerFinding[idx]!) fileSet.add(fp);
    }
    const files = Array.from(fileSet);
    return {
      indices,
      files,
      moduleHint: deriveModuleHint(indices, files),
    };
  });

  // Sort larger / higher-severity groups first so core groups remain intact
  const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  const bucketRank = (b: GroupBucket) => {
    let best = 9;
    for (const idx of b.indices) {
      best = Math.min(best, sevRank[findings[idx]!.severity] ?? 9);
    }
    return best;
  };
  buckets.sort((a, b) => {
    const sr = bucketRank(a) - bucketRank(b);
    if (sr !== 0) return sr;
    return b.indices.length - a.indices.length;
  });

  // If component count exceeds `cap`, merge smallest same-module or tail buckets together
  while (buckets.length > cap) {
    const tail = buckets.pop()!;
    let targetIdx = -1;
    // Prefer merging into another bucket with the same moduleHint and smallest size
    let bestSize = Infinity;
    for (let i = 0; i < buckets.length; i++) {
      if (buckets[i]!.moduleHint === tail.moduleHint && buckets[i]!.indices.length < bestSize) {
        bestSize = buckets[i]!.indices.length;
        targetIdx = i;
      }
    }
    if (targetIdx < 0) {
      // Otherwise merge into the overall smallest bucket to keep parallel workers balanced
      bestSize = Infinity;
      for (let i = 0; i < buckets.length; i++) {
        if (buckets[i]!.indices.length < bestSize) {
          bestSize = buckets[i]!.indices.length;
          targetIdx = i;
        }
      }
    }
    const dst = buckets[targetIdx >= 0 ? targetIdx : buckets.length - 1]!;
    dst.indices.push(...tail.indices);
    const mergedFiles = new Set([...dst.files, ...tail.files]);
    dst.files = Array.from(mergedFiles);
  }

  return buckets.map((b, idx) => {
    const items = b.indices.map((i) => findings[i]!);
    const leadTitle = neutralizeEmbeddedSlashCommands(items[0]!.title).slice(0, 72);
    const title =
      items.length === 1
        ? leadTitle
        : `${b.moduleHint}（合并 ${items.length} 项：${leadTitle} 等）`.slice(0, 140);
    const goal = items
      .slice(0, 5)
      .map((it, k) => `${k + 1}. [${it.id}] ${neutralizeEmbeddedSlashCommands(it.title).slice(0, 80)}`)
      .join('；')
      .slice(0, 380);
    return {
      shardId: `W${idx + 1}`,
      title,
      goal: items.length > 5 ? `${goal} 等共 ${items.length} 项` : goal,
      findingIds: items.map((it) => it.id),
      allowedFiles: b.files.slice(0, MAX_MEGA_SHARD_PROD_FILES * 2),
      targetedTests: [],
    };
  });
}

/**
 * Generates the git-excluded `.agents/task/mega-batch-findings.md` manifest staged inside the
 * single isolated worktree so all 6 roles can inspect up to 50 findings without prompt truncation.
 */
export function buildMegaBatchFindingsManifestMarkdown(
  findings: ReadonlyArray<MegaBatchFindingInput>,
  meta: {
    projectName: string;
    runId: string;
    batchIndex?: number;
    totalPlannedBatches?: number;
    inWorktreeConcurrency: number;
  },
): string {
  const headerRound =
    meta.batchIndex && meta.totalPlannedBatches
      ? `第 ${meta.batchIndex}/${meta.totalPlannedBatches} 轮串行大批次`
      : '单沙箱大问题批次';
  const lines: string[] = [
    `# CC-AGENT 单 Worktree 大问题合并修复清单（${neutralizeEmbeddedSlashCommands(meta.projectName)}）`,
    '',
    `- Run ID: \`${meta.runId}\``,
    `- 调度形态：${headerRound} · 共合并 **${findings.length}** 项待修问题 · 同 Worktree 内并行上限 **${meta.inWorktreeConcurrency}** 路（文件互斥）`,
    '- 协作规则：阶段 ① 核查去重与已修复项；阶段 ② 按文件无重叠切分为并行分片；阶段 ③ 同 Worktree 内多路并行修复各自文件；阶段 ④⑤⑥ 统一盲审、测试与回写。',
    '',
    '## 问题明细列表',
    '',
  ];
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i]!;
    const filesStr =
      f.filePaths.length > 0 ? f.filePaths.map((p) => `\`${p}\``).join(', ') : '（待定位）';
    lines.push(
      `### #${i + 1} \`${f.id}\` [${f.severity.toUpperCase()} · ${f.surface}${f.featureNodeKey ? ` · ${f.featureNodeKey}` : ''}] ${neutralizeEmbeddedSlashCommands(f.title)}`,
    );
    lines.push(`- **目标文件**：${filesStr}`);
    if (f.description?.trim()) {
      lines.push(`- **问题描述**：${neutralizeEmbeddedSlashCommands(f.description.trim()).slice(0, 420)}`);
    }
    if (f.evidence?.trim()) {
      lines.push(`- **源码实证**：${neutralizeEmbeddedSlashCommands(f.evidence.trim()).slice(0, 260)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function buildMegaBatchWorkerImplementerPrompt(opts: {
  projectName: string;
  branchName: string | null;
  megaBatch: MegaBatchContext;
  shard: MegaBatchShardReceipt;
  totalShards: number;
  shardFindings: ReadonlyArray<MegaBatchFindingInput>;
  siblingLockedFiles: ReadonlyArray<string>;
  planSpec: PlanSpecArtifact;
  reworkIssues?: string[];
}): string {
  const safeProj = neutralizeEmbeddedSlashCommands(opts.projectName);
  const shardLines = opts.shardFindings.map((f, idx) =>
    [
      `  ${idx + 1}. \`${f.id}\` [${f.severity.toUpperCase()} · ${f.surface}] **${neutralizeEmbeddedSlashCommands(f.title)}**`,
      `     - 文件：${f.filePaths.map((p) => `\`${p}\``).join(', ') || '（按白名单定位）'}`,
      `     - 详情：${neutralizeEmbeddedSlashCommands(f.description || '').slice(0, 300)}`,
      ...(f.evidence ? [`     - 实证：${neutralizeEmbeddedSlashCommands(f.evidence).slice(0, 200)}`] : []),
    ].join('\n'),
  );
  return [
    `【6 角色大问题并行修复 · 阶段 ③ 并行子 Worker \`${opts.shard.shardId}\` (${opts.shard.shardIndex + 1}/${opts.totalShards}) · ${safeProj}】`,
    `共享隔离分支：\`${opts.branchName || 'worktree'}\` · 总批次规模：${opts.megaBatch.findingCount} 项（清单路径：\`${opts.megaBatch.manifestPath}\`）`,
    `当前子分片职责：**${neutralizeEmbeddedSlashCommands(opts.shard.title)}**`,
    `分片目标：${neutralizeEmbeddedSlashCommands(opts.shard.goal)}`,
    '',
    '### ⚠ 同 Worktree 并行文件隔离硬红线（严禁越界写冲突！）',
    `- **本分片独占允许修改的生产文件白名单（仅可改这些文件及对应 \`*.test.*\` 单测）**：${opts.shard.allowedFiles.length > 0 ? opts.shard.allowedFiles.map((f) => `\`${f}\``).join(', ') : '（请严格限定在本分片问题对应的文件内）'}`,
    ...(opts.siblingLockedFiles.length > 0
      ? [
          `- **同沙箱并行兄弟 Worker 正在编辑的文件（严禁触碰、严禁执行 \`git checkout\` / \`git reset\` / 格式化全仓！）**：${opts.siblingLockedFiles.slice(0, 24).map((f) => `\`${f}\``).join(', ')}`,
        ]
      : []),
    '- 你与其他并行 Worker 共享同一个 git worktree，但文件集合完全互斥；只需高质完成本分片认领的问题并跑本分片相关定向快测即可，阶段 ④⑤⑥ 会统一对整批大问题做一次全局盲审、全量定向测试与总结。',
    '',
    `### 本分片负责修复的问题清单（共 ${opts.shardFindings.length} 项，完整 50 项上下文见 \`${opts.megaBatch.manifestPath}\`）`,
    ...shardLines,
    '',
    ...(opts.reworkIssues && opts.reworkIssues.length > 0
      ? [
          '### 重试/修复提示',
          ...opts.reworkIssues.map((iss, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(iss)}`),
          '',
        ]
      : []),
    ...(opts.shard.targetedTests.length > 0
      ? [
          '### 建议本分片定向快测命令',
          ...opts.shard.targetedTests.map((c) => `  - \`${c}\``),
          '',
        ]
      : []),
    '### 收口输出要求',
    '1. 逐项彻底根因修复本分片清单中的全部真实问题（若核实某项在当前代码已修复，请在 summary 中注明 ID，无需无意义改动）。',
    '2. 严守 `AGENTS.md` 硬不变量，严禁执行 `git reset --hard` / `git checkout --` 覆盖同沙箱其他 Worker 改动，严禁写入密钥字面量或触发 `／handoff`。',
    '3. 完成后在回复末尾必须输出严格合法的 `<IMPLEMENT_REPORT_JSON>`：',
    '<IMPLEMENT_REPORT_JSON>',
    '{"summary":"简明中文摘要（注明已修复及已确认无需修改的问题 ID）","touchedFiles":["本分片实际改动的文件相对路径"],"selfTestNotes":"定向自测命令与结果"}',
    '</IMPLEMENT_REPORT_JSON>',
  ].join('\n');
}

export function parsePlanSpecFromText(
  raw: string,
  fallbackNode?:
    | (Pick<
        ProjectFeatureNodeView,
        'title' | 'defaultTrack' | 'webPaths' | 'cloudPaths' | 'hostPaths' | 'testSuites'
      > &
        Partial<Pick<ProjectFeatureNodeView, 'microSpec'>>)
    | null,
  scanFindings?: ReadonlyArray<Pick<ScanReportFinding, 'filePaths'>> | null,
  parseOpts?: { isMegaBatch?: boolean; claimedFindingCount?: number } | null,
): PlanSpecArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'PLAN_SPEC_JSON');
  if (!obj) return null;
  const isMegaBatch = Boolean(parseOpts?.isMegaBatch || Array.isArray(obj.megaShards));
  const nonFrontendFallback = isNonFrontendFeatureSlice(
    fallbackNode ?? null,
    fallbackNode?.microSpec ?? null,
  );
  const ckRaw = String(obj.changeKind ?? '').trim().toLowerCase();
  const changeKind: OptimizationChangeKind =
    ckRaw === 'ui_ux' ||
    ckRaw === 'arch_consolidation' ||
    ckRaw === 'bug_boundary' ||
    ckRaw === 'test_gap'
      ? ckRaw
      : !nonFrontendFallback && fallbackNode?.defaultTrack === 'ui_review_card'
        ? 'ui_ux'
        : 'bug_boundary';
  const title = neutralizeEmbeddedSlashCommands(
    String(obj.title ?? fallbackNode?.title ?? '功能节点根因优化方案').trim(),
  ).slice(0, 200);
  const rootCause = neutralizeEmbeddedSlashCommands(String(obj.rootCause ?? '').trim()).slice(
    0,
    600,
  );
  const antiBandAidCheck = neutralizeEmbeddedSlashCommands(
    String(obj.antiBandAidCheck ?? '').trim(),
  ).slice(0, 400);
  const selectedFindingIndices: number[] = [];
  if (Array.isArray(obj.selectedFindingIndices)) {
    const seenIdx = new Set<number>();
    const maxIndices = isMegaBatch ? MAX_MEGA_BATCH_FINDINGS : 8;
    const maxIndexVal = isMegaBatch ? MAX_MEGA_BATCH_FINDINGS : 16;
    for (const item of obj.selectedFindingIndices) {
      const idx = typeof item === 'number' ? item : Number(item);
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxIndexVal || seenIdx.has(idx)) continue;
      seenIdx.add(idx);
      selectedFindingIndices.push(idx);
      if (selectedFindingIndices.length >= maxIndices) break;
    }
  }
  const rawAllowedFiles = cleanRelFileList(
    obj.allowedFiles,
    isMegaBatch ? MAX_MEGA_BATCH_PROD_FILES + 20 : 20,
  );
  let allowedFiles = capPlanAllowedFiles(rawAllowedFiles, {
    fallbackNode: fallbackNode ?? null,
    scanFindings: scanFindings ?? null,
    selectedFindingIndices,
    maxProdFiles: isMegaBatch ? MAX_MEGA_BATCH_PROD_FILES : MAX_PLAN_ALLOWED_PROD_FILES,
    allowCrossLayer: isMegaBatch,
  });
  const nonGoals = cleanStringList(obj.nonGoals, 8, 220);
  const sevenStateContract = neutralizeEmbeddedSlashCommands(
    String(obj.sevenStateContract ?? '').trim(),
  ).slice(0, 480);
  let targetedTests = cleanStringList(obj.targetedTests, isMegaBatch ? 16 : 8, 240).filter(
    (cmd) => !isForbiddenPerSliceSlowE2eCommand(cmd),
  );
  let coreLoopChecklist = cleanStringList(obj.coreLoopChecklist, 6, 220);

  const parsedMegaShards: MegaBatchShardSpec[] = [];
  if (isMegaBatch && Array.isArray(obj.megaShards)) {
    for (let i = 0; i < obj.megaShards.length && parsedMegaShards.length < MAX_MEGA_BATCH_SHARDS; i++) {
      const item = obj.megaShards[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const shardTitle = neutralizeEmbeddedSlashCommands(
        String(rec.title ?? rec.name ?? '').trim(),
      ).slice(0, 180);
      const shardAllowed = capPlanAllowedFiles(
        cleanRelFileList(rec.allowedFiles, MAX_MEGA_SHARD_PROD_FILES + 8),
        {
          fallbackNode: fallbackNode ?? null,
          scanFindings: scanFindings ?? null,
          maxProdFiles: MAX_MEGA_SHARD_PROD_FILES,
          allowCrossLayer: true,
        },
      );
      const shardFindingIds = cleanStringList(rec.findingIds, MAX_MEGA_BATCH_FINDINGS, 80);
      if (!shardTitle && shardAllowed.length === 0 && shardFindingIds.length === 0) continue;
      const rawShardId = neutralizeEmbeddedSlashCommands(String(rec.shardId ?? '').trim()).slice(0, 16);
      const shardId = /^W\d+$/i.test(rawShardId)
        ? rawShardId.toUpperCase()
        : `W${parsedMegaShards.length + 1}`;
      const shardGoal = neutralizeEmbeddedSlashCommands(
        String(rec.goal ?? rec.summary ?? shardTitle).trim(),
      ).slice(0, 400);
      const shardTests = cleanStringList(rec.targetedTests, 6, 240).filter(
        (cmd) => !isForbiddenPerSliceSlowE2eCommand(cmd),
      );
      parsedMegaShards.push({
        shardId,
        title: shardTitle || `并行分片 ${shardId}`,
        goal: shardGoal || shardTitle || `修复分片 ${shardId} 认领问题`,
        findingIds: shardFindingIds,
        allowedFiles: shardAllowed,
        targetedTests: shardTests,
      });
    }
  }
  const megaShards =
    parsedMegaShards.length > 0
      ? parsedMegaShards.map((s, idx) => ({ ...s, shardId: `W${idx + 1}` }))
      : undefined;
  if (megaShards) {
    const unionAllowed = Array.from(
      new Set([...allowedFiles, ...megaShards.flatMap((s) => s.allowedFiles)]),
    );
    allowedFiles = unionAllowed.slice(0, MAX_MEGA_BATCH_PROD_FILES + 20);
    if (targetedTests.length === 0) {
      targetedTests = Array.from(new Set(megaShards.flatMap((s) => s.targetedTests))).slice(0, 16);
    }
  }

  const parsedEpicSlices: EpicSliceSpec[] = [];
  if (Array.isArray(obj.epicSlices)) {
    for (let i = 0; i < obj.epicSlices.length && parsedEpicSlices.length < MAX_EPIC_SLICES; i++) {
      const item = obj.epicSlices[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const sliceTitle = neutralizeEmbeddedSlashCommands(
        String(rec.title ?? rec.subFeatureTitle ?? '').trim(),
      ).slice(0, 180);
      const sliceAllowed = capPlanAllowedFiles(cleanRelFileList(rec.allowedFiles, 16), {
        fallbackNode: fallbackNode ?? null,
        scanFindings: scanFindings ?? null,
        selectedFindingIndices,
      });
      if (!sliceTitle || sliceAllowed.length === 0) continue;
      const rawId = neutralizeEmbeddedSlashCommands(String(rec.sliceId ?? '').trim()).slice(0, 16);
      const sliceId = /^S\d+$/i.test(rawId) ? rawId.toUpperCase() : `S${parsedEpicSlices.length + 1}`;
      const sliceGoal = neutralizeEmbeddedSlashCommands(
        String(rec.goal ?? rec.rootCause ?? sliceTitle).trim(),
      ).slice(0, 400);
      const sliceChecklist = cleanStringList(rec.coreLoopChecklist, 6, 220);
      const sliceTests = cleanStringList(rec.targetedTests, 6, 240).filter(
        (cmd) => !isForbiddenPerSliceSlowE2eCommand(cmd),
      );
      parsedEpicSlices.push({
        sliceId,
        title: sliceTitle,
        goal: sliceGoal || sliceTitle,
        allowedFiles: sliceAllowed,
        coreLoopChecklist:
          sliceChecklist.length > 0
            ? sliceChecklist
            : coreLoopChecklist.length > 0
              ? coreLoopChecklist
              : [`完成「${sliceTitle}」的核心生命周期、运行时消费与交互反馈闭环（禁只写只读概览壳）`],
        targetedTests: sliceTests,
      });
    }
  }

  // If Architect emitted only 1 slice in `epicSlices`, collapse cleanly to single-slice fast path;
  // if >= 2 ordered slices exist, bind top-level `allowedFiles` / `targetedTests` to Slice 1 for bootstrap compatibility.
  let epicSlices: EpicSliceSpec[] | undefined;
  if (parsedEpicSlices.length === 1) {
    const only = parsedEpicSlices[0]!;
    if (allowedFiles.length === 0) allowedFiles = only.allowedFiles;
    if (coreLoopChecklist.length === 0) coreLoopChecklist = only.coreLoopChecklist;
    if (targetedTests.length === 0) targetedTests = only.targetedTests;
  } else if (parsedEpicSlices.length >= 2) {
    epicSlices = parsedEpicSlices.map((s, idx) => ({ ...s, sliceId: `S${idx + 1}` }));
    allowedFiles = epicSlices[0]!.allowedFiles;
    if (targetedTests.length === 0) {
      targetedTests = epicSlices[0]!.targetedTests;
    }
    if (coreLoopChecklist.length === 0) {
      coreLoopChecklist = epicSlices[0]!.coreLoopChecklist;
    }
  }

  const microSpecCardId =
    typeof obj.microSpecCardId === 'string' && obj.microSpecCardId.trim()
      ? neutralizeEmbeddedSlashCommands(obj.microSpecCardId.trim()).slice(0, 32)
      : null;
  const zeroStubAudit =
    typeof obj.zeroStubAudit === 'string' && obj.zeroStubAudit.trim()
      ? neutralizeEmbeddedSlashCommands(obj.zeroStubAudit.trim()).slice(0, 360)
      : undefined;
  const siblingGuardCheck =
    typeof obj.siblingGuardCheck === 'string' && obj.siblingGuardCheck.trim()
      ? neutralizeEmbeddedSlashCommands(obj.siblingGuardCheck.trim()).slice(0, 360)
      : undefined;

  return {
    changeKind,
    title,
    rootCause: rootCause || '围绕功能节点发现的根因进行收敛修复',
    antiBandAidCheck: antiBandAidCheck || '以状态归并/根因收敛为主，不叠加散装微补丁',
    allowedFiles,
    nonGoals,
    sevenStateContract,
    targetedTests,
    ...(coreLoopChecklist.length > 0 ? { coreLoopChecklist } : {}),
    ...(epicSlices && !megaShards ? { epicSlices } : {}),
    ...(megaShards ? { megaShards } : {}),
    ...(parseOpts?.claimedFindingCount && parseOpts.claimedFindingCount > 0
      ? { megaBatchFindingCount: parseOpts.claimedFindingCount }
      : {}),
    ...(selectedFindingIndices.length > 0 ? { selectedFindingIndices } : {}),
    ...(microSpecCardId ? { microSpecCardId } : {}),
    ...(zeroStubAudit ? { zeroStubAudit } : {}),
    ...(siblingGuardCheck ? { siblingGuardCheck } : {}),
  };
}

/**
 * Projects an Epic multi-slice `PlanSpecArtifact` onto a single active slice (`0 .. K-1`)
 * so Stages ③ / ④ / ⑤ operate strictly on that sub-feature's `allowedFiles`, `goal`,
 * `coreLoopChecklist`, and `targetedTests` while preserving full `K=1` compatibility.
 */
export function resolveActiveSlicePlanSpec(
  planSpec: PlanSpecArtifact,
  sliceIndex = 0,
): PlanSpecArtifact {
  const slices = planSpec.epicSlices;
  if (!Array.isArray(slices) || slices.length < 2) {
    return planSpec;
  }
  const safeIdx = Math.max(0, Math.min(slices.length - 1, sliceIndex));
  const active = slices[safeIdx]!;
  return {
    ...planSpec,
    title: `[${active.sliceId}/${slices.length}] ${active.title}`,
    rootCause: active.goal || planSpec.rootCause,
    allowedFiles: active.allowedFiles,
    coreLoopChecklist: active.coreLoopChecklist,
    targetedTests:
      active.targetedTests.length > 0 ? active.targetedTests : planSpec.targetedTests,
  };
}

export function createInitialEpicSliceReceipts(
  planSpec: PlanSpecArtifact | null | undefined,
): EpicSliceExecutionReceipt[] {
  const slices = planSpec?.epicSlices;
  if (!Array.isArray(slices) || slices.length < 2) return [];
  return slices.map((s, idx) => ({
    sliceIndex: idx,
    sliceId: s.sliceId || `S${idx + 1}`,
    title: s.title,
    goal: s.goal,
    status: idx === 0 ? 'running' : 'pending',
    coreLoopChecklist: [...s.coreLoopChecklist],
    allowedFiles: [...s.allowedFiles],
    touchedFiles: [],
    additions: 0,
    deletions: 0,
  }));
}

export function buildEpicPipelineContext(
  planSpec: PlanSpecArtifact | null | undefined,
  sliceIndex = 0,
  receipts?: ReadonlyArray<EpicSliceExecutionReceipt> | null,
): EpicSlicePromptContext | null {
  const slices = planSpec?.epicSlices;
  if (!planSpec || !Array.isArray(slices) || slices.length < 2) return null;
  const safeIdx = Math.max(0, Math.min(slices.length - 1, sliceIndex));
  const active = slices[safeIdx]!;
  const receiptByIdx = new Map((receipts ?? []).map((r) => [r.sliceIndex, r]));
  const completedSlices: EpicSlicePromptContext['completedSlices'] = [];
  for (let i = 0; i < safeIdx; i++) {
    const sl = slices[i]!;
    const rec = receiptByIdx.get(i);
    completedSlices.push({
      sliceId: sl.sliceId || `S${i + 1}`,
      title: sl.title,
      summary: rec?.implementSummary || rec?.reviewSummary || sl.goal,
      touchedFiles: rec?.touchedFiles?.length ? rec.touchedFiles : sl.allowedFiles,
    });
  }
  const upcomingSlices = slices.slice(safeIdx + 1).map((sl, offset) => ({
    sliceId: sl.sliceId || `S${safeIdx + 2 + offset}`,
    title: sl.title,
  }));
  return {
    sliceIndex: safeIdx,
    totalSlices: slices.length,
    sliceId: active.sliceId || `S${safeIdx + 1}`,
    sliceTitle: active.title,
    epicTitle: planSpec.title,
    completedSlices,
    upcomingSlices,
  };
}

export function parseMicroSpecBatchFromText(
  raw: string,
  parentBatchId: string,
  fallbackSurface: FeatureMicroSpecCard['surfaceKind'] = 'backend_state',
): FeatureMicroSpecCard[] {
  const obj = extractTaggedJsonObject(raw, 'MICRO_SPEC_BATCH_JSON');
  if (!obj) return [];
  const rawCards = Array.isArray(obj.cards) ? obj.cards : [];
  const cards: FeatureMicroSpecCard[] = [];
  const nowIso = new Date().toISOString();
  for (let i = 0; i < rawCards.length && cards.length < 6; i++) {
    const item = rawCards[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const sliceKey = typeof rec.sliceNodeKey === 'string' ? rec.sliceNodeKey.trim() : '';
    const cardId =
      typeof rec.cardId === 'string' && rec.cardId.trim() ? rec.cardId.trim() : `S-${i + 1}`;
    if (!sliceKey && !cardId) continue;
    cards.push(
      sanitizeFeatureMicroSpecCard(
        {
          ...rec,
          source: 'ai_synthesized',
          updatedAt: nowIso,
        },
        {
          cardId,
          batchId: parentBatchId,
          sliceNodeKey: sliceKey || parentBatchId,
          title: typeof rec.title === 'string' ? rec.title : cardId,
          surfaceKind: fallbackSurface,
          source: 'ai_synthesized',
        },
      ),
    );
  }
  return cards;
}

export function formatMicroSpecContextMarkdown(
  activeCard?: FeatureMicroSpecCard | null,
  siblingSummaries?: ReadonlyArray<SiblingMicroSpecSummary>,
): string {
  const lines: string[] = [];
  if (activeCard) {
    lines.push(
      `### 本轮锚定微规格卡（\`${activeCard.cardId}\` · ${neutralizeEmbeddedSlashCommands(activeCard.title)} · \`${activeCard.surfaceKind}\`）`,
    );
    if (activeCard.scenarios.length > 0) {
      lines.push(`- **场景 (UC)**：${activeCard.scenarios.join('；')}`);
    }
    if (activeCard.nonGoals.length > 0) {
      lines.push(`- **明确不做边界 (B)**：${activeCard.nonGoals.join('；')}`);
    }
    if (activeCard.thresholdsAndErrors.length > 0) {
      lines.push(`- **数值阈值与错误恢复 (FD)**：${activeCard.thresholdsAndErrors.join('；')}`);
    }
    const m = activeCard.sevenStateMatrix;
    lines.push('- **七态契约矩阵 (7-State)**：');
    lines.push(`  - Empty: ${m.empty}`);
    lines.push(`  - Loading: ${m.loading}`);
    lines.push(`  - Ready: ${m.ready}`);
    lines.push(`  - Streaming/Burst: ${m.streaming}`);
    lines.push(`  - Offline/Queued: ${m.offlineQueued}`);
    lines.push(`  - Error-Recoverable: ${m.errorRecoverable}`);
    lines.push(`  - Guarded/Disabled: ${m.guardedDisabled}`);
    if (activeCard.zeroStubControls.length > 0) {
      lines.push(`- **Zero-Stub 控件契约**：${activeCard.zeroStubControls.join('；')}`);
    }
    if (activeCard.tier1VerifyCommands.length > 0) {
      lines.push(
        `- **Tier-1 快测内环 (<10s · 禁逐卡重型浏览器 E2E)**：${activeCard.tier1VerifyCommands.map((c) => `\`${c}\``).join(' ; ')}`,
      );
    }
  }
  const siblingLines: string[] = [];
  if (siblingSummaries && siblingSummaries.length > 0) {
    for (const s of siblingSummaries.slice(0, 4)) {
      siblingLines.push(
        `  - **${s.cardId} (${neutralizeEmbeddedSlashCommands(s.title)})**：${neutralizeEmbeddedSlashCommands(s.keyInvariant)}${s.nonGoals.length > 0 ? `｜不碰：${s.nonGoals[0]}` : ''}`,
      );
    }
  } else if (activeCard && activeCard.siblingInvariants.length > 0) {
    for (const inv of activeCard.siblingInvariants.slice(0, 4)) {
      siblingLines.push(`  - ${neutralizeEmbeddedSlashCommands(inv)}`);
    }
  }
  if (siblingLines.length > 0) {
    lines.push('');
    lines.push('### 同模块整批微规格卡邻卡护栏（严禁修本切片时破坏以下邻卡不变量）');
    lines.push(...siblingLines);
  }
  return lines.join('\n');
}

export function parseImplementReportFromText(raw: string): ImplementReportArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'IMPLEMENT_REPORT_JSON');
  if (!obj) return null;
  return {
    summary: neutralizeEmbeddedSlashCommands(String(obj.summary ?? '').trim()).slice(0, 600),
    touchedFiles: cleanRelFileList(obj.touchedFiles, 24),
    selfTestNotes: neutralizeEmbeddedSlashCommands(String(obj.selfTestNotes ?? '').trim()).slice(
      0,
      400,
    ),
  };
}

export function parseDeferredFindingsList(
  raw: unknown,
  maxItems = 4,
): DeferredOptimizationFindingItem[] {
  const deferredFindings: DeferredOptimizationFindingItem[] = [];
  if (!Array.isArray(raw)) return deferredFindings;
  for (const item of raw.slice(0, maxItems)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = neutralizeEmbeddedSlashCommands(String(rec.title ?? '').trim()).slice(0, 180);
    const filePaths = cleanRelFileList(rec.filePaths, 6);
    if (!title || filePaths.length === 0) continue;
    const surfRaw = String(rec.surface ?? 'boundary').toLowerCase();
    const sevRaw = String(rec.severity ?? 'medium').toLowerCase();
    deferredFindings.push({
      title,
      description: neutralizeEmbeddedSlashCommands(String(rec.description ?? title).trim()).slice(
        0,
        420,
      ),
      evidence: neutralizeEmbeddedSlashCommands(String(rec.evidence ?? '').trim()).slice(0, 260),
      filePaths,
      surface: (['ui_ux', 'cloud', 'host', 'tests', 'boundary'].includes(surfRaw)
        ? surfRaw
        : 'boundary') as 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary',
      severity: sevRaw === 'high' || sevRaw === 'low' ? sevRaw : 'medium',
      disposalTrack: rec.disposalTrack === 'ui_review_card' ? 'ui_review_card' : 'auto_fix',
    });
  }
  return deferredFindings;
}

export function parseReviewVerdictFromText(raw: string): ReviewVerdictArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'REVIEW_VERDICT_JSON');
  if (!obj) return null;
  const rawVerdict = String(obj.verdict).trim().toUpperCase();
  if (rawVerdict !== 'PASS' && rawVerdict !== 'REWORK') return null;
  const issues = cleanStringList(obj.issues, 10, 320);
  const coreLoopCompleteOk =
    typeof obj.coreLoopCompleteOk === 'boolean' ? obj.coreLoopCompleteOk : undefined;
  const verdict: 'PASS' | 'REWORK' =
    rawVerdict === 'REWORK' || coreLoopCompleteOk === false ? 'REWORK' : 'PASS';
  const hasDeterministicBlocker =
    typeof obj.hasDeterministicBlocker === 'boolean'
      ? obj.hasDeterministicBlocker
      : coreLoopCompleteOk === false
        ? true
        : undefined;
  const deferredFindings = parseDeferredFindingsList(obj.deferredFindings, 4);
  const resolvedFindingIds = cleanStringList(obj.resolvedFindingIds, MAX_MEGA_BATCH_FINDINGS, 80);
  const alreadyFixedFindingIds = cleanStringList(
    obj.alreadyFixedFindingIds,
    MAX_MEGA_BATCH_FINDINGS,
    80,
  );
  return {
    verdict,
    summary: neutralizeEmbeddedSlashCommands(String(obj.summary ?? '').trim()).slice(0, 500),
    scopeOk: obj.scopeOk !== false,
    antiBandAidOk: obj.antiBandAidOk !== false,
    ...(coreLoopCompleteOk !== undefined ? { coreLoopCompleteOk } : {}),
    ...(hasDeterministicBlocker !== undefined ? { hasDeterministicBlocker } : {}),
    issues:
      coreLoopCompleteOk === false && issues.length === 0
        ? ['子功能主业务闭环未写完整（coreLoopCompleteOk=false），请补齐契约声明的完整生命周期与运行时消费，禁止只交概览壳子']
        : issues,
    ...(resolvedFindingIds.length > 0 ? { resolvedFindingIds } : {}),
    ...(alreadyFixedFindingIds.length > 0 ? { alreadyFixedFindingIds } : {}),
    ...(deferredFindings.length > 0 ? { deferredFindings } : {}),
  };
}

export function parseTestVerdictFromText(raw: string): TestVerdictArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'TEST_VERDICT_JSON');
  if (!obj) return null;
  const verdict = String(obj.verdict).trim().toUpperCase();
  if (verdict !== 'PASS' && verdict !== 'REWORK') return null;
  const issues = cleanStringList(obj.issues, 10, 320);
  const deferredFindings = parseDeferredFindingsList(obj.deferredFindings, 4);
  return {
    verdict,
    summary: neutralizeEmbeddedSlashCommands(String(obj.summary ?? '').trim()).slice(0, 500),
    executedCommands: cleanStringList(obj.executedCommands, 8, 220),
    addedTests: cleanRelFileList(obj.addedTests, 12),
    issues,
    ...(deferredFindings.length > 0 ? { deferredFindings } : {}),
  };
}

export function parseEvolverDeclarativeCheckWithReason(raw: unknown): {
  spec: EvolverDeclarativeCheckSpec | null;
  rejectedReason: string | null;
} {
  if (raw === null || raw === undefined) return { spec: null, rejectedReason: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { spec: null, rejectedReason: 'invalid_declarative_check_shape' };
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.pathPrefix !== 'string' ||
    typeof rec.regex !== 'string' ||
    typeof rec.reason !== 'string'
  ) {
    return { spec: null, rejectedReason: 'non_string_declarative_check_field' };
  }
  const pathPrefix = rec.pathPrefix
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .trim()
    .slice(0, 120);
  if (!pathPrefix || pathPrefix.includes('..')) {
    return { spec: null, rejectedReason: 'invalid_path_prefix' };
  }
  const excludeRaw =
    typeof rec.excludePathPrefix === 'string'
      ? rec.excludePathPrefix
          .replace(/\\/g, '/')
          .replace(/^\.\//, '')
          .replace(/^\/+/, '')
          .trim()
          .slice(0, 120)
      : '';
  if (excludeRaw && excludeRaw.includes('..')) {
    return { spec: null, rejectedReason: 'invalid_exclude_path_prefix' };
  }
  const regexRaw = rec.regex.trim();
  const reason = neutralizeEmbeddedSlashCommands(rec.reason.trim()).slice(0, 220);
  if (!regexRaw || !reason) {
    return { spec: null, rejectedReason: 'missing_regex_or_reason' };
  }
  const check = isSafeRegexPattern(regexRaw);
  if (!check.ok) {
    return { spec: null, rejectedReason: check.reason || 'unsafe_regex' };
  }
  return {
    spec: {
      pathPrefix,
      ...(excludeRaw ? { excludePathPrefix: excludeRaw } : {}),
      regex: regexRaw,
      reason,
    },
    rejectedReason: null,
  };
}

export function parseEvolverDeclarativeCheck(
  raw: unknown,
): EvolverDeclarativeCheckSpec | null {
  return parseEvolverDeclarativeCheckWithReason(raw).spec;
}

export function parseEvolverFeedbackFromText(raw: string): EvolverFeedbackArtifact | null {
  const obj = extractTaggedJsonObject(raw, 'EVOLVER_FEEDBACK_JSON');
  if (!obj) return null;
  const rawScore = Number(obj.nodeHealthScore);
  const nodeHealthScore = Number.isFinite(rawScore)
    ? Math.max(0, Math.min(100, Math.round(rawScore)))
    : 90;
  const summary = neutralizeEmbeddedSlashCommands(String(obj.summary ?? '').trim()).slice(0, 500);
  const lessonTitle =
    typeof obj.lessonTitle === 'string' && obj.lessonTitle.trim()
      ? neutralizeEmbeddedSlashCommands(obj.lessonTitle.trim()).slice(0, 160)
      : null;
  const lessonRootCause =
    typeof obj.lessonRootCause === 'string' && obj.lessonRootCause.trim()
      ? neutralizeEmbeddedSlashCommands(obj.lessonRootCause.trim()).slice(0, 400)
      : null;
  const lessonFixSummary =
    typeof obj.lessonFixSummary === 'string' && obj.lessonFixSummary.trim()
      ? neutralizeEmbeddedSlashCommands(obj.lessonFixSummary.trim()).slice(0, 400)
      : null;
  const lessonRuleMarkdown =
    typeof obj.lessonRuleMarkdown === 'string' && obj.lessonRuleMarkdown.trim()
      ? neutralizeEmbeddedSlashCommands(obj.lessonRuleMarkdown.trim()).slice(0, 2000)
      : null;
  const declParsed = parseEvolverDeclarativeCheckWithReason(
    obj.lessonDeclarativeCheck ?? obj.declarativeCheckJson,
  );
  const deferredFindings = parseDeferredFindingsList(obj.deferredFindings, 4);
  const resolvedFindingIds = cleanStringList(obj.resolvedFindingIds, MAX_MEGA_BATCH_FINDINGS, 80);
  const alreadyFixedFindingIds = cleanStringList(
    obj.alreadyFixedFindingIds,
    MAX_MEGA_BATCH_FINDINGS,
    80,
  );
  return {
    nodeHealthScore,
    summary,
    lessonTitle,
    lessonRootCause,
    lessonFixSummary,
    lessonRuleMarkdown,
    ...(declParsed.spec ? { lessonDeclarativeCheck: declParsed.spec } : {}),
    ...(declParsed.rejectedReason
      ? { lessonDeclarativeCheckRejectedReason: declParsed.rejectedReason }
      : {}),
    ...(resolvedFindingIds.length > 0 ? { resolvedFindingIds } : {}),
    ...(alreadyFixedFindingIds.length > 0 ? { alreadyFixedFindingIds } : {}),
    deferredFindings,
  };
}

export function createInitialPipelineStages(): OptimizationStageRecord[] {
  return OPTIMIZATION_AGENT_ROLES.map((role) => ({
    role,
    status: 'pending',
    round: 0,
  }));
}

export function updatePipelineStage(
  stages: ReadonlyArray<OptimizationStageRecord>,
  role: OptimizationAgentRole,
  patch: Partial<OptimizationStageRecord> & { status: OptimizationStageStatus },
): OptimizationStageRecord[] {
  const base =
    stages.length > 0
      ? stages.map((s) => ({ ...s }))
      : createInitialPipelineStages();
  const idx = base.findIndex((s) => s.role === role);
  if (idx >= 0) {
    const prev = base[idx]!;
    const prevCumulative =
      typeof prev.cumulativeDurationMs === 'number' && Number.isFinite(prev.cumulativeDurationMs)
        ? prev.cumulativeDurationMs
        : typeof prev.durationMs === 'number' && Number.isFinite(prev.durationMs)
          ? prev.durationMs
          : 0;
    const addedDuration =
      typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs) && patch.durationMs >= 0
        ? patch.durationMs
        : null;
    const nextCumulative =
      addedDuration !== null
        ? prevCumulative + addedDuration
        : prevCumulative > 0
          ? prevCumulative
          : prev.cumulativeDurationMs;
    const prevAttempts =
      typeof prev.attemptCount === 'number' && Number.isFinite(prev.attemptCount)
        ? prev.attemptCount
        : prev.sessionId
          ? 1
          : 0;
    const nextAttempts =
      patch.status === 'running' ? prevAttempts + 1 : prevAttempts || undefined;
    base[idx] = {
      ...prev,
      ...patch,
      role,
      ...(nextCumulative !== undefined ? { cumulativeDurationMs: nextCumulative } : {}),
      ...(nextAttempts !== undefined ? { attemptCount: nextAttempts } : {}),
    };
  } else {
    const initialAttempts = patch.status === 'running' ? 1 : undefined;
    const initialCumulative =
      typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs) && patch.durationMs >= 0
        ? patch.durationMs
        : undefined;
    base.push({
      role,
      round: 0,
      ...patch,
      ...(initialCumulative !== undefined ? { cumulativeDurationMs: initialCumulative } : {}),
      ...(initialAttempts !== undefined ? { attemptCount: initialAttempts } : {}),
    });
  }
  return base;
}

/**
 * Verifies that `③ Implementer` stayed within `planSpec.allowedFiles` (allowing test files,
 * directory prefixes declared in `allowedFiles`, and required co-change companions like
 * CLAUDE.md/GEMINI.md or SettingsPage.tsx).
 */
export function findOutOfScopeTouchedFiles(
  touchedPaths: ReadonlyArray<string>,
  allowedFiles: ReadonlyArray<string>,
  isTestFn: (p: string) => boolean,
  coChangeCompanions: ReadonlyArray<string> = ['CLAUDE.md', 'GEMINI.md'],
): string[] {
  if (allowedFiles.length === 0) return [];
  const normAllowed = allowedFiles
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim())
    .filter(Boolean);
  const allowsWebFrontend = normAllowed.some((p) => p.startsWith('apps/web/'));
  const companionSet = new Set(coChangeCompanions.map((c) => c.toLowerCase()));

  const outOfScope: string[] = [];
  for (const raw of touchedPaths) {
    const clean = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!clean) continue;
    if (isTestFn(clean)) continue;
    if (companionSet.has(clean.toLowerCase())) continue;
    if (
      allowsWebFrontend &&
      (clean === 'apps/web/src/styles/theme.css' ||
        (clean.startsWith('apps/web/src/styles/') && clean.endsWith('.css')))
    ) {
      continue;
    }
    const matched = normAllowed.some((allowed) => {
      if (allowed.endsWith('/')) return clean.startsWith(allowed);
      return clean === allowed || clean.startsWith(`${allowed}/`);
    });
    if (!matched) {
      outOfScope.push(clean);
    }
  }
  return outOfScope;
}

/**
 * Deterministically detects when Stage ④ Reviewer rejects a clean, in-scope diff
 * ONLY by demanding changes to production files outside `planSpec.allowedFiles`
 * (e.g. asking for whitelist expansion on an excluded `nonGoal` file such as
 * `apps/cloud/src/workflows/engine.ts` when `allowedFiles` is `["apps/cloud/src/quotas/routes.ts"]`).
 */
export function isOutOfScopeReviewDemand(
  issues: ReadonlyArray<string>,
  allowedFiles: ReadonlyArray<string>,
  isTestFn: (p: string) => boolean,
): boolean {
  if (issues.length === 0 || allowedFiles.length === 0) return false;
  const normAllowed = allowedFiles
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
    .filter(Boolean);
  if (normAllowed.length === 0) return false;
  const allowedSuffixes = Array.from(
    new Set(
      normAllowed.flatMap((ap) => {
        if (ap.endsWith('/')) return [ap];
        const parts = ap.split('/').filter(Boolean);
        return parts.length >= 2 ? [ap, `${parts[parts.length - 2]}/${parts[parts.length - 1]}`] : [ap];
      }),
    ),
  );
  const pathPattern = /(?:apps|host|packages|scripts)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g;
  for (const rawIssue of issues) {
    const clean = String(rawIssue ?? '').trim();
    if (!clean) return false;
    const prodPaths = Array.from(clean.matchAll(pathPattern))
      .map((m) => m[0]!.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
      .filter((p) => p.length > 0 && !isTestFn(p));
    if (prodPaths.length === 0) return false;
    const touchesAllowed = prodPaths.some((p) =>
      normAllowed.some((ap) =>
        ap.endsWith('/') ? p.startsWith(ap) : p === ap || p.startsWith(`${ap}/`),
      ),
    );
    if (touchesAllowed) return false;
    const issueLower = clean.replace(/\\/g, '/').toLowerCase();
    if (allowedSuffixes.some((sfx) => sfx.length >= 5 && issueLower.includes(sfx))) {
      return false;
    }
  }
  return true;
}

export interface UserFeedbackPipelineContext {
  feedbackId: string;
  kind: 'bug' | 'optimization';
  message: string;
  contextSummary?: string | null;
  stagedAttachmentPaths?: string[];
}

export function formatUserFeedbackContextMarkdown(
  userFeedback?: UserFeedbackPipelineContext | null,
): string {
  if (!userFeedback || !userFeedback.message.trim()) return '';
  const kindLabel = userFeedback.kind === 'optimization' ? '体验优化建议' : '使用问题修复';
  const safeMessage = neutralizeEmbeddedSlashCommands(
    redactLearningSecrets(userFeedback.message.trim()).text,
  ).slice(0, 3000);
  const lines = [
    `### 用户主动提交的反馈单（优先级最高 · \`${userFeedback.feedbackId}\` · ${kindLabel}）`,
    `- **原始反馈内容**：${safeMessage}`,
  ];
  if (userFeedback.contextSummary?.trim()) {
    lines.push(
      `- **页面运行上下文**：${neutralizeEmbeddedSlashCommands(redactLearningSecrets(userFeedback.contextSummary.trim()).text).slice(0, 600)}`,
    );
  }
  if (userFeedback.stagedAttachmentPaths && userFeedback.stagedAttachmentPaths.length > 0) {
    lines.push(
      `- **附带截图文件（已落盘至隔离沙箱 git-excluded 目录，请务必结合截图定位）**：${userFeedback.stagedAttachmentPaths.map((p) => `\`${p}\``).join(', ')}`,
    );
  }
  lines.push(
    '- **反馈详情文件**：`.agents/task/feedback-brief.md`（若需完整回看原始描述与截图清单可直接读取）。',
    '- **要求**：本次任务由用户主动点击页面悬浮反馈按钮发起，请直接围绕上述反馈定位真实根因并实施修复/优化（如根因位于预选功能节点之外的关联文件，允许跨文件准确检索并纳入方案白名单），收口时输出面向用户的清晰中文修复结论。',
  );
  return lines.join('\n');
}

export function buildScannerRolePrompt(opts: {
  projectName: string;
  branchName: string | null;
  featureNode: ProjectFeatureNodeView;
  activeMicroSpecCard?: FeatureMicroSpecCard | null;
  siblingMicroSpecs?: ReadonlyArray<SiblingMicroSpecSummary>;
  auditDimensionTitle: string;
  auditDimensionIndex: number;
  totalDimensions: number;
  disposalPolicy: 'auto_merge_low_risk' | 'review_card';
  claimedLines: string[];
  existingModuleFindingLines?: string[];
  foundationBrief: string;
  digestMd: string;
  hotspotLines: string[];
  blacklistEntries: unknown[];
  customFocus?: string | null;
  userFeedback?: UserFeedbackPipelineContext | null;
  megaBatch?: MegaBatchContext | null;
}): string {
  const safeProject = neutralizeEmbeddedSlashCommands(opts.projectName);
  const safeNodeTitle = neutralizeEmbeddedSlashCommands(opts.featureNode.title);
  const safeDim = neutralizeEmbeddedSlashCommands(opts.auditDimensionTitle);
  const allPaths = [
    ...opts.featureNode.webPaths.map((p) => `Web: \`${p}\``),
    ...opts.featureNode.cloudPaths.map((p) => `Cloud: \`${p}\``),
    ...opts.featureNode.hostPaths.map((p) => `Host: \`${p}\``),
  ];
  const ownPathSet = new Set(
    [
      ...opts.featureNode.webPaths,
      ...opts.featureNode.cloudPaths,
      ...opts.featureNode.hostPaths,
    ].map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase()),
  );
  const siblingCoScanLines: string[] = [];
  for (const sib of (opts.siblingMicroSpecs ?? []).slice(0, 4)) {
    const rawPaths = [
      ...(sib.webPaths ?? []).map((p) => ({ kind: 'Web', path: p })),
      ...(sib.cloudPaths ?? []).map((p) => ({ kind: 'Cloud', path: p })),
      ...(sib.hostPaths ?? []).map((p) => ({ kind: 'Host', path: p })),
    ];
    const uniqueSibPaths: string[] = [];
    for (const item of rawPaths) {
      const norm = item.path.replace(/\\/g, '/').replace(/^\.\//, '').trim();
      if (!norm || ownPathSet.has(norm.toLowerCase())) continue;
      ownPathSet.add(norm.toLowerCase());
      uniqueSibPaths.push(`${item.kind}: \`${norm}\``);
    }
    if (uniqueSibPaths.length > 0) {
      siblingCoScanLines.push(
        `  - **${sib.cardId} (${neutralizeEmbeddedSlashCommands(sib.title)} · \`${sib.sliceNodeKey}\`)**：${uniqueSibPaths.join(' / ')}`,
      );
    }
  }
  const microSpecBlock = formatMicroSpecContextMarkdown(
    opts.activeMicroSpecCard ?? opts.featureNode.microSpec,
    opts.siblingMicroSpecs,
  );
  const userFeedbackBlock = formatUserFeedbackContextMarkdown(opts.userFeedback);

  if (opts.megaBatch?.enabled) {
    const mb = opts.megaBatch;
    const roundLabel =
      mb.batchIndex && mb.totalPlannedBatches
        ? `第 ${mb.batchIndex}/${mb.totalPlannedBatches} 轮串行大批次`
        : '单沙箱大问题批次';
    return [
      `【6 角色大问题并行修复 · 阶段 ① 扫描与去重核验 Agent (Scanner · 只读) · ${safeProject}】`,
      `隔离分支：\`${opts.branchName || 'worktree'}\` · ${roundLabel} · 本批共合并 **${mb.findingCount}** 项待修问题 · 同 Worktree 内并行上限 **${mb.inWorktreeConcurrency}** 路`,
      `完整问题清单已落盘至隔离工作区：\`${mb.manifestPath}\`（git-excluded，严禁修改）。`,
      '',
      ...(opts.claimedLines.length > 0
        ? ['### 本轮合并认领问题索引（完整明细请直接 `read_file` 阅读 `' + mb.manifestPath + '`）', ...opts.claimedLines, '']
        : []),
      ...(opts.foundationBrief ? [opts.foundationBrief, ''] : []),
      '### 阶段 ① 大批次扫描 Agent 职责（只读核验去重，严禁改文件！）',
      `1. 请优先 \`read_file\` 读取 \`${mb.manifestPath}\`，对照当前 HEAD 源码快速核验这 **${mb.findingCount}** 项待修问题，**严禁修改、新建或删除任何文件**，也**严禁浪费时间全仓另扫新问题**！`,
      '2. 识别哪些问题已在当前分支修复或已过时，将它们的精确 ID 列入 `alreadyFixedFindingIds`（Cloud 将直接关闭已修复项避免重复返工）。',
      '3. 将仍需本轮修复的真实问题按模块/文件聚类汇总在 `findings`（可归纳为 1–10 个高密度模块集群，并保留准确 `filePaths`），供阶段 ② Architect 切分为文件互斥的并行分片。',
      '4. 若全部条目均已修复无需任何改动，输出 `"verdict": "HEALTHY_NOOP"` 并把所有已修复 ID 填入 `alreadyFixedFindingIds`；否则输出 `"verdict": "NEEDS_OPTIMIZATION"`。',
      '5. 在回复末尾必须输出严格合法的 `<SCAN_REPORT_JSON>`：',
      '<SCAN_REPORT_JSON>',
      '{"verdict":"NEEDS_OPTIMIZATION | HEALTHY_NOOP","healthScore":0-100,"summary":"简明中文大问题核验总结","alreadyFixedFindingIds":["已修复的问题ID"],"findings":[{"title":"模块聚类/核心缺陷标题","severity":"high|medium|low","surface":"ui_ux|cloud|host|tests|boundary","filePaths":["真实相对路径"],"evidence":"文件与行号实证","description":"涉及的问题ID与根因说明"}]}',
      '</SCAN_REPORT_JSON>',
    ].join('\n');
  }

  return [
    `【6 角色多 Agent 自优化 · 阶段 ① 扫描 Agent (Scanner · L2 整批只读联扫) · ${safeProject}】`,
    ...(userFeedbackBlock ? ['', userFeedbackBlock] : []),
    `目标功能域：${neutralizeEmbeddedSlashCommands(opts.featureNode.domainTitle)}`,
    `目标主锚节点：\`${opts.featureNode.nodeKey}\`（层级 L${opts.featureNode.depth ?? 2}）— **${safeNodeTitle}**`,
    `节点说明：${neutralizeEmbeddedSlashCommands(opts.featureNode.description)}`,
    `隔离分支：\`${opts.branchName || 'worktree'}\` · 对应审计维度 ${opts.auditDimensionIndex + 1}/${opts.totalDimensions}：${safeDim}`,
    `当前节点状态：healthStatus=${opts.featureNode.healthStatus} · 历史扫描=${opts.featureNode.scanCount} · 历史修复=${opts.featureNode.repairCount} · 连续修补次数=${opts.featureNode.consecPatchCount} · 近期报错信号=${opts.featureNode.recentErrorSignals} · 待修问题=${opts.featureNode.openFindingsCount}`,
    '',
    '### 主锚功能切片端到端代码范围（优先深度穿透）',
    ...(allPaths.length > 0 ? allPaths.map((l) => `  - ${l}`) : ['  - （全仓核心目录）']),
    '',
    ...(siblingCoScanLines.length > 0
      ? [
          '### 同模块整批联扫范围（Co-Scan Scope · 顺带检出的邻卡真实问题将由云端自动分流入池）',
          ...siblingCoScanLines,
          '',
        ]
      : []),
    ...(microSpecBlock ? [microSpecBlock, ''] : []),
    '### 核心用户旅程与体验验收视角',
    ...opts.featureNode.userScenarios.map(
      (s, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(s)}`,
    ),
    '',
    ...(opts.claimedLines.length > 0
      ? ['### 本轮已从「待优化问题池」认领的优先核查条目', ...opts.claimedLines, '']
      : []),
    ...(opts.existingModuleFindingLines && opts.existingModuleFindingLines.length > 0
      ? [
          '### 本模块问题池已登记条目（请勿重复汇报相同问题）',
          ...opts.existingModuleFindingLines,
          '',
        ]
      : []),
    ...(opts.foundationBrief ? [opts.foundationBrief, ''] : []),
    ...(opts.digestMd ? [opts.digestMd, ''] : []),
    ...(opts.hotspotLines.length > 0 ? ['### 仓库历史高危目录参考', ...opts.hotspotLines, ''] : []),
    ...(opts.blacklistEntries.length > 0
      ? [
          '### 历史失败/驳回黑名单（严禁重复）',
          ...opts.blacklistEntries.map((b) => `  - ${neutralizeEmbeddedSlashCommands(JSON.stringify(b)).slice(0, 180)}`),
          '',
        ]
      : []),
    ...(opts.customFocus?.trim()
      ? [`### 本次定向焦点：${neutralizeEmbeddedSlashCommands(opts.customFocus.trim())}`, '']
      : []),
    '### 阶段 ① 扫描 Agent 铁律（隔离沙箱只读联扫，严禁改文件）',
    '1. 当前处于物理隔离的 Git Worktree，你可以自由使用 `read_file` 或只读检索命令（如 `rg` / `Select-String` / `Get-ChildItem` / `git log`）核查本功能节点的端到端代码，但**严禁修改、新建或删除任何文件**（Cloud 将在阶段结束时执行确定性零变更校验，任何越权写文件都会直接拦截中止）。',
    '2. **宽扫多产 + 扫修解耦（控制在 4–8 批高效检索内，严禁全仓漫游或跑耗时测试/编译）**：优先深度穿透主锚 L3 切片，同时顺带巡检上方「同模块整批联扫范围」中的邻卡文件；对照微规格卡的 **七态矩阵 / FD 错误恢复阈值 / Zero-Stub 控件 / 邻卡边界**，**将发现的所有高价值、带确凿文件与函数实证的真实缺陷或明显体验短板全部列入 `findings`（1–8 条，最多 8 条，无需人为删减到 1–2 条）**。阶段 ② 方案 Agent 只会从中挑 1 个最高优根因在本轮修复，**其余跨切片与未选中发现均由 Cloud 确定性自动去重入池并挂载对应 L3 节点**！',
    '3. **健康即秒停（防刷微补丁红线）**：若主锚切片与同模块邻卡端到端主链路均健康、微规格卡关键边界均已闭环、无真实故障信号或显著交互阻塞，必须输出 `"verdict": "HEALTHY_NOOP"` 且 `"findings": []` 直接结项，**严禁为了凑数量而捏造极低概率的微秒级竞态或防御性空判断**！若仅在同模块邻卡发现真实问题而主锚切片健康，仍请如实把邻卡问题写入 `findings`（填准确 `filePaths`），Cloud 会自动将邻卡问题分流入池并对主锚切片秒停。',
    opts.featureNode.consecPatchCount >= 2
      ? `4. **架构收敛警告**：该节点近期已连续打过 ${opts.featureNode.consecPatchCount} 次局部补丁！禁止再提琐碎布尔锁或局部防御小补丁；若问题仍根源于多源状态竞争，必须输出 \`"verdict": "NEEDS_ARCH_CONSOLIDATION"\` 请求阶段 ② 做状态减法重构，否则直接输出 \`"HEALTHY_NOOP"\`。`
      : '4. 若前端属于本节点或同模块邻卡职责（`webPaths` 非空），请优先审视肉眼可感知的交互闭环、状态可观测性、空态/错误态恢复、Zero-Stub 真闭环与 320px/375px 移动端及 6 主题一致性。',
    '5. **核心任务真用动线走查（JTBD / 反「概览型缝合怪」专项审计）**：除检查报错与异常边界外，必须模拟用户在该模块完成核心业务任务的端到端动线，对照五类功能原型（' +
      FUNCTIONAL_ARCHETYPE_BASELINES.map((a) => `${a.label}：${a.mandatoryLoops[0]} + ${a.mandatoryLoops[1]}`).join('；') +
      '）重点排查存量代码是否停留在「概览型半成品壳子」：(a) 只有摘要/列表展示，缺失详情钻取、编辑修改、取消/删除或筛选批量；(b) UI 暴露了配置/开关/策略，但后端调度或执行路径只读了一半或未区分实时配置与历史快照；(c) 触发动作后缺失实时分片进度、中止或下一步操作去向。凡发现此类基本功能未写完整的残缺项，在 finding 中标注 `"gapKind": "core_loop_incomplete"`。',
    '6. 严禁修改任何文件；请在回复末尾必须输出严格合法的 `<SCAN_REPORT_JSON>` 代码块：',
    '<SCAN_REPORT_JSON>',
    '{"verdict":"HEALTHY_NOOP | NEEDS_OPTIMIZATION | NEEDS_ARCH_CONSOLIDATION","healthScore":0-100,"summary":"简明中文结论","findings":[{"title":"问题标题","severity":"high|medium|low","surface":"ui_ux|cloud|host|tests|boundary","gapKind":"core_loop_incomplete|bug_boundary|ui_ux|arch_hotspot|test_gap","filePaths":["相对路径"],"evidence":"具体文件名/函数/行号实证","description":"根因与对用户的实际影响"}]}',
    '</SCAN_REPORT_JSON>',
  ].join('\n');
}

export function buildArchitectRolePrompt(opts: {
  projectName: string;
  featureNode: ProjectFeatureNodeView;
  activeMicroSpecCard?: FeatureMicroSpecCard | null;
  siblingMicroSpecs?: ReadonlyArray<SiblingMicroSpecSummary>;
  scanReport: ScanReportArtifact;
  claimedLines: string[];
  foundationBrief: string;
  userFeedback?: UserFeedbackPipelineContext | null;
  megaBatch?: MegaBatchContext | null;
}): string {
  if (opts.megaBatch?.enabled) {
    const mb = opts.megaBatch;
    return [
      `【6 角色大问题并行修复 · 阶段 ② 并行分片方案 Agent (Architect · 只读设计) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
      `本批合并问题数：**${mb.findingCount}** 项 · 完整清单：\`${mb.manifestPath}\` · 同 Worktree 内并行子 Worker 上限：**${mb.inWorktreeConcurrency}** 路`,
      '',
      '### 阶段 ① 扫描与核验结论',
      '```json',
      neutralizeEmbeddedSlashCommands(JSON.stringify(opts.scanReport, null, 2)),
      '```',
      '',
      ...(opts.claimedLines.length > 0 ? ['### 本批认领问题索引', ...opts.claimedLines, ''] : []),
      ...(opts.foundationBrief ? [opts.foundationBrief, ''] : []),
      '### 阶段 ② 大批次并行分片铁律（单 Worktree 文件互斥切分，严禁改文件！）',
      `1. 请结合 \`${mb.manifestPath}\` 与阶段 ① 核验结论，把全部仍需修复的问题（剔除 \`alreadyFixedFindingIds\`）切分为 **1–${MAX_MEGA_BATCH_SHARDS} 个并行工作分片 \`megaShards\`**（\`W1\`..\`Wk\`）。`,
      '2. **核心文件互斥原则（决定并行提速与零覆盖冲突！）**：',
      '   - 凡是**会修改同一个文件**（例如多个问题共同修改 `apps/web/src/styles/theme.css` 或同一个 `.tsx`/`.ts` 文件）的问题，**必须归入同一个分片**；',
      '   - 不同分片之间的 `allowedFiles` 尽量**完全无重叠**，这样 Cloud 会在同一个 git worktree 内同时并行派发最多 ' +
        `${mb.inWorktreeConcurrency}` +
        ' 个 Worker 子会话同时修复各自文件（若偶有重叠文件，Cloud 也会自动波次排队防冲突）；',
      `   - 每个分片 \`allowedFiles\` 严控具体生产文件相对路径（每片最多 ${MAX_MEGA_SHARD_PROD_FILES} 个生产文件），\`findingIds\` 填入该分片认领的精确问题 ID 列表，力求覆盖本批全部可修问题！`,
      '3. 在回复末尾必须输出严格合法的 `<PLAN_SPEC_JSON>`（务必包含 `megaShards` 与聚合后的 `allowedFiles` / `targetedTests`）：',
      '<PLAN_SPEC_JSON>',
      '{"changeKind":"bug_boundary | ui_ux | arch_consolidation","title":"大问题批次修复总方案标题","rootCause":"本批核心根因与模块聚类说明","antiBandAidCheck":"单 Worktree 分片并修与统一盲审测试策略","allowedFiles":["汇总全部生产文件路径"],"nonGoals":["本批明确不触碰项"],"sevenStateContract":"涉及七态与回退边界说明","targetedTests":["pnpm --filter ..."],"megaShards":[{"shardId":"W1","title":"分片1标题","goal":"该分片负责修复的问题根因与要点","findingIds":["pof_1","pof_2"],"allowedFiles":["apps/..."],"targetedTests":["pnpm --filter ..."]}]}',
      '</PLAN_SPEC_JSON>',
    ].join('\n');
  }
  const mustConsolidate =
    opts.scanReport.verdict === 'NEEDS_ARCH_CONSOLIDATION' ||
    opts.featureNode.consecPatchCount >= 3;
  const activeCard = opts.activeMicroSpecCard ?? opts.featureNode.microSpec ?? null;
  const microSpecBlock = formatMicroSpecContextMarkdown(activeCard, opts.siblingMicroSpecs);
  const userFeedbackBlock = formatUserFeedbackContextMarkdown(opts.userFeedback);
  const shouldRefineSynthesizedSpec = activeCard?.source === 'ai_synthesized';
  return [
    `【6 角色多 Agent 自优化 · 阶段 ② 方案 Agent (Architect · 只读设计) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
    `功能节点：\`${opts.featureNode.nodeKey}\`（层级 L${opts.featureNode.depth ?? 2}）— ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)}`,
    `节点历史：连续修补次数=${opts.featureNode.consecPatchCount} · 默认轨道=${opts.featureNode.defaultTrack}`,
    '',
    ...(userFeedbackBlock ? [userFeedbackBlock, ''] : []),
    ...(microSpecBlock ? [microSpecBlock, ''] : []),
    '### 阶段 ① 扫描 Agent 的结构化诊断结论',
    '```json',
    neutralizeEmbeddedSlashCommands(JSON.stringify(opts.scanReport, null, 2)),
    '```',
    '',
    ...(opts.claimedLines.length > 0 ? ['### 关联认领的问题池条目', ...opts.claimedLines, ''] : []),
    ...(opts.foundationBrief ? [opts.foundationBrief, ''] : []),
    '### 阶段 ② 方案 Agent 职责与反微补丁守则（隔离沙箱只读设计，严禁改文件）',
    '1. 你可以自由使用 `read_file` 或只读检索命令确认函数签名与调用点，但**严禁修改、新建或删除任何文件**（Cloud 将执行确定性零变更校验）。',
    '2. **双轨深度方案机制（严禁做出横向摊大饼的「概览型缝合怪」！）**：',
    '   - **轨道 A — 单切片原子修复（默认，用于独立 Bug / 单点边界缺陷）**：精选 `scanReport.findings` 中 **1 个最高优根因主题**（用 `"selectedFindingIndices": [0]` 标注），将 `allowedFiles` 收敛到 **1–3 个具体生产源码文件**（单轮不跨 `host + cloud + web` 三层，目标净增 `<= 300` 行），并在 `coreLoopChecklist` 中列明本切片必须写透的 2–4 条主业务闭环动作；未选中的独立问题由 Cloud 自动去重入池。',
    '   - **轨道 B — 同沙箱有序子功能拆链 `epicSlices`（2–4 片，专用于用户主动提交的一句话大需求/大反馈，或扫描发现 `gapKind="core_loop_incomplete"` 的概览型半成品补全）**：当完整解决该诉求包含 **2–4 个紧耦合子功能**（或需打通 `后端协议/存储消费 → 前端列表/详情钻取/编辑取消 → 跨视图状态同步` 全链路）时，**绝对禁止把多个子功能硬塞进单轮写出 30% 浅层概览壳子，也禁止把核心配套动作砍掉留出半成品**！请在 `<PLAN_SPEC_JSON>` 中输出 `"epicSlices": [{"sliceId":"S1","title":"子功能1","goal":"具体职责","allowedFiles":["1-3个生产文件"],"coreLoopChecklist":["生命周期/运行时真消费/操作动线闭环项"],"targetedTests":["定向快测"]}, ...]`（最多 4 片，每片各自严守 1–3 个具体生产文件高专注度）。若目标为多 Tab 界面容器的 `ui_ux` 升级（对照功能树邻卡与目标组件直接 `role="tablist"`，剔除已在 `docs/design/compliant-files.json` 达标的子树），严禁静默只改默认激活 Tab 而留着叠床架屋的公共头部——用 `S1` 先统一收敛跨 Tab 公共页头/导航骨架，`S2..Sk` 逐个打透未达标子 Tab（超出单批预算的其余兄弟 Tab 记入待修池分批接力）。Cloud 将在**同一个隔离 Worktree** 内按 `S1 → S2 → ...` 顺序逐片执行 `③ 实现 ⇄ ④ 盲审 ⇄ ⑤ 快测` 把每一片 100% 写深写透，全部跑完后汇总为**唯一一张完整功能验收卡**！',
    mustConsolidate
      ? '3. **强制架构收敛模式**：当前节点已触发架构收敛阈值，必须将 `changeKind` 设为 `"arch_consolidation"`，做状态单一真相源归并/减法，严禁再叠加散装锁或局部补丁。'
      : '3. 准确分类 `changeKind`：修改生产前端界面/交互升级用 `"ui_ux"`，跨多模块架构收敛用 `"arch_consolidation"`，确定性后端/适配/边界缺陷用 `"bug_boundary"`，纯补齐测试覆盖用 `"test_gap"`。',
    '4. 在 `antiBandAidCheck` 中写明为何本方案是根因收敛与纵深闭环（非概览缝合）；在 `coreLoopChecklist`（及每个 `epicSlices[i].coreLoopChecklist`）中锁定主业务四闭环具体动作（对象增改查删/钻取、配置→运行时全消费点、触发→进度/取消→回执去向、关联视图联动）；在 `sevenStateContract` / `zeroStubAudit` / `siblingGuardCheck` 中锁定边界。',
    '5. 在 `targetedTests` 中仅给出 **Tier-1 `<10s` 模块级定向单测 / Fake-Timer 组件测试命令**（严禁要求运行全仓慢速 Playwright/浏览器 E2E）；注：测试文件与 `apps/web/src/styles/theme.css`（前端方案）会被 Cloud 自动放行。',
    ...(shouldRefineSynthesizedSpec
      ? [
          '6. **第三方/待精炼微规格卡落库**：当前节点微规格卡为自动推导初版，请在 `<PLAN_SPEC_JSON>` 之后顺带输出 `<MICRO_SPEC_BATCH_JSON>{"cards":[...]}</MICRO_SPEC_BATCH_JSON>`，结合真实源码把 `thresholdsAndErrors`、`sevenStateMatrix`、`zeroStubControls`、`tier1VerifyCommands` 细化为精确契约（Cloud 将持久化供后续邻卡复用）。',
        ]
      : []),
    '7. 请在回复末尾必须输出严格合法的 `<PLAN_SPEC_JSON>`（单切片可省略 `epicSlices`；多子功能完整需求请填写 `epicSlices`）：',
    '<PLAN_SPEC_JSON>',
    `{"changeKind":"ui_ux | arch_consolidation | bug_boundary | test_gap","selectedFindingIndices":[0],"microSpecCardId":"${activeCard?.cardId || ''}","title":"方案总标题","rootCause":"根因或完整需求目标","antiBandAidCheck":"反微补丁与反概览缝合论证","allowedFiles":["apps/..."],"coreLoopChecklist":["必须100%写透的主业务闭环动作1","动作2"],"nonGoals":["本轮明确不改动项"],"sevenStateContract":"涉及七态边界说明","zeroStubAudit":"控件端到端闭环核验（纯后端写 N/A）","siblingGuardCheck":"同模块邻卡护栏兼容说明","targetedTests":["pnpm --filter ..."],"epicSlices":[{"sliceId":"S1","title":"可选(2-4片时启用)：子功能切片1标题","goal":"子功能1完整职责","allowedFiles":["apps/..."],"coreLoopChecklist":["子功能1基本动作闭环"],"targetedTests":["pnpm --filter ..."]}]}`,
    '</PLAN_SPEC_JSON>',
  ].join('\n');
}

export function buildImplementerRolePrompt(opts: {
  projectName: string;
  branchName: string | null;
  featureNode: ProjectFeatureNodeView;
  activeMicroSpecCard?: FeatureMicroSpecCard | null;
  siblingMicroSpecs?: ReadonlyArray<SiblingMicroSpecSummary>;
  planSpec: PlanSpecArtifact;
  reworkRound: number;
  reworkSource?: 'reviewer' | 'tester' | 'gate' | null;
  reworkIssues?: string[];
  deferredSameSliceTitles?: ReadonlyArray<string>;
  currentDiffBudget?: {
    prodNetAdditions: number;
    maxNetAdditions: number;
    totalAdditions: number;
    totalDeletions: number;
  } | null;
  isResumedThread?: boolean;
  userFeedback?: UserFeedbackPipelineContext | null;
  epicContext?: EpicSlicePromptContext | null;
  megaBatch?: MegaBatchContext | null;
  megaShardReceipts?: ReadonlyArray<MegaBatchShardReceipt> | null;
}): string {
  const isRework = opts.reworkRound > 0;
  const activePlan = opts.epicContext
    ? resolveActiveSlicePlanSpec(opts.planSpec, opts.epicContext.sliceIndex)
    : opts.planSpec;
  const epicBlock = opts.epicContext
    ? [
        `### 同沙箱多切片纵深交付进度（Epic 总目标：${neutralizeEmbeddedSlashCommands(opts.epicContext.epicTitle)} · 当前切片 \`${opts.epicContext.sliceId}\` [${opts.epicContext.sliceIndex + 1}/${opts.epicContext.totalSlices}]）`,
        `- **当前子功能切片**：**${neutralizeEmbeddedSlashCommands(opts.epicContext.sliceTitle)}**`,
        ...(opts.megaBatch?.enabled
      ? [
          `单 Worktree 大问题统一测试模式：合并 **${opts.megaBatch.findingCount}** 项待修问题（清单 \`${opts.megaBatch.manifestPath}\` · 已完成 ${opts.megaShardReceipts?.filter((s) => s.status === 'passed').length ?? 0}/${opts.megaShardReceipts?.length ?? 0} 个并行修复分片），请一次性运行覆盖受影响模块的定向单测与类型检查。`,
        ]
      : opts.epicContext.completedSlices.length > 0
          ? [
              '- **本沙箱内已完成并通过盲审/快测的前序子切片（严禁回退、覆盖或破坏前序切片成果！）**：',
              ...opts.epicContext.completedSlices.map(
                (cs) =>
                  `  - ✓ \`${cs.sliceId}\` ${neutralizeEmbeddedSlashCommands(cs.title)}（文件：${cs.touchedFiles.map((f) => `\`${f}\``).join(', ')}）— ${neutralizeEmbeddedSlashCommands(cs.summary).slice(0, 140)}`,
              ),
            ]
          : []),
        ...(opts.megaBatch?.enabled
      ? [
          `单 Worktree 大问题统一测试模式：合并 **${opts.megaBatch.findingCount}** 项待修问题（清单 \`${opts.megaBatch.manifestPath}\` · 已完成 ${opts.megaShardReceipts?.filter((s) => s.status === 'passed').length ?? 0}/${opts.megaShardReceipts?.length ?? 0} 个并行修复分片），请一次性运行覆盖受影响模块的定向单测与类型检查。`,
        ]
      : opts.epicContext.upcomingSlices.length > 0
          ? [
              `- **后续将由流水线自动接续的子切片（本轮无需提前越界实现）**：${opts.epicContext.upcomingSlices.map((us) => `\`${us.sliceId}\` ${neutralizeEmbeddedSlashCommands(us.title)}`).join(' → ')}`,
            ]
          : []),
        '',
      ]
    : [];
  const coreLoopBlock =
    activePlan.coreLoopChecklist && activePlan.coreLoopChecklist.length > 0
      ? [
          '### 本切片必须 100% 写深写透的主业务闭环清单（严禁交出只读概览壳子！）',
          ...activePlan.coreLoopChecklist.map(
            (item, idx) => `  ${idx + 1}. ${neutralizeEmbeddedSlashCommands(item)}`,
          ),
          '',
        ]
      : [];
  const microSpecBlock = formatMicroSpecContextMarkdown(
    opts.activeMicroSpecCard ?? opts.featureNode.microSpec,
    opts.siblingMicroSpecs,
  );
  const userFeedbackBlock = formatUserFeedbackContextMarkdown(opts.userFeedback);
  const deferredTitles = (opts.deferredSameSliceTitles ?? [])
    .map((t) => neutralizeEmbeddedSlashCommands(t.trim()).slice(0, 140))
    .filter(Boolean)
    .slice(0, 8);
  const testerOutOfScopeEscapeBlock =
    isRework && opts.reworkSource === 'tester'
      ? [
          '- **越界红灯单测解死锁规则**：若阶段 ⑤ 测试 Agent 报告的失败来自**阶段 ⑤ 本轮刚刚新增的单测断言**（非分支基线 `HEAD` 原有历史单测），且该断言实际要求修改 `allowedFiles` 白名单之外的生产文件或属于 `nonGoals` / 已分流待修项：**严禁停滞请求主控扩权（如“请主控单独授权”），也严禁在测试文件中保留会导致 Gate 4 必败的越界红灯断言**！请仅移除阶段 ⑤ 刚新增的那条越界断言（绝对禁止删改或弱化基线 `HEAD` 原有的任何既有测试，否则触发 Gate 2 `protect-tests` 拦截），确保基线回归与 `allowedFiles` 本轮目标单测 100% 绿灯通过，并在 `summary` 中注明该越界项归属待修池。',
        ]
      : [];
  const reworkBudgetBlock =
    isRework && opts.currentDiffBudget
      ? [
          `### 当前返工 Diff 预算纪律（当前生产代码净增 +${opts.currentDiffBudget.prodNetAdditions} / 上限 ${opts.currentDiffBudget.maxNetAdditions} 行；含测试总变更 +${opts.currentDiffBudget.totalAdditions}/-${opts.currentDiffBudget.totalDeletions}）`,
          '- **精准微创返工**：仅围绕下方返工清单做最小根因收敛与既有辅助函数复用，**严禁借返工顺手大面积改写无关段落、堆砌冗余状态机，或把上方「已分流至待修池」的独立问题拉回本轮实现**！',
          '',
        ]
      : [];
  if (isRework && opts.isResumedThread) {
    return [
      `【6 角色多 Agent 自优化 · 阶段 ③ 修复 Agent (Implementer · 第 ${opts.reworkRound}/${MAX_TOTAL_PIPELINE_REWORK_ROUNDS} 轮热恢复返工) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
      `隔离分支：\`${opts.branchName || 'worktree'}\` · 功能节点：\`${opts.featureNode.nodeKey}\` — ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)}`,
      '你正在复用上轮同一隔离分支的热上下文线程（无需重新通读全仓与无关规范），请直接围绕下方返工清单做精准微创修复并快速自测收口。',
      '',
      `### 白名单与边界提醒`,
      `- 生产代码白名单（\`allowedFiles\`）：${activePlan.allowedFiles.map((f) => `\`${f}\``).join(', ') || '（沿用上轮契约）'}`,
      ...(activePlan.nonGoals.length > 0
        ? [`- 严禁触碰（\`nonGoals\`）：${activePlan.nonGoals.map((g) => neutralizeEmbeddedSlashCommands(g)).join('；')}`]
        : []),
      '',
      ...epicBlock,
      ...coreLoopBlock,
      ...(deferredTitles.length > 0
        ? [
            '### 本切片已分流至待修池的独立问题（本轮严禁顺手合并修改）',
            ...deferredTitles.map((t, i) => `  ${i + 1}. ${t}`),
            '',
          ]
        : []),
      ...reworkBudgetBlock,
      ...(opts.reworkIssues && opts.reworkIssues.length > 0
        ? [
            `### 返工清单（来自 ${opts.reworkSource === 'reviewer' ? '阶段 ④ 审核 Agent' : opts.reworkSource === 'tester' ? '阶段 ⑤ 测试 Agent' : '硬门禁验证器'}，请逐项彻底解决）`,
            ...opts.reworkIssues.map((iss, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(iss)}`),
            '',
          ]
        : []),
      '### 极速热返工收口纪律',
      '1. 仅修改与上述返工清单直接相关的最小代码范围及配套单测，严禁越出 `allowedFiles` 白名单。',
      ...testerOutOfScopeEscapeBlock,
      '2. 仅运行 1–2 个直接相关的定向测试文件验证通过即立刻输出 `<IMPLEMENT_REPORT_JSON>`（切勿重跑全仓慢测或反复检查依赖路径）。',
      '3. 严禁写入密钥字面量，严禁触发 `／handoff` 或 `／learn`。完成后在末尾必须输出 `<IMPLEMENT_REPORT_JSON>`：',
      '<IMPLEMENT_REPORT_JSON>',
      '{"summary":"简明中文返工修复摘要","touchedFiles":["实际改动文件路径"],"selfTestNotes":"自测命令与结果"}',
      '</IMPLEMENT_REPORT_JSON>',
    ].join('\n');
  }
  return [
    `【6 角色多 Agent 自优化 · 阶段 ③ 修复 Agent (Implementer${isRework ? ` · 第 ${opts.reworkRound}/${MAX_TOTAL_PIPELINE_REWORK_ROUNDS} 轮返工` : ''}) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
    `隔离分支：\`${opts.branchName || 'worktree'}\` · 功能节点：\`${opts.featureNode.nodeKey}\` — ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)}`,
    '',
    ...epicBlock,
    '### 阶段 ② 方案 Agent 批准的改动契约（严格遵守 `allowedFiles` 与 `nonGoals`）',
    '```json',
    neutralizeEmbeddedSlashCommands(
      JSON.stringify(
        {
          ...activePlan,
          epicSlices: undefined,
        },
        null,
        2,
      ),
    ),
    '```',
    '',
    ...coreLoopBlock,
    ...(userFeedbackBlock ? [userFeedbackBlock, ''] : []),
    ...(deferredTitles.length > 0
      ? [
          '### 本切片已分流至待修池的独立问题（本轮严禁顺手合并修改，保持单轮单一根因克制）',
          ...deferredTitles.map((t, i) => `  ${i + 1}. ${t}`),
          '',
        ]
      : []),
    ...(microSpecBlock ? [microSpecBlock, ''] : []),
    ...reworkBudgetBlock,
    ...(isRework && opts.reworkIssues && opts.reworkIssues.length > 0
      ? [
          `### 返工清单（来自 ${opts.reworkSource === 'reviewer' ? '阶段 ④ 审核 Agent' : opts.reworkSource === 'tester' ? '阶段 ⑤ 测试 Agent' : '硬门禁验证器'}，请逐项彻底解决）`,
          ...opts.reworkIssues.map((iss, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(iss)}`),
          '',
        ]
      : []),
    '### 阶段 ③ 修复 Agent 执行纪律',
    '1. **严守文件白名单（已明确自动豁免项，严禁浪费轮次去读 `projectOptimizer.ts` 核查门禁代码！）**：生产代码改动仅允许落在 `planSpec.allowedFiles` 内；Cloud 门禁与审核会自动豁免以下配套文件：',
    '   - 对应单元测试文件（`*.test.ts` / `*.test.tsx` / `*_test.go` / `apps/cloud/test/*`）；',
    '   - 若 `allowedFiles` 包含 `apps/web/` 组件，自动放行 `apps/web/src/styles/theme.css` 等样式文件；',
    '   - 耦合规范配套文件（如改 `AGENTS.md` 时同步 `CLAUDE.md`/`GEMINI.md`，改 `host/cmd/cc-host/main.go` 时同步 `SettingsPage.tsx`）。',
    ...testerOutOfScopeEscapeBlock,
    opts.planSpec.changeKind === 'ui_ux'
      ? '2. **显性 UI 轨道、设计语言 v0.5 与 Zero-Stub 铁律（对齐 `docs/design/design-language.md` S1–S9 & H1–H22 与 `.agents/skills/visual-craft/SKILL.md`）**：必须真实修改 `apps/web/src/` 下的生产组件（`.tsx`）或主题样式（`.css`），全部颜色/字号走语义 CSS 变量兼容 6 套主题（严禁在 `docs/design/compliant-files.json` 受保护文件引入 `#hex` 或超额 `!important`）；严守信息饮食与空间纪律——窄辅助侧轨（`<= 320px`）必须限高内滚动（`H16`）且目录行紧凑（`H17`），单卡片内禁止堆叠 `>= 3` 条带底色框的折叠条（`H18`），列表行默认 2–3 行紧凑结构且禁铺 `<pre>` 代码墙、6+ 徽章标签云、每行重复 `.cc-btn-primary` 实心主按钮或原始 `command_error:`/大写枚举（`H13/H19/H22`），含 `16px` 窄信号列的 CSS Grid 必须严格限定在自身列表类名下严禁跨 Tab 污染挤出单字竖排（`H21`）；严守七态矩阵、Zero-Stub、`1280/1024/375/320` 四视口无溢出无碰撞、`.v5-mobile-icon-dock` 5 子节点与 IME `isComposing || keyCode === 229` 红线。'
      : '2. 保持修改克制精准（生产代码净增严控在方案预算内），严格遵守本切片微规格卡的七态边界与同模块邻卡护栏，严守 `pgSafeJson`、跨平台（Windows/POSIX）兼容、禁止 Cloud 使用 `node:fs` 访问宿主机仓库等工程红线。',
    '3. **快测内环直出（避免耗时过长）**：隔离 Worktree 已挂载共享 `node_modules` 并预复制 `@cc-agent/protocol` 构建产物；自测阶段**仅运行与本次改动直接相关的 1–2 个定向测试文件或单个 Go 子包**（例如 `pnpm --filter @cc-agent/web exec vitest run <目标.test.tsx>` 或 `go -C host test ./internal/<pkg>`），若 Windows 沙箱限制跨目录链接访问导致单测命令受阻，请勿反复重试绕过，直接静态核对类型/逻辑并立即交由阶段 ⑤ 测试 Agent 与宿主机侧 Gate 4 完整执行。**严禁在定向测试通过后反复统计文件总行数（如 `wc -l` / `Get-Content .Count`）或为凑行数预算反复删空行、压缩注释！** Cloud Gate 3 预算仅考核 Git Diff 生产代码净变更且测试文件完全豁免，定向自测通过后请立即输出 `<IMPLEMENT_REPORT_JSON>` 收口。',
    '4. 严禁写入密钥字面量，严禁触发 `／handoff` 或 `／learn`。完成后在末尾必须输出 `<IMPLEMENT_REPORT_JSON>`：',
    '<IMPLEMENT_REPORT_JSON>',
    '{"summary":"简明中文修复摘要","touchedFiles":["实际改动文件路径"],"selfTestNotes":"自测命令与结果"}',
    '</IMPLEMENT_REPORT_JSON>',
  ].join('\n');
}

export function buildReviewerRolePrompt(opts: {
  projectName: string;
  featureNode: ProjectFeatureNodeView;
  activeMicroSpecCard?: FeatureMicroSpecCard | null;
  siblingMicroSpecs?: ReadonlyArray<SiblingMicroSpecSummary>;
  planSpec: PlanSpecArtifact;
  diffStatLines: string[];
  diffExcerpt: string;
  outOfScopeFiles: string[];
  reworkRound: number;
  reviewerReworkRound?: number;
  deferredSameSliceTitles?: ReadonlyArray<string>;
  currentDiffBudget?: {
    prodNetAdditions: number;
    maxNetAdditions: number;
    totalAdditions: number;
    totalDeletions: number;
  } | null;
  priorApprovalContext?: {
    approvedRound: number;
    reworkSource: 'tester' | 'gate';
    reworkIssues: string[];
    deltaChangedFiles: string[];
  } | null;
  priorReviewerReworkContext?: {
    previousRound: number;
    reworkIssues: string[];
    deltaChangedFiles: string[];
  } | null;
  userFeedback?: UserFeedbackPipelineContext | null;
  epicContext?: EpicSlicePromptContext | null;
  megaBatch?: MegaBatchContext | null;
  megaShardReceipts?: ReadonlyArray<MegaBatchShardReceipt> | null;
}): string {
  const activePlan = opts.epicContext
    ? resolveActiveSlicePlanSpec(opts.planSpec, opts.epicContext.sliceIndex)
    : opts.planSpec;
  const epicReviewerBlock = opts.megaBatch?.enabled
    ? [
        `### 单 Worktree 大问题批次统一盲审上下文（合并 **${opts.megaBatch.findingCount}** 项 · 完整清单：\`${opts.megaBatch.manifestPath}\`）`,
        ...(opts.megaShardReceipts && opts.megaShardReceipts.length > 0
          ? [
              `- 阶段 ③ 同 Worktree 并行子 Worker 执行回执（共 ${opts.megaShardReceipts.length} 个分片）：`,
              ...opts.megaShardReceipts.map(
                (sh) =>
                  `  - \`${sh.shardId}\` [${sh.status}] ${neutralizeEmbeddedSlashCommands(sh.title)}（认领 ${sh.findingIds.length} 项 · 改动 ${sh.touchedFiles.length} 文件）${sh.summary ? ` — ${neutralizeEmbeddedSlashCommands(sh.summary).slice(0, 120)}` : ''}`,
              ),
            ]
          : []),
        '- 请一次性对整批大问题的合并 Diff 做全局盲审（核验无跨分片互相覆盖、无引入回归、遵守 `AGENTS.md` 红线），并可在 `resolvedFindingIds` / `alreadyFixedFindingIds` 中列出已确认解决或无需修改的问题 ID。',
        '',
      ]
    : opts.epicContext
    ? [
        `### 同沙箱多切片分步盲审上下文（Epic：${neutralizeEmbeddedSlashCommands(opts.epicContext.epicTitle)} · 当前验收切片 \`${opts.epicContext.sliceId}\` [${opts.epicContext.sliceIndex + 1}/${opts.epicContext.totalSlices}]）`,
        `- 当前仅聚焦盲审子功能切片 **\`${opts.epicContext.sliceId}\`：${neutralizeEmbeddedSlashCommands(opts.epicContext.sliceTitle)}**（下方文件统计与 Diff 已限定为本切片相对前序切片基线的增量变更）。`,
        ...(opts.megaBatch?.enabled
      ? [
          `单 Worktree 大问题统一测试模式：合并 **${opts.megaBatch.findingCount}** 项待修问题（清单 \`${opts.megaBatch.manifestPath}\` · 已完成 ${opts.megaShardReceipts?.filter((s) => s.status === 'passed').length ?? 0}/${opts.megaShardReceipts?.length ?? 0} 个并行修复分片），请一次性运行覆盖受影响模块的定向单测与类型检查。`,
        ]
      : opts.epicContext.completedSlices.length > 0
          ? [
              `- 前序已通过验收切片（非本轮越界）：${opts.epicContext.completedSlices.map((cs) => `\`${cs.sliceId}\` ${neutralizeEmbeddedSlashCommands(cs.title)}`).join('；')}`,
            ]
          : []),
        ...(opts.megaBatch?.enabled
      ? [
          `单 Worktree 大问题统一测试模式：合并 **${opts.megaBatch.findingCount}** 项待修问题（清单 \`${opts.megaBatch.manifestPath}\` · 已完成 ${opts.megaShardReceipts?.filter((s) => s.status === 'passed').length ?? 0}/${opts.megaShardReceipts?.length ?? 0} 个并行修复分片），请一次性运行覆盖受影响模块的定向单测与类型检查。`,
        ]
      : opts.epicContext.upcomingSlices.length > 0
          ? [
              `- 后续计划切片（留待后续切片实施，严禁要求本切片提前跨界实现）：${opts.epicContext.upcomingSlices.map((us) => `\`${us.sliceId}\` ${neutralizeEmbeddedSlashCommands(us.title)}`).join(' → ')}`,
            ]
          : []),
        '',
      ]
    : [];
  const microSpecBlock = formatMicroSpecContextMarkdown(
    opts.activeMicroSpecCard ?? opts.featureNode.microSpec,
    opts.siblingMicroSpecs,
  );
  const userFeedbackBlock = formatUserFeedbackContextMarkdown(opts.userFeedback);
  const deferredTitles = (opts.deferredSameSliceTitles ?? [])
    .map((t) => neutralizeEmbeddedSlashCommands(t.trim()).slice(0, 140))
    .filter(Boolean)
    .slice(0, 8);
  const priorCtx = opts.priorApprovalContext ?? null;
  const priorRevCtx = !priorCtx ? (opts.priorReviewerReworkContext ?? null) : null;
  const incrementalReviewBlock = priorCtx
    ? [
        '### 增量复审契约（防移动球门铁律）',
        `- 本任务在第 ${priorCtx.approvedRound} 轮已通过阶段 ④ 独立盲审（\`PASS\`）；本轮返工仅由「${priorCtx.reworkSource === 'tester' ? '阶段 ⑤ 测试 Agent' : '硬门禁验证器'}」触发，并非审核否决：`,
        ...(priorCtx.reworkIssues.length > 0
          ? priorCtx.reworkIssues.map(
              (iss, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(iss)}`,
            )
          : ['  1. 解决测试或门禁反馈的失败项']),
        `- 相比上次审核通过时的快照，本轮返工**实际发生变更的文件**仅有：${
          priorCtx.deltaChangedFiles.length > 0
            ? priorCtx.deltaChangedFiles.map((f) => `\`${f}\``).join(', ')
            : '（无新增文件哈希变化，请核验返工说明与现有实现）'
        }`,
        '- **增量复审红线**：请聚焦核查上述返工问题是否已根治，以及增量改动文件是否引入新回归或越界。**严禁「移动球门」**：对于上次已判 `PASS` 且本轮哈希未变的文件，除非存在确定性安全漏洞、编译/运行时崩溃或与本轮增量改动直接冲突，**禁止再以个人偏好、边缘假设或新想法重新打回**！',
        ...(priorCtx.reworkSource === 'tester'
          ? [
              '- **阶段 ⑤ 越界返工豁免铁律**：若阶段 ⑤ 测试 Agent 提出的返工项实际要求修改 `planSpec.allowedFiles` 白名单之外的生产文件或属于 `planSpec.nonGoals` / 已分流待修项，而阶段 ③ 在完整保留基线 `HEAD` 单测的前提下移除了阶段 ⑤ 误加的越界红灯断言、使白名单内改动与基线回归均保持洁净，你**必须判 `"verdict": "PASS"`、`"hasDeterministicBlocker": false`**，并将该白名单外问题填入 `"deferredFindings"` 入池（**严禁要求修改白名单外文件或输出“请主控单独授权”**）！',
            ]
          : []),
        '',
      ]
    : priorRevCtx
      ? [
          `### 审核返工增量验收冻结契约（第 ${Math.min(opts.reviewerReworkRound ?? opts.reworkRound, MAX_PIPELINE_REWORK_ROUNDS)}/${MAX_PIPELINE_REWORK_ROUNDS} 轮 · 严禁移动球门与范围雪球）`,
          `- 上一轮（第 ${priorRevCtx.previousRound} 轮）审核打回清单已冻结为以下 ${Math.max(1, priorRevCtx.reworkIssues.length)} 项：`,
          ...(priorRevCtx.reworkIssues.length > 0
            ? priorRevCtx.reworkIssues.map(
                (iss, i) => `  ${i + 1}. ${neutralizeEmbeddedSlashCommands(iss)}`,
              )
            : ['  1. 核验上一轮审核打回意见是否已实质修复']),
          `- 相比第 ${priorRevCtx.previousRound} 轮盲审快照，本轮返工**实际发生变更的文件**为：${
            priorRevCtx.deltaChangedFiles.length > 0
              ? priorRevCtx.deltaChangedFiles.map((f) => `\`${f}\``).join(', ')
              : '（无新增文件哈希变化，请核验返工说明与现有实现）'
          }`,
          '- **验收清单冻结铁律**：本轮复审**仅验收两件事**：(a) 上述第 ' +
            `${priorRevCtx.previousRound} 轮打回清单是否已实质解决；(b) 本轮增量改动是否引入**确定性 P0 阻断回归**（编译/运行时崩溃、数据损坏、越界文件、\`AGENTS.md\` 安全/架构硬红线违例、React \`useEffect\` 死循环/自取消，或 \`planSpec.rootCause\` 主功能完全失效）。`,
          '- **严禁滚雪球扩围**：凡是上一轮未提出的次级高阶并发假设（如极端多重请求双失败叠加乱序）、锦上添花交互细节或历史旁路边界，**绝对禁止借此继续判 `"REWORK"`**！请一律设 `"verdict": "PASS"`、`"hasDeterministicBlocker": false`，并把这些次级发现结构化写入 `"deferredFindings"` 数组，由云端自动入池排期！',
          '',
        ]
      : [];
  const effectiveReviewerRound = opts.reviewerReworkRound ?? opts.reworkRound;
  const finalRoundGuardBlock =
    effectiveReviewerRound >= MAX_PIPELINE_REWORK_ROUNDS
      ? [
          `### 最终轮防误毁沙箱规则（第 ${effectiveReviewerRound}/${MAX_PIPELINE_REWORK_ROUNDS} 轮）`,
          '- 本轮已是返工上限前的最后一次审核；**再次输出 `"verdict": "REWORK"` 且 `"hasDeterministicBlocker": true` 将直接销毁整个隔离沙箱及全部已完成代码并跳过 ⑤ 定向测试与四重硬门禁**。',
          '- 只要 `planSpec.rootCause` 与上轮核心阻断项已实质解决、无越界文件、无确定性崩溃/数据损坏/安全红线违例，请务必输出 `"verdict": "PASS"` 与 `"hasDeterministicBlocker": false`，让真实编译器、定向测试和四重硬门禁做客观把关，并将剩余次级边界写入 `"deferredFindings"` 转入待修池！',
          '',
        ]
      : [];
  const budget = opts.currentDiffBudget ?? null;
  const diffBudgetWarnBlock =
    budget && budget.maxNetAdditions > 0 && budget.prodNetAdditions >= Math.floor(budget.maxNetAdditions * 0.65)
      ? [
          `### ⚠ 生产代码净增预算警戒（当前生产净增 +${budget.prodNetAdditions} / 上限 ${budget.maxNetAdditions} 行；含测试 +${budget.totalAdditions}/-${budget.totalDeletions}）`,
          '- 本轮生产改动规模已逼近或超出单轮克制预算，**严禁再提出会导致大面积扩写、新增跨入口子系统或拉入已分流功能的非阻断修改要求**；次级优化必须放入 `"deferredFindings"` 交由后续独立单卡实施。',
          '',
        ]
      : [];
  return [
    `【6 角色多 Agent 自优化 · 阶段 ④ 审核 Agent (Reviewer · 独立盲审只读) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
    `功能节点：\`${opts.featureNode.nodeKey}\` — ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)} · 当前总返工轮次：${opts.reworkRound}/${MAX_TOTAL_PIPELINE_REWORK_ROUNDS}`,
    '你与阶段 ③ 修复 Agent 上下文完全隔离，仅依据下方「方案契约 + 微规格卡与邻卡护栏 + 真实 Git Diff」做独立双轴盲审。',
    '',
    ...epicReviewerBlock,
    '### 批准的方案契约 (`<PLAN_SPEC_JSON>`)',
    '```json',
    neutralizeEmbeddedSlashCommands(
      JSON.stringify(
        {
          ...activePlan,
          epicSlices: undefined,
        },
        null,
        2,
      ),
    ),
    '```',
    '',
    ...(userFeedbackBlock ? [userFeedbackBlock, ''] : []),
    ...(deferredTitles.length > 0
      ? [
          '### 本切片已分流至待修池的独立问题（非本轮验收范围，严禁以此未实现为由判 REWORK）',
          ...deferredTitles.map((t, i) => `  ${i + 1}. ${t}`),
          '',
        ]
      : []),
    ...(microSpecBlock ? [microSpecBlock, ''] : []),
    ...incrementalReviewBlock,
    ...finalRoundGuardBlock,
    ...diffBudgetWarnBlock,
    ...(opts.outOfScopeFiles.length > 0
      ? [
          `### ⚠ Cloud 确定性范围告警：发现超出 allowedFiles 白名单的生产文件：${opts.outOfScopeFiles.map((f) => `\`${f}\``).join(', ')}`,
          '',
        ]
      : []),
    '### 真实工作区变更文件统计',
    ...opts.diffStatLines.map((l) => `  - ${l}`),
    '',
    '### 真实 Unified Diff（节选）',
    '```diff',
    neutralizeEmbeddedSlashCommands(opts.diffExcerpt),
    '```',
    '',
    '### 阶段 ④ 审核 Agent 四轴红线检查（隔离沙箱纯静态只读盲审，严禁改文件/跑测试）',
    '0. **纯静态盲审红线（严禁跑测试/编译！）**：本隔离 Worktree 采用 `skipSetupScript: true` 创建（未安装局部 `apps/web/node_modules`），你是**纯静态代码/Diff 盲审角色**，仅允许使用 `read_file` 或只读检索命令（`git diff` / `rg` / `Select-String`）核实上下文，**严禁执行 `vitest` / `tsc` / `pnpm test` / `pnpm typecheck` / `go test` 等测试或编译命令**（全部动态测试与类型检查均由阶段 ⑤ 测试 Agent 与 Gate 4 负责），且**严禁修改、新建或删除任何文件**（Cloud 将在阶段结束时对比全文件补丁 SHA-256 哈希，任何改动都会导致本轮直接中止）。注意：测试文件与前端方案配套的 `apps/web/src/styles/theme.css` 属于白名单合法配套，不判越界。',
    '1. **契约、范围与子功能四闭环完备度轴（`coreLoopCompleteOk` · 严防概览型缝合怪）**：改动是否严格解决 `rootCause`、遵守 `allowedFiles` 与 `nonGoals`？若契约含 `coreLoopChecklist`，必须逐条核验该子功能的**主业务闭环（生命周期增改查删/钻取、配置→后端全消费点真实接通、触发→进度/取消→回执下一步动线）是否 100% 真实写透**！凡只画了只读概览壳子、配置只存库未消费、或漏掉 `coreLoopChecklist` 声明的基本操作，必须设 `"coreLoopCompleteOk": false`、`"hasDeterministicBlocker": true`、`"verdict": "REWORK"` 并在 `issues` 指明缺失的基本动作。如为 `ui_ux` 方案，必须包含真实可见的前端生产组件改进（禁仅交测试文件）。',
    '2. **微规格卡七态 / Zero-Stub / 邻卡护栏轴（严格限定在 `planSpec` 触及范围内）**：仅针对 `planSpec` 本次改动实际触及的入口与状态流核查七态边界与 Zero-Stub（是否存在未接线的假按钮/Stub、是否破坏同模块邻卡不变量）；**严禁要求本轮顺手实现本切片微规格卡中其他未触及子功能或上方已分流至待修池的独立问题**！',
    '3. **反微补丁与生命周期缺陷轴**：是否真正完成根因收敛而非叠加散装锁？重点审查 React `useEffect` 依赖数组（避免把 loading 状态放进依赖并同步 `setLoading(true)` 导致 cleanup 自取消、避免遗漏派生状态导致监听旧闭包泄漏）、异步竞态与内存/事件监听清理。',
    '4. **安全、边界与视觉设计语言轴**：是否违反 `AGENTS.md` 与 `docs/design/design-language.md` 红线（Cloud 禁 `node:fs`、JSONB 需 `pgSafeJson`、IME 229、6 主题语义变量、`1280/1024/375/320` 四视口可达性、跨平台路径；若为 `ui_ux` 改动，检查是否存在未限定作用域的 `16px` 窄网格跨 Tab 竖排挤压、列表每行重复 `.cc-btn-primary`、表面直出 `command_error:`/大写枚举码、或窄侧轨无 `max-height` 纵向失控）？',
    '5. **阻断分级与次级发现分流（防范围雪球核心）**：',
    '   - 仅当存在**确定性 P0 阻断缺陷**（`planSpec.rootCause` 主需求未解决、编译/运行时确定性崩溃或数据损坏、越界文件、安全/硬红线违例、或上一轮打回项未闭环）时，才判 `"verdict": "REWORK"` 并设 `"hasDeterministicBlocker": true`（`issues` 精炼控制在 1–4 条可执行修改点）。',
    '   - **严禁越界索要修改或请求主控扩权**：阶段 ③ 被 `planSpec.allowedFiles` 与 `nonGoals` 硬锁死；你**绝对禁止**以 `allowedFiles` 白名单之外的生产文件未修复为由输出 `"verdict": "REWORK"`（更禁止输出“请主控单独授权修改某越界文件”）。若发现 `allowedFiles` 之外或属于 `nonGoals` / 已分流待修项的真实缺陷（包括阶段 ③ 为解除越界死锁而移除了阶段 ⑤ 误加的白名单外红灯断言、同时完整保留了 `HEAD` 基线单测与本轮白名单单测的情形），必须输出 `"verdict": "PASS"`、`"hasDeterministicBlocker": false`，并将该白名单外问题写入 `"deferredFindings"` 入池！',
    '   - 若主方案扎实闭合，但你额外发现值得跟进的**次级并发边界、极端双失败场景或体验打磨建议**，请**不要因此判 `REWORK` 拖垮本轮**——直接判 `"verdict": "PASS"`、设 `"hasDeterministicBlocker": false`，并把这些次级发现填入 `"deferredFindings"`（最多 3 条，须附真实 `filePaths`），由云端自动沉淀进「待优化问题池」排期！',
    '   在回复末尾必须输出：',
    '<REVIEW_VERDICT_JSON>',
    '{"verdict":"PASS | REWORK","scopeOk":true,"antiBandAidOk":true,"coreLoopCompleteOk":true,"hasDeterministicBlocker":false,"summary":"审核结论摘要","issues":["仅当 REWORK 时填写 1-4 条确定性阻断问题与修改要求"],"deferredFindings":[{"title":"可选：次级边界问题标题","description":"具体场景与建议","evidence":"file.ts:123","filePaths":["真实相对路径"],"surface":"ui_ux|cloud|host|tests|boundary","severity":"medium"}]}',
    '</REVIEW_VERDICT_JSON>',
  ].join('\n');
}

export function buildTesterRolePrompt(opts: {
  projectName: string;
  featureNode: ProjectFeatureNodeView;
  activeMicroSpecCard?: FeatureMicroSpecCard | null;
  siblingMicroSpecs?: ReadonlyArray<SiblingMicroSpecSummary>;
  planSpec: PlanSpecArtifact;
  touchedFiles: string[];
  recommendedTestCommands: string[];
  reworkRound: number;
  remainingTesterReworkRounds?: number;
  deferredSameSliceTitles?: ReadonlyArray<string>;
  epicContext?: EpicSlicePromptContext | null;
  megaBatch?: MegaBatchContext | null;
  megaShardReceipts?: ReadonlyArray<MegaBatchShardReceipt> | null;
}): string {
  const activePlan = opts.epicContext
    ? resolveActiveSlicePlanSpec(opts.planSpec, opts.epicContext.sliceIndex)
    : opts.planSpec;
  const activeCard = opts.activeMicroSpecCard ?? opts.featureNode.microSpec ?? null;
  const safeCommands = Array.from(
    new Set([
      ...opts.recommendedTestCommands,
      ...(activePlan.targetedTests ?? []),
      ...(activeCard?.tier1VerifyCommands ?? []),
    ]),
  )
    .filter((c) => c.trim() && !isForbiddenPerSliceSlowE2eCommand(c))
    .slice(0, 6);
  const microSpecBlock = formatMicroSpecContextMarkdown(activeCard, opts.siblingMicroSpecs);
  const deferredTitles = (opts.deferredSameSliceTitles ?? [])
    .map((t) => neutralizeEmbeddedSlashCommands(t.trim()).slice(0, 140))
    .filter(Boolean)
    .slice(0, 8);
  const effectiveMaxTesterRounds = opts.megaBatch?.enabled
    ? MAX_MEGA_BATCH_TESTER_REWORK_ROUNDS
    : MAX_TESTER_REWORK_ROUNDS;
  const remainingTesterBudget =
    typeof opts.remainingTesterReworkRounds === 'number'
      ? Math.max(0, opts.remainingTesterReworkRounds)
      : effectiveMaxTesterRounds;
  const testerBudgetGuard =
    remainingTesterBudget === 0
      ? [
          '### ⚠ 测试返工配额终局护栏（剩余测试返工机会：0 轮）',
          '- 当前已无剩余测试返工配额。请聚焦运行**既有回归测试与本轮已实现行为的定向验证**，确保编译器与全量相关回归真实通过；',
          '- **严禁向测试文件中写入并残留尚未在生产代码实现的全新推测性对抗用例（这会直接导致 Gate 4 必败并销毁已验证改动）**！如发现值得后续拓展的边缘场景，请保持测试套件全绿并把该场景结构化写入 `"deferredFindings"` 入池排期！',
          '',
        ]
      : [];
  return [
    `【6 角色多 Agent 自优化 · 阶段 ⑤ 测试 Agent (Tester · Tier-1 定向快测内环) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
    `功能节点：\`${opts.featureNode.nodeKey}\` — ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)} · 返工轮次：${opts.reworkRound}（剩余独立测试返工预算：${remainingTesterBudget}/${effectiveMaxTesterRounds}）`,
    ...(opts.megaBatch?.enabled
      ? [
          `单 Worktree 大问题统一测试模式：合并 **${opts.megaBatch.findingCount}** 项待修问题（清单 \`${opts.megaBatch.manifestPath}\` · 已完成 ${opts.megaShardReceipts?.filter((s) => s.status === 'passed').length ?? 0}/${opts.megaShardReceipts?.length ?? 0} 个并行修复分片），请一次性运行覆盖受影响模块的定向单测与类型检查。`,
        ]
      : opts.epicContext
      ? [
          `同沙箱多切片进度：当前测试切片 \`${opts.epicContext.sliceId}\` [${opts.epicContext.sliceIndex + 1}/${opts.epicContext.totalSlices}] — ${neutralizeEmbeddedSlashCommands(opts.epicContext.sliceTitle)}`,
        ]
      : []),
    '',
    '### 方案契约与本次触及文件（严格验收边界 · 严禁越界造红灯）',
    `- 改动类型：\`${activePlan.changeKind}\` — ${neutralizeEmbeddedSlashCommands(activePlan.title)}`,
    `- 本轮目标根因（\`rootCause\`）：${neutralizeEmbeddedSlashCommands(activePlan.rootCause || activePlan.title)}`,
    `- 生产代码白名单（\`allowedFiles\` · 本轮唯一允许修复的生产文件）：${activePlan.allowedFiles.length > 0 ? activePlan.allowedFiles.map((f) => `\`${f}\``).join(', ') : '（以本次已改动生产文件为准）'}`,
    ...(activePlan.coreLoopChecklist && activePlan.coreLoopChecklist.length > 0
      ? [
          `- 本切片必测主业务闭环（\`coreLoopChecklist\`）：${activePlan.coreLoopChecklist.map((c) => neutralizeEmbeddedSlashCommands(c)).join('；')}`,
        ]
      : []),
    ...(activePlan.nonGoals.length > 0
      ? [
          `- 本轮明确排除项（\`nonGoals\` · 严禁为其编写失败红灯单测或借此触发 REWORK）：${activePlan.nonGoals.map((g) => neutralizeEmbeddedSlashCommands(g)).join('；')}`,
        ]
      : []),
    `- 七态边界：${neutralizeEmbeddedSlashCommands(activePlan.sevenStateContract || '覆盖正常、空态、错误与边界路径')}`,
    `- 已改动文件：${opts.touchedFiles.map((f) => `\`${f}\``).join(', ')}`,
    '',
    ...(deferredTitles.length > 0
      ? [
          '### 已分流至待修池的邻卡/同切片独立问题（本轮严禁为其编写失败单测或要求修复）',
          ...deferredTitles.map((t, i) => `  ${i + 1}. ${t}`),
          '',
        ]
      : []),
    ...(microSpecBlock ? [microSpecBlock, ''] : []),
    ...testerBudgetGuard,
    '### 推荐执行的 Tier-1 模块级定向验证命令（严禁运行全仓慢速 Playwright/浏览器 E2E）',
    ...(safeCommands.length > 0
      ? safeCommands.map((c) => `  - \`${c}\``)
      : ['  - `pnpm protocol:check`', '  - `pnpm typecheck`']),
    '',
    '### 阶段 ⑤ 测试 Agent 职责边界',
    '1. **仅允许补充或完善测试文件（`*.test.ts` / `*.test.tsx` / `*_test.go`），严禁修改任何生产源码文件！**（Cloud 门禁将在你结束后校验生产文件哈希未变更。）',
    '2. 对照上方微规格卡的 **七态矩阵、FD 错误/超时恢复、Zero-Stub 回滚与邻卡护栏**，**仅围绕本轮 `planSpec.rootCause` 与 `allowedFiles` 白名单内已实施的行为**检查并补齐精炼定向单测。微规格卡展示的是子模块全景，**绝对禁止**为 `planSpec.nonGoals`、上方「已分流至待修池的独立问题」或 `allowedFiles` 白名单之外的其他生产文件编写当前会失败的红灯断言！（阶段 ③ 被白名单硬锁死无权修改越界生产文件，留存越界红灯单测会导致流水线死锁并销毁沙箱。）若发现白名单外或 `nonGoals` 内的未修缺陷，**必须确保工作树内所有测试 100% 绿灯通过（移除任何针对越界文件的失败断言）**，输出 `"verdict": "PASS"` 并将其结构化填入 `"deferredFindings"` 由云端自动入池排期！',
    '3. 运行上述 Tier-1 定向单测与 `pnpm typecheck`。仅当 (a) 既有基线回归测试被本轮改动破坏，或 (b) 严格针对 `allowedFiles` 白名单内本轮改动的单测暴露出 `allowedFiles` 内的真实缺陷或编译失败时，才输出 `"verdict": "REWORK"` 并在 `issues` 中附上确切报错以打回阶段 ③ 修复 Agent；严禁因白名单外文件的历史未修问题触发 `"REWORK"` 或在工作树残留失败测试！',
    '4. 完成后在回复末尾输出 `<TEST_VERDICT_JSON>`：',
    '<TEST_VERDICT_JSON>',
    '{"verdict":"PASS | REWORK","summary":"测试覆盖与运行结论","executedCommands":["实际执行的命令"],"addedTests":["新增或更新的测试文件"],"issues":["仅当 REWORK 时填写具体失败信息"],"deferredFindings":[{"title":"可选：延后拓展的边缘测试/边界问题","description":"场景说明","evidence":"file.ts:123","filePaths":["真实相对路径"],"surface":"tests|boundary","severity":"low"}]}',
    '</TEST_VERDICT_JSON>',
  ].join('\n');
}

export function buildEvolverRolePrompt(opts: {
  projectName: string;
  featureNode: ProjectFeatureNodeView;
  scanReport: ScanReportArtifact | null;
  planSpec: PlanSpecArtifact | null;
  reviewVerdict: ReviewVerdictArtifact | null;
  testVerdict: TestVerdictArtifact | null;
  reworkRound: number;
  touchedFiles: string[];
  totalAdditions: number;
  totalDeletions: number;
  epicSliceReceipts?: ReadonlyArray<EpicSliceExecutionReceipt> | null;
  megaBatch?: MegaBatchContext | null;
  megaShardReceipts?: ReadonlyArray<MegaBatchShardReceipt> | null;
}): string {
  const megaSummaryLines =
    opts.megaBatch?.enabled && opts.megaShardReceipts && opts.megaShardReceipts.length > 0
      ? [
          `- 单 Worktree 大问题批次（合并 **${opts.megaBatch.findingCount}** 项 · 同沙箱并行 ${opts.megaBatch.inWorktreeConcurrency} 路 · 共 ${opts.megaShardReceipts.length} 个分片）：`,
          ...opts.megaShardReceipts.map(
            (sh) =>
              `  - \`${sh.shardId}\` [${sh.status}] ${neutralizeEmbeddedSlashCommands(sh.title)}（${sh.findingIds.length} 项 · 文件：${sh.touchedFiles.slice(0, 4).join(', ') || sh.allowedFiles.slice(0, 4).join(', ')}）`,
          ),
        ]
      : [];
  const epicSummaryLines =
    opts.epicSliceReceipts && opts.epicSliceReceipts.length >= 2
      ? [
          `- 同沙箱多切片纵深完成清单（共 ${opts.epicSliceReceipts.length} 个子功能切片，将合并生成一张完整功能验收卡）：`,
          ...opts.epicSliceReceipts.map(
            (r) =>
              `  - \`${r.sliceId}\` [${r.status}] ${neutralizeEmbeddedSlashCommands(r.title)}（+${r.additions}/-${r.deletions} · 文件：${r.touchedFiles.join(', ') || r.allowedFiles.join(', ')}）`,
          ),
        ]
      : [];
  return [
    `【6 角色多 Agent 自优化 · 阶段 ⑥ 反馈 Agent (Evolver · 轻量单轮总结沉淀) · ${neutralizeEmbeddedSlashCommands(opts.projectName)}】`,
    `功能节点：\`${opts.featureNode.nodeKey}\` — ${neutralizeEmbeddedSlashCommands(opts.featureNode.title)}`,
    `变更规模：${opts.touchedFiles.length} 个文件 (+${opts.totalAdditions}/-${opts.totalDeletions}) · 审核/测试返工轮次：${opts.reworkRound}`,
    '',
    '### 上游 5 角色结构化产物（无需再调用工具扫描全仓，直接基于下方材料一轮作答）',
    `- ① 扫描结论：${neutralizeEmbeddedSlashCommands(opts.scanReport?.summary || '已完成诊断')}`,
    `- ② 方案目标：${neutralizeEmbeddedSlashCommands(opts.planSpec?.title || '')}（类型：${opts.planSpec?.changeKind || 'bug_boundary'}，根因：${neutralizeEmbeddedSlashCommands(opts.planSpec?.rootCause || '')}）`,
    ...megaSummaryLines,
    ...epicSummaryLines,
    `- ④ 审核结论：${opts.reviewVerdict?.verdict || 'PASS'} — ${neutralizeEmbeddedSlashCommands(opts.reviewVerdict?.summary || '通过')}`,
    `- ⑤ 测试结论：${opts.testVerdict?.verdict || 'PASS'} — ${neutralizeEmbeddedSlashCommands(opts.testVerdict?.summary || '定向测试与四重门禁全绿')}`,
    `- 触及文件：${opts.touchedFiles.slice(0, 12).join(', ')}`,
    '',
    '### 阶段 ⑥ 反馈 Agent 要求（只读、无需调用工具、单轮直接输出 JSON，严禁改文件）',
    '1. 评估本次修复后该功能节点的健康评分（`nodeHealthScore: 0-100`）与简明中文收口摘要（`summary`）。',
    '2. 仅当本次经历了审核/测试返工（`reworkRound > 0`）或提炼出跨会话可复用的工程护栏时，填写 `lessonTitle` / `lessonRootCause` / `lessonFixSummary` / `lessonRuleMarkdown` 反哺记忆库（严守 L5 Propose-Only，仅生成 `proposed` 待审提案）；若该教训可表达为**无回溯风险的确定性静态正则守卫**，可额外填写 `lessonDeclarativeCheck`（结构为 `{"pathPrefix":"apps/cloud/src/...","excludePathPrefix":"可选排除路径","regex":"安全正则","reason":"违规说明"}`，无合适正则时置为 `null`）；日常普通修复上述字段全部置为 `null`（绝不制造碎片规则）。',
    '3. 仅当上游扫描顺带发现**位于其他功能节点/文件**的高价值待修项时才填入 `deferredFindings`；严禁对本次已修改的同一批文件再生成细碎尾随问题！',
    '4. 直接输出 `<EVOLVER_FEEDBACK_JSON>`：',
    '<EVOLVER_FEEDBACK_JSON>',
    '{"nodeHealthScore":92,"summary":"面向用户的简明优化成果总结","lessonTitle":null,"lessonRootCause":null,"lessonFixSummary":null,"lessonRuleMarkdown":null,"lessonDeclarativeCheck":null,"deferredFindings":[]}',
    '</EVOLVER_FEEDBACK_JSON>',
  ].join('\n');
}
