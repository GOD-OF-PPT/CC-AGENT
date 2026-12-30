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

export function useTimelineFollow(params: {
  scrollRef: RefObject<HTMLDivElement | null>;
  innerRef: RefObject<HTMLDivElement | null>;
  threadKey: string;
  blockCount: number;
  firstBlockId?: string | null;
  lastBlockId?: string | null;
  meaningfulIds?: ReadonlyArray<string>;
  suspendFollowRef?: RefObject<boolean>;
}) {
  const {
    scrollRef,
    innerRef,
    threadKey,
    blockCount,
    firstBlockId = null,
    lastBlockId = null,
    meaningfulIds,
    suspendFollowRef,
  } = params;
  const [isFollowing, setIsFollowing] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [firstUnreadBlockId, setFirstUnreadBlockId] = useState<string | null>(null);
  const hydratedIds = useContext(TimelineHydrationContext);

  const followingRef = useRef(true);
  followingRef.current = isFollowing;
  const unreadCountRef = useRef(0);
  unreadCountRef.current = unreadCount;
  const lastScrollTopRef = useRef(0);
  const prevCountRef = useRef(blockCount);
  const prevFirstBlockIdRef = useRef<string | null>(firstBlockId);
  const prevLastBlockIdRef = useRef<string | null>(lastBlockId);
  const prevMeaningfulIdsRef = useRef<ReadonlyArray<string>>(meaningfulIds ?? []);
  const prevThreadRef = useRef(threadKey);
  const programmaticJumpUntilRef = useRef<number>(0);

  const scrollToBottomNow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollRef]);

  const detachFollow = useCallback(() => {
    programmaticJumpUntilRef.current = 0;
    if (followingRef.current) {
      followingRef.current = false;
      setIsFollowing(false);
    }
  }, []);

  const jumpToBottom = useCallback(() => {
    setIsFollowing(true);
    followingRef.current = true;
    setUnreadCount(0);
    setFirstUnreadBlockId(null);
    const el = scrollRef.current;
    if (!el) return;
    programmaticJumpUntilRef.current = Date.now() + 750;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    window.setTimeout(() => {
      if (followingRef.current && !suspendFollowRef?.current) {
        const cur = scrollRef.current;
        if (cur && !isNearBottom(cur)) {
          cur.scrollTop = cur.scrollHeight;
        }
      }
      programmaticJumpUntilRef.current = 0;
    }, 520);
  }, [scrollRef, suspendFollowRef]);

  // Reset follow state and snap synchronously to bottom on thread switch
  useIsomorphicLayoutEffect(() => {
    prevThreadRef.current = threadKey;
    prevCountRef.current = blockCount;
    prevFirstBlockIdRef.current = firstBlockId;
    prevLastBlockIdRef.current = lastBlockId;
    prevMeaningfulIdsRef.current = meaningfulIds ?? [];
    setIsFollowing(true);
    followingRef.current = true;
    setUnreadCount(0);
    setFirstUnreadBlockId(null);
    scrollToBottomNow();
    const frame = window.requestAnimationFrame(() => {
      if (followingRef.current && !suspendFollowRef?.current) {
        scrollToBottomNow();
      }
    });
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollToBottomNow]);

  // Track new meaningful blocks arriving at the tail while ignoring prepended historical blocks
  useIsomorphicLayoutEffect(() => {
    if (prevThreadRef.current !== threadKey) {
      prevCountRef.current = blockCount;
      prevFirstBlockIdRef.current = firstBlockId;
      prevLastBlockIdRef.current = lastBlockId;
      prevMeaningfulIdsRef.current = meaningfulIds ?? [];
      return;
    }

    const prevCount = prevCountRef.current;
    const prevFirst = prevFirstBlockIdRef.current && hydratedBlockId(prevFirstBlockIdRef.current, hydratedIds);
    const prevLast = prevLastBlockIdRef.current && hydratedBlockId(prevLastBlockIdRef.current, hydratedIds);
    const prevMeaningful = hydratedIds?.size
      ? prevMeaningfulIdsRef.current.map((id) => hydratedBlockId(id, hydratedIds))
      : prevMeaningfulIdsRef.current;
    const curIds = meaningfulIds ?? [];

    prevCountRef.current = blockCount;
    prevFirstBlockIdRef.current = firstBlockId;
    prevLastBlockIdRef.current = lastBlockId;
    prevMeaningfulIdsRef.current = curIds;

    if (hydratedIds?.size) {
      setFirstUnreadBlockId((id) => id && hydratedBlockId(id, hydratedIds));
    }

    // Initial async hydration of an opened thread: snap straight to latest message at bottom
    if (prevCount === 0 && blockCount > 0) {
      if (followingRef.current && !suspendFollowRef?.current) {
        scrollToBottomNow();
        const frame = window.requestAnimationFrame(() => {
          if (followingRef.current && !suspendFollowRef?.current) scrollToBottomNow();
        });
        return () => window.cancelAnimationFrame(frame);
      }
      return;
    }

    // Pure head prepend (tail block unchanged while earlier blocks were added ahead of prevFirst):
    // never snap to bottom and never mark historical messages as unread.
    const isPurePrepend =
      prevCount > 0 &&
      blockCount > prevCount &&
      prevLast !== null &&
      lastBlockId === prevLast &&
      firstBlockId !== prevFirst;
    if (isPurePrepend) {
      return;
    }

    const newlyAppendedMeaningful = computeNewlyAppendedIds(prevMeaningful, curIds);
    const tailAppended =
      (lastBlockId !== null && lastBlockId !== prevLast && blockCount >= prevCount) ||
      newlyAppendedMeaningful.length > 0;

    if (tailAppended) {
      if (followingRef.current && !suspendFollowRef?.current) {
        const frame = window.requestAnimationFrame(() => {
          if (followingRef.current && !suspendFollowRef?.current) scrollToBottomNow();
        });
        return () => window.cancelAnimationFrame(frame);
      }
      if (newlyAppendedMeaningful.length > 0) {
        setUnreadCount((n) => n + newlyAppendedMeaningful.length);
        setFirstUnreadBlockId((prev) => prev ?? newlyAppendedMeaningful[0]!);
      }
    }
  }, [blockCount, firstBlockId, lastBlockId, meaningfulIds, hydratedIds, threadKey, scrollToBottomNow, suspendFollowRef]);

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
      if (suspendFollowRef?.current) return;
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
      if (near !== followingRef.current) {
        followingRef.current = near;
        setIsFollowing(near);
        if (near) {
          setUnreadCount(0);
          setFirstUnreadBlockId(null);
        }
      } else if (near && unreadCountRef.current > 0) {
        setUnreadCount(0);
        setFirstUnreadBlockId(null);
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
  }, [scrollRef, detachFollow, suspendFollowRef]);

  // Keep pinned to bottom when inner height grows OR outer scroll viewport shrinks (Composer grow / keyboard open)
  useEffect(() => {
    const inner = innerRef.current;
    const scrollEl = scrollRef.current;
    const onViewportResize = () => {
      if (scrollEl && !followingRef.current && scrollEl.scrollHeight - scrollEl.clientHeight <= 12) {
        followingRef.current = true;
        setIsFollowing(true);
        setUnreadCount(0);
        setFirstUnreadBlockId(null);
      }
      if (followingRef.current && !suspendFollowRef?.current) {
        scrollToBottomNow();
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
    detachFollow,
    jumpToBottom,
  };
}
