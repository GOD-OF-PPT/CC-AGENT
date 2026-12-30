import { once } from 'node:events';
import {
  createWSFrame,
  type CapabilitiesReportPayload,
  type QuotaSnapshotItem,
  type SessionStartCommand,
  type WorkspaceSnapshotPayload,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  clampEffortForModel,
  clearCapabilityInspectCache,
} from '../src/context/preflight.js';
import {
  artifacts,
  externalSessions,
  hostEvents,
  modelCatalogs,
  quotaStates,
  sessions,
  tasks,
  threadQueueItems,
  workflowRuns,
  workflows,
} from '../src/db/schema.js';
import { serializeCatalog } from '../src/models/routes.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import {
  buildHarnessAnchorKey,
  lookupHarnessAnchor,
} from '../src/sessions/service.js';

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const parts = setCookieHeader.split(/,\s*(?=[^;]+=)/);
  for (const part of parts) {
    const first = part.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('Cross-Harness Relay Boundaries (Packages 1–4 Exhaustive Verification)', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let nextHostSeq = 1;

  const receivedStarts: SessionStartCommand[] = [];
  const receivedCloses: Array<{ sessionId: string; taskId: string; reason?: string }> = [];
  const writtenHandoffs: string[] = [];
  const writtenArtifacts: Array<{ relPath: string; content: string; isBase64?: boolean }> = [];
  let mockCapabilityOverride: Partial<CapabilitiesReportPayload> | null = null;
  let mockFailNextSessionStartError: string | null = null;

  const mockSnapshot: WorkspaceSnapshotPayload = {
    headSha: '1111111111111111111111111111111111111111',
    dirtyFiles: [{ path: 'src/app.ts', status: 'modified', digest: 'sha256:app_v1' }],
  };

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; setCookie: string | null; rawText: string }> {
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
    const rawText = await res.text();
    return {
      status: res.status,
      data: (rawText ? JSON.parse(rawText) : null) as T,
      setCookie: res.headers.get('set-cookie'),
      rawText,
    };
  }

  function sendHostEvent(taskId: string, sessionId: string, eventType: string, payload: Record<string, unknown>) {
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
      bootstrapToken: 'test-bootstrap-boundaries',
      sessionSecret: 'test-boundaries-secret-0123456789abcdef0123',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-boundaries', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-boundaries',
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
      body: { labelHint: 'BOUNDARIES-WIN' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'BOUNDARIES-WIN',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.14',
        defaultCloneRoot: 'C:\\work',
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
              name: 'BOUNDARIES-WIN',
              os: 'windows',
              arch: 'amd64',
              version: '0.4.14',
              lastSeq: 0,
              capabilities: [
                'session.release_lock',
                'session.steer',
                'channels.custom',
                'channels.factory_subscription',
                'channels.bridge',
                'git.checkpoints',
                'capabilities.inspect',
                'git.workspace.snapshot',
                'mcp.inject',
              ],
              clis: [
                {
                  kind: 'codex',
                  installed: true,
                  version: '0.116.0',
                  capabilities: { activeSteer: true, conversationRollback: false },
                },
                {
                  kind: 'claude',
                  installed: true,
                  version: '2.1.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
                {
                  kind: 'antigravity',
                  installed: true,
                  version: '1.0.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
                {
                  kind: 'droid',
                  installed: true,
                  version: '0.42.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
              ],
            }),
          ),
        );
      });

      let checkpointIdx = 0;
      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { branchName?: string; taskId?: string; mode?: string; repoPath?: string };
          const wtPath =
            p.mode === 'main_dir' && p.repoPath
              ? p.repoPath
              : `C:\\work\\wt\\${p.taskId ?? 'tsk'}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: wtPath,
                    branchName: p.branchName ?? 'cc/wt',
                    mode: p.mode ?? 'worktree',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'capabilities.inspect') {
          const report: CapabilitiesReportPayload = {
            hostId,
            worktreePath: 'C:\\work\\repo',
            mcpServers: mockCapabilityOverride?.mcpServers ?? [],
            skills: mockCapabilityOverride?.skills ?? [],
            plugins: mockCapabilityOverride?.plugins ?? [],
            ruleFiles: mockCapabilityOverride?.ruleFiles ?? [],
          };
          hostWs!.send(JSON.stringify(createWSFrame('capabilities.report', report, { id: frame.id })));
        } else if (frame.type === 'external.check_lock') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('external.report', { ok: true, data: { found: true, activeWriting: false } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.workspace.snapshot') {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: mockSnapshot }, { id: frame.id })),
          );
        } else if (frame.type === 'git.worktree.diff') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { files: [], totalAdditions: 0, totalDeletions: 0 } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.write_handoff') {
          const p = (frame.payload ?? {}) as { worktreePath: string; content: string };
          writtenHandoffs.push(p.content);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { path: `${p.worktreePath}\\.agents\\task\\handoff.md` } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.artifact.read') {
          const p = (frame.payload ?? {}) as { relPath?: string };
          const found = [...writtenArtifacts].reverse().find((a) => a.relPath === p.relPath);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: found
                    ? { exists: true, content: found.content, size: found.content.length, isBase64: Boolean(found.isBase64) }
                    : { exists: false, content: '', size: 0, isBase64: false },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.artifact.write') {
          const p = (frame.payload ?? {}) as { worktreePath: string; relPath: string; content: string; isBase64?: boolean };
          writtenArtifacts.push({ relPath: p.relPath, content: p.content, isBase64: p.isBase64 });
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { path: `${p.worktreePath}\\.agents\\task\\${p.relPath}`, relPath: p.relPath } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.capture') {
          const p = (frame.payload ?? {}) as { turnSeq?: number };
          checkpointIdx++;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    refName: `refs/cc-agent/checkpoints/turn-${p.turnSeq ?? checkpointIdx}`,
                    baseCommit: '11111111',
                    treeSha: `tree_${checkpointIdx}`,
                    authoredFiles: ['src/app.ts'],
                    additions: 5,
                    deletions: 1,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.rewind') {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: { ok: true, restoredFiles: 2 } }, { id: frame.id })),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as SessionStartCommand;
          receivedStarts.push(p);
          if (mockFailNextSessionStartError) {
            const errMsg = mockFailNextSessionStartError;
            mockFailNextSessionStartError = null;
            hostWs!.send(
              JSON.stringify(
                createWSFrame(
                  'session.response',
                  { ok: false, error: errMsg },
                  { id: frame.id },
                ),
              ),
            );
            return;
          }
          const chSuffix = p.channel?.channelId ? `_ch_${p.channel.channelId}` : '_native';
          const extId = p.resumeThreadId || `ext_${p.harness}${chSuffix}_${receivedStarts.length}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: p.sessionId, externalThreadId: extId } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.close') {
          const p = (frame.payload ?? {}) as { sessionId: string; taskId: string; reason?: string };
          receivedCloses.push(p);
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { closed: true } }, { id: frame.id })),
          );
        } else if (frame.type === 'session.interrupt') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id })),
          );
        } else if (frame.type === 'session.send' || frame.type === 'session.steer') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { ok: true } }, { id: frame.id })),
          );
        }
      });
      hostWs!.once('error', reject);
    });

    // Seed live model catalogs including effort scales and a text-only model (supportsImageInput: false)
    const now = new Date();
    const catalogsToSeed = [
      {
        harness: 'codex' as const,
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        models: [
          {
            id: 'gpt-6.2-sol',
            displayName: 'GPT-6.2 Sol',
            provider: 'openai',
            efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            supportsImageInput: true,
            isDefault: true,
          },
        ],
      },
      {
        harness: 'claude' as const,
        defaultModel: 'claude-opus-4-6',
        defaultEffort: 'high',
        models: [
          {
            id: 'claude-opus-4-6',
            displayName: 'Claude Opus 4.6',
            provider: 'anthropic',
            efforts: ['low', 'medium', 'high', 'max'],
            defaultEffort: 'high',
            supportsImageInput: true,
            isDefault: true,
          },
        ],
      },
      {
        harness: 'antigravity' as const,
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'xhigh',
        models: [
          {
            id: 'gemini-4-neon',
            displayName: 'Gemini 4 Neon',
            provider: 'google',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            supportsImageInput: true,
            isDefault: true,
          },
          {
            id: 'claude-sonnet-5-5',
            displayName: 'Claude Sonnet 5.5',
            provider: 'anthropic',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsImageInput: true,
            isDefault: false,
          },
        ],
      },
      {
        harness: 'droid' as const,
        defaultModel: 'claude-opus-5-5',
        defaultEffort: 'high',
        models: [
          {
            id: 'claude-opus-5-5',
            displayName: 'Claude Opus 5.5',
            provider: 'anthropic',
            efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'high',
            supportsImageInput: true,
            isDefault: true,
          },
          {
            id: 'deepseek-v4.1-flash-1017',
            displayName: 'DeepSeek V4.1 Flash 1017',
            provider: 'factory',
            efforts: ['off', 'low', 'high', 'max'],
            defaultEffort: 'high',
            supportsImageInput: true,
            isDefault: false,
          },
        ],
      },
      {
        harness: 'dsh' as const,
        defaultModel: 'deepseek-text-only',
        defaultEffort: 'high',
        models: [
          {
            id: 'deepseek-text-only',
            displayName: 'DeepSeek Text Only',
            provider: 'deepseek',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsImageInput: false,
            isDefault: true,
          },
        ],
      },
    ];
    for (const cat of catalogsToSeed) {
      const serialized = serializeCatalog({
        harness: cat.harness,
        installed: true,
        authenticated: true,
        source: 'live_rpc',
        defaultModel: cat.defaultModel,
        defaultEffort: cat.defaultEffort,
        models: cat.models,
        probedAt: now.toISOString(),
      });
      await server.dbHandle.db
        .insert(modelCatalogs)
        .values({
          id: `mcat_b_${cat.harness}`,
          hostId,
          harness: cat.harness,
          modelsJson: serialized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [modelCatalogs.hostId, modelCatalogs.harness],
          set: {
            modelsJson: serialized,
            updatedAt: now,
          },
        });
    }

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'boundary-proj', repoPath: 'C:\\work\\repo', defaultBranch: 'main' },
    });
    projectId = projRes.data.id;
  }, 25_000);

  afterAll(async () => {
    hostWs?.close();
    await server.close();
  });

  it('unit: clamps reasoning efforts semantically across mismatched harness scales and isolates composite anchor keys', () => {
    expect(clampEffortForModel('xhigh', ['low', 'medium', 'high', 'max'], 'high')).toBe('max');
    expect(clampEffortForModel('xhigh', ['low', 'medium', 'high'], 'high')).toBe('high');
    expect(clampEffortForModel('minimal', ['low', 'medium', 'high'], 'high')).toBe('low');
    expect(clampEffortForModel('off', ['low', 'medium', 'high'], 'high')).toBe('low');

    expect(buildHarnessAnchorKey('codex', null)).toBe('codex::native');
    expect(buildHarnessAnchorKey('codex', 'ch_a')).toBe('codex::ch_ch_a');

    const anchors = {
      codex: { externalThreadId: 'legacy_native', lastSeenEventId: 'e1', lastSeenTimestamp: '', updatedAt: '' },
      'codex::ch_alpha': { externalThreadId: 'ch_alpha_t1', lastSeenEventId: 'e2', lastSeenTimestamp: '', updatedAt: '' },
    };
    expect(lookupHarnessAnchor(anchors, 'codex', null)?.externalThreadId).toBe('legacy_native');
    expect(lookupHarnessAnchor(anchors, 'codex', 'alpha')?.externalThreadId).toBe('ch_alpha_t1');
    // Custom channel MUST NOT fall back to native anchor!
    expect(lookupHarnessAnchor(anchors, 'codex', 'beta')).toBeNull();
    // Pre-v0.4.14 external takeover task synthesizes __origin_takeover__ anchor from sourceRefJson for native target only
    const synthesized = lookupHarnessAnchor({}, 'codex', null, {
      sourceHarness: 'codex',
      externalId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
      importedCutoffTimestamp: '2026-12-17T15:36:54.081Z',
    });
    expect(synthesized?.externalThreadId).toBe('01a21ba0-16ca-7270-9eb7-c0dd937e51be');
    expect(synthesized?.lastSeenEventId).toBe('__origin_takeover__');
    expect(
      lookupHarnessAnchor({}, 'codex', 'ch_custom', {
        sourceHarness: 'codex',
        externalId: '01a21ba0-16ca-7270-9eb7-c0dd937e51be',
      }),
    ).toBeNull();
  });

  it('Package 1: closes prior CLI subprocesses via session.close on switch and isolates native vs custom channel anchors across 5-leg roundtrip', async () => {
    // Create two custom channels carrying on Codex
    const chA = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Channel Alpha',
        wireProtocol: 'openai_responses',
        carrierHarness: 'codex',
        authMode: 'bearer',
        baseUrl: 'https://api.alpha.example.com/v1',
        apiKey: 'sk-alpha-test-key',
        models: [{ id: 'alpha-gpt', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', isDefault: true }],
      },
    });
    const chB = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Channel Beta',
        wireProtocol: 'openai_responses',
        carrierHarness: 'codex',
        authMode: 'bearer',
        baseUrl: 'https://api.beta.example.com/v1',
        apiKey: 'sk-beta-test-key',
        models: [{ id: 'beta-gpt', efforts: ['low', 'high'], defaultEffort: 'high', isDefault: true }],
      },
    });
    expect(chA.status).toBe(201);
    expect(chB.status).toBe(201);

    // Leg 1: Start task on Codex (native subscription)
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Composite Anchor 5-Leg Roundtrip',
        description: 'Start on native Codex',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const nativeStart = receivedStarts[receivedStarts.length - 1]!;
    const nativeSessionId = nativeStart.sessionId;

    // Fetch exact native externalThreadId saved by session.start response
    const [ses1] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, nativeSessionId)).limit(1);
    const nativeExtThreadId = ses1!.externalThreadId!;
    expect(nativeExtThreadId).toContain('ext_codex_native');

    // Leg 2: Switch to Codex (Channel A) -> MUST send session.close to old native session & NOT resume native thread!
    const closesBefore = receivedCloses.length;
    const swToA = await apiJson<{ ok: boolean; sessionId: string; handoffMode: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'codex',
          targetChannelId: chA.data.id,
          targetModel: 'alpha-gpt',
          targetEffort: 'xhigh', // Should be clamped to 'high' because alpha-gpt only supports ['low','medium','high']
          executionMode: 'execute',
          followUpPrompt: 'Work on Channel A',
        },
      },
    );
    expect(swToA.status).toBe(200);
    expect(swToA.data.handoffMode).toBe('full_portable_handoff');
    expect(receivedCloses.slice(closesBefore).some((c) => c.sessionId === nativeSessionId)).toBe(true);
    const startA = receivedStarts[receivedStarts.length - 1]!;
    expect(startA.resumeThreadId).toBeUndefined();
    expect(startA.effort).toBe('high'); // Clamped from xhigh!
    const [sesA] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, swToA.data.sessionId)).limit(1);
    const chAExtThreadId = sesA!.externalThreadId!;

    // Leg 3: Switch to Codex (Channel B) -> closes Channel A, starts fresh on Channel B
    const swToB = await apiJson<{ ok: boolean; sessionId: string; handoffMode: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'codex',
          targetChannelId: chB.data.id,
          targetModel: 'beta-gpt',
          executionMode: 'execute',
          followUpPrompt: 'Work on Channel B',
        },
      },
    );
    expect(swToB.status).toBe(200);
    expect(swToB.data.handoffMode).toBe('full_portable_handoff');
    expect(receivedCloses.some((c) => c.sessionId === swToA.data.sessionId)).toBe(true);

    // Leg 4: Switch BACK to Channel A -> MUST delta-resume Channel A's exact externalThreadId!
    const swBackA = await apiJson<{ ok: boolean; sessionId: string; handoffMode: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'codex',
          targetChannelId: chA.data.id,
          targetModel: 'alpha-gpt',
          executionMode: 'execute',
          forceFreshSession: false,
          followUpPrompt: 'Back on Channel A',
        },
      },
    );
    expect(swBackA.status).toBe(200);
    expect(swBackA.data.handoffMode).toBe('delta_since_target_last_seen');
    const resumeAStart = receivedStarts[receivedStarts.length - 1]!;
    expect(resumeAStart.resumeThreadId).toBe(chAExtThreadId);

    // Leg 5: Switch BACK to Native Codex -> MUST delta-resume native externalThreadId!
    const swBackNative = await apiJson<{ ok: boolean; sessionId: string; handoffMode: string }>(
      `/api/tasks/${taskId}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'codex',
          targetChannelId: null,
          targetModel: 'gpt-6.2-sol',
          executionMode: 'execute',
          forceFreshSession: false,
          followUpPrompt: 'Back on native Codex',
        },
      },
    );
    expect(swBackNative.status).toBe(200);
    expect(swBackNative.data.handoffMode).toBe('delta_since_target_last_seen');
    const resumeNativeStart = receivedStarts[receivedStarts.length - 1]!;
    expect(resumeNativeStart.resumeThreadId).toBe(nativeExtThreadId);
  });

  it('Package 2: isolates side-channel cross-review, consumes stagedSwitchJson in steer, and prunes future anchors on cross-harness checkpoint rewind', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Cross-Review, Steer & Rewind Consistency',
        description: 'Implement feature on Codex',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const codexSessionId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    // Complete turn 1 & capture checkpoint 1 on Codex
    sendHostEvent(taskId, codexSessionId, 'status', { status: 'idle', externalThreadId: 'codex_impl_anchor_1' });
    await new Promise((r) => setTimeout(r, 80));

    const ck1 = await apiJson<{ turnSeq: number }>(`/api/threads/${taskId}/checkpoints`, {
      method: 'POST',
      body: { label: 'Codex Turn 1' },
    });
    expect(ck1.status).toBe(201);

    // 1. Run side-channel cross-review using Codex itself -> MUST NOT overwrite codex::native anchor or inject user bubble!
    const eventsBeforeRev = await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId));
    const userBubblesBeforeRev = eventsBeforeRev.filter(
      (e) => e.eventType === 'message' && (e.payloadJson as Record<string, unknown>)?.role === 'user',
    ).length;

    const revRes = await apiJson<{ ok: boolean; sessionId: string }>(`/api/tasks/${taskId}/cross-review`, {
      method: 'POST',
      body: { reviewerHarness: 'codex', reviewerModel: 'gpt-6.2-sol', focusNote: 'Check null safety' },
    });
    expect(revRes.status).toBe(201);
    sendHostEvent(taskId, revRes.data.sessionId, 'message', { role: 'assistant', text: 'Found 1 bug. VERDICT: NEEDS_CHANGES' });
    sendHostEvent(taskId, revRes.data.sessionId, 'status', { status: 'idle', externalThreadId: 'codex_readonly_reviewer_thread' });
    await new Promise((r) => setTimeout(r, 100));

    const [taskAfterRev] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(lookupHarnessAnchor(taskAfterRev!.harnessAnchorsJson, 'codex', null)?.externalThreadId).toBe(
      'codex_impl_anchor_1',
    );
    const eventsAfterRev = await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId));
    const userBubblesAfterRev = eventsAfterRev.filter(
      (e) => e.eventType === 'message' && (e.payloadJson as Record<string, unknown>)?.role === 'user',
    ).length;
    expect(userBubblesAfterRev).toBe(userBubblesBeforeRev);

    // Apply cross-review feedback -> MUST resume codex_impl_anchor_1 (NOT codex_readonly_reviewer_thread!)
    const applyRes = await apiJson<{ ok: boolean; sessionId: string }>(`/api/tasks/${taskId}/cross-review/apply`, {
      method: 'POST',
      body: {},
    });
    expect(applyRes.status).toBe(200);
    const applyStart = receivedStarts[receivedStarts.length - 1]!;
    expect(applyStart.resumeThreadId).toBe('codex_impl_anchor_1');

    // 2. Stage switch to Claude (xhigh -> clamped to 'max' on Claude Opus 4.6) and consume via Steer!
    const staged = await apiJson<{ ok: boolean; staged: boolean }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'claude',
        targetModel: 'claude-opus-4-6',
        targetEffort: 'xhigh',
        executionMode: 'stage',
      },
    });
    expect(staged.status).toBe(200);
    expect(staged.data.staged).toBe(true);

    const steered = await apiJson<{ steered: boolean; sessionId: string; mode: string }>(
      `/api/threads/${taskId}/messages`,
      {
        method: 'POST',
        body: { prompt: 'Urgent pivot via Steer on staged Claude', dispatchMode: 'steer' },
      },
    );
    expect(steered.status).toBe(200);
    expect(steered.data.steered).toBe(true);
    const claudeSteerStart = receivedStarts[receivedStarts.length - 1]!;
    expect(claudeSteerStart.harness).toBe('claude');
    expect(claudeSteerStart.effort).toBe('max'); // xhigh clamped to max!

    // Let Claude write a Turn 2 event after Checkpoint 1
    await new Promise((r) => setTimeout(r, 80));
    sendHostEvent(taskId, steered.data.sessionId, 'message', { role: 'assistant', text: 'CLAUDE_FUTURE_TURN_2' });
    sendHostEvent(taskId, steered.data.sessionId, 'status', { status: 'idle', externalThreadId: 'claude_turn2_anchor' });
    await new Promise((r) => setTimeout(r, 80));

    // 3. Rewind back to Codex Turn 1 checkpoint -> MUST prune future anchors, clear stagedSwitchJson, align back to Codex, & refresh ledger!
    const ledgerWritesBefore = writtenArtifacts.filter((a) => a.relPath === 'ledger.md').length;
    const rwRes = await apiJson<{ ok: boolean; turnSeq: number }>(`/api/threads/${taskId}/rewind`, {
      method: 'POST',
      body: { turnSeq: ck1.data.turnSeq, restoreFiles: true },
    });
    expect(rwRes.status).toBe(200);

    const [taskAfterRewind] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(taskAfterRewind!.harness).toBe('codex');
    expect(taskAfterRewind!.stagedSwitchJson).toBeNull();
    // Both future claude anchor & non-rollback codex anchor must be pruned so no stale future memory leaks
    expect(Object.keys(taskAfterRewind!.harnessAnchorsJson ?? {})).toHaveLength(0);
    const ledgerWritesAfter = writtenArtifacts.filter((a) => a.relPath === 'ledger.md').length;
    expect(ledgerWritesAfter).toBeGreaterThan(ledgerWritesBefore);
  });

  it('Package 3: auto-switches on terminal quota error and returns in silent standby mode (zero tokens) when idle with empty queue', async () => {
    const client = new WebSocket(`${server.wsUrl}/ws/client`, { headers: { Cookie: sessionCookie } });
    const frames: WSFrame[] = [];
    client.on('message', (raw) => frames.push(JSON.parse(String(raw)) as WSFrame));
    await once(client, 'open');
    const report = async (item: QuotaSnapshotItem) => {
      const start = frames.length;
      hostWs!.send(JSON.stringify(createWSFrame('quota.report', { items: [item] })));
      return vi.waitFor(() => {
        const frame = frames.slice(start).find((f) => f.type === 'quota.report' &&
          (f.payload as { item?: QuotaSnapshotItem }).item?.modelKey === 'codex-account');
        expect(frame).toBeDefined();
        return (frame!.payload as { item: QuotaSnapshotItem }).item;
      }, { timeout: 5000 });
    };
    const waitForEvent = (seq: number) => vi.waitFor(() => {
      expect(frames.some((f) => f.type === 'host.event' && (f.payload as { seq: number }).seq === seq)).toBe(true);
    }, { timeout: 5000 });
    const paid = {
      harness: 'codex' as const,
      modelKey: 'gpt-6.2-sol',
      status: 'normal' as const,
      usedPercent: 37,
      source: 'active_push',
      detail: { planType: 'plus', sampledAt: new Date().toISOString(), windowDurationMins: 10080 },
    };
    expect(await report(paid)).toMatchObject({ detail: paid.detail });
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'claude-opus-4-6', usedPercent: 10, status: 'normal' },
    });

    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Silent Safe Return Standby Test',
        description: 'Run on Codex until 429 error',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        autoSwitchEnabled: true,
        safeReturnEnabled: true,
        autoStart: true,
      },
    });
    const taskId = created.data.id;
    const codexSes = receivedStarts[receivedStarts.length - 1]!.sessionId;

    // Emit a terminal `error` event mentioning 429 quota exhaustion (NOT `rate_limit` eventType!)
    const resetAt = new Date(Date.now() + 3600_000).toISOString();
    sendHostEvent(taskId, codexSes, 'error', { message: 'HTTP 429: usage limit exceeded for codex', resetAt });
    await waitForEvent(nextHostSeq - 1);
    const fallback = receivedStarts.at(-1)!;
    expect(fallback.harness).not.toBe('codex');
    const fallbackSesId = fallback.sessionId;

    const guarded = await report({
      ...paid,
      source: 'active_rpc',
      usedPercent: 5,
      detail: { ...paid.detail, planType: 'free', accountMetaSampledAt: new Date().toISOString() },
    });
    const [stored] = await server.dbHandle.db.select().from(quotaStates).where(and(
      eq(quotaStates.hostId, hostId), eq(quotaStates.harness, 'codex'), eq(quotaStates.modelKey, 'codex-account'),
    ));
    expect(guarded).toMatchObject({
      status: 'exhausted', source: 'passive_event', usedPercent: 100, resetAt,
      detail: { ...paid.detail, rpcMismatch: { ignoredPlanType: 'free' } },
    });
    expect(stored).toMatchObject({
      status: guarded.status, source: guarded.source, usedPercent: guarded.usedPercent,
      resetAt: new Date(resetAt), detailJson: guarded.detail,
    });
    const startsBeforeReturn = receivedStarts.length;
    sendHostEvent(taskId, fallbackSesId, 'status', { status: 'idle' });
    await waitForEvent(nextHostSeq - 1);
    const [blocked] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(blocked).toMatchObject({ harness: fallback.harness, originalHarness: 'codex', stagedSwitchJson: null });
    expect(receivedStarts.length).toBe(startsBeforeReturn);
    client.close();

    // Recover codex quota -> emit status=idle on fallback session -> safe-point return MUST use `stage` (0 new session.start calls!)
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'codex', modelKey: 'gpt-6.2-sol', usedPercent: 5, status: 'normal' },
    });
    sendHostEvent(taskId, fallbackSesId, 'status', { status: 'idle' });

    const returnDeadline = Date.now() + 5_000;
    let returnedRow: typeof tasks.$inferSelect | undefined;
    while (Date.now() < returnDeadline) {
      const [row] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (row && row.harness === 'codex' && row.stagedSwitchJson) {
        returnedRow = row;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(returnedRow?.harness).toBe('codex');
    expect(returnedRow?.stagedSwitchJson?.targetHarness).toBe('codex');
    // Zero extra session.start turns spawned on silent standby return!
    expect(receivedStarts.length).toBe(startsBeforeReturn);
  });

  it('Package 4: warns on same-directory concurrent writer, safely interrupts conflicting task, indexes screenshot attachments, and warns on text-only model', async () => {
    // Two main_dir tasks sharing exact same C:\work\repo directory
    const taskA = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Occupied MainDir Task A',
        description: 'Actively editing repo',
        mode: 'main_dir',
        harness: 'codex',
        autoStart: true,
      },
    });
    expect(taskA.status).toBe(201);
    const taskASessionId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    const taskB = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Task B With Screenshot',
        description: 'Inspect screenshot UI bug',
        mode: 'main_dir',
        harness: 'codex',
        autoStart: true,
      },
    });
    expect(taskB.status).toBe(201);

    // Send an image attachment on Task B (writes `.agents/task/attachments/...`) + insert an image artifact
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await apiJson(`/api/tasks/${taskB.data.id}/messages`, {
      method: 'POST',
      body: {
        prompt: 'Check this button alignment screenshot',
        attachments: [{ name: 'ui-bug.png', mimeType: 'image/png', dataBase64: tinyPngBase64 }],
      },
    });
    await server.dbHandle.db.insert(artifacts).values({
      id: 'art_img_boundary_1',
      taskId: taskB.data.id,
      kind: 'image',
      title: 'Generated UI Mockup',
      filePath: '.agents/task/assets/mockup.png',
      mimeType: 'image/png',
    });

    // Preflight Task B switching to text-only DSH model -> MUST emit BOTH directory_occupied AND missing_image_capability!
    const pf = await apiJson<{
      status: string;
      warnings: Array<{ kind: string; name: string; message: string }>;
      conflictingTasks?: Array<{ taskId: string; title: string }>;
    }>(`/api/tasks/${taskB.data.id}/switch-preflight`, {
      method: 'POST',
      body: {
        targetHarness: 'dsh',
        targetModel: 'deepseek-text-only',
      },
    });
    expect(pf.status).toBe(200);
    expect(pf.data.status).toBe('needs_confirmation');
    expect(pf.data.warnings.some((w) => w.kind === 'directory_occupied')).toBe(true);
    expect(pf.data.warnings.some((w) => w.kind === 'missing_image_capability' && w.name === 'deepseek-text-only')).toBe(
      true,
    );
    expect(pf.data.conflictingTasks?.some((c) => c.taskId === taskA.data.id)).toBe(true);

    // Switch Task B to Claude with interruptConflictingTasks: true -> closes Task A's session AND includes visual asset index in handoff!
    const handoffsBefore = writtenHandoffs.length;
    const sw = await apiJson<{ ok: boolean; handoffMarkdown: string }>(
      `/api/tasks/${taskB.data.id}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'claude',
          targetModel: 'claude-opus-4-6',
          executionMode: 'execute',
          interruptConflictingTasks: true,
          followUpPrompt: 'Fix alignment based on screenshot',
        },
      },
    );
    expect(sw.status).toBe(200);
    expect(receivedCloses.some((c) => c.sessionId === taskASessionId)).toBe(true);
    const [taskAAfter] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskA.data.id)).limit(1);
    expect(taskAAfter!.status).toBe('review');

    const latestHandoff = writtenHandoffs[handoffsBefore] ?? sw.data.handoffMarkdown;
    expect(latestHandoff).toContain('## 视觉截图与图片产物索引');
    expect(latestHandoff).toContain('.agents/task/attachments/');
    expect(latestHandoff).toContain('.agents/task/assets/mockup.png');
  });

  it('Standby revert & staged settings sync: records source fields, syncs model/effort patches, and clears stagedSwitch on revert without duplicate events', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Standby Revert And Settings Sync',
        description: 'Run on codex before staging antigravity',
        mode: 'worktree',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;

    // 1. Stage switch from Codex -> Antigravity
    const stageRes = await apiJson<{ ok: boolean; staged: boolean }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'antigravity',
        targetModel: 'gemini-4-neon',
        targetEffort: 'high',
        executionMode: 'stage',
      },
    });
    expect(stageRes.status).toBe(200);
    expect(stageRes.data.staged).toBe(true);

    const [afterStage] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const stagedObj = afterStage!.stagedSwitchJson as Record<string, unknown> | null;
    expect(stagedObj).toBeTruthy();
    expect(stagedObj!.fromHarness).toBe('codex');
    expect(stagedObj!.fromChannelId).toBeNull();
    expect(stagedObj!.fromModel).toBe('gpt-6.2-sol');
    expect(stagedObj!.fromEffort).toBe('xhigh');
    expect(stagedObj!.targetHarness).toBe('antigravity');
    expect(stagedObj!.targetModel).toBe('gemini-4-neon');

    const countStagedMilestones = async () => {
      const evs = await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId));
      return evs.filter(
        (e) =>
          e.eventType === 'status' &&
          (e.payloadJson as Record<string, unknown> | null)?.kind === 'executor_staged',
      ).length;
    };
    expect(await countStagedMilestones()).toBe(1);

    // 2. Patch model & effort while staged -> updates both task row and stagedSwitchJson
    const patchRes = await apiJson<{ ok: boolean }>(`/api/tasks/${taskId}/settings`, {
      method: 'PATCH',
      body: {
        model: 'gemini-4-carbon',
        effort: 'medium',
      },
    });
    expect(patchRes.status).toBe(200);

    const [afterPatch] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const stagedPatched = afterPatch!.stagedSwitchJson as Record<string, unknown> | null;
    expect(afterPatch!.model).toBe('gemini-4-carbon');
    expect(afterPatch!.effort).toBe('medium');
    expect(stagedPatched!.targetModel).toBe('gemini-4-carbon');
    expect(stagedPatched!.targetEffort).toBe('medium');

    // 3. Revert back to original Codex via stage mode -> clears stagedSwitchJson, restores fromModel/fromEffort, AND deletes uncommitted executor_staged divider
    const revertRes = await apiJson<{ ok: boolean; staged: boolean }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'codex',
        targetChannelId: null,
        executionMode: 'stage',
        reason: '取消待命切换，恢复原引擎',
      },
    });
    expect(revertRes.status).toBe(200);
    expect(revertRes.data.staged).toBe(false);

    const [afterRevert] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(afterRevert!.harness).toBe('codex');
    expect(afterRevert!.model).toBe('gpt-6.2-sol');
    expect(afterRevert!.effort).toBe('xhigh');
    expect(afterRevert!.stagedSwitchJson).toBeNull();
    expect(await countStagedMilestones()).toBe(0);

    // 4. Stage again from failed/exhausted Codex -> Antigravity, then commit resume_interrupted -> originalModel MUST stay 'gpt-6.2-sol' (NOT 'gemini-4-neon')!
    await server.dbHandle.db
      .update(tasks)
      .set({ status: 'failed' })
      .where(eq(tasks.id, taskId));
    const reStage = await apiJson<{ ok: boolean; staged: boolean }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'antigravity',
        targetModel: 'gemini-4-neon',
        targetEffort: 'high',
        executionMode: 'stage',
      },
    });
    expect(reStage.status).toBe(200);
    expect(await countStagedMilestones()).toBe(1);

    const resumeRes = await apiJson<{ ok: boolean }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'antigravity',
        targetModel: 'gemini-4-neon',
        targetEffort: 'high',
        executionMode: 'resume_interrupted',
      },
    });
    expect(resumeRes.status).toBe(200);
    const [afterResume] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(afterResume!.originalHarness).toBe('codex');
    expect(afterResume!.originalChannelId).toBeNull();
    expect(afterResume!.originalModel).toBe('gpt-6.2-sol');
  });

  it('Full Antigravity Migration: auto-bridges global source MCPs/skills with 0 tool_calls, persists bridge across stateless resume, closes running sessions with reason, and routes child MCP sessions onto Antigravity', async () => {
    clearCapabilityInspectCache();
    mockCapabilityOverride = {
      mcpServers: [
        {
          name: 'tuilan_recall',
          transport: 'stdio',
          configuredIn: ['codex'],
          commandBase: 'node',
          portable: true,
        },
        {
          name: 'wechat_devtools',
          transport: 'stdio',
          configuredIn: ['codex'],
          commandBase: 'npx',
          portable: true,
        },
        {
          name: 'unused_missing_env',
          transport: 'http',
          configuredIn: ['codex'],
          urlHost: 'https://unused.example',
          requiredEnvKeys: ['SECRET_MISSING'],
          missingEnvKeys: ['SECRET_MISSING'],
          portable: true,
        },
      ],
      skills: [
        {
          slug: 'wechatide-skill',
          trigger: '/wechatide-skill',
          name: 'wechatide-skill',
          description: 'Codex-only WeChat IDE skill',
          source: 'global_skill',
          nativeHarnesses: ['codex'],
          filePath: 'C:\\Users\\KSG\\.codex\\skills\\wechatide-skill\\SKILL.md',
          portable: true,
        },
        {
          slug: 'tuilan-recall',
          trigger: '/tuilan-recall',
          name: 'tuilan-recall',
          description: 'Shared across all harnesses',
          source: 'global_skill',
          nativeHarnesses: ['codex', 'claude', 'droid', 'antigravity', 'dsh'],
          filePath: 'C:\\Users\\KSG\\.agents\\skills\\tuilan-recall\\SKILL.md',
          portable: true,
        },
      ],
    };

    try {
      // 1. Create a Codex master task with 0 prior MCP tool_calls (isolated worktree so prior test's main_dir task doesn't conflict)
      const created = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: '推栏全量召回总控测试',
          description: '主控任务（初始在 Codex 上运行）',
          mode: 'worktree',
          harness: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
          autoStart: true,
        },
      });
      expect(created.status).toBe(201);
      const parentTaskId = created.data.id;
      const initialCodexSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

      // 2. Switch running Codex task -> Antigravity:
      //    - MUST send session.close with reason='executor_switch'
      //    - MUST auto-bridge global portable Codex MCPs ('tuilan_recall', 'wechat_devtools') & Codex-only skill ('wechatide-skill')
      //    - MUST NOT warn on unused_missing_env or redundantly mirror shared 'tuilan-recall'
      const closesBefore = receivedCloses.length;
      const pf = await apiJson<{
        status: string;
        autoBridgeMcps: string[];
        autoBridgeSkills: string[];
        warnings: unknown[];
      }>(`/api/tasks/${parentTaskId}/switch-preflight`, {
        method: 'POST',
        body: { targetHarness: 'antigravity', targetModel: 'gemini-4-neon' },
      });
      expect(pf.status).toBe(200);
      expect(pf.data.status).toBe('compatible');
      expect(pf.data.autoBridgeMcps).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(pf.data.autoBridgeSkills).toEqual(['wechatide-skill']);

      const sw = await apiJson<{ ok: boolean; sessionId: string; bridgedMcps?: string[]; bridgedSkills?: string[] }>(
        `/api/tasks/${parentTaskId}/switch-executor`,
        {
          method: 'POST',
          body: {
            targetHarness: 'antigravity',
            targetModel: 'gemini-4-neon',
            targetEffort: 'xhigh',
            executionMode: 'execute',
            followUpPrompt: '全量切换至 Antigravity 并接管子会话',
          },
        },
      );
      expect(sw.status).toBe(200);
      const closeCmd = receivedCloses.slice(closesBefore).find((c) => c.sessionId === initialCodexSesId);
      expect(closeCmd).toBeTruthy();
      expect(closeCmd?.reason).toBe('executor_switch');

      const agyStart1 = receivedStarts[receivedStarts.length - 1]!;
      expect(agyStart1.harness).toBe('antigravity');
      expect(agyStart1.bridgeMcpNames).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(agyStart1.bridgeSkillSlugs).toEqual(['wechatide-skill']);

      // 3. Simulate session release & stateless resume via sendMessage -> MUST preserve bridgedMcps & bridgedSkills!
      await server.dbHandle.db
        .update(sessions)
        .set({ status: 'released', endedAt: new Date() })
        .where(eq(sessions.id, sw.data.sessionId));
      const [parentAfterSwitch] = await server.dbHandle.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, parentTaskId))
        .limit(1);
      const agyAnchor = lookupHarnessAnchor(parentAfterSwitch!.harnessAnchorsJson, 'antigravity', null);
      expect(agyAnchor?.bridgedMcps).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(agyAnchor?.bridgedSkills).toEqual(['wechatide-skill']);

      const msgRes = await apiJson<{ sessionId: string }>(`/api/tasks/${parentTaskId}/messages`, {
        method: 'POST',
        body: { prompt: '继续推进第 39 项' },
      });
      expect(msgRes.status).toBe(200);
      const agyStart2 = receivedStarts[receivedStarts.length - 1]!;
      expect(agyStart2.harness).toBe('antigravity');
      expect(agyStart2.bridgeMcpNames).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(agyStart2.bridgeSkillSlugs).toEqual(['wechatide-skill']);

      // 4. Seed an external Codex child thread (Main 39) on this host & test cc_agent MCP tools!
      const extNow = new Date();
      await server.dbHandle.db.insert(externalSessions).values({
        id: 'ext_main39_test',
        hostId,
        harness: 'codex',
        externalId: '01a252fd-4dfd-7910-85d3-eed25d8087d1',
        title: '推栏 39｜主控｜我的阅读与互动记录',
        cwd: 'C:\\work\\repo',
        updatedAtExt: extNow,
        activeWriting: false,
        summaryJson: {
          snippet: 'Main 39 paused at storage adapter',
          lastMessages: [
            { role: 'user', text: '修复第 39 项 Taro Storage 适配', timestamp: extNow.toISOString() },
          ],
        },
        syncedAt: extNow,
      });

      const startsBeforeMcp = receivedStarts.length;

      // 4a. list_external_sessions
      const listRes = await apiJson<{ result?: { structuredContent?: { sessions?: Array<{ externalId: string }> } } }>(
        '/api/mcp',
        {
          method: 'POST',
          headers: { 'x-cc-task-id': parentTaskId },
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_external_sessions', arguments: { query: '推栏 39' } },
          },
        },
      );
      expect(listRes.status).toBe(200);
      expect(listRes.data.result?.structuredContent?.sessions?.some((s) => s.externalId === '01a252fd-4dfd-7910-85d3-eed25d8087d1')).toBe(true);

      // 4b. takeover_external_session -> MUST run on Antigravity (inheriting parent harness), link parentTaskId, and bridge MCPs/skills!
      const takeoverRes = await apiJson<{
        result?: { structuredContent?: { ok: boolean; taskId: string; harness: string } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'takeover_external_session',
            arguments: {
              externalId: '01a252fd-4dfd-7910-85d3-eed25d8087d1',
              cwd: 'C:\\work\\repo\\tuilan-wt-39',
              prompt: '请在 Antigravity 上继续完成第 39 项修复与验收',
            },
          },
        },
      });
      expect(takeoverRes.status).toBe(200);
      const child39Id = takeoverRes.data.result?.structuredContent?.taskId;
      expect(child39Id).toBeTruthy();
      expect(takeoverRes.data.result?.structuredContent?.harness).toBe('antigravity');
      const [child39Row] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, child39Id!)).limit(1);
      expect(child39Row?.parentTaskId).toBe(parentTaskId);
      expect(child39Row?.worktreePath).toBe('C:\\work\\repo\\tuilan-wt-39');

      // 4c. dispatch without explicit harness -> MUST inherit parent's antigravity harness & bridged MCPs/skills!
      const dispatchRes = await apiJson<{
        result?: { structuredContent?: { subtaskId: string; harness: string; model: string } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'dispatch',
            arguments: {
              role: 'reviewer',
              title: '第 58 项隐私 Gate 独立审查',
              goal: '审查第 58 项启动隐私 Gate 逻辑',
              worktreeMode: 'main_dir',
            },
          },
        },
      });
      expect(dispatchRes.status).toBe(200);
      expect(dispatchRes.data.result?.structuredContent?.harness).toBe('antigravity');

      // 4d. send_task_message to an older Codex task -> autoAlignHarness MUST switch it to Antigravity!
      const oldCodexChild = await apiJson<{ id: string }>('/api/tasks', {
        method: 'POST',
        body: {
          projectId,
          title: '旧 Codex 子任务 50',
          description: '历史任务',
          mode: 'main_dir',
          harness: 'codex',
          model: 'gpt-6.2-sol',
          autoStart: false,
        },
      });
      const startsAfterCreateOld = receivedStarts.length;
      const sendMsgRes = await apiJson<{
        result?: { structuredContent?: { ok: boolean; harness: string; switched: boolean } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'send_task_message',
            arguments: {
              targetTaskId: oldCodexChild.data.id,
              prompt: '请在 Antigravity 下收口第 50 项素材依赖',
            },
          },
        },
      });
      expect(sendMsgRes.status).toBe(200);
      expect(sendMsgRes.data.result?.structuredContent?.harness).toBe('antigravity');
      expect(sendMsgRes.data.result?.structuredContent?.switched).toBe(true);

      // Verify ZERO codex sessions were spawned by any of the MCP child calls!
      const mcpStarts = receivedStarts.slice(startsBeforeMcp);
      expect(mcpStarts.length).toBeGreaterThanOrEqual(3);
      expect(mcpStarts.every((s) => s.harness === 'antigravity')).toBe(true);
      expect(mcpStarts[0]!.bridgeMcpNames).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(mcpStarts[0]!.bridgeSkillSlugs).toEqual(['wechatide-skill']);

      // 4e. Switch parent within Antigravity (gemini-4-neon -> claude-sonnet-5-5, high) and verify
      //     both explicit-harness `dispatch` AND `send_task_message` on existing Antigravity children inherit claude-sonnet-5-5!
      const patchRes = await apiJson<{ ok: boolean }>(`/api/tasks/${parentTaskId}/settings`, {
        method: 'PATCH',
        body: { model: 'claude-sonnet-5-5', effort: 'high' },
      });
      expect(patchRes.status).toBe(200);

      const sonnetDispatch = await apiJson<{
        result?: { structuredContent?: { subtaskId: string; harness: string; model: string } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'dispatch',
            arguments: {
              role: 'reviewer',
              harness: 'antigravity',
              title: 'Sonnet 5.5 子任务继承验证',
              goal: '验证显式传 harness=antigravity 时继承主控 claude-sonnet-5-5',
              worktreeMode: 'main_dir',
            },
          },
        },
      });
      expect(sonnetDispatch.status).toBe(200);
      expect(sonnetDispatch.data.result?.structuredContent?.harness).toBe('antigravity');
      expect(sonnetDispatch.data.result?.structuredContent?.model).toBe('claude-sonnet-5-5');

      // Mark existing Antigravity child39 session released so send_task_message resumes it on claude-sonnet-5-5
      await server.dbHandle.db
        .update(sessions)
        .set({ status: 'released', endedAt: new Date() })
        .where(eq(sessions.taskId, child39Id!));
      const startsBeforeSonnetMsg = receivedStarts.length;
      const sonnetMsg = await apiJson<{
        result?: { structuredContent?: { ok: boolean; harness: string; model: string } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'send_task_message',
            arguments: {
              targetTaskId: child39Id,
              prompt: '切换至 claude-sonnet-5-5 继续推进',
            },
          },
        },
      });
      expect(sonnetMsg.status).toBe(200);
      expect(sonnetMsg.data.result?.structuredContent?.harness).toBe('antigravity');
      expect(sonnetMsg.data.result?.structuredContent?.model).toBe('claude-sonnet-5-5');
      expect(receivedStarts[startsBeforeSonnetMsg]?.model).toBe('claude-sonnet-5-5');

      // 4f. 3-hop switch: antigravity -> droid (deepseek-v4.1-flash-1017) MUST preserve original Codex
      //     bridged MCPs ('tuilan_recall', 'wechat_devtools') and skill ('wechatide-skill') across both
      //     the master switch and subsequent send_task_message child switches!
      const droidPf = await apiJson<{
        status: string;
        autoBridgeMcps: string[];
        autoBridgeSkills: string[];
      }>(`/api/tasks/${parentTaskId}/switch-preflight`, {
        method: 'POST',
        body: { targetHarness: 'droid', targetModel: 'deepseek-v4.1-flash-1017' },
      });
      expect(droidPf.status).toBe(200);
      expect(droidPf.data.autoBridgeMcps).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(droidPf.data.autoBridgeSkills).toEqual(['wechatide-skill']);

      const startsBeforeDroid = receivedStarts.length;
      const droidSw = await apiJson<{
        ok: boolean;
        sessionId: string;
        bridgedMcps?: string[];
        bridgedSkills?: string[];
      }>(`/api/tasks/${parentTaskId}/switch-executor`, {
        method: 'POST',
        body: {
          targetHarness: 'droid',
          targetModel: 'deepseek-v4.1-flash-1017',
          targetEffort: 'high',
          executionMode: 'execute',
          followUpPrompt: '切至 Droid DeepSeek 1017 继续',
        },
      });
      expect(droidSw.status).toBe(200);
      expect(droidSw.data.bridgedMcps).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(droidSw.data.bridgedSkills).toEqual(['wechatide-skill']);
      const droidStart = receivedStarts[startsBeforeDroid]!;
      expect(droidStart.harness).toBe('droid');
      expect(droidStart.model).toBe('deepseek-v4.1-flash-1017');
      expect(droidStart.bridgeMcpNames).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(droidStart.bridgeSkillSlugs).toEqual(['wechatide-skill']);

      const startsBeforeChildDroid = receivedStarts.length;
      const childDroidMsg = await apiJson<{
        result?: { structuredContent?: { ok: boolean; harness: string; model: string; switched: boolean } };
      }>('/api/mcp', {
        method: 'POST',
        headers: { 'x-cc-task-id': parentTaskId },
        body: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'send_task_message',
            arguments: {
              targetTaskId: child39Id,
              prompt: '切至 Droid deepseek-v4.1-flash-1017 继续推进',
            },
          },
        },
      });
      expect(childDroidMsg.status).toBe(200);
      expect(childDroidMsg.data.result?.structuredContent?.harness).toBe('droid');
      expect(childDroidMsg.data.result?.structuredContent?.model).toBe('deepseek-v4.1-flash-1017');
      expect(childDroidMsg.data.result?.structuredContent?.switched).toBe(true);
      const childDroidStart = receivedStarts[startsBeforeChildDroid]!;
      expect(childDroidStart.harness).toBe('droid');
      expect(childDroidStart.model).toBe('deepseek-v4.1-flash-1017');
      expect(childDroidStart.bridgeMcpNames).toEqual(['tuilan_recall', 'wechat_devtools']);
      expect(childDroidStart.bridgeSkillSlugs).toEqual(['wechatide-skill']);
      void startsAfterCreateOld;
    } finally {
      mockCapabilityOverride = null;
      clearCapabilityInspectCache();
    }
  });

  it('FR-QUO-06 dual-pool safe-point return isolates Factory/Antigravity pools and preserves original executor on transient switch failure', async () => {
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
    const waitForTask = async (
      taskId: string,
      pred: (row: typeof tasks.$inferSelect) => boolean,
    ): Promise<typeof tasks.$inferSelect | undefined> => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const [row] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
        if (row && pred(row)) return row;
        await new Promise((r) => setTimeout(r, 40));
      }
      return undefined;
    };

    // 1. Factory Droid dual-pool (Standard <-> Core on same harness & channelId)
    const factoryChRes = await apiJson<{ id: string }>('/api/model-channels', {
      method: 'POST',
      body: {
        name: 'Factory Safe Return',
        wireProtocol: 'factory_subscription',
        carrierHarness: 'droid',
        baseUrl: 'https://api.factory.ai',
        models: [
          { id: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: ['high'], defaultEffort: 'high', isDefault: true },
          { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek Core', efforts: ['high'], defaultEffort: 'high' },
        ],
      },
    });
    expect(factoryChRes.status).toBe(201);
    const factoryChId = factoryChRes.data.id;

    const droidTaskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId, title: 'Droid Dual-Pool Safe Return', description: 'Failed over to Core',
        mode: 'worktree', harness: 'droid', channelId: factoryChId, model: 'deepseek-v4.1-flash-1017',
        safeReturnEnabled: true, autoStart: true,
      },
    });
    expect(droidTaskRes.status).toBe(201);
    const droidTaskId = droidTaskRes.data.id;
    const droidSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    await server.dbHandle.db
      .update(tasks)
      .set({ originalHarness: 'droid', originalChannelId: factoryChId, originalModel: 'claude-opus-5-5' })
      .where(eq(tasks.id, droidTaskId));

    // Standard STILL exhausted while Core healthy & row status='normal' -> MUST NOT bounce back!
    await server.dbHandle.db.insert(quotaStates).values({
      id: 'qst_factory_safe_ret',
      hostId,
      harness: 'droid',
      modelKey: `channel:${factoryChId}`,
      usedPercent: 5,
      status: 'normal',
      source: 'active_rpc',
      detailJson: {
        wireProtocol: 'factory_subscription',
        factoryPools: {
          standard: { exhausted: true, warning: false, effectiveRemainingPct: 0, primaryResetAt: futureReset },
          core: { exhausted: false, warning: false, effectiveRemainingPct: 95, primaryResetAt: null },
        },
      },
    });
    sendHostEvent(droidTaskId, droidSesId, 'status', { status: 'idle', turn: 'completed' });
    await new Promise((r) => setTimeout(r, 150));
    const [stillOnCore] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, droidTaskId)).limit(1);
    expect(stillOnCore?.model).toBe('deepseek-v4.1-flash-1017');
    expect(stillOnCore?.originalModel).toBe('claude-opus-5-5');

    // Standard recovers while Core exhausted (row status='exhausted') -> MUST return to claude-opus-5-5!
    await server.dbHandle.db
      .update(quotaStates)
      .set({
        usedPercent: 100,
        status: 'exhausted',
        detailJson: {
          wireProtocol: 'factory_subscription',
          factoryPools: {
            standard: { exhausted: false, warning: false, effectiveRemainingPct: 90, primaryResetAt: null },
            core: { exhausted: true, warning: false, effectiveRemainingPct: 0, primaryResetAt: futureReset },
          },
        },
      })
      .where(eq(quotaStates.id, 'qst_factory_safe_ret'));
    sendHostEvent(droidTaskId, droidSesId, 'status', { status: 'idle', turn: 'completed' });
    const droidReturned = await waitForTask(droidTaskId, (r) => r.model === 'claude-opus-5-5' && r.originalHarness === null);
    expect(droidReturned).toMatchObject({ harness: 'droid', channelId: factoryChId, model: 'claude-opus-5-5', originalHarness: null, originalModel: null });

    // 2. Antigravity dual-pool: gemini-models recovered while claude-gpt-models exhausted -> returns to gemini-4-neon!
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'antigravity', modelKey: 'gemini-models', usedPercent: 10, status: 'normal' },
    });
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'antigravity', modelKey: 'claude-gpt-models', usedPercent: 100, status: 'exhausted', resetAt: futureReset },
    });
    const agyTaskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId, title: 'Antigravity Dual-Pool Safe Return', description: 'Failed over to Claude pool',
        mode: 'worktree', harness: 'antigravity', model: 'claude-opus-5-5', safeReturnEnabled: true, autoStart: true,
      },
    });
    expect(agyTaskRes.status).toBe(201);
    const agyTaskId = agyTaskRes.data.id;
    const agySesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    await server.dbHandle.db
      .update(tasks)
      .set({ originalHarness: 'antigravity', originalChannelId: null, originalModel: 'gemini-4-neon' })
      .where(eq(tasks.id, agyTaskId));
    sendHostEvent(agyTaskId, agySesId, 'status', { status: 'idle', turn: 'completed' });
    const agyReturned = await waitForTask(agyTaskId, (r) => r.model === 'gemini-4-neon' && r.originalHarness === null);
    expect(agyReturned).toMatchObject({ harness: 'antigravity', model: 'gemini-4-neon', originalHarness: null });

    // 3. Transient failure during resume_interrupted safe-point return preserves originalHarness/originalModel for retry!
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'codex', modelKey: 'gpt-6.2-sol', usedPercent: 5, status: 'normal' },
    });
    const retryTaskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId, title: 'Safe Return Transient Failure Preservation', description: 'Retain primary on error',
        mode: 'worktree', harness: 'claude', model: 'claude-opus-4-6', safeReturnEnabled: true, autoStart: true,
      },
    });
    expect(retryTaskRes.status).toBe(201);
    const retryTaskId = retryTaskRes.data.id;
    const retrySesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    await server.dbHandle.db
      .update(tasks)
      .set({ originalHarness: 'codex', originalChannelId: null, originalModel: 'gpt-6.2-sol' })
      .where(eq(tasks.id, retryTaskId));
    const [wf] = await server.dbHandle.db.select({ id: workflows.id }).from(workflows).limit(1);
    await server.dbHandle.db.insert(workflowRuns).values({
      id: 'wfr_safe_ret_1', workflowId: wf!.id, taskId: retryTaskId, status: 'running',
    });

    mockFailNextSessionStartError = 'simulated transient host disconnect during safe return';
    const startsBeforeFail = receivedStarts.length;
    sendHostEvent(retryTaskId, retrySesId, 'status', { status: 'idle', turn: 'completed' });
    const failDeadline = Date.now() + 3_000;
    while (Date.now() < failDeadline && receivedStarts.length === startsBeforeFail) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(receivedStarts.length).toBeGreaterThan(startsBeforeFail);
    await new Promise((r) => setTimeout(r, 120));
    const [afterFailedReturn] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, retryTaskId)).limit(1);
    expect(afterFailedReturn).toMatchObject({ originalHarness: 'codex', originalModel: 'gpt-6.2-sol' });

    // Retry on next settled turn now succeeds and clears originalHarness/originalModel!
    const latestAfterFail = receivedStarts[receivedStarts.length - 1]!.sessionId;
    sendHostEvent(retryTaskId, latestAfterFail, 'status', { status: 'idle', turn: 'completed' });
    const afterRetrySuccess = await waitForTask(retryTaskId, (r) => r.harness === 'codex' && r.originalHarness === null);
    expect(afterRetrySuccess).toMatchObject({ harness: 'codex', model: 'gpt-6.2-sol', originalHarness: null });
  });
});

describe('ACP v0.4.14 Extended Turn, Prior-Session Teardown, Reconnect Cleanup & Subtask Wakeup Coalescing', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let deviceToken = '';
  let projectId = '';
  let nextHostSeq = 1;

  const receivedStarts: SessionStartCommand[] = [];
  const receivedCloses: Array<{ sessionId: string; taskId: string; reason?: string }> = [];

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
    const rawText = await res.text();
    return {
      status: res.status,
      data: (rawText ? JSON.parse(rawText) : null) as T,
      setCookie: res.headers.get('set-cookie'),
    };
  }

  function sendHostEvent(taskId: string, sessionId: string, eventType: string, payload: Record<string, unknown>) {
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

  async function connectMockHost(lastSeq: number): Promise<WebSocket> {
    const ws = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'ACP-HARDENING-WIN',
              os: 'windows',
              arch: 'amd64',
              version: '0.4.14',
              lastSeq,
              capabilities: [
                'session.release_lock',
                'session.steer',
                'git.checkpoints',
                'capabilities.inspect',
                'git.workspace.snapshot',
                'mcp.inject',
              ],
              clis: [
                {
                  kind: 'antigravity',
                  installed: true,
                  version: '1.0.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
                {
                  kind: 'droid',
                  installed: true,
                  version: '0.42.0',
                  capabilities: { activeSteer: false, conversationRollback: false },
                },
              ],
            }),
          ),
        );
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { branchName?: string; taskId?: string; mode?: string; repoPath?: string };
          const wtPath =
            p.mode === 'main_dir' && p.repoPath
              ? p.repoPath
              : `C:\\work\\wt\\${p.taskId ?? 'tsk'}`;
          ws.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { worktreePath: wtPath, branchName: p.branchName ?? 'cc/wt', mode: p.mode ?? 'worktree' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.capture') {
          ws.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { refName: 'refs/cc-agent/checkpoints/turn-1', baseCommit: '11111111', treeSha: 'tree_1', authoredFiles: [], additions: 0, deletions: 0 } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.workspace.snapshot') {
          ws.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { headSha: '11111111', dirtyFiles: [] } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as SessionStartCommand;
          receivedStarts.push(p);
          const extId = p.resumeThreadId || `ext_${p.harness}_${receivedStarts.length}`;
          ws.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId, externalThreadId: extId } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.close') {
          const p = (frame.payload ?? {}) as { sessionId: string; taskId: string; reason?: string };
          receivedCloses.push(p);
          ws.send(JSON.stringify(createWSFrame('session.response', { ok: true, data: { closed: true } }, { id: frame.id })));
        } else if (frame.type === 'session.interrupt' || frame.type === 'session.send') {
          ws.send(JSON.stringify(createWSFrame('session.response', { ok: true, data: { ok: true } }, { id: frame.id })));
        }
      });
      ws.once('error', reject);
    });
    return ws;
  }

  beforeAll(async () => {
    server = await startCloudServer({
      port: 0,
      databaseUrl: 'pglite://memory',
      bootstrapToken: 'test-bootstrap-acp-hardening',
      sessionSecret: 'test-acp-hardening-secret-0123456789abcdef',
      sessionServiceOptions: {
        acpExtendedQuietAfterMessageMs: 80,
        acpExtendedQuietDefaultMs: 260,
        acpIdleReleaseMs: 200,
      },
    });

    const startRes = await apiJson<{ userId: string; username: string; displayName: string; totpSecret: string }>(
      '/api/auth/bootstrap/start',
      {
        method: 'POST',
        body: { bootstrapToken: 'test-bootstrap-acp-hardening', username: 'owner', displayName: 'Owner' },
      },
    );
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-acp-hardening',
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
      body: { labelHint: 'ACP-HARDENING-WIN' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'ACP-HARDENING-WIN',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.14',
        defaultCloneRoot: 'C:\\work',
      },
    });
    hostId = paired.data.hostId;
    deviceToken = paired.data.deviceToken;
    hostWs = await connectMockHost(0);

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'acp-hardening-repo',
        repoPath: 'C:\\work\\repo',
        defaultBranch: 'main',
      },
    });
    projectId = projRes.data.id;
  }, 30_000);

  afterAll(async () => {
    try {
      hostWs?.close();
    } catch {}
    await server?.close();
  });

  it('suppresses legacy v0.4.14 10m ACP prompt timeout while streaming and settles cleanly after quiet window', async () => {
    const created = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '长耗时 Antigravity 任务',
        description: '模拟超过 10 分钟但仍在实时输出的任务',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        autoStart: true,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.data.id;
    const sesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    // 1. Stream active reasoning + message chunks before the legacy 10m timeout fires
    sendHostEvent(taskId, sesId, 'reasoning', { delta: true, text: '正在执行长构建校验...' });
    sendHostEvent(taskId, sesId, 'message', { role: 'assistant', delta: true, text: '阶段一已完成' });
    await new Promise((r) => setTimeout(r, 40));

    // 2. Legacy cc-host v0.4.14 emits error + status:failed at the 10m wall-clock boundary
    const timeoutMsg = 'timeout waiting for session/prompt: context deadline exceeded';
    sendHostEvent(taskId, sesId, 'error', { message: timeoutMsg });
    sendHostEvent(taskId, sesId, 'status', {
      status: 'failed',
      turn: 'failed',
      reason: 'prompt_error',
      error: timeoutMsg,
    });
    await new Promise((r) => setTimeout(r, 35));

    // Verify false timeout events were deleted and session/task stayed running!
    const [sesMid] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, sesId)).limit(1);
    const [taskMid] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(sesMid?.status).toBe('running');
    expect(taskMid?.status).toBe('running');

    const badEvents = await server.dbHandle.db
      .select()
      .from(hostEvents)
      .where(and(eq(hostEvents.sessionId, sesId), eq(hostEvents.eventType, 'error')));
    expect(badEvents).toHaveLength(0);

    // 3. Emit final assistant message chunk and wait for quiet window (80ms) to settle & close
    sendHostEvent(taskId, sesId, 'message', { role: 'assistant', delta: true, text: '全部验收通过。' });
    await new Promise((r) => setTimeout(r, 220));

    const closeCmd = receivedCloses.find(
      (c) => c.sessionId === sesId && c.reason === 'extended_turn_completed',
    );
    expect(closeCmd).toBeTruthy();

    const [sesEnd] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, sesId)).limit(1);
    const [taskEnd] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(sesEnd?.status).toBe('released');
    expect(sesEnd?.endedAt).toBeTruthy();
    expect(taskEnd?.status).toBe('review');
  });

  it('tears down prior unended sessions in startSessionForTask and cleans leaked ghosts/idle ACP on live reconnect', async () => {
    // 1. startSessionForTask teardown of prior unended failed session
    const t1 = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '替换会话自动回收测试',
        description: '验证旧未关闭会话被 session_replaced 回收',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const oldSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    await server.dbHandle.db
      .update(sessions)
      .set({ status: 'failed', endedAt: null })
      .where(eq(sessions.id, oldSesId));

    const closesBefore = receivedCloses.length;
    const msgRes = await apiJson<{ sessionId: string }>(`/api/tasks/${t1.data.id}/messages`, {
      method: 'POST',
      body: { prompt: '重试任务' },
    });
    expect(msgRes.status).toBe(200);
    expect(
      receivedCloses
        .slice(closesBefore)
        .some((c) => c.sessionId === oldSesId && c.reason === 'session_replaced'),
    ).toBe(true);
    const [oldSesRow] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, oldSesId)).limit(1);
    expect(oldSesRow?.endedAt).toBeTruthy();

    // 2. Live reconnect cleanup (reconcileLiveHostSessions)
    const ghostSesId = 'ses_ghost_unended_1';
    const idleSesId = 'ses_idle_unended_1';
    const liveTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '重连状态修复测试',
        description: '验证存活 running 会话自动修复 review 状态',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const survivingSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
    await server.dbHandle.db.insert(sessions).values([
      {
        id: ghostSesId,
        taskId: t1.data.id,
        hostId,
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
        status: 'failed',
        endedAt: null,
      },
      {
        id: idleSesId,
        taskId: t1.data.id,
        hostId,
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        permissionLevel: 'auto_in_worktree',
        status: 'idle',
        endedAt: null,
      },
    ]);
    // Corrupt liveTask status to 'review' while survivingSesId is still 'running'
    await server.dbHandle.db
      .update(tasks)
      .set({ status: 'review' })
      .where(eq(tasks.id, liveTask.data.id));

    const closesBeforeReconnect = receivedCloses.length;
    hostWs!.close();
    await new Promise((r) => setTimeout(r, 40));
    hostWs = await connectMockHost(nextHostSeq);
    await new Promise((r) => setTimeout(r, 150));

    const reconnectCloses = receivedCloses.slice(closesBeforeReconnect);
    expect(
      reconnectCloses.some((c) => c.sessionId === ghostSesId && c.reason === 'reconnect_ghost_cleanup'),
    ).toBe(true);
    expect(
      reconnectCloses.some((c) => c.sessionId === idleSesId && c.reason === 'reconnect_idle_cleanup'),
    ).toBe(true);

    const [ghostAfter] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, ghostSesId)).limit(1);
    const [idleAfter] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.id, idleSesId)).limit(1);
    const [liveTaskAfter] = await server.dbHandle.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, liveTask.data.id))
      .limit(1);
    expect(ghostAfter?.endedAt).toBeTruthy();
    expect(idleAfter?.status).toBe('released');
    expect(idleAfter?.endedAt).toBeTruthy();
    expect(liveTaskAfter?.status).toBe('running');
    void survivingSesId;
  });

  it('coalesces concurrent subtask-wakeup notifications into thread_queue_items when parent orchestrator is live', async () => {
    const parent = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: '总控并发唤醒合并测试',
        description: '验证运行中总控不重复派生会话',
        mode: 'worktree',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        autoStart: true,
      },
    });
    const parentId = parent.data.id;
    const parentSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;

    // Emit seq > 0 ready event on parent session to prove it is genuinely live on host
    sendHostEvent(parentId, parentSesId, 'status', {
      status: 'ready',
      harness: 'antigravity',
      externalThreadId: 'ext_parent_live_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    const d1 = await apiJson<{ result?: { structuredContent?: { subtaskId: string; sessionId: string } } }>(
      '/api/mcp',
      {
        method: 'POST',
        headers: { 'x-cc-task-id': parentId },
        body: {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'dispatch',
            arguments: { role: 'implementer', title: '子任务 A', goal: '完成 A', worktreeMode: 'main_dir' },
          },
        },
      },
    );
    const d2 = await apiJson<{ result?: { structuredContent?: { subtaskId: string; sessionId: string } } }>(
      '/api/mcp',
      {
        method: 'POST',
        headers: { 'x-cc-task-id': parentId },
        body: {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'dispatch',
            arguments: { role: 'reviewer', title: '子任务 B', goal: '完成 B', worktreeMode: 'main_dir' },
          },
        },
      },
    );
    const child1Id = d1.data.result!.structuredContent!.subtaskId;
    const child1SesId = d1.data.result!.structuredContent!.sessionId;
    const child2Id = d2.data.result!.structuredContent!.subtaskId;
    const child2SesId = d2.data.result!.structuredContent!.sessionId;

    const startsBeforeSettle = receivedStarts.length;
    sendHostEvent(child1Id, child1SesId, 'status', { status: 'idle', turn: 'completed' });
    sendHostEvent(child2Id, child2SesId, 'status', { status: 'idle', turn: 'completed' });

    // Wait deterministically for both serialized subtask-wakeup handlers to coalesce into thread_queue_items
    let queued: Array<typeof threadQueueItems.$inferSelect> = [];
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      queued = await server.dbHandle.db
        .select()
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, parentId), eq(threadQueueItems.status, 'queued')));
      if (
        queued.length === 1 &&
        queued[0]!.prompt.includes(child1Id) &&
        queued[0]!.prompt.includes(child2Id)
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    // Must NOT spawn duplicate parent sessions while parent is running!
    const dupParentStarts = receivedStarts
      .slice(startsBeforeSettle)
      .filter((s) => s.taskId === parentId);
    expect(dupParentStarts).toHaveLength(0);

    // Must coalesce both [SUBTASK_EVENT] messages into a single queued item!
    expect(queued).toHaveLength(1);
    expect(queued[0]!.prompt.startsWith('[SUBTASK_EVENT]')).toBe(true);
    expect(queued[0]!.prompt).toContain(child1Id);
    expect(queued[0]!.prompt).toContain(child2Id);
  });
});
