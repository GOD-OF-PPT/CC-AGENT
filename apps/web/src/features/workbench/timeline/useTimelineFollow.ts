import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

const FOLLOW_THRESHOLD_PX = 48;

export function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX;
}

export function useTimelineFollow(params: {
  scrollRef: RefObject<HTMLDivElement | null>;
  innerRef: RefObject<HTMLDivElement | null>;
  threadKey: string;
  blockCount: number;
  meaningfulIds?: ReadonlyArray<string>;
}) {
  const { scrollRef, innerRef, threadKey, blockCount, meaningfulIds } = params;
  const [isFollowing, setIsFollowing] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [firstUnreadBlockId, setFirstUnreadBlockId] = useState<string | null>(null);

  const followingRef = useRef(true);
  followingRef.current = isFollowing;
  const prevCountRef = useRef(blockCount);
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

  // Reset follow state and snap to bottom on thread switch
  useEffect(() => {
    prevThreadRef.current = threadKey;
    prevCountRef.current = blockCount;
    prevMeaningfulIdsRef.current = meaningfulIds ?? [];
    setIsFollowing(true);
    followingRef.current = true;
    setUnreadCount(0);
    setFirstUnreadBlockId(null);
    const frame = window.requestAnimationFrame(() => {
      scrollToBottomNow();
    });
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollToBottomNow]);

  // Track new meaningful blocks arriving while scrolled away from bottom
  useEffect(() => {
    if (prevThreadRef.current !== threadKey) {
      prevCountRef.current = blockCount;
      prevMeaningfulIdsRef.current = meaningfulIds ?? [];
      return;
    }

    const delta = blockCount - prevCountRef.current;
    prevCountRef.current = blockCount;

    const prevSet = new Set(prevMeaningfulIdsRef.current);
    const curIds = meaningfulIds ?? [];
    const newlyAddedMeaningful = curIds.filter((id) => !prevSet.has(id));
    prevMeaningfulIdsRef.current = curIds;

    if (delta > 0 || newlyAddedMeaningful.length > 0) {
      if (followingRef.current) {
        const frame = window.requestAnimationFrame(() => {
          if (followingRef.current) scrollToBottomNow();
        });
        return () => window.cancelAnimationFrame(frame);
      }
      if (newlyAddedMeaningful.length > 0) {
        setUnreadCount((n) => n + newlyAddedMeaningful.length);
        setFirstUnreadBlockId((prev) => prev ?? newlyAddedMeaningful[0]!);
      }
    }
  }, [blockCount, meaningfulIds, threadKey, scrollToBottomNow]);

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
  }, [scrollRef, unreadCount, detachFollow]);

  // Keep pinned to bottom when inner height grows (streaming text / image load)
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (followingRef.current) {
        scrollToBottomNow();
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [innerRef, scrollToBottomNow]);

  return {
    isFollowing,
    unreadCount,
    firstUnreadBlockId,
    detachFollow,
    jumpToBottom,
  };
}
