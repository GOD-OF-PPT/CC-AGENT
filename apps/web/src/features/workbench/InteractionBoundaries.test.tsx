// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DharmaWoodenFishWidget } from '../../components/dharma/DharmaWoodenFishWidget';
import { MermaidBlock } from '../../components/ui/MermaidBlock';
import { inferToastTone, ToastHost, type ToastItem } from '../../components/ui/ToastHost';
import { ApiError, tasksApi, type PlanStepItem, type QuotaStateItem, type TaskItem } from '../../lib/api';
import { formatQuotaCountdown, resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError, formatWebAuthnUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';
import { ApprovalCard, ApprovalSheet, type ApprovalItem } from '../approvals/ApprovalSheet';
import {
  formatAutomationRunStatus,
  isValidFiveFieldCron,
} from '../automations/AutomationsUsagePage';
import { KanbanBoardPage } from '../board/KanbanBoardPage';
import { PlanApprovalPage } from '../plans/PlanApprovalPage';
import { DiffReviewView } from '../review/DiffReviewView';
import { TaskTimelinePage } from '../timeline/TaskTimelinePage';
import { RightInspectorDock } from './RightInspectorDock';
import { parseLeadingShellCommand } from './composer/composerTriggers';
import { extractContextUsage } from './composer/ContextUsageRing';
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

    // 1. Diagnose non-numeric, self-reference, and out-of-range dependency tokens + normalize on blur
    const depInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[placeholder="如 1, 2"]'));
    expect(depInputs).toHaveLength(2);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(depInputs[1], '1, abc, 2, 99');
      depInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('忽略非数字项：abc');
    expect(container.textContent).toContain('不能依赖当前步骤自身 (2)');
    expect(container.textContent).toContain('步骤编号不存在：99');
    act(() => {
      depInputs[1]!.focus();
      depInputs[1]!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(depInputs[1]!.value).toBe('1');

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
    expect(rejectSpy).toHaveBeenCalledWith('task_1', '请补充回滚验证步骤');
    expect(onPlanChanged).toHaveBeenCalledTimes(1);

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
});
