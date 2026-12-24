import crypto from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import { isDroidCoreModel } from '../channels/factorySubscription.js';
import type { AppDb } from '../db/index.js';
import {
  hostEvents,
  hosts,
  modelChannels,
  modelPricingOverrides,
  quotaStates,
  sessions,
  subscriptionPlanConfigs,
  tasks,
  tokenUsageLedger,
  type ModelChannelRow,
  type ModelPricingOverrideRow,
  type SubscriptionPlanConfigRow,
  type TokenUsageLedgerRow,
} from '../db/schema.js';
import { coalesceTaskEventsForWire } from '../sessions/wireProjection.js';
import { computeDualTrackUsd, resolveEffectiveModelPricing } from './pricing.js';
import { UsageService } from './service.js';

export interface SubscriptionPlanPoolBudget {
  budget5hUsd: number | null;
  budgetWeeklyUsd: number | null;
  budgetMonthlyUsd?: number | null;
}

export interface SubscriptionPlanPreset {
  id: string;
  harness: string;
  label: string;
  shortLabel: string;
  monthlyPriceUsd: number | null;
  has5hWindow: boolean;
  unsupported5hReason?: string;
  hasWeeklyWindow: boolean;
  unsupportedWeeklyReason?: string;
  budget5hUsd: number | null;
  budgetWeeklyUsd: number | null;
  budgetMonthlyUsd?: number | null;
  poolBudgets?: Record<string, SubscriptionPlanPoolBudget>;
  referenceTokens5h: number | null;
  referenceTokensWeekly: number | null;
  highlights: string;
}

export interface SubscriptionWindowMetrics {
  turns: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  equivalentCostUsd: number;
  actualCostUsd: number;
}

export interface SubscriptionWindowGauge {
  supported: boolean;
  unsupportedReason: string | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  officialUsedPercent: number | null;
  estimatedUsedPercent: number | null;
  hasExplicitBudgetCeiling: boolean;
  elapsedPercent: number | null;
  expectedRemainingPercent: number | null;
  paceDeltaPercent: number | null;
  paceStage: 'on_pace' | 'reserve' | 'deficit' | 'critical_deficit' | null;
  willLastUntilReset: boolean | null;
  dailyTargetPercent: number | null;
  externalUsageDetected: boolean;
  partialCoverageDetected: boolean;
  managedEquivalentCostUsd: number;
  localExternalEquivalentCostUsd: number;
  source:
    | 'official_telemetry'
    | 'calibrated_hybrid'
    | 'local_transcript'
    | 'ledger_estimate'
    | 'unsupported';
  status: 'normal' | 'warning' | 'exhausted' | 'unlimited';
  windowStartAt: string | null;
  resetAt: string | null;
  burnRateUsdPerHour: number;
  burnRateTokensPerMin: number;
  pacingRatio: number | null;
  projectedExhaustionAt: string | null;
  budgetUsd: number | null;
  budgetTokens: number | null;
  impliedBudgetUsd: number | null;
  planReferenceUsd: number | null;
  estimatedRemainingUsd: number | null;
  empiricalLowerBoundUsd: number | null;
  empiricalWindowCapacityUsd: number | null;
  estimatedRemainingTurns: number | null;
  estimatedRemainingDecodeMinutes: number | null;
  metrics: SubscriptionWindowMetrics;
}

export interface SubscriptionValueTrack {
  window5hEquivalentUsd: number;
  window5hManagedUsd: number;
  window5hLocalExternalUsd: number;
  window5hTokens: number;
  weeklyEquivalentUsd: number;
  weeklyManagedUsd: number;
  weeklyLocalExternalUsd: number;
  weeklyTokens: number;
  weeklyTurns: number;
  weeklyCacheHitRate: number;
  projectedMonthlyEquivalentUsd: number;
  monthlyPlanFeeUsd: number | null;
  roiMultiplier: number | null;
  plan5hCapacityUsd: number | null;
  planWeeklyCapacityUsd: number | null;
  planMonthlyCapacityUsd: number | null;
  planWeeklyRemainingUsd: number | null;
  planCapacityMultiplier: number | null;
  coverageMode: 'full_local_and_managed' | 'managed_only' | 'partial_external' | 'none';
}

export interface SubscriptionSubPoolItem {
  key: string;
  label: string;
  fiveHourUsedPct: number | null;
  fiveHourResetAt: string | null;
  weeklyUsedPct: number | null;
  weeklyResetAt: string | null;
  monthlyUsedPct: number | null;
  monthlyResetAt: string | null;
  equivalentCostUsd7d?: number | null;
  sharePct7d?: number | null;
}

export interface SubscriptionModelTpsItem {
  model: string;
  avgDecodeTps: number | null;
  peakDecodeTps: number | null;
  avgTtftMs: number | null;
  sampledTurns: number;
  turns7d: number;
  outputTokens7d: number;
  totalTokens7d: number;
  equivalentCostUsd7d: number;
}

export interface SubscriptionQuotaPoolItem {
  key: string;
  label: string;
  modelsHint: string | null;
  status: 'normal' | 'warning' | 'exhausted';
  bindingWindow: '5h' | 'weekly' | 'monthly' | null;
  bindingNote: string | null;
  window5h: SubscriptionWindowGauge;
  windowWeekly: SubscriptionWindowGauge;
  windowMonthly: SubscriptionWindowGauge | null;
  models: SubscriptionModelTpsItem[];
}

export interface SubscriptionQuotaCardItem {
  key: string;
  scopeKey: string;
  harness: string;
  channelId: string | null;
  hostId: string | null;
  hostName: string | null;
  title: string;
  accountEmail: string | null;
  providerNote: string | null;
  planId: string;
  planLabel: string;
  planPriceMonthlyUsd: number | null;
  planSource: 'telemetry_detected' | 'auto_inferred' | 'user_configured' | 'unconfigured';
  custom5hCostUsd: number | null;
  customWeeklyCostUsd: number | null;
  custom5hTokens: number | null;
  customWeeklyTokens: number | null;
  availablePlans: SubscriptionPlanPreset[];
  telemetrySampledAt: string | null;
  resetCreditsAvailable: number | null;
  window5h: SubscriptionWindowGauge;
  windowWeekly: SubscriptionWindowGauge;
  pools: SubscriptionQuotaPoolItem[];
  subPools: SubscriptionSubPoolItem[];
  valueTrack: SubscriptionValueTrack;
  tpsAndLatency: {
    avgDecodeTps: number | null;
    peakDecodeTps: number | null;
    avgTtftMs: number | null;
    sampledTurns: number;
    byModel: SubscriptionModelTpsItem[];
  };
}

export interface SubscriptionTimelineBucket {
  bucket: string;
  label: string;
  totalTokens: number;
  outputTokens: number;
  equivalentCostUsd: number;
  turns: number;
  byHarness: Record<string, number>;
}

export interface SubscriptionQuotaDashboardResponse {
  generatedAt: string;
  summary: {
    activeSubscriptions: number;
    constrainedCount: number;
    fastBurnCount: number;
    tightest5h: {
      title: string;
      harness: string;
      remainingPercent: number;
      resetAt: string | null;
    } | null;
    tightestWeekly: {
      title: string;
      harness: string;
      remainingPercent: number;
      resetAt: string | null;
    } | null;
    earliestProjectedExhaustion: {
      title: string;
      harness: string;
      window: '5h' | 'weekly';
      at: string;
    } | null;
    window5hTotalEquivalentUsd: number;
    window5hTotalTokens: number;
    weeklyTotalEquivalentUsd: number;
    weeklyTotalTokens: number;
    overallAvgDecodeTps: number | null;
    overallPeakDecodeTps: number | null;
    overallAvgTtftMs: number | null;
    estimatedMonthlySubscriptionFeeUsd: number;
    projectedMonthlyEquivalentUsd: number;
    valueRoiMultiplier: number | null;
    totalPlanWeeklyCapacityUsd: number;
    totalPlanWeeklyRemainingUsd: number;
  };
  items: SubscriptionQuotaCardItem[];
  hourly5hTimeline: SubscriptionTimelineBucket[];
  daily7dTimeline: SubscriptionTimelineBucket[];
  planCatalog: SubscriptionPlanPreset[];
}

/**
 * Researched 2025–2026 subscription plan quota catalog across Claude Code, OpenAI Codex,
 * Google Antigravity, Factory Droid, and custom/API channels.
 */
export const SUBSCRIPTION_PLAN_CATALOG: SubscriptionPlanPreset[] = [
  // Claude Code (Anthropic) — 5h rolling session block + 7d weekly rolling limit
  {
    id: 'claude_pro',
    harness: 'claude',
    label: 'Claude Pro ($20/月 · 1x · 周等价 ~$125)',
    shortLabel: 'Pro ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 18,
    budgetWeeklyUsd: 125,
    referenceTokens5h: 1_800_000,
    referenceTokensWeekly: 12_500_000,
    highlights: '5h 滚动会话块 (~$18) + 7 天周上限 (~$125)，与 Claude.ai 共享额度池',
  },
  {
    id: 'claude_max5',
    harness: 'claude',
    label: 'Claude Max 5x ($100/月 · 5x · 周等价 ~$625)',
    shortLabel: 'Max 5x ($100)',
    monthlyPriceUsd: 100,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 90,
    budgetWeeklyUsd: 625,
    referenceTokens5h: 9_000_000,
    referenceTokensWeekly: 62_500_000,
    highlights: '5× Pro 容量：5h 滚动会话块 (~$90) + 7 天周上限 (~$625)，与 Claude.ai 共享额度池',
  },
  {
    id: 'claude_max20',
    harness: 'claude',
    label: 'Claude Max 20x / Ultra ($200/月 · 20x · 周等价 ~$2,500)',
    shortLabel: 'Max 20x ($200)',
    monthlyPriceUsd: 200,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 360,
    budgetWeeklyUsd: 2500,
    referenceTokens5h: 36_000_000,
    referenceTokensWeekly: 250_000_000,
    highlights: '20× Pro 容量：5h 滚动会话块 (~$360) + 高周上限 (~$2,500)，与 Claude.ai 共享额度池',
  },
  {
    id: 'claude_team',
    harness: 'claude',
    label: 'Claude Team Premium ($150/月 · 周等价 ~$750)',
    shortLabel: 'Team ($150)',
    monthlyPriceUsd: 150,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 110,
    budgetWeeklyUsd: 750,
    referenceTokens5h: 11_000_000,
    referenceTokensWeekly: 75_000_000,
    highlights: '团队席位 5h 滚动窗口 (~$110) + 7 天周配额 (~$750)',
  },

  // OpenAI Codex CLI (ChatGPT shared allowance)
  {
    id: 'codex_plus',
    harness: 'codex',
    label: 'ChatGPT Plus ($20/月 · 周等价 ~$90)',
    shortLabel: 'Plus ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 15,
    budgetWeeklyUsd: 90,
    referenceTokens5h: 2_500_000,
    referenceTokensWeekly: 15_000_000,
    highlights: 'ChatGPT 与 Codex 共享池：双层限制（5h ~$15 + 7 天周上限 ~$90）',
  },
  {
    id: 'codex_team',
    harness: 'codex',
    label: 'ChatGPT Team / Business ($30/月 · 周等价 ~$150)',
    shortLabel: 'Team ($30)',
    monthlyPriceUsd: 30,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 25,
    budgetWeeklyUsd: 150,
    referenceTokens5h: 4_000_000,
    referenceTokensWeekly: 25_000_000,
    highlights: '团队席位共享池：5h 窗口 (~$25) + 7 天周上限 (~$150)',
  },
  {
    id: 'codex_prolite',
    harness: 'codex',
    label: 'ChatGPT Pro Lite ($100/月 · 仅周额度 ~$450)',
    shortLabel: 'Pro Lite ($100)',
    monthlyPriceUsd: 100,
    has5hWindow: false,
    unsupported5hReason: 'ChatGPT Pro 系列不设 5h 窗口限制，仅受 7 天周额度约束',
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: 450,
    referenceTokens5h: null,
    referenceTokensWeekly: 75_000_000,
    highlights: '移除 5h 限制，仅按 7 天周额度池计费（约 5× Plus，周等价 ~$450）',
  },
  {
    id: 'codex_pro',
    harness: 'codex',
    label: 'ChatGPT Pro ($200/月 · 仅周额度 ~$900)',
    shortLabel: 'Pro ($200)',
    monthlyPriceUsd: 200,
    has5hWindow: false,
    unsupported5hReason: 'ChatGPT Pro 系列不设 5h 窗口限制，仅受 7 天周额度约束',
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: 900,
    referenceTokens5h: null,
    referenceTokensWeekly: 150_000_000,
    highlights: '移除 5h 限制，大周额度共享池（约 10× Plus，周等价 ~$900），支持额度重置卡',
  },
  {
    id: 'codex_free',
    harness: 'codex',
    label: 'ChatGPT Free ($0 · 基础周额度 ~$8)',
    shortLabel: 'Free ($0)',
    monthlyPriceUsd: 0,
    has5hWindow: false,
    unsupported5hReason: 'Free 账户无独立 5h 编码刷新窗口，按基础周配额约束',
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: 8,
    referenceTokens5h: null,
    referenceTokensWeekly: 1_200_000,
    highlights: '基础体验周额度 (~$8)',
  },

  // Google Antigravity
  {
    id: 'agy_auto',
    harness: 'antigravity',
    label: '官方遥测直显（点击指定本机套餐）',
    shortLabel: '待选本机套餐',
    monthlyPriceUsd: null,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: null,
    referenceTokens5h: null,
    referenceTokensWeekly: null,
    highlights: 'agy usage --json 不回传具体月费档位，按官方各模型池真实剩余百分比直显；可按主机独立指定实际套餐',
  },
  {
    id: 'agy_free',
    harness: 'antigravity',
    label: 'Antigravity Free / AI Plus ($0 · 周等价 ~$15)',
    shortLabel: 'Free (周刷新)',
    monthlyPriceUsd: 0,
    has5hWindow: false,
    unsupported5hReason: 'Antigravity Free 仅按周刷新配额，无 5h 滚动刷新',
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: 15,
    poolBudgets: {
      'gemini-models': { budget5hUsd: null, budgetWeeklyUsd: 10 },
      'claude-gpt-models': { budget5hUsd: null, budgetWeeklyUsd: 5 },
    },
    referenceTokens5h: null,
    referenceTokensWeekly: 3_000_000,
    highlights: '个人免费档仅提供固定周刷新池，无 5h 滚动回血',
  },
  {
    id: 'agy_pro',
    harness: 'antigravity',
    label: 'Google AI Pro ($19.99/月 · 1x · 双池周基准 ~$110)',
    shortLabel: 'AI Pro ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 30,
    budgetWeeklyUsd: 110,
    poolBudgets: {
      'gemini-models': { budget5hUsd: 25, budgetWeeklyUsd: 100 },
      'claude-gpt-models': { budget5hUsd: 5, budgetWeeklyUsd: 10 },
    },
    referenceTokens5h: 20_000_000,
    referenceTokensWeekly: 150_000_000,
    highlights: '1× 个人基准档：Gemini 池 (5h ~$25 / 周 ~$100) + Claude/GPT 池 (5h ~$5 / 周 ~$10)',
  },
  {
    id: 'agy_ultra5',
    harness: 'antigravity',
    label: 'Antigravity 5x / Team Premium ($99.99/月 · 5x · 双池周基准 ~$550)',
    shortLabel: '5x / Team Premium ($100)',
    monthlyPriceUsd: 100,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 137.5,
    budgetWeeklyUsd: 550,
    poolBudgets: {
      'gemini-models': { budget5hUsd: 125, budgetWeeklyUsd: 500 },
      'claude-gpt-models': { budget5hUsd: 12.5, budgetWeeklyUsd: 50 },
    },
    referenceTokens5h: 100_000_000,
    referenceTokensWeekly: 800_000_000,
    highlights: '5× 实测校准档：Gemini 池 (5h ~$125 / 周 ~$500) + Claude/GPT 池 (5h ~$12.5 / 周 ~$50)',
  },
  {
    id: 'agy_ultra',
    harness: 'antigravity',
    label: 'Google AI Ultra ($199.99/月 · 20x · 双池周基准 ~$2,200)',
    shortLabel: 'AI Ultra 20x ($200)',
    monthlyPriceUsd: 200,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 550,
    budgetWeeklyUsd: 2200,
    poolBudgets: {
      'gemini-models': { budget5hUsd: 500, budgetWeeklyUsd: 2000 },
      'claude-gpt-models': { budget5hUsd: 50, budgetWeeklyUsd: 200 },
    },
    referenceTokens5h: 350_000_000,
    referenceTokensWeekly: 2_800_000_000,
    highlights: '20× 顶配个人池 (4×5x)：Gemini 池 (5h ~$500 / 周 ~$2,000) + Claude/GPT 池 (5h ~$50 / 周 ~$200)',
  },
  {
    id: 'agy_team_standard',
    harness: 'antigravity',
    label: 'Gemini Team Standard ($30/月 · 1x · 双池周基准 ~$110)',
    shortLabel: 'Team Standard ($30)',
    monthlyPriceUsd: 30,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 30,
    budgetWeeklyUsd: 110,
    poolBudgets: {
      'gemini-models': { budget5hUsd: 25, budgetWeeklyUsd: 100 },
      'claude-gpt-models': { budget5hUsd: 5, budgetWeeklyUsd: 10 },
    },
    referenceTokens5h: 25_000_000,
    referenceTokensWeekly: 180_000_000,
    highlights: 'Google Workspace Team Standard (1× 基准)：Gemini 池 (5h ~$25 / 周 ~$100) + Claude/GPT 池 (5h ~$5 / 周 ~$10)',
  },
  {
    id: 'agy_team_premium',
    harness: 'antigravity',
    label: 'Gemini Team Premium ($100/月 · 5x · 双池周基准 ~$550)',
    shortLabel: 'Team Premium ($100)',
    monthlyPriceUsd: 100,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 137.5,
    budgetWeeklyUsd: 550,
    poolBudgets: {
      'gemini-models': { budget5hUsd: 125, budgetWeeklyUsd: 500 },
      'claude-gpt-models': { budget5hUsd: 12.5, budgetWeeklyUsd: 50 },
    },
    referenceTokens5h: 110_000_000,
    referenceTokensWeekly: 850_000_000,
    highlights: '5× Team Standard：Gemini 池 (5h ~$125 / 周 ~$500) + Claude/GPT 池 (5h ~$12.5 / 周 ~$50) + 组织 AI Credits 兜底',
  },

  // Factory Droid
  {
    id: 'droid_auto',
    harness: 'droid',
    label: '官方遥测直显（点击指定订阅档位）',
    shortLabel: '待选订阅档位',
    monthlyPriceUsd: null,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: null,
    referenceTokens5h: null,
    referenceTokensWeekly: null,
    highlights: 'Factory /api/billing/limits 返回 Standard 主池与 Droid Core 兜底池精确百分比，可手动指定对应月费档位',
  },
  {
    id: 'droid_pro',
    harness: 'droid',
    label: 'Factory Pro ($20/月 · 周 ~$90 / 月 ~$300)',
    shortLabel: 'Pro ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 25,
    budgetWeeklyUsd: 90,
    budgetMonthlyUsd: 300,
    poolBudgets: {
      standard: { budget5hUsd: 15, budgetWeeklyUsd: 60, budgetMonthlyUsd: 200 },
      core: { budget5hUsd: 10, budgetWeeklyUsd: 30, budgetMonthlyUsd: 100 },
    },
    referenceTokens5h: 3_500_000,
    referenceTokensWeekly: 20_000_000,
    highlights: 'Standard 主池 (周 ~$60 / 月 ~$200) + Droid Core 兜底池 (周 ~$30 / 月 ~$100)',
  },
  {
    id: 'droid_plus',
    harness: 'droid',
    label: 'Factory Plus ($100/月 · 5x · 周 ~$450 / 月 ~$1,500)',
    shortLabel: 'Plus ($100)',
    monthlyPriceUsd: 100,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 115,
    budgetWeeklyUsd: 450,
    budgetMonthlyUsd: 1500,
    poolBudgets: {
      standard: { budget5hUsd: 75, budgetWeeklyUsd: 300, budgetMonthlyUsd: 1000 },
      core: { budget5hUsd: 40, budgetWeeklyUsd: 150, budgetMonthlyUsd: 500 },
    },
    referenceTokens5h: 17_500_000,
    referenceTokensWeekly: 100_000_000,
    highlights: '约 5× Pro 容量：Standard 主池 (周 ~$300 / 月 ~$1,000) + Core 池 (周 ~$150 / 月 ~$500)',
  },
  {
    id: 'droid_max',
    harness: 'droid',
    label: 'Factory Max ($200/月 · 10x · 周 ~$900 / 月 ~$3,000)',
    shortLabel: 'Max ($200)',
    monthlyPriceUsd: 200,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 230,
    budgetWeeklyUsd: 900,
    budgetMonthlyUsd: 3000,
    poolBudgets: {
      standard: { budget5hUsd: 150, budgetWeeklyUsd: 600, budgetMonthlyUsd: 2000 },
      core: { budget5hUsd: 80, budgetWeeklyUsd: 300, budgetMonthlyUsd: 1000 },
    },
    referenceTokens5h: 35_000_000,
    referenceTokensWeekly: 200_000_000,
    highlights: '约 10× Pro 容量：Standard 主池 (周 ~$600 / 月 ~$2,000) + Core 池 (周 ~$300 / 月 ~$1,000)',
  },

  // DeepSeek / Custom Channel
  {
    id: 'dsh_payg',
    harness: 'dsh',
    label: 'DeepSeek 按量 / 自定义预算',
    shortLabel: '按量 / 自定义',
    monthlyPriceUsd: null,
    has5hWindow: false,
    unsupported5hReason: 'DeepSeek API 按量计费默认无 5h 窗口限制，可切换为「自定义额度」设置软预算',
    hasWeeklyWindow: true,
    budget5hUsd: null,
    budgetWeeklyUsd: 20,
    referenceTokens5h: null,
    referenceTokensWeekly: 20_000_000,
    highlights: '支持设置每周或每 5h 自定义预算阈值',
  },
  {
    id: 'custom',
    harness: 'custom',
    label: '自定义 5h / 周额度预算',
    shortLabel: '自定义额度',
    monthlyPriceUsd: null,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 50,
    budgetWeeklyUsd: 300,
    referenceTokens5h: null,
    referenceTokensWeekly: null,
    highlights: '自定义每 5h 与每周 USD / Token 上限',
  },
];

const FIVE_HOURS_MS = 5 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const THIRTY_DAYS_MS = 30 * 86_400_000;
const THIRTY_ONE_DAYS_MS = 31 * 86_400_000;

const BPE_SEGMENT_RE =
  /[ \t]{2,}|===|!==|=>|->|<=|>=|&&|\|\||\.\.\.|::|==|!=|\+=|-=|\*\*| ?(?:[A-Z]?[a-z]+|[A-Z]+(?![a-z]))| ?[0-9]{1,3}|[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]|\r?\n|[ \t]|[^\s]/gu;

function estimateServerBpeTokens(text: string, harness?: string, model?: string): number {
  if (!text) return 0;
  const cjkWeight =
    harness === 'claude' || /claude|opus|sonnet|haiku/i.test(model ?? '')
      ? 0.82
      : harness === 'dsh' || /deepseek/i.test(model ?? '')
        ? 0.58
        : 0.65;
  let total = 0;
  let match: RegExpExecArray | null;
  BPE_SEGMENT_RE.lastIndex = 0;
  while ((match = BPE_SEGMENT_RE.exec(text)) !== null) {
    const seg = match[0];
    const len = seg.length;
    const firstCp = seg.codePointAt(0) ?? 0;
    if (
      len >= 2 &&
      (firstCp === 0x20 || firstCp === 0x09) &&
      (seg.charCodeAt(1) === 0x20 || seg.charCodeAt(1) === 0x09)
    ) {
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
    if (
      len === 1 &&
      ((firstCp >= 0x2e80 && firstCp <= 0x9fff) ||
        (firstCp >= 0xac00 && firstCp <= 0xd7af) ||
        (firstCp >= 0xf900 && firstCp <= 0xfaff) ||
        (firstCp >= 0xff00 && firstCp <= 0xffef))
    ) {
      total += cjkWeight;
      continue;
    }
    const startIdx = firstCp === 0x20 ? 1 : 0;
    const coreFirst = seg.charCodeAt(startIdx);
    const isAsciiLetter =
      (coreFirst >= 0x41 && coreFirst <= 0x5a) || (coreFirst >= 0x61 && coreFirst <= 0x7a);
    if (isAsciiLetter) {
      const wordLen = len - startIdx;
      total += wordLen <= 10 ? 1 : Math.ceil(wordLen / 6);
      continue;
    }
    total += 1;
  }
  return total;
}

export function canonicalizeQuotaModelId(model: string): string {
  const trimmed = (model || '').trim();
  if (!trimmed) return '';
  const low = trimmed.toLowerCase();
  if (low === 'gemini4-carbon' || low.startsWith('gemini4-carbon-')) {
    return 'gemini-4-carbon' + trimmed.slice('gemini4-carbon'.length);
  }
  if (low === 'gemini4-neon' || low.startsWith('gemini4-neon-')) {
    return 'gemini-4-neon' + trimmed.slice('gemini4-neon'.length);
  }
  if (low === 'gemini4-hydrogen' || low.startsWith('gemini4-hydrogen-')) {
    return 'gemini-4-hydrogen' + trimmed.slice('gemini4-hydrogen'.length);
  }
  return trimmed;
}

export function classifyModelPoolKey(harness: string, model: string): string {
  const h = (harness || '').trim().toLowerCase();
  const m = canonicalizeQuotaModelId(model).toLowerCase();
  if (h === 'antigravity') {
    if (/(?:claude|opus|sonnet|haiku|gpt-|o1-|o3-|o4-)/i.test(m)) {
      return 'claude-gpt-models';
    }
    return 'gemini-models';
  }
  if (h === 'droid') {
    return isDroidCoreModel(m) ? 'core' : 'standard';
  }
  return 'default';
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round4(v: number): number {
  return Math.round(Math.max(0, v) * 10_000) / 10_000;
}

function clampPct(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 100) return 100;
  return round1(v);
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function extractHostOnly(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`);
    return u.hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

function emptyWindowMetrics(): SubscriptionWindowMetrics {
  return {
    turns: 0,
    uncachedInputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    equivalentCostUsd: 0,
    actualCostUsd: 0,
  };
}

function finalizeWindowMetrics(m: SubscriptionWindowMetrics): SubscriptionWindowMetrics {
  const inputTokens = m.uncachedInputTokens + m.cacheWriteTokens + m.cacheReadTokens;
  return {
    turns: m.turns,
    uncachedInputTokens: Math.round(m.uncachedInputTokens),
    cacheWriteTokens: Math.round(m.cacheWriteTokens),
    cacheReadTokens: Math.round(m.cacheReadTokens),
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(m.outputTokens),
    reasoningTokens: Math.round(m.reasoningTokens),
    totalTokens: Math.round(m.totalTokens || inputTokens + m.outputTokens),
    cacheHitRate: inputTokens > 0 ? round1((m.cacheReadTokens / inputTokens) * 100) : 0,
    equivalentCostUsd: round4(m.equivalentCostUsd),
    actualCostUsd: round4(m.actualCostUsd),
  };
}

export interface LedgerEntryForWindow {
  recordedAtMs: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  actualCostUsd: number;
  equivalentCostUsd: number;
  model: string;
}

export interface HostLocalUsageSlice {
  active?: boolean;
  blockStartAt?: string | null;
  resetAt?: string | null;
  turns?: number;
  uncachedInputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  equivalentCostUsd?: number;
  opusCostUsd?: number;
  sonnetCostUsd?: number;
  haikuCostUsd?: number;
}

/**
 * Pure `ccusage blocks` 5-hour billing block computation:
 * - Chronologically groups turns into 5-hour blocks anchored to `floor(firstTurn, 1h)`.
 * - Reconciles active block with optional `cc-host` `localUsage5h` via `Math.max` so
 *   external local CLI usage is included without double-counting managed sessions.
 */
export function compute5hBillingBlocks(
  entries: ReadonlyArray<LedgerEntryForWindow>,
  nowMs: number,
  local5h?: HostLocalUsageSlice | null,
): {
  active: boolean;
  blockStartAt: string | null;
  resetAt: string | null;
  metrics: SubscriptionWindowMetrics;
} {
  const sorted = [...entries].sort((a, b) => a.recordedAtMs - b.recordedAtMs);
  let blockStartMs: number | null = null;
  let blockEndMs: number | null = null;
  let cur = emptyWindowMetrics();

  for (const e of sorted) {
    if (blockEndMs === null || e.recordedAtMs >= blockEndMs) {
      blockStartMs = Math.floor(e.recordedAtMs / 3_600_000) * 3_600_000;
      blockEndMs = blockStartMs + FIVE_HOURS_MS;
      cur = emptyWindowMetrics();
    }
    cur.turns += 1;
    cur.uncachedInputTokens += e.uncachedInputTokens;
    cur.cacheWriteTokens += e.cacheWriteTokens;
    cur.cacheReadTokens += e.cacheReadTokens;
    cur.outputTokens += e.outputTokens;
    cur.reasoningTokens += e.reasoningTokens;
    cur.totalTokens += e.totalTokens;
    cur.actualCostUsd += e.actualCostUsd;
    cur.equivalentCostUsd += e.equivalentCostUsd;
  }

  let active = blockEndMs !== null && blockEndMs > nowMs;
  if (!active) {
    cur = emptyWindowMetrics();
    blockStartMs = null;
    blockEndMs = null;
  }

  const localResetMs = local5h?.resetAt ? Date.parse(local5h.resetAt) : Number.NaN;
  const localActive =
    Boolean(local5h?.active) && (!Number.isFinite(localResetMs) || localResetMs > nowMs);
  if (localActive && local5h) {
    active = true;
    const localStartMs = local5h.blockStartAt ? Date.parse(local5h.blockStartAt) : Number.NaN;
    if (Number.isFinite(localStartMs) && (blockStartMs === null || localStartMs < blockStartMs)) {
      blockStartMs = localStartMs;
    }
    if (Number.isFinite(localResetMs) && (blockEndMs === null || localResetMs < blockEndMs)) {
      blockEndMs = localResetMs;
    }
    cur.turns = Math.max(cur.turns, Math.max(0, Number(local5h.turns ?? 0)));
    cur.uncachedInputTokens = Math.max(
      cur.uncachedInputTokens,
      Math.max(0, Number(local5h.uncachedInputTokens ?? 0)),
    );
    cur.cacheWriteTokens = Math.max(
      cur.cacheWriteTokens,
      Math.max(0, Number(local5h.cacheWriteTokens ?? 0)),
    );
    cur.cacheReadTokens = Math.max(
      cur.cacheReadTokens,
      Math.max(0, Number(local5h.cacheReadTokens ?? 0)),
    );
    cur.outputTokens = Math.max(cur.outputTokens, Math.max(0, Number(local5h.outputTokens ?? 0)));
    cur.totalTokens = Math.max(cur.totalTokens, Math.max(0, Number(local5h.totalTokens ?? 0)));
    cur.equivalentCostUsd = Math.max(
      cur.equivalentCostUsd,
      Math.max(0, Number(local5h.equivalentCostUsd ?? 0)),
    );
  }

  return {
    active,
    blockStartAt: blockStartMs !== null ? new Date(blockStartMs).toISOString() : null,
    resetAt: blockEndMs !== null ? new Date(blockEndMs).toISOString() : null,
    metrics: finalizeWindowMetrics(cur),
  };
}

/**
 * Rolling 7-day weekly window aggregation reconciled with optional `cc-host` `localUsage7d`.
 */
export function compute7dRollingWindow(
  entries: ReadonlyArray<LedgerEntryForWindow>,
  nowMs: number,
  local7d?: HostLocalUsageSlice | null,
): {
  windowStartAt: string;
  resetAt: string | null;
  metrics: SubscriptionWindowMetrics;
  opusCostUsd: number;
  sonnetCostUsd: number;
  haikuCostUsd: number;
} {
  const cutoffMs = nowMs - SEVEN_DAYS_MS;
  const cur = emptyWindowMetrics();
  let oldestMs: number | null = null;
  let opusCost = 0;
  let sonnetCost = 0;
  let haikuCost = 0;

  for (const e of entries) {
    if (e.recordedAtMs < cutoffMs || e.recordedAtMs > nowMs + 60_000) continue;
    if (oldestMs === null || e.recordedAtMs < oldestMs) {
      oldestMs = e.recordedAtMs;
    }
    cur.turns += 1;
    cur.uncachedInputTokens += e.uncachedInputTokens;
    cur.cacheWriteTokens += e.cacheWriteTokens;
    cur.cacheReadTokens += e.cacheReadTokens;
    cur.outputTokens += e.outputTokens;
    cur.reasoningTokens += e.reasoningTokens;
    cur.totalTokens += e.totalTokens;
    cur.actualCostUsd += e.actualCostUsd;
    cur.equivalentCostUsd += e.equivalentCostUsd;

    const ml = e.model.toLowerCase();
    if (ml.includes('opus')) opusCost += e.equivalentCostUsd;
    else if (ml.includes('haiku')) haikuCost += e.equivalentCostUsd;
    else if (ml.includes('sonnet') || ml.includes('claude')) sonnetCost += e.equivalentCostUsd;
  }

  let resetAt: string | null =
    oldestMs !== null ? new Date(oldestMs + SEVEN_DAYS_MS).toISOString() : null;

  if (local7d) {
    cur.turns = Math.max(cur.turns, Math.max(0, Number(local7d.turns ?? 0)));
    cur.uncachedInputTokens = Math.max(
      cur.uncachedInputTokens,
      Math.max(0, Number(local7d.uncachedInputTokens ?? 0)),
    );
    cur.cacheWriteTokens = Math.max(
      cur.cacheWriteTokens,
      Math.max(0, Number(local7d.cacheWriteTokens ?? 0)),
    );
    cur.cacheReadTokens = Math.max(
      cur.cacheReadTokens,
      Math.max(0, Number(local7d.cacheReadTokens ?? 0)),
    );
    cur.outputTokens = Math.max(cur.outputTokens, Math.max(0, Number(local7d.outputTokens ?? 0)));
    cur.totalTokens = Math.max(cur.totalTokens, Math.max(0, Number(local7d.totalTokens ?? 0)));
    cur.equivalentCostUsd = Math.max(
      cur.equivalentCostUsd,
      Math.max(0, Number(local7d.equivalentCostUsd ?? 0)),
    );
    opusCost = Math.max(opusCost, Math.max(0, Number(local7d.opusCostUsd ?? 0)));
    sonnetCost = Math.max(sonnetCost, Math.max(0, Number(local7d.sonnetCostUsd ?? 0)));
    haikuCost = Math.max(haikuCost, Math.max(0, Number(local7d.haikuCostUsd ?? 0)));
    const localResetMs = local7d.resetAt ? Date.parse(local7d.resetAt) : Number.NaN;
    if (Number.isFinite(localResetMs) && localResetMs > nowMs) {
      if (!resetAt || localResetMs < Date.parse(resetAt)) {
        resetAt = new Date(localResetMs).toISOString();
      }
    }
  }

  return {
    windowStartAt: new Date(cutoffMs).toISOString(),
    resetAt,
    metrics: finalizeWindowMetrics(cur),
    opusCostUsd: round4(opusCost),
    sonnetCostUsd: round4(sonnetCost),
    haikuCostUsd: round4(haikuCost),
  };
}

/**
 * Window-aligned ledger aggregation:
 * - When an official non-expired `officialResetAt` is known, slices strictly to
 *   `[officialResetAt - windowDuration, nowMs]` so prior reset cycles never leak in.
 * - Falls back to `compute5hBillingBlocks` for Claude 5h without official resetAt,
 *   or rolling `[nowMs - duration, nowMs]` otherwise.
 */
export function computeAlignedWindowMetrics(params: {
  entries: ReadonlyArray<LedgerEntryForWindow>;
  windowKind: '5h' | 'weekly' | 'monthly';
  officialResetAt: string | null;
  nowMs: number;
  harness: string;
  localSlice?: HostLocalUsageSlice | null;
}): {
  windowStartAt: string | null;
  fallbackResetAt: string | null;
  metrics: SubscriptionWindowMetrics;
  opusCostUsd: number;
  sonnetCostUsd: number;
  haikuCostUsd: number;
} {
  const { entries, windowKind, officialResetAt, nowMs, harness, localSlice } = params;
  const durationMs =
    windowKind === '5h'
      ? FIVE_HOURS_MS
      : windowKind === 'weekly'
        ? SEVEN_DAYS_MS
        : THIRTY_DAYS_MS;

  const offResetMs = officialResetAt ? Date.parse(officialResetAt) : Number.NaN;
  const hasActiveOfficialWindow = Number.isFinite(offResetMs) && offResetMs > nowMs;

  if (hasActiveOfficialWindow) {
    const startMs = offResetMs - durationMs;
    const cur = emptyWindowMetrics();
    let opusCost = 0;
    let sonnetCost = 0;
    let haikuCost = 0;

    for (const e of entries) {
      if (e.recordedAtMs < startMs || e.recordedAtMs > nowMs + 60_000) continue;
      cur.turns += 1;
      cur.uncachedInputTokens += e.uncachedInputTokens;
      cur.cacheWriteTokens += e.cacheWriteTokens;
      cur.cacheReadTokens += e.cacheReadTokens;
      cur.outputTokens += e.outputTokens;
      cur.reasoningTokens += e.reasoningTokens;
      cur.totalTokens += e.totalTokens;
      cur.actualCostUsd += e.actualCostUsd;
      cur.equivalentCostUsd += e.equivalentCostUsd;
      const ml = e.model.toLowerCase();
      if (ml.includes('opus')) opusCost += e.equivalentCostUsd;
      else if (ml.includes('haiku')) haikuCost += e.equivalentCostUsd;
      else if (ml.includes('sonnet') || ml.includes('claude')) sonnetCost += e.equivalentCostUsd;
    }

    // Reconcile localSlice only if provided (e.g. Claude local transcript scanner)
    if (localSlice) {
      const localResetMs = localSlice.resetAt ? Date.parse(localSlice.resetAt) : Number.NaN;
      const localUsable =
        windowKind !== '5h' ||
        (Boolean(localSlice.active) && (!Number.isFinite(localResetMs) || localResetMs > nowMs));
      if (localUsable) {
        cur.turns = Math.max(cur.turns, Math.max(0, Number(localSlice.turns ?? 0)));
        cur.uncachedInputTokens = Math.max(
          cur.uncachedInputTokens,
          Math.max(0, Number(localSlice.uncachedInputTokens ?? 0)),
        );
        cur.cacheWriteTokens = Math.max(
          cur.cacheWriteTokens,
          Math.max(0, Number(localSlice.cacheWriteTokens ?? 0)),
        );
        cur.cacheReadTokens = Math.max(
          cur.cacheReadTokens,
          Math.max(0, Number(localSlice.cacheReadTokens ?? 0)),
        );
        cur.outputTokens = Math.max(
          cur.outputTokens,
          Math.max(0, Number(localSlice.outputTokens ?? 0)),
        );
        cur.totalTokens = Math.max(
          cur.totalTokens,
          Math.max(0, Number(localSlice.totalTokens ?? 0)),
        );
        cur.equivalentCostUsd = Math.max(
          cur.equivalentCostUsd,
          Math.max(0, Number(localSlice.equivalentCostUsd ?? 0)),
        );
        opusCost = Math.max(opusCost, Math.max(0, Number(localSlice.opusCostUsd ?? 0)));
        sonnetCost = Math.max(sonnetCost, Math.max(0, Number(localSlice.sonnetCostUsd ?? 0)));
        haikuCost = Math.max(haikuCost, Math.max(0, Number(localSlice.haikuCostUsd ?? 0)));
      }
    }

    return {
      windowStartAt: new Date(startMs).toISOString(),
      fallbackResetAt: new Date(offResetMs).toISOString(),
      metrics: finalizeWindowMetrics(cur),
      opusCostUsd: round4(opusCost),
      sonnetCostUsd: round4(sonnetCost),
      haikuCostUsd: round4(haikuCost),
    };
  }

  if (windowKind === '5h' && harness === 'claude') {
    const blk = compute5hBillingBlocks(entries, nowMs, localSlice);
    return {
      windowStartAt: blk.blockStartAt,
      fallbackResetAt: blk.resetAt,
      metrics: blk.metrics,
      opusCostUsd: 0,
      sonnetCostUsd: 0,
      haikuCostUsd: 0,
    };
  }

  if (windowKind === 'weekly') {
    const roll = compute7dRollingWindow(entries, nowMs, localSlice);
    return {
      windowStartAt: roll.windowStartAt,
      fallbackResetAt: roll.resetAt,
      metrics: roll.metrics,
      opusCostUsd: roll.opusCostUsd,
      sonnetCostUsd: roll.sonnetCostUsd,
      haikuCostUsd: roll.haikuCostUsd,
    };
  }

  // Rolling fallback for 5h (non-Claude) or 30d monthly
  const cutoffMs = nowMs - durationMs;
  const cur = emptyWindowMetrics();
  let oldestMs: number | null = null;
  for (const e of entries) {
    if (e.recordedAtMs < cutoffMs || e.recordedAtMs > nowMs + 60_000) continue;
    if (oldestMs === null || e.recordedAtMs < oldestMs) oldestMs = e.recordedAtMs;
    cur.turns += 1;
    cur.uncachedInputTokens += e.uncachedInputTokens;
    cur.cacheWriteTokens += e.cacheWriteTokens;
    cur.cacheReadTokens += e.cacheReadTokens;
    cur.outputTokens += e.outputTokens;
    cur.reasoningTokens += e.reasoningTokens;
    cur.totalTokens += e.totalTokens;
    cur.actualCostUsd += e.actualCostUsd;
    cur.equivalentCostUsd += e.equivalentCostUsd;
  }

  return {
    windowStartAt: new Date(cutoffMs).toISOString(),
    fallbackResetAt: oldestMs !== null ? new Date(oldestMs + durationMs).toISOString() : null,
    metrics: finalizeWindowMetrics(cur),
    opusCostUsd: 0,
    sonnetCostUsd: 0,
    haikuCostUsd: 0,
  };
}

interface TpsModelStats {
  totalDecodeTokens: number;
  totalDecodeSec: number;
  peakTps: number;
  ttftSumMs: number;
  ttftCount: number;
  sampledTurns: number;
}

function extractUsageOutputForCalibration(payload: Record<string, unknown>): number | null {
  const tu = payload.tokenUsage as Record<string, unknown> | undefined;
  const tuLast = tu?.last as Record<string, unknown> | undefined;
  const nested = payload.usage as Record<string, unknown> | undefined;
  const v =
    numOrNull(tuLast?.outputTokens) ??
    numOrNull(tuLast?.output_tokens) ??
    numOrNull(nested?.output_tokens) ??
    numOrNull(nested?.outputTokens) ??
    numOrNull(payload.output_tokens) ??
    numOrNull(payload.outputTokens);
  return v !== null && v > 0 ? v : null;
}

export async function computeServerDecodeTpsByTarget(
  db: AppDb,
  nowMs: number,
  opts?: {
    hostId?: string;
    sessionMap: Map<string, { hostId: string; harness: string; channelId: string | null; model: string }>;
    taskMap: Map<
      string,
      { hostId: string; harness: string; channelId: string | null; model: string; originKind: string }
    >;
  },
): Promise<Map<string, Map<string, TpsModelStats>>> {
  const cutoff = new Date(nowMs - SEVEN_DAYS_MS);
  const whereClauses = [
    gte(hostEvents.createdAt, cutoff),
    isNotNull(hostEvents.taskId),
    inArray(hostEvents.eventType, ['message', 'reasoning', 'tool_call', 'tool_result', 'usage']),
  ];
  if (opts?.hostId) {
    whereClauses.push(eq(hostEvents.hostId, opts.hostId));
  }

  const rawRows = await db
    .select({
      id: hostEvents.id,
      hostId: hostEvents.hostId,
      seq: hostEvents.seq,
      sessionId: hostEvents.sessionId,
      taskId: hostEvents.taskId,
      eventType: hostEvents.eventType,
      payloadJson: hostEvents.payloadJson,
      createdAt: hostEvents.createdAt,
    })
    .from(hostEvents)
    .where(and(...whereClauses))
    .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
    .limit(4000);

  rawRows.reverse();

  const byTask = new Map<string, typeof rawRows>();
  for (const r of rawRows) {
    if (!r.taskId) continue;
    const tMeta = opts?.taskMap.get(r.taskId);
    // Exclude batch-imported external transcripts (`external_resumed` / `external_observed`) whose
    // replayed events produce artificial 600+ tok/s spikes and distorted TTFT.
    if (tMeta?.originKind && tMeta.originKind !== 'managed') {
      continue;
    }
    let list = byTask.get(r.taskId);
    if (!list) {
      list = [];
      byTask.set(r.taskId, list);
    }
    list.push(r);
  }

  const statsByTarget = new Map<string, Map<string, TpsModelStats>>();
  const ensureModelStats = (targetKey: string, model: string): TpsModelStats => {
    let mMap = statsByTarget.get(targetKey);
    if (!mMap) {
      mMap = new Map();
      statsByTarget.set(targetKey, mMap);
    }
    let st = mMap.get(model);
    if (!st) {
      st = {
        totalDecodeTokens: 0,
        totalDecodeSec: 0,
        peakTps: 0,
        ttftSumMs: 0,
        ttftCount: 0,
        sampledTurns: 0,
      };
      mMap.set(model, st);
    }
    return st;
  };

  for (const [taskId, taskRows] of byTask.entries()) {
    const coalesced = coalesceTaskEventsForWire(taskRows);
    const taskMeta = opts?.taskMap.get(taskId);
    const fallbackHostId = taskMeta?.hostId ?? taskRows[0]?.hostId ?? '';

    // Split coalesced events into turns anchored by role === 'user'
    let turnStartMs: number | null = null;
    let firstModelResponseMs: number | null = null;
    let turnDecodeTokens = 0;
    let turnDecodeMs = 0;
    let turnDecodeChunks = 0;
    let turnEstimatedTokens = 0;
    let turnUsageOut: number | null = null;
    let turnHadTools = false;
    let turnTargetKey: string | null = null;
    let turnModel = '';

    const flushTurn = () => {
      if (turnDecodeMs >= 350 && turnDecodeTokens > 0 && turnTargetKey) {
        let decodeTokens = turnDecodeTokens;
        if (
          !turnHadTools &&
          turnUsageOut !== null &&
          turnUsageOut > 0 &&
          turnEstimatedTokens > 0
        ) {
          const ratio = turnUsageOut / turnEstimatedTokens;
          if (ratio >= 0.45 && ratio <= 2.2) {
            decodeTokens = decodeTokens * ratio;
          }
        }
        const sec = turnDecodeMs / 1000;
        const turnTps = decodeTokens / sec;
        // Guard against batch-flush spikes (especially on low-chunk bursts)
        const isPlausible =
          Number.isFinite(turnTps) &&
          turnTps >= 0.5 &&
          turnTps <= 320 &&
          (turnDecodeChunks >= 4 || turnTps <= 180);

        if (isPlausible) {
          const st = ensureModelStats(turnTargetKey, turnModel || 'default');
          st.totalDecodeTokens += decodeTokens;
          st.totalDecodeSec += sec;
          if (turnTps > st.peakTps) st.peakTps = turnTps;
          st.sampledTurns += 1;
          if (
            turnStartMs !== null &&
            firstModelResponseMs !== null &&
            firstModelResponseMs > turnStartMs &&
            firstModelResponseMs - turnStartMs <= 60_000
          ) {
            st.ttftSumMs += firstModelResponseMs - turnStartMs;
            st.ttftCount += 1;
          }
        }
      }
      turnStartMs = null;
      firstModelResponseMs = null;
      turnDecodeTokens = 0;
      turnDecodeMs = 0;
      turnDecodeChunks = 0;
      turnEstimatedTokens = 0;
      turnUsageOut = null;
      turnHadTools = false;
      turnTargetKey = null;
      turnModel = '';
    };

    for (const ev of coalesced) {
      const p =
        ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      const evMs = Date.parse(ev.createdAt);

      if (ev.eventType === 'message' && p.role === 'user') {
        flushTurn();
        turnStartMs = Number.isFinite(evMs) ? evMs : null;
        continue;
      }

      if (ev.eventType === 'tool_call') {
        if (firstModelResponseMs === null && Number.isFinite(evMs)) {
          firstModelResponseMs = evMs;
        }
        turnHadTools = true;
        continue;
      }

      if (ev.eventType === 'tool_result') {
        turnHadTools = true;
        continue;
      }

      if (ev.eventType === 'usage') {
        const outTok = extractUsageOutputForCalibration(p);
        if (outTok !== null) {
          turnUsageOut = (turnUsageOut ?? 0) + outTok;
        }
        continue;
      }

      if (ev.eventType === 'message' || ev.eventType === 'reasoning') {
        if (p.crossSession && typeof p.crossSession === 'object') continue;
        const text = typeof p.text === 'string' ? p.text : '';
        if (!text) continue;

        const sesMeta = ev.sessionId ? opts?.sessionMap.get(ev.sessionId) : undefined;
        const harness = sesMeta?.harness ?? taskMeta?.harness ?? 'codex';
        const channelId = sesMeta?.channelId ?? taskMeta?.channelId ?? null;
        const rowHostId = sesMeta?.hostId ?? fallbackHostId;
        const rawModel = (sesMeta?.model || taskMeta?.model || '').trim() || harness;
        const model = canonicalizeQuotaModelId(rawModel) || harness;
        turnTargetKey = channelId
          ? `channel:${channelId}`
          : `host:${rowHostId}::native::${harness}`;
        turnModel = model;

        const fullEst = estimateServerBpeTokens(text, harness, model);
        turnEstimatedTokens += fullEst;

        const sStartStr = typeof p.streamStartedAt === 'string' ? p.streamStartedAt : null;
        const sStartMs = sStartStr ? Date.parse(sStartStr) : Number.NaN;
        const chunkCount = typeof p.streamChunkCount === 'number' ? p.streamChunkCount : 1;
        const firstLen = typeof p.streamFirstTextLen === 'number' ? p.streamFirstTextLen : 0;

        if (Number.isFinite(sStartMs)) {
          if (firstModelResponseMs === null || sStartMs < firstModelResponseMs) {
            firstModelResponseMs = sStartMs;
          }
          const spanMs = Number.isFinite(evMs) ? evMs - sStartMs : 0;
          if (chunkCount >= 2 && spanMs >= 350) {
            const firstEst =
              firstLen > 0 && firstLen < text.length
                ? estimateServerBpeTokens(text.slice(0, firstLen), harness, model)
                : Math.min(1, fullEst * 0.1);
            const decTok = Math.max(0, fullEst - firstEst);
            if (decTok > 0) {
              turnDecodeTokens += decTok;
              turnDecodeMs += spanMs;
              turnDecodeChunks += chunkCount;
            }
          }
        } else if (firstModelResponseMs === null && Number.isFinite(evMs)) {
          firstModelResponseMs = evMs;
        }
      }
    }
    flushTurn();
  }

  return statsByTarget;
}

const HARNESS_DISPLAY_TITLES: Record<string, string> = {
  codex: 'OpenAI Codex 订阅',
  claude: 'Claude Code 订阅',
  antigravity: 'Google Antigravity 订阅',
  droid: 'Factory Droid 订阅',
  dsh: 'DeepSeek (dsh)',
};

const HARNESS_ORDER: Record<string, number> = {
  antigravity: 0,
  codex: 1,
  droid: 2,
  claude: 3,
  dsh: 4,
};

function findPlansForHarness(harness: string): SubscriptionPlanPreset[] {
  const matching = SUBSCRIPTION_PLAN_CATALOG.filter((p) => p.harness === harness);
  const custom = SUBSCRIPTION_PLAN_CATALOG.find((p) => p.id === 'custom')!;
  return [...matching, custom];
}

function findPlanById(planId: string, harness: string): SubscriptionPlanPreset {
  const direct = SUBSCRIPTION_PLAN_CATALOG.find((p) => p.id === planId);
  if (direct) return direct;
  return (
    SUBSCRIPTION_PLAN_CATALOG.find((p) => p.harness === harness) ??
    SUBSCRIPTION_PLAN_CATALOG.find((p) => p.id === 'custom')!
  );
}

function inferDefaultPlanForHarness(params: {
  harness: string;
  quotaRows: Array<typeof quotaStates.$inferSelect>;
  cost5hUsd: number;
  cost7dUsd: number;
}): {
  planId: string;
  planSource: 'telemetry_detected' | 'auto_inferred' | 'unconfigured';
} {
  const { harness, quotaRows, cost5hUsd, cost7dUsd } = params;
  const primaryRow = quotaRows[0];
  const d =
    primaryRow?.detailJson && typeof primaryRow.detailJson === 'object'
      ? (primaryRow.detailJson as Record<string, unknown>)
      : {};

  if (harness === 'codex') {
    const pt = (strOrNull(d.planType) ?? '').toLowerCase();
    if (pt === 'pro' || pt === 'promax') return { planId: 'codex_pro', planSource: 'telemetry_detected' };
    if (pt === 'prolite') return { planId: 'codex_prolite', planSource: 'telemetry_detected' };
    if (pt === 'plus') return { planId: 'codex_plus', planSource: 'telemetry_detected' };
    if (
      pt === 'team' ||
      pt === 'business' ||
      pt.includes('business') ||
      pt.includes('enterprise') ||
      pt.startsWith('edu')
    ) {
      return { planId: 'codex_team', planSource: 'telemetry_detected' };
    }
    if (pt === 'free') return { planId: 'codex_free', planSource: 'telemetry_detected' };
    const winMins = numOrNull(d.windowDurationMins);
    if (winMins !== null && winMins >= 7200) {
      return { planId: 'codex_pro', planSource: 'telemetry_detected' };
    }
    return { planId: 'codex_plus', planSource: 'auto_inferred' };
  }

  if (harness === 'claude') {
    const hinted = strOrNull(d.inferredPlan);
    if (cost5hUsd > 95 || cost7dUsd > 650 || hinted === 'claude_max20') {
      return { planId: 'claude_max20', planSource: 'auto_inferred' };
    }
    if (hinted === 'claude_pro') {
      return { planId: 'claude_pro', planSource: 'auto_inferred' };
    }
    if (hinted === 'claude_team') {
      return { planId: 'claude_team', planSource: 'auto_inferred' };
    }
    return { planId: 'claude_max5', planSource: 'auto_inferred' };
  }

  if (harness === 'antigravity') {
    // `agy usage --json` reports exact 5h/weekly remaining_fraction per model pool, NOT the paid
    // plan tier name (AI Pro vs AI Ultra vs Team). Only weekly-only (no 5h bucket) reliably
    // identifies Free/AI Plus; otherwise stay honest as `unconfigured` (`agy_auto`) until the user
    // picks each machine's real plan tier independently.
    const has5hBucket = quotaRows.some((r) => {
      const rd = (r.detailJson ?? {}) as Record<string, unknown>;
      const mins = numOrNull(rd.windowDurationMins);
      return mins !== null && mins > 0 && mins <= 360;
    });
    const hasWeeklyOnly =
      !has5hBucket &&
      quotaRows.some((r) => {
        const rd = (r.detailJson ?? {}) as Record<string, unknown>;
        const mins = numOrNull(rd.windowDurationMins);
        return mins !== null && mins >= 7200;
      });
    if (hasWeeklyOnly) {
      return { planId: 'agy_free', planSource: 'telemetry_detected' };
    }
    return { planId: 'agy_auto', planSource: 'unconfigured' };
  }

  if (harness === 'droid') {
    if (quotaRows.length > 0) {
      return { planId: 'droid_auto', planSource: 'unconfigured' };
    }
    if (cost7dUsd > 420) return { planId: 'droid_max', planSource: 'auto_inferred' };
    if (cost7dUsd > 90) return { planId: 'droid_plus', planSource: 'auto_inferred' };
    return { planId: 'droid_pro', planSource: 'auto_inferred' };
  }

  if (harness === 'dsh') {
    return { planId: 'dsh_payg', planSource: 'auto_inferred' };
  }

  return { planId: 'custom', planSource: 'auto_inferred' };
}

function isEligibleQuotaRow(q: typeof quotaStates.$inferSelect, nowMs: number): boolean {
  if (q.source === 'passive_stats' || q.source === 'provider_meta') {
    return false;
  }
  const d =
    q.detailJson && typeof q.detailJson === 'object'
      ? (q.detailJson as Record<string, unknown>)
      : {};

  if (q.harness === 'claude') {
    if (d.hasOfficialLimits === true && q.source === 'local_transcript') {
      return true;
    }
    const mode = (strOrNull(d.providerMode) ?? '').toLowerCase();
    if (mode === 'custom' || mode === 'api_key') {
      return false;
    }
    if (d.hasOauthAccount === false) {
      return false;
    }
    if (q.source !== 'local_transcript_est' && q.source !== 'local_transcript' && q.source !== 'active_rpc') {
      return false;
    }
    const lu7 = d.localUsage7d as { turns?: unknown } | undefined;
    const lu5 = d.localUsage5h as { active?: unknown; turns?: unknown } | undefined;
    const turns7 = typeof lu7?.turns === 'number' ? lu7.turns : 0;
    const active5 = Boolean(lu5?.active) && (typeof lu5?.turns === 'number' ? lu5.turns : 0) > 0;
    if (turns7 <= 0 && !active5) {
      return false;
    }
    return true;
  }

  if (q.harness === 'codex') {
    if (q.source !== 'active_rpc' && q.source !== 'active_push' && q.source !== 'local_transcript') {
      return false;
    }
    const hasPct =
      numOrNull(q.usedPercent) !== null ||
      numOrNull(d.primaryUsedPercent) !== null ||
      numOrNull(d.weeklyPercent) !== null ||
      numOrNull(d.secondaryUsedPercent) !== null;
    if (!hasPct) return false;
    // If custom gateway transcript telemetry is stale beyond reset + 24h, ignore it
    if ((strOrNull(d.providerMode) ?? '').toLowerCase() === 'custom') {
      const resetMs = q.resetAt instanceof Date ? q.resetAt.getTime() : Number.NaN;
      const sampled = strOrNull(d.sampledAt);
      const sampledMs = sampled ? Date.parse(sampled) : Number.NaN;
      const resetStillValid = Number.isFinite(resetMs) && resetMs > nowMs;
      const sampledRecent = Number.isFinite(sampledMs) && nowMs - sampledMs <= SEVEN_DAYS_MS;
      return resetStillValid || sampledRecent;
    }
    return true;
  }

  return q.source === 'active_rpc' || q.source === 'active_push' || q.source === 'local_transcript';
}

interface LocalAppConvEntry {
  turns?: number;
  uncachedInputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  equivalentCostUsd?: number;
}

interface LocalAppModelEntry {
  turns?: number;
  outputTokens?: number;
  totalTokens?: number;
  equivalentCostUsd?: number;
}

interface LocalAppUsageSlice extends LocalAppConvEntry {
  byConv?: Record<string, LocalAppConvEntry>;
  byModel?: Record<string, LocalAppModelEntry>;
}

/**
 * Reconciles `cc-host` read-only Antigravity Desktop App (`~/.gemini/antigravity/brain/*`) usage
 * with `CC-AGENT` managed ledger metrics without double-counting resumed conversations.
 */
function reconcileLocalAppUsageSlice(
  managed: SubscriptionWindowMetrics,
  rawSlice: unknown,
  knownExternalIds: ReadonlySet<string>,
): {
  metrics: SubscriptionWindowMetrics;
  managedEquivalentCostUsd: number;
  localExternalEquivalentCostUsd: number;
} {
  if (!rawSlice || typeof rawSlice !== 'object') {
    return {
      metrics: managed,
      managedEquivalentCostUsd: managed.equivalentCostUsd,
      localExternalEquivalentCostUsd: 0,
    };
  }
  const slice = rawSlice as LocalAppUsageSlice;
  let extTurns = 0;
  let extUncached = 0;
  let extCacheWrite = 0;
  let extCacheRead = 0;
  let extOutput = 0;
  let extTotal = 0;
  let extUsd = 0;

  if (slice.byConv && typeof slice.byConv === 'object') {
    for (const [convId, c] of Object.entries(slice.byConv)) {
      if (!c || typeof c !== 'object') continue;
      // Skip conversations already imported/resumed into CC-AGENT to prevent double counting
      if (convId !== '__rest__' && knownExternalIds.has(convId)) continue;
      const t = Math.max(0, Number(c.turns ?? 0));
      const uIn = Math.max(0, Number(c.uncachedInputTokens ?? 0));
      const cw = Math.max(0, Number(c.cacheWriteTokens ?? 0));
      const cr = Math.max(0, Number(c.cacheReadTokens ?? 0));
      const out = Math.max(0, Number(c.outputTokens ?? 0));
      const tot = Math.max(0, Number(c.totalTokens ?? uIn + cw + cr + out));
      const usd = Math.max(0, Number(c.equivalentCostUsd ?? 0));
      if (t <= 0 && tot <= 0 && usd <= 0) continue;
      extTurns += t;
      extUncached += uIn;
      extCacheWrite += cw;
      extCacheRead += cr;
      extOutput += out;
      extTotal += tot;
      extUsd += usd;
    }
  } else {
    extTurns = Math.max(0, Number(slice.turns ?? 0));
    extUncached = Math.max(0, Number(slice.uncachedInputTokens ?? 0));
    extCacheWrite = Math.max(0, Number(slice.cacheWriteTokens ?? 0));
    extCacheRead = Math.max(0, Number(slice.cacheReadTokens ?? 0));
    extOutput = Math.max(0, Number(slice.outputTokens ?? 0));
    extTotal = Math.max(
      0,
      Number(slice.totalTokens ?? extUncached + extCacheWrite + extCacheRead + extOutput),
    );
    extUsd = Math.max(0, Number(slice.equivalentCostUsd ?? 0));
  }

  if (extTurns <= 0 && extTotal <= 0 && extUsd <= 0) {
    return {
      metrics: managed,
      managedEquivalentCostUsd: managed.equivalentCostUsd,
      localExternalEquivalentCostUsd: 0,
    };
  }

  const combined = finalizeWindowMetrics({
    turns: managed.turns + extTurns,
    uncachedInputTokens: managed.uncachedInputTokens + extUncached,
    cacheWriteTokens: managed.cacheWriteTokens + extCacheWrite,
    cacheReadTokens: managed.cacheReadTokens + extCacheRead,
    inputTokens: 0,
    outputTokens: managed.outputTokens + extOutput,
    reasoningTokens: managed.reasoningTokens,
    totalTokens: managed.totalTokens + extTotal,
    cacheHitRate: 0,
    equivalentCostUsd: managed.equivalentCostUsd + extUsd,
    actualCostUsd: managed.actualCostUsd,
  });

  return {
    metrics: combined,
    managedEquivalentCostUsd: managed.equivalentCostUsd,
    localExternalEquivalentCostUsd: round4(extUsd),
  };
}

function mergeLocalAppModels(
  poolModels: SubscriptionModelTpsItem[],
  rawSlice7d: unknown,
  localExternalCostUsd: number,
): SubscriptionModelTpsItem[] {
  if (localExternalCostUsd <= 0 || !rawSlice7d || typeof rawSlice7d !== 'object') {
    return poolModels;
  }
  const slice = rawSlice7d as LocalAppUsageSlice;
  if (!slice.byModel || typeof slice.byModel !== 'object') return poolModels;
  const rawTotalUsd = Math.max(0, Number(slice.equivalentCostUsd ?? 0));
  const scale = rawTotalUsd > 0 ? Math.min(1, localExternalCostUsd / rawTotalUsd) : 1;

  const byName = new Map(poolModels.map((m) => [m.model, { ...m }]));
  for (const [rawName, entry] of Object.entries(slice.byModel)) {
    if (!entry || typeof entry !== 'object') continue;
    const mName = canonicalizeQuotaModelId(rawName);
    if (!mName) continue;
    const addTurns = Math.round(Math.max(0, Number(entry.turns ?? 0)) * scale);
    const addOut = Math.round(Math.max(0, Number(entry.outputTokens ?? 0)) * scale);
    const addTot = Math.round(Math.max(0, Number(entry.totalTokens ?? 0)) * scale);
    const addUsd = round4(Math.max(0, Number(entry.equivalentCostUsd ?? 0)) * scale);
    if (addTurns <= 0 && addTot <= 0 && addUsd <= 0) continue;

    const existing = byName.get(mName);
    if (existing) {
      existing.turns7d += addTurns;
      existing.outputTokens7d += addOut;
      existing.totalTokens7d += addTot;
      existing.equivalentCostUsd7d = round4(existing.equivalentCostUsd7d + addUsd);
    } else {
      byName.set(mName, {
        model: mName,
        avgDecodeTps: null,
        peakDecodeTps: null,
        avgTtftMs: null,
        sampledTurns: 0,
        turns7d: addTurns,
        outputTokens7d: addOut,
        totalTokens7d: addTot,
        equivalentCostUsd7d: addUsd,
      });
    }
  }

  return Array.from(byName.values()).sort(
    (a, b) =>
      b.equivalentCostUsd7d - a.equivalentCostUsd7d ||
      b.totalTokens7d - a.totalTokens7d ||
      b.sampledTurns - a.sampledTurns,
  );
}

function buildWindowGauge(params: {
  windowKind: '5h' | 'weekly' | 'monthly';
  supported: boolean;
  unsupportedReason: string | null;
  officialUsedPct: number | null;
  officialResetAt: string | null;
  isOfficialAuthoritative: boolean;
  explicitBudgetMode?: boolean;
  hasLocalTranscript: boolean;
  hasLocalAppScan?: boolean;
  siblingExternalUsageDetected?: boolean;
  managedEquivalentCostUsd?: number;
  localExternalEquivalentCostUsd?: number;
  windowStartAt: string | null;
  fallbackResetAt: string | null;
  budgetUsd: number | null;
  budgetTokens: number | null;
  metrics: SubscriptionWindowMetrics;
  avgDecodeTps: number | null;
  nowMs: number;
}): SubscriptionWindowGauge {
  const {
    windowKind,
    supported,
    unsupportedReason,
    officialUsedPct,
    officialResetAt,
    isOfficialAuthoritative,
    explicitBudgetMode = false,
    hasLocalTranscript,
    hasLocalAppScan = false,
    siblingExternalUsageDetected = false,
    managedEquivalentCostUsd = params.metrics.equivalentCostUsd,
    localExternalEquivalentCostUsd = 0,
    windowStartAt,
    fallbackResetAt,
    budgetUsd,
    budgetTokens,
    metrics,
    avgDecodeTps,
    nowMs,
  } = params;

  const durationMs =
    windowKind === '5h'
      ? FIVE_HOURS_MS
      : windowKind === 'weekly'
        ? SEVEN_DAYS_MS
        : THIRTY_DAYS_MS;

  let effectiveOfficialPct: number | null = null;
  let effectiveResetAt: string | null = officialResetAt ?? fallbackResetAt;
  if (officialUsedPct !== null) {
    const offResetMs = officialResetAt ? Date.parse(officialResetAt) : Number.NaN;
    if (Number.isFinite(offResetMs) && offResetMs <= nowMs) {
      effectiveOfficialPct = 0;
      effectiveResetAt = fallbackResetAt;
    } else {
      effectiveOfficialPct = clampPct(officialUsedPct);
    }
  }

  const estimatedUsedPct =
    budgetUsd !== null && budgetUsd > 0
      ? clampPct((metrics.equivalentCostUsd / budgetUsd) * 100)
      : budgetTokens !== null && budgetTokens > 0
        ? clampPct((metrics.totalTokens / budgetTokens) * 100)
        : null;

  let elapsedMs: number;
  let rawElapsedMs = 0;
  let hasKnownWindowProgress = false;
  const startMs = windowStartAt ? Date.parse(windowStartAt) : Number.NaN;
  const resetMs = effectiveResetAt ? Date.parse(effectiveResetAt) : Number.NaN;
  if (Number.isFinite(resetMs) && resetMs > nowMs && resetMs - nowMs <= durationMs + 60_000) {
    rawElapsedMs = Math.max(0, Math.min(durationMs, durationMs - (resetMs - nowMs)));
    hasKnownWindowProgress = true;
    elapsedMs = Math.min(
      durationMs,
      Math.max(windowKind === '5h' ? 60_000 : 3_600_000, rawElapsedMs),
    );
  } else if (Number.isFinite(startMs) && nowMs > startMs && nowMs - startMs <= durationMs) {
    rawElapsedMs = Math.max(0, Math.min(durationMs, nowMs - startMs));
    hasKnownWindowProgress =
      effectiveOfficialPct !== null ? effectiveOfficialPct > 0 : metrics.turns > 0;
    elapsedMs = Math.min(
      durationMs,
      Math.max(windowKind === '5h' ? 60_000 : 3_600_000, rawElapsedMs),
    );
  } else {
    elapsedMs = windowKind === '5h' ? 3_600_000 : durationMs;
  }

  const burnRateUsdPerHour =
    metrics.equivalentCostUsd > 0 ? round4(metrics.equivalentCostUsd / (elapsedMs / 3_600_000)) : 0;
  const burnRateTokensPerMin =
    metrics.totalTokens > 0 ? Math.round(metrics.totalTokens / (elapsedMs / 60_000)) : 0;

  if (!supported) {
    return {
      supported: false,
      unsupportedReason,
      usedPercent: null,
      remainingPercent: null,
      officialUsedPercent: null,
      estimatedUsedPercent: null,
      hasExplicitBudgetCeiling: false,
      elapsedPercent: null,
      expectedRemainingPercent: null,
      paceDeltaPercent: null,
      paceStage: null,
      willLastUntilReset: null,
      dailyTargetPercent: null,
      externalUsageDetected: false,
      partialCoverageDetected: false,
      managedEquivalentCostUsd: round4(managedEquivalentCostUsd),
      localExternalEquivalentCostUsd: round4(localExternalEquivalentCostUsd),
      source: 'unsupported',
      status: 'unlimited',
      windowStartAt,
      resetAt: null,
      burnRateUsdPerHour,
      burnRateTokensPerMin,
      pacingRatio: null,
      projectedExhaustionAt: null,
      budgetUsd: null,
      budgetTokens: null,
      impliedBudgetUsd: null,
      planReferenceUsd: null,
      estimatedRemainingUsd: null,
      empiricalLowerBoundUsd: null,
      empiricalWindowCapacityUsd: null,
      estimatedRemainingTurns: null,
      estimatedRemainingDecodeMinutes: null,
      metrics,
    };
  }

  const hasAuthOfficial = isOfficialAuthoritative && effectiveOfficialPct !== null;
  // Industry dual-track separation (CodexBar + Claude-Monitor v4):
  // Official telemetry `%` gauges NEVER attach guessed `$` ceilings (`/~$1600.0`) or `(自校准)` denominators.
  // Explicit `$` budget ceilings are strictly reserved for `custom` budgets, PAYG channels (`dsh`/BYOK),
  // or non-official local-estimate fallbacks when no official `%` exists.
  const isExplicitBudget = Boolean(explicitBudgetMode || !hasAuthOfficial);
  const usedPercent = hasAuthOfficial && !explicitBudgetMode
    ? effectiveOfficialPct
    : hasAuthOfficial
      ? effectiveOfficialPct
      : estimatedUsedPct;
  const remainingPercent = usedPercent !== null ? round1(Math.max(0, 100 - usedPercent)) : null;
  const externalUsageDetected =
    hasAuthOfficial && effectiveOfficialPct! > 0.5 && metrics.turns === 0;

  const baseRefUsd = budgetUsd !== null && budgetUsd > 0 ? round4(budgetUsd) : null;
  const rawEmpirical =
    !externalUsageDetected &&
    usedPercent !== null &&
    usedPercent >= 2 &&
    metrics.turns >= 3 &&
    metrics.equivalentCostUsd >= 1
      ? round4(metrics.equivalentCostUsd / (usedPercent / 100))
      : null;

  const partialCoverageDetected = Boolean(
    hasAuthOfficial &&
      effectiveOfficialPct! > 0.5 &&
      (externalUsageDetected ||
        (!hasLocalAppScan && siblingExternalUsageDetected) ||
        (baseRefUsd !== null && rawEmpirical !== null && rawEmpirical < baseRefUsd * 0.65)),
  );

  const hasExplicitBudgetCeiling = Boolean(
    isExplicitBudget &&
      ((budgetUsd !== null && budgetUsd > 0) || (budgetTokens !== null && budgetTokens > 0)),
  );
  const outBudgetUsd =
    isExplicitBudget && budgetUsd !== null && budgetUsd > 0 ? round4(budgetUsd) : null;
  const outBudgetTokens =
    isExplicitBudget && budgetTokens !== null && budgetTokens > 0 ? budgetTokens : null;

  const source: SubscriptionWindowGauge['source'] = hasAuthOfficial
    ? 'official_telemetry'
    : hasLocalTranscript
      ? 'local_transcript'
      : 'ledger_estimate';

  const status: SubscriptionWindowGauge['status'] =
    usedPercent !== null && usedPercent >= 99.95
      ? 'exhausted'
      : usedPercent !== null && usedPercent >= 80
        ? 'warning'
        : 'normal';

  // CodexBar `UsagePace`: pure dimensionless `%` time-progress vs quota-progress
  let elapsedPercent: number | null = null;
  let expectedRemainingPercent: number | null = null;
  let paceDeltaPercent: number | null = null;
  let paceStage: SubscriptionWindowGauge['paceStage'] = null;
  if (hasKnownWindowProgress && usedPercent !== null && remainingPercent !== null) {
    elapsedPercent = clampPct((rawElapsedMs / durationMs) * 100);
    expectedRemainingPercent = round1(Math.max(0, 100 - elapsedPercent));
    // Positive delta => quota remaining is ahead of even-burn time schedule (Reserve)
    // Negative delta => quota is burning faster than time elapsed (Deficit)
    paceDeltaPercent = round1(elapsedPercent - usedPercent);
    const absDelta = Math.abs(paceDeltaPercent);
    if (absDelta <= 2) {
      paceStage = 'on_pace';
    } else if (paceDeltaPercent > 2) {
      paceStage = 'reserve';
    } else if (paceDeltaPercent >= -15) {
      paceStage = 'deficit';
    } else {
      paceStage = 'critical_deficit';
    }
  }

  const elapsedPctForRatio = Math.max(5, Math.min(100, (elapsedMs / durationMs) * 100));
  const pacingRatio =
    usedPercent !== null && usedPercent >= 3 ? round1(usedPercent / elapsedPctForRatio) : null;

  let willLastUntilReset: boolean | null = null;
  let projectedExhaustionAt: string | null = null;
  if (usedPercent !== null && usedPercent >= 99.95) {
    willLastUntilReset = false;
  } else if (hasKnownWindowProgress && usedPercent !== null) {
    if (usedPercent === 0) {
      willLastUntilReset = true;
    } else if (rawElapsedMs >= 60_000) {
      const pctPerMs = usedPercent / rawElapsedMs;
      if (pctPerMs > 0) {
        const remMsToFull = (100 - usedPercent) / pctPerMs;
        const timeUntilResetMs =
          Number.isFinite(resetMs) && resetMs > nowMs ? resetMs - nowMs : durationMs - rawElapsedMs;
        if (remMsToFull >= timeUntilResetMs) {
          willLastUntilReset = true;
        } else {
          willLastUntilReset = false;
          projectedExhaustionAt = new Date(nowMs + remMsToFull).toISOString();
        }
      }
    }
  }

  // CodexBar `UsagePace.dailyTarget` for weekly/monthly windows
  let dailyTargetPercent: number | null = null;
  if (
    (windowKind === 'weekly' || windowKind === 'monthly') &&
    remainingPercent !== null &&
    remainingPercent > 0 &&
    Number.isFinite(resetMs) &&
    resetMs > nowMs
  ) {
    const remDays = Math.max(1, Math.ceil((resetMs - nowMs) / 86_400_000));
    dailyTargetPercent = round1(remainingPercent / remDays);
  }

  let estimatedRemainingTurns: number | null = null;
  if (
    isExplicitBudget &&
    outBudgetUsd !== null &&
    remainingPercent !== null &&
    metrics.turns > 0 &&
    metrics.equivalentCostUsd > 0
  ) {
    const remainingUsd = outBudgetUsd * (remainingPercent / 100);
    const costPerTurn = metrics.equivalentCostUsd / metrics.turns;
    if (costPerTurn > 0) {
      estimatedRemainingTurns = Math.max(0, Math.floor(remainingUsd / costPerTurn));
    }
  } else if (
    !partialCoverageDetected &&
    usedPercent !== null &&
    usedPercent >= 5 &&
    metrics.turns >= 3 &&
    remainingPercent !== null
  ) {
    estimatedRemainingTurns = Math.max(
      0,
      Math.floor((metrics.turns / usedPercent) * remainingPercent),
    );
  }

  let estimatedRemainingDecodeMinutes: number | null = null;
  if (
    isExplicitBudget &&
    outBudgetUsd !== null &&
    remainingPercent !== null &&
    avgDecodeTps !== null &&
    avgDecodeTps > 0 &&
    metrics.outputTokens > 0 &&
    metrics.equivalentCostUsd > 0
  ) {
    const remainingUsd = outBudgetUsd * (remainingPercent / 100);
    const costPerOutputToken = metrics.equivalentCostUsd / metrics.outputTokens;
    if (costPerOutputToken > 0) {
      const remainingOutputTokens = remainingUsd / costPerOutputToken;
      const decodeSeconds = remainingOutputTokens / avgDecodeTps;
      estimatedRemainingDecodeMinutes = Math.max(0, Math.round(decodeSeconds / 60));
    }
  }

  // Plan USD Valuation vs Empirical Window Capacity (strictly separated):
  // - `planReferenceUsd` stays strictly locked to the empirically calibrated tier baseline (`baseRefUsd`)
  //   so `档位基准` is deterministic and never silently mutated.
  // - `empiricalWindowCapacityUsd` (`本轮实测`) is surfaced separately ONLY on clean/complete windows
  //   (`!partialCoverageDetected && rawEmpirical >= baseRefUsd * 0.65`) so partial cross-client logs
  //   never produce fake low capacity readings.
  // - When unconfigured (`*_auto`, `baseRefUsd === null`), expose `empiricalLowerBoundUsd` if >=20% used.
  const planReferenceUsd = baseRefUsd;
  const empiricalWindowCapacityUsd =
    baseRefUsd !== null &&
    !partialCoverageDetected &&
    rawEmpirical !== null &&
    rawEmpirical >= baseRefUsd * 0.65
      ? rawEmpirical
      : null;
  const empiricalLowerBoundUsd =
    planReferenceUsd === null &&
    usedPercent !== null &&
    usedPercent >= 20 &&
    metrics.equivalentCostUsd >= 2
      ? round4(metrics.equivalentCostUsd / (usedPercent / 100))
      : null;
  const estimatedRemainingUsd =
    planReferenceUsd !== null && remainingPercent !== null
      ? round4(planReferenceUsd * (remainingPercent / 100))
      : null;

  return {
    supported: true,
    unsupportedReason: null,
    usedPercent,
    remainingPercent,
    officialUsedPercent: hasAuthOfficial ? effectiveOfficialPct : null,
    estimatedUsedPercent: isExplicitBudget ? estimatedUsedPct : null,
    hasExplicitBudgetCeiling,
    elapsedPercent,
    expectedRemainingPercent,
    paceDeltaPercent,
    paceStage,
    willLastUntilReset,
    dailyTargetPercent,
    externalUsageDetected,
    partialCoverageDetected,
    managedEquivalentCostUsd: round4(managedEquivalentCostUsd),
    localExternalEquivalentCostUsd: round4(localExternalEquivalentCostUsd),
    source,
    status,
    windowStartAt,
    resetAt: effectiveResetAt,
    burnRateUsdPerHour,
    burnRateTokensPerMin,
    pacingRatio,
    projectedExhaustionAt,
    budgetUsd: outBudgetUsd,
    budgetTokens: outBudgetTokens,
    impliedBudgetUsd: null,
    planReferenceUsd,
    estimatedRemainingUsd,
    empiricalLowerBoundUsd,
    empiricalWindowCapacityUsd,
    estimatedRemainingTurns,
    estimatedRemainingDecodeMinutes,
    metrics,
  };
}

function resolvePoolBudgetForWindow(
  preset: SubscriptionPlanPreset,
  poolKey: string,
  custom5hUsd: number | null,
  customWeeklyUsd: number | null,
): {
  ref5hUsd: number | null;
  refWeeklyUsd: number | null;
  refMonthlyUsd: number | null;
} {
  if (custom5hUsd !== null || customWeeklyUsd !== null) {
    return {
      ref5hUsd: custom5hUsd,
      refWeeklyUsd: customWeeklyUsd,
      refMonthlyUsd: customWeeklyUsd !== null ? round4(customWeeklyUsd * 4) : null,
    };
  }
  const pb = preset.poolBudgets?.[poolKey];
  if (pb) {
    return {
      ref5hUsd: pb.budget5hUsd,
      refWeeklyUsd: pb.budgetWeeklyUsd,
      refMonthlyUsd:
        pb.budgetMonthlyUsd ??
        (pb.budgetWeeklyUsd !== null ? round4(pb.budgetWeeklyUsd * 4) : null),
    };
  }
  return {
    ref5hUsd: preset.budget5hUsd,
    refWeeklyUsd: preset.budgetWeeklyUsd,
    refMonthlyUsd:
      preset.budgetMonthlyUsd ??
      (preset.budgetWeeklyUsd !== null ? round4(preset.budgetWeeklyUsd * 4) : null),
  };
}

function worstStatus(
  ...statuses: Array<SubscriptionWindowGauge['status'] | null | undefined>
): 'normal' | 'warning' | 'exhausted' {
  if (statuses.some((s) => s === 'exhausted')) return 'exhausted';
  if (statuses.some((s) => s === 'warning')) return 'warning';
  return 'normal';
}

/**
 * CodexBar `RateWindow+BindingCap`: surfaces which active window is blocking or bottlenecking a pool.
 */
function resolvePoolBindingCap(
  g5h: SubscriptionWindowGauge,
  gWeekly: SubscriptionWindowGauge,
  gMonthly: SubscriptionWindowGauge | null,
): { bindingWindow: '5h' | 'weekly' | 'monthly' | null; bindingNote: string | null } {
  if (gMonthly?.supported && gMonthly.status === 'exhausted') {
    return {
      bindingWindow: 'monthly',
      bindingNote: '受 30天月额度耗尽封顶，需待月重置恢复',
    };
  }
  if (gWeekly.supported && gWeekly.status === 'exhausted') {
    return {
      bindingWindow: 'weekly',
      bindingNote: g5h.supported
        ? '受 7天周额度耗尽封顶，5h 窗口暂不可用'
        : '7天周额度已耗尽',
    };
  }
  if (g5h.supported && g5h.status === 'exhausted') {
    return {
      bindingWindow: '5h',
      bindingNote: '当前受 5h 窗口限流，重置后即可恢复',
    };
  }

  const activeWindows: Array<{
    kind: '5h' | 'weekly' | 'monthly';
    label: string;
    rem: number;
  }> = [];
  if (g5h.supported && g5h.remainingPercent !== null) {
    activeWindows.push({ kind: '5h', label: '5h 窗口', rem: g5h.remainingPercent });
  }
  if (gWeekly.supported && gWeekly.remainingPercent !== null) {
    activeWindows.push({ kind: 'weekly', label: '7天周额度', rem: gWeekly.remainingPercent });
  }
  if (gMonthly?.supported && gMonthly.remainingPercent !== null) {
    activeWindows.push({ kind: 'monthly', label: '30天月额度', rem: gMonthly.remainingPercent });
  }

  if (activeWindows.length >= 2) {
    activeWindows.sort((a, b) => a.rem - b.rem);
    const tightest = activeWindows[0]!;
    const second = activeWindows[1]!;
    if (tightest.rem <= 20 && tightest.rem + 15 < second.rem) {
      return {
        bindingWindow: tightest.kind,
        bindingNote: `卡口：${tightest.label}仅余 ${tightest.rem}%`,
      };
    }
  }

  return { bindingWindow: null, bindingNote: null };
}

function cleanPoolModelsHint(harness: string, poolKey: string, rawDesc: string | null): string | null {
  if (rawDesc) {
    const stripped = rawDesc.replace(/^Models within this group:\s*/i, '').trim();
    if (stripped) return stripped;
  }
  if (harness === 'antigravity') {
    if (poolKey === 'gemini-models') {
      return 'Gemini Neon · Carbon · Helium · Hydrogen · Orchestrator';
    }
    if (poolKey === 'claude-gpt-models') {
      return 'Claude Opus 5.5 · Claude Sonnet 5.5';
    }
  }
  if (harness === 'droid') {
    if (poolKey === 'standard' || poolKey === 'standard-models') {
      return 'Claude Opus / Sonnet · GPT-6.x · Gemini Frontier';
    }
    if (poolKey === 'core' || poolKey === 'core-models') {
      return 'DeepSeek · Qwen · Kimi · GLM · MiniMax';
    }
  }
  return null;
}

let hasBackfilledOnce = false;

export class SubscriptionQuotaService {
  constructor(
    private readonly db: AppDb,
    private readonly usageService: UsageService,
  ) {}

  private applyPricingOnRead(
    row: TokenUsageLedgerRow,
    overrides: ModelPricingOverrideRow[],
  ): { actualCostUsd: number; equivalentCostUsd: number } {
    const canonicalModel = canonicalizeQuotaModelId(row.model || row.harness);
    const rate = resolveEffectiveModelPricing(canonicalModel, row.harness, { overrides });

    // Always apply user custom overrides; also dynamically recompute Antigravity/Gemini
    // subscription rows so refined per-model weights (Neon vs Carbon vs Orchestrator vs Helium)
    // apply retroactively without mutating stored ledger rows.
    const shouldRecompute =
      rate.source === 'custom_override' ||
      (row.billingKind !== 'byok_api' &&
        (row.harness === 'antigravity' ||
          /(?:gemini|neon|carbon|helium|hydrogen|orchestrator)/i.test(canonicalModel))) ||
      (row.equivalentCostUsd <= 0 && row.totalTokens > 0);

    if (!shouldRecompute) {
      return { actualCostUsd: row.actualCostUsd, equivalentCostUsd: row.equivalentCostUsd };
    }

    const bk = row.billingKind === 'byok_api' ? 'byok_api' : 'subscription';
    return computeDualTrackUsd(
      {
        uncachedInputTokens: row.uncachedInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        cacheReadTokens: row.cacheReadTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
      },
      bk,
      rate,
      null,
    );
  }

  async upsertPlanConfig(input: {
    scopeKey: string;
    hostId?: string | null;
    harness: string;
    channelId?: string | null;
    planId: string;
    custom5hCostUsd?: number | null;
    customWeeklyCostUsd?: number | null;
    custom5hTokens?: number | null;
    customWeeklyTokens?: number | null;
  }): Promise<SubscriptionPlanConfigRow> {
    const scopeKey = input.scopeKey.trim();
    const now = new Date();
    const id = `spc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const values = {
      id,
      scopeKey,
      hostId: input.hostId?.trim() || null,
      harness: input.harness.trim(),
      channelId: input.channelId?.trim() || null,
      planId: input.planId.trim(),
      custom5hCostUsd:
        typeof input.custom5hCostUsd === 'number' &&
        Number.isFinite(input.custom5hCostUsd) &&
        input.custom5hCostUsd > 0
          ? input.custom5hCostUsd
          : null,
      customWeeklyCostUsd:
        typeof input.customWeeklyCostUsd === 'number' &&
        Number.isFinite(input.customWeeklyCostUsd) &&
        input.customWeeklyCostUsd > 0
          ? input.customWeeklyCostUsd
          : null,
      custom5hTokens:
        typeof input.custom5hTokens === 'number' &&
        Number.isFinite(input.custom5hTokens) &&
        input.custom5hTokens > 0
          ? Math.round(input.custom5hTokens)
          : null,
      customWeeklyTokens:
        typeof input.customWeeklyTokens === 'number' &&
        Number.isFinite(input.customWeeklyTokens) &&
        input.customWeeklyTokens > 0
          ? Math.round(input.customWeeklyTokens)
          : null,
      updatedAt: now,
    };

    await this.db
      .insert(subscriptionPlanConfigs)
      .values(values)
      .onConflictDoUpdate({
        target: subscriptionPlanConfigs.scopeKey,
        set: {
          hostId: values.hostId,
          harness: values.harness,
          channelId: values.channelId,
          planId: values.planId,
          custom5hCostUsd: values.custom5hCostUsd,
          customWeeklyCostUsd: values.customWeeklyCostUsd,
          custom5hTokens: values.custom5hTokens,
          customWeeklyTokens: values.customWeeklyTokens,
          updatedAt: now,
        },
      });

    const [saved] = await this.db
      .select()
      .from(subscriptionPlanConfigs)
      .where(eq(subscriptionPlanConfigs.scopeKey, scopeKey))
      .limit(1);
    return saved!;
  }

  async getDashboard(params?: {
    hostId?: string;
    tzOffsetMinutes?: number;
    nowMs?: number;
  }): Promise<SubscriptionQuotaDashboardResponse> {
    if (!hasBackfilledOnce) {
      await this.usageService.backfillHistoricalUsage().catch(() => {});
      hasBackfilledOnce = true;
    }

    const nowMs = params?.nowMs ?? Date.now();
    const tzOffsetMinutes =
      typeof params?.tzOffsetMinutes === 'number' && Number.isFinite(params.tzOffsetMinutes)
        ? params.tzOffsetMinutes
        : 0;
    const hostIdFilter = params?.hostId?.trim() || undefined;
    const sevenDaysAgoMs = nowMs - SEVEN_DAYS_MS;
    const thirtyOneDaysAgo = new Date(nowMs - THIRTY_ONE_DAYS_MS);

    const [
      allHosts,
      allQuotas,
      allChannels,
      allOverrides,
      planConfigs,
      ledgerRows31d,
      recentSessions,
      allTasks,
    ] = await Promise.all([
      this.db.select().from(hosts),
      this.db.select().from(quotaStates).orderBy(desc(quotaStates.updatedAt)),
      this.db.select().from(modelChannels),
      this.db.select().from(modelPricingOverrides),
      this.db.select().from(subscriptionPlanConfigs),
      this.db
        .select()
        .from(tokenUsageLedger)
        .where(gte(tokenUsageLedger.recordedAt, thirtyOneDaysAgo))
        .orderBy(asc(tokenUsageLedger.recordedAt)),
      this.db
        .select({
          id: sessions.id,
          hostId: sessions.hostId,
          harness: sessions.harness,
          channelId: sessions.channelId,
          model: sessions.model,
          externalThreadId: sessions.externalThreadId,
        })
        .from(sessions)
        .where(gte(sessions.startedAt, thirtyOneDaysAgo)),
      this.db
        .select({
          id: tasks.id,
          hostId: tasks.hostId,
          harness: tasks.harness,
          channelId: tasks.channelId,
          model: tasks.model,
          originKind: tasks.originKind,
        })
        .from(tasks),
    ]);

    const activeHosts = allHosts.filter((h) => !h.revokedAt);
    const activeHostIds = new Set(activeHosts.map((h) => h.id));
    const hostMap = new Map(allHosts.map((h) => [h.id, h]));
    const planConfigByScope = new Map(planConfigs.map((c) => [c.scopeKey, c]));
    const sessionMap = new Map(recentSessions.map((s) => [s.id, s]));
    const knownExternalThreadIdsByHost = new Map<string, Set<string>>();
    for (const s of recentSessions) {
      const ext = s.externalThreadId?.trim();
      if (!ext) continue;
      let set = knownExternalThreadIdsByHost.get(s.hostId);
      if (!set) {
        set = new Set<string>();
        knownExternalThreadIdsByHost.set(s.hostId, set);
      }
      set.add(ext);
    }
    const taskMap = new Map(allTasks.map((t) => [t.id, t]));

    const tpsByTarget = await computeServerDecodeTpsByTarget(this.db, nowMs, {
      hostId: hostIdFilter,
      sessionMap,
      taskMap,
    });

    const filteredQuotas = (
      hostIdFilter ? allQuotas.filter((q) => q.hostId === hostIdFilter) : allQuotas
    ).filter((q) => activeHostIds.has(q.hostId));

    const filteredLedger31d = (
      hostIdFilter ? ledgerRows31d.filter((r) => r.hostId === hostIdFilter) : ledgerRows31d
    ).filter((r) => activeHostIds.has(r.hostId));

    const targetChannels: ModelChannelRow[] = allChannels.filter(
      (ch) =>
        ch.enabled &&
        (ch.wireProtocol === 'factory_subscription' ||
          (ch.budgetJson &&
            ((typeof ch.budgetJson.maxCostUsd === 'number' && ch.budgetJson.maxCostUsd > 0) ||
              (typeof ch.budgetJson.maxTokens === 'number' && ch.budgetJson.maxTokens > 0)))),
    );
    const hasFactorySubChannels = targetChannels.some(
      (ch) => ch.wireProtocol === 'factory_subscription',
    );

    // Group raw & eligible quota_states per `(hostId, harness)` for strict discovery
    const rawQuotasByHostHarness = new Map<string, Array<typeof quotaStates.$inferSelect>>();
    const eligibleQuotasByHostHarness = new Map<string, Array<typeof quotaStates.$inferSelect>>();
    for (const q of filteredQuotas) {
      if (q.modelKey.startsWith('channel:') || q.harness === 'pty') continue;
      const hk = `${q.hostId}::${q.harness}`;
      let rawList = rawQuotasByHostHarness.get(hk);
      if (!rawList) {
        rawList = [];
        rawQuotasByHostHarness.set(hk, rawList);
      }
      rawList.push(q);

      if (isEligibleQuotaRow(q, nowMs)) {
        let eligList = eligibleQuotasByHostHarness.get(hk);
        if (!eligList) {
          eligList = [];
          eligibleQuotasByHostHarness.set(hk, eligList);
        }
        eligList.push(q);
      }
    }

    // Group ledger entries by per-host targetKey (`host:<hostId>::native::<harness>` or `channel:<channelId>`)
    // and populate 5h (15-min) + 7d (daily) timelines strictly from subscription/tracked rows within 7d
    const ledgerByTarget = new Map<string, LedgerEntryForWindow[]>();
    const nativeSub7dCountByHostHarness = new Map<string, number>();

    const bucket15Start = Math.floor((nowMs - FIVE_HOURS_MS) / 900_000) * 900_000;
    const hourly5hMap = new Map<string, SubscriptionTimelineBucket>();
    const hourly5hOrder: string[] = [];
    for (let i = 0; i < 20; i++) {
      const bMs = bucket15Start + (i + 1) * 900_000;
      const localMs = bMs - tzOffsetMinutes * 60_000;
      const d = new Date(localMs);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      const key = new Date(bMs).toISOString();
      hourly5hOrder.push(key);
      hourly5hMap.set(key, {
        bucket: key,
        label: `${hh}:${mm}`,
        totalTokens: 0,
        outputTokens: 0,
        equivalentCostUsd: 0,
        turns: 0,
        byHarness: {},
      });
    }

    const daily7dMap = new Map<string, SubscriptionTimelineBucket>();
    const daily7dOrder: string[] = [];
    const nowLocalMs = nowMs - tzOffsetMinutes * 60_000;
    const todayStartLocal = Math.floor(nowLocalMs / 86_400_000) * 86_400_000;
    for (let i = 6; i >= 0; i--) {
      const dayMs = todayStartLocal - i * 86_400_000;
      const d = new Date(dayMs);
      const yyyy = d.getUTCFullYear();
      const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const key = `${yyyy}-${mo}-${dd}`;
      daily7dOrder.push(key);
      daily7dMap.set(key, {
        bucket: key,
        label: `${mo}/${dd}`,
        totalTokens: 0,
        outputTokens: 0,
        equivalentCostUsd: 0,
        turns: 0,
        byHarness: {},
      });
    }

    const trackedChannelIds = new Set(targetChannels.map((c) => c.id));

    for (const r of filteredLedger31d) {
      if (r.harness === 'pty') continue;
      // Exclude non-subscription BYOK channels without explicit budget from subscription dashboard
      if (r.channelId && !trackedChannelIds.has(r.channelId)) continue;
      if (!r.channelId && r.billingKind !== 'subscription') continue;

      const cost = this.applyPricingOnRead(r, allOverrides);
      const recMs =
        r.recordedAt instanceof Date ? r.recordedAt.getTime() : Date.parse(String(r.recordedAt));
      const safeMs = Number.isFinite(recMs) ? recMs : nowMs;
      const targetKey = r.channelId
        ? `channel:${r.channelId}`
        : `host:${r.hostId}::native::${r.harness}`;
      const canonicalModel = canonicalizeQuotaModelId(r.model || r.harness) || r.harness;

      const entry: LedgerEntryForWindow = {
        recordedAtMs: safeMs,
        uncachedInputTokens: r.uncachedInputTokens,
        cacheWriteTokens: r.cacheWriteTokens,
        cacheReadTokens: r.cacheReadTokens,
        outputTokens: r.outputTokens,
        reasoningTokens: r.reasoningTokens,
        totalTokens: r.totalTokens,
        actualCostUsd: cost.actualCostUsd,
        equivalentCostUsd: cost.equivalentCostUsd,
        model: canonicalModel,
      };
      let arr = ledgerByTarget.get(targetKey);
      if (!arr) {
        arr = [];
        ledgerByTarget.set(targetKey, arr);
      }
      arr.push(entry);

      if (safeMs >= sevenDaysAgoMs && safeMs <= nowMs + 60_000) {
        if (!r.channelId) {
          const hk = `${r.hostId}::${r.harness}`;
          nativeSub7dCountByHostHarness.set(hk, (nativeSub7dCountByHostHarness.get(hk) ?? 0) + 1);
        }

        // 5h 15-min bucket
        if (safeMs >= bucket15Start) {
          const idx = Math.min(19, Math.max(0, Math.floor((safeMs - bucket15Start) / 900_000)));
          const bKey = hourly5hOrder[idx]!;
          const b = hourly5hMap.get(bKey)!;
          b.totalTokens += r.totalTokens;
          b.outputTokens += r.outputTokens;
          b.equivalentCostUsd = round4(b.equivalentCostUsd + cost.equivalentCostUsd);
          b.turns += 1;
          b.byHarness[r.harness] = (b.byHarness[r.harness] ?? 0) + r.totalTokens;
        }

        // 7d daily bucket
        const recLocalMs = safeMs - tzOffsetMinutes * 60_000;
        const rd = new Date(recLocalMs);
        const dKey = `${rd.getUTCFullYear()}-${String(rd.getUTCMonth() + 1).padStart(2, '0')}-${String(rd.getUTCDate()).padStart(2, '0')}`;
        const dayBucket = daily7dMap.get(dKey);
        if (dayBucket) {
          dayBucket.totalTokens += r.totalTokens;
          dayBucket.outputTokens += r.outputTokens;
          dayBucket.equivalentCostUsd = round4(dayBucket.equivalentCostUsd + cost.equivalentCostUsd);
          dayBucket.turns += 1;
          dayBucket.byHarness[r.harness] = (dayBucket.byHarness[r.harness] ?? 0) + r.totalTokens;
        }
      }
    }

    // Strict per-host native subscription discovery — NEVER create cards from bare `clisJson.installed`
    // and NEVER fabricate fallback Claude/Codex cards when empty.
    const nativeTargets: Array<{ hostId: string; harness: string }> = [];
    const seenNative = new Set<string>();
    const candidateHostHarnessKeys = new Set<string>([
      ...eligibleQuotasByHostHarness.keys(),
      ...nativeSub7dCountByHostHarness.keys(),
    ]);

    for (const hk of candidateHostHarnessKeys) {
      const sep = hk.indexOf('::');
      if (sep <= 0) continue;
      const hostId = hk.slice(0, sep);
      const harness = hk.slice(sep + 2);
      if (!activeHostIds.has(hostId) || harness === 'pty') continue;

      const eligQuotas = eligibleQuotasByHostHarness.get(hk) ?? [];
      const rawQuotas = rawQuotasByHostHarness.get(hk) ?? [];
      const subTurns7d = nativeSub7dCountByHostHarness.get(hk) ?? 0;

      let eligible = false;
      if (eligQuotas.length > 0) {
        eligible = true;
      } else if (subTurns7d > 0) {
        const hasDisqualifyingMeta = rawQuotas.some((q) => {
          const d = (q.detailJson ?? {}) as Record<string, unknown>;
          const pm = (strOrNull(d.providerMode) ?? '').toLowerCase();
          if (harness === 'claude') {
            return pm === 'custom' || pm === 'api_key' || d.hasOauthAccount === false;
          }
          if (harness === 'codex') {
            return pm === 'custom';
          }
          return false;
        });
        if (harness === 'droid' && hasFactorySubChannels) {
          // User migrated Droid onto Factory Subscription channels; don't spawn a ghost unpolled native Droid card
          eligible = false;
        } else if (!hasDisqualifyingMeta) {
          eligible = true;
        }
      }

      if (eligible && !seenNative.has(hk)) {
        seenNative.add(hk);
        nativeTargets.push({ hostId, harness });
      }
    }

    nativeTargets.sort((a, b) => {
      const ho = (HARNESS_ORDER[a.harness] ?? 99) - (HARNESS_ORDER[b.harness] ?? 99);
      if (ho !== 0) return ho;
      const ha = hostMap.get(a.hostId)?.name ?? a.hostId;
      const hb = hostMap.get(b.hostId)?.name ?? b.hostId;
      return ha.localeCompare(hb) || a.harness.localeCompare(b.harness);
    });

    const items: SubscriptionQuotaCardItem[] = [];

    const buildModelListForEntries = (
      poolEntries: ReadonlyArray<LedgerEntryForWindow>,
      tpsModelsMap: Map<string, TpsModelStats>,
      harness: string,
      poolKey: string | null,
    ): SubscriptionModelTpsItem[] => {
      const modelLedger7d = new Map<
        string,
        { turns: number; outputTokens: number; totalTokens: number; costUsd: number }
      >();
      for (const e of poolEntries) {
        if (e.recordedAtMs < sevenDaysAgoMs || e.recordedAtMs > nowMs + 60_000) continue;
        const m = e.model || harness;
        const prev = modelLedger7d.get(m) ?? {
          turns: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
        };
        prev.turns += 1;
        prev.outputTokens += e.outputTokens;
        prev.totalTokens += e.totalTokens;
        prev.costUsd += e.equivalentCostUsd;
        modelLedger7d.set(m, prev);
      }

      const matchingTpsModels: string[] = [];
      for (const mName of tpsModelsMap.keys()) {
        if (poolKey === null || classifyModelPoolKey(harness, mName) === poolKey) {
          matchingTpsModels.push(mName);
        }
      }

      const allModelNames = new Set<string>([...matchingTpsModels, ...modelLedger7d.keys()]);
      const list: SubscriptionModelTpsItem[] = [];
      for (const mName of allModelNames) {
        const ts = tpsModelsMap.get(mName);
        const ml = modelLedger7d.get(mName);
        list.push({
          model: mName,
          avgDecodeTps:
            ts && ts.totalDecodeSec > 0 ? round1(ts.totalDecodeTokens / ts.totalDecodeSec) : null,
          peakDecodeTps: ts && ts.peakTps > 0 ? round1(ts.peakTps) : null,
          avgTtftMs: ts && ts.ttftCount > 0 ? Math.round(ts.ttftSumMs / ts.ttftCount) : null,
          sampledTurns: ts?.sampledTurns ?? 0,
          turns7d: ml?.turns ?? 0,
          outputTokens7d: ml?.outputTokens ?? 0,
          totalTokens7d: ml?.totalTokens ?? 0,
          equivalentCostUsd7d: round4(ml?.costUsd ?? 0),
        });
      }
      list.sort(
        (a, b) =>
          b.equivalentCostUsd7d - a.equivalentCostUsd7d ||
          b.totalTokens7d - a.totalTokens7d ||
          b.sampledTurns - a.sampledTurns,
      );
      return list;
    };

    const buildCard = (cardSpec: {
      key: string;
      scopeKey: string;
      harness: string;
      hostId: string | null;
      channel: ModelChannelRow | null;
      quotaRows: Array<typeof quotaStates.$inferSelect>;
      title: string;
    }) => {
      const { key, scopeKey, harness, hostId, channel, quotaRows, title } = cardSpec;
      const entries = ledgerByTarget.get(key) ?? [];

      let hostLocal5h: HostLocalUsageSlice | null = null;
      let hostLocal7d: HostLocalUsageSlice | null = null;
      let accountEmail: string | null = null;
      let providerNote: string | null = null;
      let resetCreditsAvailable: number | null = null;
      let freshestSampleAt: string | null = null;

      for (const q of quotaRows) {
        const d =
          q.detailJson && typeof q.detailJson === 'object'
            ? (q.detailJson as Record<string, unknown>)
            : {};
        const sampled =
          strOrNull(d.sampledAt) ?? (q.updatedAt instanceof Date ? q.updatedAt.toISOString() : null);
        if (sampled && (!freshestSampleAt || Date.parse(sampled) > Date.parse(freshestSampleAt))) {
          freshestSampleAt = sampled;
        }
        if (!accountEmail) {
          accountEmail =
            strOrNull(d.accountEmail) ??
            strOrNull((d.factoryPools as Record<string, unknown> | undefined)?.accountEmail) ??
            null;
        }
        if (!providerNote && (strOrNull(d.providerMode) ?? '').toLowerCase() === 'custom') {
          const cp = d.customProvider as Record<string, unknown> | undefined;
          const cpHost = extractHostOnly(
            strOrNull(cp?.baseUrlHost) ?? strOrNull(d.customBaseUrlHost),
          );
          providerNote = cpHost ? `网关代理 ${cpHost}` : '自定义网关代理';
        }
        const rc = d.resetCredits as Record<string, unknown> | undefined;
        if (rc && typeof rc.availableCount === 'number' && Number.isFinite(rc.availableCount)) {
          resetCreditsAvailable = rc.availableCount;
        }
        if (d.localUsage5h && typeof d.localUsage5h === 'object' && !hostLocal5h) {
          hostLocal5h = d.localUsage5h as HostLocalUsageSlice;
        }
        if (d.localUsage7d && typeof d.localUsage7d === 'object' && !hostLocal7d) {
          hostLocal7d = d.localUsage7d as HostLocalUsageSlice;
        }
      }

      // Compute card-level TPS & latency strictly from this card's host/channel managed turns
      const tpsModelsMap = tpsByTarget.get(key) ?? new Map<string, TpsModelStats>();
      let totalDecTok = 0;
      let totalDecSec = 0;
      let peakTps = 0;
      let ttftSum = 0;
      let ttftCnt = 0;
      let totalSampledTurns = 0;
      for (const ts of tpsModelsMap.values()) {
        totalDecTok += ts.totalDecodeTokens;
        totalDecSec += ts.totalDecodeSec;
        if (ts.peakTps > peakTps) peakTps = ts.peakTps;
        ttftSum += ts.ttftSumMs;
        ttftCnt += ts.ttftCount;
        totalSampledTurns += ts.sampledTurns;
      }
      const overallCardAvgTps = totalDecSec > 0 ? round1(totalDecTok / totalDecSec) : null;
      const overallCardPeakTps = peakTps > 0 ? round1(peakTps) : null;
      const overallCardAvgTtft = ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : null;
      const cardAllModels = buildModelListForEntries(entries, tpsModelsMap, harness, null);

      const block5hCard = computeAlignedWindowMetrics({
        entries,
        windowKind: '5h',
        officialResetAt: null,
        nowMs,
        harness,
        localSlice: hostLocal5h,
      });
      const roll7dCard = computeAlignedWindowMetrics({
        entries,
        windowKind: 'weekly',
        officialResetAt: null,
        nowMs,
        harness,
        localSlice: hostLocal7d,
      });

      // Per-host / per-channel plan config lookup: NEVER share global plan configs across multi-host setups
      const savedConfig =
        planConfigByScope.get(scopeKey) ??
        (!channel && activeHosts.length <= 1
          ? planConfigByScope.get(`global::${harness}`)
          : undefined) ??
        null;

      let planId: string;
      let planSource: SubscriptionQuotaCardItem['planSource'];
      if (savedConfig) {
        planId = savedConfig.planId;
        planSource = 'user_configured';
      } else if (channel) {
        if (channel.wireProtocol === 'factory_subscription') {
          planId = quotaRows.length > 0 ? 'droid_auto' : 'droid_pro';
          planSource = quotaRows.length > 0 ? 'unconfigured' : 'auto_inferred';
        } else {
          planId = 'custom';
          planSource = 'auto_inferred';
        }
      } else {
        const inferred = inferDefaultPlanForHarness({
          harness,
          quotaRows,
          cost5hUsd: block5hCard.metrics.equivalentCostUsd,
          cost7dUsd: roll7dCard.metrics.equivalentCostUsd,
        });
        planId = inferred.planId;
        planSource = inferred.planSource;
      }

      const preset = findPlanById(planId, harness);
      const availablePlans = findPlansForHarness(harness);

      const custom5hUsd = savedConfig?.custom5hCostUsd ?? null;
      const customWeeklyUsd =
        savedConfig?.customWeeklyCostUsd ??
        (channel?.budgetJson?.period === 'weekly' &&
        typeof channel.budgetJson.maxCostUsd === 'number'
          ? channel.budgetJson.maxCostUsd
          : null);
      const custom5hTokens = savedConfig?.custom5hTokens ?? null;
      const customWeeklyTokens =
        savedConfig?.customWeeklyTokens ??
        (channel?.budgetJson?.period === 'weekly' &&
        typeof channel.budgetJson.maxTokens === 'number'
          ? channel.budgetJson.maxTokens
          : null);

      const budget5hUsd = custom5hUsd ?? preset.budget5hUsd;
      const budgetWeeklyUsd = customWeeklyUsd ?? preset.budgetWeeklyUsd;
      const budget5hTokens = custom5hTokens ?? preset.referenceTokens5h;
      const budgetWeeklyTokens = customWeeklyTokens ?? preset.referenceTokensWeekly;
      const cardExplicitBudgetMode =
        planId === 'custom' ||
        harness === 'dsh' ||
        (channel !== null && channel.wireProtocol !== 'factory_subscription');

      // Partition entries by model pool key so independent pools NEVER mix model tokens or costs!
      const entriesByPool = new Map<string, LedgerEntryForWindow[]>();
      for (const e of entries) {
        const pk = classifyModelPoolKey(harness, e.model);
        let list = entriesByPool.get(pk);
        if (!list) {
          list = [];
          entriesByPool.set(pk, list);
        }
        list.push(e);
      }

      const pools: SubscriptionQuotaPoolItem[] = [];
      const subPools: SubscriptionSubPoolItem[] = [];

      const avgTpsForPool = (poolModels: SubscriptionModelTpsItem[]): number | null => {
        let weighted = 0;
        let weight = 0;
        for (const m of poolModels) {
          if (m.avgDecodeTps !== null && m.sampledTurns > 0) {
            weighted += m.avgDecodeTps * m.sampledTurns;
            weight += m.sampledTurns;
          }
        }
        return weight > 0 ? round1(weighted / weight) : overallCardAvgTps;
      };

      const primaryQuota = quotaRows[0];
      const primaryDetail =
        primaryQuota?.detailJson && typeof primaryQuota.detailJson === 'object'
          ? (primaryQuota.detailJson as Record<string, unknown>)
          : {};

      if (harness === 'antigravity' && quotaRows.length > 0) {
        // Deduplicate by modelKey (keep freshest row per pool on this host) and sort Gemini first, Claude/GPT second
        const latestByPoolKey = new Map<string, typeof quotaStates.$inferSelect>();
        for (const q of quotaRows) {
          if (!latestByPoolKey.has(q.modelKey)) {
            latestByPoolKey.set(q.modelKey, q);
          }
        }
        const sortedPoolRows = Array.from(latestByPoolKey.values()).sort((a, b) => {
          const ord = (k: string) => (k === 'gemini-models' ? 0 : k === 'claude-gpt-models' ? 1 : 2);
          return ord(a.modelKey) - ord(b.modelKey) || a.modelKey.localeCompare(b.modelKey);
        });

        for (const q of sortedPoolRows) {
          const rd = (q.detailJson ?? {}) as Record<string, unknown>;
          const winMins = numOrNull(rd.windowDurationMins);
          const pUsed = numOrNull(rd.primaryUsedPercent) ?? numOrNull(q.usedPercent);
          const sUsed = numOrNull(rd.weeklyPercent) ?? numOrNull(rd.secondaryUsedPercent);
          const sReset = strOrNull(rd.weeklyResetAt) ?? strOrNull(rd.secondaryResetAt);
          const isWeeklyPrimary = winMins !== null && winMins >= 7200;
          const qResetIso = q.resetAt instanceof Date ? q.resetAt.toISOString() : null;
          // In `antigravity.go`, `q.resetAt` stores `effectiveReset` (which may be the weekly reset
          // when the 5h bucket is untouched at 0%). Never copy a >5h weekly reset into `fhReset`!
          const pResetFromRow =
            qResetIso &&
            (isWeeklyPrimary ||
              (Date.parse(qResetIso) - nowMs <= FIVE_HOURS_MS + 60_000 && qResetIso !== sReset))
              ? qResetIso
              : null;
          const pReset = strOrNull(rd.primaryResetAt) ?? pResetFromRow;

          const poolKey = q.modelKey;
          const poolLabel =
            poolKey === 'gemini-models'
              ? 'Gemini 模型池'
              : poolKey === 'claude-gpt-models'
                ? 'Claude / GPT 模型池'
                : strOrNull(rd.groupName) ?? poolKey;

          const fhPct = isWeeklyPrimary ? null : pUsed;
          const fhReset = isWeeklyPrimary ? null : pReset;
          const wkPct = isWeeklyPrimary ? pUsed : sUsed;
          const wkReset = isWeeklyPrimary ? pReset : sReset;
          const isAuth = q.source === 'active_rpc';

          const poolEntries = entriesByPool.get(poolKey) ?? [];
          const poolModels = buildModelListForEntries(poolEntries, tpsModelsMap, harness, poolKey);
          const poolTps = avgTpsForPool(poolModels);

          const aligned5h = computeAlignedWindowMetrics({
            entries: poolEntries,
            windowKind: '5h',
            officialResetAt: fhReset,
            nowMs,
            harness,
          });
          const alignedWeekly = computeAlignedWindowMetrics({
            entries: poolEntries,
            windowKind: 'weekly',
            officialResetAt: wkReset,
            nowMs,
            harness,
          });

          const knownExtIds =
            (hostId ? knownExternalThreadIdsByHost.get(hostId) : undefined) ?? new Set<string>();
          const hasLocalAppScan = rd.localAppUsageScanned === true;
          const rec5h = reconcileLocalAppUsageSlice(
            aligned5h.metrics,
            rd.localAppUsage5h,
            knownExtIds,
          );
          const recWeekly = reconcileLocalAppUsageSlice(
            alignedWeekly.metrics,
            rd.localAppUsage7d,
            knownExtIds,
          );
          const mergedPoolModels = mergeLocalAppModels(
            poolModels,
            rd.localAppUsage7d,
            recWeekly.localExternalEquivalentCostUsd,
          );

          const poolSupports5h =
            !isWeeklyPrimary &&
            (planId === 'custom'
              ? custom5hUsd !== null || custom5hTokens !== null || fhPct !== null
              : preset.has5hWindow || fhPct !== null || custom5hUsd !== null || custom5hTokens !== null);
          const poolSupportsWeekly =
            planId === 'custom'
              ? customWeeklyUsd !== null || customWeeklyTokens !== null || wkPct !== null
              : preset.hasWeeklyWindow || wkPct !== null || customWeeklyUsd !== null || customWeeklyTokens !== null;

          const poolBud = resolvePoolBudgetForWindow(preset, poolKey, custom5hUsd, customWeeklyUsd);
          const g5h = buildWindowGauge({
            windowKind: '5h',
            supported: poolSupports5h,
            unsupportedReason: poolSupports5h
              ? null
              : (preset.unsupported5hReason ?? '当前档位该模型池仅按周刷新，无 5h 滚动窗口'),
            officialUsedPct: fhPct,
            officialResetAt: fhReset,
            isOfficialAuthoritative: isAuth && fhPct !== null,
            explicitBudgetMode: cardExplicitBudgetMode,
            hasLocalTranscript: rec5h.localExternalEquivalentCostUsd > 0,
            hasLocalAppScan,
            managedEquivalentCostUsd: rec5h.managedEquivalentCostUsd,
            localExternalEquivalentCostUsd: rec5h.localExternalEquivalentCostUsd,
            windowStartAt: aligned5h.windowStartAt,
            fallbackResetAt: aligned5h.fallbackResetAt,
            budgetUsd: poolBud.ref5hUsd,
            budgetTokens: budget5hTokens,
            metrics: rec5h.metrics,
            avgDecodeTps: poolTps,
            nowMs,
          });

          const gWeekly = buildWindowGauge({
            windowKind: 'weekly',
            supported: poolSupportsWeekly,
            unsupportedReason: poolSupportsWeekly
              ? null
              : (preset.unsupportedWeeklyReason ?? '该模型池无周重置窗口'),
            officialUsedPct: wkPct,
            officialResetAt: wkReset,
            isOfficialAuthoritative: isAuth && wkPct !== null,
            explicitBudgetMode: cardExplicitBudgetMode,
            hasLocalTranscript: recWeekly.localExternalEquivalentCostUsd > 0,
            hasLocalAppScan,
            siblingExternalUsageDetected: g5h.externalUsageDetected,
            managedEquivalentCostUsd: recWeekly.managedEquivalentCostUsd,
            localExternalEquivalentCostUsd: recWeekly.localExternalEquivalentCostUsd,
            windowStartAt: alignedWeekly.windowStartAt,
            fallbackResetAt: alignedWeekly.fallbackResetAt,
            budgetUsd: poolBud.refWeeklyUsd,
            budgetTokens: budgetWeeklyTokens,
            metrics: recWeekly.metrics,
            avgDecodeTps: poolTps,
            nowMs,
          });

          pools.push({
            key: poolKey,
            label: poolLabel,
            modelsHint: cleanPoolModelsHint(harness, poolKey, strOrNull(rd.groupDescription)),
            status: worstStatus(g5h.status, gWeekly.status),
            ...resolvePoolBindingCap(g5h, gWeekly, null),
            window5h: g5h,
            windowWeekly: gWeekly,
            windowMonthly: null,
            models: mergedPoolModels,
          });

          subPools.push({
            key: poolKey,
            label: poolLabel,
            fiveHourUsedPct: g5h.usedPercent,
            fiveHourResetAt: g5h.resetAt,
            weeklyUsedPct: gWeekly.usedPercent,
            weeklyResetAt: gWeekly.resetAt,
            monthlyUsedPct: null,
            monthlyResetAt: null,
            equivalentCostUsd7d: recWeekly.metrics.equivalentCostUsd,
          });
        }
      } else if (harness === 'droid' && quotaRows.length > 0) {
        const fp = primaryDetail.factoryPools as
          | {
              standard?: Record<string, unknown>;
              core?: Record<string, unknown>;
            }
          | undefined;

        const buildDroidPool = (spec: {
          poolKey: 'standard' | 'core';
          label: string;
          fhPct: number | null;
          fhReset: string | null;
          wkPct: number | null;
          wkReset: string | null;
          moPct: number | null;
          moReset: string | null;
          isAuth: boolean;
        }) => {
          const poolEntries = entriesByPool.get(spec.poolKey) ?? [];
          const poolModels = buildModelListForEntries(
            poolEntries,
            tpsModelsMap,
            harness,
            spec.poolKey,
          );
          const poolTps = avgTpsForPool(poolModels);

          const aligned5h = computeAlignedWindowMetrics({
            entries: poolEntries,
            windowKind: '5h',
            officialResetAt: spec.fhReset,
            nowMs,
            harness,
          });
          const alignedWeekly = computeAlignedWindowMetrics({
            entries: poolEntries,
            windowKind: 'weekly',
            officialResetAt: spec.wkReset,
            nowMs,
            harness,
          });
          const alignedMonthly = computeAlignedWindowMetrics({
            entries: poolEntries,
            windowKind: 'monthly',
            officialResetAt: spec.moReset,
            nowMs,
            harness,
          });

          // Factory Droid billing API often returns `fiveHourResetAt: null, fiveHourUsedPct: 0`
          // when the account uses Weekly + Monthly pools without a 5h cap.
          const hasReal5hWindow =
            spec.fhReset !== null ||
            (spec.fhPct !== null && spec.fhPct > 0) ||
            (spec.moPct === null && spec.fhPct !== null);

          const droidBud = resolvePoolBudgetForWindow(
            preset,
            spec.poolKey,
            custom5hUsd,
            customWeeklyUsd,
          );
          const g5h = buildWindowGauge({
            windowKind: '5h',
            supported: hasReal5hWindow || custom5hUsd !== null || custom5hTokens !== null,
            unsupportedReason:
              hasReal5hWindow || custom5hUsd !== null || custom5hTokens !== null
                ? null
                : '该 Factory 订阅池采用 7天周 + 30天月双层配额，当前无 5h 限流窗口',
            officialUsedPct: hasReal5hWindow ? spec.fhPct : null,
            officialResetAt: spec.fhReset,
            isOfficialAuthoritative: spec.isAuth && hasReal5hWindow && spec.fhPct !== null,
            explicitBudgetMode: cardExplicitBudgetMode,
            hasLocalTranscript: false,
            windowStartAt: aligned5h.windowStartAt,
            fallbackResetAt: aligned5h.fallbackResetAt,
            budgetUsd: droidBud.ref5hUsd,
            budgetTokens: budget5hTokens,
            metrics: aligned5h.metrics,
            avgDecodeTps: poolTps,
            nowMs,
          });

          const gWeekly = buildWindowGauge({
            windowKind: 'weekly',
            supported: true,
            unsupportedReason: null,
            officialUsedPct: spec.wkPct,
            officialResetAt: spec.wkReset,
            isOfficialAuthoritative: spec.isAuth && spec.wkPct !== null,
            explicitBudgetMode: cardExplicitBudgetMode,
            hasLocalTranscript: false,
            windowStartAt: alignedWeekly.windowStartAt,
            fallbackResetAt: alignedWeekly.fallbackResetAt,
            budgetUsd: droidBud.refWeeklyUsd,
            budgetTokens: budgetWeeklyTokens,
            metrics: alignedWeekly.metrics,
            avgDecodeTps: poolTps,
            nowMs,
          });

          const gMonthly =
            spec.moPct !== null
              ? buildWindowGauge({
                  windowKind: 'monthly',
                  supported: true,
                  unsupportedReason: null,
                  officialUsedPct: spec.moPct,
                  officialResetAt: spec.moReset,
                  isOfficialAuthoritative: spec.isAuth,
                  explicitBudgetMode: cardExplicitBudgetMode,
                  hasLocalTranscript: false,
                  windowStartAt: alignedMonthly.windowStartAt,
                  fallbackResetAt: alignedMonthly.fallbackResetAt,
                  budgetUsd: droidBud.refMonthlyUsd,
                  budgetTokens: budgetWeeklyTokens !== null ? budgetWeeklyTokens * 4 : null,
                  metrics: alignedMonthly.metrics,
                  avgDecodeTps: poolTps,
                  nowMs,
                })
              : null;

          pools.push({
            key: spec.poolKey,
            label: spec.label,
            modelsHint: cleanPoolModelsHint(harness, spec.poolKey, null),
            status: worstStatus(g5h.status, gWeekly.status, gMonthly?.status),
            ...resolvePoolBindingCap(g5h, gWeekly, gMonthly),
            window5h: g5h,
            windowWeekly: gWeekly,
            windowMonthly: gMonthly,
            models: poolModels,
          });

          subPools.push({
            key: spec.poolKey,
            label: spec.label,
            fiveHourUsedPct: g5h.supported ? g5h.usedPercent : null,
            fiveHourResetAt: g5h.supported ? g5h.resetAt : null,
            weeklyUsedPct: gWeekly.usedPercent,
            weeklyResetAt: gWeekly.resetAt,
            monthlyUsedPct: gMonthly?.usedPercent ?? null,
            monthlyResetAt: gMonthly?.resetAt ?? null,
            equivalentCostUsd7d: alignedWeekly.metrics.equivalentCostUsd,
          });
        };

        if (fp?.standard || fp?.core) {
          if (fp.standard) {
            buildDroidPool({
              poolKey: 'standard',
              label: 'Standard 主池',
              fhPct: numOrNull(fp.standard.fiveHourUsedPct),
              fhReset: strOrNull(fp.standard.fiveHourResetAt),
              wkPct: numOrNull(fp.standard.weeklyUsedPct),
              wkReset: strOrNull(fp.standard.weeklyResetAt),
              moPct: numOrNull(fp.standard.monthlyUsedPct),
              moReset: strOrNull(fp.standard.monthlyResetAt),
              isAuth: true,
            });
          }
          if (fp.core) {
            buildDroidPool({
              poolKey: 'core',
              label: 'Droid Core 兜底池',
              fhPct: numOrNull(fp.core.fiveHourUsedPct),
              fhReset: strOrNull(fp.core.fiveHourResetAt),
              wkPct: numOrNull(fp.core.weeklyUsedPct),
              wkReset: strOrNull(fp.core.weeklyResetAt),
              moPct: numOrNull(fp.core.monthlyUsedPct),
              moReset: strOrNull(fp.core.monthlyResetAt),
              isAuth: true,
            });
          }
        } else {
          const latestByKey = new Map<string, typeof quotaStates.$inferSelect>();
          for (const q of quotaRows) {
            if (!latestByKey.has(q.modelKey)) latestByKey.set(q.modelKey, q);
          }
          for (const q of latestByKey.values()) {
            const rd = (q.detailJson ?? {}) as Record<string, unknown>;
            const isCore = q.modelKey === 'core-models' || q.modelKey === 'core';
            buildDroidPool({
              poolKey: isCore ? 'core' : 'standard',
              label: isCore ? 'Droid Core 兜底池' : 'Standard 主池',
              fhPct: numOrNull(rd.window5hPercent) ?? numOrNull(rd.primaryUsedPercent),
              fhReset: strOrNull(rd.window5hResetAt) ?? strOrNull(rd.primaryResetAt),
              wkPct: numOrNull(rd.weeklyPercent) ?? numOrNull(rd.secondaryUsedPercent),
              wkReset: strOrNull(rd.weeklyResetAt) ?? strOrNull(rd.secondaryResetAt),
              moPct: numOrNull(rd.monthlyPercent),
              moReset: strOrNull(rd.monthlyResetAt),
              isAuth: q.source === 'active_rpc',
            });
          }
        }
      } else {
        // Single-pool harnesses (Codex, Claude, DSH, Custom, or unpolled fallback)
        let official5hPct: number | null = null;
        let official5hReset: string | null = null;
        let official5hAuth = false;
        let officialWeeklyPct: number | null = null;
        let officialWeeklyReset: string | null = null;
        let officialWeeklyAuth = false;
        let telemetryExplicitlyHas5h = false;

        if (harness === 'codex' && primaryQuota) {
          const winMins = numOrNull(primaryDetail.windowDurationMins);
          const pUsed =
            numOrNull(primaryDetail.primaryUsedPercent) ?? numOrNull(primaryQuota.usedPercent);
          const pReset =
            strOrNull(primaryDetail.primaryResetAt) ??
            (primaryQuota.resetAt instanceof Date ? primaryQuota.resetAt.toISOString() : null);
          const sUsed =
            numOrNull(primaryDetail.weeklyPercent) ?? numOrNull(primaryDetail.secondaryUsedPercent);
          const sReset =
            strOrNull(primaryDetail.weeklyResetAt) ?? strOrNull(primaryDetail.secondaryResetAt);
          const isRealSource =
            primaryQuota.source === 'active_rpc' ||
            primaryQuota.source === 'active_push' ||
            primaryQuota.source === 'local_transcript';

          if (winMins !== null && winMins >= 7200) {
            officialWeeklyPct = pUsed;
            officialWeeklyReset = pReset;
            officialWeeklyAuth = isRealSource && pUsed !== null;
          } else {
            if (winMins !== null && winMins > 0 && winMins <= 360) {
              telemetryExplicitlyHas5h = true;
            }
            official5hPct = pUsed;
            official5hReset = pReset;
            official5hAuth = isRealSource && pUsed !== null;
            if (sUsed !== null) {
              officialWeeklyPct = sUsed;
              officialWeeklyReset = sReset;
              officialWeeklyAuth = isRealSource;
            }
          }

          if (Array.isArray(primaryDetail.extraBuckets)) {
            for (const rawB of primaryDetail.extraBuckets) {
              if (!rawB || typeof rawB !== 'object') continue;
              const b = rawB as Record<string, unknown>;
              const lid = strOrNull(b.limitId);
              if (!lid) continue;
              subPools.push({
                key: lid,
                label: strOrNull(b.limitName) ?? strOrNull(b.normalModelSlug) ?? lid,
                fiveHourUsedPct: numOrNull(b.primaryUsedPercent),
                fiveHourResetAt: strOrNull(b.primaryResetAt),
                weeklyUsedPct: numOrNull(b.secondaryUsedPercent),
                weeklyResetAt: strOrNull(b.secondaryResetAt),
                monthlyUsedPct: null,
                monthlyResetAt: null,
              });
            }
          }
        } else if (harness === 'claude') {
          const hasOfficial =
            primaryDetail.hasOfficialLimits === true && primaryQuota?.source === 'local_transcript';
          if (hasOfficial) {
            official5hPct = numOrNull(primaryDetail.window5hPercent);
            official5hReset = strOrNull(primaryDetail.window5hResetAt);
            official5hAuth = official5hPct !== null;
            officialWeeklyPct = numOrNull(primaryDetail.weeklyPercent);
            officialWeeklyReset = strOrNull(primaryDetail.weeklyResetAt);
            officialWeeklyAuth = officialWeeklyPct !== null;
          }
        }

        const managedOnly5h = computeAlignedWindowMetrics({
          entries,
          windowKind: '5h',
          officialResetAt: official5hReset,
          nowMs,
          harness,
          localSlice: null,
        });
        const managedOnlyWeekly = computeAlignedWindowMetrics({
          entries,
          windowKind: 'weekly',
          officialResetAt: officialWeeklyReset,
          nowMs,
          harness,
          localSlice: null,
        });
        const aligned5h = computeAlignedWindowMetrics({
          entries,
          windowKind: '5h',
          officialResetAt: official5hReset,
          nowMs,
          harness,
          localSlice: hostLocal5h,
        });
        const alignedWeekly = computeAlignedWindowMetrics({
          entries,
          windowKind: 'weekly',
          officialResetAt: officialWeeklyReset,
          nowMs,
          harness,
          localSlice: hostLocal7d,
        });

        const knownExtIdsSingle =
          (hostId ? knownExternalThreadIdsByHost.get(hostId) : undefined) ?? new Set<string>();
        const hasSingleLocalAppScan =
          primaryDetail.localAppUsageScanned === true || Boolean(hostLocal7d);
        const recSingle5h = reconcileLocalAppUsageSlice(
          aligned5h.metrics,
          primaryDetail.localAppUsage5h,
          knownExtIdsSingle,
        );
        const recSingleWeekly = reconcileLocalAppUsageSlice(
          alignedWeekly.metrics,
          primaryDetail.localAppUsage7d,
          knownExtIdsSingle,
        );
        const singleManaged5hUsd = managedOnly5h.metrics.equivalentCostUsd;
        const singleLocalExt5hUsd = round4(
          Math.max(0, recSingle5h.metrics.equivalentCostUsd - singleManaged5hUsd),
        );
        const singleManagedWeeklyUsd = managedOnlyWeekly.metrics.equivalentCostUsd;
        const singleLocalExtWeeklyUsd = round4(
          Math.max(0, recSingleWeekly.metrics.equivalentCostUsd - singleManagedWeeklyUsd),
        );
        const mergedSingleModels = mergeLocalAppModels(
          cardAllModels,
          primaryDetail.localAppUsage7d,
          recSingleWeekly.localExternalEquivalentCostUsd,
        );

        if (harness === 'claude') {
          const total7dUsd = recSingleWeekly.metrics.equivalentCostUsd;
          if (
            total7dUsd > 0 &&
            (alignedWeekly.opusCostUsd > 0 ||
              alignedWeekly.sonnetCostUsd > 0 ||
              alignedWeekly.haikuCostUsd > 0)
          ) {
            for (const [k, lbl, val] of [
              ['claude-opus', 'Opus 7天消耗', alignedWeekly.opusCostUsd],
              ['claude-sonnet', 'Sonnet 7天消耗', alignedWeekly.sonnetCostUsd],
              ['claude-haiku', 'Haiku 7天消耗', alignedWeekly.haikuCostUsd],
            ] as const) {
              if (val > 0) {
                subPools.push({
                  key: k,
                  label: lbl,
                  fiveHourUsedPct: null,
                  fiveHourResetAt: null,
                  weeklyUsedPct: null,
                  weeklyResetAt: null,
                  monthlyUsedPct: null,
                  monthlyResetAt: null,
                  equivalentCostUsd7d: val,
                  sharePct7d: round1((val / total7dUsd) * 100),
                });
              }
            }
          }
        }

        const supports5h =
          planId === 'custom'
            ? custom5hUsd !== null || custom5hTokens !== null || telemetryExplicitlyHas5h
            : preset.has5hWindow ||
              telemetryExplicitlyHas5h ||
              custom5hUsd !== null ||
              custom5hTokens !== null;
        const supportsWeekly =
          planId === 'custom'
            ? customWeeklyUsd !== null || customWeeklyTokens !== null || officialWeeklyAuth
            : preset.hasWeeklyWindow ||
              officialWeeklyAuth ||
              customWeeklyUsd !== null ||
              customWeeklyTokens !== null;

        const g5h = buildWindowGauge({
          windowKind: '5h',
          supported: supports5h,
          unsupportedReason: supports5h
            ? null
            : (preset.unsupported5hReason ?? '该订阅方案不设 5h 窗口限制'),
          officialUsedPct: official5hPct,
          officialResetAt: official5hReset,
          isOfficialAuthoritative: official5hAuth,
          explicitBudgetMode: cardExplicitBudgetMode,
          hasLocalTranscript:
            singleLocalExt5hUsd > 0 || Boolean(hostLocal5h && (hostLocal5h.turns ?? 0) > 0),
          hasLocalAppScan: hasSingleLocalAppScan,
          managedEquivalentCostUsd: singleManaged5hUsd,
          localExternalEquivalentCostUsd: singleLocalExt5hUsd,
          windowStartAt: aligned5h.windowStartAt,
          fallbackResetAt: aligned5h.fallbackResetAt,
          budgetUsd: budget5hUsd,
          budgetTokens: budget5hTokens,
          metrics: recSingle5h.metrics,
          avgDecodeTps: overallCardAvgTps,
          nowMs,
        });

        const gWeekly = buildWindowGauge({
          windowKind: 'weekly',
          supported: supportsWeekly,
          unsupportedReason: supportsWeekly
            ? null
            : (preset.unsupportedWeeklyReason ?? '该方案无个人周重置窗口'),
          officialUsedPct: officialWeeklyPct,
          officialResetAt: officialWeeklyReset,
          isOfficialAuthoritative: officialWeeklyAuth,
          explicitBudgetMode: cardExplicitBudgetMode,
          hasLocalTranscript:
            singleLocalExtWeeklyUsd > 0 || Boolean(hostLocal7d && (hostLocal7d.turns ?? 0) > 0),
          hasLocalAppScan: hasSingleLocalAppScan,
          siblingExternalUsageDetected: g5h.externalUsageDetected,
          managedEquivalentCostUsd: singleManagedWeeklyUsd,
          localExternalEquivalentCostUsd: singleLocalExtWeeklyUsd,
          windowStartAt: alignedWeekly.windowStartAt,
          fallbackResetAt: alignedWeekly.fallbackResetAt,
          budgetUsd: budgetWeeklyUsd,
          budgetTokens: budgetWeeklyTokens,
          metrics: recSingleWeekly.metrics,
          avgDecodeTps: overallCardAvgTps,
          nowMs,
        });

        pools.push({
          key: 'default',
          label: '主账号共享额度池',
          modelsHint: null,
          status: worstStatus(g5h.status, gWeekly.status),
          ...resolvePoolBindingCap(g5h, gWeekly, null),
          window5h: g5h,
          windowWeekly: gWeekly,
          windowMonthly: null,
          models: mergedSingleModels,
        });
      }

      // Compute card-level summary `window5h` and `windowWeekly` from tightest pool for compatibility
      const pickTightestGauge = (
        gauges: SubscriptionWindowGauge[],
        fallback: SubscriptionWindowGauge,
      ): SubscriptionWindowGauge => {
        const supported = gauges.filter((g) => g.supported && g.usedPercent !== null);
        if (supported.length === 0) return gauges[0] ?? fallback;
        return supported.reduce((worst, cur) =>
          (cur.usedPercent ?? -1) > (worst.usedPercent ?? -1) ? cur : worst,
        );
      };

      const cardWindow5h = pickTightestGauge(
        pools.map((p) => p.window5h),
        pools[0]!.window5h,
      );
      const cardWindowWeekly = pickTightestGauge(
        pools.map((p) => p.windowWeekly),
        pools[0]!.windowWeekly,
      );

      // Build independent Track B Value & ROI summary across all pools of this subscription card
      let vt5hManaged = 0;
      let vt5hLocalExt = 0;
      let vt5hEq = 0;
      let vt5hTokens = 0;
      let vtWkManaged = 0;
      let vtWkLocalExt = 0;
      let vtWkEq = 0;
      let vtWkTokens = 0;
      let vtWkTurns = 0;
      let vtWkInputTokens = 0;
      let vtWkCacheRead = 0;
      let vtAnyPartial = false;
      let vtPlan5hCap = 0;
      let vtPlan5hCount = 0;
      let vtPlanWkCap = 0;
      let vtPlanWkCount = 0;
      let vtPlanWkRem = 0;
      let vtPlanWkRemCount = 0;
      let vtPlanMoCap = 0;
      let vtPlanMoCount = 0;
      for (const p of pools) {
        vt5hManaged += p.window5h.managedEquivalentCostUsd;
        vt5hLocalExt += p.window5h.localExternalEquivalentCostUsd;
        vt5hEq += p.window5h.metrics.equivalentCostUsd;
        vt5hTokens += p.window5h.metrics.totalTokens;
        vtWkManaged += p.windowWeekly.managedEquivalentCostUsd;
        vtWkLocalExt += p.windowWeekly.localExternalEquivalentCostUsd;
        vtWkEq += p.windowWeekly.metrics.equivalentCostUsd;
        vtWkTokens += p.windowWeekly.metrics.totalTokens;
        vtWkTurns += p.windowWeekly.metrics.turns;
        vtWkInputTokens += p.windowWeekly.metrics.inputTokens;
        vtWkCacheRead += p.windowWeekly.metrics.cacheReadTokens;
        if (p.window5h.supported && p.window5h.planReferenceUsd !== null) {
          vtPlan5hCap += p.window5h.planReferenceUsd;
          vtPlan5hCount += 1;
        }
        if (p.windowWeekly.supported && p.windowWeekly.planReferenceUsd !== null) {
          vtPlanWkCap += p.windowWeekly.planReferenceUsd;
          vtPlanWkCount += 1;
        }
        if (p.windowWeekly.supported && p.windowWeekly.estimatedRemainingUsd !== null) {
          vtPlanWkRem += p.windowWeekly.estimatedRemainingUsd;
          vtPlanWkRemCount += 1;
        }
        if (p.windowMonthly?.supported && p.windowMonthly.planReferenceUsd !== null) {
          vtPlanMoCap += p.windowMonthly.planReferenceUsd;
          vtPlanMoCount += 1;
        }
        if (p.windowWeekly.partialCoverageDetected || p.windowWeekly.externalUsageDetected) {
          vtAnyPartial = true;
        }
      }
      const vtProjectedMonthlyUsd = round4(vtWkEq * (30 / 7));
      const vtMonthlyFee =
        preset.monthlyPriceUsd !== null && preset.monthlyPriceUsd > 0
          ? preset.monthlyPriceUsd
          : null;
      const vtRoiMultiplier =
        vtMonthlyFee !== null && vtProjectedMonthlyUsd > 0
          ? round1(vtProjectedMonthlyUsd / vtMonthlyFee)
          : null;
      const plan5hCapacityUsd = vtPlan5hCount > 0 ? round4(vtPlan5hCap) : null;
      const planWeeklyCapacityUsd = vtPlanWkCount > 0 ? round4(vtPlanWkCap) : null;
      const planWeeklyRemainingUsd = vtPlanWkRemCount > 0 ? round4(vtPlanWkRem) : null;
      const planMonthlyCapacityUsd =
        vtPlanMoCount > 0
          ? round4(vtPlanMoCap)
          : preset.budgetMonthlyUsd != null && preset.budgetMonthlyUsd > 0
            ? round4(preset.budgetMonthlyUsd)
            : planWeeklyCapacityUsd !== null
              ? round4(planWeeklyCapacityUsd * (30 / 7))
              : null;
      const planCapacityMultiplier =
        vtMonthlyFee !== null && planMonthlyCapacityUsd !== null && planMonthlyCapacityUsd > 0
          ? round1(planMonthlyCapacityUsd / vtMonthlyFee)
          : null;
      const vtCoverageMode: SubscriptionValueTrack['coverageMode'] =
        vtWkLocalExt > 0
          ? 'full_local_and_managed'
          : vtAnyPartial
            ? 'partial_external'
            : vtWkEq > 0
              ? 'managed_only'
              : 'none';
      const valueTrack: SubscriptionValueTrack = {
        window5hEquivalentUsd: round4(vt5hEq),
        window5hManagedUsd: round4(vt5hManaged),
        window5hLocalExternalUsd: round4(vt5hLocalExt),
        window5hTokens: Math.round(vt5hTokens),
        weeklyEquivalentUsd: round4(vtWkEq),
        weeklyManagedUsd: round4(vtWkManaged),
        weeklyLocalExternalUsd: round4(vtWkLocalExt),
        weeklyTokens: Math.round(vtWkTokens),
        weeklyTurns: vtWkTurns,
        weeklyCacheHitRate:
          vtWkInputTokens > 0 ? round1((vtWkCacheRead / vtWkInputTokens) * 100) : 0,
        projectedMonthlyEquivalentUsd: vtProjectedMonthlyUsd,
        monthlyPlanFeeUsd: vtMonthlyFee,
        roiMultiplier: vtRoiMultiplier,
        plan5hCapacityUsd,
        planWeeklyCapacityUsd,
        planMonthlyCapacityUsd,
        planWeeklyRemainingUsd,
        planCapacityMultiplier,
        coverageMode: vtCoverageMode,
      };

      const cardByModel = pools.length === 1 ? pools[0]!.models : cardAllModels;
      const hostObj = hostId ? hostMap.get(hostId) : null;
      items.push({
        key,
        scopeKey,
        harness,
        channelId: channel?.id ?? null,
        hostId,
        hostName: hostObj?.name ?? null,
        title,
        accountEmail,
        providerNote,
        planId,
        planLabel: planId === 'custom' ? '自定义额度预算' : preset.label,
        planPriceMonthlyUsd: preset.monthlyPriceUsd,
        planSource,
        custom5hCostUsd: custom5hUsd,
        customWeeklyCostUsd: customWeeklyUsd,
        custom5hTokens,
        customWeeklyTokens,
        availablePlans,
        telemetrySampledAt: freshestSampleAt,
        resetCreditsAvailable,
        window5h: cardWindow5h,
        windowWeekly: cardWindowWeekly,
        pools,
        subPools,
        valueTrack,
        tpsAndLatency: {
          avgDecodeTps: overallCardAvgTps,
          peakDecodeTps: overallCardPeakTps,
          avgTtftMs: overallCardAvgTtft,
          sampledTurns: totalSampledTurns,
          byModel: cardByModel,
        },
      });
    };

    for (const nt of nativeTargets) {
      const hk = `${nt.hostId}::${nt.harness}`;
      const qRows = eligibleQuotasByHostHarness.get(hk) ?? [];
      buildCard({
        key: `host:${nt.hostId}::native::${nt.harness}`,
        scopeKey: `host:${nt.hostId}::${nt.harness}`,
        harness: nt.harness,
        hostId: nt.hostId,
        channel: null,
        quotaRows: qRows,
        title: HARNESS_DISPLAY_TITLES[nt.harness] ?? `${nt.harness} 订阅`,
      });
    }

    for (const ch of targetChannels) {
      // Deduplicate multi-host polling snapshots for the same channel — keep only the single freshest snapshot
      const chRows = filteredQuotas.filter((q) => q.modelKey === `channel:${ch.id}`).slice(0, 1);
      buildCard({
        key: `channel:${ch.id}`,
        scopeKey: `channel:${ch.id}`,
        harness: ch.carrierHarness,
        hostId: null,
        channel: ch,
        quotaRows: chRows,
        title:
          ch.wireProtocol === 'factory_subscription'
            ? `Factory Droid · ${ch.name}`
            : `自定义渠道 · ${ch.name}`,
      });
    }

    // Executive Summary KPIs — aggregate across ALL independent pools cleanly!
    let constrainedCount = 0;
    let fastBurnCount = 0;
    let window5hTotalEquivalentUsd = 0;
    let window5hTotalTokens = 0;
    let weeklyTotalEquivalentUsd = 0;
    let weeklyTotalTokens = 0;
    let estimatedMonthlySubscriptionFeeUsd = 0;
    let totalPlanWeeklyCapacityUsd = 0;
    let totalPlanWeeklyRemainingUsd = 0;
    let tightest5h: SubscriptionQuotaDashboardResponse['summary']['tightest5h'] = null;
    let tightestWeekly: SubscriptionQuotaDashboardResponse['summary']['tightestWeekly'] = null;
    let earliestProjectedExhaustion: SubscriptionQuotaDashboardResponse['summary']['earliestProjectedExhaustion'] =
      null;

    let sumWeightedTps = 0;
    let sumTpsWeight = 0;
    let overallPeakTps = 0;
    let sumTtft = 0;
    let sumTtftCount = 0;

    for (const it of items) {
      if (it.planPriceMonthlyUsd !== null && it.planPriceMonthlyUsd > 0) {
        estimatedMonthlySubscriptionFeeUsd += it.planPriceMonthlyUsd;
      }
      if (it.valueTrack.planWeeklyCapacityUsd !== null && it.valueTrack.planWeeklyCapacityUsd > 0) {
        totalPlanWeeklyCapacityUsd += it.valueTrack.planWeeklyCapacityUsd;
      }
      if (it.valueTrack.planWeeklyRemainingUsd !== null && it.valueTrack.planWeeklyRemainingUsd > 0) {
        totalPlanWeeklyRemainingUsd += it.valueTrack.planWeeklyRemainingUsd;
      }

      const shortTitle = it.title.replace(/ 订阅$/, '');
      const cardScopeLabel = it.hostName ? `${shortTitle} (${it.hostName})` : shortTitle;

      let cardConstrained = false;
      let cardFastBurn = false;

      for (const pool of it.pools) {
        window5hTotalEquivalentUsd += pool.window5h.metrics.equivalentCostUsd;
        window5hTotalTokens += pool.window5h.metrics.totalTokens;
        weeklyTotalEquivalentUsd += pool.windowWeekly.metrics.equivalentCostUsd;
        weeklyTotalTokens += pool.windowWeekly.metrics.totalTokens;

        const poolRefTitle =
          it.pools.length > 1
            ? `${cardScopeLabel} · ${pool.label.replace(/模型池$/, '池')}`
            : cardScopeLabel;

        if (
          pool.window5h.status === 'warning' ||
          pool.window5h.status === 'exhausted' ||
          pool.windowWeekly.status === 'warning' ||
          pool.windowWeekly.status === 'exhausted' ||
          pool.windowMonthly?.status === 'warning' ||
          pool.windowMonthly?.status === 'exhausted'
        ) {
          cardConstrained = true;
        }
        if (
          pool.window5h.paceStage === 'deficit' ||
          pool.window5h.paceStage === 'critical_deficit' ||
          pool.window5h.willLastUntilReset === false ||
          pool.windowWeekly.paceStage === 'deficit' ||
          pool.windowWeekly.paceStage === 'critical_deficit' ||
          pool.windowWeekly.willLastUntilReset === false ||
          (pool.window5h.paceStage === null &&
            pool.window5h.pacingRatio !== null &&
            pool.window5h.pacingRatio >= 1.25) ||
          (pool.windowWeekly.paceStage === null &&
            pool.windowWeekly.pacingRatio !== null &&
            pool.windowWeekly.pacingRatio >= 1.25)
        ) {
          cardFastBurn = true;
        }

        if (pool.window5h.supported && pool.window5h.remainingPercent !== null) {
          if (!tightest5h || pool.window5h.remainingPercent < tightest5h.remainingPercent) {
            tightest5h = {
              title: poolRefTitle,
              harness: it.harness,
              remainingPercent: pool.window5h.remainingPercent,
              resetAt: pool.window5h.resetAt,
            };
          }
        }
        if (pool.windowWeekly.supported && pool.windowWeekly.remainingPercent !== null) {
          if (
            !tightestWeekly ||
            pool.windowWeekly.remainingPercent < tightestWeekly.remainingPercent
          ) {
            tightestWeekly = {
              title: poolRefTitle,
              harness: it.harness,
              remainingPercent: pool.windowWeekly.remainingPercent,
              resetAt: pool.windowWeekly.resetAt,
            };
          }
        }

        for (const [wk, gauge] of [
          ['5h', pool.window5h],
          ['weekly', pool.windowWeekly],
        ] as const) {
          if (gauge.projectedExhaustionAt) {
            if (
              !earliestProjectedExhaustion ||
              Date.parse(gauge.projectedExhaustionAt) < Date.parse(earliestProjectedExhaustion.at)
            ) {
              earliestProjectedExhaustion = {
                title: poolRefTitle,
                harness: it.harness,
                window: wk,
                at: gauge.projectedExhaustionAt,
              };
            }
          }
        }
      }

      if (cardConstrained) constrainedCount += 1;
      if (cardFastBurn) fastBurnCount += 1;

      if (it.tpsAndLatency.avgDecodeTps !== null && it.tpsAndLatency.sampledTurns > 0) {
        sumWeightedTps += it.tpsAndLatency.avgDecodeTps * it.tpsAndLatency.sampledTurns;
        sumTpsWeight += it.tpsAndLatency.sampledTurns;
      }
      if (
        it.tpsAndLatency.peakDecodeTps !== null &&
        it.tpsAndLatency.peakDecodeTps > overallPeakTps
      ) {
        overallPeakTps = it.tpsAndLatency.peakDecodeTps;
      }
      if (it.tpsAndLatency.avgTtftMs !== null && it.tpsAndLatency.sampledTurns > 0) {
        sumTtft += it.tpsAndLatency.avgTtftMs * it.tpsAndLatency.sampledTurns;
        sumTtftCount += it.tpsAndLatency.sampledTurns;
      }
    }

    const projectedMonthlyEquivalentUsd = round4(weeklyTotalEquivalentUsd * (30 / 7));
    const valueRoiMultiplier =
      estimatedMonthlySubscriptionFeeUsd > 0 && projectedMonthlyEquivalentUsd > 0
        ? round1(projectedMonthlyEquivalentUsd / estimatedMonthlySubscriptionFeeUsd)
        : null;

    return {
      generatedAt: new Date(nowMs).toISOString(),
      summary: {
        activeSubscriptions: items.length,
        constrainedCount,
        fastBurnCount,
        tightest5h,
        tightestWeekly,
        earliestProjectedExhaustion,
        window5hTotalEquivalentUsd: round4(window5hTotalEquivalentUsd),
        window5hTotalTokens,
        weeklyTotalEquivalentUsd: round4(weeklyTotalEquivalentUsd),
        weeklyTotalTokens,
        overallAvgDecodeTps: sumTpsWeight > 0 ? round1(sumWeightedTps / sumTpsWeight) : null,
        overallPeakDecodeTps: overallPeakTps > 0 ? round1(overallPeakTps) : null,
        overallAvgTtftMs: sumTtftCount > 0 ? Math.round(sumTtft / sumTtftCount) : null,
        estimatedMonthlySubscriptionFeeUsd: round4(estimatedMonthlySubscriptionFeeUsd),
        projectedMonthlyEquivalentUsd,
        valueRoiMultiplier,
        totalPlanWeeklyCapacityUsd: round4(totalPlanWeeklyCapacityUsd),
        totalPlanWeeklyRemainingUsd: round4(totalPlanWeeklyRemainingUsd),
      },
      items,
      hourly5hTimeline: hourly5hOrder.map((k) => hourly5hMap.get(k)!),
      daily7dTimeline: daily7dOrder.map((k) => daily7dMap.get(k)!),
      planCatalog: SUBSCRIPTION_PLAN_CATALOG,
    };
  }
}
