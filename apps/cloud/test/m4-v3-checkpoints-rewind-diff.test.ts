import {
  createWSFrame,
  type ThreadCheckpointPayload,
  type WorktreeConfigInspection,
  type WSFrame,
} from '@cc-agent/protocol';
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

describe('M4 v3 Hidden-Ref Checkpoints, Atomic Rewind, Multi-Line Diff Comments, Worktree Config & Quota Detail', () => {
  let server: RunningCloudServer;
  let hostWs: WebSocket | null = null;
  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let worktreeTaskId = '';
  let mainDirTaskId = '';
  let seqCounter = 1;

  const capturedRefCalls: Array<{ taskId: string; turnSeq: number }> = [];
  const diffRefCalls: Array<{ fromRef: string; toRef?: string }> = [];
  const rewindCalls: Array<{ worktreePath: string; targetRef: string }> = [];
  const sentPrompts: string[] = [];
  let approvedSetupHash = '';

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
      bootstrapToken: 'test-bootstrap-v3-m4',
      sessionSecret: 'test-secret-v3-m4-0123456789abcdef',
    });

    const startRes = await apiJson<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: { bootstrapToken: 'test-bootstrap-v3-m4', username: 'owner', displayName: 'Owner' },
    });
    const totpCode = generateTotpCode(startRes.data.totpSecret);
    const completeRes = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: 'test-bootstrap-v3-m4',
        userId: startRes.data.userId,
        username: startRes.data.username,
        displayName: startRes.data.displayName,
        totpSecret: startRes.data.totpSecret,
        totpCode,
      },
    });
    sessionCookie = extractCookie(completeRes.setCookie, 'cc_session') ?? '';
    csrfToken = completeRes.data.csrfToken;

    const pair = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'M4-HOST' },
    });
    const paired = await apiJson<{ hostId: string; deviceToken: string }>('/api/hosts/pair', {
      method: 'POST',
      body: {
        code: pair.data.code,
        name: 'M4-HOST',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.0',
        defaultCloneRoot: 'C:\\ws',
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
              name: 'M4-HOST',
              os: 'windows',
              arch: 'amd64',
              version: '0.3.0',
              lastSeq: 0,
              capabilities: [
                'command.output.stream',
                'harness.capabilities',
                'git.search_files',
                'skills.catalog',
                'session.steer',
                'git.checkpoints',
                'worktree.config',
              ],
              clis: [
                {
                  kind: 'claude',
                  installed: true,
                  capabilities: {
                    nativeResume: true,
                    activeSteer: false,
                    conversationRollback: false,
                    permissionModes: ['read_only', 'approve_writes', 'auto_in_worktree', 'full_auto'],
                    slashDiscovery: true,
                  },
                },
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
        if (frame.type === 'git.worktree.create') {
          const p = (frame.payload ?? {}) as { taskId?: string; repoPath?: string; mode?: string };
          // Emit streaming progress event before git.response
          hostWs!.send(
            JSON.stringify(
              createWSFrame('worktree.setup.progress', {
                taskId: p.taskId ?? '',
                phase: 'linking_shared',
                message: '正在挂载共享目录…',
                percent: 55,
              }),
            ),
          );
          const wtPath =
            p.mode === 'main_dir'
              ? (p.repoPath ?? 'C:\\ws\\m4')
              : `C:\\ws\\.cc-worktrees\\m4-${p.taskId ?? 'x'}`;
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    worktreePath: wtPath,
                    branchName: p.mode === 'main_dir' ? 'main' : `agent/${p.taskId}`,
                    baseBranch: 'main',
                    mode: p.mode ?? 'worktree',
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.capture') {
          const p = (frame.payload ?? {}) as { taskId: string; turnSeq: number };
          capturedRefCalls.push({ taskId: p.taskId, turnSeq: p.turnSeq });
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    refName: `refs/cc-agent/checkpoints/${p.taskId}/${p.turnSeq}`,
                    commitSha: `commit_${p.turnSeq}`,
                    treeSha: `tree_${p.turnSeq}`,
                    baseCommit: 'base_abc',
                    turnSeq: p.turnSeq,
                    authoredFiles: p.turnSeq === 0 ? [] : [`src/turn${p.turnSeq}.ts`],
                    additions: p.turnSeq * 10,
                    deletions: p.turnSeq * 2,
                    clean: p.turnSeq === 0,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.diff') {
          const p = (frame.payload ?? {}) as { fromRef: string; toRef?: string };
          diffRefCalls.push({ fromRef: p.fromRef, toRef: p.toRef });
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                {
                  ok: true,
                  data: {
                    files: [
                      {
                        path: 'src/turn1.ts',
                        status: 'modified',
                        additions: 10,
                        deletions: 2,
                        lines: [{ oldLine: 0, newLine: 1, kind: 'add', text: 'export const v = 1;' }],
                      },
                    ],
                    totalAdditions: 10,
                    totalDeletions: 2,
                  },
                },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.checkpoint.rewind') {
          const p = (frame.payload ?? {}) as { worktreePath: string; targetRef: string };
          rewindCalls.push(p);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'git.response',
                { ok: true, data: { ok: true, restoredFiles: 4, headCommit: 'base_abc' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'git.worktree.inspect_config') {
          const p = (frame.payload ?? {}) as { repoPath: string };
          const hash = 'sha256_demo_setup_hash_01';
          const res: WorktreeConfigInspection = {
            repoPath: p.repoPath,
            configSource: 'orca.yaml',
            sharedDirectories: ['node_modules'],
            includePatterns: ['.env.local'],
            setupCommands: ['pnpm install --offline'],
            setupHash: hash,
            setupApproved: approvedSetupHash === hash,
          };
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: res }, { id: frame.id })),
          );
        } else if (frame.type === 'git.worktree.approve_setup') {
          const p = (frame.payload ?? {}) as { repoPath: string; setupHash: string };
          approvedSetupHash = p.setupHash;
          const res: WorktreeConfigInspection = {
            repoPath: p.repoPath,
            configSource: 'orca.yaml',
            sharedDirectories: ['node_modules'],
            includePatterns: ['.env.local'],
            setupCommands: ['pnpm install --offline'],
            setupHash: p.setupHash,
            setupApproved: true,
          };
          hostWs!.send(
            JSON.stringify(createWSFrame('git.response', { ok: true, data: res }, { id: frame.id })),
          );
        } else if (frame.type === 'session.start') {
          const p = (frame.payload ?? {}) as { sessionId?: string; initialPrompt?: string };
          if (p.initialPrompt) sentPrompts.push(p.initialPrompt);
          hostWs!.send(
            JSON.stringify(
              createWSFrame(
                'session.response',
                { ok: true, data: { sessionId: p.sessionId, externalThreadId: 'claude_ext_m4' } },
                { id: frame.id },
              ),
            ),
          );
        } else if (frame.type === 'session.send') {
          const p = (frame.payload ?? {}) as { sessionId?: string; prompt?: string };
          if (p.prompt) sentPrompts.push(p.prompt);
          hostWs!.send(
            JSON.stringify(
              createWSFrame('session.response', { ok: true, data: { sessionId: p.sessionId } }, { id: frame.id }),
            ),
          );
        } else if (frame.type === 'session.interrupt') {
          hostWs!.send(
            JSON.stringify(createWSFrame('session.response', { ok: true, data: { interrupted: true } }, { id: frame.id })),
          );
        }
      });
      hostWs!.once('error', reject);
    });

    const proj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'm4-repo', repoPath: 'C:\\ws\\m4', defaultBranch: 'main' },
    });
    projectId = proj.data.id;
  }, 20_000);

  afterAll(async () => {
    hostWs?.close();
    await server.close();
  });

  it('forwards worktree.setup.progress WS frames, inspects & approves worktree config, and exposes quota detail windows', async () => {
    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { Cookie: sessionCookie },
    });
    const progressFrames: WSFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
      clientWs.on('message', (raw) => {
        const f = JSON.parse(String(raw)) as WSFrame;
        if (f.type === 'worktree.setup.progress') progressFrames.push(f);
      });
    });

    // 1. Inspect & approve orca.yaml worktree setup script hash
    const insp1 = await apiJson<WorktreeConfigInspection>(`/api/projects/${projectId}/worktree-config`);
    expect(insp1.status).toBe(200);
    expect(insp1.data.configSource).toBe('orca.yaml');
    expect(insp1.data.setupApproved).toBe(false);

    const appRes = await apiJson<WorktreeConfigInspection>(`/api/projects/${projectId}/worktree-config/approve`, {
      method: 'POST',
      body: { setupHash: insp1.data.setupHash },
    });
    expect(appRes.status).toBe(200);
    expect(appRes.data.setupApproved).toBe(true);

    // 2. Create isolated worktree task & main_dir task -> verifies streaming progress broadcast
    const wtTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'M4 Worktree Task',
        description: 'Run M4 implementation',
        mode: 'worktree',
        harness: 'claude',
        autoStart: true,
      },
    });
    expect(wtTask.status).toBe(201);
    worktreeTaskId = wtTask.data.id;

    const mdTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'M4 MainDir Task',
        description: 'Run on main dir',
        mode: 'main_dir',
        harness: 'claude',
        autoStart: false,
      },
    });
    expect(mdTask.status).toBe(201);
    mainDirTaskId = mdTask.data.id;

    const waitStart = Date.now();
    while (progressFrames.length < 1 && Date.now() - waitStart < 3_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(progressFrames.length).toBeGreaterThanOrEqual(1);
    expect((progressFrames[0].payload as { phase: string }).phase).toBe('linking_shared');
    clientWs.close();

    // 3. Report Codex 5h & Weekly quota snapshot via Host -> verify GET /api/quotas exposes detail
    hostWs!.send(
      JSON.stringify(
        createWSFrame('quota.report', {
          items: [
            {
              harness: 'codex',
              modelKey: 'gpt-6.2-sol',
              usedPercent: 83,
              status: 'warning',
              resetAt: '2026-12-09T00:00:00Z',
              source: 'active_rpc',
              detail: {
                window5hPercent: 83,
                window5hResetAt: '2026-12-09T00:00:00Z',
                weeklyPercent: 41,
                weeklyResetAt: '2026-12-14T00:00:00Z',
              },
            },
          ],
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 100));

    const quotasRes = await apiJson<{
      items: Array<{ harness: string; detail?: Record<string, unknown> }>;
    }>('/api/quotas');
    expect(quotasRes.status).toBe(200);
    const codexQ = quotasRes.data.items.find((q) => q.harness === 'codex');
    expect(codexQ?.detail?.window5hPercent).toBe(83);
    expect(codexQ?.detail?.weeklyPercent).toBe(41);
  });

  it('supports multi-line diff comments, resolve toggle, and formatted range bundling', async () => {
    // Reversed line order (lineNumber: 20, endLine: 12) must normalize to 12..20
    const c1 = await apiJson<{ id: string; lineNumber: number; endLine: number | null }>(
      `/api/tasks/${worktreeTaskId}/comments`,
      {
        method: 'POST',
        body: {
          filePath: 'src/turn1.ts',
          lineNumber: 20,
          endLine: 12,
          side: 'new',
          body: 'Extract this block into a helper',
        },
      },
    );
    expect(c1.status).toBe(201);
    expect(c1.data.lineNumber).toBe(12);
    expect(c1.data.endLine).toBe(20);

    // Second comment gets marked resolved and MUST NOT be bundled when sending
    const c2 = await apiJson<{ id: string }>(`/api/tasks/${worktreeTaskId}/comments`, {
      method: 'POST',
      body: {
        filePath: 'src/turn1.ts',
        lineNumber: 5,
        side: 'new',
        body: 'Already resolved nit',
      },
    });
    const resolved = await apiJson<{ resolvedAt: string | null }>(
      `/api/tasks/${worktreeTaskId}/comments/${c2.data.id}`,
      { method: 'PATCH', body: { resolved: true } },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.data.resolvedAt).toBeTruthy();

    const sent = await apiJson<{ ok: boolean; sentCount: number; prompt: string }>(
      `/api/tasks/${worktreeTaskId}/comments/send`,
      { method: 'POST', body: {} },
    );
    expect(sent.status).toBe(200);
    expect(sent.data.sentCount).toBe(1);
    expect(sent.data.prompt).toContain('`src/turn1.ts:L12-L20`');
    expect(sent.data.prompt).not.toContain('Already resolved nit');
  });

  it('captures turn checkpoints, diffs turns, enforces main_dir rewind gate, and executes atomic worktree rewind', async () => {
    const clientWs = new WebSocket(`${server.wsUrl}/ws/client`, {
      headers: { Cookie: sessionCookie },
    });
    const ckptFrames: WSFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
      clientWs.on('message', (raw) => {
        const f = JSON.parse(String(raw)) as WSFrame;
        if (f.type === 'thread.checkpoint.created') ckptFrames.push(f);
      });
    });

    // Capture Turn 1 checkpoint on worktree task
    const ck1 = await apiJson<ThreadCheckpointPayload>(`/api/threads/${worktreeTaskId}/checkpoints`, {
      method: 'POST',
      body: { label: 'Turn 1 complete' },
    });
    expect(ck1.status).toBe(201);

    // Emit a post-Turn-1 event slightly later + capture Turn 2 checkpoint
    await new Promise((r) => setTimeout(r, 30));
    hostWs!.send(
      JSON.stringify(
        createWSFrame('host.event', {
          seq: seqCounter++,
          hostId,
          taskId: worktreeTaskId,
          sessionId: 'ses_after',
          eventType: 'message',
          ts: new Date().toISOString(),
          payload: { role: 'assistant', text: 'EVENT_AFTER_TURN_1_MUST_BE_PRUNED' },
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 60));

    const ck2 = await apiJson<ThreadCheckpointPayload>(`/api/threads/${worktreeTaskId}/checkpoints`, {
      method: 'POST',
      body: { label: 'Turn 2 bad edit' },
    });
    expect(ck2.status).toBe(201);
    expect(ck2.data.turnSeq).toBeGreaterThan(ck1.data.turnSeq);

    // Diff checkpoint Turn 1
    const diffRes = await apiJson<{ totalAdditions: number; files: Array<{ path: string }> }>(
      `/api/threads/${worktreeTaskId}/checkpoints/${ck1.data.turnSeq}/diff?scope=turn`,
    );
    expect(diffRes.status).toBe(200);
    expect(diffRes.data.files[0]?.path).toBe('src/turn1.ts');
    expect(diffRefCalls.length).toBeGreaterThanOrEqual(1);

    // Safety Gate 1: main_dir task MUST reject restoreFiles=true (HTTP 400), while allowing restoreFiles=false
    const mdCk = await apiJson<ThreadCheckpointPayload>(`/api/threads/${mainDirTaskId}/checkpoints`, {
      method: 'POST',
      body: { label: 'MainDir baseline' },
    });
    expect(mdCk.status).toBe(201);

    const blockedRewind = await apiJson<{ error: string }>(`/api/threads/${mainDirTaskId}/rewind`, {
      method: 'POST',
      body: { turnSeq: mdCk.data.turnSeq, restoreFiles: true },
    });
    expect(blockedRewind.status).toBe(400);
    expect(blockedRewind.data.error).toContain('main_dir');

    const convoOnlyRewind = await apiJson<{ ok: boolean; restoreFiles: boolean }>(
      `/api/threads/${mainDirTaskId}/rewind`,
      {
        method: 'POST',
        body: { turnSeq: mdCk.data.turnSeq, restoreFiles: false },
      },
    );
    expect(convoOnlyRewind.status).toBe(200);
    expect(convoOnlyRewind.data.restoreFiles).toBe(false);

    // Atomic worktree rewind with restoreFiles=true -> checks out refName & prunes post-Turn-1 events + Turn 2 checkpoint
    const wtRewind = await apiJson<{
      ok: boolean;
      restoredFiles: number;
      conversationMode: string;
    }>(`/api/threads/${worktreeTaskId}/rewind`, {
      method: 'POST',
      body: { turnSeq: ck1.data.turnSeq, restoreFiles: true },
    });
    expect(wtRewind.status).toBe(200);
    expect(wtRewind.data.ok).toBe(true);
    expect(wtRewind.data.restoredFiles).toBe(4);
    expect(wtRewind.data.conversationMode).toBe('portable_handoff_reset');
    expect(rewindCalls.some((r) => r.targetRef === ck1.data.refName)).toBe(true);

    // Verify Turn 2 checkpoint & post-Turn-1 event were pruned
    const afterDetail = await apiJson<{
      events: Array<{ payload: Record<string, unknown> }>;
      checkpoints: ThreadCheckpointPayload[];
    }>(`/api/threads/${worktreeTaskId}`);
    expect(afterDetail.data.checkpoints.some((c) => c.turnSeq === ck2.data.turnSeq)).toBe(false);
    expect(
      afterDetail.data.events.some((e) => String(e.payload.text ?? '').includes('EVENT_AFTER_TURN_1_MUST_BE_PRUNED')),
    ).toBe(false);

    expect(ckptFrames.length).toBeGreaterThanOrEqual(2);
    clientWs.close();
  });
});
