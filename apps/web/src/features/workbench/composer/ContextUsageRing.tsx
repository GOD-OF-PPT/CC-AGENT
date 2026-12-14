import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TaskDetailResponse } from '../../../lib/api';

export interface ContextUsageSummary {
  usedTokens: number;
  windowTokens: number;
  percent: number;
  isWarning: boolean;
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

  const windowTokens =
    positiveNum(payload.modelContextWindow) ??
    positiveNum(payload.model_context_window) ??
    positiveNum(tokenUsage?.modelContextWindow) ??
    positiveNum(tokenUsage?.model_context_window) ??
    positiveNum(payload.contextWindow) ??
    positiveNum(payload.context_window) ??
    positiveNum(nestedUsage?.contextWindow) ??
    positiveNum(nestedUsage?.context_window) ??
    positiveNum(acpUpdate?.size) ??
    positiveNum(payload.size) ??
    defaultWindow;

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

  const percent = Math.min(100, Math.round((usedTokens / windowTokens) * 100));
  return {
    usedTokens,
    windowTokens,
    percent,
    isWarning: percent >= 80,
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

function formatTokensShort(n: number): string {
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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popPos, setPopPos] = useState<{ left: number; top: number; openBelow: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!open || !wrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = () => {
      if (!wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      const popW = Math.min(220, window.innerWidth - 20);
      const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
      const openBelow = rect.top < 150;
      const top = openBelow ? Math.min(window.innerHeight - 130, rect.bottom + 6) : Math.max(10, rect.top - 6);
      setPopPos({ left, top, openBelow });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!usage) return null;

  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.max(0.02, usage.percent / 100));
  const usedLabel = formatTokensShort(usage.usedTokens);
  const windowLabel = formatTokensShort(usage.windowTokens);

  return (
    <div ref={wrapRef} className="v3-ctx-ring-wrap">
      <button
        type="button"
        className={`v3-ctx-ring-btn ${usage.isWarning ? 'is-warning' : ''}`}
        aria-label={`上下文占用 ${usage.percent}%`}
        aria-expanded={open}
        title={`上下文已用 ${usedLabel} / ${windowLabel} (${usage.percent}%)`}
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
            stroke={usage.isWarning ? 'var(--amber)' : 'var(--ink)'}
            strokeWidth="2.2"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform="rotate(-90 9 9)"
          />
        </svg>
        <span className="mono v3-ctx-ring-pct">{usage.percent}%</span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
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
            <div className="v3-ctx-ring-title">上下文占用</div>
            <div className="v3-ctx-ring-stats mono">
              已用 {usedLabel} / {windowLabel} ({usage.percent}%)
            </div>
            {usage.isWarning && (
              <div className="v3-ctx-ring-warn">占用已达 80%+，建议执行压缩以防截断。</div>
            )}
            {onCompact && (
              <button
                type="button"
                className="cc-mini-btn v3-ctx-compact-btn"
                disabled={busy}
                onClick={() => {
                  setOpen(false);
                  if (
                    window.confirm(
                      '确认执行 /compact？将生成 Portable Handoff 摘要并开启压缩后的新上下文。',
                    )
                  ) {
                    onCompact();
                  }
                }}
              >
                执行 /compact
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
