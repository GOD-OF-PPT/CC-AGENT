import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Curated canonical verses from Kumarajiva's Diamond Sutra (《金刚般若波罗蜜经》· 鸠摩罗什译本).
 * Cycles seamlessly upward like sandalwood incense smoke above the wooden fish on every strike.
 */
export const DIAMOND_SUTRA_VERSES: readonly string[] = [
  '凡所有相 · 皆是虚妄',
  '若见诸相非相 · 即见如来',
  '应无所住 · 而生其心',
  '一切有为法 · 如梦幻泡影',
  '如露亦如电 · 应作如是观',
  '过去心不可得 · 现在心不可得 · 未来心不可得',
  '法尚应舍 · 何况非法',
  '无我相 · 无人相 · 无众生相 · 无寿者相',
  '不取于相 · 如如不动',
  '所谓佛法者 · 即非佛法',
  '如来者 · 无所从来 · 亦无所去 · 故名如来',
  '一切贤圣 · 皆以无为法而有差别',
  '信心清净 · 则生实相',
  '是法平等 · 无有高下',
  '若以色见我 · 以音声求我 · 是人行邪道',
  '云何为人演说 · 不取于相 · 如如不动',
  '如来悉知悉见 · 是诸众生得如是无量福德',
  '善护念诸菩萨 · 善付嘱诸菩萨',
] as const;

export const DHARMA_COLLAPSED_KEY = 'cc_dharma_muyu_collapsed';
export const DHARMA_SOUND_KEY = 'cc_dharma_muyu_sound';
const DEFAULT_BEAT_INTERVAL_MS = 3400;
const MANUAL_DEBOUNCE_MS = 200;
const MAX_ACTIVE_VERSES = 3;
const VERSE_LIFETIME_MS = 5400;

interface FloatingVerseParticle {
  id: number;
  text: string;
  swayDir: 'left' | 'right';
}

export interface DharmaWoodenFishWidgetProps {
  /** True when center pane is narrow (e.g. Right Inspector Dock open) so widget lifts cleanly above Composer */
  isCompactPane?: boolean;
  /** Tempo of tranquil auto-strikes in ms (default 3400ms) */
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

    // Warm hollow sandalwood resonance (primary body cavity + brief woody transient)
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
 * Artisan bottom-right Zen novice monk tapping a carved sandalwood wooden fish,
 * emitting cycling Diamond Sutra verses like rising incense smoke.
 */
export function DharmaWoodenFishWidget({
  isCompactPane = false,
  beatIntervalMs = DEFAULT_BEAT_INTERVAL_MS,
}: DharmaWoodenFishWidgetProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => readStoredFlag(DHARMA_COLLAPSED_KEY, false));
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readStoredFlag(DHARMA_SOUND_KEY, false));
  const [strikeTick, setStrikeTick] = useState(0);
  const [floatingVerses, setFloatingVerses] = useState<FloatingVerseParticle[]>([]);

  const verseCursorRef = useRef(0);
  const particleSeqRef = useRef(0);
  const lastManualMsRef = useRef(0);
  const beatTimerRef = useRef<number | null>(null);
  const pruneTimersRef = useRef<Map<number, number>>(new Map());
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const clearBeatTimer = useCallback(() => {
    if (beatTimerRef.current !== null) {
      window.clearTimeout(beatTimerRef.current);
      beatTimerRef.current = null;
    }
  }, []);

  const spawnNextVerse = useCallback((playAudio: boolean) => {
    const idx = verseCursorRef.current % DIAMOND_SUTRA_VERSES.length;
    verseCursorRef.current = (idx + 1) % DIAMOND_SUTRA_VERSES.length;
    const text = DIAMOND_SUTRA_VERSES[idx]!;
    const id = ++particleSeqRef.current;
    const swayDir: 'left' | 'right' = id % 2 === 0 ? 'right' : 'left';

    setStrikeTick((t) => t + 1);
    setFloatingVerses((prev) => [...prev, { id, text, swayDir }].slice(-MAX_ACTIVE_VERSES));

    if (playAudio && soundEnabledRef.current) {
      playSandalwoodFishTone();
    }

    const pruneId = window.setTimeout(() => {
      pruneTimersRef.current.delete(id);
      setFloatingVerses((prev) => prev.filter((item) => item.id !== id));
    }, VERSE_LIFETIME_MS);
    pruneTimersRef.current.set(id, pruneId);
  }, []);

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
      return;
    }

    // Gentle initial verse shortly after mount so user immediately sees serene chanting
    scheduleNextAutoBeat(Math.min(1100, beatIntervalMs));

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
  }, [beatIntervalMs, clearBeatTimer, collapsed, scheduleNextAutoBeat]);

  // Cleanup prune timers on unmount
  useEffect(() => {
    const timers = pruneTimersRef.current;
    return () => {
      for (const tid of timers.values()) {
        window.clearTimeout(tid);
      }
      timers.clear();
    };
  }, []);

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
      {/* Rising Incense-Smoke Diamond Sutra Plume (木鱼上方飘《金刚经》经文) */}
      <div className="dharma-sutra-plume" aria-hidden="true">
        {floatingVerses.map((v) => (
          <span
            key={v.id}
            className={`dharma-sutra-verse sway-${v.swayDir}`}
            data-testid="dharma-sutra-verse"
          >
            {v.text}
          </span>
        ))}
      </div>

      {/* Subtle Hover/Focus Micro-Controls (梵音开关 & 敛收微章) */}
      <div className="dharma-muyu-controls">
        <button
          type="button"
          className={`dharma-muyu-ctrl-btn ${soundEnabled ? 'is-on' : ''}`}
          onClick={handleToggleSound}
          aria-pressed={soundEnabled}
          aria-label={soundEnabled ? '关闭木鱼梵音' : '开启木鱼梵音'}
          title={soundEnabled ? '木鱼梵音：已开启（点击静音）' : '木鱼梵音：已静音（点击开启）'}
        >
          {soundEnabled ? '梵音' : '静音'}
        </button>
        <button
          type="button"
          className="dharma-muyu-ctrl-btn"
          onClick={() => handleToggleCollapsed(true)}
          aria-label="收起木鱼诵经"
          title="收起为「叩鱼诵经」微章"
        >
          敛
        </button>
      </div>

      {/* Interactive Novice Monk + Carved Sandalwood Wooden Fish Stage */}
      <button
        type="button"
        className="dharma-muyu-stage-btn"
        onClick={handleManualStrike}
        aria-label="敲击木鱼诵读金刚经"
        title="点击叩击木鱼 · 诵读《金刚经》"
      >
        <svg
          className="dharma-muyu-svg"
          viewBox="0 0 132 108"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <radialGradient id="dharma-muyu-shadow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#5e411d" stopOpacity="0.22" />
              <stop offset="72%" stopColor="#5e411d" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#5e411d" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="dharma-sandalwood" x1="20" y1="48" x2="60" y2="86" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#9e6734" />
              <stop offset="52%" stopColor="#6e401c" />
              <stop offset="100%" stopColor="#49270f" />
            </linearGradient>
            <linearGradient id="dharma-cushion" x1="18" y1="78" x2="64" y2="94" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#b94736" />
              <stop offset="100%" stopColor="#842c20" />
            </linearGradient>
            <linearGradient id="dharma-robe" x1="76" y1="44" x2="118" y2="92" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#d8bc8e" />
              <stop offset="58%" stopColor="#b5905a" />
              <stop offset="100%" stopColor="#8c6838" />
            </linearGradient>
            <linearGradient id="dharma-skin" x1="82" y1="16" x2="104" y2="48" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#f8e8d2" />
              <stop offset="100%" stopColor="#e5c8a3" />
            </linearGradient>
          </defs>

          {/* Soft Grounding Shadow */}
          <ellipse cx="68" cy="95" rx="54" ry="8" fill="url(#dharma-muyu-shadow)" />

          {/* Dual Golden Dharma Sound-Wave Ripples (re-triggered via key on every strike) */}
          {strikeTick > 0 && (
            <g key={`ripples-${strikeTick}`} className="dharma-muyu-ripples">
              <circle cx="42" cy="54" r="10" className="dharma-ripple-ring r1" />
              <circle cx="42" cy="54" r="10" className="dharma-ripple-ring r2" />
            </g>
          )}

          {/* Left: Embroidered Cinnabar-Gold Cushion (朱金锦垫) */}
          <g className="dharma-muyu-cushion">
            <path
              d="M 16 83 C 16 78, 28 76, 42 76 C 56 76, 67 78, 67 83 C 67 89, 56 92, 42 92 C 28 92, 16 89, 16 83 Z"
              fill="url(#dharma-cushion)"
              stroke="#5c2419"
              strokeWidth="1.15"
            />
            <path
              d="M 21 82 C 30 85.5, 54 85.5, 62 82"
              stroke="#e3bd72"
              strokeWidth="1"
              strokeDasharray="2.5 2.5"
              strokeLinecap="round"
            />
            {/* Tiny golden cushion corner tassels */}
            <circle cx="17" cy="85" r="1.6" fill="#d9ad58" />
            <circle cx="66" cy="85" r="1.6" fill="#d9ad58" />
          </g>

          {/* Left: Sculpted Sandalwood Wooden Fish (紫檀雕花木鱼) */}
          <g
            key={`muyu-${strikeTick}`}
            className={`dharma-muyu-body ${strikeTick > 0 ? 'is-striking' : ''}`}
          >
            <path
              d="M 18 69 C 18 55.5, 29.5 47, 43.5 47 C 55.5 47, 64 54.5, 64 66.5 C 64 75.5, 56.5 81.5, 44.5 81.5 L 31.5 81.5 C 23 81.5, 18 76.5, 18 69 Z"
              fill="url(#dharma-sandalwood)"
              stroke="#3b200d"
              strokeWidth="1.25"
            />
            {/* Warm polished wood crown specular highlight */}
            <path
              d="M 27 54 C 33 50.5, 43 49.5, 51 52.5"
              stroke="#e8c38c"
              strokeWidth="1.2"
              strokeOpacity="0.45"
              strokeLinecap="round"
            />
            {/* Carved acoustic fish-slit & beaded pearl eye (鱼目含珠音槽) */}
            <path
              d="M 20.5 68.5 C 29 68.5, 38 66.8, 46.5 63.2"
              stroke="#2a1507"
              strokeWidth="2.1"
              strokeLinecap="round"
            />
            <circle cx="49.5" cy="61.5" r="2.7" fill="#2a1507" stroke="#c8944a" strokeWidth="0.8" />
            <circle cx="49.5" cy="61.5" r="1" fill="#dfb36a" />
            {/* Carved fish-scale scroll tail motif */}
            <path
              d="M 55 56.5 C 58.5 59, 59 64.5, 56 68.5 C 53.5 71.5, 49.5 72.5, 46.5 71.5"
              stroke="#c9964e"
              strokeWidth="0.95"
              strokeOpacity="0.58"
              strokeLinecap="round"
            />
          </g>

          {/* Right: Woven Meditation Mat (蒲团) */}
          <ellipse
            cx="96"
            cy="88.5"
            rx="27"
            ry="6.5"
            fill="#d9c39a"
            stroke="#785a32"
            strokeWidth="1.1"
          />
          <path
            d="M 75 88.5 C 84 92, 108 92, 117 88.5"
            stroke="#947447"
            strokeWidth="0.8"
            strokeOpacity="0.6"
          />

          {/* Right: Seated Novice Monk Torso & Flowing Robe (青衣小沙弥) */}
          <g className="dharma-monk-body" stroke="#533b20" strokeLinecap="round" strokeLinejoin="round">
            {/* Cross-legged seated silhouette */}
            <path
              d="M 85 48 C 77 52, 72 64, 71 76 C 70 83, 76 88, 86 88.5 L 108 88.5 C 117 88, 121 83, 120 75 C 118 62, 113 52, 104 48 Z"
              fill="url(#dharma-robe)"
              strokeWidth="1.25"
            />
            {/* Clean linen inner collar (交领素襟) */}
            <path
              d="M 88 47.5 L 95 57.5 L 102 47.5"
              fill="#f1e8d6"
              stroke="#533b20"
              strokeWidth="1.1"
            />
            {/* Robe diagonal wrap & sleeve folds */}
            <path d="M 95 57.5 C 91 66, 87 74, 83 84" strokeWidth="1" strokeOpacity="0.72" />
            <path d="M 103 55 C 107 65, 111 74, 113 84" strokeWidth="0.95" strokeOpacity="0.6" />
            <path d="M 76 82 C 88 79, 104 79, 115 83" strokeWidth="1" strokeOpacity="0.68" />
            {/* Left hand resting peacefully with tiny prayer beads (捻珠左手) */}
            <circle cx="98" cy="76.5" r="3.6" fill="url(#dharma-skin)" strokeWidth="1" />
            <path
              d="M 95 79.5 C 93.5 83, 97 86, 100.5 85 C 103.5 84, 103.5 80.5, 101 79"
              stroke="#6c421e"
              strokeWidth="1.35"
              strokeDasharray="1.6 1.8"
            />
          </g>

          {/* Articulated Novice Monk Head (micro-bow synced to strike) */}
          <g
            key={`head-${strikeTick}`}
            className={`dharma-monk-head ${strikeTick > 0 ? 'is-striking' : ''}`}
            stroke="#533b20"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {/* Ear */}
            <path d="M 104.5 31.5 C 108 31.5, 109 35.5, 107.2 38.8 C 106 40.8, 104 40.5, 103.5 39" fill="url(#dharma-skin)" strokeWidth="1.05" />
            {/* Smooth shaved head */}
            <circle cx="94" cy="33" r="14.2" fill="url(#dharma-skin)" strokeWidth="1.25" />
            {/* Gentle top highlight */}
            <path d="M 88 22.8 C 91.5 20.5, 96.5 20.5, 99.5 22.6" stroke="#fff8ec" strokeWidth="1.25" strokeOpacity="0.72" />
            {/* Subtle three ordination dots */}
            <circle cx="88.5" cy="25.8" r="0.7" fill="#8b683e" stroke="none" opacity="0.65" />
            <circle cx="91.2" cy="25" r="0.7" fill="#8b683e" stroke="none" opacity="0.65" />
            <circle cx="93.9" cy="25.5" r="0.7" fill="#8b683e" stroke="none" opacity="0.65" />
            {/* Peaceful closed chanting eyes (微闭诵经双目) */}
            <path d="M 83.2 33.4 C 84.8 35.1, 87.3 35.1, 88.8 33.4" strokeWidth="1.15" />
            <path d="M 92.6 33.6 C 94.2 35.3, 96.7 35.3, 98.2 33.6" strokeWidth="1.15" />
            {/* Warm cheek blush */}
            <ellipse cx="83.6" cy="37.2" rx="2.1" ry="1.1" fill="#d9876c" fillOpacity="0.22" stroke="none" />
            <ellipse cx="97.4" cy="37.2" rx="2.1" ry="1.1" fill="#d9876c" fillOpacity="0.22" stroke="none" />
            {/* Serene chanting smile */}
            <path d="M 88.2 39.2 C 89.8 40.7, 92.2 40.7, 93.6 39.2" strokeWidth="1.05" />
          </g>

          {/* Articulated Right Arm & Sandalwood Mallet (绕肩支点叩击木鱼槌) */}
          <g
            key={`arm-${strikeTick}`}
            className={`dharma-monk-arm ${strikeTick > 0 ? 'is-striking' : ''}`}
            stroke="#533b20"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {/* Bamboo mallet shaft */}
            <line x1="74" y1="64" x2="43.5" y2="54.5" stroke="#7c5228" strokeWidth="2.1" />
            {/* Rounded mallet head striking top of wooden fish */}
            <ellipse
              cx="42.5"
              cy="54"
              rx="4.8"
              ry="4.2"
              fill="#864f23"
              stroke="#3e210d"
              strokeWidth="1.15"
            />
            <circle cx="41.2" cy="52.6" r="1" fill="#e6c085" fillOpacity="0.55" stroke="none" />
            {/* Flowing monk sleeve */}
            <path
              d="M 86 55 C 81 58, 75 61, 71 63.5 C 72 68.5, 76 72, 82 71.5 C 86 69, 89 65, 90 61"
              fill="url(#dharma-robe)"
              strokeWidth="1.15"
            />
            {/* Hand gripping mallet */}
            <circle cx="72.5" cy="64.5" r="3.4" fill="url(#dharma-skin)" strokeWidth="1.05" />
          </g>
        </svg>
      </button>
    </div>
  );
}
