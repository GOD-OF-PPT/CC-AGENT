import type { WSFrame } from '@cc-agent/protocol';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AuthEnv } from '../src/auth/middleware.js';
import { createDb } from '../src/db/index.js';
import {
  hostEvents,
  hosts,
  projects,
  taskHandoffContracts,
  tasks,
} from '../src/db/schema.js';
import { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';
import {
  coalesceTaskEventsForWire,
  projectEventPayloadForWire,
  sanitizeCodexQuestionReplySecrets,
  sortAndFilterTaskEvents,
} from '../src/sessions/wireProjection.js';
import { createTaskRoutes } from '../src/tasks/routes.js';
import { TaskService } from '../src/tasks/service.js';

async function createW6Harness(
  suffix: string,
  opts?: {
    externalService?: {
      canTaskHaveEarlierExternalHistory: (task: unknown) => boolean;
      getTaskPreTakeoverHistory: (task: unknown, o: unknown) => Promise<{
        messages: Array<{ role: string; text: string; id?: string }>;
        hasMore: boolean;
        nextCursor: string | null;
        historyTruncatedByHost: boolean;
      }>;
    };
  },
) {
  const dbHandle = await createDb('memory://');
  await dbHandle.ensureSchema();
  const hub = new HostHub(dbHandle.db);
  vi.spyOn(hub, 'broadcastToClients').mockImplementation((_frame: WSFrame) => {});
  const sessionService = new SessionService(dbHandle.db, hub);
  const taskService = new TaskService(dbHandle.db, hub, sessionService);
  const hostId = `hst_w6_${suffix}`;
  const projectId = `prj_w6_${suffix}`;

  await dbHandle.db.insert(hosts).values({
    id: hostId,
    name: `W6-${suffix}`,
    os: 'linux',
    arch: 'x64',
    version: '0.4.25',
    tokenHash: 'hash',
    online: true,
  });
  await dbHandle.db.insert(projects).values({
    id: projectId,
    hostId,
    name: 'w6-project',
    repoPath: '/tmp/w6-project',
    defaultBranch: 'main',
  });

  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', {
      sessionId: 'ses_w6_auth',
      csrfToken: 'csrf_w6',
      user: {
        id: 'u_w6',
        username: 'owner',
        displayName: 'Owner',
        preferencesJson: {},
      },
    } as never);
    await next();
  });
  app.route(
    '/api/tasks',
    createTaskRoutes(
      dbHandle.db,
      taskService,
      sessionService,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts?.externalService as never,
    ),
  );

  async function reqJson<T>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await app.request(`http://localhost${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  return {
    dbHandle,
    hub,
    sessionService,
    taskService,
    hostId,
    projectId,
    reqJson,
    async close() {
      sessionService.stop();
      await dbHandle.close();
    },
  };
}

describe('W6 shard regressions', () => {
  it('#16: resolves a tail-window coalesced cursor against full history without ending or jumping to external history', async () => {
    const getPreTakeoverHistory = vi.fn(async () => ({
      messages: [{ id: 'ext1', role: 'user', text: 'older external message' }],
      hasMore: false,
      nextCursor: null,
      historyTruncatedByHost: false,
    }));
    const ctx = await createW6Harness('pagination16', {
      externalService: {
        canTaskHaveEarlierExternalHistory: () => true,
        getTaskPreTakeoverHistory: getPreTakeoverHistory,
      },
    });
    try {
      const taskId = 't_w6_pag_7201';
      await ctx.dbHandle.db.insert(tasks).values({
        id: taskId,
        projectId: ctx.projectId,
        hostId: ctx.hostId,
        title: 'W6 7201 pagination',
        description: 'tail + full coalesce cursor stability',
        status: 'review',
        harness: 'droid',
        model: 'test-model',
        effort: 'high',
        source: 'external_takeover',
        originKind: 'external_resumed',
      });

      const baseMs = Date.parse('2026-12-29T00:00:00Z');
      const rows: Array<typeof hostEvents.$inferInsert> = [];
      let seq = 1;
      let ts = baseMs;
      // A first stream chunk (excluded by the 7200-row tail window)
      rows.push({
        id: 'ev_w6_a1',
        hostId: ctx.hostId,
        seq: seq++,
        sessionId: 'ses_A',
        taskId,
        eventType: 'message',
        payloadJson: { role: 'assistant', delta: true, text: 'A-first ' },
        createdAt: new Date((ts += 1)),
      });
      // B interleaved tool event breaks the coalescing run in full history
      rows.push({
        id: 'ev_w6_btool',
        hostId: ctx.hostId,
        seq: seq++,
        sessionId: 'ses_B',
        taskId,
        eventType: 'tool_call',
        payloadJson: { toolName: 'read_file', callId: 'call_b' },
        createdAt: new Date((ts += 1)),
      });
      // A's remaining 7080 continuous delta chunks
      for (let i = 2; i <= 7081; i++) {
        rows.push({
          id: `ev_w6_a${i}`,
          hostId: ctx.hostId,
          seq: seq++,
          sessionId: 'ses_A',
          taskId,
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, text: `chunk-${i} ` },
          createdAt: new Date((ts += 1)),
        });
      }
      // 119 independent tool events
      for (let i = 1; i <= 119; i++) {
        rows.push({
          id: `ev_w6_t${i}`,
          hostId: ctx.hostId,
          seq: seq++,
          sessionId: 'ses_A',
          taskId,
          eventType: 'tool_call',
          payloadJson: { toolName: 'read_file', callId: `call_t${i}` },
          createdAt: new Date((ts += 1)),
        });
      }
      expect(rows).toHaveLength(7201);
      for (let i = 0; i < rows.length; i += 500) {
        await ctx.dbHandle.db.insert(hostEvents).values(rows.slice(i, i + 500));
      }

      const detail = await ctx.reqJson<{
        events: Array<{ id: string; seq: number; eventType: string }>;
        eventsPagination: { hasMore: boolean; nextCursor: string | null; totalEvents: number };
      }>(`/api/tasks/${taskId}`);
      expect(detail.status).toBe(200);
      expect(detail.data.events).toHaveLength(120);
      expect(detail.data.events[0]?.id).toBe('ev_w6_a2');
      expect(detail.data.events[119]?.id).toBe('ev_w6_t119');
      expect(detail.data.eventsPagination.hasMore).toBe(true);
      expect(detail.data.eventsPagination.nextCursor).toBe('ev:ev_w6_a2');

      // Continue backward: anchor was resolved through full-history raw-id mapping instead of
      // being misclassified as start-of-history (which would jump to ext:initial).
      const history = await ctx.reqJson<{
        kind: 'events' | 'imported';
        events?: Array<{ id: string }>;
        hasMore: boolean;
        nextCursor: string | null;
      }>(
        `/api/tasks/${taskId}/history?before=${encodeURIComponent('ev:ev_w6_a2')}&limit=80`,
      );
      expect(history.status).toBe(200);
      expect(history.data.kind).toBe('events');
      expect(history.data.events?.map((e) => e.id)).toEqual(['ev_w6_a1', 'ev_w6_btool']);
      expect(history.data.hasMore).toBe(true);
      expect(history.data.nextCursor).toBe('ext:initial');
      expect(getPreTakeoverHistory).not.toHaveBeenCalled();

      const imported = await ctx.reqJson<{
        kind: 'events' | 'imported';
        messages?: Array<{ text?: string }>;
      }>(`/api/tasks/${taskId}/history?before=${encodeURIComponent('ext:initial')}&limit=80`);
      expect(imported.status).toBe(200);
      expect(imported.data.kind).toBe('imported');
      expect(imported.data.messages?.[0]?.text).toBe('older external message');
      expect(getPreTakeoverHistory).toHaveBeenCalledTimes(1);

      // Unknown cursor must not jump to external history or claim external records exist.
      getPreTakeoverHistory.mockClear();
      const unknown = await ctx.reqJson<{
        kind: 'events' | 'imported';
        events?: Array<{ id: string }>;
        hasMore: boolean;
        nextCursor: string | null;
      }>(`/api/tasks/${taskId}/history?before=${encodeURIComponent('ev:ev_missing')}&limit=80`);
      expect(unknown.status).toBe(200);
      expect(unknown.data.kind).toBe('events');
      expect(unknown.data.events).toEqual([]);
      expect(unknown.data.hasMore).toBe(false);
      expect(unknown.data.nextCursor).toBeNull();
      expect(getPreTakeoverHistory).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  }, 60_000);

  it('#16: window-independent seq sorting keeps coalesced run identities stable across windows', () => {
    const baseMs = Date.parse('2026-12-29T00:00:00Z');
    const mk = (id: string, seq: number, sessionId: string, text: string, delta = true) => ({
      id,
      seq,
      sessionId,
      eventType: 'message',
      payloadJson: { role: 'assistant', delta, text },
      createdAt: new Date(baseMs + seq),
    });
    const full = sortAndFilterTaskEvents(
      [
        mk('a1', 1, 'A', 'one '),
        mk('b1', 2, 'B', 'tool-like', false),
        mk('a2', 3, 'A', 'two '),
      ],
      'codex',
    );
    expect(full.map((e) => e.id)).toEqual(['a1', 'b1', 'a2']);
    const rawIdToWireIndex = new Map<string, number>();
    const coalesced = coalesceTaskEventsForWire(full, rawIdToWireIndex);
    expect(coalesced.map((e) => e.id)).toEqual(['a1', 'b1', 'a2']);
    expect(rawIdToWireIndex.get('a2')).toBe(2);
    // Tail-like window (without a1) coalesces a2..aN into the same first id
    const tail = sortAndFilterTaskEvents([mk('b1', 2, 'B', 'tool-like', false), mk('a2', 3, 'A', 'two '), mk('a3', 4, 'A', 'three ')], 'codex');
    const tailCoalesced = coalesceTaskEventsForWire(tail);
    expect(tailCoalesced.map((e) => e.id)).toEqual(['b1', 'a2']);
  });

  it('#30: task list/detail expose acceptance contract summary with round, reviewer, verdict and escalation reason', async () => {
    const ctx = await createW6Harness('acceptance30');
    try {
      await ctx.dbHandle.db.insert(tasks).values([
        {
          id: 't_w6_src',
          projectId: ctx.projectId,
          hostId: ctx.hostId,
          title: '待验收任务',
          description: 'impl',
          status: 'review',
          harness: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
        },
        {
          id: 't_w6_rev',
          projectId: ctx.projectId,
          hostId: ctx.hostId,
          title: '独立验收会话',
          description: 'review',
          status: 'running',
          harness: 'claude',
          model: 'claude-sonnet-4',
          effort: 'high',
        },
      ]);
      await ctx.dbHandle.db.insert(taskHandoffContracts).values({
        id: 'hc_w6_1',
        projectId: ctx.projectId,
        hostId: ctx.hostId,
        sourceTaskId: 't_w6_src',
        reviewerTaskId: 't_w6_rev',
        correlationId: 'corr_w6_1',
        triggerMode: 'on_turn_settle',
        criteria: '测试通过',
        disposalPolicy: 'require_human_approval',
        reworkPolicy: 'auto_return',
        maxRounds: 5,
        currentRound: 2,
        autoCreatedReviewer: true,
        status: 'escalated',
        lastSummary: '第二轮验收',
        verdictSummary: '连续两轮关键缺陷未修复',
      });

      const list = await ctx.reqJson<{
        items: Array<{
          id: string;
          acceptance?: {
            id: string;
            status: string;
            currentRound: number;
            maxRounds: number;
            reviewerTaskId: string;
            reviewerTitle: string | null;
            reviewerHarness: string | null;
            verdictSummary: string | null;
            escalationReason: string | null;
          };
        }>;
      }>('/api/tasks');
      expect(list.status).toBe(200);
      const listed = list.data.items.find((t) => t.id === 't_w6_src');
      expect(listed?.acceptance).toMatchObject({
        id: 'hc_w6_1',
        status: 'escalated',
        currentRound: 2,
        maxRounds: 5,
        reviewerTaskId: 't_w6_rev',
        reviewerTitle: '独立验收会话',
        reviewerHarness: 'claude',
        verdictSummary: '连续两轮关键缺陷未修复',
        escalationReason: '连续两轮关键缺陷未修复',
      });

      const detail = await ctx.reqJson<{
        task: {
          id: string;
          acceptance?: { status: string; currentRound: number; reviewerTitle: string | null };
        };
      }>('/api/tasks/t_w6_src');
      expect(detail.status).toBe(200);
      expect(detail.data.task.acceptance).toMatchObject({
        status: 'escalated',
        currentRound: 2,
        reviewerTitle: '独立验收会话',
      });
    } finally {
      await ctx.close();
    }
  });

  it('#31/#32: sanitizes Codex secret question replies in wire projection and separates visible prompt from Host wirePromptOverride', async () => {
    const rawXml = `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: '["request_user_input_async","call_w6",0]',
        question: '输入部署密钥',
        answer: 'super-secret-token-777',
        isSecret: true,
      },
      {
        questionItemId: '["request_user_input_async","call_w6",1]',
        question: '确认环境',
        answer: 'Staging',
      },
    ])}\n</send_user_message_question_reply>`;
    const sanitized = sanitizeCodexQuestionReplySecrets(rawXml);
    expect(sanitized.changed).toBe(true);
    expect(sanitized.text).toContain('••••••');
    expect(sanitized.text).not.toContain('super-secret-token-777');
    expect(sanitized.text).toContain('Staging');
    expect(sanitized.text).toContain('"isSecret":true');

    const sourcePayload = { role: 'user', text: rawXml };
    const projected = projectEventPayloadForWire('message', 9, sourcePayload) as {
      text: string;
    };
    expect(projected.text).not.toContain('super-secret-token-777');
    expect(projected.text).toContain('••••••');
    // original object in DB row must not be mutated
    expect(sourcePayload.text).toContain('super-secret-token-777');

    const ctx = await createW6Harness('secret31');
    try {
      await ctx.dbHandle.db.insert(tasks).values({
        id: 't_w6_sec',
        projectId: ctx.projectId,
        hostId: ctx.hostId,
        title: '敏感问答任务',
        description: 'secret',
        status: 'running',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
      });
      await ctx.dbHandle.db.insert(hostEvents).values({
        id: 'ev_w6_raw_reply',
        hostId: ctx.hostId,
        seq: 1,
        sessionId: 'ses_sec',
        taskId: 't_w6_sec',
        eventType: 'message',
        payloadJson: { role: 'user', text: rawXml },
        createdAt: new Date('2026-12-29T01:00:00Z'),
      });
      const detail = await ctx.reqJson<{
        events: Array<{ id: string; payload: { text?: string } }>;
      }>('/api/tasks/t_w6_sec');
      expect(detail.status).toBe(200);
      const replyEvent = detail.data.events.find((e) => e.id === 'ev_w6_raw_reply');
      expect(replyEvent?.payload.text).toContain('••••••');
      expect(replyEvent?.payload.text).not.toContain('super-secret-token-777');

      const sendSpy = vi
        .spyOn(ctx.sessionService, 'sendMessage')
        .mockResolvedValue({ sessionId: 'ses_sec' });
      const steerSpy = vi
        .spyOn(ctx.sessionService, 'steerMessage')
        .mockResolvedValue({ sessionId: 'ses_sec', steered: true, mode: 'native' });

      const maskedXml = sanitized.text;
      const res = await ctx.reqJson<{ sessionId: string }>('/api/tasks/t_w6_sec/messages', {
        method: 'POST',
        body: JSON.stringify({
          prompt: maskedXml,
          wirePromptOverride: rawXml,
          dispatchMode: 'steer',
        }),
      });
      expect(res.status).toBe(200);
      expect(steerSpy).not.toHaveBeenCalled();
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const firstArg = sendSpy.mock.calls[0]?.[1] as string;
      const internalOpts = sendSpy.mock.calls[0]?.[9] as
        | { wirePromptOverride?: string }
        | undefined;
      expect(firstArg).toContain('••••••');
      expect(firstArg).not.toContain('super-secret-token-777');
      expect(internalOpts?.wirePromptOverride).toBe(rawXml);
      expect(internalOpts?.wirePromptOverride).toContain('super-secret-token-777');

      // Even an older client sending raw XML as the visible prompt is sanitized server-side.
      sendSpy.mockClear();
      const legacyRes = await ctx.reqJson<{ sessionId: string }>('/api/tasks/t_w6_sec/messages', {
        method: 'POST',
        body: JSON.stringify({ prompt: rawXml }),
      });
      expect(legacyRes.status).toBe(200);
      const legacyVisible = sendSpy.mock.calls[0]?.[1] as string;
      const legacyOpts = sendSpy.mock.calls[0]?.[9] as
        | { wirePromptOverride?: string }
        | undefined;
      expect(legacyVisible).not.toContain('super-secret-token-777');
      expect(legacyVisible).toContain('••••••');
      expect(legacyOpts?.wirePromptOverride).toBe(rawXml);
    } finally {
      await ctx.close();
    }
  });
});
