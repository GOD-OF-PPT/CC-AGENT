import { describe, expect, it } from 'vitest';
import type { QuotaStateItem } from './api';
import {
  isOriginalExecutorQuotaRecovered,
  isTaskOnFallbackExecutor,
  resolveQuotaDisplay,
  selectHostQuotaOverviewRows,
  selectHostQuotasByHarness,
  selectModelAwareHarnessQuota,
} from './quotaDisplay';

describe('quotaDisplay unified remaining-quota presentation', () => {
  const nowMs = Date.parse('2026-12-09T05:00:00Z');

  it('converts Codex weekly 77% used (5d 11h reset) into 剩余 23% with 周配额 label', () => {
    const codexRow: QuotaStateItem = {
      id: 'qst_codex',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'gpt-6.2-sol',
      usedPercent: 77,
      status: 'normal',
      resetAt: '2026-12-14T16:03:23Z',
      source: 'active_push',
      detail: {
        window5hPercent: 77,
        window5hResetAt: '2026-12-14T16:03:23Z',
      },
      updatedAt: '2026-12-09T04:56:09Z',
    };

    const disp = resolveQuotaDisplay(codexRow, nowMs);
    expect(disp.usedPct).toBe(77);
    expect(disp.remainingPct).toBe(23);
    expect(disp.exhausted).toBe(false);
    expect(disp.warning).toBe(false);
    expect(disp.windowLabel).toBe('周配额');
    expect(disp.shortBadgeText).toBe('剩余 23%');
    expect(disp.barFillPct).toBe(23);
    expect(disp.resetText).toBe('5d 11h');
  });

  it('renders exhausted quota consistently as 已耗尽 with 0% remaining bar (never 100%)', () => {
    const exhaustedRow: QuotaStateItem = {
      id: 'qst_droid',
      hostId: 'h1',
      harness: 'droid',
      modelKey: 'claude-opus-5',
      usedPercent: 100,
      status: 'exhausted',
      resetAt: null,
      source: 'passive_event',
      detail: { error: 'HTTP 429 Too Many Requests' },
      updatedAt: '2026-12-09T03:10:34Z',
    };

    const disp = resolveQuotaDisplay(exhaustedRow, nowMs);
    expect(disp.usedPct).toBe(100);
    expect(disp.remainingPct).toBe(0);
    expect(disp.exhausted).toBe(true);
    expect(disp.windowLabel).toBe('配额');
    expect(disp.shortBadgeText).toBe('已耗尽');
    expect(disp.barFillPct).toBe(0);
  });

  it('detects 5h window accurately when windowDurationMins <= 360 or reset is within 5h', () => {
    const row5h: QuotaStateItem = {
      id: 'qst_5h',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'gpt-6.2-sol',
      usedPercent: 85,
      status: 'warning',
      resetAt: '2026-12-09T08:30:00Z',
      source: 'active_rpc',
      detail: { windowDurationMins: 300, window5hPercent: 85, window5hResetAt: '2026-12-09T08:30:00Z' },
      updatedAt: '2026-12-09T05:00:00Z',
    };
    const disp = resolveQuotaDisplay(row5h, nowMs);
    expect(disp.windowLabel).toBe('5h 配额');
    expect(disp.remainingPct).toBe(15);
    expect(disp.warning).toBe(true);
    expect(disp.shortBadgeText).toBe('剩余 15%');
  });

  it('deduplicates per harness for the active host and keeps most constrained entry', () => {
    const rows: QuotaStateItem[] = [
      {
        id: 'q1',
        hostId: 'h1',
        harness: 'codex',
        modelKey: 'gpt-6.2-sol',
        usedPercent: 30,
        status: 'normal',
        resetAt: null,
        source: 'active_rpc',
        updatedAt: '2026-12-09T05:00:00Z',
      },
      {
        id: 'q2',
        hostId: 'h1',
        harness: 'codex',
        modelKey: 'gpt-image',
        usedPercent: 90,
        status: 'warning',
        resetAt: null,
        source: 'passive_event',
        updatedAt: '2026-12-09T05:00:00Z',
      },
      {
        id: 'q3',
        hostId: 'h2',
        harness: 'claude',
        modelKey: 'opus',
        usedPercent: 100,
        status: 'exhausted',
        resetAt: null,
        source: 'passive_event',
        updatedAt: '2026-12-09T05:00:00Z',
      },
    ];
    const selected = selectHostQuotasByHarness(rows, 'h1', nowMs);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.quota.id).toBe('q2');
    expect(selected[0]!.remainingPct).toBe(10);
  });

  it('formats Codex Pro account quota cleanly without fake model key or duplicate weekly sub-row', () => {
    const proRow: QuotaStateItem = {
      id: 'qst_pro',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 81,
      status: 'warning',
      resetAt: '2026-12-14T16:03:23Z',
      source: 'local_transcript',
      detail: {
        planType: 'pro',
        windowDurationMins: 10080,
        primaryUsedPercent: 81,
        primaryResetAt: '2026-12-14T16:03:23Z',
        weeklyPercent: 81,
        sampledAt: '2026-12-09T08:10:56Z',
      },
      updatedAt: '2026-12-09T08:11:00Z',
    };

    const disp = resolveQuotaDisplay(proRow, nowMs);
    expect(disp.displayTargetLabel).toBe('ChatGPT Pro 账户');
    expect(disp.sourceLabel).toBe('本地会话实时同步');
    expect(disp.sampledAtIso).toBe('2026-12-09T08:10:56Z');
    expect(disp.windowLabel).toBe('周配额');
    expect(disp.remainingPct).toBe(19);
    expect(disp.warning).toBe(true);
    expect(disp.weeklyRemainingPct).toBeNull();
  });

  it('reflects the bottleneck window when 5h and weekly windows coexist', () => {
    const plusRow: QuotaStateItem = {
      id: 'qst_plus',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 100,
      status: 'exhausted',
      resetAt: '2026-12-09T08:00:00Z',
      source: 'active_rpc',
      detail: {
        planType: 'plus',
        windowDurationMins: 300,
        primaryUsedPercent: 20,
        primaryResetAt: '2026-12-09T08:00:00Z',
        weeklyPercent: 100,
        weeklyResetAt: '2026-12-14T16:00:00Z',
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };

    const disp = resolveQuotaDisplay(plusRow, nowMs);
    expect(disp.displayTargetLabel).toBe('ChatGPT Plus 账户');
    expect(disp.windowLabel).toBe('5h 配额');
    expect(disp.remainingPct).toBe(80);
    expect(disp.weeklyRemainingPct).toBe(0);
    expect(disp.effectiveRemainingPct).toBe(0);
    expect(disp.exhausted).toBe(true);
    expect(disp.shortBadgeText).toBe('已耗尽');
    expect(disp.barFillPct).toBe(0);
  });

  it('extracts Codex account email, workspace, subscription validity, reset cards, credits, and extra buckets into codexMeta', () => {
    const richCodex: QuotaStateItem = {
      id: 'qst_rich',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 8,
      status: 'normal',
      resetAt: '2026-12-18T05:33:26Z',
      source: 'local_transcript',
      detail: {
        planType: 'prolite',
        accountEmail: 'gordon@seasun.example',
        accountType: 'chatgpt',
        workspaceName: 'Seasun AI',
        subscriptionActiveStart: '2026-11-18T00:00:00Z',
        subscriptionActiveUntil: '2026-12-18T00:00:00Z',
        ordinaryUsageAllowed: true,
        accountMetaSampledAt: '2026-12-09T04:55:00Z',
        windowDurationMins: 10080,
        primaryUsedPercent: 8,
        primaryResetAt: '2026-12-18T05:33:26Z',
        credits: { hasCredits: true, unlimited: false, balance: '$24.50' },
        resetCredits: {
          availableCount: 2,
          credits: [
            {
              id: 'rc_1',
              title: 'Weekly Limit Reset Card',
              description: 'Resets weekly quota',
              status: 'available',
              resetType: 'codexRateLimits',
              grantedAt: '2026-12-01T00:00:00Z',
              expiresAt: '2026-12-31T00:00:00Z',
            },
          ],
        },
        extraBuckets: [
          {
            limitId: 'codex_spark',
            limitName: 'Codex Spark',
            primaryUsedPercent: 30,
            primaryWindowDurationMins: 300,
            primaryResetAt: '2026-12-09T08:00:00Z',
          },
        ],
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };

    const disp = resolveQuotaDisplay(richCodex, nowMs);
    expect(disp.displayTargetLabel).toBe('ChatGPT Pro Lite 账户');
    expect(disp.codexMeta?.accountEmail).toBe('gordon@seasun.example');
    expect(disp.codexMeta?.accountTypeLabel).toBe('ChatGPT 订阅登录');
    expect(disp.codexMeta?.workspaceName).toBe('Seasun AI');
    expect(disp.codexMeta?.resetCredits?.availableCount).toBe(2);
    expect(disp.codexMeta?.resetCredits?.credits[0]?.statusLabel).toBe('可用');
    expect(disp.codexMeta?.credits?.balance).toBe('$24.50');
    expect(disp.codexMeta?.extraBuckets).toHaveLength(1);
    expect(disp.codexMeta?.extraBuckets[0]?.primaryRemainingPct).toBe(70);
  });

  it('formats Antigravity independent Gemini and Claude/GPT quota pools without falsely marking harness exhausted', () => {
    const agyGeminiExhausted: QuotaStateItem = {
      id: 'qst_agy_gem',
      hostId: 'h1',
      harness: 'antigravity',
      modelKey: 'gemini-models',
      usedPercent: 100,
      status: 'exhausted',
      resetAt: '2026-12-10T11:00:00Z',
      source: 'active_rpc',
      detail: {
        groupName: 'Gemini Models',
        windowDurationMins: 300,
        primaryUsedPercent: 100,
        weeklyPercent: 100,
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };
    const agyClaudeHealthy: QuotaStateItem = {
      id: 'qst_agy_claude',
      hostId: 'h1',
      harness: 'antigravity',
      modelKey: 'claude-gpt-models',
      usedPercent: 12,
      status: 'normal',
      resetAt: '2026-12-16T11:00:00Z',
      source: 'active_rpc',
      detail: {
        groupName: 'Claude and GPT models',
        windowDurationMins: 300,
        primaryUsedPercent: 5,
        weeklyPercent: 12,
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };

    const dispGem = resolveQuotaDisplay(agyGeminiExhausted, nowMs);
    expect(dispGem.displayTargetLabel).toBe('Antigravity · Gemini 模型');
    expect(dispGem.exhausted).toBe(true);

    const dispClaude = resolveQuotaDisplay(agyClaudeHealthy, nowMs);
    expect(dispClaude.displayTargetLabel).toBe('Antigravity · Claude / GPT 模型');
    expect(dispClaude.effectiveRemainingPct).toBe(88);
    expect(dispClaude.exhausted).toBe(false);

    const selected = selectHostQuotasByHarness([agyGeminiExhausted, agyClaudeHealthy], 'h1', nowMs);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.quota.modelKey).toBe('claude-gpt-models');
    expect(selected[0]!.exhausted).toBe(false);
    expect(selected[0]!.shortBadgeText).toBe('剩余 88%');

    const overview = selectHostQuotaOverviewRows([agyGeminiExhausted, agyClaudeHealthy], 'h1', nowMs);
    expect(overview).toHaveLength(2);
    expect(overview[0]!.overviewLabel).toBe('agy · gemini');
    expect(overview[0]!.exhausted).toBe(true);
    expect(overview[1]!.overviewLabel).toBe('agy · claude');
    expect(overview[1]!.shortBadgeText).toBe('剩余 88%');
  });

  it('surfaces active Antigravity Gemini pool consumption/warnings instead of masking behind untouched 100% Claude/GPT pool', () => {
    const agyGeminiWarn: QuotaStateItem = {
      id: 'qst_agy_gem_warn',
      hostId: 'h1',
      harness: 'antigravity',
      modelKey: 'gemini-models',
      usedPercent: 89.6,
      status: 'warning',
      resetAt: '2026-12-09T07:25:27Z',
      source: 'active_rpc',
      detail: {
        groupName: 'Gemini Models',
        windowDurationMins: 300,
        primaryUsedPercent: 89.6,
        weeklyPercent: 23.7,
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };
    const agyClaudeFull: QuotaStateItem = {
      id: 'qst_agy_claude_full',
      hostId: 'h1',
      harness: 'antigravity',
      modelKey: 'claude-gpt-models',
      usedPercent: null,
      status: 'normal',
      resetAt: null,
      source: 'active_rpc',
      detail: {
        groupName: 'Claude and GPT models',
        windowDurationMins: 300,
        primaryUsedPercent: 0,
        weeklyPercent: 0,
      },
      updatedAt: '2026-12-09T05:00:00Z',
    };

    const selected = selectHostQuotasByHarness([agyClaudeFull, agyGeminiWarn], 'h1', nowMs);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.quota.modelKey).toBe('gemini-models');
    expect(selected[0]!.shortBadgeText).toBe('剩余 10%');
    expect(selected[0]!.warning).toBe(true);

    const forNeon = selectModelAwareHarnessQuota(
      [agyClaudeFull, agyGeminiWarn],
      'antigravity',
      'gemini-4-neon',
      'h1',
      nowMs,
    );
    expect(forNeon?.quota.modelKey).toBe('gemini-models');
    expect(forNeon?.shortBadgeText).toBe('剩余 10%');

    const forOpus = selectModelAwareHarnessQuota(
      [agyClaudeFull, agyGeminiWarn],
      'antigravity',
      'claude-opus-5-5',
      'h1',
      nowMs,
    );
    expect(forOpus?.quota.modelKey).toBe('claude-gpt-models');
    expect(forOpus?.shortBadgeText).toBe('剩余 100%');

    const overview = selectHostQuotaOverviewRows([agyClaudeFull, agyGeminiWarn], 'h1', nowMs);
    expect(overview.map((r) => [r.overviewLabel, r.shortBadgeText])).toEqual([
      ['agy · gemini', '剩余 10%'],
      ['agy · claude', '剩余 100%'],
    ]);
  });

  it('evaluates pool-isolated primary executor recovery across cross-harness, Factory dual-pool, and Antigravity dual-pool failovers', () => {
    const futureReset = '2026-12-09T10:00:00Z';
    const pastReset = '2026-12-09T04:00:00Z';
    const makePool = (used: number, exhausted: boolean, primaryResetAt: string | null) => ({
      fiveHourUsedPct: used,
      fiveHourResetAt: primaryResetAt,
      weeklyUsedPct: null,
      weeklyResetAt: null,
      monthlyUsedPct: null,
      monthlyResetAt: null,
      effectiveUsedPct: used,
      effectiveRemainingPct: Math.max(0, 100 - used),
      exhausted,
      warning: !exhausted && used >= 80,
      primaryResetAt,
    });
    const makeFactoryQuota = (
      status: QuotaStateItem['status'],
      standard: ReturnType<typeof makePool>,
      core: ReturnType<typeof makePool>,
    ): QuotaStateItem => ({
      id: 'qst_f1',
      hostId: 'h1',
      harness: 'droid',
      modelKey: 'channel:ch_f1',
      usedPercent: status === 'exhausted' ? 100 : 5,
      status,
      resetAt: null,
      source: 'active_rpc',
      detail: {
        wireProtocol: 'factory_subscription',
        factoryPools: { standard, core, sampledAt: '2026-12-09T04:58:00Z' },
      },
      updatedAt: '2026-12-09T04:58:00Z',
    });

    // 1. Same-harness dual-pool failover detection
    const droidTaskOnCore = {
      hostId: 'h1',
      harness: 'droid',
      channelId: 'ch_f1',
      model: 'deepseek-v4.1-flash-1017',
      originalHarness: 'droid',
      originalChannelId: 'ch_f1',
      originalModel: 'claude-opus-5-5',
    };
    expect(isTaskOnFallbackExecutor(droidTaskOnCore)).toBe(true);
    expect(isTaskOnFallbackExecutor({ ...droidTaskOnCore, model: 'claude-opus-5-5' })).toBe(false);

    // 2. Factory dual-pool: Standard still exhausted (future reset) while Core is 95% left -> NOT recovered
    const stdExhausted = makeFactoryQuota(
      'normal',
      makePool(100, true, futureReset),
      makePool(5, false, null),
    );
    expect(isOriginalExecutorQuotaRecovered(droidTaskOnCore, [stdExhausted], nowMs)).toBe(false);

    // 3. Factory dual-pool: Standard recovered (85% left) while Core exhausted (overall status='exhausted') -> recovered!
    const stdRecovered = makeFactoryQuota(
      'exhausted',
      makePool(15, false, null),
      makePool(100, true, futureReset),
    );
    expect(isOriginalExecutorQuotaRecovered(droidTaskOnCore, [stdRecovered], nowMs)).toBe(true);

    // 4. Factory dual-pool: Standard exhausted flag with past primaryResetAt -> recovered!
    const stdResetPassed = makeFactoryQuota(
      'normal',
      makePool(100, true, pastReset),
      makePool(5, false, null),
    );
    expect(isOriginalExecutorQuotaRecovered(droidTaskOnCore, [stdResetPassed], nowMs)).toBe(true);

    // 5. Antigravity dual-pool: gemini-models recovered while claude-gpt-models exhausted
    const agyQuotas: QuotaStateItem[] = [
      {
        id: 'qst_agy_g', hostId: 'h1', harness: 'antigravity', modelKey: 'gemini-models',
        usedPercent: 10, status: 'normal', resetAt: null, source: 'active_rpc',
        detail: { primaryUsedPercent: 10 }, updatedAt: '2026-12-09T04:58:00Z',
      },
      {
        id: 'qst_agy_c', hostId: 'h1', harness: 'antigravity', modelKey: 'claude-gpt-models',
        usedPercent: 100, status: 'exhausted', resetAt: futureReset, source: 'active_rpc',
        detail: { primaryUsedPercent: 100 }, updatedAt: '2026-12-09T04:58:00Z',
      },
    ];
    expect(
      isOriginalExecutorQuotaRecovered(
        {
          hostId: 'h1', harness: 'antigravity', channelId: null, model: 'claude-opus-5-5',
          originalHarness: 'antigravity', originalChannelId: null, originalModel: 'gemini-4-neon',
        },
        agyQuotas,
        nowMs,
      ),
    ).toBe(true);
    expect(
      isOriginalExecutorQuotaRecovered(
        {
          hostId: 'h1', harness: 'codex', channelId: null, model: 'gpt-6.2-sol',
          originalHarness: 'antigravity', originalChannelId: null, originalModel: 'claude-opus-5-5',
        },
        agyQuotas,
        nowMs,
      ),
    ).toBe(false);
  });
});
