import {
  createWSFrame,
  type SessionCloseCommand,
  type SessionInterruptCommand,
  type SessionStartCommand,
  type WriteHandoffCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { LEDGER_NOTES_START, LEDGER_NOTES_END } from '../src/context/ledger.js';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { clearCapabilityInspectCache } from '../src/context/preflight.js';
import { tasks, type PreparedHandoffRecord } from '../src/db/schema.js';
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

describe('Unified Harness Switch & Handoff (1.A Hybrid Standby + Explicit /handoff Preservation + 2.是 Fresh Session Default)', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let nextHostSeq = 1;

  const receivedStarts: SessionStartCommand[] = [];
  const receivedSends: Array<{ sessionId: string; taskId: string; prompt: string }> = [];
  const receivedInterrupts: SessionInterruptCommand[] = [];
  const receivedCloses: SessionCloseCommand[] = [];
  const writtenHandoffs: Array<{ taskId?: string; content: string }> = [];
  let rejectStageWrites = false;
  const diskArtifacts = new Map<string, string>();
  let extThreadCounter = 1;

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

  function sendHostEvent(
    taskId: string,
    sessionId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: nextHostSeq++,
          hostId,
          taskId,
          sessionId,
          eventType,
          ts: new Date().toISOString(),
          payload,
        }),
      ),
    );
  }

  beforeAll(async () => {
    clearCapabilityInspectCache();
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-unified-switch-bootstrap',
      sessionSecret: 'test-unified-switch-secret-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-unified-switch-bootstrap', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-unified-switch-bootstrap',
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
      body: { labelHint: 'MAC-UNIFIED' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'MAC-UNIFIED',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.21',
        defaultCloneRoot: '/tmp/repos',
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
              name: 'MAC-UNIFIED',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.21',
              lastSeq: 0,
              capabilities: [
                'capabilities.inspect',
                'git.workspace.snapshot',
                'mcp.inject',
                'harness.capabilities',
                'session.steer',
                'session.release_lock',
              ],
              clis: [
                { kind: 'codex', installed: true },
                { kind: 'claude', installed: true },
                { kind: 'droid', installed: true },
              ],
            }),
          ),
        );
      });
      hostWs!.once('error', reject);

      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { branchName?: string; taskId?: string; mode?: string };
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: `/tmp/repos/demo/.worktrees/${p.branchName ?? p.taskId ?? 'wt'}`,
                    branchName: p.branchName ?? 'cc/wt',
                    mode: p.mode ?? 'worktree',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.diff') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    files: [{ path: 'src/auth.ts', additions: 18, deletions: 4 }],
                    totalAdditions: 18,
                    totalDeletions: 4,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.workspace.snapshot') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    headSha: 'abc1234',
                    dirtyFiles: [{ path: 'src/auth.ts', status: 'modified', digest: 'sha256:auth1' }],
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'capabilities.inspect') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'capabilities.report',
                {
                  hostId,
                  worktreePath: '/tmp/repos/demo',
                  mcpServers: [],
                  skills: [],
                  plugins: [],
                  ruleFiles: ['AGENTS.md'],
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (rejectStageWrites && (frame.type === 'git.write_handoff' || frame.type === 'git.artifact.write')) {
          hostWs!.send(JSON.stringify(createWSFrame('git.response',
            { ok: false, error: 'test write failure' }, { id: frame.id })));
        } else if (frame.type === 'git.write_handoff') {
          const p = frame.payload as WriteHandoffCommand;
          writtenHandoffs.push({ taskId: p.taskId, content: p.content });
          diskArtifacts.set(`${p.worktreePath}::handoff.md`, p.content);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    path: `${p.worktreePath}/.agents/task/handoff.md`,
                    tempPath: `/tmp/cc-agent-handoffs/${p.taskId || 'task'}-handoff.md`,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.artifact.write') {
          const p = frame.payload as { worktreePath: string; relPath: string; content: string };
          diskArtifacts.set(`${p.worktreePath}::${p.relPath}`, p.content);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { path: `${p.worktreePath}/.agents/task/${p.relPath}` } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.artifact.read') {
          const p = frame.payload as { worktreePath: string; relPath: string };
          const content = diskArtifacts.get(`${p.worktreePath}::${p.relPath}`);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: content !== undefined ? { exists: true, content } : { exists: false, content: '' },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.start') {
          const p = frame.payload as SessionStartCommand;
          receivedStarts.push(p);
          const extId = p.resumeThreadId || `${p.harness}_ext_${extThreadCounter++}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: p.sessionId, externalThreadId: extId } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.send') {
          const p = frame.payload as { sessionId: string; taskId: string; prompt: string };
          receivedSends.push(p);
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: {} }, { id: frame.id })),
          );
        } else if (frame.type === 'session.interrupt') {
          const p = frame.payload as SessionInterruptCommand;
          receivedInterrupts.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.close') {
          const p = frame.payload as SessionCloseCommand;
          receivedCloses.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { closed: true } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.worktree.files') {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id })),
          );
        } else if (frame.id) {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: {} }, { id: frame.id })),
          );
        }
      });
    });

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'Unified Switch Repo',
        repoPath: '/tmp/repos/demo',
        defaultBranch: 'main',
      },
    });
    expect(projRes.status).toBe(201);
    projectId = projRes.data.id;
  });

  afterAll(async () => {
    hostWs?.close();
    await server.close();
  });

  it('Flow 1 (1.A): switching harness while running immediately interrupts, pauses active Goal Mode, snapshots Handoff to disk+$TMPDIR, and enters Standby without spawning target CLI until next task', async () => {
    const created = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Running Switch Test',
        description: '实现统一登录模块',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        autoStart: true,
        goal: {
          enabled: true,
          objective: '实现统一登录并通过测试',
        },
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const codexStart = receivedStarts[receivedStarts.length - 1]!;
    expect(codexStart.harness).toBe('codex');

    // Emit partial progress while still RUNNING (no idle yet!)
    sendHostEvent(taskId, codexStart.sessionId, 'message', {
      role: 'assistant',
      text: '已完成 OAuth 回调路由草稿，正在编写会话刷新逻辑',
    });
    await new Promise((r) => setTimeout(r, 80));

    const [taskBeforeSwitch] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
    const ledgerKey = `${taskBeforeSwitch!.worktreePath}::ledger.md`;
    diskArtifacts.set(ledgerKey, `${LEDGER_NOTES_START}\nkeep disk decision\n${LEDGER_NOTES_END}`);
    const startsBeforeSwitch = receivedStarts.length;
    const handoffsBeforeSwitch = writtenHandoffs.length;
    const interruptsBeforeSwitch = receivedInterrupts.length;
    const closesBeforeSwitch = receivedCloses.length;

    // User clicks Claude in ModelPicker while Codex is RUNNING -> calls switchExecutor(executionMode: 'stage')
    const stageRes = await apiJson<{
      ok: true;
      sessionId: string;
      staged: boolean;
      handoffPath: string;
      handoffTempPath?: string;
      handoffSource?: string;
      wasPausedFromRunning?: boolean;
      handoffMode: string;
    }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'claude',
        targetModel: 'opus',
        targetEffort: 'high',
        executionMode: 'stage',
      },
    });

    expect(stageRes.status).toBe(200);
    expect(diskArtifacts.get(ledgerKey)).toContain('keep disk decision');
    expect(diskArtifacts.get(ledgerKey)).toContain('## 1.');
    expect(stageRes.data.staged).toBe(true);
    expect(stageRes.data.sessionId).toBe(''); // Clean standby — NO Claude session started yet!
    expect(stageRes.data.wasPausedFromRunning).toBe(true);
    expect(stageRes.data.handoffSource).toBe('auto_snapshot');
    expect(stageRes.data.handoffPath).toContain('.agents/task/handoff.md');
    expect(stageRes.data.handoffTempPath).toContain('/tmp/cc-agent-handoffs/');

    // Running Codex session was immediately torn down, Handoff written immediately, zero Claude session started yet
    expect(receivedInterrupts.length + receivedCloses.length).toBeGreaterThan(
      interruptsBeforeSwitch + closesBeforeSwitch,
    );
    expect(writtenHandoffs.length).toBe(handoffsBeforeSwitch + 1);
    expect(receivedStarts.length).toBe(startsBeforeSwitch);

    // Task is now in review (Standby), active Goal Mode is paused, stagedSwitch persists metadata
    const [rowAfterStage] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(rowAfterStage?.status).toBe('review');
    expect(rowAfterStage?.harness).toBe('claude');
    expect(rowAfterStage?.goalJson?.status).toBe('paused');
    expect(rowAfterStage?.stagedSwitchJson?.wasPausedFromRunning).toBe(true);
    expect(rowAfterStage?.stagedSwitchJson?.handoffSource).toBe('auto_snapshot');
    expect(rowAfterStage?.stagedSwitchJson?.forceFreshSession).toBe(true);

    // User now sends a new task -> consumes standby switch, starts clean fresh Claude session with Worktree + Handoff + New Task
    const msgRes = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '接手完成会话刷新逻辑并补齐单测' },
    });
    expect(msgRes.status).toBe(200);
    expect(receivedStarts.length).toBe(startsBeforeSwitch + 1);

    const claudeStart = receivedStarts[receivedStarts.length - 1]!;
    expect(claudeStart.harness).toBe('claude');
    expect(claudeStart.worktreePath).toBe(codexStart.worktreePath);
    expect(claudeStart.resumeThreadId).toBeUndefined();
    expect(claudeStart.initialPrompt).toContain('接手完成会话刷新逻辑并补齐单测');
    expect(claudeStart.initialPrompt).toContain('handoff.md');

    const [rowAfterExec] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(rowAfterExec?.stagedSwitchJson).toBeNull();
  });

  it('reports failed standby writes without publishing default or previously staged paths', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST', body: {
        projectId, title: 'Standby receipts', description: 'stay active', mode: 'worktree',
        harness: 'codex', model: 'gpt-5.3-codex', effort: 'high', autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    rejectStageWrites = true;
    try {
      const stage = await apiJson<{ handoffPath: string; handoffTempPath?: string }>(
        `/api/tasks/${taskId}/switch-executor`, {
          method: 'POST', body: { targetHarness: 'claude', targetModel: 'opus', executionMode: 'stage' },
        },
      );
      expect(stage.status).toBe(200);
      expect(stage.data.handoffPath).toBe('');
      expect(stage.data.handoffTempPath).toBeUndefined();
      const [stored] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(stored?.stagedSwitchJson?.handoffPath).toBeUndefined();
      expect(stored?.stagedSwitchJson?.handoffTempPath).toBeUndefined();
    } finally {
      rejectStageWrites = false;
    }
  });

  it('Flow 2 (Timing ①): explicit /handoff interrupts running session, captures LLM-authored markdown, and preserves it verbatim across switch + next task', async () => {
    const created = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Explicit Handoff Preservation',
        description: '重构支付回调签名校验',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        autoStart: true,
        goal: {
          enabled: true,
          objective: '完成支付签名重构',
        },
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const worktreePath = created.data.worktreePath;
    const firstStart = receivedStarts[receivedStarts.length - 1]!;

    // While Codex is still RUNNING, user explicitly triggers `/handoff 重点交接签名校验与边界用例`
    const interruptsBefore = receivedInterrupts.length;
    const handoffSend = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '/handoff 重点交接签名校验与边界用例', dispatchMode: 'steer' },
    });
    expect(handoffSend.status).toBe(200);

    // Running session was interrupted & Goal paused before running `/handoff`
    expect(receivedInterrupts.length).toBeGreaterThan(interruptsBefore);
    const [duringHandoffRow] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(duringHandoffRow?.goalJson?.status).toBe('paused');

    const handoffStart = receivedStarts[receivedStarts.length - 1]!;
    expect(handoffStart.initialPrompt).toContain('mattpocock/skills@handoff');
    expect(handoffStart.initialPrompt).toContain('重点交接签名校验与边界用例');
    expect(handoffStart.initialPrompt).toContain('.agents/task/handoff.md');

    // Simulate the LLM authoring a high-craft handoff doc into `.agents/task/handoff.md` and completing the turn
    const llmAuthoredHandoff = [
      '# Payment Signature Refactor Handoff',
      '',
      '## Next Session Focus',
      '完成 HMAC-SHA256 防重放时间戳校验及边界测试',
      '',
      '## Key Decisions',
      '- 使用 timingSafeEqual 避免时序攻击（CUSTOM_LLM_HANDOFF_MARKER_42）',
    ].join('\n');
    diskArtifacts.set(`${worktreePath}::handoff.md`, llmAuthoredHandoff);

    sendHostEvent(taskId, handoffStart.sessionId, 'message', {
      role: 'assistant',
      text: '已将交接单写入临时目录与 `.agents/task/handoff.md`。',
    });
    sendHostEvent(taskId, handoffStart.sessionId, 'status', {
      status: 'idle',
      turn: 'completed',
    });
    await new Promise((r) => setTimeout(r, 150));

    // Verify preparedHandoff is captured on task & exposed via GET /api/tasks/:id
    const detailAfterHandoff = await apiJson<{
      task: {
        preparedHandoff?: { source?: string; focusArgs?: string; fromHarness?: string; path?: string } | null;
      };
    }>(`/api/tasks/${taskId}`);
    expect(detailAfterHandoff.status).toBe(200);
    expect(detailAfterHandoff.data.task.preparedHandoff?.source).toBe('explicit_skill');
    expect(detailAfterHandoff.data.task.preparedHandoff?.focusArgs).toBe('重点交接签名校验与边界用例');
    expect(detailAfterHandoff.data.task.preparedHandoff?.fromHarness).toBe('codex');

    const [rowWithPrepared] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const prepared = (rowWithPrepared?.sourceRefJson as { preparedHandoff?: PreparedHandoffRecord })?.preparedHandoff;
    expect(prepared?.markdown).toBe(llmAuthoredHandoff);

    // Stage switch to Claude -> MUST preserve the LLM-authored markdown verbatim (handoffSource === 'explicit_skill')
    const stageToClaude = await apiJson<{
      ok: true;
      staged: boolean;
      handoffSource?: string;
      handoffMarkdown: string;
    }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'claude',
        targetModel: 'opus',
        executionMode: 'stage',
      },
    });
    expect(stageToClaude.status).toBe(200);
    expect(stageToClaude.data.staged).toBe(true);
    expect(stageToClaude.data.handoffSource).toBe('explicit_skill');
    expect(stageToClaude.data.handoffMarkdown).toBe(llmAuthoredHandoff);

    // Send next task on Claude -> MUST reuse LLM-authored handoff verbatim (NOT overwritten by mechanical summary!)
    const handoffCountBeforeExec = writtenHandoffs.length;
    const execMsg = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '按交接单把时间戳防重放测试补完' },
    });
    expect(execMsg.status).toBe(200);
    expect(writtenHandoffs.length).toBe(handoffCountBeforeExec + 1);
    expect(writtenHandoffs[writtenHandoffs.length - 1]!.content).toBe(llmAuthoredHandoff);
    expect(writtenHandoffs[writtenHandoffs.length - 1]!.content).toContain('CUSTOM_LLM_HANDOFF_MARKER_42');
    expect(writtenHandoffs[writtenHandoffs.length - 1]!.content).not.toContain('# Cross-Harness Portable Handoff');

    const claudeExecStart = receivedStarts[receivedStarts.length - 1]!;
    expect(claudeExecStart.harness).toBe('claude');
    expect(claudeExecStart.resumeThreadId).toBeUndefined();
    expect(claudeExecStart.initialPrompt).toContain('/handoff 权威技能交接单（已保留原稿');
    expect(claudeExecStart.initialPrompt).toContain('按交接单把时间戳防重放测试补完');

    // Consumed preparedHandoff & stagedSwitch must both be cleared after handoff execution
    const detailAfterExec = await apiJson<{
      task: { stagedSwitch?: unknown; preparedHandoff?: unknown };
    }>(`/api/tasks/${taskId}`);
    expect(detailAfterExec.data.task.stagedSwitch).toBeNull();
    expect(detailAfterExec.data.task.preparedHandoff).toBeNull();
  });

  it('Flow 3 (Timing ② & 2.是): implicit handoff on switch always launches a clean fresh session on Codex -> Claude -> Codex round-trip by default, while forceFreshSession=false opt-in still resumes native thread', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Fresh Roundtrip Default',
        description: '初始在 Codex 梳理需求',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const codexSes1 = receivedStarts[receivedStarts.length - 1]!;

    sendHostEvent(taskId, codexSes1.sessionId, 'status', {
      status: 'idle',
      turn: 'completed',
      externalThreadId: 'codex_roundtrip_anchor_01',
    });
    await new Promise((r) => setTimeout(r, 80));

    // Switch Codex -> Claude (implicit handoff)
    const sw1 = await apiJson<{ sessionId: string; handoffMode: string; handoffSource?: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'claude',
          targetModel: 'opus',
          executionMode: 'execute',
          followUpPrompt: '请审查模块拆分',
        },
      },
    );
    expect(sw1.status).toBe(200);
    expect(sw1.data.handoffMode).toBe('full_portable_handoff');
    expect(sw1.data.handoffSource).toBe('auto_snapshot');

    sendHostEvent(taskId, sw1.data.sessionId, 'message', {
      role: 'assistant',
      text: 'CLAUDE_ROUNDTRIP_FINDING_99: 建议合并中间件',
    });
    sendHostEvent(taskId, sw1.data.sessionId, 'status', { status: 'idle', turn: 'completed' });
    await new Promise((r) => setTimeout(r, 80));

    // Switch BACK Claude -> Codex with default options (stage + message):
    // MUST launch a clean fresh Codex session (`resumeThreadId === undefined`, `full_portable_handoff`)!
    const stageBack = await apiJson<{ ok: true; staged: boolean; handoffMode: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'codex',
          targetModel: 'gpt-6.2-sol',
          executionMode: 'stage',
        },
      },
    );
    expect(stageBack.status).toBe(200);
    expect(stageBack.data.staged).toBe(true);
    expect(stageBack.data.handoffMode).toBe('full_portable_handoff');

    const msgBack = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '回到 Codex 按建议合并中间件' },
    });
    expect(msgBack.status).toBe(200);
    const freshCodexReturn = receivedStarts[receivedStarts.length - 1]!;
    expect(freshCodexReturn.harness).toBe('codex');
    expect(freshCodexReturn.resumeThreadId).toBeUndefined();
    expect(writtenHandoffs[writtenHandoffs.length - 1]!.content).toContain('CLAUDE_ROUNDTRIP_FINDING_99');

    // Explicit opt-in `forceFreshSession: false` still preserves native delta-resume capability
    sendHostEvent(taskId, freshCodexReturn.sessionId, 'status', {
      status: 'idle',
      turn: 'completed',
      externalThreadId: 'codex_roundtrip_anchor_02',
    });
    await new Promise((r) => setTimeout(r, 80));

    await apiJson(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'claude',
        targetModel: 'opus',
        executionMode: 'execute',
        followUpPrompt: '快速二次复核',
      },
    });
    const optInDelta = await apiJson<{ handoffMode: string }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'codex',
        targetModel: 'gpt-6.2-sol',
        executionMode: 'execute',
        forceFreshSession: false,
        followUpPrompt: '显式热恢复原 Codex 线程',
      },
    });
    expect(optInDelta.status).toBe(200);
    expect(optInDelta.data.handoffMode).toBe('delta_since_target_last_seen');
    expect(receivedStarts[receivedStarts.length - 1]!.resumeThreadId).toBe('codex_roundtrip_anchor_02');
  });

  it('Flow 4: seamless mid-session same-harness model switch hot-resumes native thread without writing handoff.md, and cross-harness continuation enforces silent relay directive', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Seamless Mid-Run Model Switch',
        description: '持续实现接口鉴权并跑通单测',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const firstStart = receivedStarts[receivedStarts.length - 1]!;

    // Emit native externalThreadId while running
    sendHostEvent(taskId, firstStart.sessionId, 'status', {
      status: 'running',
      externalThreadId: 'codex_live_thread_77',
    });
    sendHostEvent(taskId, firstStart.sessionId, 'message', {
      role: 'assistant',
      text: '已完成前半段 schema 定义…',
      delta: false,
    });
    await new Promise((r) => setTimeout(r, 80));

    // 1. Same-harness model switch (`gpt-6.2-sol` -> `gpt-6.2-astra`) via `resume_interrupted`
    const handoffsBeforeSame = writtenHandoffs.length;
    const sameRes = await apiJson<{ ok: true; sessionId: string }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'codex',
        targetModel: 'gpt-6.2-astra',
        targetEffort: 'high',
        executionMode: 'resume_interrupted',
      },
    });
    expect(sameRes.status).toBe(200);
    expect(writtenHandoffs.length).toBe(handoffsBeforeSame); // Zero handoff.md disk write!

    const hotResumeStart = receivedStarts[receivedStarts.length - 1]!;
    expect(hotResumeStart.harness).toBe('codex');
    expect(hotResumeStart.model).toBe('gpt-6.2-astra');
    expect(hotResumeStart.resumeThreadId).toBe('codex_live_thread_77');
    expect(hotResumeStart.initialPrompt).toContain('严禁向用户输出交接汇报');

    // 2. Cross-harness model switch (`codex` -> `claude`) via `resume_interrupted` also carries silent relay directive
    const crossRes = await apiJson<{ ok: true; sessionId: string }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'claude',
        targetModel: 'opus',
        targetEffort: 'high',
        executionMode: 'resume_interrupted',
      },
    });
    expect(crossRes.status).toBe(200);
    const claudeResumeStart = receivedStarts[receivedStarts.length - 1]!;
    expect(claudeResumeStart.harness).toBe('claude');
    expect(claudeResumeStart.model).toBe('opus');
    expect(claudeResumeStart.initialPrompt).toContain('严禁向用户输出交接汇报、进度盘点罗列');
  });
});
