import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { VISUAL_VIEWPORT_EVENT } from '../../../lib/mobileTouch';

const FOLLOW_THRESHOLD_PX = 80;
export const TimelineHydrationContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

function hydratedBlockId(id: string, aliases: ReadonlyMap<string, string> | undefined): string {
  // Structured blocks (e.g. q- and mdq-) retain their prefix across hydration.
  const start = id.indexOf('ws_');
  if (start < 0 || !aliases) return id;
  let target = id.slice(start);
  // Several earlier deltas may arrive in a single React batch before hydration.
  for (let i = 0; i < aliases.size; i++) {
    const next = aliases.get(target);
    if (!next || next === target) break;
    target = next;
  }
  return id.slice(0, start) + target;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const INNER_SCROLLABLE_SELECTOR =
  '.v3-tool-pre, .v3-inline-diff-lines, .cc-md-pre, .cc-md-table-wrap, .v3-text-modal-pre, .v3-mermaid-svg, .v3-reasoning-body-scroll';

export function isInnerScrollableHandlingGesture(
  target: EventTarget | null,
  root: HTMLElement,
  dx: number,
  dy: number,
): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  const inner = el.closest<HTMLElement>(INNER_SCROLLABLE_SELECTOR);
  if (!inner || inner === root || !root.contains(inner)) return false;

  const canScrollX = inner.scrollWidth > inner.clientWidth + 2;
  const canScrollY = inner.scrollHeight > inner.clientHeight + 2;

  // Horizontal pan inside code block / table / diagram should never detach vertical timeline follow
  if (canScrollX && Math.abs(dx) >= Math.abs(dy)) {
    return true;
  }
  if (canScrollY) {
    const atTop = inner.scrollTop <= 0 && dy > 0;
    const atBottom = inner.scrollTop >= inner.scrollHeight - inner.clientHeight - 1 && dy < 0;
    if (!atTop && !atBottom) return true;
  }
  return false;
}

export function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX;
}

/**
 * Pure helper computing newly APPENDED meaningful tail IDs while ignoring any
 * older historical IDs prepended ahead of the previous tail.
 */
export function computeNewlyAppendedIds(
  prevIds: ReadonlyArray<string>,
  curIds: ReadonlyArray<string>,
): string[] {
  if (curIds.length === 0) return [];
  if (prevIds.length === 0) return [];

  // Walk backwards from prevIds tail to find the latest previous anchor still present in curIds.
  // Any ID strictly after that anchor is a true newly appended arrival; anything before it is prepended history.
  for (let i = prevIds.length - 1; i >= 0; i--) {
    const anchor = prevIds[i]!;
    const idx = curIds.lastIndexOf(anchor);
    if (idx >= 0) {
      return curIds.slice(idx + 1);
    }
  }

  const prevSet = new Set(prevIds);
  return curIds.filter((id) => !prevSet.has(id));
}

export interface ReadingAnchor {
  blockId: string | null;
  offset: number;
  bottomOffset: number;
  scrollTop: number;
}

export interface TimelinePosition {
  anchor: ReadingAnchor;
  unreadCount: number;
  firstUnreadBlockId: string | null;
  meaningfulIds: ReadonlyArray<string>;
}

export function captureReadingAnchor(el: HTMLElement): ReadingAnchor {
  const top = el.getBoundingClientRect().top;
  const nodes = el.querySelectorAll<HTMLElement>('[data-block-id]');
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.height && rect.bottom > top + 4) {
      return {
        blockId: node.dataset.blockId ?? null,
        offset: rect.top - top,
        bottomOffset: rect.bottom - top,
        scrollTop: el.scrollTop,
      };
    }
  }
  return { blockId: null, offset: 0, bottomOffset: 0, scrollTop: el.scrollTop };
}

export function restoreReadingAnchor(el: HTMLElement, anchor: ReadingAnchor): boolean {
  if (!anchor.blockId) return false;
  const node = typeof CSS !== 'undefined' && CSS.escape
    ? el.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(anchor.blockId)}"]`)
    : Array.from(el.querySelectorAll<HTMLElement>('[data-block-id]'))
      .find((candidate) => candidate.dataset.blockId === anchor.blockId);
  if (!node) return false;
  const rect = node.getBoundingClientRect();
  if (!rect.height) return false;
  // A partially visible answer can shrink into commentary when a gap closes.
  // Keep its readable end in place, without moving its start below the viewport.
  const offset = anchor.offset < 0
    ? Math.min(0, Math.max(anchor.offset, anchor.bottomOffset - rect.height))
    : anchor.offset;
  const delta = rect.top - el.getBoundingClientRect().top - offset;
  if (Math.abs(delta) > 0.5) el.scrollTop += delta;
  return true;
}

export function useTimelineFollow(params: {
  scrollRef: RefObject<HTMLDivElement | null>;
  innerRef: RefObject<HTMLDivElement | null>;
  threadKey: string;
  blockCount: number;
  firstBlockId?: string | null;
  lastBlockId?: string | null;
  tailTextLength?: number;
  meaningfulIds?: ReadonlyArray<string>;
  suspendFollowRef?: RefObject<boolean>;
  positions?: Map<string, TimelinePosition>;
  loading?: boolean;
}) {
  const {
    scrollRef,
    innerRef,
    threadKey,
    blockCount,
    firstBlockId = null,
    lastBlockId = null,
    tailTextLength = 0,
    meaningfulIds,
    suspendFollowRef,
    loading = false,
  } = params;
  const localPositions = useRef(new Map<string, TimelinePosition>());
  const positions = params.positions ?? localPositions.current;
  const [isFollowing, setIsFollowing] = useState(true);
  const [anchorMissing, setAnchorMissing] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [firstUnreadBlockId, setFirstUnreadBlockId] = useState<string | null>(null);
  const hydratedIds = useContext(TimelineHydrationContext);

  const followingRef = useRef(true);
  const anchorRef = useRef<ReadingAnchor | null>(null);
  const restoringRef = useRef(false);
  const jumpTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const prevCountRef = useRef(blockCount);
  const prevFirstBlockIdRef = useRef<string | null>(firstBlockId);
  const prevLastBlockIdRef = useRef<string | null>(lastBlockId);
  const prevTailLengthRef = useRef(tailTextLength);
  const prevMeaningfulIdsRef = useRef<ReadonlyArray<string>>(meaningfulIds ?? []);
  const programmaticJumpUntilRef = useRef<number>(0);

  const cancelPendingScroll = useCallback(() => {
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = null;
    programmaticJumpUntilRef.current = 0;
  }, []);

  const scrollToBottomNow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, [scrollRef]);

  const detachFollow = useCallback(() => {
    cancelPendingScroll();
    restoringRef.current = false;
    if (scrollRef.current) anchorRef.current = captureReadingAnchor(scrollRef.current);
    if (followingRef.current) {
      followingRef.current = false;
      setIsFollowing(false);
    }
  }, [cancelPendingScroll, scrollRef]);

  const resumeFollow = useCallback(() => {
    cancelPendingScroll();
    anchorRef.current = null;
    restoringRef.current = false;
    followingRef.current = true;
    setIsFollowing(true);
    setAnchorMissing(false);
    setUnreadCount(0);
    setFirstUnreadBlockId(null);
    positions.delete(threadKey);
  }, [cancelPendingScroll, positions, threadKey]);

  const jumpToBottom = useCallback(() => {
    resumeFollow();
    const el = scrollRef.current;
    if (!el) return;
    programmaticJumpUntilRef.current = Date.now() + 750;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    jumpTimerRef.current = window.setTimeout(() => {
      if (followingRef.current && !suspendFollowRef?.current) {
        if (scrollRef.current === el && !isNearBottom(el)) scrollToBottomNow();
      }
      programmaticJumpUntilRef.current = 0;
      jumpTimerRef.current = null;
    }, 520);
  }, [resumeFollow, scrollRef, scrollToBottomNow, suspendFollowRef]);

  const unreadRef = useRef({ count: 0, first: null as string | null });
  useIsomorphicLayoutEffect(() => {
    unreadRef.current = { count: unreadCount, first: firstUnreadBlockId };
  }, [unreadCount, firstUnreadBlockId]);

  // Keep the previous DOM anchor, not the replacement thread's scrollTop.
  useIsomorphicLayoutEffect(() => {
    const saved = positions.get(threadKey);
    followingRef.current = !saved;
    restoringRef.current = Boolean(saved);
    anchorRef.current = saved?.anchor ?? null;
    setIsFollowing(!saved);
    setAnchorMissing(false);
    setUnreadCount(saved?.unreadCount ?? 0);
    setFirstUnreadBlockId(saved?.firstUnreadBlockId ?? null);
    prevCountRef.current = 0;
    prevFirstBlockIdRef.current = null;
    prevLastBlockIdRef.current = null;
    prevMeaningfulIdsRef.current = saved?.meaningfulIds ?? [];
    return () => {
      cancelPendingScroll();
      const anchor = anchorRef.current;
      if (!followingRef.current && anchor) {
        positions.delete(threadKey);
        positions.set(threadKey, {
          anchor,
          unreadCount: unreadRef.current.count,
          firstUnreadBlockId: unreadRef.current.first,
          meaningfulIds: prevMeaningfulIdsRef.current,
        });
        if (positions.size > 24) positions.delete(positions.keys().next().value!);
      }
    };
  }, [threadKey, positions, cancelPendingScroll]);

  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || loading || blockCount === 0) return;
    const prevCount = prevCountRef.current;
    const prevFirst = prevFirstBlockIdRef.current && hydratedBlockId(prevFirstBlockIdRef.current, hydratedIds);
    const prevLast = prevLastBlockIdRef.current && hydratedBlockId(prevLastBlockIdRef.current, hydratedIds);
    const tailGrew = tailTextLength > prevTailLengthRef.current;
    const prevMeaningful = hydratedIds?.size
      ? prevMeaningfulIdsRef.current.map((id) => hydratedBlockId(id, hydratedIds))
      : prevMeaningfulIdsRef.current;
    const curIds = meaningfulIds ?? [];
    const wasRestoring = restoringRef.current;

    prevCountRef.current = blockCount;
    prevFirstBlockIdRef.current = firstBlockId;
    prevLastBlockIdRef.current = lastBlockId;
    prevTailLengthRef.current = tailTextLength;
    prevMeaningfulIdsRef.current = curIds;

    if (hydratedIds?.size) {
      setFirstUnreadBlockId((id) => id && hydratedBlockId(id, hydratedIds));
      if (anchorRef.current?.blockId) {
        const nextAnchorId = hydratedBlockId(anchorRef.current.blockId, hydratedIds);
        if (nextAnchorId !== anchorRef.current.blockId) {
          anchorRef.current = { ...anchorRef.current, blockId: nextAnchorId };
        }
      }
    }

    if (wasRestoring && anchorRef.current) {
      const anchor = anchorRef.current;
      if (!restoreReadingAnchor(el, anchor)) {
        el.scrollTop = Math.max(0, Math.min(anchor.scrollTop, el.scrollHeight - el.clientHeight));
        setAnchorMissing(Boolean(anchor.blockId));
        anchorRef.current = captureReadingAnchor(el);
      }
      lastScrollTopRef.current = el.scrollTop;
      restoringRef.current = false;
    }

    const isPurePrepend =
      prevCount > 0 &&
      blockCount > prevCount &&
      prevLast !== null &&
      lastBlockId === prevLast &&
      firstBlockId !== prevFirst;
    if (isPurePrepend) return;

    const appended = computeNewlyAppendedIds(prevMeaningful, curIds);
    if (followingRef.current && !suspendFollowRef?.current) {
      if (prevCount === 0) scrollToBottomNow();
      if (prevCount === 0 || lastBlockId !== prevLast || appended.length > 0 || tailGrew) {
        const frame = window.requestAnimationFrame(() => {
          if (followingRef.current && !suspendFollowRef?.current) scrollToBottomNow();
        });
        return () => window.cancelAnimationFrame(frame);
      }
    } else if (appended.length > 0 && (prevCount > 0 || wasRestoring)) {
      setUnreadCount((count) => count + appended.length);
      setFirstUnreadBlockId((id) => id ?? appended[0]!);
    }
  }, [
    threadKey,
    loading,
    blockCount,
    firstBlockId,
    lastBlockId,
    tailTextLength,
    meaningfulIds,
    hydratedIds,
    scrollRef,
    scrollToBottomNow,
    suspendFollowRef,
  ]);

  // Listen to scroll + upward wheel/touch gestures to immediately detach auto-follow
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let touchStartX: number | null = null;
    let touchStartY: number | null = null;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollHeight - el.clientHeight <= 12) return;
      if (e.deltaY < -2 && !isInnerScrollableHandlingGesture(e.target, el, e.deltaX, -e.deltaY)) {
        detachFollow();
      }
    };
    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0];
      touchStartX = t?.clientX ?? null;
      touchStartY = t?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (el.scrollHeight - el.clientHeight <= 12) return;
      if (touchStartY === null || touchStartX === null) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      if (isInnerScrollableHandlingGesture(e.target, el, dx, dy)) {
        return;
      }
      if (dy > 8 && Math.abs(dy) > Math.abs(dx)) {
        detachFollow();
      }
    };
    const onTouchEnd = () => {
      touchStartX = null;
      touchStartY = null;
    };
    const onScroll = () => {
      if (restoringRef.current) return;
      if (suspendFollowRef?.current) {
        if (!followingRef.current) anchorRef.current = captureReadingAnchor(el);
        return;
      }
      const curTop = el.scrollTop;
      const scrolledUp = curTop < lastScrollTopRef.current - 4;
      lastScrollTopRef.current = curTop;
      const near = isNearBottom(el);
      if (near) {
        programmaticJumpUntilRef.current = 0;
      } else if (scrolledUp) {
        // User scrolled upward — immediately cancel programmatic smooth scroll guard
        programmaticJumpUntilRef.current = 0;
      } else if (Date.now() < programmaticJumpUntilRef.current) {
        // Ignore mid-animation downward frames during programmatic smooth jumpToBottom
        return;
      }
      if (near) {
        if (!followingRef.current) resumeFollow();
      } else {
        anchorRef.current = captureReadingAnchor(el);
        if (followingRef.current) {
          followingRef.current = false;
          setIsFollowing(false);
        }
      }
    };
    lastScrollTopRef.current = el.scrollTop;
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, detachFollow, resumeFollow, suspendFollowRef]);

  // Keep pinned to bottom when inner height grows OR outer scroll viewport shrinks (Composer grow / keyboard open)
  useEffect(() => {
    const inner = innerRef.current;
    const scrollEl = scrollRef.current;
    const onViewportResize = () => {
      if (!scrollEl || restoringRef.current || suspendFollowRef?.current) return;
      if (followingRef.current) {
        scrollToBottomNow();
      } else if (anchorRef.current) {
        restoreReadingAnchor(scrollEl, anchorRef.current);
        lastScrollTopRef.current = scrollEl.scrollTop;
      }
    };
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onViewportResize);
    if ((!inner && !scrollEl) || typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener(VISUAL_VIEWPORT_EVENT, onViewportResize);
    }
    const ro = new ResizeObserver(onViewportResize);
    if (inner) ro.observe(inner);
    if (scrollEl) ro.observe(scrollEl);
    return () => {
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onViewportResize);
      ro.disconnect();
    };
  }, [innerRef, scrollRef, scrollToBottomNow, suspendFollowRef]);

  return {
    isFollowing,
    unreadCount,
    firstUnreadBlockId,
    anchorMissing,
    detachFollow,
    jumpToBottom,
  };
}
