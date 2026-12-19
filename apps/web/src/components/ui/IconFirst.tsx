import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isFinePointerDevice } from '../../lib/mobileTouch';
import {
  AntigravityMarkIcon,
  ClaudeMarkIcon,
  CodexMarkIcon,
  DroidMarkIcon,
  DshMarkIcon,
  LayersIcon,
} from './icons';

export function getHarnessMeta(harness: string | null | undefined): {
  cls: 'codex' | 'claude' | 'droid' | 'antigravity' | 'dsh' | 'other';
  label: string;
} {
  const key = (harness ?? '').toLowerCase();
  if (key.includes('codex') || key.includes('openai')) return { cls: 'codex', label: 'Codex' };
  if (key.includes('claude')) return { cls: 'claude', label: 'Claude Code' };
  if (key.includes('droid') || key.includes('factory')) return { cls: 'droid', label: 'Droid' };
  if (key.includes('antigravity') || key.includes('gemini')) return { cls: 'antigravity', label: 'Antigravity' };
  if (key === 'dsh' || key.includes('deepseek')) return { cls: 'dsh', label: 'DSH' };
  if (key === 'pty') return { cls: 'other', label: '终端' };
  return { cls: 'other', label: harness || 'Agent' };
}

export function HarnessGlyph({
  harness,
  size = 12,
}: {
  harness: string | null | undefined;
  size?: number;
}) {
  const { cls } = getHarnessMeta(harness);
  if (cls === 'codex') return <CodexMarkIcon size={size} />;
  if (cls === 'claude') return <ClaudeMarkIcon size={size} />;
  if (cls === 'droid') return <DroidMarkIcon size={size} />;
  if (cls === 'antigravity') return <AntigravityMarkIcon size={size} />;
  if (cls === 'dsh') return <DshMarkIcon size={size} />;
  return <LayersIcon size={size} />;
}

export function HarnessBadge({
  harness,
  size = 'md',
  className,
}: {
  harness: string | null | undefined;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const { cls, label } = getHarnessMeta(harness);
  const iconSize = size === 'xs' ? 11 : size === 'sm' ? 12 : 14;
  return (
    <span
      className={`v5-harness-badge h-${cls} size-${size}${className ? ` ${className}` : ''}`}
      data-tip={label}
      aria-label={label}
    >
      <HarnessGlyph harness={harness} size={iconSize} />
    </span>
  );
}

export function getEffortSignalLevel(effort: string | null | undefined): 1 | 2 | 3 {
  const e = (effort ?? '').toLowerCase();
  if (e === 'low' || e === 'minimal' || e === 'none') return 1;
  if (e === 'high' || e === 'xhigh' || e === 'max') return 3;
  return 2;
}

interface ActiveTooltip {
  text: string;
  kbd?: string;
  left: number;
  top: number;
  placement: 'top' | 'bottom' | 'right';
}

/**
 * Single lightweight desktop-only tooltip portal activated by `data-tip` (+ optional `data-kbd`).
 * Completely inert on touch / coarse-pointer devices so mobile never suffers ghost tooltips,
 * and portaled to `document.body` so `overflow: hidden` toolbars never clip tooltips.
 */
export function DesktopTooltipLayer() {
  const [tip, setTip] = useState<ActiveTooltip | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    let activeTarget: HTMLElement | null = null;
    let showTimer: number | null = null;

    const clear = () => {
      if (showTimer !== null) {
        window.clearTimeout(showTimer);
        showTimer = null;
      }
      activeTarget = null;
      setTip(null);
    };

    const showFor = (el: HTMLElement) => {
      const text = el.getAttribute('data-tip');
      if (!text) {
        clear();
        return;
      }
      const kbd = el.getAttribute('data-kbd') || undefined;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        clear();
        return;
      }
      // For left mini-rail buttons, show tooltip cleanly to the right instead of drifting over the timeline
      if (el.closest('.v5-desktop-mini-rail')) {
        setTip({
          text,
          kbd,
          left: rect.right + 8,
          top: rect.top + rect.height / 2,
          placement: 'right',
        });
        return;
      }
      const preferBottom = rect.top < 54;
      const rawLeft = rect.left + rect.width / 2;
      const estHalf = Math.min(144, Math.max(36, Math.ceil(text.length * 6.5) + (kbd ? 24 : 12)));
      const clampedLeft = Math.max(estHalf + 8, Math.min(window.innerWidth - estHalf - 8, rawLeft));
      const top = preferBottom ? rect.bottom + 7 : rect.top - 7;
      setTip({
        text,
        kbd,
        left: clampedLeft,
        top,
        placement: preferBottom ? 'bottom' : 'top',
      });
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !isFinePointerDevice()) return;
      const target = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>('[data-tip]');
      if (!target) {
        if (activeTarget) clear();
        return;
      }
      if (target === activeTarget) return;
      activeTarget = target;
      if (showTimer !== null) window.clearTimeout(showTimer);
      showTimer = window.setTimeout(() => {
        if (activeTarget === target && document.contains(target)) {
          showFor(target);
        }
      }, 220);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeTarget) return;
      const rel = e.relatedTarget instanceof Element ? e.relatedTarget.closest<HTMLElement>('[data-tip]') : null;
      if (rel === activeTarget) return;
      clear();
    };

    const onFocusIn = (e: FocusEvent) => {
      if (!isFinePointerDevice()) return;
      const target = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>('[data-tip]');
      if (target && target.matches(':focus-visible')) {
        activeTarget = target;
        showFor(target);
      }
    };

    const onKeyDown = () => {
      if (activeTarget) clear();
    };

    document.addEventListener('pointerover', onPointerOver, { passive: true });
    document.addEventListener('pointerout', onPointerOut, { passive: true });
    document.addEventListener('pointerdown', clear, { passive: true });
    document.addEventListener('focusin', onFocusIn, { passive: true });
    document.addEventListener('focusout', clear, { passive: true });
    window.addEventListener('keydown', onKeyDown, { passive: true });
    window.addEventListener('scroll', clear, { passive: true, capture: true });
    window.addEventListener('resize', clear, { passive: true });

    return () => {
      if (showTimer !== null) window.clearTimeout(showTimer);
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('pointerdown', clear);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', clear);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
    };
  }, []);

  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el || !tip || tip.placement === 'right') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    if (rect.left < 8) {
      el.style.left = `${Math.round(tip.left + (8 - rect.left))}px`;
    } else if (rect.right > vw - 8) {
      el.style.left = `${Math.round(tip.left - (rect.right - (vw - 8)))}px`;
    }
  }, [tip]);

  if (!tip || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={tipRef}
      className={`v5-desktop-tooltip is-${tip.placement}`}
      style={{ left: tip.left, top: tip.top }}
      role="tooltip"
    >
      <span>{tip.text}</span>
      {tip.kbd && <kbd className="v5-desktop-tooltip-kbd">{tip.kbd}</kbd>}
    </div>,
    document.body,
  );
}
