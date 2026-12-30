import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpOrchestrationService } from '../src/mcp/server.js';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { tasks, teamTemplates } from '../src/db/schema.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { formatPromptWithChips } from '../src/sessions/service.js';
import { DEFAULT_CODING_TEAM_ID, TeamService } from '../src/teams/routes.js';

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
  let failNextSessionRpcError: string | null = null;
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
              lastSeq: 0,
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
                    cleaned: true,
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
          if (failNextSessionRpcError) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: false, error: failNextSessionRpcError },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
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
          if (failNextSessionRpcError) {
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: false, error: failNextSessionRpcError },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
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

  it('rejects missing team references in role resolution and task creation, including explicit executors', async () => {
    const teams = new TeamService(server.dbHandle.db);
    const missing = 'missing-custom-team';
    for (const defaultRef of [undefined, null, '', '   ']) {
      expect((await teams.getTemplate(defaultRef))?.id).toBe(DEFAULT_CODING_TEAM_ID);
    }
    expect(await teams.getTemplate(missing)).toBeNull();
    expect((await teams.getTemplate(DEFAULT_CODING_TEAM_ID))?.id).toBe(DEFAULT_CODING_TEAM_ID);
    expect(await teams.resolveRoleExecutor(hostId, null, 'reviewer')).toMatchObject({
      harness: 'claude',
      model: 'claude-opus-4-6',
      permissionLevel: 'read_only',
    });
    await expect(teams.resolveRoleExecutor(hostId, missing, 'reviewer')).rejects.toThrow('TEAM_TEMPLATE_NOT_FOUND');
    const agents = await callHostMcp<{ teamTemplate: { id: string } | null }>('list_agents', {});
    expect(agents.teamTemplate?.id).toBe(DEFAULT_CODING_TEAM_ID);
    const missingAgents = await callHostMcp<{ teamTemplate: { id: string } | null }>('list_agents', {
      teamTemplateId: missing,
    });
    expect(missingAgents.teamTemplate).toBeNull();
    expect((await apiJson(`/api/team-templates/${DEFAULT_CODING_TEAM_ID}`, { method: 'DELETE' })).status).toBe(400);
    expect((await teams.getTemplate(DEFAULT_CODING_TEAM_ID))?.id).toBe(DEFAULT_CODING_TEAM_ID);
    expect((await apiJson('/api/team-templates/tpl_missing_404', { method: 'DELETE' })).status).toBe(404);

    for (const executor of [{}, { harness: 'codex', model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-sol' }]) {
      const result = await apiJson<{ error: string }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title: 'Missing team', teamTemplateId: missing, ...executor },
      });
      expect(result.status).toBe(400);
      expect(result.data.error).toContain('TEAM_TEMPLATE_NOT_FOUND');
    }
    await expect(callHostMcp('create_task', {
      projectId,
      title: 'Missing team via MCP',
      teamTemplateId: missing,
    })).rejects.toThrow('TEAM_TEMPLATE_NOT_FOUND');

    const plain = await apiJson<{ id: string; teamTemplateId: string | null; harness: string; role: string | null }>(
      '/api/tasks',
      { method: 'POST', body: { projectId, title: 'Plain session', autoStart: false } },
    );
    expect(plain.status).toBe(201);
    expect(plain.data).toMatchObject({ teamTemplateId: null, harness: 'codex', role: null });
    await server.dbHandle.db
      .update(tasks)
      .set({ status: 'completed', lifecycleState: 'settled' })
      .where(eq(tasks.id, plain.data.id));

    const unused = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'team-unused-delete',
        name: '未使用团队',
        roles: [{ role: 'implementer', label: 'Impl', harness: 'codex', model: 'gpt-6.2-sol' }],
      },
    });
    expect(unused.status).toBe(201);
    expect((await apiJson(`/api/team-templates/${unused.data.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await teams.getTemplate(unused.data.id)).toBeNull();
    expect((await apiJson(`/api/team-templates/${unused.data.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('serializes competing team edits, returns the winning snapshot and keeps legacy PUT compatible', async () => {
    const created = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug: 'team-version-check',
        name: '版本校验',
        roles: [{ role: 'reviewer', label: 'Review', harness: 'codex', model: 'gpt-6.2-sol' }],
      },
    });
    expect(created.status).toBe(201);
    const path = `/api/team-templates/${created.data.id}`;
    const base = new Date(Date.now() + 60_000);
    await server.dbHandle.db.update(teamTemplates).set({ updatedAt: base }).where(eq(teamTemplates.id, created.data.id));
    const put = (body: unknown) => apiJson<{ updatedAt: string; name: string }>(path, { method: 'PUT', body });
    const results = await Promise.all(['甲', '乙'].map((name) => put({ name, expectedUpdatedAt: base.toISOString() })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.data;
    expect(Date.parse(winner.updatedAt)).toBe(base.getTime() + 1);
    expect(results.find((r) => r.status === 409)!.data).toEqual({
      error: 'TEAM_TEMPLATE_VERSION_CONFLICT',
      latest: winner,
    });
    const legacy = await put({ description: '旧客户端' });
    expect(legacy.status).toBe(200);
    expect(legacy.data).toMatchObject({ name: winner.name, description: '旧客户端', roles: [{ role: 'reviewer' }] });
    expect(Date.parse(legacy.data.updatedAt)).toBeGreaterThan(Date.parse(winner.updatedAt));
    expect((await apiJson(path, { method: 'DELETE' })).status).toBe(200);
    expect((await put({ expectedUpdatedAt: legacy.data.updatedAt, name: '已删除' })).status).toBe(404);
  });

  it('guards live template references, archives history and requires explicit recovery for stale parents', async () => {
    const db = server.dbHandle.db;
    const slug = 'team-reference-check';
    const name = '团队 🧩';
    const created = await apiJson<{ id: string }>('/api/team-templates', {
      method: 'POST',
      body: {
        slug,
        name,
        roles: [{ role: 'reviewer', label: 'Review', harness: 'codex', model: 'gpt-6.2-sol' }],
      },
    });
    expect(created.status).toBe(201);
    const { id } = created.data;
    const parent = await apiJson<{ id: string; teamTemplateId: string; harness: string; model: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: 'Team parent', role: 'reviewer', teamTemplateId: ` ${slug} `, autoStart: false },
    });
    expect(parent.status).toBe(201);
    expect(parent.data).toMatchObject({ teamTemplateId: id, harness: 'codex', model: 'gpt-6.2-sol' });

    const explicitParent = await apiJson<{ id: string; teamTemplateId: string; harness: string; model: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Explicit executor team parent',
        role: 'reviewer',
        teamTemplateId: ` ${slug} `,
        harness: 'claude',
        model: 'claude-opus-4-6',
        autoStart: false,
      },
    });
    expect(explicitParent.status).toBe(201);
    expect(explicitParent.data).toMatchObject({
      teamTemplateId: id,
      harness: 'claude',
      model: 'claude-opus-4-6',
    });

    const base = { projectId, hostId, title: 'Legacy reference', teamTemplateId: slug };
    await db.insert(tasks).values([
      { ...base, id: 't-live-slug', status: 'failed', teamTemplateId: ` ${slug} `, sourceRefJson: { retained: 'slug' } },
      { ...base, id: 't-live-id', teamTemplateId: ` \t${id}\u3000 `, sourceRefJson: { retained: 'id' } },
      { ...base, id: 't-completed', status: 'completed', sourceRefJson: { retained: '原始来源' } },
      { ...base, id: 't-cancelled', status: 'cancelled', teamTemplateId: id },
      { ...base, id: 't-archived', archivedAt: new Date() },
      { ...base, id: 't-stale', teamTemplateId: 'tpl_deleted', originalHarness: 'claude' },
    ]);
    const validChild = await callHostMcp<{ subtaskId: string }>('dispatch', {
      parentTaskId: 't-live-slug',
      role: 'reviewer',
      title: 'Valid review',
      goal: 'Review the changes',
    });
    const [storedValidChild] = await db.select().from(tasks).where(eq(tasks.id, validChild.subtaskId));
    expect(storedValidChild).toMatchObject({
      parentTaskId: 't-live-slug',
      teamTemplateId: id,
      harness: 'codex',
      model: 'gpt-6.2-sol',
    });

    const remove = () => apiJson<{ error: string; activeTaskCount: number; activeTaskIds: string[] }>(
      `/api/team-templates/${id}`, { method: 'DELETE' },
    );
    const blocked = await remove();
    expect(blocked.status).toBe(409);
    expect(blocked.data).toMatchObject({ error: 'TEAM_TEMPLATE_IN_USE', activeTaskCount: 5 });
    expect(blocked.data.activeTaskIds.sort()).toEqual([
      parent.data.id,
      explicitParent.data.id,
      validChild.subtaskId,
      't-live-slug',
      't-live-id',
    ].sort());
    expect((await new TeamService(db).getTemplate(id))?.id).toBe(id);
    const listed = await apiJson<{ items: Array<{ id: string }> }>('/api/team-templates');
    expect(listed.data.items.some((tpl) => tpl.id === id)).toBe(true);
    const [untouched] = await db.select().from(tasks).where(eq(tasks.id, 't-completed'));
    expect(untouched.teamTemplateId).toBe(slug);
    expect(untouched.sourceRefJson).toEqual({ retained: '原始来源' });

    await db.update(tasks).set({ lifecycleState: 'settled' }).where(inArray(tasks.id, blocked.data.activeTaskIds));
    expect((await remove()).status).toBe(200);
    expect(await new TeamService(db).getTemplate(id)).toBeNull();
    expect((await remove()).status).toBe(404);
    const history = await db.select().from(tasks).where(inArray(tasks.id, [
      parent.data.id, explicitParent.data.id, validChild.subtaskId,
      't-live-slug', 't-live-id', 't-completed', 't-cancelled', 't-archived',
    ]));
    expect(history).toHaveLength(8);
    for (const task of history) {
      expect(task.teamTemplateId).toBeNull();
      expect(task.sourceRefJson.archivedTeamTemplate).toEqual({ id, slug, name });
    }
    expect(history.find((task) => task.id === 't-completed')?.sourceRefJson.retained).toBe('原始来源');
    expect(history.find((task) => task.id === 't-live-slug')?.sourceRefJson.retained).toBe('slug');
    expect(history.find((task) => task.id === 't-live-id')?.sourceRefJson.retained).toBe('id');
    const [stale] = await db.select().from(tasks).where(eq(tasks.id, 't-stale'));
    expect(stale).toMatchObject({ teamTemplateId: 'tpl_deleted', originalHarness: 'claude' });
    expect(stale.sourceRefJson.archivedTeamTemplate).toBeUndefined();

    for (const parentTaskId of [parent.data.id, 't-stale']) {
      const args = { parentTaskId, role: 'reviewer', title: 'Review', goal: 'Review the changes' };
      await expect(callHostMcp('dispatch', args)).rejects.toThrow('TEAM_TEMPLATE_NOT_FOUND');
      const child = await callHostMcp<{ subtaskId: string }>('dispatch', {
        ...args, harness: 'codex', model: 'gpt-6.2-sol',
      });
      const [stored] = await db.select().from(tasks).where(eq(tasks.id, child.subtaskId));
      expect(stored).toMatchObject({
        parentTaskId,
        teamTemplateId: null,
        harness: 'codex',
        model: 'gpt-6.2-sol',
        permissionLevel: 'read_only',
      });
    }

    const modelOnlyChild = await callHostMcp<{ subtaskId: string }>('dispatch', {
      parentTaskId: parent.data.id,
      role: 'reviewer',
      title: 'Review via explicit model',
      goal: 'Review the changes',
      model: 'claude-opus-4-6',
    });
    const [storedModelOnly] = await db.select().from(tasks).where(eq(tasks.id, modelOnlyChild.subtaskId));
    expect(storedModelOnly).toMatchObject({
      parentTaskId: parent.data.id,
      teamTemplateId: null,
      harness: 'claude',
      model: 'claude-opus-4-6',
      permissionLevel: 'read_only',
    });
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
          ...(round === 1 ? { maxRounds: 5, disposalPolicy: 'require_human_approval' } : {}),
          triggerMode: 'immediate',
        },
        { taskId: srcId },
      );
      const overview = await apiJson<{ asSource: Array<{ currentRound: number; maxRounds: number; disposalPolicy: string }> }>(
        `/api/tasks/${srcId}/handoff-contracts`,
      );
      expect(overview.data.asSource).toHaveLength(1);
      expect(overview.data.asSource[0]).toMatchObject({ currentRound: round, maxRounds: 5, disposalPolicy: 'require_human_approval' });
      if (round === 1) {
        await expect(callHostMcp('request_task_acceptance', { reviewerTaskId: revId }, { taskId: srcId }))
          .rejects.toThrow(/already in progress|in progress|contract changed/);
      }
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
        for (const reviewerTaskId of [revId, 'auto']) {
          await expect(callHostMcp('request_task_acceptance', { reviewerTaskId }, { taskId: srcId }))
            .rejects.toThrow(/human approval/);
        }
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
  it('keeps delivery failures retryable without charging a round or relaxing policy', async () => {
    const makeTask = async (title: string) => (await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST', body: { projectId, title, description: title, harness: 'codex', model: 'gpt-5.4' },
    })).data.id;
    const srcId = await makeTask('retry source');
    const revId = await makeTask('retry reviewer');
    const url = '/api/tasks/' + srcId + '/handoff-contracts';
    const send = vi.spyOn(McpOrchestrationService.prototype, 'sendPeerSessionMessage')
      .mockRejectedValueOnce(new Error('Host send failed'));
    try {
      await expect(callHostMcp('request_task_acceptance', {
        reviewerTaskId: revId, maxRounds: 2, disposalPolicy: 'require_human_approval',
      }, { taskId: srcId })).rejects.toThrow(/Host send failed/);
      const read = () => apiJson<{ asSource: Array<{ id: string; status: string; currentRound: number }> }>(url);
      const original = (await read()).data.asSource[0]!;
      expect(original).toMatchObject({ status: 'delivery_failed', currentRound: 0, deliveryError: 'Host send failed' });
      for (const patch of [{ disposalPolicy: 'merge_push_deploy' }, { maxRounds: 5 }, { deployCommand: 'override' }]) {
        await expect(callHostMcp('request_task_acceptance', patch, { taskId: srcId })).rejects.toThrow(/Cannot/);
      }
      const retried = await apiJson<{ contract: Record<string, unknown> }>(url, {
        method: 'POST', body: { triggerMode: 'immediate', summary: 'retry' },
      });
      expect(retried.status).toBe(201);
      expect(retried.data.contract).toMatchObject({
        id: original.id, status: 'in_review', currentRound: 1, maxRounds: 2, disposalPolicy: 'require_human_approval',
      });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      send.mockRestore();
    }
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

  it('closes the ask_human & escalated-acceptance human-gate loop across turn settle, queued items, transient failure rollback, direct reply, and contract re-arm/abort', async () => {
    const taskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: 'ask_human 人工确认闭环测试', description: '迁移前向用户确认', harness: 'codex', model: 'gpt-6.2-sol' },
    });
    const taskId = taskRes.data.id;
    const ses = await waitFor(async () => startedSessions.find((s) => s.taskId === taskId));

    const qRes = await apiJson<{ queued: boolean; item: { id: string } }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '确认完成后顺便输出迁移行数统计', dispatchMode: 'queue' },
    });
    expect(qRes.status).toBe(202);

    const ask1 = await callHostMcp<{ approvalId: string; status: string }>(
      'ask_human',
      { question: '是否允许删除废弃的 legacy_v1 临时表？' },
      { taskId, sessionId: ses.sessionId },
    );
    expect(ask1.status).toBe('pending');

    // 1. Turn `status: idle` preserves `waiting_approval` and holds queued follow-up
    const sentBeforeIdle = sentPrompts.filter((p) => p.taskId === taskId).length;
    emitHostEvent(taskId, ses.sessionId, 'status', { status: 'idle' });
    await new Promise((r) => setTimeout(r, 120));
    const afterIdle = await apiJson<{ task: { status: string }; approvals: Array<{ id: string; status: string }> }>(`/api/tasks/${taskId}`);
    expect(afterIdle.data.task.status).toBe('waiting_approval');
    expect(sentPrompts.filter((p) => p.taskId === taskId).length).toBe(sentBeforeIdle);
    const queueWhileWaiting = await apiJson<{ items: Array<{ id: string }> }>(`/api/tasks/${taskId}/queue`);
    expect(queueWhileWaiting.data.items.some((i) => i.id === qRes.data.item.id)).toBe(true);

    // 2. Transient host RPC failure rolls approval back to `pending` & preserves `waiting_approval`
    failNextSessionRpcError = 'simulated transient host rpc failure';
    const failedDecide = await apiJson<{ error: string }>(`/api/approvals/${ask1.approvalId}/decide`, { method: 'POST', body: { decision: 'allow_once' } });
    failNextSessionRpcError = null;
    expect(failedDecide.status).toBe(400);
    const afterFailedDecide = await apiJson<{ task: { status: string }; approvals: Array<{ id: string; status: string }> }>(`/api/tasks/${taskId}`);
    expect(afterFailedDecide.data.task.status).toBe('waiting_approval');
    expect(afterFailedDecide.data.approvals.find((a) => a.id === ask1.approvalId)?.status).toBe('pending');

    // 3. `deny_with_note` wakes session with receipt & user note; queued follow-up drains after woken turn settles
    const latestSesId = () => startedSessions.filter((s) => s.taskId === taskId).pop()!.sessionId;
    const findDeliveredPrompt = (needle: string) =>
      sentPrompts.find((p) => p.taskId === taskId && p.prompt.includes(needle))?.prompt ??
      startedSessions.find((s) => s.taskId === taskId && s.initialPrompt.includes(needle))?.initialPrompt ??
      null;

    const okDecide = await apiJson<{ ok: boolean; status: string }>(`/api/approvals/${ask1.approvalId}/decide`, {
      method: 'POST',
      body: { decision: 'deny_with_note', note: '先重命名归档到 legacy_v1_bak，暂不直接 DROP' },
    });
    expect(okDecide.status).toBe(200);
    expect(okDecide.data.status).toBe('denied');
    const wokenPrompt = await waitFor(async () => findDeliveredPrompt('legacy_v1_bak'));
    expect(wokenPrompt).toContain('[人工确认回执 · ask_human]');
    expect(wokenPrompt).toContain('是否允许删除废弃的 legacy_v1 临时表？');
    expect((await apiJson<{ task: { status: string } }>(`/api/tasks/${taskId}`)).data.task.status).toBe('running');

    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });
    await waitFor(async () => findDeliveredPrompt('确认完成后顺便输出迁移行数统计'));
    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });

    // 4. Direct human reply in Composer must NOT implicitly approve pending `ask_human`; only explicit approval decision resolves it
    const ask2 = await callHostMcp<{ approvalId: string }>('ask_human', { question: '采用增量索引还是全量重建？' }, { taskId, sessionId: latestSesId() });
    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });
    const directReply = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '直接采用 CONCURRENTLY 增量索引' },
    });
    expect(directReply.status).toBe(200);
    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });
    await new Promise((r) => setTimeout(r, 80));
    const afterDirectReply = await apiJson<{ task: { status: string }; approvals: Array<{ id: string; status: string; decisionNote: string | null }> }>(`/api/tasks/${taskId}`);
    expect(afterDirectReply.data.task.status).toBe('waiting_approval');
    expect(afterDirectReply.data.approvals.find((a) => a.id === ask2.approvalId)?.status).toBe('pending');

    const explicitAllow = await apiJson<{ ok: boolean; status: string }>(`/api/approvals/${ask2.approvalId}/decide`, {
      method: 'POST',
      body: { decision: 'allow_once', note: '用户确认采用 CONCURRENTLY 增量索引' },
    });
    expect(explicitAllow.status).toBe(200);
    expect(explicitAllow.data.status).toBe('allowed');
    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });
    await waitFor(async () => {
      const d = await apiJson<{ task: { status: string }; approvals: Array<{ id: string; status: string }> }>(`/api/tasks/${taskId}`);
      return d.data.task.status === 'review' &&
        d.data.approvals.find((a) => a.id === ask2.approvalId)?.status === 'allowed'
        ? true
        : null;
    });

    // 5. Escalated cross-session acceptance: `deny_with_note` re-arms & wakes; pure `deny` cancels & settles to `review`
    const revRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: '升级裁决验收会话', description: '验收升级测试', harness: 'claude', model: 'claude-opus-4-6' },
    });
    const revId = revRes.data.id;
    const revSes = await waitFor(async () => startedSessions.find((s) => s.taskId === revId));
    emitHostEvent(revId, revSes.sessionId, 'status', { status: 'idle' });

    const accReq = await callHostMcp<{ contract: { id: string } }>(
      'request_task_acceptance',
      { reviewerTaskId: revId, summary: '请求架构升级裁决', maxRounds: 2, triggerMode: 'immediate' },
      { taskId },
    );
    const escContractId = accReq.contract.id;
    emitHostEvent(revId, startedSessions.filter((s) => s.taskId === revId).pop()!.sessionId, 'status', { status: 'idle' });
    const esc1 = await callHostMcp<{ approvalId: string; status: string }>(
      'submit_acceptance_verdict',
      { contractId: escContractId, verdict: 'escalate', summary: 'V1/V2 兼容策略存在歧义，请人工裁决' },
      { taskId: revId },
    );
    expect(esc1.status).toBe('escalated');

    const rearmDecide = await apiJson<{ ok: boolean }>(`/api/approvals/${esc1.approvalId}/decide`, {
      method: 'POST',
      body: { decision: 'deny_with_note', note: '保留 V1 兼容层 1 个版本并补充弃用日志' },
    });
    expect(rearmDecide.status).toBe(200);
    const rearmPrompt = await waitFor(async () => findDeliveredPrompt('保留 V1 兼容层'));
    expect(rearmPrompt).toContain('[人工裁决回执 · 跨会话验收升级');
    const overviewAfterRearm = await apiJson<{ asSource: Array<{ id: string; status: string; maxRounds: number }> }>(`/api/tasks/${taskId}/handoff-contracts`);
    expect(overviewAfterRearm.data.asSource.find((c) => c.id === escContractId)?.status).toBe('armed');
    emitHostEvent(taskId, latestSesId(), 'status', { status: 'idle' });

    await callHostMcp('request_task_acceptance', { reviewerTaskId: revId, summary: '二次提交验收', maxRounds: 2, triggerMode: 'immediate' }, { taskId });
    emitHostEvent(revId, startedSessions.filter((s) => s.taskId === revId).pop()!.sessionId, 'status', { status: 'idle' });
    const esc2 = await callHostMcp<{ approvalId: string; status: string }>(
      'submit_acceptance_verdict',
      { contractId: escContractId, verdict: 'escalate', summary: '再次升级请求人工终止' },
      { taskId: revId },
    );
    const deliveriesBeforeAbort =
      sentPrompts.filter((p) => p.taskId === taskId).length +
      startedSessions.filter((s) => s.taskId === taskId).length;
    const abortDecide = await apiJson<{ ok: boolean }>(`/api/approvals/${esc2.approvalId}/decide`, { method: 'POST', body: { decision: 'deny' } });
    expect(abortDecide.status).toBe(200);
    expect((await apiJson<{ task: { status: string } }>(`/api/tasks/${taskId}`)).data.task.status).toBe('review');
    expect(
      sentPrompts.filter((p) => p.taskId === taskId).length +
        startedSessions.filter((s) => s.taskId === taskId).length,
    ).toBe(deliveriesBeforeAbort);
    const overviewAfterAbort = await apiJson<{ asSource: Array<{ id: string; status: string }> }>(`/api/tasks/${taskId}/handoff-contracts`);
    expect(overviewAfterAbort.data.asSource.find((c) => c.id === escContractId)?.status).toBe('cancelled');
  });

  it('broadcasts task.updated to contract-linked peers and re-aggregates reviewer summaries after PATCH settings', async () => {
    const mkTask = async (title: string, harness: string, model: string) => {
      const res = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: { projectId, title, description: title, harness, model, autoStart: false },
      });
      expect(res.status).toBe(201);
      return res.data.id;
    };
    const sourceId = await mkTask('W4 源任务摘要联动', 'codex', 'gpt-6.2-sol');
    const reviewerId = await mkTask('W4 审查者旧标题', 'claude', 'claude-opus-4-6');

    await callHostMcp(
      'request_task_acceptance',
      { reviewerTaskId: reviewerId, summary: 'W4 摘要联动契约', triggerMode: 'on_turn_settle' },
      { taskId: sourceId },
    );

    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { cookie: sessionCookie },
    });
    const frames: WSFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });
    clientWs.on('message', (raw) => {
      try {
        frames.push(JSON.parse(raw.toString()) as WSFrame);
      } catch {
        // ignore non-JSON frames
      }
    });

    try {
      const patchRes = await apiJson<{
        ok: boolean;
        handoffOverview?: { asReviewer?: Array<{ sourceTaskId: string }> };
      }>(`/api/tasks/${reviewerId}/settings`, {
        method: 'PATCH',
        body: {
          title: 'W4 审查者新标题',
          harness: 'droid',
          model: 'w4-reviewer-model-v2',
        },
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.data.handoffOverview?.asReviewer?.some((c) => c.sourceTaskId === sourceId)).toBe(true);

      const peerFrame = await waitFor(async () => {
        return (
          frames.find((f) => {
            if (f.type !== 'task.updated') return false;
            const p = (f.payload ?? {}) as Record<string, unknown>;
            return (
              p.taskId === sourceId &&
              p.relatedTaskId === reviewerId &&
              p.handoffPeerUpdated === true
            );
          }) ?? null
        );
      }, 3_000);
      expect((peerFrame.payload as Record<string, unknown>).handoffPeerChangedFields).toEqual(
        expect.arrayContaining(['title', 'harness', 'model']),
      );

      const sourceDetail = await apiJson<{
        handoffOverview?: {
          asSource: Array<{
            reviewerTaskId: string;
            reviewerTitle: string | null;
            reviewerHarness: string | null;
            reviewerModel: string | null;
          }>;
        };
      }>(`/api/tasks/${sourceId}`);
      const contract = sourceDetail.data.handoffOverview?.asSource.find(
        (c) => c.reviewerTaskId === reviewerId,
      );
      expect(contract?.reviewerTitle).toBe('W4 审查者新标题');
      expect(contract?.reviewerHarness).toBe('droid');
      expect(contract?.reviewerModel).toBe('w4-reviewer-model-v2');
    } finally {
      clientWs.close();
    }
  });

  it('quarantines a newly created task as failed with audit when handoff contract registration fails', async () => {
    const startedBefore = startedSessions.length;
    const res = await apiJson<{
      error: string;
      taskId?: string;
      status?: string;
      contractRegistrationFailed?: boolean;
    }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'W4 契约登记失败隔离',
        description: '需要登记契约但审查者不存在',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        handoffContract: {
          reviewerTaskId: 't_missing_reviewer_w4',
          triggerMode: 'on_turn_settle',
        },
      },
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBeTruthy();
    expect(res.data.contractRegistrationFailed).toBe(true);
    expect(res.data.status).toBe('failed');
    const taskId = res.data.taskId!;
    expect(taskId).toBeTruthy();

    const detail = await apiJson<{
      task: { id: string; status: string; queuedOffline: boolean };
    }>(`/api/tasks/${taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.task.status).toBe('failed');
    expect(detail.data.task.queuedOffline).toBe(false);
    expect(startedSessions.length).toBe(startedBefore);

    const auditRes = await apiJson<{
      items: Array<{ action: string; targetId: string }>;
    }>('/api/audit-logs?action=task.handoff_contract.registration_failed&limit=20');
    expect(
      auditRes.data.items.some(
        (item) => item.action === 'task.handoff_contract.registration_failed' && item.targetId === taskId,
      ),
    ).toBe(true);
  });
});
