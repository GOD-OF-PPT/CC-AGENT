// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { stressWorkflowItems, stressWorkflowRuns } from '../../dev/fixtures/workflows/workflowFixtureData';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  tasksApi,
  teamsApi,
  usageApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QuotaStateItem,
  type RoleBindingItem,
  type StoredHarnessCatalogItem,
  type SubscriptionQuotaDashboardResponse,
  type TaskItem,
  type TeamTemplateItem,
} from '../../lib/api';
import { inferModelEffortLadder, resolveChannelModels } from '../../lib/modelCatalog';
import { WorkflowPage, remapWorkflowLoops } from './WorkflowPage';

const NOW_ISO = '2026-12-22T03:00:00.000Z';

const MOCK_HOST: HostItem = {
  id: 'hst_win',
  name: 'DESKTOP-WIN',
  os: 'windows',
  arch: 'amd64',
  version: '0.4.0',
  capabilities: ['channels.custom', 'channels.bridge', 'channels.probe'],
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 5,
  metrics: {},
  clis: [
    { kind: 'claude', installed: true, version: '2.0.0' },
    { kind: 'codex', installed: true, version: '1.0.0' },
    { kind: 'droid', installed: false, version: '' },
  ],
  cloneRoot: 'E:/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const MOCK_OFFLINE_HOST: HostItem = {
  ...MOCK_HOST,
  id: 'hst_off',
  name: 'OFFLINE-MAC',
  os: 'darwin',
  online: false,
};

const MOCK_PROJECT: ProjectItem = {
  id: 'prj_1',
  hostId: 'hst_win',
  name: 'demo-repo',
  repoPath: 'E:/githome/demo-repo',
  defaultBranch: 'main',
  safeCommands: [],
  maxConcurrentTasks: null,
  createdAt: NOW_ISO,
};

const MOCK_SCRATCH_PROJECT: ProjectItem = {
  id: 'proj_chat_hst_win',
  hostId: 'hst_win',
  name: '自由对话',
  repoPath: 'E:/githome',
  defaultBranch: 'main',
  safeCommands: [],
  maxConcurrentTasks: null,
  createdAt: NOW_ISO,
};

const MOCK_OFFLINE_PROJECT: ProjectItem = {
  id: 'prj_off',
  hostId: 'hst_off',
  name: 'offline-repo',
  repoPath: '/Users/gordon/offline-repo',
  defaultBranch: 'main',
  safeCommands: [],
  maxConcurrentTasks: null,
  createdAt: NOW_ISO,
};

const MOCK_CATALOGS: StoredHarnessCatalogItem[] = [
  {
    hostId: 'hst_win',
    harness: 'claude',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [
      { id: 'opus', displayName: 'Claude Opus 4.6', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
      { id: 'sonnet', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
    defaultModel: 'opus',
    defaultEffort: 'high',
    probedAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
  {
    hostId: 'hst_win',
    harness: 'codex',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
    defaultModel: 'gpt-5.4',
    defaultEffort: 'high',
    probedAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
];

const MOCK_CHANNEL: ModelChannelItem = {
  id: 'ch_deepseek',
  slug: 'deepseek',
  name: 'DeepSeek 中转',
  enabled: true,
  wireProtocol: 'openai_chat_completions',
  carrierHarness: 'claude',
  authMode: 'bearer',
  baseUrl: 'https://api.deepseek.com/v1',
  hasApiKey: true,
  apiKeyMasked: 'sk-d••••9999',
  customHeaderKeys: [],
  models: [
    { id: 'deepseek-reasoner', displayName: 'DeepSeek R1', isDefault: true },
    { id: 'deepseek-chat', displayName: 'DeepSeek V3' },
  ],
  slotMapping: {},
  budget: { period: 'monthly', maxTokens: null, maxCostUsd: null, warnAtPercent: 80, autoSwitchOnExceed: true },
  maxOutputTokens: null,
  sortOrder: 0,
  lastProbedAt: NOW_ISO,
  lastProbeOk: true,
  lastProbeError: null,
  usageSummary: {
    period: 'monthly',
    sessions: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    budgetUsedPercent: null,
    status: 'normal',
  },
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('WorkflowPage Studio Redesign: Model Selection, Scenarios & Boundary Guardrails', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(workflowsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'wf_builtin_pirf',
          slug: 'builtin-plan-impl-review-fix',
          name: '规划 → 实现 → 审查 → 修复（循环）',
          description: '标准多 Agent 流水线',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: [
            { name: '规划', role: 'orchestrator', harness: 'claude', model: 'opus', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{task_goal}}', outputArtifact: 'plan.md' },
            { name: '实现', role: 'implementer', harness: 'codex', model: 'gpt-5.4', effort: 'xhigh', permissionLevel: 'auto_in_worktree', promptTemplate: '{{plan}}' },
            { name: '审查', role: 'reviewer', harness: 'droid', model: 'claude-opus-5-5', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{diff_summary}}', outputArtifact: 'review.md', reviewGate: true },
            { name: '修复', role: 'implementer', harness: 'codex', model: 'gpt-5.4', effort: 'xhigh', permissionLevel: 'auto_in_worktree', promptTemplate: '{{review}}', loopBackToStep: 2, maxLoops: 3 },
          ],
        },
        {
          id: 'wf_builtin_audit',
          slug: 'builtin-readonly-code-audit',
          name: '只读代码审查（架构规范 + 边界安全）',
          description: '纯只读双模型代码审计',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: [
            { name: '架构审查', role: 'reviewer', harness: 'claude', model: 'opus', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{task_goal}}', outputArtifact: 'plan.md' },
            { name: '边界终审', role: 'orchestrator', harness: 'codex', model: 'gpt-5.4', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{plan}}', outputArtifact: 'review.md' },
          ],
        },
      ],
    });
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      items: [],
    } as unknown as SubscriptionQuotaDashboardResponse);
    vi.spyOn(teamsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'tpl_default_coding_team',
          slug: 'default-coding-team',
          name: '默认编码团队',
          description: '5 角色模板',
          isDefault: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          roles: [
            { role: 'orchestrator', label: '编排者', harness: 'claude', channelId: null, model: 'opus', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
            { role: 'implementer', label: '实施者', harness: 'claude', channelId: 'ch_deepseek', model: 'deepseek-reasoner', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
            { role: 'reviewer', label: '审查者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high', permissionLevel: 'read_only', fallbacks: [] },
          ],
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('keeps live runs reachable and preserves their order across disclosure, IME and filters', async () => {
    const paused = { ...stressWorkflowRuns[29]!, status: 'paused' as const, taskTitle: '最后一条待复核' };
    const past = stressWorkflowRuns.slice(0, 29).map(run => ({ ...run, status: 'completed' as const }));
    vi.mocked(workflowsApi.listRuns).mockResolvedValue({ items: [...past, paused] });
    const onOpenTask = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const rows = () => container.querySelectorAll('.cc-wf-run-card');
    const click = async (el: HTMLElement) => act(async () => { el.click(); });
    try {
      await act(async () => {
        root.render(<WorkflowPage projects={[MOCK_PROJECT]} hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS} onOpenTask={onOpenTask} />);
      });
      const tabs = container.querySelectorAll<HTMLButtonElement>('.cc-wf-top-actions [role="tab"]');
      const launch = tabs[0]!;
      launch.focus();
      const right = async (init: KeyboardEventInit) => act(async () => {
        launch.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight', ...init }));
      });
      await right({ isComposing: true });
      await right({ keyCode: 229 });
      expect(document.activeElement).toBe(launch);
      expect(launch.getAttribute('aria-selected')).toBe('true');
      await right({});
      expect(document.activeElement).toBe(tabs[1]);
      expect(rows()).toHaveLength(20);
      const first = rows()[0]!;
      expect(first.textContent).toContain(paused.taskTitle);
      expect(first.textContent).toContain('终止工作流');
      const details = first.querySelector('details')!;
      await click(details.querySelector('summary')!);
      expect(details.open).toBe(true);
      expect(details.textContent).toContain(paused.id);
      const expand = container.querySelector<HTMLButtonElement>('.cc-wf-history button[aria-expanded]')!;
      expect(expand.textContent).toContain('10');
      await click(expand);
      expect(rows()).toHaveLength(30);
      expect(rows()[0]).toBe(first);
      expect(details.open).toBe(true);
      const actions = Array.from(first.querySelectorAll('button'));
      await click(actions.find(button => button.textContent?.includes('查看任务'))!);
      expect(onOpenTask).toHaveBeenCalledWith(paused.taskId);
      const filters = container.querySelectorAll<HTMLButtonElement>('[aria-label="筛选执行记录状态"] button');
      await click(filters[1]!);
      expect(rows()).toHaveLength(1);
      await click(filters[0]!);
      expect(rows()).toHaveLength(20);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('moves focus without silently applying a preset and opens the last template from the library', async () => {
    vi.mocked(workflowsApi.list).mockResolvedValue({ items: stressWorkflowItems });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const click = async (el: HTMLElement) => act(async () => { el.click(); });
    try {
      await act(async () => {
        root.render(<WorkflowPage projects={[MOCK_PROJECT]} hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS} onOpenTask={vi.fn()} />);
      });
      const scenarios = () => container.querySelectorAll<HTMLButtonElement>('.cc-wf-scenario-grid button');
      const first = scenarios()[0]!;
      await act(async () => {
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      expect(document.activeElement).toBe(scenarios()[23]);
      expect(first.getAttribute('aria-selected')).toBe('true');
      await click(container.querySelectorAll<HTMLButtonElement>('.cc-wf-top-actions [role="tab"]')[2]!);
      await click(container.querySelectorAll<HTMLButtonElement>('[aria-label="预设库子分区"] button')[1]!);
      const templates = () => container.querySelectorAll('.cc-wf-lib-row');
      expect(templates()).toHaveLength(12);
      const expand = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('展开其余 12 个模板'))!;
      await click(expand);
      expect(templates()).toHaveLength(24);
      const last = templates()[23]!;
      expect(last.textContent).toContain('复制改编');
      expect(last.textContent).toContain('编辑');
      await click(last.querySelector('button')!);
      expect(scenarios()[23]!.getAttribute('aria-selected')).toBe('true');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('retargets loop edges by source identity, including duplicate labels and an explicit null limit', async () => {
    const items = (await workflowsApi.list()).items[0]!.steps;
    const [a, b, c, d] = items;
    const first = { ...a!, name: 'Duplicate' };
    const target = { ...b!, name: 'Duplicate' };
    const gate = { ...c!, loopBackToStep: 1, maxLoops: null };
    const fix = { ...d!, loopBackToStep: 0, maxLoops: 1 };
    const previous = [first, target, gate, fix];
    const moved = remapWorkflowLoops(previous, [target, first, gate, fix]);
    expect(moved[2]).toMatchObject({ loopBackToStep: 0, maxLoops: null });
    expect(moved[3]).toMatchObject({ loopBackToStep: 1, maxLoops: 1 });
    const removed = remapWorkflowLoops(previous, [first, gate, fix]);
    expect(removed[1]?.loopBackToStep).toBeUndefined();
    expect(removed[1]?.maxLoops).toBeUndefined();
    expect(removed[2]).toMatchObject({ loopBackToStep: 0, maxLoops: 1 });
    const shifted = remapWorkflowLoops(previous, [target, gate, fix]);
    expect(shifted[1]).toMatchObject({ loopBackToStep: 0, maxLoops: null });
  });

  it('submits each launch edge with its own configured budget and no blanket run override', async () => {
    const wf = (await workflowsApi.list()).items[0]!;
    const first = { ...wf.steps[1]!, name: 'First repair', loopBackToStep: 0, maxLoops: 5 };
    const second = { ...wf.steps[3]!, name: 'Second repair', loopBackToStep: 2, maxLoops: null };
    vi.mocked(workflowsApi.list).mockResolvedValue({ items: [
      { ...wf, steps: [wf.steps[0]!, first, wf.steps[2]!, second] },
    ] });
    const run = vi.spyOn(workflowsApi, 'run').mockResolvedValue({
      runId: 'loop-test', taskId: 'loop-task', workflowId: wf.id, status: 'running',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <WorkflowPage
            projects={[MOCK_PROJECT]}
            hosts={[MOCK_HOST]}
            modelCatalogs={MOCK_CATALOGS}
            modelChannels={[MOCK_CHANNEL]}
            onOpenTask={vi.fn()}
            onWorkflowStarted={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
      const goal = container.querySelector('textarea[aria-label="工作流任务目标"]') as HTMLTextAreaElement;
      await act(async () => { setTextareaValue(goal, 'verify budgets'); });
      const submit = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('运行此工作流'));
      expect(submit).toBeDefined();
      await act(async () => { submit!.click(); await Promise.resolve(); });
      expect(run).toHaveBeenCalledOnce();
      const payload = run.mock.calls[0]![1];
      expect(payload).not.toHaveProperty('maxLoops');
      expect(payload.stepsOverride?.map(s => s.maxLoops)).toEqual([undefined, 5, undefined, null]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('provides true StudioSelect model pickers on step cards, blocks empty goal, passes WYSIWYG stepsOverride/maxLoops/mode on run, and warns on missing mcp.inject', async () => {
    const runSpy = vi.spyOn(workflowsApi, 'run').mockResolvedValue({
      runId: 'wfr_123',
      taskId: 't-abc',
      workflowId: 'wf_builtin_pirf',
      status: 'running',
    });
    const onWorkflowStarted = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_SCRATCH_PROJECT, MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onWorkflowStarted={onWorkflowStarted}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero raw <input list=...> datalist textboxes anywhere in the redesigned modal
    expect(container.querySelectorAll('input[list]')).toHaveLength(0);

    // Host v0.4.0 lacks mcp.inject -> amber upgrade banner shown
    expect(container.textContent).toContain('mcp.inject');
    expect(container.textContent).toContain('cc-host v0.4.1+');

    // Step 2 (实现) live-previews custom channel DeepSeek 中转 & model deepseek-reasoner via real StudioSelect buttons
    const implStep = container.querySelector('[data-testid="workflow-step-1"]')!;
    expect(implStep.textContent).toContain('DeepSeek 中转');
    expect(implStep.textContent).toContain('deepseek-reasoner');

    // Change Step 1 (规划) model directly from opus -> sonnet via StudioSelect
    const step1ModelTrigger = container.querySelector('button[aria-label="步骤 1 规划 模型"]') as HTMLButtonElement;
    expect(step1ModelTrigger).toBeTruthy();
    await act(async () => {
      step1ModelTrigger.click();
    });
    const sonnetOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('sonnet'),
    ) as HTMLElement;
    expect(sonnetOpt).toBeTruthy();
    await act(async () => {
      sonnetOpt.click();
    });
    expect(step1ModelTrigger.textContent).toContain('sonnet');
    expect(container.textContent).toContain('已单步微调');

    // Boundary 1: clicking Run with empty goal is blocked with validation error
    const runBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行此工作流'),
    )!;
    await act(async () => {
      runBtn.click();
    });
    expect(runSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('请填写任务目标后再启动工作流');

    // Fill goal & launch -> passes WYSIWYG stepsOverride (with sonnet on step 0), real projectId (NOT proj_chat_*), mode='worktree', maxLoops=3
    const goalTextarea = container.querySelector('textarea[aria-label="工作流任务目标"]') as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(goalTextarea, '重构登录鉴权逻辑并补充边界测试');
    });
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runSpy).toHaveBeenCalledWith(
      'wf_builtin_pirf',
      expect.objectContaining({
        projectId: 'prj_1',
        title: '重构登录鉴权逻辑并补充边界测试',
        teamTemplateId: 'tpl_default_coding_team',
        mode: 'worktree',
        maxLoops: 3,
        stepsOverride: expect.arrayContaining([
          expect.objectContaining({ name: '规划', harness: 'claude', model: 'sonnet' }),
          expect.objectContaining({ name: '实现', channelId: 'ch_deepseek', model: 'deepseek-reasoner' }),
        ]),
      }),
    );
    expect(onWorkflowStarted).toHaveBeenCalledWith('t-abc', true);

    act(() => root.unmount());
  });

  it('enforces offline host guard, uninstalled CLI preflight with 1-click fix, zero-project CTA, and active run cancel', async () => {
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({
      items: [
        {
          id: 'wfr_live_1',
          workflowId: 'wf_builtin_pirf',
          workflowName: '规划 → 实现 → 审查 → 修复（循环）',
          taskId: 't-live-1',
          taskTitle: '线上巡检任务',
          projectId: 'prj_1',
          status: 'running',
          currentStepIndex: 1,
          totalSteps: 4,
          loopCount: 1,
          autoSwitchEnabled: true,
          startedAt: NOW_ISO,
          endedAt: null,
          steps: [],
        },
      ],
    });
    const cancelSpy = vi.spyOn(workflowsApi, 'cancelRun').mockResolvedValue({
      ok: true,
      id: 'wfr_live_1',
      status: 'cancelled',
    });
    const onOpenAddProject = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. Offline host blocks launch
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_OFFLINE_PROJECT]}
          hosts={[MOCK_OFFLINE_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenAddProject={onOpenAddProject}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('OFFLINE-MAC');
    expect(container.textContent).toContain('当前离线');
    const offlineRunBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行此工作流'),
    ) as HTMLButtonElement;
    expect(offlineRunBtn.disabled).toBe(true);

    // 2. Active run live strip + 2-click armed Cancel button calls cancelRun
    expect(container.textContent).toContain('线上巡检任务');
    const cancelBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('终止工作流'),
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click(); // arm
    });
    expect(cancelSpy).not.toHaveBeenCalled();
    await act(async () => {
      cancelBtn.click(); // confirm
      await Promise.resolve();
    });
    expect(cancelSpy).toHaveBeenCalledWith('wfr_live_1');

    // 3. Uninstalled CLI (droid) flagged when team preset disabled, and 1-click auto-fix replaces it
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenAddProject={onOpenAddProject}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    const presetTrigger = container.querySelector('button[aria-label="选择团队预设"]') as HTMLButtonElement;
    await act(async () => {
      presetTrigger.click();
    });
    const noPresetOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('不套用预设'),
    ) as HTMLElement;
    await act(async () => {
      noPresetOpt.click();
    });
    const reviewStep = container.querySelector('[data-testid="workflow-step-2"]')!;
    expect(reviewStep.textContent).toContain('未安装 DROID CLI');
    const fixBtn = Array.from(reviewStep.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('一键替换为可用 CLI'),
    ) as HTMLButtonElement;
    await act(async () => {
      fixBtn.click();
    });
    expect(reviewStep.textContent).not.toContain('未安装 DROID CLI');

    // 4. Scratch-only projects -> zero real projects -> + 新建项目 CTA invokes onOpenAddProject
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_SCRATCH_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenAddProject={onOpenAddProject}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    const addProjBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('新建项目'),
    ) as HTMLButtonElement;
    await act(async () => {
      addProjBtn.click();
    });
    expect(onOpenAddProject).toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('supports Team Role StudioSelect + interactive fallback chain editing and custom workflow creation in Library view', async () => {
    const updateTeamSpy = vi.spyOn(teamsApi, 'update').mockResolvedValue({
      id: 'tpl_default_coding_team',
      slug: 'default-coding-team',
      name: '默认编码团队',
      description: '5 角色模板',
      isDefault: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      roles: [],
    });
    const createWfSpy = vi.spyOn(workflowsApi, 'create').mockResolvedValue({
      id: 'wf_custom_1',
      slug: 'wf-custom',
      name: '自定义测试流',
      description: '',
      isBuiltin: false,
      updatedAt: NOW_ISO,
      steps: [],
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to Library tab -> Team presets
    const libraryTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('团队与流水线库'),
    ) as HTMLButtonElement;
    await act(async () => {
      libraryTab.click();
    });
    expect(container.querySelectorAll('input[list]')).toHaveLength(0);

    // Add a fallback target on orchestrator card and save team template
    const orchCard = container.querySelector('[data-testid="team-role-card-orchestrator"]')!;
    const addFbBtn = Array.from(orchCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加备选'),
    ) as HTMLButtonElement;
    await act(async () => {
      addFbBtn.click();
    });
    const commitFbBtn = Array.from(orchCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('添加到降级链'),
    ) as HTMLButtonElement;
    await act(async () => {
      commitFbBtn.click();
    });
    expect(orchCard.textContent).toContain('#1 codex / gpt-5.4');

    const saveTeamBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存角色绑定'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveTeamBtn.click();
      await Promise.resolve();
    });
    expect(updateTeamSpy).toHaveBeenCalledWith(
      'tpl_default_coding_team',
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: 'orchestrator',
            fallbacks: expect.arrayContaining([
              expect.objectContaining({ harness: 'codex', model: 'gpt-5.4' }),
            ]),
          }),
        ]),
      }),
    );

    // Switch to Workflow Library subtab -> clone built-in audit workflow and create custom workflow
    const wfSubtab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('流水线模板库'),
    ) as HTMLButtonElement;
    await act(async () => {
      wfSubtab.click();
    });
    const cloneBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制改编'),
    ) as HTMLButtonElement;
    await act(async () => {
      cloneBtn.click();
    });
    const createBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建流水线'),
    ) as HTMLButtonElement;
    await act(async () => {
      createBtn.click();
      await Promise.resolve();
    });
    expect(createWfSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: expect.stringContaining('副本'),
        steps: expect.any(Array),
      }),
    );

    act(() => root.unmount());
  });

  it('resolves model-specific reasoning ladders (upgrading legacy 3-tier custom channels) and disables effort picker for non-reasoning models', async () => {
    expect(inferModelEffortLadder('claude-opus-4-6', 'claude').efforts).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ]);
    expect(inferModelEffortLadder('gpt-5.4', 'codex', 'openai_responses').efforts).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(inferModelEffortLadder('claude-opus-5-5', 'droid').efforts).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(inferModelEffortLadder('gpt-4o', 'codex').efforts).toEqual(['none']);

    const legacyChannel: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_legacy_3tier',
      slug: 'legacy-3tier',
      name: 'Legacy Gateway',
      carrierHarness: 'claude',
      models: [
        { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', isDefault: true },
        { id: 'gpt-4o', displayName: 'GPT-4o', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      ],
    };
    const resolved = resolveChannelModels(legacyChannel, undefined, MOCK_CATALOGS, MOCK_HOST.id);
    expect(resolved.effortsForModel('claude-opus-4-6')).toEqual(['low', 'medium', 'high', 'max']);
    expect(resolved.effortsForModel('gpt-4o')).toEqual(['none']);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL, legacyChannel]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch Step 1 source to Legacy Gateway -> default claude-opus-4-6 should offer 推理 · Max
    const srcTrigger = container.querySelector('button[aria-label="步骤 1 规划 执行器或渠道"]') as HTMLButtonElement;
    await act(async () => {
      srcTrigger.click();
    });
    const legacyOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Legacy Gateway'),
    ) as HTMLElement;
    expect(legacyOpt).toBeTruthy();
    await act(async () => {
      legacyOpt.click();
    });

    const effortTrigger = container.querySelector('button[aria-label="步骤 1 规划 推理强度"]') as HTMLButtonElement;
    expect(effortTrigger.disabled).toBe(false);
    await act(async () => {
      effortTrigger.click();
    });
    const effortLabels = Array.from(document.body.querySelectorAll('[role="option"]')).map((el) => el.textContent);
    expect(effortLabels).toContain('推理 · Max');
    await act(async () => {
      effortTrigger.click();
    });

    // Switch Step 1 model to gpt-4o -> effort picker disables with 不支持推理调节
    const modelTrigger = container.querySelector('button[aria-label="步骤 1 规划 模型"]') as HTMLButtonElement;
    await act(async () => {
      modelTrigger.click();
    });
    const gpt4oOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.toLowerCase().includes('gpt-4o'),
    ) as HTMLElement;
    expect(gpt4oOpt).toBeTruthy();
    await act(async () => {
      gpt4oOpt.click();
    });

    expect(effortTrigger.disabled).toBe(true);
    expect(effortTrigger.textContent).toContain('不支持推理调节');

    act(() => root.unmount());
  });

  it('surfaces selection-time quota exhaustion failover preview vs blocking guard with 1-click switch, and resumes paused runs', async () => {
    const mockQuotas: QuotaStateItem[] = [
      {
        id: 'quo_ch_deepseek',
        hostId: 'hst_win',
        harness: 'claude',
        modelKey: 'channel:ch_deepseek',
        usedPercent: 100,
        status: 'exhausted',
        resetAt: null,
        source: 'passive_event',
        detail: {},
        updatedAt: NOW_ISO,
      },
      {
        id: 'quo_codex_ok',
        hostId: 'hst_win',
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 20,
        status: 'normal',
        resetAt: null,
        source: 'cli_rpc',
        detail: {},
        updatedAt: NOW_ISO,
      },
    ];
    vi.spyOn(workflowsApi, 'listRuns').mockResolvedValue({
      items: [
        {
          id: 'wfr_paused_1',
          workflowId: 'wf_builtin_pirf',
          workflowName: '规划 → 实现 → 审查 → 修复（循环）',
          taskId: 't-paused-1',
          taskTitle: '因额度暂停的任务',
          projectId: 'prj_1',
          status: 'paused',
          currentStepIndex: 1,
          totalSteps: 4,
          loopCount: 0,
          autoSwitchEnabled: false,
          startedAt: NOW_ISO,
          endedAt: null,
          steps: [
            {
              id: 'sr_1',
              stepIndex: 1,
              stepName: '实现',
              harness: 'claude',
              channelId: 'ch_deepseek',
              role: 'implementer',
              model: 'deepseek-reasoner',
              status: 'paused',
              iteration: 1,
              verdict: 'QUOTA_EXHAUSTED',
              outputArtifactPath: null,
              startedAt: NOW_ISO,
              endedAt: NOW_ISO,
            },
          ],
        },
      ],
    });
    const resumeSpy = vi.spyOn(workflowsApi, 'resumeRun').mockResolvedValue({
      ok: true,
      id: 'wfr_paused_1',
      status: 'running',
      stepIndex: 1,
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          quotas={mockQuotas}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Paused run appears in live strip with 已暂停（额度耗尽） badge & 继续运行 button
    expect(container.textContent).toContain('已暂停（额度耗尽）');
    const resumeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('继续运行'),
    ) as HTMLButtonElement;
    expect(resumeBtn).toBeTruthy();
    await act(async () => {
      resumeBtn.click();
      await Promise.resolve();
    });
    expect(resumeSpy).toHaveBeenCalledWith('wfr_paused_1', { autoSwitchEnabled: true });

    // 2. With autoSwitch ON (default), Step 2 (ch_deepseek exhausted) shows non-blocking failover preview
    const implStep = container.querySelector('[data-testid="workflow-step-1"]')!;
    expect(implStep.textContent).toContain('执行到该步将自动降级至');
    const runBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行此工作流'),
    ) as HTMLButtonElement;
    expect(runBtn.disabled).toBe(false);

    // 3. Turn autoSwitch OFF -> Step 2 becomes blocking error & Run button disables
    const autoSwitchCheckbox = Array.from(container.querySelectorAll('label.cc-wf-check-label')).find((l) =>
      l.textContent?.includes('限流/故障自动切换执行器'),
    )?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(autoSwitchCheckbox).toBeTruthy();
    await act(async () => {
      autoSwitchCheckbox.click();
    });
    expect(implStep.textContent).toContain('未开启自动切换');
    expect(runBtn.disabled).toBe(true);

    // 4. Click 1-click 切换至备选 on Step 2 -> switches away from exhausted channel & unblocks launch
    const switchBtn = Array.from(implStep.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('切换至备选'),
    ) as HTMLButtonElement;
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn.click();
    });
    expect(implStep.textContent).not.toContain('未开启自动切换');

    // Step 4 (修复) also used ch_deepseek -> switch it too so launch button unblocks completely
    const fixStep = container.querySelector('[data-testid="workflow-step-3"]')!;
    const fixSwitchBtn = Array.from(fixStep.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('切换至备选'),
    ) as HTMLButtonElement;
    if (fixSwitchBtn) {
      await act(async () => {
        fixSwitchBtn.click();
      });
    }
    expect(runBtn.disabled).toBe(false);

    act(() => root.unmount());
  });

  it('allows adding per-step fallback models directly on Launch step cards, prioritizes them in quota failover preview, and sends fallbacks in stepsOverride', async () => {
    const runSpy = vi.spyOn(workflowsApi, 'run').mockResolvedValue({
      runId: 'wfr_step_fb',
      taskId: 't-step-fb',
      workflowId: 'wf_builtin_pirf',
      status: 'running',
    });
    const mockQuotas: QuotaStateItem[] = [
      {
        id: 'quo_claude_exh',
        hostId: 'hst_win',
        harness: 'claude',
        modelKey: 'claude-account',
        usedPercent: 100,
        status: 'exhausted',
        resetAt: null,
        source: 'cli_rpc',
        detail: {},
        updatedAt: NOW_ISO,
      },
      {
        id: 'quo_codex_ok',
        hostId: 'hst_win',
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 15,
        status: 'normal',
        resetAt: null,
        source: 'cli_rpc',
        detail: {},
        updatedAt: NOW_ISO,
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          quotas={mockQuotas}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const step0 = container.querySelector('[data-testid="workflow-step-0"]')!;
    // Open inline fallback adder directly on Step 1 card (without leaving Launch tab)
    const addStepFbBtn = step0.querySelector('button[aria-label="步骤 1 规划 添加备选模型"]') as HTMLButtonElement;
    expect(addStepFbBtn).toBeTruthy();
    await act(async () => {
      addStepFbBtn.click();
    });

    // Pick custom channel DeepSeek 中转 as Step 1's explicit fallback
    const fbSourceTrigger = step0.querySelector('button[aria-label="步骤 1 规划 新增备选 执行器或渠道"]') as HTMLButtonElement;
    expect(fbSourceTrigger).toBeTruthy();
    await act(async () => {
      fbSourceTrigger.click();
    });
    const dsOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('DeepSeek 中转'),
    ) as HTMLElement;
    expect(dsOpt).toBeTruthy();
    await act(async () => {
      dsOpt.click();
    });

    const commitStepFbBtn = Array.from(step0.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('添加到此步备选'),
    ) as HTMLButtonElement;
    expect(commitStepFbBtn).toBeTruthy();
    await act(async () => {
      commitStepFbBtn.click();
    });

    // Step 1 card displays #1 DeepSeek 中转 / deepseek-reasoner and failover preview prioritizes it over Codex!
    expect(step0.textContent).toContain('#1 DeepSeek 中转 / deepseek-reasoner');
    expect(step0.textContent).toContain('执行到该步将自动降级至：DeepSeek 中转 / deepseek-reasoner');

    // Preset bar keeps 管理 5 角色与降级链 → accessible even after customizing steps
    expect(container.textContent).toContain('管理 5 角色与降级链');

    const goalTextarea = container.querySelector('textarea[aria-label="工作流任务目标"]') as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(goalTextarea, '验证单步内联备选模型透传');
    });
    const runBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行此工作流'),
    ) as HTMLButtonElement;
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runSpy).toHaveBeenCalledWith(
      'wf_builtin_pirf',
      expect.objectContaining({
        stepsOverride: expect.arrayContaining([
          expect.objectContaining({
            name: '规划',
            fallbacks: [
              expect.objectContaining({
                harness: 'claude',
                channelId: 'ch_deepseek',
                model: 'deepseek-reasoner',
              }),
            ],
          }),
        ]),
      }),
    );

    act(() => root.unmount());
  });

  it('supports interactive Team Orchestrator mode: blocks exhausted orchestrator when autoSwitch is OFF, allows blank-prompt launch with workflowBlueprint, and jumps into chat', async () => {
    const createTaskSpy = vi.spyOn(tasksApi, 'create').mockResolvedValue({
      id: 't-orch-1',
      projectId: 'prj_1',
      hostId: 'hst_win',
      title: '总控编排会话',
      description: '',
      status: 'running',
      mode: 'worktree',
      branchName: 'cc/orch-1',
      worktreePath: 'E:/wt/t-orch-1',
      baseBranch: 'main',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'manual',
      prUrl: null,
      prNumber: null,
      autoSwitchEnabled: false,
      safeReturnEnabled: true,
      watchdogEnabled: false,
      originalHarness: null,
      originalChannelId: null,
      originalModel: null,
      parentTaskId: null,
      role: 'orchestrator',
      teamTemplateId: 'tpl_default_coding_team',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    } as TaskItem);
    const updateTeamSpy = vi.spyOn(teamsApi, 'update').mockResolvedValue({
      id: 'tpl_default_coding_team',
      slug: 'default-coding-team',
      name: '默认编码团队',
      description: '5 角色模板',
      isDefault: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      roles: [],
    });
    const onWorkflowStarted = vi.fn();

    const mockQuotas: QuotaStateItem[] = [
      {
        id: 'quo_orch_claude_exh',
        hostId: 'hst_win',
        harness: 'claude',
        modelKey: 'claude-account',
        usedPercent: 100,
        status: 'exhausted',
        resetAt: null,
        source: 'cli_rpc',
        detail: {},
        updatedAt: NOW_ISO,
      },
      {
        id: 'quo_orch_codex_ok',
        hostId: 'hst_win',
        harness: 'codex',
        modelKey: 'codex-account',
        usedPercent: 10,
        status: 'normal',
        resetAt: null,
        source: 'cli_rpc',
        detail: {},
        updatedAt: NOW_ISO,
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          quotas={mockQuotas}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onWorkflowStarted={onWorkflowStarted}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch Launch Studio to interactive Team Orchestrator mode
    const orchModeTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('总控沟通会话'),
    ) as HTMLButtonElement;
    expect(orchModeTab).toBeTruthy();
    await act(async () => {
      orchModeTab.click();
    });

    // Turn autoSwitch OFF -> exhausted orchestrator (claude/opus) blocks launch until fixed
    const autoSwitchCb = Array.from(container.querySelectorAll('label.cc-wf-check-label')).find((l) =>
      l.textContent?.includes('限流/故障自动切换执行器'),
    )?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      autoSwitchCb.click();
    });
    const launchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建并进入总控会话'),
    ) as HTMLButtonElement;
    expect(launchBtn).toBeTruthy();
    expect(launchBtn.disabled).toBe(true);

    // Click 1-click 切换至备选 on orchestrator card -> switches to healthy Codex & enables blank launch
    const orchCard = container.querySelector('[data-testid="orchestrator-role-card-orchestrator"]')!;
    const fixOrchBtn = Array.from(orchCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('切换至备选'),
    ) as HTMLButtonElement;
    expect(fixOrchBtn).toBeTruthy();
    await act(async () => {
      fixOrchBtn.click();
    });
    expect(launchBtn.disabled).toBe(false);

    // Select optional workflow blueprint
    const bpTrigger = container.querySelector('button[aria-label="选择参考流水线工序"]') as HTMLButtonElement;
    await act(async () => {
      bpTrigger.click();
    });
    const pirfBpOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('规划 → 实现 → 审查 → 修复'),
    ) as HTMLElement;
    expect(pirfBpOpt).toBeTruthy();
    await act(async () => {
      pirfBpOpt.click();
    });

    // Click 创建并进入总控会话 with empty description -> saves tweaked team, creates task, and jumps straight into chat
    await act(async () => {
      launchBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateTeamSpy).toHaveBeenCalled();
    expect(createTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'prj_1',
        title: '总控编排会话',
        description: '',
        role: 'orchestrator',
        teamTemplateId: 'tpl_default_coding_team',
        harness: 'codex',
        model: 'gpt-5.4',
        workflowBlueprint: expect.objectContaining({
          id: 'wf_builtin_pirf',
          name: expect.stringContaining('规划 → 实现'),
        }),
      }),
    );
    expect(onWorkflowStarted).toHaveBeenCalledWith('t-orch-1', true);

    act(() => root.unmount());
  });

  describe('团队草稿与远端版本', () => {
    let root: ReturnType<typeof createRoot>;
    let base: TeamTemplateItem;
    let custom: TeamTemplateItem;
    let openTask: ReturnType<typeof vi.fn>;
    const button = (text: string) =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;
    const input = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const click = async (text: string) => act(async () => button(text).click());
    async function select(label: string, value: string) {
      await act(async () => input(label).click());
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((el) => el.textContent?.includes(value))!;
      await act(async () => option.click());
    }
    async function editCustom() {
      await click('团队与流水线库');
      await click('自定义团队');
      await select('编排者 权限级别', '只读');
    }

    beforeEach(async () => {
      base = (await teamsApi.list()).items[0];
      custom = { ...base, id: 'tpl_custom', slug: 'custom', name: '自定义团队', isDefault: false };
      openTask = vi.fn();
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, custom] });
      root = createRoot(document.body.appendChild(document.createElement('div')));
      await act(async () => {
        root.render(
          <WorkflowPage projects={[MOCK_PROJECT]} hosts={[MOCK_HOST]} modelCatalogs={MOCK_CATALOGS}
            modelChannels={[MOCK_CHANNEL]} onOpenTask={openTask} />,
        );
      });
    });

    afterEach(() => act(() => root.unmount()));

    it('保存角色绑定成功后提交期望版本并清除脏态', async () => {
      await editCustom();
      const updated: TeamTemplateItem = {
        ...custom,
        updatedAt: '2026-12-23T03:00:00.000Z',
        roles: custom.roles.map((r) => r.role === 'orchestrator' ? { ...r, permissionLevel: 'read_only' as const } : r),
      };
      const update = vi.spyOn(teamsApi, 'update').mockResolvedValue(updated);
      await click('保存角色绑定');
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(custom.id, expect.objectContaining({
        expectedUpdatedAt: NOW_ISO,
        roles: expect.arrayContaining([expect.objectContaining({ role: 'orchestrator', permissionLevel: 'read_only' })]),
      }));
      expect(document.body.textContent).not.toContain('未保存');
      expect(document.body.textContent).toContain('已保存');
      expect(button('删除团队')).toBeDefined();
    });

    it('刷新未编辑模板时采用新角色，删除后回退默认团队且不触发 PUT', async () => {
      const update = vi.spyOn(teamsApi, 'update');
      await click('团队与流水线库');
      await click('自定义团队');
      const latest = { ...custom, updatedAt: '2026-12-23T03:00:00.000Z',
        roles: custom.roles.map((r) => ({ ...r, label: '远端角色' })) };
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, latest] });
      await click('刷新列表');
      expect(document.body.textContent).toContain('远端角色');
      expect(document.body.textContent).not.toContain('未保存');
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base] });
      await click('刷新列表');
      expect(document.body.textContent).toContain('默认编码团队');
      expect(document.body.textContent).not.toContain('远端角色');
      expect(button('删除团队')).toBeUndefined();
      expect(update).not.toHaveBeenCalled();
    });

    it('删除单次在途锁住团队切换，409 显示占用任务并允许针对原团队重试', async () => {
      await editCustom();
      let rejectDelete!: (error: ApiError) => void;
      const deletion = vi.spyOn(teamsApi, 'delete')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectDelete = reject; }))
        .mockResolvedValueOnce({ ok: true });
      await click('删除团队');
      const confirm = button('确认删除？');
      await act(async () => {
        confirm.click();
        confirm.click();
      });
      expect(deletion).toHaveBeenCalledTimes(1);
      expect(button('删除团队').disabled).toBe(true);
      expect(button('默认编码团队').disabled).toBe(true);
      await act(async () => rejectDelete(new ApiError(409, 'TEAM_TEMPLATE_IN_USE', {
        activeTaskCount: 2,
        activeTaskIds: ['task_active_1', 'task_active_2'],
      })));

      expect(button('打开任务 task_active_1')).toBeDefined();
      expect(button('打开任务 task_active_2')).toBeDefined();
      await click('打开任务 task_active_2');
      expect(openTask).not.toHaveBeenCalled();
      await click('继续编辑');
      expect(input('编排者 权限级别').textContent).toContain('只读');
      await click('打开任务 task_active_2');
      await click('放弃草稿并打开任务');
      expect(openTask).toHaveBeenCalledExactlyOnceWith('task_active_2');

      await click('重试删除团队');
      expect(deletion.mock.calls).toEqual([[custom.id], [custom.id]]);
      expect(button('打开任务 task_active_1')).toBeUndefined();
      expect(document.body.textContent).toContain(`5 角色团队预设 · ${base.name}`);
    });

    it('备选执行器草稿跟随原角色重排，模板删除后关闭表单', async () => {
      await click('团队与流水线库');
      await click('自定义团队');
      const roleCard = (role: string) => document.querySelector(`[data-testid="team-role-card-${role}"]`)!;
      const openAdder = async (role: string) => {
        const trigger = Array.from(roleCard(role).querySelectorAll('button'))
          .find((b) => b.textContent?.includes('+ 添加备选'))!;
        await act(async () => trigger.click());
      };
      await openAdder('orchestrator');
      const original = input('编排者 新增备选 模型');
      expect(original).toBeTruthy();
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, { ...custom, roles: [...custom.roles].reverse() }] });
      await click('刷新列表');
      expect(roleCard('orchestrator').contains(original)).toBe(true);
      expect(roleCard('reviewer').querySelector('.cc-wf-fallback-adder')).toBeNull();
      await click('添加到降级链');
      expect(roleCard('orchestrator').querySelector('.cc-wf-fallback-chip')).toBeTruthy();
      expect(roleCard('reviewer').querySelector('.cc-wf-fallback-chip')).toBeNull();

      await click('重置');
      await openAdder('orchestrator');
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base] });
      await click('刷新列表');
      expect(document.body.textContent).toContain(`5 角色团队预设 · ${base.name}`);
      expect(document.querySelector('.cc-wf-fallback-adder')).toBeNull();
    });

    it('dedupes legacy duplicate role bindings deterministically (last wins) after refresh', async () => {
      const update = vi.spyOn(teamsApi, 'update');
      await click('团队与流水线库');
      await click('自定义团队');
      const dupCustom: TeamTemplateItem = {
        ...custom,
        updatedAt: '2026-12-23T03:10:00.000Z',
        roles: [
          ...custom.roles,
          { ...custom.roles[0]!, label: '旧编排', model: 'opus', permissionLevel: 'full_auto' },
          { ...custom.roles[0]!, label: '新编排', model: 'sonnet', permissionLevel: 'read_only' },
        ],
      };
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, dupCustom] });
      await click('刷新列表');

      const cards = document.querySelectorAll('[data-testid^="team-role-card-"]');
      expect(cards).toHaveLength(custom.roles.length);
      const orchCard = document.querySelector('[data-testid="team-role-card-orchestrator"]')!;
      expect(orchCard.textContent).toContain('新编排');
      expect(orchCard.textContent).not.toContain('旧编排');
      expect(input('新编排 权限级别').textContent).toContain('只读');
      expect(update).not.toHaveBeenCalled();
    });

    it('只改第二步 Prompt 后刷新并另存，保留库内 sonnet 草稿与流水线 Prompt', async () => {
      const step = document.querySelector('[data-testid="workflow-step-1"]')!;
      await act(async () => step.querySelector<HTMLButtonElement>('[aria-expanded]')!.click());
      const prompt = '按 {{plan}} 实施并给出自测结果';
      await act(async () => setTextareaValue(step.querySelector('textarea')!, prompt));
      await click('团队与流水线库');
      await select('编排者 模型', 'sonnet');
      await click('刷新列表');
      await click('启动流水线');
      expect(input('步骤 1 规划 模型').textContent).toContain('sonnet');
      const roles = base.roles.map((r) => r.role === 'orchestrator' ? { ...r, model: 'sonnet' } : r);
      const create = vi.spyOn(teamsApi, 'create').mockResolvedValue({ ...custom, roles });
      await click('另存为团队预设');
      await click('保存新预设');
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ roles }));
      expect(step.querySelector('textarea')!.value).toBe(prompt);
      expect(input('步骤 1 规划 模型').textContent).toContain('sonnet');
      expect(document.body.textContent).not.toContain('未保存');
    });

    it('另存只合并明确微调的模型和权限，重复角色的未编辑步骤不覆盖修改', async () => {
      await select('步骤 1 规划 模型', 'sonnet');
      await select('步骤 4 修复 模型', 'deepseek-chat');
      const step = document.querySelector('[data-testid="workflow-step-1"]')!;
      await act(async () => step.querySelector<HTMLButtonElement>('[aria-expanded]')!.click());
      await select('步骤 2 权限级别', '只读');
      const roles = base.roles.map((r) => {
        if (r.role === 'orchestrator') return { ...r, model: 'sonnet' };
        if (r.role === 'implementer') return { ...r, model: 'deepseek-chat', permissionLevel: 'read_only' as const };
        return r;
      });
      const create = vi.spyOn(teamsApi, 'create').mockResolvedValue({ ...custom, roles });
      await click('另存为团队预设');
      await click('保存新预设');
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ roles }));
    });

    it('另存失败保留原位重试，并在成功时保留两次请求期间继续编辑的 Prompt', async () => {
      const step = document.querySelector('[data-testid="workflow-step-1"]')!;
      await act(async () => step.querySelector<HTMLButtonElement>('[aria-expanded]')!.click());
      const prompt = step.querySelector('textarea')!;
      await act(async () => setTextareaValue(prompt, '提交时的 Prompt'));
      await select('步骤 1 规划 模型', 'sonnet');
      await select('选择审查修复循环上限', '最多 5 轮');
      let rejectCreate!: (error: ApiError) => void;
      let resolveCreate!: (team: TeamTemplateItem) => void;
      const create = vi.spyOn(teamsApi, 'create')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCreate = reject; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
      await click('另存为团队预设');
      const name = input('新团队预设名称').value;
      await click('保存新预设');
      await act(async () => setTextareaValue(prompt, '第一次请求期间编辑'));
      await act(async () => rejectCreate(new ApiError(500, '保存失败')));
      expect(prompt.value).toBe('第一次请求期间编辑');
      expect(input('新团队预设名称').value).toBe(name);
      expect(button('保存新预设').disabled).toBe(false);

      await click('保存新预设');
      await act(async () => setTextareaValue(prompt, '重试期间编辑的 Prompt'));
      await select('步骤 1 规划 模型', 'opus');
      const submitted = create.mock.calls[1]![0];
      expect(submitted.roles[0]!.model).toBe('sonnet');
      expect(submitted.roles[1]).not.toHaveProperty('promptTemplate');
      expect(submitted.roles[1]).not.toHaveProperty('maxLoops');
      await act(async () => resolveCreate({ ...custom, name, roles: submitted.roles }));
      expect(prompt.value).toBe('重试期间编辑的 Prompt');
      expect(input('选择团队预设').textContent).toContain(name);
      expect(input('步骤 1 规划 模型').textContent).toContain('opus');
      expect(input('选择审查修复循环上限').textContent).toContain('最多 5 轮');
      expect(button('保存步骤编排').disabled).toBe(false);
    });

    it('另存回执保留已切换工作流的预设和 Prompt', async () => {
      await select('步骤 1 规划 模型', 'sonnet');
      let resolveCreate!: (team: TeamTemplateItem) => void;
      vi.spyOn(teamsApi, 'create').mockImplementationOnce(
        () => new Promise((resolve) => { resolveCreate = resolve; }),
      );
      await click('另存为团队预设');
      await click('保存新预设');
      await click('只读代码审查');
      await click('放弃修改并切换');
      const step = document.querySelector('[data-testid="workflow-step-0"]')!;
      await act(async () => step.querySelector<HTMLButtonElement>('[aria-expanded]')!.click());
      const prompt = step.querySelector('textarea')!;
      await act(async () => setTextareaValue(prompt, '切换后开始编辑'));
      await act(async () => resolveCreate(custom));
      expect(prompt.value).toBe('切换后开始编辑');
      expect(input('选择团队预设').textContent).toContain(base.name);
      expect(document.body.textContent).toContain(`已另存为团队预设「${custom.name}」`);
    });

    it('三处切换均须确认，删除冲突保留草稿并阻止套用预设，另存只提交原草稿', async () => {
      await editCustom();
      await click('默认编码团队');
      expect(button('确认放弃修改并切至')).toBeDefined();
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      await click('启动流水线');
      await select('选择团队预设', '默认编码团队');
      expect(input('选择团队预设').textContent).toContain('自定义团队');
      await click('取消');
      await click('总控沟通会话');
      await select('选择总控团队预设', '默认编码团队');
      expect(input('选择总控团队预设').textContent).toContain('自定义团队');
      await click('取消');
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base] });
      await click('刷新列表');
      expect(button('创建并进入总控会话').disabled).toBe(true);
      expect(button('强制覆盖保存')).toBeUndefined();
      await click('全自动按步流水线');
      expect(button('运行此工作流').disabled).toBe(true);
      const create = vi.spyOn(teamsApi, 'create').mockResolvedValue({ ...custom, id: 'tpl_copy', name: '独立副本' });
      await click('另存为新团队');
      expect(create).toHaveBeenCalledWith(expect.objectContaining({
        roles: expect.arrayContaining([expect.objectContaining({ role: 'orchestrator', permissionLevel: 'read_only' })]),
      }));
      expect(input('选择团队预设').textContent).toContain('独立副本');
      expect(document.body.textContent).not.toContain('未保存');
    });

    it('总控遇到 409 时保留标题和目标，强制保存使用冲突快照版本，二次冲突可加载最新', async () => {
      await editCustom();
      await click('启动流水线');
      await click('总控沟通会话');
      const goal = document.querySelector<HTMLTextAreaElement>('[aria-label="总控会话首条指令"]')!;
      const title = input('总控会话标题');
      await act(async () => {
        setTextareaValue(goal, '保留目标');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, '保留标题');
        title.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const latest = { ...custom, updatedAt: '2026-12-23T03:00:00.000Z' };
      const newer = { ...custom, updatedAt: '2026-12-24T03:00:00.000Z' };
      const conflict = (snapshot: TeamTemplateItem) => new ApiError(409, 'TEAM_TEMPLATE_VERSION_CONFLICT', {
        error: 'TEAM_TEMPLATE_VERSION_CONFLICT', latest: snapshot,
      });
      const update = vi.spyOn(teamsApi, 'update')
        .mockRejectedValueOnce(conflict(latest)).mockRejectedValueOnce(conflict(newer));
      const start = vi.spyOn(tasksApi, 'create');
      await click('启动总控沟通会话');
      expect(update).toHaveBeenCalledWith(custom.id, expect.objectContaining({ expectedUpdatedAt: NOW_ISO }));
      expect(button('启动总控沟通会话').disabled).toBe(true);
      await act(async () => {
        goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      });
      expect(start).not.toHaveBeenCalled();
      expect(title.value).toBe('保留标题');
      expect(goal.value).toBe('保留目标');
      await click('强制覆盖保存');
      expect(update).toHaveBeenLastCalledWith(custom.id, expect.objectContaining({
        expectedUpdatedAt: latest.updatedAt,
        roles: expect.arrayContaining([expect.objectContaining({ role: 'orchestrator', permissionLevel: 'read_only' })]),
      }));
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, newer] });
      await click('加载最新配置');
      expect(button('启动总控沟通会话').disabled).toBe(false);
      expect(document.body.textContent).not.toContain('未保存');
      expect(goal.value).toBe('保留目标');
    });

    it('启动前发现预设已变更时保留任务目标，确认切换后才放弃草稿', async () => {
      await editCustom();
      await click('启动流水线');
      const goal = document.querySelector<HTMLTextAreaElement>('[aria-label="工作流任务目标"]')!;
      await act(async () => setTextareaValue(goal, '保留流水线目标'));
      const run = vi.spyOn(workflowsApi, 'run');
      const remote = { ...custom, updatedAt: '2026-12-23T03:00:00.000Z' };
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base, remote] });
      await click('运行此工作流');
      expect(run).not.toHaveBeenCalled();
      expect(button('运行此工作流').disabled).toBe(true);
      await select('选择团队预设', '默认编码团队');
      await click('确认放弃修改并切至');
      expect(input('选择团队预设').textContent).toContain('默认编码团队');
      expect(document.body.textContent).not.toContain('未保存');
      expect(goal.value).toBe('保留流水线目标');
    });

    it('内联团队名隔离 Esc 和 IME 229，网络失败保留表单并允许重试', async () => {
      await editCustom();
      await click('新建团队');
      const name = input('新建团队模板名称');
      const create = vi.spyOn(teamsApi, 'create').mockRejectedValue(new ApiError(0, '网络中断', undefined, { isNetwork: true }));
      await act(async () => {
        name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
      });
      expect(create).not.toHaveBeenCalled();
      await click('创建并切换');
      expect(create).toHaveBeenCalledTimes(1);
      expect(name.value).toContain('自定义团队');
      expect(button('创建并切换').disabled).toBe(false);
      expect(document.body.textContent).toContain('未保存修改');
      const parent = vi.fn();
      window.addEventListener('keydown', parent);
      try {
        await act(async () => {
          name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(parent).not.toHaveBeenCalled();
        expect(input('新建团队模板名称')).toBeNull();
      } finally {
        window.removeEventListener('keydown', parent);
      }
    });

    it('总控启动遇 404 时保留标题目标与草稿，可放弃草稿回退默认团队', async () => {
      await editCustom();
      await click('启动流水线');
      await click('总控沟通会话');
      const goal = document.querySelector<HTMLTextAreaElement>('[aria-label="总控会话首条指令"]')!;
      const title = input('总控会话标题');
      await act(async () => {
        setTextareaValue(goal, '保留已删总控目标');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, '保留已删总控标题');
        title.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const update = vi.spyOn(teamsApi, 'update').mockRejectedValue(new ApiError(404, 'Team template not found'));
      const start = vi.spyOn(tasksApi, 'create');
      await click('启动总控沟通会话');
      expect(update).toHaveBeenCalledWith(custom.id, expect.objectContaining({ expectedUpdatedAt: NOW_ISO }));
      expect(start).not.toHaveBeenCalled();
      expect(button('启动总控沟通会话').disabled).toBe(true);
      expect(title.value).toBe('保留已删总控标题');
      expect(goal.value).toBe('保留已删总控目标');
      expect(document.body.textContent).toContain('已被删除，当前角色草稿已保留');
      expect(button('强制覆盖保存')).toBeUndefined();
      vi.mocked(teamsApi.list).mockResolvedValue({ items: [base] });
      await click('放弃草稿并加载默认团队');
      expect(input('选择总控团队预设').textContent).toContain('默认编码团队');
      expect(button('启动总控沟通会话').disabled).toBe(false);
      expect(document.body.textContent).not.toContain('未保存');
      expect(title.value).toBe('保留已删总控标题');
      expect(goal.value).toBe('保留已删总控目标');
    });

    it('删除单飞，使用中拒绝保留草稿，保存 404 后不再提交到默认团队', async () => {
      await editCustom();
      const remove = vi.spyOn(teamsApi, 'delete').mockRejectedValue(new ApiError(409, 'TEAM_TEMPLATE_IN_USE'));
      await click('删除团队');
      const confirm = button('确认删除');
      await act(async () => {
        confirm.click();
        confirm.click();
      });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain('无法删除');
      expect(document.body.textContent).toContain('未保存修改');
      const update = vi.spyOn(teamsApi, 'update').mockRejectedValue(new ApiError(404, 'Team template not found'));
      await click('保存角色绑定');
      expect(update).toHaveBeenCalledWith(custom.id, expect.objectContaining({ expectedUpdatedAt: NOW_ISO }));
      expect(button('保存角色绑定').disabled).toBe(true);
      expect(button('删除团队')).toBeUndefined();
      expect(document.body.textContent).toContain('当前角色草稿已保留');
    });
  });

  it('guards WorkflowExecutorPicker custom model input against IME Enter and isolates Escape from parent modals', async () => {
    const parentEsc = vi.fn();
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') parentEsc();
    };
    window.addEventListener('keydown', onWinKey);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <WorkflowPage
            projects={[MOCK_SCRATCH_PROJECT, MOCK_PROJECT]}
            hosts={[MOCK_HOST]}
            modelCatalogs={MOCK_CATALOGS}
            modelChannels={[MOCK_CHANNEL]}
            onWorkflowStarted={vi.fn()}
            onOpenTask={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // Open step 1 model StudioSelect and pick the custom model option
      const modelTrigger = container.querySelector(
        'button[aria-label="步骤 1 规划 模型"]',
      ) as HTMLButtonElement;
      expect(modelTrigger).toBeTruthy();
      await act(async () => {
        modelTrigger.click();
      });
      const customOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('手动输入模型 ID'),
      ) as HTMLElement;
      expect(customOpt).toBeTruthy();
      await act(async () => {
        customOpt.click();
      });

      const input = container.querySelector(
        'input[aria-label="步骤 1 规划 自定义模型 ID"]',
      ) as HTMLInputElement;
      expect(input).toBeTruthy();

      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(input, 'my-custom-model');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      // IME composing Enter must NOT commit/close the input
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
      });
      expect(container.querySelector('input[aria-label="步骤 1 规划 自定义模型 ID"]')).toBeTruthy();

      // Escape closes custom model input without bubbling to parent modal listener
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(parentEsc).not.toHaveBeenCalled();
      expect(container.querySelector('input[aria-label="步骤 1 规划 自定义模型 ID"]')).toBeNull();
    } finally {
      window.removeEventListener('keydown', onWinKey);
      act(() => root.unmount());
    }
  });

  it('persists per-step model orchestration edits (including same-role step divergence, cleared empty fallbacks, and advanced prompt) across unmount/remount, and supports syncing to active team & dirty scenario guard', async () => {
    let storedPirfSteps = [
      { name: '规划', role: 'orchestrator', harness: 'claude' as const, model: 'opus', effort: 'high', permissionLevel: 'read_only' as const, promptTemplate: '{{task_goal}}', outputArtifact: 'plan.md' },
      { name: '实现', role: 'implementer', harness: 'codex' as const, model: 'gpt-5.4', effort: 'xhigh', permissionLevel: 'auto_in_worktree' as const, promptTemplate: '{{plan}}' },
      { name: '审查', role: 'reviewer', harness: 'claude' as const, model: 'opus', effort: 'high', permissionLevel: 'read_only' as const, promptTemplate: '{{diff_summary}}', outputArtifact: 'review.md', reviewGate: true },
      { name: '修复', role: 'implementer', harness: 'codex' as const, model: 'gpt-5.4', effort: 'xhigh', permissionLevel: 'auto_in_worktree' as const, promptTemplate: '{{review}}', loopBackToStep: 2, maxLoops: 3 },
    ];
    const factoryPirfSteps = storedPirfSteps.map((s) => ({ ...s }));

    vi.spyOn(workflowsApi, 'list').mockImplementation(async () => ({
      items: [
        {
          id: 'wf_builtin_pirf',
          slug: 'builtin-plan-impl-review-fix',
          name: '规划 → 实现 → 审查 → 修复（循环）',
          description: '标准多 Agent 流水线',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: storedPirfSteps.map((s) => ({ ...s })),
        },
        {
          id: 'wf_builtin_audit',
          slug: 'builtin-readonly-code-audit',
          name: '只读代码审查（架构规范 + 边界安全）',
          description: '纯只读双模型代码审计',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: [
            { name: '架构审查', role: 'reviewer', harness: 'claude', model: 'opus', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{task_goal}}', outputArtifact: 'plan.md' },
            { name: '边界终审', role: 'orchestrator', harness: 'codex', model: 'gpt-5.4', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{plan}}', outputArtifact: 'review.md' },
          ],
        },
      ],
    }));

    vi.spyOn(teamsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'tpl_default_coding_team',
          slug: 'default-coding-team',
          name: '默认编码团队',
          description: '5 角色模板',
          isDefault: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          roles: [
            {
              role: 'orchestrator',
              label: '编排者',
              harness: 'claude',
              channelId: null,
              model: 'opus',
              effort: 'high',
              permissionLevel: 'auto_in_worktree',
              fallbacks: [{ harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' }],
            },
            {
              role: 'implementer',
              label: '实施者',
              harness: 'claude',
              channelId: 'ch_deepseek',
              model: 'deepseek-reasoner',
              effort: 'high',
              permissionLevel: 'auto_in_worktree',
              fallbacks: [{ harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' }],
            },
            {
              role: 'reviewer',
              label: '审查者',
              harness: 'codex',
              channelId: null,
              model: 'gpt-5.4',
              effort: 'high',
              permissionLevel: 'read_only',
              fallbacks: [],
            },
          ],
        },
      ],
    });

    const saveStepsSpy = vi
      .spyOn(workflowsApi as unknown as { saveSteps: (id: string, body: { steps: typeof storedPirfSteps }) => Promise<unknown> }, 'saveSteps')
      .mockImplementation(async (_id, body) => {
        storedPirfSteps = body.steps.map((s) => ({ ...s, pinnedExecutor: true }));
        return {
          id: 'wf_builtin_pirf',
          slug: 'builtin-plan-impl-review-fix',
          name: '规划 → 实现 → 审查 → 修复（循环）',
          description: '标准多 Agent 流水线',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: storedPirfSteps,
        };
      });

    const resetStepsSpy = vi
      .spyOn(workflowsApi as unknown as { resetSteps: (id: string) => Promise<unknown> }, 'resetSteps')
      .mockImplementation(async () => {
        storedPirfSteps = factoryPirfSteps.map((s) => ({ ...s }));
        return {
          id: 'wf_builtin_pirf',
          slug: 'builtin-plan-impl-review-fix',
          name: '规划 → 实现 → 审查 → 修复（循环）',
          description: '标准多 Agent 流水线',
          isBuiltin: true,
          updatedAt: NOW_ISO,
          steps: storedPirfSteps,
        };
      });

    const onDirtyChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
          {...({ onDirtyChange } as Record<string, unknown>)}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Change Step 1 (规划) model opus -> sonnet, clear its inherited fallback chain (#1 codex / gpt-5.4), and customize Prompt
    const step1ModelTrigger = container.querySelector('button[aria-label="步骤 1 规划 模型"]') as HTMLButtonElement;
    await act(async () => {
      step1ModelTrigger.click();
    });
    const sonnetOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('sonnet'),
    ) as HTMLElement;
    await act(async () => {
      sonnetOpt.click();
    });

    const step0Card = container.querySelector('[data-testid="workflow-step-0"]')!;
    const removeFbBtn = step0Card.querySelector('button[aria-label="移除步骤备选 gpt-5.4"]') as HTMLButtonElement;
    expect(removeFbBtn).toBeTruthy();
    await act(async () => {
      removeFbBtn.click();
    });
    expect(step0Card.textContent).not.toContain('#1 codex / gpt-5.4');

    const advBtn = Array.from(step0Card.querySelectorAll('button')).find((b) => b.textContent === '高级') as HTMLButtonElement;
    await act(async () => {
      advBtn.click();
    });
    const promptArea = step0Card.querySelector('textarea[aria-label="步骤 1 规划 Prompt 模板"]') as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(promptArea, '自定义规划提示词：{{task_goal}}');
    });

    // 2. Diverge Step 4 (修复, role=implementer) to built-in Codex / gpt-5.3-codex while Step 2 (实现, role=implementer) stays on DeepSeek 中转
    const step4SrcTrigger = container.querySelector('button[aria-label="步骤 4 修复 执行器或渠道"]') as HTMLButtonElement;
    await act(async () => {
      step4SrcTrigger.click();
    });
    const codexSrcOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Codex'),
    ) as HTMLElement;
    await act(async () => {
      codexSrcOpt.click();
    });
    const step4ModelTrigger = container.querySelector('button[aria-label="步骤 4 修复 模型"]') as HTMLButtonElement;
    await act(async () => {
      step4ModelTrigger.click();
    });
    const codex53Opt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('gpt-5.3-codex'),
    ) as HTMLElement;
    await act(async () => {
      codex53Opt.click();
    });

    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // 3. Clicking another scenario card while dirty opens inline switch guard instead of losing edits
    const auditScenarioTab = Array.from(container.querySelectorAll('button.cc-wf-scenario-card')).find((b) =>
      b.textContent?.includes('只读代码审查'),
    ) as HTMLButtonElement;
    await act(async () => {
      auditScenarioTab.click();
    });
    expect(container.querySelector('[data-testid="workflow-scenario-switch-confirm"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="workflow-scenario-switch-confirm"]')).toBeNull();

    // 4. Click 保存步骤编排 directly on Card 2 ("2. 步骤模型编排")
    const saveOrchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存步骤编排'),
    ) as HTMLButtonElement;
    expect(saveOrchBtn).toBeTruthy();
    await act(async () => {
      saveOrchBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(saveStepsSpy).toHaveBeenCalledWith(
      'wf_builtin_pirf',
      expect.objectContaining({
        steps: expect.arrayContaining([
          expect.objectContaining({
            name: '规划',
            model: 'sonnet',
            fallbacks: [],
            promptTemplate: '自定义规划提示词：{{task_goal}}',
          }),
          expect.objectContaining({
            name: '实现',
            channelId: 'ch_deepseek',
            model: 'deepseek-reasoner',
          }),
          expect.objectContaining({
            name: '修复',
            harness: 'codex',
            channelId: null,
            model: 'gpt-5.3-codex',
          }),
        ]),
      }),
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // 5. Unmount & remount <WorkflowPage /> (simulating closing 工作流 TAB and reopening) -> all saved per-step edits survive intact!
    act(() => root.unmount());
    container.innerHTML = '';
    root = createRoot(container);
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelCatalogs={MOCK_CATALOGS}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const remountStep0 = container.querySelector('[data-testid="workflow-step-0"]')!;
    const remountStep1 = container.querySelector('[data-testid="workflow-step-1"]')!;
    const remountStep3 = container.querySelector('[data-testid="workflow-step-3"]')!;
    expect(remountStep0.textContent).toContain('sonnet');
    expect(remountStep0.textContent).not.toContain('#1 codex / gpt-5.4');
    expect(remountStep1.textContent).toContain('DeepSeek 中转');
    expect(remountStep3.textContent).toContain('gpt-5.3-codex');

    // 6. Click 恢复模板默认 -> calls resetSteps and re-inherits 默认编码团队
    const resetDefaultBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('恢复模板默认'),
    ) as HTMLButtonElement;
    expect(resetDefaultBtn).toBeTruthy();
    await act(async () => {
      resetDefaultBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resetStepsSpy).toHaveBeenCalledWith('wf_builtin_pirf');
    expect(container.querySelector('[data-testid="workflow-step-0"]')!.textContent).toContain('opus');
    expect(container.querySelector('[data-testid="workflow-step-3"]')!.textContent).toContain('DeepSeek 中转');

    act(() => root.unmount());
  });

  it('enumerates per-host native subscriptions (Windows + macOS), cross-host Factory Droid subscription accounts, and custom channels matching 订阅额度, with 1-click sibling project switch', async () => {
    const winHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_win',
      name: 'DESKTOP-Q6CO5U9',
      os: 'windows',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.162.1' },
        { kind: 'droid', installed: true, version: '1.42.0' },
        { kind: 'antigravity', installed: true, version: '1.6.4' },
      ],
    };
    const macHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_mac',
      name: 'MAC-DEV',
      os: 'darwin',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.171.0' },
        { kind: 'droid', installed: true, version: '0.228.0' },
        { kind: 'antigravity', installed: true, version: '1.6.4' },
        { kind: 'dsh', installed: false, version: '' },
      ],
    };
    const winProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_win',
      hostId: 'hst_win',
      name: 'cc-agent',
      repoPath: 'E:/githome/cc-agent',
    };
    const macProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_mac',
      hostId: 'hst_mac',
      name: 'CC-AGENT',
      repoPath: '/Users/gordon/githome/CC-AGENT',
    };
    const droidSubHugo: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_droid_hugo',
      slug: 'droid-hugo',
      name: 'Droid 订阅账号 hugo',
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      models: [{ id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', isDefault: true }],
    };
    const droidSubQq: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_droid_qq',
      slug: 'droid-qq',
      name: 'Droid 订阅账号 qq',
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      models: [{ id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isDefault: true }],
    };
    const hubChannel: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_hub',
      slug: 'hub',
      name: 'hub',
      wireProtocol: 'auto',
      carrierHarness: 'codex',
      models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }],
    };
    const multiHostCatalogs: StoredHarnessCatalogItem[] = [
      ...MOCK_CATALOGS,
      {
        hostId: 'hst_win',
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [{ id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true }],
        defaultModel: 'gemini-4-carbon',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        hostId: 'hst_mac',
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        hostId: 'hst_mac',
        harness: 'codex',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
        defaultModel: 'gpt-5.4',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ];
    const multiHostQuotas: QuotaStateItem[] = [
      { id: 'q_win_codex', hostId: 'hst_win', harness: 'codex', modelKey: 'codex-account', usedPercent: 38, status: 'normal', resetAt: null, source: 'local_transcript', detail: { planType: 'prolite' }, updatedAt: NOW_ISO },
      { id: 'q_mac_codex', hostId: 'hst_mac', harness: 'codex', modelKey: 'codex-account', usedPercent: 3, status: 'normal', resetAt: null, source: 'active_push', detail: { planType: 'prolite' }, updatedAt: NOW_ISO },
      { id: 'q_win_ag_gem', hostId: 'hst_win', harness: 'antigravity', modelKey: 'gemini-models', usedPercent: 85, status: 'warning', resetAt: null, source: 'active_rpc', detail: {}, updatedAt: NOW_ISO },
      { id: 'q_mac_ag_gem', hostId: 'hst_mac', harness: 'antigravity', modelKey: 'gemini-models', usedPercent: 20, status: 'normal', resetAt: null, source: 'active_rpc', detail: {}, updatedAt: NOW_ISO },
      { id: 'q_droid_hugo', hostId: 'hst_win', harness: 'droid', modelKey: 'channel:ch_droid_hugo', usedPercent: 28, status: 'normal', resetAt: null, source: 'active_rpc', detail: {}, updatedAt: NOW_ISO },
      { id: 'q_droid_qq', hostId: 'hst_win', harness: 'droid', modelKey: 'channel:ch_droid_qq', usedPercent: 75, status: 'normal', resetAt: null, source: 'active_rpc', detail: {}, updatedAt: NOW_ISO },
    ];

    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      items: [
        {
          key: 'host:hst_win::native::codex',
          scopeKey: 'host:hst_win::codex',
          harness: 'codex',
          channelId: null,
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          title: 'OpenAI Codex',
          planId: 'codex_prolite',
          planLabel: 'ChatGPT Pro Lite ($100/月)',
          planSource: 'telemetry_detected',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 38, remainingPercent: 62, status: 'normal' },
          pools: [],
        },
        {
          key: 'host:hst_mac::native::codex',
          scopeKey: 'host:hst_mac::codex',
          harness: 'codex',
          channelId: null,
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'OpenAI Codex',
          planId: 'codex_prolite',
          planLabel: 'ChatGPT Pro Lite ($100/月)',
          planSource: 'telemetry_detected',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 3, remainingPercent: 97, status: 'normal' },
          pools: [],
        },
        {
          key: 'host:hst_mac::native::antigravity',
          scopeKey: 'host:hst_mac::antigravity',
          harness: 'antigravity',
          channelId: null,
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'Google Antigravity',
          planId: 'agy_ultra',
          planLabel: 'Google AI Ultra ($199.99/月)',
          planSource: 'user_configured',
          window5h: { supported: true, usedPercent: 20, remainingPercent: 80, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 20, remainingPercent: 80, status: 'normal' },
          pools: [],
        },
        {
          key: 'channel:ch_droid_hugo',
          scopeKey: 'channel:ch_droid_hugo',
          harness: 'droid',
          channelId: 'ch_droid_hugo',
          hostId: null,
          hostName: null,
          title: 'Factory Droid · Droid 订阅账号 hugo',
          planId: 'droid_auto',
          planLabel: '官方遥测直显',
          planSource: 'unconfigured',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 28, remainingPercent: 72, status: 'normal' },
          pools: [],
        },
      ],
    } as unknown as SubscriptionQuotaDashboardResponse);

    const saveStepsSpy = vi.spyOn(workflowsApi, 'saveSteps').mockImplementation(async (_id, body) => ({
      id: 'wf_builtin_pirf',
      slug: 'builtin-plan-impl-review-fix',
      name: '规划 → 实现 → 审查 → 修复（循环）',
      description: '标准多 Agent 流水线',
      isBuiltin: true,
      updatedAt: NOW_ISO,
      steps: body.steps,
    }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[winProject, macProject]}
          hosts={[winHost, macHost]}
          quotas={multiHostQuotas}
          modelCatalogs={multiHostCatalogs}
          modelChannels={[droidSubHugo, droidSubQq, hubChannel]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Step 1 subscription selector and verify full multi-host + shared Droid + custom channel groups
    const step1SrcBtn = container.querySelector(
      'button[aria-label="步骤 1 规划 执行器或渠道"]',
    ) as HTMLButtonElement;
    await act(async () => {
      step1SrcBtn.click();
    });

    const menuText = document.body.querySelector('.cc-studio-select-menu')?.textContent ?? '';
    expect(menuText).toContain('本机原生订阅 · DESKTOP-Q6CO5U9 (Windows)');
    expect(menuText).toContain('本机原生订阅 · MAC-DEV (macOS)');
    expect(menuText).toContain('跨主机共享订阅渠道');
    expect(menuText).toContain('自定义模型渠道');

    const optLabels = Array.from(document.body.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(optLabels.some((t) => t.includes('OpenAI Codex · DESKTOP-Q6CO5U9') && t.includes('62%'))).toBe(true);
    expect(optLabels.some((t) => t.includes('OpenAI Codex · MAC-DEV') && t.includes('97%'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Google Antigravity · MAC-DEV'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 hugo'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 qq'))).toBe(true);
    expect(optLabels.some((t) => t.includes('hub (codex)'))).toBe(true);
    // Installed native Factory Droid on Windows/Mac remains selectable alongside cross-host shared Droid accounts
    expect(optLabels.some((t) => t.startsWith('Factory Droid · DESKTOP-Q6CO5U9'))).toBe(true);
    expect(optLabels.some((t) => t.startsWith('Factory Droid · MAC-DEV'))).toBe(true);

    // Pick Google Antigravity · MAC-DEV on Step 1 -> loads MAC-DEV's gemini-4-neon & shows 1-click sibling project switch
    const macAgOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.includes('Google Antigravity · MAC-DEV'),
    ) as HTMLElement;
    expect(macAgOpt).toBeTruthy();
    await act(async () => {
      macAgOpt.click();
    });

    const step0Card = container.querySelector('[data-testid="workflow-step-0"]')!;
    expect(step0Card.textContent).toContain('gemini-4-neon');
    expect(step0Card.textContent).toContain('MAC-DEV');

    // Switch Step 2 (实现) to cross-host shared Droid 订阅账号 hugo
    const step2SrcBtn = container.querySelector(
      'button[aria-label="步骤 2 实现 执行器或渠道"]',
    ) as HTMLButtonElement;
    await act(async () => {
      step2SrcBtn.click();
    });
    const hugoOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.includes('Factory Droid · Droid 订阅账号 hugo'),
    ) as HTMLElement;
    expect(hugoOpt).toBeTruthy();
    await act(async () => {
      hugoOpt.click();
    });

    // Save orchestration preserves hostId='hst_mac' on Step 1 and channelId='ch_droid_hugo' on Step 2
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存步骤编排'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(saveStepsSpy).toHaveBeenCalledWith(
      'wf_builtin_pirf',
      expect.objectContaining({
        steps: expect.arrayContaining([
          expect.objectContaining({
            name: '规划',
            hostId: 'hst_mac',
            harness: 'antigravity',
            model: 'gemini-4-neon',
          }),
          expect.objectContaining({
            name: '实现',
            channelId: 'ch_droid_hugo',
            harness: 'droid',
            model: 'claude-opus-5-5',
          }),
        ]),
      }),
    );

    // 1-click sibling project switch aligns targetProject to MAC-DEV (CC-AGENT) and clears cross-host mismatch
    const switchProjBtn = Array.from(step0Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('切换项目至 MAC-DEV（CC-AGENT）'),
    ) as HTMLButtonElement;
    expect(switchProjBtn).toBeTruthy();
    await act(async () => {
      switchProjBtn.click();
    });
    expect(step0Card.textContent).not.toContain('当前目标项目位于');

    act(() => root.unmount());
  });

  it('persists 5-role subscription & model edits in 总控沟通会话 (orchestrator tab) even when Postgres JSONB reorders response keys, and enumerates full multi-host + native/shared Droid subscriptions', async () => {
    const winHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_win',
      name: 'DESKTOP-Q6CO5U9',
      os: 'windows',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.162.1' },
        { kind: 'droid', installed: true, version: '1.42.0' },
        { kind: 'antigravity', installed: true, version: '1.6.4' },
      ],
    };
    const macHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_mac',
      name: 'MAC-DEV',
      os: 'darwin',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.171.0' },
        { kind: 'droid', installed: true, version: '0.228.0' },
        { kind: 'antigravity', installed: true, version: '1.6.4' },
      ],
    };
    const winProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_win',
      hostId: 'hst_win',
      name: 'cc-agent',
      repoPath: 'E:/githome/cc-agent',
    };
    const macProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_mac',
      hostId: 'hst_mac',
      name: 'CC-AGENT',
      repoPath: '/Users/gordon/githome/CC-AGENT',
    };
    const droidSubHugo: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_droid_hugo',
      slug: 'droid-hugo',
      name: 'Droid 订阅账号 hugo',
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      models: [{ id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', isDefault: true }],
    };
    const droidSubQq: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_droid_qq',
      slug: 'droid-qq',
      name: 'Droid 订阅账号 qq',
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      models: [{ id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isDefault: true }],
    };
    const hubChannel: ModelChannelItem = {
      ...MOCK_CHANNEL,
      id: 'ch_hub',
      slug: 'hub',
      name: 'hub',
      wireProtocol: 'auto',
      carrierHarness: 'codex',
      models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }],
    };
    const multiHostCatalogs: StoredHarnessCatalogItem[] = [
      ...MOCK_CATALOGS,
      {
        hostId: 'hst_mac',
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        hostId: 'hst_mac',
        harness: 'droid',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [{ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true }],
        defaultModel: 'claude-sonnet-4-6',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ];

    // Simulate PostgreSQL JSONB key ordering (keys sorted by length: role/hostId/label/model/effort/harness/channelId/fallbacks/permissionLevel)
    const toPgJsonbRoleOrder = (r: RoleBindingItem): RoleBindingItem => ({
      role: r.role,
      label: r.label,
      model: r.model,
      effort: r.effort,
      hostId: r.hostId ?? null,
      harness: r.harness,
      channelId: r.channelId ?? null,
      fallbacks: (r.fallbacks ?? []).map((f) => ({
        model: f.model,
        effort: f.effort ?? 'high',
        hostId: f.hostId ?? undefined,
        harness: f.harness,
        channelId: f.channelId ?? null,
      })),
      permissionLevel: r.permissionLevel,
    });

    let storedRoles = [
      toPgJsonbRoleOrder({ role: 'orchestrator', label: '编排者', harness: 'claude', channelId: null, model: 'opus', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] }),
      toPgJsonbRoleOrder({ role: 'designer', label: '设计者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] }),
      toPgJsonbRoleOrder({ role: 'implementer', label: '实施者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'xhigh', permissionLevel: 'auto_in_worktree', fallbacks: [] }),
      toPgJsonbRoleOrder({ role: 'reviewer', label: '审查者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high', permissionLevel: 'read_only', fallbacks: [] }),
      toPgJsonbRoleOrder({ role: 'supervisor', label: '监督者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high', permissionLevel: 'read_only', fallbacks: [] }),
    ];

    vi.spyOn(teamsApi, 'list').mockImplementation(async () => ({
      items: [
        {
          id: 'tpl_default_coding_team',
          slug: 'default-coding-team',
          name: '默认编码团队',
          description: '5 角色标准协同团队',
          isDefault: true,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          roles: storedRoles.map((r) => toPgJsonbRoleOrder(r)),
        },
      ],
    }));

    const updateTeamSpy = vi.spyOn(teamsApi, 'update').mockImplementation(async (_id, body) => {
      if (body.roles) {
        storedRoles = body.roles.map((r) => toPgJsonbRoleOrder(r));
      }
      return {
        id: 'tpl_default_coding_team',
        slug: 'default-coding-team',
        name: '默认编码团队',
        description: '5 角色标准协同团队',
        isDefault: true,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        roles: storedRoles.map((r) => toPgJsonbRoleOrder(r)),
      };
    });

    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      items: [
        {
          key: 'host:hst_win::native::codex',
          scopeKey: 'host:hst_win::codex',
          harness: 'codex',
          channelId: null,
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          title: 'OpenAI Codex',
          planId: 'codex_prolite',
          planLabel: 'ChatGPT Pro Lite ($100/月)',
          planSource: 'telemetry_detected',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 38, remainingPercent: 62, status: 'normal' },
          pools: [],
        },
        {
          key: 'host:hst_mac::native::antigravity',
          scopeKey: 'host:hst_mac::antigravity',
          harness: 'antigravity',
          channelId: null,
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'Google Antigravity',
          planId: 'agy_ultra',
          planLabel: 'Google AI Ultra ($199.99/月)',
          planSource: 'user_configured',
          window5h: { supported: true, usedPercent: 20, remainingPercent: 80, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 20, remainingPercent: 80, status: 'normal' },
          pools: [],
        },
      ],
    } as unknown as SubscriptionQuotaDashboardResponse);

    const onDirtyChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[winProject, macProject]}
          hosts={[winHost, macHost]}
          modelCatalogs={multiHostCatalogs}
          modelChannels={[droidSubHugo, droidSubQq, hubChannel]}
          onDirtyChange={onDirtyChange}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to 总控沟通会话（5 角色先聊再派单）
    const orchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('总控沟通会话'),
    ) as HTMLButtonElement;
    expect(orchTab).toBeTruthy();
    await act(async () => {
      orchTab.click();
    });

    // Card 2 starts clean with disabled 保存 5 角色配置 button
    const findCard2SaveBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存 5 角色配置'),
      ) as HTMLButtonElement;
    expect(findCard2SaveBtn()).toBeTruthy();
    expect(findCard2SaveBtn().disabled).toBe(true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Open 实施者 subscription selector -> verify multi-host native + native Droid + shared Droid + custom channels
    const implSrcBtn = container.querySelector(
      'button[aria-label="总控角色 实施者 执行器或渠道"]',
    ) as HTMLButtonElement;
    expect(implSrcBtn).toBeTruthy();
    await act(async () => {
      implSrcBtn.click();
    });
    const implOptLabels = Array.from(document.body.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(implOptLabels.some((t) => t.includes('OpenAI Codex · DESKTOP-Q6CO5U9'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('Google Antigravity · MAC-DEV'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('Factory Droid · DESKTOP-Q6CO5U9'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('Factory Droid · MAC-DEV'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 hugo'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 qq'))).toBe(true);
    expect(implOptLabels.some((t) => t.includes('hub (codex)'))).toBe(true);

    // Select Factory Droid · Droid 订阅账号 hugo for 实施者
    const hugoOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Factory Droid · Droid 订阅账号 hugo'),
    ) as HTMLElement;
    await act(async () => {
      hugoOpt.click();
    });

    // Select Google Antigravity · MAC-DEV for 编排者
    const orchSrcBtn = container.querySelector(
      'button[aria-label="总控角色 编排者 执行器或渠道"]',
    ) as HTMLButtonElement;
    await act(async () => {
      orchSrcBtn.click();
    });
    const macAgOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Google Antigravity · MAC-DEV'),
    ) as HTMLElement;
    await act(async () => {
      macAgOpt.click();
    });

    // Dirty state activates and Card 2 save button enables
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain('未保存修改');
    expect(findCard2SaveBtn().disabled).toBe(false);

    // Click 保存 5 角色配置 on Card 2 -> saves via teamsApi.update and immediately clears dirty state despite PG JSONB key order!
    await act(async () => {
      findCard2SaveBtn().click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateTeamSpy).toHaveBeenCalledTimes(1);
    expect(updateTeamSpy).toHaveBeenCalledWith(
      'tpl_default_coding_team',
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: 'orchestrator',
            hostId: 'hst_mac',
            harness: 'antigravity',
            channelId: null,
            model: 'gemini-4-neon',
          }),
          expect.objectContaining({
            role: 'implementer',
            harness: 'droid',
            channelId: 'ch_droid_hugo',
            model: 'claude-opus-5-5',
          }),
        ]),
      }),
    );

    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(container.textContent).not.toContain('未保存修改');
    expect(container.textContent).not.toContain('已微调分工');
    expect(container.textContent).toContain('已保存');
    expect(findCard2SaveBtn().disabled).toBe(true);

    // Also verify Ctrl+S / Cmd+S keyboard shortcut saves role edits in 总控沟通会话
    const revSrcBtn = container.querySelector(
      'button[aria-label="总控角色 审查者 执行器或渠道"]',
    ) as HTMLButtonElement;
    await act(async () => {
      revSrcBtn.click();
    });
    const macDroidOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Factory Droid · MAC-DEV'),
    ) as HTMLElement;
    expect(macDroidOpt).toBeTruthy();
    await act(async () => {
      macDroidOpt.click();
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateTeamSpy).toHaveBeenCalledTimes(2);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Unmount and remount -> switch back to 总控沟通会话 and verify saved 5-role config persists cleanly!
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[winProject, macProject]}
          hosts={[winHost, macHost]}
          modelCatalogs={multiHostCatalogs}
          modelChannels={[droidSubHugo, droidSubQq, hubChannel]}
          onDirtyChange={onDirtyChange}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const orchTabAfter = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('总控沟通会话'),
    ) as HTMLButtonElement;
    await act(async () => {
      orchTabAfter.click();
    });

    const orchCardAfter = container.querySelector('[data-testid="orchestrator-role-card-orchestrator"]')!;
    const implCardAfter = container.querySelector('[data-testid="orchestrator-role-card-implementer"]')!;
    const revCardAfter = container.querySelector('[data-testid="orchestrator-role-card-reviewer"]')!;
    expect(orchCardAfter.textContent).toContain('gemini-4-neon');
    expect(orchCardAfter.textContent).toContain('MAC-DEV');
    expect(implCardAfter.textContent).toContain('Droid 订阅账号 hugo');
    expect(implCardAfter.textContent).toContain('claude-opus-5-5');
    expect(revCardAfter.textContent).toContain('claude-sonnet-4-6');
    expect(revCardAfter.textContent).toContain('MAC-DEV');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    act(() => root.unmount());
  });

  it('decouples portable built-in CLIs from project host, avoids false red error on cross-host native subscription when target host has CLI installed, and guards uninstalled/exhausted/0-project host boundaries', async () => {
    const macHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_mac',
      name: 'MAC-DEV',
      os: 'darwin',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.171.0' },
        { kind: 'antigravity', installed: false, version: '' },
      ],
    };
    const winHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_win',
      name: 'DESKTOP-Q6CO5U9',
      os: 'windows',
      capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'mcp.inject'],
      clis: [
        { kind: 'claude', installed: true, version: '2.1.0' },
        { kind: 'codex', installed: true, version: '0.162.1' },
        { kind: 'antigravity', installed: true, version: '1.6.4' },
      ],
    };
    const emptyLinuxHost: HostItem = {
      ...MOCK_HOST,
      id: 'hst_linux',
      name: 'LINUX-BOX',
      os: 'linux',
      capabilities: ['channels.custom', 'mcp.inject'],
      clis: [{ kind: 'codex', installed: true, version: '0.170.0' }],
    };

    const macProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_mac',
      hostId: 'hst_mac',
      name: 'cc-agent',
      repoPath: '/Users/gordon/githome/CC-AGENT',
    };
    const winProject: ProjectItem = {
      ...MOCK_PROJECT,
      id: 'prj_cc_win',
      hostId: 'hst_win',
      name: 'cc-agent',
      repoPath: 'E:/githome/cc-agent',
    };

    const multiCatalogs: StoredHarnessCatalogItem[] = [
      ...MOCK_CATALOGS.filter((c) => !(c.hostId === 'hst_win' && c.harness === 'codex')),
      {
        hostId: 'hst_mac',
        harness: 'codex',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
        ],
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        hostId: 'hst_win',
        harness: 'codex',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
        ],
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        hostId: 'hst_win',
        harness: 'antigravity',
        installed: true,
        authenticated: true,
        source: 'live',
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
        ],
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ];

    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      items: [
        {
          key: 'host:hst_win::native::codex',
          scopeKey: 'host:hst_win::codex',
          harness: 'codex',
          channelId: null,
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          title: 'OpenAI Codex',
          planId: 'codex_prolite',
          planLabel: 'ChatGPT Pro Lite ($100/月)',
          planSource: 'telemetry_detected',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 69, remainingPercent: 31, status: 'normal' },
          pools: [],
        },
        {
          key: 'host:hst_mac::native::codex',
          scopeKey: 'host:hst_mac::codex',
          harness: 'codex',
          channelId: null,
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'OpenAI Codex',
          planId: 'codex_prolite',
          planLabel: 'ChatGPT Pro Lite ($100/月)',
          planSource: 'telemetry_detected',
          window5h: { supported: false, usedPercent: null, remainingPercent: null, status: 'normal' },
          windowWeekly: { supported: true, usedPercent: 10, remainingPercent: 90, status: 'normal' },
          pools: [],
        },
      ],
    } as unknown as SubscriptionQuotaDashboardResponse);

    const onOpenAddProject = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[macProject, winProject]}
          hosts={[macHost, winHost, emptyLinuxHost]}
          modelCatalogs={multiCatalogs}
          modelChannels={[MOCK_CHANNEL]}
          defaultProjectId="prj_cc_mac"
          onOpenAddProject={onOpenAddProject}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Top launch host bar is prominently visible, and default portable steps show 自动跟随宿主机 (not MAC-DEV!)
    const hostBar = container.querySelector('[data-testid="workflow-launch-host-bar"]')!;
    expect(hostBar).toBeTruthy();
    expect(hostBar.textContent).toContain('本次运行落盘');
    expect(hostBar.textContent).toContain('全局通用');

    const step0Card = container.querySelector('[data-testid="workflow-step-0"]')!;
    expect(step0Card.textContent).toContain('自动跟随宿主机');

    // 2. Switch Step 1 to OpenAI Codex · DESKTOP-Q6CO5U9 while target project is MAC-DEV (which ALSO has codex installed)
    const step1SrcBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="步骤 1 规划 执行器或渠道"]',
    )!;
    await act(async () => {
      step1SrcBtn.click();
    });
    const menuText = document.body.querySelector('.cc-studio-select-menu')?.textContent ?? '';
    expect(menuText).toContain('通用内置 CLI（自动跟随运行宿主机）');
    const winCodexOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('OpenAI Codex · DESKTOP-Q6CO5U9'),
    )!;
    await act(async () => {
      winCodexOpt.click();
    });

    // Must render non-blocking .is-info status hint (NOT .is-error!) and keep 运行此工作流 enabled!
    expect(step0Card.querySelector('.cc-wf-step-alert.is-error')).toBeNull();
    const infoHint = step0Card.querySelector('.cc-wf-step-alert.is-info[role="status"]');
    expect(infoHint).toBeTruthy();
    const findRunBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('运行此工作流'),
      ) as HTMLButtonElement;
    expect(findRunBtn().disabled).toBe(false);

    // 3. Clicking 改为自动跟随宿主机 sets hostId=null while preserving codex / gpt-6.2-sol verbatim (never overwriting with claude/opus!)
    const followHostBtn = Array.from(infoHint!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('改为自动跟随宿主机'),
    ) as HTMLButtonElement;
    expect(followHostBtn).toBeTruthy();
    await act(async () => {
      followHostBtn.click();
    });
    expect(step0Card.querySelector('.cc-wf-step-alert')).toBeNull();
    expect(step0Card.textContent).toContain('自动跟随宿主机');
    expect(step0Card.textContent).toMatch(/gpt-6\.2-sol/i);
    expect(step0Card.textContent).not.toContain('opus');

    // 4. Boundary: Selecting Google Antigravity · DESKTOP-Q6CO5U9 when MAC-DEV lacks antigravity DOES block MAC-DEV launch with .is-error, until switched to Windows
    await act(async () => {
      step1SrcBtn.click();
    });
    const winAgyOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('Google Antigravity · DESKTOP-Q6CO5U9'),
    )!;
    await act(async () => {
      winAgyOpt.click();
    });
    const errAlert = step0Card.querySelector('.cc-wf-step-alert.is-error[role="alert"]');
    expect(errAlert).toBeTruthy();
    expect(errAlert?.textContent).toContain('未安装 ANTIGRAVITY CLI');
    expect(findRunBtn().disabled).toBe(true);

    // Switching target host via top host pill DESKTOP-Q6CO5U9 aligns project to Windows and clears the error!
    const winHostPill = Array.from(
      hostBar.querySelectorAll<HTMLButtonElement>('button.cc-new-harness-pill'),
    ).find((b) => b.textContent?.includes('DESKTOP-Q6CO5U9'))!;
    await act(async () => {
      winHostPill.click();
    });
    expect(step0Card.querySelector('.cc-wf-step-alert.is-error')).toBeNull();
    expect(findRunBtn().disabled).toBe(false);

    // 5. Boundary: Clicking 0-project host pill LINUX-BOX guards Run button and offers + 在 LINUX-BOX 新建项目
    const linuxHostPill = Array.from(
      hostBar.querySelectorAll<HTMLButtonElement>('button.cc-new-harness-pill'),
    ).find((b) => b.textContent?.includes('LINUX-BOX'))!;
    await act(async () => {
      linuxHostPill.click();
    });
    expect(hostBar.textContent).toContain('该主机尚未登记项目');
    expect(findRunBtn().disabled).toBe(true);
    const addOnLinuxBtn = Array.from(hostBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('在 LINUX-BOX 新建项目'),
    ) as HTMLButtonElement;
    expect(addOnLinuxBtn).toBeTruthy();
    await act(async () => {
      addOnLinuxBtn.click();
    });
    expect(onOpenAddProject).toHaveBeenCalledWith('hst_linux');

    // 6. Boundary: Quota exhausted on MAC-DEV while DESKTOP-Q6CO5U9 has 31% remaining (autoSwitch=false)
    const exhaustedMacQuotas: QuotaStateItem[] = [
      {
        id: 'quo_mac_codex_exh',
        hostId: 'hst_mac',
        harness: 'codex',
        modelKey: 'default',
        usedPercent: 100,
        status: 'exhausted',
        source: 'active_probe',
        resetAt: '2099-01-01T00:00:00.000Z',
        detail: {},
        updatedAt: NOW_ISO,
      },
      {
        id: 'quo_win_codex_ok',
        hostId: 'hst_win',
        harness: 'codex',
        modelKey: 'default',
        usedPercent: 69,
        status: 'normal',
        source: 'active_probe',
        resetAt: '2099-01-01T00:00:00.000Z',
        detail: {},
        updatedAt: NOW_ISO,
      },
    ];
    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[macProject, winProject]}
          hosts={[macHost, winHost]}
          quotas={exhaustedMacQuotas}
          modelCatalogs={multiCatalogs}
          modelChannels={[MOCK_CHANNEL]}
          defaultProjectId="prj_cc_mac"
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    // Removing emptyLinuxHost from hosts auto-clears stale emptyLaunchHostId trap!
    expect(
      container.querySelector('[data-testid="workflow-launch-host-bar"]')?.textContent,
    ).not.toContain('该主机尚未登记项目');

    // Switch back to MAC-DEV and turn off autoSwitch, then pick OpenAI Codex · DESKTOP-Q6CO5U9
    const macHostPill = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="workflow-launch-host-bar"] button.cc-new-harness-pill'),
    ).find((b) => b.textContent?.includes('MAC-DEV'))!;
    await act(async () => {
      macHostPill.click();
    });
    const autoSwitchCheckbox = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find(
      (inp) => inp.parentElement?.textContent?.includes('限流/故障自动切换执行器'),
    )!;
    await act(async () => {
      autoSwitchCheckbox.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="步骤 1 规划 执行器或渠道"]')!.click();
    });
    const winCodexOpt2 = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('OpenAI Codex · DESKTOP-Q6CO5U9'),
    )!;
    await act(async () => {
      winCodexOpt2.click();
    });
    const quotaAlertOnMac = container
      .querySelector('[data-testid="workflow-step-0"]')!
      .querySelector('.cc-wf-step-alert.is-error[role="alert"]');
    expect(quotaAlertOnMac).toBeTruthy();
    expect(quotaAlertOnMac?.textContent).toContain('MAC-DEV');
    expect(quotaAlertOnMac?.textContent).toContain('切换项目至 DESKTOP-Q6CO5U9（cc-agent）');

    // 7. Team Library view decouples portable roles from target project host
    const libTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('团队与流水线库'),
    ) as HTMLButtonElement;
    await act(async () => {
      libTab.click();
    });
    const libOrchCard = container.querySelector('[data-testid="team-role-card-orchestrator"]')!;
    expect(libOrchCard.textContent).toContain('自动跟随宿主机');
    expect(libOrchCard.querySelector('.cc-wf-step-alert.is-error')).toBeNull();

    // 8. Custom Workflow Builder (templateOnly) does NOT falsely mark a portable fallback chip unavailable when installed on at least one host
    const wfSubtab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('流水线模板库'),
    ) as HTMLButtonElement;
    await act(async () => {
      wfSubtab.click();
    });
    const newCustomWfBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('新建自定义流水线'),
    ) as HTMLButtonElement;
    await act(async () => {
      newCustomWfBtn.click();
    });
    const addBuilderFbBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="模板步骤 1 添加备选模型"]',
    )!;
    await act(async () => {
      addBuilderFbBtn.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="模板步骤 1 新增备选 执行器或渠道"]')!.click();
    });
    const portableAgyOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('Google Antigravity · 自动跟随宿主机'),
    )!;
    expect(portableAgyOpt).toBeTruthy();
    await act(async () => {
      portableAgyOpt.click();
    });
    const commitBuilderFbBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('添加到此步备选'),
    ) as HTMLButtonElement;
    await act(async () => {
      commitBuilderFbBtn.click();
    });
    const builderStep0 = container.querySelector('.cc-wf-builder-step')!;
    const agyFbChip = Array.from(builderStep0.querySelectorAll('.cc-wf-fallback-chip')).find((el) =>
      el.textContent?.includes('antigravity'),
    )!;
    expect(agyFbChip).toBeTruthy();
    expect(agyFbChip.classList.contains('is-unavailable')).toBe(false);

    act(() => root.unmount());
  });
});
