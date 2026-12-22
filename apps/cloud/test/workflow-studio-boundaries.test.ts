import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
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
  let sessionCookie = '';
  let csrfToken = '';
  let onlineHostId = '';
  let offlineHostId = '';
  let projectId = '';
  let offlineProjectId = '';

  let sessionBehavior: 'normal' | 'always_needs_changes' | 'fail_step' | 'hang_for_cancel' = 'normal';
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
                : 'Completed step.';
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
              hostId: onlineHostId,
              name: 'ONLINE-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.21',
              capabilities: ['models.catalog', 'mcp.inject', 'channels.custom', 'session.release_lock'],
              clis: [
                { kind: 'claude', installed: true, version: '2.0.0' },
                { kind: 'codex', installed: true, version: '1.0.0' },
              ],
            }),
          ),
        );
        resolve();
      });
      hostWs!.once('error', reject);
    });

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

    const p2 = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId: offlineHostId, name: 'offline-app', repoPath: 'E:/repos/offline-app', defaultBranch: 'main' },
    });
    offlineProjectId = p2.data.id;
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
        steps: Array<{ stepName: string; harness: string; model: string; verdict: string | null }>;
      }>(`/api/workflows/runs/${runRes.data.runId}`);
      return r.data.run.status === 'completed' ? r.data : null;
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
});
