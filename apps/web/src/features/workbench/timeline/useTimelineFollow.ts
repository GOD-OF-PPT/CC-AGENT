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
}) {
  const { scrollRef, innerRef, threadKey, blockCount } = params;
  const [isFollowing, setIsFollowing] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);

  const followingRef = useRef(true);
  followingRef.current = isFollowing;
  const prevCountRef = useRef(blockCount);
  const prevThreadRef = useRef(threadKey);

  const scrollToBottomNow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollRef]);

  const jumpToBottom = useCallback(() => {
    setIsFollowing(true);
    followingRef.current = true;
    setUnreadCount(0);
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
    setIsFollowing(true);
    followingRef.current = true;
    setUnreadCount(0);
    const frame = window.requestAnimationFrame(() => {
      scrollToBottomNow();
    });
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollToBottomNow]);

  // Track new blocks arriving while scrolled away from bottom
  useEffect(() => {
    if (prevThreadRef.current !== threadKey) {
      prevCountRef.current = blockCount;
      return;
    }
    const delta = blockCount - prevCountRef.current;
    prevCountRef.current = blockCount;
    if (delta > 0) {
      if (followingRef.current) {
        const frame = window.requestAnimationFrame(() => {
          if (followingRef.current) scrollToBottomNow();
        });
        return () => window.cancelAnimationFrame(frame);
      }
      setUnreadCount((n) => n + delta);
    }
  }, [blockCount, threadKey, scrollToBottomNow]);

  // Listen to scroll events to detach/reattach auto-follow
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const near = isNearBottom(el);
      if (near !== followingRef.current) {
        followingRef.current = near;
        setIsFollowing(near);
        if (near) {
          setUnreadCount(0);
        }
      } else if (near && unreadCount > 0) {
        setUnreadCount(0);
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [scrollRef, unreadCount]);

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
    jumpToBottom,
  };
}
