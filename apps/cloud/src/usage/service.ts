import crypto from 'node:crypto';
import type { SequencedEventEnvelope } from '@cc-agent/protocol';
import { and, asc, desc, eq, gte, like, lte, sql } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import {
  artifacts,
  auditLogs,
  hostEvents,
  hosts,
  modelChannels,
  modelPricingOverrides,
  projects,
  quotaStates,
  sessions,
  tasks,
  tokenUsageLedger,
  workflowRuns,
  type ChannelModelDef,
  type ModelChannelRow,
  type ModelPricingOverrideRow,
  type SessionRow,
  type TaskRow,
  type TokenUsageLedgerRow,
} from '../db/schema.js';
import type { TaskGoalContract } from '../goals/types.js';
import {
  computeDualTrackUsd,
  PUBLIC_MODEL_PRICING,
  resolveEffectiveModelPricing,
  type PublicPricingPreset,
} from './pricing.js';

export const USAGE_DISCLAIMER =
  '基于适配器精确上报与缺失回合估算联合统计；官方订阅仅折算 API 等价参考价值，不等同于实际账单';

export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';
export type UsageBillingKind = 'subscription' | 'byok_api';
export type UsageChannelKind = 'byok_api' | 'subscription_channel' | 'native_cli';
export type UsageOrchestrationSource =
  | 'manual'
  | 'goal'
  | 'automation'
  | 'watchdog'
  | 'workflow'
  | 'team'
  | 'external_takeover';

const NATIVE_HARNESS_CHANNEL_NAMES: Record<string, string> = {
  codex: 'Codex CLI 默认通道',
  claude: 'Claude Code 官方订阅',
  droid: 'Factory Droid 官方订阅',
  antigravity: 'Antigravity 官方订阅',
  dsh: 'DeepSeek (dsh) 默认通道',
};

function extractHostFromUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').split('/')[0] || trimmed;
  }
}

export function classifyChannelKind(
  channelId: string | null | undefined,
  wireProtocol?: string | null,
): UsageChannelKind {
  if (!channelId) return 'native_cli';
  if (wireProtocol === 'factory_subscription') return 'subscription_channel';
  return 'byok_api';
}

export interface NormalizedTokenDelta {
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  contextUsedTokens: number | null;
  contextWindowTokens: number | null;
  explicitCliCostUsd: number | null;
  isEstimated: boolean;
  codexThreadKey?: string;
  codexTotalWatermark?: CodexTotalWatermark;
  antigravityTurnWatermark?: CodexTotalWatermark;
  acpUsedWatermark?: number;
}

interface CodexTotalWatermark {
  uncachedInput: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  reasoning: number;
  total: number;
}

export interface NormalizedSessionTotals {
  turns: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  actualCostUsd: number;
  equivalentCostUsd: number;
}

export interface UsageTokenMetrics {
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  actualCostUsd: number;
  subscriptionEquivalentUsd: number;
  equivalentCostUsd: number;
}

export interface UsageAnalyticsFilter {
  days?: number;
  from?: string;
  to?: string;
  granularity?: UsageGranularity;
  tzOffsetMinutes?: number;
  projectId?: string;
  hostId?: string;
  harness?: string;
  channelId?: string;
  billingKind?: UsageBillingKind;
  model?: string;
  orchestrationSource?: string;
  sessionRole?: string;
}

function nonNeg(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function positiveFloat(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function roundUsd(v: number): number {
  return Math.round(Math.max(0, v) * 10_000) / 10_000;
}

function roundPct(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 1000) / 10;
}

/**
 * CJK-aware lightweight BPE token heuristic used ONLY when an ACP/interrupted turn
 * finishes without emitting a raw `usage` event (`isEstimated = true`).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherBytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkChars += 1;
    } else {
      otherBytes += code > 0x7f ? 2 : 1;
    }
  }
  return Math.max(0, Math.ceil(cjkChars * 0.65 + otherBytes / 4));
}

function parseTokenObject(obj: Record<string, unknown>, harness: string): CodexTotalWatermark {
  const rawInput =
    nonNeg(obj.inputTokens) ||
    nonNeg(obj.input_tokens) ||
    nonNeg(obj.promptTokens) ||
    nonNeg(obj.prompt_tokens);
  const rawCacheWrite =
    nonNeg(obj.cacheCreationInputTokens) ||
    nonNeg(obj.cache_creation_input_tokens) ||
    nonNeg(obj.cacheWriteTokens) ||
    nonNeg(obj.cache_write_tokens);
  const rawCacheRead =
    nonNeg(obj.cacheReadInputTokens) ||
    nonNeg(obj.cache_read_input_tokens) ||
    nonNeg(obj.cachedInputTokens) ||
    nonNeg(obj.cached_input_tokens) ||
    nonNeg(obj.prompt_cache_hit_tokens) ||
    nonNeg(obj.cacheReadTokens) ||
    nonNeg(obj.cache_read_tokens);
  const rawOutput =
    nonNeg(obj.outputTokens) ||
    nonNeg(obj.output_tokens) ||
    nonNeg(obj.completionTokens) ||
    nonNeg(obj.completion_tokens);
  const rawReasoning =
    nonNeg(obj.reasoningOutputTokens) ||
    nonNeg(obj.reasoning_output_tokens) ||
    nonNeg(obj.reasoningTokens) ||
    nonNeg(obj.reasoning_tokens);
  const rawTotal = nonNeg(obj.totalTokens) || nonNeg(obj.total_tokens);

  // Self-checking OpenAI subset cache semantics vs Anthropic additive cache semantics:
  // - Anthropic reports `input_tokens` (uncached) + `cache_creation_input_tokens` + `cache_read_input_tokens` additively.
  // - OpenAI / Codex reports `inputTokens` (total prompt) with `cachedInputTokens <= inputTokens` as a subset.
  const hasAnthropicCacheKeys =
    obj.cache_read_input_tokens !== undefined ||
    obj.cacheReadInputTokens !== undefined ||
    obj.cache_creation_input_tokens !== undefined ||
    obj.cacheCreationInputTokens !== undefined;
  const hasOpenAiCachedKey =
    obj.cachedInputTokens !== undefined ||
    obj.cached_input_tokens !== undefined ||
    obj.prompt_cache_hit_tokens !== undefined;

  let uncachedInput = rawInput;
  const cacheWrite = rawCacheWrite;
  const cacheRead = rawCacheRead;

  if (
    cacheRead > 0 &&
    cacheWrite === 0 &&
    !hasAnthropicCacheKeys &&
    cacheRead <= rawInput &&
    (rawTotal > 0
      ? Math.abs(rawTotal - (rawInput + rawOutput)) <= 2
      : hasOpenAiCachedKey || harness === 'codex')
  ) {
    uncachedInput = Math.max(0, rawInput - cacheRead);
  }

  const output = Math.max(rawOutput, rawReasoning);
  const computedTotal = uncachedInput + cacheWrite + cacheRead + output;
  const total = computedTotal > 0 ? computedTotal : rawTotal;

  return {
    uncachedInput,
    cacheWrite,
    cacheRead,
    output,
    reasoning: rawReasoning,
    total,
  };
}

/**
 * Pure, deterministic multi-harness delta extractor:
 * - Codex `tokenUsage.total` / `tokenUsage.last` -> per-session watermark delta (zero double-counting across steps & resumed threads)
 * - Claude / Bridge / flat payloads -> per-turn additive delta (preserves cache_read, cache_creation, total_cost_usd)
 * - ACP `usage_update` (`{ update: { used, size } }`) -> watermark delta flagged `isEstimated: true`
 */
export function normalizeUsageDelta(
  payload: Record<string, unknown>,
  harness: string,
  priorSessionUsageJson: Record<string, unknown> | null | undefined,
  opts?: { isResumedThread?: boolean; isParentResumedSession?: boolean },
): NormalizedTokenDelta | null {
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
  const nestedUsage =
    payload.usage && typeof payload.usage === 'object'
      ? (payload.usage as Record<string, unknown>)
      : undefined;
  const acpUpdate =
    payload.update && typeof payload.update === 'object'
      ? (payload.update as Record<string, unknown>)
      : undefined;

  const contextWindowTokens =
    nonNeg(payload.modelContextWindow) ||
    nonNeg(payload.model_context_window) ||
    nonNeg(tokenUsage?.modelContextWindow) ||
    nonNeg(tokenUsage?.model_context_window) ||
    nonNeg(payload.contextWindow) ||
    nonNeg(payload.context_window) ||
    nonNeg(nestedUsage?.contextWindow) ||
    nonNeg(nestedUsage?.context_window) ||
    nonNeg(acpUpdate?.size) ||
    nonNeg(payload.size) ||
    null;

  const explicitCliCostUsd =
    positiveFloat(payload.total_cost_usd) ??
    positiveFloat(payload.totalCostUsd) ??
    positiveFloat(nestedUsage?.total_cost_usd) ??
    positiveFloat(nestedUsage?.totalCostUsd) ??
    positiveFloat((acpUpdate?.cost as Record<string, unknown> | undefined)?.amount) ??
    null;

  // 1. Codex structured `tokenUsage: { last, total }` with per-threadId watermarks
  if (tokenUsageLast || tokenUsageTotal) {
    const lastParsed = tokenUsageLast ? parseTokenObject(tokenUsageLast, harness) : null;
    const totalParsed = tokenUsageTotal ? parseTokenObject(tokenUsageTotal, harness) : null;
    const contextUsedTokens = lastParsed && lastParsed.total > 0 ? lastParsed.total : null;
    const codexThreadKey =
      typeof payload.threadId === 'string' && payload.threadId.trim()
        ? payload.threadId.trim()
        : '__default__';

    const threadWatermarks =
      priorSessionUsageJson?.__codexThreadWatermarks &&
      typeof priorSessionUsageJson.__codexThreadWatermarks === 'object'
        ? (priorSessionUsageJson.__codexThreadWatermarks as Record<string, Partial<CodexTotalWatermark>>)
        : null;
    const priorWm: Partial<CodexTotalWatermark> | null =
      threadWatermarks?.[codexThreadKey] ??
      (codexThreadKey === '__default__' &&
      priorSessionUsageJson?.__codexTotalWatermark &&
      typeof priorSessionUsageJson.__codexTotalWatermark === 'object'
        ? (priorSessionUsageJson.__codexTotalWatermark as Partial<CodexTotalWatermark>)
        : null);

    let delta: CodexTotalWatermark | null = null;
    let nextWm: CodexTotalWatermark | undefined;

    if (totalParsed && totalParsed.total > 0) {
      nextWm = totalParsed;
      if (priorWm && typeof priorWm.total === 'number') {
        if (totalParsed.total === priorWm.total) {
          return null;
        }
        if (totalParsed.total < priorWm.total) {
          // Thread compacted/reset within same thread -> use last step breakdown
          delta = lastParsed && lastParsed.total > 0 ? lastParsed : totalParsed;
        } else {
          const dUncached = Math.max(0, totalParsed.uncachedInput - nonNeg(priorWm.uncachedInput));
          const dCacheWrite = Math.max(0, totalParsed.cacheWrite - nonNeg(priorWm.cacheWrite));
          const dCacheRead = Math.max(0, totalParsed.cacheRead - nonNeg(priorWm.cacheRead));
          const dOutput = Math.max(0, totalParsed.output - nonNeg(priorWm.output));
          const dReasoning = Math.max(0, totalParsed.reasoning - nonNeg(priorWm.reasoning));
          const dTotal = dUncached + dCacheWrite + dCacheRead + dOutput;
          const diff: CodexTotalWatermark = {
            uncachedInput: dUncached,
            cacheWrite: dCacheWrite,
            cacheRead: dCacheRead,
            output: dOutput,
            reasoning: dReasoning,
            total: dTotal,
          };
          // Guard against anomalous jumps if an app-server reuses or switches thread totals abruptly
          if (
            lastParsed &&
            lastParsed.total > 0 &&
            dTotal > Math.max(lastParsed.total * 4, lastParsed.total + 2_000_000)
          ) {
            delta = lastParsed;
          } else {
            delta = diff;
          }
        }
      } else if (
        lastParsed &&
        lastParsed.total > 0 &&
        (totalParsed.total > lastParsed.total || opts?.isResumedThread)
      ) {
        // First tick seen for a pre-existing / resumed Codex thread: `total` includes prior history ->
        // bill ONLY `last` and initialize this thread's watermark to `total`.
        delta = lastParsed;
      } else {
        delta = totalParsed;
      }
    } else if (lastParsed && lastParsed.total > 0) {
      delta = lastParsed;
    }

    if (!delta || delta.total <= 0) {
      return null;
    }

    return {
      uncachedInputTokens: delta.uncachedInput,
      cacheWriteTokens: delta.cacheWrite,
      cacheReadTokens: delta.cacheRead,
      outputTokens: delta.output,
      reasoningTokens: delta.reasoning,
      totalTokens: delta.total,
      contextUsedTokens,
      contextWindowTokens,
      explicitCliCostUsd,
      isEstimated: false,
      codexThreadKey,
      codexTotalWatermark: nextWm,
    };
  }

  // 2. Antigravity ACP exact 5-dimensional `_meta.antigravity.turnUsage`
  const acpMeta =
    acpUpdate?._meta && typeof acpUpdate._meta === 'object'
      ? (acpUpdate._meta as Record<string, unknown>)
      : undefined;
  const agyMeta =
    acpMeta?.antigravity && typeof acpMeta.antigravity === 'object'
      ? (acpMeta.antigravity as Record<string, unknown>)
      : undefined;
  const agyTurnUsage =
    agyMeta?.turnUsage && typeof agyMeta.turnUsage === 'object'
      ? (agyMeta.turnUsage as Record<string, unknown>)
      : undefined;

  if (agyTurnUsage) {
    const uncachedInput = nonNeg(agyTurnUsage.inputTokens) || nonNeg(agyTurnUsage.input_tokens);
    const cacheWrite =
      nonNeg(agyTurnUsage.cachedWriteTokens) ||
      nonNeg(agyTurnUsage.cacheWriteTokens) ||
      nonNeg(agyTurnUsage.cached_write_tokens);
    const cacheRead =
      nonNeg(agyTurnUsage.cachedReadTokens) ||
      nonNeg(agyTurnUsage.cacheReadTokens) ||
      nonNeg(agyTurnUsage.cached_read_tokens);
    const reasoning =
      nonNeg(agyTurnUsage.thoughtTokens) ||
      nonNeg(agyTurnUsage.reasoningTokens) ||
      nonNeg(agyTurnUsage.thought_tokens);
    const rawOutput = nonNeg(agyTurnUsage.outputTokens) || nonNeg(agyTurnUsage.output_tokens);
    const output = Math.max(rawOutput, reasoning);
    const computedTotal = uncachedInput + cacheWrite + cacheRead + output;
    const total =
      computedTotal > 0
        ? computedTotal
        : nonNeg(agyTurnUsage.totalTokens) || nonNeg(agyTurnUsage.total_tokens);

    if (total > 0) {
      const cur: CodexTotalWatermark = {
        uncachedInput,
        cacheWrite,
        cacheRead,
        output,
        reasoning,
        total,
      };
      const priorAgyWm =
        priorSessionUsageJson?.__antigravityTurnWatermark &&
        typeof priorSessionUsageJson.__antigravityTurnWatermark === 'object'
          ? (priorSessionUsageJson.__antigravityTurnWatermark as Partial<CodexTotalWatermark>)
          : null;

      let delta: CodexTotalWatermark;
      if (priorAgyWm && typeof priorAgyWm.total === 'number') {
        if (cur.total === priorAgyWm.total) {
          return null;
        }
        if (cur.total < priorAgyWm.total) {
          // New turn reset cumulative counter
          delta = cur;
        } else {
          const dUncached = Math.max(0, cur.uncachedInput - nonNeg(priorAgyWm.uncachedInput));
          const dCacheWrite = Math.max(0, cur.cacheWrite - nonNeg(priorAgyWm.cacheWrite));
          const dCacheRead = Math.max(0, cur.cacheRead - nonNeg(priorAgyWm.cacheRead));
          const dOutput = Math.max(0, cur.output - nonNeg(priorAgyWm.output));
          const dReasoning = Math.max(0, cur.reasoning - nonNeg(priorAgyWm.reasoning));
          delta = {
            uncachedInput: dUncached,
            cacheWrite: dCacheWrite,
            cacheRead: dCacheRead,
            output: dOutput,
            reasoning: dReasoning,
            total: dUncached + dCacheWrite + dCacheRead + dOutput,
          };
        }
      } else {
        delta = cur;
      }

      if (delta.total <= 0) {
        return null;
      }

      return {
        uncachedInputTokens: delta.uncachedInput,
        cacheWriteTokens: delta.cacheWrite,
        cacheReadTokens: delta.cacheRead,
        outputTokens: delta.output,
        reasoningTokens: delta.reasoning,
        totalTokens: delta.total,
        contextUsedTokens: nonNeg(acpUpdate?.used) || delta.total,
        contextWindowTokens,
        explicitCliCostUsd,
        isEstimated: false,
        antigravityTurnWatermark: cur,
      };
    }
  } else if (harness === 'antigravity' && acpUpdate?.sessionUpdate === 'usage_update') {
    // Bare Antigravity context-window gauge emitted on thread ready before any turnUsage exists
    return null;
  }

  // 3. Claude Code / Bridge / Flat usage object (discrete per-turn delta)
  const flatSource = nestedUsage ?? payload;
  const flatParsed = parseTokenObject(flatSource, harness);
  if (flatParsed.total > 0) {
    return {
      uncachedInputTokens: flatParsed.uncachedInput,
      cacheWriteTokens: flatParsed.cacheWrite,
      cacheReadTokens: flatParsed.cacheRead,
      outputTokens: flatParsed.output,
      reasoningTokens: flatParsed.reasoning,
      totalTokens: flatParsed.total,
      contextUsedTokens: flatParsed.total,
      contextWindowTokens,
      explicitCliCostUsd,
      isEstimated: false,
    };
  }

  // 4. Generic ACP aggregate `usage_update` (`{ update: { used, size } }`, e.g. Droid)
  const acpUsed = nonNeg(acpUpdate?.used) || nonNeg(payload.used);
  if (acpUsed > 0) {
    const hasPriorAcpWm = typeof priorSessionUsageJson?.__acpUsedWatermark === 'number';
    if (opts?.isParentResumedSession && !hasPriorAcpWm) {
      // Seed watermark on resumed child session without billing pre-existing context history
      return {
        uncachedInputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        contextUsedTokens: acpUsed,
        contextWindowTokens,
        explicitCliCostUsd,
        isEstimated: true,
        acpUsedWatermark: acpUsed,
      };
    }
    const prevAcpUsed = nonNeg(priorSessionUsageJson?.__acpUsedWatermark);
    const deltaUsed = acpUsed >= prevAcpUsed ? acpUsed - prevAcpUsed : acpUsed;
    if (deltaUsed <= 0) return null;
    const estInput = Math.round(deltaUsed * 0.85);
    const estOutput = Math.max(0, deltaUsed - estInput);
    return {
      uncachedInputTokens: estInput,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: estOutput,
      reasoningTokens: 0,
      totalTokens: deltaUsed,
      contextUsedTokens: acpUsed,
      contextWindowTokens,
      explicitCliCostUsd,
      isEstimated: true,
      acpUsedWatermark: acpUsed,
    };
  }

  return null;
}

export function classifyBillingKind(
  channelId: string | null | undefined,
  channelRow?: ModelChannelRow | null,
): UsageBillingKind {
  if (!channelId) return 'subscription';
  if (channelRow?.wireProtocol === 'factory_subscription') return 'subscription';
  return 'byok_api';
}

export function classifySessionRole(
  session: Pick<SessionRow, 'role'>,
  task?: Pick<TaskRow, 'role'> | null,
): string {
  const sRole = (session.role ?? '').trim();
  if (sRole) return sRole;
  const tRole = (task?.role ?? '').trim();
  if (tRole) return tRole;
  return 'primary';
}

export function classifyOrchestrationSource(
  task: TaskRow | null | undefined,
  opts?: { hasWorkflowRun?: boolean },
): UsageOrchestrationSource {
  if (!task) return 'manual';
  const goal = task.goalJson as TaskGoalContract | null | undefined;
  if (
    goal &&
    (goal.status === 'active' ||
      goal.status === 'verifying' ||
      goal.status === 'completed' ||
      (typeof goal.currentIteration === 'number' && goal.currentIteration > 0))
  ) {
    return 'goal';
  }
  if (task.source === 'watchdog') return 'watchdog';
  if (task.source === 'automation') {
    return task.watchdogEnabled ? 'watchdog' : 'automation';
  }
  if (task.teamTemplateId || task.parentTaskId || task.role) {
    return 'team';
  }
  if (task.source === 'workflow' || opts?.hasWorkflowRun) {
    return 'workflow';
  }
  if (task.originKind === 'external_resumed' || task.source === 'external_takeover') {
    return 'external_takeover';
  }
  if (task.watchdogEnabled) {
    return 'watchdog';
  }
  return 'manual';
}

function emptyMetrics(): UsageTokenMetrics {
  return {
    uncachedInputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    actualCostUsd: 0,
    subscriptionEquivalentUsd: 0,
    equivalentCostUsd: 0,
  };
}

function accumulateMetrics(
  target: UsageTokenMetrics,
  row: {
    uncachedInputTokens: number;
    cacheWriteTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    billingKind: string;
    actualCostUsd: number;
    equivalentCostUsd: number;
  },
): void {
  const rowIn = row.uncachedInputTokens + row.cacheWriteTokens + row.cacheReadTokens;
  target.uncachedInputTokens += row.uncachedInputTokens;
  target.cacheWriteTokens += row.cacheWriteTokens;
  target.cacheReadTokens += row.cacheReadTokens;
  target.inputTokens += rowIn;
  target.outputTokens += row.outputTokens;
  target.reasoningTokens += row.reasoningTokens;
  target.totalTokens += row.totalTokens;
  target.actualCostUsd += row.actualCostUsd;
  target.equivalentCostUsd += row.equivalentCostUsd;
  if (row.billingKind !== 'byok_api') {
    target.subscriptionEquivalentUsd += row.equivalentCostUsd;
  }
}

function finalizeMetrics(m: UsageTokenMetrics): UsageTokenMetrics {
  return {
    uncachedInputTokens: m.uncachedInputTokens,
    cacheWriteTokens: m.cacheWriteTokens,
    cacheReadTokens: m.cacheReadTokens,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    reasoningTokens: m.reasoningTokens,
    totalTokens: m.totalTokens,
    cacheHitRate: roundPct(m.cacheReadTokens, m.inputTokens),
    actualCostUsd: roundUsd(m.actualCostUsd),
    subscriptionEquivalentUsd: roundUsd(m.subscriptionEquivalentUsd),
    equivalentCostUsd: roundUsd(m.equivalentCostUsd),
  };
}

function formatBucketKeyAndLabel(
  tsMs: number,
  granularity: UsageGranularity,
  tzOffsetMinutes: number,
): { bucket: string; label: string } {
  // Shift timestamp by user timezone offset (JS getTimezoneOffset() is UTC - local, so local = utc - tzOffsetMinutes)
  const localMs = tsMs - tzOffsetMinutes * 60_000;
  const d = new Date(localMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');

  if (granularity === 'hour') {
    return { bucket: `${yyyy}-${mm}-${dd}T${hh}:00`, label: `${mm}/${dd} ${hh}:00` };
  }
  if (granularity === 'month') {
    return { bucket: `${yyyy}-${mm}`, label: `${yyyy}-${mm}` };
  }
  if (granularity === 'week') {
    // ISO Monday start of week
    const day = d.getUTCDay();
    const diff = day === 0 ? 6 : day - 1;
    const mon = new Date(localMs - diff * 86_400_000);
    const wy = mon.getUTCFullYear();
    const wm = String(mon.getUTCMonth() + 1).padStart(2, '0');
    const wd = String(mon.getUTCDate()).padStart(2, '0');
    return { bucket: `${wy}-${wm}-${wd}`, label: `${wm}/${wd} 周` };
  }
  return { bucket: `${yyyy}-${mm}-${dd}`, label: `${mm}/${dd}` };
}

export class UsageService {
  constructor(private readonly db: AppDb) {}

  private async resolveChannelModelDef(
    channelRow: ModelChannelRow | null | undefined,
    model: string,
  ): Promise<ChannelModelDef | null> {
    if (!channelRow || !Array.isArray(channelRow.modelsJson)) return null;
    const norm = (model || '').trim().toLowerCase();
    return (
      channelRow.modelsJson.find(
        (m) => m && typeof m.id === 'string' && m.id.trim().toLowerCase() === norm,
      ) ?? null
    );
  }

  /**
   * Records a live `usage` host event into `token_usage_ledger` idempotently AND updates
   * `sessions.tokenUsageJson` with cumulative `__normalizedTotals` + watermarks without
   * breaking raw top-level context-window fields (`tokenUsage.last`, `modelContextWindow`).
   */
  async recordLiveUsageEvent(
    hostId: string,
    env: SequencedEventEnvelope,
  ): Promise<{ updatedTokenUsageJson: Record<string, unknown> } | null> {
    if (!env.sessionId) return null;
    const payload =
      env.payload && typeof env.payload === 'object'
        ? (env.payload as Record<string, unknown>)
        : {};

    const [ses] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, env.sessionId))
      .limit(1);
    if (!ses) return null;

    const [taskRow, channelRow, overrides, wfRows] = await Promise.all([
      ses.taskId
        ? this.db
            .select()
            .from(tasks)
            .where(eq(tasks.id, ses.taskId))
            .limit(1)
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
      ses.channelId
        ? this.db
            .select()
            .from(modelChannels)
            .where(eq(modelChannels.id, ses.channelId))
            .limit(1)
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
      this.db.select().from(modelPricingOverrides),
      ses.taskId
        ? this.db
            .select({ id: workflowRuns.id })
            .from(workflowRuns)
            .where(eq(workflowRuns.taskId, ses.taskId))
            .limit(1)
        : Promise.resolve([]),
    ]);

    const priorUsageJson =
      ses.tokenUsageJson && typeof ses.tokenUsageJson === 'object'
        ? (ses.tokenUsageJson as Record<string, unknown>)
        : {};

    const isResumedThread = Boolean(ses.parentSessionId || ses.externalThreadId);
    const isParentResumedSession = Boolean(ses.parentSessionId);
    const delta = normalizeUsageDelta(payload, ses.harness, priorUsageJson, {
      isResumedThread,
      isParentResumedSession,
    });

    const billingKind = classifyBillingKind(ses.channelId, channelRow);
    const chModelDef = await this.resolveChannelModelDef(channelRow, ses.model);
    const rate = resolveEffectiveModelPricing(ses.model, ses.harness, {
      overrides,
      channelModelDef: chModelDef,
    });

    const prevNorm = (priorUsageJson.__normalizedTotals as Partial<NormalizedSessionTotals> | undefined) ?? {};
    let nextNorm: NormalizedSessionTotals = {
      turns: nonNeg(prevNorm.turns),
      uncachedInputTokens: nonNeg(prevNorm.uncachedInputTokens),
      cacheWriteTokens: nonNeg(prevNorm.cacheWriteTokens),
      cacheReadTokens: nonNeg(prevNorm.cacheReadTokens),
      inputTokens: nonNeg(prevNorm.inputTokens),
      outputTokens: nonNeg(prevNorm.outputTokens),
      reasoningTokens: nonNeg(prevNorm.reasoningTokens),
      totalTokens: nonNeg(prevNorm.totalTokens),
      actualCostUsd: typeof prevNorm.actualCostUsd === 'number' ? prevNorm.actualCostUsd : 0,
      equivalentCostUsd: typeof prevNorm.equivalentCostUsd === 'number' ? prevNorm.equivalentCostUsd : 0,
    };

    let lastAcpLiveBucketKey =
      typeof priorUsageJson.__lastAcpLiveBucketKey === 'string'
        ? priorUsageJson.__lastAcpLiveBucketKey
        : undefined;

    if (delta && delta.totalTokens > 0) {
      const cost = computeDualTrackUsd(delta, billingKind, rate, delta.explicitCliCostUsd);
      const recordedAt = env.ts && !Number.isNaN(Date.parse(env.ts)) ? new Date(env.ts) : new Date();
      const baseValues = {
        id: `tul_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        hostId,
        projectId: taskRow?.projectId ?? null,
        taskId: ses.taskId,
        sessionId: ses.id,
        harness: ses.harness,
        channelId: ses.channelId ?? null,
        billingKind,
        model: ses.model || taskRow?.model || '',
        effort: ses.effort || taskRow?.effort || '',
        sessionRole: classifySessionRole(ses, taskRow),
        orchestrationSource: classifyOrchestrationSource(taskRow, {
          hasWorkflowRun: wfRows.length > 0,
        }),
        uncachedInputTokens: delta.uncachedInputTokens,
        cacheWriteTokens: delta.cacheWriteTokens,
        cacheReadTokens: delta.cacheReadTokens,
        outputTokens: delta.outputTokens,
        reasoningTokens: delta.reasoningTokens,
        totalTokens: delta.totalTokens,
        contextUsedTokens: delta.contextUsedTokens,
        contextWindowTokens: delta.contextWindowTokens,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
        isEstimated: delta.isEstimated,
        recordedAt,
      };

      if (delta.acpUsedWatermark !== undefined) {
        // Coalesce high-frequency streaming generic-ACP `usage_update` ticks (e.g. Droid)
        // into one ledger row per 5-minute turn bucket so `turns` isn't inflated 300x.
        const bucketIdx = Math.floor(recordedAt.getTime() / 300_000);
        const sourceKey = `acp_live:${ses.id}:${bucketIdx}`;
        const isSameBucket = lastAcpLiveBucketKey === sourceKey;
        await this.db
          .insert(tokenUsageLedger)
          .values({ ...baseValues, sourceKey })
          .onConflictDoUpdate({
            target: tokenUsageLedger.sourceKey,
            set: {
              uncachedInputTokens: sql`${tokenUsageLedger.uncachedInputTokens} + ${delta.uncachedInputTokens}`,
              cacheWriteTokens: sql`${tokenUsageLedger.cacheWriteTokens} + ${delta.cacheWriteTokens}`,
              cacheReadTokens: sql`${tokenUsageLedger.cacheReadTokens} + ${delta.cacheReadTokens}`,
              outputTokens: sql`${tokenUsageLedger.outputTokens} + ${delta.outputTokens}`,
              reasoningTokens: sql`${tokenUsageLedger.reasoningTokens} + ${delta.reasoningTokens}`,
              totalTokens: sql`${tokenUsageLedger.totalTokens} + ${delta.totalTokens}`,
              contextUsedTokens: delta.contextUsedTokens,
              contextWindowTokens: delta.contextWindowTokens,
              actualCostUsd: sql`${tokenUsageLedger.actualCostUsd} + ${cost.actualCostUsd}`,
              equivalentCostUsd: sql`${tokenUsageLedger.equivalentCostUsd} + ${cost.equivalentCostUsd}`,
              recordedAt,
            },
          });
        lastAcpLiveBucketKey = sourceKey;
        const deltaIn = delta.uncachedInputTokens + delta.cacheWriteTokens + delta.cacheReadTokens;
        nextNorm = {
          turns: nextNorm.turns + (isSameBucket ? 0 : 1),
          uncachedInputTokens: nextNorm.uncachedInputTokens + delta.uncachedInputTokens,
          cacheWriteTokens: nextNorm.cacheWriteTokens + delta.cacheWriteTokens,
          cacheReadTokens: nextNorm.cacheReadTokens + delta.cacheReadTokens,
          inputTokens: nextNorm.inputTokens + deltaIn,
          outputTokens: nextNorm.outputTokens + delta.outputTokens,
          reasoningTokens: nextNorm.reasoningTokens + delta.reasoningTokens,
          totalTokens: nextNorm.totalTokens + delta.totalTokens,
          actualCostUsd: roundUsd(nextNorm.actualCostUsd + cost.actualCostUsd),
          equivalentCostUsd: roundUsd(nextNorm.equivalentCostUsd + cost.equivalentCostUsd),
        };
      } else {
        const sourceKey = `ev:${hostId}:${env.seq}`;
        const inserted = await this.db
          .insert(tokenUsageLedger)
          .values({ ...baseValues, sourceKey })
          .onConflictDoNothing({ target: tokenUsageLedger.sourceKey })
          .returning({ id: tokenUsageLedger.id });

        if (inserted.length > 0) {
          const deltaIn = delta.uncachedInputTokens + delta.cacheWriteTokens + delta.cacheReadTokens;
          nextNorm = {
            turns: nextNorm.turns + 1,
            uncachedInputTokens: nextNorm.uncachedInputTokens + delta.uncachedInputTokens,
            cacheWriteTokens: nextNorm.cacheWriteTokens + delta.cacheWriteTokens,
            cacheReadTokens: nextNorm.cacheReadTokens + delta.cacheReadTokens,
            inputTokens: nextNorm.inputTokens + deltaIn,
            outputTokens: nextNorm.outputTokens + delta.outputTokens,
            reasoningTokens: nextNorm.reasoningTokens + delta.reasoningTokens,
            totalTokens: nextNorm.totalTokens + delta.totalTokens,
            actualCostUsd: roundUsd(nextNorm.actualCostUsd + cost.actualCostUsd),
            equivalentCostUsd: roundUsd(nextNorm.equivalentCostUsd + cost.equivalentCostUsd),
          };
        }
      }
    }

    const priorThreadWms =
      priorUsageJson.__codexThreadWatermarks &&
      typeof priorUsageJson.__codexThreadWatermarks === 'object'
        ? { ...(priorUsageJson.__codexThreadWatermarks as Record<string, unknown>) }
        : {};
    if (delta?.codexTotalWatermark) {
      priorThreadWms[delta.codexThreadKey ?? '__default__'] = delta.codexTotalWatermark;
    }

    const updatedTokenUsageJson: Record<string, unknown> = {
      ...payload,
      __normalizedTotals: nextNorm,
      ...(Object.keys(priorThreadWms).length > 0 ? { __codexThreadWatermarks: priorThreadWms } : {}),
      ...(delta?.codexTotalWatermark
        ? { __codexTotalWatermark: delta.codexTotalWatermark }
        : priorUsageJson.__codexTotalWatermark
          ? { __codexTotalWatermark: priorUsageJson.__codexTotalWatermark }
          : {}),
      ...(delta?.antigravityTurnWatermark
        ? { __antigravityTurnWatermark: delta.antigravityTurnWatermark }
        : priorUsageJson.__antigravityTurnWatermark
          ? { __antigravityTurnWatermark: priorUsageJson.__antigravityTurnWatermark }
          : {}),
      ...(delta?.acpUsedWatermark !== undefined
        ? { __acpUsedWatermark: delta.acpUsedWatermark }
        : priorUsageJson.__acpUsedWatermark !== undefined
          ? { __acpUsedWatermark: priorUsageJson.__acpUsedWatermark }
          : {}),
      ...(lastAcpLiveBucketKey ? { __lastAcpLiveBucketKey: lastAcpLiveBucketKey } : {}),
    };

    await this.db
      .update(sessions)
      .set({ tokenUsageJson: updatedTokenUsageJson })
      .where(eq(sessions.id, ses.id));

    return { updatedTokenUsageJson };
  }

  /**
   * When a turn settles (idle / failed / interrupted) on a harness that emitted zero `usage`
   * frames during that turn (e.g. ACP providers or mid-turn interrupts), computes a CJK-aware
   * BPE estimate from that turn's user + assistant + reasoning messages and records an
   * idempotent `isEstimated = true` ledger entry.
   */
  async recordEstimatedTurnIfMissing(
    hostId: string,
    taskId: string,
    sessionId?: string | null,
  ): Promise<void> {
    if (!sessionId) return;
    const [ses] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!ses) return;

    const sesEvents = await this.db
      .select()
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, taskId), eq(hostEvents.sessionId, sessionId)))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));

    if (sesEvents.length === 0) return;

    // Locate latest user prompt boundary for this session
    let lastUserIdx = -1;
    for (let i = sesEvents.length - 1; i >= 0; i -= 1) {
      const ev = sesEvents[i]!;
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message' && p.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }

    const turnEvents = lastUserIdx >= 0 ? sesEvents.slice(lastUserIdx) : sesEvents;
    const anchorEvent = lastUserIdx >= 0 ? sesEvents[lastUserIdx]! : sesEvents[0]!;
    const turnStartMs =
      anchorEvent.createdAt instanceof Date
        ? anchorEvent.createdAt.getTime()
        : Date.parse(String(anchorEvent.createdAt));

    // If an exact `usage` event already appeared in this turn, skip estimation
    if (turnEvents.some((ev) => ev.eventType === 'usage')) {
      return;
    }

    const existingLedger = await this.db
      .select({ id: tokenUsageLedger.id, recordedAt: tokenUsageLedger.recordedAt })
      .from(tokenUsageLedger)
      .where(eq(tokenUsageLedger.sessionId, sessionId));
    if (
      existingLedger.some((row) => {
        const ms = row.recordedAt instanceof Date ? row.recordedAt.getTime() : Date.parse(String(row.recordedAt));
        return Number.isFinite(ms) && Number.isFinite(turnStartMs) && ms >= turnStartMs - 1000;
      })
    ) {
      return;
    }

    let userText = '';
    let assistantText = '';
    let reasoningText = '';
    let toolText = '';
    for (const ev of turnEvents) {
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message') {
        const txt = typeof p.text === 'string' ? p.text : '';
        if (p.role === 'user') userText += `\n${txt}`;
        else assistantText += txt;
      } else if (ev.eventType === 'reasoning') {
        const txt = typeof p.text === 'string' ? p.text : '';
        reasoningText += txt;
      } else if (ev.eventType === 'tool_call') {
        const summary = typeof p.summary === 'string' ? p.summary : '';
        toolText += `\n${summary}`;
      }
    }

    const estInput = estimateTextTokens(userText.trim());
    const estReasoning = estimateTextTokens(reasoningText.trim());
    const estAssistant = estimateTextTokens(assistantText.trim()) + estimateTextTokens(toolText.trim());
    const estOutput = estAssistant + estReasoning;
    const totalTokens = estInput + estOutput;
    if (totalTokens <= 0) return;

    const [taskRow, channelRow, overrides, wfRows] = await Promise.all([
      this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
        .then((r) => r[0] ?? null),
      ses.channelId
        ? this.db
            .select()
            .from(modelChannels)
            .where(eq(modelChannels.id, ses.channelId))
            .limit(1)
            .then((r) => r[0] ?? null)
        : Promise.resolve(null),
      this.db.select().from(modelPricingOverrides),
      this.db
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(eq(workflowRuns.taskId, taskId))
        .limit(1),
    ]);

    const billingKind = classifyBillingKind(ses.channelId, channelRow);
    const chModelDef = await this.resolveChannelModelDef(channelRow, ses.model);
    const rate = resolveEffectiveModelPricing(ses.model, ses.harness, {
      overrides,
      channelModelDef: chModelDef,
    });
    const cost = computeDualTrackUsd(
      {
        uncachedInputTokens: estInput,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: estOutput,
        reasoningTokens: estReasoning,
      },
      billingKind,
      rate,
      null,
    );

    const sourceKey = `turn_est:${sessionId}:${anchorEvent.id}`;
    const inserted = await this.db
      .insert(tokenUsageLedger)
      .values({
        id: `tul_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        sourceKey,
        hostId,
        projectId: taskRow?.projectId ?? null,
        taskId,
        sessionId,
        harness: ses.harness,
        channelId: ses.channelId ?? null,
        billingKind,
        model: ses.model || taskRow?.model || '',
        effort: ses.effort || taskRow?.effort || '',
        sessionRole: classifySessionRole(ses, taskRow),
        orchestrationSource: classifyOrchestrationSource(taskRow, {
          hasWorkflowRun: wfRows.length > 0,
        }),
        uncachedInputTokens: estInput,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: estOutput,
        reasoningTokens: estReasoning,
        totalTokens,
        contextUsedTokens: null,
        contextWindowTokens: null,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
        isEstimated: true,
        recordedAt: new Date(),
      })
      .onConflictDoNothing({ target: tokenUsageLedger.sourceKey })
      .returning({ id: tokenUsageLedger.id });

    if (inserted.length > 0) {
      const priorUsageJson =
        ses.tokenUsageJson && typeof ses.tokenUsageJson === 'object'
          ? (ses.tokenUsageJson as Record<string, unknown>)
          : {};
      const prevNorm = (priorUsageJson.__normalizedTotals as Partial<NormalizedSessionTotals> | undefined) ?? {};
      const nextNorm: NormalizedSessionTotals = {
        turns: nonNeg(prevNorm.turns) + 1,
        uncachedInputTokens: nonNeg(prevNorm.uncachedInputTokens) + estInput,
        cacheWriteTokens: nonNeg(prevNorm.cacheWriteTokens),
        cacheReadTokens: nonNeg(prevNorm.cacheReadTokens),
        inputTokens: nonNeg(prevNorm.inputTokens) + estInput,
        outputTokens: nonNeg(prevNorm.outputTokens) + estOutput,
        reasoningTokens: nonNeg(prevNorm.reasoningTokens) + estReasoning,
        totalTokens: nonNeg(prevNorm.totalTokens) + totalTokens,
        actualCostUsd: roundUsd((typeof prevNorm.actualCostUsd === 'number' ? prevNorm.actualCostUsd : 0) + cost.actualCostUsd),
        equivalentCostUsd: roundUsd(
          (typeof prevNorm.equivalentCostUsd === 'number' ? prevNorm.equivalentCostUsd : 0) + cost.equivalentCostUsd,
        ),
      };
      await this.db
        .update(sessions)
        .set({ tokenUsageJson: { ...priorUsageJson, __normalizedTotals: nextNorm } })
        .where(eq(sessions.id, sessionId));
    }
  }

  /**
   * Idempotent startup historical backfill (`1.A`):
   * Replays persisted `host_events` (`event_type = 'usage'`) and any legacy `sessions.token_usage_json`
   * snapshots missing ledger entries using `ON CONFLICT (source_key) DO NOTHING`.
   */
  async backfillHistoricalUsage(): Promise<{ backfilledEvents: number; backfilledSessions: number }> {
    // Self-heal any stale v1 Antigravity event rows that fell back to generic ACP estimation
    // before `_meta.antigravity.turnUsage` exact parsing was added.
    await this.db
      .delete(tokenUsageLedger)
      .where(
        and(
          eq(tokenUsageLedger.harness, 'antigravity'),
          eq(tokenUsageLedger.isEstimated, true),
          like(tokenUsageLedger.sourceKey, 'ev:%'),
        ),
      );

    const [allUsageEvents, allSessions, allTasks, allChannels, allOverrides, allWfRuns, existingKeysRows] =
      await Promise.all([
        this.db
          .select()
          .from(hostEvents)
          .where(eq(hostEvents.eventType, 'usage'))
          .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq)),
        this.db.select().from(sessions).orderBy(asc(sessions.startedAt)),
        this.db.select().from(tasks),
        this.db.select().from(modelChannels),
        this.db.select().from(modelPricingOverrides),
        this.db.select({ taskId: workflowRuns.taskId }).from(workflowRuns),
        this.db.select({ sourceKey: tokenUsageLedger.sourceKey, sessionId: tokenUsageLedger.sessionId }).from(tokenUsageLedger),
      ]);

    const existingSourceKeys = new Set(existingKeysRows.map((r) => r.sourceKey));
    const sessionsWithLedger = new Set(
      existingKeysRows.map((r) => r.sessionId).filter((id): id is string => Boolean(id)),
    );
    const sessionById = new Map(allSessions.map((s) => [s.id, s]));
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const channelById = new Map(allChannels.map((c) => [c.id, c]));
    const wfTaskIds = new Set(allWfRuns.map((w) => w.taskId));

    // In-memory rolling watermark per session while replaying historical `usage` events chronologically
    const rollingSessionState = new Map<string, Record<string, unknown>>();
    const pendingEventInserts: Array<typeof tokenUsageLedger.$inferInsert> = [];
    const acpBucketMap = new Map<string, typeof tokenUsageLedger.$inferInsert>();

    for (const ev of allUsageEvents) {
      if (!ev.sessionId) continue;
      const ses = sessionById.get(ev.sessionId);
      if (!ses) continue;

      const payload =
        ev.payloadJson && typeof ev.payloadJson === 'object'
          ? (ev.payloadJson as Record<string, unknown>)
          : {};
      const priorState = rollingSessionState.get(ses.id) ?? {};
      const delta = normalizeUsageDelta(payload, ses.harness, priorState, {
        isResumedThread: Boolean(ses.parentSessionId || ses.externalThreadId),
        isParentResumedSession: Boolean(ses.parentSessionId),
      });
      if (delta?.codexTotalWatermark) {
        const wms =
          priorState.__codexThreadWatermarks && typeof priorState.__codexThreadWatermarks === 'object'
            ? (priorState.__codexThreadWatermarks as Record<string, unknown>)
            : {};
        wms[delta.codexThreadKey ?? '__default__'] = delta.codexTotalWatermark;
        priorState.__codexThreadWatermarks = wms;
        priorState.__codexTotalWatermark = delta.codexTotalWatermark;
      }
      if (delta?.antigravityTurnWatermark) {
        priorState.__antigravityTurnWatermark = delta.antigravityTurnWatermark;
      }
      if (delta?.acpUsedWatermark !== undefined) {
        priorState.__acpUsedWatermark = delta.acpUsedWatermark;
      }
      rollingSessionState.set(ses.id, priorState);

      if (!delta || delta.totalTokens <= 0) continue;

      const taskRow = ses.taskId ? taskById.get(ses.taskId) ?? null : null;
      const chRow = ses.channelId ? channelById.get(ses.channelId) ?? null : null;
      const billingKind = classifyBillingKind(ses.channelId, chRow);
      const chModelDef = await this.resolveChannelModelDef(chRow, ses.model);
      const rate = resolveEffectiveModelPricing(ses.model, ses.harness, {
        overrides: allOverrides,
        channelModelDef: chModelDef,
      });
      const cost = computeDualTrackUsd(delta, billingKind, rate, delta.explicitCliCostUsd);
      const recordedAt = ev.createdAt instanceof Date ? ev.createdAt : new Date(String(ev.createdAt));
      const recMs = recordedAt.getTime();

      if (delta.acpUsedWatermark !== undefined) {
        // Coalesce high-frequency streaming ACP `usage_update` events (e.g. Droid) per session-hour
        const hourBucket = Number.isFinite(recMs) ? Math.floor(recMs / 3_600_000) : 0;
        const sourceKey = `acp_bf:${ses.id}:${hourBucket}`;
        sessionsWithLedger.add(ses.id);
        if (existingSourceKeys.has(sourceKey)) continue;
        const existingBucket = acpBucketMap.get(sourceKey);
        if (existingBucket) {
          existingBucket.uncachedInputTokens = (existingBucket.uncachedInputTokens ?? 0) + delta.uncachedInputTokens;
          existingBucket.cacheWriteTokens = (existingBucket.cacheWriteTokens ?? 0) + delta.cacheWriteTokens;
          existingBucket.cacheReadTokens = (existingBucket.cacheReadTokens ?? 0) + delta.cacheReadTokens;
          existingBucket.outputTokens = (existingBucket.outputTokens ?? 0) + delta.outputTokens;
          existingBucket.reasoningTokens = (existingBucket.reasoningTokens ?? 0) + delta.reasoningTokens;
          existingBucket.totalTokens = (existingBucket.totalTokens ?? 0) + delta.totalTokens;
          existingBucket.contextUsedTokens = delta.contextUsedTokens ?? existingBucket.contextUsedTokens;
          existingBucket.contextWindowTokens = delta.contextWindowTokens ?? existingBucket.contextWindowTokens;
          existingBucket.actualCostUsd = roundUsd((existingBucket.actualCostUsd ?? 0) + cost.actualCostUsd);
          existingBucket.equivalentCostUsd = roundUsd((existingBucket.equivalentCostUsd ?? 0) + cost.equivalentCostUsd);
          existingBucket.recordedAt = recordedAt;
        } else {
          acpBucketMap.set(sourceKey, {
            id: `tul_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
            sourceKey,
            hostId: ev.hostId,
            projectId: taskRow?.projectId ?? null,
            taskId: ses.taskId,
            sessionId: ses.id,
            harness: ses.harness,
            channelId: ses.channelId ?? null,
            billingKind,
            model: ses.model || taskRow?.model || '',
            effort: ses.effort || taskRow?.effort || '',
            sessionRole: classifySessionRole(ses, taskRow),
            orchestrationSource: classifyOrchestrationSource(taskRow, {
              hasWorkflowRun: Boolean(taskRow && wfTaskIds.has(taskRow.id)),
            }),
            uncachedInputTokens: delta.uncachedInputTokens,
            cacheWriteTokens: delta.cacheWriteTokens,
            cacheReadTokens: delta.cacheReadTokens,
            outputTokens: delta.outputTokens,
            reasoningTokens: delta.reasoningTokens,
            totalTokens: delta.totalTokens,
            contextUsedTokens: delta.contextUsedTokens,
            contextWindowTokens: delta.contextWindowTokens,
            actualCostUsd: cost.actualCostUsd,
            equivalentCostUsd: cost.equivalentCostUsd,
            isEstimated: delta.isEstimated,
            recordedAt,
          });
        }
        continue;
      }

      const sourceKey = `ev:${ev.hostId}:${ev.seq}`;
      if (existingSourceKeys.has(sourceKey)) continue;
      existingSourceKeys.add(sourceKey);
      sessionsWithLedger.add(ses.id);

      pendingEventInserts.push({
        id: `tul_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        sourceKey,
        hostId: ev.hostId,
        projectId: taskRow?.projectId ?? null,
        taskId: ses.taskId,
        sessionId: ses.id,
        harness: ses.harness,
        channelId: ses.channelId ?? null,
        billingKind,
        model: ses.model || taskRow?.model || '',
        effort: ses.effort || taskRow?.effort || '',
        sessionRole: classifySessionRole(ses, taskRow),
        orchestrationSource: classifyOrchestrationSource(taskRow, {
          hasWorkflowRun: Boolean(taskRow && wfTaskIds.has(taskRow.id)),
        }),
        uncachedInputTokens: delta.uncachedInputTokens,
        cacheWriteTokens: delta.cacheWriteTokens,
        cacheReadTokens: delta.cacheReadTokens,
        outputTokens: delta.outputTokens,
        reasoningTokens: delta.reasoningTokens,
        totalTokens: delta.totalTokens,
        contextUsedTokens: delta.contextUsedTokens,
        contextWindowTokens: delta.contextWindowTokens,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
        isEstimated: delta.isEstimated,
        recordedAt,
      });
    }

    for (const bucketRow of acpBucketMap.values()) {
      existingSourceKeys.add(bucketRow.sourceKey);
      pendingEventInserts.push(bucketRow);
    }

    const BATCH_SIZE = 500;
    let backfilledEvents = 0;
    for (let i = 0; i < pendingEventInserts.length; i += BATCH_SIZE) {
      const chunk = pendingEventInserts.slice(i, i + BATCH_SIZE);
      const inserted = await this.db
        .insert(tokenUsageLedger)
        .values(chunk)
        .onConflictDoNothing({ target: tokenUsageLedger.sourceKey })
        .returning({ id: tokenUsageLedger.id });
      backfilledEvents += inserted.length;
    }

    // Fallback backfill for legacy sessions that stored `tokenUsageJson` directly without matching `host_events`
    const pendingSessionInserts: Array<typeof tokenUsageLedger.$inferInsert> = [];
    for (const ses of allSessions) {
      if (sessionsWithLedger.has(ses.id)) continue;
      const sourceKey = `backfill_ses:${ses.id}`;
      if (existingSourceKeys.has(sourceKey)) continue;
      const raw =
        ses.tokenUsageJson && typeof ses.tokenUsageJson === 'object'
          ? (ses.tokenUsageJson as Record<string, unknown>)
          : null;
      if (!raw || Object.keys(raw).length === 0) continue;

      const delta = normalizeUsageDelta(raw, ses.harness, null, {
        isResumedThread: Boolean(ses.parentSessionId || ses.externalThreadId),
        isParentResumedSession: Boolean(ses.parentSessionId),
      });
      if (!delta || delta.totalTokens <= 0) continue;

      const taskRow = ses.taskId ? taskById.get(ses.taskId) ?? null : null;
      const chRow = ses.channelId ? channelById.get(ses.channelId) ?? null : null;
      const billingKind = classifyBillingKind(ses.channelId, chRow);
      const chModelDef = await this.resolveChannelModelDef(chRow, ses.model);
      const rate = resolveEffectiveModelPricing(ses.model, ses.harness, {
        overrides: allOverrides,
        channelModelDef: chModelDef,
      });
      const cost = computeDualTrackUsd(delta, billingKind, rate, delta.explicitCliCostUsd);

      existingSourceKeys.add(sourceKey);
      sessionsWithLedger.add(ses.id);
      pendingSessionInserts.push({
        id: `tul_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        sourceKey,
        hostId: ses.hostId,
        projectId: taskRow?.projectId ?? null,
        taskId: ses.taskId,
        sessionId: ses.id,
        harness: ses.harness,
        channelId: ses.channelId ?? null,
        billingKind,
        model: ses.model || taskRow?.model || '',
        effort: ses.effort || taskRow?.effort || '',
        sessionRole: classifySessionRole(ses, taskRow),
        orchestrationSource: classifyOrchestrationSource(taskRow, {
          hasWorkflowRun: Boolean(taskRow && wfTaskIds.has(taskRow.id)),
        }),
        uncachedInputTokens: delta.uncachedInputTokens,
        cacheWriteTokens: delta.cacheWriteTokens,
        cacheReadTokens: delta.cacheReadTokens,
        outputTokens: delta.outputTokens,
        reasoningTokens: delta.reasoningTokens,
        totalTokens: delta.totalTokens,
        contextUsedTokens: delta.contextUsedTokens,
        contextWindowTokens: delta.contextWindowTokens,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
        isEstimated: delta.isEstimated,
        recordedAt:
          ses.endedAt instanceof Date
            ? ses.endedAt
            : ses.startedAt instanceof Date
              ? ses.startedAt
              : new Date(),
      });
    }

    let backfilledSessions = 0;
    for (let i = 0; i < pendingSessionInserts.length; i += BATCH_SIZE) {
      const chunk = pendingSessionInserts.slice(i, i + BATCH_SIZE);
      const inserted = await this.db
        .insert(tokenUsageLedger)
        .values(chunk)
        .onConflictDoNothing({ target: tokenUsageLedger.sourceKey })
        .returning({ id: tokenUsageLedger.id });
      backfilledSessions += inserted.length;
    }

    return { backfilledEvents, backfilledSessions };
  }

  /**
   * Re-applies active custom `model_pricing_overrides` to a ledger row on read so user pricing
   * edits take effect immediately across historical analytics without re-writing the ledger.
   */
  private applyPricingOverrideOnRead(
    row: TokenUsageLedgerRow,
    overrides: ModelPricingOverrideRow[],
  ): { actualCostUsd: number; equivalentCostUsd: number } {
    if (overrides.length === 0) {
      return { actualCostUsd: row.actualCostUsd, equivalentCostUsd: row.equivalentCostUsd };
    }
    const resolved = resolveEffectiveModelPricing(row.model, row.harness, { overrides });
    if (resolved.source !== 'custom_override') {
      return { actualCostUsd: row.actualCostUsd, equivalentCostUsd: row.equivalentCostUsd };
    }
    return computeDualTrackUsd(
      {
        uncachedInputTokens: row.uncachedInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        cacheReadTokens: row.cacheReadTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
      },
      row.billingKind === 'byok_api' ? 'byok_api' : 'subscription',
      resolved,
      null,
    );
  }

  async getAnalytics(params: UsageAnalyticsFilter = {}) {
    const nowMs = Date.now();
    const tzOffsetMinutes =
      typeof params.tzOffsetMinutes === 'number' && Number.isFinite(params.tzOffsetMinutes)
        ? Math.max(-840, Math.min(840, Math.round(params.tzOffsetMinutes)))
        : -480; // Default Asia/Shanghai (UTC+8 => getTimezoneOffset() = -480)

    let fromMs: number;
    let toMs: number;
    if (params.from && !Number.isNaN(Date.parse(params.from))) {
      fromMs = Date.parse(params.from);
      toMs =
        params.to && !Number.isNaN(Date.parse(params.to))
          ? Date.parse(params.to)
          : nowMs;
      if (toMs < fromMs) {
        const tmp = fromMs;
        fromMs = toMs;
        toMs = tmp;
      }
    } else {
      const days = Math.max(1, Math.min(Number(params.days ?? 30) || 30, 365));
      toMs = nowMs;
      fromMs = nowMs - days * 86_400_000;
    }

    const spanDays = Math.max(0.04, (toMs - fromMs) / 86_400_000);
    const granularity: UsageGranularity =
      params.granularity && ['hour', 'day', 'week', 'month'].includes(params.granularity)
        ? params.granularity
        : spanDays <= 2
          ? 'hour'
          : spanDays <= 62
            ? 'day'
            : spanDays <= 185
              ? 'week'
              : 'month';

    const fromDate = new Date(fromMs);
    const toDate = new Date(toMs);

    const [
      rawLedgerRows,
      allProjects,
      allHosts,
      allTasks,
      allSessions,
      allChannels,
      allOverrides,
      rateLimitEvents,
      imageArtifacts,
      channelAuditRows,
      allQuotas,
    ] = await Promise.all([
      this.db
        .select()
        .from(tokenUsageLedger)
        .where(and(gte(tokenUsageLedger.recordedAt, fromDate), lte(tokenUsageLedger.recordedAt, toDate)))
        .orderBy(asc(tokenUsageLedger.recordedAt)),
      this.db.select().from(projects),
      this.db.select().from(hosts),
      this.db.select().from(tasks),
      this.db
        .select()
        .from(sessions)
        .where(gte(sessions.startedAt, fromDate))
        .orderBy(desc(sessions.startedAt)),
      this.db.select().from(modelChannels),
      this.db.select().from(modelPricingOverrides),
      this.db
        .select()
        .from(hostEvents)
        .where(
          and(
            eq(hostEvents.eventType, 'rate_limit'),
            gte(hostEvents.createdAt, fromDate),
            lte(hostEvents.createdAt, toDate),
          ),
        ),
      this.db
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.kind, 'image'),
            gte(artifacts.createdAt, fromDate),
            lte(artifacts.createdAt, toDate),
          ),
        ),
      this.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetType, 'model_channel'))
        .orderBy(asc(auditLogs.createdAt)),
      this.db.select().from(quotaStates),
    ]);

    const projectMap = new Map(allProjects.map((p) => [p.id, p]));
    const hostMap = new Map(allHosts.map((h) => [h.id, h]));
    const taskMap = new Map(allTasks.map((t) => [t.id, t]));
    const sessionMap = new Map(allSessions.map((s) => [s.id, s]));
    const channelMap = new Map(allChannels.map((c) => [c.id, c]));

    // Recover display names & metadata for historical deleted channels from audit logs
    const deletedChannelInfo = new Map<
      string,
      { name?: string; carrierHarness?: string; wireProtocol?: string; origin?: string }
    >();
    for (const log of channelAuditRows) {
      if (!log.targetId) continue;
      const d =
        log.detailJson && typeof log.detailJson === 'object'
          ? (log.detailJson as Record<string, unknown>)
          : {};
      const prev = deletedChannelInfo.get(log.targetId) ?? {};
      deletedChannelInfo.set(log.targetId, {
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : prev.name,
        carrierHarness:
          typeof d.carrierHarness === 'string' && d.carrierHarness.trim()
            ? d.carrierHarness.trim()
            : prev.carrierHarness,
        wireProtocol:
          typeof d.wireProtocol === 'string' && d.wireProtocol.trim()
            ? d.wireProtocol.trim()
            : prev.wireProtocol,
        origin: typeof d.origin === 'string' && d.origin.trim() ? d.origin.trim() : prev.origin,
      });
    }

    // Extract native CLI host-level custom provider hints (e.g. ~/.codex/config.toml baseUrlHost)
    const nativeProviderHintByHarness = new Map<string, string>();
    for (const q of allQuotas) {
      if (params.hostId && q.hostId !== params.hostId) continue;
      if (q.modelKey.startsWith('channel:')) continue;
      const dj =
        q.detailJson && typeof q.detailJson === 'object'
          ? (q.detailJson as Record<string, unknown>)
          : {};
      const cp =
        dj.customProvider && typeof dj.customProvider === 'object'
          ? (dj.customProvider as Record<string, unknown>)
          : null;
      const hint =
        extractHostFromUrl(typeof cp?.baseUrlHost === 'string' ? cp.baseUrlHost : null) ??
        extractHostFromUrl(typeof cp?.baseUrl === 'string' ? cp.baseUrl : null);
      if (hint && !nativeProviderHintByHarness.has(q.harness)) {
        nativeProviderHintByHarness.set(q.harness, hint);
      }
    }

    const matchesChannelFilter = (
      cid: string | null | undefined,
      harness: string,
      bk: UsageBillingKind,
    ): boolean => {
      if (params.billingKind && bk !== params.billingKind) return false;
      if (!params.channelId) return true;
      if (params.channelId === '__subscription__') return bk === 'subscription';
      if (params.channelId === '__byok__') return bk === 'byok_api';
      if (params.channelId.startsWith('__sub_')) {
        return !cid && harness === params.channelId.slice('__sub_'.length);
      }
      return cid === params.channelId;
    };

    const filteredRows = rawLedgerRows.filter((r) => {
      if (params.projectId && r.projectId !== params.projectId) return false;
      if (params.hostId && r.hostId !== params.hostId) return false;
      if (params.harness && r.harness !== params.harness) return false;
      const bk: UsageBillingKind = r.billingKind === 'byok_api' ? 'byok_api' : 'subscription';
      if (!matchesChannelFilter(r.channelId, r.harness, bk)) return false;
      if (params.model && r.model.toLowerCase() !== params.model.toLowerCase()) return false;
      if (params.orchestrationSource && r.orchestrationSource !== params.orchestrationSource) return false;
      if (params.sessionRole && r.sessionRole !== params.sessionRole) return false;
      return true;
    });

    const totalsMetrics = emptyMetrics();
    const taskIdSet = new Set<string>();
    const sessionIdSet = new Set<string>();
    let exactTurns = 0;
    let estimatedTurns = 0;

    type BucketAgg = {
      bucket: string;
      label: string;
      uncachedInputTokens: number;
      cacheWriteTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      actualCostUsd: number;
      subscriptionEquivalentUsd: number;
      turns: number;
      byHarness: Record<string, number>;
      byOrchestration: Record<string, number>;
    };
    const seriesMap = new Map<string, BucketAgg>();

    const byHarnessMap = new Map<
      string,
      UsageTokenMetrics & {
        harness: string;
        sessionIds: Set<string>;
        turns: number;
        rateLimits: number;
        imageCalls: number;
      }
    >();
    const ensureHarness = (h: string) => {
      let row = byHarnessMap.get(h);
      if (!row) {
        row = { ...emptyMetrics(), harness: h, sessionIds: new Set(), turns: 0, rateLimits: 0, imageCalls: 0 };
        byHarnessMap.set(h, row);
      }
      return row;
    };

    const byChannelMap = new Map<
      string,
      UsageTokenMetrics & {
        channelId: string;
        channelName: string;
        billingKind: UsageBillingKind;
        channelKind: UsageChannelKind;
        carrierHarness: string;
        wireProtocol: string;
        enabled: boolean;
        isDeleted: boolean;
        providerHint: string | null;
        sessionIds: Set<string>;
        turns: number;
        rateLimits: number;
      }
    >();
    const ensureChannel = (cid: string | null, harness: string, billingKind: UsageBillingKind) => {
      const key = cid || `__sub_${harness}`;
      let row = byChannelMap.get(key);
      if (!row) {
        const ch = cid ? channelMap.get(cid) : null;
        const delInfo = cid && !ch ? deletedChannelInfo.get(cid) : undefined;
        const isDeleted = Boolean(cid && !ch);
        const wireProtocol = ch?.wireProtocol ?? (cid ? delInfo?.wireProtocol ?? 'custom_deleted' : 'native_subscription');
        const channelKind = classifyChannelKind(cid, wireProtocol);
        const effectiveBilling: UsageBillingKind = ch
          ? classifyBillingKind(cid, ch)
          : cid && wireProtocol === 'factory_subscription'
            ? 'subscription'
            : billingKind;
        const channelName = ch
          ? ch.name
          : cid
            ? delInfo?.name
              ? `${delInfo.name}（已删除）`
              : `历史自定义渠道 (${cid.slice(0, 8)})`
            : NATIVE_HARNESS_CHANNEL_NAMES[harness] ?? `官方订阅 (${harness})`;
        const providerHint = ch
          ? extractHostFromUrl(ch.baseUrl)
          : cid
            ? extractHostFromUrl(delInfo?.origin)
            : nativeProviderHintByHarness.get(harness) ?? null;

        row = {
          ...emptyMetrics(),
          channelId: key,
          channelName,
          billingKind: effectiveBilling,
          channelKind,
          carrierHarness: ch?.carrierHarness ?? delInfo?.carrierHarness ?? harness,
          wireProtocol,
          enabled: ch ? Boolean(ch.enabled) : !isDeleted,
          isDeleted,
          providerHint,
          sessionIds: new Set(),
          turns: 0,
          rateLimits: 0,
        };
        byChannelMap.set(key, row);
      }
      return row;
    };

    // Pre-seed all configured model channels and active host native CLIs so configured channels
    // remain visible (with 0 usage) instead of vanishing when no turns occurred in the selected period.
    const hasNarrowEntityFilter = Boolean(
      params.projectId || params.model || params.orchestrationSource || params.sessionRole,
    );
    if (!hasNarrowEntityFilter) {
      for (const ch of allChannels) {
        const bk = classifyBillingKind(ch.id, ch);
        if (params.harness && ch.carrierHarness !== params.harness) continue;
        if (!matchesChannelFilter(ch.id, ch.carrierHarness, bk)) continue;
        ensureChannel(ch.id, ch.carrierHarness, bk);
        ensureHarness(ch.carrierHarness);
      }
      const discoveredNativeHarnesses = new Set<string>();
      for (const hst of allHosts) {
        if (hst.revokedAt) continue;
        if (params.hostId && hst.id !== params.hostId) continue;
        const clis = Array.isArray(hst.clisJson) ? hst.clisJson : [];
        for (const item of clis) {
          if (!item || typeof item !== 'object') continue;
          const cli = item as { kind?: unknown; installed?: unknown; credentialPresent?: unknown };
          if (typeof cli.kind === 'string' && cli.kind && (cli.installed === true || cli.credentialPresent === true)) {
            discoveredNativeHarnesses.add(cli.kind);
          }
        }
      }
      for (const q of allQuotas) {
        if (params.hostId && q.hostId !== params.hostId) continue;
        if (q.harness && !q.modelKey.startsWith('channel:')) {
          discoveredNativeHarnesses.add(q.harness);
        }
      }
      for (const nh of discoveredNativeHarnesses) {
        if (params.harness && nh !== params.harness) continue;
        if (matchesChannelFilter(null, nh, 'subscription')) {
          ensureChannel(null, nh, 'subscription');
          ensureHarness(nh);
        }
      }
    }

    const byModelMap = new Map<
      string,
      UsageTokenMetrics & {
        model: string;
        harness: string;
        effort: string;
        sessionIds: Set<string>;
        turns: number;
      }
    >();
    const byProjectMap = new Map<
      string,
      UsageTokenMetrics & {
        projectId: string;
        projectName: string;
        hostId: string;
        hostName: string;
        taskIds: Set<string>;
        turns: number;
      }
    >();
    const byHostMap = new Map<
      string,
      UsageTokenMetrics & {
        hostId: string;
        hostName: string;
        online: boolean;
        taskIds: Set<string>;
        turns: number;
      }
    >();
    const byOrchMap = new Map<
      string,
      UsageTokenMetrics & {
        source: string;
        taskIds: Set<string>;
        sessionIds: Set<string>;
        turns: number;
      }
    >();
    const byRoleMap = new Map<
      string,
      UsageTokenMetrics & {
        role: string;
        sessionIds: Set<string>;
        turns: number;
      }
    >();
    const byTaskMap = new Map<
      string,
      UsageTokenMetrics & {
        taskId: string;
        title: string;
        projectId: string | null;
        projectName: string;
        harnesses: Set<string>;
        orchestrationSource: string;
        turns: number;
        lastActiveMs: number;
      }
    >();

    for (const r of filteredRows) {
      const cost = this.applyPricingOverrideOnRead(r, allOverrides);
      const effectiveRow = {
        ...r,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
      };
      const billingKind: UsageBillingKind =
        r.billingKind === 'byok_api' ? 'byok_api' : 'subscription';

      accumulateMetrics(totalsMetrics, effectiveRow);
      if (r.taskId) taskIdSet.add(r.taskId);
      if (r.sessionId) sessionIdSet.add(r.sessionId);
      if (r.isEstimated) estimatedTurns += 1;
      else exactTurns += 1;

      const recMs = r.recordedAt instanceof Date ? r.recordedAt.getTime() : Date.parse(String(r.recordedAt));
      const { bucket, label } = formatBucketKeyAndLabel(
        Number.isFinite(recMs) ? recMs : nowMs,
        granularity,
        tzOffsetMinutes,
      );
      let sEntry = seriesMap.get(bucket);
      if (!sEntry) {
        sEntry = {
          bucket,
          label,
          uncachedInputTokens: 0,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          actualCostUsd: 0,
          subscriptionEquivalentUsd: 0,
          turns: 0,
          byHarness: {},
          byOrchestration: {},
        };
        seriesMap.set(bucket, sEntry);
      }
      sEntry.uncachedInputTokens += r.uncachedInputTokens;
      sEntry.cacheWriteTokens += r.cacheWriteTokens;
      sEntry.cacheReadTokens += r.cacheReadTokens;
      sEntry.outputTokens += r.outputTokens;
      sEntry.reasoningTokens += r.reasoningTokens;
      sEntry.totalTokens += r.totalTokens;
      sEntry.actualCostUsd += effectiveRow.actualCostUsd;
      if (billingKind !== 'byok_api') {
        sEntry.subscriptionEquivalentUsd += effectiveRow.equivalentCostUsd;
      }
      sEntry.turns += 1;
      sEntry.byHarness[r.harness] = (sEntry.byHarness[r.harness] ?? 0) + r.totalTokens;
      sEntry.byOrchestration[r.orchestrationSource] =
        (sEntry.byOrchestration[r.orchestrationSource] ?? 0) + r.totalTokens;

      // By Harness
      const hRow = ensureHarness(r.harness);
      accumulateMetrics(hRow, effectiveRow);
      if (r.sessionId) hRow.sessionIds.add(r.sessionId);
      hRow.turns += 1;

      // By Channel / Subscription
      const cRow = ensureChannel(r.channelId, r.harness, billingKind);
      accumulateMetrics(cRow, effectiveRow);
      if (r.sessionId) cRow.sessionIds.add(r.sessionId);
      cRow.turns += 1;

      // By Model + Effort
      const mName = r.model?.trim() || `${r.harness} (default)`;
      const mEff = r.effort?.trim() || 'default';
      const mKey = `${r.harness}::${mName.toLowerCase()}::${mEff.toLowerCase()}`;
      let mRow = byModelMap.get(mKey);
      if (!mRow) {
        mRow = { ...emptyMetrics(), model: mName, harness: r.harness, effort: mEff, sessionIds: new Set(), turns: 0 };
        byModelMap.set(mKey, mRow);
      }
      accumulateMetrics(mRow, effectiveRow);
      if (r.sessionId) mRow.sessionIds.add(r.sessionId);
      mRow.turns += 1;

      // By Project
      const pKey = r.projectId || '__unassigned__';
      let pRow = byProjectMap.get(pKey);
      if (!pRow) {
        const proj = r.projectId ? projectMap.get(r.projectId) : null;
        const hst = hostMap.get(proj?.hostId ?? r.hostId);
        pRow = {
          ...emptyMetrics(),
          projectId: pKey,
          projectName: proj?.name ?? '自由对话 / 未归属项目',
          hostId: proj?.hostId ?? r.hostId,
          hostName: hst?.name ?? r.hostId,
          taskIds: new Set(),
          turns: 0,
        };
        byProjectMap.set(pKey, pRow);
      }
      accumulateMetrics(pRow, effectiveRow);
      if (r.taskId) pRow.taskIds.add(r.taskId);
      pRow.turns += 1;

      // By Host
      let hostRow = byHostMap.get(r.hostId);
      if (!hostRow) {
        const hst = hostMap.get(r.hostId);
        hostRow = {
          ...emptyMetrics(),
          hostId: r.hostId,
          hostName: hst?.name ?? r.hostId,
          online: Boolean(hst?.online),
          taskIds: new Set(),
          turns: 0,
        };
        byHostMap.set(r.hostId, hostRow);
      }
      accumulateMetrics(hostRow, effectiveRow);
      if (r.taskId) hostRow.taskIds.add(r.taskId);
      hostRow.turns += 1;

      // By Orchestration Source
      let oRow = byOrchMap.get(r.orchestrationSource);
      if (!oRow) {
        oRow = { ...emptyMetrics(), source: r.orchestrationSource, taskIds: new Set(), sessionIds: new Set(), turns: 0 };
        byOrchMap.set(r.orchestrationSource, oRow);
      }
      accumulateMetrics(oRow, effectiveRow);
      if (r.taskId) oRow.taskIds.add(r.taskId);
      if (r.sessionId) oRow.sessionIds.add(r.sessionId);
      oRow.turns += 1;

      // By Session Role
      let roleRow = byRoleMap.get(r.sessionRole);
      if (!roleRow) {
        roleRow = { ...emptyMetrics(), role: r.sessionRole, sessionIds: new Set(), turns: 0 };
        byRoleMap.set(r.sessionRole, roleRow);
      }
      accumulateMetrics(roleRow, effectiveRow);
      if (r.sessionId) roleRow.sessionIds.add(r.sessionId);
      roleRow.turns += 1;

      // Top Tasks
      if (r.taskId) {
        let tEntry = byTaskMap.get(r.taskId);
        if (!tEntry) {
          const tObj = taskMap.get(r.taskId);
          const proj = (r.projectId ? projectMap.get(r.projectId) : null) ?? (tObj ? projectMap.get(tObj.projectId) : null);
          tEntry = {
            ...emptyMetrics(),
            taskId: r.taskId,
            title: tObj?.title ?? r.taskId,
            projectId: proj?.id ?? r.projectId ?? null,
            projectName: proj?.name ?? '自由对话',
            harnesses: new Set(),
            orchestrationSource: r.orchestrationSource,
            turns: 0,
            lastActiveMs: 0,
          };
          byTaskMap.set(r.taskId, tEntry);
        }
        accumulateMetrics(tEntry, effectiveRow);
        tEntry.harnesses.add(r.harness);
        tEntry.turns += 1;
        if (Number.isFinite(recMs) && recMs > tEntry.lastActiveMs) {
          tEntry.lastActiveMs = recMs;
        }
      }
    }

    // Also include session counts for sessions that started in range even if 0 tokens
    let totalSessionsInRange = sessionIdSet.size;
    for (const s of allSessions) {
      const tObj = taskMap.get(s.taskId);
      if (params.projectId && tObj?.projectId !== params.projectId) continue;
      if (params.hostId && s.hostId !== params.hostId) continue;
      if (params.harness && s.harness !== params.harness) continue;
      const ch = s.channelId ? channelMap.get(s.channelId) : null;
      const bk = classifyBillingKind(s.channelId, ch);
      if (!matchesChannelFilter(s.channelId, s.harness, bk)) continue;
      if (!sessionIdSet.has(s.id)) {
        sessionIdSet.add(s.id);
        totalSessionsInRange += 1;
        ensureHarness(s.harness).sessionIds.add(s.id);
        ensureChannel(s.channelId ?? null, s.harness, bk).sessionIds.add(s.id);
      }
    }

    // Rate-limit events within range + filters
    let totalRateLimits = 0;
    for (const ev of rateLimitEvents) {
      const tObj = ev.taskId ? taskMap.get(ev.taskId) : null;
      const sObj = ev.sessionId ? sessionMap.get(ev.sessionId) : null;
      if (params.projectId && tObj?.projectId !== params.projectId) continue;
      if (params.hostId && ev.hostId !== params.hostId) continue;
      const h = sObj?.harness ?? tObj?.harness ?? 'unknown';
      if (params.harness && h !== params.harness) continue;
      const cid = sObj?.channelId ?? tObj?.channelId ?? null;
      const ch = cid ? channelMap.get(cid) : null;
      const bk = classifyBillingKind(cid, ch);
      if (!matchesChannelFilter(cid, h, bk)) continue;
      ensureHarness(h).rateLimits += 1;
      ensureChannel(cid, h, bk).rateLimits += 1;
      totalRateLimits += 1;
    }

    // Image generation calls within range + filters
    let totalImageCalls = 0;
    for (const art of imageArtifacts) {
      const tObj = taskMap.get(art.taskId);
      if (params.projectId && tObj?.projectId !== params.projectId) continue;
      if (params.hostId && tObj?.hostId !== params.hostId) continue;
      if (params.harness && params.harness !== 'codex') continue;
      ensureHarness('codex').imageCalls += 1;
      totalImageCalls += 1;
    }

    const finalizedTotals = finalizeMetrics(totalsMetrics);

    const series = Array.from(seriesMap.values())
      .sort((a, b) => a.bucket.localeCompare(b.bucket))
      .map((s) => ({
        ...s,
        actualCostUsd: roundUsd(s.actualCostUsd),
        subscriptionEquivalentUsd: roundUsd(s.subscriptionEquivalentUsd),
      }));

    const byHarness = Array.from(byHarnessMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          harness: row.harness,
          sessions: row.sessionIds.size,
          turns: row.turns,
          rateLimits: row.rateLimits,
          imageCalls: row.imageCalls,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.sessions - a.sessions);

    const channelRank = (r: { isDeleted: boolean; channelKind: UsageChannelKind; enabled: boolean }) => {
      if (r.isDeleted) return 3;
      if (r.channelKind === 'native_cli') return 2;
      return r.enabled ? 0 : 1;
    };

    const byChannel = Array.from(byChannelMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          channelId: row.channelId,
          channelName: row.channelName,
          billingKind: row.billingKind,
          channelKind: row.channelKind,
          carrierHarness: row.carrierHarness,
          wireProtocol: row.wireProtocol,
          enabled: row.enabled,
          isDeleted: row.isDeleted,
          providerHint: row.providerHint,
          sessions: row.sessionIds.size,
          turns: row.turns,
          rateLimits: row.rateLimits,
          ...fin,
        };
      })
      .sort(
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          b.sessions - a.sessions ||
          channelRank(a) - channelRank(b) ||
          a.channelName.localeCompare(b.channelName),
      );

    const byModel = Array.from(byModelMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          model: row.model,
          harness: row.harness,
          effort: row.effort,
          sessions: row.sessionIds.size,
          turns: row.turns,
          avgTokensPerTurn: row.turns > 0 ? Math.round(fin.totalTokens / row.turns) : 0,
          reasoningSharePercent: roundPct(fin.reasoningTokens, fin.outputTokens),
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byProject = Array.from(byProjectMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          projectId: row.projectId,
          projectName: row.projectName,
          hostId: row.hostId,
          hostName: row.hostName,
          tasks: row.taskIds.size,
          turns: row.turns,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byHost = Array.from(byHostMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          hostId: row.hostId,
          hostName: row.hostName,
          online: row.online,
          tasks: row.taskIds.size,
          turns: row.turns,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byOrchestration = Array.from(byOrchMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          source: row.source,
          tasks: row.taskIds.size,
          sessions: row.sessionIds.size,
          turns: row.turns,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byRole = Array.from(byRoleMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          role: row.role,
          sessions: row.sessionIds.size,
          turns: row.turns,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const topTasks = Array.from(byTaskMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          taskId: row.taskId,
          title: row.title,
          projectId: row.projectId,
          projectName: row.projectName,
          harnesses: Array.from(row.harnesses),
          orchestrationSource: row.orchestrationSource,
          turns: row.turns,
          lastActiveAt: row.lastActiveMs > 0 ? new Date(row.lastActiveMs).toISOString() : null,
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 25);

    return {
      disclaimer: USAGE_DISCLAIMER,
      range: {
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
        granularity,
      },
      totals: {
        tasks: taskIdSet.size,
        sessions: totalSessionsInRange,
        turns: exactTurns + estimatedTurns,
        exactTurns,
        estimatedTurns,
        avgTokensPerTurn:
          exactTurns + estimatedTurns > 0
            ? Math.round(finalizedTotals.totalTokens / (exactTurns + estimatedTurns))
            : 0,
        rateLimits: totalRateLimits,
        imageCalls: totalImageCalls,
        ...finalizedTotals,
      },
      series,
      byHarness,
      byChannel,
      byModel,
      byProject,
      byHost,
      byOrchestration,
      byRole,
      topTasks,
    };
  }

  async getTaskUsage(taskId: string) {
    const [rows, allOverrides, allChannels, channelAuditRows] = await Promise.all([
      this.db
        .select()
        .from(tokenUsageLedger)
        .where(eq(tokenUsageLedger.taskId, taskId))
        .orderBy(asc(tokenUsageLedger.recordedAt)),
      this.db.select().from(modelPricingOverrides),
      this.db.select().from(modelChannels),
      this.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetType, 'model_channel'))
        .orderBy(asc(auditLogs.createdAt)),
    ]);
    const channelMap = new Map(allChannels.map((c) => [c.id, c]));
    const deletedNameMap = new Map<string, string>();
    for (const log of channelAuditRows) {
      if (!log.targetId) continue;
      const d =
        log.detailJson && typeof log.detailJson === 'object'
          ? (log.detailJson as Record<string, unknown>)
          : {};
      if (typeof d.name === 'string' && d.name.trim()) {
        deletedNameMap.set(log.targetId, d.name.trim());
      }
    }

    const totals = emptyMetrics();
    let exactTurns = 0;
    let estimatedTurns = 0;
    const byHarnessMap = new Map<
      string,
      UsageTokenMetrics & {
        harness: string;
        channelId: string | null;
        channelName: string | null;
        billingKind: UsageBillingKind;
        turns: number;
      }
    >();

    const turns = rows.map((r, idx) => {
      const cost = this.applyPricingOverrideOnRead(r, allOverrides);
      const effectiveRow = { ...r, actualCostUsd: cost.actualCostUsd, equivalentCostUsd: cost.equivalentCostUsd };
      const bk: UsageBillingKind = r.billingKind === 'byok_api' ? 'byok_api' : 'subscription';
      accumulateMetrics(totals, effectiveRow);
      if (r.isEstimated) estimatedTurns += 1;
      else exactTurns += 1;

      const hKey = `${r.harness}::${r.channelId ?? 'native'}`;
      let hEntry = byHarnessMap.get(hKey);
      if (!hEntry) {
        const ch = r.channelId ? channelMap.get(r.channelId) : null;
        const delName = r.channelId && !ch ? deletedNameMap.get(r.channelId) : undefined;
        hEntry = {
          ...emptyMetrics(),
          harness: r.harness,
          channelId: r.channelId ?? null,
          channelName: ch
            ? ch.name
            : r.channelId
              ? delName
                ? `${delName}（已删除）`
                : `历史渠道 (${r.channelId.slice(0, 8)})`
              : null,
          billingKind: bk,
          turns: 0,
        };
        byHarnessMap.set(hKey, hEntry);
      }
      accumulateMetrics(hEntry, effectiveRow);
      hEntry.turns += 1;

      return {
        id: r.id,
        turnIndex: idx + 1,
        sessionId: r.sessionId,
        harness: r.harness,
        model: r.model,
        effort: r.effort,
        billingKind: bk,
        sessionRole: r.sessionRole,
        uncachedInputTokens: r.uncachedInputTokens,
        cacheWriteTokens: r.cacheWriteTokens,
        cacheReadTokens: r.cacheReadTokens,
        outputTokens: r.outputTokens,
        reasoningTokens: r.reasoningTokens,
        totalTokens: r.totalTokens,
        contextUsedTokens: r.contextUsedTokens,
        contextWindowTokens: r.contextWindowTokens,
        actualCostUsd: roundUsd(effectiveRow.actualCostUsd),
        equivalentCostUsd: roundUsd(effectiveRow.equivalentCostUsd),
        isEstimated: r.isEstimated,
        recordedAt: r.recordedAt instanceof Date ? r.recordedAt.toISOString() : String(r.recordedAt),
      };
    });

    const finalizedTaskTotals = finalizeMetrics(totals);
    const byHarness = Array.from(byHarnessMap.values())
      .map((row) => {
        const fin = finalizeMetrics(row);
        return {
          harness: row.harness,
          channelId: row.channelId,
          channelName: row.channelName,
          billingKind: row.billingKind,
          turns: row.turns,
          sharePercent: roundPct(fin.totalTokens, finalizedTaskTotals.totalTokens),
          ...fin,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    return {
      taskId,
      totals: {
        turns: rows.length,
        exactTurns,
        estimatedTurns,
        ...finalizedTaskTotals,
      },
      byHarness,
      turns,
    };
  }

  /**
   * Backwards-compatible `/api/usage/summary` response backed by the normalized ledger.
   */
  async getLegacySummary(params: { projectId?: string; harness?: string; days?: number }) {
    const days = Math.max(1, Math.min(Number(params.days ?? 30) || 30, 365));
    const [analytics, allQuotas] = await Promise.all([
      this.getAnalytics({
        days,
        projectId: params.projectId,
        harness: params.harness,
      }),
      this.db.select().from(quotaStates),
    ]);

    return {
      disclaimer: USAGE_DISCLAIMER,
      days,
      totals: {
        sessions: analytics.totals.sessions,
        inputTokens: analytics.totals.inputTokens,
        outputTokens: analytics.totals.outputTokens,
        totalTokens: analytics.totals.totalTokens,
        uncachedInputTokens: analytics.totals.uncachedInputTokens,
        cacheWriteTokens: analytics.totals.cacheWriteTokens,
        cacheReadTokens: analytics.totals.cacheReadTokens,
        reasoningTokens: analytics.totals.reasoningTokens,
        cacheHitRate: analytics.totals.cacheHitRate,
        actualCostUsd: analytics.totals.actualCostUsd,
        subscriptionEquivalentUsd: analytics.totals.subscriptionEquivalentUsd,
        rateLimits: analytics.totals.rateLimits,
        imageCalls: analytics.totals.imageCalls,
      },
      byHarness: analytics.byHarness.map((h) => ({
        harness: h.harness,
        sessions: h.sessions,
        inputTokens: h.inputTokens,
        outputTokens: h.outputTokens,
        cacheReadTokens: h.cacheReadTokens,
        cacheHitRate: h.cacheHitRate,
        actualCostUsd: h.actualCostUsd,
        subscriptionEquivalentUsd: h.subscriptionEquivalentUsd,
        rateLimits: h.rateLimits,
        imageCalls: h.imageCalls,
      })),
      byChannel: analytics.byChannel
        .filter((c) => !c.channelId.startsWith('__sub_'))
        .map((c) => ({
          channelId: c.channelId,
          channelName: c.channelName,
          carrierHarness: c.carrierHarness,
          wireProtocol: c.wireProtocol,
          sessions: c.sessions,
          inputTokens: c.inputTokens,
          outputTokens: c.outputTokens,
          totalTokens: c.totalTokens,
          estimatedCostUsd: c.billingKind === 'byok_api' ? c.actualCostUsd : c.subscriptionEquivalentUsd,
          rateLimits: c.rateLimits,
        })),
      quotas: allQuotas,
    };
  }

  async listPricingCatalog(): Promise<{
    publicPresets: PublicPricingPreset[];
    overrides: Array<{
      id: string;
      modelPattern: string;
      displayName: string;
      inputPricePer1M: number;
      cacheWritePricePer1M: number;
      cacheReadPricePer1M: number;
      outputPricePer1M: number;
      updatedAt: string;
    }>;
  }> {
    const rows = await this.db
      .select()
      .from(modelPricingOverrides)
      .orderBy(asc(modelPricingOverrides.modelPattern));
    return {
      publicPresets: PUBLIC_MODEL_PRICING,
      overrides: rows.map((r) => ({
        id: r.id,
        modelPattern: r.modelPattern,
        displayName: r.displayName,
        inputPricePer1M: r.inputPricePer1M,
        cacheWritePricePer1M: r.cacheWritePricePer1M,
        cacheReadPricePer1M: r.cacheReadPricePer1M,
        outputPricePer1M: r.outputPricePer1M,
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : String(r.updatedAt),
      })),
    };
  }

  async upsertPricingOverride(input: {
    modelPattern: string;
    displayName?: string;
    inputPricePer1M: number;
    cacheWritePricePer1M?: number;
    cacheReadPricePer1M?: number;
    outputPricePer1M: number;
  }) {
    const pattern = input.modelPattern.trim().toLowerCase();
    if (!pattern) throw new Error('modelPattern is required');
    const inP = Math.max(0, Number(input.inputPricePer1M));
    const cwP =
      input.cacheWritePricePer1M !== undefined
        ? Math.max(0, Number(input.cacheWritePricePer1M))
        : Math.round(inP * 1.25 * 1000) / 1000;
    const crP =
      input.cacheReadPricePer1M !== undefined
        ? Math.max(0, Number(input.cacheReadPricePer1M))
        : Math.round(inP * 0.1 * 1000) / 1000;
    const outP = Math.max(0, Number(input.outputPricePer1M));
    const now = new Date();
    const id = `mpo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    await this.db
      .insert(modelPricingOverrides)
      .values({
        id,
        modelPattern: pattern,
        displayName: input.displayName?.trim() || pattern,
        inputPricePer1M: inP,
        cacheWritePricePer1M: cwP,
        cacheReadPricePer1M: crP,
        outputPricePer1M: outP,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: modelPricingOverrides.modelPattern,
        set: {
          displayName: input.displayName?.trim() || pattern,
          inputPricePer1M: inP,
          cacheWritePricePer1M: cwP,
          cacheReadPricePer1M: crP,
          outputPricePer1M: outP,
          updatedAt: now,
        },
      });

    const [saved] = await this.db
      .select()
      .from(modelPricingOverrides)
      .where(eq(modelPricingOverrides.modelPattern, pattern))
      .limit(1);
    return saved;
  }

  async deletePricingOverride(id: string): Promise<void> {
    await this.db.delete(modelPricingOverrides).where(eq(modelPricingOverrides.id, id));
  }
}
