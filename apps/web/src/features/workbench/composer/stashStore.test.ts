import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAllThreadStashes,
  deleteThreadStashById,
  LEGACY_STASH_PREFIX,
  listThreadStashes,
  MAX_STASH_SLOTS,
  popLatestThreadStash,
  pushThreadStash,
  takeThreadStashById,
} from './stashStore';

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

describe('Phase 3 multi-slot stashStore', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('supports LIFO multi-slot pushing, selective take, individual delete, and max-slot capping', () => {
    const key = 'task:tsk_multi';
    pushThreadStash(key, { prompt: 'first draft', chips: [] });
    pushThreadStash(key, {
      prompt: 'second draft',
      chips: [{ id: 'c1', kind: 'file', label: 'App.tsx', value: 'apps/web/src/App.tsx' }],
    });
    pushThreadStash(key, { prompt: 'third draft', chips: [] });

    const all = listThreadStashes(key);
    expect(all.map((x) => x.prompt)).toEqual(['third draft', 'second draft', 'first draft']);

    const taken = takeThreadStashById(key, all[1]!.id);
    expect(taken?.prompt).toBe('second draft');
    expect(taken?.chips).toHaveLength(1);
    expect(listThreadStashes(key).map((x) => x.prompt)).toEqual(['third draft', 'first draft']);

    const popped = popLatestThreadStash(key);
    expect(popped?.prompt).toBe('third draft');
    expect(listThreadStashes(key).map((x) => x.prompt)).toEqual(['first draft']);

    const remaining = deleteThreadStashById(key, listThreadStashes(key)[0]!.id);
    expect(remaining).toHaveLength(0);

    for (let i = 0; i < MAX_STASH_SLOTS + 5; i++) {
      pushThreadStash(key, { prompt: `draft-${i}`, chips: [] });
    }
    const capped = listThreadStashes(key);
    expect(capped).toHaveLength(MAX_STASH_SLOTS);
    expect(capped[0]?.prompt).toBe(`draft-${MAX_STASH_SLOTS + 4}`);

    clearAllThreadStashes(key);
    expect(listThreadStashes(key)).toHaveLength(0);
  });

  it('migrates legacy single-slot cc_stash_v3 entries seamlessly and cleans up legacy key', () => {
    const key = 'task:tsk_legacy';
    localStorage.setItem(
      `${LEGACY_STASH_PREFIX}${key}`,
      JSON.stringify({
        prompt: 'migrated legacy draft',
        chips: [{ id: 'c1', kind: 'quote', label: 'q', value: 'snippet' }],
        savedAt: 1700000000000,
      }),
    );

    const list = listThreadStashes(key);
    expect(list).toHaveLength(1);
    expect(list[0]?.prompt).toBe('migrated legacy draft');
    expect(list[0]?.chips).toHaveLength(1);
    expect(localStorage.getItem(`${LEGACY_STASH_PREFIX}${key}`)).toBeNull();
  });
});
