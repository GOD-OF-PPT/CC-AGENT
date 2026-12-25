import type { ComposerChipItem } from '../../../lib/api';

export const LEGACY_STASH_PREFIX = 'cc_stash_v3:';
export const STASH_STACK_PREFIX = 'cc_stash_stack_v3:';
export const MAX_STASH_SLOTS = 20;

export interface ThreadStashEntry {
  id: string;
  prompt: string;
  chips: ComposerChipItem[];
  savedAt: number;
}

export interface PushThreadStashResult {
  entry: ThreadStashEntry | null;
  items: ThreadStashEntry[];
  evicted: boolean;
  persisted: boolean;
  degradedToMemory: boolean;
  saved: boolean;
}

export interface SwapThreadStashResult {
  restored: ThreadStashEntry | null;
  stashedCurrent: ThreadStashEntry | null;
  items: ThreadStashEntry[];
  evicted: boolean;
  persisted: boolean;
  degradedToMemory: boolean;
}

interface FallbackStashRecord {
  items: ThreadStashEntry[];
  diskSnapshot: string;
}

const NO_STORAGE_KEY: object = {};
const READ_ERR_SNAPSHOT = '__cc_stash_read_err__';
const fallbackStashesByStorage = new WeakMap<object, Map<string, FallbackStashRecord>>();
let stashIdSeq = 0;

function nextStashId(now = Date.now()): string {
  stashIdSeq = (stashIdSeq + 1) % 1_000_000;
  return `st_${now}_${stashIdSeq.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function cloneEntry(entry: ThreadStashEntry): ThreadStashEntry {
  return {
    id: entry.id,
    prompt: entry.prompt,
    chips: entry.chips.map((c) => ({ ...c })),
    savedAt: entry.savedAt,
  };
}

function cloneStack(items: ReadonlyArray<ThreadStashEntry>): ThreadStashEntry[] {
  return items.map(cloneEntry);
}

function resolveLocalStorage(): { key: object; api: Storage | null } {
  try {
    const storage = typeof localStorage !== 'undefined' ? localStorage : null;
    if (storage && typeof storage === 'object') {
      return { key: storage, api: storage };
    }
  } catch {
    // SecurityError when accessing localStorage getter
  }
  return { key: NO_STORAGE_KEY, api: null };
}

function getStashFallbackMap(storageKey: object): Map<string, FallbackStashRecord> {
  let map = fallbackStashesByStorage.get(storageKey);
  if (!map) {
    map = new Map();
    fallbackStashesByStorage.set(storageKey, map);
  }
  return map;
}

function safeReadRawKey(api: Storage | null, key: string): string {
  if (!api) return READ_ERR_SNAPSHOT;
  try {
    const val = api.getItem(key);
    return val === null ? '__null__' : `v:${val}`;
  } catch {
    return READ_ERR_SNAPSHOT;
  }
}

function readStashDiskSnapshot(api: Storage | null, threadKey: string): string {
  return `${safeReadRawKey(api, `${STASH_STACK_PREFIX}${threadKey}`)}\n${safeReadRawKey(api, `${LEGACY_STASH_PREFIX}${threadKey}`)}`;
}

function normalizeEntry(raw: unknown): ThreadStashEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ThreadStashEntry>;
  if (typeof obj.prompt !== 'string' && !Array.isArray(obj.chips)) return null;
  const prompt = typeof obj.prompt === 'string' ? obj.prompt : '';
  const chips = Array.isArray(obj.chips)
    ? (obj.chips as ComposerChipItem[]).map((c) => ({ ...c }))
    : [];
  if (!prompt.trim() && chips.length === 0) return null;
  const now = Date.now();
  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id : nextStashId(now),
    prompt,
    chips,
    savedAt: typeof obj.savedAt === 'number' && Number.isFinite(obj.savedAt) ? obj.savedAt : now,
  };
}

function writeStack(
  threadKey: string,
  items: ReadonlyArray<ThreadStashEntry>,
): { persisted: boolean; degradedToMemory: boolean } {
  const capped = cloneStack(items.slice(0, MAX_STASH_SLOTS));
  const storage = resolveLocalStorage();
  const fallbackMap = getStashFallbackMap(storage.key);
  const stackKey = `${STASH_STACK_PREFIX}${threadKey}`;
  const legacyKey = `${LEGACY_STASH_PREFIX}${threadKey}`;

  if (!storage.api) {
    fallbackMap.set(threadKey, {
      items: capped,
      diskSnapshot: readStashDiskSnapshot(null, threadKey),
    });
    return { persisted: false, degradedToMemory: true };
  }

  if (capped.length === 0) {
    let removeFailed = false;
    try {
      storage.api.removeItem(stackKey);
    } catch {
      removeFailed = true;
    }
    try {
      storage.api.removeItem(legacyKey);
    } catch {
      removeFailed = true;
    }
    if (removeFailed) {
      fallbackMap.set(threadKey, {
        items: [],
        diskSnapshot: readStashDiskSnapshot(storage.api, threadKey),
      });
      return { persisted: false, degradedToMemory: true };
    }
    fallbackMap.delete(threadKey);
    return { persisted: true, degradedToMemory: false };
  }

  try {
    storage.api.setItem(stackKey, JSON.stringify(capped));
  } catch {
    fallbackMap.set(threadKey, {
      items: capped,
      diskSnapshot: readStashDiskSnapshot(storage.api, threadKey),
    });
    return { persisted: false, degradedToMemory: true };
  }

  try {
    storage.api.removeItem(legacyKey);
  } catch {
    fallbackMap.set(threadKey, {
      items: capped,
      diskSnapshot: readStashDiskSnapshot(storage.api, threadKey),
    });
    return { persisted: false, degradedToMemory: true };
  }

  fallbackMap.delete(threadKey);
  return { persisted: true, degradedToMemory: false };
}

/**
 * Lists all stashed drafts for a thread (newest first).
 * Automatically migrates legacy single-slot `cc_stash_v3:<threadKey>` entries once.
 */
export function listThreadStashes(threadKey: string): ThreadStashEntry[] {
  if (!threadKey) return [];
  const storage = resolveLocalStorage();
  const fallbackMap = getStashFallbackMap(storage.key);
  const fallback = fallbackMap.get(threadKey);
  if (fallback !== undefined) {
    if (readStashDiskSnapshot(storage.api, threadKey) === fallback.diskSnapshot) {
      return cloneStack(fallback.items);
    }
    fallbackMap.delete(threadKey);
  }

  let stack: ThreadStashEntry[] = [];
  try {
    const rawStack = storage.api ? storage.api.getItem(`${STASH_STACK_PREFIX}${threadKey}`) : null;
    if (rawStack) {
      const parsed = JSON.parse(rawStack);
      if (Array.isArray(parsed)) {
        stack = parsed
          .map(normalizeEntry)
          .filter((x): x is ThreadStashEntry => x !== null)
          .slice(0, MAX_STASH_SLOTS);
      }
    }
  } catch {
    stack = [];
  }

  // Seamless migration from single-slot v3 key (remove legacy key only after stack is safely stored)
  try {
    const legacyKey = `${LEGACY_STASH_PREFIX}${threadKey}`;
    const rawLegacy = storage.api ? storage.api.getItem(legacyKey) : null;
    if (rawLegacy && storage.api) {
      const parsedLegacy = normalizeEntry(JSON.parse(rawLegacy));
      if (parsedLegacy) {
        const duplicate = stack.some(
          (item) =>
            item.prompt === parsedLegacy.prompt &&
            item.chips.length === parsedLegacy.chips.length &&
            item.savedAt === parsedLegacy.savedAt,
        );
        if (!duplicate) {
          stack = [parsedLegacy, ...stack].slice(0, MAX_STASH_SLOTS);
        }
        writeStack(threadKey, stack);
      } else {
        try {
          storage.api.removeItem(legacyKey);
        } catch {
          // ignore unremovable empty legacy payload
        }
      }
    }
  } catch {
    // ignore malformed legacy payload
  }

  return cloneStack(stack);
}

export function pushThreadStashDetailed(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): PushThreadStashResult {
  if (!threadKey) {
    return {
      entry: null,
      items: [],
      evicted: false,
      persisted: false,
      degradedToMemory: false,
      saved: false,
    };
  }
  const existing = listThreadStashes(threadKey);
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const chips = Array.isArray(payload.chips) ? payload.chips.map((c) => ({ ...c })) : [];
  if (!prompt.trim() && chips.length === 0) {
    return {
      entry: null,
      items: existing,
      evicted: false,
      persisted: false,
      degradedToMemory: false,
      saved: false,
    };
  }
  const now = Date.now();
  const entry: ThreadStashEntry = {
    id: nextStashId(now),
    prompt,
    chips,
    savedAt: now,
  };
  const evicted = existing.length >= MAX_STASH_SLOTS;
  const next = [entry, ...existing].slice(0, MAX_STASH_SLOTS);
  const writeRes = writeStack(threadKey, next);
  const confirmed = listThreadStashes(threadKey);
  const saved = confirmed.some((item) => item.id === entry.id);
  return {
    entry: saved ? cloneEntry(entry) : null,
    items: confirmed,
    evicted,
    persisted: writeRes.persisted,
    degradedToMemory: writeRes.degradedToMemory,
    saved,
  };
}

export function pushThreadStash(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): ThreadStashEntry[] {
  return pushThreadStashDetailed(threadKey, payload).items;
}

export function popLatestThreadStashDetailed(threadKey: string): {
  entry: ThreadStashEntry | null;
  items: ThreadStashEntry[];
  persisted: boolean;
  degradedToMemory: boolean;
} {
  if (!threadKey) {
    return { entry: null, items: [], persisted: false, degradedToMemory: false };
  }
  const existing = listThreadStashes(threadKey);
  if (existing.length === 0) {
    return { entry: null, items: [], persisted: true, degradedToMemory: false };
  }
  const [latest, ...rest] = existing;
  const writeRes = writeStack(threadKey, rest);
  return {
    entry: latest ? cloneEntry(latest) : null,
    items: listThreadStashes(threadKey),
    persisted: writeRes.persisted,
    degradedToMemory: writeRes.degradedToMemory,
  };
}

export function popLatestThreadStash(threadKey: string): ThreadStashEntry | null {
  return popLatestThreadStashDetailed(threadKey).entry;
}

export function swapThreadStashById(
  threadKey: string,
  id: string,
  currentDraft?: { prompt: string; chips: ComposerChipItem[] } | null,
): SwapThreadStashResult {
  if (!threadKey || !id) {
    return {
      restored: null,
      stashedCurrent: null,
      items: listThreadStashes(threadKey),
      evicted: false,
      persisted: false,
      degradedToMemory: false,
    };
  }
  const existing = listThreadStashes(threadKey);
  const hit = existing.find((item) => item.id === id) ?? null;
  if (!hit) {
    return {
      restored: null,
      stashedCurrent: null,
      items: existing,
      evicted: false,
      persisted: true,
      degradedToMemory: false,
    };
  }
  const remaining = existing.filter((item) => item.id !== id);
  const curPrompt = typeof currentDraft?.prompt === 'string' ? currentDraft.prompt : '';
  const curChips = Array.isArray(currentDraft?.chips)
    ? currentDraft.chips.map((c) => ({ ...c }))
    : [];
  const hasCurrent = Boolean(curPrompt.trim() || curChips.length > 0);

  let stashedCurrent: ThreadStashEntry | null = null;
  let rawNext = remaining;
  if (hasCurrent) {
    const now = Date.now();
    stashedCurrent = {
      id: nextStashId(now),
      prompt: curPrompt,
      chips: curChips,
      savedAt: now,
    };
    rawNext = [stashedCurrent, ...remaining];
  }
  const evicted = rawNext.length > MAX_STASH_SLOTS;
  const next = rawNext.slice(0, MAX_STASH_SLOTS);
  const writeRes = writeStack(threadKey, next);
  const confirmed = listThreadStashes(threadKey);
  return {
    restored: cloneEntry(hit),
    stashedCurrent:
      stashedCurrent && confirmed.some((item) => item.id === stashedCurrent!.id)
        ? cloneEntry(stashedCurrent)
        : null,
    items: confirmed,
    evicted,
    persisted: writeRes.persisted,
    degradedToMemory: writeRes.degradedToMemory,
  };
}

export function takeThreadStashById(threadKey: string, id: string): ThreadStashEntry | null {
  return swapThreadStashById(threadKey, id, null).restored;
}

export function deleteThreadStashById(threadKey: string, id: string): ThreadStashEntry[] {
  if (!threadKey) return [];
  const existing = listThreadStashes(threadKey);
  const next = existing.filter((item) => item.id !== id);
  writeStack(threadKey, next);
  return listThreadStashes(threadKey);
}

export function clearAllThreadStashesDetailed(threadKey: string): {
  persisted: boolean;
  degradedToMemory: boolean;
} {
  if (!threadKey) return { persisted: true, degradedToMemory: false };
  return writeStack(threadKey, []);
}

export function clearAllThreadStashes(threadKey: string): void {
  clearAllThreadStashesDetailed(threadKey);
}
