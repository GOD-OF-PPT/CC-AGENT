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
