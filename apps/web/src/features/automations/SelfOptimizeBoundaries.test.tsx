// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import type {
  CcAgentSelfOptimizationStatus,
  FeatureMicroSpecCardItem,
  OptimizationStageRecord,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectFeatureTreeView,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
  RoleExecutorOverrides,
} from '../../lib/api';
import {
  FeatureTreePanel,
  RoleExecutorsOverridePanel,
  SixRolePipelinePanel,
} from './FeatureTreePipelinePanels';
import { SelfOptActionInbox, type SelfOptActionInboxProps } from './selfopt/SelfOptActionInbox';
import {
  SelfOptTreeAndBacklog,
  type SelfOptTreeAndBacklogProps,
} from './selfopt/SelfOptTreeAndBacklog';
import {
  SelfOptimizeWorkspace,
  type SelfOptimizeWorkspaceProps,
} from './selfopt/SelfOptimizeWorkspace';
import { EMPTY_SELF_OPT_BUSY, type SelfOptSubView } from './selfopt/types';

const NOW_ISO = '2026-12-28T15:00:00.000Z';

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

function dispatchPointerDown(target: EventTarget): Event {
  const ev = new MouseEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
  });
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

function extractBalancedMediaBlocks(css: string, mediaPrelude: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf(mediaPrelude, cursor);
    if (start === -1) break;
    const openBrace = css.indexOf('{', start + mediaPrelude.length);
    if (openBrace === -1) break;
    const between = css.slice(start + mediaPrelude.length, openBrace).trim();
    if (between.length > 0) {
      cursor = start + mediaPrelude.length;
      continue;
    }
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push(css.slice(openBrace + 1, i - 1));
    cursor = i;
  }
  return blocks;
}

function stripBalancedMediaBlocks(css: string, mediaPrelude: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf(mediaPrelude, cursor);
    if (start === -1) {
      out += css.slice(cursor);
      break;
    }
    const openBrace = css.indexOf('{', start + mediaPrelude.length);
    if (openBrace === -1) {
      out += css.slice(cursor);
      break;
    }
    const between = css.slice(start + mediaPrelude.length, openBrace).trim();
    if (between.length > 0) {
      out += css.slice(cursor, start + mediaPrelude.length);
      cursor = start + mediaPrelude.length;
      continue;
    }
    out += css.slice(cursor, start);
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    cursor = i;
  }
  return out;
}

function extractCssRuleBodies(css: string, selectorRegex: RegExp): string[] {
  const bodies: string[] = [];
  const flags = selectorRegex.flags.includes('g') ? selectorRegex.flags : `${selectorRegex.flags}g`;
  const re = new RegExp(selectorRegex.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBrace = css.indexOf('{', match.index + match[0].length - 1);
    if (openBrace === -1) continue;
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    bodies.push(css.slice(openBrace + 1, i - 1));
  }
  return bodies;
}

function makeMicroSpec(cardId: string, sliceNodeKey: string, title: string): FeatureMicroSpecCardItem {
  return {
    cardId,
    batchId: 'batch-1',
    sliceNodeKey,
    title,
    surfaceKind: 'fullstack_ui',
    scenarios: ['UC-1 键盘与触控交互'],
    nonGoals: ['不引入破坏性变更'],
    thresholdsAndErrors: ['离线只读降级'],
    sevenStateMatrix: {
      empty: '空态引导',
      loading: '骨架加载',
      ready: '常规稳态',
      streaming: '实时同步',
      offlineQueued: '离线只读',
      errorRecoverable: '错误可重试',
      guardedDisabled: '禁用带原因',
    },
    zeroStubControls: ['全部按钮有真实处理器'],
    siblingInvariants: ['同批不破坏 Escape 分层'],
    tier1VerifyCommands: ['pnpm --filter @cc-agent/web test'],
    source: 'builtin',
  };
}

function makeFeatureNode(overrides: Partial<ProjectFeatureNodeItem> = {}): ProjectFeatureNodeItem {
  const nodeKey = overrides.nodeKey ?? 'node_1';
  const domainKey = overrides.domainKey ?? 'dom_1';
  return {
    id: `fn_${nodeKey}`,
    projectId: overrides.projectId ?? 'proj_a',
    nodeKey,
    domainKey,
    domainTitle: overrides.domainTitle ?? '核心域 1',
    domainOrder: overrides.domainOrder ?? 1,
    nodeOrder: overrides.nodeOrder ?? 1,
    title: overrides.title ?? `功能节点 ${nodeKey}`,
    description: overrides.description ?? '端到端功能描述',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: ['apps/web/src/App.tsx'],
    cloudPaths: [],
    hostPaths: [],
    testSuites: ['apps/web/src/App.test.tsx'],
    userScenarios: ['常规操作'],
    healthStatus: 'unscanned',
    healthScore: 80,
    scanCount: 0,
    repairCount: 0,
    consecPatchCount: 0,
    openFindingsCount: 0,
    recentErrorSignals: 0,
    cooldownUntil: null,
    inCooldown: false,
    lastScannedAt: null,
    lastRunId: null,
    lastSummary: '',
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeFeatureDomain(
  overrides: Partial<ProjectFeatureDomainItem> = {},
): ProjectFeatureDomainItem {
  const domainKey = overrides.domainKey ?? 'dom_1';
  return {
    domainKey,
    domainTitle: overrides.domainTitle ?? `功能域 ${domainKey}`,
    domainOrder: overrides.domainOrder ?? 1,
    totalNodes: overrides.nodes?.length ?? 1,
    coveredNodes: 0,
    healthyCooldownNodes: 0,
    needsAttentionNodes: 0,
    consolidateArchNodes: 0,
    runningNodes: 0,
    openFindingsCount: 0,
    recentErrorSignals: 0,
    nodes: overrides.nodes ?? [makeFeatureNode({ domainKey })],
    ...overrides,
  };
}

function makeFeatureTree(projectId: string, domains: ProjectFeatureDomainItem[]): ProjectFeatureTreeView {
  return {
    projectId,
    summary: {
      sourceKind: 'builtin',
      totalDomains: domains.length,
      totalModules: domains.reduce((acc, d) => acc + d.nodes.length, 0),
      totalNodes: domains.reduce((acc, d) => acc + d.totalNodes, 0),
      coveredNodes: domains.reduce((acc, d) => acc + d.coveredNodes, 0),
      unscannedNodes: 2,
      healthyCooldownNodes: 1,
      needsAttentionNodes: 1,
      consolidateArchNodes: 1,
      runningNodes: domains.reduce((acc, d) => acc + d.runningNodes, 0),
      totalMicroSpecs: 2,
      verifiedMicroSpecs: 1,
      coveragePercent: 50,
      recommendedNextNodeKey: domains[0]?.nodes[0]?.nodeKey ?? null,
      recommendedNextNodeTitle: domains[0]?.nodes[0]?.title ?? null,
      recommendedReason: '优先覆盖冷区',
    },
    domains,
  };
}

function makeOptimizationRun(
  overrides: Partial<ProjectOptimizationRunItem> = {},
): ProjectOptimizationRunItem {
  return {
    id: overrides.id ?? 'run_1',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    candidateTaskId: 't-sb-1',
    sessionId: 's-sb-1',
    auditDimension: 'ui-ux',
    branchName: 'cc-opt/r12-boundary',
    worktreePath: '/tmp/wt-r12',
    harness: 'codex',
    channelId: null,
    model: 'gpt-5.4',
    usedFallback: false,
    status: 'review_ready',
    disposalPolicy: 'review_card',
    touchedFilesCount: 2,
    additions: 24,
    deletions: 6,
    gateReport: {
      gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
      gate2Invariants: { passed: true, violations: [] },
      gate3Budget: { passed: true },
      gate4Verifiers: { passed: true, results: [] },
    },
    summary: 'Round 12 边界验证提案',
    mergedCommitSha: null,
    createdAt: NOW_ISO,
    completedAt: NOW_ISO,
    ...overrides,
  };
}

function makeFinding(
  overrides: Partial<ProjectOptimizationFindingItem> = {},
): ProjectOptimizationFindingItem {
  const id = overrides.id ?? 'f_1';
  return {
    id,
    projectId: 'proj_cc',
    canonicalRepoKey: 'cc-agent',
    auditDimension: 'ui-ux',
    featureNodeKey: 'node_1',
    surface: 'ui_ux',
    disposalTrack: 'ui_review_card',
    severity: 'high',
    title: `问题 ${id}`,
    description: `描述 ${id}`,
    evidence: 'SelfOptimizeWorkspace.tsx:100',
    filePaths: ['apps/web/src/features/automations/selfopt/SelfOptimizeWorkspace.tsx'],
    status: 'open',
    claimedRunId: null,
    sourceRunId: 'run_disc',
    resolvedRunId: null,
    resolvedCommitSha: null,
    attemptCount: 0,
    lastError: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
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
      id: 'auto_1',
      name: 'CC-AGENT 6 维巡检',
      cronExpr: '0 */6 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      runCount: 3,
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
    projectConfig: {
      projectId: 'proj_cc',
      projectName: 'CC-AGENT',
      hostId: 'host_mac',
      hostOnline: true,
      enabled: true,
      residentTaskId: 't-evo-1',
      automationId: 'auto_1',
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

function makeWorkspaceProps(
  overrides: Partial<SelfOptimizeWorkspaceProps> = {},
): SelfOptimizeWorkspaceProps {
  const status = overrides.selfOptStatus ?? makeBaseSelfOpt();
  return {
    selfOptStatus: status,
    residentStatus: null,
    foundationStatus: null,
    learnings: [],
    selectedOptProjectId: 'proj_cc',
    managedProjectOptions: [
      { value: 'proj_cc', label: 'CC-AGENT (MacBook-Pro)' },
      { value: 'proj_pay', label: 'payments-service (MacBook-Pro)' },
    ],
    projectName: 'CC-AGENT',
    hostName: 'MacBook-Pro',
    hostOffline: false,
    showHostInMeta: true,
    isResidentProject: true,
    optTaskMeta: status.task,
    boundOptHarness: 'codex',
    boundOptModel: 'gpt-5.4',
    boundOptEffort: 'high',
    hasActiveOptRun: false,
    pollDegraded: false,
    pendingReviewRuns: [],
    pendingApprovalRuns: [],
    optimizationRuns: [],
    optimizationFindings: [],
    subView: 'overview',
    onChangeSubView: vi.fn(),
    findingStatusFilter: 'open',
    findingSurfaceFilter: 'all',
    showAllFindings: false,
    optRunFilter: 'all',
    showAllOptRuns: false,
    selfOptFilter: 'all',
    expandedDiffRunId: null,
    loadingDiffRunId: null,
    rejectNoteByRunId: {},
    showRejectNoteRunId: null,
    showHistoryRejectNoteRunId: null,
    quickFeedback: '',
    roleDraftDirty: false,
    busyScopes: { ...EMPTY_SELF_OPT_BUSY },
    optExecSelectValue: 'host:host_mac::builtin:codex',
    optExecOptions: [{ value: 'host:host_mac::builtin:codex', label: 'Codex', group: 'MacBook-Pro' }],
    optModelValue: 'gpt-5.4',
    optModelOptions: [{ value: 'gpt-5.4', label: 'gpt-5.4' }],
    optEffortValue: 'high',
    optEffortOptions: [{ value: 'high', label: '高' }],
    singleFixedEffort: false,
    effectiveCatalogs: [],
    channelById: new Map(),
    effectiveOptHostId: 'host_mac',
    formatRunStatus: (s) => s,
    renderDiffBox: () => <div data-testid="mock-diff-box">diff</div>,
    renderRotationChain: () => null,
    renderArchiveButton: () => null,
    renderRevisionsSection: () => null,
    onSelectProject: vi.fn(),
    onRetryPoll: vi.fn(),
    onOpenResidentSession: vi.fn(),
    onRunPrimarySmartScan: vi.fn(),
    onTriggerGlobalScan: vi.fn(),
    onTriggerBroadDiscovery: vi.fn().mockResolvedValue(undefined),
    onRunFeatureTree: vi.fn().mockResolvedValue(undefined),
    onSyncFeatureTree: vi.fn().mockResolvedValue(undefined),
    onRepairFindings: vi.fn().mockResolvedValue(undefined),
    onUpdateFindingStatus: vi.fn().mockResolvedValue(undefined),
    onBatchUpdateFindingsStatus: vi.fn().mockResolvedValue(true),
    onDelegateAllFindings: vi.fn().mockResolvedValue(undefined),
    onPauseDelegateAllFindings: vi.fn().mockResolvedValue(undefined),
    onTriggerDimensionScan: vi.fn().mockResolvedValue(undefined),
    onSandboxToolApproval: vi.fn(),
    onDisposeRun: vi.fn(),
    onToggleDiff: vi.fn(),
    onFocusDiffSlice: vi.fn(),
    onSetShowRejectNoteRunId: vi.fn(),
    onSetShowHistoryRejectNoteRunId: vi.fn(),
    onChangeRejectNote: vi.fn(),
    onChangeFindingStatusFilter: vi.fn(),
    onChangeFindingSurfaceFilter: vi.fn(),
    onToggleShowAllFindings: vi.fn(),
    onChangeOptRunFilter: vi.fn(),
    onToggleShowAllOptRuns: vi.fn(),
    onChangeSelfOptFilter: vi.fn(),
    onUpdateDisposalPolicy: vi.fn(),
    onUpdateUiDisposalPolicy: vi.fn(),
    onToggleProjectEnabled: vi.fn(),
    onSynthesizeBench: vi.fn(),
    onSelectExecutorRaw: vi.fn(),
    onSelectModel: vi.fn(),
    onSelectEffort: vi.fn(),
    onSyncLiveModels: vi.fn(),
    onSaveRoleExecutors: vi.fn().mockResolvedValue(undefined),
    onRoleDraftDirtyChange: vi.fn(),
    onChangeQuickFeedback: vi.fn(),
    onSubmitQuickFeedback: vi.fn(),
    onApplyLearning: vi.fn(),
    onBatchLearningAction: vi.fn().mockResolvedValue(true),
    onOpenFoundationTab: vi.fn(),
    onOpenTask: vi.fn(),
    ...overrides,
  };
}

function makeActionInboxProps(
  overrides: Partial<SelfOptActionInboxProps> = {},
): SelfOptActionInboxProps {
  return {
    pendingApprovalRuns: [],
    pendingReviewRuns: [],
    compactReviewSummary: false,
    onExpandReviews: vi.fn(),
    hostOffline: false,
    busyScopes: { ...EMPTY_SELF_OPT_BUSY },
    highlightedRunId: null,
    expandedDiffRunId: null,
    loadingDiffRunId: null,
    activeDiffSliceByRunId: {},
    rejectNoteByRunId: {},
    showRejectNoteRunId: null,
    onSetShowRejectNoteRunId: vi.fn(),
    onChangeRejectNote: vi.fn(),
    onToggleDiff: vi.fn(),
    onFocusDiffSlice: vi.fn(),
    renderDiffBox: (id) => <div data-testid={`diff-box-${id}`}>diff {id}</div>,
    onSandboxToolApproval: vi.fn(),
    onDisposeRun: vi.fn(),
    onOpenTask: vi.fn(),
    ...overrides,
  };
}

function makeTreeAndBacklogProps(
  overrides: Partial<SelfOptTreeAndBacklogProps> = {},
): SelfOptTreeAndBacklogProps {
  return {
    selfOptStatus: makeBaseSelfOpt(),
    latestRun: null,
    optimizationFindings: [],
    findingStatusFilter: 'open',
    findingSurfaceFilter: 'all',
    showAllFindings: false,
    hasActiveOptRun: false,
    activeRunningCount: 0,
    hostOffline: false,
    activeProjectId: 'proj_cc',
    busyScopes: { ...EMPTY_SELF_OPT_BUSY },
    onChangeFindingStatusFilter: vi.fn(),
    onChangeFindingSurfaceFilter: vi.fn(),
    onToggleShowAllFindings: vi.fn(),
    onRunFeatureTree: vi.fn().mockResolvedValue(undefined),
    onSyncFeatureTree: vi.fn().mockResolvedValue(undefined),
    onTriggerBroadDiscovery: vi.fn().mockResolvedValue(undefined),
    onRepairFindings: vi.fn().mockResolvedValue(undefined),
    onUpdateFindingStatus: vi.fn().mockResolvedValue(undefined),
    onBatchUpdateFindingsStatus: vi.fn().mockResolvedValue(true),
    onDelegateAllFindings: vi.fn().mockResolvedValue(undefined),
    onPauseDelegateAllFindings: vi.fn().mockResolvedValue(undefined),
    onTriggerDimensionScan: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('Round 12 Self-Optimize Workspace & Backlog/Diff Review UI Boundaries', () => {
  const activeRoots: Root[] = [];

  const mountRoot = (el: HTMLElement): Root => {
    const r = createRoot(el);
    activeRoots.push(r);
    return r;
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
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
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
  });

  describe('1. SelfOptimizeWorkspace.tsx boundaries', () => {
    it('supports roving tabIndex, ArrowRight/ArrowLeft/Home/End focus movement, IME guard, and aria-controls/aria-labelledby wiring on subtabs', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      function Harness() {
        const [subView, setSubView] = useState<SelfOptSubView>('overview');
        return (
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              subView,
              onChangeSubView: setSubView,
            })}
          />
        );
      }

      await act(async () => {
        root.render(<Harness />);
      });

      const tablist = container.querySelector<HTMLDivElement>(
        '[data-testid="self-opt-subtabs"][role="tablist"]',
      )!;
      expect(tablist).toBeTruthy();
      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
      expect(tabs).toHaveLength(4);

      const assertTabState = (activeIdx: number) => {
        const panel = container.querySelector<HTMLDivElement>('[role="tabpanel"]')!;
        expect(panel).toBeTruthy();
        tabs.forEach((tab, idx) => {
          const isActive = idx === activeIdx;
          expect(tab.getAttribute('aria-selected')).toBe(String(isActive));
          expect(tab.tabIndex).toBe(isActive ? 0 : -1);
          expect(tab.id).toBeTruthy();
          expect(tab.getAttribute('aria-controls')).toBeTruthy();
        });
        expect(panel.id).toBe(tabs[activeIdx]!.getAttribute('aria-controls'));
        expect(panel.getAttribute('aria-labelledby')).toBe(tabs[activeIdx]!.id);
      };

      assertTabState(0);

      await act(async () => {
        tabs[0]!.focus();
        dispatchKeyDown(tabs[0]!, 'ArrowRight');
      });
      assertTabState(1);
      expect(document.activeElement).toBe(tabs[1]);

      await act(async () => {
        dispatchKeyDown(tabs[1]!, 'End');
      });
      assertTabState(3);
      expect(document.activeElement).toBe(tabs[3]);

      await act(async () => {
        dispatchKeyDown(tabs[3]!, 'ArrowRight');
      });
      assertTabState(0);
      expect(document.activeElement).toBe(tabs[0]);

      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'ArrowLeft');
      });
      assertTabState(3);
      expect(document.activeElement).toBe(tabs[3]);

      await act(async () => {
        dispatchKeyDown(tabs[3]!, 'Home');
      });
      assertTabState(0);
      expect(document.activeElement).toBe(tabs[0]);

      // IME composition guards: isComposing and keyCode 229 must be ignored
      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { isComposing: true });
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { keyCode: 229 });
      });
      assertTabState(0);
      expect(document.activeElement).toBe(tabs[0]);
    });

    it('traverses Split CTA role="menu" via ArrowDown/ArrowUp/Home/End, closes on Tab, main CTA click (N2), outside pointerdown, and Escape with focus restoration', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onRunPrimarySmartScan = vi.fn();

      await act(async () => {
        root.render(
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              onRunPrimarySmartScan,
            })}
          />,
        );
      });

      const caret = container.querySelector<HTMLButtonElement>('.cc-so-split-caret')!;
      const mainBtn = container.querySelector<HTMLButtonElement>('.cc-so-split-main')!;
      expect(caret.getAttribute('aria-haspopup')).toBe('menu');
      expect(caret.getAttribute('aria-expanded')).toBe('false');
      expect(caret.getAttribute('aria-controls')).toBeNull();

      // IME 229 / isComposing on caret must not open menu
      await act(async () => {
        caret.focus();
        dispatchKeyDown(caret, 'ArrowDown', { keyCode: 229 });
        dispatchKeyDown(caret, 'ArrowUp', { isComposing: true });
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();

      // ArrowDown on caret opens menu & focuses FIRST enabled item
      await act(async () => {
        caret.focus();
        dispatchKeyDown(caret, 'ArrowDown');
      });
      const menu1 = container.querySelector<HTMLDivElement>('[data-testid="self-opt-split-menu"]')!;
      expect(menu1).toBeTruthy();
      expect(menu1.getAttribute('role')).toBe('menu');
      expect(menu1.getAttribute('data-escape-trap')).toBe('true');
      expect(caret.getAttribute('aria-expanded')).toBe('true');
      expect(caret.getAttribute('aria-controls')).toBe(menu1.id);

      const items1 = Array.from(menu1.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      expect(items1).toHaveLength(3);
      expect(document.activeElement).toBe(items1[0]);

      // ArrowDown / End / ArrowDown wrap / ArrowUp wrap / Home
      await act(async () => {
        dispatchKeyDown(menu1, 'ArrowDown');
      });
      expect(document.activeElement).toBe(items1[1]);

      await act(async () => {
        dispatchKeyDown(menu1, 'End');
      });
      expect(document.activeElement).toBe(items1[2]);

      await act(async () => {
        dispatchKeyDown(menu1, 'ArrowDown');
      });
      expect(document.activeElement).toBe(items1[0]);

      await act(async () => {
        dispatchKeyDown(menu1, 'ArrowUp');
      });
      expect(document.activeElement).toBe(items1[2]);

      await act(async () => {
        dispatchKeyDown(menu1, 'Home');
      });
      expect(document.activeElement).toBe(items1[0]);

      // Tab closes menu
      await act(async () => {
        dispatchKeyDown(menu1, 'Tab');
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();
      expect(caret.getAttribute('aria-expanded')).toBe('false');

      // ArrowUp on caret opens menu & focuses LAST enabled item
      await act(async () => {
        caret.focus();
        dispatchKeyDown(caret, 'ArrowUp');
      });
      const items2 = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="self-opt-split-menu"] [role="menuitem"]'),
      );
      expect(document.activeElement).toBe(items2[items2.length - 1]);

      // Clicking .cc-so-split-main while open closes menu AND invokes primary action (N2)
      await act(async () => {
        mainBtn.click();
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();
      expect(onRunPrimarySmartScan).toHaveBeenCalledTimes(1);

      // Outside pointerdown closes menu
      await act(async () => {
        caret.click();
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();
      await act(async () => {
        dispatchPointerDown(document.body);
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();

      // Escape closes menu & restores focus to .cc-so-split-caret (IME 229 Escape ignored)
      await act(async () => {
        caret.click();
      });
      const items3 = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="self-opt-split-menu"] [role="menuitem"]'),
      );
      await act(async () => {
        items3[0]!.focus();
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      let escEv!: KeyboardEvent;
      await act(async () => {
        escEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escEv.defaultPrevented).toBe(true);
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();
      await flushRaf();
      expect(document.activeElement).toBe(caret);
    });

    it('handles topmost modal layering (B1): closes split menu when a lower dialog precedes SecondaryModal at same z-index, and yields Escape to higher/later or standalone-blocking modals', async () => {
      // Case A: Lower modal BEFORE SecondaryModal in DOM at same z-index -> NO Escape deadlock!
      const lowerBackdrop = document.createElement('div');
      lowerBackdrop.className = 'v3-modal-backdrop';
      lowerBackdrop.setAttribute('role', 'dialog');
      lowerBackdrop.setAttribute('aria-modal', 'true');
      lowerBackdrop.style.zIndex = '100';
      document.body.appendChild(lowerBackdrop);

      const secondaryBackdrop = document.createElement('div');
      secondaryBackdrop.className = 'v3-modal-backdrop v3-secondary-modal-backdrop';
      secondaryBackdrop.setAttribute('role', 'dialog');
      secondaryBackdrop.setAttribute('aria-modal', 'true');
      secondaryBackdrop.style.zIndex = '100';
      document.body.appendChild(secondaryBackdrop);

      const rootA = mountRoot(secondaryBackdrop);
      await act(async () => {
        rootA.render(<SelfOptimizeWorkspace {...makeWorkspaceProps()} />);
      });

      const caretA = secondaryBackdrop.querySelector<HTMLButtonElement>('.cc-so-split-caret')!;
      await act(async () => {
        caretA.click();
      });
      expect(secondaryBackdrop.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      let escLowerEv!: KeyboardEvent;
      await act(async () => {
        escLowerEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escLowerEv.defaultPrevented).toBe(true);
      expect(secondaryBackdrop.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();
      await flushRaf();
      expect(document.activeElement).toBe(caretA);

      // Case B: Higher z-index modal above SecondaryModal -> split menu yields Escape cleanly
      await act(async () => {
        caretA.click();
      });
      expect(secondaryBackdrop.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      const higherBackdrop = document.createElement('div');
      higherBackdrop.className = 'v3-modal-backdrop v3-confirm-modal-backdrop';
      higherBackdrop.setAttribute('role', 'dialog');
      higherBackdrop.setAttribute('aria-modal', 'true');
      higherBackdrop.style.zIndex = '200';
      document.body.appendChild(higherBackdrop);

      let escHigherEv!: KeyboardEvent;
      await act(async () => {
        escHigherEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escHigherEv.defaultPrevented).toBe(false);
      expect(secondaryBackdrop.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      // Case B2: Later DOM modal at same z-index also takes precedence over SecondaryModal
      higherBackdrop.style.zIndex = '100';
      let escLaterSameZEv!: KeyboardEvent;
      await act(async () => {
        escLaterSameZEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escLaterSameZEv.defaultPrevented).toBe(false);
      expect(secondaryBackdrop.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      // Clean up Case A/B DOM before Case C
      act(() => rootA.unmount());
      lowerBackdrop.remove();
      secondaryBackdrop.remove();
      higherBackdrop.remove();

      // Case C: Standalone workspace (not inside a modal) yields Escape whenever any modal is visible above
      const standaloneHost = document.createElement('div');
      document.body.appendChild(standaloneHost);
      const rootC = mountRoot(standaloneHost);
      await act(async () => {
        rootC.render(<SelfOptimizeWorkspace {...makeWorkspaceProps()} />);
      });

      const caretC = standaloneHost.querySelector<HTMLButtonElement>('.cc-so-split-caret')!;
      await act(async () => {
        caretC.click();
      });
      expect(standaloneHost.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      const overlayDialog = document.createElement('div');
      overlayDialog.className = 'v3-modal-backdrop';
      overlayDialog.setAttribute('role', 'dialog');
      overlayDialog.setAttribute('aria-modal', 'true');
      overlayDialog.style.zIndex = '100';
      document.body.appendChild(overlayDialog);

      let escStandaloneEv!: KeyboardEvent;
      await act(async () => {
        escStandaloneEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escStandaloneEv.defaultPrevented).toBe(false);
      expect(standaloneHost.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();
      overlayDialog.remove();
    });

    it('auto-clears pendingProjectSwitchId when roleDraftDirty flips back to false or selectedOptProjectId changes externally', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onSelectProject = vi.fn();

      await act(async () => {
        root.render(
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              selectedOptProjectId: 'proj_cc',
              roleDraftDirty: true,
              onSelectProject,
            })}
          />,
        );
      });

      const pickProject = async (labelSubstring: string) => {
        const trigger = container.querySelector<HTMLButtonElement>(
          'button[aria-label="选择自优化目标项目"]',
        )!;
        await act(async () => {
          trigger.click();
        });
        const opt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-studio-select-opt')).find(
          (el) => el.textContent?.includes(labelSubstring),
        )!;
        expect(opt).toBeTruthy();
        await act(async () => {
          opt.click();
        });
      };

      // Trigger pending switch banner while dirty
      await pickProject('payments-service');
      expect(onSelectProject).not.toHaveBeenCalled();
      expect(container.textContent).toContain('切换项目将会丢弃这些草稿');

      // Flipping roleDraftDirty back to false immediately clears pendingProjectSwitchId
      await act(async () => {
        root.render(
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              selectedOptProjectId: 'proj_cc',
              roleDraftDirty: false,
              onSelectProject,
            })}
          />,
        );
      });
      expect(container.textContent).not.toContain('切换项目将会丢弃这些草稿');

      // Re-arm pendingProjectSwitchId while dirty, then change selectedOptProjectId externally
      await act(async () => {
        root.render(
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              selectedOptProjectId: 'proj_cc',
              roleDraftDirty: true,
              onSelectProject,
            })}
          />,
        );
      });
      await pickProject('payments-service');
      expect(container.textContent).toContain('切换项目将会丢弃这些草稿');

      await act(async () => {
        root.render(
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              selectedOptProjectId: 'proj_pay',
              roleDraftDirty: true,
              onSelectProject,
            })}
          />,
        );
      });
      expect(container.textContent).not.toContain('切换项目将会丢弃这些草稿');
    });
  });

  describe('2. SelfOptActionInbox.tsx boundaries', () => {
    it('enforces Escape popover priority (B1 + B2): closes split menu before reject box, restores focus to reject trigger, and removes capture listener in compactReviewSummary', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const run = makeOptimizationRun({ id: 'run_prio' });
      const onRejectIdChangeSpy = vi.fn();

      function Harness() {
        const [subView, setSubView] = useState<SelfOptSubView>('overview');
        const [showRejectNoteRunId, setShowRejectNoteRunId] = useState<string | null>(null);
        const [notes, setNotes] = useState<Record<string, string>>({});
        return (
          <SelfOptimizeWorkspace
            {...makeWorkspaceProps({
              subView,
              onChangeSubView: setSubView,
              pendingReviewRuns: [run],
              optimizationRuns: [run],
              showRejectNoteRunId,
              rejectNoteByRunId: notes,
              onSetShowRejectNoteRunId: (id) => {
                onRejectIdChangeSpy(id);
                setShowRejectNoteRunId(id);
              },
              onChangeRejectNote: (id, val) => setNotes((prev) => ({ ...prev, [id]: val })),
            })}
          />
        );
      }

      await act(async () => {
        root.render(<Harness />);
      });

      // Open reject box FIRST (so its capture listener registers earlier on window), then open split menu SECOND
      const rejectTrigger = container.querySelector<HTMLButtonElement>(
        'button[data-reject-trigger="run_prio"]',
      )!;
      const splitCaret = container.querySelector<HTMLButtonElement>('.cc-so-split-caret')!;

      await act(async () => {
        rejectTrigger.click();
      });
      expect(container.querySelector('[data-testid="opt-reject-box-run_prio"]')).toBeTruthy();

      await act(async () => {
        splitCaret.click();
      });
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeTruthy();

      // Escape #1: MUST close .cc-so-split-menu FIRST without closing opt-reject-box
      let esc1!: KeyboardEvent;
      await act(async () => {
        esc1 = dispatchKeyDown(window, 'Escape');
      });
      expect(esc1.defaultPrevented).toBe(true);
      expect(container.querySelector('[data-testid="self-opt-split-menu"]')).toBeNull();
      expect(container.querySelector('[data-testid="opt-reject-box-run_prio"]')).toBeTruthy();

      // Escape #2: closes opt-reject-box and restores focus to button[data-reject-trigger]
      let esc2!: KeyboardEvent;
      await act(async () => {
        esc2 = dispatchKeyDown(window, 'Escape');
      });
      expect(esc2.defaultPrevented).toBe(true);
      expect(container.querySelector('[data-testid="opt-reject-box-run_prio"]')).toBeNull();
      await flushRaf();
      expect(document.activeElement).toBe(rejectTrigger);

      // Re-open reject box, then switch to 'explore' (compactReviewSummary=true) -> zero ghost Escape trap!
      await act(async () => {
        rejectTrigger.click();
      });
      expect(container.querySelector('[data-testid="opt-reject-box-run_prio"]')).toBeTruthy();
      onRejectIdChangeSpy.mockClear();

      const exploreTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="self-opt-subtabs"] button[role="tab"]'),
      )[1]!;
      await act(async () => {
        exploreTab.click();
      });
      expect(container.querySelector('[data-testid="optimization-review-compact-strip"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="opt-reject-box-run_prio"]')).toBeNull();

      let escCompact!: KeyboardEvent;
      await act(async () => {
        escCompact = dispatchKeyDown(window, 'Escape');
      });
      expect(escCompact.defaultPrevented).toBe(false);
      expect(onRejectIdChangeSpy).not.toHaveBeenCalled();
    });

    it('guards Enter/Escape during busyScopes.disposeRun (B6 + N4) and auto-disarms discardConfirm/forceMergeConfirm on busy, compact, offline, or removed run', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const riskyRun = makeOptimizationRun({
        id: 'run_risky',
        gateReport: {
          gate1Diff: { passed: true, touchedFiles: ['apps/web/src/App.tsx'] },
          gate2Invariants: { passed: false, violations: ['体积告警'] },
          gate3Budget: { passed: true },
          gate4Verifiers: { passed: true, results: [] },
        },
      });
      const onDisposeRun = vi.fn();
      const onSetShowRejectNoteRunId = vi.fn();

      // 1. Busy disposeRun blocks Enter submit AND blocks Escape close while keeping data-escape-trap="true"
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              showRejectNoteRunId: 'run_risky',
              rejectNoteByRunId: { run_risky: '范围过大' },
              busyScopes: { ...EMPTY_SELF_OPT_BUSY, disposeRun: 'run_risky' },
              onDisposeRun,
              onSetShowRejectNoteRunId,
            })}
          />,
        );
      });

      const rejectBox = container.querySelector<HTMLDivElement>('[data-testid="opt-reject-box-run_risky"]')!;
      expect(rejectBox.getAttribute('data-escape-trap')).toBe('true');
      const rejectInput = rejectBox.querySelector<HTMLInputElement>('input[aria-label="驳回优化提案原因"]')!;

      await act(async () => {
        rejectInput.focus();
        dispatchKeyDown(rejectInput, 'Enter');
        dispatchKeyDown(rejectInput, 'Escape');
        dispatchKeyDown(window, 'Escape');
      });
      expect(onDisposeRun).not.toHaveBeenCalled();
      expect(onSetShowRejectNoteRunId).not.toHaveBeenCalled();

      // 2. Armed discardConfirm auto-disarms when busyScopes.disposeRun becomes truthy
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      const findBtn = (label: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(label),
        );

      await act(async () => {
        findBtn('驳回并丢弃沙箱')!.click();
      });
      expect(findBtn('确认驳回丢弃？')).toBeTruthy();
      expect(hasActiveConfirmArm()).toBe(true);

      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              busyScopes: { ...EMPTY_SELF_OPT_BUSY, disposeRun: 'other_run' },
              onDisposeRun,
            })}
          />,
        );
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(findBtn('确认驳回丢弃？')).toBeUndefined();

      // 3. Armed forceMergeConfirm auto-disarms when compactReviewSummary flips to true
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      await act(async () => {
        findBtn('含告警 · 仍批准合入')!.click();
      });
      expect(findBtn('确认强制合入？')).toBeTruthy();
      expect(hasActiveConfirmArm()).toBe(true);

      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              compactReviewSummary: true,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 4. Armed discardConfirm & forceMergeConfirm auto-disarm when target run disappears from queue
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              compactReviewSummary: false,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      await act(async () => {
        findBtn('驳回并丢弃沙箱')!.click();
        findBtn('含告警 · 仍批准合入')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);

      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [makeOptimizationRun({ id: 'run_different' })],
              compactReviewSummary: false,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // 5. Armed forceMergeConfirm also auto-disarms if hostOffline flips to true
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              hostOffline: false,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      await act(async () => {
        findBtn('含告警 · 仍批准合入')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [riskyRun],
              hostOffline: true,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY },
              onDisposeRun,
            })}
          />,
        );
      });
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('renders two-step confirmed 一键清空待确认提案 button when >= 2 proposals exist, blocks rapid double-fire, and auto-disarms when count drops below 2', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      let resolveBatch!: () => void;
      const onBatchDiscardPendingReviews = vi.fn(
        () =>
          new Promise<void>((res) => {
            resolveBatch = res;
          }),
      );
      const runA = makeOptimizationRun({ id: 'run_batch_a', branchName: 'evo/a' });
      const runB = makeOptimizationRun({ id: 'run_batch_b', branchName: 'evo/b' });

      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [runA, runB],
              onBatchDiscardPendingReviews,
            })}
          />,
        );
      });

      const batchBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="batch-discard-pending-reviews-btn"]',
      )!;
      expect(batchBtn).not.toBeNull();
      expect(batchBtn.textContent).toContain('一键清空待确认提案 (2)');

      // Step 1: First click arms only (never fires destructive call immediately)
      await act(async () => {
        batchBtn.click();
      });
      expect(onBatchDiscardPendingReviews).not.toHaveBeenCalled();
      expect(batchBtn.textContent).toContain('确认清空全部 2 项提案');

      // Dropping count below 2 auto-disarms cleanly
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [runA],
              onBatchDiscardPendingReviews,
            })}
          />,
        );
      });
      expect(
        container.querySelector('[data-testid="batch-discard-pending-reviews-btn"]'),
      ).toBeNull();
      expect(hasActiveConfirmArm()).toBe(false);

      // Re-render with 2 runs -> arm -> confirm -> verify single-flight guard while pending
      await act(async () => {
        root.render(
          <SelfOptActionInbox
            {...makeActionInboxProps({
              pendingReviewRuns: [runA, runB],
              onBatchDiscardPendingReviews,
            })}
          />,
        );
      });
      const btn2 = container.querySelector<HTMLButtonElement>(
        '[data-testid="batch-discard-pending-reviews-btn"]',
      )!;
      await act(async () => {
        btn2.click();
      });
      await act(async () => {
        btn2.click();
      });
      expect(onBatchDiscardPendingReviews).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveBatch();
      });
    });

    it('auto-focuses reject input one-shot on open without stealing focus from submit button on re-render, and exposes aria-expanded/aria-pressed on diff, reject & slice buttons', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const epicRun = makeOptimizationRun({
        id: 'run_epic',
        epicSliceReceipts: [
          {
            sliceIndex: 0,
            sliceId: 'S1',
            title: '子功能 1',
            goal: 'goal 1',
            status: 'passed',
            coreLoopChecklist: ['闭环 1'],
            allowedFiles: ['a.tsx'],
            touchedFiles: ['a.tsx'],
            additions: 10,
            deletions: 2,
          },
          {
            sliceIndex: 1,
            sliceId: 'S2',
            title: '子功能 2',
            goal: 'goal 2',
            status: 'passed',
            coreLoopChecklist: ['闭环 2'],
            allowedFiles: ['b.tsx'],
            touchedFiles: ['b.tsx'],
            additions: 8,
            deletions: 1,
          },
        ],
      });

      let expandedDiffRunId: string | null = null;
      let activeDiffSliceByRunId: Record<string, string> = {};
      let showRejectNoteRunId: string | null = null;
      let rejectNoteByRunId: Record<string, string> = { run_epic: '初始原因' };
      let highlightedRunId: string | null = null;

      const renderInbox = async () => {
        await act(async () => {
          root.render(
            <SelfOptActionInbox
              {...makeActionInboxProps({
                pendingReviewRuns: [epicRun],
                expandedDiffRunId,
                activeDiffSliceByRunId,
                showRejectNoteRunId,
                rejectNoteByRunId,
                highlightedRunId,
                onToggleDiff: (id) => {
                  expandedDiffRunId = expandedDiffRunId === id ? null : id;
                  void renderInbox();
                },
                onFocusDiffSlice: (runId, sliceId) => {
                  expandedDiffRunId = runId;
                  activeDiffSliceByRunId = { ...activeDiffSliceByRunId, [runId]: sliceId };
                  void renderInbox();
                },
                onSetShowRejectNoteRunId: (id) => {
                  showRejectNoteRunId = id;
                  void renderInbox();
                },
                onChangeRejectNote: (id, val) => {
                  rejectNoteByRunId = { ...rejectNoteByRunId, [id]: val };
                  void renderInbox();
                },
              })}
            />,
          );
        });
      };

      await renderInbox();

      const diffToggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看代码变更 Diff'),
      )!;
      const rejectToggle = container.querySelector<HTMLButtonElement>(
        'button[data-reject-trigger="run_epic"]',
      )!;
      const slice1Btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="epic-slice-card-run_epic-S1"] button',
      )!;
      const slice2Btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="epic-slice-card-run_epic-S2"] button',
      )!;

      expect(diffToggle.getAttribute('aria-expanded')).toBe('false');
      expect(rejectToggle.getAttribute('aria-expanded')).toBe('false');
      expect(slice1Btn.getAttribute('aria-pressed')).toBe('false');
      expect(slice2Btn.getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        slice1Btn.click();
      });
      expect(diffToggle.getAttribute('aria-expanded')).toBe('true');
      expect(slice1Btn.getAttribute('aria-pressed')).toBe('true');
      expect(slice2Btn.getAttribute('aria-pressed')).toBe('false');

      // Open reject box -> auto-focuses reject input one-shot
      await act(async () => {
        rejectToggle.click();
      });
      expect(rejectToggle.getAttribute('aria-expanded')).toBe('true');
      const rejectBox = container.querySelector<HTMLDivElement>('[data-testid="opt-reject-box-run_epic"]')!;
      const rejectInput = rejectBox.querySelector<HTMLInputElement>('input[aria-label="驳回优化提案原因"]')!;
      const submitRejectBtn = Array.from(rejectBox.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('提交驳回并丢弃'),
      )!;
      expect(document.activeElement).toBe(rejectInput);

      // Move focus to submit button, then re-render parent with new props WITHOUT touching focus -> MUST NOT steal focus back to rejectInput
      await act(async () => {
        submitRejectBtn.focus();
      });
      expect(document.activeElement).toBe(submitRejectBtn);

      highlightedRunId = 'run_epic';
      rejectNoteByRunId = { run_epic: '补充后的驳回原因' };
      await renderInbox();
      expect(document.activeElement).toBe(submitRejectBtn);
    });
  });

  describe('3. FeatureTreePipelinePanels.tsx boundaries', () => {
    it('auto-expands an unset running module and preserves explicit choices across polls and projects', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const handlers = {
        busyKey: null,
        hasActiveRun: true,
        onRunNextAuto: vi.fn(),
        onRunDomain: vi.fn(),
        onRunNode: vi.fn(),
        onSyncTree: vi.fn(),
      };
      const renderPoll = async (projectId: string, healthStatus: ProjectFeatureNodeItem['healthStatus']) => {
        const tree = makeFeatureTree(projectId, [makeFeatureDomain({
          nodes: [makeFeatureNode({
            nodeKey: 'module_shared',
            children: [makeFeatureNode({ nodeKey: 'slice_shared', healthStatus })],
          })],
        })]);
        await act(async () => root.render(<FeatureTreePanel featureTree={tree} {...handlers} />));
      };
      const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="toggle-sub-slices-module_shared"]')!;

      await renderPoll('proj_a', 'unscanned');
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      await renderPoll('proj_a', 'running');
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      await act(async () => toggle().click());
      await renderPoll('proj_a', 'running');
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      await renderPoll('proj_b', 'consolidate_arch');
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      await renderPoll('proj_a', 'consolidate_arch');
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      await act(async () => toggle().click());
      await renderPoll('proj_a', 'unscanned');
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
    });

    it('supports roving tabIndex, consecutive ArrowRight/ArrowDown/ArrowLeft/ArrowUp/Home/End focus stepping, and IME 229 guard on 6-Role step cards', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const stages: OptimizationStageRecord[] = [
        { role: 'scanner', status: 'passed', round: 1, harness: 'codex', model: 'gpt-5.4', summary: '扫描完成' },
        { role: 'architect', status: 'running', round: 1, harness: 'codex', model: 'gpt-5.4', summary: '方案设计中' },
        { role: 'implementer', status: 'pending', round: 1 },
        { role: 'reviewer', status: 'pending', round: 1 },
        { role: 'tester', status: 'pending', round: 1 },
        { role: 'evolver', status: 'pending', round: 1 },
      ];
      const run = makeOptimizationRun({ id: 'run_6role', status: 'running', stages });

      await act(async () => {
        root.render(<SixRolePipelinePanel run={run} />);
      });

      const step = (role: string) =>
        container.querySelector<HTMLButtonElement>(`[data-testid="six-role-step-${role}"]`)!;

      const assertSelectedRole = (expectedRole: string, detailText: string) => {
        for (const r of ['scanner', 'architect', 'implementer', 'reviewer', 'tester', 'evolver']) {
          const btn = step(r);
          const isSel = r === expectedRole;
          expect(btn.getAttribute('aria-pressed')).toBe(String(isSel));
          expect(btn.tabIndex).toBe(isSel ? 0 : -1);
        }
        expect(container.querySelector('[data-testid="six-role-stage-detail"]')!.textContent).toContain(detailText);
      };

      // Default selected role is the currently running 'architect'
      assertSelectedRole('architect', '② 方案 Agent');

      // Focus architect and step consecutively across multiple roles via keyboard
      await act(async () => {
        step('architect').focus();
        dispatchKeyDown(step('architect'), 'ArrowRight');
      });
      assertSelectedRole('implementer', '③ 修复 Agent');
      expect(document.activeElement).toBe(step('implementer'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'ArrowDown');
      });
      assertSelectedRole('reviewer', '④ 审核 Agent');
      expect(document.activeElement).toBe(step('reviewer'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'End');
      });
      assertSelectedRole('evolver', '⑥ 反馈 Agent');
      expect(document.activeElement).toBe(step('evolver'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'ArrowRight');
      });
      assertSelectedRole('scanner', '① 扫描 Agent');
      expect(document.activeElement).toBe(step('scanner'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'ArrowLeft');
      });
      assertSelectedRole('evolver', '⑥ 反馈 Agent');
      expect(document.activeElement).toBe(step('evolver'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'ArrowUp');
      });
      assertSelectedRole('tester', '⑤ 测试 Agent');
      expect(document.activeElement).toBe(step('tester'));

      await act(async () => {
        dispatchKeyDown(document.activeElement!, 'Home');
      });
      assertSelectedRole('scanner', '① 扫描 Agent');
      expect(document.activeElement).toBe(step('scanner'));

      // IME 229 & isComposing must be ignored
      await act(async () => {
        dispatchKeyDown(step('scanner'), 'ArrowRight', { keyCode: 229 });
        dispatchKeyDown(step('scanner'), 'ArrowDown', { isComposing: true });
      });
      assertSelectedRole('scanner', '① 扫描 Agent');
      expect(document.activeElement).toBe(step('scanner'));
    });

    it('enforces focus-gated search data-escape-trap, IME Escape, clear button refocus, ARIA disclosures/filters, and full reset + priority-domain expansion on projectId switch in FeatureTreePanel', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const childSlice = makeFeatureNode({
        projectId: 'proj_a',
        nodeKey: 'slice_a1',
        parentNodeKey: 'mod_a1',
        depth: 3,
        domainKey: 'dom_a1',
        title: '切片 A1',
        microSpec: makeMicroSpec('S-1.1', 'slice_a1', '切片 A1 微规格'),
      });
      const modA1 = makeFeatureNode({
        projectId: 'proj_a',
        nodeKey: 'mod_a1',
        domainKey: 'dom_a1',
        title: '模块 A1',
        children: [childSlice],
        microSpecBatch: [childSlice.microSpec!],
      });
      const modA2 = makeFeatureNode({
        projectId: 'proj_a',
        nodeKey: 'mod_a2',
        domainKey: 'dom_a2',
        domainOrder: 2,
        title: '模块 A2',
        healthStatus: 'needs_attention',
      });
      const treeA = makeFeatureTree('proj_a', [
        makeFeatureDomain({ domainKey: 'dom_a1', domainTitle: '域 A1', domainOrder: 1, nodes: [modA1] }),
        makeFeatureDomain({ domainKey: 'dom_a2', domainTitle: '域 A2', domainOrder: 2, nodes: [modA2] }),
      ]);

      const commonHandlers = {
        busyKey: null,
        hasActiveRun: false,
        onRunNextAuto: vi.fn().mockResolvedValue(undefined),
        onRunDomain: vi.fn().mockResolvedValue(undefined),
        onRunNode: vi.fn().mockResolvedValue(undefined),
        onSyncTree: vi.fn().mockResolvedValue(undefined),
      };

      await act(async () => {
        root.render(<FeatureTreePanel featureTree={treeA} {...commonHandlers} />);
      });

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[type="search"][aria-label="搜索功能树节点、路径或规格卡"]',
      )!;
      expect(searchInput).toBeTruthy();

      // Empty & blurred -> no escape trap
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();
      // Focused & empty -> still no escape trap
      await act(async () => {
        searchInput.focus();
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      // Focused & non-empty -> data-escape-trap="true"
      await act(async () => {
        setInputValue(searchInput, '模块 A2');
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

      // Blurred & non-empty -> data-escape-trap removed
      await act(async () => {
        searchInput.blur();
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      // Focus again: IME Escape does NOT clear; clean Escape clears
      await act(async () => {
        searchInput.focus();
        dispatchKeyDown(searchInput, 'Escape', { keyCode: 229 });
        dispatchKeyDown(searchInput, 'Escape', { isComposing: true });
      });
      expect(searchInput.value).toBe('模块 A2');

      let escEv!: KeyboardEvent;
      await act(async () => {
        escEv = dispatchKeyDown(searchInput, 'Escape');
      });
      expect(escEv.defaultPrevented).toBe(true);
      expect(searchInput.value).toBe('');
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      // Clear button × clears query AND refocuses input
      await act(async () => {
        setInputValue(searchInput, 'A1');
      });
      const clearBtn = container.querySelector<HTMLButtonElement>('.cc-so-tree-search-clear')!;
      expect(clearBtn).toBeTruthy();
      await act(async () => {
        clearBtn.focus();
        clearBtn.click();
      });
      expect(searchInput.value).toBe('');
      expect(document.activeElement).toBe(searchInput);

      // ARIA disclosures & 5 status filter buttons with aria-pressed
      const expandAllBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('展开全部域'),
      )!;
      expect(expandAllBtn.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        expandAllBtn.click();
      });
      expect(expandAllBtn.getAttribute('aria-expanded')).toBe('true');

      const domA1Toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="feature-domain-dom_a1"] .cc-so-domain-toggle',
      )!;
      expect(domA1Toggle.getAttribute('aria-expanded')).toBe('true');

      const batchToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="toggle-micro-spec-batch-mod_a1"]',
      )!;
      const slicesToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="toggle-sub-slices-mod_a1"]',
      )!;
      expect(batchToggle.getAttribute('aria-expanded')).toBe('false');
      expect(slicesToggle.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        batchToggle.click();
        slicesToggle.click();
      });
      expect(batchToggle.getAttribute('aria-expanded')).toBe('true');
      expect(slicesToggle.getAttribute('aria-expanded')).toBe('true');

      const sliceSpecToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="toggle-slice-spec-slice_a1"]',
      )!;
      expect(sliceSpecToggle.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        sliceSpecToggle.click();
      });
      expect(sliceSpecToggle.getAttribute('aria-expanded')).toBe('true');

      const statusFilterButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-so-tree-toolbar .cc-so-flex-wrap button'),
      );
      expect(statusFilterButtons).toHaveLength(5);
      expect(statusFilterButtons.map((b) => b.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'false',
        'false',
        'false',
      ]);

      // Apply non-default filter + search, then switch featureTree.projectId -> resets search/filter & expands new priority domain!
      await act(async () => {
        setInputValue(searchInput, 'A2');
        statusFilterButtons[2]!.click(); // 待优化
      });
      expect(statusFilterButtons[2]!.getAttribute('aria-pressed')).toBe('true');

      const treeB = makeFeatureTree('proj_b', [
        makeFeatureDomain({
          domainKey: 'dom_b1',
          domainTitle: '域 B1（空闲）',
          domainOrder: 1,
          runningNodes: 0,
          nodes: [makeFeatureNode({ projectId: 'proj_b', nodeKey: 'mod_b1', domainKey: 'dom_b1' })],
        }),
        makeFeatureDomain({
          domainKey: 'dom_b2',
          domainTitle: '域 B2（运行优先）',
          domainOrder: 2,
          runningNodes: 1,
          nodes: [
            makeFeatureNode({
              projectId: 'proj_b',
              nodeKey: 'mod_b2',
              domainKey: 'dom_b2',
              healthStatus: 'running',
            }),
          ],
        }),
      ]);

      await act(async () => {
        root.render(<FeatureTreePanel featureTree={treeB} {...commonHandlers} />);
      });

      expect(searchInput.value).toBe('');
      const statusFiltersAfter = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-so-tree-toolbar .cc-so-flex-wrap button'),
      );
      expect(statusFiltersAfter[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(statusFiltersAfter[2]!.getAttribute('aria-pressed')).toBe('false');

      const domB1Toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="feature-domain-dom_b1"] .cc-so-domain-toggle',
      )!;
      const domB2Toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="feature-domain-dom_b2"] .cc-so-domain-toggle',
      )!;
      expect(domB1Toggle.getAttribute('aria-expanded')).toBe('false');
      expect(domB2Toggle.getAttribute('aria-expanded')).toBe('true');
    });

    it('requires two-step ConfirmArm for 全部恢复默认继承 in RoleExecutorsOverridePanel and auto-disarms on collapse, busy, or customCount === 0', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onSave = vi.fn().mockResolvedValue(undefined);

      const initialOverrides: RoleExecutorOverrides = {
        scanner: {
          hostId: 'host_mac',
          harness: 'codex',
          channelId: null,
          model: 'gpt-5.4',
          effort: 'high',
        },
        reviewer: {
          hostId: 'host_mac',
          harness: 'claude',
          channelId: null,
          model: 'claude-sonnet-4-6',
          effort: 'high',
        },
      };

      const renderPanel = async (busy = false, roleExecutors = initialOverrides) => {
        await act(async () => {
          root.render(
            <RoleExecutorsOverridePanel
              roleExecutors={roleExecutors}
              subOptions={[
                { value: 'host:host_mac::builtin:codex', label: 'Codex' },
                { value: 'host:host_mac::builtin:claude', label: 'Claude' },
              ]}
              effectiveCatalogs={[]}
              channelById={new Map()}
              defaultHostId="host_mac"
              busy={busy}
              onSave={onSave}
            />,
          );
        });
      };

      await renderPanel(false);
      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        );

      const toggleBtn = findBtn('展开按角色配置')!;
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        toggleBtn.click();
      });
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      // 1st click arms without invoking onSave
      await act(async () => {
        findBtn('全部恢复默认继承')!.click();
      });
      expect(onSave).not.toHaveBeenCalled();
      expect(findBtn('确认清空 2 项角色覆盖？')).toBeTruthy();
      expect(hasActiveConfirmArm()).toBe(true);

      // Disarm on collapse
      await act(async () => {
        findBtn('收起角色模型配置')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);

      // Re-expand -> back to unarmed label; arm again -> disarm on busy=true
      await act(async () => {
        findBtn('展开按角色配置')!.click();
      });
      expect(findBtn('全部恢复默认继承')).toBeTruthy();
      await act(async () => {
        findBtn('全部恢复默认继承')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      await renderPanel(true);
      expect(hasActiveConfirmArm()).toBe(false);

      // Disarm when customCount drops to 0 via per-row 恢复继承
      await renderPanel(false);
      await act(async () => {
        findBtn('全部恢复默认继承')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);

      const resetRowBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => b.textContent?.trim() === '恢复继承',
      );
      expect(resetRowBtns).toHaveLength(2);
      await act(async () => {
        resetRowBtns[0]!.click();
        resetRowBtns[1]!.click();
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(findBtn('全部恢复默认继承')!.disabled).toBe(true);

      // Fresh arm + 2nd click invokes onSave with all 6 roles cleared to null
      await act(async () => {
        findBtn('放弃未保存修改')!.click();
      });
      await act(async () => {
        findBtn('全部恢复默认继承')!.click();
      });
      expect(findBtn('确认清空 2 项角色覆盖？')).toBeTruthy();
      await act(async () => {
        findBtn('确认清空 2 项角色覆盖？')!.click();
      });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith({
        scanner: null,
        architect: null,
        implementer: null,
        reviewer: null,
        tester: null,
        evolver: null,
      });
      expect(hasActiveConfirmArm()).toBe(false);
    });
  });

  describe('4. SelfOptTreeAndBacklog.tsx boundaries', () => {
    it('strictly focus-gates backlog search data-escape-trap and clears on non-IME Escape while ignoring IME 229', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const findings = [makeFinding({ id: 'f_search_1', title: '导航栏溢出问题' })];
      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              optimizationFindings: findings,
            })}
          />,
        );
      });

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[type="search"][aria-label="搜索问题池条目"]',
      )!;
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      await act(async () => {
        searchInput.focus();
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      await act(async () => {
        setInputValue(searchInput, '导航栏');
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

      // Blurred with non-empty query -> data-escape-trap must be absent
      await act(async () => {
        searchInput.blur();
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

      // Focus again: IME 229 & isComposing Escape do NOT clear; normal Escape clears & stops propagation
      const bubbleEscapeSpy = vi.fn();
      window.addEventListener('keydown', bubbleEscapeSpy);
      try {
        await act(async () => {
          searchInput.focus();
          dispatchKeyDown(searchInput, 'Escape', { keyCode: 229 });
          dispatchKeyDown(searchInput, 'Escape', { isComposing: true });
        });
        expect(searchInput.value).toBe('导航栏');

        bubbleEscapeSpy.mockClear();
        let escEv!: KeyboardEvent;
        await act(async () => {
          escEv = dispatchKeyDown(searchInput, 'Escape');
        });
        expect(escEv.defaultPrevented).toBe(true);
        expect(searchInput.value).toBe('');
        expect(searchInput.getAttribute('data-escape-trap')).toBeNull();
        expect(bubbleEscapeSpy).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', bubbleEscapeSpy);
      }
    });

    it('auto-disarms batchDismissConfirm when selectableFiltered.length === 0 unmounts findings-batch-bar OR when anyFindingBusy becomes true (B5 — zero ghost Escape trap)', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const findings = [
        makeFinding({ id: 'f_b1', title: '问题 B1' }),
        makeFinding({ id: 'f_b2', title: '问题 B2' }),
      ];

      const renderBacklog = async (findingOp: string | null = null) => {
        await act(async () => {
          root.render(
            <SelfOptTreeAndBacklog
              {...makeTreeAndBacklogProps({
                optimizationFindings: findings,
                busyScopes: { ...EMPTY_SELF_OPT_BUSY, findingOp },
              })}
            />,
          );
        });
      };

      await renderBacklog(null);
      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        );

      const firstCheckbox = container.querySelector<HTMLInputElement>(
        '[data-testid="opt-finding-f_b1"] input[type="checkbox"]',
      )!;
      await act(async () => {
        firstCheckbox.click();
      });
      await act(async () => {
        findBtn('批量忽略 (1)')!.click();
      });
      expect(findBtn('确认忽略 1 项？')).toBeTruthy();
      expect(hasActiveConfirmArm()).toBe(true);

      // Scenario A: filter search so selectableFiltered.length === 0 -> batch bar unmounts AND confirm auto-disarms
      const searchInput = container.querySelector<HTMLInputElement>(
        'input[type="search"][aria-label="搜索问题池条目"]',
      )!;
      await act(async () => {
        searchInput.focus();
        setInputValue(searchInput, 'zzz_no_such_finding');
        searchInput.blur();
      });
      expect(container.querySelector('[data-testid="findings-batch-bar"]')).toBeNull();
      expect(hasActiveConfirmArm()).toBe(false);

      // Escape on window must NOT be swallowed by any ghost confirm listener
      let escEv!: KeyboardEvent;
      await act(async () => {
        escEv = dispatchKeyDown(window, 'Escape');
      });
      expect(escEv.defaultPrevented).toBe(false);

      // Scenario B: clear search, arm batchDismissConfirm again, then set anyFindingBusy -> auto-disarms immediately
      await act(async () => {
        setInputValue(searchInput, '');
      });
      expect(container.querySelector('[data-testid="findings-batch-bar"]')).toBeTruthy();
      await act(async () => {
        findBtn('批量忽略 (1)')!.click();
      });
      expect(findBtn('确认忽略 1 项？')).toBeTruthy();
      expect(hasActiveConfirmArm()).toBe(true);

      await renderBacklog('batch:dismissed');
      expect(hasActiveConfirmArm()).toBe(false);
    });

    it('exposes aria-pressed on triage chips, filter buttons, and idle/active Butler concurrency toggles, wraps checkboxes in label.cc-so-check-hit, and uses span.cc-so-filter-sep instead of bare pipe', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const findings = [
        makeFinding({ id: 'f_h', severity: 'high', title: '高优缺陷' }),
        makeFinding({ id: 'f_m', severity: 'medium', title: '中优缺陷' }),
        makeFinding({ id: 'f_l', severity: 'low', title: '低优缺陷' }),
        makeFinding({ id: 'f_p', severity: 'high', attemptCount: 3, title: '卡住缺陷' }),
      ];

      const idleStatus = makeBaseSelfOpt({
        findingsSummary: {
          total: 4,
          open: 4,
          inProgress: 0,
          resolved: 0,
          dismissed: 0,
          openBySurface: { ui_ux: 4, cloud: 0, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 2, medium: 1, low: 1 },
          openPoisonedCount: 1,
        },
      });

      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: idleStatus,
              optimizationFindings: findings,
            })}
          />,
        );
      });

      // 1. Triage stat chips expose aria-pressed
      const statChips = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="findings-triage-summary"] button.cc-so-stat-chip'),
      );
      expect(statChips).toHaveLength(4);
      expect(statChips.every((c) => c.getAttribute('aria-pressed') === 'false')).toBe(true);
      await act(async () => {
        statChips[0]!.click();
      });
      expect(statChips[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(statChips[1]!.getAttribute('aria-pressed')).toBe('false');

      // 2. Status, surface & severity filter buttons all carry aria-pressed + decorative separator span (no bare '|')
      const filterToggle = container.querySelector<HTMLButtonElement>('.cc-so-filter-toggle')!;
      const filterPanel = document.getElementById(filterToggle.getAttribute('aria-controls')!)!;
      expect(filterToggle.getAttribute('aria-expanded')).toBe('false');
      expect(filterPanel.hidden).toBe(true);
      await act(async () => filterToggle.click());
      expect(filterPanel.hidden).toBe(false);
      const filterSep = container.querySelector<HTMLSpanElement>('span.cc-so-filter-sep');
      expect(filterSep).toBeTruthy();
      expect(filterSep!.getAttribute('aria-hidden')).toBe('true');
      const filterRow = filterSep!.parentElement!;
      const directTextPipes = Array.from(filterRow.childNodes).filter(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes('|'),
      );
      expect(directTextPipes).toHaveLength(0);
      const filterRowButtons = Array.from(filterRow.querySelectorAll<HTMLButtonElement>('button'));
      expect(filterRowButtons.length).toBe(11);
      expect(filterRowButtons.every((b) => b.hasAttribute('aria-pressed'))).toBe(true);

      const severityButtons = Array.from(
        filterPanel.querySelectorAll<HTMLButtonElement>('[aria-label="优先级筛选"] button'),
      );
      expect(severityButtons).toHaveLength(5);
      expect(severityButtons.every((b) => b.hasAttribute('aria-pressed'))).toBe(true);

      // 3. Idle Butler concurrency segmented toggle carries aria-pressed
      const idleSegBtns = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="findings-delegate-panel"] [aria-label="选择管家调度并发模式"] button',
        ),
      );
      expect(idleSegBtns).toHaveLength(3);
      expect(idleSegBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
      await act(async () => {
        idleSegBtns[0]!.click();
      });
      expect(idleSegBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);

      // 4. Finding card checkboxes are wrapped inside <label class="cc-so-check-hit">
      const cardCheckbox = container.querySelector<HTMLInputElement>(
        '[data-testid="opt-finding-f_h"] input.cc-so-checkbox',
      )!;
      const hitLabel = cardCheckbox.closest<HTMLLabelElement>('label.cc-so-check-hit');
      expect(hitLabel).toBeTruthy();
      expect(cardCheckbox.checked).toBe(false);
      await act(async () => {
        hitLabel!.click();
      });
      expect(cardCheckbox.checked).toBe(true);

      // 5. Active Butler concurrency segmented toggle also carries aria-pressed
      const activeStatus = makeBaseSelfOpt({
        findingsSummary: idleStatus.findingsSummary,
        projectConfig: {
          ...idleStatus.projectConfig!,
          backlogDrainState: {
            active: true,
            mode: 'parallel',
            maxConcurrency: 3,
            batchSize: 50,
            totalPlannedBatches: 1,
            currentBatchIndex: 1,
            startedAt: NOW_ISO,
            startedBy: 'owner',
            initialEligibleCount: 3,
            processedRunsCount: 0,
            resolvedCount: 0,
            reviewReadyCount: 0,
            consecutiveFailures: 0,
            lastRunId: null,
            lastEventAt: NOW_ISO,
            pausedReason: null,
            pausedNote: null,
          },
        },
      });
      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: activeStatus,
              optimizationFindings: findings,
            })}
          />,
        );
      });

      const activeSegBtns = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="findings-drain-banner"] [aria-label="实时切换管家并发模式"] button',
        ),
      );
      expect(activeSegBtns).toHaveLength(3);
      expect(activeSegBtns.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
    });

    it('renders 去重压缩问题池 button when openTotal > 1 with synchronous in-flight re-entrancy guard and updated 3-item review cap label', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      let resolveDedupe!: () => void;
      const onDedupeFindings = vi.fn(
        () =>
          new Promise<void>((res) => {
            resolveDedupe = res;
          }),
      );
      const findings = [
        makeFinding({ id: 'f_d1', title: '重复问题 1', status: 'open' }),
        makeFinding({ id: 'f_d2', title: '重复问题 2', status: 'open' }),
      ];
      const cappedStatus = makeBaseSelfOpt({
        findingsSummary: {
          total: 2,
          open: 2,
          inProgress: 0,
          resolved: 0,
          dismissed: 0,
          openBySurface: { ui_ux: 2, cloud: 0, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 2, medium: 0, low: 0 },
          openPoisonedCount: 0,
        },
        projectConfig: {
          ...makeBaseSelfOpt().projectConfig!,
          backlogDrainState: {
            active: true,
            mode: 'serial',
            maxConcurrency: 1,
            batchSize: 50,
            totalPlannedBatches: 1,
            currentBatchIndex: 1,
            startedAt: NOW_ISO,
            startedBy: 'owner',
            initialEligibleCount: 2,
            processedRunsCount: 0,
            resolvedCount: 0,
            reviewReadyCount: 3,
            consecutiveFailures: 0,
            lastRunId: null,
            lastEventAt: NOW_ISO,
            pausedReason: 'review_backlog_cap',
            pausedNote: '已有 3 个待确认合入提案等待审查',
          },
        },
      });

      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: cappedStatus,
              optimizationFindings: findings,
              onDedupeFindings,
            })}
          />,
        );
      });

      expect(container.textContent).toContain('待确认提案达上限 (3 项)');
      const dedupeBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="findings-dedupe-btn"]',
      )!;
      expect(dedupeBtn).not.toBeNull();
      expect(dedupeBtn.hasAttribute('title')).toBe(false);
      expect(dedupeBtn.getAttribute('data-tip')).toBeTruthy();

      // Synchronous double click only triggers once while in-flight
      await act(async () => {
        dedupeBtn.click();
        dedupeBtn.click();
      });
      expect(onDedupeFindings).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveDedupe();
      });
    });

    it('renders direct recovery CTAs for review_backlog_cap, circuit_breaker, and all-poisoned pools, and counts active mega-batch shards accurately', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const onOpenReviewInbox = vi.fn();
      const onDelegateAllFindings = vi.fn(async () => {});
      const poisonedFinding = makeFinding({
        id: 'pof_stuck_1',
        title: '卡住的高优条目',
        severity: 'high',
        attemptCount: 3,
      });
      const healthyFinding = makeFinding({
        id: 'pof_ok_1',
        title: '正常待修条目',
        severity: 'medium',
        attemptCount: 0,
      });

      // 1. Active single-worktree Mega-Batch with 2 running shards + review_backlog_cap -> shows 并行 2/3 路 & review jump CTA
      const capStatus = makeBaseSelfOpt({
        findingsSummary: {
          total: 2,
          open: 2,
          inProgress: 0,
          resolved: 0,
          dismissed: 0,
          openBySurface: { ui_ux: 1, cloud: 1, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 1, medium: 1, low: 0 },
          openPoisonedCount: 1,
        },
        projectConfig: {
          ...makeBaseSelfOpt().projectConfig!,
          backlogDrainState: {
            active: true,
            mode: 'parallel',
            maxConcurrency: 3,
            batchSize: 50,
            totalPlannedBatches: 1,
            currentBatchIndex: 1,
            startedAt: NOW_ISO,
            startedBy: 'owner',
            initialEligibleCount: 1,
            processedRunsCount: 0,
            resolvedCount: 0,
            reviewReadyCount: 3,
            consecutiveFailures: 0,
            lastRunId: 'run_mega_active',
            lastEventAt: NOW_ISO,
            pausedReason: 'review_backlog_cap',
            pausedNote: '已有 3 个待确认合入提案等待审查',
          },
        },
      });
      const activeMegaRun = makeOptimizationRun({
        id: 'run_mega_active',
        status: 'running',
        megaBatch: {
          enabled: true,
          findingCount: 2,
          batchSize: 50,
          batchIndex: 1,
          totalPlannedBatches: 1,
          inWorktreeConcurrency: 3,
          manifestPath: '.agents/task/mega-batch-manifest.json',
        },
        megaBatchShards: [
          {
            shardIndex: 0,
            shardId: 'W1',
            title: '分片 1',
            goal: '修复正常待修条目',
            status: 'running',
            findingIds: ['pof_ok_1'],
            allowedFiles: ['a.ts'],
            targetedTests: [],
            touchedFiles: [],
          },
          {
            shardIndex: 1,
            shardId: 'W2',
            title: '分片 2',
            goal: '修复卡住条目',
            status: 'running',
            findingIds: ['pof_stuck_1'],
            allowedFiles: ['b.ts'],
            targetedTests: [],
            touchedFiles: [],
          },
        ],
      });

      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: capStatus,
              latestRun: activeMegaRun,
              hasActiveOptRun: true,
              activeRunningCount: 1,
              optimizationFindings: [poisonedFinding, healthyFinding],
              onOpenReviewInbox,
              onDelegateAllFindings,
            })}
          />,
        );
      });

      expect(container.querySelector('[data-testid="findings-drain-banner"]')?.textContent).toContain(
        '并行 2/3 路',
      );
      const jumpReviewsBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="drain-cap-open-reviews-btn"]',
      )!;
      expect(jumpReviewsBtn).not.toBeNull();
      await act(async () => {
        jumpReviewsBtn.click();
      });
      expect(onOpenReviewInbox).toHaveBeenCalledTimes(1);

      // 2. circuit_breaker receipt offers direct retry & filter-poisoned CTAs
      const breakerStatus = makeBaseSelfOpt({
        findingsSummary: {
          total: 2,
          open: 2,
          inProgress: 0,
          resolved: 0,
          dismissed: 0,
          openBySurface: { ui_ux: 1, cloud: 1, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 1, medium: 1, low: 0 },
          openPoisonedCount: 1,
        },
        projectConfig: {
          ...makeBaseSelfOpt().projectConfig!,
          backlogDrainState: {
            active: false,
            mode: 'parallel',
            maxConcurrency: 2,
            batchSize: 50,
            totalPlannedBatches: 1,
            currentBatchIndex: 1,
            startedAt: NOW_ISO,
            startedBy: 'owner',
            initialEligibleCount: 1,
            processedRunsCount: 1,
            resolvedCount: 0,
            reviewReadyCount: 0,
            consecutiveFailures: 3,
            lastRunId: null,
            lastEventAt: NOW_ISO,
            pausedReason: 'circuit_breaker',
            pausedNote: '连续 3 次启动失败，已自动熔断暂停',
          },
        },
      });
      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: breakerStatus,
              optimizationFindings: [poisonedFinding, healthyFinding],
              onDelegateAllFindings,
            })}
          />,
        );
      });
      expect(container.querySelector('[data-testid="drain-breaker-filter-poisoned-btn"]')).not.toBeNull();
      const retryBreakerBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="drain-breaker-retry-btn"]',
      )!;
      expect(retryBreakerBtn).not.toBeNull();
      await act(async () => {
        retryBreakerBtn.click();
      });
      expect(onDelegateAllFindings).toHaveBeenCalledTimes(1);

      // 3. All remaining open findings poisoned (eligibleOpenCount === 0) -> mobile-visible direct filter CTA
      const allPoisonedStatus = makeBaseSelfOpt({
        findingsSummary: {
          total: 1,
          open: 1,
          inProgress: 0,
          resolved: 0,
          dismissed: 0,
          openBySurface: { ui_ux: 1, cloud: 0, host: 0, tests: 0, boundary: 0 },
          openBySeverity: { high: 1, medium: 0, low: 0 },
          openPoisonedCount: 1,
        },
      });
      await act(async () => {
        root.render(
          <SelfOptTreeAndBacklog
            {...makeTreeAndBacklogProps({
              selfOptStatus: allPoisonedStatus,
              optimizationFindings: [poisonedFinding],
              onDelegateAllFindings,
            })}
          />,
        );
      });
      const filterPoisonedBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="drain-all-poisoned-filter-btn"]',
      )!;
      expect(filterPoisonedBtn).not.toBeNull();
      expect(filterPoisonedBtn.textContent).toContain('筛选全部卡住项 (1)');
    });
  });

  describe('5. CSS & Token Contracts (self-optimize.css + 4 Round-12 TSX files)', () => {
    const automationsDir = __dirname;
    const cssPath = path.join(automationsDir, 'self-optimize.css');
    const round12Files = [
      cssPath,
      path.join(automationsDir, 'selfopt/SelfOptimizeWorkspace.tsx'),
      path.join(automationsDir, 'FeatureTreePipelinePanels.tsx'),
      path.join(automationsDir, 'selfopt/SelfOptTreeAndBacklog.tsx'),
      path.join(automationsDir, 'selfopt/SelfOptActionInbox.tsx'),
    ];

    it('forbids legacy tokens (var(--panel), --shadow-sm, --shadow-md) and hardcoded rgba(255, 255, 255, 0.22) across all 5 Round-12 files, using color-mix(--on-primary) on split-caret', () => {
      for (const filePath of round12Files) {
        const src = fs.readFileSync(filePath, 'utf8');
        expect(src, `${path.basename(filePath)} must not use var(--panel)`).not.toMatch(/var\(--panel\b/);
        expect(src, `${path.basename(filePath)} must not use --shadow-sm`).not.toContain('--shadow-sm');
        expect(src, `${path.basename(filePath)} must not use --shadow-md`).not.toContain('--shadow-md');
        expect(src, `${path.basename(filePath)} must not hardcode rgba(255, 255, 255, 0.22)`).not.toMatch(
          /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0?\.22\s*\)/,
        );
      }

      const css = fs.readFileSync(cssPath, 'utf8');
      const caretBodies = extractCssRuleBodies(css, /\.cc-so-split-caret\s*\{/);
      expect(caretBodies.length).toBeGreaterThan(0);
      expect(caretBodies[0]).toContain('color-mix(in srgb, var(--on-primary) 28%, transparent)');
    });

    it('gates every :hover rule in self-optimize.css inside @media (hover: hover) and preserves the exact responsive cascade order (640px -> coarse -> 360px)', () => {
      const css = fs.readFileSync(cssPath, 'utf8');
      const hoverBlocks = extractBalancedMediaBlocks(css, '@media (hover: hover)');
      expect(hoverBlocks.length).toBeGreaterThan(0);
      expect(hoverBlocks.some((b) => b.includes(':hover'))).toBe(true);

      const outsideHoverMedia = stripBalancedMediaBlocks(css, '@media (hover: hover)');
      expect(outsideHoverMedia).not.toContain(':hover');

      const idx640 = css.indexOf('@media (max-width: 640px)');
      const idxCoarse = css.indexOf('@media (hover: none), (pointer: coarse)');
      const idx360 = css.indexOf('@media (max-width: 360px)');
      expect(idx640).toBeGreaterThan(-1);
      expect(idxCoarse).toBeGreaterThan(idx640);
      expect(idx360).toBeGreaterThan(idxCoarse);
    });

    it('enforces coarse-pointer 44px/40px segmented heights (B3), bounded .cc-so-check-hit margins (B4), .cc-so-triage-title flex (N3), delegate segmented wrap (N1), sticky batch-bar unsticking, and jump target scroll-margin-top', () => {
      const css = fs.readFileSync(cssPath, 'utf8');

      const coarseBlocks = extractBalancedMediaBlocks(css, '@media (hover: none), (pointer: coarse)');
      expect(coarseBlocks).toHaveLength(1);
      const coarseCss = coarseBlocks[0]!;

      const subtabsCoarse = extractCssRuleBodies(coarseCss, /\.cc-so-root\s+\.cc-so-subtabs\s+button\s*\{/);
      expect(subtabsCoarse).toHaveLength(1);
      expect(subtabsCoarse[0]).toContain('min-height: 44px !important;');

      const delegateSegCoarse = extractCssRuleBodies(
        coarseCss,
        /\.cc-so-root\s+\.cc-so-delegate-bar\s+\.v3-segmented\s+button\s*\{/,
      );
      expect(delegateSegCoarse).toHaveLength(1);
      expect(delegateSegCoarse[0]).toContain('min-height: 40px !important;');

      const checkHitCoarse = extractCssRuleBodies(coarseCss, /\.cc-so-root\s+\.cc-so-check-hit\s*\{/);
      expect(checkHitCoarse).toHaveLength(1);
      expect(checkHitCoarse[0]).toContain('width: 44px;');
      expect(checkHitCoarse[0]).toContain('height: 44px;');
      expect(checkHitCoarse[0]).toContain('margin: -6px -4px -6px -6px;');

      const triageTitleBodies = extractCssRuleBodies(css, /\.cc-so-triage-title\s*\{/);
      expect(triageTitleBodies).toHaveLength(1);
      expect(triageTitleBodies[0]).toContain('flex: 0 1 auto;');

      const delegateSegBase = extractCssRuleBodies(
        css,
        /\.cc-so-root\s+\.cc-so-delegate-bar\s+\.v3-segmented\s*\{/,
      );
      expect(delegateSegBase).toHaveLength(1);
      expect(delegateSegBase[0]).toContain('flex-wrap: wrap;');
      expect(delegateSegBase[0]).toContain('max-width: 100%;');

      const kbUnstick = extractCssRuleBodies(
        css,
        /html\[data-kb-open='1'\]\s+\.cc-so-batch-bar\.is-active\s*\{/,
      );
      expect(kbUnstick).toHaveLength(1);
      expect(kbUnstick[0]).toContain('position: static;');
      expect(kbUnstick[0]).toContain('box-shadow: none;');

      const shortViewportBlocks = extractBalancedMediaBlocks(css, '@media (max-height: 540px)');
      expect(shortViewportBlocks).toHaveLength(1);
      expect(shortViewportBlocks[0]).toContain('.cc-so-batch-bar.is-active');
      expect(shortViewportBlocks[0]).toContain('position: static;');

      const scrollMarginBodies = extractCssRuleBodies(
        css,
        /\.cc-so-proposal-card,\s*#so-six-role-anchor,\s*\[data-testid='optimization-findings-backlog'\]\s*\{/,
      );
      expect(scrollMarginBodies).toHaveLength(1);
      expect(scrollMarginBodies[0]).toContain('scroll-margin-top: 16px;');
    });
  });
});
