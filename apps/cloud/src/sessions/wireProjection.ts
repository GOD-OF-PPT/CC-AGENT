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
 * Masks `answer` fields marked as `isSecret` inside `<send_user_message_question_reply>`
 * XML payloads. This keeps legacy or echoed replies redacted even when the original
 * question event has scrolled outside the bounded tail window.
 */
export function collectCodexQuestionReplySecretAnswers(rawText: string): string[] {
  if (!rawText || !/<send_user_message_question_reply\b/i.test(rawText)) return [];
  const secrets = new Set<string>();
  const re = /<send_user_message_question_reply\b[^>]*>([\s\S]*?)<\/send_user_message_question_reply>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawText)) !== null) {
    const trimmed = match[1]?.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (obj.isSecret !== true && obj.is_secret !== true) continue;
      const answer = obj.answer;
      if (Array.isArray(answer)) {
        for (const item of answer) {
          const s = String(item ?? '').trim();
          if (s && s !== '••••••') secrets.add(s);
        }
      } else {
        const s = String(answer ?? '').trim();
        if (s && s !== '••••••') secrets.add(s);
      }
    }
  }
  return Array.from(secrets);
}

export function sanitizeCodexQuestionReplySecrets(rawText: string): {
  text: string;
  changed: boolean;
} {
  if (!rawText || !/<send_user_message_question_reply\b/i.test(rawText)) {
    return { text: rawText, changed: false };
  }
  let changed = false;
  const text = rawText.replace(
    /(<send_user_message_question_reply\b[^>]*>)([\s\S]*?)(<\/send_user_message_question_reply>)/gi,
    (full, open: string, inner: string, close: string) => {
      const trimmed = inner.trim();
      if (!trimmed) return full;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return full;
      }
      const wasArray = Array.isArray(parsed);
      const entries = wasArray ? (parsed as unknown[]) : [parsed];
      let localChanged = false;
      const nextEntries = entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const obj = entry as Record<string, unknown>;
        const isSecret = obj.isSecret === true || obj.is_secret === true;
        if (!isSecret) return entry;
        const answer = obj.answer;
        const alreadyMasked =
          answer === '••••••' ||
          (Array.isArray(answer) && answer.length > 0 && answer.every((x) => x === '••••••'));
        if (!alreadyMasked) localChanged = true;
        return {
          ...obj,
          isSecret: true,
          answer: Array.isArray(answer) ? ['••••••'] : '••••••',
        };
      });
      if (!localChanged) return full;
      changed = true;
      const serialized = JSON.stringify(wasArray ? nextEntries : nextEntries[0]);
      const leadingWs = inner.match(/^\s*/)?.[0] ?? '';
      const trailingWs = inner.match(/\s*$/)?.[0] ?? '';
      return `${open}${leadingWs}${serialized}${trailingWs}${close}`;
    },
  );
  return { text, changed };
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
  if (eventType === 'message') {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const rec = payload as Record<string, unknown>;
    if (rec.role === 'user' && typeof rec.text === 'string') {
      const sanitized = sanitizeCodexQuestionReplySecrets(rec.text);
      if (sanitized.changed) {
        return { ...rec, text: sanitized.text };
      }
    }
    return payload;
  }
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

const INTERNAL_SYSTEM_USER_PROMPT_RE =
  /^\s*(?:\[(?:SUBTASK_EVENT|SUBTASK_RESULT|SUPERVISOR_WAKE|SUPERVISOR_REQUEST_CHANGES|TEAM_ORCHESTRATOR|PLAN_APPROVED|CROSS_SESSION|ACCEPTANCE_|SKILL:|GOAL_MODE_CONTRACT|GOAL_CONTINUE|WORKFLOW_[A-Z0-9_]+|CC-AGENT PERSONAL ASSISTANT|CC-AGENT SELF-EVOLUTION FOUNDATION|系统自动续接|云端|人工确认回执|ROLE:[A-Z0-9_-]+)|【(?:CC-AGENT 定时|CC-AGENT 自优化管家|通用项目自优化|6\s*角色多\s*Agent\s*自优化|6\s*角色大问题并行修复|全仓深度广度扫描|防技能误触发约束|云端全局定时|云端防停守护|人工确认回执)|<SYSTEM_MESSAGE>|<codex_delegation\b|>\s*\*\*主控委托任务\*\*)/i;

const LEGACY_SYNTHETIC_HANDOFF_PREFIX_RE =
  /^(?:你正在(?:断点接管|接手)(?:本地历史)?会话\s+\S+（(?:原引擎|由)\s*[^\s·）]+\s*切换至\s*[^\s·）]+|你正在断点接管原\s+\S+\s+会话（切换至\s*[^\s）]+）|以下是此前任务的结构化进度账本与交接摘要（由\s*[^\s）]+\s*切换至\s*[^\s）]+）)/;

const LEGACY_SYNTHETIC_HANDOFF_FOLLOWUP_RE =
  /(?:[请并]?直接执行用户的最新指令|请基于以上上下文直接回复用户最新消息)[：:]\s*\n+([\s\S]+)$/;

/**
 * Unwraps legacy synthetic cross-harness handoff user prompts; returns `null` when the
 * prompt is purely a system handoff envelope with no real user follow-up instruction.
 */
export function unwrapRealUserPromptText(rawText: string | null | undefined): string | null {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return null;
  if (LEGACY_SYNTHETIC_HANDOFF_PREFIX_RE.test(trimmed)) {
    const followMatch = trimmed.match(LEGACY_SYNTHETIC_HANDOFF_FOLLOWUP_RE);
    const actual = followMatch?.[1]?.trim() || '';
    if (!actual) return null;
    return INTERNAL_SYSTEM_USER_PROMPT_RE.test(actual) ? null : actual;
  }
  if (INTERNAL_SYSTEM_USER_PROMPT_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function isInternalSystemUserPrompt(rawText: string | null | undefined): boolean {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return false;
  return unwrapRealUserPromptText(trimmed) === null;
}

export interface SortAndFilterTaskEventsOptions {
  excludeSessionIds?: ReadonlySet<string>;
  keepErrorSessionIds?: ReadonlySet<string>;
  readySeqBySessionOverride?: ReadonlyMap<string, number>;
}

/**
 * Cleans legacy ACP `session/load` pre-`ready` replay noise, optionally isolates side-channel
 * sessions (e.g. read-only Supervisor sessions), removes duplicates by `id` and `(sessionId, seq)`,
 * and guarantees exact chronological turn boundaries (synthetic negative seqs) plus strictly
 * monotonic `seq ASC` ordering for every session's positive host events without negative-seq
 * virtual events splitting positive streaming runs.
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
>(
  rows: readonly T[],
  taskHarness?: string,
  opts?: SortAndFilterTaskEventsOptions,
): T[] {
  if (rows.length === 0) return [];

  const excludeSessionIds = opts?.excludeSessionIds;
  const keepErrorSessionIds = opts?.keepErrorSessionIds;

  // 1. Identify earliest `status: "ready"` seq per ACP (droid / antigravity / dsh) session
  const readySeqBySession = new Map<string, number>(opts?.readySeqBySessionOverride ?? []);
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

  const hasExclusions = Boolean(excludeSessionIds && excludeSessionIds.size > 0);
  const filtered =
    readySeqBySession.size === 0 && !hasExclusions
      ? [...rows]
      : rows.filter((row) => {
          if (hasExclusions && row.sessionId && excludeSessionIds!.has(row.sessionId)) {
            if (row.eventType === 'error' && keepErrorSessionIds?.has(row.sessionId)) {
              const p =
                row.payloadJson && typeof row.payloadJson === 'object'
                  ? (row.payloadJson as Record<string, unknown>)
                  : null;
              if (p?.willRetry === true || p?.will_retry === true) return false;
              return true;
            }
            return false;
          }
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

  // 3. Chronological skeleton positions negative virtual events and preserves
  //    window-independent interleaving across distinct sessions (so tail windows
  //    keep identical coalesced run identities to full history).
  const chronological = unique.slice().sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.index - b.index;
  });

  // 4. Sort every positive host event monotonically by seq within each session,
  //    even across mid-stream negative virtual events (e.g. Steer turns).
  const positivesBySession = new Map<string, typeof chronological>();
  for (const item of chronological) {
    if (item.seq <= 0) continue;
    let bucket = positivesBySession.get(item.sessionKey);
    if (!bucket) {
      bucket = [];
      positivesBySession.set(item.sessionKey, bucket);
    }
    bucket.push(item);
  }
  for (const bucket of positivesBySession.values()) {
    bucket.sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.index - b.index;
    });
  }

  // 5. Replay the chronological slot skeleton: negative events keep their slot,
  //    and each session's positive slots are filled from that session's seq-sorted stream.
  const out: T[] = [];
  const cursors = new Map<string, number>();
  for (const item of chronological) {
    if (item.seq <= 0) {
      out.push(item.row);
    } else {
      const idx = cursors.get(item.sessionKey) ?? 0;
      cursors.set(item.sessionKey, idx + 1);
      out.push(positivesBySession.get(item.sessionKey)![idx]!.row);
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

export interface CoalesceTaskEventsOptions {
  compactUsage?: boolean;
  rawIdToWireIndex?: Map<string, number>;
}

function mergeTurnUsagePayloads(
  prevPayload: Record<string, unknown>,
  nextPayload: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...prevPayload, ...nextPayload };
  const prevTu = isPlainRecord(prevPayload.tokenUsage) ? prevPayload.tokenUsage : null;
  const nextTu = isPlainRecord(nextPayload.tokenUsage) ? nextPayload.tokenUsage : null;
  if (prevTu && nextTu) {
    const prevLast = isPlainRecord(prevTu.last) ? prevTu.last : null;
    const nextLast = isPlainRecord(nextTu.last) ? nextTu.last : null;
    let combinedLast: Record<string, unknown> | undefined;
    if (prevLast && nextLast) {
      combinedLast = { ...prevLast, ...nextLast };
      for (const k of ['outputTokens', 'output_tokens', 'reasoningOutputTokens', 'reasoning_output_tokens'] as const) {
        const pv = typeof prevLast[k] === 'number' && Number.isFinite(prevLast[k] as number) ? (prevLast[k] as number) : 0;
        const nv = typeof nextLast[k] === 'number' && Number.isFinite(nextLast[k] as number) ? (nextLast[k] as number) : 0;
        if (pv > 0 || nv > 0) {
          combinedLast[k] = pv + nv;
        }
      }
    }
    merged.tokenUsage = {
      ...prevTu,
      ...nextTu,
      ...(combinedLast ? { last: combinedLast } : {}),
    };
  }
  return merged;
}

/**
 * Projects and coalesces contiguous token-by-token streaming runs (`reasoning` chunks
 * and assistant `delta: true` `message` chunks) within the same session, seq sign & itemId so
 * `GET /api/tasks/:id` stays compact (KB instead of multi-MB) without altering timeline
 * semantics. Marks coalesced assistant runs with `coalesced: true` so the client never
 * glues distinct message items together, and optionally folds per-step `usage` ticks per turn.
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
>(
  orderedEvents: readonly T[],
  optsOrMap?: CoalesceTaskEventsOptions | Map<string, number>,
): WireTaskEvent[] {
  const out: WireTaskEvent[] = [];
  const rawIdToWireIndex =
    optsOrMap instanceof Map ? optsOrMap : optsOrMap?.rawIdToWireIndex;
  const compactUsage = optsOrMap instanceof Map ? false : Boolean(optsOrMap?.compactUsage);
  const turnUsageIndexBySession = new Map<string, number>();

  for (const e of orderedEvents) {
    const seq = Number(e.seq);
    const createdAt =
      e.createdAt instanceof Date ? e.createdAt.toISOString() : String(e.createdAt);
    const rawProjected = projectEventPayloadForWire(e.eventType, seq, e.payloadJson);
    let payload = rawProjected;

    if (
      e.eventType === 'message' &&
      isPlainRecord(payload) &&
      payload.role === 'user'
    ) {
      turnUsageIndexBySession.clear();
    }

    if (compactUsage && e.eventType === 'usage' && isPlainRecord(payload)) {
      const sk = e.sessionId ?? '';
      const prevUsageIdx = turnUsageIndexBySession.get(sk);
      if (prevUsageIdx !== undefined && out[prevUsageIdx] && isPlainRecord(out[prevUsageIdx]!.payload)) {
        const prevUsage = out[prevUsageIdx]!;
        prevUsage.payload = mergeTurnUsagePayloads(
          prevUsage.payload as Record<string, unknown>,
          payload,
        );
        prevUsage.seq = seq;
        prevUsage.createdAt = createdAt;
        rawIdToWireIndex?.set(e.id, prevUsageIdx);
        continue;
      }
      turnUsageIndexBySession.set(sk, out.length);
      out.push({
        id: e.id,
        seq,
        sessionId: e.sessionId,
        eventType: e.eventType,
        payload,
        createdAt,
      });
      rawIdToWireIndex?.set(e.id, out.length - 1);
      continue;
    }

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
      rawIdToWireIndex?.set(e.id, out.length - 1);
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
      const prevItemId =
        typeof prev!.payload.itemId === 'string' && prev!.payload.itemId.trim()
          ? prev!.payload.itemId.trim()
          : null;
      const nextItemId =
        typeof payload.itemId === 'string' && payload.itemId.trim()
          ? payload.itemId.trim()
          : null;
      const prevPhase =
        typeof prev!.payload.phase === 'string' && prev!.payload.phase.trim()
          ? prev!.payload.phase.trim()
          : null;
      const nextPhase =
        typeof payload.phase === 'string' && payload.phase.trim()
          ? payload.phase.trim()
          : null;
      const itemBoundaryCompatible =
        (!prevItemId || !nextItemId || prevItemId === nextItemId) &&
        (!prevPhase || !nextPhase || prevPhase === nextPhase);

      if (itemBoundaryCompatible) {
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
        const resolvedItemId = nextItemId ?? prevItemId;
        const resolvedPhase = nextPhase ?? prevPhase;
        prev!.payload = {
          ...prev!.payload,
          text: prevText + nextText,
          coalesced: true,
          ...(resolvedItemId ? { itemId: resolvedItemId } : {}),
          ...(resolvedPhase ? { phase: resolvedPhase } : {}),
          streamStartedAt,
          streamFirstTextLen,
          streamChunkCount,
        };
        prev!.seq = seq;
        prev!.createdAt = createdAt;
        rawIdToWireIndex?.set(e.id, out.length - 1);
        continue;
      }
    }

    if (
      e.eventType === 'message' &&
      isPlainRecord(payload) &&
      payload.role !== 'user' &&
      Boolean(payload.delta)
    ) {
      payload = { ...payload, coalesced: true };
    }

    out.push({
      id: e.id,
      seq,
      sessionId: e.sessionId,
      eventType: e.eventType,
      payload,
      createdAt,
    });
    rawIdToWireIndex?.set(e.id, out.length - 1);
  }

  return out;
}
