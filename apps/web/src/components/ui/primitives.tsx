import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { HarnessKind } from '@cc-agent/protocol';
import { attachTouchScrollGuard, VISUAL_VIEWPORT_EVENT, useBackDismiss } from '../../lib/mobileTouch';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import { hasActiveConfirmArm } from './ConfirmArm';
import { AlertCircleIcon, CheckIcon, ChevronDownIcon, CloseIcon, MoonIcon, SunIcon } from './icons';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  size?: 'md' | 'sm';
  block?: boolean;
  loading?: boolean;
  loadingLabel?: string;
}

export function Button({
  variant = 'default',
  size = 'md',
  block = false,
  loading = false,
  loadingLabel,
  disabled,
  children,
  className = '',
  ...props
}: ButtonProps) {
  const classes = [
    'cc-btn',
    variant === 'primary' ? 'cc-btn-primary' : '',
    variant === 'danger' ? 'cc-btn-danger' : '',
    variant === 'ghost' ? 'cc-btn-ghost' : '',
    size === 'sm' ? 'cc-btn-sm' : '',
    block ? 'cc-btn-block' : '',
    loading ? 'is-loading' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading && <span className="cc-btn-spinner" aria-hidden="true" />}
      {loading && loadingLabel ? loadingLabel : children}
    </button>
  );
}

export function Card({
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  title?: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`cc-card ${className}`}>
      {(title || action) && (
        <div className="cc-card-header">
          <div>
            {title && <h2 className="cc-card-title">{title}</h2>}
            {subtitle && <p className="cc-card-subtitle">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function Badge({
  tone = 'default',
  children,
}: {
  tone?: 'default' | 'blue' | 'green' | 'amber' | 'red' | 'purple';
  children: ReactNode;
}) {
  const cls = tone === 'default' ? 'cc-badge' : `cc-badge cc-badge-${tone}`;
  return <span className={cls}>{children}</span>;
}

const HARNESS_META: Record<HarnessKind, { label: string; cls: string }> = {
  claude: { label: 'Claude', cls: 'cl' },
  codex: { label: 'Codex', cls: 'co' },
  droid: { label: 'Droid', cls: 'dr' },
  antigravity: { label: 'Antigravity', cls: 'an' },
  dsh: { label: 'DSH', cls: 'ds' },
  pty: { label: 'PTY', cls: 'co' },
};

export function HarnessBadge({ kind }: { kind: HarnessKind }) {
  const meta = HARNESS_META[kind] ?? { label: kind, cls: 'co' };
  return <span className={`cc-harness ${meta.cls}`}>{meta.label}</span>;
}

export function StatusDot({ status }: { status: 'online' | 'offline' | 'amber' | 'red' }) {
  return <span className={`cc-dot cc-dot-${status}`} />;
}

export function Banner({
  tone = 'info',
  children,
  action,
  onDismiss,
  className = '',
}: {
  tone?: 'info' | 'error' | 'amber' | 'green';
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  return (
    <div
      className={`cc-banner cc-banner-${tone}${className ? ` ${className}` : ''}`}
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live={tone === 'error' ? 'assertive' : 'polite'}
    >
      <div className="cc-banner-content">{children}</div>
      {(action || onDismiss) && (
        <div className="cc-banner-trailing">
          {action}
          {onDismiss && (
            <button
              type="button"
              className="cc-banner-close"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={onDismiss}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function FieldHint({
  tone = 'muted',
  id,
  children,
  className = '',
}: {
  tone?: 'muted' | 'warn' | 'error';
  id?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      id={id}
      className={`cc-field-hint tone-${tone}${className ? ` ${className}` : ''}`}
      role={tone === 'error' ? 'alert' : undefined}
    >
      {children}
    </div>
  );
}

export function StatePanel({
  variant,
  title,
  description,
  actionLabel,
  onAction,
  secondaryActionLabel,
  onSecondaryAction,
  compact = false,
}: {
  variant: 'loading' | 'empty' | 'filtered-empty' | 'error';
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  compact?: boolean;
}) {
  return (
    <div
      className={`cc-state-panel is-${variant}${compact ? ' is-compact' : ''}`}
      role={variant === 'error' ? 'alert' : 'status'}
      aria-live={variant === 'error' ? 'assertive' : 'polite'}
    >
      <div className="cc-state-panel-head">
        {variant === 'loading' && <span className="cc-btn-spinner" aria-hidden="true" />}
        {variant === 'error' && <AlertCircleIcon size={16} className="cc-state-panel-err-ic" />}
        <strong className="cc-state-panel-title">{title}</strong>
      </div>
      {description && <p className="cc-state-panel-desc">{description}</p>}
      {(onAction || onSecondaryAction) && (
        <div className="cc-state-panel-actions">
          {onAction && actionLabel && (
            <Button type="button" size="sm" variant={variant === 'error' ? 'primary' : 'default'} onClick={onAction}>
              {actionLabel}
            </Button>
          )}
          {onSecondaryAction && secondaryActionLabel && (
            <Button type="button" size="sm" variant="ghost" onClick={onSecondaryAction}>
              {secondaryActionLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function findFixedContainingBlock(el: HTMLElement | null): HTMLElement | null {
  if (!el || typeof window === 'undefined') return null;
  let cur = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const cs = window.getComputedStyle(cur);
    const hasTransform = Boolean(cs.transform && cs.transform !== 'none');
    const hasFilter = Boolean(cs.filter && cs.filter !== 'none');
    const hasPerspective = Boolean(cs.perspective && cs.perspective !== 'none');
    const backdrop =
      (cs as CSSStyleDeclaration & { backdropFilter?: string; webkitBackdropFilter?: string })
        .backdropFilter ||
      (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter ||
      '';
    const hasBackdrop = Boolean(backdrop && backdrop !== 'none');
    const contain = cs.contain || '';
    const hasContain = /\b(paint|layout|strict|content)\b/.test(contain);
    if (hasTransform || hasFilter || hasPerspective || hasBackdrop || hasContain) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Wraps a potentially disabled control so desktop hover (`data-tip`) AND touch tap
 * can still reveal *why* the control is unavailable (native `<button disabled>` suppresses pointer events).
 */
export function DisabledHint({
  disabled,
  reason,
  children,
  className = '',
}: {
  disabled: boolean;
  reason?: string;
  children: ReactNode;
  className?: string;
}) {
  const [touchVisible, setTouchVisible] = useState(false);
  const [tipPos, setTipPos] = useState<{ left: number; top: number; maxWidth?: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!disabled) {
      setTouchVisible(false);
      setTipPos(null);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
  }, [disabled]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const dismissTip = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setTouchVisible(false);
  };

  const computeTipPosition = (scrollEvent?: Event) => {
    const wrap = wrapRef.current;
    const tip = tipRef.current;
    if (!wrap || !tip || !reason || typeof window === 'undefined') return;
    const wRect = wrap.getBoundingClientRect();
    // Safe jsdom zero-rect fallback when layout engine is absent
    if (wRect.width === 0 && wRect.height === 0 && wRect.top === 0 && wRect.left === 0) {
      setTipPos(null);
      return;
    }
    const vv = window.visualViewport;
    const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
    const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
    const offsetLeft = vv ? Math.round(vv.offsetLeft) : 0;
    const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
    const margin = 8;
    const gap = 6;

    const vvMinLeft = offsetLeft + margin;
    const vvMaxRight = offsetLeft + vw - margin;
    const vvMinTop = offsetTop + margin;
    const vvMaxBottom = offsetTop + vh - margin;

    const cbEl = findFixedContainingBlock(wrap);
    const cbRect = cbEl ? cbEl.getBoundingClientRect() : null;
    const hasMeasuredCb = Boolean(cbRect && (cbRect.width > 0 || cbRect.height > 0));

    const minLeft = Math.ceil(hasMeasuredCb ? Math.max(vvMinLeft, cbRect!.left + margin) : vvMinLeft);
    const maxRight = Math.max(
      minLeft,
      Math.floor(hasMeasuredCb ? Math.min(vvMaxRight, cbRect!.right - margin) : vvMaxRight),
    );
    const minTop = Math.ceil(hasMeasuredCb ? Math.max(vvMinTop, cbRect!.top + margin) : vvMinTop);
    const maxBottom = Math.max(
      minTop,
      Math.floor(hasMeasuredCb ? Math.min(vvMaxBottom, cbRect!.bottom - margin) : vvMaxBottom),
    );

    // Dismiss tooltip cleanly if scrolling moves the anchor completely outside visible bounds
    if (scrollEvent) {
      if (
        wRect.bottom < minTop ||
        wRect.top > maxBottom ||
        wRect.right < minLeft ||
        wRect.left > maxRight
      ) {
        dismissTip();
        return;
      }
      const scrollTarget = scrollEvent.target instanceof HTMLElement ? scrollEvent.target : null;
      if (scrollTarget && scrollTarget.contains(wrap)) {
        const sr = scrollTarget.getBoundingClientRect();
        if (
          (sr.width > 0 || sr.height > 0) &&
          (wRect.bottom < sr.top || wRect.top > sr.bottom || wRect.right < sr.left || wRect.left > sr.right)
        ) {
          dismissTip();
          return;
        }
      }
    }

    const availWidth = Math.max(0, maxRight - minLeft);
    const maxTipW = Math.floor(Math.max(120, Math.min(260, availWidth)));
    const tRect = tip.getBoundingClientRect();
    const tipW =
      tRect.width > 0
        ? Math.min(Math.ceil(tRect.width), maxTipW)
        : Math.min(maxTipW, Math.max(120, reason.length * 11 + 18));
    const tipH = tRect.height > 0 ? Math.ceil(tRect.height) : 32;

    const maxLeft = Math.max(minLeft, Math.floor(maxRight - tipW));
    const centeredLeft = wRect.left + wRect.width / 2 - tipW / 2;
    const clampedLeft = Math.floor(Math.max(minLeft, Math.min(centeredLeft, maxLeft)));

    const maxTop = Math.max(minTop, Math.floor(maxBottom - tipH));
    const preferAbove = wRect.top - gap - tipH;
    const preferBelow = wRect.bottom + gap;
    const rawTop =
      preferAbove >= minTop
        ? preferAbove
        : preferBelow + tipH <= maxBottom
          ? preferBelow
          : preferBelow <= maxTop
            ? preferBelow
            : Math.max(minTop, Math.min(preferAbove, maxTop));
    const clampedTop = Math.floor(Math.max(minTop, Math.min(rawTop, maxTop)));

    const cbOffsetLeft = cbRect ? Math.round(cbRect.left) : 0;
    const cbOffsetTop = cbRect ? Math.round(cbRect.top) : 0;
    const nextLeft = clampedLeft - cbOffsetLeft;
    const nextTop = clampedTop - cbOffsetTop;
    const nextMaxWidth = hasMeasuredCb || maxTipW < 260 ? maxTipW : undefined;

    setTipPos((prev) =>
      prev &&
      Math.abs(prev.left - nextLeft) < 0.5 &&
      Math.abs(prev.top - nextTop) < 0.5 &&
      prev.maxWidth === nextMaxWidth
        ? prev
        : { left: nextLeft, top: nextTop, maxWidth: nextMaxWidth },
    );
  };

  useLayoutEffect(() => {
    if (!touchVisible || !reason || typeof window === 'undefined') {
      setTipPos(null);
      return;
    }
    computeTipPosition();
    const onScroll = (e: Event) => computeTipPosition(e);
    const onResize = () => computeTipPosition();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      dismissTip();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        if (wrapRef.current && !isTopmostModalContainer(wrapRef.current)) return;
        e.preventDefault();
        e.stopPropagation();
        dismissTip();
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onResize);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onResize);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [touchVisible, reason]);

  const hasTipPos = Boolean(tipPos);
  useLayoutEffect(() => {
    if (!touchVisible || !hasTipPos || !reason) return;
    computeTipPosition();
  }, [touchVisible, hasTipPos, reason]);

  if (!disabled || !reason) {
    return <>{children}</>;
  }

  return (
    <span
      ref={wrapRef}
      className={`cc-disabled-hint-wrap${className ? ` ${className}` : ''}`}
      data-tip={reason}
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target instanceof HTMLElement && e.target.closest(':disabled'))) {
          setTouchVisible(true);
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            setTouchVisible(false);
            timerRef.current = null;
          }, 2600);
        }
      }}
    >
      {children}
      {touchVisible && (
        <span
          ref={tipRef}
          className={`cc-disabled-touch-tip${tipPos ? ' is-fixed-clamped' : ''}`}
          role="status"
          aria-live="polite"
          data-escape-trap="true"
          style={
            tipPos
              ? {
                  left: tipPos.left,
                  top: tipPos.top,
                  ...(tipPos.maxWidth !== undefined ? { maxWidth: tipPos.maxWidth } : {}),
                }
              : undefined
          }
        >
          {reason}
        </span>
      )}
    </span>
  );
}

export function ThemeToggle({
  theme,
  onToggle,
}: {
  theme: 'dark' | 'light';
  onToggle: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={onToggle}
      title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
      aria-label="切换主题"
    >
      {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
      <span>{theme === 'dark' ? '浅色' : '深色'}</span>
    </Button>
  );
}

export interface StudioSelectOption {
  value: string;
  label: string;
  group?: string;
  disabled?: boolean;
  mono?: boolean;
}

export interface StudioSelectProps {
  value: string;
  onChange: (nextValue: string) => void;
  options: ReadonlyArray<StudioSelectOption>;
  placeholder?: string;
  disabled?: boolean;
  variant?: 'input' | 'inline';
  mono?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  style?: CSSProperties;
  id?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  allowCustomValue?: boolean;
  customValueLabel?: (raw: string) => string;
}

export function StudioSelect({
  value,
  onChange,
  options,
  placeholder = '请选择…',
  disabled = false,
  variant = 'input',
  mono = false,
  ariaLabel,
  title,
  className = '',
  style,
  id,
  searchable,
  searchPlaceholder = '搜索模型或选项…',
  allowCustomValue = false,
  customValueLabel,
}: StudioSelectProps) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [menuPos, setMenuPos] = useState<{
    left: number;
    minWidth: number;
    maxWidth: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchQueryRef = useRef('');
  const typeaheadRef = useRef<{ buf: string; timer: number | null }>({ buf: '', timer: null });
  const backdropSwallowCleanupRef = useRef<(() => void) | null>(null);
  const listboxId = useId();

  const armBackdropClickSwallow = useCallback((armedBackdrop: Element) => {
    backdropSwallowCleanupRef.current?.();
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('click', swallowOnce, true);
      if (backdropSwallowCleanupRef.current === cleanup) {
        backdropSwallowCleanupRef.current = null;
      }
    };
    const swallowOnce = (clickEvt: MouseEvent) => {
      if (clickEvt.target === armedBackdrop) {
        clickEvt.preventDefault();
        clickEvt.stopPropagation();
        clickEvt.stopImmediatePropagation();
      }
      cleanup();
    };
    document.addEventListener('click', swallowOnce, true);
    timer = window.setTimeout(cleanup, 400);
    backdropSwallowCleanupRef.current = cleanup;
  }, []);

  useEffect(() => () => backdropSwallowCleanupRef.current?.(), []);

  const isSearchEnabled = searchable === true || (searchable !== false && options.length >= 10);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const visibleOptions = useMemo<ReadonlyArray<StudioSelectOption>>(() => {
    if (!isSearchEnabled) return options;
    const trimmed = searchQuery.trim();
    if (!trimmed) return options;
    const q = trimmed.toLowerCase();
    const filtered = options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.group && opt.group.toLowerCase().includes(q)),
    );
    if (
      allowCustomValue &&
      !options.some((opt) => opt.value.trim().toLowerCase() === q)
    ) {
      return [
        ...filtered,
        {
          value: trimmed,
          label: customValueLabel ? customValueLabel(trimmed) : `◎ 使用自定义模型 ID：${trimmed}`,
          group: '手动指定模型 ID',
          mono: true,
        },
      ];
    }
    return filtered;
  }, [isSearchEnabled, options, searchQuery, allowCustomValue, customValueLabel]);

  const enabledIndices = useMemo(() => {
    const idxs: number[] = [];
    visibleOptions.forEach((opt, idx) => {
      if (!opt.disabled) idxs.push(idx);
    });
    return idxs;
  }, [visibleOptions]);

  const computeMenuPosition = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
    const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
    const offsetLeft = vv ? Math.round(vv.offsetLeft) : 0;
    const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
    const margin = 8;
    const availW = Math.max(120, vw - margin * 2);
    const minWidth = Math.min(availW, Math.max(rect.width, isSearchEnabled ? 220 : 168));
    const maxWidth = Math.min(availW, Math.max(minWidth, isSearchEnabled ? 440 : 340));
    const estimatedW = isSearchEnabled ? maxWidth : minWidth;
    const measuredW = menuRef.current
      ? Math.min(maxWidth, Math.max(minWidth, Math.ceil(menuRef.current.getBoundingClientRect().width)))
      : estimatedW;
    const minLeft = offsetLeft + margin;
    const maxLeft = Math.max(minLeft, offsetLeft + vw - measuredW - margin);
    const left = Math.max(minLeft, Math.min(rect.left, maxLeft));

    const visibleTop = offsetTop + margin;
    const visibleBottom = offsetTop + vh - margin;
    const fullVisualH = Math.max(0, visibleBottom - visibleTop);
    const capH = isSearchEnabled ? 360 : 280;
    const anchorTopDown = Math.max(visibleTop, rect.bottom + 4);
    const anchorBottomUp = Math.min(visibleBottom, rect.top - 4);
    const spaceBelow = Math.floor(Math.max(0, visibleBottom - anchorTopDown));
    const spaceAbove = Math.floor(Math.max(0, anchorBottomUp - visibleTop));
    const openUp = spaceBelow < (isSearchEnabled ? 220 : 180) && spaceAbove > spaceBelow;
    const rawAvail = openUp ? spaceAbove : spaceBelow;
    const minUsableH = isSearchEnabled ? 96 : 48;

    let nextPos: {
      left: number;
      minWidth: number;
      maxWidth: number;
      top?: number;
      bottom?: number;
      maxHeight: number;
    };

    if (rawAvail >= minUsableH) {
      const maxHeight = Math.min(capH, rawAvail);
      if (openUp) {
        const layoutH = window.innerHeight || offsetTop + vh;
        nextPos = {
          left,
          minWidth,
          maxWidth,
          bottom: Math.max(0, layoutH - anchorBottomUp),
          maxHeight,
        };
      } else {
        nextPos = {
          left,
          minWidth,
          maxWidth,
          top: anchorTopDown,
          maxHeight,
        };
      }
    } else {
      // Both above and below are cramped (e.g. tight mobile virtual keyboard): stay strictly inside visualViewport bounds
      const maxHeight = Math.min(capH, fullVisualH);
      const top = Math.max(visibleTop, Math.min(rect.bottom + 4, visibleBottom - maxHeight));
      nextPos = {
        left,
        minWidth,
        maxWidth,
        top,
        maxHeight,
      };
    }

    setMenuPos((prev) => {
      if (
        prev &&
        Math.abs(prev.left - nextPos.left) < 0.5 &&
        Math.abs(prev.minWidth - nextPos.minWidth) < 0.5 &&
        Math.abs(prev.maxWidth - nextPos.maxWidth) < 0.5 &&
        Math.abs(prev.maxHeight - nextPos.maxHeight) < 0.5 &&
        prev.top === nextPos.top &&
        prev.bottom === nextPos.bottom
      ) {
        return prev;
      }
      return nextPos;
    });
  };

  useBackDismiss(open, () => setOpen(false), 'studio-select');

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      return;
    }
    if (!isSearchEnabled || typeof window === 'undefined') return;
    const isFinePointer =
      typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: fine)').matches : false;
    if (!isFinePointer) return;
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, isSearchEnabled]);

  useLayoutEffect(() => {
    if (!open) return;
    computeMenuPosition();
    const activeIdx = visibleOptions.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIdx(activeIdx >= 0 ? activeIdx : (enabledIndices[0] ?? -1));
  }, [open]);

  // Re-clamp menu horizontal & vertical bounds inside visualViewport once actual menu size is rendered
  const hasMenuPos = Boolean(menuPos);
  useLayoutEffect(() => {
    if (!open || !hasMenuPos || !menuRef.current || !triggerRef.current || typeof window === 'undefined') return;
    const vv = window.visualViewport;
    const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
    const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
    const offsetLeft = vv ? Math.round(vv.offsetLeft) : 0;
    const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
    const margin = 8;
    const maxAllowedW = Math.max(120, vw - margin * 2);
    const maxAllowedH = Math.max(0, vh - margin * 2);
    const mRect = menuRef.current.getBoundingClientRect();
    const tRect = triggerRef.current.getBoundingClientRect();
    setMenuPos((prev) => {
      if (!prev) return prev;
      let nextLeft = prev.left;
      const nextMaxW = Math.min(prev.maxWidth, maxAllowedW);
      if (mRect.width > 0) {
        const effectiveW = Math.min(Math.ceil(mRect.width), maxAllowedW);
        const minLeft = offsetLeft + margin;
        const maxLeft = Math.max(minLeft, offsetLeft + vw - effectiveW - margin);
        nextLeft = Math.max(minLeft, Math.min(tRect.left, maxLeft));
      }
      const nextMaxH = Math.min(prev.maxHeight, maxAllowedH);
      let nextTop = prev.top;
      if (nextTop !== undefined) {
        const minTop = offsetTop + margin;
        const maxTop = Math.max(minTop, offsetTop + vh - nextMaxH - margin);
        nextTop = Math.max(minTop, Math.min(nextTop, maxTop));
      }
      if (
        Math.abs(prev.left - nextLeft) <= 1 &&
        prev.maxWidth === nextMaxW &&
        prev.maxHeight === nextMaxH &&
        prev.top === nextTop
      ) {
        return prev;
      }
      return {
        ...prev,
        left: nextLeft,
        maxWidth: nextMaxW,
        maxHeight: nextMaxH,
        ...(nextTop !== undefined ? { top: nextTop } : {}),
      };
    });
  }, [open, hasMenuPos, visibleOptions.length, searchQuery]);

  // Re-clamp highlightIdx whenever dynamic or filtered options change while menu is open
  useEffect(() => {
    if (!open) return;
    if (highlightIdx >= 0 && highlightIdx < visibleOptions.length && !visibleOptions[highlightIdx]?.disabled) return;
    const activeIdx = visibleOptions.findIndex((o) => o.value === value && !o.disabled);
    const nextIdx = activeIdx >= 0 ? activeIdx : (enabledIndices[0] ?? -1);
    setHighlightIdx((prev) => (prev === nextIdx ? prev : nextIdx));
  }, [open, visibleOptions, enabledIndices, value, highlightIdx]);

  useEffect(() => {
    if (!open || !menuRef.current) return;
    return attachTouchScrollGuard(
      menuRef.current,
      isSearchEnabled
        ? { verticalScrollSelectors: ['.cc-studio-select-list'] }
        : { allowSelfVerticalScroll: true },
    );
  }, [open, Boolean(menuPos), isSearchEnabled]);

  useEffect(() => {
    return () => {
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
    };
  }, []);

  useEffect(() => {
    if (!open || highlightIdx < 0 || !menuRef.current) return;
    const highlighted = menuRef.current.querySelector<HTMLElement>('.cc-studio-select-opt.highlighted');
    if (!highlighted) return;
    const listEl =
      menuRef.current.querySelector<HTMLElement>('.cc-studio-select-list') ?? menuRef.current;
    if (!listEl || listEl.clientHeight <= 0) return;
    const itemTop = highlighted.offsetTop;
    const itemBottom = itemTop + highlighted.offsetHeight;
    if (itemTop < listEl.scrollTop) {
      listEl.scrollTop = itemTop;
    } else if (itemBottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = Math.max(0, itemBottom - listEl.clientHeight);
    }
  }, [open, highlightIdx]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      if (triggerRef.current && !isTopmostModalContainer(triggerRef.current)) return;
      if (target instanceof Element && target.matches('.v3-modal-backdrop')) {
        armBackdropClickSwallow(target);
      }
      setOpen(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        if (triggerRef.current && !isTopmostModalContainer(triggerRef.current)) return;
        e.preventDefault();
        e.stopPropagation();
        if (searchQueryRef.current && document.activeElement === searchInputRef.current) {
          setSearchQuery('');
          return;
        }
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onScrollOrResize = (e: Event) => {
      if (e.type === 'scroll' && menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      if (e.type === 'scroll' && triggerRef.current) {
        const rect = triggerRef.current.getBoundingClientRect();
        const vv = window.visualViewport;
        const topBound = vv ? vv.offsetTop : 0;
        const bottomBound = vv ? vv.offsetTop + vv.height : window.innerHeight || 800;
        if (rect.bottom < topBound + 4 || rect.top > bottomBound - 4) {
          setOpen(false);
          return;
        }
        const scrollTarget = e.target instanceof HTMLElement ? e.target : null;
        if (scrollTarget && scrollTarget.contains(triggerRef.current)) {
          const sr = scrollTarget.getBoundingClientRect();
          if (rect.bottom < sr.top + 4 || rect.top > sr.bottom - 4) {
            setOpen(false);
            return;
          }
        }
      }
      computeMenuPosition();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  const moveHighlight = (dir: 1 | -1) => {
    if (enabledIndices.length === 0) return;
    const pos = enabledIndices.indexOf(highlightIdx);
    const nextPos =
      pos < 0
        ? dir === 1
          ? 0
          : enabledIndices.length - 1
        : (pos + dir + enabledIndices.length) % enabledIndices.length;
    setHighlightIdx(enabledIndices[nextPos]!);
  };

  const commitOption = (opt: StudioSelectOption | undefined) => {
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(1);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(-1);
      }
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      if (enabledIndices.length > 0) setHighlightIdx(enabledIndices[0]!);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      if (enabledIndices.length > 0) setHighlightIdx(enabledIndices[enabledIndices.length - 1]!);
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (open) {
        e.preventDefault();
        commitOption(visibleOptions[highlightIdx]);
      } else {
        e.preventDefault();
        setOpen(true);
      }
    } else if (e.key === 'Tab' && open) {
      setOpen(false);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Buffered character typeahead (matches native <select>)
      const nextBuf = (typeaheadRef.current.buf + e.key).toLowerCase();
      typeaheadRef.current.buf = nextBuf;
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
      typeaheadRef.current.timer = window.setTimeout(() => {
        typeaheadRef.current.buf = '';
        typeaheadRef.current.timer = null;
      }, 500);
      if (enabledIndices.length > 0) {
        const startPos = Math.max(0, enabledIndices.indexOf(highlightIdx));
        const ordered = [
          ...enabledIndices.slice(open ? startPos : 0),
          ...enabledIndices.slice(0, open ? startPos : 0),
        ];
        const prefixHit = ordered.find((i) => visibleOptions[i]!.label.toLowerCase().startsWith(nextBuf));
        const containsHit =
          prefixHit ?? ordered.find((i) => visibleOptions[i]!.label.toLowerCase().includes(nextBuf));
        if (containsHit !== undefined) {
          e.preventDefault();
          if (open) {
            setHighlightIdx(containsHit);
          } else {
            onChange(visibleOptions[containsHit]!.value);
          }
        }
      }
    }
  };

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveHighlight(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveHighlight(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const targetOpt =
        visibleOptions[highlightIdx] ??
        (enabledIndices.length > 0 ? visibleOptions[enabledIndices[0]!] : undefined);
      commitOption(targetOpt);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const isEmpty = !selectedOption;
  const displayLabel = selectedOption ? selectedOption.label : placeholder;
  const triggerCls = [
    'cc-studio-select',
    variant === 'inline' ? 'is-inline' : 'is-input',
    mono || selectedOption?.mono ? 'mono' : '',
    isEmpty ? 'is-placeholder' : '',
    open ? 'is-open' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const activeDescId = open && highlightIdx >= 0 ? `${listboxId}-opt-${highlightIdx}` : undefined;

  const renderedOptions =
    visibleOptions.length === 0 ? (
      <div className="cc-studio-select-empty">
        {searchQuery.trim() ? `未找到匹配「${searchQuery.trim()}」的选项` : placeholder}
      </div>
    ) : (
      visibleOptions.map((opt, idx) => {
        const prevGroup = idx > 0 ? visibleOptions[idx - 1]?.group : undefined;
        const showGroupHeader = Boolean(opt.group && opt.group !== prevGroup);
        const isSelected = opt.value === value;
        const isHighlighted = idx === highlightIdx;
        return (
          <Fragment key={`${opt.group ?? ''}:${opt.value}:${idx}`}>
            {showGroupHeader && (
              <div className="cc-studio-select-group" role="presentation">
                {opt.group}
              </div>
            )}
            <button
              id={`${listboxId}-opt-${idx}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={isSelected}
              disabled={opt.disabled}
              className={`cc-studio-select-opt ${isSelected ? 'selected' : ''} ${isHighlighted ? 'highlighted' : ''} ${opt.mono || mono ? 'mono' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse' && !opt.disabled) setHighlightIdx(idx);
              }}
              onClick={() => commitOption(opt)}
            >
              <span className="cc-studio-select-opt-label">{opt.label}</span>
              {isSelected && <CheckIcon size={12} className="cc-studio-select-opt-check" />}
            </button>
          </Fragment>
        );
      })
    );

  const menuEl =
    open && menuPos ? (
      <div
        ref={menuRef}
        id={isSearchEnabled ? undefined : listboxId}
        role={isSearchEnabled ? undefined : 'listbox'}
        aria-label={isSearchEnabled ? undefined : ariaLabel}
        className={`cc-studio-select-menu${isSearchEnabled ? ' is-searchable' : ''}`}
        style={{
          left: menuPos.left,
          minWidth: menuPos.minWidth,
          maxWidth: menuPos.maxWidth,
          width: isSearchEnabled ? menuPos.maxWidth : 'max-content',
          ...(menuPos.top !== undefined ? { top: menuPos.top } : {}),
          ...(menuPos.bottom !== undefined ? { bottom: menuPos.bottom } : {}),
          maxHeight: menuPos.maxHeight,
        }}
      >
        {isSearchEnabled ? (
          <>
            <div className="cc-studio-select-search-bar">
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded={open}
                aria-autocomplete="list"
                aria-controls={listboxId}
                aria-activedescendant={activeDescId}
                className="cc-studio-select-search-input"
                value={searchQuery}
                placeholder={searchPlaceholder}
                aria-label={ariaLabel ? `搜索 ${ariaLabel}` : '搜索选项'}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setHighlightIdx(0);
                }}
                onKeyDown={handleSearchKeyDown}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="cc-studio-select-search-clear"
                  aria-label="清空搜索"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              )}
              <span className="cc-studio-select-search-meta mono">
                {searchQuery.trim() ? `${visibleOptions.length}/${options.length}` : `${options.length}`}
              </span>
            </div>
            <div id={listboxId} role="listbox" aria-label={ariaLabel} className="cc-studio-select-list">
              {renderedOptions}
            </div>
          </>
        ) : (
          renderedOptions
        )}
      </div>
    ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={triggerCls}
        style={style}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescId}
        aria-label={ariaLabel}
        title={title ?? displayLabel}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        onKeyDown={handleKeyDown}
      >
        <span className="cc-studio-select-label">{displayLabel}</span>
        <ChevronDownIcon size={11} className="cc-studio-select-chev" />
      </button>
      {menuEl && typeof document !== 'undefined' ? createPortal(menuEl, document.body) : null}
    </>
  );
}
