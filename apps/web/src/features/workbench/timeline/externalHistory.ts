import type { ExternalPreviewMessage, ExternalSessionPreviewResponse } from '../../../lib/api';

interface HistoryMessage extends ExternalPreviewMessage {
  id: string;
  sourceId?: string;
}

export interface ExternalHistoryWindow {
  key: string;
  messages: HistoryMessage[];
  cursors: ReadonlySet<string>;
  nextCursor: string | null;
  truncated: boolean;
}

export interface ExternalHistory {
  preview: ExternalSessionPreviewResponse;
  windows: ExternalHistoryWindow[];
}

// A host-generated ext:<offset>:<index> is only stable within one byte window.
function evidence(message: ExternalPreviewMessage): string | undefined {
  if (message.toolMeta?.callId) return JSON.stringify([message.role, message.toolMeta.callId]);
  if (message.timestamp) return JSON.stringify([message.timestamp, message.role, message.text]);
  return undefined;
}

function uniqueEvidence(messages: ExternalPreviewMessage[]) {
  const byEvidence = new Map<string, ExternalPreviewMessage | null>();
  for (const message of messages) {
    const key = evidence(message);
    if (key) byEvidence.set(key, byEvidence.has(key) ? null : message);
  }
  return byEvidence;
}

function alignMessages(windows: ExternalHistoryWindow[], incoming: ExternalPreviewMessage[]): HistoryMessage[] {
  const existing = windows.flatMap((window) => window.messages);
  const bySource = new Map(existing.filter((m) => m.sourceId).map((m) => [m.sourceId, m]));
  const priorEvidence = uniqueEvidence(existing);
  const freshEvidence = uniqueEvidence(incoming);
  const usedIds = new Set(existing.map((m) => m.id));
  const assigned = new Set<string>();
  const aligned: HistoryMessage[] = [];
  let serial = existing.length;
  for (const message of incoming) {
    const sourceId = message.id?.trim() || undefined;
    const raw = sourceId ? bySource.get(sourceId) : undefined;
    const key = evidence(message);
    const identified = raw && raw.role === message.role && raw.timestamp === message.timestamp &&
      (message.timestamp || raw.text === message.text || raw.toolMeta?.callId === message.toolMeta?.callId && message.toolMeta?.callId)
      ? raw
      : key && freshEvidence.get(key) === message ? priorEvidence.get(key) : undefined;
    let id = identified?.id ?? sourceId;
    if (id && assigned.has(id)) {
      const prior = aligned.find((entry) => entry.id === id)!;
      if (prior.timestamp === message.timestamp && prior.role === message.role && prior.text === message.text) continue;
      id = undefined;
    }
    if (!id || (!identified && usedIds.has(id))) {
      do {
        id = `local-history:${serial++}`;
      } while (usedIds.has(id));
    }
    assigned.add(id);
    usedIds.add(id);
    aligned.push({ ...message, id, sourceId });
  }
  return aligned;
}

function joinMessages(older: HistoryMessage[], newer: HistoryMessage[]) {
  const ids = new Set(newer.map((message) => message.id));
  return [...older.filter((message) => !ids.has(message.id)), ...newer];
}

function overlaps(left: HistoryMessage[], right: HistoryMessage[]) {
  const ids = new Set(left.map((message) => message.id));
  return right.some((message) => ids.has(message.id));
}

function withWindows(preview: ExternalSessionPreviewResponse, windows: ExternalHistoryWindow[]): ExternalHistory {
  const head = windows[0];
  return {
    windows,
    preview: {
      ...preview,
      messages: windows.flatMap((window) => window.messages),
      hasMore: Boolean(head?.nextCursor),
      nextCursor: head?.nextCursor ?? null,
      historyTruncatedByHost: windows.some((window) => window.truncated),
    },
  };
}

// A fresh tail may be separated from the last cached message by an entire host page.
// Keep the windows separate until a backward page shares an identity with its predecessor.
export function refreshExternalHistory(
  previous: ExternalHistory | undefined,
  fresh: ExternalSessionPreviewResponse,
): ExternalHistory {
  const current = previous?.windows ?? [];
  const messages = alignMessages(current, fresh.messages);
  const tail = current.at(-1);
  if (tail && !messages.length) return withWindows(fresh, current);

  const next: ExternalHistoryWindow = {
    key: messages[0]?.id ?? 'empty',
    cursors: new Set(),
    messages,
    nextCursor: fresh.hasMore ? fresh.nextCursor ?? null : null,
    truncated: Boolean(fresh.historyTruncatedByHost),
  };
  if (!tail || !tail.messages.length) return withWindows(fresh, [next]);
  const first = current.findIndex((window) => overlaps(window.messages, messages));
  if (first < 0) return withWindows(fresh, [...current, next]);
  // A replay of an older window carries no evidence about the gaps after it.
  let end = first + 1;
  for (let index = end; index < current.length; index++) {
    if (overlaps(current[index]!.messages, messages)) end = index + 1;
  }
  const touched = current.slice(first, end);
  const overlapping = touched[0]!;
  const known = touched.flatMap((window) => window.messages);
  const ids = new Set(messages.map((message) => message.id));
  const overlap = known.findIndex((message) => ids.has(message.id));
  const last = known.findIndex((message) => message.id === messages.at(-1)?.id);
  const suffix = last < 0 ? [] : known.slice(last + 1);
  const merged = {
    ...overlapping,
    messages: joinMessages(joinMessages(known.slice(0, overlap), messages), suffix),
    truncated: touched.some((window) => window.truncated) || next.truncated,
  };
  return withWindows(fresh, [...current.slice(0, first), merged, ...current.slice(end)]);
}

export function prependExternalHistory(
  latest: ExternalHistory,
  windowKey: string,
  page: { messages: ExternalPreviewMessage[]; nextCursor: string | null; truncated: boolean; cursors?: ReadonlySet<string> },
): ExternalHistory {
  const index = latest.windows.findIndex((window) => window.key === windowKey);
  if (index < 0) return latest;
  const windows = [...latest.windows];
  const current = windows[index]!;
  const older = windows[index - 1];
  const messages = alignMessages(windows, page.messages);
  const combined = {
    ...current,
    messages: joinMessages(messages, current.messages),
    nextCursor: page.nextCursor && !page.cursors?.has(page.nextCursor) ? page.nextCursor : null,
    cursors: page.cursors ?? current.cursors,
    truncated: current.truncated || page.truncated,
  };
  if (older && overlaps(older.messages, messages)) {
    windows.splice(index - 1, 2, {
      ...older,
      messages: joinMessages(older.messages, combined.messages),
      truncated: older.truncated || combined.truncated,
    });
  } else {
    windows[index] = combined;
  }
  return withWindows(latest.preview, windows);
}
