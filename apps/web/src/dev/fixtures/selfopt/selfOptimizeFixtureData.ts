import type {
  CcAgentSelfOptimizationStatus,
  FeatureMicroSpecCardItem,
  LearningItem,
  OptimizationStageRecord,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectFeatureTreeView,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
} from '../../../lib/api';

const NOW_ISO = '2026-12-29T09:30:00+08:00';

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
    projectId: overrides.projectId ?? 'proj_cc',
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
    totalModules: overrides.nodes?.length ?? 1,
    totalNodes: overrides.nodes?.reduce((count, node) => count + (node.children?.length ?? 1), 0) ?? 1,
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
      coveragePercent: Math.round(100 * domains.reduce((acc, d) => acc + d.coveredNodes, 0) / Math.max(1, domains.reduce((acc, d) => acc + d.totalNodes, 0))),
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


const sampleFindings = [
  {
    id: 'f-1',
    title: '问题池顶部 5 行筛选与长按钮在 320px 窄屏挤压首屏阅读空间',
    node: 'ui.automations.self-opt',
    files: ['SelfOptTreeAndBacklog.tsx', 'self-optimize.css'],
  },
  {
    id: 'f-2',
    title: '上下文顶栏并排 3 枚长句彩色徽章，淹没运行状态主焦点',
    node: 'ui.automations.context-bar',
    files: ['SelfOptimizeWorkspace.tsx'],
  },
  {
    id: 'f-3',
    title: '验收卡支持展示 3 视口 Before / After 视觉对比与只增不减回执',
    node: 'ui.automations.inbox',
    files: ['SelfOptActionInbox.tsx'],
  },
  {
    id: 'f-4',
    title: '6 角色模型配置区表单说明统一收敛至 FieldHint 次级灰阶',
    node: 'ui.automations.policy',
    files: ['SelfOptPolicyAndModels.tsx'],
  },
];

export const findings = [
  ...sampleFindings.map((item, index) => makeFinding({
    id: item.id,
    title: item.title,
    featureNodeKey: item.node,
    severity: index === 0 ? 'high' : index === 3 ? 'low' : 'medium',
    status: index === 2 ? 'in_progress' : 'open',
    filePaths: item.files,
    description: [
      '筛选和批量操作分占多行，第一条待修问题落在首屏之外。',
      '同时展示周期、宿主机和 System 2 徽章，运行状态难以辨认。',
      '将六主题截图与交互清单附在同一张验收卡。',
      '统一说明文字的字号与颜色，保持模型表单标签对齐。',
    ][index],
    attemptCount: index === 1 ? 3 : 0,
    lastError: index === 1 ? '上次验证未覆盖 320px。' : null,
    evidence: 'Chromium · 1280 / 375 / 320',
  })),
  makeFinding({ id: 'f-5', title: '宿主机恢复连接时保留待处理状态', surface: 'host', severity: 'medium', featureNodeKey: 'host.reconnect' }),
  makeFinding({ id: 'f-6', title: '轮询降级提示提供重试入口', severity: 'low', status: 'resolved' }),
  makeFinding({ id: 'f-7', title: '合并重复的窄屏分拣报告', severity: 'low', status: 'dismissed' }),
];

const uiTitle = '界面与交互';
const uiNodes = sampleFindings.map((item, order) => {
  const sliceKey = item.node + '.narrow';
  const microSpec = makeMicroSpec('S-' + (order + 1), sliceKey, '窄屏键盘与触控');
  return makeFeatureNode({
    domainKey: 'ui',
    domainTitle: uiTitle,
    nodeKey: item.node,
    nodeOrder: order,
    title: ['自优化工作区', '上下文顶栏', '待办收件箱', '调度与模型'][order],
    webPaths: item.files,
    openFindingsCount: 1,
    children: [makeFeatureNode({ nodeKey: sliceKey, title: '窄屏交互', parentNodeKey: item.node, depth: 3, microSpec })],
    microSpecBatch: [microSpec],
  });
});

const hostNode = makeFeatureNode({ nodeKey: 'host.reconnect', domainKey: 'host', title: '断线恢复', openFindingsCount: 1 });

export const featureTree = makeFeatureTree('proj_cc', [
  makeFeatureDomain({ domainKey: 'ui', domainTitle: uiTitle, nodes: uiNodes, coveredNodes: 2, totalMicroSpecs: 4, verifiedMicroSpecs: 1, openFindingsCount: 4 }),
  makeFeatureDomain({ domainKey: 'host', domainTitle: '宿主机', nodes: [hostNode], openFindingsCount: 1 }),
]);

const stageRoles = ['scanner', 'architect', 'implementer', 'reviewer', 'tester', 'evolver'] as const;
const stages = (active: number): OptimizationStageRecord[] => stageRoles.map((role, index) => ({
  role,
  status: index < active ? 'passed' : index === active ? 'running' : 'pending',
  round: 1,
  harness: 'codex',
  model: 'gpt-5.4',
  durationMs: index < active ? 36000 + index * 8000 : null,
  summary: ['覆盖三个视口的分拣动线', '收纳筛选和批量操作', '调整标题与筛选布局', '复核交互基线', '回归六主题', '归档验证证据'][index],
}));

const slices = ['问题池筛选', '窄屏热区'].map((title, sliceIndex) => ({
  sliceId: 'S-' + (sliceIndex + 1),
  sliceIndex,
  title,
  goal: title,
  status: 'passed' as const,
  coreLoopChecklist: ['触屏筛选与键盘回退'],
  coreLoopCompleteOk: true,
  allowedFiles: ['apps/web/src/features/automations/self-optimize.css'],
  touchedFiles: ['apps/web/src/features/automations/self-optimize.css'],
  additions: 12,
  deletions: 3,
  reviewSummary: '交互清单已核对',
  testSummary: '1280 / 375 / 320',
}));

export const review = makeOptimizationRun({
  id: 'review-layout',
  summary: '收纳问题池筛选，恢复窄屏首屏阅读空间',
  changeKind: 'ui_ux',
  featureNodeKey: uiNodes[0].nodeKey,
  featureNodeTitle: uiNodes[0].title,
  stages: stages(6),
  epicSliceReceipts: slices,
  totalEpicSlices: slices.length,
});
export const secondReview = makeOptimizationRun({
  id: 'review-focus',
  summary: '配置修改后归还键盘焦点',
  changeKind: 'ui_ux',
  stages: stages(6),
});
export const live = makeOptimizationRun({
  id: 'live',
  status: 'running',
  pipelineStage: 'implementing',
  summary: '修复配置表单的窄屏溢出',
  stages: stages(2),
  baselineSync: { status: 'synced', localAhead: 0, remoteAhead: 0 },
  completedAt: null,
  megaBatchShards: [
    { shardIndex: 0, shardId: 'layout', title: '布局', goal: '收纳表单', findingIds: ['f-4'], allowedFiles: [], targetedTests: [], status: 'passed', touchedFiles: [] },
    { shardIndex: 1, shardId: 'interaction', title: '交互', goal: '保持焦点', findingIds: ['f-3'], allowedFiles: [], targetedTests: [], status: 'running', touchedFiles: [] },
  ],
});
export const approval = {
  ...live,
  pendingToolApproval: {
    approvalId: 'fixture-permission',
    title: '执行界面定向测试',
    category: 'command',
    commandText: 'pnpm --filter @cc-agent/web test SelfOptimizeWorkspace',
    taskId: 'fixture-run',
    createdAt: NOW_ISO,
  },
};
export const failed = makeOptimizationRun({
  id: 'gate-failed',
  status: 'gate_failed',
  summary: '测试门禁未通过',
  stages: stages(4).map((stage) => stage.role === 'tester' ? { ...stage, status: 'failed' } : stage),
  gateReport: { gate4Verifiers: { passed: false, results: [] } },
});
export const history = [
  failed,
  makeOptimizationRun({ id: 'merged', status: 'merged_manual', summary: '修正 320px 配置表单对齐', mergedCommitSha: '3b6c8975f', stages: stages(6), changeKind: 'ui_ux' }),
  makeOptimizationRun({ id: 'discovery', status: 'clean_noop', runKind: 'broad_discovery', summary: '全仓扫描发现 4 条待修问题', discoveredFindingsCount: 4 }),
  ...Array.from({ length: 5 }, (_, index) => makeOptimizationRun({ id: 'done-' + index, status: 'clean_noop', summary: '定时巡检完成' })),
];

const learningSeeds: Pick<LearningItem, 'id' | 'kind' | 'status' | 'title'>[] = [
  { id: 'rule-touch', kind: 'rule', status: 'proposed', title: '先核对窄屏触控热区' },
  { id: 'rule-focus', kind: 'rule', status: 'applied', title: '嵌套面板关闭后归还焦点' },
  { id: 'skill-matrix', kind: 'skill', status: 'applied', title: '六主题三视口截图复核' },
];
export const learnings: LearningItem[] = learningSeeds.map((item) => ({
  projectId: 'proj_cc', hostId: 'host_mac', sourceTaskId: null, sourceSessionId: null,
  scope: 'project', slug: item.id, targetPath: '.agents/' + item.id + '.md',
  problemSummary: '窄屏操作与主题变化需要同批复核。',
  rootCause: '单视口验证无法发现触控热区和焦点回退问题。',
  fixSummary: '使用相同内容分别验证 1280、375 和 320px。',
  contentMarkdown: '三视口检查触控热区与焦点回退。',
  appliedAt: item.status === 'applied' ? NOW_ISO : null,
  createdAt: NOW_ISO, updatedAt: NOW_ISO, ...item,
}));

export const stressLearnings: LearningItem[] = Array.from({ length: 16 }, (_, idx) => {
  const isProposed = idx < 12;
  const isSkill = idx % 4 === 3;
  const hasGate = idx % 3 === 0;
  return {
    id: `stress-lrn-${idx + 1}`,
    projectId: idx === 15 ? 'proj_pay' : 'proj_cc',
    hostId: 'host_mac',
    sourceTaskId: null,
    sourceSessionId: null,
    scope: 'project',
    kind: isSkill ? 'skill' : 'rule',
    category: isSkill ? 'project_skill' : 'project_rule',
    status: isProposed ? 'proposed' : 'applied',
    slug: `cross-host-target-validation-${idx + 1}`,
    title:
      idx === 0
        ? '跨主机项目落盘目标选择与归属可达性双端一致性校验'
        : idx === 1
          ? '多列网格窄信号轨类名作用域隔离与防单字竖排挤压护栏'
          : `自优化工程规范与交互边界守卫 #${idx + 1}`,
    targetPath: isSkill
      ? `.agents/skills/cross-host-audit-${idx + 1}/SKILL.md`
      : `.agents/rules/cross-host-project-target-validation-${idx + 1}.md`,
    problemSummary:
      '新建会话选择 Windows 或其他宿主机落盘时，说明了跨机限制却没有在前端拦截非法目标，也没有让后端对目标宿主机、项目归属和可用状态做一致校验，用户可以提交无法执行的配置。',
    rootCause:
      '跨主机落盘被当作说明性能力处理，目标选择器、项目登记和任务创建没有共享同一份可用宿主机/项目约束。',
    fixSummary:
      '把跨主机落盘建模为受约束的目标选择流程：前端根据实时宿主机能力禁用非法组合并给出原因，后端在创建与执行前重复校验并返回结构化错误。',
    contentMarkdown:
      '# Cross-Host Project Target Validation\n- Treat "save or run this project/session on another host" as a constrained workflow, not explanatory copy.\n- Validate target host online status, project ownership, and path reachability on both client and server.',
    confidence: idx < 2 ? 90 : 78,
    utilityScore: 0.82,
    exposureCount: 4,
    hitCount: idx === 0 ? 3 : 1,
    declarativeCheck: hasGate ? { kind: 'forbid_regex', pattern: 'node:fs' } : undefined,
    appliedAt: isProposed ? null : NOW_ISO,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
});

const dimensions = [
  ['ui-ux', '显性界面交互', '检查窄屏、触控与键盘路径'],
  ['interaction', '功能流程', '跟踪用户操作的完整生命周期'],
  ['data', '数据与状态', '核对空态与并发写入'],
  ['host', '宿主机与恢复', '检查断线及恢复'],
  ['boundary', '安全与边界', '核对作用域与确认'],
  ['verification', '测试与验收', '复核定向测试与验收回执'],
].map(([slug, title, focusHint], index) => ({ slug, title, focusHint, index, isNext: index === 0 }));

const base = makeBaseSelfOpt();
export const drain = {
  active: true, mode: 'parallel' as const, maxConcurrency: 2, batchSize: 4,
  totalPlannedBatches: 2, currentBatchIndex: 1, startedAt: NOW_ISO, startedBy: 'owner',
  initialEligibleCount: 4, processedRunsCount: 1, resolvedCount: 0, reviewReadyCount: 1,
  consecutiveFailures: 0, lastRunId: live.id, lastEventAt: NOW_ISO, pausedReason: null, pausedNote: null,
};

export const statusSeed: CcAgentSelfOptimizationStatus = {
  ...base,
  auditDimensions: dimensions,
  nextAuditDimension: dimensions[0],
  featureTree,
  projectLearningCounts: { total: 3, proposed: 1, applied: 2, archived: 0 },
};

// High-entropy production-replica stress data (reproduces narrow-rail overflow, machine error titles & 8/8 shard clutter)
const stressDomainsSeed = [
  ['1. 工作台与高频对话交互', 'workspace', 11, 11, 1, 5, [
    ['workspace.sidebar-navigation', 'V6 三层侧栏、项目树与移动端 5 槽导航', 'running' as const, 0],
    ['workspace.composer-queue', '输入框草稿零丢失、Stash 暂存、触发器与排队托盘', 'needs_attention' as const, 2],
    ['workspace.timeline-cards', '流式对话时间线、有界分页、审批卡与问答交互卡', 'needs_attention' as const, 1],
    ['workspace.diff-handoff', '变更 Diff 审阅、右侧检查器预览与 Portable Handoff 交接', 'healthy_cooldown' as const, 0],
  ]],
  ['2. 多订阅执行器、模型目录与配额切换', 'executors', 6, 8, 0, 1, [
    ['exec.channels', '模型渠道池、实时探测与多账号轮转切换', 'needs_attention' as const, 3],
    ['exec.quotas', '跨引擎配额隔离与看门狗无损恢复', 'unscanned' as const, 0],
    ['exec.catalog', '动态模型目录同步与推理强度钳制', 'healthy_cooldown' as const, 0],
  ]],
  ['3. 多角色编排、目标模式与 Git Worktree 沙箱', 'orchestration', 5, 9, 0, 2, [
    ['orch.goal-mode', '长周期 Goal 模式、验收里程碑与督导闭环', 'needs_attention' as const, 2],
    ['orch.worktree', 'Worktree 远端基线五态无损对齐与 Junction 安全解绑', 'needs_attention' as const, 4],
    ['orch.workflows', '可视化工作流编排与断点恢复', 'unscanned' as const, 0],
  ]],
  ['4. 宿主机连接、终端文件与安全边界', 'host-sec', 4, 8, 0, 1, [
    ['host.wss-hub', 'HostHub 单调确认序列、断线重连与离线只读', 'needs_attention' as const, 1],
    ['host.policy-guard', '四级权限矩阵、敏感路径拦截与防关机护栏', 'healthy_cooldown' as const, 0],
    ['host.pty-files', 'Web 终端 PTY 流控与工作树文件树探索', 'unscanned' as const, 0],
  ]],
  ['5. 定时自动化、Token 账本与双视口 PWA 体验', 'automations', 2, 6, 0, 0, [
    ['auto.cron', '云端定时调度、离线排队与执行历史回执', 'unscanned' as const, 0],
    ['auto.ledger', 'BIGINT Token 账本、订阅额度与趋势统计', 'unscanned' as const, 0],
    ['auto.pwa', '双视口零溢出、六主题对比度与离线缓存', 'needs_attention' as const, 2],
  ]],
  ['6. 自进化记忆底座与功能树多角色自优化', 'evolution', 2, 6, 0, 2, [
    ['evo.foundation', '双层 /learn 记忆提炼、修订回滚与底座护栏', 'needs_attention' as const, 1],
    ['evo.six-role', '6 角色隔离沙箱流水线、大合并分片与四重门禁', 'needs_attention' as const, 3],
    ['evo.feature-tree', '三级功能树同步、微规格卡与冷区权重轮巡', 'unscanned' as const, 0],
  ]],
] as const;

export const stressFeatureTree: ProjectFeatureTreeView = {
  ...featureTree,
  domains: stressDomainsSeed.map(([domainTitle, domainKey, coveredNodes, totalNodes, runningNodes, recentErrorSignals, mods], idx) =>
    makeFeatureDomain({
      domainKey,
      domainTitle,
      domainOrder: idx + 1,
      coveredNodes,
      totalNodes,
      runningNodes,
      recentErrorSignals,
      totalMicroSpecs: totalNodes,
      verifiedMicroSpecs: Math.min(coveredNodes, totalNodes - 1),
      openFindingsCount: mods.reduce((acc, m) => acc + m[3], 0),
      nodes: mods.map(([nodeKey, title, healthStatus, openFindingsCount], nIdx) => {
        const children = Array.from({ length: 3 }, (_, cIdx) => {
          const sliceKey = `${nodeKey}.s${cIdx + 1}`;
          const ms = makeMicroSpec(`S-${idx + 1}.${nIdx + 1}.${cIdx + 1}`, sliceKey, `${title} · 子切片 ${cIdx + 1}`);
          return makeFeatureNode({
            domainKey,
            domainTitle,
            nodeKey: sliceKey,
            parentNodeKey: nodeKey,
            depth: 3,
            title: `子切片 ${cIdx + 1} · 七态与边界收口`,
            healthStatus: healthStatus === 'running' && cIdx === 0 ? 'running' : 'unscanned',
            microSpec: ms,
          });
        });
        return makeFeatureNode({
          domainKey,
          domainTitle,
          nodeKey,
          nodeOrder: nIdx + 1,
          title,
          healthStatus,
          inCooldown: healthStatus === 'healthy_cooldown',
          openFindingsCount,
          recentErrorSignals: healthStatus === 'running' ? 1 : 0,
          coveredLeaves: healthStatus === 'running' ? 3 : 1,
          totalLeaves: 3,
          description: '覆盖桌面与移动端双视口交互、键盘 Escape 焦点隔离、离线降级及可恢复错误回执。',
          lastSummary:
            '已完成首轮 6 角色隔离沙箱巡检与四重硬门禁校验，验证器覆盖 1280/1024/375/320 四视口及 6 套主题对比度，剩余低频边缘场景已归档至待优化问题池跟踪。',
          children,
          microSpecBatch: children.map((c) => c.microSpec!),
        });
      }),
    }),
  ),
  summary: {
    ...featureTree.summary,
    totalDomains: 6,
    totalModules: 19,
    totalNodes: 48,
    coveredNodes: 30,
    coveragePercent: 63,
    totalMicroSpecs: 48,
    verifiedMicroSpecs: 19,
    unscannedNodes: 18,
    healthyCooldownNodes: 2,
    needsAttentionNodes: 27,
    consolidateArchNodes: 0,
    runningNodes: 1,
    recommendedNextNodeKey: 'orch.worktree',
    recommendedNextNodeTitle: 'Worktree 远端基线五态无损对齐与 Windows NTFS Junction 安全解绑',
    recommendedReason: '真实报错/纠偏信号 2 条 · 待修问题 6 项 · 节点待优化',
  },
};

const stressShards = [
  ['W1', 'Cloud 自优化扫描/认领/回收与闭合报告校验 (4 项)', ['apps/cloud/src/learning/projectOptimizer.ts', 'apps/cloud/src/learning/routes.ts'], 4],
  ['W2', '学习洗炼边界、槽位压缩与 Host GitOps 派生/清理安全 (6 项)', ['apps/cloud/src/learning/service.ts', 'apps/cloud/src/learning/pipeline.ts'], 6],
  ['W3', 'Cloud 编排/验收/审批/队列事务与工作树回滚 (8 项)', ['apps/cloud/src/sessions/service.ts', 'apps/cloud/src/mcp/server.ts'], 8],
  ['W4', '任务长历史分页、契约登记/摘要刷新与工作台时间线交互 (6 项)', ['apps/cloud/src/tasks/routes.ts', 'apps/web/src/features/workbench/WorkbenchPage.tsx'], 6],
  ['W5', '时间线 seq 幂等排序投影与内层滚动手势 (2 项)', ['apps/cloud/src/sessions/wireProjection.ts', 'apps/web/src/features/workbench/timeline/timelineModel.ts'], 2],
  ['W6', '设置与自优化双视口表单对齐及触控热区收口 (8 项)', ['apps/web/src/features/automations/self-optimize-workspace.css', 'apps/web/src/features/settings/SettingsPage.tsx'], 8],
  ['W7', 'Host ACP 看门狗会话锁与跨配额池回退稳定性 (8 项)', ['host/internal/adapters/acp/client.go', 'host/internal/gitops/worktree.go'], 8],
  ['W8', '定向回归测试与不变量守护补齐 (8 项)', ['apps/web/src/features/automations/SelfOptimizeWorkspace.test.tsx', 'apps/cloud/test/mega-batch-single-worktree.test.ts'], 8],
] as const;

export const stressReviews: ProjectOptimizationRunItem[] = [
  makeOptimizationRun({
    id: 'stress-rev-1',
    createdAt: '2026-12-29T22:34:00Z',
    completedAt: '2026-12-29T22:50:00Z',
    touchedFilesCount: 68,
    additions: 14707,
    deletions: 1360,
    usedFallback: true,
    reworkRound: 1,
    featureNodeTitle: 'QueueTray 单调修订守卫、拉回编辑与移动端折叠条',
    microSpecCard: makeMicroSpec('S-1.2.3', 'ui.workbench.queue-tray', '队列折叠条与单调修订守卫'),
    changeKind: 'bug_boundary',
    baselineSync: { status: 'diverged', localAhead: 30, remoteAhead: 48 },
    summary:
      '已完成 10/10 个大合并并行修复分片（共 50 项，68 文件），但在阶段 tester 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：验证器执行基础设施异常 (command_error:go -C host test -timeout 150s ./cmd/cc-host ./internal/adapters ./internal/adapters/acp ./internal/gitops)，已零丢弃保留',
    stages: stages(6).map((s, idx) => ({
      ...s,
      status: idx === 4 ? 'rework' : 'passed',
      usedFallback: idx === 0,
      fallbackReason: idx === 0 ? 'codex 订阅额度耗尽，已自动切至备选池' : undefined,
    })),
    megaBatch: {
      enabled: true,
      findingCount: 50,
      inWorktreeConcurrency: 2,
      batchSize: 50,
      batchIndex: 24,
      totalPlannedBatches: 25,
      manifestPath: '.agents/task/mega-batch-findings.md',
    },
    megaBatchShards: stressShards.map(([shardId, title, allowedFiles, count], shardIndex) => ({
      shardIndex,
      shardId,
      title,
      goal: title,
      findingIds: Array.from({ length: count }, (_, k) => `f-s-${shardIndex}-${k}`),
      allowedFiles: [...allowedFiles],
      targetedTests: [],
      status: 'passed' as const,
      touchedFiles: [...allowedFiles],
    })),
  }),
  makeOptimizationRun({
    id: 'stress-rev-2',
    createdAt: '2026-12-29T21:10:00Z',
    completedAt: '2026-12-29T21:28:00Z',
    touchedFilesCount: 90,
    additions: 8186,
    deletions: 3788,
    summary:
      '已完成 9/9 个大合并并行修复分片（共 50 项，90 文件），但在阶段 reviewer 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：④ 审核 Agent 连续打回已达返工上限 (2 轮)，已诚实中止：存在超出方案白名单 allowedFiles 的生产文件改动：cc-ckpt-4054179854/index（请还原越界文件或严格收敛在白名单内）',
    stages: stages(6),
  }),
  makeOptimizationRun({
    id: 'stress-rev-3',
    createdAt: '2026-12-29T19:40:00Z',
    completedAt: '2026-12-29T19:58:00Z',
    touchedFilesCount: 52,
    additions: 4120,
    deletions: 890,
    summary:
      '已完成 8/8 个大合并并行修复分片（共 50 项，52 文件），但在阶段 tester 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：验证器执行超时，已零丢弃保留待人工检视',
    stages: stages(6),
  }),
];

export const stressDrain = {
  active: true,
  mode: 'parallel' as const,
  maxConcurrency: 2,
  batchSize: 50,
  totalPlannedBatches: 25,
  currentBatchIndex: 24,
  startedAt: NOW_ISO,
  startedBy: 'owner',
  initialEligibleCount: 194,
  processedRunsCount: 24,
  resolvedCount: 8,
  reviewReadyCount: 22,
  consecutiveFailures: 0,
  lastRunId: 'stress-rev-1',
  lastEventAt: NOW_ISO,
  pausedReason: 'review_backlog_cap' as const,
  pausedNote:
    '已有 3 个待确认合入提案等待审查，请先合入或驳回任一提案，管家将自动继续清池（剩余 43 项待修）。',
};

export const settledOverviewRuns: ProjectOptimizationRunItem[] = [
  makeOptimizationRun({
    id: 'settled-disc-1',
    runKind: 'broad_discovery',
    status: 'clean_noop',
    auditDimension: 'global-broad-discovery',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    discoveredFindingsCount: 9,
    touchedFilesCount: 0,
    additions: 0,
    deletions: 0,
    createdAt: '2026-12-30T15:10:00+08:00',
    completedAt: '2026-12-30T15:18:00+08:00',
    summary:
      "在 `ee4c4c3` 的干净工作区完成只读扫描，核实 9 条待优化项。界面交互 3 条、Cloud 4 条、Host 2 条（已去重跳过已登记问题）。",
  }),
  makeOptimizationRun({
    id: 'settled-merged-26',
    status: 'merged_manual',
    auditDimension: 'web-visible-ui-ux',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    usedFallback: true,
    featureNodeKey: 'workspace.sidebar-navigation',
    featureNodeTitle: 'V6 三层桌面侧栏、会话置顶归档与滚动角标收敛',
    microSpecCard: makeMicroSpec('S-1.1.1', 'workspace.sidebar-navigation.rail', 'V6 三层桌面侧栏、会话置顶归档与滚动角标收敛'),
    changeKind: 'bug_boundary',
    baselineSync: { status: 'fast_forwarded', localAhead: 0, remoteAhead: 1, headSha: '9b349b6' },
    touchedFilesCount: 61,
    additions: 4107,
    deletions: 1166,
    mergedCommitSha: '184f54e9a2c',
    resolvedFindingIds: ['f-1', 'f-2', 'f-3'],
    createdAt: '2026-12-30T14:33:00+08:00',
    completedAt: '2026-12-30T16:12:00+08:00',
    summary:
      '已完成 11/11 个大合并并行修复分片（共 43 项，61 文件），但在阶段 tester 遇阻（已零丢弃保留完整 Worktree 转为待确认验收卡）：验证器执行基础设施异常 (command_error:pnpm --filter @cc-agent/cloud exec vitest run test/codex-interactive-questions.test.ts test/codex-quota-metadata.test.ts test/mcp-cross-subscription-dispatch.test.ts test/workflow-studio-boundaries.test.ts test/zombie-takeover-reconcile.test.ts)，已零丢弃保留大合并 Worktree 待人工检视/复验',
    stages: [
      { role: 'scanner', status: 'passed', round: 0, harness: 'codex', model: 'gpt-6.2-sol', durationMs: 475_000, verdict: 'NEEDS_OPTIMIZATION', summary: '核实 43 条待修项并按文件边界分组' },
      { role: 'architect', status: 'passed', round: 0, harness: 'codex', model: 'gpt-6.2-sol', usedFallback: true, fallbackReason: 'antigravity 配额池冷却中，自动回退至 codex', durationMs: 515_000, verdict: 'bug_boundary:MEGA_11', summary: '切分为 11 个无重叠文件白名单分片并行修复' },
      { role: 'implementer', status: 'passed', round: 0, harness: 'codex', model: 'gpt-6.2-sol', durationMs: 4_182_000, verdict: 'TOUCHED_57_FILES', summary: '11/11 分片全部完成代码修改与局部自检' },
      { role: 'reviewer', status: 'passed', round: 0, harness: 'droid', model: 'deepseek-v4.1-flash-1214', durationMs: 880_000, verdict: 'PASS', summary: '双轴盲审与不变量核验通过' },
      {
        role: 'tester',
        status: 'failed',
        round: 0,
        harness: 'droid',
        model: 'deepseek-v4.1-flash-1214',
        durationMs: 1_276_000,
        verdict: 'INFRA_ERROR',
        summary:
          '验证器执行基础设施异常 (command_error:pnpm --filter @cc-agent/cloud exec vitest run test/codex-interactive-questions.test.ts test/codex-quota-metadata.test.ts test/mcp-cross-subscription-dispatch.test.ts test/workflow-studio-boundaries.test.ts test/zombie-takeover-reconcile.test.ts), 已零丢弃保留大合并 Worktree 待人工检视/复验',
      },
      { role: 'evolver', status: 'skipped', round: 0 },
    ],
    megaBatch: {
      enabled: true,
      findingCount: 43,
      inWorktreeConcurrency: 2,
      batchSize: 50,
      batchIndex: 26,
      totalPlannedBatches: 26,
      manifestPath: '.agents/task/mega-batch-findings.md',
    },
    megaBatchShards: Array.from({ length: 11 }, (_, i) => ({
      shardIndex: i,
      shardId: `W${i + 1}`,
      title: `并行修复分片 #${i + 1}`,
      goal: '收口关联问题',
      findingIds: ['f1', 'f2', 'f3'],
      allowedFiles: [`apps/web/src/features/workbench/part_${i + 1}.tsx`, `apps/cloud/src/sessions/part_${i + 1}.ts`],
      targetedTests: [],
      status: 'passed' as const,
      touchedFiles: [`apps/web/src/features/workbench/part_${i + 1}.tsx`],
    })),
    gateReport: {
      gate1Diff: {
        passed: true,
        touchedFiles: [
          'apps/web/src/features/workbench/ThreadSidebar.tsx',
          'apps/web/src/styles/session-rail.css',
          'apps/cloud/src/sessions/service.ts',
          'apps/cloud/src/learning/projectOptimizer.ts',
          'host/internal/adapters/acp/client.go',
          'apps/web/src/features/workbench/UxHierarchyPolishV6.test.tsx',
        ],
      },
      gate2Invariants: { passed: true, violations: [], declarativeChecksRun: 15 },
      gate3Budget: { passed: true },
      gate4Verifiers: { passed: false, results: [] },
    },
  }),
  ...history.slice(0, 4),
];
