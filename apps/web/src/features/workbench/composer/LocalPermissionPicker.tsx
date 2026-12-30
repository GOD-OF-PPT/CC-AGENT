import type { PermissionLevel } from '@cc-agent/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  EyeOffIcon,
  InfoIcon,
  LockIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldIcon,
} from '../../../components/ui/icons';
import {
  getLocalPermissionMeta,
  orderSupportedPermissionLevels,
  type LocalPermissionTone,
} from '../../../lib/localPermissions';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';
import { formatShortcutForOs } from '../../../lib/shortcuts';
import { formatUiError } from '../../../lib/uiError';
import { isTopmostModalContainer, useModalFocus } from '../../../lib/useModalFocus';

export interface LocalPermissionPickerProps {
  value: PermissionLevel;
  supportedModes: readonly PermissionLevel[];
  /** Effective configured default (project override or user Settings default) */
  defaultSettingLevel?: PermissionLevel;
  defaultSettingSource?: 'settings' | 'project';
  /** User's global default in Settings (used for 1-click "设为全局默认") */
  userGlobalDefault?: PermissionLevel;
  compact?: boolean;
  ultraCompact?: boolean;
  withinModal?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (next: PermissionLevel) => void;
  onSaveGlobalDefault?: (next: PermissionLevel) => Promise<void>;
  onOpenSettings?: () => void;
}

export function PermissionModeIcon({
  tone,
  size = 13,
  className,
}: {
  tone: LocalPermissionTone;
  size?: number;
  className?: string;
}) {
  switch (tone) {
    case 'review':
      return <LockIcon size={size} className={className} />;
    case 'turbo':
      return <ShieldAlertIcon size={size} className={className} />;
    case 'readonly':
      return <EyeOffIcon size={size} className={className} />;
    case 'auto':
    default:
      return <ShieldIcon size={size} className={className} />;
  }
}

export function LocalPermissionPicker({
  value,
  supportedModes,
  defaultSettingLevel = 'auto_in_worktree',
  defaultSettingSource = 'settings',
  userGlobalDefault = 'auto_in_worktree',
  compact = false,
  ultraCompact = false,
  withinModal = false,
  disabled = false,
  disabledReason,
  onChange,
  onSaveGlobalDefault,
  onOpenSettings,
}: LocalPermissionPickerProps) {
  const isMobileTouch = useIsMobileTouch();
  const [open, setOpen] = useState(false);
  const [savingDefault, setSavingDefault] = useState(false);
  const [showSavingLabel, setShowSavingLabel] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [anchorPos, setAnchorPos] = useState<{
    left: number;
    bottom: number;
    maxHeight: number;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const savingDefaultRef = useRef(false);
  const savingSpinnerTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savingSpinnerTimerRef.current !== null) {
        window.clearTimeout(savingSpinnerTimerRef.current);
        savingSpinnerTimerRef.current = null;
      }
    };
  }, []);

  const orderedOptions = useMemo(
    () => orderSupportedPermissionLevels(supportedModes, value),
    [supportedModes, value],
  );
  const isEffectivelyDisabled = disabled || orderedOptions.length <= 1;
  const activeMeta = getLocalPermissionMeta(value);

  const closeMenu = useCallback((restoreFocus = false) => {
    if (savingDefaultRef.current) return;
    setOpen(false);
    setSaveError(null);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  // Auto-close if disabled flips true while open
  useEffect(() => {
    if (isEffectivelyDisabled && open) {
      setOpen(false);
      setSaveError(null);
    }
  }, [isEffectivelyDisabled, open]);

  useModalFocus({
    open: open && (isMobileTouch || withinModal),
    containerRef: popoverRef,
    canClose: !savingDefault,
    handleEscape: false,
    trapTab: true,
    restoreFocus: true,
    initialFocusSelector: '.cc-local-perm-opt.is-selected',
  });

  useBackDismiss(
    open && isMobileTouch,
    () => {
      if (savingDefaultRef.current) return false;
      closeMenu(true);
      return true;
    },
    'local-perm-sheet',
  );

  // Mobile bottom-sheet body & backdrop scroll lock
  useEffect(() => {
    if (!open || !isMobileTouch) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (backdropRef.current) {
      cleanups.push(attachBackdropTouchLock(backdropRef.current));
    }
    if (popoverRef.current) {
      cleanups.push(
        attachTouchScrollGuard(popoverRef.current, {
          verticalScrollSelectors: ['.cc-local-perm-list'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open, isMobileTouch]);

  // Desktop viewport-clamped fixed positioning (never clipped by `.cc-composer-left { overflow: hidden }`)
  useLayoutEffect(() => {
    if (!open || isMobileTouch) {
      setAnchorPos(null);
      return;
    }
    const updatePosition = () => {
      const trig = triggerRef.current;
      if (!trig) return;
      const rect = trig.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const popWidth = Math.min(352, Math.max(264, vw - 16));
      const safeMargin = 8;
      let left = rect.left;
      if (left + popWidth > vw - safeMargin) {
        left = Math.max(safeMargin, vw - popWidth - safeMargin);
      }
      if (left < safeMargin) left = safeMargin;
      const bottom = Math.max(safeMargin, vh - rect.top + 8);
      const maxHeight = Math.max(220, rect.top - 16);
      setAnchorPos({ left, bottom, maxHeight });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, isMobileTouch]);

  // Focus active option on open
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => {
      const activeBtn = popoverRef.current?.querySelector<HTMLButtonElement>(
        '.cc-local-perm-opt.is-selected',
      );
      activeBtn?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  // Capture-phase Escape & outside pointer dismissal (yields to higher stacked modals & active confirm arms)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      const anchor = isMobileTouch || withinModal
        ? popoverRef.current
        : (triggerRef.current ?? popoverRef.current);
      if (!isTopmostModalContainer(anchor)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!savingDefaultRef.current) {
          closeMenu(!isMobileTouch);
        }
        return;
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        const opts = popoverRef.current
          ? Array.from(popoverRef.current.querySelectorAll<HTMLButtonElement>('.cc-local-perm-opt'))
          : [];
        if (opts.length === 0) return;
        const curIdx = opts.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        e.stopPropagation();
        let nextIdx = 0;
        if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = opts.length - 1;
        } else if (curIdx < 0) {
          const selIdx = opts.findIndex((b) => b.classList.contains('is-selected'));
          nextIdx = selIdx >= 0 ? selIdx : 0;
        } else if (e.key === 'ArrowDown') {
          nextIdx = (curIdx + 1) % opts.length;
        } else {
          nextIdx = (curIdx - 1 + opts.length) % opts.length;
        }
        opts[nextIdx]?.focus();
      }
    };

    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      if (isMobileTouch || withinModal) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      if (!savingDefaultRef.current) {
        setOpen(false);
        setSaveError(null);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [open, isMobileTouch, closeMenu, withinModal]);

  async function handleSaveAsDefault() {
    if (!onSaveGlobalDefault || savingDefaultRef.current) return;
    savingDefaultRef.current = true;
    setSavingDefault(true);
    setShowSavingLabel(false);
    setSaveError(null);
    if (savingSpinnerTimerRef.current !== null) {
      window.clearTimeout(savingSpinnerTimerRef.current);
    }
    savingSpinnerTimerRef.current = window.setTimeout(() => {
      savingSpinnerTimerRef.current = null;
      if (mountedRef.current && savingDefaultRef.current) {
        setShowSavingLabel(true);
      }
    }, 150);
    try {
      await onSaveGlobalDefault(value);
      if (mountedRef.current) {
        setSaveError(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setSaveError(formatUiError(err, '保存默认本地权限失败，请检查网络连接后重试'));
      }
    } finally {
      if (savingSpinnerTimerRef.current !== null) {
        window.clearTimeout(savingSpinnerTimerRef.current);
        savingSpinnerTimerRef.current = null;
      }
      savingDefaultRef.current = false;
      if (mountedRef.current) {
        setSavingDefault(false);
        setShowSavingLabel(false);
      }
    }
  }

  const triggerTip = isEffectivelyDisabled
    ? disabledReason || '当前执行器仅支持固定权限档位'
    : `本地权限：${activeMeta.label} — ${activeMeta.description}`;

  const renderMenuCard = () => (
    <div
      ref={popoverRef}
      data-escape-trap="true"
      role="dialog"
      aria-modal={isMobileTouch || withinModal || undefined}
      aria-label="本地权限"
      className={`cc-local-perm-popover ${isMobileTouch ? 'is-mobile-sheet' : 'is-desktop-popover'}`}
      style={
        !isMobileTouch && anchorPos
          ? {
              left: `${anchorPos.left}px`,
              bottom: `${anchorPos.bottom}px`,
              maxHeight: `${anchorPos.maxHeight}px`,
            }
          : undefined
      }
    >
      {isMobileTouch && <div className="v5-sheet-grabber" aria-hidden="true" />}
      <div className="cc-local-perm-head">
        <span className="cc-local-perm-title">本地权限</span>
        <div className="cc-local-perm-head-right">
          {!isMobileTouch && !withinModal && (
            <span className="v3-kbd" aria-hidden="true">
              {formatShortcutForOs('⌘⇧A')}
            </span>
          )}
          {isMobileTouch && (
            <button
              type="button"
              className="v3-modal-close-btn"
              aria-label="关闭本地权限面板"
              disabled={savingDefault}
              onClick={() => closeMenu(true)}
            >
              <CloseIcon size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="cc-local-perm-list" role="radiogroup" aria-label="选择本地权限档位">
        {orderedOptions.map((lvl, idx) => {
          const optMeta = getLocalPermissionMeta(lvl);
          const isSelected = lvl === value;
          const isSettingDefault = lvl === defaultSettingLevel;
          const showReadOnlyDivider = lvl === 'read_only' && idx > 0;
          const badgeLabel = defaultSettingSource === 'project' ? '项目默认' : '来自设置';
          const badgeTip =
            defaultSettingSource === 'project'
              ? '当前项目的默认本地权限配置'
              : '来自「设置 → 默认本地权限」的全局默认档位';
          return (
            <div key={lvl} className="cc-local-perm-opt-wrap">
              {showReadOnlyDivider && <div className="cc-local-perm-divider" aria-hidden="true" />}
              <button
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={savingDefault}
                className={`cc-local-perm-opt tone-${optMeta.tone}${isSelected ? ' is-selected' : ''}`}
                onClick={() => {
                  if (lvl !== value) {
                    onChange(lvl);
                  }
                  closeMenu(true);
                }}
              >
                <span className={`cc-local-perm-opt-ic tone-${optMeta.tone}`}>
                  <PermissionModeIcon tone={optMeta.tone} size={16} />
                </span>
                <span className="cc-local-perm-opt-body">
                  <span className="cc-local-perm-opt-top">
                    <span className="cc-local-perm-opt-name">{optMeta.label}</span>
                    {isSettingDefault && (
                      <span className="cc-local-perm-from-badge" data-tip={badgeTip}>
                        <span>{badgeLabel}</span>
                        <InfoIcon size={11} />
                      </span>
                    )}
                  </span>
                  <span className="cc-local-perm-opt-desc">{optMeta.description}</span>
                </span>
                <span className="cc-local-perm-opt-check" aria-hidden="true">
                  {isSelected && <CheckIcon size={14} />}
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {saveError && (
        <div className="cc-local-perm-error" role="alert">
          <span>{saveError}</span>
          <button
            type="button"
            className="cc-mini-btn"
            disabled={savingDefault}
            onClick={() => void handleSaveAsDefault()}
          >
            重试
          </button>
        </div>
      )}

      {(onSaveGlobalDefault || onOpenSettings) && (
        <div className="cc-local-perm-footer">
          {onSaveGlobalDefault ? (
            userGlobalDefault !== value ? (
              <button
                type="button"
                className="cc-mini-btn cc-local-perm-save-default-btn"
                disabled={savingDefault}
                onClick={() => void handleSaveAsDefault()}
              >
                {showSavingLabel ? '保存中…' : `将「${activeMeta.label}」设为全局默认`}
              </button>
            ) : (
              <span className="cc-local-perm-default-note">
                全局默认：{getLocalPermissionMeta(userGlobalDefault).label}
              </span>
            )
          ) : (
            <span />
          )}
          {onOpenSettings && (
            <button
              type="button"
              className="cc-mini-btn cc-local-perm-settings-btn"
              disabled={savingDefault}
              onClick={() => {
                setOpen(false);
                setSaveError(null);
                onOpenSettings();
              }}
            >
              <SettingsIcon size={12} />
              <span>默认设置</span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={isEffectivelyDisabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`本地权限：${activeMeta.label}`}
        data-tip={!open ? triggerTip : undefined}
        data-kbd={!open && !withinModal && !isMobileTouch && !isEffectivelyDisabled ? formatShortcutForOs('⌘⇧A') : undefined}
        className={`cc-mini-btn cc-local-perm-trigger tone-${activeMeta.tone}${open ? ' active' : ''}${ultraCompact ? ' is-icon-only' : ''}`}
        onClick={() => {
          if (isEffectivelyDisabled) return;
          if (open) closeMenu(false);
          else setOpen(true);
        }}
      >
        <PermissionModeIcon tone={activeMeta.tone} size={13} />
        {!ultraCompact && (
          <span className="cc-local-perm-trigger-label">
            {compact ? activeMeta.compactLabel : activeMeta.label}
          </span>
        )}
        <ChevronDownIcon size={10} className="cc-local-perm-trigger-chev" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          isMobileTouch || withinModal ? (
            <>
              <div
                ref={backdropRef}
                className={`v3-model-sheet-backdrop${withinModal ? ' is-child-sheet' : ''}${!isMobileTouch ? ' is-anchored-picker' : ''}`}
                aria-hidden="true"
                onClick={() => closeMenu(true)}
              />
              {renderMenuCard()}
            </>
          ) : (
            renderMenuCard()
          ),
          document.body,
        )}
    </>
  );
}
