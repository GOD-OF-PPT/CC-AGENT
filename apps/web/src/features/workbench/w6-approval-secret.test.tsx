// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  type HostItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
} from '../../lib/api';
import { WsSupervisor } from '../../lib/wsSupervisor';
import type { ApprovalItem } from '../approvals/ApprovalSheet';
import { WorkbenchPage } from './WorkbenchPage';

const NOW = '2026-12-29T08:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTask(overrides: Partial<TaskItem> & { id: string }): TaskItem {
  const { id, ...rest } = overrides;
  return {
    id,
    projectId: 'p_w6',
    hostId: 'h_w6',
    title: id,
    description: '',
    status: 'running',
    mode: 'worktree',
    branchName: 'main',
    worktreePath: '/tmp/w6-repo',
    baseBranch: 'main',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...rest,
  };
}

function makeApproval(overrides: Partial<ApprovalItem> & { id: string }): ApprovalItem {
  const { id, ...rest } = overrides;
  return {
    id,
    taskId: 't_w6_1',
    sessionId: 'ses_w6_1',
    hostId: 'h_w6',
    harness: 'codex',
    category: 'tool_permission',
    title: '执行部署脚本',
    commandText: 'deploy.sh',
    filePath: null,
    rawInputJson: {},
    status: 'pending',
    decisionNote: null,
    requestedAt: NOW,
    resolvedAt: null,
    ...rest,
  };
}

const HOST: HostItem = {
  id: 'h_w6',
  name: 'W6-HOST',
  os: 'linux',
  arch: 'x64',
  version: '0.4.25',
  online: true,
  lastSeenAt: NOW,
  lastAckSeq: 0,
  metrics: {},
  clis: [],
  cloneRoot: '/tmp',
  revokedAt: null,
  createdAt: NOW,
};

const PROJECT: ProjectItem = {
  id: 'p_w6',
  hostId: 'h_w6',
  name: 'w6-project',
  repoPath: '/tmp/w6-repo',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW,
};

function makeDetail(
  task: TaskItem,
  overrides?: Partial<TaskDetailResponse>,
): TaskDetailResponse {
  return {
    task,
    sessions: [],
    events: [],
    approvals: [],
    comments: [],
    artifacts: [],
    switches: [],
    queueItems: [],
    checkpoints: [],
    ...overrides,
  };
}

async function flushPromises() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe('W6 sensitive async question submit & approval convergence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('#31/#32: sends only redacted visible XML as message prompt while raw secret travels in wirePromptOverride', async () => {
    const task = makeTask({ id: 't_w6_secret_async', status: 'running', harness: 'codex' });
    const callId = 'call_w6_async_sec';
    const secretQuestion = {
      id: JSON.stringify(['request_user_input_async', callId, 0]),
      header: '密钥',
      question: '输入发布密钥',
      options: [],
      isSecret: true,
    };
    const detail = makeDetail(task, {
      events: [
        {
          id: 'ev_w6_q',
          seq: 1,
          sessionId: 'ses_w6_1',
          eventType: 'tool_call',
          createdAt: NOW,
          payload: {
            toolName: 'request_user_input_async',
            category: 'question',
            summary: '输入发布密钥',
            callId,
            questionDelivery: 'async',
            questions: [secretQuestion],
          },
        },
      ],
    });
    const sendSpy = vi
      .spyOn(tasksApi, 'sendMessage')
      .mockResolvedValue({ sessionId: 'ses_w6_1' });
    const onRefreshDetail = vi.fn(async () => {});

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <WorkbenchPage
            selection={{ kind: 'task', id: task.id }}
            detail={detail}
            detailLoading={false}
            hosts={[HOST]}
            projects={[PROJECT]}
            tasks={[task]}
            externalSessions={[]}
            selectedHostId={HOST.id}
            ws={null}
            theme="light"
            onSelectHost={vi.fn()}
            onSelectSession={vi.fn()}
            onRefreshWorkspace={async () => {}}
            onRefreshDetail={onRefreshDetail}
            onDecideApproval={vi.fn(async () => {})}
            onTakeoverExternal={vi.fn(async () => {})}
            onTaskCreated={vi.fn()}
            onOpenDiffReview={vi.fn()}
            onOpenNewTask={vi.fn()}
            onOpenAddProject={vi.fn()}
          />,
        );
        await flushPromises();
      });

      const tray = container.querySelector('.v3-docked-question-tray');
      expect(tray).not.toBeNull();
      const input = tray!.querySelector<HTMLInputElement>('.v3-question-other-input')!;
      expect(input.type).toBe('password');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
        setter?.call(input, 'tok-ui-secret-42');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const submitBtn = Array.from(tray!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('提交回答'),
      )!;
      await act(async () => {
        submitBtn.click();
        await flushPromises();
      });

      expect(sendSpy).toHaveBeenCalledTimes(1);
      const [taskId, visiblePrompt, _attachments, options] = sendSpy.mock.calls[0]!;
      expect(taskId).toBe(task.id);
      expect(visiblePrompt).toContain('••••••');
      expect(visiblePrompt).not.toContain('tok-ui-secret-42');
      expect(visiblePrompt).toContain('"isSecret":true');
      expect(options?.wirePromptOverride).toContain('tok-ui-secret-42');
      expect(options?.wirePromptOverride).toContain('"isSecret":true');
      expect(options?.dispatchMode).toBe('steer');
      expect(onRefreshDetail).toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('#35: converges approval state and denial note locally when detail refresh keeps failing, including after session switches', async () => {
    const task1 = makeTask({ id: 't_w6_1', title: '待审批会话一', status: 'waiting_approval' });
    const task2 = makeTask({ id: 't_w6_2', title: '待审批会话二', status: 'running' });
    const approval1 = makeApproval({ id: 'apr_w6_1', taskId: task1.id, title: '执行部署脚本' });
    const approval2 = makeApproval({ id: 'apr_w6_2', taskId: task2.id, title: '执行清理脚本' });
    let detailFails = false;
    let detailCalls = 0;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    vi.spyOn(WsSupervisor.prototype, 'connect').mockImplementation(() => {});
    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true,
      authenticated: true,
      cfAccessEnabled: false,
      csrfToken: null,
      user: {
        id: 'u1',
        username: 'user',
        displayName: '用户',
        createdAt: NOW,
        preferences: {
          theme: 'light',
          defaultCloneRootWindows: '',
          defaultCloneRootMac: '',
          dndEnabled: false,
          dndStart: '23:00',
          dndEnd: '08:00',
        },
      },
    } as never);
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
    // Always return the stale pending list; local overrides must keep the confirmed terminal decision.
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({
      items: [approval1, approval2] as TaskDetailResponse['approvals'],
    });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] } as never);
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] } as never);
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [task1, task2] });
    vi.spyOn(tasksApi, 'detail').mockImplementation(async (id) => {
      detailCalls += 1;
      if (detailFails) throw new ApiError(503, 'HTTP 503');
      if (id === task1.id) {
        return makeDetail(task1, {
          approvals: [approval1] as TaskDetailResponse['approvals'],
        });
      }
      return makeDetail(task2, {
        approvals: [approval2] as TaskDetailResponse['approvals'],
      });
    });
    const decideSpy = vi
      .spyOn(approvalsApi, 'decide')
      .mockResolvedValue({ ok: true, status: 'denied' } as never);

    const { App } = await import('../../App');
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<App />);
        await flushPromises();
      });
      const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
      const noteToggle = buttons().find((b) => b.textContent?.includes('附说明拒绝'));
      expect(noteToggle).toBeTruthy();
      act(() => noteToggle!.click());
      const input = container.querySelector<HTMLInputElement>('input[aria-label="拒绝原因"]')!;
      expect(input).toBeTruthy();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
        setter?.call(input, '等待确认后再执行');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      detailFails = true;
      const sendDeny = buttons().find((b) => b.textContent?.includes('发送拒绝'))!;
      await act(async () => {
        sendDeny.click();
        await flushPromises();
      });

      expect(decideSpy).toHaveBeenCalledWith('apr_w6_1', 'deny_with_note', '等待确认后再执行');
      expect(detailCalls).toBeGreaterThan(1);
      // Immediate local convergence: pending action gone, denial note visible without waiting for refresh.
      expect(
        buttons().some((b) => b.textContent?.includes('发送拒绝') || b.textContent?.includes('允许本次')),
      ).toBe(false);
      expect(container.textContent).toContain('已拒绝');
      const receiptHead = container.querySelector<HTMLButtonElement>('.v3-approval-receipt-head');
      expect(receiptHead).toBeTruthy();
      act(() => receiptHead!.click());
      expect(container.textContent).toContain('等待确认后再执行');

      // Switch to the second session and back while detail API keeps failing.
      const row2 = Array.from(container.querySelectorAll<HTMLElement>('.v3-thread-row')).find((row) =>
        row.textContent?.includes('待审批会话二'),
      );
      expect(row2).toBeTruthy();
      await act(async () => {
        row2!.click();
        await flushPromises();
      });
      const row1 = Array.from(container.querySelectorAll<HTMLElement>('.v3-thread-row')).find((row) =>
        row.textContent?.includes('待审批会话一'),
      );
      expect(row1).toBeTruthy();
      await act(async () => {
        row1!.click();
        await flushPromises();
      });
      expect(container.textContent).toContain('已拒绝');
      const receiptHeadAgain = container.querySelector<HTMLButtonElement>('.v3-approval-receipt-head');
      expect(receiptHeadAgain).toBeTruthy();
      act(() => receiptHeadAgain!.click());
      expect(container.textContent).toContain('等待确认后再执行');
      expect(
        buttons().some((b) => b.textContent?.includes('发送拒绝') || b.textContent?.includes('允许本次')),
      ).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it('#35: hides resolved sensitive question tray and keeps redacted receipt after local convergence and session switch', async () => {
    const task1 = makeTask({ id: 't_w6_q1', title: '敏感问答会话', status: 'waiting_approval' });
    const task2 = makeTask({ id: 't_w6_q2', title: '另一会话', status: 'running' });
    const questionApproval = makeApproval({
      id: 'apr_w6_q1',
      taskId: task1.id,
      category: 'user_question',
      title: '需要部署密钥',
      commandText: null,
      rawInputJson: {
        questions: [
          { id: 'q_sec', header: '密钥', question: '输入发布密钥', isSecret: true, options: [] },
        ],
      },
    });
    let detailFails = false;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    vi.spyOn(WsSupervisor.prototype, 'connect').mockImplementation(() => {});
    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true,
      authenticated: true,
      cfAccessEnabled: false,
      csrfToken: null,
      user: {
        id: 'u1',
        username: 'user',
        displayName: '用户',
        createdAt: NOW,
        preferences: {
          theme: 'light',
          defaultCloneRootWindows: '',
          defaultCloneRootMac: '',
          dndEnabled: false,
          dndStart: '23:00',
          dndEnd: '08:00',
        },
      },
    } as never);
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [HOST] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [PROJECT] });
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({
      items: [questionApproval] as TaskDetailResponse['approvals'],
    });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] } as never);
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] } as never);
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: [task1, task2] });
    vi.spyOn(tasksApi, 'detail').mockImplementation(async (id) => {
      if (detailFails) throw new ApiError(503, 'HTTP 503');
      if (id === task1.id) {
        return makeDetail(task1, {
          approvals: [questionApproval] as TaskDetailResponse['approvals'],
        });
      }
      return makeDetail(task2);
    });
    const decideSpy = vi
      .spyOn(approvalsApi, 'decide')
      .mockResolvedValue({ ok: true, status: 'allowed' } as never);

    const { App } = await import('../../App');
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<App />);
        await flushPromises();
      });
      const tray = container.querySelector('.v3-docked-question-tray');
      expect(tray).not.toBeNull();
      const input = tray!.querySelector<HTMLInputElement>('.v3-question-other-input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
        setter?.call(input, 'tok-approval-secret-55');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      detailFails = true;
      const submitBtn = Array.from(tray!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('提交回答'),
      )!;
      await act(async () => {
        submitBtn.click();
        await flushPromises();
      });

      expect(decideSpy).toHaveBeenCalledTimes(1);
      expect(decideSpy.mock.calls[0]?.[0]).toBe('apr_w6_q1');
      expect(decideSpy.mock.calls[0]?.[1]).toBe('allow_once');
      // Client may carry raw answers in the RPC note (server forwards to Host then redacts),
      // but the local receipt/cache must never persist/display the plaintext secret.
      expect(container.querySelector('.v3-docked-question-tray')).toBeNull();
      expect(container.textContent).not.toContain('tok-approval-secret-55');
      const receiptHead = container.querySelector<HTMLButtonElement>('.v3-approval-receipt-head');
      expect(receiptHead).toBeTruthy();
      act(() => receiptHead!.click());
      expect(container.textContent).toContain('••••••');
      expect(container.textContent).not.toContain('tok-approval-secret-55');

      const row2 = Array.from(container.querySelectorAll<HTMLElement>('.v3-thread-row')).find((row) =>
        row.textContent?.includes('另一会话'),
      );
      expect(row2).toBeTruthy();
      await act(async () => {
        row2!.click();
        await flushPromises();
      });
      const row1 = Array.from(container.querySelectorAll<HTMLElement>('.v3-thread-row')).find((row) =>
        row.textContent?.includes('敏感问答会话'),
      );
      expect(row1).toBeTruthy();
      await act(async () => {
        row1!.click();
        await flushPromises();
      });
      expect(container.querySelector('.v3-docked-question-tray')).toBeNull();
      expect(container.textContent).not.toContain('tok-approval-secret-55');
    } finally {
      act(() => root.unmount());
    }
  });
});
