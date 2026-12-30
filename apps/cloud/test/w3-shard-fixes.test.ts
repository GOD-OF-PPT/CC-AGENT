import { randomUUID } from 'node:crypto';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { createDb } from '../src/db/index.js';
import {
  hosts,
  modelCatalogs,
  projects,
  sessionMessages,
  taskHandoffContracts,
  tasks,
  teamTemplates,
  type TaskRow,
} from '../src/db/schema.js';
import { serializeCatalog } from '../src/models/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { TaskService } from '../src/tasks/service.js';
import { TeamService, type RoleBinding } from '../src/teams/routes.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('W3 shard regressions', () => {
  const servers: RunningCloudServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('persists queue dispatch options across offline and concurrency drains', async () => {
    const handle = await createDb('memory://');
    await handle.ensureSchema();
    try {
      const db = handle.db;
      await db.insert(hosts).values({
        id: 'host_q',
        name: 'queue-host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.35',
        tokenHash: randomUUID(),
        clisJson: [{ kind: 'codex', installed: true, credentialPresent: true }],
      });
      await db.insert(projects).values([
        { id: 'prj_q_off', hostId: 'host_q', name: 'off', repoPath: '/repos/off', defaultBranch: 'main' },
        { id: 'prj_q_conc', hostId: 'host_q', name: 'conc', repoPath: '/repos/conc', defaultBranch: 'main', maxConcurrentTasks: 1 },
      ]);

      let online = false;
      let requestHostImpl: (frame: { type: string; payload: Record<string, unknown> }) => Promise<unknown> = async (frame) => {
        if (frame.type === 'git.worktree.create') {
          const taskId = String(frame.payload.taskId);
          return { worktreePath: `/repos/.cc-worktrees/wt-${taskId}`, branchName: `agent/${taskId}`, baseBranch: 'main', mode: 'worktree' };
        }
        throw new Error(`unexpected RPC ${frame.type}`);
      };
      const requests: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const onlineHandlers: Array<(hostId: string) => void> = [];
      const fakeHub = {
        onHostOnline(cb: (hostId: string) => void) { onlineHandlers.push(cb); },
        isHostOnline() { return online; },
        hasHostCapability() { return true; },
        broadcastToClients() {},
        async requestHost(_hostId: string, frame: { type: string; payload: Record<string, unknown> }) {
          requests.push(frame);
          return requestHostImpl(frame);
        },
      };
      const dispatched = vi.fn();
      const service = new TaskService(db, fakeHub as never);
      service.setOnTaskDispatched((task) => { dispatched(task); });

      const offline = await service.createTask({
        projectId: 'prj_q_off',
        title: 'Offline queued task',
        description: 'run tests',
        mode: 'worktree',
        autoStart: false,
        skipSetupScript: true,
        approveSetupHash: 'setup-hash-1',
        actor: 'tester',
      });
      expect(offline.status).toBe('queued');
      expect((offline.sourceRefJson as Record<string, unknown>).queueDispatch).toMatchObject({
        autoStart: false,
        skipSetupScript: true,
        approveSetupHash: 'setup-hash-1',
      });

      online = true;
      const beforeDrain = requests.length;
      await service.drainConcurrencyQueue('host_q');
      const createReq = requests.slice(beforeDrain).find((r) => r.type === 'git.worktree.create');
      expect(createReq?.payload).toMatchObject({
        skipSetupScript: true,
        approveSetupHash: 'setup-hash-1',
      });
      expect(dispatched).not.toHaveBeenCalled();
      const [offlineAfter] = await db.select().from(tasks).where(eq(tasks.id, offline.id));
      expect(offlineAfter?.status).toBe('review');
      expect(offlineAfter?.worktreePath).toBe(`/repos/.cc-worktrees/wt-${offline.id}`);

      // Concurrency limit queue also preserves autoStart=true and later starts the session.
      const blockerId = `t-${randomUUID().slice(0, 8)}`;
      await db.insert(tasks).values({
        id: blockerId,
        projectId: 'prj_q_conc',
        hostId: 'host_q',
        title: 'running blocker',
        status: 'running',
        mode: 'main_dir',
        worktreePath: '/repos/conc',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
      });
      const queued = await service.createTask({
        projectId: 'prj_q_conc',
        title: 'Concurrency queued task',
        description: 'run later',
        mode: 'worktree',
        actor: 'tester',
      });
      expect(queued.status).toBe('queued');
      expect((queued.sourceRefJson as Record<string, unknown>).queueDispatch).toMatchObject({ autoStart: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await db.update(tasks).set({ status: 'completed' }).where(eq(tasks.id, blockerId));
      dispatched.mockClear();
      await service.drainConcurrencyQueue('host_q');
      expect(dispatched).toHaveBeenCalledTimes(1);
      const [queuedAfter] = await db.select().from(tasks).where(eq(tasks.id, queued.id));
      expect(queuedAfter?.status).toBe('running');
    } finally {
      await handle.close();
    }
  });

  it('rejects uninitialized queued finish and distinguishes diff empty/no-git/failure states', async () => {
    const handle = await createDb('memory://');
    await handle.ensureSchema();
    try {
      const db = handle.db;
      await db.insert(hosts).values({
        id: 'host_d',
        name: 'diff-host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.35',
        tokenHash: randomUUID(),
      });
      await db.insert(projects).values({
        id: 'prj_d',
        hostId: 'host_d',
        name: 'diff-repo',
        repoPath: '/repos/diff',
        defaultBranch: 'main',
      });
      let mode: 'empty' | 'not_git' | 'timeout' = 'empty';
      let online = false;
      const requests: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const fakeHub = {
        onHostOnline() {},
        isHostOnline() { return online; },
        hasHostCapability() { return true; },
        broadcastToClients() {},
        async requestHost(_hostId: string, frame: { type: string; payload: Record<string, unknown> }) {
          requests.push(frame);
          if (frame.type === 'git.worktree.diff') {
            if (mode === 'not_git') throw new Error('fatal: not a git repository');
            if (mode === 'timeout') throw new Error('HOST_RPC_TIMEOUT');
            return { files: [], totalAdditions: 0, totalDeletions: 0 };
          }
          throw new Error(`unexpected RPC ${frame.type}`);
        },
      };
      const service = new TaskService(db, fakeHub as never);
      const queued = await service.createTask({
        projectId: 'prj_d',
        title: 'queued',
        description: '',
        mode: 'worktree',
        actor: 'tester',
        autoStart: false,
      });
      await expect(service.finishTask(queued, 'commit', 'msg', 'tester')).rejects.toThrow(/not initialized/);
      await expect(service.finishTask(queued, 'merge', 'msg', 'tester')).rejects.toThrow(/not initialized/);
      await expect(service.finishTask(queued, 'discard', undefined, 'tester')).rejects.toThrow(/not initialized/);
      expect(requests.filter((r) => r.type === 'git.worktree.finish')).toHaveLength(0);

      online = true;
      const source: TaskRow = {
        ...queued,
        worktreePath: '/repos/diff',
        mode: 'worktree',
        sourceRefJson: {},
      };
      const empty = await service.getDiff(source);
      expect(empty).toEqual({ files: [], totalAdditions: 0, totalDeletions: 0 });
      mode = 'not_git';
      const noGit = await service.getDiff(source);
      expect(noGit).toMatchObject({ files: [], totalAdditions: 0, totalDeletions: 0, noGitWorkspace: true });
      mode = 'timeout';
      await expect(service.getDiff(source)).rejects.toThrow(/HOST_RPC_TIMEOUT/);
      const freeChat = await service.getDiff({ ...source, sourceRefJson: { freeChat: true } });
      expect(freeChat).toMatchObject({ noGitWorkspace: true, noGitReason: 'free_chat' });
    } finally {
      await handle.close();
    }
  });

  it('keeps active acceptance contract on failed reviewer switch, preserves rounds/policy, and reports diff read failures', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-w3-bootstrap',
      sessionSecret: 'test-w3-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });
    servers.push(server);
    const db = server.dbHandle.db;

    const startRes = await fetch(`${server.url}/api/auth/bootstrap/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: 'test-w3-bootstrap', username: 'owner', displayName: 'Owner' }),
    }).then((r) => r.json() as Promise<{ userId: string; totpSecret: string }>);
    const compRes = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: 'test-w3-bootstrap',
        userId: startRes.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.totpSecret,
        totpCode: generateTotpCode(startRes.totpSecret),
      }),
    });
    const csrfToken = ((await compRes.json()) as { csrfToken: string }).csrfToken;
    const sessionCookie = extractCookie(compRes.headers.get('set-cookie'), 'cc_session') || '';

    const now = new Date();
    await db.insert(hosts).values({
      id: 'host_acc',
      name: 'offline-acc-host',
      os: 'linux',
      arch: 'x64',
      version: '0.4.35',
      tokenHash: randomUUID(),
      clisJson: [{ kind: 'codex', installed: true, credentialPresent: true }],
    });
    await db.insert(modelCatalogs).values({
      id: 'mcat_acc_codex',
      hostId: 'host_acc',
      harness: 'codex',
      modelsJson: serializeCatalog({
        harness: 'codex',
        installed: true,
        authenticated: true,
        source: 'live_rpc',
        defaultModel: 'gpt-5.4',
        defaultEffort: 'high',
        models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, defaultEffort: 'high' }],
      }),
      updatedAt: now,
    });
    await db.insert(projects).values({
      id: 'prj_acc',
      hostId: 'host_acc',
      name: 'acc-repo',
      repoPath: '/repos/acc',
      defaultBranch: 'main',
    });
    await db.insert(tasks).values([
      {
        id: 't-source',
        projectId: 'prj_acc',
        hostId: 'host_acc',
        title: 'source task',
        description: 'implement thing',
        status: 'review',
        mode: 'worktree',
        worktreePath: '/repos/.cc-worktrees/wt-source',
        branchName: 'agent/t-source',
        baseBranch: 'main',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
      },
      {
        id: 't-reviewer-a',
        projectId: 'prj_acc',
        hostId: 'host_acc',
        title: 'reviewer A',
        status: 'running',
        mode: 'main_dir',
        worktreePath: '/repos/acc',
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        role: 'reviewer',
      },
      {
        id: 't-reviewer-b',
        projectId: 'prj_acc',
        hostId: 'host_acc',
        title: 'reviewer B',
        status: 'running',
        mode: 'main_dir',
        worktreePath: '/repos/acc',
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        role: 'reviewer',
      },
    ]);
    await db.insert(taskHandoffContracts).values({
      id: 'hc_acc_1',
      projectId: 'prj_acc',
      hostId: 'host_acc',
      sourceTaskId: 't-source',
      reviewerTaskId: 't-reviewer-a',
      correlationId: 'corr_acc_1',
      triggerMode: 'immediate',
      criteria: 'keep criteria',
      disposalPolicy: 'merge_and_push',
      reworkPolicy: 'auto_return',
      maxRounds: 3,
      currentRound: 2,
      autoCreatedReviewer: false,
      status: 'in_review',
      createdAt: now,
      updatedAt: now,
    });

    async function mcpCall<T = Record<string, unknown>>(name: string, args: Record<string, unknown>) {
      const res = await fetch(`${server.url}/api/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-cc-task-id': 't-source',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const json = (await res.json()) as {
        result?: { structuredContent?: T };
        error?: { message?: string };
      };
      return json;
    }

    // Failed reviewer resolution must not cancel the active contract.
    const failed = await mcpCall('request_task_acceptance', {
      sourceTaskId: 't-source',
      reviewerTaskId: 'missing-reviewer-task',
      triggerMode: 'immediate',
    });
    expect(failed.error?.message).toBeTruthy();
    const [stillActive] = await db.select().from(taskHandoffContracts).where(eq(taskHandoffContracts.id, 'hc_acc_1'));
    expect(stillActive).toMatchObject({
      status: 'in_review',
      reviewerTaskId: 't-reviewer-a',
      currentRound: 2,
      maxRounds: 3,
      disposalPolicy: 'merge_and_push',
      criteria: 'keep criteria',
    });

    // Successful reviewer switch preserves round budget/policy; offline host diff read is reported as failure.
    const switched = await mcpCall('request_task_acceptance', {
      sourceTaskId: 't-source',
      reviewerTaskId: 't-reviewer-b',
      triggerMode: 'immediate',
    });
    expect(switched.error).toBeUndefined();
    const [switchedRow] = await db.select().from(taskHandoffContracts).where(eq(taskHandoffContracts.id, 'hc_acc_1'));
    expect(switchedRow).toMatchObject({
      status: 'in_review',
      reviewerTaskId: 't-reviewer-b',
      currentRound: 3,
      maxRounds: 3,
      disposalPolicy: 'merge_and_push',
      criteria: 'keep criteria',
    });
    const [msg] = await db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.toTaskId, 't-reviewer-b'));
    expect(msg?.body).toContain('Diff 读取失败');
    expect(msg?.body).toContain('get_diff(');
    expect(msg?.body).not.toContain('当前未检测到未提交文件变更');
    expect(msg?.contextEnvelopeJson).toMatchObject({ diffStatus: 'failed' });

    // Offline host list_agents must expose online state and mark cached subscriptions unavailable.
    const listed = await mcpCall<{
      hostOnline: boolean;
      subscriptions: Array<{ subscriptionId: string; available: boolean }>;
    }>('list_agents', {});
    expect(listed.result?.structuredContent?.hostOnline).toBe(false);
    expect(listed.result?.structuredContent?.subscriptions.every((s) => s.available === false)).toBe(true);
  });

  it('rejects duplicate roles on write, resolves legacy duplicates deterministically, and keeps template permissions authoritative', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-w3-team-bootstrap',
      sessionSecret: 'test-w3-team-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });
    servers.push(server);
    const db = server.dbHandle.db;

    const startRes = await fetch(`${server.url}/api/auth/bootstrap/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: 'test-w3-team-bootstrap', username: 'owner', displayName: 'Owner' }),
    }).then((r) => r.json() as Promise<{ userId: string; totpSecret: string }>);
    const compRes = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: 'test-w3-team-bootstrap',
        userId: startRes.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.totpSecret,
        totpCode: generateTotpCode(startRes.totpSecret),
      }),
    });
    const csrfToken = ((await compRes.json()) as { csrfToken: string }).csrfToken;
    const sessionCookie = extractCookie(compRes.headers.get('set-cookie'), 'cc_session') || '';
    const headers = {
      'content-type': 'application/json',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    const dupPayload = {
      slug: 'dup-team',
      name: 'Duplicate Team',
      roles: [
        { role: 'orchestrator', label: 'Orch A', harness: 'codex', model: 'gpt-5.4', effort: 'high', permissionLevel: 'auto_in_worktree' },
        { role: 'orchestrator', label: 'Orch B', harness: 'claude', model: 'opus', effort: 'high', permissionLevel: 'read_only' },
      ],
    };
    const post = await fetch(`${server.url}/api/team-templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify(dupPayload),
    });
    expect(post.status).toBe(400);
    const postBody = (await post.json()) as { error?: string; duplicates?: string[] };
    expect(postBody.error).toMatch(/DUPLICATE|duplicate|重复/);
    expect(postBody.error).toContain('orchestrator');
    expect(postBody.duplicates).toEqual(['orchestrator']);

    // Legacy duplicate row: API read and TeamService resolution both use last-wins consistently.
    const now = new Date();
    const legacyRoles: RoleBinding[] = dupPayload.roles.map((r) => ({ ...r, fallbacks: [] })) as RoleBinding[];
    await db.insert(teamTemplates).values({
      id: 'tpl_legacy_dup',
      slug: 'legacy-dup',
      name: 'Legacy Duplicate',
      description: '',
      rolesJson: legacyRoles,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });
    const list = await fetch(`${server.url}/api/team-templates`, { headers }).then(
      (r) => r.json() as Promise<{ items: Array<{ id: string; roles: RoleBinding[]; duplicateRoles?: string[] }> }>,
    );
    const legacyFormatted = list.items.find((t) => t.id === 'tpl_legacy_dup');
    expect(legacyFormatted?.duplicateRoles).toEqual(['orchestrator']);
    expect(legacyFormatted?.roles).toHaveLength(1);
    expect(legacyFormatted?.roles[0]).toMatchObject({ role: 'orchestrator', label: 'Orch B', harness: 'claude', model: 'opus', permissionLevel: 'read_only' });

    await db.insert(hosts).values({
      id: 'host_tpl',
      name: 'team-host',
      os: 'linux',
      arch: 'x64',
      version: '0.4.35',
      tokenHash: randomUUID(),
    });
    await db.insert(projects).values({
      id: 'prj_tpl',
      hostId: 'host_tpl',
      name: 'tpl-repo',
      repoPath: '/repos/tpl',
      defaultBranch: 'main',
    });
    const teamService = new TeamService(db);
    const [legacyRow] = await db.select().from(teamTemplates).where(eq(teamTemplates.id, 'tpl_legacy_dup'));
    const resolved = await teamService.resolveTemplateRole('host_tpl', legacyRow!, 'orchestrator');
    expect(resolved).toMatchObject({ harness: 'claude', model: 'opus', permissionLevel: 'read_only' });

    const fakeHub = {
      onHostOnline() {},
      isHostOnline() { return false; },
      hasHostCapability() { return false; },
      broadcastToClients() {},
      async requestHost() { throw new Error('host offline'); },
    };
    const taskService = new TaskService(db, fakeHub as never);
    taskService.setTeamService(teamService);
    const created = await taskService.createTask({
      projectId: 'prj_tpl',
      title: 'team permission check',
      description: 'run',
      mode: 'worktree',
      teamTemplateId: 'tpl_legacy_dup',
      role: 'orchestrator',
      permissionLevel: 'full_auto',
      harness: 'codex',
      model: 'gpt-5.4',
      autoStart: false,
      actor: 'tester',
    });
    expect(created.permissionLevel).toBe('read_only');
  });

  it('marks unauthenticated/cross-host cached subscriptions unavailable and blocks explicit dispatch', async () => {
    const server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-w3-catalog-bootstrap',
      sessionSecret: 'test-w3-catalog-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });
    servers.push(server);
    const db = server.dbHandle.db;

    const startRes = await fetch(`${server.url}/api/auth/bootstrap/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: 'test-w3-catalog-bootstrap', username: 'owner', displayName: 'Owner' }),
    }).then((r) => r.json() as Promise<{ userId: string; totpSecret: string }>);
    const compRes = await fetch(`${server.url}/api/auth/bootstrap/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: 'test-w3-catalog-bootstrap',
        userId: startRes.userId,
        username: 'owner',
        displayName: 'Owner',
        totpSecret: startRes.totpSecret,
        totpCode: generateTotpCode(startRes.totpSecret),
      }),
    });
    const csrfToken = ((await compRes.json()) as { csrfToken: string }).csrfToken;
    const sessionCookie = extractCookie(compRes.headers.get('set-cookie'), 'cc_session') || '';
    const apiHeaders = {
      'content-type': 'application/json',
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
    };

    const now = new Date();
    await db.insert(hosts).values({
      id: 'host_peer',
      name: 'peer-host',
      os: 'linux',
      arch: 'x64',
      version: '0.4.35',
      tokenHash: randomUUID(),
    });
    await db.insert(modelCatalogs).values({
      id: 'mcat_peer_ag',
      hostId: 'host_peer',
      harness: 'antigravity',
      modelsJson: serializeCatalog({
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live_rpc',
        defaultModel: 'ag-peer-model',
        defaultEffort: 'high',
        models: [{ id: 'ag-peer-model', displayName: 'Peer AG', isDefault: true, defaultEffort: 'high' }],
      }),
      updatedAt: new Date(now.getTime() - 1000),
    });

    const pairCode = await fetch(`${server.url}/api/hosts/pairing-codes`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({ labelHint: 'W3-HOST' }),
    }).then((r) => r.json() as Promise<{ code: string }>);
    const paired = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.code,
        name: 'W3-HOST',
        os: 'linux',
        arch: 'x64',
        version: '0.4.35',
        defaultCloneRoot: '/repos',
      }),
    }).then((r) => r.json() as Promise<{ hostId: string; deviceToken: string }>);
    const hostId = paired.hostId;

    const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired.deviceToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'W3-HOST',
              os: 'linux',
              arch: 'x64',
              version: '0.4.35',
              lastSeq: 0,
              capabilities: ['models.catalog', 'mcp.inject'],
              clis: [
                { kind: 'codex', installed: true, credentialPresent: false, version: '1.0.0' },
                { kind: 'claude', installed: true, credentialPresent: true, version: '1.0.0' },
                { kind: 'antigravity', installed: true, credentialPresent: true, version: '1.0.0' },
              ],
            }),
          ),
        );
      });
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as WSFrame<Record<string, unknown>>;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'models.poll') {
          const nowIso = new Date().toISOString();
          ws.send(
            JSON.stringify(
              createWSFrame(
                'models.report',
                {
                  hostId,
                  catalogs: [
                    {
                      harness: 'codex',
                      installed: true,
                      authenticated: false,
                      source: 'live_rpc',
                      defaultModel: 'gpt-5.4',
                      defaultEffort: 'high',
                      models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, defaultEffort: 'high' }],
                      probedAt: nowIso,
                    },
                    {
                      harness: 'claude',
                      installed: true,
                      authenticated: true,
                      source: 'live_rpc',
                      defaultModel: 'opus',
                      defaultEffort: 'high',
                      models: [{ id: 'opus', displayName: 'Opus', isDefault: true, defaultEffort: 'high' }],
                      probedAt: nowIso,
                    },
                    {
                      harness: 'antigravity',
                      installed: true,
                      authenticated: true,
                      source: 'error',
                      error: 'probe failed',
                      models: [],
                      probedAt: nowIso,
                    },
                  ],
                },
                { id: frame.id },
              ),
            ),
          );
        }
      });
    });

    await vi.waitFor(() => expect(server.hub.isHostOnline(hostId)).toBe(true));
    await vi.waitFor(async () => {
      const rows = await db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, hostId));
      return rows.some((r) => r.harness === 'codex') && rows.some((r) => r.harness === 'antigravity') ? rows : null;
    }, { timeout: 5000 });

    await db.insert(projects).values({
      id: 'prj_cat',
      hostId,
      name: 'catalog-repo',
      repoPath: '/repos/catalog',
      defaultBranch: 'main',
    });
    await db.insert(tasks).values({
      id: 't-cat-parent',
      projectId: 'prj_cat',
      hostId,
      title: 'catalog parent',
      status: 'running',
      mode: 'worktree',
      worktreePath: '/repos/.cc-worktrees/wt-parent',
      harness: 'claude',
      model: 'opus',
      effort: 'high',
    });

    async function mcpCall<T = Record<string, unknown>>(name: string, args: Record<string, unknown>) {
      const res = await fetch(`${server.url}/api/mcp`, {
        method: 'POST',
        headers: { ...apiHeaders, 'x-cc-task-id': 't-cat-parent' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      return (await res.json()) as { result?: { structuredContent?: T }; error?: { message?: string } };
    }

    const listed = await mcpCall<{
      hostOnline: boolean;
      subscriptions: Array<{
        subscriptionId: string;
        available: boolean;
        authenticated?: boolean | null;
        catalogSource?: string;
        verifiedOnHost?: boolean;
      }>;
    }>('list_agents', {});
    const subs = listed.result?.structuredContent?.subscriptions ?? [];
    expect(listed.result?.structuredContent?.hostOnline).toBe(true);
    expect(subs.find((s) => s.subscriptionId === 'native:codex')).toMatchObject({
      available: false,
      authenticated: false,
    });
    expect(subs.find((s) => s.subscriptionId === 'native:antigravity')).toMatchObject({
      available: false,
      catalogSource: 'cross_host_cache',
      verifiedOnHost: false,
    });
    expect(subs.find((s) => s.subscriptionId === 'native:claude')).toMatchObject({ available: true });

    const before = await db.select({ id: tasks.id }).from(tasks);
    for (const [args, reason] of [
      [{ harness: 'codex', model: 'gpt-5.4' }, 'MODEL_NOT_FOUND'],
      [{ harness: 'antigravity', model: 'ag-peer-model' }, 'MODEL_NOT_FOUND'],
    ] as const) {
      const result = await mcpCall('dispatch', {
        title: 'blocked by auth/cache',
        goal: 'test',
        ...args,
      });
      expect(result.error?.message).toContain('SUBSCRIPTION_UNAVAILABLE');
      expect(result.error?.message).toContain(reason);
    }
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(before.length);

    ws.close();
  });
});
