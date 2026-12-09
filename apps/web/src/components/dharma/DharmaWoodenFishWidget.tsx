import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Curated canonical verses from Kumarajiva's Diamond Sutra (《金刚般若波罗蜜经》· 鸠摩罗什译本).
 * Balanced two-clause couplets rise seamlessly like sandalwood incense smoke directly above the wooden fish.
 */
export const DIAMOND_SUTRA_VERSES: readonly string[] = [
  '凡所有相 · 皆是虚妄',
  '若见诸相非相 · 即见如来',
  '应无所住 · 而生其心',
  '一切有为法 · 如梦幻泡影',
  '如露亦如电 · 应作如是观',
  '过去心不可得 · 现在心不可得',
  '法尚应舍 · 何况非法',
  '无我相无人相 · 无众生寿者相',
  '不取于相 · 如如不动',
  '所谓佛法者 · 即非佛法',
  '如来无所从来 · 亦无所去',
  '一切贤圣 · 皆以无为法',
  '信心清净 · 则生实相',
  '是法平等 · 无有高下',
  '若以色见我 · 以音声求我',
  '云何为人演说 · 如如不动',
  '离一切诸相 · 即名诸佛',
  '善护念诸菩萨 · 善付嘱诸菩萨',
] as const;

export const DHARMA_COLLAPSED_KEY = 'cc_dharma_muyu_collapsed';
export const DHARMA_SOUND_KEY = 'cc_dharma_muyu_sound';
const DEFAULT_BEAT_INTERVAL_MS = 3200;
const INITIAL_BEAT_DELAY_MS = 60;
const STRIKE_POSE_DURATION_MS = 380;
const MANUAL_DEBOUNCE_MS = 200;
const MAX_ACTIVE_VERSES = 3;
const VERSE_LIFETIME_MS = 5600;

interface FloatingVerseParticle {
  id: number;
  text: string;
  swayDir: 'left' | 'right';
}

export interface DharmaWoodenFishWidgetProps {
  /** True when center pane is narrow (e.g. Right Inspector Dock open) so widget lifts cleanly above Composer */
  isCompactPane?: boolean;
  /** Tempo of tranquil auto-strikes in ms (default 3200ms) */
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
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {});
    }
    const now = sharedAudioCtx.currentTime;

    // Warm hollow sandalwood resonance (primary body cavity + crisp woody knock transient)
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

/**
 * Song-Dynasty court Gongbi young novice monk tapping a carved red-sandalwood wooden fish,
 * emitting cycling Diamond Sutra verses rising gracefully like incense smoke directly above the wooden fish.
 */
export function DharmaWoodenFishWidget({
  isCompactPane = false,
  beatIntervalMs = DEFAULT_BEAT_INTERVAL_MS,
}: DharmaWoodenFishWidgetProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => readStoredFlag(DHARMA_COLLAPSED_KEY, false));
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readStoredFlag(DHARMA_SOUND_KEY, false));
  const [strikeTick, setStrikeTick] = useState(0);
  const [isStriking, setIsStriking] = useState(false);
  const [floatingVerses, setFloatingVerses] = useState<FloatingVerseParticle[]>([]);

  const verseCursorRef = useRef(0);
  const particleSeqRef = useRef(0);
  const lastManualMsRef = useRef(0);
  const beatTimerRef = useRef<number | null>(null);
  const strikePoseTimerRef = useRef<number | null>(null);
  const pruneTimersRef = useRef<Map<number, number>>(new Map());
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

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

  const spawnNextVerse = useCallback(
    (playAudio: boolean) => {
      const idx = verseCursorRef.current % DIAMOND_SUTRA_VERSES.length;
      verseCursorRef.current = (idx + 1) % DIAMOND_SUTRA_VERSES.length;
      const text = DIAMOND_SUTRA_VERSES[idx]!;
      const id = ++particleSeqRef.current;
      const swayDir: 'left' | 'right' = id % 2 === 0 ? 'right' : 'left';

      setStrikeTick((t) => t + 1);
      setIsStriking(true);
      clearStrikePoseTimer();
      strikePoseTimerRef.current = window.setTimeout(() => {
        strikePoseTimerRef.current = null;
        setIsStriking(false);
      }, STRIKE_POSE_DURATION_MS);

      setFloatingVerses((prev) => [...prev, { id, text, swayDir }].slice(-MAX_ACTIVE_VERSES));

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

  const scheduleNextAutoBeat = useCallback(
    (delayMs: number) => {
      clearBeatTimer();
      if (collapsed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      beatTimerRef.current = window.setTimeout(() => {
        beatTimerRef.current = null;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        spawnNextVerse(true);
        scheduleNextAutoBeat(beatIntervalMs);
      }, delayMs);
    },
    [beatIntervalMs, clearBeatTimer, collapsed, spawnNextVerse],
  );

  // Auto-beat loop + visibilitychange pause/resume guard
  useEffect(() => {
    if (collapsed) {
      clearBeatTimer();
      clearStrikePoseTimer();
      setIsStriking(false);
      return;
    }

    // Immediate serene opening strike right after mount so chanting is visible on first paint
    scheduleNextAutoBeat(Math.min(INITIAL_BEAT_DELAY_MS, beatIntervalMs));

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearBeatTimer();
      } else {
        scheduleNextAutoBeat(beatIntervalMs);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearBeatTimer();
    };
  }, [beatIntervalMs, clearBeatTimer, clearStrikePoseTimer, collapsed, scheduleNextAutoBeat]);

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
    scheduleNextAutoBeat(beatIntervalMs);
  }, [beatIntervalMs, scheduleNextAutoBeat, spawnNextVerse]);

  const handleToggleCollapsed = useCallback((next: boolean) => {
    setCollapsed(next);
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

  if (collapsed) {
    return (
      <div
        className={`dharma-muyu-root is-collapsed ${isCompactPane ? 'is-lifted' : ''}`}
        data-testid="dharma-wooden-fish-collapsed"
      >
        <button
          type="button"
          className="dharma-muyu-pill"
          onClick={() => handleToggleCollapsed(false)}
          aria-label="展开木鱼诵经"
          title="展开小沙弥叩木鱼诵《金刚经》"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4.5 14.5C4.5 9.8 8.2 6.5 12.8 6.5C17.2 6.5 20 9.6 20 13.8C20 17.1 17.4 19 13.4 19H9.2C6.4 19 4.5 17.2 4.5 14.5Z" />
            <path d="M5.4 14.2C8.6 14.2 11.4 13.6 13.8 12.4" />
            <circle cx="15.4" cy="11.6" r="1.15" fill="currentColor" stroke="none" />
          </svg>
          <span>叩鱼诵经</span>
        </button>
      </div>
    );
  }

  return (
    <div
      className={`dharma-muyu-root ${isCompactPane ? 'is-lifted' : ''}`}
      data-testid="dharma-wooden-fish-widget"
    >
      {/* Rising Calligraphic Diamond Sutra Plume anchored cleanly above the wooden fish crown */}
      <div className="dharma-sutra-plume" aria-hidden="true">
        {floatingVerses.map((v) => (
          <span
            key={v.id}
            className={`dharma-sutra-verse sway-${v.swayDir}`}
            data-testid="dharma-sutra-verse"
          >
            <span className="dharma-sutra-glyph" aria-hidden="true">
              ☸
            </span>
            <span className="dharma-sutra-text">{v.text}</span>
          </span>
        ))}
      </div>

      {/* Discreet Hover/Focus Circular Icon Micro-Controls (no intrusive text pills) */}
      <div className="dharma-muyu-controls">
        <button
          type="button"
          className={`dharma-muyu-ctrl-btn ${soundEnabled ? 'is-on' : ''}`}
          onClick={handleToggleSound}
          aria-pressed={soundEnabled}
          aria-label={soundEnabled ? '关闭木鱼梵音' : '开启木鱼梵音'}
          title={soundEnabled ? '木鱼梵音：已开启（点击静音）' : '木鱼梵音：已静音（点击开启）'}
        >
          {soundEnabled ? (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M15.5 8.5a5 5 0 0 1 0 7" />
              <path d="M19 5a9.5 9.5 0 0 1 0 14" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
          title="收起为「叩鱼诵经」微章"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>

      {/* Interactive Song-Dynasty Gongbi Novice Monk & Wooden Fish Stage */}
      <button
        type="button"
        className={`dharma-muyu-stage-btn ${isStriking ? 'is-striking' : ''}`}
        onClick={handleManualStrike}
        aria-label="敲击木鱼诵读金刚经"
        title="点击叩击木鱼 · 诵读《金刚经》"
      >
        <span className="dharma-muyu-stage-art" aria-hidden="true">
          <img
            className="dharma-muyu-frame frame-rest"
            src="/dharma/novice-muyu-rest.v1.webp"
            alt=""
            width={560}
            height={525}
            decoding="async"
            draggable={false}
          />
          <img
            className={`dharma-muyu-frame frame-strike ${isStriking ? 'is-visible' : ''}`}
            src="/dharma/novice-muyu-strike.v1.webp"
            alt=""
            width={560}
            height={525}
            decoding="async"
            draggable={false}
          />
          {/* Perfectly circular antique-gold lotus resonance rings anchored at exact wooden-fish crown (105, 368) */}
          {strikeTick > 0 && (
            <svg
              key={`ripples-${strikeTick}`}
              className="dharma-muyu-ripple-overlay"
              viewBox="0 0 560 525"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
              focusable="false"
            >
              <circle cx="105" cy="368" r="24" className="dharma-ripple-glow" />
              <circle cx="105" cy="368" r="28" className="dharma-ripple-ring r1" />
              <circle cx="105" cy="368" r="28" className="dharma-ripple-ring r2" />
            </svg>
          )}
        </span>
      </button>
    </div>
  );
}
