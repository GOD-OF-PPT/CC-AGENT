import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type DbHandle } from '../src/db/index.js';
import { hosts, projects, tasks, type TaskRow } from '../src/db/schema.js';
import { TaskService, WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD } from '../src/tasks/service.js';

describe('Windows junction pre-detach', () => {
  const command = WINDOWS_DETACH_UNTRACKED_JUNCTIONS_VERIFY_CMD;
  const script = command.slice('node -e '.length);
  let root: string;
  let wt: string;
  let shared: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'junction-guard-'));
    wt = join(root, 'wt');
    shared = join(root, 'shared');
    mkdirSync(wt);
    mkdirSync(shared);
    writeFileSync(join(shared, 'sentinel'), 'shared');
    execFileSync('git', ['init', '-q'], { cwd: wt });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('checks the command format and detaches a junction below depth eight without traversing its target', () => {
    expect(command.split(' ')).toHaveLength(3);
    expect(command).not.toMatch(/["=\r\n]/);
    const nested = join(wt, ...Array(10).fill('deep'));
    mkdirSync(nested, { recursive: true });
    const link = join(nested, 'cache');
    symlinkSync(shared, link, 'junction');
    execFileSync(process.execPath, ['-e', script], { cwd: wt });
    expect(() => readFileSync(join(link, 'sentinel'))).toThrow();
    expect(readFileSync(join(shared, 'sentinel'), 'utf8')).toBe('shared');
  });

  it('distinguishes an exact tracked link from a junction with tracked descendants', () => {
    const cache = join(wt, 'cache');
    const tracked = join(wt, 'tracked');
    mkdirSync(cache);
    writeFileSync(join(cache, 'data.json'), '{}');
    execFileSync('git', ['add', 'cache/data.json'], { cwd: wt });
    rmSync(cache, { recursive: true });
    symlinkSync(shared, cache, 'junction');
    symlinkSync(shared, tracked, 'junction');
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: wt, input: 'shared' }).toString().trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', '120000', blob, 'tracked'], { cwd: wt });
    execFileSync(process.execPath, ['-e', script], { cwd: wt });
    expect(() => lstatSync(cache)).toThrow(/ENOENT/);
    expect(lstatSync(tracked).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(shared, 'sentinel'), 'utf8')).toBe('shared');
    unlinkSync(tracked);
  });

  it.each([
    ['directory read', 'fs.readdirSync = deny'],
    ['initial lstat', 'fs.lstatSync = deny'],
    ['unlink', 'fs.unlinkSync = deny'],
    ['residual entry', 'fs.unlinkSync = () => {}'],
    ['post-unlink lstat', 'fs.lstatSync = (p, opts) => opts ? deny() : original(p)'],
  ])('exits 2 on %s failure', (_, fault) => {
    const link = join(wt, 'node_modules');
    symlinkSync(shared, link, 'junction');
    const inject = 'const fs = require("fs"), original = fs.lstatSync; function deny(){throw Error("EACCES")}';
    const result = spawnSync(process.execPath, ['-e', [inject, fault, script].join('\n')], { cwd: wt });
    expect(result.status).toBe(2);
    expect(readFileSync(join(shared, 'sentinel'), 'utf8')).toBe('shared');
    rmSync(link, { force: true });
  });

  it('exits 2 when git symlink inspection fails outside node_modules', () => {
    const link = join(wt, 'git-inspect-fail');
    symlinkSync(shared, link, 'junction');
    const inject = 'require("child_process").execFileSync = () => { throw Error("git unavailable") }';
    const result = spawnSync(process.execPath, ['-e', [inject, script].join('\n')], { cwd: wt });
    expect(result.status).toBe(2);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(shared, 'sentinel'), 'utf8')).toBe('shared');
    rmSync(link, { force: true });
  });
});

describe('isolated worktree terminal state', () => {
  let handle: DbHandle;
  let service: TaskService;
  let task: TaskRow;
  const hub = {
    onHostOnline: vi.fn(),
    isHostOnline: vi.fn(() => true),
    hasHostCapability: vi.fn((_hostId: string, _capability: string) => true),
    broadcastToClients: vi.fn(),
    requestHost: vi.fn(),
  };

  beforeAll(async () => {
    handle = await createDb('memory://');
    await handle.ensureSchema();
    await handle.db.insert(hosts).values({
      id: 'host', name: 'Windows', os: 'windows', arch: 'amd64', version: '0.4.35', tokenHash: randomUUID(),
    });
    await handle.db.insert(projects).values({ id: 'project', hostId: 'host', name: 'repo', repoPath: 'C:\\repo' });
    service = new TaskService(handle.db, hub as never);
  });
  afterAll(() => handle.close());

  beforeEach(async () => {
    vi.clearAllMocks();
    hub.requestHost.mockReset();
    hub.isHostOnline.mockReset();
    hub.isHostOnline.mockReturnValue(true);
    hub.hasHostCapability.mockReset();
    hub.hasHostCapability.mockImplementation(() => true);
    await handle.db.update(hosts).set({ version: '0.4.35' }).where(eq(hosts.id, 'host'));
    const [row] = await handle.db.insert(tasks).values({
      id: randomUUID(), title: 'cleanup', projectId: 'project', hostId: 'host', status: 'running',
      branchName: 'agent/candidate', worktreePath: 'C:\\.cc-worktrees\\candidate',
    }).returning();
    task = row!;
  });

  async function status() {
    const [row] = await handle.db.select().from(tasks).where(eq(tasks.id, task.id));
    return row!.status;
  }

  it.each(['merge', 'discard'] as const)(
    'refuses legacy %s before any RPC, even with verify capability',
    async (action) => {
      await handle.db.update(hosts).set({ version: '0.4.29' }).where(eq(hosts.id, task.hostId));
      await expect(service.finishTask(task, action, undefined, 'test')).rejects.toThrow(/cc-host < 0\.4\.30/);
      expect(hub.requestHost).not.toHaveBeenCalled();
      expect(await status()).toBe('running');
      expect(hub.broadcastToClients).not.toHaveBeenCalled();
    },
  );

  it('blocks pre-detach when root inspection is rejected or unconfirmed', async () => {
    hub.requestHost.mockRejectedValueOnce(new Error('refusing worktree root reparse point'));
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/reparse point/);
    hub.requestHost.mockResolvedValueOnce({ cleaned: true });
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/root inspection/);
    expect(hub.requestHost.mock.calls.map(([, frame]) => frame.payload.action)).toEqual([
      'guarded_check_root', 'guarded_check_root',
    ]);
    expect(await status()).toBe('running');
    expect(hub.broadcastToClients).not.toHaveBeenCalled();
  });

  it.each(['0.4.30', '0.4.35'])('blocks discard on exit 2 for cc-host %s', async (version) => {
    await handle.db.update(hosts).set({ version }).where(eq(hosts.id, task.hostId));
    hub.requestHost.mockResolvedValueOnce({ rootExists: true });
    hub.requestHost.mockResolvedValueOnce({ ok: false, exitCode: 2, output: 'junction still attached' });
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/exitCode=2/);
    expect(hub.requestHost).toHaveBeenCalledTimes(2);
    expect(hub.requestHost.mock.calls[1]![1].type).toBe('git.worktree.verify');
    expect(await status()).toBe('running');
    expect(hub.broadcastToClients).not.toHaveBeenCalled();
  });

  it('preserves state on offline and failed verification RPCs', async () => {
    hub.isHostOnline.mockReturnValue(false);
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/offline/);
    await expect(service.finishTask(task, 'merge', undefined, 'test')).rejects.toThrow(/offline/);
    expect(hub.requestHost).not.toHaveBeenCalled();
    hub.isHostOnline.mockReturnValue(true);
    hub.requestHost.mockResolvedValueOnce({ rootExists: true });
    hub.requestHost.mockRejectedValueOnce(new Error('access denied'));
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/access denied/);
    expect(hub.requestHost).toHaveBeenCalledTimes(2);
    expect(await status()).toBe('running');
  });

  it.each([
    ['timeout', { ok: true, exitCode: 0, timedOut: true }],
    ['non-ok response', { ok: false, exitCode: 0 }],
  ])('blocks discard before guarded finish on pre-detach %s', async (_, verifyResult) => {
    hub.requestHost.mockResolvedValueOnce({ rootExists: true }).mockResolvedValueOnce(verifyResult);
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(
      /NTFS junction pre-detach failed/,
    );
    expect(hub.requestHost).toHaveBeenCalledTimes(2);
    expect(hub.requestHost.mock.calls[1]![1].type).toBe('git.worktree.verify');
    expect(await status()).toBe('running');
    expect(hub.broadcastToClients).not.toHaveBeenCalled();
  });

  it.each(['merge_and_push', 'merge_push_deploy'] as const)(
    'routes %s through guarded cleanup without pre-detach on Windows',
    async (action) => {
      hub.requestHost.mockResolvedValueOnce({ action: 'merge', cleaned: true });
      const out = await service.finishTask(task, action, 'feat: guarded', 'test');
      expect(hub.requestHost).toHaveBeenCalledTimes(1);
      const [, frame] = hub.requestHost.mock.calls[0]!;
      expect(frame.type).toBe('git.worktree.finish');
      expect(frame.payload.action).toBe(`guarded_${action}`);
      expect(frame.payload.push).toBe(true);
      expect(out.status).toBe('completed');
    },
  );

  it('skips pre-detach without verify capability but still requires cleaned=true', async () => {
    hub.hasHostCapability.mockImplementation(
      (_hostId: string, capability: string) => capability !== 'git.worktree.verify',
    );
    hub.requestHost.mockResolvedValueOnce({ cleaned: false });
    await expect(service.finishTask(task, 'discard', undefined, 'test')).rejects.toThrow(/cleaned=true/);
    hub.requestHost.mockResolvedValueOnce({ cleaned: true });
    await service.finishTask(task, 'discard', undefined, 'test');
    expect(hub.requestHost.mock.calls.map(([, frame]) => frame.payload.action)).toEqual([
      'guarded_discard', 'guarded_discard',
    ]);
    expect(await status()).toBe('cancelled');
  });

  it.each(['merge', 'discard'] as const)('requires an explicit cleanup receipt for %s', async (action) => {
    if (action === 'discard') hub.requestHost.mockResolvedValueOnce({ rootExists: true }).mockResolvedValueOnce({ ok: true, exitCode: 0 });
    hub.requestHost.mockResolvedValueOnce({ action, cleaned: false });
    await expect(service.finishTask(task, action, undefined, 'test')).rejects.toThrow(/cleaned=true/);
    expect(await status()).toBe('running');
    expect(hub.broadcastToClients).not.toHaveBeenCalled();
    if (action === 'discard') hub.requestHost.mockResolvedValueOnce({ rootExists: true }).mockResolvedValueOnce({ ok: true, exitCode: 0 });
    hub.requestHost.mockResolvedValueOnce({ action, cleaned: true });
    await service.finishTask(task, action, undefined, 'test');
    expect(await status()).toBe(action === 'merge' ? 'completed' : 'cancelled');
  });

  it('keeps mounts through merge conflicts and requires the Host to confirm missing directories', async () => {
    hub.requestHost.mockRejectedValueOnce(new Error('merge conflict'));
    await expect(service.finishTask(task, 'merge', undefined, 'test')).rejects.toThrow(/conflict/);
    expect(hub.requestHost).toHaveBeenCalledTimes(1);
    expect(hub.requestHost.mock.calls[0]![1].payload.action).toBe('guarded_merge');
    expect(await status()).toBe('running');
    hub.requestHost.mockResolvedValueOnce({ rootExists: false });
    hub.requestHost.mockResolvedValueOnce({ action: 'discard', cleaned: true });
    await service.finishTask(task, 'discard', undefined, 'test');
    expect(hub.requestHost.mock.calls[2]![1].payload.action).toBe('guarded_discard_missing');
    expect(await status()).toBe('cancelled');
  });
});
