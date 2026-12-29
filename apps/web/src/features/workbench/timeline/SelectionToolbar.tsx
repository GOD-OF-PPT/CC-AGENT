import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import {
  copyTextToClipboard,
  isFinePointerDevice,
  VISUAL_VIEWPORT_EVENT,
} from '../../../lib/mobileTouch';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../../lib/useModalFocus';

const MAX_CITE_CHARS = 4000;
const VIEWPORT_MARGIN = 8;

interface SelectionState {
  blockId: string;
  text: string;
  citeTruncated: boolean;
  anchorX: number;
  anchorTop: number;
  anchorBottom: number;
  x: number;
  y: number;
  below: boolean;
}

function computeToolbarPosition(
  anchorX: number,
  anchorTop: number,
  anchorBottom: number,
  citeTruncated: boolean,
  measuredW?: number,
  measuredH?: number,
): { x: number; y: number; below: boolean } {
  const vv = window.visualViewport;
  const offsetLeft = vv ? vv.offsetLeft : 0;
  const offsetTop = vv ? vv.offsetTop : 0;
  const vw = vv ? vv.width : window.innerWidth;
  const vh = vv ? vv.height : window.innerHeight;
  const isTouch = !isFinePointerDevice();

  const fallbackHalfW = Math.min(vw / 2, citeTruncated ? 112 : 84);
  const halfW = measuredW && measuredW > 0 ? measuredW / 2 : fallbackHalfW;
  const estH = measuredH && measuredH > 0 ? measuredH : isTouch ? 44 : 36;

  const minX = offsetLeft + VIEWPORT_MARGIN + halfW;
  const maxX = offsetLeft + vw - VIEWPORT_MARGIN - halfW;
  const x =
    minX > maxX
      ? offsetLeft + vw / 2
      : Math.min(Math.max(anchorX, minX), maxX);

  const headerRect = document.querySelector('.cc-session-bar')?.getBoundingClientRect();
  const composerRect = document.querySelector('.cc-ide-composer')?.getBoundingClientRect();
  const safeTop = Math.max(
    offsetTop + VIEWPORT_MARGIN,
    headerRect && headerRect.bottom > 0 ? headerRect.bottom + VIEWPORT_MARGIN : offsetTop + VIEWPORT_MARGIN,
  );
  const safeBottom = Math.min(
    offsetTop + vh - VIEWPORT_MARGIN,
    composerRect && composerRect.top > 0
      ? composerRect.top - VIEWPORT_MARGIN
      : offsetTop + vh - VIEWPORT_MARGIN,
  );

  // On touch devices, place toolbar BELOW selection so it doesn't collide with iOS/Android native callout menu
  const below = isTouch && safeBottom - estH >= safeTop && anchorBottom + 12 + estH <= safeBottom;
  const minY = below ? safeTop : safeTop + estH;
  const maxY = below ? safeBottom - estH : safeBottom;
  const rawY = below ? anchorBottom + 12 : anchorTop - 10;
  const y = minY > maxY ? minY : Math.min(Math.max(rawY, minY), maxY);

  return { x, y, below };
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
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const scrollStartTopRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const copyingRef = useRef(false);
  const copyOpSeqRef = useRef(0);
  const selRef = useRef<SelectionState | null>(null);
  selRef.current = sel;

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const dismissToolbar = useCallback(() => {
    clearDebounceTimer();
    clearHideTimer();
    copyOpSeqRef.current += 1;
    copyingRef.current = false;
    selRef.current = null;
    setCopyState('idle');
    setSel(null);
  }, [clearDebounceTimer, clearHideTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDebounceTimer();
      clearHideTimer();
      copyOpSeqRef.current += 1;
      copyingRef.current = false;
    };
  }, [clearDebounceTimer, clearHideTimer]);

  useEffect(() => {
    const evaluate = () => {
      const root = scrollRef.current;
      if (!root || !isTopmostModalContainer(root)) {
        dismissToolbar();
        return;
      }
      if (copyingRef.current) {
        return;
      }
      const inPostCopyReceipt = hideTimerRef.current !== null;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        if (!inPostCopyReceipt) dismissToolbar();
        return;
      }
      const text = selection.toString().trim();
      if (text.length < 6) {
        if (!inPostCopyReceipt) dismissToolbar();
        return;
      }
      const range = selection.getRangeAt(0);
      const ancestor =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as HTMLElement)
          : range.commonAncestorContainer.parentElement;
      if (!ancestor || !root.contains(ancestor)) {
        if (!inPostCopyReceipt) dismissToolbar();
        return;
      }
      const msgBody = ancestor.closest<HTMLElement>('[data-msg-body]');
      const blockId = msgBody?.dataset.msgBody;
      if (!blockId) {
        if (!inPostCopyReceipt) dismissToolbar();
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        if (!inPostCopyReceipt) dismissToolbar();
        return;
      }

      const citeTruncated = text.length > MAX_CITE_CHARS;
      const anchorX = rect.left + rect.width / 2;
      const anchorTop = rect.top;
      const anchorBottom = rect.bottom;
      const measuredRect = toolbarRef.current?.getBoundingClientRect();
      const pos = computeToolbarPosition(
        anchorX,
        anchorTop,
        anchorBottom,
        citeTruncated,
        measuredRect && measuredRect.width > 0 ? measuredRect.width : undefined,
        measuredRect && measuredRect.height > 0 ? measuredRect.height : undefined,
      );

      if (
        inPostCopyReceipt &&
        selRef.current &&
        selRef.current.text === text &&
        selRef.current.blockId === blockId
      ) {
        const cur = selRef.current;
        if (
          Math.abs(pos.x - cur.x) > 0.5 ||
          Math.abs(pos.y - cur.y) > 0.5 ||
          pos.below !== cur.below ||
          Math.abs(anchorX - cur.anchorX) > 0.5 ||
          Math.abs(anchorTop - cur.anchorTop) > 0.5 ||
          Math.abs(anchorBottom - cur.anchorBottom) > 0.5
        ) {
          const nextSel: SelectionState = {
            ...cur,
            anchorX,
            anchorTop,
            anchorBottom,
            x: pos.x,
            y: pos.y,
            below: pos.below,
          };
          selRef.current = nextSel;
          setSel(nextSel);
        }
        return;
      }

      clearHideTimer();
      copyOpSeqRef.current += 1;
      copyingRef.current = false;
      scrollStartTopRef.current = root.scrollTop;
      setCopyState('idle');
      const nextSel: SelectionState = {
        blockId,
        text,
        citeTruncated,
        anchorX,
        anchorTop,
        anchorBottom,
        x: pos.x,
        y: pos.y,
        below: pos.below,
      };
      selRef.current = nextSel;
      setSel(nextSel);
    };

    const onSelectionChange = () => {
      if (copyingRef.current) {
        const root = scrollRef.current;
        if (!root || !isTopmostModalContainer(root)) {
          dismissToolbar();
        }
        return;
      }
      clearDebounceTimer();
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        evaluate();
      }, 80);
    };

    const onScroll = () => {
      const root = scrollRef.current;
      if (root && scrollStartTopRef.current !== null) {
        if (Math.abs(root.scrollTop - scrollStartTopRef.current) < 12) {
          return;
        }
      }
      if (selRef.current !== null || hideTimerRef.current !== null || copyingRef.current) {
        dismissToolbar();
      }
    };

    const onResize = () => {
      if (selRef.current !== null || hideTimerRef.current !== null || copyingRef.current) {
        dismissToolbar();
      }
    };

    const onVisualViewport = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kbInset?: number }>).detail;
      const kbOpen =
        (typeof detail?.kbInset === 'number' && detail.kbInset > 0) ||
        document.documentElement.dataset.kbOpen === '1';
      if (kbOpen) {
        dismissToolbar();
        return;
      }
      if (selRef.current !== null) {
        clearDebounceTimer();
        evaluate();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || selRef.current === null) return;
      if (hasActiveConfirmArm()) return;
      if (
        hasVisibleChildPopover({
          exclude: toolbarRef.current,
          extraSelector: '.v3-rewind-confirm-pop',
        })
      ) {
        return;
      }
      if (!isTopmostModalContainer(toolbarRef.current ?? scrollRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      dismissToolbar();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest('.v3-selection-toolbar')) return;
      if (selRef.current !== null || hideTimerRef.current !== null || copyingRef.current) {
        dismissToolbar();
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewport);
    window.addEventListener('keydown', onKeyDown, true);
    const scrollEl = scrollRef.current;
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearDebounceTimer();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewport);
      window.removeEventListener('keydown', onKeyDown, true);
      scrollEl?.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, clearDebounceTimer, clearHideTimer, dismissToolbar]);

  // Re-clamp against real measured toolbar dimensions when rendered or status text width changes
  useLayoutEffect(() => {
    if (!sel || !toolbarRef.current) return;
    const rect = toolbarRef.current.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    const next = computeToolbarPosition(
      sel.anchorX,
      sel.anchorTop,
      sel.anchorBottom,
      sel.citeTruncated,
      rect.width,
      rect.height,
    );
    if (
      Math.abs(next.x - sel.x) > 0.5 ||
      Math.abs(next.y - sel.y) > 0.5 ||
      next.below !== sel.below
    ) {
      setSel((prev) => (prev ? { ...prev, x: next.x, y: next.y, below: next.below } : prev));
    }
  }, [sel, copyState]);

  if (!sel) return null;

  const handleCopy = async () => {
    if (copyingRef.current) return;
    copyingRef.current = true;
    clearDebounceTimer();
    clearHideTimer();
    const opSeq = ++copyOpSeqRef.current;
    const textToCopy = sel.text;
    try {
      const ok = await copyTextToClipboard(textToCopy);
      if (!mountedRef.current || copyOpSeqRef.current !== opSeq) return;
      const root = scrollRef.current;
      if (!root || !isTopmostModalContainer(root)) {
        dismissToolbar();
        return;
      }
      clearDebounceTimer();
      setCopyState(ok ? 'ok' : 'fail');
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (!mountedRef.current || copyOpSeqRef.current !== opSeq) return;
        clearDebounceTimer();
        selRef.current = null;
        setCopyState('idle');
        setSel(null);
      }, ok ? 500 : 1400);
    } finally {
      if (copyOpSeqRef.current === opSeq) {
        copyingRef.current = false;
      }
    }
  };

  return (
    <div
      ref={toolbarRef}
      className={`v3-selection-toolbar${sel.below ? ' is-below' : ''}`}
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
        title={
          sel.citeTruncated
            ? `选中内容共 ${sel.text.length} 字，引用将自动截取前 ${MAX_CITE_CHARS} 字`
            : '引用到输入框'
        }
        onClick={() => {
          const cited = sel.citeTruncated
            ? `${sel.text.slice(0, MAX_CITE_CHARS)}…`
            : sel.text;
          onCite(sel.blockId, cited);
          dismissToolbar();
          window.getSelection()?.removeAllRanges();
        }}
      >
        <span className="v3-sel-btn-label">
          {sel.citeTruncated ? `❝ 引用前 ${MAX_CITE_CHARS} 字` : '❝ 引用'}
        </span>
      </button>
      <button
        type="button"
        className={`v3-sel-btn${copyState === 'ok' ? ' is-ok' : copyState === 'fail' ? ' is-fail' : ''}`}
        onClick={() => void handleCopy()}
      >
        <span className="v3-sel-btn-label">
          {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
        </span>
      </button>
      <span className="v3-sel-live-status" role="status" aria-live="polite">
        {copyState === 'ok'
          ? '已复制选中内容'
          : copyState === 'fail'
            ? '复制失败，请检查剪贴板权限'
            : ''}
      </span>
    </div>
  );
}
