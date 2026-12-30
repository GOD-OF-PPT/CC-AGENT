// @vitest-environment jsdom
import type { TaskItem } from '../../lib/api';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KanbanBoardPage } from './KanbanBoardPage';

const NOW = '2026-12-29T08:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTask(overrides: Partial<TaskItem> & { id: string }): TaskItem {
  const { id, ...rest } = overrides;
  return {
    id,
    projectId: 'p1',
    hostId: 'h1',
    title: id,
    description: '',
    status: 'running',
    mode: 'worktree',
    branchName: 'main',
    worktreePath: '/tmp/repo',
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

describe('W6 Kanban acceptance & cancel semantics', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('expands a legacy blocker with an unknown role and can open the task', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const onOpenTask = vi.fn();
    const tasks = [
      makeTask({ id: 'parent' }),
      makeTask({ id: 'known', parentTaskId: 'parent', status: 'waiting_approval', role: 'reviewer' }),
      makeTask({ id: 'unmarked', parentTaskId: 'parent', status: 'waiting_approval' }),
      makeTask({
        id: 'legacy', title: '历史审批任务', parentTaskId: 'parent', status: 'plan_review',
        role: 'tester' as TaskItem['role'],
      }),
    ];
    act(() => root.render(
      <KanbanBoardPage hosts={[]} projects={[]} tasks={tasks} onOpenTask={onOpenTask} onOpenNewTask={vi.fn()} />,
    ));
    const blockers = container.querySelector('.v4-kanban-blockers')!;
    expect(blockers.textContent).toContain('审查者');
    expect(blockers.textContent).toContain('未标角色');
    expect(blockers.textContent).not.toContain('历史审批任务');
    act(() => blockers.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click());
    const legacy = [...blockers.querySelectorAll('button')].find((button) => button.textContent?.includes('历史审批任务'))!;
    expect(legacy.textContent).toContain('未知角色');
    expect(legacy.textContent).toContain('计划待确认');
    act(() => legacy.click());
    expect(onOpenTask).toHaveBeenCalledWith('legacy');
    act(() => root.unmount());
  });

  it('separates real acceptance review from released sessions and cancelled tasks, and renders acceptance details', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const tasks: TaskItem[] = [
      makeTask({ id: 'plain_review', title: '普通会话释放', status: 'review' }),
      makeTask({
        id: 'acc_review',
        title: '真实验收任务',
        status: 'review',
        acceptance: {
          id: 'hc_1',
          sourceTaskId: 'acc_review',
          reviewerTaskId: 't_rev',
          reviewerTitle: '独立验收官',
          reviewerHarness: 'claude',
          reviewerModel: 'claude-sonnet-4',
          correlationId: 'corr_1',
          triggerMode: 'on_turn_settle',
          criteria: '测试通过',
          disposalPolicy: 'require_human_approval',
          maxRounds: 5,
          currentRound: 2,
          autoCreatedReviewer: true,
          status: 'in_review',
          lastSummary: '第二轮验收',
          verdictSummary: '发现两处缺陷',
          findings: [],
          disposalResult: {},
          pendingApprovalId: null,
          escalationReason: null,
        },
      }),
      makeTask({ id: 'cancelled_task', title: '已取消任务', status: 'cancelled' }),
      makeTask({ id: 'failed_task', title: '失败任务', status: 'failed' }),
      makeTask({
        id: 'escalated_task',
        title: '升级任务',
        status: 'waiting_approval',
        handoffStatus: 'escalated',
        currentRound: 5,
        maxRounds: 5,
        reviewerTaskId: 't_rev',
        verdictSummary: '达到返工上限',
        escalationReason: '达到返工上限',
      }),
    ];
    act(() => {
      root.render(
        <KanbanBoardPage
          hosts={[]}
          projects={[]}
          tasks={tasks}
          onOpenTask={vi.fn()}
          onOpenNewTask={vi.fn()}
        />,
      );
    });

    const col = (key: string) => container.querySelector<HTMLElement>(`[data-testid="kanban-col-${key}"]`);
    expect(col('review')?.textContent).toContain('真实验收任务');
    expect(col('review')?.textContent).not.toContain('普通会话释放');
    expect(col('session_ended')?.textContent).toContain('普通会话释放');
    expect(col('session_ended')?.textContent).toContain('可继续');
    expect(col('cancelled')?.textContent).toContain('已取消任务');
    expect(col('cancelled')?.textContent).not.toContain('失败任务');
    expect(col('failed')?.textContent).toContain('失败任务');
    expect(col('failed')?.textContent).not.toContain('已取消任务');

    const acceptanceCard = col('review')?.querySelector<HTMLElement>('[data-testid="kanban-acceptance-acc_review"]');
    expect(acceptanceCard).toBeTruthy();
    expect(acceptanceCard?.textContent).toContain('第 2/5 轮');
    expect(acceptanceCard?.textContent).toContain('验收人：独立验收官 (t_rev)');
    expect(acceptanceCard?.textContent).toContain('claude / claude-sonnet-4');
    expect(acceptanceCard?.textContent).toContain('裁决：独立验收中 · 发现两处缺陷');

    const escalatedCard = col('waiting_approval')?.querySelector<HTMLElement>(
      '[data-testid="kanban-acceptance-escalated_task"]',
    );
    expect(escalatedCard).toBeTruthy();
    expect(escalatedCard?.textContent).toContain('第 5/5 轮');
    expect(escalatedCard?.textContent).toContain('升级原因：达到返工上限');

    act(() => root.unmount());
  });

  it('keeps mobile quick-jump counts separate for acceptance review and released sessions', () => {
    vi.stubGlobal('innerWidth', 375);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const tasks: TaskItem[] = [
      makeTask({ id: 'plain_review_m', title: '普通对话结束', status: 'review' }),
      makeTask({
        id: 'acc_review_m',
        title: '待独立验收',
        status: 'review',
        handoffStatus: 'in_review',
        currentRound: 1,
        reviewerTaskId: 't_rev_m',
        verdictSummary: '验收中',
      }),
    ];
    act(() => {
      root.render(
        <KanbanBoardPage
          hosts={[]}
          projects={[]}
          tasks={tasks}
          onOpenTask={vi.fn()}
          onOpenNewTask={vi.fn()}
        />,
      );
    });
    const strip = container.querySelector('.v4-kanban-summary-strip');
    expect(strip?.textContent).toContain('验收待审查');
    expect(strip?.textContent).toContain('会话已结束');
    const pills = Array.from(strip?.querySelectorAll<HTMLButtonElement>('.v4-kanban-summary-pill') ?? []);
    const reviewPill = pills.find((p) => p.textContent?.includes('验收待审查'));
    const endedPill = pills.find((p) => p.textContent?.includes('会话已结束'));
    expect(reviewPill?.textContent).toContain('1');
    expect(endedPill?.textContent).toContain('1');
    act(() => root.unmount());
  });
});
