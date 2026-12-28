import type { SequencedEventEnvelope, WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hostEvents, hosts, projects, sessions, tasks, threadQueueItems } from '../src/db/schema.js';
import type { HostHub } from '../src/hosts/hub.js';
import {
  detectTerminalUpstreamErrorText,
  SessionService,
} from '../src/sessions/service.js';

type HostEventListener = (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void;

async function setupHarness() {
  const dbHandle = await createDb();
  await dbHandle.ensureSchema();
  const { db } = dbHandle;

  await db.insert(hosts).values({
    id: 'h_err_1',
    name: 'WIN-HOST',
    os: 'windows',
    arch: 'amd64',
    version: '0.4.3',
    tokenHash: 'hash',
    cloneRoot: 'E:/githome',
    online: true,
  });

  await db.insert(projects).values({
    id: 'prj_err_1',
    hostId: 'h_err_1',
    name: 'demo',
    repoPath: 'E:/githome/demo',
    defaultBranch: 'main',
    safeCommandsJson: [],
  });

  const listeners: HostEventListener[] = [];
  const broadcasts: WSFrame[] = [];
  let startResponder: ((frame: WSFrame) => Promise<Record<string, unknown>>) | null = null;

  const fakeHub = {
    onHostEvent(fn: HostEventListener) {
      listeners.push(fn);
    },
    onHostOnline() {},
    onHostOffline() {},
    isHostOnline() {
      return true;
    },
    hasHostCapability() {
      return false;
    },
    broadcastToClients(frame: WSFrame) {
      broadcasts.push(frame);
    },
    async requestHost(_hostId: string, frame: WSFrame) {
      if (frame.type === 'session.start' && startResponder) {
        return startResponder(frame);
      }
      if (frame.type === 'session.start') {
        const p = frame.payload as { sessionId: string };
        return { sessionId: p.sessionId, externalThreadId: 'acp_thread_new' };
      }
      return { ok: true };
    },
  } as unknown as HostHub;

  const sessionService = new SessionService(db, fakeHub);

  const emitHostEvent = async (env: Omit<SequencedEventEnvelope, 'hostId' | 'ts'>) => {
    const full: SequencedEventEnvelope = {
      ...env,
      hostId: 'h_err_1',
      ts: new Date().toISOString(),
    };
    for (const fn of listeners) {
      await fn('h_err_1', full);
    }
  };

  return {
    db,
    dbHandle,
    broadcasts,
    sessionService,
    emitHostEvent,
    setStartResponder(fn: ((frame: WSFrame) => Promise<Record<string, unknown>>) | null) {
      startResponder = fn;
    },
  };
}

describe('Upstream 503 / terminal error turn settlement', () => {
  it('immediately fails running task & session on ACP 503 error without trailing status frame, pauses queue, and deduplicates follow-up status:failed', async () => {
    const { db, dbHandle, broadcasts, sessionService, emitHostEvent } = await setupHarness();
    try {
      await db.insert(tasks).values({
        id: 't_503',
        projectId: 'prj_err_1',
        hostId: 'h_err_1',
        title: 'hi 你是什么模型',
        description: 'hi 你是什么模型',
        mode: 'main_dir',
        worktreePath: 'E:/githome/demo',
        harness: 'droid',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionLevel: 'L1',
        status: 'running',
      });
      await db.insert(sessions).values({
        id: 'ses_503',
        taskId: 't_503',
        hostId: 'h_err_1',
        harness: 'droid',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionLevel: 'L1',
        externalThreadId: 'acp_uuid_503',
        status: 'running',
      });
      await db.insert(threadQueueItems).values({
        id: 'q_503_1',
        taskId: 't_503',
        position: 1,
        prompt: 'queued follow up',
        status: 'queued',
      });

      const settled: Array<{ taskId: string; status: string }> = [];
      sessionService.onTaskTurnSettled((info) => {
        settled.push({ taskId: info.taskId, status: info.status });
      });

      // Exact payload emitted by cc-host v0.4.3 ACP adapter on upstream 503 (with NO status frame!)
      await emitHostEvent({
        seq: 12,
        taskId: 't_503',
        sessionId: 'ses_503',
        eventType: 'error',
        payload: {
          message:
            'rpc error for session/prompt: {"code":-32603,"message":"Internal error: Agent error","data":"503 {\\"error\\":{\\"message\\":\\"503 - Tunnel Unavailable\\",\\"type\\":\\"api_error\\"},\\"type\\":\\"error\\"}"}',
        },
      });

      const [taskAfter] = await db.select().from(tasks).where(eq(tasks.id, 't_503')).limit(1);
      const [sesAfter] = await db.select().from(sessions).where(eq(sessions.id, 'ses_503')).limit(1);
      const [qAfter] = await db.select().from(threadQueueItems).where(eq(threadQueueItems.id, 'q_503_1')).limit(1);

      expect(taskAfter?.status).toBe('failed');
      expect(sesAfter?.status).toBe('failed');
      expect(qAfter?.status).toBe('paused');
      expect(settled).toEqual([{ taskId: 't_503', status: 'failed' }]);
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'task.updated' &&
            (f.payload as { taskId?: string; status?: string }).taskId === 't_503' &&
            (f.payload as { status?: string }).status === 'failed',
        ),
      ).toBe(true);

      // A subsequent status:failed frame from upgraded cc-host must be idempotent (no duplicate listener fire)
      await emitHostEvent({
        seq: 13,
        taskId: 't_503',
        sessionId: 'ses_503',
        eventType: 'status',
        payload: { status: 'failed', turn: 'failed', reason: 'prompt_error' },
      });
      expect(settled).toHaveLength(1);

      // A trailing legacy `status: idle` (e.g. old Claude adapter after is_error) must NOT flip failed back to review
      await emitHostEvent({
        seq: 14,
        taskId: 't_503',
        sessionId: 'ses_503',
        eventType: 'status',
        payload: { status: 'idle', turn: 'completed' },
      });
      const [taskStillFailed] = await db.select().from(tasks).where(eq(tasks.id, 't_503')).limit(1);
      expect(taskStillFailed?.status).toBe('failed');
      expect(settled).toHaveLength(1);
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('keeps task running on non-terminal errors (policy blocked, willRetry:true, passive quota push) and respects manual interrupt', async () => {
    const { db, dbHandle, sessionService, emitHostEvent } = await setupHarness();
    try {
      await db.insert(tasks).values({
        id: 't_nonterm',
        projectId: 'prj_err_1',
        hostId: 'h_err_1',
        title: 'non terminal check',
        description: 'test',
        mode: 'main_dir',
        worktreePath: 'E:/githome/demo',
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
        permissionLevel: 'L1',
        status: 'running',
      });
      await db.insert(sessions).values({
        id: 'ses_nonterm',
        taskId: 't_nonterm',
        hostId: 'h_err_1',
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
        permissionLevel: 'L1',
        status: 'running',
      });

      // 1. Policy-blocked tool call (non-terminal)
      await emitHostEvent({
        seq: 1,
        taskId: 't_nonterm',
        sessionId: 'ses_nonterm',
        eventType: 'error',
        payload: { blocked: true, category: 'shell', message: 'Blocked by safety policy' },
      });

      // 2. Codex transient error with willRetry: true (non-terminal)
      await emitHostEvent({
        seq: 2,
        taskId: 't_nonterm',
        sessionId: 'ses_nonterm',
        eventType: 'error',
        payload: { error: { message: 'Temporary 503 stream drop' }, willRetry: true },
      });

      // 3. Codex account/rateLimits/updated informational push (non-terminal)
      await emitHostEvent({
        seq: 3,
        taskId: 't_nonterm',
        sessionId: 'ses_nonterm',
        eventType: 'rate_limit',
        payload: { rateLimits: { primary: { usedPercent: 35 } } },
      });

      const [taskStillRunning] = await db.select().from(tasks).where(eq(tasks.id, 't_nonterm')).limit(1);
      const [sesStillRunning] = await db.select().from(sessions).where(eq(sessions.id, 'ses_nonterm')).limit(1);
      expect(taskStillRunning?.status).toBe('running');
      expect(sesStillRunning?.status).toBe('running');

      // 4. User manually interrupts -> late RPC cancel error must NOT regress task from review to failed
      const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 't_nonterm')).limit(1);
      await sessionService.interruptTask(taskRow!, 'gordon');

      await emitHostEvent({
        seq: 4,
        taskId: 't_nonterm',
        sessionId: 'ses_nonterm',
        eventType: 'error',
        payload: { message: 'rpc error for session/prompt: cancelled' },
      });

      const [taskAfterInt] = await db.select().from(tasks).where(eq(tasks.id, 't_nonterm')).limit(1);
      const [sesAfterInt] = await db.select().from(sessions).where(eq(sessions.id, 'ses_nonterm')).limit(1);
      expect(taskAfterInt?.status).toBe('review');
      expect(sesAfterInt?.status).toBe('interrupted');
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('self-heals pre-existing stuck running tasks in reconcileZombieTasks when last session event is a terminal error and cleanly retries missing resume session', async () => {
    const { db, dbHandle, sessionService, setStartResponder } = await setupHarness();
    try {
      await db.insert(tasks).values({
        id: 't_stuck',
        projectId: 'prj_err_1',
        hostId: 'h_err_1',
        title: 'stuck on 503 before deploy',
        description: 'hi 你是什么模型',
        mode: 'main_dir',
        worktreePath: 'E:/githome/demo',
        harness: 'droid',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionLevel: 'L1',
        status: 'running',
      });
      await db.insert(sessions).values({
        id: 'ses_stuck',
        taskId: 't_stuck',
        hostId: 'h_err_1',
        harness: 'droid',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionLevel: 'L1',
        externalThreadId: 'ephemeral_turn1_id',
        status: 'running',
      });
      await db.insert(hostEvents).values([
        {
          id: 'ev_u1',
          hostId: 'h_err_1',
          seq: -1000,
          taskId: 't_stuck',
          sessionId: 'ses_stuck',
          eventType: 'message',
          payloadJson: { role: 'user', text: 'hi 你是什么模型' },
          createdAt: new Date('2026-12-13T04:48:00.000Z'),
        },
        {
          id: 'ev_e1',
          hostId: 'h_err_1',
          seq: 5,
          taskId: 't_stuck',
          sessionId: 'ses_stuck',
          eventType: 'error',
          payloadJson: {
            message: 'rpc error for session/prompt: {"code":-32603,"data":"503 Tunnel Unavailable"}',
          },
          createdAt: new Date('2026-12-13T04:48:02.000Z'),
        },
      ]);

      const rec = await sessionService.reconcileZombieTasks();
      expect(rec.reconciledStatuses).toBe(1);

      const [healedTask] = await db.select().from(tasks).where(eq(tasks.id, 't_stuck')).limit(1);
      const [healedSes] = await db.select().from(sessions).where(eq(sessions.id, 'ses_stuck')).limit(1);
      expect(healedTask?.status).toBe('failed');
      expect(healedSes?.status).toBe('failed');

      // Clicking "Retry last message" when session/load reports session not found falls back cleanly to fresh session
      const receivedResumeIds: Array<string | undefined> = [];
      setStartResponder(async (frame) => {
        const p = frame.payload as { sessionId: string; resumeThreadId?: string };
        receivedResumeIds.push(p.resumeThreadId);
        if (p.resumeThreadId === 'ephemeral_turn1_id') {
          throw new Error('droid acp session/load: rpc error for session/load: {"code":-32004,"message":"Session not found"}');
        }
        return { sessionId: p.sessionId, externalThreadId: 'fresh_acp_thread' };
      });

      await sessionService.sendMessage(healedTask!, 'hi 你是什么模型', undefined, 'gordon');
      expect(receivedResumeIds).toEqual(['ephemeral_turn1_id', undefined]);

      const [retriedTask] = await db.select().from(tasks).where(eq(tasks.id, 't_stuck')).limit(1);
      expect(retriedTask?.status).toBe('running');
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });

  it('detects Antigravity 400 FAILED_PRECONDITION location banner emitted with turn:completed and settles session as failed', async () => {
    expect(
      detectTerminalUpstreamErrorText(
        '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
      ),
    ).toEqual({
      kind: 'location_unsupported',
      summary: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      harnessWide: true,
    });
    expect(detectTerminalUpstreamErrorText('Error: 429 Rate limit exceeded')).toEqual({
      kind: 'rate_limit',
      summary: 'Error: 429 Rate limit exceeded',
      harnessWide: false,
    });
    // Normal coding prose discussing a 400 error MUST NOT be misclassified as an upstream failure
    expect(
      detectTerminalUpstreamErrorText(
        `${'已完成诊断与修复说明。'.repeat(60)}\n我们在测试中验证了 FAILED_PRECONDITION (code 400): User location is not supported for the API use. 的处理逻辑。`,
      ),
    ).toBeNull();

    const { db, dbHandle, sessionService, emitHostEvent } = await setupHarness();
    try {
      await db.insert(tasks).values({
        id: 't_agy_geo',
        projectId: 'prj_err_1',
        hostId: 'h_err_1',
        title: 'geo blocked antigravity turn',
        description: 'test',
        mode: 'main_dir',
        worktreePath: 'E:/githome/demo',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        permissionLevel: 'L1',
        status: 'running',
      });
      await db.insert(sessions).values({
        id: 'ses_agy_geo',
        taskId: 't_agy_geo',
        hostId: 'h_err_1',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        permissionLevel: 'L1',
        externalThreadId: 'agy_thread_geo',
        status: 'running',
      });
      await db.insert(hostEvents).values([
        {
          id: 'ev_agy_u1',
          hostId: 'h_err_1',
          seq: 1,
          taskId: 't_agy_geo',
          sessionId: 'ses_agy_geo',
          eventType: 'message',
          payloadJson: { role: 'user', text: 'run test' },
          createdAt: new Date(),
        },
        {
          id: 'ev_agy_a1',
          hostId: 'h_err_1',
          seq: 2,
          taskId: 't_agy_geo',
          sessionId: 'ses_agy_geo',
          eventType: 'message',
          payloadJson: {
            role: 'assistant',
            text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
          },
          createdAt: new Date(),
        },
      ]);

      const settledStatuses: string[] = [];
      sessionService.onTaskTurnSettled((info) => {
        if (info.sessionId === 'ses_agy_geo') settledStatuses.push(info.status);
      });

      await emitHostEvent({
        seq: 3,
        taskId: 't_agy_geo',
        sessionId: 'ses_agy_geo',
        eventType: 'status',
        payload: { status: 'idle', turn: 'completed' },
      });

      const [taskAfter] = await db.select().from(tasks).where(eq(tasks.id, 't_agy_geo')).limit(1);
      const [sesAfter] = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, 'ses_agy_geo'))
        .limit(1);
      expect(taskAfter?.status).toBe('failed');
      expect(sesAfter?.status).toBe('failed');
      expect(settledStatuses).toEqual(['failed']);
    } finally {
      sessionService.stop();
      await dbHandle.close();
    }
  });
});
