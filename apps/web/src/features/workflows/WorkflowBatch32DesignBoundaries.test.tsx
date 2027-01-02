// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  teamsApi,
  usageApi,
  workflowsApi,
  type WorkflowRunItem,
} from '../../lib/api';
import {
  workflowFixtureHosts,
  workflowFixtureProjects,
  workflowSubscriptionCards,
} from '../../dev/fixtures/workflows/workflowFixtureData';
import { WorkflowPage } from './WorkflowPage';
import {
  WORKFLOW_RUN_PAGE_SIZE,
  sanitizeWorkflowRunHeadline,
  translateWorkflowStepVerdict,
} from './workflowRunDiagnostics';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOST = workflowFixtureHosts[0]!;
const PROJECT = workflowFixtureProjects[0]!;

function makeStressRuns(count = 24): WorkflowRunItem[] {
  const base: WorkflowRunItem[] = [
    {
      id: 'wfrun_review_1',
      workflowId: 'wf-1',
      workflowName: '全栈需求交付',
      taskId: 'task-review-1',
      taskTitle: '宿主机重启后单飞接管锁核验',
      projectId: 'proj-cc-agent',
      status: 'paused',
      currentStepIndex: 1,
      totalSteps: 3,
      loopCount: 2,
      autoSwitchEnabled: true,
      startedAt: '2026-12-30T09:10:00Z',
      endedAt: null,
      steps: [
        {
          id: 'sr-1',
          stepIndex: 0,
          stepName: '需求拆解',
          harness: 'claude',
          model: 'claude-opus-4-6',
          status: 'completed',
          iteration: 1,
          verdict: 'PASS',
          startedAt: '2026-12-30T09:10:00Z',
          endedAt: '2026-12-30T09:14:00Z',
        },
        {
          id: 'sr-2',
          stepIndex: 1,
          stepName: '异构盲审',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'paused',
          iteration: 2,
          verdict: 'NEEDS_CHANGES',
          startedAt: '2026-12-30T09:14:10Z',
          endedAt: null,
        },
      ],
    },
    {
      id: 'wfrun_diag_2',
      workflowId: 'wf-1',
      workflowName: '全栈需求交付',
      taskId: 'task-diag-2',
      taskTitle:
        'NEEDS_OPTIMIZATION · 验证器执行异常 (command_error:pnpm test), allowedFiles: cc-ckpt-4054179854',
      projectId: 'proj-cc-agent',
      status: 'failed',
      currentStepIndex: 2,
      totalSteps: 3,
      loopCount: 2,
      autoSwitchEnabled: false,
      startedAt: '2026-12-30T08:00:00Z',
      endedAt: '2026-12-30T08:15:00Z',
      steps: [
        {
          id: 'sr-d1',
          stepIndex: 0,
          stepName: '步骤一',
          harness: 'claude',
          model: 'claude-opus-4-6',
          status: 'completed',
          iteration: 1,
          verdict: 'PASS',
          startedAt: '2026-12-30T08:00:00Z',
          endedAt: '2026-12-30T08:03:00Z',
        },
        {
          id: 'sr-d2',
          stepIndex: 1,
          stepName: '步骤二',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'failed',
          iteration: 1,
          verdict: 'INFRA_ERROR',
          startedAt: '2026-12-30T08:03:10Z',
          endedAt: '2026-12-30T08:15:00Z',
        },
      ],
    },
  ];
  for (let i = base.length; i < count; i++) {
    base.push({
      id: `wfrun_hist_${i}`,
      workflowId: 'wf-1',
      workflowName: '全栈需求交付',
      taskId: `task-hist-${i}`,
      taskTitle: `历史执行记录 #${i}`,
      projectId: 'proj-cc-agent',
      status: i % 5 === 0 ? 'paused' : 'completed',
      currentStepIndex: 2,
      totalSteps: 3,
      loopCount: 0,
      autoSwitchEnabled: true,
      startedAt: `2026-12-${String(Math.max(1, 28 - i)).padStart(2, '0')}T08:00:00Z`,
      endedAt: i % 5 === 0 ? null : `2026-12-${String(Math.max(1, 28 - i)).padStart(2, '0')}T08:10:00Z`,
      steps: [
        {
          id: `sr-h-${i}-1`,
          stepIndex: 0,
          stepName: '需求拆解',
          harness: 'claude',
          model: 'claude-opus-4-6',
          status: i % 5 === 0 ? 'paused' : 'completed',
          iteration: 1,
          verdict: i % 5 === 0 ? 'QUOTA_EXHAUSTED' : 'PASS',
          startedAt: `2026-12-${String(Math.max(1, 28 - i)).padStart(2, '0')}T08:00:00Z`,
          endedAt: null,
        },
      ],
    });
  }
  return base;
}

describe('Workflow Studio Batch 3.2 design & interaction boundaries (Plan B · Runs Inspector)', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(workflowsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'wf-1',
          slug: 'wf-1',
          name: '全栈需求交付',
          description: '三步交付',
          isBuiltin: true,
          updatedAt: '2026-12-30T08:00:00Z',
          steps: [
            {
              name: '需求拆解',
              role: 'designer',
              harness: 'claude',
              model: 'claude-opus-4-6',
              effort: 'high',
              permissionLevel: 'read_only',
              promptTemplate: '规划 {{task_goal}}',
            },
          ],
        },
      ],
    });
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: makeStressRuns(24) });
    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(workflowSubscriptionCards);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    container.remove();
  });

  it('sanitizes H13 machine tokens & CLI diagnostics while preserving raw details for disclosure', () => {
    const sanitized = sanitizeWorkflowRunHeadline(
      'NEEDS_OPTIMIZATION · 验证器执行异常 (command_error:pnpm test), allowedFiles: cc-ckpt-4054179854',
      '全栈需求交付',
    );
    expect(sanitized.hasRawDiagnostic).toBe(true);
    expect(sanitized.headline).not.toMatch(/NEEDS_OPTIMIZATION|command_error:|allowedFiles|cc-ckpt-/);
    expect(sanitized.rawText).toContain('cc-ckpt-4054179854');

    expect(translateWorkflowStepVerdict('INFRA_ERROR')?.label).toBe('环境异常');
    expect(translateWorkflowStepVerdict('REWORK_LIMIT')?.label).toBe('达返工上限');
    expect(translateWorkflowStepVerdict('TOUCHED_57_FILES')?.label).toBe('改动文件过多');
    expect(translateWorkflowStepVerdict('bug_boundary:MEGA_11')?.label).toBe('边界异常');
  });

  it('renders Master-Detail Inspector with <=1 Primary CTA, 20-item pagination, roving filter nav & IME 229 guard, and full rerun/select workflow', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[PROJECT]}
          hosts={[HOST]}
          quotas={[]}
          modelCatalogs={[]}
          modelChannels={[]}
          onRefreshModels={vi.fn(async () => {})}
          onOpenAddProject={vi.fn()}
          onWorkflowStarted={vi.fn()}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to 执行记录 tab
    const runsTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="工作流分区导航"] [role="tab"]'),
    ).find((b) => b.textContent?.includes('执行记录'))!;
    await act(async () => {
      runsTab.click();
    });

    // Strictly <= 20 items paginated initially (even with multiple paused runs!)
    const railItems = container.querySelectorAll('.cc-wfs-runs-item');
    expect(railItems.length).toBe(WORKFLOW_RUN_PAGE_SIZE);

    // Strictly <= 1 solid Primary CTA across entire Runs view
    const primaryCtas = container.querySelectorAll('.cc-btn-primary');
    expect(primaryCtas.length).toBe(1);
    expect(primaryCtas[0]?.textContent).toContain('人工放行');

    // Expand remaining 4 runs via pagination toggle
    const pagerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开其余 4 条执行记录'),
    )!;
    expect(pagerBtn).toBeTruthy();
    await act(async () => {
      pagerBtn.click();
    });
    expect(container.querySelectorAll('.cc-wfs-runs-item').length).toBe(24);

    // Select failed diagnostic run -> headline cleaned (H13), raw diagnostic folded inside closed <details>
    const diagBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-wfs-runs-item')).find(
      (b) => b.textContent?.includes('待优化'),
    )!;
    expect(diagBtn).toBeTruthy();
    await act(async () => {
      diagBtn.click();
    });
    const insTitle = container.querySelector('.cc-wfs-runs-ins-title')!;
    expect(insTitle.textContent).not.toMatch(/NEEDS_OPTIMIZATION|command_error:|cc-ckpt-/);
    const closedDetails = container.querySelector('details.cc-wfs-runs-details') as HTMLDetailsElement;
    expect(closedDetails).toBeTruthy();
    expect(closedDetails.open).toBe(false);
    expect(closedDetails.textContent).toContain('wfrun_diag_2');

    // Roving keyboard navigation on 筛选执行记录状态 + IME 229 guard
    const filterTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="筛选执行记录状态"] [role="tab"]'),
    );
    expect(filterTabs.length).toBe(4);
    filterTabs[0]!.focus();
    await act(async () => {
      filterTabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', keyCode: 229, bubbles: true }),
      );
    });
    expect(filterTabs[0]!.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      filterTabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(filterTabs[1]!.getAttribute('aria-selected')).toBe('true');

    // Click 套用重跑 switches back to launch tab with prefilled context
    const rerunBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-wfs-runs-ins-actions button')).find(
      (b) => b.textContent?.includes('套用重跑'),
    )!;
    await act(async () => {
      rerunBtn.click();
    });
    const launchTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="工作流分区导航"] [role="tab"]'),
    )[0]!;
    expect(launchTab.getAttribute('aria-selected')).toBe('true');

    act(() => root.unmount());
  });

  it('keeps workflow-studio.css free of raw hex literals and important overrides', () => {
    const cssPath = resolve(process.cwd(), 'src/features/workflows/workflow-studio.css');
    const raw = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(raw).not.toMatch(/!important/i);
    expect(raw).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
