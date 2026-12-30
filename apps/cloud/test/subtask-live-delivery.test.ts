import {
  createWSFrame,
  type SessionStartCommand,
  type ThreadQueueItemPayload,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { sessionMessages, sessions, tasks, threadQueueItems } from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';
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

describe('Subtask Live Mid-Turn Delivery & User Queue Isolation', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let nextHostSeq = 1;

  const receivedStarts: SessionStartCommand[] = [];
  const receivedSteers: Array<{ sessionId: string; taskId?: string; prompt: string }> = [];
  const receivedInterrupts: Array<{ sessionId: string; taskId?: string }> = [];

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null; rawText: string }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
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
    const rawText = await res.text();
    return {
      status: res.status,
      data: (rawText ? JSON.parse(rawText) : null) as T,
      setCookie: res.headers.get('set-cookie'),
      rawText,
    };
  }

  function sendHostEvent(
    taskId: string,
    sessionId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: nextHostSeq++,
          hostId,
          taskId,
          sessionId,
          eventType,
          ts: new Date().toISOString(),
          payload,
        }),
      ),
    );
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-subtask-live',
      sessionSecret: 'test-subtask-live-secret-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-subtask-live',
        username: 'owner',
        displayName: 'Owner',
      },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-subtask-live',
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
      body: { labelHint: 'SUBTASK-LIVE-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'SUBTASK-LIVE-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.21',
        defaultCloneRoot: '/tmp/work',
      },
    });
    hostId = paired.data.hostId;

    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired.data.deviceToken}` },
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'SUBTASK-LIVE-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.21',
              lastSeq: 0,
              capabilities: [
                'session.steer',
                'git.checkpoints',
                'mcp.inject',
              ],
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  version: '0.171.0',
                  capabilities: { activeSteer: true, conversationRollback: false },
                },
                {
                  kind: 'antigravity',
                  installed: true,
                  version: '1.0.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
              ],
            }),
          ),
        );
      });

      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as {
            branchName?: string;
            taskId?: string;
            mode?: string;
            repoPath?: string;
          };
          const wtPath =
            p.mode === 'main_dir' && p.repoPath
              ? p.repoPath
              : `/tmp/work/wt/${p.taskId ?? 'tsk'}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: wtPath,
                    branchName: p.branchName ?? 'cc/wt',
                    mode: p.mode ?? 'worktree',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.diff') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as SessionStartCommand;
          receivedStarts.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                {
                  ok: true,
                  data: {
                    sessionId: p.sessionId,
                    externalThreadId: `ext_${p.harness}_${receivedStarts.length}`,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.steer') {
          const p = (frame.payload ?? {}) as { sessionId: string; taskId?: string; prompt: string };
          receivedSteers.push(p);
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { ok: true } }, { id: frame.id })),
          );
        } else if (frame.type === 'session.interrupt') {
          const p = (frame.payload ?? {}) as { sessionId: string; taskId?: string };
          receivedInterrupts.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.send' || frame.type === 'session.close') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { ok: true } }, { id: frame.id })),
          );
        }
      });

      hostWs!.once('error', reject);
    });

    const prjRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'subtask-live-repo',
        repoPath: '/tmp/work/repo',
        defaultBranch: 'main',
      },
    });
    projectId = prjRes.data.id;
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  function reconnectService(requestHost?: (id: string, frame: WSFrame) => Promise<unknown>) {
    let reconnect!: (id: string, meta: { processRestarted: boolean }) => void;
    const service = new SessionService(server.dbHandle.db, {
      onHostEvent() {}, onHostOffline() {},
      onHostOnline(fn: typeof reconnect) { reconnect = fn; },
      isHostOnline: () => true,
      hasHostCapability: () => false,
      broadcastToClients() {},
      requestHost,
    } as unknown as HostHub);
    return { service, reconnect };
  }

  it.each([false, true])('retries a failed queued receipt on reconnect without a live session (restart=%s)', async (processRestarted) => {
    const db = server.dbHandle.db;
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: '重连回执', mode: 'worktree', harness: 'codex', model: 'gpt-5.4', autoStart: false },
    });
    const taskId = parent.data.id;
    const { service, reconnect } = reconnectService();
    const send = vi.spyOn(service, 'sendMessage')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ sessionId: 'retry-receipt' });
    try {
      const { item: user } = await service.enqueueMessage(taskId, 'user draft');
      const { item } = await service.enqueueMessage(taskId, '[SUBTASK_EVENT] retry', undefined, undefined, { systemEvent: true });
      const read = async () => (await db.select().from(threadQueueItems).where(eq(threadQueueItems.taskId, taskId)));
      await expect(service.drainNextQueuedItem(taskId)).rejects.toThrow('offline');
      const failed = (await read()).find((r) => r.id === item.id)!;
      expect(failed.status).toBe('queued');
      reconnect(hostId, { processRestarted });
      await vi.waitFor(async () => {
        const rows = await read();
        expect(rows.find((r) => r.id === item.id)?.status).toBe('dispatched');
        expect(rows.find((r) => r.id === user.id)?.status).toBe('queued');
        expect(rows).toHaveLength(2);
      }, { timeout: 3000 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls.map((call) => call[1])).toEqual([item.prompt, item.prompt]);
      const [retried] = await db.select().from(threadQueueItems).where(eq(threadQueueItems.id, item.id));
      expect(retried?.metaJson.claimId).not.toBe(failed.metaJson.claimId);
    } finally {
      service.stop();
    }
  });

  it('reattaches a pre-restart idle thread and confirms the same queued event only after Host ACK', async () => {
    const db = server.dbHandle.db;
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: '空闲父任务重启回执', mode: 'worktree', harness: 'codex', model: 'gpt-5.4', autoStart: false },
    });
    const taskId = parent.data.id;
    const oldId = 'old_idle_parent';
    await db.insert(sessions).values({
      id: oldId, taskId, hostId, harness: 'codex', status: 'idle',
      externalThreadId: 'parent-thread', startedAt: new Date(Date.now() - 60_000),
    });
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => { acknowledge = resolve; });
    const requestHost = vi.fn(async (_id: string, frame: WSFrame) => {
      if (frame.type !== 'session.start') throw new Error('session is not active');
      const cmd = frame.payload as SessionStartCommand;
      await ack;
      return { sessionId: cmd.sessionId, externalThreadId: cmd.resumeThreadId };
    });
    const { service, reconnect } = reconnectService(requestHost);
    try {
      const { item } = await service.enqueueMessage(taskId, '[SUBTASK_EVENT] reconnect', undefined, undefined, { systemEvent: true });
      const read = () => db.select().from(threadQueueItems).where(eq(threadQueueItems.taskId, taskId));
      reconnect(hostId, { processRestarted: true });
      await vi.waitFor(() => expect(requestHost).toHaveBeenCalledOnce(), { timeout: 3000 });
      const frame = requestHost.mock.calls[0]![1];
      expect(frame.type).toBe('session.start');
      expect(frame.payload).toMatchObject({ taskId, resumeThreadId: 'parent-thread', initialPrompt: item.prompt });
      expect((frame.payload as SessionStartCommand).sessionId).not.toBe(oldId);
      expect(await read()).toMatchObject([{ id: item.id, status: 'dispatching', metaJson: { systemEvent: true } }]);
      acknowledge();
      await vi.waitFor(async () => expect(await read()).toMatchObject([{ id: item.id, status: 'dispatched' }]));
      const [old] = await db.select().from(sessions).where(eq(sessions.id, oldId));
      expect(old?.status).toBe('released');
      expect(old?.endedAt).toBeInstanceOf(Date);
      expect(requestHost).toHaveBeenCalledOnce();
    } finally {
      acknowledge();
      service.stop();
    }
  });

  it('delivers child [SUBTASK_EVENT] live mid-turn via native session.steer on Codex without interrupting or blocking in thread_queue_items', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Codex 总控实时子任务回执测试',
        description: '验证 Codex 运行中实时接收子任务反馈',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'ext_codex_parent_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const disp = await apiJson<{
      result?: { structuredContent?: { subtaskId: string; sessionId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          arguments: {
            role: 'implementer',
            title: '子任务 Codex Live',
            goal: '实现模块并回传',
            worktreeMode: 'main_dir',
          },
        },
      },
    });
    const childId = disp.data.result!.structuredContent!.subtaskId;
    const childSesId = disp.data.result!.structuredContent!.sessionId;

    const startsBefore = receivedStarts.length;
    const steersBefore = receivedSteers.length;
    const interruptsBefore = receivedInterrupts.length;

    sendHostEvent(childId, childSesId, 'status', { status: 'idle', turn: 'completed' });
    await vi.waitFor(
      () => {
        const readySteers = receivedSteers
          .slice(steersBefore)
          .filter((s) => s.sessionId === parentSesId);
        expect(readySteers).toHaveLength(1);
      },
      { timeout: 3_000, interval: 25 },
    );

    // Must deliver live via session.steer on the running parent without interrupting or spawning a new session
    const newSteers = receivedSteers.slice(steersBefore).filter((s) => s.sessionId === parentSesId);
    expect(newSteers).toHaveLength(1);
    expect(newSteers[0]!.prompt).toContain('[SUBTASK_EVENT]');
    expect(newSteers[0]!.prompt).toContain(childId);

    const parentInterrupts = receivedInterrupts
      .slice(interruptsBefore)
      .filter((i) => i.sessionId === parentSesId);
    expect(parentInterrupts).toHaveLength(0);

    const dupParentStarts = receivedStarts
      .slice(startsBefore)
      .filter((s) => s.taskId === parentId);
    expect(dupParentStarts).toHaveLength(0);

    // Zero stuck rows in DB and zero rows in user queue API
    const dbRows = await server.dbHandle.db
      .select()
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, parentId), eq(threadQueueItems.status, 'queued')));
    expect(dbRows).toHaveLength(0);

    const userQueue = await apiJson<{ items: ThreadQueueItemPayload[] }>(
      `/api/threads/${parentId}/queue`,
    );
    expect(userQueue.status).toBe(200);
    expect(userQueue.data.items).toHaveLength(0);
  });

  it('isolates [SUBTASK_EVENT] from user queue API, reorder, clear, and interrupt, and piggybacks pending events on parent MCP calls for non-steer harnesses', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Antigravity 子任务隔离与 MCP 捎带测试',
        description: '验证用户队列隔离、原子重排/清空、中断不暂停系统事件，以及 MCP 捎带投递',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'antigravity',
      externalThreadId: 'ext_ag_parent_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    // Enqueue 2 user prompts
    const qA = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
      `/api/threads/${parentId}/messages`,
      { method: 'POST', body: { prompt: '用户排队指令 A', dispatchMode: 'queue' } },
    );
    expect(qA.status).toBe(202);
    const qB = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
      `/api/threads/${parentId}/messages`,
      { method: 'POST', body: { prompt: '用户排队指令 B', dispatchMode: 'queue' } },
    );
    expect(qB.status).toBe(202);

    // Dispatch & settle child subtask -> creates coalesced [SUBTASK_EVENT] in DB (non-activeSteer parent)
    const disp = await apiJson<{
      result?: { structuredContent?: { subtaskId: string; sessionId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 200,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          arguments: {
            role: 'reviewer',
            title: '子任务 AG Review',
            goal: '评审并回报',
            worktreeMode: 'main_dir',
          },
        },
      },
    });
    const childId = disp.data.result!.structuredContent!.subtaskId;
    const childSesId = disp.data.result!.structuredContent!.sessionId;

    sendHostEvent(childId, childSesId, 'status', { status: 'idle', turn: 'completed' });
    await new Promise((r) => setTimeout(r, 150));

    // 1. User queue endpoint & task detail MUST hide [SUBTASK_EVENT] and show only [qA, qB]
    const queueRes = await apiJson<{ items: ThreadQueueItemPayload[]; paused: boolean }>(
      `/api/threads/${parentId}/queue`,
    );
    expect(queueRes.status).toBe(200);
    expect(queueRes.data.items.map((i) => i.id)).toEqual([qA.data.item.id, qB.data.item.id]);
    expect(queueRes.data.items.some((i) => i.prompt.includes('[SUBTASK_EVENT]'))).toBe(false);

    const detailRes = await apiJson<{ queueItems: ThreadQueueItemPayload[] }>(
      `/api/tasks/${parentId}`,
    );
    expect(detailRes.data.queueItems.map((i) => i.id)).toEqual([qA.data.item.id, qB.data.item.id]);

    // 2. Atomic reorder swaps [qB, qA] without touching [SUBTASK_EVENT]
    const reorderRes = await apiJson<{ items: ThreadQueueItemPayload[] }>(
      `/api/threads/${parentId}/queue/reorder`,
      {
        method: 'POST',
        body: { orderedIds: [qB.data.item.id, qA.data.item.id] },
      },
    );
    expect(reorderRes.status).toBe(200);
    expect(reorderRes.data.items.map((i) => i.id)).toEqual([qB.data.item.id, qA.data.item.id]);

    // 3. User interrupt pauses ONLY user items — [SUBTASK_EVENT] stays 'queued' in DB!
    const intRes = await apiJson<{ ok: boolean }>(`/api/tasks/${parentId}/interrupt`, {
      method: 'POST',
    });
    expect(intRes.status).toBe(200);
    const dbAfterInterrupt = await server.dbHandle.db
      .select()
      .from(threadQueueItems)
      .where(eq(threadQueueItems.taskId, parentId));
    const sysRow = dbAfterInterrupt.find((r) => r.prompt.startsWith('[SUBTASK_EVENT]'));
    const userRows = dbAfterInterrupt.filter((r) => !r.prompt.startsWith('[SUBTASK_EVENT]'));
    expect(sysRow?.status).toBe('queued');
    expect(userRows).toHaveLength(2);
    expect(userRows.every((r) => r.status === 'paused')).toBe(true);

    // 4. Atomic DELETE /api/threads/:id/queue removes ONLY user items, preserving [SUBTASK_EVENT]
    const clearRes = await apiJson<{ items: ThreadQueueItemPayload[] }>(
      `/api/threads/${parentId}/queue`,
      { method: 'DELETE' },
    );
    expect(clearRes.status).toBe(200);
    expect(clearRes.data.items).toHaveLength(0);

    const dbAfterClear = await server.dbHandle.db
      .select()
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, parentId), eq(threadQueueItems.status, 'queued')));
    expect(dbAfterClear).toHaveLength(1);
    expect(dbAfterClear[0]!.prompt).toContain(childId);

    // 5. Parent calls MCP `list_tasks` -> receives pending [SUBTASK_EVENT] piggybacked mid-turn & marks it dispatched
    const mcpCall1 = await apiJson<{
      result?: {
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: { pendingSubtaskEvents?: string[]; subtaskReceipt: { eventIds: string[]; claimId: string } };
      };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'list_tasks',
          arguments: {},
        },
      },
    });
    expect(mcpCall1.status).toBe(200);
    const piggybacked = mcpCall1.data.result?.structuredContent?.pendingSubtaskEvents ?? [];
    expect(piggybacked.length).toBeGreaterThanOrEqual(1);
    expect(piggybacked.join('\n')).toContain('[SUBTASK_EVENT]');
    expect(piggybacked.join('\n')).toContain(childId);

    // Simulate losing the response in transport. Reclaiming fences the first receipt.
    const receipt = mcpCall1.data.result!.structuredContent!.subtaskReceipt;
    expect(receipt.eventIds).toEqual([sysRow!.id]);
    const rpc = (method: string, params: unknown, taskId = parentId) =>
      apiJson<{ result?: { acknowledged?: string[]; structuredContent?: { subtaskReceipt: typeof receipt } }; error?: unknown }>(
        '/api/mcp', { method: 'POST', headers: { 'x-cc-task-id': taskId }, body: { jsonrpc: '2.0', id: 203, method, params } },
      );
    const replay = await rpc('tools/call', { name: 'list_tasks', arguments: {} });
    const latest = replay.data.result!.structuredContent!.subtaskReceipt;
    expect(latest.eventIds).toEqual(receipt.eventIds);
    expect((await rpc('cc/ackSubtaskEvents', latest, childId)).data.error).toBeDefined();
    expect((await rpc('cc/ackSubtaskEvents', receipt)).data.result?.acknowledged).toEqual([]);
    expect((await rpc('cc/ackSubtaskEvents', latest)).data.result?.acknowledged).toEqual(latest.eventIds);
    expect((await rpc('cc/ackSubtaskEvents', latest)).data.result?.acknowledged).toEqual([]);
    const mcpCall2 = await apiJson<{
      result?: { structuredContent?: { pendingSubtaskEvents?: string[] } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'list_tasks',
          arguments: {},
        },
      },
    });
    expect(mcpCall2.status).toBe(200);
    expect(mcpCall2.data.result?.structuredContent?.pendingSubtaskEvents).toBeUndefined();
  });

  it('promotes a paused queued user prompt cleanly via mode="send" when task is idle without treating it as a steer interrupt', async () => {
    const taskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '空闲态发送已暂停排队消息测试',
        description: '验证空闲态点击发送队列项时走正常 send 模式而非 steer',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4',
        autoStart: true,
      },
    });
    const taskId = taskRes.data.id;
    const sesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(taskId, sesId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'ext_codex_idle_promote_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    // Queue a user follow-up while running, then interrupt so task is idle and item is paused
    const q1 = await apiJson<{ item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }>(
      `/api/threads/${taskId}/messages`,
      { method: 'POST', body: { prompt: '恢复后立即发送这条排队指令', dispatchMode: 'queue' } },
    );
    expect(q1.status).toBe(202);

    const intRes = await apiJson<{ ok: boolean }>(`/api/tasks/${taskId}/interrupt`, {
      method: 'POST',
    });
    expect(intRes.status).toBe(200);

    const steersBefore = receivedSteers.length;
    const promoteRes = await apiJson<{
      sessionId: string;
      steered: boolean;
      mode: string;
      items: ThreadQueueItemPayload[];
    }>(`/api/threads/${taskId}/queue/${q1.data.item.id}/promote`, {
      method: 'POST',
      body: {},
    });
    expect(promoteRes.status).toBe(200);
    expect(promoteRes.data.mode).toBe('send');
    expect(promoteRes.data.steered).toBe(false);
    expect(promoteRes.data.items).toHaveLength(0);
    expect(receivedSteers.slice(steersBefore)).toHaveLength(0);
  });

  it('delivers sub-agent send_session_message ([CROSS_SESSION_MESSAGE]) live mid-turn via session.steer on a running Codex main session and marks session_messages delivered', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Codex 主会话实时接收子 Agent 跨会话消息',
        description: '主会话运行中实时接收子 Agent 的 send_session_message',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'ext_codex_parent_cross_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const disp = await apiJson<{
      result?: { structuredContent?: { subtaskId: string; sessionId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 300,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          arguments: {
            role: 'designer',
            title: '子任务设计者',
            goal: '完成设计并通过 send_session_message 回传选稿结论',
            worktreeMode: 'main_dir',
          },
        },
      },
    });
    const childId = disp.data.result!.structuredContent!.subtaskId;
    const childSesId = disp.data.result!.structuredContent!.sessionId;

    const steersBefore = receivedSteers.length;
    const crossRes = await apiJson<{
      result?: {
        structuredContent?: {
          ok: boolean;
          messageId: string;
          delivery: string;
          sessionId?: string;
        };
      };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': childId, 'x-cc-session-id': childSesId },
      body: {
        jsonrpc: '2.0',
        id: 301,
        method: 'tools/call',
        params: {
          name: 'send_session_message',
          arguments: {
            targetTaskId: parentId,
            message: 'S1 设计已完成，用户选定 A「均衡阅读」，请推进实施。',
          },
        },
      },
    });
    expect(crossRes.status).toBe(200);
    const out = crossRes.data.result?.structuredContent;
    expect(out?.ok).toBe(true);
    expect(out?.delivery).toBe('steered');
    expect(out?.sessionId).toBe(parentSesId);

    const newSteers = receivedSteers.slice(steersBefore).filter((s) => s.sessionId === parentSesId);
    expect(newSteers).toHaveLength(1);
    expect(newSteers[0]!.prompt).toContain('[CROSS_SESSION_MESSAGE');
    expect(newSteers[0]!.prompt).toContain(childId);
    expect(newSteers[0]!.prompt).toContain('S1 设计已完成');

    // session_messages row must immediately reflect delivered status (never stuck in queued)
    const [msgRow] = await server.dbHandle.db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.id, out!.messageId));
    expect(msgRow?.deliveryStatus).toBe('delivered');
    expect(msgRow?.toSessionId).toBe(parentSesId);

    // Zero stuck queue rows in DB
    const dbQueued = await server.dbHandle.db
      .select()
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, parentId), eq(threadQueueItems.status, 'queued')));
    expect(dbQueued).toHaveLength(0);
  });

  it('piggybacks queued [CROSS_SESSION_MESSAGE] on parent MCP calls (including read_task_context and post_note) for non-steer harnesses and marks session_messages delivered', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Antigravity 主会话跨会话消息 MCP 捎带接收',
        description: '非 Steer 引擎在运行中调用 MCP 时即时接收排队的跨会话消息',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'antigravity',
      externalThreadId: 'ext_ag_parent_cross_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const disp = await apiJson<{
      result?: { structuredContent?: { subtaskId: string; sessionId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 310,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          arguments: {
            role: 'implementer',
            title: '实施子会话',
            goal: '汇报阻塞进展',
            worktreeMode: 'main_dir',
          },
        },
      },
    });
    const childId = disp.data.result!.structuredContent!.subtaskId;

    const crossRes = await apiJson<{
      result?: { structuredContent?: { ok: boolean; messageId: string; delivery: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': childId },
      body: {
        jsonrpc: '2.0',
        id: 311,
        method: 'tools/call',
        params: {
          name: 'send_session_message',
          arguments: {
            targetTaskId: parentId,
            message: '实施子会话交回待选稿状态，请主会话知悉。',
          },
        },
      },
    });
    expect(crossRes.status).toBe(200);
    const msgId = crossRes.data.result!.structuredContent!.messageId;
    expect(crossRes.data.result!.structuredContent!.delivery).toBe('queued');

    // Parent calls post_note mid-turn -> receives pending [CROSS_SESSION_MESSAGE] piggybacked & marks session_messages delivered
    const noteCall = await apiJson<{
      result?: { structuredContent?: { pendingSubtaskEvents?: string[] } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId, 'x-cc-session-id': parentSesId },
      body: {
        jsonrpc: '2.0',
        id: 312,
        method: 'tools/call',
        params: {
          name: 'post_note',
          arguments: {
            summary: '主控巡检子任务进度',
          },
        },
      },
    });
    expect(noteCall.status).toBe(200);
    const piggybacked = noteCall.data.result?.structuredContent?.pendingSubtaskEvents ?? [];
    expect(piggybacked.length).toBe(1);
    expect(piggybacked[0]).toContain('[CROSS_SESSION_MESSAGE');
    expect(piggybacked[0]).toContain('实施子会话交回待选稿状态');

    const [msgRow] = await server.dbHandle.db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.id, msgId));
    expect(msgRow?.deliveryStatus).toBe('delivered');
    expect(msgRow?.toSessionId).toBe(parentSesId);
  });

  it('steers send_task_message live mid-turn on Codex without clobbering same-harness child role model, and flushes multiple approval-held messages upon ask_human approval', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Codex 总控同引擎不同模型子任务发信测试',
        description: '总控 gpt-5.4 向子任务 gpt-5.4-mini 发送补充核对点',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'ext_codex_parent_stm_1',
    });

    const child = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        parentTaskId: parentId,
        role: 'designer',
        title: '梳理场景并对比两套双端设计',
        description: '输出设计样稿',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4-mini',
        autoStart: true,
      },
    });
    const childId = child.data.id;
    const childSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    sendHostEvent(childId, childSesId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'ext_codex_child_stm_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    // 1. Live running Codex child with no blocking approval -> send_task_message steers immediately and preserves child model!
    const steersBeforeLive = receivedSteers.length;
    const liveSend = await apiJson<{
      result?: {
        structuredContent?: {
          ok: boolean;
          steered?: boolean;
          queued?: boolean;
          model: string;
        };
      };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': parentId },
      body: {
        jsonrpc: '2.0',
        id: 320,
        method: 'tools/call',
        params: {
          name: 'send_task_message',
          arguments: {
            targetTaskId: childId,
            prompt: '补充基线核对点，沿用已确认计划。',
          },
        },
      },
    });
    expect(liveSend.status).toBe(200);
    expect(liveSend.data.result?.structuredContent?.ok).toBe(true);
    expect(liveSend.data.result?.structuredContent?.steered).toBe(true);
    expect(liveSend.data.result?.structuredContent?.queued).not.toBe(true);
    expect(liveSend.data.result?.structuredContent?.model).toBe('gpt-5.4-mini');

    const [childAfterLive] = await server.dbHandle.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, childId));
    expect(childAfterLive?.model).toBe('gpt-5.4-mini');

    const liveSteers = receivedSteers
      .slice(steersBeforeLive)
      .filter((s) => s.sessionId === childSesId);
    expect(liveSteers).toHaveLength(1);
    expect(liveSteers[0]!.prompt).toContain('补充基线核对点');

    // 2. Child enters ask_human gate and settles turn -> two send_task_message calls queue behind approval without polluting user QueueTray, then BOTH flush as soon as user approves!
    const askRes = await apiJson<{
      result?: { structuredContent?: { approvalId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': childId, 'x-cc-session-id': childSesId },
      body: {
        jsonrpc: '2.0',
        id: 321,
        method: 'tools/call',
        params: {
          name: 'ask_human',
          arguments: {
            question: '选择 A 均衡阅读还是 B 紧凑浏览？',
          },
        },
      },
    });
    const approvalId = askRes.data.result!.structuredContent!.approvalId;
    sendHostEvent(childId, childSesId, 'status', { status: 'idle', turn: 'completed' });
    await new Promise((r) => setTimeout(r, 40));

    for (const [idx, text] of [
      '审批后补充点 ①：核对收件箱状态区分',
      '审批后补充点 ②：持续推进并在收到真实选择后更新交付',
    ].entries()) {
      const qSend = await apiJson<{
        result?: { structuredContent?: { ok: boolean; queued?: boolean } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentId },
        body: {
          jsonrpc: '2.0',
          id: 322 + idx,
          method: 'tools/call',
          params: {
            name: 'send_task_message',
            arguments: {
              targetTaskId: childId,
              prompt: text,
            },
          },
        },
      });
      expect(qSend.status).toBe(200);
      expect(qSend.data.result?.structuredContent?.queued).toBe(true);
    }

    // Internal agent send_task_message rows must NOT pollute the human QueueTray endpoint
    const userQueueWhileHeld = await apiJson<{ items: ThreadQueueItemPayload[] }>(
      `/api/threads/${childId}/queue`,
    );
    expect(userQueueWhileHeld.data.items).toHaveLength(0);

    // User approves ask_human -> child resumes AND flushes both held agent follow-ups without leaving #2 stuck!
    const decideRes = await apiJson<{ ok: boolean }>(`/api/approvals/${approvalId}/decide`, {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    expect(decideRes.status).toBe(200);

    await vi.waitFor(
      async () => {
        const remaining = await server.dbHandle.db
          .select()
          .from(threadQueueItems)
          .where(and(eq(threadQueueItems.taskId, childId), eq(threadQueueItems.status, 'queued')));
        expect(remaining).toHaveLength(0);
      },
      { timeout: 3_000, interval: 25 },
    );
  });

  it('auto-drains queued messages when a running session settles directly via status="released"', async () => {
    const target = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '直接 released 释放锁后的排队排空验证',
        description: '验证从 running 直接收到 status=released 时不会遗留孤儿排队消息',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const targetId = target.data.id;
    const firstSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    sendHostEvent(targetId, firstSesId, 'status', {
      status: 'ready',
      harness: 'antigravity',
      externalThreadId: 'ext_ag_direct_release_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const sender = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '发送方子会话',
        description: '发跨会话通知',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-5.4',
        autoStart: false,
      },
    });

    const crossRes = await apiJson<{
      result?: { structuredContent?: { ok: boolean; delivery: string; messageId: string } };
    }>('/api/mcp', {
      method: 'POST',
      headers: { 'x-cc-task-id': sender.data.id },
      body: {
        jsonrpc: '2.0',
        id: 330,
        method: 'tools/call',
        params: {
          name: 'send_session_message',
          arguments: {
            targetTaskId: targetId,
            message: '子会话已完成检查，请在释放后立即唤醒主会话。',
          },
        },
      },
    });
    expect(crossRes.data.result?.structuredContent?.delivery).toBe('queued');

    const startsBeforeRelease = receivedStarts.length;
    // Host emits status="released" directly without a prior status="idle"
    sendHostEvent(targetId, firstSesId, 'status', {
      status: 'released',
      reason: 'process_exit',
      harness: 'antigravity',
      externalThreadId: 'ext_ag_direct_release_1',
    });

    await vi.waitFor(
      () => {
        const resumed = receivedStarts
          .slice(startsBeforeRelease)
          .filter((s) => s.taskId === targetId);
        expect(resumed).toHaveLength(1);
        expect(resumed[0]!.initialPrompt).toContain('[CROSS_SESSION_MESSAGE');
        expect(resumed[0]!.initialPrompt).toContain('子会话已完成检查');
      },
      { timeout: 3_000, interval: 25 },
    );
  });
});
