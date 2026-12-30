import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { createDb } from '../src/db/index.js';
import {
  externalSessions,
  hostEvents,
  hosts,
  modelCatalogs,
  projects,
  sessions,
  tasks,
} from '../src/db/schema.js';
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

describe('Zombie duplicate Codex takeover reconciliation, concurrency lock & host-restart cleanup', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let projectId = '';

  const startedModels: string[] = [];
  let sessionStartCount = 0;
  let inFlightCheckLocks = 0;
  let maxConcurrentCheckLocks = 0;
  let checkLockBatchDeadline = 0;

  async function mcpTakeover(externalSessionId: string, args: Record<string, unknown>) {
    const response = await fetch(`${server.url}/api/mcp/host`, {
      method: 'POST',
      headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: externalSessionId, method: 'tools/call', params: {
          name: 'takeover_external_session',
          arguments: { externalSessionId, prompt: 'Review the current work', harness: 'codex', ...args },
        },
      }),
    });
    return response.json() as Promise<{
      error?: { message: string };
      result?: { structuredContent: { taskId: string; cwd: string } };
    }>;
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

  async function connectHostSocket(lastSeq: number): Promise<WebSocket> {
    if (hostWs) {
      hostWs.close();
      await new Promise((r) => setTimeout(r, 40));
    }
    const wsUrl = server.url.replace(/^http/, 'ws') + '/ws/host';
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('open', () => {
        ws.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'ZOMBIE-REPRO-HOST',
              os: 'windows',
              arch: 'amd64',
              version: '0.3.1',
              capabilities: ['models.catalog', 'external.read'],
              defaultCloneRoot: 'E:\\githome',
              lastSeq,
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  version: '0.162.1',
                  credentialDir: 'C:\\Users\\KSG\\.codex',
                  credentialPresent: true,
                },
              ],
            }),
          ),
        );
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
        } else if (frame.type === 'external.scan') {
          ws.send(JSON.stringify(createWSFrame('external.report', { items: [] }, { id: frame.id })));
        } else if (frame.type === 'external.check_lock') {
          inFlightCheckLocks++;
          if (inFlightCheckLocks > maxConcurrentCheckLocks) {
            maxConcurrentCheckLocks = inFlightCheckLocks;
          }
          if (checkLockBatchDeadline === 0) {
            checkLockBatchDeadline = Date.now() + 80;
          }
          const delayMs = Math.max(5, checkLockBatchDeadline - Date.now());
          setTimeout(() => {
            inFlightCheckLocks--;
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  { ok: true, data: { found: true, activeWriting: false } },
                  { id: frame.id },
                ),
              ),
            );
          }, delayMs);
        } else if (frame.type === 'external.read') {
          setTimeout(() => {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'external.report',
                  {
                    ok: true,
                    data: {
                      path: 'C:\\Users\\KSG\\.codex\\sessions\\2026\\12\\08\\rollout.jsonl',
                      content: '{"type":"event_msg","payload":{"type":"user_message","message":"hi"}}\n',
                      size: 64,
                      truncated: false,
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          }, 40);
        } else if (frame.type === 'git.worktree.files') {
          ws.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          sessionStartCount++;
          startedModels.push(String(p.model ?? ''));
          setTimeout(() => {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: p.sessionId, externalThreadId: p.resumeThreadId || 'thr-1' } },
                  { id: frame.id },
                ),
              ),
            );
          }, 40);
        } else if (frame.type === 'session.send') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          ws.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId } }, { id: frame.id }),
            ),
          );
        }
      });
    });

    hostWs = ws;
    return ws;
  }

  beforeAll(async () => {
    // 1. Pre-seed a PGlite DB with the exact production zombie state BEFORE starting Cloud
    const dbHandle = await createDb('pglite://memory');
    await dbHandle.ensureSchema();

    // Boot temporary server to bootstrap owner + pair host, then close and seed zombies before restarting
    const firstBoot = await startCloudServer({
      port: 0,
      dbHandle,
      bootstrapToken: 'test-bootstrap-zombie',
      sessionSecret: 'test-secret-zombie-0123456789abcdef',
    });
    server = firstBoot;

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-zombie', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-zombie',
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
      body: { labelHint: 'ZOMBIE-REPRO-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'ZOMBIE-REPRO-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.1',
        defaultCloneRoot: 'E:\\githome',
      },
    });
    hostId = paired.data.hostId;
    deviceToken = paired.data.deviceToken;
    await firstBoot.close();

    // Seed project, 1 finished external Codex session, 7 zombie running/failed-session takeover tasks,
    // plus 1 real task stuck at running whose session already went idle.
    projectId = 'prj_tuilan_poc';
    await dbHandle.db.insert(projects).values({
      id: projectId,
      hostId,
      name: 'tuilan-code-recall-poc',
      repoPath: 'E:\\githome\\tuilan-code-recall-poc',
      defaultBranch: 'main',
      safeCommandsJson: [],
    });

    await dbHandle.db.insert(modelCatalogs).values({
      id: 'mcat_codex_live',
      hostId,
      harness: 'codex',
      modelsJson: [
        { __catalogMeta: { source: 'live_rpc', installed: true, authenticated: true, defaultModel: 'gpt-5.3-codex', defaultEffort: 'high' } },
        { id: 'gpt-5.3-codex', displayName: 'gpt-5.3-codex', isDefault: true, efforts: ['low', 'medium', 'high'] },
      ],
    });

    const zombieExtId = '01a2535c-b8b6-7af2-8be1-6fb7e1511727';
    await dbHandle.db.insert(externalSessions).values({
      id: 'ext_a28a65d3c48e',
      hostId,
      harness: 'codex',
      externalId: zombieExtId,
      title: 'Read Codex goal objective',
      cwd: 'E:\\githome\\tuilan-code-recall-poc',
      updatedAtExt: new Date('2026-12-08T01:55:26Z'),
      activeWriting: false,
      summaryJson: { takenOverTaskId: 't-zombie-0' },
    });

    for (let i = 0; i < 7; i++) {
      const tid = `t-zombie-${i}`;
      const sid = `ses_zombie_${i}`;
      await dbHandle.db.insert(tasks).values({
        id: tid,
        projectId,
        hostId,
        title: '[接管] Read Codex goal objective',
        description: '继续接管',
        status: 'running',
        mode: 'main_dir',
        branchName: 'main',
        worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
        baseBranch: 'main',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        source: 'external_takeover',
        originKind: 'managed',
        originExternalId: null,
        sourceRefJson: { externalId: zombieExtId, externalSessionId: 'ext_a28a65d3c48e', forced: false },
      });
      await dbHandle.db.insert(sessions).values({
        id: sid,
        taskId: tid,
        hostId,
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        externalThreadId: zombieExtId,
        status: 'failed',
        endedAt: new Date('2026-12-08T01:58:35Z'),
      });
      await dbHandle.db.insert(hostEvents).values({
        id: `uev_z_${i}`,
        hostId,
        seq: -1000 - i,
        sessionId: sid,
        taskId: tid,
        eventType: 'message',
        payloadJson: { role: 'user', text: '已从本机外部会话接管' },
      });
    }

    // Real non-empty task stuck at 'running' while its only session is already 'idle'
    await dbHandle.db.insert(tasks).values({
      id: 't-real-idle',
      projectId,
      hostId,
      title: 'Real completed task',
      description: 'Do real work',
      status: 'running',
      mode: 'worktree',
      branchName: 'feat/real',
      worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      source: 'manual',
    });
    await dbHandle.db.insert(sessions).values({
      id: 'ses_real_idle',
      taskId: 't-real-idle',
      hostId,
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      status: 'idle',
    });
    await dbHandle.db.insert(hostEvents).values({
      id: 'hev_real_1',
      hostId,
      seq: 1,
      sessionId: 'ses_real_idle',
      taskId: 't-real-idle',
      eventType: 'message',
      payloadJson: { role: 'assistant', text: 'Done!' },
    });

    // 2. Restart Cloud on the same dbHandle — startup reconciliation should clean all 7 zombies!
    server = await startCloudServer({
      port: 0,
      dbHandle,
      bootstrapToken: 'test-bootstrap-zombie',
      sessionSecret: 'test-secret-zombie-0123456789abcdef',
    });
    await connectHostSocket(0);
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
    await server?.dbHandle.close();
  });

  it('prunes all 7 failed 0-turn zombie takeover tasks on startup, unmasks the real finished external session, and reconciles stuck running tasks', async () => {
    const taskRes = await apiJson<{ items: Array<{ id: string; title: string; status: string }> }>('/api/tasks');
    expect(taskRes.status).toBe(200);

    const zombieTasks = taskRes.data.items.filter((t) => t.title.includes('Read Codex goal objective'));
    expect(zombieTasks).toHaveLength(0);

    const realTask = taskRes.data.items.find((t) => t.id === 't-real-idle');
    expect(realTask).toBeDefined();
    expect(realTask?.status).toBe('review');

    const extRes = await apiJson<{
      items: Array<{ id: string; title: string; activeWriting: boolean; takenOverTaskId: string | null }>;
    }>('/api/external-sessions');
    const goalExt = extRes.data.items.find((e) => e.id === 'ext_a28a65d3c48e');
    expect(goalExt).toBeDefined();
    expect(goalExt?.activeWriting).toBe(false);
    expect(goalExt?.takenOverTaskId).toBeNull();
  });

  it('serializes 5 concurrent takeover requests for the same external session into 1 single task using live modelCatalog default', async () => {
    const extRowId = 'ext_concurrent_1';
    const extThreadId = '01a29999-aaaa-7777-8888-111122223333';
    await server.dbHandle.db.insert(externalSessions).values({
      id: extRowId,
      hostId,
      harness: 'codex',
      externalId: extThreadId,
      title: 'Concurrent takeover target',
      cwd: 'E:\\githome\\tuilan-code-recall-poc',
      updatedAtExt: new Date('2026-12-08T10:00:00Z'),
      activeWriting: false,
      summaryJson: {},
    });

    sessionStartCount = 0;
    startedModels.length = 0;
    inFlightCheckLocks = 0;
    maxConcurrentCheckLocks = 0;
    checkLockBatchDeadline = 0;

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        apiJson<{ ok: boolean; taskId: string }>(`/api/external-sessions/${extRowId}/takeover`, {
          method: 'POST',
          body: { initialPrompt: `Concurrent prompt ${idx}` },
        }),
      ),
    );

    for (const r of results) {
      expect(r.status).toBe(201);
      expect(r.data.ok).toBe(true);
    }
    const uniqueTaskIds = new Set(results.map((r) => r.data.taskId));
    expect(uniqueTaskIds.size).toBe(1);
    expect(maxConcurrentCheckLocks).toBe(1);
    expect(sessionStartCount).toBe(1);
    // Must pick live model catalog default ('gpt-5.3-codex'), NOT hardcoded legacy 'gpt-6.2-sol'
    expect(startedModels[0]).toBe('gpt-5.3-codex');

    const taskRes = await apiJson<{ items: Array<{ id: string; originExternalId?: string | null }> }>('/api/tasks');
    const matched = taskRes.data.items.filter((t) => t.originExternalId === extThreadId);
    expect(matched).toHaveLength(1);
  });

  it('rejects reuse of a cancelled task before changing it or starting another executor', async () => {
    const db = server.dbHandle.db;
    const extId = 'ext_w9_cancelled';
    const thread = 'w9-cancelled-thread';
    const cwd = 'E:\\githome\\tuilan-code-recall-poc';
    const taskId = 't-w9-cancelled';
    await db.insert(externalSessions).values({
      id: extId, hostId, harness: 'codex', externalId: thread, cwd,
      title: 'Cancelled external session', updatedAtExt: new Date(),
    });
    const [cancelled] = await db.insert(tasks).values({
      id: taskId, projectId, hostId, title: 'Cancelled external task', status: 'cancelled',
      lifecycleState: 'settled', originExternalId: thread, worktreePath: cwd, harness: 'codex',
    }).returning();
    const before = sessionStartCount;
    const result = await mcpTakeover(extId, { harness: 'claude', cwd: 'src' });
    expect(result.error?.message).toContain('TASK_CANCELLED');
    expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]).toEqual(cancelled);
    expect(await db.select().from(sessions).where(eq(sessions.taskId, taskId))).toHaveLength(0);
    expect(sessionStartCount).toBe(before);
  });

  it('checks the same registered project scope before creating or reusing takeover tasks', async () => {
    const db = server.dbHandle.db;
    const repo = 'E:\\githome\\tuilan-code-recall-poc';
    const ownTree = 'E:\\githome\\.cc-worktrees\\tuilan-code-recall-poc-t-1';
    const otherRepo = `${repo}-admin`;
    const otherTree = 'E:\\githome\\.cc-worktrees\\tuilan-code-recall-poc-admin-t-2';
    const extId = 'ext_w9_cwd';
    await db.insert(projects).values({ id: 'prj_w9_other', hostId, name: 'Admin', repoPath: otherRepo });
    await db.insert(tasks).values([
      { id: 't-w9-tree', projectId, hostId, title: 'Own worktree', mode: 'worktree', worktreePath: ownTree },
      { id: 't-w9-admin', projectId: 'prj_w9_other', hostId, title: 'Admin worktree', mode: 'worktree', worktreePath: otherTree },
    ]);
    await db.insert(externalSessions).values([
      {
        id: extId, hostId, harness: 'codex', externalId: 'w9-cwd-thread', cwd: `${ownTree}\\src`,
        title: 'Registered worktree session', updatedAtExt: new Date(),
      },
      {
        id: 'ext_w9_unregistered', hostId, harness: 'codex', externalId: 'w9-unregistered-thread', cwd: 'E:\\outside',
        title: 'Unregistered workspace session', updatedAtExt: new Date(),
      },
    ]);
    const projectCount = (await db.select({ id: projects.id }).from(projects)).length;
    const taskCount = (await db.select({ id: tasks.id }).from(tasks)).length;
    const starts = sessionStartCount;
    for (const cwd of [otherRepo, `${otherTree}\\src`, `${repo}\\.git`, '..\\other', 123, '  ']) {
      expect((await mcpTakeover(extId, { cwd })).error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    }
    expect((await mcpTakeover('ext_w9_unregistered', { cwd: repo })).error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    expect(await db.select({ id: projects.id }).from(projects)).toHaveLength(projectCount);
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(taskCount);
    expect(sessionStartCount).toBe(starts);

    const cwd = `${ownTree}\\src`;
    const created = await mcpTakeover(extId, { cwd });
    expect(created.error).toBeUndefined();
    const receipt = created.result!.structuredContent;
    expect(receipt.cwd).toBe(cwd);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, receipt.taskId));
    expect(task).toMatchObject({ projectId, worktreePath: cwd });
    expect(sessionStartCount).toBe(starts + 1);

    const reused = await mcpTakeover(extId, { cwd: otherTree, harness: 'claude' });
    expect(reused.error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    expect((await db.select().from(tasks).where(eq(tasks.id, receipt.taskId)))[0]).toEqual(task);
    expect(sessionStartCount).toBe(starts + 1);
  });

  it('reconciles orphaned running sessions/tasks to review when cc-host restarts as a fresh OS process (lastSeq=0 while lastAckSeq>0)', async () => {
    // Simulate a running task whose host already emitted events (lastAckSeq = 42)
    await server.dbHandle.db
      .update(hosts)
      .set({ lastAckSeq: 42 })
      .where(eq(hosts.id, hostId));

    await server.dbHandle.db.insert(tasks).values({
      id: 't-orphaned-host-restart',
      projectId,
      hostId,
      title: 'Orphaned across host restart',
      description: 'Still running before host reboot',
      status: 'running',
      mode: 'worktree',
      branchName: 'feat/orphan',
      worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      source: 'manual',
    });
    await server.dbHandle.db.insert(sessions).values({
      id: 'ses_orphaned_restart',
      taskId: 't-orphaned-host-restart',
      hostId,
      harness: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      status: 'running',
    });

    // Reconnect host with lastSeq = 0 (fresh cc-host process with zero in-memory child processes)
    await connectHostSocket(0);
    await new Promise((r) => setTimeout(r, 120));

    const taskRes = await apiJson<{ items: Array<{ id: string; status: string }> }>('/api/tasks');
    const t = taskRes.data.items.find((x) => x.id === 't-orphaned-host-restart');
    expect(t?.status).toBe('review');

    const [ses] = await server.dbHandle.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'ses_orphaned_restart'))
      .limit(1);
    expect(ses?.status).toBe('interrupted');

    const notices = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, 't-orphaned-host-restart'));
    const restartNotice = notices.find(
      (ev) =>
        ev.eventType === 'status' &&
        (ev.payloadJson as Record<string, unknown> | null)?.kind === 'host_interrupted',
    );
    expect(restartNotice).toBeDefined();
    expect((restartNotice?.payloadJson as Record<string, unknown>)?.reason).toBe('host_process_restarted');
    expect(String((restartNotice?.payloadJson as Record<string, unknown>)?.text ?? '')).toContain('cc-host');
  });

  it('detects cc-host restart even when fresh process sends lastSeq=1 (after host_started) while lastAckSeq>1, and does not falsely interrupt on same-process reconnect (lastSeq>=lastAckSeq)', async () => {
    await server.dbHandle.db
      .update(hosts)
      .set({ lastAckSeq: 120 })
      .where(eq(hosts.id, hostId));

    await server.dbHandle.db.insert(tasks).values({
      id: 't-orphaned-seq1-restart',
      projectId,
      hostId,
      title: 'Orphaned across real cc-host restart (lastSeq=1)',
      description: 'Running when cc-host restarted and emitted host_started as seq 1',
      status: 'running',
      mode: 'worktree',
      branchName: 'feat/orphan-seq1',
      worktreePath: 'E:\\githome\\tuilan-code-recall-poc',
      baseBranch: 'main',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      source: 'manual',
    });
    await server.dbHandle.db.insert(sessions).values({
      id: 'ses_orphaned_seq1',
      taskId: 't-orphaned-seq1-restart',
      hostId,
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      status: 'running',
    });

    // 1. Same-process reconnect (lastSeq=120 >= lastAckSeq=120) must keep session running
    await connectHostSocket(120);
    await new Promise((r) => setTimeout(r, 120));

    let [ses] = await server.dbHandle.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'ses_orphaned_seq1'))
      .limit(1);
    expect(ses?.status).toBe('running');

    // 2. Fresh process restart (lastSeq=1 < lastAckSeq=120) must interrupt + notify timeline
    await connectHostSocket(1);
    await new Promise((r) => setTimeout(r, 120));

    const taskRes = await apiJson<{ items: Array<{ id: string; status: string }> }>('/api/tasks');
    const t = taskRes.data.items.find((x) => x.id === 't-orphaned-seq1-restart');
    expect(t?.status).toBe('review');

    [ses] = await server.dbHandle.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, 'ses_orphaned_seq1'))
      .limit(1);
    expect(ses?.status).toBe('interrupted');

    const notices = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, 't-orphaned-seq1-restart'));
    const restartNotices = notices.filter(
      (ev) =>
        ev.eventType === 'status' &&
        (ev.payloadJson as Record<string, unknown> | null)?.kind === 'host_interrupted',
    );
    expect(restartNotices).toHaveLength(1);
    expect((restartNotices[0]?.payloadJson as Record<string, unknown>)?.reason).toBe('host_process_restarted');
  });
});
