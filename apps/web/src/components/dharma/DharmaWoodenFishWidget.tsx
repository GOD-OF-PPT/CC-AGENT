import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { DharmaVariant } from '../../lib/theme';
import {
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import { hasActiveConfirmArm, useConfirmArm } from '../ui/ConfirmArm';
import { LotusIcon } from '../ui/icons';
import {
  DHARMA_VOICE_ENABLED_KEY,
  DHARMA_VOICE_ID_KEY,
  DHARMA_VOICE_OPTIONS,
  DharmaChantVoicePlayer,
  getDharmaVoiceOption,
  isStudioChapterVoice,
  normalizeDharmaVoiceId,
  type DharmaVoiceEngineState,
  type DharmaVoiceId,
} from './dharmaChantVoice';
import {
  DIAMOND_SUTRA_CHAPTERS,
  DIAMOND_SUTRA_CLAUSES,
  DIAMOND_SUTRA_TITLE,
  DIAMOND_SUTRA_TOTAL_CHARS,
  DIAMOND_SUTRA_TRANSLATOR,
  getDiamondSutraChapter,
  getDiamondSutraClause,
  type DiamondSutraClause,
} from './diamondSutraFullText';

/** Exported complete clause list (all 32 chapters of Kumarajiva's Diamond Sutra) */
export const DIAMOND_SUTRA_VERSES: readonly string[] = DIAMOND_SUTRA_CLAUSES.map((c) => c.displayText);

export const DHARMA_COLLAPSED_KEY = 'cc_dharma_muyu_collapsed';
export const DHARMA_SOUND_KEY = 'cc_dharma_muyu_sound';
export const DHARMA_CURSOR_KEY = 'cc_dharma_sutra_cursor';
export const DHARMA_TEMPO_KEY = 'cc_dharma_muyu_tempo';
export const DHARMA_OFFSET_KEY = 'cc_dharma_muyu_offset_v1';
export { DHARMA_VOICE_ENABLED_KEY, DHARMA_VOICE_ID_KEY };

const DEFAULT_BEAT_INTERVAL_MS = 3200;
const SERENE_BEAT_INTERVAL_MS = 4200;
const TOUCH_CONTROLS_AUTOHIDE_MS = 4500;
const VOICE_PAUSE_NORMAL_MS = 650;
const VOICE_PAUSE_SERENE_MS = 1150;
const INITIAL_BEAT_DELAY_MS = 60;
const STRIKE_POSE_DURATION_MS = 380;
const MANUAL_DEBOUNCE_MS = 200;
const MAX_ACTIVE_VERSES = 3;
const VERSE_LIFETIME_MS = 6200;
const DRAG_THRESHOLD_PX = 6;

interface FloatingVerseParticle {
  id: number;
  text: string;
  chapterIndex: number;
  swayDir: 'left' | 'right';
}

interface DragOffset {
  dx: number;
  dy: number;
}

interface ActiveDragSession {
  pointerId: number;
  pointerType: string;
  target: HTMLElement;
  startX: number;
  startY: number;
  originDx: number;
  originDy: number;
  minDx: number;
  maxDx: number;
  minDy: number;
  maxDy: number;
  moved: boolean;
  armed: boolean;
  holdTimer: number | null;
}

interface VariantArtworkSpec {
  restSrc: string;
  strikeSrc: string;
  width: number;
  height: number;
  rippleCx: number;
  rippleCy: number;
  smokeStroke: string;
}

const VARIANT_ART: Record<DharmaVariant, VariantArtworkSpec> = {
  dunhuang: {
    restSrc: '/dharma/novice-muyu-rest.v1.webp',
    strikeSrc: '/dharma/novice-muyu-strike.v1.webp',
    width: 560,
    height: 525,
    rippleCx: 105,
    rippleCy: 368,
    smokeStroke: '#c49442',
  },
  song_zen: {
    restSrc: '/dharma/song-zen-monk-rest.v1.webp',
    strikeSrc: '/dharma/song-zen-monk-strike.v1.webp',
    width: 560,
    height: 527,
    rippleCx: 133,
    rippleCy: 387,
    smokeStroke: '#667a73',
  },
};

export interface DharmaWoodenFishWidgetProps {
  /** Independent Buddhist aesthetic variant: Scheme A (`dunhuang`) or Scheme B (`song_zen`) */
  variant?: DharmaVariant;
  /** True when workspace is narrow/mobile so widget lifts cleanly above Composer Send button */
  isCompactPane?: boolean;
  /** True on 1280px–1366px desktop windows so widget stays anchored at true bottom-right with gentle 0.84 scale */
  isTightCorner?: boolean;
  /** Optional explicit tempo override in ms (primarily for deterministic tests) */
  beatIntervalMs?: number;
}

let sharedAudioCtx: AudioContext | null = null;

function playSandalwoodFishTone(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {});
      return;
    }
    if (sharedAudioCtx.state !== 'running') {
      return;
    }
    const now = sharedAudioCtx.currentTime;

    const masterGain = sharedAudioCtx.createGain();
    masterGain.gain.setValueAtTime(0.0001, now);
    masterGain.gain.linearRampToValueAtTime(0.068, now + 0.006);
    masterGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.145);
    masterGain.connect(sharedAudioCtx.destination);

    const bodyOsc = sharedAudioCtx.createOscillator();
    bodyOsc.type = 'triangle';
    bodyOsc.frequency.setValueAtTime(472, now);
    bodyOsc.frequency.exponentialRampToValueAtTime(384, now + 0.11);
    bodyOsc.connect(masterGain);
    bodyOsc.onended = () => {
      try {
        bodyOsc.disconnect();
      } catch {
        // ignore
      }
      try {
        masterGain.disconnect();
      } catch {
        // ignore
      }
    };

    const knockGain = sharedAudioCtx.createGain();
    knockGain.gain.setValueAtTime(0.0001, now);
    knockGain.gain.linearRampToValueAtTime(0.032, now + 0.003);
    knockGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
    knockGain.connect(sharedAudioCtx.destination);

    const knockOsc = sharedAudioCtx.createOscillator();
    knockOsc.type = 'sine';
    knockOsc.frequency.setValueAtTime(910, now);
    knockOsc.frequency.exponentialRampToValueAtTime(740, now + 0.042);
    knockOsc.connect(knockGain);
    knockOsc.onended = () => {
      try {
        knockOsc.disconnect();
      } catch {
        // ignore
      }
      try {
        knockGain.disconnect();
      } catch {
        // ignore
      }
    };

    bodyOsc.start(now);
    bodyOsc.stop(now + 0.155);
    knockOsc.start(now);
    knockOsc.stop(now + 0.05);
  } catch {
    // Gracefully ignore audio errors in headless/sandboxed environments
  }
}

function readStoredFlag(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function writeStoredFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function readStoredCursor(): number {
  try {
    const raw = localStorage.getItem(DHARMA_CURSOR_KEY);
    if (raw !== null) {
      const n = Number.parseInt(raw, 10);
      if (Number.isFinite(n) && n >= 0 && n < DIAMOND_SUTRA_CLAUSES.length) {
        return n;
      }
    }
  } catch {
    // ignore storage errors
  }
  return 0;
}

function writeStoredCursor(cursor: number): void {
  try {
    localStorage.setItem(DHARMA_CURSOR_KEY, String(cursor));
  } catch {
    // ignore storage errors
  }
}

function readStoredTempo(): 'normal' | 'serene' {
  try {
    return localStorage.getItem(DHARMA_TEMPO_KEY) === 'serene' ? 'serene' : 'normal';
  } catch {
    return 'normal';
  }
}

function readStoredVoiceId(): DharmaVoiceId {
  try {
    return normalizeDharmaVoiceId(localStorage.getItem(DHARMA_VOICE_ID_KEY));
  } catch {
    return 'wenrou';
  }
}

function readStoredOffset(): DragOffset {
  try {
    const raw = localStorage.getItem(DHARMA_OFFSET_KEY);
    if (!raw) return { dx: 0, dy: 0 };
    const parsed = JSON.parse(raw) as Partial<DragOffset>;
    const dx = typeof parsed.dx === 'number' && Number.isFinite(parsed.dx) ? Math.round(parsed.dx) : 0;
    const dy = typeof parsed.dy === 'number' && Number.isFinite(parsed.dy) ? Math.round(parsed.dy) : 0;
    return { dx, dy };
  } catch {
    return { dx: 0, dy: 0 };
  }
}

function writeStoredOffset(offset: DragOffset): void {
  try {
    if (Math.abs(offset.dx) <= 1 && Math.abs(offset.dy) <= 1) {
      localStorage.removeItem(DHARMA_OFFSET_KEY);
    } else {
      localStorage.setItem(
        DHARMA_OFFSET_KEY,
        JSON.stringify({ dx: Math.round(offset.dx), dy: Math.round(offset.dy) }),
      );
    }
  } catch {
    // ignore storage errors
  }
}

function clamp(val: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, val));
}

function getClauseSpokenText(clause: DiamondSutraClause): string {
  const chapter = getDiamondSutraChapter(clause.chapterIndex);
  const exact = chapter.fullText.slice(clause.startOffset, clause.endOffset).trim();
  return exact || clause.displayText.replace(/\s*·\s*/g, '，');
}

function hasBlockingOverlayOrSheet(): boolean {
  if (typeof document === 'undefined') return false;
  return (
    document.documentElement.getAttribute('data-overlay-open') === '1' ||
    document.body.classList.contains('v3-model-sheet-open') ||
    document.body.classList.contains('v3-mobile-overlay-open') ||
    document.body.classList.contains('v3-mobile-dock-open') ||
    Boolean(document.querySelector('.v3-terminal-shell.is-fullscreen'))
  );
}

function computeDragBounds(
  rootEl: HTMLElement,
  currentOffset: DragOffset,
): { minDx: number; maxDx: number; minDy: number; maxDy: number } | null {
  const parentEl = (rootEl.offsetParent as HTMLElement | null) ?? rootEl.parentElement;
  if (!parentEl) return null;
  const parentRect = parentEl.getBoundingClientRect();
  const rootRect = rootEl.getBoundingClientRect();
  if (parentRect.width <= 0 || parentRect.height <= 0 || rootRect.width <= 0 || rootRect.height <= 0) {
    return null;
  }
  const natLeft = rootRect.left - parentRect.left - currentOffset.dx;
  const natTop = rootRect.top - parentRect.top - currentOffset.dy;
  const natRight = rootRect.right - parentRect.left - currentOffset.dx;
  const natBottom = rootRect.bottom - parentRect.top - currentOffset.dy;

  const padX = 8;
  const padTop = 52;
  const padBottom = 6;

  return {
    minDx: Math.round(padX - natLeft),
    maxDx: Math.round(parentRect.width - padX - natRight),
    minDy: Math.round(padTop - natTop),
    maxDy: Math.round(parentRect.height - padBottom - natBottom),
  };
}

/**
 * Integrated Zen chanting vignette (Scheme A Dunhuang Gongbi / Scheme B Song Zen Ink)
 * tapping a carved wooden fish and chanting the COMPLETE 32-chapter Kumarajiva Diamond Sutra (5,175 chars)
 * with free drag positioning, server neural TTS (with automatic Web Speech fallback) co-paced per clause,
 * vertical right-to-left calligraphy, cinnabar chapter seal & interactive Sutra Scroll Reader popover.
 */
export function DharmaWoodenFishWidget({
  variant = 'dunhuang',
  isCompactPane = false,
  isTightCorner = false,
  beatIntervalMs,
}: DharmaWoodenFishWidgetProps) {
  const art = VARIANT_ART[variant];

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    const defaultMobileCollapsed =
      typeof window !== 'undefined' &&
      (window.innerWidth <= 860 ||
        window.innerHeight <= 560 ||
        Boolean(window.matchMedia?.('(pointer: coarse)')?.matches));
    return readStoredFlag(DHARMA_COLLAPSED_KEY, defaultMobileCollapsed);
  });
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readStoredFlag(DHARMA_SOUND_KEY, false));
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(() => readStoredFlag(DHARMA_VOICE_ENABLED_KEY, false));
  const [voiceId, setVoiceId] = useState<DharmaVoiceId>(readStoredVoiceId);
  const [voiceEngineState, setVoiceEngineState] = useState<DharmaVoiceEngineState>('idle');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [tempoMode, setTempoMode] = useState<'normal' | 'serene'>(readStoredTempo);
  const [readerOpen, setReaderOpen] = useState(false);
  const [touchControlsOpen, setTouchControlsOpen] = useState(false);
  const [strikeTick, setStrikeTick] = useState(0);
  const [isStriking, setIsStriking] = useState(false);
  const [activeClauseIdx, setActiveClauseIdx] = useState<number>(readStoredCursor);
  const [floatingVerses, setFloatingVerses] = useState<FloatingVerseParticle[]>([]);
  const [dragOffset, setDragOffset] = useState<DragOffset>(readStoredOffset);
  const [isDragging, setIsDragging] = useState(false);
  const [popoverAlign, setPopoverAlign] = useState<{ alignLeft: boolean; openDown: boolean }>({
    alignLeft: false,
    openDown: false,
  });
  const [desktopPopoverStyle, setDesktopPopoverStyle] = useState<CSSProperties | null>(null);

  const effectiveBeatMs =
    beatIntervalMs ?? (tempoMode === 'serene' ? SERENE_BEAT_INTERVAL_MS : DEFAULT_BEAT_INTERVAL_MS);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const restoreReaderFocusRef = useRef(true);
  const restartConfirm = useConfirmArm(3500);
  const voicePlayerRef = useRef<DharmaChantVoicePlayer | null>(null);
  if (!voicePlayerRef.current) {
    voicePlayerRef.current = new DharmaChantVoicePlayer();
  }

  const nextCursorRef = useRef<number>(readStoredCursor());
  const activeClauseIdxRef = useRef<number>(activeClauseIdx);
  activeClauseIdxRef.current = activeClauseIdx;
  const particleSeqRef = useRef(0);
  const chantCycleGenRef = useRef(0);
  const lastManualMsRef = useRef(0);
  const beatTimerRef = useRef<number | null>(null);
  const strikePoseTimerRef = useRef<number | null>(null);
  const touchControlsTimerRef = useRef<number | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const pruneTimersRef = useRef<Map<number, number>>(new Map());
  const dragSessionRef = useRef<ActiveDragSession | null>(null);
  const suppressNextClickRef = useRef(false);
  const voiceAutoplayBlockedRef = useRef(false);

  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const readerOpenRef = useRef(readerOpen);
  readerOpenRef.current = readerOpen;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const voiceEnabledRef = useRef(voiceEnabled);
  voiceEnabledRef.current = voiceEnabled;
  const voiceIdRef = useRef(voiceId);
  voiceIdRef.current = voiceId;
  const tempoModeRef = useRef(tempoMode);
  tempoModeRef.current = tempoMode;
  const effectiveBeatMsRef = useRef(effectiveBeatMs);
  effectiveBeatMsRef.current = effectiveBeatMs;
  const beatOverrideMsRef = useRef(beatIntervalMs);
  beatOverrideMsRef.current = beatIntervalMs;
  const dragOffsetRef = useRef(dragOffset);
  dragOffsetRef.current = dragOffset;

  useEffect(() => {
    if (!readerOpen || collapsed) {
      restartConfirm.disarm();
    }
  }, [collapsed, readerOpen, restartConfirm.disarm]);

  const isMoved = Math.abs(dragOffset.dx) > 2 || Math.abs(dragOffset.dy) > 2;

  const activeClause = useMemo(() => getDiamondSutraClause(activeClauseIdx), [activeClauseIdx]);
  const activeChapter = useMemo(
    () => getDiamondSutraChapter(activeClause.chapterIndex),
    [activeClause.chapterIndex],
  );
  const activeVoiceOption = useMemo(() => getDharmaVoiceOption(voiceId), [voiceId]);

  const clearBeatTimer = useCallback(() => {
    if (beatTimerRef.current !== null) {
      window.clearTimeout(beatTimerRef.current);
      beatTimerRef.current = null;
    }
  }, []);

  const clearStrikePoseTimer = useCallback(() => {
    if (strikePoseTimerRef.current !== null) {
      window.clearTimeout(strikePoseTimerRef.current);
      strikePoseTimerRef.current = null;
    }
  }, []);

  const stopVoicePlayback = useCallback(() => {
    voicePlayerRef.current?.stop();
    setIsSpeaking(false);
  }, []);

  const applyVoiceEngineState = useCallback((engine: DharmaVoiceEngineState) => {
    if (engine === 'blocked') {
      voiceAutoplayBlockedRef.current = true;
    } else if (engine === 'studio' || engine === 'neural' || engine === 'web_speech' || engine === 'idle') {
      voiceAutoplayBlockedRef.current = false;
    }
    setVoiceEngineState(engine);
  }, []);

  const syncPopoverPlacement = useCallback(() => {
    const rootEl = rootRef.current;
    const parentEl = (rootEl?.offsetParent as HTMLElement | null) ?? rootEl?.parentElement;
    if (!rootEl || !parentEl) return;

    const pRect = parentEl.getBoundingClientRect();
    const rRect = rootEl.getBoundingClientRect();
    if (pRect.width > 0 && pRect.height > 0) {
      const spaceLeft = rRect.right - pRect.left;
      const spaceRight = pRect.right - rRect.left;
      const spaceAboveParent = rRect.top - pRect.top;
      const spaceBelowParent = pRect.bottom - rRect.bottom;
      const alignLeft = spaceLeft < 404 && spaceRight > spaceLeft;
      const openDown = spaceAboveParent < 350 && spaceBelowParent > 220;
      setPopoverAlign((prev) =>
        prev.alignLeft === alignLeft && prev.openDown === openDown ? prev : { alignLeft, openDown },
      );
    }

    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const vw = vv?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
    const vh = vv?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 0);
    const offsetLeft = vv?.offsetLeft ?? 0;
    const offsetTop = vv?.offsetTop ?? 0;

    if (!readerOpenRef.current || vw <= 860 || vh <= 560) {
      setDesktopPopoverStyle((prev) => (prev === null ? prev : null));
      return;
    }

    if (rRect.width <= 0 && rRect.height <= 0) {
      setDesktopPopoverStyle((prev) => (prev === null ? prev : null));
      return;
    }

    const margin = 12;
    const gap = 10;
    const popWidth = Math.min(392, Math.max(260, Math.round(vw - margin * 2)));
    const popEl = popoverRef.current;
    const measuredRawHeight = popEl
      ? popEl.offsetHeight || popEl.getBoundingClientRect().height
      : 0;
    const measuredHeight = measuredRawHeight > 0 ? Math.round(measuredRawHeight) : 440;
    const maxViewportHeight = Math.max(220, Math.round(vh - margin * 2));

    const minLeft = Math.round(offsetLeft + margin);
    const maxLeft = Math.max(minLeft, Math.round(offsetLeft + vw - margin - popWidth));
    const rightAlignedLeft = Math.round(rRect.right - popWidth);
    const leftAlignedLeft = Math.round(rRect.left);
    let left: number;
    if (rightAlignedLeft >= minLeft && rightAlignedLeft <= maxLeft) {
      left = rightAlignedLeft;
    } else if (leftAlignedLeft >= minLeft && leftAlignedLeft <= maxLeft) {
      left = leftAlignedLeft;
    } else {
      left = clamp(rightAlignedLeft, minLeft, maxLeft);
    }

    const minTop = Math.round(offsetTop + margin);
    const viewportBottom = Math.round(offsetTop + vh - margin);
    const spaceAbove = Math.round(rRect.top - gap - minTop);
    const spaceBelow = Math.round(viewportBottom - (rRect.bottom + gap));

    let top: number;
    let maxHeight: number;
    if (spaceAbove >= Math.min(measuredHeight, 320) || (spaceAbove >= spaceBelow && spaceAbove >= 220)) {
      maxHeight = Math.min(maxViewportHeight, Math.max(220, spaceAbove));
      const desiredHeight = Math.min(measuredHeight, maxHeight);
      top = clamp(
        Math.round(rRect.top - gap - desiredHeight),
        minTop,
        Math.max(minTop, viewportBottom - desiredHeight),
      );
    } else if (spaceBelow >= 220) {
      maxHeight = Math.min(maxViewportHeight, Math.max(220, spaceBelow));
      const desiredHeight = Math.min(measuredHeight, maxHeight);
      top = clamp(
        Math.round(rRect.bottom + gap),
        minTop,
        Math.max(minTop, viewportBottom - desiredHeight),
      );
    } else {
      maxHeight = maxViewportHeight;
      const desiredHeight = Math.min(measuredHeight, maxHeight);
      top = clamp(
        Math.round(offsetTop + (vh - desiredHeight) / 2),
        minTop,
        Math.max(minTop, viewportBottom - desiredHeight),
      );
    }

    const nextStyle: CSSProperties = {
      left: `${left}px`,
      top: `${top}px`,
      width: `${popWidth}px`,
      maxHeight: `${maxHeight}px`,
    };

    setDesktopPopoverStyle((prev) =>
      prev &&
      prev.left === nextStyle.left &&
      prev.top === nextStyle.top &&
      prev.width === nextStyle.width &&
      prev.maxHeight === nextStyle.maxHeight
        ? prev
        : nextStyle,
    );
  }, []);

  const hideTouchControls = useCallback(() => {
    if (touchControlsTimerRef.current !== null) {
      window.clearTimeout(touchControlsTimerRef.current);
      touchControlsTimerRef.current = null;
    }
    setTouchControlsOpen(false);
  }, []);

  const revealTouchControls = useCallback(() => {
    if (isFinePointerDevice()) return;
    syncPopoverPlacement();
    setTouchControlsOpen(true);
    if (touchControlsTimerRef.current !== null) {
      window.clearTimeout(touchControlsTimerRef.current);
    }
    touchControlsTimerRef.current = window.setTimeout(() => {
      touchControlsTimerRef.current = null;
      setTouchControlsOpen(false);
    }, TOUCH_CONTROLS_AUTOHIDE_MS);
  }, [syncPopoverPlacement]);

  // Re-clamp dragged offset cleanly whenever container/window resizes or layout lifts/collapses
  useEffect(() => {
    const rootEl = rootRef.current;
    const parentEl = (rootEl?.offsetParent as HTMLElement | null) ?? rootEl?.parentElement;
    if (!rootEl || !parentEl) return;

    const clampNow = () => {
      const cur = dragOffsetRef.current;
      if (cur.dx !== 0 || cur.dy !== 0) {
        const bounds = computeDragBounds(rootEl, cur);
        if (bounds) {
          const nextDx = clamp(cur.dx, bounds.minDx, bounds.maxDx);
          const nextDy = clamp(cur.dy, bounds.minDy, bounds.maxDy);
          if (nextDx !== cur.dx || nextDy !== cur.dy) {
            const next = { dx: nextDx, dy: nextDy };
            dragOffsetRef.current = next;
            setDragOffset(next);
            writeStoredOffset(next);
          }
        }
      }
      syncPopoverPlacement();
    };

    const rafId = window.requestAnimationFrame(clampNow);
    const onResize = () => clampNow();
    window.addEventListener('resize', onResize);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onResize);
    window.addEventListener('orientationchange', onResize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => clampNow());
      ro.observe(parentEl);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onResize);
      window.removeEventListener('orientationchange', onResize);
      ro?.disconnect();
    };
  }, [collapsed, isCompactPane, syncPopoverPlacement]);

  useEffect(() => {
    syncPopoverPlacement();
  }, [dragOffset, syncPopoverPlacement]);

  useLayoutEffect(() => {
    if (!readerOpen) {
      setDesktopPopoverStyle((prev) => (prev === null ? prev : null));
      return;
    }
    syncPopoverPlacement();
    const rafId = window.requestAnimationFrame(() => syncPopoverPlacement());
    const onViewportChange = () => syncPopoverPlacement();
    const onScrollCapture = (e: Event) => {
      const pop = popoverRef.current;
      if (pop && e.target instanceof Node && pop.contains(e.target)) return;
      syncPopoverPlacement();
    };
    const rootEl = rootRef.current;
    const onRootTransitionEnd = (e: TransitionEvent) => {
      if (e.target === rootEl) {
        syncPopoverPlacement();
      }
    };

    window.addEventListener('resize', onViewportChange);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    window.addEventListener('scroll', onScrollCapture, true);
    rootEl?.addEventListener('transitionend', onRootTransitionEnd);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(() => syncPopoverPlacement());
      ro.observe(popoverRef.current);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      window.removeEventListener('scroll', onScrollCapture, true);
      rootEl?.removeEventListener('transitionend', onRootTransitionEnd);
      ro?.disconnect();
    };
  }, [readerOpen, dragOffset, isCompactPane, syncPopoverPlacement]);

  const spawnClauseRef = useRef<
    (
      clauseIndex: number,
      opts: { playWoodfish: boolean; speakVoice: boolean; scheduleFollowup: boolean },
    ) => void
  >(() => {});

  const scheduleTimedAutoBeat = useCallback(
    (delayMs: number) => {
      clearBeatTimer();
      if (collapsedRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      beatTimerRef.current = window.setTimeout(() => {
        beatTimerRef.current = null;
        if (collapsedRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        spawnClauseRef.current(nextCursorRef.current, {
          playWoodfish: true,
          speakVoice: voiceEnabledRef.current && !voiceAutoplayBlockedRef.current,
          scheduleFollowup: true,
        });
      }, delayMs);
    },
    [clearBeatTimer],
  );

  const emitClauseVisualBeat = useCallback(
    (clauseIndex: number, playWoodfish: boolean) => {
      const clause = getDiamondSutraClause(clauseIndex);
      const nextIdx = (clause.globalIndex + 1) % DIAMOND_SUTRA_CLAUSES.length;
      nextCursorRef.current = nextIdx;
      activeClauseIdxRef.current = clause.globalIndex;
      setActiveClauseIdx(clause.globalIndex);
      writeStoredCursor(clause.globalIndex);

      const id = ++particleSeqRef.current;
      const swayDir: 'left' | 'right' = id % 2 === 0 ? 'right' : 'left';

      setStrikeTick((t) => t + 1);
      setIsStriking(true);
      clearStrikePoseTimer();
      strikePoseTimerRef.current = window.setTimeout(() => {
        strikePoseTimerRef.current = null;
        setIsStriking(false);
      }, STRIKE_POSE_DURATION_MS);

      setFloatingVerses((prev) =>
        [...prev, { id, text: clause.displayText, chapterIndex: clause.chapterIndex, swayDir }].slice(
          -MAX_ACTIVE_VERSES,
        ),
      );

      if (playWoodfish && soundEnabledRef.current) {
        playSandalwoodFishTone();
      }

      const pruneId = window.setTimeout(() => {
        pruneTimersRef.current.delete(id);
        setFloatingVerses((prev) => prev.filter((item) => item.id !== id));
      }, VERSE_LIFETIME_MS);
      pruneTimersRef.current.set(id, pruneId);

      return { clause, nextIdx };
    },
    [clearStrikePoseTimer],
  );

  const spawnClauseAt = useCallback(
    (
      clauseIndex: number,
      opts: { playWoodfish: boolean; speakVoice: boolean; scheduleFollowup: boolean },
    ) => {
      clearBeatTimer();
      const gen = ++chantCycleGenRef.current;

      const { clause, nextIdx } = emitClauseVisualBeat(clauseIndex, opts.playWoodfish);

      // Voice Chanting Mode
      if (opts.speakVoice && voiceEnabledRef.current && !collapsedRef.current) {
        const player = voicePlayerRef.current;
        if (player) {
          const curVoice = voiceIdRef.current;
          const curTempo = tempoModeRef.current;

          // Mode A (Default `wenrou` · MiniMax 温柔学姐): Continuous chapter MP3 with silence-snapped clause sync
          if (isStudioChapterVoice(curVoice)) {
            const chapter = getDiamondSutraChapter(clause.chapterIndex);
            const localClauseIdx = Math.max(0, clause.globalIndex - chapter.startGlobalClauseIndex);
            setIsSpeaking(true);

            void player.playStudioChapter({
              chapterIndex: chapter.index,
              startLocalClauseIndex: localClauseIdx,
              tempo: curTempo,
              onEngineResolved: (engine) => {
                if (gen !== chantCycleGenRef.current) return;
                applyVoiceEngineState(engine);
                if (engine === 'blocked') {
                  setIsSpeaking(false);
                  if (opts.scheduleFollowup) {
                    scheduleTimedAutoBeat(effectiveBeatMsRef.current);
                  }
                }
              },
              onClauseEnter: (nextLocalIdx) => {
                if (gen !== chantCycleGenRef.current || collapsedRef.current) return;
                const targetGlobalIdx = chapter.startGlobalClauseIndex + nextLocalIdx;
                emitClauseVisualBeat(targetGlobalIdx, true);
              },
              onChapterEnded: () => {
                if (gen !== chantCycleGenRef.current) return;
                setIsSpeaking(false);
                if (collapsedRef.current) return;
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
                if (!opts.scheduleFollowup) return;
                const nextChapter = getDiamondSutraChapter((chapter.index % 32) + 1);
                nextCursorRef.current = nextChapter.startGlobalClauseIndex;
                const interChapterPause =
                  beatOverrideMsRef.current !== undefined
                    ? Math.min(beatOverrideMsRef.current, VOICE_PAUSE_NORMAL_MS)
                    : tempoModeRef.current === 'serene'
                      ? VOICE_PAUSE_SERENE_MS
                      : 800;
                scheduleTimedAutoBeat(interChapterPause);
              },
              onErrorOrFallback: () => {
                if (gen !== chantCycleGenRef.current) return;
                // Seamless fallback to server neural TTS / browser Web Speech if static MP3 fails
                const spokenText = getClauseSpokenText(clause);
                void player
                  .speak(spokenText, curVoice, curTempo, (engine) => {
                    if (gen === chantCycleGenRef.current) {
                      applyVoiceEngineState(engine);
                    }
                  })
                  .then((res) => {
                    if (gen !== chantCycleGenRef.current) return;
                    setIsSpeaking(false);
                    if (res.engine === 'blocked') {
                      applyVoiceEngineState('blocked');
                    }
                    if (res.cancelled || collapsedRef.current || !opts.scheduleFollowup) return;
                    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
                    scheduleTimedAutoBeat(
                      res.engine === 'blocked' || !res.completed
                        ? effectiveBeatMsRef.current
                        : VOICE_PAUSE_NORMAL_MS,
                    );
                  });
              },
            });
            return;
          }

          // Mode B (Secondary voices `yunyang`/`yunxi`/`xiaoxiao`): Co-paced server neural TTS per clause
          const spokenText = getClauseSpokenText(clause);
          const nextClause = getDiamondSutraClause(nextIdx);
          player.prefetch(getClauseSpokenText(nextClause), curVoice, curTempo);
          setIsSpeaking(true);

          void player
            .speak(spokenText, curVoice, curTempo, (engine) => {
              if (gen === chantCycleGenRef.current) {
                applyVoiceEngineState(engine);
              }
            })
            .then((res) => {
              if (gen !== chantCycleGenRef.current) return;
              setIsSpeaking(false);
              if (res.engine === 'blocked') {
                applyVoiceEngineState('blocked');
              }
              if (res.cancelled || collapsedRef.current) return;
              if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
              if (!opts.scheduleFollowup) return;

              if (res.engine === 'blocked' || !res.completed) {
                scheduleTimedAutoBeat(effectiveBeatMsRef.current);
              } else {
                const serenePause =
                  beatOverrideMsRef.current !== undefined
                    ? Math.min(beatOverrideMsRef.current, VOICE_PAUSE_NORMAL_MS)
                    : tempoModeRef.current === 'serene'
                      ? VOICE_PAUSE_SERENE_MS
                      : VOICE_PAUSE_NORMAL_MS;
                scheduleTimedAutoBeat(serenePause);
              }
            });
          return;
        }
      }

      // Silent/woodfish-only fixed rhythm
      stopVoicePlayback();
      if (opts.scheduleFollowup) {
        scheduleTimedAutoBeat(effectiveBeatMsRef.current);
      }
    },
    [applyVoiceEngineState, clearBeatTimer, emitClauseVisualBeat, scheduleTimedAutoBeat, stopVoicePlayback],
  );

  spawnClauseRef.current = spawnClauseAt;

  const wakeBlockedVoice = useCallback(() => {
    if (!voiceEnabledRef.current || collapsedRef.current || !voiceAutoplayBlockedRef.current) return;
    voiceAutoplayBlockedRef.current = false;
    voicePlayerRef.current?.unlock();
    setVoiceEngineState('idle');
    spawnClauseAt(activeClauseIdxRef.current, {
      playWoodfish: false,
      speakVoice: true,
      scheduleFollowup: true,
    });
  }, [spawnClauseAt]);

  // One-shot gesture wake when browser autoplay policy blocks voice playback
  useEffect(() => {
    if (!voiceEnabled || collapsed || voiceEngineState !== 'blocked') return;
    let fired = false;
    const isIgnoredTarget = (target: EventTarget | null): boolean =>
      target instanceof Element && Boolean(target.closest('[data-dharma-no-wake="true"]'));
    const detach = () => {
      window.removeEventListener('click', onWakeClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
    const triggerWake = () => {
      if (fired) return;
      fired = true;
      detach();
      wakeBlockedVoice();
    };
    const onWakeClick = (e: MouseEvent) => {
      if (isIgnoredTarget(e.target)) return;
      triggerWake();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (
        e.key === 'Escape' ||
        e.key === 'Shift' ||
        e.key === 'Control' ||
        e.key === 'Alt' ||
        e.key === 'Meta' ||
        e.key === 'AltGraph' ||
        e.key === 'CapsLock' ||
        e.key === 'Dead' ||
        e.key === 'Process'
      ) {
        return;
      }
      if (isIgnoredTarget(e.target)) return;
      triggerWake();
    };
    window.addEventListener('click', onWakeClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    return detach;
  }, [collapsed, voiceEnabled, voiceEngineState, wakeBlockedVoice]);

  // Auto-beat loop + visibilitychange pause/resume guard (H8: keep tempo changes seamless without restarting audio)
  useEffect(() => {
    if (collapsed) {
      chantCycleGenRef.current += 1;
      clearBeatTimer();
      clearStrikePoseTimer();
      stopVoicePlayback();
      setIsStriking(false);
      return;
    }

    scheduleTimedAutoBeat(Math.min(INITIAL_BEAT_DELAY_MS, effectiveBeatMsRef.current));

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        chantCycleGenRef.current += 1;
        clearBeatTimer();
        stopVoicePlayback();
      } else if (!collapsedRef.current) {
        scheduleTimedAutoBeat(
          voiceEnabledRef.current && !voiceAutoplayBlockedRef.current ? 300 : effectiveBeatMsRef.current,
        );
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      chantCycleGenRef.current += 1;
      clearBeatTimer();
      stopVoicePlayback();
    };
  }, [clearBeatTimer, clearStrikePoseTimer, collapsed, scheduleTimedAutoBeat, stopVoicePlayback]);

  useBackDismiss(
    readerOpen,
    () => {
      restoreReaderFocusRef.current = false;
      setReaderOpen(false);
    },
    'dharma-sutra-reader',
  );

  // Close Sutra Scroll Reader popover on capture-phase outside pointerdown or topmost Escape (IME/ConfirmArm/overlay isolated)
  useEffect(() => {
    if (!readerOpen) return;
    restoreReaderFocusRef.current = true;
    document.documentElement.setAttribute('data-dharma-reader-open', '1');
    const prevFocused =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const popoverEl = popoverRef.current;
    if (popoverEl && !popoverEl.contains(document.activeElement)) {
      const closeBtn = popoverEl.querySelector<HTMLElement>('.dharma-sp-close');
      (closeBtn ?? popoverEl).focus();
    }

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Node ? e.target : null;
      if (!target) return;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      restoreReaderFocusRef.current = false;
      setReaderOpen(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      if (hasBlockingOverlayOrSheet()) {
        return;
      }
      const activePopover = popoverRef.current;
      if (!activePopover || !isTopmostModalContainer(activePopover)) return;
      e.preventDefault();
      e.stopPropagation();
      restoreReaderFocusRef.current = true;
      setReaderOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    const detachTouch = popoverEl
      ? attachTouchScrollGuard(popoverEl, {
          verticalScrollSelectors: ['.dharma-sp-passage'],
          allowSelfVerticalScroll: true,
        })
      : undefined;
    return () => {
      document.documentElement.removeAttribute('data-dharma-reader-open');
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      detachTouch?.();
      if (
        restoreReaderFocusRef.current &&
        prevFocused &&
        prevFocused.isConnected &&
        !hasBlockingOverlayOrSheet() &&
        !document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        prevFocused.focus();
      }
    };
  }, [readerOpen]);

  // Dismiss touch control strip on tap outside the wooden fish widget
  useEffect(() => {
    if (!touchControlsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const rootEl = rootRef.current;
      if (!rootEl) return;
      if (e.target instanceof Node && rootEl.contains(e.target)) return;
      hideTouchControls();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [touchControlsOpen, hideTouchControls]);

  // Cleanup prune, pose, drag timers & audio blob cache on unmount
  useEffect(() => {
    const timers = pruneTimersRef.current;
    const player = voicePlayerRef.current;
    return () => {
      chantCycleGenRef.current += 1;
      clearStrikePoseTimer();
      if (touchControlsTimerRef.current !== null) {
        window.clearTimeout(touchControlsTimerRef.current);
        touchControlsTimerRef.current = null;
      }
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      if (dragSessionRef.current?.holdTimer != null) {
        window.clearTimeout(dragSessionRef.current.holdTimer);
      }
      dragSessionRef.current = null;
      for (const tid of timers.values()) {
        window.clearTimeout(tid);
      }
      timers.clear();
      player?.dispose();
    };
  }, [clearStrikePoseTimer]);

  const armSuppressNextClick = useCallback(() => {
    suppressNextClickRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickTimerRef.current = null;
      suppressNextClickRef.current = false;
    }, 180);
  }, []);

  const abortDragSession = useCallback(
    (commitMoved: boolean) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (session.holdTimer !== null) {
        window.clearTimeout(session.holdTimer);
        session.holdTimer = null;
      }
      dragSessionRef.current = null;
      try {
        if (session.target.hasPointerCapture?.(session.pointerId)) {
          session.target.releasePointerCapture?.(session.pointerId);
        }
      } catch {
        // ignore
      }
      setIsDragging(false);
      if (session.moved) {
        armSuppressNextClick();
        if (commitMoved) {
          writeStoredOffset(dragOffsetRef.current);
        }
        syncPopoverPlacement();
      }
    },
    [armSuppressNextClick, syncPopoverPlacement],
  );

  // Abort active drag cleanly if window loses focus or tab becomes hidden
  useEffect(() => {
    const onWindowBlur = () => abortDragSession(false);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        abortDragSession(false);
      }
    };
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [abortDragSession]);

  // Pointer-event Free Drag handlers (mouse instant; touch press-and-hold 260ms so timeline scroll isn't hijacked)
  const handleDragPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const rootEl = rootRef.current;
    if (!rootEl) return;
    if (dragSessionRef.current?.holdTimer != null) {
      window.clearTimeout(dragSessionRef.current.holdTimer);
    }
    const cur = dragOffsetRef.current;
    const bounds = computeDragBounds(rootEl, cur) ?? {
      minDx: -2000,
      maxDx: 2000,
      minDy: -2000,
      maxDy: 2000,
    };
    const isTouch = e.pointerType === 'touch';
    const targetEl = e.currentTarget;
    const session: ActiveDragSession = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      target: targetEl,
      startX: e.clientX,
      startY: e.clientY,
      originDx: cur.dx,
      originDy: cur.dy,
      minDx: bounds.minDx,
      maxDx: bounds.maxDx,
      minDy: bounds.minDy,
      maxDy: bounds.maxDy,
      moved: false,
      armed: !isTouch,
      holdTimer: null,
    };
    dragSessionRef.current = session;

    if (isTouch) {
      session.holdTimer = window.setTimeout(() => {
        session.holdTimer = null;
        if (dragSessionRef.current !== session) return;
        session.armed = true;
        try {
          navigator.vibrate?.(10);
        } catch {
          // ignore
        }
        try {
          targetEl.setPointerCapture(session.pointerId);
        } catch {
          // ignore
        }
      }, 260);
    } else {
      try {
        targetEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events without active pointer
      }
    }
  }, []);

  const handleDragPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      const deltaX = e.clientX - session.startX;
      const deltaY = e.clientY - session.startY;
      if (!session.armed) {
        // Touch moved before hold completed -> yield to native timeline scrolling
        if (Math.hypot(deltaX, deltaY) > 8) {
          if (session.holdTimer !== null) {
            window.clearTimeout(session.holdTimer);
            session.holdTimer = null;
          }
          dragSessionRef.current = null;
        }
        return;
      }
      if (!session.moved) {
        if (Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) return;
        session.moved = true;
        setIsDragging(true);
        hideTouchControls();
      }
      const nextDx = clamp(Math.round(session.originDx + deltaX), session.minDx, session.maxDx);
      const nextDy = clamp(Math.round(session.originDy + deltaY), session.minDy, session.maxDy);
      const next = { dx: nextDx, dy: nextDy };
      dragOffsetRef.current = next;
      setDragOffset(next);
    },
    [hideTouchControls],
  );

  const finishDragSession = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      abortDragSession(e.type === 'pointerup');
    },
    [abortDragSession],
  );

  const handleDragLostPointerCapture = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (typeof e.pointerId === 'number' && session.pointerId !== e.pointerId) return;
      abortDragSession(false);
    },
    [abortDragSession],
  );

  const handleResetPosition = useCallback(() => {
    const zero = { dx: 0, dy: 0 };
    dragOffsetRef.current = zero;
    setDragOffset(zero);
    writeStoredOffset(zero);
    syncPopoverPlacement();
  }, [syncPopoverPlacement]);

  const handleManualStrike = useCallback(() => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    const now = Date.now();
    if (now - lastManualMsRef.current < MANUAL_DEBOUNCE_MS) return;
    lastManualMsRef.current = now;
    revealTouchControls();
    voiceAutoplayBlockedRef.current = false;
    if (voiceEnabledRef.current) {
      voicePlayerRef.current?.unlock();
    }
    spawnClauseAt(nextCursorRef.current, {
      playWoodfish: true,
      speakVoice: voiceEnabledRef.current,
      scheduleFollowup: true,
    });
  }, [revealTouchControls, spawnClauseAt]);

  const handleJumpToChapter = useCallback(
    (chapterIndex: number) => {
      restartConfirm.disarm();
      voiceAutoplayBlockedRef.current = false;
      if (voiceEnabledRef.current) {
        voicePlayerRef.current?.unlock();
      }
      const ch = getDiamondSutraChapter(chapterIndex);
      spawnClauseAt(ch.startGlobalClauseIndex, {
        playWoodfish: false,
        speakVoice: voiceEnabledRef.current,
        scheduleFollowup: true,
      });
    },
    [restartConfirm.disarm, spawnClauseAt],
  );

  const handleRestartChanting = useCallback(() => {
    if (activeClauseIdxRef.current === 0) {
      restartConfirm.disarm();
      handleJumpToChapter(1);
      return;
    }
    restartConfirm.trigger(() => {
      handleJumpToChapter(1);
    });
  }, [handleJumpToChapter, restartConfirm.disarm, restartConfirm.trigger]);

  const handleToggleCollapsed = useCallback(
    (next: boolean) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      setCollapsed(next);
      if (next) {
        restoreReaderFocusRef.current = false;
        setReaderOpen(false);
        hideTouchControls();
        stopVoicePlayback();
      } else {
        revealTouchControls();
        voiceAutoplayBlockedRef.current = false;
        if (voiceEnabledRef.current) {
          voicePlayerRef.current?.unlock();
          setVoiceEngineState('idle');
        }
      }
      writeStoredFlag(DHARMA_COLLAPSED_KEY, next);
    },
    [hideTouchControls, revealTouchControls, stopVoicePlayback],
  );

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      soundEnabledRef.current = next;
      writeStoredFlag(DHARMA_SOUND_KEY, next);
      if (next) {
        playSandalwoodFishTone();
      }
      return next;
    });
  }, []);

  const handleToggleVoice = useCallback(() => {
    const next = !voiceEnabledRef.current;
    voiceEnabledRef.current = next;
    voiceAutoplayBlockedRef.current = false;
    setVoiceEnabled(next);
    writeStoredFlag(DHARMA_VOICE_ENABLED_KEY, next);

    if (next) {
      voicePlayerRef.current?.unlock();
      applyVoiceEngineState('idle');
      if (!collapsedRef.current) {
        spawnClauseAt(activeClauseIdxRef.current, {
          playWoodfish: soundEnabledRef.current,
          speakVoice: true,
          scheduleFollowup: true,
        });
      }
    } else {
      chantCycleGenRef.current += 1;
      stopVoicePlayback();
      applyVoiceEngineState('idle');
      if (!collapsedRef.current) {
        scheduleTimedAutoBeat(effectiveBeatMsRef.current);
      }
    }
  }, [applyVoiceEngineState, scheduleTimedAutoBeat, spawnClauseAt, stopVoicePlayback]);

  const handleSelectVoiceId = useCallback(
    (nextId: DharmaVoiceId) => {
      voiceIdRef.current = nextId;
      voiceAutoplayBlockedRef.current = false;
      setVoiceId(nextId);
      try {
        localStorage.setItem(DHARMA_VOICE_ID_KEY, nextId);
      } catch {
        // ignore
      }
      if (voiceEnabledRef.current && !collapsedRef.current) {
        voicePlayerRef.current?.unlock();
        spawnClauseAt(activeClauseIdxRef.current, {
          playWoodfish: false,
          speakVoice: true,
          scheduleFollowup: true,
        });
      }
    },
    [spawnClauseAt],
  );

  const handleToggleTempo = useCallback(() => {
    const next = tempoModeRef.current === 'normal' ? 'serene' : 'normal';
    tempoModeRef.current = next;
    const nextBeatMs =
      beatOverrideMsRef.current ?? (next === 'serene' ? SERENE_BEAT_INTERVAL_MS : DEFAULT_BEAT_INTERVAL_MS);
    effectiveBeatMsRef.current = nextBeatMs;
    setTempoMode(next);
    voicePlayerRef.current?.setPlaybackTempo(next);
    try {
      localStorage.setItem(DHARMA_TEMPO_KEY, next);
    } catch {
      // ignore
    }
    if (!voiceEnabledRef.current && !collapsedRef.current && beatTimerRef.current !== null) {
      scheduleTimedAutoBeat(nextBeatMs);
    }
  }, [scheduleTimedAutoBeat]);

  const rootStyle = useMemo(
    () =>
      ({
        '--dharma-drag-x': `${dragOffset.dx}px`,
        '--dharma-drag-y': `${dragOffset.dy}px`,
      }) as CSSProperties,
    [dragOffset.dx, dragOffset.dy],
  );

  const voiceStatusHint = !voiceEnabled
    ? `语音诵读：已关闭（点击开启 ${activeVoiceOption.label} 诵读）`
    : voiceEngineState === 'blocked'
      ? `语音诵读（${activeVoiceOption.label}）：点击任意处唤醒播音`
      : voiceEngineState === 'unavailable'
        ? `语音诵读（当前环境语音暂不可用 · 点击关闭）`
        : voiceEngineState === 'web_speech'
          ? `语音诵读（浏览器语音回退中 · 点击关闭）`
          : `语音诵读：${activeVoiceOption.label}（${activeVoiceOption.subtitle} · 点击关闭）`;

  const liveStatusMessage = collapsed
    ? ''
    : restartConfirm.armed
      ? '已就绪：再次点击确认从第一分重头起诵，按 Esc 取消'
      : voiceEnabled && voiceEngineState === 'blocked'
        ? '浏览器拦截了自动播音，点击任意处或唤醒按钮即可开始诵读'
        : voiceEnabled && voiceEngineState === 'unavailable'
          ? '当前环境暂不支持语音诵读，已保持静音木鱼节拍'
          : voiceEnabled && voiceEngineState === 'web_speech'
            ? '正在使用浏览器内置语音回退诵读'
            : '';

  if (collapsed) {
    return (
      <div
        ref={rootRef}
        style={rootStyle}
        className={`dharma-muyu-root is-collapsed is-variant-${variant} ${isCompactPane ? 'is-lifted' : ''} ${isTightCorner ? 'is-tight-corner' : ''} ${isDragging ? 'is-dragging' : ''} ${isMoved ? 'is-moved' : ''}`}
        data-testid="dharma-wooden-fish-collapsed"
        data-dharma-variant={variant}
        data-no-drawer-swipe="true"
      >
        <button
          type="button"
          className="dharma-muyu-pill"
          onPointerDown={handleDragPointerDown}
          onPointerMove={handleDragPointerMove}
          onPointerUp={finishDragSession}
          onPointerCancel={finishDragSession}
          onLostPointerCapture={handleDragLostPointerCapture}
          onClick={() => handleToggleCollapsed(false)}
          aria-label="展开木鱼诵经"
          title={`点击展开，按住可拖动位置（当前：${activeChapter.numLabel} · ${activeChapter.title}）`}
        >
          <span className="dharma-pill-glyph" aria-hidden="true">
            <LotusIcon size={15} />
          </span>
          <span className="dharma-muyu-pill-label">
            叩鱼诵经 · {activeChapter.numLabel}
          </span>
        </button>
      </div>
    );
  }

  const chapterBefore = activeChapter.fullText.slice(0, activeClause.startOffset);
  const chapterCurrent = activeChapter.fullText.slice(activeClause.startOffset, activeClause.endOffset);
  const chapterAfter = activeChapter.fullText.slice(activeClause.endOffset);

  return (
    <div
      ref={rootRef}
      style={rootStyle}
      className={`dharma-muyu-root is-variant-${variant} ${isCompactPane ? 'is-lifted' : ''} ${isTightCorner ? 'is-tight-corner' : ''} ${readerOpen ? 'is-reader-open' : ''} ${popoverAlign.alignLeft ? 'is-popover-align-left' : ''} ${touchControlsOpen ? 'is-controls-open' : ''} ${isDragging ? 'is-dragging' : ''} ${isMoved ? 'is-moved' : ''} ${isSpeaking ? 'is-speaking' : ''}`}
      data-testid="dharma-wooden-fish-widget"
      data-dharma-variant={variant}
      data-dharma-voice={voiceEnabled ? 'on' : 'off'}
      data-no-drawer-swipe="true"
    >
      <span className="dharma-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveStatusMessage}
      </span>

      {/* Interactive 「经卷浮笺」 Complete 32-Chapter Sutra Scroll Reader Popover */}
      {readerOpen && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          style={desktopPopoverStyle ?? undefined}
          className={`dharma-sutra-popover ${popoverAlign.alignLeft ? 'is-popover-align-left' : ''} ${popoverAlign.openDown ? 'is-popover-open-down' : ''} ${desktopPopoverStyle ? 'is-fixed-clamped' : ''}`}
          role="dialog"
          aria-label="金刚经经卷浮笺"
          data-testid="dharma-sutra-popover"
        >
          <div className="dharma-sp-head">
            <div className="dharma-sp-title-col">
              <div className="dharma-sp-title">
                《{DIAMOND_SUTRA_TITLE}》· {activeChapter.numLabel} {activeChapter.title}
              </div>
              <div className="dharma-sp-sub">
                {DIAMOND_SUTRA_TRANSLATOR} · 共 32 分 {DIAMOND_SUTRA_TOTAL_CHARS.toLocaleString()} 字
              </div>
            </div>
            <button
              type="button"
              className="dharma-sp-close"
              onClick={() => setReaderOpen(false)}
              aria-label="关闭经卷浮笺"
            >
              ×
            </button>
          </div>

          <div className="dharma-sp-progress-bar" aria-hidden="true">
            <div
              className="dharma-sp-progress-fill"
              style={{
                width: `${Math.min(100, Math.max(1, (activeClause.cumulativeChars / DIAMOND_SUTRA_TOTAL_CHARS) * 100))}%`,
              }}
            />
          </div>

          <div className="dharma-sp-passage" data-testid="dharma-sutra-passage">
            <span>{chapterBefore}</span>
            <mark className="dharma-sp-hl">{chapterCurrent}</mark>
            <span>{chapterAfter}</span>
          </div>

          <div className="dharma-sp-grid-label">
            <span>三十二分品目速览（点击跳转）</span>
            <span className="dharma-sp-count">
              第 {activeChapter.index} / 32 分 · {activeClause.cumulativeChars.toLocaleString()} /{' '}
              {DIAMOND_SUTRA_TOTAL_CHARS.toLocaleString()} 字
            </span>
          </div>
          <div className="dharma-sp-ch-grid" role="group" aria-label="金刚经三十二分目录">
            {DIAMOND_SUTRA_CHAPTERS.map((ch) => {
              const isCurrent = ch.index === activeChapter.index;
              const isDone = ch.index < activeChapter.index;
              return (
                <button
                  key={ch.index}
                  type="button"
                  className={`dharma-sp-ch-btn ${isCurrent ? 'is-now' : isDone ? 'is-done' : ''}`}
                  onClick={() => handleJumpToChapter(ch.index)}
                  title={`${ch.numLabel} · ${ch.title}（${ch.cjkCharCount} 字）`}
                  aria-current={isCurrent ? 'true' : undefined}
                  data-dharma-no-wake="true"
                >
                  {ch.shortNum}
                </button>
              );
            })}
          </div>

          {/* Curated Neural Voice Timbre Picker */}
          <div className="dharma-sp-voice-row" role="group" aria-label="诵读音色选择">
            <span className="dharma-sp-voice-label">
              诵读音色
              {voiceEnabled && voiceEngineState === 'web_speech' && (
                <em className="dharma-sp-engine-tag">浏览器回退</em>
              )}
              {voiceEnabled && voiceEngineState === 'blocked' && (
                <button
                  type="button"
                  className="dharma-sp-engine-btn"
                  onClick={wakeBlockedVoice}
                  data-testid="dharma-voice-wake-btn"
                  data-dharma-no-wake="true"
                >
                  点击唤醒播音
                </button>
              )}
              {voiceEnabled && voiceEngineState === 'unavailable' && (
                <em
                  className="dharma-sp-engine-tag is-unavailable"
                  data-testid="dharma-voice-unavailable-tag"
                >
                  语音暂不可用
                </em>
              )}
            </span>
            <div className="dharma-sp-voice-pills">
              {DHARMA_VOICE_OPTIONS.map((opt) => {
                const selected = opt.id === voiceId;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`dharma-sp-voice-btn ${selected ? 'is-selected' : ''}`}
                    aria-pressed={selected}
                    onClick={() => handleSelectVoiceId(opt.id)}
                    title={`${opt.label} · ${opt.subtitle}`}
                    data-dharma-no-wake="true"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="dharma-sp-footer">
            <button
              type="button"
              className={`dharma-sp-chip ${voiceEnabled ? 'is-on' : ''}`}
              onClick={handleToggleVoice}
              aria-pressed={voiceEnabled}
              data-testid="dharma-popover-voice-toggle"
              data-dharma-no-wake="true"
            >
              {voiceEnabled ? `语音：${activeVoiceOption.label}` : '语音：关'}
            </button>
            <button
              type="button"
              className={`dharma-sp-chip ${soundEnabled ? 'is-on' : ''}`}
              onClick={handleToggleSound}
              aria-pressed={soundEnabled}
            >
              {soundEnabled ? '木鱼：开' : '木鱼：静音'}
            </button>
            <button
              type="button"
              className="dharma-sp-chip"
              onClick={handleToggleTempo}
              aria-pressed={tempoMode === 'serene'}
              data-testid="dharma-popover-tempo-toggle"
            >
              {tempoMode === 'serene' ? '节拍：静心' : '节拍：常规'}
            </button>
            <button
              type="button"
              className={`dharma-sp-chip ${restartConfirm.armed ? 'is-armed' : ''}`}
              onClick={handleRestartChanting}
              data-testid="dharma-popover-restart-btn"
              aria-label={restartConfirm.armed ? '再次点击确认从第一分重头起诵' : '重头起诵'}
              data-dharma-no-wake="true"
            >
              {restartConfirm.armed ? '确认重头起诵？' : '重头起诵'}
            </button>
            {isMoved && (
              <button
                type="button"
                className="dharma-sp-chip"
                onClick={handleResetPosition}
                data-testid="dharma-popover-reset-pos"
              >
                位置归位
              </button>
            )}
            <button
              type="button"
              className="dharma-sp-chip"
              onClick={() => handleToggleCollapsed(true)}
              data-dharma-no-wake="true"
            >
              敛收莲印
            </button>
          </div>
        </div>
      )}

      {/* Vertical Right-to-Left Calligraphic Diamond Sutra Plume + Cinnabar Chapter Seal */}
      <div className="dharma-sutra-plume">
        <svg
          className="dharma-incense-smoke"
          viewBox="0 0 74 260"
          fill="none"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M28 256 C18 212, 44 176, 26 132 C12 94, 38 58, 24 12"
            stroke={art.smokeStroke}
            strokeWidth="1.15"
            strokeDasharray="2 3.2"
            strokeLinecap="round"
            opacity="0.48"
          />
          <path
            d="M34 256 C44 218, 22 184, 38 144 C48 110, 26 76, 40 36"
            stroke={art.smokeStroke}
            strokeWidth="0.85"
            strokeLinecap="round"
            opacity="0.28"
          />
        </svg>

        <button
          type="button"
          className="dharma-chapter-seal"
          onClick={() => setReaderOpen((v) => !v)}
          aria-expanded={readerOpen}
          aria-label={`展开金刚经经卷浮笺：${activeChapter.numLabel} ${activeChapter.title}`}
          title="点击展开「经卷浮笺」阅读完整三十二分《金刚经》、选音色或跳转分品"
          data-testid="dharma-chapter-seal"
        >
          {activeChapter.numLabel} · {activeChapter.title}
        </button>

        <div className="dharma-sutra-columns" aria-hidden="true">
          {floatingVerses.map((v, idx) => {
            const ageRank = floatingVerses.length - 1 - idx; // 0 = newest, 1 = mid, 2 = oldest
            return (
              <span
                key={v.id}
                className={`dharma-sutra-verse rank-${ageRank} sway-${v.swayDir}`}
                data-testid="dharma-sutra-verse"
              >
                <span className="dharma-sutra-text">{v.text}</span>
              </span>
            );
          })}
        </div>
      </div>

      {/* Discreet Hover/Focus/Tap Circular Icon Micro-Controls */}
      <div
        className={`dharma-muyu-controls ${popoverAlign.alignLeft ? 'is-controls-align-left' : ''}`}
        onPointerDown={() => {
          if (touchControlsOpen) revealTouchControls();
        }}
      >
        {isMoved && (
          <button
            type="button"
            className="dharma-muyu-ctrl-btn"
            onClick={handleResetPosition}
            aria-label="诵经模块归位"
            title="恢复默认右下角位置"
            data-testid="dharma-reset-pos-btn"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="1 4 1 10 7 10" />
              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className={`dharma-muyu-ctrl-btn ${readerOpen ? 'is-on' : ''}`}
          onClick={() => setReaderOpen((v) => !v)}
          aria-expanded={readerOpen}
          aria-label="打开经卷浮笺"
          title="打开「经卷浮笺」阅读完整三十二分《金刚经》"
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
            <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
          </svg>
        </button>
        <button
          type="button"
          className={`dharma-muyu-ctrl-btn ${voiceEnabled ? 'is-on' : ''} ${isSpeaking ? 'is-pulsing' : ''}`}
          onClick={handleToggleVoice}
          aria-pressed={voiceEnabled}
          aria-label={voiceEnabled ? '关闭语音诵读' : '开启语音诵读'}
          title={voiceStatusHint}
          data-testid="dharma-voice-toggle-btn"
          data-dharma-no-wake="true"
        >
          {voiceEnabled ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
          ) : (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="2" y1="2" x2="22" y2="22" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className={`dharma-muyu-ctrl-btn ${soundEnabled ? 'is-on' : ''}`}
          onClick={handleToggleSound}
          aria-pressed={soundEnabled}
          aria-label={soundEnabled ? '关闭木鱼梵音' : '开启木鱼梵音'}
          title={soundEnabled ? '木鱼梵音：已开启（点击静音）' : '木鱼梵音：已静音（点击开启）'}
        >
          {soundEnabled ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M15.5 8.5a5 5 0 0 1 0 7" />
              <path d="M19 5a9.5 9.5 0 0 1 0 14" />
            </svg>
          ) : (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <line x1="22" y1="9" x2="16" y2="15" />
              <line x1="16" y1="9" x2="22" y2="15" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="dharma-muyu-ctrl-btn"
          onClick={() => handleToggleCollapsed(true)}
          aria-label="收起木鱼诵经"
          title="收起为「叩鱼诵经」莲印微章"
          data-dharma-no-wake="true"
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>

      {/* Interactive Pixel-Locked Dual-Frame Novice Monk + Wooden Fish Stage (Click to strike, Drag to move) */}
      <button
        type="button"
        className={`dharma-muyu-stage-btn ${isStriking ? 'is-striking' : ''}`}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={finishDragSession}
        onPointerCancel={finishDragSession}
        onLostPointerCapture={handleDragLostPointerCapture}
        onClick={handleManualStrike}
        aria-label="敲击木鱼诵读金刚经"
        title={`点击叩木鱼诵经 · 按住可拖动摆放（${activeChapter.numLabel} ${activeChapter.title}）`}
        data-dharma-no-wake="true"
      >
        <span className="dharma-muyu-stage-art" aria-hidden="true">
          <img
            className="dharma-muyu-frame frame-rest"
            src={art.restSrc}
            alt=""
            width={art.width}
            height={art.height}
            decoding="async"
            draggable={false}
          />
          <img
            className={`dharma-muyu-frame frame-strike ${isStriking ? 'is-visible' : ''}`}
            src={art.strikeSrc}
            alt=""
            width={art.width}
            height={art.height}
            decoding="async"
            draggable={false}
          />
          {strikeTick > 0 && (
            <svg
              key={`ripples-${strikeTick}`}
              className="dharma-muyu-ripple-overlay"
              viewBox={`0 0 ${art.width} ${art.height}`}
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
              focusable="false"
            >
              <circle
                cx={art.rippleCx}
                cy={art.rippleCy}
                r="24"
                className="dharma-ripple-glow"
                style={{ transformOrigin: `${art.rippleCx}px ${art.rippleCy}px` }}
              />
              <circle
                cx={art.rippleCx}
                cy={art.rippleCy}
                r="28"
                className="dharma-ripple-ring r1"
                style={{ transformOrigin: `${art.rippleCx}px ${art.rippleCy}px` }}
              />
              <circle
                cx={art.rippleCx}
                cy={art.rippleCy}
                r="28"
                className="dharma-ripple-ring r2"
                style={{ transformOrigin: `${art.rippleCx}px ${art.rippleCy}px` }}
              />
            </svg>
          )}
        </span>
      </button>

      {/* Discreet Sutra Progress Caption (clickable to open Sutra Scroll Reader, draggable to move) */}
      <button
        type="button"
        className="dharma-sutra-progress-pill"
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={finishDragSession}
        onPointerCancel={finishDragSession}
        onLostPointerCapture={handleDragLostPointerCapture}
        onClick={() => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          setReaderOpen((v) => !v);
        }}
        aria-expanded={readerOpen}
        aria-label={`打开经卷浮笺：第 ${activeChapter.index} / 32 分，已诵 ${activeClause.cumulativeChars} / ${DIAMOND_SUTRA_TOTAL_CHARS} 字`}
        title="点击展开经卷浮笺 · 按住可拖动诵经模块"
      >
        {voiceEnabled && <span className={`dharma-voice-dot ${isSpeaking ? 'is-live' : ''}`} aria-hidden="true" />}
        第 {activeChapter.index} / 32 分 · {activeClause.cumulativeChars.toLocaleString()} /{' '}
        {DIAMOND_SUTRA_TOTAL_CHARS.toLocaleString()} 字
      </button>
    </div>
  );
}
