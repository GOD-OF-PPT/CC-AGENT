import type {
  ApprovalDecisionKind,
  CanonicalToolEventPayload,
  HarnessKind,
} from '@cc-agent/protocol';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, HarnessBadge } from '../../components/ui/primitives';
import {
  tasksApi,
  type ComposerChipItem,
  type ExternalPreviewMessage,
  type LazyEventDetailResponse,
  type TaskDetailResponse,
} from '../../lib/api';
import {
  extractClientCodexDelegation,
  isLegacyBootstrapNoise,
  normalizeLiveToolEvent,
  TOOL_CATEGORY_META,
} from '../../lib/modelCatalog';
import type { CloudWSClient } from '../../lib/ws';
import { ApprovalCard } from '../approvals/ApprovalSheet';
import { parseFileLineRef, sortEventsChronologically } from './timeline/timelineModel';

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
    }
  | {
      type: 'divider';
      id: string;
      label: string;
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

/**
 * Coalesces raw normalized items into semantic blocks:
 * 2+ contiguous tool/reasoning items merge into a single collapsible `tool_group`.
 */
function coalesceBlocks(
  raw: Array<
    | Extract<TimelineBlock, { type: 'message' | 'error' | 'divider' }>
    | { type: 'tool_raw'; item: TimelineToolEntry }
  >,
): TimelineBlock[] {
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
  harness: HarnessKind;
  model?: string;
  showHistoryDivider?: boolean;
}): TimelineBlock[] {
  const raw: Array<
    | Extract<TimelineBlock, { type: 'message' | 'error' | 'divider' }>
    | { type: 'tool_raw'; item: TimelineToolEntry }
  > = [];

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
        const seqCandidate = norm.detailEventSeq ?? (ev.seq > 0 ? ev.seq : undefined);
        if (norm.callId && toolIndexByCallId.has(norm.callId)) {
          const idx = toolIndexByCallId.get(norm.callId)!;
          const existing = raw[idx];
          if (existing?.type === 'tool_raw' && existing.item.toolMeta) {
            const mergedMeta: CanonicalToolEventPayload = {
              ...existing.item.toolMeta,
              ...norm,
              command: norm.command || existing.item.toolMeta.command,
              filePath: norm.filePath || existing.item.toolMeta.filePath,
              outputPreview: norm.outputPreview || existing.item.toolMeta.outputPreview,
              isError: Boolean(norm.isError || existing.item.toolMeta.isError),
              outputOmitted: Boolean(norm.outputOmitted || existing.item.toolMeta.outputOmitted),
              outputByteSize: norm.outputByteSize ?? existing.item.toolMeta.outputByteSize,
              detailEventSeq: norm.detailEventSeq ?? existing.item.toolMeta.detailEventSeq ?? seqCandidate,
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
            text: norm.summary,
            timestamp: ev.createdAt,
            toolMeta: {
              ...norm,
              ...(seqCandidate !== undefined && !norm.detailEventSeq ? { detailEventSeq: seqCandidate } : {}),
            },
            eventSeq: seqCandidate,
            isError: Boolean(norm.isError),
          },
        });
        if (norm.callId) {
          toolIndexByCallId.set(norm.callId, nextIdx);
        }
      } else if (ev.eventType === 'error') {
        const errMsg =
          typeof p.message === 'string' && p.message.trim()
            ? p.message
            : typeof p.error === 'string' && p.error.trim()
              ? p.error
              : JSON.stringify(p);
        raw.push({ type: 'error', id: ev.id, text: errMsg });
      }
    }
  }

  return coalesceBlocks(raw);
}

/**
 * Applies the 4-tier Activity Log denoising view mode.
 * Safety invariant: `error` blocks are NEVER filtered out in any mode.
 */
export function filterTimelineBlocks(
  blocks: TimelineBlock[],
  mode: TimelineViewMode,
): TimelineBlock[] {
  if (mode === 'showAll') return blocks;

  const out: TimelineBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'message' || b.type === 'error') {
      out.push(b);
      continue;
    }
    if (b.type === 'divider') {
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
}: {
  item: TimelineToolEntry;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen || item.isError);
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
    if (!expanded || !isRunning || !ws || !taskId || !meta?.callId) return;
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
        aria-expanded={expanded}
      >
        <span className="v3-tool-chev">{hasBody ? (expanded ? '▾' : '▸') : '·'}</span>
        <span className={`v3-tool-kind ${item.isError ? 'err' : ''}`}>
          {cat.label}
        </span>
        <span className="v3-tool-summary mono" title={summary}>
          {summary}
        </span>
        {meta?.outputOmitted && meta.outputByteSize && !lazyDetail && (
          <span className="v3-tool-size mono">{formatByteSize(meta.outputByteSize)}</span>
        )}
        {item.isError && <span className="v3-tool-err-tag">失败</span>}
      </button>

      {expanded && hasBody && (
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
}: {
  block: Extract<TimelineBlock, { type: 'tool_group' }>;
  taskId?: string | null;
  ws?: CloudWSClient | null;
  isRunning?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
}) {
  const [open, setOpen] = useState(block.hasError);
  const summaryMeta = summarizeGroupCategories(block.categoryCounts);

  return (
    <div className={`v3-tool-group ${block.hasError ? 'has-error' : ''}`}>
      <button
        type="button"
        className="v3-tool-group-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="v3-tool-chev">{open ? '▾' : '▸'}</span>
        <span className="v3-tool-group-title">
          已执行 {block.items.length} 项操作
        </span>
        {summaryMeta && <span className="v3-tool-group-breakdown mono">{summaryMeta}</span>}
        <span className="v3-tool-group-right">
          {block.hasError && (
            <span className="v3-tool-err-tag">{block.errorCount} 项失败</span>
          )}
        </span>
      </button>

      {open && (
        <div className="v3-tool-group-list">
          {block.items.map((item) => (
            <ToolStepRow
              key={item.id}
              item={item}
              taskId={taskId}
              ws={ws}
              isRunning={isRunning}
              onOpenFilePath={onOpenFilePath}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface ConversationTimelineProps {
  blocks: TimelineBlock[];
  viewMode: TimelineViewMode;
  taskId?: string | null;
  harness: HarnessKind;
  isRunning?: boolean;
  ws?: CloudWSClient | null;
  switches?: TaskDetailResponse['switches'];
  approvals?: TaskDetailResponse['approvals'];
  emptyText: string;
  loading?: boolean;
  loadingText?: string;
  onDecideApproval?: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onSelectThread?: (taskId: string) => void;
  onZoomImage: (src: string, alt?: string) => void;
  onQuoteText?: (snippet: string) => void;
  feedEndRef?: RefObject<HTMLDivElement | null>;
}

export function ConversationTimeline({
  blocks,
  viewMode,
  taskId,
  harness,
  isRunning = false,
  ws,
  switches = [],
  approvals = [],
  emptyText,
  loading = false,
  loadingText = '正在加载历史对话记录…',
  onDecideApproval,
  onOpenFilePath,
  onSelectThread,
  onZoomImage,
  onQuoteText,
  feedEndRef,
}: ConversationTimelineProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [quoteSel, setQuoteSel] = useState<{ blockId: string; text: string } | null>(null);

  const visibleBlocks = useMemo(
    () => filterTimelineBlocks(blocks, viewMode),
    [blocks, viewMode],
  );

  // Safety invariant: pending approvals are NEVER hidden in any mode (including Zen & hideAll)
  const visibleApprovals = useMemo(
    () =>
      viewMode === 'zen'
        ? approvals.filter((a) => a.status === 'pending')
        : approvals,
    [approvals, viewMode],
  );

  const visibleSwitches = viewMode === 'zen' ? [] : switches;

  function copyMessage(id: string, text: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  }

  function handleAssistantSelection(blockId: string) {
    if (!onQuoteText) return;
    const raw = window.getSelection()?.toString().trim() ?? '';
    if (raw.length >= 6 && raw.length <= 1600) {
      setQuoteSel({ blockId, text: raw });
    } else if (quoteSel?.blockId === blockId) {
      setQuoteSel(null);
    }
  }

  return (
    <div className={`v3-timeline-scroll ${viewMode === 'zen' ? 'zen' : ''}`}>
      <div className="v3-timeline-inner">
        {loading && visibleBlocks.length === 0 ? (
          <div className="cc-feed-empty">{loadingText}</div>
        ) : visibleBlocks.length === 0 && visibleApprovals.length === 0 ? (
          <div className="cc-feed-empty">{emptyText}</div>
        ) : (
          visibleBlocks.map((block) => {
            if (block.type === 'divider') {
              return (
                <div key={block.id} className="cc-history-divider">
                  <span>{block.label}</span>
                </div>
              );
            }

            if (block.type === 'error') {
              return (
                <Banner key={block.id} tone="error">
                  {block.text}
                </Banner>
              );
            }

            if (block.type === 'tool_group') {
              return (
                <SemanticToolGroup
                  key={block.id}
                  block={block}
                  taskId={taskId}
                  ws={ws}
                  isRunning={isRunning}
                  onOpenFilePath={onOpenFilePath}
                />
              );
            }

            if (block.type === 'tool_single') {
              return (
                <div key={block.id} className="v3-tool-group single">
                  <ToolStepRow
                    item={block.item}
                    taskId={taskId}
                    ws={ws}
                    isRunning={isRunning}
                    onOpenFilePath={onOpenFilePath}
                  />
                </div>
              );
            }

            const timeStr = formatTimeHHMM(block.timestamp);

            if (block.role === 'user') {
              return (
                <article key={block.id} className={`v3-msg-user ${block.isDelegated ? 'delegated' : ''}`}>
                  <div className="v3-msg-meta">
                    <span className="v3-msg-author">{block.isDelegated ? '主控委托' : '你'}</span>
                    {block.isDelegated && <span className="v3-origin-tag">Subagent</span>}
                    {block.isSteer && <span className="v3-origin-tag v3-steer-tag">⚡ Steer 纠偏</span>}
                    {timeStr && <span className="v3-msg-time mono">{timeStr}</span>}
                  </div>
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
                    <MarkdownContent
                      text={block.text}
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
                        ) : (
                          <Badge key={ai} tone="blue">
                            📎 {att.name || 'file'}
                          </Badge>
                        ),
                      )}
                    </div>
                  )}
                </article>
              );
            }

            return (
              <article
                key={block.id}
                className="v3-msg-assistant"
                onMouseUp={() => handleAssistantSelection(block.id)}
              >
                <div className="v3-msg-assistant-head">
                  <HarnessBadge kind={block.harness ?? harness} />
                  {block.model && <span className="v3-msg-model mono">{block.model}</span>}
                  {timeStr && <span className="v3-msg-time mono">{timeStr}</span>}
                  {onQuoteText && quoteSel?.blockId === block.id && (
                    <button
                      type="button"
                      className="v3-quote-pill"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onQuoteText(quoteSel.text);
                        setQuoteSel(null);
                        window.getSelection()?.removeAllRanges();
                      }}
                      title="将选中的文本作为引用 Chip 插入底部输入框"
                    >
                      ❝ 引用选中内容
                    </button>
                  )}
                  {block.text && (
                    <button
                      type="button"
                      className="v3-msg-copy-btn"
                      onClick={() => copyMessage(block.id, block.text)}
                      title="复制本条回复"
                    >
                      {copiedId === block.id ? '已复制' : '复制'}
                    </button>
                  )}
                </div>
                {block.text && (
                  <MarkdownContent
                    text={block.text}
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
              </article>
            );
          })
        )}

        {visibleSwitches.map((sw) => (
          <div key={sw.id} className="cc-banner cc-banner-info">
            已从 <strong>{sw.fromHarness}</strong> 切换至 <strong>{sw.toHarness}</strong>（{sw.reason}）· 沿用同一 worktree
          </div>
        ))}

        {visibleApprovals.map((ap) => (
          <div
            key={ap.id}
            className={ap.status === 'pending' ? 'v3-security-surface' : undefined}
            data-security-surface={ap.status === 'pending' ? 'true' : undefined}
          >
            {onDecideApproval && <ApprovalCard approval={ap} onDecide={onDecideApproval} />}
          </div>
        ))}

        {feedEndRef && <div ref={feedEndRef} />}
      </div>
    </div>
  );
}
