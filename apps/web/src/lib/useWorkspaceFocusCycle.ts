import { useEffect, useRef } from 'react';

export const WORKSPACE_AREA_ORDER = ['sidebar', 'timeline', 'composer', 'inspector'] as const;
export type WorkspaceArea = (typeof WORKSPACE_AREA_ORDER)[number];

const AREA_LABELS: Record<WorkspaceArea, string> = {
  sidebar: '左侧会话栏',
  timeline: '对话时间线',
  composer: '消息输入框',
  inspector: '右侧检查器',
};

const FOCUSABLE_SELECTOR = [
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'button:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isVisibleElement(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.hasAttribute('disabled')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return el.offsetParent !== null || el.getClientRects().length > 0;
}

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

function findFirstVisibleFocusable(root: HTMLElement): HTMLElement | null {
  const candidates = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  for (const el of candidates) {
    if (isVisibleElement(el)) return el;
  }
  return null;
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
  const ringTimerRef = useRef<number | null>(null);
  const activeRingElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!enabled) return;

    let liveRegion: HTMLDivElement | null = null;
    const announceArea = (area: WorkspaceArea) => {
      if (typeof document === 'undefined') return;
      if (!liveRegion) {
        liveRegion = document.createElement('div');
        liveRegion.setAttribute('aria-live', 'polite');
        liveRegion.setAttribute('aria-atomic', 'true');
        liveRegion.style.cssText =
          'position:fixed;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;';
        document.body.appendChild(liveRegion);
      }
      liveRegion.textContent = `已聚焦：${AREA_LABELS[area] ?? area}`;
    };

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
        isVisibleElement(remembered)
      ) {
        focusTarget = remembered;
      } else if (next.area === 'composer') {
        const ta = next.el.querySelector<HTMLElement>('textarea:not([disabled])');
        focusTarget = ta && isVisibleElement(ta) ? ta : findFirstVisibleFocusable(next.el);
      } else if (next.area === 'timeline') {
        focusTarget = next.el.querySelector<HTMLElement>('.cc-feed') ?? next.el;
      } else {
        focusTarget = findFirstVisibleFocusable(next.el);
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
      announceArea(next.area);

      if (ringTimerRef.current !== null) {
        window.clearTimeout(ringTimerRef.current);
        ringTimerRef.current = null;
      }
      if (activeRingElRef.current && activeRingElRef.current !== next.el) {
        activeRingElRef.current.classList.remove('v3-area-focus-ring');
      }
      activeRingElRef.current = next.el;
      next.el.classList.remove('v3-area-focus-ring');
      void next.el.offsetWidth;
      next.el.classList.add('v3-area-focus-ring');
      ringTimerRef.current = window.setTimeout(() => {
        next.el.classList.remove('v3-area-focus-ring');
        if (activeRingElRef.current === next.el) activeRingElRef.current = null;
        ringTimerRef.current = null;
      }, 900);
    };

    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyDown);
      if (ringTimerRef.current !== null) {
        window.clearTimeout(ringTimerRef.current);
        ringTimerRef.current = null;
      }
      if (activeRingElRef.current) {
        activeRingElRef.current.classList.remove('v3-area-focus-ring');
        activeRingElRef.current = null;
      }
      if (liveRegion) {
        liveRegion.remove();
        liveRegion = null;
      }
    };
  }, [enabled]);
}
