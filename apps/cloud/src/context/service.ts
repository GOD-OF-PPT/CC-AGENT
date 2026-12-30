import crypto from 'node:crypto';
import {
  createWSFrame,
  type AgentsMdSyncCommand,
  type ArtifactReadCommand,
  type ArtifactWriteCommand,
  type HarnessKind,
  type SequencedEventEnvelope,
} from '@cc-agent/protocol';
import { and, asc, desc, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import {
  artifacts,
  executorSwitches,
  hostEvents,
  projects,
  sessions,
  tasks,
  type HarnessThreadAnchor,
  type SessionRow,
  type TaskRow,
} from '../db/schema.js';
import type { WorkspaceDeltaSummary } from './preflight.js';
import { isExhaustedRateLimitEventPayload } from './ledger.js';
import { redactHandoffSensitive } from '../external/transcript.js';
import type { HostHub } from '../hosts/hub.js';
import {
  isSideChannelSessionRole,
  lookupHarnessAnchor,
  type SessionService,
} from '../sessions/service.js';
import { sliceUtf8Bytes, sortAndFilterTaskEvents } from '../sessions/wireProjection.js';
import type { TaskService } from '../tasks/service.js';
import {
  buildTaskProgressLedger,
  clipTextPreservingTail,
  extractPreservedLedgerNotes,
  LEDGER_FILE_PATH,
  LEDGER_REL_PATH,
  renderAcceptanceCriteriaLines,
  type LedgerRefreshTrigger,
  type TaskProgressLedgerResult,
} from './ledger.js';

export interface SyncFileDiff {
  targetFile: string;
  changed: boolean;
  unifiedDiff: string;
  before: string;
  after: string;
}

export interface AgentsMdSyncResult {
  sourceFile: string;
  applied: boolean;
  files: SyncFileDiff[];
}

export interface StandardHandoffInput {
  task: TaskRow;
  fromHarness: string;
  toHarness: string;
  completedWork: string[];
  remainingTodos: string[];
  keyFiles: string[];
  constraints: string[];
  extraNote?: string;
  ledgerPath?: string;
  suggestedSkills?: string[];
  now?: Date;
}

function buildHandoffFreshnessBanner(now?: Date): string {
  const ts = (now ?? new Date()).toISOString();
  return `> **Written at**: \`${ts}\` — Every claim below was true at this timestamp, but repository/workspace state (branches, git status/diff, PRs, issues, files) may have moved on. Verify current state before acting.`;
}

function extractSkillSlugFromPath(pathStr: string): string | null {
  const m = pathStr.replace(/\\/g, '/').match(/\/skills\/([^/]+)\/SKILL\.md$/i);
  return m?.[1]?.trim() || null;
}

/**
 * Standardized authoritative handoff template aligned with `mattpocock/skills@handoff`
 * (timestamp + freshness disclaimer, next-session focus, suggested skills, artifact referencing,
 * and sensitive-data redaction).
 */
export function buildStandardHandoffMarkdown(input: StandardHandoffInput): string {
  const {
    task,
    fromHarness,
    toHarness,
    completedWork,
    remainingTodos,
    keyFiles,
    constraints,
    extraNote,
    ledgerPath,
    suggestedSkills,
    now,
  } = input;
  const cleanSkills = Array.from(
    new Set(
      (suggestedSkills ?? [])
        .map((s) => s.trim().replace(/^[/\$]+/, ''))
        .filter((s) => Boolean(s) && s.toLowerCase() !== 'handoff'),
    ),
  );
  const artifactRefs: string[] = [];
  if (ledgerPath) {
    artifactRefs.push(`- Progress ledger: \`${ledgerPath}\` (canonical goal, checklist, and diff status — do not duplicate)`);
  }
  if (task.prUrl) {
    artifactRefs.push(`- Pull Request: ${task.prUrl}`);
  }

  const rawMd = [
    `# Handoff Document (${task.id})`,
    '',
    buildHandoffFreshnessBanner(now),
    '',
    `- **交接方向**: ${fromHarness} → ${toHarness}`,
    `- **分支 / Worktree**: \`${task.branchName ?? task.baseBranch}\` (\`${task.worktreePath ?? ''}\`)`,
    '',
    extraNote?.trim() ? '## Next Session Focus' : '',
    extraNote?.trim() ? redactHandoffSensitive(extraNote.trim()) : '',
    extraNote?.trim() ? '' : '',
    '## 任务目标',
    ledgerPath
      ? `${redactHandoffSensitive(task.title)}（完整任务目标与进度请参考 \`${ledgerPath}\`）`
      : redactHandoffSensitive(task.description?.trim() || task.title),
    '',
    '## Suggested Skills',
    cleanSkills.length > 0
      ? cleanSkills.map((s) => `- \`${s}\`（接手后优先调用该 Skill）`).join('\n')
      : '- 视具体子任务按需调用仓库或全局相关 Skill（如 `review`、`tdd`、`diagnose`）',
    '',
    artifactRefs.length > 0 ? '## Referenced Artifacts' : '',
    artifactRefs.length > 0 ? artifactRefs.join('\n') : '',
    artifactRefs.length > 0 ? '' : '',
    '## 已完成工作',
    completedWork.length > 0
      ? completedWork.map((x) => `- ${redactHandoffSensitive(x)}`).join('\n')
      : '- 尚未完成代码提交，请先运行 `git status` / `git diff` 核对当前工作区状态',
    '',
    '## 剩余待办',
    remainingTodos.length > 0
      ? remainingTodos.map((x) => `- ${redactHandoffSensitive(x)}`).join('\n')
      : `- 继续完成任务「${redactHandoffSensitive(task.title)}」并运行回归测试`,
    '',
    '## 涉及的关键文件与路径',
    keyFiles.length > 0 ? keyFiles.map((x) => `- ${x}`).join('\n') : '- （当前尚无未提交文件变更）',
    '',
    '## 已发现的约束或坑点',
    constraints.length > 0
      ? constraints.map((x) => `- ${redactHandoffSensitive(x)}`).join('\n')
      : '- 严禁执行系统关机/重启命令；`.agents/task/` 已自动排除出 git 提交。',
    '',
  ]
    .filter((line, i, arr) => !(line === '' && arr[i - 1] === ''))
    .join('\n');

  return redactHandoffSensitive(rawMd);
}

export interface DynamicHandoffEventInput {
  id: string;
  seq: number | bigint;
  sessionId: string | null;
  eventType: string;
  payloadJson: unknown;
  createdAt: Date | string;
}

export interface DynamicPortableHandoffInput {
  task: TaskRow;
  fromHarness: string;
  toHarness: string;
  targetChannelId?: string | null;
  targetModel?: string;
  targetContextWindowTokens?: number;
  events: DynamicHandoffEventInput[];
  /**
   * Pre-takeover messages imported from an external CLI transcript (`sourceRefJson.importedMessages`
   * or live `readExternalTranscript`). Prepended chronologically in `full_portable_handoff` mode
   * while keeping `delta_since_target_last_seen` watermark slicing exact over live `events`.
   */
  importedEvents?: DynamicHandoffEventInput[];
  priorSessions: SessionRow[];
  diffFiles?: Array<{ path?: string; additions?: number; deletions?: number }>;
  reason?: string;
  followUpPrompt?: string;
  /** Optional path or flag noting that `.agents/task/ledger.md` is live on disk for this task. */
  ledgerPath?: string;
  /** Persistent per-harness anchor (seeded on external takeover or prior turn settle). */
  targetAnchor?: HarnessThreadAnchor | null;
  /** Exact files modified/added/deleted on disk since targetHarness last ran. */
  workspaceDelta?: WorkspaceDeltaSummary | null;
  /** MCP servers bridged into the target session. */
  bridgedMcpNames?: string[];
  /** Mirrored skill paths inside `.agents/task/skills/<slug>/SKILL.md`. */
  bridgedSkillPaths?: string[];
  /** Project rule files not natively loaded by targetHarness (e.g. AGENTS.md when targeting claude). */
  ruleFilesToAnchor?: string[];
  /** Saved screenshots / generated image artifact paths for multimodal handoff reference. */
  imageAssetPaths?: Array<{ path: string; label?: string }>;
}

/**
 * Converts external transcript preview messages (`ExternalPreviewMessage[]` from
 * `sourceRefJson.importedMessages` or live `readExternalTranscript`) into synthetic
 * `DynamicHandoffEventInput` items covering user/assistant dialogue, non-read tool outputs,
 * and error lines so cross-harness switches retain complete pre-takeover context.
 */
export function convertImportedMessagesToHandoffEvents(
  importedMessages: unknown,
  fallbackTimestamp?: string,
): DynamicHandoffEventInput[] {
  if (!Array.isArray(importedMessages) || importedMessages.length === 0) {
    return [];
  }
  const baseMs = fallbackTimestamp ? Date.parse(fallbackTimestamp) : Number.NaN;
  const anchorMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const out: DynamicHandoffEventInput[] = [];
  const total = importedMessages.length;

  for (let idx = 0; idx < total; idx++) {
    const raw = importedMessages[idx];
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as {
      id?: unknown;
      role?: unknown;
      text?: unknown;
      timestamp?: unknown;
      toolMeta?: {
        category?: unknown;
        summary?: unknown;
        toolName?: unknown;
        outputPreview?: unknown;
        status?: unknown;
      };
    };
    const role = typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
    const text = typeof m.text === 'string' ? m.text.trim() : '';
    const rawTs = typeof m.timestamp === 'string' ? m.timestamp.trim() : '';
    const parsedTs = rawTs ? Date.parse(rawTs) : Number.NaN;
    const createdAt = Number.isFinite(parsedTs)
      ? new Date(parsedTs).toISOString()
      : new Date(anchorMs - (total - idx) * 1000).toISOString();
    const id = `ext_imp_${String(idx + 1).padStart(5, '0')}`;
    const seq = -(total - idx);

    if ((role === 'user' || role === 'assistant') && text) {
      out.push({
        id,
        seq,
        sessionId: null,
        eventType: 'message',
        payloadJson: { role, text },
        createdAt,
      });
    } else if (role === 'tool') {
      const tm = m.toolMeta && typeof m.toolMeta === 'object' ? m.toolMeta : null;
      const category = typeof tm?.category === 'string' && tm.category.trim() ? tm.category.trim() : 'other';
      const rawToolName = typeof tm?.toolName === 'string' ? tm.toolName.trim() : '';
      const summary =
        typeof tm?.summary === 'string' && tm.summary.trim()
          ? tm.summary.trim()
          : rawToolName;
      const isMcpTool =
        category === 'mcp' ||
        /^mcp__|^\[mcp\]\s+|___/i.test(rawToolName) ||
        /^mcp__|^\[mcp\]\s+|___/i.test(summary);
      const mentionsSkillFile = /[/\\]skills[/\\][A-Za-z0-9._-]+[/\\]SKILL\.md/i.test(`${summary} ${text}`);
      if (category === 'read' && !isMcpTool && !mentionsSkillFile) continue;
      const outputPreview =
        typeof tm?.outputPreview === 'string' && tm.outputPreview.trim()
          ? tm.outputPreview.trim()
          : text;
      const statusStr = typeof tm?.status === 'string' ? tm.status.trim().toLowerCase() : '';
      const isError =
        statusStr === 'error' ||
        statusStr === 'failed' ||
        /\b(?:error|failed|exception|rate.?limit|usage.?limit|429)\b/i.test(outputPreview.slice(0, 300));
      if (isError || isMcpTool || mentionsSkillFile || (category === 'command' && outputPreview)) {
        out.push({
          id,
          seq,
          sessionId: null,
          eventType: 'tool_result',
          payloadJson: {
            category,
            summary: summary || 'tool',
            toolName: rawToolName || summary || 'tool',
            outputPreview: isMcpTool || mentionsSkillFile ? outputPreview.slice(0, 400) : outputPreview,
            isError,
          },
          createdAt,
        });
      }
    } else if (role === 'system' && text) {
      if (/\b(?:error|failed|rate.?limit|usage.?limit|quota|429|503)\b/i.test(text)) {
        out.push({
          id,
          seq,
          sessionId: null,
          eventType: 'error',
          payloadJson: { message: text },
          createdAt,
        });
      }
    }
  }

  return out;
}

export interface DynamicPortableHandoffResult {
  markdown: string;
  mode: 'full_portable_handoff' | 'delta_since_target_last_seen';
  estimatedTokens: number;
  byteLength: number;
  maxBudgetBytes: number;
  resumeExternalThreadId?: string;
  totalEventCount: number;
  includedEventCount: number;
}

const HANDOFF_MAX_TOKENS = 16_000;
const HANDOFF_MAX_BYTES = 64_000;
const HANDOFF_COMMAND_TAIL_CHARS = 2_000;

/**
 * Dual-layer 16k-token dynamic-budget Portable Handoff synthesizer (M3 Section 3.4).
 * - Hard budget: min(16_000 tokens, 64_000 bytes, targetContextWindow * 0.25).
 * - Strictly excludes `reasoning`, binary/base64 attachments, and oversized read-file bodies.
 * - Automatically detects `delta_since_target_last_seen` when returning to a harness that
 *   previously drove this task so native `--resume` sessions only receive missing delta turns.
 */
export function buildDynamicPortableHandoff(
  input: DynamicPortableHandoffInput,
): DynamicPortableHandoffResult {
  const ctxWindow = Math.max(8_000, input.targetContextWindowTokens ?? 128_000);
  const maxTokens = Math.min(HANDOFF_MAX_TOKENS, Math.floor(ctxWindow * 0.25));
  const maxBudgetBytes = Math.min(HANDOFF_MAX_BYTES, maxTokens * 4);

  // Chronological sort (stable across negative user virtualSeq & positive host seq)
  const sortEvents = (list: DynamicHandoffEventInput[]) =>
    [...list].sort((a, b) => {
      const ta = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
      const tb = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
      if (ta !== tb) return ta - tb;
      return a.id.localeCompare(b.id);
    });

  const sortedLiveEvents = sortEvents(input.events);
  const sortedImportedEvents = sortEvents(input.importedEvents ?? []);

  // Check if targetHarness has a persistent thread anchor (including original external takeover thread!)
  // or previously drove an earlier prefix of this task's live events.
  let mode: 'full_portable_handoff' | 'delta_since_target_last_seen' = 'full_portable_handoff';
  let relevantEvents = [...sortedImportedEvents, ...sortedLiveEvents];
  let resumeExternalThreadId: string | undefined;

  const anchor = input.targetAnchor && input.targetAnchor.externalThreadId ? input.targetAnchor : null;
  if (anchor) {
    mode = 'delta_since_target_last_seen';
    resumeExternalThreadId = anchor.externalThreadId;
    if (anchor.lastSeenEventId === '__origin_takeover__') {
      // Original external thread already holds all pre-takeover imported turns; send only post-takeover live events!
      relevantEvents = sortedLiveEvents;
    } else if (anchor.lastSeenEventId) {
      const idx = sortedLiveEvents.findIndex((e) => e.id === anchor.lastSeenEventId);
      if (idx >= 0) {
        relevantEvents = sortedLiveEvents.slice(idx + 1);
      } else {
        const anchorMs = Date.parse(anchor.lastSeenTimestamp || '');
        if (Number.isFinite(anchorMs)) {
          relevantEvents = sortedLiveEvents.filter((e) => {
            const ms = e.createdAt instanceof Date ? e.createdAt.getTime() : Date.parse(String(e.createdAt));
            return Number.isFinite(ms) && ms > anchorMs;
          });
        } else {
          relevantEvents = sortedLiveEvents;
        }
      }
    } else {
      const anchorMs = Date.parse(anchor.lastSeenTimestamp || '');
      if (Number.isFinite(anchorMs)) {
        relevantEvents = sortedLiveEvents.filter((e) => {
          const ms = e.createdAt instanceof Date ? e.createdAt.getTime() : Date.parse(String(e.createdAt));
          return Number.isFinite(ms) && ms > anchorMs;
        });
      }
    }
  } else {
    const matchingPrior = input.priorSessions
      .filter(
        (s) =>
          s.harness === input.toHarness &&
          (s.channelId ?? null) === (input.targetChannelId ?? null) &&
          s.role !== 'supervisor' &&
          s.role !== 'cross_reviewer' &&
          typeof s.lastSeenEventSeq === 'number' &&
          s.lastSeenEventSeq > 0,
      )
      .sort((a, b) => (b.lastSeenEventSeq ?? 0) - (a.lastSeenEventSeq ?? 0));

    if (matchingPrior.length > 0) {
      const latestMatch = matchingPrior[0];
      const lastSeenCount = latestMatch.lastSeenEventSeq ?? 0;
      if (lastSeenCount > 0 && lastSeenCount <= sortedLiveEvents.length) {
        mode = 'delta_since_target_last_seen';
        relevantEvents = sortedLiveEvents.slice(lastSeenCount);
        if (latestMatch.externalThreadId) {
          resumeExternalThreadId = latestMatch.externalThreadId;
        }
      }
    }
  }

  // Coalesce contiguous assistant streaming deltas & skip reasoning / binary noise
  const dialogueTurns: Array<{ who: string; text: string }> = [];
  const errorLines: string[] = [];
  const discoveredSkills = new Set<string>();
  let latestCmdSummary = '';
  let latestCmdTail = '';

  for (const p of input.bridgedSkillPaths ?? []) {
    const slug = extractSkillSlugFromPath(p);
    if (slug && slug.toLowerCase() !== 'handoff') discoveredSkills.add(slug);
  }
  for (const ev of [...sortedImportedEvents, ...sortedLiveEvents]) {
    if (ev.eventType !== 'message') continue;
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;
    if (Array.isArray(p.chips)) {
      for (const ch of p.chips) {
        if (!ch || typeof ch !== 'object') continue;
        const c = ch as Record<string, unknown>;
        if (c.kind === 'skill') {
          const rawSlug = String(c.value || c.label || '').trim().replace(/^[/\$]+/, '');
          if (rawSlug && rawSlug.toLowerCase() !== 'handoff') discoveredSkills.add(rawSlug);
        }
      }
    }
  }

  for (const ev of relevantEvents) {
    if (ev.eventType === 'reasoning') continue; // Strictly strip chain-of-thought
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;

    if (ev.eventType === 'message') {
      const rawText = typeof p.text === 'string' ? p.text : '';
      if (!rawText.trim()) continue;
      // Strip any inline data:image base64 strings just in case
      const cleanText = redactHandoffSensitive(
        rawText.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image-attachment]'),
      );
      const who = p.role === 'user' ? 'User' : 'Assistant';
      const prev = dialogueTurns[dialogueTurns.length - 1];
      if (who === 'Assistant' && p.delta && prev && prev.who === 'Assistant') {
        prev.text += cleanText;
      } else {
        dialogueTurns.push({ who, text: cleanText });
      }
    } else if (ev.eventType === 'error' || ev.eventType === 'rate_limit') {
      if (ev.eventType === 'rate_limit' && !isExhaustedRateLimitEventPayload(p)) continue;
      if (ev.eventType === 'error' && (p.willRetry === true || p.will_retry === true)) continue;
      const nestedErrMsg =
        p.error && typeof p.error === 'object' && typeof (p.error as Record<string, unknown>).message === 'string'
          ? String((p.error as Record<string, unknown>).message).trim()
          : '';
      const msg =
        typeof p.message === 'string' && p.message.trim()
          ? p.message.trim()
          : typeof p.error === 'string' && p.error.trim()
            ? p.error.trim()
            : nestedErrMsg ||
              (ev.eventType === 'rate_limit'
                ? '上游订阅额度已耗尽或触发速率限制 (rate_limit)'
                : '');
      if (msg) {
        const prefix = ev.eventType === 'rate_limit' ? '[额度耗尽 / Rate Limit] ' : '';
        errorLines.push(redactHandoffSensitive((prefix + msg).slice(0, 600)));
      }
    } else if (ev.eventType === 'tool_result') {
      const cat = String(p.category ?? 'other');
      if (cat === 'read') continue; // Strictly exclude verbose read-file dumps
      const summary = typeof p.summary === 'string' ? p.summary : typeof p.toolName === 'string' ? p.toolName : '';
      const rawOut =
        typeof p.outputPreview === 'string'
          ? p.outputPreview
          : typeof p.output === 'string'
            ? p.output
            : '';
      if (p.isError && (summary || rawOut)) {
        errorLines.push(redactHandoffSensitive(`[Tool Error] ${summary}: ${rawOut.slice(0, 400)}`));
      }
      if (cat === 'command' && rawOut.trim()) {
        latestCmdSummary = redactHandoffSensitive(summary || 'command');
        const cleaned = redactHandoffSensitive(rawOut.trim());
        latestCmdTail =
          cleaned.length > HANDOFF_COMMAND_TAIL_CHARS
            ? `…(tail ${HANDOFF_COMMAND_TAIL_CHARS} chars)\n${cleaned.slice(-HANDOFF_COMMAND_TAIL_CHARS)}`
            : cleaned;
      }
    }
  }

  // Priority 1: Header + Timestamp/Freshness Disclaimer + Next Session Focus + Suggested Skills
  const hasLedgerRef = Boolean(input.ledgerPath);
  const safeTaskTitle = redactHandoffSensitive(input.task.title);
  const rawTaskGoal = redactHandoffSensitive(input.task.description?.trim() || input.task.title);
  const taskGoalBudget = hasLedgerRef
    ? Math.max(900, Math.min(8_000, Math.floor(maxBudgetBytes * 0.13)))
    : Math.max(1_200, Math.min(14_000, Math.floor(maxBudgetBytes * 0.22)));
  const taskGoalExcerpt = clipTextPreservingTail(rawTaskGoal, taskGoalBudget);
  const goalAnchorText = hasLedgerRef
    ? `${safeTaskTitle}（完整任务目标、进度清单与改动汇总见 \`${input.ledgerPath}\`；以下保留当前任务目标与末尾验收条款）\n${taskGoalExcerpt}`
    : taskGoalExcerpt;

  // Long follow-up instructions must never crowd out the task goal / acceptance criteria:
  // render one bounded copy at the header and keep the footer as a short pointer instead of duplicating it.
  const rawFocusPrompt = input.followUpPrompt?.trim()
    ? redactHandoffSensitive(input.followUpPrompt.trim())
    : '';
  const focusBudget = Math.max(480, Math.min(6_000, Math.floor(maxBudgetBytes * 0.1)));
  const focusText = rawFocusPrompt ? clipTextPreservingTail(rawFocusPrompt, focusBudget) : '';

  const suggestedSkillList = Array.from(discoveredSkills).slice(0, 16);
  const artifactRefLines: string[] = [];
  if (input.ledgerPath) {
    artifactRefLines.push(`- 结构化进度账本: \`${input.ledgerPath}\`（权威基准，涵盖目标、Checklist、验证与保留决策）`);
  }
  if (input.task.prUrl) {
    artifactRefLines.push(`- Pull Request: ${input.task.prUrl}`);
  }

  const headerCoreLines = [
    mode === 'delta_since_target_last_seen'
      ? `# Handoff Document — 增量回切 (${input.task.id} · delta_since_target_last_seen)`
      : `# Handoff Document — 便携交接 (${input.task.id})`,
    '',
    buildHandoffFreshnessBanner(),
    '',
    `- **交接方向**: ${input.fromHarness} → ${input.toHarness}${input.targetModel ? ` (${input.targetModel})` : ''}`,
    `- **模式**: \`${mode}\`${resumeExternalThreadId ? ` · 原生续聊 \`${resumeExternalThreadId}\`` : ''}`,
    `- **分支 / Worktree**: \`${input.task.branchName ?? input.task.baseBranch}\` (\`${input.task.worktreePath ?? ''}\`)`,
    input.reason ? `- **原因**: ${clipTextPreservingTail(redactHandoffSensitive(input.reason), 600)}` : '',
    '',
    '## 任务目标与约束',
    goalAnchorText,
    '- 严禁执行系统关机/重启命令；`.agents/task/` 已自动排除出 git 提交。',
    '',
  ].filter((l, i, arr) => !(l === '' && arr[i - 1] === ''));

  const focusLines = focusText
    ? ['## Next Session Focus', focusText, '']
    : [];

  const headerTailLines = [
    '## Suggested Skills',
    suggestedSkillList.length > 0
      ? suggestedSkillList.map((s) => `- \`${s}\`（接手后优先调用该 Skill）`).join('\n')
      : '- 按任务需要调用相关 Skill（如 `review`、`tdd`、`diagnose`）',
    '',
    artifactRefLines.length > 0 ? '## Referenced Artifacts' : '',
    artifactRefLines.length > 0 ? artifactRefLines.join('\n') : '',
    artifactRefLines.length > 0 ? '' : '',
  ].filter((l, i, arr) => !(l === '' && arr[i - 1] === ''));

  // Priority 1.5: Offline Workspace Delta Reconciliation (critical when resuming a native thread!)
  const deltaReconcileLines: string[] = [];
  if (mode === 'delta_since_target_last_seen' && input.workspaceDelta?.hasChanges) {
    deltaReconcileLines.push(
      '## 离线期间磁盘变更对账（编辑前必须重新读取）',
      `> **警告**：在你上次暂停后，其他执行器（\`${input.fromHarness}\`）已在工作区修改了下列文件。**你历史上下文中对这些文件的旧 \`read_file\` 记忆已过期**，动笔修改或打补丁前必须重新读取最新磁盘文件！`,
    );
    if (input.workspaceDelta.headChanged) {
      deltaReconcileLines.push(
        `- **Git HEAD 已推进**: \`${input.workspaceDelta.oldHeadSha.slice(0, 8)}\` → \`${input.workspaceDelta.newHeadSha.slice(0, 8)}\``,
      );
    }
    if (input.workspaceDelta.modified.length > 0) {
      deltaReconcileLines.push(
        `- **离线期间被修改 (${input.workspaceDelta.modified.length})**: ${input.workspaceDelta.modified.slice(0, 30).map((f) => `\`${f}\``).join('、')}`,
      );
    }
    if (input.workspaceDelta.added.length > 0) {
      deltaReconcileLines.push(
        `- **离线期间新增 (${input.workspaceDelta.added.length})**: ${input.workspaceDelta.added.slice(0, 30).map((f) => `\`${f}\``).join('、')}`,
      );
    }
    if (input.workspaceDelta.deleted.length > 0) {
      deltaReconcileLines.push(
        `- **离线期间删除 (${input.workspaceDelta.deleted.length})**: ${input.workspaceDelta.deleted.slice(0, 30).map((f) => `\`${f}\``).join('、')}`,
      );
    }
    deltaReconcileLines.push('');
  }

  // Priority 1.6: Bridged Capabilities (MCP / Skills) & Project Rule Anchors
  const bridgeSectionLines: string[] = [];
  const bridgedMcps = (input.bridgedMcpNames ?? []).filter(Boolean);
  const bridgedSkillPaths = (input.bridgedSkillPaths ?? []).filter(Boolean);
  const ruleFiles = (input.ruleFilesToAnchor ?? []).filter(Boolean);
  if (bridgedMcps.length > 0 || bridgedSkillPaths.length > 0 || ruleFiles.length > 0) {
    bridgeSectionLines.push('## 已桥接能力与项目规范锚点');
    if (bridgedMcps.length > 0) {
      bridgeSectionLines.push(
        `- **会话级桥接 MCP Server**: ${bridgedMcps.map((m) => `\`${m}\``).join('、')}（已随本会话动态注入，可直接调用）`,
      );
    }
    if (bridgedSkillPaths.length > 0) {
      bridgeSectionLines.push(
        `- **本任务已激活的 Skill（已镜像至工作区内，接手后请优先读取）**: ${bridgedSkillPaths.map((p) => `\`${p}\``).join('、')}`,
      );
    }
    if (ruleFiles.length > 0) {
      bridgeSectionLines.push(
        `- **项目规范必读锚点**: ${ruleFiles.map((r) => `\`${r}\``).join('、')}（目标引擎默认不自动加载这些文件，请严格遵循其中的仓库规则）`,
      );
    }
    bridgeSectionLines.push('');
  }

  // Priority 1.7: Multimodal Visual Screenshot & Generated Image Artifact Index
  const visualAssetMap = new Map<string, string>();
  for (const ev of [...sortedImportedEvents, ...sortedLiveEvents]) {
    if (ev.eventType !== 'message') continue;
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;
    if (!Array.isArray(p.attachments)) continue;
    for (const att of p.attachments) {
      if (!att || typeof att !== 'object') continue;
      const a = att as Record<string, unknown>;
      const mime = typeof a.mimeType === 'string' ? a.mimeType.toLowerCase() : '';
      const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl.toLowerCase() : '';
      if (!mime.startsWith('image/') && !dataUrl.startsWith('data:image/')) continue;
      const savedRelPath = typeof a.savedRelPath === 'string' && a.savedRelPath.trim() ? a.savedRelPath.trim() : '';
      const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : 'screenshot.png';
      const key = savedRelPath || name;
      if (!visualAssetMap.has(key)) {
        visualAssetMap.set(key, savedRelPath ? name : '会话内嵌图片附件');
      }
    }
  }
  for (const img of input.imageAssetPaths ?? []) {
    const p = img?.path?.trim();
    if (!p || visualAssetMap.has(p)) continue;
    visualAssetMap.set(p, img.label?.trim() || '任务图片产物');
  }
  const visualAssetLines: string[] = [];
  if (visualAssetMap.size > 0) {
    visualAssetLines.push(
      '## 视觉截图与图片产物索引',
      '> 以下截图/图片已保存在工作区内，如当前任务涉及 UI 或视觉细节且你支持视觉输入，请直接读取对应文件查看：',
    );
    for (const [imgPath, label] of Array.from(visualAssetMap.entries()).slice(0, 12)) {
      visualAssetLines.push(`- \`${imgPath}\`${label ? `（${label}）` : ''}`);
    }
    visualAssetLines.push('');
  }

  // Priority 1.8: Goal Mode contract & acceptance criteria — prioritized ahead of dialogue and diff details.
  const goalSectionLines: string[] = [];
  if (input.task.goalJson) {
    const g = input.task.goalJson;
    const criteria = Array.isArray(g.acceptanceCriteria) ? g.acceptanceCriteria : [];
    const passed = criteria.filter((c) => c.passes).length;
    const objectiveBudget = Math.max(600, Math.min(4_000, Math.floor(maxBudgetBytes * 0.07)));
    const criteriaBudget = Math.max(900, Math.min(9_000, Math.floor(maxBudgetBytes * 0.14)));
    const safeCriteria = criteria.map((c) => ({
      id: c.id,
      title: redactHandoffSensitive(c.title ?? ''),
      passes: c.passes,
      evidence: c.evidence ? redactHandoffSensitive(c.evidence) : undefined,
    }));
    goalSectionLines.push(
      `## 目标模式契约 (Goal Mode · ${g.status} · 第 ${g.currentIteration}/${g.maxIterations} 轮 · 验收 ${passed}/${criteria.length})`,
      `- **锁定目标**: ${clipTextPreservingTail(redactHandoffSensitive(g.objective ?? ''), objectiveBudget)}`,
      ...(g.verifyCommand
        ? [`- **硬验证门禁**: \`${clipTextPreservingTail(redactHandoffSensitive(g.verifyCommand), 600)}\``]
        : []),
      ...renderAcceptanceCriteriaLines(safeCriteria, criteriaBudget),
      '',
    );
  }

  // Highest-priority block: task goal + goal-mode acceptance contract precede Next Session Focus,
  // skills, diff/dialogue, so a long follow-up prompt can never evict the current task's requirements.
  const priorityLines = [
    ...headerCoreLines,
    ...goalSectionLines,
    ...focusLines,
    ...headerTailLines,
  ];

  // Priority 3: Changed Files & Error Diagnostics (reference ledger.md without duplicating long diff lists when ledgerPath is set)
  const diffSectionLines: string[] = ['## 变更文件与错误诊断'];
  const changed = Array.isArray(input.diffFiles) ? input.diffFiles : [];
  if (changed.length > 0) {
    if (hasLedgerRef) {
      const previewPaths = changed
        .slice(0, 8)
        .map((f) => `\`${redactHandoffSensitive(f.path ?? 'unknown')}\``);
      const previewSuffix =
        previewPaths.length > 0
          ? `含 ${previewPaths.join('、')}${changed.length > previewPaths.length ? ` 等 ${changed.length} 项` : ''}；`
          : '';
      diffSectionLines.push(
        `- 当前工作区有 ${changed.length} 个未提交变更文件（${previewSuffix}完整清单见 \`${input.ledgerPath}\` 或执行 \`git status --short\` 核验）。`,
      );
    } else {
      for (const f of changed.slice(0, 40)) {
        diffSectionLines.push(`- \`${f.path ?? 'unknown'}\` (+${f.additions ?? 0} / -${f.deletions ?? 0})`);
      }
    }
  } else {
    diffSectionLines.push('- （当前尚无未提交文件变更）');
  }
  if (errorLines.length > 0) {
    diffSectionLines.push('', '### 近期报错');
    for (const err of errorLines.slice(-6)) {
      diffSectionLines.push(`- ${err}`);
    }
  }
  diffSectionLines.push('');

  // Priority 4: Latest Command Output Tail (<= 2,000 chars)
  const cmdSectionLines: string[] = [];
  if (latestCmdTail) {
    cmdSectionLines.push('## 最近命令输出尾部', `> \`${latestCmdSummary}\``, '```text', latestCmdTail, '```', '');
  }

  // Footer instructions (point back to the bounded Next Session Focus instead of duplicating it)
  const footerLines = [
    '## 接手指令',
    focusText
      ? '请以上方 `## Next Session Focus` 中的接手指令为准，在满足当前任务目标与全部验收条款后再收口。'
      : '请基于当前 worktree 状态与上述交接上下文继续推进任务，避免重复已完成改动。',
    '',
  ];

  // Goal + acceptance criteria are the highest priority; fit secondary sections only from remaining budget.
  const priorityBaseBytes = Buffer.byteLength(
    [...priorityLines, ...footerLines].join('\n'),
    'utf8',
  );
  const secondaryCandidates = [
    { key: 'diff', lines: diffSectionLines, priority: 5 },
    { key: 'delta', lines: deltaReconcileLines, priority: 4 },
    { key: 'bridge', lines: bridgeSectionLines, priority: 3 },
    { key: 'visual', lines: visualAssetLines, priority: 2 },
    { key: 'cmd', lines: cmdSectionLines, priority: 1 },
  ];
  let secondaryBudget = Math.max(0, maxBudgetBytes - priorityBaseBytes - 128);
  const keptSecondary = new Map<string, string[]>();
  for (const candidate of [...secondaryCandidates].sort((a, b) => b.priority - a.priority)) {
    if (candidate.lines.length === 0) continue;
    const text = candidate.lines.join('\n');
    const bytes = Buffer.byteLength(text, 'utf8') + 1;
    if (bytes <= secondaryBudget) {
      keptSecondary.set(candidate.key, candidate.lines);
      secondaryBudget -= bytes;
    } else if (secondaryBudget > 120) {
      const trimmed = sliceUtf8Bytes(text, secondaryBudget - 1).text;
      if (trimmed.trim()) {
        keptSecondary.set(candidate.key, [trimmed]);
        secondaryBudget = 0;
      }
    }
  }
  const keptDelta = keptSecondary.get('delta') ?? [];
  const keptBridge = keptSecondary.get('bridge') ?? [];
  const keptVisual = keptSecondary.get('visual') ?? [];
  const keptDiff = keptSecondary.get('diff') ?? [];
  const keptCmd = keptSecondary.get('cmd') ?? [];

  const baseBlock = [
    ...priorityLines,
    ...keptDelta,
    ...keptBridge,
    ...keptVisual,
    ...keptDiff,
    ...keptCmd,
    ...footerLines,
  ].join('\n');
  const baseBytes = Buffer.byteLength(baseBlock, 'utf8');
  const remainingForDialogue = Math.max(0, maxBudgetBytes - baseBytes - 256);

  // Priority 2: Pack recent dialogue turns newest-first within remaining budget, then restore chronological order
  const packedTurns: string[] = [];
  let usedDialogueBytes = 0;
  for (let i = dialogueTurns.length - 1; i >= 0; i--) {
    const turn = dialogueTurns[i];
    const perTurnCap = Math.min(4_000, Math.max(600, Math.floor(remainingForDialogue * 0.45)));
    const trimmedBody =
      turn.text.length > perTurnCap ? `${turn.text.slice(0, perTurnCap)}…(已按预算裁剪)` : turn.text;
    const entry = `- **${turn.who}**: ${trimmedBody}`;
    const entryBytes = Buffer.byteLength(entry + '\n', 'utf8');
    if (usedDialogueBytes + entryBytes > remainingForDialogue) {
      break;
    }
    packedTurns.unshift(entry);
    usedDialogueBytes += entryBytes;
  }

  const dialogueSection =
    packedTurns.length > 0
      ? [
          mode === 'delta_since_target_last_seen' ? '## 增量对话轮次（自上次离开后）' : '## 近期关键对话轮次',
          ...packedTurns,
          '',
        ]
      : [
          mode === 'delta_since_target_last_seen' ? '## 增量对话轮次（自上次离开后）' : '## 近期关键对话轮次',
          '- （暂无新增对话轮次）',
          '',
        ];

  const assembled = [
    ...priorityLines,
    ...keptDelta,
    ...keptBridge,
    ...keptVisual,
    ...dialogueSection,
    ...keptDiff,
    ...keptCmd,
    ...footerLines,
  ].join('\n');

  const finalSlice = sliceUtf8Bytes(assembled, maxBudgetBytes);
  const byteLength = Buffer.byteLength(finalSlice.text, 'utf8');

  return {
    markdown: finalSlice.text,
    mode,
    estimatedTokens: Math.ceil(byteLength / 4),
    byteLength,
    maxBudgetBytes,
    resumeExternalThreadId,
    totalEventCount: sortedImportedEvents.length + sortedLiveEvents.length,
    includedEventCount: relevantEvents.length,
  };
}

interface PendingCrossReview {
  taskId: string;
  hostId: string;
  worktreePath: string;
  reviewerHarness: HarnessKind;
  prevHarness: HarnessKind;
  prevModel: string;
  prevEffort: string;
  collectedText: string[];
}

/**
 * Upserts the single canonical `kind: 'ledger'` artifact row for a task so automatic per-turn
 * ledger refreshes keep DB state fresh without creating duplicate artifact cards.
 */
export async function upsertTaskLedgerArtifact(
  db: AppDb,
  taskId: string,
  sessionId: string | null,
  ledger: TaskProgressLedgerResult,
  trigger?: LedgerRefreshTrigger,
  writtenToDisk = false,
): Promise<string> {
  const existing = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.kind, 'ledger')))
    .orderBy(desc(artifacts.createdAt))
    .limit(1);

  const metaJson = {
    stopCause: ledger.stopCause,
    writtenToDisk,
    completedCount: ledger.completedCount,
    pendingCount: ledger.pendingCount,
    changedFileCount: ledger.changedFileCount,
    turnCount: ledger.turnCount,
    estimatedTokens: ledger.estimatedTokens,
    byteLength: ledger.byteLength,
    hasManualNotes: Boolean(ledger.preservedNotes),
    trigger: trigger ?? 'manual_refresh',
    updatedAt: new Date().toISOString(),
  };

  if (existing.length > 0) {
    await db
      .update(artifacts)
      .set({
        sessionId: sessionId ?? null,
        title: `任务进度账本 (${ledger.completedCount}/${ledger.completedCount + ledger.pendingCount} 项)`,
        filePath: writtenToDisk ? LEDGER_FILE_PATH : null,
        mimeType: 'text/markdown',
        contentText: ledger.markdown,
        metaJson,
      })
      .where(eq(artifacts.id, existing[0].id));
    return existing[0].id;
  }

  const artId = `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await db.insert(artifacts).values({
    id: artId,
    taskId,
    sessionId: sessionId ?? null,
    kind: 'ledger',
    title: `任务进度账本 (${ledger.completedCount}/${ledger.completedCount + ledger.pendingCount} 项)`,
    filePath: writtenToDisk ? LEDGER_FILE_PATH : null,
    mimeType: 'text/markdown',
    contentText: ledger.markdown,
    metaJson,
  });
  return artId;
}

export class ContextService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService: TaskService;
  private readonly sessionService: SessionService;
  private readonly activeReviews = new Map<string, PendingCrossReview>();
  private readonly ledgerRefreshChains = new Map<string, Promise<unknown>>();

  constructor(db: AppDb, hub: HostHub, taskService: TaskService, sessionService: SessionService) {
    this.db = db;
    this.hub = hub;
    this.taskService = taskService;
    this.sessionService = sessionService;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
    if (typeof this.sessionService?.onTaskTurnSettled === 'function') {
      this.sessionService.onTaskTurnSettled((info) => {
        if (isSideChannelSessionRole(info.sessionRole)) return;
        this.scheduleLedgerRefresh(info.taskId, {
          trigger: info.status === 'failed' ? 'turn_failed' : 'turn_completed',
          sessionId: info.sessionId,
          stopCause: info.stopCause,
        });
      });
    }
  }

  private enqueueLedgerOperation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const prev = this.ledgerRefreshChains.get(taskId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.ledgerRefreshChains.set(taskId, tail);
    void tail.finally(() => {
      if (this.ledgerRefreshChains.get(taskId) === tail) {
        this.ledgerRefreshChains.delete(taskId);
      }
    });
    return run;
  }

  private scheduleLedgerRefresh(
    taskId: string,
    opts: { trigger: LedgerRefreshTrigger; sessionId?: string; stopCause?: TaskProgressLedgerResult['stopCause'] },
  ): void {
    void this.enqueueLedgerOperation(taskId, async () => {
      const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!task || task.archivedAt || !task.worktreePath) return;
      const ref =
        task.sourceRefJson && typeof task.sourceRefJson === 'object'
          ? (task.sourceRefJson as Record<string, unknown>)
          : null;
      if (ref?.freeChat === true) return;
      await this.refreshTaskLedgerUnlocked(task, opts).catch(() => {});
    }).catch(() => {});
  }

  async getTaskLedger(task: TaskRow): Promise<{
    exists: boolean;
    filePath: string | null;
    content: string;
    preservedNotes: string;
    meta: Record<string, unknown>;
  }> {
    return this.enqueueLedgerOperation(task.id, async () => {
      // Prefer live workspace ledger.md (captures direct edits made by agents or users)
      let diskContent: string | null = null;
      if (task.worktreePath && this.hub.isHostOnline(task.hostId)) {
        const readRes = await this.readTaskArtifact(task, LEDGER_REL_PATH, false).catch(() => null);
        if (readRes?.exists && readRes.content.trim()) {
          diskContent = readRes.content;
        }
      }
      const [dbArt] = await this.db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'ledger')))
        .orderBy(desc(artifacts.createdAt))
        .limit(1);

      const content = diskContent ?? dbArt?.contentText ?? '';
      if (content) {
        return {
          exists: true,
          filePath: diskContent !== null ? LEDGER_FILE_PATH : dbArt?.filePath ?? null,
          content,
          preservedNotes: extractPreservedLedgerNotes(content),
          meta: (dbArt?.metaJson as Record<string, unknown>) ?? {},
        };
      }

      const refreshed = await this.refreshTaskLedgerUnlocked(task, { trigger: 'manual_refresh' });
      return {
        exists: true,
        filePath: refreshed.writtenToDisk ? LEDGER_FILE_PATH : null,
        content: refreshed.markdown,
        preservedNotes: refreshed.preservedNotes,
        meta: {
          stopCause: refreshed.stopCause,
          writtenToDisk: refreshed.writtenToDisk,
          completedCount: refreshed.completedCount,
          pendingCount: refreshed.pendingCount,
          changedFileCount: refreshed.changedFileCount,
          turnCount: refreshed.turnCount,
          estimatedTokens: refreshed.estimatedTokens,
        },
      };
    });
  }

  async refreshTaskLedger(
    task: TaskRow,
    opts?: {
      trigger?: LedgerRefreshTrigger;
      sessionId?: string | null;
      explicitNotes?: string;
      stopReason?: string;
      stopCause?: TaskProgressLedgerResult['stopCause'];
    },
  ): Promise<TaskProgressLedgerResult & { artifactId: string; writtenToDisk: boolean }> {
    return this.enqueueLedgerOperation(task.id, () => this.refreshTaskLedgerUnlocked(task, opts));
  }

  private async refreshTaskLedgerUnlocked(
    task: TaskRow,
    opts?: {
      trigger?: LedgerRefreshTrigger;
      sessionId?: string | null;
      explicitNotes?: string;
      stopReason?: string;
      stopCause?: TaskProgressLedgerResult['stopCause'];
    },
  ): Promise<TaskProgressLedgerResult & { artifactId: string; writtenToDisk: boolean }> {
    const [recentEvents, priorSessions, taskSwitches, diffSummary, existingDbArt, diskRead] =
      await Promise.all([
        this.db
          .select()
          .from(hostEvents)
          .where(eq(hostEvents.taskId, task.id))
          .orderBy(asc(hostEvents.createdAt)),
        this.db
          .select()
          .from(sessions)
          .where(eq(sessions.taskId, task.id))
          .orderBy(asc(sessions.startedAt)),
        this.db
          .select()
          .from(executorSwitches)
          .where(eq(executorSwitches.taskId, task.id))
          .orderBy(asc(executorSwitches.createdAt)),
        this.taskService
          .getDiff(task)
          .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
        this.db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'ledger')))
          .orderBy(desc(artifacts.createdAt))
          .limit(1),
        task.worktreePath && this.hub.isHostOnline(task.hostId)
          ? this.readTaskArtifact(task, LEDGER_REL_PATH, false).catch(() => null)
          : Promise.resolve(null),
      ]);

    const sourceRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const importedEvents = convertImportedMessagesToHandoffEvents(
      sourceRef?.importedMessages,
      typeof sourceRef?.importedCutoffTimestamp === 'string'
        ? sourceRef.importedCutoffTimestamp
        : undefined,
    );

    const existingMarkdown =
      (diskRead?.exists ? diskRead.content : null) ??
      existingDbArt[0]?.contentText ??
      null;

    const ledger = buildTaskProgressLedger({
      task,
      events: recentEvents.map((e) => ({
        id: e.id,
        seq: Number(e.seq),
        sessionId: e.sessionId,
        eventType: e.eventType,
        payloadJson: e.payloadJson,
        createdAt: e.createdAt,
      })),
      importedEvents,
      priorSessions,
      switches: taskSwitches,
      diffFiles: Array.isArray(diffSummary.files)
        ? (diffSummary.files as Array<{ path?: string; additions?: number; deletions?: number }>)
        : [],
      existingLedgerMarkdown: existingMarkdown,
      explicitNotes: opts?.explicitNotes,
      trigger: opts?.trigger ?? 'manual_refresh',
      stopReason: opts?.stopReason,
      stopCause: opts?.stopCause && opts.sessionId === priorSessions.filter(s => !isSideChannelSessionRole(s.role)).at(-1)?.id
        ? opts.stopCause : undefined,
    });

    let writtenToDisk = false;
    if (diskRead && task.worktreePath && this.hub.isHostOnline(task.hostId)) {
      const writeRes = await this.hub
        .requestHost<{ path: string; relPath: string }>(
          task.hostId,
          createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
            worktreePath: task.worktreePath,
            relPath: LEDGER_REL_PATH,
            content: ledger.markdown,
          }),
          15_000,
        )
        .catch(() => null);
      writtenToDisk = Boolean(writeRes?.path);
    }

    const artifactId = await upsertTaskLedgerArtifact(
      this.db,
      task.id,
      opts?.sessionId ?? priorSessions[priorSessions.length - 1]?.id ?? null,
      ledger,
      opts?.trigger,
      writtenToDisk,
    );

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        ...(writtenToDisk ? { artifact: LEDGER_FILE_PATH } : {}),
        ledgerUpdated: true,
      }),
    );

    return { ...ledger, artifactId, writtenToDisk };
  }

  async updateTaskLedgerNotes(
    task: TaskRow,
    notes: string,
  ): Promise<TaskProgressLedgerResult & { artifactId: string; writtenToDisk: boolean }> {
    return this.enqueueLedgerOperation(task.id, () =>
      this.refreshTaskLedgerUnlocked(task, {
        trigger: 'notes_updated',
        explicitNotes: notes,
      }),
    );
  }

  private async handleHostEvent(_hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (!env.sessionId) return;
    const rev = this.activeReviews.get(env.sessionId);
    if (!rev) return;

    const p = (env.payload ?? {}) as Record<string, unknown>;
    if (env.eventType === 'message' && p.role !== 'user' && typeof p.text === 'string') {
      rev.collectedText.push(p.text);
    }

    if (
      (env.eventType === 'status' && p.status === 'failed') ||
      (env.eventType === 'error' && p.blocked !== true && p.willRetry !== true && p.will_retry !== true)
    ) {
      this.activeReviews.delete(env.sessionId);
      return;
    }

    if (env.eventType === 'status' && p.status === 'idle') {
      this.activeReviews.delete(env.sessionId);
      const reviewBody =
        rev.collectedText.join('\n').trim() || `Cross-review completed by ${rev.reviewerHarness}.`;
      const reviewMd = [
        `# Cross-Review Report (${rev.taskId})`,
        '',
        `- **Reviewer**: ${rev.reviewerHarness}`,
        `- **Generated At**: ${new Date().toISOString()}`,
        '',
        reviewBody,
        '',
      ].join('\n');

      await this.hub
        .requestHost(
          rev.hostId,
          createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
            worktreePath: rev.worktreePath,
            relPath: 'review.md',
            content: reviewMd,
          }),
          15_000,
        )
        .catch(() => {});

      await this.db.insert(artifacts).values({
        id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: rev.taskId,
        sessionId: env.sessionId,
        kind: 'review',
        title: `交叉审查报告 (${rev.reviewerHarness})`,
        filePath: '.agents/task/review.md',
        mimeType: 'text/markdown',
        contentText: reviewMd,
        metaJson: { reviewerHarness: rev.reviewerHarness, originalHarness: rev.prevHarness },
      });

      // Preserve task's primary implementer harness metadata (only update status if not actively running)
      const [curTask] = await this.db
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.id, rev.taskId))
        .limit(1);
      if (curTask && curTask.status !== 'running') {
        await this.db
          .update(tasks)
          .set({
            status: 'review',
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, rev.taskId));
      }

      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: rev.taskId,
          status: curTask?.status === 'running' ? 'running' : 'review',
          artifact: '.agents/task/review.md',
        }),
      );
    }
  }

  async readTaskArtifact(task: TaskRow, relPath: string, asBase64 = false) {
    if (!task.worktreePath) throw new Error('Task worktree is not initialized');
    return this.hub.requestHost<{
      path: string;
      relPath: string;
      exists: boolean;
      content: string;
      size: number;
      isBase64: boolean;
    }>(
      task.hostId,
      createWSFrame<ArtifactReadCommand>('git.artifact.read', {
        worktreePath: task.worktreePath,
        relPath,
        asBase64,
      }),
      20_000,
    );
  }

  async writeTaskArtifact(
    task: TaskRow,
    opts: {
      relPath: string;
      content: string;
      kind?: string;
      title?: string;
      mimeType?: string;
      isBase64?: boolean;
      sessionId?: string;
      metaJson?: Record<string, unknown>;
    },
  ) {
    if (!task.worktreePath) throw new Error('Task worktree is not initialized');
    const res = await this.hub.requestHost<{ path: string; relPath: string; size: number }>(
      task.hostId,
      createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
        worktreePath: task.worktreePath,
        relPath: opts.relPath,
        content: opts.content,
        isBase64: opts.isBase64,
      }),
      20_000,
    );

    if (!res?.path?.trim()) throw new Error('宿主机未确认产物写入');
    const artId = `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(artifacts).values({
      id: artId,
      taskId: task.id,
      sessionId: opts.sessionId ?? null,
      kind: opts.kind ?? 'file',
      title: opts.title ?? res.relPath,
      filePath: res.relPath || `.agents/task/${opts.relPath}`,
      mimeType: opts.mimeType ?? (opts.isBase64 ? 'application/octet-stream' : 'text/markdown'),
      contentText: opts.isBase64 ? null : opts.content,
      metaJson: opts.metaJson ?? {},
    });

    return { id: artId, ...res };
  }

  /**
   * Resolves workflow/prompt template variables from `.agents/task/` & task metadata (FR-CTX-04).
   */
  async resolvePromptVariables(template: string, task: TaskRow): Promise<string> {
    let out = template
      .replaceAll('{{task_id}}', task.id)
      .replaceAll('{{task_title}}', task.title)
      .replaceAll('{{task_goal}}', task.description || task.title)
      .replaceAll('{{branch}}', task.branchName || task.baseBranch);

    const artifactVars: Array<[string, string]> = [
      ['{{plan}}', 'plan.md'],
      ['{{ledger}}', 'ledger.md'],
      ['{{review}}', 'review.md'],
      ['{{handoff}}', 'handoff.md'],
      ['{{supervisor}}', 'supervisor.md'],
    ];

    for (const [token, relPath] of artifactVars) {
      if (out.includes(token) && task.worktreePath) {
        const res = await this.readTaskArtifact(task, relPath, false).catch(() => null);
        out = out.replaceAll(token, res?.exists ? res.content : `(暂无 .agents/task/${relPath})`);
      }
    }

    if (out.includes('{{diff_summary}}')) {
      const diff = await this.taskService
        .getDiff(task)
        .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 }));
      const files = Array.isArray(diff.files)
        ? diff.files.map((f) => {
            const o = f as { path?: string; additions?: number; deletions?: number };
            return `- ${o.path ?? 'unknown'} (+${o.additions ?? 0}/-${o.deletions ?? 0})`;
          })
        : [];
      out = out.replaceAll('{{diff_summary}}', files.length ? files.join('\n') : '(无未提交变更)');
    }

    if (out.includes('{{assets}}')) {
      const taskArts = await this.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, task.id))
        .orderBy(desc(artifacts.createdAt));
      const imgs = taskArts
        .filter((a) => a.kind === 'image' && a.filePath)
        .map((a) => `- ${a.filePath} (${a.title})`);
      out = out.replaceAll('{{assets}}', imgs.length ? imgs.join('\n') : '(暂无设计稿图片)');
    }

    return out;
  }

  async previewAgentsMdSync(projectId: string, targetFiles?: string[]): Promise<AgentsMdSyncResult> {
    const [proj] = await this.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!proj) throw new Error('Project not found');
    return this.hub.requestHost<AgentsMdSyncResult>(
      proj.hostId,
      createWSFrame<AgentsMdSyncCommand>('git.agents_md.preview_sync', {
        repoPath: proj.repoPath,
        targetFiles,
      }),
      20_000,
    );
  }

  async applyAgentsMdSync(
    projectId: string,
    targetFiles: string[] | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<AgentsMdSyncResult> {
    const [proj] = await this.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!proj) throw new Error('Project not found');
    const res = await this.hub.requestHost<AgentsMdSyncResult>(
      proj.hostId,
      createWSFrame<AgentsMdSyncCommand>('git.agents_md.apply_sync', {
        repoPath: proj.repoPath,
        targetFiles,
      }),
      20_000,
    );

    await recordAudit(this.db, {
      actor,
      action: 'project.agents_md.synced',
      targetType: 'project',
      targetId: projectId,
      detail: { targets: res.files.map((f) => ({ file: f.targetFile, changed: f.changed })) },
      ip,
      userAgent,
    });

    return res;
  }

  /**
   * One-click Cross-Review (FR-ORC-03): invokes another harness in read-only mode on the same
   * worktree to inspect current diff and write `.agents/task/review.md`.
   */
  async startCrossReview(
    task: TaskRow,
    opts: {
      reviewerHarness: HarnessKind;
      reviewerModel?: string;
      reviewerEffort?: string;
      focusNote?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    if (!task.worktreePath) throw new Error('Task worktree is not initialized');
    const [proj] = await this.db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    const diffSummary = await this.resolvePromptVariables('{{diff_summary}}', task);
    const reviewPrompt = [
      `你正在对任务 ${task.id}（${task.title}）执行独立交叉代码审查（只读审查，不要直接修改业务代码）。`,
      '',
      '## 当前变更文件摘要',
      diffSummary,
      opts.focusNote ? `\n## 审查重点\n${opts.focusNote}` : '',
      '',
      '请输出问题清单（含文件路径、行号、风险说明与修复建议），并在末尾给出明确结论 `VERDICT: PASS` 或 `VERDICT: NEEDS_CHANGES`。',
    ].join('\n');

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    const prevHarness = task.harness as HarnessKind;
    const prevModel = task.model;
    const prevEffort = task.effort;
    const revModel = opts.reviewerModel?.trim() || defaultModels[opts.reviewerHarness].model;
    const revEffort = opts.reviewerEffort?.trim() || defaultModels[opts.reviewerHarness].effort;

    const latest = await this.sessionService.getLatestSession(task.id);
    const sessionId = `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.activeReviews.set(sessionId, {
      taskId: task.id,
      hostId: task.hostId,
      worktreePath: task.worktreePath,
      reviewerHarness: opts.reviewerHarness,
      prevHarness,
      prevModel,
      prevEffort,
      collectedText: [],
    });

    let revSession;
    try {
      revSession = await this.sessionService.startSessionForTask(task, proj, {
        sessionId,
        harness: opts.reviewerHarness,
        role: 'cross_reviewer',
        model: revModel,
        effort: revEffort,
        permissionLevel: 'read_only',
        initialPrompt: reviewPrompt,
        userVisiblePrompt: null,
        preserveTaskStatus: true,
        parentSessionId: latest?.id,
      });
    } catch (err) {
      this.activeReviews.delete(sessionId);
      throw err;
    }

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.cross_review.started',
      targetType: 'task',
      targetId: task.id,
      detail: { reviewerHarness: opts.reviewerHarness, reviewerModel: revModel, sessionId: revSession.id },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, sessionId: revSession.id, reviewerHarness: opts.reviewerHarness };
  }

  /**
   * Sends `.agents/task/review.md` back to the implementer agent to fix issues (FR-ORC-03).
   */
  async applyCrossReviewFeedback(
    task: TaskRow,
    opts: { targetHarness?: HarnessKind; actor: string; ip?: string; userAgent?: string },
  ) {
    const revFile = await this.readTaskArtifact(task, 'review.md', false);
    const content = revFile.exists && revFile.content.trim()
      ? revFile.content
      : (
          await this.db
            .select()
            .from(artifacts)
            .where(eq(artifacts.taskId, task.id))
            .orderBy(desc(artifacts.createdAt))
        ).find((a) => a.kind === 'review')?.contentText ?? '';

    if (!content.trim()) {
      throw new Error('No review.md cross-review report found for this task');
    }

    const fixPrompt = [
      '请根据独立交叉审查报告（`.agents/task/review.md`）中的意见逐条修复代码并验证测试：',
      '',
      content,
    ].join('\n');

    if (opts.targetHarness && opts.targetHarness !== task.harness) {
      return this.sessionService.switchExecutor(task, this.taskService, {
        targetHarness: opts.targetHarness,
        reason: '回传交叉审查意见至指定执行器修复',
        actor: opts.actor,
        ip: opts.ip,
        userAgent: opts.userAgent,
      });
    }

    const [proj] = await this.db.select().from(projects).where(eq(projects.id, task.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    // Start/resume implementer session (prefer composite harness anchor, never send back to read-only reviewer)
    const taskSessions = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, task.id))
      .orderBy(desc(sessions.startedAt));
    const implSession = taskSessions.find(
      (s) =>
        s.harness === task.harness &&
        (s.channelId ?? null) === (task.channelId ?? null) &&
        !isSideChannelSessionRole(s.role) &&
        s.permissionLevel !== 'read_only',
    );
    const implAnchor = lookupHarnessAnchor(
      task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
      task.harness,
      task.channelId ?? null,
      task.sourceRefJson,
    );

    const started = await this.sessionService.startSessionForTask(task, proj, {
      harness: task.harness as HarnessKind,
      channelId: task.channelId ?? null,
      model: task.model,
      effort: task.effort,
      permissionLevel: task.permissionLevel as 'auto_in_worktree',
      resumeThreadId: implAnchor?.externalThreadId ?? implSession?.externalThreadId ?? undefined,
      initialPrompt: fixPrompt,
      userVisiblePrompt: '应用交叉审查报告（.agents/task/review.md）并执行修复',
      parentSessionId: implSession?.id,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.cross_review.applied',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: started.id, harness: task.harness },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, sessionId: started.id };
  }

  /**
   * Manual handoff using the standardized 5-section handoff template (FR-CTX-02, FR-ORC-04).
   */
  async manualHandoff(
    task: TaskRow,
    opts: {
      targetHarness: HarnessKind;
      targetModel?: string;
      targetEffort?: string;
      note?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    const [events, diff] = await Promise.all([
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt)),
      this.taskService.getDiff(task).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
    ]);

    const orderedEvents = sortAndFilterTaskEvents(events, task.harness);
    const completedWork = orderedEvents
      .filter((e) => e.eventType === 'message' && (e.payloadJson as Record<string, unknown>)?.role !== 'user')
      .slice(-5)
      .map((e) => String((e.payloadJson as Record<string, unknown>)?.text ?? '').slice(0, 200))
      .filter(Boolean);

    const keyFiles = Array.isArray(diff.files)
      ? diff.files.map((f) => {
          const o = f as { path?: string; additions?: number; deletions?: number };
          return `\`${o.path ?? 'unknown'}\` (+${o.additions ?? 0}/-${o.deletions ?? 0})`;
        })
      : [];

    const md = buildStandardHandoffMarkdown({
      task,
      fromHarness: task.harness,
      toHarness: opts.targetHarness,
      completedWork,
      remainingTodos: opts.note ? [opts.note] : [],
      keyFiles,
      constraints: [],
      extraNote: opts.note,
      ledgerPath: task.worktreePath && (await this.readTaskArtifact(task, LEDGER_REL_PATH).catch(() => null))?.exists
        ? LEDGER_FILE_PATH : undefined,
    });

    const sw = await this.sessionService.switchExecutor(task, this.taskService, {
      targetHarness: opts.targetHarness,
      targetModel: opts.targetModel,
      targetEffort: opts.targetEffort,
      reason: opts.note?.trim() || '手动标准交接 (FR-ORC-04)',
      actor: opts.actor,
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    // Overwrite handoff.md with the strict 5-section standard template
    await this.writeTaskArtifact(task, {
      relPath: 'handoff.md',
      content: md,
      kind: 'handoff',
      title: `标准交接摘要 (${task.harness} → ${opts.targetHarness})`,
      sessionId: sw.sessionId,
    }).catch(() => {});

    return { ok: true, sessionId: sw.sessionId, handoffMarkdown: md };
  }
}
