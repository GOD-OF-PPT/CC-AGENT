import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Gallery-only disclosure for the alternate drawer.
export function ProposalControls() {
  const anchor = useRef<HTMLSpanElement>(null);
  const [target, setTarget] = useState<Element | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState('');

  useLayoutEffect(() => {
    const root = anchor.current?.parentElement;
    if (!root) return;
    function sync() {
      const group = root?.querySelector('.cc-feedback-mode-grid');
      // Keep the disclosure before the radio group in keyboard order as well.
      setTarget(group?.parentElement?.previousElementSibling ?? null);
      const selected = group?.querySelector('[aria-checked=true]');
      const context = root?.querySelector<HTMLInputElement>('.cc-feedback-context-toggle input');
      const modeLabel = selected === group?.firstElementChild ? '隔离流水线' : '常驻会话';
      setMode(modeLabel + (context?.checked ? ' · 附上下文' : ' · 无上下文'));
    }
    sync();
    const observer = new MutationObserver(sync);
    root.addEventListener('change', sync);
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-checked'] });
    return () => {
      observer.disconnect();
      root.removeEventListener('change', sync);
    };
  }, []);

  return (
    <>
      <span hidden ref={anchor} />
      {target && createPortal(
        <button
          type="button"
          className="feedback-options"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <strong>处理设置</strong>
          <span>{mode}</span>
          <span aria-hidden="true">{expanded ? '−' : '＋'}</span>
        </button>,
        target,
      )}
    </>
  );
}
