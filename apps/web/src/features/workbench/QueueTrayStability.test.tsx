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
import { QueueTray } from './composer/QueueTray';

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

function makeDetail(queueItems: ThreadQueueItem[] = []): TaskDetailResponse {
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
    checkpoints: [],
  };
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

    const qUser = makeUserQueueItem();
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

    const deleteSpy = vi.spyOn(tasksApi, 'deleteQueueItem').mockResolvedValue({ items: [] });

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

    // 1-click Undo re-enqueues the removed item cleanly
    const sendSpy = vi.spyOn(tasksApi, 'sendMessage').mockResolvedValue({
      queued: true,
      items: [qUser],
    } as never);
    const undoBtn = container.querySelector<HTMLButtonElement>('.v3-queue-undo-btn');
    expect(undoBtn).not.toBeNull();
    await act(async () => {
      undoBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendSpy).toHaveBeenCalledWith(
      TASK_RUNNING.id,
      qUser.prompt,
      undefined,
      expect.objectContaining({ dispatchMode: 'queue' }),
    );
    expect(container.querySelector('.v3-queue-tray')?.textContent).toContain(qUser.prompt);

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
          prompt=""
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[qSys]}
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
    expect(container.querySelector('.v3-queue-tray')).toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input');
    expect(textarea).not.toBeNull();
    act(() => {
      textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
    });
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
    expect(container.querySelector('.v3-queue-title')?.textContent).toContain('待发队列 · 1 条');
    expect(container.querySelectorAll('.v3-queue-row')).toHaveLength(1);
    expect(container.textContent).toContain(qUser.prompt);
    expect(container.textContent).not.toContain('[SUBTASK_EVENT]');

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

  it('docks QueueTray inside .cc-composer-pod, keeps metadata operable while busy=true, pulls edits into main Composer preserving prior draft, and supports drag reorder', async () => {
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

    // 1. QueueTray is docked directly inside .cc-composer-pod
    const dockedTray = container.querySelector('.cc-composer-pod > .v3-queue-tray');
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
    expect(container.querySelector('.v3-composer-queue-edit-bar')?.textContent).toContain('正在编辑排队消息 #1');
    expect(container.querySelector('.v3-composer-queue-edit-bar')?.textContent).toContain('原草稿已暂存保护');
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
    expect(onUpdateQueueItem).toHaveBeenCalledWith(q1.id, '修改后的排队指令', []);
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
    const onSubmit = vi.fn(async () => true);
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
    expect(onPromoteQueueItem).toHaveBeenCalledWith(q1.id);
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

    renderWith({
      task: { ...TASK_RUNNING, status: 'completed' },
      queueItems: [q1],
    });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="立即发送第 1 条"]')?.textContent).toContain(
      '发送',
    );

    act(() => root.unmount());
  });
});
