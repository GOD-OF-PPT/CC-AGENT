import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { coalesceTaskEventsForWire } from '../src/sessions/wireProjection.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Codex ghost pruning & Droid resume/fallback/error handling fixes', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let tmpWebDistDir = '';
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';

  let scannedExternalItems: Array<Record<string, unknown>> = [];
  let externalReadOverride: ((p: { harness?: string; filePath?: string }) => string | null) | null = null;
  let sessionStartHandler: (payload: Record<string, unknown>) => { ok: boolean; data?: unknown; error?: string } = () => ({
    ok: true,
    data: { externalThreadId: 'thr-default' },
  });
  const startedModels: string[] = [];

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
    tmpWebDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-webdist-'));
    fs.mkdirSync(path.join(tmpWebDistDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmpWebDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    fs.writeFileSync(path.join(tmpWebDistDir, 'sw.js'), '// sw');
    fs.writeFileSync(path.join(tmpWebDistDir, 'assets', 'index-abc123.js'), 'console.log("ok");');

    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-codex-droid',
      sessionSecret: 'test-secret-codex-droid-0123456789',
      webDistDir: tmpWebDistDir,
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-codex-droid', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-codex-droid',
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
      body: { labelHint: 'WIN-FIX-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'WIN-FIX-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.1',
        defaultCloneRoot: 'E:\\githome',
      },
    });
    hostId = paired.data.hostId;

    scannedExternalItems = [
      {
        harness: 'codex',
        externalId: '01a254c7-f386-78a2-b4e5-d05adf95bb08',
        title: '梳理项目大脑跨部门调用需求',
        cwd: '',
        filePath: '',
        updatedAt: '2026-12-08T08:32:18Z',
        activeWriting: false,
      },
      {
        harness: 'codex',
        externalId: '01a254cc-8572-7ec2-ba78-9c3cbee011a7',
        title: '梳理项目大脑跨部门调用需求',
        cwd: 'E:\\githome\\jx3-brain',
        filePath:
          'C:\\Users\\KSG\\.codex\\sessions\\2026\\12\\08\\rollout-2026-12-08T16-36-59-01a254cc-8572-7ec2-ba78-9c3cbee011a7.jsonl',
        updatedAt: '2026-12-08T08:37:10Z',
        activeWriting: false,
      },
      {
        harness: 'droid',
        externalId: '3bf678ba-777c-4f01-abe1-c396730fa903',
        title: 'Review PRD document requirements',
        cwd: 'E:\\githome\\jx3-brain',
        filePath:
          'C:\\Users\\KSG\\.factory\\sessions\\-E-githome-jx3-brain\\3bf678ba-777c-4f01-abe1-c396730fa903.jsonl',
        updatedAt: '2026-12-08T11:15:46Z',
        activeWriting: false,
      },
    ];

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
              name: 'WIN-FIX-HOST',
              os: 'windows',
              arch: 'amd64',
              version: '0.3.1',
              capabilities: ['models.catalog', 'external.read'],
              defaultCloneRoot: 'E:\\githome',
              lastSeq: 0,
              clis: [
                { kind: 'codex', installed: true, version: '0.162.1', credentialDir: 'C:\\Users\\KSG\\.codex', credentialPresent: true },
                { kind: 'droid', installed: true, version: '0.188.0', credentialDir: 'C:\\Users\\KSG\\.factory', credentialPresent: true },
              ],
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
              createWSFrame('external.report', { items: scannedExternalItems }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'external.check_lock') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('external.report', { ok: true, data: { found: true, activeWriting: false } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'external.read') {
          const p = (frame.payload ?? {}) as { harness?: string; filePath?: string };
          const overrideContent = externalReadOverride?.(p);
          if (overrideContent !== null && overrideContent !== undefined) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  {
                    ok: true,
                    data: {
                      path: p.filePath ?? '',
                      content: overrideContent,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (p.filePath?.endsWith('.settings.json')) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  {
                    ok: true,
                    data: {
                      path: p.filePath,
                      content: JSON.stringify({ model: 'claude-opus-5-5', reasoningEffort: 'high' }),
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  {
                    ok: true,
                    data: {
                      path: p.filePath ?? '',
                      content: `${JSON.stringify({
                        type: 'message',
                        timestamp: '2026-12-08T11:34:00Z',
                        message: { role: 'user', content: [{ type: 'text', text: 'push docs' }] },
                      })}\n`,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          }
        } else if (frame.type === 'git.worktree.files') {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })),
          );
        } else if (frame.type === 'models.poll') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'models.report',
                {
                  hostId,
                  catalogs: [
                    {
                      harness: 'droid',
                      installed: true,
                      source: 'error',
                      error: 'droid rpc error for droid.list_models: {"code":-32601,"message":"Unknown method: droid.list_models"}',
                      models: [],
                      probedAt: new Date().toISOString(),
                    },
                  ],
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          startedModels.push(String(p.model ?? ''));
          const result = sessionStartHandler(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                result.ok
                  ? { ok: true, data: result.data ?? { externalThreadId: p.resumeThreadId ?? 'thr-ok' } }
                  : { ok: false, error: result.error ?? 'start failed' },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.interrupt') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true }, { id: frame.id })),
          );
        } else if (frame.type === 'session.send') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: false, error: 'session not active' }, { id: frame.id })),
          );
        }
      });
    });
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
    if (tmpWebDistDir) {
      fs.rmSync(tmpWebDistDir, { recursive: true, force: true });
    }
  });

  it('ignores orphan Codex session_index items with empty cwd+filePath and advances updatedAt from transcript', async () => {
    const sync = await apiJson<{ ok: boolean }>('/api/external-sessions/sync', {
      method: 'POST',
      body: { hostId },
    });
    expect(sync.status).toBe(200);

    const list = await apiJson<{
      items: Array<{ id: string; harness: string; externalId: string; cwd: string | null; updatedAt: string }>;
    }>('/api/external-sessions');
    expect(list.status).toBe(200);
    const ids = list.data.items.map((x) => x.externalId);
    expect(ids).not.toContain('01a254c7-f386-78a2-b4e5-d05adf95bb08');
    expect(ids).toContain('01a254cc-8572-7ec2-ba78-9c3cbee011a7');

    const realCodex = list.data.items.find((x) => x.externalId === '01a254cc-8572-7ec2-ba78-9c3cbee011a7')!;
    expect(realCodex.updatedAt).toBe('2026-12-08T11:34:00.000Z');
  });

  it('rolls back newly created takeover task on session.start failure and returns 422 instead of leaving a running zombie', async () => {
    const list = await apiJson<{ items: Array<{ id: string; externalId: string }> }>('/api/external-sessions');
    const droidExt = list.data.items.find((x) => x.externalId === '3bf678ba-777c-4f01-abe1-c396730fa903')!;
    expect(droidExt).toBeTruthy();

    sessionStartHandler = () => ({
      ok: false,
      error: 'droid acp initialize: process exited while waiting for initialize (stderr=Authentication required)',
    });

    const failedTakeover = await apiJson<{ error: string }>(`/api/external-sessions/${droidExt.id}/takeover`, {
      method: 'POST',
      body: { initialPrompt: '交互式问答和我确认' },
    });
    expect(failedTakeover.status).toBe(422);
    expect(failedTakeover.data.error).toContain('认证凭据');

    // Verify ZERO lingering running tasks were created
    const tasksRes = await apiJson<{ items: Array<{ id: string; status: string }> }>('/api/tasks');
    expect(tasksRes.data.items).toHaveLength(0);
  });

  it('auto-retries Droid Invalid model error with supported built-in model from stderr, handles interrupted resume without duplicating user messages, and returns 422 on subsequent failure', async () => {
    const list = await apiJson<{ items: Array<{ id: string; externalId: string }> }>('/api/external-sessions');
    const droidExt = list.data.items.find((x) => x.externalId === '3bf678ba-777c-4f01-abe1-c396730fa903')!;

    startedModels.length = 0;
    // Exact 3-line truncated stderr produced by cc-host v0.3.1 StderrTail(3) + droid v0.188.0
    // where line 1 (`Invalid model: claude-opus-5-5`) was truncated off by the 4th line.
    sessionStartHandler = (p) => {
      if (p.model === 'claude-opus-5-5' || p.model === 'auto') {
        return {
          ok: false,
          error:
            'droid acp initialize: process exited while waiting for initialize (stderr=Available built-in models: | auto, claude-fable-5, claude-opus-5, claude-opus-4-6, gpt-5.4 | No custom models configured. Add them to ~/.factory/settings.json)',
        };
      }
      return { ok: true, data: { externalThreadId: '3bf678ba-777c-4f01-abe1-c396730fa903' } };
    };

    const okTakeover = await apiJson<{ ok: boolean; taskId: string; sessionId: string }>(
      `/api/external-sessions/${droidExt.id}/takeover`,
      {
        method: 'POST',
        body: { initialPrompt: '交互式问答和我确认', model: 'claude-opus-5-5' },
      },
    );
    expect(okTakeover.status).toBe(201);
    expect(startedModels).toEqual(['claude-opus-5-5', 'claude-opus-5']);

    const taskId = okTakeover.data.taskId;
    const detailAfterTakeover = await apiJson<{ task: { model: string; status: string } }>(`/api/tasks/${taskId}`);
    expect(detailAfterTakeover.data.task.model).toBe('claude-opus-5');
    expect(detailAfterTakeover.data.task.status).toBe('running');

    // Verify self-healed Droid model catalog overwrote the static local_config fallback with authoritative models
    const modelsRes = await apiJson<{
      items: Array<{ hostId: string; harness: string; models: Array<{ id: string }> }>;
    }>(`/api/models?hostId=${hostId}`);
    const droidCat = modelsRes.data.items.find((c) => c.harness === 'droid');
    expect(droidCat?.models.map((m) => m.id)).toEqual([
      'claude-fable-5',
      'claude-opus-5',
      'claude-opus-4-6',
      'gpt-5.4',
    ]);

    // Interrupt the task, then send a follow-up that fails -> must NOT duplicate user message, must set task.status=failed, and return 422 (not 502)
    const intRes = await apiJson('/api/tasks/' + taskId + '/interrupt', { method: 'POST', body: {} });
    expect(intRes.status).toBe(200);

    sessionStartHandler = () => ({
      ok: false,
      error: 'droid acp session/load: rpc error for session/load: {"code":-32000,"message":"Authentication required"}',
    });

    const msgRes = await apiJson<{ error: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '第二次重试消息' },
    });
    expect(msgRes.status).toBe(422);

    const detailAfterFail = await apiJson<{
      task: { status: string };
      events: Array<{ eventType: string; payload: { role?: string; text?: string; message?: string } }>;
    }>(`/api/tasks/${taskId}`);
    expect(detailAfterFail.data.task.status).toBe('failed');

    const retryUserMsgs = detailAfterFail.data.events.filter(
      (ev) => ev.eventType === 'message' && ev.payload?.role === 'user' && ev.payload?.text === '第二次重试消息',
    );
    expect(retryUserMsgs).toHaveLength(1);
    expect(detailAfterFail.data.events.some((ev) => ev.eventType === 'error')).toBe(true);
  });

  it('filters pre-ready ACP replay noise and sorts jittered streaming deltas by monotonic seq within each turn', async () => {
    const { sortAndFilterTaskEvents } = await import('../src/sessions/wireProjection.js');

    const rawEvents = [
      // Turn 1 user message (negative synthetic seq)
      {
        id: 'u1',
        seq: -1796733462540000,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: '交互式问答和我确认' },
        createdAt: new Date('2026-12-08T12:37:42.540Z'),
      },
      // Legacy cc-host v0.3.1 ACP session/load pre-ready replay noise (seq 2, 3 < ready seq 10)
      {
        id: 'r1',
        seq: 2,
        sessionId: 'ses_1',
        eventType: 'tool_result',
        payloadJson: { toolName: 'tool', summary: 'old replay 1' },
        createdAt: new Date('2026-12-08T12:37:53.215Z'),
      },
      {
        id: 'r2',
        seq: 3,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', text: 'old replay message' },
        createdAt: new Date('2026-12-08T12:37:53.220Z'),
      },
      // Session ready marker at seq 10
      {
        id: 'ready1',
        seq: 10,
        sessionId: 'ses_1',
        eventType: 'status',
        payloadJson: { status: 'ready', harness: 'droid' },
        createdAt: new Date('2026-12-08T12:37:53.345Z'),
      },
      // Streaming deltas with microsecond out-of-order DB insert timestamps (seq 13 inserted before 11 & 12)
      {
        id: 'd3',
        seq: 13,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: '一起改。' },
        createdAt: new Date('2026-12-08T12:38:52.403Z'),
      },
      {
        id: 'd1',
        seq: 11,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: '等 M0 ' },
        createdAt: new Date('2026-12-08T12:38:52.405Z'),
      },
      {
        id: 'd2',
        seq: 12,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: '验证完' },
        createdAt: new Date('2026-12-08T12:38:52.404Z'),
      },
      // Turn 2 user message (more negative seq, later createdAt)
      {
        id: 'u2',
        seq: -1796733562540000,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'user', text: '第二轮追问' },
        createdAt: new Date('2026-12-08T12:39:10.000Z'),
      },
      // Turn 2 streaming reply
      {
        id: 'd4',
        seq: 14,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: '收到' },
        createdAt: new Date('2026-12-08T12:39:12.000Z'),
      },
    ];

    const ordered = sortAndFilterTaskEvents(rawEvents, 'droid');
    expect(ordered.map((e) => e.id)).toEqual(['u1', 'ready1', 'd1', 'd2', 'd3', 'u2', 'd4']);
    const turn1Text = ordered
      .filter((e) => e.id.startsWith('d') && e.id !== 'd4')
      .map((e) => (e.payloadJson as { text: string }).text)
      .join('');
    expect(turn1Text).toBe('等 M0 验证完一起改。');
  });

  it('deduplicates duplicate Codex session_index rows keeping newest renamed title, detects live turn state, and prunes empty Droid New Session probes', async () => {
    const { inspectTranscriptLiveState } = await import('../src/external/transcript.js');

    const nowMs = Date.parse('2026-12-09T02:35:00Z');
    const liveMidTurn = [
      JSON.stringify({ timestamp: '2026-12-09T02:16:38Z', type: 'session_meta', payload: { cwd: 'E:\\githome\\tuilan-demo' } }),
      JSON.stringify({ timestamp: '2026-12-09T02:25:00Z', type: 'event_msg', payload: { type: 'task_started' } }),
    ].join('\n');
    const liveState = inspectTranscriptLiveState('codex', liveMidTurn, nowMs);
    expect(liveState.turnInProgress).toBe(true);
    expect(liveState.lastEventAt?.toISOString()).toBe('2026-12-09T02:25:00.000Z');

    const completedTurn = [
      liveMidTurn,
      JSON.stringify({ timestamp: '2026-12-09T02:34:55Z', type: 'event_msg', payload: { type: 'task_complete' } }),
    ].join('\n');
    const doneState = inspectTranscriptLiveState('codex', completedTurn, nowMs);
    expect(doneState.turnInProgress).toBe(false);
    expect(doneState.lastEventAt?.toISOString()).toBe('2026-12-09T02:34:55.000Z');

    const staleCrashedTurn = [
      JSON.stringify({ timestamp: '2026-12-09T01:00:00Z', type: 'event_msg', payload: { type: 'task_started' } }),
    ].join('\n');
    expect(inspectTranscriptLiveState('codex', staleCrashedTurn, nowMs).turnInProgress).toBe(false);

    // Simulate cc-host 0.3.1 emitting duplicate session_index rows descending (newer renamed title first, older title second)
    // plus an empty 0-message Droid "New Session" probe.
    const dupId = '01a254cc-8572-7ec2-ba78-9c3cbee011a7';
    scannedExternalItems = [
      {
        harness: 'codex',
        externalId: dupId,
        title: '剑网3项目大脑跨部门调用需求',
        cwd: 'E:\\githome\\jx3-brain',
        filePath:
          'C:\\Users\\KSG\\.codex\\sessions\\2026\\12\\08\\rollout-2026-12-08T16-36-59-01a254cc-8572-7ec2-ba78-9c3cbee011a7.jsonl',
        updatedAt: '2026-12-09T02:30:00Z',
        activeWriting: true,
      },
      {
        harness: 'codex',
        externalId: dupId,
        title: '梳理项目大脑跨部门调用需求',
        cwd: 'E:\\githome\\jx3-brain',
        filePath:
          'C:\\Users\\KSG\\.codex\\sessions\\2026\\12\\08\\rollout-2026-12-08T16-36-59-01a254cc-8572-7ec2-ba78-9c3cbee011a7.jsonl',
        updatedAt: '2026-12-08T08:37:10Z',
        activeWriting: false,
      },
    ];

    const syncRes = await apiJson<{ ok: boolean }>('/api/external-sessions/sync', {
      method: 'POST',
      body: { hostId },
    });
    expect(syncRes.status).toBe(200);

    const listRes = await apiJson<{ items: Array<{ externalId: string; title: string; updatedAt: string }> }>(
      '/api/external-sessions',
    );
    const hit = listRes.data.items.find((it) => it.externalId === dupId);
    expect(hit).toBeTruthy();
    expect(hit!.title).toBe('剑网3项目大脑跨部门调用需求');
    expect(Date.parse(hit!.updatedAt)).toBeGreaterThanOrEqual(Date.parse('2026-12-09T02:30:00Z'));
  });

  it('auto-forks Codex session on active writer lock (legacy cc-host 0.3.1), hydrates prior context cleanly, and deduplicates spawned child thread', async () => {
    const lockedId = '01a254cc-8572-7ec2-ba78-9c3cbee011a7';
    const childId = '01a258e0-forked-child-001';

    externalReadOverride = (p) => {
      if (p.harness !== 'codex') return null;
      return [
        JSON.stringify({
          timestamp: '2026-12-09T02:50:00Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '排查网关初始化超时问题' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-09T02:52:00Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '二分诊断已完成，裸 App Server 同样存在初始化超时。' }],
          },
        }),
      ].join('\n');
    };

    const startPayloads: Array<Record<string, unknown>> = [];
    sessionStartHandler = (p) => {
      startPayloads.push(p);
      if (p.resumeThreadId === lockedId) {
        return {
          ok: false,
          error: `codex thread start/resume: rpc error for thread/resume: {"code":-32600,"message":"thread ${lockedId} already has an active writer"}`,
        };
      }
      return {
        ok: true,
        data: { sessionId: String(p.sessionId), externalThreadId: childId },
      };
    };

    try {
      const listBefore = await apiJson<{ items: Array<{ id: string; externalId: string }> }>(
        '/api/external-sessions',
      );
      const lockedExt = listBefore.data.items.find((it) => it.externalId === lockedId)!;
      expect(lockedExt).toBeTruthy();

      const takeoverRes = await apiJson<{
        ok: boolean;
        taskId: string;
        sessionId: string;
        externalThreadId: string;
      }>(`/api/external-sessions/${lockedExt.id}/takeover`, {
        method: 'POST',
        body: { initialPrompt: '请继续排查 H2 假设' },
      });

      expect(takeoverRes.status).toBe(201);
      expect(takeoverRes.data.externalThreadId).toBe(childId);
      expect(startPayloads).toHaveLength(2);
      expect(startPayloads[0]?.resumeThreadId).toBe(lockedId);
      expect(startPayloads[1]?.resumeThreadId).toBeUndefined();
      const wirePrompt = String(startPayloads[1]?.initialPrompt ?? '');
      expect(wirePrompt).toContain('<prior_conversation>');
      expect(wirePrompt).toContain('二分诊断已完成，裸 App Server 同样存在初始化超时。');
      expect(wirePrompt).toContain('<current_user_request>\n请继续排查 H2 假设\n</current_user_request>');

      // UI persisted user message event must stay clean (without injected context wrapper)
      const taskDetail = await apiJson<{
        task: { id: string; status: string };
        events: Array<{ eventType: string; payload: Record<string, unknown> }>;
      }>(`/api/tasks/${takeoverRes.data.taskId}`);
      expect(taskDetail.status).toBe(200);
      const userEvents = taskDetail.data.events.filter(
        (ev) => ev.eventType === 'message' && ev.payload?.role === 'user',
      );
      expect(userEvents).toHaveLength(1);
      expect(userEvents[0]?.payload?.text).toBe('请继续排查 H2 假设');

      // Simulate next 12s external scan discovering the newly spawned child rollout file
      scannedExternalItems = [
        ...scannedExternalItems,
        {
          harness: 'codex',
          externalId: childId,
          title: '系统上下文承接',
          cwd: 'E:\\githome\\jx3-brain',
          filePath: `C:\\Users\\KSG\\.codex\\sessions\\2026\\12\\09\\rollout-2026-12-09T11-10-00-${childId}.jsonl`,
          updatedAt: '2026-12-09T03:10:00Z',
          activeWriting: false,
        },
      ];
      const resync = await apiJson<{ ok: boolean }>('/api/external-sessions/sync', {
        method: 'POST',
        body: { hostId },
      });
      expect(resync.status).toBe(200);

      const listAfter = await apiJson<{
        items: Array<{ externalId: string; takenOverTaskId: string | null }>;
      }>('/api/external-sessions');
      const origItem = listAfter.data.items.find((it) => it.externalId === lockedId);
      const childItem = listAfter.data.items.find((it) => it.externalId === childId);
      expect(origItem?.takenOverTaskId).toBe(takeoverRes.data.taskId);
      expect(childItem?.takenOverTaskId).toBe(takeoverRes.data.taskId);
    } finally {
      externalReadOverride = null;
    }
  });

  it('rejects bogus passive_event Droid quota exhaustion triggered by hex toolCallId containing 429 while preserving genuine rate limits', async () => {
    // 1. Send the exact real-world false-positive frame emitted by legacy cc-host 0.3.1
    hostWs!.send(
      JSON.stringify(
        createWSFrame('quota.report', {
          items: [
            {
              harness: 'droid',
              modelKey: 'claude-opus-5',
              usedPercent: 100,
              status: 'exhausted',
              source: 'passive_event',
              detail: {
                sessionId: '3bf678ba-777c-4f01-abe1-c396730fa903',
                update: {
                  sessionUpdate: 'tool_call_update',
                  status: 'completed',
                  toolCallId: 'chatcmpl-tool-fef534a5902c4b9c8ca5837fa34299f7',
                  rawOutput: { text: '.\\v2\\index.ts' },
                },
              },
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    const quotasAfterBogus = await apiJson<{
      items: Array<{ id: string; harness: string; status: string }>;
    }>('/api/quotas');
    expect(quotasAfterBogus.status).toBe(200);
    expect(quotasAfterBogus.data.items.some((q) => q.harness === 'droid' && q.status === 'exhausted')).toBe(false);

    // 2. Send a genuine passive_event rate-limit error -> must be recorded
    hostWs!.send(
      JSON.stringify(
        createWSFrame('quota.report', {
          items: [
            {
              harness: 'droid',
              modelKey: 'claude-opus-5',
              usedPercent: 100,
              status: 'exhausted',
              source: 'passive_event',
              detail: { error: 'HTTP 429 Too Many Requests: quota exceeded' },
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    const quotasAfterReal = await apiJson<{
      items: Array<{ id: string; harness: string; status: string }>;
    }>('/api/quotas');
    const realRow = quotasAfterReal.data.items.find((q) => q.harness === 'droid' && q.status === 'exhausted');
    expect(realRow).toBeTruthy();

    // 3. Clean up via DELETE /api/quotas/state/:id
    const delRes = await apiJson<{ ok: boolean }>(`/api/quotas/state/${realRow!.id}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const quotasAfterDel = await apiJson<{
      items: Array<{ id: string; harness: string; status: string }>;
    }>('/api/quotas');
    expect(quotasAfterDel.data.items.some((q) => q.id === realRow!.id)).toBe(false);
  });

  it('coalesces contiguous reasoning & assistant delta streaming chunks while preserving tool boundaries and last seq', () => {
    const baseTs = Date.parse('2026-12-09T06:00:00.000Z');
    const raw = [
      {
        id: 'u1',
        seq: -1,
        sessionId: null,
        eventType: 'message',
        payloadJson: { role: 'user', text: 'Analyze this' },
        createdAt: new Date(baseTs),
      },
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `r${i}`,
        seq: 10 + i,
        sessionId: 'ses_1',
        eventType: 'reasoning',
        payloadJson: { text: `t${i} `, delta: true },
        createdAt: new Date(baseTs + 100 + i * 10),
      })),
      {
        id: 'tc1',
        seq: 35,
        sessionId: 'ses_1',
        eventType: 'tool_call',
        payloadJson: { toolName: 'Read', callId: 'c1', filePath: 'a.ts' },
        createdAt: new Date(baseTs + 500),
      },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `m${i}`,
        seq: 36 + i,
        sessionId: 'ses_1',
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: `w${i}` },
        createdAt: new Date(baseTs + 600 + i * 10),
      })),
    ];

    const wire = coalesceTaskEventsForWire(raw);
    expect(wire).toHaveLength(4);
    expect(wire[0].id).toBe('u1');
    expect(wire[1].id).toBe('r0');
    expect(wire[1].seq).toBe(34);
    expect((wire[1].payload as { text: string }).text).toBe(
      Array.from({ length: 25 }, (_, i) => `t${i} `).join(''),
    );
    expect(wire[2].id).toBe('tc1');
    expect(wire[3].id).toBe('m0');
    expect(wire[3].seq).toBe(50);
    expect((wire[3].payload as { text: string }).text).toBe(
      Array.from({ length: 15 }, (_, i) => `w${i}`).join(''),
    );
  });

  it('extracts live Codex rate_limits from local JSONL transcripts, normalizes legacy gpt-6.2-sol, and serves strict Cache-Control headers', async () => {
    // 1. Report legacy gpt-6.2-sol active_push snapshot from 3 hours ago
    hostWs!.send(
      JSON.stringify(
        createWSFrame('quota.report', {
          items: [
            {
              harness: 'codex',
              modelKey: 'gpt-6.2-sol',
              usedPercent: 77,
              status: 'normal',
              resetAt: '2026-12-14T16:03:23Z',
              source: 'active_push',
              detail: {
                sampledAt: '2026-12-09T04:58:10.000Z',
                window5hPercent: 77,
                window5hResetAt: '2026-12-14T16:03:23Z',
              },
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    // 2. Serve a newer Codex JSONL transcript containing token_count rate_limits and trigger /api/quotas/refresh
    externalReadOverride = (p) => {
      if (p.harness === 'codex') {
        return [
          JSON.stringify({ type: 'session_meta', payload: { model_provider: 'openai' } }),
          JSON.stringify({
            timestamp: '2026-12-09T08:10:56.506Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              rate_limits: {
                limit_id: 'codex',
                plan_type: 'pro',
                primary: {
                  used_percent: 81.0,
                  window_minutes: 10080,
                  resets_at: 1797264203,
                },
                secondary: null,
              },
            },
          }),
        ].join('\n');
      }
      return null;
    };

    try {
      const refreshRes = await apiJson<{ ok: boolean; polledHosts: number }>('/api/quotas/refresh', {
        method: 'POST',
        body: {},
      });
      expect(refreshRes.status).toBe(200);

      const quotasRes = await apiJson<{
        items: Array<{
          harness: string;
          modelKey: string;
          usedPercent: number | null;
          status: string;
          source: string;
          detail?: Record<string, unknown>;
        }>;
      }>('/api/quotas');
      expect(quotasRes.status).toBe(200);
      const codexRows = quotasRes.data.items.filter((q) => q.harness === 'codex');
      expect(codexRows).toHaveLength(1);
      expect(codexRows[0]!.modelKey).toBe('codex-account');
      expect(codexRows[0]!.usedPercent).toBe(81);
      expect(codexRows[0]!.status).toBe('warning');
      expect(codexRows[0]!.source).toBe('local_transcript');
      expect(codexRows[0]!.detail?.windowDurationMins).toBe(10080);
      expect(codexRows[0]!.detail?.planType).toBe('pro');
      expect(codexRows[0]!.detail?.weeklyPercent).toBeUndefined();
    } finally {
      externalReadOverride = null;
    }

    // 3. Verify Cache-Control headers on shell vs immutable hashed assets
    const htmlRes = await fetch(`${server.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('cache-control')).toContain('no-store');

    const swRes = await fetch(`${server.url}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('cache-control')).toContain('no-store');

    const assetRes = await fetch(`${server.url}/assets/index-abc123.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('cache-control')).toContain('immutable');
  });
});
