import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, FileTextIcon } from '../../../components/ui/icons';
import { Button } from '../../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../../lib/mobileTouch';
import { useCopyFeedback } from '../../../lib/shortcuts';
import { useModalFocus } from '../../../lib/useModalFocus';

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
  const copyFb = useCopyFeedback(1600);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useBackDismiss(Boolean(target), () => onCloseRef.current(), 'text-preview-modal');
  useModalFocus({
    open: Boolean(target),
    containerRef: modalRef,
    onClose: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (!target) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (modalRef.current) {
      cleanups.push(
        attachTouchScrollGuard(modalRef.current, {
          verticalScrollSelectors: ['.v3-text-modal-pre'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [target]);

  if (!target) return null;

  const lineCount = target.content ? target.content.split('\n').length : 0;
  const charCount = target.content.length;
  const sizeMeta =
    charCount >= 1024
      ? `${lineCount} 行 · ${(charCount / 1024).toFixed(1)}K 字符`
      : `${lineCount} 行 · ${charCount} 字符`;

  const modalNode = (
    <div
      ref={backdropRef}
      className="v3-text-modal-backdrop"
      onClick={onClose}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={`预览附件：${target.name}`}
        tabIndex={-1}
        className="v3-text-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="v3-text-modal-head">
          <span
            className="mono v3-text-modal-title"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}
            title={target.name}
          >
            <FileTextIcon size={13} style={{ flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {target.name}
            </span>
            <span style={{ fontSize: 11, color: 'var(--quiet)', flexShrink: 0 }}>{sizeMeta}</span>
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
              onClick={() => void copyFb.copy(target.content)}
            >
              {copyFb.state === 'ok'
                ? '已复制'
                : copyFb.state === 'fail'
                  ? '复制失败'
                  : target.truncated
                    ? '复制预览内容'
                    : '复制全文'}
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

  if (typeof document !== 'undefined') {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
