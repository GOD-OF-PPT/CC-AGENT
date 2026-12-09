import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDharmaTtsRoutes,
  normalizeChantSpeechText,
  type DharmaTtsSynthRequest,
} from '../src/dharma/tts.js';

const FAKE_MP3 = Buffer.concat([Buffer.from('fff364c4001abb55', 'hex'), Buffer.alloc(128, 0x2a)]);

describe('Dharma Cloud Neural TTS service & cache', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempCacheDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-dharma-tts-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('normalizes calligraphy separators to natural Chinese commas', () => {
    expect(normalizeChantSpeechText('如是我闻 · 一时')).toBe('如是我闻，一时');
    expect(normalizeChantSpeechText('  应无所住\u0000而生其心  ')).toBe('应无所住而生其心');
  });

  it('validates parameters, caches in memory and on disk, and coalesces concurrent synthesis', async () => {
    const cacheDir = await makeTempCacheDir();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const synthCalls: DharmaTtsSynthRequest[] = [];
    const synthesizer = vi.fn(async (req: DharmaTtsSynthRequest) => {
      synthCalls.push(req);
      if (synthCalls.length === 1) {
        await gate;
      }
      return FAKE_MP3;
    });

    const app = createDharmaTtsRoutes({ cacheDir, synthesizer });

    // Validation errors -> 400
    const badEmpty = await app.request('/tts?text=');
    expect(badEmpty.status).toBe(400);
    const badVoice = await app.request('/tts?text=如是我闻&voice=unknown');
    expect(badVoice.status).toBe(400);
    const badLong = await app.request(`/tts?text=${encodeURIComponent('佛'.repeat(120))}`);
    expect(badLong.status).toBe(400);

    // Voice list endpoint
    const voicesRes = await app.request('/tts/voices');
    expect(voicesRes.status).toBe(200);
    const voicesJson = (await voicesRes.json()) as { voices: Array<{ id: string }> };
    expect(voicesJson.voices.map((v) => v.id)).toEqual(['yunyang', 'yunxi', 'xiaoxiao']);

    // Concurrent requests coalesce into a single upstream call
    const url = `/tts?text=${encodeURIComponent('如是我闻 · 一时')}&voice=yunxi&tempo=serene`;
    const p1 = app.request(url);
    const p2 = app.request(url);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.headers.get('content-type')).toBe('audio/mpeg');
    expect(r1.headers.get('cache-control')).toContain('immutable');
    expect(synthesizer).toHaveBeenCalledTimes(1);
    expect(synthCalls[0]?.text).toBe('如是我闻，一时');
    expect(synthCalls[0]?.voice.shortName).toBe('zh-CN-YunxiNeural');
    expect(synthCalls[0]?.rate).toBe('-24%');
    expect([r1.headers.get('x-dharma-tts-cache'), r2.headers.get('x-dharma-tts-cache')].sort()).toEqual([
      'coalesced',
      'miss',
    ]);

    // Subsequent call hits in-memory LRU cache immediately
    const r3 = await app.request(url);
    expect(r3.status).toBe(200);
    expect(r3.headers.get('x-dharma-tts-cache')).toBe('hit-mem');
    expect(synthesizer).toHaveBeenCalledTimes(1);

    // Wait briefly for best-effort atomic disk write, then verify fresh instance hits disk cache
    await new Promise((r) => setTimeout(r, 40));
    const synth2 = vi.fn(async () => {
      throw new Error('should not synthesize on disk hit');
    });
    const freshApp = createDharmaTtsRoutes({ cacheDir, synthesizer: synth2 });
    const r4 = await freshApp.request(url);
    expect(r4.status).toBe(200);
    expect(r4.headers.get('x-dharma-tts-cache')).toBe('hit-disk');
    expect(synth2).not.toHaveBeenCalled();
    expect(Buffer.from(await r4.arrayBuffer())).toEqual(FAKE_MP3);
  });

  it('returns 503 with explicit web_speech fallback signal when upstream TTS fails', async () => {
    const cacheDir = await makeTempCacheDir();
    const app = createDharmaTtsRoutes({
      cacheDir,
      synthesizer: async () => {
        throw new Error('403 handshake failed');
      },
    });
    const res = await app.request(`/tts?text=${encodeURIComponent('应无所住而生其心')}&voice=yunyang`);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { fallback: string; error: string };
    expect(body.fallback).toBe('web_speech');
  });
});
