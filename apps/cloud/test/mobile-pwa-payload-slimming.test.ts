import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateTotpCode } from '../src/auth/totp.js';
import { artifacts, executorSwitches, hostEvents, hosts, projects, sessions, tasks } from '../src/db/schema.js';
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

describe('Mobile PWA Sidebar Session Switch Payload Slimming & Attachment Externalization', () => {
  let server: RunningCloudServer;
  let sessionCookie = '';
  let csrfToken = '';
  const hostId = 'hst_mobile_slim';
  const projectId = 'prj_mobile_slim';
  const taskId = 'tsk_mobile_slim';

  // > 32 KiB valid PNG base64 dataUrl
  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const bigPngBuffer = Buffer.concat([pngHeader, Buffer.alloc(36_000, 0x42)]);
  const bigPngDataUrl = `data:image/png;base64,${bigPngBuffer.toString('base64')}`;

  async function apiFetchRaw(pathname: string): Promise<Response> {
    return fetch(`${server.url}${pathname}`, {
      headers: sessionCookie ? { cookie: sessionCookie } : {},
    });
  }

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
      bootstrapToken: 'test-bootstrap-mobile-slim',
      sessionSecret: 'test-secret-mobile-slim-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-mobile-slim', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-mobile-slim',
        userId: startRes.data.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.data.totpSecret,
        totpCode,
      },
    });
    sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
    csrfToken = completeRes.data.csrfToken;

    const db = server.dbHandle.db;
    await db.insert(hosts).values({
      id: hostId,
      name: 'MacHost',
      tokenHash: 'hash_mobile_slim',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.40',
    });
    await db.insert(projects).values({
      id: projectId,
      hostId,
      name: 'CC-AGENT',
      repoPath: '/Users/dev/CC-AGENT',
      defaultBranch: 'main',
    });
    await db.insert(tasks).values({
      id: taskId,
      projectId,
      hostId,
      title: 'Heavy mobile session',
      description: 'Investigate mobile PWA white screen',
      status: 'review',
      mode: 'worktree',
      branchName: 'fix/mobile-pwa',
      worktreePath: '/Users/dev/.cc-worktrees/mobile-pwa',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      source: 'external_takeover',
      originKind: 'external_resumed',
      originExternalId: 'ext_uuid_123',
      sourceRefJson: {
        externalSessionId: 'ext_row_1',
        externalId: 'ext_uuid_123',
        sourceHarness: 'codex',
        importedMessages: [
          { id: 'imp_1', role: 'user', text: 'Imported prompt '.repeat(80), timestamp: '2026-12-29T00:00:00Z' },
          { id: 'imp_2', role: 'assistant', text: 'Imported reply '.repeat(80), timestamp: '2026-12-29T00:00:05Z' },
        ],
      },
    });

    await db.insert(sessions).values({
      id: 'ses_mobile_1',
      taskId,
      hostId,
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      status: 'completed',
      handoffSummary: 'LARGE_SESSION_HANDOFF_SUMMARY_'.repeat(300),
    });

    await db.insert(artifacts).values([
      {
        id: 'art_ledger_1',
        taskId,
        sessionId: 'ses_mobile_1',
        kind: 'ledger',
        title: 'Task Ledger',
        filePath: '.agents/task/ledger.md',
        mimeType: 'text/markdown',
        contentText: 'HUGE_LEDGER_MARKDOWN_CONTENT_'.repeat(500),
        metaJson: { completedCount: 3, pendingCount: 1 },
      },
      {
        id: 'art_img_1',
        taskId,
        sessionId: 'ses_mobile_1',
        kind: 'image',
        title: 'Design Mock',
        filePath: '.agents/task/assets/mock.png',
        mimeType: 'image/png',
        contentText: 'Minimal dark grid layout prompt',
        metaJson: { prompt: 'Minimal dark grid layout prompt' },
      },
    ]);

    await db.insert(executorSwitches).values({
      id: 'sw_mobile_1',
      taskId,
      fromSessionId: 'ses_mobile_1',
      toSessionId: 'ses_mobile_1',
      fromHarness: 'claude',
      toHarness: 'codex',
      reason: 'quota_exhausted',
      handoffMarkdown: 'HUGE_SWITCH_HANDOFF_MARKDOWN_'.repeat(500),
    });

    // Insert 420 events across 14 user turns, with an oversized >32KiB PNG attachment on the last turn
    const baseMs = Date.parse('2026-12-30T01:00:00Z');
    const eventRows = [];
    let seq = 0;
    for (let turn = 1; turn <= 14; turn++) {
      seq++;
      const isLast = turn === 14;
      eventRows.push({
        id: `ev_u_${turn}`,
        hostId,
        taskId,
        sessionId: 'ses_mobile_1',
        seq,
        eventType: 'message',
        payloadJson: {
          role: 'user',
          text: `User turn #${turn}`,
          ...(isLast
            ? {
                attachments: [
                  {
                    name: 'screenshot.png',
                    mimeType: 'image/png',
                    dataUrl: bigPngDataUrl,
                  },
                ],
              }
            : {}),
        },
        createdAt: new Date(baseMs + seq * 1000),
      });
      for (let step = 0; step < 28; step++) {
        seq++;
        eventRows.push({
          id: `ev_t_${turn}_${step}`,
          hostId,
          taskId,
          sessionId: 'ses_mobile_1',
          seq,
          eventType: step % 2 === 0 ? 'tool_call' : 'tool_result',
          payloadJson: {
            callId: `call_${turn}_${Math.floor(step / 2)}`,
            toolName: 'bash',
            command: `echo step ${step}`,
            outputPreview: 'ok',
          },
          createdAt: new Date(baseMs + seq * 1000),
        });
      }
      seq++;
      eventRows.push({
        id: `ev_a_${turn}`,
        hostId,
        taskId,
        sessionId: 'ses_mobile_1',
        seq,
        eventType: 'message',
        payloadJson: {
          role: 'assistant',
          text: `Assistant answer #${turn}`,
        },
        createdAt: new Date(baseMs + seq * 1000),
      });
    }
    await db.insert(hostEvents).values(eventRows);
  });

  afterAll(async () => {
    await server?.close();
  });

  it('strips importedMessages from GET /api/tasks list while preserving task detail importedMessages', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string; originExternalId: string; sourceRef: Record<string, unknown> }> }>(
      '/api/tasks',
    );
    expect(listRes.status).toBe(200);
    const listed = listRes.data.items.find((t) => t.id === taskId)!;
    expect(listed.originExternalId).toBe('ext_uuid_123');
    expect(listed.sourceRef.externalId).toBe('ext_uuid_123');
    expect('importedMessages' in listed.sourceRef).toBe(false);

    const detailRes = await apiJson<{ task: { sourceRef: { importedMessages?: unknown[] } } }>(`/api/tasks/${taskId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.task.sourceRef.importedMessages?.length).toBe(2);
  });

  it('slims non-image artifact contentText, session handoffSummary, and switch handoffMarkdown on GET /api/tasks/:id while keeping image prompt text', async () => {
    const res = await apiJson<{
      sessions: Array<{ id: string; handoffSummary: string | null }>;
      artifacts: Array<{ id: string; kind: string; contentText: string | null }>;
      switches: Array<{ id: string; fromHarness: string; toHarness: string; handoffMarkdown: string }>;
    }>(`/api/tasks/${taskId}`);
    expect(res.status).toBe(200);
    expect(res.data.sessions[0]?.handoffSummary).toBeNull();
    const ledgerArt = res.data.artifacts.find((a) => a.kind === 'ledger')!;
    const imageArt = res.data.artifacts.find((a) => a.kind === 'image')!;
    expect(ledgerArt.contentText).toBeNull();
    expect(imageArt.contentText).toBe('Minimal dark grid layout prompt');
    expect(res.data.switches[0]?.fromHarness).toBe('claude');
    expect(res.data.switches[0]?.handoffMarkdown).toBe('');

    const fullRes = await apiJson<{
      sessions: Array<{ handoffSummary: string | null }>;
      artifacts: Array<{ kind: string; contentText: string | null }>;
      switches: Array<{ handoffMarkdown: string }>;
    }>(`/api/tasks/${taskId}?includePayloads=1`);
    expect(fullRes.data.sessions[0]?.handoffSummary).toContain('LARGE_SESSION_HANDOFF_SUMMARY_');
    expect(fullRes.data.artifacts.find((a) => a.kind === 'ledger')?.contentText).toContain('HUGE_LEDGER_MARKDOWN_CONTENT_');
    expect(fullRes.data.switches[0]?.handoffMarkdown).toContain('HUGE_SWITCH_HANDOFF_MARKDOWN_');
  });

  it('applies compact initial event window when ?mobile=1 is set and externalizes >32KiB inline image attachments to binary endpoint', async () => {
    const desktopRes = await apiJson<{
      events: Array<{ id: string; payload: { attachments?: Array<{ dataUrl: string }> } }>;
      eventsPagination: { hasMore: boolean; nextCursor: string | null };
      turnIndex: unknown[];
    }>(`/api/tasks/${taskId}`);
    const mobileRes = await apiJson<{
      events: Array<{ id: string; payload: { attachments?: Array<{ dataUrl: string }> } }>;
      eventsPagination: { hasMore: boolean; nextCursor: string | null };
      turnIndex: unknown[];
    }>(`/api/tasks/${taskId}?mobile=1`);

    expect(mobileRes.status).toBe(200);
    expect(mobileRes.data.events.length).toBeLessThanOrEqual(220);
    expect(mobileRes.data.events.length).toBeLessThan(desktopRes.data.events.length);
    expect(mobileRes.data.eventsPagination.hasMore).toBe(true);
    expect(mobileRes.data.eventsPagination.nextCursor).toMatch(/^ev:/);
    // Full turnIndex remains intact on mobile for instant jump/prompt history
    expect(mobileRes.data.turnIndex.length).toBe(desktopRes.data.turnIndex.length);

    const lastUserEv = mobileRes.data.events.find((e) => e.id === 'ev_u_14')!;
    const attUrl = lastUserEv.payload.attachments?.[0]?.dataUrl ?? '';
    expect(attUrl).toBe(`/api/tasks/${taskId}/events/ev_u_14/attachments/0`);

    const binRes = await apiFetchRaw(attUrl);
    expect(binRes.status).toBe(200);
    expect(binRes.headers.get('content-type')).toBe('image/png');
    expect(binRes.headers.get('x-content-type-options')).toBe('nosniff');
    const downloaded = Buffer.from(await binRes.arrayBuffer());
    expect(downloaded.equals(bigPngBuffer)).toBe(true);
  });
});
