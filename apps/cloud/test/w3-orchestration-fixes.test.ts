import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { ContextService } from '../src/context/service.js';
import {
  approvals,
  hosts,
  projects,
  quotaStates,
  tasks,
  taskHandoffContracts,
  taskPlans,
  workflowRuns,
} from '../src/db/schema.js';
import { McpOrchestrationService, type McpOrchestrationDeps } from '../src/mcp/server.js';
import { PushService } from '../src/push/service.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { SessionHandoffAbortedError, SessionService } from '../src/sessions/service.js';
import { TaskService } from '../src/tasks/service.js';
import { WorkflowEngine } from '../src/workflows/engine.js';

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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('W3 Cloud orchestration fixes', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let projectId = '';
  let hostSeq = 1;

  const startedSessions: Array<{
    taskId: string;
    sessionId: string;
    harness: string;
    model: string;
    permissionLevel: string;
    initialPrompt: string;
    worktreePath: string;
  }> = [];
  const sentPrompts: Array<{ taskId: string; sessionId: string; prompt: string }> = [];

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
          { seq: hostSeq++, hostId, taskId, sessionId, eventType, ts: new Date().toISOString(), payload },
        ),
      ),
    );
  }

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
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T, setCookie: res.headers.get('set-cookie') };
  }

  async function callHostMcp<T = Record<string, unknown>>(
    toolName: string,
    args: Record<string, unknown>,
    ctx: { taskId?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${deviceToken}`,
    };
    if (ctx.taskId) headers['x-cc-task-id'] = ctx.taskId;
    const resp = await fetch(`${server.url}/api/mcp/host`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    });
    const json = (await resp.json()) as {
      result?: { structuredContent?: T };
      error?: { message?: string };
    };
    if (json.error) throw new Error(json.error.message || 'MCP error');
    return json.result!.structuredContent!;
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'w3-fixes-bootstrap',
      sessionSecret: 'w3-fixes-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'w3-fixes-bootstrap', username: 'owner', displayName: 'Owner' },
    });
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'w3-fixes-bootstrap',
        userId: startRes.data.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.data.totpSecret,
        totpCode: generateTotpCode(startRes.data.totpSecret),
      },
    });
    csrfToken = comp.data.csrfToken;
    sessionCookie = extractCookie(comp.setCookie, 'cc_session') || '';

    const pairCode = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'W3-HOST' },
    });
    const pairResp = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.data.code,
        name: 'W3-HOST',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.31',
        defaultCloneRoot: '/Users/dev/repos',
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
              name: 'W3-HOST',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.31',
              lastSeq: 0,
              capabilities: ['models.catalog', 'git.worktree.verify', 'git.worktree.push_deploy'],
              clis: [
                { kind: 'codex', installed: true, authenticated: true, version: '0.101.0' },
                { kind: 'claude', installed: true, authenticated: true, version: '2.1.0' },
                { kind: 'droid', installed: true, authenticated: true, version: '0.200.0' },
              ],
            }),
          ),
        );
      });
      hostWs!.once('error', reject);
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame<Record<string, unknown>>;
        const p = frame.payload ?? {};
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'models.poll') {
          const nowIso = new Date().toISOString();
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'models.report',
                {
                  hostId,
                  catalogs: [
                    {
                      harness: 'codex', installed: true, authenticated: true, source: 'live_rpc',
                      defaultModel: 'gpt-6.2-sol', defaultEffort: 'xhigh',
                      models: [{ id: 'gpt-6.2-sol', displayName: 'GPT', isDefault: true, defaultEffort: 'xhigh' }],
                      probedAt: nowIso,
                    },
                    {
                      harness: 'claude', installed: true, authenticated: true, source: 'live_rpc',
                      defaultModel: 'claude-opus-4-6', defaultEffort: 'high',
                      models: [{ id: 'claude-opus-4-6', displayName: 'Opus', isDefault: true, defaultEffort: 'high' }],
                      probedAt: nowIso,
                    },
                    {
                      harness: 'droid', installed: true, authenticated: true, source: 'live_rpc',
                      defaultModel: 'claude-opus-5-5', defaultEffort: 'high',
                      models: [{ id: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true, defaultEffort: 'high' }],
                      probedAt: nowIso,
                    },
                  ],
                },
                { id: frame.id },
              ),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const mode = String(p.mode ?? 'worktree');
          const repoPath = String(p.repoPath ?? '/Users/dev/repos/w3');
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: mode === 'main_dir' ? repoPath : `/Users/dev/wt/${String(p.taskId)}`,
                    branchName: mode === 'main_dir' ? 'main' : `agent/${String(p.taskId)}`,
                    baseBranch: String(p.baseBranch || 'main'),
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
              createWSFrame('git.response', { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.files') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: [] }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'git.write_handoff') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { path: `${String(p.worktreePath)}/.agents/task/handoff.md`, tempPath: '/tmp/handoff.md' } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'git.artifact.write' || frame.type === 'git.artifact.read') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { exists: false, content: '', size: 0, path: `${String(p.worktreePath ?? '/tmp')}/.agents/task/${String(p.relPath ?? '')}` } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.finish') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { cleaned: true, rootExists: true } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'git.worktree.verify') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { ok: true, exitCode: 0, output: '', timedOut: false } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'session.start') {
          const entry = {
            taskId: String(p.taskId),
            sessionId: String(p.sessionId),
            harness: String(p.harness),
            model: String(p.model ?? ''),
            permissionLevel: String(p.permissionLevel ?? ''),
            initialPrompt: String(p.initialPrompt ?? ''),
            worktreePath: String(p.worktreePath ?? ''),
          };
          startedSessions.push(entry);
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { sessionId: entry.sessionId, externalThreadId: `thr_${entry.sessionId}` } }, { id: frame.id }),
            ),
          );
          return;
        }
        if (frame.type === 'session.send') {
          sentPrompts.push({ taskId: String(p.taskId), sessionId: String(p.sessionId), prompt: String(p.prompt ?? '') });
          hostWs!.send(JSON.stringify(createWSFrame('session.response', { ok: true, data: { sent: true } }, { id: frame.id })));
          return;
        }
        if (frame.type === 'session.close') {
          hostWs!.send(JSON.stringify(createWSFrame('session.response', { ok: true, data: { released: true } }, { id: frame.id })));
          return;
        }
        if (frame.type === 'session.interrupt') {
          hostWs!.send(JSON.stringify(createWSFrame('session.response', { ok: true, data: { ok: true } }, { id: frame.id })));
          return;
        }
      });
    });

    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null));

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'W3', repoPath: '/Users/dev/repos/w3', defaultBranch: 'main' },
    });
    projectId = projRes.data.id;
  });

  afterAll(async () => {
    hostWs?.close();
    await server.close();
  });

  it('reorders only queued tasks per host in a transaction, dedupes ids, and leaves active tasks untouched', async () => {
    const db = server.dbHandle.db;
    const untouchedAt = new Date('2025-01-01T00:00:00.000Z');
    await db.insert(tasks).values([
      { id: 't-rq-a', projectId, hostId, title: 'A', status: 'queued', queueOrder: 1 },
      { id: 't-rq-b', projectId, hostId, title: 'B', status: 'queued', queueOrder: 2 },
      { id: 't-rq-c', projectId, hostId, title: 'C', status: 'queued', queueOrder: 3 },
      { id: 't-rq-run', projectId, hostId, title: 'Running', status: 'running', queueOrder: 2, updatedAt: untouchedAt },
    ]);
    const res = await apiJson<{ ok: boolean }>('/api/tasks/queue/reorder', {
      method: 'POST',
      body: { taskIds: ['t-rq-c', 't-rq-run', 't-rq-c'] },
    });
    expect(res.status).toBe(200);
    const rows = await db.select().from(tasks).where(eq(tasks.hostId, hostId));
    const byId = (id: string) => rows.find((r) => r.id === id)!;
    expect(byId('t-rq-c').queueOrder).toBe(1);
    expect(byId('t-rq-a').queueOrder).toBe(2);
    expect(byId('t-rq-b').queueOrder).toBe(3);
    expect(byId('t-rq-run').queueOrder).toBe(2);
    expect(byId('t-rq-run').updatedAt?.toISOString()).toBe(untouchedAt.toISOString());
    expect(new Set([byId('t-rq-c').queueOrder, byId('t-rq-a').queueOrder, byId('t-rq-b').queueOrder]).size).toBe(3);
  });

  it('uses the calling task team template for list_agents default and auto-creates reviewers from team reviewer binding + fallback chain', async () => {
    const db = server.dbHandle.db;
    const teamRes = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'w3-reviewer-team',
        name: 'W3 Reviewer Team',
        roles: [
          {
            role: 'reviewer', label: '审查者', harness: 'claude', model: 'claude-opus-4-6',
            effort: 'high', permissionLevel: 'read_only',
            fallbacks: [{ harness: 'droid', model: 'claude-opus-5-5', effort: 'high' }],
          },
        ],
      },
    });
    expect(teamRes.status).toBe(201);
    const teamId = teamRes.data.id;

    await db.insert(tasks).values({
      id: 't-w3-list-agents', projectId, hostId, title: 'Team task',
      harness: 'claude', model: 'claude-opus-4-6', teamTemplateId: teamId, status: 'running',
    });
    const agents = await callHostMcp<{ teamTemplate: { id: string; roles: Array<{ role: string }> } | null }>(
      'list_agents',
      {},
      { taskId: 't-w3-list-agents' },
    );
    expect(agents.teamTemplate?.id).toBe(teamId);
    expect(agents.teamTemplate?.roles[0]?.role).toBe('reviewer');
    const explicitMissing = await callHostMcp<{ teamTemplate: { id: string } | null }>(
      'list_agents',
      { teamTemplateId: 'missing-w3-template' },
      { taskId: 't-w3-list-agents' },
    );
    expect(explicitMissing.teamTemplate).toBeNull();

    const sourceRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId, title: 'Source for team reviewer', description: 'Build', harness: 'codex',
        model: 'gpt-6.2-sol', teamTemplateId: teamId, autoStart: false,
      },
    });
    expect(sourceRes.status).toBe(201);
    const sourceId = sourceRes.data.id;
    await callHostMcp(
      'request_task_acceptance',
      { sourceTaskId: sourceId, reviewerTaskId: 'auto', triggerMode: 'immediate', summary: 'review' },
      { taskId: sourceId },
    );
    const reviewer = await waitFor(async () => {
      const rows = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.hostId, hostId), eq(tasks.source, 'auto_reviewer')));
      return rows.find((r) => r.sourceRefJson && (r.sourceRefJson as Record<string, unknown>).autoReviewerForTaskId === sourceId) ?? null;
    });
    expect(reviewer.teamTemplateId).toBe(teamId);
    expect(reviewer.harness).toBe('claude');
    expect(reviewer.permissionLevel).toBe('read_only');

    // Exhaust claude -> reviewer fallback chain in the team template must take effect.
    await db.insert(quotaStates).values({
      id: 'quo_w3_claude_exhausted', hostId, harness: 'claude', modelKey: 'claude-account',
      usedPercent: 100, status: 'exhausted', source: 'cli_rpc', detailJson: {},
    });
    const source2 = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId, title: 'Source for fallback reviewer', description: 'Build', harness: 'codex',
        model: 'gpt-6.2-sol', teamTemplateId: teamId, autoStart: false,
      },
    });
    await callHostMcp(
      'request_task_acceptance',
      { sourceTaskId: source2.data.id, reviewerTaskId: 'auto', triggerMode: 'immediate', summary: 'review' },
      { taskId: source2.data.id },
    );
    const fallbackReviewer = await waitFor(async () => {
      const rows = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.hostId, hostId), eq(tasks.source, 'auto_reviewer')));
      return rows.find((r) => r.sourceRefJson && (r.sourceRefJson as Record<string, unknown>).autoReviewerForTaskId === source2.data.id) ?? null;
    });
    expect(fallbackReviewer.harness).toBe('droid');
    expect(fallbackReviewer.model).toBe('claude-opus-5-5');
    expect(fallbackReviewer.teamTemplateId).toBe(teamId);
    await db.delete(quotaStates).where(eq(quotaStates.id, 'quo_w3_claude_exhausted'));
  });

  it('queues an acceptance request until a single-slot queued reviewer workspace is ready and delivers it as the initial prompt', async () => {
    const db = server.dbHandle.db;
    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'W3 single', repoPath: '/Users/dev/repos/w3-single', defaultBranch: 'main' },
    });
    const p2 = projRes.data.id;
    await apiJson(`/api/projects/${p2}`, { method: 'PATCH', body: { maxConcurrentTasks: 1 } });

    const sourceRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: p2, title: 'Single slot source', description: 'Implement feature',
        harness: 'codex', model: 'gpt-6.2-sol',
      },
    });
    expect(sourceRes.status).toBe(201);
    const sourceId = sourceRes.data.id;
    const sourceSession = await waitFor(async () => startedSessions.find((s) => s.taskId === sourceId));
    await callHostMcp(
      'request_task_acceptance',
      { sourceTaskId: sourceId, reviewerTaskId: 'auto', triggerMode: 'on_turn_settle', summary: 'review single slot' },
      { taskId: sourceId },
    );
    const reviewer = await waitFor(async () => {
      const rows = await db.select().from(tasks).where(and(eq(tasks.hostId, hostId), eq(tasks.source, 'auto_reviewer')));
      return rows.find((r) => r.sourceRefJson && (r.sourceRefJson as Record<string, unknown>).autoReviewerForTaskId === sourceId) ?? null;
    });
    expect(reviewer.status).toBe('queued');

    emitHostEvent(sourceId, sourceSession.sessionId, 'status', { status: 'idle' });
    const reviewerSession = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === reviewer.id) ?? null,
    );
    expect(reviewerSession.initialPrompt).toContain('[ACCEPTANCE_REQUEST');
    const contractRows = await db.select().from(taskHandoffContracts).where(eq(taskHandoffContracts.sourceTaskId, sourceId));
    expect(contractRows[0]?.status).toBe('in_review');
  });

  it('returns 200 for a committed approval decision even when audit writes fail, and records the audit failure', async () => {
    const db = server.dbHandle.db;
    await db.insert(tasks).values({
      id: 't-w3-approval', projectId, hostId, title: 'Approval audit failure', status: 'waiting_approval',
    });
    await db.insert(approvals).values({
      id: 'apr_w3_audit', taskId: 't-w3-approval', sessionId: 'ses_mcp_fake', hostId,
      harness: 'codex', rpcRequestId: 'mcp_w3_audit', category: 'tool_permission',
      title: 'W3 audit failure test', status: 'pending',
    });
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    await db.execute(sql`ALTER TABLE audit_logs RENAME TO audit_logs_bak_w3`);
    let res: { status: number; data: { ok?: boolean; status?: string; error?: string } };
    try {
      res = await apiJson('/api/approvals/apr_w3_audit/decide', {
        method: 'POST',
        body: { decision: 'allow_once' },
      });
    } finally {
      await db.execute(sql`ALTER TABLE audit_logs_bak_w3 RENAME TO audit_logs`);
      spy.mockRestore();
    }
    expect(res!.status).toBe(200);
    expect(res!.data.ok).toBe(true);
    expect(res!.data.status).toBe('allowed');
    expect(errors.length).toBeGreaterThan(0);
  });

  it('retains failed isolated worktree tasks with a traceable cleanup record when the host is offline', async () => {
    const db = server.dbHandle.db;
    await db.insert(hosts).values({
      id: 'hst_w3_offline', name: 'OFFLINE-W3', os: 'darwin', arch: 'arm64',
      version: '0.4.31', tokenHash: 'hash_offline_w3',
    });
    await db.insert(projects).values({
      id: 'prj_w3_offline', hostId: 'hst_w3_offline', name: 'offline', repoPath: '/tmp/w3-repo',
    });
    await db.insert(tasks).values({
      id: 't-w3-rollback', projectId: 'prj_w3_offline', hostId: 'hst_w3_offline',
      title: 'Failed child', status: 'review', mode: 'worktree',
      worktreePath: '/tmp/w3-repo/.cc-worktrees/child', branchName: 'agent/t-w3-rollback',
    });
    const svc = new TaskService(db, server.hub);
    const result = await svc.rollbackRejectedSubtask('t-w3-rollback', { reason: 'startup_failed' });
    expect(result).toMatchObject({ deleted: false, retained: true });
    const [row] = await db.select().from(tasks).where(eq(tasks.id, 't-w3-rollback'));
    expect(row).toBeTruthy();
    expect(row!.status).toBe('failed');
    expect(row!.worktreePath).toBe('/tmp/w3-repo/.cc-worktrees/child');
    expect(row!.branchName).toBe('agent/t-w3-rollback');
    expect((row!.sourceRefJson as Record<string, unknown>).worktreeRollback).toMatchObject({
      worktreePath: '/tmp/w3-repo/.cc-worktrees/child',
      branchName: 'agent/t-w3-rollback',
      hostState: 'unknown',
    });
  });

  it('confirms subtask settle dedupe keys only after persistence succeeds, allows replay after DB failure, and bounds key history', async () => {
    const db = server.dbHandle.db;
    const initialSteps = [{
      stepNo: 1,
      title: 'Child step',
      role: 'worker',
      goal: 'work',
      dependsOn: [],
      subtaskId: 't-w3-settle-child',
      status: 'dispatched',
    }];
    await db.insert(tasks).values([
      { id: 't-w3-settle-parent', projectId, hostId, title: 'Settle parent', status: 'running' },
      { id: 't-w3-settle-child', projectId, hostId, title: 'Settle child', status: 'running', parentTaskId: 't-w3-settle-parent' },
    ]);
    await db.insert(taskPlans).values({
      id: 'plan-w3-settle',
      taskId: 't-w3-settle-parent',
      status: 'approved',
      stepsJson: initialSteps,
    });

    let failNextPlanUpdate = false;
    let selectCalls = 0;
    const wrapDbLike = <T extends object>(source: T): T =>
      new Proxy(source, {
        get(target, prop) {
          if (prop === 'update') {
            return (table: unknown) => {
              if (table === taskPlans && failNextPlanUpdate) {
                failNextPlanUpdate = false;
                throw new Error('simulated settle persistence failure');
              }
              return (target as { update: (t: unknown) => unknown }).update(table);
            };
          }
          if (prop === 'select') {
            return (...args: unknown[]) => {
              selectCalls += 1;
              return (target as { select: (...a: unknown[]) => unknown }).select(...args);
            };
          }
          if (prop === 'transaction') {
            return (cb: (tx: object) => Promise<unknown>) =>
              (target as { transaction: (fn: (tx: object) => Promise<unknown>) => Promise<unknown> }).transaction(
                (tx) => cb(wrapDbLike(tx)),
              );
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    const wrappedDb = wrapDbLike(db);

    type SettleInfo = { hostId: string; taskId: string; sessionId?: string; status: 'idle' | 'failed' };
    const settleCallbacks: Array<(info: SettleInfo) => Promise<void>> = [];
    const deps = {
      db: wrappedDb,
      hub: { setMcpCallHandler: vi.fn() },
      sessionService: {
        onTaskTurnSettled: (cb: (info: SettleInfo) => Promise<void>) => {
          settleCallbacks.push(cb);
        },
      },
    } as unknown as McpOrchestrationDeps;
    new McpOrchestrationService(deps);
    const onSettled = settleCallbacks[0]!;
    const info: SettleInfo = { hostId, taskId: 't-w3-settle-child', sessionId: 'ses-w3-child', status: 'idle' };

    // 1. Persistence failure must not poison the dedupe key: replay is allowed and completes the step.
    failNextPlanUpdate = true;
    await expect(onSettled(info)).rejects.toThrow('simulated settle persistence failure');
    const [afterFailure] = await db.select().from(taskPlans).where(eq(taskPlans.id, 'plan-w3-settle'));
    expect((afterFailure!.stepsJson as Array<{ status?: string }>)[0]?.status).toBe('dispatched');

    await onSettled(info);
    const [afterReplay] = await db.select().from(taskPlans).where(eq(taskPlans.id, 'plan-w3-settle'));
    expect((afterReplay!.stepsJson as Array<{ status?: string }>)[0]?.status).toBe('completed');

    // 2. Once confirmed, an identical settle event is deduped without touching persisted steps.
    await db.update(taskPlans).set({ stepsJson: initialSteps }).where(eq(taskPlans.id, 'plan-w3-settle'));
    await onSettled(info);
    const [afterDuplicate] = await db.select().from(taskPlans).where(eq(taskPlans.id, 'plan-w3-settle'));
    expect((afterDuplicate!.stepsJson as Array<{ status?: string }>)[0]?.status).toBe('dispatched');

    // 3. Bounded history: 512 newer keys evict the oldest key so it can be processed again.
    const evictInfo: SettleInfo = { hostId, taskId: 't-w3-settle-evict', sessionId: 'ses-w3-evict', status: 'idle' };
    await onSettled(evictInfo);
    const selectsAfterSeed = selectCalls;
    await onSettled(evictInfo);
    expect(selectCalls).toBe(selectsAfterSeed);
    for (let i = 0; i < 512; i += 1) {
      await onSettled({ hostId, taskId: `t-w3-settle-flood-${i}`, sessionId: 'ses-w3-flood', status: 'idle' });
    }
    await onSettled(evictInfo);
    expect(selectCalls).toBeGreaterThan(selectsAfterSeed);
  });

  it('serializes quota auto-switch with run cancellation and refuses to start a new session after cancel commits', async () => {
    const db = server.dbHandle.db;
    await db.insert(tasks).values({
      id: 't-w3-autoswitch', projectId, hostId, title: 'AutoSwitch cancel',
      status: 'running', mode: 'main_dir', worktreePath: '/Users/dev/repos/w3',
      harness: 'claude', model: 'claude-opus-4-6', autoSwitchEnabled: true, teamTemplateId: null,
    });
    await db.insert(workflowRuns).values({
      id: 'run-w3-autoswitch', workflowId: 'wf_builtin_audit', taskId: 't-w3-autoswitch',
      status: 'running', currentStepIndex: 0, autoSwitchEnabled: true,
    });

    const taskSvc = new TaskService(db, server.hub);
    const sesSvc = new SessionService(db, server.hub);
    const ctxSvc = new ContextService(db, server.hub, taskSvc, sesSvc);
    const pushSvc = new PushService(db);
    const engine = new WorkflowEngine(db, server.hub, taskSvc, sesSvc, ctxSvc, pushSvc);

    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    let switchEntered!: () => void;
    const entered = new Promise<void>((resolve) => { switchEntered = resolve; });
    const switchSpy = vi.fn(async (_task: unknown, _ts: unknown, opts: { shouldAbortSessionStart?: () => Promise<boolean> }) => {
      switchEntered();
      await switchGate;
      if (await opts.shouldAbortSessionStart?.()) {
        throw new SessionHandoffAbortedError();
      }
      throw new Error('should have aborted before starting a new session');
    });
    sesSvc.getLatestSession = vi.fn(async () => ({
      id: 'ses_w3_autoswitch', taskId: 't-w3-autoswitch', status: 'running', startedAt: new Date(),
    })) as unknown as typeof sesSvc.getLatestSession;
    sesSvc.evaluateTaskSwitchPreflight = vi.fn(async () => ({
      status: 'ok', warnings: [], autoBridgeMcps: [], autoBridgeSkills: [],
    })) as unknown as typeof sesSvc.evaluateTaskSwitchPreflight;
    sesSvc.switchExecutor = switchSpy as unknown as typeof sesSvc.switchExecutor;
    sesSvc.interruptTask = vi.fn(async () => {}) as unknown as typeof sesSvc.interruptTask;
    (engine as unknown as { collectFallbackCandidates: () => Promise<unknown[]> }).collectFallbackCandidates = async () => [
      { harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high', via: 'fallback_chain:w3' },
    ];

    const autoPromise = (engine as unknown as {
      maybeAutoSwitch: (taskId: string, failedSessionId?: string, runId?: string) => Promise<boolean>;
    }).maybeAutoSwitch('t-w3-autoswitch', 'ses_w3_autoswitch', 'run-w3-autoswitch');
    await entered;
    const cancelPromise = engine.cancelWorkflowRun('run-w3-autoswitch', { actor: 'test-user' });
    await waitFor(async () => {
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'run-w3-autoswitch'));
      return run?.status === 'cancelled' ? true : null;
    }, 1_000);
    releaseSwitch();
    const [switched, cancelled] = await Promise.all([autoPromise, cancelPromise]);
    expect(switched).toBe(true);
    expect(cancelled.status).toBe('cancelled');
    expect(switchSpy).toHaveBeenCalledTimes(1);
    const [runRow] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'run-w3-autoswitch'));
    expect(runRow?.status).toBe('cancelled');
    expect(runRow?.endedAt).toBeTruthy();
    const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 't-w3-autoswitch'));
    expect(taskRow?.status).toBe('review');
  });
});
