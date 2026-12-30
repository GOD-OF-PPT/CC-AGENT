import {
  createWSFrame,
  type ChannelProbeCommand,
  type ChannelProbeReportPayload,
  type RuntimeChannelConfig,
  type WSFrame,
} from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import { inferChannelModelEffortLadder } from '../src/channels/service.js';
import { executorSwitches, modelCatalogs, modelChannels, quotaStates, sessions, tasks } from '../src/db/schema.js';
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

describe('Custom Model Channels E2E: Encryption, SSRF Guard, Host Probe, Handoff, Quota Isolation & Soft Budget', () => {
  let server: RunningCloudServer;
  let modernHostWs: WebSocket | null = null;
  let legacyHostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let modernHostId = '';
  let legacyHostId = '';
  let modernProjectId = '';
  let legacyProjectId = '';

  const syntheticKeyA = ['tok', 'SYNTH', 'ALPHA', '991122'].join('_');
  const syntheticKeyB = ['tok', 'SYNTH', 'BETA', '334455'].join('_');
  const syntheticHeaderSecret = ['hdr', 'SECRET', 'VAL', '7788'].join('_');

  const receivedProbes: ChannelProbeCommand[] = [];
  let hostProbeHardcodedEfforts: Array<{
    id: string;
    displayName: string;
    efforts: string[];
    defaultEffort: string;
  }> | null = null;
  const receivedStarts: Array<{
    sessionId?: string;
    harness?: string;
    model?: string;
    resumeThreadId?: string;
    prompt?: string;
    channel?: RuntimeChannelConfig;
  }> = [];
  const writtenHandoffs: string[] = [];

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null; rawText: string }> {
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
    const rawText = await res.text();
    return {
      status: res.status,
      data: (rawText ? JSON.parse(rawText) : null) as T,
      setCookie: res.headers.get('set-cookie'),
      rawText,
    };
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-channels',
      sessionSecret: 'test-channel-encryption-secret-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-channels', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-channels',
        userId: startRes.data.userId,
        username: startRes.data.username,
        displayName: startRes.data.displayName,
        totpSecret: startRes.data.totpSecret,
        totpCode,
      },
    });
    sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
    csrfToken = completeRes.data.csrfToken;

    // 1. Pair v0.4.0 Host with custom channel capabilities
    const pairModern = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'CH-MODERN' },
    });
    const pairedModern = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairModern.data.code,
        name: 'CH-MODERN',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.0',
        defaultCloneRoot: '/tmp/ws-modern',
      },
    });
    modernHostId = pairedModern.data.hostId;

    modernHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${pairedModern.data.deviceToken}` },
    });

    await new Promise<void>((resolve) => {
      modernHostWs!.once('open', () => {
        modernHostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId: modernHostId,
              name: 'CH-MODERN',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.0',
              lastSeq: 0,
              capabilities: [
                'channels.custom',
                'channels.bridge',
                'channels.probe',
                'harness.capabilities',
                'session.steer',
              ],
              clis: [
                { kind: 'claude', installed: true },
                { kind: 'codex', installed: true },
                { kind: 'droid', installed: true },
              ],
            }),
          ),
        );
      });

      modernHostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'channel.probe') {
          const cmd = frame.payload as ChannelProbeCommand;
          receivedProbes.push(cmd);
          const report: ChannelProbeReportPayload = {
            ok: true,
            latencyMs: 37,
            discoveredModels: hostProbeHardcodedEfforts ?? [
              { id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner' },
              { id: 'deepseek-chat', displayName: 'DeepSeek Chat' },
            ],
            inferenceOk: Boolean(cmd.verifyInference),
            inferencePreview: 'OK',
            normalizedBaseUrl: cmd.baseUrl,
          };
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame('channel.probe.report', { ok: true, data: report }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { repoPath?: string };
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: p.repoPath ?? '/tmp/ws-modern/repo', branchName: 'feat/ch' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.diff') {
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.write_handoff') {
          const p = (frame.payload ?? {}) as { content?: string };
          writtenHandoffs.push(p.content ?? '');
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { path: '.agents/task/handoff.md' } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.artifact.write') {
          const p = (frame.payload ?? {}) as { relPath?: string };
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { path: p.relPath ?? '.agents/task/ledger.md' } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.artifact.read') {
          modernHostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: { exists: false, content: '' } }, { id: frame.id })),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as {
            sessionId?: string;
            harness?: string;
            model?: string;
            resumeThreadId?: string;
            initialPrompt?: string;
            channel?: RuntimeChannelConfig;
          };
          receivedStarts.push({
            sessionId: p.sessionId,
            harness: p.harness,
            model: p.model,
            resumeThreadId: p.resumeThreadId,
            prompt: p.initialPrompt,
            channel: p.channel,
          });
          modernHostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                {
                  ok: true,
                  data: {
                    sessionId: p.sessionId,
                    externalThreadId: `${p.harness}_thread_${receivedStarts.length}`,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.interrupt' || frame.type === 'session.send') {
          modernHostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true }, { id: frame.id })),
          );
        }
      });
    });

    // 2. Pair legacy v0.3.0 Host WITHOUT channels.custom capability
    const pairLegacy = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'CH-LEGACY' },
    });
    const pairedLegacy = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairLegacy.data.code,
        name: 'CH-LEGACY',
        os: 'linux',
        arch: 'amd64',
        version: '0.3.0',
        defaultCloneRoot: '/tmp/ws-legacy',
      },
    });
    legacyHostId = pairedLegacy.data.hostId;

    legacyHostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${pairedLegacy.data.deviceToken}` },
    });

    await new Promise<void>((resolve) => {
      legacyHostWs!.once('open', () => {
        legacyHostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId: legacyHostId,
              name: 'CH-LEGACY',
              os: 'linux',
              arch: 'amd64',
              version: '0.3.0',
              lastSeq: 0,
              capabilities: ['harness.capabilities'],
              clis: [{ kind: 'claude', installed: true }],
            }),
          ),
        );
      });
      legacyHostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'git.worktree.create') {
          legacyHostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: '/tmp/ws-legacy/repo', branchName: 'feat/leg' } },
                { id: frame.id },
              ),
            ),
          );
        }
      });
    });

    const proj1 = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId: modernHostId, name: 'modern-repo', repoPath: '/tmp/ws-modern/repo' },
    });
    modernProjectId = proj1.data.id;

    const proj2 = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId: legacyHostId, name: 'legacy-repo', repoPath: '/tmp/ws-legacy/repo' },
    });
    legacyProjectId = proj2.data.id;
  });

  afterAll(async () => {
    modernHostWs?.close();
    legacyHostWs?.close();
    await server?.close();
  });

  it('encrypts API keys & custom headers with AES-256-GCM at rest, never leaks plaintext in CRUD responses, and preserves secrets on partial PATCH', async () => {
    const createRes = await apiJson<{
      id: string;
      slug: string;
      name: string;
      hasApiKey: boolean;
      apiKeyMasked: string;
      customHeaderKeys: string[];
    }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'OpenRouter Pro',
        wireProtocol: 'openai_chat_completions',
        carrierHarness: 'claude',
        authMode: 'bearer',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: syntheticKeyA,
        customHeaders: [
          { key: 'HTTP-Referer', value: 'https://cc-agent.example' },
          { key: 'X-Custom-Auth', value: syntheticHeaderSecret },
        ],
        models: [
          {
            id: 'deepseek/deepseek-r1',
            displayName: 'DeepSeek R1',
            inputPricePer1M: 2,
            outputPricePer1M: 8,
            isDefault: true,
          },
        ],
        slotMapping: {
          haikuModel: 'deepseek/deepseek-chat',
        },
        budget: {
          period: 'monthly',
          maxTokens: 100_000,
          warnAtPercent: 80,
          autoSwitchOnExceed: true,
        },
      },
    });

    expect(createRes.status).toBe(201);
    expect(createRes.data.hasApiKey).toBe(true);
    expect(createRes.data.customHeaderKeys).toEqual(['HTTP-Referer', 'X-Custom-Auth']);
    expect(createRes.rawText).not.toContain(syntheticKeyA);
    expect(createRes.rawText).not.toContain(syntheticHeaderSecret);

    const channelId = createRes.data.id;

    // Inspect DB row directly to prove AES-256-GCM encryption at rest
    const [dbRow] = await server.dbHandle.db
      .select()
      .from(modelChannels)
      .where(eq(modelChannels.id, channelId));
    expect(dbRow.apiKeyEnc).toMatch(/^v1:/);
    expect(dbRow.apiKeyEnc).not.toContain(syntheticKeyA);
    expect(dbRow.customHeadersEnc).toMatch(/^v1:/);
    expect(dbRow.customHeadersEnc).not.toContain(syntheticHeaderSecret);

    // Partial PATCH omitting apiKey & customHeaders must preserve existing encrypted secrets
    const patchRes = await apiJson<{ id: string; name: string; hasApiKey: boolean; customHeaderKeys: string[] }>(
      `/api/model-channels/${channelId}`,
      {
        method: 'PATCH',
        body: { name: 'OpenRouter Enterprise' },
      },
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.data.name).toBe('OpenRouter Enterprise');
    expect(patchRes.data.hasApiKey).toBe(true);
    expect(patchRes.data.customHeaderKeys).toEqual(['HTTP-Referer', 'X-Custom-Auth']);
    expect(patchRes.rawText).not.toContain(syntheticKeyA);

    const listRes = await apiJson<{ items: Array<{ id: string }> }>('/api/model-channels');
    expect(listRes.status).toBe(200);
    expect(listRes.rawText).not.toContain(syntheticKeyA);
    expect(listRes.rawText).not.toContain(syntheticHeaderSecret);
  });

  it('blocks Cloud direct probe SSRF against loopback, link-local metadata, and RFC1918 LAN targets while allowing Host RPC probing', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string }> }>('/api/model-channels');
    const channelId = listRes.data.items[0]!.id;

    for (const unsafeUrl of [
      'http://127.0.0.1:11434/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.10/v1',
      'https://localhost:8443/v1',
    ]) {
      const blocked = await apiJson<{ error: string; ssrfBlocked?: boolean }>('/api/model-channels/probe', {
        method: 'POST',
        body: {
          preferredHostId: 'cloud',
          wireProtocol: 'openai_chat_completions',
          authMode: 'none',
          baseUrl: unsafeUrl,
        },
      });
      expect(blocked.status).toBe(403);
      expect(blocked.data.ssrfBlocked).toBe(true);
    }

    // Probing via online v0.4.0 Host decrypts saved key on Cloud and executes via Host RPC
    const hostProbe = await apiJson<ChannelProbeReportPayload & { executedVia: string }>(
      '/api/model-channels/probe',
      {
        method: 'POST',
        body: {
          channelId,
          preferredHostId: modernHostId,
          verifyInference: true,
        },
      },
    );
    expect(hostProbe.status).toBe(200);
    expect(hostProbe.data.ok).toBe(true);
    expect(hostProbe.data.executedVia).toBe(`host:${modernHostId}`);
    expect(hostProbe.data.discoveredModels.map((m) => m.id)).toContain('deepseek-reasoner');
    expect(hostProbe.data.inferenceOk).toBe(true);
    expect(receivedProbes.at(-1)?.apiKey).toBe(syntheticKeyA);
  });

  it('rejects dispatching custom channel tasks to legacy hosts lacking channels.custom capability', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string }> }>('/api/model-channels');
    const channelId = listRes.data.items[0]!.id;

    const createTaskRes = await apiJson<{ id: string; status: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: legacyProjectId,
        title: 'Legacy host guard check',
        description: 'Should fail fast instead of billing official Claude subscription',
        mode: 'main_dir',
        harness: 'claude',
        channelId,
        model: 'deepseek/deepseek-r1',
      },
    });
    // Task creation rejects or marks task failed without sending session.start to legacy host
    if (createTaskRes.status === 201) {
      const [tRow] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, createTaskRes.data.id));
      expect(tRow.status).toBe('failed');
    } else {
      expect(createTaskRes.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('delivers RuntimeChannelConfig on session.start and executes Portable Handoff with fresh session on same-CLI cross-channel switch', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string }> }>('/api/model-channels');
    const channelA = listRes.data.items[0]!.id;

    // Create a second Claude-backed custom channel
    const chBRes = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'GLM Coding Plan',
        wireProtocol: 'anthropic_messages',
        carrierHarness: 'claude',
        authMode: 'x_api_key',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        apiKey: syntheticKeyB,
        models: [{ id: 'glm-4.7', isDefault: true }],
      },
    });
    const channelB = chBRes.data.id;

    receivedStarts.length = 0;
    writtenHandoffs.length = 0;

    // 1. Start task on Channel A (carrierHarness: claude)
    const taskRes = await apiJson<{ id: string; channelId: string | null }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: modernProjectId,
        title: 'Build channel bridge tests',
        description: 'Initial prompt on custom channel A',
        mode: 'main_dir',
        harness: 'claude',
        channelId: channelA,
        model: 'deepseek/deepseek-r1',
        effort: 'high',
      },
    });
    expect(taskRes.status).toBe(201);
    expect(taskRes.data.channelId).toBe(channelA);
    expect(receivedStarts).toHaveLength(1);
    expect(receivedStarts[0]?.harness).toBe('claude');
    expect(receivedStarts[0]?.channel?.channelId).toBe(channelA);
    expect(receivedStarts[0]?.channel?.apiKey).toBe(syntheticKeyA);
    expect(receivedStarts[0]?.channel?.wireProtocol).toBe('openai_chat_completions');
    expect(receivedStarts[0]?.channel?.claudeSlots?.haikuModel).toBe('deepseek/deepseek-chat');

    const firstSessionId = receivedStarts[0]!.sessionId!;

    // Simulate usage + turn completion on Channel A
    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: 100,
          taskId: taskRes.data.id,
          sessionId: firstSessionId,
          eventType: 'usage',
          ts: new Date().toISOString(),
          payload: { inputTokens: 12_000, outputTokens: 3_000 },
        }),
      ),
    );
    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: 101,
          taskId: taskRes.data.id,
          sessionId: firstSessionId,
          eventType: 'status',
          ts: new Date().toISOString(),
          payload: { status: 'idle' },
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));

    // 2. Switch mid-thread from Channel A (claude) -> Channel B (claude): same CLI, different channel!
    const switchMsgRes = await apiJson<{ switched?: boolean; sessionId?: string }>(
      `/api/tasks/${taskRes.data.id}/messages`,
      {
        method: 'POST',
        body: {
          prompt: 'Continue implementation on GLM channel B',
          targetHarness: 'claude',
          targetChannelId: channelB,
          targetModel: 'glm-4.7',
          targetEffort: 'high',
        },
      },
    );
    expect(switchMsgRes.status).toBe(200);
    expect(switchMsgRes.data.switched).toBe(true);
    expect(writtenHandoffs.length).toBeGreaterThanOrEqual(1);
    expect(receivedStarts).toHaveLength(2);
    // Must start a brand-new CLI session (no cross-endpoint resumeThreadId reuse!) with Channel B credentials
    expect(receivedStarts[1]?.resumeThreadId).toBeUndefined();
    expect(receivedStarts[1]?.channel?.channelId).toBe(channelB);
    expect(receivedStarts[1]?.channel?.apiKey).toBe(syntheticKeyB);

    // 3. Switch from Channel B (claude) -> Official built-in Claude (targetChannelId: null)
    const switchToOfficial = await apiJson<{ ok: boolean }>(
      `/api/tasks/${taskRes.data.id}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'claude',
          targetChannelId: null,
          targetModel: 'claude-sonnet-4-6',
          reason: 'Switch back to official Claude subscription',
        },
      },
    );
    expect(switchToOfficial.status).toBe(200);
    expect(receivedStarts).toHaveLength(3);
    expect(receivedStarts[2]?.resumeThreadId).toBeUndefined();
    expect(receivedStarts[2]?.channel).toBeUndefined();

    const switches = await server.dbHandle.db
      .select()
      .from(executorSwitches)
      .where(eq(executorSwitches.taskId, taskRes.data.id));
    expect(switches.some((s) => s.fromChannelId === channelA && s.toChannelId === channelB)).toBe(true);
    expect(switches.some((s) => s.fromChannelId === channelB && s.toChannelId === null)).toBe(true);
  });

  it('isolates channel:<id> quota states from built-in subscriptions, enforces soft budget exhaustion, auto-falls back, and reports byChannel usage', async () => {
    const listRes = await apiJson<{ items: Array<{ id: string; name: string }> }>('/api/model-channels');
    const channelA = listRes.data.items[0]!.id;
    const channelB = listRes.data.items[1]!.id;

    // Configure fallback chain: Official Codex -> Channel A -> Channel B
    const putFallback = await apiJson<{ ok: boolean }>('/api/quotas/groups/default-fallback', {
      method: 'PUT',
      body: {
        members: [
          { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          { harness: 'claude', channelId: channelA, model: 'deepseek/deepseek-r1', effort: 'high' },
          { harness: 'claude', channelId: channelB, model: 'glm-4.7', effort: 'high' },
        ],
      },
    });
    expect(putFallback.status).toBe(200);

    // Exceed Channel A's 100,000-token monthly soft budget by updating session usage to 110,000 tokens (85k + 25k >= 100k)
    const chASessions = await server.dbHandle.db
      .select()
      .from(sessions)
      .where(eq(sessions.channelId, channelA));
    expect(chASessions.length).toBeGreaterThan(0);

    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: 202,
          taskId: chASessions[0]!.taskId,
          sessionId: chASessions[0]!.id,
          eventType: 'usage',
          ts: new Date().toISOString(),
          payload: { inputTokens: 85_000, outputTokens: 25_000 },
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 100));

    // Verify Channel A is marked exhausted under `channel:<channelA>` while built-in `claude` remains untouched!
    const allQuotas = await server.dbHandle.db
      .select()
      .from(quotaStates)
      .where(eq(quotaStates.hostId, modernHostId));
    const chAQuota = allQuotas.find((q) => q.modelKey === `channel:${channelA}`);
    expect(chAQuota?.status).toBe('exhausted');
    expect(chAQuota?.source).toBe('soft_budget');

    const builtinClaudeExhausted = allQuotas.some(
      (q) => q.harness === 'claude' && !q.modelKey.startsWith('channel:') && q.status === 'exhausted',
    );
    expect(builtinClaudeExhausted).toBe(false);

    // Now start an Official Codex task with autoSwitchEnabled=true and trigger a 429 rate-limit error:
    // Because Channel A is soft-budget-exhausted, WorkflowEngine fallback must skip Channel A and land on Channel B!
    receivedStarts.length = 0;
    const autoTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: modernProjectId,
        title: 'Auto-fallback to healthy custom channel',
        description: 'Run task with auto-switch enabled',
        mode: 'main_dir',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        autoSwitchEnabled: true,
      },
    });
    expect(autoTask.status).toBe(201);
    const codexSessionId = receivedStarts[0]!.sessionId!;

    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: 303,
          taskId: autoTask.data.id,
          sessionId: codexSessionId,
          eventType: 'rate_limit',
          ts: new Date().toISOString(),
          payload: {
            harness: 'codex',
            model: 'gpt-5.4',
            message: 'HTTP 429 Too Many Requests: usage limit reached',
          },
        }),
      ),
    );

    // Wait for async auto-fallback handoff
    await new Promise((r) => setTimeout(r, 180));

    expect(receivedStarts.length).toBe(2);
    expect(receivedStarts[1]?.harness).toBe('claude');
    expect(receivedStarts[1]?.channel?.channelId).toBe(channelB);
    expect(receivedStarts[1]?.model).toBe('glm-4.7');

    // Verify GET /api/usage/summary aggregates byChannel token usage & estimated USD cost
    const usageRes = await apiJson<{
      byChannel: Array<{
        channelId: string;
        channelName: string;
        totalTokens: number;
        estimatedCostUsd: number;
      }>;
    }>('/api/usage/summary?days=30');
    expect(usageRes.status).toBe(200);
    const chAUsage = usageRes.data.byChannel.find((r) => r.channelId === channelA);
    expect(chAUsage).toBeDefined();
    // Turn 1 (12k in + 3k out = 15k) + Turn 2 (85k in + 25k out = 110k) = 125k accumulated without overwrite loss
    expect(chAUsage!.totalTokens).toBe(125_000);
    // 97k input * $2/1M ($0.194) + 28k output * $8/1M ($0.224) = $0.418
    expect(chAUsage!.estimatedCostUsd).toBeCloseTo(0.418, 4);
  });

  it('supports wireProtocol=auto (default) for multi-protocol gateways and resolves concrete protocol per model & carrier on session.start', async () => {
    const createRes = await apiJson<{ id: string; wireProtocol: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Photon Multi Gateway',
        carrierHarness: 'dsh',
        authMode: 'bearer',
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: syntheticKeyA,
        models: [
          { id: 'claude-opus-4-6', isDefault: true },
          { id: 'gpt-5.4' },
          { id: 'deepseek-reasoner' },
        ],
      },
    });
    expect(createRes.status).toBe(201);
    expect(createRes.data.wireProtocol).toBe('auto');
    const multiId = createRes.data.id;

    receivedStarts.length = 0;
    // 1. Claude model -> anthropic_messages
    const tClaude = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: modernProjectId,
        title: 'Auto Claude model',
        description: 'Run Claude model on auto gateway',
        mode: 'main_dir',
        harness: 'dsh',
        channelId: multiId,
        model: 'claude-opus-4-6',
      },
    });
    expect(tClaude.status).toBe(201);
    expect(receivedStarts[0]?.channel?.wireProtocol).toBe('anthropic_messages');

    // 2. GPT model -> openai_responses
    const tGpt = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: modernProjectId,
        title: 'Auto GPT model',
        description: 'Run GPT model on auto gateway',
        mode: 'main_dir',
        harness: 'codex',
        channelId: multiId,
        model: 'gpt-5.4',
      },
    });
    expect(tGpt.status).toBe(201);
    expect(receivedStarts[1]?.channel?.wireProtocol).toBe('openai_responses');

    // 3. DeepSeek model -> openai_chat_completions
    const tDs = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId: modernProjectId,
        title: 'Auto DeepSeek model',
        description: 'Run DeepSeek model on auto gateway',
        mode: 'main_dir',
        harness: 'dsh',
        channelId: multiId,
        model: 'deepseek-reasoner',
      },
    });
    expect(tDs.status).toBe(201);
    expect(receivedStarts[2]?.channel?.wireProtocol).toBe('openai_chat_completions');
  });

  it('preserves existing Antigravity catalog on empty error report, unions multi-host Droid catalogs + channel models, and persists probed channel models', async () => {
    // 1. Seed a healthy 2-model Antigravity catalog on modernHostId via models.report
    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('models.report', {
          hostId: modernHostId,
          catalogs: [
            {
              harness: 'antigravity',
              installed: true,
              authenticated: true,
              source: 'live_rpc',
              defaultModel: 'gemini-4-neon',
              defaultEffort: 'high',
              probedAt: new Date().toISOString(),
              models: [
                { id: 'gemini-4-neon', displayName: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
                { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
              ],
            },
            {
              harness: 'droid',
              installed: true,
              authenticated: true,
              source: 'live_rpc',
              defaultModel: 'claude-opus-4-6',
              defaultEffort: 'high',
              probedAt: new Date().toISOString(),
              models: [
                { id: 'claude-opus-4-6', displayName: 'Opus 4.6', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', isDefault: true },
                { id: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
              ],
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    // Send a transient 0-model error report for Antigravity (e.g. agy context canceled on reconnect)
    modernHostWs!.send(
      JSON.stringify(
        createWSFrame('models.report', {
          hostId: modernHostId,
          catalogs: [
            {
              harness: 'antigravity',
              installed: true,
              authenticated: false,
              source: 'error',
              error: 'start /usr/local/bin/agy: context canceled',
              probedAt: new Date().toISOString(),
              models: [],
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    const modelsAfterErr = await apiJson<{
      items: Array<{ hostId: string; harness: string; models: Array<{ id: string }> }>;
    }>(`/api/models?hostId=${modernHostId}`);
    expect(modelsAfterErr.status).toBe(200);
    const agyCat = modelsAfterErr.data.items.find((c) => c.harness === 'antigravity');
    expect(agyCat?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'claude-opus-5-5']),
    );

    // 2. Seed a peer host's richer Droid catalog directly in model_catalogs with deepseek-v4.1-flash-1017 & claude-opus-5-6
    const peerDroidModelsJson = [
      { __catalogMeta: { installed: true, authenticated: true, source: 'live_rpc', defaultModel: 'gemini-4-neon', defaultEffort: 'high', probedAt: new Date().toISOString() } },
      { id: 'claude-opus-5-6', displayName: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
      { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1 Flash 1017', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek V4.1 Flash 1214', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
    ];
    await server.dbHandle.db
      .insert(modelCatalogs)
      .values({
        id: 'mcat_peer_droid',
        hostId: legacyHostId,
        harness: 'droid',
        modelsJson: peerDroidModelsJson,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .onConflictDoUpdate({
        target: [modelCatalogs.hostId, modelCatalogs.harness],
        set: {
          modelsJson: peerDroidModelsJson,
          updatedAt: new Date(Date.now() - 60_000),
        },
      });

    // Create a Factory Droid subscription channel storing deepseek-v4.1-flash-1017 as default
    const createDroidCh = await apiJson<{
      id: string;
      models: Array<{ id: string; isDefault?: boolean; efforts?: string[] }>;
    }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Droid Sub Test',
        wireProtocol: 'factory_subscription',
        carrierHarness: 'droid',
        baseUrl: 'https://api.factory.ai',
        models: [
          {
            id: 'deepseek-v4.1-flash-1017',
            displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            isDefault: true,
          },
          { id: 'custom-pinned-droid-model', displayName: 'Pinned Model' },
        ],
      },
    });
    expect(createDroidCh.status).toBe(201);
    const droidIds = createDroidCh.data.models.map((m) => m.id);
    // Must union: saved channel models + peer host richer catalog + modern host catalog!
    expect(droidIds).toEqual(
      expect.arrayContaining([
        'deepseek-v4.1-flash-1017',
        'deepseek-v4.1-flash-1214',
        'deepseek-v4.1-flash',
        'claude-opus-5-6',
        'claude-opus-4-6',
        'custom-pinned-droid-model',
      ]),
    );
    const ds1017 = createDroidCh.data.models.find((m) => m.id === 'deepseek-v4.1-flash-1017');
    expect(ds1017?.isDefault).toBe(true);
    expect(ds1017?.efforts).toEqual(['off', 'low', 'high', 'max']);

    // 2b. Verify ModelChannelService.resolveRuntimeConfig preserves `deepseek-v4.1-flash-1214` verbatim
    //     even if all host `model_catalogs` rows only have the date-stripped `deepseek-v4.1-flash`!
    const { ModelChannelService } = await import('../src/channels/service.js');
    const { eq: eqOp } = await import('drizzle-orm');
    await server.dbHandle.db
      .delete(modelCatalogs)
      .where(eqOp(modelCatalogs.hostId, 'hst_peer_droid_rich'));
    const directChannelSvc = new ModelChannelService(server.dbHandle.db, server.hub, 'test-secret');
    const rt1214 = await directChannelSvc.resolveRuntimeConfig(
      createDroidCh.data.id,
      'deepseek-v4.1-flash-1214',
      'droid',
    );
    expect(rt1214.effectiveModel).toBe('deepseek-v4.1-flash-1214');

    // 3. Verify POST /api/model-channels/probe persists newly discovered models onto existing custom channels
    const createHub = await apiJson<{ id: string; models: Array<{ id: string }> }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Hub Probe Persist Test',
        wireProtocol: 'openai_responses',
        carrierHarness: 'codex',
        baseUrl: 'https://hub.example.com/v1',
        apiKey: syntheticKeyB,
        models: [{ id: 'gpt-6.2-sol', isDefault: true }],
      },
    });
    expect(createHub.status).toBe(201);
    const probeHub = await apiJson<{ ok: boolean; discoveredModels: Array<{ id: string }> }>(
      '/api/model-channels/probe',
      {
        method: 'POST',
        body: { channelId: createHub.data.id, preferredHostId: modernHostId, verifyInference: false },
      },
    );
    expect(probeHub.status).toBe(200);
    expect(probeHub.data.ok).toBe(true);
    const listedAfterProbe = await apiJson<{
      items: Array<{ id: string; models: Array<{ id: string }> }>;
    }>('/api/model-channels');
    const persistedHub = listedAfterProbe.data.items.find((c) => c.id === createHub.data.id);
    expect(persistedHub?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gpt-6.2-sol', 'deepseek-reasoner', 'deepseek-chat']),
    );
  });

  it('normalizes host-probed effort ladders by carrierHarness so Codex/DSH never persist illegal max/medium tiers', async () => {
    hostProbeHardcodedEfforts = [
      {
        id: 'claude-opus-4-6',
        displayName: 'Claude Opus 4.6',
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
      },
      {
        id: 'deepseek-reasoner',
        displayName: 'DeepSeek Reasoner',
        efforts: ['off', 'low', 'medium', 'high'],
        defaultEffort: 'high',
      },
    ];
    try {
      // Codex carrier: host wire-only ladder has `max`, which Codex rejects -> xhigh ladder.
      const codexCreate = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'Codex Host-Probed Channel',
          wireProtocol: 'anthropic_messages',
          carrierHarness: 'codex',
          authMode: 'bearer',
          baseUrl: 'https://codex-host-probe.example/v1',
        },
      });
      expect(codexCreate.status).toBe(201);

      const codexProbe = await apiJson<ChannelProbeReportPayload & { executedVia: string }>(
        '/api/model-channels/probe',
        {
          method: 'POST',
          body: {
            channelId: codexCreate.data.id,
            preferredHostId: modernHostId,
            verifyInference: true,
          },
        },
      );
      expect(codexProbe.status).toBe(200);
      expect(codexProbe.data.executedVia).toBe(`host:${modernHostId}`);
      const codexClaude = codexProbe.data.discoveredModels.find((m) => m.id === 'claude-opus-4-6');
      expect(codexClaude?.efforts).toEqual(
        inferChannelModelEffortLadder('claude-opus-4-6', 'codex', 'anthropic_messages').efforts,
      );
      expect(codexClaude?.efforts).not.toContain('max');
      expect(codexClaude?.efforts).toContain('xhigh');

      const [codexRow] = await server.dbHandle.db
        .select()
        .from(modelChannels)
        .where(eq(modelChannels.id, codexCreate.data.id));
      const codexPersisted = codexRow!.modelsJson.find((m) => m.id === 'claude-opus-4-6');
      expect(codexPersisted?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);

      // DSH carrier: host wire-only ladders contain `medium`/`off`, which DSH rejects -> [low, high, max].
      const dshCreate = await apiJson<{ id: string }>('/api/model-channels', {
        method: 'POST',
        body: {
          name: 'DSH Host-Probed Channel',
          wireProtocol: 'openai_chat_completions',
          carrierHarness: 'dsh',
          authMode: 'bearer',
          baseUrl: 'https://dsh-host-probe.example/v1',
        },
      });
      expect(dshCreate.status).toBe(201);

      const dshProbe = await apiJson<ChannelProbeReportPayload & { executedVia: string }>(
        '/api/model-channels/probe',
        {
          method: 'POST',
          body: {
            channelId: dshCreate.data.id,
            preferredHostId: modernHostId,
            verifyInference: true,
          },
        },
      );
      expect(dshProbe.status).toBe(200);
      expect(dshProbe.data.executedVia).toBe(`host:${modernHostId}`);
      for (const id of ['claude-opus-4-6', 'deepseek-reasoner']) {
        const probed = dshProbe.data.discoveredModels.find((m) => m.id === id);
        expect(probed?.efforts).toEqual(
          inferChannelModelEffortLadder(id, 'dsh', 'openai_chat_completions').efforts,
        );
        expect(probed?.efforts).toEqual(['low', 'high', 'max']);
        expect(probed?.efforts).not.toContain('medium');
      }

      const [dshRow] = await server.dbHandle.db
        .select()
        .from(modelChannels)
        .where(eq(modelChannels.id, dshCreate.data.id));
      for (const id of ['claude-opus-4-6', 'deepseek-reasoner']) {
        const persisted = dshRow!.modelsJson.find((m) => m.id === id);
        expect(persisted?.efforts).toEqual(['low', 'high', 'max']);
      }
    } finally {
      hostProbeHardcodedEfforts = null;
    }
  });
});
