import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateLimiter, type AuthEnv } from '../src/auth/middleware.js';
import { resolveWebAuthnConfig } from '../src/auth/passkey.js';
import { AutomationScheduler } from '../src/automations/routes.js';
import type { ContextService } from '../src/context/service.js';
import { createDb, type DbHandle } from '../src/db/index.js';
import {
  automations,
  hosts,
  projects,
  pushSubscriptions,
  tasks,
  users,
} from '../src/db/schema.js';
import type { ClientConnection, HostHub } from '../src/hosts/hub.js';
import { PtyRelay } from '../src/pty/relay.js';
import { createPushRoutes, PushService } from '../src/push/service.js';
import type { SessionService } from '../src/sessions/service.js';
import { SupervisorEngine } from '../src/supervisor/engine.js';
import type { TaskService } from '../src/tasks/service.js';
import type { TeamService } from '../src/teams/routes.js';
import type { WorkflowEngine } from '../src/workflows/engine.js';

describe('Cloud control-plane stability & data-boundary guards', () => {
  let dbHandle: DbHandle;

  beforeAll(async () => {
    dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
  });

  afterAll(async () => {
    await dbHandle.close();
  });

  beforeEach(async () => {
    await dbHandle.executeRaw(
      'TRUNCATE TABLE push_subscriptions, automation_runs, automations, supervisor_notes, task_plans, host_events, sessions, tasks, projects, hosts, users, audit_logs CASCADE;',
    );
  });

  it('bounds createRateLimiter IP buckets, prunes expired entries, and tolerates malformed Origin headers in resolveWebAuthnConfig', async () => {
    const app = new Hono();
    app.post('/auth/login', createRateLimiter({ windowMs: 1_000, maxRequests: 2, maxBuckets: 64 }), (c) =>
      c.json({ ok: true }),
    );

    // Trigger rate limit for a single IP
    const hit = (ip: string) =>
      app.request('/auth/login', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip },
      });

    expect((await hit('203.0.113.1')).status).toBe(200);
    expect((await hit('203.0.113.1')).status).toBe(200);
    const limited = await hit('203.0.113.1');
    expect(limited.status).toBe(429);
    const limitedBody = (await limited.json()) as { retryAfterSec: number };
    expect(limitedBody.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Burst 100 distinct IPs to verify bounded eviction never breaks normal requests
    for (let i = 0; i < 100; i += 1) {
      const res = await hit(`198.51.100.${i}`);
      expect(res.status).toBe(200);
    }

    // Malformed / `null` / non-http Origin headers must never throw TypeError in resolveWebAuthnConfig
    const prevPublicOrigin = process.env.PUBLIC_ORIGIN;
    const prevRpId = process.env.RP_ID;
    delete process.env.PUBLIC_ORIGIN;
    delete process.env.RP_ID;
    try {
      expect(resolveWebAuthnConfig('https://panel.example.com/api/auth/login', 'panel.example.com', 'null')).toEqual({
        rpName: 'CC-AGENT',
        rpID: 'panel.example.com',
        origin: 'https://panel.example.com',
      });
      expect(
        resolveWebAuthnConfig('https://panel.example.com/api/auth/login', 'panel.example.com', 'not-a-valid-url'),
      ).toEqual({
        rpName: 'CC-AGENT',
        rpID: 'panel.example.com',
        origin: 'https://panel.example.com',
      });
      expect(
        resolveWebAuthnConfig('https://panel.example.com/api/auth/login', 'panel.example.com', 'javascript:alert(1)'),
      ).toEqual({
        rpName: 'CC-AGENT',
        rpID: 'panel.example.com',
        origin: 'https://panel.example.com',
      });
      expect(
        resolveWebAuthnConfig('http://localhost:8787/api/auth/login', 'cc.example.com:443', 'https://cc.example.com/app'),
      ).toEqual({
        rpName: 'CC-AGENT',
        rpID: 'cc.example.com',
        origin: 'https://cc.example.com',
      });
    } finally {
      if (prevPublicOrigin !== undefined) process.env.PUBLIC_ORIGIN = prevPublicOrigin;
      if (prevRpId !== undefined) process.env.RP_ID = prevRpId;
    }
  });

  it('cleans up PtyRelay routes on host offline, blocks cross-host spoofed pty.output, and handles failed host send cleanly', async () => {
    let clientHandler: ((client: ClientConnection, frame: WSFrame) => Promise<void> | void) | null = null;
    let hostHandler: ((hostId: string, frame: WSFrame) => Promise<void> | void) | null = null;
    let offlineHandler: ((hostId: string) => void) | null = null;

    let sendToHostResult = true;
    const sentToClients: Array<{ clientId: string; frame: WSFrame }> = [];
    const broadcasted: WSFrame[] = [];
    const sentToHosts: Array<{ hostId: string; frame: WSFrame }> = [];

    const mockHub = {
      setClientFrameHandler(fn: (client: ClientConnection, frame: WSFrame) => Promise<void> | void) {
        clientHandler = fn;
      },
      setHostFrameHandler(fn: (hostId: string, frame: WSFrame) => Promise<void> | void) {
        hostHandler = fn;
      },
      onHostOffline(fn: (hostId: string) => void) {
        offlineHandler = fn;
      },
      isHostOnline: () => true,
      sendToHost(hostId: string, frame: WSFrame) {
        sentToHosts.push({ hostId, frame });
        return sendToHostResult;
      },
      sendToClient(clientId: string, frame: WSFrame) {
        sentToClients.push({ clientId, frame });
        return true;
      },
      broadcastToClients(frame: WSFrame) {
        broadcasted.push(frame);
      },
    } as unknown as HostHub;

    const relay = new PtyRelay(dbHandle.db, mockHub);
    relay.attach();
    const routesMap = (relay as unknown as { routes: Map<string, unknown> }).routes;

    const client = {
      id: 'cli_1',
      username: 'owner',
      ip: '127.0.0.1',
      userAgent: 'vitest',
    } as unknown as ClientConnection;

    // 1. Open PTY on host_a
    await clientHandler!(client, createWSFrame('pty.open', { ptyId: 'pty_a1', hostId: 'host_a', cols: 80, rows: 24 }));
    expect(routesMap.has('pty_a1')).toBe(true);
    expect(sentToHosts).toHaveLength(1);

    // 2. Spoofed pty.output from host_b for host_a's ptyId must be dropped and leave route intact
    await hostHandler!(
      'host_b',
      createWSFrame('pty.output', { ptyId: 'pty_a1', hostId: 'host_a', data: 'spoofed', closed: true }),
    );
    expect(routesMap.has('pty_a1')).toBe(true);
    expect(sentToClients).toHaveLength(0);
    expect(broadcasted).toHaveLength(0);

    // 3. When host_a goes offline, relay clears route and notifies owning client with closed:true
    offlineHandler!('host_a');
    expect(routesMap.has('pty_a1')).toBe(false);
    expect(sentToClients).toHaveLength(1);
    expect(sentToClients[0]!.clientId).toBe('cli_1');
    expect(sentToClients[0]!.frame.type).toBe('pty.output');
    expect(sentToClients[0]!.frame.payload).toMatchObject({
      ptyId: 'pty_a1',
      hostId: 'host_a',
      closed: true,
    });

    // 4. If sendToHost returns false (race during disconnect), route must not leak and client receives closed error
    sendToHostResult = false;
    await clientHandler!(client, createWSFrame('pty.open', { ptyId: 'pty_race', hostId: 'host_a' }));
    expect(routesMap.has('pty_race')).toBe(false);
    expect(sentToClients).toHaveLength(2);
    expect(sentToClients[1]!.frame.payload).toMatchObject({
      ptyId: 'pty_race',
      hostId: 'host_a',
      closed: true,
    });
  });

  it('blocks SSRF push subscription endpoints, bounds sentLog, and scopes DELETE /subscribe to the authenticated user', async () => {
    await dbHandle.db.insert(users).values([
      { id: 'usr_a', username: 'owner_a', displayName: 'Owner A' },
      { id: 'usr_b', username: 'owner_b', displayName: 'Owner B' },
    ]);

    const pushService = new PushService(dbHandle.db);
    let currentUserId = 'usr_a';
    const app = new Hono<AuthEnv>();
    app.use('*', async (c, next) => {
      c.set('auth', {
        sessionId: 'ses_push',
        userId: currentUserId,
        csrfToken: 'csrf_push',
        expiresAt: new Date(Date.now() + 60_000),
        user: {
          id: currentUserId,
          username: currentUserId === 'usr_a' ? 'owner_a' : 'owner_b',
          displayName: 'Owner',
          preferencesJson: {},
          createdAt: new Date(),
        },
      });
      await next();
    });
    app.route('/push', createPushRoutes(dbHandle.db, pushService));

    // 1. SSRF endpoints rejected with 403
    for (const unsafeUrl of [
      'http://127.0.0.1:8787/internal',
      'http://169.254.169.254/latest/meta-data',
      'http://localhost:3000/hook',
      'file:///etc/passwd',
    ]) {
      const res = await app.request('/push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: unsafeUrl, keys: { p256dh: 'k1', auth: 'a1' } }),
      });
      expect(res.status).toBe(403);
    }

    // 2. Allowed mock endpoint succeeds & user B cannot delete user A's subscription
    const okSub = await app.request('/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://mock-push.local/sub-a',
        keys: { p256dh: 'k_a', auth: 'a_a' },
      }),
    });
    expect(okSub.status).toBe(201);

    currentUserId = 'usr_b';
    const crossDelete = await app.request(
      `/push/subscribe?endpoint=${encodeURIComponent('https://mock-push.local/sub-a')}`,
      { method: 'DELETE' },
    );
    expect(crossDelete.status).toBe(200);
    const remainingAfterCrossDelete = await dbHandle.db.select().from(pushSubscriptions);
    expect(remainingAfterCrossDelete).toHaveLength(1);

    // 3. Defense in depth: pre-existing unsafe DB subscription is blocked in notifyOwner() and sentLog stays <= 200
    await dbHandle.db.insert(pushSubscriptions).values({
      id: 'psh_legacy_ssrf',
      userId: 'usr_a',
      endpoint: 'http://127.0.0.1:1/should-not-connect',
      p256dh: 'k',
      auth: 'a',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      for (let i = 0; i < 110; i += 1) {
        await pushService.notifyOwner({
          title: `Notice ${i}`,
          body: 'test',
          url: '/',
          urgent: true,
        });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(pushService.sentLog.length).toBeLessThanOrEqual(200);
      const ssrfEntry = pushService.sentLog.find((e) => e.endpoint.includes('127.0.0.1'));
      expect(ssrfEntry?.delivered).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('skips archived team tasks and prunes stale tracking maps in SupervisorEngine sweep', async () => {
    await dbHandle.db.insert(hosts).values({
      id: 'hst_sup',
      name: 'SUP-HOST',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.36',
      tokenHash: 'hash_sup',
      online: true,
    });
    await dbHandle.db.insert(projects).values({
      id: 'prj_sup',
      hostId: 'hst_sup',
      name: 'sup-repo',
      repoPath: '/tmp/sup-repo',
    });
    await dbHandle.db.insert(tasks).values([
      {
        id: 't_sup_archived',
        projectId: 'prj_sup',
        hostId: 'hst_sup',
        title: 'Archived Team Root',
        status: 'running',
        teamTemplateId: 'tpl_default_coding_team',
        archivedAt: new Date(),
        updatedAt: new Date(Date.now() - 60 * 60_000),
      },
      {
        id: 't_sup_completed',
        projectId: 'prj_sup',
        hostId: 'hst_sup',
        title: 'Completed Team Root',
        status: 'completed',
        teamTemplateId: 'tpl_default_coding_team',
      },
    ]);

    const mockHub = { isHostOnline: () => true, broadcastToClients: vi.fn() } as unknown as HostHub;
    const mockSessionService = { onTaskTurnSettled: vi.fn() } as unknown as SessionService;
    const sup = new SupervisorEngine({
      db: dbHandle.db,
      hub: mockHub,
      taskService: {} as unknown as TaskService,
      sessionService: mockSessionService,
      contextService: {} as unknown as ContextService,
      teamService: {} as unknown as TeamService,
      pushService: {} as unknown as PushService,
      periodicIntervalMs: 1_000,
      stallThresholdMs: 1_000,
    });

    const wakeSpy = vi.spyOn(sup, 'wakeSupervisor').mockResolvedValue({ ok: true });
    const seqMap = (sup as unknown as { lastCheckedSeqByTask: Map<string, number> }).lastCheckedSeqByTask;
    const wakeMap = (sup as unknown as { lastWakeAtByTask: Map<string, number> }).lastWakeAtByTask;
    seqMap.set('t_sup_completed', 42);
    wakeMap.set('t_sup_completed', Date.now() - 10_000);
    seqMap.set('t_sup_archived', 99);

    await (sup as unknown as { runPeriodicAndStallSweep: () => Promise<void> }).runPeriodicAndStallSweep();

    // Archived task must NOT be woken, and finished/archived entries must be evicted from tracking maps
    expect(wakeSpy).not.toHaveBeenCalled();
    expect(seqMap.size).toBe(0);
    expect(wakeMap.size).toBe(0);
  });

  it('prevents same-minute duplicate periodic cron firing across AutomationScheduler restarts', async () => {
    await dbHandle.db.insert(hosts).values({
      id: 'hst_cron',
      name: 'CRON-HOST',
      os: 'darwin',
      arch: 'arm64',
      version: '0.4.36',
      tokenHash: 'hash_cron',
      online: true,
    });
    await dbHandle.db.insert(projects).values({
      id: 'prj_cron',
      hostId: 'hst_cron',
      name: 'cron-repo',
      repoPath: '/tmp/cron-repo',
    });
    await dbHandle.db.insert(automations).values({
      id: 'auto_restart_dedup',
      projectId: 'prj_cron',
      hostId: 'hst_cron',
      name: 'Daily Morning Audit',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      mode: 'task',
      prompt: 'Run audit',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      enabled: true,
    });

    const createTaskSpy = vi.fn(async () => ({ id: `t_${Math.random().toString(36).slice(2, 8)}`, queuedOffline: false }));
    const mockHub = { isHostOnline: () => true, broadcastToClients: vi.fn() } as unknown as HostHub;
    const mockTaskSvc = { createTask: createTaskSpy } as unknown as TaskService;
    const mockWf = {} as unknown as WorkflowEngine;

    const schedulerBeforeRestart = new AutomationScheduler(dbHandle.db, mockHub, mockTaskSvc, mockWf);
    const tFirst = new Date('2026-12-30T09:00:05.000Z');
    expect(await schedulerBeforeRestart.tick(tFirst)).toBe(1);
    expect(createTaskSpy).toHaveBeenCalledTimes(1);

    // Simulate Cloud process restart 25 seconds later within the same 09:00 UTC minute
    const schedulerAfterRestart = new AutomationScheduler(dbHandle.db, mockHub, mockTaskSvc, mockWf);
    const tSameMinuteAfterRestart = new Date('2026-12-30T09:00:30.000Z');
    expect(await schedulerAfterRestart.tick(tSameMinuteAfterRestart)).toBe(0);
    expect(createTaskSpy).toHaveBeenCalledTimes(1);

    // Next day's 09:00 UTC minute fires normally
    const tNextDay = new Date('2026-12-31T09:00:02.000Z');
    expect(await schedulerAfterRestart.tick(tNextDay)).toBe(1);
    expect(createTaskSpy).toHaveBeenCalledTimes(2);
    const [row] = await dbHandle.db.select().from(automations).where(eq(automations.id, 'auto_restart_dedup'));
    expect(row?.runCount).toBe(2);
  });
});
