import type {
  HostItem,
  ModelChannelItem,
  ProjectItem,
  RoleBindingItem,
  StoredHarnessCatalogItem,
  TeamTemplateItem,
  WorkflowItem,
  WorkflowRunItem,
  WorkflowStepDef,
} from '../../../lib/api';
import {
  FUZZ_DEEP_FILE_PATH,
  FUZZ_LONG_CJK_TITLE,
  FUZZ_LONG_SUBTITLE,
  FUZZ_RAW_CLI_DIAGNOSTIC,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  fuzzList,
} from '../fuzz';

export const WORKFLOW_FIXTURE_ISO = '2027-01-01T12:00:00.000Z';

export const workflowHosts: HostItem[] = [
  {
    id: 'wf-host-online',
    name: 'MacStudio-M4-Max-Primary',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.40',
    capabilities: ['channels.custom', 'channels.bridge', 'channels.probe'],
    online: true,
    lastSeenAt: WORKFLOW_FIXTURE_ISO,
    lastAckSeq: 4120,
    metrics: {},
    clis: [
      { kind: 'claude', installed: true, version: '2.0.0' },
      { kind: 'codex', installed: true, version: '1.0.0' },
      { kind: 'droid', installed: true, version: '0.9.0' },
    ],
    cloneRoot: '/Users/dev/githome',
    revokedAt: null,
    createdAt: WORKFLOW_FIXTURE_ISO,
  },
  {
    id: 'wf-host-offline',
    name: 'Win-Workstation-Offline',
    os: 'windows',
    arch: 'amd64',
    version: '0.4.38',
    capabilities: ['channels.custom'],
    online: false,
    lastSeenAt: '2026-12-31T08:15:00.000Z',
    lastAckSeq: 2048,
    metrics: {},
    clis: [
      { kind: 'claude', installed: true, version: '1.9.0' },
      { kind: 'codex', installed: false, version: '' },
    ],
    cloneRoot: 'E:\\githome',
    revokedAt: null,
    createdAt: WORKFLOW_FIXTURE_ISO,
  },
];

export const workflowProjects: ProjectItem[] = [
  {
    id: 'wf-project-agent',
    hostId: 'wf-host-online',
    name: 'cc-agent',
    repoPath: '/Users/dev/githome/cc-agent',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    maxConcurrentTasks: null,
    createdAt: WORKFLOW_FIXTURE_ISO,
  },
  {
    id: 'wf-project-payments',
    hostId: 'wf-host-offline',
    name: `payments-${FUZZ_LONG_CJK_TITLE}`,
    repoPath: 'E:\\githome\\payments-settlement-gateway-monorepo',
    defaultBranch: 'main',
    safeCommands: ['pnpm test'],
    maxConcurrentTasks: null,
    createdAt: WORKFLOW_FIXTURE_ISO,
  },
];

export const workflowChannels: ModelChannelItem[] = [
  {
    id: 'wf-channel-primary',
    slug: 'primary-long-route',
    name: `Primary Asia Gateway · ${FUZZ_LONG_CJK_TITLE}`,
    enabled: true,
    wireProtocol: 'openai_responses',
    carrierHarness: 'codex',
    authMode: 'bearer',
    baseUrl: 'https://proxy.example.internal/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-***2048',
    customHeaderKeys: [],
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', isDefault: true },
      { id: FUZZ_UNBROKEN_MODEL_TOKEN, displayName: FUZZ_UNBROKEN_MODEL_TOKEN, efforts: ['high'], defaultEffort: 'high' },
    ],
    slotMapping: {},
    budget: { period: 'monthly', maxCostUsd: 200, warnAtPercent: 80, autoSwitchOnExceed: true },
    maxOutputTokens: 16384,
    sortOrder: 0,
    lastProbedAt: WORKFLOW_FIXTURE_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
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

export const workflowCatalogs: StoredHarnessCatalogItem[] = [
  {
    hostId: 'wf-host-online',
    harness: 'claude',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['medium', 'high'], defaultEffort: 'high', isDefault: true },
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
    defaultModel: 'claude-opus-4-6',
    defaultEffort: 'high',
    probedAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  },
  {
    hostId: 'wf-host-online',
    harness: 'codex',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['medium', 'high'], defaultEffort: 'medium' },
    ],
    defaultModel: 'gpt-5.4',
    defaultEffort: 'high',
    probedAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  },
  {
    hostId: 'wf-host-online',
    harness: 'droid',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6 via Droid', efforts: ['high'], defaultEffort: 'high', isDefault: true },
    ],
    defaultModel: 'claude-opus-4-6',
    defaultEffort: 'high',
    probedAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  },
];

function makeStep(
  name: string,
  role: WorkflowStepDef['role'],
  harness: WorkflowStepDef['harness'],
  model: string,
  promptTemplate: string,
  extra: Partial<WorkflowStepDef> = {},
): WorkflowStepDef {
  return {
    name,
    role,
    harness,
    model,
    effort: 'high',
    permissionLevel: role === 'reviewer' ? 'read_only' : 'auto_in_worktree',
    promptTemplate,
    outputArtifact: role === 'reviewer' ? 'review.md' : undefined,
    reviewGate: role === 'reviewer',
    fallbacks: [],
    ...extra,
  };
}

function makeWorkflow(id: string, name: string, description: string, steps: WorkflowStepDef[], isBuiltin = true): WorkflowItem {
  return {
    id,
    slug: id,
    name,
    description,
    steps,
    isBuiltin,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  };
}

export const workflowItems: WorkflowItem[] = [
  makeWorkflow(
    'wf-pirf',
    '规划 → 实现 → 审查 → 修复（循环）',
    '标准多 Agent 流水线，审查失败时回跳至实现步骤。',
    [
      makeStep('规划', 'orchestrator', 'claude', 'claude-opus-4-6', '{{task_goal}}'),
      makeStep('实现', 'implementer', 'codex', 'gpt-5.4', '{{plan}}'),
      makeStep('审查', 'reviewer', 'droid', 'claude-opus-4-6', '{{diff_summary}}'),
      makeStep('修复', 'implementer', 'codex', 'gpt-5.4', '{{review}}', { loopBackToStep: 2, maxLoops: 3 }),
    ],
  ),
  makeWorkflow(
    'wf-audit',
    '只读代码审查（架构规范 + 边界安全）',
    '只读双模型审计，输出架构与安全边界报告。',
    [
      makeStep('架构审查', 'reviewer', 'claude', 'claude-opus-4-6', '{{task_goal}}'),
      makeStep('边界终审', 'orchestrator', 'codex', 'gpt-5.4', '{{plan}}'),
    ],
  ),
  makeWorkflow(
    'wf-release',
    '发版前四重门禁与回退预案',
    '验证协议、类型、测试与宿主机状态后再生成发布回执。',
    [
      makeStep('版本核对', 'orchestrator', 'codex', 'gpt-5.4', '{{task_goal}}'),
      makeStep('门禁测试', 'reviewer', 'claude', 'claude-opus-4-6', '{{diff_summary}}'),
      makeStep('回退演练', 'supervisor', 'codex', 'gpt-5.4', '{{review}}'),
    ],
  ),
];

function makeRoles(index: number): RoleBindingItem[] {
  return [
    { role: 'orchestrator', label: '编排者', harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
    { role: 'designer', label: '设计者', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
    { role: 'implementer', label: '实施者', harness: 'codex', channelId: index % 2 ? 'wf-channel-primary' : null, model: index % 2 ? FUZZ_UNBROKEN_MODEL_TOKEN : 'gpt-5.4', effort: 'high', permissionLevel: 'auto_in_worktree', fallbacks: [] },
    { role: 'reviewer', label: '审查者', harness: 'droid', channelId: null, model: 'claude-opus-4-6', effort: 'high', permissionLevel: 'read_only', fallbacks: [] },
    { role: 'supervisor', label: '监督者', harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'medium', permissionLevel: 'read_only', fallbacks: [] },
  ];
}

export const workflowTeams: TeamTemplateItem[] = [
  {
    id: 'team-default',
    slug: 'default-coding-team',
    name: '默认编码团队',
    description: '5 角色模板，适合常规规划、实现、审查与修复。',
    roles: makeRoles(0),
    isDefault: true,
    createdAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  },
  {
    id: 'team-boundary',
    slug: 'boundary-review-team',
    name: '边界审查团队',
    description: '优先覆盖移动端、离线与高熵长数据边界。',
    roles: makeRoles(1),
    isDefault: false,
    createdAt: WORKFLOW_FIXTURE_ISO,
    updatedAt: WORKFLOW_FIXTURE_ISO,
  },
];

function makeRun(id: string, workflow: WorkflowItem, status: string, index: number): WorkflowRunItem {
  const currentStepIndex = status === 'completed' ? workflow.steps.length - 1 : Math.min(index % workflow.steps.length, workflow.steps.length - 1);
  return {
    id,
    workflowId: workflow.id,
    taskId: `task-${id}`,
    status,
    currentStepIndex,
    loopCount: index % 3,
    autoSwitchEnabled: status !== 'completed',
    startedAt: WORKFLOW_FIXTURE_ISO,
    endedAt: status === 'running' || status === 'queued' || status === 'paused' ? null : WORKFLOW_FIXTURE_ISO,
    workflowName: workflow.name,
    totalSteps: workflow.steps.length,
    taskTitle: `${workflow.name} · 第 ${index + 1} 次运行`,
    projectId: workflowProjects[index % workflowProjects.length]!.id,
    taskStatus: status === 'completed' ? 'completed' : status,
    steps: workflow.steps.map((step, stepIndex) => ({
      id: `${id}-step-${stepIndex}`,
      stepIndex,
      stepName: step.name,
      harness: step.harness,
      channelId: step.channelId ?? null,
      role: step.role ?? null,
      model: step.model,
      status: stepIndex < currentStepIndex ? 'completed' : stepIndex === currentStepIndex ? status : 'queued',
      iteration: stepIndex === currentStepIndex ? Math.max(1, index % 4) : 1,
      verdict: status === 'paused' && stepIndex === currentStepIndex ? 'NEEDS_CHANGES' : status === 'completed' ? 'PASS' : null,
      outputArtifactPath: step.outputArtifact ? `artifacts/${step.outputArtifact}` : null,
      startedAt: WORKFLOW_FIXTURE_ISO,
      endedAt: stepIndex < currentStepIndex || status === 'completed' ? WORKFLOW_FIXTURE_ISO : null,
    })),
  };
}

export const workflowRuns: WorkflowRunItem[] = [
  makeRun('run-active', workflowItems[0]!, 'running', 0),
  makeRun('run-paused', workflowItems[0]!, 'paused', 1),
  makeRun('run-completed', workflowItems[1]!, 'completed', 2),
  makeRun('run-failed', workflowItems[2]!, 'failed', 3),
  makeRun('run-cancelled', workflowItems[1]!, 'cancelled', 4),
];

export const stressWorkflowItems = fuzzList<WorkflowItem>(({ index, isHighEntropy, hasDiagnosticError }) => {
  const name = isHighEntropy
    ? `${FUZZ_LONG_CJK_TITLE} · 工作流 ${index + 1} · ${FUZZ_UNBROKEN_MODEL_TOKEN}`
    : `高熵协作流水线 ${index + 1}`;
  return makeWorkflow(
    `wf-stress-${index}`,
    name,
    hasDiagnosticError ? FUZZ_RAW_CLI_DIAGNOSTIC : `${FUZZ_LONG_SUBTITLE} · ${FUZZ_DEEP_FILE_PATH}`,
    [
      makeStep(`规划 ${index + 1}`, 'orchestrator', index % 2 ? 'codex' : 'claude', index % 2 ? 'gpt-5.4' : 'claude-opus-4-6', '{{task_goal}}'),
      makeStep(`实现 ${index + 1}`, 'implementer', 'codex', FUZZ_UNBROKEN_MODEL_TOKEN, '{{plan}}'),
      makeStep(`审查 ${index + 1}`, 'reviewer', 'droid', 'claude-opus-4-6', '{{diff_summary}}'),
      makeStep(`修复 ${index + 1}`, 'implementer', 'codex', 'gpt-5.4', '{{review}}', { loopBackToStep: 2, maxLoops: (index % 5) + 1 }),
    ],
    index < 8,
  );
}, 24);

export const stressWorkflowTeams = fuzzList<TeamTemplateItem>(({ index, isHighEntropy, hasDiagnosticError }) => ({
  id: `team-stress-${index}`,
  slug: `stress-team-${index}`,
  name: isHighEntropy ? `${FUZZ_LONG_CJK_TITLE} · 团队 ${index + 1}` : `协作团队 ${index + 1}`,
  description: hasDiagnosticError ? FUZZ_RAW_CLI_DIAGNOSTIC : `${FUZZ_LONG_SUBTITLE} · ${FUZZ_DEEP_FILE_PATH}`,
  roles: makeRoles(index),
  isDefault: index === 0,
  createdAt: WORKFLOW_FIXTURE_ISO,
  updatedAt: WORKFLOW_FIXTURE_ISO,
}));

export const stressWorkflowRuns = fuzzList<WorkflowRunItem>(({ index, variant, isHighEntropy, hasDiagnosticError }) => {
  const workflow = stressWorkflowItems[index % stressWorkflowItems.length]!;
  const status = variant === 0 ? 'running' : variant === 1 ? 'paused' : variant === 2 ? 'completed' : 'failed';
  const run = makeRun(`run-stress-${index}`, workflow, status, index);
  return {
    ...run,
    taskTitle: isHighEntropy ? `${FUZZ_LONG_CJK_TITLE} · 执行记录 ${index + 1}` : run.taskTitle,
    taskStatus: hasDiagnosticError ? 'failed_recoverable' : run.taskStatus,
  };
}, 30);
