import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';
import { resolveOrBuildHostBinary, writeCrossPlatformCliWrapper } from './fixtures/mock-wrapper.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const mockCliScript = path.join(__dirname, 'fixtures', 'mock-clis.mjs');

function resolveHostBinary(): string {
  return resolveOrBuildHostBinary(repoRoot);
}

function extractCookie(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const regex = new RegExp(`${name}=([^;]+)`);
  const m = setCookieHeader.match(regex);
  return m ? `${name}=${m[1]}` : null;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ''}`);
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  fs.mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@cc-agent.local'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'CC-Agent Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Project\n\nInitial commit.\n');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });
}

function writeMockWrapper(binDir: string, name: string, mode: string): string {
  return writeCrossPlatformCliWrapper(binDir, `mock-${name}`, mockCliScript, [mode]);
}

function seedMockExternalHome(scanHome: string): void {
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  const fakeSecret = 'sk' + '-proj-abc1234567890SecretValue';

  // 1. Codex session_index.jsonl + rollout file (idle, with secret to verify redaction)
  const codexDir = path.join(scanHome, '.codex');
  const codexSessDir = path.join(codexDir, 'sessions', '2026', '12', '08');
  fs.mkdirSync(codexSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'session_index.jsonl'),
    `${JSON.stringify({
      id: 'ext-codex-001',
      thread_name: `Refactor payment token ${fakeSecret}`,
      cwd: '/tmp/demo',
      updated_at: oldTime.toISOString(),
    })}\n`,
  );
  const codexRollout = path.join(codexSessDir, 'ext-codex-001.jsonl');
  fs.writeFileSync(codexRollout, `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/demo' } })}\n`);
  fs.utimesSync(codexRollout, oldTime, oldTime);

  // 2. Claude Code session (actively being written within 60s -> activeWriting=true)
  const claudeDir = path.join(scanHome, '.claude', 'projects', 'demo');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'ext-claude-active.jsonl'),
    `${JSON.stringify({ title: 'Live local Claude editing', cwd: '/tmp/demo' })}\n`,
  );

  // 3. Factory Droid session (idle)
  const droidDir = path.join(scanHome, '.factory', 'sessions');
  fs.mkdirSync(droidDir, { recursive: true });
  const droidFile = path.join(droidDir, 'ext-droid-001.jsonl');
  fs.writeFileSync(droidFile, `${JSON.stringify({ title: 'Droid API audit', cwd: '/tmp/demo' })}\n`);
  fs.utimesSync(droidFile, oldTime, oldTime);

  // 4. Antigravity conversation (idle)
  const agyDir = path.join(scanHome, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(agyDir, { recursive: true });
  const agyFile = path.join(agyDir, 'ext-agy-001.json');
  fs.writeFileSync(agyFile, '{"title":"Agy UI polish"}\n');
  fs.utimesSync(agyFile, oldTime, oldTime);
}

describe('M1 End-to-End Integration (Worktrees, Offline Queue, 4 Harnesses, Approvals, Diff Review, Cross-Executor Handoff, External Scan)', () => {
  let server: RunningCloudServer;
  let tmpDir: string;
  let repoDir: string;
  let cfgPath: string;
  let scanHome: string;
  let mockEnv: Record<string, string>;
  let hostProc: ChildProcess | null = null;
  const hostBin = resolveHostBinary();

  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';

  function startHost(): ChildProcess {
    const proc = spawn(hostBin, ['run', '--config', cfgPath], {
      env: {
        ...process.env,
        ...mockEnv,
        CC_HOST_HEARTBEAT_MS: '500',
        CC_HOST_BASE_BACKOFF_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    hostProc = proc;
    return proc;
  }

  async function stopHost(): Promise<void> {
    if (hostProc && hostProc.exitCode === null) {
      hostProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2500);
        hostProc!.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    hostProc = null;
  }

  async function apiJson<T>(
    pathname: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T; text: string; setCookie: string | null }> {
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
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, data: data as T, text, setCookie: res.headers.get('set-cookie') };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-m1-e2e-'));
    repoDir = path.join(tmpDir, 'demo-repo');
    cfgPath = path.join(tmpDir, 'host.json');
    scanHome = path.join(tmpDir, 'scan-home');
    const binDir = path.join(tmpDir, 'mock-bin');
    fs.mkdirSync(binDir, { recursive: true });

    await initTempGitRepo(repoDir);
    seedMockExternalHome(scanHome);

    mockEnv = {
      CC_BIN_CODEX: writeMockWrapper(binDir, 'codex', 'codex'),
      CC_BIN_CLAUDE: writeMockWrapper(binDir, 'claude', 'claude'),
      CC_BIN_DROID: writeMockWrapper(binDir, 'droid', 'droid'),
      CC_BIN_AGY: writeMockWrapper(binDir, 'agy', 'agy'),
      CC_SCAN_HOME: scanHome,
    };

    const dbUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';
    server = await startCloudServer({
      port: 0,
      host: '127.0.0.1',
      databaseUrl: dbUrl,
      bootstrapToken: 'test-bootstrap-token-m1-secure',
      sessionSecret: 'test-session-secret-m1-32-bytes-key',
      rateLimitMax: 500,
    });

    await server.dbHandle.executeRaw(
      'TRUNCATE TABLE external_sessions, executor_switches, quota_states, model_groups, model_catalogs, push_subscriptions, approvals, artifacts, diff_comments, sessions, tasks, projects, host_events, hosts, pairing_codes, auth_sessions, webauthn_challenges, credentials, users, audit_logs CASCADE;',
    );

    // Bootstrap single owner
    const start = await apiJson<{ userId: string; username: string; displayName: string; totpSecret: string }>(
      '/api/auth/bootstrap/start',
      {
        method: 'POST',
        body: { bootstrapToken: server.bootstrapToken, username: 'gordon', displayName: 'Gordon' },
      },
    );
    expect(start.status).toBe(200);
    const complete = await apiJson<{ csrfToken: string }>('/api/auth/bootstrap/complete', {
      method: 'POST',
      body: {
        bootstrapToken: server.bootstrapToken,
        userId: start.data.userId,
        username: start.data.username,
        displayName: start.data.displayName,
        totpSecret: start.data.totpSecret,
        totpCode: generateTotpCode(start.data.totpSecret),
      },
    });
    expect(complete.status).toBe(200);
    sessionCookie = extractCookie(complete.setCookie, 'cc_session') ?? '';
    csrfToken = complete.data.csrfToken;

    // Pair cc-host (keep it OFFLINE first so we can verify offline queue!)
    const pcRes = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'M1-Host' },
    });
    expect(pcRes.status).toBe(201);

    await execFileAsync(hostBin, [
      'pair',
      '--cloud',
      server.url,
      '--code',
      pcRes.data.code,
      '--config',
      cfgPath,
    ]);

    const hostsList = await apiJson<{ items: Array<{ id: string }> }>('/api/hosts');
    hostId = hostsList.data.items[0].id;

    // Project registration requires the host online for the remote directory probe;
    // bring it up once to register the repo, then take it back OFFLINE for the offline queue scenario.
    startHost();
    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null), 10_000);

    // Register local git repo as Project
    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'demo-repo',
        repoPath: repoDir,
        defaultBranch: 'main',
      },
    });
    expect(projRes.status).toBe(201);
    projectId = projRes.data.id;

    await stopHost();
    await waitFor(async () => (!server.hub.isHostOnline(hostId) ? true : null), 5_000);
  });

  afterAll(async () => {
    await stopHost();
    await server?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('queues offline tasks, reorders them, and auto-dispatches on host reconnect', async () => {
    const t1 = await apiJson<{ id: string; status: string; queuedOffline: boolean }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Offline Task A',
        description: 'Build feature A on reconnect',
        harness: 'codex',
        model: 'gpt-6.2-sol',
      },
    });
    expect(t1.status).toBe(201);
    expect(t1.data.status).toBe('queued');
    expect(t1.data.queuedOffline).toBe(true);

    const t2 = await apiJson<{ id: string; status: string; queuedOffline: boolean }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Offline Task B',
        description: 'Build feature B on reconnect',
        harness: 'antigravity',
        model: 'gemini4-carbon',
        effort: 'high',
      },
    });
    expect(t2.status).toBe(201);
    expect(t2.data.queuedOffline).toBe(true);

    // Reorder queue: put B ahead of A
    const reorder = await apiJson<{ ok: boolean }>('/api/tasks/queue/reorder', {
      method: 'POST',
      body: { taskIds: [t2.data.id, t1.data.id] },
    });
    expect(reorder.status).toBe(200);

    // Start real cc-host -> both offline tasks should auto-create worktrees and execute!
    startHost();
    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null), 10_000);

    // Wait for both tasks to finish their turns and reach review status
    const detailA = await waitFor(async () => {
      const r = await apiJson<{
        task: { status: string; worktreePath: string; branchName: string };
        events: Array<{ eventType: string; payload: { text?: string } }>;
      }>(`/api/tasks/${t1.data.id}`);
      if (r.data.task.status === 'review' && r.data.task.worktreePath) return r.data;
      return null;
    }, 15_000);

    const detailB = await waitFor(async () => {
      const r = await apiJson<{
        task: { status: string; worktreePath: string; branchName: string };
        events: Array<{ eventType: string; payload: { text?: string } }>;
      }>(`/api/tasks/${t2.data.id}`);
      if (r.data.task.status === 'review' && r.data.task.worktreePath) return r.data;
      return null;
    }, 15_000);

    expect(detailA.task.branchName).toBe(`agent/${t1.data.id}`);
    expect(detailB.task.branchName).toBe(`agent/${t2.data.id}`);
    expect(detailA.task.worktreePath).not.toBe(detailB.task.worktreePath);

    // Verify D38 Antigravity model alias normalization (`gemini4-carbon` -> `gemini-4-carbon-high`)
    const agyText = detailB.events
      .filter((e) => e.eventType === 'message')
      .map((e) => e.payload?.text ?? '')
      .join('\n');
    expect(agyText).toContain('gemini-4-carbon-high');
  });

  it('runs 3 concurrent isolated worktrees, enforces high-risk approval suspension across harnesses, supports inline diff comments, markdown export & merge', async () => {
    // 1. Codex task requiring high-risk approval (`git push`)
    const codexTask = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Codex Approval & Merge',
        description: 'Implement feature and [NEED_APPROVAL] push',
        harness: 'codex',
        model: 'gpt-6.2-sol',
      },
    });
    expect(codexTask.status).toBe(201);

    // 2. Claude task requiring high-risk approval (verifies Spike 3 updatedInput verbatim preservation)
    const claudeTask = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Claude Approval & UpdatedInput',
        description: 'Run [NEED_APPROVAL] bash push',
        harness: 'claude',
        model: 'opus',
      },
    });
    expect(claudeTask.status).toBe(201);

    // 3. Droid task requiring high-risk approval over pure-Go ACP
    const droidTask = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Droid ACP Approval',
        description: 'Run [NEED_APPROVAL] via ACP',
        harness: 'droid',
        model: 'opus-5.5',
      },
    });
    expect(droidTask.status).toBe(201);

    // Verify all 3 concurrent worktree paths are distinct
    expect(new Set([codexTask.data.worktreePath, claudeTask.data.worktreePath, droidTask.data.worktreePath]).size).toBe(3);

    // Wait for all 3 pending approvals to arrive
    const pendingList = await waitFor(async () => {
      const r = await apiJson<{ items: Array<{ id: string; taskId: string; harness: string; commandText: string }> }>(
        '/api/approvals?status=pending',
      );
      const ids = new Set(r.data.items.map((a) => a.taskId));
      if (ids.has(codexTask.data.id) && ids.has(claudeTask.data.id) && ids.has(droidTask.data.id)) {
        return r.data.items;
      }
      return null;
    }, 15_000);

    // Verify all 3 tasks are suspended in waiting_approval
    for (const tid of [codexTask.data.id, claudeTask.data.id, droidTask.data.id]) {
      const d = await apiJson<{ task: { status: string } }>(`/api/tasks/${tid}`);
      expect(d.data.task.status).toBe('waiting_approval');
    }

    // Approve all 3 pending high-risk requests
    for (const apr of pendingList) {
      if ([codexTask.data.id, claudeTask.data.id, droidTask.data.id].includes(apr.taskId)) {
        const dec = await apiJson<{ ok: boolean; status: string }>(`/api/approvals/${apr.id}/decide`, {
          method: 'POST',
          body: { decision: 'allow_once' },
        });
        expect(dec.status).toBe(200);
        expect(dec.data.status).toBe('allowed');
      }
    }

    // Wait for all 3 tasks to complete after approval
    const claudeDone = await waitFor(async () => {
      const r = await apiJson<{
        task: { status: string };
        events: Array<{ eventType: string; payload: { text?: string } }>;
      }>(`/api/tasks/${claudeTask.data.id}`);
      return r.data.task.status === 'review' ? r.data : null;
    }, 15_000);
    const claudeMsgs = claudeDone.events.map((e) => e.payload?.text ?? '').join('\n');
    expect(claudeMsgs).toContain('updatedInputPreserved=true');

    const droidDone = await waitFor(async () => {
      const r = await apiJson<{
        task: { status: string };
        events: Array<{ eventType: string; payload: { text?: string } }>;
      }>(`/api/tasks/${droidTask.data.id}`);
      return r.data.task.status === 'review' ? r.data : null;
    }, 15_000);
    const droidMsgs = droidDone.events.map((e) => e.payload?.text ?? '').join('\n');
    expect(droidMsgs).toContain('claude-opus-5-5');

    await waitFor(async () => {
      const r = await apiJson<{ task: { status: string } }>(`/api/tasks/${codexTask.data.id}`);
      return r.data.task.status === 'review' ? r.data : null;
    }, 15_000);

    // Check live Diff on codexTask
    const diffRes = await apiJson<{ files: Array<{ path: string }>; totalAdditions: number }>(
      `/api/tasks/${codexTask.data.id}/diff`,
    );
    expect(diffRes.status).toBe(200);
    expect(diffRes.data.files.some((f) => f.path === 'codex_approved.txt')).toBe(true);

    // Add inline diff comment & bundle-send to active agent
    const cmtRes = await apiJson<{ id: string }>(`/api/tasks/${codexTask.data.id}/comments`, {
      method: 'POST',
      body: { filePath: 'codex_approved.txt', lineNumber: 1, side: 'new', body: 'Add unit test assertion' },
    });
    expect(cmtRes.status).toBe(201);

    const sendCmt = await apiJson<{ ok: boolean; sentCount: number }>(`/api/tasks/${codexTask.data.id}/comments/send`, {
      method: 'POST',
      body: {},
    });
    expect(sendCmt.status).toBe(200);
    expect(sendCmt.data.sentCount).toBe(1);

    // Wait for follow-up turn to write codex_output.txt and return to review
    await waitFor(async () => {
      const d = await apiJson<{ files: Array<{ path: string }> }>(`/api/tasks/${codexTask.data.id}/diff`);
      return d.data.files.some((f) => f.path === 'codex_output.txt') ? true : null;
    }, 15_000);

    // Verify Markdown export
    const exportRes = await apiJson<unknown>(`/api/tasks/${codexTask.data.id}/export.md`);
    expect(exportRes.status).toBe(200);
    expect(exportRes.text).toContain('# Codex Approval & Merge');
    expect(exportRes.text).toContain('Diff 行内审查意见');

    // Merge codexTask into main and verify worktree cleanup + file merged to main
    const mergeRes = await apiJson<{ ok: boolean; status: string }>(`/api/tasks/${codexTask.data.id}/finish`, {
      method: 'POST',
      body: { action: 'merge', commitMessage: 'feat: merge codex approved task' },
    });
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.data.status).toBe('completed');
    expect(fs.existsSync(path.join(repoDir, 'codex_output.txt'))).toBe(true);
    expect(fs.existsSync(codexTask.data.worktreePath)).toBe(false);
  });

  it('polls Codex active quota, detects Claude rate limit, and switches executor to Droid in the SAME worktree via handoff.md', async () => {
    // 1. Trigger active quota poll -> verifies Codex account/rateLimits/read (42%) and D37 opus-5.5 group
    const pollRes = await apiJson<{ ok: boolean; polledHosts: number }>('/api/quotas/refresh', {
      method: 'POST',
      body: {},
    });
    expect(pollRes.status).toBe(200);
    expect(pollRes.data.polledHosts).toBeGreaterThanOrEqual(1);

    const quotasAfterPoll = await waitFor(async () => {
      const r = await apiJson<{
        items: Array<{ harness: string; usedPercent: number; status: string }>;
        groups: Array<{ slug: string; members: Array<{ harness: string }> }>;
      }>('/api/quotas');
      if (r.data.items.some((q) => q.harness === 'codex' && q.usedPercent === 42)) return r.data;
      return null;
    }, 12_000);

    const opusGroup = quotasAfterPoll.groups.find((g) => g.slug === 'opus-5.5');
    expect(opusGroup).toBeTruthy();
    expect(opusGroup!.members.map((m) => m.harness)).toEqual(['claude', 'droid', 'antigravity']);

    // 2. Start Claude task that hits simulated rate limit
    const rlTask = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Auth Migration Rate-Limit Handoff',
        description: 'Perform auth migration [SIMULATE_RATE_LIMIT]',
        harness: 'claude',
        model: 'opus',
      },
    });
    expect(rlTask.status).toBe(201);

    // Wait for passive rate_limit event & exhausted quota state
    await waitFor(async () => {
      const r = await apiJson<{ items: Array<{ harness: string; status: string }> }>('/api/quotas');
      return r.data.items.some((q) => q.harness === 'claude' && q.status === 'exhausted') ? true : null;
    }, 15_000);

    // 3. One-click switch executor to Droid (claude-opus-5-5) inside the EXACT SAME worktree
    const swRes = await apiJson<{ ok: boolean; sessionId: string; handoffPath: string; handoffMarkdown: string }>(
      `/api/tasks/${rlTask.data.id}/switch-executor`,
      {
        method: 'POST',
        body: {
          targetHarness: 'droid',
          targetModel: 'claude-opus-5-5',
          reason: 'Claude Opus 5.5 rate limit exhausted -> switching within opus-5.5 group',
        },
      },
    );
    expect(swRes.status).toBe(200);
    expect(swRes.data.ok).toBe(true);
    expect(swRes.data.handoffMarkdown).toContain('claude_partial.txt');
    expect(fs.existsSync(path.join(rlTask.data.worktreePath, '.agents', 'task', 'handoff.md'))).toBe(true);

    // Verify `.agents/task/handoff.md` is excluded from git status (FR-GIT-04)
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--short'], {
      cwd: rlTask.data.worktreePath,
    });
    expect(statusOut).not.toContain('.agents');

    // Wait for Droid to complete in the same worktree and confirm it saw handoff.md!
    const switchedDetail = await waitFor(async () => {
      const r = await apiJson<{
        task: { harness: string; status: string; worktreePath: string };
        events: Array<{ eventType: string; payload: { text?: string } }>;
        switches: Array<{ fromHarness: string; toHarness: string }>;
      }>(`/api/tasks/${rlTask.data.id}`);
      const allText = r.data.events.map((e) => e.payload?.text ?? '').join('\n');
      if (allText.includes('droid completed') && allText.includes('handoffFound=true')) {
        return r.data;
      }
      return null;
    }, 15_000);

    expect(switchedDetail.task.harness).toBe('droid');
    expect(switchedDetail.task.worktreePath).toBe(rlTask.data.worktreePath);
    expect(switchedDetail.switches).toHaveLength(1);
    expect(switchedDetail.switches[0]).toMatchObject({ fromHarness: 'claude', toHarness: 'droid' });
  });

  it('scans read-only external sessions across all 4 CLIs with secret redaction and active-write isolation', async () => {
    const syncRes = await apiJson<{ ok: boolean; syncedHosts: number; totalDiscovered: number }>(
      '/api/external-sessions/sync',
      { method: 'POST', body: {} },
    );
    expect(syncRes.status).toBe(200);
    expect(syncRes.data.syncedHosts).toBeGreaterThanOrEqual(1);
    expect(syncRes.data.totalDiscovered).toBe(4);

    const listRes = await apiJson<{
      items: Array<{ harness: string; externalId: string; title: string; activeWriting: boolean }>;
    }>('/api/external-sessions');
    expect(listRes.status).toBe(200);
    expect(listRes.data.items).toHaveLength(4);

    const byHarness = new Map(listRes.data.items.map((x) => [x.harness, x]));
    expect(byHarness.get('codex')?.title).toContain('[REDACTED]');
    expect(byHarness.get('codex')?.title).not.toContain('SecretValue');
    expect(byHarness.get('codex')?.activeWriting).toBe(false);
    expect(byHarness.get('claude')?.activeWriting).toBe(true);
    expect(byHarness.get('droid')?.activeWriting).toBe(false);
    expect(byHarness.get('antigravity')?.activeWriting).toBe(false);
  });
});
