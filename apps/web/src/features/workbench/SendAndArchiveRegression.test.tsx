// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { App } from '../../App';
import {
  ApiError,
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
} from '../../lib/api';
import { Composer } from './Composer';
import { ThreadSidebar } from './ThreadSidebar';
import { buildUnifiedSessions } from './sessionGrouping';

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

const NOW_ISO = '2026-12-19T00:00:00.000Z';

const USER: AuthUser = {
  id: 'u1',
  username: 'gordon',
  displayName: 'Gordon',
  preferences: {
    theme: 'dark',
    themePreset: 'monochrome',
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
  version: '0.4.18',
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

const TASK_A: TaskItem = {
  id: 't_alpha',
  projectId: 'prj_1',
  hostId: 'h_mac',
  title: 'Alpha 会话',
  description: 'first thread',
  mode: 'worktree',
  harness: 'codex',
  model: 'gpt-5.3-codex',
  effort: 'high',
  permissionLevel: 'auto_in_worktree',
  status: 'review',
  lifecycleState: 'active',
  baseBranch: 'main',
  branchName: 'agent/t-alpha',
  worktreePath: '/tmp/wt-alpha',
  queueOrder: 0,
  queuedOffline: false,
  createdAt: '2026-12-18T22:00:00.000Z',
  updatedAt: '2026-12-18T23:30:00.000Z',
};

const TASK_B: TaskItem = {
  id: 't_beta',
  projectId: 'prj_1',
  hostId: 'h_mac',
  title: 'Beta 活跃会话',
  description: 'second thread',
  mode: 'worktree',
  harness: 'codex',
  model: 'gpt-5.3-codex',
  effort: 'high',
  permissionLevel: 'auto_in_worktree',
  status: 'completed',
  lifecycleState: 'active',
  baseBranch: 'main',
  branchName: 'agent/t-beta',
  worktreePath: '/tmp/wt-beta',
  queueOrder: 1,
  queuedOffline: false,
  createdAt: '2026-12-18T21:00:00.000Z',
  updatedAt: '2026-12-18T22:30:00.000Z',
};

const RESIDENT: TaskItem = {
  ...TASK_A,
  isResident: true,
  source: 'resident_evolution',
  pinnedAt: NOW_ISO,
  pinOrder: -1,
};

function clickButton(selector: string, label?: string) {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(
    (el) => !label || el.textContent?.includes(label),
  );
  expect(button).toBeDefined();
  return act(async () => button!.click());
}

describe('Send button feedback & Archive session regressions', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    container.remove();
    document.body.innerHTML = '';
  });

  it('Bug 1a: Send button does not block touch pointerdown blur/IME commit and submits live textarea DOM value with immediate busy spinner feedback', async () => {
    mockViewport(390, true);
    let resolveSubmit: (() => void) | null = null;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveSubmit = res;
        }),
    );
    const onChangePrompt = vi.fn();
    const onNotice = vi.fn();

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:t_alpha"
          activeTask={TASK_A}
          activeTaskPriorHarnesses={['codex']}
          activeHost={HOST}
          activeProjectId={PROJECT.id}
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5.3-codex"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt=""
          onChangePrompt={onChangePrompt}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={async () => {}}
          onPromoteQueueItem={async () => {}}
          onResumeQueue={async () => {}}
          workspaceFiles={[]}
          recentTasks={[TASK_A]}
          busy={false}
          canCreateNew={true}
          onSubmit={onSubmit}
          onImmediateSwitchHarness={async () => {}}
          onInterrupt={async () => {}}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={onNotice}
        />,
      );
    });

    const textarea = container.querySelector('textarea.cc-composer-input') as HTMLTextAreaElement;
    const sendBtn = container.querySelector('button.v5-composer-icon-cta.primary.round') as HTMLButtonElement;
    expect(textarea).toBeTruthy();
    expect(sendBtn).toBeTruthy();

    // Simulate mobile IME preedit text present in live DOM textarea before React prompt prop flushes
    textarea.value = '修复移动端发送无反应';

    const touchDown = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    await act(async () => {
      sendBtn.dispatchEvent(touchDown);
    });
    // Touch pointerdown MUST NOT call preventDefault(), otherwise mobile IME composition cannot commit on blur
    expect(touchDown.defaultPrevented).toBe(false);

    await act(async () => {
      sendBtn.click();
    });

    // Live textarea value must be synced & submitted with immediate aria-busy / spinner feedback
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(sendBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveSubmit?.();
    });
    root.unmount();
  });

  it('Bug 1b: Clicking Send with empty input surfaces immediate composer notice and renders docked feedback strip', async () => {
    mockViewport(1280, false);
    const onSubmit = vi.fn(async () => {});
    const onNotice = vi.fn();

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:t_alpha"
          activeTask={TASK_A}
          activeTaskPriorHarnesses={['codex']}
          activeHost={HOST}
          activeProjectId={PROJECT.id}
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5.3-codex"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt="   "
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={async () => {}}
          onPromoteQueueItem={async () => {}}
          onResumeQueue={async () => {}}
          workspaceFiles={[]}
          recentTasks={[TASK_A]}
          busy={false}
          canCreateNew={true}
          onSubmit={onSubmit}
          onImmediateSwitchHarness={async () => {}}
          onInterrupt={async () => {}}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={onNotice}
          feedbackNotice="请先输入消息、添加 @ 引用或粘贴附件后再发送"
        />,
      );
    });

    const sendBtn = container.querySelector('button.v5-composer-icon-cta.primary.round') as HTMLButtonElement;
    expect(sendBtn.classList.contains('is-empty')).toBe(true);

    await act(async () => {
      sendBtn.click();
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith('请先输入消息、添加 @ 引用或粘贴附件后再发送');
    const strip = container.querySelector('.cc-composer-feedback-strip');
    expect(strip?.textContent).toContain('请先输入消息、添加 @ 引用或粘贴附件后再发送');

    root.unmount();
  });

  it('Bug 2a: Archiving a session in Project sidebar mode hides it from active project rows instead of leaving it unchanged', async () => {
    mockViewport(1280, false);
    localStorage.setItem('cc_sidebar_mode_v1', 'project');

    const settledSessions = buildUnifiedSessions(
      [{ ...TASK_A, lifecycleState: 'settled' }, TASK_B],
      [],
      [PROJECT],
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={settledSessions}
          selection={{ kind: 'task', id: 't_beta' }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });

    const visibleRowTitles = Array.from(container.querySelectorAll('.v3-thread-row .v3-thread-title')).map(
      (el) => el.textContent?.trim(),
    );
    expect(visibleRowTitles).toContain('Beta 活跃会话');
    expect(visibleRowTitles).not.toContain('Alpha 会话');

    root.unmount();
  });

  async function mountWorkspace(firstTask = TASK_A) {
    let socket: StubWebSocket;
    class StubWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        socket = this;
      }
      send() {}
      close() {}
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
    const listSpy = vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [firstTask, TASK_B] });
    vi.spyOn(tasksApi, 'detail').mockImplementation(async (id: string): Promise<TaskDetailResponse> => {
      const task = id === 't_beta' ? TASK_B : firstTask;
      return {
        task,
        sessions: [],
        events: [],
        approvals: [],
        artifacts: [],
        comments: [],
        switches: [],
        queueItems: [],
        checkpoints: [],
      };
    });
    const updateLifecycleSpy = vi
      .spyOn(tasksApi, 'updateLifecycle')
      .mockImplementation(async (id, patch) => ({
        ...(id === 't_beta' ? TASK_B : firstTask),
        ...(patch.lifecycleState ? { lifecycleState: patch.lifecycleState } : {}),
        ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? NOW_ISO : null } : {}),
      }));

    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });
    return {
      root,
      updateLifecycleSpy,
      listSpy,
      emitUpdate: (payload: Partial<TaskItem>) => socket.onmessage?.({
        data: JSON.stringify({ type: 'task.updated', payload: { taskId: firstTask.id, ...payload } }),
      }),
    };
  }

  it('Bug 2b: Archiving the currently open session switches away from it and is not overwritten by stale list refresh', async () => {
    mockViewport(390, true);
    const { root, updateLifecycleSpy } = await mountWorkspace();
    // Flush initial workspace load
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Initially Alpha 会话 is the active open session
    expect(container.textContent).toContain('Alpha 会话');

    // Open mobile session control sheet via mobile title trigger and tap "归档"
    const titleTrigger = container.querySelector('button.v5-mob-title-trigger') as HTMLButtonElement;
    expect(titleTrigger).toBeTruthy();
    await act(async () => {
      titleTrigger.click();
    });

    const archiveTile = Array.from(document.body.querySelectorAll('button.v5-cc-tile')).find((b) =>
      b.textContent?.includes('归档'),
    ) as HTMLButtonElement | undefined;
    expect(archiveTile).toBeTruthy();

    await act(async () => {
      archiveTile!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(updateLifecycleSpy).toHaveBeenCalledWith('t_alpha', { lifecycleState: 'settled' });
    // Active open session in Workbench must immediately transition away from archived Alpha 会话 to Beta 活跃会话!
    const headerText = container.querySelector('.cc-session-bar')?.textContent ?? '';
    expect(headerText).toContain('Beta 活跃会话');
    expect(headerText).not.toContain('Alpha 会话');

    // Tapping Undo ("撤销") restores Alpha 会话 to active and navigates back to it
    const undoBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('撤销'),
    ) as HTMLButtonElement | undefined;
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    const restoredHeaderText = container.querySelector('.cc-session-bar')?.textContent ?? '';
    expect(restoredHeaderText).toContain('Alpha 会话');

    root.unmount();
  });

  it('guards resident row actions, context menus and both drop targets, excluding residents from cleanup', async () => {
    mockViewport(1280, false);
    const onTogglePin = vi.fn();
    const onToggleSettle = vi.fn();
    const onBatchSettleCompleted = vi.fn();
    const root = createRoot(container);
    const render = (task: TaskItem, second: TaskItem = { ...TASK_B, status: 'queued' }) => act(async () => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={buildUnifiedSessions([task, second], [], [PROJECT])}
          selection={{ kind: 'task', id: task.id }}
          onSelectSession={vi.fn()}
          onTogglePin={onTogglePin}
          onToggleSettle={onToggleSettle}
          onBatchSettleCompleted={onBatchSettleCompleted}
        />,
      );
    });
    await render(RESIDENT);
    const row = container.querySelector<HTMLElement>('.sec-pinned .v3-thread-row')!;
    const actions = row.querySelectorAll<HTMLButtonElement>('.v3-thread-action-btn:disabled');
    expect(actions).toHaveLength(2);
    for (const button of actions) {
      expect(button.title).toContain('常驻自进化');
      button.click();
    }
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    expect(document.querySelectorAll('.v3-thread-ctx-menu button:disabled')).toHaveLength(2);
    expect(document.querySelector('.v3-thread-ctx-menu')?.textContent).toContain('不能归档或取消置顶');
    const drag = (target: Element, type: string) => act(async () => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData: vi.fn(), getData: () => 'task:t_alpha', types: ['application/x-cc-thread-key'] },
      });
      target.dispatchEvent(event);
    });
    await drag(row, 'dragstart');
    const shelf = container.querySelector('.v3-rail-dropzone[aria-disabled="true"]')!;
    expect(shelf.textContent).toContain('不能归档');
    await drag(shelf, 'drop');
    await drag(row, 'dragstart');
    await drag(container.querySelector('.sec-active .v3-rail-section-bar')!, 'drop');
    expect(container.textContent).toContain('不能归档或取消置顶');
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onToggleSettle).not.toHaveBeenCalled();
    await render({ ...RESIDENT, pinnedAt: null, status: 'completed' });
    expect(container.querySelector('.v3-rail-batch-btn')).toBeNull();
    expect(container.querySelector('.sec-active [aria-label="置顶会话"]:enabled')).toBeTruthy();
    // Mixed active section: only the non-resident completed session counts toward cleanup
    await render({ ...RESIDENT, pinnedAt: null, pinOrder: null, status: 'completed' }, TASK_B);
    const batchBtn = container.querySelector<HTMLButtonElement>('.v3-rail-batch-btn')!;
    expect(batchBtn.title).toContain('将 1 条已完成会话一键结案');
    await act(async () => batchBtn.click());
    expect(onBatchSettleCompleted).toHaveBeenCalledWith([
      expect.objectContaining({ key: 'task:t_beta' }),
    ]);
    expect(onBatchSettleCompleted.mock.calls[0]![0]).toHaveLength(1);
    await act(async () => root.unmount());
  });

  it.each([320, 375])('keeps the resident protection visible on both mobile sheets at %ipx', async (width) => {
    mockViewport(width, true);
    const { root, updateLifecycleSpy } = await mountWorkspace(RESIDENT);
    expect(container.querySelector('.v5-topbar-settle-btn')).toBeNull();
    await clickButton('.v5-mob-title-trigger');
    expect(document.querySelectorAll('.v5-cc-tile:disabled[title]')).toHaveLength(2);
    expect(document.querySelector('.v5-mobile-control-sheet')?.textContent).toContain('不能归档或取消置顶');
    await clickButton('.v5-mobile-control-sheet .v3-modal-close-btn');
    await clickButton('.v3-thread-touch-more-btn');
    expect(document.querySelectorAll('.v3-thread-action-sheet-row:disabled')).toHaveLength(2);
    expect(document.querySelector('.v3-thread-action-sheet')?.textContent).toContain('不能归档或取消置顶');
    expect(updateLifecycleSpy).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('cancels the optimistic switch and suppresses success when the receipt protects the task', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace();
    updateLifecycleSpy.mockResolvedValueOnce({ ...RESIDENT, title: '受保护的会话' });
    await clickButton('.v5-topbar-settle-btn');
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('受保护的会话');
    expect(container.querySelector('.v5-topbar-settle-btn')).toBeNull();
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('受保护的会话');
    expect(document.body.textContent).not.toContain('已归档「');
    await clickButton('.v3-session-more-btn');
    expect(container.querySelectorAll('.v3-session-more-menu button:disabled[title]')).toHaveLength(2);
    expect(container.querySelector('.v3-session-more-menu')?.textContent).toContain('不能归档或取消置顶');
    await act(async () => root.unmount());
  });

  it('updates open menus from lifecycle-only WS frames, including explicit null pin values', async () => {
    mockViewport(1280, false);
    const { root, emitUpdate } = await mountWorkspace({ ...TASK_A, pinnedAt: NOW_ISO });
    await clickButton('.v3-session-more-btn');
    await act(async () => emitUpdate({ pinnedAt: null, pinOrder: null, lifecycleState: 'settled' }));
    expect(container.querySelector('.v3-session-more-menu')?.textContent).toContain('置顶会话');
    expect(container.querySelector('.v3-session-more-menu')?.textContent).toContain('恢复到活跃');
    await act(async () => emitUpdate({ pinnedAt: NOW_ISO, lifecycleState: 'active', isResident: true }));
    expect(container.querySelectorAll('.v3-session-more-menu button:disabled[title]')).toHaveLength(2);
    await act(async () => root.unmount());
  });

  it('restores the selected session after a 5xx and retries the original archive command', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace();
    updateLifecycleSpy.mockRejectedValueOnce(new ApiError(503, '服务暂时不可用'));
    await clickButton('.v5-topbar-settle-btn');
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('Alpha 会话');
    expect(container.querySelector('.sec-active .v3-thread-title')?.textContent).toContain('Alpha 会话');
    expect(document.querySelector('.v3-toast')?.textContent).toContain('服务暂时不可用');
    expect(document.body.textContent).not.toContain('已归档「');
    await clickButton('.v3-toast button', '重试');
    expect(updateLifecycleSpy.mock.calls.filter(([, patch]) => patch.lifecycleState === 'settled')).toHaveLength(2);
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('Beta 活跃会话');
    expect(document.body.textContent).toContain('已归档「Alpha 会话」');
    await act(async () => root.unmount());
  });

  it('rolls back the original pin order, retries unpin and applies the server receipt', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace({ ...TASK_A, pinnedAt: NOW_ISO, pinOrder: -1 });
    updateLifecycleSpy.mockRejectedValueOnce(new ApiError(500, '服务故障'));
    await clickButton('.sec-pinned [aria-label="取消置顶"]');
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('Alpha 会话');
    expect(document.body.textContent).not.toContain('已取消置顶「');
    updateLifecycleSpy.mockResolvedValueOnce({ ...TASK_A, title: '服务端标题', pinnedAt: null, pinOrder: null });
    await clickButton('.v3-toast button', '重试');
    expect(updateLifecycleSpy).toHaveBeenLastCalledWith('t_alpha', { pinned: false });
    expect(container.querySelector('.sec-pinned')).toBeNull();
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('服务端标题');
    expect(document.body.textContent).toContain('已取消置顶「服务端标题」');
    await act(async () => root.unmount());
  });

  it('blocks unpinning a resident through the success-undo closure with the shared guard notice', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace({ ...RESIDENT, pinnedAt: null, pinOrder: null });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const pinButton = container.querySelector<HTMLButtonElement>('.sec-active [aria-label="置顶会话"]');
    expect(pinButton).toBeTruthy();
    expect(pinButton!.disabled).toBe(false);
    await clickButton('.sec-active [aria-label="置顶会话"]');
    expect(updateLifecycleSpy).toHaveBeenCalledWith('t_alpha', { pinned: true });
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('Alpha 会话');
    await clickButton('.v3-toast button', '撤销');
    expect(updateLifecycleSpy.mock.calls.filter(([, patch]) => patch.pinned === false)).toHaveLength(0);
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('Alpha 会话');
    expect(document.querySelector('.v3-toast')?.textContent).toContain('常驻自进化');
    await act(async () => root.unmount());
  });

  it('rolls back an optimistic pin after a 5xx and retries with the server receipt', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    updateLifecycleSpy.mockRejectedValueOnce(new ApiError(502, '网关错误'));
    await clickButton('.sec-active [aria-label="置顶会话"]');
    expect(container.querySelector('.sec-pinned')).toBeNull();
    expect(container.querySelector('.sec-active .v3-thread-title')?.textContent).toBe('Alpha 会话');
    expect(document.querySelector('.v3-toast')?.textContent).toContain('网关错误');
    expect(document.body.textContent).not.toContain('已置顶「');
    updateLifecycleSpy.mockResolvedValueOnce({
      ...TASK_A,
      title: '置顶回执标题',
      pinnedAt: NOW_ISO,
      pinOrder: 0,
    });
    await clickButton('.v3-toast button', '重试');
    expect(updateLifecycleSpy).toHaveBeenLastCalledWith('t_alpha', { pinned: true });
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('置顶回执标题');
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('置顶回执标题');
    expect(document.body.textContent).toContain('已置顶「置顶回执标题」');
    await act(async () => root.unmount());
  });

  it('keeps a task pinned and warns without success when the unpin receipt refuses the change', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace({ ...TASK_A, pinnedAt: NOW_ISO, pinOrder: -1 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    updateLifecycleSpy.mockResolvedValueOnce({ ...RESIDENT, title: '仍在置顶' });
    await clickButton('.sec-pinned [aria-label="取消置顶"]');
    expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe('仍在置顶');
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('仍在置顶');
    expect(document.querySelector('.v3-toast')?.textContent).toContain('常驻自进化');
    expect(document.body.textContent).not.toContain('已取消置顶「');
    await act(async () => root.unmount());
  });

  it('keeps an authoritative archive receipt when an earlier list refresh resolves late', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy, listSpy, emitUpdate } = await mountWorkspace();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('Alpha 会话');
    let resolveStale: (res: { items: TaskItem[] }) => void = () => {};
    const staleList = new Promise<{ items: TaskItem[] }>((resolve) => {
      resolveStale = resolve;
    });
    listSpy.mockReturnValueOnce(staleList);
    await act(async () => emitUpdate({ status: 'review' }));
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await clickButton('.v5-topbar-settle-btn');
    expect(updateLifecycleSpy).toHaveBeenCalledWith('t_alpha', { lifecycleState: 'settled' });
    expect(container.querySelector('.sec-settled')).toBeTruthy();
    const activeAfterArchive = Array.from(container.querySelectorAll('.sec-active .v3-thread-title')).map(
      (el) => el.textContent?.trim(),
    );
    expect(activeAfterArchive).toEqual(['Beta 活跃会话']);
    await act(async () => {
      resolveStale({ items: [TASK_A, TASK_B] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain('Beta 活跃会话');
    const activeTitles = Array.from(container.querySelectorAll('.sec-active .v3-thread-title')).map(
      (el) => el.textContent?.trim(),
    );
    expect(activeTitles).toEqual(['Beta 活跃会话']);
    expect(container.querySelector('.sec-settled')).toBeTruthy();
    await act(async () => root.unmount());
  });
});
