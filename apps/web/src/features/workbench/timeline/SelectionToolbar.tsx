import { useEffect, useRef, useState, type RefObject } from 'react';
import { copyTextToClipboard, isFinePointerDevice } from '../../../lib/mobileTouch';

const MAX_CITE_CHARS = 4000;

interface SelectionState {
  blockId: string;
  text: string;
  citeTruncated: boolean;
  x: number;
  y: number;
  below: boolean;
}

export function SelectionToolbar({
  scrollRef,
  onCite,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  onCite: (blockId: string, text: string) => void;
}) {
  const [sel, setSel] = useState<SelectionState | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const scrollStartTopRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const selOpenRef = useRef(false);
  selOpenRef.current = sel !== null;

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let debounceTimer: number | null = null;

    const evaluate = () => {
      const root = scrollRef.current;
      if (!root) {
        setSel(null);
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setSel(null);
        return;
      }
      const text = selection.toString().trim();
      if (text.length < 6) {
        setSel(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const ancestor =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as HTMLElement)
          : range.commonAncestorContainer.parentElement;
      if (!ancestor || !root.contains(ancestor)) {
        setSel(null);
        return;
      }
      const msgBody = ancestor.closest<HTMLElement>('[data-msg-body]');
      const blockId = msgBody?.dataset.msgBody;
      if (!blockId) {
        setSel(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSel(null);
        return;
      }
      const vw = window.visualViewport?.width ?? window.innerWidth;
      const citeTruncated = text.length > MAX_CITE_CHARS;
      const halfW = Math.min(vw / 2, citeTruncated ? 112 : 84);
      const x = Math.min(Math.max(rect.left + rect.width / 2, halfW), Math.max(halfW, vw - halfW));
      const isTouch = !isFinePointerDevice();
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const headerRect = document.querySelector('.cc-session-bar')?.getBoundingClientRect();
      const composerRect = document.querySelector('.cc-ide-composer')?.getBoundingClientRect();
      const safeTop = Math.max(64, (headerRect?.bottom ?? 52) + 52);
      const safeBottom = Math.min(vh - 56, (composerRect?.top ?? vh) - 52);
      // On touch devices, place toolbar BELOW selection so it doesn't collide with iOS/Android native callout menu
      const below = isTouch && rect.bottom + 56 < safeBottom;
      const y = below
        ? Math.min(rect.bottom + 12, Math.max(safeTop, safeBottom))
        : Math.max(rect.top - 10, safeTop);
      scrollStartTopRef.current = root.scrollTop;
      setCopyState('idle');
      setSel({
        blockId,
        text,
        citeTruncated,
        x,
        y,
        below,
      });
    };

    const onSelectionChange = () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(evaluate, 80);
    };

    const onScroll = () => {
      const root = scrollRef.current;
      if (root && scrollStartTopRef.current !== null) {
        if (Math.abs(root.scrollTop - scrollStartTopRef.current) < 12) {
          return;
        }
      }
      setSel(null);
    };
    const onResize = () => setSel(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && selOpenRef.current) {
        e.preventDefault();
        e.stopPropagation();
        setSel(null);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.v3-selection-toolbar')) return;
      setSel(null);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown, true);
    const scrollEl = scrollRef.current;
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown, true);
      scrollEl?.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);

  if (!sel) return null;

  return (
    <div
      className={`v3-selection-toolbar ${sel.below ? 'is-below' : ''}`}
      style={{ left: sel.x, top: sel.y }}
      role="toolbar"
      aria-label="划词快捷操作"
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse') e.preventDefault();
      }}
      onMouseDown={(e) => {
        if (isFinePointerDevice()) e.preventDefault();
      }}
    >
      <button
        type="button"
        className="v3-sel-btn"
        title={sel.citeTruncated ? `选中内容共 ${sel.text.length} 字，引用将自动截取前 ${MAX_CITE_CHARS} 字` : '引用到输入框'}
        onClick={() => {
          const cited = sel.citeTruncated
            ? `${sel.text.slice(0, MAX_CITE_CHARS)}…`
            : sel.text;
          onCite(sel.blockId, cited);
          setSel(null);
          window.getSelection()?.removeAllRanges();
        }}
      >
        {sel.citeTruncated ? `❝ 引用前 ${MAX_CITE_CHARS} 字` : '❝ 引用'}
      </button>
      <button
        type="button"
        className={`v3-sel-btn${copyState === 'fail' ? ' is-fail' : ''}`}
        style={copyState === 'fail' ? { color: 'var(--red)' } : undefined}
        onClick={async () => {
          const ok = await copyTextToClipboard(sel.text);
          setCopyState(ok ? 'ok' : 'fail');
          if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = window.setTimeout(() => {
            setSel(null);
            hideTimerRef.current = null;
          }, ok ? 500 : 1400);
        }}
      >
        {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
      </button>
    </div>
  );
}
