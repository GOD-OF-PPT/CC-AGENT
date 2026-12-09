import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const FOLLOW_THRESHOLD_PX = 48;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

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

  const followingRef = useRef(true);
  followingRef.current = isFollowing;
  const prevCountRef = useRef(blockCount);
  const prevFirstBlockIdRef = useRef<string | null>(firstBlockId);
  const prevLastBlockIdRef = useRef<string | null>(lastBlockId);
  const prevMeaningfulIdsRef = useRef<ReadonlyArray<string>>(meaningfulIds ?? []);
  const prevThreadRef = useRef(threadKey);

  const scrollToBottomNow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollRef]);

  const detachFollow = useCallback(() => {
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
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [scrollRef]);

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
    const prevFirst = prevFirstBlockIdRef.current;
    const prevLast = prevLastBlockIdRef.current;
    const prevMeaningful = prevMeaningfulIdsRef.current;
    const curIds = meaningfulIds ?? [];

    prevCountRef.current = blockCount;
    prevFirstBlockIdRef.current = firstBlockId;
    prevLastBlockIdRef.current = lastBlockId;
    prevMeaningfulIdsRef.current = curIds;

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
  }, [blockCount, firstBlockId, lastBlockId, meaningfulIds, threadKey, scrollToBottomNow, suspendFollowRef]);

  // Listen to scroll + upward wheel/touch gestures to immediately detach auto-follow
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let touchStartY: number | null = null;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < -2) {
        detachFollow();
      }
    };
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const curY = e.touches[0]?.clientY;
      if (typeof curY === 'number' && curY - touchStartY > 6) {
        detachFollow();
      }
    };
    const onTouchEnd = () => {
      touchStartY = null;
    };
    const onScroll = () => {
      if (suspendFollowRef?.current) return;
      const near = isNearBottom(el);
      if (near !== followingRef.current) {
        followingRef.current = near;
        setIsFollowing(near);
        if (near) {
          setUnreadCount(0);
          setFirstUnreadBlockId(null);
        }
      } else if (near && unreadCount > 0) {
        setUnreadCount(0);
        setFirstUnreadBlockId(null);
      }
    };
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
  }, [scrollRef, unreadCount, detachFollow, suspendFollowRef]);

  // Keep pinned to bottom when inner height grows (streaming text / image load)
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (followingRef.current && !suspendFollowRef?.current) {
        scrollToBottomNow();
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [innerRef, scrollToBottomNow, suspendFollowRef]);

  return {
    isFollowing,
    unreadCount,
    firstUnreadBlockId,
    detachFollow,
    jumpToBottom,
  };
}
