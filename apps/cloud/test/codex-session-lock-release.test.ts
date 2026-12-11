import type { SequencedEventEnvelope, WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hostEvents, hosts, projects, sessions, tasks } from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';

describe('Codex session writer-lock release and stateless re-attachment', () => {
  it('handles released status event, preserves externalThreadId, and seamlessly re-resumes on next prompt', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_lock_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.9',
        tokenHash: 'hash',
        online: true,
      });
      await db.insert(projects).values({
        id: 'p_lock_1',
        hostId: 'h_lock_1',
        name: 'demo',
        repoPath: 'E:/githome/demo',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values({
        id: 't_lock_1',
        hostId: 'h_lock_1',
        projectId: 'p_lock_1',
        title: 'Codex lock test',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        permissionLevel: 'approve_writes',
        worktreePath: 'E:/githome/demo',
        status: 'review',
      });
      await db.insert(sessions).values({
        id: 'ses_lock_1',
        taskId: 't_lock_1',
        hostId: 'h_lock_1',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'idle',
        externalThreadId: 'thr_codex_99',
      });

      let eventHandler: ((hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) | null = null;
      const requests: Array<{ hostId: string; frame: WSFrame }> = [];
      const broadcasts: WSFrame[] = [];

      const fakeHub = {
        onHostEvent(fn: (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) {
          eventHandler = fn;
        },
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability(_hostId: string, cap: string) {
          return cap === 'session.release_lock';
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost(hostId: string, frame: WSFrame) {
          requests.push({ hostId, frame });
          if (frame.type === 'session.start') {
            return { sessionId: (frame.payload as { sessionId: string }).sessionId, externalThreadId: 'thr_codex_99' };
          }
          if (frame.type === 'session.close') {
            return { released: true, releasedCount: 1, releasedSessionIds: ['ses_lock_1'], skippedBusyCount: 0 };
          }
          return { ok: true };
        },
      } as unknown as HostHub;

      const svc = new SessionService(db, fakeHub);
      let deltaSynced = false;
      svc.setBeforeReattachReleasedTask(async () => {
        deltaSynced = true;
      });

      // 1. Host emits idle_timeout released status event
      await eventHandler!('h_lock_1', {
        hostId: 'h_lock_1',
        seq: 101,
        sessionId: 'ses_lock_1',
        taskId: 't_lock_1',
        eventType: 'status',
        payload: { status: 'released', reason: 'idle_timeout', externalThreadId: 'thr_codex_99' },
        ts: new Date().toISOString(),
      });

      const [sesAfterIdle] = await db.select().from(sessions).where(eq(sessions.id, 'ses_lock_1'));
      expect(sesAfterIdle?.status).toBe('released');
      expect(sesAfterIdle?.endedAt).toBeTruthy();
      expect(sesAfterIdle?.externalThreadId).toBe('thr_codex_99');

      const [taskAfterIdle] = await db.select().from(tasks).where(eq(tasks.id, 't_lock_1'));
      expect(taskAfterIdle?.status).toBe('review');
      expect(
        broadcasts.some(
          (f) => f.type === 'task.updated' && (f.payload as { sessionStatus?: string }).sessionStatus === 'released',
        ),
      ).toBe(true);

      // 2. User returns to cc-agent and sends a new message -> triggers delta sync & resumes exact same threadId
      await svc.sendMessage(taskAfterIdle!, '继续下一步', undefined, 'owner');
      expect(deltaSynced).toBe(true);
      const startReq = requests.find((r) => r.frame.type === 'session.start');
      expect(startReq).toBeTruthy();
      expect((startReq!.frame.payload as { resumeThreadId?: string }).resumeThreadId).toBe('thr_codex_99');

      // 3. Explicit manual releaseTaskSession on idle session sends `session.close` and updates DB
      const newSesId = (startReq!.frame.payload as { sessionId: string }).sessionId;
      await db.update(sessions).set({ status: 'idle' }).where(eq(sessions.id, newSesId));
      const rel = await svc.releaseTaskSession(taskAfterIdle!, 'owner', 'user_requested');
      expect(rel.released).toBe(true);
      const closeReq = requests.find((r) => r.frame.type === 'session.close');
      expect(closeReq).toBeTruthy();
      expect((closeReq!.frame.payload as { sessionId?: string; reason?: string }).sessionId).toBe(newSesId);

      // 4. Bulk releaseIdleHostSessions sends `session.close` with `idleOnly: true`
      const bulk = await svc.releaseIdleHostSessions('h_lock_1', 'owner', 'codex');
      expect(bulk.releasedCount).toBe(1);
      const bulkReq = requests.filter((r) => r.frame.type === 'session.close').at(-1);
      expect((bulkReq!.frame.payload as { idleOnly?: boolean; harness?: string }).idleOnly).toBe(true);
      expect((bulkReq!.frame.payload as { harness?: string }).harness).toBe('codex');
    } finally {
      await dbHandle.close();
    }
  });

  it('rejects manual release with clear error when host runs legacy cc-host without session.release_lock capability', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_legacy_1',
        name: 'OLD-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.7',
        tokenHash: 'hash',
        online: true,
      });
      await db.insert(projects).values({
        id: 'p_legacy_1',
        hostId: 'h_legacy_1',
        name: 'demo',
        repoPath: 'E:/demo',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values({
        id: 't_legacy_1',
        hostId: 'h_legacy_1',
        projectId: 'p_legacy_1',
        title: 'Legacy lock test',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        permissionLevel: 'approve_writes',
        worktreePath: 'E:/demo',
        status: 'review',
      });
      await db.insert(sessions).values({
        id: 'ses_legacy_1',
        taskId: 't_legacy_1',
        hostId: 'h_legacy_1',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'idle',
      });

      const fakeHub = {
        onHostEvent() {},
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline: () => true,
        hasHostCapability: () => false,
        broadcastToClients() {},
      } as unknown as HostHub;

      const svc = new SessionService(db, fakeHub);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, 't_legacy_1'));
      await expect(svc.releaseTaskSession(task!, 'owner', 'user_requested')).rejects.toThrow(/v0\.3\.9\+/);
      // Confirm existing host_events table untouched
      const evs = await db.select().from(hostEvents).where(eq(hostEvents.taskId, 't_legacy_1'));
      expect(evs.length).toBe(0);
    } finally {
      await dbHandle.close();
    }
  });
});
