import {
  createWSFrame,
  type RuntimeChannelConfig,
  type WSFrame,
} from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TaskService } from '../src/tasks/service.js';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { createDb } from '../src/db/index.js';
import { hosts, modelCatalogs } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { resolveLiveHarnessModel } from '../src/teams/routes.js';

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
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Orchestration Gap Closures: Workflow+TeamTemplate+LiveCatalog+CustomChannel+MCP', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let customChannelId = '';
  let customTeamId = '';

  const startedSessions: Array<{
    taskId: string;
    sessionId: string;
    harness: string;
    model: string;
    permissionLevel: string;
    initialPrompt: string;
    channel?: RuntimeChannelConfig;
  }> = [];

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
      bootstrapToken: 'test-orch-gaps-bootstrap',
      sessionSecret: 'test-orch-gaps-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-orch-gaps-bootstrap', username: 'owner', displayName: 'Owner' },
    });
    const code = generateTotpCode(startRes.data.totpSecret);
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-orch-gaps-bootstrap',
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
      body: { labelHint: 'WIN-ORCH' },
    });
    const pairResp = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.data.code,
        name: 'WIN-ORCH',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.1',
        defaultCloneRoot: 'E:/githome',
      }),
    });
    const paired = (await pairResp.json()) as { hostId: string; deviceToken: string };
    hostId = paired.hostId;

    // Connect simulated host WebSocket (advertising `models.catalog` + `mcp.inject` + custom channels)
    let seq = 1;
    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired.deviceToken}` },
    });
    const artifactStore = new Map<string, string>();
    hostWs.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WSFrame<Record<string, unknown>>;
      if (frame.type === 'models.poll') {
        const nowIso = new Date().toISOString();
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'models.report',
              {
                catalogs: [
                  {
                    harness: 'codex',
                    installed: true,
                    authenticated: true,
                    source: 'live_rpc',
                    defaultModel: 'gpt-5.4',
                    defaultEffort: 'high',
                    models: [
                      { id: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', isDefault: true, defaultEffort: 'high' },
                    ],
                    probedAt: nowIso,
                  },
                  {
                    harness: 'claude',
                    installed: true,
                    authenticated: true,
                    source: 'local_config',
                    defaultModel: 'opus',
                    defaultEffort: 'high',
                    models: [
                      { id: 'opus', displayName: 'Claude Opus', provider: 'anthropic', isDefault: true, defaultEffort: 'high' },
                      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', defaultEffort: 'high' },
                    ],
                    probedAt: nowIso,
                  },
                  {
                    harness: 'droid',
                    installed: true,
                    authenticated: true,
                    source: 'live_rpc',
                    defaultModel: 'claude-opus-4-6',
                    defaultEffort: 'high',
                    models: [
                      { id: 'claude-opus-4-6', displayName: 'Opus 4.6', provider: 'anthropic', isDefault: true, defaultEffort: 'high' },
                    ],
                    probedAt: nowIso,
                  },
                  {
                    harness: 'antigravity',
                    installed: false,
                    authenticated: false,
                    source: 'not_installed',
                    models: [],
                    probedAt: nowIso,
                  },
                ],
              },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.worktree.create') {
        const p = frame.payload;
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'git.response',
              {
                ok: true,
                data: {
                  worktreePath: `E:/wt/${String(p.taskId)}`,
                  branchName: `agent/${String(p.taskId)}`,
                  baseBranch: String(p.baseBranch || 'main'),
                  mode: 'worktree',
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
              { ok: true, data: { files: [{ path: 'src/index.ts', additions: 10, deletions: 2 }], totalAdditions: 10, totalDeletions: 2 } },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.artifact.write') {
        const rel = String(frame.payload.relPath ?? 'artifact.md');
        const content = String(frame.payload.content ?? '');
        artifactStore.set(rel, content);
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'git.response',
              {
                ok: true,
                data: {
                  path: `E:/wt/.agents/task/${rel}`,
                  relPath: `.agents/task/${rel}`,
                  size: Buffer.byteLength(content, 'utf8'),
                },
              },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.artifact.read') {
        const rel = String(frame.payload.relPath ?? 'artifact.md');
        const content = artifactStore.get(rel) ?? '# artifact content';
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'git.response',
              {
                ok: true,
                data: {
                  path: `E:/wt/.agents/task/${rel}`,
                  relPath: `.agents/task/${rel}`,
                  exists: true,
                  content,
                  size: Buffer.byteLength(content, 'utf8'),
                  isBase64: false,
                },
              },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'session.start') {
        const p = frame.payload;
        const entry = {
          taskId: String(p.taskId),
          sessionId: String(p.sessionId),
          harness: String(p.harness),
          model: String(p.model ?? ''),
          permissionLevel: String(p.permissionLevel ?? ''),
          initialPrompt: String(p.initialPrompt ?? ''),
          channel: p.channel as RuntimeChannelConfig | undefined,
        };
        startedSessions.push(entry);
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'session.response',
              { ok: true, data: { sessionId: entry.sessionId, externalThreadId: `ext_${entry.sessionId}` } },
              { id: frame.id },
            ),
          ),
        );
        // Emit quick completion for workflow steps
        setTimeout(() => {
          const replyText = entry.initialPrompt.includes('[WORKFLOW_REVIEW]')
            ? 'Looks great!\nVERDICT: PASS'
            : 'Done step';
          hostWs?.send(
            JSON.stringify(
              createWSFrame('host.event', {
                seq: seq++,
                sessionId: entry.sessionId,
                taskId: entry.taskId,
                eventType: 'message',
                payload: { role: 'assistant', text: replyText },
                ts: new Date().toISOString(),
              }),
            ),
          );
          hostWs?.send(
            JSON.stringify(
              createWSFrame('host.event', {
                seq: seq++,
                sessionId: entry.sessionId,
                taskId: entry.taskId,
                eventType: 'status',
                payload: { status: 'idle', externalThreadId: `ext_${entry.sessionId}` },
                ts: new Date().toISOString(),
              }),
            ),
          );
        }, 25);
      } else if (frame.type === 'session.send') {
        const p = frame.payload;
        const entry = {
          taskId: String(p.taskId),
          sessionId: String(p.sessionId),
          harness: 'codex',
          model: '',
          permissionLevel: '',
          initialPrompt: String(p.prompt ?? ''),
          channel: undefined as RuntimeChannelConfig | undefined,
        };
        startedSessions.push(entry);
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'session.response',
              { ok: true, data: { sessionId: entry.sessionId, accepted: true } },
              { id: frame.id },
            ),
          ),
        );
        setTimeout(() => {
          hostWs?.send(
            JSON.stringify(
              createWSFrame('host.event', {
                seq: seq++,
                sessionId: entry.sessionId,
                taskId: entry.taskId,
                eventType: 'message',
                payload: { role: 'assistant', text: 'Done follow-up' },
                ts: new Date().toISOString(),
              }),
            ),
          );
          hostWs?.send(
            JSON.stringify(
              createWSFrame('host.event', {
                seq: seq++,
                sessionId: entry.sessionId,
                taskId: entry.taskId,
                eventType: 'status',
                payload: { status: 'idle', externalThreadId: `ext_${entry.sessionId}` },
                ts: new Date().toISOString(),
              }),
            ),
          );
        }, 25);
      }
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'WIN-ORCH',
              version: '0.4.1',
              os: 'windows',
              arch: 'amd64',
              lastSeq: 0,
              capabilities: ['models.catalog', 'channels.custom', 'channels.bridge', 'channels.probe', 'mcp.inject'],
              clis: [
                { kind: 'claude', installed: true, version: '2.0.0' },
                { kind: 'codex', installed: true, version: '1.0.0' },
                { kind: 'droid', installed: true, version: '1.0.0' },
                { kind: 'antigravity', installed: false, version: '' },
              ],
            }),
          ),
        );
        resolve();
      });
      hostWs!.once('error', reject);
    });
    // Wait until live model catalogs have been populated via `models.poll` -> `models.report`
    await waitFor(async () => {
      const cats = await apiJson<{ items: Array<{ harness: string; models: unknown[] }> }>(`/api/models?hostId=${hostId}`);
      const codex = cats.data.items.find((c) => c.harness === 'codex');
      return codex && codex.models.length > 0 ? codex : null;
    }, 5_000);

    const prj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'orch-repo', repoPath: 'E:/githome/orch-repo', defaultBranch: 'main' },
    });
    projectId = prj.data.id;

    // Create a custom BYOK model channel
    const ch = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'DeepSeek Custom',
        wireProtocol: 'openai_chat_completions',
        carrierHarness: 'claude',
        authMode: 'bearer',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'tok_TEST_DEEPSEEK_KEY',
        models: [{ id: 'deepseek-reasoner', displayName: 'DeepSeek R1', isDefault: true }],
      },
    });
    customChannelId = ch.data.id;

    // Create a 5-role Team Template exercising:
    // - orchestrator: codex with legacy placeholder `gpt-6.2-sol` (must auto-map to live `gpt-5.4`!)
    // - implementer: custom BYOK channel (`ch_deepseek` / `deepseek-reasoner`)
    // - reviewer: uninstalled `antigravity` with fallback to installed `claude / opus`
    // - supervisor: custom BYOK channel (`ch_deepseek` / `deepseek-reasoner`) in `read_only`
    const tpl = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'real-multi-sub-team',
        name: '真实多订阅团队',
        roles: [
          { role: 'orchestrator', label: '编排者', harness: 'codex', model: 'gpt-6.2-sol', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
          { role: 'designer', label: '设计者', harness: 'codex', model: 'gpt-5.4', effort: 'medium', permissionLevel: 'auto_in_worktree', fallbacks: [] },
          { role: 'implementer', label: '实施者', harness: 'claude', channelId: customChannelId, model: 'deepseek-reasoner', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
          {
            role: 'reviewer',
            label: '审查者',
            harness: 'antigravity',
            model: 'gemini4-carbon',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [{ harness: 'claude', model: 'opus', effort: 'high' }],
          },
          { role: 'supervisor', label: '监督者', harness: 'claude', channelId: customChannelId, model: 'deepseek-reasoner', effort: 'medium', permissionLevel: 'read_only', fallbacks: [] },
        ],
      },
    });
    customTeamId = tpl.data.id;
  }, 20_000);

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('runs deterministic workflow with teamTemplateId: auto-maps live model catalog, injects custom channelId, and falls back from uninstalled CLI', async () => {
    startedSessions.length = 0;

    const wfRun = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_pirf/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Multi-Sub Workflow',
        description: 'End-to-end team template workflow test',
        teamTemplateId: customTeamId,
      },
    });
    expect(wfRun.status).toBe(201);

    const done = await waitFor(async () => {
      const r = await apiJson<{ run: { status: string }; steps: Array<{ stepName: string; harness: string; model: string; channelId: string | null }> }>(
        `/api/workflows/runs/${wfRun.data.runId}`,
      );
      return r.data.run.status === 'completed' ? r.data : null;
    }, 10_000);

    // 3 steps: 规划 -> 实现 -> 审查 (VERDICT: PASS)
    expect(done.steps).toHaveLength(3);
    // Step 0 (orchestrator): codex legacy `gpt-6.2-sol` auto-mapped to live catalog `gpt-5.4`!
    expect(done.steps[0]!.harness).toBe('codex');
    expect(done.steps[0]!.model).toBe('gpt-5.4');
    // Step 1 (implementer): bound to custom BYOK channel `deepseek-reasoner`!
    expect(done.steps[1]!.harness).toBe('claude');
    expect(done.steps[1]!.channelId).toBe(customChannelId);
    expect(done.steps[1]!.model).toBe('deepseek-reasoner');
    // Step 2 (reviewer): `antigravity` not installed -> cleanly fell back to `claude / opus`!
    expect(done.steps[2]!.harness).toBe('claude');
    expect(done.steps[2]!.model).toBe('opus');

    const implStart = startedSessions.find((s) => s.taskId === wfRun.data.taskId && s.channel?.channelId === customChannelId);
    expect(implStart).toBeTruthy();
    expect(implStart?.model).toBe('deepseek-reasoner');
  });

  it('injects [TEAM_ORCHESTRATOR] MCP preamble on Team tasks and propagates custom channelId through MCP plan dispatch & Supervisor wakeup', async () => {
    startedSessions.length = 0;

    const parent = await apiJson<{ id: string; harness: string; model: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Team MCP Task',
        description: 'Build feature X with team',
        teamTemplateId: customTeamId,
        role: 'orchestrator',
      },
    });
    expect(parent.status).toBe(201);
    expect(parent.data.harness).toBe('codex');
    expect(parent.data.model).toBe('gpt-5.4');

    const parentStart = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === parent.data.id),
    );
    expect(parentStart.initialPrompt).toContain('[TEAM_ORCHESTRATOR]');
    expect(parentStart.initialPrompt).toContain('submit_plan');
    expect(parentStart.initialPrompt).toContain('Build feature X with team');

    // Submit & approve a plan step for implementer (bound to customChannelId)
    for (const steps of [
      [{ stepNo: 1 }, { stepNo: 1 }],
      [{ stepNo: 1, dependsOn: [2] }],
      [{ stepNo: 1, dependsOn: [1] }],
      [{ stepNo: 1, dependsOn: [2] }, { stepNo: 2, dependsOn: [1] }],
      [{ stepNo: 1 }, { stepNo: 2, dependsOn: [1, 1] }],
    ]) {
      const invalid = await apiJson<{ error: { message: string } }>('/api/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0', id: 23, method: 'tools/call',
          params: { name: 'submit_plan', arguments: { taskId: parent.data.id, steps } },
        },
      });
      expect(invalid.data.error.message).toMatch(/duplicate|dependency|cycle/i);
    }
    const subRes = await apiJson<{ result?: { structuredContent?: { updatedAt: string } } }>('/api/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'submit_plan',
          arguments: {
            taskId: parent.data.id,
            steps: [{ stepNo: 1, title: 'Implement via custom channel', role: 'implementer', goal: 'Code it', dependsOn: [] }],
          },
        },
      },
    });
    expect(subRes.status).toBe(200);

    const appRes = await apiJson<{ dispatchedSubtaskIds: string[] }>(`/api/tasks/${parent.data.id}/plan/approve`, {
      method: 'POST',
      body: { expectedUpdatedAt: subRes.data.result!.structuredContent!.updatedAt },
    });
    expect(appRes.status).toBe(200);
    const childId = appRes.data.dispatchedSubtaskIds[0]!;
    const stalePlan = { expectedUpdatedAt: subRes.data.result!.structuredContent!.updatedAt };
    for (const action of ['approve', 'reject']) {
      const res = await apiJson(`/api/tasks/${parent.data.id}/plan/${action}`, {
        method: 'POST', body: { ...stalePlan, feedbackNote: 'late decision' },
      });
      expect(res.status).toBe(409);
    }

    const childStart = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === childId),
    );
    expect(childStart.channel?.channelId).toBe(customChannelId);
    expect(childStart.model).toBe('deepseek-reasoner');

    // Wait for parent orchestrator wakeup to receive the child's assistant reply summary
    const parentWake = await waitFor(async () =>
      startedSessions.find(
        (s) => s.taskId === parent.data.id && s.initialPrompt.includes('[SUBTASK_EVENT]'),
      ),
    );
    expect(parentWake.initialPrompt).toContain(`subtaskId=${childId}`);
    expect(parentWake.initialPrompt).toContain('Done step');

    // wait_result MCP call also returns the child's latest assistant summary
    const waitRes = await apiJson<{ result?: { structuredContent?: { summary?: string } } }>('/api/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'wait_result',
          arguments: { taskId: childId, timeoutMs: 500 },
        },
      },
    });
    expect(waitRes.status).toBe(200);
    expect(waitRes.data.result?.structuredContent?.summary).toContain('Done step');

    // Wake independent read-only Supervisor (also bound to customChannelId)
    const wakeRes = await apiJson<{ ok: boolean; sessionId: string }>(`/api/tasks/${parent.data.id}/supervisor/wake`, {
      method: 'POST',
      body: { reason: 'manual' },
    });
    expect(wakeRes.status).toBe(200);
    const supStart = await waitFor(async () =>
      startedSessions.find((s) => s.sessionId === wakeRes.data.sessionId),
    );
    expect(supStart.permissionLevel).toBe('read_only');
    expect(supStart.channel?.channelId).toBe(customChannelId);
    expect(supStart.initialPrompt).toContain('post_note');
  });

  it('reserves sibling IDs before start, survives a lost child receipt and retries only the failed step', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: 'Partial dispatch', description: 'Split work', teamTemplateId: customTeamId, role: 'orchestrator' },
    });
    const taskId = parent.data.id;
    const submit = await apiJson<{ result: { structuredContent: { updatedAt: string } } }>('/api/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
        name: 'submit_plan', arguments: { taskId, steps: [1, 2].map(stepNo => ({
          stepNo, title: 'parallel ' + stepNo, role: 'implementer', goal: 'Run', dependsOn: [],
        })) },
      } },
    });
    const url = '/api/tasks/' + taskId + '/plan';
    const approve = (expectedUpdatedAt: string) => apiJson<{
      dispatchedSubtaskIds: string[]; dispatchFailedSteps: number[];
    }>(url + '/approve', { method: 'POST', body: { expectedUpdatedAt } });
    const create = TaskService.prototype.createTask;
    const createSpy = vi.spyOn(TaskService.prototype, 'createTask')
      .mockImplementationOnce(async function (this: TaskService, input) {
        await create.call(this, input);
        throw new Error('Receipt lost after child creation');
      })
      .mockRejectedValueOnce(new Error('Channel temporarily unavailable'));
    try {
      const result = await approve(submit.data.result.structuredContent.updatedAt);
      expect(result.status).toBe(200);
      // The first child is persisted even if the host has yet to start its session.
      const read = () => apiJson<{
        plan: { updatedAt: string; steps: Array<{ subtaskId: string; status: string; dispatchError?: string }> };
        subtasks: Array<{ id: string }>;
      }>(url);
      const partial = (await read()).data;
      const [first, second] = partial.plan.steps;
      expect(partial.subtasks.map(t => t.id)).toEqual([first!.subtaskId]);
      expect(second!.dispatchError).toMatch(/channel temporarily unavailable/i);
      expect(result.data.dispatchFailedSteps).toContain(2);
      const retried = await approve(partial.plan.updatedAt);
      expect(retried.status).toBe(200);
      expect(retried.data.dispatchFailedSteps).toEqual([]);
      const after = (await read()).data;
      expect(after.subtasks.map(t => t.id).sort()).toEqual([first!.subtaskId, second!.subtaskId].sort());
      expect(after.plan.steps.every(st => st.status !== 'pending')).toBe(true);
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe('resolveLiveHarnessModel Antigravity live ID normalization', () => {
  it('returns the exact live effort-suffixed catalog ID instead of discarding it as bare gemini-4-neon', async () => {
    const dbHandle = await createDb('memory://');
    await dbHandle.ensureSchema();
    try {
      await dbHandle.db.insert(hosts).values([
        {
          id: 'hst_agy_legacy',
          name: 'AGY-LEGACY',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.22',
          tokenHash: 'hash_legacy',
        },
        {
          id: 'hst_agy_modern',
          name: 'AGY-MODERN',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.22',
          tokenHash: 'hash_modern',
        },
      ]);

      // Legacy / fallback catalog with effort-suffixed ACP model IDs (no bare `gemini-4-neon`)
      await dbHandle.db.insert(modelCatalogs).values([
        {
          id: 'mcat_agy_legacy',
          hostId: 'hst_agy_legacy',
          harness: 'antigravity',
          modelsJson: [
            { id: 'gemini-4-carbon-high', efforts: ['high'], defaultEffort: 'high', isDefault: true },
            { id: 'gemini-4-neon-high', efforts: ['high'], defaultEffort: 'high' },
            { id: 'gemini-4-neon-xhigh', efforts: ['xhigh'], defaultEffort: 'xhigh' },
          ],
        },
        // Modern ACP v1 catalog exposing base model IDs + effort arrays
        {
          id: 'mcat_agy_modern',
          hostId: 'hst_agy_modern',
          harness: 'antigravity',
          modelsJson: [
            {
              id: 'gemini-4-neon',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
              isDefault: true,
            },
          ],
        },
      ]);

      // Bare `gemini-4-neon` maps to the exact effort-matching live ID (never returns invalid bare ID!)
      expect(
        await resolveLiveHarnessModel(dbHandle.db, 'hst_agy_legacy', 'antigravity', 'gemini-4-neon', 'high'),
      ).toEqual({ model: 'gemini-4-neon-high', effort: 'high' });

      expect(
        await resolveLiveHarnessModel(dbHandle.db, 'hst_agy_legacy', 'antigravity', 'gemini-4-neon', 'xhigh'),
      ).toEqual({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });

      // Legacy un-hyphenated `gemini4-carbon` resolves to `gemini-4-carbon-high`
      expect(
        await resolveLiveHarnessModel(dbHandle.db, 'hst_agy_legacy', 'antigravity', 'gemini4-carbon', 'high'),
      ).toEqual({ model: 'gemini-4-carbon-high', effort: 'high' });

      // Non-family prefix `gemini-4` does NOT falsely match `gemini-4-neon-high`; falls back to default
      expect(
        await resolveLiveHarnessModel(dbHandle.db, 'hst_agy_legacy', 'antigravity', 'gemini-4', 'high'),
      ).toEqual({ model: 'gemini-4-carbon-high', effort: 'high' });

      // Reverse direction: suffixed `gemini-4-neon-xhigh` on a modern base-ID catalog resolves cleanly to `gemini-4-neon` with `xhigh`
      expect(
        await resolveLiveHarnessModel(dbHandle.db, 'hst_agy_modern', 'antigravity', 'gemini-4-neon-xhigh', 'high'),
      ).toEqual({ model: 'gemini-4-neon', effort: 'xhigh' });
    } finally {
      await dbHandle.close();
    }
  });
});
