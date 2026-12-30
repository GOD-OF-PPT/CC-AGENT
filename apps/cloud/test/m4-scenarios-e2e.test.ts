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
const mockGhScript = path.join(__dirname, 'fixtures', 'mock-gh.mjs');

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

function writeWrapper(binDir: string, name: string, scriptPath: string, modeArg?: string): string {
  return writeCrossPlatformCliWrapper(binDir, `mock-${name}`, scriptPath, modeArg ? [modeArg] : []);
}

// cc-host tears down nested mock CLI processes asynchronously after exit; on Windows
// their worktree handles can outlive the shared 1.5s rmSync retry window.
async function removeTempDirWithRetry(dir: string): Promise<void> {
  if (!dir || !fs.existsSync(dir)) return;
  const retryable = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt === 19 || !retryable.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

describe('M4 End-to-End Integration: Section 14 Dual Core Scenarios, MCP Stdio, Plan Approval, Supervisor & Concurrency Slots', () => {
  let server: RunningCloudServer;
  let tmpDir: string;
  let repoDir: string;
  let bareRemoteDir: string;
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
      const proc = hostProc;
      const exited = new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      // On Windows SIGTERM kills only the fixture host. The mock CLIs then
      // retain their worktree current directories and cleanup fails with EBUSY.
      if (process.platform === 'win32' && proc.pid && proc.exitCode === null) {
        await execFileAsync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F']).catch(() => {
          if (proc.exitCode === null) proc.kill('SIGTERM');
        });
      } else {
        proc.kill('SIGTERM');
      }
      await exited;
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-m4-e2e-'));
    repoDir = path.join(tmpDir, 'm4-repo');
    bareRemoteDir = path.join(tmpDir, 'origin.git');
    cfgPath = path.join(tmpDir, 'host.json');
    const binDir = path.join(tmpDir, 'mock-bin');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    await execFileAsync('git', ['init', '--bare', bareRemoteDir]);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cc-agent.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'CC-Agent Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# M4 Demo Repo\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });
    await execFileAsync('git', ['remote', 'add', 'origin', bareRemoteDir], { cwd: repoDir });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir });

    mockEnv = {
      CC_BIN_CODEX: writeWrapper(binDir, 'codex', mockCliScript, 'codex'),
      CC_BIN_CLAUDE: writeWrapper(binDir, 'claude', mockCliScript, 'claude'),
      CC_BIN_DROID: writeWrapper(binDir, 'droid', mockCliScript, 'droid'),
      CC_BIN_AGY: writeWrapper(binDir, 'agy', mockCliScript, 'agy'),
      CC_BIN_DSH: path.join(binDir, 'nonexistent-dsh'),
      CC_BIN_GH: writeWrapper(binDir, 'gh', mockGhScript),
      MOCK_GH_CLONE_SRC: bareRemoteDir,
    };

    const dbUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';
    server = await startCloudServer({
      port: 0,
      host: '127.0.0.1',
      databaseUrl: dbUrl,
      bootstrapToken: 'test-bootstrap-token-m4-secure',
      sessionSecret: 'test-session-secret-m4-32-bytes-key',
      rateLimitMax: 500,
    });

    await server.dbHandle.executeRaw(
      'TRUNCATE TABLE supervisor_notes, task_plans, automation_runs, automations, step_runs, workflow_runs, external_sessions, executor_switches, quota_states, model_catalogs, push_subscriptions, approvals, artifacts, diff_comments, sessions, tasks, projects, host_events, hosts, pairing_codes, auth_sessions, webauthn_challenges, credentials, users, audit_logs CASCADE;',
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
      body: { labelHint: 'M4-Host' },
    });
    await execFileAsync(hostBin, ['pair', '--cloud', server.url, '--code', pcRes.data.code, '--config', cfgPath]);
    startHost();

    hostId = await waitFor(async () => {
      const h = await apiJson<{ items: Array<{ id: string; online: boolean }> }>('/api/hosts');
      const online = h.data.items.find((x) => x.online);
      return online ? online.id : null;
    });

    const prj = await apiJson<{ id: string }>('/api/projects', {
      method: 'POST',
      body: {
        hostId,
        name: 'm4-project',
        repoPath: repoDir,
        githubRepo: 'gordon/m4-project',
        defaultBranch: 'main',
      },
    });
    expect(prj.status).toBe(201);
    projectId = prj.data.id;
  });

  afterAll(async () => {
    await stopHost();
    await server?.close();
    await removeTempDirWithRetry(tmpDir);
  });

  it('Section 14.1 Scenario 1: Claude Opus 5.5 quota warning -> 429 rate-limit -> opus-5.5 equivalence group switch to Droid in same worktree with handoff.md -> safe-point return', async () => {
    // 1. Report 82% warning on Claude Opus
    const warn = await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 82, status: 'warning' },
    });
    expect(warn.status).toBe(200);

    // 2. Start task on Claude Opus with auto-switch & safe-point return enabled
    const taskRes = await apiJson<{ id: string; worktreePath: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Scenario 1: Auth Migration Quota Failover',
        description: 'Run [SIMULATE_RATE_LIMIT] to migrate auth token handler',
        harness: 'claude',
        model: 'opus',
        autoSwitchEnabled: true,
        safeReturnEnabled: true,
      },
    });
    expect(taskRes.status).toBe(201);
    const originalWorktree = taskRes.data.worktreePath;
    expect(originalWorktree).toBeTruthy();

    // 3. Verify auto-switch to Factory Droid (claude-opus-5-5 via opus-5.5 equivalence group D37) in the SAME worktree
    const switchedDetail = await waitFor(async () => {
      const d = await apiJson<{
        task: { harness: string; model: string; worktreePath: string };
        switches: Array<{ fromHarness: string; toHarness: string }>;
      }>(`/api/tasks/${taskRes.data.id}`);
      if (d.data.task.harness === 'droid' && d.data.switches.length >= 1) return d.data;
      return null;
    }, 15_000);

    expect(switchedDetail.task.worktreePath).toBe(originalWorktree);
    expect(switchedDetail.switches[0].fromHarness).toBe('claude');
    expect(switchedDetail.switches[0].toHarness).toBe('droid');
    expect(fs.existsSync(path.join(originalWorktree, '.agents', 'task', 'handoff.md'))).toBe(true);

    // Wait for Droid to finish its resumed turn reading handoff.md
    await waitFor(async () => {
      const outPath = path.join(originalWorktree, 'droid_output.txt');
      if (!fs.existsSync(outPath)) return null;
      const content = fs.readFileSync(outPath, 'utf8');
      return content.includes('handoffFound=true') ? content : null;
    }, 15_000);

    // 4. Simulate Claude quota reset back to normal -> send next turn -> safe-point return restores Claude (FR-QUO-06)
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 10, status: 'normal' },
    });
    await apiJson(`/api/tasks/${taskRes.data.id}/messages`, {
      method: 'POST',
      body: { prompt: 'Finalize auth migration tests before safe-point return' },
    });

    const returned = await waitFor(async () => {
      const d = await apiJson<{
        task: { harness: string };
        switches: Array<{ fromHarness: string; toHarness: string }>;
      }>(`/api/tasks/${taskRes.data.id}`);
      if (d.data.task.harness === 'claude' && d.data.switches.length >= 2) return d.data;
      return null;
    }, 15_000);
    expect(returned.switches[1].fromHarness).toBe('droid');
    expect(returned.switches[1].toHarness).toBe('claude');
  });

  it('Section 14.2 Scenario 2: 5-Role Team + cc-host mcp-stdio + Manager Plan Approval + Codex Image Design + Antigravity Multimodal Impl + Supervisor & Shared Quota + Stateless Resume + Cross-Review + PR', async () => {
    // 1. Verify default 5-role Team Template exists
    const tplRes = await apiJson<{ items: Array<{ id: string; roles: Array<{ role: string; harness: string }> }> }>(
      '/api/team-templates',
    );
    expect(tplRes.status).toBe(200);
    const defaultTpl = tplRes.data.items.find((t) => t.id === 'tpl_default_coding_team');
    expect(defaultTpl).toBeTruthy();
    expect(defaultTpl!.roles).toHaveLength(5);

    // 2. Create parent team task -> resolves orchestrator -> claude
    const parentRes = await apiJson<{ id: string; harness: string; role: string; teamTemplateId: string; worktreePath: string }>(
      '/api/tasks',
      {
        method: 'POST',
        body: {
          projectId,
          title: 'Scenario 2: Full-Stack Dashboard Feature',
          description: 'Design dark-mode dashboard mockup, implement frontend with Antigravity, review and open PR',
          teamTemplateId: 'tpl_default_coding_team',
          role: 'orchestrator',
        },
      },
    );
    expect(parentRes.status).toBe(201);
    expect(parentRes.data.harness).toBe('claude');
    expect(parentRes.data.role).toBe('orchestrator');
    const parentTaskId = parentRes.data.id;

    // Wait for initial orchestrator session to settle & store externalThreadId
    await waitFor(async () => {
      const d = await apiJson<{ sessions: Array<{ externalThreadId: string | null; status: string }> }>(
        `/api/tasks/${parentTaskId}`,
      );
      return d.data.sessions.some((s) => Boolean(s.externalThreadId) && s.status === 'idle') ? true : null;
    }, 15_000);

    // 3. Test real Go `cc-host mcp-stdio` binary roundtrip (`initialize`, `tools/list`, `submit_plan`)
    const mcpLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'submit_plan',
          arguments: {
            taskId: parentTaskId,
            steps: [
              {
                stepNo: 1,
                title: '输出大盘深色视觉设计稿',
                role: 'designer',
                goal: 'Generate dashboard visual mockup PNG',
                dependsOn: [],
              },
              {
                stepNo: 2,
                title: '前端大盘页实现',
                role: 'implementer',
                goal: 'Implement responsive dashboard following adopted design',
                dependsOn: [1],
              },
              {
                stepNo: 3,
                title: '独立代码审查',
                role: 'reviewer',
                goal: 'Review implementation quality and tests',
                dependsOn: [2],
              },
            ],
          },
        },
      }),
    ].join('\n') + '\n';

    const mcpOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(hostBin, ['mcp-stdio', '--config', cfgPath, '--task', parentTaskId], {
        env: { ...process.env, CC_HOST_TOKEN: '', CC_CLOUD_URL: '', CC_SESSION_ID: '', CC_CWD: '', CC_MCP_READY_FILE: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c.toString()));
      child.stderr.on('data', (c) => (stderr += c.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`mcp-stdio exited ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.write(mcpLines);
      child.stdin.end();
    });

    const parsedMcpResponses = mcpOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
    expect(parsedMcpResponses).toHaveLength(3);
    expect(JSON.stringify(parsedMcpResponses[1].result)).toContain('submit_plan');
    expect(parsedMcpResponses[2]).not.toHaveProperty('error');
    expect(JSON.stringify(parsedMcpResponses[2].result)).toContain('pending_review');

    // 4. Verify parent task entered `plan_review` (7-column Kanban 计划待确认) & user edits + approves plan
    const planGet = await apiJson<{ plan: { status: string; updatedAt: string; steps: Array<{ stepNo: number; title: string; role: string; goal: string; dependsOn: number[] }> } }>(
      `/api/tasks/${parentTaskId}/plan`,
    );
    expect(planGet.status).toBe(200);
    expect(planGet.data.plan.status).toBe('pending_review');

    const editedSteps = planGet.data.plan.steps.map((s) =>
      s.stepNo === 2 ? { ...s, title: '前端大盘页实现（用户已确认范围）' } : s,
    );
    const planPut = await apiJson<{ updatedAt: string }>('/api/tasks/' + parentTaskId + '/plan', {
      method: 'PUT',
      body: { steps: editedSteps, expectedUpdatedAt: planGet.data.plan.updatedAt },
    });
    expect(planPut.status).toBe(200);

    const planApprove = await apiJson<{ ok: boolean; dispatchedSubtaskIds: string[] }>(
      `/api/tasks/${parentTaskId}/plan/approve`,
      { method: 'POST', body: { expectedUpdatedAt: planPut.data.updatedAt } },
    );
    expect(planApprove.status).toBe(200);
    expect(planApprove.data.dispatchedSubtaskIds.length).toBeGreaterThanOrEqual(1);

    // 5. Invoke MCP `generate_image` on parent task (D27 Codex built-in image tool) & adopt resulting PNG
    const genImg = await apiJson<{ result: { structuredContent: { ok: boolean; backend: string } } }>('/api/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: {
            taskId: parentTaskId,
            prompt: 'Dark mode 8px grid CC-AGENT dashboard mockup',
            size: '1024x1024',
            n: 1,
          },
        },
      },
    });
    expect(genImg.status).toBe(200);
    expect(genImg.data.result.structuredContent.backend).toBe('codex-builtin');

    const imgArt = await waitFor(async () => {
      const d = await apiJson<{ artifacts: Array<{ id: string; kind: string; filePath: string }> }>(
        `/api/tasks/${parentTaskId}`,
      );
      return d.data.artifacts.find((a) => a.kind === 'image') ?? null;
    }, 15_000);
    expect(imgArt.filePath).toContain('.agents/task/assets/');

    const adopt = await apiJson<{ ok: boolean; status: string }>(
      `/api/tasks/${parentTaskId}/artifacts/${imgArt.id}/adopt`,
      { method: 'POST', body: {} },
    );
    expect(adopt.status).toBe(200);
    expect(adopt.data.status).toBe('adopted');

    // 6. Non-blocking MCP `dispatch` for `implementer` -> Antigravity (gemini-4-carbon-high D38) receiving multimodal ACP `image` block!
    const dispRes = await apiJson<{
      result: {
        structuredContent: {
          subtaskId: string;
          harness: string;
          attachedImagePath: string | null;
        };
      };
    }>('/api/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          arguments: {
            parentTaskId,
            role: 'implementer',
            title: 'Antigravity Multimodal Frontend Subtask',
            goal: 'Build dashboard page strictly matching attached design mockup',
            designArtifactId: imgArt.id,
          },
        },
      },
    });
    expect(dispRes.status).toBe(200);
    const implSubtaskId = dispRes.data.result.structuredContent.subtaskId;
    expect(implSubtaskId).toBeTruthy();
    expect(dispRes.data.result.structuredContent.harness).toBe('antigravity');
    expect(dispRes.data.result.structuredContent.attachedImagePath).toBe(imgArt.filePath);

    // Wait for Antigravity child task worktree output confirming D38 normalization + imageBlocks=1
    const implDetail = await waitFor(async () => {
      const d = await apiJson<{ task: { worktreePath: string; status: string } }>(`/api/tasks/${implSubtaskId}`);
      if (!d.data.task.worktreePath) return null;
      const outPath = path.join(d.data.task.worktreePath, 'agy_output.txt');
      if (!fs.existsSync(outPath)) return null;
      const txt = fs.readFileSync(outPath, 'utf8');
      return txt.includes('imageBlocks=1') ? { task: d.data.task, txt } : null;
    }, 25_000);
    expect(implDetail.txt).toContain('model=gemini-4-carbon-high');
    expect(implDetail.txt).toContain('imageBlocks=1');

    // 7. Verify stateless `resume` wakeup of parent Orchestrator (D39)
    await waitFor(async () => {
      const logs = await apiJson<{ items: Array<{ action: string; targetId: string }> }>('/api/audit-logs?limit=100');
      return logs.data.items.some((l) => l.action === 'orchestrator.resumed' && l.targetId === parentTaskId)
        ? true
        : null;
    }, 15_000);

    // 8. Report Claude quota 85% warning -> wake Supervisor -> verify FR-QUO-07 shared quota protection + supervisor.md + post_note & request_changes
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 85, status: 'warning' },
    });
    const wakeRes = await apiJson<{
      ok: boolean;
      model: string;
      effort: string;
      sharedQuotaProtection: { active: boolean; downgradeModel: string; downgradeEffort: string };
    }>(`/api/tasks/${parentTaskId}/supervisor/wake`, {
      method: 'POST',
      body: { reason: 'manual' },
    });
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.data.sharedQuotaProtection.active).toBe(true);
    expect(wakeRes.data.model).toBe('sonnet');
    expect(wakeRes.data.effort).toBe('low');
    expect(fs.existsSync(path.join(parentRes.data.worktreePath, '.agents', 'task', 'supervisor.md'))).toBe(true);

    // Supervisor post_note & request_changes via MCP tool calls (FR-SUP-04)
    const noteCall = await apiJson<{ result: { structuredContent: { ok: boolean; noteId: string } } }>('/api/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'post_note',
          arguments: { taskId: parentTaskId, summary: '设计稿已采纳，前端实施进展正常。' },
        },
      },
    });
    expect(noteCall.status).toBe(200);
    expect(noteCall.data.result.structuredContent.ok).toBe(true);

    const reqChg = await apiJson<{ result: { structuredContent: { ok: boolean; notifiedSubtaskId: string | null } } }>(
      '/api/mcp',
      {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'request_changes',
            arguments: {
              taskId: parentTaskId,
              targetRole: 'implementer',
              summary: '请补充移动端 390px 断点单元测试',
            },
          },
        },
      },
    );
    expect(reqChg.status).toBe(200);
    expect(reqChg.data.result.structuredContent.notifiedSubtaskId).toBeTruthy();

    // Verify Timeline API aggregates plan, subtasks, design image, and supervisor notes
    const timelineRes = await apiJson<{
      progress: { completedSteps: number; totalSteps: number };
      notes: Array<{ action: string }>;
      items: Array<{ kind: string }>;
    }>(`/api/tasks/${parentTaskId}/timeline`);
    expect(timelineRes.status).toBe(200);
    expect(timelineRes.data.progress.totalSteps).toBe(3);
    expect(timelineRes.data.notes.some((n) => n.action === 'post_note')).toBe(true);
    expect(timelineRes.data.notes.some((n) => n.action === 'request_changes')).toBe(true);
    expect(timelineRes.data.items.some((i) => i.kind === 'supervisor')).toBe(true);

    // 9. Cross-review implementer subtask -> `.agents/task/review.md` & open PR via mock-gh
    const revStart = await apiJson<{ ok: boolean }>(`/api/tasks/${implSubtaskId}/cross-review`, {
      method: 'POST',
      body: { reviewerHarness: 'droid' },
    });
    expect(revStart.status).toBe(201);
    await waitFor(async () => {
      const d = await apiJson<{ artifacts: Array<{ kind: string; filePath: string }> }>(`/api/tasks/${implSubtaskId}`);
      return d.data.artifacts.some((a) => a.kind === 'review' && a.filePath === '.agents/task/review.md') ? true : null;
    }, 15_000);

    const prRes = await apiJson<{ ok: boolean; number: number; url: string }>(`/api/tasks/${implSubtaskId}/pr`, {
      method: 'POST',
      body: {
        title: 'feat: dashboard implementation via 5-role team',
        body: 'Automated end-to-end delivery from Scenario 2',
      },
    });
    expect(prRes.status).toBe(201);
    expect(prRes.data.ok).toBe(true);
    expect(prRes.data.url).toContain('github.com');

    // Reset Claude quota back to normal so subsequent tests aren't affected
    await apiJson('/api/quotas/state', {
      method: 'PUT',
      body: { hostId, harness: 'claude', modelKey: 'opus', usedPercent: 10, status: 'normal' },
    });
  });

  it('enforces optional project maxConcurrentTasks limit and auto-drains queued slot when active task finishes (FR-ORC-07)', async () => {
    // Configure maxConcurrentTasks = 1 on project
    const patch = await apiJson(`/api/projects/${projectId}`, {
      method: 'PATCH',
      body: { maxConcurrentTasks: 1 },
    });
    expect(patch.status).toBe(200);

    // Ensure no previously active tasks occupy slots by cancelling any running/plan_review tasks first
    const existing = await apiJson<{ items: Array<{ id: string; status: string }> }>(`/api/tasks?projectId=${projectId}`);
    for (const t of existing.data.items) {
      if (t.status === 'running' || t.status === 'waiting_approval' || t.status === 'plan_review') {
        await apiJson(`/api/tasks/${t.id}/cancel`, { method: 'POST', body: {} });
      }
    }

    // Create Task 1 that suspends in waiting_approval (holds the single concurrency slot)
    const t1 = await apiJson<{ id: string; status: string }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Slot Holder Task',
        description: 'Run [NEED_APPROVAL] push command',
        harness: 'codex',
      },
    });
    expect(t1.status).toBe(201);
    await waitFor(async () => {
      const d = await apiJson<{
        task: { status: string };
        sessions: Array<{ status: string }>;
        approvals: Array<{ status: string }>;
      }>(`/api/tasks/${t1.data.id}`);
      if (!d.data.approvals.some((a) => a.status === 'pending')) {
        throw new Error(`Pending RPC missing, task=${d.data.task.status}, sessions=${d.data.sessions.map((s) => s.status)}`);
      }
      return d.data.task.status === 'waiting_approval' ? true : null;
    }, 15_000);

    // Create Task 2 while slot is occupied -> stays in `queued` with `queuedOffline: false`
    const t2 = await apiJson<{ id: string; status: string; queuedOffline: boolean }>('/api/tasks', {
      method: 'POST',
      body: {
        projectId,
        title: 'Queued Slot Task',
        description: 'Wait for free concurrency slot then run',
        harness: 'codex',
      },
    });
    expect(t2.status).toBe(201);
    expect(t2.data.status).toBe('queued');
    expect(t2.data.queuedOffline).toBe(false);

    // Cancel Task 1 -> frees slot -> Task 2 auto-drains and initializes its worktree!
    const cancelRes = await apiJson(`/api/tasks/${t1.data.id}/cancel`, { method: 'POST', body: {} });
    expect(cancelRes.status).toBe(200);

    const t2Drained = await waitFor(async () => {
      const d = await apiJson<{ task: { status: string; worktreePath: string | null } }>(`/api/tasks/${t2.data.id}`);
      return d.data.task.worktreePath && d.data.task.status !== 'queued' ? d.data.task : null;
    }, 15_000);
    expect(t2Drained.worktreePath).toBeTruthy();

    // Restore default unlimited concurrency (D34)
    await apiJson(`/api/projects/${projectId}`, {
      method: 'PATCH',
      body: { maxConcurrentTasks: null },
    });
  });
});
