import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ApprovalCard } from '../approvals/ApprovalSheet';
import { AutomationsUsagePage } from '../automations/AutomationsUsagePage';
import { RoleExecutorsOverridePanel } from '../automations/FeatureTreePipelinePanels';
import {
  approvalsApi,
  automationsApi,
  learningsApi,
  modelChannelsApi,
  modelsApi,
  skillsApi,
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type StoredHarnessCatalogItem,
  type TaskItem,
} from '../../lib/api';
import { resolveChannelModels, resolveHarnessModels } from '../../lib/modelCatalog';
import { Composer } from './Composer';
import { buildUnifiedSessions } from './sessionGrouping';
import { ThreadSidebar } from './ThreadSidebar';

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Internalized /learn, /feedback Slash Action, Resident Sidebar Tag & Evolution Memory UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('surfaces /learn skill hint and triggers /feedback command-as-launch to Resident Feedback Session', async () => {
    vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [
        {
          trigger: '/learn',
          name: 'learn',
          description: '提炼可复用规范或技能并持久化',
          source: 'builtin',
          argumentHint: '想沉淀哪条纠正经验、规范或排障流程？（选填）',
        },
      ],
    });

    const feedbackSpy = vi.fn();
    const submitSpy = vi.fn().mockResolvedValue(true);

    function Harness() {
      const [prompt, setPrompt] = useState('');
      const [chips, setChips] = useState<Array<{ id: string; kind: 'skill'; label: string; value: string }>>([
        { id: 'skill::learn', kind: 'skill', label: 'learn', value: 'learn' },
      ]);
      return (
        <Composer
          composerMode="new"
          threadKey="new:prj_cc"
          activeTask={null}
          activeTaskPriorHarnesses={[]}
          activeHost={null}
          activeProjectId="prj_cc"
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-5.4"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="main_dir"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt={prompt}
          onChangePrompt={setPrompt}
          chips={chips}
          onChangeChips={setChips as never}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onPromoteQueueItem={vi.fn().mockResolvedValue(undefined)}
          onResumeQueue={vi.fn().mockResolvedValue(undefined)}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={true}
          onSubmit={submitSpy}
          onImmediateSwitchHarness={vi.fn().mockResolvedValue(undefined)}
          onInterrupt={vi.fn().mockResolvedValue(undefined)}
          onOpenDiff={vi.fn()}
          onOpenResidentFeedback={feedbackSpy}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.placeholder).toContain('learn 参数');

    // Type `/feedback 移动端弹窗滚动异常` and submit via Enter
    await act(async () => {
      setNativeValue(textarea, '/feedback 移动端弹窗滚动异常');
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(feedbackSpy).toHaveBeenCalledWith('移动端弹窗滚动异常');
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it('renders 常驻自进化 badge for resident session at top of pinned list in ThreadSidebar', async () => {
    const residentTask: TaskItem = {
      id: 't-evo-cc',
      projectId: 'prj_cc',
      hostId: 'hst_mac',
      title: 'CC-AGENT 问题反馈与自进化管家',
      description: 'Resident charter',
      status: 'review',
      mode: 'main_dir',
      branchName: 'main',
      worktreePath: '/Users/gordon/githome/CC-AGENT',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      permissionLevel: 'auto_in_worktree',
      queueOrder: 0,
      queuedOffline: false,
      source: 'resident_evolution',
      isResident: true,
      residentKind: 'cc_agent_feedback_evolution',
      role: 'evolver' as never,
      lifecycleState: 'active',
      pinnedAt: '2026-12-23T12:00:00Z',
      pinOrder: -1,
      createdAt: '2026-12-23T12:00:00Z',
      updatedAt: '2026-12-23T12:00:00Z',
    };

    const projects = [
      {
        id: 'prj_cc',
        hostId: 'hst_mac',
        name: 'CC-AGENT',
        repoPath: '/Users/gordon/githome/CC-AGENT',
        defaultBranch: 'main',
        safeCommands: [],
        createdAt: '2026-12-23T10:00:00Z',
      },
    ];
    const unified = buildUnifiedSessions([residentTask], [], projects);
    expect(unified[0]?.isResident).toBe(true);

    await act(async () => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[]}
          currentHost={null}
          projects={projects}
          unifiedSessions={unified}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('CC-AGENT 问题反馈与自进化管家');
    expect(container.textContent).toContain('常驻自进化');
  });

  it('renders 自进化记忆 tab in AutomationsUsagePage with resident status, scan trigger, and learning ledger apply action', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({
      items: [
        {
          hostId: 'hst_mac',
          harness: 'codex',
          installed: true,
          source: 'live',
          defaultModel: 'gpt-5.4',
          defaultEffort: 'high',
          models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
          probedAt: '2026-12-23T12:00:00Z',
          updatedAt: '2026-12-23T12:00:00Z',
        },
        {
          hostId: 'hst_mac',
          harness: 'claude',
          installed: true,
          source: 'live',
          defaultModel: 'opus',
          defaultEffort: 'high',
          models: [{ id: 'opus', displayName: 'Claude Opus', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', isDefault: true }],
          probedAt: '2026-12-23T12:00:00Z',
          updatedAt: '2026-12-23T12:00:00Z',
        },
      ],
    });
    const updateFoundExecSpy = vi.spyOn(learningsApi, 'updateFoundationExecutor').mockResolvedValue({
      config: {
        hostId: 'hst_mac',
        hostName: 'MAC-DEV',
        hostOnline: true,
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
        autoRefineEnabled: true,
        autoInjectProjects: true,
        lastRefinedAt: null,
        lastRefineStatus: null,
        lastRefineNote: null,
        updatedAt: '2026-12-23T12:05:00Z',
      },
      globalCounts: { personaStyle: 3, expressionDefect: 3, defectGuardrail: 3, portableSkill: 3, total: 12 },
      episodeCounts: { pending: 3, distilled: 10, skipped: 0, total: 13 },
      aiRefinement: { running: false, sessionId: null, pendingHighSignalCount: 3, lastRunAt: null, lastStatus: null, lastExecutor: null },
      autoInjectedProjectCount: 5,
    });
    const refineAiSpy = vi.spyOn(learningsApi, 'refineFoundationWithAi').mockResolvedValue({
      triggered: true,
      reason: 'dispatched',
      sessionId: 'ses_ai_1',
      candidateCount: 3,
      executor: {
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
        usedFallback: false,
        fallbackReason: null,
      },
      foundation: {
        config: {
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          hostOnline: true,
          harness: 'codex',
          channelId: null,
          channelName: null,
          model: 'gpt-5.4',
          effort: 'high',
          autoRefineEnabled: true,
          autoInjectProjects: true,
          lastRefinedAt: '2026-12-23T12:05:00Z',
          lastRefineStatus: 'running',
          lastRefineNote: null,
          updatedAt: '2026-12-23T12:05:00Z',
        },
        globalCounts: { personaStyle: 3, expressionDefect: 3, defectGuardrail: 3, portableSkill: 3, total: 12 },
        episodeCounts: { pending: 3, distilled: 10, skipped: 0, total: 13 },
        aiRefinement: { running: true, sessionId: 'ses_ai_1', pendingHighSignalCount: 3, lastRunAt: '2026-12-23T12:05:00Z', lastStatus: 'running', lastExecutor: null },
        autoInjectedProjectCount: 5,
      },
    });
    const updateResExecSpy = vi.spyOn(learningsApi, 'updateResidentExecutor').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' },
      task: {
        id: 't-evo-cc',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'claude',
        channelId: null,
        channelName: null,
        model: 'opus',
        effort: 'high',
        effectiveHarness: 'claude',
        effectiveChannelId: null,
        effectiveModel: 'opus',
        effectiveEffort: 'high',
        hasStagedSwitch: false,
        pinnedAt: '2026-12-23T12:00:00Z',
        updatedAt: '2026-12-23T12:05:00Z',
      },
      automation: null,
      nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud 控制面稳定性', focusHint: '' },
      rotationChain: {
        fallbackExecutors: [{ harness: 'codex', channelId: null, channelName: null, model: 'gpt-5.4', effort: 'high' }],
        autoPoolFallbackEnabled: true,
        slots: [],
        effectiveNext: null,
      },
      learningCounts: { applied: 1, proposed: 1, archived: 0, total: 2 },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' },
      task: {
        id: 't-evo-cc',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'claude',
        channelId: null,
        channelName: null,
        model: 'opus',
        effort: 'high',
        effectiveHarness: 'claude',
        effectiveChannelId: null,
        effectiveModel: 'opus',
        effectiveEffort: 'high',
        hasStagedSwitch: false,
        pinnedAt: '2026-12-23T12:00:00Z',
        updatedAt: '2026-12-23T12:05:00Z',
      },
      automation: {
        id: 'auto_evo_prj_cc',
        name: 'CC-AGENT 定时全局扫描与自我优化',
        cronExpr: '0 */6 * * *',
        timezone: 'Asia/Shanghai',
        enabled: true,
        runCount: 2,
        lastRunAt: '2026-12-23T10:00:00Z',
        lastRunStatus: 'woken',
        lastRunNote: null,
      },
      rotationChain: {
        fallbackExecutors: [],
        autoPoolFallbackEnabled: true,
        slots: [
          {
            slotIndex: 0,
            role: 'primary',
            harness: 'claude',
            channelId: null,
            channelName: null,
            model: 'opus',
            effort: 'high',
            healthy: true,
            usedPercent: 18,
            reason: null,
            isActiveCandidate: true,
          },
        ],
        effectiveNext: null,
      },
      recentRuns: [],
      nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud 控制面稳定性', focusHint: '' },
      auditDimensions: [
        { index: 0, slug: 'cloud-reliability', title: 'Cloud 控制面稳定性', focusHint: '', isNext: true },
        { index: 1, slug: 'web-pwa-ux', title: 'Web 与移动端 PWA 交互', focusHint: '', isNext: false },
        { index: 2, slug: 'host-adapters-safety', title: 'Go Host 适配器与安全', focusHint: '', isNext: false },
        { index: 3, slug: 'tests-and-memory-hygiene', title: '全仓测试与记忆去重精炼', focusHint: '', isNext: false },
        { index: 4, slug: 'detail-and-boundary-completeness', title: '功能细节覆盖与六维边界完备性压测', focusHint: '', isNext: false },
      ],
      projectLearningCounts: { applied: 1, proposed: 1, archived: 0, total: 2 },
      foundationDependency: {
        active: true,
        personaStyleCount: 3,
        expressionDefectCount: 4,
        defectGuardrailCount: 3,
        portableSkillCount: 4,
        totalFoundationCount: 14,
        pendingCcAgentFrictionCount: 4,
      },
      recentSignals: { errorCount: 1, failedTaskCount: 0, userCorrectionCount: 2, boundaryOmissionCount: 3, acceptanceRejectionCount: 0 },
      projectConfig: {
        projectId: 'prj_cc',
        projectName: 'CC-AGENT',
        hostId: 'hst_mac',
        hostOnline: true,
        enabled: true,
        residentTaskId: 't-evo-cc',
        automationId: 'auto_evo_prj_cc',
        cronExpr: '0 */6 * * *',
        executionMode: 'isolated_worktree',
        disposalPolicy: 'auto_merge_low_risk',
        primaryExecutor: { harness: 'claude', channelId: null, model: 'opus', effort: 'high' },
        fallbackExecutors: [],
        autoPoolFallbackEnabled: true,
        verifyCommands: ['pnpm typecheck'],
        invariants: {
          coChangePairs: [],
          forbiddenPatterns: [],
          budget: { maxTouchedFiles: 12, maxNetAdditions: 800 },
        },
        hotspotSummary: {
          commitsAnalyzed: 40,
          topDirectories: [{ path: 'apps/web', fixCommits: 9, totalCommits: 14, riskScore: 41 }],
          topFiles: [],
          synthesizedAt: '2026-12-24T00:00:00Z',
        },
        failureBlacklistCount: 0,
        rotationCursor: 1,
        lastSynthesizedAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
      optimizationRuns: [
        {
          id: 'por_demo_1',
          projectId: 'prj_cc',
          hostId: 'hst_mac',
          candidateTaskId: 't-opt-1',
          sessionId: 'ses_opt_1',
          auditDimension: 'detail-and-boundary-completeness',
          branchName: 'evo/cc-agent-1',
          worktreePath: '/tmp/wt',
          harness: 'codex',
          channelId: null,
          model: 'gpt-6.2-sol',
          usedFallback: false,
          status: 'auto_merged',
          disposalPolicy: 'auto_merge_low_risk',
          touchedFilesCount: 2,
          additions: 24,
          deletions: 3,
          gateReport: {},
          summary: '四重组合门禁全绿，已自动合入主分支',
          mergedCommitSha: 'cafe1234',
          createdAt: '2026-12-24T00:10:00Z',
          completedAt: '2026-12-24T00:12:00Z',
        },
      ],
      managedProjects: [
        {
          projectId: 'prj_cc',
          projectName: 'CC-AGENT',
          repoPath: '/Users/gordon/githome/CC-AGENT',
          hostId: 'hst_mac',
          hostOnline: true,
          enabled: true,
          disposalPolicy: 'auto_merge_low_risk',
          executionMode: 'isolated_worktree',
          verifyCommandsCount: 2,
          lastRunStatus: 'auto_merged',
          lastRunAt: '2026-12-24T00:10:00Z',
          autoMergedCount: 1,
          reviewReadyCount: 0,
        },
      ],
    });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totalSessions: 1,
      rateLimitHits: 0,
      byHarness: [],
      daily: [],
    } as never);
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [
        {
          id: 'epi_1',
          dedupKey: 'ep_abc',
          scopeHint: 'global',
          categoryHint: 'defect_guardrail',
          sourceKind: 'live_session',
          projectId: 'prj_cc',
          hostId: 'hst_mac',
          taskId: 't1',
          sessionId: 'ses_1',
          clusterKey: 'guardrail-anti-stitch-monster-preflight',
          signalType: 'mid_turn_steer',
          signalWeight: 4,
          iterationDepth: 2,
          harness: 'codex',
          model: 'gpt-5.4',
          userExcerpt: '这里边界没有考虑清楚，像缝合怪一样难用',
          arc: {},
          status: 'distilled',
          learningItemIds: ['lrn_global_1'],
          distilledAt: '2026-12-23T12:00:00Z',
          createdAt: '2026-12-23T12:00:00Z',
        },
      ],
      counts: { pending: 0, distilled: 1, skipped: 0, total: 1 },
    });
    const runPipeSpy = vi.spyOn(learningsApi, 'runPipeline').mockResolvedValue({
      stats: {
        rawTurnCount: 20,
        cleanedTurnCount: 15,
        droppedNoiseCount: 5,
        secretsRedactedCount: 1,
        correlatedArcCount: 4,
        globalArcCount: 2,
        projectArcCount: 2,
        matchedCommitCount: 1,
      },
      persistedEpisodes: 4,
      updatedLearningCount: 3,
      externalTranscriptsRead: 2,
      novelArcCount: 0,
      globalHostsSynced: ['hst_mac'],
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'lrn_global_1',
          scope: 'global',
          category: 'defect_guardrail',
          projectId: null,
          hostId: null,
          sourceTaskId: null,
          sourceSessionId: null,
          kind: 'rule',
          status: 'applied',
          slug: 'guardrail-anti-stitch-monster-preflight',
          title: '防「缝合怪」前置五维边界纠偏护栏',
          targetPath: '.agents/rules/guardrail-anti-stitch-monster-preflight.md',
          problemSummary: '高层直觉式需求易漏边界',
          rootCause: '缺少前置五维核查',
          fixSummary: '开工前输出 <=5 行边界提醒',
          contentMarkdown: '# Guardrail',
          confidence: 95,
          hitCount: 6,
          evidence: [{ arcId: 'ep_abc', sourceKind: 'local_corpus', projectName: 'CC-AGENT', excerpt: '像缝合怪一样', weight: 4 }],
          appliedAt: '2026-12-23T12:00:00Z',
          createdAt: '2026-12-23T12:00:00Z',
          updatedAt: '2026-12-23T12:00:00Z',
        },
        {
          id: 'lrn_1',
          scope: 'project',
          category: 'project_rule',
          projectId: 'prj_cc',
          hostId: 'hst_mac',
          sourceTaskId: 't-evo-cc',
          sourceSessionId: null,
          kind: 'rule',
          status: 'proposed',
          slug: 'ime-guard',
          title: 'IME 组合态回车守卫',
          targetPath: 'AGENTS.md',
          problemSummary: '中文输入法选词回车误触发消息发送',
          rootCause: '未检查 isComposing / keyCode === 229',
          fixSummary: '统一在 keydown 入口守卫 IME 组合态',
          contentMarkdown: '- Guard Enter against IME composition.',
          appliedAt: null,
          createdAt: '2026-12-23T12:00:00Z',
          updatedAt: '2026-12-23T12:00:00Z',
        },
      ],
      resident: {
        provisioned: true,
        project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' },
        task: {
          id: 't-evo-cc',
          projectId: 'prj_cc',
          hostId: 'hst_mac',
          title: 'CC-AGENT 问题反馈与自进化管家',
          status: 'review',
          harness: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
          pinnedAt: '2026-12-23T12:00:00Z',
          updatedAt: '2026-12-23T12:00:00Z',
        },
        automation: {
          id: 'auto_evo_prj_cc',
          name: 'CC-AGENT 定时全局扫描与自我优化',
          cronExpr: '0 */6 * * *',
          timezone: 'Asia/Shanghai',
          enabled: true,
          runCount: 2,
          lastRunAt: '2026-12-23T12:00:00Z',
          lastRunStatus: 'woken',
          lastRunNote: 'Woke existing task',
        },
        nextAuditDimension: {
          index: 2,
          slug: 'host-adapters-safety',
          title: 'Go Host 适配器与安全策略',
          focusHint: 'Check adapters',
        },
        learningCounts: { applied: 4, proposed: 1, archived: 0, total: 5 },
        globalCounts: { personaStyle: 3, defectGuardrail: 3, portableSkill: 3, total: 9 },
        episodeCounts: { pending: 0, distilled: 1, skipped: 0, total: 1 },
      },
    });
    const applySpy = vi.spyOn(learningsApi, 'apply').mockResolvedValue({
      item: {
        id: 'lrn_1',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        sourceTaskId: 't-evo-cc',
        sourceSessionId: null,
        kind: 'rule',
        status: 'applied',
        slug: 'ime-guard',
        title: 'IME 组合态回车守卫',
        targetPath: 'AGENTS.md',
        problemSummary: '',
        rootCause: '',
        fixSummary: '',
        contentMarkdown: '',
        appliedAt: '2026-12-23T12:05:00Z',
        createdAt: '2026-12-23T12:00:00Z',
        updatedAt: '2026-12-23T12:05:00Z',
      },
      sync: { writtenToHost: true, syncedFiles: ['CLAUDE.md', 'GEMINI.md'], skillsRefreshed: true },
    });
    const scanSpy = vi.spyOn(learningsApi, 'triggerScan').mockResolvedValue({
      ok: true,
      runId: 'arun_1',
      status: 'woken',
      taskId: 't-evo-cc',
    });
    const openTaskSpy = vi.fn();

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          onOpenTask={openTaskSpy}
        />,
      );
    });

    // 1. System 1 tab: 自进化记忆 (Personal Self-Evolution Foundation — strictly global + expression defects)
    const evoTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('自进化记忆'),
    ) as HTMLButtonElement;
    expect(evoTab).toBeTruthy();

    await act(async () => {
      evoTab.click();
    });

    expect(container.textContent).toContain('个人自进化记忆底座');
    expect(container.textContent).toContain('人类表达缺陷转译');
    expect(container.textContent).toContain('防「缝合怪」前置五维边界纠偏护栏');
    expect(container.textContent).toContain('关联强化 ×6');
    expect(container.textContent).toContain('这里边界没有考虑清楚，像缝合怪一样难用');
    expect(container.textContent).toContain('自进化底座洗炼模型');
    expect(container.textContent).toContain('首轮核心槽位');
    expect(container.textContent).toContain('跨项目共性晋升');
    expect(container.textContent).toContain('效用 60%');
    expect(container.textContent).toContain('额度耗尽轮转备选链');
    expect(container.textContent).toContain('+ 添加轮转备选模型');
    expect(container.textContent).toContain('自动富余池兜底：已开启');
    expect(container.textContent).toContain('仅本次临时改选');
    expect(container.textContent).toContain('全项目自动注入');
    // Manual target project dropdown must no longer exist (projects auto-inject without selection)
    expect(container.querySelector('button[aria-label="选择注入规范的目标项目"]')).toBeNull();
    // System 2 CC-AGENT project-scoped items must NOT pollute System 1's global foundation ledger
    expect(container.textContent).not.toContain('IME 组合态回车守卫');

    // Switch to 仅本次临时改选 mode and verify AI 模型洗炼 sends executorOverride without mutating foundation binding
    const overrideModeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅本次临时改选'),
    ) as HTMLButtonElement;
    expect(overrideModeBtn).toBeTruthy();
    await act(async () => {
      overrideModeBtn.click();
    });
    const aiRefineBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('AI 模型洗炼'),
    ) as HTMLButtonElement;
    expect(aiRefineBtn).toBeTruthy();
    await act(async () => {
      aiRefineBtn.click();
    });
    expect(refineAiSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        maxBatches: 2,
        executorOverride: expect.objectContaining({ harness: 'codex', model: 'gpt-5.4' }),
      }),
    );
    expect(updateFoundExecSpy).not.toHaveBeenCalled();

    const pipeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('运行历史清洗洗炼'),
    ) as HTMLButtonElement;
    expect(pipeBtn).toBeTruthy();
    await act(async () => {
      pipeBtn.click();
    });
    expect(runPipeSpy).toHaveBeenCalled();

    // 2. System 2 tab: CC-AGENT 自优化 (Built ON TOP OF Self-Evolution Foundation)
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    expect(selfOptTab).toBeTruthy();
    await act(async () => {
      selfOptTab.click();
    });

    expect(container.textContent).toContain('构建于「自进化记忆底座」之上');
    expect(container.textContent).toContain('全绿已自动合入');
    expect(container.textContent).toContain('全局 5 维巡检');
    expect(container.textContent).toContain('细节/边界遗漏 3');
    expect(container.textContent).toContain('0 */6 * * *');

    // Switch to 策略与模型 sub-view for policy, foundation link, and model/rotation controls
    const configSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    expect(configSubTab).toBeTruthy();
    await act(async () => {
      configSubTab.click();
    });
    expect(container.textContent).toContain('全绿自动合入主分支');
    expect(container.textContent).toContain('底座驱动已连接');
    expect(container.textContent).toContain('CC-AGENT 自优化管家模型');
    expect(container.textContent).toContain('额度耗尽轮转备选链');

    // Adding a backup rotation slot on System 2 saves via updateResidentExecutor independently of System 1
    const addSys2BackupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加轮转备选模型'),
    ) as HTMLButtonElement;
    expect(addSys2BackupBtn).toBeTruthy();
    await act(async () => {
      addSys2BackupBtn.click();
    });
    expect(updateResExecSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        fallbackExecutors: expect.arrayContaining([
          expect.objectContaining({ harness: 'codex' }),
        ]),
        autoPoolFallbackEnabled: true,
      }),
    );

    // Switch to 功能树与问题池 sub-view to verify 5-dimension wheel
    const exploreSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    expect(exploreSubTab).toBeTruthy();
    await act(async () => {
      exploreSubTab.click();
    });
    expect(container.textContent).toContain('维度 5/5');

    // Switch to 规范与技能 sub-view to apply project rule
    const learningsSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('规范与技能')) as HTMLButtonElement;
    expect(learningsSubTab).toBeTruthy();
    await act(async () => {
      learningsSubTab.click();
    });
    expect(container.textContent).toContain('IME 组合态回车守卫');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('应用到仓库'),
    ) as HTMLButtonElement;
    expect(applyBtn).toBeTruthy();
    await act(async () => {
      applyBtn.click();
    });
    expect(applySpy).toHaveBeenCalledWith('lrn_1');

    // Trigger global scan from unified Split CTA dropdown
    const splitCaret = container.querySelector(
      'button[aria-label="展开更多巡检模式"]',
    ) as HTMLButtonElement;
    expect(splitCaret).toBeTruthy();
    await act(async () => {
      splitCaret.click();
    });
    const scanBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即全局扫描优化'),
    ) as HTMLButtonElement;
    expect(scanBtn).toBeTruthy();
    await act(async () => {
      scanBtn.click();
    });
    expect(scanSpy).toHaveBeenCalled();

    const openBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('进入常驻反馈会话'),
    ) as HTMLButtonElement;
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn.click();
    });
    expect(openTaskSpy).toHaveBeenCalledWith('t-evo-cc');
  });

  it('resolves real-time live_rpc efforts for factory_subscription channels including date-suffixed model IDs', () => {
    const liveDroidCatalog: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_mac',
        harness: 'droid',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'claude-opus-4-6',
        defaultEffort: 'high',
        probedAt: '2026-12-23T15:07:17Z',
        updatedAt: '2026-12-23T15:07:17Z',
        models: [
          {
            id: 'deepseek-v4.1-flash',
            displayName: 'DeepSeek V4.1 Flash',
            efforts: ['off', 'low', 'high', 'max'],
            defaultEffort: 'high',
          },
          {
            id: 'claude-opus-5-5',
            displayName: 'Opus 5.5',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'medium',
          },
          {
            id: 'minimax-m3',
            displayName: 'MiniMax M3',
            efforts: ['high'],
            defaultEffort: 'high',
          },
        ],
      },
    ];
    const staleFactoryChannel = {
      id: 'ch_droid_qq',
      slug: 'droid-qq',
      name: 'Droid 订阅账号 qq',
      enabled: true,
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      authMode: 'bearer',
      baseUrl: 'https://api.factory.ai',
      hasApiKey: true,
      apiKeyMasked: 'fk-***',
      customHeaderKeys: [],
      models: [
        {
          id: 'deepseek-v4.1-flash-1017',
          displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          isDefault: true,
        },
        {
          id: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
      slotMapping: {},
      budget: {},
      maxOutputTokens: null,
      sortOrder: 0,
      lastProbedAt: null,
      lastProbeOk: true,
      lastProbeError: null,
      createdAt: '2026-12-23T10:00:00Z',
      updatedAt: '2026-12-23T10:00:00Z',
      usageSummary: {
        period: 'monthly',
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        budgetUsedPercent: 34,
        status: 'normal',
      },
    } as ModelChannelItem;

    const resolved = resolveChannelModels(
      staleFactoryChannel,
      'deepseek-v4.1-flash-1017',
      liveDroidCatalog,
      'hst_mac',
    );
    expect(resolved.effortsForModel('deepseek-v4.1-flash-1017')).toEqual(['off', 'low', 'high', 'max']);
    expect(resolved.effortsForModel('deepseek-v4.1-flash')).toEqual(['off', 'low', 'high', 'max']);
    expect(resolved.effortsForModel('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolved.effortsForModel('minimax-m3')).toEqual(['high']);

    // Even when currentModel is NOT deepseek-v4.1-flash-1017, resolveChannelModels must still
    // preserve deepseek-v4.1-flash-1017 alongside MAC-DEV's live models (never wipe channel.models!)
    const resolvedUnselected = resolveChannelModels(
      staleFactoryChannel,
      undefined,
      liveDroidCatalog,
      'hst_mac',
    );
    expect(resolvedUnselected.models.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        'deepseek-v4.1-flash-1017',
        'deepseek-v4.1-flash',
        'claude-opus-5-5',
        'minimax-m3',
      ]),
    );
    expect(resolvedUnselected.defaultModel).toBe('deepseek-v4.1-flash-1017');

    // Antigravity on a host with a 0-model error row must fall back to peer host / curated models
    // instead of collapsing to 1 "(待拉取)" stub
    const agyCatalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_mac',
        harness: 'antigravity',
        installed: true,
        source: 'error',
        error: 'start /Users/gordon/.local/bin/agy: context canceled',
        probedAt: '2026-12-24T03:38:03Z',
        updatedAt: '2026-12-24T03:38:03Z',
        models: [],
      },
      {
        hostId: 'hst_win',
        harness: 'antigravity',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: '2026-12-24T03:43:04Z',
        updatedAt: '2026-12-24T03:43:04Z',
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
          { id: 'gemini-4-carbon', displayName: 'Gemini Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        ],
      },
    ];
    const resolvedAgy = resolveHarnessModels(agyCatalogs, 'hst_mac', 'antigravity');
    expect(resolvedAgy.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5']),
    );
    expect(resolvedAgy.models[0]?.displayName).not.toContain('待拉取');
  });

  it('loads complete searchable Droid/Antigravity model lists, supports custom model ID entry, and live model sync in 自进化记忆', async () => {
    const hosts: HostItem[] = [
      {
        id: 'hst_mac',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.25',
        online: true,
        revokedAt: null,
        lastSeenAt: '2026-12-24T04:00:00Z',
        createdAt: '2026-12-20T00:00:00Z',
        cloneRoot: '~/githome',
        capabilities: ['models.catalog', 'channels.probe'],
        clis: [
          { kind: 'codex', installed: true },
          { kind: 'claude', installed: true },
          { kind: 'droid', installed: true },
          { kind: 'antigravity', installed: true },
          { kind: 'dsh', installed: false },
        ],
        metrics: {},
        lastAckSeq: 1,
      },
      {
        id: 'hst_win',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.25',
        online: true,
        revokedAt: null,
        lastSeenAt: '2026-12-24T04:00:00Z',
        createdAt: '2026-12-20T00:00:00Z',
        cloneRoot: 'E:/githome',
        capabilities: ['models.catalog', 'channels.probe'],
        clis: [
          { kind: 'droid', installed: true },
          { kind: 'antigravity', installed: true },
          { kind: 'dsh', installed: true },
        ],
        metrics: {},
        lastAckSeq: 1,
      },
    ];

    const droidChannel: ModelChannelItem = {
      id: 'ch_droid_qq',
      slug: 'droid-qq',
      name: 'Droid 订阅账号 qq',
      enabled: true,
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      authMode: 'bearer',
      baseUrl: 'https://api.factory.ai',
      hasApiKey: true,
      apiKeyMasked: 'fk-***',
      customHeaderKeys: [],
      models: [
        {
          id: 'deepseek-v4.1-flash-1017',
          displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          isDefault: true,
        },
      ],
      slotMapping: {},
      budget: {},
      maxOutputTokens: null,
      sortOrder: 0,
      lastProbedAt: null,
      lastProbeOk: true,
      lastProbeError: null,
      createdAt: '2026-12-23T10:00:00Z',
      updatedAt: '2026-12-23T10:00:00Z',
      usageSummary: {
        period: 'monthly',
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        budgetUsedPercent: 12,
        status: 'normal',
      },
    };

    const catalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_mac',
        harness: 'droid',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'claude-opus-4-6',
        defaultEffort: 'high',
        probedAt: '2026-12-24T03:43:08Z',
        updatedAt: '2026-12-24T03:43:08Z',
        models: [
          { id: 'claude-opus-4-6', displayName: 'Opus 4.6', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', isDefault: true },
          { id: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
        ],
      },
      {
        hostId: 'hst_mac',
        harness: 'antigravity',
        installed: true,
        source: 'error',
        error: 'start agy: context canceled',
        probedAt: '2026-12-24T03:38:03Z',
        updatedAt: '2026-12-24T03:38:03Z',
        models: [],
      },
    ];

    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, rateLimits: 0, imageCalls: 0 },
      byHarness: [],
      byDay: [],
      byChannel: [],
    } as never);
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: catalogs });
    const refreshModelsSpy = vi.spyOn(modelsApi, 'refresh').mockResolvedValue({ ok: true, refreshedHosts: 2, items: catalogs });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [droidChannel] });
    const probeChannelSpy = vi.spyOn(modelChannelsApi, 'probe').mockResolvedValue({
      ok: true,
      latencyMs: 120,
      discoveredModels: [],
      executedVia: 'cloud',
    });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(null as never);
    const makeFoundation = (
      overrides?: Partial<{
        hostId: string | null;
        harness: string;
        channelId: string | null;
        model: string;
        effort: string;
      }>,
    ) => ({
      config: {
        hostId: overrides?.hostId !== undefined ? overrides.hostId : 'hst_mac',
        hostName: 'MAC-DEV',
        hostOnline: true,
        harness: overrides?.harness ?? 'droid',
        channelId: overrides?.channelId !== undefined ? overrides.channelId : 'ch_droid_qq',
        channelName: 'Droid 订阅账号 qq',
        model: overrides?.model ?? 'claude-opus-4-6',
        effort: overrides?.effort ?? 'high',
        autoRefineEnabled: true,
        autoRefineIntervalMinutes: 60,
        autoInjectProjects: true,
        lastRefinedAt: null,
        lastRefineStatus: 'idle',
        lastRefineNote: null,
        updatedAt: '2026-12-24T04:00:00Z',
      },
      globalCounts: { personaStyle: 1, expressionDefect: 1, defectGuardrail: 1, portableSkill: 1, total: 4 },
      episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
      autoInjectedProjectCount: 1,
      aiRefinement: {
        running: false,
        sessionId: null,
        pendingHighSignalCount: 0,
        lastRunAt: null,
        lastStatus: 'idle' as const,
        lastExecutor: null,
      },
      automation: null,
    });
    const updateFoundExecSpy = vi.spyOn(learningsApi, 'updateFoundationExecutor').mockImplementation(
      async (body) =>
        makeFoundation({
          hostId: body.hostId ?? 'hst_mac',
          harness: body.harness ?? 'droid',
          channelId: body.channelId !== undefined ? body.channelId : 'ch_droid_qq',
          model: body.model ?? 'deepseek-v4.1-flash-1017',
          effort: body.effort ?? 'high',
        }),
    );
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      foundation: makeFoundation(),
      resident: {
        provisioned: false,
        project: null,
        task: null,
        automation: null,
        nextAuditDimension: {
          index: 0,
          slug: 'cloud-stability',
          title: 'Cloud 稳定性',
          focusHint: 'Check cloud',
        },
        learningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 },
        globalCounts: { personaStyle: 1, defectGuardrail: 1, portableSkill: 1, total: 3 },
        episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
      },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          hosts={hosts}
          modelChannels={[droidChannel]}
          modelCatalogs={catalogs}
          onOpenTask={vi.fn()}
        />,
      );
    });

    const evoTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('自进化记忆'),
    ) as HTMLButtonElement;
    await act(async () => {
      evoTab.click();
    });

    // Multi-host selector must be present when >1 active host exists
    expect(container.querySelector('button[aria-label="选择自进化底座运行宿主机"]')).toBeTruthy();

    // Open primary model dropdown on Droid 订阅账号 qq and verify deepseek-v4.1-flash-1017 is present & searchable
    const modelTrigger = container.querySelector(
      'button[aria-label="选择自进化底座洗炼模型"]',
    ) as HTMLButtonElement;
    expect(modelTrigger).toBeTruthy();
    await act(async () => {
      modelTrigger.click();
    });

    const searchInput = document.body.querySelector(
      '.cc-studio-select-search-input',
    ) as HTMLInputElement;
    expect(searchInput).toBeTruthy();

    await act(async () => {
      setNativeValue(searchInput, '1017');
    });
    const opts1017 = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).map(
      (el) => el.textContent || '',
    );
    expect(opts1017.some((t) => t.includes('deepseek-v4.1-flash-1017'))).toBe(true);

    // Click deepseek-v4.1-flash-1017 option -> saves via updateFoundationExecutor
    const opt1017Btn = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('deepseek-v4.1-flash-1017'),
    ) as HTMLButtonElement;
    expect(opt1017Btn).toBeTruthy();
    await act(async () => {
      opt1017Btn.click();
    });
    expect(updateFoundExecSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: 'droid',
        channelId: 'ch_droid_qq',
        model: 'deepseek-v4.1-flash-1017',
      }),
    );

    // Also select deepseek-v4.1-flash-1214 under Droid 订阅账号 qq -> must submit & display -1214 verbatim
    await act(async () => {
      modelTrigger.click();
    });
    const searchInput1214 = document.body.querySelector(
      '.cc-studio-select-search-input',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(searchInput1214, '1214');
    });
    const opt1214Btn = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('deepseek-v4.1-flash-1214'),
    ) as HTMLButtonElement;
    expect(opt1214Btn).toBeTruthy();
    await act(async () => {
      opt1214Btn.click();
    });
    expect(updateFoundExecSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: 'droid',
        channelId: 'ch_droid_qq',
        model: 'deepseek-v4.1-flash-1214',
      }),
    );
    expect(modelTrigger.textContent).toContain('1214');

    // Re-open model dropdown and verify allowCustomValue lets user pick a brand-new model ID
    await act(async () => {
      modelTrigger.click();
    });
    const searchInput2 = document.body.querySelector(
      '.cc-studio-select-search-input',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(searchInput2, 'deepseek-v5-preview');
    });
    const customBtn = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('使用自定义模型 ID：deepseek-v5-preview'),
    ) as HTMLButtonElement;
    expect(customBtn).toBeTruthy();
    await act(async () => {
      customBtn.click();
    });
    expect(updateFoundExecSpy).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'deepseek-v5-preview' }),
    );

    // Click 刷新实时模型 -> invokes modelsApi.refresh and modelChannelsApi.probe
    const syncBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新实时模型'),
    ) as HTMLButtonElement;
    expect(syncBtn).toBeTruthy();
    await act(async () => {
      syncBtn.click();
    });
    expect(refreshModelsSpy).toHaveBeenCalled();
    expect(probeChannelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'ch_droid_qq', preferredHostId: 'hst_mac' }),
    );
  });

  it('keeps CC-AGENT 自优化 primary model synced immediately without refresh storm and isolates rotation edits from primary', async () => {
    const {
      automationsApi,
      learningsApi,
      modelChannelsApi,
      modelsApi,
      usageApi,
    } = await import('../../lib/api');
    const { AutomationsUsagePage } = await import('../automations/AutomationsUsagePage');

    const initialResidentTask = {
      id: 't-evo-cc',
      projectId: 'prj_cc',
      hostId: 'hst_mac',
      title: 'CC-AGENT 问题反馈与自进化管家',
      status: 'review' as const,
      harness: 'codex' as const,
      channelId: null,
      channelName: null,
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      effectiveHarness: 'codex' as const,
      effectiveChannelId: null,
      effectiveModel: 'gpt-6.2-sol',
      effectiveEffort: 'xhigh',
      hasStagedSwitch: false,
      pinnedAt: '2026-12-24T04:00:00Z',
      updatedAt: '2026-12-24T04:00:00Z',
    };

    const initialSelfOpt = {
      provisioned: true,
      project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/repo/CC-AGENT' },
      task: initialResidentTask,
      automation: {
        id: 'auto_evo_prj_cc',
        name: 'CC-AGENT 全局自优化巡检',
        cronExpr: '0 */6 * * *',
        timezone: 'Asia/Shanghai',
        enabled: true,
        runCount: 2,
        lastRunAt: null,
        lastRunStatus: null,
        lastRunNote: null,
      },
      rotationChain: {
        primary: {
          harness: 'codex' as const,
          channelId: null,
          channelName: null,
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
        },
        fallbackExecutors: [],
        autoPoolFallbackEnabled: true,
        slots: [],
        effectiveNext: null,
      },
      recentRuns: [],
      nextAuditDimension: {
        index: 0,
        slug: 'cloud-stability',
        title: 'Cloud 控制面稳定性',
        focusHint: '',
      },
      auditDimensions: [],
      projectLearningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
      foundationDependency: {
        active: true,
        personaStyleCount: 1,
        expressionDefectCount: 1,
        defectGuardrailCount: 1,
        portableSkillCount: 1,
        totalFoundationCount: 4,
        pendingCcAgentFrictionCount: 0,
      },
      recentSignals: {
        errorCount: 0,
        failedTaskCount: 0,
        userCorrectionCount: 0,
        boundaryOmissionCount: 0,
        acceptanceRejectionCount: 0,
      },
    };

    const listAutoSpy = vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    const usageSpy = vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: {
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        rateLimits: 0,
        imageCalls: 0,
      },
      byHarness: [],
      byDay: [],
      byChannel: [],
    } as never);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: initialSelfOpt.project,
        task: initialResidentTask,
        automation: initialSelfOpt.automation,
        nextAuditDimension: initialSelfOpt.nextAuditDimension,
        rotationChain: initialSelfOpt.rotationChain,
        learningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
        globalCounts: { personaStyle: 1, defectGuardrail: 1, portableSkill: 1, total: 3 },
        episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
      },
    });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(initialSelfOpt);

    const catalogs = [
      {
        hostId: 'hst_mac',
        harness: 'codex' as const,
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gpt-6.2-sol',
        defaultEffort: 'xhigh',
        probedAt: '2026-12-24T04:00:00Z',
        updatedAt: '2026-12-24T04:00:00Z',
        models: [
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true },
          { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        ],
      },
      {
        hostId: 'hst_mac',
        harness: 'antigravity' as const,
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: '2026-12-24T04:00:00Z',
        updatedAt: '2026-12-24T04:00:00Z',
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
          { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        ],
      },
    ];
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: catalogs });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });

    let serverPrimary = {
      harness: 'codex' as 'codex' | 'antigravity',
      channelId: null as string | null,
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
    };
    let serverFallbacks: Array<{ harness: 'codex' | 'antigravity' | 'claude' | 'droid' | 'dsh' | 'pty'; channelId: string | null; channelName: string | null; model: string; effort: string }> = [];
    const updateResSpy = vi.spyOn(learningsApi, 'updateResidentExecutor').mockImplementation(async (payload) => {
      if (payload.harness !== undefined || payload.model !== undefined || payload.effort !== undefined) {
        serverPrimary = {
          harness: (payload.harness ?? serverPrimary.harness) as 'codex' | 'antigravity',
          channelId: payload.channelId !== undefined ? payload.channelId : serverPrimary.channelId,
          model: payload.model ?? serverPrimary.model,
          effort: payload.effort ?? serverPrimary.effort,
        };
      }
      if (payload.fallbackExecutors !== undefined) {
        serverFallbacks = payload.fallbackExecutors.map((f) => ({
          harness: f.harness,
          channelId: f.channelId ?? null,
          channelName: null,
          model: f.model,
          effort: f.effort ?? 'high',
        }));
      }
      return {
        provisioned: true,
        project: initialSelfOpt.project,
        task: {
          ...initialResidentTask,
          harness: serverPrimary.harness,
          channelId: serverPrimary.channelId,
          model: serverPrimary.model,
          effort: serverPrimary.effort,
          effectiveHarness: serverPrimary.harness,
          effectiveChannelId: serverPrimary.channelId,
          effectiveModel: serverPrimary.model,
          effectiveEffort: serverPrimary.effort,
          updatedAt: '2026-12-24T04:10:00Z',
        },
        automation: initialSelfOpt.automation,
        nextAuditDimension: initialSelfOpt.nextAuditDimension,
        rotationChain: {
          primary: { ...serverPrimary, channelName: null },
          fallbackExecutors: serverFallbacks,
          autoPoolFallbackEnabled: payload.autoPoolFallbackEnabled ?? true,
          slots: [],
          effectiveNext: null,
        },
        learningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
        globalCounts: { personaStyle: 1, defectGuardrail: 1, portableSkill: 1, total: 3 },
        episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
      };
    });

    // Pass a stale tasks prop (still on codex/gpt-6.2-sol) to prove primary does NOT snap back
    const staleTasksProp = [
      {
        id: 't-evo-cc',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review' as const,
        harness: 'codex' as const,
        channelId: null,
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        updatedAt: '2026-12-24T04:00:00Z',
        createdAt: '2026-12-24T03:00:00Z',
      },
    ];

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          tasks={staleTasksProp as never}
          modelChannels={[]}
          modelCatalogs={catalogs}
          onOpenTask={vi.fn()}
        />,
      );
    });

    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    expect(selfOptTab).toBeTruthy();
    await act(async () => {
      selfOptTab.click();
    });
    const configSubTab1 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    expect(configSubTab1).toBeTruthy();
    await act(async () => {
      configSubTab1.click();
    });

    const autoCallsBeforeSwitch = listAutoSpy.mock.calls.length;
    const usageCallsBeforeSwitch = usageSpy.mock.calls.length;

    // 1. Switch primary manager executor to Antigravity
    const primaryExecTrigger = container.querySelector(
      'button[aria-label="选择 CC-AGENT 自优化管家执行器"]',
    ) as HTMLButtonElement;
    expect(primaryExecTrigger).toBeTruthy();
    await act(async () => {
      primaryExecTrigger.click();
    });
    const agOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find(
      (el) => el.textContent?.trim() === 'Antigravity',
    ) as HTMLButtonElement;
    expect(agOpt).toBeTruthy();
    await act(async () => {
      agOpt.click();
    });

    expect(updateResSpy).toHaveBeenCalledWith({
      harness: 'antigravity',
      channelId: null,
      model: 'gemini-4-neon',
      effort: 'high',
    });
    // UI immediately reflects Antigravity + Gemini Neon (no snap-back to codex!) and ZERO refresh storm!
    expect(primaryExecTrigger.textContent).toContain('Antigravity');
    const primaryModelTrigger = container.querySelector(
      'button[aria-label="选择 CC-AGENT 自优化管家模型"]',
    ) as HTMLButtonElement;
    expect(primaryModelTrigger.textContent).toContain('Gemini Neon');
    expect(listAutoSpy.mock.calls.length).toBe(autoCallsBeforeSwitch);
    expect(usageSpy.mock.calls.length).toBe(usageCallsBeforeSwitch);

    // 2. Add a backup rotation slot & switch its subscription to Codex and model to gpt-5.4
    const addBackupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加轮转备选模型'),
    ) as HTMLButtonElement;
    expect(addBackupBtn).toBeTruthy();
    await act(async () => {
      addBackupBtn.click();
    });

    const slotExecTrigger = container.querySelector(
      'button[aria-label="CC-AGENT 自优化管家 轮转备选 #2 执行器"]',
    ) as HTMLButtonElement;
    expect(slotExecTrigger).toBeTruthy();
    await act(async () => {
      slotExecTrigger.click();
    });
    const codexBackupOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find(
      (el) => el.textContent?.trim() === 'Codex',
    ) as HTMLButtonElement;
    expect(codexBackupOpt).toBeTruthy();
    await act(async () => {
      codexBackupOpt.click();
    });

    const slotModelTrigger = container.querySelector(
      'button[aria-label="CC-AGENT 自优化管家 轮转备选 #2 模型"]',
    ) as HTMLButtonElement;
    expect(slotModelTrigger).toBeTruthy();
    await act(async () => {
      slotModelTrigger.click();
    });
    const gpt54Opt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.toLowerCase().includes('gpt-5.4'),
    ) as HTMLButtonElement;
    expect(gpt54Opt).toBeTruthy();
    await act(async () => {
      gpt54Opt.click();
    });

    // Verify ALL rotation-chain saves sent ONLY { fallbackExecutors, autoPoolFallbackEnabled } (no primary fields!)
    const lastCallArg = updateResSpy.mock.calls[updateResSpy.mock.calls.length - 1]![0];
    expect(lastCallArg).not.toHaveProperty('harness');
    expect(lastCallArg).not.toHaveProperty('model');
    expect(lastCallArg).toEqual({
      fallbackExecutors: [
        expect.objectContaining({ harness: 'codex', channelId: null, model: 'gpt-5.4' }),
      ],
      autoPoolFallbackEnabled: true,
    });
    // Primary manager model MUST still be Antigravity / Gemini Neon, and ZERO refresh storm!
    expect(primaryExecTrigger.textContent).toContain('Antigravity');
    expect(primaryModelTrigger.textContent).toContain('Gemini Neon');
    expect(listAutoSpy.mock.calls.length).toBe(autoCallsBeforeSwitch);
    expect(usageSpy.mock.calls.length).toBe(usageCallsBeforeSwitch);
  });

  it('renders review_card human confirmation queue, 4-stage pipeline, inline Diff viewer, and merge/reject actions', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totalSessions: 1,
      rateLimitHits: 0,
      byHarness: [],
      daily: [],
    } as never);
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/repo/cc-agent' },
        task: null,
        automation: null,
        nextAuditDimension: { index: 1, slug: 'web-pwa-ux', title: 'Web 与移动端 PWA', focusHint: '' },
        learningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
        globalCounts: { personaStyle: 2, defectGuardrail: 2, portableSkill: 1, total: 5 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc', hostId: 'hst_mac', name: 'CC-AGENT', repoPath: '/repo/cc-agent' },
      task: {
        id: 't-evo-cc',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        pinnedAt: null,
        updatedAt: '2026-12-24T08:00:00Z',
      },
      automation: {
        id: 'auto_evo_prj_cc',
        name: 'CC-AGENT 定时全局扫描与自我优化',
        cronExpr: '0 */6 * * *',
        timezone: 'Asia/Shanghai',
        enabled: true,
        runCount: 3,
        lastRunAt: '2026-12-24T08:00:00Z',
        lastRunStatus: 'woken',
        lastRunNote: null,
      },
      recentRuns: [],
      nextAuditDimension: { index: 1, slug: 'web-pwa-ux', title: 'Web 与移动端 PWA', focusHint: '' },
      auditDimensions: [
        { index: 1, slug: 'web-pwa-ux', title: 'Web 与移动端 PWA', focusHint: '', isNext: true },
      ],
      projectLearningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
      foundationDependency: {
        active: true,
        personaStyleCount: 2,
        expressionDefectCount: 2,
        defectGuardrailCount: 2,
        portableSkillCount: 1,
        totalFoundationCount: 7,
        pendingCcAgentFrictionCount: 0,
      },
      recentSignals: {
        errorCount: 0,
        failedTaskCount: 0,
        userCorrectionCount: 0,
        boundaryOmissionCount: 0,
        acceptanceRejectionCount: 0,
      },
      projectConfig: {
        projectId: 'prj_cc',
        projectName: 'CC-AGENT',
        hostId: 'hst_mac',
        hostOnline: true,
        enabled: true,
        residentTaskId: 't-evo-cc',
        automationId: 'auto_evo_prj_cc',
        cronExpr: '0 */6 * * *',
        executionMode: 'isolated_worktree',
        disposalPolicy: 'review_card',
        primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        fallbackExecutors: [],
        autoPoolFallbackEnabled: true,
        verifyCommands: ['pnpm protocol:check', 'pnpm typecheck'],
        invariants: {
          coChangePairs: [],
          forbiddenPatterns: [],
          budget: { maxTouchedFiles: 12, maxNetAdditions: 800 },
        },
        hotspotSummary: {
          commitsAnalyzed: 12,
          topDirectories: [],
          topFiles: [],
          synthesizedAt: null,
        },
        failureBlacklistCount: 0,
        rotationCursor: 1,
        lastSynthesizedAt: null,
        updatedAt: '2026-12-24T08:00:00Z',
      },
      optimizationRuns: [
        {
          id: 'por_review_1',
          projectId: 'prj_cc',
          hostId: 'hst_mac',
          candidateTaskId: 't-opt-review1',
          sessionId: 'ses_opt_review1',
          auditDimension: 'web-pwa-ux',
          branchName: 'evo/cc-agent-review1',
          worktreePath: '/tmp/wt-review1',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          usedFallback: false,
          status: 'review_ready',
          disposalPolicy: 'review_card',
          touchedFilesCount: 1,
          additions: 6,
          deletions: 2,
          gateReport: {
            aiSummary: '补齐空态与窄屏边界保护',
            pendingApprovalId: 'apr_opt_review1',
            gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
            gate2Invariants: { passed: true, violations: [] },
            gate3Budget: { passed: true, touchedFilesCount: 1, additions: 6 },
            gate4Verifiers: {
              passed: true,
              results: [{ command: 'pnpm typecheck', ok: true, exitCode: 0 }],
            },
          },
          summary: '已通过全部门禁，待人工确认：补齐空态与窄屏边界保护',
          mergedCommitSha: null,
          createdAt: '2026-12-24T08:05:00Z',
          completedAt: '2026-12-24T08:08:00Z',
        },
      ],
      managedProjects: [],
    });

    const diffSpy = vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue({
      runId: 'por_review_1',
      projectId: 'prj_cc',
      branchName: 'evo/cc-agent-review1',
      status: 'review_ready',
      totalAdditions: 6,
      totalDeletions: 2,
      cleaned: false,
      files: [
        {
          path: 'apps/web/src/App.tsx',
          additions: 6,
          deletions: 2,
          patch: '@@ -1,2 +1,6 @@\n+const safe = true;',
        },
      ],
    });
    const disposeSpy = vi.spyOn(learningsApi, 'disposeOptimizationRun').mockResolvedValue({
      run: {
        id: 'por_review_1',
        projectId: 'prj_cc',
        hostId: 'hst_mac',
        candidateTaskId: 't-opt-review1',
        sessionId: 'ses_opt_review1',
        auditDimension: 'web-pwa-ux',
        branchName: 'evo/cc-agent-review1',
        worktreePath: '/tmp/wt-review1',
        harness: 'codex',
        channelId: null,
        model: 'gpt-5.4',
        usedFallback: false,
        status: 'discarded',
        disposalPolicy: 'review_card',
        touchedFilesCount: 1,
        additions: 6,
        deletions: 2,
        gateReport: {},
        summary: '已驳回',
        mergedCommitSha: null,
        createdAt: '2026-12-24T08:05:00Z',
        completedAt: '2026-12-24T08:09:00Z',
      },
    });
    const openTaskSpy = vi.fn();

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={openTaskSpy} />);
    });

    // Tab immediately surfaces `待确认 1` badge even before switching tabs
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    expect(selfOptTab).toBeTruthy();
    expect(selfOptTab.textContent).toContain('待确认 1');

    await act(async () => {
      selfOptTab.click();
    });

    expect(container.textContent).toContain('待人工确认的自优化合入提案 (1)');
    expect(container.textContent).toContain('人工确认闭环流程：');
    expect(container.textContent).toContain('③ 人工审查 Diff 确认');
    expect(container.textContent).toContain('补齐空态与窄屏边界保护');
    expect(container.textContent).toContain('✓ Gate 4 可执行验证全绿');

    // Expand inline Unified Diff viewer
    const diffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看代码变更 Diff'),
    ) as HTMLButtonElement;
    expect(diffBtn).toBeTruthy();
    await act(async () => {
      diffBtn.click();
    });
    expect(diffSpy).toHaveBeenCalledWith('por_review_1');
    expect(container.textContent).toContain('+const safe = true;');

    // Open rejection note, enter reason, and submit discard with note
    const rejectToggleBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('附说明驳回'),
    ) as HTMLButtonElement;
    expect(rejectToggleBtn).toBeTruthy();
    await act(async () => {
      rejectToggleBtn.click();
    });

    const rejectInput = container.querySelector(
      'input[aria-label="驳回优化提案原因"]',
    ) as HTMLInputElement;
    expect(rejectInput).toBeTruthy();
    await act(async () => {
      setNativeValue(rejectInput, '需补充 320px 测试');
    });

    const submitRejectBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交驳回并丢弃'),
    ) as HTMLButtonElement;
    expect(submitRejectBtn).toBeTruthy();
    await act(async () => {
      submitRejectBtn.click();
    });
    expect(disposeSpy).toHaveBeenCalledWith('por_review_1', 'discard', '需补充 320px 测试');

    // Verify ApprovalCard renders semantic merge confirmation labels for `optimization_review`
    await act(async () => {
      root.render(
        <ApprovalCard
          approval={{
            id: 'apr_opt_review1',
            taskId: 't-evo-cc',
            sessionId: 'ses_opt_review1',
            hostId: 'hst_mac',
            harness: 'codex',
            category: 'optimization_review',
            title: '自优化合入待人工确认 · CC-AGENT (web-pwa-ux)',
            commandText: '沙箱分支：evo/cc-agent-review1',
            filePath: 'apps/web/src/App.tsx',
            status: 'pending',
            decisionNote: null,
            requestedAt: '2026-12-24T08:08:00Z',
            resolvedAt: null,
          }}
          onDecide={vi.fn(async () => {})}
        />,
      );
    });
    expect(container.textContent).toContain('待确认合入');
    expect(container.textContent).toContain('批准合入');
    expect(container.textContent).toContain('驳回丢弃');
    expect(container.textContent).toContain('附说明驳回');
  });

  it('enumerates multi-host subscriptions (including Windows Antigravity) in CC-AGENT 自优化 matching 订阅额度 tab', async () => {
    const hosts: HostItem[] = [
      {
        id: 'hst_mac',
        name: 'MAC-DEV',
        os: 'darwin',
        arch: 'arm64',
        version: '0.4.29',
        online: true,
        lastSeenAt: '2026-12-24T11:30:00Z',
        lastAckSeq: 1,
        metrics: {},
        clis: [
          { kind: 'codex', installed: true, credentialPresent: true },
          { kind: 'claude', installed: true, credentialPresent: true },
          { kind: 'antigravity', installed: true, credentialPresent: true },
          { kind: 'droid', installed: true, credentialPresent: true },
        ],
        cloneRoot: '/Users/gordon/githome',
        revokedAt: null,
        createdAt: '2026-12-20T00:00:00Z',
      },
      {
        id: 'hst_win',
        name: 'DESKTOP-Q6CO5U9',
        os: 'windows',
        arch: 'amd64',
        version: '0.4.29',
        online: true,
        lastSeenAt: '2026-12-24T11:30:00Z',
        lastAckSeq: 1,
        metrics: {},
        clis: [
          { kind: 'codex', installed: true, credentialPresent: true },
          { kind: 'antigravity', installed: true, credentialPresent: true },
          { kind: 'droid', installed: true, credentialPresent: true },
          { kind: 'dsh', installed: true, credentialPresent: true },
        ],
        cloneRoot: 'E:\\githome',
        revokedAt: null,
        createdAt: '2026-12-20T00:00:00Z',
      },
    ];
    const channels: ModelChannelItem[] = [
      {
        id: 'ch_droid_hugo',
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
        models: [{ id: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek V4.1 Flash', efforts: ['high'], defaultEffort: 'high', isDefault: true }],
        slotMapping: {},
        budget: {},
        maxOutputTokens: null,
        sortOrder: 0,
        lastProbedAt: null,
        lastProbeOk: true,
        lastProbeError: null,
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-23T00:00:00Z',
        usageSummary: { period: 'monthly', sessions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, budgetUsedPercent: 28, status: 'normal' },
      },
      {
        id: 'ch_hub',
        slug: 'hub',
        name: 'hub',
        enabled: true,
        wireProtocol: 'openai_responses',
        carrierHarness: 'codex',
        authMode: 'bearer',
        baseUrl: 'https://hub.example.com/v1',
        hasApiKey: true,
        apiKeyMasked: 'sk-***',
        customHeaderKeys: [],
        models: [{ id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['high', 'xhigh'], defaultEffort: 'xhigh', isDefault: true }],
        slotMapping: {},
        budget: {},
        maxOutputTokens: null,
        sortOrder: 1,
        lastProbedAt: null,
        lastProbeOk: true,
        lastProbeError: null,
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-23T00:00:00Z',
        usageSummary: { period: 'monthly', sessions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, budgetUsedPercent: null, status: 'normal' },
      },
    ];
    const catalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_mac',
        harness: 'antigravity',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: '2026-12-24T11:20:00Z',
        updatedAt: '2026-12-24T11:20:00Z',
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true }],
      },
      {
        hostId: 'hst_win',
        harness: 'antigravity',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'high',
        probedAt: '2026-12-24T11:20:00Z',
        updatedAt: '2026-12-24T11:20:00Z',
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
          { id: 'gemini-4-carbon', displayName: 'Gemini Carbon', efforts: ['medium', 'high'], defaultEffort: 'high' },
        ],
      },
    ];

    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totalSessions: 1,
      rateLimitHits: 0,
      byHarness: [],
      daily: [],
    } as never);
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
      generatedAt: '2026-12-24T11:30:00Z',
      summary: {} as never,
      hourly5hTimeline: [],
      daily7dTimeline: [],
      planCatalog: [],
      items: [
        {
          key: 'host:hst_mac::native::antigravity',
          scopeKey: 'host:hst_mac::antigravity',
          harness: 'antigravity',
          channelId: null,
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'Google Antigravity 订阅',
          window5h: { usedPercent: 32, status: 'normal' },
          windowWeekly: { usedPercent: 32, status: 'normal' },
          pools: [{ key: 'gemini-models', label: 'Gemini 模型池', status: 'normal', window5h: { usedPercent: 32 }, windowWeekly: { usedPercent: 32 } }],
        },
        {
          key: 'host:hst_win::native::antigravity',
          scopeKey: 'host:hst_win::antigravity',
          harness: 'antigravity',
          channelId: null,
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          title: 'Google Antigravity 订阅',
          window5h: { usedPercent: 73, status: 'normal' },
          windowWeekly: { usedPercent: 73, status: 'normal' },
          pools: [
            { key: 'gemini-models', label: 'Gemini 模型池', status: 'normal', window5h: { usedPercent: 2.7 }, windowWeekly: { usedPercent: 2.7 } },
            { key: 'claude-gpt-models', label: 'Claude / GPT 模型池', status: 'normal', window5h: { usedPercent: 73.4 }, windowWeekly: { usedPercent: 73.4 } },
          ],
        },
        {
          key: 'channel:ch_droid_hugo',
          scopeKey: 'channel:ch_droid_hugo',
          harness: 'droid',
          channelId: 'ch_droid_hugo',
          hostId: null,
          hostName: null,
          title: 'Factory Droid · Droid 订阅账号 hugo',
          window5h: { usedPercent: 28, status: 'normal' },
          windowWeekly: { usedPercent: 28, status: 'normal' },
          pools: [{ key: 'standard', label: 'Standard 主池', status: 'normal', window5h: { usedPercent: 28 }, windowWeekly: { usedPercent: 28 } }],
        },
      ] as never,
    });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: catalogs });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: channels });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: { id: 'prj_cc_mac', hostId: 'hst_mac', hostName: 'MAC-DEV', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' },
        task: {
          id: 't-evo-mac',
          projectId: 'prj_cc_mac',
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          title: 'CC-AGENT 问题反馈与自进化管家',
          status: 'review',
          harness: 'antigravity',
          channelId: null,
          model: 'gemini-4-neon',
          effort: 'high',
          effectiveHarness: 'antigravity',
          effectiveChannelId: null,
          effectiveModel: 'gemini-4-neon',
          effectiveEffort: 'high',
          pinnedAt: null,
          updatedAt: '2026-12-24T11:30:00Z',
        },
        automation: null,
        nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' },
        learningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc_mac', hostId: 'hst_mac', hostName: 'MAC-DEV', name: 'CC-AGENT', repoPath: '/Users/gordon/githome/CC-AGENT' },
      task: {
        id: 't-evo-mac',
        projectId: 'prj_cc_mac',
        hostId: 'hst_mac',
        hostName: 'MAC-DEV',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'antigravity',
        channelId: null,
        model: 'gemini-4-neon',
        effort: 'high',
        effectiveHarness: 'antigravity',
        effectiveChannelId: null,
        effectiveModel: 'gemini-4-neon',
        effectiveEffort: 'high',
        pinnedAt: null,
        updatedAt: '2026-12-24T11:30:00Z',
      },
      automation: null,
      recentRuns: [],
      nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' },
      auditDimensions: [],
      projectLearningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
      foundationDependency: {
        active: true,
        personaStyleCount: 1,
        expressionDefectCount: 1,
        defectGuardrailCount: 1,
        portableSkillCount: 1,
        totalFoundationCount: 4,
        pendingCcAgentFrictionCount: 0,
      },
      recentSignals: { errorCount: 0, failedTaskCount: 0, userCorrectionCount: 0, boundaryOmissionCount: 0, acceptanceRejectionCount: 0 },
      managedProjects: [
        {
          projectId: 'prj_cc_mac',
          projectName: 'CC-AGENT',
          repoPath: '/Users/gordon/githome/CC-AGENT',
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          hostOnline: true,
          enabled: true,
          disposalPolicy: 'review_card',
          executionMode: 'isolated_worktree',
          verifyCommandsCount: 2,
          lastRunStatus: null,
          lastRunAt: null,
          autoMergedCount: 0,
          reviewReadyCount: 0,
        },
        {
          projectId: 'prj_cc_win',
          projectName: 'cc-agent',
          repoPath: 'E:\\githome\\cc-agent',
          hostId: 'hst_win',
          hostName: 'DESKTOP-Q6CO5U9',
          hostOnline: true,
          enabled: false,
          disposalPolicy: 'review_card',
          executionMode: 'isolated_worktree',
          verifyCommandsCount: 2,
          lastRunStatus: null,
          lastRunAt: null,
          autoMergedCount: 0,
          reviewReadyCount: 0,
        },
      ],
    });

    const updateResSpy = vi.spyOn(learningsApi, 'updateResidentExecutor').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc_win', hostId: 'hst_win', hostName: 'DESKTOP-Q6CO5U9', name: 'cc-agent', repoPath: 'E:\\githome\\cc-agent' },
      task: {
        id: 't-evo-win',
        projectId: 'prj_cc_win',
        hostId: 'hst_win',
        hostName: 'DESKTOP-Q6CO5U9',
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'antigravity',
        channelId: null,
        model: 'gemini-4-neon',
        effort: 'high',
        effectiveHarness: 'antigravity',
        effectiveChannelId: null,
        effectiveModel: 'gemini-4-neon',
        effectiveEffort: 'high',
        pinnedAt: null,
        updatedAt: '2026-12-24T11:31:00Z',
      },
      automation: null,
      nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' },
      learningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          hosts={hosts}
          modelChannels={channels}
          modelCatalogs={catalogs}
          onOpenTask={vi.fn()}
        />,
      );
    });

    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
    });
    const configSubTab2 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    expect(configSubTab2).toBeTruthy();
    await act(async () => {
      configSubTab2.click();
    });

    const execTrigger = container.querySelector(
      'button[aria-label="选择 CC-AGENT 自优化管家执行器"]',
    ) as HTMLButtonElement;
    expect(execTrigger).toBeTruthy();
    await act(async () => {
      execTrigger.click();
    });

    const optTexts = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).map(
      (el) => el.textContent?.trim() || '',
    );
    expect(optTexts.some((t) => t.includes('Google Antigravity') && t.includes('DESKTOP-Q6CO5U9') && t.includes('Gemini 3% / C·G 73%'))).toBe(true);
    expect(optTexts.some((t) => t.includes('Google Antigravity') && t.includes('MAC-DEV'))).toBe(true);
    expect(optTexts.some((t) => t.includes('Droid 订阅账号 hugo') && t.includes('28%'))).toBe(true);
    expect(optTexts.some((t) => t.includes('hub (codex)'))).toBe(true);

    // Selecting Windows DESKTOP-Q6CO5U9 Antigravity passes hostId: 'hst_win'
    const winAgOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('Google Antigravity') && el.textContent?.includes('DESKTOP-Q6CO5U9'),
    ) as HTMLButtonElement;
    expect(winAgOpt).toBeTruthy();
    await act(async () => {
      winAgOpt.click();
    });
    expect(updateResSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'prj_cc_mac',
        hostId: 'hst_win',
        harness: 'antigravity',
        channelId: null,
        model: 'gemini-4-neon',
        effort: 'high',
      }),
    );
  });

  it('renders transparent merged run summary + commit diff viewer, inline sandbox tool approval, and findings backlog actions', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: {
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        rateLimits: 0,
        imageCalls: 0,
      },
      byHarness: [],
      byModel: [],
      byProject: [],
      daily: [],
    } as never);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      foundation: null as never,
      resident: null as never,
    });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({ items: [] } as never);

    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: {
        id: 'prj_cc_win',
        hostId: 'hst_win',
        hostName: 'DESKTOP-Q6CO5U9',
        hostOnline: true,
        name: 'cc-agent',
        repoPath: 'E:\\githome\\cc-agent',
      },
      task: {
        id: 't-evo-win',
        projectId: 'prj_cc_win',
        hostId: 'hst_win',
        hostName: 'DESKTOP-Q6CO5U9',
        hostOnline: true,
        title: 'CC-AGENT 问题反馈与自进化管家',
        status: 'review',
        harness: 'codex',
        channelId: null,
        model: 'gpt-5.4',
        effort: 'high',
        pinnedAt: null,
        updatedAt: '2026-12-25T08:00:00Z',
      },
      automation: {
        id: 'auto_opt',
        name: 'CC-AGENT 定时全局扫描与自我优化',
        cronExpr: '0 */6 * * *',
        timezone: 'UTC',
        enabled: true,
        runCount: 10,
        lastRunAt: '2026-12-25T07:00:00Z',
        lastRunStatus: 'ok',
        lastRunNote: null,
      },
      recentRuns: [],
      nextAuditDimension: {
        index: 1,
        slug: 'web-visible-ui-ux',
        title: '显性界面呈现与交互体验升级',
        focusHint: '',
      },
      auditDimensions: [
        { index: 0, slug: 'cloud-reliability', title: 'Cloud 稳定性', focusHint: '', isNext: false },
        { index: 1, slug: 'web-visible-ui-ux', title: '显性界面呈现与交互体验升级', focusHint: '', isNext: true },
      ],
      projectLearningCounts: { applied: 2, proposed: 0, archived: 0, total: 2 },
      foundationDependency: {
        active: true,
        personaStyleCount: 2,
        expressionDefectCount: 2,
        defectGuardrailCount: 2,
        portableSkillCount: 1,
        totalFoundationCount: 7,
        pendingCcAgentFrictionCount: 0,
      },
      recentSignals: {
        errorCount: 0,
        failedTaskCount: 0,
        userCorrectionCount: 0,
        acceptanceRejectionCount: 0,
      },
      projectConfig: {
        projectId: 'prj_cc_win',
        projectName: 'cc-agent',
        hostId: 'hst_win',
        hostOnline: true,
        enabled: true,
        residentTaskId: 't-evo-win',
        automationId: 'auto_opt',
        cronExpr: '0 */6 * * *',
        executionMode: 'isolated_worktree',
        disposalPolicy: 'auto_merge_low_risk',
        uiDisposalPolicy: 'review_card',
        primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        fallbackExecutors: [],
        autoPoolFallbackEnabled: true,
        verifyCommands: ['pnpm protocol:check', 'pnpm typecheck'],
        invariants: { coChangePairs: [], forbiddenPatterns: [], budget: { maxTouchedFiles: 12, maxNetAdditions: 800 } },
        hotspotSummary: { commitsAnalyzed: 60, topDirectories: [], topFiles: [], synthesizedAt: null },
        failureBlacklistCount: 0,
        rotationCursor: 1,
        lastSynthesizedAt: null,
        updatedAt: '2026-12-25T08:00:00Z',
      },
      optimizationFindings: [
        {
          id: 'pof_ui_1',
          projectId: 'prj_cc_win',
          canonicalRepoKey: 'repo:cc-agent',
          auditDimension: 'web-visible-ui-ux',
          surface: 'ui_ux',
          disposalTrack: 'ui_review_card',
          severity: 'high',
          title: 'Goal 状态栏暂停态缺少重试按钮与原因提示',
          description: '在 GoalHudPanel 增加显性一键恢复按钮',
          evidence: 'GoalHudPanel.tsx',
          filePaths: ['apps/web/src/features/workbench/composer/GoalHudPanel.tsx'],
          status: 'open',
          claimedRunId: null,
          sourceRunId: 'por_disc_1',
          resolvedRunId: null,
          resolvedCommitSha: null,
          attemptCount: 0,
          lastError: null,
          createdAt: '2026-12-25T08:10:00Z',
          updatedAt: '2026-12-25T08:10:00Z',
        },
      ],
      findingsSummary: {
        total: 1,
        open: 1,
        inProgress: 0,
        resolved: 0,
        dismissed: 0,
        openBySurface: { ui_ux: 1, cloud: 0, host: 0, tests: 0, boundary: 0 },
      },
      optimizationRuns: [
        {
          id: 'por_active_1',
          projectId: 'prj_cc_win',
          hostId: 'hst_win',
          candidateTaskId: 't-opt-active1',
          sessionId: 'ses_active_1',
          auditDimension: 'web-visible-ui-ux',
          branchName: 'agent/t-opt-active1',
          worktreePath: 'E:\\githome\\.cc-worktrees\\cc-agent-t-opt-active1',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          usedFallback: false,
          status: 'running',
          disposalPolicy: 'review_card',
          runKind: 'sandbox_repair',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReport: {},
          summary: '隔离沙箱已启动',
          aiSummary: null,
          touchedFiles: [],
          moduleTags: [],
          resolvedFindingIds: [],
          discoveredFindingsCount: 0,
          pendingToolApproval: {
            approvalId: 'apr_live_tool_9',
            title: '允许沙箱执行 vitest',
            commandText: 'pnpm --filter @cc-agent/web exec vitest run',
            category: 'tool_permission',
            taskId: 't-opt-active1',
            createdAt: '2026-12-25T08:15:00Z',
          },
          mergedCommitSha: null,
          createdAt: '2026-12-25T08:14:00Z',
          completedAt: null,
        },
        {
          id: 'por_merged_ui_1',
          projectId: 'prj_cc_win',
          hostId: 'hst_win',
          candidateTaskId: 't-opt-m1',
          sessionId: 'ses_m1',
          auditDimension: 'detail-and-boundary-completeness',
          branchName: 'agent/t-opt-m1',
          worktreePath: null,
          harness: 'antigravity',
          channelId: null,
          model: 'gemini-4-neon',
          usedFallback: false,
          status: 'auto_merged',
          disposalPolicy: 'auto_merge_low_risk',
          runKind: 'sandbox_repair',
          touchedFilesCount: 2,
          additions: 88,
          deletions: 5,
          gateReport: {},
          summary: '四重组合门禁全绿，已自动合入主分支',
          aiSummary: '为 GoalHudPanel 补充了异常暂停恢复操作条与边界样式',
          touchedFiles: [
            'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
            'apps/web/src/features/workbench/composer/GoalHudPanel.test.tsx',
          ],
          moduleTags: ['ui-ux', 'tests'],
          resolvedFindingIds: ['pof_old_1'],
          discoveredFindingsCount: 0,
          pendingToolApproval: null,
          mergedCommitSha: '6cd3c8e50a80',
          createdAt: '2026-12-25T05:20:00Z',
          completedAt: '2026-12-25T05:29:00Z',
        },
      ],
      managedProjects: [],
    });

    const diffSpy = vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue({
      runId: 'por_merged_ui_1',
      projectId: 'prj_cc_win',
      branchName: 'agent/t-opt-m1',
      status: 'auto_merged',
      totalAdditions: 88,
      totalDeletions: 5,
      cleaned: false,
      source: 'commit',
      files: [
        {
          path: 'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
          status: 'modified',
          additions: 88,
          deletions: 5,
          patch: '@@ -1,2 +1,4 @@\n+<button>恢复 Goal</button>',
        },
      ],
    });
    const approveSpy = vi
      .spyOn(approvalsApi, 'decide')
      .mockResolvedValue({ ok: true, status: 'allowed' });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          hosts={[]}
          modelChannels={[]}
          modelCatalogs={[]}
          onOpenTask={vi.fn()}
        />,
      );
    });

    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
    });

    // 1. Backlog section (under 功能树与问题池) shows UI finding & disposal policy badge
    const exploreSubTab3 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    expect(exploreSubTab3).toBeTruthy();
    await act(async () => {
      exploreSubTab3.click();
    });
    const backlogEl = container.querySelector('[data-testid="optimization-findings-backlog"]')!;
    expect(backlogEl).toBeTruthy();
    expect(backlogEl.textContent).toContain('Goal 状态栏暂停态缺少重试按钮与原因提示');
    expect(backlogEl.textContent).toContain('预览确认合入');

    // 2. Active run displays elevated inline sandbox tool approval banner in top Action Inbox and approves via approvalsApi.decide
    const approvalBanner = container.querySelector('[data-testid="sandbox-pending-approval-banner"]')!;
    expect(approvalBanner).toBeTruthy();
    expect(approvalBanner.textContent).toContain('允许沙箱执行 vitest');
    const approveBtn = Array.from(approvalBanner.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批准本次执行'),
    ) as HTMLButtonElement;
    expect(approveBtn).toBeTruthy();
    await act(async () => {
      approveBtn.click();
    });
    expect(approveSpy).toHaveBeenCalledWith('apr_live_tool_9', 'allow_once');

    // 3. Switch back to 运行与流水线 for historical run summary & commit diff viewer
    const overviewSubTab3 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('运行与流水线')) as HTMLButtonElement;
    expect(overviewSubTab3).toBeTruthy();
    await act(async () => {
      overviewSubTab3.click();
    });
    const mergedRow = container.querySelector('[data-testid="opt-run-row-por_merged_ui_1"]')!;
    expect(mergedRow).toBeTruthy();
    expect(mergedRow.textContent).toContain('🎨 界面/交互');
    expect(mergedRow.textContent).toContain('为 GoalHudPanel 补充了异常暂停恢复操作条与边界样式');
    expect(mergedRow.textContent).toContain('消纳问题池 1 项');
    const viewDiffBtn = Array.from(mergedRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看变更 Diff'),
    ) as HTMLButtonElement;
    expect(viewDiffBtn).toBeTruthy();
    await act(async () => {
      viewDiffBtn.click();
    });
    expect(diffSpy).toHaveBeenCalledWith('por_merged_ui_1');
    const diffBox = container.querySelector('[data-testid="opt-run-diff-por_merged_ui_1"]')!;
    expect(diffBox).toBeTruthy();
    expect(diffBox.textContent).toContain('数据源：宿主机已合入 Commit');
    expect(diffBox.textContent).toContain('<button>恢复 Goal</button>');
  });

  it('renders Full-Stack Feature Tree entrypoint, 6-Role Collaboration Stepper, and Per-Role Model Override drawer', async () => {
    const mockFeatureTree = {
      projectId: 'prj_cc_ft',
      summary: {
        sourceKind: 'builtin' as const,
        totalDomains: 2,
        totalNodes: 2,
        coveredNodes: 1,
        unscannedNodes: 1,
        healthyCooldownNodes: 1,
        needsAttentionNodes: 0,
        consolidateArchNodes: 0,
        runningNodes: 0,
        coveragePercent: 50,
        recommendedNextNodeKey: 'hosts.pairing-wss-replay',
        recommendedNextNodeTitle: '宿主机配对、WSS 重连与回放',
        recommendedReason: '未覆盖冷区优先',
      },
      domains: [
        {
          domainKey: 'workspace-interaction',
          domainTitle: '1. 工作台与高频对话交互',
          domainOrder: 1,
          totalNodes: 1,
          coveredNodes: 1,
          healthyCooldownNodes: 1,
          needsAttentionNodes: 0,
          consolidateArchNodes: 0,
          runningNodes: 0,
          openFindingsCount: 0,
          recentErrorSignals: 0,
          nodes: [
            {
              id: 'pfn_1',
              projectId: 'prj_cc_ft',
              nodeKey: 'workspace.sidebar-navigation',
              domainKey: 'workspace-interaction',
              domainTitle: '1. 工作台与高频对话交互',
              domainOrder: 1,
              nodeOrder: 1,
              title: 'V6 三层侧栏、项目树与移动端 5 槽导航',
              description: '桌面三层侧栏与移动端 5 槽底栏可达性',
              sourceKind: 'builtin' as const,
              defaultTrack: 'ui_review_card' as const,
              webPaths: ['apps/web/src/components/layout/'],
              cloudPaths: ['apps/cloud/src/projects/'],
              hostPaths: [],
              testSuites: ['pnpm --filter @cc-agent/web exec vitest run src/components/layout/iconFirstUnified.test.tsx'],
              userScenarios: ['320px/375px 不溢出'],
              healthStatus: 'healthy_cooldown' as const,
              healthScore: 98,
              scanCount: 1,
              repairCount: 0,
              consecPatchCount: 0,
              openFindingsCount: 0,
              recentErrorSignals: 0,
              cooldownUntil: new Date(Date.now() + 12 * 3_600_000).toISOString(),
              inCooldown: true,
              lastScannedAt: new Date().toISOString(),
              lastRunId: 'por_6role_1',
              lastSummary: '主链路健康',
              updatedAt: new Date().toISOString(),
            },
          ],
        },
        {
          domainKey: 'hosts-pty-security',
          domainTitle: '4. 宿主机连接、终端文件与安全边界',
          domainOrder: 4,
          totalNodes: 1,
          coveredNodes: 0,
          healthyCooldownNodes: 0,
          needsAttentionNodes: 0,
          consolidateArchNodes: 0,
          runningNodes: 0,
          openFindingsCount: 0,
          recentErrorSignals: 1,
          nodes: [
            {
              id: 'pfn_2',
              projectId: 'prj_cc_ft',
              nodeKey: 'hosts.pairing-wss-replay',
              domainKey: 'hosts-pty-security',
              domainTitle: '4. 宿主机连接、终端文件与安全边界',
              domainOrder: 4,
              nodeOrder: 1,
              title: '宿主机配对、WSS 重连与回放',
              description: 'WSS 断线重连与 lastAckSeq 单调递增',
              sourceKind: 'builtin' as const,
              defaultTrack: 'auto_fix' as const,
              webPaths: ['apps/web/src/features/settings/'],
              cloudPaths: ['apps/cloud/src/hosts/'],
              hostPaths: ['host/internal/transport/'],
              testSuites: [],
              userScenarios: ['断线重连不丢帧'],
              healthStatus: 'unscanned' as const,
              healthScore: 100,
              scanCount: 0,
              repairCount: 0,
              consecPatchCount: 0,
              openFindingsCount: 0,
              recentErrorSignals: 1,
              cooldownUntil: null,
              inCooldown: false,
              lastScannedAt: null,
              lastRunId: null,
              lastSummary: '',
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      ],
    };

    const sixRoleRun = {
      id: 'por_6role_live_1',
      projectId: 'prj_cc_ft',
      hostId: 'hst_mac_1',
      candidateTaskId: 't-opt-6r',
      sessionId: 'ses_6r_4',
      auditDimension: 'cloud-reliability',
      featureNodeKey: 'hosts.pairing-wss-replay',
      featureNodeTitle: '宿主机配对、WSS 重连与回放',
      pipelineStage: 'reviewing' as const,
      reworkRound: 1,
      baselineSync: { status: 'fast_forwarded' as const, localAhead: 0, remoteAhead: 2, headSha: 'abc1234' },
      changeKind: 'bug_boundary' as const,
      stages: [
        { role: 'scanner' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-5.4', verdict: 'NEEDS_OPTIMIZATION', summary: '发现重放队列无上限' },
        { role: 'architect' as const, status: 'passed' as const, round: 0, harness: 'claude', model: 'claude-opus-4-6', verdict: 'bug_boundary', summary: '在单一入口增加 512 上限' },
        { role: 'implementer' as const, status: 'passed' as const, round: 1, harness: 'codex', model: 'gpt-5.4', verdict: 'TOUCHED_1_FILES', summary: '已按审核意见补齐边界日志' },
        { role: 'reviewer' as const, status: 'running' as const, round: 1, harness: 'claude', model: 'claude-opus-4-6', summary: '盲审第 1 轮返工提交中' },
        { role: 'tester' as const, status: 'pending' as const, round: 0 },
        { role: 'evolver' as const, status: 'pending' as const, round: 0 },
      ],
      branchName: 'agent/t-opt-6r',
      worktreePath: '/tmp/wt/t-opt-6r',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'running',
      disposalPolicy: 'auto_merge_low_risk' as const,
      runKind: 'sandbox_repair' as const,
      touchedFilesCount: 1,
      additions: 14,
      deletions: 2,
      gateReport: {},
      summary: '④ 独立双轴盲审中',
      mergedCommitSha: null,
      createdAt: '2026-12-25T07:00:00.000Z',
      completedAt: null,
    };

    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      disclaimer: '',
      days: 30,
      totals: {
        sessions: 1,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        rateLimits: 0,
        imageCalls: 0,
      },
      byHarness: [],
    });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({
      items: [
        {
          hostId: 'hst_mac_1',
          harness: 'codex',
          installed: true,
          source: 'live_rpc',
          probedAt: '2026-12-25T07:00:00.000Z',
          defaultModel: 'gpt-5.4',
          defaultEffort: 'high',
          models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['high'] }],
          updatedAt: '2026-12-25T07:00:00.000Z',
        },
        {
          hostId: 'hst_mac_1',
          harness: 'claude',
          installed: true,
          source: 'live_rpc',
          probedAt: '2026-12-25T07:00:00.000Z',
          defaultModel: 'claude-opus-4-6',
          defaultEffort: 'high',
          models: [{ id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
          updatedAt: '2026-12-25T07:00:00.000Z',
        },
      ],
    });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({ items: [], resident: { provisioned: false, project: null, task: null, automation: null, nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' }, learningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 } } });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({ items: [], counts: { pending: 0, distilled: 0, skipped: 0, total: 0 } });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc_ft', hostId: 'hst_mac_1', hostName: 'MAC-DEV', hostOnline: true, name: 'CC-AGENT', repoPath: '/repos/CC-AGENT' },
      task: { id: 't-evo-ft', projectId: 'prj_cc_ft', hostId: 'hst_mac_1', hostName: 'MAC-DEV', hostOnline: true, title: 'CC-AGENT 管家', status: 'idle', harness: 'codex', model: 'gpt-5.4', effort: 'high', pinnedAt: null, updatedAt: '2026-12-25T07:00:00.000Z' },
      automation: { id: 'auto_ft', name: 'CC-AGENT 巡检', cronExpr: '0 */6 * * *', timezone: 'Asia/Shanghai', enabled: true, runCount: 1, lastRunAt: null, lastRunStatus: null, lastRunNote: null },
      recentRuns: [],
      nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' },
      auditDimensions: [{ index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '', isNext: true }],
      projectLearningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 },
      foundationDependency: { active: true, personaStyleCount: 1, expressionDefectCount: 1, defectGuardrailCount: 1, portableSkillCount: 1, totalFoundationCount: 4, pendingCcAgentFrictionCount: 0 },
      recentSignals: { errorCount: 0, failedTaskCount: 0, userCorrectionCount: 0, acceptanceRejectionCount: 0 },
      projectConfig: {
        projectId: 'prj_cc_ft',
        projectName: 'CC-AGENT',
        hostId: 'hst_mac_1',
        hostOnline: true,
        enabled: true,
        residentTaskId: 't-evo-ft',
        automationId: 'auto_ft',
        cronExpr: '0 */6 * * *',
        executionMode: 'isolated_worktree',
        disposalPolicy: 'auto_merge_low_risk',
        uiDisposalPolicy: 'review_card',
        pipelineMode: 'multi_agent_6role',
        syncRemoteBeforeRun: true,
        primaryExecutor: { hostId: 'hst_mac_1', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
        fallbackExecutors: [],
        roleExecutors: {
          architect: { hostId: 'hst_mac_1', harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high' },
        },
        autoPoolFallbackEnabled: true,
        verifyCommands: ['pnpm protocol:check'],
        invariants: { coChangePairs: [], forbiddenPatterns: [], budget: { maxTouchedFiles: 12, maxNetAdditions: 800 } },
        hotspotSummary: { commitsAnalyzed: 0, topDirectories: [], topFiles: [], synthesizedAt: null },
        failureBlacklistCount: 0,
        rotationCursor: 0,
        lastSynthesizedAt: null,
        updatedAt: '2026-12-25T07:00:00.000Z',
      },
      featureTree: mockFeatureTree,
      optimizationRuns: [sixRoleRun],
      optimizationFindings: [],
      findingsSummary: { total: 0, open: 0, inProgress: 0, resolved: 0, dismissed: 0, openBySurface: { ui_ux: 0, cloud: 0, host: 0, tests: 0, boundary: 0 } },
      managedProjects: [],
    });

    const syncTreeSpy = vi.spyOn(learningsApi, 'syncProjectFeatureTree').mockResolvedValue({ featureTree: mockFeatureTree });
    const upsertSpy = vi.spyOn(learningsApi, 'upsertProjectOptimizer').mockResolvedValue({
      config: {
        projectId: 'prj_cc_ft',
        projectName: 'CC-AGENT',
        hostId: 'hst_mac_1',
        hostOnline: true,
        enabled: true,
        residentTaskId: 't-evo-ft',
        automationId: 'auto_ft',
        cronExpr: '0 */6 * * *',
        executionMode: 'isolated_worktree',
        disposalPolicy: 'auto_merge_low_risk',
        uiDisposalPolicy: 'review_card',
        pipelineMode: 'multi_agent_6role',
        syncRemoteBeforeRun: true,
        primaryExecutor: null,
        fallbackExecutors: [],
        roleExecutors: {},
        autoPoolFallbackEnabled: true,
        verifyCommands: [],
        invariants: { coChangePairs: [], forbiddenPatterns: [], budget: { maxTouchedFiles: 12, maxNetAdditions: 800 } },
        hotspotSummary: { commitsAnalyzed: 0, topDirectories: [], topFiles: [], synthesizedAt: null },
        failureBlacklistCount: 0,
        rotationCursor: 0,
        lastSynthesizedAt: null,
        updatedAt: '2026-12-25T07:00:00.000Z',
      },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[{ id: 'prj_cc_ft', hostId: 'hst_mac_1', name: 'CC-AGENT', repoPath: '/repos/CC-AGENT', defaultBranch: 'main', safeCommands: [], createdAt: '2026-12-25T00:00:00.000Z' }]}
          hosts={[{ id: 'hst_mac_1', name: 'MAC-DEV', os: 'darwin', arch: 'arm64', version: '0.4.32', capabilities: [], clis: [{ kind: 'codex', installed: true, credentialPresent: true }, { kind: 'claude', installed: true, credentialPresent: true }], cloneRoot: '/repos', online: true, lastSeenAt: '2026-12-25T07:00:00.000Z', lastAckSeq: 1, metrics: {}, revokedAt: null, createdAt: '2026-12-25T00:00:00.000Z' }]}
          modelChannels={[]}
          modelCatalogs={[]}
          onOpenTask={vi.fn()}
        />,
      );
    });

    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
    });

    // 1. 6-Role Collaboration Stepper renders active stage, rework 1/2, baseline badge & clickable role detail
    const sixRoleEl = container.querySelector('[data-testid="optimization-six-role-pipeline"]')!;
    expect(sixRoleEl).toBeTruthy();
    expect(sixRoleEl.textContent).toContain('审测返工 1/2');
    expect(sixRoleEl.textContent).toContain('开跑前已自动快进对齐 origin');
    const archStepBtn = container.querySelector('[data-testid="six-role-step-architect"]') as HTMLButtonElement;
    await act(async () => {
      archStepBtn.click();
    });
    expect(container.querySelector('[data-testid="six-role-stage-detail"]')?.textContent).toContain(
      '在单一入口增加 512 上限',
    );

    // 2. Feature Tree (under 功能树与问题池) renders domains, coverage %, nodes & triggers syncProjectFeatureTree
    const exploreSubTab4 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    expect(exploreSubTab4).toBeTruthy();
    await act(async () => {
      exploreSubTab4.click();
    });
    const treeEl = container.querySelector('[data-testid="optimization-feature-tree"]')!;
    expect(treeEl).toBeTruthy();
    expect(treeEl.textContent).toContain('覆盖率 1/2 (50%)');
    expect(treeEl.textContent).toContain('V6 三层侧栏、项目树与移动端 5 槽导航');
    const syncBtn = Array.from(treeEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('同步功能树'),
    ) as HTMLButtonElement;
    await act(async () => {
      syncBtn.click();
    });
    expect(syncTreeSpy).toHaveBeenCalledWith('prj_cc_ft');

    // 3. Per-Role Model Override drawer (under 策略与模型) shows 1/6 customized and saves roleExecutors via upsertProjectOptimizer
    const configSubTab4 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    expect(configSubTab4).toBeTruthy();
    await act(async () => {
      configSubTab4.click();
    });
    const rolePanel = container.querySelector('[data-testid="optimization-role-executors"]')!;
    expect(rolePanel).toBeTruthy();
    expect(rolePanel.textContent).toContain('已自定义 1/6 角色');
    const expandBtn = Array.from(rolePanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开按角色配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });
    const saveRoleBtn = Array.from(rolePanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存 6 角色模型分配'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveRoleBtn.click();
    });
    expect(upsertSpy).toHaveBeenCalledWith(
      'prj_cc_ft',
      expect.objectContaining({
        roleExecutors: expect.objectContaining({
          architect: expect.objectContaining({ harness: 'claude', model: 'claude-opus-4-6' }),
        }),
      }),
    );

    // 4. Settled gate_failed run with a stale 'running' stage normalizes visually to '✗' (failed) and 'pending' to '–' (skipped)
    const { SixRolePipelinePanel } = await import('../automations/FeatureTreePipelinePanels');
    await act(async () => {
      root.render(
        <SixRolePipelinePanel
          run={{
            id: 'por_stale_settled',
            projectId: 'prj_cc_ft',
            hostId: 'hst_mac_1',
            candidateTaskId: 't-opt-stale',
            sessionId: 'ses_stale',
            auditDimension: 'web-visible-ui-ux',
            featureNodeKey: 'workspace.streaming-timeline-cards',
            featureNodeTitle: '流式对话时间线、有界分页、审批卡与问答交互卡',
            pipelineStage: 'settled',
            reworkRound: 1,
            stages: [
              { role: 'scanner', status: 'passed', round: 0, model: 'gemini-4-carbon', harness: 'antigravity', verdict: 'NEEDS_OPTIMIZATION' },
              { role: 'architect', status: 'passed', round: 0, model: 'gemini-4-carbon', harness: 'antigravity', verdict: 'ui_ux' },
              { role: 'implementer', status: 'running', round: 1, model: 'codex-gpt', harness: 'codex', verdict: 'TOUCHED_10_FILES' },
              { role: 'reviewer', status: 'passed', round: 0, model: 'gemini-4-carbon', harness: 'antigravity', verdict: 'PASS' },
              { role: 'tester', status: 'rework', round: 0, model: 'gemini-4-carbon', harness: 'antigravity', verdict: 'REWORK' },
              { role: 'evolver', status: 'pending', round: 0 },
            ],
            branchName: 'agent/t-opt-stale',
            worktreePath: '/tmp/wt',
            harness: 'antigravity',
            channelId: null,
            model: 'gemini-4-carbon',
            usedFallback: false,
            status: 'gate_failed',
            disposalPolicy: 'review_card',
            touchedFilesCount: 10,
            additions: 100,
            deletions: 10,
            summary: '超时回收',
            gateReport: {},
            mergedCommitSha: null,
            createdAt: '2026-12-25T08:06:05.000Z',
            completedAt: '2026-12-25T08:51:34.000Z',
          }}
        />,
      );
    });
    const implStep = container.querySelector('[data-testid="six-role-step-implementer"]')!;
    const evolverStep = container.querySelector('[data-testid="six-role-step-evolver"]')!;
    expect(implStep.textContent).toContain('✗ ③ 修复');
    expect(implStep.textContent).not.toContain('● ③ 修复');
    expect(evolverStep.textContent).toContain('– ⑥ 反馈');

    // 5. 3-Level Feature Tree (L1 -> L2 -> L3 Atomic Slices) + Batched 7-State Zero-Stub Micro-Spec Deck + Active Run Card
    const { FeatureTreePanel } = await import('../automations/FeatureTreePipelinePanels');
    const onRunNodeSpy = vi.fn().mockResolvedValue(undefined);
    const sampleSpec1 = {
      cardId: 'S-1.3.1',
      batchId: 'workspace.streaming-timeline-cards',
      sliceNodeKey: 'workspace.streaming-timeline-cards.seq-pagination-workspan',
      title: '流式 seq 排序、有界尾部分页零跳动与 WorkSpan 折叠边界',
      surfaceKind: 'fullstack_ui' as const,
      scenarios: ['长会话尾部加载零跳动'],
      nonGoals: ['不改动云端 ApprovalService RPC 回滚逻辑（S-1.3.2）'],
      thresholdsAndErrors: ['seq 乱序幂等去重'],
      sevenStateMatrix: {
        empty: '空对话态',
        loading: '分页加载态',
        ready: '稳态阅读',
        streaming: '流式保序',
        offlineQueued: '离线保留历史',
        errorRecoverable: '加载失败重试',
        guardedDisabled: '默认折叠视图不吞已决卡',
      },
      zeroStubControls: ['加载更早消息接通真实分页 API'],
      siblingInvariants: ['S-1.3.2: RPC 确认后落库'],
      tier1VerifyCommands: ['pnpm --filter @cc-agent/web exec vitest run src/features/workbench/ConversationTimeline.test.ts'],
      source: 'builtin' as const,
      verifiedAt: '2026-12-25T10:00:00.000Z',
    };
    const sampleSpec2 = {
      ...sampleSpec1,
      cardId: 'S-1.3.2',
      sliceNodeKey: 'workspace.streaming-timeline-cards.approval-rpc-receipts',
      title: 'ApprovalCard 宿主机 RPC 确认落库、断连回滚与四层诚实回执',
      verifiedAt: null,
    };
    const childSlice1 = {
      id: 'pfn_l3_1',
      projectId: 'prj_cc_ft',
      nodeKey: sampleSpec1.sliceNodeKey,
      parentNodeKey: 'workspace.streaming-timeline-cards',
      depth: 3 as const,
      domainKey: 'workspace-interaction',
      domainTitle: '1. 工作台与高频对话交互',
      domainOrder: 1,
      nodeOrder: 1,
      title: sampleSpec1.title,
      description: 'L3 切片 1',
      sourceKind: 'builtin' as const,
      defaultTrack: 'ui_review_card' as const,
      webPaths: ['apps/web/src/features/workbench/ConversationTimeline.tsx'],
      cloudPaths: [],
      hostPaths: [],
      testSuites: sampleSpec1.tier1VerifyCommands,
      userScenarios: sampleSpec1.scenarios,
      microSpec: sampleSpec1,
      healthStatus: 'healthy_cooldown' as const,
      healthScore: 95,
      scanCount: 1,
      repairCount: 0,
      consecPatchCount: 0,
      openFindingsCount: 0,
      recentErrorSignals: 0,
      cooldownUntil: '2026-12-26T10:00:00.000Z',
      inCooldown: true,
      lastScannedAt: '2026-12-25T10:00:00.000Z',
      lastRunId: 'por_1',
      lastSummary: '健康冷却',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };
    const childSlice2 = {
      ...childSlice1,
      id: 'pfn_l3_2',
      nodeKey: sampleSpec2.sliceNodeKey,
      nodeOrder: 2,
      title: sampleSpec2.title,
      microSpec: sampleSpec2,
      healthStatus: 'unscanned' as const,
      scanCount: 0,
      inCooldown: false,
      cooldownUntil: null,
      lastSummary: '',
    };
    await act(async () => {
      root.render(
        <FeatureTreePanel
          featureTree={{
            projectId: 'prj_cc_ft',
            summary: {
              sourceKind: 'builtin',
              totalDomains: 1,
              totalModules: 1,
              totalNodes: 2,
              coveredNodes: 1,
              unscannedNodes: 1,
              healthyCooldownNodes: 1,
              needsAttentionNodes: 0,
              consolidateArchNodes: 0,
              runningNodes: 0,
              totalMicroSpecs: 2,
              verifiedMicroSpecs: 1,
              coveragePercent: 50,
              recommendedNextNodeKey: childSlice2.nodeKey,
              recommendedNextNodeTitle: childSlice2.title,
              recommendedReason: '未覆盖冷区优先',
            },
            domains: [
              {
                domainKey: 'workspace-interaction',
                domainTitle: '1. 工作台与高频对话交互',
                domainOrder: 1,
                totalModules: 1,
                totalNodes: 2,
                coveredNodes: 1,
                healthyCooldownNodes: 1,
                needsAttentionNodes: 0,
                consolidateArchNodes: 0,
                runningNodes: 0,
                openFindingsCount: 0,
                recentErrorSignals: 0,
                totalMicroSpecs: 2,
                verifiedMicroSpecs: 1,
                nodes: [
                  {
                    ...childSlice1,
                    id: 'pfn_l2_1',
                    nodeKey: 'workspace.streaming-timeline-cards',
                    parentNodeKey: null,
                    depth: 2,
                    title: '流式对话时间线、有界分页、审批卡与问答交互卡',
                    microSpec: null,
                    children: [childSlice1, childSlice2],
                    microSpecBatch: [sampleSpec1, sampleSpec2],
                    totalLeaves: 2,
                    coveredLeaves: 1,
                    verifiedSpecCount: 1,
                    healthStatus: 'needs_attention',
                    inCooldown: false,
                  },
                ],
              },
            ],
          }}
          busyKey={null}
          hasActiveRun={false}
          onRunNextAuto={vi.fn().mockResolvedValue(undefined)}
          onRunDomain={vi.fn().mockResolvedValue(undefined)}
          onRunNode={onRunNodeSpy}
          onSyncTree={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });
    expect(container.textContent).toContain('全栈三级功能树与整批微规格卡入口（1 大域 · 1 模块 · 2 原子切片）');
    expect(container.textContent).toContain('七态微规格卡 1/2 已验');

    // Expand Batch Micro-Spec Deck on L2 Module and click "执行此规格卡" for S-1.3.2
    const toggleBatchBtn = container.querySelector(
      '[data-testid="toggle-micro-spec-batch-workspace.streaming-timeline-cards"]',
    ) as HTMLButtonElement;
    expect(toggleBatchBtn).toBeTruthy();
    await act(async () => {
      toggleBatchBtn.click();
    });
    const batchDeck = container.querySelector(
      '[data-testid="micro-spec-batch-workspace.streaming-timeline-cards"]',
    )!;
    expect(batchDeck.textContent).toContain('S-1.3.1');
    expect(batchDeck.textContent).toContain('S-1.3.2');
    expect(batchDeck.textContent).toContain('Empty 空态');
    expect(batchDeck.textContent).toContain('Zero-Stub 控件契约');

    const runSpecBtn = container.querySelector(
      `[data-testid="run-micro-spec-${childSlice2.nodeKey}"]`,
    ) as HTMLButtonElement;
    expect(runSpecBtn).toBeTruthy();
    await act(async () => {
      runSpecBtn.click();
    });
    expect(onRunNodeSpy).toHaveBeenCalledWith(expect.objectContaining({ nodeKey: childSlice2.nodeKey }));

    // Expand L3 Sub-Slices rail and click "扫描优化此切片"
    const toggleSlicesBtn = container.querySelector(
      '[data-testid="toggle-sub-slices-workspace.streaming-timeline-cards"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggleSlicesBtn.click();
    });
    const runSliceBtn = container.querySelector(
      `[data-testid="run-feature-slice-${childSlice1.nodeKey}"]`,
    ) as HTMLButtonElement;
    expect(runSliceBtn).toBeTruthy();
    await act(async () => {
      runSliceBtn.click();
    });
    expect(onRunNodeSpy).toHaveBeenCalledWith(expect.objectContaining({ nodeKey: childSlice1.nodeKey }));
  });

  it('expands findings backlog beyond 12 items, arms ConfirmArm + inline rejection on history review_ready runs and archive, and recovers revision tree from load errors', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, rateLimits: 0, imageCalls: 0 },
      byHarness: [],
      byModel: [],
      byProject: [],
      daily: [],
    } as never);
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({ items: [] } as never);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'lrn_proj_rev_1',
          scope: 'project',
          category: 'project_rule',
          projectId: 'prj_cc_win',
          hostId: 'hst_win',
          sourceTaskId: 't-evo-win',
          sourceSessionId: null,
          kind: 'rule',
          status: 'applied',
          slug: 'pwa-narrow-guard',
          title: '窄屏日期选择器防溢出规范',
          targetPath: '.agents/rules/mobile-safari-and-theme-craft.md',
          problemSummary: '320px 下双日期框水平溢出',
          rootCause: '固定 min-width 未随窄屏收缩',
          fixSummary: '窄屏切换 flex 自适应并换行',
          contentMarkdown: '- Guard 320px date inputs.',
          currentRevisionId: 'rev_2',
          appliedAt: '2026-12-25T08:00:00Z',
          createdAt: '2026-12-25T08:00:00Z',
          updatedAt: '2026-12-25T08:00:00Z',
        },
      ],
      foundation: null as never,
      resident: null as never,
    });

    const manyFindings = Array.from({ length: 15 }, (_, idx) => ({
      id: `pof_batch_${idx + 1}`,
      projectId: 'prj_cc_win',
      canonicalRepoKey: 'repo:cc-agent',
      auditDimension: 'web-visible-ui-ux',
      surface: 'ui_ux' as const,
      disposalTrack: 'ui_review_card' as const,
      severity: 'medium' as const,
      title: `待优化界面体验项 #${idx + 1}`,
      description: `详细描述 #${idx + 1}`,
      evidence: `Component${idx + 1}.tsx`,
      filePaths: [`apps/web/src/Component${idx + 1}.tsx`],
      status: 'open' as const,
      claimedRunId: null,
      sourceRunId: 'por_disc_batch',
      resolvedRunId: null,
      resolvedCommitSha: null,
      attemptCount: 0,
      lastError: null,
      createdAt: '2026-12-25T08:10:00Z',
      updatedAt: '2026-12-25T08:10:00Z',
    }));

    const baseRun = {
      id: 'por_hist_rev_1',
      projectId: 'prj_cc_win',
      hostId: 'hst_win',
      candidateTaskId: 't-opt-hist1',
      sessionId: 'ses_hist_1',
      auditDimension: 'web-visible-ui-ux',
      branchName: 'agent/t-opt-hist1',
      worktreePath: 'E:\\githome\\.cc-worktrees\\cc-agent-t-opt-hist1',
      harness: 'codex' as const,
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'review_ready' as const,
      disposalPolicy: 'review_card' as const,
      runKind: 'sandbox_repair' as const,
      touchedFilesCount: 1,
      additions: 18,
      deletions: 4,
      gateReport: {},
      summary: '门禁通过待确认',
      mergedCommitSha: null,
      createdAt: '2026-12-25T08:20:00Z',
      completedAt: '2026-12-25T08:25:00Z',
    };

    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: true,
      project: { id: 'prj_cc_win', hostId: 'hst_win', hostName: 'DESKTOP-Q6CO5U9', hostOnline: true, name: 'cc-agent', repoPath: 'E:\\githome\\cc-agent' },
      task: null,
      automation: null,
      recentRuns: [],
      nextAuditDimension: { index: 0, slug: 'web-visible-ui-ux', title: '显性界面升级', focusHint: '' },
      auditDimensions: [],
      projectLearningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
      foundationDependency: { active: true, personaStyleCount: 1, expressionDefectCount: 1, defectGuardrailCount: 1, portableSkillCount: 1, totalFoundationCount: 4, pendingCcAgentFrictionCount: 0 },
      recentSignals: { errorCount: 0, failedTaskCount: 0, userCorrectionCount: 0, acceptanceRejectionCount: 0 },
      optimizationFindings: manyFindings,
      findingsSummary: { total: 15, open: 15, inProgress: 0, resolved: 0, dismissed: 0, openBySurface: { ui_ux: 15, cloud: 0, host: 0, tests: 0, boundary: 0 } },
      optimizationRuns: [baseRun],
      managedProjects: [],
    });

    const disposeSpy = vi.spyOn(learningsApi, 'disposeOptimizationRun').mockResolvedValue({
      run: { ...baseRun, status: 'discarded', worktreePath: null, summary: '已驳回' },
    });
    const archiveSpy = vi.spyOn(learningsApi, 'archive').mockResolvedValue({ ok: true } as never);
    const listRevSpy = vi
      .spyOn(learningsApi, 'listRevisions')
      .mockRejectedValueOnce(new Error('网络抖动拉取版本树超时'))
      .mockResolvedValueOnce({
        items: [
          { id: 'rev_2', learningId: 'lrn_proj_rev_1', versionNo: 2, mutationKind: 'merge', title: '窄屏日期选择器防溢出规范 v2', contentMarkdown: '- v2', createdAt: '2026-12-25T08:05:00Z' },
          { id: 'rev_1', learningId: 'lrn_proj_rev_1', versionNo: 1, mutationKind: 'create', title: '窄屏日期选择器防溢出规范 v1', contentMarkdown: '- v1', createdAt: '2026-12-25T08:00:00Z' },
        ] as never,
      });

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={vi.fn()} />);
    });

    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
    });

    // 1. Findings backlog (under 功能树与问题池) shows first 12 items + 展开全部 (15) toggle, expanding to all 15 and collapsing cleanly
    const exploreSubTab5 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    expect(exploreSubTab5).toBeTruthy();
    await act(async () => {
      exploreSubTab5.click();
    });
    const backlogEl = container.querySelector('[data-testid="optimization-findings-backlog"]')!;
    expect(backlogEl.querySelectorAll('[data-testid^="opt-finding-"]')).toHaveLength(12);
    expect(backlogEl.textContent).toContain('当前显示前 12 条（共 15 条匹配问题）');
    expect(backlogEl.querySelector('[data-testid="opt-finding-pof_batch_15"]')).toBeNull();

    const expandFindingsBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开全部 (15)'),
    )!;
    expect(expandFindingsBtn).toBeTruthy();
    await act(async () => {
      expandFindingsBtn.click();
    });
    expect(backlogEl.querySelectorAll('[data-testid^="opt-finding-"]')).toHaveLength(15);
    expect(backlogEl.querySelector('[data-testid="opt-finding-pof_batch_15"]')).toBeTruthy();

    const collapseFindingsBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('收起问题列表'),
    )!;
    await act(async () => {
      collapseFindingsBtn.click();
    });
    expect(backlogEl.querySelectorAll('[data-testid^="opt-finding-"]')).toHaveLength(12);

    // 2. History run row (under 运行与流水线) review_ready requires two-step ConfirmArm on 丢弃沙箱 (Escape disarms) AND supports inline 附说明驳回
    const overviewSubTab5 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('运行与流水线')) as HTMLButtonElement;
    expect(overviewSubTab5).toBeTruthy();
    await act(async () => {
      overviewSubTab5.click();
    });
    const histRow = container.querySelector('[data-testid="opt-run-row-por_hist_rev_1"]')!;
    expect(histRow).toBeTruthy();
    const discardBtn = Array.from(histRow.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '丢弃沙箱',
    )!;
    await act(async () => {
      discardBtn.click();
    });
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(discardBtn.textContent).toContain('确认丢弃？');

    // Escape disarms ConfirmArm without firing discard
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(discardBtn.textContent).toBe('丢弃沙箱');

    // Inline rejection note inside history row: guards IME 229 Enter, collapses on Escape, and submits note
    const histRejectToggle = Array.from(histRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('附说明驳回'),
    )!;
    expect(histRejectToggle).toBeTruthy();
    await act(async () => {
      histRejectToggle.click();
    });
    let histRejectInput = histRow.querySelector<HTMLInputElement>('input[aria-label="驳回沙箱运行原因"]')!;
    expect(histRejectInput).toBeTruthy();
    await act(async () => {
      setNativeValue(histRejectInput, '320px 间距仍需微调');
    });
    // IME 229 Enter must NOT submit
    await act(async () => {
      histRejectInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(disposeSpy).not.toHaveBeenCalled();
    // Escape collapses the inline input while preserving draft text
    await act(async () => {
      histRejectInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(histRow.querySelector('input[aria-label="驳回沙箱运行原因"]')).toBeNull();

    // Re-open and submit rejection note
    await act(async () => {
      histRejectToggle.click();
    });
    histRejectInput = histRow.querySelector<HTMLInputElement>('input[aria-label="驳回沙箱运行原因"]')!;
    expect(histRejectInput.value).toBe('320px 间距仍需微调');
    const histSubmitRejectBtn = Array.from(histRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交驳回并丢弃'),
    )!;
    await act(async () => {
      histSubmitRejectBtn.click();
    });
    expect(disposeSpy).toHaveBeenCalledWith('por_hist_rev_1', 'discard', '320px 间距仍需微调');

    // 3. Learning archive (under 规范与技能) requires two-step ConfirmArm
    const learningsSubTab5 = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('规范与技能')) as HTMLButtonElement;
    expect(learningsSubTab5).toBeTruthy();
    await act(async () => {
      learningsSubTab5.click();
    });
    const archiveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '归档 窄屏日期选择器防溢出规范',
    )!;
    expect(archiveBtn).toBeTruthy();
    await act(async () => {
      archiveBtn.click();
    });
    expect(archiveSpy).not.toHaveBeenCalled();
    expect(archiveBtn.textContent).toContain('确认归档？');

    // 4. Revision lineage <details> surfaces real error + 重试加载 button on failure instead of faking initial version
    const revSummary = Array.from(container.querySelectorAll('summary')).find((s) =>
      s.textContent?.includes('版本谱系与一键回滚'),
    )!;
    const revDetails = revSummary.closest('details')!;
    await act(async () => {
      revDetails.open = true;
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listRevSpy).toHaveBeenCalledTimes(1);
    expect(revDetails.textContent).not.toContain('当前为初始版本');
    expect(revDetails.textContent).toContain('网络抖动拉取版本树超时');

    const retryRevBtn = Array.from(revDetails.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试加载'),
    )!;
    expect(retryRevBtn).toBeTruthy();
    await act(async () => {
      retryRevBtn.click();
    });
    expect(listRevSpy).toHaveBeenCalledTimes(2);
    expect(revDetails.textContent).toContain('v2 · merge');
    expect(revDetails.textContent).toContain('回滚至此版');

    // Complete second click of ConfirmArm archive
    const armedArchiveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '确认归档 窄屏日期选择器防溢出规范',
    )!;
    await act(async () => {
      armedArchiveBtn.click();
    });
    expect(archiveSpy).toHaveBeenCalledWith('lrn_proj_rev_1');
  });

  it('RoleExecutorsOverridePanel resolves host:<id>::builtin:<harness> and channel:<id> subscription models without falling back to gpt-6.2-sol (待拉取)', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onSyncModels = vi.fn();

    const subOptions = [
      {
        value: 'host:hst_win::builtin:codex',
        label: 'OpenAI Codex · DESKTOP-Q6CO5U9 (已用 69%)',
        group: '本机原生订阅 · DESKTOP-Q6CO5U9 (Win)',
      },
      {
        value: 'host:hst_win::builtin:antigravity',
        label: 'Google Antigravity · DESKTOP-Q6CO5U9 (Gemini 19% / C·G 0%)',
        group: '本机原生订阅 · DESKTOP-Q6CO5U9 (Win)',
      },
      {
        value: 'channel:mch_droid',
        label: 'Factory Droid · Droid 订阅账号 qq (已用 12%)',
        group: '跨主机共享订阅渠道',
      },
    ];

    const effectiveCatalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'hst_win',
        harness: 'codex',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gpt-5.4',
        defaultEffort: 'xhigh',
        models: [
          {
            id: 'gpt-5.4',
            displayName: 'GPT-5.4',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            isDefault: true,
          },
          {
            id: 'gpt-5.3-codex',
            displayName: 'GPT-5.3 Codex',
            efforts: ['medium', 'high', 'xhigh'],
            defaultEffort: 'high',
          },
        ],
        probedAt: '2026-12-25T16:00:00Z',
        updatedAt: '2026-12-25T16:00:00Z',
      },
      {
        hostId: 'hst_win',
        harness: 'antigravity',
        installed: true,
        source: 'live_rpc',
        defaultModel: 'gemini-4-carbon',
        defaultEffort: 'high',
        models: [
          {
            id: 'gemini-4-carbon',
            displayName: 'Gemini 4 Carbon',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
            isDefault: true,
          },
          {
            id: 'claude-opus-4-6-thinking',
            displayName: 'Claude Opus 4.6 (Thinking)',
            efforts: ['medium', 'high', 'max'],
            defaultEffort: 'high',
          },
        ],
        probedAt: '2026-12-25T16:00:00Z',
        updatedAt: '2026-12-25T16:00:00Z',
      },
    ];

    const droidChannel: ModelChannelItem = {
      id: 'mch_droid',
      slug: 'droid-qq',
      name: 'Droid 订阅账号 qq',
      carrierHarness: 'droid',
      wireProtocol: 'factory_subscription',
      enabled: true,
      baseUrl: 'https://api.factory.ai',
      authMode: 'bearer',
      hasApiKey: true,
      apiKeyMasked: 'fk-***',
      customHeaderKeys: [],
      models: [
        {
          id: 'deepseek-v4.1-flash-1017',
          displayName: 'DeepSeek V4.1 Flash 1017',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
          isDefault: true,
        },
        {
          id: 'deepseek-v4.1-flash-1214',
          displayName: 'DeepSeek V4.1 Flash 1214',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
      slotMapping: {},
      budget: {},
      maxOutputTokens: null,
      sortOrder: 0,
      lastProbedAt: '2026-12-25T16:00:00Z',
      lastProbeOk: true,
      lastProbeError: null,
      createdAt: '2026-12-25T16:00:00Z',
      updatedAt: '2026-12-25T16:00:00Z',
      usageSummary: {
        period: 'monthly',
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        budgetUsedPercent: 12,
        status: 'normal',
      },
    };
    const channelById = new Map<string, ModelChannelItem>([[droidChannel.id, droidChannel]]);

    await act(async () => {
      root.render(
        <RoleExecutorsOverridePanel
          roleExecutors={{
            // Simulate legacy corrupted slot saved by old parseExecKey — must self-heal immediately!
            reviewer: {
              hostId: 'hst_win',
              harness: ':builtin:antigravity' as unknown as 'antigravity',
              channelId: null,
              model: 'gpt-6.2-sol',
              effort: 'xhigh',
            },
          }}
          subOptions={subOptions}
          effectiveCatalogs={effectiveCatalogs}
          channelById={channelById}
          defaultHostId="hst_win"
          busy={false}
          onSyncModels={onSyncModels}
          onSave={onSave}
        />,
      );
    });

    const expandBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开按角色配置'),
    ) as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      expandBtn.click();
    });

    // Verify sync models action button is exposed when expanded
    const syncBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('同步订阅模型'),
    ) as HTMLButtonElement;
    expect(syncBtn).toBeTruthy();
    await act(async () => {
      syncBtn.click();
    });
    expect(onSyncModels).toHaveBeenCalledTimes(1);

    // Self-healed reviewer slot must display real Antigravity model (never gpt-6.2-sol 待拉取)
    const reviewerModelTrigger = container.querySelector(
      'button[aria-label="选择 ④ 审核 模型"]',
    ) as HTMLButtonElement;
    expect(reviewerModelTrigger).toBeTruthy();
    expect(reviewerModelTrigger.textContent).toContain('Gemini 4 Carbon');
    expect(reviewerModelTrigger.textContent).not.toContain('待拉取');
    expect(reviewerModelTrigger.textContent).not.toContain('gpt-6.2-sol');

    // Select Google Antigravity · DESKTOP-Q6CO5U9 on ② 方案 (architect)
    const architectExecTrigger = container.querySelector(
      'button[aria-label="选择 ② 方案 执行器"]',
    ) as HTMLButtonElement;
    await act(async () => {
      architectExecTrigger.click();
    });
    const agOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('Google Antigravity · DESKTOP-Q6CO5U9'),
    ) as HTMLButtonElement;
    expect(agOpt).toBeTruthy();
    await act(async () => {
      agOpt.click();
    });

    const architectModelTrigger = container.querySelector(
      'button[aria-label="选择 ② 方案 模型"]',
    ) as HTMLButtonElement;
    expect(architectModelTrigger).toBeTruthy();
    expect(architectModelTrigger.textContent).toContain('Gemini 4 Carbon');
    expect(architectModelTrigger.textContent).not.toContain('待拉取');
    await act(async () => {
      architectModelTrigger.click();
    });
    const agModelLabels = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).map(
      (el) => el.textContent || '',
    );
    expect(agModelLabels.some((t) => t.includes('Gemini 4 Carbon'))).toBe(true);
    expect(agModelLabels.some((t) => t.includes('Claude Opus 4.6'))).toBe(true);
    expect(agModelLabels.some((t) => t.includes('待拉取'))).toBe(false);
    // Pick Claude Opus 4.6 on architect
    const opusOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('Claude Opus 4.6'),
    ) as HTMLButtonElement;
    await act(async () => {
      opusOpt.click();
    });

    // Select OpenAI Codex · DESKTOP-Q6CO5U9 on ① 扫描 (scanner)
    const scannerExecTrigger = container.querySelector(
      'button[aria-label="选择 ① 扫描 执行器"]',
    ) as HTMLButtonElement;
    await act(async () => {
      scannerExecTrigger.click();
    });
    const codexOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('OpenAI Codex · DESKTOP-Q6CO5U9'),
    ) as HTMLButtonElement;
    expect(codexOpt).toBeTruthy();
    await act(async () => {
      codexOpt.click();
    });
    const scannerModelTrigger = container.querySelector(
      'button[aria-label="选择 ① 扫描 模型"]',
    ) as HTMLButtonElement;
    expect(scannerModelTrigger.textContent).toContain('GPT-5.4');
    expect(scannerModelTrigger.textContent).not.toContain('待拉取');

    // Select channel:mch_droid on ③ 修复 (implementer)
    const implExecTrigger = container.querySelector(
      'button[aria-label="选择 ③ 修复 执行器"]',
    ) as HTMLButtonElement;
    await act(async () => {
      implExecTrigger.click();
    });
    const droidOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('Factory Droid · Droid 订阅账号 qq'),
    ) as HTMLButtonElement;
    expect(droidOpt).toBeTruthy();
    await act(async () => {
      droidOpt.click();
    });
    const implModelTrigger = container.querySelector(
      'button[aria-label="选择 ③ 修复 模型"]',
    ) as HTMLButtonElement;
    expect(implModelTrigger.textContent).toContain('DeepSeek V4.1 Flash 1017');
    expect(implModelTrigger.textContent).not.toContain('待拉取');

    // Save and verify clean canonical payloads
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存 6 角色模型分配'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]![0];
    expect(saved.scanner).toMatchObject({
      hostId: 'hst_win',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
    });
    expect(saved.architect).toMatchObject({
      hostId: 'hst_win',
      harness: 'antigravity',
      channelId: null,
      model: 'claude-opus-4-6-thinking',
    });
    expect(saved.implementer).toMatchObject({
      hostId: null,
      harness: 'droid',
      channelId: 'mch_droid',
      model: 'deepseek-v4.1-flash-1017',
    });
    expect(saved.reviewer).toMatchObject({
      hostId: 'hst_win',
      harness: 'antigravity',
      channelId: null,
      model: 'gemini-4-carbon',
    });
  });

  it('S-1: surfaces proposed L5 proposals filter, declarativeCheck badge, and honest offline apply receipt', async () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      summary: {
        range: '7d',
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCachedInputTokens: 0,
        totalReasoningTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        sessionCount: 0,
      },
      byHarness: [],
      byModel: [],
      byProject: [],
      byHost: [],
      daily: [],
    } as never);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [
        {
          id: 'lrn_prop_1',
          scope: 'global',
          category: 'defect_guardrail',
          projectId: null,
          hostId: null,
          sourceTaskId: null,
          sourceSessionId: null,
          kind: 'rule',
          status: 'proposed',
          slug: 'l5-proposed-guard',
          title: 'L5 待审护栏提案',
          targetPath: '.agents/rules/l5-proposed-guard.md',
          problemSummary: '自动洗炼产出待确认',
          rootCause: '需人工审查后再写入宿主机',
          fixSummary: '人工点击全局生效后再落盘',
          contentMarkdown: '# Guard\n- Test',
          confidence: 88,
          hitCount: 1,
          evidence: [],
          declarativeCheck: { kind: 'forbidden_regex', pathPrefix: 'apps/cloud/src/', regex: 'node:fs', reason: '禁直读' },
          appliedAt: null,
          createdAt: '2026-12-26T02:00:00Z',
          updatedAt: '2026-12-26T02:00:00Z',
        },
        {
          id: 'lrn_app_1',
          scope: 'global',
          category: 'persona_style',
          projectId: null,
          hostId: null,
          sourceTaskId: null,
          sourceSessionId: null,
          kind: 'rule',
          status: 'applied',
          slug: 'existing-style',
          title: '已生效个人风格',
          targetPath: '.agents/rules/existing-style.md',
          problemSummary: '',
          rootCause: '',
          fixSummary: '保持简洁',
          contentMarkdown: '# Style',
          confidence: 95,
          hitCount: 3,
          evidence: [],
          declarativeCheck: null,
          appliedAt: '2026-12-25T00:00:00Z',
          createdAt: '2026-12-25T00:00:00Z',
          updatedAt: '2026-12-25T00:00:00Z',
        },
      ],
      foundation: {
        config: {
          hostId: 'hst_mac',
          hostName: 'MAC-DEV',
          hostOnline: false,
          harness: 'codex',
          channelId: null,
          channelName: null,
          model: 'gpt-5.4',
          effort: 'high',
          autoRefineEnabled: true,
          autoInjectProjects: true,
          lastRefinedAt: null,
          lastRefineStatus: null,
          lastRefineNote: null,
          updatedAt: '2026-12-26T02:00:00Z',
        },
        globalCounts: { personaStyle: 1, expressionDefect: 0, defectGuardrail: 1, portableSkill: 0, total: 2 },
        episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
        aiRefinement: { running: false, sessionId: null, pendingHighSignalCount: 0, lastRunAt: null, lastStatus: null, lastExecutor: null },
        autoInjectedProjectCount: 1,
      },
      resident: {
        provisioned: false,
        project: null,
        task: null,
        automation: null,
        nextAuditDimension: { index: 0, slug: 'cloud-reliability', title: 'Cloud', focusHint: '' },
        learningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 },
        globalCounts: { personaStyle: 1, defectGuardrail: 1, portableSkill: 0, total: 2 },
        episodeCounts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
      },
    } as never);
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue({
      provisioned: false,
      project: null,
      task: null,
      automation: null,
      recentRuns: [],
      signals: null,
      latestResidentTurn: null,
      allProjectsSummary: [],
    } as never);
    const applySpy = vi.spyOn(learningsApi, 'apply').mockResolvedValue({
      item: {
        id: 'lrn_prop_1',
        scope: 'global',
        category: 'defect_guardrail',
        projectId: null,
        hostId: null,
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'applied',
        slug: 'l5-proposed-guard',
        title: 'L5 待审护栏提案',
        targetPath: '.agents/rules/l5-proposed-guard.md',
        problemSummary: '',
        rootCause: '',
        fixSummary: '',
        contentMarkdown: '# Guard',
        confidence: 88,
        hitCount: 1,
        evidence: [],
        appliedAt: '2026-12-26T02:05:00Z',
        createdAt: '2026-12-26T02:00:00Z',
        updatedAt: '2026-12-26T02:05:00Z',
      },
      sync: { writtenToHost: false, syncedFiles: [], skillsRefreshed: false, note: 'Host offline' },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          onOpenTask={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const evoTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('自进化记忆'),
    ) as HTMLButtonElement;
    expect(evoTab).toBeTruthy();
    await act(async () => {
      evoTab.click();
      await Promise.resolve();
    });

    // Pending approval banner + executable gate badge visible
    expect(container.textContent).toContain('待审批 (1)');
    expect(container.textContent).toContain('有 1 条 L5 自进化提案等待人工审批');
    expect(container.textContent).toContain('可执行门禁');

    // Filter strictly to proposed items
    const pendingBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('待审批 (1)'),
    ) as HTMLButtonElement;
    await act(async () => {
      pendingBtn.click();
    });
    expect(container.textContent).toContain('L5 待审护栏提案');
    expect(container.textContent).not.toContain('已生效个人风格');

    // Click 全局生效 with offline host -> honest degraded receipt
    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '全局生效',
    ) as HTMLButtonElement;
    await act(async () => {
      applyBtn.click();
      await Promise.resolve();
    });
    expect(applySpy).toHaveBeenCalledWith('lrn_prop_1');
    expect(container.textContent).toContain('当前宿主机离线');
  });

  const mockOptimizerBaseApis = () => {
    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: { sessions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, rateLimits: 0, imageCalls: 0 },
      byHarness: [],
      byModel: [],
      byProject: [],
      daily: [],
    } as never);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      foundation: null as never,
      resident: null as never,
    });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({ items: [] } as never);
  };

  const makeOptimizerFinding = (
    id: string,
    projectId: string,
    title: string,
    status: 'open' | 'in_progress' | 'resolved' | 'dismissed' = 'open',
  ) => ({
    id,
    projectId,
    canonicalRepoKey: `repo:${projectId}`,
    auditDimension: 'web-visible-ui-ux',
    surface: 'ui_ux' as const,
    disposalTrack: 'ui_review_card' as const,
    severity: 'high' as const,
    title,
    description: title,
    evidence: 'KanbanBoardPage.tsx',
    filePaths: ['apps/web/src/features/board/KanbanBoardPage.tsx'],
    status,
    claimedRunId: null,
    sourceRunId: 'por_disc_w2',
    resolvedRunId: null,
    resolvedCommitSha: null,
    attemptCount: 0,
    lastError: null,
    createdAt: '2026-12-25T08:10:00Z',
    updatedAt: '2026-12-25T08:10:00Z',
  });

  const makeOptimizerStatus = (
    projectId: string,
    projectName: string,
    findings: Array<ReturnType<typeof makeOptimizerFinding>>,
    runs: Array<Record<string, unknown>> = [],
    summaryOverride?: Record<string, unknown>,
  ) => ({
    provisioned: true,
    project: {
      id: projectId,
      hostId: 'hst_w2',
      hostName: 'WIN-W2',
      hostOnline: true,
      name: projectName,
      repoPath: `E:\\githome\\${projectName}`,
    },
    task: {
      id: `t-evo-${projectId}`,
      projectId,
      hostId: 'hst_w2',
      hostName: 'WIN-W2',
      hostOnline: true,
      title: 'CC-AGENT 问题反馈与自进化管家',
      status: 'review',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      pinnedAt: null,
      updatedAt: '2026-12-25T08:00:00Z',
    },
    automation: null,
    recentRuns: [],
    nextAuditDimension: { index: 0, slug: 'web-visible-ui-ux', title: '显性界面', focusHint: '' },
    auditDimensions: [],
    projectLearningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 },
    foundationDependency: {
      active: true,
      personaStyleCount: 0,
      expressionDefectCount: 0,
      defectGuardrailCount: 0,
      portableSkillCount: 0,
      totalFoundationCount: 0,
      pendingCcAgentFrictionCount: 0,
    },
    recentSignals: {
      errorCount: 0,
      failedTaskCount: 0,
      userCorrectionCount: 0,
      boundaryOmissionCount: 0,
      acceptanceRejectionCount: 0,
    },
    projectConfig: {
      projectId,
      projectName,
      hostId: 'hst_w2',
      hostOnline: true,
      enabled: true,
      residentTaskId: `t-evo-${projectId}`,
      automationId: null,
      cronExpr: '0 */6 * * *',
      executionMode: 'isolated_worktree',
      disposalPolicy: 'auto_merge_low_risk',
      uiDisposalPolicy: 'review_card',
      pipelineMode: 'multi_agent_6role',
      syncRemoteBeforeRun: true,
      primaryExecutor: { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
      fallbackExecutors: [],
      roleExecutors: {},
      autoPoolFallbackEnabled: true,
      verifyCommands: ['pnpm typecheck'],
      invariants: { coChangePairs: [], forbiddenPatterns: [], budget: { maxTouchedFiles: 12, maxNetAdditions: 800 } },
      hotspotSummary: { commitsAnalyzed: 0, topDirectories: [], topFiles: [], synthesizedAt: null },
      failureBlacklistCount: 0,
      rotationCursor: 0,
      lastSynthesizedAt: null,
      updatedAt: '2026-12-25T08:00:00Z',
    },
    featureTree: {
      projectId,
      summary: {
        sourceKind: 'builtin',
        totalDomains: 0,
        totalModules: 0,
        totalNodes: 0,
        coveredNodes: 0,
        unscannedNodes: 0,
        healthyCooldownNodes: 0,
        needsAttentionNodes: 0,
        consolidateArchNodes: 0,
        runningNodes: 0,
        coveragePercent: 0,
      },
      domains: [],
    },
    optimizationFindings: findings,
    findingsSummary:
      summaryOverride ?? {
        total: findings.length,
        open: findings.filter((f) => f.status === 'open').length,
        inProgress: findings.filter((f) => f.status === 'in_progress').length,
        resolved: findings.filter((f) => f.status === 'resolved').length,
        dismissed: findings.filter((f) => f.status === 'dismissed').length,
        openBySurface: { ui_ux: 0, cloud: 0, host: 0, tests: 0, boundary: 0 },
      },
    optimizationRuns: runs,
    managedProjects: [
      {
        projectId: 'prj_a_w2',
        projectName: '项目A',
        repoPath: 'E:\\githome\\project-a',
        hostId: 'hst_w2',
        hostName: 'WIN-W2',
        hostOnline: true,
        enabled: true,
        disposalPolicy: 'auto_merge_low_risk',
        executionMode: 'isolated_worktree',
        verifyCommandsCount: 1,
        lastRunStatus: null,
        lastRunAt: null,
        autoMergedCount: 0,
        reviewReadyCount: 0,
      },
      {
        projectId: 'prj_b_w2',
        projectName: '项目B',
        repoPath: 'E:\\githome\\project-b',
        hostId: 'hst_w2',
        hostName: 'WIN-W2',
        hostOnline: true,
        enabled: true,
        disposalPolicy: 'auto_merge_low_risk',
        executionMode: 'isolated_worktree',
        verifyCommandsCount: 1,
        lastRunStatus: null,
        lastRunAt: null,
        autoMergedCount: 0,
        reviewReadyCount: 0,
      },
    ],
  });

  it('locks old project approval/finding cards on switch, ignores late A responses, and offers project-bound retry when B fails', async () => {
    mockOptimizerBaseApis();
    const findingA = makeOptimizerFinding('pof_a_switch', 'prj_a_w2', 'A 项目旧问题卡');
    const findingB = makeOptimizerFinding('pof_b_switch', 'prj_b_w2', 'B 项目新问题卡');
    const runA = {
      id: 'por_a_review',
      projectId: 'prj_a_w2',
      hostId: 'hst_w2',
      candidateTaskId: 't-opt-a',
      sessionId: 'ses_a',
      auditDimension: 'web-visible-ui-ux',
      branchName: 'agent/t-opt-a',
      worktreePath: 'E:\\githome\\.cc-worktrees\\cc-agent-t-opt-a',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'review_ready',
      disposalPolicy: 'review_card',
      runKind: 'sandbox_repair',
      touchedFilesCount: 1,
      additions: 2,
      deletions: 1,
      gateReport: {},
      summary: 'A 待确认',
      mergedCommitSha: null,
      createdAt: '2026-12-25T08:20:00Z',
      completedAt: '2026-12-25T08:25:00Z',
    };
    const statusA = makeOptimizerStatus('prj_a_w2', '项目A', [findingA], [runA]);
    const statusB = makeOptimizerStatus('prj_b_w2', '项目B', [findingB], []);
    const statusBFailure = {
      ...statusB,
      projectConfig: null,
      featureTree: null,
      findingsSummary: null,
      optimizationFindings: [],
      optimizationRuns: [],
    };
    let bAttempts = 0;
    let holdARefresh = false;
    let releaseDelayedA: ((v: unknown) => void) | null = null;
    vi.spyOn(learningsApi, 'getSelfOptimization').mockImplementation(((pid?: string | null) => {
      if (!pid || pid === 'prj_a_w2') {
        if (holdARefresh) {
          return new Promise((resolve) => {
            releaseDelayedA = resolve;
          });
        }
        return Promise.resolve(statusA);
      }
      if (pid === 'prj_b_w2') {
        bAttempts += 1;
        if (bAttempts === 1) return Promise.resolve(statusBFailure);
        return Promise.resolve(statusB);
      }
      return Promise.resolve(statusA);
    }) as never);

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={vi.fn()} />);
      await Promise.resolve();
    });
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
    });
    const exploreTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('功能树与问题池'),
    ) as HTMLButtonElement;
    expect(exploreTab).toBeTruthy();
    await act(async () => {
      exploreTab.click();
    });
    expect(container.textContent).toContain('A 项目旧问题卡');

    // Start a refresh for A that resolves late, then immediately switch to B.
    holdARefresh = true;
    const refreshBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新数据'),
    ) as HTMLButtonElement;
    await act(async () => {
      refreshBtn.click();
    });

    const projectSelect = container.querySelector(
      'button[aria-label="选择自优化目标项目"]',
    ) as HTMLButtonElement;
    expect(projectSelect).toBeTruthy();
    await act(async () => {
      projectSelect.click();
    });
    const optB = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('项目B'),
    ) as HTMLButtonElement;
    expect(optB).toBeTruthy();
    await act(async () => {
      optB.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // B failed (service degraded empty payload): old A cards are locked/hidden and retry CTA appears.
    expect(container.textContent).not.toContain('A 项目旧问题卡');
    expect(container.textContent).not.toContain('A 待确认');
    expect(container.textContent).toContain('项目自优化数据加载失败');
    const retryOptBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试加载自优化数据'),
    ) as HTMLButtonElement;
    expect(retryOptBtn).toBeTruthy();

    // Late A refresh response must not overwrite the failed B state.
    await act(async () => {
      releaseDelayedA?.(statusA);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('A 项目旧问题卡');
    expect(container.textContent).toContain('项目自优化数据加载失败');

    await act(async () => {
      retryOptBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('B 项目新问题卡');
    expect(container.textContent).not.toContain('A 项目旧问题卡');
  });

  it('uses server-side finding filters + load more, and reports actual claimed IDs/run identity', async () => {
    mockOptimizerBaseApis();
    const open1 = makeOptimizerFinding('pof_open_1', 'prj_b_w2', '待修问题一');
    const open2 = makeOptimizerFinding('pof_open_2', 'prj_b_w2', '待修问题二');
    const dismissed1 = makeOptimizerFinding('pof_dismissed_1', 'prj_b_w2', '已忽略问题一', 'dismissed');
    const status = makeOptimizerStatus('prj_b_w2', '项目B', [open1], [], {
      total: 3,
      open: 2,
      inProgress: 0,
      resolved: 0,
      dismissed: 1,
      openBySurface: { ui_ux: 2, cloud: 0, host: 0, tests: 0, boundary: 0 },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(status as never);
    const listFindingsSpy = vi
      .spyOn(learningsApi, 'listProjectFindings')
      .mockImplementation(((_pid: string, params?: { status?: string }) => {
        if (params?.status === 'dismissed') {
          return Promise.resolve({ items: [dismissed1], summary: status.findingsSummary });
        }
        return Promise.resolve({
          items: [open1, open2],
          summary: status.findingsSummary,
          total: 2,
          hasMore: false,
        });
      }) as never);
    const triggerRunSpy = vi
      .spyOn(learningsApi, 'triggerProjectOptimizationRun')
      .mockResolvedValue({
        run: {
          id: 'por_actual_claim',
          projectId: 'prj_b_w2',
          branchName: 'agent/t-opt-actual',
          status: 'running',
          disposalPolicy: 'review_card',
          harness: 'codex',
          model: 'gpt-5.4',
          gateReport: { claimedFindingIds: ['pof_open_1'] },
        },
      } as never);
    const updateFindingSpy = vi
      .spyOn(learningsApi, 'updateOptimizationFinding')
      .mockResolvedValue({ finding: { ...dismissed1, status: 'open' } });

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={vi.fn()} />);
      await Promise.resolve();
    });
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
      await Promise.resolve();
    });
    const exploreTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('功能树与问题池'),
    ) as HTMLButtonElement;
    expect(exploreTab).toBeTruthy();
    await act(async () => {
      exploreTab.click();
      await Promise.resolve();
    });

    // Snapshot shows 1 loaded open item while summary says 2 open -> continue-load entry fetches page 2.
    const backlogEl = container.querySelector('[data-testid="optimization-findings-backlog"]')!;
    expect(container.textContent).toContain('继续加载（已加载 1 / 共 2 条）');
    const loadMoreBtn = container.querySelector(
      '[data-testid="findings-load-more"]',
    ) as HTMLButtonElement;
    await act(async () => {
      loadMoreBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listFindingsSpy).toHaveBeenCalledWith(
      'prj_b_w2',
      expect.objectContaining({ status: 'open', offset: 1 }),
    );
    expect(backlogEl.textContent).toContain('待修问题二');

    // Dismissed filter is queried server-side (not truncated from local 80-item window) and offers reopen.
    const dismissedFilterBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已忽略 (1)'),
    ) as HTMLButtonElement;
    await act(async () => {
      dismissedFilterBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listFindingsSpy).toHaveBeenCalledWith(
      'prj_b_w2',
      expect.objectContaining({ status: 'dismissed' }),
    );
    expect(backlogEl.textContent).toContain('已忽略问题一');
    const reopenBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新打开'),
    ) as HTMLButtonElement;
    await act(async () => {
      reopenBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateFindingSpy).toHaveBeenCalledWith('pof_dismissed_1', 'open');

    // Switch back to open filter and verify single-finding sandbox repair requests the lead finding
    // and receipts use server-claimed ID + run identity rather than request count.
    const openFilterBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('待修复 (2)'),
    ) as HTMLButtonElement;
    await act(async () => {
      openFilterBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const nextRepairBtn = Array.from(backlogEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即沙箱修复'),
    ) as HTMLButtonElement;
    expect(nextRepairBtn).toBeTruthy();
    await act(async () => {
      nextRepairBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(triggerRunSpy).toHaveBeenCalledWith(
      'prj_b_w2',
      expect.objectContaining({ findingIds: ['pof_open_1'] }),
    );
    expect(container.textContent).toContain('pof_open_1');
    expect(container.textContent).toContain('por_actual_claim');
    expect(container.textContent).toContain('agent/t-opt-actual');
  });

  it('does not cache transient offline Commit Diff results and supports in-place + reopen retry', async () => {
    mockOptimizerBaseApis();
    const offlineRun = {
      id: 'por_hist_offline_w2',
      projectId: 'prj_b_w2',
      hostId: 'hst_w2',
      candidateTaskId: 't-opt-old',
      sessionId: 'ses_old',
      auditDimension: 'cloud-reliability',
      branchName: 'agent/t-opt-old',
      worktreePath: null,
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'auto_merged',
      disposalPolicy: 'auto_merge_low_risk',
      runKind: 'sandbox_repair',
      touchedFilesCount: 1,
      additions: 5,
      deletions: 1,
      gateReport: {},
      summary: '历史合入记录',
      mergedCommitSha: 'abcdef123456',
      createdAt: '2026-12-25T08:00:00Z',
      completedAt: '2026-12-25T08:05:00Z',
    };
    const status = makeOptimizerStatus('prj_b_w2', '项目B', [], [offlineRun]);
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(status as never);
    let diffCalls = 0;
    const diffSpy = vi
      .spyOn(learningsApi, 'getOptimizationRunDiff')
      .mockImplementation((() => {
        diffCalls += 1;
        if (diffCalls <= 2) {
          return Promise.resolve({
            runId: 'por_hist_offline_w2',
            projectId: 'prj_b_w2',
            branchName: 'agent/t-opt-old',
            status: 'auto_merged',
            totalAdditions: 5,
            totalDeletions: 1,
            cleaned: true,
            offlineHost: true,
            files: [],
          });
        }
        return Promise.resolve({
          runId: 'por_hist_offline_w2',
          projectId: 'prj_b_w2',
          branchName: 'agent/t-opt-old',
          status: 'auto_merged',
          totalAdditions: 5,
          totalDeletions: 1,
          cleaned: false,
          source: 'commit' as const,
          files: [
            {
              path: 'apps/web/src/features/board/KanbanBoardPage.tsx',
              additions: 5,
              deletions: 1,
              patch: '@@ -1 +1,2 @@\n+host back online commit diff',
            },
          ],
        });
      }) as never);

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={vi.fn()} />);
      await Promise.resolve();
    });
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
      await Promise.resolve();
    });
    // Hide the bulky history row's diff behind the run row in the backlog/history section.
    const row = container.querySelector('[data-testid="opt-run-row-por_hist_offline_w2"]')!;
    expect(row).toBeTruthy();
    const viewDiffBtn = Array.from(row.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看变更 Diff'),
    ) as HTMLButtonElement;
    await act(async () => {
      viewDiffBtn.click();
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('宿主机当前离线');
    const retryDiffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试加载 Diff'),
    ) as HTMLButtonElement;
    expect(retryDiffBtn).toBeTruthy();
    // In-place forced retry bypasses the offline cache (second call still offline in this mock).
    await act(async () => {
      retryDiffBtn.click();
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(2);

    // Collapsing and reopening must refetch (offline response was not kept as a durable cache).
    const collapseBtn = Array.from(row.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('收起变更 Diff'),
    ) as HTMLButtonElement;
    await act(async () => {
      collapseBtn.click();
    });
    const reopenDiffBtn = Array.from(row.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看变更 Diff'),
    ) as HTMLButtonElement;
    await act(async () => {
      reopenDiffBtn.click();
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('host back online commit diff');
  });

  it('reports honest error receipts for skipped_busy/failed self-optimization triggers and recovers on retry', async () => {
    mockOptimizerBaseApis();
    const status = makeOptimizerStatus('prj_s_w2', '项目S', [], []);
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(status as never);
    const triggerScanSpy = vi
      .spyOn(learningsApi, 'triggerScan')
      .mockResolvedValueOnce({
        ok: true,
        runId: 'arun_busy',
        status: 'skipped_busy',
        taskId: null,
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        runId: 'arun_failed',
        status: 'failed',
        taskId: null,
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        runId: 'arun_ok',
        status: 'woken',
        taskId: 't-evo-prj_s_w2',
        optimizationRunId: 'por_retry_ok',
        runStatus: 'running',
        disposalPolicy: 'review_card',
        claimedFindingIds: ['pof_retry_ok'],
      } as never);

    await act(async () => {
      root.render(<AutomationsUsagePage projects={[]} onOpenTask={vi.fn()} />);
      await Promise.resolve();
    });
    const selfOptTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('CC-AGENT 自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      selfOptTab.click();
      await Promise.resolve();
    });
    const clickGlobalScanMenuItem = async () => {
      const splitCaret = container.querySelector(
        'button[aria-label="展开更多巡检模式"]',
      ) as HTMLButtonElement;
      expect(splitCaret).toBeTruthy();
      await act(async () => {
        splitCaret.click();
      });
      const scanBtn = Array.from(container.querySelectorAll('button[role="menuitem"]')).find((b) =>
        b.textContent?.includes('立即全局扫描优化'),
      ) as HTMLButtonElement;
      expect(scanBtn).toBeTruthy();
      expect(scanBtn.disabled).toBe(false);
      await act(async () => {
        scanBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // skipped_busy must surface an explicit error receipt, never a false success notice.
    await clickGlobalScanMenuItem();
    expect(triggerScanSpy).toHaveBeenNthCalledWith(1, 'prj_s_w2');
    expect(container.textContent).toContain('重新发起自优化未执行（状态：运行中已跳过），请稍后重试');
    expect(container.textContent).not.toContain('已触发 CC-AGENT');

    // failed status must surface a failure receipt instead of silent completion.
    await clickGlobalScanMenuItem();
    expect(triggerScanSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('重新发起自优化失败，请检查常驻管家状态后重试');

    // Recovery: a later accepted run reports the real claimed IDs and run identity.
    await clickGlobalScanMenuItem();
    expect(triggerScanSpy).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('por_retry_ok');
    expect(container.textContent).toContain('pof_retry_ok');
    expect(container.textContent).not.toContain('重新发起自优化失败');
    expect(container.textContent).not.toContain('重新发起自优化未执行');
  });
});
