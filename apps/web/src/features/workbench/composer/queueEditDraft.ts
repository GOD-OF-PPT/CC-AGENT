import type { ComposerChipItem, QueueItemContent, ThreadQueueItem } from '../../../lib/api';

export interface QueueEditDraft {
  threadKey: string;
  itemId: string;
  position: number;
  attachmentCount: number;
  baseline: QueueItemContent;
  pendingSave?: QueueItemContent;
  pendingEditorSnapshot?: QueueItemContent;
  suspended?: boolean;
  prompt: string;
  chips: ComposerChipItem[];
  originalSelection: { start: number; end: number; direction: 'forward' | 'backward' | 'none' };
}

const draftsInMemory = new Map<string, QueueEditDraft>();
const storageKey = (threadKey: string) => `cc_queue_edit:${threadKey}`;

export function loadQueueEditDraft(threadKey: string): QueueEditDraft | null {
  const inMemory = draftsInMemory.get(threadKey);
  if (inMemory) return inMemory;
  try {
    const raw = sessionStorage.getItem(storageKey(threadKey));
    const draft: QueueEditDraft | null = raw ? JSON.parse(raw) : null;
    return draft?.threadKey === threadKey && typeof draft.itemId === 'string' &&
      typeof draft.prompt === 'string' && Array.isArray(draft.chips) &&
      draft.baseline && draft.originalSelection
      ? draft
      : null;
  } catch {
    return null;
  }
}

export function persistQueueEditDraft(threadKey: string, draft: QueueEditDraft | null): void {
  if (draft) draftsInMemory.set(threadKey, draft);
  else draftsInMemory.delete(threadKey);

  // Session storage keeps each tab's uncommitted edit separate.
  try {
    if (draft) sessionStorage.setItem(storageKey(threadKey), JSON.stringify(draft));
    else sessionStorage.removeItem(storageKey(threadKey));
  } catch {
    // The draft remains available in this page when session storage is restricted.
  }
}

export function queueItemMatches(item: Pick<ThreadQueueItem, 'prompt' | 'chips'>, content: QueueItemContent): boolean {
  const keys = (chips: ComposerChipItem[]) =>
    chips.map(({ id, kind, label, value, snippet }) => [id, kind, label, value, snippet]);
  return item.prompt === content.prompt &&
    JSON.stringify(keys(item.chips ?? [])) === JSON.stringify(keys(content.chips));
}
