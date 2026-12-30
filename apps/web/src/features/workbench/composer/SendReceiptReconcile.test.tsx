// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  ApiError,
  type HostItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadQueueItem,
} from '../../../lib/api';
import { Composer, type ComposerAttachment } from '../Composer';
import {
  buildPromptCandidates,
  clearSendMarker,
  collectBaselineUserEvents,
  isSendInFlightInTab,
  markSendInFlight,
  matchesPersistedQueueItem,
  matchesPersistedUserEvent,
  readSendMarker,
  resetInFlightSendRegistryForTests,
  unmarkSendInFlight,
  writeSendMarker,
  type TaskDetailEvent,
} from './sendReceipt';

const MOCK_HOST: HostItem = {
  id: 'h_win',
  name: 'Windows-Dev',
  os: 'win32',
  arch: 'x64',
  version: '0.4.40',
  online: true,
  lastSeenAt: '2026-12-30T09:26:00.000Z',
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '0.171.0' }],
  cloneRoot: 'E:/githome',
  revokedAt: null,
  createdAt: '2026-12-30T09:00:00.000Z',
  capabilities: ['session.steer', 'git.checkpoints'],
};

function makeTask(id: string, status: TaskItem['status'] = 'review'): TaskItem {
  return {
    id,
    projectId: 'prj_1',
    hostId: MOCK_HOST.id,
    title: '会话卡片点击冲突排查',
    description: 'test task',
    mode: 'worktree',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'xhigh',
    permissionLevel: 'auto_in_worktree',
    status,
    lifecycleState: 'active',
    baseBranch: 'main',
    branchName: `agent/${id}`,
    worktreePath: '/tmp/wt',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: '2026-12-30T09:00:00.000Z',
    updatedAt: '2026-12-30T09:26:00.000Z',
  };
}

function makeUserEvent(
  id: string,
  text: string,
  createdAt: string,
  attachments?: Array<{ name: string; mimeType: string }>,
): TaskDetailEvent {
  return {
    id,
    seq: -Date.parse(createdAt),
    sessionId: 'sess_1',
    eventType: 'message',
    createdAt,
    payload: {
      role: 'user',
      text,
      ...(attachments ? { attachments } : {}),
    },
  };
}

const IMAGE_ATT: ComposerAttachment = {
  id: 'att_img_1',
  name: 'image.png',
  mimeType: 'image/png',
  size: 7980,
  dataBase64: 'iVBORw0KGgo=',
};

describe('sendReceipt reconciliation helpers & Composer send receipt UX', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    resetInFlightSendRegistryForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    container.remove();
    sessionStorage.clear();
    resetInFlightSendRegistryForTests();
  });

  describe('pure reconciliation helpers', () => {
    it('matches a newly persisted user message with image attachment and ignores pre-existing identical messages', () => {
      const earlier = makeUserEvent(
        'uev_old',
        '继续',
        '2026-12-30T09:25:58.000Z',
      );
      const baseline = collectBaselineUserEvents([earlier]);
      const sentAt = Date.parse('2026-12-30T09:26:00.000Z');

      // Identical older message in baseline must NOT match a new send
      expect(
        matchesPersistedUserEvent([earlier], {
          sentAt,
          promptCandidates: buildPromptCandidates(['继续']),
          attachmentNames: [],
          attachmentCount: 0,
          baselineUserEventIds: baseline.ids,
        }),
      ).toBe(false);

      // New persisted event with same text + image matches
      const newer = makeUserEvent(
        'uev_new',
        '会话卡片会导致点击冲突',
        '2026-12-30T09:26:01.000Z',
        [{ name: 'image.png', mimeType: 'image/png' }],
      );
      expect(
        matchesPersistedUserEvent([earlier, newer], {
          sentAt,
          promptCandidates: buildPromptCandidates(['会话卡片会导致点击冲突']),
          attachmentNames: ['image.png'],
          attachmentCount: 1,
          baselineUserEventIds: baseline.ids,
        }),
      ).toBe(true);

      // Reload recovery using baselineLastUserEventId ignores earlier and matches newer
      expect(
        matchesPersistedUserEvent([earlier, newer], {
          sentAt,
          promptCandidates: buildPromptCandidates(['会话卡片会导致点击冲突']),
          attachmentNames: ['image.png'],
          attachmentCount: 1,
          baselineLastUserEventId: baseline.lastId,
        }),
      ).toBe(true);
    });

    it('matches real persisted queue items while ignoring optimistic opt_q_ placeholders', () => {
      const sentAt = Date.parse('2026-12-30T09:26:00.000Z');
      const optItem: ThreadQueueItem = {
        id: 'opt_q_123',
        taskId: 't_1',
        position: 1,
        prompt: '排队消息',
        status: 'queued',
        attachmentCount: 1,
        createdAt: '2026-12-30T09:26:00.500Z',
      };
      const realItem: ThreadQueueItem = {
        ...optItem,
        id: 'qi_real_1',
      };

      expect(
        matchesPersistedQueueItem([optItem], {
          sentAt,
          promptCandidates: ['排队消息'],
          attachmentNames: ['image.png'],
          attachmentCount: 1,
        }),
      ).toBe(false);

      expect(
        matchesPersistedQueueItem([optItem, realItem], {
          sentAt,
          promptCandidates: ['排队消息'],
          attachmentNames: ['image.png'],
          attachmentCount: 1,
        }),
      ).toBe(true);
    });

    it('expires stale sessionStorage send markers older than 5 minutes and supports legacy "1"', () => {
      const now = 1_700_000_000_000;
      sessionStorage.setItem('cc_send_in_flight:task:legacy', '1');
      expect(readSendMarker('task:legacy', now)).not.toBeNull();

      writeSendMarker('task:stale', {
        sentAt: now - 6 * 60 * 1000,
        promptCandidates: ['old'],
        attachmentNames: [],
        attachmentCount: 0,
        dispatchMode: 'auto',
      });
      expect(readSendMarker('task:stale', now)).toBeNull();
      expect(sessionStorage.getItem('cc_send_in_flight:task:stale')).toBeNull();
      clearSendMarker('task:legacy');
    });
  });

  describe('Composer send receipt UX & auto-reconciliation', () => {
    function renderComposer(
      root: ReturnType<typeof createRoot>,
      overrides: Partial<React.ComponentProps<typeof Composer>> = {},
    ) {
      const task = makeTask('t_receipt');
      return (
        <Composer
          composerMode="task"
          threadKey={`task:${task.id}`}
          activeTask={task}
          activeTaskPriorHarnesses={[]}
          activeHost={MOCK_HOST}
          activeProjectId="prj_1"
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5.4"
          currentEffort="xhigh"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt="会话卡片会导致点击冲突，当我只想选中会话查看正文时会误触发操作按钮"
          chips={[]}
          attachments={[IMAGE_ATT]}
          onChangePrompt={vi.fn()}
          onChangeChips={vi.fn()}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onRefreshQueue={vi.fn(async () => [])}
          onUpdateQueueItem={vi.fn()}
          onDeleteQueueItem={vi.fn()}
          onPromoteQueueItem={vi.fn()}
          onResumeQueue={vi.fn()}
          workspaceFiles={[]}
          recentTasks={[task]}
          busy={false}
          canCreateNew
          onSubmit={vi.fn(async () => true)}
          onImmediateSwitchHarness={vi.fn()}
          onInterrupt={vi.fn()}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
          {...overrides}
        />
      );
    }

    it('suppresses "正在核对发送状态" when confirmedSendSignal arrives during a slow (>5s) in-flight send', async () => {
      vi.useFakeTimers();
      let resolveSubmit!: (ok: boolean) => void;
      const onSubmit = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSubmit = resolve;
          }),
      );
      const root = createRoot(container);
      await act(async () => {
        root.render(renderComposer(root, { onSubmit }));
      });

      const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      await act(async () => {
        sendBtn.click();
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);

      // Server persists user message via WS at t = 500ms -> Workbench clears draft & emits confirmedSendSignal
      await act(async () => {
        vi.advanceTimersByTime(500);
        root.render(
          renderComposer(root, {
            onSubmit,
            prompt: '',
            attachments: [],
            confirmedSendSignal: { threadKey: 'task:t_receipt', seq: 1 },
          }),
        );
      });

      // Advance past 5s (to 6s, matching the user's screenshot!)
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });

      expect(container.textContent).not.toContain('正在核对发送状态');
      expect(container.textContent).not.toContain('查询队列');
      expect(container.textContent).not.toContain('发送较慢');
      expect(container.querySelector<HTMLTextAreaElement>('textarea.cc-composer-input')?.value).toBe('');

      await act(async () => {
        resolveSubmit(true);
        await Promise.resolve();
      });
      await act(async () => root.unmount());
    });

    it('shows calm single-line slow wait text (not "正在核对发送状态" / "查询队列") when still unconfirmed at 5s', async () => {
      vi.useFakeTimers();
      let resolveSubmit!: (ok: boolean) => void;
      const onSubmit = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSubmit = resolve;
          }),
      );
      const root = createRoot(container);
      await act(async () => {
        root.render(renderComposer(root, { onSubmit }));
      });

      const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      await act(async () => {
        sendBtn.click();
      });

      await act(async () => {
        vi.advanceTimersByTime(5500);
      });

      expect(container.textContent).toContain('发送较慢，正在等待服务端响应…');
      expect(container.textContent).not.toContain('正在核对发送状态');
      expect(container.textContent).not.toContain('查询队列');

      await act(async () => {
        resolveSubmit(true);
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain('发送较慢');
      await act(async () => root.unmount());
    });

    it('auto-reconciles on 504 timeout: clears receipt if server confirmed, or allows 1-click resend if not found', async () => {
      const onSubmit = vi.fn(async () => {
        throw new ApiError(504, 'Gateway Timeout');
      });
      const onReconcileSendStatus = vi.fn<() => Promise<'confirmed' | 'not_found' | 'error'>>();

      // Case 1: Server already received the message -> auto-clears completely
      onReconcileSendStatus.mockResolvedValueOnce('confirmed');
      const root = createRoot(container);
      await act(async () => {
        root.render(renderComposer(root, { onSubmit, onReconcileSendStatus }));
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onReconcileSendStatus).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain('正在核对发送状态');
      expect(container.textContent).not.toContain('未在时间线或队列中找到');

      // Case 2: Server genuinely did NOT receive it -> shows non-blocking notice & allows immediate retry
      onReconcileSendStatus.mockResolvedValueOnce('not_found');
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onReconcileSendStatus).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('未在时间线或队列中找到上一条消息');
      expect(container.textContent).toContain('草稿已保留，可直接重新发送。');
      const retryBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      expect(retryBtn.disabled).toBe(false);

      await act(async () => root.unmount());
    });

    it('does not falsely trigger unknown receipt when switching threads while a send is still in-flight in the same tab', async () => {
      const threadKey = 'task:t_receipt';
      markSendInFlight(threadKey);
      writeSendMarker(threadKey, {
        sentAt: Date.now(),
        promptCandidates: ['正在发送中'],
        attachmentNames: [],
        attachmentCount: 0,
        dispatchMode: 'auto',
      });
      expect(isSendInFlightInTab(threadKey)).toBe(true);

      const onReconcileSendStatus = vi.fn(async () => 'not_found' as const);
      const root = createRoot(container);
      await act(async () => {
        root.render(renderComposer(root, { onReconcileSendStatus }));
      });

      expect(onReconcileSendStatus).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('上次发送未收到回执');
      expect(container.textContent).not.toContain('正在核对发送状态');

      unmarkSendInFlight(threadKey);
      await act(async () => root.unmount());
    });
  });
});

// Keep TaskDetailResponse imported type exercised in tests if extended later
export type _EnsureTaskDetailImport = TaskDetailResponse;
