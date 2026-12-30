// @vitest-environment jsdom
import { createWSFrame } from '@cc-agent/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { App } from '../../App';
import {
  approvalsApi,
  authApi,
  externalApi,
  hostsApi,
  modelChannelsApi,
  modelsApi,
  projectsApi,
  quotasApi,
  skillsApi,
  tasksApi,
  type AuthUser,
  type ExternalSessionItem,
  type HostItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadQueueItem,
} from '../../lib/api';
import { Composer } from './Composer';
import {
  areQueueItemsEqual,
  attachQueueRevision,
  QueueTray,
  readQueueRevision,
  reconcileQueueDetailSnapshot,
  reconcileQueueMutationSnapshot,
} from './composer/QueueTray';

const NOW_ISO = '2026-12-23T00:43:00.000Z';

function mockViewport(width: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = vi.fn((q: string) => {
    const matchesMax = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMax || matchesPointer,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

const USER: AuthUser = {
  id: 'u1',
  username: 'gordon',
  displayName: 'Gordon',
  preferences: {
    theme: 'light',
    themePreset: 'classic',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '08:00',
  },
  createdAt: NOW_ISO,
};

const HOST: HostItem = {
  id: 'h_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.21',
  online: true,
  capabilities: ['session.steer', 'session.steer.native_only'],
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const PROJECT: ProjectItem = {
  id: 'prj_1',
  hostId: 'h_mac',
  name: 'CC-AGENT',
  repoPath: '/Users/gordon/githome/CC-AGENT',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW_ISO,
};

const TASK_RUNNING: TaskItem = {
  id: 't_orch',
  projectId: 'prj_1',
  hostId: 'h_mac',
  title: '总控编排任务',
  description: 'orchestrator task',
  mode: 'worktree',
  harness: 'codex',
  model: 'gpt-5.4',
  effort: 'high',
  permissionLevel: 'auto_in_worktree',
  status: 'running',
  lifecycleState: 'active',
  baseBranch: 'main',
  branchName: 'agent/t-orch',
  worktreePath: '/tmp/wt-orch',
  queueOrder: 0,
  queuedOffline: false,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

function makeDetail(
  queueItems: ThreadQueueItem[] = [],
  queueRevision?: number,
): TaskDetailResponse {
  return {
    task: TASK_RUNNING,
    sessions: [
      {
        id: 'ses_1',
        harness: 'codex',
        role: 'orchestrator',
        model: 'gpt-5.4',
        effort: 'high',
        status: 'running',
        externalThreadId: null,
        parentSessionId: null,
        handoffSummary: null,
        startedAt: NOW_ISO,
        endedAt: null,
      },
    ],
    events: [],
    approvals: [],
    artifacts: [],
    comments: [],
    switches: [],
    queueItems,
    ...(queueRevision !== undefined ? { queueRevision } : {}),
    checkpoints: [],
  } as TaskDetailResponse;
}

function makeUserQueueItem(overrides: Partial<ThreadQueueItem> = {}): ThreadQueueItem {
  return {
    id: 'q_user_1',
    taskId: TASK_RUNNING.id,
    position: 1,
    prompt: '请补充单元测试并验证边界条件',
    status: 'queued',
    attachmentCount: 0,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeSystemQueueItem(overrides: Partial<ThreadQueueItem> = {}): ThreadQueueItem {
  return {
    id: 'q_sys_1',
    taskId: TASK_RUNNING.id,
    position: 2,
    prompt: '[SUBTASK_EVENT] subtaskId=t-76d185e8 role=implementer status=completed title="全页面 JSX 还原"',
    status: 'queued',
    attachmentCount: 0,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

describe('QueueTray stability, stale detail protection & system wakeup separation', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('prevents stale in-flight tasksApi.detail() responses from flickering or reverting WS queue additions and local deletes', async () => {
    mockViewport(1280, false);

    let activeWs: StubWebSocket | null = null;
    class StubWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        activeWs = this;
      }
      send() {}
      close() {}
      emitFrame(type: string, payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
      }
    }
    vi.stubGlobal('WebSocket', StubWebSocket);

    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true,
      authenticated: true,
      cfAccessEnabled: false,
      csrfToken: 'csrf-test',
      user: USER,
    });
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });

    const qUser = makeUserQueueItem({ attachmentCount: 1 });
    let detailCallIdx = 0;
    let resolveSlowDetail1: ((d: TaskDetailResponse) => void) | null = null;
    let resolveSlowDetail2: ((d: TaskDetailResponse) => void) | null = null;

    vi.spyOn(tasksApi, 'detail').mockImplementation(() => {
      detailCallIdx += 1;
      if (detailCallIdx === 1) {
        return Promise.resolve(makeDetail([]));
      }
      if (detailCallIdx === 2) {
        return new Promise<TaskDetailResponse>((resolve) => {
          resolveSlowDetail1 = resolve;
        });
      }
      return new Promise<TaskDetailResponse>((resolve) => {
        resolveSlowDetail2 = resolve;
      });
    });

    const removalReceipt = { id: 'receipt-a', count: 1, expiresAt: Date.now() - 60_000, remainingMs: 5500 };
    const deleteSpy = vi.spyOn(tasksApi, 'deleteQueueItem').mockResolvedValue({
      items: [], queueRevision: 2, undo: removalReceipt,
    });

    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(activeWs).not.toBeNull();
    expect(container.querySelector('.v3-queue-tray')).toBeNull();

    // Trigger a slow in-flight detail refresh (e.g. from task.updated) that started when queue was empty
    await act(async () => {
      activeWs!.emitFrame('task.updated', { taskId: TASK_RUNNING.id, status: 'running' });
      await Promise.resolve();
    });
    expect(resolveSlowDetail1).not.toBeNull();

    // While slow detail #2 is still in flight, WS thread.queue.updated arrives with qUser
    await act(async () => {
      activeWs!.emitFrame('thread.queue.updated', {
        taskId: TASK_RUNNING.id,
        paused: false,
        items: [qUser],
      });
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(qUser.prompt);

    // Now the stale slow detail #2 resolves with the old empty queueItems: []
    await act(async () => {
      resolveSlowDetail1!(makeDetail([]));
      await Promise.resolve();
      await Promise.resolve();
    });
    // QueueTray MUST NOT unmount or flicker away!
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(qUser.prompt);

    // Reverse scenario: start slow detail #3 (snapshot still has [qUser]), then user deletes qUser
    await act(async () => {
      activeWs!.emitFrame('task.updated', { taskId: TASK_RUNNING.id, status: 'running' });
      await Promise.resolve();
    });
    expect(resolveSlowDetail2).not.toBeNull();

    const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除第 1 条"]');
    expect(delBtn).not.toBeNull();
    // 1-click optimistic delete immediately removes the row and shows 1-click Undo strip
    await act(async () => {
      delBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledWith(TASK_RUNNING.id, qUser.id);
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(0);
    expect(container.querySelector('.v3-queue-tray.is-undo-only')?.textContent).toContain('撤销 (1)');

    // Now stale slow detail #3 resolves with the pre-delete [qUser] snapshot -> MUST NOT resurrect zombie row!
    await act(async () => {
      resolveSlowDetail2!(makeDetail([qUser]));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(0);

    const sendSpy = vi.spyOn(tasksApi, 'sendMessage');
    const undoSpy = vi.spyOn(tasksApi, 'undoQueueRemoval').mockResolvedValue({
      restored: 1, items: [qUser], queueRevision: 3,
    });
    const undoBtn = container.querySelector<HTMLButtonElement>('.v3-queue-undo-btn');
    expect(undoBtn).not.toBeNull();
    await act(async () => {
      undoBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(undoSpy).toHaveBeenCalledWith(TASK_RUNNING.id, removalReceipt.id);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-queue-id="q_user_1"]')?.textContent).toContain('1 个附件');
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(qUser.prompt);

    // A client clock offset cannot hide a live receipt or extend a delayed receipt.
    const qSecond = makeUserQueueItem({ id: 'q_second', position: 2 });
    const publish = async (items: ThreadQueueItem[], revision: number) => act(async () => {
      activeWs!.emitFrame('thread.queue.updated', { taskId: TASK_RUNNING.id, revision, items });
    });
    const realMonotonic = performance.now.bind(performance);
    let elapsed = 0;
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => realMonotonic() + elapsed);
    try {
      const expiredInTransit = { id: 'late-receipt', count: 1, expiresAt: Date.now() + 60_000, remainingMs: 100 };
      deleteSpy.mockImplementationOnce(async () => {
        elapsed += 150;
        return { items: [], queueRevision: 4, undo: expiredInTransit };
      });
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="移除第 1 条"]')!.click());
      expect(container.querySelector('.v3-queue-undo-btn')).toBeNull();

      await publish([qUser, qSecond], 5);
      const clear = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === '清空队列')!;
      const clearSpy = vi.spyOn(tasksApi, 'clearQueue').mockImplementationOnce(async () => {
        elapsed += 150;
        return { items: [], queueRevision: 6, undo: { ...expiredInTransit, count: 2 } };
      });
      await act(async () => clear().click());
      expect(container.querySelector('.v3-queue-undo-btn')).toBeNull();
      expect(undoSpy).toHaveBeenCalledTimes(1);

      await publish([qUser, qSecond], 7);
      clearSpy.mockResolvedValueOnce({ items: [], queueRevision: 8, undo: { ...removalReceipt, id: 'clear-a', count: 2 } });
      undoSpy.mockResolvedValueOnce({ items: [qUser, qSecond], queueRevision: 9, restored: 2 });
      await act(async () => clear().click());
      await act(async () => container.querySelector<HTMLButtonElement>('.v3-queue-undo-btn')!.click());
      expect(undoSpy).toHaveBeenLastCalledWith(TASK_RUNNING.id, 'clear-a');
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

      const holding = { ...qUser, status: 'promotion_pending' };
      await publish([holding], 10);
      const closeAction = () => container.querySelector<HTMLButtonElement>('button[aria-label="关闭第 1 条待核对记录"]');
      expect(closeAction()).toBeNull();
      await publish([{ ...holding, canCloseUnconfirmed: true }], 11);
      const closeSpy = vi.spyOn(tasksApi, 'closeUnconfirmedPromotion').mockResolvedValue({
        closed: true, items: [], queueRevision: 12,
      });
      await act(async () => closeAction()!.click());
      expect(closeSpy).not.toHaveBeenCalled();
      expect(closeAction()?.textContent).toBe('确认关闭');
      await act(async () => closeAction()!.click());
      expect(closeSpy).toHaveBeenCalledWith(TASK_RUNNING.id, qUser.id);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-queue-id="q_user_1"]')).toBeNull();
    } finally {
      monotonic.mockRestore();
    }

    act(() => root.unmount());
  });

  it('does not trigger 1.2s tasksApi.detail() polling storms on contiguous streaming host.event deltas, but refreshes on status lifecycle events', async () => {
    vi.useFakeTimers();
    try {
      mockViewport(1280, false);

      let activeWs: StubWebSocket | null = null;
      class StubWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          activeWs = this;
        }
        send() {}
        close() {}
        emitFrame(type: string, payload: unknown) {
          this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
        }
      }
      vi.stubGlobal('WebSocket', StubWebSocket);

      vi.spyOn(authApi, 'status').mockResolvedValue({
        bootstrapped: true,
        authenticated: true,
        cfAccessEnabled: false,
        csrfToken: 'csrf-test',
        user: USER,
      });
      vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
      vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
      vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
      vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });

      const detailSpy = vi.spyOn(tasksApi, 'detail').mockResolvedValue(makeDetail([]));

      const root = createRoot(container);
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const initialCalls = detailSpy.mock.calls.length;
      expect(initialCalls).toBeGreaterThanOrEqual(1);

      // Stream contiguous deltas seq 1, 2, 3 and advance timers past 1200ms
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 1,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: NOW_ISO,
          payload: { role: 'assistant', text: 'chunk-1', delta: true },
        });
        activeWs!.emitFrame('host.event', {
          seq: 2,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: NOW_ISO,
          payload: { role: 'assistant', text: 'chunk-2', delta: true },
        });
        activeWs!.emitFrame('host.event', {
          seq: 3,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: NOW_ISO,
          payload: { role: 'assistant', text: 'chunk-3', delta: true },
        });
        vi.advanceTimersByTime(3000);
        await Promise.resolve();
      });

      expect(detailSpy.mock.calls.length).toBe(initialCalls);

      // Lifecycle status event MUST still trigger refreshTaskDetail
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 4,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'status',
          ts: NOW_ISO,
          payload: { status: 'idle' },
        });
        await Promise.resolve();
      });

      expect(detailSpy.mock.calls.length).toBe(initialCalls + 1);

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('buffers in-flight streaming frames, retains live tails across stale detail refreshes, and pulls only real seq gaps', async () => {
    vi.useFakeTimers();
    try {
      mockViewport(1280, false);

      let activeWs: StubWebSocket | null = null;
      class StubWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          activeWs = this;
        }
        send() {}
        close() {}
        emitFrame(type: string, payload: unknown) {
          this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
        }
      }
      vi.stubGlobal('WebSocket', StubWebSocket);

      vi.spyOn(authApi, 'status').mockResolvedValue({
        bootstrapped: true,
        authenticated: true,
        cfAccessEnabled: false,
        csrfToken: 'csrf-test',
        user: USER,
      });
      vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
      vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
      vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
      vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });

      const persisted: TaskDetailResponse['events'][number] = {
        id: 'hev_2',
        seq: 2,
        sessionId: 'ses_1',
        eventType: 'message',
        payload: { role: 'assistant', text: 'alphabeta', streamChunkCount: 2 },
        createdAt: '2026-12-23T00:44:02.000Z',
      };
      const withEvents = (events: TaskDetailResponse['events']): TaskDetailResponse => ({
        ...makeDetail([]),
        events,
      });

      let resolveInitial: ((d: TaskDetailResponse) => void) | null = null;
      let resolveStale: ((d: TaskDetailResponse) => void) | null = null;
      let detailCalls = 0;
      const detailSpy = vi.spyOn(tasksApi, 'detail').mockImplementation(() => {
        detailCalls += 1;
        if (detailCalls === 1) {
          return new Promise<TaskDetailResponse>((resolve) => {
            resolveInitial = resolve;
          });
        }
        if (detailCalls === 2) {
          return new Promise<TaskDetailResponse>((resolve) => {
            resolveStale = resolve;
          });
        }
        return Promise.resolve(withEvents([persisted]));
      });

      const root = createRoot(container);
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      expect(activeWs).not.toBeNull();
      expect(detailCalls).toBe(1);
      expect(resolveInitial).not.toBeNull();

      // Initial detail is still in flight; stream frames must be buffered, with
      // same-session seq dedupe while equal seqs in another session stay distinct.
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 1,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:01.000Z',
          payload: { role: 'assistant', text: 'alpha', delta: true },
        });
        activeWs!.emitFrame('host.event', {
          seq: 2,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:02.000Z',
          payload: { role: 'assistant', text: 'beta', delta: true },
        });
        activeWs!.emitFrame('host.event', {
          seq: 2,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:02.000Z',
          payload: { role: 'assistant', text: 'beta', delta: true },
        });
        activeWs!.emitFrame('host.event', {
          seq: 2,
          sessionId: 'ses_other',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:00.500Z',
          payload: { role: 'assistant', text: 'other-session', delta: false },
        });
        await Promise.resolve();
      });
      expect(detailCalls).toBe(1);
      expect(resolveInitial).not.toBeNull();

      await act(async () => {
        resolveInitial!(withEvents([persisted]));
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });

      const timelineText = () => container.querySelector('.v3-timeline-scroll')?.textContent ?? '';
      expect(timelineText()).toContain('alphabeta');
      expect(timelineText()).toContain('other-session');
      expect(timelineText().match(/alphabeta/g)).toHaveLength(1);

      // A detail refresh started before seq 3 resolves stale; the live tail must survive.
      await act(async () => {
        activeWs!.emitFrame('task.updated', { taskId: TASK_RUNNING.id, status: 'running' });
        await Promise.resolve();
      });
      expect(detailCalls).toBe(2);
      expect(resolveStale).not.toBeNull();

      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 3,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:03.000Z',
          payload: { role: 'assistant', text: 'gamma', delta: true },
        });
        await Promise.resolve();
      });
      await act(async () => {
        resolveStale!(withEvents([persisted]));
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(timelineText()).toContain('alphabetagamma');
      expect(timelineText()).toContain('other-session');

      // A hole fill arriving before the 1500ms gap-only timer cancels the re-pull.
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 5,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:05.000Z',
          payload: { role: 'assistant', text: 'epsilon', delta: true },
        });
        await Promise.resolve();
      });
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 4,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:04.000Z',
          payload: { role: 'assistant', text: 'delta', delta: true },
        });
        await Promise.resolve();
      });
      expect(timelineText()).toContain('alphabetagammadeltaepsilon');
      await act(async () => {
        vi.advanceTimersByTime(2000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(detailCalls).toBe(2);

      // A real remaining gap (seq 6 missing) triggers one bounded gap-only re-pull.
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 7,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:07.000Z',
          payload: { role: 'assistant', text: 'eta', delta: true },
        });
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(1500);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(detailCalls).toBe(3);
      expect(timelineText()).toContain('alphabetagammadeltaepsiloneta');

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains the cached timeline when a detail refresh rejects and keeps applying subsequent live frames', async () => {
    vi.useFakeTimers();
    try {
      mockViewport(1280, false);

      let activeWs: StubWebSocket | null = null;
      class StubWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          activeWs = this;
        }
        send() {}
        close() {}
        emitFrame(type: string, payload: unknown) {
          this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
        }
      }
      vi.stubGlobal('WebSocket', StubWebSocket);

      vi.spyOn(authApi, 'status').mockResolvedValue({
        bootstrapped: true,
        authenticated: true,
        cfAccessEnabled: false,
        csrfToken: 'csrf-test',
        user: USER,
      });
      vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
      vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
      vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
      vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });

      let detailCalls = 0;
      vi.spyOn(tasksApi, 'detail').mockImplementation(() => {
        detailCalls += 1;
        if (detailCalls === 1) return Promise.resolve(makeDetail([]));
        if (detailCalls === 2) return Promise.reject(new Error('temporary detail outage'));
        return Promise.resolve(makeDetail([]));
      });

      const root = createRoot(container);
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(activeWs).not.toBeNull();
      expect(detailCalls).toBe(1);

      const timelineText = () => container.querySelector('.v3-timeline-scroll')?.textContent ?? '';
      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 1,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:01.000Z',
          payload: { role: 'assistant', text: 'hel', delta: true },
        });
        await Promise.resolve();
      });
      expect(timelineText()).toContain('hel');

      await act(async () => {
        activeWs!.emitFrame('task.updated', { taskId: TASK_RUNNING.id, status: 'running' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(detailCalls).toBe(2);
      expect(container.querySelector('.v3-timeline-scroll')).toBeTruthy();
      expect(timelineText()).toContain('hel');

      await act(async () => {
        activeWs!.emitFrame('host.event', {
          seq: 2,
          sessionId: 'ses_1',
          taskId: TASK_RUNNING.id,
          eventType: 'message',
          ts: '2026-12-23T00:44:02.000Z',
          payload: { role: 'assistant', text: 'lo', delta: true },
        });
        await Promise.resolve();
      });
      expect(timelineText()).toContain('hello');

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides queued [SUBTASK_EVENT] system wakeups from QueueTray & Alt+ArrowUp, isolates user queue actions, and renders clean paused system banner', async () => {
    mockViewport(1280, false);

    const qSys = makeSystemQueueItem();
    const qUser = makeUserQueueItem();
    const onClearAll = vi.fn(async () => {});
    const onResume = vi.fn(async () => {});
    const root = createRoot(container);

    // 1) Only queued [SUBTASK_EVENT] -> QueueTray returns null
    act(() => {
      root.render(
        <QueueTray
          items={[qSys]}
          busy={false}
          editingItemId={null}
          onEditInComposer={vi.fn()}
          onReorderIds={vi.fn(async () => {})}
          onMergeAll={vi.fn(async () => {})}
          onClearAll={onClearAll}
          onPromote={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onResume={onResume}
        />,
      );
    });
    expect(container.querySelector('.v3-queue-tray')).toBeNull();

    // 2) Composer with only queued [SUBTASK_EVENT] -> does not render QueueTray and Alt+ArrowUp does not enter edit mode
    const renderComposer = (items: ThreadQueueItem[]) => act(() => {
      root.render(
        <Composer
          composerMode="task"
          threadKey={`task:${TASK_RUNNING.id}`}
          activeTask={TASK_RUNNING}
          activeTaskPriorHarnesses={[]}
          activeHost={HOST}
          activeProjectId={PROJECT.id}
          modelCatalogs={[]}
          modelChannels={[]}
          quotas={[]}
          currentHarness="codex"
          currentModel="gpt-5.4"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt=""
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={items}
          onDeleteQueueItem={vi.fn(async () => {})}
          onPromoteQueueItem={vi.fn(async () => {})}
          onResumeQueue={onResume}
          workspaceFiles={[]}
          recentTasks={[TASK_RUNNING]}
          busy={false}
          canCreateNew={true}
          onSubmit={vi.fn(async () => true)}
          onImmediateSwitchHarness={vi.fn(async () => {})}
          onInterrupt={vi.fn(async () => {})}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />,
      );
    });
    renderComposer([qSys]);
    expect(container.querySelector('.v3-queue-tray')).toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input');
    expect(textarea).not.toBeNull();
    act(() => {
      textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
    });
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();

    renderComposer([{ ...qUser, id: 'opt_q_pending' }]);
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('待确认');
    act(() => textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })));
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();

    // 3) Mixed [qUser, qSys] -> QueueTray counts & renders ONLY qUser (1 条), never raw [SUBTASK_EVENT]
    act(() => {
      root.render(
        <QueueTray
          items={[qUser, qSys]}
          busy={false}
          editingItemId={null}
          onEditInComposer={vi.fn()}
          onReorderIds={vi.fn(async () => {})}
          onMergeAll={vi.fn(async () => {})}
          onClearAll={onClearAll}
          onPromote={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onResume={onResume}
        />,
      );
    });
    expect(container.querySelector('.v3-queue-title')?.textContent).toContain('排队 1');
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(1);
    expect(container.textContent).toContain(qUser.prompt);
    expect(container.textContent).not.toContain('[SUBTASK_EVENT]');

    // An optimistic ID has no server-side operation target until the queue receipt arrives.
    act(() => {
      root.render(
        <QueueTray
          items={[{ ...qUser, id: 'opt_q_pending' }]}
          busy={false}
          editingItemId={null}
          onEditInComposer={vi.fn()}
          onReorderIds={vi.fn()}
          onMergeAll={vi.fn()}
          onClearAll={onClearAll}
          onPromote={vi.fn()}
          onDelete={vi.fn()}
          onResume={onResume}
        />,
      );
    });
    expect(container.querySelector('.v3-queue-row')?.textContent).toContain('待确认');
    expect(container.querySelector('.v3-queue-actions')).toBeNull();

    // 4) Only paused [SUBTASK_EVENT] -> renders compact paused recovery banner with 继续发送, no raw protocol text or 编辑/插队
    act(() => {
      root.render(
        <QueueTray
          items={[{ ...qSys, status: 'paused' }]}
          busy={false}
          editingItemId={null}
          onEditInComposer={vi.fn()}
          onReorderIds={vi.fn(async () => {})}
          onMergeAll={vi.fn(async () => {})}
          onClearAll={onClearAll}
          onPromote={vi.fn(async () => {})}
          onDelete={vi.fn(async () => {})}
          onResume={onResume}
        />,
      );
    });
    const pausedTray = container.querySelector('.v3-queue-tray.is-paused');
    expect(pausedTray).not.toBeNull();
    expect(pausedTray!.textContent).toContain('队列已暂停');
    expect(pausedTray!.textContent).toContain('继续发送');
    expect(pausedTray!.textContent).not.toContain('[SUBTASK_EVENT]');
    expect(pausedTray!.textContent).not.toContain('插队');
    expect(pausedTray!.textContent).not.toContain('编辑');

    act(() => root.unmount());
  });

  it('shows QueueTray immediately above the writing deck, keeps metadata operable while busy=true, pulls edits into main Composer preserving prior draft, and supports drag reorder', async () => {
    mockViewport(1280, false);

    const q1 = makeUserQueueItem({ id: 'q_1', position: 1, prompt: '第一条排队任务' });
    const q2 = makeUserQueueItem({ id: 'q_2', position: 2, prompt: '第二条排队任务' });
    let prompt = '正在输入的新草稿';
    let chips: Array<{ id: string; kind: 'file'; label: string; value: string }> = [];
    let shouldFailSave = true;

    const onUpdateQueueItem = vi.fn(async () => {
      if (shouldFailSave) throw new Error('网络错误');
    });
    const onReorderQueueIds = vi.fn(async () => {});
    const onError = vi.fn();
    const root = createRoot(container);

    const renderComposer = (busy: boolean) => {
      act(() => {
        root.render(
          <Composer
            composerMode="task"
            threadKey={`task:${TASK_RUNNING.id}`}
            activeTask={TASK_RUNNING}
            activeTaskPriorHarnesses={[]}
            activeHost={HOST}
            activeProjectId={PROJECT.id}
            modelCatalogs={[]}
            modelChannels={[]}
            quotas={[]}
            currentHarness="codex"
            currentModel="gpt-5.4"
            currentEffort="high"
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={(next) => {
              prompt = typeof next === 'function' ? next(prompt) : next;
              renderComposer(busy);
            }}
            chips={chips}
            onChangeChips={(next) => {
              chips = typeof next === 'function' ? next(chips as never) as typeof chips : (next as typeof chips);
              renderComposer(busy);
            }}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={[q1, q2]}
            onUpdateQueueItem={onUpdateQueueItem}
            onReorderQueueIds={onReorderQueueIds}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={vi.fn(async () => {})}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[TASK_RUNNING]}
            busy={busy}
            canCreateNew={true}
            onSubmit={vi.fn(async () => true)}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={onError}
            onNotice={vi.fn()}
          />,
        );
      });
    };

    renderComposer(true);

    // 1. QueueTray is a separate card immediately above the composer
    const dockedTray = container.querySelector('.v3-queue-tray:has(+ .cc-composer-deck)');
    expect(dockedTray).not.toBeNull();

    // 2. While busy=true: clear, edit, delete remain operable; steer is disabled with clear tooltip
    const clearBtn = Array.from(dockedTray!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('清空队列'),
    );
    const editBtn = dockedTray!.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]');
    const steerBtn = dockedTray!.querySelector<HTMLButtonElement>('button[aria-label="插队发送第 1 条"]');
    const delBtn = dockedTray!.querySelector<HTMLButtonElement>('button[aria-label="移除第 1 条"]');
    expect(clearBtn?.disabled).toBe(false);
    expect(editBtn?.disabled).toBe(false);
    expect(delBtn?.disabled).toBe(false);
    expect(steerBtn?.disabled).toBe(true);
    expect(steerBtn?.title).toContain('请稍候');

    // 3. Pull-Into-Composer edit: clicking 编辑 loads q1 into main textarea & protects prior draft
    act(() => {
      editBtn!.click();
    });
    const mainTa = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input');
    expect(mainTa?.value).toBe('第一条排队任务');
    expect(container.querySelector('.v3-composer-queue-edit-bar')?.textContent).toContain('编辑排队第 1 条');
    expect(container.querySelector('.v3-composer-queue-edit-bar')?.textContent).toContain('原草稿已暂存');
    expect(container.querySelector('.v3-queue-row.is-editing-slot')).not.toBeNull();
    expect(container.querySelector('.v3-queue-inline-textarea')).toBeNull();

    // 4. Press Escape -> cancels edit and restores prior unsent draft verbatim!
    act(() => {
      mainTa!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value).toBe('正在输入的新草稿');

    // 5. Re-open edit, type new text, save while rejecting -> preserves edit & surfaces error; then save succeeding restores prior draft
    const editBtnAgain = container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]');
    act(() => {
      editBtnAgain!.click();
    });
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(mainTa!, '修改后的排队指令');
      mainTa!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="保存排队指令修改"]');
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onUpdateQueueItem).toHaveBeenCalledWith(q1.id, '修改后的排队指令', [], { prompt: q1.prompt, chips: [] });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('网络错误'));
    expect(container.querySelector('.v3-composer-queue-edit-bar')).not.toBeNull();

    // Now allow save to succeed -> exits edit mode and restores original draft
    shouldFailSave = false;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="保存排队指令修改"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value).toBe('正在输入的新草稿');

    // 6. Drag-and-drop reorder from row 1 to row 2 triggers atomic onReorderQueueIds([q2.id, q1.id])
    const rows = container.querySelectorAll<HTMLDivElement>('.v3-queue-row');
    expect(rows).toHaveLength(2);
    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: vi.fn(),
      getData: vi.fn(() => q1.id),
    };
    await act(async () => {
      const startEvt = new Event('dragstart', { bubbles: true });
      Object.defineProperty(startEvt, 'dataTransfer', { value: dataTransfer });
      rows[0]!.dispatchEvent(startEvt);
      const overEvt = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(overEvt, 'dataTransfer', { value: dataTransfer });
      rows[1]!.dispatchEvent(overEvt);
      const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvt, 'dataTransfer', { value: dataTransfer });
      rows[1]!.dispatchEvent(dropEvt);
      await Promise.resolve();
    });
    expect(onReorderQueueIds).toHaveBeenCalledWith([q2.id, q1.id]);

    act(() => root.unmount());
  });

  it('enforces zero-conflict keyboard & UI grammar: no Tab hijack, caret-0 Alt+Up, single Cancel in edit mode, Cmd/Cmd+Shift+Enter head promote, honest engine verbs, slash guard, and 1-item header dedup', async () => {
    mockViewport(1280, false);

    const q1 = makeUserQueueItem({ id: 'q_head', position: 1, prompt: '第一条待发任务' });
    const q2 = makeUserQueueItem({ id: 'q_tail', position: 2, prompt: '/compact' });
    const onSubmit = vi.fn(async (_options: unknown) => true);
    const onPromoteQueueItem = vi.fn(async () => {});
    const onReorderQueueIds = vi.fn(async () => {});
    const onNotice = vi.fn();

    let prompt = '正在撰写的草稿';
    const root = createRoot(container);

    const renderWith = (opts: {
      task?: TaskItem;
      host?: HostItem;
      queueItems?: ThreadQueueItem[];
    }) => {
      const task = opts.task ?? TASK_RUNNING;
      const host = opts.host ?? HOST;
      const queueItems = opts.queueItems ?? [q1, q2];
      act(() => {
        root.render(
          <Composer
            composerMode="task"
            threadKey={`task:${task.id}`}
            activeTask={task}
            activeTaskPriorHarnesses={[]}
            activeHost={host}
            activeProjectId={PROJECT.id}
            modelCatalogs={[]}
            modelChannels={[]}
            quotas={[]}
            currentHarness={task.harness}
            currentModel={task.model ?? 'gpt-5.4'}
            currentEffort={task.effort ?? 'high'}
            currentPerm="auto_in_worktree"
            draftMode="worktree"
            onChangeDraftHarness={vi.fn()}
            onChangeModel={vi.fn()}
            onChangeEffort={vi.fn()}
            onChangePerm={vi.fn()}
            onChangeDraftMode={vi.fn()}
            prompt={prompt}
            onChangePrompt={(next) => {
              prompt = typeof next === 'function' ? next(prompt) : next;
              renderWith(opts);
            }}
            chips={[]}
            onChangeChips={vi.fn()}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            queueItems={queueItems}
            onUpdateQueueItem={vi.fn(async () => {})}
            onReorderQueueIds={onReorderQueueIds}
            onDeleteQueueItem={vi.fn(async () => {})}
            onPromoteQueueItem={onPromoteQueueItem}
            onResumeQueue={vi.fn(async () => {})}
            workspaceFiles={[]}
            recentTasks={[task]}
            busy={false}
            canCreateNew={true}
            onSubmit={onSubmit}
            onImmediateSwitchHarness={vi.fn(async () => {})}
            onInterrupt={vi.fn(async () => {})}
            onOpenDiff={vi.fn()}
            onOpenSwitchStrip={vi.fn()}
            onZoomImage={vi.fn()}
            onError={vi.fn()}
            onNotice={onNotice}
          />,
        );
      });
    };

    renderWith({});
    const ta = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;

    // 1. Tab while running does NOT submit/queue draft
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // 2. Cmd+Shift+Enter promotes head #1 immediately without touching or submitting non-empty draft
    await act(async () => {
      ta.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onPromoteQueueItem).toHaveBeenCalledTimes(1);
    expect(onPromoteQueueItem).toHaveBeenCalledWith(q1.id, 'native_only');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(prompt).toBe('正在撰写的草稿');

    // 3. Alt+ArrowUp mid-draft (caret > 0) does NOT hijack caret into queue edit; caret === 0 DOES enter edit mode
    ta.setSelectionRange(3, 3);
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();

    ta.setSelectionRange(0, 0);
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.v3-composer-queue-edit-bar')).not.toBeNull();
    // Single Cancel button total (only inside bottom .cc-composer-bar; zero duplicate Cancel in edit bar or editing row)
    expect(container.querySelector('.v3-composer-queue-edit-bar button')).toBeNull();
    expect(container.querySelector('.v3-queue-row.is-editing-slot .v3-queue-actions')).toBeNull();
    expect(container.querySelectorAll('button[aria-label="取消编辑排队消息"]')).toHaveLength(1);
    // Cancel restores prior draft
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(prompt).toBe('正在撰写的草稿');

    // 4. Queued `/compact` at row #2 renders 移至队首 instead of mid-turn 插队; moving it to head shows 回合末执行
    const moveFrontBtn = container.querySelector<HTMLButtonElement>('button[aria-label="将第 2 条移至队首"]');
    expect(moveFrontBtn?.textContent).toContain('移至队首');
    await act(async () => {
      moveFrontBtn!.click();
      await Promise.resolve();
    });
    expect(onReorderQueueIds).toHaveBeenCalledWith([q2.id, q1.id]);

    // 5. Empty composer Cmd+Enter promotes head #1 instead of nagging "请先输入消息"
    prompt = '';
    renderWith({});
    await act(async () => {
      container
        .querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(onPromoteQueueItem).toHaveBeenCalledTimes(2);
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining('请先输入'));

    prompt = '直接输入并无损插队';
    renderWith({});
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="立即插队"]')!.click());
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      dispatchMode: 'steer', steerIntent: 'native_only', promptOverride: prompt,
    }));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="保存修改并插队"]')!.click());
    expect(onPromoteQueueItem).toHaveBeenLastCalledWith(q1.id, 'native_only', { prompt: q1.prompt, chips: [] });

    const legacyHost = { ...HOST, capabilities: ['session.steer'] };
    renderWith({ host: legacyHost });
    expect(container.textContent).toContain('暂不支持插队');
    const capability = container.querySelector('.cc-composer-capability');
    expect(capability?.textContent).toContain('仅支持排队');
    expect(capability?.closest('.cc-composer-pod')).toBeNull();
    const legacySubmissions = onSubmit.mock.calls.length;
    const legacyPromotions = onPromoteQueueItem.mock.calls.length;
    await act(async () => {
      for (const shiftKey of [true, false]) {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, shiftKey, bubbles: true, cancelable: true }));
      }
    });
    expect(onSubmit).toHaveBeenCalledTimes(legacySubmissions);
    expect(onPromoteQueueItem).toHaveBeenCalledTimes(legacyPromotions);
    expect(container.querySelector('button[aria-label="立即插队"]')).toBeNull();
    expect(container.querySelector('button[aria-label="中断当前回合并发送"]')).toBeNull();
    expect(container.querySelector('button[aria-label="插队发送第 1 条"]')).toBeNull();
    expect(container.querySelector('button[aria-label="中断当前回合并发送第 1 条"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click());
    expect(container.querySelector('button[aria-label="保存修改并插队"]')).toBeNull();
    await act(async () => ta.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true,
    })));
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();
    expect(onPromoteQueueItem).toHaveBeenCalledTimes(legacyPromotions);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="加入排队"]')!.click());
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ dispatchMode: 'queue' }));
    expect(onSubmit.mock.lastCall?.[0]).not.toHaveProperty('steerIntent');

    // 6. 1-item queue hides redundant header 清空队列 button; non-steer harness shows honest 中断发送; idle task shows 发送
    renderWith({
      task: { ...TASK_RUNNING, harness: 'antigravity', status: 'running' },
      host: {
        ...HOST,
        clis: [
          {
            kind: 'antigravity',
            installed: true,
            version: '1.0.0',
            capabilities: {
              activeSteer: false,
              nativeResume: true,
              conversationRollback: false,
              permissionModes: ['auto_in_worktree'],
              slashDiscovery: true,
            },
          },
        ],
      },
      queueItems: [q1],
    });
    expect(container.querySelector('.v3-queue-head')?.textContent).not.toContain('清空队列');
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="中断当前回合并发送第 1 条"]')?.textContent,
    ).toContain('中断发送');

    const interrupt = container.querySelector<HTMLButtonElement>('button[aria-label="中断当前回合并发送"]')!;
    const submissionsBeforeConfirm = onSubmit.mock.calls.length;
    await act(async () => interrupt.click());
    expect(onSubmit).toHaveBeenCalledTimes(submissionsBeforeConfirm);
    await act(async () => interrupt.click());
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      dispatchMode: 'steer', steerIntent: 'interrupt_and_resume',
    }));
    const rowInterrupt = container.querySelector<HTMLButtonElement>('button[aria-label="中断当前回合并发送第 1 条"]')!;
    const promotionsBeforeConfirm = onPromoteQueueItem.mock.calls.length;
    await act(async () => rowInterrupt.click());
    expect(onPromoteQueueItem).toHaveBeenCalledTimes(promotionsBeforeConfirm);
    await act(async () => rowInterrupt.click());
    expect(onPromoteQueueItem).toHaveBeenLastCalledWith(q1.id, 'interrupt_and_resume');

    renderWith({
      task: { ...TASK_RUNNING, status: 'completed' },
      queueItems: [q1],
    });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="立即发送第 1 条"]')?.textContent).toContain(
      '发送',
    );

    act(() => root.unmount());
  });

  it('starts QueueTray as a 375px mobile collapsed bar, auto-expands for editing/paused state, supports touch reorder, and surfaces dismissible action errors', async () => {
    mockViewport(375, true);
    const q1 = makeUserQueueItem({ id: 'q_m1', position: 1, prompt: '移动端第一条' });
    const q2 = makeUserQueueItem({ id: 'q_m2', position: 2, prompt: '移动端第二条' });
    const onReorderIds = vi.fn(async () => {});
    let failDeleteOnce = true;
    const onDelete = vi.fn(async (_id: string): Promise<void> => {
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new Error('删除队列项失败');
      }
    });
    const root = createRoot(container);

    const renderTray = (items: ThreadQueueItem[], editingItemId: string | null = null) => {
      act(() => {
        root.render(
          <QueueTray
            items={items}
            busy={false}
            editingItemId={editingItemId}
            onEditInComposer={vi.fn()}
            onReorderIds={onReorderIds}
            onMergeAll={vi.fn(async () => {})}
            onClearAll={vi.fn(async () => {})}
            onPromote={vi.fn(async () => {})}
            onDelete={onDelete}
            onResume={vi.fn(async () => {})}
          />,
        );
      });
    };

    renderTray([q1, q2]);
    // Mobile defaults to a single-line collapsed summary with queue policy and zero rows
    expect(container.querySelector('.v3-queue-tray.is-collapsed-bar')).not.toBeNull();
    expect(container.querySelector('.v3-queue-collapse-summary')?.textContent).toContain('排队 2');
    expect(container.querySelector('.v3-queue-collapse-summary')?.textContent).toContain('按顺序发送');
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(0);

    // Tap summary expands all rows and exposes touch reorder controls
    act(() => {
      container.querySelector<HTMLButtonElement>('.v3-queue-collapse-summary')!.click();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
    const moveDownBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下移第 1 条"]');
    expect(moveDownBtn).not.toBeNull();
    await act(async () => {
      moveDownBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onReorderIds).toHaveBeenCalledWith([q2.id, q1.id]);

    // Action failure shows inline dismissible alert and keeps all rows intact
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="移除第 1 条"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onDelete).toHaveBeenCalledWith(q1.id);
    expect(container.querySelector('.v3-queue-inline-error[role="alert"]')?.textContent).toContain(
      '删除队列项失败',
    );
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="关闭队列错误"]')!.click();
    });
    expect(container.querySelector('.v3-queue-inline-error')).toBeNull();

    // Folding collapses the tray; external editing selection auto-expands it with the editing slot visible
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="收起排队队列"]')!.click();
    });
    expect(container.querySelector('.v3-queue-tray.is-collapsed-bar')).not.toBeNull();
    renderTray([q1, q2], q2.id);
    expect(container.querySelector('.v3-queue-tray.is-collapsed-bar')).toBeNull();
    expect(container.querySelector('.v3-queue-row.is-editing-slot')?.textContent).toContain('编辑中');
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

    // Paused queue auto-expands with recovery CTA even when previously collapsed
    renderTray([q1, { ...q2, status: 'paused' }], null);
    expect(container.querySelector('.v3-queue-tray.is-paused')).not.toBeNull();
    expect(container.querySelector('.v3-queue-resume-btn')?.textContent).toContain('继续发送');

    act(() => root.unmount());
  });

  it('enforces monotonic revision rules on pure reconciliation helpers (stale drop, newer detail win, versioned empty convergence)', () => {
    const q1 = makeUserQueueItem({ id: 'q_r1', position: 1, prompt: '第一条' });
    const q2 = makeUserQueueItem({ id: 'q_r2', position: 2, prompt: '第二条' });

    expect(readQueueRevision({ queueRevision: 12 })).toBe(12);
    expect(readQueueRevision({ revision: 7 })).toBe(7);
    expect(readQueueRevision({ revision: 7.9 })).toBe(7);
    expect(readQueueRevision({ queueRevision: '9', revision: 4 })).toBe(4);
    expect(readQueueRevision({ revision: -1 })).toBeNull();
    expect(readQueueRevision({ revision: Number.NaN })).toBeNull();
    expect(readQueueRevision({ revision: Number.POSITIVE_INFINITY })).toBeNull();
    expect(readQueueRevision(null)).toBeNull();
    expect(readQueueRevision(undefined)).toBeNull();

    // attachQueueRevision never mutates its source and is idempotent for equal revisions
    const bare = { items: [q1] };
    const attached = attachQueueRevision(bare, 5);
    expect(attached).toEqual({ items: [q1], queueRevision: 5 });
    expect('queueRevision' in bare).toBe(false);
    expect(attachQueueRevision(attached, 5)).toBe(attached);
    expect('queueRevision' in attachQueueRevision(attached, null)).toBe(false);
    expect(attachQueueRevision(bare, null)).toBe(bare);

    // areQueueItemsEqual distinguishes every persisted queue field that QueueTray renders
    expect(areQueueItemsEqual([q1], [q1])).toBe(true);
    expect(areQueueItemsEqual([q1], [{ ...q1, prompt: '变了' }])).toBe(false);
    expect(areQueueItemsEqual([q1], [{ ...q1, status: 'paused' }])).toBe(false);
    expect(areQueueItemsEqual([q1], [{ ...q1, position: 2 }])).toBe(false);
    expect(areQueueItemsEqual([q1], [{ ...q1, attachmentCount: 2 }])).toBe(false);
    expect(
      areQueueItemsEqual(
        [{ ...q1, chips: [{ id: 'c1', kind: 'file', label: 'A', value: 'a.ts' }] }],
        [{ ...q1, chips: [{ id: 'c1', kind: 'file', label: 'B', value: 'a.ts' }] }],
      ),
    ).toBe(false);

    // Initial versioned detail -> revision 0 empty
    const init = reconcileQueueDetailSnapshot(undefined, 0, [], 0);
    expect(init.accepted).toBe(true);
    expect(init.revision).toBe(0);
    expect(init.items).toEqual([]);

    // WS pushes rev 10 ([q1])
    const m1 = reconcileQueueMutationSnapshot(init.record, [q1], 10);
    expect(m1.accepted).toBe(true);
    expect(m1.record.revision).toBe(10);

    // Out-of-order stale WS rev 9 ([]) is dropped
    const staleWs = reconcileQueueMutationSnapshot(m1.record, [], 9);
    expect(staleWs.accepted).toBe(false);
    expect(staleWs.record.revision).toBe(10);
    expect(staleWs.record.items).toEqual([q1]);

    // Same revision + identical items is an idempotent accept without epoch churn
    const sameRev = reconcileQueueMutationSnapshot(m1.record, [q1], 10);
    expect(sameRev.accepted).toBe(true);
    expect(sameRev.record).toBe(m1.record);

    // Same revision + changed items is accepted with an epoch bump for convergence
    const sameRevChanged = reconcileQueueMutationSnapshot(m1.record, [q2], 10);
    expect(sameRevChanged.accepted).toBe(true);
    expect(sameRevChanged.record).toMatchObject({ revision: 10, epoch: m1.record.epoch + 1, items: [q2] });

    // Versionless mutation preserves the highest known revision while bumping epoch
    const versionlessMutation = reconcileQueueMutationSnapshot(m1.record, [q2], null);
    expect(versionlessMutation.accepted).toBe(true);
    expect(versionlessMutation.record).toMatchObject({ revision: 10, epoch: m1.record.epoch + 1, items: [q2] });

    // Versionless local record accepts its first authoritative revision
    const fromVersionless = reconcileQueueMutationSnapshot(
      { revision: null, epoch: 2, items: [q1] },
      [q1, q2],
      8,
    );
    expect(fromVersionless.accepted).toBe(true);
    expect(fromVersionless.record).toMatchObject({ revision: 8, epoch: 3, items: [q1, q2] });

    // In-flight detail started BEFORE m1 (reqEpoch = init.record.epoch) but reading newer rev 11 ([q1, q2]) MUST be accepted
    const newerDetail = reconcileQueueDetailSnapshot(m1.record, init.record.epoch, [q1, q2], 11);
    expect(newerDetail.accepted).toBe(true);
    expect(newerDetail.revision).toBe(11);
    expect(newerDetail.items).toEqual([q1, q2]);

    // Stale detail with rev 10 MUST be rejected even if reqEpoch matched
    const staleDetail = reconcileQueueDetailSnapshot(newerDetail.record, newerDetail.record.epoch, [q1], 10);
    expect(staleDetail.accepted).toBe(false);
    expect(staleDetail.revision).toBe(11);
    expect(staleDetail.items).toEqual([q1, q2]);

    // Same revision with matching request epoch refreshes items without losing revision;
    // a stale request epoch indicates a local mutation happened in flight and must be discarded.
    const sameDetailChanged = reconcileQueueDetailSnapshot(newerDetail.record, newerDetail.record.epoch, [q1], 11);
    expect(sameDetailChanged.accepted).toBe(true);
    expect(sameDetailChanged.revision).toBe(11);
    expect(sameDetailChanged.items).toEqual([q1]);
    const sameDetailStaleEpoch = reconcileQueueDetailSnapshot(
      newerDetail.record,
      newerDetail.record.epoch - 1,
      [q1],
      11,
    );
    expect(sameDetailStaleEpoch.accepted).toBe(false);
    expect(sameDetailStaleEpoch.items).toEqual([q1, q2]);

    // Versionless local mutation protects against stale in-flight versioned & versionless details
    const localVersionless = { revision: null, epoch: 2, items: [q1] };
    const staleVersionedDetail = reconcileQueueDetailSnapshot(localVersionless, 1, [q1, q2], 9);
    expect(staleVersionedDetail.accepted).toBe(false);
    expect(staleVersionedDetail.revision).toBeNull();
    expect(staleVersionedDetail.items).toEqual([q1]);
    const staleVersionlessDetail = reconcileQueueDetailSnapshot(localVersionless, 1, [q2], null);
    expect(staleVersionlessDetail.accepted).toBe(false);
    expect(staleVersionlessDetail.items).toEqual([q1]);
    const matchingEpochLegacyDetail = reconcileQueueDetailSnapshot(localVersionless, 2, [q2], null);
    expect(matchingEpochLegacyDetail.accepted).toBe(true);
    expect(matchingEpochLegacyDetail.revision).toBeNull();
    expect(matchingEpochLegacyDetail.items).toEqual([q2]);

    // Versioned empty snapshot after clear (rev 12, []) wins cleanly
    const cleared = reconcileQueueDetailSnapshot(newerDetail.record, newerDetail.record.epoch, [], 12);
    expect(cleared.accepted).toBe(true);
    expect(cleared.revision).toBe(12);
    expect(cleared.items).toEqual([]);
  });

  it('rejects out-of-order REST/WS queue snapshots and converges immediately on WSS reconnect & forceReconnect without 5s blind-drop or polling storms', async () => {
    vi.useFakeTimers();
    try {
      mockViewport(1280, false);

      const wsInstances: StubWebSocket[] = [];
      class StubWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSED = 3;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: ((e: { code?: number }) => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          wsInstances.push(this);
        }
        send() {}
        close() {
          this.readyState = StubWebSocket.CLOSED;
        }
        triggerOpen() {
          this.readyState = StubWebSocket.OPEN;
          this.onopen?.();
        }
        triggerClose(code = 1006) {
          this.readyState = StubWebSocket.CLOSED;
          this.onclose?.({ code });
        }
        emitFrame(type: string, payload: unknown) {
          this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
        }
      }
      vi.stubGlobal('WebSocket', StubWebSocket);

      vi.spyOn(authApi, 'status').mockResolvedValue({
        bootstrapped: true,
        authenticated: true,
        cfAccessEnabled: false,
        csrfToken: 'csrf-test',
        user: USER,
      });
      vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
      vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
      vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
      vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
      vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });

      const q1 = makeUserQueueItem({ id: 'q_sync_1', position: 1, prompt: '版本守卫消息一' });
      const q2 = makeUserQueueItem({ id: 'q_sync_2', position: 2, prompt: '版本守卫消息二' });
      const q3 = makeUserQueueItem({ id: 'q_sync_3', position: 1, prompt: '重连同步消息三' });
      const q4 = makeUserQueueItem({ id: 'q_sync_4', position: 2, prompt: '并发新增消息四' });

      let nextDetailResp: TaskDetailResponse = makeDetail([], 0);
      let deferredDetailResolve: ((d: TaskDetailResponse) => void) | null = null;
      let holdNextDetail = false;
      const detailSpy = vi.spyOn(tasksApi, 'detail').mockImplementation(() => {
        if (holdNextDetail) {
          holdNextDetail = false;
          return new Promise<TaskDetailResponse>((resolve) => {
            deferredDetailResolve = resolve;
          });
        }
        return Promise.resolve(nextDetailResp);
      });

      let resolveSlowUpdate: ((v: { items: ThreadQueueItem[]; queueRevision: number }) => void) | null = null;
      vi.spyOn(tasksApi, 'updateQueueItem').mockImplementation(
        () =>
          new Promise<{ items: ThreadQueueItem[]; queueRevision: number }>((resolve) => {
            resolveSlowUpdate = resolve;
          }) as unknown as Promise<{ items: ThreadQueueItem[] }>,
      );

      let rejectSlowDelete: ((err: Error) => void) | null = null;
      vi.spyOn(tasksApi, 'deleteQueueItem').mockImplementation(
        () =>
          new Promise<{ items: ThreadQueueItem[] }>((_resolve, reject) => {
            rejectSlowDelete = reject;
          }),
      );

      const root = createRoot(container);
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(wsInstances.length).toBe(1);
      await act(async () => {
        wsInstances[0]!.triggerOpen();
        await Promise.resolve();
      });
      expect(container.querySelector('.v3-queue-tray')).toBeNull();

      // 1. WS pushes rev 10 ([q1]); immediately emit stale out-of-order WS rev 9 ([]) -> MUST be ignored!
      await act(async () => {
        wsInstances[0]!.emitFrame('thread.queue.updated', {
          taskId: TASK_RUNNING.id,
          revision: 10,
          paused: false,
          items: [q1],
        });
        wsInstances[0]!.emitFrame('thread.queue.updated', {
          taskId: TASK_RUNNING.id,
          revision: 9,
          paused: false,
          items: [],
        });
        await Promise.resolve();
      });
      expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(q1.prompt);

      // 2. Concurrent REST update (rev 11) resolves AFTER newer WS push (rev 12, [q1, q2]) -> stale rev 11 MUST NOT revert!
      const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]');
      expect(editBtn).not.toBeNull();
      act(() => {
        editBtn!.click();
      });
      const ta = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(ta, '旧版本修改内容');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="保存排队指令修改"]')!.click();
      });
      expect(resolveSlowUpdate).not.toBeNull();

      // Newer WS frame rev 12 arrives BEFORE slow update REST response (rev 11) finishes
      await act(async () => {
        wsInstances[0]!.emitFrame('thread.queue.updated', {
          taskId: TASK_RUNNING.id,
          revision: 12,
          paused: false,
          items: [q1, q2],
        });
        await Promise.resolve();
      });
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

      // Now slow REST update resolves with stale rev 11 -> MUST be dropped!
      await act(async () => {
        resolveSlowUpdate!({
          items: [{ ...q1, prompt: '旧版本修改内容' }],
          queueRevision: 11,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
      expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(q2.prompt);
      expect(container.querySelector('.v3-queue-tray')?.textContent).not.toContain('旧版本修改内容');

      // 3. WSS disconnect & reconnect WITHIN 1.5s (< old 5s blind-drop window!):
      // Server drained queue to empty at rev 13 while offline -> reconnect detail MUST converge immediately!
      const detailCallsBeforeDisconnect = detailSpy.mock.calls.length;
      nextDetailResp = makeDetail([], 13);
      await act(async () => {
        wsInstances[0]!.triggerClose(1006);
        vi.advanceTimersByTime(1000);
        await Promise.resolve();
      });
      expect(wsInstances.length).toBeGreaterThanOrEqual(2);
      const reconnectedWs = wsInstances[wsInstances.length - 1]!;
      await act(async () => {
        reconnectedWs.triggerOpen();
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(detailSpy.mock.calls.length).toBe(detailCallsBeforeDisconnect + 1);
      expect(container.querySelector('.v3-queue-tray')).toBeNull();

      // No polling storm when idle after reconnect
      await act(async () => {
        vi.advanceTimersByTime(5000);
        await Promise.resolve();
      });
      expect(detailSpy.mock.calls.length).toBe(detailCallsBeforeDisconnect + 1);

      // 4. Slow reconnect detail (rev 14, [q3]) must NOT overwrite a newer live WS push (rev 15, [q3, q4])
      holdNextDetail = true;
      await act(async () => {
        reconnectedWs.triggerClose(1006);
        vi.advanceTimersByTime(1000);
        await Promise.resolve();
      });
      const ws3 = wsInstances[wsInstances.length - 1]!;
      await act(async () => {
        ws3.triggerOpen();
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(deferredDetailResolve).not.toBeNull();

      await act(async () => {
        ws3.emitFrame('thread.queue.updated', {
          taskId: TASK_RUNNING.id,
          revision: 15,
          paused: false,
          items: [q3, q4],
        });
        await Promise.resolve();
      });
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

      // Slow reconnect detail resolves with stale rev 14 ([q3]) -> MUST NOT drop q4!
      await act(async () => {
        deferredDetailResolve!(makeDetail([q3], 14));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
      expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(q4.prompt);

      // 5. Failed optimistic delete does NOT roll back over a newer authoritative WS snapshot (rev 16)
      const delBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除第 1 条"]');
      expect(delBtn).not.toBeNull();
      act(() => {
        delBtn!.click();
      });
      expect(rejectSlowDelete).not.toBeNull();
      // Newer authoritative WS rev 16 arrives showing only [q4] before delete fails
      await act(async () => {
        ws3.emitFrame('thread.queue.updated', {
          taskId: TASK_RUNNING.id,
          revision: 16,
          paused: false,
          items: [q4],
        });
        await Promise.resolve();
      });
      await act(async () => {
        rejectSlowDelete!(new Error('网络抖动'));
        await Promise.resolve();
        await Promise.resolve();
      });
      // Must keep authoritative rev 16 ([q4]), NOT resurrect stale pre-delete [q3, q4]!
      expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(1);
      expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(q4.prompt);
      expect(container.querySelector('.v3-queue-tray')?.textContent).not.toContain(q3.prompt);

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back failed pull-edit, reorder, and delete mutations to the last authoritative revision and succeeds on one-click retry', async () => {
    mockViewport(1280, false);

    const wsInstances: StubWebSocket[] = [];
    class StubWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSED = 3;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code?: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        wsInstances.push(this);
      }
      send() {}
      close() {
        this.readyState = StubWebSocket.CLOSED;
      }
      triggerOpen() {
        this.readyState = StubWebSocket.OPEN;
        this.onopen?.();
      }
      emitFrame(type: string, payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(createWSFrame(type as never, payload)) });
      }
    }
    vi.stubGlobal('WebSocket', StubWebSocket);

    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true,
      authenticated: true,
      cfAccessEnabled: false,
      csrfToken: 'csrf-test',
      user: USER,
    });
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] as ExternalSessionItem[] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [TASK_RUNNING] });
    vi.spyOn(tasksApi, 'detail').mockResolvedValue(makeDetail([], 0));

    const q1 = makeUserQueueItem({ id: 'q_rb_1', position: 1, prompt: '原始排队项一' });
    const q2 = makeUserQueueItem({ id: 'q_rb_2', position: 2, prompt: '原始排队项二' });
    const q3 = makeUserQueueItem({ id: 'q_rb_3', position: 2, prompt: '重连恢复的新排队项' });
    const q1Edited = { ...q1, prompt: '编辑后的排队项一' };
    const q2First = { ...q2, position: 1 };
    const q1EditedSecond = { ...q1Edited, position: 2 };

    let failUpdate = true;
    const updateSpy = vi.spyOn(tasksApi, 'updateQueueItem').mockImplementation(async () => {
      if (failUpdate) throw new Error('更新排队项网络失败');
      return { items: [q1Edited, q2], queueRevision: 11 } as never;
    });
    let failReorder = true;
    const reorderSpy = vi.spyOn(tasksApi, 'reorderQueue').mockImplementation(async () => {
      if (failReorder) throw new Error('重排队列网络失败');
      return { items: [q2First, q1EditedSecond], queueRevision: 12 } as never;
    });
    let failDelete = true;
    const deleteSpy = vi.spyOn(tasksApi, 'deleteQueueItem').mockImplementation(async () => {
      if (failDelete) throw new Error('删除排队项网络失败');
      return { items: [q2First], queueRevision: 13 } as never;
    });

    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(wsInstances.length).toBe(1);
    await act(async () => {
      wsInstances[0]!.triggerOpen();
      await Promise.resolve();
    });

    // Authoritative WS snapshot rev 10 becomes the baseline queue
    await act(async () => {
      wsInstances[0]!.emitFrame('thread.queue.updated', {
        taskId: TASK_RUNNING.id,
        revision: 10,
        paused: false,
        items: [q1, q2],
      });
      await Promise.resolve();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);

    // Type an existing unsent draft so we can verify draft protection through failed edit/retry
    const ta = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(ta, '原有未发送草稿');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 1. Pull q1 into Composer, edit & save -> RPC fails -> optimistic edit rolls back to original queue item
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="编辑第 1 条排队指令"]')!.click();
    });
    expect(ta.value).toBe('原始排队项一');
    expect(container.querySelector('.v3-composer-queue-edit-bar')?.textContent).toContain('原草稿已暂存');
    act(() => {
      setter.call(ta, '编辑后的排队项一');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="保存排队指令修改"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledWith(TASK_RUNNING.id, q1.id, {
      prompt: '编辑后的排队项一',
      chips: [],
      expectedContent: { prompt: q1.prompt, chips: [] },
    });
    expect(container.querySelector('.cc-composer-feedback-strip.is-error')?.textContent).toContain(
      '更新排队项网络失败',
    );
    expect(container.querySelector('.v3-composer-queue-edit-bar')).not.toBeNull();
    const retrySaveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="保存排队指令修改"]')!;
    expect(retrySaveBtn.disabled).toBe(false);
    expect(retrySaveBtn.getAttribute('aria-busy')).toBeNull();
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('原始排队项一');
    expect(container.querySelector('.v3-queue-tray')?.textContent).not.toContain('编辑后的排队项一');

    // One-click retry saves edit at rev 11, exits edit mode and restores prior draft
    failUpdate = false;
    await act(async () => {
      retrySaveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.v3-composer-queue-edit-bar')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value).toBe(
      '原有未发送草稿',
    );
    expect(container.querySelector('.cc-composer-feedback-strip.is-error')).toBeNull();
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('编辑后的排队项一');

    // 2. Drag-reorder failure rolls back order to rev 11; retry commits [q2, q1Edited] at rev 12
    const dragRow = async (fromIdx: number, toIdx: number) => {
      const rows = container.querySelectorAll<HTMLDivElement>('.v3-queue-row');
      const dataTransfer = {
        effectAllowed: 'move',
        dropEffect: 'move',
        setData: vi.fn(),
        getData: vi.fn(() => rows[fromIdx]!.getAttribute('data-queue-id')),
      };
      await act(async () => {
        const startEvt = new Event('dragstart', { bubbles: true });
        Object.defineProperty(startEvt, 'dataTransfer', { value: dataTransfer });
        rows[fromIdx]!.dispatchEvent(startEvt);
        const overEvt = new Event('dragover', { bubbles: true, cancelable: true });
        Object.defineProperty(overEvt, 'dataTransfer', { value: dataTransfer });
        rows[toIdx]!.dispatchEvent(overEvt);
        const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(dropEvt, 'dataTransfer', { value: dataTransfer });
        rows[toIdx]!.dispatchEvent(dropEvt);
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await dragRow(0, 1);
    expect(reorderSpy).toHaveBeenCalledWith(TASK_RUNNING.id, [q2.id, q1.id], 11);
    expect(container.querySelector('.cc-composer-feedback-strip.is-error')?.textContent).toContain(
      '重排队列网络失败',
    );
    const rowsAfterFailedReorder = container.querySelectorAll<HTMLDivElement>('.v3-queue-row');
    expect(rowsAfterFailedReorder[0]?.getAttribute('data-queue-id')).toBe(q1.id);
    expect(rowsAfterFailedReorder[1]?.getAttribute('data-queue-id')).toBe(q2.id);

    failReorder = false;
    await dragRow(0, 1);
    expect(reorderSpy).toHaveBeenCalledTimes(2);
    const rowsAfterReorder = container.querySelectorAll<HTMLDivElement>('.v3-queue-row');
    expect(rowsAfterReorder[0]?.getAttribute('data-queue-id')).toBe(q2.id);
    expect(rowsAfterReorder[1]?.getAttribute('data-queue-id')).toBe(q1.id);

    // 3. Optimistic delete failure restores the removed row and clears undo strip; retry deletes at rev 13
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="移除第 2 条"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledWith(TASK_RUNNING.id, q1.id);
    expect(container.querySelector('.cc-composer-feedback-strip.is-error')?.textContent).toContain(
      '删除排队项网络失败',
    );
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
    expect(container.querySelector('.v3-queue-undo-btn')).toBeNull();

    failDelete = false;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="移除第 2 条"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(1);
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('原始排队项二');
    expect(container.querySelector('.v3-queue-tray')?.textContent).not.toContain('编辑后的排队项一');

    // 4. Retries preserved monotonic revision tracking: stale WS rev 12 ([q1]) is dropped, rev 14 converges
    await act(async () => {
      wsInstances[0]!.emitFrame('thread.queue.updated', {
        taskId: TASK_RUNNING.id,
        revision: 12,
        paused: false,
        items: [q1],
      });
      await Promise.resolve();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(1);
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('原始排队项二');
    await act(async () => {
      wsInstances[0]!.emitFrame('thread.queue.updated', {
        taskId: TASK_RUNNING.id,
        revision: 14,
        paused: false,
        items: [q2First, q3],
      });
      await Promise.resolve();
    });
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(2);
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain('重连恢复的新排队项');

    act(() => root.unmount());
  });
});
