import {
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
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!disabled) setTouchVisible(false);
  }, [disabled]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (!disabled || !reason) {
    return <>{children}</>;
  }

  return (
    <span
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
        <span className="cc-disabled-touch-tip" role="status" aria-live="polite">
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
}: StudioSelectProps) {
  const [open, setOpen] = useState(false);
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
  const typeaheadRef = useRef<{ buf: string; timer: number | null }>({ buf: '', timer: null });
  const listboxId = useId();

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const enabledIndices = useMemo(() => {
    const idxs: number[] = [];
    options.forEach((opt, idx) => {
      if (!opt.disabled) idxs.push(idx);
    });
    return idxs;
  }, [options]);

  const computeMenuPosition = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
    const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
    const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
    const margin = 8;
    const availW = Math.max(120, vw - margin * 2);
    const minWidth = Math.min(availW, Math.max(rect.width, 168));
    const maxWidth = Math.min(availW, Math.max(minWidth, 340));
    const measuredW = menuRef.current ? Math.min(maxWidth, Math.max(minWidth, Math.ceil(menuRef.current.getBoundingClientRect().width))) : minWidth;
    const left = Math.max(margin, Math.min(rect.left, vw - measuredW - margin));
    const visibleTop = offsetTop + margin;
    const visibleBottom = offsetTop + vh - margin;
    const spaceBelow = Math.max(0, visibleBottom - rect.bottom - 4);
    const spaceAbove = Math.max(0, rect.top - visibleTop - 4);
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const rawAvail = Math.floor(openUp ? spaceAbove : spaceBelow);
    const maxHeight = Math.min(280, Math.max(48, rawAvail));
    if (openUp) {
      setMenuPos({ left, minWidth, maxWidth, bottom: (window.innerHeight || vh) - rect.top + 4, maxHeight });
    } else {
      setMenuPos({ left, minWidth, maxWidth, top: rect.bottom + 4, maxHeight });
    }
  };

  useBackDismiss(open, () => setOpen(false), 'studio-select');

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!open) return;
    computeMenuPosition();
    const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIdx(activeIdx >= 0 ? activeIdx : (enabledIndices[0] ?? -1));
  }, [open]);

  // Re-clamp menu horizontal position once actual menu width is rendered
  useLayoutEffect(() => {
    if (!open || !menuRef.current || !triggerRef.current || typeof window === 'undefined') return;
    const vv = window.visualViewport;
    const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
    const margin = 8;
    const mRect = menuRef.current.getBoundingClientRect();
    const tRect = triggerRef.current.getBoundingClientRect();
    if (mRect.width > 0) {
      const clampedLeft = Math.max(margin, Math.min(tRect.left, vw - Math.ceil(mRect.width) - margin));
      setMenuPos((prev) => (prev && Math.abs(prev.left - clampedLeft) > 1 ? { ...prev, left: clampedLeft } : prev));
    }
  }, [open, options.length]);

  // Re-clamp highlightIdx whenever dynamic options change while menu is open
  useEffect(() => {
    if (!open) return;
    if (highlightIdx >= 0 && highlightIdx < options.length && !options[highlightIdx]?.disabled) return;
    const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightIdx(activeIdx >= 0 ? activeIdx : (enabledIndices[0] ?? -1));
  }, [open, options, enabledIndices, value, highlightIdx]);

  useEffect(() => {
    if (!open || !menuRef.current) return;
    return attachTouchScrollGuard(menuRef.current, { allowSelfVerticalScroll: true });
  }, [open, Boolean(menuPos)]);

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
    highlighted?.scrollIntoView?.({ block: 'nearest' });
  }, [open, highlightIdx]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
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
        commitOption(options[highlightIdx]);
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
        const prefixHit = ordered.find((i) => options[i]!.label.toLowerCase().startsWith(nextBuf));
        const containsHit =
          prefixHit ?? ordered.find((i) => options[i]!.label.toLowerCase().includes(nextBuf));
        if (containsHit !== undefined) {
          e.preventDefault();
          if (open) {
            setHighlightIdx(containsHit);
          } else {
            onChange(options[containsHit]!.value);
          }
        }
      }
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

  const menuEl =
    open && menuPos ? (
      <div
        ref={menuRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        className="cc-studio-select-menu"
        style={{
          left: menuPos.left,
          minWidth: menuPos.minWidth,
          maxWidth: menuPos.maxWidth,
          width: 'max-content',
          ...(menuPos.top !== undefined ? { top: menuPos.top } : {}),
          ...(menuPos.bottom !== undefined ? { bottom: menuPos.bottom } : {}),
          maxHeight: menuPos.maxHeight,
        }}
      >
        {options.length === 0 ? (
          <div className="cc-studio-select-empty">{placeholder}</div>
        ) : (
          options.map((opt, idx) => {
            const prevGroup = idx > 0 ? options[idx - 1]?.group : undefined;
            const showGroupHeader = Boolean(opt.group && opt.group !== prevGroup);
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightIdx;
            return (
              <div key={`${opt.group ?? ''}:${opt.value}:${idx}`}>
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
                  onMouseEnter={() => {
                    if (!opt.disabled) setHighlightIdx(idx);
                  }}
                  onClick={() => commitOption(opt)}
                >
                  <span className="cc-studio-select-opt-label">{opt.label}</span>
                  {isSelected && <CheckIcon size={12} className="cc-studio-select-opt-check" />}
                </button>
              </div>
            );
          })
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
