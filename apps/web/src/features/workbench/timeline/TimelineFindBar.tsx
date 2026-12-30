import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { tasksApi, type TaskSearchHitItem } from '../../../lib/api';
import { isFinePointerDevice, useBackDismiss } from '../../../lib/mobileTouch';
import { formatShortcutForOs } from '../../../lib/shortcuts';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../../lib/useModalFocus';

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function getCssHighlights(): HighlightRegistryLike | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null;
  const reg = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  return reg && typeof reg.set === 'function' ? reg : null;
}

function createHighlight(ranges: Range[]): unknown | null {
  const Ctor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (typeof Ctor !== 'function') return null;
  try {
    return new Ctor(...ranges);
  } catch {
    return null;
  }
}

export function TimelineFindBar({
  open,
  onOpenChange,
  containerRef,
  contentVersion,
  taskId,
  onJumpToServerHit,
  canLoadEarlier,
  onLoadEarlier,
  loadingEarlier,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  containerRef: RefObject<HTMLDivElement | null>;
  contentVersion: number;
  taskId?: string | null;
  onJumpToServerHit?: (blockId: string) => void;
  canLoadEarlier?: boolean;
  onLoadEarlier?: () => void;
  loadingEarlier?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [matchCapped, setMatchCapped] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [serverHits, setServerHits] = useState<TaskSearchHitItem[]>([]);
  const [serverTotal, setServerTotal] = useState(0);
  const [serverSearching, setServerSearching] = useState(false);

  const findBarRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const rangesRef = useRef<Range[]>([]);
  const activeIdxRef = useRef(0);
  const lastScannedQueryRef = useRef<string | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const scanFrameRef = useRef<number | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const lastFallbackBlockRef = useRef<HTMLElement | null>(null);

  useBackDismiss(
    open,
    () => {
      onOpenChangeRef.current(false);
      return true;
    },
    'timeline-find-bar',
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !findBarRef.current?.contains(active)) {
        prevFocusedRef.current = active;
      }
      wasOpenRef.current = true;
      if (isFinePointerDevice()) {
        const raf = window.requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
        return () => window.cancelAnimationFrame(raf);
      }
      return;
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const prevFocused = prevFocusedRef.current;
      prevFocusedRef.current = null;
      if (
        prevFocused &&
        prevFocused.isConnected &&
        isTopmostModalContainer(containerRef.current)
      ) {
        prevFocused.focus();
      }
    }
  }, [open, containerRef]);

  const cancelPendingScan = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (scanFrameRef.current !== null) {
      window.cancelAnimationFrame(scanFrameRef.current);
      scanFrameRef.current = null;
    }
  }, []);

  const clearVisualHighlights = useCallback(() => {
    const reg = getCssHighlights();
    if (reg) {
      reg.delete('cc-find');
      reg.delete('cc-find-current');
    }
    if (lastFallbackBlockRef.current) {
      lastFallbackBlockRef.current.classList.remove('v3-find-hit-block');
      lastFallbackBlockRef.current = null;
    }
  }, []);

  // Intercept Cmd+F / Ctrl+F when focus is inside center pane or body (yielding to active modal overlays & Cmd+Shift+F)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        if (!isTopmostModalContainer(containerRef.current)) return;
        const active = document.activeElement;
        if (active?.closest('.cc-composer-input') && (active as HTMLTextAreaElement).value?.length > 160) {
          return;
        }
        const inCenter =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          Boolean(active.closest('.cc-center-pane'));
        if (!inCenter) return;
        e.preventDefault();
        onOpenChangeRef.current(true);
        window.requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [containerRef]);

  // Single capture-phase Escape listener while open (prevents double-fire & yields to arms, child popovers, and higher modals)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (
        hasVisibleChildPopover({
          exclude: findBarRef.current,
          extraSelector: '.v3-rewind-confirm-pop, .v3-selection-toolbar, .v3-rail-hover-card',
        })
      ) {
        return;
      }
      if (!isTopmostModalContainer(findBarRef.current ?? containerRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      onOpenChangeRef.current(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, containerRef]);

  const highlightCurrent = useCallback(
    (idx: number, options: { scroll?: boolean } = { scroll: true }) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) {
        clearVisualHighlights();
        return;
      }
      const safeIdx = ((idx % ranges.length) + ranges.length) % ranges.length;
      const currentRange = ranges[safeIdx];
      const reg = getCssHighlights();

      if (reg) {
        const allHl = createHighlight(ranges);
        const curHl = createHighlight([currentRange]);
        if (allHl) reg.set('cc-find', allHl);
        if (curHl) reg.set('cc-find-current', curHl);
      } else {
        if (lastFallbackBlockRef.current) {
          lastFallbackBlockRef.current.classList.remove('v3-find-hit-block');
          lastFallbackBlockRef.current = null;
        }
        const hostEl =
          currentRange.startContainer.nodeType === Node.ELEMENT_NODE
            ? (currentRange.startContainer as HTMLElement)
            : currentRange.startContainer.parentElement;
        const blockEl = hostEl?.closest<HTMLElement>('[data-block-id]') ?? null;
        if (blockEl) {
          blockEl.classList.add('v3-find-hit-block');
          lastFallbackBlockRef.current = blockEl;
        }
      }

      if (options.scroll !== false) {
        const targetEl =
          currentRange.startContainer.nodeType === Node.ELEMENT_NODE
            ? (currentRange.startContainer as HTMLElement)
            : currentRange.startContainer.parentElement;
        const prefersReducedMotion =
          typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        targetEl?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
        });
      }
    },
    [clearVisualHighlights],
  );

  const runScan = useCallback(
    (
      normalizedQuery: string,
      opts: { scroll: boolean; preserveActiveIdx: boolean; startFromLast?: boolean },
    ): number => {
      cancelPendingScan();
      const root = containerRef.current;
      if (!root || !normalizedQuery) {
        rangesRef.current = [];
        lastScannedQueryRef.current = null;
        activeIdxRef.current = 0;
        setMatchCount(0);
        setMatchCapped(false);
        setActiveIdx(0);
        clearVisualHighlights();
        return 0;
      }

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const found: Range[] = [];
      let capped = false;
      let node = walker.nextNode();
      while (node) {
        if (!findBarRef.current?.contains(node)) {
          const text = node.textContent ?? '';
          const lower = text.toLowerCase();
          let pos = 0;
          while (pos < lower.length) {
            const hit = lower.indexOf(normalizedQuery, pos);
            if (hit === -1) break;
            if (found.length >= 500) {
              capped = true;
              break;
            }
            try {
              const range = document.createRange();
              range.setStart(node, hit);
              range.setEnd(node, hit + normalizedQuery.length);
              found.push(range);
            } catch {
              // ignore invalid range
            }
            pos = hit + normalizedQuery.length;
          }
        }
        if (capped) break;
        node = walker.nextNode();
      }

      rangesRef.current = found;
      lastScannedQueryRef.current = normalizedQuery;
      setMatchCount(found.length);
      setMatchCapped(capped);

      if (found.length === 0) {
        activeIdxRef.current = 0;
        setActiveIdx(0);
        clearVisualHighlights();
        return 0;
      }

      const nextIdx = opts.preserveActiveIdx
        ? Math.min(activeIdxRef.current, found.length - 1)
        : opts.startFromLast
          ? found.length - 1
          : 0;
      activeIdxRef.current = nextIdx;
      setActiveIdx(nextIdx);
      highlightCurrent(nextIdx, { scroll: opts.scroll });
      return found.length;
    },
    [cancelPendingScan, containerRef, clearVisualHighlights, highlightCurrent],
  );

  // Re-scan DOM text nodes whenever query or expanded content changes (debounced 100ms)
  useEffect(() => {
    const q = query.trim().toLowerCase();
    if (!open || !q || !containerRef.current) {
      cancelPendingScan();
      rangesRef.current = [];
      lastScannedQueryRef.current = null;
      activeIdxRef.current = 0;
      setMatchCount(0);
      setMatchCapped(false);
      setActiveIdx(0);
      clearVisualHighlights();
      return;
    }

    const isContentOnlyRescan = lastScannedQueryRef.current === q;
    cancelPendingScan();
    scanTimerRef.current = window.setTimeout(() => {
      scanTimerRef.current = null;
      scanFrameRef.current = window.requestAnimationFrame(() => {
        scanFrameRef.current = null;
        runScan(q, {
          scroll: !isContentOnlyRescan,
          preserveActiveIdx: isContentOnlyRescan,
        });
      });
    }, 100);
    return () => {
      cancelPendingScan();
    };
  }, [open, query, containerRef, contentVersion, cancelPendingScan, clearVisualHighlights, runScan]);

  // Cleanup on unmount
  useEffect(
    () => () => {
      cancelPendingScan();
      clearVisualHighlights();
    },
    [cancelPendingScan, clearVisualHighlights],
  );

  // Debounced full-history server dialogue search across unloaded turns (`GET /api/tasks/:id/search`)
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || !taskId || trimmed.length < 2) {
      setServerHits([]);
      setServerTotal(0);
      setServerSearching(false);
      return;
    }
    let cancelled = false;
    setServerSearching(true);
    const timer = window.setTimeout(() => {
      tasksApi
        .search(taskId, trimmed, 30)
        .then((res) => {
          if (cancelled) return;
          setServerHits(res.items ?? []);
          setServerTotal(res.totalMatches ?? (res.items?.length ?? 0));
        })
        .catch(() => {
          if (cancelled) return;
          setServerHits([]);
          setServerTotal(0);
        })
        .finally(() => {
          if (!cancelled) setServerSearching(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, taskId, query]);

  if (!open) return null;

  const stepMatch = (delta: number) => {
    const total = rangesRef.current.length;
    if (total === 0) return;
    const next = ((activeIdxRef.current + delta) % total + total) % total;
    activeIdxRef.current = next;
    setActiveIdx(next);
    highlightCurrent(next, { scroll: true });
  };

  const hasQuery = query.trim().length > 0;
  const noMatch = hasQuery && matchCount === 0;

  return (
    <div
      ref={findBarRef}
      className="v3-find-bar"
      data-escape-trap="true"
      role="search"
      aria-label="会话内搜索"
    >
      <input
        ref={inputRef}
        type="text"
        className="v3-find-input"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="在当前对话中搜索…"
        aria-label="在当前对话中搜索"
        enterKeyHint="search"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            const q = query.trim().toLowerCase();
            if (!q) return;
            if (lastScannedQueryRef.current !== q) {
              runScan(q, {
                scroll: true,
                preserveActiveIdx: false,
                startFromLast: e.shiftKey,
              });
            } else {
              stepMatch(e.shiftKey ? -1 : 1);
            }
          }
        }}
      />
      <div className="v3-find-controls">
        <span
          className={`v3-find-count mono${noMatch ? ' is-no-match' : ''}`}
          aria-live="polite"
          title={matchCapped ? '匹配数量超过 500 处，仅高亮前 500 处' : undefined}
        >
          {matchCount > 0
            ? `${activeIdx + 1}/${matchCapped ? '500+' : matchCount}`
            : hasQuery
              ? '无匹配'
              : '0/0'}
        </span>
        <div className="v3-find-actions">
          {query.length > 0 && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              title="清空搜索词"
              aria-label="清空搜索词"
            >
              清空
            </button>
          )}
          <button
            type="button"
            className="cc-mini-btn"
            disabled={matchCount === 0}
            onClick={() => stepMatch(-1)}
            title={`上一个匹配 (${formatShortcutForOs('⇧⏎')})`}
            aria-label="上一个匹配"
          >
            ↑
          </button>
          <button
            type="button"
            className="cc-mini-btn"
            disabled={matchCount === 0}
            onClick={() => stepMatch(1)}
            title={`下一个匹配 (${formatShortcutForOs('⏎')})`}
            aria-label="下一个匹配"
          >
            ↓
          </button>
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => onOpenChangeRef.current(false)}
            title="关闭搜索 (Esc)"
            aria-label="关闭搜索"
          >
            ×
          </button>
        </div>
      </div>
      {noMatch && !serverHits.length && !serverSearching && canLoadEarlier && onLoadEarlier && (
        <button
          type="button"
          className="cc-mini-btn v3-find-earlier"
          onClick={onLoadEarlier}
          disabled={loadingEarlier}
        >
          {loadingEarlier ? '加载中…' : '加载更早'}
        </button>
      )}
      {taskId && query.trim().length >= 2 && (serverSearching || serverHits.length > 0) && (
        <div className="v3-find-server-strip" role="region" aria-label="全量会话历史检索结果">
          <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
            {serverSearching
              ? '正在检索云端全部历史轮次…'
              : `全量历史命中 ${serverTotal} 条对话（点击直接按需加载并跳转）`}
          </div>
          {serverHits.map((hit) => (
            <button
              key={`${hit.id}-${hit.turnNumber ?? 0}`}
              type="button"
              className="v3-find-server-hit"
              onClick={() => {
                const targetId =
                  hit.source === 'imported'
                    ? hit.id.startsWith('hist-m-')
                      ? hit.id
                      : `hist-m-${hit.id}`
                    : hit.id;
                onJumpToServerHit?.(targetId);
              }}
            >
              <span className="mono" style={{ fontWeight: 600, flexShrink: 0 }}>
                {hit.turnNumber ? `#${hit.turnNumber}` : '历史'} · {hit.role === 'user' ? '提问' : '回复'}
              </span>
              <span className="v3-find-server-hit-snippet">{hit.snippet}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
