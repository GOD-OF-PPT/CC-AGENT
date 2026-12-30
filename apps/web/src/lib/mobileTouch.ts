import { useEffect, useRef, useState } from 'react';

/**
 * Shared mobile & iOS Safari / Android Chrome touch interaction primitives:
 *  - Unified pointer & viewport detection (fine vs coarse pointer, including landscape Pro Max & tablets)
 *  - Virtual keyboard / visualViewport CSS variables (--vvh, --kb-inset, --app-h)
 *  - Android back-gesture / browser back LIFO overlay dismissal (useBackDismiss)
 *  - Non-passive touchmove scroll-boundary containment with nested-scroll fallback & input exemptions
 *  - Fixed backdrop / scrim touch lock
 *  - Reliable clipboard copy helper with HTTP / non-secure fallback
 */

export function isFinePointerDevice(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) return true;
    if (window.matchMedia('(hover: none), (pointer: coarse)').matches) return false;
  }
  return window.innerWidth > 860;
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(hover: none), (pointer: coarse)').matches) return true;
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
  }
  return window.innerWidth <= 860;
}

export function isMobileTouchViewport(breakpoint = 860): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= breakpoint || !isFinePointerDevice();
}

export function isStandalonePwaDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && (navigator as Navigator & { standalone?: boolean }).standalone === true) {
    return true;
  }
  return Boolean(
    typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches,
  );
}

export function isIosStandalonePwa(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  const ua = nav.userAgent || '';
  const isIosDevice =
    /iPhone|iPad|iPod/i.test(ua) ||
    (nav.platform === 'MacIntel' && typeof nav.maxTouchPoints === 'number' && nav.maxTouchPoints > 1);
  if (!isIosDevice) return false;
  return isStandalonePwaDisplayMode();
}

export function useIsMobileTouch(breakpoint = 860): boolean {
  const [mobile, setMobile] = useState<boolean>(() => isMobileTouchViewport(breakpoint));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setMobile(isMobileTouchViewport(breakpoint));
    sync();
    window.addEventListener('resize', sync);
    const fineMq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(hover: hover) and (pointer: fine)')
        : null;
    const widthMq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(`(max-width: ${breakpoint}px)`)
        : null;
    fineMq?.addEventListener?.('change', sync);
    widthMq?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener('resize', sync);
      fineMq?.removeEventListener?.('change', sync);
      widthMq?.removeEventListener?.('change', sync);
    };
  }, [breakpoint]);

  return mobile;
}

export const VISUAL_VIEWPORT_EVENT = 'cc-visual-viewport-change';

/**
 * Syncs window.visualViewport into CSS custom properties on <html>:
 *  - --vvh: current visual viewport height (px)
 *  - --kb-inset: estimated virtual keyboard occlusion at viewport bottom (px)
 *  - --app-h: visual height when keyboard is open, else 100dvh
 * Also toggles html[data-kb-open="1"] and dispatches VISUAL_VIEWPORT_EVENT so
 * TerminalView & useTimelineFollow can adapt immediately.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const root = document.documentElement;
    let rafId = 0;
    let focusOutTimer: number | null = null;

    const apply = () => {
      rafId = 0;
      const vv = window.visualViewport;
      const layoutH = window.innerHeight || root.clientHeight || 0;
      const isPinchZoomed = Boolean(vv && typeof vv.scale === 'number' && Math.abs(vv.scale - 1) > 0.05);
      const vvh = vv && !isPinchZoomed ? Math.max(200, Math.round(vv.height)) : layoutH;
      const offsetTop = vv ? Math.max(0, vv.offsetTop) : 0;
      const rawKb = vv && !isPinchZoomed ? Math.round(layoutH - vv.height - offsetTop) : 0;
      const kbInset = rawKb > 60 ? rawKb : 0;

      if (vvh > 0) {
        root.style.setProperty('--vvh', `${vvh}px`);
      }
      root.style.setProperty('--kb-inset', `${kbInset}px`);
      if (kbInset > 0) {
        root.setAttribute('data-kb-open', '1');
        root.style.setProperty('--app-h', `${vvh}px`);
      } else {
        root.removeAttribute('data-kb-open');
        root.style.removeProperty('--app-h');
      }
      window.dispatchEvent(
        new CustomEvent(VISUAL_VIEWPORT_EVENT, { detail: { vvh, kbInset, offsetTop } }),
      );
    };

    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(apply);
    };

    // Recover stray iOS Safari scroll offset after virtual keyboard closes
    const onFocusOut = () => {
      if (focusOutTimer !== null) window.clearTimeout(focusOutTimer);
      focusOutTimer = window.setTimeout(() => {
        focusOutTimer = null;
        const active = document.activeElement;
        const stillInput =
          active instanceof HTMLElement &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.isContentEditable);
        if (!stillInput && window.scrollY !== 0) {
          window.scrollTo(0, 0);
        }
        schedule();
      }, 80);
    };

    apply();
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    window.addEventListener('focusout', onFocusOut);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (focusOutTimer !== null) window.clearTimeout(focusOutTimer);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      window.removeEventListener('focusout', onFocusOut);
      vv?.removeEventListener('resize', schedule);
      vv?.removeEventListener('scroll', schedule);
    };
  }, []);
}

/* ── LIFO Back-Gesture Overlay Dismissal (Android Back / Browser Back) ── */

interface BackDismissEntry {
  id: number;
  onClose: () => boolean | void;
}

const PAGE_SENTINEL_EPOCH = `cc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const backDismissStack: BackDismissEntry[] = [];
let backDismissSeq = 0;
let sentinelPushed = false;
let sentinelDepth = 0;
let suppressNextSentinelPop = false;
let sentinelCleanupTimer: number | null = null;
let sentinelCleanupToken = 0;
let popListenerAttached = false;

function hasSentinelState(): boolean {
  try {
    const st = window.history?.state as {
      __ccBackSentinel?: boolean;
      __ccBackSentinelEpoch?: string;
    } | null;
    return Boolean(
      typeof window !== 'undefined' &&
        st &&
        typeof st === 'object' &&
        st.__ccBackSentinel === true &&
        st.__ccBackSentinelEpoch === PAGE_SENTINEL_EPOCH,
    );
  } catch {
    return false;
  }
}

function pushBackSentinel(): void {
  if (typeof window === 'undefined' || !window.history?.pushState) return;
  if (sentinelPushed && hasSentinelState()) return;
  try {
    const prevState =
      window.history.state && typeof window.history.state === 'object'
        ? window.history.state
        : {};
    window.history.pushState(
      { ...prevState, __ccBackSentinel: true, __ccBackSentinelEpoch: PAGE_SENTINEL_EPOCH },
      '',
    );
    sentinelPushed = true;
    sentinelDepth += 1;
  } catch {
    // ignore sandboxed history restrictions
  }
}

function cancelPendingSentinelCleanup(): void {
  sentinelCleanupToken += 1;
  if (sentinelCleanupTimer !== null) {
    clearTimeout(sentinelCleanupTimer);
    sentinelCleanupTimer = null;
  }
}

function clearSentinelStateInPlace(): void {
  try {
    if (!window.history?.replaceState) return;
    const cur =
      window.history.state && typeof window.history.state === 'object'
        ? { ...(window.history.state as Record<string, unknown>) }
        : null;
    if (cur) {
      delete cur.__ccBackSentinel;
      delete cur.__ccBackSentinelEpoch;
    }
    window.history.replaceState(cur && Object.keys(cur).length > 0 ? cur : null, '');
  } catch {
    // ignore sandboxed history restrictions
  }
}

function scheduleSentinelCleanup(): void {
  if (typeof window === 'undefined') return;
  cancelPendingSentinelCleanup();
  const token = sentinelCleanupToken;
  sentinelCleanupTimer = window.setTimeout(() => {
    sentinelCleanupTimer = null;
    if (token !== sentinelCleanupToken || backDismissStack.length > 0) return;
    if (sentinelDepth > 0 && sentinelPushed && hasSentinelState()) {
      sentinelPushed = false;
      sentinelDepth = Math.max(0, sentinelDepth - 1);
      // Never call history.back() at root depth (history.length <= 1) in standalone PWA mode,
      // which can blank or exit the standalone WebView container.
      if (isStandalonePwaDisplayMode() && (window.history?.length ?? 0) <= 1) {
        clearSentinelStateInPlace();
        maybeDetachPopListener();
        return;
      }
      suppressNextSentinelPop = true;
      try {
        window.history.back();
      } catch {
        suppressNextSentinelPop = false;
      }
    } else {
      sentinelPushed = false;
      maybeDetachPopListener();
    }
  }, 60);
}

function handleGlobalPopState() {
  if (suppressNextSentinelPop) {
    suppressNextSentinelPop = false;
    maybeDetachPopListener();
    return;
  }
  cancelPendingSentinelCleanup();
  if (sentinelDepth > 0) {
    sentinelDepth -= 1;
  }
  sentinelPushed = sentinelDepth > 0 && hasSentinelState();
  const top = backDismissStack[backDismissStack.length - 1];
  if (!top) {
    maybeDetachPopListener();
    return;
  }
  let res: boolean | void;
  try {
    res = top.onClose();
  } catch {
    res = undefined;
  }
  if (res === false) {
    // Busy overlay absorbed Back: keep entry on stack and re-arm sentinel if still active
    if (backDismissStack.length > 0) {
      pushBackSentinel();
    } else {
      maybeDetachPopListener();
    }
    return;
  }
  const idx = backDismissStack.indexOf(top);
  if (idx >= 0) {
    backDismissStack.splice(idx, 1);
  }
  if (backDismissStack.length > 0) {
    // Re-arm sentinel so the next Back swipe closes the next stacked overlay
    pushBackSentinel();
  } else {
    maybeDetachPopListener();
  }
}

function ensurePopListener() {
  if (popListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('popstate', handleGlobalPopState);
  popListenerAttached = true;
}

function maybeDetachPopListener() {
  if (
    !popListenerAttached ||
    backDismissStack.length > 0 ||
    suppressNextSentinelPop ||
    typeof window === 'undefined'
  ) {
    return;
  }
  window.removeEventListener('popstate', handleGlobalPopState);
  popListenerAttached = false;
}

/**
 * Registers an overlay (drawer, dock, modal, bottom sheet, fullscreen terminal)
 * onto a single-sentinel browser history stack so Android system back gesture
 * dismisses the topmost overlay cleanly without racing same-tick transitions
 * (e.g. closing drawer while opening Settings).
 *
 * Scoped strictly to mobile / coarse-pointer viewports so desktop browsers
 * never have history entries pushed or popped on modal open/close/unmount.
 */
export function useBackDismiss(
  open: boolean,
  onClose: () => boolean | void,
  _label = 'overlay',
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof window === 'undefined' || !window.history?.pushState) return;
    // iOS standalone Home-Screen PWAs have no hardware/browser Back button; skipping pushState/history.back()
    // prevents edge-swipe + programmatic history.back() races from popping past start_url into a white screen.
    if (!isMobileTouchViewport() || isIosStandalonePwa()) return;
    cancelPendingSentinelCleanup();
    const entry: BackDismissEntry = {
      id: ++backDismissSeq,
      onClose: () => onCloseRef.current(),
    };
    backDismissStack.push(entry);
    ensurePopListener();
    pushBackSentinel();

    return () => {
      const idx = backDismissStack.indexOf(entry);
      if (idx >= 0) {
        backDismissStack.splice(idx, 1);
      }
      if (backDismissStack.length === 0) {
        if (sentinelDepth > 0 && sentinelPushed && hasSentinelState()) {
          scheduleSentinelCleanup();
        } else {
          sentinelPushed = false;
          maybeDetachPopListener();
        }
      }
    };
  }, [open]);
}

/* ── Touch Scroll Boundary Containment ── */

export interface TouchScrollGuardOptions {
  /** Selectors for inner vertically scrollable regions inside container */
  verticalScrollSelectors?: string[];
  /** Selectors for inner horizontally scrollable regions inside container */
  horizontalScrollSelectors?: string[];
  /** True when the container element itself scrolls vertically */
  allowSelfVerticalScroll?: boolean;
}

function findMatchingContainers(
  target: Node | null,
  root: HTMLElement,
  selectors: string[] | undefined,
): HTMLElement[] {
  if (!target || !selectors || selectors.length === 0) return [];
  const el = target instanceof Element ? target : target.parentElement;
  if (!el) return [];
  const hits: HTMLElement[] = [];
  for (const sel of selectors) {
    const hit = el.closest<HTMLElement>(sel);
    if (hit && (hit === root || root.contains(hit)) && !hits.includes(hit)) {
      hits.push(hit);
    }
  }
  return hits;
}

function isEditableTouchTarget(target: Node | null): boolean {
  const el = target instanceof Element ? target : target?.parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
    ),
  );
}

function canScrollVerticallyInDirection(el: HTMLElement, dy: number): boolean {
  const maxScroll = el.scrollHeight - el.clientHeight;
  if (maxScroll <= 1) return false;
  const atTop = el.scrollTop <= 0 && dy > 0;
  const atBottom = el.scrollTop >= maxScroll - 1 && dy < 0;
  return !atTop && !atBottom;
}

/**
 * Keeps native momentum scrolling smooth inside allowed inner scroll areas while blocking
 * overscroll boundaries and drags on non-scrollable chrome from bleeding into background feeds.
 * - Preserves text cursor / magnifier drag inside editable inputs/textareas.
 * - Falls back from an inner vertical scroll container at its boundary to container itself
 *   when allowSelfVerticalScroll is true.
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
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - lastX;
    const dy = t.clientY - lastY;
    lastX = t.clientX;
    lastY = t.clientY;

    const target = e.target as Node | null;

    // Never hijack cursor drag or selection loupe inside text inputs
    if (isEditableTouchTarget(target)) {
      return;
    }

    e.stopPropagation();

    const horizHits = findMatchingContainers(target, container, options.horizontalScrollSelectors);
    const horiz = horizHits[0] ?? null;
    if (horiz) {
      const canScrollX = horiz.scrollWidth > horiz.clientWidth + 1;
      if (canScrollX && Math.abs(dx) >= Math.abs(dy)) {
        const atLeft = horiz.scrollLeft <= 0 && dx > 0;
        const atRight = horiz.scrollLeft >= horiz.scrollWidth - horiz.clientWidth - 1 && dx < 0;
        if (!atLeft && !atRight) {
          return;
        }
      }
      // If vertical swipe started on a horizontal bar inside a scrollable container, fall through to vertical handling
      const hasVerticalFallback =
        options.allowSelfVerticalScroll ||
        findMatchingContainers(target, container, options.verticalScrollSelectors).length > 0;
      if (!(hasVerticalFallback && Math.abs(dy) > Math.abs(dx))) {
        e.preventDefault();
        return;
      }
    }

    const innerVerts = findMatchingContainers(target, container, options.verticalScrollSelectors);
    if (innerVerts.length > 0) {
      for (const v of innerVerts) {
        if (canScrollVerticallyInDirection(v, dy)) {
          return;
        }
      }
      // Fallback to container scroll when inner regions are short or already at boundary
      if (
        options.allowSelfVerticalScroll &&
        !innerVerts.includes(container) &&
        canScrollVerticallyInDirection(container, dy)
      ) {
        return;
      }
      e.preventDefault();
      return;
    }

    if (options.allowSelfVerticalScroll) {
      if (canScrollVerticallyInDirection(container, dy)) {
        return;
      }
      e.preventDefault();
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
    // Allow pinch-zoom gestures (2+ fingers) for accessibility
    if (e.touches.length > 1) return;
    if (e.target !== el) return;
    e.preventDefault();
    e.stopPropagation();
  };
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  return () => {
    el.removeEventListener('touchmove', onTouchMove);
  };
}

/**
 * Ref-counted lock for `body.v3-model-sheet-open` so nested mobile sheets
 * (e.g. BaseBranchPicker opened from inside Mobile Control Deck) do not unlock
 * background scroll or restore floating widgets while the parent sheet is still open.
 */
let modelSheetBodyLockCount = 0;

export function acquireModelSheetBodyLock(): () => void {
  if (typeof document === 'undefined') return () => {};
  modelSheetBodyLockCount += 1;
  document.body.classList.add('v3-model-sheet-open');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    modelSheetBodyLockCount = Math.max(0, modelSheetBodyLockCount - 1);
    if (modelSheetBodyLockCount === 0) {
      document.body.classList.remove('v3-model-sheet-open');
    }
  };
}

/**
 * Reliable clipboard copy across HTTPS, localhost, and HTTP LAN contexts.
 * Returns true only when copy actually succeeded so callers never falsely claim "已复制".
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.fontSize = '16px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
