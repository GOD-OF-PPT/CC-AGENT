export type DharmaVoiceId = 'yunyang' | 'yunxi' | 'xiaoxiao';
export type DharmaChantTempo = 'normal' | 'serene';
export type DharmaVoiceEngineState = 'idle' | 'neural' | 'web_speech' | 'blocked';

export interface DharmaVoiceOption {
  id: DharmaVoiceId;
  label: string;
  subtitle: string;
}

export const DHARMA_VOICE_OPTIONS: readonly DharmaVoiceOption[] = [
  { id: 'yunyang', label: '云扬', subtitle: '沉稳禅诵' },
  { id: 'yunxi', label: '云希', subtitle: '清朗沙弥' },
  { id: 'xiaoxiao', label: '晓晓', subtitle: '温润静心' },
] as const;

export const DHARMA_VOICE_ENABLED_KEY = 'cc_dharma_voice_enabled';
export const DHARMA_VOICE_ID_KEY = 'cc_dharma_voice_id';

export function normalizeDharmaVoiceId(raw: unknown): DharmaVoiceId {
  if (raw === 'yunxi' || raw === 'xiaoxiao') return raw;
  return 'yunyang';
}

export function getDharmaVoiceOption(id: DharmaVoiceId): DharmaVoiceOption {
  return DHARMA_VOICE_OPTIONS.find((item) => item.id === id) ?? DHARMA_VOICE_OPTIONS[0]!;
}

// 44-byte valid silent PCM WAV for synchronous iOS Safari HTMLAudioElement unlock inside user gestures
const SILENT_UNLOCK_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

const MAX_CLIENT_AUDIO_CACHE = 48;
const NEURAL_COOLDOWN_MS = 45_000;
const PLAYBACK_WATCHDOG_MS = 14_000;
const FETCH_TIMEOUT_MS = 8_500;

export interface ChantSpeakResult {
  engine: DharmaVoiceEngineState;
  completed: boolean;
  cancelled: boolean;
}

const PREFERRED_ZH_VOICE_NAMES = [
  'yunyang',
  'yunxi',
  'xiaoxiao',
  'tingting',
  'ting-ting',
  'yushu',
  'meijia',
  'sinji',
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
  voice: DharmaVoiceId,
  tempo: DharmaChantTempo,
): string {
  const params = new URLSearchParams({
    text,
    voice,
    tempo,
  });
  return `/api/dharma/tts?${params.toString()}`;
}

/**
 * Co-paced Diamond Sutra voice engine:
 * 1. Primary: Server-synthesized cached Neural TTS (`/api/dharma/tts`) played through
 *    a single gesture-unlocked HTMLAudioElement (reliable on iPhone Safari + Desktop) with
 *    zero-latency next-clause prefetch & bounded Blob URL LRU cache.
 * 2. Automatic Fallback: Browser native Web Speech API (`window.speechSynthesis`) when
 *    neural TTS is unavailable, offline, or returns 503.
 */
export class DharmaChantVoicePlayer {
  private audioEl: HTMLAudioElement | null = null;
  private unlocked = false;
  private playToken = 0;
  private activeAbort: AbortController | null = null;
  private activeCleanup: (() => void) | null = null;
  private neuralCooldownUntil = 0;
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
    const el = this.ensureAudioEl();
    if (el && !this.unlocked) {
      this.unlocked = true;
      try {
        el.src = SILENT_UNLOCK_WAV_DATA_URI;
        el.volume = 0.01;
        const p = el.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            el.pause();
            el.currentTime = 0;
            el.volume = 0.92;
          }).catch(() => {
            this.unlocked = false;
            el.volume = 0.92;
          });
        } else {
          el.volume = 0.92;
        }
      } catch {
        this.unlocked = false;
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
        this.audioEl.currentTime = 0;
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
    this.stop();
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
  }

  private cacheKey(text: string, voice: DharmaVoiceId, tempo: DharmaChantTempo): string {
    return `${voice}:${tempo}:${text}`;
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

  private isNeuralCoolingDown(): boolean {
    return Date.now() < this.neuralCooldownUntil;
  }

  private async fetchNeuralObjectUrl(
    text: string,
    voice: DharmaVoiceId,
    tempo: DharmaChantTempo,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (typeof fetch === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    const clean = text.trim();
    if (!clean) return null;
    const key = this.cacheKey(clean, voice, tempo);
    const cached = this.urlCache.get(key);
    if (cached) {
      this.putCachedUrl(key, cached);
      return cached;
    }
    if (this.isNeuralCoolingDown()) return null;

    const existing = this.inflightFetches.get(key);
    if (existing) return existing;

    const task = (async (): Promise<string | null> => {
      const timeoutCtrl = new AbortController();
      const timer = window.setTimeout(() => timeoutCtrl.abort(), FETCH_TIMEOUT_MS);
      const onOuterAbort = () => timeoutCtrl.abort();
      signal?.addEventListener('abort', onOuterAbort, { once: true });
      try {
        const res = await fetch(buildDharmaTtsUrl(clean, voice, tempo), {
          method: 'GET',
          credentials: 'include',
          signal: timeoutCtrl.signal,
        });
        if (!res.ok) {
          if (res.status >= 500 || res.status === 404 || res.status === 429) {
            this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
          }
          return null;
        }
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('audio')) {
          this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
          return null;
        }
        const blob = await res.blob();
        if (!blob || blob.size < 64) {
          return null;
        }
        const objUrl = URL.createObjectURL(blob);
        this.putCachedUrl(key, objUrl);
        return objUrl;
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError' && signal?.aborted)) {
          this.neuralCooldownUntil = Date.now() + NEURAL_COOLDOWN_MS;
        }
        return null;
      } finally {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onOuterAbort);
      }
    })();

    this.inflightFetches.set(key, task);
    task.finally(() => {
      if (this.inflightFetches.get(key) === task) {
        this.inflightFetches.delete(key);
      }
    });
    return task;
  }

  /**
   * Silently prefetch the upcoming clause while the current clause is playing for zero-gap cadence.
   */
  public prefetch(text: string, voice: DharmaVoiceId, tempo: DharmaChantTempo): void {
    if (this.isNeuralCoolingDown()) return;
    void this.fetchNeuralObjectUrl(text, voice, tempo);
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
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance === 'undefined'
    ) {
      return Promise.resolve({ engine: 'idle', completed: false, cancelled: false });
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
        utterance.rate = tempo === 'serene' ? 0.76 : 0.86;
        utterance.pitch = voice === 'xiaoxiao' ? 0.96 : 0.9;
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
   * Speak one Diamond Sutra clause using cached server neural TTS, falling back
   * automatically to browser Web Speech if neural TTS is unavailable.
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

    // 1. Try cached/live server neural TTS first
    const neuralUrl = await this.fetchNeuralObjectUrl(clean, voice, tempo, abort.signal);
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

    // 2. Seamless automatic fallback to browser Web Speech API
    if (token !== this.playToken) {
      return { engine: 'idle', completed: false, cancelled: true };
    }
    onEngineResolved?.('web_speech');
    const wsRes = await this.playViaWebSpeech(clean, voice, tempo, token);
    if (wsRes.engine === 'blocked') onEngineResolved?.('blocked');
    return wsRes;
  }
}
