import {
  createWSFrame,
  type AttachmentPayload,
  type RuntimeChannelConfig,
  type WSFrame,
} from '@cc-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, or } from 'drizzle-orm';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { artifacts, hostEvents, projects, quotaStates, sessions, taskPlans, tasks } from '../src/db/schema.js';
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

describe('MCP Cross-Subscription Discovery & Dispatch from Regular Codex Sessions', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let projectId = '';
  let codexTaskId = '';
  let chCodexAltId = '';
  let chFactorySubId = '';

  const artifactWrites: Array<{ worktreePath: string; relPath: string; content: string; afterStart: boolean }> = [];
  const liveModelUpdates: Array<{ sessionId: string; model: string; effort: string; channelId?: string }> = [];
  const startedSessions: Array<{
    taskId: string;
    sessionId: string;
    harness: string;
    model: string;
    effort: string;
    initialPrompt: string;
    worktreePath: string;
    attachments?: AttachmentPayload[];
    channel?: RuntimeChannelConfig;
  }> = [];

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null }> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (sessionCookie && !headers.authorization) headers.cookie = sessionCookie;
    if (csrfToken && opts.method && !['GET', 'HEAD'].includes(opts.method) && !headers.authorization) {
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

  async function hostMcpCall<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    taskId = codexTaskId,
  ): Promise<{ status: number; result?: T; error?: { code: number; message: string } }> {
    const res = await apiJson<{ result?: T; error?: { code: number; message: string } }>(
      '/api/mcp/host',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deviceToken}`,
          ...(taskId ? { 'x-cc-task-id': taskId } : {}),
        },
        body: {
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 100_000),
          method,
          params,
        },
      },
    );
    return { status: res.status, result: res.data?.result, error: res.data?.error };
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-cross-sub-bootstrap',
      sessionSecret: 'test-cross-sub-secret-0123456789abcdef',
      publicOrigin: 'http://127.0.0.1',
    });

    const startRes = await apiJson<{ userId: string; totpSecret: string }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-cross-sub-bootstrap', username: 'owner', displayName: 'Owner' },
    });
    const code = generateTotpCode(startRes.data.totpSecret);
    const comp = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-cross-sub-bootstrap',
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
      body: { labelHint: 'MAC-MULTI-SUB' },
    });
    const pairResp = await fetch(`${server.url}/api/hosts/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.data.code,
        name: 'MAC-MULTI-SUB',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.22',
        defaultCloneRoot: '/Users/dev/repos',
      }),
    });
    const paired = (await pairResp.json()) as { hostId: string; deviceToken: string };
    hostId = paired.hostId;
    deviceToken = paired.deviceToken;

    let seq = 1;
    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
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
                    source: 'live_rpc',
                    defaultModel: 'gpt-5.4',
                    defaultEffort: 'high',
                    models: [
                      {
                        id: 'gpt-5.4',
                        displayName: 'GPT-5.4',
                        provider: 'openai',
                        efforts: ['low', 'medium', 'high', 'xhigh'],
                        defaultEffort: 'high',
                        isDefault: true,
                      },
                    ],
                    probedAt: nowIso,
                  },
                  {
                    harness: 'antigravity',
                    installed: true,
                    authenticated: true,
                    source: 'live_rpc',
                    defaultModel: 'gemini-4-carbon-high',
                    defaultEffort: 'high',
                    models: [
                      {
                        id: 'gemini-4-carbon-high',
                        displayName: 'Gemini 4 Carbon (High)',
                        provider: 'google',
                        efforts: ['high'],
                        defaultEffort: 'high',
                        isDefault: true,
                      },
                      {
                        id: 'claude-opus-5-5-high',
                        displayName: 'Claude Opus 5.5 (High)',
                        provider: 'anthropic',
                        efforts: ['high'],
                        defaultEffort: 'high',
                      },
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
                      {
                        id: 'opus',
                        displayName: 'Claude Opus (Alias)',
                        provider: 'anthropic',
                        efforts: ['low', 'medium', 'high', 'max'],
                        defaultEffort: 'high',
                        isDefault: true,
                      },
                      {
                        id: 'claude-opus-4-6',
                        displayName: 'Claude Opus 4.6',
                        provider: 'anthropic',
                        efforts: ['low', 'medium', 'high', 'max'],
                        defaultEffort: 'high',
                      },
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
                      {
                        id: 'claude-opus-4-6',
                        displayName: 'Opus 4.6',
                        provider: 'anthropic',
                        efforts: ['low', 'medium', 'high', 'max'],
                        defaultEffort: 'high',
                        isDefault: true,
                      },
                      {
                        id: 'gpt-5.4',
                        displayName: 'GPT-5.4',
                        provider: 'openai',
                        efforts: ['low', 'medium', 'high', 'xhigh'],
                        defaultEffort: 'medium',
                      },
                    ],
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
                  worktreePath: `/Users/dev/wt/${String(p.taskId)}`,
                  branchName: `agent/${String(p.taskId)}`,
                  baseBranch: String(p.baseBranch || 'main'),
                  mode: String(p.mode || 'worktree'),
                },
              },
              { id: frame.id },
            ),
          ),
        );
      } else if (frame.type === 'git.worktree.diff') {
        hostWs!.send(JSON.stringify(createWSFrame('git.response', {
          ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 },
        }, { id: frame.id })));
      } else if (frame.type === 'git.artifact.write') {
        const { worktreePath, relPath, content } = frame.payload;
        artifactWrites.push({
          worktreePath: String(worktreePath), relPath: String(relPath), content: String(content),
          afterStart: startedSessions.some((s) => s.worktreePath === worktreePath),
        });
        hostWs!.send(JSON.stringify(createWSFrame('git.response', {
          ok: true, data: { path: `${worktreePath}/.agents/task/${relPath}` },
        }, { id: frame.id })));
      } else if (frame.type === 'session.start') {
        const p = frame.payload;
        const entry = {
          taskId: String(p.taskId),
          sessionId: String(p.sessionId),
          harness: String(p.harness),
          model: String(p.model ?? ''),
          effort: String(p.effort ?? ''),
          initialPrompt: String(p.initialPrompt ?? ''),
          worktreePath: String(p.worktreePath),
          attachments: p.attachments as AttachmentPayload[] | undefined,
          channel: p.channel as RuntimeChannelConfig | undefined,
        };
        startedSessions.push(entry);
        if (entry.worktreePath.endsWith('/redirected')) {
          hostWs!.send(JSON.stringify(createWSFrame('session.response', {
            ok: false, error: 'WORKSPACE_PATH_FORBIDDEN: redirected workspace',
          }, { id: frame.id })));
          return;
        }
        hostWs!.send(
          JSON.stringify(
            createWSFrame(
              'session.response',
              {
                ok: true,
                data: { sessionId: entry.sessionId, externalThreadId: `ext_${entry.sessionId}` },
              },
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
                eventType: 'status',
                payload: { status: 'idle', externalThreadId: `ext_${entry.sessionId}` },
                ts: new Date().toISOString(),
              }),
            ),
          );
        }, 20);
      } else if (frame.type === 'session.set_permission' || frame.type === 'session.set_model' || frame.type === 'session.send') {
        if (frame.type === 'session.set_model') {
          const { sessionId, model, effort, channel } = frame.payload;
          liveModelUpdates.push({ sessionId, model, effort, channelId: channel?.channelId });
        }
        hostWs!.send(JSON.stringify(createWSFrame('session.response', {
          ok: true, data: { sessionId: frame.payload.sessionId },
        }, { id: frame.id })));
      } else if (frame.type === 'git.artifact.read') {
        hostWs!.send(JSON.stringify(createWSFrame('git.response', {
          ok: true, data: { exists: false },
        }, { id: frame.id })));
      } else if (frame.type === 'git.write_handoff') {
        hostWs!.send(JSON.stringify(createWSFrame('git.response', {
          ok: true, data: {},
        }, { id: frame.id })));
      }
    });

    await new Promise<void>((resolve, reject) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'MAC-MULTI-SUB',
              version: '0.4.22',
              os: 'darwin',
              arch: 'arm64',
              lastSeq: 0,
              capabilities: [
                'models.catalog',
                'channels.custom',
                'channels.bridge',
                'channels.factory_subscription',
                'mcp.inject',
              ],
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  credentialPresent: true,
                  version: '0.35.0',
                  binaryPath: '/opt/cc-host/bin/codex',
                  credentialDir: '/Users/dev/.codex',
                },
                { kind: 'antigravity', installed: true, credentialPresent: true, version: '1.2.0' },
                {
                  kind: 'claude',
                  installed: true,
                  credentialPresent: true,
                  version: '2.1.0',
                  binaryPath: '/opt/cc-host/bin/claude',
                  credentialDir: '/Users/dev/.claude',
                },
                { kind: 'droid', installed: true, credentialPresent: true, version: '0.200.0' },
                { kind: 'dsh', installed: false, credentialPresent: false, version: '' },
              ],
            }),
          ),
        );
        resolve();
      });
      hostWs!.once('error', reject);
    });

    await waitFor(async () => {
      const cats = await apiJson<{ items: Array<{ harness: string; models: unknown[] }> }>(
        `/api/models?hostId=${hostId}`,
      );
      const ag = cats.data.items.find((c) => c.harness === 'antigravity');
      return ag && ag.models.length > 0 ? ag : null;
    });

    const prj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'cross-sub-repo', repoPath: '/Users/dev/repos/cross-sub-repo', defaultBranch: 'main' },
    });
    projectId = prj.data.id;

    // Same-carrier second Codex subscription / channel
    const chCodex = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Codex Pro Team #2',
        slug: 'codex-alt',
        wireProtocol: 'openai_responses',
        carrierHarness: 'codex',
        authMode: 'bearer',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'tok_SECRET_CODEX_ALT_KEY',
        models: [
          {
            id: 'gpt-5.4-alt',
            displayName: 'GPT-5.4 Alt Team',
            efforts: ['medium', 'xhigh'],
            defaultEffort: 'xhigh',
            isDefault: true,
          },
        ],
      },
    });
    expect(chCodex.status).toBe(201);
    chCodexAltId = chCodex.data.id;

    // Second Factory Droid multi-account subscription channel
    const chFactory = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Factory 订阅账号 B',
        slug: 'factory-sub-2',
        wireProtocol: 'factory_subscription',
        carrierHarness: 'droid',
        authMode: 'bearer',
        baseUrl: 'https://api.factory.ai',
        apiKey: 'fk-SECRET-FACTORY-SUB-B',
        models: [],
      },
    });
    expect(chFactory.status).toBe(201);
    chFactorySubId = chFactory.data.id;

    // Seed non-secret subscription quota metadata for native subscriptions & Factory multi-account
    await server.dbHandle.db.insert(quotaStates).values([
      {
        id: 'quo_test_codex_1',
        hostId,
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 42,
        status: 'normal',
        source: 'active_rpc',
        detailJson: { accountEmail: 'codex-main@example.com', planType: 'pro' },
      },
      {
        id: 'quo_test_ag_1',
        hostId,
        harness: 'antigravity',
        modelKey: 'gemini-4-carbon-high',
        usedPercent: 18,
        status: 'normal',
        source: 'active_rpc',
        detailJson: { accountEmail: 'ag-sub@example.com', planType: 'ultra' },
      },
      {
        id: 'quo_test_factory_b',
        hostId,
        harness: 'droid',
        modelKey: `channel:${chFactorySubId}`,
        usedPercent: 12,
        status: 'normal',
        source: 'active_rpc',
        detailJson: {
          channelId: chFactorySubId,
          channelName: 'Factory 订阅账号 B',
          accountEmail: 'factory-b@example.com',
          factoryPools: {
            standard: { effectiveUsedPct: 12, exhausted: false, warning: false },
            core: { effectiveUsedPct: 5, exhausted: false, warning: false },
          },
        },
      },
    ]);

    // Create a REGULAR (non-orchestrator) Codex session task
    const createdCodex = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Regular Codex Chat',
        description: 'Starting a normal Codex task',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
      },
    });
    expect(createdCodex.status).toBe(201);
    codexTaskId = createdCodex.data.id;
    await waitFor(async () => startedSessions.find((s) => s.taskId === codexTaskId));
  }, 20_000);

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('returns cross-subscription MCP instructions on initialize and enriched schemas on tools/list', async () => {
    const init = await hostMcpCall<{
      protocolVersion: string;
      instructions?: string;
      serverInfo?: { name: string };
    }>('initialize', {});
    expect(init.status).toBe(200);
    expect(init.result?.serverInfo?.name).toBe('cc-agent-orchestrator');
    expect(init.result?.instructions).toContain('list_agents');
    expect(init.result?.instructions).toContain('spawn_agent');
    expect(init.result?.instructions).toContain('create_task');
    expect(init.result?.instructions).toContain('dispatch');

    const listed = await hostMcpCall<{
      tools: Array<{
        name: string;
        description: string;
        inputSchema: { required?: string[]; properties?: Record<string, unknown> };
      }>;
    }>('tools/list', {});
    expect(listed.status).toBe(200);

    const listAgentsTool = listed.result?.tools.find((t) => t.name === 'list_agents');
    expect(listAgentsTool?.description).toContain('订阅');
    expect(listAgentsTool?.description).toContain('模型');

    const createTaskTool = listed.result?.tools.find((t) => t.name === 'create_task');
    expect(createTaskTool?.inputSchema.required).toEqual(['title']);
    expect(createTaskTool?.inputSchema.properties).toHaveProperty('channelId');
    expect(createTaskTool?.inputSchema.properties).toHaveProperty('prompt');
    expect(createTaskTool?.inputSchema.properties).toHaveProperty('effort');

    const dispatchTool = listed.result?.tools.find((t) => t.name === 'dispatch');
    expect(dispatchTool?.inputSchema.required).toEqual(['title', 'goal']);
    expect(dispatchTool?.inputSchema.properties).toHaveProperty('channelId');
  });

  it('exposes all native subscription model catalogs, multi-account channels, account metadata, and zero secrets via list_agents', async () => {
    const res = await hostMcpCall<{
      structuredContent: {
        hostId: string;
        currentSession: { taskId: string; projectId: string; harness: string; channelId: string | null; model: string };
        subscriptions: Array<{
          subscriptionId: string;
          kind: string;
          harness: string;
          channelId: string | null;
          available: boolean;
          isCurrentSubscription: boolean;
          defaultModel: string | null;
          models: Array<{ id: string }>;
          account?: { accountEmail?: string; planType?: string };
          quota?: { remainingPercent?: number | null; status?: string } | null;
        }>;
        nativeCatalogs: Array<{ harness: string; installed: boolean; models: Array<{ id: string }> }>;
        customChannels: Array<{ id: string; slug: string; models: Array<{ id: string }> }>;
        harnesses: string[];
        dispatchGuide: string;
      };
    }>('tools/call', { name: 'list_agents', arguments: {} });

    expect(res.status).toBe(200);
    const out = res.result!.structuredContent;
    const rawJson = JSON.stringify(out);
    expect(rawJson).not.toContain('tok_SECRET_CODEX_ALT_KEY');
    expect(rawJson).not.toContain('fk-SECRET-FACTORY-SUB-B');
    expect(rawJson).not.toContain('relay.example.com');
    expect(rawJson).not.toContain('/opt/cc-host/bin/codex');
    expect(rawJson).not.toContain('/Users/dev/.codex');
    expect(rawJson).not.toContain('credentialDir');

    const listedHosts = await hostMcpCall<{
      structuredContent: { hosts: Array<{ id: string; clis: Array<Record<string, unknown>> }> };
    }>('tools/call', { name: 'list_hosts', arguments: {} });
    const hostsJson = JSON.stringify(listedHosts);
    expect(hostsJson).not.toMatch(/credentialDir|binaryPath|\/opt\/cc-host|\/Users\/dev\/\.codex/);
    expect(listedHosts.result?.structuredContent.hosts.find((h) => h.id === hostId)?.clis).toEqual(
      expect.arrayContaining([
        { kind: 'codex', installed: true, version: '0.35.0', credentialPresent: true },
        { kind: 'claude', installed: true, version: '2.1.0', credentialPresent: true },
      ]),
    );

    expect(out.hostId).toBe(hostId);
    expect(out.currentSession).toMatchObject({
      taskId: codexTaskId,
      projectId,
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
    });

    const codexSub = out.subscriptions.find((s) => s.subscriptionId === 'native:codex');
    expect(codexSub?.isCurrentSubscription).toBe(true);
    expect(codexSub?.account?.accountEmail).toBe('codex-main@example.com');
    expect(codexSub?.quota?.remainingPercent).toBe(58);

    const agSub = out.subscriptions.find((s) => s.subscriptionId === 'native:antigravity');
    expect(agSub?.isCurrentSubscription).toBe(false);
    expect(agSub?.available).toBe(true);
    expect(agSub?.defaultModel).toBe('gemini-4-carbon-high');
    expect(agSub?.models.map((m) => m.id)).toEqual(['gemini-4-carbon-high', 'claude-opus-5-5-high']);
    expect(agSub?.account?.accountEmail).toBe('ag-sub@example.com');
    expect(agSub?.quota?.remainingPercent).toBe(82);

    const claudeSub = out.subscriptions.find((s) => s.subscriptionId === 'native:claude');
    expect(claudeSub?.models.map((m) => m.id)).toEqual(['opus', 'claude-opus-4-6']);

    const codexAltSub = out.subscriptions.find((s) => s.channelId === chCodexAltId);
    expect(codexAltSub?.kind).toBe('custom_channel');
    expect(codexAltSub?.harness).toBe('codex');
    expect(codexAltSub?.defaultModel).toBe('gpt-5.4-alt');

    const factorySub = out.subscriptions.find((s) => s.channelId === chFactorySubId);
    expect(factorySub?.kind).toBe('factory_subscription');
    expect(factorySub?.harness).toBe('droid');
    expect(factorySub?.models.length).toBeGreaterThan(0);
    expect(factorySub?.account?.accountEmail).toBe('factory-b@example.com');

    expect(out.harnesses).toContain('antigravity');
    expect(out.nativeCatalogs.find((c) => c.harness === 'dsh')?.installed).toBe(false);
    expect(out.dispatchGuide).toContain('create_task');
  });

  it('rejects out-of-scope directories and models before task creation or host session start', async () => {
    const db = server.dbHandle.db;
    const before = await db.select({ id: tasks.id }).from(tasks);
    const starts = startedSessions.length;
    for (const [name, args, reason] of [
      ['dispatch', { cwd: '/Users/dev/repos/another-project' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: '../.ssh' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: '  ' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: null }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: '/Users/dev/repos/cross-sub-repo/.git' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: 'src/.ssh' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: '/Users/dev/repos/cross-sub-repo/../cross-sub-repo-evil' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: '/Users/dev/repos/.cc-worktrees/unregistered-t-1' }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { cwd: 123 }, 'WORKSPACE_PATH_FORBIDDEN'],
      ['dispatch', { role: 'tester' }, 'INVALID_ROLE'],
      ['dispatch', { role: '__proto__' }, 'INVALID_ROLE'],
      ['dispatch', { role: 123 }, 'INVALID_ROLE'],
      ['dispatch', { model: 'gemini-4-carbon' }, 'MODEL_NOT_FOUND'],
      ['dispatch', { model: '   ' }, 'MODEL_NOT_FOUND'],
      ['dispatch', { model: 123 }, 'MODEL_NOT_FOUND'],
      ['dispatch', { harness: 'bogus' }, 'RESOURCE_NOT_FOUND'],
      ['dispatch', { harness: 42 }, 'RESOURCE_NOT_FOUND'],
      ['dispatch', { channelId: 'native:bogus' }, 'RESOURCE_NOT_FOUND'],
      ['dispatch', { channelId: 'missing-channel' }, 'missing-channel'],
      ['dispatch', { harness: 'antigravity', model: 'gpt-5.4' }, 'MODEL_NOT_FOUND'],
      ['dispatch', { channelId: 'native:antigravity', harness: 'claude', model: 'opus' }, 'MODEL_NOT_FOUND'],
      ['dispatch', { channelId: 'codex-alt', model: 'gpt-5.4' }, 'MODEL_NOT_FOUND'],
      ['create_task', { harness: 'codex', model: 'unknown-id' }, 'MODEL_NOT_FOUND'],
      ['create_task', { role: 'tester' }, 'INVALID_ROLE'],
      ['create_task', { model: 42 }, 'MODEL_NOT_FOUND'],
      ['create_task', { harness: 'bogus' }, 'RESOURCE_NOT_FOUND'],
      ['create_task', { channelId: 'native:bogus' }, 'RESOURCE_NOT_FOUND'],
      ['create_task', { channelId: 'missing-channel' }, 'missing-channel'],
      ['create_task', { channelId: 'native:codex', model: 'gpt-5.4-alt' }, 'MODEL_NOT_FOUND'],
      ['create_task', { channelId: chCodexAltId, model: 'GPT-5.4 Alt Team' }, 'MODEL_NOT_FOUND'],
    ] as const) {
      const result = await hostMcpCall('tools/call', {
        name, arguments: { title: 'Rejected task', goal: 'test', ...args },
      });
      expect(result.error?.message, JSON.stringify(args)).toContain(reason);
    }
    for (const [args, reason] of [
      [{ parentTaskId: codexTaskId, cwd: '../.ssh' }, 'WORKSPACE_PATH_FORBIDDEN'],
      [{ parentTaskId: codexTaskId, model: 'no-such-model' }, 'MODEL_NOT_FOUND'],
    ] as const) {
      const result = await hostMcpCall('tools/call', {
        name: 'dispatch',
        arguments: { title: 'Rejected headerless task', goal: 'test', ...args },
      }, '');
      expect(result.error?.message, JSON.stringify(args)).toContain(reason);
    }
    expect(await db.select({ id: tasks.id }).from(tasks)).toEqual(before);
    expect(startedSessions).toHaveLength(starts);
  });

  it('checks explicit message models in the actual destination subscription before updating or switching', async () => {
    const db = server.dbHandle.db;
    const worktreePath = '/Users/dev/repos/cross-sub-repo';
    const callerId = 'w9-send-caller';
    const targetTaskId = 'w9-send-target';
    await db.insert(tasks).values({
      id: callerId, projectId, hostId, title: 'W9 caller', permissionLevel: 'full_auto',
    });
    const [original] = await db.insert(tasks).values({
      id: targetTaskId, projectId, hostId, title: 'W9 target', status: 'review', mode: 'main_dir',
      worktreePath, harness: 'codex', channelId: chCodexAltId, model: 'gpt-5.4-alt', effort: 'low',
    }).returning();
    const send = (args: Record<string, unknown>, taskId = targetTaskId) => hostMcpCall<{
      structuredContent: { harness: string; model: string; switched: boolean };
    }>('tools/call', {
      name: 'send_task_message', arguments: { targetTaskId: taskId, prompt: 'Review the result', ...args },
    }, callerId);
    const before = startedSessions.length;
    for (const args of [
      { model: 'gpt-5.4' }, // Found on native Codex only, while the target uses the alternate channel.
      { channelId: 'native:codex', model: 'gpt-5.4-alt' },
      { harness: 'claude', model: 'gpt-5.4-alt' },
      { harness: 'antigravity', channelId: 'codex-alt', model: 'gpt-5.4-alt' },
      { model: '   ' },
    ]) {
      expect((await send(args)).error?.message).toContain('MODEL_NOT_FOUND');
    }
    expect((await db.select().from(tasks).where(eq(tasks.id, targetTaskId)))[0]).toEqual(original);
    expect(await db.select().from(sessions).where(eq(sessions.taskId, targetTaskId))).toHaveLength(0);
    expect(startedSessions).toHaveLength(before);

    const sent = await send({ model: 'gpt-5.4-alt', effort: 'max' });
    expect(sent.error).toBeUndefined();
    expect(sent.result?.structuredContent).toMatchObject({ harness: 'codex', model: 'gpt-5.4-alt', switched: false });
    const live = startedSessions.at(-1);
    expect(live).toMatchObject({ taskId: targetTaskId, harness: 'codex', model: 'gpt-5.4-alt', effort: 'xhigh' });
    expect((await db.select().from(tasks).where(eq(tasks.id, targetTaskId)))[0])
      .toMatchObject({ channelId: chCodexAltId, model: 'gpt-5.4-alt', effort: 'xhigh' });

    await waitFor(async () => {
      const [session] = await db.select().from(sessions).where(eq(sessions.taskId, targetTaskId));
      return session?.status === 'idle' ? session.id : undefined;
    });
    const updated = await send({ model: 'gpt-5.4-alt', effort: 'low' });
    expect(updated.error).toBeUndefined();
    expect(updated.result?.structuredContent).toMatchObject({ model: 'gpt-5.4-alt', switched: false });
    expect(liveModelUpdates.at(-1)).toMatchObject({
      sessionId: live?.sessionId, channelId: chCodexAltId, model: 'gpt-5.4-alt', effort: 'medium',
    });

    const switchTaskId = 'w9-send-switch';
    await db.insert(tasks).values({
      id: switchTaskId, projectId, hostId, title: 'W9 switch', status: 'review', mode: 'main_dir',
      worktreePath, harness: 'codex', model: 'gpt-5.4', effort: 'high',
    });
    const switched = await send({ channelId: 'codex-alt', model: 'gpt-5.4-alt', effort: 'max' }, switchTaskId);
    expect(switched.error).toBeUndefined();
    expect(switched.result?.structuredContent)
      .toMatchObject({ harness: 'codex', channelId: chCodexAltId, model: 'gpt-5.4-alt', switched: true });
    expect(startedSessions.find((entry) => entry.taskId === switchTaskId))
      .toMatchObject({ harness: 'codex', model: 'gpt-5.4-alt', effort: 'xhigh', channel: { channelId: chCodexAltId } });
  });

  it('validates all MCP plan executors before saving a plan or starting any step', async () => {
    const db = server.dbHandle.db;
    const starts = startedSessions.length;
    const valid = { title: 'Review', goal: 'Review', harness: 'antigravity', model: 'claude-opus-5-5-high' };
    for (const [step, reason] of [
      [{ model: 'made-up' }, 'MODEL_NOT_FOUND'],
      [{ model: 123 }, 'MODEL_NOT_FOUND'],
      [{ harness: 'unknown' }, 'RESOURCE_NOT_FOUND'],
      [{ harness: 'codex', model: valid.model }, 'MODEL_NOT_FOUND'],
    ] as const) {
      const result = await hostMcpCall('tools/call', {
        name: 'submit_plan', arguments: { steps: [valid, { ...valid, ...step }], requireApproval: false },
      });
      expect(result.error?.message).toContain(reason);
    }
    expect(await db.select().from(taskPlans).where(eq(taskPlans.taskId, codexTaskId))).toEqual([]);
    expect(startedSessions).toHaveLength(starts);
  });

  it('validates approval-required plans and persists cross-subscription plan bindings', async () => {
    const db = server.dbHandle.db;
    const parent = 't-plan-parent';
    await db.insert(tasks).values({
      id: parent, projectId, hostId, title: 'Plan parent', status: 'running',
      harness: 'codex', model: 'gpt-5.4', effort: 'high',
    });
    const validStep = { title: 'Review', goal: 'Review', harness: 'antigravity', model: 'claude-opus-5-5-high' };
    const startsBefore = startedSessions.length;
    for (const [step, reason] of [
      [{ model: 'made-up' }, 'MODEL_NOT_FOUND'],
      [{ model: '   ' }, 'MODEL_NOT_FOUND'],
      [{ model: 123 }, 'MODEL_NOT_FOUND'],
      [{ harness: 'unknown' }, 'RESOURCE_NOT_FOUND'],
      [{ harness: 123 }, 'RESOURCE_NOT_FOUND'],
    ] as const) {
      const result = await hostMcpCall('tools/call', {
        name: 'submit_plan', arguments: { steps: [validStep, { ...validStep, ...step }] },
      }, parent);
      expect(result.error?.message, JSON.stringify(step)).toContain(reason);
    }
    expect(await db.select().from(taskPlans).where(eq(taskPlans.taskId, parent))).toEqual([]);
    expect(startedSessions).toHaveLength(startsBefore);

    const steps = [
      { title: 'Native Antigravity', goal: 'Audit', harness: 'antigravity', model: 'claude-opus-5-5-high', effort: 'low' },
      { title: 'Alt Codex Channel', goal: 'Bench', harness: 'codex', channelId: 'codex-alt', model: 'gpt-5.4-alt' },
    ];
    const pending = await hostMcpCall<{
      structuredContent: { status: string; steps: Array<Record<string, unknown>> };
    }>('tools/call', {
      name: 'submit_plan', arguments: { steps, requireApproval: true },
    }, parent);
    expect(pending.error).toBeUndefined();
    expect(pending.result?.structuredContent.status).toBe('pending_review');
    const [pendingRow] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, parent));
    expect(pendingRow?.status).toBe('pending_review');
    expect(pendingRow?.stepsJson).toMatchObject([
      { harness: 'antigravity', channelId: null, model: 'claude-opus-5-5-high', effort: 'high' },
      { harness: 'codex', channelId: chCodexAltId, model: 'gpt-5.4-alt' },
    ]);
    expect((await db.select().from(tasks).where(eq(tasks.id, parent)))[0]?.status).toBe('plan_review');
    expect(startedSessions).toHaveLength(startsBefore);

    const approved = await hostMcpCall<{
      structuredContent: { status: string; dispatchedSubtaskIds: string[] };
    }>('tools/call', {
      name: 'submit_plan', arguments: { steps, requireApproval: false },
    }, parent);
    expect(approved.error?.message).toContain('PLAN_CONFLICT');
    const consent = await apiJson<{ status: string; dispatchedSubtaskIds: string[] }>(
      `/api/tasks/${parent}/plan/approve`, {
        method: 'POST', body: { expectedUpdatedAt: pendingRow!.updatedAt.toISOString() },
      },
    );
    expect(consent.status).toBe(200);
    expect(consent.data.status).toBe('approved');
    const dispatched = consent.data.dispatchedSubtaskIds;
    expect(dispatched).toHaveLength(2);
    await waitFor(async () => dispatched.every((id) => startedSessions.some((s) => s.taskId === id)));
    const nativeStart = startedSessions.find((s) => s.taskId === dispatched[0]);
    const channelStart = startedSessions.find((s) => s.taskId === dispatched[1]);
    expect(nativeStart).toMatchObject({ harness: 'antigravity', model: 'claude-opus-5-5-high', effort: 'high' });
    expect(nativeStart?.channel).toBeUndefined();
    expect(channelStart).toMatchObject({ harness: 'codex', model: 'gpt-5.4-alt' });
    expect(channelStart?.channel?.channelId).toBe(chCodexAltId);
    const children = await db.select().from(tasks).where(eq(tasks.parentTaskId, parent));
    expect(children.map((child) => child.id).sort()).toEqual([...dispatched].sort());
  });

  it('defers adopted image previews until the host accepts the workspace and rolls back a rejected child', async () => {
    const db = server.dbHandle.db;
    const parent = 't-image-parent';
    const image = {
      name: 'design.png', mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    };
    await db.insert(tasks).values({ id: parent, projectId, hostId, title: 'Design parent' });
    await db.insert(artifacts).values({
      id: 'art-adopted-design', taskId: parent, title: 'Design', kind: 'image', filePath: image.name,
      mimeType: image.mimeType, metaJson: { status: 'adopted', dataBase64: image.dataBase64 },
    });
    const dispatch = (cwd: string) => hostMcpCall<{ structuredContent: { subtaskId: string } }>('tools/call', {
      name: 'dispatch', arguments: { title: 'Design', goal: 'Test', cwd, model: 'gpt-5.4' },
    }, parent);
    const result = await dispatch('redirected');
    expect(result.error).toMatchObject({ code: -32000, message: expect.stringContaining('WORKSPACE_PATH_FORBIDDEN') });
    const { taskId, sessionId, worktreePath, attachments } = startedSessions.at(-1)!;
    expect(attachments).toEqual([image]);
    expect(artifactWrites.filter((write) => write.worktreePath === worktreePath)).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, taskId))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.taskId, taskId))).toEqual([]);
    expect(await db.select().from(hostEvents).where(or(eq(hostEvents.taskId, taskId), eq(hostEvents.sessionId, sessionId)))).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, parent))).toHaveLength(1);

    const allowed = await dispatch('design-src');
    expect(allowed.error).toBeUndefined();
    const accepted = startedSessions.find((s) => s.taskId === allowed.result!.structuredContent.subtaskId)!;
    expect(accepted.attachments).toEqual([image]);
    const writes = artifactWrites.filter((write) => write.worktreePath === accepted.worktreePath);
    expect(writes).toMatchObject([{ content: image.dataBase64, afterStart: true }]);
    const messages = await db.select().from(hostEvents).where(eq(hostEvents.sessionId, accepted.sessionId));
    expect(messages.filter((event) => event.eventType === 'message').map((event) => event.payloadJson))
      .toMatchObject([{
        role: 'user', text: accepted.initialPrompt,
        attachments: [{ name: image.name, savedRelPath: `.agents/task/${writes[0]!.relPath}` }],
      }]);
  });

  it('keeps concurrent queued directories distinct and rechecks a cancelled worktree before starting', async () => {
    const db = server.dbHandle.db;
    const repo = '/Users/dev/repos/queue';
    const root = '/Users/dev/repos/.cc-worktrees/queue-t-parent';
    const parent = 't-queue-parent';
    await db.insert(projects).values({ id: 'prj_queue', hostId, name: 'queue', repoPath: repo, maxConcurrentTasks: 1 });
    await db.insert(tasks).values({
      id: parent, projectId: 'prj_queue', hostId, title: 'parent', status: 'running', mode: 'worktree', worktreePath: root,
    });
    const dispatch = (cwd: string) => hostMcpCall<{ structuredContent: { subtaskId: string; status: string } }>('tools/call', {
      name: 'dispatch', arguments: { title: 'Queue', goal: 'Test', cwd, harness: 'codex', model: 'gpt-5.4' },
    }, parent);
    const paths = [`${root}/src`, `${repo}/src`, `${repo}/lib`];
    const queued = await Promise.all(paths.map(dispatch));
    const ids = queued.map((res) => res.result!.structuredContent.subtaskId);
    const children = () => db.select().from(tasks).where(eq(tasks.parentTaskId, parent));
    const before = await children();
    for (const [i, id] of ids.entries()) {
      expect(before.find((t) => t.id === id)).toMatchObject({
        status: 'queued', mode: 'main_dir', worktreePath: paths[i],
        sourceRefJson: expect.objectContaining({ customCwd: paths[i] }),
      });
    }
    await db.update(projects).set({ maxConcurrentTasks: null }).where(eq(projects.id, 'prj_queue'));
    expect((await apiJson(`/api/tasks/${parent}/cancel`, { method: 'POST' })).status).toBe(200);
    await waitFor(async () => {
      const rows = await children();
      return rows.every((row) => row.status !== 'queued') && ids.slice(1).every((id) => startedSessions.some((s) => s.taskId === id))
        ? rows : null;
    });
    const afterRows = await children();
    expect(afterRows.find((t) => t.id === ids[0])?.status).toBe('failed');
    expect(startedSessions.some((s) => s.taskId === ids[0])).toBe(false);
    for (const [i, id] of ids.entries()) {
      if (i > 0) {
        expect(startedSessions.filter((s) => s.taskId === id).map((s) => s.worktreePath)).toEqual([paths[i]]);
        expect(afterRows.find((t) => t.id === id)?.worktreePath).toBe(paths[i]);
      }
    }
    expect((await dispatch(root)).error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
  });

  it('rejects queued directory drift and preserves a legacy custom directory on dequeue', async () => {
    const db = server.dbHandle.db;
    const repo = '/Users/dev/repos/queue-drift';
    const parent = 't-drift-parent';
    await db.insert(projects).values({
      id: 'prj_drift', hostId, name: 'drift', repoPath: repo, maxConcurrentTasks: 1,
    });
    await db.insert(tasks).values({
      id: parent, projectId: 'prj_drift', hostId, title: 'parent', status: 'running',
      mode: 'worktree', worktreePath: '/Users/dev/repos/.cc-worktrees/drift-t-parent',
    });
    const dispatch = (cwd: string) => hostMcpCall<{ structuredContent: { subtaskId: string; status: string } }>('tools/call', {
      name: 'dispatch', arguments: { title: 'Drift', goal: 'Test', cwd, harness: 'codex', model: 'gpt-5.4' },
    }, parent);
    const queued = await dispatch(`${repo}/safe`);
    expect(queued.error).toBeUndefined();
    const driftId = queued.result!.structuredContent.subtaskId;
    const [queuedRow] = await db.select().from(tasks).where(eq(tasks.id, driftId));
    expect(queuedRow).toMatchObject({
      status: 'queued', mode: 'main_dir', worktreePath: `${repo}/safe`,
      sourceRefJson: expect.objectContaining({ customCwd: `${repo}/safe` }),
    });
    // Simulate a drifted queued row whose worktreePath was overwritten with the project root.
    await db.update(tasks).set({ worktreePath: repo }).where(eq(tasks.id, driftId));
    // Legacy queued subtask whose custom directory was stored only in worktreePath/mode.
    await db.insert(tasks).values({
      id: 't-drift-legacy', projectId: 'prj_drift', hostId, parentTaskId: parent,
      title: 'Legacy', description: 'Legacy queue', status: 'queued', mode: 'main_dir',
      worktreePath: `${repo}/legacy`, harness: 'codex', model: 'gpt-5.4', effort: 'high', queueOrder: 99,
    });
    await db.update(projects).set({ maxConcurrentTasks: null }).where(eq(projects.id, 'prj_drift'));
    expect((await apiJson(`/api/tasks/${parent}/cancel`, { method: 'POST' })).status).toBe(200);
    await waitFor(async () => {
      const [drift] = await db.select().from(tasks).where(eq(tasks.id, driftId));
      const [legacy] = await db.select().from(tasks).where(eq(tasks.id, 't-drift-legacy'));
      return drift?.status === 'failed' && legacy && legacy.status !== 'queued' && legacy.status !== 'failed' &&
        startedSessions.some((s) => s.taskId === 't-drift-legacy') ? { drift, legacy } : null;
    });
    const [driftAfter] = await db.select().from(tasks).where(eq(tasks.id, driftId));
    expect(driftAfter?.status).toBe('failed');
    expect(startedSessions.some((s) => s.taskId === driftId)).toBe(false);
    const [legacyAfter] = await db.select().from(tasks).where(eq(tasks.id, 't-drift-legacy'));
    expect(legacyAfter?.worktreePath).toBe(`${repo}/legacy`);
    expect(['running', 'review']).toContain(legacyAfter?.status);
    expect(startedSessions.filter((s) => s.taskId === 't-drift-legacy').map((s) => s.worktreePath)).toEqual([`${repo}/legacy`]);
  });

  it('filters cancelled worktrees while accepting an active registered worktree before dispatch', async () => {
    const db = server.dbHandle.db;
    const repo = '/Users/dev/repos/filter-repo';
    const activeRoot = '/Users/dev/repos/.cc-worktrees/filter-t-active';
    const cancelledRoot = '/Users/dev/repos/.cc-worktrees/filter-t-cancelled';
    await db.insert(projects).values({ id: 'prj_filter', hostId, name: 'filter', repoPath: repo });
    await db.insert(tasks).values([
      { id: 't-filter-parent', projectId: 'prj_filter', hostId, title: 'parent', status: 'running', mode: 'main_dir', worktreePath: repo },
      { id: 't-filter-active', projectId: 'prj_filter', hostId, title: 'active', status: 'completed', mode: 'worktree', worktreePath: activeRoot },
      { id: 't-filter-cancelled', projectId: 'prj_filter', hostId, title: 'cancelled', status: 'cancelled', mode: 'worktree', worktreePath: cancelledRoot },
    ]);
    const dispatch = (cwd: string) => hostMcpCall<{ structuredContent: { subtaskId: string } }>('tools/call', {
      name: 'dispatch', arguments: { title: 'Filter', goal: 'Test', cwd, harness: 'codex', model: 'gpt-5.4' },
    }, 't-filter-parent');
    const allowed = await dispatch(`${activeRoot}/src`);
    expect(allowed.error).toBeUndefined();
    const childId = allowed.result!.structuredContent.subtaskId;
    const started = await waitFor(async () => startedSessions.find((s) => s.taskId === childId));
    expect(started.worktreePath).toBe(`${activeRoot}/src`);
    const before = await db.select({ id: tasks.id }).from(tasks);
    const starts = startedSessions.length;
    for (const cwd of [cancelledRoot, `${cancelledRoot}/src`]) {
      const rejected = await dispatch(cwd);
      expect(rejected.error?.message, cwd).toContain('WORKSPACE_PATH_FORBIDDEN');
    }
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(before.length);
    expect(startedSessions).toHaveLength(starts);
  });

  it('returns WORKSPACE_PATH_FORBIDDEN for missing canonical project paths without creating an orphan task', async () => {
    const db = server.dbHandle.db;
    await db.insert(projects).values({ id: 'prj_empty_repo', hostId, name: 'empty', repoPath: '  ' });
    await db.insert(tasks).values({
      id: 't-empty-parent', projectId: 'prj_empty_repo', hostId, title: 'empty parent',
      status: 'running', mode: 'main_dir', worktreePath: null,
    });
    const before = await db.select({ id: tasks.id }).from(tasks);
    const result = await hostMcpCall('tools/call', {
      name: 'dispatch', arguments: { title: 'Empty', goal: 'Test', cwd: 'src', harness: 'codex', model: 'gpt-5.4' },
    }, 't-empty-parent');
    expect(result.error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(before.length);
  });

  it('allows a registered app worktree but rejects the same host’s app-admin worktree before dispatch', async () => {
    const db = server.dbHandle.db;
    const base = '/Users/dev/repos';
    const appRoot = `${base}/.cc-worktrees/app-t-1`;
    const adminRoot = `${base}/.cc-worktrees/app-admin-t-2`;
    await db.insert(projects).values([
      { id: 'prj_app', hostId, name: 'app', repoPath: `${base}/app` },
      { id: 'prj_app_admin', hostId, name: 'app-admin', repoPath: `${base}/app-admin` },
    ]);
    await db.insert(tasks).values([
      { id: 't-1', projectId: 'prj_app', hostId, title: 'app', mode: 'worktree', worktreePath: appRoot },
      { id: 't-2', projectId: 'prj_app_admin', hostId, title: 'app-admin', mode: 'worktree', worktreePath: adminRoot },
    ]);
    const dispatch = (cwd: string) => hostMcpCall<{ structuredContent: { subtaskId: string } }>('tools/call', {
      name: 'dispatch',
      arguments: { cwd, title: 'worktree check', goal: 'test', harness: 'codex', model: 'gpt-5.4' },
    }, 't-1');
    const allowed = await dispatch(`${appRoot}/src`);
    expect(allowed.error).toBeUndefined();
    const childId = allowed.result!.structuredContent.subtaskId;
    await waitFor(async () => startedSessions.find((s) => s.taskId === childId));
    const before = await db.select({ id: tasks.id, worktreePath: tasks.worktreePath }).from(tasks);
    expect(before.find((t) => t.id === childId)?.worktreePath).toBe(`${appRoot}/src`);
    const starts = startedSessions.length;
    for (const cwd of [adminRoot, `${adminRoot}/src`]) {
      expect((await dispatch(cwd)).error?.message).toContain('WORKSPACE_PATH_FORBIDDEN');
    }
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(before.length);
    expect(startedSessions).toHaveLength(starts);
  });

  it('dispatches tasks from a Codex session to another native subscription, inferred model, same-carrier channel slug, and Factory subscription channel', async () => {
    // 1. Explicit harness='antigravity' without role or model -> auto-picks live Antigravity default model & channelId=null
    const d1 = await hostMcpCall<{
      structuredContent: { subtaskId: string; harness: string; channelId: string | null; model: string; effort: string };
    }>('tools/call', {
      name: 'dispatch',
      arguments: {
        title: 'Antigravity 跨订阅子任务',
        goal: '使用 Antigravity 官方订阅审查接口设计',
        harness: 'antigravity',
        effort: 'low',
      },
    });
    expect(d1.status).toBe(200);
    expect(d1.result?.structuredContent?.harness).toBe('antigravity');
    expect(d1.result?.structuredContent?.channelId).toBeNull();
    expect(d1.result?.structuredContent?.model).toBe('gemini-4-carbon-high');
    expect(d1.result?.structuredContent?.effort).toBe('high');

    const start1 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === d1.result!.structuredContent.subtaskId),
    );
    expect(start1.harness).toBe('antigravity');
    expect(start1.model).toBe('gemini-4-carbon-high');
    expect(start1.effort).toBe('high');
    expect(start1.channel).toBeUndefined();

    // 2. Model-only dispatch ('claude-opus-5-5-high') without harness -> auto-infers Antigravity native subscription
    const d2 = await hostMcpCall<{
      structuredContent: { subtaskId: string; harness: string; channelId: string | null; model: string };
    }>('tools/call', {
      name: 'dispatch',
      arguments: {
        title: '按模型名自动反推订阅',
        goal: '使用 claude-opus-5-5-high 完成架构评审',
        model: 'claude-opus-5-5-high',
      },
    });
    expect(d2.status).toBe(200);
    expect(d2.result?.structuredContent?.harness).toBe('antigravity');
    expect(d2.result?.structuredContent?.channelId).toBeNull();
    expect(d2.result?.structuredContent?.model).toBe('claude-opus-5-5-high');

    // 3. Same-carrier ('codex') second subscription referenced by channel slug -> NOT overwritten by parent channelId=null!
    const d3 = await hostMcpCall<{
      structuredContent: { subtaskId: string; harness: string; channelId: string | null; model: string };
    }>('tools/call', {
      name: 'dispatch',
      arguments: {
        title: '同引擎另一订阅渠道派发',
        goal: '使用第二 Codex 渠道执行测试',
        harness: 'codex',
        channelId: 'codex-alt',
        model: 'gpt-5.4-alt',
      },
    });
    expect(d3.status).toBe(200);
    expect(d3.result?.structuredContent?.harness).toBe('codex');
    expect(d3.result?.structuredContent?.channelId).toBe(chCodexAltId);
    expect(d3.result?.structuredContent?.model).toBe('gpt-5.4-alt');

    const start3 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === d3.result!.structuredContent.subtaskId),
    );
    expect(start3.channel?.channelId).toBe(chCodexAltId);
    expect(start3.model).toBe('gpt-5.4-alt');

    // 4. Factory multi-account subscription referenced via `channel:<id>` prefix without harness -> launches Droid with factory_subscription
    const d4 = await hostMcpCall<{
      structuredContent: { subtaskId: string; harness: string; channelId: string | null; model: string };
    }>('tools/call', {
      name: 'dispatch',
      arguments: {
        title: 'Factory 订阅账号 B 子任务',
        goal: '使用 Factory 订阅账号 B 执行重构',
        channelId: `channel:${chFactorySubId}`,
      },
    });
    expect(d4.status).toBe(200);
    expect(d4.result?.structuredContent?.harness).toBe('droid');
    expect(d4.result?.structuredContent?.channelId).toBe(chFactorySubId);

    const start4 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === d4.result!.structuredContent.subtaskId),
    );
    expect(start4.harness).toBe('droid');
    expect(start4.channel?.channelId).toBe(chFactorySubId);
    expect(start4.channel?.wireProtocol).toBe('factory_subscription');

    // 5. Headerless MCP call resolves an own-host parent explicitly and validates its exact model
    const d5 = await hostMcpCall<{
      structuredContent: { subtaskId: string; harness: string; channelId: string | null; model: string; effort: string };
    }>('tools/call', {
      name: 'dispatch',
      arguments: {
        parentTaskId: codexTaskId,
        title: '无请求头显式父任务派发',
        goal: '使用 Claude 原生订阅执行任务',
        harness: 'claude',
        model: 'opus',
      },
    }, '');
    expect(d5.status).toBe(200);
    expect(d5.result?.structuredContent).toMatchObject({
      harness: 'claude',
      channelId: null,
      model: 'opus',
      effort: 'high',
    });
    const start5 = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === d5.result!.structuredContent.subtaskId),
    );
    expect(start5.harness).toBe('claude');
    expect(start5.model).toBe('opus');
    expect(start5.channel).toBeUndefined();
  });

  it('opens independent sessions via create_task without projectId, resolves target subscription models, and starts execution immediately', async () => {
    // 1. Omit projectId, pass prompt alias + harness='claude' -> inherits projectId, resolves live 'opus' (NOT 'gpt-6.2-sol')
    const c1 = await hostMcpCall<{
      structuredContent: {
        taskId: string;
        projectId: string;
        harness: string;
        channelId: string | null;
        model: string;
      };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: 'Claude 独立并行会话',
        prompt: '请使用 Claude 官方订阅全面审计权限校验逻辑',
        harness: 'claude',
      },
    });
    expect(c1.status).toBe(200);
    expect(c1.result?.structuredContent?.projectId).toBe(projectId);
    expect(c1.result?.structuredContent?.harness).toBe('claude');
    expect(c1.result?.structuredContent?.channelId).toBeNull();
    expect(c1.result?.structuredContent?.model).toBe('opus');

    const c1Start = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === c1.result!.structuredContent.taskId),
    );
    expect(c1Start.harness).toBe('claude');
    expect(c1Start.model).toBe('opus');
    expect(c1Start.initialPrompt).toContain('请使用 Claude 官方订阅全面审计权限校验逻辑');

    // 2. Same-carrier ('codex') create_task with explicit channelId -> NOT overwritten by parent channelId=null
    const c2 = await hostMcpCall<{
      structuredContent: {
        taskId: string;
        harness: string;
        channelId: string | null;
        model: string;
      };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: '第二 Codex 订阅独立会话',
        description: '在第二个 Codex 渠道下运行基准分析',
        harness: 'codex',
        channelId: chCodexAltId,
      },
    });
    expect(c2.status).toBe(200);
    expect(c2.result?.structuredContent?.harness).toBe('codex');
    expect(c2.result?.structuredContent?.channelId).toBe(chCodexAltId);
    expect(c2.result?.structuredContent?.model).toBe('gpt-5.4-alt');

    const c2Start = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === c2.result!.structuredContent.taskId),
    );
    expect(c2Start.channel?.channelId).toBe(chCodexAltId);
    expect(c2Start.model).toBe('gpt-5.4-alt');

    // 3. Model-only create_task -> auto-infers Antigravity native subscription
    const c3 = await hostMcpCall<{
      structuredContent: {
        taskId: string;
        harness: string;
        channelId: string | null;
        model: string;
      };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: 'Antigravity 模型直达独立会话',
        prompt: '使用 Gemini 4 Carbon 分析前端性能瓶颈',
        model: 'gemini-4-carbon-high',
      },
    });
    expect(c3.status).toBe(200);
    expect(c3.result?.structuredContent?.harness).toBe('antigravity');
    expect(c3.result?.structuredContent?.channelId).toBeNull();
    expect(c3.result?.structuredContent?.model).toBe('gemini-4-carbon-high');

    // 4. Caller bound to a custom channel dispatches to a native subscription without leaking parent channelId
    const c2TaskId = c2.result!.structuredContent.taskId;
    const c4 = await hostMcpCall<{
      structuredContent: {
        taskId: string;
        projectId: string;
        harness: string;
        channelId: string | null;
        model: string;
        effort: string;
      };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: '渠道会话跨引擎到原生 Antigravity',
        prompt: '使用原生 Antigravity 模型执行独立任务',
        harness: 'antigravity',
        model: 'gemini-4-carbon-high',
      },
    }, c2TaskId);
    expect(c4.status).toBe(200);
    expect(c4.result?.structuredContent).toMatchObject({
      projectId,
      harness: 'antigravity',
      channelId: null,
      model: 'gemini-4-carbon-high',
      effort: 'high',
    });
    const c4Start = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === c4.result!.structuredContent.taskId),
    );
    expect(c4Start.harness).toBe('antigravity');
    expect(c4Start.channel).toBeUndefined();

    // 5. Model-only create_task from a channel-bound caller infers the owning native subscription
    const c5 = await hostMcpCall<{
      structuredContent: { taskId: string; projectId: string; harness: string; channelId: string | null; model: string };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: '仅凭模型推断原生订阅',
        prompt: '使用 claude-opus-5-5-high 执行任务',
        model: 'claude-opus-5-5-high',
      },
    }, c2TaskId);
    expect(c5.status).toBe(200);
    expect(c5.result?.structuredContent).toMatchObject({
      projectId,
      harness: 'antigravity',
      channelId: null,
      model: 'claude-opus-5-5-high',
    });

    // 6. Model-only create_task resolves a custom channel model when no native catalog owns it
    const c6 = await hostMcpCall<{
      structuredContent: { taskId: string; projectId: string; harness: string; channelId: string | null; model: string };
    }>('tools/call', {
      name: 'create_task',
      arguments: {
        title: '仅凭模型推断自定义渠道',
        prompt: '使用 gpt-5.4-alt 执行任务',
        model: 'gpt-5.4-alt',
      },
    });
    expect(c6.status).toBe(200);
    expect(c6.result?.structuredContent).toMatchObject({
      projectId,
      harness: 'codex',
      channelId: chCodexAltId,
      model: 'gpt-5.4-alt',
    });
    const c6Start = await waitFor(async () =>
      startedSessions.find((s) => s.taskId === c6.result!.structuredContent.taskId),
    );
    expect(c6Start.channel?.channelId).toBe(chCodexAltId);
    expect(c6Start.model).toBe('gpt-5.4-alt');
  });
});
