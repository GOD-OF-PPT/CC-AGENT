import type { WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hosts, quotaStates } from '../src/db/schema.js';
import {
  codexRateLimitsToQuotaSnapshot,
  inspectTranscriptLiveState,
} from '../src/external/transcript.js';
import type { HostHub } from '../src/hosts/hub.js';
import type { PushService } from '../src/push/service.js';
import { mergeQuotaDetailWithStickyMeta, QuotaService } from '../src/quotas/routes.js';

describe('Codex quota account & reset-card metadata retention', () => {
  it('extracts credits and individual_limit from local Codex JSONL transcripts', () => {
    const raw = JSON.stringify({
      timestamp: '2026-12-11T00:10:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'prolite',
          primary: { used_percent: 8, window_minutes: 10080, resets_at: 1797572006 },
          secondary: null,
          credits: { has_credits: true, unlimited: false, balance: '$18.00' },
          individual_limit: { limit: '$100', used: '$20', remaining_percent: 80, resets_at: 1798000000 },
        },
      },
    });
    const state = inspectTranscriptLiveState('codex', raw);
    expect(state.codexRateLimits?.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      balance: '$18.00',
    });
    expect(state.codexRateLimits?.individualLimit).toMatchObject({
      limit: '$100',
      used: '$20',
      remainingPercent: 80,
    });
    const snap = codexRateLimitsToQuotaSnapshot(state.codexRateLimits!, 'local_transcript');
    expect((snap?.detail as Record<string, unknown>)?.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      balance: '$18.00',
    });
  });

  it('preserves accountEmail, workspaceName, subscriptionActiveUntil, and resetCredits when local_transcript updates after active_rpc', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_meta_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.6',
        tokenHash: 'hash',
        online: true,
      });

      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        setHostFrameHandler() {},
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
      } as unknown as HostHub;
      const fakePush = { async notifyOwner() {} } as unknown as PushService;
      const svc = new QuotaService(db, fakeHub, fakePush);

      // 1. Initial active_rpc snapshot with full account & reset-card metadata
      await svc.upsertQuota('host_meta_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 8,
        status: 'normal',
        resetAt: '2026-12-18T05:33:26.000Z',
        source: 'active_rpc',
        detail: {
          sampledAt: '2026-12-11T00:00:00.000Z',
          accountMetaSampledAt: '2026-12-11T00:00:00.000Z',
          planType: 'prolite',
          accountEmail: 'gordon@seasun.example',
          accountType: 'chatgpt',
          workspaceName: 'Seasun AI',
          subscriptionActiveUntil: '2027-01-11T00:00:00.000Z',
          ordinaryUsageAllowed: true,
          resetCredits: {
            availableCount: 2,
            credits: [
              { id: 'rc_1', title: 'Weekly Reset Card', status: 'available', resetType: 'codexRateLimits' },
            ],
          },
          credits: { hasCredits: true, unlimited: false, balance: '$15.00' },
        },
      });

      // 2. Subsequent fresher local_transcript snapshot (no email / no resetCredits)
      await svc.upsertQuota('host_meta_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 12,
        status: 'normal',
        resetAt: '2026-12-18T05:33:26.000Z',
        source: 'local_transcript',
        detail: {
          sampledAt: '2026-12-11T00:05:00.000Z',
          planType: 'prolite',
          primaryUsedPercent: 12,
          windowDurationMins: 10080,
        },
      });

      const [row] = await db.select().from(quotaStates).where(eq(quotaStates.hostId, 'host_meta_1'));
      expect(row?.usedPercent).toBe(12);
      expect(row?.source).toBe('local_transcript');
      const d = row?.detailJson as Record<string, unknown>;
      expect(d.accountEmail).toBe('gordon@seasun.example');
      expect(d.workspaceName).toBe('Seasun AI');
      expect(d.subscriptionActiveUntil).toBe('2027-01-11T00:00:00.000Z');
      expect((d.resetCredits as { availableCount: number }).availableCount).toBe(2);
      expect((d.credits as { balance: string }).balance).toBe('$15.00');

      // 3. Authoritative active_rpc after switching to a different account clears stale workspaceName/resetCredits
      const switched = mergeQuotaDetailWithStickyMeta(
        d,
        {
          sampledAt: '2026-12-11T00:10:00.000Z',
          accountEmail: 'other@example.com',
          planType: 'free',
          resetCredits: { availableCount: 0, credits: [] },
        },
        'active_rpc',
      );
      expect(switched.accountEmail).toBe('other@example.com');
      expect(switched.workspaceName).toBeUndefined();
      expect((switched.resetCredits as { availableCount: number }).availableCount).toBe(0);
    } finally {
      await dbHandle.close();
    }
  });

  it('blocks contradictory Free active_rpc from overwriting fresh paid prolite transcript and merges provider_meta safely', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_guard_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.7',
        tokenHash: 'hash',
        online: true,
      });

      const fakeHub = {
        setHostFrameHandler() {},
        broadcastToClients() {},
      } as unknown as HostHub;
      const fakePush = { async notifyOwner() {} } as unknown as PushService;
      const svc = new QuotaService(db, fakeHub, fakePush);

      const nowIso = new Date().toISOString();
      // 1. Fresh paid prolite snapshot from real Codex session transcript
      await svc.upsertQuota('host_guard_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 13,
        status: 'normal',
        resetAt: '2026-12-17T21:33:26.000Z',
        source: 'local_transcript',
        detail: {
          sampledAt: nowIso,
          planType: 'prolite',
          primaryUsedPercent: 13,
          windowDurationMins: 10080,
          credits: { hasCredits: false, unlimited: false, balance: '0' },
        },
      });

      // 2. Legacy cc-host sends unrelated Free active_rpc (0%, 30d window, no accountMetaSampledAt)
      await svc.upsertQuota('host_guard_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 0,
        status: 'normal',
        resetAt: '2027-01-10T00:00:00.000Z',
        source: 'active_rpc',
        detail: {
          sampledAt: nowIso,
          planType: 'free',
          primaryUsedPercent: 0,
          windowDurationMins: 43200,
        },
      });

      const [afterGuard] = await db.select().from(quotaStates).where(eq(quotaStates.hostId, 'host_guard_1'));
      expect(afterGuard?.usedPercent).toBe(13);
      expect(afterGuard?.source).toBe('local_transcript');
      const d1 = afterGuard?.detailJson as Record<string, unknown>;
      expect(d1.planType).toBe('prolite');
      expect(d1.windowDurationMins).toBe(10080);
      expect((d1.rpcMismatch as { ignoredPlanType: string }).ignoredPlanType).toBe('free');

      // 3. Upgraded cc-host sends `provider_meta` for custom gateway -> preserves prolite, clears rpcMismatch
      await svc.upsertQuota('host_guard_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        status: 'normal',
        source: 'provider_meta',
        detail: {
          providerMode: 'custom',
          accountMetaSampledAt: nowIso,
          customProvider: {
            id: 'custom',
            name: 'OpenAI',
            baseUrlHost: 'https://aihub.seasungame.com',
            wireApi: 'responses',
          },
          localChatgptAuth: {
            email: 'personal-free@example.com',
            planType: 'free',
            accountType: 'chatgpt',
          },
        },
      });

      const [afterMeta] = await db.select().from(quotaStates).where(eq(quotaStates.hostId, 'host_guard_1'));
      expect(afterMeta?.usedPercent).toBe(13);
      expect(afterMeta?.source).toBe('local_transcript');
      const d2 = afterMeta?.detailJson as Record<string, unknown>;
      expect(d2.planType).toBe('prolite');
      expect(d2.providerMode).toBe('custom');
      expect((d2.customProvider as { baseUrlHost: string }).baseUrlHost).toBe('https://aihub.seasungame.com');
      expect((d2.localChatgptAuth as { email: string }).email).toBe('personal-free@example.com');
      expect(d2.rpcMismatch).toBeUndefined();

      // 4. Subsequent fresher local_transcript preserves customProvider & localChatgptAuth sticky metadata
      const laterIso = new Date(Date.now() + 60_000).toISOString();
      await svc.upsertQuota('host_guard_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 15,
        status: 'normal',
        resetAt: '2026-12-17T21:33:26.000Z',
        source: 'local_transcript',
        detail: {
          sampledAt: laterIso,
          planType: 'prolite',
          primaryUsedPercent: 15,
          windowDurationMins: 10080,
        },
      });

      const [afterNextTurn] = await db.select().from(quotaStates).where(eq(quotaStates.hostId, 'host_guard_1'));
      expect(afterNextTurn?.usedPercent).toBe(15);
      const d3 = afterNextTurn?.detailJson as Record<string, unknown>;
      expect(d3.planType).toBe('prolite');
      expect((d3.customProvider as { id: string }).id).toBe('custom');
      expect((d3.localChatgptAuth as { email: string }).email).toBe('personal-free@example.com');
    } finally {
      await dbHandle.close();
    }
  });

  it('still accepts native Free active_rpc when host has no recent paid session', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_free_1',
        name: 'MacBook',
        os: 'darwin',
        arch: 'arm64',
        version: '0.3.8',
        tokenHash: 'hash',
        online: true,
      });
      const fakeHub = { setHostFrameHandler() {}, broadcastToClients() {} } as unknown as HostHub;
      const fakePush = { async notifyOwner() {} } as unknown as PushService;
      const svc = new QuotaService(db, fakeHub, fakePush);

      await svc.upsertQuota('host_free_1', {
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 0,
        status: 'normal',
        source: 'active_rpc',
        detail: {
          sampledAt: new Date().toISOString(),
          accountMetaSampledAt: new Date().toISOString(),
          providerMode: 'native',
          planType: 'free',
          accountEmail: 'free@example.com',
          windowDurationMins: 43200,
        },
      });

      const [row] = await db.select().from(quotaStates).where(eq(quotaStates.hostId, 'host_free_1'));
      expect((row?.detailJson as Record<string, unknown>)?.planType).toBe('free');
      expect((row?.detailJson as Record<string, unknown>)?.accountEmail).toBe('free@example.com');
    } finally {
      await dbHandle.close();
    }
  });
});
