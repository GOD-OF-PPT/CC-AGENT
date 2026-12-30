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

  it('supports problem-first triage summary, search Escape isolation, >4 sandbox batch guard, and two-step batch dismiss/repair on Findings Backlog', async () => {
    const batchFindingsSpy = vi
      .spyOn(learningsApi, 'batchUpdateOptimizationFindings')
      .mockResolvedValue({
        updatedIds: ['pof_low_1', 'pof_low_2'],
        unchangedIds: [],
        skipped: [],
        updatedCount: 2,
        skippedCount: 0,
        summary: {
          total: 5,
          open: 3,
          inProgress: 0,
          resolved: 0,
          dismissed: 2,
          openBySurface: { ui_ux: 2, cloud: 1, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 2, medium: 1, low: 0 },
          openPoisonedCount: 1,
        },
      });
    const repairSpy = vi
      .spyOn(learningsApi, 'triggerProjectOptimizationRun')
      .mockResolvedValue({
        run: {
          id: 'por_batch_1',
          projectId: 'proj_cc',
          hostId: 'host_mac',
          candidateTaskId: 't-sb-b1',
          sessionId: 's-sb-b1',
          auditDimension: 'web-visible-ui-ux',
          branchName: 'cc-opt/batch-1',
          worktreePath: '/tmp/wt-b1',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          usedFallback: false,
          status: 'running',
          disposalPolicy: 'review_card',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReport: {},
          summary: '沙箱启动',
          mergedCommitSha: null,
          createdAt: '2026-12-28T06:00:00Z',
          completedAt: null,
        },
      });

    const findings = [
      {
        id: 'pof_high_1',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'web-visible-ui-ux',
        surface: 'ui_ux' as const,
        severity: 'high' as const,
        title: '高优：设置弹窗窄屏溢出',
        description: '320px 视口下工具栏横向溢出',
        evidence: 'SettingsPage.tsx:120',
        filePaths: ['apps/web/src/features/settings/SettingsPage.tsx'],
        disposalTrack: 'ui_review_card' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 0,
        lastError: null,
        createdAt: '2026-12-28T05:00:00Z',
        updatedAt: '2026-12-28T05:00:00Z',
      },
      {
        id: 'pof_poison_1',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'cloud-reliability',
        surface: 'cloud' as const,
        severity: 'high' as const,
        title: '卡住项：长连接心跳超时重连',
        description: '三次自动门禁失败需要人工检查',
        evidence: 'hub.ts:88',
        filePaths: ['apps/cloud/src/hosts/hub.ts'],
        disposalTrack: 'auto_fix' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 3,
        lastError: 'vitest 超时未通过',
        createdAt: '2026-12-28T04:00:00Z',
        updatedAt: '2026-12-28T04:00:00Z',
      },
      {
        id: 'pof_med_1',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'web-visible-ui-ux',
        surface: 'ui_ux' as const,
        severity: 'medium' as const,
        title: '中优：日志折叠按钮提示不清',
        description: '需要更清晰文案',
        evidence: 'Timeline.tsx:44',
        filePaths: ['apps/web/src/features/workbench/ConversationTimeline.tsx'],
        disposalTrack: 'ui_review_card' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 0,
        lastError: null,
        createdAt: '2026-12-28T03:00:00Z',
        updatedAt: '2026-12-28T03:00:00Z',
      },
      {
        id: 'pof_low_1',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'tests-and-memory-hygiene',
        surface: 'tests' as const,
        severity: 'low' as const,
        title: '低优：补充边界单测 A',
        description: '覆盖空状态',
        evidence: 'test.ts:1',
        filePaths: ['apps/web/src/App.test.tsx'],
        disposalTrack: 'auto_fix' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 0,
        lastError: null,
        createdAt: '2026-12-28T02:00:00Z',
        updatedAt: '2026-12-28T02:00:00Z',
      },
      {
        id: 'pof_low_2',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'tests-and-memory-hygiene',
        surface: 'tests' as const,
        severity: 'low' as const,
        title: '低优：补充边界单测 B',
        description: '覆盖重复点击',
        evidence: 'test.ts:2',
        filePaths: ['apps/web/src/App.test.tsx'],
        disposalTrack: 'auto_fix' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 0,
        lastError: null,
        createdAt: '2026-12-28T01:00:00Z',
        updatedAt: '2026-12-28T01:00:00Z',
      },
    ];

    const so = makeBaseSelfOpt({
      optimizationFindings: findings,
      findingsSummary: {
        total: 5,
        open: 5,
        inProgress: 0,
        resolved: 0,
        dismissed: 0,
        openBySurface: { ui_ux: 2, cloud: 1, host: 0, tests: 2, boundary: 0 },
        openBySeverity: { high: 2, medium: 1, low: 2 },
        openPoisonedCount: 1,
      },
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

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const exploreTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    await act(async () => {
      exploreTab.click();
    });

    // 1. Triage summary displays severity & poisoned breakdown clearly
    const summaryEl = container.querySelector('[data-testid="findings-triage-summary"]')!;
    expect(summaryEl).toBeTruthy();
    expect(summaryEl.textContent).toContain('高优 2');
    expect(summaryEl.textContent).toContain('低优 2');
    expect(summaryEl.querySelector('[aria-label="卡住项（≥3次失败） 1"]')).toBeTruthy();

    // 2. Search input clears on Escape without leaking to parent modal
    const modalEscapeSpy = vi.fn();
    const onWinEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) modalEscapeSpy();
    };
    window.addEventListener('keydown', onWinEsc);
    try {
      const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索问题池条目"]')!;
      await act(async () => {
        setInputValue(searchInput, '心跳');
      });
      expect(container.querySelectorAll('[data-testid^="opt-finding-"]')).toHaveLength(1);
      await act(async () => {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(searchInput.value).toBe('');
      expect(modalEscapeSpy).not.toHaveBeenCalled();
      expect(container.querySelectorAll('[data-testid^="opt-finding-"]')).toHaveLength(5);

      // 3. Selecting all 5 enables 批量沙箱修复 (5) cleanly under the 50-finding single-worktree Mega-Batch cap
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.cc-so-filter-toggle')!.click();
      });
      const selectAllCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="全选当前筛选问题"]')!;
      await act(async () => {
        selectAllCheckbox.click();
      });
      const batchBar = container.querySelector('[data-testid="findings-batch-bar"]')!;
      const batchRepairBtn = Array.from(batchBar.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批量沙箱修复 (5)'),
      ) as HTMLButtonElement;
      expect(batchRepairBtn.disabled).toBe(false);

      // 4. Quick-select 选全部低优 (2) -> 2-step ConfirmArm on 批量忽略 (Escape disarms, 2nd click fires batch API)
      const selectLowBtn = Array.from(batchBar.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('选全部低优 (2)'),
      ) as HTMLButtonElement;
      await act(async () => {
        selectLowBtn.click();
      });
      const batchDismissBtn = Array.from(batchBar.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批量忽略 (2)'),
      ) as HTMLButtonElement;
      await act(async () => {
        batchDismissBtn.click();
      });
      expect(batchFindingsSpy).not.toHaveBeenCalled();
      expect(batchDismissBtn.textContent).toContain('确认忽略 2 项？');

      // Escape disarms ConfirmArm without firing batch dismiss or closing parent modal
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(batchDismissBtn.textContent).toContain('批量忽略 (2)');
      expect(modalEscapeSpy).not.toHaveBeenCalled();

      // Arm + confirm triggers batch API with exact 2 low-priority IDs
      await act(async () => {
        batchDismissBtn.click();
      });
      await act(async () => {
        batchDismissBtn.click();
      });
      expect(batchFindingsSpy).toHaveBeenCalledWith('proj_cc', ['pof_low_1', 'pof_low_2'], 'dismissed');

      // 5. Select 1 finding and run 批量沙箱修复 (1)
      const highCheck = container.querySelector<HTMLInputElement>('input[aria-label="选择问题 高优：设置弹窗窄屏溢出"]')!;
      await act(async () => {
        highCheck.click();
      });
      const repairOneBtn = Array.from(batchBar.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批量沙箱修复 (1)'),
      ) as HTMLButtonElement;
      expect(repairOneBtn.disabled).toBe(false);
      await act(async () => {
        repairOneBtn.click();
      });
      expect(repairSpy).toHaveBeenCalledWith(
        'proj_cc',
        expect.objectContaining({ findingIds: ['pof_high_1'], auditDimensionSlug: 'web-visible-ui-ux' }),
      );
    } finally {
      window.removeEventListener('keydown', onWinEsc);
    }
  });

  it('renders Problem->Rule->Impact preview cards and supports batch apply & two-step batch archive for both Project Learnings and Global Foundation', async () => {
    const batchActionSpy = vi.spyOn(learningsApi, 'batchAction').mockResolvedValue({
      action: 'apply',
      succeededCount: 2,
      failedCount: 0,
      skippedCount: 0,
      offlinePendingCount: 0,
      succeeded: [
        { id: 'lrn_p1', title: '禁止在云端直读 repoPath', writtenToHost: true },
        { id: 'lrn_p2', title: '窄屏按钮保持单行不溢出', writtenToHost: true },
      ],
      failed: [],
      skipped: [],
    });

    const items: LearningItem[] = [
      {
        id: 'lrn_p1',
        scope: 'project',
        category: 'project_rule',
        projectId: 'proj_cc',
        hostId: 'host_mac',
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'proposed',
        slug: 'no-cloud-fs',
        title: '禁止在云端直读 repoPath',
        targetPath: '.agents/rules/security-boundary.md',
        problemSummary: '云端服务误用 node:fs 访问宿主机仓库',
        rootCause: '未通过 HostHub WSS 帧代理',
        fixSummary: '所有 repoPath 读写走 HostHub',
        contentMarkdown: '---\ndescription: security\n---\n# Boundary\n- 严禁在 apps/cloud/src/ 直接使用 node:fs\n- 改用 HostHub 帧协议',
        confidence: 92,
        hitCount: 2,
        evidence: [],
        declarativeCheck: { kind: 'forbidden_regex', pathPrefix: 'apps/cloud/src/', regex: 'node:fs', reason: 'boundary' },
        appliedAt: null,
        createdAt: '2026-12-28T05:00:00Z',
        updatedAt: '2026-12-28T05:00:00Z',
      },
      {
        id: 'lrn_p2',
        scope: 'project',
        category: 'project_rule',
        projectId: 'proj_cc',
        hostId: 'host_mac',
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'proposed',
        slug: 'mobile-nowrap',
        title: '窄屏按钮保持单行不溢出',
        targetPath: '.agents/rules/mobile-craft.md',
        problemSummary: '320px 视口下操作条溢出',
        rootCause: '缺少 min-width: 0',
        fixSummary: '容器统一加 min-width: 0 与 flex-wrap',
        contentMarkdown: '- 所有工具条必须允许 flex-wrap',
        confidence: 78,
        hitCount: 1,
        evidence: [],
        declarativeCheck: null,
        appliedAt: null,
        createdAt: '2026-12-28T04:00:00Z',
        updatedAt: '2026-12-28T04:00:00Z',
      },
      {
        id: 'lrn_g1',
        scope: 'global',
        category: 'defect_guardrail',
        projectId: null,
        hostId: null,
        sourceTaskId: null,
        sourceSessionId: null,
        kind: 'rule',
        status: 'proposed',
        slug: 'global-guard-1',
        title: '全局：禁止未经验证声称通过',
        targetPath: '.agents/rules/verify-first.md',
        problemSummary: '偶发未跑测试直接汇报完成',
        rootCause: '跳过门禁检查',
        fixSummary: '每次交付前必跑全量检查',
        contentMarkdown: '# Verify First\n- 必须执行测试后再回复完成',
        confidence: 90,
        hitCount: 3,
        evidence: [],
        declarativeCheck: null,
        appliedAt: null,
        createdAt: '2026-12-28T05:00:00Z',
        updatedAt: '2026-12-28T05:00:00Z',
      },
    ];

    const so = makeBaseSelfOpt();
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items,
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: { applied: 0, proposed: 2, archived: 0, total: 2 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    // 1. Project Learnings tab: inline preview visible without clicking <details>
    const learnSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('规范与技能')) as HTMLButtonElement;
    await act(async () => {
      learnSubTab.click();
    });
    const card1 = container.querySelector('[data-testid="project-learning-card-lrn_p1"]')!;
    expect(card1.textContent).toContain('严禁在 apps/cloud/src/ 直接使用 node:fs');
    expect(card1.textContent).toContain('自动加入 Gate 2 静态门禁');

    // Quick-select 选可执行门禁 (1) -> selects only lrn_p1 -> 批量应用到仓库 (1)
    const projBatchBar = container.querySelector('[data-testid="project-learnings-batch-bar"]')!;
    const selectGateBtn = Array.from(projBatchBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选可执行门禁 (1)'),
    ) as HTMLButtonElement;
    await act(async () => {
      selectGateBtn.click();
    });
    const batchApplyBtn = Array.from(projBatchBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批量应用到仓库 (1)'),
    ) as HTMLButtonElement;
    await act(async () => {
      batchApplyBtn.click();
    });
    expect(batchActionSpy).toHaveBeenCalledWith(['lrn_p1'], 'apply');

    // 2. Switch to Global Foundation tab (自进化记忆) -> select all & two-step batch archive
    const evoTab = Array.from(
      container.querySelectorAll('.cc-auto-section-tabs button[role="tab"]'),
    ).find((b) => b.textContent?.includes('自进化记忆')) as HTMLButtonElement;
    await act(async () => {
      evoTab.click();
    });
    const globalCard = container.querySelector('[data-testid="foundation-learning-card-lrn_g1"]')!;
    expect(globalCard.textContent).toContain('必须执行测试后再回复完成');

    const globalBatchBar = container.querySelector('[data-testid="foundation-learnings-batch-bar"]')!;
    const globalAllCheck = globalBatchBar.querySelector<HTMLInputElement>('input[aria-label="全选当前底座记忆列表"]')!;
    await act(async () => {
      globalAllCheck.click();
    });
    const globalArchiveBtn = Array.from(globalBatchBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批量归档 (1)'),
    ) as HTMLButtonElement;
    await act(async () => {
      globalArchiveBtn.click();
    });
    expect(globalArchiveBtn.textContent).toContain('确认归档 1 条？');
    await act(async () => {
      globalArchiveBtn.click();
    });
    expect(batchActionSpy).toHaveBeenCalledWith(['lrn_g1'], 'archive');
  });

  it('supports one-click Butler delegation with serial/parallel concurrency selection, live switching, and pause control', async () => {
    const delegateSpy = vi.spyOn(learningsApi, 'delegateAllFindings').mockResolvedValue({
      drainState: {
        active: true,
        mode: 'parallel',
        maxConcurrency: 3,
        startedAt: '2026-12-28T07:40:00Z',
        startedBy: 'admin',
        initialEligibleCount: 4,
        processedRunsCount: 0,
        resolvedCount: 0,
        reviewReadyCount: 0,
        consecutiveFailures: 0,
        lastRunId: null,
        lastEventAt: '2026-12-28T07:40:00Z',
        pausedReason: null,
        pausedNote: null,
      },
      startedRun: null,
      startedRuns: [],
      eligibleCount: 4,
      poisonedCount: 1,
      alreadyRunning: false,
      message: '已按并行 3 路委托管家清池',
    });
    const pauseSpy = vi.spyOn(learningsApi, 'pauseDelegateAllFindings').mockResolvedValue({
      drainState: {
        active: false,
        mode: 'parallel',
        maxConcurrency: 2,
        startedAt: '2026-12-28T07:40:00Z',
        startedBy: 'admin',
        initialEligibleCount: 4,
        processedRunsCount: 2,
        resolvedCount: 2,
        reviewReadyCount: 0,
        consecutiveFailures: 0,
        lastRunId: 'por_2',
        lastEventAt: '2026-12-28T07:45:00Z',
        pausedReason: 'manual_pause',
        pausedNote: '已手动暂停管家清池',
      },
    });

    const baseFindings = [
      {
        id: 'pof_del_1',
        projectId: 'proj_cc',
        canonicalRepoKey: 'cc-agent',
        sourceRunId: 'run_d',
        auditDimension: 'cloud-reliability',
        surface: 'cloud' as const,
        severity: 'high' as const,
        title: '高优待修项',
        description: '需要委托修复',
        evidence: 'hub.ts:1',
        filePaths: ['apps/cloud/src/hosts/hub.ts'],
        disposalTrack: 'auto_fix' as const,
        status: 'open' as const,
        claimedRunId: null,
        resolvedRunId: null,
        resolvedCommitSha: null,
        attemptCount: 0,
        lastError: null,
        createdAt: '2026-12-28T05:00:00Z',
        updatedAt: '2026-12-28T05:00:00Z',
      },
    ];

    const idleSo = makeBaseSelfOpt({
      optimizationFindings: baseFindings,
      findingsSummary: {
        total: 5,
        open: 5,
        inProgress: 0,
        resolved: 0,
        dismissed: 0,
        openBySurface: { ui_ux: 2, cloud: 3, host: 0, tests: 0, boundary: 0 },
        openBySeverity: { high: 2, medium: 2, low: 1 },
        openPoisonedCount: 1,
      },
    });
    const activeDrainSo = makeBaseSelfOpt({
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        backlogDrainState: {
          active: true,
          mode: 'parallel',
          maxConcurrency: 2,
          startedAt: '2026-12-28T07:40:00Z',
          startedBy: 'admin',
          initialEligibleCount: 4,
          processedRunsCount: 1,
          resolvedCount: 2,
          reviewReadyCount: 1,
          consecutiveFailures: 0,
          lastRunId: 'por_1',
          lastEventAt: '2026-12-28T07:42:00Z',
          pausedReason: null,
          pausedNote: null,
        },
      },
      optimizationFindings: baseFindings,
      findingsSummary: idleSo.findingsSummary,
    });

    const getSelfOptSpy = vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(idleSo);
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: idleSo.project,
        task: idleSo.task,
        automation: idleSo.automation,
        nextAuditDimension: idleSo.nextAuditDimension,
        learningCounts: idleSo.projectLearningCounts,
      },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const exploreTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    await act(async () => {
      exploreTab.click();
    });

    // 1. Idle delegate bar shows eligible count (5 open - 1 poisoned = 4) & mode switcher
    const delPanel = container.querySelector('[data-testid="findings-delegate-panel"]')!;
    expect(delPanel).toBeTruthy();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.cc-so-filter-toggle')!.click();
    });
    const par3Btn = Array.from(delPanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('并行 (3路极速)'),
    ) as HTMLButtonElement;
    await act(async () => {
      par3Btn.click();
    });

    // Next refresh after delegate returns activeDrainSo
    getSelfOptSpy.mockResolvedValue(activeDrainSo);
    const delegateBtn = delPanel.querySelector<HTMLButtonElement>('button[aria-label="委托清池，可修复 4 项"]')!;
    expect(delegateBtn).toBeTruthy();
    await act(async () => {
      delegateBtn.click();
    });
    expect(delegateSpy).toHaveBeenCalledWith('proj_cc', { mode: 'parallel', maxConcurrency: 3 });

    // 2. Active drain banner renders live progress, live mode switch to 串行 1路, and 暂停委托
    const drainBanner = container.querySelector('[data-testid="findings-drain-banner"]')!;
    expect(drainBanner).toBeTruthy();
    expect(drainBanner.textContent).toContain('管家持续清池调度中');
    expect(drainBanner.textContent).toContain('并行 0/2 路');
    expect(drainBanner.textContent).toContain('已调度 1 轮');

    const switchSerialBtn = Array.from(drainBanner.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '串行 1路',
    ) as HTMLButtonElement;
    await act(async () => {
      switchSerialBtn.click();
    });
    expect(delegateSpy).toHaveBeenCalledWith('proj_cc', { mode: 'serial', maxConcurrency: 1 });

    const pauseBtn = Array.from(drainBanner.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('暂停委托'),
    ) as HTMLButtonElement;
    await act(async () => {
      pauseBtn.click();
    });
    expect(pauseSpy).toHaveBeenCalledWith('proj_cc');
  });

  it('clearly distinguishes historical 6-role fallback snapshots from current saved roleExecutors config and exposes fallbackReason', async () => {
    const so = makeBaseSelfOpt({
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        primaryExecutor: {
          hostId: 'host_mac',
          harness: 'codex',
          channelId: null,
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
        },
        roleExecutors: {
          scanner: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
          architect: { hostId: 'host_mac', harness: 'antigravity', channelId: null, model: 'gemini-4-carbon', effort: 'high' },
          implementer: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
          reviewer: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
          tester: { hostId: 'host_mac', harness: 'droid', channelId: 'ch_droid', model: 'deepseek-v4.1-flash-1214', effort: 'max' },
          evolver: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
        },
        updatedAt: '2026-12-28T08:22:48Z',
      },
      optimizationRuns: [
        {
          id: 'por_hist_fb_1',
          projectId: 'proj_cc',
          hostId: 'host_mac',
          candidateTaskId: 't-opt-fb1',
          sessionId: 's-opt-fb1',
          auditDimension: 'web-visible-ui-ux',
          featureNodeTitle: '问题池精准认领结项',
          pipelineStage: 'settled',
          reworkRound: 0,
          stages: [
            {
              role: 'scanner',
              status: 'passed',
              round: 0,
              harness: 'antigravity',
              model: 'gemini-4-neon',
              usedFallback: true,
              fallbackReason: 'codex 订阅配额已耗尽 (100%)，已按轮转链切换',
              verdict: 'NEEDS_OPTIMIZATION',
              durationMs: 13000,
            },
            {
              role: 'architect',
              status: 'passed',
              round: 0,
              harness: 'antigravity',
              model: 'gemini-4-neon',
              usedFallback: false,
              verdict: 'ui_ux',
              durationMs: 7000,
            },
            {
              role: 'implementer',
              status: 'passed',
              round: 0,
              harness: 'antigravity',
              model: 'gemini-4-neon',
              usedFallback: true,
              fallbackReason: 'codex 订阅配额已耗尽 (100%)',
              verdict: 'NO_CHANGES',
              durationMs: 7000,
            },
            { role: 'reviewer', status: 'pending', round: 0 },
            { role: 'tester', status: 'pending', round: 0 },
            { role: 'evolver', status: 'pending', round: 0 },
          ],
          branchName: 'cc-opt/fb1',
          worktreePath: '/tmp/wt-fb1',
          harness: 'antigravity',
          channelId: null,
          model: 'gemini-4-neon',
          usedFallback: true,
          status: 'clean_noop',
          disposalPolicy: 'review_card',
          touchedFilesCount: 0,
          additions: 0,
          deletions: 0,
          gateReport: {},
          summary: '③ 修复阶段复核确认无需代码修改',
          mergedCommitSha: null,
          createdAt: '2026-12-28T04:27:43Z',
          completedAt: '2026-12-28T04:28:10Z',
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

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const pipeEl = container.querySelector('[data-testid="optimization-six-role-pipeline"]')!;
    expect(pipeEl).toBeTruthy();
    expect(pipeEl.textContent).toContain('上次运行快照');
    expect(pipeEl.textContent).toContain('含配额/异常回退');

    // Current saved 6-role config diff strip clearly shows what will run next
    const diffStrip = container.querySelector('[data-testid="six-role-current-config-diff"]')!;
    expect(diffStrip).toBeTruthy();
    expect(diffStrip.textContent).toContain('当前已保存 6 角色配置（下轮运行生效）');
    expect(diffStrip.textContent).toContain('codex/gpt-6.2-sol');
    expect(diffStrip.textContent).toContain('antigravity/gemini-4-carbon');
    expect(diffStrip.textContent).toContain('droid/deepseek-v4.1-flash-1214');

    // Stage card displays 回退 pill and detail box reveals exact fallbackReason
    const scanStep = container.querySelector('[data-testid="six-role-step-scanner"]') as HTMLButtonElement;
    expect(scanStep.textContent).toContain('回退');
    await act(async () => {
      scanStep.click();
    });
    expect(container.querySelector('[data-testid="six-role-stage-detail"]')?.textContent).toContain(
      'codex 订阅配额已耗尽 (100%)',
    );

    // Clicking 调整策略与模型 → switches straight to config sub-tab
    const goConfigBtn = Array.from(diffStrip.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('调整策略与模型'),
    ) as HTMLButtonElement;
    await act(async () => {
      goConfigBtn.click();
    });
    const configTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    expect(configTab.getAttribute('aria-selected')).toBe('true');
  });

  it('flags duplicate-primary and same-quota-pool rotation slots, respects Antigravity dual pools, and provides 1-click duplicate cleanup', async () => {
    const { inspectRotationSlotConflict } = await import('./selfopt/types');
    expect(
      inspectRotationSlotConflict(
        { harness: 'codex', channelId: null, model: 'gpt-6.2-sol' },
        { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol' },
        'host_mac',
      ),
    ).toBe('duplicate_primary');
    expect(
      inspectRotationSlotConflict(
        { harness: 'codex', channelId: null, model: 'gpt-5.4' },
        { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol' },
        'host_mac',
      ),
    ).toBe('same_quota_pool');
    // Antigravity Gemini vs Claude/GPT are separate quota pools!
    expect(
      inspectRotationSlotConflict(
        { harness: 'antigravity', channelId: null, model: 'claude-opus-4-6' },
        { hostId: 'host_mac', harness: 'antigravity', channelId: null, model: 'gemini-4-carbon' },
        'host_mac',
      ),
    ).toBe('ok');

    const updateResSpy = vi.spyOn(learningsApi, 'updateResidentExecutor').mockResolvedValue({
      provisioned: true,
      project: makeBaseSelfOpt().project,
      task: makeBaseSelfOpt().task,
      automation: makeBaseSelfOpt().automation,
      rotationChain: {
        fallbackExecutors: [
          { harness: 'codex', channelId: 'ch_hub', channelName: 'hub', model: 'gpt-6.2-sol', effort: 'xhigh' },
        ],
        autoPoolFallbackEnabled: true,
        slots: [],
        effectiveNext: null,
      },
      nextAuditDimension: makeBaseSelfOpt().nextAuditDimension,
      learningCounts: makeBaseSelfOpt().projectLearningCounts,
    } as never);

    const so = makeBaseSelfOpt({
      task: {
        ...makeBaseSelfOpt().task!,
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effectiveHarness: 'codex',
        effectiveModel: 'gpt-6.2-sol',
      },
      rotationChain: {
        fallbackExecutors: [
          { harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'xhigh' },
          { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          { harness: 'codex', channelId: 'ch_hub', channelName: 'hub', model: 'gpt-6.2-sol', effort: 'xhigh' },
        ],
        autoPoolFallbackEnabled: true,
        slots: [
          { slotIndex: 0, role: 'primary', hostId: 'host_mac', hostName: 'MacBook-Pro', harness: 'codex', channelId: null, channelName: null, model: 'gpt-6.2-sol', effort: 'xhigh', healthy: true, usedPercent: 15, reason: null, isActiveCandidate: true },
          { slotIndex: 1, role: 'fallback', hostId: 'host_mac', hostName: 'MacBook-Pro', harness: 'codex', channelId: null, channelName: null, model: 'gpt-6.2-sol', effort: 'xhigh', healthy: true, usedPercent: 15, reason: null, isActiveCandidate: false },
          { slotIndex: 2, role: 'fallback', hostId: 'host_mac', hostName: 'MacBook-Pro', harness: 'codex', channelId: null, channelName: null, model: 'gpt-5.4', effort: 'high', healthy: true, usedPercent: 15, reason: null, isActiveCandidate: false },
          { slotIndex: 3, role: 'fallback', hostId: 'host_mac', hostName: 'MacBook-Pro', harness: 'codex', channelId: 'ch_hub', channelName: 'hub', model: 'gpt-6.2-sol', effort: 'xhigh', healthy: true, usedPercent: 0, reason: null, isActiveCandidate: false },
        ],
        effectiveNext: null,
      },
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        rotationChain: so.rotationChain,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: so.projectLearningCounts,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const configSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('策略与模型')) as HTMLButtonElement;
    await act(async () => {
      configSubTab.click();
    });

    // Slot #2 (idx 0) shows duplicate warning; Slot #3 (idx 1) shows same-quota-pool warning; Slot #4 (idx 2) is clean
    const slot0 = container.querySelector('[data-testid="rotation-slot-resident-0"]')!;
    const slot1 = container.querySelector('[data-testid="rotation-slot-resident-1"]')!;
    const slot2 = container.querySelector('[data-testid="rotation-slot-resident-2"]')!;
    expect(slot0.textContent).toContain('与主模型重复 · 轮转将跳过');
    expect(slot1.textContent).toContain('同配额池 · 主模型耗尽时联动受限');
    expect(slot2.textContent).not.toContain('与主模型重复');
    expect(slot2.textContent).not.toContain('同配额池');

    // Clicking 清理重复顺位 (1) removes only the exact-duplicate slot #2
    const cleanBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清理重复顺位 (1)'),
    ) as HTMLButtonElement;
    expect(cleanBtn).toBeTruthy();
    await act(async () => {
      cleanBtn.click();
    });
    expect(updateResSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        fallbackExecutors: [
          expect.objectContaining({ harness: 'codex', channelId: null, model: 'gpt-5.4' }),
          expect.objectContaining({ harness: 'codex', channelId: 'ch_hub', model: 'gpt-6.2-sol' }),
        ],
      }),
    );
  });

  it('renders Multi-Slice Complete Feature Acceptance Card with per-slice core-loop checklist, sub-feature Diff filtering, and whole-card merge', async () => {
    const epicRun = {
      id: 'run_epic_1',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      candidateTaskId: 't_cand_epic',
      sessionId: 'ses_epic',
      auditDimension: 'web-visible-ui-ux',
      featureNodeKey: 'workspace.streaming-timeline-cards.approval-rpc-receipts',
      featureNodeTitle: '审批卡片与策略管理',
      pipelineStage: 'settled' as const,
      reworkRound: 1,
      stages: [
        { role: 'scanner' as const, status: 'passed' as const, round: 0, summary: '发现概览半成品' },
        { role: 'architect' as const, status: 'passed' as const, round: 0, summary: '拆为 S1+S2 两片纵深交付' },
        { role: 'implementer' as const, status: 'passed' as const, round: 1, summary: 'S1+S2 全闭环完成' },
        { role: 'reviewer' as const, status: 'passed' as const, round: 1, summary: '四闭环核验通过' },
        { role: 'tester' as const, status: 'passed' as const, round: 1, summary: '定向单测全绿' },
        { role: 'evolver' as const, status: 'passed' as const, round: 1, summary: '汇总完整验收卡' },
      ],
      changeKind: 'ui_ux' as const,
      branchName: 'agent/t-opt-epic1',
      worktreePath: '/tmp/wt-epic1',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'review_ready',
      disposalPolicy: 'review_card' as const,
      touchedFilesCount: 2,
      additions: 144,
      deletions: 14,
      totalEpicSlices: 2,
      epicSliceReceipts: [
        {
          sliceIndex: 0,
          sliceId: 'S1',
          title: '后端策略持久化校验与全消费点接通',
          goal: '打通接口与审批执行器消费',
          status: 'passed' as const,
          coreLoopChecklist: [
            '策略保存校验与默认值回显',
            '审批执行器 100% 真实消费新策略并区分历史快照',
          ],
          allowedFiles: ['apps/cloud/src/approvals/routes.ts'],
          touchedFiles: ['apps/cloud/src/approvals/routes.ts'],
          additions: 48,
          deletions: 8,
          coreLoopCompleteOk: true,
          reworkRoundsUsed: 0,
        },
        {
          sliceIndex: 1,
          sliceId: 'S2',
          title: '前端详情钻取、编辑重配与撤回交互',
          goal: '补齐详情抽屉、编辑保存与撤回',
          status: 'passed' as const,
          coreLoopChecklist: [
            '点击卡片钻取完整策略与历史快照详情',
            '支持编辑保存、一键撤回及顶部审批计数联动',
          ],
          allowedFiles: ['apps/web/src/features/approvals/ApprovalSheet.tsx'],
          touchedFiles: ['apps/web/src/features/approvals/ApprovalSheet.tsx'],
          additions: 96,
          deletions: 6,
          coreLoopCompleteOk: true,
          reworkRoundsUsed: 1,
        },
      ],
      gateReport: {
        aiSummary: '已通过 S1 后端消费 + S2 前端全生命周期两片纵深交付完整审批策略功能',
        gate1Diff: {
          passed: true,
          touchedFiles: [
            'apps/cloud/src/approvals/routes.ts',
            'apps/web/src/features/approvals/ApprovalSheet.tsx',
          ],
        },
        gate2Invariants: { passed: true, violations: [] },
        gate3Budget: { passed: true },
        gate4Verifiers: { passed: true, results: [{ command: 'pnpm typecheck', ok: true }] },
      },
      summary: '已完成 2/2 个子功能纵深切片协作与四重门禁校验，汇总生成完整功能验收卡待确认合入',
      mergedCommitSha: null,
      createdAt: '2026-12-28T10:00:00Z',
      completedAt: '2026-12-28T10:12:00Z',
    };

    const so = makeBaseSelfOpt({
      optimizationRuns: [epicRun],
    });
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: [],
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        rotationChain: so.rotationChain,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: so.projectLearningCounts,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);
    const diffSpy = vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue({
      runId: 'run_epic_1',
      projectId: 'proj_cc',
      branchName: 'agent/t-opt-epic1',
      status: 'review_ready',
      source: 'worktree',
      totalAdditions: 144,
      totalDeletions: 14,
      files: [
        {
          path: 'apps/cloud/src/approvals/routes.ts',
          status: 'modified',
          additions: 48,
          deletions: 8,
          patch: '@@ -1,4 +1,12 @@\n+// backend policy consumer',
        },
        {
          path: 'apps/web/src/features/approvals/ApprovalSheet.tsx',
          status: 'modified',
          additions: 96,
          deletions: 6,
          patch: '@@ -1,4 +1,24 @@\n+// frontend drilldown + edit + revoke',
        },
      ],
    });
    const disposeSpy = vi.spyOn(learningsApi, 'disposeOptimizationRun').mockResolvedValue({
      run: { ...epicRun, status: 'merged_manual', mergedCommitSha: 'abc12345' },
    });

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const card = container.querySelector('[data-testid="opt-proposal-card-run_epic_1"]')!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('完整功能验收卡 (2/2 子功能)');
    const checklist = container.querySelector('[data-testid="epic-completeness-checklist-run_epic_1"]')!;
    expect(checklist).toBeTruthy();
    expect(checklist.textContent).toContain('后端策略持久化校验与全消费点接通');
    expect(checklist.textContent).toContain('前端详情钻取、编辑重配与撤回交互');
    expect(checklist.textContent).toContain('返工收敛 1 轮');
    expect(checklist.textContent).toContain('审批执行器 100% 真实消费新策略并区分历史快照');

    // Pipeline panel also renders the 2-slice Epic progress strip
    const pipelineStrip = container.querySelector('[data-testid="six-role-epic-slices-strip"]')!;
    expect(pipelineStrip).toBeTruthy();
    expect(pipelineStrip.textContent).toContain('已完成 2/2 片');

    // Clicking "按此子功能看 Diff" on S2 opens Diff and filters strictly to S2's ApprovalSheet.tsx
    const s2Card = container.querySelector('[data-testid="epic-slice-card-run_epic_1-S2"]')!;
    const s2FilterBtn = Array.from(s2Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('按此子功能看 Diff'),
    ) as HTMLButtonElement;
    expect(s2FilterBtn).toBeTruthy();
    await act(async () => {
      s2FilterBtn.click();
    });
    expect(diffSpy).toHaveBeenCalledWith('run_epic_1');
    const diffBox = container.querySelector('[data-testid="opt-run-diff-run_epic_1"]')!;
    expect(diffBox.textContent).toContain('ApprovalSheet.tsx');
    expect(diffBox.textContent).not.toContain('backend policy consumer');

    // Switching back to "全部文件 (2)" reveals both S1 and S2 files
    const allFilesBtn = Array.from(
      diffBox.querySelectorAll('[data-testid="opt-diff-slice-filter-run_epic_1"] button'),
    ).find((b) => b.textContent?.includes('全部文件 (2)')) as HTMLButtonElement;
    expect(allFilesBtn).toBeTruthy();
    await act(async () => {
      allFilesBtn.click();
    });
    expect(diffBox.textContent).toContain('backend policy consumer');
    expect(diffBox.textContent).toContain('frontend drilldown + edit + revoke');

    // Whole-card 1-click merge disposes the unified Epic run
    const mergeBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批准并合入主分支'),
    ) as HTMLButtonElement;
    await act(async () => {
      mergeBtn.click();
    });
    expect(disposeSpy).toHaveBeenCalledWith('run_epic_1', 'merge', undefined);
  });

  it('displays 5-round 50-finding serial Mega-Batch plan for 238 eligible items, enforces >50 manual batch cap, and renders in-worktree parallel shard progress', async () => {
    const fiftyOneFindings = Array.from({ length: 51 }, (_, idx) => ({
      id: `pof_mb_${idx + 1}`,
      projectId: 'proj_cc',
      canonicalRepoKey: 'cc-agent',
      sourceRunId: 'run_mb',
      auditDimension: 'cloud-reliability',
      surface: 'cloud' as const,
      severity: 'high' as const,
      title: `待修问题 #${idx + 1}`,
      description: `描述 ${idx + 1}`,
      evidence: `file_${idx + 1}.ts:1`,
      filePaths: [`apps/cloud/src/file_${idx + 1}.ts`],
      disposalTrack: 'auto_fix' as const,
      status: 'open' as const,
      claimedRunId: null,
      resolvedRunId: null,
      resolvedCommitSha: null,
      attemptCount: 0,
      lastError: null,
      createdAt: '2026-12-28T05:00:00Z',
      updatedAt: '2026-12-28T05:00:00Z',
    }));

    const megaRun = {
      id: 'run_mega_1',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      candidateTaskId: 't_mega_1',
      sessionId: 'ses_w2',
      auditDimension: 'cloud-reliability',
      featureNodeKey: 'workspace.composer-queue-drafts',
      featureNodeTitle: '多模块大问题合并',
      pipelineStage: 'implementing' as const,
      reworkRound: 0,
      stages: [
        { role: 'scanner' as const, status: 'passed' as const, round: 0, summary: '核验 50 项' },
        { role: 'architect' as const, status: 'passed' as const, round: 0, summary: '切分为 3 个互斥分片' },
        { role: 'implementer' as const, status: 'running' as const, round: 0, summary: '并行 2 路修复中' },
        { role: 'reviewer' as const, status: 'pending' as const, round: 0 },
        { role: 'tester' as const, status: 'pending' as const, round: 0 },
        { role: 'evolver' as const, status: 'pending' as const, round: 0 },
      ],
      branchName: 'evo/mega-1',
      worktreePath: '/tmp/mega-wt-1',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: false,
      status: 'running',
      disposalPolicy: 'auto_merge_low_risk' as const,
      touchedFilesCount: 0,
      additions: 0,
      deletions: 0,
      gateReport: {},
      summary: '③ 单 Worktree 并行修复中',
      megaBatch: {
        enabled: true as const,
        findingCount: 50,
        inWorktreeConcurrency: 3,
        batchSize: 50,
        batchIndex: 1,
        totalPlannedBatches: 5,
        manifestPath: '.agents/task/mega-batch-findings.md',
      },
      megaBatchShards: [
        {
          shardIndex: 0,
          shardId: 'W1',
          title: 'Cloud 核心分片',
          goal: '修复前 20 项',
          findingIds: ['pof_mb_1', 'pof_mb_2'],
          allowedFiles: ['apps/cloud/src/a.ts'],
          targetedTests: [],
          status: 'passed' as const,
          workerSlot: 1,
          touchedFiles: ['apps/cloud/src/a.ts'],
        },
        {
          shardIndex: 1,
          shardId: 'W2',
          title: 'Web 样式分片',
          goal: '修复中 20 项',
          findingIds: ['pof_mb_3', 'pof_mb_4'],
          allowedFiles: ['apps/web/src/styles/theme.css'],
          targetedTests: [],
          status: 'running' as const,
          workerSlot: 2,
          touchedFiles: [],
        },
        {
          shardIndex: 2,
          shardId: 'W3',
          title: 'Host 适配分片',
          goal: '修复后 10 项',
          findingIds: ['pof_mb_5'],
          allowedFiles: ['host/internal/acp.go'],
          targetedTests: [],
          status: 'pending' as const,
          touchedFiles: [],
        },
      ],
      mergedCommitSha: null,
      createdAt: '2026-12-28T07:40:00Z',
      completedAt: null,
    };

    const so = makeBaseSelfOpt({
      optimizationRuns: [megaRun],
      optimizationFindings: fiftyOneFindings,
      findingsSummary: {
        total: 238,
        open: 238,
        inProgress: 0,
        resolved: 0,
        dismissed: 0,
        openBySurface: { ui_ux: 80, cloud: 100, host: 30, tests: 10, boundary: 18 },
        openBySeverity: { high: 120, medium: 80, low: 38 },
        openPoisonedCount: 0,
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);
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

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    // 1. Overview pipeline displays Mega-Batch parallel shard progress strip
    const megaStrip = container.querySelector('[data-testid="six-role-mega-shards-strip"]')!;
    expect(megaStrip).toBeTruthy();
    expect(megaStrip.textContent).toContain('合并 50 项');
    expect(megaStrip.textContent).toContain('已完成 1/3 片');
    expect(megaStrip.querySelector('[data-testid="six-role-mega-shard-W1"]')?.textContent).toContain('✓ 已完成');
    expect(megaStrip.querySelector('[data-testid="six-role-mega-shard-W2"]')?.textContent).toContain('⚡ 并行中 #2');
    expect(megaStrip.querySelector('[data-testid="six-role-mega-shard-W3"]')?.textContent).toContain('待波次');

    // 2. Explore tab shows "分 5 轮串行 · 每轮 50 项" for 238 eligible items and enforces >50 cap
    const exploreTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    await act(async () => {
      exploreTab.click();
    });
    const delPanel = container.querySelector('[data-testid="findings-delegate-panel"]')!;
    expect(delPanel.textContent).toContain('分 5 轮串行 · 每轮 50 项');

    const selectAllCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="全选当前筛选问题"]')!;
    await act(async () => {
      selectAllCheckbox.click();
    });
    const batchBar = container.querySelector('[data-testid="findings-batch-bar"]')!;
    const repair51Btn = Array.from(batchBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批量沙箱修复 (51)'),
    ) as HTMLButtonElement;
    expect(repair51Btn.disabled).toBe(true);
    expect(repair51Btn.getAttribute('data-tip')).toContain('最多认领 50 项');
  });

  it('enforces Information Diet (H12-H15): summarizes machine error headlines, collapses 100%-passed settled Mega-Batch shards & config diff by default, hides idle confirm strip, and avoids false 修复中 header when 0 runs are active', async () => {
    const { formatCompactRunHeadline } = await import('./selfopt/types');
    const rawHoldRun = {
      id: 'por_hold_test',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      candidateTaskId: 't_hold_1',
      sessionId: 'ses_hold_1',
      auditDimension: 'host-adapters-safety',
      branchName: 'evo/hold-1',
      worktreePath: '/tmp/wt-hold-1',
      harness: 'codex',
      channelId: null,
      model: 'gpt-5.4',
      usedFallback: true,
      status: 'review_ready',
      disposalPolicy: 'review_card' as const,
      touchedFilesCount: 68,
      additions: 14707,
      deletions: 1360,
      gateReport: {},
      summary:
        '已完成 10/10 个大合并并行修复分片（共 50 项，68 文件），但在阶段 tester 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：验证器执行基础设施异常 (command_error:go -C host test -timeout 150s ./cmd/cc-host ./internal/adapters)',
      stages: [
        { role: 'scanner' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-5.4', usedFallback: true },
        { role: 'architect' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-5.4' },
        { role: 'implementer' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-5.4' },
        { role: 'reviewer' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-5.4' },
        { role: 'tester' as const, status: 'rework' as const, round: 1, harness: 'codex', model: 'gpt-5.4' },
        { role: 'evolver' as const, status: 'passed' as const, round: 1, harness: 'codex', model: 'gpt-5.4' },
      ],
      megaBatch: {
        enabled: true as const,
        findingCount: 50,
        inWorktreeConcurrency: 2,
        batchSize: 50,
        batchIndex: 24,
        totalPlannedBatches: 25,
        manifestPath: '.agents/task/mega-batch-findings.md',
      },
      megaBatchShards: [
        {
          shardIndex: 0,
          shardId: 'W1',
          title: 'Cloud 认领回收分片',
          goal: '修复 25 项',
          findingIds: ['f1'],
          allowedFiles: ['apps/cloud/src/learning/projectOptimizer.ts'],
          targetedTests: [],
          status: 'passed' as const,
          touchedFiles: ['apps/cloud/src/learning/projectOptimizer.ts'],
        },
        {
          shardIndex: 1,
          shardId: 'W2',
          title: 'Web 密度治理分片',
          goal: '修复 25 项',
          findingIds: ['f2'],
          allowedFiles: ['apps/web/src/features/automations/self-optimize-workspace.css'],
          targetedTests: [],
          status: 'passed' as const,
          touchedFiles: ['apps/web/src/features/automations/self-optimize-workspace.css'],
        },
      ],
      mergedCommitSha: null,
      createdAt: '2026-12-29T10:00:00Z',
      completedAt: '2026-12-29T10:20:00Z',
    };

    const parsed = formatCompactRunHeadline(rawHoldRun);
    expect(parsed.headline).toContain('大合并修复 (10/10 分片 · 50 项)');
    expect(parsed.headline).not.toContain('command_error:');
    expect(parsed.detail).toContain('command_error:go -C host test');

    const so = makeBaseSelfOpt({
      projectConfig: {
        ...makeBaseSelfOpt().projectConfig!,
        updatedAt: '2026-12-30T01:00:00Z',
        roleExecutors: {
          scanner: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high' },
        },
      },
      optimizationRuns: [rawHoldRun],
      optimizationFindings: [
        {
          id: 'pof_locked_1',
          projectId: 'proj_cc',
          canonicalRepoKey: 'cc-agent',
          sourceRunId: 'run_d',
          auditDimension: 'ui-ux',
          surface: 'ui_ux',
          severity: 'high',
          title: '提案已锁定的问题项',
          description: 'desc',
          evidence: 'ev',
          filePaths: ['apps/web/src/App.tsx'],
          disposalTrack: 'ui_review_card',
          status: 'in_progress',
          claimedRunId: 'por_hold_test',
          resolvedRunId: null,
          resolvedCommitSha: null,
          attemptCount: 1,
          lastError: null,
          createdAt: '2026-12-29T09:00:00Z',
          updatedAt: '2026-12-29T09:00:00Z',
        },
      ],
      findingsSummary: {
        total: 194,
        open: 44,
        inProgress: 150,
        activeInProgress: 0,
        pendingReview: 150,
        resolved: 0,
        dismissed: 0,
        openBySurface: { ui_ux: 44, cloud: 0, host: 0, tests: 0, boundary: 0 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);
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

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    // Collapsed proposal header uses concise human headline without raw CLI string
    const headStrong = container.querySelector(
      '[data-testid="opt-proposal-card-por_hold_test"] .cc-so-review-head strong',
    )!;
    expect(headStrong.textContent).toContain('大合并修复 (10/10 分片 · 50 项)');
    expect(headStrong.textContent).not.toContain('command_error:');

    // Settled 100%-passed Mega-Batch shards and config-diff details are collapsed (<details> not open) by default
    const megaDetails = container.querySelector<HTMLDetailsElement>(
      'details[data-testid="six-role-mega-shards-strip"]',
    )!;
    expect(megaDetails).toBeTruthy();
    expect(megaDetails.open).toBe(false);

    const cfgDetails = container.querySelector<HTMLDetailsElement>(
      '[data-testid="six-role-current-config-diff"] details',
    )!;
    expect(cfgDetails).toBeTruthy();
    expect(cfgDetails.open).toBe(false);

    // Explore tab: Problem Pool header must NOT falsely claim "修复中 150" when activeInProgress === 0
    const exploreTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('功能树与问题池')) as HTMLButtonElement;
    await act(async () => {
      exploreTab.click();
    });
    const backlogHead = container.querySelector('.cc-so-backlog-head')!;
    expect(backlogHead.textContent).not.toContain('修复中 150');
  });

  it('enforces Vertical Rail Discipline (H16-H17): keeps narrow-rail FeatureTree nodes collapsed as compact directory rows even when child L3 slices are running, expanding details only on click', async () => {
    const { FeatureTreePanel } = await import('./FeatureTreePipelinePanels');
    const runningTree = {
      projectId: 'proj_cc',
      summary: {
        sourceKind: 'builtin' as const,
        totalDomains: 1,
        totalModules: 2,
        totalNodes: 4,
        coveredNodes: 2,
        unscannedNodes: 2,
        healthyCooldownNodes: 0,
        needsAttentionNodes: 1,
        consolidateArchNodes: 0,
        runningNodes: 1,
        totalMicroSpecs: 2,
        verifiedMicroSpecs: 1,
        coveragePercent: 50,
        recommendedNextNodeKey: 'workspace.sidebar',
        recommendedNextNodeTitle: 'V6 三层侧栏',
        recommendedReason: '冷区优先',
      },
      domains: [
        {
          domainKey: 'workspace',
          domainTitle: '1. 工作台与高频对话交互',
          domainOrder: 1,
          totalNodes: 4,
          coveredNodes: 2,
          healthyCooldownNodes: 0,
          needsAttentionNodes: 1,
          consolidateArchNodes: 0,
          runningNodes: 1,
          openFindingsCount: 2,
          recentErrorSignals: 1,
          nodes: [
            {
              id: 'fn_1',
              projectId: 'proj_cc',
              nodeKey: 'workspace.sidebar',
              domainKey: 'workspace',
              domainTitle: '1. 工作台与高频对话交互',
              domainOrder: 1,
              nodeOrder: 1,
              title: 'V6 三层侧栏、项目树与移动端 5 槽导航',
              description: '长描述文本在默认目录态应折叠收纳',
              sourceKind: 'builtin' as const,
              defaultTrack: 'ui_review_card' as const,
              webPaths: ['apps/web/src/features/workbench/ThreadSidebar.tsx'],
              cloudPaths: [],
              hostPaths: [],
              testSuites: [],
              userScenarios: [],
              healthStatus: 'running' as const,
              healthScore: 90,
              scanCount: 1,
              repairCount: 0,
              consecPatchCount: 0,
              openFindingsCount: 0,
              recentErrorSignals: 1,
              cooldownUntil: null,
              inCooldown: false,
              lastScannedAt: null,
              lastRunId: null,
              lastSummary: '超长历史结论段落不应在默认目录态把左栏撑成数千像素长卷',
              updatedAt: '2026-12-30T00:00:00Z',
              children: [
                {
                  id: 'fn_1_1',
                  projectId: 'proj_cc',
                  nodeKey: 'workspace.sidebar.s1',
                  parentNodeKey: 'workspace.sidebar',
                  depth: 3 as const,
                  domainKey: 'workspace',
                  domainTitle: '1. 工作台与高频对话交互',
                  domainOrder: 1,
                  nodeOrder: 1,
                  title: '子切片 S1',
                  description: 'L3 描述',
                  sourceKind: 'builtin' as const,
                  defaultTrack: 'ui_review_card' as const,
                  webPaths: [],
                  cloudPaths: [],
                  hostPaths: [],
                  testSuites: [],
                  userScenarios: [],
                  healthStatus: 'running' as const,
                  healthScore: 90,
                  scanCount: 1,
                  repairCount: 0,
                  consecPatchCount: 0,
                  openFindingsCount: 0,
                  recentErrorSignals: 0,
                  cooldownUntil: null,
                  inCooldown: false,
                  lastScannedAt: null,
                  lastRunId: null,
                  lastSummary: '',
                  updatedAt: '2026-12-30T00:00:00Z',
                },
              ],
            },
          ],
        },
      ],
    };

    await act(async () => {
      root.render(
        <FeatureTreePanel
          featureTree={runningTree}
          busyKey={null}
          hasActiveRun
          onRunNextAuto={vi.fn().mockResolvedValue(undefined)}
          onRunDomain={vi.fn().mockResolvedValue(undefined)}
          onRunNode={vi.fn().mockResolvedValue(undefined)}
          onSyncTree={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const nodeEl = container.querySelector('[data-testid="feature-node-workspace.sidebar"]')!;
    expect(nodeEl.getAttribute('data-running')).toBe('true');
    const detailsEl = nodeEl.querySelector<HTMLDetailsElement>('details.cc-so-tree-node-details')!;
    // Must stay closed by default even while running, showing inline "运行中" pill on summary
    expect(detailsEl.open).toBe(false);
    expect(container.querySelector('[data-testid="feature-sub-slices-workspace.sidebar"]')).toBeNull();
    expect(detailsEl.querySelector('summary')?.textContent).toContain('运行中');

    // Clicking summary expands details on demand; clicking again collapses cleanly
    const summaryEl = detailsEl.querySelector<HTMLElement>('summary.cc-so-tree-node-summary')!;
    await act(async () => {
      summaryEl.click();
    });
    expect(detailsEl.open).toBe(true);
    await act(async () => {
      summaryEl.click();
    });
    expect(detailsEl.open).toBe(false);
  });

  it('enforces Run & Pipeline Density Diet (H18-H20): keeps settled stage detail & history gate/file drawers collapsed by default, strips raw enum codes & command_error from surfaces, and toggles stage detail on demand', async () => {
    const settledRun = {
      id: 'por_settled_26',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      candidateTaskId: 't_settled_26',
      sessionId: 'ses_26',
      auditDimension: 'web-visible-ui-ux',
      featureNodeKey: 'workspace.sidebar-navigation',
      featureNodeTitle: 'V6 三层桌面侧栏、会话置顶归档与滚动角标收敛',
      branchName: 'evo/round-26',
      worktreePath: '/tmp/wt-26',
      harness: 'codex',
      channelId: null,
      model: 'gpt-6.2-sol',
      usedFallback: true,
      status: 'merged_manual',
      disposalPolicy: 'review_card' as const,
      touchedFilesCount: 61,
      additions: 4107,
      deletions: 1166,
      mergedCommitSha: '184f54e9',
      summary:
        '已完成 11/11 个大合并并行修复分片（共 43 项，61 文件），但在阶段 tester 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：验证器执行基础设施异常 (command_error:pnpm --filter @cc-agent/cloud exec vitest run test/codex-quota-metadata.test.ts), 已零丢弃保留大合并 Worktree 待人工检视/复验',
      stages: [
        { role: 'scanner' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-6.2-sol', durationMs: 475_000, verdict: 'NEEDS_OPTIMIZATION' },
        { role: 'architect' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-6.2-sol', usedFallback: true, durationMs: 515_000, verdict: 'bug_boundary:MEGA_11' },
        { role: 'implementer' as const, status: 'passed' as const, round: 0, harness: 'codex', model: 'gpt-6.2-sol', durationMs: 4_182_000, verdict: 'TOUCHED_57_FILES' },
        { role: 'reviewer' as const, status: 'passed' as const, round: 0, harness: 'droid', model: 'deepseek-v4.1-flash-1214', durationMs: 880_000, verdict: 'PASS' },
        {
          role: 'tester' as const,
          status: 'failed' as const,
          round: 0,
          harness: 'droid',
          model: 'deepseek-v4.1-flash-1214',
          durationMs: 1_276_000,
          verdict: 'INFRA_ERROR',
          summary:
            '验证器执行基础设施异常 (command_error:pnpm --filter @cc-agent/cloud exec vitest run test/codex-quota-metadata.test.ts), 已零丢弃保留大合并 Worktree 待人工检视/复验',
        },
        { role: 'evolver' as const, status: 'skipped' as const, round: 0 },
      ],
      gateReport: {
        gate1Diff: { passed: true, touchedFiles: ['apps/web/src/features/workbench/ThreadSidebar.tsx'] },
        gate2Invariants: { passed: true, violations: [] },
        gate3Budget: { passed: true },
        gate4Verifiers: { passed: false, results: [] },
      },
      createdAt: '2026-12-30T06:33:00Z',
      completedAt: '2026-12-30T08:10:00Z',
    };

    const so = makeBaseSelfOpt({
      optimizationRuns: [settledRun],
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);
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

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const pipeEl = container.querySelector('[data-testid="optimization-six-role-pipeline"]')!;
    // H19: No raw uppercase backend enum tokens on the 6 step buttons
    expect(pipeEl.textContent).not.toContain('NEEDS_OPTIMIZATION');
    expect(pipeEl.textContent).not.toContain('bug_boundary:MEGA_11');
    expect(pipeEl.textContent).not.toContain('TOUCHED_57_FILES');
    expect(pipeEl.textContent).not.toContain('INFRA_ERROR');

    // H20: Settled merged_manual snapshot starts with stage detail collapsed
    expect(container.querySelector('[data-testid="six-role-stage-detail"]')).toBeNull();

    // Clicking tester step opens human-translated verdict & folds command_error inside inline diagnostic details
    const testerStep = container.querySelector<HTMLButtonElement>('[data-testid="six-role-step-tester"]')!;
    await act(async () => {
      testerStep.click();
    });
    const detailEl = container.querySelector('[data-testid="six-role-stage-detail"]')!;
    expect(detailEl).toBeTruthy();
    expect(detailEl.textContent).toContain('验证环境异常');
    expect(detailEl.textContent).not.toContain('INFRA_ERROR');
    const diagDetails = detailEl.querySelector<HTMLDetailsElement>('details.cc-so-inline-diag')!;
    expect(diagDetails).toBeTruthy();
    expect(diagDetails.open).toBe(false);

    // Clicking tester step again collapses stage detail on settled runs
    await act(async () => {
      testerStep.click();
    });
    expect(container.querySelector('[data-testid="six-role-stage-detail"]')).toBeNull();

    // H19: History row keeps gate badges & file chips inside collapsed details drawer by default
    const histRow = container.querySelector('[data-testid="opt-run-row-por_settled_26"]')!;
    const histDetails = histRow.querySelector<HTMLDetailsElement>('details.cc-so-history-details')!;
    expect(histDetails.open).toBe(false);
    expect(histRow.querySelector('.cc-so-history-title')?.textContent).not.toContain('command_error:');
  });

  it('enforces Learnings Review Diet & Zero Vertical Crush (H21-H22): paginates >12 rows, folds Markdown previews into collapsed details by default, avoids per-row primary CTA pollution, and keeps batch select across all matching rows', async () => {
    const fifteenRules = Array.from({ length: 15 }, (_, idx) => ({
      id: `lrn_diet_${idx + 1}`,
      scope: 'project' as const,
      projectId: 'proj_cc',
      hostId: 'host_mac',
      sourceTaskId: null,
      sourceSessionId: null,
      kind: 'rule' as const,
      category: 'project_rule' as const,
      status: 'proposed' as const,
      slug: `rule-diet-${idx + 1}`,
      title: `跨主机落盘目标选择一致性规范 #${idx + 1}`,
      targetPath: `.agents/rules/rule-diet-${idx + 1}.md`,
      problemSummary: '跨主机落盘未做前后端双端校验',
      rootCause: '目标选择器未共享约束',
      fixSummary: '前后端统一校验宿主机在线态与项目归属',
      contentMarkdown: '# Rule Preview\n- Enforce dual-side validation.',
      confidence: 88,
      appliedAt: null,
      createdAt: '2026-12-30T08:00:00Z',
      updatedAt: '2026-12-30T08:00:00Z',
    }));

    const so = makeBaseSelfOpt();
    vi.spyOn(learningsApi, 'list').mockResolvedValue({
      items: fifteenRules,
      resident: {
        provisioned: true,
        project: so.project,
        task: so.task,
        automation: so.automation,
        nextAuditDimension: so.nextAuditDimension,
        learningCounts: { applied: 0, proposed: 15, archived: 0, total: 15 },
      },
    });
    vi.spyOn(learningsApi, 'getSelfOptimization').mockResolvedValue(so);

    await act(async () => {
      root.render(
        <AutomationsUsagePage
          projects={[]}
          initialTab="self_optimize"
          onOpenTask={vi.fn()}
        />,
      );
    });

    const learnSubTab = Array.from(
      container.querySelectorAll('[data-testid="self-opt-subtabs"] button[role="tab"]'),
    ).find((b) => b.textContent?.includes('规范与技能')) as HTMLButtonElement;
    await act(async () => {
      learnSubTab.click();
    });

    // Default page caps at 12 rows with expand button
    expect(container.querySelectorAll('[data-testid^="project-learning-card-"]')).toHaveLength(12);
    const firstRow = container.querySelector('[data-testid="project-learning-card-lrn_diet_1"]')!;
    // No findings-list triage-title-wrap class collision; Markdown details closed by default
    expect(firstRow.querySelector('.cc-so-triage-title-wrap')).toBeNull();
    const details = firstRow.querySelector<HTMLDetailsElement>('details.cc-so-learning-details')!;
    expect(details.open).toBe(false);
    // Single-row apply button uses non-primary outline variant (zero primary CTA wall)
    const applyBtn = Array.from(firstRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('应用到仓库'),
    )!;
    expect(applyBtn.className).not.toContain('cc-btn-primary');

    // Select-all still selects all 15 filtered items across pages so batch apply is 1-click
    const selectAll = container.querySelector<HTMLInputElement>(
      'input[aria-label="全选当前项目规范列表"]',
    )!;
    await act(async () => {
      selectAll.click();
    });
    const batchBar = container.querySelector('[data-testid="project-learnings-batch-bar"]')!;
    expect(batchBar.textContent).toContain('已选 15 条');
    expect(batchBar.textContent).toContain('批量应用到仓库 (15)');
  });
});
