import { useEffect, useRef, type RefObject } from 'react';
import { hasActiveConfirmArm } from '../components/ui/ConfirmArm';
import {
  hasVisibleChildPopover,
  INTERNAL_CHILD_POPOVER_SELECTOR,
  isElementVisible,
  isTopmostModalContainer,
} from './modalLayers';

export {
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
  hasVisibleChildPopover,
  isTopmostModalContainer,
  type HasVisibleChildPopoverOptions,
} from './modalLayers';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getVisibleFocusables(root: HTMLElement): HTMLElement[] {
  // Native buttons can also be programmatic-only stops in a roving tab or radio group.
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && isElementVisible(el),
  );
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
        if (preferred && !preferred.hasAttribute('disabled') && isElementVisible(preferred)) {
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
        // Let inner popovers, armed inline confirmations, or visible child Escape traps consume Escape first
        if (hasActiveConfirmArm()) return;
        if (hasVisibleChildPopover({ container })) return;
        const hasVisibleEscapeTrap = Array.from(
          container.querySelectorAll<HTMLElement>('[data-escape-trap="true"]'),
        ).some(isElementVisible);
        if (hasVisibleEscapeTrap) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current?.();
        return;
      }

      if (trapTab && e.key === 'Tab') {
        const active = document.activeElement;
        const childPop =
          active instanceof Element ? active.closest(INTERNAL_CHILD_POPOVER_SELECTOR) : null;
        if (childPop && !container.contains(childPop) && !childPop.contains(container)) {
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
