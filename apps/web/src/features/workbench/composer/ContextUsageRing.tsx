import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon } from '../../../components/ui/icons';
import type { TaskDetailResponse } from '../../../lib/api';
import { VISUAL_VIEWPORT_EVENT, useBackDismiss } from '../../../lib/mobileTouch';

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
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function ContextUsageRing({
  usage,
  onCompact,
  busy = false,
}: {
  usage: ContextUsageSummary | null;
  onCompact?: () => void;
  busy?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popPos, setPopPos] = useState<{ left: number; top: number; openBelow: boolean } | null>(null);

  useBackDismiss(open, () => setOpen(false), 'context-usage-popover');

  useLayoutEffect(() => {
    if (!open || !wrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = () => {
      if (!wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 10;
      const popRect = popoverRef.current?.getBoundingClientRect();
      const popW = Math.min(240, vw - margin * 2);
      const popH = popRect && popRect.height > 20 ? Math.ceil(popRect.height) : 132;
      const left = Math.max(margin, Math.min(vw - popW - margin, rect.right - popW));
      const spaceAbove = rect.top - (offsetTop + margin) - 6;
      const spaceBelow = offsetTop + vh - margin - rect.bottom - 6;
      const openBelow = spaceAbove < popH && spaceBelow > spaceAbove;
      const top = openBelow
        ? Math.min(offsetTop + vh - margin - popH, rect.bottom + 6)
        : Math.max(offsetTop + margin + popH, rect.top - 6);
      setPopPos({ left, top, openBelow });
    };
    update();
    const raf = window.requestAnimationFrame(update);
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, usage?.isWarning, Boolean(onCompact)]);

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
      const target = e.target as Node;
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [open]);

  if (!usage) return null;

  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.max(0.02, usage.percent / 100));
  const usedLabel = formatTokensShort(usage.usedTokens);
  const windowLabel = formatTokensShort(usage.windowTokens);
  const pctLabel = usage.isOverLimit
    ? '已超窗'
    : usage.usedTokens > 0 && usage.percent === 0
      ? '<1%'
      : `${usage.percent}%`;

  return (
    <div ref={wrapRef} className="v3-ctx-ring-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`v3-ctx-ring-btn ${usage.isWarning ? 'is-warning' : ''}`}
        aria-label={`上下文占用 ${pctLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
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
        <span className="mono v3-ctx-ring-pct" style={usage.isOverLimit ? { color: 'var(--red)' } : undefined}>
          {pctLabel}
        </span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            tabIndex={-1}
            className="v3-ctx-ring-popover is-fixed-portal"
            role="dialog"
            aria-label="上下文窗口占用详情"
            style={
              popPos
                ? {
                    left: popPos.left,
                    top: popPos.top,
                    transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                  }
                : { visibility: 'hidden' }
            }
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <div className="v3-ctx-ring-title">上下文占用</div>
              <button
                type="button"
                className="cc-mini-btn"
                aria-label="关闭上下文详情"
                style={{ padding: '1px 4px', minHeight: 22 }}
                onClick={() => setOpen(false)}
              >
                <CloseIcon size={11} />
              </button>
            </div>
            <div className="v3-ctx-ring-stats mono">
              已用 {usedLabel} / {windowLabel}
              {usage.isEstimatedWindow ? '（估算）' : ''} ({pctLabel})
            </div>
            {usage.isOverLimit ? (
              <div className="v3-ctx-ring-warn" style={{ color: 'var(--red)' }}>
                已超出模型上下文窗口上限，建议立即执行压缩或分叉新会话。
              </div>
            ) : usage.isWarning ? (
              <div className="v3-ctx-ring-warn">占用已达 80%+，建议执行压缩以防截断。</div>
            ) : null}
            {onCompact && (
              <button
                type="button"
                className="cc-mini-btn v3-ctx-compact-btn"
                disabled={busy}
                title={busy ? '当前回合运行中，请等待结束或先中断后再压缩' : '压缩当前对话上下文'}
                onClick={() => {
                  setOpen(false);
                  onCompact();
                }}
              >
                {busy ? '运行中不可压缩' : '执行 /compact'}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
