import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { isFinePointerDevice, useBackDismiss } from '../../../lib/mobileTouch';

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
  canLoadEarlier,
  onLoadEarlier,
  loadingEarlier,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  containerRef: RefObject<HTMLDivElement | null>;
  contentVersion: number;
  canLoadEarlier?: boolean;
  onLoadEarlier?: () => void;
  loadingEarlier?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [matchCapped, setMatchCapped] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const rangesRef = useRef<Range[]>([]);
  const lastFallbackBlockRef = useRef<HTMLElement | null>(null);

  useBackDismiss(open, () => onOpenChange(false), 'timeline-find-bar');

  useEffect(() => {
    if (!open) return;
    if (isFinePointerDevice()) {
      const frame = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [open]);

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

  // Intercept Cmd+F / Ctrl+F when focus is inside center pane or body (yielding to active modal dialogs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        if (document.querySelector('[role="dialog"]')) return;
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
        onOpenChange(true);
        window.requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenChange]);

  const highlightCurrent = useCallback(
    (idx: number) => {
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

      const targetEl =
        currentRange.startContainer.nodeType === Node.ELEMENT_NODE
          ? (currentRange.startContainer as HTMLElement)
          : currentRange.startContainer.parentElement;
      targetEl?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    },
    [clearVisualHighlights],
  );

  // Re-scan DOM text nodes whenever query or expanded content changes (debounced 100ms)
  useEffect(() => {
    if (!open) {
      rangesRef.current = [];
      setMatchCount(0);
      setMatchCapped(false);
      setActiveIdx(0);
      clearVisualHighlights();
      return;
    }

    const q = query.trim().toLowerCase();
    if (!q || !containerRef.current) {
      rangesRef.current = [];
      setMatchCount(0);
      setMatchCapped(false);
      setActiveIdx(0);
      clearVisualHighlights();
      return;
    }

    let frame = 0;
    const timer = window.setTimeout(() => {
      frame = window.requestAnimationFrame(() => {
        const root = containerRef.current;
        if (!root) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const found: Range[] = [];
        let capped = false;
        let node = walker.nextNode();
        while (node) {
          const text = node.textContent ?? '';
          const lower = text.toLowerCase();
          let pos = 0;
          while (pos < lower.length) {
            const hit = lower.indexOf(q, pos);
            if (hit === -1) break;
            if (found.length >= 500) {
              capped = true;
              break;
            }
            try {
              const range = document.createRange();
              range.setStart(node, hit);
              range.setEnd(node, hit + q.length);
              found.push(range);
            } catch {
              // ignore invalid range
            }
            pos = hit + q.length;
          }
          if (capped) break;
          node = walker.nextNode();
        }
        rangesRef.current = found;
        setMatchCount(found.length);
        setMatchCapped(capped);
        setActiveIdx(0);
        highlightCurrent(0);
      });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [open, query, containerRef, contentVersion, clearVisualHighlights, highlightCurrent]);

  // Cleanup on unmount
  useEffect(() => () => clearVisualHighlights(), [clearVisualHighlights]);

  if (!open) return null;

  const stepMatch = (delta: number) => {
    if (matchCount === 0) return;
    const next = ((activeIdx + delta) % matchCount + matchCount) % matchCount;
    setActiveIdx(next);
    highlightCurrent(next);
  };

  return (
    <div
      className="v3-find-bar"
      role="search"
      aria-label="会话内搜索"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="v3-find-input"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="在当前对话中搜索…"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            stepMatch(e.shiftKey ? -1 : 1);
          }
        }}
      />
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
      <span
        className="v3-find-count mono"
        aria-live="polite"
        style={query.trim() && matchCount === 0 ? { color: 'var(--red)' } : undefined}
        title={matchCapped ? '匹配数量超过 500 处，仅高亮前 500 处' : undefined}
      >
        {matchCount > 0
          ? `${activeIdx + 1}/${matchCapped ? '500+' : matchCount}`
          : query.trim()
            ? '无匹配'
            : '0/0'}
      </span>
      {query.trim() && !matchCount && canLoadEarlier && (
        <button
          type="button"
          className="cc-mini-btn v3-find-earlier"
          onClick={onLoadEarlier}
          disabled={loadingEarlier}
        >
          {loadingEarlier ? '加载中…' : '加载更早'}
        </button>
      )}
      <button
        type="button"
        className="cc-mini-btn"
        disabled={matchCount === 0}
        onClick={() => stepMatch(-1)}
        title="上一个匹配 (Shift+Enter)"
        aria-label="上一个匹配"
      >
        ↑
      </button>
      <button
        type="button"
        className="cc-mini-btn"
        disabled={matchCount === 0}
        onClick={() => stepMatch(1)}
        title="下一个匹配 (Enter)"
        aria-label="下一个匹配"
      >
        ↓
      </button>
      <button
        type="button"
        className="cc-mini-btn"
        onClick={() => onOpenChange(false)}
        title="关闭搜索 (Esc)"
        aria-label="关闭搜索"
      >
        ×
      </button>
    </div>
  );
}
