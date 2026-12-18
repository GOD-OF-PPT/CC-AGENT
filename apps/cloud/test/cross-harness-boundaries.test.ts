import {
  createWSFrame,
  type CapabilitiesReportPayload,
  type SessionStartCommand,
  type WorkspaceSnapshotPayload,
  type WSFrame,
} from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateTotpCode } from '../src/auth/totp.js';
import {
  clampEffortForModel,
  clearCapabilityInspectCache,
} from '../src/context/preflight.js';
import { artifacts, hostEvents, modelCatalogs, sessions, tasks } from '../src/db/schema.js';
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
  const receivedCloses: Array<{ sessionId: string; taskId: string }> = [];
  const writtenHandoffs: string[] = [];
  const writtenArtifacts: Array<{ relPath: string; content: string; isBase64?: boolean }> = [];

  const mockSnapshot: WorkspaceSnapshotPayload = {
    headSha: '1111111111111111111111111111111111111111',
    dirtyFiles: [{ path: 'src/app.ts', status: 'modified', digest: 'sha256:app_v1' }],
  };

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
            mcpServers: [],
            skills: [],
            plugins: [],
            ruleFiles: [],
          };
          hostWs!.send(JSON.stringify(createWSFrame('capabilities.report', report, { id: frame.id })));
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
          const p = (frame.payload ?? {}) as { sessionId: string; taskId: string };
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
    // Mark codex exhausted, claude normal
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'codex', modelKey: 'gpt-6.2-sol', usedPercent: 100, status: 'exhausted' },
    });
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
    sendHostEvent(taskId, codexSes, 'error', { message: 'HTTP 429: usage limit exceeded for codex' });

    // Wait for auto-switch to fallback harness (claude/antigravity/droid)
    const waitDeadline = Date.now() + 5_000;
    let switchedHarness = 'codex';
    let fallbackSesId = '';
    while (Date.now() < waitDeadline) {
      const [row] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (row && row.harness !== 'codex') {
        switchedHarness = row.harness;
        const [ses] = await server.dbHandle.db.select().from(sessions).where(eq(sessions.taskId, taskId)).limit(5);
        fallbackSesId = receivedStarts[receivedStarts.length - 1]!.sessionId;
        void ses;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(switchedHarness).not.toBe('codex');

    // Recover codex quota -> emit status=idle on fallback session -> safe-point return MUST use `stage` (0 new session.start calls!)
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'codex', modelKey: 'gpt-6.2-sol', usedPercent: 5, status: 'normal' },
    });
    const startsBeforeReturn = receivedStarts.length;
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
});
