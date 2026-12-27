// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationsUsagePage } from './AutomationsUsagePage';
import { StudioSelect } from '../../components/ui/primitives';
import {
  approvalsApi,
  automationsApi,
  learningsApi,
  modelChannelsApi,
  modelsApi,
  usageApi,
  type CcAgentSelfOptimizationStatus,
  type HostItem,
  type LearningItem,
  type ProjectItem,
} from '../../lib/api';

function setInputValue(input: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeBaseSelfOpt(
  overrides: Partial<CcAgentSelfOptimizationStatus> = {},
): CcAgentSelfOptimizationStatus {
  return {
    provisioned: true,
    project: {
      id: 'proj_cc',
      hostId: 'host_mac',
      hostName: 'MacBook-Pro',
      hostOnline: true,
      name: 'CC-AGENT',
      repoPath: '/repos/CC-AGENT',
    },
    task: {
      id: 't-evo-1',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      hostName: 'MacBook-Pro',
      hostOnline: true,
      title: 'CC-AGENT 问题反馈与自优化管家',
      status: 'idle',
      harness: 'codex',
      channelId: null,
      channelName: null,
      model: 'gpt-5.4',
      effort: 'high',
      effectiveHarness: 'codex',
      effectiveChannelId: null,
      effectiveModel: 'gpt-5.4',
      effectiveEffort: 'high',
      hasStagedSwitch: false,
      pinnedAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T08:00:00Z',
    },
    automation: {
      id: 'auto_opt_1',
      name: 'CC-AGENT 6 维巡检',
      cronExpr: '0 */6 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      runCount: 5,
      lastRunAt: '2026-12-26T06:00:00Z',
      lastRunStatus: 'woken',
      lastRunNote: 'ok',
    },
    rotationChain: {
      fallbackExecutors: [],
      autoPoolFallbackEnabled: true,
      slots: [],
      effectiveNext: null,
    },
    recentRuns: [],
    nextAuditDimension: {
      index: 0,
      slug: 'ui-ux',
      title: '显性界面交互',
      focusHint: 'UI',
    },
    auditDimensions: [
      { index: 0, slug: 'ui-ux', title: '显性界面交互', focusHint: 'UI', isNext: true },
    ],
    projectLearningCounts: { applied: 1, proposed: 1, archived: 0, total: 2 },
    foundationDependency: {
      active: true,
      personaStyleCount: 2,
      expressionDefectCount: 2,
      defectGuardrailCount: 1,
      portableSkillCount: 1,
      totalFoundationCount: 6,
      pendingCcAgentFrictionCount: 1,
    },
    recentSignals: {
      errorCount: 1,
      failedTaskCount: 0,
      userCorrectionCount: 1,
      boundaryOmissionCount: 1,
      acceptanceRejectionCount: 0,
    },
    projectConfig: {
      projectId: 'proj_cc',
      projectName: 'CC-AGENT',
      hostId: 'host_mac',
      hostOnline: true,
      enabled: true,
      residentTaskId: 't-evo-1',
      automationId: 'auto_opt_1',
      cronExpr: '0 */6 * * *',
      executionMode: 'isolated_worktree',
      disposalPolicy: 'review_card',
      uiDisposalPolicy: 'review_card',
      pipelineMode: 'multi_agent_6role',
      syncRemoteBeforeRun: true,
      primaryExecutor: {
        hostId: 'host_mac',
        harness: 'codex',
        channelId: null,
        model: 'gpt-5.4',
        effort: 'high',
      },
      fallbackExecutors: [],
      roleExecutors: {},
      autoPoolFallbackEnabled: true,
      verifyCommands: ['pnpm lint:invariants'],
      invariants: { coChangePairs: [], forbiddenPatterns: [], budget: { maxTouchedFiles: 5, maxNetAdditions: 400 } },
      hotspotSummary: { commitsAnalyzed: 10, topDirectories: [], topFiles: [], synthesizedAt: null },
      failureBlacklistCount: 0,
      rotationCursor: 0,
      lastSynthesizedAt: null,
      updatedAt: '2026-12-26T08:00:00Z',
    },
    featureTree: null,
    optimizationRuns: [],
    optimizationFindings: [],
    findingsSummary: {
      total: 0,
      open: 0,
      inProgress: 0,
      resolved: 0,
      dismissed: 0,
      openBySurface: { ui_ux: 0, cloud: 0, host: 0, tests: 0, boundary: 0 },
    },
    managedProjects: [
      {
        projectId: 'proj_cc',
        projectName: 'CC-AGENT',
        repoPath: '/repos/CC-AGENT',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro',
        hostOnline: true,
        enabled: true,
        disposalPolicy: 'review_card',
        executionMode: 'isolated_worktree',
        verifyCommandsCount: 1,
        lastRunStatus: null,
        lastRunAt: null,
        autoMergedCount: 1,
        reviewReadyCount: 0,
      },
      {
        projectId: 'proj_pay',
        projectName: 'payments-service',
        repoPath: '/repos/payments-service',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro',
        hostOnline: true,
        enabled: true,
        disposalPolicy: 'review_card',
        executionMode: 'isolated_worktree',
        verifyCommandsCount: 1,
        lastRunStatus: null,
        lastRunAt: null,
        autoMergedCount: 0,
        reviewReadyCount: 0,
      },
    ],
    ...overrides,
  };
}

describe('SelfOptimizeWorkspace interaction chains & 6-dimension boundary guards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [], recentRuns: [] });
    vi.spyOn(usageApi, 'summary').mockResolvedValue({
      days: 30,
      totals: { totalTokens: 0, actualCostUsd: 0, equivalentCostUsd: 0, sessionsCount: 0 },
      byHarness: [],
      byProject: [],
      daily: [],
    } as never);
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({ items: [] } as never);
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
    vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
      items: [],
      counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('hides duplicate 订阅额度/用量统计 tabs when embeddedInSecondaryModal and resets scrollTop on tab switch', async () => {
    const so = makeBaseSelfOpt();
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: so.projectLearningCounts,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);

    // Wrap in a simulated .v3-secondary-modal-body scroll container
    const scrollShell = document.createElement('div');
    scrollShell.className = 'v3-secondary-modal-body';
    container.appendChild(scrollShell);
    act(() => root.unmount());
    root = createRoot(scrollShell);

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          embeddedInSecondaryModal
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const tabLabels = Array.from(scrollShell.querySelectorAll('.cc-auto-section-tabs button[role="tab"]')).map(
      (b) => b.textContent?.trim() || '',
    );
    expect(tabLabels.some((t) => t.includes('定时任务'))).toBe(true);
    expect(tabLabels.some((t) => t.includes('自进化记忆'))).toBe(true);
    expect(tabLabels.some((t) => t.includes('CC-AGENT 自优化'))).toBe(true);
    expect(tabLabels.some((t) => t === '订阅额度')).toBe(false);
    expect(tabLabels.some((t) => t === '用量统计')).toBe(false);

    // Switching sub-views resets scrollTop to 0
    scrollShell.scrollTop = 650;
    const configSubTab = Array.from(
      scrollShell.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    await act(async () => {
      configSubTab.click();
    });
    expect(scrollShell.scrollTop).toBe(0);
  });

  it('captures Escape on reject note box even when focus is blurred, guards IME 229 Enter on feedback, and blocks offline merges', async () => {
    const feedbackSpy = vi.spyOn(learningsApi, 'sendFeedback').mockResolvedValue({
      delivery: 'queued',
      taskId: 't-evo-1',
    } as never);
    const disposeSpy = vi.spyOn(learningsApi, 'disposeOptimizationRun').mockResolvedValue({} as never);
    vi.spyOn(approvalsApi, 'decide').mockResolvedValue({ ok: true } as never);

    const so = makeBaseSelfOpt({
      project: {
        id: 'proj_cc',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro',
        hostOnline: false,
        name: 'CC-AGENT',
        repoPath: '/repos/CC-AGENT',
      },
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        hostOnline: false,
      },
      optimizationRuns: [
        {
          id: 'run_rev_offline',
          projectId: 'proj_cc',
          hostId: 'host_mac',
          candidateTaskId: 't-sb-1',
          sessionId: 's-sb-1',
          auditDimension: 'ui-ux',
          branchName: 'cc-opt/test-offline',
          worktreePath: '/tmp/wt',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          usedFallback: false,
          status: 'review_ready',
          disposalPolicy: 'review_card',
          touchedFilesCount: 1,
          additions: 10,
          deletions: 2,
          gateReport: {
            gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
            gate2Invariants: { passed: true, violations: [] },
            gate3Budget: { passed: true },
            gate4Verifiers: { passed: true, results: [] },
          },
          summary: '待合入测试提案',
          mergedCommitSha: null,
          createdAt: '2026-12-26T08:00:00Z',
          completedAt: '2026-12-26T08:05:00Z',
        },
      ],
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: so.projectLearningCounts,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);

    const dirtySpy = vi.fn();
    const modalEscapeSpy = vi.fn();
    const onBubbleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        modalEscapeSpy();
      }
    };
    window.addEventListener('keydown', onBubbleEscape);

    try {
      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[]}
            hosts={[{ id: 'host_mac', name: 'MacBook-Pro', os: 'darwin', arch: 'arm64', version: '0.4.35', online: false, lastSeenAt: null, revokedAt: null } as HostItem]}
            initialTab="self_optimize"
            onDirtyChange={dirtySpy}
            onOpenTask={vi.fn()}
          />,
        );
      });

      // 1. Offline banner visible and merge button disabled with explicit data-tip
      expect(container.querySelector('[data-testid="self-opt-offline-banner"]')).toBeTruthy();
      const mergeBtn = Array.from(
        container.querySelectorAll('[data-testid="optimization-review-queue"] button'),
      ).find((b) => b.textContent?.includes('批准并合入主分支')) as HTMLButtonElement;
      expect(mergeBtn).toBeTruthy();
      expect(mergeBtn.disabled).toBe(true);
      expect(mergeBtn.getAttribute('data-tip')).toContain('离线');

      // 2. Open inline reject box, enter draft text, move focus to submit button, press Escape -> closes ONLY reject box, NOT modal!
      const rejectToggle = Array.from(
        container.querySelectorAll('[data-testid="optimization-review-queue"] button'),
      ).find((b) => b.textContent?.includes('附说明驳回')) as HTMLButtonElement;
      await act(async () => {
        rejectToggle.click();
      });
      const rejectBox = container.querySelector('[data-testid="opt-reject-box-run_rev_offline"]')!;
      expect(rejectBox.getAttribute('data-escape-trap')).toBe('true');

      const rejectInput = container.querySelector<HTMLInputElement>('input[aria-label="驳回优化提案原因"]')!;
      await act(async () => {
        setInputValue(rejectInput, '未保存的驳回说明');
      });
      expect(dirtySpy).toHaveBeenLastCalledWith(true);

      const submitRejectBtn = Array.from(rejectBox.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提交驳回并丢弃'),
      ) as HTMLButtonElement;
      submitRejectBtn.focus();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-testid="opt-reject-box-run_rev_offline"]')).toBeNull();
      expect(modalEscapeSpy).not.toHaveBeenCalled();

      // 3. Quick feedback input blocks IME 229 Enter with preventDefault() and does NOT submit
      const fbInput = container.querySelector<HTMLInputElement>('input[aria-label="快速反馈 CC-AGENT 使用问题"]')!;
      await act(async () => {
        setInputValue(fbInput, '拼音候选');
      });
      const imeEnterEv = new KeyboardEvent('keydown', {
        key: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        fbInput.dispatchEvent(imeEnterEv);
      });
      expect(imeEnterEv.defaultPrevented).toBe(true);
      expect(feedbackSpy).not.toHaveBeenCalled();
      expect(disposeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onBubbleEscape);
    }
  });

  it('requires two-step ConfirmArm for Gate 2 violation merges, routes third-party project models via upsertProjectOptimizer, and guards dirty role overrides', async () => {
    const disposeSpy = vi.spyOn(learningsApi, 'disposeOptimizationRun').mockResolvedValue({} as never);
    const upsertSpy = vi.spyOn(learningsApi, 'upsertProjectOptimizer').mockResolvedValue({
      config: makeBaseSelfOpt().projectConfig!,
    });
    const updateResSpy = vi.spyOn(learningsApi, 'updateResidentExecutor').mockResolvedValue({} as never);

    const soCC = makeBaseSelfOpt({
      optimizationRuns: [
        {
          id: 'run_gate2_warn',
          projectId: 'proj_cc',
          hostId: 'host_mac',
          candidateTaskId: 't-sb-g2',
          sessionId: 's-sb-g2',
          auditDimension: 'ui-ux',
          branchName: 'cc-opt/gate2-warn',
          worktreePath: '/tmp/wt2',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          usedFallback: false,
          status: 'review_ready',
          disposalPolicy: 'review_card',
          touchedFilesCount: 1,
          additions: 12,
          deletions: 4,
          gateReport: {
            gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
            gate2Invariants: { passed: false, violations: ['体积超标告警'] },
            gate3Budget: { passed: true },
            gate4Verifiers: { passed: true, results: [] },
          },
          summary: '含 Gate 2 告警提案',
          mergedCommitSha: null,
          createdAt: '2026-12-26T08:00:00Z',
          completedAt: '2026-12-26T08:05:00Z',
        },
      ],
    });
    const soPay = makeBaseSelfOpt({
      project: {
        id: 'proj_pay',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro',
        hostOnline: true,
        name: 'payments-service',
        repoPath: '/repos/payments-service',
      },
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        projectId: 'proj_pay',
        projectName: 'payments-service',
      },
      optimizationRuns: [],
    });

    const projectLearnings: LearningItem[] = [
      {
        id: 'lrn_cc',
        scope: 'project',
        projectId: 'proj_cc',
        hostId: 'host_mac',
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'applied',
        slug: 'cc-rule',
        title: 'CC-AGENT 专属规则',
        targetPath: 'AGENTS.md',
        problemSummary: '',
        rootCause: '',
        fixSummary: '',
        contentMarkdown: '',
        appliedAt: '2026-12-26T00:00:00Z',
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
      },
      {
        id: 'lrn_pay',
        scope: 'project',
        projectId: 'proj_pay',
        hostId: 'host_mac',
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'applied',
        slug: 'pay-rule',
        title: 'Payments 专属规则',
        targetPath: 'AGENTS.md',
        problemSummary: '',
        rootCause: '',
        fixSummary: '',
        contentMarkdown: '',
        appliedAt: '2026-12-26T00:00:00Z',
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
      },
    ];

    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: projectLearnings,
      resident: {
        provisioned: true,
        project: soCC.project,
        task: soCC.task,
        automation: soCC.automation,
        nextAuditDimension: soCC.nextAuditDimension,
        learningCounts: soCC.projectLearningCounts,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockImplementation(async (pid) =>
      pid === 'proj_pay' ? soPay : soCC,
    );

    const dirtySpy = vi.fn();
    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[
            { id: 'proj_cc', hostId: 'host_mac', name: 'CC-AGENT', repoPath: '/repos/CC-AGENT', defaultBranch: 'main', safeCommands: [], createdAt: '' } as ProjectItem,
            { id: 'proj_pay', hostId: 'host_mac', name: 'payments-service', repoPath: '/repos/payments-service', defaultBranch: 'main', safeCommands: [], createdAt: '' } as ProjectItem,
          ]}
          hosts={[{ id: 'host_mac', name: 'MacBook-Pro', os: 'darwin', arch: 'arm64', version: '0.4.35', online: true, lastSeenAt: null, revokedAt: null, clis: [{ kind: 'codex', installed: true }, { kind: 'claude', installed: true }] } as HostItem]}
          initialTab="self_optimize"
          onDirtyChange={dirtySpy}
          onOpenTask={vi.fn()}
        />,
      );
    });

    // 1. Gate 2 violation requires two-step confirmation before firing merge
    const riskyMergeBtn = Array.from(
      container.querySelectorAll('[data-testid="optimization-review-queue"] button'),
    ).find((b) => b.textContent?.includes('含告警 · 仍批准合入')) as HTMLButtonElement;
    expect(riskyMergeBtn).toBeTruthy();
    await act(async () => {
      riskyMergeBtn.click();
    });
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(riskyMergeBtn.textContent).toContain('确认强制合入？');
    await act(async () => {
      riskyMergeBtn.click();
    });
    expect(disposeSpy).toHaveBeenCalledWith('run_gate2_warn', 'merge', undefined);

    // 2. Open 策略与模型 -> modify a role override -> dirty badge & bar appear -> project switch shows inline guard!
    const configSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    await act(async () => {
      configSubTab.click();
    });
    const expandRolesBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开按角色配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      expandRolesBtn.click();
    });
    const scannerTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="role-executor-row-scanner"] button.cc-studio-select',
    )!;
    await act(async () => {
      scannerTrigger.click();
    });
    const firstSubOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find(
      (el) => !el.textContent?.includes('继承主模型'),
    ) as HTMLButtonElement;
    await act(async () => {
      firstSubOpt.click();
    });
    expect(container.querySelector('[data-testid="role-executors-dirty-bar"]')).toBeTruthy();
    expect(dirtySpy).toHaveBeenLastCalledWith(true);

    // Switch project while dirty -> displays inline discard warning instead of silently dropping draft
    const projTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择自优化目标项目"]')!;
    await act(async () => {
      projTrigger.click();
    });
    const payOpt = Array.from(document.body.querySelectorAll('.cc-studio-select-opt')).find((el) =>
      el.textContent?.includes('payments-service'),
    ) as HTMLButtonElement;
    await act(async () => {
      payOpt.click();
    });
    expect(container.textContent).toContain('切换项目将会丢弃这些草稿');
    const confirmSwitchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('放弃未保存修改并切换'),
    ) as HTMLButtonElement;
    await act(async () => {
      confirmSwitchBtn.click();
    });

    // 3. Now in payments-service (non-resident): saving model calls upsertProjectOptimizer (NOT updateResidentExecutor!)
    expect(container.textContent).toContain('项目独立作用域 · payments-service');
    const addBackupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加轮转备选模型'),
    ) as HTMLButtonElement;
    await act(async () => {
      addBackupBtn.click();
    });
    expect(upsertSpy).toHaveBeenCalledWith(
      'proj_pay',
      expect.objectContaining({
        fallbackExecutors: expect.any(Array),
      }),
    );
    expect(updateResSpy).not.toHaveBeenCalled();

    // 4. Switching to 规范与技能 strictly scopes default view to payments-service rules
    const learnSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('规范与技能')) as HTMLButtonElement;
    await act(async () => {
      learnSubTab.click();
    });
    expect(container.textContent).toContain('Payments 专属规则');
    expect(container.textContent).not.toContain('CC-AGENT 专属规则');
  });

  it('renders clean 3-step cold-start onboarding card when unprovisioned and allows entering full workspace', async () => {
    const emptySo = makeBaseSelfOpt({
      provisioned: false,
      task: null,
      automation: null,
      optimizationRuns: [],
      optimizationFindings: [],
      featureTree: null,
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        enabled: false,
      },
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: false,
        project: emptySo.project,
        task: null,
        automation: null,
        nextAuditDimension: emptySo.nextAuditDimension,
        learningCounts: { applied: 0, proposed: 0, archived: 0, total: 0 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(emptySo);

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="self-opt-onboarding"]')).toBeTruthy();
    expect(container.textContent).toContain('立即初始化常驻会话并启用');

    const enterFullBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开完整高级控制台'),
    ) as HTMLButtonElement;
    await act(async () => {
      enterFullBtn.click();
    });
    expect(container.querySelector('[data-testid="self-opt-onboarding"]')).toBeNull();
    expect(container.querySelector('[data-testid="self-opt-subtabs"]')).toBeTruthy();
  });

  it('clamps searchable StudioSelect menu cleanly inside 320px narrow viewport on initial open', async () => {
    const origW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    try {
      await act(async () => {
        root.render(
          <StudioSelect
            ariaLabel="窄屏下拉测试"
            value="a"
            searchable
            onChange={vi.fn()}
            options={[
              { value: 'a', label: '选项 A · 很长的项目名称与宿主机标识 (MacBook-Pro-M3)' },
              { value: 'b', label: '选项 B · 另一项很长的描述' },
            ]}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('button.cc-studio-select')!;
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        left: 49,
        right: 220,
        top: 120,
        bottom: 152,
        width: 171,
        height: 32,
        x: 49,
        y: 120,
        toJSON: () => ({}),
      });

      await act(async () => {
        trigger.click();
      });

      const menu = document.body.querySelector<HTMLDivElement>('.cc-studio-select-menu')!;
      expect(menu).toBeTruthy();
      const leftPx = Number.parseFloat(menu.style.left);
      const maxWidthPx = Number.parseFloat(menu.style.maxWidth);
      expect(leftPx).toBeGreaterThanOrEqual(8);
      expect(leftPx + maxWidthPx).toBeLessThanOrEqual(312);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origW });
    }
  });
});
