import type {
  ApprovalDecisionKind,
  CanonicalToolEventPayload,
  HarnessKind,
  ToolTodoItem,
  WorktreeMode,
} from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, HarnessBadge } from '../../components/ui/primitives';
import {
  tasksApi,
  type ComposerChipItem,
  type ExternalPreviewMessage,
  type LazyEventDetailResponse,
  type TaskDetailResponse,
  type ThreadCheckpointItem,
} from '../../lib/api';
import {
  extractClientCodexDelegation,
  isLegacyBootstrapNoise,
  normalizeLiveToolEvent,
  TOOL_CATEGORY_META,
} from '../../lib/modelCatalog';
import type { CloudWSClient } from '../../lib/ws';
import { ApprovalCard } from '../approvals/ApprovalSheet';
import { AssistantMessageActions, UserMessageActions } from './timeline/MessageActions';
import { MessageRail, type MessageRailItem } from './timeline/MessageRail';
import { SelectionToolbar } from './timeline/SelectionToolbar';
import {
  ProposedPlanCard,
  QuestionCard,
  TodoCard,
  TurnRollupCard,
} from './timeline/StructuredCards';
import {
  extractMarkdownQuestions,
  extractQuestionsFromApproval,
  extractStructuredTool,
  type InteractiveQuestionItem,
} from './timeline/structuredTools';
import { TextPreviewModal, type TextPreviewTarget } from './timeline/TextPreviewModal';
import { TimelineFindBar } from './timeline/TimelineFindBar';
import { parseFileLineRef, sortEventsChronologically } from './timeline/timelineModel';
import { useTimelineFollow } from './timeline/useTimelineFollow';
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
      isDelegated?: boolean;
      isSteer?: boolean;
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
    }
  | {
      type: 'error';
      id: string;
      text: string;
      timestamp?: string;
    }
  | {
      type: 'divider';
      id: string;
      label: string;
      timestamp?: string;
    }
  | {
      type: 'approval';
      id: string;
      approval: TaskDetailResponse['approvals'][number];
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
      questions: InteractiveQuestionItem[];
      timestamp?: string;
    }
  | {
      type: 'plan';
      id: string;
      callId?: string;
      planMarkdown: string;
      timestamp?: string;
    };

function formatTimeHHMM(ts?: string): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatByteSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function summarizeGroupCategories(counts: Record<string, number>): string {
  const parts: string[] = [];
  for (const [catKey, count] of Object.entries(counts)) {
    if (count <= 0) continue;
    if (catKey === 'reasoning') {
      parts.push(`思考 ×${count}`);
      continue;
    }
    const meta = TOOL_CATEGORY_META[catKey] ?? TOOL_CATEGORY_META.other;
    parts.push(`${meta.label} ×${count}`);
  }
  return parts.join(' · ');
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
 * 2+ contiguous tool/reasoning items merge into a single collapsible `tool_group`.
 */
function coalesceBlocks(raw: RawTimelineEntry[]): TimelineBlock[] {
  const out: TimelineBlock[] = [];
  let pendingTools: TimelineToolEntry[] = [];

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    if (pendingTools.length === 1) {
      out.push({
        type: 'tool_single',
        id: `ts-${pendingTools[0].id}`,
        item: pendingTools[0],
      });
    } else {
      const categoryCounts: Record<string, number> = {};
      let errorCount = 0;
      for (const item of pendingTools) {
        const cat = item.kind === 'reasoning' ? 'reasoning' : item.toolMeta?.category || 'other';
        categoryCounts[cat] = (categoryCounts[cat] ?? 0) + 1;
        if (item.isError) errorCount++;
      }
      out.push({
        type: 'tool_group',
        id: `tg-${pendingTools[0].id}`,
        items: pendingTools,
        categoryCounts,
        errorCount,
        hasError: errorCount > 0,
      });
    }
    pendingTools = [];
  };

  for (const entry of raw) {
    if (entry.type === 'tool_raw') {
      pendingTools.push(entry.item);
    } else {
      flushTools();
      out.push(entry);
    }
  }
  flushTools();
  return out;
}

/**
 * Normalizes imported/external preview messages + live task events into semantic blocks.
 */
export function buildTimelineBlocks(params: {
  importedHistory?: ExternalPreviewMessage[];
  liveEvents?: TaskDetailResponse['events'];
  approvals?: TaskDetailResponse['approvals'];
  switches?: TaskDetailResponse['switches'];
  checkpoints?: ThreadCheckpointItem[];
  harness: HarnessKind;
  model?: string;
  showHistoryDivider?: boolean;
}): TimelineBlock[] {
  const raw: RawTimelineEntry[] = [];

  const appendExternal = (msgs: ExternalPreviewMessage[], prefix: string) => {
    msgs.forEach((m, idx) => {
      if (isLegacyBootstrapNoise(m)) return;

      if (m.role === 'tool') {
        const delegated = extractClientCodexDelegation(m.toolMeta?.outputPreview || m.text);
        if (delegated) {
          raw.push({
            type: 'message',
            id: `${prefix}-del-${idx}`,
            role: 'user',
            text: delegated.formatted,
            timestamp: m.timestamp,
            isDelegated: true,
          });
          return;
        }
        const structuredExt = extractStructuredTool(undefined, m.toolMeta);
        if (structuredExt.kind === 'todo' && structuredExt.todos) {
          raw.push({
            type: 'todo',
            id: `${prefix}-todo-${idx}`,
            callId: m.toolMeta?.callId,
            todos: structuredExt.todos,
            timestamp: m.timestamp,
          });
          return;
        }
        if (structuredExt.kind === 'question' && structuredExt.questions) {
          raw.push({
            type: 'question',
            id: `${prefix}-q-${idx}`,
            callId: m.toolMeta?.callId,
            questions: structuredExt.questions,
            timestamp: m.timestamp,
          });
          return;
        }
        if (structuredExt.kind === 'plan' && structuredExt.planMarkdown) {
          raw.push({
            type: 'plan',
            id: `${prefix}-plan-${idx}`,
            callId: m.toolMeta?.callId,
            planMarkdown: structuredExt.planMarkdown,
            timestamp: m.timestamp,
          });
          return;
        }
        raw.push({
          type: 'tool_raw',
          item: {
            id: `${prefix}-t-${idx}`,
            kind: 'tool',
            text: m.toolMeta?.summary || m.text || '工具执行',
            timestamp: m.timestamp,
            toolMeta: m.toolMeta,
            isError: Boolean(m.toolMeta?.isError),
          },
        });
        return;
      }

      const delegated = extractClientCodexDelegation(m.text);
      const finalText = delegated ? delegated.formatted : m.text;
      const isDelegated = Boolean(delegated) || /^\s*>\s*\*\*主控委托任务\*\*/.test(finalText);
      raw.push({
        type: 'message',
        id: `${prefix}-m-${idx}`,
        role: m.role === 'user' ? 'user' : 'assistant',
        text: finalText,
        timestamp: m.timestamp,
        harness: m.role === 'assistant' ? params.harness : undefined,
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
    const toolIndexByCallId = new Map<string, number>();
    const structuredIndexByCallId = new Map<string, number>();

    for (const ev of orderedEvents) {
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message') {
        const role = p.role === 'user' ? 'user' : 'assistant';
        const text = String(p.text ?? '');
        const evAtts = Array.isArray(p.attachments)
          ? (p.attachments as SavedEventAttachment[])
          : undefined;
        const last = raw[raw.length - 1];
        if (
          role === 'assistant' &&
          p.delta &&
          last &&
          last.type === 'message' &&
          last.role === 'assistant'
        ) {
          last.text += text;
        } else {
          raw.push({
            type: 'message',
            id: ev.id,
            role,
            text,
            timestamp: ev.createdAt,
            harness: role === 'assistant' ? params.harness : undefined,
            model: role === 'assistant' ? params.model : undefined,
            isSteer: role === 'user' ? Boolean(p.steer) : undefined,
            chips: role === 'user' && Array.isArray(p.chips) ? (p.chips as ComposerChipItem[]) : undefined,
            attachments: evAtts,
          });
        }
      } else if (ev.eventType === 'reasoning') {
        const text = String(p.text ?? '');
        const last = raw[raw.length - 1];
        if (last && last.type === 'tool_raw' && last.item.kind === 'reasoning') {
          last.item.text += text;
        } else {
          raw.push({
            type: 'tool_raw',
            item: {
              id: ev.id,
              kind: 'reasoning',
              text,
              timestamp: ev.createdAt,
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

        // Dedicated structured interactive cards (`todo`, `question`, `plan`), deduped by callId
        if (structured.kind === 'todo' && structured.todos) {
          const nextEntry: RawTimelineEntry = {
            type: 'todo',
            id: `todo-${ev.id}`,
            callId: norm.callId,
            todos: structured.todos,
            timestamp: ev.createdAt,
          };
          if (norm.callId && structuredIndexByCallId.has(norm.callId)) {
            const idx = structuredIndexByCallId.get(norm.callId)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (norm.callId) structuredIndexByCallId.set(norm.callId, nextIdx);
          }
          continue;
        }
        if (structured.kind === 'question' && structured.questions) {
          const nextEntry: RawTimelineEntry = {
            type: 'question',
            id: `q-${ev.id}`,
            callId: norm.callId,
            questions: structured.questions,
            timestamp: ev.createdAt,
          };
          if (norm.callId && structuredIndexByCallId.has(norm.callId)) {
            const idx = structuredIndexByCallId.get(norm.callId)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (norm.callId) structuredIndexByCallId.set(norm.callId, nextIdx);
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
          if (norm.callId && structuredIndexByCallId.has(norm.callId)) {
            const idx = structuredIndexByCallId.get(norm.callId)!;
            raw[idx] = nextEntry;
          } else {
            const nextIdx = raw.length;
            raw.push(nextEntry);
            if (norm.callId) structuredIndexByCallId.set(norm.callId, nextIdx);
          }
          continue;
        }

        // If an earlier event with the same callId already created a structured card, skip noisy raw result
        if (norm.callId && structuredIndexByCallId.has(norm.callId)) {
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
      } else if (ev.eventType === 'error') {
        const errMsg =
          typeof p.message === 'string' && p.message.trim()
            ? p.message
            : typeof p.error === 'string' && p.error.trim()
              ? p.error
              : JSON.stringify(p);
        raw.push({ type: 'error', id: ev.id, text: errMsg, timestamp: ev.createdAt });
      }
    }
  }

  // Chronologically interleave approvals, cross-harness switches, and turn checkpoints
  const auxEntries: Array<{ ts: number; entry: RawTimelineEntry }> = [];
  if (Array.isArray(params.approvals)) {
    for (const ap of params.approvals) {
      const ts = Date.parse(ap.requestedAt);
      auxEntries.push({
        ts: Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER,
        entry: { type: 'approval', id: `ap-${ap.id}`, approval: ap, timestamp: ap.requestedAt },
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
  // 1) If a turn has a native `user_question` approval RPC, suppress duplicate tool_call `question` cards in that turn.
  // 2) If an assistant message contains a structured Markdown questionnaire (e.g. `Q1..Qn` with `A/B` options)
  //    and the turn has no native question/user_question block, attach an interactive `question` card right below it.
  const enrichedRaw: RawTimelineEntry[] = [];
  let turnStart = 0;
  while (turnStart < dedupedRaw.length) {
    let turnEnd = turnStart + 1;
    while (turnEnd < dedupedRaw.length) {
      const nextEntry = dedupedRaw[turnEnd]!;
      if (nextEntry.type === 'message' && nextEntry.role === 'user') break;
      turnEnd++;
    }
    const slice = dedupedRaw.slice(turnStart, turnEnd);
    const hasApprovalQuestion = slice.some(
      (e) =>
        e.type === 'approval' &&
        (e.approval.category === 'user_question' ||
          Boolean(extractQuestionsFromApproval(e.approval.rawInputJson))),
    );
    const hasAnyNativeQuestion =
      hasApprovalQuestion || slice.some((e) => e.type === 'question');

    for (const entry of slice) {
      if (hasApprovalQuestion && entry.type === 'question') {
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

  const out: TimelineBlock[] = [];
  for (const b of blocks) {
    if (
      b.type === 'message' ||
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
      if (b.approval.status === 'pending' || mode !== 'zen') {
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
  onOpenFilePath,
  defaultOpen = false,
  forceExpand = false,
}: {
  item: TimelineToolEntry;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  defaultOpen?: boolean;
  forceExpand?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen || item.isError);
  const isExpanded = forceExpand || expanded;
  const [lazyDetail, setLazyDetail] = useState<LazyEventDetailResponse | null>(null);
  const [lazyErr, setLazyErr] = useState<string | null>(null);
  const [showSpinner, setShowSpinner] = useState(false);
  const [liveStreamText, setLiveStreamText] = useState('');

  const meta = item.toolMeta;
  const cat =
    item.kind === 'reasoning'
      ? { label: '思考', icon: '◌' }
      : (TOOL_CATEGORY_META[meta?.category ?? 'other'] ?? TOOL_CATEGORY_META.other);
  const summary =
    item.kind === 'reasoning'
      ? '思考过程摘要'
      : meta?.summary || item.text || meta?.toolName || '工具执行';
  const detailSeq = meta?.detailEventSeq ?? item.eventSeq;
  const needsLazyFetch = Boolean(isExpanded && meta?.outputOmitted && taskId && detailSeq !== undefined && !lazyDetail);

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
        if (!cancelled) setLazyErr(err instanceof Error ? err.message : '加载完整输出失败');
      })
      .finally(() => {
        window.clearTimeout(spinTimer);
        if (!cancelled) setShowSpinner(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(spinTimer);
    };
  }, [needsLazyFetch, taskId, detailSeq]);

  // Subscribe to 100ms-coalesced side-channel stdout/stderr while expanded & running
  useEffect(() => {
    if (!isExpanded || !isRunning || !ws || !taskId || !meta?.callId) return;
    const unsub = ws.subscribeCommandOutput(taskId, meta.callId, (delta) => {
      if (!delta.chunk) return;
      setLiveStreamText((prev) => (delta.replay ? delta.chunk : prev + delta.chunk));
    });
    return unsub;
  }, [expanded, isRunning, ws, taskId, meta?.callId]);

  const hasBody = Boolean(
    item.kind === 'reasoning' ||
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

  return (
    <div className={`v3-tool-item ${item.isError ? 'is-error' : ''}`}>
      <button
        type="button"
        className="v3-tool-row"
        disabled={!hasBody}
        onClick={() => hasBody && setExpanded((v) => !v)}
        aria-expanded={isExpanded}
      >
        <span className="v3-tool-chev">{hasBody ? (isExpanded ? '▾' : '▸') : '·'}</span>
        <span className={`v3-tool-kind ${item.isError ? 'err' : ''}`}>
          {cat.label}
        </span>
        <span className="v3-tool-summary mono" title={summary}>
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
      </button>

      {isExpanded && hasBody && (
        <div className="v3-tool-detail">
          {meta?.command && (
            <div className="v3-tool-meta-row">
              <span className="v3-tool-meta-label">命令</span>
              <code className="v3-tool-meta-code mono">{meta.command}</code>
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
                {meta.filePath}
              </button>
            </div>
          )}
          {showSpinner && (
            <div className="v3-tool-loading">
              <span className="v3-spinner" />
              <span>正在按需加载完整输出…</span>
            </div>
          )}
          {lazyErr && <div className="v3-tool-err-inline">{lazyErr}</div>}
          {displayedOutput && (
            <pre className="v3-tool-pre mono">{displayedOutput}</pre>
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
  onOpenFilePath,
  forceExpand = false,
}: {
  block: Extract<TimelineBlock, { type: 'tool_group' }>;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  forceExpand?: boolean;
}) {
  const [open, setOpen] = useState(block.hasError);
  const isOpen = forceExpand || open;
  const summaryMeta = summarizeGroupCategories(block.categoryCounts);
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
        onClick={() => setOpen((v) => !v)}
        aria-expanded={isOpen}
      >
        <span className="v3-tool-chev">{isOpen ? '▾' : '▸'}</span>
        <span className="v3-tool-group-title">
          已执行 {block.items.length} 项操作
        </span>
        {summaryMeta && <span className="v3-tool-group-breakdown mono">{summaryMeta}</span>}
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
        <div className="v3-tool-group-list">
          {block.items.map((item) => (
            <ToolStepRow
              key={item.id}
              item={item}
              taskId={taskId}
              ws={ws}
              isRunning={isRunning}
              onOpenFilePath={onOpenFilePath}
              forceExpand={forceExpand}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ResolvedApprovalReceipt({
  approval,
  forceExpand = false,
}: {
  approval: TaskDetailResponse['approvals'][number];
  forceExpand?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isOpen = forceExpand || open;
  const isAllowed = approval.status === 'allowed';
  const timeStr = formatTimeHHMM(approval.resolvedAt || approval.requestedAt);
  const hasDetail = Boolean(approval.commandText || approval.filePath || approval.decisionNote);

  return (
    <div className={`v3-approval-receipt ${isAllowed ? 'allowed' : 'denied'}`}>
      <button
        type="button"
        className="v3-approval-receipt-head"
        disabled={!hasDetail}
        onClick={() => hasDetail && setOpen((v) => !v)}
        aria-expanded={isOpen}
      >
        <span className="v3-tool-chev">{hasDetail ? (isOpen ? '▾' : '▸') : '·'}</span>
        <span className={`v3-approval-receipt-status ${isAllowed ? 'ok' : 'err'}`}>
          {isAllowed ? '✓ 已允许' : '✕ 已拒绝'}
        </span>
        <span className="v3-approval-receipt-title">{approval.title}</span>
        {timeStr && <span className="v3-msg-time mono">{timeStr}</span>}
      </button>
      {isOpen && hasDetail && (
        <div className="v3-approval-receipt-body">
          {(approval.commandText || approval.filePath) && (
            <pre className="v3-tool-pre mono">{approval.commandText || approval.filePath}</pre>
          )}
          {approval.decisionNote && (
            <div className="v3-approval-receipt-note">备注：{approval.decisionNote}</div>
          )}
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
}: {
  blockId: string;
  text: string;
  forceExpand: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string) => void;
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
        />
      </div>
      {shouldFold && !forceExpand && (
        <div className="v3-user-fold-bar">
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : `展开全文 (${lineCount} 行)`}
          </button>
        </div>
      )}
    </div>
  );
}

export interface ConversationTimelineProps {
  blocks: TimelineBlock[];
  viewMode: TimelineViewMode;
  threadKey?: string;
  taskId?: string | null;
  taskMode?: WorktreeMode;
  checkpoints?: ThreadCheckpointItem[];
  harness: HarnessKind;
  isRunning?: boolean;
  ws?: CloudWSClient | null;
  emptyText: string;
  loading?: boolean;
  loadingText?: string;
  onDecideApproval?: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onSelectThread?: (taskId: string) => void;
  onOpenTurnDiff?: (turnSeq: number) => void;
  onZoomImage: (src: string, alt?: string) => void;
  onQuoteText?: (snippet: string, blockId?: string) => void;
  onReplyMessage?: (blockId: string, text: string) => void;
  onRewindAndEdit?: (
    turnSeq: number,
    restoreFiles: boolean,
    restoreDraft: { text: string; chips?: ComposerChipItem[] },
  ) => Promise<void>;
  onForkFromEvent?: (eventId: string) => Promise<void>;
  onSendDirect?: (text: string) => Promise<void>;
  onJumpToBlock?: (blockId: string) => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  feedEndRef?: RefObject<HTMLDivElement | null>;
}

export function ConversationTimeline({
  blocks,
  viewMode,
  threadKey = 'default',
  taskId,
  taskMode,
  checkpoints = [],
  harness,
  isRunning = false,
  ws,
  emptyText,
  loading = false,
  loadingText = '正在加载历史对话记录…',
  onDecideApproval,
  onOpenFilePath,
  onSelectThread,
  onOpenTurnDiff,
  onZoomImage,
  onQuoteText,
  onReplyMessage,
  onRewindAndEdit,
  onForkFromEvent,
  onSendDirect,
  onJumpToBlock,
  scrollRef: externalScrollRef,
  feedEndRef,
}: ConversationTimelineProps) {
  const [findOpen, setFindOpen] = useState(false);
  const [previewTextAtt, setPreviewTextAtt] = useState<TextPreviewTarget | null>(null);

  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = externalScrollRef ?? internalScrollRef;
  const innerRef = useRef<HTMLDivElement | null>(null);

  const effectiveViewMode: TimelineViewMode = findOpen ? 'showAll' : viewMode;

  const visibleBlocks = useMemo(
    () => filterTimelineBlocks(blocks, effectiveViewMode),
    [blocks, effectiveViewMode],
  );

  const { isFollowing, unreadCount, jumpToBottom } = useTimelineFollow({
    scrollRef,
    innerRef,
    threadKey,
    blockCount: visibleBlocks.length,
  });

  const handleJumpInternal = useCallback(
    (blockId: string) => {
      if (onJumpToBlock) {
        onJumpToBlock(blockId);
        return;
      }
      const root = scrollRef.current;
      if (!root) return;
      const target = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`);
      if (!target) return;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.classList.add('v3-block-flash');
      window.setTimeout(() => target.classList.remove('v3-block-flash'), 1800);
    },
    [onJumpToBlock, scrollRef],
  );

  const railItems = useMemo<MessageRailItem[]>(() => {
    const list: MessageRailItem[] = [];
    for (const b of visibleBlocks) {
      if (b.type === 'message' && b.role === 'user') {
        list.push({
          id: b.id,
          preview: b.text || '（附件消息）',
          index: list.length,
        });
      }
    }
    return list;
  }, [visibleBlocks]);

  const { latestReasoningText, lastUserMessageTs } = useMemo(() => {
    let lastReasoning: string | null = null;
    let lastUserTs: string | null = null;
    for (const b of blocks) {
      if (b.type === 'message' && b.role === 'user' && b.timestamp) {
        lastUserTs = b.timestamp;
      } else if (b.type === 'tool_single' && b.item.kind === 'reasoning' && b.item.text) {
        lastReasoning = b.item.text;
      } else if (b.type === 'tool_group') {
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
      if (b.type === 'question') return b.id;
    }
    return null;
  }, [visibleBlocks, onSendDirect]);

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
        open={findOpen}
        onOpenChange={setFindOpen}
        containerRef={innerRef}
        contentVersion={visibleBlocks.length}
      />

      <div ref={scrollRef} className={`v3-timeline-scroll ${effectiveViewMode === 'zen' ? 'zen' : ''}`}>
        <div ref={innerRef} className="v3-timeline-inner">
          {loading && visibleBlocks.length === 0 ? (
            <div className="cc-feed-empty">{loadingText}</div>
          ) : visibleBlocks.length === 0 ? (
            <div className="cc-feed-empty">{emptyText}</div>
          ) : (
            visibleBlocks.map((block) => {
              if (block.type === 'divider') {
                return (
                  <div key={block.id} data-block-id={block.id} className="cc-history-divider">
                    <span>{block.label}</span>
                  </div>
                );
              }

              if (block.type === 'error') {
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <Banner tone="error">{block.text}</Banner>
                  </div>
                );
              }

              if (block.type === 'switch') {
                return (
                  <div key={block.id} data-block-id={block.id} className="cc-banner cc-banner-info">
                    已从 <strong>{block.sw.fromHarness}</strong> 切换至{' '}
                    <strong>{block.sw.toHarness}</strong>（{block.sw.reason}）· 沿用同一 worktree
                  </div>
                );
              }

              if (block.type === 'approval') {
                const ap = block.approval;
                const apQuestions = extractQuestionsFromApproval(ap.rawInputJson);
                if (apQuestions && apQuestions.length > 0) {
                  return (
                    <div
                      key={block.id}
                      data-block-id={block.id}
                      className={ap.status === 'pending' ? 'v3-security-surface' : undefined}
                      data-security-surface={ap.status === 'pending' ? 'true' : undefined}
                    >
                      <QuestionCard
                        questions={apQuestions}
                        interactive={ap.status === 'pending' && Boolean(onDecideApproval)}
                        resolvedNote={ap.decisionNote}
                        forceExpand={findOpen}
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
                    <div
                      key={block.id}
                      data-block-id={block.id}
                      className="v3-security-surface"
                      data-security-surface="true"
                    >
                      {onDecideApproval && <ApprovalCard approval={ap} onDecide={onDecideApproval} />}
                    </div>
                  );
                }
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <ResolvedApprovalReceipt approval={ap} forceExpand={findOpen} />
                  </div>
                );
              }

              if (block.type === 'turn_rollup') {
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <TurnRollupCard
                      checkpoint={block.checkpoint}
                      onOpenTurnDiff={onOpenTurnDiff}
                    />
                  </div>
                );
              }

              if (block.type === 'todo') {
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <TodoCard todos={block.todos} />
                  </div>
                );
              }

              if (block.type === 'plan') {
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <ProposedPlanCard
                      blockId={block.id}
                      planMarkdown={block.planMarkdown}
                      isTaskMode={isTaskMode}
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                      onSendDirect={onSendDirect}
                      onQuoteText={onQuoteText}
                    />
                  </div>
                );
              }

              if (block.type === 'question') {
                const isActiveQuestion = block.id === interactiveQuestionBlockId;
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <QuestionCard
                      questions={block.questions}
                      interactive={isActiveQuestion}
                      disabledReason={
                        isRunning && isActiveQuestion ? '等待模型本轮输出完成后提交…' : undefined
                      }
                      forceExpand={findOpen}
                      onSendDirect={onSendDirect}
                    />
                  </div>
                );
              }

              if (block.type === 'tool_group') {
                return (
                  <div key={block.id} data-block-id={block.id}>
                    <SemanticToolGroup
                      block={block}
                      taskId={taskId}
                      ws={ws}
                      isRunning={isRunning}
                      onOpenFilePath={onOpenFilePath}
                      forceExpand={findOpen}
                    />
                  </div>
                );
              }

              if (block.type === 'tool_single') {
                return (
                  <div key={block.id} data-block-id={block.id} className="v3-tool-group single">
                    <ToolStepRow
                      item={block.item}
                      taskId={taskId}
                      ws={ws}
                      isRunning={isRunning}
                      onOpenFilePath={onOpenFilePath}
                      forceExpand={findOpen}
                    />
                  </div>
                );
              }

              const timeStr = formatTimeHHMM(block.timestamp);

              if (block.role === 'user') {
                return (
                  <div
                    key={block.id}
                    className={`v3-msg-user-wrap ${block.isDelegated ? 'delegated' : ''}`}
                  >
                    <article
                      data-block-id={block.id}
                      className={`v3-msg-user ${block.isDelegated ? 'delegated' : ''}`}
                    >
                      {(block.isDelegated || block.isSteer) && (
                        <div className="v3-msg-meta">
                          {block.isDelegated && <span className="v3-msg-author">主控委托</span>}
                          {block.isDelegated && <span className="v3-origin-tag">Subagent</span>}
                          {block.isSteer && (
                            <span className="v3-origin-tag v3-steer-tag">⚡ Steer 纠偏</span>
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
                              <span>@</span>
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
                              <span>📁</span>
                              <span>{ch.label}</span>
                            </span>
                          );
                        }
                        if (ch.kind === 'thread') {
                          const tid = ch.value || ch.label;
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              className="v3-msg-chip clickable"
                              title={`跳转到会话：${fullTip}`}
                              onClick={() => onSelectThread?.(tid)}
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
                          <span
                            key={ch.id}
                            className={`v3-msg-chip kind-${ch.kind}`}
                            title={fullTip}
                          >
                            <span>{icon}</span>
                            <span className="v3-msg-chip-lbl">{ch.label}</span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {block.text && (
                    <CollapsibleUserBody
                      blockId={block.id}
                      text={block.text}
                      forceExpand={findOpen}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                    />
                  )}
                  {Array.isArray(block.images) && block.images.length > 0 && (
                    <div className="cc-msg-images">
                      {block.images.map((img, ii) => (
                        <button
                          key={ii}
                          type="button"
                          className="cc-msg-img-card"
                          onClick={() => onZoomImage(img.dataUrl, `历史图片 #${ii + 1}`)}
                          title="点击放大查看图片"
                        >
                          <img src={img.dataUrl} alt={`历史图片 ${ii + 1}`} />
                        </button>
                      ))}
                    </div>
                  )}
                  {Array.isArray(block.attachments) && block.attachments.length > 0 && (
                    <div className="cc-msg-images">
                      {block.attachments.map((att, ai) =>
                        att.dataUrl ? (
                          <button
                            key={ai}
                            type="button"
                            className="cc-msg-img-card"
                            onClick={() => onZoomImage(att.dataUrl!, att.name)}
                            title={`点击放大查看：${att.name || '图片'}`}
                          >
                            <img src={att.dataUrl} alt={att.name || 'attachment'} />
                            <span className="cc-msg-img-name mono">{att.name || 'image'}</span>
                          </button>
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
                            <span>📄</span>
                            <span>{att.name || 'file'}</span>
                          </button>
                        ) : (
                          <Badge key={ai} tone="blue">
                            📎 {att.name || 'file'}
                          </Badge>
                        ),
                      )}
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
                        onReply={onReplyMessage}
                        onRewindAndEdit={onRewindAndEdit}
                      />
                      {timeStr && <span className="v3-msg-time mono">{timeStr}</span>}
                    </div>
                  </div>
                );
              }

            return (
              <article
                key={block.id}
                data-block-id={block.id}
                className="v3-msg-assistant"
              >
                <div className="v3-msg-assistant-head">
                  <HarnessBadge kind={block.harness ?? harness} />
                  {block.model && <span className="v3-msg-model mono">{block.model}</span>}
                  {timeStr && <span className="v3-msg-time mono">{timeStr}</span>}
                </div>
                {block.text && (
                  <div data-msg-body={block.id}>
                    <MarkdownContent
                      text={block.text}
                      onOpenFilePath={onOpenFilePath}
                      onZoomImage={onZoomImage}
                    />
                  </div>
                )}
                {Array.isArray(block.images) && block.images.length > 0 && (
                  <div className="cc-msg-images">
                    {block.images.map((img, ii) => (
                      <button
                        key={ii}
                        type="button"
                        className="cc-msg-img-card"
                        onClick={() => onZoomImage(img.dataUrl, `历史图片 #${ii + 1}`)}
                        title="点击放大查看图片"
                      >
                        <img src={img.dataUrl} alt={`历史图片 ${ii + 1}`} />
                      </button>
                    ))}
                  </div>
                )}
                <AssistantMessageActions
                  blockId={block.id}
                  text={block.text}
                  isLatest={block.id === latestAssistantBlockId}
                  isTaskMode={isTaskMode}
                  onReply={onReplyMessage}
                  onScrollToTop={() => scrollBlockToTop(block.id)}
                  onForkFromEvent={onForkFromEvent}
                />
              </article>
            );
          })
        )}

          <WorkingStatusRow
            isRunning={isRunning}
            latestReasoningText={latestReasoningText}
            turnStartedAt={lastUserMessageTs}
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
          {unreadCount > 0 ? `↓ ${unreadCount} 条新消息` : '↓ 回到底部'}
        </button>
      )}
    </div>
  );
}
