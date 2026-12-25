import type { ComposerChipItem } from '../../../lib/api';
import { clearThreadDraft as clearLegacyTextDraft, loadThreadDraft as loadLegacyTextDraft } from '../../../lib/ws';
import type { ComposerAttachment } from '../Composer';

const DRAFT_V3_PREFIX = 'cc_draft_v3:';
const IDB_NAME = 'cc-composer';
const IDB_STORE = 'drafts';
const MAX_IDB_BASE64_CHARS = 25 * 1024 * 1024;
const DEBOUNCE_MS = 400;

export interface ThreadTextChipsDraft {
  prompt: string;
  chips: ComposerChipItem[];
}

interface FallbackTextDraftRecord {
  draft: ThreadTextChipsDraft;
  diskSnapshot: string | null;
}

const NO_STORAGE_KEY: object = {};
const READ_ERR_SNAPSHOT = '__cc_draft_read_err__';
const fallbackTextDraftsByStorage = new WeakMap<object, Map<string, FallbackTextDraftRecord>>();

const memoryAttachments = new Map<string, ComposerAttachment[]>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingWritePayloads = new Map<string, ComposerAttachment[]>();
let flushListenersInstalled = false;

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

function getDraftFallbackMap(storageKey: object): Map<string, FallbackTextDraftRecord> {
  let map = fallbackTextDraftsByStorage.get(storageKey);
  if (!map) {
    map = new Map();
    fallbackTextDraftsByStorage.set(storageKey, map);
  }
  return map;
}

function readDraftDiskSnapshot(api: Storage | null, storageKey: string): string | null {
  if (!api) return READ_ERR_SNAPSHOT;
  try {
    return api.getItem(storageKey);
  } catch {
    return READ_ERR_SNAPSHOT;
  }
}

function cloneChips(chips: ReadonlyArray<ComposerChipItem>): ComposerChipItem[] {
  return chips.map((c) => ({ ...c }));
}

function cloneTextChipsDraft(draft: ThreadTextChipsDraft): ThreadTextChipsDraft {
  return {
    prompt: draft.prompt,
    chips: cloneChips(draft.chips),
  };
}

export function flushPendingAttachmentDrafts(): void {
  if (pendingWritePayloads.size === 0) return;
  for (const [key, timer] of debounceTimers.entries()) {
    clearTimeout(timer);
    debounceTimers.delete(key);
  }
  const entries = Array.from(pendingWritePayloads.entries());
  pendingWritePayloads.clear();
  for (const [key, attachments] of entries) {
    void writeAttachmentsToIdb(key, attachments);
  }
}

function ensureFlushListeners(): void {
  if (flushListenersInstalled || typeof window === 'undefined') return;
  flushListenersInstalled = true;
  window.addEventListener('pagehide', flushPendingAttachmentDrafts);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingAttachmentDrafts();
      }
    });
  }
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function totalBase64Length(attachments: ReadonlyArray<ComposerAttachment>): number {
  let total = 0;
  for (const att of attachments) {
    total += att.dataBase64?.length ?? 0;
  }
  return total;
}

export function loadThreadTextAndChips(threadKey: string): ThreadTextChipsDraft {
  if (!threadKey) return { prompt: '', chips: [] };
  const storageKey = `${DRAFT_V3_PREFIX}${threadKey}`;
  const storage = resolveLocalStorage();
  const fallbackMap = getDraftFallbackMap(storage.key);
  const fallback = fallbackMap.get(threadKey);
  if (fallback !== undefined) {
    if (readDraftDiskSnapshot(storage.api, storageKey) === fallback.diskSnapshot) {
      return cloneTextChipsDraft(fallback.draft);
    }
    fallbackMap.delete(threadKey);
  }
  try {
    const raw = storage.api ? storage.api.getItem(storageKey) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ThreadTextChipsDraft>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
          chips: Array.isArray(parsed.chips) ? cloneChips(parsed.chips) : [],
        };
      }
    }
  } catch {
    // fall through to legacy text draft
  }
  return {
    prompt: loadLegacyTextDraft(threadKey),
    chips: [],
  };
}

export function saveThreadTextAndChips(
  threadKey: string,
  prompt: string,
  chips: ComposerChipItem[],
): boolean {
  if (!threadKey) return true;
  const storageKey = `${DRAFT_V3_PREFIX}${threadKey}`;
  const storage = resolveLocalStorage();
  const fallbackMap = getDraftFallbackMap(storage.key);
  const safeChips = Array.isArray(chips) ? cloneChips(chips) : [];

  if (!prompt && safeChips.length === 0) {
    if (!storage.api) {
      fallbackMap.set(threadKey, {
        draft: { prompt: '', chips: [] },
        diskSnapshot: READ_ERR_SNAPSHOT,
      });
      return false;
    }
    try {
      storage.api.removeItem(storageKey);
      clearLegacyTextDraft(threadKey);
      fallbackMap.delete(threadKey);
      return true;
    } catch {
      // Tombstone prevents stale localStorage drafts from resurrecting when removeItem throws
      fallbackMap.set(threadKey, {
        draft: { prompt: '', chips: [] },
        diskSnapshot: readDraftDiskSnapshot(storage.api, storageKey),
      });
      return false;
    }
  }

  const nextDraft: ThreadTextChipsDraft = { prompt, chips: safeChips };
  if (!storage.api) {
    fallbackMap.set(threadKey, {
      draft: nextDraft,
      diskSnapshot: READ_ERR_SNAPSHOT,
    });
    return false;
  }
  try {
    storage.api.setItem(storageKey, JSON.stringify(nextDraft));
    fallbackMap.delete(threadKey);
    return true;
  } catch {
    fallbackMap.set(threadKey, {
      draft: nextDraft,
      diskSnapshot: readDraftDiskSnapshot(storage.api, storageKey),
    });
    return false;
  }
}

export function willExceedIdbDraftLimit(attachments: ReadonlyArray<ComposerAttachment>): boolean {
  return totalBase64Length(attachments) > MAX_IDB_BASE64_CHARS;
}

async function writeAttachmentsToIdb(
  threadKey: string,
  attachments: ComposerAttachment[],
): Promise<void> {
  const pruneEmptyMemoryTombstone = () => {
    if (
      attachments.length === 0 &&
      memoryAttachments.get(threadKey)?.length === 0 &&
      !pendingWritePayloads.has(threadKey)
    ) {
      memoryAttachments.delete(threadKey);
    }
  };
  const db = await openDraftDb();
  if (!db) {
    pruneEmptyMemoryTombstone();
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      if (attachments.length === 0 || totalBase64Length(attachments) > MAX_IDB_BASE64_CHARS) {
        // Delete stale persisted record when empty OR exceeding IDB quota (avoids ghost attachments on reload)
        store.delete(threadKey);
      } else {
        store.put(attachments, threadKey);
      }
      tx.oncomplete = () => {
        pruneEmptyMemoryTombstone();
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadThreadAttachments(threadKey: string): Promise<ComposerAttachment[]> {
  if (!threadKey) return [];
  const inMem = memoryAttachments.get(threadKey);
  if (inMem !== undefined) {
    return [...inMem];
  }
  const db = await openDraftDb();
  if (!db) return [];
  return new Promise<ComposerAttachment[]>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(threadKey);
      req.onsuccess = () => {
        const res = Array.isArray(req.result) ? (req.result as ComposerAttachment[]) : [];
        memoryAttachments.set(threadKey, res);
        db.close();
        resolve([...res]);
      };
      req.onerror = () => {
        db.close();
        resolve([]);
      };
    } catch {
      db.close();
      resolve([]);
    }
  });
}

export function saveThreadAttachmentsImmediate(
  threadKey: string,
  attachments: ComposerAttachment[],
): void {
  if (!threadKey) return;
  ensureFlushListeners();
  const existingTimer = debounceTimers.get(threadKey);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    debounceTimers.delete(threadKey);
  }
  pendingWritePayloads.delete(threadKey);
  if (attachments.length === 0) {
    memoryAttachments.delete(threadKey);
  } else {
    memoryAttachments.set(threadKey, [...attachments]);
  }
  void writeAttachmentsToIdb(threadKey, attachments);
}

export function saveThreadAttachmentsDebounced(
  threadKey: string,
  attachments: ComposerAttachment[],
): void {
  if (!threadKey) return;
  ensureFlushListeners();
  if (attachments.length === 0) {
    memoryAttachments.delete(threadKey);
  } else {
    memoryAttachments.set(threadKey, [...attachments]);
  }
  const snapshot = [...attachments];
  pendingWritePayloads.set(threadKey, snapshot);
  const existingTimer = debounceTimers.get(threadKey);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  const timer = setTimeout(() => {
    debounceTimers.delete(threadKey);
    pendingWritePayloads.delete(threadKey);
    void writeAttachmentsToIdb(threadKey, snapshot);
  }, DEBOUNCE_MS);
  debounceTimers.set(threadKey, timer);
}

export function clearThreadFullDraft(threadKey: string): void {
  if (!threadKey) return;
  const existingTimer = debounceTimers.get(threadKey);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    debounceTimers.delete(threadKey);
  }
  pendingWritePayloads.delete(threadKey);
  memoryAttachments.set(threadKey, []);
  saveThreadTextAndChips(threadKey, '', []);
  void writeAttachmentsToIdb(threadKey, []);
}
