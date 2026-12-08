import { useEffect, useState, type RefObject } from 'react';

interface SelectionState {
  blockId: string;
  text: string;
  x: number;
  y: number;
}

export function SelectionToolbar({
  scrollRef,
  onCite,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  onCite: (blockId: string, text: string) => void;
}) {
  const [sel, setSel] = useState<SelectionState | null>(null);
  const [copied, setCopied] = useState(false);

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
      const x = Math.min(Math.max(rect.left + rect.width / 2, 92), window.innerWidth - 92);
      const y = Math.max(rect.top - 10, 48);
      setCopied(false);
      setSel({ blockId, text, x, y });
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
      className="v3-selection-toolbar"
      style={{ left: sel.x, top: sel.y }}
      role="toolbar"
      aria-label="划词快捷操作"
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
        onClick={() => {
          void navigator.clipboard?.writeText(sel.text);
          setCopied(true);
          window.setTimeout(() => setSel(null), 500);
        }}
      >
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  );
}
