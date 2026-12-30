// @vitest-environment jsdom
import { createWSFrame } from '@cc-agent/protocol';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DharmaWoodenFishWidget } from '../../components/dharma/DharmaWoodenFishWidget';
import { MermaidBlock } from '../../components/ui/MermaidBlock';
import { inferToastTone, ToastHost, type ToastItem } from '../../components/ui/ToastHost';
import {
  ApiError, approvalsApi, authApi, externalApi, hostsApi, modelChannelsApi, modelsApi, projectsApi,
  quotasApi, skillsApi, tasksApi, type PlanStepItem, type QuotaStateItem, type TaskItem, type TaskPlanResponse,
} from '../../lib/api';
import { WsSupervisor } from '../../lib/wsSupervisor';
import { formatQuotaCountdown, resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError, formatWebAuthnUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';
import {
  ApprovalCard,
  ApprovalSheet,
  classifyApprovalResolution,
  type ApprovalItem,
} from '../approvals/ApprovalSheet';
import {
  formatAutomationRunStatus,
  isValidFiveFieldCron,
} from '../automations/AutomationsUsagePage';
import { KanbanBoardPage } from '../board/KanbanBoardPage';
import { PlanApprovalPage } from '../plans/PlanApprovalPage';
import { DiffReviewView } from '../review/DiffReviewView';
import { TaskTimelinePage } from '../timeline/TaskTimelinePage';
import { Composer } from './Composer';
import { buildTimelineBlocks, ConversationTimeline } from './ConversationTimeline';
import { RightInspectorDock } from './RightInspectorDock';
import { parseLeadingShellCommand } from './composer/composerTriggers';
import { ContextUsageRing, extractContextUsage } from './composer/ContextUsageRing';
import { ModelTpsBadge } from './composer/ModelTpsBadge';
import type { DockedQuestionDescriptor } from './composer/DockedQuestionTray';
import { UserMessageActions } from './timeline/MessageActions';
import { SelectionToolbar } from './timeline/SelectionToolbar';
import { QuestionCard } from './timeline/StructuredCards';

const NOW_ISO = '2026-12-20T12:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_1',
    hostId: 'h1',
    projectId: 'p1',
    parentTaskId: null,
    role: 'orchestrator',
    title: '实现边界交互提示优化',
    description: 'test',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: '/repo/wt',
    branchName: 'feat/ux',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'plan_review',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makePlan(taskId = 'task_1'): TaskPlanResponse {
  return {
    plan: {
      id: 'plan_1', taskId, status: 'pending_review', feedbackNote: null, createdAt: NOW_ISO, updatedAt: NOW_ISO,
      steps: [
        { stepNo: 1, title: '接口', goal: '实现', role: 'implementer', dependsOn: [], subtaskId: 'sub_1' },
        { stepNo: 2, title: '复核', goal: '验证', role: 'reviewer', dependsOn: [1], subtaskId: 'sub_2' },
      ],
    },
    subtasks: [],
  };
}

function editPlanField(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeApproval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: 'apr_1',
    taskId: 'task_1',
    sessionId: 'ses_1',
    hostId: 'h1',
    harness: 'codex',
    category: 'shell',
    title: '执行高危构建脚本',
    commandText: 'rm -rf dist && pnpm build',
    filePath: null,
    status: 'pending',
    decisionNote: null,
    requestedAt: NOW_ISO,
    resolvedAt: null,
    ...overrides,
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  delete window.mermaid;
  vi.restoreAllMocks();
});

describe('WS0-WS4 Boundary & Micro-Interaction Cues Regressions', () => {
  it('WS0: formatUiError & formatWebAuthnUiError localize timeouts, network errors, HTTP statuses, and raw backend strings', () => {
    expect(formatUiError(new ApiError(408, 'Request timed out', undefined, { isTimeout: true }))).toContain('超时');
    expect(formatUiError(new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }))).toContain('网络连接中断');
    expect(formatUiError(new ApiError(404, 'Task not found'))).toBe('未找到该任务，可能已被删除或已归档清理');
    expect(formatUiError(new ApiError(403, 'Invalid CSRF token'))).toContain('安全校验令牌已失效');
    expect(formatUiError(new ApiError(503, 'Host offline'))).toContain('离线');
    expect(formatUiError(new ApiError(429, 'HTTP 429'))).toContain('频繁');
    expect(formatUiError(new ApiError(502, 'HTTP 502'))).toContain('502');
    expect(formatUiError(new ApiError(500, '宿主机磁盘空间不足'))).toBe('宿主机磁盘空间不足');

    const cancelledErr = Object.assign(new Error('The operation either timed out or was not allowed'), {
      name: 'NotAllowedError',
    });
    expect(formatWebAuthnUiError(cancelledErr)).toContain('已取消或超时');
    const secErr = Object.assign(new Error('insecure'), { name: 'SecurityError' });
    expect(formatWebAuthnUiError(secErr)).toContain('HTTPS');
  });

  it('WS0: formatShortcutForOs adapts macOS glyphs on non-Apple platforms', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
    try {
      Object.defineProperty(Navigator.prototype, 'platform', {
        configurable: true,
        get: () => 'Win32',
      });
      expect(formatShortcutForOs('⌘K')).toBe('Ctrl+K');
      expect(formatShortcutForOs('⌘⇧P')).toBe('Ctrl+Shift+P');
      expect(formatShortcutForOs('⌘⏎')).toBe('Ctrl+Enter');
      expect(formatShortcutForOs('⌃J / ⌘⇧J')).toBe('Ctrl+J / Ctrl+Shift+J');

      Object.defineProperty(Navigator.prototype, 'platform', {
        configurable: true,
        get: () => 'MacIntel',
      });
      expect(formatShortcutForOs('⌘⇧P')).toBe('⌘⇧P');
    } finally {
      if (origPlatform) {
        Object.defineProperty(Navigator.prototype, 'platform', origPlatform);
      }
    }
  });

  it('WS0: ToastHost caps visible stack at 3, sets assertive alert role for errors, and supports dismiss', () => {
    expect(inferToastTone('保存失败：网络断开')).toBe('error');
    expect(inferToastTone('当前主机离线，重连后将自动同步')).toBe('warning');
    expect(inferToastTone('已复制命令')).toBe('success');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onDismiss = vi.fn();
    const toasts: ToastItem[] = [
      { id: 1, message: '第一条提示', tone: 'info', durationMs: 5000, sticky: true },
      { id: 2, message: '已保存设置', tone: 'success', durationMs: 5000, sticky: true },
      { id: 3, message: '主机已离线', tone: 'warning', durationMs: 6500, sticky: true },
      { id: 4, message: '提交失败：参数无效', tone: 'error', durationMs: 8500, sticky: true },
    ];

    act(() => {
      root.render(<ToastHost toasts={toasts} onDismiss={onDismiss} />);
    });

    const rows = Array.from(container.querySelectorAll('.v3-toast'));
    expect(rows.length).toBe(3); // Capped at latest 3
    expect(container.textContent).not.toContain('第一条提示');

    const errorRow = rows.find((r) => r.className.includes('tone-error'));
    expect(errorRow?.getAttribute('role')).toBe('alert');
    expect(errorRow?.getAttribute('aria-live')).toBe('assertive');

    const successRow = rows.find((r) => r.className.includes('tone-success'));
    expect(successRow?.getAttribute('role')).toBe('status');
    expect(successRow?.getAttribute('aria-live')).toBe('polite');

    const closeBtn = errorRow?.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
    act(() => {
      closeBtn?.click();
    });
    expect(onDismiss).toHaveBeenCalledWith(4);

    act(() => root.unmount());
  });

  it('WS1: ApprovalCard clears stale note/error across approval IDs and ApprovalSheet blocks Esc while busy', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    let resolveDecide!: () => void;
    const onDecide = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDecide = resolve;
        }),
    );
    const onDismiss = vi.fn();

    act(() => {
      root.render(
        <ApprovalSheet
          approval={makeApproval({ id: 'apr_1', title: '审批一' })}
          onDecide={onDecide}
          onClose={onDismiss}
        />,
      );
    });

    // Click allow to enter busy state
    const allowBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('允许本次'),
    );
    expect(allowBtn).toBeTruthy();
    act(() => {
      allowBtn!.click();
    });

    // Escape while busy must NOT dismiss sheet
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Resolve and test ApprovalCard ID isolation
    await act(async () => {
      resolveDecide();
    });

    act(() => {
      root.render(<ApprovalCard approval={makeApproval({ id: 'apr_A' })} onDecide={vi.fn()} />);
    });
    const noteToggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('附说明拒绝'),
    );
    act(() => {
      noteToggle?.click();
    });
    const input = container.querySelector<HTMLInputElement>('input[placeholder]');
    expect(input).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '临时备注');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Switch approval ID without changing key -> note input must reset & hide
    act(() => {
      root.render(<ApprovalCard approval={makeApproval({ id: 'apr_B' })} onDecide={vi.fn()} />);
    });
    expect(container.querySelector('input[placeholder]')).toBeNull();

    act(() => root.unmount());
  });

  it('WS1: ApprovalCard locks note/file interactions during submit, delays loading UI 150ms, and never loses the draft on failure', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const onDecide = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectFirst = rej;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveSecond = res;
          }),
      );
    const onOpenFile = vi.fn();
    const setInputValue = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    try {
      act(() => {
        root.render(
          <ApprovalCard
            approval={makeApproval({
              id: 'apr_busy_draft',
              title: '高危迁移脚本',
              filePath: 'src/migrate.ts',
            })}
            onDecide={onDecide}
            onOpenFilePath={onOpenFile}
          />,
        );
      });
      const noteToggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('附说明拒绝'),
      )!;
      act(() => noteToggle.click());
      const noteInput = container.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => setInputValue(noteInput, '先备份再执行'));
      const fileBtn = container.querySelector<HTMLButtonElement>('button.cc-md-file-chip')!;
      const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('发送拒绝'),
      )!;

      act(() => {
        sendBtn.click();
      });
      expect(onDecide).toHaveBeenCalledTimes(1);
      expect(onDecide).toHaveBeenLastCalledWith('apr_busy_draft', 'deny_with_note', '先备份再执行');
      expect(noteInput.disabled).toBe(true);
      expect(fileBtn.disabled).toBe(true);
      // Immediate lock, but 0-150ms silent window must not flash loading text/spinner.
      expect(container.textContent).not.toContain('发送中…');
      expect(container.querySelector('.cc-btn-spinner')).toBeNull();

      act(() => {
        fileBtn.click();
        setInputValue(noteInput, '提交中篡改');
      });
      expect(onOpenFile).not.toHaveBeenCalled();
      expect(noteInput.value).toBe('先备份再执行');

      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(container.textContent).not.toContain('发送中…');
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(container.textContent).toContain('发送中…');
      expect(container.querySelector('.cc-btn-spinner')).toBeTruthy();

      // 504 failure unlocks in place and preserves the original draft.
      await act(async () => {
        rejectFirst(
          new ApiError(504, '等待宿主机确认审批超时，已保留待处理状态与输入草稿，请稍后重试。'),
        );
        await Promise.resolve();
      });
      expect(container.textContent).toContain('超时');
      expect(noteInput.disabled).toBe(false);
      expect(fileBtn.disabled).toBe(false);
      expect(noteInput.value).toBe('先备份再执行');

      // Quick retry succeeds in 50ms: loading UI never appears or resurrects after settle.
      act(() => {
        sendBtn.click();
      });
      expect(onDecide).toHaveBeenCalledTimes(2);
      act(() => {
        vi.advanceTimersByTime(50);
      });
      await act(async () => {
        resolveSecond();
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain('发送中…');
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(container.textContent).not.toContain('发送中…');
      expect(container.querySelector('input.cc-input')).toBeNull();

      act(() => {
        fileBtn.click();
      });
      expect(onOpenFile).toHaveBeenCalledWith('src/migrate.ts');
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('WS1: QuestionCard distinguishes skipped, readonly_pending, expired_unanswered, and real answered receipts', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const qs = [
      {
        id: 'q1',
        header: '密钥',
        question: '请输入 API Token',
        options: [],
        isSecret: true,
      },
    ];

    // 1. Expired without answer -> must NOT say 已回答
    act(() => {
      root.render(<QuestionCard questions={qs} interactive={false} resolvedStatus="expired" />);
    });
    expect(container.textContent).toContain('未作答（已过期）');
    expect(container.textContent).not.toContain('✓ 已回答');

    // 2. Readonly pending
    act(() => {
      root.render(<QuestionCard questions={qs} interactive={false} resolvedStatus="readonly_pending" />);
    });
    expect(container.textContent).toContain('待处理（只读）');
    expect(container.textContent).not.toContain('✓ 已回答');

    // 3. Skipped (denied)
    act(() => {
      root.render(<QuestionCard questions={qs} interactive={false} resolvedStatus="denied" />);
    });
    expect(container.textContent).toContain('已跳过');
    expect(container.textContent).not.toContain('✓ 已回答');

    // 4. Real answered receipt masks secret
    act(() => {
      root.render(
        <QuestionCard
          questions={qs}
          interactive={false}
          forceExpand={true}
          resolvedAnswers={[{ questionItemId: 'q1', question: '请输入 API Token', answer: 'sk-secret-123', isSecret: true }]}
        />,
      );
    });
    expect(container.textContent).toContain('✓ 已回答');
    expect(container.textContent).toContain('••••••');
    expect(container.textContent).not.toContain('sk-secret-123');

    act(() => root.unmount());
  });

  it('WS1: MermaidBlock offers Retry button on render failure and recovers cleanly', async () => {
    let attempt = 0;
    window.mermaid = {
      initialize: vi.fn(),
      render: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('Syntax error in diagram');
        return { svg: '<svg data-testid="ok-svg"><text>OK</text></svg>' };
      }),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<MermaidBlock code="graph TD; A-->B;" />);
      await Promise.resolve();
    });

    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试渲染'),
    );
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="ok-svg"]')).toBeTruthy();

    act(() => root.unmount());
  });

  it('WS2a: parseLeadingShellCommand accepts fullwidth ！ and rejects markdown images / multiline', () => {
    expect(parseLeadingShellCommand('!git status')).toEqual({ isShellMode: true, command: 'git status' });
    expect(parseLeadingShellCommand('！pnpm test')).toEqual({ isShellMode: true, command: 'pnpm test' });
    expect(parseLeadingShellCommand('![diagram](a.png)')).toEqual({ isShellMode: false, command: '' });
    expect(parseLeadingShellCommand('!line1\nline2')).toEqual({ isShellMode: false, command: '' });
  });

  it('WS2a: extractContextUsage reports isOverLimit and isEstimatedWindow accurately', () => {
    const over = extractContextUsage(
      { tokenUsage: { last: { totalTokens: 300_000 }, modelContextWindow: 272_000 } },
      'codex',
    );
    expect(over).toEqual({
      usedTokens: 300_000,
      windowTokens: 272_000,
      percent: 100,
      isWarning: true,
      isOverLimit: true,
      isEstimatedWindow: false,
    });
  });

  it('WS2b: quotaDisplay preserves 即将重置, prevents 99.6% premature exhausted, and never mislabels weekly as 5h', () => {
    const now = Date.parse('2026-12-20T12:00:00.000Z');
    expect(formatQuotaCountdown('2026-12-20T12:00:00.000Z', now)).toBe('即将重置');
    expect(formatQuotaCountdown('2026-12-20T11:59:50.000Z', now)).toBe('即将重置');

    const nearFullQuota: QuotaStateItem = {
      id: 'q_near',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'gpt-5.4',
      status: 'warning',
      usedPercent: 99.6,
      resetAt: null,
      source: 'codex_rpc',
      detail: {
        primaryUsedPercent: 99.6,
        windowDurationMins: 300,
      },
      updatedAt: NOW_ISO,
    };
    const resolvedNear = resolveQuotaDisplay(nearFullQuota);
    expect(resolvedNear.usedPct).toBe(99);
    expect(resolvedNear.remainingPct).toBe(1);
    expect(resolvedNear.exhausted).toBe(false);

    const weeklyOnlyQuota: QuotaStateItem = {
      id: 'q_weekly',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'gpt-5.4',
      status: 'normal',
      usedPercent: null,
      resetAt: null,
      source: 'codex_rpc',
      detail: {
        weeklyPercent: 40,
        secondaryWindowDurationMins: 10080,
      },
      updatedAt: NOW_ISO,
    };
    const resolvedWeekly = resolveQuotaDisplay(weeklyOnlyQuota);
    expect(resolvedWeekly.windowLabel).not.toContain('5h');
  });

  it('WS2b: PlanApprovalPage shows error StatePanel with retry and blocks circular step dependencies', async () => {
    const getPlanSpy = vi.spyOn(tasksApi, 'getPlan').mockRejectedValueOnce(new ApiError(500, 'HTTP 500'));
    const approveSpy = vi.spyOn(tasksApi, 'approvePlan').mockResolvedValue({
      ok: true,
      planId: 'plan_1',
      status: 'approved',
      dispatchedSubtaskIds: [],
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <PlanApprovalPage
          task={makeTask()}
          onOpenSubtask={vi.fn()}
          onPlanChanged={vi.fn(async () => {})}
        />,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('加载任务计划失败');
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试加载'),
    );
    expect(retryBtn).toBeTruthy();

    // Retry returns cyclic plan (step 1 -> 2, step 2 -> 1)
    getPlanSpy.mockResolvedValueOnce({
      plan: {
        id: 'plan_1',
        taskId: 'task_1',
        status: 'pending_review',
        feedbackNote: null,
        steps: [
          { stepNo: 1, title: 'Step A', role: 'implementer', harness: 'codex', model: 'gpt-5.4', goal: 'A', dependsOn: [2] },
          { stepNo: 2, title: 'Step B', role: 'reviewer', harness: 'codex', model: 'gpt-5.4', goal: 'B', dependsOn: [1] },
        ],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      subtasks: [],
    });

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('循环依赖');
    const approveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认并派发'),
    );
    expect(approveBtn?.disabled).toBe(true);
    expect(approveSpy).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('WS2b: TaskTimelinePage exits loading into error StatePanel on fetch failure instead of hanging', async () => {
    vi.spyOn(tasksApi, 'getTimeline').mockRejectedValueOnce(new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<TaskTimelinePage task={makeTask()} onOpenSubtask={vi.fn()} />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('加载任务时间线失败');
    expect(container.textContent).toContain('重试加载');

    act(() => root.unmount());
  });

  it('WS2b: KanbanBoardPage keeps default active filter count at 0 and displays read-only subtitle', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <KanbanBoardPage
          hosts={[]}
          projects={[]}
          tasks={[makeTask({ status: 'running' })]}
          onOpenTask={vi.fn()}
          onOpenNewTask={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('自动随任务生命周期流转');
    expect(container.textContent).not.toContain('清除筛选');

    act(() => root.unmount());
  });

  it('S-3.1.3: attributes blockers through cycles in task order and routes each child and approval independently', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const onOpenTask = vi.fn();
    const onOpenApproval = vi.fn();
    const tasks = [
      makeTask({ id: 'parent', parentTaskId: 'leaf', status: 'running', queuedOffline: true }),
      makeTask({ id: 'middle', parentTaskId: 'parent', status: 'running' }),
      makeTask({ id: 'leaf', parentTaskId: 'middle', role: 'reviewer', title: '复核', status: 'waiting_approval' }),
      makeTask({ id: 'archived', parentTaskId: 'parent', lifecycleState: 'settled', status: 'waiting_approval' }),
      makeTask({ id: 'waiting', parentTaskId: 'parent', role: 'implementer', title: '实施', status: 'waiting_approval' }),
      makeTask({ id: 'ask', parentTaskId: 'parent', title: '提问', status: 'running' }),
      makeTask({ id: 'other', parentTaskId: 'missing', status: 'review' }),
    ];
    const approvals = [
      makeApproval({ id: 'a1', taskId: 'leaf', title: '第一单' }),
      makeApproval({ id: 'a2', taskId: 'leaf', title: '第二单' }),
      makeApproval({ id: 'a3', taskId: 'ask', category: 'user_question' }),
      makeApproval({ id: 'a4', taskId: 'archived' }),
      makeApproval({ id: 'a5', taskId: 'waiting', status: 'denied' }),
      makeApproval({ id: '', taskId: 'waiting' }),
    ];
    const render = (open?: typeof onOpenApproval) => act(() => {
      root.render(
        <KanbanBoardPage
          hosts={[]} projects={[]} tasks={[...tasks]} pendingApprovals={[...approvals]}
          onOpenTask={onOpenTask} onOpenApproval={open} onOpenNewTask={vi.fn()}
        />,
      );
    });
    try {
      render(onOpenApproval);
      const parent = container.querySelector('article')!;
      expect(container.querySelector('button button')).toBeNull();
      expect(parent.textContent).toContain('离线排队');
      expect(parent.textContent).toContain('阻塞子任务 · 3');
      const rows = () => Array.from(parent.querySelectorAll<HTMLElement>('.v4-kanban-blocker'));
      expect(rows()).toHaveLength(2);
      expect(rows()[0]!.textContent).toContain('审查者复核');
      expect(rows()[1]!.textContent).toContain('实施者实施');
      expect(rows()[1]!.querySelectorAll('button')).toHaveLength(1);
      act(() => {
        parent.querySelector('button')!.click();
        rows()[0]!.querySelector('button')!.click();
        rows()[0]!.querySelectorAll('button')[2]!.click();
        parent.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
      });
      expect(onOpenTask.mock.calls).toEqual([['parent'], ['leaf']]);
      expect(onOpenApproval.mock.calls).toEqual([['a2']]);
      render(onOpenApproval);
      expect(rows()[2]!.textContent).toContain('回答提问');
      act(() => rows()[2]!.querySelectorAll('button')[1]!.click());
      expect(onOpenApproval).toHaveBeenLastCalledWith('a3');
      render();
      expect(container.querySelector('.v4-kanban-approval')).toBeNull();
      expect(rows()).toHaveLength(3);
    } finally {
      act(() => root.unmount());
    }
  });

  it('S-3.1.3: shows direct approvals, keeps filtered cross-level blockers attributed, and renders no ghost blocker UI', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const onOpenTask = vi.fn();
    const onOpenApproval = vi.fn();
    const parent = makeTask({ id: 'parent', role: 'orchestrator', title: '总控任务', status: 'running' });
    const middle = makeTask({ id: 'middle', parentTaskId: 'parent', role: 'implementer', title: '中间实施', status: 'running' });
    const leaf = makeTask({ id: 'leaf', parentTaskId: 'middle', role: 'reviewer', title: '终审复核', status: 'plan_review' });
    const rootApproval = makeApproval({ id: 'root-apr', taskId: 'parent', title: '根任务审批' });
    const render = (tasks: TaskItem[], approvals: ApprovalItem[] = []) => act(() => {
      root.render(
        <KanbanBoardPage
          hosts={[]} projects={[]} tasks={tasks} pendingApprovals={approvals}
          onOpenTask={onOpenTask} onOpenApproval={onOpenApproval} onOpenNewTask={vi.fn()}
        />,
      );
    });
    try {
      render([makeTask({ id: 'solo', status: 'running' })]);
      expect(container.querySelector('.v4-kanban-blockers')).toBeNull();
      expect(container.querySelector('.v4-kanban-approval')).toBeNull();
      expect(container.textContent).not.toContain('阻塞子任务');

      render([parent, middle, leaf], [rootApproval]);
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="按角色筛选"]')!.click());
      act(() => {
        const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
          .find((button) => button.textContent?.includes('编排者'))!;
        option.click();
      });
      const cards = container.querySelectorAll<HTMLElement>('article.cc-kanban-card');
      expect(cards).toHaveLength(1);
      const parentCard = cards[0]!;
      expect(parentCard.textContent).toContain('阻塞子任务 · 1');
      const blocker = parentCard.querySelector<HTMLElement>('.v4-kanban-blocker')!;
      expect(blocker.textContent).toContain('审查者');
      expect(blocker.textContent).toContain('终审复核');
      expect(blocker.textContent).toContain('计划待确认');
      expect(blocker.querySelectorAll('button')).toHaveLength(1);

      const direct = Array.from(parentCard.children).find((el) => el.classList.contains('v4-kanban-approval')) as HTMLButtonElement;
      expect(direct.getAttribute('aria-label')).toContain('root-apr');
      act(() => direct.click());
      expect(onOpenApproval).toHaveBeenCalledWith('root-apr');
      expect(onOpenTask).not.toHaveBeenCalled();
      act(() => blocker.querySelector('button')!.click());
      expect(onOpenTask).toHaveBeenCalledWith('leaf');
    } finally {
      act(() => root.unmount());
    }
  });

  it('WS0: useModalFocus restores trigger focus on close and honors canClose on Escape', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const [canClose, setCanClose] = useState(false);
      const cardRef = useRef<HTMLDivElement | null>(null);
      useModalFocus({
        open,
        containerRef: cardRef,
        canClose,
        onClose: () => setOpen(false),
      });
      return (
        <div>
          <button type="button" data-testid="trigger" onClick={() => setOpen(true)}>
            打开
          </button>
          <button type="button" data-testid="unlock" onClick={() => setCanClose(true)}>
            解锁
          </button>
          {open && (
            <div className="v3-modal-backdrop">
              <div ref={cardRef} className="v3-modal-card" tabIndex={-1}>
                <button type="button" data-testid="inside">
                  内部按钮
                </button>
              </div>
            </div>
          )}
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });
    expect(container.querySelector('[data-testid="inside"]')).toBeTruthy();

    // Locked modal ignores Escape
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="inside"]')).toBeTruthy();

    // Unlock and press Escape -> closes and restores focus to trigger
    const unlock = container.querySelector<HTMLButtonElement>('[data-testid="unlock"]')!;
    act(() => {
      unlock.click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="inside"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    act(() => root.unmount());
  });

  it('WS0: useModalFocus auto-focuses the first interactive element or preferred selector on open and ignores IME-composing Escape', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const onClose = vi.fn();
    function FocusHarness({ preferred = false }: { preferred?: boolean }) {
      const cardRef = useRef<HTMLDivElement | null>(null);
      useModalFocus({
        open: true,
        containerRef: cardRef,
        onClose,
        initialFocusSelector: preferred ? '[data-testid="preferred-btn"]' : undefined,
      });
      return (
        <div className="v3-modal-backdrop">
          <div ref={cardRef} className="v3-modal-card" tabIndex={-1}>
            <button type="button" disabled data-testid="disabled-btn">
              禁用按钮
            </button>
            <button type="button" data-testid="first-btn">
              首交互按钮
            </button>
            <button type="button" data-testid="preferred-btn">
              首选按钮
            </button>
          </div>
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<FocusHarness />);
      });
      const firstBtn = container.querySelector<HTMLButtonElement>('[data-testid="first-btn"]')!;
      expect(document.activeElement).toBe(firstBtn);

      const imeComposing = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeComposing, 'isComposing', { value: true });
      const imeKeyCode = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeKeyCode, 'keyCode', { value: 229 });
      act(() => {
        window.dispatchEvent(imeComposing);
        window.dispatchEvent(imeKeyCode);
      });
      expect(onClose).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }

    const preferredContainer = document.createElement('div');
    document.body.appendChild(preferredContainer);
    const preferredRoot = createRoot(preferredContainer);
    try {
      act(() => {
        preferredRoot.render(<FocusHarness preferred />);
      });
      const preferredBtn =
        preferredContainer.querySelector<HTMLButtonElement>('[data-testid="preferred-btn"]')!;
      expect(document.activeElement).toBe(preferredBtn);
    } finally {
      act(() => preferredRoot.unmount());
      preferredContainer.remove();
    }
  });

  it('WS5: AutomationsUsagePage validates 5-field cron ranges/steps identically to Cloud and localizes all automation run statuses', () => {
    expect(isValidFiveFieldCron('0 9 * * *')).toBe(true);
    expect(isValidFiveFieldCron('*/15 9-18 1,15 1-12 0-7')).toBe(true);
    expect(isValidFiveFieldCron('5/15 * * * 7')).toBe(true);
    expect(isValidFiveFieldCron('@once')).toBe(false);
    expect(isValidFiveFieldCron('60 * * * *')).toBe(false);
    expect(isValidFiveFieldCron('0 24 * * *')).toBe(false);
    expect(isValidFiveFieldCron('0 9 32 * *')).toBe(false);
    expect(isValidFiveFieldCron('0 9 * 13 *')).toBe(false);
    expect(isValidFiveFieldCron('0 9 * * 8')).toBe(false);
    expect(isValidFiveFieldCron('30-10 * * * *')).toBe(false);
    expect(isValidFiveFieldCron('*/0 * * * *')).toBe(false);

    const backendStatuses = [
      'dispatched',
      'revived',
      'woken',
      'completed_target',
      'healthy_running',
      'healthy_waiting_subtasks',
      'skipped_busy',
      'queued_offline',
      'skipped_offline',
      'skipped_backoff',
      'skipped_waiting_human',
      'skipped_user_interrupted',
      'skipped_terminal',
      'skipped_missing_target',
      'failed',
    ];
    for (const st of backendStatuses) {
      const label = formatAutomationRunStatus(st);
      expect(label.startsWith('状态：')).toBe(false);
    }
  });

  it('WS5: RightInspectorDock isolates child Git menu & busy Rewind confirm Escape in capture phase without dismissing parent mobile drawer', async () => {
    const sampleCheckpoint = {
      id: 'ck_1',
      taskId: 'task_1',
      sessionId: 'ses_1',
      turnSeq: 1,
      refName: 'refs/cc-agent/checkpoints/1',
      baseCommit: 'abc1234',
      label: '首轮快照',
      authoredFiles: ['src/index.ts'],
      additions: 4,
      deletions: 1,
      status: 'captured',
      createdAt: NOW_ISO,
    };
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({ files: [], totalAdditions: 0, totalDeletions: 0 });
    vi.spyOn(tasksApi, 'listCheckpoints').mockResolvedValue({ items: [sampleCheckpoint] });
    let resolveRewind!: () => void;
    vi.spyOn(tasksApi, 'rewind').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRewind = () =>
            resolve({
              ok: true,
              restoredFiles: false,
              checkpointId: 'ck_1',
              turnSeq: 1,
              commitSha: 'abc1234',
            } as unknown as Awaited<ReturnType<typeof tasksApi.rewind>>);
        }),
    );

    const parentDrawerDismissSpy = vi.fn();
    const onParentBubbleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        parentDrawerDismissSpy();
      }
    };
    window.addEventListener('keydown', onParentBubbleEscape);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            activeTab="diff"
            onTabChange={vi.fn()}
            onCollapse={vi.fn()}
            checkpoints={[sampleCheckpoint]}
            target={{
              kind: 'task',
              task: makeTask({ status: 'review', mode: 'worktree' }),
              detail: null,
              project: {
                id: 'p1',
                hostId: 'h1',
                name: 'cc-agent',
                repoPath: '/repo',
                defaultBranch: 'main',
                safeCommands: [],
                createdAt: NOW_ISO,
              },
            }}
            hosts={[]}
            selectedHostId="h1"
            tasks={[]}
            ws={null}
            theme="dark"
            onSelectHost={vi.fn()}
            onRefreshDetail={async () => {}}
            onOpenFullDiff={vi.fn()}
            onSelectTask={vi.fn()}
          />,
        );
        await Promise.resolve();
      });

      const gitBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-haspopup') === 'menu' && b.textContent?.includes('Git'),
      ) as HTMLButtonElement;
      expect(gitBtn).toBeTruthy();
      act(() => {
        gitBtn.focus();
        gitBtn.click();
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-diff-git-popover')).toBeNull();
      expect(parentDrawerDismissSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(gitBtn);

      act(() => {
        gitBtn.click();
      });
      const openRewindItem = Array.from(container.querySelectorAll('.v3-diff-git-popover button')).find((b) =>
        b.textContent?.includes('检查点与回退'),
      ) as HTMLButtonElement;
      act(() => {
        openRewindItem.click();
      });
      const armRewindBtn = container.querySelector('.v3-rewind-trigger-btn') as HTMLButtonElement;
      act(() => {
        armRewindBtn.click();
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();

      const confirmDangerBtn = Array.from(container.querySelectorAll('.v3-rewind-confirm button')).find(
        (b) => b.className.includes('danger') || b.textContent?.includes('回退'),
      ) as HTMLButtonElement;
      act(() => {
        confirmDangerBtn.click();
      });

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();
      expect(parentDrawerDismissSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolveRewind();
        await Promise.resolve();
      });
    } finally {
      window.removeEventListener('keydown', onParentBubbleEscape);
      act(() => root.unmount());
    }
  });

  it('WS5: DharmaWoodenFishWidget Sutra Scroll Reader captures Escape without leaking to parent window handlers, guards IME composition, and restores trigger focus', () => {
    vi.useFakeTimers();
    localStorage.clear();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const parentEscapeSpy = vi.fn();
    const onParentKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        parentEscapeSpy();
      }
    };
    window.addEventListener('keydown', onParentKey);

    try {
      act(() => {
        root.render(<DharmaWoodenFishWidget variant="dunhuang" beatIntervalMs={3200} />);
      });

      const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
      act(() => {
        sealBtn.focus();
        sealBtn.click();
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      const ch1Btn = container.querySelector('.dharma-sp-ch-btn') as HTMLButtonElement;
      act(() => {
        ch1Btn.focus();
      });
      expect(document.activeElement).toBe(ch1Btn);

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }),
        );
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeTruthy();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-testid="dharma-sutra-popover"]')).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(sealBtn);
    } finally {
      window.removeEventListener('keydown', onParentKey);
      act(() => root.unmount());
      localStorage.clear();
      vi.useRealTimers();
    }
  });

  async function mockWorkbench(tasks: TaskItem[], approvals: ApprovalItem[] = []) {
    // The terminal probes Canvas support when the workbench modules load in jsdom.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const { App } = await import('../../App');
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    vi.spyOn(WsSupervisor.prototype, 'connect').mockImplementation(() => {});
    vi.spyOn(authApi, 'status').mockResolvedValue({
      bootstrapped: true, authenticated: true, cfAccessEnabled: false, csrfToken: null,
      user: {
        id: 'u1', username: 'user', displayName: '用户', createdAt: NOW_ISO,
        preferences: { theme: 'light', defaultCloneRootWindows: '', defaultCloneRootMac: '', dndEnabled: false, dndStart: '23:00', dndEnd: '08:00' },
      },
    });
    vi.spyOn(hostsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(projectsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(approvalsApi, 'list').mockResolvedValue({ items: approvals });
    vi.spyOn(externalApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(quotasApi, 'get').mockResolvedValue({ items: [], groups: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(tasksApi, 'list').mockResolvedValue({ items: tasks });
    vi.spyOn(tasksApi, 'detail').mockImplementation(async (id) => ({
      task: tasks.find((task) => task.id === id)!,
      sessions: [], events: [], approvals: [], artifacts: [], comments: [], switches: [], queueItems: [], checkpoints: [],
    }));
    return App;
  }

  it.each([320, 375])('S-3.1.3: allows vertical swipes inside an expanded board column at %ipx', async (width) => {
    const parent = makeTask({ status: 'running' });
    const children = Array.from({ length: 8 }, (_, i) =>
      makeTask({ id: `child-${i}`, parentTaskId: parent.id, status: 'waiting_approval' }),
    );
    const approvals = children.map((child, i) =>
      makeApproval({ id: `approval-${i}`, taskId: child.id, title: `审批单 ${i + 1}` }),
    );
    const App = await mockWorkbench([parent, ...children], approvals);
    vi.stubGlobal('innerWidth', width);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<App />); });
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="任务看板"]')!.click());
      expect(container.querySelector('[aria-label="筛选看板任务"]')?.getAttribute('aria-expanded')).toBe('false');
      const list = container.querySelector<HTMLElement>('[data-testid="kanban-col-running"] .v4-kanban-col-list')!;
      act(() => list.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click());
      const actions = list.querySelectorAll<HTMLButtonElement>('.v4-kanban-approval');
      expect(actions).toHaveLength(8);

      // jsdom has no layout or native scrolling. Only the inner list has scroll room.
      Object.defineProperties(list, { clientHeight: { value: 300 }, scrollHeight: { value: 900 } });
      const touch = (type: string, clientY: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: [{ clientX: 100, clientY }] });
        return actions[0]!.dispatchEvent(event);
      };
      touch('touchstart', 260);
      expect(touch('touchmove', 120)).toBe(true);
      list.scrollTop = list.scrollHeight - list.clientHeight;
      expect(touch('touchmove', 80)).toBe(false);
      act(() => actions[7]!.click());
      expect(container.querySelector('[aria-label="审批弹层"]')?.textContent).toContain(approvals[7]!.title);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.1.3: keeps the board open across approval retries and remote receipts, then opens files in the owning task', async () => {
    const parent = makeTask({ status: 'running' });
    const child = makeTask({ id: 'child', parentTaskId: parent.id, status: 'waiting_approval' });
    const first = makeApproval({ id: 'first', taskId: child.id, title: '构建' });
    const second = makeApproval({ id: 'second', taskId: child.id, title: '发布' });
    const file = makeApproval({ id: 'file', taskId: child.id, title: '修改文件', filePath: 'src/child.ts' });
    const App = await mockWorkbench([parent, child], [first, second, file]);
    const decide = vi.spyOn(approvalsApi, 'decide')
      .mockRejectedValueOnce(new ApiError(504, 'HTTP 504'))
      .mockRejectedValueOnce(new ApiError(409, 'Approval already resolved'))
      .mockResolvedValueOnce({ ok: true, status: 'allowed' });
    const readFile = vi.spyOn(tasksApi, 'readFile').mockResolvedValue({
      path: file.filePath!, content: 'file', size: 4, truncated: false,
    });
    vi.spyOn(tasksApi, 'updateLifecycle').mockResolvedValue(child);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const board = () => container.querySelector<HTMLElement>('[data-testid="kanban-board"]')!;
    const sheet = () => container.querySelector<HTMLElement>('[aria-label="审批弹层"]')!;
    const action = (id: string) => board().querySelector<HTMLButtonElement>(`article .v4-kanban-approval[aria-label$=" · ${id}"]`)!;
    const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    try {
      await act(async () => { root.render(<App />); });
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="任务看板"]')!.click());
      const trigger = action('second');
      act(() => trigger.click());
      expect(sheet().textContent).toContain('发布');
      act(() => sheet().querySelector<HTMLButtonElement>('[data-approval-note-toggle]')!.click());
      act(() => { escape(); });
      expect(sheet().querySelector('input')).toBeNull();
      act(() => { escape(); });
      expect(sheet()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      act(() => trigger.click());
      act(() => sheet().querySelector<HTMLButtonElement>('[data-approval-note-toggle]')!.click());
      const note = sheet().querySelector<HTMLInputElement>('input')!;
      act(() => editPlanField(note, '等待确认'));
      const submit = () => sheet().querySelector<HTMLButtonElement>('.v3-approval-note-row button')!.click();
      await act(async () => submit());
      expect(note.value).toBe('等待确认');
      expect(decide).toHaveBeenCalledWith('second', 'deny_with_note', '等待确认');
      vi.mocked(approvalsApi.list).mockResolvedValue({ items: [
        first, { ...second, status: 'denied', decisionNote: '已在远端/桌面端处理' }, file,
      ] });
      await act(async () => submit());
      expect(sheet().textContent).toContain('已在远端处理');
      expect(action('second')).toBeNull();
      act(() => { escape(); });
      expect(board().contains(document.activeElement)).toBe(true);
      act(() => action('first').click());
      vi.mocked(approvalsApi.list).mockResolvedValue({ items: [file] });
      await act(async () => sheet().querySelector<HTMLButtonElement>('.v3-approval-actions .cc-btn-primary')!.click());
      expect(decide).toHaveBeenLastCalledWith('first', 'allow_once', undefined);
      expect(sheet()).toBeNull();
      expect(action('first')).toBeNull();
      act(() => action('file').click());
      await act(async () => sheet().querySelector<HTMLButtonElement>('.cc-md-file-chip')!.click());
      expect(board()).toBeNull();
      expect(sheet()).toBeNull();
      expect(readFile).toHaveBeenCalledWith(child.id, file.filePath);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.1.3: busy-locks a board-launched ApprovalSheet and restores card focus after the decision', async () => {
    const parent = makeTask({ id: 'parent', status: 'running' });
    const child = makeTask({ id: 'child', parentTaskId: 'parent', status: 'waiting_approval' });
    const approval = makeApproval({ id: 'busy-apr', taskId: 'child', title: '构建产物', filePath: 'src/out.ts' });
    const App = await mockWorkbench([parent, child], [approval]);
    let resolveDecide!: (res: { ok: true; status: string }) => void;
    const decide = vi.spyOn(approvalsApi, 'decide').mockImplementation(
      () => new Promise((resolve) => { resolveDecide = resolve; }),
    );
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const board = () => container.querySelector<HTMLElement>('[data-testid="kanban-board"]')!;
    const sheet = () => container.querySelector<HTMLElement>('[aria-label="审批弹层"]')!;
    try {
      await act(async () => { root.render(<App />); });
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="任务看板"]')!.click());
      act(() => board().querySelector<HTMLButtonElement>('.v4-kanban-approval')!.click());
      expect(sheet().querySelector('button.cc-md-file-chip')).toBeTruthy();

      const allow = sheet().querySelector<HTMLButtonElement>('.v3-approval-actions .cc-btn-primary')!;
      act(() => allow.click());
      expect(decide).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledWith('busy-apr', 'allow_once', undefined);
      expect(sheet().querySelector<HTMLButtonElement>('.v3-modal-close-btn')!.disabled).toBe(true);
      expect(sheet().querySelector('button.cc-md-file-chip')).toBeNull();
      expect(sheet().querySelector('.cc-md-file-chip')?.tagName).toBe('SPAN');
      allow.click();
      expect(decide).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        sheet().click();
      });
      expect(sheet()).toBeTruthy();

      vi.mocked(approvalsApi.list).mockResolvedValue({ items: [{ ...approval, status: 'allowed', resolvedAt: NOW_ISO }] });
      await act(async () => { resolveDecide({ ok: true, status: 'allowed' }); });
      expect(sheet()).toBeNull();
      expect(board().querySelector('.v4-kanban-approval')).toBeNull();
      expect(document.activeElement).toBe(board().querySelector('article .v4-kanban-card-open'));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.1.3: closes a board approval sheet with a truthful toast when a conflict refresh drops it', async () => {
    const parent = makeTask({ id: 'parent', status: 'running' });
    const child = makeTask({ id: 'child', parentTaskId: 'parent', status: 'waiting_approval' });
    const approval = makeApproval({ id: 'gone-apr', taskId: 'child', title: '已删除审批' });
    const App = await mockWorkbench([parent, child], [approval]);
    vi.spyOn(approvalsApi, 'decide').mockRejectedValueOnce(new ApiError(409, 'Approval not found'));
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const board = () => container.querySelector<HTMLElement>('[data-testid="kanban-board"]')!;
    const sheet = () => container.querySelector<HTMLElement>('[aria-label="审批弹层"]')!;
    try {
      await act(async () => { root.render(<App />); });
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="任务看板"]')!.click());
      const parentCard = board().querySelector<HTMLElement>('article.cc-kanban-card')!;
      act(() => parentCard.querySelector<HTMLButtonElement>('.v4-kanban-approval')!.click());
      expect(sheet().textContent).toContain('已删除审批');

      vi.mocked(approvalsApi.list).mockResolvedValue({ items: [] });
      await act(async () => sheet().querySelector<HTMLButtonElement>('.v3-approval-actions .cc-btn-primary')!.click());
      expect(sheet()).toBeNull();
      expect(board().querySelector('.v4-kanban-approval')).toBeNull();
      expect(container.querySelector('.v3-toast-host')?.textContent).toContain('审批已从最新列表移除');
      expect(document.activeElement).toBe(parentCard.querySelector('.v4-kanban-card-open'));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.1.3: syncs an open board approval receipt from WS refresh and unwinds Escape layers with focus restoration', async () => {
    const parent = makeTask({ id: 'parent', status: 'running' });
    const child = makeTask({ id: 'child', parentTaskId: 'parent', status: 'waiting_approval' });
    const approval = makeApproval({ id: 'ws-apr', taskId: 'child', title: '部署确认' });
    const App = await mockWorkbench([parent, child], [approval]);
    const activeFrameListeners = new Set<Parameters<WsSupervisor['onFrame']>[0]>();
    const origOnFrame = WsSupervisor.prototype.onFrame;
    vi.spyOn(WsSupervisor.prototype, 'onFrame').mockImplementation(function (
      this: WsSupervisor,
      listener: Parameters<WsSupervisor['onFrame']>[0],
    ) {
      activeFrameListeners.add(listener);
      const unsubscribe = origOnFrame.call(this, listener);
      return () => {
        activeFrameListeners.delete(listener);
        return unsubscribe();
      };
    });
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const board = () => container.querySelector<HTMLElement>('[data-testid="kanban-board"]')!;
    const sheet = () => container.querySelector<HTMLElement>('[aria-label="审批弹层"]')!;
    try {
      await act(async () => { root.render(<App />); });
      const boardTrigger = container.querySelector<HTMLButtonElement>('[aria-label="任务看板"]')!;
      boardTrigger.focus();
      act(() => boardTrigger.click());
      const parentCard = board().querySelector<HTMLElement>('article.cc-kanban-card')!;
      act(() => parentCard.querySelector<HTMLButtonElement>('.v4-kanban-approval')!.click());
      expect(sheet().textContent).toContain('部署确认');

      vi.mocked(approvalsApi.list).mockResolvedValue({
        items: [{ ...approval, status: 'denied', decisionNote: 'approval_resolved_remotely', resolvedAt: NOW_ISO }],
      });
      expect(activeFrameListeners.size).toBeGreaterThan(0);
      act(() => {
        const frame = createWSFrame('approval.updated', { taskId: child.id });
        for (const listener of activeFrameListeners) listener(frame);
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 420)); });

      expect(sheet().textContent).toContain('已在远端处理');
      expect(sheet().querySelector('.v3-approval-actions')).toBeNull();
      expect(board().querySelector('.v4-kanban-approval')).toBeNull();
      expect(parentCard.querySelector('.v4-kanban-blocker')?.textContent).toContain('待审批');

      act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      expect(sheet()).toBeNull();
      expect(board()).toBeTruthy();
      expect(document.activeElement).toBe(parentCard.querySelector('.v4-kanban-card-open'));

      act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      expect(container.querySelector('[data-testid="kanban-board"]')).toBeNull();
      expect(document.activeElement).toBe(boardTrigger);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.2.2: guards plan modal exits and switches while editing or refreshing, including same-tick Escape', async () => {
    const App = await mockWorkbench([makeTask()]);
    let failRefresh!: (err: Error) => void;
    const load = vi.spyOn(tasksApi, 'getPlan').mockResolvedValue(makePlan());
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const modal = () => container.querySelector<HTMLElement>('[aria-label="二级视图"]')!;
    const button = (label: string) => Array.from(modal().querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
    const escape = (keyCode = 27) => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode, bubbles: true, cancelable: true }));
    const switchView = () => window.dispatchEvent(new Event('cc-agent:open-subscriptions'));
    const prompt = () => document.querySelector('.v3-confirm-modal-backdrop');
    try {
      await act(async () => { root.render(<App />); });
      await act(async () => {
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '确认计划')!.click();
      });
      load.mockClear();
      load.mockImplementationOnce(() => new Promise((_, reject) => { failRefresh = reject; }));
      const dependency = modal().querySelectorAll<HTMLInputElement>('input[placeholder="如 1, 2"]')[1]!;
      act(() => editPlanField(dependency, '1, '));
      expect(modal().textContent).toContain('有未保存修改');
      act(() => { escape(229); });
      expect(prompt()).toBeNull();
      act(() => { escape(); });
      expect(prompt()?.textContent).toContain('放弃未保存的计划草稿');
      act(() => { escape(); });
      expect(prompt()).toBeNull();
      expect(dependency.value).toBe('1, ');
      act(() => modal().click());
      expect(prompt()?.textContent).toContain('放弃未保存的计划草稿');
      act(() => { escape(229); });
      expect(prompt()).toBeTruthy();
      act(() => { escape(); });
      expect(prompt()).toBeNull();
      act(() => modal().querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
      expect(prompt()?.textContent).toContain('放弃未保存的计划草稿');
      act(() => {
        prompt()!.querySelector<HTMLButtonElement>('.v3-confirm-modal-foot .cc-btn-ghost')!.click();
      });
      expect(prompt()).toBeNull();
      expect(dependency.value).toBe('1, ');
      act(() => button('刷新').click());
      expect(load).not.toHaveBeenCalled();
      act(() => {
        const refresh = button('并刷新');
        refresh.click();
        refresh.click();
        escape();
        switchView();
      });
      expect(load).toHaveBeenCalledTimes(1);
      expect(prompt()).toBeNull();
      expect(modal().querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.disabled).toBe(true);
      await act(async () => { failRefresh(new ApiError(504, 'HTTP 504')); });
      expect(dependency.value).toBe('1, ');
      expect(modal().textContent).toContain('超时');
      await act(async () => { button('重试').click(); });
      expect(load).toHaveBeenCalledTimes(2);
      expect(dependency.value).toBe('1');
      const feedback = modal().querySelectorAll<HTMLTextAreaElement>('textarea')[2]!;
      act(() => editPlanField(feedback, '补充验证'));
      act(() => { switchView(); });
      expect(prompt()?.textContent).toContain('放弃草稿并切换');
      act(() => { escape(); });
      expect(feedback.value).toBe('补充验证');
      act(() => { switchView(); });
      act(() => prompt()!.querySelector<HTMLButtonElement>('.cc-btn-danger')!.click());
      expect(modal().textContent).not.toContain('经理执行计划');
      expect(modal().querySelector('textarea')).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('routes the global ⌘, shortcut through SettingsModal dirty-state protection instead of dropping edits', async () => {
    const App = await mockWorkbench([]);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const dialog = () => container.querySelector<HTMLElement>('[aria-label="设置与宿主机控制"]');
    const pressSettingsShortcut = () =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: ',',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    try {
      await act(async () => { root.render(<App />); });
      // Clean open -> shortcut toggles open; clean close -> shortcut closes normally.
      act(() => { pressSettingsShortcut(); });
      expect(dialog()).toBeTruthy();
      act(() => { pressSettingsShortcut(); });
      expect(dialog()).toBeNull();

      // Re-open, edit a preference, then press ⌘, -> must surface discard confirmation, keeping modal mounted.
      act(() => { pressSettingsShortcut(); });
      const dndCheckbox = container.querySelector<HTMLInputElement>('#dnd-toggle')!;
      expect(dndCheckbox).toBeTruthy();
      act(() => { dndCheckbox.click(); });
      act(() => { pressSettingsShortcut(); });
      expect(dialog()).toBeTruthy();
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')?.textContent).toContain(
        '放弃当前未保存的设置？',
      );
      const stayBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('.v3-confirm-modal-backdrop button'),
      ).find((b) => b.textContent?.includes('留在此页'))!;
      act(() => { stayBtn.click(); });
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
      expect(dialog()).toBeTruthy();
      expect(container.querySelector<HTMLInputElement>('#dnd-toggle')!.checked).toBe(true);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('S-3.2.2: shares the 0ms lock across actions, retries only the failed request, and isolates task changes', async () => {
    vi.useFakeTimers();
    const load = vi.spyOn(tasksApi, 'getPlan').mockResolvedValue(makePlan());
    const update = vi.spyOn(tasksApi, 'updatePlan').mockResolvedValue({ ok: true, id: 'plan_1', status: 'pending_review', steps: makePlan().plan!.steps });
    let failDispatch!: (err: Error) => void;
    const approve = vi.spyOn(tasksApi, 'approvePlan')
      .mockImplementationOnce(() => new Promise((_, reject) => { failDispatch = reject; }))
      .mockResolvedValue({ ok: true, planId: 'plan_1', status: 'approved', dispatchedSubtaskIds: ['sub_1'] });
    const reject = vi.spyOn(tasksApi, 'rejectPlan').mockRejectedValue(new ApiError(503, 'Host offline'));
    const onOpenSubtask = vi.fn();
    const onBack = vi.fn();
    const onBusyChange = vi.fn();
    const onPlanChanged = vi.fn(async () => {});
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const render = (id: string) => root.render(
      <PlanApprovalPage task={makeTask({ id })} {...{ onBack, onOpenSubtask, onBusyChange, onPlanChanged }} />,
    );
    const button = (label: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
    try {
      await act(async () => { render('task_1'); });
      const feedback = container.querySelectorAll<HTMLTextAreaElement>('textarea')[2]!;
      act(() => editPlanField(feedback, '补充测试'));
      act(() => button('查看子任务 sub_1').click());
      act(() => button('查看子任务 sub_2').click());
      expect(onOpenSubtask).not.toHaveBeenCalled();
      act(() => button('并查看子任务').click());
      expect(onOpenSubtask).toHaveBeenCalledWith('sub_2');
      await act(async () => { button('退回修改').click(); });
      expect(container.textContent).toContain('离线');
      expect(feedback.value).toBe('补充测试');
      await act(async () => { button('重试').click(); });
      expect(reject).toHaveBeenCalledTimes(2);
      act(() => button('确认并派发').click());
      await act(async () => {
        const dispatch = button('再次点击确认派发');
        dispatch.click();
        dispatch.click();
        button('仅保存修改').click();
        button('退回修改').click();
        expect(onBusyChange).toHaveBeenLastCalledWith(true);
      });
      expect(update).toHaveBeenCalledTimes(1);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(reject).toHaveBeenCalledTimes(2);
      expect(button('返回工作台').disabled).toBe(true);
      act(() => { vi.advanceTimersByTime(149); });
      expect(container.querySelector('.cc-btn-spinner')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(container.textContent).toContain('正在确认并派发');
      await act(async () => { failDispatch(new ApiError(503, 'Host offline')); });
      expect(onBusyChange).toHaveBeenLastCalledWith(false);
      expect(feedback.value).toBe('补充测试');
      load.mockRejectedValueOnce(new ApiError(504, 'HTTP 504'));
      await act(async () => { button('重试').click(); });
      expect(update).toHaveBeenCalledTimes(1);
      expect(approve).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('审批已提交，刷新计划失败');
      expect(feedback.value).toBe('补充测试');
      load.mockResolvedValueOnce({ ...makePlan(), plan: { ...makePlan().plan!, status: 'approved' } });
      await act(async () => { button('重试').click(); });
      expect(approve).toHaveBeenCalledTimes(2);
      expect(onPlanChanged).toHaveBeenCalledTimes(1);
      let resolveOld!: (data: TaskPlanResponse) => void;
      load.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
        .mockResolvedValueOnce(makePlan('task_2'));
      act(() => button('刷新').click());
      await act(async () => { render('task_2'); });
      const title = container.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => editPlanField(title, '任务二草稿'));
      await act(async () => { resolveOld(makePlan()); });
      expect(title.value).toBe('任务二草稿');
      expect(container.textContent).toContain('有未保存修改');
      expect(onBusyChange).toHaveBeenLastCalledWith(false);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('S-3.2.2: empty step plan disables save/approve with explicit hints while keeping reject available after feedback', async () => {
    vi.spyOn(tasksApi, 'getPlan').mockResolvedValue({
      plan: {
        id: 'plan_empty', taskId: 'task_1', status: 'pending_review', feedbackNote: null,
        createdAt: NOW_ISO, updatedAt: NOW_ISO, steps: [],
      },
      subtasks: [],
    });
    const update = vi.spyOn(tasksApi, 'updatePlan').mockResolvedValue({
      ok: true, id: 'plan_empty', status: 'pending_review', steps: [],
    });
    const approve = vi.spyOn(tasksApi, 'approvePlan').mockResolvedValue({
      ok: true, planId: 'plan_empty', status: 'approved', dispatchedSubtaskIds: [],
    });
    const reject = vi.spyOn(tasksApi, 'rejectPlan').mockResolvedValue({
      ok: true, planId: 'plan_empty', status: 'rejected',
    });
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const matching = (label: string) =>
      Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes(label));
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    try {
      await act(async () => {
        root.render(<PlanApprovalPage task={makeTask()} onOpenSubtask={vi.fn()} onPlanChanged={vi.fn(async () => {})} />);
        await flush();
      });
      expect(container.textContent).toContain('计划步骤为空');
      expect(container.textContent).toContain('暂无步骤，无法派发');
      expect(container.querySelector('.cc-plan-mobile-sticky-bar')?.textContent).toContain('暂无步骤');
      const approveBtns = matching('确认并派发');
      const saveBtns = matching('保存修改');
      expect(approveBtns).toHaveLength(2);
      expect(saveBtns).toHaveLength(2);
      expect(approveBtns.every((b) => b.disabled)).toBe(true);
      expect(saveBtns.every((b) => b.disabled)).toBe(true);
      act(() => {
        approveBtns[0]!.click();
        saveBtns[0]!.click();
      });
      expect(update).not.toHaveBeenCalled();
      expect(approve).not.toHaveBeenCalled();
      const feedback = container.querySelector<HTMLTextAreaElement>('.cc-plan-sidebar textarea')!;
      act(() => editPlanField(feedback, '请补充可执行步骤'));
      const rejectBtn = matching('退回修改')[0]!;
      expect(rejectBtn.disabled).toBe(false);
      await act(async () => {
        rejectBtn.click();
        await flush();
      });
      expect(reject).toHaveBeenCalledWith('task_1', '请补充可执行步骤', NOW_ISO);
      expect(update).not.toHaveBeenCalled();
      expect(approve).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('S-3.2.2: retries only the failed save/reload/notify phase and preserves drafts across 503/504 failures', async () => {
    const basePlan = makePlan();
    let storedSteps = structuredClone(basePlan.plan!.steps);
    let currentStatus: 'pending_review' | 'approved' = 'pending_review';
    const load = vi.spyOn(tasksApi, 'getPlan').mockImplementation(async () => ({
      plan: { ...basePlan.plan!, status: currentStatus, steps: structuredClone(storedSteps) },
      subtasks: [],
    }));
    const update = vi.spyOn(tasksApi, 'updatePlan')
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockImplementation(async (_taskId, nextSteps) => {
        storedSteps = structuredClone(nextSteps);
        return { ok: true, id: 'plan_1', status: currentStatus, steps: nextSteps };
      });
    const approve = vi.spyOn(tasksApi, 'approvePlan').mockImplementation(async () => {
      currentStatus = 'approved';
      return { ok: true, planId: 'plan_1', status: 'approved', dispatchedSubtaskIds: ['sub_1'] };
    });
    const onPlanChanged = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new ApiError(504, 'HTTP 504'))
      .mockResolvedValue(undefined);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    try {
      await act(async () => {
        root.render(<PlanApprovalPage task={makeTask()} onOpenSubtask={vi.fn()} onPlanChanged={onPlanChanged} />);
        await flush();
      });
      const title = container.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => editPlanField(title, '接口鉴权重写'));
      await act(async () => {
        button('仅保存修改').click();
        await flush();
      });
      expect(update).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('保存计划失败');
      expect(container.textContent).toContain('离线');
      expect(title.value).toBe('接口鉴权重写');
      expect(load).toHaveBeenCalledTimes(1);
      await act(async () => {
        button('重试').click();
        await flush();
      });
      expect(update).toHaveBeenCalledTimes(2);
      expect(load).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('已保存计划步骤修改');
      expect(container.querySelector<HTMLInputElement>('input.cc-input')!.value).toBe('接口鉴权重写');
      act(() => button('确认并派发').click());
      await act(async () => {
        button('再次点击确认派发').click();
        await flush();
      });
      expect(update).toHaveBeenCalledTimes(3);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(3);
      expect(onPlanChanged).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('审批已提交，刷新工作台失败');
      expect(container.textContent).toContain('步骤配置仅支持只读查看');
      await act(async () => {
        button('重试').click();
        await flush();
      });
      expect(update).toHaveBeenCalledTimes(3);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(3);
      expect(onPlanChanged).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('刷新工作台失败');
      expect(container.textContent).toContain('计划已确认');
    } finally {
      act(() => root.unmount());
    }
  });

  it('WS6: PlanApprovalPage diagnoses invalid dependency inputs, guards dirty back navigation, recovers from partial approve failure, and locks approved plans read-only', async () => {
    let currentPlanStatus: 'pending_review' | 'rejected' | 'approved' = 'pending_review';
    const initialSteps: PlanStepItem[] = [
      { stepNo: 1, title: '后端接口', role: 'implementer', harness: 'codex', model: 'gpt-5.4', goal: '实现 API', dependsOn: [], subtaskId: 'sub_alpha_12345' },
      { stepNo: 2, title: '前端联调', role: 'reviewer', harness: 'claude', model: 'sonnet', goal: '组件验收', dependsOn: [1] },
    ];
    let storedSteps = structuredClone(initialSteps);

    vi.spyOn(tasksApi, 'getPlan').mockImplementation(async () => ({
      plan: {
        id: 'plan_ws6',
        taskId: 'task_1',
        status: currentPlanStatus,
        feedbackNote: null,
        steps: structuredClone(storedSteps),
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      subtasks: [],
    }));
    const updateSpy = vi.spyOn(tasksApi, 'updatePlan').mockImplementation(async (_id, nextSteps) => {
      storedSteps = structuredClone(nextSteps);
      return { ok: true, planId: 'plan_ws6' } as unknown as Awaited<ReturnType<typeof tasksApi.updatePlan>>;
    });
    const rejectSpy = vi.spyOn(tasksApi, 'rejectPlan').mockImplementation(async () => {
      currentPlanStatus = 'rejected';
      return { ok: true, planId: 'plan_ws6', status: 'rejected' } as unknown as Awaited<ReturnType<typeof tasksApi.rejectPlan>>;
    });
    const approveSpy = vi
      .spyOn(tasksApi, 'approvePlan')
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockImplementationOnce(async () => {
        currentPlanStatus = 'approved';
        return {
          ok: true,
          planId: 'plan_ws6',
          status: 'approved',
          dispatchedSubtaskIds: ['sub_alpha_12345'],
        };
      });

    const onBack = vi.fn();
    const onOpenSubtask = vi.fn();
    const onPlanChanged = vi.fn(async () => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const findBtn = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    await act(async () => {
      root.render(
        <PlanApprovalPage
          task={makeTask()}
          onBack={onBack}
          onOpenSubtask={onOpenSubtask}
          onPlanChanged={onPlanChanged}
        />,
      );
      await Promise.resolve();
    });

    // 1. Diagnose non-numeric, self-reference, and out-of-range dependency tokens + preserve on blur
    const depInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[placeholder="如 1, 2"]'));
    expect(depInputs).toHaveLength(2);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(depInputs[1], '1, abc, 2, 99');
      depInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('编号非法或重复：abc');
    expect(container.textContent).toContain('不能依赖当前步骤自身 (2)');
    expect(container.textContent).toContain('步骤编号不存在：99');
    act(() => {
      depInputs[1]!.focus();
      depInputs[1]!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(depInputs[1]!.value).toBe('1, abc, 2, 99');
    expect(findBtn('仅保存修改')!.disabled).toBe(true);
    expect(findBtn('确认并派发')!.disabled).toBe(true);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(depInputs[1], '1');
      depInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 2. Dirty edit shows badge and arms two-step back confirmation (Escape disarms cleanly)
    const titleInput = container.querySelector<HTMLInputElement>('input.cc-input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(titleInput, '后端接口与鉴权');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('有未保存修改');
    act(() => findBtn('返回工作台')!.click());
    expect(onBack).not.toHaveBeenCalled();
    expect(container.textContent).toContain('确认放弃未保存修改并返回');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('← 返回工作台');
    expect(onBack).not.toHaveBeenCalled();

    // 3. Reject button stays disabled on whitespace feedback and submits trimmed feedback
    const rejectBtn = findBtn('退回修改')!;
    expect(rejectBtn.disabled).toBe(true);
    const textareas = Array.from(container.querySelectorAll<HTMLTextAreaElement>('textarea.cc-input'));
    const feedbackArea = textareas[textareas.length - 1]!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(feedbackArea, '  请补充回滚验证步骤  ');
      feedbackArea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(findBtn('退回修改')!.disabled).toBe(false);
    await act(async () => {
      findBtn('退回修改')!.click();
      await Promise.resolve();
    });
    expect(rejectSpy).toHaveBeenCalledWith('task_1', '请补充回滚验证步骤', NOW_ISO);
    expect(onPlanChanged).toHaveBeenCalledTimes(1);

    expect(findBtn('确认并派发')).toBeUndefined();
    expect(findBtn('仅保存修改')).toBeUndefined();
    currentPlanStatus = 'pending_review';
    await act(async () => {
      findBtn('刷新')!.click();
      await Promise.resolve();
    });
    // 4. Two-step approveConfirm + honest partial-failure message when updatePlan succeeds but approvePlan fails
    act(() => findBtn('确认并派发')!.click());
    expect(approveSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('再次点击确认派发 1 个就绪子任务');
    await act(async () => {
      findBtn('再次点击确认派发')!.click();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(approveSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('步骤修改已保存，但确认派发失败');

    // Retry two-step approve -> succeeds and transitions plan into read-only approved state
    act(() => findBtn('确认并派发')!.click());
    await act(async () => {
      findBtn('再次点击确认派发')!.click();
      await Promise.resolve();
    });
    expect(approveSpy).toHaveBeenCalledTimes(2);
    expect(onPlanChanged).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('步骤配置仅支持只读查看');
    expect(findBtn('确认并派发')).toBeUndefined();
    expect(container.querySelector<HTMLInputElement>('input.cc-input')?.disabled).toBe(true);

    act(() => findBtn('查看子任务')!.click());
    expect(onOpenSubtask).toHaveBeenCalledWith('sub_alpha_12345');

    act(() => root.unmount());
  });

  it('WS6: DiffReviewView guards dirty PR modal close & busy Escape, surfaces orphaned comments, and requires confirmation before merge or worktree discard', async () => {
    vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: [
        {
          path: 'src/service.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          lines: [
            { kind: 'del', oldLine: 1, newLine: 0, text: 'export const legacy = true;' },
            { kind: 'add', oldLine: 0, newLine: 1, text: 'export const modern = true;' },
          ],
        },
      ],
      totalAdditions: 1,
      totalDeletions: 1,
    });
    vi.spyOn(tasksApi, 'draftPr').mockResolvedValue({
      title: 'feat:边界保护升级',
      body: '自动生成的 PR 描述',
    });
    let rejectCreatePr!: (err: unknown) => void;
    const createPrSpy = vi
      .spyOn(tasksApi, 'createPr')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectCreatePr = reject;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        number: 88,
        url: 'https://github.com/org/repo/pull/88',
        title: 'feat: 最终 PR 标题',
        branchName: 'feat/ux',
      });
    const sendCommentsSpy = vi.spyOn(tasksApi, 'sendComments').mockResolvedValue({ sentCount: 2 } as never);
    const finishSpy = vi.spyOn(tasksApi, 'finish').mockResolvedValue({ ok: true } as never);
    const onRefresh = vi.fn(async () => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const findBtn = (scope: ParentNode, label: string) =>
      Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    await act(async () => {
      root.render(
        <DiffReviewView
          task={makeTask({ status: 'review' })}
          comments={[
            {
              id: 'cm_inline',
              taskId: 'task_1',
              filePath: 'src/service.ts',
              lineNumber: 1,
              side: 'new',
              body: '请补充类型导出',
              sentToAgent: false,
              resolvedAt: null,
              createdAt: NOW_ISO,
            },
            {
              id: 'cm_orphan',
              taskId: 'task_1',
              filePath: 'src/removed.ts',
              lineNumber: 42,
              side: 'old',
              body: '历史行批注不应静默丢失',
              sentToAgent: false,
              resolvedAt: null,
              createdAt: NOW_ISO,
            },
          ]}
          onRefresh={onRefresh}
        />,
      );
      await Promise.resolve();
    });

    // 1. Orphaned comments disclosure + split diff mode + sendComments packaging
    expect(container.textContent).toContain('查看已变动或未在当前 Diff 块中的历史批注 (1)');
    expect(container.textContent).toContain('历史行批注不应静默丢失');
    const splitToggle = findBtn(container, '分栏');
    if (splitToggle) {
      act(() => splitToggle.click());
      expect(container.querySelector('.cc-diff-split-pair')).toBeTruthy();
    }
    await act(async () => {
      findBtn(container, '发回批注 (2)')!.click();
      await Promise.resolve();
    });
    expect(sendCommentsSpy).toHaveBeenCalledWith('task_1');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 2. PR Draft Modal: dirty close two-step guard, empty title validation, busy Escape lock & error recovery
    await act(async () => {
      findBtn(container, '推送并建 PR')!.click();
      await Promise.resolve();
    });
    const prDialog = () => container.querySelector('[aria-label="创建 GitHub Pull Request"]')!;
    expect(prDialog()).toBeTruthy();
    const prTitleInput = prDialog().querySelector<HTMLInputElement>('input.cc-input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(prTitleInput, '   ');
      prTitleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(prDialog().textContent).toContain('请填写 PR 标题后再创建');
    expect(findBtn(prDialog(), '确认创建 PR')!.disabled).toBe(true);

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(prTitleInput, 'feat: 自定义 PR 标题');
      prTitleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // First close attempt on dirty PR draft arms confirmation instead of discarding edits
    act(() => findBtn(prDialog(), '取消')!.click());
    expect(prDialog()).toBeTruthy();
    expect(prDialog().textContent).toContain('确认放弃修改？');
    // Further typing disarms close confirmation
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(prTitleInput, 'feat: 最终 PR 标题');
      prTitleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(prDialog().textContent).not.toContain('确认放弃修改？');

    // Submit PR -> while busy, Escape must NOT close modal
    act(() => findBtn(prDialog(), '确认创建 PR')!.click());
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(prDialog()).toBeTruthy();
    await act(async () => {
      rejectCreatePr(new ApiError(502, 'GitHub upstream error'));
      await Promise.resolve();
    });
    expect(prDialog().textContent).toContain('502');
    expect(prDialog().querySelector<HTMLInputElement>('input.cc-input')?.value).toBe('feat: 最终 PR 标题');

    await act(async () => {
      findBtn(prDialog(), '确认创建 PR')!.click();
      await Promise.resolve();
    });
    expect(createPrSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[aria-label="创建 GitHub Pull Request"]')).toBeNull();
    expect(container.textContent).toContain('PR #88');

    // 3. Two-step mergeConfirm + Discard ConfirmModal guard destructive worktree actions
    act(() => findBtn(container, '合并到 main')!.click());
    expect(finishSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('确认合并？');
    await act(async () => {
      findBtn(container, '确认合并？')!.click();
      await Promise.resolve();
    });
    expect(finishSpy).toHaveBeenCalledWith('task_1', 'merge');

    act(() => findBtn(container, '丢弃 worktree')!.click());
    expect(document.body.textContent).toContain('确认丢弃并清理 worktree');
    await act(async () => {
      findBtn(document.body, '确认丢弃')!.click();
      await Promise.resolve();
    });
    expect(finishSpy).toHaveBeenCalledWith('task_1', 'discard');

    act(() => root.unmount());
  });

  it('WS7: classifyApprovalResolution unifies 4-tier honest receipts without misclassifying user rejection prose, and ApprovalSheet/QuestionCard preserve drafts on 503/504 while offering 409 convergence', async () => {
    // 1. Unit verify shared classifier across all 4 honest tiers + user prose collision safety
    expect(classifyApprovalResolution({ status: 'allowed' })).toMatchObject({
      kind: 'allowed',
      approvalLabel: '已允许',
      questionLabel: '✓ 已回答',
      receiptTone: 'ok',
    });
    expect(
      classifyApprovalResolution({
        status: 'denied',
        decisionNote: '已在远端/桌面端处理',
        isQuestion: true,
      }),
    ).toMatchObject({
      kind: 'remote_resolved',
      approvalLabel: '已在远端处理',
      questionLabel: '已在远端处理',
      receiptTone: 'info',
      badgeTone: 'blue',
    });
    expect(
      classifyApprovalResolution({
        status: 'denied',
        decisionNote: '用户跳过提问',
        isQuestion: true,
      }),
    ).toMatchObject({
      kind: 'skipped',
      approvalLabel: '已跳过',
      questionLabel: '已跳过',
      receiptTone: 'warn',
    });
    expect(
      classifyApprovalResolution({
        status: 'denied',
        decisionNote: '已失效（宿主机中断）',
        isQuestion: true,
      }),
    ).toMatchObject({
      kind: 'expired_host_interrupted',
      approvalLabel: '已失效（宿主机中断）',
      questionLabel: '已失效（宿主机中断）',
      receiptTone: 'muted',
    });
    expect(
      classifyApprovalResolution({
        status: 'denied',
        decisionNote: 'superseded_by_executor_switch',
      }),
    ).toMatchObject({
      kind: 'expired',
      approvalLabel: '已失效',
      displayNote: '切换执行器后原待审批项已自动失效',
    });
    // User rejection note mentioning "宿主机中断" MUST remain genuine `denied`
    expect(
      classifyApprovalResolution({
        status: 'denied',
        decisionNote: '先别执行，如果宿主机中断会导致构建半途而废',
      }),
    ).toMatchObject({
      kind: 'denied',
      approvalLabel: '已拒绝',
      receiptTone: 'err',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 2. ApprovalSheet (command approval): 504 timeout preserves user rejection note draft; terminal 409 locks actions and offers readback
    let nextErr: Error | null = new ApiError(
      504,
      '等待宿主机确认审批超时，已保留待处理状态与输入草稿，请稍后重试。',
    );
    const onClose = vi.fn();
    const onRefreshApproval = vi.fn(async () => {});
    const onDecide = vi.fn(async () => {
      if (nextErr) throw nextErr;
    });

    act(() => {
      root.render(
        <ApprovalSheet
          approval={makeApproval({ id: 'apr_504_test', title: '高危数据库迁移' })}
          onDecide={onDecide}
          onClose={onClose}
          onRefreshApproval={onRefreshApproval}
        />,
      );
    });

    const openNoteBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('附说明拒绝'),
    )!;
    act(() => openNoteBtn.click());
    const noteInput = container.querySelector<HTMLInputElement>('input.cc-input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        noteInput,
        '请先备份生产表再执行迁移',
      );
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sendDenyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发送拒绝'),
    )!;
    await act(async () => {
      sendDenyBtn.click();
      await Promise.resolve();
    });

    // Sheet stays open, draft preserved, 504 error visible, no premature 409 close CTA
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input.cc-input')?.value).toBe(
      '请先备份生产表再执行迁移',
    );
    expect(container.textContent).toContain('超时');
    expect(container.textContent).not.toContain('关闭并查看最新状态');

    // Now simulate terminal 409 dead session -> actions converge to read-only readback, never close silently
    nextErr = new ApiError(
      409,
      '宿主机会话已结束或中断，该审批单已失效；请关闭弹层并在对话中发送消息继续恢复。',
      { code: 'session_inactive' },
    );
    await act(async () => {
      sendDenyBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('该审批单已失效');
    expect(container.textContent).not.toContain('关闭并查看最新状态');
    expect(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('发送拒绝')),
    ).toBeUndefined();
    const refreshApprovalBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新状态'),
    );
    expect(refreshApprovalBtn).toBeTruthy();
    await act(async () => {
      refreshApprovalBtn!.click();
      await Promise.resolve();
    });
    expect(onRefreshApproval).toHaveBeenCalledWith('apr_504_test', 'task_1');
    expect(onClose).not.toHaveBeenCalled();

    // 3. QuestionCard inside ApprovalSheet: 503 preserves draft & masks secret; terminal 409 converges to receipt + readback; remote & interrupted render honest receipts
    const onCloseQ = vi.fn();
    const onRefreshQ = vi.fn(async () => {});
    let qAttempt = 0;
    const onDecideQ = vi.fn(async () => {
      qAttempt += 1;
      if (qAttempt === 1) {
        throw new ApiError(503, '目标宿主机当前离线，审批尚未投递，请确认 cc-host 在线后原位重试。');
      }
      if (qAttempt === 2) {
        throw new ApiError(409, '该审批或提问已在远端处理或不再挂起，当前卡片已同步最新状态。', {
          code: 'approval_not_pending',
        });
      }
    });

    const questionRaw = {
      questions: [
        {
          id: 'q_sec',
          header: '部署密钥',
          question: '请输入发布密钥',
          options: [],
          isSecret: true,
        },
      ],
    };

    act(() => {
      root.render(
        <ApprovalSheet
          approval={makeApproval({
            id: 'apr_q_flow',
            category: 'user_question',
            title: '回答提问',
            rawInputJson: questionRaw,
          })}
          onDecide={onDecideQ}
          onClose={onCloseQ}
          onRefreshApproval={onRefreshQ}
        />,
      );
    });

    const secretInput = container.querySelector<HTMLInputElement>('.v3-question-other-input')!;
    expect(secretInput.type).toBe('password');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        secretInput,
        'my-prod-secret-token',
      );
      secretInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submitQBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提交回答'),
      )!;

    // Attempt 1 (503 offline): keeps draft & sheet open
    await act(async () => {
      submitQBtn().click();
      await Promise.resolve();
    });
    expect(onCloseQ).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('.v3-question-other-input')?.value).toBe(
      'my-prod-secret-token',
    );
    expect(container.textContent).toContain('离线');

    // Attempt 2 (409 remote resolved): converges to read-only receipt with readback instead of a dismiss-only CTA
    await act(async () => {
      submitQBtn().click();
      await Promise.resolve();
    });
    expect(onCloseQ).not.toHaveBeenCalled();
    expect(container.querySelector('.v3-question-other-input')).toBeNull();
    expect(container.querySelector('.v3-question-receipt')?.textContent).toContain('已在远端处理');
    expect(container.textContent).not.toContain('关闭并查看最新状态');
    const qRefreshBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新状态'),
    );
    expect(qRefreshBtn).toBeTruthy();
    await act(async () => {
      qRefreshBtn!.click();
      await Promise.resolve();
    });
    expect(onRefreshQ).toHaveBeenCalledWith('apr_q_flow', 'task_1');
    expect(onCloseQ).not.toHaveBeenCalled();

    // Verify QuestionCard honest receipts for remote_resolved and host_interrupted
    act(() => {
      root.render(
        <QuestionCard
          questions={[{ id: 'q_r', question: '是否在远端处理？', options: [] }]}
          interactive={false}
          resolvedStatus="denied"
          resolvedNote="已在远端/桌面端处理"
        />,
      );
    });
    expect(container.textContent).toContain('已在远端处理');
    expect(container.textContent).not.toContain('已跳过');
    expect(container.textContent).not.toContain('✓ 已回答');

    act(() => {
      root.render(
        <QuestionCard
          questions={[{ id: 'q_i', question: '是否因断连失效？', options: [] }]}
          interactive={false}
          resolvedStatus="denied"
          resolvedNote="已失效（宿主机中断）"
        />,
      );
    });
    expect(container.textContent).toContain('已失效（宿主机中断）');
    expect(container.textContent).not.toContain('已跳过');
    expect(container.textContent).not.toContain('✓ 已回答');

    act(() => root.unmount());
  });

  it('WS7-FT: verifies QuestionCard 300ms auto-advance, 3500ms skipConfirm auto-disarm, busy Esc/backdrop lock & 504->200 retry, plus ApprovalCard stale-age badge under Fake Timers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // 1. ApprovalCard stale age badge transitions deterministically across <60s vs >=10m
      act(() => {
        root.render(
          <ApprovalCard
            approval={makeApproval({
              id: 'apr_age_fresh',
              requestedAt: '2026-12-25T11:59:30.000Z',
            })}
            onDecide={vi.fn(async () => {})}
          />,
        );
      });
      expect(container.textContent).toContain('刚刚发起');
      expect(container.textContent).not.toContain('可能已过时');

      act(() => {
        root.render(
          <ApprovalCard
            approval={makeApproval({
              id: 'apr_age_stale',
              requestedAt: '2026-12-25T11:45:00.000Z',
            })}
            onDecide={vi.fn(async () => {})}
          />,
        );
      });
      expect(container.textContent).toContain('15 分钟前发起');
      expect(container.textContent).toContain('可能已过时');

      // 2. Stepped QuestionCard inside ApprovalSheet: 300ms option auto-advance, 3500ms skipConfirm disarm, busy locks & 504->200 in-place retry
      const onClose = vi.fn();
      let decideAttempt = 0;
      let rejectFirstSubmit!: (err: unknown) => void;
      let resolveSecondSubmit!: () => void;
      const onDecide = vi.fn((_id: string, _decision: string, _note?: string) => {
        decideAttempt += 1;
        if (decideAttempt === 1) {
          return new Promise<void>((_res, rej) => {
            rejectFirstSubmit = rej;
          });
        }
        return new Promise<void>((res) => {
          resolveSecondSubmit = res;
        });
      });

      const steppedQuestionApproval = makeApproval({
        id: 'apr_stepped_ft',
        category: 'user_question',
        title: '多步发布确认',
        rawInputJson: {
          questions: [
            {
              id: 'q_env',
              header: '目标环境',
              question: '请选择发布环境',
              options: [{ label: 'Staging' }, { label: 'Production' }],
            },
            {
              id: 'q_key',
              header: '签名密钥',
              question: '请输入发布签名密钥',
              options: [],
              isSecret: true,
            },
          ],
        },
      });

      act(() => {
        root.render(
          <ApprovalSheet
            approval={steppedQuestionApproval}
            onDecide={onDecide}
            onClose={onClose}
          />,
        );
      });
      expect(container.textContent).toContain('待你回答 · 1 / 2');

      // Select "Staging" on step 1 -> advances to step 2 after 300ms fake timer
      const firstRadio = container.querySelector<HTMLInputElement>('input[type="radio"]')!;
      act(() => {
        firstRadio.click();
      });
      expect(container.textContent).toContain('待你回答 · 1 / 2');
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(container.textContent).toContain('待你回答 · 2 / 2');

      // Click "跳过提问" with 1 answered item -> arms 3500ms confirmation, auto-disarms after 3500ms
      const findBtn = (txt: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(txt),
        );
      act(() => {
        findBtn('跳过提问')!.click();
      });
      expect(container.textContent).toContain('确认放弃已答 1 题并跳过？');
      expect(onDecide).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(container.textContent).not.toContain('确认放弃已答 1 题并跳过？');
      expect(findBtn('跳过提问')).toBeTruthy();

      // Enter secret answer on step 2 and submit -> enters busy loading state
      const secretInput = container.querySelector<HTMLInputElement>('.v3-question-other-input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
          secretInput,
          'sig-secret-value-777',
        );
        secretInput.dispatchEvent(new Event('input', { bubbles: true }));
      });

      act(() => {
        findBtn('提交回答')!.click();
      });

      // Lock immediately, including the sheet, before showing the delayed label.
      expect(findBtn('提交回答')?.disabled).toBe(true);
      expect(findBtn('发送中…')).toBeUndefined();
      expect(secretInput.disabled).toBe(true);
      expect(findBtn('跳过提问')?.disabled).toBe(true);
      const sheetCloseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
      expect(sheetCloseBtn.disabled).toBe(true);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const backdrop = container.querySelector<HTMLElement>('.v3-approval-sheet-backdrop')!;
        backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(onClose).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(findBtn('发送中…')?.disabled).toBe(true);

      // Reject attempt 1 with 504 timeout -> unlocks loading, preserves both step 1 & step 2 secret draft, allows in-place retry
      await act(async () => {
        rejectFirstSubmit(
          new ApiError(504, '等待宿主机确认审批超时，已保留待处理状态与输入草稿，请稍后重试。'),
        );
        await Promise.resolve();
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(sheetCloseBtn.disabled).toBe(false);
      expect(container.textContent).toContain('已答 2/2');
      expect(container.querySelector<HTMLInputElement>('.v3-question-other-input')?.value).toBe(
        'sig-secret-value-777',
      );
      expect(container.textContent).toContain('超时');

      // Retry in-place -> resolves 200 OK, sends structured payload, and closes sheet
      act(() => {
        findBtn('提交回答')!.click();
      });
      await act(async () => {
        resolveSecondSubmit();
        await Promise.resolve();
      });
      expect(onDecide).toHaveBeenCalledTimes(2);
      const submittedJson = JSON.parse(String(onDecide.mock.calls[1]?.[2] ?? '{}')) as {
        answersById?: Record<string, string[]>;
        summary?: string;
      };
      expect(submittedJson.answersById).toEqual({
        q_env: ['Staging'],
        q_key: ['sig-secret-value-777'],
      });
      // Local summary inside payload already masks secret answer
      expect(submittedJson.summary).toContain('••••••');
      expect(submittedJson.summary).not.toContain('sig-secret-value-777');
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('WS7-Timeline: renders zero approval residue when empty, and renders all 4 honest receipt tiers + defense-in-depth secret masking inside ConversationTimeline DOM', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. Empty timeline: zero pending approval/question card residue
    act(() => {
      root.render(
        <ConversationTimeline
          blocks={[]}
          viewMode="showAll"
          harness="codex"
          emptyText="暂无消息"
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('暂无消息');
    expect(container.querySelector('.v3-approval-card')).toBeNull();
    expect(container.querySelector('.v3-question-card')).toBeNull();
    expect(container.querySelector('[data-security-surface="true"]')).toBeNull();

    // 2. Populate timeline with all 4 honest receipt tiers (allowed + secret answered, remote_resolved, skipped, host_interrupted + quota_exhausted)
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      approvals: [
        makeApproval({
          id: 'tl_ap_allowed',
          title: '允许执行迁移',
          commandText: 'pnpm db:migrate',
          status: 'allowed',
          decisionNote: null,
          requestedAt: '2026-12-25T10:00:00Z',
          resolvedAt: '2026-12-25T10:00:05Z',
        }),
        makeApproval({
          id: 'tl_q_secret_answered',
          category: 'user_question',
          title: '提供生产密钥',
          commandText: null,
          status: 'allowed',
          rawInputJson: {
            questions: [
              {
                id: 'q_token',
                header: 'API 密钥',
                question: '请输入生产 Token',
                options: [],
                isSecret: true,
              },
            ],
          },
          decisionNote: JSON.stringify({
            answers: { '请输入生产 Token': 'LEAKED-PLAINTEXT-SHOULD-MASK' },
            answersByIndex: [
              {
                index: 0,
                id: 'q_token',
                header: 'API 密钥',
                question: '请输入生产 Token',
                answers: ['LEAKED-PLAINTEXT-SHOULD-MASK'],
                isSecret: true,
              },
            ],
            summary: '- API 密钥: ••••••',
          }),
          requestedAt: '2026-12-25T10:01:00Z',
          resolvedAt: '2026-12-25T10:01:05Z',
        }),
        makeApproval({
          id: 'tl_ap_remote',
          title: '桌面端已批准命令',
          commandText: 'git status',
          status: 'denied',
          decisionNote: '已在远端/桌面端处理',
          requestedAt: '2026-12-25T10:02:00Z',
          resolvedAt: '2026-12-25T10:02:05Z',
        }),
        makeApproval({
          id: 'tl_q_skipped',
          category: 'user_question',
          title: '可选偏好提问',
          commandText: null,
          status: 'denied',
          rawInputJson: {
            questions: [{ id: 'q_opt', question: '是否开启实验特性？', options: [{ label: '开启' }] }],
          },
          decisionNote: '用户跳过提问',
          requestedAt: '2026-12-25T10:03:00Z',
          resolvedAt: '2026-12-25T10:03:05Z',
        }),
        makeApproval({
          id: 'tl_ap_interrupted',
          title: '断连失效部署',
          commandText: 'pnpm deploy',
          status: 'denied',
          decisionNote: '已失效（宿主机中断）',
          requestedAt: '2026-12-25T10:04:00Z',
          resolvedAt: '2026-12-25T10:04:30Z',
        }),
        makeApproval({
          id: 'tl_ap_quota',
          title: '配额耗尽失效审批',
          commandText: 'pnpm test',
          status: 'denied',
          decisionNote: '已失效（会话配额耗尽已终止）',
          requestedAt: '2026-12-25T10:05:00Z',
          resolvedAt: '2026-12-25T10:05:10Z',
        }),
      ],
    });

    // 1. Default timeline view (findOpen=false): honest receipts must be visible directly (not hidden behind a fake "已思考" WorkSpan) and question approvals must render QuestionCard receipts
    act(() => {
      root.render(
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          findOpen={false}
          onFindOpenChange={vi.fn()}
          harness="codex"
          emptyText="暂无消息"
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });

    // Zero active security surface residue since all approvals/questions are resolved
    expect(container.querySelector('[data-security-surface="true"]')).toBeNull();
    expect(container.querySelector('.v3-approval-receipt.allowed .v3-approval-receipt-status.ok')?.textContent).toBe(
      '已允许',
    );
    expect(container.querySelector('.v3-question-receipt.status-allowed')).not.toBeNull();
    expect(container.querySelector('.v3-question-receipt.status-allowed')?.textContent).toContain('✓ 已回答');
    expect(container.querySelector('.v3-approval-receipt.remote .v3-approval-receipt-status.info')?.textContent).toBe(
      '已在远端处理',
    );
    expect(container.querySelector('.v3-question-receipt.status-skipped')).not.toBeNull();
    expect(container.querySelector('.v3-question-receipt.status-skipped')?.textContent).toContain('已跳过');
    expect(container.textContent).not.toContain('LEAKED-PLAINTEXT-SHOULD-MASK');

    // 2. Expanded view (findOpen=true): verify all 4 honest receipt tiers, secret masking (no raw JSON or plaintext leak), and quota note
    act(() => {
      root.render(
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          findOpen={true}
          onFindOpenChange={vi.fn()}
          harness="codex"
          emptyText="暂无消息"
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('.v3-question-receipt.status-allowed')?.textContent).toContain('••••••');
    expect(container.textContent).not.toContain('LEAKED-PLAINTEXT-SHOULD-MASK');
    expect(container.textContent).not.toContain('"answersByIndex"');

    const expiredReceipts = Array.from(container.querySelectorAll('.v3-approval-receipt.expired'));
    expect(expiredReceipts).toHaveLength(2);
    expect(expiredReceipts[0]?.textContent).toContain('已失效（宿主机中断）');
    expect(expiredReceipts[1]?.textContent).toContain('已失效');
    expect(expiredReceipts[1]?.textContent).toContain('备注：已失效（会话配额耗尽已终止）');

    act(() => root.unmount());
  });

  it('WS7-Composer-Dock: enforces Empty zero-residue on Pending Approval Strip & DockedQuestionTray, locks loading state, preserves secret draft on 503/504, converges terminal 409 to a read-only receipt, and transitions docked timeline anchors cleanly alongside bounded pagination', async () => {
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] } as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const onError = vi.fn();
    let resolveQuickApprove!: () => void;
    let rejectQuickApprove!: (err: unknown) => void;
    const onDecideApproval = vi.fn(
      () =>
        new Promise<void>((res, rej) => {
          resolveQuickApprove = res;
          rejectQuickApprove = rej;
        }),
    );

    let submitDockedAttempt = 0;
    const onSubmitDockedQuestion = vi.fn(async () => {
      submitDockedAttempt += 1;
      if (submitDockedAttempt === 1) {
        throw new ApiError(504, '等待宿主机确认审批超时，已保留待处理状态与输入草稿，请稍后重试。');
      }
      if (submitDockedAttempt === 2) {
        throw new ApiError(409, '宿主机会话已结束或中断，该审批单已失效；请关闭弹层并在对话中发送消息继续恢复。', {
          code: 'session_inactive',
        });
      }
    });
    const refreshDockedQuestion = vi.fn(async () => {});

    const renderComposer = (opts: {
      pendingApprovals?: ApprovalItem[];
      dockedQuestion?: DockedQuestionDescriptor | null;
    }) => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:task_1"
          activeTask={makeTask({ status: 'waiting_approval' })}
          activeTaskPriorHarnesses={[]}
          activeHost={{
            id: 'h1',
            name: 'DevHost',
            os: 'linux',
            arch: 'x64',
            version: '0.4.25',
            online: true,
            lastSeenAt: NOW_ISO,
            lastAckSeq: 0,
            metrics: {},
            clis: [],
            cloneRoot: null,
            revokedAt: null,
            createdAt: NOW_ISO,
          }}
          activeProjectId="p1"
          modelCatalogs={[]}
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
          queueItems={[]}
          onDeleteQueueItem={vi.fn(async () => {})}
          onPromoteQueueItem={vi.fn(async () => {})}
          onResumeQueue={vi.fn(async () => {})}
          pendingApprovals={opts.pendingApprovals ?? []}
          dockedQuestion={opts.dockedQuestion ?? null}
          onSubmitDockedQuestion={onSubmitDockedQuestion}
          onSkipDockedQuestion={vi.fn(async () => {})}
          onDecideApproval={onDecideApproval}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={true}
          onSubmit={vi.fn(async () => {})}
          onImmediateSwitchHarness={vi.fn(async () => {})}
          onInterrupt={vi.fn(async () => {})}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={onError}
          onNotice={vi.fn()}
        />,
      );
    };

    // 1. Empty state: zero pending approval bar, zero docked question tray, zero security surface residue
    await act(async () => {
      renderComposer({ pendingApprovals: [], dockedQuestion: null });
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-pending-approval-bar')).toBeNull();
    expect(container.querySelector('.v3-docked-question-tray')).toBeNull();
    expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();
    expect(container.querySelector('[data-security-surface="true"]')).toBeNull();

    // User-question approvals alone must NEVER render duplicate generic Allow/Deny quick-approval strip
    const pendingQuestionAp = makeApproval({
      id: 'apr_dock_q1',
      category: 'user_question',
      title: '需要部署密钥',
      commandText: null,
      rawInputJson: {
        questions: [{ id: 'q_sec_dock', header: '密钥', question: '输入发布密钥', options: [], isSecret: true }],
      },
    });
    act(() => {
      renderComposer({ pendingApprovals: [pendingQuestionAp], dockedQuestion: null });
    });
    expect(container.querySelector('.v3-pending-approval-bar')).toBeNull();

    // 2. Active command approval quick strip: loading locks buttons, 503 offline reports error & retains strip for retry
    const pendingCmdAp = makeApproval({
      id: 'apr_quick_cmd1',
      category: 'tool_permission',
      title: '执行高危清理命令',
      commandText: 'git clean -fdx',
    });
    act(() => {
      renderComposer({ pendingApprovals: [pendingCmdAp], dockedQuestion: null });
    });
    const quickBar = container.querySelector('.v3-pending-approval-bar');
    expect(quickBar).not.toBeNull();

    const quickAllowBtn = Array.from(quickBar!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('允许本次'),
    )!;
    const quickDenyBtn = Array.from(quickBar!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('拒绝'),
    )!;
    act(() => {
      quickAllowBtn.click();
    });
    expect(quickBar!.textContent).toContain('允许中…');
    expect(quickAllowBtn.disabled).toBe(true);
    expect(quickDenyBtn.disabled).toBe(true);

    await act(async () => {
      rejectQuickApprove(new ApiError(503, '目标宿主机当前离线，审批尚未投递，请确认 cc-host 在线后原位重试。'));
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('离线'));
    expect(container.querySelector('.v3-pending-approval-bar')).not.toBeNull();
    void resolveQuickApprove;

    // 3. Active DockedQuestionTray: 504 timeout preserves secret draft; terminal 409 converges to read-only receipt; empty transition leaves zero residue
    const dockedDesc: DockedQuestionDescriptor = {
      key: 'ap:apr_dock_q1_unique',
      blockId: 'ap-apr_dock_q1',
      source: 'approval',
      approvalId: 'apr_dock_q1',
      harness: 'codex',
      title: '需要部署密钥',
      questions: [{ id: 'q_sec_dock', header: '密钥', question: '输入发布密钥', options: [], isSecret: true }],
      onRefreshApproval: refreshDockedQuestion,
    };
    act(() => {
      renderComposer({ pendingApprovals: [pendingQuestionAp], dockedQuestion: dockedDesc });
    });
    expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();

    const dockInput = container.querySelector<HTMLInputElement>('.v3-docked-question-tray .v3-question-other-input')!;
    expect(dockInput.type).toBe('password');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        dockInput,
        'dock-secret-token-888',
      );
      dockInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const dockSubmitBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-docked-question-tray button')).find((b) =>
        b.textContent?.includes('提交回答'),
      )!;

    // 504 timeout -> preserves secret draft & stays expanded
    await act(async () => {
      dockSubmitBtn().click();
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('.v3-docked-question-tray .v3-question-other-input')?.value,
    ).toBe('dock-secret-token-888');
    expect(container.querySelector('.v3-q-submit-error')?.textContent).toContain('超时');
    expect(container.querySelector('.v3-q-submit-error')?.textContent).not.toContain('关闭并查看最新状态');
    const dockRetrySubmitBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-q-submit-error button'),
    ).find((b) => b.textContent?.includes('重试提交'));
    expect(dockRetrySubmitBtn).toBeTruthy();

    // 409 session_inactive via one-click in-place retry -> terminal read-only receipt with readback, no repeat submit
    await act(async () => {
      dockRetrySubmitBtn!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-docked-question-tray .v3-question-other-input')).toBeNull();
    expect(container.querySelector('.v3-docked-question-tray .v3-question-receipt')?.textContent).toContain('已失效');
    expect(container.querySelector('.v3-q-submit-error')).toBeNull();
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-docked-question-tray button')).find((b) =>
        b.textContent?.includes('重试提交'),
      ),
    ).toBeUndefined();
    const dockRefreshBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-question-receipt button'),
    ).find((b) => b.textContent?.includes('刷新状态'));
    expect(dockRefreshBtn).toBeTruthy();
    await act(async () => {
      dockRefreshBtn!.click();
      await Promise.resolve();
    });
    expect(refreshDockedQuestion).toHaveBeenCalledTimes(1);

    // Parent state syncs empty pendingApprovals & null dockedQuestion -> ZERO residue remains in DOM
    act(() => {
      renderComposer({ pendingApprovals: [], dockedQuestion: null });
    });
    expect(container.querySelector('.v3-pending-approval-bar')).toBeNull();
    expect(container.querySelector('.v3-docked-question-tray')).toBeNull();
    expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();
    expect(container.querySelector('[data-security-surface="true"]')).toBeNull();

    // 4. ConversationTimeline with bounded pagination + docked question anchor transitions cleanly to honest expired receipt
    const onLoadMore = vi.fn();
    const pendingBlocks = buildTimelineBlocks({
      harness: 'codex',
      approvals: [pendingQuestionAp],
    });
    act(() => {
      root.render(
        <ConversationTimeline
          blocks={pendingBlocks}
          viewMode="showAll"
          harness="codex"
          emptyText="暂无消息"
          hasMoreHistory={true}
          onLoadMoreHistory={onLoadMore}
          activeDockedQuestionBlockId="ap-apr_dock_q1"
          onDecideApproval={vi.fn(async () => {})}
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('.v3-question-docked-anchor')).not.toBeNull();
    expect(container.textContent).toContain('加载更早');

    const expiredBlocks = buildTimelineBlocks({
      harness: 'codex',
      approvals: [
        {
          ...pendingQuestionAp,
          status: 'denied',
          decisionNote: '已失效（宿主机中断）',
          resolvedAt: NOW_ISO,
        },
      ],
    });
    act(() => {
      root.render(
        <ConversationTimeline
          blocks={expiredBlocks}
          viewMode="showAll"
          harness="codex"
          emptyText="暂无消息"
          hasMoreHistory={true}
          onLoadMoreHistory={onLoadMore}
          activeDockedQuestionBlockId={null}
          onDecideApproval={vi.fn(async () => {})}
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('.v3-question-docked-anchor')).toBeNull();
    expect(container.querySelector('[data-security-surface="true"]')).toBeNull();
    expect(container.querySelector('.v3-question-receipt.status-expired')?.textContent).toContain(
      '已失效（宿主机中断）',
    );
    expect(container.textContent).toContain('加载更早');

    act(() => root.unmount());
  });

  it('ContextUsageRing and ModelTpsBadge clamp top >= margin & maxHeight under shrunk mobile visualViewport and restore focus on close button', async () => {
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { width: 320, height: 240, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <div>
            <ContextUsageRing
              usage={{ usedTokens: 160_000, windowTokens: 200_000, percent: 80, isWarning: true }}
              taskId="task_mobile_vv"
            />
            <ModelTpsBadge
              tps={{
                harness: 'codex',
                model: 'gpt-5.4',
                modelKey: 'codex:gpt-5.4',
                channelId: null,
                phase: 'streaming',
                currentTps: 42.5,
                averageTps: 40.1,
                effectiveTps: 38.2,
                peakTps: 55.0,
                outputTokens: 640,
                exactTokens: true,
                ttftMs: 920,
                activeDecodeMs: 15000,
                updatedAtMs: Date.now(),
                isHistorical: false,
              }}
            />
          </div>,
        );
      });

      const ctxBtn = container.querySelector('.v3-ctx-ring-btn') as HTMLButtonElement;
      const tpsBtn = container.querySelector('.v3-tps-pill-btn') as HTMLButtonElement;
      vi.spyOn(ctxBtn.parentElement!, 'getBoundingClientRect').mockReturnValue({
        top: 60, bottom: 84, left: 240, right: 300, width: 60, height: 24, x: 240, y: 60, toJSON: () => ({}),
      });
      vi.spyOn(tpsBtn.parentElement!, 'getBoundingClientRect').mockReturnValue({
        top: 60, bottom: 84, left: 10, right: 100, width: 90, height: 24, x: 10, y: 60, toJSON: () => ({}),
      });

      // Open ContextUsageRing under 320x240 viewport: top must NEVER go negative and maxHeight must stay <= 220
      await act(async () => {
        ctxBtn.click();
      });
      const ctxPop = document.body.querySelector('.v3-ctx-ring-popover') as HTMLElement;
      expect(ctxPop).toBeTruthy();
      expect(Number.parseFloat(ctxPop.style.top)).toBeGreaterThanOrEqual(10);
      expect(Number.parseFloat(ctxPop.style.maxHeight)).toBeLessThanOrEqual(220);

      const ctxClose = ctxPop.querySelector('button[aria-label="关闭上下文详情"]') as HTMLButtonElement;
      await act(async () => {
        ctxClose.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
      expect(document.activeElement).toBe(ctxBtn);

      // Open ModelTpsBadge under 320x240 viewport: top >= 10, maxHeight <= 220, close button restores focus
      await act(async () => {
        tpsBtn.click();
      });
      const tpsPop = document.body.querySelector('.v3-tps-popover') as HTMLElement;
      expect(tpsPop).toBeTruthy();
      expect(Number.parseFloat(tpsPop.style.top)).toBeGreaterThanOrEqual(10);
      expect(Number.parseFloat(tpsPop.style.maxHeight)).toBeLessThanOrEqual(220);

      const tpsClose = tpsPop.querySelector('button[aria-label="关闭吞吐详情"]') as HTMLButtonElement;
      await act(async () => {
        tpsClose.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(document.body.querySelector('.v3-tps-popover')).toBeNull();
      expect(document.activeElement).toBe(tpsBtn);
    } finally {
      act(() => root.unmount());
      container.remove();
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete (window as unknown as Record<string, unknown>).visualViewport;
    }
  });

  it('UserMessageActions rewind popover & SelectionToolbar capture Escape cleanly and ignore IME 229', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const parentEscSpy = vi.fn();
    const onParentEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') parentEscSpy();
    };
    window.addEventListener('keydown', onParentEsc);

    try {
      // 1. UserMessageActions Rewind popover captures Escape & restores trigger focus
      await act(async () => {
        root.render(
          <UserMessageActions
            blockId="u1"
            text="请帮我检查移动端弹窗"
            timestamp="2026-12-20T12:05:00.000Z"
            isTaskMode={true}
            taskMode="worktree"
            isRunning={false}
            checkpoints={[
              {
                id: 'cp_1',
                taskId: 'task_1',
                turnSeq: 1,
                refName: 'refs/cc-agent/checkpoints/task_1/1',
                baseCommit: 'abc1234',
                additions: 4,
                deletions: 1,
                status: 'active',
                label: '回合 #1',
                createdAt: '2026-12-20T12:00:00.000Z',
                authoredFiles: [],
              },
            ]}
            onRewindAndEdit={vi.fn(async () => {})}
          />,
        );
      });

      const rewindBtn = container.querySelector('button[aria-label="回退重编"]') as HTMLButtonElement;
      await act(async () => {
        rewindBtn.click();
      });
      expect(document.body.querySelector('.v3-rewind-confirm-pop')).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(document.body.querySelector('.v3-rewind-confirm-pop')).toBeNull();
      expect(parentEscSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(rewindBtn);

      // 2. SelectionToolbar ignores IME 229 Escape and captures real Escape without leaking
      function SelectionHarness() {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div ref={scrollRef}>
            <div data-msg-body="blk_1">这是一段用于测试划词引用工具栏边界的长文本</div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
          </div>
        );
      }
      await act(async () => {
        root.render(<SelectionHarness />);
      });
      const msgEl = container.querySelector('[data-msg-body="blk_1"]')!;
      const range = document.createRange();
      range.selectNodeContents(msgEl);
      Object.defineProperty(range, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          top: 220, bottom: 244, left: 40, right: 260, width: 220, height: 24, x: 40, y: 220, toJSON: () => ({}),
        }),
      });
      const fakeSel = {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => '这是一段用于测试划词引用工具栏边界的长文本',
        getRangeAt: () => range,
        removeAllRanges: vi.fn(),
      };
      const getSelSpy = vi.spyOn(window, 'getSelection').mockReturnValue(fakeSel as unknown as Selection);
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'));
        await new Promise((r) => setTimeout(r, 110));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // IME 229 Escape must NOT dismiss SelectionToolbar
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true }));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // Real Escape closes SelectionToolbar and stops propagation
      parentEscSpy.mockClear();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
      expect(parentEscSpy).not.toHaveBeenCalled();
      getSelSpy.mockRestore();
    } finally {
      window.removeEventListener('keydown', onParentEsc);
      act(() => root.unmount());
      container.remove();
    }
  });
});
