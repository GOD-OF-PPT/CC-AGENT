import { useEffect, useRef } from 'react';

export const WORKSPACE_AREA_ORDER = ['sidebar', 'timeline', 'composer', 'inspector'] as const;
export type WorkspaceArea = (typeof WORKSPACE_AREA_ORDER)[number];

const FOCUSABLE_SELECTOR = [
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'button:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isVisibleLandmark(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.classList.contains('collapsed') || el.classList.contains('is-hidden')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 16 && rect.height > 16;
}

function getVisibleAreas(): Array<{ area: WorkspaceArea; el: HTMLElement }> {
  const result: Array<{ area: WorkspaceArea; el: HTMLElement }> = [];
  for (const area of WORKSPACE_AREA_ORDER) {
    const el = document.querySelector<HTMLElement>(`[data-workspace-area="${area}"]`);
    if (el && isVisibleLandmark(el)) {
      result.push({ area, el });
    }
  }
  return result;
}

export function resolveNextAreaIndex(
  currentIndex: number,
  total: number,
  reverse: boolean,
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0) return reverse ? total - 1 : 0;
  return reverse ? (currentIndex - 1 + total) % total : (currentIndex + 1) % total;
}

/**
 * T3 Code-inspired F6 / Shift+F6 workspace landmark focus ring.
 * Cycles between visible `[data-workspace-area]` panels while remembering
 * the most recently focused control in each area.
 */
export function useWorkspaceFocusCycle(enabled: boolean): void {
  const lastFocusedByAreaRef = useRef<Map<WorkspaceArea, HTMLElement>>(new Map());

  useEffect(() => {
    if (!enabled) return;

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) return;
      const landmark = target.closest<HTMLElement>('[data-workspace-area]');
      const area = landmark?.getAttribute('data-workspace-area') as WorkspaceArea | null;
      if (area && (WORKSPACE_AREA_ORDER as readonly string[]).includes(area)) {
        lastFocusedByAreaRef.current.set(area, target);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'F6' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;

      const areas = getVisibleAreas();
      if (areas.length === 0) return;

      e.preventDefault();

      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const curLandmark = activeEl?.closest<HTMLElement>('[data-workspace-area]') ?? null;
      const curArea = curLandmark?.getAttribute('data-workspace-area') as WorkspaceArea | null;
      const curIdx = curArea ? areas.findIndex((a) => a.area === curArea) : -1;
      const nextIdx = resolveNextAreaIndex(curIdx, areas.length, e.shiftKey);
      const next = areas[nextIdx];
      if (!next) return;

      const remembered = lastFocusedByAreaRef.current.get(next.area);
      let focusTarget: HTMLElement | null = null;
      if (
        remembered &&
        remembered.isConnected &&
        next.el.contains(remembered) &&
        !remembered.hasAttribute('disabled')
      ) {
        focusTarget = remembered;
      } else if (next.area === 'composer') {
        focusTarget = next.el.querySelector<HTMLElement>('textarea:not([disabled])');
      } else if (next.area === 'timeline') {
        focusTarget = next.el.querySelector<HTMLElement>('.cc-feed') ?? next.el;
      } else {
        focusTarget = next.el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      }

      const targetToFocus = focusTarget ?? next.el;
      if (!targetToFocus.hasAttribute('tabindex') && targetToFocus === next.el) {
        targetToFocus.setAttribute('tabindex', '-1');
      } else if (
        next.area === 'timeline' &&
        targetToFocus.classList.contains('cc-feed') &&
        !targetToFocus.hasAttribute('tabindex')
      ) {
        targetToFocus.setAttribute('tabindex', '-1');
      }
      targetToFocus.focus({ preventScroll: true });

      next.el.classList.remove('v3-area-focus-ring');
      void next.el.offsetWidth;
      next.el.classList.add('v3-area-focus-ring');
      window.setTimeout(() => {
        next.el.classList.remove('v3-area-focus-ring');
      }, 900);
    };

    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled]);
}
