import type {
  ApprovalDecisionKind,
  CanonicalToolEventPayload,
  HarnessKind,
  ToolQuestionAnswerItem,
  ToolTodoItem,
  WorktreeMode,
} from '@cc-agent/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  AlertCircleIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FileCodeIcon,
  FilePenIcon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  PaperclipIcon,
  SearchIcon,
  TerminalIcon,
  ZapIcon,
} from '../../components/ui/icons';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, HarnessBadge } from '../../components/ui/primitives';
import {
  tasksApi,
  type ComposerChipItem,
  type CrossSessionEventMeta,
  type ExternalPreviewMessage,
  type LazyEventDetailResponse,
  type TaskDetailResponse,
  type ThreadCheckpointItem,
} from '../../lib/api';
import {
  extractClientCodexDelegation,
  isLegacyBootstrapNoise,
  normalizeLiveToolEvent,
} from '../../lib/modelCatalog';
import type { CloudWSClient } from '../../lib/ws';
import { useIsMobileTouch } from '../../lib/mobileTouch';
import {
  estimateTextTokens,
  extractUsageOutputTokens,
  formatTpsNumber,
  mergeTimeIntervals,
  TPS_MIN_BURST_SPAN_MS,
  type ModelTpsSnapshot,
} from '../../lib/modelTps';
import { useCopyFeedback } from '../../lib/shortcuts';
import { getLocalPermissionLabel } from '../../lib/localPermissions';
import { formatUiError } from '../../lib/uiError';
import { ApprovalCard, type ApprovalItem } from '../approvals/ApprovalSheet';
import { AssistantMessageActions, UserMessageActions } from './timeline/MessageActions';
import { MessageRail, type MessageRailItem } from './timeline/MessageRail';
import { SelectionToolbar } from './timeline/SelectionToolbar';
import {
  ApprovalReadback,
  classifyApprovalResolution,
  ErrorRecoveryCard,
  ProposedPlanCard,
  QuestionCard,
  safeQuestionReceipt,
  TodoCard,
  TurnRollupCard,
  type ErrorQuickFallbackOption,
  type FailedSessionContext,
} from './timeline/StructuredCards';

export { classifyApprovalResolution };
import {
  extractAsyncCallIdFromQuestionItemId,
  extractMarkdownQuestions,
  extractQuestionsFromApproval,
  extractStructuredTool,
  inheritQuestionSensitivity,
  maskQuestionAnswer,
  parseCodexQuestionReplyDisplay,
  type InteractiveQuestionItem,
} from './timeline/structuredTools';
import { TextPreviewModal, type TextPreviewTarget } from './timeline/TextPreviewModal';
import { TimelineFindBar } from './timeline/TimelineFindBar';
import {
  buildNaturalToolGroupSentence,
  extractInlineDiffLines,
  formatDayAwareTime,
  formatDurationBetween,
  MAX_INLINE_DIFF_LINES,
} from './timeline/timelineFormat';
import { parseFileLineRef, sortEventsChronologically } from './timeline/timelineModel';
import {
  captureReadingAnchor,
  restoreReadingAnchor,
  type ReadingAnchor,
  type TimelinePosition,
  isInnerScrollableHandlingGesture,
  useTimelineFollow,
} from './timeline/useTimelineFollow';
import {
  appendReasoningChunk,
  extractReasoningSummary,
  normalizeReasoningMarkdown,
} from './timeline/reasoningFormat';
import { WorkingStatusRow } from './timeline/WorkingStatusRow';

export type TimelineViewMode = 'showAll' | 'hideSuccessful' | 'hideAll' | 'zen';

export const TIMELINE_VIEW_OPTIONS: ReadonlyArray<{ id: TimelineViewMode; label: string; title: string }> = [
  { id: 'showAll', label: '全部', title: '显示对话与折叠后的语义工具组' },
  { id: 'hideSuccessful', label: '仅失败', title: '隐藏已成功的工具调用，保留失败排查项' },
  { id: 'hideAll', label: '隐藏工具', title: '聚焦对话正文（仍保留报错与高危审批卡）' },
  { id: 'zen', label: 'Zen', title: '纯阅读专注模式（绝不隐藏待审批卡与错误）' },
];

export interface SavedEventAttachment {
  name?: string;
  mimeType?: string;
  dataUrl?: string;
  textContent?: string;
  textTruncated?: boolean;
}

export interface TimelineToolEntry {
  id: string;
  kind: 'tool' | 'reasoning';
  text: string;
  timestamp?: string;
  endTimestamp?: string;
  toolMeta?: CanonicalToolEventPayload;
  eventSeq?: number;
  isError: boolean;
}

export type TimelineBlock =
  | {
      type: 'message';
      id: string;
      role: 'user' | 'assistant';
      text: string;
      timestamp?: string;
      harness?: HarnessKind;
      model?: string;
      phase?: 'commentary' | 'final_answer';
      modelSwitchedFrom?: { harness?: HarnessKind; model?: string };
      turnDuration?: string;
      turnTps?: string;
      isDelegated?: boolean;
      isSteer?: boolean;
      crossSession?: CrossSessionEventMeta;
      chips?: ComposerChipItem[];
      images?: Array<{ mimeType: string; dataUrl: string }>;
      attachments?: SavedEventAttachment[];
    }
  | {
      type: 'tool_single';
      id: string;
      item: TimelineToolEntry;
    }
  | {
      type: 'tool_group';
      id: string;
      items: TimelineToolEntry[];
      categoryCounts: Record<string, number>;
      errorCount: number;
      hasError: boolean;
      phaseTitle?: string;
      phaseCompletedTitle?: string;
    }
  | {
      type: 'error';
      id: string;
      text: string;
      timestamp?: string;
      failedSession?: FailedSessionContext | null;
    }
  | {
      type: 'divider';
      id: string;
      label: string;
      gapKey?: string;
      canLoadGap?: boolean;
      timestamp?: string;
    }
  | {
      type: 'approval';
      id: string;
      approval: ApprovalItem;
      timestamp?: string;
    }
  | {
      type: 'switch';
      id: string;
      sw: TaskDetailResponse['switches'][number];
      timestamp?: string;
    }
  | {
      type: 'turn_rollup';
      id: string;
      checkpoint: ThreadCheckpointItem;
      timestamp?: string;
    }
  | {
      type: 'todo';
      id: string;
      callId?: string;
      todos: ToolTodoItem[];
      timestamp?: string;
    }
  | {
      type: 'question';
      id: string;
      callId?: string;
      sessionId?: string | null;
      questions: InteractiveQuestionItem[];
      questionDelivery?: 'blocking' | 'async';
      resolvedAnswers?: ToolQuestionAnswerItem[];
      source?: 'native' | 'markdown';
      timestamp?: string;
    }
  | {
      type: 'plan';
      id: string;
      callId?: string;
      planMarkdown: string;
      timestamp?: string;
    };

function formatByteSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function stripMarkdownForPreview(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseLegacySyntheticHandoffUserText(text: string): {
  isSyntheticHandoff: true;
  fromHarness: string;
  toHarness: string;
  actualUserPrompt: string | null;
} | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let fromHarness = '';
  let toHarness = '';
  const m1 = trimmed.match(
    /^你正在(?:断点接管|接手)(?:本地历史)?会话\s+\S+（(?:原引擎|由)\s*([^\s·）]+)\s*切换至\s*([^\s·）]+)/,
  );
  if (m1) {
    fromHarness = m1[1]!;
    toHarness = m1[2]!;
  } else {
    const m2 = trimmed.match(
      /^你正在断点接管原\s+([^\s]+)\s+会话（切换至\s*([^\s）]+)）/,
    );
    if (m2) {
      fromHarness = m2[1]!;
      toHarness = m2[2]!;
    } else {
      const m3 = trimmed.match(
        /^以下是此前任务的结构化进度账本与交接摘要（由\s*([^\s）]+)\s*切换至\s*([^\s）]+)）/,
      );
      if (!m3) return null;
      fromHarness = m3[1]!;
      toHarness = m3[2]!;
    }
  }
  const userFollowUp = trimmed.match(
    /(?:[请并]?直接执行用户的最新指令|请基于以上上下文直接回复用户最新消息)[：:]\s*\n+([\s\S]+)$/,
  );
  const actualUserPrompt = userFollowUp?.[1]?.trim() || null;
  return {
    isSyntheticHandoff: true,
    fromHarness,
    toHarness,
    actualUserPrompt,
  };
}

function ClockTraceIcon({ size = 13, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15.5 14" />
    </svg>
  );
}

function ToolCategoryIcon({ kind, category }: { kind: 'tool' | 'reasoning'; category?: string }) {
  if (kind === 'reasoning') return <BrainIcon size={13} className="v3-tool-icon" />;
  const cat = (category ?? 'other').toLowerCase();
  if (cat === 'wait') return <ClockTraceIcon size={13} className="v3-tool-icon" />;
  if (cat === 'collab') return <LayersIcon size={13} className="v3-tool-icon" />;
  if (cat === 'read') return <FileTextIcon size={13} className="v3-tool-icon" />;
  if (cat === 'edit' || cat === 'write') return <FilePenIcon size={13} className="v3-tool-icon" />;
  if (cat === 'command' || cat === 'exec') return <TerminalIcon size={13} className="v3-tool-icon" />;
  if (cat === 'search' || cat === 'grep' || cat === 'glob') {
    return <SearchIcon size={13} className="v3-tool-icon" />;
  }
  if (cat === 'web') return <GlobeIcon size={13} className="v3-tool-icon" />;
  return <FileCodeIcon size={13} className="v3-tool-icon" />;
}

type RawTimelineEntry =
  | Extract<
      TimelineBlock,
      { type: 'message' | 'error' | 'divider' | 'approval' | 'switch' | 'turn_rollup' | 'todo' | 'question' | 'plan' }
    >
  | { type: 'tool_raw'; item: TimelineToolEntry; timestamp?: string };

function entryTimestampMs(entry: RawTimelineEntry): number | null {
  const ts = entry.type === 'tool_raw' ? (entry.timestamp ?? entry.item.timestamp) : entry.timestamp;
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Coalesces raw normalized items into semantic blocks:
 * - Consecutive `reasoning` entries merge into a single standalone `tool_single` (`kind: 'reasoning'`),
 *   keeping thinking clearly separated from tool runs.
 * - 2+ contiguous `tool` items merge into a single collapsible `tool_group`.
 */
function coalesceBlocks(raw: RawTimelineEntry[]): TimelineBlock[] {
  const out: TimelineBlock[] = [];
  let pendingTools: TimelineToolEntry[] = [];
  let pendingReasonings: TimelineToolEntry[] = [];
  let activePhase: { title: string; completedTitle?: string; explicit: boolean } | null = null;

  const flushReasonings = () => {
    if (pendingReasonings.length === 0) return;
    const first = pendingReasonings[0]!;
    const last = pendingReasonings[pendingReasonings.length - 1]!;
    const mergedText = pendingReasonings
      .map((r) => r.text.trim())
      .filter(Boolean)
      .join('\n\n');
    out.push({
      type: 'tool_single',
      id: `ts-${first.id}`,
      item: {
        ...first,
        text: mergedText || first.text,
        endTimestamp: last.endTimestamp ?? last.timestamp,
      },
    });
    pendingReasonings = [];
  };

  const flushTools = () => {
    if (pendingTools.length === 0) {
      activePhase = null;
      return;
    }
    if (pendingTools.length === 1 && !activePhase?.explicit) {
      out.push({
        type: 'tool_single',
        id: `ts-${pendingTools[0]!.id}`,
        item: pendingTools[0]!,
      });
    } else {
      const categoryCounts: Record<string, number> = {};
      let errorCount = 0;
      for (const item of pendingTools) {
        const cat = item.toolMeta?.category || 'other';
        categoryCounts[cat] = (categoryCounts[cat] ?? 0) + 1;
        if (item.isError) errorCount++;
      }
      out.push({
        type: 'tool_group',
        id: `tg-${pendingTools[0]!.id}`,
        items: pendingTools,
        categoryCounts,
        errorCount,
        hasError: errorCount > 0,
        ...(activePhase?.title
          ? {
              phaseTitle: activePhase.title,
              phaseCompletedTitle: activePhase.completedTitle || activePhase.title,
            }
          : {}),
      });
    }
    pendingTools = [];
    activePhase = null;
  };

  for (const entry of raw) {
    if (entry.type === 'tool_raw') {
      const toolCat = entry.item.toolMeta?.category;
      if (toolCat === 'phase') {
        flushReasonings();
        flushTools();
        const title = (entry.item.toolMeta?.summary || entry.item.text || '').trim();
        const completed = (entry.item.toolMeta?.outputPreview || title).trim();
        if (title) {
          activePhase = { title, completedTitle: completed || title, explicit: true };
        }
      } else if (toolCat === 'phase_fallback') {
        const title = (entry.item.toolMeta?.summary || entry.item.text || '').trim();
        if (title && !activePhase?.explicit) {
          activePhase = { title, completedTitle: title, explicit: false };
        }
      } else if (entry.item.kind === 'reasoning') {
        flushTools();
        pendingReasonings.push(entry.item);
      } else {
        flushReasonings();
        pendingTools.push(entry.item);
      }
    } else {
      flushReasonings();
      flushTools();
      activePhase = null;
      out.push(entry);
    }
  }
  flushReasonings();
  flushTools();
  return out;
}

const STANDARD_ROLE_LABELS: Record<string, string> = {
  orchestrator: '编排者',
  designer: '设计者',
  implementer: '实施者',
  reviewer: '审查者',
  supervisor: '监督者',
};

function approvalQuestionCallId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return;
  const input = raw as Record<string, unknown>;
  for (const id of [input.itemId, input.callId, input.toolUseId, input.toolUseID, input.tool_use_id]) {
    if (typeof id === 'string' && id) return id;
  }
  return approvalQuestionCallId(input.params ?? input.toolCall ?? input.input);
}

/**
 * Normalizes imported/external preview messages + live task events into semantic blocks.
 */
export function buildTimelineBlocks(params: {
  importedHistory?: ExternalPreviewMessage[];
  liveEvents?: TaskDetailResponse['events'];
  eventGaps?: TaskDetailResponse['eventGaps'];
  sessions?: TaskDetailResponse['sessions'];
  activeTaskRole?: string | null;
  isRunning?: boolean;
  channelNameById?: ReadonlyMap<string, string>;
  approvals?: ApprovalItem[];
  switches?: TaskDetailResponse['switches'];
  checkpoints?: ThreadCheckpointItem[];
  harness: HarnessKind;
  model?: string;
  showHistoryDivider?: boolean;
}): TimelineBlock[] {
  const raw: RawTimelineEntry[] = [];

  function displayQuestionReply(text: string, indexByCallId: Map<string, number>, sessionId?: string | null): string {
    const reply = parseCodexQuestionReplyDisplay(text);
    if (!reply) return text;

    // Apply the same mask to the receipt and user message, including imported history.
    const answers = reply.answers.map((answer) => {
      const callId = extractAsyncCallIdFromQuestionItemId(answer.questionItemId);
      const targetIndex = callId ? indexByCallId.get(sessionId === undefined ? callId : JSON.stringify([sessionId, callId])) : undefined;
      let target = targetIndex !== undefined ? raw[targetIndex] : undefined;
      if (target?.type !== 'question') {
        let byLabel: RawTimelineEntry | undefined;
        for (let i = raw.length - 1; i >= 0; i--) {
          const entry = raw[i];
          if (entry?.type !== 'question' || (sessionId != null && entry.sessionId !== sessionId)) continue;
          if ((callId && entry.callId === callId) ||
              (answer.questionItemId && entry.questions.some((q) => q.id === answer.questionItemId))) {
            target = entry;
            break;
          }
          if (!byLabel && !callId && answer.question && entry.questions.some(
            (q) => q.question === answer.question && (!answer.questionItemId || !q.id),
          )) {
            byLabel = entry;
          }
        }
        target ??= byLabel;
      }
      if (target?.type !== 'question') {
        // A resumed session can display an earlier reply without owning that question's receipt.
        for (const entry of raw) {
          if (entry.type !== 'question') continue;
          if ((callId && entry.callId === callId) || entry.questions.some((q) =>
            (answer.questionItemId && q.id === answer.questionItemId) || q.question === answer.question,
          )) {
            const safe = maskQuestionAnswer(entry.questions, answer);
            if (safe.isSecret) return safe;
          }
        }
        return maskQuestionAnswer([], answer);
      }
      const safe = maskQuestionAnswer(target.questions, answer);
      const merged = target.resolvedAnswers ?? [];
      const duplicate = merged.some((item) => safe.questionItemId
        ? item.questionItemId === safe.questionItemId
        : item.question === safe.question && item.answer === safe.answer);
      if (!duplicate) target.resolvedAnswers = [...merged, safe];
      return safe;
    });
    return answers.length === 1
      ? `已回答提问：${answers[0]!.answer}`
      : `已回答提问：\n${answers.map((a, i) => `${i + 1}. ${a.answer}`).join('\n')}`;
  }
  const exactUsageTokensByUserId = new Map<string, number>();
  const streamDecodeByUserId = new Map<string, { decodeTokens: number; decodeMs: number }>();
  const sessionById = new Map((params.sessions ?? []).map((s) => [s.id, s]));
  const explicitPhaseByBlockId = new Set<string>();
  const streamMetaByBlockId = new Map<
    string,
    { sessionId: string | null; itemId: string | null; phase: string | null; coalesced: boolean }
  >();

  const isolateSupervisor = (params.activeTaskRole ?? null) !== 'supervisor';
  const supervisorSessions = (params.sessions ?? []).filter((s) => s.role === 'supervisor');
  const excludedSupervisorSessionIds = isolateSupervisor
    ? new Set(supervisorSessions.map((s) => s.id))
    : new Set<string>();
  const latestSupervisorSession = supervisorSessions[supervisorSessions.length - 1];
  const keepFailedSupervisorSessionId =
    isolateSupervisor && latestSupervisorSession && latestSupervisorSession.status === 'failed'
      ? latestSupervisorSession.id
      : null;

  const appendExternal = (msgs: ExternalPreviewMessage[], prefix: string) => {
    const extToolIndexByCallId = new Map<string, number>();
    const extStructuredIndexByCallId = new Map<string, number>();

    msgs.forEach((m, idx) => {
      if (isLegacyBootstrapNoise(m)) return;
      const stableKey = m.id && m.id.trim() ? m.id.trim() : String(idx);

      if ((m.role as string) === 'reasoning') {
        const last = raw[raw.length - 1];
        if (last && last.type === 'tool_raw' && last.item.kind === 'reasoning') {
          last.item.text = last.item.text ? `${last.item.text}\n\n${m.text}` : m.text;
          if (m.timestamp) last.item.endTimestamp = m.timestamp;
        } else {
          raw.push({
            type: 'tool_raw',
            item: {
              id: `${prefix}-r-${stableKey}`,
              kind: 'reasoning',
              text: m.text || '',
              timestamp: m.timestamp,
              endTimestamp: m.timestamp,
              isError: false,
            },
          });
        }
        return;
      }

      if (m.role === 'tool') {
        const delegated = extractClientCodexDelegation(m.toolMeta?.outputPreview || m.text);
        if (delegated) {
          raw.push({
            type: 'message',
            id: `${prefix}-del-${stableKey}`,
            role: 'user',
            text: delegated.formatted,
            timestamp: m.timestamp,
            isDelegated: true,
          });
          return;
        }
        const callId = m.toolMeta?.callId?.trim() || undefined;
        const structuredExt = extractStructuredTool(undefined, m.toolMeta);
        if (structuredExt.kind === 'todo' && structuredExt.todos) {
          const nextEntry: RawTimelineEntry = {
            type: 'todo',
            id: `${prefix}-todo-${stableKey}`,
            callId,
            todos: structuredExt.todos,
            timestamp: m.timestamp,
          };
          if (callId && extStructuredIndexByCallId.has(callId)) {
            raw[extStructuredIndexByCallId.get(callId)!] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callId) extStructuredIndexByCallId.set(callId, nextIdx);
          }
          return;
        }
        if (structuredExt.kind === 'question' && structuredExt.questions) {
          const prevEntry =
            callId && extStructuredIndexByCallId.has(callId)
              ? raw[extStructuredIndexByCallId.get(callId)!]
              : undefined;
          const previous = prevEntry?.type === 'question' ? prevEntry : undefined;
          const questions = inheritQuestionSensitivity(structuredExt.questions, previous?.questions);
          const answers = structuredExt.resolvedAnswers ?? previous?.resolvedAnswers;
          const nextEntry: RawTimelineEntry = {
            type: 'question',
            id: `${prefix}-q-${stableKey}`,
            callId,
            questions,
            questionDelivery: structuredExt.questionDelivery,
            resolvedAnswers: answers?.map((answer) => maskQuestionAnswer(questions, answer)),
            source: 'native',
            timestamp: m.timestamp,
          };
          if (callId && extStructuredIndexByCallId.has(callId)) {
            raw[extStructuredIndexByCallId.get(callId)!] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callId) extStructuredIndexByCallId.set(callId, nextIdx);
          }
          return;
        }
        if (structuredExt.kind === 'plan' && structuredExt.planMarkdown) {
          const nextEntry: RawTimelineEntry = {
            type: 'plan',
            id: `${prefix}-plan-${stableKey}`,
            callId,
            planMarkdown: structuredExt.planMarkdown,
            timestamp: m.timestamp,
          };
          if (callId && extStructuredIndexByCallId.has(callId)) {
            raw[extStructuredIndexByCallId.get(callId)!] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callId) extStructuredIndexByCallId.set(callId, nextIdx);
          }
          return;
        }
        if (callId && extStructuredIndexByCallId.has(callId)) {
          return;
        }
        if (callId && extToolIndexByCallId.has(callId)) {
          const existing = raw[extToolIndexByCallId.get(callId)!];
          if (existing?.type === 'tool_raw' && existing.item.toolMeta && m.toolMeta) {
            const prevMeta = existing.item.toolMeta;
            const nextMeta = m.toolMeta;
            const mergedSummary =
              nextMeta.summary && nextMeta.summary !== nextMeta.toolName
                ? nextMeta.summary
                : prevMeta.summary || nextMeta.summary || existing.item.text;
            const mergedMeta: CanonicalToolEventPayload = {
              ...prevMeta,
              ...nextMeta,
              toolName:
                prevMeta.toolName && prevMeta.toolName !== 'tool_result'
                  ? prevMeta.toolName
                  : nextMeta.toolName,
              category:
                prevMeta.category && prevMeta.category !== 'other'
                  ? prevMeta.category
                  : nextMeta.category,
              summary: mergedSummary,
              command: nextMeta.command || prevMeta.command,
              filePath: nextMeta.filePath || prevMeta.filePath,
              outputPreview: nextMeta.outputPreview || prevMeta.outputPreview,
              isError: Boolean(nextMeta.isError || prevMeta.isError),
              outputOmitted: Boolean(nextMeta.outputOmitted || prevMeta.outputOmitted),
              outputByteSize: nextMeta.outputByteSize ?? prevMeta.outputByteSize,
              detailEventSeq: nextMeta.detailEventSeq ?? prevMeta.detailEventSeq,
              additions: nextMeta.additions ?? prevMeta.additions,
              deletions: nextMeta.deletions ?? prevMeta.deletions,
            };
            existing.item.toolMeta = mergedMeta;
            existing.item.text = mergedMeta.summary || existing.item.text;
            existing.item.isError = Boolean(mergedMeta.isError);
            if (m.timestamp) existing.item.endTimestamp = m.timestamp;
            return;
          }
        }
        const nextIdx = raw.length;
        const normalizedMeta = m.toolMeta
          ? (() => {
              const lowName = (m.toolMeta.toolName || '')
                .trim()
                .toLowerCase()
                .replace(/^default_api:/, '');
              if (lowName === 'update_focus' && m.toolMeta.category !== 'phase') {
                return { ...m.toolMeta, category: 'phase' };
              }
              if (lowName === 'schedule' && m.toolMeta.category !== 'wait') {
                return {
                  ...m.toolMeta,
                  category: 'wait',
                  summary:
                    m.toolMeta.summary && m.toolMeta.summary.toLowerCase() !== 'schedule'
                      ? m.toolMeta.summary
                      : '已设置定时唤醒',
                };
              }
              return m.toolMeta;
            })()
          : undefined;
        raw.push({
          type: 'tool_raw',
          item: {
            id: `${prefix}-t-${stableKey}`,
            kind: 'tool',
            text: normalizedMeta?.summary || m.text || '工具执行',
            timestamp: m.timestamp,
            endTimestamp: m.endTimestamp ?? m.timestamp,
            toolMeta: normalizedMeta,
            isError: Boolean(normalizedMeta?.isError),
          },
        });
        if (callId) extToolIndexByCallId.set(callId, nextIdx);
        return;
      }

      const delegated = extractClientCodexDelegation(m.text);
      let finalText = delegated ? delegated.formatted : m.text;
      if (m.role === 'user' && finalText) {
        finalText = displayQuestionReply(finalText, extStructuredIndexByCallId);
      }
      if (m.role === 'user' && finalText) {
        const legacyHandoff = parseLegacySyntheticHandoffUserText(finalText);
        if (legacyHandoff) {
          const prevEntry = raw[raw.length - 1];
          const prevIsSwitchDivider =
            prevEntry?.type === 'divider' && prevEntry.label.includes('切换至');
          if (!prevIsSwitchDivider) {
            raw.push({
              type: 'divider',
              id: `${prefix}-ho-div-${stableKey}`,
              label: `已从 ${legacyHandoff.fromHarness} 切换至 ${legacyHandoff.toHarness} · 携带进度账本接续`,
              timestamp: m.timestamp,
            });
          }
          if (!legacyHandoff.actualUserPrompt) return;
          finalText = legacyHandoff.actualUserPrompt;
        }
      }
      const isDelegated = Boolean(delegated) || /^\s*>\s*\*\*主控委托任务\*\*/.test(finalText);
      const extPhase =
        m.role !== 'user' && (m.phase === 'commentary' || m.phase === 'final_answer')
          ? m.phase
          : undefined;
      const extBlockId = `${prefix}-m-${stableKey}`;
      if (extPhase) {
        explicitPhaseByBlockId.add(extBlockId);
      }
      raw.push({
        type: 'message',
        id: extBlockId,
        role: m.role === 'user' ? 'user' : 'assistant',
        text: finalText,
        timestamp: m.timestamp,
        harness: m.role === 'assistant' ? params.harness : undefined,
        ...(extPhase ? { phase: extPhase } : {}),
        isDelegated,
        images: m.images,
      });
    });
  };

  if (params.importedHistory && params.importedHistory.length > 0) {
    appendExternal(params.importedHistory, 'hist');
    if (params.showHistoryDivider) {
      raw.push({
        type: 'divider',
        id: 'hist-live-divider',
        label: '以上为本地历史记录 · 以下为实时对话',
      });
    }
  }

  if (params.liveEvents && params.liveEvents.length > 0) {
    const orderedEvents = sortEventsChronologically(params.liveEvents);
    const gapByBeforeEventId = new Map(
      (params.eventGaps ?? []).map((g) => [g.beforeEventId, g]),
    );
    const emittedGapIds = new Set<string>();
    const toolIndexByCallId = new Map<string, number>();
    const structuredIndexByCallId = new Map<string, number>();
    let currentTurnUserId = '__pre_user__';

    for (const ev of orderedEvents) {
      const pendingGap = gapByBeforeEventId.get(ev.id);
      if (pendingGap && !emittedGapIds.has(pendingGap.id)) {
        emittedGapIds.add(pendingGap.id);
        raw.push({
          type: 'divider',
          id: pendingGap.id,
          label: '此处省略了中间历史消息',
          gapKey: pendingGap.id,
          canLoadGap: true,
          timestamp: ev.createdAt,
        });
      }
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (ev.sessionId && excludedSupervisorSessionIds.has(ev.sessionId)) {
        const keepFailedErr =
          ev.eventType === 'error' &&
          ev.sessionId === keepFailedSupervisorSessionId &&
          p.willRetry !== true &&
          p.will_retry !== true;
        if (!keepFailedErr) {
          continue;
        }
      }
      if (
        isolateSupervisor &&
        ev.eventType === 'message' &&
        p.role === 'user' &&
        typeof p.text === 'string' &&
        isSupervisorWakeText(p.text)
      ) {
        continue;
      }
      if (ev.eventType === 'message') {
        const role = p.role === 'user' ? 'user' : 'assistant';
        if (role === 'user') {
          currentTurnUserId = ev.id;
        }
        let text = String(p.text ?? '');
        if (role === 'user' && text) {
          text = displayQuestionReply(text, structuredIndexByCallId, ev.sessionId);
        }
        if (role === 'user' && text) {
          const legacyHandoff = parseLegacySyntheticHandoffUserText(text);
          if (legacyHandoff) {
            const prevEntry = raw[raw.length - 1];
            const prevIsSwitchDivider =
              prevEntry?.type === 'divider' && prevEntry.label.includes('切换至');
            if (!prevIsSwitchDivider) {
              raw.push({
                type: 'divider',
                id: `ho-div-${ev.id}`,
                label: `已从 ${legacyHandoff.fromHarness} 切换至 ${legacyHandoff.toHarness} · 携带进度账本接续`,
                timestamp: ev.createdAt,
              });
            }
            if (!legacyHandoff.actualUserPrompt) continue;
            text = legacyHandoff.actualUserPrompt;
          }
        }
        if (role === 'assistant' && text) {
          const streamStartStr = typeof p.streamStartedAt === 'string' ? p.streamStartedAt : null;
          const streamStartMs = streamStartStr ? Date.parse(streamStartStr) : Number.NaN;
          const endMs = ev.createdAt ? Date.parse(ev.createdAt) : Number.NaN;
          const chunkCount = typeof p.streamChunkCount === 'number' ? p.streamChunkCount : 1;
          const firstLen = typeof p.streamFirstTextLen === 'number' ? p.streamFirstTextLen : 0;
          if (chunkCount >= 2 && Number.isFinite(streamStartMs) && Number.isFinite(endMs) && endMs > streamStartMs) {
            const fullEst = estimateTextTokens(text, params.harness, params.model);
            const firstEst =
              firstLen > 0 && firstLen < text.length
                ? estimateTextTokens(text.slice(0, firstLen), params.harness, params.model)
                : Math.min(1, fullEst * 0.1);
            const decTokens = Math.max(0, fullEst - firstEst);
            if (decTokens > 0) {
              const prevAcc = streamDecodeByUserId.get(currentTurnUserId) ?? { decodeTokens: 0, decodeMs: 0 };
              streamDecodeByUserId.set(currentTurnUserId, {
                decodeTokens: prevAcc.decodeTokens + decTokens,
                decodeMs: prevAcc.decodeMs + (endMs - streamStartMs),
              });
            }
          }
        }
        const evAtts = Array.isArray(p.attachments)
          ? (p.attachments as SavedEventAttachment[])
          : undefined;
        const crossMeta =
          p.crossSession && typeof p.crossSession === 'object'
            ? (p.crossSession as CrossSessionEventMeta)
            : undefined;
        const explicitPhase =
          role === 'assistant' && (p.phase === 'commentary' || p.phase === 'final_answer')
            ? p.phase
            : undefined;
        const nextItemId =
          typeof p.itemId === 'string' && p.itemId.trim() ? p.itemId.trim() : null;
        const nextPhase = explicitPhase ?? null;
        const isCoalescedWire = p.coalesced === true;
        const evSessionId = ev.sessionId ?? null;
        const last = raw[raw.length - 1];
        const lastMeta =
          last && last.type === 'message' ? streamMetaByBlockId.get(last.id) : undefined;
        const canMergeLiveDelta =
          role === 'assistant' &&
          Boolean(p.delta) &&
          !isCoalescedWire &&
          Boolean(last && last.type === 'message' && last.role === 'assistant' && !last.crossSession) &&
          !crossMeta &&
          Boolean(lastMeta && !lastMeta.coalesced) &&
          lastMeta!.sessionId === evSessionId &&
          (!lastMeta!.itemId || !nextItemId || lastMeta!.itemId === nextItemId) &&
          (!lastMeta!.phase || !nextPhase || lastMeta!.phase === nextPhase);

        if (canMergeLiveDelta && last && last.type === 'message') {
          last.text += text;
          if (ev.createdAt) last.timestamp = ev.createdAt;
          if (explicitPhase && !last.phase) {
            last.phase = explicitPhase;
            explicitPhaseByBlockId.add(last.id);
          }
          if (lastMeta) {
            if (nextItemId && !lastMeta.itemId) lastMeta.itemId = nextItemId;
            if (nextPhase && !lastMeta.phase) lastMeta.phase = nextPhase;
          }
        } else {
          if (explicitPhase) {
            explicitPhaseByBlockId.add(ev.id);
          }
          streamMetaByBlockId.set(ev.id, {
            sessionId: evSessionId,
            itemId: nextItemId,
            phase: nextPhase,
            coalesced: isCoalescedWire,
          });
          raw.push({
            type: 'message',
            id: ev.id,
            role,
            text,
            timestamp: ev.createdAt,
            harness: role === 'assistant' ? params.harness : undefined,
            model: role === 'assistant' ? params.model : undefined,
            ...(explicitPhase ? { phase: explicitPhase } : {}),
            isSteer: role === 'user' ? Boolean(p.steer) : undefined,
            ...(crossMeta ? { crossSession: crossMeta } : {}),
            chips: role === 'user' && Array.isArray(p.chips) ? (p.chips as ComposerChipItem[]) : undefined,
            attachments: evAtts,
          });
        }
      } else if (ev.eventType === 'reasoning') {
        const text = String(p.text ?? '');
        if (text) {
          const streamStartStr = typeof p.streamStartedAt === 'string' ? p.streamStartedAt : null;
          const streamStartMs = streamStartStr ? Date.parse(streamStartStr) : Number.NaN;
          const endMs = ev.createdAt ? Date.parse(ev.createdAt) : Number.NaN;
          const chunkCount = typeof p.streamChunkCount === 'number' ? p.streamChunkCount : 1;
          const firstLen = typeof p.streamFirstTextLen === 'number' ? p.streamFirstTextLen : 0;
          if (chunkCount >= 2 && Number.isFinite(streamStartMs) && Number.isFinite(endMs) && endMs > streamStartMs) {
            const fullEst = estimateTextTokens(text, params.harness, params.model);
            const firstEst =
              firstLen > 0 && firstLen < text.length
                ? estimateTextTokens(text.slice(0, firstLen), params.harness, params.model)
                : Math.min(1, fullEst * 0.1);
            const decTokens = Math.max(0, fullEst - firstEst);
            if (decTokens > 0) {
              const prevAcc = streamDecodeByUserId.get(currentTurnUserId) ?? { decodeTokens: 0, decodeMs: 0 };
              streamDecodeByUserId.set(currentTurnUserId, {
                decodeTokens: prevAcc.decodeTokens + decTokens,
                decodeMs: prevAcc.decodeMs + (endMs - streamStartMs),
              });
            }
          }
        }
        const last = raw[raw.length - 1];
        if (last && last.type === 'tool_raw' && last.item.kind === 'reasoning') {
          last.item.text = appendReasoningChunk(last.item.text, text, Boolean(p.delta));
          if (ev.createdAt) last.item.endTimestamp = ev.createdAt;
        } else {
          raw.push({
            type: 'tool_raw',
            item: {
              id: ev.id,
              kind: 'reasoning',
              text,
              timestamp: ev.createdAt,
              endTimestamp: ev.createdAt,
              eventSeq: ev.seq,
              isError: false,
            },
          });
        }
      } else if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result') {
        const norm = normalizeLiveToolEvent(ev.eventType, p);
        if (!norm) continue;
        const structured = extractStructuredTool(p, norm);
        const enrichedNorm: CanonicalToolEventPayload = {
          ...norm,
          ...(structured.additions !== undefined ? { additions: structured.additions } : {}),
          ...(structured.deletions !== undefined ? { deletions: structured.deletions } : {}),
        };

        const callKey = norm.callId ? JSON.stringify([ev.sessionId, norm.callId]) : undefined;
        // Call IDs are scoped to their originating session.
        if (structured.kind === 'todo' && structured.todos) {
          const nextEntry: RawTimelineEntry = {
            type: 'todo',
            id: `todo-${ev.id}`,
            callId: norm.callId,
            todos: structured.todos,
            timestamp: ev.createdAt,
          };
          if (callKey && structuredIndexByCallId.has(callKey)) {
            const idx = structuredIndexByCallId.get(callKey)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callKey) structuredIndexByCallId.set(callKey, nextIdx);
          }
          continue;
        }
        if (structured.kind === 'question' && structured.questions) {
          const prevEntry =
            callKey && structuredIndexByCallId.has(callKey)
              ? raw[structuredIndexByCallId.get(callKey)!]
              : undefined;
          const previous = prevEntry?.type === 'question' ? prevEntry : undefined;
          const questions = inheritQuestionSensitivity(structured.questions, previous?.questions);
          const answers = structured.resolvedAnswers ?? previous?.resolvedAnswers;
          const nextEntry: RawTimelineEntry = {
            type: 'question',
            id: previous?.id ?? `q-${ev.id}`,
            callId: norm.callId,
            sessionId: ev.sessionId,
            questions,
            questionDelivery: structured.questionDelivery ?? previous?.questionDelivery,
            resolvedAnswers: answers?.map((answer) => maskQuestionAnswer(questions, answer)),
            source: 'native',
            timestamp: ev.createdAt,
          };
          if (callKey && structuredIndexByCallId.has(callKey)) {
            const idx = structuredIndexByCallId.get(callKey)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callKey) structuredIndexByCallId.set(callKey, nextIdx);
          }
          continue;
        }
        if (structured.kind === 'plan' && structured.planMarkdown) {
          const nextEntry: RawTimelineEntry = {
            type: 'plan',
            id: `plan-${ev.id}`,
            callId: norm.callId,
            planMarkdown: structured.planMarkdown,
            timestamp: ev.createdAt,
          };
          if (callKey && structuredIndexByCallId.has(callKey)) {
            const idx = structuredIndexByCallId.get(callKey)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (callKey) structuredIndexByCallId.set(callKey, nextIdx);
          }
          continue;
        }

        // If an earlier event with the same callId already created a structured card, skip noisy raw result
        if (callKey && structuredIndexByCallId.has(callKey)) {
          continue;
        }

        const seqCandidate = enrichedNorm.detailEventSeq ?? (ev.seq > 0 ? ev.seq : undefined);
        if (enrichedNorm.callId && toolIndexByCallId.has(enrichedNorm.callId)) {
          const idx = toolIndexByCallId.get(enrichedNorm.callId)!;
          const existing = raw[idx];
          if (existing?.type === 'tool_raw' && existing.item.toolMeta) {
            const mergedMeta: CanonicalToolEventPayload = {
              ...existing.item.toolMeta,
              ...enrichedNorm,
              command: enrichedNorm.command || existing.item.toolMeta.command,
              filePath: enrichedNorm.filePath || existing.item.toolMeta.filePath,
              outputPreview: enrichedNorm.outputPreview || existing.item.toolMeta.outputPreview,
              isError: Boolean(enrichedNorm.isError || existing.item.toolMeta.isError),
              outputOmitted: Boolean(enrichedNorm.outputOmitted || existing.item.toolMeta.outputOmitted),
              outputByteSize: enrichedNorm.outputByteSize ?? existing.item.toolMeta.outputByteSize,
              detailEventSeq:
                enrichedNorm.detailEventSeq ?? existing.item.toolMeta.detailEventSeq ?? seqCandidate,
              additions: enrichedNorm.additions ?? existing.item.toolMeta.additions,
              deletions: enrichedNorm.deletions ?? existing.item.toolMeta.deletions,
            };
            existing.item.toolMeta = mergedMeta;
            existing.item.text = mergedMeta.summary;
            existing.item.isError = Boolean(mergedMeta.isError);
            if (ev.createdAt) existing.item.endTimestamp = ev.createdAt;
            if (seqCandidate !== undefined) existing.item.eventSeq = seqCandidate;
            continue;
          }
        }
        const nextIdx = raw.length;
        raw.push({
          type: 'tool_raw',
          item: {
            id: ev.id,
            kind: 'tool',
            text: enrichedNorm.summary,
            timestamp: ev.createdAt,
            toolMeta: {
              ...enrichedNorm,
              ...(seqCandidate !== undefined && !enrichedNorm.detailEventSeq
                ? { detailEventSeq: seqCandidate }
                : {}),
            },
            eventSeq: seqCandidate,
            isError: Boolean(enrichedNorm.isError),
          },
        });
        if (enrichedNorm.callId) {
          toolIndexByCallId.set(enrichedNorm.callId, nextIdx);
        }
      } else if (ev.eventType === 'status' && p.kind === 'context_boundary') {
        const label =
          typeof p.text === 'string' && p.text.trim()
            ? p.text.trim()
            : p.action === 'compact'
              ? '上下文已压缩为 16k 便携摘要'
              : '上下文已清空，下一条消息将开启全新会话';
        raw.push({
          type: 'divider',
          id: `ctx-${ev.id}`,
          label,
          timestamp: ev.createdAt,
        });
      } else if (ev.eventType === 'status' && p.kind === 'goal_status') {
        const summary = typeof p.summary === 'string' && p.summary.trim() ? p.summary.trim() : '目标模式状态更新';
        raw.push({
          type: 'divider',
          id: `goal-${ev.id}`,
          label: `🎯 ${summary}`,
          timestamp: ev.createdAt,
        });
      } else if (ev.eventType === 'status' && p.kind === 'host_interrupted') {
        const label =
          typeof p.text === 'string' && p.text.trim()
            ? p.text.trim()
            : p.reason === 'host_process_restarted'
              ? '宿主机 cc-host 已重启，本轮执行已中断；发送任意消息可继续恢复'
              : '宿主机离线断连，本轮执行已中断；待宿主机恢复在线后发送消息可继续恢复';
        raw.push({
          type: 'divider',
          id: `host-int-${ev.id}`,
          label,
          timestamp: ev.createdAt,
        });
      } else if (
        ev.eventType === 'status' &&
        (p.kind === 'executor_staged' || p.kind === 'executor_switched')
      ) {
        const fromH = typeof p.fromHarness === 'string' ? p.fromHarness : '';
        const toH = typeof p.toHarness === 'string' ? p.toHarness : '';
        const mdl = typeof p.model === 'string' && p.model ? ` (${p.model})` : '';
        const mcps = Array.isArray(p.bridgedMcps) ? p.bridgedMcps.length : 0;
        const skills = Array.isArray(p.bridgedSkills) ? p.bridgedSkills.length : 0;
        const bridgeTags: string[] = [];
        if (mcps > 0) bridgeTags.push(`MCP ×${mcps}`);
        if (skills > 0) bridgeTags.push(`Skill ×${skills}`);
        const bridgeNote = bridgeTags.length > 0 ? ` · 自动桥接 ${bridgeTags.join(', ')}` : '';
        let label = '';
        if (p.kind === 'executor_staged') {
          const nativeTag = p.willResumeNativeThread ? ' · 原生线程增量待命' : ' · 待命模式';
          label = `已切换至 ${toH}${mdl}${nativeTag}${bridgeNote}`;
        } else {
          const modeTag =
            p.handoffMode === 'delta_since_target_last_seen' ? '原生增量回切' : '便携账本交接';
          const deltaCount =
            typeof p.offlineChangedFilesCount === 'number' && p.offlineChangedFilesCount > 0
              ? ` · 磁盘对账 ${p.offlineChangedFilesCount} 文件`
              : '';
          label = `${fromH} → ${toH}${mdl} · ${modeTag}${deltaCount}${bridgeNote}`;
        }
        raw.push({
          type: 'divider',
          id: `sw-ms-${ev.id}`,
          label,
          timestamp: ev.createdAt,
        });
      } else if (ev.eventType === 'status' && p.kind === 'permission_updated') {
        const rawFrom =
          typeof p.from === 'string' && p.from
            ? p.from
            : typeof p.fromPermissionLevel === 'string' && p.fromPermissionLevel
              ? p.fromPermissionLevel
              : '';
        const rawTo =
          typeof p.to === 'string' && p.to
            ? p.to
            : typeof p.permissionLevel === 'string' && p.permissionLevel
              ? p.permissionLevel
              : '';
        const fromLvl = rawFrom ? getLocalPermissionLabel(rawFrom) : null;
        const toLvl = rawTo ? getLocalPermissionLabel(rawTo) : null;
        const label =
          typeof p.text === 'string' && p.text.trim()
            ? p.text.trim()
            : fromLvl && toLvl
              ? `本地权限已切换：${fromLvl} → ${toLvl}`
              : toLvl
                ? `本地权限已切换为：${toLvl}`
                : '本地权限档位已更新';
        raw.push({
          type: 'divider',
          id: `perm-${ev.id}`,
          label,
          timestamp: ev.createdAt,
        });
      } else if (ev.eventType === 'usage') {
        const usageInfo = extractUsageOutputTokens(p);
        if (usageInfo?.turnOutputTokens && usageInfo.turnOutputTokens > 0) {
          exactUsageTokensByUserId.set(currentTurnUserId, usageInfo.turnOutputTokens);
        } else if (usageInfo?.lastCallOutputTokens && usageInfo.lastCallOutputTokens > 0) {
          exactUsageTokensByUserId.set(
            currentTurnUserId,
            (exactUsageTokensByUserId.get(currentTurnUserId) ?? 0) + usageInfo.lastCallOutputTokens,
          );
        }
      } else if (ev.eventType === 'error') {
        if (p.willRetry === true || p.will_retry === true) {
          continue;
        }
        const nestedErr =
          p.error && typeof p.error === 'object' ? (p.error as Record<string, unknown>) : null;
        const nestedMsg =
          nestedErr && typeof nestedErr.message === 'string' && nestedErr.message.trim()
            ? nestedErr.message.trim()
            : '';
        const extraDetails =
          typeof nestedErr?.additionalDetails === 'string' && nestedErr.additionalDetails.trim()
            ? nestedErr.additionalDetails.trim()
            : typeof p.additionalDetails === 'string' && p.additionalDetails.trim()
              ? p.additionalDetails.trim()
              : '';
        const errMsg =
          typeof p.message === 'string' && p.message.trim()
            ? p.message
            : typeof p.error === 'string' && p.error.trim()
              ? p.error
              : nestedMsg
                ? extraDetails && !nestedMsg.includes(extraDetails)
                  ? `${nestedMsg} (${extraDetails})`
                  : nestedMsg
                : JSON.stringify(p);
        const sess = ev.sessionId ? sessionById.get(ev.sessionId) ?? null : null;
        const sessRole = sess?.role ?? null;
        const failedSession: FailedSessionContext | null = sess
          ? {
              sessionId: sess.id,
              role: sessRole,
              roleLabel: sessRole ? (STANDARD_ROLE_LABELS[sessRole] ?? sessRole) : null,
              harness: sess.harness,
              channelId: sess.channelId ?? null,
              channelName: sess.channelId ? (params.channelNameById?.get(sess.channelId) ?? null) : null,
              model: sess.model,
              effort: sess.effort || 'high',
              isAuxiliaryRole: Boolean(
                sessRole === 'supervisor' && (params.activeTaskRole ?? null) !== 'supervisor',
              ),
            }
          : null;
        raw.push({
          type: 'error',
          id: ev.id,
          text: errMsg,
          timestamp: ev.createdAt,
          ...(failedSession ? { failedSession } : {}),
        });
      }
    }
  }

  // Chronologically interleave approvals, cross-harness switches, and turn checkpoints
  const auxEntries: Array<{ ts: number; entry: RawTimelineEntry }> = [];
  if (Array.isArray(params.approvals)) {
    for (const ap of params.approvals) {
      const ts = Date.parse(ap.requestedAt);
      const questions = ap.decisionNote && ap.status === 'allowed'
        ? extractQuestionsFromApproval(ap.rawInputJson)
        : null;
      const approval = questions
        ? { ...ap, decisionNote: safeQuestionReceipt(ap.decisionNote, questions) }
        : ap;
      auxEntries.push({
        ts: Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER,
        entry: { type: 'approval', id: `ap-${ap.id}`, approval, timestamp: ap.requestedAt },
      });
    }
  }
  if (Array.isArray(params.switches)) {
    for (const sw of params.switches) {
      if (sw.fromHarness === sw.toHarness) continue;
      const ts = Date.parse(sw.createdAt);
      auxEntries.push({
        ts: Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER,
        entry: { type: 'switch', id: `sw-${sw.id}`, sw, timestamp: sw.createdAt },
      });
    }
  }
  if (Array.isArray(params.checkpoints)) {
    for (const cp of params.checkpoints) {
      if (cp.turnSeq < 1) continue;
      const hasChanges =
        (Array.isArray(cp.authoredFiles) && cp.authoredFiles.length > 0) ||
        cp.additions > 0 ||
        cp.deletions > 0;
      if (!hasChanges) continue;
      const ts = Date.parse(cp.createdAt);
      auxEntries.push({
        ts: Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER,
        entry: { type: 'turn_rollup', id: `cp-${cp.id}`, checkpoint: cp, timestamp: cp.createdAt },
      });
    }
  }

  if (auxEntries.length > 0) {
    auxEntries.sort((a, b) => a.ts - b.ts);
    for (const aux of auxEntries) {
      let insertAt = raw.length;
      for (let i = 0; i < raw.length; i++) {
        const curTs = entryTimestampMs(raw[i]);
        if (curTs !== null && curTs > aux.ts) {
          insertAt = i;
          break;
        }
      }
      raw.splice(insertAt, 0, aux.entry);
    }
  }

  // Between any two user messages, keep only the latest `todo` block so updated TodoWrite calls stay compact
  const dedupedReversed: RawTimelineEntry[] = [];
  let seenTodoInTurn = false;
  for (let i = raw.length - 1; i >= 0; i--) {
    const entry = raw[i]!;
    if (entry.type === 'message' && entry.role === 'user') {
      seenTodoInTurn = false;
      dedupedReversed.push(entry);
    } else if (entry.type === 'todo') {
      if (!seenTodoInTurn) {
        seenTodoInTurn = true;
        dedupedReversed.push(entry);
      }
    } else {
      dedupedReversed.push(entry);
    }
  }
  const dedupedRaw = dedupedReversed.reverse();

  // Enrich assistant turns:
  // 1) Tag intermediate assistant messages as `phase: 'commentary'` and the last assistant message per turn as `phase: 'final_answer'`,
  //    plus compute `turnDuration` and `modelSwitchedFrom`.
  // 2) If a turn has a native `user_question` approval RPC, suppress duplicate tool_call `question` cards in that turn.
  // 3) If an assistant message contains a structured Markdown questionnaire (e.g. `Q1..Qn` with `A/B` options)
  //    and the turn has no native question/user_question block, attach an interactive `question` card right below it.
  const enrichedRaw: RawTimelineEntry[] = [];
  let prevAssistantSignature = null as { harness?: HarnessKind; model?: string } | null;
  let turnStart = 0;
  while (turnStart < dedupedRaw.length) {
    let turnEnd = turnStart + 1;
    while (turnEnd < dedupedRaw.length) {
      const nextEntry = dedupedRaw[turnEnd]!;
      if (nextEntry.type === 'message' && nextEntry.role === 'user') break;
      turnEnd++;
    }
    const slice = dedupedRaw.slice(turnStart, turnEnd);
    const turnUserMsg = slice.find(
      (e): e is Extract<TimelineBlock, { type: 'message' }> => e.type === 'message' && e.role === 'user',
    );
    const assistantMsgs = slice.filter(
      (e): e is Extract<TimelineBlock, { type: 'message' }> =>
        e.type === 'message' && e.role === 'assistant',
    );
    const computeSliceTurnTps = (targetAsst: Extract<TimelineBlock, { type: 'message' }>): string | undefined => {
      const turnKey = turnUserMsg?.id ?? '__pre_user__';
      const exactOut = exactUsageTokensByUserId.get(turnKey);
      let estOut = 0;
      for (const m of assistantMsgs) {
        if (m.text) estOut += estimateTextTokens(m.text, params.harness, params.model);
      }
      const toolIntervals: Array<[number, number]> = [];
      let hadTools = false;
      for (const item of slice) {
        if (item.type !== 'tool_raw') continue;
        if (item.item.kind === 'reasoning') {
          if (item.item.text) estOut += estimateTextTokens(item.item.text, params.harness, params.model);
        } else {
          hadTools = true;
          if (item.item.timestamp && item.item.endTimestamp) {
            const ts0 = Date.parse(item.item.timestamp);
            const ts1 = Date.parse(item.item.endTimestamp);
            if (Number.isFinite(ts0) && Number.isFinite(ts1) && ts1 > ts0) {
              toolIntervals.push([ts0, ts1]);
            }
          }
        }
      }

      // 1. Prefer pure streamed decode spans (`streamStartedAt -> createdAt`, excluding TTFT)
      const streamDecode = streamDecodeByUserId.get(turnKey);
      if (streamDecode && streamDecode.decodeMs >= TPS_MIN_BURST_SPAN_MS && streamDecode.decodeTokens > 0) {
        let rate = streamDecode.decodeTokens / (streamDecode.decodeMs / 1000);
        if (!hadTools && exactOut && exactOut > 0 && estOut > 0) {
          const ratio = exactOut / estOut;
          if (ratio >= 0.45 && ratio <= 2.2) {
            rate *= ratio;
          }
        }
        if (Number.isFinite(rate) && rate > 0) {
          return `${formatTpsNumber(rate)} tok/s`;
        }
      }

      // 2. Fallback to net E2E throughput (wall minus merged tool intervals) for non-streaming turns
      const startMs = turnUserMsg?.timestamp ? Date.parse(turnUserMsg.timestamp) : Number.NaN;
      const endMs = targetAsst.timestamp ? Date.parse(targetAsst.timestamp) : Number.NaN;
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        return undefined;
      }
      const tokens = exactOut && exactOut > 0 ? exactOut : estOut;
      if (tokens <= 0) return undefined;
      const wallMs = endMs - startMs;
      const pausedMs = mergeTimeIntervals(toolIntervals);
      const netMs = wallMs - pausedMs;
      const effectiveMs = netMs >= 200 ? netMs : wallMs;
      if (effectiveMs < 200) return undefined;
      const rate = tokens / (effectiveMs / 1000);
      if (!Number.isFinite(rate) || rate <= 0) return undefined;
      return `${formatTpsNumber(rate)} tok/s`;
    };

    if (assistantMsgs.length > 0) {
      const isActiveRunningTurn = Boolean(params.isRunning) && turnEnd === dedupedRaw.length;
      const lastAsst = assistantMsgs[assistantMsgs.length - 1]!;
      const lastAsstSliceIdx = slice.lastIndexOf(lastAsst);
      const hasTrailingErrorOrInterrupt =
        lastAsstSliceIdx >= 0 &&
        slice.slice(lastAsstSliceIdx + 1).some(
          (e) =>
            e.type === 'error' ||
            (e.type === 'divider' && e.id.startsWith('host-int-')),
        );
      const hasTrailingToolsWhileRunning =
        isActiveRunningTurn &&
        lastAsstSliceIdx >= 0 &&
        slice.slice(lastAsstSliceIdx + 1).some((e) => e.type === 'tool_raw');

      for (let ai = 0; ai < assistantMsgs.length; ai++) {
        const msg = assistantMsgs[ai]!;
        if (explicitPhaseByBlockId.has(msg.id) && msg.phase) {
          continue;
        }
        if (ai < assistantMsgs.length - 1) {
          msg.phase = 'commentary';
        } else if (hasTrailingErrorOrInterrupt || hasTrailingToolsWhileRunning) {
          msg.phase = 'commentary';
        } else {
          msg.phase = 'final_answer';
        }
      }

      let finalDeliverable: Extract<TimelineBlock, { type: 'message' }> | null = null;
      for (let ai = assistantMsgs.length - 1; ai >= 0; ai--) {
        if (assistantMsgs[ai]!.phase === 'final_answer') {
          finalDeliverable = assistantMsgs[ai]!;
          break;
        }
      }
      if (finalDeliverable) {
        const dur = formatDurationBetween(turnUserMsg?.timestamp, finalDeliverable.timestamp);
        if (dur) finalDeliverable.turnDuration = dur;
        const tpsStr = computeSliceTurnTps(finalDeliverable);
        if (tpsStr) finalDeliverable.turnTps = tpsStr;
      }
    }

    for (const asst of assistantMsgs) {
      const prevSig = prevAssistantSignature;
      if (prevSig !== null) {
        const harnessChanged =
          Boolean(asst.harness) &&
          Boolean(prevSig.harness) &&
          asst.harness !== prevSig.harness;
        const modelChanged =
          Boolean(asst.model) &&
          Boolean(prevSig.model) &&
          asst.model !== prevSig.model;
        if (harnessChanged || modelChanged) {
          asst.modelSwitchedFrom = { ...prevSig };
        }
      }
      prevAssistantSignature = {
        harness: asst.harness ?? (prevSig ? prevSig.harness : undefined),
        model: asst.model ?? (prevSig ? prevSig.model : undefined),
      };
    }

    const approvalQuestions = slice.flatMap((entry) => {
      if (entry.type !== 'approval') return [];
      const questions = extractQuestionsFromApproval(entry.approval.rawInputJson);
      return entry.approval.category === 'user_question' || questions
        ? [{ sessionId: entry.approval.sessionId, callId: approvalQuestionCallId(entry.approval.rawInputJson), questions }]
        : [];
    });
    const hasAnyNativeQuestion = approvalQuestions.length > 0 || slice.some((e) => e.type === 'question');

    for (const entry of slice) {
      if (entry.type === 'question' && approvalQuestions.some((approval) => {
        if (approval.sessionId !== entry.sessionId) return false;
        if (approval.callId && entry.callId) return approval.callId === entry.callId;
        if (entry.questionDelivery === 'async' || approval.questions?.length !== entry.questions.length) return false;
        return approval.questions.every((question, i) => {
          const native = entry.questions[i]!;
          return (!question.id || !native.id || question.id === native.id) &&
            question.question === native.question &&
            JSON.stringify(question.options.map((o) => o.label)) === JSON.stringify(native.options.map((o) => o.label));
        });
      })) {
        continue;
      }
      enrichedRaw.push(entry);
      if (
        !hasAnyNativeQuestion &&
        entry.type === 'message' &&
        entry.role === 'assistant' &&
        entry.text
      ) {
        const mdQuestions = extractMarkdownQuestions(entry.text);
        if (mdQuestions && mdQuestions.length > 0) {
          enrichedRaw.push({
            type: 'question',
            id: `mdq-${entry.id}`,
            questions: mdQuestions,
            source: 'markdown',
            timestamp: entry.timestamp,
          });
        }
      }
    }
    turnStart = turnEnd;
  }

  return coalesceBlocks(enrichedRaw);
}

/**
 * Applies the 4-tier Activity Log denoising view mode.
 * Safety invariant: `error` blocks and pending `approval` blocks are NEVER filtered out in any mode.
 */
export function filterTimelineBlocks(
  blocks: TimelineBlock[],
  mode: TimelineViewMode,
): TimelineBlock[] {
  if (mode === 'showAll') return blocks;

  // In `hideAll` (精简视图), determine which user turns already have a `final_answer`
  // so intermediate `commentary` blurbs fold away cleanly while active turns with only
  // commentary stay visible until a final answer arrives.
  const turnFinalAnswerIds = new Set<string>();
  if (mode === 'hideAll') {
    let ts = 0;
    while (ts < blocks.length) {
      let te = ts + 1;
      while (te < blocks.length) {
        const nb = blocks[te]!;
        if (nb.type === 'message' && nb.role === 'user') break;
        te++;
      }
      const turnSlice = blocks.slice(ts, te);
      const hasFinal = turnSlice.some(
        (x) => x.type === 'message' && x.role === 'assistant' && x.phase === 'final_answer',
      );
      if (hasFinal) {
        for (const x of turnSlice) {
          if (x.type === 'message' && x.role === 'assistant' && x.phase === 'commentary') {
            turnFinalAnswerIds.add(x.id);
          }
        }
      }
      ts = te;
    }
  }

  const out: TimelineBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'message') {
      if (mode === 'zen' && b.role === 'assistant' && b.phase === 'commentary') {
        continue;
      }
      if (mode === 'hideAll' && turnFinalAnswerIds.has(b.id)) {
        continue;
      }
      out.push(b);
      continue;
    }
    if (
      b.type === 'error' ||
      b.type === 'divider' ||
      b.type === 'turn_rollup' ||
      b.type === 'todo' ||
      b.type === 'question' ||
      b.type === 'plan'
    ) {
      out.push(b);
      continue;
    }
    if (b.type === 'approval') {
      if (b.approval.status === 'pending' || b.approval.readbackPending || mode !== 'zen') {
        out.push(b);
      }
      continue;
    }
    if (b.type === 'switch') {
      if (mode !== 'zen') out.push(b);
      continue;
    }
    if (mode === 'zen') {
      // Zen hides routine tools; keep only failing tool errors so failures are never silently dropped
      if (b.type === 'tool_single' && b.item.isError) {
        out.push(b);
      } else if (b.type === 'tool_group' && b.hasError) {
        const failedOnly = b.items.filter((x) => x.isError);
        if (failedOnly.length === 1) {
          out.push({ type: 'tool_single', id: failedOnly[0].id, item: failedOnly[0] });
        } else if (failedOnly.length > 1) {
          out.push({
            ...b,
            items: failedOnly,
            errorCount: failedOnly.length,
          });
        }
      }
      continue;
    }
    if (mode === 'hideSuccessful' || mode === 'hideAll') {
      if (b.type === 'tool_single') {
        if (b.item.isError) out.push(b);
      } else if (b.type === 'tool_group') {
        const failedOnly = b.items.filter((x) => x.isError);
        if (failedOnly.length === 1) {
          out.push({ type: 'tool_single', id: failedOnly[0].id, item: failedOnly[0] });
        } else if (failedOnly.length > 1) {
          out.push({
            ...b,
            items: failedOnly,
            errorCount: failedOnly.length,
          });
        }
      }
    }
  }
  return out;
}

function ToolStepRow({
  item,
  taskId,
  ws,
  isRunning,
  isLiveTrailing = false,
  onOpenFilePath,
  onToggleExpand,
  defaultOpen = false,
  forceExpand = false,
}: {
  item: TimelineToolEntry;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  isLiveTrailing?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onToggleExpand?: () => void;
  defaultOpen?: boolean;
  forceExpand?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen || item.isError);
  const isExpanded = forceExpand || expanded;
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [lazyDetail, setLazyDetail] = useState<LazyEventDetailResponse | null>(null);
  const [lazyErr, setLazyErr] = useState<string | null>(null);
  const [lazyRetrySeq, setLazyRetrySeq] = useState(0);
  const [showSpinner, setShowSpinner] = useState(false);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveStreamTruncated, setLiveStreamTruncated] = useState(false);
  const [reasoningUnbounded, setReasoningUnbounded] = useState(false);
  const reasoningScrollRef = useRef<HTMLDivElement | null>(null);
  const outputCopy = useCopyFeedback(1500);
  const cmdCopy = useCopyFeedback(1500);

  const meta = item.toolMeta;
  const reasoningDuration =
    item.kind === 'reasoning'
      ? formatDurationBetween(item.timestamp, item.endTimestamp)
      : null;
  const reasoningSummary = useMemo(
    () => (item.kind === 'reasoning' ? extractReasoningSummary(item.text) : null),
    [item.kind, item.text],
  );
  const reasoningHeadline =
    item.kind === 'reasoning' ? (reasoningSummary?.latestHeadline ?? null) : null;
  const normalizedReasoningText = useMemo(
    () => (item.kind === 'reasoning' && isExpanded ? normalizeReasoningMarkdown(item.text) : ''),
    [item.kind, item.text, isExpanded],
  );
  const summary =
    item.kind === 'reasoning'
      ? reasoningHeadline || '思考过程'
      : meta?.summary || item.text || meta?.toolName || '工具执行';
  const isQuietWait = meta?.category === 'wait' && !item.isError;
  const isCodeSummary =
    meta?.category === 'command' ||
    meta?.category === 'exec' ||
    Boolean(meta?.command) ||
    (meta?.category !== 'wait' && meta?.category !== 'collab' && /^[\x20-\x7E…]+$/.test(summary));
  const detailSeq = meta?.detailEventSeq ?? item.eventSeq;
  // Never auto-fetch 256 KiB lazy tool outputs on `forceExpand` (Cmd+F); only fetch on explicit user click (`expanded`)
  const needsLazyFetch = Boolean(expanded && meta?.outputOmitted && taskId && detailSeq !== undefined && !lazyDetail);

  // Lazy-fetch full tool output on expand with a 200ms delayed spinner (no flicker)
  useEffect(() => {
    if (!needsLazyFetch || !taskId || detailSeq === undefined) return;
    let cancelled = false;
    setLazyErr(null);
    const spinTimer = window.setTimeout(() => {
      if (!cancelled) setShowSpinner(true);
    }, 200);

    tasksApi
      .getEventDetail(taskId, detailSeq)
      .then((res) => {
        if (!cancelled) setLazyDetail(res);
      })
      .catch((err) => {
        if (!cancelled) setLazyErr(formatUiError(err, '加载完整输出失败'));
      })
      .finally(() => {
        window.clearTimeout(spinTimer);
        if (!cancelled) setShowSpinner(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(spinTimer);
    };
  }, [needsLazyFetch, taskId, detailSeq, lazyRetrySeq]);

  // Subscribe to 100ms-coalesced side-channel stdout/stderr while explicitly expanded & running (capped at 256 KiB tail)
  useEffect(() => {
    if (!expanded || !isRunning || !ws || !taskId || !meta?.callId) return;
    const MAX_LIVE_CHARS = 256 * 1024;
    const unsub = ws.subscribeCommandOutput(taskId, meta.callId, (delta) => {
      if (!delta.chunk) return;
      setLiveStreamText((prev) => {
        const combined = delta.replay ? delta.chunk : prev + delta.chunk;
        if (combined.length > MAX_LIVE_CHARS) {
          setLiveStreamTruncated(true);
          return combined.slice(combined.length - MAX_LIVE_CHARS);
        }
        return combined;
      });
    });
    return unsub;
  }, [isExpanded, isRunning, ws, taskId, meta?.callId]);

  const hasBody =
    !isQuietWait &&
    Boolean(
      (item.kind === 'reasoning' && reasoningSummary?.hasContent) ||
        meta?.command ||
        meta?.filePath ||
        meta?.outputPreview ||
        meta?.outputOmitted ||
        liveStreamText ||
        lazyDetail,
    );

  const displayedOutput =
    item.kind === 'reasoning'
      ? item.text
      : lazyDetail?.fullOutput || liveStreamText || meta?.outputPreview || '';

  // Auto-follow bottom of scrollable reasoning body while streaming live (unless user scrolled up)
  useEffect(() => {
    if (
      item.kind !== 'reasoning' ||
      !isExpanded ||
      !isLiveTrailing ||
      !isRunning ||
      reasoningUnbounded
    ) {
      return;
    }
    const el = reasoningScrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom <= 72) {
      el.scrollTop = el.scrollHeight;
    }
  }, [item.kind, item.text, isExpanded, isLiveTrailing, isRunning, reasoningUnbounded]);

  const inlineDiff = useMemo(
    () =>
      item.kind === 'tool' && displayedOutput
        ? extractInlineDiffLines(meta, displayedOutput)
        : null,
    [item.kind, meta, displayedOutput],
  );

  function handleToggle() {
    if (!hasBody) return;
    onToggleExpand?.();
    setExpanded((v) => !v);
  }

  if (item.kind === 'reasoning') {
    const label = isLiveTrailing
      ? '正在思考'
      : reasoningDuration
        ? `已思考 (${reasoningDuration})`
        : '已思考';
    const steps = reasoningSummary?.steps ?? [];
    const showStructuredHeadline = Boolean(steps.length > 0 && reasoningHeadline);
    const showScrollToggle =
      displayedOutput.length > 600 || displayedOutput.split('\n').length > 12;

    return (
      <div className="v3-tool-item is-reasoning">
        <button
          type="button"
          className="v3-tool-row v3-reasoning-row"
          disabled={!hasBody}
          onClick={handleToggle}
          aria-expanded={isExpanded}
        >
          <BrainIcon size={13} className="v3-tool-icon" />
          <span className="v3-reasoning-label">{label}</span>
          {steps.length >= 2 && (
            <span className="v3-reasoning-step-badge mono" title={`包含 ${steps.length} 个思考阶段`}>
              {steps.length} 步
            </span>
          )}
          {showStructuredHeadline && (
            <>
              <span className="v3-reasoning-dot" aria-hidden="true">·</span>
              <span className="v3-reasoning-headline" title={reasoningHeadline!}>
                {reasoningHeadline}
              </span>
            </>
          )}
          {hasBody && (
            <ChevronRightIcon size={12} className={`v3-chev-svg ${isExpanded ? 'open' : ''}`} />
          )}
        </button>

        {isExpanded && displayedOutput && (
          <div className="v3-tool-detail v3-reasoning-detail">
            <div className="v3-reasoning-toolbar">
              {steps.length >= 2 ? (
                <div className="v3-reasoning-steps-flow" aria-label="思考阶段概览">
                  {steps.map((st, idx) => (
                    <span key={`${idx}-${st}`} className="v3-reasoning-step-chip" title={st}>
                      <span className="v3-reasoning-step-idx mono">{idx + 1}.</span>
                      <span className="v3-reasoning-step-txt">{st}</span>
                    </span>
                  ))}
                </div>
              ) : (
                <span className="v3-reasoning-meta-hint">思考过程</span>
              )}
              <div className="v3-reasoning-actions">
                {showScrollToggle && (
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => setReasoningUnbounded((v) => !v)}
                  >
                    {reasoningUnbounded ? '限高滚动' : '展开全文'}
                  </button>
                )}
                <button
                  type="button"
                  className={`cc-mini-btn${outputCopy.state === 'ok' ? ' is-ok' : outputCopy.state === 'fail' ? ' is-fail' : ''}`}
                  onClick={() => void outputCopy.copy(displayedOutput)}
                >
                  {outputCopy.state === 'ok' ? (
                    <>
                      <CheckIcon size={11} /> 已复制
                    </>
                  ) : outputCopy.state === 'fail' ? (
                    <>
                      <AlertCircleIcon size={11} /> 复制失败
                    </>
                  ) : (
                    <>
                      <CopyIcon size={11} /> 复制思考
                    </>
                  )}
                </button>
              </div>
            </div>
            <div
              ref={reasoningScrollRef}
              className={`v3-reasoning-body-scroll${reasoningUnbounded ? ' is-unbounded' : ''}`}
            >
              <div className="v3-reasoning-markdown">
                <MarkdownContent
                  text={normalizedReasoningText || displayedOutput}
                  onOpenFilePath={onOpenFilePath}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const inlineDiffTruncated = Boolean(
    inlineDiff &&
      inlineDiff.length >= MAX_INLINE_DIFF_LINES &&
      displayedOutput.split('\n').length > MAX_INLINE_DIFF_LINES,
  );

  return (
    <div className={`v3-tool-item ${item.isError ? 'is-error' : ''} ${isQuietWait ? 'is-wait' : ''}`}>
      <button
        type="button"
        className={`v3-tool-row ${!hasBody && summaryExpanded ? 'is-summary-expanded' : ''}`}
        onClick={() => {
          if (hasBody) {
            handleToggle();
          } else {
            setSummaryExpanded((v) => !v);
          }
        }}
        aria-expanded={hasBody ? isExpanded : summaryExpanded}
      >
        <ToolCategoryIcon kind={item.kind} category={meta?.category} />
        <span
          className={`v3-tool-summary ${isCodeSummary ? 'mono' : ''} ${!hasBody && summaryExpanded ? 'is-expanded' : ''}`}
          title={summary}
        >
          {summary}
        </span>
        {((meta?.additions ?? 0) > 0 || (meta?.deletions ?? 0) > 0) && (
          <span className="v3-diff-stat mono">
            {(meta?.additions ?? 0) > 0 && <span className="add">+{meta!.additions}</span>}
            {(meta?.deletions ?? 0) > 0 && <span className="del">−{meta!.deletions}</span>}
          </span>
        )}
        {meta?.outputOmitted && meta.outputByteSize && !lazyDetail && (
          <span className="v3-tool-size mono">{formatByteSize(meta.outputByteSize)}</span>
        )}
        {item.isError && <span className="v3-tool-err-tag">失败</span>}
        {(hasBody || summary.length > 48) && (
          <ChevronRightIcon
            size={12}
            className={`v3-chev-svg ${(hasBody ? isExpanded : summaryExpanded) ? 'open' : ''}`}
          />
        )}
      </button>

      {isExpanded && hasBody && (
        <div className="v3-tool-detail">
          {meta?.command && (
            <div className="v3-tool-meta-row">
              <span className="v3-tool-meta-label">命令</span>
              <code className="v3-tool-meta-code mono">{meta.command}</code>
              <button
                type="button"
                className={`cc-mini-btn${cmdCopy.state === 'ok' ? ' is-ok' : cmdCopy.state === 'fail' ? ' is-fail' : ''}`}
                style={{ flexShrink: 0 }}
                onClick={() => void cmdCopy.copy(meta.command!)}
              >
                {cmdCopy.state === 'ok' ? '已复制' : cmdCopy.state === 'fail' ? '失败' : '复制'}
              </button>
            </div>
          )}
          {meta?.filePath && (
            <div className="v3-tool-meta-row">
              <span className="v3-tool-meta-label">文件</span>
              <button
                type="button"
                className="cc-md-file-chip mono"
                onClick={() => {
                  const ref = parseFileLineRef(meta.filePath!);
                  onOpenFilePath(ref?.path ?? meta.filePath!, ref?.line);
                }}
              >
                <FileCodeIcon size={12} />
                <span>{meta.filePath}</span>
              </button>
            </div>
          )}
          {showSpinner && (
            <div className="v3-tool-loading" role="status">
              <span className="v3-spinner" />
              <span>正在按需加载完整输出…</span>
            </div>
          )}
          {lazyErr && (
            <div className="v3-tool-err-inline" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span>{lazyErr}</span>
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => {
                  setLazyErr(null);
                  setLazyRetrySeq((n) => n + 1);
                }}
              >
                重试加载
              </button>
            </div>
          )}
          {inlineDiff && inlineDiff.length > 0 ? (
            <div className="v3-inline-diff">
              <div className="v3-inline-diff-bar">
                <span
                  className="mono"
                  style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  title={meta?.filePath || 'diff'}
                >
                  {meta?.filePath || 'diff'}
                </span>
                <button
                  type="button"
                  className={`cc-mini-btn${outputCopy.state === 'ok' ? ' is-ok' : outputCopy.state === 'fail' ? ' is-fail' : ''}`}
                  onClick={() => void outputCopy.copy(displayedOutput)}
                >
                  {outputCopy.state === 'ok' ? (
                    <>
                      <CheckIcon size={11} /> 已复制
                    </>
                  ) : outputCopy.state === 'fail' ? (
                    <>
                      <AlertCircleIcon size={11} /> 复制失败
                    </>
                  ) : (
                    <>
                      <CopyIcon size={11} /> 复制 Diff
                    </>
                  )}
                </button>
              </div>
              <div className="v3-inline-diff-lines mono">
                {inlineDiff.map((ln, idx) => (
                  <div key={idx} className={`v3-inline-diff-line kind-${ln.kind}`}>
                    <span className="v3-inline-diff-txt">{ln.text}</span>
                  </div>
                ))}
              </div>
              {inlineDiffTruncated && (
                <div className="v3-tool-cap-note mono">
                  仅显示前 {MAX_INLINE_DIFF_LINES} 行变更，点击上方「复制 Diff」或右侧 Diff 面板查看完整内容
                </div>
              )}
            </div>
          ) : (
            displayedOutput && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 4 }}>
                  <button
                    type="button"
                    className={`cc-mini-btn${outputCopy.state === 'ok' ? ' is-ok' : outputCopy.state === 'fail' ? ' is-fail' : ''}`}
                    onClick={() => void outputCopy.copy(displayedOutput)}
                  >
                    {outputCopy.state === 'ok' ? (
                      <>
                        <CheckIcon size={11} /> 已复制
                      </>
                    ) : outputCopy.state === 'fail' ? (
                      <>
                        <AlertCircleIcon size={11} /> 复制失败
                      </>
                    ) : (
                      <>
                        <CopyIcon size={11} /> 复制输出
                      </>
                    )}
                  </button>
                </div>
                <pre className="v3-tool-pre mono">{displayedOutput}</pre>
              </div>
            )
          )}
          {liveStreamTruncated && !lazyDetail && (
            <div className="v3-tool-cap-note mono">
              实时输出超过 256 KiB，已自动保留最新末尾日志
            </div>
          )}
          {lazyDetail?.truncatedToCap && (
            <div className="v3-tool-cap-note mono">
              已按 256 KiB 安全上限截断（原始共 {formatByteSize(lazyDetail.totalByteSize)}）
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SemanticToolGroup({
  block,
  taskId,
  ws,
  isRunning,
  isLiveTrailing = false,
  onOpenFilePath,
  onToggleExpand,
  forceExpand = false,
}: {
  block: Extract<TimelineBlock, { type: 'tool_group' }>;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  isLiveTrailing?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onToggleExpand?: () => void;
  forceExpand?: boolean;
}) {
  const [open, setOpen] = useState(block.hasError);
  const isOpen = forceExpand || open;
  const phaseHeadline = block.phaseTitle
    ? isLiveTrailing && isRunning
      ? block.phaseTitle
      : block.phaseCompletedTitle || block.phaseTitle
    : null;
  const naturalSentence = useMemo(
    () => buildNaturalToolGroupSentence(block.items, { live: isLiveTrailing }),
    [block.items, isLiveTrailing],
  );
  const primaryCategory = useMemo(() => {
    const c = block.categoryCounts;
    if (c.command) return 'command';
    if (c.edit || c.write) return 'edit';
    if (c.read) return 'read';
    if (c.search) return 'search';
    if (c.web) return 'web';
    if (c.wait) return 'wait';
    if (c.collab) return 'collab';
    return block.items[0]?.toolMeta?.category;
  }, [block.categoryCounts, block.items]);
  const groupDiffStats = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const item of block.items) {
      if (item.toolMeta?.additions) add += item.toolMeta.additions;
      if (item.toolMeta?.deletions) del += item.toolMeta.deletions;
    }
    return { add, del };
  }, [block.items]);

  return (
    <div className={`v3-tool-group ${block.hasError ? 'has-error' : ''}`}>
      <button
        type="button"
        className="v3-tool-group-head"
        onClick={() => {
          onToggleExpand?.();
          setOpen((v) => !v);
        }}
        aria-expanded={isOpen}
      >
        <ToolCategoryIcon kind="tool" category={primaryCategory} />
        <span className="v3-tool-group-title">{phaseHeadline || naturalSentence}</span>
        {!phaseHeadline && <span className="v3-tool-group-count">· {block.items.length} 步</span>}
        <ChevronRightIcon size={12} className={`v3-chev-svg v3-group-chev ${isOpen ? 'open' : ''}`} />
        <span className="v3-tool-group-right">
          {(groupDiffStats.add > 0 || groupDiffStats.del > 0) && (
            <span className="v3-diff-stat mono">
              {groupDiffStats.add > 0 && <span className="add">+{groupDiffStats.add}</span>}
              {groupDiffStats.del > 0 && <span className="del">−{groupDiffStats.del}</span>}
            </span>
          )}
          {block.hasError && (
            <span className="v3-tool-err-tag">{block.errorCount} 项失败</span>
          )}
        </span>
      </button>

      {isOpen && (
        <div className="v3-tool-group-list v3-tool-rail">
          {block.items.map((item) => (
            <ToolStepRow
              key={item.id}
              item={item}
              taskId={taskId}
              ws={ws}
              isRunning={isRunning}
              onOpenFilePath={onOpenFilePath}
              onToggleExpand={onToggleExpand}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface SyntheticTurnFileChange {
  filePath: string;
  additions: number;
  deletions: number;
}

export type TimelineRenderUnit =
  | {
      kind: 'block';
      id: string;
      block: TimelineBlock;
      deferFooter?: boolean;
      sourceBlockIds: string[];
    }
  | {
      kind: 'work_span';
      id: string;
      items: TimelineToolEntry[];
      resolvedApprovals: Array<Extract<TimelineBlock, { type: 'approval' }>>;
      todos?: ToolTodoItem[];
      phaseTitle?: string;
      phaseCompletedTitle?: string;
      startTimestamp?: string;
      endTimestamp?: string;
      durationLabel: string | null;
      errorCount: number;
      hasError: boolean;
      sourceBlockIds: string[];
    }
  | {
      kind: 'synthetic_changes';
      id: string;
      files: SyntheticTurnFileChange[];
      totalAdditions: number;
      totalDeletions: number;
      sourceBlockIds: string[];
    }
  | {
      kind: 'turn_footer';
      id: string;
      assistantBlock: Extract<TimelineBlock, { type: 'message' }>;
      sourceBlockIds: string[];
    };

function isInternalScratchArtifactPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    norm.includes('/.gemini/antigravity/brain/') ||
    norm.includes('/.gemini/antigravity-cli/brain/') ||
    norm.includes('/.agents/task/')
  );
}

function isProcessBlockForWorkSpan(b: TimelineBlock): boolean {
  return b.type === 'tool_single' || b.type === 'tool_group' || b.type === 'todo';
}

function getBlockEarliestTimestamp(b: TimelineBlock): string | undefined {
  if (b.type === 'tool_single') return b.item.timestamp;
  if (b.type === 'tool_group') {
    for (const it of b.items) {
      if (it.timestamp) return it.timestamp;
    }
    return undefined;
  }
  if (b.type === 'approval') return b.approval.requestedAt || b.timestamp;
  return 'timestamp' in b ? b.timestamp : undefined;
}

function getBlockLatestTimestamp(b: TimelineBlock): string | undefined {
  if (b.type === 'tool_single') return b.item.endTimestamp || b.item.timestamp;
  if (b.type === 'tool_group') {
    for (let i = b.items.length - 1; i >= 0; i--) {
      const it = b.items[i]!;
      if (it.endTimestamp || it.timestamp) return it.endTimestamp || it.timestamp;
    }
    return undefined;
  }
  if (b.type === 'approval') return b.approval.resolvedAt || b.approval.requestedAt || b.timestamp;
  return 'timestamp' in b ? b.timestamp : undefined;
}

function pickBoundedDuration(startTs?: string, endTs?: string): string | null {
  if (!startTs || !endTs) return null;
  const s = Date.parse(startTs);
  const e = Date.parse(endTs);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  // Guard against multi-day clock skew or stale anchor gaps > 12h
  if (e - s > 12 * 3600 * 1000) return null;
  return formatDurationBetween(startTs, endTs);
}

/**
 * Pure presentation-layer grouping that collapses contiguous `reasoning + tool + todo`
 * process stretches between dialogue messages into a single quiet Antigravity/Codex-style `WorkSpanGroup`
 * (`已工作 Xm ›  ◔ 2/3 步`), preserves resolved approval & question receipts as visible 1-line rows,
 * synthesizes a turn-end file-change summary bar for external sessions without Git checkpoints,
 * and defers the turn action footer to the true end of the turn when tools trail an interim status message.
 */
export function groupTimelineRenderUnits(
  visibleBlocks: ReadonlyArray<TimelineBlock>,
): TimelineRenderUnit[] {
  const units: TimelineRenderUnit[] = [];
  let turnStart = 0;

  while (turnStart < visibleBlocks.length) {
    let turnEnd = turnStart + 1;
    while (turnEnd < visibleBlocks.length) {
      const b = visibleBlocks[turnEnd]!;
      if (b.type === 'message' && b.role === 'user') break;
      turnEnd++;
    }

    const slice = visibleBlocks.slice(turnStart, turnEnd);
    const turnUserMsg = slice.find(
      (b): b is Extract<TimelineBlock, { type: 'message' }> =>
        b.type === 'message' && b.role === 'user',
    );
    const turnHasNativeRollup = slice.some((b) => b.type === 'turn_rollup');

    // Collect edited/written workspace files across the turn for synthetic change rollup
    const editedFilesMap = new Map<string, { additions: number; deletions: number }>();
    const collectEditedItem = (it: TimelineToolEntry) => {
      if (it.kind !== 'tool' || !it.toolMeta) return;
      const cat = (it.toolMeta.category || '').toLowerCase();
      if (cat !== 'edit' && cat !== 'write') return;
      const fp = it.toolMeta.filePath?.trim();
      if (!fp || isInternalScratchArtifactPath(fp)) return;
      const key = fp.replace(/\\/g, '/');
      const prev = editedFilesMap.get(key) ?? { additions: 0, deletions: 0 };
      editedFilesMap.set(key, {
        additions: prev.additions + (typeof it.toolMeta.additions === 'number' ? it.toolMeta.additions : 0),
        deletions: prev.deletions + (typeof it.toolMeta.deletions === 'number' ? it.toolMeta.deletions : 0),
      });
    };
    for (const b of slice) {
      if (b.type === 'tool_single') collectEditedItem(b.item);
      else if (b.type === 'tool_group') {
        for (const it of b.items) collectEditedItem(it);
      }
    }

    const hasSyntheticChanges = !turnHasNativeRollup && editedFilesMap.size > 0;

    let lastAsstIdx = -1;
    for (let i = slice.length - 1; i >= 0; i--) {
      const b = slice[i]!;
      if (b.type === 'message' && b.role === 'assistant') {
        lastAsstIdx = i;
        break;
      }
    }
    const lastAsstBlock =
      lastAsstIdx >= 0 ? (slice[lastAsstIdx] as Extract<TimelineBlock, { type: 'message' }>) : null;
    const hasTrailingWorkOrRollup =
      lastAsstIdx >= 0 &&
      (hasSyntheticChanges ||
        slice
          .slice(lastAsstIdx + 1)
          .some(
            (b) =>
              isProcessBlockForWorkSpan(b) ||
              b.type === 'turn_rollup' ||
              (b.type === 'approval' && b.approval.status !== 'pending'),
          ));

    // Compute latest timestamp in the entire turn for deferred turn footer duration
    let latestTurnTs: string | undefined;
    for (let i = slice.length - 1; i >= 0; i--) {
      const candidate = getBlockLatestTimestamp(slice[i]!);
      if (candidate) {
        latestTurnTs = candidate;
        break;
      }
    }

    let i = 0;
    let lastAnchorTs: string | undefined = turnUserMsg?.timestamp;
    while (i < slice.length) {
      const cur = slice[i]!;
      if (!isProcessBlockForWorkSpan(cur)) {
        const isLastAsst = i === lastAsstIdx;
        units.push({
          kind: 'block',
          id: cur.id,
          block: cur,
          deferFooter: isLastAsst && hasTrailingWorkOrRollup,
          sourceBlockIds: [cur.id],
        });
        const anchorCand = getBlockLatestTimestamp(cur);
        if (anchorCand) lastAnchorTs = anchorCand;
        i++;
        continue;
      }

      // Collect contiguous process run
      const runStart = i;
      while (i < slice.length && isProcessBlockForWorkSpan(slice[i]!)) {
        i++;
      }
      const run = slice.slice(runStart, i);
      const nextBlock = i < slice.length ? slice[i] : undefined;
      const nextMsgTs =
        nextBlock && nextBlock.type === 'message' && nextBlock.role === 'assistant'
          ? nextBlock.timestamp
          : undefined;

      // Single standalone reasoning or standalone todo with zero tools stays its native lightweight row/card
      if (
        run.length === 1 &&
        ((run[0]!.type === 'tool_single' && run[0]!.item.kind === 'reasoning') ||
          run[0]!.type === 'todo')
      ) {
        const single = run[0]!;
        units.push({
          kind: 'block',
          id: single.id,
          block: single,
          sourceBlockIds: [single.id],
        });
        const endCand = getBlockLatestTimestamp(single);
        if (endCand) lastAnchorTs = endCand;
        continue;
      }

      const items: TimelineToolEntry[] = [];
      const resolvedApprovals: Array<Extract<TimelineBlock, { type: 'approval' }>> = [];
      let todos: ToolTodoItem[] | undefined;
      let phaseTitle: string | undefined;
      let phaseCompletedTitle: string | undefined;
      let errorCount = 0;
      let firstRunTs: string | undefined;
      let lastRunTs: string | undefined;

      for (const b of run) {
        const bStart = getBlockEarliestTimestamp(b);
        const bEnd = getBlockLatestTimestamp(b);
        if (!firstRunTs && bStart) firstRunTs = bStart;
        if (bEnd) lastRunTs = bEnd;

        if (b.type === 'tool_single') {
          items.push(b.item);
          if (b.item.isError) errorCount++;
        } else if (b.type === 'tool_group') {
          for (const it of b.items) {
            items.push(it);
            if (it.isError) errorCount++;
          }
          if (b.phaseTitle) phaseTitle = b.phaseTitle;
          if (b.phaseCompletedTitle) phaseCompletedTitle = b.phaseCompletedTitle;
        } else if (b.type === 'todo') {
          todos = b.todos;
        } else if (b.type === 'approval') {
          resolvedApprovals.push(b);
        }
      }

      const spanStartTs = lastAnchorTs || firstRunTs;
      const spanEndTs = nextMsgTs || lastRunTs || firstRunTs;
      const durationLabel =
        pickBoundedDuration(spanStartTs, spanEndTs) ??
        pickBoundedDuration(firstRunTs, lastRunTs);

      units.push({
        kind: 'work_span',
        id: `ws-${run[0]!.id}`,
        items,
        resolvedApprovals,
        ...(todos ? { todos } : {}),
        ...(phaseTitle ? { phaseTitle } : {}),
        ...(phaseCompletedTitle ? { phaseCompletedTitle } : {}),
        startTimestamp: spanStartTs,
        endTimestamp: spanEndTs,
        durationLabel,
        errorCount,
        hasError: errorCount > 0,
        sourceBlockIds: run.map((b) => b.id),
      });

      if (lastRunTs) lastAnchorTs = lastRunTs;
    }

    if (hasSyntheticChanges) {
      const files: SyntheticTurnFileChange[] = [];
      let totalAdditions = 0;
      let totalDeletions = 0;
      for (const [filePath, stat] of editedFilesMap.entries()) {
        files.push({ filePath, additions: stat.additions, deletions: stat.deletions });
        totalAdditions += stat.additions;
        totalDeletions += stat.deletions;
      }
      const turnAnchorId = turnUserMsg?.id || lastAsstBlock?.id || slice[0]?.id || String(turnStart);
      units.push({
        kind: 'synthetic_changes',
        id: `syn-chg-${turnAnchorId}`,
        files,
        totalAdditions,
        totalDeletions,
        sourceBlockIds: [],
      });
    }

    if (hasTrailingWorkOrRollup && lastAsstBlock && lastAsstBlock.phase !== 'commentary') {
      const effectiveDur =
        pickBoundedDuration(turnUserMsg?.timestamp, latestTurnTs) || lastAsstBlock.turnDuration;
      units.push({
        kind: 'turn_footer',
        id: `turn-foot-${lastAsstBlock.id}`,
        assistantBlock: {
          ...lastAsstBlock,
          ...(effectiveDur ? { turnDuration: effectiveDur } : {}),
        },
        sourceBlockIds: [],
      });
    }

    turnStart = turnEnd;
  }

  return units;
}

function StepProgressRingIcon({ done, total }: { done: number; total: number }) {
  if (total > 0 && done >= total) {
    return <CheckIcon size={12} className="v3-work-span-step-done-icon" />;
  }
  const r = 5;
  const circ = 2 * Math.PI * r;
  const ratio = total > 0 ? Math.max(0.08, Math.min(1, done / total)) : 0.15;
  const dash = `${(circ * ratio).toFixed(2)} ${circ.toFixed(2)}`;
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true" className="v3-work-span-ring">
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.8" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeDasharray={dash}
        strokeLinecap="round"
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

function WorkSpanGroup({
  unit,
  taskId,
  ws,
  isRunning,
  isLiveTrailing = false,
  onOpenFilePath,
  onToggleExpand,
  forceExpand = false,
}: {
  unit: Extract<TimelineRenderUnit, { kind: 'work_span' }>;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  isLiveTrailing?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onToggleExpand?: () => void;
  forceExpand?: boolean;
}) {
  const [open, setOpen] = useState(unit.hasError);
  const isOpen = forceExpand || open;

  const toolItems = useMemo(
    () => unit.items.filter((it) => it.kind === 'tool'),
    [unit.items],
  );
  const nonWaitTools = useMemo(
    () => toolItems.filter((it) => (it.toolMeta?.category || 'other') !== 'wait'),
    [toolItems],
  );
  const fallbackSentence = useMemo(() => {
    const candidates = nonWaitTools.length > 0 ? nonWaitTools : toolItems;
    if (candidates.length === 0) {
      return isLiveTrailing && isRunning ? '正在思考' : '已思考';
    }
    return buildNaturalToolGroupSentence(candidates, { live: isLiveTrailing && Boolean(isRunning) });
  }, [nonWaitTools, toolItems, isLiveTrailing, isRunning]);

  const primaryLabel = useMemo(() => {
    if (isLiveTrailing && isRunning) {
      if (unit.phaseTitle) return unit.phaseTitle;
      return unit.durationLabel ? `正在执行 · ${unit.durationLabel}` : '正在执行';
    }
    if (unit.durationLabel) {
      return `已工作 ${unit.durationLabel}`;
    }
    if (unit.phaseCompletedTitle || unit.phaseTitle) {
      return unit.phaseCompletedTitle || unit.phaseTitle!;
    }
    return fallbackSentence;
  }, [isLiveTrailing, isRunning, unit.phaseTitle, unit.phaseCompletedTitle, unit.durationLabel, fallbackSentence]);

  const todoProgress = useMemo(() => {
    if (!unit.todos || unit.todos.length === 0) return null;
    const total = unit.todos.length;
    const done = unit.todos.filter((t) => t.status === 'completed').length;
    return { done, total };
  }, [unit.todos]);

  return (
    <div className={`v3-work-span ${unit.hasError ? 'has-error' : ''} ${isOpen ? 'is-open' : ''}`}>
      <button
        type="button"
        className="v3-work-span-head"
        onClick={() => {
          onToggleExpand?.();
          setOpen((v) => !v);
        }}
        aria-expanded={isOpen}
      >
        <span className="v3-work-span-label">{primaryLabel}</span>
        <ChevronRightIcon size={12} className={`v3-chev-svg v3-work-span-chev ${isOpen ? 'open' : ''}`} />
        {todoProgress && (
          <span
            className={`v3-work-span-steps mono ${todoProgress.done >= todoProgress.total ? 'is-done' : ''}`}
            title={`步骤进度：已完成 ${todoProgress.done} / ${todoProgress.total}`}
          >
            <StepProgressRingIcon done={todoProgress.done} total={todoProgress.total} />
            <span>
              {todoProgress.done}/{todoProgress.total} 步
            </span>
          </span>
        )}
        {unit.hasError && (
          <span className="v3-tool-err-tag">{unit.errorCount} 项失败</span>
        )}
      </button>

      {isOpen && (
        <div className="v3-work-span-body v3-tool-rail">
          {unit.todos && unit.todos.length > 0 && <TodoCard todos={unit.todos} />}
          {unit.items.map((item) => (
            <ToolStepRow
              key={item.id}
              item={item}
              taskId={taskId}
              ws={ws}
              isRunning={isRunning}
              onOpenFilePath={onOpenFilePath}
              onToggleExpand={onToggleExpand}
            />
          ))}
          {unit.resolvedApprovals.map((apBlock) => (
            <ResolvedApprovalReceipt
              key={apBlock.id}
              approval={apBlock.approval}
              onOpenFilePath={onOpenFilePath}
              onToggleExpand={onToggleExpand}
              forceExpand={forceExpand}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SyntheticTurnChangesCard({
  unit,
  onOpenFilePath,
  onToggleExpand,
}: {
  unit: Extract<TimelineRenderUnit, { kind: 'synthetic_changes' }>;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onToggleExpand?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="v3-turn-changes-card">
      <div className="v3-turn-changes-head">
        <button
          type="button"
          className="v3-turn-changes-toggle"
          onClick={() => {
            onToggleExpand?.();
            setOpen((v) => !v);
          }}
          aria-expanded={open}
        >
          <span className="v3-turn-changes-count">{unit.files.length} 个文件已变更</span>
          {(unit.totalAdditions > 0 || unit.totalDeletions > 0) && (
            <span className="v3-diff-stat mono">
              {unit.totalAdditions > 0 && <span className="add">+{unit.totalAdditions}</span>}
              {unit.totalDeletions > 0 && <span className="del">−{unit.totalDeletions}</span>}
            </span>
          )}
          <ChevronRightIcon size={12} className={`v3-chev-svg ${open ? 'open' : ''}`} />
        </button>
        <button
          type="button"
          className="cc-mini-btn v3-turn-changes-review-btn"
          onClick={() => {
            if (unit.files.length === 1) {
              onOpenFilePath(unit.files[0]!.filePath);
            } else {
              onToggleExpand?.();
              setOpen((v) => !v);
            }
          }}
        >
          <FileCodeIcon size={12} />
          <span>查看变更</span>
        </button>
      </div>
      {open && (
        <div className="v3-turn-changes-list">
          {unit.files.map((f) => {
            const clean = f.filePath.replace(/\\/g, '/');
            const base = clean.split('/').pop() || clean;
            return (
              <button
                key={f.filePath}
                type="button"
                className="v3-turn-changes-file mono"
                title={f.filePath}
                onClick={() => onOpenFilePath(f.filePath)}
              >
                <span className="v3-turn-changes-file-name">{base}</span>
                <span className="v3-turn-changes-file-path">{clean}</span>
                {(f.additions > 0 || f.deletions > 0) && (
                  <span className="v3-diff-stat">
                    {f.additions > 0 && <span className="add">+{f.additions}</span>}
                    {f.deletions > 0 && <span className="del">−{f.deletions}</span>}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ResolvedApprovalReceipt({
  approval,
  onOpenFilePath,
  onToggleExpand,
  forceExpand = false,
}: {
  approval: TaskDetailResponse['approvals'][number];
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onToggleExpand?: () => void;
  forceExpand?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isOpen = forceExpand || open;
  const apQuestions = useMemo(
    () => extractQuestionsFromApproval(approval.rawInputJson),
    [approval.rawInputJson],
  );
  const resolution = useMemo(
    () =>
      classifyApprovalResolution({
        status: approval.status,
        decisionNote: approval.decisionNote,
        category: approval.category,
      }),
    [approval.status, approval.decisionNote, approval.category],
  );

  if (apQuestions && apQuestions.length > 0) {
    return (
      <QuestionCard
        questions={apQuestions}
        interactive={false}
        resolvedStatus={approval.status}
        stepped={apQuestions.length > 1}
        resolvedNote={approval.decisionNote}
        forceExpand={forceExpand}
        onOpenFilePath={onOpenFilePath}
      />
    );
  }

  const dayTime = formatDayAwareTime(approval.resolvedAt || approval.requestedAt);
  const hasDetail = Boolean(approval.commandText || approval.filePath || resolution.displayNote);

  return (
    <div className={`v3-approval-receipt ${resolution.surfaceStateClass}`}>
      <button
        type="button"
        className="v3-approval-receipt-head"
        disabled={!hasDetail}
        onClick={() => {
          if (!hasDetail) return;
          onToggleExpand?.();
          setOpen((v) => !v);
        }}
        aria-expanded={isOpen}
      >
        {hasDetail ? (
          <ChevronRightIcon size={12} className={`v3-chev-svg ${isOpen ? 'open' : ''}`} />
        ) : (
          <span className="v3-tool-chev">·</span>
        )}
        <span className={`v3-approval-receipt-status ${resolution.receiptTone}`}>
          {resolution.approvalLabel}
        </span>
        <span className="v3-approval-receipt-title">{approval.title}</span>
        {dayTime && (
          <span className="v3-msg-time mono" title={dayTime.full}>
            {dayTime.short}
          </span>
        )}
      </button>
      {isOpen && hasDetail && (
        <div className="v3-approval-receipt-body">
          {(approval.commandText || approval.filePath) && (
            <pre className="v3-tool-pre mono">{approval.commandText || approval.filePath}</pre>
          )}
          {resolution.displayNote && (
            <div className="v3-approval-receipt-note">备注：{resolution.displayNote}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function isSupervisorWakeText(text: string): boolean {
  return /^\s*\[SUPERVISOR_WAKE\]/i.test(text);
}

export function isGoalContinueText(text: string): boolean {
  return /^\s*\[GOAL_CONTINUE\b/i.test(text);
}

function summarizeGoalContinue(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? '';
  return firstLine.replace(/^\[GOAL_CONTINUE[^\]]*\]\s*/i, '').trim() || '目标模式自动续跑';
}

export function classifySystemFoldedUserBlock(
  text: string,
): { tagLabel: string; summary: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (isGoalContinueText(trimmed) || /^\s*\[GOAL_MODE_CONTRACT\b/i.test(trimmed)) {
    return {
      tagLabel: '🎯 目标自治续跑',
      summary: summarizeGoalContinue(trimmed),
    };
  }
  if (isSupervisorWakeText(trimmed)) {
    return {
      tagLabel: '督导巡检唤醒',
      summary: summarizeSupervisorWake(trimmed),
    };
  }
  if (/^\s*\[SUBTASK_(?:EVENT|RESULT)\]/i.test(trimmed)) {
    const titles = Array.from(trimmed.matchAll(/\btitle="([^"]+)"/g)).map((m) => m[1]!.trim());
    const statusMatch = trimmed.match(/\bstatus=([a-z0-9_-]+)/i);
    const statusLabel = statusMatch?.[1] === 'failed' ? '执行失败' : '已完成';
    if (titles.length > 1) {
      return {
        tagLabel: '子任务完工回执',
        summary: `${titles.length} 个子任务状态更新（${titles[0]} 等）`,
      };
    }
    if (titles.length === 1) {
      return {
        tagLabel: '子任务完工回执',
        summary: `「${titles[0]}」${statusLabel}`,
      };
    }
    const cleanFirst = trimmed
      .replace(/^\s*\[SUBTASK_(?:EVENT|RESULT)\]\s*/i, '')
      .split(/\r?\n/)[0]
      ?.trim();
    return {
      tagLabel: '子任务完工回执',
      summary: cleanFirst ? (cleanFirst.length > 72 ? `${cleanFirst.slice(0, 72)}…` : cleanFirst) : '子任务状态已回传',
    };
  }
  if (/^\s*\[PLAN_APPROVED\]/i.test(trimmed)) {
    const line = trimmed.replace(/^\s*\[PLAN_APPROVED\]\s*/i, '').split(/\r?\n/)[0]?.trim();
    return {
      tagLabel: '执行计划已确认',
      summary: line ? (line.length > 72 ? `${line.slice(0, 72)}…` : line) : '已确认计划并派发子任务',
    };
  }
  if (/^\s*\[SUPERVISOR_REQUEST_CHANGES\]/i.test(trimmed)) {
    const line = trimmed.replace(/^\s*\[SUPERVISOR_REQUEST_CHANGES\]\s*/i, '').split(/\r?\n/).find((l) => l.trim())?.trim();
    return {
      tagLabel: '督导纠偏建议',
      summary: line ? (line.length > 72 ? `${line.slice(0, 72)}…` : line) : '查看督导纠偏详情',
    };
  }
  if (
    /^\s*(?:\[(?:TEAM_ORCHESTRATOR|WORKFLOW_[A-Z0-9_]+|系统自动续接|云端|人工确认回执)|【(?:CC-AGENT 定时|CC-AGENT 自优化管家|通用项目自优化|6\s*角色多\s*Agent\s*自优化|6\s*角色大问题并行修复|全仓深度广度扫描|防技能误触发约束|云端全局定时|云端防停守护|人工确认回执)|<SYSTEM_MESSAGE>)/i.test(
      trimmed,
    )
  ) {
    const line = trimmed
      .replace(/^\s*(?:\[[^\]]+\]|【[^】]+】|<SYSTEM_MESSAGE>)\s*/i, '')
      .split(/\r?\n/)
      .find((l) => l.trim())
      ?.trim();
    return {
      tagLabel: '系统自动调度',
      summary: line ? (line.length > 72 ? `${line.slice(0, 72)}…` : line) : '系统后台触发指令',
    };
  }
  return null;
}

const CROSS_SESSION_ENVELOPE_HEAD_RE =
  /^\[(?:CROSS_SESSION_MESSAGE|ACCEPTANCE_REQUEST|ACCEPTANCE_CHANGES_REQUESTED|ACCEPTANCE_APPROVED_AND_DISPOSED)\b[^\]]*\]\s*$/i;

export function hasCrossSessionEnvelopeHeader(rawText: string): boolean {
  const firstLine = (rawText ?? '').trimStart().split(/\r?\n/, 1)[0]?.trim() ?? '';
  return CROSS_SESSION_ENVELOPE_HEAD_RE.test(firstLine);
}

export function unwrapCrossSessionDisplayBody(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/);
  let idx = 0;
  if (CROSS_SESSION_ENVELOPE_HEAD_RE.test(lines[0]!.trim())) {
    idx++;
    while (idx < lines.length) {
      const ln = lines[idx]!.trim();
      if (
        ln.startsWith('- **发件会话**:') ||
        ln.startsWith('- **发件分支 / 目录**:') ||
        ln.startsWith('- **发件会话当前变更**:') ||
        ln.startsWith('- **回信方式**:')
      ) {
        idx++;
        continue;
      }
      if (ln === '') {
        idx++;
        break;
      }
      break;
    }
  }
  let rest = lines.slice(idx).join('\n').trim();
  // Strip verbose MCP acceptance protocol instructions appended to `[ACCEPTANCE_REQUEST]` & `[ACCEPTANCE_CHANGES_REQUESTED]`
  const sopIdx = rest.indexOf('## 你的验收与处置操作规程');
  if (sopIdx > 0) {
    rest = rest.slice(0, sopIdx).trim();
  }
  rest = rest
    .replace(
      /\n+请逐项修复上述问题并在本地运行测试验证。修复完成并结束本回合后[\s\S]*?request_task_acceptance[\s\S]*$/,
      '',
    )
    .trim();
  return rest || trimmed;
}

export function extractEmbeddedCodexImageTags(rawText: string): {
  cleanText: string;
  imagePaths: string[];
} {
  if (!rawText || !/<image\b/i.test(rawText)) {
    return { cleanText: rawText, imagePaths: [] };
  }
  const imagePaths: string[] = [];
  const seen = new Set<string>();
  const withExtracted = rawText.replace(
    /<image\b([^>]*)>[\s\S]*?<\/image>|<image\b([^>]*)\/?>/gi,
    (_full, attrs1?: string, attrs2?: string) => {
      const attrs = attrs1 ?? attrs2 ?? '';
      const pathMatch = attrs.match(/\bpath=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      const p = (pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3] ?? '').trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        imagePaths.push(p);
      }
      return ' ';
    },
  );
  const cleanText = withExtracted
    .replace(/<\/image>/gi, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { cleanText, imagePaths };
}

function summarizeSupervisorWake(text: string): string {
  const noteMatch = text.match(/\bnote="([^"]+)"/);
  if (noteMatch?.[1]) return noteMatch[1];
  const reasonMatch = text.match(/\breason=([a-z0-9_-]+)/i);
  if (reasonMatch?.[1]) {
    const map: Record<string, string> = {
      periodic: '定时巡检：检测到新事件进展',
      stall: '卡住巡检：长时间无新进展',
      manual: '手动触发督导巡检',
      milestone: '阶段检查点巡检',
    };
    return map[reasonMatch[1].toLowerCase()] ?? `触发原因：${reasonMatch[1]}`;
  }
  return '查看督导巡检详情';
}

function DelegatedUserBlock({
  blockId,
  text,
  tagLabel = '主控委托任务',
  customSummary,
  forceExpand,
  onOpenFilePath,
  onZoomImage,
  resolveLocalImageUrl,
  onRunCommandInTerminal,
  onToggleExpand,
}: {
  blockId: string;
  text: string;
  tagLabel?: string;
  customSummary?: string;
  forceExpand: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string, filePath?: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
  onRunCommandInTerminal?: (command: string) => void;
  onToggleExpand?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isOpen = forceExpand || open;

  const summaryLine = useMemo(() => {
    if (customSummary) return customSummary;
    const cleaned = text
      .replace(/^\s*>\s*\*\*主控委托任务\*\*[^\n]*\n?/m, '')
      .split(/\r?\n/)
      .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
      .find(Boolean);
    if (!cleaned) return '查看主控委托详情';
    return cleaned.length > 72 ? `${cleaned.slice(0, 72)}…` : cleaned;
  }, [customSummary, text]);

  return (
    <div className="v3-delegated-fold" data-block-id={blockId}>
      <button
        type="button"
        className="v3-delegated-fold-head"
        aria-expanded={isOpen}
        onClick={() => {
          onToggleExpand?.();
          setOpen((v) => !v);
        }}
      >
        <LayersIcon size={13} className="v3-tool-icon" />
        <span className="v3-delegated-fold-tag">{tagLabel}</span>
        <span className="v3-delegated-fold-summary">{summaryLine}</span>
        <ChevronRightIcon size={12} className={`v3-chev-svg ${isOpen ? 'open' : ''}`} />
      </button>
      {isOpen && (
        <div className="v3-delegated-fold-body" data-msg-body={blockId}>
          <MarkdownContent
            text={text}
            onOpenFilePath={onOpenFilePath}
            onZoomImage={onZoomImage}
            resolveLocalImageUrl={resolveLocalImageUrl}
            onRunCommandInTerminal={onRunCommandInTerminal}
          />
        </div>
      )}
    </div>
  );
}

function CollapsibleCommentaryBody({
  blockId,
  text,
  forceExpand,
  onOpenFilePath,
  onZoomImage,
  resolveLocalImageUrl,
  onRunCommandInTerminal,
  onToggleExpand,
}: {
  blockId: string;
  text: string;
  forceExpand: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string, filePath?: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
  onRunCommandInTerminal?: (command: string) => void;
  onToggleExpand?: () => void;
}) {
  const lineCount = text.split('\n').length;
  const shouldFold = text.length > 260 || lineCount > 4;
  const [expanded, setExpanded] = useState(false);
  const isCollapsed = shouldFold && !expanded && !forceExpand;

  return (
    <div className="v3-commentary-body-wrap">
      <div
        data-msg-body={blockId}
        className={isCollapsed ? 'v3-commentary-collapsed' : undefined}
      >
        <MarkdownContent
          text={text}
          onOpenFilePath={onOpenFilePath}
          onZoomImage={onZoomImage}
          resolveLocalImageUrl={resolveLocalImageUrl}
          onRunCommandInTerminal={onRunCommandInTerminal}
        />
      </div>
      {shouldFold && !forceExpand && (
        <div className="v3-commentary-fold-bar">
          <button
            type="button"
            className="cc-mini-btn"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand?.();
              setExpanded((v) => !v);
            }}
          >
            {expanded ? '收起过程说明' : '展开过程说明'}
          </button>
        </div>
      )}
    </div>
  );
}

function CollapsibleUserBody({
  blockId,
  text,
  forceExpand,
  onOpenFilePath,
  onZoomImage,
  resolveLocalImageUrl,
  onRunCommandInTerminal,
  onToggleExpand,
}: {
  blockId: string;
  text: string;
  forceExpand: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string, filePath?: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
  onRunCommandInTerminal?: (command: string) => void;
  onToggleExpand?: () => void;
}) {
  const lineCount = text.split('\n').length;
  const shouldFold = text.length > 1200 || lineCount > 18;
  const [expanded, setExpanded] = useState(false);
  const isCollapsed = shouldFold && !expanded && !forceExpand;

  return (
    <div className="v3-user-body-wrap">
      <div
        data-msg-body={blockId}
        className={isCollapsed ? 'v3-user-body-collapsed' : undefined}
      >
        <MarkdownContent
          text={text}
          onOpenFilePath={onOpenFilePath}
          onZoomImage={onZoomImage}
          resolveLocalImageUrl={resolveLocalImageUrl}
          onRunCommandInTerminal={onRunCommandInTerminal}
        />
      </div>
      {shouldFold && !forceExpand && (
        <div className="v3-user-fold-bar">
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => {
              onToggleExpand?.();
              setExpanded((v) => !v);
            }}
          >
            {expanded
              ? '收起'
              : lineCount <= 2
                ? `展开全文 (${text.length} 字)`
                : `展开全文 (${lineCount} 行)`}
          </button>
        </div>
      )}
    </div>
  );
}

const LOAD_MORE_TOP_THRESHOLD_PX = 160;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const HISTORY_LOADING_DELAY_MS = 150;

export interface ConversationTimelineProps {
  blocks: TimelineBlock[];
  turnIndex?: TaskDetailResponse['turnIndex'];
  viewMode: TimelineViewMode;
  threadKey?: string;
  positions?: Map<string, TimelinePosition>;
  taskId?: string | null;
  taskMode?: WorktreeMode;
  checkpoints?: ThreadCheckpointItem[];
  harness: HarnessKind;
  isRunning?: boolean;
  liveTps?: ModelTpsSnapshot | null;
  sessionTps?: ModelTpsSnapshot | null;
  ws?: CloudWSClient | null;
  emptyText: string;
  loading?: boolean;
  loadingText?: string;
  hasMoreHistory?: boolean;
  loadingMoreHistory?: boolean;
  historyError?: string | null;
  historyTruncatedByHost?: boolean;
  hasLoadedOlderHistory?: boolean;
  onLoadMoreHistory?: () => Promise<boolean | void> | void;
  onLoadHistoryGap?: (key: string) => Promise<boolean>;
  onRefreshHistory?: () => void;
  onDecideApproval?: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onRefreshApproval?: (id: string, taskId: string) => Promise<void>;
  onAllowAndUpgradeFullAuto?: (approval: ApprovalItem) => Promise<void>;
  canUpgradeToFullAuto?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onSelectThread?: (taskId: string) => void;
  onOpenTurnDiff?: (turnSeq: number) => void;
  onZoomImage: (src: string, alt?: string, filePath?: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
  onQuoteText?: (snippet: string, blockId?: string) => void;
  onReplyMessage?: (blockId: string, text: string) => void;
  onRewindAndEdit?: (
    turnSeq: number,
    restoreFiles: boolean,
    restoreDraft: { text: string; chips?: ComposerChipItem[] },
  ) => Promise<void>;
  onForkFromEvent?: (eventId: string) => Promise<void>;
  onSendDirect?: (text: string) => Promise<void>;
  onRetryLastTurn?: (failedBlock?: Extract<TimelineBlock, { type: 'error' }>) => Promise<void>;
  onRequestModelSwitch?: (
    failedBlock?: Extract<TimelineBlock, { type: 'error' }>,
    anchorEl?: HTMLButtonElement | null,
  ) => void;
  quickFallback?: ErrorQuickFallbackOption | null;
  resolveQuickFallback?: (
    failedBlock: Extract<TimelineBlock, { type: 'error' }>,
  ) => ErrorQuickFallbackOption | null;
  switchingErrorBlockId?: string | null;
  recoveryStatusByBlockId?: Readonly<Record<string, string>>;
  onRunCommandInTerminal?: (command: string) => void;
  onJumpToBlock?: (blockId: string) => void;
  activeDockedQuestionBlockId?: string | null;
  /** Question blocks the user explicitly skipped from the docked tray; rendered as skipped receipts. */
  skippedQuestionBlockIds?: readonly string[];
  onFocusDockedQuestion?: () => void;
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  feedEndRef?: RefObject<HTMLDivElement | null>;
}

function CrossSessionBanner({
  meta,
  currentTaskId,
  onSelectThread,
}: {
  meta: CrossSessionEventMeta;
  currentTaskId?: string | null;
  onSelectThread?: (taskId: string) => void;
}) {
  const roundLabel = `R${meta.roundNo}${meta.maxRounds ? `/${meta.maxRounds}` : ''}`;
  const kindTitle =
    meta.kind === 'acceptance_request'
      ? `⇄ 跨会话移交验收请求 · ${roundLabel}`
      : meta.kind === 'verdict_approved'
        ? `✓ 跨会话验收通过并完成处置 · ${roundLabel}`
        : meta.kind === 'verdict_changes_requested'
          ? `↩ 跨会话验收驳回返工 · ${roundLabel}`
          : meta.kind === 'verdict_escalated'
            ? `⚠ 跨会话验收升级裁决 · ${roundLabel}`
            : '⇄ 跨会话协作消息';

  const peerTaskId =
    meta.fromTaskId && meta.fromTaskId !== currentTaskId
      ? meta.fromTaskId
      : meta.toTaskId && meta.toTaskId !== currentTaskId
        ? meta.toTaskId
        : null;
  const peerTitle =
    peerTaskId === meta.fromTaskId
      ? meta.fromTitle || meta.fromTaskId
      : peerTaskId === meta.toTaskId
        ? meta.toTitle || meta.toTaskId
        : null;

  const disp =
    meta.disposalResult && typeof meta.disposalResult === 'object' ? meta.disposalResult : null;
  const mergedHead = typeof disp?.mergedHead === 'string' ? disp.mergedHead : null;
  const pushed = disp?.pushed === true;
  const deployed = disp?.deployed === true;
  const prUrl = typeof disp?.url === 'string' ? disp.url : null;

  const DISPOSAL_POLICY_LABELS: Record<string, string> = {
    merge_push_deploy: '合并并推送部署',
    merge_and_push: '合并并推送',
    merge: '仅合并分支',
    commit: '仅提交变更',
    create_pr: '发起 PR',
    require_human_approval: '需人工审批',
    report_only: '仅回报验收',
  };

  return (
    <div className={`v3-cross-session-banner kind-${meta.kind}`}>
      <div className="v3-cross-session-banner-main">
        <span className="v3-cross-session-kind">{kindTitle}</span>
        {meta.disposalPolicy && (
          <span className="v3-cross-session-pill" title={meta.disposalPolicy}>
            {DISPOSAL_POLICY_LABELS[meta.disposalPolicy] ?? meta.disposalPolicy}
          </span>
        )}
        {mergedHead && <span className="v3-cross-session-pill mono">merged {mergedHead}</span>}
        {pushed && <span className="v3-cross-session-pill">已推送远端</span>}
        {deployed && <span className="v3-cross-session-pill">已触发部署</span>}
        {prUrl && (
          <a
            href={prUrl}
            target="_blank"
            rel="noreferrer"
            title={prUrl}
            className="v3-cross-session-pill mono"
          >
            PR ↗
          </a>
        )}
      </div>
      {peerTaskId && onSelectThread && (
        <button
          type="button"
          className="v3-handoff-peer-link"
          title={peerTitle ?? undefined}
          onClick={() => onSelectThread(peerTaskId)}
        >
          <span>跳转至「{peerTitle}」→</span>
        </button>
      )}
    </div>
  );
}

export function ConversationTimeline({
  blocks,
  turnIndex,
  viewMode,
  threadKey = 'default',
  positions,
  taskId,
  taskMode,
  checkpoints = [],
  harness,
  isRunning = false,
  liveTps = null,
  sessionTps = null,
  ws,
  emptyText,
  loading = false,
  loadingText = '正在加载历史对话记录…',
  hasMoreHistory = false,
  loadingMoreHistory = false,
  historyError = null,
  historyTruncatedByHost = false,
  hasLoadedOlderHistory = false,
  onLoadMoreHistory,
  onLoadHistoryGap,
  onRefreshHistory,
  onDecideApproval,
  onRefreshApproval,
  onAllowAndUpgradeFullAuto,
  canUpgradeToFullAuto = true,
  onOpenFilePath,
  onSelectThread,
  onOpenTurnDiff,
  onZoomImage,
  resolveLocalImageUrl,
  onQuoteText,
  onReplyMessage,
  onRewindAndEdit,
  onForkFromEvent,
  onSendDirect,
  onRetryLastTurn,
  onRequestModelSwitch,
  quickFallback,
  resolveQuickFallback,
  switchingErrorBlockId = null,
  recoveryStatusByBlockId,
  onRunCommandInTerminal,
  onJumpToBlock,
  activeDockedQuestionBlockId = null,
  skippedQuestionBlockIds = [],
  onFocusDockedQuestion,
  findOpen: controlledFindOpen,
  onFindOpenChange,
  scrollRef: externalScrollRef,
  feedEndRef,
}: ConversationTimelineProps) {
  const [internalFindOpen, setInternalFindOpen] = useState(false);
  const findOpen = controlledFindOpen ?? internalFindOpen;
  const setFindOpen = useCallback(
    (next: boolean) => {
      if (onFindOpenChange) onFindOpenChange(next);
      else setInternalFindOpen(next);
    },
    [onFindOpenChange],
  );
  const [previewTextAtt, setPreviewTextAtt] = useState<TextPreviewTarget | null>(null);

  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = externalScrollRef ?? internalScrollRef;
  const innerRef = useRef<HTMLDivElement | null>(null);
  const suspendFollowRef = useRef(false);
  const releaseFollowRafRef = useRef<number | null>(null);
  const loadLockRef = useRef<object | null>(null);
  const [localHistoryLoad, setLocalHistoryLoad] = useState<{ threadKey: string; startedAt: number } | null>(null);
  const historyLoad = localHistoryLoad?.threadKey === threadKey
    ? localHistoryLoad
    : loadingMoreHistory ? threadKey : null;
  const [visibleHistoryLoad, setVisibleHistoryLoad] = useState<typeof historyLoad>(null);
  const historyBusy = historyLoad !== null;
  const showHistoryLoader = historyBusy && visibleHistoryLoad === historyLoad;
  const retryHistoryGapRef = useRef<string | undefined>(undefined);
  const lastLoadDoneAtRef = useRef(0);
  const hasSettledThreadRef = useRef(false);
  const prependSnapshotRef = useRef<{
    threadKey: string;
    prevScrollHeight: number;
    anchor: ReadingAnchor;
    prevFirstBlockId: string | null;
    gapKey?: string;
  } | null>(null);

  const effectiveViewMode: TimelineViewMode = findOpen ? 'showAll' : viewMode;

  const visibleBlocks = useMemo(
    () => filterTimelineBlocks(blocks, effectiveViewMode),
    [blocks, effectiveViewMode],
  );
  const renderUnits = useMemo(
    () => groupTimelineRenderUnits(visibleBlocks),
    [visibleBlocks],
  );
  const visibleBlocksRef = useRef(visibleBlocks);
  visibleBlocksRef.current = visibleBlocks;
  const skippedQuestionBlockIdSet = useMemo(
    () => new Set(skippedQuestionBlockIds),
    [skippedQuestionBlockIds],
  );

  const firstBlockId = visibleBlocks[0]?.id ?? null;
  const lastBlock = visibleBlocks[visibleBlocks.length - 1];
  const lastBlockId = lastBlock?.id ?? null;

  const meaningfulIds = useMemo(
    () =>
      visibleBlocks
        .filter(
          (b) =>
            (b.type === 'message' && b.role === 'assistant' && b.phase !== 'commentary') ||
            b.type === 'question' ||
            b.type === 'approval' ||
            b.type === 'error',
        )
        .map((b) => b.id),
    [visibleBlocks],
  );

  const { isFollowing, unreadCount, firstUnreadBlockId, detachFollow, jumpToBottom, anchorMissing } =
    useTimelineFollow({
      scrollRef,
      innerRef,
      threadKey,
      positions,
      loading,
      blockCount: visibleBlocks.length,
      firstBlockId,
      lastBlockId,
      tailTextLength: lastBlock?.type === 'message' ? lastBlock.text.length : 0,
      meaningfulIds,
      suspendFollowRef,
    });
  const isFollowingRef = useRef(isFollowing);
  isFollowingRef.current = isFollowing;

  const isMobileTouch = useIsMobileTouch();
  const [tappedActionBlockId, setTappedActionBlockId] = useState<string | null>(null);

  const handleToggleMobileMessageActions = useCallback(
    (blockId: string, target: EventTarget | null) => {
      if (!isMobileTouch) return;
      if (typeof window !== 'undefined' && window.getSelection()?.toString().trim()) return;
      const el = target instanceof Element ? target : null;
      if (el?.closest('a, button, input, textarea, select, pre, code, .v3-msg-actions, .cc-msg-img-card')) {
        return;
      }
      setTappedActionBlockId((cur) => (cur === blockId ? null : blockId));
    },
    [isMobileTouch],
  );

  // Reset pagination locks & mobile tap reveal when switching threads
  useIsomorphicLayoutEffect(() => {
    setTappedActionBlockId(null);
    setPreviewTextAtt(null);
    setBrokenImgKeys({});
    setJumpMissNotice(null);
    if (jumpMissTimerRef.current !== null) window.clearTimeout(jumpMissTimerRef.current);
    hasSettledThreadRef.current = false;
    prependSnapshotRef.current = null;
    if (releaseFollowRafRef.current !== null) {
      window.cancelAnimationFrame(releaseFollowRafRef.current);
      releaseFollowRafRef.current = null;
    }
    suspendFollowRef.current = false;
    loadLockRef.current = null;
    lastLoadDoneAtRef.current = 0;
    retryHistoryGapRef.current = undefined;
    setLocalHistoryLoad(null);
    return () => {
      loadLockRef.current = null;
      prependSnapshotRef.current = null;
    };
  }, [threadKey]);

  useEffect(() => {
    if (historyLoad === null) {
      setVisibleHistoryLoad(null);
      return;
    }
    const elapsed = typeof historyLoad === 'object' ? Date.now() - historyLoad.startedAt : 0;
    if (elapsed >= HISTORY_LOADING_DELAY_MS) {
      setVisibleHistoryLoad(historyLoad);
      return;
    }
    const timer = window.setTimeout(() => setVisibleHistoryLoad(historyLoad), HISTORY_LOADING_DELAY_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [historyLoad]);

  useEffect(
    () => () => {
      if (releaseFollowRafRef.current !== null) {
        window.cancelAnimationFrame(releaseFollowRafRef.current);
        releaseFollowRafRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (loading || hasSettledThreadRef.current) return;
    if (visibleBlocks.length === 0 && !hasMoreHistory) return;
    const frame = window.requestAnimationFrame(() => {
      hasSettledThreadRef.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [threadKey, loading, visibleBlocks.length, hasMoreHistory]);

  const triggerLoadMore = useCallback(
    async (source: 'scroll' | 'wheel' | 'button', gapKey?: string) => {
      if (loadingMoreHistory || loadLockRef.current || (gapKey ? !onLoadHistoryGap : !hasMoreHistory || !onLoadMoreHistory)) {
        return;
      }
      if (source !== 'button' && Date.now() - lastLoadDoneAtRef.current < 240) {
        return;
      }
      const request = {};
      loadLockRef.current = request;
      retryHistoryGapRef.current = gapKey;
      setLocalHistoryLoad({ threadKey, startedAt: Date.now() });
      suspendFollowRef.current = true;
      detachFollow();

      let capturedSnap: typeof prependSnapshotRef.current = null;
      const el = scrollRef.current;
      if (el) {
        capturedSnap = {
          threadKey,
          prevScrollHeight: el.scrollHeight,
          anchor: captureReadingAnchor(el),
          prevFirstBlockId: visibleBlocksRef.current[0]?.id ?? null,
          gapKey,
        };
        prependSnapshotRef.current = capturedSnap;
      }

      let failedOrEmpty = false;
      try {
        const added = gapKey ? await onLoadHistoryGap?.(gapKey) : await onLoadMoreHistory?.();
        if (added === false) {
          failedOrEmpty = true;
        }
      } catch {
        failedOrEmpty = true;
      } finally {
        if (loadLockRef.current !== request) return;
        loadLockRef.current = null;
        setLocalHistoryLoad(null);
        lastLoadDoneAtRef.current = Date.now();
        if (failedOrEmpty) {
          if (prependSnapshotRef.current === capturedSnap) {
            prependSnapshotRef.current = null;
          }
          suspendFollowRef.current = false;
        } else if (capturedSnap) {
          // Generous safety fallback in case prepended items merged into an existing block without
          // changing visibleBlocks.length or firstBlockId; never races against React's commit.
          const snapRef = capturedSnap;
          window.setTimeout(() => {
            if (prependSnapshotRef.current === snapRef) {
              prependSnapshotRef.current = null;
              suspendFollowRef.current = false;
            }
          }, 1500);
        } else {
          suspendFollowRef.current = false;
        }
      }
    },
    [hasMoreHistory, loadingMoreHistory, onLoadMoreHistory, onLoadHistoryGap, detachFollow, scrollRef, threadKey],
  );

  // Restore exact reading position synchronously after older blocks are prepended above the viewport
  useIsomorphicLayoutEffect(() => {
    const snap = prependSnapshotRef.current;
    if (!snap) return;
    if (snap.threadKey !== threadKey) {
      prependSnapshotRef.current = null;
      if (releaseFollowRafRef.current !== null) {
        window.cancelAnimationFrame(releaseFollowRafRef.current);
        releaseFollowRafRef.current = null;
      }
      suspendFollowRef.current = false;
      return;
    }
    const curFirstId = visibleBlocks[0]?.id ?? null;
    // A live tail arrival is not a page prepend. Keep the request's anchor until the head changes
    // (or until an in-flight middle-gap fill finishes).
    if (curFirstId === snap.prevFirstBlockId && (!snap.gapKey || historyBusy)) {
      if (historyBusy && scrollRef.current) {
        restoreReadingAnchor(scrollRef.current, snap.anchor);
      }
      return;
    }
    prependSnapshotRef.current = null;
    const el = scrollRef.current;
    if (el) {
      if (!restoreReadingAnchor(el, snap.anchor)) {
        const heightDelta = el.scrollHeight - snap.prevScrollHeight;
        if (heightDelta > 0) {
          el.scrollTop = Math.max(0, snap.anchor.scrollTop + heightDelta);
        }
      }
    }
    // Keep the release RAF outside React's effect cleanup: a streaming commit in the same frame
    // re-runs this effect with snapshot already cleared and must not cancel the follow release.
    if (releaseFollowRafRef.current !== null) {
      window.cancelAnimationFrame(releaseFollowRafRef.current);
    }
    releaseFollowRafRef.current = window.requestAnimationFrame(() => {
      releaseFollowRafRef.current = null;
      if (!prependSnapshotRef.current) suspendFollowRef.current = false;
    });
  }, [visibleBlocks, threadKey, scrollRef, historyBusy, showHistoryLoader]);

  // Trigger older history loading when user scrolls near top, or wheels/pulls up while already at top
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !onLoadMoreHistory) return;
    let prevTop = el.scrollTop;
    let touchStartY: number | null = null;

    const onScroll = () => {
      const curTop = el.scrollTop;
      const movedUp = curTop < prevTop;
      prevTop = curTop;
      const snap = prependSnapshotRef.current;
      if (snap?.threadKey === threadKey) {
        // Scrolling while the request is in flight supersedes the original reading position.
        snap.anchor = captureReadingAnchor(el);
        snap.prevScrollHeight = el.scrollHeight;
        return;
      }
      if (
        !hasSettledThreadRef.current ||
        suspendFollowRef.current ||
        !hasMoreHistory ||
        loadingMoreHistory ||
        loadLockRef.current
      ) {
        return;
      }
      const isScrollable = el.scrollHeight > el.clientHeight + 24;
      if (isScrollable && curTop <= LOAD_MORE_TOP_THRESHOLD_PX && (!isFollowingRef.current || movedUp)) {
        void triggerLoadMore('scroll');
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (
        e.deltaY < -4 &&
        el.scrollTop <= 2 &&
        hasSettledThreadRef.current &&
        !suspendFollowRef.current &&
        hasMoreHistory &&
        !loadingMoreHistory &&
        !loadLockRef.current
      ) {
        void triggerLoadMore('wheel');
      }
    };

    let touchStartX: number | null = null;
    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0];
      touchStartX = t?.clientX ?? null;
      touchStartY = t?.clientY ?? null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null || touchStartX === null) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      if (isInnerScrollableHandlingGesture(e.target, el, dx, dy)) {
        return;
      }
      if (
        dy > 24 &&
        Math.abs(dy) > Math.abs(dx) &&
        el.scrollTop <= 2 &&
        hasSettledThreadRef.current &&
        !suspendFollowRef.current &&
        hasMoreHistory &&
        !loadingMoreHistory &&
        !loadLockRef.current
      ) {
        touchStartY = t.clientY;
        void triggerLoadMore('wheel');
      }
    };

    const onTouchEnd = () => {
      touchStartX = null;
      touchStartY = null;
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, [scrollRef, threadKey, onLoadMoreHistory, hasMoreHistory, loadingMoreHistory, triggerLoadMore]);

  const [jumpMissNotice, setJumpMissNotice] = useState<string | null>(null);
  const [brokenImgKeys, setBrokenImgKeys] = useState<Record<string, boolean>>({});
  const jumpMissTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (jumpMissTimerRef.current !== null) window.clearTimeout(jumpMissTimerRef.current);
    },
    [],
  );

  const handleJumpInternal = useCallback(
    (blockId: string) => {
      if (onJumpToBlock) {
        onJumpToBlock(blockId);
        return;
      }
      const root = scrollRef.current;
      if (!root) return;
      const target = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`);
      if (!target) {
        setJumpMissNotice('目标消息不在当前已加载历史中，请先向上加载更早消息');
        if (jumpMissTimerRef.current !== null) window.clearTimeout(jumpMissTimerRef.current);
        jumpMissTimerRef.current = window.setTimeout(() => {
          setJumpMissNotice(null);
          jumpMissTimerRef.current = null;
        }, 3200);
        return;
      }
      setJumpMissNotice(null);
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.classList.add('v3-block-flash');
      window.setTimeout(() => target.classList.remove('v3-block-flash'), 1800);
    },
    [onJumpToBlock, scrollRef],
  );

  const railItems = useMemo<MessageRailItem[]>(() => {
    const isInternalUserText = (txt: string): boolean =>
      isSupervisorWakeText(txt) ||
      isGoalContinueText(txt) ||
      /^\s*(?:\[(?:SUBTASK_EVENT|SUBTASK_RESULT|SUPERVISOR_REQUEST_CHANGES|TEAM_ORCHESTRATOR|PLAN_APPROVED|CROSS_SESSION|ACCEPTANCE_|SKILL:|GOAL_MODE_CONTRACT|WORKFLOW_[A-Z0-9_]+|CC-AGENT PERSONAL ASSISTANT|CC-AGENT SELF-EVOLUTION FOUNDATION|系统自动续接|云端|人工确认回执|ROLE:[A-Z0-9_-]+)|【(?:CC-AGENT 定时|CC-AGENT 自优化管家|通用项目自优化|6\s*角色多\s*Agent\s*自优化|6\s*角色大问题并行修复|全仓深度广度扫描|防技能误触发约束|云端全局定时|云端防停守护|人工确认回执)|<SYSTEM_MESSAGE>|<codex_delegation\b|>\s*\*\*主控委托任务\*\*)/i.test(
        txt,
      );

    const loadedReplyByUserId = new Map<string, string | undefined>();
    const loadedUserIds = new Set<string>();
    const visibleRealUsers: Array<{
      id: string;
      preview: string;
      replyPreview?: string;
      timeLabel?: string;
    }> = [];

    for (let i = 0; i < visibleBlocks.length; i++) {
      const b = visibleBlocks[i]!;
      if (b.type === 'message' && b.role === 'user') {
        if (b.isDelegated || b.crossSession || isInternalUserText(b.text)) {
          continue;
        }
        let replyPreview: string | undefined;
        for (let j = i + 1; j < visibleBlocks.length; j++) {
          const nb = visibleBlocks[j]!;
          if (nb.type === 'message' && nb.role === 'user' && !nb.isDelegated && !nb.crossSession && !isInternalUserText(nb.text)) {
            break;
          }
          if (nb.type === 'message' && nb.role === 'assistant' && nb.text.trim()) {
            replyPreview = stripMarkdownForPreview(nb.text).slice(0, 120);
          }
        }
        loadedUserIds.add(b.id);
        loadedReplyByUserId.set(b.id, replyPreview);
        const dayTime = formatDayAwareTime(b.timestamp);
        visibleRealUsers.push({
          id: b.id,
          preview: stripMarkdownForPreview(b.text) || '（附件消息）',
          replyPreview,
          timeLabel: dayTime?.short,
        });
      }
    }

    if (turnIndex && turnIndex.length > 0) {
      return turnIndex.map((t, idx) => {
        const importedDomId = t.id.startsWith('hist-m-') ? t.id : `hist-m-${t.id}`;
        const domId = t.source === 'imported' ? importedDomId : t.id;
        const isLoaded = loadedUserIds.has(domId) || loadedUserIds.has(t.id);
        const dayTime = formatDayAwareTime(t.timestamp);
        return {
          id: domId,
          preview: stripMarkdownForPreview(t.preview || t.text) || '（附件消息）',
          replyPreview: loadedReplyByUserId.get(domId) ?? loadedReplyByUserId.get(t.id),
          timeLabel: dayTime?.short,
          index: idx,
          turnNumber: t.turnNumber,
          isLoaded,
        };
      });
    }

    return visibleRealUsers.map((u, idx) => ({
      ...u,
      index: idx,
      turnNumber: idx + 1,
      isLoaded: true,
    }));
  }, [visibleBlocks, turnIndex]);

  const { latestReasoningText, lastUserMessageTs } = useMemo(() => {
    let lastReasoning: string | null = null;
    let lastUserTs: string | null = null;
    for (const b of blocks) {
      if (b.type === 'message' && b.role === 'user') {
        if (b.timestamp && !isSupervisorWakeText(b.text) && !isGoalContinueText(b.text)) {
          lastUserTs = b.timestamp;
        } else if (!lastUserTs && b.timestamp) {
          lastUserTs = b.timestamp;
        }
        lastReasoning = null;
      } else if (b.type === 'message' && b.role === 'assistant' && b.phase !== 'commentary') {
        lastReasoning = null;
      } else if (b.type === 'tool_single' && b.item.kind === 'reasoning' && b.item.text) {
        lastReasoning = b.item.text;
      } else if (b.type === 'tool_group') {
        if (b.phaseTitle) lastReasoning = b.phaseTitle;
        for (const it of b.items) {
          if (it.kind === 'reasoning' && it.text) lastReasoning = it.text;
        }
      }
    }
    return { latestReasoningText: lastReasoning, lastUserMessageTs: lastUserTs };
  }, [blocks]);

  const latestAssistantBlockId = useMemo(() => {
    for (let i = visibleBlocks.length - 1; i >= 0; i--) {
      const b = visibleBlocks[i];
      if (b.type === 'message' && b.role === 'assistant') return b.id;
    }
    return null;
  }, [visibleBlocks]);

  const interactiveQuestionBlockId = useMemo(() => {
    if (!onSendDirect) return null;
    for (let i = visibleBlocks.length - 1; i >= 0; i--) {
      const b = visibleBlocks[i]!;
      if (b.type === 'message' && b.role === 'user') return null;
      if (b.type === 'question') {
        if (skippedQuestionBlockIdSet.has(b.id)) continue;
        if (b.resolvedAnswers && b.resolvedAnswers.length > 0) return null;
        return b.id;
      }
    }
    return null;
  }, [visibleBlocks, onSendDirect, skippedQuestionBlockIdSet]);

  const scrollBlockToTop = useCallback(
    (blockId: string) => {
      const root = scrollRef.current;
      if (!root) return;
      const selector = `[data-block-id="${typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(blockId) : blockId}"]`;
      const el = root.querySelector<HTMLElement>(selector);
      el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    },
    [scrollRef],
  );

  const isTaskMode = Boolean(taskId);

  return (
    <div className="v3-timeline-host">
      <TimelineFindBar
        key={threadKey}
        open={findOpen}
        onOpenChange={setFindOpen}
        containerRef={innerRef}
        contentVersion={visibleBlocks.length}
        taskId={taskId}
        onJumpToServerHit={handleJumpInternal}
        canLoadEarlier={hasMoreHistory && Boolean(onLoadMoreHistory)}
        onLoadEarlier={() => void triggerLoadMore('button')}
        loadingEarlier={showHistoryLoader}
      />

      <div ref={scrollRef} className={`v3-timeline-scroll${effectiveViewMode === 'zen' ? ' zen' : ''}${isFollowing ? ' is-following' : ''}`}>
        <div ref={innerRef} className="v3-timeline-inner">
          {!loading &&
            (showHistoryLoader ? (
              <div className="v3-history-bar is-loading" role="status" aria-live="polite">
                <span className="v3-spinner" />
                <span>正在加载更早的历史消息…</span>
              </div>
            ) : historyError ? (
              <div className="v3-history-bar is-error" role="alert">
                <span>{historyError}</span>
                {(retryHistoryGapRef.current ? onLoadHistoryGap : onLoadMoreHistory) && (
                  <button
                    type="button"
                    className="v3-history-btn"
                    disabled={historyBusy}
                    onClick={() => void triggerLoadMore('button', retryHistoryGapRef.current)}
                  >
                    重试加载
                  </button>
                )}
              </div>
            ) : hasMoreHistory && onLoadMoreHistory ? (
              <div className="v3-history-bar">
                <button
                  type="button"
                  className="v3-history-btn"
                  disabled={historyBusy}
                  onClick={() => void triggerLoadMore('button')}
                >
                  ↑ 加载更早的历史消息
                </button>
              </div>
            ) : historyTruncatedByHost && visibleBlocks.length > 0 ? (
              <div className="v3-history-bar is-muted">
                <span>已达宿主机单次读取上限 · 升级 cc-host 可向上分段加载完整历史</span>
              </div>
            ) : hasLoadedOlderHistory && visibleBlocks.length > 0 ? (
              <div className="v3-history-bar is-done">
                <span>已加载全部历史消息</span>
              </div>
            ) : null)}

          {(jumpMissNotice || anchorMissing) && (
            <div className="v3-history-bar is-muted" role="status" aria-live="polite">
              <span>{jumpMissNotice ?? '原消息已不在当前记录中，已定位到最近可读位置。'}</span>
            </div>
          )}

          {loading && visibleBlocks.length === 0 ? (
            <div className="cc-feed-empty" role="status" aria-live="polite" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, width: '100%' }}>
              <span className="cc-btn-spinner" aria-hidden="true" />
              <span>{loadingText}</span>
            </div>
          ) : visibleBlocks.length === 0 ? (
            blocks.length > 0 ? (
              <div className="cc-feed-empty" role="status">
                <span>当前视图筛选隐藏了 {blocks.length} 条记录，可在顶部切换至「全部」查看。</span>
              </div>
            ) : (
              <div className="cc-feed-empty">{emptyText}</div>
            )
          ) : (
            renderUnits.map((unit, unitIdx) => {
              const showUnreadMarker =
                !isFollowing &&
                firstUnreadBlockId !== null &&
                unit.sourceBlockIds.includes(firstUnreadBlockId);
              const unreadSeparator = showUnreadMarker ? (
                <div className="v3-unread-marker" role="separator" aria-label="以下为新消息">
                  <span>以下为新消息</span>
                </div>
              ) : null;
              const isLiveTrailing = isRunning && unitIdx === renderUnits.length - 1;

              if (unit.kind === 'work_span') {
                return (
                  <div key={unit.id} data-block-id={unit.sourceBlockIds[0] ?? unit.id} className="v3-block-slot slot-process">
                    {unreadSeparator}
                    <WorkSpanGroup
                      unit={unit}
                      taskId={taskId}
                      ws={ws}
                      isRunning={isRunning}
                      isLiveTrailing={isLiveTrailing}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                      forceExpand={findOpen}
                    />
                  </div>
                );
              }

              if (unit.kind === 'synthetic_changes') {
                return (
                  <div key={unit.id} data-block-id={unit.id} className="v3-block-slot slot-focal">
                    {unreadSeparator}
                    <SyntheticTurnChangesCard
                      unit={unit}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                    />
                  </div>
                );
              }

              if (unit.kind === 'turn_footer') {
                const asst = unit.assistantBlock;
                const isStreamingTail = isRunning && asst.id === latestAssistantBlockId;
                if (isStreamingTail) return null;
                const dayTime = formatDayAwareTime(asst.timestamp);
                return (
                  <div key={unit.id} className="v3-block-slot slot-turn-footer">
                    <div className="v3-turn-footer">
                      <AssistantMessageActions
                        blockId={asst.id}
                        text={asst.text}
                        isLatest={asst.id === latestAssistantBlockId}
                        isTaskMode={isTaskMode}
                        isRevealed={tappedActionBlockId === asst.id}
                        isMobileTouch={isMobileTouch}
                        dayTime={dayTime}
                        turnDuration={asst.turnDuration}
                        turnTps={
                          asst.id === latestAssistantBlockId &&
                          !isRunning &&
                          sessionTps &&
                          !sessionTps.isHistorical &&
                          (sessionTps.averageTps ?? sessionTps.currentTps)
                            ? `${formatTpsNumber(sessionTps.averageTps ?? sessionTps.currentTps)} tok/s`
                            : asst.turnTps
                        }
                        onReply={onReplyMessage}
                        onScrollToTop={() => scrollBlockToTop(asst.id)}
                        onForkFromEvent={onForkFromEvent}
                      />
                    </div>
                  </div>
                );
              }

              const block = unit.block;
              const blockIdx = visibleBlocks.indexOf(block);

              const renderBlock = () => {
              if (block.type === 'divider') {
                return (
                  <div data-block-id={block.id} className="cc-history-divider">
                    <span>{block.label}</span>
                    {block.gapKey && (block.canLoadGap ? onLoadHistoryGap : onRefreshHistory) && (
                      <button
                        type="button"
                        className="v3-history-btn"
                        disabled={historyBusy}
                        onClick={() => {
                          if (block.canLoadGap) void triggerLoadMore('button', block.gapKey);
                          else onRefreshHistory?.();
                        }}
                      >
                        {showHistoryLoader ? '加载中…' : block.canLoadGap ? '加载缺页' : '重新同步'}
                      </button>
                    )}
                  </div>
                );
              }

              if (block.type === 'error') {
                const resolvedFb = resolveQuickFallback
                  ? resolveQuickFallback(block)
                  : quickFallback;
                return (
                  <div data-block-id={block.id}>
                    <ErrorRecoveryCard
                      text={block.text}
                      failedSession={block.failedSession ?? null}
                      isSwitchingModel={switchingErrorBlockId === block.id}
                      switchingStatusText={recoveryStatusByBlockId?.[block.id] ?? null}
                      onRetry={onRetryLastTurn ? () => onRetryLastTurn(block) : undefined}
                      onSwitchModel={
                        onRequestModelSwitch
                          ? (anchorEl) => onRequestModelSwitch(block, anchorEl)
                          : undefined
                      }
                      quickFallback={resolvedFb}
                    />
                  </div>
                );
              }

              if (block.type === 'switch') {
                return (
                  <div data-block-id={block.id} className="cc-banner cc-banner-info">
                    已从 <strong>{block.sw.fromHarness}</strong> 切换至{' '}
                    <strong>{block.sw.toHarness}</strong>（{block.sw.reason}）· 沿用同一 worktree
                  </div>
                );
              }

              if (block.type === 'approval') {
                const ap = block.approval;
                const refreshApproval = onRefreshApproval ? () => onRefreshApproval(ap.id, ap.taskId) : undefined;
                const apQuestions = extractQuestionsFromApproval(ap.rawInputJson);
                if (apQuestions && apQuestions.length > 0) {
                  if (ap.status === 'pending' && block.id === activeDockedQuestionBlockId) {
                    const previewLabel = (apQuestions[0]?.header || apQuestions[0]?.question || '待你回答')
                      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                      .trim();
                    return (
                      <div
                        data-block-id={block.id}
                        className="v3-question-docked-anchor v3-security-surface"
                        data-security-surface="true"
                      >
                        <span className="v3-q-badge-mark" aria-hidden="true">?</span>
                        <span className="v3-question-docked-anchor-text">
                          待你回答（共 {apQuestions.length} 题）：{previewLabel} · 已在下方提问卡展开
                        </span>
                        {onFocusDockedQuestion && (
                          <button
                            type="button"
                            className="cc-mini-btn"
                            onClick={onFocusDockedQuestion}
                          >
                            聚焦作答
                          </button>
                        )}
                      </div>
                    );
                  }
                  return (
                    <div
                      data-block-id={block.id}
                      className={ap.status === 'pending' ? 'v3-security-surface' : undefined}
                      data-security-surface={ap.status === 'pending' ? 'true' : undefined}
                    >
                      <QuestionCard
                        questions={apQuestions}
                        interactive={ap.status === 'pending' && Boolean(onDecideApproval)}
                        resolvedStatus={
                          ap.status === 'pending' && !onDecideApproval
                            ? 'readonly_pending'
                            : ap.status
                        }
                        stepped={apQuestions.length > 1}
                        resolvedNote={ap.decisionNote}
                        approvalRequest
                        readbackPending={ap.readbackPending}
                        onRefreshApproval={refreshApproval}
                        forceExpand={findOpen}
                        onOpenFilePath={onOpenFilePath}
                        onSubmitStructured={
                          onDecideApproval
                            ? async (payload) => {
                                await onDecideApproval(ap.id, 'allow_once', JSON.stringify(payload));
                              }
                            : undefined
                        }
                        onSkip={
                          onDecideApproval
                            ? async () => {
                                await onDecideApproval(ap.id, 'deny', '用户跳过提问');
                              }
                            : undefined
                        }
                      />
                    </div>
                  );
                }
                if (ap.status === 'pending') {
                  return (
                    <div data-block-id={block.id}>
                      {onDecideApproval ? (
                        <ApprovalCard
                          approval={ap}
                          onDecide={onDecideApproval}
                          onRefreshApproval={onRefreshApproval}
                          onAllowAndUpgradeFullAuto={onAllowAndUpgradeFullAuto}
                          canUpgradeToFullAuto={canUpgradeToFullAuto}
                        />
                      ) : (
                        <div className="cc-banner cc-banner-amber" role="status">
                          待审批高危操作（只读视图）：{ap.title}
                        </div>
                      )}
                    </div>
                  );
                }
                return (
                  <div data-block-id={block.id}>
                    <ResolvedApprovalReceipt
                      approval={ap}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                      forceExpand={findOpen}
                    />
                    {ap.readbackPending && refreshApproval && <ApprovalReadback onRefresh={refreshApproval} />}
                  </div>
                );
              }

              if (block.type === 'turn_rollup') {
                return (
                  <div data-block-id={block.id}>
                    <TurnRollupCard
                      checkpoint={block.checkpoint}
                      taskId={taskId}
                      onOpenTurnDiff={onOpenTurnDiff}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                    />
                  </div>
                );
              }

              if (block.type === 'todo') {
                return (
                  <div data-block-id={block.id}>
                    <TodoCard todos={block.todos} />
                  </div>
                );
              }

              if (block.type === 'plan') {
                let lastPlanIdx = -1;
                for (let i = visibleBlocks.length - 1; i >= 0; i -= 1) {
                  if (visibleBlocks[i]?.type === 'plan') {
                    lastPlanIdx = i;
                    break;
                  }
                }
                const isLatestPlan = lastPlanIdx === blockIdx;
                return (
                  <div data-block-id={block.id}>
                    <ProposedPlanCard
                      blockId={block.id}
                      planMarkdown={block.planMarkdown}
                      isTaskMode={isTaskMode}
                      isLatestPlan={isLatestPlan}
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                      resolveLocalImageUrl={resolveLocalImageUrl}
                      onRunCommandInTerminal={onRunCommandInTerminal}
                      onSendDirect={onSendDirect}
                      onQuoteText={onQuoteText}
                    />
                  </div>
                );
              }

              if (block.type === 'question') {
                const isSkipped = skippedQuestionBlockIdSet.has(block.id);
                const isDocked = !isSkipped && block.id === activeDockedQuestionBlockId;
                if (isDocked) {
                  const previewLabel = (
                    block.questions[0]?.header ||
                    block.questions[0]?.question ||
                    '待你回答'
                  )
                    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                    .trim();
                  return (
                    <div data-block-id={block.id} className="v3-question-docked-anchor">
                      <span className="v3-q-badge-mark" aria-hidden="true">?</span>
                      <span className="v3-question-docked-anchor-text">
                        待你回答（共 {block.questions.length} 题）：{previewLabel} · 已在下方提问卡展开
                      </span>
                      {onFocusDockedQuestion && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={onFocusDockedQuestion}
                        >
                          聚焦作答
                        </button>
                      )}
                    </div>
                  );
                }
                const isActiveQuestion = !isSkipped && block.id === interactiveQuestionBlockId;
                return (
                  <div data-block-id={block.id}>
                    <QuestionCard
                      questions={block.questions}
                      interactive={isActiveQuestion}
                      resolvedStatus={
                        isSkipped
                          ? 'denied'
                          : isActiveQuestion
                            ? 'pending'
                            : block.resolvedAnswers && block.resolvedAnswers.length > 0
                              ? 'allowed'
                              : 'expired'
                      }
                      resolvedNote={isSkipped ? '用户跳过提问' : undefined}
                      resolvedAnswers={block.resolvedAnswers}
                      disabledReason={
                        isRunning && isActiveQuestion && block.questionDelivery !== 'async'
                          ? '等待模型本轮输出完成后提交…'
                          : undefined
                      }
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onSendDirect={onSendDirect}
                    />
                  </div>
                );
              }

              if (block.type === 'tool_group') {
                return (
                  <div data-block-id={block.id}>
                    <SemanticToolGroup
                      block={block}
                      taskId={taskId}
                      ws={ws}
                      isRunning={isRunning}
                      isLiveTrailing={isLiveTrailing}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                      forceExpand={findOpen}
                    />
                  </div>
                );
              }

              if (block.type === 'tool_single') {
                return (
                  <div data-block-id={block.id} className="v3-tool-group single">
                    <ToolStepRow
                      item={block.item}
                      taskId={taskId}
                      ws={ws}
                      isRunning={isRunning}
                      isLiveTrailing={isLiveTrailing}
                      onOpenFilePath={onOpenFilePath}
                      onToggleExpand={detachFollow}
                      forceExpand={findOpen}
                    />
                  </div>
                );
              }

              const dayTime = formatDayAwareTime(block.timestamp);

              if (block.role === 'user') {
                const systemFold = !block.crossSession
                  ? classifySystemFoldedUserBlock(block.text)
                  : null;
                if (
                  (block.isDelegated || systemFold !== null) &&
                  !block.crossSession &&
                  !block.chips?.length &&
                  !block.images?.length &&
                  !block.attachments?.length
                ) {
                  return (
                    <DelegatedUserBlock
                      blockId={block.id}
                      text={block.text}
                      tagLabel={systemFold?.tagLabel ?? '主控委托任务'}
                      customSummary={systemFold?.summary}
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                      resolveLocalImageUrl={resolveLocalImageUrl}
                      onRunCommandInTerminal={onRunCommandInTerminal}
                      onToggleExpand={detachFollow}
                    />
                  );
                }

                const { cleanText: cleanedUserText, imagePaths: embeddedImgPaths } =
                  extractEmbeddedCodexImageTags(block.text);
                const displayUserText =
                  block.crossSession || hasCrossSessionEnvelopeHeader(cleanedUserText)
                    ? unwrapCrossSessionDisplayBody(cleanedUserText)
                    : cleanedUserText;
                const hasExplicitImages =
                  (Array.isArray(block.images) && block.images.length > 0) ||
                  (Array.isArray(block.attachments) && block.attachments.some((a) => Boolean(a.dataUrl)));
                const resolvedEmbeddedImages = !hasExplicitImages
                  ? embeddedImgPaths.map((p) => ({
                      filePath: p,
                      url: resolveLocalImageUrl ? resolveLocalImageUrl(p) : null,
                      name: p.replace(/\\/g, '/').split('/').pop() || p,
                    }))
                  : [];

                const userActionsRevealed = tappedActionBlockId === block.id;
                return (
                  <div
                    className={`v3-msg-user-wrap ${block.isDelegated ? 'delegated' : ''} ${block.crossSession ? 'is-cross-session' : ''} ${userActionsRevealed ? 'is-tap-revealed' : ''}`}
                    onClick={(e) => handleToggleMobileMessageActions(block.id, e.target)}
                  >
                    <article
                      data-block-id={block.id}
                      className={`v3-msg-user ${block.isDelegated ? 'delegated' : ''} ${block.crossSession ? 'is-cross-session' : ''}`}
                    >
                      {block.crossSession && (
                        <CrossSessionBanner
                          meta={block.crossSession}
                          currentTaskId={taskId}
                          onSelectThread={onSelectThread}
                        />
                      )}
                      {(block.isDelegated || block.isSteer) && !block.crossSession && (
                        <div className="v3-msg-meta">
                          {block.isDelegated && <span className="v3-msg-author">主控委托</span>}
                          {block.isDelegated && <span className="v3-origin-tag">Subagent</span>}
                          {block.isSteer && (
                            <span className="v3-origin-tag v3-steer-tag">
                              <ZapIcon size={11} /> Steer 纠偏
                            </span>
                          )}
                        </div>
                      )}
                  {Array.isArray(block.chips) && block.chips.length > 0 && (
                    <div className="v3-msg-chips" aria-label="附加引用上下文">
                      {block.chips.map((ch) => {
                        const fullTip = ch.snippet || ch.value || ch.label;
                        if (ch.kind === 'file') {
                          const target = ch.value || ch.label.replace(/^@/, '');
                          const ref = parseFileLineRef(target);
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              className="v3-msg-chip clickable mono"
                              title={`打开文件：${target}`}
                              onClick={() => onOpenFilePath(ref?.path ?? target, ref?.line)}
                            >
                              <FileCodeIcon size={12} />
                              <span>{ch.label}</span>
                            </button>
                          );
                        }
                        if (ch.kind === 'folder') {
                          return (
                            <span
                              key={ch.id}
                              className="v3-msg-chip mono"
                              title={`目录：${ch.value || ch.label}`}
                            >
                              <FolderIcon size={12} />
                              <span>{ch.label}</span>
                            </span>
                          );
                        }
                        if (ch.kind === 'thread') {
                          const tid = ch.value || ch.label;
                          if (!onSelectThread || tid === 'auto') {
                            return (
                              <span
                                key={ch.id}
                                className="v3-msg-chip"
                                title={tid === 'auto' ? '自动新建验收会话' : fullTip}
                              >
                                <span>◈</span>
                                <span>{tid === 'auto' ? '自动新建验收会话' : ch.label}</span>
                              </span>
                            );
                          }
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              className="v3-msg-chip clickable"
                              title={`跳转到会话：${fullTip}`}
                              onClick={() => onSelectThread(tid)}
                            >
                              <span>◈</span>
                              <span>{ch.label}</span>
                            </button>
                          );
                        }
                        const icon =
                          ch.kind === 'skill'
                            ? '/'
                            : ch.kind === 'review_comment'
                              ? '✎'
                              : ch.kind === 'reply'
                                ? '↩'
                                : '❝';
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            className={`v3-msg-chip clickable kind-${ch.kind}`}
                            title={fullTip}
                            onClick={() =>
                              setPreviewTextAtt({
                                name: ch.label || '上下文引用',
                                content: fullTip,
                              })
                            }
                          >
                            <span>{icon}</span>
                            <span className="v3-msg-chip-lbl">{ch.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {displayUserText && (
                    <CollapsibleUserBody
                      blockId={block.id}
                      text={displayUserText}
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                      resolveLocalImageUrl={resolveLocalImageUrl}
                      onRunCommandInTerminal={onRunCommandInTerminal}
                      onToggleExpand={detachFollow}
                    />
                  )}
                  {resolvedEmbeddedImages.length > 0 && (
                    <div className="cc-msg-images">
                      {resolvedEmbeddedImages.map((em, ei) => {
                        const imgKey = `${block.id}:emimg:${ei}`;
                        return em.url && !brokenImgKeys[imgKey] ? (
                          <button
                            key={ei}
                            type="button"
                            className="cc-msg-img-card"
                            onClick={() => onZoomImage(em.url!, em.name, em.filePath)}
                            title={`点击放大查看：${em.name}`}
                          >
                            <img
                              src={em.url}
                              alt={em.name}
                              loading="lazy"
                              decoding="async"
                              onError={() =>
                                setBrokenImgKeys((prev) => ({ ...prev, [imgKey]: true }))
                              }
                            />
                            <span className="cc-msg-img-name mono">{em.name}</span>
                          </button>
                        ) : (
                          <button
                            key={ei}
                            type="button"
                            className="v3-msg-chip clickable mono"
                            title={`查看图片文件：${em.filePath}`}
                            onClick={() => onOpenFilePath(em.filePath)}
                          >
                            <PaperclipIcon size={12} />
                            <span>{em.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {Array.isArray(block.images) && block.images.length > 0 && (
                    <div className="cc-msg-images">
                      {block.images.map((img, ii) => {
                        const imgKey = `${block.id}:uimg:${ii}`;
                        return brokenImgKeys[imgKey] ? (
                          <div key={ii} className="v3-msg-chip mono" title="历史图片加载失败">
                            图片加载失败 (#{ii + 1})
                          </div>
                        ) : (
                          <button
                            key={ii}
                            type="button"
                            className="cc-msg-img-card"
                            onClick={() => onZoomImage(img.dataUrl, `历史图片 #${ii + 1}`)}
                            title="点击放大查看图片"
                          >
                            <img
                              src={img.dataUrl}
                              alt={`历史图片 ${ii + 1}`}
                              loading="lazy"
                              decoding="async"
                              onError={() => setBrokenImgKeys((prev) => ({ ...prev, [imgKey]: true }))}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {Array.isArray(block.attachments) && block.attachments.length > 0 && (
                    <div className="cc-msg-images">
                      {block.attachments.map((att, ai) => {
                        const imgKey = `${block.id}:uatt:${ai}`;
                        return att.dataUrl ? (
                          brokenImgKeys[imgKey] ? (
                            <div key={ai} className="v3-msg-chip mono" title={`图片附件加载失败：${att.name || 'image'}`}>
                              图片损坏：{att.name || 'image'}
                            </div>
                          ) : (
                            <button
                              key={ai}
                              type="button"
                              className="cc-msg-img-card"
                              onClick={() => onZoomImage(att.dataUrl!, att.name)}
                              title={`点击放大查看：${att.name || '图片'}`}
                            >
                              <img
                                src={att.dataUrl}
                                alt={att.name || 'attachment'}
                                loading="lazy"
                                decoding="async"
                                onError={() => setBrokenImgKeys((prev) => ({ ...prev, [imgKey]: true }))}
                              />
                              <span className="cc-msg-img-name mono">{att.name || 'image'}</span>
                            </button>
                          )
                        ) : typeof att.textContent === 'string' ? (
                          <button
                            key={ai}
                            type="button"
                            className="v3-msg-chip clickable mono"
                            title={`点击预览文本附件：${att.name || 'file'}`}
                            onClick={() =>
                              setPreviewTextAtt({
                                name: att.name || 'attachment.txt',
                                content: att.textContent!,
                                truncated: att.textTruncated,
                              })
                            }
                          >
                            <FileTextIcon size={12} />
                            <span>{att.name || 'file'}</span>
                          </button>
                        ) : (
                          <span
                            key={ai}
                            title={`二进制或体积超限附件「${att.name || 'file'}」，暂不支持在线预览`}
                          >
                            <Badge tone="blue">
                              <PaperclipIcon size={11} /> {att.name || 'file'}
                            </Badge>
                          </span>
                        );
                      })}
                    </div>
                  )}
                    </article>
                    <div className="v3-msg-user-foot">
                      <UserMessageActions
                        blockId={block.id}
                        text={block.text}
                        chips={block.chips}
                        timestamp={block.timestamp}
                        isTaskMode={isTaskMode}
                        taskMode={taskMode}
                        isRunning={isRunning}
                        checkpoints={checkpoints}
                        isRevealed={userActionsRevealed}
                        onReply={onReplyMessage}
                        onRewindAndEdit={onRewindAndEdit}
                      />
                      {dayTime && (
                        <span className="v3-msg-time mono" title={dayTime.full}>
                          {dayTime.short}
                        </span>
                      )}
                    </div>
                  </div>
                );
              }

              const isCommentary = block.phase === 'commentary';
              const isStreamingTail = isRunning && block.id === latestAssistantBlockId;
              const assistantActionsRevealed = tappedActionBlockId === block.id;
              const displayAssistantText =
                block.text && (block.crossSession || hasCrossSessionEnvelopeHeader(block.text))
                  ? unwrapCrossSessionDisplayBody(block.text)
                  : block.text;

              return (
                <article
                  data-block-id={block.id}
                  className={`v3-msg-assistant ${isCommentary ? 'is-commentary' : ''} ${block.crossSession ? 'is-cross-session' : ''} ${assistantActionsRevealed ? 'is-tap-revealed' : ''}`}
                  onClick={(e) => handleToggleMobileMessageActions(block.id, e.target)}
                >
                  {block.crossSession && (
                    <CrossSessionBanner
                      meta={block.crossSession}
                      currentTaskId={taskId}
                      onSelectThread={onSelectThread}
                    />
                  )}
                  {block.modelSwitchedFrom && (
                    <div className="v3-model-switch-pill">
                      <span>模型已切换</span>
                      <HarnessBadge kind={block.harness ?? harness} />
                      {block.model && <span className="mono">{block.model}</span>}
                    </div>
                  )}
                  {displayAssistantText && (
                    <>
                      {!isCommentary && (
                        <div className="v3-msg-assistant-head">
                          <HarnessBadge kind={block.harness ?? harness} />
                          {block.model && <span className="v3-msg-model">{block.model}</span>}
                        </div>
                      )}
                      {isCommentary ? (
                        <CollapsibleCommentaryBody
                          blockId={block.id}
                          text={displayAssistantText}
                          forceExpand={findOpen}
                          onOpenFilePath={onOpenFilePath}
                          onZoomImage={onZoomImage}
                          resolveLocalImageUrl={resolveLocalImageUrl}
                          onRunCommandInTerminal={onRunCommandInTerminal}
                          onToggleExpand={detachFollow}
                        />
                      ) : (
                        <div data-msg-body={block.id}>
                          <MarkdownContent
                            text={displayAssistantText}
                            onOpenFilePath={onOpenFilePath}
                            onZoomImage={onZoomImage}
                            resolveLocalImageUrl={resolveLocalImageUrl}
                            onRunCommandInTerminal={onRunCommandInTerminal}
                          />
                        </div>
                      )}
                    </>
                  )}
                  {Array.isArray(block.images) && block.images.length > 0 && (
                    <div className="cc-msg-images">
                      {block.images.map((img, ii) => {
                        const imgKey = `${block.id}:aimg:${ii}`;
                        return brokenImgKeys[imgKey] ? (
                          <div key={ii} className="v3-msg-chip mono" title="图片加载失败">
                            图片加载失败 (#{ii + 1})
                          </div>
                        ) : (
                          <button
                            key={ii}
                            type="button"
                            className="cc-msg-img-card"
                            onClick={() => onZoomImage(img.dataUrl, `历史图片 #${ii + 1}`)}
                            title="点击放大查看图片"
                          >
                            <img
                              src={img.dataUrl}
                              alt={`历史图片 ${ii + 1}`}
                              loading="lazy"
                              decoding="async"
                              onError={() => setBrokenImgKeys((prev) => ({ ...prev, [imgKey]: true }))}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {!isCommentary && !isStreamingTail && !unit.deferFooter && (
                    <AssistantMessageActions
                      blockId={block.id}
                      text={block.text}
                      isLatest={block.id === latestAssistantBlockId}
                      isTaskMode={isTaskMode}
                      isRevealed={assistantActionsRevealed}
                      isMobileTouch={isMobileTouch}
                      dayTime={dayTime}
                      turnDuration={block.turnDuration}
                      turnTps={
                        block.id === latestAssistantBlockId &&
                        !isRunning &&
                        sessionTps &&
                        !sessionTps.isHistorical &&
                        (sessionTps.averageTps ?? sessionTps.currentTps)
                          ? `${formatTpsNumber(sessionTps.averageTps ?? sessionTps.currentTps)} tok/s`
                          : block.turnTps
                      }
                      onReply={onReplyMessage}
                      onScrollToTop={() => scrollBlockToTop(block.id)}
                      onForkFromEvent={onForkFromEvent}
                    />
                  )}
                </article>
              );
              };

              const slotRole =
                block.type === 'message' && block.role === 'user'
                  ? (block.isDelegated ||
                      (!block.crossSession && classifySystemFoldedUserBlock(block.text) !== null)) &&
                    !block.chips?.length &&
                    !block.images?.length &&
                    !block.attachments?.length
                    ? 'slot-process'
                    : 'slot-user'
                  : block.type === 'message' && block.phase === 'commentary'
                    ? 'slot-commentary'
                    : block.type === 'tool_group' ||
                        block.type === 'tool_single' ||
                        (block.type === 'approval' && block.approval.status !== 'pending')
                      ? 'slot-process'
                    : block.type === 'plan' ||
                        block.type === 'question' ||
                        block.type === 'todo' ||
                        block.type === 'turn_rollup' ||
                        (block.type === 'approval' && block.approval.status === 'pending')
                      ? 'slot-focal'
                      : 'slot-deliverable';

              return (
                <div key={block.id} className={`v3-block-slot ${slotRole}`}>
                  {unreadSeparator}
                  {renderBlock()}
                </div>
              );
            })
        )}

          <WorkingStatusRow
            isRunning={isRunning}
            latestReasoningText={latestReasoningText}
            turnStartedAt={lastUserMessageTs}
            liveTps={liveTps}
          />

          {feedEndRef && <div ref={feedEndRef} />}
        </div>
      </div>

      <MessageRail
        items={railItems}
        scrollRef={scrollRef}
        onJumpToBlock={handleJumpInternal}
      />

      {onQuoteText && (
        <SelectionToolbar
          scrollRef={scrollRef}
          onCite={(blockId, snippet) => onQuoteText(snippet, blockId)}
        />
      )}

      <TextPreviewModal
        target={previewTextAtt}
        onClose={() => setPreviewTextAtt(null)}
      />

      {!isFollowing && visibleBlocks.length > 0 && (
        <button
          type="button"
          className="v3-jump-bottom-btn"
          onClick={jumpToBottom}
          aria-label="回到底部最新消息"
        >
          {unreadCount > 0
            ? `↓ ${unreadCount} 条新消息`
            : isRunning
              ? '↓ 正在输出 · 回到底部'
              : '↓ 回到底部'}
        </button>
      )}
    </div>
  );
}
