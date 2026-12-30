import { isSideChannelSessionRole } from '../sessions/service.js';
import type { SessionRow, TaskRow } from '../db/schema.js';
import { redactSecrets } from '../external/transcript.js';
import { sliceUtf8Bytes } from '../sessions/wireProjection.js';
import type { DynamicHandoffEventInput } from './service.js';

export const LEDGER_REL_PATH = 'ledger.md';
export const LEDGER_FILE_PATH = '.agents/task/ledger.md';
export const LEDGER_NOTES_START = '<!-- cc-ledger:notes-start -->';
export const LEDGER_NOTES_END = '<!-- cc-ledger:notes-end -->';

const LEDGER_MAX_BYTES = 12_000;
const LEDGER_CMD_TAIL_CHARS = 320;

function isRateLimitBlockExhausted(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rl = raw as Record<string, unknown>;
  if (rl.spendControlReached === true || rl.spend_control_reached === true) return true;
  const reachedType = rl.rateLimitReachedType ?? rl.rate_limit_reached_type;
  if (typeof reachedType === 'string' && reachedType.trim() !== '') return true;
  const checkWindow = (win: unknown): boolean => {
    if (!win || typeof win !== 'object') return false;
    const w = win as Record<string, unknown>;
    const pct = Number(w.usedPercent ?? w.used_percent);
    return Number.isFinite(pct) && pct >= 100;
  };
  if (checkWindow(rl.primary) || checkWindow(rl.secondary)) return true;
  return false;
}

/**
 * Distinguishes genuine quota exhaustion / 429 `rate_limit` failure events from benign Codex
 * `account/rateLimits/updated` telemetry ticks (e.g. 2% used or custom-provider all-null rateLimits).
 */
export function isExhaustedRateLimitEventPayload(
  payload: Record<string, unknown> | null | undefined,
): boolean {
  const p = payload ?? {};
  if (p.willRetry === true || p.will_retry === true) return false;

  const hasTelemetryBlocks =
    'rateLimits' in p ||
    'rate_limits' in p ||
    'rateLimitsByLimitId' in p ||
    'rate_limits_by_limit_id' in p;
  const hasExplicitFailure =
    p.turnFailed === true ||
    p.error !== undefined ||
    p.failure !== undefined ||
    (typeof p.message === 'string' && p.message.trim() !== '');

  if (hasTelemetryBlocks && !hasExplicitFailure) {
    const single = p.rateLimits ?? p.rate_limits;
    if (isRateLimitBlockExhausted(single)) return true;
    const byId = p.rateLimitsByLimitId ?? p.rate_limits_by_limit_id;
    if (byId && typeof byId === 'object') {
      for (const blk of Object.values(byId as Record<string, unknown>)) {
        if (isRateLimitBlockExhausted(blk)) return true;
      }
    }
    return false;
  }

  return true;
}

export type LedgerRefreshTrigger =
  | 'turn_completed'
  | 'turn_failed'
  | 'executor_switch'
  | 'external_takeover'
  | 'manual_refresh'
  | 'notes_updated';

export interface TaskLedgerTodoItem {
  text: string;
  status: 'completed' | 'in_progress' | 'pending';
}

export interface TaskLedgerDiffFile {
  path?: string;
  additions?: number;
  deletions?: number;
}

export interface TaskLedgerSwitchEntry {
  fromHarness: string;
  toHarness: string;
}

export interface LedgerStopCause {
  kind: 'host_interrupted' | 'rate_limit' | 'failed' | 'interrupted' | 'cancelled' | 'error';
  reason: string;
  sessionId?: string | null;
  eventId?: string;
}

export interface TaskProgressLedgerInput {
  stopCause?: LedgerStopCause;
  task: TaskRow;
  events: DynamicHandoffEventInput[];
  importedEvents?: DynamicHandoffEventInput[];
  priorSessions?: SessionRow[];
  switches?: TaskLedgerSwitchEntry[];
  diffFiles?: TaskLedgerDiffFile[];
  existingLedgerMarkdown?: string | null;
  explicitNotes?: string | null;
  trigger?: LedgerRefreshTrigger;
  stopReason?: string;
  now?: Date;
}

export interface TaskProgressLedgerResult {
  stopCause: LedgerStopCause | null;
  markdown: string;
  preservedNotes: string;
  completedCount: number;
  pendingCount: number;
  changedFileCount: number;
  turnCount: number;
  estimatedTokens: number;
  byteLength: number;
}

const DEFAULT_NOTES_PLACEHOLDER =
  '- （可在此补充架构约束、已确认方案或待避坑点；系统自动刷新账本时会完整保留本区内容）';

const CLIP_MIDDLE_MARKER =
  '\n…（中间内容已按字节预算省略，已保留开头与末尾关键条款）…\n';

function sliceUtf8TailBytes(input: string, maxBytes: number): string {
  if (!input || maxBytes <= 0) return '';
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

/**
 * Clips text to a UTF-8 byte budget while preserving both opening context and the trailing
 * clauses, so acceptance requirements placed at the end of a long description/objective
 * survive budget enforcement instead of being dropped by a head-only slice.
 */
export function clipTextPreservingTail(
  raw: string,
  maxBytes: number,
  opts?: { headRatio?: number },
): string {
  const input = raw ?? '';
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(input, 'utf8');
  if (totalBytes <= maxBytes) return input;

  const markerBytes = Buffer.byteLength(CLIP_MIDDLE_MARKER, 'utf8');
  if (maxBytes <= markerBytes + 16) {
    const headBytes = Math.floor(maxBytes * 0.45);
    const tailBytes = maxBytes - headBytes;
    return `${sliceUtf8Bytes(input, headBytes).text}${sliceUtf8TailBytes(input, tailBytes)}`;
  }
  const usable = maxBytes - markerBytes;
  const headRatio = Math.min(0.8, Math.max(0.1, opts?.headRatio ?? 0.4));
  const headBytes = Math.floor(usable * headRatio);
  const tailBytes = usable - headBytes;
  const head = sliceUtf8Bytes(input, headBytes).text;
  const tail = sliceUtf8TailBytes(input, tailBytes);
  const result = `${head}${CLIP_MIDDLE_MARKER}${tail}`;
  if (Buffer.byteLength(result, 'utf8') <= maxBytes) return result;
  return sliceUtf8TailBytes(result, maxBytes);
}

export interface TaskLedgerAcceptanceCriterion {
  id?: string;
  title: string;
  passes?: boolean;
  evidence?: string;
}

/**
 * Renders acceptance criteria within a byte budget without dropping trailing items.
 * Truncation order: evidence -> per-title head/tail compression -> compact status prefix.
 */
export function renderAcceptanceCriteriaLines(
  criteria: TaskLedgerAcceptanceCriterion[],
  maxBytes: number,
): string[] {
  if (!Array.isArray(criteria) || criteria.length === 0) return [];
  const normalized = criteria.map((c, idx) => ({
    id: String(c.id ?? `ac-${idx + 1}`),
    title: String(c.title ?? ''),
    passes: Boolean(c.passes),
    evidence: typeof c.evidence === 'string' && c.evidence.trim() ? c.evidence.trim() : '',
  }));
  const budget = Math.max(200, maxBytes);
  const withEvidence = normalized.map(
    (c) =>
      `- [${c.passes ? 'x' : ' '}] \`${c.id}\` ${c.title}${c.evidence ? `（证据：${c.evidence}）` : ''}`,
  );
  if (Buffer.byteLength(withEvidence.join('\n'), 'utf8') <= budget) return withEvidence;

  const withoutEvidence = normalized.map((c) => `- [${c.passes ? 'x' : ' '}] \`${c.id}\` ${c.title}`);
  if (Buffer.byteLength(withoutEvidence.join('\n'), 'utf8') <= budget) return withoutEvidence;

  const newlineBytes = Math.max(0, normalized.length - 1);
  const prefixOf = (c: { id: string; passes: boolean }) => `- [${c.passes ? 'x' : ' '}] \`${c.id}\` `;
  const prefixBytes = normalized.reduce((acc, c) => acc + Buffer.byteLength(prefixOf(c), 'utf8'), 0);
  const minTitleBytes = 16;
  if (prefixBytes + newlineBytes + minTitleBytes * normalized.length <= budget) {
    const perTitleBytes = Math.floor((budget - prefixBytes - newlineBytes) / normalized.length);
    return normalized.map((c) => `${prefixOf(c)}${clipTextPreservingTail(c.title, perTitleBytes)}`);
  }

  // Very tight budget (e.g. max 24 long-id criteria): drop ids and fairly compress every title,
  // keeping each status mark present instead of slicing off trailing criteria.
  const compactPrefix = (c: { passes: boolean }) => `- [${c.passes ? 'x' : ' '}] `;
  const compactPrefixBytes = normalized.reduce(
    (acc, c) => acc + Buffer.byteLength(compactPrefix(c), 'utf8'),
    0,
  );
  const perTitleBytes = Math.floor((budget - compactPrefixBytes - newlineBytes) / normalized.length);
  const compact = normalized.map((c) =>
    perTitleBytes > 0
      ? `${compactPrefix(c)}${clipTextPreservingTail(c.title, perTitleBytes)}`
      : compactPrefix(c).trimEnd(),
  );
  const compactText = compact.join('\n');
  if (Buffer.byteLength(compactText, 'utf8') <= budget) return compact;
  return [sliceUtf8TailBytes(compactText, budget)];
}

/**
 * Extracts the human/agent-maintained notes block delimited by HTML markers so automatic
 * ledger refreshes never clobber pinned decisions or manual constraints.
 */
export function extractPreservedLedgerNotes(markdown?: string | null): string {
  if (!markdown || typeof markdown !== 'string') return '';
  const startIdx = markdown.indexOf(LEDGER_NOTES_START);
  if (startIdx < 0) return '';
  const afterStart = startIdx + LEDGER_NOTES_START.length;
  const endIdx = markdown.indexOf(LEDGER_NOTES_END, afterStart);
  if (endIdx < 0) return '';
  const body = markdown.slice(afterStart, endIdx).trim();
  if (!body || body === DEFAULT_NOTES_PLACEHOLDER) return '';
  return body;
}

function normalizeTodoStatus(raw: unknown): 'completed' | 'in_progress' | 'pending' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'completed' || s === 'done' || s === 'finished') return 'completed';
  if (s === 'in_progress' || s === 'in-progress' || s === 'running' || s === 'active') return 'in_progress';
  return 'pending';
}

function parseTodoArray(raw: unknown): TaskLedgerTodoItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskLedgerTodoItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const text =
      typeof o.content === 'string' && o.content.trim()
        ? o.content.trim()
        : typeof o.step === 'string' && o.step.trim()
          ? o.step.trim()
          : typeof o.title === 'string' && o.title.trim()
            ? o.title.trim()
            : typeof o.text === 'string' && o.text.trim()
              ? o.text.trim()
              : '';
    if (!text) continue;
    out.push({
      text: redactSecrets(text.replace(/\s+/g, ' ').slice(0, 180)),
      status: normalizeTodoStatus(o.status),
    });
  }
  return out;
}

function extractTodosFromPayload(payload: Record<string, unknown>): TaskLedgerTodoItem[] {
  const direct = parseTodoArray(payload.todos ?? payload.plan);
  if (direct.length > 0) return direct;

  for (const key of ['input', 'rawInput', 'args', 'arguments']) {
    const nested = payload[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const obj = nested as Record<string, unknown>;
      const found = parseTodoArray(obj.todos ?? obj.plan);
      if (found.length > 0) return found;
    } else if (typeof nested === 'string' && nested.includes('todos')) {
      try {
        const parsed = JSON.parse(nested) as Record<string, unknown>;
        const found = parseTodoArray(parsed.todos ?? parsed.plan);
        if (found.length > 0) return found;
      } catch {
        // ignore non-JSON strings
      }
    }
  }
  return [];
}

function extractMarkdownChecklists(text: string): TaskLedgerTodoItem[] {
  const out: TaskLedgerTodoItem[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*[-*]\s+\[([ xX~])\]\s+(.+?)\s*$/);
    if (!m) continue;
    const mark = m[1].toLowerCase();
    const body = m[2].replace(/\s+/g, ' ').trim();
    if (!body || body.length < 3) continue;
    out.push({
      text: redactSecrets(body.slice(0, 180)),
      status: mark === 'x' ? 'completed' : mark === '~' ? 'in_progress' : 'pending',
    });
  }
  return out;
}

function summarizeFirstLine(raw: string, maxChars = 160): string {
  const cleaned = redactSecrets(
    raw
      .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image]')
      .replace(/```[\s\S]*?```/g, ' [code] ')
      .trim(),
  );
  const firstLine =
    cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1)}…`;
}

function summarizeAssistantConclusion(raw: string, maxChars = 240): string {
  const cleaned = redactSecrets(
    raw
      .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image]')
      .replace(/```[\s\S]*?```/g, '')
      .trim(),
  );
  const nonEmptyLines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('<!--'));
  if (nonEmptyLines.length === 0) return '';
  // Prefer the first substantive summary line + last line if distinct
  const head = nonEmptyLines[0];
  const tail = nonEmptyLines[nonEmptyLines.length - 1];
  const combined =
    nonEmptyLines.length > 1 && tail !== head && head.length < 140
      ? `${head} … ${tail}`
      : head;
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars - 1)}…`;
}

function sortEventsChronologically(list: DynamicHandoffEventInput[]): DynamicHandoffEventInput[] {
  return [...list].sort((a, b) => {
    const ta = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
    const tb = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
}

function formatLineage(task: TaskRow, priorSessions: SessionRow[], switches: TaskLedgerSwitchEntry[]): string {
  const hops: string[] = [];
  const pushHop = (label: string) => {
    if (!label) return;
    if (hops[hops.length - 1] !== label) hops.push(label);
  };
  if (switches.length > 0) {
    for (const sw of switches) {
      pushHop(sw.fromHarness);
      pushHop(sw.toHarness);
    }
  } else if (priorSessions.length > 0) {
    for (const s of priorSessions) {
      if (s.role === 'supervisor') continue;
      pushHop(s.harness);
    }
  }
  pushHop(task.harness);
  return hops.join(' → ');
}

function triggerLabel(trigger?: LedgerRefreshTrigger): string {
  switch (trigger) {
    case 'turn_completed':
      return '回合完成自动刷新';
    case 'turn_failed':
      return '回合中断/限流自动快照';
    case 'executor_switch':
      return '跨引擎切换前刷新';
    case 'external_takeover':
      return '外部会话跨引擎接管生成';
    case 'notes_updated':
      return '更新人工备忘';
    case 'manual_refresh':
    default:
      return '手动刷新';
  }
}

/**
 * Synthesizes the structured, bounded Task Progress Ledger (`.agents/task/ledger.md`)
 * from task metadata, pre-takeover imported messages, live host events, and live git diff.
 * Designed as the durable source of truth across Codex / Droid / Antigravity / Claude / DSH switches.
 */
export function buildTaskProgressLedger(input: TaskProgressLedgerInput): TaskProgressLedgerResult {
  const now = input.now ?? new Date();
  const imported = sortEventsChronologically(input.importedEvents ?? []);
  const live = sortEventsChronologically(input.events ?? []);
  const allEvents = [...imported, ...live];
  const sideSessions = new Set(
    input.priorSessions?.filter(s => isSideChannelSessionRole(s.role)).map(s => s.id),
  );

  interface TurnSummary {
    user: string;
    assistant: string;
    hadError: boolean;
    hadRateLimit: boolean;
  }
  const turns: TurnSummary[] = [];
  let latestExplicitTodos: TaskLedgerTodoItem[] = [];
  let latestMarkdownTodos: TaskLedgerTodoItem[] = [];
  const commandRecords: Array<{ command: string; failed: boolean; tail: string }> = [];
  const errors: string[] = [];
  let stopCause: LedgerStopCause | null = null;
  let sessionId: string | null | undefined;
  let confirmedIdle = false;
  let lastRateLimitMsg = '';
  let lastErrorMsg = '';
  let lastToolCallSummary = '';
  let lastToolCallCategory = '';
  let lastToolCompleted = true;

  const ensureTurn = (): TurnSummary => {
    if (turns.length === 0) {
      turns.push({ user: '', assistant: '', hadError: false, hadRateLimit: false });
    }
    return turns[turns.length - 1];
  };

  for (const ev of allEvents) {
    if (ev.eventType === 'reasoning') continue;
    if (ev.sessionId && sideSessions.has(ev.sessionId)) continue;
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;

    if (p.systemEvent === true || p.origin === 'system' || p.crossSession) continue;
    if ((ev.sessionId && sessionId && ev.sessionId !== sessionId) ||
        (ev.eventType === 'message' && p.role === 'user')) {
      stopCause = null;
      lastRateLimitMsg = '';
      lastErrorMsg = '';
      confirmedIdle = false;
      lastToolCompleted = true;
      lastToolCallSummary = '';
      lastToolCallCategory = '';
    }
    sessionId = ev.sessionId ?? sessionId;
    const markStopped = (kind: LedgerStopCause['kind'], reason: string) => {
      confirmedIdle = false;
      stopCause = { kind, reason: redactSecrets(reason.slice(0, 320)), sessionId, eventId: ev.id };
      const turn = ensureTurn();
      turn.hadError = true;
      turn.hadRateLimit = kind === 'rate_limit';
    };
    if (ev.eventType === 'status') {
      if (p.kind === 'host_interrupted' || p.status === 'host_interrupted') {
        markStopped('host_interrupted', String(p.reason || 'host_interrupted'));
      } else if (p.status === 'failed' || p.status === 'interrupted' || p.status === 'cancelled') {
        const reason = String(p.reason || p.error || p.message || p.status);
        // A generic terminal frame may follow an error with a more precise reason in this turn.
        if (p.status !== 'failed' || !stopCause || p.reason || p.error || p.message) {
          markStopped(p.reason === 'rate_limit' ? 'rate_limit' : p.status, reason);
        }
      } else if (p.kind === 'turn_failed' || p.turn === 'failed' || p.turn === 'interrupted' || p.turn === 'cancelled') {
        const kind = p.turn === 'interrupted' || p.turn === 'cancelled' ? p.turn : 'failed';
        markStopped(p.reason === 'rate_limit' ? 'rate_limit' : kind, String(p.reason || p.message || kind));
      } else if (p.status === 'idle' && (p.turn === 'completed' || p.turn === 'success')) {
        confirmedIdle = true;
        stopCause = null;
        lastRateLimitMsg = '';
        lastErrorMsg = '';
        lastToolCompleted = true;
        const turn = turns.at(-1);
        if (turn) turn.hadError = turn.hadRateLimit = false;
      }
    } else if (ev.eventType === 'message') {
      const rawText = typeof p.text === 'string' ? p.text : '';
      if (!rawText.trim()) continue;
      if (p.role === 'user') {
        turns.push({
          user: rawText.trim(),
          assistant: '',
          hadError: false,
          hadRateLimit: false,
        });
      } else {
        const cur = ensureTurn();
        if (p.delta) {
          cur.assistant += rawText;
        } else {
          cur.assistant = cur.assistant ? `${cur.assistant}\n${rawText}` : rawText;
        }
        const mdTodos = extractMarkdownChecklists(cur.assistant);
        if (mdTodos.length > 0) {
          latestMarkdownTodos = mdTodos;
        }
      }
    } else if (ev.eventType === 'tool_call') {
      const todos = extractTodosFromPayload(p);
      if (todos.length > 0) {
        latestExplicitTodos = todos;
      }
      const tName =
        typeof p.summary === 'string' && p.summary.trim()
          ? p.summary.trim()
          : typeof p.toolName === 'string' && p.toolName.trim()
            ? p.toolName.trim()
            : '';
      if (tName) {
        lastToolCallSummary = redactSecrets(tName.replace(/\s+/g, ' ').slice(0, 180));
        lastToolCallCategory = typeof p.category === 'string' ? p.category : 'other';
        lastToolCompleted = false;
      }
    } else if (ev.eventType === 'tool_result') {
      lastToolCompleted = true;
      const todos = extractTodosFromPayload(p);
      if (todos.length > 0) {
        latestExplicitTodos = todos;
      }
      const cat = String(p.category ?? 'other');
      if (cat === 'read') continue;
      const summary =
        typeof p.summary === 'string' && p.summary.trim()
          ? p.summary.trim()
          : typeof p.toolName === 'string' && p.toolName.trim()
            ? p.toolName.trim()
            : '';
      const rawOut =
        typeof p.outputPreview === 'string'
          ? p.outputPreview
          : typeof p.output === 'string'
            ? p.output
            : '';
      const isError = Boolean(p.isError);
      if (isError && (summary || rawOut)) {
        const msg = redactSecrets(`[工具失败] ${summary || 'tool'}: ${rawOut.replace(/\s+/g, ' ').slice(0, 260)}`);
        errors.push(msg);
        lastErrorMsg = msg;
        if (turns.length > 0) turns[turns.length - 1].hadError = true;
      }
      if (cat === 'command' && (summary || rawOut.trim())) {
        const cleanOut = redactSecrets(rawOut.trim());
        const tail =
          cleanOut.length > LEDGER_CMD_TAIL_CHARS
            ? `…${cleanOut.slice(-LEDGER_CMD_TAIL_CHARS)}`
            : cleanOut;
        commandRecords.push({
          command: redactSecrets(summary || 'command').slice(0, 140),
          failed: isError,
          tail: tail.replace(/\r?\n/g, ' | '),
        });
      }
    } else if (ev.eventType === 'rate_limit') {
      if (!isExhaustedRateLimitEventPayload(p)) continue;
      const msg =
        typeof p.message === 'string' && p.message.trim()
          ? p.message.trim()
          : typeof p.error === 'string' && p.error.trim()
            ? p.error.trim()
            : '上游订阅额度耗尽或触发速率限制 (rate_limit)';
      const clean = redactSecrets(`[额度耗尽 / Rate Limit] ${msg.slice(0, 320)}`);
      errors.push(clean);
      lastRateLimitMsg = clean;
      markStopped('rate_limit', clean);
      if (turns.length > 0) {
        turns[turns.length - 1].hadRateLimit = true;
        turns[turns.length - 1].hadError = true;
      }
    } else if (ev.eventType === 'error') {
      if (p.willRetry === true || p.will_retry === true) continue;
      const nestedErrMsg =
        p.error && typeof p.error === 'object' && typeof (p.error as Record<string, unknown>).message === 'string'
          ? String((p.error as Record<string, unknown>).message).trim()
          : '';
      const msg =
        typeof p.message === 'string' && p.message.trim()
          ? p.message.trim()
          : typeof p.error === 'string' && p.error.trim()
            ? p.error.trim()
            : nestedErrMsg;
      if (msg) {
        const clean = redactSecrets(msg.replace(/\s+/g, ' ').slice(0, 320));
        errors.push(clean);
        lastErrorMsg = clean;
        markStopped('error', clean);
      } else {
        markStopped('error', 'error');
      }
    }
  }
  const currentCause = input.stopCause &&
    (!input.stopCause.sessionId || !sessionId || input.stopCause.sessionId === sessionId)
    ? input.stopCause : null;
  const failedStatus = input.task.status === 'failed' || input.task.status === 'cancelled';
  const fallback: LedgerStopCause | null = failedStatus || input.trigger === 'turn_failed'
    ? {
        kind: input.task.status === 'cancelled' ? 'cancelled' : 'failed',
        reason: redactSecrets(input.stopReason || (failedStatus ? input.task.status : 'turn_failed')),
        sessionId,
      }
    : null;
  const cause = stopCause ?? (confirmedIdle ? null : currentCause ?? fallback);

  // Build Checklist: prefer structured todo tool items > assistant markdown checklists > turn-level trajectory
  let checklist: TaskLedgerTodoItem[] =
    latestExplicitTodos.length > 0
      ? latestExplicitTodos
      : latestMarkdownTodos.length > 0
        ? latestMarkdownTodos
        : [];

  if (checklist.length === 0 && turns.length > 0) {
    checklist = turns
      .filter((t) => t.user.length > 0)
      .slice(-10)
      .map((t, idx, arr) => {
        const isLast = idx === arr.length - 1;
        const label = summarizeFirstLine(t.user, 140);
        if (t.hadRateLimit || t.hadError || (isLast && cause)) {
          return { text: `${label}（执行中断，待继续）`, status: 'in_progress' as const };
        }
        if (t.assistant.trim().length > 0 && (!isLast || input.task.status !== 'running' || confirmedIdle)) {
          return { text: label, status: 'completed' as const };
        }
        return { text: label, status: isLast ? ('in_progress' as const) : ('pending' as const) };
      });
  }

  if (cause && checklist.every((item) => item.status === 'completed')) {
    checklist.push({ text: '核验中断前的执行结果并继续剩余工作', status: 'in_progress' });
  }
  const completedTodos = checklist.filter((t) => t.status === 'completed');
  const pendingTodos = checklist.filter((t) => t.status !== 'completed');

  // Sort diff files by total churn descending
  const sortedDiffFiles = [...(input.diffFiles ?? [])]
    .filter((f) => f && typeof f.path === 'string' && f.path.trim().length > 0)
    .sort((a, b) => (b.additions ?? 0) + (b.deletions ?? 0) - ((a.additions ?? 0) + (a.deletions ?? 0)));
  const totalAdd = sortedDiffFiles.reduce((acc, f) => acc + (f.additions ?? 0), 0);
  const totalDel = sortedDiffFiles.reduce((acc, f) => acc + (f.deletions ?? 0), 0);

  // Deduplicate commands keeping most recent occurrence
  const recentCommands: Array<{ command: string; failed: boolean; tail: string }> = [];
  const seenCmds = new Set<string>();
  for (let i = commandRecords.length - 1; i >= 0 && recentCommands.length < 6; i--) {
    const rec = commandRecords[i];
    const key = rec.command.toLowerCase();
    if (seenCmds.has(key)) continue;
    seenCmds.add(key);
    recentCommands.unshift(rec);
  }

  // Deduplicate errors keeping most recent 5
  const recentErrors: string[] = [];
  const seenErrs = new Set<string>();
  for (let i = errors.length - 1; i >= 0 && recentErrors.length < 5; i--) {
    const err = errors[i];
    if (seenErrs.has(err)) continue;
    seenErrs.add(err);
    recentErrors.unshift(err);
  }

  const preservedNotes =
    typeof input.explicitNotes === 'string'
      ? input.explicitNotes.trim()
      : extractPreservedLedgerNotes(input.existingLedgerMarkdown);

  const lastTurn = turns[turns.length - 1];
  let stopPointLine = '当前处于安全停靠点，可直接继续下一项待办。';
  if (input.stopReason?.trim()) {
    stopPointLine = redactSecrets(input.stopReason.trim());
  } else if (cause && cause.kind !== 'rate_limit') {
    stopPointLine = `本轮中断（${cause.reason}），请核验部分输出并继续未完成项。`;
  } else if (cause?.kind === 'rate_limit' || lastTurn?.hadRateLimit || lastRateLimitMsg) {
    const interruptedCmd = lastTurn?.user ? `，待续指令：「${summarizeFirstLine(lastTurn.user, 120)}」` : '';
    stopPointLine = `因原引擎额度耗尽 / 限流中断${interruptedCmd}。`;
  } else if (cause || lastTurn?.hadError) {
    const interruptedCmd = lastTurn?.user ? `，上一条指令：「${summarizeFirstLine(lastTurn.user, 120)}」` : '';
    stopPointLine = `上一轮因错误中断${interruptedCmd}（详见下方报错区）。`;
  } else if (lastTurn?.assistant) {
    stopPointLine = `上一轮已收口：${summarizeAssistantConclusion(lastTurn.assistant, 200)}`;
  }

  const lineage = formatLineage(input.task, input.priorSessions ?? [], input.switches ?? []);

  const rawDescription = input.task.description?.trim() || input.task.title;
  const goalContract = input.task.goalJson;
  const rawObjective = goalContract?.objective ?? '';
  const goalCriteria = Array.isArray(goalContract?.acceptanceCriteria)
    ? goalContract!.acceptanceCriteria
    : [];

  const notesBodyRaw = preservedNotes || DEFAULT_NOTES_PLACEHOLDER;
  const maxNotesBytes = Math.max(1_200, LEDGER_MAX_BYTES - 5_000);
  const notesBody =
    Buffer.byteLength(notesBodyRaw, 'utf8') > maxNotesBytes
      ? clipTextPreservingTail(notesBodyRaw, maxNotesBytes)
      : notesBodyRaw;
  const notesText = [
    '## 7. 人工 / Agent 关键决策与备忘（保留区）',
    LEDGER_NOTES_START,
    notesBody,
    LEDGER_NOTES_END,
    '',
    '> 约束：严禁执行系统关机/重启命令；`.agents/task/` 已自动排除出 git 提交。如完成重要阶段或发现关键踩坑，欢迎直接更新本文件保留区。',
  ].join('\n');
  const notesBytes = Buffer.byteLength(notesText, 'utf8');

  // Reserve ledger budget for the current task goal + acceptance criteria ahead of lower-priority sections.
  const goalBudget = Math.max(3_500, Math.min(8_800, LEDGER_MAX_BYTES - notesBytes - 1_800));
  const goalContractFixedLines = goalContract
    ? [
        `## 1b. 目标模式契约 (Goal Mode · ${goalContract.status} · 第 ${goalContract.currentIteration}/${goalContract.maxIterations} 轮 · 验收 ${goalCriteria.filter((c) => c.passes).length}/${goalCriteria.length})`,
        ...(goalContract.verifyCommand ? [`- **硬验证门禁**: \`${goalContract.verifyCommand}\``] : []),
      ]
    : [];
  const goalFixedBytes =
    goalContract && goalContractFixedLines.length > 0
      ? Buffer.byteLength(goalContractFixedLines.join('\n'), 'utf8') +
        Buffer.byteLength('- **锁定目标**: ', 'utf8') +
        64
      : 0;
  const criteriaBudget = Math.max(
    600,
    Math.min(
      5_000,
      Math.floor(goalBudget * 0.55),
      Math.max(600, goalBudget - goalFixedBytes - 800),
    ),
  );
  const criteriaLines = renderAcceptanceCriteriaLines(goalCriteria, criteriaBudget);
  const criteriaBytes = Buffer.byteLength(criteriaLines.join('\n'), 'utf8');

  let renderedDescription = rawDescription;
  let renderedObjective = rawObjective;
  if (goalContract) {
    const remainingForText = Math.max(120, goalBudget - criteriaBytes - goalFixedBytes);
    const descBytes = Buffer.byteLength(rawDescription, 'utf8');
    const objBytes = Buffer.byteLength(rawObjective, 'utf8');
    if (descBytes + objBytes > remainingForText) {
      const minShare = Math.min(600, Math.floor(remainingForText / 2));
      let objShare =
        objBytes === 0
          ? 0
          : Math.min(objBytes, Math.max(minShare, Math.floor(remainingForText * 0.45)));
      let descShare = remainingForText - objShare;
      if (descBytes < descShare) {
        descShare = descBytes;
        objShare = Math.min(objBytes, remainingForText - descShare);
      } else if (objBytes < objShare) {
        objShare = objBytes;
        descShare = Math.min(descBytes, remainingForText - objShare);
      }
      if (objBytes > objShare) {
        renderedObjective = clipTextPreservingTail(rawObjective, objShare);
      }
      if (descBytes > descShare) {
        renderedDescription = clipTextPreservingTail(rawDescription, descShare);
      }
    }
  } else {
    const remainingForText = Math.max(600, goalBudget);
    if (Buffer.byteLength(rawDescription, 'utf8') > remainingForText) {
      renderedDescription = clipTextPreservingTail(rawDescription, remainingForText);
    }
  }

  const headerLines: string[] = [
    `# CC-AGENT 任务进度账本 (${input.task.id})`,
    '',
    `- **任务标题**: ${input.task.title}`,
    `- **当前执行器**: \`${input.task.harness}\` / \`${input.task.model || 'default'}\`${input.task.effort ? ` (effort: \`${input.task.effort}\`)` : ''}`,
    `- **接力轨迹**: ${lineage}`,
    `- **分支 / 工作区**: \`${input.task.branchName ?? input.task.baseBranch}\` (\`${input.task.worktreePath ?? ''}\`)`,
    `- **更新时间**: ${now.toISOString()}（${triggerLabel(input.trigger)} · 累计 ${turns.length} 轮）`,
    '',
    '## 1. 原始任务目标',
    renderedDescription,
    '',
  ];

  const goalContractLines: string[] = goalContract
    ? [
        goalContractFixedLines[0]!,
        `- **锁定目标**: ${renderedObjective || renderedDescription}`,
        ...goalContractFixedLines.slice(1),
        ...criteriaLines,
        '',
      ]
    : [];

  const middleLines: string[] = ['## 2. 进度清单（Checklist）'];

  if (completedTodos.length === 0 && pendingTodos.length === 0) {
    middleLines.push('- （尚无结构化进度条目，请结合当前工作区代码与下方里程碑推进）');
  } else {
    for (const item of completedTodos.slice(-15)) {
      middleLines.push(`- [x] ${item.text}`);
    }
    for (const item of pendingTodos.slice(0, 15)) {
      const tag = item.status === 'in_progress' ? ' *(进行中)*' : '';
      middleLines.push(`- [ ] ${item.text}${tag}`);
    }
  }

  middleLines.push('', '## 3. 工作区文件变更（实时 git diff）');
  if (sortedDiffFiles.length > 0) {
    middleLines.push(`共 ${sortedDiffFiles.length} 个未提交文件变更（+${totalAdd} / -${totalDel}）：`);
    for (const f of sortedDiffFiles.slice(0, 35)) {
      middleLines.push(`- \`${f.path}\` (+${f.additions ?? 0} / -${f.deletions ?? 0})`);
    }
    if (sortedDiffFiles.length > 35) {
      middleLines.push(`- …其余 ${sortedDiffFiles.length - 35} 个文件请执行 \`git status --short\` 查看`);
    }
  } else {
    middleLines.push('- （当前工作区尚无未提交改动，或改动已提交）');
  }

  if (recentCommands.length > 0) {
    middleLines.push('', '## 4. 关键验证命令与结果');
    for (const cmd of recentCommands) {
      const icon = cmd.failed ? '❌' : '✅';
      middleLines.push(`- ${icon} \`${cmd.command}\`${cmd.tail ? ` — ${cmd.tail}` : ''}`);
    }
  }

  middleLines.push('', '## 5. 近期里程碑与最新停靠点', `- **当前停靠点**: ${stopPointLine}`);
  const milestoneTurns = turns.filter((t) => t.user || t.assistant).slice(-4);
  for (let i = 0; i < milestoneTurns.length; i++) {
    const t = milestoneTurns[i];
    const turnNum = turns.length - milestoneTurns.length + i + 1;
    const u = t.user ? summarizeFirstLine(t.user, 130) : '（系统推进）';
    const a = t.assistant
      ? summarizeAssistantConclusion(t.assistant, 180)
      : t.hadRateLimit
        ? '（因额度耗尽中断，未输出回复）'
        : t.hadError
          ? '（执行出错中断）'
          : '（等待响应）';
    middleLines.push(`- **第 ${turnNum} 轮**: 用户「${u}」 → ${a}`);
  }

  if (recentErrors.length > 0) {
    middleLines.push('', '## 6. 近期报错与阻塞项');
    for (const err of recentErrors) {
      middleLines.push(`- ${err}`);
    }
  }

  const isInterruptedMidTurn = Boolean(
    cause ||
      lastTurn?.hadRateLimit ||
      lastTurn?.hadError ||
      lastRateLimitMsg ||
      !lastToolCompleted,
  );
  if (isInterruptedMidTurn) {
    middleLines.push('', '## 中断现场 (Interrupted Turn State)');
    middleLines.push(`- **中断原因**: ${cause?.reason || input.stopReason || lastRateLimitMsg || lastErrorMsg || '上一回合在执行中途异常终止'}`);
    if (lastToolCallSummary) {
      middleLines.push(
        `- **中断前最后操作**: \`${lastToolCallSummary}\`${lastToolCallCategory ? ` (${lastToolCallCategory})` : ''}${!lastToolCompleted ? ' — **尚未收到工具完成回报，可能留有半成品改动**' : ''}`,
      );
    }
    if (sortedDiffFiles.length > 0) {
      const sample = sortedDiffFiles
        .slice(0, 8)
        .map((f) => `\`${f.path}\``)
        .join('、');
      middleLines.push(`- **接手核验建议**: 请先检查 ${sample} 的磁盘内容与编译/测试状态，确认无残缺后再继续推进剩余待办，严禁从头重做已完成项。`);
    }
  }

  const prefixText = [...headerLines, ...goalContractLines].join('\n').replace(/\n+$/, '');
  let middleText = middleLines.join('\n').trimEnd();
  const notesClean = notesText.trim();
  const fixedBytes = Buffer.byteLength(prefixText, 'utf8') + Buffer.byteLength(notesClean, 'utf8') + 4;
  const middleBudget = LEDGER_MAX_BYTES - fixedBytes;
  if (Buffer.byteLength(middleText, 'utf8') > middleBudget) {
    if (middleBudget > 160) {
      const truncateMarker =
        '\n- （其余低优先级进度条目已按账本字节预算省略，任务目标与验收条款已优先保留）';
      const markerBytes = Buffer.byteLength(truncateMarker, 'utf8');
      const bodyBudget = Math.max(0, middleBudget - markerBytes);
      const trimmed = bodyBudget > 0 ? sliceUtf8Bytes(middleText, bodyBudget).text.trimEnd() : '';
      middleText = trimmed ? `${trimmed}${truncateMarker}` : truncateMarker.trimStart();
    } else {
      middleText = '';
    }
  }

  const finalMarkdown =
    [prefixText, middleText, notesClean].filter((block) => block.length > 0).join('\n\n') + '\n';

  const byteLength = Buffer.byteLength(finalMarkdown, 'utf8');
  return {
    stopCause: cause,
    markdown: finalMarkdown,
    preservedNotes,
    completedCount: completedTodos.length,
    pendingCount: pendingTodos.length,
    changedFileCount: sortedDiffFiles.length,
    turnCount: turns.length,
    estimatedTokens: Math.ceil(byteLength / 4),
    byteLength,
  };
}
