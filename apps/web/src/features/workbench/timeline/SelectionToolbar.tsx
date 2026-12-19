import { useEffect, useState, type RefObject } from 'react';
import { copyTextToClipboard, isFinePointerDevice } from '../../../lib/mobileTouch';

interface SelectionState {
  blockId: string;
  text: string;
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
      if (text.length < 6 || text.length > 4000) {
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
      const x = Math.min(Math.max(rect.left + rect.width / 2, 96), window.innerWidth - 96);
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
      setCopyState('idle');
      setSel({ blockId, text, x, y, below });
    };

    const onSelectionChange = () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(evaluate, 80);
    };

    const onScroll = () => setSel(null);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.v3-selection-toolbar')) return;
      setSel(null);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    const scrollEl = scrollRef.current;
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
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
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="v3-sel-btn"
        onClick={() => {
          onCite(sel.blockId, sel.text);
          setSel(null);
          window.getSelection()?.removeAllRanges();
        }}
      >
        ❝ 引用
      </button>
      <button
        type="button"
        className="v3-sel-btn"
        onClick={async () => {
          const ok = await copyTextToClipboard(sel.text);
          setCopyState(ok ? 'ok' : 'fail');
          window.setTimeout(() => setSel(null), ok ? 500 : 1200);
        }}
      >
        {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
      </button>
    </div>
  );
}
