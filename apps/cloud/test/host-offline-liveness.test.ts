import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { createDb } from '../src/db/index.js';
import { approvals, externalSessions, hostEvents, hosts, projects, sessions, tasks } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const m = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Host Offline Liveness, Stale DB State & Session Reconciliation', () => {
  let server: RunningCloudServer;
  let sessionCookie = '';
  let csrfToken = '';

  async function apiJson<T = unknown>(
    p: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      cookie: `${sessionCookie}; cc_csrf=${csrfToken}`,
    };
    if (opts.method && opts.method !== 'GET') {
      headers['x-csrf-token'] = csrfToken;
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${server.url}${p}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => null)) as T };
  }

  async function pairHost(name: string): Promise<{ hostId: string; deviceToken: string }> {
    const pc = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: name },
    });
    expect(pc.status).toBe(201);
    const pairRes = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pc.data.code,
        name,
        os: 'windows',
        arch: 'amd64',
        version: '0.3.7',
      }),
    });
    expect(pairRes.status).toBe(201);
    return (await pairRes.json()) as { hostId: string; deviceToken: string };
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      rateLimitMax: 500,
      hubOptions: {
        pingIntervalMs: 80,
        hostLivenessTimeoutMs: 260,
        clientLivenessTimeoutMs: 5_000,
      },
      offlineTaskGraceMs: 250,
    });

    const b1 = await fetch(`${server.url}/api/auth/bootstrap/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: server.bootstrapToken,
        username: 'owner',
      }),
    });
    const b1Data = (await b1.json()) as { userId: string; totpSecret: string };
    const b2 = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: server.bootstrapToken,
        userId: b1Data.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: b1Data.totpSecret,
        totpCode: generateTotpCode(b1Data.totpSecret),
      }),
    });
    sessionCookie = extractCookie(b2.headers.get('set-cookie'), 'cc_session') ?? '';
    const b2Data = (await b2.json()) as { csrfToken: string };
    csrfToken = b2Data.csrfToken;
    expect(sessionCookie).toContain('cc_session=');
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  it('never reports stale DB hosts.online=true or external activeWriting=true when no host WebSocket is connected', async () => {
    const { hostId } = await pairHost('Stale-DB-Win11');

    // Simulate stale DB rows left behind after a crash/race (online=true, activeWriting=true, NO live WS)
    await server.dbHandle.db
      .update(hosts)
      .set({ online: true, lastSeenAt: new Date(Date.now() - 9 * 3600_000) })
      .where(eq(hosts.id, hostId));
    await server.dbHandle.db.insert(externalSessions).values({
      id: 'ext_stale_offline_1',
      hostId,
      harness: 'codex',
      externalId: 'stale-codex-001',
      title: 'Stale Active Codex Thread',
      cwd: 'E:\\githome\\demo',
      updatedAtExt: new Date(Date.now() - 9 * 3600_000),
      activeWriting: true,
      summaryJson: { snippet: 'Last turn before shutdown' },
    });

    const hostRes = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
    expect(hostRes.status).toBe(200);
    const h = hostRes.data.items.find((it) => it.id === hostId);
    expect(h?.online).toBe(false);

    const extRes = await apiJson<{ items: Array<{ id: string; activeWriting: boolean }> }>(
      `/api/external-sessions?hostId=${hostId}`,
    );
    expect(extRes.status).toBe(200);
    const ext = extRes.data.items.find((it) => it.id === 'ext_stale_offline_1');
    expect(ext?.activeWriting).toBe(false);

    const prevRes = await apiJson<{ online: boolean; item: { activeWriting: boolean } }>(
      '/api/external-sessions/ext_stale_offline_1/preview',
    );
    expect(prevRes.status).toBe(200);
    expect(prevRes.data.online).toBe(false);
    expect(prevRes.data.item.activeWriting).toBe(false);
  });

  it('clears activeWriting immediately on disconnect, prevents heartbeat race from leaving hosts.online=true, and reconciles running managed tasks after grace period', async () => {
    const { hostId, deviceToken } = await pairHost('Disconnect-Race-Win11');

    // Connect a browser client WS to observe host.status & task.updated broadcasts
    const clientEvents: WSFrame[] = [];
    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { cookie: sessionCookie },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    clientWs.on('message', (raw) => {
      try {
        clientEvents.push(JSON.parse(raw.toString()) as WSFrame);
      } catch {
        // ignore
      }
    });

    // Connect mock host WS
    const hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      hostWs.once('open', () => resolve());
      hostWs.once('error', reject);
    });
    hostWs.send(
      JSON.stringify(
        createWSFrame('host.hello', {
          hostId,
          name: 'Disconnect-Race-Win11',
          os: 'windows',
          arch: 'amd64',
          version: '0.3.7',
          lastSeq: 0,
          capabilities: ['external.read_range'],
          clis: [],
        }),
      ),
    );

    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null));

    // Seed an activeWriting external session + a running managed task & live session
    await server.dbHandle.db.insert(externalSessions).values({
      id: 'ext_live_disconnect_1',
      hostId,
      harness: 'codex',
      externalId: 'live-codex-001',
      title: 'Live Codex Before Disconnect',
      cwd: 'E:\\githome\\demo',
      updatedAtExt: new Date(),
      activeWriting: true,
      summaryJson: {},
    });
    await server.dbHandle.db.insert(projects).values({
      id: 'prj_disconnect_1',
      hostId,
      name: 'demo',
      repoPath: 'E:\\githome\\demo',
      defaultBranch: 'main',
      safeCommandsJson: [],
    });
    await server.dbHandle.db.insert(tasks).values({
      id: 't_running_disconnect_1',
      projectId: 'prj_disconnect_1',
      hostId,
      title: 'Managed Running Task Before Disconnect',
      description: 'Run long build',
      status: 'running',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      mode: 'worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'web',
      originKind: 'managed',
    });
    await server.dbHandle.db.insert(sessions).values({
      id: 'ses_running_disconnect_1',
      taskId: 't_running_disconnect_1',
      hostId,
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      status: 'running',
    });

    // Sanity check: while connected, host is online and external session is activeWriting
    const beforeHosts = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
    expect(beforeHosts.data.items.find((it) => it.id === hostId)?.online).toBe(true);
    const beforeExts = await apiJson<{ items: Array<{ id: string; activeWriting: boolean }> }>(
      `/api/external-sessions?hostId=${hostId}`,
    );
    expect(beforeExts.data.items.find((it) => it.id === 'ext_live_disconnect_1')?.activeWriting).toBe(true);

    // Trigger an in-flight host.heartbeat right before abruptly closing the host WS (tests DB write race!)
    hostWs.send(
      JSON.stringify(
        createWSFrame('host.heartbeat', {
          hostId,
          metrics: { cpuPercent: 10, memUsedBytes: 100, memTotalBytes: 1000, diskFreeBytes: 1000, activeSessions: 1, activePtys: 0, awakeInhibited: false },
        }),
      ),
    );
    hostWs.close();

    // Wait for host.status { online: false } broadcast & DB reconciliation
    await waitFor(async () =>
      clientEvents.some(
        (f) =>
          f.type === 'host.status' &&
          (f.payload as { hostId?: string; online?: boolean })?.hostId === hostId &&
          (f.payload as { online?: boolean })?.online === false,
      ),
    );

    // Wait slightly for serialized DB writes to flush and confirm online stays false (no heartbeat clobber)
    await waitFor(async () => {
      const [hRow] = await server.dbHandle.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
      const [eRow] = await server.dbHandle.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.id, 'ext_live_disconnect_1'))
        .limit(1);
      return hRow?.online === false && eRow?.activeWriting === false ? true : null;
    });

    const afterHosts = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
    expect(afterHosts.data.items.find((it) => it.id === hostId)?.online).toBe(false);

    // Wait for offlineTaskGraceMs (250ms) and verify running managed task/session transitioned out of running
    await waitFor(async () => {
      const [tRow] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, 't_running_disconnect_1'))
        .limit(1);
      const [sRow] = await server.dbHandle.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, 'ses_running_disconnect_1'))
        .limit(1);
      return tRow?.status === 'review' && sRow?.status === 'interrupted' ? true : null;
    }, 5_000);

    await waitFor(
      async () =>
        clientEvents.some(
          (f) =>
            f.type === 'task.updated' &&
            (f.payload as { taskId?: string; status?: string })?.taskId === 't_running_disconnect_1' &&
            (f.payload as { status?: string })?.status === 'review',
        )
          ? true
          : null,
      3_000,
    );

    clientWs.close();
  });

  it('automatically evicts a silent half-open dead host socket via ping/pong liveness timeout', async () => {
    const { hostId, deviceToken } = await pairHost('HalfOpen-Zombie-Win11');

    const hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      hostWs.once('open', () => resolve());
      hostWs.once('error', reject);
    });
    hostWs.send(
      JSON.stringify(
        createWSFrame('host.hello', {
          hostId,
          name: 'HalfOpen-Zombie-Win11',
          os: 'windows',
          arch: 'amd64',
          version: '0.3.7',
          lastSeq: 0,
          capabilities: [],
          clis: [],
        }),
      ),
    );
    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null));

    await server.dbHandle.db.insert(externalSessions).values({
      id: 'ext_halfopen_1',
      hostId,
      harness: 'codex',
      externalId: 'halfopen-codex-001',
      title: 'Codex Session On Sleeping PC',
      cwd: 'E:\\githome\\demo',
      updatedAtExt: new Date(),
      activeWriting: true,
      summaryJson: {},
    });

    // Freeze the underlying TCP stream so the client neither sends FIN nor answers RFC 6455 pings
    const rawSocket = (hostWs as unknown as { _socket?: { pause: () => void; resume: () => void } })._socket;
    expect(rawSocket).toBeTruthy();
    rawSocket!.pause();

    // HostHub liveness watchdog (hostLivenessTimeoutMs=260ms, pingIntervalMs=80ms) must evict it cleanly
    await waitFor(async () => (!server.hub.isHostOnline(hostId) ? true : null), 3_000);
    await waitFor(async () => {
      const [hRow] = await server.dbHandle.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
      const [eRow] = await server.dbHandle.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.id, 'ext_halfopen_1'))
        .limit(1);
      return hRow?.online === false && eRow?.activeWriting === false ? true : null;
    }, 3_000);

    rawSocket!.resume();
    hostWs.terminate();
  });

  it('resets stale DB hosts.online and external_sessions.active_writing on Cloud server startup', async () => {
    const dbHandle = await createDb('pglite://memory');
    await dbHandle.ensureSchema();
    try {
      await dbHandle.db.insert(hosts).values({
        id: 'hst_reboot_stale',
        name: 'Reboot-Stale-Host',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.7',
        tokenHash: 'hash_reboot_stale',
        online: true,
        lastAckSeq: 0,
        metricsJson: {},
        clisJson: [],
      });
      await dbHandle.db.insert(externalSessions).values({
        id: 'ext_reboot_stale',
        hostId: 'hst_reboot_stale',
        harness: 'codex',
        externalId: 'reboot-stale-001',
        title: 'Stale Before Cloud Restart',
        cwd: 'E:\\githome\\demo',
        updatedAtExt: new Date(),
        activeWriting: true,
        summaryJson: {},
      });

      const booted = await startCloudServer({ port: 0, dbHandle });
      try {
        const [hRow] = await dbHandle.db.select().from(hosts).where(eq(hosts.id, 'hst_reboot_stale')).limit(1);
        const [eRow] = await dbHandle.db
          .select()
          .from(externalSessions)
          .where(eq(externalSessions.id, 'ext_reboot_stale'))
          .limit(1);
        expect(hRow?.online).toBe(false);
        expect(eRow?.activeWriting).toBe(false);
      } finally {
        await booted.close();
      }
    } finally {
      await dbHandle.close();
    }
  });

  it('expires non-mcp_ approvals and converges waiting_approval tasks across offline grace, cc-host restart, manual interrupt & quota exhaustion while protecting mcp_ gates', async () => {
    const { hostId, deviceToken } = await pairHost('Waiting-Approval-Reconcile-Host');

    let pendingRpc: WSFrame | undefined;
    const connectHost = async (lastSeq: number) => {
      const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'session.approve') pendingRpc = frame;
          if (
            frame.id &&
            (frame.type === 'session.interrupt' || frame.type === 'session.close')
          ) {
            ws.send(
              JSON.stringify({
                ...createWSFrame('session.response', { ok: true }),
                id: frame.id,
              }),
            );
          }
        } catch {
          // ignore
        }
      });
      ws.send(
        JSON.stringify(
          createWSFrame('host.hello', {
            hostId,
            name: 'Waiting-Approval-Reconcile-Host',
            os: 'windows',
            arch: 'amd64',
            version: '0.4.25',
            lastSeq,
            capabilities: ['session.release_lock'],
            clis: [],
          }),
        ),
      );
      await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null));
      return ws;
    };

    let hostWs = await connectHost(0);

    await server.dbHandle.db.insert(projects).values({
      id: 'prj_wait_apr_1',
      hostId,
      name: 'wait-apr-demo',
      repoPath: 'E:\\githome\\demo',
      defaultBranch: 'main',
      safeCommandsJson: [],
    });

    // 1. Seed CLI waiting_approval task + stateless mcp_ waiting_approval task
    await server.dbHandle.db.insert(tasks).values([
      {
        id: 't_wait_cli_offline',
        projectId: 'prj_wait_apr_1',
        hostId,
        title: 'CLI Waiting Approval Before Offline',
        description: 'test',
        status: 'waiting_approval',
        harness: 'codex',
        model: 'gpt-5.4',
      },
      {
        id: 't_wait_mcp_offline',
        projectId: 'prj_wait_apr_1',
        hostId,
        title: 'Stateless MCP Gate Before Offline',
        description: 'test',
        status: 'waiting_approval',
        harness: 'codex',
        model: 'gpt-5.4',
      },
    ]);
    await server.dbHandle.db.insert(sessions).values({
      id: 'ses_wait_cli_offline',
      taskId: 't_wait_cli_offline',
      hostId,
      harness: 'codex',
      model: 'gpt-5.4',
      status: 'running',
    });
    await server.dbHandle.db.insert(approvals).values([
      {
        id: 'apr_cli_offline_1',
        taskId: 't_wait_cli_offline',
        sessionId: 'ses_wait_cli_offline',
        hostId,
        harness: 'codex',
        rpcRequestId: 'rpc_cli_offline_1',
        category: 'tool_permission',
        title: '高危命令审批',
        status: 'pending',
      },
      {
        id: 'apr_mcp_offline_1',
        taskId: 't_wait_mcp_offline',
        sessionId: 'mcp_t_wait_mcp_offline',
        hostId,
        harness: 'codex',
        rpcRequestId: 'mcp_apr_offline_1',
        category: 'ask_human',
        title: '人工门禁确认',
        status: 'pending',
      },
    ]);

    // Disconnect host; immediately inside grace window (250ms), deciding CLI approval returns 503 and rolls back pending
    hostWs.close();
    await waitFor(async () => (!server.hub.isHostOnline(hostId) ? true : null));

    const duringGrace = await apiJson<{ error: string }>('/api/approvals/apr_cli_offline_1/decide', {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    expect(duringGrace.status).toBe(503);
    const [pendingInGrace] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_cli_offline_1'));
    expect(pendingInGrace?.status).toBe('pending');

    // Past offlineTaskGraceMs (250ms): CLI approval invalidated + task -> review + host_interrupted event, while mcp_ stays pending!
    await waitFor(async () => {
      const [cliAp] = await server.dbHandle.db
        .select()
        .from(approvals)
        .where(eq(approvals.id, 'apr_cli_offline_1'));
      const [cliTask] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, 't_wait_cli_offline'));
      return cliAp?.status === 'denied' && cliTask?.status === 'review' ? true : null;
    }, 5_000);

    const [expiredCliAp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_cli_offline_1'));
    expect(expiredCliAp?.decisionNote).toBe('已失效（宿主机中断）');

    const interruptedEvents = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, 't_wait_cli_offline'));
    expect(
      interruptedEvents.some(
        (ev) => (ev.payloadJson as { kind?: string } | null)?.kind === 'host_interrupted',
      ),
    ).toBe(true);

    const [protectedMcpAp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_mcp_offline_1'));
    const [protectedMcpTask] = await server.dbHandle.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, 't_wait_mcp_offline'));
    expect(protectedMcpAp?.status).toBe('pending');
    expect(protectedMcpTask?.status).toBe('waiting_approval');

    // 2. Reconnect host, emit a positive seq event so lastAckSeq > 0, then simulate cc-host process restart (lastSeq=0)
    hostWs = await connectHost(0);
    await server.dbHandle.db.insert(tasks).values({
      id: 't_wait_restart_1',
      projectId: 'prj_wait_apr_1',
      hostId,
      title: 'CLI Waiting Approval Across Host Restart',
      description: 'test',
      status: 'waiting_approval',
      harness: 'codex',
      model: 'gpt-5.4',
    });
    await server.dbHandle.db.insert(sessions).values({
      id: 'ses_wait_restart_1',
      taskId: 't_wait_restart_1',
      hostId,
      harness: 'codex',
      model: 'gpt-5.4',
      status: 'running',
    });
    hostWs.send(
      JSON.stringify(
        createWSFrame('host.event', {
          hostId,
          taskId: 't_wait_restart_1',
          sessionId: 'ses_wait_restart_1',
          seq: 1,
          eventType: 'approval_request',
          timestamp: new Date().toISOString(),
          payload: {
            rpcRequestId: 'rpc_restart_cli_1',
            harness: 'codex',
            category: 'user_question',
            title: '重启前交互提问',
            rawInput: { questions: [{ id: 'q1', question: '确认吗？', options: [{ label: '是' }] }] },
          },
        }),
      ),
    );
    await waitFor(async () => {
      const [ap] = await server.dbHandle.db
        .select()
        .from(approvals)
        .where(eq(approvals.rpcRequestId, 'rpc_restart_cli_1'));
      return ap?.status === 'pending' ? ap : null;
    });

    // Reconnect immediately as a legacy cc-host process (lastSeq = 0 < lastAckSeq = 1) before grace expires.
    hostWs.close();
    await waitFor(async () => (!server.hub.isHostOnline(hostId) ? true : null));
    hostWs = await connectHost(0);

    await waitFor(async () => {
      const [ap] = await server.dbHandle.db
        .select()
        .from(approvals)
        .where(eq(approvals.rpcRequestId, 'rpc_restart_cli_1'));
      const [tRow] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, 't_wait_restart_1'));
      return ap?.status === 'denied' && tRow?.status === 'review' ? true : null;
    }, 5_000);
    const [restartedAp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.rpcRequestId, 'rpc_restart_cli_1'));
    expect(restartedAp?.decisionNote).toBe('已失效（宿主机进程已重启）');
    // Stateless mcp_ gate on the same host STILL untouched!
    const [stillPendingMcp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_mcp_offline_1'));
    expect(stillPendingMcp?.status).toBe('pending');

    // 3. Manual interrupt + Quota exhaustion invalidate lingering non-mcp_ approvals immediately
    await server.dbHandle.db.insert(tasks).values([
      {
        id: 't_wait_interrupt_1',
        projectId: 'prj_wait_apr_1',
        hostId,
        title: 'Interrupted Waiting Task',
        description: 'test',
        status: 'waiting_approval',
        harness: 'codex',
        model: 'gpt-5.4',
      },
      {
        id: 't_wait_quota_1',
        projectId: 'prj_wait_apr_1',
        hostId,
        title: 'Quota Exhausted Waiting Task',
        description: 'test',
        status: 'waiting_approval',
        harness: 'codex',
        model: 'gpt-5.4',
      },
    ]);
    await server.dbHandle.db.insert(sessions).values([
      {
        id: 'ses_wait_interrupt_1',
        taskId: 't_wait_interrupt_1',
        hostId,
        harness: 'codex',
        model: 'gpt-5.4',
        status: 'running',
      },
      {
        id: 'ses_wait_quota_1',
        taskId: 't_wait_quota_1',
        hostId,
        harness: 'codex',
        model: 'gpt-5.4',
        status: 'running',
      },
    ]);
    await server.dbHandle.db.insert(approvals).values([
      {
        id: 'apr_cli_interrupt_1',
        taskId: 't_wait_interrupt_1',
        sessionId: 'ses_wait_interrupt_1',
        hostId,
        harness: 'codex',
        rpcRequestId: 'rpc_cli_interrupt_1',
        category: 'tool_permission',
        title: '中断前待审批命令',
        status: 'pending',
      },
      {
        id: 'apr_cli_quota_1',
        taskId: 't_wait_quota_1',
        sessionId: 'ses_wait_quota_1',
        hostId,
        harness: 'codex',
        rpcRequestId: 'rpc_cli_quota_1',
        category: 'tool_permission',
        title: '配额耗尽前待审批命令',
        status: 'pending',
      },
    ]);

    const intRes = await apiJson<{ ok: boolean }>('/api/tasks/t_wait_interrupt_1/interrupt', {
      method: 'POST',
    });
    expect(intRes.status).toBe(200);
    const [intAp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_cli_interrupt_1'));
    const [intTask] = await server.dbHandle.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, 't_wait_interrupt_1'));
    expect(intAp?.status).toBe('denied');
    expect(intAp?.decisionNote).toBe('已失效（任务已手动中断）');
    expect(intTask?.status).toBe('review');

    // Emit terminal quota exhaustion event on ses_wait_quota_1
    hostWs.send(
      JSON.stringify(
        createWSFrame('host.event', {
          hostId,
          taskId: 't_wait_quota_1',
          sessionId: 'ses_wait_quota_1',
          seq: 2,
          eventType: 'rate_limit',
          timestamp: new Date().toISOString(),
          payload: {
            turnFailed: true,
            message: '429 usage limit exceeded',
          },
        }),
      ),
    );
    await waitFor(async () => {
      const [qAp] = await server.dbHandle.db
        .select()
        .from(approvals)
        .where(eq(approvals.id, 'apr_cli_quota_1'));
      const [qTask] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, 't_wait_quota_1'));
      return qAp?.status === 'denied' && qTask?.status === 'failed' ? true : null;
    }, 5_000);
    const [quotaAp] = await server.dbHandle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'apr_cli_quota_1'));
    expect(quotaAp?.decisionNote).toBe('已失效（会话配额耗尽已终止）');

    // A release wins over a late RPC timeout. The stale response cannot restore the approval.
    const { db } = server.dbHandle;
    const taskId = 't_wait_release_1';
    const sessionId = 'ses_wait_release_1';
    const approvalId = 'apr_cli_release_1';
    await db.insert(tasks).values({
      id: taskId, projectId: 'prj_wait_apr_1', hostId, title: 'Release during approval',
      status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4',
    });
    await db.insert(sessions).values({
      id: sessionId, taskId, hostId, harness: 'codex', model: 'gpt-5.4', status: 'waiting_approval',
    });
    await db.insert(approvals).values({
      id: approvalId, taskId, sessionId, hostId, harness: 'codex', rpcRequestId: 'rpc_cli_release_1',
      category: 'tool_permission', title: 'Release during approval', status: 'pending',
    });
    const decision = apiJson<{ code: string }>(`/api/approvals/${approvalId}/decide`, {
      method: 'POST', body: { decision: 'deny_with_note', note: '请先检查' },
    });
    const rpc = await waitFor(async () => pendingRpc);
    const release = await apiJson(`/api/tasks/${taskId}/release-lock`, { method: 'POST' });
    expect(release.status).toBe(200);
    const [expired] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(expired).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已释放）' });
    const [releasedTask] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(releasedTask?.status).toBe('review');
    hostWs.send(JSON.stringify({
      ...createWSFrame('session.response', { ok: false, error: 'Host RPC timed out' }),
      id: rpc.id,
    }));
    expect(await decision).toMatchObject({ status: 409, data: { code: 'session_inactive' } });
    const [afterTimeout] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(afterTimeout).toEqual(expired);

    hostWs.close();
  });

  it('rejects POST /api/tasks with 400 when explicit hostId conflicts with bound project.hostId', async () => {
    const macHost = await pairHost('MAC-BOUND-HOST');
    const winHost = await pairHost('WIN-OTHER-HOST');

    const macWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { authorization: `Bearer ${macHost.deviceToken}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        macWs.once('open', () => {
          macWs.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                name: 'MAC-BOUND-HOST',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.38',
                lastSeq: 0,
                capabilities: ['git.worktree.verify'],
                clis: [],
              }),
            ),
          );
        });
        macWs.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          if (frame.type === 'git.worktree.files') {
            macWs.send(JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })));
          }
        });
        macWs.once('error', reject);
      });

      const projRes = await apiJson<{ id: string; hostId: string }>('/api/projects', {
        method: 'POST',
        body: {
          hostId: macHost.hostId,
          name: 'CC-AGENT',
          repoPath: '/Users/gordon/githome/CC-AGENT',
        },
      });
      expect(projRes.status).toBe(201);

      // Disconnect macHost before creating the offline-queued matchRes task below.
      macWs.close();
      await waitFor(async () => (!server.hub.isHostOnline(macHost.hostId) ? true : null));

      const mismatchRes = await apiJson<{ error: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId: projRes.data.id,
          hostId: winHost.hostId,
          title: '跨机器冲突会话',
          description: '不应静默忽略 hostId',
        },
      });
      expect(mismatchRes.status).toBe(400);
      expect(mismatchRes.data.error).toContain('不能落盘到宿主机');

      const matchRes = await apiJson<{ id: string; hostId: string; projectId: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId: projRes.data.id,
          hostId: macHost.hostId,
          title: '同机器正常会话',
        },
      });
      expect(matchRes.status).toBe(201);
      expect(matchRes.data.hostId).toBe(macHost.hostId);
      expect(matchRes.data.projectId).toBe(projRes.data.id);
    } finally {
      macWs.close();
    }
  });
});
