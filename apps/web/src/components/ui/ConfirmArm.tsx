import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './primitives';
import { CloseIcon } from './icons';
import { attachBackdropTouchLock, attachTouchScrollGuard, useBackDismiss } from '../../lib/mobileTouch';
import { getTopmostModalLayer, isTopmostModalContainer } from '../../lib/modalLayers';

const activeConfirmArms = new Set<RefObject<HTMLElement | null>>();

/** Returns true while an inline confirmation in the topmost layer can consume Escape. */
export function hasActiveConfirmArm(): boolean {
  if (activeConfirmArms.size === 0) return false;
  const topLayer = getTopmostModalLayer();
  for (const arm of activeConfirmArms) {
    if (arm.current === topLayer) return true;
  }
  return false;
}

function useConfirmArmEscape(
  armed: boolean,
  layerRef: RefObject<HTMLElement | null>,
  disarm: () => void,
) {
  useEffect(() => {
    if (!armed) return;
    activeConfirmArms.add(layerRef);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (layerRef.current !== getTopmostModalLayer()) return;
      e.preventDefault();
      e.stopPropagation();
      disarm();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      activeConfirmArms.delete(layerRef);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [armed, layerRef, disarm]);
}

/**
 * Two-step arm-then-confirm hook for destructive actions.
 * First click arms the control for `timeoutMs` (default 3500ms);
 * second click within the window executes the action.
 */
export function useConfirmArm(timeoutMs = 3500) {
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<number | null>(null);
  const layerRef = useRef<HTMLElement | null>(null);

  const disarm = useCallback(() => {
    setArmed(false);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const arm = useCallback(() => {
    layerRef.current = getTopmostModalLayer();
    setArmed(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setArmed(false);
      timerRef.current = null;
    }, timeoutMs);
  }, [timeoutMs]);

  useConfirmArmEscape(armed, layerRef, disarm);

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
  const layerRef = useRef<HTMLElement | null>(null);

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
        layerRef.current = getTopmostModalLayer();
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

  useConfirmArmEscape(armedKey !== null, layerRef, disarm);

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
  const cardRef = useRef<HTMLDivElement | null>(null);
  const onCancelRef = useRef(onCancel);
  const busyRef = useRef(busy);
  onCancelRef.current = onCancel;
  busyRef.current = busy;
  const descId = useId();

  useBackDismiss(
    open,
    () => {
      if (busyRef.current) return false;
      onCancelRef.current();
    },
    'confirm-modal',
  );

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.documentElement.setAttribute('data-overlay-open', '1');
    const raf = window.requestAnimationFrame(() => {
      const cancelBtn = cardRef.current?.querySelector<HTMLButtonElement>('.v3-confirm-modal-foot button:not([disabled])');
      if (cancelBtn) {
        cancelBtn.focus();
      } else {
        cardRef.current?.focus();
      }
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopmostModalContainer(cardRef.current)) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        if (!busyRef.current) onCancelRef.current();
        return;
      }
      if (e.key === 'Tab' && cardRef.current) {
        const focusables = Array.from(
          cardRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          cardRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!active || !cardRef.current.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey, true);
      if (!document.querySelector('.v3-modal-backdrop, .v3-approval-sheet-backdrop, .v5-mobile-control-sheet')) {
        document.documentElement.removeAttribute('data-overlay-open');
      }
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const d1 = backdropRef.current ? attachBackdropTouchLock(backdropRef.current) : undefined;
    const d2 = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, { verticalScrollSelectors: ['.v3-confirm-modal-body'] })
      : undefined;
    return () => {
      d1?.();
      d2?.();
    };
  }, [open]);

  if (!open) return null;

  const content = (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      aria-describedby={descId}
      className="v3-modal-backdrop v3-confirm-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className={`v3-modal-card v3-confirm-modal-card${danger ? ' v3-security-surface' : ''}`}
        data-security-surface={danger ? 'true' : undefined}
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
        <div className="v3-confirm-modal-body" id={descId}>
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
            loading={busy}
            loadingLabel="处理中…"
            onClick={() => void onConfirm()}
          >
            {confirmLabel}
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
