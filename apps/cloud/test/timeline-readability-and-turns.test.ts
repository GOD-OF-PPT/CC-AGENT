import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { hostEvents, projects, sessions, tasks } from '../src/db/schema.js';
import { parseExternalTranscript } from '../src/external/transcript.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  coalesceTaskEventsForWire,
  isInternalSystemUserPrompt,
  unwrapRealUserPromptText,
} from '../src/sessions/wireProjection.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Timeline Dialogue-Guaranteed Pagination, Turn Directory, Supervisor Isolation & Live ID Parity', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let clientWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';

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
      bootstrapToken: 'test-bootstrap-tl-turns',
      sessionSecret: 'test-secret-tl-turns-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-tl-turns', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-tl-turns',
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
      body: { labelHint: 'TL-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'TL-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.38',
        defaultCloneRoot: '/repo',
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
              name: 'TL-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.38',
              lastSeq: 0,
              capabilities: ['command.output.stream', 'harness.capabilities'],
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  capabilities: {
                    nativeResume: true,
                    activeSteer: true,
                    conversationRollback: true,
                    permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
                    slashDiscovery: true,
                  },
                },
              ],
            }),
          ),
        );
      });
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') resolve();
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { repoPath?: string };
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: p.repoPath ?? '/repo/demo', branchName: 'feat/test' } },
                { id: frame.id },
              ),
            ),
          );
        }
        if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as { sessionId?: string };
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: p.sessionId, externalThreadId: 'ext_tl_1' } },
                { id: frame.id },
              ),
            ),
          );
        }
      });
      hostWs!.once('error', reject);
    });

    await server.dbHandle.db.insert(projects).values({
      id: 'prj_tl_test',
      hostId,
      name: 'tl-project',
      repoPath: '/repo/tl-project',
      defaultBranch: 'main',
      safeCommandsJson: [],
    });
  });

  afterAll(async () => {
    clientWs?.close();
    hostWs?.close();
    await server?.close();
  });

  it('preserves itemId and phase boundaries during wire coalescing, compacts per-turn usage ticks, and extracts Codex transcript phase', () => {
    const coalesced = coalesceTaskEventsForWire(
      [
        {
          id: 'ev_u1',
          seq: -1,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: { role: 'user', text: '分析并修复布局问题' },
          createdAt: '2026-12-30T01:00:00.000Z',
        },
        {
          id: 'ev_c1',
          seq: 1,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, itemId: 'msg_1', phase: 'commentary', text: '我先读取 ' },
          createdAt: '2026-12-30T01:00:01.000Z',
        },
        {
          id: 'ev_c2',
          seq: 2,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, itemId: 'msg_1', phase: 'commentary', text: '样式文件。' },
          createdAt: '2026-12-30T01:00:01.200Z',
        },
        {
          id: 'ev_usg_1',
          seq: 3,
          sessionId: 'ses_1',
          eventType: 'usage',
          payloadJson: { tokenUsage: { total: { totalTokens: 1200 }, last: { outputTokens: 40 } } },
          createdAt: '2026-12-30T01:00:01.400Z',
        },
        {
          id: 'ev_f1',
          seq: 4,
          sessionId: 'ses_1',
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, itemId: 'msg_2', phase: 'final_answer', text: '已完成修改。' },
          createdAt: '2026-12-30T01:00:02.000Z',
        },
        {
          id: 'ev_usg_2',
          seq: 5,
          sessionId: 'ses_1',
          eventType: 'usage',
          payloadJson: { tokenUsage: { total: { totalTokens: 2500 }, last: { outputTokens: 85 } } },
          createdAt: '2026-12-30T01:00:02.500Z',
        },
      ],
      { compactUsage: true },
    );

    // Distinct itemId/phase assistant messages NEVER glue into one blob, and per-turn usage ticks merge into 1
    const msgEvents = coalesced.filter((e) => e.eventType === 'message' && (e.payload as { role?: string }).role === 'assistant');
    expect(msgEvents).toHaveLength(2);
    expect(msgEvents[0]!.id).toBe('ev_c1');
    expect(msgEvents[0]!.payload).toMatchObject({
      text: '我先读取 样式文件。',
      coalesced: true,
      itemId: 'msg_1',
      phase: 'commentary',
    });
    expect(msgEvents[1]!.id).toBe('ev_f1');
    expect(msgEvents[1]!.payload).toMatchObject({
      text: '已完成修改。',
      coalesced: true,
      itemId: 'msg_2',
      phase: 'final_answer',
    });

    const usageEvents = coalesced.filter((e) => e.eventType === 'usage');
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]!.payload).toMatchObject({
      tokenUsage: {
        total: { totalTokens: 2500 },
        last: { outputTokens: 125 },
      },
    });

    expect(isInternalSystemUserPrompt('[SUPERVISOR_WAKE] reason=periodic')).toBe(true);
    expect(isInternalSystemUserPrompt('[SUBTASK_EVENT] child completed')).toBe(true);
    expect(unwrapRealUserPromptText('请帮我排查历史丢失原因')).toBe('请帮我排查历史丢失原因');

    const parsedCodex = parseExternalTranscript(
      'codex',
      [
        JSON.stringify({
          timestamp: '2026-12-30T01:00:00Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: '正在检查文件结构' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-30T01:00:05Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: '根因已定位。' }],
          },
        }),
      ].join('\n'),
    );
    expect(parsedCodex.messages).toHaveLength(2);
    expect(parsedCodex.messages[0]!.phase).toBe('commentary');
    expect(parsedCodex.messages[1]!.phase).toBe('final_answer');
  });

  it('isolates supervisor sessions, guarantees >=12 real dialogue turns on default detail load, builds full turnIndex, and supports anchor jump, gap fill & server dialogue search', async () => {
    await server.dbHandle.db.insert(tasks).values({
      id: 't_long_orchestrator',
      projectId: 'prj_tl_test',
      hostId,
      title: 'UI/交互细节改造模拟',
      description: 'long session',
      status: 'running',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      role: 'orchestrator',
      sourceRefJson: {
        importedMessages: [
          { id: 'imp_u1', role: 'user', text: '接管前提问 00：先评估整体布局', timestamp: '2026-12-29T00:00:00Z' },
          { id: 'imp_a1', role: 'assistant', text: '接管前回复 00：已完成布局评估', timestamp: '2026-12-29T00:00:10Z' },
        ],
      },
    });

    await server.dbHandle.db.insert(sessions).values([
      {
        id: 'ses_main_orch',
        taskId: 't_long_orchestrator',
        hostId,
        harness: 'codex',
        role: 'orchestrator',
        model: 'gpt-5.4',
        effort: 'xhigh',
        status: 'running',
        startedAt: new Date('2026-12-29T01:00:00Z'),
      },
      {
        id: 'ses_sup_ok',
        taskId: 't_long_orchestrator',
        hostId,
        harness: 'codex',
        role: 'supervisor',
        model: 'gpt-5.4-mini',
        effort: 'medium',
        status: 'ended',
        startedAt: new Date('2026-12-29T01:10:00Z'),
      },
      {
        id: 'ses_sup_failed',
        taskId: 't_long_orchestrator',
        hostId,
        harness: 'codex',
        role: 'supervisor',
        model: 'gpt-5.4-mini',
        effort: 'medium',
        status: 'failed',
        startedAt: new Date('2026-12-29T05:00:00Z'),
      },
    ]);

    const rows: Array<typeof hostEvents.$inferInsert> = [];
    const baseMs = Date.parse('2026-12-29T01:00:00Z');
    let seq = 1000;
    let ts = baseMs;

    // 25 real user turns, each with 14 tool calls + 3 usage ticks + 1 system subtask notification + 1 supervisor wake turn!
    for (let t = 1; t <= 25; t++) {
      const label = String(t).padStart(2, '0');
      rows.push({
        id: `ev_real_u_${label}`,
        hostId,
        seq: -t,
        sessionId: 'ses_main_orch',
        taskId: 't_long_orchestrator',
        eventType: 'message',
        payloadJson: {
          role: 'user',
          text: `真实用户提问 ${label}：请优化组件 detail-anchor-${label} <image name=[Image #1] path="/tmp/a.png"> </image>`,
        },
        createdAt: new Date((ts += 1000)),
      });

      for (let k = 1; k <= 14; k++) {
        rows.push({
          id: `ev_tool_${label}_${k}`,
          hostId,
          seq: seq++,
          sessionId: 'ses_main_orch',
          taskId: 't_long_orchestrator',
          eventType: 'tool_call',
          payloadJson: { toolName: 'exec_command', summary: `rg step ${k}` },
          createdAt: new Date((ts += 50)),
        });
      }

      for (let u = 1; u <= 3; u++) {
        rows.push({
          id: `ev_usg_${label}_${u}`,
          hostId,
          seq: seq++,
          sessionId: 'ses_main_orch',
          taskId: 't_long_orchestrator',
          eventType: 'usage',
          payloadJson: { tokenUsage: { total: { totalTokens: t * 1000 + u * 100 } } },
          createdAt: new Date((ts += 30)),
        });
      }

      if (t % 3 === 0) {
        rows.push({
          id: `ev_sys_sub_${label}`,
          hostId,
          seq: -(1000 + t),
          sessionId: 'ses_main_orch',
          taskId: 't_long_orchestrator',
          eventType: 'message',
          payloadJson: { role: 'user', text: `[SUBTASK_EVENT] 子会话已完成第 ${label} 阶段` },
          createdAt: new Date((ts += 40)),
        });
      }

      // Interleaved supervisor wakeup turn on ses_sup_ok — MUST NOT pollute main chat!
      rows.push(
        {
          id: `ev_sup_w_${label}`,
          hostId,
          seq: -(2000 + t),
          sessionId: 'ses_sup_ok',
          taskId: 't_long_orchestrator',
          eventType: 'message',
          payloadJson: { role: 'user', text: `[SUPERVISOR_WAKE] reason=periodic note="round-${label}"` },
          createdAt: new Date((ts += 40)),
        },
        {
          id: `ev_sup_r_${label}`,
          hostId,
          seq: seq++,
          sessionId: 'ses_sup_ok',
          taskId: 't_long_orchestrator',
          eventType: 'message',
          payloadJson: { role: 'assistant', delta: true, text: `主控进展正常（巡检 ${label}），无需人工介入。` },
          createdAt: new Date((ts += 40)),
        },
      );

      rows.push({
        id: `ev_real_a_${label}`,
        hostId,
        seq: seq++,
        sessionId: 'ses_main_orch',
        taskId: 't_long_orchestrator',
        eventType: 'message',
        payloadJson: {
          role: 'assistant',
          delta: true,
          itemId: `ans_${label}`,
          phase: 'final_answer',
          text: `已完成第 ${label} 轮改造（keyword-secret-${label}）。`,
        },
        createdAt: new Date((ts += 100)),
      });
    }

    // Latest failed supervisor error SHOULD still surface so quick-fallback recovery stays reachable
    rows.push({
      id: 'ev_sup_terminal_err',
      hostId,
      seq: seq++,
      sessionId: 'ses_sup_failed',
      taskId: 't_long_orchestrator',
      eventType: 'error',
      payloadJson: { message: 'Supervisor quota exhausted' },
      createdAt: new Date((ts += 100)),
    });

    await server.dbHandle.db.insert(hostEvents).values(rows);

    // 1) Default GET /api/tasks/:id (no eventsLimit query) guarantees >= 12 real user turns!
    const detail = await apiJson<{
      events: Array<{ id: string; sessionId: string | null; eventType: string; payload: Record<string, unknown> }>;
      eventsPagination: { hasMore: boolean; nextCursor: string | null };
      turnIndex: Array<{ id: string; turnNumber: number; preview: string; text: string; source: string }>;
      supervisorSummary: { sessionCount: number; wakeCount: number };
    }>('/api/tasks/t_long_orchestrator');

    expect(detail.status).toBe(200);
    // All 26 real user turns (1 imported + 25 live) appear in turnIndex, free of <image> XML & system wakes!
    expect(detail.data.turnIndex).toHaveLength(26);
    expect(detail.data.turnIndex[0]).toMatchObject({
      id: 'hist-m-imp_u1',
      turnNumber: 1,
      source: 'imported',
    });
    expect(detail.data.turnIndex[1]!.id).toBe('ev_real_u_01');
    expect(detail.data.turnIndex[25]!.id).toBe('ev_real_u_25');
    expect(detail.data.turnIndex[25]!.preview).not.toContain('<image');
    expect(detail.data.supervisorSummary).toEqual({ sessionCount: 2, wakeCount: 25 });

    // Zero supervisor messages leaked into main chat events, yet failed supervisor terminal error is preserved!
    expect(detail.data.events.some((e) => e.sessionId === 'ses_sup_ok')).toBe(false);
    expect(detail.data.events.some((e) => e.id === 'ev_sup_terminal_err')).toBe(true);

    const loadedRealUserTurns = detail.data.events.filter(
      (e) =>
        e.eventType === 'message' &&
        e.payload.role === 'user' &&
        String(e.payload.text ?? '').startsWith('真实用户提问'),
    );
    expect(loadedRealUserTurns.length).toBeGreaterThanOrEqual(12);
    expect(detail.data.eventsPagination.hasMore).toBe(true);

    // 2) Jump directly to early unloaded Turn 03 via anchor=ev:ev_real_u_03
    const anchorJump = await apiJson<{
      kind: 'events';
      mode: 'anchor';
      anchorEventId: string;
      events: Array<{ id: string }>;
      hasMore: boolean;
      hasGapAfter: boolean;
      gapAfterCursor: string | null;
    }>('/api/tasks/t_long_orchestrator/history?anchor=ev:ev_real_u_03');
    expect(anchorJump.status).toBe(200);
    expect(anchorJump.data.anchorEventId).toBe('ev_real_u_03');
    expect(anchorJump.data.events[0]!.id).toBe('ev_real_u_03');
    expect(anchorJump.data.hasMore).toBe(true);
    expect(anchorJump.data.hasGapAfter).toBe(true);
    expect(anchorJump.data.gapAfterCursor).toBeTruthy();

    // 3) Fill mid-timeline gap between anchor window end and next cursor using after=ev:...
    const lastAnchorEventId = anchorJump.data.events[anchorJump.data.events.length - 1]!.id;
    const gapFill = await apiJson<{
      kind: 'events';
      events: Array<{ id: string }>;
      gapFilled: boolean;
    }>(
      `/api/tasks/t_long_orchestrator/history?before=${encodeURIComponent(anchorJump.data.gapAfterCursor!)}&after=ev:${encodeURIComponent(lastAnchorEventId)}&limit=40`,
    );
    expect(gapFill.status).toBe(200);
    expect(gapFill.data.gapFilled).toBe(true);
    expect(gapFill.data.events.some((e) => e.id === lastAnchorEventId)).toBe(false);

    // 4) Full-history server dialogue search finds early unloaded Turn 02 without touching supervisor noise
    const searchRes = await apiJson<{
      items: Array<{ id: string; role: string; turnId: string | null; turnNumber: number | null; snippet: string }>;
      totalMatches: number;
    }>('/api/tasks/t_long_orchestrator/search?q=keyword-secret-02');
    expect(searchRes.status).toBe(200);
    expect(searchRes.data.totalMatches).toBe(1);
    expect(searchRes.data.items[0]).toMatchObject({
      id: 'ev_real_a_02',
      role: 'assistant',
      turnId: 'ev_real_u_02',
      turnNumber: 3, // 1 imported + 2nd live turn = #3
    });

    const supSearch = await apiJson<{ totalMatches: number }>(
      '/api/tasks/t_long_orchestrator/search?q=无需人工介入',
    );
    expect(supSearch.data.totalMatches).toBe(0);

    // 5) Dedicated supervisor inspection endpoint exposes all 25 supervisor wakes + 1 failed wake error cleanly
    const supEvents = await apiJson<{
      sessions: Array<{ id: string }>;
      items: Array<{ id: string; reason: string; note?: string; replyText: string; errorMessage?: string }>;
    }>('/api/tasks/t_long_orchestrator/supervisor-events');
    expect(supEvents.status).toBe(200);
    expect(supEvents.data.sessions).toHaveLength(2);
    expect(supEvents.data.items).toHaveLength(26);
    expect(supEvents.data.items[0]!.errorMessage).toBe('Supervisor quota exhausted');
    expect(supEvents.data.items[1]!.replyText).toContain('主控进展正常（巡检 25）');
  });

  it('stamps authoritative DB id onto live WebSocket host.event broadcasts and forks accurately from ws_<seq> & missing anchors', async () => {
    const createdTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: 'prj_tl_test',
        hostId,
        title: 'WS ID & Fork Parity',
        description: 'Initial user question',
        mode: 'main_dir',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        autoStart: true,
      },
    });
    expect(createdTask.status).toBe(201);
    const liveTaskId = createdTask.data.id;

    const observedBroadcastIds: string[] = [];
    clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { cookie: sessionCookie },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs!.once('open', () => resolve());
      clientWs!.once('error', reject);
    });
    clientWs.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as WSFrame;
      if (frame.type === 'host.event' && frame.payload) {
        const p = frame.payload as { id?: string; taskId?: string; seq?: number };
        if (p.taskId === liveTaskId && typeof p.id === 'string') {
          observedBroadcastIds.push(p.id);
        }
      }
    });

    const detailBefore = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${liveTaskId}`);
    const sesId = detailBefore.data.sessions[0]!.id;

    hostWs!.send(
      JSON.stringify(
        createWSFrame(
          'host.event',
          {
            seq: 1,
            sessionId: sesId,
            taskId: liveTaskId,
            eventType: 'message',
            payload: { role: 'assistant', delta: true, text: 'First turn answer' },
          },
          { seq: 1 },
        ),
      ),
    );

    const deadline = Date.now() + 5_000;
    while (observedBroadcastIds.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(observedBroadcastIds.length).toBeGreaterThanOrEqual(1);
    expect(observedBroadcastIds[0]).toMatch(/^hev_/);

    // Fork using provisional ws_1 and liveEventId ws_1_<sessionId> IDs resolves by seq=1 cleanly
    const forkedOk = await apiJson<{ id: string }>(`/api/tasks/${liveTaskId}/fork`, {
      method: 'POST',
      body: { fromEventId: `ws_1_${encodeURIComponent(sesId)}`, title: 'Forked at seq 1' },
    });
    expect(forkedOk.status).toBe(201);

    // Fork with nonexistent fromEventId fails explicitly instead of silently cloning full history
    const forkedMissing = await apiJson<{ error: string }>(`/api/tasks/${liveTaskId}/fork`, {
      method: 'POST',
      body: { fromEventId: 'hev_nonexistent_anchor_999' },
    });
    expect(forkedMissing.status).toBe(400);
    expect(forkedMissing.data.error).toContain('未找到');
  });
});
