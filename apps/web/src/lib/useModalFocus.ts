import { useEffect, useRef, type RefObject } from 'react';
import { hasActiveConfirmArm } from '../components/ui/ConfirmArm';

export const CHILD_DISMISSIBLE_POPOVER_SELECTOR = [
  '.cc-studio-select-menu',
  '.v4-quota-info-popover',
  '.v3-branch-popover',
  '.v3-ctx-ring-popover',
  '.v3-tps-popover',
  '.v3-model-popover',
  '.v3-stash-popover',
  '.dharma-sutra-popover',
  '.v3-diff-git-popover',
  '.v3-rewind-confirm',
].join(', ');

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const OVERLAY_LAYER_SELECTOR = [
  '.v3-modal-backdrop',
  '.v3-approval-sheet-backdrop',
  '.v3-confirm-modal-backdrop',
  '.v3-takeover-backdrop',
  '.v3-switch-preflight-backdrop',
  '.cc-ap-backdrop',
  '.v3-jump-backdrop',
  '.v3-shortcuts-backdrop',
  '.v3-text-modal-backdrop',
  '.cc-lightbox-backdrop',
  '.cc-feedback-lightbox',
  '.v4-quota-info-sheet-backdrop',
  '.v5-mobile-control-sheet',
  '.v3-stash-popover.is-mobile-sheet',
  '.v3-mobile-sheet-backdrop',
  '.v3-model-sheet-backdrop',
].join(', ');

function getVisibleFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return true;
  });
}

function getOverlayZIndex(el: Element): number {
  const raw = window.getComputedStyle(el).zIndex;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Returns true if `container` belongs to the topmost visible modal overlay in DOM/z-index order.
 * Prevents lower modals (e.g. SettingsModal) from intercepting Tab/Escape while JumpPalette,
 * ShortcutsHelp, or ConfirmModal is open above them.
 */
export function isTopmostModalContainer(container: HTMLElement | null): boolean {
  if (!container || typeof document === 'undefined') return false;
  const ownLayer = container.closest(OVERLAY_LAYER_SELECTOR) ?? container;
  const allLayers = Array.from(document.querySelectorAll(OVERLAY_LAYER_SELECTOR)).filter((node) => {
    if (!(node instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(node);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
  if (allLayers.length <= 1) return true;
  let topLayer = allLayers[0]!;
  let topZ = getOverlayZIndex(topLayer);
  for (let i = 1; i < allLayers.length; i += 1) {
    const candidate = allLayers[i]!;
    const z = getOverlayZIndex(candidate);
    if (z >= topZ) {
      topLayer = candidate;
      topZ = z;
    }
  }
  return topLayer === ownLayer || topLayer.contains(container) || container.contains(topLayer);
}

export interface UseModalFocusOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose?: () => void;
  canClose?: boolean;
  initialFocusSelector?: string;
  trapTab?: boolean;
  handleEscape?: boolean;
  restoreFocus?: boolean;
}

/**
 * Unified accessible modal keyboard lifecycle:
 * - Captures previously focused element and restores it on close
 * - Places initial focus inside container
 * - Traps Tab/Shift+Tab inside container (yielding automatically to higher stacked modals)
 * - Handles IME-safe Escape with stopPropagation when topmost & `canClose`
 */
export function useModalFocus({
  open,
  containerRef,
  onClose,
  canClose = true,
  initialFocusSelector,
  trapTab = true,
  handleEscape = true,
  restoreFocus = true,
}: UseModalFocusOptions) {
  const onCloseRef = useRef(onClose);
  const canCloseRef = useRef(canClose);
  onCloseRef.current = onClose;
  canCloseRef.current = canClose;

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const raf = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container) return;
      if (container.contains(document.activeElement)) return;
      if (initialFocusSelector) {
        const preferred = container.querySelector<HTMLElement>(initialFocusSelector);
        if (preferred && !preferred.hasAttribute('disabled')) {
          preferred.focus();
          return;
        }
      }
      const focusables = getVisibleFocusables(container);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const container = containerRef.current;
      if (!container || !isTopmostModalContainer(container)) return;

      if (handleEscape && e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (!canCloseRef.current) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        // Let inner popovers, armed inline confirmations, or child Escape traps consume Escape first
        if (hasActiveConfirmArm()) return;
        if (document.querySelector(CHILD_DISMISSIBLE_POPOVER_SELECTOR)) return;
        if (container.querySelector('[data-escape-trap="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current?.();
        return;
      }

      if (trapTab && e.key === 'Tab') {
        const active = document.activeElement;
        const childPop =
          active instanceof Element ? active.closest(CHILD_DISMISSIBLE_POPOVER_SELECTOR) : null;
        if (childPop && childPop !== container && !childPop.contains(container)) {
          return;
        }
        const focusables = getVisibleFocusables(container);
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (!active || !container.contains(active)) {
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

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown, true);
      if (restoreFocus && prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [open, containerRef, initialFocusSelector, trapTab, handleEscape, restoreFocus]);
}
