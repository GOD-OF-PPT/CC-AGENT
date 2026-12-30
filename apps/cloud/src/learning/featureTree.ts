import crypto from 'node:crypto';
import type {
  OptimizationAgentRole,
  ProjectFeatureNodeRow,
} from '../db/schema.js';
import { neutralizeEmbeddedSlashCommands } from './persona.js';

export type MicroSpecSurfaceKind = 'fullstack_ui' | 'backend_state' | 'host_runtime';

export interface MicroSpecSevenStateMatrix {
  empty: string;
  loading: string;
  ready: string;
  streaming: string;
  offlineQueued: string;
  errorRecoverable: string;
  guardedDisabled: string;
}

export interface FeatureMicroSpecCard {
  cardId: string;
  batchId: string;
  sliceNodeKey: string;
  title: string;
  surfaceKind: MicroSpecSurfaceKind;
  scenarios: string[];
  nonGoals: string[];
  thresholdsAndErrors: string[];
  sevenStateMatrix: MicroSpecSevenStateMatrix;
  zeroStubControls: string[];
  siblingInvariants: string[];
  tier1VerifyCommands: string[];
  source: 'builtin' | 'ai_synthesized';
  verifiedAt?: string | null;
  lastVerifiedRunId?: string | null;
  updatedAt?: string | null;
}

export interface SiblingMicroSpecSummary {
  cardId: string;
  sliceNodeKey: string;
  title: string;
  nonGoals: string[];
  keyInvariant: string;
  webPaths?: string[];
  cloudPaths?: string[];
  hostPaths?: string[];
}

const FORBIDDEN_PER_SLICE_E2E_RE =
  /\b(?:playwright\s+test|npx\s+playwright|pnpm\s+(?:exec\s+)?playwright|cypress\s+run|pnpm\s+(?:run\s+)?e2e(?::|\b)|webdriver|puppeteer)\b/i;

export function isForbiddenPerSliceSlowE2eCommand(cmd: string): boolean {
  return FORBIDDEN_PER_SLICE_E2E_RE.test(cmd.trim());
}

function cleanMicroSpecList(raw: unknown, maxCount: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = neutralizeEmbeddedSlashCommands(item.trim()).slice(0, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function sanitizeFeatureMicroSpecCard(
  raw: unknown,
  fallback: {
    cardId: string;
    batchId: string;
    sliceNodeKey: string;
    title: string;
    surfaceKind: MicroSpecSurfaceKind;
    defaultTier1Commands?: string[];
    source?: 'builtin' | 'ai_synthesized';
  },
): FeatureMicroSpecCard {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawSurface = String(rec.surfaceKind ?? fallback.surfaceKind).trim();
  const surfaceKind: MicroSpecSurfaceKind =
    rawSurface === 'fullstack_ui' || rawSurface === 'backend_state' || rawSurface === 'host_runtime'
      ? rawSurface
      : fallback.surfaceKind;
  const rawMatrix =
    rec.sevenStateMatrix && typeof rec.sevenStateMatrix === 'object'
      ? (rec.sevenStateMatrix as Record<string, unknown>)
      : {};
  const defaultMatrix: MicroSpecSevenStateMatrix =
    surfaceKind === 'fullstack_ui'
      ? {
          empty: '空数据态清晰展示引导或零残留占位，不渲染幽灵控件',
          loading: '0-150ms 静默锁防闪烁，>150ms 展示内联加载态并禁用重复提交',
          ready: '桌面与 320px/375px 移动端主 CTA 完整可达，6 套主题语义色对比度达标',
          streaming: '流式增量更新保序且不打断用户输入/滚动位置',
          offlineQueued: '断连或离线时明确标识排队/待重连态，保留草稿零丢失',
          errorRecoverable: '失败回滚乐观态并保留草稿，提供错误原因与一键原位重试',
          guardedDisabled: '遵循 IME 229、Esc 捕获栈与权限/配额护栏，绝不误触发',
        }
      : {
          empty: '空集合/缺失记录返回确定性幂等结果，不抛未捕获空指针',
          loading: '初始化/握手阶段加单飞互斥锁防止并发重入',
          ready: '稳态读写遵守协议契约、单调序号与数据净化不变量',
          streaming: '高频并发事件下保持状态单调收敛与内存有界',
          offlineQueued: '宿主机离线/重启对账自动收敛孤儿态，不丢任务不死锁',
          errorRecoverable: '可重试 5xx/429/超时失败安全回滚并记录结构化诊断证据',
          guardedDisabled: '越权路径/敏感文件/危险指令硬拦截并拒绝执行',
        };
  const pickState = (key: keyof MicroSpecSevenStateMatrix): string => {
    const val = typeof rawMatrix[key] === 'string' ? rawMatrix[key].trim() : '';
    return val ? neutralizeEmbeddedSlashCommands(val).slice(0, 220) : defaultMatrix[key];
  };

  const rawCmds = cleanMicroSpecList(rec.tier1VerifyCommands, 6, 220).filter(
    (c) => !isForbiddenPerSliceSlowE2eCommand(c),
  );
  const fallbackCmds = (fallback.defaultTier1Commands ?? []).filter(
    (c) => c.trim() && !isForbiddenPerSliceSlowE2eCommand(c),
  );

  const cardId =
    typeof rec.cardId === 'string' && rec.cardId.trim()
      ? neutralizeEmbeddedSlashCommands(rec.cardId.trim()).slice(0, 32)
      : fallback.cardId;
  const title =
    typeof rec.title === 'string' && rec.title.trim()
      ? neutralizeEmbeddedSlashCommands(rec.title.trim()).slice(0, 140)
      : neutralizeEmbeddedSlashCommands(fallback.title).slice(0, 140);

  return {
    cardId,
    batchId:
      typeof rec.batchId === 'string' && rec.batchId.trim()
        ? rec.batchId.trim().slice(0, 120)
        : fallback.batchId,
    sliceNodeKey:
      typeof rec.sliceNodeKey === 'string' && rec.sliceNodeKey.trim()
        ? rec.sliceNodeKey.trim().slice(0, 160)
        : fallback.sliceNodeKey,
    title,
    surfaceKind,
    scenarios: cleanMicroSpecList(rec.scenarios, 6, 220),
    nonGoals: cleanMicroSpecList(rec.nonGoals, 6, 220),
    thresholdsAndErrors: cleanMicroSpecList(rec.thresholdsAndErrors, 6, 240),
    sevenStateMatrix: {
      empty: pickState('empty'),
      loading: pickState('loading'),
      ready: pickState('ready'),
      streaming: pickState('streaming'),
      offlineQueued: pickState('offlineQueued'),
      errorRecoverable: pickState('errorRecoverable'),
      guardedDisabled: pickState('guardedDisabled'),
    },
    zeroStubControls:
      cleanMicroSpecList(rec.zeroStubControls, 6, 220).length > 0
        ? cleanMicroSpecList(rec.zeroStubControls, 6, 220)
        : surfaceKind === 'fullstack_ui'
          ? ['所有可见按钮/弹层须端到端接通真实 API + 乐观锁 + 失败回滚，未闭环入口完全隐藏']
          : ['N/A: 纯后端/宿主机运行时链路，无前端 DOM 控件'],
    siblingInvariants: cleanMicroSpecList(rec.siblingInvariants, 6, 240),
    tier1VerifyCommands: rawCmds.length > 0 ? rawCmds : fallbackCmds.slice(0, 4),
    source:
      rec.source === 'builtin' || rec.source === 'ai_synthesized'
        ? rec.source
        : (fallback.source ?? 'builtin'),
    verifiedAt: typeof rec.verifiedAt === 'string' ? rec.verifiedAt : null,
    lastVerifiedRunId: typeof rec.lastVerifiedRunId === 'string' ? rec.lastVerifiedRunId : null,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : null,
  };
}

export function parseFeatureMicroSpecCard(raw: unknown): FeatureMicroSpecCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.cardId !== 'string' || !rec.cardId.trim()) return null;
  return sanitizeFeatureMicroSpecCard(rec, {
    cardId: rec.cardId.trim(),
    batchId: typeof rec.batchId === 'string' ? rec.batchId : '',
    sliceNodeKey: typeof rec.sliceNodeKey === 'string' ? rec.sliceNodeKey : '',
    title: typeof rec.title === 'string' ? rec.title : rec.cardId.trim(),
    surfaceKind:
      rec.surfaceKind === 'fullstack_ui' ||
      rec.surfaceKind === 'backend_state' ||
      rec.surfaceKind === 'host_runtime'
        ? rec.surfaceKind
        : 'backend_state',
    source: rec.source === 'ai_synthesized' ? 'ai_synthesized' : 'builtin',
  });
}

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
  parentNodeKey?: string | null;
  depth?: 2 | 3;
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
  microSpec?: FeatureMicroSpecCard | null;
}

export function isNonFrontendFeatureSlice(
  node?: Pick<ProjectFeatureNodeView, 'webPaths' | 'cloudPaths' | 'hostPaths' | 'microSpec'> | null,
  card?: Pick<FeatureMicroSpecCard, 'surfaceKind'> | null,
): boolean {
  const surface = card?.surfaceKind ?? node?.microSpec?.surfaceKind ?? null;
  if (surface === 'backend_state' || surface === 'host_runtime') return true;
  if (!node) return false;
  const hasWeb = Array.isArray(node.webPaths) && node.webPaths.length > 0;
  const hasBackendOrHost =
    (Array.isArray(node.cloudPaths) && node.cloudPaths.length > 0) ||
    (Array.isArray(node.hostPaths) && node.hostPaths.length > 0);
  return !hasWeb && hasBackendOrHost;
}

export interface ProjectFeatureNodeView {
  id: string;
  projectId: string;
  nodeKey: string;
  parentNodeKey?: string | null;
  depth?: 2 | 3;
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
  microSpec?: FeatureMicroSpecCard | null;
  children?: ProjectFeatureNodeView[];
  microSpecBatch?: FeatureMicroSpecCard[];
  totalLeaves?: number;
  coveredLeaves?: number;
  verifiedSpecCount?: number;
  healthStatus: FeatureNodeHealthStatus;
  healthScore: number;
  scanCount: number;
  repairCount: number;
  consecPatchCount: number;
  consecFailCount?: number;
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
  totalModules?: number;
  totalNodes: number;
  coveredNodes: number;
  healthyCooldownNodes: number;
  needsAttentionNodes: number;
  consolidateArchNodes: number;
  runningNodes: number;
  openFindingsCount: number;
  recentErrorSignals: number;
  totalMicroSpecs?: number;
  verifiedMicroSpecs?: number;
  nodes: ProjectFeatureNodeView[];
}

export interface ProjectFeatureTreeSummary {
  sourceKind: 'builtin' | 'synthesized';
  totalDomains: number;
  totalModules?: number;
  totalNodes: number;
  coveredNodes: number;
  unscannedNodes: number;
  healthyCooldownNodes: number;
  needsAttentionNodes: number;
  consolidateArchNodes: number;
  runningNodes: number;
  totalMicroSpecs?: number;
  verifiedMicroSpecs?: number;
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
      'apps/web/src/features/workbench/composer/QueueTray.tsx',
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
    webPaths: ['apps/web/src/lib/roleMeta.ts', 'apps/web/src/features/workflows/WorkflowPage.tsx'],
    cloudPaths: ['apps/cloud/src/mcp/', 'apps/cloud/src/teams/', 'apps/cloud/src/supervisor/'],
    hostPaths: ['host/internal/bridge/', 'host/internal/rpc/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/subtask-live-delivery.test.ts test/mcp-cross-subscription-dispatch.test.ts test/mcp-host-boundary.test.ts',
    ],
    userScenarios: [
      '子任务完成事件经 [SUBTASK_EVENT] 实时 steer 父会话且不污染人类纠偏挖掘',
      'MCP 派发遵守宿主机与目录边界，多跳权限审批能正常透传',
      '5 角色团队模板与跨会话交接验收契约清晰闭环并直达审批',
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

interface BuiltinL3SliceInput {
  parentNodeKey: string;
  nodeOrder: number;
  slug: string;
  cardId: string;
  title: string;
  description: string;
  defaultTrack?: FeatureNodeTrack;
  surfaceKind: MicroSpecSurfaceKind;
  webPaths?: string[];
  cloudPaths?: string[];
  hostPaths?: string[];
  testSuites: string[];
  scenarios: string[];
  nonGoals: string[];
  thresholdsAndErrors: string[];
  sevenStateOverrides?: Partial<MicroSpecSevenStateMatrix>;
  zeroStubControls?: string[];
  keyInvariant: string;
}

const CC_AGENT_L2_BY_KEY = new Map(
  CC_AGENT_BUILTIN_FEATURE_TREE.map((def) => [def.nodeKey, def] as const),
);

function buildBuiltinL3Slices(specs: ReadonlyArray<BuiltinL3SliceInput>): FeatureNodeDefinition[] {
  const byParent = new Map<string, BuiltinL3SliceInput[]>();
  for (const sp of specs) {
    const arr = byParent.get(sp.parentNodeKey) ?? [];
    arr.push(sp);
    byParent.set(sp.parentNodeKey, arr);
  }
  const out: FeatureNodeDefinition[] = [];
  for (const sp of specs) {
    const parent = CC_AGENT_L2_BY_KEY.get(sp.parentNodeKey);
    if (!parent) {
      throw new Error(`Unknown parent L2 nodeKey in L3 slice definition: ${sp.parentNodeKey}`);
    }
    const nodeKey = `${sp.parentNodeKey}.${sp.slug}`;
    const siblings = (byParent.get(sp.parentNodeKey) ?? []).filter((other) => other.slug !== sp.slug);
    const siblingInvariants = siblings.map((s) => `${s.cardId} (${s.title}): ${s.keyInvariant}`);
    const microSpec = sanitizeFeatureMicroSpecCard(
      {
        cardId: sp.cardId,
        batchId: sp.parentNodeKey,
        sliceNodeKey: nodeKey,
        title: sp.title,
        surfaceKind: sp.surfaceKind,
        scenarios: sp.scenarios,
        nonGoals: sp.nonGoals,
        thresholdsAndErrors: sp.thresholdsAndErrors,
        sevenStateMatrix: sp.sevenStateOverrides ?? {},
        zeroStubControls: sp.zeroStubControls,
        siblingInvariants,
        tier1VerifyCommands: sp.testSuites,
        source: 'builtin',
      },
      {
        cardId: sp.cardId,
        batchId: sp.parentNodeKey,
        sliceNodeKey: nodeKey,
        title: sp.title,
        surfaceKind: sp.surfaceKind,
        defaultTier1Commands: sp.testSuites,
        source: 'builtin',
      },
    );

    const l3WebPaths = sp.webPaths ?? [];
    const l3CloudPaths = sp.cloudPaths ?? [];
    const l3HostPaths = sp.hostPaths ?? [];
    const isNonUiSlice = isNonFrontendFeatureSlice(
      {
        webPaths: l3WebPaths,
        cloudPaths: l3CloudPaths,
        hostPaths: l3HostPaths,
        microSpec,
      },
      microSpec,
    );

    out.push({
      nodeKey,
      parentNodeKey: sp.parentNodeKey,
      depth: 3,
      domainKey: parent.domainKey,
      domainTitle: parent.domainTitle,
      domainOrder: parent.domainOrder,
      nodeOrder: sp.nodeOrder,
      title: sp.title,
      description: sp.description,
      sourceKind: 'builtin',
      defaultTrack: sp.defaultTrack ?? (isNonUiSlice ? 'auto_fix' : parent.defaultTrack),
      webPaths: l3WebPaths,
      cloudPaths: l3CloudPaths,
      hostPaths: l3HostPaths,
      testSuites: sp.testSuites,
      userScenarios: sp.scenarios,
      microSpec,
    });
  }
  return out;
}

/**
 * Built-in CC-AGENT Level-3 Atomic Capability Slices (48 slices across 19 L2 Modules x 6 L1 Domains).
 * Every slice keeps full-stack vertical ownership (Web + Cloud + Host) while scoping each 6-role run
 * to 1-4 production files with an aligned 7-State Zero-Stub Micro-Spec Card (`S-x.y.z`).
 */
export const CC_AGENT_BUILTIN_L3_ATOMIC_SLICES: readonly FeatureNodeDefinition[] = buildBuiltinL3Slices([
  // -------------------- Domain 1: 工作台与高频对话交互 (11 L3) --------------------
  {
    parentNodeKey: 'workspace.sidebar-navigation',
    nodeOrder: 1,
    slug: 'v6-hierarchy-tasks',
    cardId: 'S-1.1.1',
    title: 'V6 三层桌面侧栏、会话置顶归档与滚动角标收敛',
    description: '桌面三层侧栏信息层级、常驻会话防误归档保护、置顶排序与未读/审批角标实时收敛',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/workbench/ThreadSidebar.tsx',
      'apps/web/src/features/workbench/sessionGrouping.ts',
      'apps/web/src/features/tasks/',
    ],
    cloudPaths: ['apps/cloud/src/tasks/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/UxHierarchyPolishV6.test.tsx src/features/workbench/SendAndArchiveRegression.test.tsx',
    ],
    scenarios: [
      '三层侧栏按项目/状态分组展示任务，置顶与归档立即收敛不闪烁',
      '常驻进化会话受护栏保护，绝不被批量归档误清',
    ],
    nonGoals: ['不修改移动端 5 槽底栏 DOM 结构（S-1.1.3）', '不改动多宿主机新建项目表单（S-1.1.2）'],
    thresholdsAndErrors: [
      '归档/置顶请求 >150ms 显示加载态，5xx 回滚原列表位置并提示一键重试',
      '会话列表超 200 条保持滚动流畅，无重复 key 渲染告警',
    ],
    sevenStateOverrides: {
      empty: '无会话时显示新建会话引导卡，不渲染无效批量归档按钮',
      guardedDisabled: '常驻进化任务隐藏/禁用归档入口，给出明确原因提示',
    },
    zeroStubControls: [
      '置顶/归档/新建会话按钮须直连 tasksApi + 乐观收敛 + 失败回滚',
    ],
    keyInvariant: '桌面 V6 三层侧栏分组与常驻会话防归档保护不得被破坏',
  },
  {
    parentNodeKey: 'workspace.sidebar-navigation',
    nodeOrder: 2,
    slug: 'projects-multihost',
    cardId: 'S-1.1.2',
    title: '多宿主机项目新建切换、同名仓库区分与路径隔离',
    description: '跨 MAC/Windows 宿主机新建与切换项目、同名仓库宿主机标签辨识及目录校验',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/projects/'],
    cloudPaths: ['apps/cloud/src/projects/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/projects/AddProjectAndMultiHost.test.tsx',
    ],
    scenarios: [
      '多台宿主机注册同名仓库时清晰展示宿主机标签与规范路径，绝不串台',
      '新建项目支持远程目录校验与离线宿主机明确降级提示',
    ],
    nonGoals: ['不改动任务归档排序逻辑（S-1.1.1）', '不改动移动端底栏（S-1.1.3）'],
    thresholdsAndErrors: [
      '409 重复路径或 400 非法路径保留已填表单并精准定位错误字段',
      '宿主机离线返回 503 时禁用提交并引导先恢复在线',
    ],
    zeroStubControls: ['新建项目/切换项目/删除项目按钮须接通 projectsApi 并具备二次确认或回滚'],
    keyInvariant: '多宿主机同名仓库必须通过 hostId + 规范路径严格区分',
  },
  {
    parentNodeKey: 'workspace.sidebar-navigation',
    nodeOrder: 3,
    slug: 'mobile-dock-drawers',
    cardId: 'S-1.1.3',
    title: '移动端 5 槽底栏不变量与抽屉触控防滚动穿透',
    description: '320px/375px 移动端 .v5-mobile-icon-dock 5 槽红线、侧栏抽屉手势与 backdrop 触控滚动锁定',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/components/layout/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/components/layout/iconFirstUnified.test.tsx src/components/layout/mobileResponsive.test.tsx',
    ],
    scenarios: [
      '320px 与 375px 视口底栏与抽屉均无横向溢出，主 CTA 完整可见且热区 >=44px',
      '打开移动端抽屉时锁定背景滚动，同步 ref 追踪滑动不漂移',
    ],
    nonGoals: ['不新增第 6 个底栏图标（次级页面放现有工作区标签内）', '不改桌面项目表单（S-1.1.2）'],
    thresholdsAndErrors: [
      '.v5-mobile-icon-dock 直接子节点数严格等于 5',
      'iOS Safari 触摸双击不误触发悬停菜单（严格使用 @media (hover: hover)）',
    ],
    zeroStubControls: ['5 个底栏图标与抽屉关闭手势全部映射到真实视图切换，无装饰假入口'],
    keyInvariant: '.v5-mobile-icon-dock 严格保持 5 个直接子节点且 320px/375px 无横向溢出',
  },
  {
    parentNodeKey: 'workspace.composer-queue-drafts',
    nodeOrder: 1,
    slug: 'ime-draft-stash',
    cardId: 'S-1.2.1',
    title: '输入框 IME 229 保护、零丢失草稿与 Stash 暂存互换',
    description: '中文/CJK IME 组合键防误发、按会话隔离的零丢失本地草稿持久化及 Stash 一键互换',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/workbench/Composer.tsx',
      'apps/web/src/features/workbench/composer/composerDraftStore.ts',
      'apps/web/src/features/workbench/composer/stashStore.ts',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/Composer.test.ts src/features/workbench/composer/stashStore.test.ts',
    ],
    scenarios: [
      'IME 输入法选词按 Enter（isComposing || keyCode===229）绝不误发送',
      '切会话/刷新/发送失败均保留原稿，Stash 与当前草稿双向无损互换',
    ],
    nonGoals: ['不改动 @/$/! 弹层搜索逻辑（S-1.2.2）', '不改动 QueueTray 排队轮询（S-1.2.3）'],
    thresholdsAndErrors: [
      'localStorage 满配额或序列化异常静默降级内存草稿，不阻塞输入与发送',
      '发送 RPC 失败必须原样恢复输入框文本与附件',
    ],
    sevenStateOverrides: {
      guardedDisabled: 'IME 组合态（isComposing || keyCode===229）屏蔽 Enter 提交与 Esc 清空',
    },
    zeroStubControls: ['发送/Stash 暂存/恢复草稿按钮均具备真实状态互换与失败保稿'],
    keyInvariant: 'IME 229 防误发与切会话/发送失败零丢稿不变量不可退化',
  },
  {
    parentNodeKey: 'workspace.composer-queue-drafts',
    nodeOrder: 2,
    slug: 'triggers-popovers',
    cardId: 'S-1.2.2',
    title: 'CJK/标点 @/$/! 触发弹层、窄屏钳制与 Esc 隔离',
    description: '中英文标点后无缝唤起 @文件/$技能/!命令弹层、320px/375px 视口边界钳制与子级 Esc 捕获',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/workbench/composer/composerTriggers.ts',
      'apps/web/src/features/workbench/composer/BaseBranchPicker.tsx',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/composer/composerTriggers.test.ts src/features/workbench/MobileLayoutAndComposerPopups.test.tsx',
    ],
    scenarios: [
      '中文全角标点或汉字后输入 @ / $ / ! / ！ 准确匹配触发器并支持键盘上下选中',
      '按 Esc 仅关闭当前弹层并归还光标到输入框，不穿透关闭父弹窗',
    ],
    nonGoals: ['不改动草稿 Stash 持久化（S-1.2.1）', '不改动 QueueTray 修订号协议（S-1.2.3）'],
    thresholdsAndErrors: [
      '弹层宽度严格钳制在视口内（320px 下左右留距 >=8px）',
      '远端文件/技能目录拉取失败展示内联降级提示而非永久骨架屏',
    ],
    zeroStubControls: ['触发候选点击/Enter 插入与 BaseBranchPicker 选择须写回真实输入/分支状态'],
    keyInvariant: 'CJK 标点触发匹配与弹层 Esc 隔离不得穿透影响父级弹窗',
  },
  {
    parentNodeKey: 'workspace.composer-queue-drafts',
    nodeOrder: 3,
    slug: 'queue-tray-sync',
    cardId: 'S-1.2.3',
    title: 'QueueTray 单调修订守卫、拉回编辑与移动端折叠条',
    description: '排队消息托盘单调 revision 防回退、拉回输入框重编、移动端折叠条与零轮询风暴',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/workbench/composer/QueueTray.tsx'],
    cloudPaths: ['apps/cloud/src/sessions/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/QueueTrayStability.test.tsx',
    ],
    scenarios: [
      'AI 流式运行中连续追加排队消息，单调 revision 防止旧快照覆盖新队列',
      '点击拉回编辑将排队文本无损退回 Composer 草稿，移动端默认紧凑折叠条',
    ],
    nonGoals: ['不修改输入框 IME/Stash 核心存储（S-1.2.1）', '不改动触发器正则（S-1.2.2）'],
    thresholdsAndErrors: [
      'WSS 重连后按单调 revision 合并队列，严禁高频定时轮询风暴',
      '拉回编辑遇网络失败恢复原排队项并给出可重试提示',
    ],
    zeroStubControls: ['上移/删除/立即拉回输入框/移动端展开折叠均接通真实队列状态与回滚'],
    keyInvariant: 'QueueTray 必须维持单调修订号与无轮询风暴不变量',
  },
  {
    parentNodeKey: 'workspace.streaming-timeline-cards',
    nodeOrder: 1,
    slug: 'seq-pagination-workspan',
    cardId: 'S-1.3.1',
    title: '流式 seq 排序、有界尾部分页零跳动与 WorkSpan 折叠边界',
    description: '对话时间线严格按 seq 排序、长历史有界尾部加载防跳动，以及已决交互卡免被 WorkSpan 折叠吞没',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/workbench/ConversationTimeline.tsx',
      'apps/web/src/features/workbench/timeline/timelineModel.ts',
      'apps/web/src/features/workbench/timeline/useTimelineFollow.ts',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/ConversationTimeline.test.ts src/features/workbench/timeline/historyPagination.test.tsx src/features/workbench/WorkSpanRollup.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/history-pagination.test.ts',
    ],
    scenarios: [
      '长会话初始加载仅取有界尾部窗口，上拉加载更早消息保持滚动锚点零跳动',
      '流式工具调用折叠进 WorkSpan，而已决审批/问答回执在默认视图保持独立外露不丢失',
    ],
    nonGoals: ['不改动云端 ApprovalService RPC 回滚逻辑（S-1.3.2）', '不改动问答多选表单草稿逻辑（S-1.3.3）'],
    thresholdsAndErrors: [
      '分页请求失败保留已加载消息并展示内联重试条，不清空时间线',
      'seq 乱序/重复到达必须幂等去重排序',
    ],
    zeroStubControls: ['加载更早消息/回到底部/展开折叠 WorkSpan 均绑定真实滚动与状态'],
    keyInvariant: '默认折叠视图严禁将已决审批卡与问答卡吸收入 WorkSpan 导致回执消失',
  },
  {
    parentNodeKey: 'workspace.streaming-timeline-cards',
    nodeOrder: 2,
    slug: 'approval-rpc-receipts',
    cardId: 'S-1.3.2',
    title: 'ApprovalCard 宿主机 RPC 确认落库、断连回滚与四层诚实回执',
    description: '云端单飞认领等待宿主机 session.approve 确认后再推终态，5xx 回滚重试、409 收敛与四层诚实回执',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/approvals/ApprovalSheet.tsx',
      'apps/web/src/features/workbench/timeline/StructuredCards.tsx',
    ],
    cloudPaths: ['apps/cloud/src/approvals/routes.ts', 'apps/cloud/src/sessions/service.ts'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/InteractionBoundaries.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/host-offline-liveness.test.ts',
    ],
    scenarios: [
      '批准/拒绝等待宿主机 RPC 确认成功后再标记终态，绝不静默吞错发虚假已批准回执',
      '宿主机离线超时、重启对账或任务中断时统一收敛 waiting_approval 与非 mcp_ 悬挂审批单',
    ],
    nonGoals: ['不修改时间线分页窗口与 WorkSpan 折叠规则（S-1.3.1）', '不改动多选问答草稿脱敏组件（S-1.3.3）'],
    thresholdsAndErrors: [
      'RPC 超时/宿主机离线返回 502/503/504 并原子回滚 pending，前端保留备注草稿原位重试',
      '会话已结束/远端已决返回 409 并引导刷新收敛为已失效/远端已处理回执',
    ],
    sevenStateOverrides: {
      errorRecoverable: '502/503/504 回滚 pending 保留备注一键重试；409 诚实收敛为已失效/远端已处理',
      guardedDisabled: '提交忙碌中锁定 Esc 与重复点击，保护 mcp_ 审批与 willRetry 恢复窗口',
    },
    zeroStubControls: ['批准/拒绝/附说明驳回/刷新收敛按钮均接通真实审批接口与诚实四层回执'],
    keyInvariant: 'ApprovalService.decide 严禁在宿主机 RPC 确认前提前落库终态或吞错',
  },
  {
    parentNodeKey: 'workspace.streaming-timeline-cards',
    nodeOrder: 3,
    slug: 'question-tray-redaction',
    cardId: 'S-1.3.3',
    title: 'QuestionCard / DockedQuestionTray 多选问答、草稿保留与敏感脱敏',
    description: '交互式问答卡片与底部停靠问答托盘的多选项/自由文本提交、失败草稿保留及敏感字段 •••••• 脱敏',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/workbench/composer/DockedQuestionTray.tsx',
      'apps/web/src/features/workbench/timeline/StructuredCards.tsx',
    ],
    cloudPaths: ['apps/cloud/src/approvals/routes.ts'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/composer/DockedQuestionTray.test.tsx src/features/workbench/InteractionBoundaries.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/codex-interactive-questions.test.ts',
    ],
    scenarios: [
      '单选/多选/自由文本问答在提交失败时保留全部已选答案与输入草稿',
      '标记 sensitive/password/secret 的问答回执在时间线与日志端到端脱敏为 ••••••',
    ],
    nonGoals: ['不改动时间线分页算法（S-1.3.1）', '不改动宿主机离线宽限期状态机（S-1.3.2）'],
    thresholdsAndErrors: [
      '空回答校验不依赖浏览器原生气泡（noValidate + 中文内联提示）',
      '敏感答案绝不明文写入回执 DOM 或摘要文本',
    ],
    zeroStubControls: ['选项勾选/自定义输入/提交回答/跳过按钮均映射真实问答 RPC 与失败保稿'],
    keyInvariant: '敏感问答回执端到端脱敏且失败绝不清空用户输入草稿',
  },
  {
    parentNodeKey: 'workspace.diff-artifacts-handoff',
    nodeOrder: 1,
    slug: 'diff-review-inspector',
    cardId: 'S-1.4.1',
    title: 'DiffReviewView 批注草稿保护与 RightInspectorDock 产物预览',
    description: 'Diff 审查页加载失败诚实态、切文件/返回时未存批注草稿保护及右侧检查器多格式产物预览',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/review/DiffReviewView.tsx',
      'apps/web/src/features/artifacts/',
      'apps/web/src/features/workbench/RightInspectorDock.tsx',
    ],
    hostPaths: ['host/internal/gitops/diff.go'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/review/DiffReviewView.test.tsx src/features/workbench/RightInspectorDockPreview.test.tsx',
    ],
    scenarios: [
      'Diff 加载失败明确展示错误态与重试按钮，绝不误显“无变更空态”',
      '存在未保存批注草稿时切文件或返回工作台弹出确认守卫防丢失',
    ],
    nonGoals: ['不改动 Portable Handoff 上下文裁剪算法（S-1.4.2）'],
    thresholdsAndErrors: [
      '超大 Diff 按文件截断预览（单文件 <=3600 字符），320px/375px 下不横向撑爆布局',
      '产物预览加载超时展示降级纯文本/重试按钮',
    ],
    zeroStubControls: ['批注保存/采纳产物/基于产物实施/刷新 Diff 按钮均接通真实 API 与回滚'],
    keyInvariant: 'Diff 加载异常严禁伪装成空变更态，未存批注切页必受草稿守卫保护',
  },
  {
    parentNodeKey: 'workspace.diff-artifacts-handoff',
    nodeOrder: 2,
    slug: 'portable-handoff-context',
    cardId: 'S-1.4.2',
    title: '16k Portable Handoff 动态预算交接与 .agents/task/ 隔离',
    description: '跨执行器切换与长会话轮转时 16k Token 动态 Portable Handoff 保真交接及临时草稿 git 排除隔离',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/context/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/unified-switch-handoff.test.ts test/goal-and-authoritative-handoff.test.ts',
    ],
    scenarios: [
      '显式 /handoff 原文保留，自动切换按 16k token 动态预算浓缩目标/决策/未决项',
      '.agents/task/ 临时交接产物保持 git-excluded，绝不污染工作区脏文件检测',
    ],
    nonGoals: ['不改动 DiffReviewView 前端批注界面（S-1.4.1）'],
    thresholdsAndErrors: [
      'Portable Handoff 预算硬上限 16,000 tokens，超限优雅裁剪历史而非截断当前任务目标',
      '嵌入历史对话中的斜杠指令必须中和为全角 ／handoff 防止注入',
    ],
    keyInvariant: '保留 16k 动态 Portable Handoff 预算与 .agents/task/ git 排除边界',
  },

  // -------------------- Domain 2: 多订阅执行器、模型目录与配额切换 (10 L3) --------------------
  {
    parentNodeKey: 'harnesses.codex-claude-adapters',
    nodeOrder: 1,
    slug: 'codex-lock-bloat',
    cardId: 'S-2.1.1',
    title: 'Codex Writer 锁释放、自定义渠道 370k 防膨胀与 Windows ConPTY',
    description: 'Codex 适配器进程收尾及时释放 writer lock、自定义代理渠道上下文防 370k 膨胀与 Windows .cmd/ConPTY 清理',
    surfaceKind: 'host_runtime',
    cloudPaths: ['apps/cloud/src/sessions/'],
    hostPaths: ['host/internal/adapters/codex/'],
    testSuites: [
      'go -C host test ./internal/adapters/codex/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/codex-session-lock-release.test.ts',
    ],
    scenarios: [
      'Codex 会话结算或中断时确定性释放 writer lock，后续续接不报锁冲突',
      '自定义渠道请求正确剥离冗余系统指令防 370k token 膨胀',
    ],
    nonGoals: ['不改动 Claude CLI 事件解析（S-2.1.2）', '不改动外部转录扫描器（S-2.1.3）'],
    thresholdsAndErrors: [
      '锁释放超时 <=5s 强制回收句柄，Windows ConPTY 退出不留僵尸子进程',
      '严禁在自定义渠道透传中丢失用户显式指定的 model/effort',
    ],
    keyInvariant: 'Codex 自定义渠道 370k 防膨胀与会话结束确定性释放 writer lock',
  },
  {
    parentNodeKey: 'harnesses.codex-claude-adapters',
    nodeOrder: 2,
    slug: 'claude-stream-lifecycle',
    cardId: 'S-2.1.2',
    title: 'Claude CLI 流式事件解析、思考档位映射与中断清理',
    description: 'Claude CLI JSON 流式输出解析、工具权限交互回传、思考档位对齐与取消/退出清理',
    surfaceKind: 'host_runtime',
    hostPaths: ['host/internal/adapters/claude/'],
    testSuites: ['go -C host test ./internal/adapters/claude/...'],
    scenarios: [
      'Claude CLI 思考块、工具调用与最终回答按 seq 准确解析，detectedEffort 保真上报',
      '取消或超时退出时优雅终止子进程并收敛会话态',
    ],
    nonGoals: ['不改动 Codex writer lock 逻辑（S-2.1.1）', '不改动外部会话发现（S-2.1.3）'],
    thresholdsAndErrors: [
      '非法/截断 JSON 行隔离跳过不崩溃解析循环',
      '不匹配的思考档位经 clampEffortForModel 收敛不报错退出',
    ],
    keyInvariant: 'Claude 流式解析保真 detectedEffort 且非法行不崩溃主进程',
  },
  {
    parentNodeKey: 'harnesses.codex-claude-adapters',
    nodeOrder: 3,
    slug: 'external-scanner-resume',
    cardId: 'S-2.1.3',
    title: '外部本机会话扫描去重、幽灵转录过滤与无损续接',
    description: '扫描本机 Codex/Claude 外部会话、过滤空/幽灵转录、防止 external_resumed 重复记账与 TPS 污染',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/external/'],
    hostPaths: ['host/internal/scanner/'],
    testSuites: [
      'go -C host test ./internal/scanner/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/external-diverged-session.test.ts',
    ],
    scenarios: [
      '本机外部会话增量发现并过滤 0 消息幽灵转录，不产生重复任务卡片',
      '接管外部会话时保留历史上下文，external_resumed 去重不污染 TPS 与账本',
    ],
    nonGoals: ['不改动 Codex writer lock（S-2.1.1）', '不改动 Claude 适配器子进程（S-2.1.2）'],
    thresholdsAndErrors: [
      '分叉外部会话通过唯一外部 ID + 内容哈希幂等合并',
      '超大转录文件尾部有界读取防宿主机 OOM',
    ],
    keyInvariant: '幽灵转录过滤与 external_resumed 去重/TPS 纯净度不可破坏',
  },
  {
    parentNodeKey: 'harnesses.acp-droid-dsh',
    nodeOrder: 1,
    slug: 'acp-antigravity-watchdog',
    cardId: 'S-2.2.1',
    title: 'Antigravity ACP 档位后缀对齐、-32602 兜底与 90s 空闲释放唤醒',
    description: 'ACP session/set_model 思考后缀标准化、-32602 同模型降级兜底、活动看门狗与 90s 空闲释放后无损唤醒',
    surfaceKind: 'host_runtime',
    cloudPaths: ['apps/cloud/src/models/'],
    hostPaths: ['host/internal/adapters/acp/', 'host/internal/adapters/antigravity/'],
    testSuites: [
      'go -C host test ./internal/adapters/acp/... ./internal/adapters/antigravity/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/acp-autonomous-turn.test.ts',
    ],
    scenarios: [
      'ACP set_model 自动规范化思考档位后缀，遇 -32602 优雅回退基础模型 ID 不中断会话',
      '90s 空闲进入 released 后再次发消息通过 stateless resume 无损续接，看门狗不误杀活跃流',
    ],
    nonGoals: ['不改动 Factory Droid / DSH 适配器（S-2.2.2）'],
    thresholdsAndErrors: [
      '空转看门狗仅在真实静默超窗触发，收到工具/思考事件立即续期',
      '严禁将非本模型降级为其他厂商模型',
    ],
    keyInvariant: 'ACP -32602 同模型后缀兜底与 90s released 后无损唤醒必须稳定',
  },
  {
    parentNodeKey: 'harnesses.acp-droid-dsh',
    nodeOrder: 2,
    slug: 'droid-dsh-multiaccount',
    cardId: 'S-2.2.2',
    title: 'Factory Droid 最新二进制/多账号与 DSH 外部会话适配',
    description: 'Droid 多账号凭据切换、优先解析最新版本二进制以及 DSH 适配器与外部会话发现兼容',
    surfaceKind: 'host_runtime',
    hostPaths: ['host/internal/adapters/droid/', 'host/internal/adapters/dsh/'],
    testSuites: [
      'go -C host test ./internal/adapters/droid/... ./internal/adapters/dsh/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/factory-droid-multi-account.test.ts test/dsh-external-discovery.test.ts',
    ],
    scenarios: [
      '同机多 Droid 账号按配置隔离运行且自动选用最新已安装二进制',
      'DSH 会话发现、模型枚举与续接遵循统一事件协议',
    ],
    nonGoals: ['不改动 Antigravity ACP 协议握手（S-2.2.1）'],
    thresholdsAndErrors: [
      '未安装 CLI 时返回明确诊断错误而非空指针崩溃',
      '多账号凭证严格驻留宿主机，绝不上报明文到 Cloud',
    ],
    keyInvariant: 'Droid 多账号/最新二进制选择与 DSH 外部发现严格遵守凭证驻留边界',
  },
  {
    parentNodeKey: 'harnesses.catalog-channels-picker',
    nodeOrder: 1,
    slug: 'host-catalog-channels',
    cardId: 'S-2.3.1',
    title: '全宿主机原生目录探测、代理渠道加密探活与 Free 额度防覆盖',
    description: '全宿主机原生订阅模型目录完整枚举、共享自定义代理渠道加密配置探活与原生 Free 额度防覆盖护栏',
    surfaceKind: 'backend_state',
    webPaths: ['apps/web/src/features/channels/'],
    cloudPaths: ['apps/cloud/src/channels/', 'apps/cloud/src/models/'],
    hostPaths: ['host/internal/channels/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/model-channels.test.ts test/models-and-transcript.test.ts',
      'pnpm --filter @cc-agent/web exec vitest run src/features/channels/modelChannels.test.tsx',
    ],
    scenarios: [
      'Windows/macOS 所有在线宿主机原生订阅与 Droid/自定义模型全量聚合无遗漏',
      '自定义代理渠道 API Key 加密存储，响应脱敏掩码展示且绝不覆盖原生 Free 配额',
    ],
    nonGoals: ['不改动工作台 ModelPicker 一步切备交互（S-2.3.2）'],
    thresholdsAndErrors: [
      '渠道探活超时 <=10s 返回明确 lastProbeError，不阻塞其他宿主机目录刷新',
      '自定义模型 ID 严格按用户输入保真传递，绝不静默改写',
    ],
    keyInvariant: '自定义代理渠道严禁覆盖原生订阅 Free 额度且 API Key 仅存密文',
  },
  {
    parentNodeKey: 'harnesses.catalog-channels-picker',
    nodeOrder: 2,
    slug: 'model-picker-switch',
    cardId: 'S-2.3.2',
    title: 'ModelPicker 一步备用切换、clampEffortForModel 与自定义模型输入',
    description: '工作台 ModelPicker 按宿主机分组搜索、一步切备用订阅、跨执行器思考档位钳制与自定义模型 ID 输入',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/workbench/composer/ModelPicker.tsx'],
    cloudPaths: ['apps/cloud/src/models/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/composer/ModelPicker.test.tsx',
    ],
    scenarios: [
      '搜索/切换原生或自定义渠道模型一步生效，跨档位阶梯自动经 clampEffortForModel 收敛',
      '支持输入不在默认目录内的新版本模型 ID（如 deepseek-v4.1-flash-*）且不卡死界面',
    ],
    nonGoals: ['不改动代理渠道后端加密与探活逻辑（S-2.3.1）'],
    thresholdsAndErrors: [
      '切换模型不破坏当前输入框草稿，窄屏 320px/375px 下弹层不越界',
      'Esc 仅关闭 ModelPicker 弹层并恢复触发按钮焦点',
    ],
    zeroStubControls: ['搜索过滤/选模型/选档位/自定义模型输入/一键切备用全部直连真实会话配置'],
    keyInvariant: 'ModelPicker 严禁静默替换用户所选模型 ID，切档位须经 clampEffortForModel',
  },
  {
    parentNodeKey: 'harnesses.quota-watchdog-failover',
    nodeOrder: 1,
    slug: 'dual-pool-dashboard',
    cardId: 'S-2.4.1',
    title: '按宿主机双池配额采样隔离与订阅额度看板负余量归零',
    description: '跨宿主机与自定义渠道双池配额严格隔离、订阅额度看板聚合展示与剩余额度下限归零护栏',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/quotas/'],
    cloudPaths: ['apps/cloud/src/quotas/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/quotas/SubscriptionQuotaDashboard.test.tsx src/lib/quotaDisplay.test.ts',
      'pnpm --filter @cc-agent/cloud exec vitest run test/subscription-quota-dashboard.test.ts',
    ],
    scenarios: [
      '宿主机 A 与宿主机 B 的配额采样按 hostId+harness 严格隔离，互不串扰',
      '已用百分比超 100% 时剩余额度安全归零为 0%，绝不出现负数显示',
    ],
    nonGoals: ['不改动 429 自动轮转看门狗定时器（S-2.4.2）', '不改动跨执行器交接账本（S-2.4.3）'],
    thresholdsAndErrors: [
      '刷新配额按钮在部分宿主机离线时诚实回报在线探测数，不阻断其余宿主机展示',
      '所有时间窗口（5h/周额度）倒计时准确且 320px 下卡片不挤爆',
    ],
    zeroStubControls: ['立即刷新额度/删除陈旧快照/编辑等效模型组均接通 quotasApi'],
    keyInvariant: '跨宿主机配额按 hostId 严格隔离且剩余额度永不为负',
  },
  {
    parentNodeKey: 'harnesses.quota-watchdog-failover',
    nodeOrder: 2,
    slug: 'watchdog-429-failover',
    cardId: 'S-2.4.2',
    title: '全局进程级看门狗、有序备选链切备与恢复前实时 429 探活',
    description: '进程/全局级看门狗防多实例漂移、429/100% 耗尽按有序备选链轮转、回切主订阅前先实时探活防抖',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/quotas/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/automation-watchdog.test.ts test/codex-return-resilience.test.ts',
    ],
    scenarios: [
      '主订阅触发 429 或配额耗尽后按配置备选链自动切换，备选全枯竭时按开关启用健康池兜底',
      '冷却到期回切主订阅前执行实时 429 探活，仍限流则顺延冷却绝不反复横跳',
    ],
    nonGoals: ['不改动前端配额看板样式（S-2.4.1）', '不改动停止原因账本写入（S-2.4.3）'],
    thresholdsAndErrors: [
      '看门狗定时器归属进程全局单例，重启后从持久化配置自动重建',
      '禁止跨未显式授权宿主机私自跳转执行',
    ],
    keyInvariant: '恢复主订阅前必须经实时 429 探活确认，看门狗必须为进程级单例',
  },
  {
    parentNodeKey: 'harnesses.quota-watchdog-failover',
    nodeOrder: 3,
    slug: 'ledger-takeover-resume',
    cardId: 'S-2.4.3',
    title: '停止原因证据持久化与账本优先跨执行器无损接管',
    description: '会话异常停止保留结构化 stopCause 证据、恢复时账本优先读取未完成进度实现跨执行器无损接管',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/quotas/', 'apps/cloud/src/sessions/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/cross-harness-boundaries.test.ts',
    ],
    scenarios: [
      '执行器因配额/网络中断时完整落库 stopCause 证据供恢复与审计查阅',
      '跨执行器接管优先依据持久化账本与 Portable Handoff 续接，避免重复从头执行',
    ],
    nonGoals: ['不改动前端配额看板（S-2.4.1）', '不改动定时探活调度（S-2.4.2）'],
    thresholdsAndErrors: [
      '恢复前校验目标任务未被手动取消，防止已取消任务死灰复燃',
      '接管切换自动写入 executor_switches 审计轨迹',
    ],
    keyInvariant: '跨执行器接管必须账本优先并保留结构化 stopCause 证据',
  },

  // -------------------- Domain 3: 多角色编排、目标模式与 Git Worktree 沙箱 (8 L3) --------------------
  {
    parentNodeKey: 'orchestration.mcp-subtasks-team',
    nodeOrder: 1,
    slug: 'mcp-dispatch-boundary',
    cardId: 'S-3.1.1',
    title: 'cc_agent MCP list_agents 先行、跨订阅派发与宿主机边界校验',
    description: 'MCP list_agents 实时枚举在线宿主机/渠道模型、dispatch_subtask 严格校验宿主机与目录边界',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/mcp/'],
    hostPaths: ['host/internal/bridge/', 'host/internal/rpc/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/mcp-cross-subscription-dispatch.test.ts test/mcp-host-boundary.test.ts',
    ],
    scenarios: [
      '跨订阅派发前经 list_agents 发现真实可用宿主与模型，拒绝臆造不存在模型 ID',
      '严格校验宿主机在线与项目目录边界，越权路径与离线宿主机返回清晰错误',
    ],
    nonGoals: ['不改动子任务 steer 唤醒推送（S-3.1.2）', '不改动前端团队角色模板 UI（S-3.1.3）'],
    thresholdsAndErrors: [
      '跨机派发保留源项目 canonical 约束，不泄漏凭证',
      '单次 MCP 调用超时清晰返回结构化 error JSON',
    ],
    keyInvariant: 'MCP 跨订阅派发坚持 list_agents 先行与严格宿主机/目录边界',
  },
  {
    parentNodeKey: 'orchestration.mcp-subtasks-team',
    nodeOrder: 2,
    slug: 'subtask-steer-relay',
    cardId: 'S-3.1.2',
    title: '[SUBTASK_EVENT] 实时 steer 唤醒、多跳审批透传与噪声隔离',
    description: '子任务结算通过 [SUBTASK_EVENT] 实时 steer 唤醒父会话、多跳权限审批透明冒泡且与人类纠偏信号隔离',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/mcp/', 'apps/cloud/src/supervisor/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/subtask-live-delivery.test.ts',
    ],
    scenarios: [
      '子任务完成/失败时实时向活跃父会话投递 [SUBTASK_EVENT] steer，父会话空闲时安全唤醒',
      '子任务触发的审批/提问经多跳中继透传至父会话审批中心',
    ],
    nonGoals: ['不改动 MCP 工具注册目录（S-3.1.1）', '不改动团队模板 CRUD（S-3.1.3）'],
    thresholdsAndErrors: [
      '所有 [SUBTASK_EVENT] 文本必须被 isSystemWakeupOrProbeNoise 拦截，绝不污染人类学习信号',
      '父会话离线/已归档时优雅降级记录，不抛未捕获异常',
    ],
    keyInvariant: '[SUBTASK_EVENT] 实时 steer 投递与系统唤醒噪声隔离不可破坏',
  },
  {
    parentNodeKey: 'orchestration.mcp-subtasks-team',
    nodeOrder: 3,
    slug: 'team-board-contracts',
    cardId: 'S-3.1.3',
    title: '团队角色模板、交接验收契约与多角色协作同步',
    description: '5 角色团队模板编排（WorkflowPage/roleMeta）与跨会话交接验收契约（taskHandoffContracts）闭环',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/lib/roleMeta.ts', 'apps/web/src/features/workflows/WorkflowPage.tsx'],
    cloudPaths: ['apps/cloud/src/teams/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/cross-session-acceptance.test.ts',
    ],
    scenarios: [
      '团队角色模板可创建/编辑/应用，交接验收契约按最大轮次闭环流转',
      '5 角色团队模板在桌面与移动端工作流视图中可顺畅创建、编辑与启动',
    ],
    nonGoals: ['不改动底层 MCP RPC 通道（S-3.1.1）', '不改动 steer 事件队列（S-3.1.2）'],
    thresholdsAndErrors: [
      '交接契约达 maxRounds 自动升级人工决策（escalated），绝不死循环互踢',
      '模板删除/编辑失败回滚 UI 状态并提示错误',
    ],
    zeroStubControls: ['新建/编辑/删除团队模板与启动团队协作按钮全部接通真实 API'],
    keyInvariant: '跨会话交接契约严格受 maxRounds 上限约束并可平滑升级人工',
  },
  {
    parentNodeKey: 'orchestration.goal-plan-workflows',
    nodeOrder: 1,
    slug: 'goal-hud-engine',
    cardId: 'S-3.2.1',
    title: '/goal 契约闭环引擎、配额切换原子落库与 GoalHudPanel',
    description: '/goal 验收准则状态机、先 switchExecutor 再落库防并发竞态以及 GoalHudPanel 进度与恢复操作',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/workbench/composer/GoalHudPanel.tsx'],
    cloudPaths: ['apps/cloud/src/goals/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/composer/GoalHudPanel.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/goal-mode-v2.test.ts',
    ],
    scenarios: [
      'Goal HUD 清晰展示准则完成度、当前轮次、验证结果与暂停/继续/终止控制',
      '轮转切换执行器时先完成 switchExecutor 再落库广播，异常诚实回落 paused_executor_error',
    ],
    nonGoals: ['不改动计划审批面板（S-3.2.2）', '不改动 Workflow Studio 引擎（S-3.2.3）'],
    thresholdsAndErrors: [
      '单轮验证命令失败保留诊断摘要不盲目标记目标达成',
      '上下文接近上限前经 Portable Handoff 自动无损轮转',
    ],
    zeroStubControls: ['GoalHudPanel 暂停/继续/编辑准则/终止目标按钮均直连 goals 接口并带忙碌锁'],
    keyInvariant: 'GoalEngine 切换执行器必须先 switchExecutor 成功再持久化轮转态',
  },
  {
    parentNodeKey: 'orchestration.goal-plan-workflows',
    nodeOrder: 2,
    slug: 'plan-approval-flow',
    cardId: 'S-3.2.2',
    title: '任务计划步骤编辑、审批驳回流转与子任务拆解派发',
    description: 'Plan 模式计划步骤增删改排序、批准派发子任务与带反馈驳回重规划闭环',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/plans/'],
    cloudPaths: ['apps/cloud/src/goals/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/InteractionBoundaries.test.tsx',
    ],
    scenarios: [
      '用户可在线微调计划步骤顺序/描述，点击批准后幂等派发子任务',
      '驳回计划时强制或允许附带反馈意见回传，失败保留用户输入草稿',
    ],
    nonGoals: ['不改动 /goal 循环引擎（S-3.2.1）', '不改动多步工作流引擎（S-3.2.3）'],
    thresholdsAndErrors: [
      '重复点击批准按钮受单飞锁保护，绝不重复派发两份子任务',
      '空步骤列表禁用批准按钮并展示明确提示',
    ],
    zeroStubControls: ['编辑步骤/批准计划/附说明驳回均接通 tasksApi plan 接口并具备失败恢复'],
    keyInvariant: '计划批准单飞幂等且驳回反馈失败不丢草稿',
  },
  {
    parentNodeKey: 'orchestration.goal-plan-workflows',
    nodeOrder: 3,
    slug: 'workflow-studio-recovery',
    cardId: 'S-3.2.3',
    title: 'Workflow Studio noValidate 表单与宿主机重启单飞恢复',
    description: '工作流编排表单 noValidate+step="any" 中文校验、reconcilingRunIds 单飞互斥与宿主机重启状态自愈',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/workflows/'],
    cloudPaths: ['apps/cloud/src/workflows/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workflows/WorkflowPage.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/workflow-studio-boundaries.test.ts',
    ],
    scenarios: [
      'Workflow Studio 表单采用 noValidate + 友好中文校验，循环上限与人工门禁清晰可控',
      '宿主机重启时 reconcilingRunIds + 条件更新 .returning() 原子收敛状态无并发死锁',
    ],
    nonGoals: ['不改动 GoalHudPanel（S-3.2.1）', '不改动任务计划审批（S-3.2.2）'],
    thresholdsAndErrors: [
      '工作流步骤循环严控最大次数，触顶诚实停止不死循环',
      '重启恢复绝不把仍在活跃或已取消的步骤误标卡死',
    ],
    zeroStubControls: ['新建/保存/运行/取消工作流与步骤人工放行按钮均真实闭环'],
    keyInvariant: 'WorkflowEngine 宿主机重启恢复必须保持 reconcilingRunIds 互斥与原子转换',
  },
  {
    parentNodeKey: 'orchestration.worktree-gitops-deploy',
    nodeOrder: 1,
    slug: 'worktree-junction-sync',
    cardId: 'S-3.3.1',
    title: 'Worktree 远端基线五态无损对齐与 Windows NTFS Junction 安全解绑',
    description: '创建隔离 Worktree 前安全 fetch 对齐远端五态（绝不 reset --hard），回收前剥离 Windows NTFS Junction 防删主仓',
    surfaceKind: 'host_runtime',
    cloudPaths: ['apps/cloud/src/tasks/'],
    hostPaths: ['host/internal/gitops/worktree.go'],
    testSuites: ['go -C host test ./internal/gitops/...'],
    scenarios: [
      'syncRemote 五态准确识别 synced/fast_forwarded/branched_from_origin/local_ahead/diverged，主仓有脏改动绝不丢弃',
      'Windows 清理 Worktree 前先解绑 node_modules 等 NTFS Junction，严禁穿透删除主仓依赖',
    ],
    nonGoals: ['不改动 VerifyWorktreeCommand 白名单命令表（S-3.3.2）'],
    thresholdsAndErrors: [
      '无远端或网络断连自动降级 fetch_skipped 离线开跑，不中断任务创建',
      'Junction 解绑失败 Fail-Closed 中止清理，绝不盲目 RemoveAll',
    ],
    keyInvariant: '严禁 reset --hard 破坏用户未提交改动，Windows 回收前必须安全解绑 NTFS Junction',
  },
  {
    parentNodeKey: 'orchestration.worktree-gitops-deploy',
    nodeOrder: 2,
    slug: 'verify-allowlist-merge',
    cardId: 'S-3.3.2',
    title: 'VerifyWorktreeCommand 白名单护栏、安全合并与协议 Schema 一致性',
    description: '沙箱验证命令白名单（防 --output/越权链式注入）、工作树合并冲突安全报错及 protocol.schema.json 同步',
    surfaceKind: 'host_runtime',
    cloudPaths: ['packages/protocol/'],
    hostPaths: ['host/internal/gitops/', 'host/internal/github/'],
    testSuites: [
      'go -C host test ./internal/gitops/...',
      'pnpm --filter @cc-agent/protocol run test',
    ],
    scenarios: [
      '放行标准 pnpm/go/git 只读验证命令，硬拦截 shell 链式注入、--output 写盘与破坏性 git 参数',
      '合并遇冲突诚实返回错误并完整保留沙箱分支与未提交改动',
    ],
    nonGoals: ['不改动 Worktree 创建期远端对齐与 Junction 解绑（S-3.3.1）'],
    thresholdsAndErrors: [
      '单条验证命令超时自动强杀进程树并返回可诊断输出尾部',
      'protocol.schema.json 与生成的 TS/Go 类型始终通过 pnpm protocol:check',
    ],
    keyInvariant: 'VerifyWorktreeCommand 禁止 shell 注入/写文件越权，合并冲突绝不丢弃沙箱',
  },

  // -------------------- Domain 4: 宿主机连接、终端文件与安全边界 (7 L3) --------------------
  {
    parentNodeKey: 'hosts.pairing-wss-replay',
    nodeOrder: 1,
    slug: 'hub-ackseq-isolation',
    cardId: 'S-4.1.1',
    title: 'HostHub 异步帧异常隔离、lastAckSeq 单调递增落库与重连回放',
    description: 'HostHub 并发 host.event 突发下 enqueueHostDbWrite 单调落库 lastAckSeq，单帧畸形绝不崩进程或死循环重放',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/hosts/'],
    hostPaths: ['host/internal/transport/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts test/host-offline-liveness.test.ts',
      'go -C host test ./internal/transport/...',
    ],
    scenarios: [
      '高并发 host.event 到达时 hosts.lastAckSeq 在串行写队列内严格单调递增永不回退',
      '单条畸形 WSS 帧被局部异常隔离，宿主机断线重连后从 lastAckSeq 精准续传',
    ],
    nonGoals: ['不改动设置页宿主机卡片 UI（S-4.1.2）'],
    thresholdsAndErrors: [
      'WSS 重连采用指数退避 + 抖动，断连 1–2s 瞬断不误杀活跃任务',
      '出站回放队列有界防止长时离线内存膨胀',
    ],
    keyInvariant: 'hosts.lastAckSeq 必须在 enqueueHostDbWrite 内严格单调计算持久化',
  },
  {
    parentNodeKey: 'hosts.pairing-wss-replay',
    nodeOrder: 2,
    slug: 'settings-offline-version',
    cardId: 'S-4.1.2',
    title: '宿主机配对管理、离线通知横幅与 HostVersion 双端版本协同',
    description: '4 菜单设置弹窗（scrollTop=0 + 脏表单守卫）、宿主机离线横幅提示与 HostVersion/LATEST_HOST_VERSION 强一致',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/settings/',
      'apps/web/src/components/ui/HostOfflineNotifications.tsx',
    ],
    hostPaths: ['host/internal/service/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/settings/SettingsPage.test.tsx src/components/ui/HostOfflineNotifications.test.tsx',
    ],
    scenarios: [
      '设置页 4 菜单切换自动归零 scrollTop，存在未保存修改时弹脏表单守卫',
      '宿主机离线弹出明确状态与一键升级/重启命令，版本号与 Go HostVersion 严格同步',
    ],
    nonGoals: ['不改动底层 HostHub WSS 回放队列（S-4.1.1）'],
    thresholdsAndErrors: [
      '配对码过期/撤销诚实提示并支持一键重新生成',
      'HostOfflineNotifications 遵守 3-toast 上限不刷屏遮挡主操作',
    ],
    zeroStubControls: ['生成配对码/复制升级命令/撤销宿主机/保存设置均真实闭环且带确认守卫'],
    keyInvariant: 'SettingsModal 保持 4 菜单 scrollTop=0+脏守卫，HostVersion 与前端常量必须一致',
  },
  {
    parentNodeKey: 'hosts.pty-explorer-guard',
    nodeOrder: 1,
    slug: 'conpty-lifecycle',
    cardId: 'S-4.2.1',
    title: 'Web 终端会话与 Windows ConPTY 互斥锁句柄关闭零竞态',
    description: '远端交互终端启停、尺寸 resize 同步及 Windows ConPTY 互斥锁包装 *os.File 防止并发关闭句柄崩溃',
    surfaceKind: 'host_runtime',
    webPaths: ['apps/web/src/features/terminal/'],
    cloudPaths: ['apps/cloud/src/pty/'],
    hostPaths: ['host/internal/pty/pty_windows.go', 'host/internal/pty/pty_unix.go'],
    testSuites: ['go -C host test ./internal/pty/...'],
    scenarios: [
      '远端 PTY 并发读写与断连关闭绝不触发双关句柄或 panic',
      '窗口 resize 与断线重连后终端状态清晰提示并支持一键重开',
    ],
    nonGoals: ['不改动工作区文件树路径校验（S-4.2.2）', '不改动电源命令解析状态机（S-4.2.3）'],
    thresholdsAndErrors: [
      'PTY 输出环形缓冲有界，单会话断连自动回收底层 shell 子进程',
      '宿主机离线时终端面板显示离线态而非永久空白光标',
    ],
    keyInvariant: 'Windows ConPTY 句柄并发关闭必须受互斥锁保护，零文件描述符竞态',
  },
  {
    parentNodeKey: 'hosts.pty-explorer-guard',
    nodeOrder: 2,
    slug: 'workspace-file-sandbox',
    cardId: 'S-4.2.2',
    title: '工作区文件树浏览、../ 与符号链接越权逃逸阻断',
    description: '宿主机工作区目录树浏览与只读文件预览，严格校验真实解析路径在项目根目录内阻断逃逸',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/projects/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/host-explorer.test.ts test/workspace-file-path.test.ts',
    ],
    scenarios: [
      '目录浏览与文件内容读取全部经 HostHub WSS 代理，严禁 Cloud 使用 node:fs 直接访问',
      '../ 路径穿越、绝对路径与指向仓外的符号链接全部硬拒绝并返回 400/403',
    ],
    nonGoals: ['不改动 PTY 终端句柄（S-4.2.1）', '不改动电源关机指令拦截（S-4.2.3）'],
    thresholdsAndErrors: [
      '二进制文件或超大单文件（>1MB）优雅提示截断/不可预览，不拖垮浏览器',
      '跨平台 Windows 反斜杠与 POSIX 路径统一规范化校验',
    ],
    keyInvariant: '严禁 Cloud 使用 node:fs 访问 repoPath，全面封堵 ../ 与符号链接逃逸',
  },
  {
    parentNodeKey: 'hosts.pty-explorer-guard',
    nodeOrder: 3,
    slug: 'power-ansi-guard',
    cardId: 'S-4.2.3',
    title: 'guard.CheckCommand VT/ANSI 状态机解析与高危关机重启拦截',
    description: 'PTY 行缓冲（64 KiB）+ VT/ANSI/Tab 状态机解析与第 0 层不可绕过电源关机/重启护栏',
    surfaceKind: 'host_runtime',
    hostPaths: [
      'host/internal/guard/',
      'host/internal/power/',
      'host/internal/pty/manager.go',
    ],
    testSuites: ['go -C host test ./internal/guard/... ./internal/pty/...'],
    scenarios: [
      '正常命令无感放行，任何 shutdown/reboot/halt/poweroff 及制表符/ANSI 逃逸拼接均被硬拦截',
      '超 64 KiB 恶意超长行缓冲安全截断不引发 OOM，同时保持命令首尾检测准确',
    ],
    nonGoals: ['不改动 Windows ConPTY 句柄封装（S-4.2.1）', '不改动 Cloud 文件浏览接口（S-4.2.2）'],
    thresholdsAndErrors: [
      '行缓冲硬上限 64 KiB，CSI/SS3/OSC/Bracketed Paste 序列完整状态机剥离',
      '护栏不可被任何配置或参数绕过（FR-SEC-01 不可覆盖安全红线）',
    ],
    keyInvariant: '第 0 层 guard.CheckCommand 电源/关机护栏绝对不可通过 Tab 或 VT/ANSI 绕过',
  },
  {
    parentNodeKey: 'hosts.auth-webauthn-audit',
    nodeOrder: 1,
    slug: 'passkey-totp-cookie',
    cardId: 'S-4.3.1',
    title: 'WebAuthn/TOTP 登录鉴权、CSRF 校验与 /ws/client 畸形 Cookie 防护',
    description: 'Passkey/TOTP 登录与初始化引导、写操作 CSRF 校验以及 /ws/client Cookie 安全 decodeURIComponent',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/auth/'],
    cloudPaths: ['apps/cloud/src/auth/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts',
    ],
    scenarios: [
      'WebAuthn 与 TOTP 登录报错转化为友好中文提示，绝不透出晦涩堆栈',
      '畸形百分号编码 Cookie 在 /ws/client 握手时被安全捕获拒绝，绝不引发未捕获 URIError',
    ],
    nonGoals: ['不改动 Postgres JSONB 净化器与宿主机脱敏器（S-4.3.2）'],
    thresholdsAndErrors: [
      '401 会话过期平滑引导重新登录，不产生死循环请求风暴',
      '登录表单支持 Enter 提交与防重复点击锁',
    ],
    zeroStubControls: ['Passkey 登录/TOTP 验证/引导完成/退出登录均接通真实 auth 接口'],
    keyInvariant: '/ws/client 解析 Cookie 必须守护 decodeURIComponent 且鉴权误差友好呈现',
  },
  {
    parentNodeKey: 'hosts.auth-webauthn-audit',
    nodeOrder: 2,
    slug: 'pgsafejson-redact-audit',
    cardId: 'S-4.3.2',
    title: 'patchPgQueryable 双参 JSONB NUL/孤代理净化与敏感凭证脱敏审计',
    description: 'pgSafeJson 净化 NUL 与孤 UTF-16 代理对、patchPgQueryable 独立净化 cfg.values 与 args[1] 及凭证脱敏',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/audit/', 'apps/cloud/src/lib/pgSafeJson.ts', 'apps/cloud/src/db/index.ts'],
    hostPaths: ['host/internal/redact/', 'host/internal/policy/'],
    testSuites: [
      'go -C host test ./internal/redact/... ./internal/policy/...',
      'pnpm --filter @cc-agent/cloud exec vitest run test/pg-safe-json-and-hub.test.ts',
    ],
    scenarios: [
      '含 \\u0000 或孤代理字符的负载经 Drizzle 2 参数 client.query 写入 Postgres JSONB 零报错',
      '宿主机 redact 与云端审计日志自动脱敏 Bearer/API Key/私钥，绝不落盘明文凭证',
    ],
    nonGoals: ['不改动前端登录认证界面（S-4.3.1）'],
    thresholdsAndErrors: [
      'patchPgQueryable 对 cfg.values 与 positional args[1] 必须独立判断净化（严禁 else if）',
      '所有 DDL 保持 IF NOT EXISTS 幂等兼容 PGlite 与生产 Postgres',
    ],
    keyInvariant: 'patchPgQueryable 双参独立净化与敏感凭证零明文落盘不可破坏',
  },

  // -------------------- Domain 5: 定时自动化、Token 账本与双视口 PWA 体验 (7 L3) --------------------
  {
    parentNodeKey: 'observability.cron-schedules-push',
    nodeOrder: 1,
    slug: 'cron-offline-policy',
    cardId: 'S-5.1.1',
    title: 'Cron 定时调度器、宿主机离线排队/跳过回执与唤醒幂等',
    description: '定时自动化 Cron 表达式校验、宿主机离线策略（queue/skip）诚实回执及单飞唤醒防重复触发',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/automations/AutomationsUsagePage.tsx'],
    cloudPaths: ['apps/cloud/src/automations/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/WatchdogAndScheduleUI.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/automation-watchdog.test.ts',
    ],
    scenarios: [
      '新建/编辑 Cron 任务提供清晰中文校验与下次执行预览，宿主机离线按策略诚实记账',
      '云端重启或瞬时重入不触发重复定时唤醒，测试环境 PGlite 严格零后台污染',
    ],
    nonGoals: ['不改动收件箱与 Web Push 订阅（S-5.1.2）'],
    thresholdsAndErrors: [
      '非法 Cron 表达式拦截在表单与 API 层返回 400 中文原因',
      '自动唤醒任务标记系统前缀以便学习管道过滤噪声',
    ],
    zeroStubControls: ['新建/启停/立即触发/删除定时任务按钮均直连 automationsApi 并带确认与回滚'],
    keyInvariant: '定时调度必须严格区分离线 queue/skip 并在 PGlite 测试中零后台污染',
  },
  {
    parentNodeKey: 'observability.cron-schedules-push',
    nodeOrder: 2,
    slug: 'inbox-webpush-quiet',
    cardId: 'S-5.1.2',
    title: '收件箱中心、Web Push 触达与免打扰时段静默控制',
    description: '待处理审批/异常通知收件箱一键直达、VAPID Web Push 订阅与免打扰静音窗口管理',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/inbox/'],
    cloudPaths: ['apps/cloud/src/push/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/WatchdogAndScheduleUI.test.tsx',
    ],
    scenarios: [
      '收件箱聚合审批与告警，点击一键定位对应任务与审批卡片',
      '免打扰时段内普通通知静默，紧急审批按配置可控推送',
    ],
    nonGoals: ['不改动 Cron 定时调度器（S-5.1.1）'],
    thresholdsAndErrors: [
      '浏览器不支持 Notification API 或拒绝权限时给出清晰降级文案而非报错弹窗',
      '失效 Push 订阅（410 Gone）自动清理不阻塞后续推送',
    ],
    zeroStubControls: ['订阅/退订推送、收件箱筛选跳转与已读操作全部接通真实状态'],
    keyInvariant: '浏览器拒绝推送权限须诚实降级，410 失效订阅自动回收',
  },
  {
    parentNodeKey: 'observability.token-usage-analytics',
    nodeOrder: 1,
    slug: 'bigint-ledger-pricing',
    cardId: 'S-5.2.1',
    title: 'token_usage_ledger BIGINT 记账、单价覆盖与订阅成本分摊',
    description: 'Token 用量 BIGINT 高精度累加防溢出、sourceKey 幂等去重、自定义模型单价覆盖与订阅套餐分摊计算',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/usage/'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/token-usage-analytics.test.ts',
    ],
    scenarios: [
      '超大累计 Token 严格走 BIGINT（mode: number）绝不 32 位整数溢出',
      '单价覆盖规则与订阅 5h/月度成本分摊准确核算 actualCost 与 equivalentCost',
    ],
    nonGoals: ['不改动前端用量图表与导出交互（S-5.2.2）'],
    thresholdsAndErrors: [
      'sourceKey 唯一约束确保重放事件幂等不重复记账',
      '非法负数单价或畸形模型正则返回 400 拒绝写入',
    ],
    keyInvariant: 'token_usage_ledger 必须坚持 BIGINT 精度与 sourceKey 幂等去重',
  },
  {
    parentNodeKey: 'observability.token-usage-analytics',
    nodeOrder: 2,
    slug: 'usage-charts-export',
    cardId: 'S-5.2.2',
    title: '用量统计日期区间筛选、空态重置、多维图表与报表导出',
    description: '用量分析页自定义日期范围校验、空数据态一键重置、多维成本图表与 CSV/JSON 报表导出',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/usage/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/usage/UsageAnalyticsPage.test.tsx',
    ],
    scenarios: [
      '自定义起止日期边界清晰（起>止拦截提示），空区间提供一键重置筛选按钮',
      '6 套主题与 320px/375px 移动端下指标卡、表格与成本图表清晰可读无溢出',
    ],
    nonGoals: ['不改动云端 BIGINT 账本入库逻辑（S-5.2.1）'],
    thresholdsAndErrors: [
      '筛选查询失败展示 StatePanel 重试入口，不残留上一区间误导数据',
      '单价表单使用 noValidate + step="any" 支持小数精度无原生气泡冲突',
    ],
    zeroStubControls: ['日期筛选/重置/单价保存/订阅配置/报表导出按钮全部端到端真实可用'],
    keyInvariant: '用量分析表单遵守 noValidate+step="any" 且空/错态具备一键恢复',
  },
  {
    parentNodeKey: 'observability.pwa-themes-modals',
    nodeOrder: 1,
    slug: 'six-themes-contrast',
    cardId: 'S-5.3.1',
    title: '6 套主题语义变量与 WCAG AA 对比度无硬编码色值',
    description: '6 套主题语义 CSS 变量一致性、暗/亮主题对比度达标与工具提示 data-tip XOR title 互斥规范',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/styles/'],
    testSuites: ['pnpm --filter @cc-agent/web exec vitest run src/lib/theme.test.tsx'],
    scenarios: [
      '6 套主题切换即时生效并持久化，主文本/次级文本/警示色全部满足 WCAG AA 对比度',
      '全局组件严禁硬编码浅色/深色字面量，data-tip 与 title 保持互斥不出现双气泡',
    ],
    nonGoals: ['不改动弹窗焦点栈 hooks（S-5.3.2）', '不改动 Service Worker 缓存策略（S-5.3.3）'],
    thresholdsAndErrors: [
      '无效主题名称安全回退默认主题不引发样式闪烁',
      '弹窗打开时无右侧 scrollbar-gutter 空白条',
    ],
    zeroStubControls: ['6 套主题切换项即时应用到 document root 并写入偏好存储'],
    keyInvariant: '6 套主题语义变量对比度与 modal 无右侧 scrollbar-gutter 白条不可破坏',
  },
  {
    parentNodeKey: 'observability.pwa-themes-modals',
    nodeOrder: 2,
    slug: 'modal-focus-escape',
    cardId: 'S-5.3.2',
    title: 'useModalFocus 焦点恢复、忙碌锁 Esc、子控件 Esc 隔离与无右侧白条',
    description: '全局弹窗焦点捕获与关闭归还、忙碌态禁止 Esc 误关及 StudioSelect/ConfirmArm 子控件 Esc 捕获隔离',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/components/ui/', 'apps/web/src/features/modals/'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/components/ui/StudioSelect.test.tsx src/features/workbench/InteractionBoundaries.test.tsx',
    ],
    scenarios: [
      '打开弹窗自动聚焦首交互元素，关闭后精准归还焦点至触发按钮',
      '弹窗内打开 StudioSelect 或二次确认武装态时按 Esc 仅收起子控件，不穿透关闭父弹窗',
    ],
    nonGoals: ['不改动 6 主题 CSS 配色（S-5.3.1）', '不改动 SW 更新逻辑（S-5.3.3）'],
    thresholdsAndErrors: [
      '提交忙碌态下按 Esc 与点击遮罩均被安全锁定防误中断',
      '全局 Toast 严格封顶 3 条，formatUiError 输出友好中文文案',
    ],
    zeroStubControls: ['StudioSelect/弹窗关闭/二次确认武装与重试 StatePanel 均真实闭环'],
    keyInvariant: '子控件 Esc 捕获隔离与 useModalFocus 忙碌锁/焦点归还绝不穿透',
  },
  {
    parentNodeKey: 'observability.pwa-themes-modals',
    nodeOrder: 3,
    slug: 'mobile-touch-sw-cache',
    cardId: 'S-5.3.3',
    title: '@media (hover: hover) 双击防护、320px 弹层钳制与 SW 版本缓存刷新',
    description: 'iOS Safari 触摸双击护栏、320px/375px 弹层与底部抽屉安全区适配以及 /sw.js?v=... 缓存升级刷新',
    surfaceKind: 'fullstack_ui',
    webPaths: ['apps/web/src/features/pwa/', 'apps/web/public/sw.js', 'apps/web/src/main.tsx'],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/WebMobilePwaBoundaries.test.tsx',
    ],
    scenarios: [
      'iOS Safari 触控点击一次即生效，悬停样式严格包裹在 @media (hover: hover)',
      '新版本发布后 /sw.js?v=... 自动激活并清理旧壳缓存，Web 生产构建严控 <512MB',
    ],
    nonGoals: ['不改动 6 主题语义变量值（S-5.3.1）', '不改动桌面弹窗焦点栈（S-5.3.2）'],
    thresholdsAndErrors: [
      '底部抽屉安全区适配 env(safe-area-inset-bottom)，320px 下零横向滚动条',
      'SW 注册失败静默降级不阻断主应用渲染',
    ],
    zeroStubControls: ['PWA 更新提示刷新按钮真实触发 skipWaiting 与页面重载'],
    keyInvariant: 'iOS Safari @media (hover: hover) 防双击与 /sw.js 版本化清缓存不可退化',
  },

  // -------------------- Domain 6: 自进化记忆底座与功能树多角色自优化 (5 L3) --------------------
  {
    parentNodeKey: 'evolution.system1-memory-distill',
    nodeOrder: 1,
    slug: 'noise-clean-distill',
    cardId: 'S-6.1.1',
    title: 'isSystemWakeupOrProbeNoise 统一门控、因果弧聚类与 AI 语义洗炼轮转',
    description: '唯一系统唤醒/探活噪声门控、历史对话因果弧清洗关联、AI 语义洗炼备选轮转与 429 兜底',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/learning/pipeline.ts', 'apps/cloud/src/learning/service.ts'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/learning-cleaning-pipeline.test.ts',
    ],
    scenarios: [
      '所有挖掘人类纠偏与反馈的代码统一经 isSystemWakeupOrProbeNoise 过滤系统唤醒噪声',
      'AI 语义洗炼支持指定宿主机/渠道模型并在额度耗尽或 429 时无缝切换备选链',
    ],
    nonGoals: ['不改动 Turn-1 槽位配额与 AGENTS.md 合并器（S-6.1.2）'],
    thresholdsAndErrors: [
      '清洗管道单批处理有界且幂等（dedupKey 唯一索引），重复触发绝不翻倍记账',
      '历史物料中嵌入的斜杠命令全部中和防提示词注入',
    ],
    keyInvariant: '严禁在 pipeline.ts 之外另写零散系统唤醒前缀列表，必须统一走 isSystemWakeupOrProbeNoise',
  },
  {
    parentNodeKey: 'evolution.system1-memory-distill',
    nodeOrder: 2,
    slug: 'slot-budget-sync-rollback',
    cardId: 'S-6.1.2',
    title: '4/5/5 首轮槽位治理、版本快照一键回滚与 AGENTS.md 安全合并同步',
    description: 'Turn-1 核心槽位硬预算（4/5/5 超额自动降级）、learning_revisions 一键回滚、跨项目晋升与 AGENTS.md 防覆盖合并',
    surfaceKind: 'backend_state',
    cloudPaths: [
      'apps/cloud/src/learning/persona.ts',
      'apps/cloud/src/learning/rsiKernel.ts',
      'apps/cloud/src/learning/agentsMdMerge.ts',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/learning-cleaning-pipeline.test.ts test/learn-and-resident-evolution.test.ts',
    ],
    scenarios: [
      '每次学习变更自动生成 learning_revisions 快照并支持 1-click 回滚',
      'record_learning(apply: true, targetPath: AGENTS.md) 永不用片段覆写整份规范文件',
    ],
    nonGoals: ['不改动对话噪声正则与 AI 洗炼调度（S-6.1.1）'],
    thresholdsAndErrors: [
      '读取原 AGENTS.md 遇非 not-found 错误直接中止写入，严禁盲目覆盖',
      '跨项目晋升通过 canonicalProjectRepoKey 折叠多机同仓副本（需 >=2 个真实不同仓库）',
    ],
    keyInvariant: 'AGENTS.md 写入必须走安全合并，Turn-1 核心槽位硬守 4/5/5 预算',
  },
  {
    parentNodeKey: 'evolution.system2-feature-pipeline',
    nodeOrder: 1,
    slug: 'tree-microspec-scheduler',
    cardId: 'S-6.2.1',
    title: '三级功能树冷区/信号调度、整批七态微规格卡演进与冷却状态聚合',
    description: '6 域 × 19 模块 × 48 原子切片三级功能树调度、失败退避与待确认错峰、非前端轨道收敛、整批微规格卡落库复用与第三方仓库自动推导',
    surfaceKind: 'backend_state',
    cloudPaths: ['apps/cloud/src/learning/featureTree.ts'],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/feature-tree-multi-agent-pipeline.test.ts',
    ],
    scenarios: [
      '自动轮巡与模块巡检精准路由至优先 L3 原子切片，非前端切片（backend_state/host_runtime）强制 defaultTrack=auto_fix 且永不映射 web-visible-ui-ux',
      '存在待合并 review_ready 提案时自动跳过该切片并对同模块 -65 / 同功能域 -20 降权错峰，第三方仓库自动推导三级结构与基线微规格卡',
    ],
    nonGoals: ['不改动 6 角色状态机超时与门禁（S-6.2.2）', '不改动前端确认卡与 Diff 面板（S-6.2.3）'],
    thresholdsAndErrors: [
      '连续失败实行 2 级退避冷却（首败 30m、连败 >=2 次 18h）且在 isEligible 中严禁被 needs_attention/openFindings 绕过；连续修补 >=3 次升级 consolidate_arch',
      '健康节点进入 24h 冷却期（新报错/问题即破冷却）；同步内置功能树绝不清空既有 scanCount/repairCount/consecFailCount/cooldownUntil 历史',
    ],
    sevenStateOverrides: {
      empty: '未扫描冷区默认 +100 优先覆盖，无邻卡节点自动省略邻卡联扫范围',
      ready: 'L2/L1 实时聚合叶子覆盖率、规格卡已验数与跨域错峰推荐下一节点',
      offlineQueued: '存在 review_ready 待人工确认提案时自动隔离同切片并跨域错峰推进，避免合入冲突',
      errorRecoverable: '失败退避（30m/18h）与连续失败扣分防止单个卡死节点反复空耗定时周期',
      guardedDisabled: '功能树严格封顶 3 级（域→模块→原子切片），Tier-1 命令自动剥离慢速逐切片浏览器 E2E',
    },
    keyInvariant: '功能树严格封顶 3 级，非前端切片永不误入 UI 轨道，失败 30m/18h 退避与待合并 -65/-20 错峰不可弱化',
  },
  {
    parentNodeKey: 'evolution.system2-feature-pipeline',
    nodeOrder: 2,
    slug: 'six-role-gates-worktree',
    cardId: 'S-6.2.2',
    title: '6 角色状态机、L2 整批联扫分流、只读哈希守卫与四重组合门禁',
    description: '6 角色隔离上下文流转、阶段 ① L2 整批联扫（<=8 条）与双阶段自动分流入池、阶段 ② <=5 生产文件上限、阶段 ④ 纯静态增量复审与 Gate 4 根因摘录',
    surfaceKind: 'backend_state',
    cloudPaths: [
      'apps/cloud/src/learning/multiAgentPipeline.ts',
      'apps/cloud/src/learning/projectOptimizer.ts',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/cloud exec vitest run test/feature-tree-multi-agent-pipeline.test.ts',
    ],
    scenarios: [
      '① 扫描在隔离 Worktree 内联扫主锚 L3 与同 L2 邻卡（最多 8 条），Cloud 确定性拆分跨切片发现立即入池（若本切片 0 问题则秒停 HEALTHY_NOOP）',
      '② 方案锁定 1 个根因主题（<=3 具体生产文件硬上限，禁裸目录与三层巨石）并将同切片其余未选中发现立即入池且向 ③/④ 显式传递已分流边界（deferredSameSliceTitles）；④ 审核纯静态盲审，跨轮返工冻结验收清单（priorReviewerReworkContext）并将次级边界经 deferredFindings 分流入池防范围雪球',
    ],
    nonGoals: ['不改动功能树静态定义（S-6.2.1）', '不改动前端面板组件（S-6.2.3）'],
    thresholdsAndErrors: [
      '0 字节空输出或非法结构化块先凭完整 lastStagePromptFull 单次容灾重试后诚实拦截（严禁误判 HEALTHY_NOOP/PASS）；流式事件提取支持 <=8000 delta 零截断；带标签 JSON 容错未转义引号与缺末尾单闭合括号；最终轮（2/2）无确定性阻断（hasDeterministicBlocker=false）时将次级问题分流入池并放行至 ⑤ 测试与四重门禁',
      'Gate 3 优先按生产净增行数核算（不误杀扎实单测）；Gate 4 用 extractDiagnosticFailureExcerpt 保留根因失败段落而非截断尾部 ok 日志',
    ],
    sevenStateOverrides: {
      empty: '本切片健康且无跨切片问题时 ① 扫描即秒停 HEALTHY_NOOP；仅检出邻卡问题时本切片秒停且邻卡问题无损入池',
      ready: '6 角色全绿自动收口或生成提案卡，单轮分流入池上限 6 条并准确汇总 discoveredFindingsCount',
      streaming: '活跃 host_event 心跳 <8m 时续命 35m 软超时（硬上限 60m/阶段、160m 总上限）',
      errorRecoverable: '后续阶段返工超限（上限 2 轮）或会话失败时，前序已分流入池的问题零丢失且认领项安全释放',
      guardedDisabled: '只读角色 SHA-256 零写盘校验、阶段 ④ 禁跑测试（skipSetupScript）与阶段 ⑤ 禁改生产源码强制拦截',
    },
    keyInvariant: '宽扫多入池与单轮 <=5 生产文件窄修解耦、只读零写盘哈希守卫与增量复审防移动球门不可弱化',
  },
  {
    parentNodeKey: 'evolution.system2-feature-pipeline',
    nodeOrder: 3,
    slug: 'backlog-diff-review-ui',
    cardId: 'S-6.2.3',
    title: '问题池精准认领结项、低水位自动广度补池、三级 Diff 与确认面板',
    description: '6 角色单条精确认领与精确文件匹配结项、入池实时刷新节点信号、system:cron 低水位广度自动补池、三级 Diff 与前端交互闭环',
    surfaceKind: 'fullstack_ui',
    webPaths: [
      'apps/web/src/features/automations/AutomationsUsagePage.tsx',
      'apps/web/src/features/automations/FeatureTreePipelinePanels.tsx',
    ],
    cloudPaths: [
      'apps/cloud/src/learning/projectOptimizer.ts',
      'apps/cloud/src/learning/service.ts',
    ],
    testSuites: [
      'pnpm --filter @cc-agent/web exec vitest run src/features/workbench/LearnAndResidentFeedback.test.tsx',
      'pnpm --filter @cc-agent/cloud exec vitest run test/self-optimization-transparency-and-backlog.test.ts',
    ],
    scenarios: [
      '6 角色单轮自动认领 1 条最高优同切片问题，resolveClaimedFindings 按精确路径匹配结项（绝不误结项同目录未修改兄弟文件），新入池立即刷新功能树节点角标',
      'system:cron 定时巡检在可执行 open <4 且距上次广度扫描 >=18h 时自动跑一轮只读全仓四象限补池（8–14 条，遵循 roleExecutors.scanner 且 1 次重试）',
    ],
    nonGoals: ['不改动 6 角色后台超时状态机（S-6.2.2）', '不改动 System 1 清洗管道（S-6.1.1）'],
    thresholdsAndErrors: [
      '320px/375px 移动端下整批微规格卡网格与运行卡片（消纳问题池 / 新入池 +N 徽标）零横向溢出；历史离线降级展示 diffSnapshot',
      '18h 补池冷却按最近一次 broad_discovery 创建时间计算，干净仓库 0 产出绝不死循环；绝不劫持人工点选节点/模块/问题修复',
    ],
    sevenStateOverrides: {
      empty: '问题池为空或 0 产出时展示引导态并激活 18h 广度冷却，不渲染幽灵操作按钮',
      ready: '问题池精确映射 L3 切片并实时联动待修角标、新入池 +N、消纳问题池 N 项与三级 Diff 预览',
      offlineQueued: '宿主机离线时广度补池在建单前拒绝而不消耗 18h 冷却；离线历史记录降级展示 diffSnapshot',
      errorRecoverable: '广度扫描失败或 0 字节空输出自动切备选槽位重试 1 次，长 JSON 数组自动修复未转义引号，既有问题池零损毁',
      guardedDisabled: '同目录未改动文件禁止连带结项，已忽略（dismissed）问题受双重去重保护绝不复活',
    },
    zeroStubControls: [
      '同步功能树/按冷区巡检/全仓深度扫描入池/巡检域/巡检模块/展开整批微规格卡/执行规格卡/查看 Diff/批准合入/忽略问题全部真实闭环',
    ],
    keyInvariant: '同目录未修改文件严禁误结项，低水位广度补池必须受 18h 冷却保护且终态运行严禁残留蓝点 ●',
  },
]);

export const CC_AGENT_BUILTIN_ALL_FEATURE_NODES: readonly FeatureNodeDefinition[] = [
  ...CC_AGENT_BUILTIN_FEATURE_TREE.map((def) => ({
    ...def,
    parentNodeKey: null,
    depth: 2 as const,
  })),
  ...CC_AGENT_BUILTIN_L3_ATOMIC_SLICES,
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

export function isFeatureNodeSpecVerified(
  node: Pick<ProjectFeatureNodeView, 'microSpec' | 'healthStatus' | 'repairCount' | 'healthScore'>,
): boolean {
  if (!node.microSpec) return false;
  if (node.microSpec.verifiedAt || node.microSpec.lastVerifiedRunId) return true;
  if (node.healthStatus === 'healthy_cooldown') return true;
  return node.repairCount > 0 && node.healthScore >= 85;
}

export function flattenFeatureTreeNodes(tree: ProjectFeatureTreeView): ProjectFeatureNodeView[] {
  const out: ProjectFeatureNodeView[] = [];
  for (const dom of tree.domains) {
    for (const node of dom.nodes) {
      out.push(node);
      if (Array.isArray(node.children) && node.children.length > 0) {
        for (const child of node.children) {
          out.push(child);
        }
      }
    }
  }
  return out;
}

export function buildSiblingMicroSpecSummaries(
  allNodes: ReadonlyArray<ProjectFeatureNodeView>,
  targetNode: Pick<ProjectFeatureNodeView, 'nodeKey' | 'parentNodeKey'>,
): SiblingMicroSpecSummary[] {
  if (!targetNode.parentNodeKey) return [];
  const siblings = allNodes
    .filter(
      (n) =>
        n.parentNodeKey === targetNode.parentNodeKey &&
        n.nodeKey !== targetNode.nodeKey &&
        Boolean(n.microSpec),
    )
    .sort((a, b) => a.nodeOrder - b.nodeOrder);

  return siblings.map((s) => {
    const spec = s.microSpec!;
    return {
      cardId: spec.cardId,
      sliceNodeKey: s.nodeKey,
      title: spec.title,
      nonGoals: spec.nonGoals.slice(0, 3),
      keyInvariant:
        spec.thresholdsAndErrors[0] ||
        spec.scenarios[0] ||
        spec.sevenStateMatrix.ready,
      webPaths: s.webPaths,
      cloudPaths: s.cloudPaths,
      hostPaths: s.hostPaths,
    };
  });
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
  const consecFailCount = row.consecFailCount ?? 0;
  const failureBackoffActive =
    consecFailCount > 0 && Number.isFinite(cooldownMs) && cooldownMs > nowMs;
  const inCooldown =
    failureBackoffActive ||
    (row.healthStatus === 'healthy_cooldown' &&
      Number.isFinite(cooldownMs) &&
      cooldownMs > nowMs &&
      (row.openFindingsCount ?? 0) === 0 &&
      (row.recentErrorSignals ?? 0) === 0);
  const parsedSpec = parseFeatureMicroSpecCard(row.microSpecJson);
  const depth: 2 | 3 = row.depth === 3 || Boolean(row.parentNodeKey) ? 3 : 2;

  return {
    id: row.id,
    projectId: row.projectId,
    nodeKey: row.nodeKey,
    parentNodeKey: row.parentNodeKey ?? null,
    depth,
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
    microSpec: parsedSpec,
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
    consecFailCount,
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
 * longest-prefix matching across webPaths, cloudPaths, and hostPaths, favoring Level-3
 * atomic slices when present so findings route cleanly without sibling contamination.
 */
export function matchPathsToFeatureNodeKey(
  nodes: ReadonlyArray<
    Pick<
      ProjectFeatureNodeView,
      'nodeKey' | 'depth' | 'parentNodeKey' | 'webPaths' | 'cloudPaths' | 'hostPaths'
    >
  >,
  filePaths: ReadonlyArray<string>,
): string | null {
  if (nodes.length === 0 || filePaths.length === 0) return null;
  const perFileNodeScores: Array<Map<string, number>> = [];
  const aggregateByNode = new Map<string, number>();

  for (const rawPath of filePaths) {
    const clean = normalizeRelPath(rawPath).toLowerCase();
    if (!clean) continue;
    const nodeScores = new Map<string, number>();
    for (const node of nodes) {
      const prefixes = [...node.webPaths, ...node.cloudPaths, ...node.hostPaths];
      const depthBonus = node.depth === 3 || Boolean(node.parentNodeKey) ? 8 : 0;
      let nodeBest = 0;
      for (const rawPref of prefixes) {
        const pref = normalizeRelPath(rawPref).toLowerCase();
        if (!pref) continue;
        if (clean === pref || clean.startsWith(pref)) {
          const matchScore = pref.length + depthBonus;
          if (matchScore > nodeBest) nodeBest = matchScore;
        }
      }
      if (nodeBest > 0) {
        nodeScores.set(node.nodeKey, nodeBest);
        aggregateByNode.set(node.nodeKey, (aggregateByNode.get(node.nodeKey) ?? 0) + nodeBest);
      }
    }
    if (nodeScores.size > 0) perFileNodeScores.push(nodeScores);
  }

  const scoreByNode = new Map<string, number>();
  for (const nodeScores of perFileNodeScores) {
    let bestScore = 0;
    for (const score of nodeScores.values()) {
      if (score > bestScore) bestScore = score;
    }
    let bestKey: string | null = null;
    let bestAggregate = -1;
    // Ties on a single path are broken by cross-file evidence, then by node order so the
    // caller-supplied active slice still wins exact prefix ties.
    for (const [key, score] of nodeScores.entries()) {
      if (score !== bestScore) continue;
      const agg = aggregateByNode.get(key) ?? 0;
      if (agg > bestAggregate) {
        bestAggregate = agg;
        bestKey = key;
      }
    }
    if (bestKey) {
      scoreByNode.set(bestKey, (scoreByNode.get(bestKey) ?? 0) + bestScore);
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
 * Selects the highest-priority executable leaf node (Level-3 Atomic Slice when present,
 * or childless Level-2 Module) for automated, domain-targeted, or module-targeted scanning:
 * 1. Unscanned cold zones get highest coverage boost (+100).
 * 2. Live runtime error / correction signals (+35 each, capped at 3) and open findings (+25 each, capped at 3) break cooldown.
 * 3. Nodes flagged `consolidate_arch` (consecPatchCount >= 3) get priority (+30) for architectural subtraction.
 * 4. Healthy nodes inside active `cooldownUntil` with zero signals are skipped unless all candidates are cooling down.
 */
export function selectNextFeatureNodeForScan(
  nodes: ReadonlyArray<ProjectFeatureNodeView>,
  opts?: {
    domainKey?: string | null;
    parentNodeKey?: string | null;
    nowMs?: number;
    allowCooldownFallback?: boolean;
    pendingReviewNodeKeys?: ReadonlySet<string>;
  },
): NodeSelectionDecision | null {
  const nowMs = opts?.nowMs ?? Date.now();
  const pendingReviewKeys = opts?.pendingReviewNodeKeys;
  const pendingParentKeys = new Set<string>();
  const pendingDomainKeys = new Set<string>();
  if (pendingReviewKeys && pendingReviewKeys.size > 0) {
    for (const n of nodes) {
      if (!pendingReviewKeys.has(n.nodeKey)) continue;
      if (n.parentNodeKey) pendingParentKeys.add(n.parentNodeKey);
      pendingDomainKeys.add(n.domainKey);
    }
  }
  const parentKeysWithChildren = new Set(
    nodes
      .map((n) => n.parentNodeKey)
      .filter((k): k is string => typeof k === 'string' && k.length > 0),
  );
  const filtered = nodes.filter(
    (n) =>
      !parentKeysWithChildren.has(n.nodeKey) &&
      n.healthStatus !== 'running' &&
      (!opts?.domainKey || n.domainKey === opts.domainKey) &&
      (!opts?.parentNodeKey || n.parentNodeKey === opts.parentNodeKey),
  );
  if (filtered.length === 0) return null;

  const isEligible = (n: ProjectFeatureNodeView): boolean => {
    // Never schedule a slice that already has a pending review_ready card awaiting user confirmation
    if (pendingReviewKeys?.has(n.nodeKey)) return false;
    const cdMs = n.cooldownUntil ? Date.parse(n.cooldownUntil) : NaN;
    const activeCooldown = Number.isFinite(cdMs) && cdMs > nowMs;
    // Failure backoff cooldown (30m on 1st failure, 18h on >=2 consecutive failures) ALWAYS applies
    if ((n.consecFailCount ?? 0) > 0 && activeCooldown) return false;
    // Pending review_ready cooldown (12h) applies while no new live error/finding signals arrived
    if (
      activeCooldown &&
      n.healthStatus === 'needs_attention' &&
      n.recentErrorSignals === 0 &&
      n.openFindingsCount === 0
    ) {
      return false;
    }
    if (n.recentErrorSignals > 0 || n.openFindingsCount > 0) return true;
    if (n.healthStatus === 'consolidate_arch' || n.healthStatus === 'needs_attention') return true;
    if (n.healthStatus === 'unscanned' || n.scanCount === 0) return true;
    if (activeCooldown) return false;
    return true;
  };

  let pool = filtered.filter(isEligible);
  let fellBackToCooldown = false;
  if (pool.length === 0) {
    if (opts?.allowCooldownFallback === false) return null;
    pool = filtered.filter(
      (n) =>
        n.healthStatus === 'healthy_cooldown' &&
        !pendingReviewKeys?.has(n.nodeKey) &&
        !n.consecFailCount &&
        Date.parse(n.cooldownUntil ?? '') > nowMs,
    );
    if (pool.length === 0) return null;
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

    // Penalize consecutive failure nodes so healthy cold zones take priority even after backoff expires
    const consecFails = n.consecFailCount ?? 0;
    if (consecFails > 0) {
      score -= Math.min(3, consecFails) * 20;
      reasons.push(`连续失败退避 (${consecFails}次)`);
    }

    // Load-balance away from modules/domains that already have pending review_ready cards to avoid merge conflicts
    if (n.parentNodeKey && pendingParentKeys.has(n.parentNodeKey)) {
      score -= 65;
      reasons.push('同模块已有待合并提案，降权错峰');
    } else if (pendingDomainKeys.has(n.domainKey)) {
      score -= 20;
      reasons.push('同域已有待合并提案，优先跨域巡检');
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
          (node.domainOrder === best.node.domainOrder &&
            ((node.parentNodeKey ?? '').localeCompare(best.node.parentNodeKey ?? '') < 0 ||
              ((node.parentNodeKey ?? '') === (best.node.parentNodeKey ?? '') &&
                node.nodeOrder < best.node.nodeOrder)))))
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
  pendingReviewNodeKeys?: ReadonlySet<string>,
): ProjectFeatureTreeView {
  const views = rows
    .map((r) => serializeFeatureNodeRow(r, nowMs))
    .sort((a, b) => a.domainOrder - b.domainOrder || (a.depth ?? 2) - (b.depth ?? 2) || a.nodeOrder - b.nodeOrder);

  const l2Views: ProjectFeatureNodeView[] = [];
  const l3ByParent = new Map<string, ProjectFeatureNodeView[]>();
  const l2KeySet = new Set<string>();

  for (const v of views) {
    if (v.depth === 3 && v.parentNodeKey) {
      const list = l3ByParent.get(v.parentNodeKey) ?? [];
      list.push(v);
      l3ByParent.set(v.parentNodeKey, list);
    } else {
      l2Views.push(v);
      l2KeySet.add(v.nodeKey);
    }
  }

  // Promote any orphan L3 whose parent L2 is missing into L2 list so nothing is dropped
  for (const [parentKey, orphans] of l3ByParent.entries()) {
    if (!l2KeySet.has(parentKey)) {
      for (const o of orphans) {
        l2Views.push({ ...o, depth: 2, parentNodeKey: null });
      }
      l3ByParent.delete(parentKey);
    }
  }

  l2Views.sort((a, b) => a.domainOrder - b.domainOrder || a.nodeOrder - b.nodeOrder);

  const leafViews: ProjectFeatureNodeView[] = [];
  const enrichedL2s: ProjectFeatureNodeView[] = l2Views.map((l2) => {
    const children = (l3ByParent.get(l2.nodeKey) ?? []).sort((a, b) => a.nodeOrder - b.nodeOrder);
    if (children.length === 0) {
      leafViews.push(l2);
      const batch = l2.microSpec ? [l2.microSpec] : [];
      return {
        ...l2,
        children: [],
        microSpecBatch: batch,
        totalLeaves: 1,
        coveredLeaves: l2.scanCount > 0 || l2.healthStatus !== 'unscanned' ? 1 : 0,
        verifiedSpecCount: isFeatureNodeSpecVerified(l2) ? 1 : 0,
      };
    }

    for (const c of children) leafViews.push(c);
    const microSpecBatch = children
      .map((c) => c.microSpec)
      .filter((s): s is FeatureMicroSpecCard => Boolean(s));
    const totalLeaves = children.length;
    const coveredLeaves = children.filter(
      (c) => c.scanCount > 0 || c.healthStatus !== 'unscanned',
    ).length;
    const verifiedSpecCount = children.filter(isFeatureNodeSpecVerified).length;
    const rolledOpen = l2.openFindingsCount + children.reduce((acc, c) => acc + c.openFindingsCount, 0);
    const rolledErr = l2.recentErrorSignals + children.reduce((acc, c) => acc + c.recentErrorSignals, 0);
    const rolledScan = l2.scanCount + children.reduce((acc, c) => acc + c.scanCount, 0);
    const rolledRepair = l2.repairCount + children.reduce((acc, c) => acc + c.repairCount, 0);
    const rolledConsec = Math.max(l2.consecPatchCount, ...children.map((c) => c.consecPatchCount));
    const rolledScore = Math.round(
      children.reduce((acc, c) => acc + c.healthScore, 0) / children.length,
    );
    const anyRunning = l2.healthStatus === 'running' || children.some((c) => c.healthStatus === 'running');
    const anyConsolidate =
      l2.healthStatus === 'consolidate_arch' ||
      children.some((c) => c.healthStatus === 'consolidate_arch' || c.consecPatchCount >= 3);
    const anyNeedsAttention =
      children.some((c) => c.healthStatus === 'needs_attention') ||
      rolledOpen > 0 ||
      rolledErr > 0;
    const allHealthyCooldown = children.every((c) => c.healthStatus === 'healthy_cooldown');
    const rolledHealth: FeatureNodeHealthStatus = anyRunning
      ? 'running'
      : anyConsolidate
        ? 'consolidate_arch'
        : anyNeedsAttention
          ? 'needs_attention'
          : allHealthyCooldown
            ? 'healthy_cooldown'
            : coveredLeaves === 0
              ? 'unscanned'
              : 'needs_attention';
    const latestChildWithSummary = [...children]
      .filter((c) => c.lastScannedAt && c.lastSummary)
      .sort((a, b) => String(b.lastScannedAt).localeCompare(String(a.lastScannedAt)))[0];

    return {
      ...l2,
      children,
      microSpecBatch,
      totalLeaves,
      coveredLeaves,
      verifiedSpecCount,
      openFindingsCount: rolledOpen,
      recentErrorSignals: rolledErr,
      scanCount: rolledScan,
      repairCount: rolledRepair,
      consecPatchCount: rolledConsec,
      healthScore: rolledScore,
      healthStatus: rolledHealth,
      inCooldown: allHealthyCooldown && children.every((c) => c.inCooldown),
      lastSummary: latestChildWithSummary?.lastSummary || l2.lastSummary,
    };
  });

  const domainMap = new Map<string, ProjectFeatureDomainView>();
  for (const mod of enrichedL2s) {
    let dom = domainMap.get(mod.domainKey);
    if (!dom) {
      dom = {
        domainKey: mod.domainKey,
        domainTitle: mod.domainTitle,
        domainOrder: mod.domainOrder,
        totalModules: 0,
        totalNodes: 0,
        coveredNodes: 0,
        healthyCooldownNodes: 0,
        needsAttentionNodes: 0,
        consolidateArchNodes: 0,
        runningNodes: 0,
        openFindingsCount: 0,
        recentErrorSignals: 0,
        totalMicroSpecs: 0,
        verifiedMicroSpecs: 0,
        nodes: [],
      };
      domainMap.set(mod.domainKey, dom);
    }
    dom.nodes.push(mod);
    dom.totalModules = (dom.totalModules ?? 0) + 1;

    const leavesInMod = mod.children && mod.children.length > 0 ? mod.children : [mod];
    for (const lf of leavesInMod) {
      dom.totalNodes += 1;
      if (lf.scanCount > 0 || lf.healthStatus !== 'unscanned') dom.coveredNodes += 1;
      if (lf.healthStatus === 'healthy_cooldown') dom.healthyCooldownNodes += 1;
      if (lf.healthStatus === 'needs_attention') dom.needsAttentionNodes += 1;
      if (lf.healthStatus === 'consolidate_arch') dom.consolidateArchNodes += 1;
      if (lf.healthStatus === 'running') dom.runningNodes += 1;
      if (lf.microSpec) {
        dom.totalMicroSpecs = (dom.totalMicroSpecs ?? 0) + 1;
        if (isFeatureNodeSpecVerified(lf)) {
          dom.verifiedMicroSpecs = (dom.verifiedMicroSpecs ?? 0) + 1;
        }
      }
    }
    dom.openFindingsCount += mod.openFindingsCount;
    dom.recentErrorSignals += mod.recentErrorSignals;
  }

  const domains = Array.from(domainMap.values()).sort((a, b) => a.domainOrder - b.domainOrder);
  const totalModules = enrichedL2s.length;
  const totalNodes = leafViews.length;
  const coveredNodes = leafViews.filter((v) => v.scanCount > 0 || v.healthStatus !== 'unscanned').length;
  const unscannedNodes = totalNodes - coveredNodes;
  const healthyCooldownNodes = leafViews.filter((v) => v.healthStatus === 'healthy_cooldown').length;
  const needsAttentionNodes = leafViews.filter((v) => v.healthStatus === 'needs_attention').length;
  const consolidateArchNodes = leafViews.filter((v) => v.healthStatus === 'consolidate_arch').length;
  const runningNodes = leafViews.filter((v) => v.healthStatus === 'running').length;
  const totalMicroSpecs = leafViews.filter((v) => Boolean(v.microSpec)).length;
  const verifiedMicroSpecs = leafViews.filter(isFeatureNodeSpecVerified).length;
  const nextPick = selectNextFeatureNodeForScan(views, {
    nowMs,
    allowCooldownFallback: true,
    pendingReviewNodeKeys,
  });

  return {
    projectId,
    summary: {
      sourceKind: views.some((v) => v.sourceKind === 'builtin') ? 'builtin' : 'synthesized',
      totalDomains: domains.length,
      totalModules,
      totalNodes,
      coveredNodes,
      unscannedNodes,
      healthyCooldownNodes,
      needsAttentionNodes,
      consolidateArchNodes,
      runningNodes,
      totalMicroSpecs,
      verifiedMicroSpecs,
      coveragePercent: totalNodes > 0 ? Math.round((coveredNodes / totalNodes) * 100) : 0,
      recommendedNextNodeKey: nextPick?.node.nodeKey ?? null,
      recommendedNextNodeTitle: nextPick?.node.title ?? null,
      recommendedReason: nextPick?.reason ?? null,
    },
    domains,
  };
}

/**
 * Automatically derives a structured 3-level Feature Tree (L1 Domain -> L2 Module -> L3 Atomic Slices)
 * with baseline 7-State Zero-Stub Micro-Spec Cards for any third-party registered repository from
 * tracked file paths (`apps/*`, `packages/*`, `src/features/*`, `src/*`, `internal/*`, `cmd/*`, `lib/*`, etc.).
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
      files: string[];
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
      existing.files.push(clean);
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
        files: [clean],
      });
    }
  }

  const sorted = Array.from(buckets.values())
    .sort((a, b) => b.files.length - a.files.length || a.nodeKey.localeCompare(b.nodeKey))
    .slice(0, 12);

  if (sorted.length === 0) {
    const fallbackSpec = sanitizeFeatureMicroSpecCard(
      {
        cardId: 'S-1.1',
        batchId: 'core.main-workspace',
        sliceNodeKey: 'core.main-workspace',
        title: `${projectName} 主功能链路`,
        surfaceKind: 'backend_state',
        scenarios: ['核心主路径边界健壮性、错误处理与回归测试覆盖'],
        nonGoals: ['不改动无关第三方依赖配置'],
        thresholdsAndErrors: ['异常输入与网络抖动返回结构化可恢复错误，绝不崩溃进程'],
        source: 'ai_synthesized',
      },
      {
        cardId: 'S-1.1',
        batchId: 'core.main-workspace',
        sliceNodeKey: 'core.main-workspace',
        title: `${projectName} 主功能链路`,
        surfaceKind: 'backend_state',
        source: 'ai_synthesized',
      },
    );
    return [
      {
        nodeKey: 'core.main-workspace',
        parentNodeKey: null,
        depth: 2,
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
        microSpec: fallbackSpec,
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
    const surfaceKind: MicroSpecSurfaceKind = item.isUi
      ? 'fullstack_ui'
      : item.isHostOrCli
        ? 'host_runtime'
        : 'backend_state';

    // Derive L3 sub-clusters when an L2 module has >= 4 files across >= 2 sub-paths/stems
    const subClusters = new Map<string, { label: string; paths: Set<string>; count: number }>();
    if (item.files.length >= 4) {
      for (const f of item.files) {
        const rel = f.startsWith(item.prefix) ? f.slice(item.prefix.length) : f;
        const segs = rel.split('/').filter(Boolean);
        if (segs.length === 0) continue;
        let clusterKey: string;
        let clusterPath: string;
        let label: string;
        if (segs.length >= 2) {
          clusterKey = segs[0]!.toLowerCase();
          clusterPath = `${item.prefix}${segs[0]}/`;
          label = `${item.title} · ${segs[0]}`;
        } else {
          const stem = segs[0]!
            .replace(/\.(?:test|spec)\.[a-z0-9]+$/i, '')
            .replace(/\.[a-z0-9]+$/i, '')
            .toLowerCase();
          clusterKey = stem || 'core';
          clusterPath = f;
          label = `${item.title} · ${stem || segs[0]}`;
        }
        const cur = subClusters.get(clusterKey);
        if (cur) {
          cur.paths.add(clusterPath);
          cur.count += 1;
        } else {
          subClusters.set(clusterKey, { label, paths: new Set([clusterPath]), count: 1 });
        }
      }
    }

    const validSubClusters =
      subClusters.size >= 2
        ? Array.from(subClusters.entries())
            .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
            .slice(0, 4)
        : [];

    const l2Card =
      validSubClusters.length === 0
        ? sanitizeFeatureMicroSpecCard(
            {
              cardId: `S-${dOrder}.${nOrder}`,
              batchId: item.nodeKey,
              sliceNodeKey: item.nodeKey,
              title: item.title,
              surfaceKind,
              scenarios: [
                `验证 \`${item.prefix}\` 主路径与异常折返边界`,
                item.isUi
                  ? '桌面与移动端 320px/375px 交互无溢出，空态/错态可恢复'
                  : '并发与错误恢复幂等，无资源泄漏',
              ],
              nonGoals: ['不越界重构无关业务域'],
              thresholdsAndErrors: ['首轮 ② 方案 Agent 将基于源码补全具体数值阈值与错误码映射'],
              source: 'ai_synthesized',
            },
            {
              cardId: `S-${dOrder}.${nOrder}`,
              batchId: item.nodeKey,
              sliceNodeKey: item.nodeKey,
              title: item.title,
              surfaceKind,
              source: 'ai_synthesized',
            },
          )
        : null;

    result.push({
      nodeKey: item.nodeKey,
      parentNodeKey: null,
      depth: 2,
      domainKey: item.domainKey,
      domainTitle: item.domainTitle,
      domainOrder: dOrder,
      nodeOrder: nOrder,
      title: item.title,
      description: `自动推导的功能模块（覆盖 \`${item.prefix}\` 下约 ${item.files.length} 个源文件）`,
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
      microSpec: l2Card,
    });

    if (validSubClusters.length >= 2 && result.length + validSubClusters.length <= 44) {
      validSubClusters.forEach(([subKey, cluster], idx) => {
        const subSlug = subKey.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `slice-${idx + 1}`;
        const sliceNodeKey = `${item.nodeKey}.${subSlug}`;
        const cardId = `S-${dOrder}.${nOrder}.${idx + 1}`;
        const slicePaths = Array.from(cluster.paths).slice(0, 6);
        const siblingNames = validSubClusters
          .filter(([k]) => k !== subKey)
          .map(([, other], j) => `${other.label} (${j + 1})`);
        const sliceSpec = sanitizeFeatureMicroSpecCard(
          {
            cardId,
            batchId: item.nodeKey,
            sliceNodeKey,
            title: cluster.label,
            surfaceKind,
            scenarios: [
              `穿透校验 \`${slicePaths[0]}\` 核心场景及边界异常恢复`,
              item.isUi
                ? '确认交互状态完备、零假按钮且窄屏无溢出'
                : '确认状态一致性、异常回滚与模块定向快测覆盖',
            ],
            nonGoals:
              siblingNames.length > 0
                ? [`不越界改动同模块邻卡职责：${siblingNames.slice(0, 3).join(' / ')}`]
                : ['不修改无关模块'],
            thresholdsAndErrors: [
              '由 ② 方案 Agent 基于实际源码细化超时、上限与 ErrorCode 恢复路径并回写落库',
            ],
            siblingInvariants: siblingNames.map(
              (sn) => `保持与同模块邻卡 ${sn} 的接口契约兼容，严禁破坏其现有行为`,
            ),
            source: 'ai_synthesized',
          },
          {
            cardId,
            batchId: item.nodeKey,
            sliceNodeKey,
            title: cluster.label,
            surfaceKind,
            source: 'ai_synthesized',
          },
        );
        result.push({
          nodeKey: sliceNodeKey,
          parentNodeKey: item.nodeKey,
          depth: 3,
          domainKey: item.domainKey,
          domainTitle: item.domainTitle,
          domainOrder: dOrder,
          nodeOrder: idx + 1,
          title: cluster.label,
          description: `自动推导的 L3 原子能力切片（覆盖 \`${slicePaths.join(', ')}\` 下 ${cluster.count} 个文件）`,
          sourceKind: 'synthesized',
          defaultTrack: item.isUi ? 'ui_review_card' : 'auto_fix',
          webPaths: item.isUi ? slicePaths : [],
          cloudPaths: !item.isUi && !item.isHostOrCli ? slicePaths : [],
          hostPaths: item.isHostOrCli ? slicePaths : [],
          testSuites: [],
          userScenarios: sliceSpec.scenarios,
          microSpec: sliceSpec,
        });
      });
    }
  }

  return result;
}

export function mapFeatureNodeToAuditDimensionSlug(
  node: Pick<ProjectFeatureNodeView, 'domainKey' | 'defaultTrack' | 'hostPaths' | 'webPaths'> &
    Partial<Pick<ProjectFeatureNodeView, 'cloudPaths' | 'microSpec'>>,
): string {
  const nonFrontend = isNonFrontendFeatureSlice(
    {
      webPaths: node.webPaths,
      cloudPaths: node.cloudPaths ?? [],
      hostPaths: node.hostPaths,
      microSpec: node.microSpec ?? null,
    },
    node.microSpec ?? null,
  );
  if (nonFrontend) {
    if (node.hostPaths.length > 0) return 'host-adapters-safety';
    if (node.domainKey === 'evolution-governance') return 'tests-and-memory-hygiene';
    if (node.domainKey === 'orchestration-workflows-git') return 'detail-and-boundary-completeness';
    return 'cloud-reliability';
  }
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
