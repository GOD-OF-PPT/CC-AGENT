import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { formatPromptWithChips } from '../src/sessions/service.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Cross-Session Communication & Acceptance/Disposal State Machine', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let projectId = '';

  const startedSessions: Array<{
    taskId: string;
    sessionId: string;
    harness: string;
    model: string;
    permissionLevel: string;
    initialPrompt: string;
  }> = [];

  const sentPrompts: Array<{
    taskId: string;
    sessionId: string;
    prompt: string;
  }> = [];

  const finishCalls: Array<Record<string, unknown>> = [];
  let failNextFinishError: string | null = null;
  const verifyCalls: Array<Record<string, unknown>> = [];
  const artifactStore = new Map<string, string>();
  let hostSeq = 1;

  function emitHostEvent(
    taskId: string,
    sessionId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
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
          { seq: hostSeq++ },
        ),
      ),
    );
  }

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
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
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
      setCookie: res.headers.get('set-cookie'),
    };
  }

  async function callHostMcp<T = Record<string, unknown>>(
    toolName: string,
    args: Record<string, unknown>,
    ctxHeaders: { taskId?: string; sessionId?: string; cwd?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${deviceToken}`,
    };
    if (ctxHeaders.taskId) headers['x-cc-task-id'] = ctxHeaders.taskId;
    if (ctxHeaders.sessionId) headers['x-cc-session-id'] = ctxHeaders.sessionId;
    if (ctxHeaders.cwd) headers['x-cc-cwd'] = ctxHeaders.cwd;

    const resp = await fetch(`${server.url}/api/mcp/host`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: args,
        },
      }),
    });
    const json = (await resp.json()) as {
      result?: { structuredContent?: T };
      error?: { message?: string };
    };
    if (json.error) {
      throw new Error(json.error.message || 'MCP error');
    }
    return json.result!.structuredContent!;
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-cross-session-bootstrap',
      sessionSecret: 'test-cross-session-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>(
      '/api/auth/bootstrap/start',
      {
        method: 'POST',
        body: {
          bootstrapToken: 'test-cross-session-bootstrap',
          username: 'owner',
          displayName: 'Owner',
        },
      },
    );
    const code = generateTotpCode(startRes.data.totpSecret);
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-cross-session-bootstrap',
        userId: startRes.data.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.data.totpSecret,
        totpCode: code,
      },
    });
    csrfToken = comp.data.csrfToken;
    sessionCookie = extractCookie(comp.setCookie, 'cc_session') || '';

    const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'MAC-CROSS-SESSION' },
    });
    const pairResp = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.data.code,
        name: 'MAC-CROSS-SESSION',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.19',
        defaultCloneRoot: '/Users/gordon/githome',
      }),
    });
    const paired = (await pairResp.json()) as { hostId: string; deviceToken: string };
    hostId = paired.hostId;
    deviceToken = paired.deviceToken;

    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'MAC-CROSS-SESSION',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.19',
              capabilities: [
                'models.catalog',
                'mcp.inject',
                'session.release_lock',
                'git.worktree.push_deploy',
                'git.worktree.verify',
              ],
              clis: [
                { kind: 'codex', installed: true, authenticated: true, version: '0.101.0' },
                { kind: 'claude', installed: true, authenticated: true, version: '2.1.0' },
                { kind: 'antigravity', installed: true, authenticated: true, version: '2.0.0' },
              ],
            }),
          ),
        );
      });
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame<Record<string, unknown>>;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'models.poll') {
          const nowIso = new Date().toISOString();
          hostWs!.send(
            JSON.stringify(
              createWSFrame('models.report', {
                hostId,
                catalogs: [
                  {
                    harness: 'codex',
                    installed: true,
                    authenticated: true,
                    source: 'live_rpc',
                    defaultModel: 'gpt-6.2-sol',
                    defaultEffort: 'xhigh',
                    models: [
                      {
                        id: 'gpt-6.2-sol',
                        displayName: 'GPT-6.2 Sol',
                        provider: 'openai',
                        isDefault: true,
                        defaultEffort: 'xhigh',
                      },
                    ],
                    probedAt: nowIso,
                  },
                  {
                    harness: 'claude',
                    installed: true,
                    authenticated: true,
                    source: 'live_rpc',
                    defaultModel: 'claude-opus-4-6',
                    defaultEffort: 'high',
                    models: [
                      {
                        id: 'claude-opus-4-6',
                        displayName: 'Claude Opus 4.6',
                        provider: 'anthropic',
                        isDefault: true,
                        defaultEffort: 'high',
                      },
                    ],
                    probedAt: nowIso,
                  },
                ],
              }),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const p = frame.payload ?? {};
          const tid = String(p.taskId ?? 't-demo');
          const mode = String(p.mode ?? 'worktree');
          const repoPath = String(p.repoPath ?? '/Users/gordon/githome/CC-AGENT');
          const wtPath =
            mode === 'main_dir' ? repoPath : `/Users/gordon/githome/.cc-worktrees/CC-AGENT-${tid}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: wtPath,
                    branchName: mode === 'main_dir' ? 'main' : `agent/${tid}`,
                    baseBranch: 'main',
                    mode,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.diff') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    totalAdditions: 42,
                    totalDeletions: 7,
                    files: [
                      {
                        path: 'src/feature.ts',
                        status: 'modified',
                        additions: 42,
                        deletions: 7,
                        lines: [],
                      },
                    ],
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.read_file') {
          const p = frame.payload ?? {};
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    path: p.relPath,
                    content: 'export const featureReady = true;\n',
                    size: 33,
                    truncated: false,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.artifact.write') {
          const p = frame.payload ?? {};
          const key = `${p.worktreePath}::${p.relPath}`;
          artifactStore.set(key, String(p.content ?? ''));
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    path: `${p.worktreePath}/.agents/task/${p.relPath}`,
                    relPath: p.relPath,
                    size: String(p.content ?? '').length,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.artifact.read') {
          const p = frame.payload ?? {};
          const key = `${p.worktreePath}::${p.relPath}`;
          const content = artifactStore.get(key) ?? '';
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    path: `${p.worktreePath}/.agents/task/${p.relPath}`,
                    relPath: p.relPath,
                    exists: artifactStore.has(key),
                    content,
                    size: content.length,
                    isBase64: false,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.verify') {
          const p = frame.payload ?? {};
          verifyCalls.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    ok: true,
                    exitCode: 0,
                    timedOut: false,
                    durationMs: 312,
                    output: 'PASS src/feature.test.ts (5 tests passed)',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.finish') {
          const p = frame.payload ?? {};
          finishCalls.push(p);
          if (failNextFinishError) {
            const errMsg = failNextFinishError;
            failNextFinishError = null;
            hostWs!.send(
              JSON.stringify(
                createWSFrame('git.response', { ok: false, error: errMsg }, { id: frame.id }),
              ),
            );
            return;
          }
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    action: p.action,
                    commitSha: 'a1b2c3d',
                    mergedHead: 'f9e8d7c',
                    pushed: Boolean(p.push),
                    pushedBranch: 'main',
                    deployed: Boolean(p.deployCommand),
                    deployOutput: p.deployCommand ? 'Deploy complete!' : undefined,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'session.start') {
          const p = frame.payload ?? {};
          const sid = String(p.sessionId);
          const tid = String(p.taskId);
          const harness = String(p.harness ?? 'codex');
          startedSessions.push({
            taskId: tid,
            sessionId: sid,
            harness,
            model: String(p.model ?? ''),
            permissionLevel: String(p.permissionLevel ?? ''),
            initialPrompt: String(p.initialPrompt ?? ''),
          });
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                {
                  ok: true,
                  data: {
                    sessionId: sid,
                    externalThreadId: `thr_${harness}_${tid}`,
                    harness,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'session.send') {
          const p = frame.payload ?? {};
          sentPrompts.push({
            taskId: String(p.taskId),
            sessionId: String(p.sessionId),
            prompt: String(p.prompt ?? ''),
          });
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { sent: true } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'session.close') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { released: true, releasedCount: 1 } },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
      });
      hostWs!.once('error', reject);
    });

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'CC-AGENT',
        repoPath: '/Users/gordon/githome/CC-AGENT',
        defaultBranch: 'main',
        safeCommands: ['pnpm test'],
        deployCommand: './scripts/deploy-prebuilt.sh',
      },
    });
    expect(projRes.status).toBe(201);
    projectId = projRes.data.id;
  });

  afterAll(async () => {
    if (hostWs && hostWs.readyState === WebSocket.OPEN) {
      hostWs.close();
    }
    await server.close();
  });

  it('preserves taskId in @thread chips and formats handoff:accept chips cleanly', () => {
    const refFormatted = formatPromptWithChips(
      '请参考另一个会话的方案',
      [{ id: 'c1', kind: 'thread', label: '架构评审主会话', value: 't-peer999' }],
      'codex',
    );
    expect(refFormatted).toContain('t-peer999');
    expect(refFormatted).toContain('request_task_acceptance');

    const acceptFormatted = formatPromptWithChips(
      '完成移动端样式修复',
      [{ id: 'c2', kind: 'thread', label: '独立验收官', value: 't-rev888', snippet: 'handoff:accept' }],
      'codex',
    );
    expect(acceptFormatted).toContain('完工移交验收目标');
    expect(acceptFormatted).toContain('t-rev888');
    expect(acceptFormatted).not.toContain('handoff:accept');
  });

  it('queues peer send_session_message when target session is busy, preserves target harness, and auto-delivers on settle', async () => {
    // Session A runs on Codex, Session B runs on Claude (actively running a turn)
    const taskARes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '实施会话 A',
        description: '开发跨会话信箱',
        harness: 'codex',
        model: 'gpt-6.2-sol',
      },
    });
    const taskBRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '独立验收专家 B',
        description: '正在审查其他模块',
        harness: 'claude',
        model: 'claude-opus-4-6',
      },
    });
    const taskAId = taskARes.data.id;
    const taskBId = taskBRes.data.id;

    const sesB = startedSessions.find((s) => s.taskId === taskBId)!;
    expect(sesB).toBeTruthy();

    // 1. Session A discovers Session B via list_tasks & whoami_task (including cwd auto-resolution)
    const whoamiByCwd = await callHostMcp<{ bound: boolean; taskId: string }>(
      'whoami_task',
      {},
      { cwd: `/Users/gordon/githome/.cc-worktrees/CC-AGENT-${taskAId}` },
    );
    expect(whoamiByCwd.bound).toBe(true);
    expect(whoamiByCwd.taskId).toBe(taskAId);

    const listed = await callHostMcp<{ tasks: Array<{ taskId: string; title: string }> }>(
      'list_tasks',
      { query: '独立验收专家 B' },
      { taskId: taskAId },
    );
    expect(listed.tasks.some((t) => t.taskId === taskBId)).toBe(true);

    // 2. Session A sends a peer message while Session B is RUNNING -> must queue without hijacking Claude harness!
    const sendRes = await callHostMcp<{
      ok: boolean;
      delivery: string;
      targetHarness: string;
      queueItemId: string;
    }>(
      'send_session_message',
      {
        targetTaskId: taskBId,
        message: '我已完成接口草案，空闲时请帮忙看下 src/feature.ts。',
      },
      { taskId: taskAId },
    );
    expect(sendRes.ok).toBe(true);
    expect(sendRes.delivery).toBe('queued');
    expect(sendRes.targetHarness).toBe('claude');

    // Verify Task B's harness is STILL claude (never hijacked to codex!)
    const detailBMid = await apiJson<{ task: { harness: string } }>(`/api/tasks/${taskBId}`);
    expect(detailBMid.data.task.harness).toBe('claude');

    // 3. Now Session B finishes its current busy turn -> queued cross-session message auto-drains!
    const promptsBeforeSettle = sentPrompts.filter((p) => p.taskId === taskBId).length;
    emitHostEvent(taskBId, sesB.sessionId, 'message', {
      role: 'assistant',
      text: '已完成上一项审查。',
    });
    emitHostEvent(taskBId, sesB.sessionId, 'status', { status: 'idle' });

    const deliveredPrompt = await waitFor(async () => {
      const hits = sentPrompts.filter((p) => p.taskId === taskBId);
      if (hits.length > promptsBeforeSettle) return hits[hits.length - 1]!;
      const resumed = startedSessions.filter((s) => s.taskId === taskBId);
      if (resumed.length > 1) {
        return {
          taskId: taskBId,
          sessionId: resumed[resumed.length - 1]!.sessionId,
          prompt: resumed[resumed.length - 1]!.initialPrompt,
        };
      }
      return null;
    });

    expect(deliveredPrompt.prompt).toContain('[CROSS_SESSION_MESSAGE');
    expect(deliveredPrompt.prompt).toContain(taskAId);
    expect(deliveredPrompt.prompt).toContain('我已完成接口草案');

    // Settle Session A & Session B cleanly
    const sesA = startedSessions.find((s) => s.taskId === taskAId)!;
    emitHostEvent(taskAId, sesA.sessionId, 'status', { status: 'idle' });
    emitHostEvent(taskBId, deliveredPrompt.sessionId, 'status', { status: 'idle' });
  });

  it('runs full auto-reviewer creation -> on_turn_settle handoff -> run_acceptance_check -> rework round -> approved merge_push_deploy disposal', async () => {
    // Create implementation Task C with an armed auto-reviewer contract (`reviewerTaskId: null` -> auto cross-family Claude!)
    const createRes = await apiJson<{ id: string; harness: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '实现支付回调验签模块',
        description: '实现验签逻辑并在完成后交给独立会话验收处置',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        handoffContract: {
          reviewerTaskId: null,
          criteria: '必须通过 pnpm test 且无硬编码密钥',
          disposalPolicy: 'merge_push_deploy',
          maxRounds: 5,
        },
      },
    });
    expect(createRes.status).toBe(201);
    const sourceTaskId = createRes.data.id;

    // Verify auto-created reviewer session picked cross-family harness (`claude`, NOT `codex`!)
    const overview1 = await apiJson<{
      asSource: Array<{
        id: string;
        reviewerTaskId: string;
        reviewerHarness: string;
        autoCreatedReviewer: boolean;
        status: string;
        disposalPolicy: string;
        maxRounds: number;
      }>;
    }>(`/api/tasks/${sourceTaskId}/handoff-contracts`);
    expect(overview1.data.asSource.length).toBe(1);
    const contract = overview1.data.asSource[0]!;
    expect(contract.autoCreatedReviewer).toBe(true);
    expect(contract.reviewerHarness).toBe('claude');
    expect(contract.disposalPolicy).toBe('merge_push_deploy');
    expect(contract.maxRounds).toBe(5);
    expect(contract.status).toBe('armed');
    const reviewerTaskId = contract.reviewerTaskId;

    // Step 1: Source Task C finishes Turn 1 WITHOUT calling any MCP tool -> platform auto-dispatches Round 1 to Reviewer!
    const sourceSes1 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === sourceTaskId),
    );
    emitHostEvent(sourceTaskId, sourceSes1.sessionId, 'message', {
      role: 'assistant',
      text: '已完成支付回调验签初版代码。',
    });
    emitHostEvent(sourceTaskId, sourceSes1.sessionId, 'status', { status: 'idle' });

    const reviewerSes1 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === reviewerTaskId),
    );
    expect(reviewerSes1.harness).toBe('claude');
    expect(reviewerSes1.initialPrompt).toContain('[ACCEPTANCE_REQUEST');
    expect(reviewerSes1.initialPrompt).toContain('round=1/5');

    // Step 2: Reviewer inspects source files via read_task_context and runs tests via run_acceptance_check
    const ctxData = await callHostMcp<{
      task: { taskId: string };
      diff: { totalAdditions: number };
      files: Array<{ path: string; content: string }>;
    }>(
      'read_task_context',
      { taskId: sourceTaskId, filePaths: ['src/feature.ts'] },
      { taskId: reviewerTaskId, sessionId: reviewerSes1.sessionId },
    );
    expect(ctxData.task.taskId).toBe(sourceTaskId);
    expect(ctxData.diff.totalAdditions).toBe(42);
    expect(ctxData.files[0]?.content).toContain('featureReady = true');

    const checkRes = await callHostMcp<{ ok: boolean; exitCode: number; output: string }>(
      'run_acceptance_check',
      { taskId: sourceTaskId, command: 'pnpm test' },
      { taskId: reviewerTaskId, sessionId: reviewerSes1.sessionId },
    );
    expect(checkRes.ok).toBe(true);
    expect(checkRes.output).toContain('5 tests passed');
    expect(verifyCalls.length).toBeGreaterThanOrEqual(1);

    // Step 3: Reviewer rejects Round 1 (`changes_requested`) -> wakes Source Task C for rework & re-arms Round 2!
    const rejectVerdict = await callHostMcp<{
      ok: boolean;
      verdict: string;
      roundNo: number;
      nextRoundArmed: boolean;
    }>(
      'submit_acceptance_verdict',
      {
        verdict: 'changes_requested',
        summary: '缺少重放攻击时间戳窗口校验，请补充 5 分钟防重放检查。',
        findings: [
          {
            file: 'src/feature.ts',
            line: 12,
            severity: 'P0',
            detail: '未校验 X-Signature-Timestamp 有效期',
          },
        ],
      },
      { taskId: reviewerTaskId, sessionId: reviewerSes1.sessionId },
    );
    expect(rejectVerdict.ok).toBe(true);
    expect(rejectVerdict.roundNo).toBe(1);
    expect(rejectVerdict.nextRoundArmed).toBe(true);

    // Reviewer finishes its Round 1 turn
    emitHostEvent(reviewerTaskId, reviewerSes1.sessionId, 'status', { status: 'idle' });

    // Confirm Source Task C received `[ACCEPTANCE_CHANGES_REQUESTED ... round=1/5]`
    const sourceWake = await waitFor(async () => {
      const sent = sentPrompts.find(
        (p) => p.taskId === sourceTaskId && p.prompt.includes('[ACCEPTANCE_CHANGES_REQUESTED'),
      );
      if (sent) return sent;
      const started = startedSessions.find(
        (s) =>
          s.taskId === sourceTaskId &&
          s.sessionId !== sourceSes1.sessionId &&
          s.initialPrompt.includes('[ACCEPTANCE_CHANGES_REQUESTED'),
      );
      return started
        ? { taskId: sourceTaskId, sessionId: started.sessionId, prompt: started.initialPrompt }
        : null;
    });
    expect(sourceWake.prompt).toContain('防重放检查');

    // Step 4: Source Task C fixes the issue and finishes Turn 2 -> automatically triggers Round 2 (`round=2/5`) on Reviewer!
    const revStartsBeforeR2 = startedSessions.filter((s) => s.taskId === reviewerTaskId).length;
    const revSendsBeforeR2 = sentPrompts.filter((p) => p.taskId === reviewerTaskId).length;

    emitHostEvent(sourceTaskId, sourceWake.sessionId, 'message', {
      role: 'assistant',
      text: '已补充 300s 时间戳防重放校验与对应单测。',
    });
    emitHostEvent(sourceTaskId, sourceWake.sessionId, 'status', { status: 'idle' });

    const r2Delivery = await waitFor(async () => {
      const sends = sentPrompts.filter((p) => p.taskId === reviewerTaskId);
      if (sends.length > revSendsBeforeR2) return sends[sends.length - 1]!.prompt;
      const starts = startedSessions.filter((s) => s.taskId === reviewerTaskId);
      if (starts.length > revStartsBeforeR2) return starts[starts.length - 1]!.initialPrompt;
      return null;
    });
    expect(r2Delivery).toContain('round=2/5');

    // Step 5: Reviewer approves Round 2 -> automatically executes `merge_push_deploy` (commit + merge + push + deploy)!
    const finishCountBefore = finishCalls.length;
    const approveVerdict = await callHostMcp<{
      ok: boolean;
      status: string;
      roundNo: number;
      disposal: Record<string, unknown>;
    }>(
      'submit_acceptance_verdict',
      {
        sourceTaskId,
        verdict: 'approved',
        summary: '防重放逻辑与单测均已核验通过，准予合入部署。',
        commitMessage: 'feat(pay): add replay-safe webhook signature verification',
      },
      { taskId: reviewerTaskId },
    );
    expect(approveVerdict.ok).toBe(true);
    expect(approveVerdict.status).toBe('disposed');
    expect(approveVerdict.roundNo).toBe(2);
    expect(approveVerdict.disposal.pushed).toBe(true);
    expect(approveVerdict.disposal.deployed).toBe(true);
    expect(finishCalls.length).toBe(finishCountBefore + 1);
    const lastFinish = finishCalls[finishCalls.length - 1]!;
    expect(lastFinish.action).toBe('merge_push_deploy');
    expect(lastFinish.push).toBe(true);
    expect(lastFinish.deployCommand).toBe('./scripts/deploy-prebuilt.sh');

    // Verify Source Task C is now `completed` + `settled` and has the crossSession verdict event on its timeline
    const finalDetail = await apiJson<{
      task: { status: string; lifecycleState: string };
      events: Array<{ payload: { crossSession?: { kind: string; disposalPolicy?: string } } }>;
    }>(`/api/tasks/${sourceTaskId}`);
    expect(finalDetail.data.task.status).toBe('completed');
    expect(finalDetail.data.task.lifecycleState).toBe('settled');
    expect(
      finalDetail.data.events.some(
        (e) => e.payload?.crossSession?.kind === 'verdict_approved',
      ),
    ).toBe(true);
  });

  it('trips the 5-round rework circuit breaker and escalates to ask_human when maxRounds (5) is reached', async () => {
    const src = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '边界熔断测试任务',
        description: '测试连续 5 轮驳回熔断',
        harness: 'codex',
        model: 'gpt-6.2-sol',
      },
    });
    const rev = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '严格验收官会话',
        description: '待命验收',
        harness: 'claude',
        model: 'claude-opus-4-6',
      },
    });
    const srcId = src.data.id;
    const revId = rev.data.id;

    const sesSrc = await waitFor(async () => startedSessions.find((s) => s.taskId === srcId));
    const sesRev = await waitFor(async () => startedSessions.find((s) => s.taskId === revId));
    emitHostEvent(srcId, sesSrc.sessionId, 'status', { status: 'idle' });
    emitHostEvent(revId, sesRev.sessionId, 'status', { status: 'idle' });

    // Run 5 rounds; rounds 1..4 re-arm rework, round 5 MUST trip circuit-breaker (`escalatedToHuman: true`)!
    for (let round = 1; round <= 5; round++) {
      await callHostMcp(
        'request_task_acceptance',
        {
          reviewerTaskId: revId,
          summary: `第 ${round} 轮提交验收`,
          maxRounds: 5,
          triggerMode: 'immediate',
        },
        { taskId: srcId },
      );
      const latestRev = startedSessions.filter((s) => s.taskId === revId).pop()!;
      emitHostEvent(revId, latestRev.sessionId, 'status', { status: 'idle' });

      const verdictRes = await callHostMcp<{
        ok: boolean;
        status?: string;
        escalatedToHuman?: boolean;
        nextRoundArmed?: boolean;
        approvalId?: string;
      }>(
        'submit_acceptance_verdict',
        {
          sourceTaskId: srcId,
          verdict: 'changes_requested',
          summary: `第 ${round} 轮验收仍存在边界问题`,
          findings: [{ severity: 'P1', detail: `问题 #${round}` }],
        },
        { taskId: revId },
      );

      if (round < 5) {
        expect(verdictRes.nextRoundArmed).toBe(true);
        const latestSrc = startedSessions.filter((s) => s.taskId === srcId).pop()!;
        emitHostEvent(srcId, latestSrc.sessionId, 'status', { status: 'idle' });
      } else {
        expect(verdictRes.status).toBe('escalated');
        expect(verdictRes.escalatedToHuman).toBe(true);
        expect(verdictRes.approvalId).toBeTruthy();
      }
    }

    const srcDetail = await apiJson<{
      task: { status: string };
      approvals: Array<{ category: string; status: string }>;
    }>(`/api/tasks/${srcId}`);
    expect(srcDetail.data.task.status).toBe('waiting_approval');
    expect(
      srcDetail.data.approvals.some((a) => a.category === 'ask_human' && a.status === 'pending'),
    ).toBe(true);
  });

  it('enforces reviewer identity, disposal policy/deployCommand anti-escalation, approval rollback on failure, and safe contract cancellation', async () => {
    const mkTask = (title: string, harness: string, model: string) =>
      apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title, description: title, harness, model },
      }).then((r) => r.data.id);

    const [srcId, revId, bystanderId] = await Promise.all([
      mkTask('高敏权限边界验收源任务', 'codex', 'gpt-6.2-sol'),
      mkTask('指定独立验收官', 'claude', 'claude-opus-4-6'),
      mkTask('无关第三方会话', 'claude', 'claude-opus-4-6'),
    ]);
    for (const tid of [srcId, revId, bystanderId]) {
      const ses = await waitFor(async () => startedSessions.find((s) => s.taskId === tid));
      emitHostEvent(tid, ses.sessionId, 'status', { status: 'idle' });
    }

    const reqRes = await callHostMcp<{ ok: boolean; contract: { id: string } }>(
      'request_task_acceptance',
      { reviewerTaskId: revId, summary: '仅允许人工确认后处置', disposalPolicy: 'require_human_approval', triggerMode: 'immediate' },
      { taskId: srcId },
    );
    expect(reqRes.ok).toBe(true);
    const contractId = reqRes.contract.id;
    emitHostEvent(revId, startedSessions.filter((s) => s.taskId === revId).pop()!.sessionId, 'status', { status: 'idle' });

    // 1. Self-approval bypass (by sourceTaskId & contractId) and unassigned third-party caller MUST be rejected
    await expect(callHostMcp('submit_acceptance_verdict', { sourceTaskId: srcId, verdict: 'approved', summary: 'self' }, { taskId: srcId })).rejects.toThrow(/cannot submit acceptance verdict for its own/i);
    await expect(callHostMcp('submit_acceptance_verdict', { contractId, verdict: 'approved', summary: 'self-cid' }, { taskId: srcId })).rejects.toThrow(/cannot submit acceptance verdict for its own/i);
    await expect(callHostMcp('submit_acceptance_verdict', { sourceTaskId: srcId, verdict: 'approved', summary: 'bystander' }, { taskId: bystanderId })).rejects.toThrow(/Only assigned reviewer task/i);

    // 2. Escalating disposalAction above `require_human_approval` or overriding deployCommand MUST be rejected
    await expect(callHostMcp('submit_acceptance_verdict', { contractId, verdict: 'approved', summary: 'escalate', disposalAction: 'merge_push_deploy' }, { taskId: revId })).rejects.toThrow(/Cannot escalate disposalAction/i);
    await expect(callHostMcp('submit_acceptance_verdict', { contractId, verdict: 'approved', summary: 'inject', deployCommand: 'echo arbitrary_cmd' }, { taskId: revId })).rejects.toThrow(/cannot override contract deployCommand/i);

    // 3. Assigned reviewer approval creates pending `acceptance_disposal` approval; duplicate verdict is rejected
    const approvedRes = await callHostMcp<{ ok: boolean; status: string; approvalId: string }>(
      'submit_acceptance_verdict',
      { contractId, verdict: 'approved', summary: '核验通过，等待人工确认合入部署' },
      { taskId: revId },
    );
    expect(approvedRes.status).toBe('waiting_human_disposal_approval');
    const approvalId = approvedRes.approvalId;
    await expect(callHostMcp('submit_acceptance_verdict', { contractId, verdict: 'approved', summary: 'dup' }, { taskId: revId })).rejects.toThrow(/not awaiting verdict/i);

    // 4. Transient disposal failure rolls approval back to `pending` (never permanently wedged)
    failNextFinishError = 'merge conflict in src/feature.ts';
    const failDecide = await apiJson<{ error: string }>(`/api/approvals/${approvalId}/decide`, { method: 'POST', body: { decision: 'allow_once' } });
    expect(failDecide.status).toBe(400);
    expect(failDecide.data.error).toContain('merge conflict');
    const pendingList = await apiJson<{ items: Array<{ id: string }> }>('/api/approvals?status=pending');
    expect(pendingList.data.items.some((a) => a.id === approvalId)).toBe(true);

    // 5. Cancelling the contract atomically denies its pending approval, restores sourceTask to `review`, and blocks late disposal
    const cancelRes = await apiJson<{ ok: boolean; status: string }>(`/api/tasks/${srcId}/handoff-contracts/${contractId}`, { method: 'DELETE' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.status).toBe('cancelled');

    const srcAfterCancel = await apiJson<{ task: { status: string }; approvals: Array<{ id: string; status: string }> }>(`/api/tasks/${srcId}`);
    expect(srcAfterCancel.data.task.status).toBe('review');
    expect(srcAfterCancel.data.approvals.find((a) => a.id === approvalId)?.status).toBe('denied');

    const finishCountAfterCancel = finishCalls.length;
    const lateApprove = await apiJson<{ error: string }>(`/api/approvals/${approvalId}/decide`, { method: 'POST', body: { decision: 'allow_once' } });
    expect(lateApprove.status).toBe(400);
    expect(lateApprove.data.error).toContain('already resolved');
    expect(finishCalls.length).toBe(finishCountAfterCancel);
  });
});
