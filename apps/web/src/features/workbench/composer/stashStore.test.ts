import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearThreadFullDraft,
  flushPendingAttachmentDrafts,
  loadThreadAttachments,
  loadThreadTextAndChips,
  saveThreadAttachmentsDebounced,
  saveThreadAttachmentsImmediate,
  saveThreadTextAndChips,
} from './composerDraftStore';
import {
  clearAllThreadStashes,
  clearAllThreadStashesDetailed,
  deleteThreadStashById,
  LEGACY_STASH_PREFIX,
  listThreadStashes,
  MAX_STASH_SLOTS,
  popLatestThreadStash,
  popLatestThreadStashDetailed,
  pushThreadStash,
  pushThreadStashDetailed,
  STASH_STACK_PREFIX,
  swapThreadStashById,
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

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it('performs atomic single-write swapThreadStashById without evicting on a full 20-slot stack or losing drafts under QuotaExceededError', () => {
    const key = 'task:tsk_atomic_swap';
    for (let i = 1; i <= MAX_STASH_SLOTS; i++) {
      pushThreadStash(key, { prompt: `slot-${i}`, chips: [] });
    }
    const before = listThreadStashes(key);
    expect(before).toHaveLength(MAX_STASH_SLOTS);
    const target = before[10]!; // slot-10

    const setItemSpy = vi.spyOn(localStorage, 'setItem');
    const swapped = swapThreadStashById(key, target.id, {
      prompt: '  live unsent draft with leading spaces  ',
      chips: [{ id: 'c_live', kind: 'file', label: 'Composer.tsx', value: 'apps/web/src/features/workbench/Composer.tsx' }],
    });

    // Must execute exactly ONE atomic localStorage.setItem write (never non-atomic take + push)
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(swapped.persisted).toBe(true);
    expect(swapped.degradedToMemory).toBe(false);
    expect(swapped.evicted).toBe(false);
    expect(swapped.restored?.prompt).toBe(target.prompt);
    expect(swapped.stashedCurrent?.prompt).toBe('  live unsent draft with leading spaces  ');
    expect(swapped.items).toHaveLength(MAX_STASH_SLOTS);
    expect(swapped.items[0]?.prompt).toBe('  live unsent draft with leading spaces  ');
    expect(swapped.items.some((it) => it.id === target.id)).toBe(false);

    // Now simulate QuotaExceededError during another atomic swap — neither restored nor unsent draft may be lost!
    setItemSpy.mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const nextTarget = swapped.items[5]!;
    const degradedSwap = swapThreadStashById(key, nextTarget.id, {
      prompt: 'draft saved during quota outage',
      chips: [],
    });
    expect(degradedSwap.persisted).toBe(false);
    expect(degradedSwap.degradedToMemory).toBe(true);
    expect(degradedSwap.restored?.id).toBe(nextTarget.id);
    expect(degradedSwap.stashedCurrent?.prompt).toBe('draft saved during quota outage');
    expect(listThreadStashes(key)[0]?.prompt).toBe('draft saved during quota outage');
    expect(listThreadStashes(key).some((it) => it.id === nextTarget.id)).toBe(false);

    // Self-healing when quota recovers
    setItemSpy.mockRestore();
    const healed = pushThreadStashDetailed(key, { prompt: 'healed after quota recovery', chips: [] });
    expect(healed.persisted).toBe(true);
    expect(healed.degradedToMemory).toBe(false);
    expect(healed.saved).toBe(true);
    const rawOnDisk = JSON.parse(localStorage.getItem(`${STASH_STACK_PREFIX}${key}`) ?? '[]') as Array<{ prompt: string }>;
    expect(rawOnDisk[0]?.prompt).toBe('healed after quota recovery');
    expect(rawOnDisk.some((x) => x.prompt === 'draft saved during quota outage')).toBe(true);
  });

  it('writes empty tombstones when removeItem throws on stash clear/pop/delete and preserves legacy key if migration setItem fails', () => {
    const key = 'task:tsk_tombstone';
    pushThreadStash(key, { prompt: 'persisted before lock', chips: [] });

    const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });

    // Popping the last item when removeItem throws must NOT resurrect the popped stash
    const popped = popLatestThreadStash(key);
    expect(popped?.prompt).toBe('persisted before lock');
    expect(listThreadStashes(key)).toEqual([]);

    // Restore removeItem, push 1 item, then fail removeItem on clearAllThreadStashes
    removeSpy.mockRestore();
    pushThreadStash(key, { prompt: 'to be cleared under lock', chips: [] });
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    clearAllThreadStashes(key);
    expect(listThreadStashes(key)).toEqual([]);

    // Legacy migration under QuotaExceededError must not delete legacy key prematurely while still returning migrated item
    const legacyKey = 'task:tsk_legacy_quota';
    const freshStorage = createMemoryStorage();
    freshStorage.setItem(
      `${LEGACY_STASH_PREFIX}${legacyKey}`,
      JSON.stringify({ prompt: 'precious legacy stash', chips: [], savedAt: 1700000000123 }),
    );
    Object.defineProperty(globalThis, 'localStorage', {
      value: freshStorage,
      configurable: true,
      writable: true,
    });
    vi.spyOn(freshStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const migrated = listThreadStashes(legacyKey);
    expect(migrated).toHaveLength(1);
    expect(migrated[0]?.prompt).toBe('precious legacy stash');
    expect(freshStorage.getItem(`${LEGACY_STASH_PREFIX}${legacyKey}`)).not.toBeNull();
  });

  it('degrades composerDraftStore to WeakMap memory on QuotaExceededError/SecurityError, writes tombstones on removeItem throw, and isolates per Storage instance', () => {
    const key = 'task:tsk_draft_fallback';
    expect(saveThreadTextAndChips(key, 'persisted v1', [])).toBe(true);
    expect(loadThreadTextAndChips(key).prompt).toBe('persisted v1');

    // QuotaExceededError on v2 (e.g. failed send cross-session rollback or huge draft)
    const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const ok = saveThreadTextAndChips(key, 'in-memory v2 rollback draft', [
      { id: 'c1', kind: 'quote', label: 'Quote', value: 'important context' },
    ]);
    expect(ok).toBe(false);
    // Must read latest v2 from memory fallback rather than regressing to stale v1 on disk
    expect(loadThreadTextAndChips(key)).toEqual({
      prompt: 'in-memory v2 rollback draft',
      chips: [{ id: 'c1', kind: 'quote', label: 'Quote', value: 'important context' }],
    });

    // Self-heal once quota recovers
    setSpy.mockRestore();
    expect(saveThreadTextAndChips(key, 'persisted v3 healed', [])).toBe(true);
    expect(loadThreadTextAndChips(key).prompt).toBe('persisted v3 healed');

    // Tombstone when removeItem throws on clearThreadFullDraft — stale v3 on disk must NOT resurrect
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('Storage locked', 'SecurityError');
    });
    clearThreadFullDraft(key);
    expect(loadThreadTextAndChips(key)).toEqual({ prompt: '', chips: [] });

    // Replacing globalThis.localStorage with a fresh Storage instance isolates WeakMap state cleanly
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    expect(loadThreadTextAndChips(key)).toEqual({ prompt: '', chips: [] });

    // Even when localStorage getter itself throws SecurityError, draft store degrades cleanly without throwing
    Object.defineProperty(globalThis, 'localStorage', {
      get() {
        throw new DOMException('Cookies disabled', 'SecurityError');
      },
      configurable: true,
    });
    expect(saveThreadTextAndChips(key, 'sandboxed iframe draft', [])).toBe(false);
    expect(loadThreadTextAndChips(key).prompt).toBe('sandboxed iframe draft');
    clearThreadFullDraft(key);
    expect(loadThreadTextAndChips(key).prompt).toBe('');
  });

  it('does not resurrect popped or deleted legacy cc_stash_v3 entries when setItem throws QuotaExceededError', () => {
    const popKey = 'task:tsk_legacy_pop_quota';
    const popStorage = createMemoryStorage();
    popStorage.setItem(
      `${LEGACY_STASH_PREFIX}${popKey}`,
      JSON.stringify({ prompt: 'legacy single-slot draft', chips: [], savedAt: 1700000000500 }),
    );
    Object.defineProperty(globalThis, 'localStorage', {
      value: popStorage,
      configurable: true,
      writable: true,
    });
    vi.spyOn(popStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const initial = listThreadStashes(popKey);
    expect(initial).toHaveLength(1);
    expect(initial[0]?.prompt).toBe('legacy single-slot draft');

    // Popping the migrated item must empty the stash stack instead of infinitely re-migrating legacyKey
    const popped = popLatestThreadStash(popKey);
    expect(popped?.prompt).toBe('legacy single-slot draft');
    expect(listThreadStashes(popKey)).toEqual([]);

    // Deleting a migrated legacy item under QuotaExceededError (+ removeItem error) must also never resurrect it
    const delKey = 'task:tsk_legacy_del_quota';
    const delStorage = createMemoryStorage();
    delStorage.setItem(
      `${LEGACY_STASH_PREFIX}${delKey}`,
      JSON.stringify({ prompt: 'legacy to delete', chips: [], savedAt: 1700000000600 }),
    );
    Object.defineProperty(globalThis, 'localStorage', {
      value: delStorage,
      configurable: true,
      writable: true,
    });
    vi.spyOn(delStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(delStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    const migratedForDel = listThreadStashes(delKey);
    expect(migratedForDel).toHaveLength(1);
    expect(deleteThreadStashById(delKey, migratedForDel[0]!.id)).toEqual([]);
    expect(listThreadStashes(delKey)).toEqual([]);
  });

  it('does not resurrect already-swapped legacy cc_stash_v3 entries once QuotaExceededError recovers', () => {
    const swapKey = 'task:tsk_legacy_swap_heal';
    const swapStorage = createMemoryStorage();
    swapStorage.setItem(
      `${LEGACY_STASH_PREFIX}${swapKey}`,
      JSON.stringify({ prompt: 'already restored legacy draft', chips: [], savedAt: 1700000000900 }),
    );
    Object.defineProperty(globalThis, 'localStorage', {
      value: swapStorage,
      configurable: true,
      writable: true,
    });
    const swapSetSpy = vi.spyOn(swapStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const migrated = listThreadStashes(swapKey);
    expect(migrated).toHaveLength(1);
    const swapped = swapThreadStashById(swapKey, migrated[0]!.id, {
      prompt: 'replacement draft 1',
      chips: [],
    });
    expect(swapped.restored?.prompt).toBe('already restored legacy draft');
    expect(listThreadStashes(swapKey).map((s) => s.prompt)).toEqual(['replacement draft 1']);

    // Once quota recovers, pushing a new stash must NOT resurrect 'already restored legacy draft' from legacyKey
    swapSetSpy.mockRestore();
    const afterHeal = pushThreadStash(swapKey, { prompt: 'replacement draft 2', chips: [] });
    expect(afterHeal.map((s) => s.prompt)).toEqual(['replacement draft 2', 'replacement draft 1']);
    expect(swapStorage.getItem(`${LEGACY_STASH_PREFIX}${swapKey}`)).toBeNull();
  });

  it('lets the latest attachment snapshot win when IndexedDB opens or reads finish out of order', async () => {
    const key = 'ext:delayed-idb';
    const oldFile = { id: 'a', name: 'a.txt', mimeType: 'text/plain', size: 1, dataBase64: 'QQ==' };
    const newFile = { ...oldFile, dataBase64: 'Qg==' };
    const put = vi.fn();
    const remove = vi.fn();
    const read = { result: [oldFile], onsuccess: vi.fn() };
    const db = {
      close: vi.fn(),
      transaction: () => ({
        objectStore: () => ({ put, delete: remove, get: () => read }),
      }),
    };
    const opens: Array<{ result: typeof db; onsuccess: () => void }> = [];
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: db, onsuccess: vi.fn() };
        opens.push(request);
        return request;
      },
    });
    const loading = loadThreadAttachments(key);
    opens[0].onsuccess();
    await Promise.resolve();
    saveThreadAttachmentsImmediate(key, [oldFile]);
    saveThreadAttachmentsDebounced(key, [newFile]);
    flushPendingAttachmentDrafts();
    opens[2].onsuccess();
    opens[1].onsuccess();
    await Promise.resolve();
    read.onsuccess();
    expect(await loading).toEqual([newFile]);
    expect(put.mock.calls).toEqual([[[newFile], key]]);
    saveThreadAttachmentsImmediate(key, [oldFile]);
    clearThreadFullDraft(key);
    opens[4].onsuccess();
    opens[3].onsuccess();
    await Promise.resolve();
    expect(remove).toHaveBeenCalledWith(key);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await loadThreadAttachments(key)).toEqual([]);
  });

  it('supports fake-timer debounced attachment persistence, immediate flush, and cross-session failed-send rollback under QuotaExceededError', async () => {
    vi.useFakeTimers();
    const keyA = 'task:tsk_rollback_a';
    const keyB = 'task:tsk_active_b';
    clearThreadFullDraft(keyA);
    clearThreadFullDraft(keyB);

    const attA = {
      id: 'att_rollback_1',
      name: 'error-trace.txt',
      mimeType: 'text/plain',
      size: 64,
      dataBase64: 'ZXJyb3IgdHJhY2U=',
    };
    const chipA = {
      id: 'chip_a1',
      kind: 'file' as const,
      label: 'Composer.tsx',
      value: 'apps/web/src/features/workbench/Composer.tsx',
    };

    // Debounced attachment write serves immediate memory snapshot within <400ms fake-timer window
    saveThreadTextAndChips(keyA, '待发送的重要修复方案', [chipA]);
    saveThreadAttachmentsDebounced(keyA, [attA]);
    vi.advanceTimersByTime(200);
    expect((await loadThreadAttachments(keyA)).map((a) => a.id)).toEqual(['att_rollback_1']);
    flushPendingAttachmentDrafts();
    vi.advanceTimersByTime(250);

    // Simulate optimistic clear on submit of Thread A, then user switches to Thread B and types new draft
    clearThreadFullDraft(keyA);
    expect(loadThreadTextAndChips(keyA)).toEqual({ prompt: '', chips: [] });
    expect(await loadThreadAttachments(keyA)).toEqual([]);
    saveThreadTextAndChips(keyB, '会话 B 正在输入的独立草稿', []);

    // Simulate RPC failure on Thread A while localStorage hits QuotaExceededError during background rollback
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    expect(saveThreadTextAndChips(keyA, '待发送的重要修复方案', [chipA])).toBe(false);
    saveThreadAttachmentsImmediate(keyA, [attA]);

    // Thread B remains isolated, and switching back to Thread A restores text, chips, and attachments verbatim
    expect(loadThreadTextAndChips(keyB)).toEqual({
      prompt: '会话 B 正在输入的独立草稿',
      chips: [],
    });
    expect(loadThreadTextAndChips(keyA)).toEqual({
      prompt: '待发送的重要修复方案',
      chips: [chipA],
    });
    expect(await loadThreadAttachments(keyA)).toEqual([attA]);
  });

  it('degrades all stash operations to per-session memory when accessing localStorage throws SecurityError', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      get() {
        throw new DOMException('Storage disabled in sandboxed iframe', 'SecurityError');
      },
      configurable: true,
    });
    const key = 'task:tsk_sandboxed_121';

    const first = pushThreadStashDetailed(key, {
      prompt: '沙盒 iframe 中的保稿',
      chips: [
        { id: 'c_sbx', kind: 'file', label: 'Composer.tsx', value: 'apps/web/src/features/workbench/Composer.tsx' },
      ],
    });
    expect(first.saved).toBe(true);
    expect(first.entry?.prompt).toBe('沙盒 iframe 中的保稿');
    expect(first.persisted).toBe(false);
    expect(first.degradedToMemory).toBe(true);
    expect(listThreadStashes(key)).toHaveLength(1);

    const swapped = swapThreadStashById(key, first.entry!.id, {
      prompt: '互换中的新草稿',
      chips: [],
    });
    expect(swapped.restored?.prompt).toBe('沙盒 iframe 中的保稿');
    expect(swapped.stashedCurrent?.prompt).toBe('互换中的新草稿');
    expect(swapped.degradedToMemory).toBe(true);
    expect(swapped.persisted).toBe(false);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['互换中的新草稿']);

    const popped = popLatestThreadStashDetailed(key);
    expect(popped.entry?.prompt).toBe('互换中的新草稿');
    expect(popped.items).toEqual([]);
    expect(popped.degradedToMemory).toBe(true);
    expect(listThreadStashes(key)).toEqual([]);

    expect(clearAllThreadStashesDetailed(key)).toEqual({ persisted: false, degradedToMemory: true });
  });

  it('retains remaining stash slots when pop/delete degrades under QuotaExceededError and heals without resurrecting cleared drafts', () => {
    const key = 'task:tsk_quota_pending_121';
    pushThreadStash(key, { prompt: '旧稿-1', chips: [] });
    pushThreadStash(key, { prompt: '旧稿-2', chips: [] });
    pushThreadStash(key, { prompt: '最新稿-3', chips: [] });

    const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const popped = popLatestThreadStashDetailed(key);
    expect(popped.entry?.prompt).toBe('最新稿-3');
    expect(popped.persisted).toBe(false);
    expect(popped.degradedToMemory).toBe(true);
    expect(popped.items.map((s) => s.prompt)).toEqual(['旧稿-2', '旧稿-1']);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['旧稿-2', '旧稿-1']);

    const remaining = deleteThreadStashById(key, popped.items[1]!.id);
    expect(remaining.map((s) => s.prompt)).toEqual(['旧稿-2']);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['旧稿-2']);

    // Quota recovery persists the degraded stack and never resurrects popped/deleted entries
    setSpy.mockRestore();
    const healed = pushThreadStashDetailed(key, { prompt: '恢复后新稿-4', chips: [] });
    expect(healed.persisted).toBe(true);
    expect(healed.degradedToMemory).toBe(false);
    expect(healed.items.map((s) => s.prompt)).toEqual(['恢复后新稿-4', '旧稿-2']);
    const rawOnDisk = JSON.parse(
      localStorage.getItem(`${STASH_STACK_PREFIX}${key}`) ?? '[]',
    ) as Array<{ prompt: string }>;
    expect(rawOnDisk.map((s) => s.prompt)).toEqual(['恢复后新稿-4', '旧稿-2']);
  });

  it('guards empty/whitespace drafts, blank thread keys, and missing stash ids from mutating storage', () => {
    const key = 'task:tsk_empty_guards_121';
    expect(listThreadStashes('')).toEqual([]);
    expect(pushThreadStashDetailed('', { prompt: '无会话草稿', chips: [] })).toMatchObject({
      entry: null,
      saved: false,
      items: [],
    });
    expect(pushThreadStashDetailed(key, { prompt: '   \n\t  ', chips: [] })).toMatchObject({
      entry: null,
      saved: false,
      items: [],
      persisted: false,
      degradedToMemory: false,
    });
    expect(localStorage.getItem(`${STASH_STACK_PREFIX}${key}`)).toBeNull();

    const saved = pushThreadStashDetailed(key, { prompt: '唯一有效草稿', chips: [] });
    expect(saved.saved).toBe(true);
    const missing = swapThreadStashById(key, 'st_missing_id', { prompt: '实时草稿', chips: [] });
    expect(missing.restored).toBeNull();
    expect(missing.stashedCurrent).toBeNull();
    expect(missing.items.map((s) => s.prompt)).toEqual(['唯一有效草稿']);
    expect(listThreadStashes(key).map((s) => s.prompt)).toEqual(['唯一有效草稿']);

    const blankSwap = swapThreadStashById(key, saved.entry!.id, { prompt: '   ', chips: [] });
    expect(blankSwap.restored?.prompt).toBe('唯一有效草稿');
    expect(blankSwap.stashedCurrent).toBeNull();
    expect(blankSwap.items).toEqual([]);

    expect(clearAllThreadStashesDetailed('')).toEqual({ persisted: true, degradedToMemory: false });
  });
});
