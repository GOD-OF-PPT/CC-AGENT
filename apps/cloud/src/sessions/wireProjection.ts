import { redactSecrets } from '../external/transcript.js';

export const WIRE_INLINE_BYTE_LIMIT = 2048;
export const DETAIL_RESPONSE_BYTE_LIMIT = 262_144; // 256 KiB
export const WIRE_PREVIEW_CHARS = 200;

const LARGE_TEXT_FIELDS = [
  'outputPreview',
  'output',
  'aggregatedOutput',
  'stdout',
  'stderr',
  'content',
  'diff',
  'rawOutput',
] as const;

const PROTECTED_META_KEYS = new Set([
  'toolName',
  'category',
  'summary',
  'callId',
  'command',
  'filePath',
  'exitCode',
  'isError',
  'outputOmitted',
  'outputByteSize',
  'detailEventSeq',
  'omitted',
  'preview',
  'byteSize',
  'todos',
  'questions',
  'questionDelivery',
  'questionAnswers',
  'planMarkdown',
  'additions',
  'deletions',
]);

export interface Utf8SliceResult {
  text: string;
  totalBytes: number;
  truncated: boolean;
}

export function sliceUtf8Bytes(input: string, maxBytes: number): Utf8SliceResult {
  const buf = Buffer.from(input, 'utf8');
  const totalBytes = buf.byteLength;
  if (totalBytes <= maxBytes) {
    return { text: input, totalBytes, truncated: false };
  }
  let end = maxBytes;
  // Walk back if we cut in the middle of a multi-byte UTF-8 sequence (continuation bytes 10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    totalBytes,
    truncated: true,
  };
}

function slimObjectFields(
  target: Record<string, unknown>,
  seq: number,
): { mutated: boolean; maxByteSize: number; preview: string } {
  let mutated = false;
  let maxByteSize = 0;
  let preview = '';

  for (const field of LARGE_TEXT_FIELDS) {
    const val = target[field];
    if (typeof val !== 'string') continue;
    const bytes = Buffer.byteLength(val, 'utf8');
    if (bytes > WIRE_INLINE_BYTE_LIMIT) {
      const snippet = val.slice(0, WIRE_PREVIEW_CHARS);
      target[field] = `${snippet}…`;
      mutated = true;
      if (bytes > maxByteSize) maxByteSize = bytes;
      if (!preview) preview = snippet;
    }
  }

  for (const nestedKey of ['item', 'update'] as const) {
    const nested = target[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const clonedNested = { ...(nested as Record<string, unknown>) };
      let nestedMutated = false;
      for (const field of LARGE_TEXT_FIELDS) {
        const val = clonedNested[field];
        if (typeof val !== 'string') continue;
        const bytes = Buffer.byteLength(val, 'utf8');
        if (bytes > WIRE_INLINE_BYTE_LIMIT) {
          const snippet = val.slice(0, WIRE_PREVIEW_CHARS);
          clonedNested[field] = `${snippet}…`;
          nestedMutated = true;
          mutated = true;
          if (bytes > maxByteSize) maxByteSize = bytes;
          if (!preview) preview = snippet;
        }
      }
      if (nestedMutated) {
        target[nestedKey] = clonedNested;
      }
    }
  }

  // Fallback guard for non-standard oversized tool_call / tool_result payloads (> 2 KiB)
  if (!mutated) {
    const rawJson = JSON.stringify(target);
    const totalBytes = Buffer.byteLength(rawJson, 'utf8');
    if (totalBytes > WIRE_INLINE_BYTE_LIMIT) {
      for (const [k, v] of Object.entries(target)) {
        if (PROTECTED_META_KEYS.has(k)) continue;
        if (typeof v === 'string' && Buffer.byteLength(v, 'utf8') > 512) {
          const snippet = v.slice(0, WIRE_PREVIEW_CHARS);
          target[k] = `${snippet}…`;
          mutated = true;
          if (!preview) preview = snippet;
        }
      }
      if (mutated) {
        maxByteSize = Math.max(maxByteSize, totalBytes);
      }
    }
  }

  if (mutated) {
    target.outputOmitted = true;
    target.outputByteSize = maxByteSize;
    target.detailEventSeq = seq;
    target.omitted = true;
    target.preview = preview;
    target.byteSize = maxByteSize;
  }

  return { mutated, maxByteSize, preview };
}

/**
 * Projects a persisted event payload into a slim wire representation.
 * Never mutates the original object stored in PostgreSQL `host_events`.
 */
export function projectEventPayloadForWire(
  eventType: string,
  seq: number,
  payload: unknown,
): unknown {
  if (
    eventType !== 'tool_call' &&
    eventType !== 'tool_result' &&
    eventType !== 'file_change'
  ) {
    return payload;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }

  const source = payload as Record<string, unknown>;
  // Keep inline image design artifacts intact so chat image cards still render
  if (source.artifactKind === 'image' || typeof source.dataBase64 === 'string') {
    return payload;
  }

  const cloned: Record<string, unknown> = { ...source };
  const res = slimObjectFields(cloned, seq);
  return res.mutated ? cloned : payload;
}

export interface LazyEventDetail {
  id: string;
  seq: number;
  sessionId: string | null;
  eventType: string;
  toolName?: string;
  command?: string;
  filePath?: string;
  fullOutput: string;
  totalByteSize: number;
  truncatedToCap: boolean;
  createdAt: string;
}

function extractFullOutputString(payload: unknown): {
  rawText: string;
  toolName?: string;
  command?: string;
  filePath?: string;
} {
  if (typeof payload === 'string') {
    return { rawText: payload };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { rawText: payload === undefined || payload === null ? '' : String(payload) };
  }

  const obj = payload as Record<string, unknown>;
  const toolName = typeof obj.toolName === 'string' ? obj.toolName : undefined;
  const command = typeof obj.command === 'string' ? obj.command : undefined;
  const filePath = typeof obj.filePath === 'string' ? obj.filePath : undefined;

  const chunks: string[] = [];
  for (const field of LARGE_TEXT_FIELDS) {
    const val = obj[field];
    if (typeof val === 'string' && val.trim().length > 0) {
      chunks.push(val);
    }
  }
  if (chunks.length === 0) {
    for (const nestedKey of ['item', 'update'] as const) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const rec = nested as Record<string, unknown>;
        for (const field of LARGE_TEXT_FIELDS) {
          const val = rec[field];
          if (typeof val === 'string' && val.trim().length > 0) {
            chunks.push(val);
          }
        }
      }
    }
  }

  if (chunks.length > 0) {
    return { rawText: chunks.join('\n'), toolName, command, filePath };
  }
  return {
    rawText: JSON.stringify(obj, null, 2),
    toolName,
    command,
    filePath,
  };
}

/**
 * Builds the on-demand event detail payload capped strictly at 256 KiB.
 */
export function buildLazyEventDetail(row: {
  id: string;
  seq: number | bigint;
  sessionId: string | null;
  eventType: string;
  payloadJson: unknown;
  createdAt: Date | string;
}): LazyEventDetail {
  const { rawText, toolName, command, filePath } = extractFullOutputString(row.payloadJson);
  const redacted = redactSecrets(rawText);
  const sliced = sliceUtf8Bytes(redacted, DETAIL_RESPONSE_BYTE_LIMIT);
  return {
    id: row.id,
    seq: Number(row.seq),
    sessionId: row.sessionId,
    eventType: row.eventType,
    ...(toolName ? { toolName } : {}),
    ...(command ? { command } : {}),
    ...(filePath ? { filePath } : {}),
    fullOutput: sliced.text,
    totalByteSize: sliced.totalBytes,
    truncatedToCap: sliced.truncated,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

/**
 * Cleans legacy ACP `session/load` pre-`ready` replay noise and guarantees exact
 * chronological turn boundaries (synthetic negative seqs) plus strictly monotonic
 * `seq ASC` ordering for every session's positive host events. Duplicate events
 * are removed by `id` and `(sessionId, seq)` before ordering, and negative-seq
 * virtual events never split a positive streaming run into separately sorted
 * fragments.
 */
export function sortAndFilterTaskEvents<
  T extends {
    id?: string | null;
    seq: number | bigint;
    sessionId?: string | null;
    eventType: string;
    payloadJson: unknown;
    createdAt: Date | string;
  },
>(rows: readonly T[], taskHarness?: string): T[] {
  if (rows.length === 0) return [];

  // 1. Identify earliest `status: "ready"` seq per ACP (droid / antigravity) session
  const readySeqBySession = new Map<string, number>();
  for (const row of rows) {
    const seqNum = Number(row.seq);
    if (seqNum <= 0 || !row.sessionId || row.eventType !== 'status') continue;
    const p =
      row.payloadJson && typeof row.payloadJson === 'object'
        ? (row.payloadJson as Record<string, unknown>)
        : null;
    if (!p || p.status !== 'ready') continue;
    const h = typeof p.harness === 'string' ? p.harness.toLowerCase() : (taskHarness ?? '').toLowerCase();
    if (h !== 'droid' && h !== 'antigravity' && h !== 'dsh') continue;
    const prev = readySeqBySession.get(row.sessionId);
    if (prev === undefined || seqNum < prev) {
      readySeqBySession.set(row.sessionId, seqNum);
    }
  }

  const filtered =
    readySeqBySession.size === 0
      ? [...rows]
      : rows.filter((row) => {
          const seqNum = Number(row.seq);
          if (seqNum <= 0 || !row.sessionId) return true;
          const readySeq = readySeqBySession.get(row.sessionId);
          if (readySeq !== undefined && seqNum < readySeq) {
            return false;
          }
          return true;
        });

  const tsMs = (v: Date | string): number => {
    if (v instanceof Date) return v.getTime();
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  // 2. Idempotently dedupe by event id and (sessionId, seq) before ordering.
  const seenIds = new Set<string>();
  const seenSeqKeys = new Set<string>();
  const unique: Array<{
    row: T;
    index: number;
    ts: number;
    seq: number;
    sessionKey: string;
  }> = [];
  filtered.forEach((row, index) => {
    const rawId = row.id;
    const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
    const seq = Number(row.seq);
    const sessionKey = row.sessionId ?? '';
    const seqKey = `${sessionKey}\u0000${seq}`;
    if ((id !== null && seenIds.has(id)) || seenSeqKeys.has(seqKey)) return;
    if (id !== null) seenIds.add(id);
    seenSeqKeys.add(seqKey);
    unique.push({
      row,
      index,
      ts: tsMs(row.createdAt),
      seq,
      sessionKey,
    });
  });

  // 3. Chronological skeleton positions negative virtual events and session appearance order.
  const chronological = unique.slice().sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.index - b.index;
  });

  // 4. Sort every positive host event globally per session by monotonic seq.
  const sessionOrder = new Map<string, number>();
  for (const item of chronological) {
    if (item.seq <= 0) continue;
    if (!sessionOrder.has(item.sessionKey)) {
      sessionOrder.set(item.sessionKey, sessionOrder.size);
    }
  }
  const positives = chronological
    .filter((item) => item.seq > 0)
    .sort((a, b) => {
      const sa = sessionOrder.get(a.sessionKey) ?? 0;
      const sb = sessionOrder.get(b.sessionKey) ?? 0;
      if (sa !== sb) return sa - sb;
      if (a.seq !== b.seq) return a.seq - b.seq;
      return a.index - b.index;
    });

  // 5. Replay the chronological slot skeleton: negative events keep their slot,
  //    positive slots are filled from the seq-sorted stream.
  const out: T[] = [];
  let positiveCursor = 0;
  for (const item of chronological) {
    if (item.seq <= 0) {
      out.push(item.row);
    } else {
      out.push(positives[positiveCursor++]!.row);
    }
  }
  return out;
}

export interface WireTaskEvent {
  id: string;
  seq: number;
  sessionId: string | null;
  eventType: string;
  payload: unknown;
  createdAt: string;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hasAttachmentsOrChips(rec: Record<string, unknown>): boolean {
  return (
    (Array.isArray(rec.attachments) && rec.attachments.length > 0) ||
    (Array.isArray(rec.chips) && rec.chips.length > 0)
  );
}

/**
 * Projects and coalesces contiguous token-by-token streaming runs (`reasoning` chunks
 * and assistant `delta: true` `message` chunks) within the same session & seq sign so
 * `GET /api/tasks/:id` stays compact (KB instead of multi-MB) without altering timeline
 * semantics. Preserves `first.id` and advances `seq`/`createdAt` to the run's last event.
 */
export function coalesceTaskEventsForWire<
  T extends {
    id: string;
    seq: number | bigint;
    sessionId: string | null;
    eventType: string;
    payloadJson: unknown;
    createdAt: Date | string;
  },
>(orderedEvents: readonly T[]): WireTaskEvent[] {
  const out: WireTaskEvent[] = [];

  for (const e of orderedEvents) {
    const seq = Number(e.seq);
    const createdAt =
      e.createdAt instanceof Date ? e.createdAt.toISOString() : String(e.createdAt);
    const payload = projectEventPayloadForWire(e.eventType, seq, e.payloadJson);
    const prev = out[out.length - 1];

    const sameRunBoundary =
      Boolean(prev) &&
      prev!.sessionId === e.sessionId &&
      ((prev!.seq > 0 && seq > 0) || (prev!.seq <= 0 && seq <= 0));

    if (
      sameRunBoundary &&
      e.eventType === 'reasoning' &&
      prev!.eventType === 'reasoning' &&
      isPlainRecord(prev!.payload) &&
      isPlainRecord(payload)
    ) {
      const prevText = typeof prev!.payload.text === 'string' ? prev!.payload.text : '';
      const nextText = typeof payload.text === 'string' ? payload.text : '';
      const isDelta = Boolean(payload.delta);
      const needsParagraphBreak =
        !isDelta &&
        prevText.length > 0 &&
        nextText.length > 0 &&
        !/\n\s*$/.test(prevText) &&
        !/^\s*\n/.test(nextText);
      const streamStartedAt =
        typeof prev!.payload.streamStartedAt === 'string'
          ? prev!.payload.streamStartedAt
          : prev!.createdAt;
      const streamFirstTextLen =
        typeof prev!.payload.streamFirstTextLen === 'number'
          ? prev!.payload.streamFirstTextLen
          : prevText.length;
      const streamChunkCount =
        (typeof prev!.payload.streamChunkCount === 'number'
          ? prev!.payload.streamChunkCount
          : 1) + 1;
      prev!.payload = {
        ...prev!.payload,
        text: needsParagraphBreak ? `${prevText}\n\n${nextText}` : prevText + nextText,
        streamStartedAt,
        streamFirstTextLen,
        streamChunkCount,
      };
      prev!.seq = seq;
      prev!.createdAt = createdAt;
      continue;
    }

    if (
      sameRunBoundary &&
      e.eventType === 'message' &&
      prev!.eventType === 'message' &&
      isPlainRecord(prev!.payload) &&
      isPlainRecord(payload) &&
      prev!.payload.role !== 'user' &&
      payload.role !== 'user' &&
      Boolean(payload.delta) &&
      !hasAttachmentsOrChips(prev!.payload) &&
      !hasAttachmentsOrChips(payload)
    ) {
      const prevText = typeof prev!.payload.text === 'string' ? prev!.payload.text : '';
      const nextText = typeof payload.text === 'string' ? payload.text : '';
      const streamStartedAt =
        typeof prev!.payload.streamStartedAt === 'string'
          ? prev!.payload.streamStartedAt
          : prev!.createdAt;
      const streamFirstTextLen =
        typeof prev!.payload.streamFirstTextLen === 'number'
          ? prev!.payload.streamFirstTextLen
          : prevText.length;
      const streamChunkCount =
        (typeof prev!.payload.streamChunkCount === 'number'
          ? prev!.payload.streamChunkCount
          : 1) + 1;
      prev!.payload = {
        ...prev!.payload,
        text: prevText + nextText,
        streamStartedAt,
        streamFirstTextLen,
        streamChunkCount,
      };
      prev!.seq = seq;
      prev!.createdAt = createdAt;
      continue;
    }

    out.push({
      id: e.id,
      seq,
      sessionId: e.sessionId,
      eventType: e.eventType,
      payload,
      createdAt,
    });
  }

  return out;
}
