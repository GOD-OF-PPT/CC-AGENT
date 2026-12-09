import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DharmaVariant } from '../../lib/theme';
import {
  DIAMOND_SUTRA_CHAPTERS,
  DIAMOND_SUTRA_CLAUSES,
  DIAMOND_SUTRA_TITLE,
  DIAMOND_SUTRA_TOTAL_CHARS,
  DIAMOND_SUTRA_TRANSLATOR,
  getDiamondSutraChapter,
  getDiamondSutraClause,
} from './diamondSutraFullText';

/** Exported complete clause list (all 32 chapters of Kumarajiva's Diamond Sutra) */
export const DIAMOND_SUTRA_VERSES: readonly string[] = DIAMOND_SUTRA_CLAUSES.map((c) => c.displayText);

export const DHARMA_COLLAPSED_KEY = 'cc_dharma_muyu_collapsed';
export const DHARMA_SOUND_KEY = 'cc_dharma_muyu_sound';
export const DHARMA_CURSOR_KEY = 'cc_dharma_sutra_cursor';
export const DHARMA_TEMPO_KEY = 'cc_dharma_muyu_tempo';

const DEFAULT_BEAT_INTERVAL_MS = 3200;
const SERENE_BEAT_INTERVAL_MS = 4200;
const INITIAL_BEAT_DELAY_MS = 60;
const STRIKE_POSE_DURATION_MS = 380;
const MANUAL_DEBOUNCE_MS = 200;
const MAX_ACTIVE_VERSES = 3;
const VERSE_LIFETIME_MS = 6200;

interface FloatingVerseParticle {
  id: number;
  text: string;
  chapterIndex: number;
  swayDir: 'left' | 'right';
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
  /** True when center pane is narrow (e.g. Right Inspector Dock open) so widget lifts cleanly above Composer */
  isCompactPane?: boolean;
  /** Optional explicit tempo override in ms (primarily for deterministic tests) */
  beatIntervalMs?: number;
  /** Optional quick switcher to toggle directly between Scheme A (Dunhuang) and Scheme B (Song Zen) */
  onSwitchDharmaVariant?: (next: DharmaVariant) => void;
}

let sharedAudioCtx: AudioContext | null = null;

function playSandalwoodFishTone(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {});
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

/**
 * Integrated bottom-right Zen chanting vignette (Scheme A Dunhuang Gongbi / Scheme B Song Zen Ink)
 * tapping a carved wooden fish and chanting the COMPLETE 32-chapter Kumarajiva Diamond Sutra (5,175 chars)
 * in vertical right-to-left calligraphy with cinnabar chapter seal & interactive Sutra Scroll Reader popover.
 */
export function DharmaWoodenFishWidget({
  variant = 'dunhuang',
  isCompactPane = false,
  beatIntervalMs,
  onSwitchDharmaVariant,
}: DharmaWoodenFishWidgetProps) {
  const art = VARIANT_ART[variant];

  const [collapsed, setCollapsed] = useState<boolean>(() => readStoredFlag(DHARMA_COLLAPSED_KEY, false));
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readStoredFlag(DHARMA_SOUND_KEY, false));
  const [tempoMode, setTempoMode] = useState<'normal' | 'serene'>(readStoredTempo);
  const [readerOpen, setReaderOpen] = useState(false);
  const [strikeTick, setStrikeTick] = useState(0);
  const [isStriking, setIsStriking] = useState(false);
  const [activeClauseIdx, setActiveClauseIdx] = useState<number>(readStoredCursor);
  const [floatingVerses, setFloatingVerses] = useState<FloatingVerseParticle[]>([]);

  const effectiveBeatMs =
    beatIntervalMs ?? (tempoMode === 'serene' ? SERENE_BEAT_INTERVAL_MS : DEFAULT_BEAT_INTERVAL_MS);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const nextCursorRef = useRef<number>(readStoredCursor());
  const particleSeqRef = useRef(0);
  const lastManualMsRef = useRef(0);
  const beatTimerRef = useRef<number | null>(null);
  const strikePoseTimerRef = useRef<number | null>(null);
  const pruneTimersRef = useRef<Map<number, number>>(new Map());
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const activeClause = useMemo(() => getDiamondSutraClause(activeClauseIdx), [activeClauseIdx]);
  const activeChapter = useMemo(
    () => getDiamondSutraChapter(activeClause.chapterIndex),
    [activeClause.chapterIndex],
  );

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

  const spawnClauseAt = useCallback(
    (clauseIndex: number, playAudio: boolean) => {
      const clause = getDiamondSutraClause(clauseIndex);
      const nextIdx = (clause.globalIndex + 1) % DIAMOND_SUTRA_CLAUSES.length;
      nextCursorRef.current = nextIdx;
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

      if (playAudio && soundEnabledRef.current) {
        playSandalwoodFishTone();
      }

      const pruneId = window.setTimeout(() => {
        pruneTimersRef.current.delete(id);
        setFloatingVerses((prev) => prev.filter((item) => item.id !== id));
      }, VERSE_LIFETIME_MS);
      pruneTimersRef.current.set(id, pruneId);
    },
    [clearStrikePoseTimer],
  );

  const spawnNextVerse = useCallback(
    (playAudio: boolean) => {
      spawnClauseAt(nextCursorRef.current, playAudio);
    },
    [spawnClauseAt],
  );

  const scheduleNextAutoBeat = useCallback(
    (delayMs: number) => {
      clearBeatTimer();
      if (collapsed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      beatTimerRef.current = window.setTimeout(() => {
        beatTimerRef.current = null;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        spawnNextVerse(true);
        scheduleNextAutoBeat(effectiveBeatMs);
      }, delayMs);
    },
    [clearBeatTimer, collapsed, effectiveBeatMs, spawnNextVerse],
  );

  // Auto-beat loop + visibilitychange pause/resume guard
  useEffect(() => {
    if (collapsed) {
      clearBeatTimer();
      clearStrikePoseTimer();
      setIsStriking(false);
      return;
    }

    scheduleNextAutoBeat(Math.min(INITIAL_BEAT_DELAY_MS, effectiveBeatMs));

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearBeatTimer();
      } else {
        scheduleNextAutoBeat(effectiveBeatMs);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearBeatTimer();
    };
  }, [clearBeatTimer, clearStrikePoseTimer, collapsed, effectiveBeatMs, scheduleNextAutoBeat]);

  // Close Sutra Scroll Reader popover on outside click or Escape
  useEffect(() => {
    if (!readerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setReaderOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReaderOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [readerOpen]);

  // Cleanup prune & pose timers on unmount
  useEffect(() => {
    const timers = pruneTimersRef.current;
    return () => {
      clearStrikePoseTimer();
      for (const tid of timers.values()) {
        window.clearTimeout(tid);
      }
      timers.clear();
    };
  }, [clearStrikePoseTimer]);

  const handleManualStrike = useCallback(() => {
    const now = Date.now();
    if (now - lastManualMsRef.current < MANUAL_DEBOUNCE_MS) return;
    lastManualMsRef.current = now;
    spawnNextVerse(true);
    scheduleNextAutoBeat(effectiveBeatMs);
  }, [effectiveBeatMs, scheduleNextAutoBeat, spawnNextVerse]);

  const handleJumpToChapter = useCallback(
    (chapterIndex: number) => {
      const ch = getDiamondSutraChapter(chapterIndex);
      spawnClauseAt(ch.startGlobalClauseIndex, false);
      scheduleNextAutoBeat(effectiveBeatMs);
    },
    [effectiveBeatMs, scheduleNextAutoBeat, spawnClauseAt],
  );

  const handleToggleCollapsed = useCallback((next: boolean) => {
    setCollapsed(next);
    if (next) setReaderOpen(false);
    writeStoredFlag(DHARMA_COLLAPSED_KEY, next);
  }, []);

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      writeStoredFlag(DHARMA_SOUND_KEY, next);
      if (next) {
        playSandalwoodFishTone();
      }
      return next;
    });
  }, []);

  const handleToggleTempo = useCallback(() => {
    setTempoMode((prev) => {
      const next = prev === 'normal' ? 'serene' : 'normal';
      try {
        localStorage.setItem(DHARMA_TEMPO_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  if (collapsed) {
    return (
      <div
        ref={rootRef}
        className={`dharma-muyu-root is-collapsed is-variant-${variant} ${isCompactPane ? 'is-lifted' : ''}`}
        data-testid="dharma-wooden-fish-collapsed"
        data-dharma-variant={variant}
      >
        <button
          type="button"
          className="dharma-muyu-pill"
          onClick={() => handleToggleCollapsed(false)}
          aria-label="展开木鱼诵经"
          title={`展开小沙弥叩木鱼诵完整三十二分《金刚经》（当前：${activeChapter.numLabel} · ${activeChapter.title}）`}
        >
          <span className="dharma-pill-glyph" aria-hidden="true">
            ☸
          </span>
          <span>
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
      className={`dharma-muyu-root is-variant-${variant} ${isCompactPane ? 'is-lifted' : ''} ${readerOpen ? 'is-reader-open' : ''}`}
      data-testid="dharma-wooden-fish-widget"
      data-dharma-variant={variant}
    >
      {/* Interactive 「经卷浮笺」 Complete 32-Chapter Sutra Scroll Reader Popover */}
      {readerOpen && (
        <div
          className="dharma-sutra-popover"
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
          <div className="dharma-sp-ch-grid" role="list" aria-label="金刚经三十二分目录">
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
                >
                  {ch.shortNum}
                </button>
              );
            })}
          </div>

          <div className="dharma-sp-footer">
            {onSwitchDharmaVariant && (
              <button
                type="button"
                className="dharma-sp-chip is-theme-toggle"
                onClick={() =>
                  onSwitchDharmaVariant(variant === 'dunhuang' ? 'song_zen' : 'dunhuang')
                }
                aria-label="切换敦煌金泥与宋韵禅院方案"
              >
                {variant === 'dunhuang' ? '切至：宋韵禅院 (B)' : '切至：敦煌金泥 (A)'}
              </button>
            )}
            <button
              type="button"
              className={`dharma-sp-chip ${soundEnabled ? 'is-on' : ''}`}
              onClick={handleToggleSound}
            >
              {soundEnabled ? '梵音：开' : '梵音：静音'}
            </button>
            <button type="button" className="dharma-sp-chip" onClick={handleToggleTempo}>
              {tempoMode === 'serene' ? '节拍：静心 4.2s' : '节拍：常规 3.2s'}
            </button>
            <button
              type="button"
              className="dharma-sp-chip"
              onClick={() => handleJumpToChapter(1)}
            >
              重头起诵
            </button>
            <button
              type="button"
              className="dharma-sp-chip"
              onClick={() => handleToggleCollapsed(true)}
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
          title="点击展开「经卷浮笺」阅读完整三十二分《金刚经》、切换分品或切换 A/B 主题"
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

      {/* Discreet Hover/Focus Circular Icon Micro-Controls */}
      <div className="dharma-muyu-controls">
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

      {/* Interactive Pixel-Locked Dual-Frame Novice Monk + Wooden Fish Stage */}
      <button
        type="button"
        className={`dharma-muyu-stage-btn ${isStriking ? 'is-striking' : ''}`}
        onClick={handleManualStrike}
        aria-label="敲击木鱼诵读金刚经"
        title={`点击叩击木鱼 · 诵读《金刚经》（${activeChapter.numLabel} ${activeChapter.title}）`}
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

      {/* Discreet Sutra Progress Caption (clickable to open Sutra Scroll Reader) */}
      <button
        type="button"
        className="dharma-sutra-progress-pill"
        onClick={() => setReaderOpen((v) => !v)}
        title="点击查看完整三十二分《金刚经》经卷浮笺"
      >
        第 {activeChapter.index} / 32 分 · {activeClause.cumulativeChars.toLocaleString()} /{' '}
        {DIAMOND_SUTRA_TOTAL_CHARS.toLocaleString()} 字
      </button>
    </div>
  );
}
