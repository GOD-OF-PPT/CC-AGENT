// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  teamsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
  type TeamTemplateItem,
} from '../../lib/api';
import { WorkbenchPage } from './WorkbenchPage';

const NOW_ISO = '2026-12-28T12:21:58.000Z';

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
  ],
  cloneRoot: '/Users/gordon/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const PROJECT: ProjectItem = {
  id: 'prj_cc_mac',
  hostId: 'hst_mac',
  name: 'CC-AGENT',
  repoPath: '/Users/gordon/githome/CC-AGENT',
  defaultBranch: 'main',
  safeCommands: [],
  maxConcurrentTasks: null,
  createdAt: NOW_ISO,
};

const DROID_HUGO_CHANNEL: ModelChannelItem = {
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
    { id: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek V4.1 Flash 1214', efforts: ['high', 'max'], defaultEffort: 'max' },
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

const CATALOGS: StoredHarnessCatalogItem[] = [
  {
    hostId: 'hst_mac',
    harness: 'codex',
    installed: true,
    authenticated: true,
    source: 'live_rpc',
    models: [
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
      { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh' },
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

const DEPRECATED_DROID_RPC_ERROR =
  'rpc error for session/prompt: {"code":-32603,"message":"Internal error: Agent error","data":"400 {\\"detail\\":\\"DeepSeek V4.1 Flash is deprecated and no longer available. Switch to an available model to continue.\\",\\"status\\":400,\\"title\\":\\"Bad Request\\",\\"displayToUser\\":true}"}';

describe('ErrorRecoveryCard -> Role-Aware Model Switch & Immediate Auto-Retry/Resume', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('Scenario A (Auxiliary Role Failure in Parent Task t-9f37907b): targets the failed supervisor role instead of orchestrator, updates team role binding, and immediately wakes supervisor', async () => {
    const orchTask: TaskItem = {
      id: 't-9f37907b',
      projectId: 'prj_cc_mac',
      hostId: 'hst_mac',
      title: '总控编排会话',
      description: '',
      status: 'running',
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

    const detail: TaskDetailResponse = {
      task: orchTask,
      sessions: [
        {
          id: 'ses_e63403c7b4bc',
          harness: 'codex',
          role: 'orchestrator',
          channelId: null,
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
          status: 'released',
          externalThreadId: 'th_orch_1',
          parentSessionId: null,
          handoffSummary: null,
          startedAt: '2026-12-28T12:20:36.000Z',
          endedAt: '2026-12-28T12:25:03.000Z',
        },
        {
          id: 'ses_c0d6129d7390',
          harness: 'droid',
          role: 'supervisor',
          channelId: 'ch_ff87d5df487f',
          model: 'deepseek-v4.1-flash-1214',
          effort: 'max',
          status: 'failed',
          externalThreadId: '0e456ec6-8cd9-4123-93d5-d64462e67e16',
          parentSessionId: null,
          handoffSummary: null,
          startedAt: '2026-12-28T12:21:34.000Z',
          endedAt: '2026-12-28T12:24:58.000Z',
        },
      ],
      events: [
        {
          id: 'ev_user_1',
          seq: 1,
          sessionId: 'ses_e63403c7b4bc',
          eventType: 'message',
          payload: { role: 'user', text: '梳理侧栏与会话面板优化计划' },
          createdAt: '2026-12-28T12:20:40.000Z',
        },
        {
          id: 'ev_orch_reply',
          seq: 2,
          sessionId: 'ses_e63403c7b4bc',
          eventType: 'message',
          payload: { role: 'assistant', text: '完整计划已通过 CC-AGENT 读回核验。' },
          createdAt: '2026-12-28T12:21:20.000Z',
        },
        {
          id: 'hev_cb622f05',
          seq: 3,
          sessionId: 'ses_c0d6129d7390',
          eventType: 'error',
          payload: { message: DEPRECATED_DROID_RPC_ERROR },
          createdAt: '2026-12-28T12:21:58.000Z',
        },
      ],
      approvals: [],
      artifacts: [],
      comments: [],
      switches: [],
    };

    const mockTeam: TeamTemplateItem = {
      id: 'tpl_default_coding_team',
      slug: 'default-coding-team',
      name: '默认编码团队',
      description: '5 角色协同团队',
      isDefault: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      roles: [
        { role: 'orchestrator', label: '编排者', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh', permissionLevel: 'auto_in_worktree', fallbacks: [] },
        { role: 'designer', label: '设计者', harness: 'codex', channelId: null, model: 'gpt-6.2-astra', effort: 'xhigh', permissionLevel: 'auto_in_worktree', fallbacks: [] },
        { role: 'implementer', label: '实施者', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh', permissionLevel: 'auto_in_worktree', fallbacks: [] },
        { role: 'reviewer', label: '审查者', harness: 'codex', channelId: null, model: 'gpt-6.2-astra', effort: 'xhigh', permissionLevel: 'read_only', fallbacks: [] },
        { role: 'supervisor', label: '监督者', harness: 'droid', channelId: 'ch_ff87d5df487f', model: 'deepseek-v4.1-flash-1214', effort: 'max', permissionLevel: 'read_only', fallbacks: [] },
      ],
    };

    vi.spyOn(teamsApi, 'list').mockResolvedValue({ items: [mockTeam] });
    const updateTeamSpy = vi.spyOn(teamsApi, 'update').mockImplementation(async (_id, body) => ({
      ...mockTeam,
      roles: body.roles ?? mockTeam.roles,
    }));
    const wakeSupSpy = vi.spyOn(tasksApi, 'wakeSupervisor').mockResolvedValue({
      ok: true,
      sessionId: 'ses_sup_new',
    });
    const updateTaskSettingsSpy = vi.spyOn(tasksApi, 'updateSettings').mockResolvedValue({ ok: true } as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkbenchPage
          selection={{ kind: 'task', id: 't-9f37907b' }}
          detail={detail}
          detailLoading={false}
          hosts={[MAC_HOST]}
          projects={[PROJECT]}
          tasks={[orchTask]}
          externalSessions={[]}
          modelCatalogs={CATALOGS}
          modelChannels={[DROID_HUGO_CHANNEL]}
          selectedHostId="hst_mac"
          ws={null}
          theme="light"
          onSelectHost={() => {}}
          onSelectSession={() => {}}
          onRefreshWorkspace={async () => {}}
          onRefreshDetail={async () => {}}
          onDecideApproval={async () => {}}
          onTakeoverExternal={async () => {}}
          onTaskCreated={() => {}}
          onOpenDiffReview={() => {}}
          onOpenNewTask={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const errCard = container.querySelector('.v3-error-card') as HTMLElement;
    expect(errCard).toBeTruthy();
    // Must explicitly identify the failed auxiliary role (监督者) and model
    expect(errCard.textContent).toContain('监督者');
    expect(errCard.textContent).toContain('deepseek-v4.1-flash-1214');

    // Click 切换监督者模型 on the supervisor ErrorRecoveryCard
    const switchBtn = Array.from(errCard.querySelectorAll('button')).find((b) =>
      /切换.*模型/.test(b.textContent ?? '') && !b.textContent?.includes('继续'),
    ) as HTMLButtonElement;
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn.click();
      await Promise.resolve();
    });

    const popover = document.querySelector('.v3-model-popover') as HTMLElement;
    expect(popover).toBeTruthy();

    // Switch supervisor role to Codex -> gpt-6.2-sol (the exact model orchestrator already uses!)
    const codexTab = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Codex'),
    )!;
    await act(async () => {
      codexTab.click();
    });
    const gptSolOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-list [role="option"]')).find(
      (b) => b.textContent?.toLowerCase().includes('gpt-6.2-sol'),
    )!;
    await act(async () => {
      gptSolOpt.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must NOT pointlessly patch orchestrator task settings; MUST update supervisor role in team template AND immediately re-wake supervisor!
    expect(updateTaskSettingsSpy).not.toHaveBeenCalled();
    expect(updateTeamSpy).toHaveBeenCalledWith(
      'tpl_default_coding_team',
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: 'supervisor',
            harness: 'codex',
            channelId: null,
            model: 'gpt-6.2-sol',
          }),
        ]),
      }),
    );
    expect(wakeSupSpy).toHaveBeenCalledWith('t-9f37907b', 'manual');

    act(() => root.unmount());
  });

  it('Scenario B (Primary Task Role Model Failure): switching model from ErrorRecoveryCard immediately auto-retries same-harness turn and uses resume_interrupted for cross-harness switch', async () => {
    const implTask: TaskItem = {
      id: 't-55b352a0',
      projectId: 'prj_cc_mac',
      hostId: 'hst_mac',
      title: '实现侧栏与会话筛选',
      description: '按设计稿完成 S2-S6',
      status: 'failed',
      mode: 'worktree',
      branchName: 'agent/t-55b352a0',
      worktreePath: '/Users/gordon/.cc-agent/worktrees/t-55b352a0',
      baseBranch: 'main',
      harness: 'droid',
      channelId: 'ch_ff87d5df487f',
      model: 'deepseek-v4.1-flash-1214',
      effort: 'max',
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
      parentTaskId: 't-9f37907b',
      role: 'implementer',
      teamTemplateId: 'tpl_default_coding_team',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };

    const detail: TaskDetailResponse = {
      task: implTask,
      sessions: [
        {
          id: 'ses_impl_1',
          harness: 'droid',
          role: 'implementer',
          channelId: 'ch_ff87d5df487f',
          model: 'deepseek-v4.1-flash-1214',
          effort: 'max',
          status: 'failed',
          externalThreadId: 'th_impl_1',
          parentSessionId: null,
          handoffSummary: null,
          startedAt: NOW_ISO,
          endedAt: NOW_ISO,
        },
      ],
      events: [
        {
          id: 'ev_impl_u1',
          seq: 1,
          sessionId: 'ses_impl_1',
          eventType: 'message',
          payload: { role: 'user', text: '> **主控委托任务**\n\n请实现侧栏筛选优化并补齐测试' },
          createdAt: '2026-12-28T12:21:10.000Z',
        },
        {
          id: 'ev_impl_err1',
          seq: 2,
          sessionId: 'ses_impl_1',
          eventType: 'error',
          payload: { message: DEPRECATED_DROID_RPC_ERROR },
          createdAt: '2026-12-28T12:21:20.000Z',
        },
      ],
      approvals: [],
      artifacts: [],
      comments: [],
      switches: [],
    };

    const updateSettingsSpy = vi.spyOn(tasksApi, 'updateSettings').mockResolvedValue({ ok: true } as never);
    const sendMsgSpy = vi.spyOn(tasksApi, 'sendMessage').mockResolvedValue({ ok: true } as never);
    vi.spyOn(tasksApi, 'switchPreflight').mockResolvedValue({
      status: 'ready',
      warnings: [],
      autoBridgeMcps: [],
      autoBridgeSkills: [],
    } as never);
    const switchExecSpy = vi.spyOn(tasksApi, 'switchExecutor').mockResolvedValue({
      ok: true,
      wasPausedFromRunning: false,
    } as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkbenchPage
          selection={{ kind: 'task', id: 't-55b352a0' }}
          detail={detail}
          detailLoading={false}
          hosts={[MAC_HOST]}
          projects={[PROJECT]}
          tasks={[implTask]}
          externalSessions={[]}
          modelCatalogs={CATALOGS}
          modelChannels={[DROID_HUGO_CHANNEL]}
          selectedHostId="hst_mac"
          ws={null}
          theme="light"
          onSelectHost={() => {}}
          onSelectSession={() => {}}
          onRefreshWorkspace={async () => {}}
          onRefreshDetail={async () => {}}
          onDecideApproval={async () => {}}
          onTakeoverExternal={async () => {}}
          onTaskCreated={() => {}}
          onOpenDiffReview={() => {}}
          onOpenNewTask={() => {}}
        />,
      );
      await Promise.resolve();
    });

    const errCard = container.querySelector('.v3-error-card') as HTMLElement;
    const switchBtn = Array.from(errCard.querySelectorAll('button')).find((b) =>
      /切换.*模型/.test(b.textContent ?? '') && !b.textContent?.includes('继续'),
    ) as HTMLButtonElement;

    // 1) Same-channel model switch (deepseek-v4.1-flash-1214 -> claude-sonnet-4-6) MUST patch settings AND auto-retry failed turn!
    await act(async () => {
      switchBtn.click();
    });
    const sonnetOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-list [role="option"]')).find(
      (b) => b.textContent?.includes('claude-sonnet-4-6'),
    )!;
    expect(sonnetOpt).toBeTruthy();
    await act(async () => {
      sonnetOpt.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateSettingsSpy).toHaveBeenCalledWith(
      't-55b352a0',
      expect.objectContaining({ model: 'claude-sonnet-4-6' }),
    );
    expect(sendMsgSpy).toHaveBeenCalledWith(
      't-55b352a0',
      '> **主控委托任务**\n\n请实现侧栏筛选优化并补齐测试',
      undefined,
      expect.anything(),
    );

    // 2) Cross-harness switch from ErrorRecoveryCard (droid -> codex / gpt-6.2-sol) MUST use executionMode: 'resume_interrupted' instead of passive 'stage'!
    await act(async () => {
      switchBtn.click();
    });
    const codexTab = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Codex'),
    )!;
    await act(async () => {
      codexTab.click();
    });
    const gptSolOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('.v3-model-list [role="option"]')).find(
      (b) => b.textContent?.toLowerCase().includes('gpt-6.2-sol'),
    )!;
    await act(async () => {
      gptSolOpt.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(switchExecSpy).toHaveBeenCalledWith(
      't-55b352a0',
      expect.objectContaining({
        targetHarness: 'codex',
        targetModel: 'gpt-6.2-sol',
        executionMode: 'resume_interrupted',
      }),
    );

    act(() => root.unmount());
  });
});
