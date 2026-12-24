import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type DbHandle } from '../src/db/index.js';
import {
  hostEvents,
  hosts,
  modelChannels,
  projects,
  quotaStates,
  sessions,
  tasks,
  tokenUsageLedger,
} from '../src/db/schema.js';
import { UsageService } from '../src/usage/service.js';
import {
  compute5hBillingBlocks,
  SubscriptionQuotaService,
} from '../src/usage/subscriptionQuota.js';

describe('Subscription Quota v2 (Per-Host Isolation, Independent Pools, Window Alignment & Pure TPS)', () => {
  let dbHandle: DbHandle;
  let usageService: UsageService;
  let subService: SubscriptionQuotaService;

  const NOW_MS = Date.parse('2026-12-22T15:12:00.000Z');

  beforeEach(async () => {
    dbHandle = await createDb('pglite://memory');
    await dbHandle.ensureSchema();
    usageService = new UsageService(dbHandle.db);
    subService = new SubscriptionQuotaService(dbHandle.db, usageService);

    await dbHandle.db.insert(hosts).values([
      {
        id: 'h_win',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.22',
        tokenHash: 'hash_win',
        online: true,
        clisJson: [
          { kind: 'claude', installed: true, credentialPresent: true },
          { kind: 'codex', installed: true, credentialPresent: true },
          { kind: 'antigravity', installed: true, credentialPresent: true },
          { kind: 'droid', installed: true, credentialPresent: true },
        ],
      },
      {
        id: 'h_mac',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.22',
        tokenHash: 'hash_mac',
        online: true,
        clisJson: [
          { kind: 'claude', installed: true, credentialPresent: true },
          { kind: 'codex', installed: true, credentialPresent: true },
          { kind: 'antigravity', installed: true, credentialPresent: true },
          { kind: 'droid', installed: true, credentialPresent: true },
        ],
      },
    ]);

    await dbHandle.db.insert(projects).values([
      { id: 'p_win', hostId: 'h_win', name: 'WinRepo', repoPath: 'C:/repo' },
      { id: 'p_mac', hostId: 'h_mac', name: 'MacRepo', repoPath: '/repo' },
    ]);

    await dbHandle.db.insert(modelChannels).values([
      {
        id: 'ch_droid_qq',
        slug: 'droid-qq',
        name: 'Droid 订阅账号 qq',
        carrierHarness: 'droid',
        wireProtocol: 'factory_subscription',
        baseUrl: 'https://api.factory.ai',
        apiKeyEncrypted: 'enc',
        apiKeyMask: 'fk-***',
        enabled: true,
      },
    ]);

    await dbHandle.db.insert(tasks).values([
      {
        id: 't_win_agy',
        projectId: 'p_win',
        hostId: 'h_win',
        title: 'Win AGY Managed',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
        originKind: 'managed',
      },
      {
        id: 't_mac_ext',
        projectId: 'p_mac',
        hostId: 'h_mac',
        title: 'Mac AGY External Resumed Replay',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
        originKind: 'external_resumed',
      },
      {
        id: 't_win_codex',
        projectId: 'p_win',
        hostId: 'h_win',
        title: 'Win Codex',
        harness: 'codex',
        model: 'gpt-6.1-sol',
        originKind: 'managed',
      },
      {
        id: 't_win_droid',
        projectId: 'p_win',
        hostId: 'h_win',
        title: 'Win Droid Channel',
        harness: 'droid',
        channelId: 'ch_droid_qq',
        model: 'claude-opus-5-5',
        originKind: 'managed',
      },
    ]);

    await dbHandle.db.insert(sessions).values([
      {
        id: 's_win_agy',
        taskId: 't_win_agy',
        hostId: 'h_win',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
      },
      {
        id: 's_mac_ext',
        taskId: 't_mac_ext',
        hostId: 'h_mac',
        harness: 'antigravity',
        model: 'gemini-pro-orchestrator',
      },
      {
        id: 's_win_codex',
        taskId: 't_win_codex',
        hostId: 'h_win',
        harness: 'codex',
        model: 'gpt-6.1-sol',
      },
      {
        id: 's_win_droid',
        taskId: 't_win_droid',
        hostId: 'h_win',
        harness: 'droid',
        channelId: 'ch_droid_qq',
        model: 'claude-opus-5-5',
      },
    ]);
  });

  afterEach(async () => {
    await dbHandle.close();
  });

  it('computes ccusage floor-hour 5h blocks and reconciles host localUsage5h without double-counting', () => {
    const res = compute5hBillingBlocks(
      [
        {
          recordedAtMs: Date.parse('2026-12-22T02:10:00.000Z'), // expired block [02:00..07:00]
          uncachedInputTokens: 100_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 20_000,
          reasoningTokens: 0,
          totalTokens: 120_000,
          actualCostUsd: 0,
          equivalentCostUsd: 5.0,
          model: 'claude-opus-4-6',
        },
        {
          recordedAtMs: Date.parse('2026-12-22T12:25:00.000Z'), // active block [12:00..17:00]
          uncachedInputTokens: 50_000,
          cacheWriteTokens: 10_000,
          cacheReadTokens: 500_000,
          outputTokens: 40_000,
          reasoningTokens: 0,
          totalTokens: 600_000,
          actualCostUsd: 0,
          equivalentCostUsd: 1.56,
          model: 'claude-opus-4-6',
        },
      ],
      NOW_MS,
      {
        active: true,
        blockStartAt: '2026-12-22T12:00:00.000Z',
        resetAt: '2026-12-22T17:00:00.000Z',
        turns: 3,
        uncachedInputTokens: 150_000,
        cacheWriteTokens: 20_000,
        cacheReadTokens: 900_000,
        outputTokens: 120_000,
        totalTokens: 1_190_000,
        equivalentCostUsd: 4.5,
      },
    );

    expect(res.active).toBe(true);
    expect(res.blockStartAt).toBe('2026-12-22T12:00:00.000Z');
    expect(res.resetAt).toBe('2026-12-22T17:00:00.000Z');
    expect(res.metrics.equivalentCostUsd).toBe(4.5);
    expect(res.metrics.totalTokens).toBe(1_190_000);
  });

  it('isolates hosts & independent model pools, aligns official reset windows, eliminates phantom Claude/Codex cards, and strips external_resumed TPS spikes', async () => {
    await dbHandle.db.insert(tokenUsageLedger).values([
      // Windows Antigravity: Gemini pool active 5h turn (13:30Z inside [13:22:29Z..18:22:29Z])
      {
        id: 'tul_win_gem_5h',
        sourceKey: 'ev:win:gem5h',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'gemini-pro-orchestrator',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 10_000_000,
        outputTokens: 200_000,
        reasoningTokens: 0,
        totalTokens: 11_200_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0, // official blended Orchestrator rate: 2.4 + 1.2 + 2.4 = $6.00
        recordedAt: new Date('2026-12-22T13:30:00.000Z'),
      },
      // Windows Antigravity: Gemini 4 Neon (official $3/$0.15/$15: 3.0 + 0 + 3.0 = $6.00) vs Helium (official $1.50/$0.075/$7.50: 1.5 + 1.5 = $3.00)
      {
        id: 'tul_win_neon',
        sourceKey: 'ev:win:neon',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'gemini-4-neon',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 200_000,
        reasoningTokens: 0,
        totalTokens: 1_200_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0,
        recordedAt: new Date('2026-12-20T10:00:00.000Z'),
      },
      {
        id: 'tul_win_helium',
        sourceKey: 'ev:win:helium',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'gemini-helium-xhigh',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 200_000,
        reasoningTokens: 0,
        totalTokens: 1_200_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0,
        recordedAt: new Date('2026-12-21T05:00:00.000Z'),
      },
      // Windows Antigravity: legacy typo `gemini4-carbon` canonicalizes to `gemini-4-carbon` (official $4/$0.20/$20: 4.0 + 2.0 = $6.00)
      {
        id: 'tul_win_carb_legacy',
        sourceKey: 'ev:win:carb1',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'gemini4-carbon',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 1_100_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0,
        recordedAt: new Date('2026-12-21T06:00:00.000Z'),
      },
      // Windows Antigravity: Claude/GPT pool — ONE turn BEFORE weekly reset boundary (Dec 18 05:00Z < Dec 18 06:42:54Z)
      // and ONE turn AFTER boundary (Dec 18 09:00Z). Only the second belongs to current cycle!
      {
        id: 'tul_win_cg_old',
        sourceKey: 'ev:win:cg_old',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'claude-sonnet-5-5',
        uncachedInputTokens: 2_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 200_000,
        reasoningTokens: 0,
        totalTokens: 2_200_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0,
        recordedAt: new Date('2026-12-18T05:00:00.000Z'),
      },
      {
        id: 'tul_win_cg_cur',
        sourceKey: 'ev:win:cg_cur',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_agy',
        sessionId: 's_win_agy',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'claude-sonnet-5-5',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 1_100_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0, // 3.0 + 1.5 = $4.50
        recordedAt: new Date('2026-12-18T09:00:00.000Z'),
      },
      // Mac Antigravity: Gemini pool weekly usage (Dec 20, ZERO turns in active 5h -> externalUsageDetected = true!)
      {
        id: 'tul_mac_gem',
        sourceKey: 'ev:mac:gem',
        hostId: 'h_mac',
        projectId: 'p_mac',
        taskId: 't_mac_ext',
        sessionId: 's_mac_ext',
        harness: 'antigravity',
        billingKind: 'subscription',
        model: 'gemini-4-neon',
        uncachedInputTokens: 2_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 400_000,
        reasoningTokens: 0,
        totalTokens: 2_400_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0,
        recordedAt: new Date('2026-12-20T12:00:00.000Z'),
      },
      // Factory Droid channel: Standard pool (Opus) vs Core pool (DeepSeek)
      {
        id: 'tul_droid_std',
        sourceKey: 'ev:droid:std',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_droid',
        sessionId: 's_win_droid',
        harness: 'droid',
        channelId: 'ch_droid_qq',
        billingKind: 'subscription',
        model: 'claude-opus-5-5',
        uncachedInputTokens: 500_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 600_000,
        actualCostUsd: 0,
        equivalentCostUsd: 5.0,
        recordedAt: new Date('2026-12-19T12:00:00.000Z'),
      },
      {
        id: 'tul_droid_core',
        sourceKey: 'ev:droid:core',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_droid',
        sessionId: 's_win_droid',
        harness: 'droid',
        channelId: 'ch_droid_qq',
        billingKind: 'subscription',
        model: 'deepseek-v4.1-flash-1017',
        uncachedInputTokens: 10_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 2_000_000,
        reasoningTokens: 0,
        totalTokens: 12_000_000,
        actualCostUsd: 0,
        equivalentCostUsd: 4.9,
        recordedAt: new Date('2026-12-20T12:00:00.000Z'),
      },
      // Legacy pre-channel native Droid turn: must NOT spawn a ghost 3rd Droid card since factory_subscription channel exists!
      {
        id: 'tul_droid_legacy_native',
        sourceKey: 'ev:droid:legacy',
        hostId: 'h_win',
        projectId: 'p_win',
        taskId: 't_win_droid',
        sessionId: 's_win_droid',
        harness: 'droid',
        channelId: null,
        billingKind: 'subscription',
        model: 'deepseek-v4.1-flash-1017',
        uncachedInputTokens: 1_000_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 1_100_000,
        actualCostUsd: 0,
        equivalentCostUsd: 0.4,
        recordedAt: new Date('2026-12-18T12:00:00.000Z'),
      },
    ]);

    // Seed streaming events:
    // 1. Managed Windows Antigravity turn: 4s TTFT, 50 tok/s over 2s
    // 2. External resumed Mac Antigravity replay: 500 words in 0.8s (~625 tok/s) + 75s fake TTFT -> MUST be ignored!
    await dbHandle.db.insert(hostEvents).values([
      {
        id: 'he_win_u1',
        hostId: 'h_win',
        seq: 1,
        sessionId: 's_win_agy',
        taskId: 't_win_agy',
        eventType: 'message',
        payloadJson: { role: 'user', text: 'Plan refactor' },
        createdAt: new Date('2026-12-22T13:29:50.000Z'),
      },
      {
        id: 'he_win_a1',
        hostId: 'h_win',
        seq: 2,
        sessionId: 's_win_agy',
        taskId: 't_win_agy',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'hello' },
        createdAt: new Date('2026-12-22T13:29:54.000Z'),
      },
      {
        id: 'he_win_a2',
        hostId: 'h_win',
        seq: 3,
        sessionId: 's_win_agy',
        taskId: 't_win_agy',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: ' word'.repeat(100) },
        createdAt: new Date('2026-12-22T13:29:56.000Z'),
      },
      {
        id: 'he_mac_u1',
        hostId: 'h_mac',
        seq: 1,
        sessionId: 's_mac_ext',
        taskId: 't_mac_ext',
        eventType: 'message',
        payloadJson: { role: 'user', text: 'Imported prompt' },
        createdAt: new Date('2026-12-20T11:58:00.000Z'),
      },
      {
        id: 'he_mac_a1',
        hostId: 'h_mac',
        seq: 2,
        sessionId: 's_mac_ext',
        taskId: 't_mac_ext',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'start' },
        createdAt: new Date('2026-12-20T11:59:15.000Z'), // 75s fake TTFT
      },
      {
        id: 'he_mac_a2',
        hostId: 'h_mac',
        seq: 3,
        sessionId: 's_mac_ext',
        taskId: 't_mac_ext',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: ' burst'.repeat(500) },
        createdAt: new Date('2026-12-20T11:59:15.800Z'), // 625 tok/s fake spike
      },
    ]);

    // Seed production-matching quota_states across both hosts
    await dbHandle.db.insert(quotaStates).values([
      // Windows Antigravity dual pools
      {
        id: 'qs_win_agy_gem',
        hostId: 'h_win',
        harness: 'antigravity',
        modelKey: 'gemini-models',
        usedPercent: 87.7,
        status: 'warning',
        resetAt: new Date('2026-12-23T00:13:05.000Z'),
        source: 'active_rpc',
        detailJson: {
          groupName: 'Gemini Models',
          groupDescription:
            'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)',
          windowDurationMins: 300,
          primaryUsedPercent: 22.1,
          primaryResetAt: '2026-12-22T18:22:29.000Z',
          weeklyPercent: 87.7,
          weeklyResetAt: '2026-12-23T00:13:05.000Z',
          sampledAt: '2026-12-22T15:12:06.000Z',
        },
      },
      {
        id: 'qs_win_agy_cg',
        hostId: 'h_win',
        harness: 'antigravity',
        modelKey: 'claude-gpt-models',
        usedPercent: 73.4,
        status: 'normal',
        resetAt: new Date('2026-12-25T06:42:54.000Z'),
        source: 'active_rpc',
        detailJson: {
          groupName: 'Claude and GPT models',
          groupDescription: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          windowDurationMins: 300,
          primaryUsedPercent: 0,
          weeklyPercent: 73.4,
          weeklyResetAt: '2026-12-25T06:42:54.000Z',
          sampledAt: '2026-12-22T15:12:06.000Z',
        },
      },
      // Mac Antigravity dual pools (different account & different reset timers!)
      {
        id: 'qs_mac_agy_gem',
        hostId: 'h_mac',
        harness: 'antigravity',
        modelKey: 'gemini-models',
        usedPercent: 73.2,
        status: 'normal',
        resetAt: new Date('2026-12-23T11:57:22.000Z'),
        source: 'active_rpc',
        detailJson: {
          groupName: 'Gemini Models',
          windowDurationMins: 300,
          primaryUsedPercent: 16.8,
          primaryResetAt: '2026-12-22T16:47:43.000Z',
          weeklyPercent: 73.2,
          weeklyResetAt: '2026-12-23T11:57:22.000Z',
          sampledAt: '2026-12-22T15:12:16.000Z',
        },
      },
      {
        id: 'qs_mac_agy_cg',
        hostId: 'h_mac',
        harness: 'antigravity',
        modelKey: 'claude-gpt-models',
        usedPercent: 0,
        status: 'normal',
        resetAt: null,
        source: 'active_rpc',
        detailJson: {
          groupName: 'Claude and GPT models',
          windowDurationMins: 300,
          primaryUsedPercent: 0,
          weeklyPercent: 0,
          sampledAt: '2026-12-22T15:12:16.000Z',
        },
      },
      // Phantom Claude passive_stats row on Mac (9 months old) -> MUST be filtered out!
      {
        id: 'qs_mac_claude_ghost',
        hostId: 'h_mac',
        harness: 'claude',
        modelKey: 'opus',
        usedPercent: null,
        status: 'normal',
        resetAt: new Date('2026-12-22T16:00:00.000Z'),
        source: 'passive_stats',
        detailJson: {
          note: 'passive local stats-cache',
          lastComputedDate: '2026-03-22',
        },
      },
      // Phantom Codex provider_meta row on Mac -> MUST be filtered out!
      {
        id: 'qs_mac_codex_meta',
        hostId: 'h_mac',
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: null,
        status: 'unknown',
        resetAt: null,
        source: 'provider_meta',
        detailJson: {
          providerMode: 'custom',
          customProvider: { baseUrlHost: 'https://aihub.seasungame.com' },
        },
      },
      // Active Codex Pro Lite transcript telemetry on Windows (via gateway)
      {
        id: 'qs_win_codex',
        hostId: 'h_win',
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 34,
        status: 'normal',
        resetAt: new Date('2026-12-27T12:56:21.000Z'),
        source: 'local_transcript',
        detailJson: {
          planType: 'prolite',
          providerMode: 'custom',
          customProvider: { baseUrlHost: 'https://aihub.seasungame.com' },
          primaryUsedPercent: 34,
          primaryResetAt: '2026-12-27T12:56:21.000Z',
          windowDurationMins: 10080,
          sampledAt: '2026-12-22T13:19:44.000Z',
        },
      },
      // Factory Droid channel reported by BOTH hosts -> must deduplicate cleanly into 1 channel card!
      {
        id: 'qs_droid_ch_win',
        hostId: 'h_win',
        harness: 'droid',
        modelKey: 'channel:ch_droid_qq',
        usedPercent: 90,
        status: 'warning',
        resetAt: new Date('2026-12-23T00:07:49.000Z'),
        source: 'active_rpc',
        detailJson: {
          channelId: 'ch_droid_qq',
          factoryPools: {
            standard: {
              fiveHourUsedPct: 0,
              fiveHourResetAt: null,
              weeklyUsedPct: 90,
              weeklyResetAt: '2026-12-23T00:07:49.000Z',
              monthlyUsedPct: 25,
              monthlyResetAt: '2027-01-15T00:07:49.000Z',
            },
            core: {
              fiveHourUsedPct: 0,
              fiveHourResetAt: null,
              weeklyUsedPct: 52,
              weeklyResetAt: '2026-12-26T14:12:11.000Z',
              monthlyUsedPct: 22,
              monthlyResetAt: '2027-01-18T14:12:11.000Z',
            },
          },
          sampledAt: '2026-12-22T15:12:04.000Z',
        },
      },
      {
        id: 'qs_droid_ch_mac',
        hostId: 'h_mac',
        harness: 'droid',
        modelKey: 'channel:ch_droid_qq',
        usedPercent: 90,
        status: 'warning',
        resetAt: new Date('2026-12-23T00:07:49.000Z'),
        source: 'active_rpc',
        detailJson: {
          channelId: 'ch_droid_qq',
          factoryPools: {
            standard: {
              fiveHourUsedPct: 0,
              fiveHourResetAt: null,
              weeklyUsedPct: 90,
              weeklyResetAt: '2026-12-23T00:07:49.000Z',
              monthlyUsedPct: 25,
              monthlyResetAt: '2027-01-15T00:07:49.000Z',
            },
            core: {
              fiveHourUsedPct: 0,
              fiveHourResetAt: null,
              weeklyUsedPct: 52,
              weeklyResetAt: '2026-12-26T14:12:11.000Z',
              monthlyUsedPct: 22,
              monthlyResetAt: '2027-01-18T14:12:11.000Z',
            },
          },
          sampledAt: '2026-12-22T15:12:04.000Z',
        },
      },
    ]);

    const dash = await subService.getDashboard({ nowMs: NOW_MS });

    // 1. Zero phantom Claude cards and zero Mac Codex cards!
    expect(dash.items.filter((x) => x.harness === 'claude')).toHaveLength(0);
    expect(dash.items.filter((x) => x.harness === 'codex')).toHaveLength(1);
    expect(dash.items.filter((x) => x.harness === 'droid')).toHaveLength(1); // Only channel:ch_droid_qq, no ghost native droid

    // 2. Two independent Antigravity cards — one per host!
    const agyCards = dash.items.filter((x) => x.harness === 'antigravity');
    expect(agyCards).toHaveLength(2);
    const winAgy = agyCards.find((x) => x.hostId === 'h_win')!;
    const macAgy = agyCards.find((x) => x.hostId === 'h_mac')!;
    expect(winAgy.scopeKey).toBe('host:h_win::antigravity');
    expect(macAgy.scopeKey).toBe('host:h_mac::antigravity');
    // Honest unconfigured default — never falsely labels `telemetry_detected` Google AI Ultra!
    expect(winAgy.planId).toBe('agy_auto');
    expect(winAgy.planSource).toBe('unconfigured');
    expect(macAgy.planId).toBe('agy_auto');
    expect(macAgy.planSource).toBe('unconfigured');

    // 3. Two independent model pools on Windows Antigravity with strict model & window isolation!
    expect(winAgy.pools).toHaveLength(2);
    const winGemPool = winAgy.pools.find((p) => p.key === 'gemini-models')!;
    const winCgPool = winAgy.pools.find((p) => p.key === 'claude-gpt-models')!;

    expect(winGemPool.window5h.usedPercent).toBe(22.1);
    expect(winGemPool.window5h.metrics.turns).toBe(1); // aligned [13:22:29Z..18:22:29Z] caught 13:30Z Orchestrator turn
    expect(winGemPool.window5h.metrics.equivalentCostUsd).toBeCloseTo(6.0, 2);
    expect(winGemPool.windowWeekly.usedPercent).toBe(87.7);
    expect(winGemPool.models.map((m) => m.model)).toContain('gemini-4-carbon'); // canonicalized from gemini4-carbon
    expect(winGemPool.models.map((m) => m.model)).not.toContain('claude-sonnet-5-5');
    // Official ai.google.dev multi-model weights: Carbon ($4/$20) > Neon ($3/$15) > Helium ($1.50/$7.50)
    const carbonM = winGemPool.models.find((m) => m.model === 'gemini-4-carbon')!;
    const neonM = winGemPool.models.find((m) => m.model === 'gemini-4-neon')!;
    const heliumM = winGemPool.models.find((m) => m.model === 'gemini-helium-xhigh')!;
    expect(carbonM.equivalentCostUsd7d).toBeCloseTo(6.0, 2);
    expect(neonM.equivalentCostUsd7d).toBeCloseTo(6.0, 2);
    expect(heliumM.equivalentCostUsd7d).toBeCloseTo(3.0, 2);

    // Claude/GPT pool strictly aligns [Dec 18 06:42:54Z .. now], excluding the Dec 18 05:00Z turn!
    // Untouched 5h bucket (0% used, no primaryResetAt) must NOT leak the 3-day weekly resetAt!
    expect(winCgPool.window5h.usedPercent).toBe(0);
    expect(winCgPool.window5h.resetAt).toBeNull();
    expect(winCgPool.windowWeekly.usedPercent).toBe(73.4);
    expect(winCgPool.windowWeekly.metrics.turns).toBe(1);
    expect(winCgPool.windowWeekly.metrics.equivalentCostUsd).toBeCloseTo(4.5, 2);
    expect(winCgPool.models.map((m) => m.model)).toEqual(['claude-sonnet-5-5']);

    // 4. Mac Antigravity Gemini 5h has 16.8% official usage with 0 managed CC-AGENT turns -> externalUsageDetected = true!
    // And weekly window MUST detect partialCoverageDetected=true and NEVER invent a shrunken impliedBudgetUsd!
    const macGemPool = macAgy.pools.find((p) => p.key === 'gemini-models')!;
    expect(macGemPool.window5h.usedPercent).toBe(16.8);
    expect(macGemPool.window5h.externalUsageDetected).toBe(true);
    expect(macGemPool.window5h.budgetUsd).toBeNull();
    expect(macGemPool.windowWeekly.partialCoverageDetected).toBe(true);
    expect(macGemPool.windowWeekly.impliedBudgetUsd).toBeNull();

    // 5. External resumed Mac task MUST NOT pollute TPS/TTFT; managed Windows task measures ~50 tok/s & 4000ms TTFT!
    expect(macAgy.tpsAndLatency.avgDecodeTps).toBeNull();
    expect(macAgy.tpsAndLatency.peakDecodeTps).toBeNull();
    expect(winAgy.tpsAndLatency.avgDecodeTps!).toBeCloseTo(50.0, 0);
    expect(winAgy.tpsAndLatency.avgTtftMs).toBe(4000);

    // 6. Factory Droid channel splits Standard (Opus) vs Droid Core (DeepSeek) cleanly with Weekly + Monthly gauges
    const droidCard = dash.items.find((x) => x.channelId === 'ch_droid_qq')!;
    expect(droidCard.pools).toHaveLength(2);
    const stdPool = droidCard.pools.find((p) => p.key === 'standard')!;
    const corePool = droidCard.pools.find((p) => p.key === 'core')!;
    expect(stdPool.window5h.supported).toBe(false);
    expect(stdPool.windowWeekly.usedPercent).toBe(90);
    expect(stdPool.windowMonthly?.usedPercent).toBe(25);
    expect(stdPool.models.map((m) => m.model)).toEqual(['claude-opus-5-5']);
    expect(corePool.windowWeekly.usedPercent).toBe(52);
    expect(corePool.windowMonthly?.usedPercent).toBe(22);
    expect(corePool.models.map((m) => m.model)).toEqual(['deepseek-v4.1-flash-1017']);

    // 7. Codex on Windows shows detected Pro Lite + gateway note
    const winCodex = dash.items.find((x) => x.harness === 'codex')!;
    expect(winCodex.planId).toBe('codex_prolite');
    expect(winCodex.planSource).toBe('telemetry_detected');
    expect(winCodex.window5h.supported).toBe(false);
    expect(winCodex.providerNote).toContain('aihub.seasungame.com');

    // 8. Independent per-host plan configuration: Windows = AI Ultra, Mac = AI Pro!
    await subService.upsertPlanConfig({
      scopeKey: winAgy.scopeKey,
      hostId: 'h_win',
      harness: 'antigravity',
      planId: 'agy_ultra',
    });
    await subService.upsertPlanConfig({
      scopeKey: macAgy.scopeKey,
      hostId: 'h_mac',
      harness: 'antigravity',
      planId: 'agy_pro',
    });

    const dashAfter = await subService.getDashboard({ nowMs: NOW_MS });
    const winAgyAfter = dashAfter.items.find((x) => x.scopeKey === 'host:h_win::antigravity')!;
    const macAgyAfter = dashAfter.items.find((x) => x.scopeKey === 'host:h_mac::antigravity')!;
    expect(winAgyAfter.planId).toBe('agy_ultra');
    expect(winAgyAfter.planSource).toBe('user_configured');
    // Dual-track separation (CodexBar) + Per-Pool Plan USD Valuation:
    // Official `%` gauges expose `planReferenceUsd` & `estimatedRemainingUsd` locked to `%`
    // (deterministic 1x/5x/20x baseline: Gemini $500/$2000, Claude/GPT $50/$200), while `budgetUsd` stays null
    // unless `custom` budget mode is enabled, and `empiricalWindowCapacityUsd` stays null on partial coverage!
    const winGemUltra = winAgyAfter.pools.find((p) => p.key === 'gemini-models')!;
    const winCgUltra = winAgyAfter.pools.find((p) => p.key === 'claude-gpt-models')!;
    expect(winGemUltra.windowWeekly.hasExplicitBudgetCeiling).toBe(false);
    expect(winGemUltra.windowWeekly.budgetUsd).toBeNull();
    expect(winGemUltra.windowWeekly.impliedBudgetUsd).toBeNull();
    expect(winGemUltra.windowWeekly.source).toBe('official_telemetry');
    expect(winGemUltra.window5h.planReferenceUsd).toBe(500);
    expect(winGemUltra.windowWeekly.planReferenceUsd).toBe(2000);
    expect(winGemUltra.windowWeekly.estimatedRemainingUsd).toBeCloseTo(2000 * 0.123, 1);
    expect(winGemUltra.windowWeekly.empiricalWindowCapacityUsd).toBeNull();
    expect(winCgUltra.window5h.planReferenceUsd).toBe(50);
    expect(winCgUltra.windowWeekly.planReferenceUsd).toBe(200);
    expect(winCgUltra.windowWeekly.estimatedRemainingUsd).toBeCloseTo(200 * 0.266, 1);
    expect(winAgyAfter.valueTrack.plan5hCapacityUsd).toBe(550);
    expect(winAgyAfter.valueTrack.planWeeklyCapacityUsd).toBe(2200);
    expect(winAgyAfter.valueTrack.planMonthlyCapacityUsd).toBeCloseTo(2200 * (30 / 7), 1);
    expect(winAgyAfter.valueTrack.planWeeklyRemainingUsd).toBeCloseTo(2000 * 0.123 + 200 * 0.266, 1);
    expect(winAgyAfter.valueTrack.planCapacityMultiplier).toBeCloseTo(47.1, 1);
    expect(dashAfter.summary.totalPlanWeeklyCapacityUsd).toBeCloseTo(2200 + 110 + 450, 1);
    expect(winGemUltra.windowWeekly.elapsedPercent).toBeCloseTo(94.6, 0);
    expect(winGemUltra.windowWeekly.expectedRemainingPercent).toBeCloseTo(5.4, 0);
    expect(winGemUltra.windowWeekly.paceDeltaPercent).toBeCloseTo(6.9, 0);
    expect(winGemUltra.windowWeekly.paceStage).toBe('reserve');
    expect(winGemUltra.windowWeekly.willLastUntilReset).toBe(true);
    expect(winGemUltra.windowWeekly.dailyTargetPercent).toBe(12.3);
    expect(winGemUltra.bindingWindow).toBe('weekly');
    expect(winGemUltra.bindingNote).toContain('7天周额度仅余 12.3%');
    expect(winAgyAfter.valueTrack.monthlyPlanFeeUsd).toBe(200);
    expect(winAgyAfter.valueTrack.weeklyEquivalentUsd).toBeGreaterThan(20);
    expect(winAgyAfter.valueTrack.roiMultiplier).not.toBeNull();
    expect(macAgyAfter.planId).toBe('agy_pro');
    expect(macAgyAfter.planSource).toBe('user_configured');
    expect(dashAfter.summary.estimatedMonthlySubscriptionFeeUsd).toBe(200 + 20 + 100); // Ultra + Pro + Codex Pro Lite

    // Verify unconfigured Droid channel exposes honest empiricalLowerBoundUsd when >=20% used & >=$2 spent
    const droidStd = dashAfter.items
      .find((x) => x.channelId === 'ch_droid_qq')!
      .pools.find((p) => p.key === 'standard')!;
    expect(droidStd.windowWeekly.planReferenceUsd).toBeNull();
    expect(droidStd.windowWeekly.empiricalLowerBoundUsd).toBeCloseTo(5 / 0.9, 1);

    // 9. Explicit `custom` budget mode DOES enable `hasExplicitBudgetCeiling` and keeps custom USD cap
    await subService.upsertPlanConfig({
      scopeKey: winAgy.scopeKey,
      hostId: 'h_win',
      harness: 'antigravity',
      planId: 'custom',
      customWeeklyCostUsd: 500,
    });
    const dashCustom = await subService.getDashboard({ hostId: 'h_win', nowMs: NOW_MS });
    const winAgyCustom = dashCustom.items.find((x) => x.scopeKey === 'host:h_win::antigravity')!;
    const winGemCustom = winAgyCustom.pools.find((p) => p.key === 'gemini-models')!;
    expect(winGemCustom.windowWeekly.hasExplicitBudgetCeiling).toBe(true);
    expect(winGemCustom.windowWeekly.budgetUsd).toBe(500);
  });

  it('reconciles cc-host Antigravity Desktop App localAppUsage without double-counting resumed sessions', async () => {
    // Mark a resumed session on Mac so conv-resumed MUST be skipped while conv-desktop-only IS added
    await dbHandle.db.insert(sessions).values({
      id: 's_mac_resumed_brain',
      taskId: 't_mac_ext',
      hostId: 'h_mac',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      externalThreadId: 'conv-resumed',
    });

    await dbHandle.db.insert(tokenUsageLedger).values({
      id: 'tul_mac_managed_1',
      sourceKey: 'ev:mac:m1',
      hostId: 'h_mac',
      projectId: 'p_mac',
      taskId: 't_mac_ext',
      sessionId: 's_mac_resumed_brain',
      harness: 'antigravity',
      billingKind: 'subscription',
      model: 'gemini-4-neon',
      uncachedInputTokens: 10_000_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 100_000_000,
      outputTokens: 2_000_000,
      reasoningTokens: 0,
      totalTokens: 112_000_000,
      actualCostUsd: 0,
      equivalentCostUsd: 0, // official Neon: 30 + 15 + 30 = $75.00
      recordedAt: new Date('2026-12-20T12:00:00.000Z'),
    });

    await dbHandle.db.insert(quotaStates).values({
      id: 'qs_mac_agy_with_local_app',
      hostId: 'h_mac',
      harness: 'antigravity',
      modelKey: 'gemini-models',
      usedPercent: 80,
      status: 'warning',
      resetAt: new Date('2026-12-23T11:57:22.000Z'),
      source: 'active_rpc',
      detailJson: {
        groupName: 'Gemini Models',
        windowDurationMins: 300,
        primaryUsedPercent: 12,
        primaryResetAt: '2026-12-22T17:30:00.000Z',
        weeklyPercent: 80,
        weeklyResetAt: '2026-12-23T11:57:22.000Z',
        localAppUsageScanned: true,
        localAppUsage5h: {
          turns: 15,
          uncachedInputTokens: 2_000_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 30_000_000,
          outputTokens: 300_000,
          totalTokens: 32_300_000,
          equivalentCostUsd: 15.0,
          byConv: {
            'conv-desktop-only': {
              turns: 15,
              uncachedInputTokens: 2_000_000,
              cacheWriteTokens: 0,
              cacheReadTokens: 30_000_000,
              outputTokens: 300_000,
              totalTokens: 32_300_000,
              equivalentCostUsd: 15.0,
            },
          },
        },
        localAppUsage7d: {
          turns: 1200,
          uncachedInputTokens: 90_000_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 1_500_000_000,
          outputTokens: 10_000_000,
          totalTokens: 1_600_000_000,
          equivalentCostUsd: 1300.0,
          byConv: {
            'conv-resumed': {
              turns: 200,
              uncachedInputTokens: 10_000_000,
              cacheWriteTokens: 0,
              cacheReadTokens: 100_000_000,
              outputTokens: 2_000_000,
              totalTokens: 112_000_000,
              equivalentCostUsd: 75.0, // Already in CC-AGENT ledger -> MUST NOT double count!
            },
            'conv-desktop-only': {
              turns: 1000,
              uncachedInputTokens: 80_000_000,
              cacheWriteTokens: 0,
              cacheReadTokens: 1_400_000_000,
              outputTokens: 8_000_000,
              totalTokens: 1_488_000_000,
              equivalentCostUsd: 1225.0, // Pure Desktop App -> MUST be added!
            },
          },
          byModel: {
            'gemini-4-carbon': {
              turns: 400,
              outputTokens: 3_000_000,
              totalTokens: 450_000_000,
              equivalentCostUsd: 350.0,
            },
          },
        },
      },
    });

    await subService.upsertPlanConfig({
      scopeKey: 'host:h_mac::antigravity',
      hostId: 'h_mac',
      harness: 'antigravity',
      planId: 'agy_ultra',
    });

    const dash = await subService.getDashboard({ hostId: 'h_mac', nowMs: NOW_MS });
    const macAgy = dash.items.find((x) => x.scopeKey === 'host:h_mac::antigravity')!;
    const gem = macAgy.pools.find((p) => p.key === 'gemini-models')!;

    // 5h reconciled Desktop App usage -> no longer 0 turns / externalUsageDetected!
    expect(gem.window5h.externalUsageDetected).toBe(false);
    expect(gem.window5h.localExternalEquivalentCostUsd).toBe(15);
    expect(gem.window5h.metrics.turns).toBe(15);

    // 7d reconciled: $75 managed + $1,225 pure desktop = $1,300 (NOT $1,375!).
    // Official `%` gauge stays pure `%` + Time Pace (no fake `$` ceiling), while `valueTrack` reports full ROI!
    expect(gem.windowWeekly.managedEquivalentCostUsd).toBeCloseTo(75, 2);
    expect(gem.windowWeekly.localExternalEquivalentCostUsd).toBeCloseTo(1225, 2);
    expect(gem.windowWeekly.metrics.equivalentCostUsd).toBeCloseTo(1300, 2);
    expect(gem.windowWeekly.partialCoverageDetected).toBe(false);
    expect(gem.windowWeekly.hasExplicitBudgetCeiling).toBe(false);
    expect(gem.windowWeekly.budgetUsd).toBeNull();
    expect(gem.windowWeekly.impliedBudgetUsd).toBeNull();
    // Strictly separated `档位基准` vs `本轮实测`:
    // `planReferenceUsd` stays deterministically at the $2,000 Ultra baseline while clean full-coverage
    // local+managed spend ($1,300 at 80% = $1,625 >= 0.65 * $2,000) surfaces in `empiricalWindowCapacityUsd`!
    expect(gem.windowWeekly.planReferenceUsd).toBe(2000);
    expect(gem.windowWeekly.estimatedRemainingUsd).toBeCloseTo(400, 1);
    expect(gem.windowWeekly.empiricalWindowCapacityUsd).toBeCloseTo(1625, 1);
    expect(macAgy.valueTrack.weeklyManagedUsd).toBeCloseTo(75, 2);
    expect(macAgy.valueTrack.weeklyLocalExternalUsd).toBeCloseTo(1225, 2);
    expect(macAgy.valueTrack.weeklyEquivalentUsd).toBeCloseTo(1300, 2);
    expect(macAgy.valueTrack.coverageMode).toBe('full_local_and_managed');
    expect(macAgy.valueTrack.roiMultiplier).toBeCloseTo(27.9, 1);
    expect(gem.models.some((m) => m.model === 'gemini-4-carbon')).toBe(true);
  });

  it('reconciles cc-host Codex localAppUsage without double-counting resumed Codex sessions and computes Codex pace/dailyTarget', async () => {
    await dbHandle.db.insert(sessions).values({
      id: 's_win_codex_resumed',
      taskId: 't_win_codex',
      hostId: 'h_win',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      externalThreadId: 'codex-resumed-1',
    });

    await dbHandle.db.insert(tokenUsageLedger).values({
      id: 'tul_win_codex_managed',
      sourceKey: 'ev:win:codex1',
      hostId: 'h_win',
      projectId: 'p_win',
      taskId: 't_win_codex',
      sessionId: 's_win_codex_resumed',
      harness: 'codex',
      billingKind: 'subscription',
      model: 'gpt-6.2-sol',
      uncachedInputTokens: 2_000_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000_000,
      outputTokens: 500_000,
      reasoningTokens: 0,
      totalTokens: 12_500_000,
      actualCostUsd: 0,
      equivalentCostUsd: 12.5,
      recordedAt: new Date('2026-12-21T12:00:00.000Z'),
    });

    await dbHandle.db.insert(quotaStates).values({
      id: 'qs_win_codex_local_app',
      hostId: 'h_win',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 34,
      status: 'normal',
      resetAt: new Date('2026-12-27T12:56:21.000Z'),
      source: 'local_transcript',
      detailJson: {
        planType: 'prolite',
        providerMode: 'custom',
        customProvider: { baseUrlHost: 'https://aihub.seasungame.com' },
        primaryUsedPercent: 34,
        primaryResetAt: '2026-12-27T12:56:21.000Z',
        windowDurationMins: 10080,
        sampledAt: '2026-12-22T14:50:00.000Z',
        localAppUsageScanned: true,
        localAppUsage7d: {
          turns: 100,
          uncachedInputTokens: 6_000_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 40_000_000,
          outputTokens: 1_500_000,
          totalTokens: 47_500_000,
          equivalentCostUsd: 52.5,
          byConv: {
            'codex-resumed-1': {
              turns: 20,
              uncachedInputTokens: 2_000_000,
              cacheReadTokens: 10_000_000,
              outputTokens: 500_000,
              totalTokens: 12_500_000,
              equivalentCostUsd: 12.5, // Already in CC-AGENT ledger -> MUST NOT double count!
            },
            'codex-cli-only-2': {
              turns: 80,
              uncachedInputTokens: 4_000_000,
              cacheReadTokens: 30_000_000,
              outputTokens: 1_000_000,
              totalTokens: 35_000_000,
              equivalentCostUsd: 40.0,
            },
          },
          byModel: {
            'gpt-5-mini': {
              turns: 30,
              outputTokens: 300_000,
              totalTokens: 10_000_000,
              equivalentCostUsd: 10.0,
            },
          },
        },
      },
    });

    const dash = await subService.getDashboard({ hostId: 'h_win', nowMs: NOW_MS });
    const codexCard = dash.items.find((x) => x.harness === 'codex')!;
    expect(codexCard.planId).toBe('codex_prolite');
    expect(codexCard.windowWeekly.hasExplicitBudgetCeiling).toBe(false);
    expect(codexCard.windowWeekly.budgetUsd).toBeNull();
    // Dec 22 15:12Z -> Dec 27 12:56Z = 4.91 days left -> ceil = 5 days -> 66% / 5 = 13.2%/day
    expect(codexCard.windowWeekly.dailyTargetPercent).toBeCloseTo(13.2, 1);
    expect(codexCard.windowWeekly.paceStage).toBe('deficit'); // ~30% elapsed vs 34% used => -4% deficit
    expect(codexCard.valueTrack.weeklyManagedUsd).toBeCloseTo(12.5, 2);
    expect(codexCard.valueTrack.weeklyLocalExternalUsd).toBeCloseTo(40.0, 2);
    expect(codexCard.valueTrack.weeklyEquivalentUsd).toBeCloseTo(52.5, 2);
    expect(codexCard.valueTrack.coverageMode).toBe('full_local_and_managed');
    expect(codexCard.tpsAndLatency.byModel.some((m) => m.model === 'gpt-5-mini')).toBe(true);
  });
});
