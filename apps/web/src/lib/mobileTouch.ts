/**
 * Shared mobile & iOS Safari touch interaction primitives:
 *  - Fine-pointer detection (to avoid forcing virtual keyboards or hover mutations on touch devices)
 *  - Non-passive touchmove scroll-boundary containment (prevents scroll chaining to background feeds)
 *  - Fixed backdrop / scrim touch lock
 */

export function isFinePointerDevice(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  }
  return window.innerWidth > 860;
}

export interface TouchScrollGuardOptions {
  /** Selectors for inner vertically scrollable regions inside container */
  verticalScrollSelectors?: string[];
  /** Selectors for inner horizontally scrollable regions inside container */
  horizontalScrollSelectors?: string[];
  /** True when the container element itself scrolls vertically */
  allowSelfVerticalScroll?: boolean;
}

function findMatchingContainer(
  target: Node | null,
  root: HTMLElement,
  selectors: string[] | undefined,
): HTMLElement | null {
  if (!target || !selectors || selectors.length === 0) return null;
  const el = target instanceof Element ? target : target.parentElement;
  if (!el) return null;
  for (const sel of selectors) {
    const hit = el.closest<HTMLElement>(sel);
    if (hit && (hit === root || root.contains(hit))) {
      return hit;
    }
  }
  return null;
}

/**
 * Keeps native momentum scrolling smooth inside allowed inner scroll areas while blocking
 * overscroll boundaries and drags on non-scrollable chrome from bleeding into background feeds.
 */
export function attachTouchScrollGuard(
  container: HTMLElement,
  options: TouchScrollGuardOptions = {},
): () => void {
  let lastX = 0;
  let lastY = 0;

  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    lastX = t.clientX;
    lastY = t.clientY;
  };

  const onTouchMove = (e: TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - lastX;
    const dy = t.clientY - lastY;
    lastX = t.clientX;
    lastY = t.clientY;

    const target = e.target as Node | null;

    const horiz = findMatchingContainer(target, container, options.horizontalScrollSelectors);
    if (horiz) {
      const canScrollX = horiz.scrollWidth > horiz.clientWidth + 1;
      if (canScrollX && Math.abs(dx) >= Math.abs(dy)) {
        const atLeft = horiz.scrollLeft <= 0 && dx > 0;
        const atRight = horiz.scrollLeft >= horiz.scrollWidth - horiz.clientWidth - 1 && dx < 0;
        if (!atLeft && !atRight) {
          return;
        }
      }
      e.preventDefault();
      return;
    }

    const vert =
      findMatchingContainer(target, container, options.verticalScrollSelectors) ??
      (options.allowSelfVerticalScroll ? container : null);

    if (vert) {
      const maxScroll = vert.scrollHeight - vert.clientHeight;
      if (maxScroll <= 1) {
        e.preventDefault();
        return;
      }
      const atTop = vert.scrollTop <= 0 && dy > 0;
      const atBottom = vert.scrollTop >= maxScroll - 1 && dy < 0;
      if (atTop || atBottom) {
        e.preventDefault();
      }
      return;
    }

    e.preventDefault();
  };

  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchmove', onTouchMove, { passive: false });
  return () => {
    container.removeEventListener('touchstart', onTouchStart);
    container.removeEventListener('touchmove', onTouchMove);
  };
}

/**
 * Prevents touch drags on modal/drawer/sheet scrim backdrops from scrolling background content on iOS Safari.
 */
export function attachBackdropTouchLock(el: HTMLElement): () => void {
  const onTouchMove = (e: TouchEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  return () => {
    el.removeEventListener('touchmove', onTouchMove);
  };
}
