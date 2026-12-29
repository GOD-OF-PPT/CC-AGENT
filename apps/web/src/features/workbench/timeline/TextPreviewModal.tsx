import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, FileTextIcon } from '../../../components/ui/icons';
import { Button, DisabledHint } from '../../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../../lib/mobileTouch';
import { useCopyFeedback } from '../../../lib/shortcuts';
import { useModalFocus } from '../../../lib/useModalFocus';

export const MAX_PREVIEW_CHARS = 128_000;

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
  const resetCopy = copyFb.reset;
  const titleId = useId();
  const [showFullContent, setShowFullContent] = useState(false);
  const [softWrap, setSoftWrap] = useState(true);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const pointerDownOnBackdropRef = useRef<boolean | null>(null);
  const insertedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useBackDismiss(
    Boolean(target),
    () => {
      onCloseRef.current();
      return true;
    },
    'text-preview-modal',
  );
  useModalFocus({
    open: Boolean(target),
    containerRef: modalRef,
    onClose: () => onCloseRef.current(),
    initialFocusSelector: '.v3-modal-close-btn',
  });

  useEffect(() => {
    resetCopy();
    setShowFullContent(false);
    setSoftWrap(true);
    insertedRef.current = false;
    pointerDownOnBackdropRef.current = null;
  }, [target, resetCopy]);

  useEffect(() => {
    if (!target) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (modalRef.current) {
      cleanups.push(
        attachTouchScrollGuard(modalRef.current, {
          verticalScrollSelectors: ['.v3-text-modal-pre'],
          horizontalScrollSelectors: ['.v3-text-modal-pre'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [target]);

  const rawContent = target?.content ?? '';
  const lineCount = useMemo(() => {
    if (!rawContent) return 0;
    let count = 1;
    for (let i = 0; i < rawContent.length; i += 1) {
      if (rawContent.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [rawContent]);

  const charCount = rawContent.length;
  const isDisplayCapped = !showFullContent && charCount > MAX_PREVIEW_CHARS;
  const displayContent = useMemo(
    () => (isDisplayCapped ? rawContent.slice(0, MAX_PREVIEW_CHARS) : rawContent),
    [isDisplayCapped, rawContent],
  );

  if (!target) return null;

  const sizeMeta =
    charCount >= 1024
      ? `${lineCount} 行 · ${(charCount / 1024).toFixed(1)}K 字符`
      : `${lineCount} 行 · ${charCount} 字符`;

  const modalNode = (
    <div
      ref={backdropRef}
      className="v3-text-modal-backdrop"
      onPointerDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onPointerCancel={() => {
        pointerDownOnBackdropRef.current = null;
      }}
      onMouseDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const started = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = null;
        if (e.target === e.currentTarget && started !== false) {
          onClose();
        }
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="v3-text-modal"
        onClick={(e) => {
          pointerDownOnBackdropRef.current = null;
          e.stopPropagation();
        }}
      >
        <div className="v3-text-modal-head">
          <h2 id={titleId} className="mono v3-text-modal-title" title={target.name}>
            <FileTextIcon size={13} style={{ flexShrink: 0 }} />
            <span className="v3-text-modal-name">{target.name}</span>
            <span className="v3-text-modal-meta">{sizeMeta}</span>
          </h2>
          <div className="v3-text-modal-actions">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={`v3-text-modal-wrap-btn${softWrap ? ' is-active' : ''}`}
              aria-pressed={softWrap}
              aria-label={
                softWrap ? '当前自动换行，点击切换为原始折行' : '当前原始折行，点击切换为自动换行'
              }
              onClick={() => setSoftWrap((prev) => !prev)}
            >
              {softWrap ? '自动换行' : '原始折行'}
            </Button>
            {target.onInsertInline && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (insertedRef.current) return;
                  insertedRef.current = true;
                  target.onInsertInline?.();
                  onClose();
                }}
              >
                转为正文插入
              </Button>
            )}
            <DisabledHint disabled={!target.content} reason="当前文本为空，无可复制内容">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={`v3-text-modal-copy-btn${
                  copyFb.state === 'ok' ? ' is-ok' : copyFb.state === 'fail' ? ' is-fail' : ''
                }`}
                disabled={!target.content}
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
            </DisabledHint>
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
        <span className="cc-sr-only" role="status" aria-live="polite">
          {copyFb.state === 'ok'
            ? '已复制完整预览文本'
            : copyFb.state === 'fail'
              ? '复制预览文本失败，请检查剪贴板权限'
              : ''}
        </span>
        {target.truncated && (
          <div className="v3-text-modal-note">
            已按 64 KiB 预览上限截断，完整内容已随原始消息发送给宿主机。
          </div>
        )}
        {isDisplayCapped && (
          <div className="v3-text-modal-truncation-bar">
            <span>当前仅渲染前 125K 字符以保持流畅；复制与插入仍操作完整内容</span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setShowFullContent(true)}
            >
              展开全部
            </Button>
          </div>
        )}
        <pre
          tabIndex={0}
          aria-label="预览正文内容"
          className={`v3-text-modal-pre mono${softWrap ? '' : ' is-nowrap'}`}
        >
          {displayContent || '（空文本）'}
        </pre>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
