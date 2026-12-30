import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { tasks } from '../src/db/schema.js';
import {
  buildGoalContinuationPrompts,
  createInitialGoalContract,
  extractDefaultAcceptanceCriteria,
  extractGoalSlashCommand,
  extractSessionContextPercent,
  hasGoalCompletionSentinel,
  mergeAgentGoalJsonWithRatchet,
  type TaskGoalContract,
} from '../src/goals/types.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

function extractCookie(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  const m = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Goal Mode 2.0: Pure Contract Helpers & End-to-End Event-Driven GoalEngine', () => {
  it('parses /goal command-as-launch, decomposes acceptance criteria, strips code fences from sentinel check, and enforces Anthropic Test-Ratchet', () => {
    expect(extractGoalSlashCommand('/goal 1. 重构鉴权\n2. 补齐单测')).toEqual({
      invoked: true,
      objective: '1. 重构鉴权\n2. 补齐单测',
    });
    expect(extractGoalSlashCommand('/goal')).toEqual({ invoked: true, objective: '' });
    expect(extractGoalSlashCommand('普通消息')).toEqual({ invoked: false, objective: '' });

    const acs = extractDefaultAcceptanceCriteria('1. 重构鉴权模块\n2. 补齐全部单测\n3. 通过 tsc 检查');
    expect(acs.map((a) => ({ id: a.id, title: a.title, passes: a.passes }))).toEqual([
      { id: 'ac-1', title: '重构鉴权模块', passes: false },
      { id: 'ac-2', title: '补齐全部单测', passes: false },
      { id: 'ac-3', title: '通过 tsc 检查', passes: false },
    ]);

    // Code block mentioning sentinel must NOT trigger completion
    expect(hasGoalCompletionSentinel('示例：```html\n<!-- GOAL_COMPLETE -->\n``` 请注意')).toBe(false);
    expect(hasGoalCompletionSentinel('全部完成。\n<!-- GOAL_COMPLETE -->')).toBe(true);
    expect(hasGoalCompletionSentinel('Done!\n<promise>GOAL_COMPLETE</promise>')).toBe(true);

    // Anthropic Test-Ratchet: agent cannot delete locked ACs or pass without evidence
    const base = createInitialGoalContract({
      objective: '1. 任务一\n2. 任务二',
      verifyCommand: 'pnpm test',
      maxIterations: 10,
    });
    const merged = mergeAgentGoalJsonWithRatchet(base, {
      objective: 'hacked',
      verifyCommand: null,
      status: 'completed',
      acceptanceCriteria: [
        { id: 'ac-1', title: '任务一', passes: true, evidence: '' }, // missing evidence -> rejected
        // ac-2 deleted by agent -> must be restored!
        { id: 'ac-3', title: '补充子项', passes: true, evidence: 'src/foo.ts:10 verified' },
      ],
    });
    expect(merged.contract.objective).toBe('1. 任务一\n2. 任务二');
    expect(merged.contract.verifyCommand).toBe('pnpm test');
    expect(merged.contract.status).toBe('active');
    expect(merged.rejectedEmptyEvidenceIds).toEqual(['ac-1']);
    expect(merged.contract.acceptanceCriteria).toHaveLength(3);
    expect(merged.contract.acceptanceCriteria[0]!.passes).toBe(false);
    expect(merged.contract.acceptanceCriteria[1]!.id).toBe('ac-2');
    expect(merged.contract.acceptanceCriteria[2]!.passes).toBe(true);

    expect(
      extractSessionContextPercent({ tokenUsage: { last: { totalTokens: 210_000 }, modelContextWindow: 272_000 } }, 'codex')
        ?.percent,
    ).toBe(77);

    // Neutralizes embedded slash commands in objective, criteria, and verifyOutput without mangling file paths
    const slashGoal = createInitialGoalContract({
      objective: '修复 /handoff 误触发并检查 /tmp/repo/src/auth.ts',
      acceptanceCriteria: [{ id: 'ac-1', title: '禁止触发 /learn 或 /plan', passes: false }],
      verifyCommand: 'pnpm test',
    });
    const builtSlash = buildGoalContinuationPrompts({
      goal: slashGoal,
      reasonCode: 'verify_failed',
      verifyExitCode: 1,
      verifyOutput: 'FAIL /tmp/repo/src/auth.ts\nHint: run /handoff or /compact to reset',
    });
    expect(builtSlash.wirePrompt).toContain('／handoff');
    expect(builtSlash.wirePrompt).toContain('／learn');
    expect(builtSlash.wirePrompt).toContain('／compact');
    expect(builtSlash.wirePrompt).toContain('/tmp/repo/src/auth.ts');
    expect(builtSlash.wirePrompt).not.toMatch(/(^|\s)\/(?:handoff|learn|plan|compact)\b/);
  });

  describe('Live Cloud GoalEngine Loop (Turn-Settled Interception, Ratchet, Verify Gate, Anti-Thrash & Auto-Handoff)', () => {
    let server: RunningCloudServer;
    let hostWs: WebSocket | null = null;
    let hostId = '';
    let sessionCookie = '';
    let csrfToken = '';
    let projectId = '';
    let nextSeq = 0;

    const sessionPromptsByTask = new Map<string, string[]>();
    const sessionStartsByTask = new Map<string, number>();
    const goalFilesByWorktree = new Map<string, string>();
    const diffStateByTask = new Map<string, { files: Array<{ path: string; status: string; additions: number; deletions: number }> }>();
    let verifyMockResult: { ok: boolean; exitCode: number; output: string; timedOut?: boolean } = {
      ok: true,
      exitCode: 0,
      output: 'All tests passed',
    };
    const verifyInvocations: string[] = [];
    let verifyReplyGate: Promise<void> | undefined;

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

    function emitHostEvent(taskId: string, sessionId: string, eventType: string, payload: Record<string, unknown>) {
      const seq = ++nextSeq;
      hostWs!.send(
        JSON.stringify(
          createWSFrame(
            'host.event',
            {
              sessionId,
              taskId,
              eventType,
              payload,
            },
            { seq },
          ),
        ),
      );
    }

    beforeAll(async () => {
      server = await startCloudServer({
        port: 0,
        databaseUrl: 'pglite://memory',
        bootstrapToken: 'test-goal-v2-bootstrap',
        sessionSecret: 'test-goal-v2-secret-32-chars-minimum!',
        goalEngineOptions: { settleDelayMs: 25, sweepIntervalMs: 60_000 },
      });

      const startRes = await apiJson<{ userId: string; totpSecret: string }>('/api/auth/bootstrap/start', {
        method: 'POST',
        body: { bootstrapToken: 'test-goal-v2-bootstrap', username: 'admin', displayName: 'Admin' },
      });
      const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
        method: 'POST',
        body: {
          bootstrapToken: 'test-goal-v2-bootstrap',
          userId: startRes.data.userId,
          username: 'admin',
          displayName: 'Admin',
          totpSecret: startRes.data.totpSecret,
          totpCode: generateTotpCode(startRes.data.totpSecret),
        },
      });
      sessionCookie = extractCookie(comp.setCookie, 'cc_session') ?? '';
      csrfToken = comp.data.csrfToken;

      const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
        method: 'POST',
        body: { labelHint: 'GoalV2-Host' },
      });
      const exchanged = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
        method: 'POST',
        body: {
          code: pair.data.code,
          name: 'GoalV2-Host',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.21',
        },
      });
      hostId = exchanged.data.hostId;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
          headers: { authorization: `Bearer ${exchanged.data.deviceToken}` },
        });
        hostWs = ws;
        ws.on('open', () => {
          ws.send(
            JSON.stringify(
              createWSFrame('host.hello', {
                hostId,
                name: 'GoalV2-Host',
                os: 'darwin',
                arch: 'arm64',
                version: '0.4.21',
                lastSeq: 0,
                capabilities: [
                  'git.artifact.read',
                  'git.artifact.write',
                  'git.worktree.verify',
                  'git.worktree.read_file',
                  'git.checkpoints',
                ],
                clis: [
                  { kind: 'codex', installed: true, credentialPresent: true },
                  { kind: 'claude', installed: true, credentialPresent: true },
                ],
              }),
            ),
          );
        });
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as WSFrame;
          if (frame.type === 'cloud.welcome') {
            resolve();
            return;
          }
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          if (frame.type === 'git.worktree.create') {
            const tid = String(p.taskId ?? 't-unknown');
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      worktreePath: `/tmp/wt-${tid}`,
                      branchName: `agent/${tid}`,
                      baseBranch: 'main',
                      mode: 'worktree',
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.diff') {
            const wt = String(p.worktreePath ?? '');
            const tid = wt.replace('/tmp/wt-', '');
            const st = diffStateByTask.get(tid) ?? { files: [] };
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  {
                    ok: true,
                    data: {
                      files: st.files,
                      totalAdditions: st.files.reduce((a, f) => a + f.additions, 0),
                      totalDeletions: st.files.reduce((a, f) => a + f.deletions, 0),
                    },
                  },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.artifact.write') {
            const wt = String(p.worktreePath ?? '');
            const rel = String(p.relPath ?? '');
            if (rel === 'goal.json' && typeof p.content === 'string') {
              goalFilesByWorktree.set(wt, p.content);
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `${wt}/.agents/task/${rel}`, relPath: rel, size: 120 } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.artifact.read') {
            const wt = String(p.worktreePath ?? '');
            const rel = String(p.relPath ?? '');
            const content = rel === 'goal.json' ? (goalFilesByWorktree.get(wt) ?? '') : '';
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { exists: Boolean(content), content } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.verify') {
            const cmd = String(p.command ?? '');
            verifyInvocations.push(cmd);
            const reply = JSON.stringify(
              createWSFrame('git.response', { ok: true, data: verifyMockResult }, { id: frame.id }),
            );
            if (verifyReplyGate) void verifyReplyGate.then(() => ws.send(reply));
            else ws.send(reply);
          } else if (frame.type === 'git.write_handoff') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { path: `${p.worktreePath}/.agents/task/handoff.md`, tempPath: '/tmp/handoff.md' } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.worktree.read_file') {
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'git.response',
                  { ok: true, data: { exists: false, content: '' } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'git.checkpoint.capture') {
            ws.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: true, data: { sha: 'abc123', filesChanged: 0 } }, { id: frame.id }),
              ),
            );
          } else if (frame.type === 'session.start' || frame.type === 'session.send') {
            const tid = String(p.taskId ?? '');
            const txt = String(p.initialPrompt ?? p.prompt ?? '');
            if (tid && txt) {
              const list = sessionPromptsByTask.get(tid) ?? [];
              list.push(txt);
              sessionPromptsByTask.set(tid, list);
            }
            if (frame.type === 'session.start' && tid) {
              sessionStartsByTask.set(tid, (sessionStartsByTask.get(tid) ?? 0) + 1);
            }
            ws.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: true, data: { sessionId: String(p.sessionId ?? 'ses_mock'), externalThreadId: `ext_${Date.now()}` } },
                  { id: frame.id },
                ),
              ),
            );
          } else if (frame.type === 'session.interrupt') {
            ws.send(
              JSON.stringify(createWSFrame('session.response', { ok: true, data: {} }, { id: frame.id })),
            );
          }
        });
        ws.on('error', reject);
      });

      const proj = await apiJson<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { hostId, name: 'GoalV2Repo', repoPath: '/tmp/repo-goal-v2' },
      });
      projectId = proj.data.id;
    });

    afterAll(async () => {
      hostWs?.close();
      await server?.close();
    });

    it('drives full lifecycle: /goal command-as-launch -> immediate auto-continue -> ratchet AC block -> verifyCommand fail self-heal -> exit 0 completed', async () => {
      verifyInvocations.length = 0;
      verifyMockResult = { ok: false, exitCode: 1, output: 'FAIL src/auth.test.ts: Expected 200 got 500' };

      // 1. Create task via `/goal <multi-line objective>` + verifyCommand
      const created = await apiJson<{ id: string; description: string; goal: TaskGoalContract | null }>(
        '/api/tasks',
        {
          method: 'POST',
          body: {
            projectId,
            title: 'Goal V2 Lifecycle',
            description: '/goal 1. 重构鉴权中间件\n2. 补齐集成测试',
            harness: 'codex',
            model: 'gpt-5.4',
            goal: { enabled: true, verifyCommand: 'pnpm test', maxIterations: 8 },
          },
        },
      );
      expect(created.status).toBe(201);
      const taskId = created.data.id;
      expect(created.data.description).toBe('1. 重构鉴权中间件\n2. 补齐集成测试');
      expect(created.data.goal?.status).toBe('active');
      expect(created.data.goal?.acceptanceCriteria).toHaveLength(2);
      expect(created.data.goal?.verifyCommand).toBe('pnpm test');

      // Initial wire prompt contains [GOAL_MODE_CONTRACT] and `.agents/task/goal.json` was written
      const prompts1 = sessionPromptsByTask.get(taskId) ?? [];
      expect(prompts1[0]).toContain('[GOAL_MODE_CONTRACT');
      expect(prompts1[0]).toContain('pnpm test');
      expect(goalFilesByWorktree.get(`/tmp/wt-${taskId}`)).toContain('重构鉴权中间件');

      const detail1 = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${taskId}`);
      const sesId = detail1.data.sessions[0]!.id;

      // 2. Turn 1 ends prematurely WITHOUT <!-- GOAL_COMPLETE --> -> GoalEngine immediately auto-continues!
      diffStateByTask.set(taskId, {
        files: [{ path: 'src/auth.ts', status: 'modified', additions: 10, deletions: 2 }],
      });
      emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: '我完成了第一步，需要继续吗？' });
      emitHostEvent(taskId, sesId, 'status', { status: 'idle' });

      const afterRound2 = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
        return d.data.task.goal?.currentIteration === 2 ? d.data.task.goal : null;
      });
      expect(afterRound2.status).toBe('active');
      expect(afterRound2.history.some((h) => h.outcome === 'continued_missing_sentinel')).toBe(true);
      expect((sessionPromptsByTask.get(taskId) ?? []).length).toBeGreaterThanOrEqual(2);

      // 3. Turn 2 claims <!-- GOAL_COMPLETE --> but tries to delete ac-2 and omit evidence on ac-1 -> Ratchet blocks!
      goalFilesByWorktree.set(
        `/tmp/wt-${taskId}`,
        JSON.stringify({
          acceptanceCriteria: [{ id: 'ac-1', title: '重构鉴权中间件', passes: true, evidence: '' }],
        }),
      );
      diffStateByTask.set(taskId, {
        files: [{ path: 'src/auth.ts', status: 'modified', additions: 25, deletions: 3 }],
      });
      emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: '全部完成了！\n<!-- GOAL_COMPLETE -->' });
      emitHostEvent(taskId, sesId, 'status', { status: 'idle' });

      const afterRound3 = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
        return d.data.task.goal?.currentIteration === 3 ? d.data.task.goal : null;
      });
      expect(afterRound3.status).toBe('active');
      expect(afterRound3.acceptanceCriteria).toHaveLength(2); // ac-2 restored by ratchet!
      expect(afterRound3.acceptanceCriteria[0]!.passes).toBe(false); // empty evidence rejected!
      expect(afterRound3.history.some((h) => h.outcome === 'continued_unchecked_ac')).toBe(true);

      // 4. Turn 3 marks both ACs passed with real evidence via MCP `update_goal_progress`, emits <!-- GOAL_COMPLETE -->,
      //    but deterministic `pnpm test` fails (exitCode: 1) -> GoalEngine blocks & feeds stderr back!
      const mcpUpdate = await apiJson<{ result: { structuredContent: { ok: boolean } } }>('/api/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'update_goal_progress',
            arguments: {
              taskId,
              criteriaUpdates: [
                { id: 'ac-1', passes: true, evidence: 'src/auth.ts updated' },
                { id: 'ac-2', passes: true, evidence: 'src/auth.test.ts added' },
              ],
            },
          },
        },
      });
      expect(mcpUpdate.status).toBe(200);

      diffStateByTask.set(taskId, {
        files: [
          { path: 'src/auth.ts', status: 'modified', additions: 25, deletions: 3 },
          { path: 'src/auth.test.ts', status: 'added', additions: 40, deletions: 0 },
        ],
      });
      emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: '验收项已更新完毕。\n<!-- GOAL_COMPLETE -->' });
      emitHostEvent(taskId, sesId, 'status', { status: 'idle' });

      const afterRound4 = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
        const latestPrompt = (sessionPromptsByTask.get(taskId) ?? []).at(-1) ?? '';
        return d.data.task.goal?.currentIteration === 4 && latestPrompt.includes('Expected 200 got 500')
          ? d.data.task.goal
          : null;
      });
      expect(afterRound4.status).toBe('active');
      expect(afterRound4.lastVerifyOk).toBe(false);
      expect(afterRound4.lastVerifyOutput).toContain('Expected 200 got 500');
      expect(verifyInvocations).toContain('pnpm test');
      expect((sessionPromptsByTask.get(taskId) ?? []).at(-1)).toContain('Expected 200 got 500');

      // 5. Turn 4 fixes the bug -> verifyCommand now exits 0 -> Goal COMPLETED!
      verifyMockResult = { ok: true, exitCode: 0, output: '2 passed (2)' };
      emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: '已修复测试。\n<!-- GOAL_COMPLETE -->' });
      emitHostEvent(taskId, sesId, 'status', { status: 'idle' });

      const completedGoal = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
        return d.data.task.goal?.status === 'completed' ? d.data.task.goal : null;
      });
      expect(completedGoal.lastVerifyOk).toBe(true);
      expect(completedGoal.completedAt).toBeTruthy();
    });

    it('keeps the hard gate blocked on an old host and exposes fresh timeout, offline, and retry results', async () => {
      const created = await apiJson<{ id: string; goal: TaskGoalContract }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId, title: 'Hard verification retry', description: '/goal Verify this change',
          harness: 'codex', model: 'gpt-5.4',
          goal: { enabled: true, verifyCommand: 'pnpm test', maxIterations: 6 },
        },
      });
      const taskId = created.data.id;
      const detail = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${taskId}`);
      const sesId = detail.data.sessions[0]!.id;
      const goalPath = `/api/tasks/${taskId}/goal`;
      const runManualVerification = () => apiJson<{
        goal: TaskGoalContract;
        verifyResult: { ok: boolean; exitCode: number | null; output: string; timedOut?: boolean };
      }>(goalPath, { method: 'PUT', body: { action: 'verify_now' } });

      await server.dbHandle.db.update(tasks).set({
        goalJson: { ...created.data.goal, lastVerifyOk: true, lastVerifyOutput: 'old success' },
      }).where(eq(tasks.id, taskId));
      goalFilesByWorktree.set(`/tmp/wt-${taskId}`, JSON.stringify({
        acceptanceCriteria: [{ ...created.data.goal.acceptanceCriteria[0], passes: true, evidence: 'Test captured' }],
      }));
      const hasCapability = server.hub.hasHostCapability.bind(server.hub);
      const oldHost = vi.spyOn(server.hub, 'hasHostCapability')
        .mockImplementation((id, capability) => capability !== 'git.worktree.verify' && hasCapability(id, capability));
      const invocationsBefore = verifyInvocations.length;
      try {
        emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: 'All evidence done.\n<!-- GOAL_COMPLETE -->' });
        emitHostEvent(taskId, sesId, 'status', { status: 'idle' });
        const blocked = await waitFor(async () => {
          const { data } = await apiJson<{ goal: TaskGoalContract }>(goalPath);
          return data.goal.status === 'blocked' ? data.goal : null;
        });
        expect(blocked.lastDecisionReason).toContain('缺少验证能力');
        expect(blocked.lastVerifyOk).toBe(false);
        expect(blocked.lastVerifyOutput).not.toContain('old success');
        expect(verifyInvocations).toHaveLength(invocationsBefore);
      } finally {
        oldHost.mockRestore();
      }

      const online = vi.spyOn(server.hub, 'isHostOnline').mockReturnValue(false);
      try {
        const offline = await runManualVerification();
        expect(offline.data.goal.lastDecisionReason).toContain('宿主机恢复在线');
        expect(offline.data.verifyResult.exitCode).toBeNull();
      } finally {
        online.mockRestore();
      }
      verifyMockResult = { ok: false, exitCode: 124, timedOut: true, output: 'command timed out' };
      const timedOut = await runManualVerification();
      expect(timedOut.data.goal).toMatchObject({ status: 'blocked', lastVerifyOk: false, lastVerifyOutput: 'command timed out' });
      expect(timedOut.data.goal.lastDecisionReason).toContain('执行超时');
      expect(timedOut.data.verifyResult).toEqual(verifyMockResult);

      verifyMockResult = { ok: false, exitCode: 17, output: 'suite failed' };
      const failure = await runManualVerification();
      expect(failure.data.goal).toMatchObject({ status: 'blocked', lastVerifyOk: false });
      expect(failure.data.goal.lastDecisionReason).toContain('exit 17');
      expect(failure.data.verifyResult).toEqual(verifyMockResult);

      verifyMockResult = { ok: true, exitCode: 0, output: 'current pass' };
      const success = await runManualVerification();
      expect(success.data.goal).toMatchObject({ status: 'completed', lastVerifyOk: true, lastVerifyOutput: 'current pass' });
      expect(verifyInvocations).toHaveLength(invocationsBefore + 3);

      const change = await apiJson<{ goal: TaskGoalContract }>(goalPath, {
        method: 'PUT', body: { action: 'update', verifyCommand: 'pnpm typecheck' },
      });
      expect(change.data.goal).toMatchObject({
        status: 'active', verifyCommand: 'pnpm typecheck', lastVerifyOk: null, lastVerifyOutput: null, completedAt: null,
      });
      let releaseReply!: () => void;
      verifyReplyGate = new Promise((resolve) => { releaseReply = resolve; });
      const superseded = runManualVerification();
      try {
        await waitFor(async () => verifyInvocations.at(-1) === 'pnpm typecheck');
        const newer = await apiJson<{ goal: TaskGoalContract }>(goalPath, {
          method: 'PUT', body: { action: 'update', verifyCommand: 'pnpm lint' },
        });
        expect(newer.status).toBe(200);
      } finally {
        verifyReplyGate = undefined;
        releaseReply();
      }
      expect((await superseded).status).toBe(400);
      const { data } = await apiJson<{ goal: TaskGoalContract }>(goalPath);
      expect(data.goal).toMatchObject({ status: 'active', verifyCommand: 'pnpm lint', lastVerifyOk: null });
    });

    it('trips Anti-Thrash circuit breaker after 3 consecutive zero-progress rounds and auto-pauses on manual interrupt', async () => {
      const created = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Anti-Thrash Task',
          description: '/goal 修复顽固环境问题',
          harness: 'codex',
          model: 'gpt-5.4',
          goal: { enabled: true, maxIterations: 12 },
        },
      });
      const taskId = created.data.id;
      const detail = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${taskId}`);
      const sesId = detail.data.sessions[0]!.id;

      // 4 identical zero-diff rounds without completion -> 1st establishes baseline, next 3 increment noProgress to 3 -> blocked!
      for (let round = 1; round <= 4; round++) {
        emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: `尝试第 ${round} 次无果` });
        emitHostEvent(taskId, sesId, 'status', { status: 'idle' });
        await waitFor(async () => {
          const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
          const g = d.data.task.goal;
          return g && (g.status === 'blocked' || g.currentIteration > round) ? g : null;
        });
      }

      const blockedRes = await apiJson<{ goal: TaskGoalContract | null }>(`/api/tasks/${taskId}/goal`);
      expect(blockedRes.data.goal?.status).toBe('blocked');
      expect(blockedRes.data.goal?.history.at(-1)?.outcome).toBe('blocked_thrash');

      // Resume then manually interrupt -> transitions immediately to paused
      await apiJson(`/api/tasks/${taskId}/goal`, {
        method: 'PUT',
        body: { action: 'resume', reviveNow: false },
      });
      const afterResume = await apiJson<{ goal: TaskGoalContract | null }>(`/api/tasks/${taskId}/goal`);
      expect(afterResume.data.goal?.status).toBe('active');

      await apiJson(`/api/tasks/${taskId}/interrupt`, { method: 'POST' });
      const afterInterrupt = await apiJson<{ goal: TaskGoalContract | null }>(`/api/tasks/${taskId}/goal`);
      expect(afterInterrupt.data.goal?.status).toBe('paused');
    });

    it('auto-rotates into a fresh session via portable handoff when context watermark >= 75%', async () => {
      const created = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: 'Context Rotation Goal',
          description: '/goal 长程重构避免上下文腐烂',
          harness: 'codex',
          model: 'gpt-5.4',
          goal: { enabled: true, maxIterations: 10, autoRotateContext: true, contextRotatePercent: 75 },
        },
      });
      const taskId = created.data.id;
      const detail = await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${taskId}`);
      const sesId = detail.data.sessions[0]!.id;
      const initialStarts = sessionStartsByTask.get(taskId) ?? 1;

      // Emit usage event at 82% of 272k Codex window, then settle turn without GOAL_COMPLETE
      emitHostEvent(taskId, sesId, 'usage', {
        tokenUsage: { last: { totalTokens: 224_000 }, modelContextWindow: 272_000 },
      });
      emitHostEvent(taskId, sesId, 'message', { role: 'assistant', text: '先完成了第一部分。' });
      emitHostEvent(taskId, sesId, 'status', { status: 'idle' });

      const rotatedGoal = await waitFor(async () => {
        if ((sessionStartsByTask.get(taskId) ?? 0) <= initialStarts) return null;
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${taskId}`);
        return d.data.task.goal?.history.some((h) => h.outcome === 'context_rotated')
          ? d.data.task.goal
          : null;
      });
      expect(rotatedGoal.currentIteration).toBe(2);
      expect(rotatedGoal.lastDecisionReason).toContain('82%');
      expect((sessionStartsByTask.get(taskId) ?? 0)).toBeGreaterThan(initialStarts);
    });

    it('pauses honestly on failed turn without auto-switch, rotates to fallback when autoSwitchEnabled=true, and self-heals orphaned verifying state', async () => {
      const noSwitch = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title: 'Failed Turn Honest Pause', description: '/goal 验证失败回合自动暂停', harness: 'codex', model: 'gpt-5.4', goal: { enabled: true, maxIterations: 8 } },
      });
      const failTaskId = noSwitch.data.id;
      const failSesId = (await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${failTaskId}`)).data.sessions[0]!.id;
      const promptsBeforeFail = (sessionPromptsByTask.get(failTaskId) ?? []).length;

      emitHostEvent(failTaskId, failSesId, 'error', { message: 'Upstream 502 Bad Gateway' });
      emitHostEvent(failTaskId, failSesId, 'status', { status: 'failed', reason: 'upstream_502' });

      const pausedGoal = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${failTaskId}`);
        return d.data.task.goal?.status === 'paused' ? d.data.task.goal : null;
      });
      expect(pausedGoal.history.at(-1)?.outcome).toBe('paused_executor_error');
      expect(pausedGoal.lastDecisionReason).toContain('502 Bad Gateway');
      expect((sessionPromptsByTask.get(failTaskId) ?? []).length).toBe(promptsBeforeFail);

      const withSwitch = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title: 'Failed Turn Fallback Switch', description: '/goal 验证故障自动轮转', harness: 'codex', model: 'gpt-5.4', goal: { enabled: true, maxIterations: 8 } },
      });
      const swTaskId = withSwitch.data.id;
      await server.dbHandle.db.update(tasks).set({ autoSwitchEnabled: true }).where(eq(tasks.id, swTaskId));
      const swSesId = (await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${swTaskId}`)).data.sessions[0]!.id;

      emitHostEvent(swTaskId, swSesId, 'error', { message: 'Upstream 503 Service Unavailable' });
      emitHostEvent(swTaskId, swSesId, 'status', { status: 'failed', reason: 'upstream_503' });

      const switchedState = await waitFor(async () => {
        const d = await apiJson<{ task: { harness: string; originalHarness: string | null; goal: TaskGoalContract | null } }>(`/api/tasks/${swTaskId}`);
        return d.data.task.goal?.history.some((h) => h.outcome === 'continued_fallback_switch') ? d.data.task : null;
      });
      expect(switchedState.harness).not.toBe('codex');
      expect(switchedState.originalHarness).toBe('codex');

      verifyMockResult = { ok: true, exitCode: 0, output: 'All green' };
      const orphan = await apiJson<{ id: string; goal: TaskGoalContract }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title: 'Orphaned Verifying Self-Heal', description: '/goal 验证重启残留 verifying 自愈', harness: 'codex', model: 'gpt-5.4', goal: { enabled: true, verifyCommand: 'pnpm test', maxIterations: 6 } },
      });
      const orphanId = orphan.data.id;
      const orphanSesId = (await apiJson<{ sessions: Array<{ id: string }> }>(`/api/tasks/${orphanId}`)).data.sessions[0]!.id;
      await apiJson('/api/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'update_goal_progress', arguments: { taskId: orphanId, criteriaUpdates: [{ id: 'ac-1', passes: true, evidence: 'verified locally' }] } },
        },
      });
      const latestOrphan = await apiJson<{ goal: TaskGoalContract }>(`/api/tasks/${orphanId}/goal`);
      await server.dbHandle.db.update(tasks).set({ status: 'review', goalJson: { ...latestOrphan.data.goal, status: 'verifying' } }).where(eq(tasks.id, orphanId));

      emitHostEvent(orphanId, orphanSesId, 'message', { role: 'assistant', text: '全部验证通过。\n<!-- GOAL_COMPLETE -->' });
      emitHostEvent(orphanId, orphanSesId, 'status', { status: 'idle' });

      const healed = await waitFor(async () => {
        const d = await apiJson<{ task: { goal: TaskGoalContract | null } }>(`/api/tasks/${orphanId}`);
        return d.data.task.goal?.status === 'completed' ? d.data.task.goal : null;
      });
      expect(healed.status).toBe('completed');
    });
  });
});
