import type { ComposerChipItem, TaskTurnIndexItem } from '../../../lib/api';

export const PROMPT_HISTORY_STORAGE_KEY = 'cc_prompt_history_v1';
export const PROMPT_HISTORY_MAX_ITEMS = 200;

export interface PromptHistoryEntry {
  threadKey: string;
  prompt: string;
  chips: ComposerChipItem[];
  at: number;
}

const hydratedServerHistoryByThread = new Map<string, PromptHistoryEntry[]>();

function cleanHydratedPromptText(raw: string): string {
  return raw
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, ' ')
    .replace(/<\/?image\b[^>]*>/gi, ' ')
    .trim();
}

/**
 * Hydrates in-memory per-thread prompt history from authoritative server `turnIndex`
 * (or external preview user turns) so `↑` / `↓` and `Esc×2` recall all historical questions
 * across devices and long sessions even when `localStorage` was evicted or cleared.
 */
export function hydrateThreadPromptHistory(
  threadKey: string,
  turns: ReadonlyArray<Pick<TaskTurnIndexItem, 'text' | 'timestamp'>> | null | undefined,
): void {
  if (!threadKey) return;
  if (!turns || turns.length === 0) {
    hydratedServerHistoryByThread.delete(threadKey);
    return;
  }
  const list: PromptHistoryEntry[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const cleaned = cleanHydratedPromptText(t.text ?? '');
    if (!cleaned) continue;
    const parsedTs = t.timestamp ? Date.parse(t.timestamp) : Number.NaN;
    const at = Number.isFinite(parsedTs) ? parsedTs : i + 1;
    const prev = list[list.length - 1];
    if (prev && prev.prompt === cleaned) {
      prev.at = at;
      continue;
    }
    list.push({
      threadKey,
      prompt: cleaned,
      chips: [],
      at,
    });
  }
  hydratedServerHistoryByThread.set(threadKey, list.slice(-PROMPT_HISTORY_MAX_ITEMS));
}

export function clearHydratedThreadPromptHistory(): void {
  hydratedServerHistoryByThread.clear();
}

export function loadPromptHistory(): PromptHistoryEntry[] {
  try {
    const raw = localStorage.getItem(PROMPT_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PromptHistoryEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as PromptHistoryEntry).threadKey === 'string' &&
          typeof (item as PromptHistoryEntry).prompt === 'string',
      )
      .map((item) => ({
        threadKey: item.threadKey,
        prompt: item.prompt,
        chips: Array.isArray(item.chips) ? item.chips : [],
        at: typeof item.at === 'number' ? item.at : Date.now(),
      }))
      .slice(-PROMPT_HISTORY_MAX_ITEMS);
  } catch {
    return [];
  }
}

export function recordPromptHistory(entry: {
  threadKey: string;
  prompt: string;
  chips?: ComposerChipItem[];
}): PromptHistoryEntry[] {
  const prompt = entry.prompt.trim();
  const chips = Array.isArray(entry.chips) ? entry.chips : [];
  if (!prompt && chips.length === 0) {
    return loadPromptHistory();
  }
  const existing = loadPromptHistory();
  const last = existing[existing.length - 1];
  const isDuplicateOfLast =
    last &&
    last.threadKey === entry.threadKey &&
    last.prompt === prompt &&
    JSON.stringify(last.chips) === JSON.stringify(chips);

  const next = isDuplicateOfLast
    ? [...existing.slice(0, -1), { ...last, at: Date.now() }]
    : [
        ...existing,
        {
          threadKey: entry.threadKey,
          prompt,
          chips,
          at: Date.now(),
        },
      ].slice(-PROMPT_HISTORY_MAX_ITEMS);

  try {
    localStorage.setItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

/**
 * Returns chronological prompt history entries (oldest first, newest last).
 * Prefers entries for `threadKey`; falls back to global history (stripping repo-specific
 * file/diff chips from foreign threads so they never silently leak into another repo).
 */
export function getHistoryForThread(
  threadKey: string,
  allEntries: PromptHistoryEntry[] = loadPromptHistory(),
): PromptHistoryEntry[] {
  const localForThread = allEntries.filter((e) => e.threadKey === threadKey);
  const serverForThread = hydratedServerHistoryByThread.get(threadKey) ?? [];
  if (serverForThread.length > 0 || localForThread.length > 0) {
    if (serverForThread.length === 0) return localForThread;
    if (localForThread.length === 0) return serverForThread;
    const merged: PromptHistoryEntry[] = [...serverForThread];
    const serverPrompts = new Set(serverForThread.map((e) => e.prompt.trim()));
    for (const loc of localForThread) {
      const trimmed = loc.prompt.trim();
      if (trimmed && serverPrompts.has(trimmed) && loc.chips.length === 0) {
        continue;
      }
      const last = merged[merged.length - 1];
      if (
        last &&
        last.prompt.trim() === trimmed &&
        JSON.stringify(last.chips) === JSON.stringify(loc.chips)
      ) {
        continue;
      }
      merged.push(loc);
    }
    return merged.slice(-PROMPT_HISTORY_MAX_ITEMS);
  }
  return allEntries
    .map((e) => ({
      ...e,
      chips: e.chips.filter((c) => c.kind !== 'file' && c.kind !== 'diff_comments'),
    }))
    .filter((e) => e.prompt.trim().length > 0 || e.chips.length > 0);
}

export function stepHistoryIndex(
  currentIndex: number | null,
  direction: 'up' | 'down',
  total: number,
): number | null {
  if (total <= 0) return null;
  if (direction === 'up') {
    if (currentIndex === null) return total - 1;
    return Math.max(0, currentIndex - 1);
  }
  // direction === 'down'
  if (currentIndex === null) return null;
  if (currentIndex >= total - 1) return null;
  return currentIndex + 1;
}
