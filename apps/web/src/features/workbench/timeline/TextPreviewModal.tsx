import { useEffect, useRef, useState } from 'react';
import { CloseIcon, FileTextIcon } from '../../../components/ui/icons';
import { Button } from '../../../components/ui/primitives';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  copyTextToClipboard,
  useBackDismiss,
} from '../../../lib/mobileTouch';

export interface TextPreviewTarget {
  name: string;
  content: string;
  truncated?: boolean;
  /** Optional action to convert a text attachment back into inline Composer text */
  onInsertInline?: () => void;
}

export function TextPreviewModal({
  target,
  onClose,
}: {
  target: TextPreviewTarget | null;
  onClose: () => void;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(Boolean(target), onClose, 'text-preview-modal');

  useEffect(() => {
    if (!target) return;
    setCopyState('idle');
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (modalRef.current) {
      cleanups.push(
        attachTouchScrollGuard(modalRef.current, {
          verticalScrollSelectors: ['.v3-text-modal-pre'],
        }),
      );
    }
    return () => {
      window.removeEventListener('keydown', onKey);
      for (const fn of cleanups) fn();
    };
  }, [target, onClose]);

  if (!target) return null;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label={`预览附件：${target.name}`}
      className="v3-text-modal-backdrop"
      onClick={onClose}
    >
      <div ref={modalRef} className="v3-text-modal" onClick={(e) => e.stopPropagation()}>
        <div className="v3-text-modal-head">
          <span
            className="mono v3-text-modal-title"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            title={target.name}
          >
            <FileTextIcon size={13} style={{ flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {target.name}
            </span>
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
            {target.onInsertInline && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  target.onInsertInline?.();
                  onClose();
                }}
              >
                转为正文插入
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={async () => {
                const ok = await copyTextToClipboard(target.content);
                setCopyState(ok ? 'ok' : 'fail');
                window.setTimeout(() => setCopyState('idle'), 1600);
              }}
            >
              {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制全文'}
            </Button>
            <button
              type="button"
              className="v3-modal-close-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </div>
        {target.truncated && (
          <div className="v3-text-modal-note">
            已按 64 KiB 预览上限截断，完整内容已随原始消息发送给宿主机。
          </div>
        )}
        <pre className="v3-text-modal-pre mono">{target.content || '（空文本）'}</pre>
      </div>
    </div>
  );
}
