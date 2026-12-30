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
  type ExternalSessionPreviewResponse,
  type HostItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type TaskPlanResponse,
} from '../../lib/api';
import { Composer } from './Composer';
import {
  loadThreadAttachments,
  loadThreadTextAndChips,
  saveThreadAttachmentsDebounced,
  saveThreadAttachmentsImmediate,
  saveThreadTextAndChips,
} from './composer/composerDraftStore';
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
    const sendBtn = container.querySelector('button.v5-composer-icon-cta.primary.v5-composer-labeled-cta') as HTMLButtonElement;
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

    const sendBtn = container.querySelector('button.v5-composer-icon-cta.primary.v5-composer-labeled-cta') as HTMLButtonElement;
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

  function stubBaseWorkspaceApis() {
    let socket!: { onmessage: ((e: { data: string }) => void) | null };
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
    return () => socket;
  }

  function mockWorkspace() {
    mockViewport(390, true);
    stubBaseWorkspaceApis();
  }

  async function mountWorkspace(firstTask = TASK_A) {
    const getSocket = stubBaseWorkspaceApis();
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
      emitUpdate: (payload: Partial<TaskItem> & { taskId?: string; planStatus?: string }) => getSocket().onmessage?.({
        data: JSON.stringify({ type: 'task.updated', payload: { taskId: firstTask.id, ...payload } }),
      }),
      emitFrame: (type: string, payload: Record<string, unknown>) => getSocket().onmessage?.({
        data: JSON.stringify({ type, payload }),
      }),
    };
  }

  it.each(['refresh-first', 'older-first'] as const)('merges disjoint external tail and concurrent history: %s', async order => {
    mockWorkspace();
    mockViewport(1280, false);
    const item: ExternalSessionItem = {
      id: 'external-' + order, externalId: 'native', hostId: HOST.id, harness: 'codex',
      title: '外部回放', cwd: PROJECT.repoPath, activeWriting: false, updatedAt: NOW_ISO, syncedAt: NOW_ISO,
    };
    const page = (start: number, end: number, nextCursor: string | null): ExternalSessionPreviewResponse => ({
      item, projectId: PROJECT.id, online: true, hasMore: !!nextCursor, nextCursor,
      messages: Array.from({ length: end - start }, (_, index) => ({
        id: 'm' + (start + index), text: '第' + (start + index) + '条', role: 'assistant',
      })),
    });
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [item] });
    let refresh!: () => void;
    let older!: () => void;
    const preview = vi.spyOn(externalApi, 'preview').mockImplementation(async (_, opts) => {
      if (opts?.before === 'older') return new Promise(resolve => { older = () => resolve(page(0, 4, null)); });
      if (opts?.before === 'bridge') return page(5, 86, 'older');
      if (preview.mock.calls.length === 1) return page(3, 9, 'older');
      return new Promise(resolve => { refresh = () => resolve(page(85, 165, 'bridge')); });
    });
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    const click = async (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
    await click('.v3-history-btn');
    await click('button[aria-label="刷新外部会话"]');
    if (order === 'refresh-first') {
      await act(async () => refresh());
      await act(async () => older());
    } else {
      await act(async () => older());
      await act(async () => refresh());
    }
    const ids = () => Array.from(container.querySelectorAll<HTMLElement>('[data-block-id^="hist-m-"]')).map(el => el.dataset.blockId);
    expect(ids()).toContain('hist-m-m0');
    expect(ids()).toContain('hist-m-m5');
    expect(ids()).toContain('hist-m-m164');
    expect(ids()).toHaveLength(89);
    expect(new Set(ids()).size).toBe(89);
    expect(container.querySelector('.cc-history-divider')?.textContent).toContain('缺页');
    await click('.cc-history-divider .v3-history-btn');
    expect(ids()).toEqual(Array.from({length: 165}, (_, i) => 'hist-m-m' + i));
    expect(container.querySelector('.cc-history-divider')).toBeNull();
    expect(preview.mock.calls.map(call => call[1]?.before)).toEqual([undefined, 'older', undefined, 'bridge']);
    act(() => root.unmount());
  });

  it('keeps the external draft until a conflicting takeover is explicitly confirmed', async () => {
    mockWorkspace();
    const item: ExternalSessionItem = {
      id: 'ext-a', externalId: 'local-a', hostId: HOST.id, harness: 'codex', title: '本地历史',
      cwd: PROJECT.repoPath, activeWriting: false, updatedAt: NOW_ISO, syncedAt: NOW_ISO,
    };
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [item] });
    vi.spyOn(externalApi, 'preview').mockResolvedValue({ item, projectId: PROJECT.id, online: true, messages: [] });
    const takeover = vi.spyOn(externalApi, 'takeover').mockRejectedValue(new ApiError(409, '桌面写入中'));
    const draftKey = 'ext:' + item.id;
    saveThreadTextAndChips(draftKey, '续聊草稿', []);
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    const input = container.querySelector<HTMLTextAreaElement>('.cc-composer-input')!;
    expect(input.value).toBe('续聊草稿');
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('强制原地续聊');
    expect(input.value).toBe('续聊草稿');
    expect(loadThreadTextAndChips(draftKey).prompt).toBe('续聊草稿');
    const cancel = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === '取消')!;
    act(() => cancel.click());
    expect(input.value).toBe('续聊草稿');
    act(() => root.unmount());
  });

  it.each(['append', 'replace', 'fail'] as const)('isolates a late forced takeover receipt from newer attachments: %s', async (scenario) => {
    mockWorkspace();
    const a: ExternalSessionItem = {
      id: 'draft-' + scenario, externalId: 'local-a', hostId: HOST.id, harness: 'codex', title: '本地 A',
      cwd: PROJECT.repoPath, activeWriting: false, updatedAt: NOW_ISO, syncedAt: NOW_ISO,
    };
    const b = { ...a, id: 'other-' + scenario, externalId: 'local-b', title: '本地 B' };
    const keyA = 'ext:' + a.id;
    const keyB = 'ext:' + b.id;
    const oldFile = { id: 'old', name: 'old.txt', mimeType: 'text/plain', size: 1, dataBase64: 'QQ==' };
    const newFile = scenario === 'replace'
      ? { ...oldFile, dataBase64: 'Qg==' }
      : { ...oldFile, id: 'new', name: 'new.txt', dataBase64: 'Qg==' };
    const otherFile = { ...oldFile, id: 'other', name: 'other.txt' };
    saveThreadTextAndChips(keyA, '提交 A', []);
    saveThreadAttachmentsImmediate(keyA, [oldFile]);
    saveThreadTextAndChips(keyB, '保留 B', []);
    saveThreadAttachmentsImmediate(keyB, [otherFile]);
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(tasksApi, 'detail').mockResolvedValue({
      task: TASK_A, sessions: [], events: [], approvals: [], comments: [], artifacts: [], switches: [],
    });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [a, b] });
    vi.spyOn(externalApi, 'preview').mockImplementation(async id => ({
      item: id === a.id ? a : b, projectId: PROJECT.id, online: true, messages: [],
    }));
    let complete!: () => void;
    const takeover = vi.spyOn(externalApi, 'takeover')
      .mockRejectedValueOnce(new ApiError(409, '桌面写入中'))
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        complete = () => scenario === 'fail'
          ? reject(new ApiError(503, '宿主机离线'))
          : resolve({ ok: true, taskId: TASK_A.id, sessionId: 's1', harness: 'codex', externalThreadId: a.externalId });
      }));
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    const click = async (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
    await click('button[aria-label="发送"]');
    await act(async () => Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === '强制原地续聊')!.click());
    expect(takeover).toHaveBeenCalledTimes(2);
    expect(takeover.mock.calls[1][1]?.attachments?.map(file => file.name)).toEqual(['old.txt']);
    await click('.v5-mobile-menu-btn');
    await click('.v3-thread-row[aria-label*="本地 B"]');
    expect(container.querySelector<HTMLTextAreaElement>('.cc-composer-input')?.value).toBe('保留 B');
    saveThreadAttachmentsDebounced(keyA, scenario === 'append' ? [oldFile, newFile] : [newFile]);
    await act(async () => complete());
    expect(await loadThreadAttachments(keyA)).toEqual([newFile]);
    expect(loadThreadTextAndChips(keyA).prompt).toBe(scenario === 'fail' ? '提交 A' : '');
    expect(await loadThreadAttachments(keyB)).toEqual([otherFile]);
    expect(loadThreadTextAndChips(keyB).prompt).toBe('保留 B');
    expect(container.querySelector<HTMLTextAreaElement>('.cc-composer-input')?.value).toBe('保留 B');
    await click('.v5-mobile-menu-btn');
    await click('.v3-thread-row[aria-label*="本地 A"]');
    expect(container.querySelector<HTMLTextAreaElement>('.cc-composer-input')?.value).toBe(scenario === 'fail' ? '提交 A' : '');
    expect(container.textContent).toContain(newFile.name);
    act(() => root.unmount());
  });

  it('keeps an unconfirmed message snapshot and preserves an attachment changed while away', async () => {
    mockWorkspace();
    const first = { ...TASK_A, id: 'draft-send', status: 'completed' as const };
    const other = { ...TASK_B, id: 'other-send' };
    const keyA = 'task:' + first.id;
    const keyB = 'task:' + other.id;
    const original = { id: 'first', name: 'first.txt', mimeType: 'text/plain', size: 1, dataBase64: 'QQ==' };
    const replacement = { ...original, id: 'later', name: 'later.txt', dataBase64: 'Qg==' };
    saveThreadTextAndChips(keyA, '提交前的指令', []);
    saveThreadAttachmentsImmediate(keyA, [original]);
    saveThreadTextAndChips(keyB, '另一条草稿', []);
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [first, other] });
    vi.spyOn(tasksApi, 'detail').mockImplementation(async id => ({
      task: id === first.id ? first : other,
      sessions: [], events: [], approvals: [], comments: [], artifacts: [], switches: [],
    }));
    vi.spyOn(tasksApi, 'updateLifecycle').mockResolvedValue(other);
    let rejectSend!: () => void;
    const send = vi.spyOn(tasksApi, 'sendMessage').mockImplementation(() => new Promise((_, reject) => {
      rejectSend = () => reject(new ApiError(503, '宿主机离线'));
    }));
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    const click = async (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
    await click('button[aria-label="发送"]');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await loadThreadAttachments(keyA)).toEqual([original]);
    await click('.v5-mobile-menu-btn');
    await click('.v3-thread-row[aria-label*="Beta 活跃会话"]');
    saveThreadAttachmentsDebounced(keyA, [replacement]);
    await act(async () => rejectSend());
    expect(await loadThreadAttachments(keyA)).toEqual([replacement]);
    expect(loadThreadTextAndChips(keyA).prompt).toBe('提交前的指令');
    expect(loadThreadTextAndChips(keyB).prompt).toBe('另一条草稿');
    expect(container.querySelector<HTMLTextAreaElement>('.cc-composer-input')?.value).toBe('另一条草稿');
    await click('.v5-mobile-menu-btn');
    await click('.v3-thread-row[aria-label*="Alpha 会话"]');
    expect(container.textContent).toContain('later.txt');
    expect(container.querySelector<HTMLTextAreaElement>('.cc-composer-input')?.value).toBe('提交前的指令');
    act(() => root.unmount());
  });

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
    const sheet = document.body.querySelector('.v5-sheet-title-col')!;
    expect(sheet.textContent?.match(/待审查/g)).toHaveLength(1);
    expect(sheet.textContent).toContain(TASK_A.branchName);
    expect(sheet.textContent).not.toContain('TPS');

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
    const card = row.parentElement!;
    await act(async () => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
    const actions = card.querySelectorAll<HTMLButtonElement>('.v3-thread-action-btn:disabled');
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
    expect(container.querySelector('.sec-active [aria-label^="置顶会话"]:enabled')).toBeTruthy();
    // Mixed active section: only the non-resident completed session counts toward cleanup
    await render({ ...RESIDENT, pinnedAt: null, pinOrder: null, status: 'completed' }, TASK_B);
    await clickButton('.cc-desktop-filter-toggle');
    const batchBtn = container.querySelector<HTMLButtonElement>('.v3-rail-batch-btn')!;
    expect(batchBtn.title).toContain('将 1 条已完成会话一键结案');
    await act(async () => batchBtn.click());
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
    await clickButton('.v3-thread-more-btn');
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
    await clickButton('.sec-pinned .v3-thread-more-btn');
    await clickButton('.sec-pinned [aria-label^="取消置顶"]');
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
    await clickButton('.sec-active .v3-thread-more-btn');
    const pinButton = container.querySelector<HTMLButtonElement>('.sec-active [aria-label^="置顶会话"]');
    expect(pinButton).toBeTruthy();
    expect(pinButton!.disabled).toBe(false);
    await clickButton('.sec-active [aria-label^="置顶会话"]');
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
    await clickButton('.sec-active .v3-thread-more-btn');
    await clickButton('.sec-active [aria-label^="置顶会话"]');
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
    await clickButton('.sec-pinned .v3-thread-more-btn');
    await clickButton('.sec-pinned [aria-label^="取消置顶"]');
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

  it('locks both row actions, waits 150ms, and holds the optimistic pin through stale WS and list snapshots', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy, listSpy, emitUpdate } = await mountWorkspace();
    let resolvePin!: (task: TaskItem) => void;
    let resolveList!: (snapshot: { items: TaskItem[] }) => void;
    updateLifecycleSpy.mockReturnValueOnce(new Promise((resolve) => { resolvePin = resolve; }));
    listSpy.mockReturnValueOnce(new Promise((resolve) => { resolveList = resolve; }));

    vi.useFakeTimers();
    try {
      await clickButton('.sec-active .v3-thread-more-btn');
      await clickButton('.sec-active [aria-label^="置顶会话"]');
      expect(container.querySelector('.sec-pinned [aria-label^="取消置顶"]:disabled')).toBeTruthy();
      expect(container.querySelector('.sec-pinned [aria-label^="结案"]:disabled')).toBeTruthy();
      await clickButton('.sec-pinned [aria-label^="结案"]');
      expect(updateLifecycleSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.cc-lifecycle-progress')).toBeNull();

      await act(async () => {
        emitUpdate({ pinnedAt: null, pinOrder: null });
        await vi.advanceTimersByTimeAsync(149);
      });
      expect(container.querySelector('.cc-lifecycle-progress')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.querySelector('.cc-lifecycle-progress')?.textContent).toContain('正在置顶');
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('.sec-pinned .v3-thread-title')?.textContent).toBe(TASK_A.title);

      await act(async () => {
        resolvePin({ ...TASK_A, pinnedAt: NOW_ISO, pinOrder: 0 });
      });
      await act(async () => resolveList({ items: [TASK_A, TASK_B] }));
      expect(container.querySelector('.sec-pinned [aria-label^="取消置顶"]:enabled')).toBeTruthy();
      expect(container.querySelector('.cc-lifecycle-progress')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it('waits for partial batch receipts, restores failed selection, and separates undo from retry', async () => {
    mockViewport(1280, false);
    const { root, updateLifecycleSpy } = await mountWorkspace();
    let rejectFirst!: (reason: Error) => void;
    updateLifecycleSpy.mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject; }));
    await clickButton('.cc-desktop-filter-toggle');
    expect(container.querySelector('.v3-rail-batch-btn')?.textContent).toContain('(2)');
    await clickButton('.v3-rail-batch-btn');
    await clickButton('.v3-rail-batch-btn');
    expect(document.body.textContent).not.toContain('已归档 1 个会话');

    await act(async () => rejectFirst(new ApiError(503, '暂时不可用')));
    expect(container.querySelector('.cc-session-bar')?.textContent).toContain(TASK_A.title);
    expect(container.querySelector('.sec-active .v3-thread-title')?.textContent).toBe(TASK_A.title);
    expect(document.body.textContent).toContain('已归档 1 个会话');
    expect(document.body.textContent).toContain('1 个会话归档失败');

    await clickButton('.v3-toast button', '撤销');
    expect(updateLifecycleSpy.mock.calls.filter(([, patch]) => patch.lifecycleState === 'active'))
      .toEqual([[TASK_B.id, { lifecycleState: 'active' }]]);
    await clickButton('.v3-toast button', '重试失败项');
    expect(updateLifecycleSpy.mock.calls.filter(([, patch]) => patch.lifecycleState === 'settled'))
      .toEqual([
        [TASK_A.id, { lifecycleState: 'settled' }],
        [TASK_B.id, { lifecycleState: 'settled' }],
        [TASK_A.id, { lifecycleState: 'settled' }],
      ]);
    await act(async () => root.unmount());
  });

  it.each([320, 375])('reveals the full host-specific project path by touch at %ipx', async (width) => {
    mockViewport(width, true);
    localStorage.setItem('cc_sidebar_mode_v1', 'project');
    const winHost = { ...HOST, id: 'h_win', name: 'WINDOWS-DEV', os: 'windows' as const };
    const winPath = `E:\\Workspaces\\${'long-path-segment\\'.repeat(20)}CC-AGENT`;
    const projects = [PROJECT, { ...PROJECT, id: 'prj_win', hostId: winHost.id, repoPath: winPath }];
    const root = createRoot(container);
    await act(async () => root.render(
      <ThreadSidebar
        collapsed={false}
        hosts={[HOST, winHost]}
        currentHost={HOST}
        projects={projects}
        unifiedSessions={[]}
        selection={{ kind: 'new', projectId: null }}
        onSelectSession={vi.fn()}
        onTogglePin={vi.fn()}
        onToggleSettle={vi.fn()}
      />,
    ));
    const hosts = Array.from(container.querySelectorAll('.cc-sidebar-project-host')).map((node) => node.textContent);
    expect(hosts).toEqual([HOST.name, winHost.name]);
    await clickButton(`[aria-label="查看 ${winHost.name} 上 CC-AGENT 的项目路径"]`);
    expect(container.querySelector('.cc-sidebar-project-path code')?.textContent).toBe(winPath);
    await clickButton(`[aria-label="查看 ${HOST.name} 上 CC-AGENT 的项目路径"]`);
    expect(container.querySelector('.cc-sidebar-project-path code')?.textContent).toBe(PROJECT.repoPath);
    await act(async () => root.unmount());
  });

  it('reloads the open plan for its own task update and defers reload while a draft is dirty', async () => {
    mockViewport(1280, false);
    const plan: NonNullable<TaskPlanResponse['plan']> = {
      id: 'plan-alpha',
      taskId: TASK_A.id,
      status: 'pending_review',
      feedbackNote: null,
      steps: [{ stepNo: 1, title: '旧版步骤', role: 'implementer', goal: '实现', dependsOn: [] }],
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    const getPlan = vi.spyOn(tasksApi, 'getPlan').mockResolvedValue({ plan, subtasks: [] });
    const { root, emitUpdate } = await mountWorkspace({ ...TASK_A, status: 'plan_review' });
    getPlan.mockClear();
    await clickButton('.cc-session-bar button', '确认计划');
    expect(getPlan).toHaveBeenCalledTimes(1);
    await act(async () => emitUpdate({ taskId: TASK_B.id, planStatus: 'pending_review' }));
    expect(getPlan).toHaveBeenCalledTimes(1);
    const newPlan = { ...plan, steps: [{ ...plan.steps[0], title: '新版步骤' }] };
    getPlan.mockResolvedValue({ plan: newPlan, subtasks: [] });
    await act(async () => emitUpdate({ planStatus: 'pending_review' }));
    expect(getPlan).toHaveBeenCalledTimes(2);
    const feedback = container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea[placeholder*="编排者"]');
    expect(feedback).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(feedback, '保留本地意见');
      feedback!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => emitUpdate({ planStatus: 'pending_review' }));
    expect(getPlan).toHaveBeenCalledTimes(3);
    expect(feedback!.value).toBe('保留本地意见');
    expect(container.textContent).toContain('已读取服务端计划更新');
    expect(container.textContent).toContain('当前草稿已保留');
    await act(async () => root.unmount());
  });

  it('clears text and image draft immediately when WS host.event confirms user message during slow send, suppressing "正在核对发送状态"', async () => {
    vi.useFakeTimers();
    try {
      mockViewport(1280, false);
      const task = { ...TASK_A, id: 't_ws_confirm', status: 'review' as const };
      const key = `task:${task.id}`;
      const promptText = '会话卡片会导致点击冲突，当我只想选中会话查看正文时会误触发操作按钮';
      const imgAtt = {
        id: 'img_conflict_1',
        name: 'image.png',
        mimeType: 'image/png',
        size: 7980,
        dataBase64: 'iVBORw0KGgo=',
      };
      saveThreadTextAndChips(key, promptText, []);
      saveThreadAttachmentsImmediate(key, [imgAtt]);

      let rejectSend!: (err: unknown) => void;
      vi.spyOn(tasksApi, 'sendMessage').mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectSend = reject;
          }),
      );

      const { root, emitFrame, emitUpdate } = await mountWorkspace(task);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = () => container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')!;
      expect(input().value).toBe(promptText);
      expect(container.textContent).toContain('image.png');

      await clickButton('button[aria-label="发送"]');

      // Cloud immediately persists user message + transitions task to running while session.start is still slow
      const nowIso = new Date().toISOString();
      await act(async () => {
        emitUpdate({ taskId: task.id, status: 'running' });
        emitFrame('host.event', {
          id: 'uev_confirmed_1',
          seq: -Date.now(),
          hostId: HOST.id,
          sessionId: 'sess_1',
          taskId: task.id,
          eventType: 'message',
          ts: nowIso,
          payload: {
            role: 'user',
            text: promptText,
            attachments: [
              {
                name: 'image.png',
                mimeType: 'image/png',
                dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              },
            ],
          },
        });
        await Promise.resolve();
      });

      // Draft text + image attachment must already be cleared cleanly
      expect(input().value).toBe('');
      expect(loadThreadTextAndChips(key).prompt).toBe('');
      expect(await loadThreadAttachments(key)).toEqual([]);
      expect(container.querySelector('.cc-att-remove')).toBeNull();

      // Even after 6s (past the old 5s receiptTimer), NO "正在核对发送状态" or "查询队列" banner may appear
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(container.textContent).not.toContain('正在核对发送状态');
      expect(container.textContent).not.toContain('草稿已保留');
      expect(container.textContent).not.toContain('查询队列');

      // Even if the slow HTTP request subsequently times out with 408, confirmed send stays clean & unblocked
      await act(async () => {
        rejectSend(new ApiError(408, '请求超时', undefined, { isTimeout: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain('正在核对发送状态');
      expect(container.textContent).not.toContain('上次发送未收到回执');
      expect(container.textContent).not.toContain('请求超时');

      await act(async () => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-reconciles a 504 send timeout against fresh task detail and clears leftover draft when server already persisted it', async () => {
    mockViewport(1280, false);
    const task = { ...TASK_A, id: 't_504_reconcile', status: 'review' as const };
    const key = `task:${task.id}`;
    const promptText = '超时但服务端已落库的消息';
    const imgAtt = {
      id: 'img_504_1',
      name: 'image.png',
      mimeType: 'image/png',
      size: 1200,
      dataBase64: 'iVBORw0KGgo=',
    };
    saveThreadTextAndChips(key, promptText, []);
    saveThreadAttachmentsImmediate(key, [imgAtt]);

    const { root } = await mountWorkspace(task);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Server persisted the message before proxy timed out with 504
    const persistedEvent = {
      id: 'uev_after_504',
      seq: -Date.now(),
      sessionId: 'sess_504',
      eventType: 'message',
      createdAt: new Date().toISOString(),
      payload: {
        role: 'user',
        text: promptText,
        attachments: [{ name: 'image.png', mimeType: 'image/png' }],
      },
    };
    vi.spyOn(tasksApi, 'detail').mockResolvedValue({
      task: { ...task, status: 'running' },
      sessions: [],
      events: [persistedEvent],
      approvals: [],
      artifacts: [],
      comments: [],
      switches: [],
      queueItems: [],
      checkpoints: [],
    });
    vi.spyOn(tasksApi, 'listQueue').mockResolvedValue({ items: [], paused: false, queueRevision: 1 });
    vi.spyOn(tasksApi, 'sendMessage').mockRejectedValue(new ApiError(504, 'Gateway Timeout'));

    await clickButton('button[aria-label="发送"]');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value).toBe('');
    expect(await loadThreadAttachments(key)).toEqual([]);
    expect(container.textContent).not.toContain('正在核对发送状态');
    expect(container.textContent).not.toContain('上次发送未收到回执');
    await act(async () => root.unmount());
  });
});
