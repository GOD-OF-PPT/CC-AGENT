import type { ComposerChipItem } from '../../../lib/api';

export const PROMPT_HISTORY_STORAGE_KEY = 'cc_prompt_history_v1';
export const PROMPT_HISTORY_MAX_ITEMS = 200;

export interface PromptHistoryEntry {
  threadKey: string;
  prompt: string;
  chips: ComposerChipItem[];
  at: number;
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
  const threadSpecific = allEntries.filter((e) => e.threadKey === threadKey);
  if (threadSpecific.length > 0) return threadSpecific;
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
