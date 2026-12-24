// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  teamsApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
  type TaskItem,
} from '../../lib/api';
import { inferModelEffortLadder, resolveChannelModels } from '../../lib/modelCatalog';
import { WorkflowPage } from './WorkflowPage';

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
});
