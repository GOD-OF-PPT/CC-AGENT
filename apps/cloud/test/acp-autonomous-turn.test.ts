import { desc, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hostEvents, hosts, projects, sessions, tasks } from '../src/db/schema.js';
import { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';

type HandleHostEventFn = (
  hostId: string,
  env: {
    seq: number;
    hostId: string;
    taskId: string;
    sessionId: string;
    eventType: string;
    ts: string;
    payload: Record<string, unknown>;
  },
) => Promise<void>;

async function seedDroidTaskFixture(
  dbHandle: Awaited<ReturnType<typeof createDb>>,
  suffix: string,
  opts?: { sessionStatus?: string; taskStatus?: string; externalThreadId?: string },
) {
  const hostId = `hst_acp_${suffix}`;
  const projectId = `prj_acp_${suffix}`;
  const taskId = `t_acp_${suffix}`;
  const sessionId = `ses_acp_${suffix}`;

  await dbHandle.db.insert(hosts).values({
    id: hostId,
    name: `WIN-${suffix}`,
    os: 'windows',
    arch: 'amd64',
    version: '0.4.15',
    tokenHash: 'hash',
    online: true,
    capabilitiesJson: ['session.release_lock'],
  });
  await dbHandle.db.insert(projects).values({
    id: projectId,
    hostId,
    name: 'demo',
    repoPath: 'E:\\githome\\demo',
  });
  await dbHandle.db.insert(tasks).values({
    id: taskId,
    projectId,
    hostId,
    title: `Droid task ${suffix}`,
    description: 'work',
    status: opts?.taskStatus ?? 'review',
    mode: 'main_dir',
    worktreePath: 'E:\\githome\\demo',
    harness: 'droid',
    model: 'deepseek-v4.1-flash-1017',
    effort: 'max',
    permissionLevel: 'full_auto',
  });
  await dbHandle.db.insert(sessions).values({
    id: sessionId,
    taskId,
    hostId,
    harness: 'droid',
    model: 'deepseek-v4.1-flash-1017',
    effort: 'max',
    status: opts?.sessionStatus ?? 'idle',
    externalThreadId: opts?.externalThreadId ?? 'd79116ff-7519-4b44-a9d7-33fab0084615',
  });

  const [taskRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return { hostId, projectId, taskId, sessionId, taskRow: taskRow! };
}

describe('ACP autonomous post-idle wakeups, idle session.send status sync, and legacy idle_timeout recovery', () => {
  it('flips sessions.status and tasks.status back to running and broadcasts task.updated when sendMessage reuses an idle session', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const hub = new HostHub(dbHandle.db);
    const sessionService = new SessionService(dbHandle.db, hub, { acpIdleReleaseMs: 0 });
    try {
      const { hostId, taskId, sessionId, taskRow } = await seedDroidTaskFixture(dbHandle, 'send', {
        sessionStatus: 'idle',
        taskStatus: 'review',
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      const requestHostSpy = vi.spyOn(hub, 'requestHost').mockResolvedValue({ ok: true });
      const broadcastSpy = vi.spyOn(hub, 'broadcastToClients');

      const res = await sessionService.sendMessage(
        taskRow,
        '[SUBTASK_EVENT] child completed',
        undefined,
        'queue-auto-drain',
      );
      expect(res.sessionId).toBe(sessionId);
      expect(requestHostSpy).toHaveBeenCalledWith(
        hostId,
        expect.objectContaining({ type: 'session.send' }),
        expect.any(Number),
      );

      const [updatedSession] = await dbHandle.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const [updatedTask] = await dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);

      expect(updatedSession?.status).toBe('running');
      expect(updatedTask?.status).toBe('running');
      expect(broadcastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task.updated',
          payload: expect.objectContaining({ taskId, status: 'running' }),
        }),
      );
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('tracks post-idle autonomous ACP streaming as running and auto-resumes if a legacy cc-host kills it mid-turn with idle_timeout', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const hub = new HostHub(dbHandle.db);
    const sessionService = new SessionService(dbHandle.db, hub, {
      acpIdleReleaseMs: 0,
      acpExtendedQuietDefaultMs: 60_000,
      acpExtendedQuietAfterMessageMs: 60_000,
    });
    try {
      const { hostId, taskId, sessionId } = await seedDroidTaskFixture(dbHandle, 'recover', {
        sessionStatus: 'running',
        taskStatus: 'running',
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      vi.spyOn(hub, 'hasHostCapability').mockReturnValue(false);
      const startCalls: Array<{ type: string; payload: Record<string, unknown> }> = [];
      vi.spyOn(hub, 'requestHost').mockImplementation(async (_h, frame) => {
        const f = frame as { type: string; payload: Record<string, unknown> };
        startCalls.push(f);
        if (f.type === 'session.start') {
          return {
            sessionId: f.payload.sessionId,
            externalThreadId: f.payload.resumeThreadId ?? 'd79116ff-7519-4b44-a9d7-33fab0084615',
            harness: 'droid',
          };
        }
        return { ok: true };
      });
      const broadcastSpy = vi.spyOn(hub, 'broadcastToClients');
      const handleHostEvent = (
        sessionService as unknown as { handleHostEvent: HandleHostEventFn }
      ).handleHostEvent.bind(sessionService);

      // 1. Turn 1 finishes -> idle/review
      await handleHostEvent(hostId, {
        seq: 100,
        hostId,
        taskId,
        sessionId,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: { status: 'idle', turn: 'completed' },
      });

      let [sRow] = await dbHandle.db.select().from(sessions).where(eq(sessions.id, sessionId));
      let [tRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(sRow?.status).toBe('idle');
      expect(tRow?.status).toBe('review');

      // 2. Autonomous background wakeup streams reasoning & tool_call without a client Send()
      await handleHostEvent(hostId, {
        seq: 101,
        hostId,
        taskId,
        sessionId,
        eventType: 'reasoning',
        ts: new Date().toISOString(),
        payload: { delta: true, text: 'Background Playwright run completed, analyzing results...' },
      });
      await handleHostEvent(hostId, {
        seq: 102,
        hostId,
        taskId,
        sessionId,
        eventType: 'tool_call',
        ts: new Date().toISOString(),
        payload: { callId: 'call_bg_1', toolName: 'Execute' },
      });

      [sRow] = await dbHandle.db.select().from(sessions).where(eq(sessions.id, sessionId));
      [tRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(sRow?.status).toBe('running');
      expect(tRow?.status).toBe('running');
      expect(broadcastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task.updated',
          payload: expect.objectContaining({ taskId, status: 'running' }),
        }),
      );

      // 3. Legacy cc-host <= 0.4.16 fires idle_timeout 5s later while tool_call is still live
      await handleHostEvent(hostId, {
        seq: 103,
        hostId,
        taskId,
        sessionId,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: {
          status: 'released',
          reason: 'idle_timeout',
          harness: 'droid',
          externalThreadId: 'd79116ff-7519-4b44-a9d7-33fab0084615',
        },
      });

      const sessionStartCall = startCalls.find((c) => c.type === 'session.start');
      expect(sessionStartCall).toBeDefined();
      expect(sessionStartCall?.payload.resumeThreadId).toBe('d79116ff-7519-4b44-a9d7-33fab0084615');

      const allSessions = await dbHandle.db
        .select()
        .from(sessions)
        .where(eq(sessions.taskId, taskId))
        .orderBy(desc(sessions.startedAt));
      expect(allSessions.length).toBe(2);
      expect(allSessions[0]?.status).toBe('running');
      expect(allSessions[0]?.parentSessionId).toBe(sessionId);

      [tRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(tRow?.status).toBe('running');
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('does NOT auto-resume a genuinely idle session released by idle_timeout with zero post-idle activity', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const hub = new HostHub(dbHandle.db);
    const sessionService = new SessionService(dbHandle.db, hub, { acpIdleReleaseMs: 0 });
    try {
      const { hostId, taskId, sessionId } = await seedDroidTaskFixture(dbHandle, 'cleanidle', {
        sessionStatus: 'running',
        taskStatus: 'running',
      });

      vi.spyOn(hub, 'isHostOnline').mockReturnValue(true);
      const requestHostSpy = vi.spyOn(hub, 'requestHost').mockResolvedValue({ ok: true });
      const handleHostEvent = (
        sessionService as unknown as { handleHostEvent: HandleHostEventFn }
      ).handleHostEvent.bind(sessionService);

      await handleHostEvent(hostId, {
        seq: 200,
        hostId,
        taskId,
        sessionId,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: { status: 'idle', turn: 'completed' },
      });

      await handleHostEvent(hostId, {
        seq: 201,
        hostId,
        taskId,
        sessionId,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: {
          status: 'released',
          reason: 'idle_timeout',
          harness: 'droid',
          externalThreadId: 'd79116ff-7519-4b44-a9d7-33fab0084615',
        },
      });

      expect(requestHostSpy).not.toHaveBeenCalledWith(
        hostId,
        expect.objectContaining({ type: 'session.start' }),
        expect.any(Number),
      );
      const [sRow] = await dbHandle.db.select().from(sessions).where(eq(sessions.id, sessionId));
      const [tRow] = await dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(sRow?.status).toBe('released');
      expect(tRow?.status).toBe('review');
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('hasRecentLiveSessionActivity orders host_events chronologically rather than by random UUID id', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    const hub = new HostHub(dbHandle.db);
    const sessionService = new SessionService(dbHandle.db, hub, {
      acpIdleReleaseMs: 0,
      acpExtendedQuietDefaultMs: 60_000,
    });
    try {
      const { hostId, taskId, sessionId } = await seedDroidTaskFixture(dbHandle, 'chrono', {
        sessionStatus: 'running',
        taskStatus: 'running',
      });

      const now = Date.now();
      // Insert an old event with a lexicographically LARGER UUID id and a fresh event with a SMALLER id.
      // Ordering by `desc(hostEvents.id)` would pick the stale row and falsely report inactivity.
      await dbHandle.db.insert(hostEvents).values([
        {
          id: 'hev_ffffffff-ffff-4fff-8fff-ffffffffffff',
          hostId,
          seq: 1,
          taskId,
          sessionId,
          eventType: 'tool_call',
          payloadJson: { callId: 'old_call', toolName: 'Read' },
          createdAt: new Date(now - 10 * 60_000),
        },
        {
          id: 'hev_00000000-0000-4000-8000-000000000001',
          hostId,
          seq: 2,
          taskId,
          sessionId,
          eventType: 'tool_call',
          payloadJson: { callId: 'fresh_call', toolName: 'Execute' },
          createdAt: new Date(now - 2_000),
        },
      ]);

      const hasRecent = await (
        sessionService as unknown as { hasRecentLiveSessionActivity: (sid: string) => Promise<boolean> }
      ).hasRecentLiveSessionActivity(sessionId);
      expect(hasRecent).toBe(true);
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });
});
