import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, tasksApi } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mockStalledResponseBody() {
  const readBody = vi.fn();
  const fetch = vi.fn(async (_path: string, init: RequestInit) => ({
    ok: true,
    text: () => {
      readBody();
      return new Promise<string>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    },
  }));
  vi.stubGlobal('fetch', fetch);
  return readBody;
}

describe('apiFetch request deadline', () => {
  it('times out a task file read whose response headers arrived but body stalled', async () => {
    vi.useFakeTimers();
    const readBody = mockStalledResponseBody();
    const result = vi.fn();
    void tasksApi.readFile('task-1', 'diagram.png').then(result, result);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(readBody).toHaveBeenCalledOnce();
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ status: 408, isTimeout: true }));
  });

  it('preserves the caller abort after response headers arrive', async () => {
    vi.useFakeTimers();
    const readBody = mockStalledResponseBody();
    const controller = new AbortController();
    const reason = new Error('preview changed');
    const result = vi.fn();
    void apiFetch('/test', { signal: controller.signal }).then(result, result);
    await vi.advanceTimersByTimeAsync(0);
    expect(readBody).toHaveBeenCalledOnce();
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledWith(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps HTTP errors distinct from failed response body reads', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"Artifact missing"}', { status: 404 }))
      .mockResolvedValueOnce({ ok: true, text: async () => { throw new TypeError('connection lost'); } });
    vi.stubGlobal('fetch', fetch);
    await expect(apiFetch('/test')).rejects.toMatchObject({ status: 404, message: 'Artifact missing' });
    await expect(apiFetch('/test')).rejects.toMatchObject({ status: 0, isNetwork: true });
  });
});
