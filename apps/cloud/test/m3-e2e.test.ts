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
  timeoutMs = 20_000,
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

function writeWrapper(binDir: string, name: string, mode: string): string {
  const wrapperPath = path.join(binDir, `mock-${name}.sh`);
  const content = `#!/bin/sh\nexec "${process.execPath}" "${mockCliScript}" "${mode}" "$@"\n`;
  fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
  return wrapperPath;
}

describe('M3 End-to-End Integration (AGENTS.md Sync, Cross-Review, Loop Workflows, Auto-Switch/Safe-Return, Codex Image Tool, Cron & Usage)', () => {
  let server: RunningCloudServer;
  let tmpDir: string;
  let repoDir: string;
  let cfgPath: string;
  let mockEnv: Record<string, string>;
  let hostProc: ChildProcess | null = null;
  const hostBin = resolveHostBinary();

  let sessionCookie = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';

  function startHost(): void {
    hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
      env: { ...process.env, ...mockEnv, CC_HOST_HEARTBEAT_MS: '500' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-m3-e2e-'));
    repoDir = path.join(tmpDir, 'm3-repo');
    cfgPath = path.join(tmpDir, 'host.json');
    const binDir = path.join(tmpDir, 'mock-bin');
    const scanHome = path.join(tmpDir, 'scan-home');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scanHome, { recursive: true });

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cc-agent.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'CC-Agent Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Repository Rules\n- Keep modules small and tested.\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });

    mockEnv = {
      CC_SCAN_HOME: scanHome,
      CC_BIN_CODEX: writeWrapper(binDir, 'codex', 'codex'),
      CC_BIN_CLAUDE: writeWrapper(binDir, 'claude', 'claude'),
      CC_BIN_DROID: writeWrapper(binDir, 'droid', 'droid'),
      CC_BIN_AGY: writeWrapper(binDir, 'agy', 'agy'),
    };

    const dbUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';
    server = await startCloudServer({
      port: 0,
      host: '127.0.0.1',
      databaseUrl: dbUrl,
      bootstrapToken: 'test-bootstrap-token-m3-secure',
      sessionSecret: 'test-session-secret-m3-32-bytes-key',
      rateLimitMax: 500,
    });

    await server.dbHandle.executeRaw(
      'TRUNCATE TABLE automation_runs, automations, step_runs, workflow_runs, workflows, external_sessions, executor_switches, quota_states, model_groups, model_catalogs, push_subscriptions, approvals, artifacts, diff_comments, sessions, tasks, projects, host_events, hosts, pairing_codes, auth_sessions, webauthn_challenges, credentials, users, audit_logs CASCADE;',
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
      body: { labelHint: 'M3-Host' },
    });
    await execFileAsync(hostBin, ['pair', '--cloud', server.url, '--code', pcRes.data.code, '--config', cfgPath]);
    const hostsList = await apiJson<{ items: Array<{ id: string }> }>('/api/hosts');
    hostId = hostsList.data.items[0].id;

    const projRes = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: { hostId, name: 'm3-repo', repoPath: repoDir, defaultBranch: 'main' },
    });
    projectId = projRes.data.id;

    startHost();
    await waitFor(async () => (server.hub.isHostOnline(hostId) ? true : null), 10_000);
  });

  afterAll(async () => {
    await stopHost();
    await server?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('previews and applies AGENTS.md -> CLAUDE.md sync and completes cross-review -> apply fix (S16)', async () => {
    const preview = await apiJson<{ applied: boolean; files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string }> }>(
      `/api/projects/${projectId}/sync-rules/preview`,
      { method: 'POST', body: {} },
    );
    expect(preview.status).toBe(200);
    expect(preview.data.applied).toBe(false);
    expect(preview.data.files[0].changed).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'CLAUDE.md'))).toBe(false);

    const applied = await apiJson<{ applied: boolean }>(`/api/projects/${projectId}/sync-rules/apply`, {
      method: 'POST',
      body: {},
    });
    expect(applied.status).toBe(200);
    expect(applied.data.applied).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'CLAUDE.md'), 'utf8')).toContain('Keep modules small and tested.');

    // Create task and run cross-review with Droid, then send review.md back to Codex
    const taskRes = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: { projectId, title: 'S16 Cross Review Task', description: 'Implement feature', harness: 'codex' },
    });
    await waitFor(async () => {
      const d = await apiJson<{ task: { status: string } }>(`/api/tasks/${taskRes.data.id}`);
      return d.data.task.status === 'review' ? true : null;
    });

    const revStart = await apiJson<{ ok: boolean }>(`/api/tasks/${taskRes.data.id}/cross-review`, {
      method: 'POST',
      body: { reviewerHarness: 'droid' },
    });
    expect(revStart.status).toBe(201);

    await waitFor(async () => {
      const d = await apiJson<{ artifacts: Array<{ kind: string; filePath: string }> }>(`/api/tasks/${taskRes.data.id}`);
      return d.data.artifacts.some((a) => a.kind === 'review' && a.filePath === '.agents/task/review.md') ? true : null;
    });
    expect(fs.existsSync(path.join(taskRes.data.worktreePath, '.agents', 'task', 'review.md'))).toBe(true);

    const applyRev = await apiJson<{ ok: boolean }>(`/api/tasks/${taskRes.data.id}/cross-review/apply`, {
      method: 'POST',
      body: {},
    });
    expect(applyRev.status).toBe(200);
  }, 60_000);

  it('executes deterministic loop workflow (Plan -> Impl -> Review -> Fix -> Review PASS) and verifies auto-switch, safe-point return & shared quota protection (S17)', async () => {
    // 1. Seeded loop workflow converges cleanly after 1 review->fix loop
    const wfList = await apiJson<{ items: Array<{ id: string; slug: string }> }>('/api/workflows');
    expect(wfList.status).toBe(200);
    const builtin = wfList.data.items.find((w) => w.slug === 'builtin-plan-impl-review-fix')!;
    expect(builtin).toBeTruthy();

    const runStart = await apiJson<{ runId: string; taskId: string }>(`/api/workflows/${builtin.id}/run`, {
      method: 'POST',
      body: { projectId, title: 'Loop Convergence Task', description: 'Build and verify loop workflow' },
    });
    expect(runStart.status).toBe(201);

    const runResult = await waitFor(async () => {
      const r = await apiJson<{
        run: { status: string; loopCount: number };
        steps: Array<{ stepName: string; verdict: string | null; status: string }>;
      }>(`/api/workflows/runs/${runStart.data.runId}`);
      if (r.data.run.status === 'completed') return r.data;
      return null;
    }, 25_000);

    expect(runResult.run.loopCount).toBe(1);
    expect(runResult.steps).toHaveLength(5); // Plan, Impl, Review(NEEDS_CHANGES), Fix, Review(PASS)
    expect(runResult.steps[2].verdict).toBe('NEEDS_CHANGES');
    expect(runResult.steps[4].verdict).toBe('PASS');

    // 2. Auto quota switch (FR-QUO-05) + Safe-Point Return (FR-QUO-06)
    const autoTask = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Auto Switch & Safe Return',
        description: 'Run [SIMULATE_RATE_LIMIT] on Claude',
        harness: 'claude',
        model: 'opus',
        autoSwitchEnabled: true,
        safeReturnEnabled: true,
      },
    });
    expect(autoTask.status).toBe(201);

    // Automatically switches to Droid within opus-5.5 equivalence group without user click!
    await waitFor(async () => {
      const d = await apiJson<{ task: { harness: string }; switches: Array<{ fromHarness: string; toHarness: string }> }>(
        `/api/tasks/${autoTask.data.id}`,
      );
      if (d.data.task.harness === 'droid' && d.data.switches.length >= 1) return d.data;
      return null;
    }, 15_000);

    // Simulate Claude quota reset back to normal -> send a follow-up turn -> at turn completion safe point, auto-returns to Claude!
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 5, status: 'normal' },
    });
    await apiJson(`/api/tasks/${autoTask.data.id}/messages`, {
      method: 'POST',
      body: { prompt: 'Finish current step cleanly so safe-point return can trigger' },
    });

    await waitFor(async () => {
      const d = await apiJson<{ task: { harness: string }; switches: Array<{ fromHarness: string; toHarness: string }> }>(
        `/api/tasks/${autoTask.data.id}`,
      );
      if (d.data.task.harness === 'claude' && d.data.switches.length >= 2) return d.data;
      return null;
    }, 15_000);

    // 3. Shared Quota Protection (FR-QUO-07)
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 85, status: 'warning' },
    });
    const supProt = await apiJson<{ active: boolean; throttleMultiplier: number; downgradeModel: string; downgradeEffort: string }>(
      `/api/quotas/shared-protection?hostId=${encodeURIComponent(hostId)}&harness=claude&role=supervisor`,
    );
    expect(supProt.data.active).toBe(true);
    expect(supProt.data.throttleMultiplier).toBe(2);
    expect(supProt.data.downgradeModel).toBe('sonnet');
    expect(supProt.data.downgradeEffort).toBe('low');

    const orchProt = await apiJson<{ active: boolean }>(
      `/api/quotas/shared-protection?hostId=${encodeURIComponent(hostId)}&harness=claude&role=orchestrator`,
    );
    expect(orchProt.data.active).toBe(false);
  }, 60_000);

  it('generates PNG via Codex built-in image tool, enforces optional budget, adopts & dispatches multimodal ACP image block to Antigravity (S18)', async () => {
    const taskRes = await apiJson<{ id: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Homepage Design & Multimodal Impl',
        description: 'Prepare workspace',
        harness: 'codex',
        imageBudgetLimit: 1,
      },
    });
    await waitFor(async () => {
      const d = await apiJson<{ task: { status: string } }>(`/api/tasks/${taskRes.data.id}`);
      return d.data.task.status === 'review' ? true : null;
    });

    const genRes = await apiJson<{ ok: boolean; backend: string }>(
      `/api/tasks/${taskRes.data.id}/capabilities/generate-image`,
      {
        method: 'POST',
        body: { prompt: 'Dark mode 8px grid dashboard mockup', size: '1024x1024', n: 1 },
      },
    );
    expect(genRes.status).toBe(201);
    expect(genRes.data.backend).toBe('codex-builtin');

    const imgArt = await waitFor(async () => {
      const d = await apiJson<{ artifacts: Array<{ id: string; kind: string; filePath: string }> }>(
        `/api/tasks/${taskRes.data.id}`,
      );
      return d.data.artifacts.find((a) => a.kind === 'image') ?? null;
    }, 15_000);
    expect(imgArt.filePath).toContain('.agents/task/assets/');

    // Optional per-task image budget cap enforced (1/1)
    const overBudget = await apiJson(`/api/tasks/${taskRes.data.id}/capabilities/generate-image`, {
      method: 'POST',
      body: { prompt: 'Second image should be blocked by budget=1' },
    });
    expect(overBudget.status).toBe(400);

    // Adopt design & dispatch as multimodal ACP image block to Antigravity (FR-CAP-04)
    const adopt = await apiJson<{ ok: boolean; status: string }>(
      `/api/tasks/${taskRes.data.id}/artifacts/${imgArt.id}/adopt`,
      { method: 'POST', body: {} },
    );
    expect(adopt.status).toBe(200);
    expect(adopt.data.status).toBe('adopted');

    const impl = await apiJson<{ ok: boolean; harness: string }>(
      `/api/tasks/${taskRes.data.id}/artifacts/${imgArt.id}/implement`,
      { method: 'POST', body: { targetHarness: 'antigravity' } },
    );
    expect(impl.status).toBe(200);

    await waitFor(async () => {
      const d = await apiJson<{ events: Array<{ eventType: string; payload: { text?: string } }> }>(
        `/api/tasks/${taskRes.data.id}`,
      );
      const msgs = d.data.events.map((e) => e.payload?.text ?? '').join('\n');
      return msgs.includes('imageBlocks=1') ? true : null;
    }, 15_000);
  });

  it('handles Cron automations offline queue/skip policies and reports usage summary with FR-USG-02 disclaimer (S19)', async () => {
    // Verify usage summary aggregates tokens, images & rate limits with mandatory disclaimer
    const usage = await apiJson<{
      disclaimer: string;
      totals: { sessions: number; totalTokens: number; imageCalls: number; rateLimits: number };
    }>('/api/usage/summary?days=30');
    expect(usage.status).toBe(200);
    expect(usage.data.disclaimer).toContain('不等同于实际账单');
    expect(usage.data.totals.sessions).toBeGreaterThanOrEqual(4);
    expect(usage.data.totals.imageCalls).toBeGreaterThanOrEqual(1);
    expect(usage.data.totals.rateLimits).toBeGreaterThanOrEqual(1);

    // Take host offline to test Cron offlinePolicy = queue vs skip (FR-SCH-02)
    await stopHost();
    await waitFor(async () => (!server.hub.isHostOnline(hostId) ? true : null), 5_000);

    const autoQueue = await apiJson<{ id: string }>('/api/automations', {
      method: 'POST',
      body: {
        projectId,
        name: 'Daily Issue Patrol',
        cronExpr: '0 9 * * *',
        prompt: 'Check issues',
        offlinePolicy: 'queue',
      },
    });
    expect(autoQueue.status).toBe(201);

    const autoSkip = await apiJson<{ id: string }>('/api/automations', {
      method: 'POST',
      body: {
        projectId,
        name: 'Hourly Health Ping',
        cronExpr: '0 * * * *',
        prompt: 'Ping',
        offlinePolicy: 'skip',
      },
    });
    expect(autoSkip.status).toBe(201);

    const trigQueue = await apiJson<{ status: string; taskId: string | null }>(
      `/api/automations/${autoQueue.data.id}/trigger`,
      { method: 'POST', body: {} },
    );
    expect(trigQueue.status).toBe(201);
    expect(trigQueue.data.status).toBe('queued_offline');
    expect(trigQueue.data.taskId).toBeTruthy();

    const trigSkip = await apiJson<{ status: string; taskId: string | null }>(
      `/api/automations/${autoSkip.data.id}/trigger`,
      { method: 'POST', body: {} },
    );
    expect(trigSkip.status).toBe(201);
    expect(trigSkip.data.status).toBe('skipped_offline');
    expect(trigSkip.data.taskId).toBeNull();
  });
});
