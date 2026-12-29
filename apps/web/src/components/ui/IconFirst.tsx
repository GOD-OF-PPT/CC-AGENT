import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isFinePointerDevice, VISUAL_VIEWPORT_EVENT } from '../../lib/mobileTouch';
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
      role="img"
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
  anchorTop: number;
  anchorBottom: number;
  anchorLeft: number;
  anchorRight: number;
  flipped?: boolean;
}

function getViewportBounds(): { left: number; top: number; width: number; height: number } {
  if (typeof window === 'undefined') {
    return { left: 0, top: 0, width: 1280, height: 800 };
  }
  const vv = window.visualViewport;
  const width =
    vv && typeof vv.width === 'number' && Number.isFinite(vv.width) && vv.width > 0
      ? vv.width
      : window.innerWidth || 1280;
  const height =
    vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
      ? vv.height
      : window.innerHeight || 800;
  const left =
    vv && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft)
      ? vv.offsetLeft
      : 0;
  const top =
    vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop)
      ? vv.offsetTop
      : 0;
  return { left, top, width, height };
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
      const vp = getViewportBounds();
      // For left mini-rail buttons, show tooltip cleanly to the right instead of drifting over the timeline
      if (el.closest('.v5-desktop-mini-rail')) {
        setTip({
          text,
          kbd,
          left: rect.right + 8,
          top: rect.top + rect.height / 2,
          placement: 'right',
          anchorTop: rect.top,
          anchorBottom: rect.bottom,
          anchorLeft: rect.left,
          anchorRight: rect.right,
        });
        return;
      }
      const preferBottom = rect.top - vp.top < 54;
      const rawLeft = rect.left + rect.width / 2;
      const estHalf = Math.min(144, Math.max(36, Math.ceil(text.length * 6.5) + (kbd ? 24 : 12)));
      const minX = vp.left + 8;
      const maxX = vp.left + vp.width - 8;
      const clampedLeft =
        maxX - minX <= estHalf * 2
          ? vp.left + vp.width / 2
          : Math.max(minX + estHalf, Math.min(maxX - estHalf, rawLeft));
      const top = preferBottom ? rect.bottom + 7 : rect.top - 7;
      setTip({
        text,
        kbd,
        left: clampedLeft,
        top,
        placement: preferBottom ? 'bottom' : 'top',
        anchorTop: rect.top,
        anchorBottom: rect.bottom,
        anchorLeft: rect.left,
        anchorRight: rect.right,
      });
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !isFinePointerDevice()) {
        clear();
        return;
      }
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

    const onVisibilityChange = () => {
      if (document.hidden) clear();
    };

    document.addEventListener('pointerover', onPointerOver, { passive: true });
    document.addEventListener('pointerout', onPointerOut, { passive: true });
    document.addEventListener('pointerdown', clear, { passive: true });
    document.addEventListener('touchstart', clear, { passive: true });
    document.addEventListener('focusin', onFocusIn, { passive: true });
    document.addEventListener('focusout', clear, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, { passive: true });
    window.addEventListener('scroll', clear, { passive: true, capture: true });
    window.addEventListener('resize', clear, { passive: true });
    window.addEventListener('blur', clear, { passive: true });
    window.addEventListener(VISUAL_VIEWPORT_EVENT, clear, { passive: true });

    return () => {
      if (showTimer !== null) window.clearTimeout(showTimer);
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('pointerdown', clear);
      document.removeEventListener('touchstart', clear);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', clear);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, clear);
    };
  }, []);

  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el || !tip) return;
    el.style.left = `${tip.left}px`;
    el.style.top = `${tip.top}px`;
    const rect = el.getBoundingClientRect();
    if (
      rect.width === 0 &&
      rect.height === 0 &&
      rect.left === 0 &&
      rect.right === 0 &&
      rect.top === 0 &&
      rect.bottom === 0
    ) {
      return;
    }
    const vp = getViewportBounds();
    const minX = vp.left + 8;
    const maxX = vp.left + vp.width - 8;
    const minY = vp.top + 8;
    const maxY = vp.top + vp.height - 8;
    const tipHeight = rect.height || Math.max(0, rect.bottom - rect.top);

    if (!tip.flipped && (tip.placement === 'top' || tip.placement === 'bottom')) {
      if (tip.placement === 'bottom' && rect.bottom > maxY) {
        const flippedTop = tip.anchorTop - 7;
        if (flippedTop - tipHeight >= minY) {
          setTip((prev) =>
            prev && !prev.flipped
              ? { ...prev, placement: 'top', top: flippedTop, flipped: true }
              : prev,
          );
          return;
        }
      } else if (tip.placement === 'top' && rect.top < minY) {
        const flippedTop = tip.anchorBottom + 7;
        if (flippedTop + tipHeight <= maxY) {
          setTip((prev) =>
            prev && !prev.flipped
              ? { ...prev, placement: 'bottom', top: flippedTop, flipped: true }
              : prev,
          );
          return;
        }
      }
    }

    let nextLeft = tip.left;
    if (rect.left < minX) {
      nextLeft = Math.round(tip.left + (minX - rect.left));
    } else if (rect.right > maxX) {
      nextLeft = Math.round(tip.left - (rect.right - maxX));
    }
    const shiftedLeftEdge = rect.left + (nextLeft - tip.left);
    if (shiftedLeftEdge < minX) {
      nextLeft = Math.round(nextLeft + (minX - shiftedLeftEdge));
    }
    el.style.left = `${nextLeft}px`;

    let nextTop = tip.top;
    if (rect.top < minY) {
      nextTop = Math.round(tip.top + (minY - rect.top));
    } else if (rect.bottom > maxY) {
      nextTop = Math.round(tip.top - (rect.bottom - maxY));
    }
    const shiftedTopEdge = rect.top + (nextTop - tip.top);
    if (shiftedTopEdge < minY) {
      nextTop = Math.round(nextTop + (minY - shiftedTopEdge));
    }
    el.style.top = `${nextTop}px`;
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
