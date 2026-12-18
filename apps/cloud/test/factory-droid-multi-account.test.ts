import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  formatFactoryDualPoolPreview,
  isDroidCoreModel,
  normalizeFactoryApiBaseUrl,
  parseFactoryBillingLimitsPayload,
} from '../src/channels/factorySubscription.js';
import { ModelChannelService } from '../src/channels/service.js';
import { ContextService } from '../src/context/service.js';
import { createDb } from '../src/db/index.js';
import { hosts, modelChannels, quotaStates, type HarnessThreadAnchor } from '../src/db/schema.js';
import { HostHub } from '../src/hosts/hub.js';
import { PushService } from '../src/push/service.js';
import {
  buildHarnessAnchorKey,
  lookupSharedDroidAnchor,
  SessionService,
} from '../src/sessions/service.js';
import { TaskService } from '../src/tasks/service.js';
import { WorkflowEngine } from '../src/workflows/engine.js';

describe('Factory Droid multi-account subscription helpers & dual-pool failover', () => {
  it('classifies Droid Core vs Standard models accurately', () => {
    expect(isDroidCoreModel('deepseek-v4.1-flash-1017')).toBe(true);
    expect(isDroidCoreModel('qwen3.8-max')).toBe(true);
    expect(isDroidCoreModel('kimi-k3')).toBe(true);
    expect(isDroidCoreModel('glm-5.3')).toBe(true);
    expect(isDroidCoreModel('minimax-m3.1-flash')).toBe(true);
    expect(isDroidCoreModel('claude-opus-5-5')).toBe(false);
    expect(isDroidCoreModel('claude-sonnet-5-5')).toBe(false);
    expect(isDroidCoreModel('gpt-6.2-sol')).toBe(false);
    expect(isDroidCoreModel('gemini-4-neon')).toBe(false);
    expect(normalizeFactoryApiBaseUrl('https://api.factory.ai/v1/')).toBe('https://api.factory.ai');
    expect(normalizeFactoryApiBaseUrl('')).toBe('https://api.factory.ai');
  });

  it('parses /api/billing/limits with Droid CLI active-window rules', () => {
    const nowMs = Date.parse('2026-12-18T10:00:00Z');
    const summary = parseFactoryBillingLimitsPayload(
      {
        limits: {
          standard: {
            // Expired 5h window should evaluate to 0% used (100% left)
            fiveHour: { usedPercent: 95, windowEnd: '2026-12-18T08:00:00Z' },
            weekly: { usedPercent: 7, windowEnd: '2026-12-22T10:00:00Z' },
            monthly: { usedPercent: 2, windowEnd: '2027-01-14T10:00:00Z' },
          },
          core: {
            fiveHour: { usedPercent: 0, windowEnd: '2026-12-18T15:00:00Z' },
            weekly: { usedPercent: 0, windowEnd: '2026-12-22T10:00:00Z' },
            monthly: { usedPercent: 0, windowEnd: '2027-01-14T10:00:00Z' },
          },
        },
        overagePreference: 'droidCore',
      },
      nowMs,
      { email: 'acc1@example.com' },
    );

    expect(summary.standard.fiveHourUsedPct).toBe(0);
    expect(summary.standard.fiveHourResetAt).toBeNull();
    expect(summary.standard.weeklyUsedPct).toBe(7);
    expect(summary.standard.effectiveUsedPct).toBe(7);
    expect(summary.standard.effectiveRemainingPct).toBe(93);
    expect(summary.standard.exhausted).toBe(false);
    expect(summary.core.effectiveRemainingPct).toBe(100);
    expect(summary.core.exhausted).toBe(false);
    expect(formatFactoryDualPoolPreview(summary)).toContain('[acc1@example.com]');
    expect(formatFactoryDualPoolPreview(summary)).toContain('Standard 剩余 93%');
    expect(formatFactoryDualPoolPreview(summary)).toContain('Droid Core 剩余 100%');
  });

  it('lookupSharedDroidAnchor picks the freshest watermark across native & factory_subscription accounts only', () => {
    const anchors: Record<string, HarnessThreadAnchor> = {
      'droid::native': {
        externalThreadId: 'thr_shared_1',
        lastSeenEventId: 'ev_10',
        lastSeenTimestamp: '2026-12-18T08:00:00Z',
        updatedAt: '2026-12-18T08:00:00Z',
        bridgedMcps: ['tuilan_recall'],
      },
      [buildHarnessAnchorKey('droid', 'ch_acc2')]: {
        externalThreadId: 'thr_shared_1',
        lastSeenEventId: 'ev_25',
        lastSeenTimestamp: '2026-12-18T09:00:00Z',
        updatedAt: '2026-12-18T09:00:00Z',
        bridgedMcps: ['tuilan_recall'],
      },
      // Non-factory BYOK channel should NOT be selected as shared subscription anchor
      [buildHarnessAnchorKey('droid', 'ch_byok')]: {
        externalThreadId: 'thr_byok_only',
        lastSeenEventId: 'ev_99',
        lastSeenTimestamp: '2026-12-18T11:00:00Z',
        updatedAt: '2026-12-18T11:00:00Z',
      },
    };
    const factorySubIds = new Set(['ch_acc1', 'ch_acc2']);
    const hit = lookupSharedDroidAnchor(anchors, 'ch_acc1', null, factorySubIds);
    expect(hit?.externalThreadId).toBe('thr_shared_1');
    expect(hit?.lastSeenEventId).toBe('ev_25');
    expect(hit?.bridgedMcps).toEqual(['tuilan_recall']);
  });

  it('routes Standard exhaustion to Account 2 first, then falls back to Droid Core when both Standard pools are exhausted', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      const hub = new HostHub(dbHandle.db);
      const push = new PushService(dbHandle.db);
      const taskService = new TaskService(dbHandle.db, hub);
      const sessionService = new SessionService(dbHandle.db, hub);
      const contextService = new ContextService(dbHandle.db, hub, taskService, sessionService);
      const channelService = new ModelChannelService(dbHandle.db, hub, 'test-secret-0123456789abcdef');
      const engine = new WorkflowEngine(dbHandle.db, hub, taskService, sessionService, contextService, push);
      engine.setChannelService(channelService);

      const hostId = 'hst_droid_multi';
      await dbHandle.db.insert(hosts).values({
        id: hostId,
        name: 'WIN-TEST',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.15',
        tokenHash: 'hash',
        online: false,
        clisJson: [
          { kind: 'droid', installed: true },
          { kind: 'codex', installed: false },
          { kind: 'claude', installed: false },
          { kind: 'antigravity', installed: false },
          { kind: 'dsh', installed: false },
        ],
      });

      const acc1 = await channelService.createChannel(
        {
          name: 'Droid 订阅账号 1',
          wireProtocol: 'factory_subscription',
          carrierHarness: 'droid',
          baseUrl: 'https://api.factory.ai',
          apiKey: '',
          sortOrder: 1,
        },
        { actor: 'tester' },
      );
      const acc2 = await channelService.createChannel(
        {
          name: 'Droid 订阅账号 2',
          wireProtocol: 'factory_subscription',
          carrierHarness: 'droid',
          baseUrl: 'https://api.factory.ai',
          apiKey: '',
          sortOrder: 2,
        },
        { actor: 'tester' },
      );

      // Verify auto-populated built-in Droid models & runtime config preserves factory_subscription
      expect(acc1.models.length).toBeGreaterThan(5);
      const rt = await channelService.resolveRuntimeConfig(acc1.id, 'claude-opus-5-5', 'claude');
      expect(rt.runtime.wireProtocol).toBe('factory_subscription');
      expect(rt.runtime.baseUrl).toBe('https://api.factory.ai');

      // Scenario 1: Account 1 Standard exhausted (Core still 100% left), Account 2 Standard 93% left
      await dbHandle.db.insert(quotaStates).values([
        {
          id: 'q_acc1',
          hostId,
          harness: 'droid',
          modelKey: `channel:${acc1.id}`,
          usedPercent: 100,
          status: 'warning',
          source: 'active_rpc',
          detailJson: {
            wireProtocol: 'factory_subscription',
            factoryPools: {
              standard: { effectiveUsedPct: 100, effectiveRemainingPct: 0, exhausted: true, warning: false },
              core: { effectiveUsedPct: 0, effectiveRemainingPct: 100, exhausted: false, warning: false },
              sampledAt: new Date().toISOString(),
            },
          },
        },
        {
          id: 'q_acc2',
          hostId,
          harness: 'droid',
          modelKey: `channel:${acc2.id}`,
          usedPercent: 7,
          status: 'normal',
          source: 'active_rpc',
          detailJson: {
            wireProtocol: 'factory_subscription',
            factoryPools: {
              standard: { effectiveUsedPct: 7, effectiveRemainingPct: 93, exhausted: false, warning: false },
              core: { effectiveUsedPct: 0, effectiveRemainingPct: 100, exhausted: false, warning: false },
              sampledAt: new Date().toISOString(),
            },
          },
        },
        {
          id: 'q_native_droid',
          hostId,
          harness: 'droid',
          modelKey: 'standard-models',
          usedPercent: 100,
          status: 'exhausted',
          source: 'active_rpc',
          detailJson: {},
        },
      ]);

      const pick1 = await engine.selectFallbackTarget(hostId, 'droid', 'claude-opus-5-5', acc1.id);
      expect(pick1).not.toBeNull();
      expect(pick1?.harness).toBe('droid');
      expect(pick1?.channelId).toBe(acc2.id);
      expect(pick1?.model).toBe('claude-opus-5-5');
      expect(pick1?.via).toContain('droid_account_rotation');

      // Scenario 2: Account 2 Standard also exhausted -> falls back to Droid Core (deepseek-v4.1-flash-1017)
      await dbHandle.db
        .update(quotaStates)
        .set({
          usedPercent: 100,
          status: 'warning',
          detailJson: {
            wireProtocol: 'factory_subscription',
            factoryPools: {
              standard: { effectiveUsedPct: 100, effectiveRemainingPct: 0, exhausted: true, warning: false },
              core: { effectiveUsedPct: 0, effectiveRemainingPct: 100, exhausted: false, warning: false },
              sampledAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(quotaStates.id, 'q_acc2'));

      const pick2 = await engine.selectFallbackTarget(hostId, 'droid', 'claude-opus-5-5', acc2.id);
      expect(pick2).not.toBeNull();
      expect(pick2?.harness).toBe('droid');
      expect(isDroidCoreModel(pick2?.model)).toBe(true);
      expect(pick2?.model).toBe('deepseek-v4.1-flash-1017');
      expect(pick2?.via).toContain('droid_core_pool');

      // Verify modelChannels rows persisted with factory_subscription
      const saved = await dbHandle.db.select().from(modelChannels);
      expect(saved.filter((c) => c.wireProtocol === 'factory_subscription')).toHaveLength(2);
    } finally {
      await dbHandle.close();
    }
  });
});
