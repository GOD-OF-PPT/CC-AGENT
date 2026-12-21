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

const memoryAttachments = new Map<string, ComposerAttachment[]>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingWritePayloads = new Map<string, ComposerAttachment[]>();
let flushListenersInstalled = false;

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
  try {
    const raw = localStorage.getItem(`${DRAFT_V3_PREFIX}${threadKey}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ThreadTextChipsDraft>;
      return {
        prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
        chips: Array.isArray(parsed.chips) ? parsed.chips : [],
      };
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
  try {
    if (!prompt && chips.length === 0) {
      localStorage.removeItem(`${DRAFT_V3_PREFIX}${threadKey}`);
      clearLegacyTextDraft(threadKey);
      return true;
    }
    localStorage.setItem(
      `${DRAFT_V3_PREFIX}${threadKey}`,
      JSON.stringify({ prompt, chips }),
    );
    return true;
  } catch {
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
  const db = await openDraftDb();
  if (!db) return;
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
  memoryAttachments.delete(threadKey);
  try {
    localStorage.removeItem(`${DRAFT_V3_PREFIX}${threadKey}`);
    clearLegacyTextDraft(threadKey);
  } catch {
    // ignore
  }
  void writeAttachmentsToIdb(threadKey, []);
}
