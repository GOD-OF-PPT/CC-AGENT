import type { HarnessKind } from '@cc-agent/protocol';
import type { TaskDetailResponse } from './api';

export type TpsPhase = 'idle' | 'waiting' | 'streaming' | 'tool';

export interface ModelTpsSnapshot {
  taskId?: string | null;
  modelKey: string;
  harness: HarnessKind;
  model: string;
  channelId: string | null;
  phase: TpsPhase;
  /**
   * Primary headline TPS:
   * - While streaming: live sliding-window EMA pure decode TPS (`1 / ITL`).
   * - When settled/idle: authoritative turn Decode TPS (`(N - N_first) / (T_last - T_first)`),
   *   falling back to `effectiveTps` for single-chunk non-streaming turns.
   */
  currentTps: number | null;
  /** Highest sliding-window pure decode TPS observed during the turn. */
  peakTps: number | null;
  /** Turn pure Decode TPS (`1 / TPOT`, excluding TTFT and tool execution pauses). */
  averageTps: number | null;
  /** End-to-end effective throughput (output tokens / net model inference time including TTFT, excluding tool/approval waits). */
  effectiveTps: number | null;
  /** Rounded output token count for the current/latest turn. */
  outputTokens: number;
  /** True when calibrated from an authoritative `usage` output token count. */
  exactTokens: boolean;
  /** Pure active model decoding duration in ms (sum of `[T_first, T_last]` streamed spans, excluding TTFT and pauses). */
  activeDecodeMs: number;
  /** Time-to-first-token in ms from turn start when measured. */
  ttftMs: number | null;
  updatedAtMs: number;
  /** True when reconstructed from persisted/coalesced task history rather than live WS events. */
  isHistorical?: boolean;
}

export interface UsageOutputTokensInfo {
  turnOutputTokens?: number;
  threadTotalOutputTokens?: number;
  lastCallOutputTokens?: number;
}

export const TPS_WINDOW_MS = 2500;
export const TPS_MIN_BURST_SPAN_MS = 160;
export const TPS_BURST_PAUSE_GAP_MS = 1800;

export function buildModelTpsKey(
  harness: HarnessKind,
  model: string | null | undefined,
  channelId?: string | null,
): string {
  const ch = (channelId ?? '').trim() || 'native';
  const mdl = (model ?? '').trim().toLowerCase() || 'default';
  return `${harness}::${ch}::${mdl}`;
}

export function createIdleSessionTpsSnapshot(params: {
  taskId?: string | null;
  harness: HarnessKind;
  model: string;
  channelId?: string | null;
  phase?: TpsPhase;
  nowMs?: number;
}): ModelTpsSnapshot {
  const channelId = params.channelId?.trim() || null;
  const model = params.model.trim();
  return {
    taskId: params.taskId ?? null,
    modelKey: buildModelTpsKey(params.harness, model, channelId),
    harness: params.harness,
    model,
    channelId,
    phase: params.phase ?? 'idle',
    currentTps: null,
    peakTps: null,
    averageTps: null,
    effectiveTps: null,
    outputTokens: 0,
    exactTokens: false,
    activeDecodeMs: 0,
    ttftMs: null,
    updatedAtMs: params.nowMs ?? Date.now(),
  };
}

export function formatTpsNumber(tps: number | null | undefined): string {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) {
    return '—';
  }
  if (tps >= 100) {
    return String(Math.round(tps));
  }
  return tps.toFixed(1);
}

/**
 * Merges overlapping `[startMs, endMs]` pause intervals (e.g. parallel tool executions)
 * and returns the total union duration in ms so concurrent tools are never double-subtracted.
 */
export function mergeTimeIntervals(intervals: ReadonlyArray<readonly [number, number]>): number {
  const valid: Array<[number, number]> = [];
  for (const [s, e] of intervals) {
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      valid.push([s, e]);
    }
  }
  if (valid.length === 0) return 0;
  valid.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curS = valid[0]![0];
  let curE = valid[0]![1];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i]!;
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

const BPE_SEGMENT_RE =
  /[ \t]{2,}|===|!==|=>|->|<=|>=|&&|\|\||\.\.\.|::|==|!=|\+=|-=|\*\*| ?(?:[A-Z]?[a-z]+|[A-Z]+(?![a-z]))| ?[0-9]{1,3}|[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]|\r?\n|[ \t]|[^\s]/gu;

function resolveCjkTokenWeight(harness?: HarnessKind, model?: string): number {
  if (harness === 'claude' || /claude|opus|sonnet|haiku/i.test(model ?? '')) {
    return 0.82;
  }
  if (harness === 'dsh' || /deepseek/i.test(model ?? '')) {
    return 0.58;
  }
  return 0.65;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/**
 * BPE-aligned pre-tokenizer estimator (`o200k_base` / Claude / DeepSeek style):
 * - Collapses multi-space code indentation runs (1 token per 4 spaces)
 * - Treats multi-char operators (`===`, `=>`, `&&`, etc.) as 1 token
 * - Splits camelCase/PascalCase words while absorbing optional leading single space
 * - Groups 1–3 digits per token and applies model-family CJK token density weights.
 */
export function estimateTextTokens(
  text: string,
  harness?: HarnessKind,
  model?: string,
): number {
  if (!text) return 0;
  const cjkWeight = resolveCjkTokenWeight(harness, model);
  let total = 0;
  let match: RegExpExecArray | null;
  BPE_SEGMENT_RE.lastIndex = 0;
  while ((match = BPE_SEGMENT_RE.exec(text)) !== null) {
    const seg = match[0];
    const len = seg.length;
    const firstCp = seg.codePointAt(0) ?? 0;

    if (len >= 2 && (firstCp === 0x20 || firstCp === 0x09) && (seg.charCodeAt(1) === 0x20 || seg.charCodeAt(1) === 0x09)) {
      total += Math.ceil(len / 4);
      continue;
    }
    if (len === 1 && (firstCp === 0x20 || firstCp === 0x09)) {
      total += 0.25;
      continue;
    }
    if (seg === '\n' || seg === '\r\n') {
      total += 0.5;
      continue;
    }
    if (len === 1 && isCjkCodePoint(firstCp)) {
      total += cjkWeight;
      continue;
    }
    // Leading-space + ASCII word/number or bare ASCII word/number
    const startIdx = firstCp === 0x20 ? 1 : 0;
    const coreFirst = seg.charCodeAt(startIdx);
    const isAsciiLetter =
      (coreFirst >= 0x41 && coreFirst <= 0x5a) || (coreFirst >= 0x61 && coreFirst <= 0x7a);
    if (isAsciiLetter) {
      const wordLen = len - startIdx;
      total += wordLen <= 10 ? 1 : Math.ceil(wordLen / 6);
      continue;
    }
    // Digit chunk (1-3 digits), multi-char operator, or single punctuation/non-ASCII symbol
    total += 1;
  }
  return total;
}

function positiveNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Extracts explicit output token counts from Codex / Claude / Droid / Antigravity `usage` payloads.
 * Returns null for context-only payloads (e.g. DSH `{ update: { used, size } }`).
 */
export function extractUsageOutputTokens(
  payload: Record<string, unknown> | null | undefined,
): UsageOutputTokensInfo | null {
  if (!payload || typeof payload !== 'object') return null;

  const tokenUsage =
    payload.tokenUsage && typeof payload.tokenUsage === 'object'
      ? (payload.tokenUsage as Record<string, unknown>)
      : undefined;
  const tokenUsageLast =
    tokenUsage?.last && typeof tokenUsage.last === 'object'
      ? (tokenUsage.last as Record<string, unknown>)
      : undefined;
  const tokenUsageTotal =
    tokenUsage?.total && typeof tokenUsage.total === 'object'
      ? (tokenUsage.total as Record<string, unknown>)
      : undefined;

  const lastCallOutputTokens =
    positiveNum(tokenUsageLast?.outputTokens) ??
    positiveNum(tokenUsageLast?.output_tokens) ??
    positiveNum(tokenUsageLast?.reasoningOutputTokens) ??
    positiveNum(tokenUsageLast?.reasoning_output_tokens);
  const threadTotalOutputTokens =
    positiveNum(tokenUsageTotal?.outputTokens) ??
    positiveNum(tokenUsageTotal?.output_tokens) ??
    positiveNum(tokenUsageTotal?.reasoningOutputTokens) ??
    positiveNum(tokenUsageTotal?.reasoning_output_tokens);

  if (lastCallOutputTokens !== undefined || threadTotalOutputTokens !== undefined) {
    return {
      ...(lastCallOutputTokens !== undefined ? { lastCallOutputTokens } : {}),
      ...(threadTotalOutputTokens !== undefined ? { threadTotalOutputTokens } : {}),
    };
  }

  const nestedUsage =
    payload.usage && typeof payload.usage === 'object'
      ? (payload.usage as Record<string, unknown>)
      : undefined;
  const turnOutputTokens =
    positiveNum(nestedUsage?.output_tokens) ??
    positiveNum(nestedUsage?.outputTokens) ??
    positiveNum(payload.output_tokens) ??
    positiveNum(payload.outputTokens);

  if (turnOutputTokens !== undefined) {
    return { turnOutputTokens };
  }
  return null;
}

interface BurstSample {
  tsMs: number;
  cumTokens: number;
}

interface ActiveBurstState {
  firstAtMs: number;
  lastAtMs: number;
  chunkCount: number;
  firstChunkTokens: number;
  committedPrefixTokens: number;
  tailBuffer: string;
  burstEstimatedTokens: number;
  samples: BurstSample[];
}

interface InternalTurnState {
  taskId: string;
  modelKey: string;
  harness: HarnessKind;
  model: string;
  channelId: string | null;
  phase: TpsPhase;
  turnStartedAtMs: number | null;
  turnStartedLocalMs: number | null;
  hostClockOffsetMs: number | null;
  lastHostTsMs: number | null;
  firstTokenAtMs: number | null;
  lastOutputAtMs: number | null;
  ttftMs: number | null;
  estimatedTokens: number;
  exactOutputTokens: number | null;
  exactTokens: boolean;
  turnBaselineThreadOutput: number | null;
  lastSeenThreadOutput: number | null;
  codexLastOutputSum: number;
  completedDecodeTokens: number;
  completedDecodeMs: number;
  activeBurst: ActiveBurstState | null;
  openPauses: Map<string, number>;
  completedPauseIntervals: Array<[number, number]>;
  smoothedTps: number | null;
  currentTps: number | null;
  peakTps: number | null;
  averageTps: number | null;
  effectiveTps: number | null;
  updatedAtMs: number;
}

const TERMINAL_STATUS_SET = new Set(['idle', 'failed', 'completed', 'interrupted', 'released']);

function isTerminalErrorPayload(payload: Record<string, unknown>): boolean {
  return payload.willRetry !== true && payload.will_retry !== true;
}

function resolveCallId(payload: Record<string, unknown>): string {
  const candidates = [payload.callId, payload.toolCallId, payload.rpcRequestId, payload.id];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function findSafeSplitIndex(buf: string): number {
  const target = Math.min(2560, Math.floor(buf.length / 2));
  for (let i = target; i >= Math.max(512, target - 512); i--) {
    const ch = buf.charCodeAt(i);
    if (ch === 0x0a || ch === 0x20 || ch === 0x09 || isCjkCodePoint(ch)) {
      return i + 1;
    }
  }
  return target;
}

export class LiveModelTpsTracker {
  private readonly turnsByTaskId = new Map<string, InternalTurnState>();
  private readonly seenSeqByTaskId = new Map<string, Set<number>>();
  private readonly lastThreadOutputByTaskId = new Map<string, number>();

  private createTurnState(params: {
    taskId: string;
    harness: HarnessKind;
    model: string;
    channelId?: string | null;
    phase: TpsPhase;
    turnStartedAtMs: number | null;
    turnStartedLocalMs: number | null;
    nowMs: number;
  }): InternalTurnState {
    const channelId = params.channelId?.trim() || null;
    const model = params.model.trim();
    const baseline = this.lastThreadOutputByTaskId.get(params.taskId) ?? null;
    return {
      taskId: params.taskId,
      modelKey: buildModelTpsKey(params.harness, model, channelId),
      harness: params.harness,
      model,
      channelId,
      phase: params.phase,
      turnStartedAtMs: params.turnStartedAtMs,
      turnStartedLocalMs: params.turnStartedLocalMs,
      hostClockOffsetMs: null,
      lastHostTsMs: null,
      firstTokenAtMs: null,
      lastOutputAtMs: null,
      ttftMs: null,
      estimatedTokens: 0,
      exactOutputTokens: null,
      exactTokens: false,
      turnBaselineThreadOutput: baseline,
      lastSeenThreadOutput: baseline,
      codexLastOutputSum: 0,
      completedDecodeTokens: 0,
      completedDecodeMs: 0,
      activeBurst: null,
      openPauses: new Map(),
      completedPauseIntervals: [],
      smoothedTps: null,
      currentTps: null,
      peakTps: null,
      averageTps: null,
      effectiveTps: null,
      updatedAtMs: params.nowMs,
    };
  }

  private closeOpenPauses(turn: InternalTurnState, endMs: number): void {
    if (turn.openPauses.size === 0) return;
    for (const startedAt of turn.openPauses.values()) {
      if (endMs > startedAt) {
        turn.completedPauseIntervals.push([startedAt, endMs]);
      }
    }
    turn.openPauses.clear();
  }

  private closeActiveBurst(turn: InternalTurnState): void {
    const burst = turn.activeBurst;
    if (!burst) return;
    const span = Math.max(0, burst.lastAtMs - burst.firstAtMs);
    if (burst.chunkCount >= 2 && span > 0) {
      const decodeTokens = Math.max(0, burst.burstEstimatedTokens - burst.firstChunkTokens);
      if (decodeTokens > 0) {
        turn.completedDecodeTokens += decodeTokens;
        turn.completedDecodeMs += span;
      }
    }
    turn.activeBurst = null;
  }

  private computeDecodeTotals(turn: InternalTurnState): { decodeTokens: number; decodeMs: number } {
    let decodeTokens = turn.completedDecodeTokens;
    let decodeMs = turn.completedDecodeMs;
    const burst = turn.activeBurst;
    if (burst && burst.chunkCount >= 2) {
      const span = Math.max(0, burst.lastAtMs - burst.firstAtMs);
      const bTokens = Math.max(0, burst.burstEstimatedTokens - burst.firstChunkTokens);
      if (span > 0 && bTokens > 0) {
        decodeTokens += bTokens;
        decodeMs += span;
      }
    }
    return { decodeTokens, decodeMs };
  }

  private computeNetModelMs(turn: InternalTurnState, endMs: number): number {
    const startMs =
      turn.turnStartedLocalMs !== null && turn.hostClockOffsetMs !== null
        ? turn.turnStartedLocalMs - turn.hostClockOffsetMs
        : turn.turnStartedAtMs;
    if (startMs === null || endMs <= startMs) return 0;
    const wall = endMs - startMs;
    const pauses: Array<[number, number]> = [...turn.completedPauseIntervals];
    for (const startedAt of turn.openPauses.values()) {
      if (endMs > startedAt) {
        pauses.push([startedAt, endMs]);
      }
    }
    const pausedMs = mergeTimeIntervals(pauses);
    const net = wall - pausedMs;
    return net > 0 ? net : wall;
  }

  private recomputeTurnRates(turn: InternalTurnState, endMs: number): void {
    const totalTokens = turn.exactOutputTokens ?? turn.estimatedTokens;
    if (totalTokens <= 0) {
      turn.averageTps = null;
      turn.effectiveTps = null;
      return;
    }

    // 1. Pure Decode TPS: (N - N_first) / (T_last - T_first) = 1 / TPOT (vLLM / GenAI-Perf / LM Studio)
    const { decodeTokens, decodeMs } = this.computeDecodeTotals(turn);
    let decodeTps: number | null =
      decodeMs >= TPS_MIN_BURST_SPAN_MS && decodeTokens > 0
        ? decodeTokens / (decodeMs / 1000)
        : null;

    // Guarded BPE calibration with authoritative `usage.output_tokens`:
    // Only scale streamed decode tokens when there are no tool pauses and `exact / estimated`
    // falls within a realistic tokenizer ratio [0.45, 2.2] (never inflate with hidden CoT or unstreamed tool JSON!).
    const hasPauses = turn.completedPauseIntervals.length > 0 || turn.openPauses.size > 0;
    if (
      decodeTps !== null &&
      turn.exactOutputTokens !== null &&
      turn.exactOutputTokens > 0 &&
      turn.estimatedTokens > 0 &&
      !hasPauses
    ) {
      const ratio = turn.exactOutputTokens / turn.estimatedTokens;
      if (ratio >= 0.45 && ratio <= 2.2) {
        decodeTps = decodeTps * ratio;
      }
    }

    // 2. End-to-End Effective Turn TPS (OpenRouter standard, excluding merged tool & approval waits)
    const netModelMs = this.computeNetModelMs(turn, endMs);
    const effectiveTps = netModelMs >= 150 ? totalTokens / (netModelMs / 1000) : null;

    turn.effectiveTps = effectiveTps;
    turn.averageTps = decodeTps ?? effectiveTps;
  }

  private computeWindowTps(
    burst: ActiveBurstState,
    currentCumTokens: number,
    effectiveNowMs: number,
  ): number | null {
    if (effectiveNowMs - burst.firstAtMs < TPS_MIN_BURST_SPAN_MS || burst.samples.length === 0) {
      return null;
    }
    const cutoff = effectiveNowMs - TPS_WINDOW_MS;
    let anchor = burst.samples[0]!;
    for (let i = burst.samples.length - 1; i >= 0; i--) {
      const s = burst.samples[i]!;
      if (s.tsMs <= cutoff) {
        anchor = s;
        break;
      }
    }
    const dTokens = currentCumTokens - anchor.cumTokens;
    const dtSec = (effectiveNowMs - anchor.tsMs) / 1000;
    if (dTokens <= 0 || dtSec <= 0.05) {
      return null;
    }
    return dTokens / dtSec;
  }

  private toSnapshot(turn: InternalTurnState): ModelTpsSnapshot {
    const tokens = turn.exactOutputTokens ?? turn.estimatedTokens;
    const { decodeMs } = this.computeDecodeTotals(turn);
    return {
      taskId: turn.taskId,
      modelKey: turn.modelKey,
      harness: turn.harness,
      model: turn.model,
      channelId: turn.channelId,
      phase: turn.phase,
      currentTps: turn.currentTps,
      peakTps: turn.peakTps,
      averageTps: turn.averageTps,
      effectiveTps: turn.effectiveTps,
      outputTokens: Math.round(tokens),
      exactTokens: turn.exactTokens,
      activeDecodeMs: Math.round(decodeMs),
      ttftMs: turn.ttftMs,
      updatedAtMs: turn.updatedAtMs,
    };
  }

  syncTaskMeta(params: {
    taskId: string;
    harness: HarnessKind;
    model: string;
    channelId?: string | null;
  }): boolean {
    const turn = this.turnsByTaskId.get(params.taskId);
    if (!turn) return false;
    const channelId = params.channelId?.trim() || null;
    const model = params.model.trim();
    const nextKey = buildModelTpsKey(params.harness, model, channelId);
    if (
      turn.harness === params.harness &&
      turn.model === model &&
      turn.channelId === channelId &&
      turn.modelKey === nextKey
    ) {
      return false;
    }
    turn.harness = params.harness;
    turn.model = model;
    turn.channelId = channelId;
    turn.modelKey = nextKey;
    return true;
  }

  beginTurn(params: {
    taskId: string;
    harness: HarnessKind;
    model: string;
    channelId?: string | null;
    nowMs?: number;
    eventTsMs?: number;
  }): void {
    const localNowMs = params.nowMs ?? Date.now();
    const evTs =
      typeof params.eventTsMs === 'number' && Number.isFinite(params.eventTsMs)
        ? params.eventTsMs
        : localNowMs;
    const prev = this.turnsByTaskId.get(params.taskId);
    if (prev && prev.phase !== 'idle') {
      this.settleTurn(params.taskId, localNowMs);
    }
    const next = this.createTurnState({
      taskId: params.taskId,
      harness: params.harness,
      model: params.model,
      channelId: params.channelId,
      phase: 'waiting',
      turnStartedAtMs: evTs,
      turnStartedLocalMs: localNowMs,
      nowMs: localNowMs,
    });
    this.turnsByTaskId.set(params.taskId, next);
  }

  ensureRunningTurn(params: {
    taskId: string;
    harness: HarnessKind;
    model: string;
    channelId?: string | null;
    nowMs?: number;
  }): boolean {
    const localNowMs = params.nowMs ?? Date.now();
    const channelId = params.channelId?.trim() || null;
    const model = params.model.trim();
    const existing = this.turnsByTaskId.get(params.taskId);
    if (existing && existing.phase !== 'idle') {
      return this.syncTaskMeta({
        taskId: params.taskId,
        harness: params.harness,
        model,
        channelId,
      });
    }
    this.turnsByTaskId.set(
      params.taskId,
      this.createTurnState({
        taskId: params.taskId,
        harness: params.harness,
        model,
        channelId,
        phase: 'waiting',
        turnStartedAtMs: localNowMs,
        turnStartedLocalMs: localNowMs,
        nowMs: localNowMs,
      }),
    );
    return true;
  }

  ingestEvent(params: {
    taskId: string;
    harness?: HarnessKind;
    model?: string;
    channelId?: string | null;
    eventType: string;
    payload?: Record<string, unknown>;
    seq?: number;
    /** Authoritative `cc-host` event timestamp (`Date.parse(ev.ts)`) when available. */
    eventTsMs?: number;
    /** Local browser arrival clock (`Date.now()`). */
    nowMs?: number;
  }): boolean {
    const localNowMs = params.nowMs ?? Date.now();
    const hasExplicitEventTs =
      typeof params.eventTsMs === 'number' && Number.isFinite(params.eventTsMs);
    const rawEventTsMs = hasExplicitEventTs ? params.eventTsMs! : localNowMs;
    const payload = params.payload ?? {};
    const existingForMeta = this.turnsByTaskId.get(params.taskId);
    const resolvedHarness: HarnessKind = params.harness ?? existingForMeta?.harness ?? 'codex';
    const resolvedModel = params.model !== undefined ? params.model : (existingForMeta?.model ?? '');
    const resolvedChannelId =
      params.channelId !== undefined ? params.channelId : (existingForMeta?.channelId ?? null);

    if (typeof params.seq === 'number' && params.seq > 0) {
      let seen = this.seenSeqByTaskId.get(params.taskId);
      if (!seen) {
        seen = new Set<number>();
        this.seenSeqByTaskId.set(params.taskId, seen);
      }
      if (seen.has(params.seq)) {
        return false;
      }
      seen.add(params.seq);
      if (seen.size > 4000) {
        const keep = Array.from(seen).slice(-2000);
        this.seenSeqByTaskId.set(params.taskId, new Set(keep));
      }
    }

    if (params.eventType === 'message' && payload.role === 'user') {
      this.beginTurn({
        taskId: params.taskId,
        harness: resolvedHarness,
        model: resolvedModel,
        channelId: resolvedChannelId,
        nowMs: localNowMs,
        eventTsMs: rawEventTsMs,
      });
      return true;
    }

    const resolveMonotonicHostTs = (turn: InternalTurnState): number => {
      const isPositiveHostEvent = typeof params.seq !== 'number' || params.seq > 0;
      if (isPositiveHostEvent) {
        turn.hostClockOffsetMs = localNowMs - rawEventTsMs;
      }
      const mono =
        turn.lastHostTsMs !== null && rawEventTsMs < turn.lastHostTsMs
          ? turn.lastHostTsMs
          : rawEventTsMs;
      turn.lastHostTsMs = mono;
      return mono;
    };

    if (params.eventType === 'status') {
      const st = typeof payload.status === 'string' ? payload.status : '';
      if (TERMINAL_STATUS_SET.has(st)) {
        const existing = this.turnsByTaskId.get(params.taskId);
        const endTs = existing ? resolveMonotonicHostTs(existing) : rawEventTsMs;
        return this.settleTurn(params.taskId, localNowMs, endTs);
      }
      return false;
    }

    if (params.eventType === 'error') {
      if (isTerminalErrorPayload(payload)) {
        const existing = this.turnsByTaskId.get(params.taskId);
        const endTs = existing ? resolveMonotonicHostTs(existing) : rawEventTsMs;
        return this.settleTurn(params.taskId, localNowMs, endTs);
      }
      return false;
    }

    const ensureTurnForOutput = (): InternalTurnState => {
      const existing = this.turnsByTaskId.get(params.taskId);
      if (existing && existing.phase !== 'idle') {
        if (params.harness || params.model) {
          this.syncTaskMeta({
            taskId: params.taskId,
            harness: resolvedHarness,
            model: resolvedModel,
            channelId: resolvedChannelId,
          });
        }
        return existing;
      }
      const fresh = this.createTurnState({
        taskId: params.taskId,
        harness: resolvedHarness,
        model: resolvedModel,
        channelId: resolvedChannelId,
        phase: 'waiting',
        turnStartedAtMs: null,
        turnStartedLocalMs: null,
        nowMs: localNowMs,
      });
      this.turnsByTaskId.set(params.taskId, fresh);
      return fresh;
    };

    if (params.eventType === 'message' || params.eventType === 'reasoning') {
      if (payload.crossSession && typeof payload.crossSession === 'object') {
        return false;
      }
      const text = typeof payload.text === 'string' ? payload.text : '';
      if (!text) return false;

      const turn = ensureTurnForOutput();
      const evTs = resolveMonotonicHostTs(turn);
      turn.updatedAtMs = localNowMs;

      // Auto-close any open tool/approval pause intervals (handles Claude `tool_use` without `tool_result` & approvals)
      if (turn.openPauses.size > 0) {
        this.closeOpenPauses(turn, evTs);
      }

      if (turn.firstTokenAtMs === null) {
        turn.firstTokenAtMs = evTs;
        if (turn.turnStartedLocalMs !== null && localNowMs >= turn.turnStartedLocalMs) {
          turn.ttftMs = Math.max(1, Math.round(localNowMs - turn.turnStartedLocalMs));
        } else if (turn.turnStartedAtMs !== null && evTs >= turn.turnStartedAtMs) {
          turn.ttftMs = Math.max(1, Math.round(evTs - turn.turnStartedAtMs));
        }
      }
      turn.lastOutputAtMs = evTs;

      const isDelta = payload.delta === true;
      const shouldStartNewBurst =
        !turn.activeBurst || evTs - turn.activeBurst.lastAtMs > TPS_BURST_PAUSE_GAP_MS;

      if (shouldStartNewBurst) {
        this.closeActiveBurst(turn);
        const firstEst = estimateTextTokens(text, turn.harness, turn.model);
        if (firstEst <= 0) return false;
        turn.estimatedTokens += firstEst;
        turn.activeBurst = {
          firstAtMs: evTs,
          lastAtMs: evTs,
          chunkCount: 1,
          firstChunkTokens: firstEst,
          committedPrefixTokens: 0,
          tailBuffer: text,
          burstEstimatedTokens: firstEst,
          samples: [{ tsMs: evTs, cumTokens: turn.estimatedTokens }],
        };
      } else {
        const burst = turn.activeBurst!;
        burst.tailBuffer += text;
        if (burst.tailBuffer.length > 4096) {
          const splitAt = findSafeSplitIndex(burst.tailBuffer);
          const prefix = burst.tailBuffer.slice(0, splitAt);
          burst.committedPrefixTokens += estimateTextTokens(prefix, turn.harness, turn.model);
          burst.tailBuffer = burst.tailBuffer.slice(splitAt);
        }
        const nextBurstEst =
          burst.committedPrefixTokens +
          estimateTextTokens(burst.tailBuffer, turn.harness, turn.model);
        const deltaTokens = Math.max(0, nextBurstEst - burst.burstEstimatedTokens);
        burst.burstEstimatedTokens = nextBurstEst;
        turn.estimatedTokens += deltaTokens;

        burst.lastAtMs = evTs;
        burst.chunkCount += 1;
        burst.samples.push({ tsMs: evTs, cumTokens: turn.estimatedTokens });

        const pruneCutoff = evTs - 4000;
        if (burst.samples.length > 32 && burst.samples[0]!.tsMs < pruneCutoff) {
          const winCutoff = evTs - TPS_WINDOW_MS;
          let keepFrom = 0;
          for (let i = burst.samples.length - 1; i >= 0; i--) {
            if (burst.samples[i]!.tsMs <= winCutoff) {
              keepFrom = i;
              break;
            }
          }
          if (keepFrom > 0) {
            burst.samples.splice(0, keepFrom);
          }
        }
      }

      turn.phase = 'streaming';
      const burst = turn.activeBurst!;
      const rawWindowTps = this.computeWindowTps(burst, turn.estimatedTokens, evTs);
      if (rawWindowTps !== null) {
        turn.smoothedTps =
          turn.smoothedTps !== null ? turn.smoothedTps * 0.6 + rawWindowTps * 0.4 : rawWindowTps;
        turn.currentTps = turn.smoothedTps;
        turn.peakTps = Math.max(turn.peakTps ?? 0, turn.smoothedTps);
      } else if (!isDelta && burst.samples.length === 1) {
        const netMs = this.computeNetModelMs(turn, evTs);
        if (netMs >= 150) {
          const fallbackTps = turn.estimatedTokens / (netMs / 1000);
          turn.currentTps = fallbackTps;
          turn.peakTps = Math.max(turn.peakTps ?? 0, fallbackTps);
        }
      }

      this.recomputeTurnRates(turn, evTs);
      return true;
    }

    if (params.eventType === 'tool_call' || params.eventType === 'approval_request') {
      const turn = ensureTurnForOutput();
      const evTs = resolveMonotonicHostTs(turn);
      this.closeActiveBurst(turn);
      const pauseKey =
        resolveCallId(payload) ||
        (params.eventType === 'approval_request' ? '__approval__' : '__anon_tool__');
      if (!turn.openPauses.has(pauseKey)) {
        turn.openPauses.set(pauseKey, evTs);
      }
      turn.phase = 'tool';
      turn.updatedAtMs = localNowMs;
      this.recomputeTurnRates(turn, evTs);
      return true;
    }

    if (params.eventType === 'tool_result') {
      const turn = this.turnsByTaskId.get(params.taskId);
      if (!turn || turn.phase === 'idle') return false;
      const evTs = resolveMonotonicHostTs(turn);
      const callId = resolveCallId(payload);
      if (callId && turn.openPauses.has(callId)) {
        const startedAt = turn.openPauses.get(callId)!;
        turn.openPauses.delete(callId);
        if (evTs > startedAt) {
          turn.completedPauseIntervals.push([startedAt, evTs]);
        }
      }
      if (turn.openPauses.size === 0 && turn.phase === 'tool') {
        turn.phase = 'waiting';
      }
      turn.updatedAtMs = localNowMs;
      return true;
    }

    if (params.eventType === 'usage') {
      const info = extractUsageOutputTokens(payload);
      if (!info) return false;

      if (info.threadTotalOutputTokens !== undefined) {
        this.lastThreadOutputByTaskId.set(params.taskId, info.threadTotalOutputTokens);
      }

      const turn = this.turnsByTaskId.get(params.taskId);
      if (!turn) return false;
      const evTs = resolveMonotonicHostTs(turn);

      let exact: number | null = null;
      if (info.threadTotalOutputTokens !== undefined) {
        if (
          turn.turnBaselineThreadOutput !== null &&
          info.threadTotalOutputTokens > turn.turnBaselineThreadOutput
        ) {
          exact = info.threadTotalOutputTokens - turn.turnBaselineThreadOutput;
        } else if (
          info.lastCallOutputTokens !== undefined &&
          info.lastCallOutputTokens > 0 &&
          info.threadTotalOutputTokens !== turn.lastSeenThreadOutput
        ) {
          turn.codexLastOutputSum += info.lastCallOutputTokens;
          exact = turn.codexLastOutputSum;
        } else if (
          info.lastCallOutputTokens !== undefined &&
          info.lastCallOutputTokens > 0 &&
          turn.exactOutputTokens === null
        ) {
          exact = info.lastCallOutputTokens;
        }
        turn.lastSeenThreadOutput = info.threadTotalOutputTokens;
      } else if (info.lastCallOutputTokens !== undefined && info.lastCallOutputTokens > 0) {
        turn.codexLastOutputSum += info.lastCallOutputTokens;
        exact = turn.codexLastOutputSum;
      } else if (info.turnOutputTokens !== undefined && info.turnOutputTokens > 0) {
        exact = info.turnOutputTokens;
      }

      if (exact !== null && exact > 0) {
        turn.exactOutputTokens = exact;
        turn.exactTokens = true;
        turn.updatedAtMs = localNowMs;
        this.recomputeTurnRates(turn, turn.lastOutputAtMs ?? evTs);
        if (
          turn.averageTps !== null &&
          (turn.phase === 'idle' || turn.currentTps === null || turn.smoothedTps === null)
        ) {
          turn.currentTps = turn.averageTps;
          if (turn.peakTps === null) {
            turn.peakTps = turn.averageTps;
          }
        }
        return true;
      }
      return false;
    }

    return false;
  }

  tick(taskId: string, localNowMs: number = Date.now()): boolean {
    const turn = this.turnsByTaskId.get(taskId);
    if (!turn || turn.phase !== 'streaming' || !turn.activeBurst) {
      return false;
    }
    const effectiveHostNowMs =
      turn.hostClockOffsetMs !== null
        ? Math.max(turn.activeBurst.lastAtMs, localNowMs - turn.hostClockOffsetMs)
        : Math.max(turn.activeBurst.lastAtMs, localNowMs);
    const quietMs = effectiveHostNowMs - turn.activeBurst.lastAtMs;
    if (quietMs > TPS_BURST_PAUSE_GAP_MS) {
      this.closeActiveBurst(turn);
      turn.phase = 'waiting';
      turn.updatedAtMs = localNowMs;
      this.recomputeTurnRates(turn, effectiveHostNowMs);
      return true;
    }
    if (quietMs >= 250) {
      const rawWindowTps = this.computeWindowTps(
        turn.activeBurst,
        turn.estimatedTokens,
        effectiveHostNowMs,
      );
      if (rawWindowTps !== null) {
        turn.smoothedTps =
          turn.smoothedTps !== null ? turn.smoothedTps * 0.65 + rawWindowTps * 0.35 : rawWindowTps;
        turn.currentTps = turn.smoothedTps;
        turn.updatedAtMs = localNowMs;
        return true;
      }
    }
    return false;
  }

  tickAllStreaming(localNowMs: number = Date.now()): boolean {
    let anyChanged = false;
    for (const [taskId, turn] of this.turnsByTaskId.entries()) {
      if (turn.phase === 'streaming' && this.tick(taskId, localNowMs)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  settleTurn(taskId: string, localNowMs: number = Date.now(), eventEndTsMs?: number): boolean {
    const turn = this.turnsByTaskId.get(taskId);
    if (!turn || turn.phase === 'idle') return false;
    const endHostTs =
      typeof eventEndTsMs === 'number' && Number.isFinite(eventEndTsMs)
        ? eventEndTsMs
        : turn.hostClockOffsetMs !== null
          ? localNowMs - turn.hostClockOffsetMs
          : localNowMs;
    this.closeActiveBurst(turn);
    this.closeOpenPauses(turn, turn.lastOutputAtMs ?? endHostTs);
    turn.phase = 'idle';
    turn.updatedAtMs = localNowMs;
    this.recomputeTurnRates(turn, turn.lastOutputAtMs ?? endHostTs);
    // Settled headline always reflects authoritative turn Decode TPS (or E2E fallback), never a stale tail EMA
    if (turn.averageTps !== null && turn.averageTps > 0) {
      turn.currentTps = turn.averageTps;
    }
    if (turn.peakTps === null && turn.currentTps !== null) {
      turn.peakTps = turn.currentTps;
    }
    return true;
  }

  getActiveTurnSnapshot(taskId: string): ModelTpsSnapshot | null {
    const turn = this.turnsByTaskId.get(taskId);
    if (!turn) return null;
    return this.toSnapshot(turn);
  }

  getAllSessionSnapshots(): Record<string, ModelTpsSnapshot> {
    const out: Record<string, ModelTpsSnapshot> = {};
    for (const [taskId, turn] of this.turnsByTaskId.entries()) {
      out[taskId] = this.toSnapshot(turn);
    }
    return out;
  }

  resolveSessionSnapshot(params: {
    taskId: string;
    isRunning: boolean;
    harness: HarnessKind;
    model: string;
    channelId?: string | null;
    historicalFallback?: ModelTpsSnapshot | null;
  }): ModelTpsSnapshot {
    const turn = this.turnsByTaskId.get(params.taskId);
    if (
      turn &&
      (turn.estimatedTokens > 0 || turn.exactOutputTokens !== null || turn.currentTps !== null)
    ) {
      const snap = this.toSnapshot(turn);
      return {
        ...snap,
        phase: params.isRunning ? snap.phase : 'idle',
      };
    }

    if (params.historicalFallback) {
      return {
        ...params.historicalFallback,
        taskId: params.taskId,
        phase: params.isRunning ? 'waiting' : 'idle',
      };
    }

    if (turn) {
      const snap = this.toSnapshot(turn);
      return {
        ...snap,
        phase: params.isRunning ? snap.phase : 'idle',
      };
    }

    return createIdleSessionTpsSnapshot({
      taskId: params.taskId,
      harness: params.harness,
      model: params.model,
      channelId: params.channelId,
      phase: params.isRunning ? 'waiting' : 'idle',
    });
  }
}

/**
 * Reconstructs turn TPS from persisted/coalesced task events.
 * Uses pure decode spans (`streamStartedAt -> createdAt`) preserved by `coalesceTaskEventsForWire`
 * whenever available so TTFT is strictly excluded even after page reload.
 */
export function extractHistoricalTurnTps(
  events: TaskDetailResponse['events'] | undefined,
  harness: HarnessKind,
  model: string,
  channelId?: string | null,
  taskId?: string | null,
): ModelTpsSnapshot | null {
  if (!Array.isArray(events) || events.length === 0) return null;

  let lastUserIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.eventType !== 'message') continue;
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (p.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const hasUserAnchor = lastUserIdx >= 0;
  const baselineEv = hasUserAnchor ? events[lastUserIdx]! : events[0]!;
  const startTs = Date.parse(baselineEv.createdAt);
  if (!Number.isFinite(startTs)) return null;

  let estimatedTokens = 0;
  let exactTurnTokens: number | null = null;
  let lastOutputTs = -1;
  let firstStreamStartedAtMs: number | null = null;
  let streamedDecodeTokens = 0;
  let streamedDecodeMs = 0;

  const openPauses = new Map<string, number>();
  const pauseIntervals: Array<[number, number]> = [];
  let hadToolOrApproval = false;

  const closeOpenPauses = (endTs: number) => {
    for (const s of openPauses.values()) {
      if (endTs > s) pauseIntervals.push([s, endTs]);
    }
    openPauses.clear();
  };

  const scanStart = hasUserAnchor ? lastUserIdx + 1 : 0;
  for (let i = scanStart; i < events.length; i++) {
    const ev = events[i];
    if (!ev) continue;
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const ts = Date.parse(ev.createdAt);

    if (ev.eventType === 'message' || ev.eventType === 'reasoning') {
      if (ev.eventType === 'message' && p.role === 'user') continue;
      if (p.crossSession && typeof p.crossSession === 'object') continue;
      const text = typeof p.text === 'string' ? p.text : '';
      if (!text) continue;

      const streamStartStr = typeof p.streamStartedAt === 'string' ? p.streamStartedAt : null;
      const streamStartMs = streamStartStr ? Date.parse(streamStartStr) : Number.NaN;
      const chunkCount = typeof p.streamChunkCount === 'number' ? p.streamChunkCount : 1;
      const firstLen = typeof p.streamFirstTextLen === 'number' ? p.streamFirstTextLen : 0;

      const anchorTs = Number.isFinite(streamStartMs) ? streamStartMs : ts;
      if (openPauses.size > 0 && Number.isFinite(anchorTs)) {
        closeOpenPauses(anchorTs);
      }

      const fullEst = estimateTextTokens(text, harness, model);
      estimatedTokens += fullEst;
      if (Number.isFinite(ts) && ts > lastOutputTs) {
        lastOutputTs = ts;
      }

      if (Number.isFinite(streamStartMs)) {
        if (firstStreamStartedAtMs === null || streamStartMs < firstStreamStartedAtMs) {
          firstStreamStartedAtMs = streamStartMs;
        }
        if (chunkCount >= 2 && Number.isFinite(ts) && ts > streamStartMs) {
          const firstEst =
            firstLen > 0 && firstLen < text.length
              ? estimateTextTokens(text.slice(0, firstLen), harness, model)
              : Math.min(1, fullEst * 0.1);
          const decTokens = Math.max(0, fullEst - firstEst);
          if (decTokens > 0) {
            streamedDecodeTokens += decTokens;
            streamedDecodeMs += ts - streamStartMs;
          }
        }
      }
    } else if (ev.eventType === 'tool_call' || ev.eventType === 'approval_request') {
      hadToolOrApproval = true;
      const key =
        resolveCallId(p) ||
        (ev.eventType === 'approval_request' ? '__approval__' : '__anon_tool__');
      if (Number.isFinite(ts) && !openPauses.has(key)) {
        openPauses.set(key, ts);
      }
    } else if (ev.eventType === 'tool_result') {
      hadToolOrApproval = true;
      const cid = resolveCallId(p);
      if (cid && Number.isFinite(ts) && openPauses.has(cid)) {
        const started = openPauses.get(cid)!;
        openPauses.delete(cid);
        if (ts > started) pauseIntervals.push([started, ts]);
      }
    } else if (ev.eventType === 'usage') {
      const info = extractUsageOutputTokens(p);
      if (info?.turnOutputTokens && info.turnOutputTokens > 0) {
        exactTurnTokens = info.turnOutputTokens;
      } else if (info?.lastCallOutputTokens && info.lastCallOutputTokens > 0) {
        exactTurnTokens = (exactTurnTokens ?? 0) + info.lastCallOutputTokens;
      }
    }
  }

  if (lastOutputTs > 0 && openPauses.size > 0) {
    closeOpenPauses(lastOutputTs);
  }

  const totalTokens = exactTurnTokens ?? estimatedTokens;
  if (totalTokens <= 0) return null;

  // 1. Pure Decode TPS from coalesced streamStartedAt spans (TTFT-free)
  let decodeTps: number | null =
    streamedDecodeMs >= TPS_MIN_BURST_SPAN_MS && streamedDecodeTokens > 0
      ? streamedDecodeTokens / (streamedDecodeMs / 1000)
      : null;

  if (
    decodeTps !== null &&
    exactTurnTokens !== null &&
    exactTurnTokens > 0 &&
    estimatedTokens > 0 &&
    !hadToolOrApproval
  ) {
    const ratio = exactTurnTokens / estimatedTokens;
    if (ratio >= 0.45 && ratio <= 2.2) {
      decodeTps = decodeTps * ratio;
    }
  }

  // 2. End-to-End Effective TPS (wall minus merged pause intervals)
  let effectiveTps: number | null = null;
  let effectiveMs = 0;
  if (lastOutputTs > startTs) {
    const wallMs = lastOutputTs - startTs;
    const pausedMs = mergeTimeIntervals(pauseIntervals);
    const netMs = wallMs - pausedMs;
    effectiveMs = netMs >= 200 ? netMs : wallMs;
    if (effectiveMs >= 200) {
      effectiveTps = totalTokens / (effectiveMs / 1000);
    }
  }

  const headlineTps = decodeTps ?? effectiveTps;
  if (headlineTps === null || !Number.isFinite(headlineTps) || headlineTps <= 0) {
    return null;
  }

  const ttftMs =
    hasUserAnchor && firstStreamStartedAtMs !== null && firstStreamStartedAtMs > startTs
      ? Math.round(firstStreamStartedAtMs - startTs)
      : null;

  const cleanChannel = channelId?.trim() || null;
  const cleanModel = model.trim();
  return {
    taskId: taskId ?? null,
    modelKey: buildModelTpsKey(harness, cleanModel, cleanChannel),
    harness,
    model: cleanModel,
    channelId: cleanChannel,
    phase: 'idle',
    currentTps: headlineTps,
    peakTps: null,
    averageTps: headlineTps,
    effectiveTps,
    outputTokens: Math.round(totalTokens),
    exactTokens: exactTurnTokens !== null,
    activeDecodeMs: Math.round(streamedDecodeMs >= TPS_MIN_BURST_SPAN_MS ? streamedDecodeMs : effectiveMs),
    ttftMs,
    updatedAtMs: lastOutputTs > 0 ? lastOutputTs : startTs,
    isHistorical: true,
  };
}

/**
 * Best-effort turn TPS estimate for local external CLI session previews (`ExternalPreviewMessage[]`).
 */
export function extractExternalPreviewTurnTps(
  messages:
    | ReadonlyArray<{
        role: string;
        text: string;
        timestamp?: string;
        toolMeta?: { callId?: string };
      }>
    | undefined,
  harness: HarnessKind,
  model?: string,
  sessionKey?: string | null,
): ModelTpsSnapshot | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const hasUserAnchor = lastUserIdx >= 0;
  const baselineMsg = hasUserAnchor ? messages[lastUserIdx]! : messages[0]!;
  const startTs = baselineMsg.timestamp ? Date.parse(baselineMsg.timestamp) : Number.NaN;
  if (!Number.isFinite(startTs)) return null;

  let estimatedTokens = 0;
  let lastOutputTs = -1;
  const openTools = new Map<string, number>();
  const pauseIntervals: Array<[number, number]> = [];

  const scanStart = hasUserAnchor ? lastUserIdx + 1 : 0;
  for (let i = scanStart; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    const ts = m.timestamp ? Date.parse(m.timestamp) : Number.NaN;
    if (m.role === 'assistant' || m.role === 'reasoning') {
      if (openTools.size > 0 && Number.isFinite(ts)) {
        for (const s of openTools.values()) {
          if (ts > s) pauseIntervals.push([s, ts]);
        }
        openTools.clear();
      }
      if (m.text) {
        estimatedTokens += estimateTextTokens(m.text, harness, model);
        if (Number.isFinite(ts) && ts > lastOutputTs) {
          lastOutputTs = ts;
        }
      }
    } else if (m.role === 'tool') {
      const cid = m.toolMeta?.callId?.trim() || `__ext_tool_${i}`;
      if (Number.isFinite(ts)) {
        if (!openTools.has(cid)) {
          openTools.set(cid, ts);
        } else {
          const started = openTools.get(cid)!;
          openTools.delete(cid);
          if (ts > started) pauseIntervals.push([started, ts]);
        }
      }
    }
  }

  if (estimatedTokens <= 0 || lastOutputTs <= startTs) return null;

  const wallMs = lastOutputTs - startTs;
  const pausedMs = mergeTimeIntervals(pauseIntervals);
  const netMs = wallMs - pausedMs;
  const effectiveMs = netMs >= 200 ? netMs : wallMs;
  if (effectiveMs < 200) return null;

  const avgTps = estimatedTokens / (effectiveMs / 1000);
  if (!Number.isFinite(avgTps) || avgTps <= 0) return null;

  const cleanModel = (model ?? '').trim();
  return {
    taskId: sessionKey ?? null,
    modelKey: buildModelTpsKey(harness, cleanModel, null),
    harness,
    model: cleanModel,
    channelId: null,
    phase: 'idle',
    currentTps: avgTps,
    peakTps: null,
    averageTps: avgTps,
    effectiveTps: avgTps,
    outputTokens: Math.round(estimatedTokens),
    exactTokens: false,
    activeDecodeMs: Math.round(effectiveMs),
    ttftMs: null,
    updatedAtMs: lastOutputTs,
    isHistorical: true,
  };
}
