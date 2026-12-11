// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  teamsApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
} from '../../lib/api';
import { WorkflowPage } from './WorkflowPage';

const NOW_ISO = '2026-12-11T12:00:00.000Z';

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
  ],
  cloneRoot: 'E:/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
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
  models: [{ id: 'deepseek-reasoner', displayName: 'DeepSeek R1', isDefault: true }],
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

describe('WorkflowPage 5-role Team Template binding & MCP capability notice', () => {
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
            { name: '实现', role: 'implementer', harness: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', permissionLevel: 'auto_in_worktree', promptTemplate: '{{plan}}' },
            { name: '审查', role: 'reviewer', harness: 'droid', model: 'claude-opus-5-5', effort: 'high', permissionLevel: 'read_only', promptTemplate: '{{diff_summary}}', outputArtifact: 'review.md', reviewGate: true },
            { name: '修复', role: 'implementer', harness: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', permissionLevel: 'auto_in_worktree', promptTemplate: '{{review}}', loopBackToStep: 2, maxLoops: null },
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

  it('live-previews 5-role team bindings (including custom channel) on step cards, passes teamTemplateId on run, and warns when host lacks mcp.inject', async () => {
    const runSpy = vi.spyOn(workflowsApi, 'run').mockResolvedValue({
      runId: 'wfr_123',
      taskId: 't-abc',
      workflowId: 'wf_builtin_pirf',
      status: 'running',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <WorkflowPage
          projects={[MOCK_PROJECT]}
          hosts={[MOCK_HOST]}
          modelChannels={[MOCK_CHANNEL]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Host v0.4.0 lacks mcp.inject -> banner advises upgrading to cc-host v0.4.1+
    expect(container.textContent).toContain('mcp.inject');
    expect(container.textContent).toContain('cc-host v0.4.1+');

    // Step 2 (实现 / implementer) live-previews the custom channel & model from the 5-role Team Template!
    const implStep = container.querySelector('[data-testid="workflow-step-1"]');
    expect(implStep?.textContent).toContain('DeepSeek 中转');
    expect(implStep?.textContent).toContain('deepseek-reasoner');

    // Step 3 (审查 / reviewer) live-previews codex / gpt-5.4 instead of legacy placeholder claude-opus-5-5!
    const reviewStep = container.querySelector('[data-testid="workflow-step-2"]');
    expect(reviewStep?.textContent).toContain('gpt-5.4');

    // Clicking 运行此工作流 passes teamTemplateId: 'tpl_default_coding_team'
    const runBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行此工作流'),
    )!;
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });

    expect(runSpy).toHaveBeenCalledWith(
      'wf_builtin_pirf',
      expect.objectContaining({
        projectId: 'prj_1',
        teamTemplateId: 'tpl_default_coding_team',
      }),
    );

    act(() => root.unmount());
  });
});
