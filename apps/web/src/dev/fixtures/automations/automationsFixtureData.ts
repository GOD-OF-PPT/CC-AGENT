import type {
  AutomationItem,
  FoundationStatus,
  HostItem,
  LearningEpisodeItem,
  LearningItem,
  ModelChannelItem,
  ProjectItem,
  StoredHarnessCatalogItem,
  TaskItem,
  UsageSummaryResponse,
} from '../../../lib/api';
import {
  FUZZ_DEEP_FILE_PATH,
  FUZZ_LONG_CJK_TITLE,
  FUZZ_LONG_SUBTITLE,
  FUZZ_MARKDOWN_DOCUMENT,
  FUZZ_RAW_CLI_DIAGNOSTIC,
  FUZZ_RAW_ENUM_VERDICTS,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  fuzzList,
} from '../fuzz';
import {
  findings as selfOptFindings,
  history as selfOptHistory,
  learnings as selfOptLearnings,
  review as selfOptReview,
  statusSeed as selfOptStatusSeed,
} from '../selfopt/selfOptimizeFixtureData';

export interface AutomationRunFixtureItem {
  id: string;
  automationId: string;
  taskId: string | null;
  status: string;
  note: string | null;
  triggeredAt: string;
}

const BASE_ISO = '2026-12-30T09:15:00+08:00';

export const fixtureHosts: HostItem[] = [
  {
    id: 'host_mac',
    name: 'MacBook-Pro-M4',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.40',
    online: true,
    lastSeenAt: '2026-12-30T22:55:00+08:00',
    lastAckSeq: 4120,
    metrics: {},
    clis: [],
    cloneRoot: '/Users/dev/githome',
    revokedAt: null,
    createdAt: BASE_ISO,
  },
  {
    id: 'host_win',
    name: 'Win-Workstation-RTX4090-Office-Primary',
    os: 'windows',
    arch: 'amd64',
    version: '0.4.40',
    online: false,
    lastSeenAt: '2026-12-30T19:02:00+08:00',
    lastAckSeq: 2048,
    metrics: {},
    clis: [],
    cloneRoot: 'E:\\githome',
    revokedAt: null,
    createdAt: BASE_ISO,
  },
];

export const fixtureProjects: ProjectItem[] = [
  {
    id: 'proj_cc',
    hostId: 'host_mac',
    name: 'CC-AGENT',
    repoPath: '/Users/dev/githome/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    createdAt: BASE_ISO,
  },
  {
    id: 'proj_pay',
    hostId: 'host_win',
    name: 'payments-settlement-gateway-monorepo',
    repoPath: 'E:\\githome\\payments-settlement-gateway-monorepo',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    createdAt: BASE_ISO,
  },
  {
    id: 'proj_docs',
    hostId: 'host_mac',
    name: 'design-system-token-docs',
    repoPath: '/Users/dev/githome/design-system-token-docs',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: BASE_ISO,
  },
];

export const fixtureTasks: TaskItem[] = [
  {
    id: 't-d1694dd2',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    title: '视觉优化硬门禁全站对齐与双视口回归巡检',
    description: '持续验证 4 视口 6 主题硬门禁',
    status: 'running',
    mode: 'worktree',
    branchName: 'agent/t-d1694dd2',
    worktreePath: '/Users/dev/.cc-worktrees/t-d1694dd2',
    baseBranch: 'main',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: BASE_ISO,
    updatedAt: '2026-12-30T22:50:00+08:00',
  },
  {
    id: 't-9f37907b',
    projectId: 'proj_pay',
    hostId: 'host_win',
    title: `${FUZZ_LONG_CJK_TITLE} · 夜间结算守护会话`,
    description: '验证跨主机离线补跑与断点续作',
    status: 'waiting_approval',
    mode: 'worktree',
    branchName: 'agent/t-9f37907b',
    worktreePath: 'E:\\githome\\.cc-worktrees\\t-9f37907b',
    baseBranch: 'main',
    harness: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 1,
    queuedOffline: false,
    createdAt: BASE_ISO,
    updatedAt: '2026-12-30T21:10:00+08:00',
  },
  {
    id: 't-evo-resident',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    title: 'CC-AGENT 常驻自优化管家',
    description: '常驻自优化会话',
    status: 'queued',
    mode: 'main_dir',
    branchName: 'main',
    worktreePath: null,
    baseBranch: 'main',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    permissionLevel: 'auto_in_worktree',
    queueOrder: 2,
    queuedOffline: false,
    isResident: true,
    createdAt: BASE_ISO,
    updatedAt: '2026-12-30T22:40:00+08:00',
  },
];

export const fixtureChannels: ModelChannelItem[] = [
  {
    id: 'ch_asia_primary',
    slug: 'asia-primary-proxy',
    name: 'Asia-Northeast-Primary-Gateway',
    enabled: true,
    wireProtocol: 'openai_responses',
    carrierHarness: 'codex',
    authMode: 'bearer',
    baseUrl: 'https://proxy.example.internal/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-***89ab',
    customHeaderKeys: [],
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', isDefault: true },
      { id: FUZZ_UNBROKEN_MODEL_TOKEN, displayName: FUZZ_UNBROKEN_MODEL_TOKEN, efforts: ['high'], defaultEffort: 'high' },
    ],
    slotMapping: {},
    budget: { period: 'monthly', maxCostUsd: 200, warnAtPercent: 80 },
    maxOutputTokens: 16384,
    sortOrder: 0,
    lastProbedAt: BASE_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: BASE_ISO,
    updatedAt: BASE_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 18,
      inputTokens: 120000,
      outputTokens: 34000,
      totalTokens: 154000,
      estimatedCostUsd: 12.4,
      budgetUsedPercent: 6.2,
      status: 'normal',
    },
  },
];

export const fixtureCatalogs: StoredHarnessCatalogItem[] = [
  {
    hostId: 'host_mac',
    harness: 'codex',
    installed: true,
    source: 'live',
    probedAt: BASE_ISO,
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['medium', 'high'], defaultEffort: 'high' },
    ],
    updatedAt: BASE_ISO,
  },
  {
    hostId: 'host_mac',
    harness: 'claude',
    installed: true,
    source: 'live',
    probedAt: BASE_ISO,
    models: [
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['medium', 'high'], defaultEffort: 'high' },
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
    updatedAt: BASE_ISO,
  },
  {
    hostId: 'host_mac',
    harness: 'antigravity',
    installed: true,
    source: 'live',
    probedAt: BASE_ISO,
    models: [
      { id: 'gemini-3-pro-high', displayName: 'Gemini 3 Pro High', efforts: ['high'], defaultEffort: 'high' },
    ],
    updatedAt: BASE_ISO,
  },
];

export const readyAutomations: AutomationItem[] = [
  {
    id: 'auto_drain_cc',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    name: '每日凌晨并发清池修复功能树待修',
    cronExpr: '30 0 * * *',
    timezone: 'Asia/Shanghai',
    mode: 'backlog_drain',
    workflowId: null,
    targetTaskId: null,
    prompt: '自动按文件互斥并发修复功能树高优与卡住项，四重门禁通过后产出预览确认卡。',
    drainMode: 'parallel',
    maxConcurrency: 2,
    harness: 'codex',
    channelId: null,
    model: 'gpt-5.4',
    effort: 'high',
    offlinePolicy: 'queue',
    enabled: true,
    lastRunAt: '2026-12-30T00:30:00+08:00',
    runAt: null,
    maxRuns: null,
    runCount: 18,
  },
  {
    id: 'auto_watch_visual',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    name: '视觉门禁巡检会话 · 防停守护',
    cronExpr: '*/3 * * * *',
    timezone: 'Asia/Shanghai',
    mode: 'watchdog_task',
    workflowId: null,
    targetTaskId: 't-d1694dd2',
    prompt: '检测是否停在工具审批或异常中断，非人工等待时自动续跑。',
    harness: 'codex',
    channelId: null,
    model: 'gpt-5.4',
    effort: 'high',
    offlinePolicy: 'skip',
    enabled: true,
    lastRunAt: '2026-12-30T22:54:00+08:00',
    runAt: null,
    maxRuns: null,
    runCount: 142,
  },
  {
    id: 'auto_wake_settlement',
    projectId: 'proj_pay',
    hostId: 'host_win',
    name: '夜间支付结算会话 · 定时唤醒汇报',
    cronExpr: '*/30 * * * *',
    timezone: 'Asia/Shanghai',
    mode: 'wake_task',
    workflowId: null,
    targetTaskId: 't-9f37907b',
    prompt: '检查结算对账进度并输出当前阻塞项与测试回执。',
    harness: 'claude',
    channelId: null,
    model: 'claude-opus-4-6',
    effort: 'high',
    offlinePolicy: 'skip',
    enabled: true,
    lastRunAt: '2026-12-30T19:00:00+08:00',
    runAt: null,
    maxRuns: 10,
    runCount: 4,
  },
  {
    id: 'auto_once_smoke',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    name: '发版后 15 分钟健康探针核验',
    cronExpr: '@once',
    timezone: 'Asia/Shanghai',
    mode: 'task',
    workflowId: null,
    targetTaskId: null,
    prompt: '核验 /api/health、静态资源版本号与 WebSocket 延迟是否达标。',
    harness: 'codex',
    channelId: 'ch_asia_primary',
    model: 'gpt-5.4',
    effort: 'medium',
    offlinePolicy: 'queue',
    enabled: true,
    lastRunAt: null,
    runAt: '2026-12-30T23:30:00+08:00',
    maxRuns: 1,
    runCount: 0,
  },
  {
    id: 'auto_foundation_sys',
    projectId: 'proj_cc',
    hostId: 'host_mac',
    name: '个人自进化底座 · 每小时增量洗炼',
    cronExpr: '0 * * * *',
    timezone: 'Asia/Shanghai',
    mode: 'wake_task',
    workflowId: null,
    targetTaskId: 't-foundation-refine-01',
    prompt: '采集最新对话因果弧并洗炼个人偏好与盲区护栏。',
    harness: 'codex',
    channelId: null,
    model: 'gpt-5.4',
    effort: 'high',
    offlinePolicy: 'queue',
    enabled: false,
    lastRunAt: '2026-12-30T21:00:00+08:00',
    runAt: null,
    maxRuns: null,
    runCount: 64,
  },
  {
    id: 'auto_workflow_docs',
    projectId: 'proj_docs',
    hostId: 'host_mac',
    name: '每周设计系统 Token 漂移巡检工作流',
    cronExpr: '0 10 * * 1',
    timezone: 'Asia/Shanghai',
    mode: 'workflow',
    workflowId: 'wf_token_audit',
    targetTaskId: null,
    prompt: '扫描全部组件 CSS Token 使用情况并提交漂移报告。',
    harness: 'antigravity',
    channelId: null,
    model: 'gemini-3-pro-high',
    effort: 'high',
    offlinePolicy: 'queue',
    enabled: true,
    lastRunAt: '2026-12-28T10:00:00+08:00',
    runAt: null,
    maxRuns: null,
    runCount: 7,
  },
];

const STRESS_MODES: AutomationItem['mode'][] = [
  'backlog_drain',
  'watchdog_task',
  'wake_task',
  'task',
  'workflow',
];

export const stressAutomations: AutomationItem[] = fuzzList((meta) => {
  const mode = STRESS_MODES[meta.index % STRESS_MODES.length]!;
  const isOffline = meta.index % 3 === 1;
  const isFoundationCarrier = mode === 'wake_task' && meta.index % 5 === 2;
  const isOnce = mode === 'task' && meta.index % 4 === 3;
  const enabled = meta.index % 4 !== 2;
  const project = isOffline ? fixtureProjects[1]! : fixtureProjects[meta.index % fixtureProjects.length]!;
  const name = meta.isHighEntropy
    ? `#${meta.index + 1} ${FUZZ_LONG_CJK_TITLE}`
    : `定时任务 #${meta.index + 1} · ${project.name} 例行巡检`;

  return {
    id: `auto_stress_${meta.index + 1}`,
    projectId: project.id,
    hostId: project.hostId,
    name,
    cronExpr: isOnce ? '@once' : meta.index % 2 === 0 ? '*/15 * * * *' : '30 2 * * 1-5',
    timezone: 'Asia/Shanghai',
    mode,
    workflowId: mode === 'workflow' ? `wf_stress_${meta.index + 1}` : null,
    targetTaskId:
      mode === 'watchdog_task' || mode === 'wake_task'
        ? isFoundationCarrier
          ? `t-foundation-stress-${meta.index + 1}`
          : meta.index % 2 === 0
            ? 't-9f37907b'
            : 't-d1694dd2'
        : null,
    prompt: meta.hasDiagnosticError
      ? `${FUZZ_LONG_SUBTITLE} 检查路径 ${FUZZ_DEEP_FILE_PATH}`
      : `按期执行 #${meta.index + 1}：校验 ${FUZZ_DEEP_FILE_PATH} 边界状态并输出摘要。`,
    ...(mode === 'backlog_drain'
      ? {
          drainMode: (meta.index % 2 === 0 ? 'parallel' : 'serial') as 'parallel' | 'serial',
          maxConcurrency: meta.index % 2 === 0 ? (meta.index % 4 === 0 ? 3 : 2) : 1,
        }
      : {}),
    harness: meta.index % 3 === 0 ? 'codex' : meta.index % 3 === 1 ? 'claude' : 'antigravity',
    channelId: mode === 'task' && meta.index % 2 === 0 ? 'ch_asia_primary' : null,
    model: meta.isHighEntropy ? FUZZ_UNBROKEN_MODEL_TOKEN : 'gpt-5.4',
    effort: 'high',
    offlinePolicy: meta.index % 2 === 0 ? 'queue' : 'skip',
    enabled,
    lastRunAt: `2026-12-30T${String(22 - (meta.index % 18)).padStart(2, '0')}:${String((meta.index * 7) % 60).padStart(2, '0')}:00+08:00`,
    runAt: isOnce ? '2026-12-31T01:45:00+08:00' : null,
    maxRuns: isOnce ? 1 : meta.index % 3 === 0 ? 20 : null,
    runCount: (meta.index + 1) * 3,
  };
}, 26);

const RUN_STATUSES = [
  'failed',
  'dispatched',
  'queued_offline',
  'skipped_busy',
  'error',
  'revived',
  'woken',
  'skipped_waiting_human',
  'skipped_backoff',
  'healthy_running',
] as const;

export const readyRuns: AutomationRunFixtureItem[] = [
  {
    id: 'arun_1',
    automationId: 'auto_drain_cc',
    taskId: null,
    status: 'dispatched',
    note: '已认领 3 项前端与边界待修问题，隔离 Worktree 并行 2 路启动',
    triggeredAt: '2026-12-30T22:45:00+08:00',
  },
  {
    id: 'arun_2',
    automationId: 'auto_watch_visual',
    taskId: 't-d1694dd2',
    status: 'healthy_running',
    note: '目标会话持续输出中，无需干预',
    triggeredAt: '2026-12-30T22:42:00+08:00',
  },
  {
    id: 'arun_3',
    automationId: 'auto_wake_settlement',
    taskId: 't-9f37907b',
    status: 'queued_offline',
    note: '宿主机 Win-Workstation-RTX4090-Office-Primary 离线，已进入补跑队列',
    triggeredAt: '2026-12-30T22:30:00+08:00',
  },
  {
    id: 'arun_4',
    automationId: 'auto_foundation_sys',
    taskId: 't-foundation-refine-01',
    status: 'woken',
    note: '增量采集 6 条高信号纠偏物料并启动底座洗炼',
    triggeredAt: '2026-12-30T21:00:00+08:00',
  },
];

export const stressRuns: AutomationRunFixtureItem[] = fuzzList((meta) => {
  const owner = stressAutomations[meta.index % stressAutomations.length]!;
  const status = RUN_STATUSES[meta.index % RUN_STATUSES.length]!;
  const verdict = FUZZ_RAW_ENUM_VERDICTS[meta.index % FUZZ_RAW_ENUM_VERDICTS.length]!;
  const note = meta.hasDiagnosticError
    ? `${FUZZ_RAW_CLI_DIAGNOSTIC} [${verdict}]`
    : meta.isHighEntropy
      ? `执行异常（${verdict}）：目标路径 ${FUZZ_DEEP_FILE_PATH} 触发重试回退，${FUZZ_LONG_SUBTITLE}`
      : `已完成第 ${meta.index + 1} 轮触发调度，状态收敛正常。`;

  return {
    id: `arun_stress_${meta.index + 1}`,
    automationId: owner.id,
    taskId: owner.targetTaskId ?? (owner.mode === 'task' ? 't-d1694dd2' : null),
    status,
    note,
    triggeredAt: `2026-12-30T${String(22 - (meta.index % 20)).padStart(2, '0')}:${String((meta.index * 5) % 60).padStart(2, '0')}:00+08:00`,
  };
}, 28);

export const stressGlobalLearnings: LearningItem[] = fuzzList((meta) => {
  const categories: LearningItem['category'][] = [
    'persona_style',
    'expression_defect',
    'defect_guardrail',
    'portable_skill',
  ];
  const category = categories[meta.index % categories.length]!;
  const isProposed = meta.index < 6 || meta.index % 4 === 0;
  return {
    id: `learn_global_${meta.index + 1}`,
    scope: 'global',
    projectId: null,
    kind: category === 'portable_skill' ? 'skill' : 'rule',
    category,
    slug: `global-rule-${meta.index + 1}`,
    title: meta.isHighEntropy
      ? `${FUZZ_LONG_CJK_TITLE} (#${meta.index + 1})`
      : `跨项目护栏规则 #${meta.index + 1}：双视口防溢出与状态闭环`,
    problemSummary: meta.hasDiagnosticError
      ? FUZZ_RAW_CLI_DIAGNOSTIC
      : FUZZ_LONG_SUBTITLE,
    rootCause: meta.hasDiagnosticError
      ? `${FUZZ_RAW_ENUM_VERDICTS[0]}: 未折叠的原始机器诊断与无分页长列表直接渲染在首屏`
      : '多标签容器未做 CSS 作用域隔离，导致窄列样式跨 Tab 污染。',
    fixSummary: '采用 Design Language v0.5 紧凑摘要行 + 按需展开详情 + 12 条默认分页。',
    contentMarkdown: FUZZ_MARKDOWN_DOCUMENT,
    targetPath: meta.isHighEntropy ? `~/.agents/rules/${FUZZ_DEEP_FILE_PATH}` : '~/.agents/rules/dual-viewport-craft.md',
    confidence: isProposed ? 88 + (meta.index % 10) : 95,
    status: isProposed ? 'proposed' : 'applied',
    hitCount: meta.index + 2,
    utilityScore: 0.78 + ((meta.index % 4) * 0.05),
    exposureCount: 14 + meta.index,
    currentRevisionId: `rev_${meta.index + 1}`,
    declarativeCheck: meta.index % 2 === 0 ? { kind: 'regex_absence', pattern: 'TODO_STUB' } : null,
    evidence: [
      {
        arcId: `arc_${meta.index + 1}`,
        sourceKind: 'live_session',
        projectName: 'CC-AGENT',
        commitSha: 'b57a705',
        excerpt: FUZZ_LONG_SUBTITLE,
      },
    ],
    createdAt: BASE_ISO,
    updatedAt: BASE_ISO,
  } as unknown as LearningItem;
}, 24);

export const stressEpisodes: LearningEpisodeItem[] = fuzzList((meta) => ({
  id: `ep_stress_${meta.index + 1}`,
  dedupKey: `dedup_${meta.index + 1}`,
  scopeHint: meta.index % 2 === 0 ? 'global' : 'project',
  categoryHint: meta.index % 2 === 0 ? 'defect_guardrail' : 'expression_defect',
  sourceKind: 'live_session',
  projectId: meta.index % 2 === 0 ? null : 'proj_cc',
  hostId: 'host_mac',
  taskId: 't-d1694dd2',
  sessionId: `sess_${meta.index + 1}`,
  clusterKey: `ui_pwa::narrow_grid_isolation::${FUZZ_RAW_ENUM_VERDICTS[meta.index % FUZZ_RAW_ENUM_VERDICTS.length]}`,
  signalType: meta.hasDiagnosticError ? 'INFRA_ERROR_CORRECTION' : 'USER_CORRECTION_ARC',
  signalWeight: 8 + (meta.index % 4),
  iterationDepth: 2,
  harness: 'codex',
  model: 'gpt-5.4',
  userExcerpt: meta.hasDiagnosticError
    ? `${FUZZ_LONG_CJK_TITLE} — ${FUZZ_RAW_CLI_DIAGNOSTIC}`
    : `${FUZZ_LONG_SUBTITLE}（样本 #${meta.index + 1}）`,
  arc: {},
  status: meta.index % 3 === 0 ? 'pending' : meta.index % 3 === 1 ? 'distilled' : 'skipped',
  learningItemIds: [],
  distilledAt: meta.index % 3 === 1 ? BASE_ISO : null,
  createdAt: BASE_ISO,
}), 24);

export const stressFoundationStatus: FoundationStatus = {
  config: {
    hostId: 'host_mac',
    hostName: 'MacBook-Pro-M4',
    hostOnline: true,
    harness: 'codex',
    channelId: null,
    channelName: null,
    model: 'gpt-5.4',
    effort: 'high',
    fallbackExecutors: [
      {
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'claude',
        channelId: null,
        channelName: null,
        model: 'claude-opus-4-6',
        effort: 'high',
      },
      {
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
      },
      {
        hostId: null,
        hostName: null,
        harness: 'codex',
        channelId: 'ch_asia_primary',
        channelName: 'Asia-Northeast-Primary-Gateway',
        model: FUZZ_UNBROKEN_MODEL_TOKEN,
        effort: 'high',
      },
    ],
    autoPoolFallbackEnabled: true,
    autoRefineEnabled: true,
    autoInjectProjects: true,
    lastRefinedAt: '2026-12-30T22:10:00+08:00',
    lastRefineStatus: 'completed',
    lastRefineNote: '最近洗炼产出 3 条护栏规则与 2 条人类表达意图转译规则',
    updatedAt: BASE_ISO,
  },
  rotationChain: {
    fallbackExecutors: [
      {
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'claude',
        channelId: null,
        channelName: null,
        model: 'claude-opus-4-6',
        effort: 'high',
      },
      {
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
      },
      {
        hostId: null,
        hostName: null,
        harness: 'codex',
        channelId: 'ch_asia_primary',
        channelName: 'Asia-Northeast-Primary-Gateway',
        model: FUZZ_UNBROKEN_MODEL_TOKEN,
        effort: 'high',
      },
    ],
    autoPoolFallbackEnabled: true,
    slots: [
      {
        slotIndex: 0,
        role: 'primary',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
        healthy: false,
        usedPercent: 96,
        reason: '5h 窗口接近上限',
        isActiveCandidate: false,
      },
      {
        slotIndex: 1,
        role: 'fallback',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'claude',
        channelId: null,
        channelName: null,
        model: 'claude-opus-4-6',
        effort: 'high',
        healthy: true,
        usedPercent: 24,
        reason: null,
        isActiveCandidate: true,
      },
      {
        slotIndex: 2,
        role: 'fallback',
        hostId: 'host_mac',
        hostName: 'MacBook-Pro-M4',
        harness: 'codex',
        channelId: null,
        channelName: null,
        model: 'gpt-5.4',
        effort: 'high',
        healthy: false,
        usedPercent: 96,
        reason: '与主模型重复',
        isActiveCandidate: false,
      },
      {
        slotIndex: 3,
        role: 'fallback',
        hostId: null,
        hostName: null,
        harness: 'codex',
        channelId: 'ch_asia_primary',
        channelName: 'Asia-Northeast-Primary-Gateway',
        model: FUZZ_UNBROKEN_MODEL_TOKEN,
        effort: 'high',
        healthy: true,
        usedPercent: 18,
        reason: null,
        isActiveCandidate: false,
      },
    ],
    effectiveNext: {
      hostId: 'host_mac',
      hostName: 'MacBook-Pro-M4',
      harness: 'claude',
      channelId: null,
      channelName: null,
      model: 'claude-opus-4-6',
      effort: 'high',
      usedFallback: true,
      fallbackSlotIndex: 1,
      fallbackReason: '主订阅 5h 窗口已用 96%，自动切至顺位 #2 接管',
    },
  },
  automation: {
    id: 'auto_foundation_sys',
    name: '个人自进化底座 · 每小时增量洗炼',
    cronExpr: '0 * * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    runCount: 64,
    lastRunAt: '2026-12-30T22:00:00+08:00',
    lastRunStatus: 'woken',
    lastRunNote: '增量洗炼已完成',
  },
  recentRuns: [
    {
      id: 'frun_1',
      status: 'failed',
      note: FUZZ_RAW_CLI_DIAGNOSTIC,
      triggeredAt: '2026-12-30T22:00:00+08:00',
    },
    {
      id: 'frun_2',
      status: 'woken',
      note: '已洗炼 8 条高信号纠偏因果弧并同步宿主机 ~/.agents/',
      triggeredAt: '2026-12-30T21:00:00+08:00',
    },
    {
      id: 'frun_3',
      status: 'dispatched',
      note: '增量采集跨项目偏好样本 5 条',
      triggeredAt: '2026-12-30T20:00:00+08:00',
    },
  ],
  globalCounts: {
    personaStyle: 6,
    expressionDefect: 7,
    defectGuardrail: 6,
    portableSkill: 5,
    total: 24,
  },
  episodeCounts: {
    pending: 8,
    distilled: 10,
    skipped: 6,
    total: 24,
  },
  aiRefinement: {
    running: false,
    sessionId: null,
    pendingHighSignalCount: 8,
    lastRunAt: '2026-12-30T22:10:00+08:00',
    lastStatus: 'completed',
    lastExecutor: {
      hostId: 'host_mac',
      hostName: 'MacBook-Pro-M4',
      harness: 'claude',
      channelId: null,
      channelName: null,
      model: 'claude-opus-4-6',
      effort: 'high',
      usedFallback: true,
      fallbackSlotIndex: 1,
      fallbackReason: '主模型配额接近上限，已由备选顺位 #2 自动兜底完成',
    },
  },
  autoInjectedProjectCount: 12,
  slotBudget: {
    turn1CoreUsed: 11,
    turn1CoreMax: 14,
    byCategory: {
      personaStyle: 3,
      expressionDefect: 4,
      defectGuardrail: 4,
    },
    domainTriggeredCount: 9,
    onDemandSkillCount: 5,
    totalGlobalApplied: 18,
  },
  routingPriors: [
    {
      id: 'rp_1',
      taskDomain: 'ui_pwa',
      harness: 'codex',
      channelId: null,
      channelName: null,
      model: 'gpt-5.4',
      sampleCount: 32,
      oneShotSuccessRate: 0.84,
      switchInWinRate: 0.75,
      compositeScore: 0.81,
    },
    {
      id: 'rp_2',
      taskDomain: 'backend_db',
      harness: 'claude',
      channelId: null,
      channelName: null,
      model: 'claude-opus-4-6',
      sampleCount: 28,
      oneShotSuccessRate: 0.79,
      switchInWinRate: 0.82,
      compositeScore: 0.8,
    },
    {
      id: 'rp_3',
      taskDomain: 'host_go',
      harness: 'codex',
      channelId: 'ch_asia_primary',
      channelName: 'Asia-Northeast-Primary-Gateway',
      model: FUZZ_UNBROKEN_MODEL_TOKEN,
      sampleCount: 15,
      oneShotSuccessRate: 0.67,
      switchInWinRate: 0.6,
      compositeScore: 0.64,
    },
  ] as FoundationStatus['routingPriors'],
};

export const fixtureUsageSummary: UsageSummaryResponse = {
  disclaimer: '估算统计',
  days: 30,
  totals: {
    sessions: 146,
    inputTokens: 4_820_000,
    outputTokens: 1_190_000,
    totalTokens: 6_010_000,
    rateLimits: 3,
    imageCalls: 9,
  },
  byHarness: [],
};

export const fixtureSelfOptStatus = {
  ...selfOptStatusSeed,
  optimizationRuns: [selfOptReview, ...selfOptHistory],
  optimizationFindings: selfOptFindings,
  projectConfig: {
    ...selfOptStatusSeed.projectConfig!,
    hostOnline: true,
  },
};

export const fixtureAllLearnings: LearningItem[] = [
  ...stressGlobalLearnings,
  ...selfOptLearnings,
];
