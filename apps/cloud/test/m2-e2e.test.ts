import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateTotpCode } from '../src/auth/totp.js';
import { startCloudServer, type RunningCloudServer } from '../src/server.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const mockCliScript = path.join(__dirname, 'fixtures', 'mock-clis.mjs');
const mockGhScript = path.join(__dirname, 'fixtures', 'mock-gh.mjs');

function resolveHostBinary(): string {
  const fromEnv = process.env.CC_HOST_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const localBin = path.join(repoRoot, 'host', 'bin', process.platform === 'win32' ? 'cc-host.exe' : 'cc-host');
  if (fs.existsSync(localBin)) return localBin;
  throw new Error(`cc-host binary not found at ${localBin}`);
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

function writeWrapper(binDir: string, name: string, scriptPath: string, extraArgs: string[] = []): string {
  const wrapperPath = path.join(binDir, `mock-${name}.sh`);
  const quotedArgs = extraArgs.map((a) => `"${a}"`).join(' ');
  const content = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" ${quotedArgs} "$@"\n`;
  fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
  return wrapperPath;
}

describe('M2 End-to-End Integration (External Session Takeover + GitHub Clone, Issue-to-Task, Auto-Draft PR & PR Review Fix Loop)', () => {
  let server: RunningCloudServer;
  let tmpDir: string;
  let bareRepoDir: string;
  let cloneRootDir: string;
  let externalWorkspaceDir: string;
  let hostProc: ChildProcess | null = null;
  const hostBin = resolveHostBinary();

  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';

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
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, data: data as T, setCookie: res.headers.get('set-cookie') };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-m2-e2e-'));
    bareRepoDir = path.join(tmpDir, 'origin-m2-demo.git');
    const seedDir = path.join(tmpDir, 'seed');
    cloneRootDir = path.join(tmpDir, 'githome');
    externalWorkspaceDir = path.join(tmpDir, 'ext-workspace');
    const scanHome = path.join(tmpDir, 'scan-home');
    const binDir = path.join(tmpDir, 'mock-bin');
    const ghStateFile = path.join(tmpDir, 'mock-gh-state.json');

    fs.mkdirSync(bareRepoDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(externalWorkspaceDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Initialize real local bare remote + initial commit on main
    await execFileAsync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRepoDir });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: seedDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cc-agent.local'], { cwd: seedDir });
    await execFileAsync('git', ['config', 'user.name', 'CC-Agent Test'], { cwd: seedDir });
    fs.writeFileSync(path.join(seedDir, 'README.md'), '# M2 GitHub Demo\n');
    await execFileAsync('git', ['add', '.'], { cwd: seedDir });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: seedDir });
    await execFileAsync('git', ['remote', 'add', 'origin', bareRepoDir], { cwd: seedDir });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir });

    // Seed external CLI sessions (1 idle Codex session + 1 active-writing Claude session)
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const codexDir = path.join(scanHome, '.codex');
    const codexSessDir = path.join(codexDir, 'sessions', '2026', '12', '08');
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'session_index.jsonl'),
      `${JSON.stringify({
        id: 'codex-ext-takeover-1',
        thread_name: 'Local desktop Codex feature work',
        cwd: externalWorkspaceDir,
        updated_at: oldTime.toISOString(),
      })}\n`,
    );
    const codexRollout = path.join(codexSessDir, 'codex-ext-takeover-1.jsonl');
    fs.writeFileSync(
      codexRollout,
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: externalWorkspaceDir } })}\n`,
    );
    fs.utimesSync(codexRollout, oldTime, oldTime);

    const claudeDir = path.join(scanHome, '.claude', 'projects', 'demo');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'claude-ext-active-1.jsonl'),
      `${JSON.stringify({ title: 'Active Claude Desktop Session', cwd: externalWorkspaceDir })}\n`,
    );

    const dbUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';
    server = await startCloudServer({
      port: 0,
      host: '127.0.0.1',
      databaseUrl: dbUrl,
      bootstrapToken: 'test-bootstrap-token-m2-secure',
      sessionSecret: 'test-session-secret-m2-32-bytes-key',
      rateLimitMax: 500,
    });

    await server.dbHandle.executeRaw(
      'TRUNCATE TABLE external_sessions, executor_switches, quota_states, model_groups, model_catalogs, push_subscriptions, approvals, artifacts, diff_comments, sessions, tasks, projects, host_events, hosts, pairing_codes, auth_sessions, webauthn_challenges, credentials, users, audit_logs CASCADE;',
    );

    const start = await apiJson<{ userId: string; username: string; displayName: string; totpSecret: string }>(
      '/api/auth/bootstrap/start',
      {
        method: 'POST',
        body: { bootstrapToken: server.bootstrapToken, username: 'gordon', displayName: 'Gordon' },
      },
    );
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
    sessionCookie = extractCookie(complete.setCookie, 'cc_session') ?? '';
    csrfToken = complete.data.csrfToken;

    const pcRes = await apiJson<{ code: string }>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: { labelHint: 'M2-Host' },
    });
    const cfgPath = path.join(tmpDir, 'host.json');
    await execFileAsync(hostBin, [
      'pair',
      '--cloud',
      server.url,
      '--code',
      pcRes.data.code,
      '--clone-root',
      cloneRootDir,
      '--config',
      cfgPath,
    ]);

    const hostsList = await apiJson<{ items: Array<{ id: string }> }>('/api/hosts');
    hostId = hostsList.data.items[0].id;

    hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
      env: {
        ...process.env,
        CC_BIN_CODEX: writeWrapper(binDir, 'codex', mockCliScript, ['codex']),
        CC_BIN_CLAUDE: writeWrapper(binDir, 'claude', mockCliScript, ['claude']),
        CC_BIN_DROID: writeWrapper(binDir, 'droid', mockCliScript, ['droid']),
        CC_BIN_AGY: writeWrapper(binDir, 'agy', mockCliScript, ['agy']),
        CC_BIN_GH: writeWrapper(binDir, 'gh', mockGhScript, []),
        CC_MOCK_GH_STATE: ghStateFile,
        CC_MOCK_GH_BARE_REPO: bareRepoDir,
        CC_SCAN_HOME: scanHome,
        CC_HOST_HEARTBEAT_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null), 10_000);
  });

  afterAll(async () => {
    if (hostProc && hostProc.exitCode === null) {
      hostProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    await server?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guards active external sessions with 409 conflict and takes over idle sessions via native resume (S13)', async () => {
    const syncRes = await apiJson<{ ok: boolean; totalDiscovered: number }>('/api/external-sessions/sync', {
      method: 'POST',
      body: {},
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.data.totalDiscovered).toBe(2);

    const listRes = await apiJson<{
      items: Array<{ id: string; harness: string; externalId: string; activeWriting: boolean }>;
    }>('/api/external-sessions');
    const activeClaude = listRes.data.items.find((x) => x.harness === 'claude')!;
    const idleCodex = listRes.data.items.find((x) => x.harness === 'codex')!;
    expect(activeClaude.activeWriting).toBe(true);
    expect(idleCodex.activeWriting).toBe(false);

    // 1. Active session without force -> 409 Conflict warning (FR-EXT-03)
    const conflict = await apiJson<{ activeWriting: boolean; requireConfirm: boolean }>(
      `/api/external-sessions/${activeClaude.id}/takeover`,
      { method: 'POST', body: {} },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.data.requireConfirm).toBe(true);

    // 2. Idle Codex session -> clean native thread/resume takeover (FR-EXT-02)
    const taken = await apiJson<{ ok: boolean; taskId: string; externalThreadId: string }>(
      `/api/external-sessions/${idleCodex.id}/takeover`,
      { method: 'POST', body: { initialPrompt: 'Continue local Codex work from phone' } },
    );
    expect(taken.status).toBe(201);
    expect(taken.data.externalThreadId).toBe('codex-ext-takeover-1');

    // Wait for resumed Codex turn to finish
    await waitFor(async () => {
      const detail = await apiJson<{ task: { status: string; source: string } }>(`/api/tasks/${taken.data.taskId}`);
      if (detail.data.task.status === 'review') {
        expect(detail.data.task.source).toBe('external_takeover');
        return true;
      }
      return null;
    }, 15_000);

    // 3. Forced takeover of Claude session -> --resume <uuid>
    const forced = await apiJson<{ ok: boolean; taskId: string; externalThreadId: string }>(
      `/api/external-sessions/${activeClaude.id}/takeover`,
      { method: 'POST', body: { force: true, initialPrompt: 'Forced takeover continuation' } },
    );
    expect(forced.status).toBe(201);
    expect(forced.data.externalThreadId).toBe('claude-ext-active-1');
  });

  it('completes full GitHub loop: list repos -> managed clone -> Issue-to-Task -> auto-draft & create PR -> PR review comment fix loop (S14 + S15)', async () => {
    // 1. Browse GitHub repos via host gh CLI
    const reposRes = await apiJson<{ items: Array<{ name: string; nameWithOwner: string }> }>(
      `/api/github/repos?hostId=${encodeURIComponent(hostId)}`,
    );
    expect(reposRes.status).toBe(200);
    expect(reposRes.data.items).toHaveLength(1);
    expect(reposRes.data.items[0].nameWithOwner).toBe('owner/m2-demo');

    // 2. Managed clone into host cloneRoot & auto-register project (FR-GH-02)
    const clonedProj = await apiJson<{ id: string; repoPath: string; githubRepo: string; defaultBranch: string }>(
      '/api/github/clone',
      {
        method: 'POST',
        body: { hostId, nameWithOwner: 'owner/m2-demo', repoName: 'm2-demo' },
      },
    );
    expect(clonedProj.status).toBe(201);
    expect(clonedProj.data.githubRepo).toBe('owner/m2-demo');
    expect(clonedProj.data.repoPath).toBe(path.join(cloneRootDir, 'm2-demo'));
    expect(fs.existsSync(path.join(clonedProj.data.repoPath, 'README.md'))).toBe(true);
    const projectId = clonedProj.data.id;

    // 3. List Issues & one-click Issue #42 -> Task (FR-GH-04)
    const issuesRes = await apiJson<{ items: Array<{ number: number; title: string; comments: Array<{ body: string }> }> }>(
      `/api/github/projects/${projectId}/issues`,
    );
    expect(issuesRes.status).toBe(200);
    expect(issuesRes.data.items[0].number).toBe(42);

    const issueTask = await apiJson<{ id: string; branchName: string; source: string }>(
      `/api/github/projects/${projectId}/issues/42/task`,
      {
        method: 'POST',
        body: { harness: 'codex', model: 'gpt-6.2-sol' },
      },
    );
    expect(issueTask.status).toBe(201);
    expect(issueTask.data.source).toBe('github_issue');

    // Wait for Codex to finish implementing Issue #42 in isolated worktree
    await waitFor(async () => {
      const d = await apiJson<{ task: { status: string } }>(`/api/tasks/${issueTask.data.id}`);
      return d.data.task.status === 'review' ? true : null;
    }, 15_000);

    // 4. Auto-draft PR title/body & push branch + create PR #7 (FR-GH-03)
    const draft = await apiJson<{ title: string; body: string }>(`/api/tasks/${issueTask.data.id}/pr/draft`, {
      method: 'POST',
      body: {},
    });
    expect(draft.status).toBe(200);
    expect(draft.data.title).toContain('#42');
    expect(draft.data.body).toContain('Closes #42');
    expect(draft.data.body).toContain('codex_output.txt');

    const createdPr = await apiJson<{ ok: boolean; number: number; url: string }>(
      `/api/tasks/${issueTask.data.id}/pr`,
      {
        method: 'POST',
        body: { title: draft.data.title, body: draft.data.body, commitMessage: 'feat: implement #42 healthz' },
      },
    );
    expect(createdPr.status).toBe(201);
    expect(createdPr.data.number).toBe(7);
    expect(createdPr.data.url).toBe('https://github.com/owner/m2-demo/pull/7');

    // Verify branch was genuinely pushed to bare remote!
    const { stdout: remoteRefs } = await execFileAsync('git', ['branch', '-a'], { cwd: bareRepoDir });
    expect(remoteRefs).toContain(issueTask.data.branchName);

    // 5. List PRs -> load PR #7 review + inline comments -> multi-select & create fix task (FR-GH-05)
    const prsRes = await apiJson<{ items: Array<{ number: number; headRefName: string }> }>(
      `/api/github/projects/${projectId}/prs`,
    );
    expect(prsRes.status).toBe(200);
    expect(prsRes.data.items[0].number).toBe(7);
    expect(prsRes.data.items[0].headRefName).toBe(issueTask.data.branchName);

    const prCmts = await apiJson<{
      number: number;
      headRefName: string;
      comments: Array<{ id: string; kind: string; path?: string; line?: number; body: string }>;
    }>(`/api/github/projects/${projectId}/prs/7/comments`);
    expect(prCmts.status).toBe(200);
    expect(prCmts.data.comments.length).toBeGreaterThanOrEqual(2);
    expect(prCmts.data.comments.some((c) => c.kind === 'review_inline' && c.path === 'codex_output.txt')).toBe(true);

    const fixTask = await apiJson<{ id: string; source: string; baseBranch: string; worktreePath: string }>(
      `/api/github/projects/${projectId}/prs/7/fix-task`,
      {
        method: 'POST',
        body: {
          headRefName: prCmts.data.headRefName,
          comments: prCmts.data.comments.slice(0, 2),
          harness: 'codex',
          model: 'gpt-6.2-sol',
        },
      },
    );
    expect(fixTask.status).toBe(201);
    expect(fixTask.data.source).toBe('github_pr_review');
    expect(fixTask.data.baseBranch).toBe(issueTask.data.branchName);

    // Wait for fix task to complete on the PR branch worktree
    await waitFor(async () => {
      const d = await apiJson<{ task: { status: string } }>(`/api/tasks/${fixTask.data.id}`);
      return d.data.task.status === 'review' ? true : null;
    }, 15_000);
  });
});
