import type { WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.js';
import { hosts, modelChannels, projects, tasks } from '../src/db/schema.js';
import { ModelChannelService } from '../src/channels/service.js';
import { matchProjectForCwd } from '../src/external/routes.js';
import type { HostHub } from '../src/hosts/hub.js';
import { SessionService } from '../src/sessions/service.js';
import { SCRATCH_CHAT_PROJECT_PREFIX, TaskService } from '../src/tasks/service.js';

describe('Free-chat session creation & non-Git directory fallback', () => {
  it('starts an instant free-chat session without projectId, title, or prompt and auto-titles on first message', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_chat_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.9',
        tokenHash: 'hash',
        cloneRoot: 'E:/githome',
        online: true,
      });

      const requests: Array<{ hostId: string; frame: WSFrame }> = [];
      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        onHostEvent() {},
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability() {
          return true;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost(hostId: string, frame: WSFrame) {
          requests.push({ hostId, frame });
          if (frame.type === 'session.start') {
            return { sessionId: (frame.payload as { sessionId: string }).sessionId };
          }
          throw new Error(`Unexpected RPC: ${frame.type}`);
        },
      } as unknown as HostHub;

      const taskService = new TaskService(db, fakeHub);
      const sessionService = new SessionService(db, fakeHub);

      const created = await taskService.createTask({
        hostId: 'h_chat_1',
        chatOnly: true,
        harness: 'droid',
        model: 'qwen4-heretic',
        effort: 'high',
        actor: 'gordon',
      });

      // Must NOT invoke git.worktree.create
      expect(requests.filter((r) => r.frame.type === 'git.worktree.create')).toHaveLength(0);
      expect(created.projectId).toBe(`${SCRATCH_CHAT_PROJECT_PREFIX}h_chat_1`);
      expect(created.title).toBe('自由对话');
      expect(created.mode).toBe('main_dir');
      expect(created.worktreePath).toBe('E:/githome');
      expect(created.branchName).toBeNull();
      expect(created.status).toBe('review');
      expect(created.source).toBe('chat');

      // Diff on free-chat task marks the no-Git workspace explicitly without touching host git
      const diff = await taskService.getDiff(created);
      expect(diff).toMatchObject({
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        noGitWorkspace: true,
        noGitReason: 'free_chat',
      });
      expect(await taskService.getDiff({ ...created, sourceRefJson: null })).toMatchObject({
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        noGitWorkspace: true,
      });
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(0);

      // Sending first message auto-titles from prompt and starts CLI session in scratch workDir
      await sessionService.sendMessage(created, '帮我聊聊下一阶段的产品规划\n细节稍后补充', undefined, 'gordon');
      const [updated] = await db.select().from(tasks).where(eq(tasks.id, created.id)).limit(1);
      expect(updated?.title).toBe('帮我聊聊下一阶段的产品规划');
      expect(requests.some((r) => r.frame.type === 'session.start')).toBe(true);
      // Should skip git checkpoints for free-chat
      expect(requests.filter((r) => r.frame.type === 'git.checkpoint.capture')).toHaveLength(0);

      // Scratch project must not hijack external CWD matching for subdirectories under cloneRoot
      const allProjects = await db.select().from(projects);
      expect(matchProjectForCwd('E:/githome/other-repo', allProjects, true)).toBeUndefined();
    } finally {
      await dbHandle.close();
    }
  });

  it('gracefully falls back to main_dir when creating a task on a non-Git folder (e.g. keyboard-logger)', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_nongit_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.3.7',
        tokenHash: 'hash',
        cloneRoot: 'E:/githome',
        online: true,
      });
      await db.insert(projects).values({
        id: 'p_kb_logger',
        hostId: 'h_nongit_1',
        name: 'keyboard-logger',
        repoPath: 'E:/githome/keyboard-logger',
        defaultBranch: 'main',
      });

      const requests: Array<{ hostId: string; frame: WSFrame }> = [];
      const fakeHub = {
        onHostEvent() {},
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability() {
          return false;
        },
        broadcastToClients() {},
        async requestHost(hostId: string, frame: WSFrame) {
          requests.push({ hostId, frame });
          if (frame.type === 'git.worktree.create') {
            throw new Error(
              'not a git repository: git rev-parse --is-inside-work-tree: fatal: not a git repository (or any of the parent directories): .git',
            );
          }
          if (frame.type === 'git.worktree.diff') {
            const wt = (frame.payload as { worktreePath?: string }).worktreePath;
            if (wt === 'E:/githome/valid-git') {
              return { files: [], totalAdditions: 0, totalDeletions: 0 };
            }
            throw new Error('fatal: not a git repository');
          }
          throw new Error(`Unexpected RPC: ${frame.type}`);
        },
      } as unknown as HostHub;

      const taskService = new TaskService(db, fakeHub);
      const created = await taskService.createTask({
        projectId: 'p_kb_logger',
        title: '123',
        description: '',
        mode: 'worktree',
        harness: 'droid',
        actor: 'gordon',
      });

      expect(created.mode).toBe('main_dir');
      expect(created.worktreePath).toBe('E:/githome/keyboard-logger');
      expect(created.branchName).toBeNull();
      expect(created.status).toBe('review');
      expect((created.sourceRefJson as Record<string, unknown>)?.nonGitFallback).toBe(true);

      // Non-Git fallback reports an explicit no-Git workspace instead of erroring or looking like a clean Git diff
      const diff = await taskService.getDiff(created);
      expect(diff).toMatchObject({
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        noGitWorkspace: true,
        noGitReason: 'non_git_fallback',
      });
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(0);
      const bound = { ...created, sourceRefJson: null };
      await expect(taskService.getDiff(bound)).resolves.toMatchObject({
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        noGitWorkspace: true,
      });
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(1);
      await expect(taskService.getDiff({ ...bound, worktreePath: null })).rejects.toThrow('工作树路径');
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(1);
      await expect(taskService.getDiff({ ...bound, worktreePath: '   ' })).rejects.toThrow('工作树路径');
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(1);
      const valid = { ...bound, worktreePath: 'E:/githome/valid-git' };
      await expect(taskService.getDiff(valid)).resolves.toEqual({
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      });
      expect(requests.filter((r) => r.frame.type === 'git.worktree.diff')).toHaveLength(2);
    } finally {
      await dbHandle.close();
    }
  });

  it('allows running a custom model channel on ANY supported landing harness (codex/claude/droid) and cleanly switches blank chats without handoff wrapper', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_any_1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.3',
        tokenHash: 'hash',
        cloneRoot: 'E:/githome',
        online: true,
      });
      await db.insert(modelChannels).values({
        id: 'ch_qwen_1',
        slug: 'qwen',
        name: 'qwen',
        enabled: true,
        wireProtocol: 'openai_chat_completions',
        carrierHarness: 'droid',
        authMode: 'bearer',
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelsJson: [{ id: 'qwen4-heretic-ud-iq4', displayName: 'qwen4-heretic-ud-iq4', isDefault: true }],
      });

      const requests: Array<{ hostId: string; frame: WSFrame }> = [];
      const fakeHub = {
        onHostEvent() {},
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability() {
          return true;
        },
        broadcastToClients() {},
        async requestHost(hostId: string, frame: WSFrame) {
          requests.push({ hostId, frame });
          if (frame.type === 'session.start') {
            return { sessionId: (frame.payload as { sessionId: string }).sessionId };
          }
          throw new Error(`Unexpected RPC: ${frame.type}`);
        },
      } as unknown as HostHub;

      const taskService = new TaskService(db, fakeHub);
      const channelService = new ModelChannelService(db, fakeHub, 'test-secret-0123456789abcdef0123456789');
      const sessionService = new SessionService(db, fakeHub);
      sessionService.setChannelService(channelService);

      // 1. Create blank free-chat initially on built-in codex
      const blank = await taskService.createTask({
        hostId: 'h_any_1',
        chatOnly: true,
        harness: 'codex',
        model: 'gpt-6.2-sol',
        actor: 'gordon',
      });
      expect(blank.status).toBe('review');
      expect(requests).toHaveLength(0);

      // 2. Switch blank chat onto custom channel `qwen` (default carrier=droid) LANDING ON `claude` harness + send first prompt
      await sessionService.switchExecutor(blank, taskService, {
        targetHarness: 'claude',
        targetChannelId: 'ch_qwen_1',
        targetModel: 'qwen4-heretic-ud-iq4',
        targetEffort: 'high',
        followUpPrompt: '你好，我们先聊聊想法',
        actor: 'gordon',
      });

      // Must NOT have called git.write_handoff on a blank chat!
      expect(requests.filter((r) => r.frame.type === 'git.write_handoff')).toHaveLength(0);
      const startReq = requests.find((r) => r.frame.type === 'session.start');
      expect(startReq).toBeTruthy();
      const startPayload = startReq!.frame.payload as {
        harness: string;
        model: string;
        initialPrompt?: string;
        channel?: { channelId: string };
      };
      // Session MUST land on user's chosen harness `claude` (NOT overwritten back to `droid`)!
      expect(startPayload.harness).toBe('claude');
      expect(startPayload.model).toBe('qwen4-heretic-ud-iq4');
      expect(startPayload.channel?.channelId).toBe('ch_qwen_1');
      // First prompt must be clean user text without fake handoff wrapper
      expect(startPayload.initialPrompt).toBe('你好，我们先聊聊想法');

      const [updated] = await db.select().from(tasks).where(eq(tasks.id, blank.id)).limit(1);
      expect(updated?.harness).toBe('claude');
      expect(updated?.channelId).toBe('ch_qwen_1');
      expect(updated?.title).toBe('你好，我们先聊聊想法');
    } finally {
      await dbHandle.close();
    }
  });

  it('asyncStart returns running task immediately without waiting for slow host CLI boot and surfaces async failures', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'h_async_1',
        name: 'Win-Async',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.5',
        tokenHash: 'hash',
        cloneRoot: 'E:/githome',
        online: true,
      });

      const frames: WSFrame[] = [];
      const fakeHub = {
        onHostEvent() {},
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability() {
          return true;
        },
        broadcastToClients(f: WSFrame) {
          frames.push(f);
        },
        async requestHost() {
          throw new Error('should not call git.worktree.create for freeChat');
        },
      } as unknown as HostHub;

      let rejectStart!: (err: Error) => void;
      const startDone = new Promise<void>((_res, rej) => {
        rejectStart = rej;
      });
      const taskService = new TaskService(db, fakeHub);
      taskService.setOnTaskDispatched(() => startDone);

      const created = await taskService.createTask({
        hostId: 'h_async_1',
        chatOnly: true,
        description: 'hi',
        harness: 'droid',
        model: 'qwen4-heretic-ud-iq4-xs-v2',
        asyncStart: true,
        actor: 'gordon',
      });
      // Returned immediately before onTaskDispatched settled!
      expect(created.status).toBe('running');

      // Now simulate background host session boot failure -> must flip task to failed & emit error frame
      rejectStart(new Error('droid acp session/set_model failed'));
      await new Promise((r) => setTimeout(r, 30));

      const [after] = await db.select().from(tasks).where(eq(tasks.id, created.id)).limit(1);
      expect(after?.status).toBe('failed');
      expect(frames.some((f) => f.type === 'host.event' && (f.payload as { eventType?: string }).eventType === 'error')).toBe(true);
    } finally {
      await dbHandle.close();
    }
  });
});
