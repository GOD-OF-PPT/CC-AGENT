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

function normalizeEntry(raw: unknown): ThreadStashEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ThreadStashEntry>;
  if (typeof obj.prompt !== 'string' && !Array.isArray(obj.chips)) return null;
  const prompt = typeof obj.prompt === 'string' ? obj.prompt : '';
  const chips = Array.isArray(obj.chips) ? (obj.chips as ComposerChipItem[]) : [];
  if (!prompt.trim() && chips.length === 0) return null;
  return {
    id:
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id
        : `st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    prompt,
    chips,
    savedAt: typeof obj.savedAt === 'number' && Number.isFinite(obj.savedAt) ? obj.savedAt : Date.now(),
  };
}

function writeStack(threadKey: string, items: ThreadStashEntry[]): boolean {
  try {
    if (items.length === 0) {
      localStorage.removeItem(`${STASH_STACK_PREFIX}${threadKey}`);
    } else {
      localStorage.setItem(
        `${STASH_STACK_PREFIX}${threadKey}`,
        JSON.stringify(items.slice(0, MAX_STASH_SLOTS)),
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists all stashed drafts for a thread (newest first).
 * Automatically migrates legacy single-slot `cc_stash_v3:<threadKey>` entries once.
 */
export function listThreadStashes(threadKey: string): ThreadStashEntry[] {
  if (!threadKey) return [];
  let stack: ThreadStashEntry[] = [];
  try {
    const rawStack = localStorage.getItem(`${STASH_STACK_PREFIX}${threadKey}`);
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

  // Seamless migration from single-slot v3 key
  try {
    const rawLegacy = localStorage.getItem(`${LEGACY_STASH_PREFIX}${threadKey}`);
    if (rawLegacy) {
      const parsedLegacy = normalizeEntry(JSON.parse(rawLegacy));
      localStorage.removeItem(`${LEGACY_STASH_PREFIX}${threadKey}`);
      if (parsedLegacy) {
        const duplicate = stack.some(
          (item) =>
            item.prompt === parsedLegacy.prompt &&
            item.chips.length === parsedLegacy.chips.length &&
            item.savedAt === parsedLegacy.savedAt,
        );
        if (!duplicate) {
          stack = [parsedLegacy, ...stack].slice(0, MAX_STASH_SLOTS);
          writeStack(threadKey, stack);
        }
      }
    }
  } catch {
    // ignore malformed legacy payload
  }

  return stack;
}

export function pushThreadStashDetailed(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): { items: ThreadStashEntry[]; evicted: boolean; persisted: boolean } {
  if (!threadKey) return { items: [], evicted: false, persisted: false };
  const existing = listThreadStashes(threadKey);
  const entry: ThreadStashEntry = {
    id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    prompt: payload.prompt,
    chips: payload.chips,
    savedAt: Date.now(),
  };
  const evicted = existing.length >= MAX_STASH_SLOTS;
  const next = [entry, ...existing].slice(0, MAX_STASH_SLOTS);
  const persisted = writeStack(threadKey, next);
  return { items: next, evicted, persisted };
}

export function pushThreadStash(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): ThreadStashEntry[] {
  return pushThreadStashDetailed(threadKey, payload).items;
}

export function popLatestThreadStash(threadKey: string): ThreadStashEntry | null {
  if (!threadKey) return null;
  const existing = listThreadStashes(threadKey);
  if (existing.length === 0) return null;
  const [latest, ...rest] = existing;
  writeStack(threadKey, rest);
  return latest ?? null;
}

export function takeThreadStashById(threadKey: string, id: string): ThreadStashEntry | null {
  if (!threadKey || !id) return null;
  const existing = listThreadStashes(threadKey);
  const hit = existing.find((item) => item.id === id) ?? null;
  if (!hit) return null;
  writeStack(
    threadKey,
    existing.filter((item) => item.id !== id),
  );
  return hit;
}

export function deleteThreadStashById(threadKey: string, id: string): ThreadStashEntry[] {
  if (!threadKey) return [];
  const existing = listThreadStashes(threadKey);
  const next = existing.filter((item) => item.id !== id);
  writeStack(threadKey, next);
  return next;
}

export function clearAllThreadStashes(threadKey: string): void {
  if (!threadKey) return;
  try {
    localStorage.removeItem(`${STASH_STACK_PREFIX}${threadKey}`);
    localStorage.removeItem(`${LEGACY_STASH_PREFIX}${threadKey}`);
  } catch {
    // ignore
  }
}
