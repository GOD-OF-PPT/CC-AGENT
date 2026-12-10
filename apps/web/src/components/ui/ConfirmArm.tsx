import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './primitives';
import { CloseIcon } from './icons';
import { attachBackdropTouchLock, useBackDismiss } from '../../lib/mobileTouch';

/**
 * Two-step arm-then-confirm hook for destructive actions.
 * First click arms the control for `timeoutMs` (default 3500ms);
 * second click within the window executes the action.
 */
export function useConfirmArm(timeoutMs = 3500) {
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<number | null>(null);

  const disarm = useCallback(() => {
    setArmed(false);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const arm = useCallback(() => {
    setArmed(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setArmed(false);
      timerRef.current = null;
    }, timeoutMs);
  }, [timeoutMs]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const trigger = useCallback(
    (action: () => void | Promise<void>) => {
      if (!armed) {
        arm();
        return;
      }
      disarm();
      void action();
    },
    [armed, arm, disarm],
  );

  return { armed, arm, disarm, trigger };
}

/**
 * Keyed two-step arm-then-confirm hook for lists of rows (e.g. delete automation,
 * delete annotation, remove passkey).
 */
export function useKeyedConfirmArm(timeoutMs = 3500) {
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const disarm = useCallback(() => {
    setArmedKey(null);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const trigger = useCallback(
    (key: string, action: () => void | Promise<void>) => {
      if (armedKey !== key) {
        setArmedKey(key);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setArmedKey(null);
          timerRef.current = null;
        }, timeoutMs);
        return;
      }
      disarm();
      void action();
    },
    [armedKey, disarm, timeoutMs],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return { armedKey, disarm, trigger };
}

export interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  warning?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

/**
 * Accessible modal confirmation dialog for irreversible high-risk actions
 * (discarding worktrees, revoking host tokens, removing Passkeys, etc.).
 */
export function ConfirmModal({
  open,
  title,
  description,
  warning,
  confirmLabel = '确认执行',
  cancelLabel = '取消',
  danger = true,
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmModalProps) {
  const backdropRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(open, () => {
    if (!busy) onCancel();
  }, 'confirm-modal');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  useEffect(() => {
    if (!open || !backdropRef.current) return;
    return attachBackdropTouchLock(backdropRef.current);
  }, [open]);

  if (!open) return null;

  const content = (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="v3-modal-backdrop v3-confirm-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="v3-modal-card v3-confirm-modal-card v3-security-surface"
        data-security-surface="true"
      >
        <div className="v3-modal-head">
          <strong style={{ fontSize: 14, color: danger ? 'var(--red)' : 'var(--ink)' }}>
            {title}
          </strong>
          <button
            type="button"
            className="v3-modal-close-btn"
            aria-label="关闭确认框"
            disabled={busy}
            onClick={onCancel}
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <div className="v3-confirm-modal-body">
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--ink)' }}>
            {description}
          </p>
          {warning && (
            <div className="cc-banner cc-banner-amber" style={{ marginTop: 10 }}>
              {warning}
            </div>
          )}
        </div>
        <div className="v3-confirm-modal-foot">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={danger ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            {busy ? '处理中…' : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
