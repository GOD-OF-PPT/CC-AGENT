import type { HarnessModelCatalog, WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import { externalSessions, hosts } from '../src/db/schema.js';
import { ExternalSessionService } from '../src/external/routes.js';
import {
  codexRateLimitsToQuotaSnapshot,
  extractTranscriptHeadMeta,
  inspectTranscriptLiveState,
  parseExternalTranscript,
} from '../src/external/transcript.js';
import type { HostHub } from '../src/hosts/hub.js';
import { createModelRoutes, ModelCatalogService } from '../src/models/routes.js';
import type { QuotaService } from '../src/quotas/routes.js';

function metadata(provider: string, type = 'session_meta') {
  return JSON.stringify({ type, payload: { model_provider: provider } });
}

function usage(used: number, extra = {}) {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: new Date(1_800_000_000_000 + used * 1000).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: { plan_type: used > 50 ? 'free' : 'pro', primary: { used_percent: used } },
      ...extra,
    },
  });
}

describe('Codex external rate limit ownership', () => {
  it('keeps dialogue but excludes missing, conflicting, and custom providers before selecting the newest event', () => {
    const dialogue = JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read model_provider=openai' }] },
    });
    const raw = [usage(91), metadata('cc_ch'), dialogue, usage(98), metadata('openai')].join('\n');
    expect(parseExternalTranscript('codex', raw).messages).toHaveLength(1);
    expect(inspectTranscriptLiveState('codex', raw)).toMatchObject({ hasDialogueMessages: true });
    expect(inspectTranscriptLiveState('codex', raw).codexRateLimits).toBeUndefined();

    const mixed = [
      metadata(' OpenAI '), usage(17), usage(90, { info: { modelProviderId: 'cc_ch' } }),
      usage(91, { model_provider: 'openai', meta: { model_provider: 'gateway' } }),
      metadata('cc_ch', 'turn_context'), usage(97),
      JSON.stringify({ type: 'session_meta', payload: {} }), usage(99),
    ].join('\n');
    const native = inspectTranscriptLiveState('codex', mixed).codexRateLimits!;
    expect(native.primary?.usedPercent).toBe(17);
    expect(codexRateLimitsToQuotaSnapshot(native)).toMatchObject({ usedPercent: 17, modelKey: 'codex-account' });
    const unattributed = { ...native };
    Reflect.deleteProperty(unattributed, 'modelProvider');
    expect(codexRateLimitsToQuotaSnapshot(unattributed)).toBeNull();
  });

  it('carries only head provenance into the tail, honors later provider changes and retains native Free', () => {
    const head = extractTranscriptHeadMeta('codex', metadata('cc_ch'));
    expect(head.contextMeta.modelProvider).toBe('cc_ch');
    const raw = [usage(98), metadata('openai', 'turn_context'), usage(60), usage(99, { model_provider: 'relay' })].join('\n');
    const state = inspectTranscriptLiveState('codex', raw, Date.now(), head.contextMeta.modelProvider);
    expect(state.codexRateLimits).toMatchObject({ planType: 'free', primary: { usedPercent: 60 } });
    expect(inspectTranscriptLiveState('codex', usage(23), Date.now(), 'openai').codexRateLimits?.primary?.usedPercent).toBe(23);
  });
});

function catalog(id: string, harness: HarnessModelCatalog['harness'] = 'codex'): HarnessModelCatalog {
  return {
    harness, installed: true, source: 'live_rpc', models: [{ id }],
    probedAt: new Date().toISOString(),
  };
}

describe('Concurrent model refresh and external transcript scanning', () => {
  let handle: Awaited<ReturnType<typeof createDb>>;
  beforeAll(async () => {
    handle = await createDb();
    await handle.ensureSchema();
    await handle.db.insert(hosts).values(['slow', 'fast', 'broken', 'empty', 'scan'].map((id) => ({
      id, name: id, os: 'windows', arch: 'amd64', version: '0.4.35', tokenHash: id, online: true,
    })));
  });
  afterAll(async () => { await handle.close(); });

  it('joins cold GET and forced POST, starts peers before the slow reply, isolates errors and merges a newer repair', async () => {
    let finish!: (result: { catalogs: HarnessModelCatalog[] }) => void;
    const slow = new Promise<{ catalogs: HarnessModelCatalog[] }>((resolve) => { finish = resolve; });
    const requestHost = vi.fn(async (id: string, frame: WSFrame) => {
      if (id === 'broken') throw new Error('offline during probe');
      if (id === 'empty') return { catalogs: [] };
      if (id === 'fast') return { catalogs: [catalog('peer')] };
      if ((frame.payload as { harness?: string }).harness) {
        return { catalogs: [catalog('new'), catalog('unrelated', 'claude')] };
      }
      return slow;
    });
    const hub = {
      setHostFrameHandler() {}, onHostOnline() {}, broadcastToClients() {},
      hasHostCapability: () => true, isHostOnline: (id: string) => id !== 'scan', requestHost,
    } as unknown as HostHub;
    const svc = new ModelCatalogService(handle.db, hub);
    const api = createModelRoutes(handle.db, hub, svc);
    const initial = svc.refreshHostModels('slow');
    const joined = svc.refreshHostModels('slow', { force: true });
    const get = api.request('/');
    await vi.waitFor(async () => expect((await svc.listCatalogs('fast')).length).toBe(1));
    expect((await svc.catalogResponse(['slow'], 'slow')).status).toBe('loading');
    const post = api.request('/refresh', { method: 'POST', body: '{}' });
    await vi.waitFor(() => expect(requestHost.mock.calls.filter(([id]) => id === 'fast')).toHaveLength(2));
    expect(requestHost.mock.calls.filter(([id]) => id === 'slow')).toHaveLength(1);
    await svc.refreshHostModels('slow', { harness: 'codex', force: true });
    expect((await svc.listCatalogs('slow')).map((cat) => cat.harness)).toEqual(['codex']);
    finish({ catalogs: [catalog('old'), catalog('other', 'claude')] });
    expect(await initial).toEqual(await joined);
    const response = await (await post).json();
    expect(response).toMatchObject({
      refreshedHosts: 3, failedHosts: ['broken'],
      hostStates: { slow: 'ready', fast: 'ready', broken: 'error', empty: 'empty' },
    });
    expect((await (await get).json()).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ hostId: 'slow', harness: 'codex', models: [{ id: 'new' }] }),
      expect.objectContaining({ hostId: 'slow', harness: 'claude', models: [{ id: 'other' }] }),
    ]));
    const missing = await api.request('/?hostId=slow&harness=droid');
    expect(await missing.json()).toMatchObject({ status: 'empty', hostStates: { slow: 'empty' }, items: [] });
    requestHost.mockRejectedValueOnce(new Error('timeout'));
    const failed = await api.request('/refresh', { method: 'POST', body: JSON.stringify({ hostId: 'slow' }) });
    expect(await failed.json()).toMatchObject({ refreshedHosts: 0, failedHosts: ['slow'], status: 'ready' });
    expect((await svc.listCatalogs('slow')).find((cat) => cat.harness === 'codex')?.models[0].id).toBe('new');
    const unavailable = await api.request('/?hostId=slow&harness=droid');
    expect(await unavailable.json()).toMatchObject({ status: 'error', hostStates: { slow: 'error' }, items: [] });
  });

  it('only writes the native sample on discovery and live refresh even when newer custom sessions exist', async () => {
    const providers = new Map([['native', 'openai'], ['custom', 'cc_ch'], ['unknown', '']]);
    const items = Array.from(providers.keys(), (externalId) => ({
      harness: 'codex' as const, externalId, title: externalId, cwd: 'C:/workspace',
      filePath: 'sessions/' + externalId + '.jsonl', updatedAt: new Date().toISOString(), activeWriting: false,
    }));
    const hub = {
      setHostFrameHandler() {}, onHostOnline() {}, onHostOffline() {}, broadcastToClients() {},
      hasHostCapability: () => true, isHostOnline: () => true, getOnlineHostIds: () => ['scan'],
      async requestHost(_hostId: string, frame: WSFrame) {
        if (frame.type === 'external.scan') return { items };
        if (frame.type !== 'external.read') return {};
        const { externalId } = frame.payload as { externalId: string };
        const provider = providers.get(externalId);
        return {
          headContent: provider ? metadata(provider) : '',
          content: usage(externalId === 'native' ? 15 : 95),
          startOffset: 400, endOffset: 800, hasMoreBefore: true,
        };
      },
    } as unknown as HostHub;
    const svc = new ExternalSessionService(handle.db, hub);
    const upsertQuota = vi.fn(async () => {});
    svc.setQuotaService({ upsertQuota } as unknown as QuotaService);
    await svc.discoverHostWorkspace('scan', { skipProjects: true });
    expect(upsertQuota).toHaveBeenCalledTimes(1);
    await svc.refreshCodexQuotasFromHosts();
    expect(upsertQuota).toHaveBeenCalledTimes(2);
    for (const call of upsertQuota.mock.calls) {
      expect(call).toEqual(['scan', expect.objectContaining({ modelKey: 'codex-account', usedPercent: 15 })]);
    }
    expect(await handle.db.select().from(externalSessions)).toHaveLength(3);
    providers.set('native', 'cc_ch');
    await svc.refreshCodexQuotasFromHosts();
    expect(upsertQuota).toHaveBeenCalledTimes(2);
  });
});
