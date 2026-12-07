import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const cloudEntry = path.join(repoRoot, 'apps', 'cloud', 'dist', 'server.js');
const webDistDir = path.join(repoRoot, 'apps', 'web', 'dist');
const mockCliScript = path.join(repoRoot, 'apps', 'cloud', 'test', 'fixtures', 'mock-clis.mjs');
const mockGhScript = path.join(repoRoot, 'apps', 'cloud', 'test', 'fixtures', 'mock-gh.mjs');

const BOOTSTRAP_TOKEN = 'e2e-playwright-bootstrap-token-2026';
const SESSION_SECRET = 'e2e-playwright-session-secret-32bytes!';
const PORT = 18787;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function resolveHostBinary(): string {
  const fromEnv = process.env.CC_HOST_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const localBin = path.join(repoRoot, 'host', 'bin', process.platform === 'win32' ? 'cc-host.exe' : 'cc-host');
  if (fs.existsSync(localBin)) return localBin;
  throw new Error(`cc-host binary not found at ${localBin}`);
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function generateTotp(secret: string): string {
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000;
  return String(code).padStart(6, '0');
}

function writeWrapper(binDir: string, name: string, scriptPath: string, modeArg?: string): string {
  const isWin = process.platform === 'win32';
  const wrapperPath = path.join(binDir, isWin ? `mock-${name}.cmd` : `mock-${name}.sh`);
  const argsStr = modeArg ? `"${modeArg}" ${isWin ? '%*' : '"$@"'}` : isWin ? '%*' : '"$@"';
  const content = isWin
    ? `@echo off\r\n"${process.execPath}" "${scriptPath}" ${argsStr}\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" ${argsStr}\n`;
  fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
  return wrapperPath;
}

async function waitForHealth(url: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Cloud server at ${url} did not become healthy within ${timeoutMs}ms`);
}

async function resetPostgresIfConfigured(databaseUrl: string): Promise<void> {
  if (!databaseUrl.startsWith('postgres://') && !databaseUrl.startsWith('postgresql://')) return;
  const req = createRequire(path.join(repoRoot, 'apps', 'cloud', 'package.json'));
  const pg = req('pg') as { Client: new (opts: { connectionString: string }) => { connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> } };
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`
      DO $$ DECLARE r RECORD;
      BEGIN
        FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
          EXECUTE 'TRUNCATE TABLE ' || quote_ident(r.tablename) || ' CASCADE';
        END LOOP;
      END $$;
    `);
  } finally {
    await client.end();
  }
}

test.describe.serial('CC-AGENT Full UI, Theme, Kanban, Plan, Timeline & Touch Gesture Regression', () => {
  let cloudProc: ChildProcess | null = null;
  let hostProc: ChildProcess | null = null;
  let tmpDir = '';
  let repoDir = '';
  let cfgPath = '';
  let csrfToken = '';
  let hostId = '';
  let projectId = '';
  let diffTaskId = '';
  let teamTaskId = '';
  let savedCookies: Awaited<ReturnType<ReturnType<Page['context']>['cookies']>> = [];

  test.beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-pw-e2e-'));
    repoDir = path.join(tmpDir, 'pw-repo');
    cfgPath = path.join(tmpDir, 'host.json');
    const binDir = path.join(tmpDir, 'mock-bin');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'pw@cc-agent.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'CC-Agent PW'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const greeting = "hello";\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });

    const databaseUrl = process.env.DATABASE_URL?.trim() || 'pglite://memory';
    await resetPostgresIfConfigured(databaseUrl);

    cloudProc = spawn(process.execPath, [cloudEntry], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(PORT),
        DATABASE_URL: databaseUrl,
        BOOTSTRAP_TOKEN,
        SESSION_SECRET,
        WEB_DIST_DIR: webDistDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForHealth(BASE_URL);
  });

  test.afterAll(async () => {
    for (const proc of [hostProc, cloudProc]) {
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2500);
          proc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function apiInBrowser<T>(page: Page, pathname: string, method = 'GET', body?: unknown): Promise<T> {
    return page.evaluate(
      async ({ pathname: p, method: m, body: b, csrf }) => {
        const headers: Record<string, string> = {};
        if (b !== undefined) headers['content-type'] = 'application/json';
        if (csrf && m !== 'GET') headers['x-csrf-token'] = csrf;
        const resp = await fetch(p, {
          method: m,
          credentials: 'include',
          headers,
          body: b !== undefined ? JSON.stringify(b) : undefined,
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${JSON.stringify(data)}`);
        return data;
      },
      { pathname, method, body, csrf: csrfToken },
    );
  }

  test('1. Bootstraps owner via LoginPage, verifies dark/light CSS tokens, pairs live cc-host, and seeds workspace', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    await expect(page.getByText('首次启动初始化（单用户绑定）')).toBeVisible();

    // Verify Dark Theme CSS token (#111318 = rgb(17, 19, 24) from design/CC-AGENT.html)
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).toBe('rgb(17, 19, 24)');

    // Toggle to Light Theme and verify (#fbfcfe = rgb(251, 252, 254) from design/CC-AGENT.html)
    await page.getByRole('button', { name: /浅色|深色|切换主题/ }).click();
    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(lightBg).toBe('rgb(251, 252, 254)');

    // Switch back to Dark Theme
    await page.getByRole('button', { name: /浅色|深色|切换主题/ }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('dark');

    // Complete bootstrap flow through real UI
    await page.getByPlaceholder('粘贴服务端初始化令牌').fill(BOOTSTRAP_TOKEN);
    await page.getByRole('button', { name: /下一步：配置 TOTP/ }).click();

    const secretEl = page.locator('.cc-code-block').first();
    await expect(secretEl).toBeVisible();
    const totpSecret = (await secretEl.innerText()).trim();
    expect(totpSecret.length).toBeGreaterThan(8);

    await page.getByPlaceholder('000000').fill(generateTotp(totpSecret));
    await page.getByRole('button', { name: '完成初始化并锁定注册' }).click();

    await expect(page.getByText('保存一次性恢复码')).toBeVisible();
    await expect(page.locator('.cc-recovery-item')).toHaveCount(10);
    await page.getByRole('button', { name: '已保存，进入工作台' }).click();
    await expect(page.getByRole('banner').getByRole('button', { name: '+ 新建任务' })).toBeVisible();

    // Read CSRF token for seeding API calls
    const status = await apiInBrowser<{ csrfToken: string }>(page, '/api/auth/status');
    csrfToken = status.csrfToken;

    // Pair & start real Go cc-host with mock CLIs
    const pc = await apiInBrowser<{ code: string }>(page, '/api/hosts/pairing-codes', 'POST', {
      labelHint: 'PW-Host',
    });
    const hostBin = resolveHostBinary();
    const binDir = path.join(tmpDir, 'mock-bin');
    const mockEnv = {
      CC_BIN_CODEX: writeWrapper(binDir, 'codex', mockCliScript, 'codex'),
      CC_BIN_CLAUDE: writeWrapper(binDir, 'claude', mockCliScript, 'claude'),
      CC_BIN_DROID: writeWrapper(binDir, 'droid', mockCliScript, 'droid'),
      CC_BIN_AGY: writeWrapper(binDir, 'agy', mockCliScript, 'agy'),
      CC_BIN_GH: writeWrapper(binDir, 'gh', mockGhScript),
    };
    await execFileAsync(hostBin, ['pair', '--cloud', BASE_URL, '--code', pc.code, '--config', cfgPath]);
    hostProc = spawn(hostBin, ['run', '--config', cfgPath], {
      env: { ...process.env, ...mockEnv, CC_HOST_HEARTBEAT_MS: '500' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await expect
      .poll(async () => {
        const res = await apiInBrowser<{ items: Array<{ id: string; online: boolean }> }>(page, '/api/hosts');
        const online = res.items.find((h) => h.online);
        if (online) hostId = online.id;
        return Boolean(online);
      })
      .toBe(true);

    const prj = await apiInBrowser<{ id: string }>(page, '/api/projects', 'POST', {
      hostId,
      name: 'pw-demo-repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });
    projectId = prj.id;

    // Seed Task 1: Codex task with modified file for Diff Review + 340ms long-press comment
    const diffTask = await apiInBrowser<{ id: string }>(page, '/api/tasks', 'POST', {
      projectId,
      title: 'PW Diff & Long-Press Review Task',
      description: 'Update app.ts for Playwright diff verification',
      harness: 'codex',
    });
    diffTaskId = diffTask.id;
    await expect
      .poll(async () => {
        const d = await apiInBrowser<{ task: { status: string } }>(page, `/api/tasks/${diffTaskId}`);
        return d.task.status;
      })
      .toBe('review');

    // Seed Task 2: 5-role Team task with submitted plan (plan_review) + Codex PNG design asset
    const teamTask = await apiInBrowser<{ id: string }>(page, '/api/tasks', 'POST', {
      projectId,
      title: 'PW Team Plan & Design Task',
      description: 'Orchestrate design & implementation',
      teamTemplateId: 'tpl_default_coding_team',
      role: 'orchestrator',
    });
    teamTaskId = teamTask.id;
    await expect
      .poll(async () => {
        const d = await apiInBrowser<{ task: { status: string } }>(page, `/api/tasks/${teamTaskId}`);
        return d.task.status;
      })
      .toBe('review');

    await apiInBrowser(page, `/api/tasks/${teamTaskId}/capabilities/generate-image`, 'POST', {
      prompt: 'Dark dashboard UI mockup',
      size: '1024x1024',
      n: 1,
    });
    await expect
      .poll(async () => {
        const d = await apiInBrowser<{ artifacts: Array<{ kind: string }> }>(page, `/api/tasks/${teamTaskId}`);
        return d.artifacts.some((a) => a.kind === 'image');
      })
      .toBe(true);

    await apiInBrowser(page, '/api/mcp', 'POST', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'submit_plan',
        arguments: {
          taskId: teamTaskId,
          steps: [
            { stepNo: 1, title: '设计深色大盘稿', role: 'designer', goal: 'Design UI', dependsOn: [] },
            { stepNo: 2, title: '实现前端页面', role: 'implementer', goal: 'Build UI', dependsOn: [1] },
          ],
        },
      },
    });

    // Seed 2 pending high-risk approval tasks for Mobile Inbox swipe right (allow) & swipe left (deny)
    for (const label of ['Swipe Allow Push', 'Swipe Deny Push']) {
      await apiInBrowser(page, '/api/tasks', 'POST', {
        projectId,
        title: label,
        description: 'Execute [NEED_APPROVAL] remote push',
        harness: 'codex',
      });
    }
    await expect
      .poll(async () => {
        const res = await apiInBrowser<{ items: Array<{ status: string }> }>(page, '/api/approvals?status=pending');
        return res.items.length;
      })
      .toBeGreaterThanOrEqual(2);

    // Persist owner session cookie for subsequent serial test contexts
    savedCookies = await page.context().cookies();
  });

  test('2. Verifies Cmd/Ctrl+K search, Workbench Cmd/Ctrl+Enter, Unified/Split Diff + 340ms long-press comment, 7-column Kanban, Plan Approval, Timeline/Supervisor, Team Templates, Quotas & Usage', async ({
    page,
  }) => {
    await page.context().addCookies(savedCookies);
    await page.goto(BASE_URL);
    await expect(page.getByRole('banner').getByRole('button', { name: '+ 新建任务' })).toBeVisible();

    // Global Cmd/Ctrl+K search modal
    await page.keyboard.press('Control+k');
    const searchDialog = page.getByRole('dialog', { name: '全局任务搜索' });
    await expect(searchDialog).toBeVisible();
    await searchDialog.getByPlaceholder('搜索任务标题、分支名或描述…').fill('PW Diff');
    const searchHit = searchDialog.getByRole('button', { name: /PW Diff & Long-Press Review Task/ }).first();
    await expect(searchHit).toBeVisible();
    await searchHit.click();
    await expect(page.getByRole('heading', { name: 'PW Diff & Long-Press Review Task' })).toBeVisible();

    // Workbench Cmd/Ctrl+Enter send
    const composer = page.locator('textarea').first();
    await composer.fill('Verify Cmd/Ctrl+Enter shortcut works');
    await composer.press('Control+Enter');
    await expect(page.locator('.cc-feed').getByText('Verify Cmd/Ctrl+Enter shortcut works')).toBeVisible();

    // Diff Review: Unified -> Split -> Unified + 340ms touch long-press comment + bundled send
    await page.getByRole('button', { name: 'Diff 审查', exact: true }).click();
    await expect(page.getByText(/Diff 审查：PW Diff/)).toBeVisible();
    await page.getByRole('button', { name: '分栏', exact: true }).click();
    await page.getByRole('button', { name: '统一', exact: true }).click();

    const diffRow = page.locator('.cc-diff-row.add, .cc-diff-row').first();
    await expect(diffRow).toBeVisible();
    await diffRow.dispatchEvent('touchstart');
    await page.waitForTimeout(420);
    await diffRow.dispatchEvent('touchend');

    const commentBox = page.locator('textarea[placeholder*="审查意见"], textarea[placeholder*="评论"]').first();
    await expect(commentBox).toBeVisible();
    await commentBox.fill('Long-press 340ms inline comment test');
    await page.getByRole('button', { name: '保存评论', exact: true }).click();
    await expect(page.getByText('Long-press 340ms inline comment test')).toBeVisible();
    await page.getByRole('button', { name: /打包评论发回 agent/ }).click();
    await expect(page.getByText(/已打包 1 条行内评论发回/)).toBeVisible();

    // 7-Column Kanban Board
    await page.getByRole('button', { name: '任务看板 (7列)' }).click();
    for (const col of ['queued', 'plan_review', 'running', 'waiting_approval', 'review', 'completed', 'failed']) {
      await expect(page.getByTestId(`kanban-col-${col}`)).toBeVisible();
    }

    // Click plan_review card -> opens Manager Plan Approval -> edit & approve
    await page.getByTestId('kanban-col-plan_review').getByRole('button', { name: /PW Team Plan/ }).click();
    await expect(page.getByRole('heading', { name: /经理计划确认 · PW Team Plan/ })).toBeVisible();
    await page.getByRole('button', { name: '确认并派发', exact: true }).click();
    await expect(page.getByText(/计划已确认/)).toBeVisible();

    // Back to Workbench -> open Timeline / Supervisor -> add supervisor note
    await page.getByRole('button', { name: '← 返回工作台' }).click();
    await page.getByRole('button', { name: '时间线 / 监督者' }).click();
    await expect(page.getByRole('heading', { name: '任务时间线与监督者视图' })).toBeVisible();
    await page.getByPlaceholder(/请实施者补齐响应式断点测试/).fill('Playwright verified timeline progress');
    await page.getByRole('button', { name: '提交监督动作' }).click();
    await expect(page.getByText('Playwright verified timeline progress').first()).toBeVisible();

    // Team Templates & Loop Workflows
    await page.getByRole('button', { name: '工作流', exact: true }).click();
    await expect(page.getByText('5 角色团队模板 (FR-ROLE-01~05)')).toBeVisible();
    await expect(page.getByText('规划 → 实现 → 审查 → 修复（循环）')).toBeVisible();

    // Quotas & Fallback Chain
    await page.getByRole('button', { name: '额度与切换' }).click();
    await expect(page.getByText(/opus[- ]5\.5/i).first()).toBeVisible();

    // Automations & Usage Disclaimer (FR-USG-02)
    await page.getByRole('button', { name: '自动化与用量' }).click();
    await expect(page.getByText('基于适配器上报数据尽力统计，不保证与官方账单完全一致')).toBeVisible();
  });

  test('3. Verifies Mobile iOS viewport (390x844): 5-tab bar, swipe right (>48px) allow, swipe left (<-48px) deny, and New Task team mode toggle', async ({
    page,
  }) => {
    await page.context().addCookies(savedCookies);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(BASE_URL);

    const tabbar = page.locator('.cc-mobile-tabbar');
    await expect(tabbar).toBeVisible();
    await tabbar.getByRole('button', { name: /收件箱/ }).click();

    const cards = page.locator('.cc-inbox-card');
    await expect.poll(() => cards.count()).toBeGreaterThanOrEqual(2);
    const initialCount = await cards.count();

    // Swipe right (+80px > 48px) on first approval card -> allow_once
    const firstCard = cards.first();
    await firstCard.evaluate((el) => {
      const mkTouch = (x: number) =>
        new Touch({ identifier: 1, target: el, clientX: x, clientY: 120, pageX: x, pageY: 120 });
      const tStart = mkTouch(100);
      const tEnd = mkTouch(190);
      el.dispatchEvent(
        new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [tStart], targetTouches: [tStart], changedTouches: [tStart] }),
      );
      el.dispatchEvent(
        new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [tEnd], targetTouches: [tEnd], changedTouches: [tEnd] }),
      );
      el.dispatchEvent(
        new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [tEnd] }),
      );
    });
    await expect.poll(() => cards.count()).toBe(initialCount - 1);

    // Swipe left (-80px < -48px) on next approval card -> deny
    const nextCard = cards.first();
    await nextCard.evaluate((el) => {
      const mkTouch = (x: number) =>
        new Touch({ identifier: 2, target: el, clientX: x, clientY: 120, pageX: x, pageY: 120 });
      const tStart = mkTouch(220);
      const tEnd = mkTouch(120);
      el.dispatchEvent(
        new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [tStart], targetTouches: [tStart], changedTouches: [tStart] }),
      );
      el.dispatchEvent(
        new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [tEnd], targetTouches: [tEnd], changedTouches: [tEnd] }),
      );
      el.dispatchEvent(
        new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [tEnd] }),
      );
    });
    await expect.poll(() => cards.count()).toBe(initialCount - 2);

    // Open New Task modal from mobile 5-tab bar and test Team Template toggle
    await tabbar.getByRole('button', { name: /新建/ }).click();
    const newTaskDialog = page.getByRole('dialog', { name: '新建任务' });
    await expect(newTaskDialog).toBeVisible();
    await newTaskDialog.getByRole('button', { name: '团队模板 (5 角色编排)' }).click();
    await expect(newTaskDialog.getByText('选择团队模板')).toBeVisible();
    await newTaskDialog.getByRole('button', { name: '关闭', exact: true }).click();
  });
});
