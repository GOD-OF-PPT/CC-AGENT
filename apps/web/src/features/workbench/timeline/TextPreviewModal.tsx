import { useEffect, useState } from 'react';
import { CloseIcon, FileTextIcon } from '../../../components/ui/icons';
import { Button } from '../../../components/ui/primitives';

export interface TextPreviewTarget {
  name: string;
  content: string;
  truncated?: boolean;
}

export function TextPreviewModal({
  target,
  onClose,
}: {
  target: TextPreviewTarget | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!target) return;
    setCopied(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose]);

  if (!target) return null;

  return (
    <div
      role="dialog"
      aria-label={`预览附件：${target.name}`}
      className="v3-text-modal-backdrop"
      onClick={onClose}
    >
      <div className="v3-text-modal" onClick={(e) => e.stopPropagation()}>
        <div className="v3-text-modal-head">
          <span
            className="mono v3-text-modal-title"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            title={target.name}
          >
            <FileTextIcon size={13} />
            <span>{target.name}</span>
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard?.writeText(target.content);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              }}
            >
              {copied ? '已复制' : '复制全文'}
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
