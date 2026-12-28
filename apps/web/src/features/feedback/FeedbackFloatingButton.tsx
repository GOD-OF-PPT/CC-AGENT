import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FeedbackIcon } from '../../components/ui/icons';
import type { FeedbackSummaryCounts } from '../../lib/api';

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

function clampTopPx(topPx: number, viewportHeight: number, isMobile: boolean): number {
  const minBottom = isMobile ? MIN_BOTTOM_MOBILE_PX : MIN_BOTTOM_DESKTOP_PX;
  const maxTop = Math.max(MIN_TOP_PX, viewportHeight - minBottom);
  return Math.max(MIN_TOP_PX, Math.min(maxTop, Math.round(topPx)));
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
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 860 : false,
  );
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startTop: number;
    moved: boolean;
    lastRatio: number | null;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncViewport = () => {
      const vv = window.visualViewport;
      const vh = vv?.height || window.innerHeight;
      setViewportHeight(vh);
      const isMobile = window.innerWidth <= 860;
      setIsMobileViewport(isMobile);
      setKeyboardOpen(isMobile && Boolean(vv && window.innerHeight - vv.height > 120));
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('resize', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.visualViewport?.removeEventListener('resize', syncViewport);
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
    };
  }, []);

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

  const inlineStyle: CSSProperties | undefined =
    yRatio !== null && !keyboardOpen
      ? {
          top: `${clampTopPx(yRatio * viewportHeight, viewportHeight, isMobileViewport)}px`,
          bottom: 'auto',
        }
      : undefined;

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startTop: rect.top,
      moved: false,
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
    if (!state.moved && Math.abs(dy) >= DRAG_THRESHOLD_PX) {
      state.moved = true;
      setDragging(true);
    }
    if (!state.moved) return;
    const vh =
      typeof window !== 'undefined'
        ? window.visualViewport?.height || window.innerHeight
        : viewportHeight;
    const isMobile = typeof window !== 'undefined' ? window.innerWidth <= 860 : isMobileViewport;
    const nextTop = clampTopPx(state.startTop + dy, vh, isMobile);
    const nextRatio = Math.max(0.08, Math.min(0.92, nextTop / Math.max(vh, 1)));
    state.lastRatio = nextRatio;
    setYRatio(nextRatio);
  };

  const finishDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      btnRef.current?.releasePointerCapture?.(e.pointerId);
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
        try {
          localStorage.setItem(FAB_Y_STORAGE_KEY, String(state.lastRatio));
        } catch {
          // ignore
        }
      }
    }
  };

  const handleClick = () => {
    if (suppressNextClickRef.current) return;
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
      aria-label={reviewReadyCount > 0 ? `问题反馈，${reviewReadyCount} 项优化待确认` : '问题反馈与自优化'}
      aria-hidden={hidden || undefined}
      tabIndex={hidden ? -1 : 0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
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
