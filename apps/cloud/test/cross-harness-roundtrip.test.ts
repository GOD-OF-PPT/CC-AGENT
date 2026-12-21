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
import { clearCapabilityInspectCache } from '../src/context/preflight.js';
import { externalSessions, hostEvents, tasks } from '../src/db/schema.js';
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

describe('Cross-Harness Seamless Round-Trip Simulation (Local Codex -> Antigravity -> Staged Switch -> Codex Resume + Delta)', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let extSessionId = '';
  let nextHostSeq = 1;

  const receivedStarts: SessionStartCommand[] = [];
  const writtenHandoffs: string[] = [];
  const writtenLedgers: string[] = [];

  let currentSnapshot: WorkspaceSnapshotPayload = {
    headSha: 'abc1234000000000000000000000000000000000',
    dirtyFiles: [{ path: 'src/match.ts', status: 'modified', digest: 'sha256:v1_half_edited' }],
  };

  let mockIncludeNonPortablePlugin = false;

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
      bootstrapToken: 'test-bootstrap-roundtrip',
      sessionSecret: 'test-roundtrip-secret-0123456789abcdef0123',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-roundtrip', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-roundtrip',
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
      body: { labelHint: 'WIN-SIM' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pairCode.data.code,
        name: 'WIN-SIM',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.13',
        defaultCloneRoot: 'C:\\repos',
      },
    });
    hostId = paired.data.hostId;

    hostWs = new WebSocket(`${server.wsUrl}/ws/host`, {
      headers: { Authorization: `Bearer ${paired.data.deviceToken}` },
    });

    await new Promise<void>((resolve) => {
      hostWs!.once('open', () => {
        hostWs!.send(
          JSON.stringify(
            createWSFrame('host.hello', {
              hostId,
              name: 'WIN-SIM',
              os: 'windows',
              arch: 'amd64',
              version: '0.4.13',
              lastSeq: 0,
              capabilities: [
                'capabilities.inspect',
                'git.workspace.snapshot',
                'mcp.inject',
                'harness.capabilities',
                'session.steer',
              ],
              clis: [
                { kind: 'codex', installed: true },
                { kind: 'antigravity', installed: true },
                { kind: 'droid', installed: true },
              ],
            }),
          ),
        );
      });

      hostWs!.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as WSFrame;
        if (frame.type === 'cloud.welcome') {
          resolve();
          return;
        }
        if (frame.type === 'capabilities.inspect') {
          const report: CapabilitiesReportPayload = {
            hostId,
            worktreePath: 'C:\\repos\\tuilan-demo',
            mcpServers: [
              {
                name: 'tuilan_db',
                transport: 'stdio',
                configuredIn: ['codex'],
                commandBase: 'npx',
                portable: true,
              },
              {
                name: 'missing_env_srv',
                transport: 'http',
                configuredIn: ['codex'],
                urlHost: 'https://internal.example',
                requiredEnvKeys: ['INTERNAL_API_TOKEN'],
                missingEnvKeys: ['INTERNAL_API_TOKEN'],
                portable: true,
              },
            ],
            skills: [
              {
                slug: 'tuilan-recall',
                trigger: '/tuilan-recall',
                name: 'tuilan-recall',
                description: '推栏召回九项职责',
                source: 'global_skill',
                nativeHarnesses: ['codex'],
                filePath: 'C:\\Users\\KSG\\.codex\\skills\\tuilan-recall\\SKILL.md',
                portable: true,
              },
            ],
            plugins: mockIncludeNonPortablePlugin
              ? [
                  {
                    id: 'codex:proprietary-hook',
                    name: 'codex-proprietary-hook',
                    harness: 'codex',
                    enabled: true,
                    portable: false,
                    nonPortableReason: '仅支持 Codex 私有生命周期钩子',
                  },
                ]
              : [],
            ruleFiles: [
              {
                fileName: 'AGENTS.md',
                relPath: 'AGENTS.md',
                nativeHarnesses: ['codex', 'droid', 'dsh'],
              },
            ],
          };
          hostWs!.send(JSON.stringify(createWSFrame('capabilities.report', report, { id: frame.id })));
        } else if (frame.type === 'git.workspace.snapshot') {
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: currentSnapshot }, { id: frame.id })),
          );
        } else if (frame.type === 'external.check_lock') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'external.report',
                { ok: true, data: { found: true, activeWriting: false } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.diff') {
          const files = currentSnapshot.dirtyFiles.map((f) => ({
            path: f.path,
            additions: 12,
            deletions: 3,
          }));
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { files, totalAdditions: files.length * 12, totalDeletions: files.length * 3 } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.write_handoff') {
          const p = (frame.payload ?? {}) as { content?: string };
          writtenHandoffs.push(p.content ?? '');
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { path: '.agents/task/handoff.md' } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.artifact.read') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { exists: false, content: '' } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'git.artifact.write') {
          const p = (frame.payload ?? {}) as { relPath?: string; content?: string };
          if (p.relPath === 'ledger.md') writtenLedgers.push(p.content ?? '');
          hostWs!.send(
            JSON.stringify(
              createWSFrame('git.response', { ok: true, data: { path: `.agents/task/${p.relPath}` } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.start') {
          const cmd = frame.payload as SessionStartCommand;
          receivedStarts.push(cmd);
          const extThreadId =
            cmd.resumeThreadId ||
            (cmd.harness === 'antigravity' ? 'agy-conv-999' : `${cmd.harness}-thr-${receivedStarts.length}`);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: cmd.sessionId, externalThreadId: extThreadId } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.interrupt') {
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id }),
            ),
          );
        }
      });
    });

    // Seed a local Codex external session that invoked MCP `tuilan_db` + skill `$tuilan-recall` and hit 429 mid-turn!
    extSessionId = 'ext_codex_sim_01';
    const now = new Date();
    await server.dbHandle.db.insert(externalSessions).values({
      id: extSessionId,
      hostId,
      harness: 'codex',
      externalId: 'codex-orig-thread-001',
      title: '推栏 48 | 独立验收 | 赛程单场',
      cwd: 'C:\\repos\\tuilan-demo',
      updatedAtExt: now,
      activeWriting: false,
      summaryJson: {
        snippet: 'Codex hit 429 mid-turn',
        contextMeta: { detectedModel: 'gpt-6.2-sol', detectedEffort: 'xhigh' },
        lastMessages: [
          {
            id: 'm1',
            role: 'user',
            text: '请按 $tuilan-recall 九项职责完成推栏 48 赛程单场数据验收',
            timestamp: new Date(now.getTime() - 60_000).toISOString(),
          },
          {
            id: 'm2',
            role: 'tool',
            text: 'queried matches',
            timestamp: new Date(now.getTime() - 40_000).toISOString(),
            toolMeta: {
              category: 'other',
              toolName: 'mcp__tuilan_db__query_matches',
              summary: 'mcp__tuilan_db__query_matches',
              outputPreview: '{"rows": 42}',
              status: 'completed',
            },
          },
          {
            id: 'm3',
            role: 'system',
            text: '429 usage_limit_reached: Codex subscription quota exhausted',
            timestamp: new Date(now.getTime() - 10_000).toISOString(),
          },
        ],
      },
      syncedAt: now,
    });
  });

  afterAll(async () => {
    hostWs?.close();
    await server?.close();
  });

  it('runs pre-flight parity check, auto-bridges MCP/Skill on Codex->Antigravity breakpoint takeover, stages return to Codex, and resumes original Codex thread with exact offline file delta', async () => {
    // 1. Pre-flight check before switching external Codex -> Antigravity
    const pfRes = await apiJson<{
      status: string;
      autoBridgeMcps: string[];
      autoBridgeSkills: string[];
      ruleFilesToAnchor: string[];
      warnings: unknown[];
    }>(`/api/external-sessions/${extSessionId}/switch-preflight`, {
      method: 'POST',
      body: { targetHarness: 'antigravity' },
    });
    expect(pfRes.status).toBe(200);
    expect(pfRes.data.status).toBe('compatible');
    expect(pfRes.data.autoBridgeMcps).toEqual(['tuilan_db']);
    expect(pfRes.data.autoBridgeSkills).toEqual(['tuilan-recall']);
    expect(pfRes.data.ruleFilesToAnchor).toEqual(['AGENTS.md']);

    // Verify non-portable plugin flips preflight to needs_confirmation
    clearCapabilityInspectCache();
    mockIncludeNonPortablePlugin = true;
    const pfWarnRes = await apiJson<{ status: string; warnings: Array<{ kind: string; name: string }> }>(
      `/api/external-sessions/${extSessionId}/switch-preflight`,
      { method: 'POST', body: { targetHarness: 'antigravity' } },
    );
    expect(pfWarnRes.data.status).toBe('needs_confirmation');
    expect(pfWarnRes.data.warnings.some((w) => w.kind === 'non_portable_plugin')).toBe(true);
    mockIncludeNonPortablePlugin = false;
    clearCapabilityInspectCache();

    // 2. Breakpoint takeover from local Codex -> Antigravity (resumeInterrupted: true)
    const takeoverRes = await apiJson<{
      ok: true;
      taskId: string;
      sessionId: string;
      harness: string;
    }>(`/api/external-sessions/${extSessionId}/takeover`, {
      method: 'POST',
      body: {
        targetHarness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        resumeInterrupted: true,
      },
    });
    expect([200, 201]).toContain(takeoverRes.status);
    const taskId = takeoverRes.data.taskId;
    const agSessionId = takeoverRes.data.sessionId;

    // 2a. Verify original Codex thread anchor + initial workspace snapshot was seeded immediately under composite namespace!
    const [taskAfterTakeover] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const codexNativeAnchor = taskAfterTakeover?.harnessAnchorsJson?.['codex::native'];
    expect(codexNativeAnchor?.externalThreadId).toBe('codex-orig-thread-001');
    expect(codexNativeAnchor?.lastSeenEventId).toBe('__origin_takeover__');
    expect(codexNativeAnchor?.workspaceSnapshot?.dirtyFiles[0]?.path).toBe('src/match.ts');

    // 2b. Verify Host session.start received bridged MCP + Skill & zero resumeThreadId (cross-harness)
    expect(receivedStarts).toHaveLength(1);
    expect(receivedStarts[0].harness).toBe('antigravity');
    expect(receivedStarts[0].resumeThreadId).toBeUndefined();
    expect(receivedStarts[0].bridgeMcpNames).toEqual(['tuilan_db']);
    expect(receivedStarts[0].bridgeSkillSlugs).toEqual(['tuilan-recall']);

    // 2c. Verify ledger.md contains interrupted turn state & handoff.md contains mirrored skill + AGENTS.md
    expect(writtenLedgers[writtenLedgers.length - 1]).toContain('## 中断现场 (Interrupted Turn State)');
    expect(writtenHandoffs[writtenHandoffs.length - 1]).toContain('.agents/task/skills/tuilan-recall/SKILL.md');
    expect(writtenHandoffs[writtenHandoffs.length - 1]).toContain('AGENTS.md');

    // 2d. Verify ZERO fake user bubbles were written to host_events during breakpoint takeover
    const evsAfterTakeover = await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId));
    const userBubblesAfterTakeover = evsAfterTakeover.filter(
      (e) => e.eventType === 'message' && (e.payloadJson as { role?: string })?.role === 'user',
    );
    expect(userBubblesAfterTakeover).toHaveLength(0);

    // 3. Simulate Antigravity running a turn, modifying src/match.ts and adding src/result.ts
    sendHostEvent(taskId, agSessionId, 'message', {
      role: 'assistant',
      text: '已核查中断现场并完成赛程单场解析与单测。',
    });
    currentSnapshot = {
      headSha: 'abc1234000000000000000000000000000000000',
      dirtyFiles: [
        { path: 'src/match.ts', status: 'modified', digest: 'sha256:v2_fixed_by_ag' },
        { path: 'src/result.ts', status: 'untracked', digest: 'sha256:new_result_file' },
      ],
    };
    sendHostEvent(taskId, agSessionId, 'status', {
      status: 'idle',
      turn: 'completed',
      externalThreadId: 'agy-conv-999',
    });
    await new Promise((r) => setTimeout(r, 120));

    // 4. Stage switch back to Codex in Standby Mode (待命模式) -> MUST NOT spawn Codex process yet!
    const stageRes = await apiJson<{
      ok: true;
      sessionId: string;
      staged?: boolean;
      handoffMode: string;
    }>(`/api/tasks/${taskId}/switch-executor`, {
      method: 'POST',
      body: {
        targetHarness: 'codex',
        targetModel: 'gpt-6.2-sol',
        targetEffort: 'xhigh',
        executionMode: 'stage',
        forceFreshSession: false,
      },
    });
    expect(stageRes.status).toBe(200);
    expect(stageRes.data.staged).toBe(true);
    expect(stageRes.data.sessionId).toBe('');
    expect(stageRes.data.handoffMode).toBe('delta_since_target_last_seen');
    expect(receivedStarts).toHaveLength(1); // Still only 1 start — zero tokens burned in standby!

    const [taskWhileStaged] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(taskWhileStaged?.stagedSwitchJson?.targetHarness).toBe('codex');

    // 5. User sends next message -> consumes stagedSwitchJson, natively resumes `codex-orig-thread-001` with offline file delta!
    const sendRes = await apiJson<{ sessionId: string }>(`/api/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { prompt: '继续完成第4项验收并补充边界测试' },
    });
    expect(sendRes.status).toBe(200);
    const codexSessionId = sendRes.data.sessionId;

    expect(receivedStarts).toHaveLength(2);
    const returnStart = receivedStarts[1];
    expect(returnStart.harness).toBe('codex');
    // Lossless return to the ORIGINAL external Codex thread!
    expect(returnStart.resumeThreadId).toBe('codex-orig-thread-001');

    // Verify handoff is compact delta_since_target_last_seen with exact offline modified/added file warnings
    const returnHandoff = writtenHandoffs[writtenHandoffs.length - 1];
    expect(returnHandoff).toContain('delta_since_target_last_seen');
    expect(returnHandoff).toContain('codex-orig-thread-001');
    expect(returnHandoff).toContain('## 离线期间磁盘变更对账（编辑前必须重新读取）');
    expect(returnHandoff).toContain('`src/match.ts`');
    expect(returnHandoff).toContain('`src/result.ts`');
    expect(returnHandoff).toContain('已核查中断现场并完成赛程单场解析与单测');
    // Must NOT re-inject pre-takeover imported Codex turns back into native Codex thread!
    expect(returnHandoff).not.toContain('请按 $tuilan-recall 九项职责完成推栏 48');

    // Verify host_events contains ONLY the clean user message bubble (zero system wrapper text!)
    const evsAfterReturn = await server.dbHandle.db.select().from(hostEvents).where(eq(hostEvents.taskId, taskId));
    const userBubbles = evsAfterReturn
      .filter((e) => e.eventType === 'message' && (e.payloadJson as { role?: string })?.role === 'user')
      .map((e) => (e.payloadJson as { text?: string })?.text);
    expect(userBubbles).toEqual(['继续完成第4项验收并补充边界测试']);

    // Verify stagedSwitchJson is cleared
    const [taskAfterReturn] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(taskAfterReturn?.stagedSwitchJson).toBeNull();

    // 6. Simulate Codex desktop active-writer lossless fork emitting a new externalThreadId on `ready`
    sendHostEvent(taskId, codexSessionId, 'status', {
      status: 'ready',
      harness: 'codex',
      externalThreadId: 'codex-forked-thread-002',
      forkedFromThreadId: 'codex-orig-thread-001',
    });
    await new Promise((r) => setTimeout(r, 120));

    const [taskAfterFork] = await server.dbHandle.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    expect(taskAfterFork?.harnessAnchorsJson?.['codex::native']?.externalThreadId).toBe('codex-forked-thread-002');
  });
});
