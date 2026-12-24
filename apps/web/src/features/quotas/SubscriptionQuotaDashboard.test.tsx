// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  usageApi,
  type HostItem,
  type SubscriptionQuotaDashboardResponse,
  type SubscriptionWindowGauge,
} from '../../lib/api';
import type { ModelTpsSnapshot } from '../../lib/modelTps';
import { SubscriptionQuotaDashboard } from './SubscriptionQuotaDashboard';

const NOW_ISO = '2026-12-22T15:12:00.000Z';

const HOSTS: HostItem[] = [
  {
    id: 'h_win',
    name: 'DESKTOP-Q6CO5U9',
    os: 'windows',
    arch: 'amd64',
    version: '0.4.22',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 10,
    metrics: {},
    clis: [{ kind: 'antigravity', installed: true }],
    cloneRoot: 'C:/repos',
    revokedAt: null,
    createdAt: NOW_ISO,
  },
  {
    id: 'h_mac',
    name: 'MAC-DEV',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.22',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 10,
    metrics: {},
    clis: [{ kind: 'antigravity', installed: true }],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
  },
];

function makeGauge(partial: Partial<SubscriptionWindowGauge>): SubscriptionWindowGauge {
  return {
    supported: true,
    unsupportedReason: null,
    usedPercent: 0,
    remainingPercent: 100,
    officialUsedPercent: 0,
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
    managedEquivalentCostUsd: partial.metrics?.equivalentCostUsd ?? 0,
    localExternalEquivalentCostUsd: 0,
    source: 'official_telemetry',
    status: 'normal',
    windowStartAt: null,
    resetAt: null,
    burnRateUsdPerHour: 0,
    burnRateTokensPerMin: 0,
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
    metrics: {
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
    },
    ...partial,
  };
}

const AGY_PLANS = [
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
    highlights: 'Auto',
  },
  {
    id: 'agy_pro',
    harness: 'antigravity',
    label: 'Google AI Pro ($19.99/月 · 5h + 周)',
    shortLabel: 'AI Pro ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 18,
    budgetWeeklyUsd: 120,
    referenceTokens5h: 4_500_000,
    referenceTokensWeekly: 30_000_000,
    highlights: 'AI Pro',
  },
  {
    id: 'agy_ultra',
    harness: 'antigravity',
    label: 'Google AI Ultra ($199.99/月 · 5h + 周)',
    shortLabel: 'AI Ultra ($200)',
    monthlyPriceUsd: 200,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 180,
    budgetWeeklyUsd: 1200,
    referenceTokens5h: 45_000_000,
    referenceTokensWeekly: 300_000_000,
    highlights: 'AI Ultra',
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
    highlights: 'Custom',
  },
];

const MOCK_DASHBOARD: SubscriptionQuotaDashboardResponse = {
  generatedAt: NOW_ISO,
  summary: {
    activeSubscriptions: 3,
    constrainedCount: 2,
    fastBurnCount: 0,
    tightest5h: {
      title: 'Google Antigravity (DESKTOP-Q6CO5U9) · Gemini 池',
      harness: 'antigravity',
      remainingPercent: 77.9,
      resetAt: '2026-12-22T18:22:29.000Z',
    },
    tightestWeekly: {
      title: 'Factory Droid · Droid 订阅账号 qq · Standard 主池',
      harness: 'droid',
      remainingPercent: 10,
      resetAt: '2026-12-23T00:07:49.000Z',
    },
    earliestProjectedExhaustion: null,
    window5hTotalEquivalentUsd: 12.4,
    window5hTotalTokens: 33_969_080,
    weeklyTotalEquivalentUsd: 280.5,
    weeklyTotalTokens: 610_000_000,
    overallAvgDecodeTps: 45.2,
    overallPeakDecodeTps: 68.4,
    overallAvgTtftMs: 1850,
    estimatedMonthlySubscriptionFeeUsd: 220,
    projectedMonthlyEquivalentUsd: 1202.1,
    valueRoiMultiplier: 5.5,
    totalPlanWeeklyCapacityUsd: 2200,
    totalPlanWeeklyRemainingUsd: 299.2,
  },
  items: [
    {
      key: 'host:h_win::native::antigravity',
      scopeKey: 'host:h_win::antigravity',
      harness: 'antigravity',
      channelId: null,
      hostId: 'h_win',
      hostName: 'DESKTOP-Q6CO5U9',
      title: 'Google Antigravity 订阅',
      accountEmail: null,
      providerNote: null,
      planId: 'agy_ultra',
      planLabel: 'Google AI Ultra ($199.99/月 · 5h + 周)',
      planPriceMonthlyUsd: 200,
      planSource: 'user_configured',
      custom5hCostUsd: null,
      customWeeklyCostUsd: null,
      custom5hTokens: null,
      customWeeklyTokens: null,
      availablePlans: AGY_PLANS,
      telemetrySampledAt: NOW_ISO,
      resetCreditsAvailable: null,
      window5h: makeGauge({ usedPercent: 22.1, remainingPercent: 77.9, officialUsedPercent: 22.1 }),
      windowWeekly: makeGauge({
        usedPercent: 87.7,
        remainingPercent: 12.3,
        officialUsedPercent: 87.7,
        status: 'warning',
      }),
      pools: [
        {
          key: 'gemini-models',
          label: 'Gemini 模型池',
          modelsHint: 'Gemini Neon · Carbon · Helium · Hydrogen · Orchestrator',
          status: 'warning',
          bindingWindow: 'weekly',
          bindingNote: '卡口：7天周额度仅余 12.3%',
          window5h: makeGauge({
            usedPercent: 22.1,
            remainingPercent: 77.9,
            officialUsedPercent: 22.1,
            elapsedPercent: 36.5,
            expectedRemainingPercent: 63.5,
            paceDeltaPercent: 14.4,
            paceStage: 'reserve',
            willLastUntilReset: true,
            planReferenceUsd: 500,
            estimatedRemainingUsd: 389.5,
            resetAt: '2026-12-22T18:22:29.000Z',
            metrics: {
              turns: 135,
              uncachedInputTokens: 2_143_913,
              cacheWriteTokens: 0,
              cacheReadTokens: 31_536_948,
              inputTokens: 33_680_861,
              outputTokens: 288_219,
              reasoningTokens: 116_623,
              totalTokens: 33_969_080,
              cacheHitRate: 93.6,
              equivalentCostUsd: 12.4,
              actualCostUsd: 0,
            },
          }),
          windowWeekly: makeGauge({
            usedPercent: 87.7,
            remainingPercent: 12.3,
            officialUsedPercent: 87.7,
            elapsedPercent: 94.6,
            expectedRemainingPercent: 5.4,
            paceDeltaPercent: 6.9,
            paceStage: 'reserve',
            willLastUntilReset: true,
            dailyTargetPercent: 12.3,
            planReferenceUsd: 2000,
            estimatedRemainingUsd: 246.0,
            empiricalWindowCapacityUsd: 521.4,
            status: 'warning',
            resetAt: '2026-12-23T00:13:05.000Z',
          }),
          windowMonthly: null,
          models: [
            {
              model: 'gemini-pro-orchestrator',
              avgDecodeTps: 45.2,
              peakDecodeTps: 68.4,
              avgTtftMs: 1850,
              sampledTurns: 18,
              turns7d: 135,
              outputTokens7d: 288_219,
              totalTokens7d: 33_969_080,
              equivalentCostUsd7d: 12.4,
            },
          ],
        },
        {
          key: 'claude-gpt-models',
          label: 'Claude / GPT 模型池',
          modelsHint: 'Claude Opus 5.5 · Claude Sonnet 5.5',
          status: 'normal',
          bindingWindow: null,
          bindingNote: null,
          window5h: makeGauge({
            usedPercent: 0,
            remainingPercent: 100,
            officialUsedPercent: 0,
            planReferenceUsd: 50,
            estimatedRemainingUsd: 50,
          }),
          windowWeekly: makeGauge({
            usedPercent: 73.4,
            remainingPercent: 26.6,
            officialUsedPercent: 73.4,
            elapsedPercent: 62.2,
            expectedRemainingPercent: 37.8,
            paceDeltaPercent: -11.2,
            paceStage: 'deficit',
            willLastUntilReset: false,
            dailyTargetPercent: 8.9,
            planReferenceUsd: 200,
            estimatedRemainingUsd: 53.2,
            resetAt: '2026-12-25T06:42:54.000Z',
          }),
          windowMonthly: null,
          models: [
            {
              model: 'claude-sonnet-5-5',
              avgDecodeTps: null,
              peakDecodeTps: null,
              avgTtftMs: null,
              sampledTurns: 0,
              turns7d: 327,
              outputTokens7d: 568_901,
              totalTokens7d: 94_169_585,
              equivalentCostUsd7d: 51.5,
            },
          ],
        },
      ],
      subPools: [],
      valueTrack: {
        window5hEquivalentUsd: 12.4,
        window5hManagedUsd: 12.4,
        window5hLocalExternalUsd: 0,
        window5hTokens: 33_969_080,
        weeklyEquivalentUsd: 280.5,
        weeklyManagedUsd: 280.5,
        weeklyLocalExternalUsd: 0,
        weeklyTokens: 610_000_000,
        weeklyTurns: 462,
        weeklyCacheHitRate: 93.6,
        projectedMonthlyEquivalentUsd: 1202.1,
        monthlyPlanFeeUsd: 200,
        roiMultiplier: 6.0,
        plan5hCapacityUsd: 550,
        planWeeklyCapacityUsd: 2200,
        planMonthlyCapacityUsd: 9428.6,
        planWeeklyRemainingUsd: 299.2,
        planCapacityMultiplier: 47.1,
        coverageMode: 'managed_only',
      },
      tpsAndLatency: {
        avgDecodeTps: 45.2,
        peakDecodeTps: 68.4,
        avgTtftMs: 1850,
        sampledTurns: 18,
        byModel: [],
      },
    },
    {
      key: 'host:h_mac::native::antigravity',
      scopeKey: 'host:h_mac::antigravity',
      harness: 'antigravity',
      channelId: null,
      hostId: 'h_mac',
      hostName: 'MAC-DEV',
      title: 'Google Antigravity 订阅',
      accountEmail: null,
      providerNote: null,
      planId: 'agy_auto',
      planLabel: '官方遥测直显（点击指定本机套餐）',
      planPriceMonthlyUsd: null,
      planSource: 'unconfigured',
      custom5hCostUsd: null,
      customWeeklyCostUsd: null,
      custom5hTokens: null,
      customWeeklyTokens: null,
      availablePlans: AGY_PLANS,
      telemetrySampledAt: NOW_ISO,
      resetCreditsAvailable: null,
      window5h: makeGauge({
        usedPercent: 16.8,
        remainingPercent: 83.2,
        officialUsedPercent: 16.8,
        externalUsageDetected: true,
      }),
      windowWeekly: makeGauge({
        usedPercent: 73.2,
        remainingPercent: 26.8,
        officialUsedPercent: 73.2,
      }),
      pools: [
        {
          key: 'gemini-models',
          label: 'Gemini 模型池',
          modelsHint: 'Gemini Neon · Carbon · Helium · Hydrogen · Orchestrator',
          status: 'normal',
          bindingWindow: null,
          bindingNote: null,
          window5h: makeGauge({
            usedPercent: 16.8,
            remainingPercent: 83.2,
            officialUsedPercent: 16.8,
            elapsedPercent: 68.1,
            expectedRemainingPercent: 31.9,
            paceDeltaPercent: 51.3,
            paceStage: 'reserve',
            willLastUntilReset: true,
            externalUsageDetected: true,
            resetAt: '2026-12-22T16:47:43.000Z',
          }),
          windowWeekly: makeGauge({
            usedPercent: 73.2,
            remainingPercent: 26.8,
            officialUsedPercent: 73.2,
            elapsedPercent: 87.6,
            expectedRemainingPercent: 12.4,
            paceDeltaPercent: 14.4,
            paceStage: 'reserve',
            willLastUntilReset: true,
            dailyTargetPercent: 26.8,
            partialCoverageDetected: false,
            budgetUsd: null,
            impliedBudgetUsd: null,
            managedEquivalentCostUsd: 350,
            localExternalEquivalentCostUsd: 817.7,
            metrics: {
              turns: 2756,
              uncachedInputTokens: 43_950_000,
              cacheWriteTokens: 0,
              cacheReadTokens: 796_070_000,
              inputTokens: 840_020_000,
              outputTokens: 4_530_000,
              reasoningTokens: 0,
              totalTokens: 844_550_000,
              cacheHitRate: 94.8,
              equivalentCostUsd: 1167.7,
              actualCostUsd: 0,
            },
            resetAt: '2026-12-23T11:57:22.000Z',
          }),
          windowMonthly: null,
          models: [],
        },
        {
          key: 'claude-gpt-models',
          label: 'Claude / GPT 模型池',
          modelsHint: 'Claude Opus 5.5 · Claude Sonnet 5.5',
          status: 'normal',
          bindingWindow: null,
          bindingNote: null,
          window5h: makeGauge({ usedPercent: 0, remainingPercent: 100, officialUsedPercent: 0 }),
          windowWeekly: makeGauge({ usedPercent: 0, remainingPercent: 100, officialUsedPercent: 0 }),
          windowMonthly: null,
          models: [],
        },
      ],
      subPools: [],
      valueTrack: {
        window5hEquivalentUsd: 0,
        window5hManagedUsd: 0,
        window5hLocalExternalUsd: 0,
        window5hTokens: 0,
        weeklyEquivalentUsd: 1167.7,
        weeklyManagedUsd: 350,
        weeklyLocalExternalUsd: 817.7,
        weeklyTokens: 844_550_000,
        weeklyTurns: 2756,
        weeklyCacheHitRate: 94.8,
        projectedMonthlyEquivalentUsd: 5004.4,
        monthlyPlanFeeUsd: null,
        roiMultiplier: null,
        plan5hCapacityUsd: null,
        planWeeklyCapacityUsd: null,
        planMonthlyCapacityUsd: null,
        planWeeklyRemainingUsd: null,
        planCapacityMultiplier: null,
        coverageMode: 'full_local_and_managed',
      },
      tpsAndLatency: {
        avgDecodeTps: null,
        peakDecodeTps: null,
        avgTtftMs: null,
        sampledTurns: 0,
        byModel: [],
      },
    },
    {
      key: 'channel:ch_droid_qq',
      scopeKey: 'channel:ch_droid_qq',
      harness: 'droid',
      channelId: 'ch_droid_qq',
      hostId: null,
      hostName: null,
      title: 'Factory Droid · Droid 订阅账号 qq',
      accountEmail: null,
      providerNote: null,
      planId: 'droid_auto',
      planLabel: '官方遥测直显（点击指定订阅档位）',
      planPriceMonthlyUsd: null,
      planSource: 'unconfigured',
      custom5hCostUsd: null,
      customWeeklyCostUsd: null,
      custom5hTokens: null,
      customWeeklyTokens: null,
      availablePlans: [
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
          highlights: 'Auto',
        },
      ],
      telemetrySampledAt: NOW_ISO,
      resetCreditsAvailable: null,
      window5h: makeGauge({ supported: false, usedPercent: null, remainingPercent: null }),
      windowWeekly: makeGauge({
        usedPercent: 90,
        remainingPercent: 10,
        officialUsedPercent: 90,
        status: 'warning',
      }),
      pools: [
        {
          key: 'standard',
          label: 'Standard 主池',
          modelsHint: 'Claude Opus / Sonnet · GPT-6.x · Gemini Frontier',
          status: 'warning',
          bindingWindow: 'weekly',
          bindingNote: '卡口：7天周额度仅余 10%',
          window5h: makeGauge({ supported: false, usedPercent: null, remainingPercent: null }),
          windowWeekly: makeGauge({
            usedPercent: 90,
            remainingPercent: 10,
            officialUsedPercent: 90,
            elapsedPercent: 94.7,
            expectedRemainingPercent: 5.3,
            paceDeltaPercent: 4.7,
            paceStage: 'reserve',
            willLastUntilReset: true,
            dailyTargetPercent: 10,
            status: 'warning',
            resetAt: '2026-12-23T00:07:49.000Z',
          }),
          windowMonthly: makeGauge({
            usedPercent: 25,
            remainingPercent: 75,
            officialUsedPercent: 25,
            elapsedPercent: 22.1,
            expectedRemainingPercent: 77.9,
            paceDeltaPercent: -2.9,
            paceStage: 'deficit',
            willLastUntilReset: false,
            dailyTargetPercent: 3.1,
            resetAt: '2027-01-15T00:07:49.000Z',
          }),
          models: [],
        },
        {
          key: 'core',
          label: 'Droid Core 兜底池',
          modelsHint: 'DeepSeek · Qwen · Kimi · GLM · MiniMax',
          status: 'normal',
          bindingWindow: null,
          bindingNote: null,
          window5h: makeGauge({ supported: false, usedPercent: null, remainingPercent: null }),
          windowWeekly: makeGauge({
            usedPercent: 52,
            remainingPercent: 48,
            officialUsedPercent: 52,
            resetAt: '2026-12-26T14:12:11.000Z',
          }),
          windowMonthly: makeGauge({
            usedPercent: 22,
            remainingPercent: 78,
            officialUsedPercent: 22,
            resetAt: '2027-01-18T14:12:11.000Z',
          }),
          models: [],
        },
      ],
      subPools: [],
      valueTrack: {
        window5hEquivalentUsd: 0,
        window5hManagedUsd: 0,
        window5hLocalExternalUsd: 0,
        window5hTokens: 0,
        weeklyEquivalentUsd: 0,
        weeklyManagedUsd: 0,
        weeklyLocalExternalUsd: 0,
        weeklyTokens: 0,
        weeklyTurns: 0,
        weeklyCacheHitRate: 0,
        projectedMonthlyEquivalentUsd: 0,
        monthlyPlanFeeUsd: null,
        roiMultiplier: null,
        plan5hCapacityUsd: null,
        planWeeklyCapacityUsd: null,
        planMonthlyCapacityUsd: null,
        planWeeklyRemainingUsd: null,
        planCapacityMultiplier: null,
        coverageMode: 'none',
      },
      tpsAndLatency: {
        avgDecodeTps: null,
        peakDecodeTps: null,
        avgTtftMs: null,
        sampledTurns: 0,
        byModel: [],
      },
    },
  ],
  hourly5hTimeline: Array.from({ length: 20 }, (_, i) => ({
    bucket: `2026-12-22T${String(10 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
    label: `${String(10 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
    totalTokens: i === 18 ? 2_500_000 : 100_000,
    outputTokens: i === 18 ? 120_000 : 5_000,
    equivalentCostUsd: i === 18 ? 12.5 : 0.4,
    turns: i === 18 ? 4 : 1,
    byHarness: { antigravity: i === 18 ? 2_500_000 : 100_000 },
  })),
  daily7dTimeline: Array.from({ length: 7 }, (_, i) => ({
    bucket: `2026-12-${16 + i}`,
    label: `12/${16 + i}`,
    totalTokens: 6_000_000,
    outputTokens: 300_000,
    equivalentCostUsd: 30.5,
    turns: 12,
    byHarness: { antigravity: 4_000_000, droid: 2_000_000 },
  })),
  planCatalog: [],
};

describe('SubscriptionQuotaDashboard v2', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(MOCK_DASHBOARD);
    vi.spyOn(usageApi, 'upsertSubscriptionPlan').mockResolvedValue({ ok: true, config: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('renders separate per-host Antigravity cards, first-class independent dual model pool sections, external CLI/IDE usage readout, and zero phantom Claude card', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const liveTpsByTask: Record<string, ModelTpsSnapshot> = {
      t_live: {
        taskId: 't_live',
        modelKey: 'antigravity::native::gemini-pro-orchestrator',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
        channelId: null,
        phase: 'streaming',
        currentTps: 54.6,
        peakTps: 62.1,
        averageTps: 51.0,
        effectiveTps: 48.0,
        outputTokens: 420,
        exactTokens: false,
        activeDecodeMs: 7000,
        ttftMs: 900,
        updatedAtMs: Date.now(),
      },
    };

    await act(async () => {
      root.render(
        <SubscriptionQuotaDashboard
          hosts={HOSTS}
          sessionTpsByTaskId={liveTpsByTask}
          onOpenUsageAnalytics={vi.fn()}
          onOpenQuotaSettings={vi.fn()}
        />,
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('订阅额度与吞吐看板（分机 · 分池 · 5h / 周 / TPS）');
    // Zero phantom Claude subscription card!
    expect(text).not.toContain('Claude Code 订阅');
    // Two distinct hosts rendered independently
    expect(text).toContain('主机 DESKTOP-Q6CO5U9');
    expect(text).toContain('主机 MAC-DEV');
    expect(text).toContain('待选本机套餐');
    // First-class independent model pools with dedicated pool sections
    const poolSections = container.querySelectorAll('.cc-sub-pool-section');
    expect(poolSections).toHaveLength(6); // Win AGY (2) + Mac AGY (2) + Droid qq (2)
    expect(text).toContain('Gemini 模型池');
    expect(text).toContain('Claude / GPT 模型池');
    expect(text).toContain('Standard 主池');
    expect(text).toContain('Droid Core 兜底池');
    expect(text).toContain('30天月额度');
    // Plan-level & Per-Window USD Valuation (100% locked to official `%`)
    expect(container.querySelectorAll('.cc-sub-plan-valuation')).toHaveLength(3);
    expect(text).toContain('套餐档位基准价值');
    expect(text).toContain('Gemini 池：5h ~$500.0 · 周 ~$2000.0');
    expect(text).toContain('Claude / GPT 池：5h ~$50.0 · 周 ~$200.0');
    expect(text).toContain('满载月价值 ~$9428.6 (47.1× 月费)');
    expect(text).toContain('本周期约余 ~$299.2');
    expect(text).toContain('档位基准 ~$2000.0 · 约余 ~$246.0');
    expect(text).toContain('本轮实测 ~$521.4');
    expect(text).toContain('待选套餐档位');
    // Dual-track CodexBar Pace + Binding-Cap + Tokscale decoupled Value & ROI assertions!
    expect(container.querySelectorAll('.cc-sub-progress-pace-tick').length).toBeGreaterThanOrEqual(5);
    expect(text).toContain('卡口：7天周额度仅余 12.3%');
    expect(text).toContain('储备 +6.9%');
    expect(text).toContain('超前 11.2%');
    expect(text).toContain('日均可用 12.3%/天');
    expect(text).toContain('日均可用 8.9%/天');
    expect(text).toContain('已用 16.8% 来自同账号外部 CLI/IDE');
    // Dedicated Track B Value & ROI strip (decoupled from official `%` bars!)
    expect(container.querySelectorAll('.cc-sub-value-strip')).toHaveLength(6);
    expect(text).toContain('实测 API 等价产出');
    expect(text).toContain('托管 $350.0 + 本机 CLI/桌面端 $817.7');
    expect(text).toContain('月费回本 6×');
    // Never displays stale self-calibration shrunken denominators!
    expect(text).not.toContain('(自校准)');
    expect(text).not.toContain('$0.00 / ~$180.0');
    // Live streaming TPS overlay
    expect(text).toContain('实时流式解码 TPS');
    expect(text).toContain('54.6 tok/s');

    act(() => root.unmount());
  });

  it('saves per-host plan tier independently on MAC-DEV without affecting DESKTOP-Q6CO5U9', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscriptionQuotaDashboard hosts={HOSTS} />);
    });

    const macTrigger = container.querySelector(
      'button[aria-label="选择 Google Antigravity 订阅 (MAC-DEV) 订阅档位"]',
    ) as HTMLButtonElement;
    expect(macTrigger).toBeTruthy();

    await act(async () => {
      macTrigger.click();
    });

    const proOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Google AI Pro ($19.99/月'),
    ) as HTMLButtonElement;
    expect(proOpt).toBeTruthy();

    await act(async () => {
      proOpt.click();
    });

    expect(usageApi.upsertSubscriptionPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeKey: 'host:h_mac::antigravity',
        hostId: 'h_mac',
        harness: 'antigravity',
        planId: 'agy_pro',
      }),
    );

    act(() => root.unmount());
  });

  it('supports touch tap selection on timeline bars, step="any" positive custom USD validation, and isolated Escape/IME Enter', async () => {
    const parentEsc = vi.fn();
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') parentEsc();
    };
    window.addEventListener('keydown', onWinKey);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<SubscriptionQuotaDashboard hosts={HOSTS} />);
      });

      // 1. Tapping a timeline bar selects it cleanly via click (iOS Safari touch parity)
      const bars = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-sub-bar-col'));
      expect(bars.length).toBeGreaterThan(0);
      await act(async () => {
        bars[0]!.click();
      });
      expect(bars[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(bars[0]!.classList.contains('is-active')).toBe(true);

      // 2. Open custom budget editor on MAC-DEV card
      const macTrigger = container.querySelector(
        'button[aria-label="选择 Google Antigravity 订阅 (MAC-DEV) 订阅档位"]',
      ) as HTMLButtonElement;
      await act(async () => {
        macTrigger.click();
      });
      const customOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('自定义 5h / 周额度预算'),
      ) as HTMLButtonElement;
      expect(customOpt).toBeTruthy();
      await act(async () => {
        customOpt.click();
      });

      const inputs = Array.from(
        container.querySelectorAll<HTMLInputElement>('.cc-sub-custom-editor input[type="number"]'),
      );
      expect(inputs).toHaveLength(2);
      expect(inputs[0]!.getAttribute('step')).toBe('any');
      expect(inputs[1]!.getAttribute('step')).toBe('any');

      const setInputVal = async (input: HTMLInputElement, val: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        await act(async () => {
          setter.call(input, val);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };

      // 3. Reject 0 budget instead of silently wiping both ceilings to null
      await setInputVal(inputs[0]!, '0');
      await setInputVal(inputs[1]!, '');
      const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-sub-custom-actions button')).find(
        (b) => b.textContent?.includes('保存自定义额度'),
      )!;
      await act(async () => {
        saveBtn.click();
      });
      expect(usageApi.upsertSubscriptionPlan).not.toHaveBeenCalled();
      expect(container.textContent).toContain('大于 0');

      // 4. IME composing Enter does not submit; Escape closes editor without bubbling to parent modal
      await setInputVal(inputs[0]!, '12.5');
      await setInputVal(inputs[1]!, '199.5');
      await act(async () => {
        inputs[0]!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
        );
      });
      expect(usageApi.upsertSubscriptionPlan).not.toHaveBeenCalled();

      await act(async () => {
        inputs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(parentEsc).not.toHaveBeenCalled();
      expect(container.querySelector('.cc-sub-custom-editor')).toBeNull();

      // 5. Re-open and submit valid decimals via non-composing Enter
      await act(async () => {
        macTrigger.click();
      });
      const customOpt2 = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('自定义 5h / 周额度预算'),
      ) as HTMLButtonElement;
      await act(async () => {
        customOpt2.click();
      });
      const inputs2 = Array.from(
        container.querySelectorAll<HTMLInputElement>('.cc-sub-custom-editor input[type="number"]'),
      );
      await setInputVal(inputs2[0]!, '12.5');
      await setInputVal(inputs2[1]!, '199.5');
      await act(async () => {
        inputs2[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(usageApi.upsertSubscriptionPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          planId: 'custom',
          custom5hCostUsd: 12.5,
          customWeeklyCostUsd: 199.5,
        }),
      );
    } finally {
      window.removeEventListener('keydown', onWinKey);
      act(() => root.unmount());
    }
  });
});
