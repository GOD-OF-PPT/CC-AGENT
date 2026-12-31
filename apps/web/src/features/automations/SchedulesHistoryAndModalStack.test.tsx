// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmModal, hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import {
  approvalsApi,
  automationsApi,
  learningsApi,
  modelChannelsApi,
  modelsApi,
  usageApi,
  type AutomationItem,
  type CcAgentSelfOptimizationStatus,
  type FoundationStatus,
  type HostItem,
  type LearningItem,
  type LearningRevisionItem,
  type ProjectItem,
  type ProjectOptimizationRunDiffResponse,
  type ProjectOptimizationRunItem,
  type TaskItem,
} from '../../lib/api';
import {
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
  hasVisibleChildPopover,
  isTopmostModalContainer,
  useModalFocus,
} from '../../lib/useModalFocus';
import { AutomationsUsagePage } from './AutomationsUsagePage';
import {
  hasRawMachineDiagnostic,
  humanizeAutomationDiagnostic,
} from './automationDiagnostics';
import {
  FoundationLearningsList,
  type FoundationFilter,
  type FoundationLearningsListProps,
} from './selfopt/FoundationLearningsList';
import {
  SelfOptPipelineAndHistory,
  type SelfOptPipelineAndHistoryProps,
} from './selfopt/SelfOptPipelineAndHistory';
import {
  SelfOptProjectLearnings,
  type SelfOptProjectLearningsProps,
} from './selfopt/SelfOptProjectLearnings';
import { EMPTY_SELF_OPT_BUSY, type SelfOptBusyScopes } from './selfopt/types';

const NOW_ISO = '2026-12-28T16:30:00.000Z';

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    keyCode?: number;
    isComposing?: boolean;
    shiftKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shiftKey ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  if (opts.isComposing !== undefined) {
    Object.defineProperty(ev, 'isComposing', { value: opts.isComposing });
  }
  target.dispatchEvent(ev);
  return ev;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushRaf(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'host_mac',
    name: 'MacBook-Pro',
    os: 'darwin',
    arch: 'arm64',
    version: '0.5.0',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 1,
    metrics: {},
    clis: [{ kind: 'codex', installed: true, credentialPresent: true }],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'proj_cc',
    hostId: 'host_mac',
    name: 'CC-AGENT',
    repoPath: '/repos/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeAutomation(overrides: Partial<AutomationItem> = {}): AutomationItem {
  return {
    id: 'auto_1',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    name: '每日巡检任务',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    mode: 'task',
    workflowId: null,
    targetTaskId: null,
    prompt: '执行例行巡检',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    offlinePolicy: 'queue',
    enabled: true,
    lastRunAt: NOW_ISO,
    runCount: 2,
    ...overrides,
  };
}

function makeLearning(overrides: Partial<LearningItem> = {}): LearningItem {
  const id = overrides.id ?? 'learn_1';
  return {
    id,
    scope: 'global',
    category: 'persona_style',
    projectId: null,
    hostId: 'host_mac',
    sourceTaskId: null,
    sourceSessionId: null,
    kind: 'rule',
    status: 'proposed',
    slug: `slug-${id}`,
    title: `规则条目 ${id}`,
    targetPath: '~/.agents/rules/style.md',
    problemSummary: `现象描述 ${id}`,
    rootCause: `根因 ${id}`,
    fixSummary: `修复摘要 ${id}`,
    contentMarkdown: `- 规范正文 ${id}\n- 约束 2`,
    confidence: 92,
    hitCount: 2,
    evidence: [],
    currentRevisionId: `rev_cur_${id}`,
    injectionTier: 'turn1_core',
    utilityScore: 0.85,
    declarativeCheck: { kind: 'regex', pattern: 'ok' },
    appliedAt: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeOptimizationRun(
  overrides: Partial<ProjectOptimizationRunItem> = {},
): ProjectOptimizationRunItem {
  const id = overrides.id ?? 'run_1';
  return {
    id,
    projectId: 'proj_cc',
    hostId: 'host_mac',
    candidateTaskId: `t-sb-${id}`,
    sessionId: `s-sb-${id}`,
    auditDimension: 'ui-ux',
    branchName: `cc-opt/${id}`,
    worktreePath: `/tmp/wt-${id}`,
    harness: 'codex',
    channelId: null,
    model: 'gpt-5.4',
    usedFallback: false,
    status: 'review_ready',
    disposalPolicy: 'review_card',
    touchedFilesCount: 2,
    additions: 18,
    deletions: 4,
    gateReport: {
      gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
      gate2Invariants: { passed: true, violations: [] },
      gate3Budget: { passed: true },
      gate4Verifiers: { passed: true, results: [] },
    },
    summary: `优化提案 ${id}`,
    mergedCommitSha: null,
    createdAt: NOW_ISO,
    completedAt: NOW_ISO,
    ...overrides,
  };
}

function makeFoundationStatus(
  overrides: Partial<FoundationStatus> = {},
): FoundationStatus {
  return {
    config: {
      hostId: 'host_mac',
      hostName: 'MacBook-Pro',
      hostOnline: true,
      harness: 'codex',
      channelId: null,
      channelName: null,
      model: 'gpt-5.4',
      effort: 'high',
      fallbackExecutors: [],
      autoPoolFallbackEnabled: true,
      autoRefineEnabled: true,
      autoInjectProjects: true,
      lastRefinedAt: NOW_ISO,
      lastRefineStatus: 'completed',
      lastRefineNote: 'ok',
      updatedAt: NOW_ISO,
    },
    rotationChain: {
      fallbackExecutors: [],
      autoPoolFallbackEnabled: true,
      slots: [],
      effectiveNext: null,
    },
    automation: {
      id: 'auto_found_1',
      name: '底座定时洗炼',
      cronExpr: '0 * * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      runCount: 3,
      lastRunAt: NOW_ISO,
      lastRunStatus: 'woken',
      lastRunNote: 'ok',
    },
    recentRuns: [],
    globalCounts: {
      personaStyle: 1,
      expressionDefect: 1,
      defectGuardrail: 0,
      portableSkill: 0,
      total: 2,
    },
    episodeCounts: { pending: 0, distilled: 2, skipped: 0, total: 2 },
    aiRefinement: {
      running: false,
      sessionId: null,
      pendingHighSignalCount: 0,
      lastRunAt: NOW_ISO,
      lastStatus: 'completed',
      lastExecutor: null,
    },
    autoInjectedProjectCount: 2,
    ...overrides,
  };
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
      pinnedAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    automation: {
      id: 'auto_opt_1',
      name: 'CC-AGENT 6 维巡检',
      cronExpr: '0 */6 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      runCount: 4,
      lastRunAt: NOW_ISO,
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
      personaStyleCount: 1,
      expressionDefectCount: 1,
      defectGuardrailCount: 0,
      portableSkillCount: 0,
      totalFoundationCount: 2,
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
      invariants: {
        coChangePairs: [],
        forbiddenPatterns: [],
        budget: { maxTouchedFiles: 5, maxNetAdditions: 400 },
      },
      hotspotSummary: {
        commitsAnalyzed: 10,
        topDirectories: [],
        topFiles: [],
        synthesizedAt: null,
      },
      failureBlacklistCount: 0,
      rotationCursor: 0,
      lastSynthesizedAt: null,
      updatedAt: NOW_ISO,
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
      openBySeverity: { high: 0, medium: 0, low: 0 },
      openPoisonedCount: 0,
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
        autoMergedCount: 0,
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

function makePipelineProps(
  overrides: Partial<SelfOptPipelineAndHistoryProps> = {},
): SelfOptPipelineAndHistoryProps {
  return {
    selfOptStatus: makeBaseSelfOpt(),
    projectName: 'CC-AGENT',
    isResidentProject: true,
    hostOffline: false,
    hasActiveOptRun: false,
    pendingReviewRuns: [],
    optimizationRuns: [makeOptimizationRun({ id: 'run_rev_1' })],
    optRunFilter: 'all',
    showAllOptRuns: false,
    expandedDiffRunId: null,
    loadingDiffRunId: null,
    rejectNoteByRunId: {},
    showHistoryRejectNoteRunId: null,
    quickFeedback: '',
    busyScopes: { ...EMPTY_SELF_OPT_BUSY },
    optTaskId: 't-evo-1',
    optTaskStatus: 'idle',
    formatRunStatus: (s) => s,
    onChangeOptRunFilter: vi.fn(),
    onToggleShowAllOptRuns: vi.fn(),
    onToggleDiff: vi.fn(),
    renderDiffBox: (id) => <div data-testid={`diff-box-${id}`}>diff {id}</div>,
    onJumpToProposal: vi.fn(),
    onSetShowHistoryRejectNoteRunId: vi.fn(),
    onChangeRejectNote: vi.fn(),
    onDisposeRun: vi.fn(),
    onChangeQuickFeedback: vi.fn(),
    onSubmitQuickFeedback: vi.fn(),
    onOpenTask: vi.fn(),
    onOpenConfig: vi.fn(),
    ...overrides,
  };
}

function mockAutomationsPageApis(opts?: {
  autos?: AutomationItem[];
  runs?: Array<{
    id: string;
    automationId: string;
    taskId: string | null;
    status: string;
    note: string | null;
    triggeredAt: string;
  }>;
  learnings?: LearningItem[];
  foundation?: FoundationStatus;
  selfOpt?: CcAgentSelfOptimizationStatus;
}) {
  const so = opts?.selfOpt ?? makeBaseSelfOpt();
  const found = opts?.foundation ?? makeFoundationStatus();

  vi.spyOn(automationsApi, 'list').mockResolvedValue({
    items: opts?.autos ?? [],
    recentRuns: opts?.runs ?? [],
  });
  vi.spyOn(usageApi, 'summary').mockResolvedValue({
    disclaimer: 'est',
    totals: { sessions: 0, inputTokens: 0, outputTokens: 0, imageCalls: 0, rateLimits: 0 },
    byHarness: [],
  } as never);
  vi.spyOn(usageApi, 'subscriptions').mockResolvedValue({
    generatedAt: NOW_ISO,
    summary: {
      activeSubscriptions: 0,
      constrainedCount: 0,
      fastBurnCount: 0,
      tightest5h: null,
      tightestWeekly: null,
      earliestProjectedExhaustion: null,
      window5hTotalEquivalentUsd: 0,
      window5hTotalTokens: 0,
      weeklyTotalEquivalentUsd: 0,
      weeklyTotalTokens: 0,
      overallAvgDecodeTps: null,
      overallPeakDecodeTps: null,
      overallAvgTtftMs: null,
      estimatedMonthlySubscriptionFeeUsd: 0,
      projectedMonthlyEquivalentUsd: 0,
      valueRoiMultiplier: null,
      totalPlanWeeklyCapacityUsd: 0,
      totalPlanWeeklyRemainingUsd: 0,
    },
    items: [],
    hourly5hTimeline: [],
    daily7dTimeline: [],
    planCatalog: [],
  });
  vi.spyOn(usageApi, 'analytics').mockResolvedValue({
    disclaimer: 'est',
    range: { from: NOW_ISO, to: NOW_ISO, granularity: 'day' },
    totals: {
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cacheHitRate: 0,
      actualCostUsd: 0,
      equivalentCostUsd: 0,
      subscriptionEquivalentUsd: 0,
      tasks: 0,
      sessions: 0,
      turns: 0,
      exactTurns: 0,
      estimatedTurns: 0,
      avgTokensPerTurn: 0,
      rateLimits: 0,
      imageCalls: 0,
    },
    series: [],
    byHarness: [],
    byChannel: [],
    byModel: [],
    byProject: [],
    byHost: [],
    byOrchestration: [],
    byRole: [],
    topTasks: [],
  });
  vi.spyOn(usageApi, 'pricing').mockResolvedValue({
    defaults: [],
    overrides: [],
  } as never);
  vi.spyOn(modelsApi, 'list').mockResolvedValue({ items: [] });
  vi.spyOn(modelChannelsApi, 'list').mockResolvedValue({ items: [] });
  vi.spyOn(learningsApi, 'episodes').mockResolvedValue({
    items: [],
    counts: { pending: 0, distilled: 0, skipped: 0, total: 0 },
  });
  vi.spyOn(learningsApi, 'list').mockResolvedValue({
    items: opts?.learnings ?? [],
    foundation: found,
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
  vi.spyOn(approvalsApi, 'decide').mockResolvedValue({ ok: true } as never);
}

describe('Round 13 Milestone 5 Kickoff: Schedules, History, Learnings & Modal Stack Boundaries', () => {
  const activeRoots: Root[] = [];

  const mountRoot = (el: HTMLElement): Root => {
    const r = createRoot(el);
    activeRoots.push(r);
    return r;
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    while (activeRoots.length > 0) {
      const r = activeRoots.pop()!;
      try {
        act(() => r.unmount());
      } catch {
        // already unmounted
      }
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
  });

  // =========================================================================
  // 1. useModalFocus.ts shared modal-stack & popover boundaries (WS1 + B1)
  // =========================================================================
  describe('1. useModalFocus.ts shared modal-stack & popover boundaries', () => {
    it('returns true for standalone page (!ownLayer) when 0 visible overlays exist, false when 1+ visible overlays mount, and ignores hidden/inert overlays', () => {
      const pageRoot = document.createElement('div');
      pageRoot.innerHTML = '<button type="button">页面内容</button>';
      document.body.appendChild(pageRoot);

      // 0 overlays -> standalone page is topmost
      expect(isTopmostModalContainer(pageRoot)).toBe(true);

      // 1 visible .v3-modal-backdrop -> fixes old allLayers.length <= 1 bug!
      const singleBackdrop = document.createElement('div');
      singleBackdrop.className = 'v3-modal-backdrop';
      document.body.appendChild(singleBackdrop);
      expect(isTopmostModalContainer(pageRoot)).toBe(false);
      singleBackdrop.remove();
      expect(isTopmostModalContainer(pageRoot)).toBe(true);

      // 1 visible standalone [role="dialog"][aria-modal="true"]
      const singleDialog = document.createElement('div');
      singleDialog.setAttribute('role', 'dialog');
      singleDialog.setAttribute('aria-modal', 'true');
      document.body.appendChild(singleDialog);
      expect(isTopmostModalContainer(pageRoot)).toBe(false);
      singleDialog.remove();

      // 1 visible ConfirmModal mounted via React portal
      const modalHost = document.createElement('div');
      document.body.appendChild(modalHost);
      const root = mountRoot(modalHost);
      act(() => {
        root.render(
          <ConfirmModal
            open
            title="确认操作"
            description="测试单层 ConfirmModal 遮蔽独立页面"
            onCancel={vi.fn()}
            onConfirm={vi.fn()}
          />,
        );
      });
      expect(isTopmostModalContainer(pageRoot)).toBe(false);
      act(() => {
        root.render(
          <ConfirmModal
            open={false}
            title="确认操作"
            description="测试关闭"
            onCancel={vi.fn()}
            onConfirm={vi.fn()}
          />,
        );
      });
      expect(isTopmostModalContainer(pageRoot)).toBe(true);

      // Hidden / aria-hidden / inert overlays are ignored
      const hiddenDisplay = document.createElement('div');
      hiddenDisplay.className = 'v3-modal-backdrop';
      hiddenDisplay.style.display = 'none';
      document.body.appendChild(hiddenDisplay);

      const hiddenAttr = document.createElement('div');
      hiddenAttr.setAttribute('role', 'dialog');
      hiddenAttr.setAttribute('aria-modal', 'true');
      hiddenAttr.setAttribute('hidden', '');
      document.body.appendChild(hiddenAttr);

      const ariaHidden = document.createElement('div');
      ariaHidden.className = 'v3-modal-backdrop';
      ariaHidden.setAttribute('aria-hidden', 'true');
      document.body.appendChild(ariaHidden);

      const inertWrap = document.createElement('div');
      inertWrap.setAttribute('inert', '');
      const inertDialog = document.createElement('div');
      inertDialog.setAttribute('role', 'dialog');
      inertDialog.setAttribute('aria-modal', 'true');
      inertWrap.appendChild(inertDialog);
      document.body.appendChild(inertWrap);

      expect(isTopmostModalContainer(pageRoot)).toBe(true);

      // Hidden pageRoot itself returns false
      pageRoot.style.display = 'none';
      expect(isTopmostModalContainer(pageRoot)).toBe(false);
    });

    it('never collapses nested child [role="dialog"][aria-modal="true"] at equal z-index (B1) while still collapsing a non-dialog backdrop own inner dialog card', () => {
      // Case A: Nested child dialog inside an already-dialog backdrop at equal z-index
      const dialogBackdrop = document.createElement('div');
      dialogBackdrop.className = 'v3-modal-backdrop';
      dialogBackdrop.setAttribute('role', 'dialog');
      dialogBackdrop.setAttribute('aria-modal', 'true');
      dialogBackdrop.style.zIndex = '100';

      const parentCard = document.createElement('div');
      parentCard.className = 'v3-modal-card';
      dialogBackdrop.appendChild(parentCard);

      const nestedChild = document.createElement('div');
      nestedChild.setAttribute('role', 'dialog');
      nestedChild.setAttribute('aria-modal', 'true');
      nestedChild.style.zIndex = '100';
      parentCard.appendChild(nestedChild);
      document.body.appendChild(dialogBackdrop);

      expect(isTopmostModalContainer(parentCard)).toBe(false);
      expect(isTopmostModalContainer(dialogBackdrop)).toBe(false);
      expect(isTopmostModalContainer(nestedChild)).toBe(true);
      dialogBackdrop.remove();

      // Case B: Nested child dialog inside a non-dialog backdrop's own semantic dialog card at equal z-index
      const nonDialogBackdrop = document.createElement('div');
      nonDialogBackdrop.className = 'v3-modal-backdrop';
      nonDialogBackdrop.style.zIndex = '100';

      const ownCardDialog = document.createElement('div');
      ownCardDialog.setAttribute('role', 'dialog');
      ownCardDialog.setAttribute('aria-modal', 'true');
      nonDialogBackdrop.appendChild(ownCardDialog);

      const deepChildDialog = document.createElement('div');
      deepChildDialog.setAttribute('role', 'dialog');
      deepChildDialog.setAttribute('aria-modal', 'true');
      ownCardDialog.appendChild(deepChildDialog);
      document.body.appendChild(nonDialogBackdrop);

      expect(isTopmostModalContainer(nonDialogBackdrop)).toBe(false);
      expect(isTopmostModalContainer(ownCardDialog)).toBe(false);
      expect(isTopmostModalContainer(deepChildDialog)).toBe(true);

      // Case C: Removing deepChildDialog leaves non-dialog backdrop wrapping ONLY its own inner dialog card -> collapses cleanly!
      deepChildDialog.remove();
      expect(isTopmostModalContainer(nonDialogBackdrop)).toBe(true);
      expect(isTopmostModalContainer(ownCardDialog)).toBe(true);
      nonDialogBackdrop.remove();

      // Case D: Non-dialog backdrop with its own inner semantic dialog card nested INSIDE an outer dialog
      const outerDialog = document.createElement('div');
      outerDialog.setAttribute('role', 'dialog');
      outerDialog.setAttribute('aria-modal', 'true');
      outerDialog.style.zIndex = '100';

      const innerBackdrop = document.createElement('div');
      innerBackdrop.className = 'v3-modal-backdrop';
      innerBackdrop.style.zIndex = '100';

      const innerCard = document.createElement('div');
      innerCard.setAttribute('role', 'dialog');
      innerCard.setAttribute('aria-modal', 'true');
      innerBackdrop.appendChild(innerCard);
      outerDialog.appendChild(innerBackdrop);
      document.body.appendChild(outerDialog);

      expect(isTopmostModalContainer(outerDialog)).toBe(false);
      expect(isTopmostModalContainer(innerBackdrop)).toBe(true);
      expect(isTopmostModalContainer(innerCard)).toBe(true);
    });

    it('detects same-layer and body-portaled popovers (.cc-so-split-menu / .cc-studio-select-menu), ignores lower-layer and background popovers, honors exclude, and keeps CHILD_DISMISSIBLE_POPOVER_SELECTOR unchanged', () => {
      // Exported selector contract unchanged: excludes .cc-so-split-menu, includes .cc-studio-select-menu
      expect(CHILD_DISMISSIBLE_POPOVER_SELECTOR).toContain('.cc-studio-select-menu');
      expect(CHILD_DISMISSIBLE_POPOVER_SELECTOR).not.toContain('.cc-so-split-menu');

      // Lower modal (z=100) + Higher modal (z=150) + Background page wrapper
      const bgPage = document.createElement('div');
      const bgPopover = document.createElement('div');
      bgPopover.className = 'cc-so-split-menu';
      bgPage.appendChild(bgPopover);
      document.body.appendChild(bgPage);

      const lowerModal = document.createElement('div');
      lowerModal.className = 'v3-modal-backdrop';
      lowerModal.style.zIndex = '100';
      const lowerSplit = document.createElement('div');
      lowerSplit.className = 'cc-so-split-menu';
      lowerModal.appendChild(lowerSplit);
      document.body.appendChild(lowerModal);

      const higherModal = document.createElement('div');
      higherModal.className = 'v3-modal-backdrop';
      higherModal.style.zIndex = '150';
      const higherCard = document.createElement('div');
      higherModal.appendChild(higherCard);
      document.body.appendChild(higherModal);

      // Higher modal ignores both lower-layer popover (z=100) and in-page background popover beneath open modal
      expect(hasVisibleChildPopover({ container: higherCard })).toBe(false);

      // Visible .cc-so-split-menu inside higher modal -> true
      const ownSplit = document.createElement('div');
      ownSplit.className = 'cc-so-split-menu';
      higherCard.appendChild(ownSplit);
      expect(hasVisibleChildPopover({ container: higherCard })).toBe(true);

      // exclude option suppresses the excluded popover
      expect(hasVisibleChildPopover({ container: higherCard, exclude: ownSplit })).toBe(false);

      // Hidden popover ignored
      ownSplit.style.display = 'none';
      expect(hasVisibleChildPopover({ container: higherCard })).toBe(false);
      ownSplit.remove();

      // Body-portaled .cc-studio-select-menu -> true for higher modal
      const portaledSelect = document.createElement('div');
      portaledSelect.className = 'cc-studio-select-menu';
      document.body.appendChild(portaledSelect);
      expect(hasVisibleChildPopover({ container: higherCard })).toBe(true);
      expect(hasVisibleChildPopover({ container: higherCard, exclude: portaledSelect })).toBe(false);
      portaledSelect.remove();

      // Standalone background page (no modals open) still sees its own in-page popover
      lowerModal.remove();
      higherModal.remove();
      expect(hasVisibleChildPopover({ container: bgPage })).toBe(true);
    });

    it('useModalFocus Escape respects visible [data-escape-trap="true"] and ignores hidden (display:none or [hidden]) traps', () => {
      const onClose = vi.fn();

      function TrapHarness({ trapMode }: { trapMode: 'visible' | 'display-none' | 'hidden-attr' }) {
        const cardRef = useRef<HTMLDivElement | null>(null);
        useModalFocus({
          open: true,
          containerRef: cardRef,
          onClose,
        });
        return (
          <div className="v3-modal-backdrop" role="dialog" aria-modal="true">
            <div ref={cardRef} tabIndex={-1} className="v3-modal-card">
              <button type="button">弹窗主按钮</button>
              <div
                data-escape-trap="true"
                style={trapMode === 'display-none' ? { display: 'none' } : undefined}
                hidden={trapMode === 'hidden-attr'}
              >
                内联拦截器
              </div>
            </div>
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Visible trap -> Escape yields, does NOT call onClose
      act(() => root.render(<TrapHarness trapMode="visible" />));
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onClose).not.toHaveBeenCalled();

      // display: none trap -> ignored, Escape closes modal
      act(() => root.render(<TrapHarness trapMode="display-none" />));
      act(() => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // [hidden] trap -> ignored, Escape closes modal
      act(() => root.render(<TrapHarness trapMode="hidden-attr" />));
      act(() => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });

  // =========================================================================
  // 2. SelfOptPipelineAndHistory.tsx boundaries (WS2)
  // =========================================================================
  describe('2. SelfOptPipelineAndHistory.tsx boundaries', () => {
    it('supports one-shot auto-focus without re-render steal, yields Escape to split menu / higher modal / ConfirmArm, restores trigger focus on Escape, and eliminates ghost Escape traps when filtered or collapsed', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const sevenRuns = Array.from({ length: 7 }, (_, i) =>
        makeOptimizationRun({
          id: `run_${i + 1}`,
          status: i === 6 ? 'review_ready' : 'merged_manual',
          auditDimension: 'ui-ux',
          gateReport: {
            gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
            gate2Invariants: { passed: true, violations: [] },
            gate3Budget: { passed: true },
            gate4Verifiers: { passed: true, results: [] },
          },
        }),
      );

      const onSetShowSpy = vi.fn();

      function HistoryHarness({
        initialFilter = 'all',
        initialShowAll = true,
        initialRejectRunId = null,
      }: {
        initialFilter?: 'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed';
        initialShowAll?: boolean;
        initialRejectRunId?: string | null;
      }) {
        const [optRunFilter, setOptRunFilter] = useState(initialFilter);
        const [showAllOptRuns, setShowAllOptRuns] = useState(initialShowAll);
        const [rejectId, setRejectId] = useState<string | null>(initialRejectRunId);
        const [notes, setNotes] = useState<Record<string, string>>({});
        const [fb, setFb] = useState('');
        return (
          <div>
            <button type="button" data-testid="filter-gate-failed" onClick={() => setOptRunFilter('gate_failed')}>
              切到门禁拦截
            </button>
            <button type="button" data-testid="filter-all" onClick={() => setOptRunFilter('all')}>
              切到全部
            </button>
            <button type="button" data-testid="collapse-runs" onClick={() => setShowAllOptRuns(false)}>
              收起前6条
            </button>
            <button type="button" data-testid="expand-runs" onClick={() => setShowAllOptRuns(true)}>
              展开全部
            </button>
            <button type="button" data-testid="rerender-fb" onClick={() => setFb((v) => `${v}!`)}>
              触发重渲染
            </button>
            <SelfOptPipelineAndHistory
              {...makePipelineProps({
                optimizationRuns: sevenRuns,
                optRunFilter,
                showAllOptRuns,
                showHistoryRejectNoteRunId: rejectId,
                rejectNoteByRunId: notes,
                quickFeedback: fb,
                onChangeOptRunFilter: setOptRunFilter,
                onToggleShowAllOptRuns: () => setShowAllOptRuns((v) => !v),
                onSetShowHistoryRejectNoteRunId: (id) => {
                  onSetShowSpy(id);
                  setRejectId(id);
                },
                onChangeRejectNote: (id, val) => setNotes((prev) => ({ ...prev, [id]: val })),
                onChangeQuickFeedback: setFb,
              })}
            />
          </div>
        );
      }

      await act(async () => {
        root.render(<HistoryHarness initialShowAll initialRejectRunId={null} />);
      });

      // Open reject box on run_7 -> one-shot auto-focus on input
      const rejectTrigger = container.querySelector<HTMLButtonElement>(
        'button[data-history-reject-trigger="run_7"]',
      )!;
      expect(rejectTrigger).toBeTruthy();
      await act(async () => {
        rejectTrigger.click();
      });
      const rejectInput = container.querySelector<HTMLInputElement>(
        '[data-testid="opt-history-reject-box-run_7"] input',
      )!;
      expect(rejectInput).toBeTruthy();
      expect(document.activeElement).toBe(rejectInput);

      // Move focus elsewhere & trigger unrelated re-render -> input does NOT steal focus back!
      const rerenderBtn = container.querySelector<HTMLButtonElement>('[data-testid="rerender-fb"]')!;
      rerenderBtn.focus();
      expect(document.activeElement).toBe(rerenderBtn);
      await act(async () => {
        rerenderBtn.click();
      });
      expect(document.activeElement).toBe(rerenderBtn);

      // Yield Escape to visible .cc-so-split-menu
      const splitMenu = document.createElement('div');
      splitMenu.className = 'cc-so-split-menu';
      document.body.appendChild(splitMenu);
      await act(async () => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(false);
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeTruthy();
      splitMenu.remove();

      // Yield Escape to higher modal dialog
      const higherModal = document.createElement('div');
      higherModal.setAttribute('role', 'dialog');
      higherModal.setAttribute('aria-modal', 'true');
      higherModal.style.zIndex = '150';
      document.body.appendChild(higherModal);
      await act(async () => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(false);
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeTruthy();
      higherModal.remove();

      // Yield Escape to armed ConfirmArm (丢弃沙箱)
      const discardBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="opt-run-row-run_7"] button'),
      ).find((b) => b.textContent?.includes('丢弃沙箱'))!;
      await act(async () => {
        discardBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      // First Escape disarmed ConfirmArm, reject box remains open
      expect(hasActiveConfirmArm()).toBe(false);
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeTruthy();

      // Now topmost & clean -> Escape closes reject box and restores focus to trigger
      onSetShowSpy.mockClear();
      await act(async () => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(onSetShowSpy).toHaveBeenCalledWith(null);
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeNull();
      await flushRaf();
      expect(document.activeElement).toBe(
        container.querySelector('button[data-history-reject-trigger="run_7"]'),
      );

      // Visibility-gated capture Escape: open reject box on run_7, then collapse showAllOptRuns -> NO ghost Escape trap!
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[data-history-reject-trigger="run_7"]')!
          .click();
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeTruthy();
      onSetShowSpy.mockClear();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="collapse-runs"]')!.click();
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeNull();
      await act(async () => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(false);
      });
      expect(onSetShowSpy).not.toHaveBeenCalled();

      // Expand back (reject box reappears because rejectId is still 'run_7'), then switch optRunFilter to 'gate_failed' -> NO ghost Escape trap!
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="expand-runs"]')!.click();
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeTruthy();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="filter-gate-failed"]')!.click();
      });
      expect(container.querySelector('[data-testid="opt-history-reject-box-run_7"]')).toBeNull();
      await act(async () => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(false);
      });
      expect(onSetShowSpy).not.toHaveBeenCalled();
    });

    it('guards busy disposal against Enter double-submit and Escape close (keeping data-escape-trap), auto-disarms discard & force-merge ConfirmArms, and enforces Gate 4 2-step danger force-merge with data-tip', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const onDisposeRun = vi.fn();
      const onSetShowReject = vi.fn();
      const onCloseOuterModal = vi.fn();

      const gate4FailedRun = makeOptimizationRun({
        id: 'run_g4_fail',
        status: 'review_ready',
        gateReport: {
          gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
          gate2Invariants: { passed: true, violations: [] },
          gate3Budget: { passed: true },
          gate4Verifiers: { passed: false, results: [{ command: 'vitest', ok: false, excerpt: '1 failed' }] },
        },
      });

      function BusyAndGate4Harness({ busyDisposeRun }: { busyDisposeRun: string | null }) {
        const modalCardRef = useRef<HTMLDivElement | null>(null);
        useModalFocus({
          open: true,
          containerRef: modalCardRef,
          onClose: onCloseOuterModal,
        });
        return (
          <div className="v3-modal-backdrop" role="dialog" aria-modal="true">
            <div ref={modalCardRef} tabIndex={-1} className="v3-modal-card">
              <SelfOptPipelineAndHistory
                {...makePipelineProps({
                  optimizationRuns: [gate4FailedRun],
                  showHistoryRejectNoteRunId: 'run_g4_fail',
                  rejectNoteByRunId: { run_g4_fail: '拒绝合并原因' },
                  busyScopes: { ...EMPTY_SELF_OPT_BUSY, disposeRun: busyDisposeRun },
                  onSetShowHistoryRejectNoteRunId: onSetShowReject,
                  onDisposeRun,
                })}
              />
            </div>
          </div>
        );
      }

      await act(async () => {
        root.render(<BusyAndGate4Harness busyDisposeRun={null} />);
      });

      const getMergeBtn = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('[data-testid="opt-run-row-run_g4_fail"] button'),
        ).find(
          (b) => b.textContent?.includes('一键合入主分支') || b.textContent?.includes('确认强制合入？'),
        )!;
      const getDiscardBtn = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('[data-testid="opt-run-row-run_g4_fail"] button'),
        ).find(
          (b) => b.textContent?.includes('丢弃沙箱') || b.textContent?.includes('确认丢弃？'),
        )!;

      // 1. Gate 4 failure triggers 2-step danger force-merge ConfirmArm with data-tip
      await act(async () => {
        getMergeBtn().click();
      });
      expect(onDisposeRun).not.toHaveBeenCalled();
      expect(hasActiveConfirmArm()).toBe(true);
      const armedMerge = getMergeBtn();
      expect(armedMerge.textContent).toContain('确认强制合入？');
      expect(armedMerge.className).toContain('cc-btn-danger');
      expect(armedMerge.getAttribute('data-tip')).toContain('含门禁告警或分叉');

      // Also arm discardConfirm before transitioning to busy
      await act(async () => {
        getDiscardBtn().click();
      });
      expect(getDiscardBtn().textContent).toContain('确认丢弃？');

      // 2. While busyScopes.disposeRun is truthy: both ConfirmArms auto-disarm, Enter does NOT double-submit, Escape does NOT close reject box or outer modal
      await act(async () => {
        root.render(<BusyAndGate4Harness busyDisposeRun="run_g4_fail" />);
      });
      expect(hasActiveConfirmArm()).toBe(false);

      const rejectBox = container.querySelector<HTMLElement>(
        '[data-testid="opt-history-reject-box-run_g4_fail"]',
      )!;
      expect(rejectBox.getAttribute('data-escape-trap')).toBe('true');

      const rejectInput = rejectBox.querySelector<HTMLInputElement>('input')!;
      await act(async () => {
        dispatchKeyDown(rejectInput, 'Enter');
        dispatchKeyDown(rejectInput, 'Escape');
        dispatchKeyDown(window, 'Escape');
      });
      expect(onDisposeRun).not.toHaveBeenCalled();
      expect(onSetShowReject).not.toHaveBeenCalled();
      expect(onCloseOuterModal).not.toHaveBeenCalled();

      // 3. Return to idle -> IME 229 Enter prevented without submitting, second click on Gate 4 merge executes merge
      await act(async () => {
        root.render(<BusyAndGate4Harness busyDisposeRun={null} />);
      });
      const idleInput = container.querySelector<HTMLInputElement>(
        '[data-testid="opt-history-reject-box-run_g4_fail"] input',
      )!;
      await act(async () => {
        const imeEv = dispatchKeyDown(idleInput, 'Enter', { keyCode: 229, isComposing: true });
        expect(imeEv.defaultPrevented).toBe(true);
      });
      expect(onDisposeRun).not.toHaveBeenCalled();

      // 2-step force merge confirm executes on 2nd click
      await act(async () => {
        getMergeBtn().click();
      });
      await act(async () => {
        getMergeBtn().click();
      });
      expect(onDisposeRun).toHaveBeenCalledTimes(1);
      expect(onDisposeRun).toHaveBeenCalledWith(gate4FailedRun, 'merge');
    });

    it('exposes aria-pressed on history filter buttons, aria-expanded on Diff/reject/expand toggles, and resets filter via filtered-empty 重置筛选 button', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const runs = Array.from({ length: 7 }, (_, i) =>
        makeOptimizationRun({
          id: `run_aria_${i + 1}`,
          status: i === 0 ? 'review_ready' : 'merged_manual',
          gateReport: {
            gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
            gate2Invariants: { passed: true, violations: [] },
            gate3Budget: { passed: true },
            gate4Verifiers: { passed: true, results: [] },
          },
        }),
      );

      const onChangeOptRunFilter = vi.fn();

      await act(async () => {
        root.render(
          <SelfOptPipelineAndHistory
            {...makePipelineProps({
              optimizationRuns: runs,
              optRunFilter: 'ui_ux',
              showAllOptRuns: false,
              expandedDiffRunId: 'run_aria_1',
              showHistoryRejectNoteRunId: 'run_aria_1',
              onChangeOptRunFilter,
            })}
          />,
        );
      });

      // aria-pressed on all 4 history filter buttons
      const filterGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="筛选沙箱执行记录"]',
      )!;
      const filterButtons = Array.from(filterGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(filterButtons).toHaveLength(4);
      expect(filterButtons.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'false',
        'true',
        'false',
        'false',
      ]);

      // aria-expanded on Diff toggle (open on run_aria_1, closed on run_aria_2), reject trigger (open), and expand-more toggle (closed)
      const row1 = container.querySelector<HTMLElement>('[data-testid="opt-run-row-run_aria_1"]')!;
      const row2 = container.querySelector<HTMLElement>('[data-testid="opt-run-row-run_aria_2"]')!;
      const diffBtn1 = Array.from(row1.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('变更 Diff'),
      )!;
      const diffBtn2 = Array.from(row2.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('变更 Diff'),
      )!;
      const rejectBtn1 = row1.querySelector<HTMLButtonElement>(
        'button[data-history-reject-trigger="run_aria_1"]',
      )!;
      const expandMoreBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="optimization-runs-history"] button'),
      ).find((b) => b.textContent?.includes('展开更多记录'))!;

      expect(diffBtn1.getAttribute('aria-expanded')).toBe('true');
      expect(diffBtn2.getAttribute('aria-expanded')).toBe('false');
      expect(rejectBtn1.getAttribute('aria-expanded')).toBe('true');
      expect(expandMoreBtn.getAttribute('aria-expanded')).toBe('false');

      // Switch to showAllOptRuns=true and collapsed reject -> aria-expanded updates
      await act(async () => {
        root.render(
          <SelfOptPipelineAndHistory
            {...makePipelineProps({
              optimizationRuns: runs,
              optRunFilter: 'all',
              showAllOptRuns: true,
              expandedDiffRunId: null,
              showHistoryRejectNoteRunId: null,
              onChangeOptRunFilter,
            })}
          />,
        );
      });
      const collapseMoreBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="optimization-runs-history"] button'),
      ).find((b) => b.textContent?.includes('收起历史记录'))!;
      expect(collapseMoreBtn.getAttribute('aria-expanded')).toBe('true');
      expect(
        container
          .querySelector<HTMLButtonElement>('button[data-history-reject-trigger="run_aria_1"]')!
          .getAttribute('aria-expanded'),
      ).toBe('false');

      // Filtered-empty state (optRunFilter='gate_failed' matches 0 runs) renders 重置筛选 button -> calls onChangeOptRunFilter('all')
      await act(async () => {
        root.render(
          <SelfOptPipelineAndHistory
            {...makePipelineProps({
              optimizationRuns: runs,
              optRunFilter: 'gate_failed',
              onChangeOptRunFilter,
            })}
          />,
        );
      });
      const resetBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="optimization-runs-history"] button'),
      ).find((b) => b.textContent?.trim() === '重置筛选')!;
      expect(resetBtn).toBeTruthy();
      await act(async () => {
        resetBtn.click();
      });
      expect(onChangeOptRunFilter).toHaveBeenCalledWith('all');
    });
  });

  // =========================================================================
  // 3. FoundationLearningsList.tsx & SelfOptProjectLearnings.tsx (WS3 + WS4)
  // =========================================================================
  describe('3. FoundationLearningsList & SelfOptProjectLearnings boundaries', () => {
    it('FoundationLearningsList renders .cc-so-root.cc-so-stack, .cc-so-check-hit, batch strips, hiddenSelectedCount, 6 aria-pressed filters, filtered-empty reset CTA, and auto-disarms batchArchiveConfirm', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const items: LearningItem[] = [
        makeLearning({ id: 'g_style', scope: 'global', category: 'persona_style', status: 'proposed', title: '风格规则 A' }),
        makeLearning({ id: 'g_expr', scope: 'global', category: 'expression_defect', status: 'applied', title: '表达转译 B' }),
      ];

      function FoundationHarness({
        initialFilter = 'all',
        busyKey = null,
      }: {
        initialFilter?: FoundationFilter;
        busyKey?: string | null;
      }) {
        const [filter, setFilter] = useState<FoundationFilter>(initialFilter);
        const props: FoundationLearningsListProps = {
          learnings: items,
          filter,
          busyKey,
          onChangeFilter: setFilter,
          onApplySingle: vi.fn().mockResolvedValue(undefined),
          onBatchAction: vi.fn().mockResolvedValue(true),
          renderArchiveButton: (item) => (
            <button type="button" data-testid={`arch-${item.id}`}>
              归档
            </button>
          ),
          renderRevisionsSection: () => null,
        };
        return <FoundationLearningsList {...props} />;
      }

      await act(async () => {
        root.render(<FoundationHarness />);
      });

      // Root uses .cc-so-root.cc-so-stack
      const rootEl = container.firstElementChild as HTMLElement;
      expect(rootEl.classList.contains('cc-so-root')).toBe(true);
      expect(rootEl.classList.contains('cc-so-stack')).toBe(true);

      // Card checkboxes wrapped in <label className="cc-so-check-hit">
      const cardCheckHits = container.querySelectorAll('label.cc-so-check-hit > input.cc-so-checkbox');
      expect(cardCheckHits).toHaveLength(2);

      // 6 category filters expose aria-pressed
      const filterGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="筛选底座记忆分类"]',
      )!;
      const filterBtns = Array.from(filterGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(filterBtns).toHaveLength(6);
      expect(filterBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'false',
        'false',
        'false',
        'false',
      ]);

      // Select both items -> verify .cc-so-batch-select-strip & .cc-so-batch-actions
      const selectAll = container.querySelector<HTMLInputElement>(
        'input[aria-label="全选当前底座记忆列表"]',
      )!;
      await act(async () => {
        selectAll.click();
      });
      const batchBar = container.querySelector<HTMLElement>(
        '[data-testid="foundation-learnings-batch-bar"]',
      )!;
      expect(batchBar.querySelector('.cc-so-batch-select-strip')).toBeTruthy();
      expect(batchBar.querySelector('.cc-so-batch-actions')).toBeTruthy();
      expect(batchBar.textContent).toContain('已选 2 条');

      // Arm batchArchiveConfirm, then switch filter to 'persona_style' -> auto-disarms AND shows hiddenSelectedCount (含其他筛选 1 条)
      const getBatchArchiveBtn = () =>
        Array.from(batchBar.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.includes('批量归档') || b.textContent?.includes('确认归档'),
        )!;
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      expect(getBatchArchiveBtn().textContent).toContain('确认归档 2 条？');

      // Switch filter to 'persona_style' (btn index 2)
      await act(async () => {
        filterBtns[2]!.click();
      });
      expect(filterBtns[2]!.getAttribute('aria-pressed')).toBe('true');
      expect(hasActiveConfirmArm()).toBe(false);
      expect(batchBar.textContent).toContain('含其他筛选 1 条');

      // Re-arm batchArchiveConfirm, then set busyKey -> auto-disarms!
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        root.render(<FoundationHarness busyKey="batch:apply" />);
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Return idle, re-arm, then clear selection -> auto-disarms!
      await act(async () => {
        root.render(<FoundationHarness busyKey={null} />);
      });
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const clearBtn = Array.from(batchBar.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('清空选择'),
      )!;
      await act(async () => {
        clearBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Switch to category with 0 matching items ('portable_skill', index 5) -> filtered-empty StatePanel with 查看全部底座 CTA
      await act(async () => {
        filterBtns[5]!.click();
      });
      expect(filterBtns[5]!.getAttribute('aria-pressed')).toBe('true');
      const resetCta = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.trim() === '查看全部底座',
      )!;
      expect(resetCta).toBeTruthy();
      await act(async () => {
        resetCta.click();
      });
      expect(filterBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    });

    it('SelfOptProjectLearnings renders .cc-so-check-hit, batch strips, hiddenSelectedCount, scope & status aria-pressed filters, filtered-empty reset CTA, and auto-disarms batchArchiveConfirm on busy/scope/filter/empty', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const items: LearningItem[] = [
        makeLearning({
          id: 'p_rule_1',
          scope: 'project',
          projectId: 'proj_cc',
          category: 'project_rule',
          kind: 'rule',
          status: 'proposed',
          title: '项目规则 1',
        }),
        makeLearning({
          id: 'p_rule_2',
          scope: 'project',
          projectId: 'proj_cc',
          category: 'project_rule',
          kind: 'rule',
          status: 'applied',
          title: '项目规则 2',
        }),
        makeLearning({
          id: 'p_other_proj',
          scope: 'project',
          projectId: 'proj_pay',
          category: 'project_rule',
          kind: 'rule',
          status: 'proposed',
          title: '其他项目规则',
        }),
      ];

      function ProjectLearningsHarness({ busyScopes }: { busyScopes: SelfOptBusyScopes }) {
        const [filter, setFilter] = useState<'all' | 'proposed' | 'project_rule' | 'project_skill'>(
          'all',
        );
        const props: SelfOptProjectLearningsProps = {
          learnings: items,
          currentProjectId: 'proj_cc',
          currentProjectName: 'CC-AGENT',
          filter,
          busyScopes,
          onChangeFilter: setFilter,
          onApplyLearning: vi.fn(),
          onBatchLearningAction: vi.fn().mockResolvedValue(true),
          renderArchiveButton: (item) => (
            <button type="button" data-testid={`p-arch-${item.id}`}>
              归档
            </button>
          ),
          renderRevisionsSection: () => null,
        };
        return <SelfOptProjectLearnings {...props} />;
      }

      await act(async () => {
        root.render(<ProjectLearningsHarness busyScopes={{ ...EMPTY_SELF_OPT_BUSY }} />);
      });

      // Card checkboxes wrapped in <label className="cc-so-check-hit">
      expect(container.querySelectorAll('label.cc-so-check-hit > input.cc-so-checkbox')).toHaveLength(2);

      // Scope & status filter aria-pressed
      const scopeGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="项目范围切换"]',
      )!;
      const scopeBtns = Array.from(scopeGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(scopeBtns).toHaveLength(2);
      expect(scopeBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);

      const statusGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="筛选 CC-AGENT 项目沉淀"]',
      )!;
      const statusBtns = Array.from(statusGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(statusBtns).toHaveLength(4);
      expect(statusBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'false',
        'false',
      ]);

      // Select all visible (2 items: 1 proposed + 1 applied), verify batch bar strips
      const selectAll = container.querySelector<HTMLInputElement>(
        'input[aria-label="全选当前项目规范列表"]',
      )!;
      await act(async () => {
        selectAll.click();
      });
      const batchBar = container.querySelector<HTMLElement>(
        '[data-testid="project-learnings-batch-bar"]',
      )!;
      expect(batchBar.querySelector('.cc-so-batch-select-strip')).toBeTruthy();
      expect(batchBar.querySelector('.cc-so-batch-actions')).toBeTruthy();

      const getBatchArchiveBtn = () =>
        Array.from(batchBar.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.textContent?.includes('批量归档') || b.textContent?.includes('确认归档'),
        )!;

      // 1. Arm -> switch filter to 'proposed' -> auto-disarms AND displays hiddenSelectedCount (含其他筛选 1 条)
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        statusBtns[1]!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(statusBtns[1]!.getAttribute('aria-pressed')).toBe('true');
      expect(batchBar.textContent).toContain('含其他筛选 1 条');

      // 2. Arm -> switch scopeMode to 'all_projects' -> auto-disarms
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        scopeBtns[1]!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(scopeBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true']);

      // 3. Arm -> busyScopes.learningOp becomes truthy -> auto-disarms
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        root.render(
          <ProjectLearningsHarness
            busyScopes={{ ...EMPTY_SELF_OPT_BUSY, learningOp: 'apply:p_rule_1' }}
          />,
        );
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 4. Idle -> arm -> empty selection -> auto-disarms
      await act(async () => {
        root.render(<ProjectLearningsHarness busyScopes={{ ...EMPTY_SELF_OPT_BUSY }} />);
      });
      await act(async () => {
        getBatchArchiveBtn().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const clearBtn = Array.from(batchBar.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('清空选择'),
      )!;
      await act(async () => {
        clearBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 5. Switch to 'project_skill' (0 matching items) -> filtered-empty StatePanel with 查看全部项目沉淀 CTA
      await act(async () => {
        statusBtns[3]!.click();
      });
      expect(statusBtns[3]!.getAttribute('aria-pressed')).toBe('true');
      const resetCta = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.trim() === '查看全部项目沉淀',
      )!;
      expect(resetCta).toBeTruthy();
      await act(async () => {
        resetCta.click();
      });
      expect(statusBtns[0]!.getAttribute('aria-pressed')).toBe('true');
    });
  });

  // =========================================================================
  // 4. AutomationsUsagePage.tsx boundaries (WS5 + B2 + N2)
  // =========================================================================
  describe('4. AutomationsUsagePage.tsx boundaries', () => {
    it('shares gate receipts across review and history and only unlocks after the authoritative refresh', async () => {
      const verified = makeOptimizationRun();
      const incomplete = makeBaseSelfOpt({ optimizationRuns: [{
        ...verified,
        gateReport: {
          gate1Diff: { passed: false, infraError: true, error: 'Host Diff timed out' },
          gate2Invariants: { passed: false },
        },
      }] });
      mockAutomationsPageApis({ selfOpt: incomplete });
      const nextStatus = makeDeferred<CcAgentSelfOptimizationStatus>();
      const status = vi.mocked(learningsApi.getSelfOptimization)
        .mockResolvedValueOnce(incomplete)
        .mockReturnValueOnce(nextStatus.promise)
        .mockResolvedValue(makeBaseSelfOpt({ optimizationRuns: [verified] }));
      const diff = vi.spyOn(learningsApi, 'getOptimizationRunDiff')
        .mockRejectedValueOnce(new Error('Diff transport failed'))
        .mockResolvedValue({
          runId: verified.id, projectId: verified.projectId, status: verified.status,
          branchName: verified.branchName, source: 'worktree', totalAdditions: 1, totalDeletions: 0,
          files: [{ path: 'apps/web/src/App.tsx', additions: 1, deletions: 0, patch: '+change' }],
        });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      await act(async () => root.render(
        <AutomationsUsagePage projects={[makeProject()]} hosts={[makeHost()]} initialTab="self_optimize" onOpenTask={vi.fn()} />,
      ));
      const history = () => container.querySelector<HTMLElement>('[data-testid="opt-run-row-run_1"]')!;
      const proposal = () => container.querySelector<HTMLElement>('[data-testid="opt-proposal-card-run_1"]')!;
      const button = (scope: HTMLElement, text: string) => Array.from(scope.querySelectorAll('button'))
        .find((element) => element.textContent?.includes(text))!;
      await act(async () => button(proposal(), '查看验收').click());
      for (const card of [proposal(), history()]) {
        expect(card.textContent).toContain('Gate 1 敏感文件 · 验证异常');
        expect(card.textContent).toContain('Gate 2 不变量与测试保护 · 未通过');
        expect(card.textContent).toContain('Gate 3 改动规模预算 · 未执行 / 缺少回执');
      }
      expect(button(proposal(), '仍批准合入').disabled).toBe(true);
      expect(button(history(), '一键合入主分支').disabled).toBe(true);
      await act(async () => button(history(), '重读 Diff 并刷新状态').click());
      expect(history().textContent).toContain('加载沙箱代码 Diff 失败');
      await act(async () => button(history(), '重试加载 Diff').click());
      expect(status).toHaveBeenCalledTimes(2);
      expect(button(history(), '一键合入主分支').disabled).toBe(true);
      await act(async () => nextStatus.resolve(incomplete));
      expect(history().textContent).toContain('apps/web/src/App.tsx');
      expect(button(history(), '一键合入主分支').disabled).toBe(true);
      await act(async () => button(history(), '重读 Diff 并刷新状态').click());
      expect(diff).toHaveBeenCalledTimes(3);
      expect(proposal().textContent).toContain('Gate 3 改动规模预算 · 已通过');
      expect(button(proposal(), '批准并合入主分支').disabled).toBe(false);
      expect(button(history(), '一键合入主分支').disabled).toBe(false);
    });

    it('validates and saves inline schedule edits once, keeps rejected drafts, and opens titled targets', async () => {
      const auto = makeAutomation({ mode: 'watchdog_task', targetTaskId: 't-existing' });
      const task: TaskItem = {
        id: 't-existing', title: '夜间巡检会话', projectId: auto.projectId, hostId: auto.hostId,
        status: 'running', description: '', mode: 'worktree', branchName: null, worktreePath: null,
        baseBranch: 'main', harness: 'claude', model: 'example-model', effort: 'high',
        permissionLevel: 'approve_writes', queueOrder: 0, queuedOffline: false, createdAt: NOW_ISO, updatedAt: NOW_ISO,
      };
      mockAutomationsPageApis({ autos: [auto] });
      const patch = makeDeferred<{ ok: true; id: string }>();
      const update = vi.spyOn(automationsApi, 'update').mockReturnValueOnce(patch.promise)
        .mockResolvedValue({ ok: true, id: auto.id });
      const onOpenTask = vi.fn();
      const onDirtyChange = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      await act(async () => root.render(
        <AutomationsUsagePage projects={[makeProject()]} tasks={[task]} onOpenTask={onOpenTask} onDirtyChange={onDirtyChange} />,
      ));
      const targetLink = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('目标会话：夜间巡检会话'))!;
      await act(async () => targetLink.click());
      expect(onOpenTask).toHaveBeenCalledWith(task.id);
      await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="编辑定时规则 ${auto.name}"]`)!.click());
      const form = container.querySelector<HTMLFormElement>(`form[aria-label="编辑定时规则 ${auto.name}"]`)!;
      const cron = form.querySelector('input')!;
      const instruction = form.querySelector('textarea')!;
      const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await act(async () => setInputValue(cron, '73 9 * * *'));
      await act(async () => submit());
      expect(form.textContent).toContain('请输入有效的 5 段 Cron');
      expect(update).not.toHaveBeenCalled();
      await act(async () => {
        setInputValue(cron, '15 9 * * *');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(instruction, '复核巡检记录');
        instruction.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);
      await act(async () => { submit(); submit(); });
      expect(update).toHaveBeenCalledExactlyOnceWith(auto.id, { cronExpr: '15 9 * * *', prompt: '复核巡检记录' });
      await act(async () => patch.reject(new Error('暂时无法保存')));
      expect(form.textContent).toContain('暂时无法保存');
      expect(cron.value).toBe('15 9 * * *');
      expect(instruction.value).toBe('复核巡检记录');
      vi.mocked(automationsApi.list).mockResolvedValue({
        items: [{ ...auto, cronExpr: cron.value, prompt: instruction.value }], recentRuns: [],
      });
      await act(async () => submit());
      expect(update).toHaveBeenCalledTimes(2);
      expect(automationsApi.list).toHaveBeenCalledTimes(2);
      expect(container.contains(form)).toBe(false);
      expect(container.textContent).toContain('15 9 * * *');
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);

      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="选择自动化模式"]')!.click());
      const watchdog = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent?.includes('防停守护已有会话'))!;
      await act(async () => watchdog.click());
      expect(container.querySelector('[aria-label="选择执行器或自定义渠道"]')).toBeNull();
      expect(container.querySelector('[aria-label="选择定时任务执行模型"]')).toBeNull();
      expect(container.querySelector('[aria-label="选择触发方式"]')).toBeNull();
      expect(container.querySelector('[aria-label="选择主机离线策略"]')).toBeNull();
    });

    it('supports roving tabIndex, ArrowRight/ArrowLeft/Home/End focus & tab switching (standalone & embedded), IME guards, ARIA tab/tabpanel wiring, N2 flexWrap, and scopes .cc-so-root outside subscriptions/usage', async () => {
      mockAutomationsPageApis();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            initialTab="schedules"
            onOpenTask={vi.fn()}
          />,
        );
      });

      const tablist = container.querySelector<HTMLElement>(
        '.cc-auto-section-tabs[role="tablist"]',
      )!;
      expect(tablist).toBeTruthy();
      expect(tablist.closest('.cc-so-root')).toBeTruthy();

      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
      expect(tabs).toHaveLength(5);

      // N2: CC-AGENT 自优化 tab button uses flexWrap: 'wrap'
      expect(tabs[4]!.style.flexWrap).toBe('wrap');

      const assertTabLinkage = (activeIdx: number) => {
        const panel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
        expect(panel).toBeTruthy();
        tabs.forEach((t, idx) => {
          const isActive = idx === activeIdx;
          expect(t.getAttribute('aria-selected')).toBe(String(isActive));
          expect(t.tabIndex).toBe(isActive ? 0 : -1);
          expect(t.id).toBeTruthy();
          expect(t.getAttribute('aria-controls')).toBeTruthy();
        });
        expect(panel.id).toBe(tabs[activeIdx]!.getAttribute('aria-controls'));
        expect(panel.getAttribute('aria-labelledby')).toBe(tabs[activeIdx]!.id);
        return panel;
      };

      // schedules -> inside .cc-so-root
      let panel = assertTabLinkage(0);
      expect(panel.querySelector(':scope > .cc-so-root')).toBeTruthy();

      // ArrowRight -> subscriptions (strictly OUTSIDE .cc-so-root!)
      await act(async () => {
        tabs[0]!.focus();
        dispatchKeyDown(tabs[0]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(tabs[1]);
      panel = assertTabLinkage(1);
      expect(panel.closest('.cc-so-root')).toBeNull();
      expect(panel.querySelector('.cc-so-root')).toBeNull();

      // ArrowRight -> usage (strictly OUTSIDE .cc-so-root!)
      await act(async () => {
        dispatchKeyDown(tabs[1]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(tabs[2]);
      panel = assertTabLinkage(2);
      expect(panel.closest('.cc-so-root')).toBeNull();
      expect(panel.querySelector('.cc-so-root')).toBeNull();

      // ArrowRight -> evolution (inside .cc-so-root!)
      await act(async () => {
        dispatchKeyDown(tabs[2]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(tabs[3]);
      panel = assertTabLinkage(3);
      expect(panel.querySelector(':scope > .cc-so-root')).toBeTruthy();

      // End -> self_optimize, ArrowRight wraps to schedules, ArrowLeft wraps to self_optimize, Home -> schedules
      await act(async () => {
        dispatchKeyDown(tabs[3]!, 'End');
      });
      expect(document.activeElement).toBe(tabs[4]);
      assertTabLinkage(4);

      await act(async () => {
        dispatchKeyDown(tabs[4]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(tabs[0]);
      assertTabLinkage(0);

      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'ArrowLeft');
      });
      expect(document.activeElement).toBe(tabs[4]);
      assertTabLinkage(4);

      await act(async () => {
        dispatchKeyDown(tabs[4]!, 'Home');
      });
      expect(document.activeElement).toBe(tabs[0]);
      assertTabLinkage(0);

      // IME isComposing / keyCode 229 ignored
      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { isComposing: true });
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { keyCode: 229 });
      });
      expect(document.activeElement).toBe(tabs[0]);
      assertTabLinkage(0);

      // embeddedInSecondaryModal=true -> only 3 tabs visible; ArrowRight skips hidden tabs directly to evolution
      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            embeddedInSecondaryModal
            initialTab="schedules"
            onOpenTask={vi.fn()}
          />,
        );
      });
      const embTabs = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-auto-section-tabs button[role="tab"]'),
      );
      expect(embTabs).toHaveLength(3);
      await act(async () => {
        embTabs[0]!.focus();
        dispatchKeyDown(embTabs[0]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(embTabs[1]);
      expect(embTabs[1]!.textContent).toContain('自进化记忆');
      expect(embTabs[1]!.getAttribute('aria-selected')).toBe('true');
    });

    it('guards Schedules <form noValidate> against IME Enter and synchronous double-submit, sets countdown & targetTaskId attributes, renders empty StatePanel, and toggles recent runs aria-expanded', async () => {
      const runs = Array.from({ length: 14 }, (_, i) => ({
        id: `run_hist_${i + 1}`,
        automationId: 'auto_x',
        taskId: null,
        status: 'dispatched',
        note: `调度记录 #${i + 1}`,
        triggeredAt: NOW_ISO,
      }));
      mockAutomationsPageApis({ autos: [], runs });

      const deferredCreate = makeDeferred<AutomationItem>();
      const createSpy = vi
        .spyOn(automationsApi, 'create')
        .mockReturnValue(deferredCreate.promise);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            initialTab="schedules"
            onOpenTask={vi.fn()}
          />,
        );
      });

      // Empty schedule list renders compact StatePanel
      expect(container.textContent).toContain('尚未配置定时自动化任务');

      // Recent runs > 12 renders toggle button with aria-expanded
      const runsToggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('展开全部 (14)'),
      )!;
      expect(runsToggle).toBeTruthy();
      expect(runsToggle.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        runsToggle.click();
      });
      expect(runsToggle.getAttribute('aria-expanded')).toBe('true');
      expect(runsToggle.textContent).toContain('收起');

      // Form has noValidate
      const form = container.querySelector<HTMLFormElement>('form')!;
      expect(form.noValidate).toBe(true);

      // Switch to wake_task + delay to verify targetTaskId aria-label and countdown number input attrs
      const modeSelect = container.querySelector<HTMLElement>('[aria-label="选择自动化模式"]')!;
      await act(async () => {
        modeSelect.click();
      });
      const wakeOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes('定时唤醒已有会话'),
      )!;
      await act(async () => {
        wakeOpt.click();
      });

      const targetInput = container.querySelector<HTMLInputElement>('input[aria-label="目标会话 ID"]')!;
      expect(targetInput).toBeTruthy();
      expect(form.querySelector('[aria-label="选择执行器或自定义渠道"]')).toBeNull();
      expect(form.querySelector('[aria-label="选择定时任务执行模型"]')).toBeNull();
      expect(form.querySelector('[aria-label="选择定时任务思考档位"]')).toBeNull();

      const cronInput = container.querySelector<HTMLInputElement>('input[placeholder="0 9 * * *"]')!;
      expect(cronInput).toBeTruthy();
      await act(async () => {
        const imeCron = dispatchKeyDown(cronInput, 'Enter', { keyCode: 229 });
        expect(imeCron.defaultPrevented).toBe(true);
      });
      expect(createSpy).not.toHaveBeenCalled();

      const triggerSelect = container.querySelector<HTMLElement>('[aria-label="选择触发方式"]')!;
      await act(async () => {
        triggerSelect.click();
      });
      const delayOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes('单次倒计时'),
      )!;
      await act(async () => {
        delayOpt.click();
      });

      const delayInput = container.querySelector<HTMLInputElement>('input[type="number"]')!;
      expect(delayInput.getAttribute('min')).toBe('0.1');
      expect(delayInput.getAttribute('step')).toBe('any');
      expect(delayInput.getAttribute('inputmode')).toBe('numeric');

      const nameInput = container.querySelector<HTMLInputElement>('input[placeholder*="任务名称"]')!;
      await act(async () => {
        setInputValue(targetInput, 't-target-99');
        setInputValue(nameInput, '倒计时复查任务');
        setInputValue(delayInput, '5');
      });

      // IME Enter (keyCode 229 & isComposing) calls preventDefault() and does NOT submit
      await act(async () => {
        const imeName = dispatchKeyDown(nameInput, 'Enter', { keyCode: 229 });
        const imeTarget = dispatchKeyDown(targetInput, 'Enter', { isComposing: true });
        const imeDelay = dispatchKeyDown(delayInput, 'Enter', { keyCode: 229, isComposing: true });
        expect(imeName.defaultPrevented).toBe(true);
        expect(imeTarget.defaultPrevented).toBe(true);
        expect(imeDelay.defaultPrevented).toBe(true);
      });
      expect(createSpy).not.toHaveBeenCalled();

      // Synchronous double-submit guard (createSubmittingRef): 2 rapid synchronous submits invoke API only ONCE!
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
      const payload = createSpy.mock.calls[0]![0];
      expect(payload).toMatchObject({ mode: 'wake_task', targetTaskId: 't-target-99' });
      for (const field of ['harness', 'channelId', 'model', 'effort']) {
        expect(payload).not.toHaveProperty(field);
      }

      await act(async () => {
        deferredCreate.resolve(makeAutomation({ id: 'auto_created', name: '倒计时复查任务' }));
        await deferredCreate.promise;
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    it('auto-disarms Schedules deleteConfirm on tab switch, busy operation, and item removal', async () => {
      const auto1 = makeAutomation({ id: 'auto_1', name: '任务一' });
      const auto2 = makeAutomation({ id: 'auto_2', name: '任务二' });
      mockAutomationsPageApis({ autos: [auto1, auto2] });

      const deferredUpdate = makeDeferred<{ ok: true; id: string }>();
      vi.spyOn(automationsApi, 'update').mockReturnValue(deferredUpdate.promise);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            initialTab="schedules"
            onOpenTask={vi.fn()}
          />,
        );
      });

      const getDeleteBtn1 = () =>
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="删除 任务一"], button[aria-label="确认删除 任务一"]',
        )!;
      const getTab = (label: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.cc-auto-section-tabs button[role="tab"]'),
        ).find((b) => b.textContent?.includes(label))!;

      // 1. Arm -> switch tab -> auto-disarms
      await act(async () => {
        getDeleteBtn1().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      expect(getDeleteBtn1().textContent).toContain('确认删除？');

      await act(async () => {
        getTab('自进化记忆').click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      await act(async () => {
        getTab('定时任务').click();
      });
      expect(getDeleteBtn1().textContent).toBe('删除');

      // 2. Arm -> busy op (pause auto_2) -> auto-disarms
      await act(async () => {
        getDeleteBtn1().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);

      const pauseButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => b.textContent?.trim() === '暂停',
      );
      await act(async () => {
        pauseButtons[1]!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      await act(async () => {
        deferredUpdate.resolve({ ok: true, id: auto2.id });
        await deferredUpdate.promise;
      });

      // 3. Arm -> target item removed by refresh (without busyKey) -> auto-disarms
      await act(async () => {
        getDeleteBtn1().click();
      });
      expect(hasActiveConfirmArm()).toBe(true);

      vi.spyOn(automationsApi, 'list').mockResolvedValue({ items: [auto2], recentRuns: [] });
      const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '刷新数据',
      )!;
      await act(async () => {
        refreshBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('immediately disarms archiveConfirm across tab/filter/project switches (B2, zero Escape swallow) and locks archive/rollback/cross-tab buttons during selfOptBusy.learningOp without false spinners', async () => {
      const g1 = makeLearning({
        id: 'g1',
        scope: 'global',
        category: 'persona_style',
        status: 'proposed',
        title: '底座全局规则一',
        currentRevisionId: 'rev_g1_v2',
      });
      const p1 = makeLearning({
        id: 'p1',
        scope: 'project',
        projectId: 'proj_cc',
        category: 'project_rule',
        kind: 'rule',
        status: 'proposed',
        title: '项目规范条目一',
        currentRevisionId: 'rev_p1_v2',
      });
      const p2 = makeLearning({
        id: 'p2',
        scope: 'project',
        projectId: 'proj_pay',
        category: 'project_rule',
        kind: 'rule',
        status: 'proposed',
        title: '支付项目规范二',
        currentRevisionId: 'rev_p2_v1',
      });
      mockAutomationsPageApis({ learnings: [g1, p1, p2] });

      const revItems: LearningRevisionItem[] = [
        {
          id: 'rev_p1_v2',
          learningItemId: 'p1',
          parentRevisionId: 'rev_p1_v1',
          versionNo: 2,
          mutationKind: 'refine',
          title: '项目规范条目一 v2',
          fixSummary: 'v2',
          contentMarkdown: 'v2',
          declarativeCheck: null,
          gateReport: {},
          createdBy: 'system',
          createdAt: NOW_ISO,
        },
        {
          id: 'rev_p1_v1',
          learningItemId: 'p1',
          parentRevisionId: null,
          versionNo: 1,
          mutationKind: 'create',
          title: '项目规范条目一 v1',
          fixSummary: 'v1',
          contentMarkdown: 'v1',
          declarativeCheck: null,
          gateReport: {},
          createdBy: 'system',
          createdAt: NOW_ISO,
        },
      ];
      vi.spyOn(learningsApi, 'listRevisions').mockResolvedValue({ items: revItems });

      const deferredApply = makeDeferred<{
        item: LearningItem;
        sync?: { writtenToHost?: boolean };
      }>();
      vi.spyOn(learningsApi, 'apply').mockReturnValue(deferredApply.promise as never);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject(), makeProject({ id: 'proj_pay', name: 'payments-service' })]}
            hosts={[makeHost()]}
            initialTab="evolution"
            onOpenTask={vi.fn()}
          />,
        );
      });

      const getTopTab = (label: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.cc-auto-section-tabs button[role="tab"]'),
        ).find((b) => b.textContent?.includes(label))!;

      // 1. Arm 归档 in 自进化记忆 (evolution) -> switch to CC-AGENT 自优化 -> learnings -> IMMEDIATELY disarms & Escape is NOT swallowed!
      const g1ArchBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="归档 底座全局规则一"]',
      )!;
      await act(async () => {
        g1ArchBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);

      await act(async () => {
        getTopTab('CC-AGENT 自优化').click();
      });
      const learningsSubTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="self-opt-subtabs"] button[role="tab"]'),
      ).find((b) => b.textContent?.includes('规范与技能'))!;
      await act(async () => {
        learningsSubTab.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      await act(async () => {
        const escEv = dispatchKeyDown(window, 'Escape');
        expect(escEv.defaultPrevented).toBe(false);
      });

      // 2. Switch back to evolution, arm 归档, switch foundationFilter -> disarms
      await act(async () => {
        getTopTab('自进化记忆').click();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="归档 底座全局规则一"]')!
          .click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const pendingFoundBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="group"][aria-label="筛选底座记忆分类"] button',
        ),
      ).find((b) => b.textContent?.includes('待审批'))!;
      await act(async () => {
        pendingFoundBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 3. Switch to self_optimize -> learnings, arm p1, switch selfOptFilter -> disarms
      await act(async () => {
        getTopTab('CC-AGENT 自优化').click();
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="归档 项目规范条目一"]')!
          .click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const ruleFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="group"][aria-label="筛选 CC-AGENT 项目沉淀"] button',
        ),
      ).find((b) => b.textContent?.includes('架构与交互规范'))!;
      await act(async () => {
        ruleFilterBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 4. Re-arm p1, then switch selectedOptProjectId to proj_pay -> disarms
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="归档 项目规范条目一"]')!
          .click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      const projPicker = container.querySelector<HTMLElement>('[aria-label="选择自优化目标项目"]')!;
      await act(async () => {
        projPicker.click();
      });
      const payOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes('payments-service'),
      )!;
      await act(async () => {
        payOpt.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Switch project back to proj_cc so p1 is rendered
      await act(async () => {
        container.querySelector<HTMLElement>('[aria-label="选择自优化目标项目"]')!.click();
      });
      const ccOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes('CC-AGENT'),
      )!;
      await act(async () => {
        ccOpt.click();
      });

      // 5. Expand p1 revisions so 回滚至此版 button mounts, then trigger 应用到仓库 (selfOptBusy.learningOp)
      const p1Card = container.querySelector<HTMLElement>('[data-testid="project-learning-card-p1"]')!;
      const revDetails = Array.from(p1Card.querySelectorAll<HTMLDetailsElement>('details')).find(
        (d) => d.textContent?.includes('版本谱系与一键回滚'),
      )!;
      await act(async () => {
        revDetails.open = true;
        revDetails.dispatchEvent(new Event('toggle'));
        await Promise.resolve();
      });
      const rollbackBtn = Array.from(p1Card.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '回滚至此版',
      )!;
      expect(rollbackBtn).toBeTruthy();

      const applyBtn = Array.from(p1Card.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.trim() === '应用到仓库',
      )!;
      await act(async () => {
        applyBtn.click();
      });

      // Active button shows spinner; unrelated archive & rollback buttons disable WITHOUT false loading spinners
      expect(applyBtn.getAttribute('aria-busy')).toBe('true');
      const p1ArchBtn = p1Card.querySelector<HTMLButtonElement>(
        'button[aria-label="归档 项目规范条目一"]',
      )!;
      expect(p1ArchBtn.disabled).toBe(true);
      expect(p1ArchBtn.getAttribute('aria-busy')).toBeNull();
      expect(p1ArchBtn.querySelector('.cc-btn-spinner')).toBeNull();

      expect(rollbackBtn.disabled).toBe(true);
      expect(rollbackBtn.getAttribute('aria-busy')).toBeNull();
      expect(rollbackBtn.querySelector('.cc-btn-spinner')).toBeNull();

      // Switch to evolution while selfOptBusy.learningOp is in-flight -> foundation buttons also locked without false spinners
      await act(async () => {
        getTopTab('自进化记忆').click();
      });
      const g1Card = container.querySelector<HTMLElement>(
        '[data-testid="foundation-learning-card-g1"]',
      )!;
      const g1Apply = Array.from(g1Card.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('全局生效'),
      )!;
      const g1Arch = g1Card.querySelector<HTMLButtonElement>(
        'button[aria-label="归档 底座全局规则一"]',
      )!;
      expect(g1Apply.disabled).toBe(true);
      expect(g1Apply.getAttribute('aria-busy')).toBeNull();
      expect(g1Arch.disabled).toBe(true);
      expect(g1Arch.getAttribute('aria-busy')).toBeNull();

      await act(async () => {
        deferredApply.resolve({ item: { ...p1, status: 'applied' }, sync: { writtenToHost: true } });
        await deferredApply.promise;
      });
    });

    it('exposes accurate aria-pressed states on foundExecMode, 自动后台洗炼, 自动富余池兜底, and Diff slice filters', async () => {
      const epicRun = makeOptimizationRun({
        id: 'run_epic_1',
        status: 'review_ready',
        epicSliceReceipts: [
          {
            sliceIndex: 0,
            sliceId: 'S-1',
            title: '弹窗栈隔离',
            goal: '修复弹窗栈',
            status: 'passed',
            coreLoopChecklist: [],
            allowedFiles: ['apps/web/src/lib/useModalFocus.ts'],
            touchedFiles: ['apps/web/src/lib/useModalFocus.ts'],
            additions: 12,
            deletions: 3,
          },
          {
            sliceIndex: 1,
            sliceId: 'S-2',
            title: '定时表单校验',
            goal: '修复表单',
            status: 'passed',
            coreLoopChecklist: [],
            allowedFiles: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
            touchedFiles: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
            additions: 15,
            deletions: 4,
          },
        ],
      });

      mockAutomationsPageApis({
        selfOpt: makeBaseSelfOpt({ optimizationRuns: [epicRun] }),
      });

      const diffResp: ProjectOptimizationRunDiffResponse = {
        runId: 'run_epic_1',
        projectId: 'proj_cc',
        branchName: 'cc-opt/run_epic_1',
        status: 'review_ready',
        source: 'snapshot',
        cleaned: false,
        totalAdditions: 27,
        totalDeletions: 7,
        files: [
          {
            path: 'apps/web/src/lib/useModalFocus.ts',
            additions: 12,
            deletions: 3,
            patch: '@@ -1,1 +1,1 @@\n+export const ok = true;',
          },
          {
            path: 'apps/web/src/features/automations/AutomationsUsagePage.tsx',
            additions: 15,
            deletions: 4,
            patch: '@@ -1,1 +1,1 @@\n+export const ok2 = true;',
          },
        ],
      };
      vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue(diffResp);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[makeProject()]}
            hosts={[makeHost()]}
            initialTab="evolution"
            onOpenTask={vi.fn()}
          />,
        );
      });

      // 1. 自动后台洗炼 aria-pressed
      const autoRefineBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('自动后台洗炼'),
      )!;
      expect(autoRefineBtn.getAttribute('aria-pressed')).toBe('true');

      // 2. foundExecMode segmented buttons aria-pressed
      const modeGroup = container.querySelector<HTMLElement>(
        '[role="group"][aria-label="底座洗炼模型生效模式"]',
      )!;
      const modeBtns = Array.from(modeGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(modeBtns).toHaveLength(2);
      expect(modeBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
      await act(async () => {
        modeBtns[1]!.click();
      });
      expect(modeBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true']);

      // 3. 自动富余池兜底 aria-pressed
      const autoPoolBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('自动富余池兜底'),
      )!;
      expect(autoPoolBtn.getAttribute('aria-pressed')).toBe('true');

      // 4. Switch to CC-AGENT 自优化, open Diff on epicRun, verify Diff slice filters aria-pressed
      const selfOptTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-auto-section-tabs button[role="tab"]'),
      ).find((b) => b.textContent?.includes('CC-AGENT 自优化'))!;
      await act(async () => {
        selfOptTab.click();
      });

      const historyRow = container.querySelector<HTMLElement>('[data-testid="opt-run-row-run_epic_1"]')!;
      const viewDiffBtn = Array.from(historyRow.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('查看变更 Diff'),
      )!;
      await act(async () => {
        viewDiffBtn.click();
      });

      const sliceFilterGroup = container.querySelector<HTMLElement>(
        '[data-testid="opt-diff-slice-filter-run_epic_1"][role="group"]',
      )!;
      expect(sliceFilterGroup).toBeTruthy();
      const sliceBtns = Array.from(sliceFilterGroup.querySelectorAll<HTMLButtonElement>('button'));
      expect(sliceBtns).toHaveLength(3);
      expect(sliceBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'false',
      ]);

      await act(async () => {
        sliceBtns[1]!.click();
      });
      expect(sliceBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'false',
        'true',
        'false',
      ]);
    });
  });

  // =========================================================================
  // 5. Zero-Undefined CSS Token & Invariant Hygiene (node:fs static checks)
  // =========================================================================
  describe('5. Zero-undefined CSS tokens & mobile grid/touch invariant hygiene', () => {
    const WEB_SRC = path.resolve(__dirname, '../..');
    const ROUND13_FILES = [
      'lib/useModalFocus.ts',
      'features/automations/selfopt/SelfOptPipelineAndHistory.tsx',
      'features/automations/selfopt/SelfOptProjectLearnings.tsx',
      'features/automations/selfopt/FoundationLearningsList.tsx',
      'features/automations/AutomationsUsagePage.tsx',
      'features/automations/SchedulesWorkspace.tsx',
      'features/automations/EvolutionFoundationPanel.tsx',
      'features/automations/automationDiagnostics.ts',
      'features/automations/automations-workspace.css',
    ] as const;

    it('contains zero occurrences of undefined tokens var(--panel), --shadow-sm, --shadow-md, or hardcoded #d97706 across all automation files', () => {
      const forbiddenPatterns: ReadonlyArray<{ label: string; regex: RegExp }> = [
        { label: 'var(--panel)', regex: /var\(--panel\b/ },
        { label: '--shadow-sm', regex: /--shadow-sm\b/ },
        { label: '--shadow-md', regex: /--shadow-md\b/ },
        { label: '#d97706', regex: /#d97706/i },
      ];

      for (const rel of ROUND13_FILES) {
        const src = fs.readFileSync(path.join(WEB_SRC, rel), 'utf8');
        for (const { label, regex } of forbiddenPatterns) {
          expect(src, `${rel} must not contain forbidden token ${label}`).not.toMatch(regex);
        }
      }
    });

    it('clamps all repeat(auto-fit, ...) grids across AutomationsUsagePage + extracted CSS/TSX with minmax(min(100%, ...)) and preserves mobile touch/batch strip & H16/H21 rules', () => {
      const jsxFiles = [
        'features/automations/AutomationsUsagePage.tsx',
        'features/automations/SchedulesWorkspace.tsx',
        'features/automations/EvolutionFoundationPanel.tsx',
      ];
      const autoFitGrids: string[] = [];
      for (const rel of jsxFiles) {
        const src = fs.readFileSync(path.join(WEB_SRC, rel), 'utf8');
        for (const m of src.matchAll(/gridTemplateColumns:\s*['"`]([^'"`]+)['"`]/g)) {
          if (m[1]!.includes('repeat(auto-fit')) autoFitGrids.push(`${rel}: ${m[1]!}`);
        }
      }
      const autoCss = fs.readFileSync(
        path.join(WEB_SRC, 'features/automations/automations-workspace.css'),
        'utf8',
      );
      for (const m of autoCss.matchAll(/grid-template-columns:\s*([^;]+);/g)) {
        if (m[1]!.includes('repeat(auto-fit')) {
          autoFitGrids.push(`automations-workspace.css: ${m[1]!.trim()}`);
        }
      }

      expect(autoFitGrids.length).toBeGreaterThanOrEqual(4);
      for (const gridVal of autoFitGrids) {
        expect(
          gridVal,
          `Auto-fit grid must clamp with min(100%, ...): ${gridVal}`,
        ).toMatch(/minmax\(\s*min\(\s*100%\s*,/);
      }

      // Design Language v0.5 H16/H21 & container-aware collapse invariants
      expect(autoCss).toMatch(/\.cc-auto-rail\s*\{[^}]*max-height:/);
      expect(autoCss).toMatch(/\.cc-auto-dir-list\s*>\s*\.cc-auto-dir-item\s*>\s*\.cc-auto-dir-row\s*\{/);
      expect(autoCss).toMatch(/@container\s+automations-shell\s*\(max-width:\s*880px\)/);

      const soCss = fs.readFileSync(
        path.join(WEB_SRC, 'features/automations/self-optimize.css'),
        'utf8',
      );
      expect(soCss).toMatch(/\.cc-so-check-hit\s*\{/);
      expect(soCss).toMatch(/\.cc-so-batch-select-strip\b/);
      expect(soCss).toMatch(/\.cc-so-batch-actions\b/);
      // Coarse pointer 44px hit target for checkbox labels
      expect(soCss).toMatch(/\.cc-so-root\s+\.cc-so-check-hit\s*\{[^}]*min-height:\s*44px/);
    });
  });

  // =========================================================================
  // 6. Design Language v0.5 Proposal B Master-Detail Schedules & Evolution
  // =========================================================================
  describe('6. Proposal B Master-Detail SchedulesWorkspace, EvolutionFoundationPanel & Diagnostics', () => {
    it('humanizeAutomationDiagnostic folds raw CLI/enum diagnostics into <=45 char headlines while keeping verbatim raw text', () => {
      const samples = [
        'command_error: pnpm --filter @cc-agent/web test exited 1 (allowedFiles: apps/web/src/App.tsx)',
        'INFRA_ERROR: host disconnected during cc-ckpt-42',
        'NEEDS_OPTIMIZATION -> bug_boundary:MEGA_11 TOUCHED_14_FILES',
        'REWORK_LIMIT reached after 3 attempts',
        'HEALTHY_NOOP: zero diffs detected',
      ];
      for (const raw of samples) {
        const res = humanizeAutomationDiagnostic(raw, '默认标题');
        expect(res.headline.length).toBeLessThanOrEqual(45);
        expect(hasRawMachineDiagnostic(res.headline)).toBe(false);
        expect(res.rawDiagnostic).toBe(raw);
      }

      const longProse =
        '这是一段超过四十四字符的自然语言说明文本，用来验证列表标题会在摘要处自动截断并把完整原文收入折叠详情区';
      const truncated = humanizeAutomationDiagnostic(longProse, '回退标题');
      expect(truncated.headline.length).toBeLessThanOrEqual(45);
      expect(truncated.rawDiagnostic).toBe(longProse);

      const cleanShort = humanizeAutomationDiagnostic('巡检已按计划派发', '回退标题');
      expect(cleanShort).toEqual({ headline: '巡检已按计划派发', rawDiagnostic: null });
    });

    it('paginates 26 schedules to 12, supports search/filter/reset, IME 229 Enter guard, Master-Detail selection, scoped runs, pane switch, and Escape-cancelled delete arm', async () => {
      const hostOnline = makeHost({ id: 'host_mac', name: 'MacBook-Pro', online: true });
      const hostOffline = makeHost({ id: 'host_win', name: 'Win-Box', online: false });
      const project = makeProject();

      const autos: AutomationItem[] = Array.from({ length: 26 }, (_, idx) =>
        makeAutomation({
          id: `auto_${idx + 1}`,
          name: idx === 15 ? '第16号特殊巡检' : `定时任务 #${idx + 1}`,
          hostId: idx % 5 === 0 ? 'host_win' : 'host_mac',
          mode: idx % 3 === 0 ? 'backlog_drain' : 'task',
          enabled: idx % 4 !== 0,
          cronExpr: `0 ${idx % 24} * * *`,
        }),
      );
      const runs = [
        {
          id: 'run_1',
          automationId: 'auto_1',
          taskId: 't_1',
          status: 'failed',
          note: 'command_error: vitest exited 1 (INFRA_ERROR)',
          triggeredAt: NOW_ISO,
        },
        {
          id: 'run_2',
          automationId: 'auto_2',
          taskId: 't_2',
          status: 'dispatched',
          note: '正常派发执行',
          triggeredAt: NOW_ISO,
        },
      ];

      mockAutomationsPageApis({ autos, runs });

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = mountRoot(host);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[project]}
            hosts={[hostOnline, hostOffline]}
            tasks={[]}
            initialTab="schedules"
            embeddedInSecondaryModal
            onOpenTask={vi.fn()}
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      // H9 pagination: 12 directory rows rendered initially + expand toggle
      expect(host.querySelectorAll('.cc-auto-dir-row')).toHaveLength(12);
      const expandBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('展开全部 (26)'),
      );
      expect(expandBtn?.getAttribute('aria-expanded')).toBe('false');

      // H13/H19: Raw machine diagnostic folded into <details> and humanized in visible headline
      const runRow1 = host.querySelector('[data-testid="automation-run-row-run_1"]')!;
      expect(runRow1.querySelector('.cc-auto-run-title')?.textContent).not.toMatch(/command_error|INFRA_ERROR/);
      expect(runRow1.querySelector('details pre')?.textContent).toContain('command_error:');

      // Expand all 26 rows and select item #2
      await act(async () => {
        expandBtn!.click();
      });
      expect(host.querySelectorAll('.cc-auto-dir-row')).toHaveLength(26);

      const dirRows = Array.from(host.querySelectorAll<HTMLButtonElement>('.cc-auto-dir-row'));
      await act(async () => {
        dirRows[1]!.click();
      });
      expect(host.querySelector('.cc-auto-hero-title')?.textContent).toBe('定时任务 #2');

      // Scoped run toggle: '仅当前任务' filters to auto_2 only
      const scopedBtn = Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '仅当前任务',
      );
      expect(scopedBtn).toBeTruthy();
      await act(async () => {
        scopedBtn!.click();
      });
      expect(host.querySelectorAll('[data-testid^="automation-run-row-"]')).toHaveLength(1);
      expect(host.querySelector('[data-testid="automation-run-row-run_2"]')).not.toBeNull();

      // Search input + IME 229 Enter guard + H2 reset
      const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="搜索定时任务"]')!;
      const imeEv = dispatchKeyDown(searchInput, 'Enter', { keyCode: 229, isComposing: true });
      expect(imeEv.defaultPrevented).toBe(true);

      await act(async () => {
        setInputValue(searchInput, '不存在的关键词XYZ');
      });
      expect(host.textContent).toContain('无匹配定时任务');
      const resetBtn = Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重置筛选',
      );
      expect(resetBtn).toBeTruthy();
      await act(async () => {
        resetBtn!.click();
      });
      expect(searchInput.value).toBe('');

      // Mobile/narrow pane switcher toggles data-mobile-pane
      const paneGroup = host.querySelector('[role="group"][aria-label="切换定时任务视图"]')!;
      const runsPaneBtn = Array.from(paneGroup.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('触发记录'),
      );
      await act(async () => {
        runsPaneBtn!.click();
      });
      expect(host.querySelector('.cc-auto-split')?.getAttribute('data-mobile-pane')).toBe('runs');

      // ConfirmArm two-step delete + Escape cancellation
      const delBtn = host.querySelector<HTMLButtonElement>('button[aria-label="删除 定时任务 #2"]')!;
      await act(async () => {
        delBtn.click();
      });
      expect(host.querySelector('button[aria-label="确认删除 定时任务 #2"]')).not.toBeNull();
      expect(hasActiveConfirmArm()).toBe(true);

      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(host.querySelector('button[aria-label="删除 定时任务 #2"]')).not.toBeNull();
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('renders EvolutionFoundationPanel with single rail category filter (zero duplicate bar) and 3 collapsed H18 inline disclosures', async () => {
      const hostOnline = makeHost();
      const project = makeProject();
      const learnings = [
        makeLearning({ id: 'l_style', category: 'persona_style', status: 'applied', title: '风格规则 A' }),
        makeLearning({ id: 'l_guard', category: 'defect_guardrail', status: 'proposed', title: '盲区护栏 B' }),
      ];
      mockAutomationsPageApis({ learnings });

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = mountRoot(host);

      await act(async () => {
        root.render(
          <AutomationsUsagePage
            projects={[project]}
            hosts={[hostOnline]}
            tasks={[]}
            initialTab="evolution"
            embeddedInSecondaryModal
            onOpenTask={vi.fn()}
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Exactly 1 category filter group (rendered in Proposal B left rail, hidden inside FoundationLearningsList)
      const filterGroups = host.querySelectorAll('[role="group"][aria-label="筛选底座记忆分类"]');
      expect(filterGroups).toHaveLength(1);
      expect(filterGroups[0]!.closest('.cc-auto-rail')).not.toBeNull();

      // H18: 3 collapsed quiet inline disclosures on initial mount
      const inlineStrip = host.querySelector('.cc-auto-inline-strip');
      expect(inlineStrip).not.toBeNull();
      const disclosures = Array.from(
        inlineStrip!.querySelectorAll<HTMLDetailsElement>(':scope > details.cc-auto-inline-disclosure'),
      );
      expect(disclosures).toHaveLength(3);
      expect(disclosures.every((d) => !d.open)).toBe(true);

      // Clicking left rail '盲区护栏' filters learnings list immediately
      const guardBtn = Array.from(filterGroups[0]!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('盲区护栏'),
      );
      expect(guardBtn).toBeTruthy();
      await act(async () => {
        guardBtn!.click();
      });
      expect(host.textContent).toContain('盲区护栏 B');
      expect(host.textContent).not.toContain('风格规则 A');
    });
  });
});
