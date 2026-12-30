import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  automations,
  externalSessions,
  hosts,
  projects,
  sessions,
  taskHandoffContracts,
  taskPlans,
  tasks,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/auth/session.js';
import { resolveScopedWorkspaceDirectory, WorkspacePathForbiddenError } from '../src/lib/workspaceFilePath.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

describe('MCP workspace directory scope', () => {
  it('accepts the project and its own worktree with host-specific separators and case rules', () => {
    expect(resolveScopedWorkspaceDirectory('./src', '/repos/app')).toBe('/repos/app/src');
    expect(resolveScopedWorkspaceDirectory('/repos/app', '/repos/app')).toBe('/repos/app');
    expect(resolveScopedWorkspaceDirectory('/repos/.cc-worktrees/app-t-1/src', '/repos/app', ['/repos/.cc-worktrees/app-t-1']))
      .toBe('/repos/.cc-worktrees/app-t-1/src');
    expect(resolveScopedWorkspaceDirectory('e:/REPOS/.cc-worktrees/APP-t-1', 'E:\\repos\\app', ['E:\\repos\\.cc-worktrees\\app-t-1']))
      .toBe('e:\\REPOS\\.cc-worktrees\\APP-t-1');
  });

  it('requires a registered full root and rejects worktree name collisions', () => {
    const root = '/repos/.cc-worktrees/app-t-1';
    expect(() => resolveScopedWorkspaceDirectory(root, '/repos/app')).toThrow(WorkspacePathForbiddenError);
    for (const cwd of [`${root}0`, '/repos/.cc-worktrees/app-admin-t-2/src']) {
      expect(() => resolveScopedWorkspaceDirectory(cwd, '/repos/app', [root])).toThrow(WorkspacePathForbiddenError);
    }
  });

  it('rejects traversal, UNC, other projects, protected directories and broad roots', () => {
    for (const cwd of [
      '/repos/App', '/repos/app2', '/repos/.cc-worktrees/other-t-1', '/repos/.cc-worktrees',
      '../app', 'src/%2e%2e', '%252e%252e%252f', '//server/share', '.git', 'src/.ssh', '.config/gh',
    ]) {
      expect(() => resolveScopedWorkspaceDirectory(cwd, '/repos/app'), cwd).toThrow(WorkspacePathForbiddenError);
    }
    for (const cwd of ['\\\\server\\share', 'E:/repos/app/.. /outside', 'C:/Windows', 'D:/repos/app', '.codex']) {
      expect(() => resolveScopedWorkspaceDirectory(cwd, 'E:/repos/app'), cwd).toThrow(WorkspacePathForbiddenError);
    }
    for (const root of ['/', 'C:/', '/etc/project', 'C:/Windows/temp', '/home/dev/.aws/app']) {
      expect(() => resolveScopedWorkspaceDirectory(root, root), root).toThrow(WorkspacePathForbiddenError);
    }
  });

  it('normalizes drive paths, accepts safe examples, and rejects control chars, reserved segments, and unregistered worktrees', () => {
    expect(resolveScopedWorkspaceDirectory('./src/./nested', '/repos/app')).toBe('/repos/app/src/nested');
    expect(resolveScopedWorkspaceDirectory('.env.example', '/repos/app')).toBe('/repos/app/.env.example');
    expect(resolveScopedWorkspaceDirectory('/E:/repos/app/src', 'E:\\repos\\app')).toBe('E:\\repos\\app\\src');
    for (const cwd of [
      '', '   ', 'src\0bad', 'src/\x1fbad', 'src/.git/hooks', 'src/.env', 'src/.env.production',
      'src/id_rsa', 'src/server.pem', '/repos/.cc-worktrees/app-t-1', '/repos/app/../app',
    ]) {
      expect(() => resolveScopedWorkspaceDirectory(cwd, '/repos/app'), JSON.stringify(cwd)).toThrow(WorkspacePathForbiddenError);
    }
    for (const cwd of ['E:/repos/app/bad.', 'E:/repos/app/bad /src', 'E:relative', 'E:/repos/app/AppData/Local/Temp/x']) {
      expect(() => resolveScopedWorkspaceDirectory(cwd, 'E:/repos/app'), cwd).toThrow(WorkspacePathForbiddenError);
    }
    for (const registered of ['/repos/.cc-worktrees', '/repos/app/.cc-worktrees/app-t-1', '/repos/other/app-t-1']) {
      expect(
        () => resolveScopedWorkspaceDirectory('/repos/.cc-worktrees/app-t-1/src', '/repos/app', [registered]),
        registered,
      ).toThrow(WorkspacePathForbiddenError);
    }
  });
});

describe('host-authenticated MCP task boundary', () => {
  const servers: RunningCloudServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('checks independent target IDs, hides CLI paths and rejects offline dispatch before creating tasks', async () => {
    const server = await startCloudServer({ port: 0, databaseUrl: 'pglite://memory' });
    servers.push(server);
    const ownerToken = crypto.randomBytes(24).toString('hex');
    const foreignToken = crypto.randomBytes(24).toString('hex');

    await server.dbHandle.db.insert(hosts).values([
      {
        id: 'hst_mcp_owner',
        name: 'owner-host',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.22',
        tokenHash: sha256Hex(ownerToken),
        clisJson: [{
          kind: 'codex', installed: true, credentialPresent: true,
          binaryPath: 'C:/tools/codex.exe', credentialDir: 'C:/Users/dev/.codex',
        }],
      },
      {
        id: 'hst_mcp_foreign',
        name: 'foreign-host',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.22',
        tokenHash: sha256Hex(foreignToken),
      },
    ]);
    const db = server.dbHandle.db;
    await db.insert(projects).values([{
      id: 'prj_mcp_owner',
      hostId: 'hst_mcp_owner',
      name: 'owner-project',
      repoPath: 'E:/repos/app',
    }, {
      id: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      name: 'foreign-project',
      repoPath: '/tmp/foreign-project',
    }]);
    await db.insert(tasks).values([{
      id: 'tsk_mcp_owner',
      projectId: 'prj_mcp_owner',
      hostId: 'hst_mcp_owner',
      title: 'owner task',
      permissionLevel: 'full_auto',
    }, {
      id: 'tsk_mcp_foreign',
      projectId: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      title: 'foreign task',
      description: 'private task context',
      harness: 'codex',
      model: 'gpt-5.4',
    }]);
    await db.insert(sessions).values({
      id: 'ses_mcp_foreign',
      taskId: 'tsk_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      harness: 'codex',
    });
    await db.insert(externalSessions).values({
      id: 'ext_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      harness: 'codex',
      externalId: 'raw-foreign-session',
      title: 'foreign external session',
      updatedAtExt: new Date(),
    });
    await db.insert(automations).values({
      id: 'auto_mcp_foreign',
      projectId: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      name: 'foreign schedule',
      cronExpr: '*/30 * * * *',
    });
    await db.insert(taskHandoffContracts).values({
      id: 'hc_mcp_foreign',
      projectId: 'prj_mcp_foreign',
      hostId: 'hst_mcp_foreign',
      sourceTaskId: 'tsk_mcp_foreign',
      reviewerTaskId: 'tsk_mcp_foreign',
      correlationId: 'corr_foreign',
    });

    async function call(
      name: string,
      args: Record<string, unknown>,
      taskId: string | null = 'tsk_mcp_owner',
      sessionId?: string,
    ) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      };
      if (taskId) headers['x-cc-task-id'] = taskId;
      if (sessionId) headers['x-cc-session-id'] = sessionId;
      const response = await fetch(`${server.url}/api/mcp/host`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      return await response.json() as { error?: { code: number; message: string }; result?: { structuredContent: unknown } };
    }

    const body = await call('whoami_task', {}, 'tsk_mcp_foreign');
    expect(body.error?.message).toContain('not owned by the authenticated host');
    const foreignSession = await call('whoami_task', {}, 'tsk_mcp_owner', 'ses_mcp_foreign');
    expect(foreignSession.error?.message).toContain('not owned by the authenticated host');
    for (const [name, args] of [
      ['dispatch', { parentTaskId: 'tsk_mcp_foreign', title: 'child' }],
      ['create_task', { projectId: 'prj_mcp_foreign', title: 'new task' }],
      ['send_task_message', { targetTaskId: 'tsk_mcp_foreign', prompt: 'message' }],
      ['send_session_message', { targetTaskId: 'tsk_mcp_foreign', message: 'message' }],
      ['send_session_message', { fromTaskId: 'tsk_mcp_foreign', targetTaskId: 'tsk_mcp_owner', message: 'message' }],
      ['send_session_message', { targetTaskId: 'ext_mcp_foreign', message: 'message' }],
      ['request_task_acceptance', { reviewerTaskId: 'tsk_mcp_foreign' }],
      ['request_task_acceptance', { reviewerTaskId: 'ext_mcp_foreign' }],
      ['request_task_acceptance', { sourceTaskId: 'tsk_mcp_foreign' }],
      ['takeover_external_session', { externalSessionId: 'ext_mcp_foreign', prompt: 'continue' }],
      ['list_tasks', { hostId: 'hst_mcp_foreign' }],
      ['list_agents', { hostId: 'hst_mcp_foreign' }],
      ['create_schedule', { targetTaskId: 'tsk_mcp_foreign' }],
      ['create_schedule', { projectId: 'prj_mcp_foreign', cronExpr: '*/5 * * * *' }],
      ['list_schedules', { targetTaskId: 'tsk_mcp_foreign' }],
      ['delete_schedule', { scheduleId: 'auto_mcp_foreign' }],
      ['submit_acceptance_verdict', { verdict: 'approved', summary: 'check', contractId: 'hc_mcp_foreign' }],
      ['read_task_context', { taskId: 'tsk_mcp_foreign' }],
      ['get_diff', { taskId: 'tsk_mcp_foreign' }],
      ['get_artifact', { taskId: 'tsk_mcp_foreign', name: 'ledger.md' }],
      ['run_acceptance_check', { taskId: 'tsk_mcp_foreign', command: 'true' }],
      ['wait_result', { taskId: 'tsk_mcp_foreign', timeoutMs: 100 }],
      ['submit_plan', { taskId: 'tsk_mcp_foreign', steps: [] }],
      ['update_goal_progress', { taskId: 'tsk_mcp_foreign' }],
      ['list_learnings', { projectId: 'prj_mcp_foreign' }],
      ['inspect_learning_signals', { projectId: 'prj_mcp_foreign' }],
    ] as const) {
      expect((await call(name, args)).error?.message, name).toContain('not owned by the authenticated host');
    }
    expect((await call('dispatch', { parentTaskId: 'tsk_mcp_foreign', title: 'child' }, null)).error?.message)
      .toContain('not owned by the authenticated host');
    expect((await call('create_task', { projectId: 'prj_mcp_foreign', title: 'new task' }, null)).error?.message)
      .toContain('not owned by the authenticated host');
    expect((await call('dispatch', { title: 'missing parent' }, null)).error?.message)
      .toContain('dispatch requires parentTaskId');
    expect((await call('create_task', { title: 'missing project' }, null)).error?.message)
      .toContain('create_task requires projectId');
    for (const [name, args] of [
      ['list_agents', { hostId: 'missing' }],
      ['list_tasks', { hostId: 'missing' }],
      ['dispatch', { parentTaskId: 'missing' }],
      ['create_task', { projectId: 'missing', title: 'new task' }],
      ['send_session_message', { targetTaskId: 'ext_missing', message: 'message' }],
      ['request_task_acceptance', { reviewerTaskId: 'ext_missing' }],
      ['delete_schedule', { scheduleId: 'auto_missing' }],
      ['submit_acceptance_verdict', { verdict: 'approved', summary: 'check', contractId: 'hc_missing' }],
    ] as const) {
      expect((await call(name, args)).error?.message, name).toContain('RESOURCE_NOT_FOUND');
    }
    const conflict = await call('dispatch', { title: 'isolated', worktreeMode: 'worktree', cwd: 'src' });
    expect(conflict.error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    for (const [name, args, taskId] of [
      ['dispatch', { title: 'offline', goal: 'test' }, 'tsk_mcp_owner'],
      ['dispatch', { parentTaskId: 'tsk_mcp_owner', title: 'offline', goal: 'test' }, null],
      ['submit_plan', { requireApproval: false, steps: [{ title: 'offline', goal: 'test' }] }, 'tsk_mcp_owner'],
      ['create_task', { title: 'offline', projectId: 'prj_mcp_owner' }, 'tsk_mcp_owner'],
      ['create_task', { title: 'offline', projectId: 'prj_mcp_owner' }, null],
    ] as const) {
      const result = await call(name, args, taskId);
      expect(result.error).toMatchObject({ code: -32000, message: expect.stringContaining('HOST_OFFLINE') });
    }
    const listed = await call('list_hosts', {});
    const listedJson = JSON.stringify(listed);
    expect(listedJson).not.toMatch(/credentialDir|binaryPath|\.codex|codex\.exe|tokenHash/);
    expect(listedJson).not.toContain(ownerToken);
    expect(listed.result?.structuredContent).toMatchObject({
      hosts: expect.arrayContaining([expect.objectContaining({
        id: 'hst_mcp_owner', clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
      })]),
    });
    const agents = await call('list_agents', {});
    const agentsJson = JSON.stringify(agents);
    expect(agentsJson).not.toMatch(/credentialDir|binaryPath|\.codex|codex\.exe|tokenHash/);
    expect(agentsJson).not.toContain(ownerToken);
    expect(agents.result?.structuredContent).toMatchObject({
      hostId: 'hst_mcp_owner',
      currentSession: expect.objectContaining({ taskId: 'tsk_mcp_owner', projectId: 'prj_mcp_owner' }),
      subscriptions: expect.arrayContaining([
        expect.objectContaining({ subscriptionId: 'native:codex', harness: 'codex' }),
      ]),
    });
    const agentsNoTask = await call('list_agents', {}, null);
    expect(agentsNoTask.error).toBeUndefined();
    expect(agentsNoTask.result?.structuredContent).toMatchObject({
      hostId: 'hst_mcp_owner',
      currentSession: null,
    });
    const unknownTool = await call('not_a_tool', {});
    expect(unknownTool.error).toMatchObject({ code: -32000, message: expect.stringContaining('Unknown MCP tool') });
    const rows = await db.select().from(tasks);
    expect(await db.select().from(taskPlans)).toEqual([]);
    expect(rows).toHaveLength(2);
    expect(rows.find((t) => t.id === 'tsk_mcp_foreign')?.permissionLevel).not.toBe('full_auto');
  });
});
