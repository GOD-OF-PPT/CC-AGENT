import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearThreadStash,
  getUtf8ByteLength,
  loadThreadStash,
  PASTE_ATTACHMENT_BYTE_THRESHOLD,
  resolveSubmitDispatchMode,
  saveThreadStash,
  shouldConvertPasteToAttachment,
  textToAttachment,
} from './Composer';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

describe('M3 Composer helpers: >=32KiB paste attachment, Cmd+S stash & Queue/Steer dispatch mode', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('converts >=32 KiB UTF-8 pasted text into a .txt attachment while keeping smaller text inline', () => {
    const smallText = 'hello world '.repeat(200);
    expect(getUtf8ByteLength(smallText)).toBeLessThan(PASTE_ATTACHMENT_BYTE_THRESHOLD);
    expect(shouldConvertPasteToAttachment(smallText)).toBe(false);

    // Multi-byte UTF-8 text just above 32 KiB (Chinese char = 3 UTF-8 bytes)
    const bigChineseText = '测试超长日志粘贴'.repeat(1500);
    const bytes = getUtf8ByteLength(bigChineseText);
    expect(bytes).toBeGreaterThanOrEqual(PASTE_ATTACHMENT_BYTE_THRESHOLD);
    expect(shouldConvertPasteToAttachment(bigChineseText)).toBe(true);

    const att = textToAttachment(bigChineseText);
    expect(att.mimeType).toBe('text/plain');
    expect(att.size).toBe(bytes);
    expect(att.name).toMatch(/^pasted-text-\d+\.\dKB\.txt$/);
    expect(att.dataBase64.length).toBeGreaterThan(1000);
    // Verify round-trip UTF-8 decode from base64
    const decoded = Buffer.from(att.dataBase64, 'base64').toString('utf8');
    expect(decoded).toBe(bigChineseText);
  });

  it('round-trips Cmd+S draft stash with prompt and structured chips', () => {
    const key = 'task:tsk_123';
    expect(loadThreadStash(key)).toBeNull();

    saveThreadStash(key, {
      prompt: 'Check diff before deploy',
      chips: [
        { id: 'c1', kind: 'file', label: 'Composer.tsx', value: 'apps/web/src/features/workbench/Composer.tsx' },
        { id: 'c2', kind: 'quote', label: 'Quote', value: 'Ensure zero horizontal overflow' },
      ],
    });

    const loaded = loadThreadStash(key);
    expect(loaded).not.toBeNull();
    expect(loaded?.prompt).toBe('Check diff before deploy');
    expect(loaded?.chips).toHaveLength(2);
    expect(loaded?.chips[0]?.value).toBe('apps/web/src/features/workbench/Composer.tsx');

    clearThreadStash(key);
    expect(loadThreadStash(key)).toBeNull();
  });

  it('resolves running Enter -> queue, running Mod+Enter -> steer, and idle/cross-harness -> auto', () => {
    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: false,
        isModEnter: false,
        pendingCrossHarness: false,
      }),
    ).toBe('auto');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: false,
      }),
    ).toBe('queue');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
      }),
    ).toBe('steer');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: true,
      }),
    ).toBe('auto');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'new',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
      }),
    ).toBe('auto');

    // Configurable runningEnterMode = 'steer' swaps plain Enter and Mod+Enter cleanly
    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: false,
        pendingCrossHarness: false,
        runningEnterMode: 'steer',
      }),
    ).toBe('steer');

    expect(
      resolveSubmitDispatchMode({
        composerMode: 'task',
        isRunning: true,
        isModEnter: true,
        pendingCrossHarness: false,
        runningEnterMode: 'steer',
      }),
    ).toBe('queue');
  });
});
