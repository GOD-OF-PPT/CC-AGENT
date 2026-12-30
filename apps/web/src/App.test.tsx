import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchPage } from './features/workbench/WorkbenchPage';
import type { PlanApprovalPage } from './features/plans/PlanApprovalPage';
import {
  approvalsApi, authApi, externalApi, hostsApi, modelChannelsApi, modelsApi, projectsApi, quotasApi,
  tasksApi, type TaskDetailResponse, type TaskItem,
} from './lib/api';
import { WsSupervisor } from './lib/wsSupervisor';

vi.mock(import('./components/layout/AppShell'), async (importOriginal) => ({
  ...await importOriginal(),
  AppShell: ({ children, pendingApprovalCount }: { children: ReactNode; pendingApprovalCount: number }) => (
    <><output data-list-count>{pendingApprovalCount}</output>{children}</>
  ),
}));

vi.mock('./features/workbench/WorkbenchPage', () => ({
  WorkbenchPage: ({
    detail: taskDetail, onRefreshWorkspace, onRefreshDetail, onDecideApproval, onOpenPlanApproval,
  }: ComponentProps<typeof WorkbenchPage>) => (
    <>
      <output data-detail-approval>{taskDetail?.approvals[0]?.status}</output>
      <button data-read-list onClick={() => void onRefreshWorkspace()}>列表</button>
      <button data-read-detail onClick={() => void onRefreshDetail()}>详情</button>
      <button data-open-plan onClick={onOpenPlanApproval}>计划</button>
      {taskDetail?.approvals[0]?.status === 'pending' && (
        <button data-decide onClick={() => void onDecideApproval(taskDetail.approvals[0]!.id, 'allow_once')}>允许</button>
      )}
    </>
  ),
}));

vi.mock('./features/plans/PlanApprovalPage', () => ({
  PlanApprovalPage: ({ onBusyChange, onDirtyChange, onPlanChanged }: ComponentProps<typeof PlanApprovalPage>) => (
    <>
      <button data-plan-busy onClick={() => onBusyChange?.(true)}>开始提交</button>
      <button data-plan-dirty onClick={() => { onBusyChange?.(false); onDirtyChange?.(true); }}>编辑草稿</button>
      <button data-plan-notify onClick={async (e) => {
        const button = e.currentTarget;
        const results = await onPlanChanged(['list', 'detail']);
        button.dataset.readFailures = results?.filter((result) => result.error).map((result) => result.read).join(',');
      }}>同步工作台</button>
    </>
  ),
}));

const now = '2026-12-30T01:00:00Z';
const task: TaskItem = {
  id: 'task', projectId: 'project', hostId: 'host', title: 'Work task', description: '',
  status: 'running', mode: 'worktree', branchName: 'main', baseBranch: 'main', worktreePath: '/tmp/work',
  harness: 'codex', model: 'gpt-5.4', effort: 'high', permissionLevel: 'auto_in_worktree',
  queueOrder: 0, queuedOffline: false, createdAt: now, updatedAt: now,
};
const pending: TaskDetailResponse['approvals'][number] = {
  id: 'approval', taskId: task.id, sessionId: 'session', hostId: task.hostId, harness: 'codex',
  category: 'tool_permission', title: 'Approve command', commandText: null, filePath: null,
  status: 'pending', decisionNote: null, requestedAt: now, resolvedAt: null,
};
const terminal = { ...pending, status: 'allowed' as const, resolvedAt: now };
const event = (seq: number) => ({
  id: `event-${seq}`, seq, sessionId: 'session', eventType: 'message',
  payload: { role: 'assistant', text: `event ${seq}` }, createdAt: now,
});
const detail = (approval = pending, seqs = [1]): TaskDetailResponse => ({
  task, sessions: [], events: seqs.map(event), approvals: [approval],
  comments: [], artifacts: [], switches: [], queueItems: [], checkpoints: [],
});

describe('App workbench readback', () => {
  let container: HTMLDivElement;
  let root: Root;
  let emit: Parameters<WsSupervisor['onFrame']>[0];

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"items":[]}')));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(WsSupervisor.prototype, 'connect').mockImplementation(() => {});
    vi.spyOn(WsSupervisor.prototype, 'onFrame').mockImplementation((listener) => {
      emit = listener;
      return () => {};
    });
    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true, authenticated: true, cfAccessEnabled: false, csrfToken: null,
      user: {
        id: 'user', username: 'user', displayName: 'User', createdAt: now,
        preferences: {
          theme: 'light', defaultCloneRootWindows: '', defaultCloneRootMac: '',
          dndEnabled: false, dndStart: '23:00', dndEnd: '08:00',
        },
      },
    });
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [task] });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mount() {
    const { App } = await import('./App');
    await act(async () => root.render(<App />));
  }

  async function click(selector: string) {
    await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
  }

  it('keeps a terminal decision through late list results and repeated pending details', async () => {
    let releaseList!: (response: { items: [typeof pending] }) => void;
    vi.spyOn(approvalsApi, 'list')
      .mockResolvedValueOnce({ items: [pending] })
      .mockImplementationOnce(() => new Promise((resolve) => { releaseList = resolve; }))
      .mockResolvedValue({ items: [terminal] });
    const readDetail = vi.spyOn(tasksApi, 'detail').mockResolvedValue(detail());
    vi.spyOn(approvalsApi, 'decide').mockResolvedValue({ ok: true, status: 'allowed' });
    await mount();
    expect(container.querySelector('[data-list-count]')?.textContent).toBe('1');
    await click('[data-read-list]');
    await click('[data-decide]');
    await act(async () => { releaseList({ items: [pending] }); });
    await click('[data-read-detail]');
    expect(container.querySelector('[data-list-count]')?.textContent).toBe('0');
    expect(container.querySelector('[data-detail-approval]')?.textContent).toBe('allowed');
    expect(container.querySelector('[data-decide]')).toBeNull();
    expect(readDetail).toHaveBeenCalledTimes(3);
  }, 15000);

  it('keeps a selected gap armed after an ordinary detail refresh and bounds the follow-ups', async () => {
    vi.useFakeTimers();
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
    const readDetail = vi.spyOn(tasksApi, 'detail')
      .mockResolvedValueOnce(detail(pending, [1]))
      .mockResolvedValue(detail(pending, [1, 3]));
    await mount();
    const initialCalls = readDetail.mock.calls.length;
    act(() => emit({
      type: 'host.event',
      payload: { ...event(3), taskId: task.id, ts: now },
    } as Parameters<typeof emit>[0]));
    await click('[data-read-detail]');
    expect(readDetail).toHaveBeenCalledTimes(initialCalls + 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(readDetail).toHaveBeenCalledTimes(initialCalls + 2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(readDetail).toHaveBeenCalledTimes(initialCalls + 3);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(readDetail).toHaveBeenCalledTimes(initialCalls + 3);
  });

  it('keeps mobile Back armed while a plan is busy and after canceling discard', async () => {
    vi.stubGlobal('innerWidth', 375);
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(tasksApi, 'detail').mockResolvedValue(detail());
    await mount();
    await click('[data-open-plan]');
    const back = () => act(() => {
      window.history.replaceState(null, '');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await click('[data-plan-busy]');
    back();
    expect(container.querySelector('[data-plan-busy]')).toBeTruthy();
    expect(window.history.state?.__ccBackSentinel).toBe(true);
    await click('[data-plan-dirty]');
    back();
    const dialogButton = (label: string) => Array.from(document.querySelectorAll('button'))
      .find((button) => button.textContent === label)!;
    act(() => dialogButton('继续编辑').click());
    expect(container.querySelector('[data-plan-dirty]')).toBeTruthy();
    expect(window.history.state?.__ccBackSentinel).toBe(true);
    back();
    act(() => dialogButton('放弃草稿并关闭').click());
    expect(container.querySelector('[data-plan-dirty]')).toBeNull();
  });

  it.each(['list', 'detail'] as const)('reports the actual %s request failure to the plan notify stage', async (failedRead) => {
    const readList = vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: [] });
    const readDetail = vi.spyOn(tasksApi, 'detail').mockResolvedValue(detail());
    await mount();
    await click('[data-open-plan]');
    if (failedRead === 'list') readList.mockRejectedValueOnce(new Error('列表读取失败'));
    else readDetail.mockRejectedValueOnce(new Error('详情读取失败'));
    await click('[data-plan-notify]');
    expect(container.querySelector('[data-plan-notify]')?.getAttribute('data-read-failures')).toBe(failedRead);
  });
});
