import { getDiamondSutraChapterAudio } from './diamondSutraAudioManifest';

export type DharmaVoiceId = 'wenrou' | 'yunyang' | 'yunxi' | 'xiaoxiao';
export type DharmaChantTempo = 'normal' | 'serene';
export type DharmaVoiceEngineState = 'idle' | 'studio' | 'neural' | 'web_speech' | 'blocked' | 'unavailable';

export interface DharmaVoiceOption {
  id: DharmaVoiceId;
  label: string;
  subtitle: string;
  mode: 'studio_chapter' | 'neural_clause';
}

export const DHARMA_VOICE_OPTIONS: readonly DharmaVoiceOption[] = [
  { id: 'wenrou', label: '温柔学姐', subtitle: 'MiniMax 精诵 · 女声正音', mode: 'studio_chapter' },
  { id: 'yunyang', label: '云扬', subtitle: '沉稳禅诵男声', mode: 'neural_clause' },
  { id: 'yunxi', label: '云希', subtitle: '清朗沙弥男声', mode: 'neural_clause' },
  { id: 'xiaoxiao', label: '晓晓', subtitle: '温润静心女声', mode: 'neural_clause' },
] as const;

export const DHARMA_VOICE_ENABLED_KEY = 'cc_dharma_voice_enabled';
export const DHARMA_VOICE_ID_KEY = 'cc_dharma_voice_id_v2';

export function normalizeDharmaVoiceId(raw: unknown): DharmaVoiceId {
  if (raw === 'yunyang' || raw === 'yunxi' || raw === 'xiaoxiao' || raw === 'wenrou') return raw;
  return 'wenrou';
}

export function getDharmaVoiceOption(id: DharmaVoiceId): DharmaVoiceOption {
  return DHARMA_VOICE_OPTIONS.find((item) => item.id === id) ?? DHARMA_VOICE_OPTIONS[0]!;
}

export function isStudioChapterVoice(id: DharmaVoiceId): id is 'wenrou' {
  return id === 'wenrou';
}

// 44-byte valid silent PCM WAV for synchronous iOS Safari HTMLAudioElement unlock inside user gestures
const SILENT_UNLOCK_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

const MAX_CLIENT_AUDIO_CACHE = 48;
const NEURAL_COOLDOWN_MS = 45_000;
const STUDIO_COOLDOWN_MS = 30_000;
const PLAYBACK_WATCHDOG_MS = 14_000;
const FETCH_TIMEOUT_MS = 10_000;

export interface ChantSpeakResult {
  engine: DharmaVoiceEngineState;
  completed: boolean;
  cancelled: boolean;
}

export interface StudioChapterPlaybackCallbacks {
  chapterIndex: number;
  startLocalClauseIndex: number;
  tempo: DharmaChantTempo;
  onEngineResolved?: (engine: DharmaVoiceEngineState) => void;
  onClauseEnter: (localClauseIndex: number) => void;
  onChapterEnded: () => void;
  onErrorOrFallback: () => void;
}

function canUseWebSpeech(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    Boolean(window.speechSynthesis) &&
    typeof window.speechSynthesis.speak === 'function' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

function awaitWithSignal<T>(task: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

const PREFERRED_ZH_VOICE_NAMES = [
  'tingting',
  'ting-ting',
  'meijia',
  'sinji',
  'xiaoxiao',
  'yushu',
  'yunyang',
  'yunxi',
  'google 普通话',
  'zh-cn',
];

function selectBestChineseWebSpeechVoice(
  voices: SpeechSynthesisVoice[],
  preferredId: DharmaVoiceId,
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const zhVoices = voices.filter((v) => v.lang?.toLowerCase().startsWith('zh'));
  if (!zhVoices.length) return null;

  const scored = zhVoices.map((v) => {
    const name = `${v.name} ${v.voiceURI}`.toLowerCase();
    const lang = (v.lang || '').toLowerCase();
    let score = 0;
    if (lang.includes('cn') || lang.includes('hans')) score += 20;
    if (name.includes(preferredId)) score += 40;
    for (let i = 0; i < PREFERRED_ZH_VOICE_NAMES.length; i++) {
      if (name.includes(PREFERRED_ZH_VOICE_NAMES[i]!)) {
        score += 18 - i;
        break;
      }
    }
    if (v.localService) score += 3;
    return { voice: v, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.voice ?? null;
}

export function buildDharmaTtsUrl(
  text: string,
  voice: Exclude<DharmaVoiceId, 'wenrou'>,
  tempo: DharmaChantTempo,
): string {
  const params = new URLSearchParams({
    text,
    voice,
    tempo,
  });
  return `/api/dharma/tts?${params.toString()}`;
}

export function resolveClauseIndexAtTime(clauseStarts: readonly number[], currentTimeSec: number): number {
  let idx = 0;
  for (let i = 1; i < clauseStarts.length; i++) {
    if (currentTimeSec + 0.08 >= clauseStarts[i]!) {
      idx = i;
    } else {
      break;
    }
  }
  return idx;
}

/**
 * Unified Diamond Sutra voice engine:
 * 1. Primary (Default `wenrou` · 温柔学姐): Plays the 32 pre-mastered studio MiniMax chapter MP3s
 *    (`/dharma/audio/ch01.v1.mp3` .. `ch32.v1.mp3`) continuously with natural human breathing,
 *    syncing wooden-fish strikes, floating calligraphy & Sutra Scroll highlights to silence-snapped
 *    per-clause timestamps — zero choppy restarts, zero ongoing API cost.
 * 2. Secondary (`yunyang` / `yunxi` / `xiaoxiao`): Cached server neural TTS (`/api/dharma/tts`)
 *    with zero-latency lookahead prefetch.
 * 3. Automatic Fallback: Browser native Web Speech API (`window.speechSynthesis`) if audio fails.
 */
export class DharmaChantVoicePlayer {
  private audioEl: HTMLAudioElement | null = null;
  private unlocked = false;
  private playToken = 0;
  private disposeEpoch = 0;
  private activeAbort: AbortController | null = null;
  private bgAbortControllers = new Set<AbortController>();
  private activeCleanup: (() => void) | null = null;
  private neuralCooldownUntil = 0;
  private studioCooldownUntil = 0;
  private urlCache = new Map<string, string>();
  private inflightFetches = new Map<string, Promise<string | null>>();

  private ensureAudioEl(): HTMLAudioElement | null {
    if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
    if (!this.audioEl) {
      const el = new Audio();
      el.preload = 'auto';
      el.setAttribute('playsinline', 'true');
      this.audioEl = el;
    }
    return this.audioEl;
  }

  /**
   * Call synchronously inside a click/pointer handler so iOS Safari & Chrome unlock audio playback.
   */
  public unlock(): void {
    this.studioCooldownUntil = 0;
    const el = this.ensureAudioEl();
    if (el && !this.unlocked) {
      this.unlocked = true;
      const unlockToken = this.playToken;
      const unlockEpoch = this.disposeEpoch;
      try {
        el.src = SILENT_UNLOCK_WAV_DATA_URI;
        el.volume = 0.01;
        const p = el.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (
              this.playToken === unlockToken &&
              this.disposeEpoch === unlockEpoch &&
              el.src === SILENT_UNLOCK_WAV_DATA_URI
            ) {
              el.pause();
              el.currentTime = 0;
            }
            if (this.disposeEpoch === unlockEpoch && el === this.audioEl) {
              el.volume = 0.94;
            }
          }).catch(() => {
            if (this.disposeEpoch === unlockEpoch && el === this.audioEl) {
              if (this.playToken === unlockToken) {
                this.unlocked = false;
              }
              el.volume = 0.94;
            }
          });
        } else {
          el.volume = 0.94;
        }
      } catch {
        this.unlocked = false;
        if (this.disposeEpoch === unlockEpoch && el === this.audioEl) {
          el.volume = 0.94;
        }
      }
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.getVoices();
      } catch {
        // ignore
      }
    }
  }

  public setPlaybackTempo(tempo: DharmaChantTempo): void {
    if (!this.audioEl) return;
    const rate = tempo === 'serene' ? 0.9 : 1.0;
    try {
      this.audioEl.playbackRate = rate;
      if ('preservesPitch' in this.audioEl) {
        (this.audioEl as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
      }
    } catch {
      // ignore
    }
  }

  public stop(): void {
    this.playToken += 1;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.activeCleanup) {
      const fn = this.activeCleanup;
      this.activeCleanup = null;
      fn();
    }
    if (this.audioEl) {
      try {
        this.audioEl.pause();
      } catch {
        // ignore
      }
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
  }

  public dispose(): void {
    this.disposeEpoch += 1;
    this.stop();
    for (const ctrl of this.bgAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    this.bgAbortControllers.clear();
    if (this.audioEl) {
      try {
        this.audioEl.pause();
      } catch {
        // ignore
      }
      try {
        this.audioEl.removeAttribute?.('src');
        this.audioEl.load?.();
      } catch {
        // ignore
      }
    }
    for (const objectUrl of this.urlCache.values()) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
    }
    this.urlCache.clear();
    this.inflightFetches.clear();
    this.audioEl = null;
    this.unlocked = false;
    this.neuralCooldownUntil = 0;
    this.studioCooldownUntil = 0;
  }

  private putCachedUrl(key: string, objectUrl: string): void {
    if (this.urlCache.has(key)) {
      this.urlCache.delete(key);
    }
    this.urlCache.set(key, objectUrl);
    while (this.urlCache.size > MAX_CLIENT_AUDIO_CACHE) {
      const oldest = this.urlCache.keys().next().value;
      if (oldest === undefined) break;
      const oldUrl = this.urlCache.get(oldest);
      this.urlCache.delete(oldest);
      if (oldUrl) {
        try {
          URL.revokeObjectURL(oldUrl);
        } catch {
          // ignore
        }
      }
    }
  }

  private async fetchAudioBlobUrl(
    cacheKey: string,
    url: string,
    opts: { signal?: AbortSignal; trackNeuralCooldown?: boolean; trackStudioCooldown?: boolean } = {},
  ): Promise<string | null> {
    if (typeof fetch === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    if (opts.signal?.aborted) {
      return null;
    }
    const cached = this.urlCache.get(cacheKey);
    if (cached) {
      this.putCachedUrl(cacheKey, cached);
      return cached;
    }
    if (opts.trackNeuralCooldown && Date.now() < this.neuralCooldownUntil) {
      return null;
    }
    if (opts.trackStudioCooldown && Date.now() < this.studioCooldownUntil) {
      return null;
    }

    const existing = this.inflightFetches.get(cacheKey);
    if (existing) {
      return awaitWithSignal(existing, opts.signal);
    }

    const epoch = this.disposeEpoch;
    const task = (async (): Promise<string | null> => {
      const timeoutCtrl = new AbortController();
      this.bgAbortControllers.add(timeoutCtrl);
      const timer = window.setTimeout(() => timeoutCtrl.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          signal: timeoutCtrl.signal,
        });
        if (epoch !== this.disposeEpoch) {
          return null;
        }
        if (!res.ok) {
          if (opts.trackNeuralCooldown && (res.status >= 500 || res.status === 404 || res.status === 429)) {
            this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
          }
          if (opts.trackStudioCooldown) {
            this.studioCooldownUntil = Date.now() + STUDIO_COOLDOWN_MS;
          }
          return null;
        }
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('audio') && !contentType.includes('octet-stream')) {
          if (opts.trackNeuralCooldown) {
            this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
          }
          if (opts.trackStudioCooldown) {
            this.studioCooldownUntil = Date.now() + STUDIO_COOLDOWN_MS;
          }
          return null;
        }
        const blob = await res.blob();
        if (epoch !== this.disposeEpoch || !blob || blob.size < 64) {
          return null;
        }
        const objUrl = URL.createObjectURL(blob);
        if (epoch !== this.disposeEpoch) {
          try {
            URL.revokeObjectURL(objUrl);
          } catch {
            // ignore
          }
          return null;
        }
        this.putCachedUrl(cacheKey, objUrl);
        return objUrl;
      } catch {
        if (epoch === this.disposeEpoch) {
          if (opts.trackNeuralCooldown) {
            this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
          }
          if (opts.trackStudioCooldown) {
            this.studioCooldownUntil = Date.now() + STUDIO_COOLDOWN_MS;
          }
        }
        return null;
      } finally {
        window.clearTimeout(timer);
        this.bgAbortControllers.delete(timeoutCtrl);
      }
    })();

    this.inflightFetches.set(cacheKey, task);
    task.finally(() => {
      if (this.inflightFetches.get(cacheKey) === task) {
        this.inflightFetches.delete(cacheKey);
      }
    });
    return awaitWithSignal(task, opts.signal);
  }

  /**
   * Prefetch a MiniMax studio chapter MP3 in the background for zero-gap chapter transitions.
   */
  public prefetchStudioChapter(chapterIndex: number): void {
    if (Date.now() < this.studioCooldownUntil) return;
    const track = getDiamondSutraChapterAudio(chapterIndex);
    void this.fetchAudioBlobUrl(`studio:ch${track.chapterIndex}`, track.src, {
      trackStudioCooldown: true,
    });
  }

  /**
   * Play a full MiniMax studio chapter MP3 continuously from `startLocalClauseIndex`,
   * firing `onClauseEnter` accurately as playback passes each snapped pause boundary.
   */
  public async playStudioChapter(cb: StudioChapterPlaybackCallbacks): Promise<void> {
    this.stop();
    const token = this.playToken;
    const el = this.ensureAudioEl();
    if (!el) {
      cb.onErrorOrFallback();
      return;
    }

    const track = getDiamondSutraChapterAudio(cb.chapterIndex);
    const nextChapter = (track.chapterIndex % 32) + 1;
    this.prefetchStudioChapter(nextChapter);

    const abort = new AbortController();
    this.activeAbort = abort;

    const blobUrl = await this.fetchAudioBlobUrl(`studio:ch${track.chapterIndex}`, track.src, {
      signal: abort.signal,
      trackStudioCooldown: true,
    });
    if (token !== this.playToken) return;
    this.activeAbort = null;

    if (!blobUrl) {
      cb.onErrorOrFallback();
      return;
    }

    const clampedLocalIdx = Math.min(
      Math.max(0, cb.startLocalClauseIndex),
      Math.max(0, track.clauseStarts.length - 1),
    );
    const startSec = track.clauseStarts[clampedLocalIdx] ?? 0;
    let lastReportedIdx = clampedLocalIdx;
    let pollId: number | null = null;
    let onLoadedMetadata: (() => void) | null = null;
    let cleaned = false;

    const checkProgress = () => {
      if (cleaned || token !== this.playToken) return;
      const curSec = el.currentTime;
      if (!Number.isFinite(curSec)) return;
      const idx = resolveClauseIndexAtTime(track.clauseStarts, curSec);
      if (idx > lastReportedIdx) {
        lastReportedIdx = idx;
        cb.onClauseEnter(idx);
      }
    };

    const onEnded = () => {
      if (cleaned || token !== this.playToken) return;
      cleanup();
      cb.onChapterEnded();
    };

    const onError = () => {
      if (cleaned || token !== this.playToken) return;
      cleanup();
      cb.onErrorOrFallback();
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (pollId !== null) {
        window.clearInterval(pollId);
        pollId = null;
      }
      if (onLoadedMetadata) {
        el.removeEventListener('loadedmetadata', onLoadedMetadata);
        onLoadedMetadata = null;
      }
      el.removeEventListener('timeupdate', checkProgress);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
      if (this.activeCleanup === cleanup) {
        this.activeCleanup = null;
      }
    };

    this.activeCleanup = cleanup;
    el.addEventListener('timeupdate', checkProgress);
    el.addEventListener('ended', onEnded, { once: true });
    el.addEventListener('error', onError, { once: true });

    try {
      el.pause();
      el.src = blobUrl;
      el.volume = 0.94;
      this.setPlaybackTempo(cb.tempo);

      const deferSeekUntilMetadata = () => {
        onLoadedMetadata = () => {
          onLoadedMetadata = null;
          if (!cleaned && token === this.playToken) {
            try {
              el.currentTime = startSec;
            } catch {
              // ignore
            }
          }
        };
        el.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
      };

      const seekToStart = () => {
        if (startSec > 0.05) {
          if (typeof el.readyState === 'number' && el.readyState < 1) {
            deferSeekUntilMetadata();
            return;
          }
          try {
            el.currentTime = startSec;
          } catch {
            // Some browsers require loadedmetadata before seeking
            deferSeekUntilMetadata();
          }
        } else {
          try {
            el.currentTime = 0;
          } catch {
            // ignore
          }
        }
      };

      seekToStart();
      pollId = window.setInterval(checkProgress, 160);
      cb.onEngineResolved?.('studio');

      const playPromise = el.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            this.unlocked = true;
            if (token !== this.playToken) {
              cleanup();
              el.pause();
            }
          })
          .catch((err: unknown) => {
            if (token !== this.playToken) return;
            cleanup();
            const name = err instanceof Error ? err.name : '';
            if (name === 'NotAllowedError') {
              this.unlocked = false;
              cb.onEngineResolved?.('blocked');
            } else {
              cb.onErrorOrFallback();
            }
          });
      }
    } catch {
      cleanup();
      cb.onErrorOrFallback();
    }
  }

  /**
   * Silently prefetch the upcoming clause for server neural TTS voices (`yunyang`/`yunxi`/`xiaoxiao`).
   */
  public prefetch(text: string, voice: Exclude<DharmaVoiceId, 'wenrou'>, tempo: DharmaChantTempo): void {
    const clean = text.trim();
    if (!clean || Date.now() < this.neuralCooldownUntil) return;
    void this.fetchAudioBlobUrl(
      `neural:${voice}:${tempo}:${clean}`,
      buildDharmaTtsUrl(clean, voice, tempo),
      { trackNeuralCooldown: true },
    );
  }

  private playAudioObjectUrl(objectUrl: string, token: number): Promise<ChantSpeakResult> {
    const el = this.ensureAudioEl();
    if (!el) {
      return Promise.resolve({ engine: 'idle', completed: false, cancelled: false });
    }
    return new Promise<ChantSpeakResult>((resolve) => {
      let settled = false;
      const finish = (res: ChantSpeakResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const onEnded = () => finish({ engine: 'neural', completed: true, cancelled: false });
      const onError = () => finish({ engine: 'idle', completed: false, cancelled: false });
      const watchdog = window.setTimeout(() => {
        try {
          el.pause();
        } catch {
          // ignore
        }
        finish({ engine: 'neural', completed: true, cancelled: false });
      }, PLAYBACK_WATCHDOG_MS);

      const cleanup = () => {
        window.clearTimeout(watchdog);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('error', onError);
        if (this.activeCleanup === cancelCleanup) {
          this.activeCleanup = null;
        }
      };

      const cancelCleanup = () => {
        finish({ engine: 'neural', completed: false, cancelled: true });
      };

      this.activeCleanup = cancelCleanup;
      el.addEventListener('ended', onEnded, { once: true });
      el.addEventListener('error', onError, { once: true });

      try {
        el.pause();
        el.src = objectUrl;
        el.volume = 0.92;
        el.playbackRate = 1.0;
        el.currentTime = 0;
        const p = el.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            this.unlocked = true;
            if (token !== this.playToken) {
              cancelCleanup();
            }
          }).catch((err: unknown) => {
            if (token !== this.playToken) {
              finish({ engine: 'neural', completed: false, cancelled: true });
              return;
            }
            const name = err instanceof Error ? err.name : '';
            if (name === 'NotAllowedError') {
              this.unlocked = false;
              finish({ engine: 'blocked', completed: false, cancelled: false });
            } else {
              finish({ engine: 'idle', completed: false, cancelled: false });
            }
          });
        }
      } catch {
        finish({ engine: 'idle', completed: false, cancelled: false });
      }
    });
  }

  private playViaWebSpeech(
    text: string,
    voice: DharmaVoiceId,
    tempo: DharmaChantTempo,
    token: number,
  ): Promise<ChantSpeakResult> {
    if (!canUseWebSpeech()) {
      return Promise.resolve({ engine: 'unavailable', completed: false, cancelled: false });
    }

    return new Promise<ChantSpeakResult>((resolve) => {
      let settled = false;
      const finish = (res: ChantSpeakResult) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(watchdog);
        if (this.activeCleanup === cancelCleanup) {
          this.activeCleanup = null;
        }
        resolve(res);
      };

      const cancelCleanup = () => {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
        finish({ engine: 'web_speech', completed: false, cancelled: true });
      };

      const watchdog = window.setTimeout(() => {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
        finish({ engine: 'web_speech', completed: true, cancelled: false });
      }, PLAYBACK_WATCHDOG_MS);

      this.activeCleanup = cancelCleanup;

      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'zh-CN';
        utterance.rate = tempo === 'serene' ? 0.78 : 0.88;
        utterance.pitch = voice === 'xiaoxiao' || voice === 'wenrou' ? 0.96 : 0.9;
        utterance.volume = 0.92;
        const chosen = selectBestChineseWebSpeechVoice(window.speechSynthesis.getVoices(), voice);
        if (chosen) {
          utterance.voice = chosen;
        }
        utterance.onend = () => {
          if (token !== this.playToken) {
            finish({ engine: 'web_speech', completed: false, cancelled: true });
          } else {
            finish({ engine: 'web_speech', completed: true, cancelled: false });
          }
        };
        utterance.onerror = (ev) => {
          const errCode = (ev as SpeechSynthesisErrorEvent | undefined)?.error;
          if (errCode === 'canceled' || errCode === 'interrupted' || token !== this.playToken) {
            finish({ engine: 'web_speech', completed: false, cancelled: true });
          } else if (errCode === 'not-allowed') {
            finish({ engine: 'blocked', completed: false, cancelled: false });
          } else {
            finish({ engine: 'web_speech', completed: false, cancelled: false });
          }
        };
        window.speechSynthesis.speak(utterance);
      } catch {
        finish({ engine: 'idle', completed: false, cancelled: false });
      }
    });
  }

  /**
   * Speak one Diamond Sutra clause using cached server neural TTS (`yunyang`/`yunxi`/`xiaoxiao`),
   * falling back automatically to browser Web Speech if neural TTS is unavailable.
   */
  public async speak(
    text: string,
    voice: DharmaVoiceId,
    tempo: DharmaChantTempo,
    onEngineResolved?: (engine: DharmaVoiceEngineState) => void,
  ): Promise<ChantSpeakResult> {
    this.stop();
    const token = this.playToken;
    const clean = text.trim();
    if (!clean) {
      return { engine: 'idle', completed: true, cancelled: false };
    }

    const abort = new AbortController();
    this.activeAbort = abort;

    const serverVoice: Exclude<DharmaVoiceId, 'wenrou'> = voice === 'wenrou' ? 'xiaoxiao' : voice;
    const neuralUrl = await this.fetchAudioBlobUrl(
      `neural:${serverVoice}:${tempo}:${clean}`,
      buildDharmaTtsUrl(clean, serverVoice, tempo),
      { signal: abort.signal, trackNeuralCooldown: true },
    );
    if (token !== this.playToken) {
      return { engine: 'idle', completed: false, cancelled: true };
    }
    this.activeAbort = null;

    if (neuralUrl) {
      onEngineResolved?.('neural');
      const res = await this.playAudioObjectUrl(neuralUrl, token);
      if (res.cancelled || res.completed || res.engine === 'blocked') {
        if (res.engine === 'blocked') onEngineResolved?.('blocked');
        return res;
      }
    }

    // Seamless automatic fallback to browser Web Speech API
    if (token !== this.playToken) {
      return { engine: 'idle', completed: false, cancelled: true };
    }
    if (!canUseWebSpeech()) {
      onEngineResolved?.('unavailable');
      return { engine: 'unavailable', completed: false, cancelled: false };
    }
    onEngineResolved?.('web_speech');
    const wsRes = await this.playViaWebSpeech(clean, voice, tempo, token);
    if (wsRes.cancelled) return wsRes;
    if (wsRes.engine === 'blocked') {
      onEngineResolved?.('blocked');
      return wsRes;
    }
    if (!wsRes.completed) {
      onEngineResolved?.('unavailable');
      return { engine: 'unavailable', completed: false, cancelled: false };
    }
    return wsRes;
  }
}
