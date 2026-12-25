import crypto from 'node:crypto';
import type {
  OptimizationAgentRole,
  ProjectFeatureNodeRow,
} from '../db/schema.js';

export const OPTIMIZATION_AGENT_ROLES: readonly OptimizationAgentRole[] = [
  'scanner',
  'architect',
  'implementer',
  'reviewer',
  'tester',
  'evolver',
] as const;

export const OPTIMIZATION_ROLE_SESSION_NAMES: Record<OptimizationAgentRole, string> = {
  scanner: 'project_opt_scanner',
  architect: 'project_opt_architect',
  implementer: 'project_opt_implementer',
  reviewer: 'project_opt_reviewer',
  tester: 'project_opt_tester',
  evolver: 'project_opt_evolver',
};

export const OPTIMIZATION_ROLE_META: Record<
  OptimizationAgentRole,
  { index: number; label: string; shortLabel: string; description: string; permissionLevel: 'read_only' | 'auto_in_worktree' }
> = {
  scanner: {
    index: 1,
    label: '① 扫描 (Scanner)',
    shortLabel: '① 扫描',
    description: '隔离沙箱只读穿透当前功能节点（云端强制零改文件校验），健康即秒停免打扰',
    permissionLevel: 'auto_in_worktree',
  },
  architect: {
    index: 2,
    label: '② 方案 (Architect)',
    shortLabel: '② 方案',
    description: '只读输出聚焦改动契约、1–5 文件白名单与反微补丁检查（云端强制零改文件校验）',
    permissionLevel: 'auto_in_worktree',
  },
  implementer: {
    index: 3,
    label: '③ 修复 (Implementer)',
    shortLabel: '③ 修复',
    description: '严格在方案文件白名单内实施代码改动并承接审核/测试返工',
    permissionLevel: 'auto_in_worktree',
  },
  reviewer: {
    index: 4,
    label: '④ 审核 (Reviewer)',
    shortLabel: '④ 审核',
    description: '独立上下文只读双轴盲审 Diff（云端强制前后哈希零变更校验），不通过打回修复',
    permissionLevel: 'auto_in_worktree',
  },
  tester: {
    index: 5,
    label: '⑤ 测试 (Tester)',
    shortLabel: '⑤ 测试',
    description: '仅补齐并执行模块级定向单测与假时钟组件内环 + 四重硬门禁（禁改生产代码）',
    permissionLevel: 'auto_in_worktree',
  },
  evolver: {
    index: 6,
    label: '⑥ 反馈 (Evolver)',
    shortLabel: '⑥ 反馈',
    description: '单轮只读更新功能节点健康度与冷却期、沉淀经验到记忆底座并执行合入处置',
    permissionLevel: 'auto_in_worktree',
  },
};

export function isOptimizationPipelineSessionRole(role?: string | null): boolean {
  return typeof role === 'string' && role.startsWith('project_opt_');
}

export function agentRoleFromSessionRole(role?: string | null): OptimizationAgentRole | null {
  if (!role) return null;
  for (const key of OPTIMIZATION_AGENT_ROLES) {
    if (OPTIMIZATION_ROLE_SESSION_NAMES[key] === role) return key;
  }
  return null;
}

export type FeatureNodeHealthStatus =
  | 'unscanned'
  | 'healthy_cooldown'
  | 'needs_attention'
  | 'consolidate_arch'
  | 'running';

export type FeatureNodeTrack = 'auto_fix' | 'ui_review_card';

export interface FeatureNodeDefinition {
  nodeKey: string;
  domainKey: string;
  domainTitle: string;
  domainOrder: number;
  nodeOrder: number;
  title: string;
  description: string;
  sourceKind: 'builtin' | 'synthesized';
  defaultTrack: FeatureNodeTrack;
  webPaths: string[];
  cloudPaths: string[];
  hostPaths: string[];
  testSuites: string[];
  userScenarios: string[];
}

export interface ProjectFeatureNodeView {
  id: string;
  projectId: string;
  nodeKey: string;
  domainKey: string;
  domainTitle: string;
  domainOrder: number;
  nodeOrder: number;
  title: string;
  description: string;
  sourceKind: 'builtin' | 'synthesized';
  defaultTrack: FeatureNodeTrack;
  webPaths: string[];
  cloudPaths: string[];
  hostPaths: string[];
  testSuites: string[];
  userScenarios: string[];
  healthStatus: FeatureNodeHealthStatus;
  healthScore: number;
  scanCount: number;
  repairCount: number;
  consecPatchCount: number;
  openFindingsCount: number;
  recentErrorSignals: number;
  cooldownUntil: string | null;
  inCooldown: boolean;
  lastScannedAt: string | null;
  lastRunId: string | null;
  lastSummary: string;
  updatedAt: string;
}

export interface ProjectFeatureDomainView {
  domainKey: string;
  domainTitle: string;
  domainOrder: number;
  totalNodes: number;
  coveredNodes: number;
  healthyCooldownNodes: number;
  needsAttentionNodes: number;
  consolidateArchNodes: number;
  runningNodes: number;
  openFindingsCount: number;
  recentErrorSignals: number;
  nodes: ProjectFeatureNodeView[];
}

export interface ProjectFeatureTreeSummary {
  sourceKind: 'builtin' | 'synthesized';
  totalDomains: number;
  totalNodes: number;
  coveredNodes: number;
  unscannedNodes: number;
  healthyCooldownNodes: number;
  needsAttentionNodes: number;
  consolidateArchNodes: number;
  runningNodes: number;
  coveragePercent: number;
  recommendedNextNodeKey: string | null;
  recommendedNextNodeTitle: string | null;
  recommendedReason: string | null;
}

export interface ProjectFeatureTreeView {
  projectId: string;
  summary: ProjectFeatureTreeSummary;
  domains: ProjectFeatureDomainView[];
}

/**
 * Built-in CC-AGENT Full-Stack Vertical Feature Tree:
 * 6 Domains x 19 End-to-End Leaf Nodes covering apps/web, apps/cloud, host, and packages/protocol.
 */
export const CC_AGENT_BUILTIN_FEATURE_TREE: readonly FeatureNodeDefinition[] = [
  // ==================== Domain 1: 工作台与高频对话交互 ====================
  {
    nodeKey: 'workspace.sidebar-navigation',
    domainKey: 'workspace-interaction',
    domainTitle: '1. 工作台与高频对话交互',
    domainOrder: 1,
    nodeOrder: 1,
    title: 'V6 三层侧栏、项目树与移动端 5 槽导航',
    description: '桌面三层侧栏层级、项目新建/切换、会话置顶归档与移动端 5 槽底栏及抽屉触控可达性',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/components/layout/',
      'apps/web/src/features/projects/',
      'apps/web/src/features/tasks/',
    ],
    cloudPaths: ['apps/cloud/src/projects/', 'apps/cloud/src/tasks/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/components/layout/iconFirstUnified.test.tsx src/components/layout/mobileResponsive.test.tsx src/features/projects/AddProjectAndMultiHost.test.tsx',
    ],
    userScenarios: [
      '桌面与 320px/375px 移动端切换项目/新建任务/归档会话不溢出、不挡主 CTA',
      '.v5-mobile-icon-dock 严格保持 5 个直接子节点',
      '多宿主机同名仓库区分清晰，侧栏滚动与状态角标实时收敛',
    ],
  },
  {
    nodeKey: 'workspace.composer-queue-drafts',
    domainKey: 'workspace-interaction',
    domainTitle: '1. 工作台与高频对话交互',
    domainOrder: 1,
    nodeOrder: 2,
    title: '输入框草稿零丢失、Stash 暂存、触发器与排队托盘',
    description: '对话输入框 IME 保护、零丢失草稿与 Stash 互换、@/$ /! 触发弹层及 QueueTray 排队单调同步',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/features/workbench/composer/',
      'apps/web/src/features/workbench/Composer.tsx',
      'apps/web/src/features/workbench/QueueTray.tsx',
    ],
    cloudPaths: ['apps/cloud/src/sessions/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/Composer.test.ts src/features/workbench/QueueTrayStability.test.tsx src/features/workbench/composer/composerTriggers.test.ts src/features/workbench/composer/stashStore.test.ts',
    ],
    userScenarios: [
      '中文 IME 组合回车（isComposing/keyCode=229）绝不误发送',
      '切换会话/刷新页面后草稿与 Stash 零丢失',
      '高并发流式输出时 QueueTray 无竞态闪烁或轮询风暴',
    ],
  },
  {
    nodeKey: 'workspace.streaming-timeline-cards',
    domainKey: 'workspace-interaction',
    domainTitle: '1. 工作台与高频对话交互',
    domainOrder: 1,
    nodeOrder: 3,
    title: '流式对话时间线、有界分页、审批卡与问答交互卡',
    description: '对话消息流按 seq 有序渲染、长历史尾部有界分页、工具权限审批卡与多选项问答卡诚实回执',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/features/workbench/ConversationTimeline.tsx',
      'apps/web/src/features/workbench/timeline/',
      'apps/web/src/features/approvals/',
      'apps/web/src/features/timeline/',
    ],
    cloudPaths: ['apps/cloud/src/approvals/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/timeline/historyPagination.test.tsx src/features/workbench/composer/DockedQuestionTray.test.tsx src/features/workbench/InteractionBoundaries.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/history-pagination.test.ts',
    ],
    userScenarios: [
      '长会话加载采用有界尾部分页，滚动位置不跳动',
      'ApprovalCard 与 QuestionCard 点击批准/拒绝/提交后提供诚实回执与失败可重试',
      '流式消息与工具调用折叠清晰，不丢帧、不乱序',
    ],
  },
  {
    nodeKey: 'workspace.diff-artifacts-handoff',
    domainKey: 'workspace-interaction',
    domainTitle: '1. 工作台与高频对话交互',
    domainOrder: 1,
    nodeOrder: 4,
    title: '变更 Diff 审阅、右侧检查器预览与 Portable Handoff 交接',
    description: '代码 Diff 审阅与批注、右侧 Inspector 产物/文件预览以及 /handoff 动态上下文交接',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/features/review/',
      'apps/web/src/features/artifacts/',
      'apps/web/src/features/workbench/RightInspectorDock.tsx',
    ],
    cloudPaths: ['apps/cloud/src/context/'],
    hostPaths: ['host/internal/gitops/diff.go'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/review/DiffReviewView.test.tsx src/features/workbench/RightInspectorDockPreview.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/unified-switch-handoff.test.ts',
    ],
    userScenarios: [
      '大 Diff 文件高亮与批注交互流畅且在移动端不横向撑爆',
      '16k Portable Handoff 完整保留关键上下文，且 .agents/task/ 不污染 git status',
      '右侧检查器预览加载/空态/失败态清晰',
    ],
  },

  // ==================== Domain 2: 多订阅执行器、模型目录与配额切换 ====================
  {
    nodeKey: 'harnesses.codex-claude-adapters',
    domainKey: 'harnesses-models-quotas',
    domainTitle: '2. 多订阅执行器、模型目录与配额切换',
    domainOrder: 2,
    nodeOrder: 1,
    title: 'Codex 与 Claude CLI 适配器、Writer 锁与外部会话发现续接',
    description: 'Codex/Claude 宿主机进程启停、Writer 锁竞争释放、外部本机会话扫描发现与无损接管',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [],
    cloudPaths: ['apps/cloud/src/external/', 'apps/cloud/src/sessions/'],
    hostPaths: [
      'host/internal/adapters/codex/',
      'host/internal/adapters/claude/',
      'host/internal/scanner/',
    ],
    testSuites: [
      'go -C host test ./internal/adapters/... ./internal/scanner/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/codex-session-lock-release.test.ts test/external-diverged-session.test.ts',
    ],
    userScenarios: [
      'Codex 自定义渠道避免 370k token 膨胀，会话结束后及时释放 writer lock',
      '本机外部 Codex/Claude 会话能被准确扫描并避免幽灵/分叉重复导入',
      'Windows .cmd shim 与 ConPTY 子进程退出干净无残留',
    ],
  },
  {
    nodeKey: 'harnesses.acp-droid-dsh',
    domainKey: 'harnesses-models-quotas',
    domainTitle: '2. 多订阅执行器、模型目录与配额切换',
    domainOrder: 2,
    nodeOrder: 2,
    title: 'Antigravity ACP、Factory Droid 与 DSH 适配、档位对齐与空闲释放',
    description: 'ACP session/set_model 思考档位后缀对齐与 -32602 兜底、90s 空闲释放、Droid 多账号与 DSH 适配',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [],
    cloudPaths: ['apps/cloud/src/models/'],
    hostPaths: [
      'host/internal/adapters/acp/',
      'host/internal/adapters/antigravity/',
      'host/internal/adapters/droid/',
      'host/internal/adapters/dsh/',
    ],
    testSuites: [
      'go -C host test ./internal/adapters/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/acp-autonomous-turn.test.ts test/factory-droid-multi-account.test.ts test/dsh-external-discovery.test.ts',
    ],
    userScenarios: [
      'Antigravity ACP 切换模型与思考档位不因后缀不匹配报 -32602',
      'ACP 90s 空闲释放（released）后唤醒/恢复顺畅不卡死',
      '跨执行器切换按 clampEffortForModel 精确收敛档位，绝不静默替换用户模型',
    ],
  },
  {
    nodeKey: 'harnesses.catalog-channels-picker',
    domainKey: 'harnesses-models-quotas',
    domainTitle: '2. 多订阅执行器、模型目录与配额切换',
    domainOrder: 2,
    nodeOrder: 3,
    title: '全宿主机模型目录、自定义代理渠道与一键 ModelPicker 切换',
    description: '全宿主机原生订阅与共享代理渠道模型拉取、缓存刷新及 ModelPicker 一步备用切换体验',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [
      'apps/web/src/features/channels/',
      'apps/web/src/features/workbench/composer/ModelPicker.tsx',
    ],
    cloudPaths: ['apps/cloud/src/channels/', 'apps/cloud/src/models/'],
    hostPaths: ['host/internal/channels/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/composer/ModelPicker.test.tsx src/features/channels/modelChannels.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/model-channels.test.ts test/models-and-transcript.test.ts',
    ],
    userScenarios: [
      '多宿主机与自定义订阅模型完整枚举且允许输入新模型 ID',
      'ModelPicker 搜索/选模型/切档位一步生效，不卡顿不丢失当前草稿',
      '自定义渠道模型不污染原生订阅 Free 额度显示',
    ],
  },
  {
    nodeKey: 'harnesses.quota-watchdog-failover',
    domainKey: 'harnesses-models-quotas',
    domainTitle: '2. 多订阅执行器、模型目录与配额切换',
    domainOrder: 2,
    nodeOrder: 4,
    title: '双池配额看板、429 探活、全局看门狗与无损跨订阅接管',
    description: '按宿主机与订阅隔离的双池配额监控、429 探活、自动轮转切备及额度恢复后安全回切',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/quotas/'],
    cloudPaths: ['apps/cloud/src/quotas/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/quotas/SubscriptionQuotaDashboard.test.tsx src/lib/quotaDisplay.test.ts',
      'pnpm --filter @cc-agent/cloud exec vitest run test/subscription-quota-dashboard.test.ts test/automation-watchdog.test.ts test/codex-return-resilience.test.ts',
    ],
    userScenarios: [
      '订阅额度看板准确展示全宿主机原生订阅与自定义渠道余量',
      '触发 429 后按有序备选链自动无损接管，并在恢复前做实时探活防抖',
      '跨宿主机配额严格隔离，不把宿主机 A 的耗尽态误算到宿主机 B',
    ],
  },

  // ==================== Domain 3: 多角色编排、目标模式与 Git Worktree 沙箱 ====================
  {
    nodeKey: 'orchestration.mcp-subtasks-team',
    domainKey: 'orchestration-workflows-git',
    domainTitle: '3. 多角色编排、目标模式与 Git Worktree 沙箱',
    domainOrder: 3,
    nodeOrder: 1,
    title: 'cc_agent MCP 跨订阅子任务编排、实时 steer 唤醒与团队角色模板',
    description: 'MCP list_agents/dispatch/inspect 跨订阅派发、子任务完成实时 steer 父会话与团队模板',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/board/'],
    cloudPaths: ['apps/cloud/src/mcp/', 'apps/cloud/src/teams/', 'apps/cloud/src/supervisor/'],
    hostPaths: ['host/internal/bridge/', 'host/internal/rpc/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/subtask-live-delivery.test.ts test/mcp-cross-subscription-dispatch.test.ts test/mcp-host-boundary.test.ts',
    ],
    userScenarios: [
      '子任务完成事件经 [SUBTASK_EVENT] 实时 steer 父会话且不污染人类纠偏挖掘',
      'MCP 派发遵守宿主机与目录边界，多跳权限审批能正常透传',
      '团队看板清晰呈现多角色协作状态与阻塞审批',
    ],
  },
  {
    nodeKey: 'orchestration.goal-plan-workflows',
    domainKey: 'orchestration-workflows-git',
    domainTitle: '3. 多角色编排、目标模式与 Git Worktree 沙箱',
    domainOrder: 3,
    nodeOrder: 2,
    title: '/goal 目标契约闭环、计划评审与多步工作流引擎',
    description: '/goal 验收准则闭环与上下文自动轮转、计划审批流以及多步工作流状态机与宿主机重启自愈',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [
      'apps/web/src/features/workflows/',
      'apps/web/src/features/plans/',
      'apps/web/src/features/workbench/composer/GoalHudPanel.tsx',
    ],
    cloudPaths: ['apps/cloud/src/goals/', 'apps/cloud/src/workflows/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workflows/WorkflowPage.test.tsx src/features/workbench/composer/GoalHudPanel.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/goal-mode-v2.test.ts test/workflow-studio-boundaries.test.ts',
    ],
    userScenarios: [
      'Goal HUD 直观展示验收准则进度、验证结果与异常恢复操作',
      '多步工作流循环上限、人工门禁与重启恢复状态一致无死锁',
      'Workflow Studio 表单采用 noValidate + 友好中文校验提示',
    ],
  },
  {
    nodeKey: 'orchestration.worktree-gitops-deploy',
    domainKey: 'orchestration-workflows-git',
    domainTitle: '3. 多角色编排、目标模式与 Git Worktree 沙箱',
    domainOrder: 3,
    nodeOrder: 3,
    title: '跨平台 Git Worktree 沙箱、软链隔离、验证白名单与合入部署',
    description: 'Worktree 创建/远端基线对齐、Windows Junction 卸载防删主仓、安全验证白名单与一键合入清理',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [],
    cloudPaths: ['apps/cloud/src/tasks/', 'packages/protocol/'],
    hostPaths: ['host/internal/gitops/', 'host/internal/github/'],
    testSuites: [
      'go -C host test ./internal/gitops/...',
      'pnpm --filter @cc-agent/protocol run test',
    ],
    userScenarios: [
      '开跑前安全 fetch 检查远端基线，绝不破坏未提交主目录改动',
      'Windows 清理 Worktree 前剥离 NTFS Junction 防止误删主仓 node_modules',
      'VerifyWorktreeCommand 严格拦截越权/破坏命令，同时放行标准单测与类型检查',
    ],
  },

  // ==================== Domain 4: 宿主机连接、终端文件与安全边界 ====================
  {
    nodeKey: 'hosts.pairing-wss-replay',
    domainKey: 'hosts-pty-security',
    domainTitle: '4. 宿主机连接、终端文件与安全边界',
    domainOrder: 4,
    nodeOrder: 1,
    title: '宿主机配对、WSS 重连、lastAckSeq 单调回放与版本协同',
    description: 'HostHub 异步帧错误隔离、lastAckSeq 单调递增落库、宿主机离线提醒与一键升级命令版本一致',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: [
      'apps/web/src/features/settings/',
      'apps/web/src/components/ui/HostOfflineNotifications.tsx',
    ],
    cloudPaths: ['apps/cloud/src/hosts/'],
    hostPaths: ['host/internal/transport/', 'host/internal/service/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/settings/SettingsPage.test.tsx src/components/ui/HostOfflineNotifications.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts test/host-offline-liveness.test.ts',
      'go -C host test ./internal/transport/...',
    ],
    userScenarios: [
      '并发 host.event 突发下 lastAckSeq 严格单调不回退、不死循环重放',
      '宿主机离线或手动停止时前端给出明确状态与恢复/升级命令',
      'HostVersion 与 LATEST_HOST_VERSION 始终保持一致',
    ],
  },
  {
    nodeKey: 'hosts.pty-explorer-guard',
    domainKey: 'hosts-pty-security',
    domainTitle: '4. 宿主机连接、终端文件与安全边界',
    domainOrder: 4,
    nodeOrder: 2,
    title: '远端 PTY/ConPTY 终端、工作区文件浏览与高危电源指令拦截',
    description: 'Web 终端与 Windows ConPTY 并发写关闭保护、工作区文件树防符号链接越权与电源/关机命令护栏',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/terminal/'],
    cloudPaths: ['apps/cloud/src/pty/', 'apps/cloud/src/projects/'],
    hostPaths: ['host/internal/pty/', 'host/internal/guard/', 'host/internal/power/'],
    testSuites: [
      'go -C host test ./internal/pty/... ./internal/guard/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/host-explorer.test.ts test/workspace-file-path.test.ts',
    ],
    userScenarios: [
      'guard.CheckCommand 拦截关机/重启及 ANSI 转义绕过，永不放行破坏性电源操作',
      '工作区文件浏览严格限制在项目目录内，拒绝 ../ 与符号链接逃逸',
      '远端 PTY 在断连或并发关闭时无 panic / 文件描述符竞态',
    ],
  },
  {
    nodeKey: 'hosts.auth-webauthn-audit',
    domainKey: 'hosts-pty-security',
    domainTitle: '4. 宿主机连接、终端文件与安全边界',
    domainOrder: 4,
    nodeOrder: 3,
    title: 'WebAuthn/TOTP 登录鉴权、JSONB 净化、脱敏与安全审计日志',
    description: 'Passkey/TOTP 登录、Cookie 安全解码、Postgres JSONB NUL/孤代理净化与凭证脱敏审计',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/auth/'],
    cloudPaths: ['apps/cloud/src/auth/', 'apps/cloud/src/audit/', 'apps/cloud/src/lib/pgSafeJson.ts'],
    hostPaths: ['host/internal/redact/', 'host/internal/policy/'],
    testSuites: [
      'go -C host test ./internal/redact/... ./internal/policy/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts',
    ],
    userScenarios: [
      '畸形 Cookie 不会让 /ws/client 抛未捕获 URIError 崩溃',
      '所有入库 JSONB 参数经 pgSafeJson 净化 NUL 与孤 UTF-16 代理对',
      'WebAuthn/TOTP 报错转为友好中文引导，敏感 Token 脱敏不落审计明文',
    ],
  },

  // ==================== Domain 5: 定时自动化、Token 账本与双视口 PWA 体验 ====================
  {
    nodeKey: 'observability.cron-schedules-push',
    domainKey: 'automations-usage-pwa',
    domainTitle: '5. 定时自动化、Token 账本与双视口 PWA 体验',
    domainOrder: 5,
    nodeOrder: 1,
    title: 'Cron 定时任务调度、离线补跑策略与 Web Push 通知触达',
    description: 'Cron 表达式调度、宿主机离线排队/跳过策略、通知收件箱及 Web Push 免打扰窗口',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/automations/', 'apps/web/src/features/inbox/'],
    cloudPaths: ['apps/cloud/src/automations/', 'apps/cloud/src/push/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/WatchdogAndScheduleUI.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/automation-watchdog.test.ts',
    ],
    userScenarios: [
      '定时任务在宿主机离线时按 offlinePolicy 诚实记录队列或跳过原因',
      '收件箱与 Web Push 在免打扰时段内正确静默，关键审批卡片一键可达',
      '新建/编辑 Cron 任务具备表单校验与清晰的下次运行预览',
    ],
  },
  {
    nodeKey: 'observability.token-usage-analytics',
    domainKey: 'automations-usage-pwa',
    domainTitle: '5. 定时自动化、Token 账本与双视口 PWA 体验',
    domainOrder: 5,
    nodeOrder: 2,
    title: 'Token 用量 BIGINT 账本、单价配置、订阅分摊与导出分析',
    description: 'Token 用量高精度 BIGINT 统计、自定义日期筛选、模型单价覆盖、订阅分摊与报表导出',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: ['apps/web/src/features/usage/'],
    cloudPaths: ['apps/cloud/src/usage/'],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/usage/UsageAnalyticsPage.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/token-usage-analytics.test.ts',
    ],
    userScenarios: [
      '超大 Token 累计使用 BIGINT 绝不溢出或丢失精度',
      '自定义起止日期边界清晰、空数据态与筛选重置直观、导出报表可靠',
      '多模型/多订阅成本对比在 6 套主题与移动端下清晰易读',
    ],
  },
  {
    nodeKey: 'observability.pwa-themes-modals',
    domainKey: 'automations-usage-pwa',
    domainTitle: '5. 定时自动化、Token 账本与双视口 PWA 体验',
    domainOrder: 5,
    nodeOrder: 3,
    title: '6 套主题对比度、320px/375px 双视口弹窗抽屉、焦点恢复与 SW 缓存',
    description: '6 套主题语义色与 WCAG 对比度、全局弹窗无右侧白条、useModalFocus/Escape 分层隔离与 SW 更新',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/styles/',
      'apps/web/src/components/ui/',
      'apps/web/src/features/modals/',
      'apps/web/src/features/pwa/',
    ],
    cloudPaths: [],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/lib/theme.test.tsx src/features/workbench/WebMobilePwaBoundaries.test.tsx src/components/ui/StudioSelect.test.tsx',
    ],
    userScenarios: [
      '6 套主题下文本与按钮满足 WCAG AA 对比度，无硬编码浅色/深色写死',
      '弹窗内子控件（StudioSelect/ConfirmArm）按 Escape 仅关闭自身不穿透关闭父弹窗',
      'iOS Safari 触摸双击不误触、底部抽屉滚动锁定且不出现右侧 scrollbar-gutter 空白条',
    ],
  },

  // ==================== Domain 6: System 1 自进化记忆底座与 System 2 功能树多角色自优化 ====================
  {
    nodeKey: 'evolution.system1-memory-distill',
    domainKey: 'evolution-governance',
    domainTitle: '6. 自进化记忆底座与功能树多角色自优化',
    domainOrder: 6,
    nodeOrder: 1,
    title: 'System 1 对话噪声清洗、AI 语义洗炼、版本回滚、槽位预算与跨项目晋升',
    description: '系统唤醒噪声隔离、AI 语义洗炼与备选轮转、4/5/5 Turn-1 核心槽位治理、学习版本回滚与跨项目晋升',
    sourceKind: 'builtin',
    defaultTrack: 'auto_fix',
    webPaths: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
    cloudPaths: [
      'apps/cloud/src/learning/pipeline.ts',
      'apps/cloud/src/learning/persona.ts',
      'apps/cloud/src/learning/rsiKernel.ts',
    ],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/learning-cleaning-pipeline.test.ts',
    ],
    userScenarios: [
      'isSystemWakeupOrProbeNoise 彻底过滤系统定时唤醒与子任务事件噪声',
      'AGENTS.md 写入安全合并，绝不用片段覆写整份规范文件',
      'AI 语义洗炼支持模型/渠道切换与 429 自动备选兜底，记忆支持一键回滚',
    ],
  },
  {
    nodeKey: 'evolution.system2-feature-pipeline',
    domainKey: 'evolution-governance',
    domainTitle: '6. 自进化记忆底座与功能树多角色自优化',
    domainOrder: 6,
    nodeOrder: 2,
    title: 'System 2 功能树巡检入口、6 角色关注点分离流水线、问题池与合入确认闭环',
    description: '全栈功能树冷区调度与健康冷却、6 角色多 Agent 协作与返工上限、按角色模型覆盖及 Diff 预览确认闭环',
    sourceKind: 'builtin',
    defaultTrack: 'ui_review_card',
    webPaths: [
      'apps/web/src/features/automations/AutomationsUsagePage.tsx',
      'apps/web/src/features/automations/FeatureTreePipelinePanels.tsx',
    ],
    cloudPaths: [
      'apps/cloud/src/learning/featureTree.ts',
      'apps/cloud/src/learning/multiAgentPipeline.ts',
      'apps/cloud/src/learning/projectOptimizer.ts',
      'apps/cloud/src/learning/selfOptimization.ts',
    ],
    hostPaths: [],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/self-optimization-transparency-and-backlog.test.ts test/feature-tree-multi-agent-pipeline.test.ts',
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/LearnAndResidentFeedback.test.tsx',
    ],
    userScenarios: [
      '功能树直观展示全栈覆盖率、冷区与冷却状态，支持点击任意功能节点定向跑',
      '6 角色关注点分离（扫描/方案/修复/审核/测试/反馈）支持盲审返工 <= 2 轮与健康秒停',
      '显性 UI 与架构收敛产出 6 角色回执 + Unified Diff 人工确认卡，底部修复全绿自动合入',
    ],
  },
];

export function computeFeatureNodeRowId(projectId: string, nodeKey: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${projectId}::${nodeKey}`)
    .digest('hex')
    .slice(0, 12);
  return `pfn_${hash}`;
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

export function serializeFeatureNodeRow(
  row: ProjectFeatureNodeRow,
  nowMs = Date.now(),
): ProjectFeatureNodeView {
  const cooldownMs =
    row.cooldownUntil instanceof Date
      ? row.cooldownUntil.getTime()
      : row.cooldownUntil
        ? Date.parse(String(row.cooldownUntil))
        : NaN;
  const inCooldown =
    row.healthStatus === 'healthy_cooldown' &&
    Number.isFinite(cooldownMs) &&
    cooldownMs > nowMs &&
    (row.openFindingsCount ?? 0) === 0 &&
    (row.recentErrorSignals ?? 0) === 0;

  return {
    id: row.id,
    projectId: row.projectId,
    nodeKey: row.nodeKey,
    domainKey: row.domainKey,
    domainTitle: row.domainTitle,
    domainOrder: row.domainOrder ?? 0,
    nodeOrder: row.nodeOrder ?? 0,
    title: row.title,
    description: row.description ?? '',
    sourceKind: row.sourceKind === 'synthesized' ? 'synthesized' : 'builtin',
    defaultTrack: row.defaultTrack === 'ui_review_card' ? 'ui_review_card' : 'auto_fix',
    webPaths: Array.isArray(row.webPathsJson) ? (row.webPathsJson as string[]) : [],
    cloudPaths: Array.isArray(row.cloudPathsJson) ? (row.cloudPathsJson as string[]) : [],
    hostPaths: Array.isArray(row.hostPathsJson) ? (row.hostPathsJson as string[]) : [],
    testSuites: Array.isArray(row.testSuitesJson) ? (row.testSuitesJson as string[]) : [],
    userScenarios: Array.isArray(row.userScenariosJson)
      ? (row.userScenariosJson as string[])
      : [],
    healthStatus: (
      ['unscanned', 'healthy_cooldown', 'needs_attention', 'consolidate_arch', 'running'].includes(
        row.healthStatus,
      )
        ? row.healthStatus
        : 'unscanned'
    ) as FeatureNodeHealthStatus,
    healthScore: Number.isFinite(row.healthScore) ? row.healthScore : 100,
    scanCount: row.scanCount ?? 0,
    repairCount: row.repairCount ?? 0,
    consecPatchCount: row.consecPatchCount ?? 0,
    openFindingsCount: row.openFindingsCount ?? 0,
    recentErrorSignals: row.recentErrorSignals ?? 0,
    cooldownUntil:
      row.cooldownUntil instanceof Date
        ? row.cooldownUntil.toISOString()
        : (row.cooldownUntil ?? null),
    inCooldown,
    lastScannedAt:
      row.lastScannedAt instanceof Date
        ? row.lastScannedAt.toISOString()
        : (row.lastScannedAt ?? null),
    lastRunId: row.lastRunId ?? null,
    lastSummary: row.lastSummary ?? '',
    updatedAt:
      row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

/**
 * Matches one or more repository file paths to the most specific Feature Tree node via
 * longest-prefix matching across webPaths, cloudPaths, and hostPaths.
 */
export function matchPathsToFeatureNodeKey(
  nodes: ReadonlyArray<
    Pick<ProjectFeatureNodeView, 'nodeKey' | 'webPaths' | 'cloudPaths' | 'hostPaths'>
  >,
  filePaths: ReadonlyArray<string>,
): string | null {
  if (nodes.length === 0 || filePaths.length === 0) return null;
  const scoreByNode = new Map<string, number>();

  for (const rawPath of filePaths) {
    const clean = normalizeRelPath(rawPath).toLowerCase();
    if (!clean) continue;
    let bestKey: string | null = null;
    let bestLen = 0;

    for (const node of nodes) {
      const prefixes = [...node.webPaths, ...node.cloudPaths, ...node.hostPaths];
      for (const rawPref of prefixes) {
        const pref = normalizeRelPath(rawPref).toLowerCase();
        if (!pref) continue;
        if (clean === pref || clean.startsWith(pref)) {
          if (pref.length > bestLen) {
            bestLen = pref.length;
            bestKey = node.nodeKey;
          }
        }
      }
    }
    if (bestKey) {
      scoreByNode.set(bestKey, (scoreByNode.get(bestKey) ?? 0) + bestLen);
    }
  }

  let winner: string | null = null;
  let maxScore = 0;
  for (const [key, score] of scoreByNode.entries()) {
    if (score > maxScore) {
      maxScore = score;
      winner = key;
    }
  }
  return winner;
}

export interface NodeSelectionDecision {
  node: ProjectFeatureNodeView;
  reason: string;
  score: number;
}

/**
 * Selects the highest-priority Feature Tree node for automated or domain-targeted scanning:
 * 1. Unscanned cold zones get highest coverage boost (+100).
 * 2. Live runtime error / correction signals (+35 each, capped at 3) and open findings (+25 each, capped at 3) break cooldown.
 * 3. Nodes flagged `consolidate_arch` (consecPatchCount >= 3) get priority (+30) for architectural subtraction.
 * 4. Healthy nodes inside active `cooldownUntil` with zero signals are skipped unless all candidates are cooling down.
 */
export function selectNextFeatureNodeForScan(
  nodes: ReadonlyArray<ProjectFeatureNodeView>,
  opts?: {
    domainKey?: string | null;
    nowMs?: number;
    allowCooldownFallback?: boolean;
  },
): NodeSelectionDecision | null {
  const nowMs = opts?.nowMs ?? Date.now();
  const filtered = nodes.filter(
    (n) =>
      n.healthStatus !== 'running' &&
      (!opts?.domainKey || n.domainKey === opts.domainKey),
  );
  if (filtered.length === 0) return null;

  const isEligible = (n: ProjectFeatureNodeView): boolean => {
    if (n.recentErrorSignals > 0 || n.openFindingsCount > 0) return true;
    if (n.healthStatus === 'consolidate_arch' || n.healthStatus === 'needs_attention') return true;
    if (n.healthStatus === 'unscanned' || n.scanCount === 0) return true;
    if (n.cooldownUntil) {
      const cdMs = Date.parse(n.cooldownUntil);
      if (Number.isFinite(cdMs) && cdMs > nowMs) return false;
    }
    return true;
  };

  let pool = filtered.filter(isEligible);
  let fellBackToCooldown = false;
  if (pool.length === 0) {
    if (opts?.allowCooldownFallback === false) return null;
    pool = filtered;
    fellBackToCooldown = true;
  }

  const scoreNode = (n: ProjectFeatureNodeView): { score: number; reason: string } => {
    let score = 0;
    const reasons: string[] = [];

    if (n.healthStatus === 'unscanned' || n.scanCount === 0) {
      score += 100;
      reasons.push('未覆盖冷区优先');
    }
    if (n.recentErrorSignals > 0) {
      score += 35 * Math.min(3, n.recentErrorSignals);
      reasons.push(`真实报错/纠偏信号 ${n.recentErrorSignals} 条`);
    }
    if (n.openFindingsCount > 0) {
      score += 25 * Math.min(3, n.openFindingsCount);
      reasons.push(`待修问题 ${n.openFindingsCount} 项`);
    }
    if (n.healthStatus === 'consolidate_arch' || n.consecPatchCount >= 3) {
      score += 30;
      reasons.push('连续修补需架构收敛');
    } else if (n.healthStatus === 'needs_attention') {
      score += 20;
      reasons.push('节点待优化');
    }

    if (n.lastScannedAt) {
      const elapsedHours = Math.max(0, (nowMs - Date.parse(n.lastScannedAt)) / 3_600_000);
      if (Number.isFinite(elapsedHours)) {
        score += Math.min(40, Math.floor(elapsedHours));
      }
    } else {
      score += 10;
    }

    // Mildly penalize nodes patched recently when cold zones still exist
    if (n.consecPatchCount > 0 && n.consecPatchCount < 3 && n.recentErrorSignals === 0) {
      score -= n.consecPatchCount * 8;
    }

    if (fellBackToCooldown) {
      reasons.push('全树均在健康冷却期，选取冷却最早到期节点');
    } else if (reasons.length === 0) {
      reasons.push('按冷却到期与距上次巡检间隔轮巡');
    }

    return { score, reason: reasons.join(' · ') };
  };

  let best: NodeSelectionDecision | null = null;
  for (const node of pool) {
    const { score, reason } = scoreNode(node);
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        (node.domainOrder < best.node.domainOrder ||
          (node.domainOrder === best.node.domainOrder && node.nodeOrder < best.node.nodeOrder)))
    ) {
      best = { node, score, reason };
    }
  }
  return best;
}

export function buildFeatureTreeView(
  projectId: string,
  rows: ReadonlyArray<ProjectFeatureNodeRow>,
  nowMs = Date.now(),
): ProjectFeatureTreeView {
  const views = rows
    .map((r) => serializeFeatureNodeRow(r, nowMs))
    .sort((a, b) => a.domainOrder - b.domainOrder || a.nodeOrder - b.nodeOrder);

  const domainMap = new Map<string, ProjectFeatureDomainView>();
  for (const node of views) {
    let dom = domainMap.get(node.domainKey);
    if (!dom) {
      dom = {
        domainKey: node.domainKey,
        domainTitle: node.domainTitle,
        domainOrder: node.domainOrder,
        totalNodes: 0,
        coveredNodes: 0,
        healthyCooldownNodes: 0,
        needsAttentionNodes: 0,
        consolidateArchNodes: 0,
        runningNodes: 0,
        openFindingsCount: 0,
        recentErrorSignals: 0,
        nodes: [],
      };
      domainMap.set(node.domainKey, dom);
    }
    dom.nodes.push(node);
    dom.totalNodes += 1;
    if (node.scanCount > 0 || node.healthStatus !== 'unscanned') dom.coveredNodes += 1;
    if (node.healthStatus === 'healthy_cooldown') dom.healthyCooldownNodes += 1;
    if (node.healthStatus === 'needs_attention') dom.needsAttentionNodes += 1;
    if (node.healthStatus === 'consolidate_arch') dom.consolidateArchNodes += 1;
    if (node.healthStatus === 'running') dom.runningNodes += 1;
    dom.openFindingsCount += node.openFindingsCount;
    dom.recentErrorSignals += node.recentErrorSignals;
  }

  const domains = Array.from(domainMap.values()).sort((a, b) => a.domainOrder - b.domainOrder);
  const totalNodes = views.length;
  const coveredNodes = views.filter((v) => v.scanCount > 0 || v.healthStatus !== 'unscanned').length;
  const unscannedNodes = totalNodes - coveredNodes;
  const healthyCooldownNodes = views.filter((v) => v.healthStatus === 'healthy_cooldown').length;
  const needsAttentionNodes = views.filter((v) => v.healthStatus === 'needs_attention').length;
  const consolidateArchNodes = views.filter((v) => v.healthStatus === 'consolidate_arch').length;
  const runningNodes = views.filter((v) => v.healthStatus === 'running').length;
  const nextPick = selectNextFeatureNodeForScan(views, { nowMs, allowCooldownFallback: true });

  return {
    projectId,
    summary: {
      sourceKind: views.some((v) => v.sourceKind === 'builtin') ? 'builtin' : 'synthesized',
      totalDomains: domains.length,
      totalNodes,
      coveredNodes,
      unscannedNodes,
      healthyCooldownNodes,
      needsAttentionNodes,
      consolidateArchNodes,
      runningNodes,
      coveragePercent: totalNodes > 0 ? Math.round((coveredNodes / totalNodes) * 100) : 0,
      recommendedNextNodeKey: nextPick?.node.nodeKey ?? null,
      recommendedNextNodeTitle: nextPick?.node.title ?? null,
      recommendedReason: nextPick?.reason ?? null,
    },
    domains,
  };
}

/**
 * Automatically derives a structured 2-level Feature Tree for any third-party registered
 * repository from tracked file paths (`apps/*`, `packages/*`, `src/features/*`, `src/*`,
 * `internal/*`, `cmd/*`, `lib/*`, etc.).
 */
export function synthesizeThirdPartyFeatureNodes(
  projectName: string,
  trackedFiles: ReadonlyArray<string>,
): FeatureNodeDefinition[] {
  const buckets = new Map<
    string,
    {
      domainKey: string;
      domainTitle: string;
      nodeKey: string;
      title: string;
      prefix: string;
      isUi: boolean;
      isHostOrCli: boolean;
      fileCount: number;
    }
  >();

  const ignoreTop = new Set([
    '.git',
    '.github',
    '.agents',
    'node_modules',
    'dist',
    'build',
    'coverage',
    'docs',
    'scripts',
  ]);

  for (const raw of trackedFiles) {
    const clean = normalizeRelPath(raw);
    if (!clean || clean.startsWith('.')) continue;
    const parts = clean.split('/').filter(Boolean);
    if (parts.length === 0 || ignoreTop.has(parts[0]!.toLowerCase())) continue;

    let domainKey = 'core-modules';
    let domainTitle = '1. 核心业务模块';
    let prefix = parts.length >= 2 ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/`;
    let title = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
    let isUi = false;
    let isHostOrCli = false;

    const p0 = parts[0]!.toLowerCase();
    const p1 = (parts[1] ?? '').toLowerCase();
    const p2 = (parts[2] ?? '').toLowerCase();

    if (p0 === 'apps' || p0 === 'packages') {
      domainKey = p0 === 'apps' ? 'applications' : 'shared-packages';
      domainTitle = p0 === 'apps' ? '1. 应用端与服务模块' : '2. 共享包与协议层';
      if (parts.length >= 4 && (p2 === 'src' || p2 === 'features')) {
        prefix = `${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}/`;
        title = `${parts[1]} · ${parts[3]}`;
      } else if (parts.length >= 2) {
        prefix = `${parts[0]}/${parts[1]}/`;
        title = `${parts[0]}/${parts[1]}`;
      }
      isUi = /web|ui|frontend|client|app|mobile|desktop/.test(p1) || /\.(tsx|jsx|css|scss|vue|svelte)$/i.test(clean);
    } else if (p0 === 'src' || p0 === 'lib') {
      if (parts.length >= 3 && (p1 === 'features' || p1 === 'modules' || p1 === 'pages' || p1 === 'routes' || p1 === 'components')) {
        domainKey = p1 === 'components' || p1 === 'pages' ? 'frontend-ui' : 'domain-features';
        domainTitle =
          domainKey === 'frontend-ui' ? '1. 界面组件与页面交互' : '2. 核心领域功能';
        prefix = `${parts[0]}/${parts[1]}/${parts[2]}/`;
        title = `${parts[1]}/${parts[2]}`;
        isUi =
          domainKey === 'frontend-ui' || /\.(tsx|jsx|css|scss|vue|svelte)$/i.test(clean);
      } else if (parts.length >= 2) {
        domainKey = 'src-modules';
        domainTitle = '1. 源码核心模块';
        prefix = `${parts[0]}/${parts[1]}/`;
        title = `${parts[0]}/${parts[1]}`;
        isUi = /\.(tsx|jsx|css|scss|vue|svelte)$/i.test(clean);
      }
    } else if (p0 === 'internal' || p0 === 'cmd' || p0 === 'pkg' || p0 === 'crates') {
      domainKey = 'runtime-backend';
      domainTitle = '3. 后端、CLI 与运行时引擎';
      prefix = parts.length >= 2 ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/`;
      title = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
      isHostOrCli = true;
    } else if (p0 === 'test' || p0 === 'tests' || p0 === '__tests__') {
      domainKey = 'quality-tests';
      domainTitle = '4. 测试与质量验证';
      prefix = `${parts[0]}/`;
      title = '自动化测试套件';
    } else if (parts.length >= 2) {
      domainKey = 'core-modules';
      domainTitle = '1. 核心业务模块';
      prefix = `${parts[0]}/`;
      title = parts[0]!;
    } else {
      continue;
    }

    const nodeKey = `${domainKey}.${prefix.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}`;
    const existing = buckets.get(nodeKey);
    if (existing) {
      existing.fileCount += 1;
      if (isUi) existing.isUi = true;
      if (isHostOrCli) existing.isHostOrCli = true;
    } else {
      buckets.set(nodeKey, {
        domainKey,
        domainTitle,
        nodeKey,
        title,
        prefix,
        isUi,
        isHostOrCli,
        fileCount: 1,
      });
    }
  }

  const sorted = Array.from(buckets.values())
    .sort((a, b) => b.fileCount - a.fileCount || a.nodeKey.localeCompare(b.nodeKey))
    .slice(0, 16);

  if (sorted.length === 0) {
    return [
      {
        nodeKey: 'core.main-workspace',
        domainKey: 'core-modules',
        domainTitle: '1. 核心业务模块',
        domainOrder: 1,
        nodeOrder: 1,
        title: `${projectName} 主功能链路`,
        description: `围绕 ${projectName} 仓库核心入口与边界条件进行端到端健康审计与优化`,
        sourceKind: 'synthesized',
        defaultTrack: 'auto_fix',
        webPaths: [],
        cloudPaths: ['src/'],
        hostPaths: [],
        testSuites: [],
        userScenarios: ['核心主路径边界健壮性、错误处理与回归测试覆盖'],
      },
    ];
  }

  const domainOrderMap = new Map<string, number>();
  const domainNodeCount = new Map<string, number>();
  const result: FeatureNodeDefinition[] = [];

  for (const item of sorted) {
    if (!domainOrderMap.has(item.domainKey)) {
      domainOrderMap.set(item.domainKey, domainOrderMap.size + 1);
    }
    const dOrder = domainOrderMap.get(item.domainKey)!;
    const nOrder = (domainNodeCount.get(item.domainKey) ?? 0) + 1;
    domainNodeCount.set(item.domainKey, nOrder);

    result.push({
      nodeKey: item.nodeKey,
      domainKey: item.domainKey,
      domainTitle: item.domainTitle,
      domainOrder: dOrder,
      nodeOrder: nOrder,
      title: item.title,
      description: `自动推导的功能模块（覆盖 \`${item.prefix}\` 下约 ${item.fileCount} 个源文件）`,
      sourceKind: 'synthesized',
      defaultTrack: item.isUi ? 'ui_review_card' : 'auto_fix',
      webPaths: item.isUi ? [item.prefix] : [],
      cloudPaths: !item.isUi && !item.isHostOrCli ? [item.prefix] : [],
      hostPaths: item.isHostOrCli ? [item.prefix] : [],
      testSuites: [],
      userScenarios: [
        `检查 \`${item.prefix}\` 核心流程与边界异常恢复`,
        item.isUi ? '确认桌面与移动端视觉交互、空态/错误态与键盘无障碍完备' : '确认状态一致性、错误隔离与定向单测覆盖',
      ],
    });
  }

  return result;
}

export function mapFeatureNodeToAuditDimensionSlug(
  node: Pick<ProjectFeatureNodeView, 'domainKey' | 'defaultTrack' | 'hostPaths' | 'webPaths'>,
): string {
  if (node.defaultTrack === 'ui_review_card' && node.webPaths.length > 0) {
    return 'web-visible-ui-ux';
  }
  if (node.domainKey === 'harnesses-models-quotas' || node.domainKey === 'hosts-pty-security') {
    return node.hostPaths.length > 0 ? 'host-adapters-safety' : 'cloud-reliability';
  }
  if (node.domainKey === 'evolution-governance') {
    return 'tests-and-memory-hygiene';
  }
  if (node.domainKey === 'orchestration-workflows-git') {
    return 'detail-and-boundary-completeness';
  }
  if (node.webPaths.length > 0) {
    return 'web-pwa-ux';
  }
  return 'cloud-reliability';
}
