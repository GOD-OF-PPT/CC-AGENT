import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { FeedbackIcon } from '../../components/ui/icons';
import type { FeedbackSummaryCounts } from '../../lib/api';
import {
  isCoarsePointerDevice,
  isMobileTouchViewport,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';

const FAB_Y_STORAGE_KEY = 'cc_feedback_fab_y_ratio_v1';
const DRAG_THRESHOLD_PX = 6;
const MIN_TOP_PX = 72;
const MIN_BOTTOM_DESKTOP_PX = 96;
const MIN_BOTTOM_MOBILE_PX = 168;

function loadSavedRatio(): number | null {
  try {
    const raw = localStorage.getItem(FAB_Y_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0.08 && n <= 0.92) return n;
  } catch {
    // ignore storage errors
  }
  return null;
}

function clampTopPx(
  topPx: number,
  viewportHeight: number,
  isMobile: boolean,
  vvOffsetTop = 0,
): number {
  const safeOffsetTop = Number.isFinite(vvOffsetTop) ? Math.max(0, Math.round(vvOffsetTop)) : 0;
  const baseMinTop =
    isMobile && viewportHeight <= 520
      ? Math.min(MIN_TOP_PX, Math.max(48, Math.round(viewportHeight * 0.14)))
      : MIN_TOP_PX;
  const minTop = safeOffsetTop + baseMinTop;
  const minBottom = isMobile
    ? viewportHeight <= 520
      ? Math.min(MIN_BOTTOM_MOBILE_PX, Math.max(92, Math.round(viewportHeight * 0.28)))
      : MIN_BOTTOM_MOBILE_PX
    : MIN_BOTTOM_DESKTOP_PX;
  const maxTop = Math.max(minTop, safeOffsetTop + viewportHeight - minBottom);
  return Math.max(minTop, Math.min(maxTop, Math.round(topPx)));
}

export interface FeedbackFloatingButtonProps {
  summary: FeedbackSummaryCounts | null;
  hasUnreadResult?: boolean;
  hidden?: boolean;
  isDharmaLight?: boolean;
  onOpen: (initialTab?: 'submit' | 'history') => void;
}

export function FeedbackFloatingButton({
  summary,
  hasUnreadResult = false,
  hidden = false,
  isDharmaLight = false,
  onOpen,
}: FeedbackFloatingButtonProps) {
  const [yRatio, setYRatio] = useState<number | null>(() => loadSavedRatio());
  const [dragging, setDragging] = useState(false);
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== 'undefined' ? window.visualViewport?.height || window.innerHeight : 800,
  );
  const [vvOffsetTop, setVvOffsetTop] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(0, window.visualViewport?.offsetTop ?? 0) : 0,
  );
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? isMobileTouchViewport() : false,
  );
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const lastPointerTypeRef = useRef<string>('mouse');
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startTop: number;
    moved: boolean;
    pendingDy: number;
    lastRatio: number | null;
  } | null>(null);
  const restoreOnReveal = useRef(false);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  const abortActiveDrag = useCallback((skipStateReset = false) => {
    if (rafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const el = btnRef.current;
    if (el) {
      el.style.transform = '';
      el.style.willChange = '';
    }
    const state = dragRef.current;
    dragRef.current = null;
    if (state) {
      try {
        el?.releasePointerCapture?.(state.pointerId);
      } catch {
        // ignore
      }
      if (!skipStateReset && state.moved) {
        setDragging(false);
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncViewport = () => {
      const vv = window.visualViewport;
      const vh = vv?.height || window.innerHeight;
      const offsetTop = vv ? Math.max(0, vv.offsetTop) : 0;
      const isMobile = isMobileTouchViewport();
      const kbAttr =
        typeof document !== 'undefined' &&
        document.documentElement.getAttribute('data-kb-open') === '1';
      setViewportHeight(vh);
      setVvOffsetTop(offsetTop);
      setIsMobileViewport(isMobile);
      setKeyboardOpen(
        isMobile && (kbAttr || Boolean(vv && window.innerHeight - vv.height - offsetTop > 120)),
      );
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, syncViewport);
    window.visualViewport?.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('scroll', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, syncViewport);
      window.visualViewport?.removeEventListener('resize', syncViewport);
      window.visualViewport?.removeEventListener('scroll', syncViewport);
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (hidden) {
      abortActiveDrag();
      return;
    }
    // The modal captures focus after the overlay has already hidden its trigger.
    if (restoreOnReveal.current) {
      restoreOnReveal.current = false;
      if (document.activeElement === document.body) {
        btnRef.current?.focus({ preventScroll: true });
      }
    }
  }, [hidden, abortActiveDrag]);

  useEffect(() => {
    return () => {
      abortActiveDrag(true);
    };
  }, [abortActiveDrag]);

  const runningCount = (summary?.running ?? 0) + (summary?.queued ?? 0);
  const reviewReadyCount = summary?.reviewReady ?? 0;

  const resetHint = yRatio !== null ? ' · 右键恢复默认位置' : ' · 可上下拖动调整位置';
  let tipText = `提交问题反馈或优化建议（支持截图 · 自动接入 CC-AGENT 自优化流程${resetHint}）`;
  let statusTone: 'idle' | 'running' | 'review' | 'unread' = 'idle';
  if (reviewReadyCount > 0) {
    tipText = `有 ${reviewReadyCount} 条反馈自优化已完成并待确认合入（点击查看 Diff${resetHint}）`;
    statusTone = 'review';
  } else if (runningCount > 0) {
    tipText = `CC-AGENT 自优化正在处理 ${runningCount} 条反馈（点击查看实时进度或继续反馈${resetHint}）`;
    statusTone = 'running';
  } else if (hasUnreadResult) {
    tipText = `有新的反馈优化回执可查看（${yRatio !== null ? '右键恢复默认位置' : '可上下拖动'}）`;
    statusTone = 'unread';
  }

  const ariaParts = ['问题反馈与自优化'];
  if (reviewReadyCount > 0) ariaParts.push(`${reviewReadyCount} 项优化待确认`);
  if (runningCount > 0) ariaParts.push(`${runningCount} 项自优化进行中`);
  if (hasUnreadResult) ariaParts.push('有新的优化回执可查看');
  const ariaLabel = ariaParts.join('，');

  const inlineStyle: CSSProperties | undefined =
    yRatio !== null && !keyboardOpen
      ? {
          top: `${clampTopPx(vvOffsetTop + yRatio * viewportHeight, viewportHeight, isMobileViewport, vvOffsetTop)}px`,
          bottom: 'auto',
        }
      : undefined;

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (hidden) return;
    lastPointerTypeRef.current = e.pointerType || 'mouse';
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startTop: rect.top,
      moved: false,
      pendingDy: 0,
      lastRatio: yRatio,
    };
    try {
      el.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic events in tests
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dy = e.clientY - state.startY;
    const el = btnRef.current;
    if (!state.moved && Math.abs(dy) >= DRAG_THRESHOLD_PX) {
      state.moved = true;
      setDragging(true);
      if (el) {
        el.style.willChange = 'transform';
      }
    }
    if (!state.moved) return;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const vh = typeof window !== 'undefined' ? vv?.height || window.innerHeight : viewportHeight;
    const offsetTop = vv ? Math.max(0, vv.offsetTop) : vvOffsetTop;
    const isMobile = typeof window !== 'undefined' ? isMobileTouchViewport() : isMobileViewport;
    const nextTop = clampTopPx(state.startTop + dy, vh, isMobile, offsetTop);
    const nextRatio = Math.max(0.08, Math.min(0.92, (nextTop - offsetTop) / Math.max(vh, 1)));
    state.pendingDy = nextTop - state.startTop;
    state.lastRatio = nextRatio;

    if (rafIdRef.current === null && typeof window !== 'undefined') {
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        const cur = dragRef.current;
        const target = btnRef.current;
        if (!cur || !cur.moved || !target) return;
        target.style.transform = `translate3d(0, ${cur.pendingDy}px, 0) scale(1.04)`;
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (rafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const el = btnRef.current;
    if (el) {
      el.style.transform = '';
      el.style.willChange = '';
    }
    try {
      el?.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }
    if (state.moved) {
      setDragging(false);
      suppressNextClickRef.current = true;
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
      suppressTimerRef.current = window.setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressTimerRef.current = null;
      }, 220);
      if (state.lastRatio !== null) {
        setYRatio(state.lastRatio);
        try {
          localStorage.setItem(FAB_Y_STORAGE_KEY, String(state.lastRatio));
        } catch {
          // ignore
        }
      }
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    abortActiveDrag();
  };

  const handleLostPointerCapture = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    abortActiveDrag();
  };

  const handleClick = () => {
    if (suppressNextClickRef.current) return;
    restoreOnReveal.current = document.activeElement === btnRef.current;
    onOpen(reviewReadyCount > 0 || hasUnreadResult ? 'history' : 'submit');
  };

  const resetPosition = () => {
    setYRatio(null);
    try {
      localStorage.removeItem(FAB_Y_STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (lastPointerTypeRef.current !== 'mouse' || isCoarsePointerDevice() || yRatio === null) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    resetPosition();
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (yRatio === null) return;
    e.preventDefault();
    e.stopPropagation();
    resetPosition();
  };

  return (
    <button
      ref={btnRef}
      type="button"
      className={[
        'cc-feedback-fab',
        `is-${statusTone}`,
        dragging ? 'is-dragging' : '',
        hidden ? 'is-hidden' : '',
        isDharmaLight ? 'is-dharma-offset' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={inlineStyle}
      data-testid="feedback-floating-button"
      data-no-drawer-swipe="true"
      data-tip={tipText}
      aria-label={ariaLabel}
      aria-hidden={hidden || undefined}
      tabIndex={hidden ? -1 : 0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
    >
      <span className="cc-feedback-fab-icon" aria-hidden="true">
        <FeedbackIcon size={17} />
      </span>
      <span className="cc-feedback-fab-label">反馈</span>
      {reviewReadyCount > 0 ? (
        <span className="cc-feedback-fab-badge is-review" aria-hidden="true">
          {reviewReadyCount > 9 ? '9+' : reviewReadyCount}
        </span>
      ) : runningCount > 0 ? (
        <span className="cc-feedback-fab-dot is-running" aria-hidden="true" />
      ) : hasUnreadResult ? (
        <span className="cc-feedback-fab-dot is-unread" aria-hidden="true" />
      ) : null}
    </button>
  );
}
