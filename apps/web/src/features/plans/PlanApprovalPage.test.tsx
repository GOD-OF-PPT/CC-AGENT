// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type PlanStepItem,
  type StoredHarnessCatalogItem,
  type SubscriptionQuotaDashboardResponse,
  type TaskItem,
} from '../../lib/api';
import { PlanApprovalPage } from './PlanApprovalPage';

const NOW_ISO = '2026-12-28T12:25:00.000Z';

const MAC_HOST: HostItem = {
  id: 'hst_mac',
  name: 'MAC-DEV',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.36',
  capabilities: ['channels.custom', 'channels.bridge', 'channels.factory_subscription', 'mcp.inject'],
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 12,
  metrics: {},
  clis: [
    { kind: 'claude', installed: true, version: '2.1.0' },
    { kind: 'codex', installed: true, version: '0.171.0' },
    { kind: 'droid', installed: true, version: '0.228.0' },
    { kind: 'antigravity', installed: true, version: '1.6.4' },
  ],
  cloneRoot: '/Users/gordon/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const BASE_CHANNEL: ModelChannelItem = {
  id: 'ch_ff87d5df487f',
  slug: 'droid-hugo',
  name: 'Droid 订阅账号 hugo',
  enabled: true,
  wireProtocol: 'factory_subscription',
  carrierHarness: 'droid',
  authMode: 'bearer',
  baseUrl: 'https://api.factory.ai',
  hasApiKey: true,
  apiKeyMasked: 'fk-***',
  customHeaderKeys: [],
  models: [
    { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
  ],
  slotMapping: {},
  budget: { period: 'monthly', maxTokens: null, maxCostUsd: null, warnAtPercent: 80, autoSwitchOnExceed: true },
  maxOutputTokens: null,
  sortOrder: 0,
  lastProbedAt: null,
  lastProbeOk: null,
  lastProbeError: null,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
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
};

const DROID_QQ_CHANNEL: ModelChannelItem = {
  ...BASE_CHANNEL,
  id: 'ch_42c45437b7b9',
  slug: 'droid-qq',
  name: 'Droid 订阅账号 qq',
};

const HUB_CHANNEL: ModelChannelItem = {
  ...BASE_CHANNEL,
  id: 'ch_hub',
  slug: 'hub',
  name: 'hub',
  wireProtocol: 'auto',
  carrierHarness: 'codex',
  models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
};

const CATALOGS: StoredHarnessCatalogItem[] = [
  {
    hostId: 'hst_mac',
    harness: 'codex',
    installed: true,
    authenticated: true,
    source: 'live_rpc',
    models: [
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
      { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh' },
    ],
    defaultModel: 'gpt-6.2-sol',
    defaultEffort: 'xhigh',
    probedAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
  {
    hostId: 'hst_mac',
    harness: 'droid',
    installed: true,
    authenticated: true,
    source: 'live_rpc',
    models: [
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
    ],
    defaultModel: 'claude-sonnet-4-6',
    defaultEffort: 'high',
    probedAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
];

const PARENT_TASK: TaskItem = {
  id: 't-9f37907b',
  projectId: 'prj_cc_mac',
  hostId: 'hst_mac',
  title: '总控编排会话',
  description: '',
  status: 'plan_review',
  mode: 'worktree',
  branchName: 'agent/t-9f37907b',
  worktreePath: '/Users/gordon/.cc-agent/worktrees/t-9f37907b',
  baseBranch: 'main',
  harness: 'codex',
  channelId: null,
  model: 'gpt-6.2-sol',
  effort: 'xhigh',
  permissionLevel: 'auto_in_worktree',
  queueOrder: 0,
  queuedOffline: false,
  source: 'manual',
  prUrl: null,
  prNumber: null,
  autoSwitchEnabled: true,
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
};

describe('PlanApprovalPage: Subscriptions, Model/Effort Pickers, Save & Approved Subtask Sync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('enumerates native + shared Droid + custom channel subscriptions, clears stale channelId when switching to native Codex, and clears dirty state across PG JSONB key reorder', async () => {
    const toPgStepOrder = (s: PlanStepItem): PlanStepItem => ({
      goal: s.goal,
      role: s.role,
      model: s.model,
      title: s.title,
      effort: s.effort,
      status: s.status ?? 'pending',
      stepNo: s.stepNo,
      harness: s.harness,
      channelId: s.channelId ?? null,
      dependsOn: [...s.dependsOn],
      subtaskId: s.subtaskId ?? null,
    });

    let storedSteps: PlanStepItem[] = [
      toPgStepOrder({
        stepNo: 1,
        title: '按选稿和项目规范独立复核实际提交',
        role: 'reviewer',
        goal: '只读审查实际提交',
        harness: 'codex',
        channelId: null,
        model: 'gpt-6-astra',
        effort: 'xhigh',
        dependsOn: [],
        status: 'pending',
      }),
      toPgStepOrder({
        stepNo: 2,
        title: '核对双端可读性、交互闭环与交付证据',
        role: 'supervisor',
        goal: '只读监督验收',
        harness: 'droid',
        channelId: 'ch_ff87d5df487f',
        model: 'deepseek-v4.1-flash-1214',
        effort: 'max',
        dependsOn: [1],
        status: 'pending',
      }),
    ];

    vi.spyOn(tasksApi, 'getPlan').mockImplementation(async () => ({
      plan: {
        id: 'pln_1',
        taskId: 't-9f37907b',
        status: 'pending_review',
        feedbackNote: null,
        steps: storedSteps.map(toPgStepOrder),
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      subtasks: [],
    }));
    const updatePlanSpy = vi.spyOn(tasksApi, 'updatePlan').mockImplementation(async (_id, nextSteps) => {
      storedSteps = nextSteps.map(toPgStepOrder);
      return {
        ok: true,
        id: 'pln_1',
        status: 'pending_review',
        steps: storedSteps.map(toPgStepOrder),
      } as unknown as Awaited<ReturnType<typeof tasksApi.updatePlan>>;
    });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      items: [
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
      ],
    } as unknown as SubscriptionQuotaDashboardResponse);

    const onDirtyChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <PlanApprovalPage
          task={PARENT_TASK}
          hosts={[MAC_HOST]}
          modelCatalogs={CATALOGS}
          modelChannels={[BASE_CHANNEL, DROID_QQ_CHANNEL, HUB_CHANNEL]}
          onDirtyChange={onDirtyChange}
          onOpenSubtask={vi.fn()}
          onPlanChanged={vi.fn(async () => {})}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Open Step 2 subscription selector -> verify full native + shared Droid + custom channels
    const step2ExecBtn = container.querySelector('button[aria-label="步骤 2 执行器"]') as HTMLButtonElement;
    expect(step2ExecBtn).toBeTruthy();
    await act(async () => {
      step2ExecBtn.click();
    });
    const optLabels = Array.from(document.body.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(optLabels.some((t) => t.includes('OpenAI Codex · MAC-DEV') && t.includes('97%'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Google Antigravity · MAC-DEV'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Factory Droid · MAC-DEV'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 hugo'))).toBe(true);
    expect(optLabels.some((t) => t.includes('Factory Droid · Droid 订阅账号 qq'))).toBe(true);
    expect(optLabels.some((t) => t.includes('hub (codex)'))).toBe(true);

    // Switch Step 2 from Droid 订阅账号 hugo to native OpenAI Codex · MAC-DEV -> MUST clear channelId to null!
    const codexOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('OpenAI Codex · MAC-DEV'),
    ) as HTMLElement;
    await act(async () => {
      codexOpt.click();
    });

    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    const topSaveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存步骤修改'),
    ) as HTMLButtonElement;
    expect(topSaveBtn).toBeTruthy();

    await act(async () => {
      topSaveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updatePlanSpy).toHaveBeenCalledWith(
      't-9f37907b',
      expect.arrayContaining([
        expect.objectContaining({
          stepNo: 2,
          role: 'supervisor',
          harness: 'codex',
          channelId: null,
          model: 'gpt-6.2-sol',
        }),
      ]),
      NOW_ISO,
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(container.textContent).not.toContain('有未保存修改');
    expect(container.textContent).toContain('已保存');

    act(() => root.unmount());
  });

  it('allows switching subscription & model on pending and failed steps of an already-approved plan, persisting plan steps and immediately resuming failed subtasks', async () => {
    let storedSteps: PlanStepItem[] = [
      {
        stepNo: 1,
        title: '监督巡检子任务',
        role: 'supervisor',
        goal: '执行独立只读监督核验',
        harness: 'droid',
        channelId: 'ch_ff87d5df487f',
        model: 'deepseek-v4.1-flash-1214',
        effort: 'max',
        dependsOn: [],
        subtaskId: 't-34d0d4d0',
        status: 'failed',
      },
      {
        stepNo: 2,
        title: '待派发审查步骤',
        role: 'reviewer',
        goal: '按规范复核提交',
        harness: 'codex',
        channelId: null,
        model: 'gpt-6-astra',
        effort: 'xhigh',
        dependsOn: [1],
        subtaskId: null,
        status: 'pending',
      },
    ];

    const readPlan = vi.spyOn(tasksApi, 'getPlan').mockImplementation(async () => ({
      plan: {
        id: 'pln_approved',
        taskId: 't-9f37907b',
        status: 'approved',
        feedbackNote: null,
        steps: structuredClone(storedSteps),
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      subtasks: [],
    }));
    const updatePlanSpy = vi.spyOn(tasksApi, 'updatePlan').mockImplementation(async (_id, nextSteps) => {
      storedSteps = structuredClone(nextSteps);
      return { ok: true, id: 'pln_approved', status: 'approved', steps: structuredClone(storedSteps) } as unknown as Awaited<
        ReturnType<typeof tasksApi.updatePlan>
      >;
    });
    const switchExecSpy = vi.spyOn(tasksApi, 'switchExecutor').mockResolvedValue({ ok: true } as never);
    const onPlanChanged = vi.fn()
      .mockResolvedValueOnce([{ read: 'list', error: null }, { read: 'detail', error: '读取会话超时' }])
      .mockResolvedValueOnce([{ read: 'detail', error: null }]);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <PlanApprovalPage
          task={{ ...PARENT_TASK, status: 'running' }}
          hosts={[MAC_HOST]}
          modelCatalogs={CATALOGS}
          modelChannels={[BASE_CHANNEL]}
          onOpenSubtask={vi.fn()}
          onPlanChanged={onPlanChanged}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Structural title input stays disabled on approved plan, while non-completed step model/subscription pickers remain editable!
    expect(container.querySelector<HTMLInputElement>('input.cc-input')?.disabled).toBe(true);
    const step1ExecBtn = container.querySelector('button[aria-label="步骤 1 执行器"]') as HTMLButtonElement;
    expect(step1ExecBtn.disabled).toBe(false);

    // Switch failed Step 1 (t-34d0d4d0) from Droid 订阅账号 hugo to native Codex / gpt-6.2-sol
    await act(async () => {
      step1ExecBtn.click();
    });
    const codexOpt = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('OpenAI Codex · MAC-DEV'),
    ) as HTMLElement;
    await act(async () => {
      codexOpt.click();
    });

    const saveModelBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存模型修改'),
    ) as HTMLButtonElement;
    expect(saveModelBtn).toBeTruthy();
    expect(saveModelBtn.disabled).toBe(false);

    await act(async () => {
      saveModelBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updatePlanSpy).toHaveBeenCalledWith(
      't-9f37907b',
      expect.arrayContaining([
        expect.objectContaining({
          stepNo: 1,
          harness: 'codex',
          channelId: null,
          model: 'gpt-6.2-sol',
          subtaskId: 't-34d0d4d0',
        }),
      ]),
      NOW_ISO,
    );
    expect(switchExecSpy).toHaveBeenCalledWith(
      't-34d0d4d0',
      expect.objectContaining({
        targetHarness: 'codex',
        targetChannelId: null,
        targetModel: 'gpt-6.2-sol',
        executionMode: 'resume_interrupted',
      }),
    );
    expect(onPlanChanged).toHaveBeenCalledTimes(1);
    expect(onPlanChanged).toHaveBeenLastCalledWith(['list', 'detail']);
    expect(container.textContent).toContain('会话详情：读取会话超时');
    const readsBeforeRetry = readPlan.mock.calls.length;
    const retry = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '重试')!;
    await act(async () => { retry.click(); });
    expect(onPlanChanged).toHaveBeenLastCalledWith(['detail']);
    expect(onPlanChanged).toHaveBeenCalledTimes(2);
    expect(updatePlanSpy).toHaveBeenCalledTimes(1);
    expect(switchExecSpy).toHaveBeenCalledTimes(1);
    expect(readPlan).toHaveBeenCalledTimes(readsBeforeRetry);
    expect(container.textContent).not.toContain('读取会话超时');

    act(() => root.unmount());
  });
});
