import { useEffect, useRef, useState } from 'react';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { AlertCircleIcon, CheckIcon, CloseIcon } from './icons';
import { Button } from './primitives';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  undo?: () => void;
  actionLabel?: string;
  durationMs: number;
  sticky?: boolean;
}

export interface ShowToastOptions {
  tone?: ToastTone;
  undo?: () => void;
  actionLabel?: string;
  durationMs?: number;
  sticky?: boolean;
}

export function inferToastTone(message: string, explicit?: ToastTone): ToastTone {
  if (explicit) return explicit;
  if (/失败|错误|异常|过期|无法|无效|超时|中断|未连接|已满|拒绝/.test(message)) {
    return 'error';
  }
  if (/警告|注意|过时|离线|冲突|未保存|部分|仅显示|未匹配|暂未/.test(message)) {
    return 'warning';
  }
  if (/已|成功|完成|恢复|保存|复制|创建|刷新|切换|清空|重置|批准/.test(message)) {
    return 'success';
  }
  return 'info';
}

export function defaultToastDuration(tone: ToastTone): number {
  if (tone === 'error') return 8500;
  if (tone === 'warning') return 6500;
  return 5000;
}

function ToastRow({
  item,
  onDismiss,
}: {
  item: ToastItem;
  onDismiss: (id: number) => void;
}) {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(item.durationMs);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (item.sticky || paused) return;
    const ms = Math.max(400, remainingRef.current);
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, ms);
    return () => {
      window.clearTimeout(timer);
      if (startedAtRef.current !== null) {
        remainingRef.current = Math.max(400, remainingRef.current - (Date.now() - startedAtRef.current));
        startedAtRef.current = null;
      }
    };
  }, [item.id, item.sticky, paused, onDismiss]);

  const isAssertive = item.tone === 'error';
  const undoKeycap = formatShortcutForOs('⌘Z');

  return (
    <div
      className={`v3-toast tone-${item.tone}`}
      role={isAssertive ? 'alert' : 'status'}
      aria-live={isAssertive ? 'assertive' : 'polite'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="v3-toast-icon" aria-hidden="true">
        {item.tone === 'error' || item.tone === 'warning' ? (
          <AlertCircleIcon size={14} />
        ) : item.tone === 'success' ? (
          <CheckIcon size={14} />
        ) : (
          <span className="v3-toast-dot" />
        )}
      </span>
      <span className="v3-toast-msg">{item.message}</span>
      {item.undo && (
        <Button
          type="button"
          size="sm"
          onClick={() => {
            const fn = item.undo!;
            onDismiss(item.id);
            fn();
          }}
        >
          {item.actionLabel ? (
            item.actionLabel
          ) : (
            <>
              撤销 <span className="v3-kbd">{undoKeycap}</span>
            </>
          )}
        </Button>
      )}
      <button
        type="button"
        className="v3-toast-close"
        aria-label="关闭提示"
        title="关闭提示"
        onClick={() => onDismiss(item.id)}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  );
}

export function ToastHost({
  toasts,
  onDismiss,
}: {
  toasts: readonly ToastItem[];
  onDismiss: (id: number) => void;
}) {
  if (toasts.length === 0) return null;
  const visible = toasts.slice(-3);
  return (
    <div className="v3-toast-host" aria-label="系统操作提示">
      {visible.map((item) => (
        <ToastRow key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
