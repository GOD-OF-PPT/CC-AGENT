import type { TaskDetailResponse } from '../../../lib/api';

type StreamPart = { seq: number; text: string };
export type TaskEventItem = TaskDetailResponse['events'][number] & {
  // Local positions within this session's projected message, including late fills.
  streamParts?: readonly StreamPart[];
  projectedText?: string;
};

export function liveEventId(sessionId: string | null, seq: number): string {
  return sessionId ? `ws_${seq}_${encodeURIComponent(sessionId)}` : `ws_${seq}`;
}

function isStreamChunk(event: TaskEventItem): boolean {
  return event.seq > 0 && typeof event.payload.text === 'string' &&
    (event.eventType === 'reasoning' ||
      (event.eventType === 'message' && event.payload.role !== 'user' && !event.payload.crossSession));
}

function withStreamParts(event: TaskEventItem, streamParts: readonly StreamPart[]): TaskEventItem {
  return {
    ...event,
    streamParts,
    projectedText: event.projectedText ?? String(event.payload.text),
    payload: { ...event.payload, text: streamParts.map((part) => part.text).join('') },
  };
}

// Recover positions from observed frames. The wire supplies only the final seq,
// so a chunk count cannot be used as a contiguous seq interval.
function indexStream(event: TaskEventItem, observed: StreamPart[]): TaskEventItem {
  const { streamChunkCount, streamFirstTextLen, text } = event.payload;
  if (!isStreamChunk(event) || typeof streamChunkCount !== 'number' || streamChunkCount < 2 ||
    typeof text !== 'string' || !observed.length) return event;
  if (observed.length === streamChunkCount && observed[observed.length - 1]!.seq === event.seq &&
    observed.map((part) => part.text).join('') === text) return { ...event, streamParts: observed };
  // A two-part projection also has an explicit boundary when the last frame
  // arrived only via detail, or an intervening frame is still local.
  if (streamChunkCount === 2 && typeof streamFirstTextLen === 'number') {
    const first = observed[0]!;
    if (first.seq < event.seq && first.text === text.slice(0, streamFirstTextLen)) {
      return { ...event, streamParts: [first, { seq: event.seq, text: text.slice(streamFirstTextLen) }] };
    }
  }
  return event;
}

function insertIntoStream(projected: TaskEventItem, frame: TaskEventItem): TaskEventItem | undefined {
  const parts = projected.streamParts;
  if (!parts || frame.sessionId !== projected.sessionId || frame.eventType !== projected.eventType ||
    frame.seq < parts[0]!.seq || frame.seq >= projected.seq) return undefined;
  const index = parts.findIndex((part) => part.seq >= frame.seq);
  if (parts[index]!.seq === frame.seq) return projected;
  if (!isStreamChunk(frame) || !frame.payload.delta) return undefined;
  const next = parts.slice();
  next.splice(index, 0, { seq: frame.seq, text: String(frame.payload.text) });
  return withStreamParts(projected, next);
}

export function insertLiveEvent(events: TaskEventItem[], frame: TaskEventItem, aliases?: ReadonlyMap<string, string>) {
  let insertAt = events.length;
  let previousSeq = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const item = events[i]!;
    if (item.sessionId !== frame.sessionId) continue;
    if (item.seq === frame.seq || item.streamParts?.some((part) => part.seq === frame.seq) ||
      aliases?.get(frame.id) === item.id) return { events, gap: false, hydratedIds: aliases };
    if (item.seq <= 0 || frame.seq <= 0) continue;
    if (item.seq > frame.seq) {
      insertAt = i;
    } else {
      previousSeq = Math.max(previousSeq, item.seq);
    }
  }
  const successor = events[insertAt];
  const next = events.slice();
  const patched = successor && insertIntoStream(successor, frame);
  if (patched) {
    next[insertAt] = patched;
    return { events: next, gap: false, hydratedIds: new Map(aliases).set(frame.id, patched.id) };
  }
  next.splice(insertAt, 0, frame);
  let hydratedIds = aliases;
  // The renderer folds an assistant delta into the preceding assistant block.
  // A late first chunk therefore replaces the visible ID of the old first delta.
  if (successor?.id.startsWith('ws_') && successor.eventType === 'message' && successor.payload.delta &&
    !successor.payload.crossSession && successor.payload.role !== 'user' &&
    frame.eventType === 'message' && frame.payload.role !== 'user') {
    hydratedIds = new Map(aliases).set(successor.id, frame.id);
  }
  const gap = previousSeq > 0
    ? frame.seq > previousSeq + 1
    : frame.seq > 0 && Boolean(successor?.id.startsWith('ws_') && successor.seq > frame.seq + 1);
  return { events: next, gap, hydratedIds };
}

// A bounded window says nothing about seqs before the first observed event.
export function hasLiveGap(events: TaskEventItem[]): boolean {
  const previous = new Map<string | null, number>();
  for (const event of events) {
    if (event.seq <= 0) continue;
    const seq = previous.get(event.sessionId);
    const count = event.payload.streamChunkCount;
    const start = event.streamParts?.[0]?.seq ?? event.seq - (typeof count === 'number' && count > 1 ? count - 1 : 0);
    if (seq !== undefined && start > seq + 1) return true;
    previous.set(event.sessionId, event.seq);
  }
  return false;
}

export function mergeTimelineEvents(previous: TaskEventItem[], fresh: TaskEventItem[], aliases?: ReadonlyMap<string, string>) {
  const hydratedIds = new Map(aliases);
  if (!previous.length) return { events: fresh, hydratedIds, preservedOlderPrefix: false };
  if (!fresh.length) return { events: previous, hydratedIds, preservedOlderPrefix: true };
  const previousById = new Map(previous.map((event) => [event.id, event]));
  const observed = new Map<string | null, TaskEventItem[]>();
  for (const event of previous) {
    if (!isStreamChunk(event)) continue;
    const items = observed.get(event.sessionId) ?? [];
    items.push(event);
    observed.set(event.sessionId, items);
  }
  const byId = new Set(fresh.map((event) => event.id));
  const bySession = new Map<string | null, Map<number, TaskEventItem>>();
  const watermarks = new Map<string | null, number>();
  const projectedEvents = fresh.map((event) => {
    const session = bySession.get(event.sessionId) ?? new Map<number, TaskEventItem>();
    const previousEvent = previousById.get(event.id);
    const lower = watermarks.get(event.sessionId) ?? 0;
    let projected = event;
    if (previousEvent?.streamParts && previousEvent.seq === event.seq &&
      previousEvent.projectedText === event.payload.text) {
      projected = withStreamParts(event, previousEvent.streamParts);
    } else if (typeof event.payload.streamChunkCount === 'number') {
      const parts = (observed.get(event.sessionId) ?? [])
        .filter((item) => item.eventType === event.eventType && item.seq > lower && item.seq <= event.seq)
        .flatMap((item) => item.streamParts ?? [{ seq: item.seq, text: String(item.payload.text) }])
        .sort((a, b) => a.seq - b.seq);
      projected = indexStream(event, parts);
    }
    session.set(event.seq, projected);
    bySession.set(event.sessionId, session);
    if (event.seq > 0) {
      watermarks.set(event.sessionId, Math.max(event.seq, lower));
    }
    return projected;
  });

  let overlap = false;
  const prefix: TaskEventItem[] = [];
  const tail: TaskEventItem[] = [];
  for (const event of previous) {
    const session = bySession.get(event.sessionId);
    const match = session?.get(event.seq);
    const isLive = event.id.startsWith('ws_');
    const covered = event.seq > 0 && event.seq <= (watermarks.get(event.sessionId) ?? 0);
    if (byId.has(event.id) || match) {
      overlap = true;
      if (isLive && match) hydratedIds.set(event.id, match.id);
    } else if (isLive && covered && session) {
      // Only the next run in this session can have absorbed the frame.
      const projected = Array.from(session.values()).find((item) => item.seq > event.seq);
      const patched = projected && insertIntoStream(projected, event);
      if (patched) {
        session.set(patched.seq, patched);
        hydratedIds.set(event.id, patched.id);
      } else {
        tail.push(event);
      }
    } else if (isLive || (event.seq > 0 && !covered && overlap)) {
      tail.push(event);
    } else if (!overlap) {
      prefix.push(event);
    }
  }
  // Retain loaded history only when we can identify the window boundary.
  const preservedOlderPrefix = overlap && prefix.length > 0;
  const retained = overlap ? prefix : prefix.filter((event) => event.seq > (watermarks.get(event.sessionId) ?? 0));
  const snapshot = projectedEvents.map((event) => bySession.get(event.sessionId)!.get(event.seq)!);
  const events = sortEventsChronologically([...retained, ...snapshot, ...tail]);
  const eventIds = new Set(events.map((event) => event.id));
  for (const [id, target] of hydratedIds) {
    if (!eventIds.has(target)) hydratedIds.delete(id);
  }
  return { events, hydratedIds, preservedOlderPrefix };
}

/**
 * Sorts task events chronologically by `createdAt` to position synthetic negative
 * user-message turn boundaries (`seq <= 0`), then enforces strict monotonic
 * `seq ASC` ordering within each contiguous positive host-event run (`seq > 0`)
 * per session so sub-millisecond DB insert jitter never scrambles streamed deltas.
 */
export function sortEventsChronologically<
  T extends { createdAt: string; seq: number; sessionId?: string | null },
>(events: ReadonlyArray<T>): T[] {
  if (events.length === 0) return [];

  const decorated = events.map((ev, index) => {
    const ts = Date.parse(ev.createdAt);
    return {
      ev,
      index,
      ts: Number.isFinite(ts) ? ts : 0,
    };
  });

  decorated.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.ev.seq !== b.ev.seq) return a.ev.seq - b.ev.seq;
    return a.index - b.index;
  });

  const out: T[] = [];
  let i = 0;
  while (i < decorated.length) {
    if (decorated[i]!.ev.seq <= 0) {
      out.push(decorated[i]!.ev);
      i++;
      continue;
    }
    let j = i;
    while (j < decorated.length && decorated[j]!.ev.seq > 0) {
      j++;
    }
    const run = decorated.slice(i, j);
    const sessionOrder = new Map<string, number>();
    for (const item of run) {
      const sk = item.ev.sessionId ?? '';
      if (!sessionOrder.has(sk)) {
        sessionOrder.set(sk, sessionOrder.size);
      }
    }
    run.sort((a, b) => {
      const sa = sessionOrder.get(a.ev.sessionId ?? '') ?? 0;
      const sb = sessionOrder.get(b.ev.sessionId ?? '') ?? 0;
      if (sa !== sb) return sa - sb;
      if (a.ev.seq !== b.ev.seq) return a.ev.seq - b.ev.seq;
      return a.index - b.index;
    });
    for (const item of run) {
      out.push(item.ev);
    }
    i = j;
  }

  return out;
}

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|go|py|ps1|sh|bash|zsh|yml|yaml|toml|css|scss|html|sql|rs|java|kt|swift|c|cpp|h|hpp|env|lock|txt|log|csv|ini|conf|cfg|out|err|xml|vue|svelte|png|jpg|jpeg|gif|webp|svg|dockerfile)$/i;

const KNOWN_FILENAMES = new Set([
  'readme',
  'readme.md',
  'agents.md',
  'claude.md',
  'dockerfile',
  'makefile',
  'package.json',
  'go.mod',
  'cargo.toml',
  'pyproject.toml',
  'tsconfig.json',
]);

export interface ParsedFileLineRef {
  path: string;
  line?: number;
}

/**
 * Parses relative or absolute workspace file references with optional
 * `:line`, `:line:col`, or `#Lline(Ccol)(-Lend)` suffixes.
 */
export function parseFileLineRef(raw: string): ParsedFileLineRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || /\s/.test(trimmed)) return null;
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) &&
    !/^file:\/\//i.test(trimmed) &&
    !/^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null;
  }

  let pathPart = trimmed;
  if (/^file:\/\//i.test(pathPart)) {
    if (/^file:\/\/localhost(?=\/|[A-Za-z]:)/i.test(pathPart)) {
      pathPart = pathPart.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/(?=\/|[A-Za-z]:)/i.test(pathPart)) {
      pathPart = pathPart.replace(/^file:\/\//i, '');
    } else {
      return null;
    }
  }

  let line: number | undefined;
  const hashMatch = pathPart.match(/#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i);
  if (hashMatch) {
    const parsedLine = Number(hashMatch[1]);
    if (Number.isFinite(parsedLine) && parsedLine > 0) line = parsedLine;
    pathPart = pathPart.slice(0, hashMatch.index);
  } else {
    const colonMatch = pathPart.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      const parsedLine = Number(colonMatch[1]);
      if (Number.isFinite(parsedLine) && parsedLine > 0) line = parsedLine;
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }

  let cleaned = pathPart.replace(/\\/g, '/');
  if (/^\/+[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.replace(/^\/+/, '');
  }
  cleaned = cleaned.replace(/^\.\//, '');

  if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('//')) {
    return null;
  }

  const isWinAbs = /^[A-Za-z]:\/.+/.test(cleaned);
  const isPosixAbs = /^\/(?:[^/\s]+\/)+[^/\s]+$/.test(cleaned);
  if ((cleaned.startsWith('/') && !isPosixAbs) || (/^[A-Za-z]:/.test(cleaned) && !isWinAbs)) {
    return null;
  }

  const lower = cleaned.toLowerCase();
  const baseName = lower.slice(lower.lastIndexOf('/') + 1);
  if (KNOWN_FILENAMES.has(lower) || KNOWN_FILENAMES.has(baseName) || FILE_EXT_RE.test(lower)) {
    return line !== undefined ? { path: cleaned, line } : { path: cleaned };
  }
  return null;
}
