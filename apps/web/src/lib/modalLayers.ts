export const CHILD_DISMISSIBLE_POPOVER_SELECTOR = [
  '.cc-studio-select-menu',
  '.cc-local-perm-popover',
  '.v4-quota-info-popover',
  '.v3-branch-popover',
  '.v3-ctx-ring-popover',
  '.v3-tps-popover',
  '.v3-model-popover',
  '.v3-stash-popover',
  '.dharma-sutra-popover',
  '.v3-diff-git-popover',
  '.v3-rewind-confirm',
  '.v3-channel-form-card',
  '.cc-disabled-touch-tip',
].join(', ');

export const INTERNAL_CHILD_POPOVER_SELECTOR = `${CHILD_DISMISSIBLE_POPOVER_SELECTOR}, .cc-so-split-menu`;

const BACKDROP_OVERLAY_LAYER_SELECTOR = [
  '.v3-modal-backdrop',
  '.v3-secondary-modal-backdrop',
  '.v3-settings-backdrop',
  '.cc-feedback-backdrop',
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

const OVERLAY_LAYER_SELECTOR = [
  BACKDROP_OVERLAY_LAYER_SELECTOR,
  '[role="dialog"][aria-modal="true"]',
].join(', ');

export function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    if (window.getComputedStyle(parent).display === 'none') return false;
    parent = parent.parentElement;
  }
  return true;
}

function getEffectiveOverlayZIndex(el: HTMLElement): number {
  const selfParsed = Number.parseInt(window.getComputedStyle(el).zIndex, 10);
  if (Number.isFinite(selfParsed)) return selfParsed;
  let cur: HTMLElement | null = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    if (style.position !== 'static') {
      const parsed = Number.parseInt(style.zIndex, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    cur = cur.parentElement;
  }
  return 0;
}

function isOwnBackdropInnerDialog(el: HTMLElement): boolean {
  if (!el.matches('[role="dialog"][aria-modal="true"]')) return false;
  if (el.matches(BACKDROP_OVERLAY_LAYER_SELECTOR)) return false;
  const parentBackdrop = el.parentElement?.closest<HTMLElement>(BACKDROP_OVERLAY_LAYER_SELECTOR);
  if (!parentBackdrop) return false;
  const parentDialog = el.parentElement?.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
  if (parentDialog && (parentDialog === parentBackdrop || parentBackdrop.contains(parentDialog))) {
    return false;
  }
  const selfParsed = Number.parseInt(window.getComputedStyle(el).zIndex, 10);
  if (Number.isFinite(selfParsed) && selfParsed > getEffectiveOverlayZIndex(parentBackdrop)) {
    return false;
  }
  return true;
}

function resolveCanonicalOverlayLayer(node: HTMLElement | null): HTMLElement | null {
  if (!node) return null;
  let layer = node.closest<HTMLElement>(OVERLAY_LAYER_SELECTOR);
  while (layer && isOwnBackdropInnerDialog(layer)) {
    layer = layer.parentElement?.closest<HTMLElement>(OVERLAY_LAYER_SELECTOR) ?? null;
  }
  return layer;
}

function getVisibleCanonicalOverlayLayers(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_LAYER_SELECTOR)).filter(
    (node) => isElementVisible(node) && !isOwnBackdropInnerDialog(node),
  );
}

/** Returns the visible layer receiving keyboard input, or null for the page. */
export function getTopmostModalLayer(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const allLayers = getVisibleCanonicalOverlayLayers();
  if (allLayers.length === 0) return null;
  let topLayer = allLayers[0]!;
  let topZ = getEffectiveOverlayZIndex(topLayer);
  for (let i = 1; i < allLayers.length; i += 1) {
    const candidate = allLayers[i]!;
    const z = getEffectiveOverlayZIndex(candidate);
    if (
      z > topZ ||
      (z === topZ &&
        Boolean(topLayer.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING))
    ) {
      topLayer = candidate;
      topZ = z;
    }
  }
  return topLayer;
}

/**
 * Returns true if the visible container belongs to the topmost overlay in DOM/z-index order,
 * or to the page when no overlay is visible.
 */
export function isTopmostModalContainer(container: HTMLElement | null): boolean {
  if (!container || typeof document === 'undefined' || !isElementVisible(container)) return false;
  const topLayer = getTopmostModalLayer();
  if (!topLayer) return true;
  const ownLayer = resolveCanonicalOverlayLayer(container);
  return ownLayer !== null && (topLayer === ownLayer || topLayer.contains(container));
}

export interface HasVisibleChildPopoverOptions {
  container?: HTMLElement | null;
  exclude?: HTMLElement | null;
  extraSelector?: string;
}

/**
 * Returns true if a visible dismissible child popover (including `.cc-so-split-menu` and any
 * `extraSelector`) is currently open within the same interactive layer or portaled onto `document.body`.
 * Prevents parent modals/traps from swallowing Escape before inner popovers dismiss, while ignoring
 * popovers buried inside lower modal layers.
 */
export function hasVisibleChildPopover(options?: HasVisibleChildPopoverOptions): boolean {
  if (typeof document === 'undefined') return false;
  const selector = options?.extraSelector
    ? `${INTERNAL_CHILD_POPOVER_SELECTOR}, ${options.extraSelector}`
    : INTERNAL_CHILD_POPOVER_SELECTOR;
  const container = options?.container ?? null;
  const exclude = options?.exclude ?? null;
  const containerLayer = container ? resolveCanonicalOverlayLayer(container) : null;

  const popovers = document.querySelectorAll<HTMLElement>(selector);
  for (const pop of popovers) {
    if (!isElementVisible(pop)) continue;
    if (exclude && (pop === exclude || exclude.contains(pop))) continue;
    if (!container) return true;
    if (pop === container || pop.contains(container)) continue;
    if (container.contains(pop)) return true;
    const popLayer = resolveCanonicalOverlayLayer(pop);
    if (popLayer) {
      if (popLayer === containerLayer || isTopmostModalContainer(pop)) return true;
      continue;
    }
    if (pop.parentElement === document.body || !containerLayer) return true;
  }
  return false;
}
