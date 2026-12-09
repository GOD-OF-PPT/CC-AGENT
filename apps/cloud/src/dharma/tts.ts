import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EdgeTTS } from '@andresaya/edge-tts';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';

export type DharmaVoiceKey = 'yunyang' | 'yunxi' | 'xiaoxiao';
export type DharmaTempoKey = 'normal' | 'serene';

export interface DharmaVoiceProfile {
  id: DharmaVoiceKey;
  shortName: string;
  label: string;
  subtitle: string;
  pitch: string;
}

export const DHARMA_TTS_VOICES: readonly DharmaVoiceProfile[] = [
  {
    id: 'yunyang',
    shortName: 'zh-CN-YunyangNeural',
    label: '云扬',
    subtitle: '端庄禅诵男声',
    pitch: '-4Hz',
  },
  {
    id: 'yunxi',
    shortName: 'zh-CN-YunxiNeural',
    label: '云希',
    subtitle: '清朗沙弥男声',
    pitch: '-3Hz',
  },
  {
    id: 'xiaoxiao',
    shortName: 'zh-CN-XiaoxiaoNeural',
    label: '晓晓',
    subtitle: '温润静心女声',
    pitch: '-2Hz',
  },
] as const;

const VOICE_MAP: Record<DharmaVoiceKey, DharmaVoiceProfile> = {
  yunyang: DHARMA_TTS_VOICES[0]!,
  yunxi: DHARMA_TTS_VOICES[1]!,
  xiaoxiao: DHARMA_TTS_VOICES[2]!,
};

const TEMPO_RATE_MAP: Record<DharmaTempoKey, string> = {
  normal: '-14%',
  serene: '-24%',
};

const ttsQuerySchema = z.object({
  text: z.string().trim().min(1).max(100),
  voice: z.enum(['yunyang', 'yunxi', 'xiaoxiao']).default('yunyang'),
  tempo: z.enum(['normal', 'serene']).default('normal'),
});

export interface DharmaTtsSynthRequest {
  text: string;
  voice: DharmaVoiceProfile;
  rate: string;
  pitch: string;
}

export type DharmaTtsSynthesizer = (req: DharmaTtsSynthRequest) => Promise<Buffer>;

export interface DharmaTtsRouteOptions {
  /** Override disk cache directory (defaults to DHARMA_TTS_CACHE_DIR or os.tmpdir()/cc-agent-dharma-tts) */
  cacheDir?: string;
  /** Maximum in-memory LRU cached audio clips (default 256, ~3-4 MB) */
  maxMemEntries?: number;
  /** Custom synthesizer implementation (primarily for deterministic tests) */
  synthesizer?: DharmaTtsSynthesizer;
  /** Upstream synthesis timeout in ms (default 8000) */
  timeoutMs?: number;
}

export function normalizeChantSpeechText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s*·\s*/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createDefaultEdgeSynthesizer(timeoutMs = 8000): DharmaTtsSynthesizer {
  return async ({ text, voice, rate, pitch }) => {
    const tts = new EdgeTTS({ timeout: timeoutMs });
    const result = await tts.generate(text, voice.shortName, {
      rate,
      pitch,
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
      timeout: timeoutMs,
    });
    const buf = Buffer.isBuffer(result.audio) ? result.audio : Buffer.from(result.audio);
    if (!buf || buf.byteLength < 64) {
      throw new Error('Neural TTS returned empty audio buffer');
    }
    return buf;
  };
}

export function createDharmaTtsRoutes(options: DharmaTtsRouteOptions = {}): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const cacheDir = path.resolve(
    options.cacheDir ??
      process.env.DHARMA_TTS_CACHE_DIR?.trim() ??
      path.join(os.tmpdir(), 'cc-agent-dharma-tts'),
  );
  const maxMemEntries = Math.max(16, options.maxMemEntries ?? 256);
  const synthesizer = options.synthesizer ?? createDefaultEdgeSynthesizer(options.timeoutMs ?? 8000);

  const memCache = new Map<string, Buffer>();
  const inflight = new Map<string, Promise<Buffer>>();
  let cacheDirReady: Promise<void> | null = null;

  function ensureCacheDir(): Promise<void> {
    if (!cacheDirReady) {
      cacheDirReady = fs.mkdir(cacheDir, { recursive: true }).then(() => undefined);
    }
    return cacheDirReady;
  }

  function setMemCache(key: string, audio: Buffer): void {
    if (memCache.has(key)) {
      memCache.delete(key);
    }
    memCache.set(key, audio);
    while (memCache.size > maxMemEntries) {
      const oldestKey = memCache.keys().next().value;
      if (oldestKey === undefined) break;
      memCache.delete(oldestKey);
    }
  }

  function diskPathForKey(key: string): string {
    return path.join(cacheDir, `${key}.mp3`);
  }

  async function readDiskCache(key: string): Promise<Buffer | null> {
    try {
      const data = await fs.readFile(diskPathForKey(key));
      if (data.byteLength >= 64) return data;
      return null;
    } catch {
      return null;
    }
  }

  async function writeDiskCache(key: string, audio: Buffer): Promise<void> {
    try {
      await ensureCacheDir();
      const target = diskPathForKey(key);
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, audio);
      await fs.rename(tmp, target);
    } catch {
      // Disk caching is best-effort; never fail audio delivery on tmpfs errors
    }
  }

  routes.get('/tts/voices', (c) => {
    return c.json({
      voices: DHARMA_TTS_VOICES.map((v) => ({
        id: v.id,
        label: v.label,
        subtitle: v.subtitle,
      })),
    });
  });

  routes.get('/tts', async (c) => {
    const parsed = ttsQuerySchema.safeParse({
      text: c.req.query('text'),
      voice: c.req.query('voice') ?? 'yunyang',
      tempo: c.req.query('tempo') ?? 'normal',
    });
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid TTS query parameters', details: parsed.error.flatten() },
        400,
      );
    }

    const spokenText = normalizeChantSpeechText(parsed.data.text);
    if (!spokenText) {
      return c.json({ error: 'Empty spoken text' }, 400);
    }

    const voiceProfile = VOICE_MAP[parsed.data.voice];
    const rate = TEMPO_RATE_MAP[parsed.data.tempo];
    const cacheKey = crypto
      .createHash('sha256')
      .update(`v1:${voiceProfile.shortName}:${rate}:${voiceProfile.pitch}:${spokenText}`)
      .digest('hex')
      .slice(0, 32);

    const buildAudioResponse = (audio: Buffer, cacheStatus: string) =>
      new Response(new Uint8Array(audio), {
        status: 200,
        headers: {
          'content-type': 'audio/mpeg',
          'content-length': String(audio.byteLength),
          'cache-control': 'private, max-age=2592000, immutable',
          'x-dharma-tts-cache': cacheStatus,
        },
      });

    // 1. In-memory LRU hit (synchronous, zero I/O)
    const memHit = memCache.get(cacheKey);
    if (memHit) {
      setMemCache(cacheKey, memHit); // refresh recency
      return buildAudioResponse(memHit, 'hit-mem');
    }

    // 2. Coalesced disk-lookup + upstream neural synthesis (zero duplicate I/O & zero detached rejections)
    let pending = inflight.get(cacheKey);
    const wasCoalesced = Boolean(pending);
    let resolvedSource: 'hit-disk' | 'miss' = 'miss';
    if (!pending) {
      pending = (async () => {
        try {
          const diskHit = await readDiskCache(cacheKey);
          if (diskHit) {
            resolvedSource = 'hit-disk';
            setMemCache(cacheKey, diskHit);
            return diskHit;
          }
          const audio = await synthesizer({
            text: spokenText,
            voice: voiceProfile,
            rate,
            pitch: voiceProfile.pitch,
          });
          setMemCache(cacheKey, audio);
          void writeDiskCache(cacheKey, audio);
          return audio;
        } finally {
          if (inflight.get(cacheKey) === pending) {
            inflight.delete(cacheKey);
          }
        }
      })();
      inflight.set(cacheKey, pending);
    }

    try {
      const audio = await pending;
      return buildAudioResponse(audio, wasCoalesced ? 'coalesced' : resolvedSource);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Upstream TTS error';
      return c.json(
        {
          error: 'Neural TTS temporarily unavailable',
          detail: message,
          fallback: 'web_speech',
        },
        503,
        { 'cache-control': 'no-store' },
      );
    }
  });

  return routes;
}
