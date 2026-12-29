import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { CloseIcon } from '../../../components/ui/icons';
import {
  usageApi,
  type TaskDetailResponse,
  type TaskUsageSummaryResponse,
} from '../../../lib/api';
import { attachTouchScrollGuard, VISUAL_VIEWPORT_EVENT, useBackDismiss } from '../../../lib/mobileTouch';
import { formatUiError } from '../../../lib/uiError';
import { isTopmostModalContainer } from '../../../lib/useModalFocus';

export interface ContextUsageSummary {
  usedTokens: number;
  windowTokens: number;
  percent: number;
  isWarning: boolean;
  isOverLimit?: boolean;
  isEstimatedWindow?: boolean;
}

const DEFAULT_CONTEXT_WINDOW: Record<HarnessKind, number> = {
  codex: 272_000,
  claude: 200_000,
  droid: 200_000,
  antigravity: 1_000_000,
  dsh: 131_072,
  pty: 200_000,
};

function positiveNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function nonNegNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Parses the latest `usage` event payload across Codex, Claude, Droid & Antigravity shapes.
 */
export function extractContextUsage(
  payload: Record<string, unknown> | null | undefined,
  harness: HarnessKind,
): ContextUsageSummary | null {
  if (!payload || typeof payload !== 'object') return null;

  const defaultWindow = DEFAULT_CONTEXT_WINDOW[harness] ?? 200_000;
  const tokenUsage =
    payload.tokenUsage && typeof payload.tokenUsage === 'object'
      ? (payload.tokenUsage as Record<string, unknown>)
      : undefined;
  const tokenUsageLast =
    tokenUsage?.last && typeof tokenUsage.last === 'object'
      ? (tokenUsage.last as Record<string, unknown>)
      : undefined;
  const nestedUsage =
    payload.usage && typeof payload.usage === 'object'
      ? (payload.usage as Record<string, unknown>)
      : undefined;
  const acpUpdate =
    payload.update && typeof payload.update === 'object'
      ? (payload.update as Record<string, unknown>)
      : undefined;

  const explicitWindowTokens =
    positiveNum(payload.modelContextWindow) ??
    positiveNum(payload.model_context_window) ??
    positiveNum(tokenUsage?.modelContextWindow) ??
    positiveNum(tokenUsage?.model_context_window) ??
    positiveNum(payload.contextWindow) ??
    positiveNum(payload.context_window) ??
    positiveNum(nestedUsage?.contextWindow) ??
    positiveNum(nestedUsage?.context_window) ??
    positiveNum(acpUpdate?.size) ??
    positiveNum(payload.size);
  const windowTokens = explicitWindowTokens ?? defaultWindow;

  let usedTokens = 0;

  // 1. Codex `tokenUsage.last.totalTokens` / `total_tokens`
  if (tokenUsageLast) {
    const direct =
      positiveNum(tokenUsageLast.totalTokens) ?? positiveNum(tokenUsageLast.total_tokens);
    if (direct) {
      usedTokens = direct;
    } else {
      usedTokens =
        nonNegNum(tokenUsageLast.inputTokens) +
        nonNegNum(tokenUsageLast.input_tokens) +
        nonNegNum(tokenUsageLast.cachedInputTokens) +
        nonNegNum(tokenUsageLast.cached_input_tokens) +
        nonNegNum(tokenUsageLast.outputTokens) +
        nonNegNum(tokenUsageLast.output_tokens);
    }
  }

  // 2. Top-level or nested `usage` Claude / Droid / Codex flat format
  if (usedTokens <= 0) {
    const src = nestedUsage ?? payload;
    const claudeSum =
      nonNegNum(src.input_tokens) +
      nonNegNum(src.cache_creation_input_tokens) +
      nonNegNum(src.cache_read_input_tokens) +
      nonNegNum(src.output_tokens);
    const camelSum =
      nonNegNum(src.inputTokens) +
      nonNegNum(src.cacheCreationInputTokens) +
      nonNegNum(src.cacheReadInputTokens) +
      nonNegNum(src.cachedInputTokens) +
      nonNegNum(src.outputTokens);
    const directTotal = positiveNum(src.totalTokens) ?? positiveNum(src.total_tokens);

    if (claudeSum > 0) {
      usedTokens = claudeSum;
    } else if (directTotal) {
      usedTokens = directTotal;
    } else if (camelSum > 0) {
      usedTokens = camelSum;
    } else {
      const acpUsed = positiveNum(acpUpdate?.used) ?? positiveNum(payload.used);
      if (acpUsed) usedTokens = acpUsed;
    }
  }

  if (usedTokens <= 0) return null;

  const isOverLimit = usedTokens > windowTokens;
  const percent = Math.min(100, Math.round((usedTokens / windowTokens) * 100));
  return {
    usedTokens,
    windowTokens,
    percent,
    isWarning: percent >= 80 || isOverLimit,
    isOverLimit,
    isEstimatedWindow: explicitWindowTokens === undefined,
  };
}

export function extractLatestContextUsage(
  events: TaskDetailResponse['events'] | undefined,
  harness: HarnessKind,
): ContextUsageSummary | null {
  if (!Array.isArray(events) || events.length === 0) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'usage') continue;
    const parsed = extractContextUsage(ev.payload as Record<string, unknown>, harness);
    if (parsed) return parsed;
  }
  return null;
}

export function formatTokensShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function ContextUsageRing({
  usage,
  taskId,
  onCompact,
  onOpenUsageAnalytics,
  busy = false,
}: {
  usage: ContextUsageSummary | null;
  taskId?: string;
  onCompact?: () => void;
  onOpenUsageAnalytics?: () => void;
  busy?: boolean;
}) {
  const popoverId = useId();
  const [open, setOpen] = useState(false);
  const [taskUsage, setTaskUsage] = useState<TaskUsageSummaryResponse | null>(null);
  const [taskUsageLoading, setTaskUsageLoading] = useState(false);
  const [taskUsageError, setTaskUsageError] = useState<string | null>(null);
  const [taskUsageReloadSeq, setTaskUsageReloadSeq] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const taskUsageSeqRef = useRef(0);
  const backdropSwallowCleanupRef = useRef<(() => void) | null>(null);
  const [popPos, setPopPos] = useState<{
    left: number;
    top: number;
    openBelow: boolean;
    maxHeight: number;
  } | null>(null);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const armBackdropClickSwallow = useCallback((armedBackdrop: Element) => {
    backdropSwallowCleanupRef.current?.();
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('click', onClickCapture, true);
      if (backdropSwallowCleanupRef.current === cleanup) {
        backdropSwallowCleanupRef.current = null;
      }
    };
    const onClickCapture = (clickEv: MouseEvent) => {
      cleanup();
      if (clickEv.target === armedBackdrop) {
        clickEv.preventDefault();
        clickEv.stopPropagation();
      }
    };
    document.addEventListener('click', onClickCapture, true);
    timer = window.setTimeout(cleanup, 400);
    backdropSwallowCleanupRef.current = cleanup;
  }, []);

  useEffect(() => {
    return () => {
      backdropSwallowCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!usage && open) {
      setOpen(false);
    }
  }, [usage, open]);

  useBackDismiss(open, () => closePopover(false), 'context-usage-popover');

  useEffect(() => {
    taskUsageSeqRef.current += 1;
    setTaskUsage(null);
    setTaskUsageError(null);
    setTaskUsageLoading(false);
  }, [taskId]);

  useEffect(() => {
    if (!open || !taskId) {
      setTaskUsageLoading(false);
      return;
    }
    const seq = ++taskUsageSeqRef.current;
    setTaskUsageLoading(true);
    setTaskUsageError(null);
    void usageApi
      .taskSummary(taskId)
      .then((res) => {
        if (taskUsageSeqRef.current === seq) {
          setTaskUsage(res);
          setTaskUsageError(null);
        }
      })
      .catch((err) => {
        if (taskUsageSeqRef.current === seq) {
          setTaskUsageError(formatUiError(err, '读取本会话累计账单失败'));
        }
      })
      .finally(() => {
        if (taskUsageSeqRef.current === seq) {
          setTaskUsageLoading(false);
        }
      });
    return () => {
      taskUsageSeqRef.current += 1;
    };
  }, [open, taskId, taskUsageReloadSeq]);

  useLayoutEffect(() => {
    if (!open || !wrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = (e?: Event) => {
      if (
        e?.type === 'scroll' &&
        popoverRef.current &&
        e.target instanceof Node &&
        popoverRef.current.contains(e.target)
      ) {
        return;
      }
      if (!wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw =
        vv && typeof vv.width === 'number' && Number.isFinite(vv.width) && vv.width > 0
          ? Math.round(vv.width)
          : window.innerWidth || 1280;
      const vh =
        vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
          ? Math.round(vv.height)
          : window.innerHeight || 800;
      const offsetLeft =
        vv && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft)
          ? Math.round(vv.offsetLeft)
          : 0;
      const offsetTop =
        vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop)
          ? Math.round(vv.offsetTop)
          : 0;
      const margin = 10;
      const maxHeight = Math.max(120, vh - margin * 2);
      const popRect = popoverRef.current?.getBoundingClientRect();
      const popW =
        popRect && popRect.width > 20
          ? Math.min(Math.ceil(popRect.width), Math.max(120, vw - margin * 2))
          : Math.min(taskId ? 338 : 220, Math.max(120, vw - margin * 2));
      const rawH = popRect && popRect.height > 20 ? Math.ceil(popRect.height) : taskId ? 310 : 140;
      const popH = Math.min(maxHeight, rawH);
      const left = Math.max(
        offsetLeft + margin,
        Math.min(offsetLeft + vw - popW - margin, rect.right - popW),
      );
      const spaceAbove = rect.top - (offsetTop + margin) - 6;
      const spaceBelow = offsetTop + vh - margin - rect.bottom - 6;
      const openBelow = spaceAbove < popH && spaceBelow > spaceAbove;
      const top = openBelow
        ? Math.max(offsetTop + margin, Math.min(offsetTop + vh - margin - popH, rect.bottom + 6))
        : Math.min(offsetTop + vh - margin, Math.max(offsetTop + margin + popH, rect.top - 6));
      setPopPos({ left, top, openBelow, maxHeight });
    };
    update();
    const raf = window.requestAnimationFrame(() => update());
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(() => update());
      ro.observe(popoverRef.current);
    }
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [
    open,
    usage?.isWarning,
    usage?.isOverLimit,
    Boolean(onCompact),
    taskId,
    taskUsageLoading,
    Boolean(taskUsageError),
    taskUsage?.totals.turns,
    taskUsage?.totals.totalTokens,
  ]);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      const btn = popoverRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])');
      if (btn) {
        btn.focus();
      } else {
        popoverRef.current?.focus();
      }
    });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        if (target instanceof Element && target.matches('.v3-modal-backdrop')) {
          armBackdropClickSwallow(target);
        }
        closePopover(false);
      }
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      if (!isTopmostModalContainer(triggerRef.current ?? popoverRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    };
    const detachTouch = popoverRef.current
      ? attachTouchScrollGuard(popoverRef.current, { allowSelfVerticalScroll: true })
      : undefined;
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      window.cancelAnimationFrame(raf);
      detachTouch?.();
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [open, closePopover, armBackdropClickSwallow]);

  if (!usage) return null;

  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const safePct = Number.isFinite(usage.percent) ? Math.max(0, Math.min(100, usage.percent)) : 0;
  const safeUsedTokens = Number.isFinite(usage.usedTokens) && usage.usedTokens > 0 ? usage.usedTokens : 0;
  const dashOffset = circumference * (1 - Math.max(0.02, safePct / 100));
  const usedLabel = formatTokensShort(usage.usedTokens);
  const windowLabel = formatTokensShort(usage.windowTokens);
  const pctLabel = usage.isOverLimit
    ? '已超窗'
    : safeUsedTokens > 0 && safePct === 0
      ? '<1%'
      : `${Math.round(safePct)}%`;

  return (
    <div ref={wrapRef} className="v3-ctx-ring-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`v3-ctx-ring-btn${usage.isWarning ? ' is-warning' : ''}${usage.isOverLimit ? ' is-over' : ''}`}
        aria-label={`上下文占用 ${pctLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={`上下文已用 ${usedLabel} / ${windowLabel}${usage.isEstimatedWindow ? '（估算）' : ''} (${pctLabel})`}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="var(--line)"
            strokeWidth="2.2"
          />
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke={usage.isOverLimit ? 'var(--red)' : usage.isWarning ? 'var(--amber)' : 'var(--ink)'}
            strokeWidth="2.2"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform="rotate(-90 9 9)"
          />
        </svg>
        <span className={`mono v3-ctx-ring-pct${usage.isOverLimit ? ' is-over' : ''}`}>
          {pctLabel}
        </span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            tabIndex={-1}
            className={`v3-ctx-ring-popover is-fixed-portal${taskId ? ' is-task-inspector' : ''}`}
            role="dialog"
            aria-label="上下文窗口占用详情"
            style={
              popPos
                ? {
                    left: popPos.left,
                    top: popPos.top,
                    maxHeight: popPos.maxHeight,
                    transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                  }
                : { visibility: 'hidden' }
            }
          >
            <div className="v3-ctx-pop-head">
              <div className="v3-ctx-ring-title">上下文占用</div>
              <button
                type="button"
                className="cc-mini-btn v3-ctx-pop-close"
                aria-label="关闭上下文详情"
                onClick={() => closePopover(true)}
              >
                <CloseIcon size={11} />
              </button>
            </div>

            <div className="v3-ctx-meter-wrap">
              <div className="v3-ctx-ring-stats mono">
                已用 {usedLabel} / {windowLabel}
                {usage.isEstimatedWindow ? '（估算）' : ''} ({pctLabel})
              </div>
              <div
                className="v3-ctx-meter-track"
                role="progressbar"
                aria-valuenow={Math.round(safePct)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="上下文窗口使用率"
              >
                <div
                  className={`v3-ctx-meter-fill ${usage.isOverLimit ? 'is-over' : usage.isWarning ? 'is-warning' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(2, safePct))}%` }}
                />
              </div>
            </div>

            {usage.isOverLimit ? (
              <div className="v3-ctx-ring-warn is-over">
                已超出模型上下文窗口上限，建议立即执行压缩或分叉新会话。
              </div>
            ) : usage.isWarning ? (
              <div className="v3-ctx-ring-warn">占用已达 80%+，建议执行压缩以防截断。</div>
            ) : null}

            {/* In-Thread Cumulative Token & Relay Breakdown */}
            {taskId && (
              <div className="v3-ctx-bill-section">
                <div className="v3-ctx-bill-head">
                  <span style={{ fontWeight: 600, color: 'var(--ink)' }}>本会话累计 Token 账单</span>
                  {taskUsage && (
                    <span className="mono" style={{ color: 'var(--dim)', fontSize: 11 }}>
                      {taskUsage.totals.turns} 轮 · 缓{' '}
                      {Number.isFinite(taskUsage.totals.cacheHitRate)
                        ? taskUsage.totals.cacheHitRate.toFixed(0)
                        : '0'}
                      %
                    </span>
                  )}
                </div>

                {taskUsageLoading && !taskUsage && (
                  <div className="v3-ctx-bill-loading" role="status" aria-live="polite">
                    正在加载本会话累计明细…
                  </div>
                )}

                {taskUsageError && (
                  <div className="v3-ctx-bill-error" role="alert">
                    <span className="v3-ctx-bill-error-text">{taskUsageError}</span>
                    <button
                      type="button"
                      className="cc-mini-btn v3-ctx-bill-retry-btn"
                      disabled={taskUsageLoading}
                      onClick={() => setTaskUsageReloadSeq((n) => n + 1)}
                    >
                      重试
                    </button>
                  </div>
                )}

                {taskUsage && taskUsage.totals.totalTokens > 0 ? (
                  <>
                    <div className="v3-ctx-bill-hero mono">
                      <strong className="v3-ctx-bill-total">
                        {formatTokensShort(taskUsage.totals.totalTokens)} tok
                      </strong>
                      <span
                        className={`v3-ctx-bill-cost ${
                          taskUsage.totals.actualCostUsd > 0 ? 'is-actual' : 'is-sub'
                        }`}
                      >
                        {taskUsage.totals.actualCostUsd > 0
                          ? `实付 $${(Number.isFinite(taskUsage.totals.actualCostUsd) ? taskUsage.totals.actualCostUsd : 0).toFixed(4)}`
                          : `订阅等价 $${(Number.isFinite(taskUsage.totals.subscriptionEquivalentUsd) ? taskUsage.totals.subscriptionEquivalentUsd : 0).toFixed(4)}`}
                      </span>
                    </div>

                    <div className="v3-ctx-bill-grid mono">
                      <div className="v3-ctx-bill-cell">
                        <span className="v3-ctx-bill-cell-k">
                          <i className="cc-usage-swatch" style={{ background: 'var(--blue)' }} />
                          未缓输入
                        </span>
                        <span className="v3-ctx-bill-cell-v">
                          {formatTokensShort(taskUsage.totals.uncachedInputTokens)}
                        </span>
                      </div>
                      <div className="v3-ctx-bill-cell">
                        <span className="v3-ctx-bill-cell-k">
                          <i className="cc-usage-swatch" style={{ background: 'var(--green)' }} />
                          缓存命中
                        </span>
                        <span className="v3-ctx-bill-cell-v">
                          {formatTokensShort(taskUsage.totals.cacheReadTokens)}
                        </span>
                      </div>
                      <div className="v3-ctx-bill-cell">
                        <span className="v3-ctx-bill-cell-k">
                          <i className="cc-usage-swatch" style={{ background: 'var(--amber)' }} />
                          缓存写入
                        </span>
                        <span className="v3-ctx-bill-cell-v">
                          {formatTokensShort(taskUsage.totals.cacheWriteTokens)}
                        </span>
                      </div>
                      <div className="v3-ctx-bill-cell">
                        <span className="v3-ctx-bill-cell-k">
                          <i className="cc-usage-swatch" style={{ background: 'var(--purple)' }} />
                          输出
                        </span>
                        <span className="v3-ctx-bill-cell-v">
                          {formatTokensShort(taskUsage.totals.outputTokens)}
                          {taskUsage.totals.reasoningTokens > 0
                            ? ` (思 ${formatTokensShort(taskUsage.totals.reasoningTokens)})`
                            : ''}
                        </span>
                      </div>
                    </div>

                    {taskUsage.byHarness.length > 0 && (
                      <div className="v3-ctx-relay-list">
                        <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--dim)' }}>引擎接力分段</div>
                        {taskUsage.byHarness.map((h) => {
                          const sharePct = Number.isFinite(h.sharePercent)
                            ? Math.max(0, Math.min(100, h.sharePercent))
                            : 0;
                          const relayLabel = `${h.harness}${h.channelName ? ` · ${h.channelName}` : ''}`;
                          return (
                            <div key={`${h.harness}-${h.channelId ?? 'native'}`} className="v3-ctx-relay-item mono">
                              <div className="v3-ctx-relay-top">
                                <span className="v3-ctx-relay-name" title={relayLabel}>
                                  {relayLabel}
                                </span>
                                <span className="v3-ctx-relay-val">
                                  {formatTokensShort(h.totalTokens)} · {sharePct.toFixed(0)}%
                                </span>
                              </div>
                              <div className="cc-usage-share-track">
                                <div
                                  className={`cc-usage-share-fill ${h.billingKind === 'byok_api' ? '' : 'is-purple'}`}
                                  style={{ width: `${Math.max(3, sharePct)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {taskUsage.turns.length > 1 && (() => {
                      const recent = taskUsage.turns.slice(-12);
                      const maxT = Math.max(
                        1,
                        ...recent.map((t) => (Number.isFinite(t.totalTokens) && t.totalTokens > 0 ? t.totalTokens : 0)),
                      );
                      return (
                        <div style={{ display: 'grid', gap: 4 }}>
                          <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--dim)' }}>
                            近 {recent.length} 轮消耗曲线
                          </div>
                          <div className="v3-ctx-sparkline" aria-label="单轮 Token 消耗趋势">
                            {recent.map((t) => {
                              const safeTok =
                                Number.isFinite(t.totalTokens) && t.totalTokens > 0 ? t.totalTokens : 0;
                              return (
                                <div
                                  key={t.id}
                                  title={`#${t.turnIndex} (${t.harness}): ${formatTokensShort(safeTok)} tok`}
                                  style={{
                                    flex: '1 1 0%',
                                    height: `${Math.max(12, Math.round((safeTok / maxT) * 100))}%`,
                                    borderRadius: 2,
                                    background: t.isEstimated ? 'var(--dim)' : 'var(--blue)',
                                    opacity: 0.88,
                                  }}
                                />
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                ) : !taskUsageLoading && !taskUsageError ? (
                  <div className="v3-ctx-bill-empty">尚无累计账单记录</div>
                ) : null}
              </div>
            )}

            {(onCompact || onOpenUsageAnalytics) && (
              <div className="v3-ctx-actions-row">
                {onCompact && (
                  <button
                    type="button"
                    className="cc-mini-btn v3-ctx-compact-btn"
                    disabled={busy}
                    title={busy ? '当前回合运行中，请等待结束或先中断后再压缩' : '压缩当前对话上下文'}
                    onClick={() => {
                      closePopover(false);
                      onCompact();
                    }}
                  >
                    {busy ? '运行中不可压缩' : '执行 /compact'}
                  </button>
                )}
                {onOpenUsageAnalytics && (
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => {
                      closePopover(false);
                      onOpenUsageAnalytics();
                    }}
                  >
                    查看全局多维用量看板 →
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
