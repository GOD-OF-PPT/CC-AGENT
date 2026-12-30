import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('M1 v3 Unified Thread Lifecycle, Seamless Resume & WS Probe', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (sessionCookie) headers.cookie = sessionCookie;
    if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method)) {
      headers['x-csrf-token'] = csrfToken;
    }
    const res = await fetch(`${server.url}${pathname}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
      setCookie: res.headers.get('set-cookie'),
    };
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-v3-m1',
      sessionSecret: 'test-secret-v3-m1-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-v3-m1', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-v3-m1',
        userId: startRes.data.userId,
        username: startRes.data.username,
        displayName: startRes.data.displayName,
        totpSecret: startRes.data.totpSecret,
        totpCode,
      },
    });
    sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
    csrfToken = completeRes.data.csrfToken;

    const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'V3-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'V3-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.2.0',
        defaultCloneRoot: '/tmp/v3-ws',
      },
    });
    hostId = paired.data.hostId;

    const wsUrl = server.url.replace(/^http/, 'ws') + '/ws/host';
    hostWs = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${paired.data.deviceToken}` },
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('error', reject);
      hostWs!.on('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'V3-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.2.0',
              defaultCloneRoot: '/tmp/v3-ws',
              lastSeq: 0,
              clis: [{ kind: 'claude', installed: true, version: '2.1.0' }],
            }),
          ),
        );
      });
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
        } else if (frame.type === 'external.scan') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                {
                  ok: true,
                  items: [
                    {
                      harness: 'claude',
                      externalId: 'ext-v3-clean-1',
                      title: '优化 WS 前台探活逻辑',
                      cwd: '/tmp/v3-ws/cc-repo',
                      updatedAt: new Date().toISOString(),
                      activeWriting: false,
                    },
                  ],
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'external.check_lock') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                { ok: true, found: true, activeWriting: false },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'external.read') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                { ok: true, found: true, content: '' },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.create') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: '/tmp/v3-ws/cc-repo', branchName: 'main' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.start' || frame.type === 'session.send') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'models.poll') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('models.report', { hostId, catalogs: [] }, { id: frame.id }),
            ),
          );
        }
      });
    });
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('persists Thread lifecycleState, pinnedAt, and markVisited without bumping updatedAt', async () => {
    const proj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'cc-repo', repoPath: '/tmp/v3-ws/cc-repo', defaultBranch: 'main' },
    });
    expect(proj.status).toBe(201);

    const created = await apiJson<{
      id: string;
      lifecycleState: string;
      pinnedAt: string | null;
      lastVisitedAt: string | null;
      updatedAt: string;
    }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: proj.data.id,
        title: 'M1 Thread Lifecycle Test',
        mode: 'main_dir',
        harness: 'claude',
        autoStart: false,
      },
    });
    expect(created.status).toBe(201);
    expect(created.data.lifecycleState).toBe('active');
    expect(created.data.pinnedAt).toBeNull();

    // Pin thread
    const pinned = await apiJson<{ pinnedAt: string | null; pinOrder: number | null }>(
      `/api/tasks/${created.data.id}/lifecycle`,
      { method: 'PATCH', body: { pinned: true, pinOrder: 1 } },
    );
    expect(pinned.status).toBe(200);
    expect(pinned.data.pinnedAt).toBeTruthy();
    expect(pinned.data.pinOrder).toBe(1);

    // Repeated restores and pins preserve both the sort time and the original pin time.
    const unchanged = await apiJson<{ pinnedAt: string | null; updatedAt: string }>(
      `/api/tasks/${created.data.id}/lifecycle`,
      { method: 'PATCH', body: { lifecycleState: 'active', pinned: true, pinOrder: 1 } },
    );
    expect(unchanged.status).toBe(200);
    expect(unchanged.data.updatedAt).toBe(created.data.updatedAt);
    expect(unchanged.data.pinnedAt).toBe(pinned.data.pinnedAt);

    // Settle thread (must NOT artificially bump updatedAt)
    await new Promise((r) => setTimeout(r, 20));
    const settled = await apiJson<{ lifecycleState: string; updatedAt: string }>(
      `/api/tasks/${created.data.id}/lifecycle`,
      { method: 'PATCH', body: { lifecycleState: 'settled' } },
    );
    expect(settled.status).toBe(200);
    expect(settled.data.lifecycleState).toBe('settled');
    expect(settled.data.updatedAt).toBe(created.data.updatedAt);
    const updatedBeforeVisit = settled.data.updatedAt;

    // markVisited must NOT bump updatedAt
    await new Promise((r) => setTimeout(r, 20));
    const visited = await apiJson<{ lastVisitedAt: string | null; updatedAt: string }>(
      `/api/tasks/${created.data.id}/lifecycle`,
      { method: 'PATCH', body: { markVisited: true } },
    );
    expect(visited.status).toBe(200);
    expect(visited.data.lastVisitedAt).toBeTruthy();
    expect(visited.data.updatedAt).toBe(updatedBeforeVisit);

    const concurrentRestores = await Promise.all(
      [1, 2].map(() => apiJson<{ lifecycleState: string; updatedAt: string }>(
        `/api/tasks/${created.data.id}/lifecycle`,
        { method: 'PATCH', body: { lifecycleState: 'active' } },
      )),
    );
    for (const restored of concurrentRestores) {
      expect(restored.status).toBe(200);
      expect(restored.data.lifecycleState).toBe('active');
      expect(restored.data.updatedAt).not.toBe(updatedBeforeVisit);
    }
    expect(concurrentRestores[1].data.updatedAt).toBe(concurrentRestores[0].data.updatedAt);
  });

  it('seamlessly resumes external sessions with clean title, originExternalId, and idempotent reuse', async () => {
    const syncRes = await apiJson('/api/external-sessions/sync', { method: 'POST', body: { hostId } });
    expect(syncRes.status).toBe(200);

    const extList = await apiJson<{
      items: Array<{ id: string; externalId: string; title: string; lifecycleState?: string }>;
    }>(`/api/external-sessions?hostId=${hostId}`);
    const ext = extList.data.items.find((x) => x.externalId === 'ext-v3-clean-1')!;
    expect(ext).toBeDefined();
    expect(ext.lifecycleState).toBe('active');

    // Archive external session on server and verify persistence across re-sync
    const extSettled = await apiJson<{ ok: boolean; lifecycleState: string }>(
      `/api/external-sessions/${ext.id}/lifecycle`,
      { method: 'PATCH', body: { lifecycleState: 'settled' } },
    );
    expect(extSettled.status).toBe(200);
    expect(extSettled.data.lifecycleState).toBe('settled');

    const extListAfterSettle = await apiJson<{
      items: Array<{ id: string; externalId: string; lifecycleState?: string }>;
    }>(`/api/external-sessions?hostId=${hostId}`);
    expect(
      extListAfterSettle.data.items.find((x) => x.externalId === 'ext-v3-clean-1')?.lifecycleState,
    ).toBe('settled');

    const extRestored = await apiJson<{ ok: boolean; lifecycleState: string }>(
      `/api/external-sessions/${ext.id}/lifecycle`,
      { method: 'PATCH', body: { lifecycleState: 'active' } },
    );
    expect(extRestored.status).toBe(200);
    expect(extRestored.data.lifecycleState).toBe('active');

    const first = await apiJson<{ taskId: string; externalThreadId: string }>(
      `/api/external-sessions/${ext.id}/takeover`,
      { method: 'POST', body: { initialPrompt: '请继续排查重连问题' } },
    );
    expect(first.status).toBe(201);

    const detail = await apiJson<{
      task: {
        id: string;
        title: string;
        source: string;
        originKind: string;
        originExternalId: string | null;
      };
    }>(`/api/tasks/${first.data.taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.task.title).toBe('优化 WS 前台探活逻辑');
    expect(detail.data.task.title).not.toContain('[接管]');
    expect(detail.data.task.source).toBe('external_takeover');
    expect(detail.data.task.originKind).toBe('external_resumed');
    expect(detail.data.task.originExternalId).toBe('ext-v3-clean-1');

    // Second resume on same external session reuses the same taskId idempotently
    const second = await apiJson<{ taskId: string }>(
      `/api/external-sessions/${ext.id}/takeover`,
      { method: 'POST', body: { initialPrompt: '补一个边界用例' } },
    );
    expect(second.status).toBe(201);
    expect(second.data.taskId).toBe(first.data.taskId);
  });

  it('replies to /ws/client client.subscribe probe frames with cloud.ack matching frame id', async () => {
    const clientWsUrl = server.url.replace(/^http/, 'ws') + '/ws/client';
    const ws = new WebSocket(clientWsUrl, { headers: { cookie: sessionCookie } });

    const ack = await new Promise<WSFrame>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('probe ack timed out')), 4000);
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on('open', () => {
        ws.send(JSON.stringify(createWSFrame('client.subscribe', { probe: true }, { id: 'probe_m1_1' })));
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.ack' && frame.id === 'probe_m1_1') {
          clearTimeout(timer);
          resolve(frame);
        }
      });
    });

    ws.close();
    expect(ack.type).toBe('cloud.ack');
    expect(ack.id).toBe('probe_m1_1');
  });
});
