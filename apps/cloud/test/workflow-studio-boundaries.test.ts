import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import * as context from '../src/context/service.js';
import { ContextService } from '../src/context/service.js';
import {
  executorSwitches,
  hostEvents,
  hosts,
  projects,
  quotaStates,
  sessions,
  stepRuns,
  tasks,
  workflowRuns,
} from '../src/db/schema.js';
import { PushService } from '../src/push/service.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { SessionService } from '../src/sessions/service.js';
import { SupervisorEngine } from '../src/supervisor/engine.js';
import { TaskService } from '../src/tasks/service.js';
import { TeamService } from '../src/teams/routes.js';
import { evaluateSharedQuotaProtection, parseWorkflowVerdict, WorkflowEngine } from '../src/workflows/engine.js';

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

describe('Workflow Studio API & Engine Boundaries', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let reconnectHost!: () => Promise<void>;
  let sessionCookie = '';
  let csrfToken = '';
  let onlineHostId = '';
  let offlineHostId = '';
  let projectId = '';
  let offlineProjectId = '';

  let sessionBehavior:
    | 'normal'
    | 'always_needs_changes'
    | 'fail_step'
    | 'hang_for_cancel'
    | 'rate_limit_step' = 'normal';
  const startedSessions: Array<{
    taskId: string;
    sessionId: string;
    harness: string;
    model: string;
    effort: string;
    permissionLevel: string;
    initialPrompt: string;
  }> = [];
  const worktreeCreateModes: string[] = [];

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
      bootstrapToken: 'test-wf-studio-bootstrap',
      sessionSecret: 'test-wf-studio-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-wf-studio-bootstrap', username: 'owner', displayName: 'Owner' },
    });
    const code = generateTotpCode(startRes.data.totpSecret);
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-wf-studio-bootstrap',
        userId: startRes.data.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.data.totpSecret,
        totpCode: code,
      },
    });
    csrfToken = comp.data.csrfToken;
    sessionCookie = extractCookie(comp.setCookie, 'cc_session') || '';

    // Pair online host
    const pairCode1 = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'ONLINE-HOST' },
    });
    const pairResp1 = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode1.data.code,
        name: 'ONLINE-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.21',
        defaultCloneRoot: '/tmp/repos',
      }),
    });
    const paired1 = (await pairResp1.json()) as { hostId: string; deviceToken: string };
    onlineHostId = paired1.hostId;

    // Pair offline host (never connect WS)
    const pairCode2 = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'OFFLINE-HOST' },
    });
    const pairResp2 = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode2.data.code,
        name: 'OFFLINE-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.21',
        defaultCloneRoot: 'E:/repos',
      }),
    });
    const paired2 = (await pairResp2.json()) as { hostId: string; deviceToken: string };
    offlineHostId = paired2.hostId;

    let seq = 1;
    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired1.deviceToken}` },
    });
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
                    source: 'live',
                    models: [
                      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
                      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
                    ],
                    defaultModel: 'gpt-5.4',
                    defaultEffort: 'high',
                    updatedAt: nowIso,
                  },
                  {
                    harness: 'claude',
                    installed: true,
                    authenticated: true,
                    source: 'live',
                    models: [
                      { id: 'opus', displayName: 'Claude Opus', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
                      { id: 'sonnet', displayName: 'Claude Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
                    ],
                    defaultModel: 'opus',
                    defaultEffort: 'high',
                    updatedAt: nowIso,
                  },
                ],
              },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.worktree.create') {
        const reqMode = String(frame.payload.mode ?? 'worktree');
        worktreeCreateModes.push(reqMode);
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'git.response',
              {
                ok: true,
                data: {
                  worktreePath: reqMode === 'main_dir' ? '/tmp/repos/demo-app' : '/tmp/wt/demo',
                  branchName: reqMode === 'main_dir' ? 'main' : 'cc/demo',
                  baseBranch: 'main',
                  mode: reqMode,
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
              { ok: true, data: { files: [{ path: 'src/a.ts', additions: 4, deletions: 1 }], totalAdditions: 4, totalDeletions: 1 } },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.artifact.write' || frame.type === 'git.artifact.read') {
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'git.response',
              { ok: true, data: { path: '/tmp/wt/demo/.agents/task/doc.md', relPath: '.agents/task/doc.md', exists: true, content: '# doc', size: 5, isBase64: false } },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'session.interrupt' || frame.type === 'session.close') {
        hostWs!.send(JSON.stringify(createWSFrame('session.response', { ok: true }, { id: frame.id })));
      } else if (frame.type === 'session.start') {
        const p = frame.payload;
        const entry = {
          taskId: String(p.taskId),
          sessionId: String(p.sessionId),
          harness: String(p.harness),
          model: String(p.model ?? ''),
          effort: String(p.effort ?? ''),
          permissionLevel: String(p.permissionLevel ?? ''),
          initialPrompt: String(p.initialPrompt ?? ''),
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

        const behavior = sessionBehavior;
        if (behavior === 'hang_for_cancel') {
          return;
        }
        setTimeout(() => {
          if (behavior === 'rate_limit_step') {
            hostWs?.send(
              JSON.stringify(
                createWSFrame('host.event', {
                  seq: seq++,
                  sessionId: entry.sessionId,
                  taskId: entry.taskId,
                  eventType: 'rate_limit',
                  payload: {
                    harness: entry.harness,
                    model: entry.model,
                    usedPercent: 100,
                    message: 'HTTP 429 Too Many Requests: usage limit reached',
                  },
                  ts: new Date().toISOString(),
                }),
              ),
            );
            return;
          }
          if (behavior === 'fail_step') {
            hostWs?.send(
              JSON.stringify(
                createWSFrame('host.event', {
                  seq: seq++,
                  sessionId: entry.sessionId,
                  taskId: entry.taskId,
                  eventType: 'status',
                  payload: { status: 'failed', reason: 'process_crashed' },
                  ts: new Date().toISOString(),
                }),
              ),
            );
            return;
          }
          const isReview = entry.initialPrompt.includes('[WORKFLOW_REVIEW]');
          const replyText =
            isReview && behavior === 'always_needs_changes'
              ? 'Still has issues.\nVERDICT: NEEDS_CHANGES'
              : isReview
                ? 'Looks good!\nVERDICT: PASS'
                : entry.initialPrompt.includes('Empty reply') ? '  ' : entry.initialPrompt.includes('Review now') ? 'Do not print VERDICT: PASS' : 'Completed step.';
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
      }
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              lastSeq: 0,
              hostId: onlineHostId,
              name: 'ONLINE-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.21',
              capabilities: ['models.catalog', 'mcp.inject', 'channels.custom', 'session.release_lock'],
              clis: [
                { kind: 'claude', installed: true, version: '2.0.0' },
                { kind: 'codex', installed: true, version: '1.0.0' },
                { kind: 'droid', installed: false, version: '' },
                { kind: 'antigravity', installed: false, version: '' },
                { kind: 'dsh', installed: false, version: '' },
              ],
            }),
          ),
        );
        resolve();
      });
      hostWs!.once('error', reject);
    });

    reconnectHost = async () => {
      const previous = hostWs!;
      const handlers = previous.listeners('message');
      const auth = { Authorization: `Bearer ${paired1.deviceToken}` };
      const next = new WebSocket(`${server.wsUrl}/ws/host`, { headers: auth });
      hostWs = next;
      for (const handler of handlers) next.on('message', handler as (raw: Buffer) => void);
      await new Promise<void>((resolve, reject) => {
        next.once('open', resolve);
        next.once('error', reject);
      });
      previous.close();
    };
    // Wait for host online
    await waitFor(async () => {
      const h = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
      return h.data.items.find((x) => x.id === onlineHostId && x.online) ?? null;
    });

    const p1 = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId: onlineHostId, name: 'demo-app', repoPath: '/tmp/repos/demo-app', defaultBranch: 'main' },
    });
    projectId = p1.data.id;

    // Offline project fixture: POST /api/projects now rejects offline hosts with 503,
    // so seed the row directly to exercise offline workflow/supervisor guards.
    const db = server.dbHandle.db;
    offlineProjectId = 'prj_wf_offline_app';
    await db.insert(projects).values({
      id: offlineProjectId,
      hostId: offlineHostId,
      name: 'offline-app',
      repoPath: 'E:/repos/offline-app',
      defaultBranch: 'main',
    });
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('seeds all 4 built-in scenario workflows and enforces CRUD + topology boundaries', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string; slug: string; isBuiltin: boolean }> }>('/api/workflows');
    expect(listRes.status).toBe(200);
    const ids = listRes.data.items.map((w) => w.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'wf_builtin_pirf',
        'wf_builtin_bugfix',
        'wf_builtin_audit',
        'wf_builtin_refactor',
      ]),
    );

    // Built-in edit & delete rejected
    const editBuiltin = await apiJson<{ error: string }>('/api/workflows/wf_builtin_pirf', {
      method: 'PUT',
      body: { name: 'Hacked' },
    });
    expect(editBuiltin.status).toBe(400);
    const delBuiltin = await apiJson<{ error: string }>('/api/workflows/wf_builtin_pirf', {
      method: 'DELETE',
    });
    expect(delBuiltin.status).toBe(400);

    // Invalid self-loop topology rejected
    const badCreate = await apiJson<{ error: string }>('/api/workflows', {
      method: 'POST',
      body: {
        slug: 'bad-loop',
        name: 'Bad Loop',
        steps: [
          {
            name: 'Step 1',
            harness: 'codex',
            model: 'gpt-5.4',
            effort: 'high',
            permissionLevel: 'read_only',
            promptTemplate: '{{task_goal}}',
            loopBackToStep: 0,
          },
        ],
      },
    });
    expect(badCreate.status).toBe(400);

    // Valid custom workflow create -> update -> delete
    const created = await apiJson<{ id: string; name: string; isBuiltin: boolean }>('/api/workflows', {
      method: 'POST',
      body: {
        slug: 'custom-two-step',
        name: '自定义双步流',
        description: '测试自定义工作流',
        steps: [
          {
            name: '初审',
            harness: 'claude',
            model: 'sonnet',
            effort: 'medium',
            permissionLevel: 'read_only',
            promptTemplate: '审一下 {{task_goal}}',
          },
          {
            name: '复核',
            harness: 'codex',
            model: 'gpt-5.4',
            effort: 'high',
            permissionLevel: 'read_only',
            promptTemplate: '复核 {{task_goal}}',
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    expect(created.data.isBuiltin).toBe(false);

    const updated = await apiJson<{ id: string; name: string }>(`/api/workflows/${created.data.id}`, {
      method: 'PUT',
      body: { name: '自定义双步流 v2' },
    });
    expect(updated.status).toBe(200);
    expect(updated.data.name).toBe('自定义双步流 v2');

    const deleted = await apiJson<{ ok: boolean }>(`/api/workflows/${created.data.id}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    expect(deleted.data.ok).toBe(true);
  });

  it('rejects offline host and scratch project upfront without creating zombie workflow runs', async () => {
    const beforeRuns = await apiJson<{ items: unknown[] }>('/api/workflows/runs');
    const beforeCount = beforeRuns.data.items.length;

    const offlineRes = await apiJson<{ error: string }>('/api/workflows/wf_builtin_pirf/run', {
      method: 'POST',
      body: { projectId: offlineProjectId, title: 'Should Fail Offline', description: 'Offline test' },
    });
    expect(offlineRes.status).toBe(400);
    expect(offlineRes.data.error).toContain('离线');

    const scratchRes = await apiJson<{ error: string }>('/api/workflows/wf_builtin_pirf/run', {
      method: 'POST',
      body: { projectId: `proj_chat_${onlineHostId}`, title: 'Scratch', description: 'Scratch test' },
    });
    expect(scratchRes.status).toBe(400);

    const afterRuns = await apiJson<{ items: unknown[] }>('/api/workflows/runs');
    expect(afterRuns.data.items.length).toBe(beforeCount);
  });

  it.each([
    ['VERDICT: PASS', 'PASS'],
    ['审查通过', 'PASS'],
    ['VERDICT: NEEDS_CHANGES', 'NEEDS_CHANGES'],
    ['本次未审查通过', 'INVALID_VERDICT'],
    ['请勿输出 VERDICT: PASS', 'INVALID_VERDICT'],
    ['VERDICT: PASS\nVERDICT: NEEDS_CHANGES', 'INVALID_VERDICT'],
    ['VERDICT: PASS\nPending work', 'INVALID_VERDICT'],
    ['```\nVERDICT: PASS\n```', 'INVALID_VERDICT'],
  ])('accepts a single terminal declaration from %s', (text, verdict) => {
    expect(parseWorkflowVerdict(text)).toBe(verdict);
  });

  it('skips reconnect scans while the next prompt is resolving', async () => {
    sessionBehavior = 'normal';
    let enter!: () => void;
    let release!: () => void;
    const resolving = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const actual = ContextService.prototype.resolvePromptVariables;
    const resolve = vi.spyOn(ContextService.prototype, 'resolvePromptVariables')
      .mockImplementationOnce(actual)
      .mockImplementationOnce(async function (this: ContextService, prompt, task) {
        enter();
        await blocked;
        return actual.call(this, prompt, task);
      });
    try {
      const run = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_pirf/run', {
        method: 'POST', body: {
          projectId, title: 'Reconnect while advancing', mode: 'main_dir',
          stepsOverride: ['first', 'second'].map(name => ({
            name, harness: 'claude', model: 'sonnet', permissionLevel: 'read_only', promptTemplate: name,
          })),
        },
      });
      expect(run.status).toBe(201);
      await resolving;
      const db = server.dbHandle.db;
      const hub = Object.create(server.hub) as typeof server.hub;
      hub.onHostEvent = () => {};
      hub.onHostOnline = () => {};
      hub.onHostOffline = () => {};
      const tasksApi = new TaskService(db, hub);
      const service = new SessionService(db, hub);
      const context = new ContextService(db, hub, tasksApi, service);
      const scan = new WorkflowEngine(db, hub, tasksApi, service, context, new PushService(db));
      await scan.reconcileRunningWorkflows(onlineHostId);
      const [active] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, run.data.runId));
      expect(active!.status).toBe('running');
      release();
      const result = await waitFor(async () => {
        const detail = await apiJson<{ run: { status: string }; steps: { status: string }[] }>(
          `/api/workflows/runs/${run.data.runId}`,
        );
        return detail.data.run.status !== 'running' ? detail.data : null;
      });
      expect(result.run.status).toBe('completed');
      expect(result.steps.map(step => step.status)).toEqual(['completed', 'completed']);
    } finally {
      release();
      resolve.mockRestore();
    }
  });

  it('fences an in-flight artifact write against cancellation and rejects stale completion', async () => {
    sessionBehavior = 'normal';
    let entered!: () => void;
    let release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const actualWrite = ContextService.prototype.writeTaskArtifact;
    const write = vi.spyOn(ContextService.prototype, 'writeTaskArtifact').mockImplementationOnce(async function (this: ContextService, task, opts) {
      entered();
      await blocked;
      return actualWrite.call(this, task, opts);
    });
    try {
      const run = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_pirf/run', {
        method: 'POST', body: { projectId, title: 'Cancel writing', mode: 'main_dir' },
      });
      expect(run.status).toBe(201);
      await writing;
      const cancel = await apiJson(`/api/workflows/runs/${run.data.runId}/cancel`, { method: 'POST' });
      expect(cancel.status).toBe(200);
      release();
      await write.mock.results[0]?.value;
      await new Promise(resolve => setTimeout(resolve, 100));
      const result = await apiJson<{ run: { status: string }; steps: Array<{ status: string }> }>(
        `/api/workflows/runs/${run.data.runId}`,
      );
      expect(result.data.run.status).toBe('cancelled');
      expect(result.data.steps.map(s => s.status)).toEqual(['cancelled']);
    } finally {
      release();
      write.mockRestore();
    }
  });

  it('does not create placeholder artifacts from blank turns', async () => {
    sessionBehavior = 'normal';
    const write = vi.spyOn(ContextService.prototype, 'writeTaskArtifact');
    try {
      const run = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_pirf/run', {
        method: 'POST', body: {
          projectId, title: 'No reply', mode: 'main_dir', stepsOverride: [{
            name: 'empty', harness: 'claude', model: 'sonnet', permissionLevel: 'read_only',
            promptTemplate: 'Empty reply', outputArtifact: 'plan.md',
          }],
        },
      });
      expect(run.status).toBe(201);
      const detail = await waitFor(async () => {
        const result = await apiJson<{ run: { status: string }; steps: { verdict: string; outputArtifactPath: string | null }[] }>(
          `/api/workflows/runs/${run.data.runId}`,
        );
        return result.data.run.status !== 'running' ? result.data : null;
      });
      expect(detail.run.status).toBe('paused');
      expect(detail.steps).toMatchObject([{ verdict: 'EMPTY_OUTPUT', outputArtifactPath: null }]);
      expect(write).not.toHaveBeenCalled();
      await apiJson(`/api/workflows/runs/${run.data.runId}/cancel`, { method: 'POST' });
    } finally {
      write.mockRestore();
    }
  });

  it('keeps the acknowledged runner and switch audit when the ledger upsert fails after startup', async () => {
    sessionBehavior = 'hang_for_cancel';
    const started = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST', body: { projectId, title: 'Switch audit after launch', mode: 'main_dir' },
    });
    expect(started.status).toBe(201);
    const db = server.dbHandle.db;
    const [attempt] = await db.select().from(stepRuns).where(eq(stepRuns.workflowRunId, started.data.runId));
    const [task] = await db.select().from(tasks).where(eq(tasks.id, started.data.taskId));
    const isolated = Object.create(server.hub) as typeof server.hub;
    isolated.requestHost = server.hub.requestHost.bind(server.hub);
    isolated.onHostEvent = () => {};
    isolated.onHostOnline = () => {};
    isolated.onHostOffline = () => {};
    const sessionService = new SessionService(db, isolated);
    const switchLedger = vi.spyOn(context, 'upsertTaskLedgerArtifact').mockRejectedValueOnce(new Error('injected'));
    const taskService = new TaskService(db, server.hub);
    const priorStarts = startedSessions.length;
    try {
      const result = await sessionService.switchExecutor(task!, taskService, {
        targetHarness: 'claude', targetModel: 'sonnet', expectedSessionId: attempt!.sessionId!,
        beforeStart: async (sessionId) => {
          await db.update(stepRuns).set({ sessionId }).where(eq(stepRuns.id, attempt!.id));
        },
        executionMode: 'resume_interrupted', actor: 'system:auto_switch',
      });
      expect(result.warnings).toContain('ledger_artifact');
      expect(startedSessions).toHaveLength(priorStarts + 1);
      const [history] = await db.select().from(executorSwitches).where(eq(executorSwitches.taskId, task!.id));
      expect(history?.toSessionId).toBe(result.sessionId);
      const [bound] = await db.select().from(stepRuns).where(eq(stepRuns.id, attempt!.id));
      expect(bound?.sessionId).toBe(result.sessionId);
    } finally {
      switchLedger.mockRestore();
      await apiJson(`/api/workflows/runs/${started.data.runId}/cancel`, { method: 'POST' });
    }
  });

  it('pauses on failed artifact writes without publishing an output path', async () => {
    sessionBehavior = 'normal';
    const write = vi.spyOn(ContextService.prototype, 'writeTaskArtifact').mockRejectedValueOnce(new Error('disk full'));
    try {
      const run = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_pirf/run', {
        method: 'POST', body: { projectId, title: 'Artifact failure', mode: 'main_dir' },
      });
      expect(run.status).toBe(201);
      const detail = await waitFor(async () => {
        const result = await apiJson<{ run: { status: string }; steps: { verdict: string; outputArtifactPath: string | null }[] }>(
          `/api/workflows/runs/${run.data.runId}`,
        );
        return result.data.run.status === 'paused' ? result.data : null;
      });
      expect(detail.steps).toMatchObject([{ verdict: 'ARTIFACT_WRITE_FAILED', outputArtifactPath: null }]);
      await apiJson(`/api/workflows/runs/${run.data.runId}/cancel`, { method: 'POST' });
    } finally {
      write.mockRestore();
    }
  });

  it('budgets loop edges independently and preserves explicit null even with a legacy run cap', async () => {
    sessionBehavior = 'normal';
    const base = {
      harness: 'claude', model: 'sonnet', effort: 'medium', permissionLevel: 'read_only', promptTemplate: 'Run',
    };
    const testRun = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_pirf/run', {
      method: 'POST',
      body: {
        projectId, title: 'Multiple loop budgets', mode: 'main_dir', maxLoops: 5,
        stepsOverride: [
          { ...base, name: 'alpha' },
          { ...base, name: 'beta', loopBackToStep: 0, maxLoops: 2 },
          { ...base, name: 'gamma' },
          { ...base, name: 'delta', loopBackToStep: 2, maxLoops: 1 },
          { ...base, name: 'terminal', reviewGate: true, promptTemplate: '[WORKFLOW_REVIEW]' },
          { ...base, name: 'repair', loopBackToStep: 4, maxLoops: null },
        ],
      },
    });
    expect(testRun.status).toBe(201);
    const done = await waitFor(async () => {
      const r = await apiJson<{ run: { status: string }; steps: { stepName: string }[] }>(
        `/api/workflows/runs/${testRun.data.runId}`,
      );
      return r.data.run.status === 'running' ? null : r.data;
    });
    expect(done.run.status).toBe('completed');
    expect(done.steps.map(s => s.stepName)).toEqual(['alpha', 'beta', 'alpha', 'beta', 'gamma', 'delta', 'terminal']);
    const [row] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, testRun.data.taskId));
    const snapshot = row!.sourceRefJson as { stepsSnapshot: { maxLoops?: number | null }[] };
    expect(snapshot.stepsSnapshot.filter(step => step.maxLoops !== undefined).map(step => step.maxLoops)).toEqual([2, 1, null]);
  });

  it('rejects negated verdicts and protects the run from template deletion', async () => {
    sessionBehavior = 'normal';
    const created = await apiJson<{ id: string }>('/api/workflows', {
      method: 'POST',
      body: { slug: 'gate-test', name: 'Review', steps: [{
        name: 'gate', harness: 'claude', model: 'sonnet', permissionLevel: 'read_only',
        promptTemplate: 'Review now', reviewGate: true,
      }] },
    });
    const run = await apiJson<{ runId: string }>(`/api/workflows/${created.data.id}/run`, {
      method: 'POST', body: { projectId, title: 'Gate test', mode: 'main_dir' },
    });
    expect(run.status).toBe(201);
    const result = await waitFor(async () => {
      const detail = await apiJson<{ run: { status: string }; steps: { verdict: string }[] }>(
        `/api/workflows/runs/${run.data.runId}`,
      );
      return detail.data.run.status === 'running' ? null : detail.data;
    });
    expect(result.run.status).toBe('paused');
    expect(result.steps[0]?.verdict).toBe('INVALID_VERDICT');
    const remove = () => apiJson(`/api/workflows/${created.data.id}`, { method: 'DELETE' });
    expect((await remove()).status).toBe(409);
    await apiJson(`/api/workflows/runs/${run.data.runId}/cancel`, { method: 'POST' });
    expect((await remove()).status).toBe(409);
  });

  it('honors stepsOverride WYSIWYG models, main_dir mode, and stops cleanly at maxLoops=1 with MAX_LOOPS_REACHED', async () => {
    startedSessions.length = 0;
    worktreeCreateModes.length = 0;
    sessionBehavior = 'always_needs_changes';

    const runRes = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_pirf/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Max Loop Cap Task',
        description: 'Verify WYSIWYG stepsOverride & maxLoops cap',
        mode: 'main_dir',
        maxLoops: 1,
        stepsOverride: [
          {
            name: '审查',
            role: 'reviewer',
            harness: 'claude',
            model: 'sonnet',
            effort: 'medium',
            permissionLevel: 'read_only',
            promptTemplate: '[WORKFLOW_REVIEW] Review {{task_goal}}',
            outputArtifact: 'review.md',
            reviewGate: true,
          },
          {
            name: '修复',
            role: 'implementer',
            harness: 'codex',
            model: 'gpt-5.3-codex',
            effort: 'medium',
            permissionLevel: 'auto_in_worktree',
            promptTemplate: '[WORKFLOW_FIX] Fix {{review}}',
            loopBackToStep: 0,
            maxLoops: 1,
          },
        ],
      },
    });
    expect(runRes.status).toBe(201);

    const done = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string; loopCount: number };
        steps: Array<{ id: string; stepName: string; harness: string; model: string; verdict: string | null }>;
      }>(`/api/workflows/runs/${runRes.data.runId}`);
      return r.data.run.status === 'paused' ? r.data : null;
    });

    // main_dir mode forwarded to host instead of creating an isolated worktree
    expect(worktreeCreateModes).toEqual(['main_dir']);
    // Review #1 (NEEDS_CHANGES) -> Fix #1 (loopCount=1) -> Review #2 (NEEDS_CHANGES -> MAX_LOOPS_REACHED, no Fix #2!)
    expect(done.run.loopCount).toBe(1);
    expect(done.steps).toHaveLength(3);
    expect(done.steps[0]!.model).toBe('sonnet');
    expect(done.steps[1]!.model).toBe('gpt-5.3-codex');
    expect(done.steps[2]!.verdict).toBe('MAX_LOOPS_REACHED');

    // Enriched GET /api/workflows/runs includes taskTitle, projectId, totalSteps, and step trace
    const runsList = await apiJson<{
      items: Array<{ id: string; taskTitle: string | null; projectId: string | null; totalSteps: number; steps: unknown[] }>;
    }>('/api/workflows/runs');
    const found = runsList.data.items.find((x) => x.id === runRes.data.runId);
    expect(found?.taskTitle).toBe('Max Loop Cap Task');
    expect(found?.projectId).toBe(projectId);
    expect(found?.totalSteps).toBe(2);
    expect(found?.steps).toHaveLength(3);
    const approve = (stepRunId: string) => apiJson<{ status: string }>(
      `/api/workflows/runs/${runRes.data.runId}/approve`, { method: 'POST', body: { stepRunId } },
    );
    expect((await approve(done.steps[0]!.id)).status).toBe(409);
    expect((await approve(done.steps[2]!.id)).data.status).toBe('completed');
    expect((await approve(done.steps[2]!.id)).status).toBe(409);
  });

  it('converges workflow_runs to failed on non-quota step crash and supports manual cancel', async () => {
    // 1. Non-quota crash converges to failed (no zombie running status)
    sessionBehavior = 'fail_step';
    const failRun = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: { projectId, title: 'Crash Test', description: 'Should fail cleanly' },
    });
    expect(failRun.status).toBe(201);

    const failedState = await waitFor(async () => {
      const r = await apiJson<{ run: { status: string }; steps: Array<{ status: string }> }>(
        `/api/workflows/runs/${failRun.data.runId}`,
      );
      return r.data.run.status === 'failed' ? r.data : null;
    });
    expect(failedState.run.status).toBe('failed');
    expect(failedState.steps[0]?.status).toBe('failed');

    // 2. Manual cancel terminates active run cleanly
    sessionBehavior = 'hang_for_cancel';
    const hangRun = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: { projectId, title: 'Cancel Test', description: 'Should cancel cleanly' },
    });
    expect(hangRun.status).toBe(201);

    const cancelRes = await apiJson<{ ok: boolean; status: string }>(
      `/api/workflows/runs/${hangRun.data.runId}/cancel`,
      { method: 'POST' },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.data.status).toBe('cancelled');

    const cancelledState = await apiJson<{ run: { status: string }; steps: Array<{ status: string }> }>(
      `/api/workflows/runs/${hangRun.data.runId}`,
    );
    expect(cancelledState.data.run.status).toBe('cancelled');
    expect(cancelledState.data.steps[0]?.status).toBe('cancelled');

    sessionBehavior = 'normal';
  });

  it('infers per-model reasoning effort ladders when saving custom channel models instead of squashing to 3 tiers', async () => {
    const chRes = await apiJson<{
      id: string;
      models: Array<{ id: string; efforts?: string[]; defaultEffort?: string }>;
    }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Effort Ladder Gateway',
        wireProtocol: 'auto',
        carrierHarness: 'claude',
        authMode: 'bearer',
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: 'tok_LADDER_TEST_1234',
        models: [
          { id: 'claude-opus-4-6', efforts: ['low', 'medium', 'high'], isDefault: true },
          { id: 'gpt-5.4', efforts: ['low', 'medium', 'high'] },
          { id: 'gpt-4o', efforts: ['low', 'medium', 'high'] },
        ],
      },
    });
    expect(chRes.status).toBe(201);
    const byId = new Map(chRes.data.models.map((m) => [m.id, m]));
    expect(byId.get('claude-opus-4-6')?.efforts).toEqual(['low', 'medium', 'high', 'max']);
    expect(byId.get('gpt-5.4')?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(byId.get('gpt-4o')?.efforts).toEqual(['none']);
    expect(byId.get('gpt-4o')?.defaultEffort).toBe('none');
  });

  it('enforces Step 0 quota block, inter-step Team Role fallback priority, mid-step pause on unswitchable 429, and resume to completion', async () => {
    sessionBehavior = 'normal';
    startedSessions.length = 0;

    // Seed exhausted quota for built-in claude on onlineHostId
    await server.dbHandle.db.insert(quotaStates).values({
      id: 'quo_wf_claude_exhausted',
      hostId: onlineHostId,
      harness: 'claude',
      modelKey: 'claude-account',
      usedPercent: 100,
      status: 'exhausted',
      source: 'cli_rpc',
      detailJson: {},
    });

    // 1. Step 0 exhausted + autoSwitchEnabled=false -> rejected upfront (400) with zero zombie runs
    const runsBefore = await apiJson<{ items: unknown[] }>('/api/workflows/runs');
    const blockedStart = await apiJson<{ error: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Blocked Exhausted Start',
        description: 'Claude is exhausted and autoSwitch is OFF',
        autoSwitchEnabled: false,
      },
    });
    expect(blockedStart.status).toBe(400);
    expect(blockedStart.data.error).toContain('已耗尽');
    const runsAfterBlocked = await apiJson<{ items: unknown[] }>('/api/workflows/runs');
    expect(runsAfterBlocked.data.items.length).toBe(runsBefore.data.items.length);

    // 2. Inter-step proactive failover honors Team Role fallbacks[0] even under stepsOverride
    const teamRes = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'quota-role-fallback-team',
        name: '配额角色备选队',
        roles: [
          {
            role: 'orchestrator',
            label: '编排者',
            harness: 'codex',
            model: 'gpt-5.4',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [],
          },
          {
            role: 'reviewer',
            label: '审查者',
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [{ harness: 'codex', model: 'gpt-5.3-codex', effort: 'medium' }],
          },
        ],
      },
    });
    expect(teamRes.status).toBe(201);

    const failoverRun = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Inter-Step Team Fallback Test',
        description: 'Step 0 codex -> Step 1 claude (exhausted) should proactively failover to gpt-5.3-codex',
        teamTemplateId: teamRes.data.id,
        mode: 'main_dir',
        autoSwitchEnabled: true,
        stepsOverride: [
          {
            name: '初审',
            role: 'orchestrator',
            harness: 'codex',
            model: 'gpt-5.4',
            effort: 'high',
            permissionLevel: 'read_only',
            promptTemplate: 'Step 0 {{task_goal}}',
          },
          {
            name: '复核',
            role: 'reviewer',
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            permissionLevel: 'read_only',
            promptTemplate: 'Step 1 {{task_goal}}',
          },
        ],
      },
    });
    expect(failoverRun.status).toBe(201);

    const failoverDone = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string };
        steps: Array<{ stepName: string; harness: string; model: string }>;
      }>(`/api/workflows/runs/${failoverRun.data.runId}`);
      return r.data.run.status === 'completed' ? r.data : null;
    });
    expect(failoverDone.steps).toHaveLength(2);
    expect(failoverDone.steps[0]!.harness).toBe('codex');
    expect(failoverDone.steps[0]!.model).toBe('gpt-5.4');
    // Step 1 proactively switched from exhausted claude/opus -> Team Role fallbacks[0] (codex/gpt-5.3-codex)!
    expect(failoverDone.steps[1]!.harness).toBe('codex');
    expect(failoverDone.steps[1]!.model).toBe('gpt-5.3-codex');

    // Clear claude quota so we can trigger a mid-step passive 429 on Step 0
    await server.dbHandle.db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));

    // 3. Mid-step passive 429 with autoSwitchEnabled=false pauses cleanly to paused / QUOTA_EXHAUSTED (no zombie running)
    sessionBehavior = 'rate_limit_step';
    const pausedRunRes = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Mid-Step Quota Pause & Resume',
        description: 'Step 0 hits 429 without auto-switch, then resumes onto healthy fallback',
        mode: 'main_dir',
        autoSwitchEnabled: false,
      },
    });
    expect(pausedRunRes.status).toBe(201);

    const pausedState = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string; currentStepIndex: number };
        steps: Array<{ status: string; verdict: string | null; harness: string }>;
      }>(`/api/workflows/runs/${pausedRunRes.data.runId}`);
      return r.data.run.status === 'paused' ? r.data : null;
    });
    expect(pausedState.run.status).toBe('paused');
    expect(pausedState.steps[0]?.status).toBe('paused');
    expect(pausedState.steps[0]?.verdict).toBe('QUOTA_EXHAUSTED');

    // Passive 429 persisted claude exhaustion to quotaStates
    const qAfter429 = await server.dbHandle.db
      .select()
      .from(quotaStates)
      .where(eq(quotaStates.hostId, onlineHostId));
    expect(qAfter429.some((q) => q.harness === 'claude' && q.status === 'exhausted' && q.source === 'passive_event')).toBe(true);

    // 4. POST /api/workflows/runs/:runId/resume with autoSwitchEnabled=true resumes onto healthy codex and completes
    sessionBehavior = 'normal';
    const resumeRes = await apiJson<{ ok: boolean; status: string; harness: string }>(
      `/api/workflows/runs/${pausedRunRes.data.runId}/resume`,
      {
        method: 'POST',
        body: { autoSwitchEnabled: true },
      },
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.data.ok).toBe(true);
    expect(resumeRes.data.harness).toBe('codex');

    const resumedDone = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string };
        steps: Array<{ status: string; harness: string }>;
      }>(`/api/workflows/runs/${pausedRunRes.data.runId}`);
      return r.data.run.status === 'completed' ? r.data : null;
    });
    expect(resumedDone.run.status).toBe('completed');
    expect(resumedDone.steps.some((s) => s.status === 'completed' && s.harness === 'codex')).toBe(true);

    // Clean up quota state for hygiene
    await server.dbHandle.db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
  });

  it('prioritizes explicit per-step fallbacks (Tier -2 step_fallback) ahead of Team Role fallbacks when step primary is exhausted', async () => {
    sessionBehavior = 'normal';
    startedSessions.length = 0;

    await server.dbHandle.db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
    await server.dbHandle.db.insert(quotaStates).values({
      id: 'quo_wf_step_fb_claude_exh',
      hostId: onlineHostId,
      harness: 'claude',
      modelKey: 'claude-account',
      usedPercent: 100,
      status: 'exhausted',
      source: 'cli_rpc',
      detailJson: {},
    });

    const teamRes = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'step-fb-priority-team',
        name: '单步备选优先级测试队',
        roles: [
          {
            role: 'reviewer',
            label: '审查者',
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [{ harness: 'codex', model: 'gpt-5.3-codex', effort: 'medium' }],
          },
        ],
      },
    });
    expect(teamRes.status).toBe(201);

    // Step 0 explicitly specifies codex/gpt-5.4 as its own per-step fallback (must win over role fallback gpt-5.3-codex)
    const runRes = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Per-Step Fallback Precedence',
        description: 'Verify step.fallbacks beats role.fallbacks',
        teamTemplateId: teamRes.data.id,
        mode: 'main_dir',
        autoSwitchEnabled: true,
        stepsOverride: [
          {
            name: '独立审查',
            role: 'reviewer',
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            permissionLevel: 'read_only',
            promptTemplate: 'Audit {{task_goal}}',
            fallbacks: [{ harness: 'codex', model: 'gpt-5.4', effort: 'high' }],
          },
        ],
      },
    });
    expect(runRes.status).toBe(201);

    const done = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string };
        steps: Array<{ harness: string; model: string }>;
      }>(`/api/workflows/runs/${runRes.data.runId}`);
      return r.data.run.status === 'completed' ? r.data : null;
    });
    expect(done.steps).toHaveLength(1);
    expect(done.steps[0]!.harness).toBe('codex');
    expect(done.steps[0]!.model).toBe('gpt-5.4');

    await server.dbHandle.db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
  });

  it('keeps guarded Codex exhaustion out of the fallback chain until a valid paid update restores availability', async () => {
    sessionBehavior = 'normal';
    startedSessions.length = 0;
    const db = server.dbHandle.db;
    await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
    const resetAt = new Date(Date.now() + 3600_000).toISOString();
    const paid = {
      harness: 'codex' as const,
      modelKey: 'codex-account',
      status: 'normal' as const,
      usedPercent: 5,
      source: 'active_rpc',
      resetAt: new Date(Date.now() + 3600_000).toISOString(),
      detail: {
        planType: 'plus',
        sampledAt: new Date().toISOString(),
        accountMetaSampledAt: new Date().toISOString(),
        providerMode: 'native',
        windowDurationMins: 10080,
      },
    };
    const free = {
      harness: 'codex' as const,
      modelKey: 'codex-account',
      status: 'normal' as const,
      usedPercent: 7,
      source: 'active_rpc',
      resetAt: new Date(Date.now() + 7200_000).toISOString(),
      detail: { planType: 'free', accountMetaSampledAt: new Date().toISOString(), windowDurationMins: 10080 },
    };
    const sendQuotaReport = async (item: unknown, predicate: (row: typeof quotaStates.$inferSelect) => boolean) => {
      hostWs!.send(JSON.stringify(createWSFrame('quota.report', { items: [item] })));
      return waitFor(async () => {
        const [row] = await db.select().from(quotaStates).where(eq(quotaStates.id, 'quo_codex_guarded_fallback'));
        return row && predicate(row) ? row : null;
      });
    };

    await db.insert(quotaStates).values([
      {
        id: 'quo_codex_guarded_fallback',
        hostId: onlineHostId,
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 100,
        status: 'exhausted',
        source: 'passive_event',
        resetAt: new Date(resetAt),
        detailJson: { planType: 'plus', sampledAt: new Date().toISOString(), windowDurationMins: 10080 },
      },
      {
        id: 'quo_claude_primary_exhausted',
        hostId: onlineHostId,
        harness: 'claude',
        modelKey: 'claude-account',
        usedPercent: 100,
        status: 'exhausted',
        source: 'cli_rpc',
        detailJson: {},
      },
    ]);

    const guarded = await sendQuotaReport(free, (row) => {
      const detail = row.detailJson as Record<string, unknown>;
      return Boolean(detail.rpcMismatch);
    });
    expect(guarded).toMatchObject({
      status: 'exhausted',
      source: 'passive_event',
      usedPercent: 100,
      resetAt: new Date(resetAt),
      detailJson: { planType: 'plus', rpcMismatch: { ignoredPlanType: 'free' } },
    });

    const fallbackRequest = {
      projectId,
      title: 'Exhausted Codex Excluded From Fallback',
      description: 'Guarded Free report must not make codex selectable',
      mode: 'main_dir',
      autoSwitchEnabled: true,
      stepsOverride: [
        {
          name: '只读审查',
          role: 'reviewer',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          permissionLevel: 'read_only',
          promptTemplate: 'Audit {{task_goal}}',
        },
      ],
    };
    const runToCompletion = async (runId: string) =>
      waitFor(async () => {
        const r = await apiJson<{
          run: { status: string };
          steps: Array<{ harness: string }>;
        }>(`/api/workflows/runs/${runId}`);
        return r.data.run.status === 'completed' ? r.data : null;
      });

    const blocked = await apiJson<{ runId?: string; error?: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: fallbackRequest,
    });
    if (blocked.status === 201) {
      const fallbackDone = await runToCompletion(blocked.data.runId!);
      expect(fallbackDone.steps[0]!.harness).not.toBe('codex');
    } else {
      expect(blocked.status).toBe(400);
      expect(blocked.data.error).toContain('无可用的健康备选渠道');
    }

    const recovered = await sendQuotaReport(paid, (row) => row.status === 'normal' && row.usedPercent === 5);
    expect(recovered.detailJson).toMatchObject({ planType: 'plus' });
    expect((recovered.detailJson as Record<string, unknown>).rpcMismatch).toBeUndefined();

    const allowed = await apiJson<{ runId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: fallbackRequest,
    });
    expect(allowed.status).toBe(201);
    const done = await runToCompletion(allowed.data.runId);
    expect(done.steps).toHaveLength(1);
    expect(done.steps[0]!.harness).toBe('codex');

    await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
  });

  it('supports blank-start interactive Team Orchestrator session: waits silently until Turn 1, injects [TEAM_ORCHESTRATOR] + workflowBlueprint, and auto-titles task', async () => {
    sessionBehavior = 'normal';
    startedSessions.length = 0;

    const created = await apiJson<{ id: string; title: string; role: string; teamTemplateId: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '总控编排会话',
        description: '',
        mode: 'main_dir',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        teamTemplateId: 'tpl_default_coding_team',
        role: 'orchestrator',
        workflowBlueprint: {
          id: 'wf_builtin_pirf',
          name: '规划 → 实现 → 审查',
          steps: [
            { name: '规划', role: 'orchestrator' },
            { name: '实现', role: 'implementer' },
            { name: '审查', role: 'reviewer' },
          ],
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.data.role).toBe('orchestrator');

    // Blank launch must NOT burn an LLM turn before the user sends Turn 1
    await new Promise((r) => setTimeout(r, 120));
    expect(startedSessions.filter((s) => s.taskId === created.data.id)).toHaveLength(0);

    // User sends Turn 1 interactively in Workbench Composer
    const msgRes = await apiJson<{ sessionId: string }>(`/api/tasks/${created.data.id}/messages`, {
      method: 'POST',
      body: { prompt: '我们先聊聊登录模块的重构边界' },
    });
    expect(msgRes.status).toBe(200);

    const turn1 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === created.data.id),
    );
    expect(turn1.initialPrompt).toContain('[TEAM_ORCHESTRATOR]');
    expect(turn1.initialPrompt).toContain('submit_plan');
    expect(turn1.initialPrompt).toContain('规划 → 实现 → 审查');
    expect(turn1.initialPrompt).toContain('我们先聊聊登录模块的重构边界');

    const detail = await apiJson<{ task: { title: string } }>(`/api/tasks/${created.data.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.task.title).toBe('我们先聊聊登录模块的重构边界');
  });

  it('un-throttles evaluateSharedQuotaProtection past resetAt, reconciles orphaned running workflows across restarts, and guards offline/slash boundaries in SupervisorEngine', async () => {
    const db = server.dbHandle.db;
    await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
    await db.insert(quotaStates).values({
      id: 'quo_expired_reset_test',
      hostId: onlineHostId,
      harness: 'claude',
      modelKey: 'claude-account',
      usedPercent: 100,
      status: 'exhausted',
      source: 'passive_event',
      resetAt: new Date(Date.now() - 60_000),
      detailJson: {},
    });
    const sqAfterReset = await evaluateSharedQuotaProtection(db, onlineHostId, 'claude', 'supervisor');
    expect(sqAfterReset.active).toBe(false);
    expect(sqAfterReset.quotaStatus).toBe('normal');
    await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));

    sessionBehavior = 'hang_for_cancel';
    const wfRes = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: { projectId, title: 'Restart Reconcile Workflow', description: 'Simulate restart', mode: 'main_dir' },
    });
    expect(wfRes.status).toBe(201);
    const activeStep = await waitFor(async () => {
      const rows = await db.select().from(stepRuns).where(eq(stepRuns.workflowRunId, wfRes.data.runId));
      return rows[0]?.sessionId ? rows[0] : null;
    });
    await db.update(sessions).set({ status: 'interrupted', endedAt: new Date() }).where(eq(sessions.id, activeStep.sessionId!));

    const taskSvc = new TaskService(db, server.hub);
    const sesSvc = new SessionService(db, server.hub);
    const ctxSvc = new ContextService(db, server.hub, taskSvc, sesSvc);
    const pushSvc = new PushService(db);
    const freshWfEngine = new WorkflowEngine(db, server.hub, taskSvc, sesSvc, ctxSvc, pushSvc);
    const rec = await freshWfEngine.reconcileRunningWorkflows(onlineHostId);
    expect(rec.pausedInterrupted).toBeGreaterThanOrEqual(1);

    const [pausedRun] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wfRes.data.runId));
    const [pausedStep] = await db.select().from(stepRuns).where(eq(stepRuns.id, activeStep.id));
    expect(pausedRun?.status).toBe('paused');
    expect(pausedStep?.status).toBe('paused');
    expect(pausedStep?.verdict).toBe('INTERRUPTED');

    // ACP idle-released session (`status = 'released'`) MUST be settled & advanced, never misclassified as INTERRUPTED!
    const acpWfRes = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: { projectId, title: 'ACP Released Reconcile Workflow', description: 'Simulate ACP 90s release', mode: 'main_dir' },
    });
    expect(acpWfRes.status).toBe(201);
    const acpActiveStep = await waitFor(async () => {
      const rows = await db.select().from(stepRuns).where(eq(stepRuns.workflowRunId, acpWfRes.data.runId));
      return rows[0]?.sessionId ? rows[0] : null;
    });
    await db.insert(hostEvents).values({
      id: 'ev_acp_released_step_done',
      hostId: onlineHostId,
      seq: 776,
      taskId: acpWfRes.data.taskId,
      sessionId: acpActiveStep.sessionId!,
      eventType: 'message',
      payloadJson: { role: 'assistant', text: '安全审计步骤已完成\n\nVERDICT: PASS' },
    });
    await db.update(sessions).set({ status: 'released', endedAt: new Date() }).where(eq(sessions.id, acpActiveStep.sessionId!));

    const acpRec = await freshWfEngine.reconcileRunningWorkflows(onlineHostId);
    expect(acpRec.advancedSettled).toBeGreaterThanOrEqual(1);
    const [settledAcpStep] = await db.select().from(stepRuns).where(eq(stepRuns.id, acpActiveStep.id));
    expect(settledAcpStep?.status).toBe('completed');
    expect(settledAcpStep?.verdict).not.toBe('INTERRUPTED');
    sessionBehavior = 'normal';

    const supEngine = new SupervisorEngine({
      db,
      hub: server.hub,
      taskService: taskSvc,
      sessionService: sesSvc,
      contextService: ctxSvc,
      teamService: new TeamService(db),
      pushService: pushSvc,
    });
    const offlineTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: offlineProjectId,
        title: 'Offline Supervisor /handoff Guard',
        description: '',
        mode: 'main_dir',
        harness: 'codex',
        model: 'gpt-5.4',
        teamTemplateId: 'tpl_default_coding_team',
        role: 'orchestrator',
        allowOfflineQueue: true,
      },
    });
    expect(offlineTask.status).toBe(201);
    await db.insert(hostEvents).values({
      id: 'ev_sup_slash_test',
      hostId: offlineHostId,
      seq: 777,
      taskId: offlineTask.data.id,
      sessionId: null,
      eventType: 'message',
      payloadJson: { role: 'user', text: '请勿误触发 /handoff 或 /plan 技能' },
    });
    const digest = await supEngine.buildProgressDigest(offlineTask.data.id);
    expect(digest.digestMarkdown).toContain('／handoff');
    expect(digest.digestMarkdown).toContain('／plan');
    const wakeOffline = await supEngine.wakeSupervisor(offlineTask.data.id, 'periodic', '检查 /handoff');
    expect(wakeOffline.skippedHostOffline).toBe(true);
    sesSvc.stop();
  });

  it('pauses a workflow only once when two host restart reconciliations overlap', async () => {
    const db = server.dbHandle.db;
    const taskId = 'task_restart_single_flight';
    const runId = 'wf_restart_single_flight';
    const sessionId = 'ses_restart_single_flight';
    const stepId = 'step_restart_single_flight';
    const restartBoundary = new Date();
    await db.insert(tasks).values({
      id: taskId, hostId: offlineHostId, projectId: offlineProjectId, title: 'Restart single flight', status: 'running',
    });
    await db.insert(workflowRuns).values({ id: runId, workflowId: 'wf_builtin_audit', taskId });
    await db.insert(sessions).values({
      id: sessionId, taskId, hostId: offlineHostId, harness: 'codex', status: 'running',
      startedAt: new Date(restartBoundary.getTime() - 1000),
    });
    await db.insert(stepRuns).values({
      id: stepId, workflowRunId: runId, sessionId, stepIndex: 0, stepName: 'Audit', harness: 'codex',
    });

    const hub = Object.create(server.hub) as typeof server.hub;
    hub.onHostEvent = () => {};
    hub.onHostOnline = () => {};
    hub.onHostOffline = () => {};
    const broadcast = vi.fn();
    hub.broadcastToClients = broadcast;
    const taskSvc = new TaskService(db, hub);
    const sesSvc = new SessionService(db, hub);
    const ctxSvc = new ContextService(db, hub, taskSvc, sesSvc);
    const engine = new WorkflowEngine(db, hub, taskSvc, sesSvc, ctxSvc, new PushService(db));
    const options = { hostProcessRestarted: true, restartBoundary };

    let enterPause!: () => void;
    let releasePause!: () => void;
    const pausing = new Promise<void>(resolve => { enterPause = resolve; });
    const blocked = new Promise<void>(resolve => { releasePause = resolve; });
    const transact = db.transaction.bind(db);
    // Hold the first reconciliation before its transaction so the second still sees the running row.
    const transaction = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...args) => {
      enterPause();
      await blocked;
      return transact(...args);
    });
    const first = engine.reconcileRunningWorkflows(offlineHostId, options);
    try {
      await Promise.race([pausing, first]);
      expect(engine['reconcilingRunIds'].has(runId)).toBe(true);
      const second = engine.reconcileRunningWorkflows(offlineHostId, options);
      expect(await second).toEqual({ rehydrated: 0, pausedInterrupted: 0, advancedSettled: 0 });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(broadcast).not.toHaveBeenCalled();

      releasePause();
      expect(await first).toEqual({ rehydrated: 0, pausedInterrupted: 1, advancedSettled: 0 });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(broadcast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'task.updated', payload: expect.objectContaining({ taskId, workflowRunId: runId, workflowStatus: 'paused' }),
      }));
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
      const [step] = await db.select().from(stepRuns).where(eq(stepRuns.id, stepId));
      expect(run?.status).toBe('paused');
      expect(step).toMatchObject({ status: 'paused', verdict: 'INTERRUPTED' });
      expect(engine['reconcilingRunIds'].has(runId)).toBe(false);
    } finally {
      releasePause();
      await first.catch(() => {});
      transaction.mockRestore();
      sesSvc.stop();
    }
  });

  it('pauses running workflows when cc-host OS process restarts (processRestarted=true) even before SessionService marks sessions interrupted, and supports 1-click resume', async () => {
    const db = server.dbHandle.db;
    sessionBehavior = 'hang_for_cancel';

    const wfRes = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Host Process Restart Race Workflow',
        description: 'Must pause when WorkflowEngine reconciles ahead of SessionService on processRestarted=true',
        mode: 'main_dir',
      },
    });
    expect(wfRes.status).toBe(201);

    const activeStep = await waitFor(async () => {
      const rows = await db.select().from(stepRuns).where(eq(stepRuns.workflowRunId, wfRes.data.runId));
      return rows[0]?.sessionId ? rows[0] : null;
    });
    // Ensure session is still `running` in DB (simulating WorkflowEngine winning the onHostOnline race ahead of SessionService!)
    await db.update(sessions).set({ status: 'running', endedAt: null }).where(eq(sessions.id, activeStep.sessionId!));

    let capturedOnlineListener: ((hostId: string, meta?: { processRestarted?: boolean }) => void) | null = null;
    const hubProxy = Object.create(server.hub) as typeof server.hub;
    hubProxy.onHostEvent = () => {};
    hubProxy.onHostOnline = (fn) => {
      capturedOnlineListener = fn;
    };
    const taskSvc = new TaskService(db, hubProxy);
    const sesSvc = new SessionService(db, hubProxy);
    const ctxSvc = new ContextService(db, hubProxy, taskSvc, sesSvc);
    const pushSvc = new PushService(db);
    const isolatedWfEngine = new WorkflowEngine(db, hubProxy, taskSvc, sesSvc, ctxSvc, pushSvc);

    // 1. Same cc-host process transient reconnect (`processRestarted: false`) keeps live running workflow active
    expect(capturedOnlineListener).toBeTypeOf('function');
    const sameProcRec = await isolatedWfEngine.reconcileRunningWorkflows(onlineHostId, {
      hostProcessRestarted: false,
    });
    expect(sameProcRec.pausedInterrupted).toBe(0);
    expect(sameProcRec.rehydrated).toBeGreaterThanOrEqual(1);
    const [stillRunning] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wfRes.data.runId));
    expect(stillRunning?.status).toBe('running');

    // 2. Unrelated host process restart must NOT touch onlineHostId's running workflow
    const otherHostRec = await isolatedWfEngine.reconcileRunningWorkflows(offlineHostId, {
      hostProcessRestarted: true,
    });
    expect(otherHostRec.pausedInterrupted).toBe(0);
    const [stillRunningAfterOtherHost] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wfRes.data.runId));
    expect(stillRunningAfterOtherHost?.status).toBe('running');

    // 3. Target host process restart (`processRestarted: true`) via onHostOnline listener while sessions.status is still 'running'
    capturedOnlineListener!(onlineHostId, { processRestarted: true });
    const pausedAfterRestart = await waitFor(async () => {
      const [r] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wfRes.data.runId));
      return r?.status === 'paused' ? r : null;
    });
    expect(pausedAfterRestart.status).toBe('paused');
    const [pausedStep] = await db.select().from(stepRuns).where(eq(stepRuns.id, activeStep.id));
    const [pausedTask] = await db.select().from(tasks).where(eq(tasks.id, wfRes.data.taskId));
    expect(pausedStep?.status).toBe('paused');
    expect(pausedStep?.verdict).toBe('INTERRUPTED');
    expect(pausedTask?.status).toBe('review');

    // 4. End-to-end WS host.hello with lastSeq=0 after positive host.lastAckSeq pauses live workflow & supports 1-click resume
    sessionBehavior = 'normal';
    const resumeRes = await apiJson<{ ok: boolean; status: string }>(
      `/api/workflows/runs/${wfRes.data.runId}/resume`,
      { method: 'POST', body: {} },
    );
    expect(resumeRes.status).toBe(200);
    const completedAfterResume = await waitFor(async () => {
      const r = await apiJson<{ run: { status: string } }>(`/api/workflows/runs/${wfRes.data.runId}`);
      return r.data.run.status === 'completed' ? r.data.run : null;
    });
    expect(completedAfterResume.status).toBe('completed');

    sessionBehavior = 'hang_for_cancel';
    const liveWsWf = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: { projectId, title: 'Live WS host.hello Restart Workflow', description: 'Verify WS lastSeq=0', mode: 'main_dir' },
    });
    expect(liveWsWf.status).toBe(201);
    await waitFor(async () => {
      const rows = await db.select().from(stepRuns).where(eq(stepRuns.workflowRunId, liveWsWf.data.runId));
      return rows[0]?.sessionId ? rows[0] : null;
    });
    await reconnectHost();
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.hello', {
          hostId: onlineHostId,
          name: 'ONLINE-HOST',
          os: 'darwin',
          arch: 'arm64',
          version: '0.4.21',
          lastSeq: 0,
          capabilities: ['models.catalog', 'mcp.inject', 'channels.custom', 'session.release_lock'],
          clis: [
            { kind: 'claude', installed: true, version: '2.0.0' },
            { kind: 'codex', installed: true, version: '1.0.0' },
          ],
        }),
      ),
    );
    const livePaused = await waitFor(async () => {
      const r = await apiJson<{ run: { status: string }; steps: Array<{ status: string; verdict: string | null }> }>(
        `/api/workflows/runs/${liveWsWf.data.runId}`,
      );
      return r.data.run.status === 'paused' ? r.data : null;
    });
    expect(livePaused.run.status).toBe('paused');
    expect(livePaused.steps[0]?.status).toBe('paused');
    expect(livePaused.steps[0]?.verdict).toBe('INTERRUPTED');
    sessionBehavior = 'normal';
    const liveResume = await apiJson<{ ok: boolean }>(`/api/workflows/runs/${liveWsWf.data.runId}/resume`, {
      method: 'POST',
      body: {},
    });
    expect(liveResume.status).toBe(200);
    await waitFor(async () => {
      const r = await apiJson<{ run: { status: string } }>(`/api/workflows/runs/${liveWsWf.data.runId}`);
      return r.data.run.status === 'completed' ? r.data.run : null;
    });
    sesSvc.stop();
  });

  it('persists and resets per-step orchestration on built-in workflows via PUT/DELETE /api/workflows/:id/steps and honors pinnedExecutor over teamTemplateId', async () => {
    startedSessions.length = 0;
    sessionBehavior = 'normal';

    const saveRes = await apiJson<{
      id: string;
      isBuiltin: boolean;
      steps: Array<{
        name: string;
        harness: string;
        model: string;
        fallbacks?: unknown[];
        pinnedExecutor?: boolean;
      }>;
    }>('/api/workflows/wf_builtin_audit/steps', {
      method: 'PUT',
      body: {
        steps: [
          {
            name: '架构与实现审查',
            role: 'reviewer',
            harness: 'codex',
            channelId: null,
            model: 'gpt-5.3-codex',
            effort: 'medium',
            permissionLevel: 'read_only',
            promptTemplate: '自定义步骤1审查：{{task_goal}}',
            outputArtifact: 'plan.md',
            fallbacks: [],
          },
          {
            name: '边界与安全终审',
            role: 'orchestrator',
            harness: 'claude',
            channelId: null,
            model: 'sonnet',
            effort: 'medium',
            permissionLevel: 'read_only',
            promptTemplate: '自定义步骤2终审：{{plan}}',
            outputArtifact: 'review.md',
            fallbacks: [],
          },
        ],
      },
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.data.isBuiltin).toBe(true);
    expect(saveRes.data.steps[0]?.model).toBe('gpt-5.3-codex');
    expect(saveRes.data.steps[0]?.fallbacks).toEqual([]);
    expect(saveRes.data.steps[0]?.pinnedExecutor).toBe(true);

    // Run wf_builtin_audit WITH teamTemplateId (whose reviewer is claude/claude-opus-4-6) and WITHOUT stepsOverride:
    // pinnedExecutor=true must keep codex/gpt-5.3-codex authoritative instead of being overwritten by teamTemplateId!
    const runRes = await apiJson<{ runId: string; taskId: string }>('/api/workflows/wf_builtin_audit/run', {
      method: 'POST',
      body: {
        projectId,
        title: 'Pinned Builtin Step Run',
        description: 'Verify saved builtin steps override team role bindings',
        teamTemplateId: 'tpl_default_coding_team',
        mode: 'main_dir',
      },
    });
    expect(runRes.status).toBe(201);
    await waitFor(async () => {
      const r = await apiJson<{ run: { status: string } }>(`/api/workflows/runs/${runRes.data.runId}`);
      return r.data.run.status === 'completed' ? r.data.run : null;
    });
    const runSessions = startedSessions.filter((s) => s.taskId === runRes.data.taskId);
    expect(runSessions[0]?.harness).toBe('codex');
    expect(runSessions[0]?.model).toBe('gpt-5.3-codex');
    expect(runSessions[1]?.harness).toBe('claude');
    expect(runSessions[1]?.model).toBe('sonnet');

    // Reset wf_builtin_audit back to factory defaults
    const resetRes = await apiJson<{
      id: string;
      steps: Array<{ harness: string; model: string; pinnedExecutor?: boolean }>;
    }>('/api/workflows/wf_builtin_audit/steps', {
      method: 'DELETE',
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.data.steps[0]?.harness).toBe('claude');
    expect(resetRes.data.steps[0]?.pinnedExecutor).toBeUndefined();
  });

  it('auto-fails over SupervisorEngine wake to supervisor role fallback when prior supervisor session failed, and isolates externalThreadId across harnesses', async () => {
    const db = server.dbHandle.db;
    sessionBehavior = 'normal';
    startedSessions.length = 0;

    // Configure a custom team template where supervisor primary is droid/deprecated-model with codex/gpt-5.3-codex fallback
    const tplRes = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'sup-failover-team',
        name: '监督降级测试团队',
        description: '验证监督者主模型报错后自动降级且不跨引擎复用 externalThreadId',
        roles: [
          {
            role: 'orchestrator',
            label: '编排者',
            harness: 'codex',
            channelId: null,
            model: 'gpt-5.3-codex',
            effort: 'high',
            permissionLevel: 'auto_in_worktree',
            fallbacks: [],
          },
          {
            role: 'supervisor',
            label: '监督者',
            harness: 'droid',
            channelId: null,
            model: 'deepseek-v4.1-flash-1214',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [
              {
                harness: 'codex',
                channelId: null,
                model: 'gpt-5.3-codex',
                effort: 'high',
              },
            ],
          },
        ],
      },
    });
    expect(tplRes.status).toBe(201);

    const orchTaskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Supervisor Failover Root Task',
        description: 'Root orchestrator task',
        mode: 'main_dir',
        harness: 'codex',
        model: 'gpt-5.3-codex',
        teamTemplateId: tplRes.data.id,
        role: 'orchestrator',
      },
    });
    expect(orchTaskRes.status).toBe(201);

    // Seed a prior supervisor session on droid/deepseek-v4.1-flash-1214 that emitted an error event (then idle-released)
    await db.insert(sessions).values({
      id: 'ses_prev_sup_failed',
      taskId: orchTaskRes.data.id,
      hostId: onlineHostId,
      harness: 'droid',
      channelId: null,
      role: 'supervisor',
      model: 'deepseek-v4.1-flash-1214',
      effort: 'high',
      permissionLevel: 'read_only',
      status: 'released',
      externalThreadId: '0e456ec6-8cd9-4123-93d5-d64462e67e16',
    });
    await db.insert(hostEvents).values({
      id: 'hev_prev_sup_err',
      hostId: onlineHostId,
      seq: 901,
      taskId: orchTaskRes.data.id,
      sessionId: 'ses_prev_sup_failed',
      eventType: 'error',
      payloadJson: {
        message: '400 DeepSeek V4.1 Flash is deprecated and no longer available.',
      },
    });

    startedSessions.length = 0;
    const wakeRes = await apiJson<{
      ok: boolean;
      sessionId: string;
      harness: string;
      model: string;
    }>(`/api/tasks/${orchTaskRes.data.id}/supervisor/wake`, {
      method: 'POST',
      body: { reason: 'periodic' },
    });
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.data.harness).toBe('codex');
    expect(wakeRes.data.model).toBe('gpt-5.3-codex');

    const supStart = startedSessions.find((s) => s.sessionId === wakeRes.data.sessionId);
    expect(supStart).toBeTruthy();
    expect(supStart?.harness).toBe('codex');
    // Must NOT pass Droid's externalThreadId UUID into Codex!
    expect(supStart?.resumeThreadId).toBeUndefined();
  });

  it('isolates Antigravity and Factory Droid dual quota pools and honors expired resetAt in TeamService.resolveRoleExecutor across hosts', async () => {
    const db = server.dbHandle.db;
    const teamSvc = new TeamService(db);

    const tplRes = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'multi-pool-isolation-team',
        name: '双配额池隔离团队',
        description: '验证 Antigravity Gem/C·G 与 Droid Std/Core 池隔离及过期 resetAt 自愈',
        roles: [
          {
            role: 'orchestrator',
            label: '编排者',
            hostId: offlineHostId,
            harness: 'antigravity',
            channelId: null,
            model: 'gemini-4-neon',
            effort: 'high',
            permissionLevel: 'auto_in_worktree',
            fallbacks: [{ harness: 'codex', channelId: null, model: 'gpt-5.3-codex', effort: 'high' }],
          },
          {
            role: 'implementer',
            label: '实施者',
            harness: 'droid',
            channelId: null,
            model: 'deepseek-v4.1-flash-1214',
            effort: 'high',
            permissionLevel: 'auto_in_worktree',
            fallbacks: [{ harness: 'codex', channelId: null, model: 'gpt-5.3-codex', effort: 'high' }],
          },
          {
            role: 'reviewer',
            label: '审查者',
            harness: 'codex',
            channelId: null,
            model: 'gpt-5.3-codex',
            effort: 'high',
            permissionLevel: 'read_only',
            fallbacks: [{ harness: 'claude', channelId: null, model: 'opus', effort: 'high' }],
          },
        ],
      },
    });
    expect(tplRes.status).toBe(201);

    const [hostBefore] = await db.select().from(hosts).where(eq(hosts.id, onlineHostId)).limit(1);
    const prevClisJson = hostBefore?.clisJson ?? null;
    await db
      .update(hosts)
      .set({
        clisJson: [
          { kind: 'claude', installed: true, version: '2.1.0' },
          { kind: 'codex', installed: true, version: '0.171.0' },
          { kind: 'droid', installed: true, version: '1.42.0' },
          { kind: 'antigravity', installed: true, version: '1.6.4' },
        ],
      })
      .where(eq(hosts.id, onlineHostId));

    await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
    await db.insert(quotaStates).values([
      // Antigravity Claude/GPT pool exhausted, Gemini pool still healthy
      {
        id: 'quo_agy_cg_exh',
        hostId: onlineHostId,
        harness: 'antigravity',
        modelKey: 'claude-gpt-models',
        usedPercent: 100,
        status: 'exhausted',
        source: 'active_probe',
        resetAt: new Date(Date.now() + 3600_000),
      },
      {
        id: 'quo_agy_gem_ok',
        hostId: onlineHostId,
        harness: 'antigravity',
        modelKey: 'gemini-models',
        usedPercent: 25,
        status: 'normal',
        source: 'active_probe',
        resetAt: new Date(Date.now() + 3600_000),
      },
      // Droid Standard pool exhausted, Core pool (deepseek-v4.1-flash-1214) still healthy
      {
        id: 'quo_droid_std_exh',
        hostId: onlineHostId,
        harness: 'droid',
        modelKey: 'standard-models',
        usedPercent: 100,
        status: 'exhausted',
        source: 'active_probe',
        resetAt: new Date(Date.now() + 3600_000),
      },
      // Codex row marked exhausted, EXCEPT resetAt already passed 5 minutes ago -> recovered!
      {
        id: 'quo_codex_expired_exh',
        hostId: onlineHostId,
        harness: 'codex',
        modelKey: 'default',
        usedPercent: 100,
        status: 'exhausted',
        source: 'active_probe',
        resetAt: new Date(Date.now() - 5 * 60_000),
      },
    ]);

    try {
      // 1. Even though orchestrator role stored hostId=offlineHostId, resolving on onlineHostId runs portable antigravity/gemini-4-neon without being blocked by claude-gpt-models exhaustion
      const orchExec = await teamSvc.resolveRoleExecutor(onlineHostId, tplRes.data.id, 'orchestrator');
      expect(orchExec.harness).toBe('antigravity');
      expect(orchExec.usedFallback).toBe(false);
      expect(orchExec.via).toBe('role:orchestrator:primary');

      // 2. Droid core model deepseek-v4.1-flash-1214 is NOT blocked by standard-models exhaustion
      const implExec = await teamSvc.resolveRoleExecutor(onlineHostId, tplRes.data.id, 'implementer');
      expect(implExec.harness).toBe('droid');
      expect(implExec.usedFallback).toBe(false);
      expect(implExec.via).toBe('role:implementer:primary');

      // 3. Expired Codex resetAt is treated as recovered (does not unnecessarily fall back to claude)
      const revExec = await teamSvc.resolveRoleExecutor(onlineHostId, tplRes.data.id, 'reviewer');
      expect(revExec.harness).toBe('codex');
      expect(revExec.usedFallback).toBe(false);
      expect(revExec.via).toBe('role:reviewer:primary');
    } finally {
      await db.delete(quotaStates).where(eq(quotaStates.hostId, onlineHostId));
      await db.update(hosts).set({ clisJson: prevClisJson }).where(eq(hosts.id, onlineHostId));
    }
  });
});
