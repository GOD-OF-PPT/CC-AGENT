import type { TaskDetailResponse, ThreadQueueItem } from '../../../lib/api';

export type TaskDetailEvent = TaskDetailResponse['events'][number];

export interface SendMarkerPayload {
  sentAt: number;
  promptCandidates: string[];
  attachmentNames: string[];
  attachmentCount: number;
  dispatchMode: 'auto' | 'queue' | 'steer';
  baselineLastUserEventId?: string | null;
}

export interface SendMatchCriteria {
  sentAt: number;
  promptCandidates: string[];
  attachmentNames: string[];
  attachmentCount: number;
  baselineUserEventIds?: ReadonlySet<string>;
  baselineLastUserEventId?: string | null;
  baselineQueueIds?: ReadonlySet<string>;
}

const SEND_MARKER_PREFIX = 'cc_send_in_flight:';
const SEND_MARKER_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 15_000;

const ATTACHMENT_FALLBACK_PROMPTS = new Set([
  '',
  '请查看附件图片/文件',
  '（附件消息）',
  '请结合以上引用上下文处理',
]);

/** Tracks threadKeys with a live in-flight submit in the current browser tab. */
const activeInFlightSends = new Set<string>();

export function markSendInFlight(threadKey: string): void {
  if (threadKey) activeInFlightSends.add(threadKey);
}

export function unmarkSendInFlight(threadKey: string): void {
  if (threadKey) activeInFlightSends.delete(threadKey);
}

export function isSendInFlightInTab(threadKey: string): boolean {
  return Boolean(threadKey && activeInFlightSends.has(threadKey));
}

export function resetInFlightSendRegistryForTests(): void {
  activeInFlightSends.clear();
}

export function writeSendMarker(threadKey: string, payload: SendMarkerPayload): void {
  if (!threadKey) return;
  try {
    sessionStorage.setItem(`${SEND_MARKER_PREFIX}${threadKey}`, JSON.stringify(payload));
  } catch {
    // Blocked storage backend still supports in-memory reconciliation.
  }
}

export function clearSendMarker(threadKey: string): void {
  if (!threadKey) return;
  try {
    sessionStorage.removeItem(`${SEND_MARKER_PREFIX}${threadKey}`);
  } catch {
    // Ignore storage removal errors.
  }
}

export function readSendMarker(threadKey: string, now = Date.now()): SendMarkerPayload | null {
  if (!threadKey) return null;
  try {
    const raw = sessionStorage.getItem(`${SEND_MARKER_PREFIX}${threadKey}`);
    if (!raw) return null;
    if (raw === '1') {
      return {
        sentAt: now,
        promptCandidates: [],
        attachmentNames: [],
        attachmentCount: 0,
        dispatchMode: 'auto',
      };
    }
    const parsed = JSON.parse(raw) as Partial<SendMarkerPayload>;
    if (!parsed || typeof parsed !== 'object') return null;
    const sentAt = typeof parsed.sentAt === 'number' && Number.isFinite(parsed.sentAt) ? parsed.sentAt : now;
    if (now - sentAt > SEND_MARKER_TTL_MS) {
      clearSendMarker(threadKey);
      return null;
    }
    return {
      sentAt,
      promptCandidates: Array.isArray(parsed.promptCandidates)
        ? parsed.promptCandidates.filter((v): v is string => typeof v === 'string')
        : [],
      attachmentNames: Array.isArray(parsed.attachmentNames)
        ? parsed.attachmentNames.filter((v): v is string => typeof v === 'string')
        : [],
      attachmentCount: typeof parsed.attachmentCount === 'number' ? Math.max(0, parsed.attachmentCount) : 0,
      dispatchMode:
        parsed.dispatchMode === 'queue' || parsed.dispatchMode === 'steer' ? parsed.dispatchMode : 'auto',
      baselineLastUserEventId:
        typeof parsed.baselineLastUserEventId === 'string' ? parsed.baselineLastUserEventId : null,
    };
  } catch {
    return null;
  }
}

export function buildPromptCandidates(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const val of values) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function isPersistedUserMessageEvent(ev: TaskDetailEvent): boolean {
  if (ev.eventType !== 'message') return false;
  const payload = ev.payload;
  if (!payload || typeof payload !== 'object') return false;
  if (payload.role !== 'user') return false;
  if (payload.systemEvent === true || payload.origin === 'system') return false;
  return true;
}

export function collectBaselineUserEvents(events: TaskDetailEvent[] | undefined): {
  ids: Set<string>;
  lastId: string | null;
} {
  const ids = new Set<string>();
  let lastId: string | null = null;
  if (!Array.isArray(events)) return { ids, lastId };
  for (const ev of events) {
    if (!isPersistedUserMessageEvent(ev)) continue;
    ids.add(ev.id);
    lastId = ev.id;
  }
  return { ids, lastId };
}

function promptMatchesText(evText: string, candidates: string[], attachmentCount: number): boolean {
  const trimmed = evText.trim();
  if (candidates.length === 0) return true;
  if (candidates.includes(trimmed)) return true;
  if (attachmentCount > 0 && candidates.includes('') && ATTACHMENT_FALLBACK_PROMPTS.has(trimmed)) {
    return true;
  }
  // Handles prefixed prompts (e.g. Plan Mode prefix) or stripped slash prefixes.
  return candidates.some((candidate) => candidate.length > 0 && trimmed.endsWith(candidate));
}

function attachmentsMatchPayload(
  payloadAttachments: unknown,
  expectedCount: number,
  expectedNames: string[],
): boolean {
  if (expectedCount <= 0) return true;
  if (!Array.isArray(payloadAttachments) || payloadAttachments.length < expectedCount) return false;
  if (expectedNames.length === 0) return true;
  const actualNames = new Set(
    payloadAttachments
      .map((item) => (item && typeof item === 'object' ? (item as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string'),
  );
  return expectedNames.every((name) => actualNames.has(name));
}

export function matchesPersistedUserEvent(
  events: TaskDetailEvent[] | undefined,
  criteria: SendMatchCriteria,
): boolean {
  if (!Array.isArray(events) || events.length === 0) return false;

  // If recovering after reload without a baseline ID set, only inspect events after baselineLastUserEventId.
  let startIndex = 0;
  if (!criteria.baselineUserEventIds && criteria.baselineLastUserEventId) {
    const idx = events.findIndex((ev) => ev.id === criteria.baselineLastUserEventId);
    if (idx >= 0) startIndex = idx + 1;
  }

  for (let i = startIndex; i < events.length; i++) {
    const ev = events[i]!;
    if (!isPersistedUserMessageEvent(ev)) continue;
    if (criteria.baselineUserEventIds?.has(ev.id)) continue;

    const evTs = Date.parse(ev.createdAt ?? '');
    if (Number.isFinite(evTs) && evTs < criteria.sentAt - CLOCK_SKEW_TOLERANCE_MS) {
      continue;
    }

    const payload = ev.payload ?? {};
    const evText = typeof payload.text === 'string' ? payload.text : '';
    if (!attachmentsMatchPayload(payload.attachments, criteria.attachmentCount, criteria.attachmentNames)) {
      continue;
    }
    if (promptMatchesText(evText, criteria.promptCandidates, criteria.attachmentCount)) {
      return true;
    }
  }
  return false;
}

export function matchesPersistedQueueItem(
  queueItems: ThreadQueueItem[] | undefined,
  criteria: SendMatchCriteria,
): boolean {
  if (!Array.isArray(queueItems) || queueItems.length === 0) return false;
  for (const item of queueItems) {
    if (!item || item.id.startsWith('opt_q_')) continue;
    if (criteria.baselineQueueIds?.has(item.id)) continue;

    const createdMs = Date.parse(item.createdAt ?? '');
    if (Number.isFinite(createdMs) && createdMs < criteria.sentAt - CLOCK_SKEW_TOLERANCE_MS) {
      continue;
    }

    const itemAttCount = item.attachmentCount ?? 0;
    if (criteria.attachmentCount > 0 && itemAttCount < criteria.attachmentCount) {
      continue;
    }
    if (promptMatchesText(item.prompt ?? '', criteria.promptCandidates, criteria.attachmentCount)) {
      return true;
    }
  }
  return false;
}
