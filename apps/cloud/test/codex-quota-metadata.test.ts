import { createWSFrame, type QuotaSnapshotItem, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateSwitchPreflight } from '../src/context/preflight.js';
import type { ContextService } from '../src/context/service.js';
import { createDb, type DbHandle } from '../src/db/index.js';
import { hosts, modelCatalogs, projects, quotaStates, tasks } from '../src/db/schema.js';
import {
  codexRateLimitsToQuotaSnapshot,
  inspectTranscriptLiveState,
} from '../src/external/transcript.js';
import type { HostFrameHandler, HostHub } from '../src/hosts/hub.js';
import type { PushService } from '../src/push/service.js';
import {
  isContradictoryFreeCodexRpc,
  mergeQuotaDetailWithStickyMeta,
  QuotaService,
} from '../src/quotas/routes.js';
import type { SessionService } from '../src/sessions/service.js';
import type { TaskService } from '../src/tasks/service.js';
import { WorkflowEngine } from '../src/workflows/engine.js';

function deferQueryAfter<T>(query: T, gate: Promise<unknown>): T {
  return new Proxy(query as object, {
    get(target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
          gate.then(() => Promise.resolve(target)).then(resolve, reject);
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => deferQueryAfter(value.apply(target, args), gate);
      }
      return value;
    },
  }) as T;
}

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
    const meta = JSON.stringify({ type: 'session_meta', payload: { model_provider: 'openai' } });
    const state = inspectTranscriptLiveState('codex', [meta, raw].join('\n'));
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

describe('Quota report admission and Codex Free RPC conflicts', () => {
  const hostId = 'paid-host';
  const now = Date.parse('2026-12-27T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const paid: QuotaSnapshotItem = {
    harness: 'codex',
    modelKey: 'codex-account',
    status: 'normal',
    usedPercent: 41,
    source: 'active_push',
    resetAt: new Date(now + day).toISOString(),
    detail: { planType: 'plus', sampledAt: new Date(now).toISOString(), windowDurationMins: 10080 },
  };
  const free: QuotaSnapshotItem = {
    ...paid,
    modelKey: 'gpt-6.2-sol',
    source: 'active_rpc',
    usedPercent: 7,
    resetAt: new Date(now + 2 * day).toISOString(),
    detail: { planType: 'free', accountMetaSampledAt: new Date(now).toISOString(), windowDurationMins: 10080 },
  };
  let handle: DbHandle;
  let receive: HostFrameHandler;
  const broadcasts: WSFrame[] = [];
  const notifyOwner = vi.fn(async () => {});
  const report = (item: QuotaSnapshotItem, id = hostId) =>
    receive(id, createWSFrame('quota.report', { items: [item] }));
  const row = async () => {
    const [saved] = await handle.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId));
    return saved;
  };

  beforeAll(async () => {
    handle = await createDb('pglite://memory');
    await handle.ensureSchema();
    await handle.db.insert(hosts).values([hostId, 'other-host'].map((id) => ({
      id, name: id, os: 'windows', arch: 'amd64', version: '0.4.14', tokenHash: 'hash', online: true,
    })));
    const hub = {
      setHostFrameHandler(handler: HostFrameHandler) { receive = handler; },
      broadcastToClients(frame: WSFrame) { broadcasts.push(frame); },
    } as unknown as HostHub;
    new QuotaService(handle.db, hub, { notifyOwner } as unknown as PushService);
  });

  beforeEach(async () => {
    await handle.db.delete(quotaStates);
    broadcasts.length = 0;
    notifyOwner.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => { await handle.close(); });

  const limited: QuotaSnapshotItem = {
    ...paid, status: 'exhausted', usedPercent: 100, source: 'passive_event', resetAt: undefined,
    detail: { reason: '429', sampledAt: new Date(now - day).toISOString() },
  };

  // Let a real report commit after the initial read, before the losing SQL statement executes.
  function raceReport(path: 'insert' | 'update', winner: QuotaSnapshotItem) {
    if (path === 'insert') {
      const insert = handle.db.insert.bind(handle.db);
      vi.spyOn(handle.db, 'insert').mockImplementationOnce((table) =>
        deferQueryAfter(insert(table), report(winner)));
    } else {
      const update = handle.db.update.bind(handle.db);
      vi.spyOn(handle.db, 'update').mockImplementationOnce((table) =>
        deferQueryAfter(update(table), report(winner)));
    }
  }

  it.each([
    ['insert', 'passive_stats', undefined],
    ['update', 'local_transcript_est', new Date(now + day).toISOString()],
    ['insert', 'local_transcript', new Date(now + day).toISOString()],
    ['update', 'local_transcript', undefined],
  ] as const)('rechecks %s conflicts for %s against a winning 429', async (path, source, resetAt) => {
    if (path === 'update') {
      await report({ ...paid, resetAt: undefined, detail: { sampledAt: new Date(now - 2000).toISOString() } });
    }
    broadcasts.length = 0;
    raceReport(path, { ...limited, resetAt });
    await report({
      ...paid, source, status: 'warning', usedPercent: 85,
      detail: { sampledAt: new Date(now - 1000).toISOString() },
    });
    expect(await row()).toMatchObject({
      status: 'exhausted', usedPercent: 100, source: 'passive_event', updatedAt: new Date(now),
      resetAt: resetAt ? new Date(resetAt) : null, detailJson: limited.detail,
    });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ urgent: true }));
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'quota.report', payload: { hostId, item: { ...limited, resetAt } },
    });
  });

  it.each(['insert', 'update'] as const)('rejects an obsolete transcript after a newer %s', async (path) => {
    if (path === 'update') await report(paid);
    broadcasts.length = 0;
    const newer = { ...paid, usedPercent: 60, detail: { sampledAt: new Date(now + 2000).toISOString() } };
    raceReport(path, newer);
    await report({
      ...paid, source: 'local_transcript', status: 'exhausted', usedPercent: 100,
      detail: { sampledAt: new Date(now + 1000).toISOString() },
    });
    expect(await row()).toMatchObject({ source: newer.source, usedPercent: 60, detailJson: newer.detail });
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].payload).toMatchObject({ hostId, item: newer });
  });

  it('rejects an undated transcript that loses an insert race against a newer snapshot', async () => {
    broadcasts.length = 0;
    const newer = { ...paid, usedPercent: 60, detail: { sampledAt: new Date(now + 2000).toISOString() } };
    raceReport('insert', newer);
    await report({ ...paid, source: 'local_transcript', status: 'exhausted', usedPercent: 100, detail: {} });
    expect(await row()).toMatchObject({ source: newer.source, usedPercent: 60, detailJson: newer.detail });
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].payload).toMatchObject({ hostId, item: newer });
  });

  it('anchors passive evidence to the event and prevents same-second status and usage regressions', async () => {
    await report(limited);
    const original = await row();
    for (const sampledAt of [undefined, 'invalid', new Date(now - 1).toISOString(), new Date(now + 999).toISOString()]) {
      await report({ ...paid, source: 'local_transcript', detail: { sampledAt } });
    }
    expect(await row()).toEqual(original);
    expect(broadcasts).toHaveLength(1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now + 1000);
    const fresh = { ...paid, source: 'local_transcript', detail: { sampledAt: new Date(now + 1000).toISOString() } };
    await report(fresh);
    await report({ ...fresh, usedPercent: 30 });
    await report({ ...fresh, status: 'warning', usedPercent: 90 });
    await report({ ...fresh, status: 'normal', usedPercent: 95 });
    expect(await row()).toMatchObject({ status: 'warning', usedPercent: 90, source: 'local_transcript' });
    expect(broadcasts).toHaveLength(3);
    expect(notifyOwner).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['claude-account', 'opus', 'passive_stats', 300_000],
    ['opus', 'claude-account', 'local_transcript_est', 600_000],
  ] as const)('protects the Claude %s sibling until cooldown expiry', async (modelKey, alias, source, duration) => {
    const resetAt = duration === 300_000 ? undefined : new Date(now + duration).toISOString();
    await report({ ...limited, harness: 'claude', modelKey, resetAt });
    const estimate: QuotaSnapshotItem = { harness: 'claude', modelKey: alias, status: 'normal', usedPercent: 12, source };
    vi.setSystemTime(now + duration - 1);
    await report(estimate);
    expect(await handle.db.select().from(quotaStates)).toEqual([
      expect.objectContaining({ modelKey, status: 'exhausted', updatedAt: new Date(now) }),
    ]);
    expect(broadcasts).toHaveLength(1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now + duration);
    await report(estimate);
    const rows = await handle.db.select().from(quotaStates);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'normal' && r.usedPercent === 12)).toBe(true);
    expect(broadcasts).toHaveLength(2);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it.each(['insert', 'update'] as const)('checks Claude sibling evidence during the %s itself', async (path) => {
    const opus: QuotaSnapshotItem = { harness: 'claude', modelKey: 'opus', status: 'normal', source: 'active_rpc' };
    if (path === 'update') await report(opus);
    broadcasts.length = 0;
    raceReport(path, { ...limited, harness: 'claude', modelKey: 'claude-account' });
    await report({ ...opus, source: 'passive_stats', usedPercent: 9 });
    const rows = await handle.db.select().from(quotaStates);
    expect(rows.find((r) => r.modelKey === 'claude-account')).toMatchObject({ status: 'exhausted' });
    expect(rows.find((r) => r.modelKey === 'opus')?.source).toBe(path === 'update' ? 'active_rpc' : undefined);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].payload).toMatchObject({ hostId, item: { modelKey: 'claude-account', status: 'exhausted' } });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it.each(['insert', 'update'] as const)('rechecks Claude sibling exhaustion during a %s estimate conflict', async (path) => {
    const opus: QuotaSnapshotItem = { harness: 'claude', modelKey: 'opus', status: 'normal', source: 'active_rpc' };
    const account: QuotaSnapshotItem = {
      harness: 'claude', modelKey: 'claude-account', status: 'normal', source: 'active_rpc',
    };
    if (path === 'update') await report(opus);
    await report(account);
    broadcasts.length = 0;
    notifyOwner.mockClear();
    raceReport(path, { ...limited, harness: 'claude', modelKey: 'claude-account' });
    await report({ ...opus, source: 'passive_stats', usedPercent: 9 });
    const rows = await handle.db.select().from(quotaStates);
    const opusRow = rows.find((r) => r.modelKey === 'opus');
    if (path === 'update') {
      expect(opusRow).toMatchObject({ status: 'normal', source: 'active_rpc' });
    } else {
      expect(opusRow).toBeUndefined();
    }
    expect(rows.find((r) => r.modelKey === 'claude-account')).toMatchObject({
      status: 'exhausted', source: 'passive_event', usedPercent: 100, updatedAt: new Date(now),
    });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ urgent: true }));
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'quota.report', payload: { hostId, item: { modelKey: 'claude-account', status: 'exhausted', usedPercent: 100 } },
    });
  });

  it.each([
    ['expired', -1000, 300_000],
    ['future', 600_000, 600_000],
  ] as const)('rechecks a bare Claude 429 racing an opus estimate with an %s prior reset', async (_, offset, duration) => {
    const account: QuotaSnapshotItem = {
      harness: 'claude', modelKey: 'claude-account', source: 'active_rpc', status: 'normal',
      resetAt: new Date(now + offset).toISOString(),
    };
    const estimate: QuotaSnapshotItem = {
      harness: 'claude', modelKey: 'opus', source: 'passive_stats', status: 'normal', usedPercent: 9,
    };
    await report(account);
    broadcasts.length = 0;
    raceReport('insert', { ...limited, harness: 'claude', modelKey: account.modelKey });
    await report(estimate);
    const saved = await row();
    expect(saved).toMatchObject({
      modelKey: account.modelKey, source: 'passive_event', status: 'exhausted', usedPercent: 100,
      resetAt: offset > 0 ? new Date(now + offset) : null, updatedAt: new Date(now),
    });
    vi.setSystemTime(now + duration - 1);
    const insert = vi.spyOn(handle.db, 'insert').mockClear();
    const update = vi.spyOn(handle.db, 'update');
    await report({ ...estimate, modelKey: account.modelKey, source: 'local_transcript_est' });
    await report(estimate);
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(await handle.db.select().from(quotaStates)).toEqual([saved]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ urgent: true }));
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'quota.report', payload: { hostId, item: { modelKey: account.modelKey, status: 'exhausted', usedPercent: 100 } },
    });

    vi.setSystemTime(now + duration);
    await report(estimate);
    const rows = await handle.db.select().from(quotaStates);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'normal' && r.usedPercent === 9)).toBe(true);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toMatchObject({ type: 'quota.report', payload: { hostId, item: estimate } });
  });

  it('uses the retry clock at the exact reset and emits only committed transitions', async () => {
    const resetAt = new Date(now + 1000).toISOString();
    const insert = handle.db.insert.bind(handle.db);
    vi.spyOn(handle.db, 'insert').mockImplementationOnce((table) => {
      const winner = Promise.resolve(report({ ...limited, resetAt })).then(() => vi.setSystemTime(now + 1000));
      return deferQueryAfter(insert(table), winner);
    });
    await report({ ...paid, source: 'passive_stats' });
    expect(await row()).toMatchObject({ status: 'normal', source: 'passive_stats', updatedAt: new Date(now + 1000) });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(broadcasts.map((frame) => frame.payload)).toMatchObject([
      { item: { status: 'exhausted' } }, { item: { status: 'normal', source: 'passive_stats' } },
    ]);
  });

  it('keeps the paid transcript repair exception and rejects undated overwrites of the repaired row', async () => {
    await report(free);
    const repair = {
      ...paid, source: 'local_transcript',
      detail: { planType: 'plus', sampledAt: new Date(now - 60_000).toISOString() },
    };
    await report(repair);
    const saved = await row();
    expect(saved).toMatchObject({ source: 'local_transcript', usedPercent: 41, detailJson: repair.detail });
    await report({ ...repair, usedPercent: 0, detail: {} });
    expect(await row()).toEqual(saved);
    expect(broadcasts).toHaveLength(2);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it('isolates Claude aliases by host, harness and channel, and accepts an authoritative recovery', async () => {
    await report({ ...limited, harness: 'claude', modelKey: 'claude-account' });
    const estimate: QuotaSnapshotItem = { harness: 'claude', modelKey: 'opus', status: 'normal', source: 'passive_stats' };
    await report(estimate, 'other-host');
    await report({ ...estimate, modelKey: 'channel:relay' });
    await report({ ...estimate, harness: 'antigravity' });
    expect(await handle.db.select().from(quotaStates)).toHaveLength(4);
    const beforeRecovery = await handle.db.select().from(quotaStates);
    expect(beforeRecovery.find((r) => r.hostId === hostId && r.modelKey === 'claude-account'))
      .toMatchObject({ status: 'exhausted' });
    await report({ ...estimate, source: 'active_rpc' });
    const rows = await handle.db.select().from(quotaStates);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.status === 'normal')).toBe(true);
    expect(broadcasts).toHaveLength(5);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it.each(['local_transcript', 'active_push'])('protects %s for 24 hours without extending evidence on repeated Free reports', async (source) => {
    await report({ ...paid, source });
    const original = await row();
    vi.setSystemTime(now + day);
    await report(free);
    await report(free);
    const kept = await row();
    expect(kept).toEqual({
      ...original,
      detailJson: { ...original.detailJson, rpcMismatch: expect.objectContaining({ ignoredUsedPercent: 7 }) },
    });
    for (const frame of broadcasts.slice(1)) {
      expect(frame.payload).toEqual({ hostId, item: { ...paid, source, detail: kept.detailJson } });
    }
    vi.setSystemTime(now + day + 1);
    await report(free);
    expect(await row()).toMatchObject({ usedPercent: 7, source: 'active_rpc', detailJson: { planType: 'free' } });
  });

  it('uses the original updatedAt when no sampledAt exists and retains custom provider protection after reset', async () => {
    await report(paid);
    await handle.db.update(quotaStates).set({ detailJson: { planType: 'plus' } });
    vi.setSystemTime(now + day - 1);
    await report(free);
    expect((await row()).updatedAt).toEqual(new Date(now));
    vi.setSystemTime(now + day + 1);
    await report(free);
    expect((await row()).detailJson.planType).toBe('free');

    await report({
      ...paid, status: 'exhausted', usedPercent: 100, source: 'active_rpc',
      detail: { planType: 'plus', providerMode: 'custom' },
    });
    await report(free);
    expect(await row()).toMatchObject({ status: 'exhausted', detailJson: { providerMode: 'custom' } });
  });

  it.each(['passive_event', 'active_push'])('allows a non-custom exhausted %s row to recover at the reset instant', async (source) => {
    const resetAt = new Date(now + 1000).toISOString();
    await report({ ...paid, status: 'exhausted', source, usedPercent: 100, resetAt });
    vi.setSystemTime(now + 999);
    await report(free);
    expect(await row()).toMatchObject({ status: 'exhausted', usedPercent: 100, resetAt: new Date(resetAt) });
    vi.setSystemTime(now + 1000);
    await report(free);
    expect(await row()).toMatchObject({ status: 'normal', usedPercent: 7, detailJson: { planType: 'free' } });
  });

  it('keeps an exhausted paid row without resetAt until a paid update, isolating hosts and channels', async () => {
    await report({ ...paid, status: 'exhausted', usedPercent: 100, source: 'passive_event', resetAt: undefined });
    vi.setSystemTime(now + 2 * day);
    await report(free);
    expect(await row()).toMatchObject({ status: 'exhausted', resetAt: null, detailJson: { planType: 'plus' } });
    await report({ ...paid, source: 'active_rpc', usedPercent: 3 });
    expect(await row()).toMatchObject({ status: 'normal', usedPercent: 3, detailJson: { planType: 'plus' } });
    expect((await row()).detailJson).toEqual(paid.detail);
    await report({ ...paid, modelKey: 'channel:relay' });
    await report({ ...free, modelKey: 'channel:relay' });
    await report(free, 'other-host');
    const rows = await handle.db.select().from(quotaStates);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ hostId, modelKey: 'codex-account', usedPercent: 3 }),
      expect.objectContaining({ hostId, modelKey: 'channel:relay', usedPercent: 7 }),
      expect.objectContaining({ hostId: 'other-host', modelKey: 'codex-account', usedPercent: 7 }),
    ]));
  });

  it('rechecks a 429 committed between the Free read and write, and only broadcasts the saved state', async () => {
    await report({ ...paid, source: 'active_rpc' });
    const original = await row();
    const exhausted = {
      status: 'exhausted', source: 'passive_event', usedPercent: 100,
      detailJson: { ...original.detailJson, reason: 'HTTP 429' },
    };
    const update = handle.db.update.bind(handle.db);
    let concurrentWrite: Promise<unknown> | undefined;
    vi.spyOn(handle.db, 'update').mockImplementationOnce((table) => {
      concurrentWrite = update(quotaStates).set(exhausted).where(eq(quotaStates.id, original.id)).execute();
      return update(table);
    });
    await report(free);
    await concurrentWrite;
    const saved = await row();
    expect(saved).toMatchObject({ ...exhausted, updatedAt: original.updatedAt });
    expect(saved.detailJson.rpcMismatch).toMatchObject({ ignoredPlanType: 'free' });
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1].payload).toMatchObject({
      hostId, item: { status: 'exhausted', usedPercent: 100, source: 'passive_event', detail: saved.detailJson },
    });
  });

  it('does not broadcast failed writes and retries on the next report without extending a bare 429', async () => {
    await report({ ...paid, status: 'exhausted', source: 'passive_event', detail: { reason: '429' } });
    vi.spyOn(handle.db, 'update').mockImplementationOnce(() => { throw new Error('write failed'); });
    await expect(report(free)).rejects.toThrow('write failed');
    expect(broadcasts).toHaveLength(1);
    expect((await row()).status).toBe('exhausted');
    await report(free);
    expect(await row()).toMatchObject({ status: 'normal', detailJson: { planType: 'free' } });
    expect(broadcasts).toHaveLength(2);
  });

  it('propagates a failed insert without broadcasting', async () => {
    vi.spyOn(handle.db, 'insert').mockImplementationOnce(() => { throw new Error('insert failed'); });
    await expect(report(paid)).rejects.toThrow('insert failed');
    expect(await row()).toBeUndefined();
    expect(broadcasts).toHaveLength(0);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it('does not broadcast a failed guarded write and enforces the guard again on retry', async () => {
    const resetAt = new Date(now + day).toISOString();
    await report({ ...paid, status: 'exhausted', source: 'passive_event', usedPercent: 100, resetAt });
    const original = await row();
    vi.spyOn(handle.db, 'update').mockImplementationOnce(() => { throw new Error('guarded write failed'); });
    await expect(report(free)).rejects.toThrow('guarded write failed');
    expect(broadcasts).toHaveLength(1);
    expect(await row()).toEqual(original);

    vi.setSystemTime(now + day - 1);
    await report(free);
    const kept = await row();
    expect(kept).toMatchObject({
      status: 'exhausted',
      source: 'passive_event',
      usedPercent: 100,
      resetAt: new Date(resetAt),
      detailJson: { planType: 'plus', rpcMismatch: { ignoredPlanType: 'free', ignoredUsedPercent: 7 } },
    });
    expect(kept.updatedAt).toEqual(original.updatedAt);
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1].payload).toEqual({
      hostId,
      item: {
        harness: 'codex',
        modelKey: 'codex-account',
        status: 'exhausted',
        usedPercent: 100,
        resetAt,
        source: 'passive_event',
        detail: kept.detailJson,
      },
    });
  });

  it('keeps exhausted paid evidence across a service restart and judges the first reconnect Free report', async () => {
    const resetAt = new Date(now + day).toISOString();
    await report({ ...paid, status: 'exhausted', source: 'passive_event', usedPercent: 100, resetAt });
    const reconnectedBroadcasts: WSFrame[] = [];
    let reconnectReceive: HostFrameHandler = () => {};
    const reconnectedHub = {
      setHostFrameHandler(handler: HostFrameHandler) { reconnectReceive = handler; },
      broadcastToClients(frame: WSFrame) { reconnectedBroadcasts.push(frame); },
    } as unknown as HostHub;
    new QuotaService(handle.db, reconnectedHub, { async notifyOwner() {} } as unknown as PushService);

    vi.setSystemTime(now + day - 1);
    await reconnectReceive(hostId, createWSFrame('quota.report', { items: [free] }));
    const kept = await row();
    expect(kept).toMatchObject({
      status: 'exhausted',
      source: 'passive_event',
      usedPercent: 100,
      resetAt: new Date(resetAt),
      detailJson: { planType: 'plus', rpcMismatch: { ignoredPlanType: 'free' } },
    });
    expect(reconnectedBroadcasts).toHaveLength(1);
    expect(reconnectedBroadcasts[0].payload).toMatchObject({
      hostId,
      item: { status: 'exhausted', source: 'passive_event', usedPercent: 100, resetAt, detail: kept.detailJson },
    });

    vi.setSystemTime(now + day);
    await reconnectReceive(hostId, createWSFrame('quota.report', { items: [free] }));
    expect(await row()).toMatchObject({ status: 'normal', usedPercent: 7, detailJson: { planType: 'free' } });
  });

  it('rechecks a fresh paid update committed during a Free write and preserves both', async () => {
    await report(paid);
    const original = await row();
    const concurrentPaid = {
      status: 'normal',
      source: 'active_push',
      usedPercent: 55,
      resetAt: new Date(now + day),
      detailJson: { ...(paid.detail as Record<string, unknown>), primaryUsedPercent: 55 },
      updatedAt: new Date(now + 5),
    };
    const update = handle.db.update.bind(handle.db);
    let concurrentWrite: Promise<unknown> | undefined;
    vi.spyOn(handle.db, 'update').mockImplementationOnce((table) => {
      concurrentWrite = update(quotaStates).set(concurrentPaid).where(eq(quotaStates.id, original.id)).execute();
      return update(table);
    });
    await report(free);
    await concurrentWrite;
    const saved = await row();
    expect(saved).toMatchObject({
      status: 'normal',
      source: 'active_push',
      usedPercent: 55,
      updatedAt: concurrentPaid.updatedAt,
      detailJson: {
        ...(paid.detail as Record<string, unknown>),
        primaryUsedPercent: 55,
        rpcMismatch: { ignoredPlanType: 'free' },
      },
    });
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1].payload).toMatchObject({
      hostId,
      item: { status: 'normal', source: 'active_push', usedPercent: 55, detail: saved.detailJson },
    });
  });

  it('re-reads and merges whitelist provider_meta when a paid first report wins the insert race', async () => {
    const paidSampledAt = new Date(now - 60_000).toISOString();
    const paidSnapshot: QuotaSnapshotItem = {
      ...paid,
      detail: { ...(paid.detail as Record<string, unknown>), sampledAt: paidSampledAt },
    };
    const providerMeta: QuotaSnapshotItem = {
      harness: 'codex',
      modelKey: 'codex-account',
      status: 'normal',
      source: 'provider_meta',
      detail: {
        providerMode: 'custom',
        accountMetaSampledAt: new Date(now).toISOString(),
        sampledAt: new Date(now + 60_000).toISOString(),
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
    };
    const originalInsert = handle.db.insert.bind(handle.db);
    let paidReport: Promise<void> | undefined;
    vi.spyOn(handle.db, 'insert').mockImplementation(((table: Parameters<typeof handle.db.insert>[0]) => {
      const realInsert = originalInsert(table);
      if (!paidReport && table === quotaStates) {
        paidReport = report(paidSnapshot);
        return deferQueryAfter(realInsert, paidReport);
      }
      return realInsert;
    }) as typeof handle.db.insert);

    await report(providerMeta);
    expect(paidReport).toBeDefined();
    await paidReport;

    const saved = await row();
    expect(saved).toMatchObject({
      status: 'normal',
      source: 'active_push',
      usedPercent: 41,
      resetAt: new Date(now + day),
      detailJson: {
        planType: 'plus',
        sampledAt: paidSampledAt,
        providerMode: 'custom',
        accountMetaSampledAt: new Date(now).toISOString(),
        customProvider: expect.objectContaining({
          id: 'custom',
          baseUrlHost: 'https://aihub.seasungame.com',
        }),
        localChatgptAuth: expect.objectContaining({ email: 'personal-free@example.com' }),
      },
    });
    expect(saved?.detailJson.rpcMismatch).toBeUndefined();
  });

  it('preserves provider_meta when a paid first report conflicts with an earlier provider_meta insert', async () => {
    const paidSampledAt = new Date(now - 60_000).toISOString();
    const paidSnapshot: QuotaSnapshotItem = {
      ...paid,
      detail: { ...(paid.detail as Record<string, unknown>), sampledAt: paidSampledAt },
    };
    const providerMeta: QuotaSnapshotItem = {
      harness: 'codex',
      modelKey: 'codex-account',
      status: 'normal',
      source: 'provider_meta',
      detail: {
        providerMode: 'custom',
        accountMetaSampledAt: new Date(now).toISOString(),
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
    };
    const originalInsert = handle.db.insert.bind(handle.db);
    let metaReport: Promise<void> | undefined;
    vi.spyOn(handle.db, 'insert').mockImplementation(((table: Parameters<typeof handle.db.insert>[0]) => {
      const realInsert = originalInsert(table);
      if (!metaReport && table === quotaStates) {
        metaReport = report(providerMeta);
        return deferQueryAfter(realInsert, metaReport);
      }
      return realInsert;
    }) as typeof handle.db.insert);

    await report(paidSnapshot);
    expect(metaReport).toBeDefined();
    await metaReport;

    const saved = await row();
    expect(saved).toMatchObject({
      status: 'normal',
      source: 'active_push',
      usedPercent: 41,
      resetAt: new Date(now + day),
      detailJson: {
        planType: 'plus',
        sampledAt: paidSampledAt,
        providerMode: 'custom',
        accountMetaSampledAt: new Date(now).toISOString(),
        customProvider: expect.objectContaining({
          id: 'custom',
          baseUrlHost: 'https://aihub.seasungame.com',
        }),
        localChatgptAuth: expect.objectContaining({ email: 'personal-free@example.com' }),
      },
    });
  });

  it('evaluates contradiction boundaries directly for normalized codex-account Free RPCs', () => {
    const detail = { planType: 'plus' };
    const freeDetail = { planType: 'free' };
    const at = now;
    const next = new Date(at + 1);
    expect(isContradictoryFreeCodexRpc('active_push', detail, at, { ...free, harness: 'claude' }, freeDetail, at)).toBe(false);
    expect(isContradictoryFreeCodexRpc('active_push', detail, at, { ...free, modelKey: 'channel:relay' }, freeDetail, at)).toBe(false);
    expect(isContradictoryFreeCodexRpc('active_push', detail, at, free, { planType: 'plus' }, at)).toBe(false);
    expect(isContradictoryFreeCodexRpc('active_push', { planType: 'free' }, at, free, freeDetail, at)).toBe(false);
    expect(isContradictoryFreeCodexRpc('active_push', null, at, free, freeDetail, at)).toBe(false);
    expect(isContradictoryFreeCodexRpc('passive_event', detail, at, free, freeDetail, at, { status: 'exhausted', resetAt: next })).toBe(true);
    expect(isContradictoryFreeCodexRpc('passive_event', detail, at, free, freeDetail, at, { status: 'exhausted', resetAt: null })).toBe(true);
    expect(isContradictoryFreeCodexRpc('passive_event', detail, at, free, freeDetail, at + 1, { status: 'exhausted', resetAt: next })).toBe(false);
    expect(isContradictoryFreeCodexRpc('local_transcript', { ...detail, sampledAt: new Date(at).toISOString() }, at, free, freeDetail, at + day)).toBe(true);
    expect(isContradictoryFreeCodexRpc('local_transcript', { ...detail, sampledAt: new Date(at).toISOString() }, at, free, freeDetail, at + day + 1)).toBe(false);
    expect(isContradictoryFreeCodexRpc('active_push', detail, at, free, freeDetail, at + day)).toBe(true);
    expect(isContradictoryFreeCodexRpc('active_rpc', { planType: 'plus', providerMode: 'custom' }, at - 2 * day, free, freeDetail, at)).toBe(true);
    expect(isContradictoryFreeCodexRpc('passive_event', detail, at, free, freeDetail, at, { status: 'normal', resetAt: null })).toBe(false);
  });
});

describe('Switch preflight channel quota isolation', () => {
  it('does not mark a native carrier harness exhausted or lower its remaining quota from channel: rows', async () => {
    const dbHandle = await createDb('pglite://memory');
    await dbHandle.ensureSchema();
    try {
      const hostId = 'host_preflight_channel_1';
      await dbHandle.db.insert(hosts).values({
        id: hostId,
        name: 'PF-CH',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.21',
        tokenHash: 'hash',
        online: true,
      });
      await dbHandle.db.insert(modelCatalogs).values([
        {
          id: 'cat_pf_agy',
          hostId,
          harness: 'antigravity',
          modelsJson: [{ id: 'gemini-4-neon', isDefault: true, defaultEffort: 'high' }],
        },
        {
          id: 'cat_pf_claude',
          hostId,
          harness: 'claude',
          modelsJson: [{ id: 'opus', isDefault: true, defaultEffort: 'high' }],
        },
        {
          id: 'cat_pf_droid',
          hostId,
          harness: 'droid',
          modelsJson: [{ id: 'claude-opus-5-5', isDefault: true, defaultEffort: 'high' }],
        },
      ]);
      await dbHandle.db.insert(quotaStates).values([
        {
          id: 'q_pf_channel_exhausted',
          hostId,
          harness: 'antigravity',
          modelKey: 'channel:ch_custom',
          usedPercent: 100,
          status: 'exhausted',
          source: 'provider_meta',
        },
        {
          id: 'q_pf_native_agy',
          hostId,
          harness: 'antigravity',
          modelKey: 'gemini-models',
          usedPercent: 10,
          status: 'normal',
          source: 'active_rpc',
        },
        {
          id: 'q_pf_native_claude_exhausted',
          hostId,
          harness: 'claude',
          modelKey: 'claude-account',
          usedPercent: 100,
          status: 'exhausted',
          source: 'passive_event',
        },
        {
          id: 'q_pf_droid_channel',
          hostId,
          harness: 'droid',
          modelKey: 'channel:ch_other',
          usedPercent: 5,
          status: 'normal',
          source: 'provider_meta',
        },
      ]);

      const hub = {
        isHostOnline: () => true,
        hasHostCapability: () => true,
        requestHost: async () => ({
          hostId,
          worktreePath: 'E:/repo',
          mcpServers: [],
          skills: [],
          plugins: [],
          ruleFiles: [],
        }),
      } as unknown as HostHub;

      const res = await evaluateSwitchPreflight(dbHandle.db, hub, {
        hostId,
        worktreePath: 'E:/repo',
        sourceHarness: 'codex',
        targetHarness: 'codex',
        events: [],
        importedEvents: [],
      });
      const byHarness = new Map(res.recommendedAlternatives.map((alt) => [alt.harness, alt]));

      expect(byHarness.get('antigravity')).toMatchObject({ model: 'gemini-4-neon', remainingPercent: 90 });
      expect(byHarness.has('claude')).toBe(false);
      expect(byHarness.get('droid')).toMatchObject({ remainingPercent: null });
    } finally {
      await dbHandle.close();
    }
  });
});

describe('Workflow passive 429 quota windows and report admission', () => {
  const hostId = 'wf-quota-host';
  const taskId = 'task_wf_quota_1';
  const factoryTaskId = 'task_wf_factory_quota';
  const now = Date.parse('2026-12-27T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const free: QuotaSnapshotItem = {
    harness: 'codex',
    modelKey: 'codex-account',
    status: 'normal',
    usedPercent: 7,
    source: 'active_rpc',
    resetAt: new Date(now + 2 * day).toISOString(),
    detail: {
      planType: 'free',
      accountMetaSampledAt: new Date(now).toISOString(),
      windowDurationMins: 10080,
    },
  };
  const paid: QuotaSnapshotItem = {
    ...free,
    source: 'active_push',
    usedPercent: 41,
    detail: { planType: 'plus', sampledAt: new Date(now).toISOString() },
  };

  let handle: DbHandle;
  let receive: HostFrameHandler;
  const report = (item: QuotaSnapshotItem) =>
    receive(hostId, createWSFrame('quota.report', { items: [item] }));
  const row = async () => {
    const [saved] = await handle.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId));
    return saved;
  };
  const makeEngine = () =>
    new WorkflowEngine(
      handle.db,
      { onHostEvent() {}, broadcastToClients() {} } as unknown as HostHub,
      {} as unknown as TaskService,
      { onSoftBudgetExceeded() {} } as unknown as SessionService,
      {} as unknown as ContextService,
      { async notifyOwner() {} } as unknown as PushService,
    );
  const dispatchRateLimitEvent = (
    engine: WorkflowEngine,
    timing: Record<string, unknown> = { retryAfter: 3600 },
    targetTaskId = taskId,
  ) =>
    (
      engine as unknown as {
        handleHostEvent: (hostId: string, env: unknown) => Promise<void>;
      }
    ).handleHostEvent(hostId, {
      seq: 1,
      hostId,
      taskId: targetTaskId,
      eventType: 'rate_limit',
      ts: new Date(now).toISOString(),
      payload: { message: 'HTTP 429 Too Many Requests: quota exceeded', ...timing },
    });

  beforeAll(async () => {
    handle = await createDb('pglite://memory');
    await handle.ensureSchema();
    await handle.db.insert(hosts).values({
      id: hostId,
      name: 'WF-HOST',
      os: 'windows',
      arch: 'amd64',
      version: '0.4.21',
      tokenHash: 'hash',
      online: true,
    });
    await handle.db.insert(projects).values({
      id: 'prj_wf_quota_1',
      hostId,
      name: 'wf-quota-demo',
      repoPath: 'E:/wf-quota-demo',
    });
    await handle.db.insert(tasks).values({
      id: taskId,
      projectId: 'prj_wf_quota_1',
      hostId,
      title: 'Workflow quota task',
      status: 'running',
      harness: 'codex',
      model: 'gpt-6.2-sol',
    });
    await handle.db.insert(tasks).values({
      id: factoryTaskId,
      projectId: 'prj_wf_quota_1',
      hostId,
      title: 'Factory Core quota task',
      status: 'running',
      harness: 'droid',
      channelId: 'factory-relay',
      model: 'qwen3.5-plus',
    });
    const hub = {
      setHostFrameHandler(handler: HostFrameHandler) {
        receive = handler;
      },
      broadcastToClients() {},
    } as unknown as HostHub;
    new QuotaService(handle.db, hub, { async notifyOwner() {} } as unknown as PushService);
  });

  beforeEach(async () => {
    await handle.db.delete(quotaStates);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await handle.close();
  });

  it('blocks contradictory Free RPC after a 429 with an expired paid reset until trusted recovery', async () => {
    await report({ ...paid, resetAt: new Date(now - 1000).toISOString() });
    await dispatchRateLimitEvent(makeEngine(), {});

    vi.setSystemTime(now + day + 1000);
    await report(free);
    expect(await row()).toMatchObject({
      status: 'exhausted', source: 'passive_event', usedPercent: 100, resetAt: null,
      detailJson: { planType: 'plus', rpcMismatch: { ignoredPlanType: 'free' } },
    });

    await report({ ...paid, source: 'active_rpc', usedPercent: 11 });
    expect(await row()).toMatchObject({
      status: 'normal', source: 'active_rpc', usedPercent: 11, detailJson: paid.detail,
    });
  });

  it.each([
    ['prefers a new reset over retry and the previous window', { resetAt: new Date(now + 2000).toISOString(), retryAfter: 5 }, now + 2000],
    ['uses retry after an expired reset', { resetAt: new Date(now - 1).toISOString(), retryAfter: 5 }, now + 5000],
    ['falls through invalid fields to a valid retry alias', { reset_at: 'invalid', retryAfter: Infinity, retry_after: 6 }, now + 6000],
    ['keeps the same pool’s future reset when the retry delay overflows', { retryAfter: Number.MAX_VALUE }, now + day],
  ] as const)('%s', async (_name, timing, expectedReset) => {
    await report({ ...paid, resetAt: new Date(now + day).toISOString() });
    await dispatchRateLimitEvent(makeEngine(), timing);
    expect(await row()).toMatchObject({
      status: 'exhausted', source: 'passive_event', resetAt: new Date(expectedReset),
    });
  });

  it.each([
    ['keeps the window unknown when only Standard has a future reset', now - 1000, {}, null],
    ['keeps the previous Core reset while it is still future', now + 2000, {}, now + 2000],
    ['overrides the previous Core reset with a valid retry delay', now + 2000, { retryAfter: 5 }, now + 5000],
  ] as const)('Factory Core 429 %s', async (_name, previousReset, timing, expectedReset) => {
    const standard = { exhausted: false, primaryResetAt: new Date(now + day).toISOString() };
    await report({
      harness: 'droid', modelKey: 'channel:factory-relay', status: 'normal', source: 'active_push',
      resetAt: standard.primaryResetAt,
      detail: { factoryPools: { standard, core: { exhausted: false, primaryResetAt: new Date(previousReset).toISOString() } } },
    });

    await dispatchRateLimitEvent(makeEngine(), timing, factoryTaskId);
    const resetAt = expectedReset === null ? null : new Date(expectedReset);
    expect(await row()).toMatchObject({
      status: 'exhausted', source: 'passive_event', resetAt,
      detailJson: { factoryPools: { standard, core: { exhausted: true, primaryResetAt: resetAt?.toISOString() ?? null } } },
    });
  });

  it('re-reads and merges the Free first report when the workflow 429 insert conflicts', async () => {
    const originalInsert = handle.db.insert.bind(handle.db);
    let freeReport: Promise<void> | undefined;
    vi.spyOn(handle.db, 'insert').mockImplementation(((table: Parameters<typeof handle.db.insert>[0]) => {
      const realInsert = originalInsert(table);
      if (!freeReport && table === quotaStates) {
        freeReport = report(free);
        return deferQueryAfter(realInsert, freeReport);
      }
      return realInsert;
    }) as typeof handle.db.insert);

    await dispatchRateLimitEvent(makeEngine());
    expect(freeReport).toBeDefined();
    await freeReport;

    const saved = await row();
    expect(saved).toMatchObject({
      status: 'exhausted',
      source: 'passive_event',
      usedPercent: 100,
      resetAt: new Date(now + 3_600_000),
      detailJson: {
        reason: 'HTTP 429 Too Many Requests: quota exceeded',
        taskId,
        planType: 'free',
        accountMetaSampledAt: new Date(now).toISOString(),
        sampledAt: new Date(now).toISOString(),
        windowDurationMins: 10080,
      },
    });
  });

  it('propagates workflow quota write failures instead of swallowing them', async () => {
    const originalInsert = handle.db.insert.bind(handle.db);
    vi.spyOn(handle.db, 'insert').mockImplementation(((table: Parameters<typeof handle.db.insert>[0]) => {
      if (table === quotaStates) {
        throw new Error('quota write failed');
      }
      return originalInsert(table);
    }) as typeof handle.db.insert);

    await expect(dispatchRateLimitEvent(makeEngine())).rejects.toThrow('quota write failed');
    expect(await row()).toBeUndefined();
  });
});
