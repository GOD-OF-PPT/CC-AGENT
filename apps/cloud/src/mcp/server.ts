import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  HARNESS_KINDS,
  type AttachmentPayload,
  type CLIProbeInfo,
  type HarnessKind,
  type McpToolCallCommand,
  type McpToolResultPayload,
  type ModelCatalogEntry,
  type PermissionLevel,
  type WorktreeMode,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray, isNull, isNotNull, or } from 'drizzle-orm';
import type { ApprovalService } from '../approvals/routes.js';
import { recordAudit } from '../audit/service.js';
import type { AutomationMode, AutomationScheduler } from '../automations/routes.js';
import type { ImageCapabilityService } from '../capabilities/image.js';
import type { ModelChannelService } from '../channels/service.js';
import { clampEffortForModel, evaluateSwitchPreflight, normalizeWorkspacePathForCompare } from '../context/preflight.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
  automations,
  executorSwitches,
  externalSessions,
  hostEvents,
  hosts,
  modelCatalogs,
  modelChannels,
  projects,
  quotaStates,
  sessionMessages,
  sessions,
  supervisorNotes,
  taskHandoffContracts,
  taskPlans,
  tasks,
  threadQueueItems,
  type ChannelModelDef,
  type CrossSessionMessageMeta,
  type HarnessThreadAnchor,
  type ModelChannelRow,
  type ProjectRow,
  type SessionMessageRow,
  type TaskHandoffContractRow,
  type TaskPlanRow,
  type TaskRow,
} from '../db/schema.js';
import type { ExternalSessionService } from '../external/routes.js';
import { redactSecrets } from '../external/transcript.js';
import type { GithubService } from '../github/routes.js';
import type { GoalEngine } from '../goals/engine.js';
import type { HostHub } from '../hosts/hub.js';
import { isAutonomousL5SessionContext } from '../learning/rsiKernel.js';
import type { LearningAndEvolutionService } from '../learning/service.js';
import { deserializeCatalog, type ModelCatalogService } from '../models/routes.js';
import type { PushService } from '../push/service.js';
import {
  isSideChannelSessionRole,
  isSystemWakeupQueueRow,
  lookupHarnessAnchor,
  type SessionService,
} from '../sessions/service.js';
import { coalesceTaskEventsForWire, sortAndFilterTaskEvents } from '../sessions/wireProjection.js';
import type { TaskService } from '../tasks/service.js';
import {
  dedupeRoleBindings,
  isHarnessInstalledOnHost,
  resolveLiveHarnessModel,
  STANDARD_ROLES,
  TeamTemplateNotFoundError,
  type RoleBinding,
  type StandardRole,
  type TeamService,
} from '../teams/routes.js';

export interface PlanStepItem {
  stepNo: number;
  title: string;
  role: StandardRole;
  goal: string;
  harness?: HarnessKind;
  channelId?: string | null;
  model?: string;
  effort?: string;
  dependsOn: number[];
  designArtifactId?: string;
  subtaskId?: string | null;
  status?: 'pending' | 'dispatching' | 'dispatched' | 'completed' | 'failed';
  dispatchError?: string;
  reservedAt?: number;
}

export function validatePlanGraph(steps: Partial<PlanStepItem>[]): void {
  if (!steps.length) throw new Error('Plan requires at least one step');
  const graph = new Map<number, number[]>();
  steps.forEach((step, index) => {
    if (!step || typeof step !== 'object') throw new Error('Invalid plan step');
    const no = step.stepNo === undefined ? index + 1 : step.stepNo;
    if (!Number.isSafeInteger(no) || no <= 0 || graph.has(no)) throw new Error('Invalid or duplicate stepNo: ' + no);
    const deps = step.dependsOn === undefined ? [] : step.dependsOn;
    if (!Array.isArray(deps) || new Set(deps).size !== deps.length ||
        deps.some(d => !Number.isSafeInteger(d) || d <= 0 || d === no)) {
      throw new Error('Invalid or duplicate dependency for step ' + no);
    }
    graph.set(no, deps);
  });
  const visiting = new Set<number>();
  const done = new Set<number>();
  function visit(no: number) {
    if (done.has(no)) return;
    if (visiting.has(no)) throw new Error('Dependency cycle at step ' + no);
    const deps = graph.get(no);
    if (!deps) throw new Error('Missing dependency step ' + no);
    visiting.add(no);
    deps.forEach(visit);
    visiting.delete(no);
    done.add(no);
  }
  for (const no of graph.keys()) visit(no);
}

function nextVersion(previous?: Date): Date {
  return new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));
}

function checkPlanVersion(plan: TaskPlanRow, expected: string, status = 'pending_review') {
  if (plan.status !== status || plan.updatedAt.toISOString() !== expected) {
    throw new Error('PLAN_CONFLICT: 计划版本或状态已变更，请刷新后重试');
  }
}

export const HANDOFF_DISPOSAL_POLICIES = [
  'merge_push_deploy',
  'merge_and_push',
  'merge',
  'commit',
  'create_pr',
  'require_human_approval',
  'report_only',
] as const;

export type HandoffDisposalPolicy = (typeof HANDOFF_DISPOSAL_POLICIES)[number];

export const DEFAULT_HANDOFF_DISPOSAL_POLICY: HandoffDisposalPolicy = 'merge_push_deploy';
export const DEFAULT_HANDOFF_MAX_ROUNDS = 5;
const MAX_SETTLE_DEDUP_KEYS = 512;

const DISPOSAL_POLICY_PRIVILEGE: Record<HandoffDisposalPolicy, number> = {
  report_only: 0,
  require_human_approval: 1,
  commit: 2,
  create_pr: 3,
  merge: 4,
  merge_and_push: 5,
  merge_push_deploy: 6,
};

export interface AcceptanceFindingItem {
  file?: string;
  line?: number;
  severity?: 'P0' | 'P1' | 'P2';
  detail: string;
}

export interface McpCallContext {
  hostId?: string;
  taskId?: string;
  sessionId?: string;
  cwd?: string;
  actor?: string;
}

function requireOwned<T extends { hostId: string }>(hostId: string | undefined, row: T | undefined, kind: string): T {
  if (!row) throw new Error(`RESOURCE_NOT_FOUND: ${kind} not found`);
  if (hostId && row.hostId !== hostId) {
    throw new Error(`HOST_BOUNDARY: ${kind} is not owned by the authenticated host`);
  }
  return row;
}

function assertMcpExecutor(args: { harness?: unknown; model?: unknown }): void {
  if (args.model != null && (typeof args.model !== 'string' || !args.model.trim())) {
    throw new Error('MODEL_NOT_FOUND: expected a model ID from list_agents.');
  }
  if (args.harness != null && !(HARNESS_KINDS as readonly unknown[]).includes(args.harness)) {
    throw new Error('RESOURCE_NOT_FOUND: unknown harness. Call list_agents.');
  }
}

function parseMcpRole(value: unknown): StandardRole | undefined {
  if (value === undefined) return undefined;
  const role = STANDARD_ROLES.find((candidate) => candidate === value);
  if (!role) throw new Error(`INVALID_ROLE: expected one of ${STANDARD_ROLES.join(', ')}`);
  return role;
}

function publicClis(clis: unknown[]) {
  return (clis as CLIProbeInfo[])
    .filter((cli) => cli?.kind)
    .map(({ kind, installed, version, credentialPresent }) => ({ kind, installed, version, credentialPresent }));
}

export interface SupervisorToolHandler {
  handleTool(
    action: 'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone',
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<Record<string, unknown>>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
  };
}

export const MCP_SERVER_INSTRUCTIONS = [
  '当前会话运行在 CC-AGENT 多订阅跨引擎协同平台中，已连接 `cc_agent` MCP 编排服务。',
  '宿主机除当前 CLI 自身订阅外，还可同时挂载其他官方原生订阅（`claude` Claude Code、`codex` OpenAI Codex、`antigravity` Google Antigravity、`droid` Factory Droid、`dsh` DeepSeek CLI）以及多账号订阅（如 Factory `fk-...`）和自定义 API 模型渠道（`model_channels`）。',
  '重要规则：当用户询问「其他订阅/账号下有哪些可用模型」或要求「新开会话 / 派发任务使用另一个订阅或渠道下的模型」时，切勿局限于当前 CLI 内置的同订阅子代理（例如 Codex 内置的 `spawn_agent` / `create_thread` 仅能访问当前单一订阅），必须：',
  '1. 先调用 `list_agents` 获取宿主机全部可用订阅、多账号/自定义渠道、各订阅下的真实模型目录（`subscriptions` / `nativeCatalogs` / `customChannels`）、当前会话所属订阅（`currentSession`）与实时剩余额度；',
  '2. 再调用 `dispatch`（新开子任务会话，完成后自动回调唤醒当前会话）或 `create_task`（新开完全独立并行的托管会话并自动下发首轮任务指令），传入目标 `harness`、`channelId`（多账号/自定义渠道必填，原生官方订阅传 `"native"` 或省略）与 `model`（及可选 `effort`）。',
  '3. 经验沉淀与自进化：执行 `/learn` 或完成问题修复后，可调用 `list_learnings`、`inspect_learning_signals`、`record_learning` 沉淀跨引擎规范（`AGENTS.md` 自动同步 `CLAUDE.md` 与 `GEMINI.md`）或便携技能（`.agents/skills/<slug>/SKILL.md`）；若在任意会话发现 CC-AGENT 平台自身缺陷，可调用 `report_issue_to_resident` 投递给常驻问题反馈与自进化会话。',
].join('\n');

const NATIVE_HARNESSES: readonly HarnessKind[] = ['claude', 'codex', 'antigravity', 'droid', 'dsh'];
const SUPPORTED_CHANNEL_CARRIER_HARNESSES = new Set<HarnessKind>(['codex', 'claude', 'droid', 'dsh']);

const NATIVE_SUBSCRIPTION_TITLES: Record<string, string> = {
  claude: 'Claude Code 官方订阅',
  codex: 'OpenAI Codex 官方订阅',
  antigravity: 'Google Antigravity 官方订阅',
  droid: 'Factory Droid 官方订阅',
  dsh: 'DeepSeek CLI (DSH) 订阅',
};

const FALLBACK_DEFAULT_MODEL_BY_HARNESS: Record<HarnessKind, { model: string; effort: string }> = {
  codex: { model: 'gpt-5.4', effort: 'high' },
  claude: { model: 'opus', effort: 'high' },
  antigravity: { model: 'gemini-4-carbon-high', effort: 'high' },
  droid: { model: 'claude-opus-4-6', effort: 'high' },
  dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
  pty: { model: '', effort: '' },
};

const FALLBACK_CATALOG_MODELS_BY_HARNESS: Record<string, ModelCatalogEntry[]> = {
  codex: [
    {
      id: 'gpt-5.4',
      displayName: 'GPT-5.4',
      provider: 'openai',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: true,
    },
  ],
  claude: [
    {
      id: 'opus',
      displayName: 'Claude Opus (Alias)',
      provider: 'anthropic',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: true,
    },
    {
      id: 'sonnet',
      displayName: 'Claude Sonnet (Alias)',
      provider: 'anthropic',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
    },
    {
      id: 'haiku',
      displayName: 'Claude Haiku (Alias)',
      provider: 'anthropic',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsImageInput: true,
    },
  ],
  antigravity: [
    {
      id: 'gemini-4-carbon-high',
      displayName: 'Gemini 4 Carbon (High)',
      provider: 'google',
      efforts: ['high'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: true,
    },
    {
      id: 'gemini-4-neon-xhigh',
      displayName: 'Gemini 4 Neon (XHigh)',
      provider: 'google',
      efforts: ['xhigh'],
      defaultEffort: 'xhigh',
      supportsImageInput: true,
    },
    {
      id: 'claude-opus-5-5-high',
      displayName: 'Claude Opus 5.5 (High)',
      provider: 'anthropic',
      efforts: ['high'],
      defaultEffort: 'high',
      supportsImageInput: true,
    },
  ],
  droid: [
    {
      id: 'claude-opus-4-6',
      displayName: 'Opus 4.6',
      provider: 'anthropic',
      efforts: ['off', 'low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: true,
    },
    {
      id: 'claude-sonnet-4-6',
      displayName: 'Sonnet 4.6',
      provider: 'anthropic',
      efforts: ['off', 'low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
    },
    {
      id: 'gpt-5.4',
      displayName: 'GPT-5.4',
      provider: 'openai',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsImageInput: true,
    },
  ],
  dsh: [
    {
      id: 'deepseek-official/deepseek-v4-flash',
      displayName: 'DeepSeek V4 Flash',
      provider: 'deepseek-official',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: true,
    },
    {
      id: 'deepseek-official/deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      provider: 'deepseek-official',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      supportsImageInput: true,
    },
  ],
};

function extractSafeQuotaAccountMeta(detailJson: unknown): Record<string, unknown> | null {
  if (!detailJson || typeof detailJson !== 'object') return null;
  const d = detailJson as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['accountEmail', 'planType', 'accountType', 'workspaceName', 'orgName', 'channelId', 'channelName']) {
    if (typeof d[key] === 'string' && d[key].trim()) {
      out[key] = d[key].trim();
    }
  }
  const win5h =
    typeof d.window5hPercent === 'number' && Number.isFinite(d.window5hPercent)
      ? d.window5hPercent
      : typeof d.primaryUsedPercent === 'number' && Number.isFinite(d.primaryUsedPercent)
        ? d.primaryUsedPercent
        : null;
  if (win5h !== null) out.window5hPercent = win5h;
  const weekly =
    typeof d.weeklyPercent === 'number' && Number.isFinite(d.weeklyPercent)
      ? d.weeklyPercent
      : typeof d.secondaryUsedPercent === 'number' && Number.isFinite(d.secondaryUsedPercent)
        ? d.secondaryUsedPercent
        : null;
  if (weekly !== null) out.weeklyPercent = weekly;
  if (d.factoryPools && typeof d.factoryPools === 'object') {
    const fp = d.factoryPools as Record<string, unknown>;
    const pickPool = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return null;
      const p = raw as Record<string, unknown>;
      return {
        ...(typeof p.effectiveUsedPct === 'number' ? { effectiveUsedPct: p.effectiveUsedPct } : {}),
        ...(typeof p.exhausted === 'boolean' ? { exhausted: p.exhausted } : {}),
        ...(typeof p.warning === 'boolean' ? { warning: p.warning } : {}),
        ...(typeof p.primaryResetAt === 'string' && p.primaryResetAt ? { resetAt: p.primaryResetAt } : {}),
      };
    };
    const std = pickPool(fp.standard);
    const core = pickPool(fp.core);
    if (std || core) {
      out.factoryPools = { ...(std ? { standard: std } : {}), ...(core ? { core } : {}) };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

type ResolvedChannelRef =
  | { kind: 'omitted' }
  | { kind: 'native'; nativeHarness?: HarnessKind }
  | {
      kind: 'channel';
      row: ModelChannelRow;
      carrierHarness: HarnessKind;
      models: ChannelModelDef[];
      defaultModel: string;
      defaultEffort: string;
    };

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'list_agents',
    description:
      '列出当前宿主机所有可用订阅与模型目录：包含 Claude Code、Codex、Antigravity、Factory Droid、DSH 等各官方原生订阅已探测到的真实模型清单（subscriptions / nativeCatalogs）、Factory 多订阅账号与自定义 API 渠道的模型清单（customChannels）、当前会话所属订阅（currentSession）、各订阅实时剩余额度与账号套餐信息及团队角色映射。凡用户询问其他订阅/账号下的可用模型，或要求跨订阅/换模型新开会话下发任务时，必须优先调用此工具（勿局限于当前 CLI 内置单订阅视图）。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { hostId: { type: 'string' }, teamTemplateId: { type: 'string' } },
    },
  },
  {
    name: 'list_hosts',
    description: '列出已配对宿主机在线状态、默认克隆目录及并发配额。',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'submit_plan',
    description: '编排者提交多步骤任务拆解计划，默认进入「计划待确认」(plan_review) 等待用户审批确认。',
    inputSchema: {
      type: 'object',
      required: ['steps'],
      properties: {
        taskId: { type: 'string' },
        requireApproval: { type: 'boolean' },
        expectedUpdatedAt: { type: 'string', description: 'Use the exact revision returned by PLAN_REJECTED. Revised plans always require review.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title', 'role', 'goal'],
            properties: {
              stepNo: { type: 'integer' },
              title: { type: 'string' },
              role: { type: 'string', enum: [...STANDARD_ROLES] },
              goal: { type: 'string' },
              harness: { type: 'string', enum: [...HARNESS_KINDS] },
              channelId: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'integer' } },
              designArtifactId: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'create_task',
    description:
      '在当前项目（省略 projectId 时自动沿用当前会话所属项目）新开一个完全独立并行的托管会话并下发任务，支持指定任意其他官方订阅引擎（harness：claude / codex / antigravity / droid / dsh）、多账号订阅或自定义渠道（channelId，支持 ID/slug/名称，原生订阅传 "native" 或省略）及该订阅下的模型（model / effort）。传入 description（或 prompt）后将自动启动新会话执行该任务；若需作为子任务并在完成后自动回调唤醒当前会话，请改用 dispatch。',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        projectId: { type: 'string', description: '目标项目 ID（省略时自动沿用当前会话所属项目）。' },
        title: { type: 'string', description: '新会话标题。' },
        description: {
          type: 'string',
          description: '下发给新会话的首轮任务指令（非空时创建后立即自动启动新会话执行）。',
        },
        prompt: {
          type: 'string',
          description: 'description 的别名：下发给新会话的首轮任务指令。',
        },
        harness: {
          type: 'string',
          enum: [...HARNESS_KINDS],
          description: '目标订阅 CLI 引擎（claude / codex / antigravity / droid / dsh）。',
        },
        channelId: {
          type: 'string',
          description: '目标多订阅账号或自定义渠道 ID / slug（原生官方订阅传 "native" 或省略）。',
        },
        model: {
          type: 'string',
          description: '目标订阅或渠道下的模型 ID（省略时自动选取目标订阅/渠道的默认模型）。',
        },
        effort: {
          type: 'string',
          description: '推理强度（如 low / medium / high / xhigh / max）。',
        },
        worktreeMode: {
          type: 'string',
          enum: ['worktree', 'main_dir'],
          description: '工作区模式（默认 worktree 隔离分支；共享主目录传 main_dir）。',
        },
        role: { type: 'string', enum: [...STANDARD_ROLES] },
        teamTemplateId: { type: 'string' },
      },
    },
  },
  {
    name: 'dispatch',
    description:
      '新开子任务会话并非阻塞下发任务至隔离 worktree 或指定目录（子任务完成后自动 resume 唤醒当前会话汇报结果），支持跨订阅显式指定任意其他官方订阅引擎（harness）、多账号/自定义渠道（channelId）及该订阅下的模型（model / effort）；也可省略模型参数按团队角色（role，默认 implementer）或已切换主控引擎自动匹配。立即返回 subtaskId。',
    inputSchema: {
      type: 'object',
      required: ['title', 'goal'],
      properties: {
        parentTaskId: { type: 'string' },
        role: {
          type: 'string',
          enum: [...STANDARD_ROLES],
          description: '子任务角色（可选，默认 implementer）。',
        },
        title: { type: 'string', description: '子任务会话标题。' },
        goal: { type: 'string', description: '下发给新开子会话的完整任务目标与指令。' },
        harness: {
          type: 'string',
          enum: [...HARNESS_KINDS],
          description: '目标订阅 CLI 引擎（claude / codex / antigravity / droid / dsh）。',
        },
        channelId: {
          type: 'string',
          description: '目标多订阅账号或自定义渠道 ID / slug（原生官方订阅传 "native" 或省略）。',
        },
        model: {
          type: 'string',
          description: '目标订阅或渠道下的模型 ID（省略时自动选取目标订阅/渠道的默认模型）。',
        },
        effort: {
          type: 'string',
          description: '推理强度（如 low / medium / high / xhigh / max）。',
        },
        worktreeMode: { type: 'string', enum: ['worktree', 'main_dir'] },
        cwd: { type: 'string' },
        designArtifactId: { type: 'string' },
        stepNo: { type: 'integer' },
      },
    },
  },
  {
    name: 'list_external_sessions',
    description: '列出当前宿主机上已扫描到的本地外部 CLI 历史会话（如 Codex 子线程 UUID、标题、工作目录与已接管任务 ID）。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        externalId: { type: 'string' },
        harness: { type: 'string', enum: [...HARNESS_KINDS] },
        cwd: { type: 'string' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'takeover_external_session',
    description:
      '将宿主机上已有的外部 CLI 子会话（如原 Codex 子线程 UUID Main 39 / Main 50）原地跨引擎接管至指定或当前主控引擎（如 Antigravity）继续执行，自动导入历史上下文账本并桥接 MCP/Skill，子回合完成后自动唤醒主控会话（零原引擎额度消耗）。',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        externalId: { type: 'string' },
        externalSessionId: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        harness: { type: 'string', enum: [...HARNESS_KINDS] },
        channelId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        role: { type: 'string', enum: [...STANDARD_ROLES] },
        linkAsSubtask: { type: 'boolean' },
      },
    },
  },
  {
    name: 'send_task_message',
    description:
      '向已创建或已接管的子任务会话发送后续指令；若主控已跨引擎切换（如切至 Antigravity）且子任务仍在旧引擎，默认自动将子任务同步切换至主控引擎继续执行。',
    inputSchema: {
      type: 'object',
      required: ['targetTaskId', 'prompt'],
      properties: {
        targetTaskId: { type: 'string' },
        prompt: { type: 'string' },
        harness: { type: 'string', enum: [...HARNESS_KINDS] },
        channelId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        autoAlignHarness: { type: 'boolean' },
      },
    },
  },
  {
    name: 'wait_result',
    description: '短超时查询或等待子任务状态与最新回复摘要（上限 10 秒，严禁长阻塞；长任务依赖事件驱动 resume 唤醒）。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' }, timeoutMs: { type: 'integer' } },
    },
  },
  {
    name: 'get_diff',
    description: '获取指定任务隔离 worktree 的结构化 Git Diff 摘要与变更文件。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'get_artifact',
    description: '读取指定任务 `.agents/task/` 下的协作产物文件（如 ledger.md、plan.md、review.md、handoff.md、supervisor.md）。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['taskId', 'name'],
      properties: { taskId: { type: 'string' }, name: { type: 'string' } },
    },
  },
  {
    name: 'ask_human',
    description: '向用户发起人工确认或决策请求并推送 Web Push 通知。',
    inputSchema: {
      type: 'object',
      required: ['question'],
      properties: { taskId: { type: 'string' }, question: { type: 'string' } },
    },
  },
  {
    name: 'generate_image',
    description: '调用 Codex 内置图像生成工具生成 UI 设计稿并保存到 `.agents/task/assets/`（零外部 API Key）。',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        taskId: { type: 'string' },
        prompt: { type: 'string' },
        size: { type: 'string' },
        n: { type: 'integer' },
        refs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'edit_image',
    description: '调用 Codex 内置图像工具对既有设计稿进行局部/整体修改。',
    inputSchema: {
      type: 'object',
      required: ['imagePath', 'prompt'],
      properties: {
        taskId: { type: 'string' },
        imagePath: { type: 'string' },
        prompt: { type: 'string' },
        maskPath: { type: 'string' },
      },
    },
  },
  {
    name: 'post_note',
    description: '监督者写入结构化进度笔记并同步至 `.agents/task/supervisor.md`。',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { taskId: { type: 'string' }, summary: { type: 'string' } },
    },
  },
  {
    name: 'request_changes',
    description: '监督者向指定角色（如 implementer）发出纠偏与返工指令。',
    inputSchema: {
      type: 'object',
      required: ['targetRole', 'summary'],
      properties: {
        taskId: { type: 'string' },
        targetRole: { type: 'string' },
        summary: { type: 'string' },
      },
    },
  },
  {
    name: 'pause_task',
    description: '监督者暂停异常或偏航中的任务会话。',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        taskId: { type: 'string' },
        summary: { type: 'string' },
        requiresConfirmation: { type: 'boolean' },
      },
    },
  },
  {
    name: 'escalate',
    description: '监督者将阻塞、死循环或连续失败升级上报给用户并推送 Web Push。',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { taskId: { type: 'string' }, summary: { type: 'string' } },
    },
  },
  {
    name: 'approve_milestone',
    description: '监督者确认阶段性里程碑验收通过。',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { taskId: { type: 'string' }, summary: { type: 'string' } },
    },
  },
  {
    name: 'create_schedule',
    description:
      '在 CC-AGENT 云端注册全局持久化定时器、单次延时唤醒或 24h+ 长任务防停守护（落盘 Postgres，跨对话回合、跨 CLI 空闲进程回收、跨服务重启持续生效；凡涉及跨回合定时巡检、N 分钟后自唤醒复查或长任务防停，必须使用此工具，切勿使用随子进程销毁的本地内存 schedule 或 shell sleep）。支持 wake_task（到点唤醒目标/当前会话，prompt 支持 {{TASK_SNAPSHOT:<taskId>}} 实时快照宏）、watchdog_task（防停守护目标会话，停在 review 时自动续跑直至输出 [WATCHDOG_DONE]）、task（定时新建独立任务）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['wake_task', 'watchdog_task', 'task', 'backlog_drain'],
          description:
            'wake_task（默认）：到点唤醒已有会话；watchdog_task：防停守护已有会话；task：到点新建独立任务；backlog_drain：到点按串行或并行模式自动修复项目功能树与问题池全部待修问题。',
        },
        targetTaskId: {
          type: 'string',
          description: '目标会话 ID（wake_task/watchdog_task 默认取当前会话 taskId）。',
        },
        projectId: { type: 'string', description: 'mode=task 或 mode=backlog_drain 时的目标项目 ID。' },
        drainMode: {
          type: 'string',
          enum: ['parallel', 'serial'],
          description: 'mode=backlog_drain 时的调度模式（parallel 并发互斥，serial 串行单路）。',
        },
        maxConcurrency: {
          type: 'integer',
          description: 'mode=backlog_drain 且 drainMode=parallel 时的并发沙箱上限（2 或 3）。',
        },
        name: { type: 'string', description: '定时器名称。' },
        cronExpr: {
          type: 'string',
          description: '标准 5 段 Cron 表达式（如 */30 * * * *、0 9 * * *）或 @once。',
        },
        delaySeconds: {
          type: 'integer',
          description: '一次性延时秒数（如 600 表示 10 分钟后触发一次并自动销毁）。',
        },
        runAt: {
          type: 'string',
          description: '一次性触发 ISO 时间戳（如 2026-12-19T10:00:00+08:00）。',
        },
        maxRuns: { type: 'integer', description: '最大触发次数（达到后自动停用）。' },
        timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai。' },
        prompt: {
          type: 'string',
          description: '触发时下发给目标会话的指令（可嵌入 {{TASK_SNAPSHOT:<taskId>}} 获取实时数据库快照）。',
        },
        offlinePolicy: { type: 'string', enum: ['queue', 'skip'] },
      },
    },
  },
  {
    name: 'list_schedules',
    description: '查询 CC-AGENT 云端全局持久化定时器、防停守护及近期触发记录。',
    inputSchema: {
      type: 'object',
      properties: {
        targetTaskId: { type: 'string', description: '按目标会话 ID 筛选。' },
        projectId: { type: 'string', description: '按项目 ID 筛选。' },
      },
    },
  },
  {
    name: 'delete_schedule',
    description: '删除 CC-AGENT 云端全局持久化定时器或关闭指定任务的防停守护。',
    inputSchema: {
      type: 'object',
      properties: {
        scheduleId: { type: 'string', description: '定时器 ID（auto_...）。' },
        targetTaskId: { type: 'string', description: '按目标会话 ID 筛选并删除对应模式的定时器。' },
        mode: { type: 'string', enum: ['wake_task', 'watchdog_task', 'task', 'backlog_drain'] },
      },
    },
  },
  {
    name: 'whoami_task',
    description:
      '查询当前会话自身绑定的 CC-AGENT 任务身份（taskId、sessionId、工作目录、分支）及当前挂载的跨会话移交验收契约与未读消息。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '可选当前工作目录路径（用于本地外部 CLI 自动匹配托管任务）。' },
      },
    },
  },
  {
    name: 'list_tasks',
    description:
      '搜索与列出 CC-AGENT 平台内已有的托管会话/任务（支持按标题关键词、分支、项目、状态筛选），用于跨会话通信或查找目标验收会话。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按会话标题、taskId、分支名或目录模糊搜索。' },
        projectId: { type: 'string' },
        hostId: { type: 'string' },
        status: { type: 'string' },
        role: { type: 'string' },
        includeSettled: { type: 'boolean', description: '是否包含已归档结项会话，默认 true。' },
        limit: { type: 'integer', description: '返回条数上限（默认 20，最大 50）。' },
      },
    },
  },
  {
    name: 'read_task_context',
    description:
      '跨会话只读读取指定任务（含隔离 worktree）的目标、进度账本 ledger.md、Git Diff 变更详情、最近对话摘要及指定源码文件内容，供独立验收会话审查。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: '目标会话 taskId。' },
        includeDiff: { type: 'boolean', description: '是否包含 Git Diff 文件变更摘要（默认 true）。' },
        includeLedger: { type: 'boolean', description: '是否包含 .agents/task/ledger.md 与 review.md（默认 true）。' },
        recentMessagesLimit: { type: 'integer', description: '读取最近消息条数（默认 6，上限 20）。' },
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          description: '需读取完整源码的相对文件路径列表（最多 10 个）。',
        },
      },
    },
  },
  {
    name: 'send_session_message',
    description:
      '向任意平级托管会话（或空闲外部会话）安全发送跨会话协作消息：绝不篡改对方会话的模型引擎或权限；若对方正忙自动进入其消息队列待回合结束唤醒，若对方空闲立即无状态 resume 唤醒，并自动附带发件人回信信封。',
    inputSchema: {
      type: 'object',
      required: ['targetTaskId', 'message'],
      properties: {
        targetTaskId: { type: 'string', description: '接收方会话 taskId（或外部会话 externalSessionId）。' },
        message: { type: 'string', description: '发送的协作消息正文。' },
        fromTaskId: { type: 'string', description: '可选显式指定发件方 taskId。' },
        attachMyContext: {
          type: 'boolean',
          description: '是否自动附带当前会话的分支、worktree、Diff 统计与回信指引（默认 true）。',
        },
        deliveryMode: {
          type: 'string',
          enum: ['auto', 'queue'],
          description: 'auto（默认）：目标空闲立即唤醒、目标忙碌自动排队；queue：仅入队不立即抢占。',
        },
      },
    },
  },
  {
    name: 'run_acceptance_check',
    description:
      '在被验收任务的隔离 worktree 中受控运行单测、类型检查、Lint 或构建等非破坏性验证命令（如 pnpm test、go test、npx tsc --noEmit），并返回退出码与完整输出，供独立验收会话实测核验。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'command'],
      properties: {
        taskId: { type: 'string', description: '被验收任务 taskId。' },
        command: { type: 'string', description: '非破坏性测试/构建命令（严禁包含删除、git push 等写操作）。' },
        timeoutSeconds: { type: 'integer', description: '超时秒数（默认 120，最大 300）。' },
      },
    },
  },
  {
    name: 'request_task_acceptance',
    description:
      '将当前任务移交另一会话执行独立验收与处置（cross-session acceptance & disposal）。支持：① 开工时以 triggerMode="on_turn_settle" 预登记完工自动移交契约，或完工时以 "immediate" 立即移交；② 未指定 reviewerTaskId（或传 "auto"）时自动新建独立交叉模型家族验收会话；③ 验收通过默认自动提交、合并、推送并部署（merge_push_deploy），不通过最多自动打回返工 5 轮。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceTaskId: { type: 'string', description: '被验收的源任务 ID（默认取当前会话）。' },
        reviewerTaskId: {
          type: 'string',
          description: '目标验收会话 taskId（或外部会话 ID；省略或传 "auto" 时自动新建独立交叉模型验收会话）。',
        },
        reviewerHarness: {
          type: 'string',
          enum: [...HARNESS_KINDS],
          description: '自动新建验收会话时的可选首选引擎。',
        },
        reviewerChannelId: {
          type: 'string',
          description: '自动新建验收会话时的可选目标订阅/自定义渠道 ID 或 slug。',
        },
        reviewerModel: { type: 'string', description: '自动新建验收会话时的可选模型。' },
        summary: { type: 'string', description: '本次已完成工作、自测结果与交接说明。' },
        criteria: { type: 'string', description: '验收标准与重点核查项。' },
        disposalPolicy: {
          type: 'string',
          enum: [...HANDOFF_DISPOSAL_POLICIES],
          description: '验收通过后的自动处置策略，默认 merge_push_deploy（自动提交、合并基准分支、推送远端并执行部署）。',
        },
        deployCommand: {
          type: 'string',
          description: '可选部署命令覆盖（默认读取项目 deployCommand 或仓库 cc-agent.yaml deploy 配置）。',
        },
        maxRounds: {
          type: 'integer',
          description: '最大自动打回返工轮数（默认 5 轮，超限自动熔断升级 ask_human）。',
        },
        triggerMode: {
          type: 'string',
          enum: ['immediate', 'on_turn_settle'],
          description: 'immediate（默认）：立即移交唤醒验收会话；on_turn_settle：登记完工契约，待当前回合结束时由平台自动打包移交。',
        },
      },
    },
  },
  {
    name: 'submit_acceptance_verdict',
    description:
      '验收会话提交最终验收裁决并触发自动处置：verdict="approved" 时按契约自动执行提交合并、git push 推送与部署（或创建 PR / 发起人工确认）；verdict="changes_requested" 时写入 review.md 并自动唤醒原会话返工（达 5 轮上限自动熔断转人工）；verdict="escalate" 时直接升级人工裁决。',
    inputSchema: {
      type: 'object',
      required: ['verdict', 'summary'],
      properties: {
        sourceTaskId: { type: 'string', description: '被验收源任务 taskId（省略时自动匹配当前验收会话关联的待审契约）。' },
        contractId: { type: 'string', description: '可选契约 ID（hc_...）。' },
        verdict: {
          type: 'string',
          enum: ['approved', 'changes_requested', 'escalate'],
          description: '验收结论：approved（通过并执行处置）、changes_requested（驳回打回原会话返工）、escalate（升级人工裁决）。',
        },
        summary: { type: 'string', description: '结构化验收报告结论与依据。' },
        findings: {
          type: 'array',
          description: '问题清单（驳回时必填具体文件路径、行号与修复要求）。',
          items: {
            type: 'object',
            required: ['detail'],
            properties: {
              file: { type: 'string' },
              line: { type: 'integer' },
              severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
              detail: { type: 'string' },
            },
          },
        },
        disposalAction: {
          type: 'string',
          enum: [...HANDOFF_DISPOSAL_POLICIES],
          description: '可选覆盖本次通过后的处置动作（默认沿用契约 disposalPolicy，即 merge_push_deploy）。',
        },
        commitMessage: { type: 'string', description: '合并/提交时使用的 Git Commit Message。' },
        prTitle: { type: 'string', description: 'disposalAction="create_pr" 时的 PR 标题。' },
        prBody: { type: 'string', description: 'disposalAction="create_pr" 时的 PR 描述。' },
        deployCommand: { type: 'string', description: '可选覆盖部署命令。' },
      },
    },
  },
  {
    name: 'update_goal_progress',
    description:
      '目标模式 (Goal Mode 2.0) 进度同步工具：按验收项 ID 更新 passes 状态并附上客观验证证据（evidence），或追加拆解后的子验收标准。禁止删除已有验收项；标记 passes=true 时必须填写非空 evidence。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选目标任务 ID（省略时默认当前会话任务）。' },
        criteriaUpdates: {
          type: 'array',
          description: '逐项更新验收标准的 passes 与客观 evidence（如测试结果、文件路径、命令退出码）。',
          items: {
            type: 'object',
            required: ['id', 'passes'],
            properties: {
              id: { type: 'string' },
              passes: { type: 'boolean' },
              evidence: { type: 'string' },
            },
          },
        },
        newCriteria: {
          type: 'array',
          description: '可选追加细化后的子验收标准。',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              passes: { type: 'boolean' },
              evidence: { type: 'string' },
            },
          },
        },
        note: { type: 'string', description: '可选当前阶段进展摘要。' },
      },
    },
  },
  {
    name: 'inspect_learning_signals',
    description:
      '只读扫描 CC-AGENT 平台近期运行遥测信号（失败任务、错误/限流/中断事件、用户纠偏反馈、跨会话验收驳回、待确认学习提案及本轮轮换审计维度），用于 `/learn` 提炼与定时全局自我优化扫描。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '目标项目 ID（省略时自动解析当前会话项目或 CC-AGENT 项目）。' },
        sinceHours: { type: 'integer', description: '回溯窗口小时数（默认 72，最大 720）。' },
        limit: { type: 'integer', description: '每类信号返回条数上限（默认 15，最大 50）。' },
      },
    },
  },
  {
    name: 'list_learnings',
    description:
      '列出 System 1 自进化记忆底座（persona_style / expression_defect / defect_guardrail / portable_skill）或项目专属记忆（project_rule / project_skill），用于执行 `/learn` 前去重、更新或精炼既有规范与技能。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'global', 'project'], description: '作用域：all（默认，返回全局+当前项目）、global（仅个人跨项目自进化底座）或 project（仅单项目）。' },
        category: { type: 'string', enum: ['persona_style', 'expression_defect', 'defect_guardrail', 'portable_skill', 'project_rule', 'project_skill'] },
        projectId: { type: 'string', description: '目标项目 ID（省略时默认当前会话项目或 CC-AGENT）。' },
        status: { type: 'string', enum: ['proposed', 'applied', 'archived'] },
        kind: { type: 'string', enum: ['rule', 'skill'] },
        query: { type: 'string', description: '按标题、slug、路径或内容关键词过滤。' },
      },
    },
  },
  {
    name: 'record_learning',
    description:
      '持久化一条提炼的经验（Rule 或 Skill）至双层记忆库；支持 scope="global"（System 1 自进化底座：个人风格/人类表达缺陷转译/工程盲区护栏/跨项目技能，apply=true 自动同步至在线宿主机 ~/.agents/）或 scope="project"（单项目规范/技能，自动同步 CLAUDE.md 与 GEMINI.md）。',
    inputSchema: {
      type: 'object',
      required: ['kind', 'title'],
      properties: {
        scope: { type: 'string', enum: ['global', 'project'], description: 'global（跨项目自进化记忆底座）或 project（单项目专属，默认）。' },
        category: { type: 'string', enum: ['persona_style', 'expression_defect', 'defect_guardrail', 'portable_skill', 'project_rule', 'project_skill'] },
        projectId: { type: 'string', description: '目标项目 ID（scope=project 时生效；省略默认当前会话项目或 CC-AGENT）。' },
        kind: { type: 'string', enum: ['rule', 'skill'], description: 'rule（通用约束/不变量）或 skill（多步流程/排障手册）。' },
        slug: { type: 'string', description: '唯一标识符（小写字母、数字、连字符）。' },
        title: { type: 'string', description: '简明经验标题。' },
        targetPath: {
          type: 'string',
          description: '目标路径（global 仅允许 .agents/rules/<slug>.md 或 .agents/skills/<slug>/SKILL.md；project 默认 AGENTS.md 或 .agents/...）。',
        },
        problemSummary: { type: 'string', description: '触发本次学习的问题或现象摘要。' },
        rootCause: { type: 'string', description: '定位到的根本原因。' },
        fixSummary: { type: 'string', description: '关键修复方案与防止复发的约定。' },
        contentMarkdown: {
          type: 'string',
          description:
            '写入目标文件的 Markdown。targetPath=AGENTS.md 时：以 `<coding_guidelines>`/`#` 开头视为完整文档并整体覆盖；否则视为规则片段，幂等合并进现有 AGENTS.md（绝不覆盖既有条目）。',
        },
        confidence: { type: 'integer', description: '置信度 10-99（默认 88）。' },
        apply: {
          type: 'boolean',
          description: 'false（默认）：仅登记待确认提案；true：立即写入/同步目标文件并刷新 Skills 目录。',
        },
        writeMode: {
          type: 'string',
          enum: ['auto', 'verify_on_disk', 'metadata_only'],
          description: 'auto（默认）：经 cc-host 安全写入并同步；verify_on_disk：本地已编辑文件后仅校验同步与刷新目录；metadata_only：仅更新云端账本。',
        },
        injectionTier: {
          type: 'string',
          enum: ['turn1_core', 'domain_triggered', 'on_demand_skill'],
          description: '上下文挂载层级：turn1_core（首轮必注）、domain_triggered（按领域/路径按需挂载）、on_demand_skill（按需技能）。',
        },
        triggerGlobs: {
          type: 'array',
          items: { type: 'string' },
          description: 'domain_triggered 挂载时的领域标签或路径片段（如 ["ui_pwa", "apps/web/"]）。',
        },
      },
    },
  },
  {
    name: 'manage_learning',
    description:
      '管理既有学习记忆条目的状态：支持单条或批量（ids，最多 25 条）归档（archive，归档全局条目时会同步清理宿主机 ~/.agents/ 对应文件）、立即应用生效（apply）或退回待确认提案（propose）。用于在巡检中发现误晋升、重复或过期记忆时当场清理闭环。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        id: { type: 'string', description: '单条 learning_items ID（lrn_...）。' },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '批量处理的 learning_items ID 列表（最多 25 条，与 id 至少提供其一）。',
        },
        action: {
          type: 'string',
          enum: ['archive', 'apply', 'propose'],
          description: 'archive（归档并清理全局宿主机文件）、apply（应用生效并同步）或 propose（转为待确认提案）。',
        },
        reason: { type: 'string', description: '可选审计说明（如：同仓双机误晋升清理）。' },
      },
    },
  },
  {
    name: 'consume_learning_episodes',
    description:
      '读取待提炼的清洗关联操作因果弧（action="list"），或在完成 `/learn` 沉淀后将对应物料标记为已转化或跳过（action="mark"）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'mark'] },
        episodeIds: { type: 'array', items: { type: 'string' }, description: 'action="mark" 时要标记的 episode ID 列表。' },
        status: { type: 'string', enum: ['distilled', 'skipped'], description: '默认 distilled。' },
        learningItemIds: { type: 'array', items: { type: 'string' }, description: '转化生成的 learning_items ID 列表。' },
        limit: { type: 'integer', description: 'action="list" 返回条数上限（默认 30）。' },
      },
    },
  },
  {
    name: 'report_issue_to_resident',
    description:
      '将使用过程中发现的 CC-AGENT 平台 Bug、报错或交互体验问题投递至常驻问题反馈与自进化会话（CC-AGENT 问题反馈与自进化管家）进行根因修复与 /learn 沉淀。',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string', description: '具体问题描述、复现步骤或错误现象。' },
        projectId: { type: 'string', description: '可选 CC-AGENT 项目 ID。' },
      },
    },
  },
];

export interface McpOrchestrationDeps {
  db: AppDb;
  hub: HostHub;
  taskService: TaskService;
  sessionService: SessionService;
  contextService: ContextService;
  imageService: ImageCapabilityService;
  teamService: TeamService;
  pushService: PushService;
  githubService?: GithubService;
  approvalService?: ApprovalService;
  externalService?: ExternalSessionService;
  automationScheduler?: AutomationScheduler;
  modelService?: ModelCatalogService;
  channelService?: ModelChannelService;
  learningService?: LearningAndEvolutionService;
}

export class McpOrchestrationService {
  private readonly deps: McpOrchestrationDeps;
  private supervisorHandler: SupervisorToolHandler | null = null;
  private goalEngine: GoalEngine | null = null;
  private learningService: LearningAndEvolutionService | null = null;
  private readonly settledSubtaskKeys = new Set<string>();
  private readonly settledHandoffKeys = new Set<string>();

  private rememberSettledKey(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    while (set.size > MAX_SETTLE_DEDUP_KEYS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
  private readonly activeVerdictContracts = new Set<string>();
  private readonly parentWakeChains = new Map<string, Promise<unknown>>();

  constructor(deps: McpOrchestrationDeps) {
    this.deps = deps;
    this.learningService = deps.learningService ?? null;
    this.deps.hub.setMcpCallHandler((hostId, cmd) => this.handleHostMcpCall(hostId, cmd));
    this.deps.sessionService.onTaskTurnSettled((info) => this.handleSubtaskTurnSettled(info));
    this.deps.sessionService.onTaskTurnSettled((info) => this.handleHandoffContractTurnSettled(info));
    if (this.deps.approvalService) {
      this.deps.approvalService.onCustomApprovalDecided((info) =>
        this.handleAcceptanceDisposalApproval(info),
      );
      this.deps.approvalService.onCustomApprovalDecided((info) =>
        this.handleAskHumanApproval(info),
      );
    }
  }

  setSupervisorHandler(handler: SupervisorToolHandler): void {
    this.supervisorHandler = handler;
  }

  setGoalEngine(engine: GoalEngine): void {
    this.goalEngine = engine;
  }

  setLearningService(service: LearningAndEvolutionService): void {
    this.learningService = service;
  }

  private async handleHostMcpCall(hostId: string, cmd: McpToolCallCommand): Promise<McpToolResultPayload> {
    try {
      const args =
        cmd.arguments && typeof cmd.arguments === 'object'
          ? (cmd.arguments as Record<string, unknown>)
          : {};
      const res = await this.callTool(cmd.tool, args, {
        hostId,
        taskId: cmd.taskId,
        sessionId: cmd.sessionId,
        actor: `host:${hostId}`,
      });
      return { ok: true, result: res };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async handleJsonRpc(
    body: unknown,
    ctx: McpCallContext = {},
  ): Promise<Record<string, unknown>> {
    const req = (body ?? {}) as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    const id = req.id ?? null;
    const method = req.method ?? '';

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'cc-agent-orchestrator', version: '0.5.0' },
            instructions: MCP_SERVER_INSTRUCTIONS,
          },
        };
      }

      if (method === 'notifications/initialized' || method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'cc/ackSubtaskEvents') {
        const caller = ctx.taskId || await this.resolveCallerTaskId(undefined, ctx);
        const params = req.params ?? {};
        if (!caller || caller !== params.taskId || typeof params.claimId !== 'string' ||
            !Array.isArray(params.eventIds) || !params.eventIds.every(id => typeof id === 'string')) {
          throw new Error('Invalid subtask receipt');
        }
        if (ctx.hostId) await this.assertHostScope(ctx.hostId, method, {}, ctx, caller);
        const acknowledged = await this.acknowledgeSubtaskEvents(caller, params.claimId, params.eventIds);
        return { jsonrpc: '2.0', id, result: { acknowledged } };
      }


      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOL_DEFINITIONS },
        };
      }

      if (method === 'tools/call') {
        const params = req.params ?? {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing tools/call params.name' },
          };
        }

        const out = await this.callTool(name, args, ctx);
        const callerTaskId =
          ctx.taskId || (await this.resolveCallerTaskId(undefined, ctx).catch(() => null)) || undefined;
        const piggyback = callerTaskId
          ? await this.claimSubtaskEvents(callerTaskId, name, ctx.sessionId).catch(() => null)
          : null;
        const finalOut = piggyback ? {
          ...out,
          pendingSubtaskEvents: piggyback.prompts,
          ...(piggyback.receipt ? {
            pendingSubtaskEventIds: piggyback.eventIds,
            subtaskReceipt: piggyback.receipt,
          } : {}),
        } : out;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(finalOut) }],
            structuredContent: finalOut,
            isError: false,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: (err as Error).message },
      };
    }
  }

  private async assertHostScope(
    hostId: string,
    tool: string,
    args: Record<string, unknown>,
    ctx: McpCallContext,
    effectiveId?: string,
  ): Promise<void> {
    const { db } = this.deps;
    const id = (key: string) => {
      const value = args[key];
      return typeof value === 'string' ? value.trim() : '';
    };
    const taskIds = new Set([
      ctx.taskId, effectiveId, id('parentTaskId'), id('sourceTaskId'), id('fromTaskId'),
      tool === 'send_session_message' ? '' : id('targetTaskId'),
    ].filter((value): value is string => Boolean(value)));
    if (taskIds.size) {
      const rows = await db.select({ id: tasks.id, hostId: tasks.hostId }).from(tasks)
        .where(inArray(tasks.id, [...taskIds]));
      for (const taskId of taskIds) {
        requireOwned(hostId, rows.find((t) => t.id === taskId), 'Task');
      }
    }
    // Resolve external IDs without taking over a session or cancelling a prior review.
    const peerId = tool === 'send_session_message' ? id('targetTaskId') : id('reviewerTaskId');
    const explicitReviewer = tool === 'request_task_acceptance' && !['auto', 'new'].includes(peerId.toLowerCase());
    if (peerId && (tool === 'send_session_message' || explicitReviewer)) {
      await this.lookupPeerTarget(peerId, hostId, true);
    }
    if (ctx.sessionId) {
      const [session] = await db.select({ hostId: sessions.hostId }).from(sessions)
        .where(eq(sessions.id, ctx.sessionId));
      if (session) requireOwned(hostId, session, 'Session');
    }
    if (id('projectId')) {
      const [project] = await db.select({ hostId: projects.hostId }).from(projects)
        .where(eq(projects.id, id('projectId')));
      requireOwned(hostId, project, 'Project');
    }
    if (id('hostId') && id('hostId') !== hostId) {
      const [host] = await db.select({ hostId: hosts.id, revokedAt: hosts.revokedAt }).from(hosts)
        .where(eq(hosts.id, id('hostId')));
      requireOwned(hostId, host?.revokedAt ? undefined : host, 'Host');
    }
    if (tool === 'delete_schedule' && id('scheduleId')) {
      const [schedule] = await db.select({ hostId: automations.hostId }).from(automations)
        .where(eq(automations.id, id('scheduleId')));
      requireOwned(hostId, schedule, 'Schedule');
    }
    if (tool === 'submit_acceptance_verdict' && id('contractId')) {
      const [contract] = await db.select({ hostId: taskHandoffContracts.hostId }).from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.id, id('contractId')));
      requireOwned(hostId, contract, 'Contract');
    }
  }

  private assertHostOnline(hostId: string): void {
    if (!this.deps.hub.isHostOnline(hostId)) {
      throw new Error('HOST_OFFLINE: target host is offline. Retry when it reconnects.');
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: McpCallContext = {},
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const explicitTaskArg =
      (typeof args.taskId === 'string' && args.taskId.trim()) ||
      (typeof args.sourceTaskId === 'string' && args.sourceTaskId.trim()) ||
      (typeof args.fromTaskId === 'string' && args.fromTaskId.trim()) ||
      '';
    const effectiveTaskId =
      (typeof args.taskId === 'string' && args.taskId.trim()) ||
      ctx.taskId ||
      (await this.resolveCallerTaskId(explicitTaskArg || undefined, ctx)) ||
      undefined;
    if (ctx.hostId) {
      await this.assertHostScope(ctx.hostId, toolName, args, ctx, effectiveTaskId);
    }
    if (toolName === 'dispatch' || toolName === 'create_task' || toolName === 'send_task_message') {
      assertMcpExecutor(args);
    }
    const actor = ctx.actor || 'mcp-orchestrator';

    switch (toolName) {
      case 'list_hosts': {
        const rows = await db.select().from(hosts).orderBy(desc(hosts.createdAt));
        return {
          hosts: rows
            .filter((h) => !h.revokedAt)
            .map((h) => ({
              id: h.id,
              name: h.name,
              os: h.os,
              arch: h.arch,
              online: !h.revokedAt && this.deps.hub.isHostOnline(h.id),
              maxConcurrentTasks: h.maxConcurrentTasks ?? null,
              clis: publicClis(h.clisJson),
            })),
        };
      }

      case 'list_agents': {
        const [selfTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        if (effectiveTaskId) requireOwned(ctx.hostId, selfTask, 'Task');
        const allHosts = (await db.select().from(hosts).orderBy(desc(hosts.createdAt))).filter(
          (h) => !h.revokedAt,
        );
        let resolvedHostId =
          (typeof args.hostId === 'string' && args.hostId.trim()) ||
          ctx.hostId ||
          selfTask?.hostId ||
          undefined;
        if (!resolvedHostId && allHosts.length > 0) {
          resolvedHostId =
            allHosts.find((h) => this.deps.hub.isHostOnline(h.id))?.id ?? allHosts[0]?.id;
        }
        const targetHost = allHosts.find((h) => h.id === resolvedHostId);
        if (resolvedHostId && !targetHost) throw new Error('RESOURCE_NOT_FOUND: Host not found');
        const targetHostOnline = Boolean(targetHost && this.deps.hub.isHostOnline(targetHost.id));
        let catalogRefreshError: string | null = null;
        if (resolvedHostId && targetHostOnline && this.deps.modelService) {
          try {
            await this.deps.modelService.ensureOnlineHostsPopulated(resolvedHostId);
          } catch (err) {
            catalogRefreshError = redactSecrets(
              err instanceof Error ? err.message : String(err ?? 'catalog refresh failed'),
            ).slice(0, 400);
          }
        }

        const explicitTplId =
          typeof args.teamTemplateId === 'string' && args.teamTemplateId.trim()
            ? args.teamTemplateId.trim()
            : undefined;
        const tplId =
          explicitTplId ??
          (selfTask?.teamTemplateId?.trim() ? selfTask.teamTemplateId.trim() : undefined);
        const [{ subscriptions, nativeCatalogs, enrichedCustomChannels, quotas }, tpl] = await Promise.all([
          this.readAgentCatalogs(targetHost, selfTask),
          this.deps.teamService.getTemplate(tplId),
        ]);
        const dedupedTeam = tpl
          ? dedupeRoleBindings((tpl.rolesJson ?? []) as RoleBinding[])
          : null;
        const staleRefresh = Boolean(catalogRefreshError);
        const exposedSubscriptions = staleRefresh
          ? subscriptions.map((s) => ({ ...s, available: false, stale: true }))
          : subscriptions;
        const exposedNativeCatalogs = staleRefresh
          ? nativeCatalogs.map((c) => ({ ...c, available: false, stale: true }))
          : nativeCatalogs;
        const exposedCustomChannels = staleRefresh
          ? enrichedCustomChannels.map((c) => ({ ...c, available: false, stale: true }))
          : enrichedCustomChannels;
        return {
          hostId: resolvedHostId ?? null,
          hostOnline: targetHostOnline,
          ...(catalogRefreshError ? { catalogRefreshError } : {}),
          currentSession: selfTask
            ? {
                taskId: selfTask.id,
                projectId: selfTask.projectId,
                hostId: selfTask.hostId,
                harness: selfTask.harness,
                channelId: selfTask.channelId ?? null,
                model: selfTask.model,
                effort: selfTask.effort,
              }
            : null,
          subscriptions: exposedSubscriptions,
          nativeCatalogs: exposedNativeCatalogs,
          harnesses: HARNESS_KINDS.filter((h) => h !== 'pty'),
          customChannels: exposedCustomChannels,
          teamTemplate:
            tpl && dedupedTeam
              ? {
                  id: tpl.id,
                  name: tpl.name,
                  roles: dedupedTeam.roles,
                  ...(dedupedTeam.duplicateRoles.length > 0
                    ? { duplicateRoles: dedupedTeam.duplicateRoles }
                    : {}),
                }
              : null,
          quotas: quotas.map((q) => {
            const meta = extractSafeQuotaAccountMeta(q.detailJson);
            return {
              hostId: q.hostId,
              harness: q.harness,
              modelKey: q.modelKey,
              usedPercent: q.usedPercent,
              status: q.status,
              resetAt: q.resetAt instanceof Date ? q.resetAt.toISOString() : q.resetAt,
              ...(meta ? { account: meta } : {}),
            };
          }),
          dispatchGuide:
            '如需使用其他订阅或渠道下的模型新开会话下发任务：① 需要子任务完成后自动回调唤醒当前会话时，调用 dispatch(title, goal, harness, channelId?, model, effort?, role?)；② 需要完全独立并行的新会话时，调用 create_task(title, description, harness, channelId?, model, effort?, projectId?)。原生官方订阅传 channelId="native" 或省略，多账号/自定义渠道传对应 channelId（或 slug）。',
        };
      }

      case 'submit_plan': {
        if (!effectiveTaskId) throw new Error('submit_plan requires taskId');
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        if (rawSteps.length === 0) throw new Error('submit_plan requires at least one step');
        const requireApproval = args.requireApproval !== false;
        return this.submitPlan(effectiveTaskId, rawSteps as Partial<PlanStepItem>[], requireApproval, actor, { hostId: ctx.hostId }, typeof args.expectedUpdatedAt === 'string' ? args.expectedUpdatedAt : undefined);
      }

      case 'create_task': {
        const [callerTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        if (effectiveTaskId) requireOwned(ctx.hostId, callerTask, 'Task');
        const projectId =
          (typeof args.projectId === 'string' && args.projectId.trim()) ||
          callerTask?.projectId ||
          '';
        if (!projectId) throw new Error('create_task requires projectId');

        const description =
          (typeof args.description === 'string' && args.description.trim()) ||
          (typeof args.prompt === 'string' && args.prompt.trim()) ||
          (typeof args.goal === 'string' && args.goal.trim()) ||
          '';
        const title =
          (typeof args.title === 'string' && args.title.trim()) ||
          description.slice(0, 48);
        if (!title) throw new Error('create_task requires title');

        const [targetProject] = await db
          .select()
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1);
        const targetHostId = requireOwned(ctx.hostId, targetProject, 'Project').hostId;
        this.assertHostOnline(targetHostId);

        const rawMode = (
          typeof args.worktreeMode === 'string'
            ? args.worktreeMode
            : typeof args.mode === 'string'
              ? args.mode
              : ''
        ).trim();
        const modeArg: WorktreeMode | undefined =
          rawMode === 'main_dir' || rawMode === 'worktree' ? rawMode : undefined;
        if (args.cwd !== undefined || (args.worktreeMode !== undefined && args.mode !== undefined && args.worktreeMode !== args.mode) ||
            ((args.worktreeMode !== undefined || args.mode !== undefined) && !modeArg)) {
          throw new Error('WORKSPACE_PATH_FORBIDDEN: create_task requires a project and valid worktreeMode');
        }

        const teamTemplateIdArg =
          typeof args.teamTemplateId === 'string' && args.teamTemplateId.trim()
            ? args.teamTemplateId.trim()
            : undefined;
        const roleArg = parseMcpRole(args.role);

        const channelRef = await this.resolveChannelReference(args.channelId);
        const rawHarness =
          typeof args.harness === 'string' && args.harness.trim()
            ? (args.harness.trim() as HarnessKind)
            : undefined;
        const explicitHarness =
          rawHarness ?? (channelRef.kind === 'native' ? channelRef.nativeHarness : undefined);
        const explicitModel = typeof args.model === 'string' ? args.model.trim() : '';
        const explicitEffort = typeof args.effort === 'string' ? args.effort.trim() : '';

        let harnessArg: HarnessKind | undefined;
        let channelIdArg: string | null | undefined;
        let modelArg: string | undefined;
        let effortArg: string | undefined = explicitEffort || undefined;
        let permissionLevelArg: PermissionLevel | undefined;

        if (
          !teamTemplateIdArg &&
          callerTask?.permissionLevel === 'full_auto' &&
          roleArg !== 'supervisor' &&
          roleArg !== 'reviewer'
        ) {
          permissionLevelArg = 'full_auto';
        }

        if (explicitModel) {
          const selected = await this.resolveMcpModel(
            targetHostId, channelRef, rawHarness, explicitModel, explicitEffort, callerTask,
          );
          harnessArg = selected.harness;
          channelIdArg = selected.channelId;
          modelArg = selected.model;
          effortArg = selected.effort;
        } else if (channelRef.kind === 'channel') {
          const isFactorySub = channelRef.row.wireProtocol === 'factory_subscription';
          harnessArg = isFactorySub
            ? 'droid'
            : explicitHarness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(explicitHarness)
              ? explicitHarness
              : channelRef.carrierHarness;
          channelIdArg = channelRef.row.id;
          const sameChannel = callerTask?.channelId === channelRef.row.id;
          modelArg = (sameChannel ? callerTask?.model : '') || channelRef.defaultModel || 'default';
          effortArg =
            explicitEffort ||
            (sameChannel ? callerTask?.effort : '') ||
            channelRef.defaultEffort ||
            'high';
        } else if (explicitHarness !== undefined || channelRef.kind === 'native') {
          const targetHarness = (explicitHarness ?? callerTask?.harness ?? 'codex') as HarnessKind;
          harnessArg = targetHarness;
          if (callerTask && targetHarness === callerTask.harness && channelRef.kind !== 'native') {
            channelIdArg = callerTask.channelId ?? null;
            const reqModel = callerTask.model;
            const reqEffort = explicitEffort || callerTask.effort || 'high';
            if (!channelIdArg && targetHarness !== 'pty') {
              const live = await resolveLiveHarnessModel(
                db,
                targetHostId,
                targetHarness,
                reqModel,
                reqEffort,
              ).catch(() => ({ model: reqModel, effort: reqEffort }));
              modelArg = live.model || reqModel;
              effortArg = live.effort || reqEffort;
            } else {
              modelArg = reqModel;
              effortArg = reqEffort;
            }
          } else {
            channelIdArg = null;
            const reqEffort =
              explicitEffort || FALLBACK_DEFAULT_MODEL_BY_HARNESS[targetHarness]?.effort || 'high';
            if (targetHarness !== 'pty') {
              const live = await resolveLiveHarnessModel(
                db,
                targetHostId,
                targetHarness,
                '',
                reqEffort,
              ).catch(() => ({ model: explicitModel, effort: reqEffort }));
              modelArg =
                live.model || FALLBACK_DEFAULT_MODEL_BY_HARNESS[targetHarness]?.model || 'default';
              effortArg = live.effort || reqEffort;
            } else {
              modelArg = FALLBACK_DEFAULT_MODEL_BY_HARNESS[targetHarness]?.model || 'default';
              effortArg = reqEffort;
            }
          }
        } else if (callerTask && !teamTemplateIdArg) {
          harnessArg = callerTask.harness as HarnessKind;
          channelIdArg = callerTask.channelId ?? null;
          modelArg = callerTask.model;
          effortArg = explicitEffort || callerTask.effort;
        }

        this.assertHostOnline(targetHostId);
        if (
          harnessArg &&
          !explicitModel &&
          (channelRef.kind === 'channel' || channelRef.kind === 'native' || explicitHarness !== undefined)
        ) {
          await this.assertDispatchSubscriptionAvailable(
            targetHostId,
            harnessArg,
            channelIdArg ?? null,
          );
        }
        const created = await this.deps.taskService.createTask({
          projectId,
          title,
          description,
          mode: modeArg,
          harness: harnessArg,
          channelId: channelIdArg,
          model: modelArg,
          effort: effortArg,
          permissionLevel: permissionLevelArg,
          role: roleArg,
          teamTemplateId: teamTemplateIdArg,
          actor,
        });
        return {
          taskId: created.id,
          projectId: created.projectId,
          status: created.status,
          harness: created.harness,
          channelId: created.channelId ?? null,
          model: created.model,
          effort: created.effort,
          branchName: created.branchName,
          worktreePath: created.worktreePath ?? null,
        };
      }

      case 'dispatch': {
        const parentTaskId =
          (typeof args.parentTaskId === 'string' && args.parentTaskId.trim()) || effectiveTaskId;
        if (!parentTaskId) throw new Error('dispatch requires parentTaskId');
        const role = parseMcpRole(args.role) ?? 'implementer';
        const title = typeof args.title === 'string' ? args.title : `${role} subtask`;
        const goal = typeof args.goal === 'string' ? args.goal : title;
        if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd.trim())) {
          throw new Error('WORKSPACE_PATH_FORBIDDEN: expected a non-empty workspace directory');
        }
        const rawMode = typeof args.worktreeMode === 'string' ? args.worktreeMode.trim() : '';
        const worktreeMode: WorktreeMode | undefined =
          rawMode === 'main_dir' || rawMode === 'worktree' ? rawMode : undefined;
        if (args.mode !== undefined || (args.worktreeMode !== undefined && !worktreeMode)) throw new Error('Invalid worktreeMode');
        if (worktreeMode === 'worktree' && args.cwd !== undefined) {
          throw new Error('WORKSPACE_PATH_FORBIDDEN: explicit worktree conflicts with cwd');
        }
        const channelIdArg =
          args.channelId === null
            ? null
            : typeof args.channelId === 'string'
              ? args.channelId
              : undefined;
        return this.dispatchSubtask({
          parentTaskId,
          mcp: { hostId: ctx.hostId },
          role,
          title,
          goal,
          harness: typeof args.harness === 'string' ? (args.harness as HarnessKind) : undefined,
          channelId: channelIdArg,
          model: typeof args.model === 'string' ? args.model : undefined,
          effort: typeof args.effort === 'string' ? args.effort : undefined,
          worktreeMode,
          cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          designArtifactId:
            typeof args.designArtifactId === 'string' ? args.designArtifactId : undefined,
          stepNo: typeof args.stepNo === 'number' ? args.stepNo : undefined,
          actor,
        });
      }

      case 'list_external_sessions': {
        let resolvedHostId = ctx.hostId;
        if (!resolvedHostId && effectiveTaskId) {
          const [t] = await db.select({ hostId: tasks.hostId }).from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1);
          resolvedHostId = t?.hostId;
        }
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const externalIdFilter = typeof args.externalId === 'string' ? args.externalId.trim() : '';
        const harnessFilter = typeof args.harness === 'string' ? args.harness.trim().toLowerCase() : '';
        const cwdFilter = typeof args.cwd === 'string' ? args.cwd.trim().toLowerCase() : '';
        const rawLimit = Number(args.limit ?? 20);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;

        const rows = resolvedHostId
          ? await db
              .select()
              .from(externalSessions)
              .where(eq(externalSessions.hostId, resolvedHostId))
              .orderBy(desc(externalSessions.updatedAtExt))
          : await db.select().from(externalSessions).orderBy(desc(externalSessions.updatedAtExt));

        const filtered = rows
          .filter((r) => {
            if (externalIdFilter && r.externalId !== externalIdFilter) return false;
            if (harnessFilter && r.harness.toLowerCase() !== harnessFilter) return false;
            if (cwdFilter && !(r.cwd ?? '').toLowerCase().includes(cwdFilter)) return false;
            if (query) {
              const hay = `${r.title} ${r.externalId} ${r.cwd ?? ''}`.toLowerCase();
              if (!hay.includes(query)) return false;
            }
            return true;
          })
          .slice(0, limit);

        return {
          sessions: filtered.map((r) => {
            const sum = (r.summaryJson ?? {}) as Record<string, unknown>;
            return {
              externalSessionId: r.id,
              externalId: r.externalId,
              harness: r.harness,
              title: r.title,
              cwd: r.cwd ?? null,
              updatedAt: r.updatedAtExt instanceof Date ? r.updatedAtExt.toISOString() : String(r.updatedAtExt),
              takenOverTaskId: typeof sum.takenOverTaskId === 'string' ? sum.takenOverTaskId : null,
            };
          }),
        };
      }

      case 'takeover_external_session': {
        if (!this.deps.externalService) {
          throw new Error('External session service is not available');
        }
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) throw new Error('takeover_external_session requires prompt');

        const externalSessionIdArg =
          typeof args.externalSessionId === 'string' ? args.externalSessionId.trim() : '';
        const externalIdArg = typeof args.externalId === 'string' ? args.externalId.trim() : '';
        if (!externalSessionIdArg && !externalIdArg) {
          throw new Error('takeover_external_session requires externalId or externalSessionId');
        }

        const [parentTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        const resolvedHostId = ctx.hostId || parentTask?.hostId;

        let extRow: typeof externalSessions.$inferSelect | undefined;
        if (externalSessionIdArg) {
          const [found] = await db
            .select()
            .from(externalSessions)
            .where(eq(externalSessions.id, externalSessionIdArg))
            .limit(1);
          extRow = found;
        } else if (externalIdArg) {
          const candidates = resolvedHostId
            ? await db
                .select()
                .from(externalSessions)
                .where(and(eq(externalSessions.hostId, resolvedHostId), eq(externalSessions.externalId, externalIdArg)))
                .limit(1)
            : await db
                .select()
                .from(externalSessions)
                .where(eq(externalSessions.externalId, externalIdArg))
                .limit(1);
          extRow = candidates[0];
        }
        extRow = requireOwned(resolvedHostId, extRow, 'External session');
        if (parentTask) {
          const parentRef = (parentTask.sourceRefJson ?? {}) as Record<string, unknown>;
          if (
            parentTask.originExternalId === extRow.externalId ||
            (typeof parentRef.externalId === 'string' && parentRef.externalId === extRow.externalId)
          ) {
            throw new Error('Cannot takeover the current parent session itself');
          }
        }

        const takeoverChRef = await this.resolveChannelReference(args.channelId);
        const rawTakeoverHarness =
          typeof args.harness === 'string' && args.harness.trim()
            ? (args.harness.trim() as HarnessKind)
            : undefined;
        const targetHarness = (
          takeoverChRef.kind === 'channel'
            ? takeoverChRef.row.wireProtocol === 'factory_subscription'
              ? 'droid'
              : rawTakeoverHarness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(rawTakeoverHarness)
                ? rawTakeoverHarness
                : takeoverChRef.carrierHarness
            : rawTakeoverHarness ||
              (takeoverChRef.kind === 'native' ? takeoverChRef.nativeHarness : undefined) ||
              parentTask?.harness ||
              'antigravity'
        ) as HarnessKind;
        const sameAsParent = Boolean(
          parentTask &&
            parentTask.harness === targetHarness &&
            takeoverChRef.kind === 'omitted',
        );
        const targetChannelId =
          takeoverChRef.kind === 'channel'
            ? takeoverChRef.row.id
            : takeoverChRef.kind === 'native'
              ? null
              : sameAsParent
                ? (parentTask?.channelId ?? null)
                : null;
        const targetModel =
          typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : takeoverChRef.kind === 'channel'
              ? takeoverChRef.defaultModel
              : sameAsParent
                ? parentTask?.model
                : undefined;
        const targetEffort =
          typeof args.effort === 'string' && args.effort.trim()
            ? args.effort.trim()
            : takeoverChRef.kind === 'channel'
              ? takeoverChRef.defaultEffort
              : sameAsParent
                ? parentTask?.effort
                : undefined;
        const role = parseMcpRole(args.role) ?? 'implementer';
        const cwdOverride = args.cwd;
        if (cwdOverride !== undefined && (typeof cwdOverride !== 'string' || !cwdOverride.trim())) {
          throw new Error('WORKSPACE_PATH_FORBIDDEN: expected a non-empty workspace directory');
        }

        const taken = await this.deps.externalService.takeover(extRow.id, {
          force: true,
          targetHarness,
          targetChannelId,
          model: targetModel,
          effort: targetEffort,
          initialPrompt: prompt,
          parentTaskId: args.linkAsSubtask === false ? null : (parentTask?.id ?? null),
          role,
          cwdOverride,
          actor,
        });

        if (parentTask?.permissionLevel === 'full_auto' && taken.taskId) {
          await db
            .update(tasks)
            .set({ permissionLevel: 'full_auto', updatedAt: new Date() })
            .where(eq(tasks.id, taken.taskId));
          if (taken.sessionId) {
            await db
              .update(sessions)
              .set({ permissionLevel: 'full_auto' })
              .where(eq(sessions.id, taken.sessionId));
          }
          const [takenTaskRow] = await db
            .select()
            .from(tasks)
            .where(eq(tasks.id, taken.taskId))
            .limit(1);
          if (takenTaskRow) {
            await this.deps.sessionService
              .applyLiveSettings(takenTaskRow, { permissionLevel: 'full_auto' })
              .catch(() => {});
          }
        }

        return {
          ok: true,
          taskId: taken.taskId,
          sessionId: taken.sessionId,
          harness: taken.harness,
          model: targetModel ?? null,
          externalId: extRow.externalId,
          title: extRow.title,
          cwd: taken.cwd,
          status: 'running',
        };
      }

      case 'send_task_message': {
        const targetTaskId = typeof args.targetTaskId === 'string' ? args.targetTaskId.trim() : '';
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!targetTaskId || !prompt) {
          throw new Error('send_task_message requires targetTaskId and prompt');
        }
        if (effectiveTaskId && targetTaskId === effectiveTaskId) {
          throw new Error('Cannot send_task_message to the current parent task itself');
        }

        const [targetTask] = await db.select().from(tasks).where(eq(tasks.id, targetTaskId)).limit(1);
        if (!targetTask) throw new Error(`Target task ${targetTaskId} not found`);

        const [parentTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        const callerHostId = ctx.hostId || parentTask?.hostId;
        const sameHost = !callerHostId || targetTask.hostId === callerHostId;

        const sendChRef = await this.resolveChannelReference(args.channelId);
        let desiredHarness = (
          typeof args.harness === 'string' && args.harness.trim() ? args.harness.trim() : ''
        ) as HarnessKind | '';
        if (!desiredHarness && sendChRef.kind === 'channel') {
          desiredHarness = sendChRef.carrierHarness;
        } else if (!desiredHarness && sendChRef.kind === 'native' && sendChRef.nativeHarness) {
          desiredHarness = sendChRef.nativeHarness;
        }
        let parentCrossSwitched = false;
        if (
          !desiredHarness &&
          sendChRef.kind === 'omitted' &&
          sameHost &&
          args.autoAlignHarness !== false &&
          parentTask
        ) {
          const sw = await this.isParentCrossHarnessSwitched(parentTask);
          parentCrossSwitched = sw.switched;
          if (sw.switched && targetTask.harness !== parentTask.harness) {
            desiredHarness = parentTask.harness as HarnessKind;
          }
        } else if (parentTask && sameHost && sendChRef.kind === 'omitted') {
          const sw = await this.isParentCrossHarnessSwitched(parentTask);
          parentCrossSwitched = sw.switched;
        }
        const effectiveHarness = (
          sendChRef.kind === 'channel' && sendChRef.row.wireProtocol === 'factory_subscription'
            ? 'droid'
            : desiredHarness || targetTask.harness
        ) as HarnessKind;
        const alignWithParent = Boolean(
          sameHost &&
            parentTask &&
            (parentCrossSwitched || Boolean(desiredHarness)) &&
            parentTask.harness === effectiveHarness &&
            sendChRef.kind === 'omitted',
        );
        const executorChanged = effectiveHarness !== targetTask.harness;
        const targetChannelId = sendChRef.kind === 'channel'
          ? sendChRef.row.id
          : sendChRef.kind === 'native'
            ? null
            : executorChanged
              ? alignWithParent ? parentTask?.channelId ?? null : null
              : targetTask.channelId ?? null;
        const channelChanged = targetChannelId !== (targetTask.channelId ?? null);
        const explicitModel = typeof args.model === 'string' ? args.model.trim() : '';
        const explicitEffort = typeof args.effort === 'string' ? args.effort.trim() : '';
        let desiredModel = sendChRef.kind === 'channel' ? sendChRef.defaultModel :
          alignWithParent ? parentTask?.model : undefined;
        let desiredEffort = explicitEffort || (sendChRef.kind === 'channel' ? sendChRef.defaultEffort :
          alignWithParent ? parentTask?.effort : undefined);
        // Pin the catalog lookup to the same subscription that will receive the message.
        // An omitted channel must not let the resolver fall back to a different subscription.
        if (explicitModel) {
          const channel = sendChRef.kind === 'omitted'
            ? await this.resolveChannelReference(targetChannelId)
            : sendChRef;
          const selected = await this.resolveMcpModel(
            targetTask.hostId, channel, desiredHarness || effectiveHarness, explicitModel,
            explicitEffort || (executorChanged || channelChanged
              ? (alignWithParent ? parentTask?.effort ?? '' : '')
              : targetTask.effort),
          );
          desiredModel = selected.model;
          desiredEffort = selected.effort;
        }

        const staged = targetTask.stagedSwitchJson;
        const latest = explicitModel && !executorChanged && !channelChanged && !staged
          ? await this.deps.sessionService.getLatestSession(targetTask.id)
          : undefined;
        const needsSwitch = executorChanged || channelChanged || Boolean(explicitModel && (
          staged || (latest && (latest.harness !== effectiveHarness || (latest.channelId ?? null) !== targetChannelId))
        ));

        let effectiveTarget = targetTask;
        if (parentTask?.permissionLevel === 'full_auto' && targetTask.permissionLevel !== 'full_auto') {
          await db
            .update(tasks)
            .set({ permissionLevel: 'full_auto', updatedAt: new Date() })
            .where(eq(tasks.id, targetTask.id));
          await this.deps.sessionService
            .applyLiveSettings(targetTask, { permissionLevel: 'full_auto' })
            .catch(() => {});
          effectiveTarget = { ...effectiveTarget, permissionLevel: 'full_auto' };
        }

        if (needsSwitch) {
          const switched = await this.deps.sessionService.switchExecutor(effectiveTarget, this.deps.taskService, {
            targetHarness: effectiveHarness,
            targetChannelId,
            targetModel: desiredModel,
            targetEffort: desiredEffort,
            ...(!executorChanged && !channelChanged && staged ? {
              forceFreshSession: staged.forceFreshSession,
              bridgeMcpNames: staged.bridgeMcpNames,
              bridgeSkillSlugs: staged.bridgeSkillSlugs,
            } : {}),
            executionMode: 'execute',
            followUpPrompt: prompt,
            reason: `主控任务同步子会话至 ${effectiveHarness}`,
            actor,
          });
          return {
            ok: true,
            taskId: effectiveTarget.id,
            sessionId: switched.sessionId,
            harness: effectiveHarness,
            channelId: targetChannelId,
            model: desiredModel ?? null,
            switched: true,
          };
        }

        if (
          (desiredModel && desiredModel !== effectiveTarget.model) ||
          (desiredEffort && desiredEffort !== effectiveTarget.effort)
        ) {
          const nextModel = desiredModel || effectiveTarget.model;
          const nextEffort = desiredEffort || effectiveTarget.effort;
          await db
            .update(tasks)
            .set({
              model: nextModel,
              effort: nextEffort,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, effectiveTarget.id));
          await this.deps.sessionService.applyLiveSettings(effectiveTarget, {
            model: desiredModel,
            effort: desiredEffort,
          });
          effectiveTarget = {
            ...effectiveTarget,
            model: nextModel,
            effort: nextEffort,
          };
        }

        if (await this.deps.sessionService.isTaskActivelyBusy(effectiveTarget.id)) {
          const latestTargetSes = await this.deps.sessionService.getLatestSession(
            effectiveTarget.id,
          );
          if (
            latestTargetSes &&
            latestTargetSes.endedAt == null &&
            latestTargetSes.status === 'running' &&
            latestTargetSes.harness === effectiveTarget.harness
          ) {
            const steered = await this.deps.sessionService
              .trySteerSystemEventInPlace(effectiveTarget, latestTargetSes.id, prompt)
              .catch(() => false);
            if (steered) {
              return {
                ok: true,
                taskId: effectiveTarget.id,
                sessionId: latestTargetSes.id,
                steered: true,
                queued: false,
                harness: effectiveTarget.harness,
                model: effectiveTarget.model,
                switched: false,
              };
            }
          }
          const queued = await this.deps.sessionService.enqueueMessage(
            effectiveTarget.id,
            prompt,
            undefined,
            undefined,
            {
              forceQueued: true,
              systemEvent: true,
              meta: {
                delegatedTaskMessage: true,
                fromTaskId: effectiveTaskId ?? null,
              },
            },
          );
          return {
            ok: true,
            taskId: effectiveTarget.id,
            sessionId: null,
            queued: true,
            queueItemId: queued.item.id,
            harness: effectiveTarget.harness,
            model: effectiveTarget.model,
            switched: false,
          };
        }

        const sent = await this.deps.sessionService.sendMessage(effectiveTarget, prompt, undefined, actor);
        return {
          ok: true,
          taskId: effectiveTarget.id,
          sessionId: sent.sessionId,
          harness: effectiveTarget.harness,
          model: effectiveTarget.model,
          switched: false,
        };
      }

      case 'wait_result': {
        const targetId = effectiveTaskId;
        if (!targetId) throw new Error('wait_result requires taskId');
        const timeoutMs = Math.max(100, Math.min(Number(args.timeoutMs ?? 2000), 10_000));
        const deadline = Date.now() + timeoutMs;
        let row: TaskRow | undefined;
        while (Date.now() <= deadline) {
          const found = await db.select().from(tasks).where(eq(tasks.id, targetId)).limit(1);
          row = found[0];
          if (!row) throw new Error('Task not found');
          if (row.status === 'review' || row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        const latestOutput = await this.getLatestAssistantOutput(targetId, row?.harness, 4000).catch(() => null);
        return {
          taskId: targetId,
          status: row?.status ?? 'unknown',
          branchName: row?.branchName ?? null,
          harness: row?.harness ?? null,
          model: row?.model ?? null,
          ...(latestOutput ? { summary: latestOutput } : {}),
        };
      }

      case 'get_diff': {
        const targetId = effectiveTaskId;
        if (!targetId) throw new Error('get_diff requires taskId');
        const diff = await this.deps.taskService.getTaskDiff(targetId);
        return { taskId: targetId, ...diff };
      }

      case 'get_artifact': {
        const targetId = effectiveTaskId;
        const name = typeof args.name === 'string' ? args.name : '';
        if (!targetId || !name) throw new Error('get_artifact requires taskId and name');
        const [task] = await db.select().from(tasks).where(eq(tasks.id, targetId)).limit(1);
        if (!task) throw new Error('Task not found');
        const readRes = await this.deps.contextService.readTaskArtifact(task, name, false);
        return { taskId: targetId, name, ...readRes };
      }

      case 'ask_human': {
        if (!effectiveTaskId) throw new Error('ask_human requires taskId');
        const question = typeof args.question === 'string' ? args.question : '需要人工确认';
        const [task] = await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1);
        if (!task) throw new Error('Task not found');
        const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const latestSes = await this.deps.sessionService.getLatestSession(task.id);
        await db.insert(approvals).values({
          id: approvalId,
          taskId: task.id,
          sessionId: ctx.sessionId ?? latestSes?.id ?? `mcp_${task.id}`,
          hostId: task.hostId,
          harness: task.harness,
          rpcRequestId: `mcp_${approvalId}`,
          category: 'ask_human',
          title: '编排者请求人工确认',
          commandText: question,
          rawInputJson: { source: 'mcp.ask_human', question },
          status: 'pending',
        });
        await db
          .update(tasks)
          .set({ status: 'waiting_approval', updatedAt: new Date() })
          .where(eq(tasks.id, task.id));
        this.deps.hub.broadcastToClients(
          createWSFrame('approval.updated', { approvalId, taskId: task.id, status: 'pending' }),
        );
        this.deps.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: task.id, status: 'waiting_approval' }),
        );
        await this.deps.pushService
          .notifyOwner({
            title: 'CC-AGENT · 需要人工确认',
            body: question.slice(0, 140),
            url: `/?task=${encodeURIComponent(task.id)}&approval=${encodeURIComponent(approvalId)}`,
            urgent: true,
          })
          .catch(() => {});
        return { approvalId, taskId: task.id, status: 'pending' };
      }

      case 'generate_image': {
        if (!effectiveTaskId) throw new Error('generate_image requires taskId');
        const prompt = typeof args.prompt === 'string' ? args.prompt : '';
        if (!prompt) throw new Error('generate_image requires prompt');
        const [task] = await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1);
        if (!task) throw new Error('Task not found');
        const res = await this.deps.imageService.generateImage(task, {
          prompt,
          size: typeof args.size === 'string' ? args.size : undefined,
          n: typeof args.n === 'number' ? args.n : undefined,
          refs: Array.isArray(args.refs) ? args.refs.map(String) : undefined,
          actor,
        });
        return res as unknown as Record<string, unknown>;
      }

      case 'edit_image': {
        if (!effectiveTaskId) throw new Error('edit_image requires taskId');
        const imagePath = typeof args.imagePath === 'string' ? args.imagePath : '';
        const prompt = typeof args.prompt === 'string' ? args.prompt : '';
        if (!imagePath || !prompt) throw new Error('edit_image requires imagePath and prompt');
        const [task] = await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1);
        if (!task) throw new Error('Task not found');
        const res = await this.deps.imageService.editImage(task, {
          imagePath,
          prompt,
          maskPath: typeof args.maskPath === 'string' ? args.maskPath : undefined,
          actor,
        });
        return res as unknown as Record<string, unknown>;
      }

      case 'post_note':
      case 'request_changes':
      case 'pause_task':
      case 'escalate':
      case 'approve_milestone': {
        if (this.supervisorHandler) {
          return this.supervisorHandler.handleTool(toolName, args, ctx);
        }
        return this.handleSupervisorActionFallback(toolName, args, ctx);
      }

      case 'create_schedule': {
        if (!this.deps.automationScheduler) {
          throw new Error('AutomationScheduler is not configured on this server');
        }
        const rawMode = typeof args.mode === 'string' ? args.mode.trim() : 'wake_task';
        const mode: AutomationMode =
          rawMode === 'watchdog_task' ||
          rawMode === 'task' ||
          rawMode === 'workflow' ||
          rawMode === 'backlog_drain'
            ? rawMode
            : 'wake_task';
        const targetTaskId =
          (typeof args.targetTaskId === 'string' && args.targetTaskId.trim()) ||
          effectiveTaskId ||
          null;
        const created = await this.deps.automationScheduler.createSchedule({
          mode,
          targetTaskId: mode === 'task' || mode === 'backlog_drain' ? null : targetTaskId,
          projectId: typeof args.projectId === 'string' ? args.projectId.trim() : undefined,
          name: typeof args.name === 'string' ? args.name.trim() : undefined,
          cronExpr: typeof args.cronExpr === 'string' ? args.cronExpr.trim() : undefined,
          delaySeconds: typeof args.delaySeconds === 'number' ? args.delaySeconds : undefined,
          runAt: typeof args.runAt === 'string' ? args.runAt.trim() : undefined,
          maxRuns: typeof args.maxRuns === 'number' ? args.maxRuns : undefined,
          timezone: typeof args.timezone === 'string' ? args.timezone.trim() : 'Asia/Shanghai',
          prompt: typeof args.prompt === 'string' ? args.prompt : '',
          drainMode:
            args.drainMode === 'serial' || args.drainMode === 'parallel' ? args.drainMode : undefined,
          maxConcurrency:
            typeof args.maxConcurrency === 'number' ? args.maxConcurrency : undefined,
          offlinePolicy:
            args.offlinePolicy === 'queue' || args.offlinePolicy === 'skip'
              ? args.offlinePolicy
              : undefined,
          actor,
        });
        return {
          ok: true,
          schedule: {
            id: created.id,
            name: created.name,
            mode: created.mode,
            targetTaskId: created.targetTaskId,
            projectId: created.projectId,
            cronExpr: created.cronExpr,
            timezone: created.timezone,
            runAt: created.runAt instanceof Date ? created.runAt.toISOString() : created.runAt,
            maxRuns: created.maxRuns,
            runCount: created.runCount,
            enabled: created.enabled,
          },
        };
      }

      case 'list_schedules': {
        if (!this.deps.automationScheduler) {
          throw new Error('AutomationScheduler is not configured on this server');
        }
        const argTarget = typeof args.targetTaskId === 'string' ? args.targetTaskId.trim() : '';
        const argProject = typeof args.projectId === 'string' ? args.projectId.trim() : '';
        let filterTarget: string | undefined = argTarget || undefined;
        let filterProject: string | undefined = argProject || undefined;
        if (!filterTarget && !filterProject && effectiveTaskId) {
          const [cur] = await db
            .select({ id: tasks.id, projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, effectiveTaskId))
            .limit(1);
          if (cur) {
            filterProject = cur.projectId;
          } else {
            filterTarget = effectiveTaskId;
          }
        }
        const listed = await this.deps.automationScheduler.listSchedules({
          targetTaskId: filterTarget,
          projectId: filterProject,
        });
        const items = ctx.hostId ? listed.items.filter((a) => a.hostId === ctx.hostId) : listed.items;
        const visibleIds = new Set(items.map((a) => a.id));
        return {
          items: items.map((a) => ({
            id: a.id,
            name: a.name,
            mode: a.mode,
            targetTaskId: a.targetTaskId,
            projectId: a.projectId,
            cronExpr: a.cronExpr,
            timezone: a.timezone,
            runAt: a.runAt instanceof Date ? a.runAt.toISOString() : a.runAt,
            maxRuns: a.maxRuns,
            runCount: a.runCount,
            enabled: a.enabled,
            lastRunAt: a.lastRunAt instanceof Date ? a.lastRunAt.toISOString() : a.lastRunAt,
          })),
          recentRuns: listed.recentRuns.filter((r) => !ctx.hostId || visibleIds.has(r.automationId)).slice(0, 20).map((r) => ({
            id: r.id,
            automationId: r.automationId,
            taskId: r.taskId,
            status: r.status,
            note: r.note,
            triggeredAt: r.triggeredAt instanceof Date ? r.triggeredAt.toISOString() : r.triggeredAt,
          })),
        };
      }

      case 'delete_schedule': {
        if (!this.deps.automationScheduler) {
          throw new Error('AutomationScheduler is not configured on this server');
        }
        const scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.trim() : undefined;
        const targetTaskId =
          (typeof args.targetTaskId === 'string' && args.targetTaskId.trim()) ||
          (!scheduleId ? effectiveTaskId ?? undefined : undefined);
        const rawMode = typeof args.mode === 'string' ? args.mode.trim() : undefined;
        const mode: AutomationMode | undefined =
          rawMode === 'wake_task' ||
          rawMode === 'watchdog_task' ||
          rawMode === 'task' ||
          rawMode === 'workflow' ||
          rawMode === 'backlog_drain'
            ? rawMode
            : undefined;
        return this.deps.automationScheduler.deleteSchedule({
          scheduleId,
          targetTaskId,
          mode,
          actor,
        });
      }

      case 'whoami_task': {
        return this.whoamiTask(args, { ...ctx, taskId: effectiveTaskId });
      }

      case 'list_tasks': {
        return this.listManagedTasks(args, { ...ctx, taskId: effectiveTaskId });
      }

      case 'read_task_context': {
        return this.readTaskContextForPeer(args, { ...ctx, taskId: effectiveTaskId });
      }

      case 'send_session_message': {
        const targetTaskId = typeof args.targetTaskId === 'string' ? args.targetTaskId.trim() : '';
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!targetTaskId || !message) {
          throw new Error('send_session_message requires targetTaskId and message');
        }
        const fromTaskId =
          (typeof args.fromTaskId === 'string' && args.fromTaskId.trim()) ||
          effectiveTaskId ||
          null;
        return this.sendPeerSessionMessage({
          fromTaskId,
          hostId: ctx.hostId,
          fromSessionId: ctx.sessionId ?? null,
          targetTaskOrExtId: targetTaskId,
          message,
          attachMyContext: args.attachMyContext !== false,
          deliveryMode: args.deliveryMode === 'queue' ? 'queue' : 'auto',
          kind: 'message',
          actor,
        });
      }

      case 'run_acceptance_check': {
        return this.runAcceptanceCheck(args, { ...ctx, taskId: effectiveTaskId });
      }

      case 'request_task_acceptance': {
        const sourceTaskId =
          (typeof args.sourceTaskId === 'string' && args.sourceTaskId.trim()) ||
          effectiveTaskId ||
          '';
        if (!sourceTaskId) {
          throw new Error(
            'request_task_acceptance requires sourceTaskId (or a bound session taskId / matching cwd)',
          );
        }
        const rawPolicy = typeof args.disposalPolicy === 'string' ? args.disposalPolicy.trim() : '';
        if (args.disposalPolicy !== undefined && !(HANDOFF_DISPOSAL_POLICIES as readonly string[]).includes(rawPolicy)) {
          throw new Error('Invalid disposalPolicy');
        }
        if (args.maxRounds !== undefined && (typeof args.maxRounds !== 'number' ||
            !Number.isInteger(args.maxRounds) || args.maxRounds < 1 || args.maxRounds > 20)) {
          throw new Error('Invalid maxRounds');
        }
        if (args.deployCommand != null && typeof args.deployCommand !== 'string') throw new Error('Invalid deployCommand');
        if (args.triggerMode !== undefined && args.triggerMode !== 'immediate' && args.triggerMode !== 'on_turn_settle') {
          throw new Error('Invalid triggerMode');
        }
        const rawTrigger = typeof args.triggerMode === 'string' ? args.triggerMode.trim() : '';
        const triggerMode: 'immediate' | 'on_turn_settle' =
          rawTrigger === 'on_turn_settle' ? 'on_turn_settle' : 'immediate';

        return this.requestTaskAcceptance({
          sourceTaskId,
          sourceSessionId: ctx.sessionId ?? null,
          reviewerTaskId:
            typeof args.reviewerTaskId === 'string' ? args.reviewerTaskId.trim() : undefined,
          reviewerHarness:
            typeof args.reviewerHarness === 'string' &&
            (HARNESS_KINDS as readonly string[]).includes(args.reviewerHarness)
              ? (args.reviewerHarness as HarnessKind)
              : undefined,
          reviewerChannelId:
            typeof args.reviewerChannelId === 'string' && args.reviewerChannelId.trim()
              ? args.reviewerChannelId.trim()
              : undefined,
          reviewerModel:
            typeof args.reviewerModel === 'string' && args.reviewerModel.trim()
              ? args.reviewerModel.trim()
              : undefined,
          summary: typeof args.summary === 'string' ? args.summary.trim() : undefined,
          criteria: typeof args.criteria === 'string' ? args.criteria.trim() : undefined,
          disposalPolicy: args.disposalPolicy === undefined ? undefined : rawPolicy as HandoffDisposalPolicy,
          deployCommand: typeof args.deployCommand === 'string'
            ? args.deployCommand.trim() || null
            : args.deployCommand === null ? null : undefined,
          maxRounds: args.maxRounds as number | undefined,
          triggerMode,
          actor,
        });
      }

      case 'submit_acceptance_verdict': {
        const verdictRaw = typeof args.verdict === 'string' ? args.verdict.trim() : '';
        if (
          verdictRaw !== 'approved' &&
          verdictRaw !== 'changes_requested' &&
          verdictRaw !== 'escalate'
        ) {
          throw new Error(
            'submit_acceptance_verdict requires verdict in ["approved", "changes_requested", "escalate"]',
          );
        }
        const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
        if (!summary) {
          throw new Error('submit_acceptance_verdict requires non-empty summary');
        }
        const rawDisposal =
          typeof args.disposalAction === 'string' ? args.disposalAction.trim() : '';
        const disposalAction: HandoffDisposalPolicy | undefined = (
          HANDOFF_DISPOSAL_POLICIES as readonly string[]
        ).includes(rawDisposal)
          ? (rawDisposal as HandoffDisposalPolicy)
          : undefined;
        const findings: AcceptanceFindingItem[] = Array.isArray(args.findings)
          ? args.findings
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
              .map((f) => ({
                ...(typeof f.file === 'string' && f.file.trim() ? { file: f.file.trim() } : {}),
                ...(typeof f.line === 'number' && Number.isFinite(f.line)
                  ? { line: Math.floor(f.line) }
                  : {}),
                ...(f.severity === 'P0' || f.severity === 'P1' || f.severity === 'P2'
                  ? { severity: f.severity as 'P0' | 'P1' | 'P2' }
                  : {}),
                detail: String(f.detail ?? '').trim(),
              }))
              .filter((f) => f.detail.length > 0)
          : [];

        return this.submitAcceptanceVerdict({
          reviewerTaskId: effectiveTaskId ?? null,
          reviewerSessionId: ctx.sessionId ?? null,
          sourceTaskId:
            typeof args.sourceTaskId === 'string' && args.sourceTaskId.trim()
              ? args.sourceTaskId.trim()
              : undefined,
          contractId:
            typeof args.contractId === 'string' && args.contractId.trim()
              ? args.contractId.trim()
              : undefined,
          verdict: verdictRaw,
          summary,
          findings,
          disposalAction,
          commitMessage:
            typeof args.commitMessage === 'string' && args.commitMessage.trim()
              ? args.commitMessage.trim()
              : undefined,
          prTitle:
            typeof args.prTitle === 'string' && args.prTitle.trim()
              ? args.prTitle.trim()
              : undefined,
          prBody:
            typeof args.prBody === 'string' && args.prBody.trim()
              ? args.prBody.trim()
              : undefined,
          deployCommand:
            typeof args.deployCommand === 'string' && args.deployCommand.trim()
              ? args.deployCommand.trim()
              : undefined,
          actor,
        });
      }

      case 'update_goal_progress': {
        if (!this.goalEngine) {
          throw new Error('GoalEngine is not enabled on this server');
        }
        const targetTaskId =
          (typeof args.taskId === 'string' && args.taskId.trim()) || effectiveTaskId;
        if (!targetTaskId) {
          throw new Error('update_goal_progress requires taskId');
        }
        const criteriaUpdates = Array.isArray(args.criteriaUpdates)
          ? (args.criteriaUpdates as Array<{ id: string; passes: boolean; evidence?: string }>)
          : [];
        const newCriteria = Array.isArray(args.newCriteria)
          ? (args.newCriteria as Array<{ title: string; passes?: boolean; evidence?: string }>)
          : [];
        const note = typeof args.note === 'string' ? args.note : undefined;
        return this.goalEngine.applyAgentProgressUpdate(targetTaskId, {
          criteriaUpdates,
          newCriteria,
          note,
        });
      }

      case 'inspect_learning_signals': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const [selfTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        const explicitProjId =
          typeof args.projectId === 'string' && args.projectId.trim() && !args.projectId.trim().startsWith('proj_chat_')
            ? args.projectId.trim()
            : null;
        const selfProjId =
          selfTask?.projectId &&
          !selfTask.projectId.startsWith('proj_chat_') &&
          selfTask.source !== 'self_evolution_foundation'
            ? selfTask.projectId
            : null;
        const projectId = explicitProjId || selfProjId || null;
        const sinceHours =
          typeof args.sinceHours === 'number' && Number.isFinite(args.sinceHours)
            ? args.sinceHours
            : 72;
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 15;
        const signals = await this.learningService.inspectLearningSignals({
          projectId,
          sinceHours,
          limit,
        });
        return signals as unknown as Record<string, unknown>;
      }

      case 'list_learnings': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const [selfTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        const explicitProjId =
          typeof args.projectId === 'string' && args.projectId.trim() && !args.projectId.trim().startsWith('proj_chat_')
            ? args.projectId.trim()
            : null;
        const selfProjId =
          selfTask?.projectId &&
          !selfTask.projectId.startsWith('proj_chat_') &&
          selfTask.source !== 'self_evolution_foundation'
            ? selfTask.projectId
            : null;
        const projectId = explicitProjId || selfProjId || null;
        const scopeRaw = typeof args.scope === 'string' ? args.scope.trim() : 'all';
        const categoryRaw = typeof args.category === 'string' ? args.category.trim() : '';
        const statusRaw = typeof args.status === 'string' ? args.status.trim() : '';
        const kindRaw = typeof args.kind === 'string' ? args.kind.trim() : '';
        const items = await this.learningService.listLearnings({
          projectId,
          scope:
            scopeRaw === 'global' || scopeRaw === 'project' || scopeRaw === 'all' ? scopeRaw : 'all',
          category:
            categoryRaw === 'persona_style' ||
            categoryRaw === 'expression_defect' ||
            categoryRaw === 'defect_guardrail' ||
            categoryRaw === 'portable_skill' ||
            categoryRaw === 'project_rule' ||
            categoryRaw === 'project_skill'
              ? categoryRaw
              : null,
          status:
            statusRaw === 'proposed' || statusRaw === 'applied' || statusRaw === 'archived'
              ? statusRaw
              : null,
          kind: kindRaw === 'rule' || kindRaw === 'skill' ? kindRaw : null,
          query: typeof args.query === 'string' ? args.query : null,
        });
        return { items };
      }

      case 'record_learning': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const [selfTask] = effectiveTaskId
          ? await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1)
          : [];
        const [selfSession] = ctx.sessionId
          ? await db
              .select({ role: sessions.role })
              .from(sessions)
              .where(eq(sessions.id, ctx.sessionId))
              .limit(1)
          : [];
        const scopeRaw = typeof args.scope === 'string' ? args.scope.trim() : '';
        const categoryRaw = typeof args.category === 'string' ? args.category.trim() : '';
        const explicitProjId =
          typeof args.projectId === 'string' && args.projectId.trim() && !args.projectId.trim().startsWith('proj_chat_')
            ? args.projectId.trim()
            : null;
        const selfProjId =
          selfTask?.projectId &&
          !selfTask.projectId.startsWith('proj_chat_') &&
          selfTask.source !== 'self_evolution_foundation'
            ? selfTask.projectId
            : null;
        const projectId = explicitProjId || selfProjId || null;
        const kind = args.kind === 'skill' ? 'skill' : 'rule';
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw new Error('record_learning requires title');
        const writeModeRaw = typeof args.writeMode === 'string' ? args.writeMode.trim() : 'auto';
        const writeMode =
          writeModeRaw === 'verify_on_disk' || writeModeRaw === 'metadata_only'
            ? writeModeRaw
            : 'auto';
        const requestedApply = Boolean(args.apply);
        const autonomousL5 = isAutonomousL5SessionContext({
          sessionRole: selfSession?.role ?? null,
          taskSource: selfTask?.source ?? null,
          actor,
        });
        const effectiveApply = autonomousL5 ? false : requestedApply;
        const downgradedToProposed = autonomousL5 && requestedApply;
        const res = await this.learningService.recordLearning({
          scope: scopeRaw === 'global' || scopeRaw === 'project' ? scopeRaw : undefined,
          category:
            categoryRaw === 'persona_style' ||
            categoryRaw === 'expression_defect' ||
            categoryRaw === 'defect_guardrail' ||
            categoryRaw === 'portable_skill' ||
            categoryRaw === 'project_rule' ||
            categoryRaw === 'project_skill'
              ? categoryRaw
              : undefined,
          projectId,
          sourceTaskId: effectiveTaskId ?? null,
          sourceSessionId: ctx.sessionId ?? null,
          kind,
          slug: typeof args.slug === 'string' ? args.slug : undefined,
          title,
          targetPath: typeof args.targetPath === 'string' ? args.targetPath : undefined,
          problemSummary: typeof args.problemSummary === 'string' ? args.problemSummary : undefined,
          rootCause: typeof args.rootCause === 'string' ? args.rootCause : undefined,
          fixSummary: typeof args.fixSummary === 'string' ? args.fixSummary : undefined,
          contentMarkdown:
            typeof args.contentMarkdown === 'string' ? args.contentMarkdown : undefined,
          confidence:
            typeof args.confidence === 'number' && Number.isFinite(args.confidence)
              ? args.confidence
              : undefined,
          apply: effectiveApply,
          writeMode,
          injectionTier:
            args.injectionTier === 'turn1_core' ||
            args.injectionTier === 'domain_triggered' ||
            args.injectionTier === 'on_demand_skill'
              ? args.injectionTier
              : undefined,
          triggerGlobs: Array.isArray(args.triggerGlobs)
            ? args.triggerGlobs.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
            : undefined,
          declarativeCheck:
            args.declarativeCheck && typeof args.declarativeCheck === 'object'
              ? (args.declarativeCheck as Record<string, unknown>)
              : undefined,
          actor,
        });
        if (downgradedToProposed) {
          await recordAudit(db, {
            actor,
            action: 'learning.l5_apply_downgraded_to_proposed',
            targetType: 'learning_item',
            targetId: res.item.id,
            detail: {
              sessionId: ctx.sessionId ?? null,
              sessionRole: selfSession?.role ?? null,
              taskId: effectiveTaskId ?? null,
              taskSource: selfTask?.source ?? null,
              slug: res.item.slug,
              reason: 'l5_propose_only_guard',
            },
          });
        }
        return {
          ...(res as unknown as Record<string, unknown>),
          ...(downgradedToProposed
            ? {
                downgradedToProposed: true,
                downgradeReason: 'l5_propose_only_guard',
              }
            : {}),
        };
      }

      case 'manage_learning': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const actionRaw = typeof args.action === 'string' ? args.action.trim() : '';
        if (actionRaw !== 'archive' && actionRaw !== 'apply' && actionRaw !== 'propose') {
          throw new Error('manage_learning requires action ("archive" | "apply" | "propose")');
        }
        const [selfTaskForManage] = effectiveTaskId
          ? await db
              .select({ source: tasks.source })
              .from(tasks)
              .where(eq(tasks.id, effectiveTaskId))
              .limit(1)
          : [];
        const [selfSessionForManage] = ctx.sessionId
          ? await db
              .select({ role: sessions.role })
              .from(sessions)
              .where(eq(sessions.id, ctx.sessionId))
              .limit(1)
          : [];
        if (
          actionRaw === 'apply' &&
          isAutonomousL5SessionContext({
            sessionRole: selfSessionForManage?.role ?? null,
            taskSource: selfTaskForManage?.source ?? null,
            actor,
          })
        ) {
          await recordAudit(db, {
            actor,
            action: 'learning.l5_manage_apply_blocked',
            targetType: 'mcp_session',
            targetId: ctx.sessionId ?? effectiveTaskId ?? 'unknown',
            detail: {
              sessionRole: selfSessionForManage?.role ?? null,
              taskSource: selfTaskForManage?.source ?? null,
              reason: 'l5_propose_only_guard',
            },
          });
          return {
            ok: false,
            action: actionRaw,
            blocked: true,
            code: 'L5_PROPOSE_ONLY_BLOCKED',
            error:
              'Autonomous background L5 sessions cannot self-apply learnings; keep items in proposed status for human approval.',
            updatedCount: 0,
            items: [],
          };
        }
        const idList: string[] = [];
        if (typeof args.id === 'string' && args.id.trim()) {
          idList.push(args.id.trim());
        }
        if (Array.isArray(args.ids)) {
          for (const rawId of args.ids) {
            if (typeof rawId === 'string' && rawId.trim() && !idList.includes(rawId.trim())) {
              idList.push(rawId.trim());
            }
          }
        }
        if (idList.length === 0) {
          throw new Error('manage_learning requires id or ids');
        }
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
        const limitedIds = idList.slice(0, 25);
        const items: unknown[] = [];
        const errors: Array<{ id: string; error: string }> = [];
        for (const itemId of limitedIds) {
          try {
            if (actionRaw === 'apply') {
              const applied = await this.learningService.applyLearning(itemId, actor);
              items.push(applied.item);
            } else {
              const updated = await this.learningService.updateLearningStatus(
                itemId,
                actionRaw === 'archive' ? 'archived' : 'proposed',
                actor,
                undefined,
                undefined,
                reason,
              );
              items.push(updated);
            }
          } catch (err) {
            errors.push({ id: itemId, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return {
          ok: errors.length === 0,
          action: actionRaw,
          updatedCount: items.length,
          items,
          ...(errors.length > 0 ? { errors } : {}),
        };
      }

      case 'consume_learning_episodes': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const action = args.action === 'mark' ? 'mark' : 'list';
        const episodeIds = Array.isArray(args.episodeIds)
          ? args.episodeIds.map((x) => String(x))
          : undefined;
        const learningItemIds = Array.isArray(args.learningItemIds)
          ? args.learningItemIds.map((x) => String(x))
          : undefined;
        const status = args.status === 'skipped' ? 'skipped' : 'distilled';
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 30;
        const res = await this.learningService.consumeLearningEpisodes({
          action,
          episodeIds,
          status,
          learningItemIds,
          limit,
          actor,
          sourceTaskId: effectiveTaskId ?? null,
          sourceSessionId: ctx.sessionId ?? null,
        });
        return res as unknown as Record<string, unknown>;
      }

      case 'report_issue_to_resident': {
        if (!this.learningService) {
          throw new Error('LearningAndEvolutionService is not enabled on this server');
        }
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!message) throw new Error('report_issue_to_resident requires message');
        const res = await this.learningService.reportIssueToResident({
          message,
          fromTaskId: effectiveTaskId ?? null,
          projectId: typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null,
          actor,
        });
        return res as unknown as Record<string, unknown>;
      }

      default:
        throw new Error(`Unknown MCP tool: ${toolName}`);
    }
  }

  private async readAgentCatalogs(
    targetHost: typeof hosts.$inferSelect | undefined,
    selfTask?: TaskRow,
    channelCarrier?: { channelId: string; harness: HarnessKind },
  ) {
    const { db } = this.deps;
    const resolvedHostId = targetHost?.id;
    const hostOnline = Boolean(targetHost && this.deps.hub.isHostOnline(targetHost.id));
    const [catalogRows, quotas, channels] = await Promise.all([
      resolvedHostId
        ? db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, resolvedHostId))
        : db.select().from(modelCatalogs),
      resolvedHostId
        ? db.select().from(quotaStates).where(eq(quotaStates.hostId, resolvedHostId))
        : db.select().from(quotaStates),
      db.select().from(modelChannels).orderBy(asc(modelChannels.sortOrder), asc(modelChannels.createdAt)),
    ]);

    const hostClis = publicClis(targetHost?.clisJson ?? []);
    const cliByKind = new Map<
      string,
      { kind?: string; installed?: boolean; credentialPresent?: boolean; version?: string }
    >();
    for (const cli of hostClis) {
      if (cli?.kind) cliByKind.set(cli.kind.toLowerCase(), cli);
    }

    const catalogByHarness = new Map<string, ReturnType<typeof deserializeCatalog>>();
    for (const row of catalogRows) {
      const parsed = deserializeCatalog(
        row.hostId,
        row.harness,
        Array.isArray(row.modelsJson) ? row.modelsJson : [],
        row.updatedAt,
      );
      const key = row.harness.toLowerCase();
      if (!catalogByHarness.has(key) || parsed.models.length > (catalogByHarness.get(key)?.models.length ?? 0)) {
        catalogByHarness.set(key, parsed);
      }
    }

    const summarizeQuotas = (rows: Array<typeof quotaStates.$inferSelect>) => {
      if (rows.length === 0) return { quota: null, account: null };
      let status: 'normal' | 'warning' | 'exhausted' = 'normal';
      let maxUsed: number | null = null;
      let earliestReset: string | null = null;
      let account: Record<string, unknown> | null = null;
      for (const q of rows) {
        if (q.status === 'exhausted') status = 'exhausted';
        else if (q.status === 'warning' && status !== 'exhausted') status = 'warning';
        if (typeof q.usedPercent === 'number' && Number.isFinite(q.usedPercent)) {
          maxUsed = maxUsed === null ? q.usedPercent : Math.max(maxUsed, q.usedPercent);
        }
        const rIso = q.resetAt instanceof Date ? q.resetAt.toISOString() : q.resetAt ? String(q.resetAt) : null;
        if (rIso && (!earliestReset || rIso < earliestReset)) earliestReset = rIso;
        if (!account) {
          account = extractSafeQuotaAccountMeta(q.detailJson);
        }
      }
      return {
        quota: {
          status,
          usedPercent: maxUsed,
          remainingPercent:
            maxUsed !== null ? Math.max(0, Math.round((100 - maxUsed) * 10) / 10) : null,
          resetAt: earliestReset,
        },
        account,
      };
    };

    const nativeCatalogs: Array<Record<string, unknown>> = [];
    const subscriptions: Array<Record<string, unknown> & {
      harness: HarnessKind;
      channelId: string | null;
      models: ChannelModelDef[];
      defaultModel: string | null;
      defaultEffort: string | null;
      available: boolean;
    }> = [];

    for (const harness of NATIVE_HARNESSES) {
      const cat = catalogByHarness.get(harness);
      const cli = cliByKind.get(harness);
      const nativeQuotas = quotas.filter(
        (q) => q.harness.toLowerCase() === harness && !q.modelKey.startsWith('channel:'),
      );
      const { quota, account } = summarizeQuotas(nativeQuotas);
      const cliInstalled = cli ? cli.installed !== false : undefined;
      const installed = cat
        ? Boolean(cat.installed) && (cliInstalled ?? true)
        : cli
          ? cliInstalled === true
          : nativeQuotas.length > 0;
      let authenticated =
        cat?.authenticated ?? cli?.credentialPresent ?? (nativeQuotas.length > 0 ? true : undefined);
      if (cat?.authenticated === false || cli?.credentialPresent === false) {
        authenticated = false;
      }
      const models =
        cat && cat.models.length > 0
          ? cat.models
          : !cat && installed
            ? (FALLBACK_CATALOG_MODELS_BY_HARNESS[harness] ?? [])
            : [];
      const defaultModel =
        cat?.defaultModel ??
        models.find((m) => m.isDefault)?.id ??
        models[0]?.id ??
        (installed ? FALLBACK_DEFAULT_MODEL_BY_HARNESS[harness]?.model : null) ??
        null;
      const defaultEffort =
        cat?.defaultEffort ??
        models.find((m) => m.isDefault)?.defaultEffort ??
        models[0]?.defaultEffort ??
        (installed ? FALLBACK_DEFAULT_MODEL_BY_HARNESS[harness]?.effort : null) ??
        null;
      const isCurrentSubscription = Boolean(
        selfTask && !selfTask.channelId && selfTask.harness.toLowerCase() === harness,
      );
      const catalogSource = cat?.source ?? (installed ? 'host_probe' : 'not_installed');
      const verifiedOnHost = !cat || cat.source !== 'cross_host_cache';
      const available =
        hostOnline &&
        installed &&
        authenticated !== false &&
        quota?.status !== 'exhausted' &&
        verifiedOnHost;

      nativeCatalogs.push({
        harness,
        installed,
        authenticated: authenticated ?? null,
        source: catalogSource,
        verifiedOnHost,
        available,
        defaultModel,
        defaultEffort,
        models,
        ...(cli?.version ? { cliVersion: cli.version } : {}),
        ...(cat?.probedAt ? { probedAt: cat.probedAt } : {}),
      });

      if (installed || models.length > 0 || nativeQuotas.length > 0 || isCurrentSubscription) {
        subscriptions.push({
          subscriptionId: `native:${harness}`,
          kind: 'native_subscription',
          title: NATIVE_SUBSCRIPTION_TITLES[harness] ?? `${harness} 官方订阅`,
          harness,
          channelId: null,
          installed,
          authenticated: authenticated ?? null,
          catalogSource,
          verifiedOnHost,
          online: hostOnline,
          available,
          isCurrentSubscription,
          defaultModel,
          defaultEffort,
          models,
          ...(account ? { account } : {}),
          quota,
        });
      }
    }

    const droidNativeModels = catalogByHarness.get('droid')?.models ?? [];
    let cachedFactoryFallbackModels: ChannelModelDef[] | null = null;
    const enrichedCustomChannels: Array<Record<string, unknown>> = [];

    for (const ch of channels.filter((c) => c.enabled)) {
      const isFactorySub = ch.wireProtocol === 'factory_subscription';
      const effectiveHarness = isFactorySub
        ? 'droid'
        : channelCarrier?.channelId === ch.id
          ? channelCarrier.harness
          : ch.carrierHarness as HarnessKind;
      let chModels: ChannelModelDef[] = Array.isArray(ch.modelsJson) ? ch.modelsJson : [];
      let modelsVerifiedOnHost = true;
      if (isFactorySub && chModels.length === 0) {
        if (droidNativeModels.length > 0) {
          if (catalogByHarness.get('droid')?.source === 'cross_host_cache') {
            modelsVerifiedOnHost = false;
          }
          chModels = droidNativeModels.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            efforts: m.efforts,
            defaultEffort: m.defaultEffort,
            supportsImageInput: m.supportsImageInput,
            isDefault: m.isDefault,
          }));
        } else {
          if (!cachedFactoryFallbackModels) {
            cachedFactoryFallbackModels = this.deps.channelService
              ? await this.deps.channelService.resolveDroidCatalogModels().catch(() => [])
              : [];
          }
          chModels =
            cachedFactoryFallbackModels.length > 0
              ? cachedFactoryFallbackModels
              : (FALLBACK_CATALOG_MODELS_BY_HARNESS.droid ?? []);
        }
      }
      chModels = chModels.filter((m) => typeof m?.id === 'string').map((m) => ({
        id: m.id, displayName: m.displayName, efforts: m.efforts, defaultEffort: m.defaultEffort,
        supportsImageInput: m.supportsImageInput, isDefault: m.isDefault,
        contextWindowTokens: m.contextWindowTokens, inputPricePer1M: m.inputPricePer1M,
        outputPricePer1M: m.outputPricePer1M,
      }));
      const defaultEntry = chModels.find((m) => m.isDefault) ?? chModels[0];
      const defaultModel =
        ch.slotMappingJson?.defaultModel?.trim() || defaultEntry?.id?.trim() || null;
      const defaultEffort = defaultEntry?.defaultEffort?.trim() || 'high';
      const chQuotas = quotas.filter((q) => q.modelKey === `channel:${ch.id}`);
      const { quota, account } = summarizeQuotas(chQuotas);
      const carrierInstalled = targetHost
        ? isHarnessInstalledOnHost(targetHost.clisJson, effectiveHarness)
        : false;
      const isCurrentSubscription = Boolean(selfTask && selfTask.channelId === ch.id);
      const available =
        hostOnline &&
        carrierInstalled &&
        quota?.status !== 'exhausted' &&
        modelsVerifiedOnHost;

      enrichedCustomChannels.push({
        id: ch.id,
        slug: ch.slug,
        name: ch.name,
        carrierHarness: effectiveHarness,
        wireProtocol: ch.wireProtocol,
        defaultModel,
        defaultEffort,
        models: chModels,
        verifiedOnHost: modelsVerifiedOnHost,
        online: hostOnline,
        available,
        isCurrentSubscription,
        ...(account ? { account } : {}),
        quota,
      });

      subscriptions.push({
        subscriptionId: `channel:${ch.id}`,
        kind: isFactorySub ? 'factory_subscription' : 'custom_channel',
        title: ch.name,
        slug: ch.slug,
        harness: effectiveHarness,
        channelId: ch.id,
        wireProtocol: ch.wireProtocol,
        installed: carrierInstalled,
        authenticated: true,
        verifiedOnHost: modelsVerifiedOnHost,
        online: hostOnline,
        available,
        isCurrentSubscription,
        defaultModel,
        defaultEffort,
        models: chModels,
        ...(account ? { account } : {}),
        quota,
      });
    }

    return { subscriptions, nativeCatalogs, enrichedCustomChannels, quotas };
  }

  private async resolveMcpModel(
    hostId: string,
    channel: ResolvedChannelRef,
    harness: HarnessKind | undefined,
    model: string,
    effort: string,
    source?: TaskRow,
  ) {
    const [host] = await this.deps.db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!host || host.revokedAt) throw new Error('RESOURCE_NOT_FOUND: Host not found');
    const channelCarrier = channel.kind === 'channel' && harness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(harness)
      ? { channelId: channel.row.id, harness }
      : undefined;
    const { subscriptions } = await this.readAgentCatalogs(host, undefined, channelCarrier);
    const matches = subscriptions.filter((s) => s.models.some((entry) => entry.id === model));
    const native = matches.filter((s) => !s.channelId);
    let candidates: Array<(typeof subscriptions)[number]> = [];
    if (channel.kind === 'channel') {
      candidates = matches.filter((s) => s.channelId === channel.row.id && (!harness || s.harness === harness));
    } else if (channel.kind === 'native') {
      const target = channel.nativeHarness ?? harness ?? source?.harness ?? 'codex';
      candidates = native.filter((s) => s.harness === target && (!harness || harness === target));
    } else if (harness) {
      const exactChannel = matches.filter((s) => s.harness === harness && s.channelId === source?.channelId);
      const nativeHarness = native.filter((s) => s.harness === harness);
      candidates = exactChannel.length > 0 ? [...exactChannel, ...nativeHarness] : nativeHarness;
    } else {
      const preferredNative = native.find((s) => s.available && s.harness === source?.harness);
      if (preferredNative) {
        candidates = [preferredNative];
      } else {
        candidates = [...native, ...matches.filter((s) => s.channelId)];
      }
    }
    const selected = candidates.find((s) => s.available) ?? candidates[0];
    if (!selected) {
      throw new Error('MODEL_NOT_FOUND: model ID is absent from the target subscription. Call list_agents.');
    }
    if (!selected.available || selected.verifiedOnHost === false) {
      const reason =
        selected.online === false
          ? 'host offline'
          : selected.installed === false
            ? 'subscription not installed'
            : selected.authenticated === false
              ? 'subscription not authenticated'
              : selected.verifiedOnHost === false
                ? 'model catalog only cross-host cached, not verified on target host'
                : 'quota exhausted or subscription unavailable';
      throw new Error(
        `SUBSCRIPTION_UNAVAILABLE: MODEL_NOT_FOUND: model "${model}" on ${String(selected.subscriptionId ?? selected.channelId ?? selected.harness)} is unavailable (${reason}). Call list_agents.`,
      );
    }
    const entry = selected.models.find((m) => m.id === model)!;
    return {
      harness: harness ?? selected.harness,
      channelId: selected.channelId,
      model,
      effort: clampEffortForModel(effort, entry.efforts, entry.defaultEffort ?? selected.defaultEffort ?? 'high'),
    };
  }

  private async isParentCrossHarnessSwitched(
    parent: TaskRow,
  ): Promise<{ switched: boolean; originHarness: string | null }> {
    const parentHarnessLow = parent.harness.trim().toLowerCase();
    if (parent.originalHarness && parent.originalHarness.trim().toLowerCase() !== parentHarnessLow) {
      return { switched: true, originHarness: parent.originalHarness.trim() };
    }
    const sourceRef =
      parent.sourceRefJson && typeof parent.sourceRefJson === 'object'
        ? (parent.sourceRefJson as Record<string, unknown>)
        : null;
    const extSourceHarness =
      typeof sourceRef?.sourceHarness === 'string' ? sourceRef.sourceHarness.trim() : '';
    if (extSourceHarness && extSourceHarness.toLowerCase() !== parentHarnessLow) {
      return { switched: true, originHarness: extSourceHarness };
    }
    const [latestSwitch] = await this.deps.db
      .select({ fromHarness: executorSwitches.fromHarness, toHarness: executorSwitches.toHarness })
      .from(executorSwitches)
      .where(eq(executorSwitches.taskId, parent.id))
      .orderBy(desc(executorSwitches.createdAt))
      .limit(1);
    if (
      latestSwitch &&
      latestSwitch.toHarness.trim().toLowerCase() === parentHarnessLow &&
      latestSwitch.fromHarness.trim().toLowerCase() !== parentHarnessLow
    ) {
      return { switched: true, originHarness: latestSwitch.fromHarness.trim() };
    }
    return { switched: false, originHarness: null };
  }

  private async resolveChannelReference(rawChannelArg: unknown): Promise<ResolvedChannelRef> {
    if (rawChannelArg === undefined) {
      return { kind: 'omitted' };
    }
    if (rawChannelArg === null) {
      return { kind: 'native' };
    }
    const raw = typeof rawChannelArg === 'string' ? rawChannelArg.trim() : '';
    const low = raw.toLowerCase();
    if (!raw || low === 'null' || low === 'none' || low === 'native') {
      return { kind: 'native' };
    }
    if (low.startsWith('native:')) {
      const suffix = low.slice('native:'.length).trim();
      if ((HARNESS_KINDS as readonly string[]).includes(suffix) && suffix !== 'pty') {
        return { kind: 'native', nativeHarness: suffix as HarnessKind };
      }
      throw new Error('RESOURCE_NOT_FOUND: unknown native subscription. Call list_agents.');
    }

    const lookupKey = low.startsWith('channel:') ? raw.slice('channel:'.length).trim() : raw;
    const lookupLow = lookupKey.toLowerCase();
    const allChannels = await this.deps.db.select().from(modelChannels);
    const found =
      allChannels.find((ch) => ch.id === lookupKey) ??
      allChannels.find((ch) => ch.slug.trim().toLowerCase() === lookupLow) ??
      allChannels.find((ch) => ch.name.trim().toLowerCase() === lookupLow);

    if (!found) {
      throw new Error(
        `未找到模型渠道 "${raw}"，请先调用 list_agents 查看可用的 channelId / subscriptions`,
      );
    }
    if (!found.enabled) {
      throw new Error(`自定义模型渠道「${found.name}」当前已禁用`);
    }

    const isFactorySub = found.wireProtocol === 'factory_subscription';
    const carrierHarness = (isFactorySub ? 'droid' : found.carrierHarness) as HarnessKind;
    let models: ChannelModelDef[] = Array.isArray(found.modelsJson) ? found.modelsJson : [];
    if (isFactorySub && models.length === 0) {
      const resolvedDroid = this.deps.channelService
        ? await this.deps.channelService.resolveDroidCatalogModels().catch(() => [])
        : [];
      models =
        resolvedDroid.length > 0 ? resolvedDroid : (FALLBACK_CATALOG_MODELS_BY_HARNESS.droid ?? []);
    }
    const defaultEntry = models.find((m) => m.isDefault) ?? models[0];
    const defaultModel =
      found.slotMappingJson?.defaultModel?.trim() ||
      defaultEntry?.id?.trim() ||
      (isFactorySub ? FALLBACK_DEFAULT_MODEL_BY_HARNESS.droid.model : 'default');
    const defaultEffort = defaultEntry?.defaultEffort?.trim() || 'high';

    return {
      kind: 'channel',
      row: found,
      carrierHarness,
      models,
      defaultModel,
      defaultEffort,
    };
  }

  private async shouldSwitchParentChannelToNative(
    hostId: string | undefined,
    harness: HarnessKind,
    parentChannelId: string | null | undefined,
    explicitModel: string,
  ): Promise<boolean> {
    if (!parentChannelId || !explicitModel.trim()) return false;
    const norm = explicitModel.trim().toLowerCase();
    const [parentCh] = await this.deps.db
      .select()
      .from(modelChannels)
      .where(eq(modelChannels.id, parentChannelId))
      .limit(1);
    if (parentCh) {
      const chModels = Array.isArray(parentCh.modelsJson) ? parentCh.modelsJson : [];
      const inParentChannel =
        chModels.some(
          (m) =>
            m &&
            typeof m.id === 'string' &&
            (m.id.trim().toLowerCase() === norm ||
              (typeof m.displayName === 'string' && m.displayName.trim().toLowerCase() === norm)),
        ) || parentCh.slotMappingJson?.defaultModel?.trim().toLowerCase() === norm;
      if (inParentChannel) return false;
    }

    if (harness === 'claude' && ['opus', 'sonnet', 'haiku'].includes(norm)) {
      return true;
    }
    if (!hostId) return false;
    const rows = await this.deps.db
      .select()
      .from(modelCatalogs)
      .where(and(eq(modelCatalogs.hostId, hostId), eq(modelCatalogs.harness, harness)));
    for (const row of rows) {
      const cat = deserializeCatalog(
        row.hostId,
        row.harness,
        Array.isArray(row.modelsJson) ? row.modelsJson : [],
        row.updatedAt,
      );
      if (!cat.installed) continue;
      if (
        cat.models.some((m) => {
          const idLow = m.id.trim().toLowerCase();
          if (idLow === norm) return true;
          if (harness === 'antigravity') {
            const cReq = norm.replace(/-/g, '');
            const cLive = idLow.replace(/-/g, '');
            if (cLive === cReq || cLive.startsWith(cReq)) return true;
          }
          return false;
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private async inferSubscriptionFromModel(
    hostId: string | undefined,
    requestedModel: string,
    preferredHarness?: HarnessKind,
  ): Promise<{ harness: HarnessKind; channelId: string | null; model: string; effort: string } | null> {
    const req = requestedModel.trim();
    if (!req) return null;
    const norm = req.toLowerCase();

    const [catalogRows, quotas, channels, hostRows] = await Promise.all([
      hostId
        ? this.deps.db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, hostId))
        : this.deps.db.select().from(modelCatalogs),
      hostId
        ? this.deps.db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId))
        : this.deps.db.select().from(quotaStates),
      this.deps.db
        .select()
        .from(modelChannels)
        .where(eq(modelChannels.enabled, true))
        .orderBy(asc(modelChannels.sortOrder), asc(modelChannels.createdAt)),
      hostId
        ? this.deps.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1)
        : Promise.resolve([]),
    ]);

    const exhaustedHarnesses = new Set(
      quotas
        .filter((q) => !q.modelKey.startsWith('channel:') && q.status === 'exhausted')
        .map((q) => q.harness.toLowerCase()),
    );
    const exhaustedChannels = new Set(
      quotas
        .filter((q) => q.modelKey.startsWith('channel:') && q.status === 'exhausted')
        .map((q) => q.modelKey.slice('channel:'.length)),
    );

    const nativeMatches: Array<{ harness: HarnessKind; model: string; effort: string }> = [];
    const seenNative = new Set<string>();
    for (const row of catalogRows) {
      const harness = row.harness as HarnessKind;
      if (harness === 'pty' || seenNative.has(harness)) continue;
      const cat = deserializeCatalog(
        row.hostId,
        row.harness,
        Array.isArray(row.modelsJson) ? row.modelsJson : [],
        row.updatedAt,
      );
      if (!cat.installed || cat.authenticated === false || cat.source === 'cross_host_cache') continue;
      const matched = cat.models.find((m) => {
        const lid = m.id.trim().toLowerCase();
        if (lid === norm) return true;
        if (typeof m.displayName === 'string' && m.displayName.trim().toLowerCase() === norm) {
          return true;
        }
        if (harness === 'antigravity') {
          const cReq = norm.replace(/-/g, '');
          const cLive = lid.replace(/-/g, '');
          if (cLive === cReq || cLive.startsWith(cReq)) return true;
        }
        return false;
      });
      if (matched) {
        seenNative.add(harness);
        nativeMatches.push({
          harness,
          model: matched.id,
          effort: matched.defaultEffort || cat.defaultEffort || 'high',
        });
      } else if (harness === 'claude' && ['opus', 'sonnet', 'haiku'].includes(norm)) {
        seenNative.add('claude');
        nativeMatches.push({ harness: 'claude', model: norm, effort: cat.defaultEffort || 'high' });
      }
    }

    if (
      !seenNative.has('claude') &&
      ['opus', 'sonnet', 'haiku'].includes(norm) &&
      hostRows[0] &&
      isHarnessInstalledOnHost(hostRows[0].clisJson, 'claude')
    ) {
      nativeMatches.push({ harness: 'claude', model: norm, effort: 'high' });
    }

    if (nativeMatches.length > 0) {
      const picked =
        (preferredHarness
          ? nativeMatches.find(
              (m) => m.harness === preferredHarness && !exhaustedHarnesses.has(m.harness),
            )
          : undefined) ??
        nativeMatches.find((m) => !exhaustedHarnesses.has(m.harness)) ??
        nativeMatches[0]!;
      if (hostId) {
        const live = await resolveLiveHarnessModel(
          this.deps.db,
          hostId,
          picked.harness,
          picked.model,
          picked.effort,
        ).catch(() => ({ model: picked.model, effort: picked.effort }));
        return {
          harness: picked.harness,
          channelId: null,
          model: live.model || picked.model,
          effort: live.effort || picked.effort,
        };
      }
      return {
        harness: picked.harness,
        channelId: null,
        model: picked.model,
        effort: picked.effort,
      };
    }

    const channelMatches: Array<{
      harness: HarnessKind;
      channelId: string;
      model: string;
      effort: string;
    }> = [];
    for (const ch of channels) {
      const isFactorySub = ch.wireProtocol === 'factory_subscription';
      const carrierHarness = (isFactorySub ? 'droid' : ch.carrierHarness) as HarnessKind;
      if (exhaustedChannels.has(ch.id)) continue;
      if (hostRows[0] && !isHarnessInstalledOnHost(hostRows[0].clisJson, carrierHarness)) continue;
      let models: ChannelModelDef[] = Array.isArray(ch.modelsJson) ? ch.modelsJson : [];
      if (isFactorySub && models.length === 0 && this.deps.channelService) {
        models = await this.deps.channelService.resolveDroidCatalogModels().catch(() => []);
      }
      const matched = models.find(
        (m) =>
          m &&
          typeof m.id === 'string' &&
          (m.id.trim().toLowerCase() === norm ||
            (typeof m.displayName === 'string' && m.displayName.trim().toLowerCase() === norm)),
      );
      if (matched) {
        channelMatches.push({
          harness: carrierHarness,
          channelId: ch.id,
          model: matched.id.trim(),
          effort: matched.defaultEffort?.trim() || 'high',
        });
      } else if (ch.slotMappingJson?.defaultModel?.trim().toLowerCase() === norm) {
        channelMatches.push({
          harness: carrierHarness,
          channelId: ch.id,
          model: ch.slotMappingJson.defaultModel.trim(),
          effort: 'high',
        });
      }
    }

    if (channelMatches.length > 0) {
      return (
        channelMatches.find((m) => !exhaustedChannels.has(m.channelId)) ?? channelMatches[0]!
      );
    }

    return null;
  }

  private async assertDispatchSubscriptionAvailable(
    hostId: string,
    harness: HarnessKind,
    channelId: string | null,
  ): Promise<void> {
    if (!channelId && harness === 'pty') return;
    if (!this.deps.hub.isHostOnline(hostId)) {
      throw new Error(`HOST_OFFLINE: host ${hostId} is offline; cannot dispatch`);
    }
    const [host] = await this.deps.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host || host.revokedAt) throw new Error('RESOURCE_NOT_FOUND: Host not found');
    const { subscriptions, nativeCatalogs } = await this.readAgentCatalogs(host);
    if (channelId) {
      const sub = subscriptions.find((s) => s.channelId === channelId);
      if (!sub) {
        throw new Error(
          `SUBSCRIPTION_UNAVAILABLE: channel ${channelId} is unavailable on host ${hostId}. Call list_agents.`,
        );
      }
      if (sub.available === false) {
        throw new Error(
          `SUBSCRIPTION_UNAVAILABLE: channel ${channelId} for harness ${harness} is unavailable on host ${hostId}. Call list_agents.`,
        );
      }
      return;
    }
    const sub = subscriptions.find((s) => !s.channelId && s.harness === harness);
    if (sub && sub.available === false) {
      throw new Error(
        `SUBSCRIPTION_UNAVAILABLE: native subscription ${harness} is unavailable on host ${hostId}. Call list_agents.`,
      );
    }
    const cat = nativeCatalogs.find((c) => c.harness === harness);
    if (
      cat &&
      (cat.installed === false || cat.verifiedOnHost === false || cat.authenticated === false)
    ) {
      throw new Error(
        `SUBSCRIPTION_UNAVAILABLE: native subscription ${harness} is not installed, unverified, or unauthenticated on host ${hostId}. Call list_agents.`,
      );
    }
    const clis = Array.isArray(host.clisJson) ? host.clisJson : [];
    const cliEntry = clis.find(
      (c) =>
        c &&
        typeof c === 'object' &&
        String((c as { kind?: unknown }).kind ?? '').toLowerCase() === harness.toLowerCase(),
    ) as { installed?: unknown; credentialPresent?: unknown } | undefined;
    if (cliEntry && (cliEntry.installed === false || cliEntry.credentialPresent === false)) {
      throw new Error(
        `SUBSCRIPTION_UNAVAILABLE: native subscription ${harness} is not installed or not authenticated on host ${hostId}. Call list_agents.`,
      );
    }
  }

  private async resolveChildExecutor(
    parent: TaskRow,
    role: StandardRole,
    explicit: {
      harness?: HarnessKind;
      channelId?: string | null;
      model?: string;
      effort?: string;
      mcp?: boolean;
    },
  ): Promise<{
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
    permissionLevel: PermissionLevel;
    originHarness: string | null;
    teamTemplateId: string | null;
  }> {
    const templateRef = parent.teamTemplateId?.trim();
    const archived = parent.sourceRefJson?.archivedTeamTemplate as { id?: string } | undefined;
    const template = !templateRef && archived ? null : await this.deps.teamService.getTemplate(templateRef);
    const missingId = template ? null : templateRef || archived?.id;
    const roleResolved = missingId
      ? null
      : await this.deps.teamService.resolveTemplateRole(parent.hostId, template, role);
    const sw = await this.isParentCrossHarnessSwitched(parent);
    const context = { originHarness: sw.originHarness, teamTemplateId: templateRef ? template?.id ?? null : null };
    const hasExplicitTemplate = Boolean(templateRef || archived?.id);
    const inheritedFullAuto =
      parent.permissionLevel === 'full_auto' && role !== 'supervisor' && role !== 'reviewer';
    const defaultPerm: PermissionLevel = hasExplicitTemplate
      ? (roleResolved?.permissionLevel ??
          (role === 'reviewer' || role === 'supervisor'
            ? 'read_only'
            : ((parent.permissionLevel as PermissionLevel) ?? 'auto_in_worktree')))
      : inheritedFullAuto
        ? 'full_auto'
        : role === 'reviewer' || role === 'supervisor'
          ? 'read_only'
          : (roleResolved?.permissionLevel ?? (parent.permissionLevel as PermissionLevel) ?? 'auto_in_worktree');

    const channelRef = await this.resolveChannelReference(explicit.channelId);
    const explicitHarness =
      explicit.harness ?? (channelRef.kind === 'native' ? channelRef.nativeHarness : undefined);
    const explicitModel = explicit.model?.trim() || '';
    const explicitEffort = explicit.effort?.trim() || '';

    if ((explicit.mcp || missingId) && explicitModel) {
      const selected = await this.resolveMcpModel(
        parent.hostId, channelRef, explicit.harness, explicitModel, explicitEffort, parent,
      );
      return { ...selected, permissionLevel: defaultPerm, ...context };
    }

    // Branch 1: Explicit target subscription/custom channel (never clobbered by parent.channelId!)
    if (channelRef.kind === 'channel') {
      const isFactorySub = channelRef.row.wireProtocol === 'factory_subscription';
      const chosenHarness: HarnessKind = isFactorySub
        ? 'droid'
        : explicitHarness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(explicitHarness)
          ? explicitHarness
          : channelRef.carrierHarness;
      if (explicit.mcp) {
        await this.assertDispatchSubscriptionAvailable(parent.hostId, chosenHarness, channelRef.row.id);
      }
      const sameChannel = parent.channelId === channelRef.row.id;
      const chosenModel =
        explicitModel ||
        (sameChannel ? parent.model : '') ||
        channelRef.defaultModel ||
        'default';
      const chosenEffort =
        explicitEffort ||
        (sameChannel ? parent.effort : '') ||
        channelRef.defaultEffort ||
        roleResolved?.effort ||
        'high';
      return {
        harness: chosenHarness,
        channelId: channelRef.row.id,
        model: chosenModel,
        effort: chosenEffort,
        permissionLevel: defaultPerm,
        ...context,
      };
    }

    // Branch 2: Explicit harness or explicit native channel
    if (explicitHarness !== undefined || (channelRef.kind === 'native' && roleResolved)) {
      const targetHarness = (explicitHarness ?? parent.harness) as HarnessKind;
      if (targetHarness === parent.harness && channelRef.kind !== 'native') {
        const switchToNative = await this.shouldSwitchParentChannelToNative(
          parent.hostId,
          targetHarness,
          parent.channelId,
          explicitModel,
        );
        const inheritedChannelId = switchToNative ? null : (parent.channelId ?? null);
        if (explicit.mcp) {
          await this.assertDispatchSubscriptionAvailable(parent.hostId, targetHarness, inheritedChannelId);
        }
        const reqModel = explicitModel || parent.model;
        const reqEffort = explicitEffort || parent.effort || 'high';
        const live =
          inheritedChannelId || targetHarness === 'pty'
            ? { model: reqModel, effort: reqEffort }
            : await resolveLiveHarnessModel(
                this.deps.db,
                parent.hostId,
                targetHarness,
                reqModel,
                reqEffort,
              ).catch(() => ({ model: reqModel, effort: reqEffort }));
        return {
          harness: targetHarness,
          channelId: inheritedChannelId,
          model: live.model,
          effort: live.effort,
          permissionLevel: defaultPerm,
          ...context,
        };
      }

      if (explicit.mcp) {
        await this.assertDispatchSubscriptionAvailable(parent.hostId, targetHarness, null);
      }
      const reqEffort =
        explicitEffort ||
        (roleResolved?.harness === targetHarness ? roleResolved.effort : '') ||
        FALLBACK_DEFAULT_MODEL_BY_HARNESS[targetHarness]?.effort ||
        'high';
      const live =
        targetHarness === 'pty'
          ? { model: explicitModel, effort: reqEffort }
          : await resolveLiveHarnessModel(
              this.deps.db,
              parent.hostId,
              targetHarness,
              explicitModel,
              reqEffort,
            ).catch(() => ({ model: explicitModel, effort: reqEffort }));
      const roleFallbackModel =
        roleResolved?.harness === targetHarness && !roleResolved.channelId ? roleResolved.model : '';
      return {
        harness: targetHarness,
        channelId: null,
        model:
          live.model ||
          roleFallbackModel ||
          FALLBACK_DEFAULT_MODEL_BY_HARNESS[targetHarness]?.model ||
          'default',
        effort: live.effort || reqEffort,
        permissionLevel: defaultPerm,
        ...context,
      };
    }

    // Branch 3: Model specified without harness/channelId -> infer target subscription from catalogs/channels
    if (explicitModel) {
      const inferred = await this.inferSubscriptionFromModel(
        parent.hostId,
        explicitModel,
        sw.switched ? (parent.harness as HarnessKind) : undefined,
      );
      if (inferred) {
        return {
          harness: inferred.harness,
          channelId: inferred.channelId,
          model: inferred.model,
          effort: explicitEffort || inferred.effort,
          permissionLevel: defaultPerm,
          ...context,
        };
      }
    }

    // Branch 4: Pure role/switched-parent inheritance (preserves existing cross-harness boundaries)
    if (!roleResolved) throw new TeamTemplateNotFoundError(missingId!);
    if (sw.switched) {
      const inheritedHarness = parent.harness as HarnessKind;
      const inheritedChannelId = parent.channelId ?? null;
      if (explicit.mcp) {
        await this.assertDispatchSubscriptionAvailable(parent.hostId, inheritedHarness, inheritedChannelId);
      }
      const reqModel = explicitModel || parent.model;
      const reqEffort = explicitEffort || parent.effort || 'high';
      const live =
        inheritedChannelId || inheritedHarness === 'pty'
          ? { model: reqModel, effort: reqEffort }
          : await resolveLiveHarnessModel(
              this.deps.db,
              parent.hostId,
              inheritedHarness,
              reqModel,
              reqEffort,
            ).catch(() => ({ model: reqModel, effort: reqEffort }));
      return {
        harness: inheritedHarness,
        channelId: inheritedChannelId,
        model: live.model,
        effort: live.effort,
        permissionLevel: defaultPerm,
        ...context,
      };
    }

    if (explicit.mcp) {
      await this.assertDispatchSubscriptionAvailable(
        parent.hostId,
        roleResolved.harness,
        roleResolved.channelId,
      );
    }
    return {
      harness: roleResolved.harness,
      channelId: roleResolved.channelId,
      model: explicitModel || roleResolved.model,
      effort: explicitEffort || roleResolved.effort,
      permissionLevel: defaultPerm,
      ...context,
    };
  }

  private async resolveInheritedBridgeCapabilities(
    parent: TaskRow,
    targetHarness: HarnessKind,
    targetChannelId: string | null,
    worktreePath: string | null,
    originHarness: string | null,
  ): Promise<{ bridgeMcpNames?: string[]; bridgeSkillSlugs?: string[] }> {
    const parentAnchor = lookupHarnessAnchor(
      parent.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
      targetHarness,
      targetChannelId,
      parent.sourceRefJson,
    );
    if (parentAnchor && (parentAnchor.bridgedMcps?.length || parentAnchor.bridgedSkills?.length)) {
      return {
        ...(parentAnchor.bridgedMcps?.length ? { bridgeMcpNames: parentAnchor.bridgedMcps } : {}),
        ...(parentAnchor.bridgedSkills?.length ? { bridgeSkillSlugs: parentAnchor.bridgedSkills } : {}),
      };
    }
    if (
      originHarness &&
      originHarness.toLowerCase() !== targetHarness.toLowerCase() &&
      this.deps.hub.isHostOnline(parent.hostId)
    ) {
      const preflight = await evaluateSwitchPreflight(this.deps.db, this.deps.hub, {
        hostId: parent.hostId,
        worktreePath: worktreePath ?? parent.worktreePath,
        sourceHarness: originHarness,
        targetHarness,
        targetChannelId,
        events: [],
        importedEvents: [],
      }).catch(() => null);
      if (preflight) {
        return {
          ...(preflight.autoBridgeMcps.length > 0 ? { bridgeMcpNames: preflight.autoBridgeMcps } : {}),
          ...(preflight.autoBridgeSkills.length > 0 ? { bridgeSkillSlugs: preflight.autoBridgeSkills } : {}),
        };
      }
    }
    return {};
  }

  async submitPlan(
    taskId: string,
    rawSteps: Partial<PlanStepItem>[],
    requireApproval = true,
    actor = 'orchestrator',
    mcp?: { hostId?: string },
    expectedUpdatedAt?: string,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const task = requireOwned(mcp?.hostId, row, 'Task');
    if (mcp && !requireApproval) this.assertHostOnline(task.hostId);

    validatePlanGraph(rawSteps);
    const normalized: PlanStepItem[] = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const s = rawSteps[i] ?? {};
      if (mcp) assertMcpExecutor(s);
      const role = (mcp ? parseMcpRole(s.role) : STANDARD_ROLES.find((candidate) => candidate === s.role))
        ?? 'implementer';
      const resolved = await this.resolveChildExecutor(task, role, {
        harness: s.harness as HarnessKind | undefined,
        channelId: s.channelId,
        model: s.model,
        effort: s.effort,
        mcp: Boolean(mcp),
      });
      normalized.push({
        stepNo: s.stepNo ?? i + 1,
        title: (s.title || `步骤 ${i + 1}`).trim(),
        role,
        goal: (s.goal || s.title || '').trim(),
        harness: resolved.harness,
        channelId: resolved.channelId,
        model: resolved.model,
        effort: resolved.effort,
        dependsOn: s.dependsOn ?? [],
        designArtifactId: s.designArtifactId,
        subtaskId: null,
        status: 'pending',
      });
    }

    const planId = `pln_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = await db.transaction(async tx => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for('update');
      const [prior] = await tx.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).for('update');
      if (prior && !requireApproval) throw new Error('PLAN_CONFLICT: revised plans require review');
      if (prior) checkPlanVersion(prior, expectedUpdatedAt ?? '', 'rejected');
      else if (expectedUpdatedAt) throw new Error('PLAN_CONFLICT: missing prior plan');
      const updatedAt = nextVersion(prior?.updatedAt);
      const values = {
        id: planId, taskId, status: 'pending_review', stepsJson: normalized,
        feedbackNote: null, createdAt: updatedAt, updatedAt,
      };
      if (prior) await tx.update(taskPlans).set(values).where(eq(taskPlans.id, prior.id));
      else await tx.insert(taskPlans).values(values);
      if (requireApproval) {
        await tx.update(tasks).set({ status: 'plan_review', updatedAt }).where(eq(tasks.id, taskId));
      }
      return updatedAt;
    });

    // Also persist human-readable .agents/task/plan.md if worktree exists
    if (task.worktreePath) {
      const md = [
        `# 任务执行计划：${task.title}`,
        '',
        ...normalized.map(
          (st) =>
            `- **${String(st.stepNo).padStart(2, '0')} [${st.role}] ${st.title}** (${st.harness}/${st.model})` +
            (st.dependsOn.length ? ` · 依赖步骤 ${st.dependsOn.join(', ')}` : '') +
            `\n  ${st.goal}`,
        ),
      ].join('\n');
      await this.deps.contextService
        .writeTaskArtifact(task, { relPath: 'plan.md', content: md, kind: 'plan', title: '经理拆解计划' })
        .catch(() => {});
    }

    await recordAudit(db, {
      actor,
      action: 'plan.submitted',
      targetType: 'task',
      targetId: taskId,
      detail: { stepsCount: normalized.length, requireApproval },
    });

    if (requireApproval) {
      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId, status: 'plan_review', planStatus: 'pending_review', planUpdatedAt: now.toISOString() }),
      );
      await this.deps.pushService
        .notifyOwner({
          title: 'CC-AGENT · 经理计划待确认',
          body: `「${task.title}」已拆解 ${normalized.length} 个子任务，等待确认派发。`,
          url: `/?task=${encodeURIComponent(taskId)}`,
          urgent: true,
        })
        .catch(() => {});
      return {
        planId, updatedAt: now.toISOString(),
        taskId,
        status: 'pending_review',
        steps: normalized,
      };
    }

    const approvedRes = await this.approvePlan(taskId, now.toISOString(), actor, undefined, undefined, mcp);
    return approvedRes;
  }

  async getPlan(taskId: string): Promise<{ plan: TaskPlanRow | null; steps: PlanStepItem[]; subtasks: TaskRow[] }> {
    const { db } = this.deps;
    const [[plan], subtasks] = await Promise.all([
      db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.parentTaskId, taskId)).orderBy(asc(tasks.createdAt)),
    ]);
    return {
      plan: plan ?? null,
      steps: ((plan?.stepsJson ?? []) as PlanStepItem[]),
      subtasks,
    };
  }

  async updatePlan(
    taskId: string,
    steps: Partial<PlanStepItem>[],
    expectedUpdatedAt: string,
    actor: string,
  ): Promise<{ plan: TaskPlanRow; steps: PlanStepItem[] }> {
    const { db } = this.deps;
    const [existing] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1);
    if (!existing) throw new Error('Plan not found for task');

    checkPlanVersion(existing, expectedUpdatedAt);
    validatePlanGraph(steps);
    const normalized: PlanStepItem[] = steps.map((s, idx) => ({
      stepNo: s.stepNo ?? idx + 1,
      title: (s.title || `步骤 ${idx + 1}`).trim(),
      role: (STANDARD_ROLES.includes(s.role as StandardRole) ? s.role : 'implementer') as StandardRole,
      goal: (s.goal || '').trim(),
      harness: s.harness,
      channelId: s.channelId ?? null,
      model: s.model,
      effort: s.effort,
      dependsOn: s.dependsOn ?? [],
      designArtifactId: s.designArtifactId,
      subtaskId: null,
      status: 'pending',
    }));

    const [fresh] = await db.update(taskPlans)
      .set({ stepsJson: normalized, updatedAt: nextVersion(existing.updatedAt) })
      .where(and(eq(taskPlans.id, existing.id), eq(taskPlans.status, 'pending_review'),
        eq(taskPlans.updatedAt, existing.updatedAt))).returning();
    if (!fresh) throw new Error('PLAN_CONFLICT: refresh plan');

    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (task?.worktreePath) {
      const md = [
        `# 任务执行计划：${task.title}`,
        '',
        ...normalized.map(
          (st) =>
            `- **${String(st.stepNo).padStart(2, '0')} [${st.role}] ${st.title}** (${st.harness || 'auto'}${st.channelId ? `@${st.channelId}` : ''}/${st.model || 'default'})` +
            (st.dependsOn.length ? ` · 依赖步骤 ${st.dependsOn.join(', ')}` : '') +
            `\n  ${st.goal}`,
        ),
      ].join('\n');
      await this.deps.contextService
        .writeTaskArtifact(task, { relPath: 'plan.md', content: md, kind: 'plan', title: '经理拆解计划' })
        .catch(() => {});
    }

    await recordAudit(db, {
      actor,
      action: 'plan.updated',
      targetType: 'task',
      targetId: taskId,
      detail: { stepsCount: normalized.length },
    });

    this.deps.hub.broadcastToClients(createWSFrame('task.updated', {
      taskId, planStatus: fresh.status, planUpdatedAt: fresh.updatedAt.toISOString(),
    }));
    return { plan: fresh, steps: normalized };
  }

  // All scheduler writes merge into the latest locked row. Never hold a transaction
  // across Host RPC: the child may settle before the start call returns.
  private async mutateApprovedSteps<T>(
    planId: string,
    mutate: (steps: PlanStepItem[]) => T | undefined,
  ): Promise<T | undefined> {
    return this.deps.db.transaction(async tx => {
      const [plan] = await tx.select().from(taskPlans).where(eq(taskPlans.id, planId)).for('update');
      if (!plan || plan.status !== 'approved') return;
      const steps = plan.stepsJson as PlanStepItem[];
      const result = mutate(steps);
      if (result === undefined) return;
      await tx.update(taskPlans).set({ stepsJson: steps, updatedAt: nextVersion(plan.updatedAt) })
        .where(eq(taskPlans.id, planId));
      return result;
    });
  }

  private async dispatchReadySteps(plan: TaskPlanRow, actor: string, mcp?: { hostId?: string }) {
    const dispatched: string[] = [];
    const errors: number[] = [];
    for (const { stepNo } of plan.stepsJson as PlanStepItem[]) {
      const step = await this.mutateApprovedSteps(plan.id, steps => {
        const candidate = steps.find(s => s.stepNo === stepNo);
        if (!candidate || !candidate.dependsOn.every(dep =>
          steps.some(s => s.stepNo === dep && s.status === 'completed'))) return;
        const stale = candidate.status === 'dispatching' && Date.now() - (candidate.reservedAt ?? 0) > 120_000;
        if (candidate.status !== 'pending' && !stale) return;
        // The reservation is also the child primary key. A lost response can
        // always be reconciled against the same task, including queued starts.
        candidate.subtaskId ??= 't-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        candidate.status = 'dispatching';
        candidate.reservedAt = Date.now();
        delete candidate.dispatchError;
        return candidate;
      });
      if (!step) continue;
      const id = step.subtaskId!;
      let failure: string | undefined;
      try {
        await this.dispatchSubtask({
          parentTaskId: plan.taskId, reservedTaskId: id, planId: plan.id, mcp,
          role: step.role, title: step.title, goal: step.goal, harness: step.harness,
          channelId: step.channelId, model: step.model, effort: step.effort,
          designArtifactId: step.designArtifactId, stepNo, actor,
        });
      } catch (err) {
        // A child may already be running even when bookkeeping after start failed.
        const [child] = await this.deps.db.select().from(tasks).where(eq(tasks.id, id));
        const [session] = await this.deps.db.select().from(sessions)
          .where(eq(sessions.taskId, id)).orderBy(desc(sessions.startedAt)).limit(1);
        const started = session && (session.status !== 'failed' || session.externalThreadId);
        if (!child || (!started && child.status !== 'queued' && child.status !== 'running')) {
          failure = redactSecrets((err instanceof Error ? err.message : String(err)) || 'Dispatch failed').slice(0, 500);
        }
      }
      await this.mutateApprovedSteps(plan.id, steps => {
        const current = steps.find(s => s.stepNo === stepNo && s.subtaskId === id);
        if (!current || current.status !== 'dispatching' || current.reservedAt !== step.reservedAt) return;
        delete current.reservedAt;
        current.status = failure ? 'pending' : 'dispatched';
        if (failure) current.dispatchError = failure;
        return true;
      });
      if (failure) errors.push(stepNo);
      else dispatched.push(id);
    }
    if (errors.length || dispatched.length) {
      this.deps.hub.broadcastToClients(createWSFrame('task.updated', {
        taskId: plan.taskId, planStatus: 'approved', dispatchFailedSteps: errors, dispatchedSubtaskIds: dispatched,
      }));
    }
    return { dispatched, errors };
  }

  async approvePlan(
    taskId: string,
    expectedUpdatedAt: string,
    actor: string,
    ip?: string,
    userAgent?: string,
    mcp?: { hostId?: string },
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [[task], [plan]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1),
      db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1),
    ]);
    if (!task) throw new Error('Task not found');
    if (!plan) throw new Error('No submitted plan found for task');

    const retry = plan.status === 'approved';
    checkPlanVersion(plan, expectedUpdatedAt, retry ? 'approved' : 'pending_review');
    const submitted = plan.stepsJson as PlanStepItem[];
    validatePlanGraph(submitted);
    if (retry && !submitted.some(step => (step.status === 'pending' ||
        (step.status === 'dispatching' && Date.now() - (step.reservedAt ?? 0) > 120_000)) &&
        step.dependsOn.every(no => submitted.some(dep => dep.stepNo === no && dep.status === 'completed')))) {
      throw new Error('PLAN_CONFLICT: approved plan has no retryable steps');
    }
    const now = nextVersion(plan.updatedAt);
    await db.transaction(async tx => {
      const [saved] = await tx.update(taskPlans)
        .set({ status: 'approved', updatedAt: now })
        .where(and(eq(taskPlans.id, plan.id), eq(taskPlans.status, plan.status), eq(taskPlans.updatedAt, plan.updatedAt)))
        .returning();
      if (!saved) throw new Error('PLAN_CONFLICT: refresh plan');
      if (!retry) await tx.update(tasks).set({ status: 'running', updatedAt: now }).where(eq(tasks.id, taskId));
    });

    const { dispatched: dispatchedSubtaskIds, errors } = await this.dispatchReadySteps(plan, actor, mcp);
    const { steps, plan: latest } = await this.getPlan(taskId);

    await recordAudit(db, {
      actor,
      action: retry ? 'plan.dispatch_retried' : 'plan.approved',
      targetType: 'task',
      targetId: taskId,
      detail: { dispatchedSubtaskIds },
      ip,
      userAgent,
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        ...(!retry ? { status: 'running' } : {}),
        planStatus: 'approved', planUpdatedAt: latest?.updatedAt.toISOString(),
        dispatchedSubtaskIds,
      }),
    );

    // Statelessly wake parent orchestrator (D39) if it already has an orchestrator session
    if (!retry) await this.wakeParentOrchestrator(
      task,
      `[PLAN_APPROVED] 用户已确认计划。已自动并行派发无前置依赖子任务：${dispatchedSubtaskIds.join(', ') || '无'}。后续子任务完成时系统将自动通过 resume 唤醒你。`,
      actor,
    ).catch(() => {});

    return {
      ok: errors.length === 0,
      dispatchFailedSteps: errors,
      updatedAt: latest?.updatedAt.toISOString(),
      planId: plan.id,
      taskId,
      status: 'approved',
      dispatchedSubtaskIds,
      steps,
    };
  }

  async rejectPlan(
    taskId: string,
    feedbackNote: string,
    expectedUpdatedAt: string,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [[task], [plan]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1),
      db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1),
    ]);
    if (!task) throw new Error('Task not found');
    if (!plan) throw new Error('No submitted plan found for task');

    checkPlanVersion(plan, expectedUpdatedAt);
    const now = nextVersion(plan.updatedAt);
    await db.transaction(async tx => {
      const [saved] = await tx.update(taskPlans)
        .set({ status: 'rejected', feedbackNote, updatedAt: now })
        .where(and(eq(taskPlans.id, plan.id), eq(taskPlans.status, 'pending_review'),
          eq(taskPlans.updatedAt, plan.updatedAt))).returning();
      if (!saved) throw new Error('PLAN_CONFLICT: refresh plan');
      await tx.update(tasks).set({ status: 'running', updatedAt: now }).where(eq(tasks.id, taskId));
    });

    await recordAudit(db, {
      actor,
      action: 'plan.rejected',
      targetType: 'task',
      targetId: taskId,
      detail: { feedbackNote },
      ip,
      userAgent,
    });

    void this.learningService
      ?.ingestLiveOperationSignal({
        projectId: task.projectId,
        hostId: task.hostId,
        taskId,
        harness: task.harness,
        model: task.model,
        text: `计划驳回：${feedbackNote}`,
        signalTypeOverride: 'review_rejection',
      })
      .catch(() => {});

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, status: 'running', planStatus: 'rejected', planUpdatedAt: now.toISOString() }),
    );

    await this.wakeParentOrchestrator(
      task,
      `[PLAN_REJECTED expectedUpdatedAt="${now.toISOString()}"] 用户退回了执行计划并提出修改意见：\n${feedbackNote}\n请修订计划后再次调用 submit_plan。`,
      actor,
    ).catch(() => {});

    return { ok: true, planId: plan.id, taskId, status: 'rejected', feedbackNote };
  }

  /**
   * Non-blocking subtask dispatch (FR-ORC-08): creates an isolated child worktree task,
   * resolves executor by role & live quota, attaches adopted design image if requested,
   * and returns immediately with `{ subtaskId, status, ... }`.
   */
  async dispatchSubtask(opts: {
    parentTaskId: string;
    mcp?: { hostId?: string };
    role: StandardRole;
    title: string;
    goal: string;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
    worktreeMode?: WorktreeMode;
    cwd?: string;
    designArtifactId?: string;
    reservedTaskId?: string;
    planId?: string;
    stepNo?: number;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [parentRow] = await db.select().from(tasks).where(eq(tasks.id, opts.parentTaskId)).limit(1);
    const parent = requireOwned(opts.mcp?.hostId, parentRow, 'Parent task');
    const [projectRow] = await db.select().from(projects).where(eq(projects.id, parent.projectId)).limit(1);
    const proj = requireOwned(parent.hostId, projectRow, 'Project');
    if (opts.mcp) this.assertHostOnline(proj.hostId);

    const resolved = await this.resolveChildExecutor(parent, opts.role, {
      harness: opts.harness,
      channelId: opts.channelId,
      model: opts.model,
      effort: opts.effort,
      mcp: Boolean(opts.mcp),
    });
    const chosenHarness = resolved.harness;
    const chosenChannelId = resolved.channelId;
    const chosenModel = resolved.model;
    const chosenEffort = resolved.effort;
    const chosenPerm = resolved.permissionLevel;
    if (opts.worktreeMode === 'worktree' && opts.cwd !== undefined) {
      throw new Error('WORKSPACE_PATH_FORBIDDEN: explicit worktree conflicts with cwd');
    }
    const effectiveMode: WorktreeMode = opts.worktreeMode ?? (opts.cwd !== undefined ? 'main_dir' : 'worktree');

    // Create child task without auto-starting default session so we can attach multimodal design images if needed.
    // The dispatch metadata survives queueing so drainConcurrencyQueue restores role prompts,
    // design attachments, and inherited bridge capabilities.
    if (opts.mcp) this.assertHostOnline(proj.hostId);
    const [reserved] = opts.reservedTaskId
      ? await db.select().from(tasks).where(eq(tasks.id, opts.reservedTaskId))
      : [];
    if (reserved && (reserved.parentTaskId !== parent.id || reserved.sourceRefJson.planId !== opts.planId ||
        reserved.sourceRefJson.stepNo !== opts.stepNo)) throw new Error('Plan child reservation mismatch');
    if (reserved) {
      const [started] = await db.select().from(sessions)
        .where(eq(sessions.taskId, reserved.id)).orderBy(desc(sessions.startedAt)).limit(1);
      if ((started && (started.status !== 'failed' || started.externalThreadId)) ||
          reserved.status === 'queued' || reserved.status === 'running') {
        return { subtaskId: reserved.id, sessionId: started?.id, status: reserved.status };
      }
    }
    const child = reserved ?? await this.deps.taskService.createTask({
      reservedTaskId: opts.reservedTaskId,
      projectId: parent.projectId,
      customCwd: opts.cwd,
      title: opts.title,
      description: opts.goal,
      mode: effectiveMode,
      baseBranch: parent.baseBranch,
      harness: chosenHarness,
      channelId: chosenChannelId,
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: chosenPerm,
      parentTaskId: parent.id,
      role: opts.role,
      teamTemplateId: resolved.teamTemplateId,
      autoStart: false,
      queueAutoStart: true,
      sourceRefJson: {
        ...(opts.planId ? { planId: opts.planId, stepNo: opts.stepNo } : {}),
        subtaskDispatch: {
          role: opts.role,
          ...(opts.designArtifactId ? { designArtifactId: opts.designArtifactId } : {}),
          ...(opts.stepNo !== undefined ? { stepNo: opts.stepNo } : {}),
          ...(resolved.originHarness ? { originHarness: resolved.originHarness } : {}),
        },
      },
      actor: opts.actor,
    });

    if (child.status !== 'queued' && !child.worktreePath?.trim()) {
      await this.deps.taskService.rollbackRejectedSubtask(child.id);
      throw new Error('WORKSPACE_PATH_FORBIDDEN: missing worktree directory');
    }

    let sessionId: string | null = null;
    const attachmentBundle = await this.buildSubtaskAttachmentBundle(
      parent,
      opts.role,
      opts.designArtifactId,
    );
    let attachedImagePath: string | null = attachmentBundle.attachedImagePath;
    if (child.worktreePath && child.status !== 'queued') {
      const started = await this.startSubtaskSession(child, proj, {
        parent,
        role: opts.role,
        designArtifactId: opts.designArtifactId,
        originHarness: resolved.originHarness,
        attachmentBundle,
      }).catch(async (err: unknown) => {
        if (err instanceof Error && err.message.includes('WORKSPACE_PATH_FORBIDDEN')) {
          await this.deps.taskService.rollbackRejectedSubtask(child.id);
        }
        throw err;
      });
      sessionId = started.sessionId;
      attachedImagePath = started.attachedImagePath;
    }

    const [freshChild] = await db.select().from(tasks).where(eq(tasks.id, child.id)).limit(1);
    return {
      subtaskId: child.id,
      parentTaskId: parent.id,
      sessionId,
      role: opts.role,
      harness: chosenHarness,
      channelId: chosenChannelId,
      model: chosenModel,
      effort: chosenEffort,
      status: freshChild?.status ?? child.status,
      branchName: freshChild?.branchName ?? child.branchName,
      attachedImagePath,
    };
  }

  private async buildSubtaskAttachmentBundle(
    parent: TaskRow | undefined,
    role: StandardRole,
    designArtifactId?: string,
  ): Promise<{ attachments?: AttachmentPayload[]; attachedImagePath: string | null }> {
    const { db } = this.deps;
    let attachments: AttachmentPayload[] | undefined;
    let attachedImagePath: string | null = null;
    if (parent && (role === 'implementer' || designArtifactId)) {
      const parentArts = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, parent.id), eq(artifacts.kind, 'image')))
        .orderBy(desc(artifacts.createdAt));

      const chosenArt = designArtifactId
        ? parentArts.find((a) => a.id === designArtifactId)
        : parentArts.find((a) => (a.metaJson as Record<string, unknown>)?.status === 'adopted');

      if (chosenArt && chosenArt.filePath) {
        let dataBase64 =
          typeof (chosenArt.metaJson as Record<string, unknown>)?.dataBase64 === 'string'
            ? String((chosenArt.metaJson as Record<string, unknown>).dataBase64)
            : '';
        if (!dataBase64 && parent.worktreePath) {
          const readRes = await this.deps.contextService
            .readTaskArtifact(parent, chosenArt.filePath, true)
            .catch(() => ({ exists: false, content: '' }));
          if (readRes.exists && readRes.content) {
            dataBase64 = readRes.content;
          }
        }
        if (dataBase64) {
          attachments = [
            {
              name: path.basename(chosenArt.filePath),
              mimeType: chosenArt.mimeType || 'image/png',
              dataBase64,
            },
          ];
          attachedImagePath = chosenArt.filePath;
        }
      }
    }
    return { attachments, attachedImagePath };
  }

  private async startSubtaskSession(
    task: TaskRow,
    project: ProjectRow,
    opts: {
      parent?: TaskRow;
      role: StandardRole;
      designArtifactId?: string;
      originHarness?: string | null;
      attachmentBundle?: { attachments?: AttachmentPayload[]; attachedImagePath: string | null };
    },
  ): Promise<{ sessionId: string | null; attachedImagePath: string | null }> {
    const { db } = this.deps;
    if (!task.worktreePath?.trim()) {
      return { sessionId: null, attachedImagePath: null };
    }
    const parent =
      opts.parent ??
      (task.parentTaskId
        ? (await db.select().from(tasks).where(eq(tasks.id, task.parentTaskId)).limit(1))[0]
        : undefined);
    const attachmentBundle =
      opts.attachmentBundle ??
      (await this.buildSubtaskAttachmentBundle(parent, opts.role, opts.designArtifactId));
    const { attachments, attachedImagePath } = attachmentBundle;

    const inheritedBridge = parent
      ? await this.resolveInheritedBridgeCapabilities(
          parent,
          task.harness as HarnessKind,
          task.channelId ?? null,
          task.worktreePath,
          opts.originHarness ?? null,
        )
      : {};
    const workspaceHint =
      task.mode === 'main_dir' ? `当前目录（${task.worktreePath}）` : '当前隔离 worktree';
    const goal = task.description?.trim() || task.title;
    const prompt = attachedImagePath
      ? `[ROLE:${opts.role.toUpperCase()}] 请参照附带的设计稿图片（${attachedImagePath}）在${workspaceHint}中完成以下子任务：\n\n${goal}`
      : `[ROLE:${opts.role.toUpperCase()}] 请在${workspaceHint}中完成以下子任务：\n\n${goal}`;

    const ses = await this.deps.sessionService.startSessionForTask(task, project, {
      harness: task.harness as HarnessKind,
      channelId: task.channelId ?? null,
      role: opts.role,
      model: task.model,
      effort: task.effort,
      permissionLevel: task.permissionLevel as PermissionLevel,
      initialPrompt: prompt,
      attachments,
      // Recording an image preview writes to the workspace. Wait for Host validation.
      skipInitialUserEvent: Boolean(attachments),
      bridgeMcpNames: inheritedBridge.bridgeMcpNames,
      bridgeSkillSlugs: inheritedBridge.bridgeSkillSlugs,
    });
    const sessionId = ses.id;
    if (attachments && sessionId) {
      await this.deps.sessionService['recordUserMessageEvent'](
        task.hostId, task.id, sessionId, prompt, attachments, { worktreePath: task.worktreePath },
      );
    }
    return { sessionId, attachedImagePath };
  }

  async resumeQueuedSubtaskSession(
    task: TaskRow,
    project: ProjectRow,
  ): Promise<{ sessionId: string | null }> {
    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const meta =
      ref?.subtaskDispatch && typeof ref.subtaskDispatch === 'object'
        ? (ref.subtaskDispatch as Record<string, unknown>)
        : {};
    const roleCandidate =
      typeof meta.role === 'string' && (STANDARD_ROLES as readonly string[]).includes(meta.role)
        ? (meta.role as StandardRole)
        : task.role && (STANDARD_ROLES as readonly string[]).includes(task.role)
          ? (task.role as StandardRole)
          : 'implementer';
    const designArtifactId =
      typeof meta.designArtifactId === 'string' && meta.designArtifactId.trim()
        ? meta.designArtifactId.trim()
        : undefined;
    const originHarness =
      typeof meta.originHarness === 'string' && meta.originHarness.trim()
        ? meta.originHarness.trim()
        : null;
    const res = await this.startSubtaskSession(task, project, {
      role: roleCandidate,
      designArtifactId,
      originHarness,
    });
    return { sessionId: res.sessionId };
  }

  /**
   * Stateless event-driven Orchestrator wakeup (FR-ORC-10, D39):
   * Uses existing `externalThreadId` via `SessionService.sendMessage` (`--resume` / `thread/resume` / `session/load`)
   * without keeping an idle Orchestrator daemon process resident in memory.
   */
  async wakeParentOrchestrator(
    parentTask: TaskRow,
    eventMessage: string,
    actor = 'system-wakeup',
  ): Promise<{ sessionId: string } | null> {
    const prev = this.parentWakeChains.get(parentTask.id) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.runWakeParentOrchestrator(parentTask, eventMessage, actor));
    this.parentWakeChains.set(parentTask.id, next);
    try {
      return await next;
    } finally {
      if (this.parentWakeChains.get(parentTask.id) === next) {
        this.parentWakeChains.delete(parentTask.id);
      }
    }
  }

  private async runWakeParentOrchestrator(
    parentTask: TaskRow,
    eventMessage: string,
    actor: string,
  ): Promise<{ sessionId: string } | null> {
    if (!parentTask.worktreePath) return null;
    const { db } = this.deps;
    const [proj] = await db.select().from(projects).where(eq(projects.id, parentTask.projectId)).limit(1);
    if (!proj) return null;

    // Prefer the latest primary session matching parentTask's current harness so a cross-harness
    // switch (e.g. codex -> antigravity) never wakes an older pre-switch orchestrator session.
    const parentSessions = await db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, parentTask.id))
      .orderBy(desc(sessions.startedAt));
    const isPrimary = (s: { role: string | null }) => !isSideChannelSessionRole(s.role);
    const orchSession =
      parentSessions.find((s) => isPrimary(s) && s.harness === parentTask.harness) ??
      parentSessions.find((s) => s.role === 'orchestrator') ??
      parentSessions.find((s) => isPrimary(s));

    if (
      orchSession &&
      orchSession.endedAt == null &&
      (orchSession.status === 'running' || orchSession.status === 'starting')
    ) {
      // Never append to an event already offered to MCP: its stable ID
      // identifies exactly one immutable prompt for all delivery paths.
      // Safe coalescing of unclaimed [SUBTASK_EVENT] rows happens atomically inside enqueueMessage.
      if (orchSession.status === 'running') {
        const steeredLive = await this.deps.sessionService
          .trySteerSystemEventInPlace(parentTask, orchSession.id, eventMessage)
          .catch(() => false);
        if (steeredLive) {
          await recordAudit(db, {
            actor,
            action: 'orchestrator.wakeup_steered_live',
            targetType: 'task',
            targetId: parentTask.id,
            detail: {
              sessionId: orchSession.id,
              coalesced: false,
              reason: eventMessage.slice(0, 160),
            },
          }).catch(() => {});
          return { sessionId: orchSession.id };
        }
      }

      await this.deps.sessionService.enqueueMessage(
        parentTask.id,
        eventMessage,
        undefined,
        undefined,
        { forceQueued: true, systemEvent: true },
      );
      await recordAudit(db, {
        actor,
        action: 'orchestrator.wakeup_queued',
        targetType: 'task',
        targetId: parentTask.id,
        detail: {
          sessionId: orchSession.id,
          coalesced: false,
          reason: eventMessage.slice(0, 160),
        },
      }).catch(() => {});
      return { sessionId: orchSession.id };
    }

    if (orchSession && orchSession.externalThreadId) {
      // Stateless resume wakeup: startSessionForTask with resumeThreadId (automatically re-attaches bridged MCPs/Skills)
      const wakeModel =
        (orchSession.harness === parentTask.harness ? parentTask.model : '') || orchSession.model;
      const wakeEffort =
        (orchSession.harness === parentTask.harness ? parentTask.effort : '') || orchSession.effort;
      const created = await this.deps.sessionService.startSessionForTask(parentTask, proj, {
        harness: orchSession.harness as HarnessKind,
        channelId: orchSession.channelId ?? parentTask.channelId ?? null,
        role: 'orchestrator',
        model: wakeModel,
        effort: wakeEffort,
        permissionLevel: (parentTask.permissionLevel as PermissionLevel) || 'auto_in_worktree',
        resumeThreadId: orchSession.externalThreadId,
        parentSessionId: orchSession.id,
        initialPrompt: eventMessage,
      });
      await recordAudit(db, {
        actor,
        action: 'orchestrator.resumed',
        targetType: 'task',
        targetId: parentTask.id,
        detail: {
          sessionId: created.id,
          resumedFromThreadId: orchSession.externalThreadId,
          reason: eventMessage.slice(0, 160),
        },
      });
      return { sessionId: created.id };
    }

    if (orchSession) {
      const sent = await this.deps.sessionService.sendMessage(
        parentTask,
        eventMessage,
        undefined,
        actor,
      );
      return sent;
    }

    return null;
  }

  private async claimSubtaskEvents(
    callerTaskId: string,
    toolName: string,
    callerSessionId?: string | null,
  ): Promise<{
    prompts: string[];
    eventIds: string[];
    receipt?: { taskId: string; claimId: string; eventIds: string[] };
  } | null> {
    const piggybackTools = new Set([
      'list_tasks',
      'wait_result',
      'read_task_context',
      'get_diff',
      'get_artifact',
      'dispatch',
      'whoami_task',
      'list_agents',
      'list_subscriptions',
      'post_note',
      'send_task_message',
      'send_session_message',
      'list_schedules',
      'create_schedule',
      'delete_schedule',
      'update_goal_progress',
    ]);
    if (!piggybackTools.has(toolName)) return null;

    const claimId = crypto.randomUUID();
    const subtaskEvents = await this.deps.db.transaction(async tx => {
      const rows = await tx.select().from(threadQueueItems).where(and(
        eq(threadQueueItems.taskId, callerTaskId),
        inArray(threadQueueItems.status, ['queued', 'paused', 'mcp_claimed']),
      )).orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt)).for('update');
      const pending = rows.filter(row =>
        isSystemWakeupQueueRow(row) &&
        row.prompt.trimStart().startsWith('[SUBTASK_EVENT]') &&
        (row.metaJson as Record<string, unknown> | null)?.explicitQueue !== true,
      ).slice(0, 32);
      const claimed: Array<{ id: string; prompt: string }> = [];
      for (const row of pending) {
        // A reconnect may reclaim the same event, fencing off a delayed ACK.
        const [owned] = await tx.update(threadQueueItems).set({
          status: 'mcp_claimed', updatedAt: nextVersion(row.updatedAt), metaJson: { ...row.metaJson, claimId },
        }).where(and(eq(threadQueueItems.id, row.id), eq(threadQueueItems.status, row.status),
          eq(threadQueueItems.updatedAt, row.updatedAt))).returning({ id: threadQueueItems.id, prompt: threadQueueItems.prompt });
        if (owned) claimed.push(owned);
      }
      return claimed;
    });

    const otherSystemEvents = await this.deps.sessionService.claimSystemEventsForMcpPiggyback(
      callerTaskId,
      callerSessionId,
      { excludeSubtaskEvents: true },
    );

    const allEvents = [...subtaskEvents, ...otherSystemEvents];
    if (allEvents.length === 0) return null;

    return {
      prompts: allEvents.map(event => event.prompt),
      eventIds: allEvents.map(event => event.id),
      ...(subtaskEvents.length > 0
        ? {
            receipt: {
              taskId: callerTaskId,
              claimId,
              eventIds: subtaskEvents.map(event => event.id),
            },
          }
        : {}),
    };
  }

  private async acknowledgeSubtaskEvents(taskId: string, claimId: string, ids: string[]) {
    if (!ids.length || ids.length > 32) throw new Error('Invalid subtask receipt size');
    return this.deps.db.transaction(async tx => {
      const rows = await tx.select().from(threadQueueItems).where(and(
        eq(threadQueueItems.taskId, taskId), inArray(threadQueueItems.id, ids),
        eq(threadQueueItems.status, 'mcp_claimed'),
      )).for('update');
      const owned = rows.filter(row => row.metaJson.claimId === claimId &&
        isSystemWakeupQueueRow(row) &&
        row.prompt.trimStart().startsWith('[SUBTASK_EVENT]')).map(row => row.id);
      if (owned.length) {
        await tx.update(threadQueueItems).set({ status: 'dispatched', updatedAt: new Date() })
          .where(and(inArray(threadQueueItems.id, owned), eq(threadQueueItems.taskId, taskId),
            eq(threadQueueItems.status, 'mcp_claimed')));
      }
      return owned;
    });
  }

  private async handleSubtaskTurnSettled(info: {
    hostId: string;
    taskId: string;
    sessionId?: string;
    sessionRole?: string | null;
    status: 'idle' | 'failed';
  }): Promise<void> {
    if (isSideChannelSessionRole(info.sessionRole)) return;
    const dedupKey = `${info.taskId}:${info.sessionId ?? 'none'}:${info.status}`;
    if (this.settledSubtaskKeys.has(dedupKey)) return;
    this.settledSubtaskKeys.add(dedupKey);
    let confirmed = false;
    try {
      const { db } = this.deps;
      const [child] = await db.select().from(tasks).where(eq(tasks.id, info.taskId)).limit(1);
      if (!child || !child.parentTaskId) {
        confirmed = true;
        return;
      }

      const [parent] = await db.select().from(tasks).where(eq(tasks.id, child.parentTaskId)).limit(1);
      if (!parent) {
        confirmed = true;
        return;
      }

      // 1. Update parent plan step & auto-dispatch newly unblocked dependent steps
      const [plan] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, parent.id)).limit(1);
      let newlyDispatched: string[] = [];
      if (plan?.status === 'approved') {
        const matched = await this.mutateApprovedSteps(plan.id, steps => {
          const step = steps.find(st => st.subtaskId === child.id);
          if (!step || step.status === 'completed' || step.status === 'failed') return;
          delete step.reservedAt;
          delete step.dispatchError;
          step.status = info.status === 'failed' ? 'failed' : 'completed';
          return true;
        });
        if (matched) this.deps.hub.broadcastToClients?.(createWSFrame('task.updated', {
          taskId: parent.id, planStatus: plan.status, settledSubtaskId: child.id,
        }));
        if (matched && info.status === 'idle') {
          newlyDispatched = (await this.dispatchReadySteps(plan, 'plan-dag-scheduler')).dispatched;
        }
      }

      // 2. Statelessly wake parent Orchestrator via resume (FR-ORC-10, D39),
      //    attaching the child's latest coalesced assistant reply so read-only subtasks
      //    (which do not write `.agents/task/*.md` files) still hand back full findings.
      const childSummary = await this.getLatestAssistantOutput(child.id, child.harness, 3000).catch(() => null);
      const msg =
        `[SUBTASK_EVENT] subtaskId=${child.id} role=${child.role ?? 'worker'} ` +
        `status=${info.status === 'failed' ? 'failed' : 'completed'} title="${child.title}"` +
        (newlyDispatched.length > 0 ? ` newlyDispatched=${newlyDispatched.join(',')}` : '') +
        (childSummary ? `\n\n## 子任务最终回复摘要\n${childSummary}` : '');
      const delivered = await this.wakeParentOrchestrator(parent, msg, 'subtask-wakeup').catch(() => null);
      if (!delivered && typeof this.deps.sessionService.enqueueMessage === 'function') {
        await this.deps.sessionService
          .enqueueMessage(parent.id, msg, undefined, undefined, { forceQueued: true })
          .catch(() => {});
      }
      confirmed = true;
    } finally {
      if (confirmed) this.rememberSettledKey(this.settledSubtaskKeys, dedupKey);
      else this.settledSubtaskKeys.delete(dedupKey);
    }
  }

  private async getLatestAssistantOutput(
    taskId: string,
    harness?: string,
    maxChars = 4000,
  ): Promise<string | null> {
    const { db } = this.deps;
    const rawEvents = await db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
    if (rawEvents.length === 0) return null;

    const ordered = sortAndFilterTaskEvents(rawEvents, harness);
    const coalesced = coalesceTaskEventsForWire(ordered);
    for (let i = coalesced.length - 1; i >= 0; i--) {
      const ev = coalesced[i];
      if (ev.eventType !== 'message') continue;
      const p = ev.payload && typeof ev.payload === 'object'
        ? (ev.payload as Record<string, unknown>)
        : null;
      if (!p || p.role === 'user') continue;
      const text = typeof p.text === 'string' ? p.text.trim() : '';
      if (!text) continue;
      const safe = redactSecrets(text);
      return safe.length > maxChars ? `${safe.slice(0, maxChars)}\n…(已截断，完整内容请查看子任务 ${taskId})` : safe;
    }
    return null;
  }

  private async handleSupervisorActionFallback(
    action: 'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone',
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const taskId = (typeof args.taskId === 'string' && args.taskId) || ctx.taskId;
    if (!taskId) throw new Error(`${action} requires taskId`);
    const summary = typeof args.summary === 'string' ? args.summary : action;
    const targetRole = typeof args.targetRole === 'string' ? args.targetRole : null;
    const requiresConfirmation = Boolean(args.requiresConfirmation);

    const noteId = `sup_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(supervisorNotes).values({
      id: noteId,
      taskId,
      sessionId: ctx.sessionId ?? null,
      action,
      summary,
      targetRole,
      requiresConfirmation,
      confirmed: !requiresConfirmation,
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, supervisorAction: action, supervisorNoteId: noteId }),
    );
    return { ok: true, noteId, taskId, action, summary };
  }

  // ================= Cross-Session Discovery, Mailbox & Acceptance/Disposal =================

  async resolveCallerTaskId(
    explicitTaskId: string | undefined,
    ctx: McpCallContext,
  ): Promise<string | null> {
    if (explicitTaskId?.trim()) return explicitTaskId.trim();
    if (ctx.taskId?.trim()) return ctx.taskId.trim();
    const rawCwd = ctx.cwd?.trim();
    if (!rawCwd) return null;

    const { db } = this.deps;
    const targetNorm = normalizeWorkspacePathForCompare(rawCwd);
    if (!targetNorm) return null;

    const candidates = ctx.hostId
      ? await db
          .select()
          .from(tasks)
          .where(eq(tasks.hostId, ctx.hostId))
          .orderBy(desc(tasks.updatedAt))
      : await db.select().from(tasks).orderBy(desc(tasks.updatedAt));

    const matched = candidates.filter((t) => {
      if (t.archivedAt) return false;
      if (!t.worktreePath) return false;
      return normalizeWorkspacePathForCompare(t.worktreePath) === targetNorm;
    });
    if (matched.length === 0) return null;
    const activeFirst =
      matched.find((t) => t.status === 'running') ??
      matched.find((t) => t.status === 'review' || t.status === 'waiting_approval') ??
      matched[0];
    return activeFirst?.id ?? null;
  }

  async whoamiTask(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const overrideCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : ctx.cwd;
    const resolvedTaskId = await this.resolveCallerTaskId(undefined, { ...ctx, cwd: overrideCwd });
    if (!resolvedTaskId) {
      return {
        bound: false,
        taskId: null,
        sessionId: ctx.sessionId ?? null,
        hostId: ctx.hostId ?? null,
        cwd: overrideCwd ?? null,
        hint: '当前为未绑定平台 taskId 的独立外部 CLI；调用 request_task_acceptance / send_session_message 时可显式传入 sourceTaskId 或先通过 list_tasks 查询平台会话。',
      };
    }

    const [task] = await db.select().from(tasks).where(eq(tasks.id, resolvedTaskId)).limit(1);
    if (!task) {
      return { bound: false, taskId: null, hostId: ctx.hostId ?? null };
    }

    const [asSource, asReviewer, recentMessages] = await Promise.all([
      db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.sourceTaskId, task.id))
        .orderBy(desc(taskHandoffContracts.updatedAt))
        .limit(5),
      db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.reviewerTaskId, task.id))
        .orderBy(desc(taskHandoffContracts.updatedAt))
        .limit(5),
      db
        .select()
        .from(sessionMessages)
        .where(eq(sessionMessages.toTaskId, task.id))
        .orderBy(desc(sessionMessages.createdAt))
        .limit(10),
    ]);

    return {
      bound: true,
      taskId: task.id,
      sessionId: ctx.sessionId ?? null,
      hostId: task.hostId,
      projectId: task.projectId,
      title: task.title,
      status: task.status,
      lifecycleState: task.lifecycleState,
      role: task.role,
      mode: task.mode,
      harness: task.harness,
      channelId: task.channelId ?? null,
      model: task.model,
      effort: task.effort,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      baseBranch: task.baseBranch,
      contractsAsSource: asSource.map((c) => this.formatContractSummary(c)),
      contractsAsReviewer: asReviewer.map((c) => this.formatContractSummary(c)),
      recentInboxMessages: recentMessages.map((m) => ({
        id: m.id,
        fromTaskId: m.fromTaskId,
        kind: m.kind,
        roundNo: m.roundNo,
        deliveryStatus: m.deliveryStatus,
        preview: m.body.slice(0, 240),
        createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
      })),
    };
  }

  async listManagedTasks(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const projectIdFilter = typeof args.projectId === 'string' ? args.projectId.trim() : '';
    const statusFilter = typeof args.status === 'string' ? args.status.trim() : '';
    const roleFilter = typeof args.role === 'string' ? args.role.trim() : '';
    const includeSettled = args.includeSettled !== false;
    const rawLimit = Number(args.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;

    let resolvedHostId = typeof args.hostId === 'string' && args.hostId.trim() ? args.hostId.trim() : ctx.hostId;
    if (!resolvedHostId && ctx.taskId) {
      const [selfTask] = await db
        .select({ hostId: tasks.hostId })
        .from(tasks)
        .where(eq(tasks.id, ctx.taskId))
        .limit(1);
      resolvedHostId = selfTask?.hostId;
    }

    const allRows = resolvedHostId
      ? await db
          .select()
          .from(tasks)
          .where(eq(tasks.hostId, resolvedHostId))
          .orderBy(desc(tasks.updatedAt))
      : await db.select().from(tasks).orderBy(desc(tasks.updatedAt));

    const filtered = allRows
      .filter((t) => {
        if (t.archivedAt) return false;
        if (!includeSettled && t.lifecycleState === 'settled') return false;
        if (projectIdFilter && t.projectId !== projectIdFilter) return false;
        if (statusFilter && t.status !== statusFilter) return false;
        if (roleFilter && (t.role ?? '') !== roleFilter) return false;
        if (query) {
          const hay =
            `${t.id} ${t.title} ${t.description} ${t.branchName ?? ''} ${t.worktreePath ?? ''} ${t.harness} ${t.role ?? ''}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      })
      .slice(0, limit);

    return {
      selfTaskId: ctx.taskId ?? null,
      tasks: filtered.map((t) => ({
        taskId: t.id,
        isSelf: Boolean(ctx.taskId && t.id === ctx.taskId),
        title: t.title,
        status: t.status,
        lifecycleState: t.lifecycleState,
        role: t.role ?? null,
        harness: t.harness,
        channelId: t.channelId ?? null,
        model: t.model,
        effort: t.effort,
        projectId: t.projectId,
        hostId: t.hostId,
        mode: t.mode,
        branchName: t.branchName ?? null,
        baseBranch: t.baseBranch,
        worktreePath: t.worktreePath ?? null,
        parentTaskId: t.parentTaskId ?? null,
        updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : String(t.updatedAt),
      })),
    };
  }

  async readTaskContextForPeer(
    args: Record<string, unknown>,
    _ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const targetId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!targetId) throw new Error('read_task_context requires taskId');

    const [targetTask] = await db.select().from(tasks).where(eq(tasks.id, targetId)).limit(1);
    if (!targetTask) throw new Error(`Task ${targetId} not found`);

    const includeDiff = args.includeDiff !== false;
    const includeLedger = args.includeLedger !== false;
    const rawMsgLimit = Number(args.recentMessagesLimit ?? 6);
    const msgLimit = Number.isFinite(rawMsgLimit)
      ? Math.max(1, Math.min(20, Math.floor(rawMsgLimit)))
      : 6;
    const requestedFiles = Array.isArray(args.filePaths)
      ? args.filePaths
          .map((p) => String(p ?? '').trim())
          .filter(Boolean)
          .slice(0, 10)
      : [];

    const [rawEvents, diffRes, ledgerRes, reviewRes] = await Promise.all([
      db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, targetTask.id))
        .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq)),
      includeDiff
        ? this.deps.taskService
            .getDiff(targetTask)
            .then((value) => ({ ok: true as const, value }))
            .catch((err: unknown) => ({
              ok: false as const,
              error: redactSecrets(
                err instanceof Error ? err.message : String(err ?? '读取 Diff 失败'),
              ).slice(0, 400),
            }))
        : Promise.resolve(null),
      includeLedger && targetTask.worktreePath
        ? this.deps.contextService
            .readTaskArtifact(targetTask, 'ledger.md', false)
            .catch(() => ({ exists: false, content: '' }))
        : Promise.resolve(null),
      includeLedger && targetTask.worktreePath
        ? this.deps.contextService
            .readTaskArtifact(targetTask, 'review.md', false)
            .catch(() => ({ exists: false, content: '' }))
        : Promise.resolve(null),
    ]);

    const ordered = sortAndFilterTaskEvents(rawEvents, targetTask.harness);
    const coalesced = coalesceTaskEventsForWire(ordered);
    const dialogue: Array<{ role: string; text: string; ts: string }> = [];
    for (const ev of coalesced) {
      if (ev.eventType !== 'message') continue;
      const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null;
      if (!p) continue;
      const role = p.role === 'user' ? 'user' : 'assistant';
      const text = typeof p.text === 'string' ? redactSecrets(p.text.trim()) : '';
      if (!text) continue;
      dialogue.push({
        role,
        text: text.length > 3500 ? `${text.slice(0, 3500)}\n…(truncated)` : text,
        ts: ev.createdAt,
      });
    }

    const fileContents: Array<{ path: string; content?: string; error?: string }> = [];
    for (const relPath of requestedFiles) {
      try {
        const fileData = (await this.deps.taskService.readFile(targetTask, relPath)) as {
          content?: unknown;
        };
        const rawText = typeof fileData?.content === 'string' ? fileData.content : '';
        fileContents.push({
          path: relPath,
          content:
            rawText.length > 24_000
              ? `${rawText.slice(0, 24_000)}\n…(truncated at 24KB)`
              : rawText,
        });
      } catch (err) {
        fileContents.push({ path: relPath, error: (err as Error).message });
      }
    }

    return {
      task: {
        taskId: targetTask.id,
        title: targetTask.title,
        description: targetTask.description,
        status: targetTask.status,
        lifecycleState: targetTask.lifecycleState,
        harness: targetTask.harness,
        model: targetTask.model,
        mode: targetTask.mode,
        worktreePath: targetTask.worktreePath,
        branchName: targetTask.branchName,
        baseBranch: targetTask.baseBranch,
      },
      recentMessages: dialogue.slice(-msgLimit),
      ...(diffRes
        ? {
            diff: diffRes.ok
              ? {
                  totalAdditions: diffRes.value.totalAdditions,
                  totalDeletions: diffRes.value.totalDeletions,
                  files: Array.isArray(diffRes.value.files) ? diffRes.value.files.slice(0, 40) : [],
                  ...('noGitWorkspace' in diffRes.value && diffRes.value.noGitWorkspace
                    ? {
                        noGitWorkspace: true,
                        ...('noGitReason' in diffRes.value && diffRes.value.noGitReason
                          ? { noGitReason: diffRes.value.noGitReason }
                          : {}),
                      }
                    : {}),
                }
              : {
                  totalAdditions: 0,
                  totalDeletions: 0,
                  files: [],
                  readFailed: true,
                  error: diffRes.error,
                },
          }
        : {}),
      ...(ledgerRes?.exists ? { ledgerMarkdown: redactSecrets(ledgerRes.content).slice(0, 12_000) } : {}),
      ...(reviewRes?.exists ? { latestReviewMarkdown: redactSecrets(reviewRes.content).slice(0, 8_000) } : {}),
      ...(fileContents.length > 0 ? { files: fileContents } : {}),
    };
  }

  async runAcceptanceCheck(
    args: Record<string, unknown>,
    _ctx: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const targetId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!targetId || !command) {
      throw new Error('run_acceptance_check requires taskId and command');
    }
    const [targetTask] = await db.select().from(tasks).where(eq(tasks.id, targetId)).limit(1);
    if (!targetTask) throw new Error(`Task ${targetId} not found`);

    const timeoutSeconds =
      typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
        ? args.timeoutSeconds
        : 120;
    const res = await this.deps.taskService.verifyWorktreeCommand(targetTask, command, timeoutSeconds);
    await recordAudit(db, {
      actor: _ctx.actor || 'mcp-reviewer',
      action: 'task.acceptance.check_ran',
      targetType: 'task',
      targetId: targetTask.id,
      detail: {
        reviewerTaskId: _ctx.taskId ?? null,
        command,
        ok: res.ok,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
      },
    });
    return {
      taskId: targetTask.id,
      worktreePath: targetTask.worktreePath,
      command,
      ...res,
    };
  }

  private async lookupPeerTarget(targetIdOrExtId: string, callerHostId?: string, enforceHost = false) {
    const { db } = this.deps;
    const scope = enforceHost ? callerHostId : undefined;
    const cleaned = targetIdOrExtId.trim();
    const [directTask] = await db.select().from(tasks).where(eq(tasks.id, cleaned)).limit(1);
    if (directTask) return { task: requireOwned(scope, directTask, 'Task') };

    // Check if caller passed an externalSessionId (`ext_...`) or raw external CLI UUID
    const extCandidates = await db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, cleaned))
      .limit(1);
    let extRow = extCandidates[0];
    if (!extRow) {
      const byRawExt = callerHostId
        ? await db
            .select()
            .from(externalSessions)
            .where(and(eq(externalSessions.hostId, callerHostId), eq(externalSessions.externalId, cleaned)))
            .limit(1)
        : await db
            .select()
            .from(externalSessions)
            .where(eq(externalSessions.externalId, cleaned))
            .limit(1);
      extRow = byRawExt[0];
    }
    extRow = requireOwned(scope, extRow, 'External session');

    const sum = (extRow.summaryJson ?? {}) as Record<string, unknown>;
    if (typeof sum.takenOverTaskId === 'string' && sum.takenOverTaskId.trim()) {
      const [alreadyTaken] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, sum.takenOverTaskId.trim()))
        .limit(1);
      if (alreadyTaken) return { task: requireOwned(scope, alreadyTaken, 'Task') };
    }
    return { external: extRow };
  }

  private async resolvePeerTargetTask(
    targetIdOrExtId: string,
    callerHostId?: string,
    actor = 'mcp-peer',
  ): Promise<TaskRow> {
    const { db } = this.deps;
    const target = await this.lookupPeerTarget(targetIdOrExtId, callerHostId);
    if (target.task) return target.task;
    const extRow = target.external;
    if (extRow.activeWriting) {
      throw new Error(
        `目标外部会话「${extRow.title}」正在本地终端/IDE 活跃写入中，为防止双端并发写冲突已拒绝强行接管。`,
      );
    }
    if (!this.deps.externalService) {
      throw new Error('External session service is unavailable for auto-takeover');
    }

    const taken = await this.deps.externalService.takeover(extRow.id, {
      force: false,
      targetHarness: extRow.harness as HarnessKind,
      parentTaskId: null,
      actor,
    });
    const [takenTask] = await db.select().from(tasks).where(eq(tasks.id, taken.taskId)).limit(1);
    if (!takenTask) {
      throw new Error(`Failed to resolve taken-over task ${taken.taskId}`);
    }
    return takenTask;
  }

  private async pickCrossFamilyReviewerExecutor(
    sourceTask: TaskRow,
    preferredHarness?: HarnessKind,
    preferredModel?: string,
    preferredChannelId?: string,
  ): Promise<{
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
  }> {
    const { db } = this.deps;
    const defaultByHarness: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      droid: { model: 'claude-opus-4-6', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    if (preferredChannelId) {
      const chRef = await this.resolveChannelReference(preferredChannelId);
      if (chRef.kind === 'channel') {
        const isFactorySub = chRef.row.wireProtocol === 'factory_subscription';
        const chosenHarness: HarnessKind = isFactorySub
          ? 'droid'
          : preferredHarness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(preferredHarness)
            ? preferredHarness
            : chRef.carrierHarness;
        return {
          harness: chosenHarness,
          channelId: chRef.row.id,
          model: preferredModel?.trim() || chRef.defaultModel || 'default',
          effort: chRef.defaultEffort || 'high',
        };
      }
      if (chRef.kind === 'native' && chRef.nativeHarness && !preferredHarness) {
        preferredHarness = chRef.nativeHarness;
      }
    }

    if (preferredHarness && preferredHarness !== 'pty') {
      const base = defaultByHarness[preferredHarness];
      const reqModel = preferredModel || base.model;
      const live = await resolveLiveHarnessModel(
        db,
        sourceTask.hostId,
        preferredHarness,
        reqModel,
        base.effort,
      ).catch(() => ({ model: reqModel, effort: base.effort }));
      return {
        harness: preferredHarness,
        channelId: null,
        model: live.model,
        effort: live.effort,
      };
    }

    const srcLow = sourceTask.harness.toLowerCase();
    const preferenceOrder: HarnessKind[] =
      srcLow === 'codex'
        ? ['claude', 'antigravity', 'droid', 'dsh', 'codex']
        : srcLow === 'claude'
          ? ['codex', 'antigravity', 'droid', 'dsh', 'claude']
          : srcLow === 'antigravity'
            ? ['codex', 'claude', 'droid', 'dsh', 'antigravity']
            : ['codex', 'antigravity', 'claude', 'droid', 'dsh'];

    const [[hostRow], catalogs, quotas, channels] = await Promise.all([
      db.select().from(hosts).where(eq(hosts.id, sourceTask.hostId)).limit(1),
      db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, sourceTask.hostId)),
      db.select().from(quotaStates).where(eq(quotaStates.hostId, sourceTask.hostId)),
      db.select().from(modelChannels).where(eq(modelChannels.enabled, true)),
    ]);

    const exhaustedHarnesses = new Set(
      quotas.filter((q) => q.status === 'exhausted').map((q) => q.harness.toLowerCase()),
    );

    const clisList = Array.isArray(hostRow?.clisJson)
      ? (hostRow.clisJson as Array<{ kind?: string; installed?: boolean; authenticated?: boolean }>)
      : [];
    const availableHarnesses = new Set<string>();
    for (const c of clisList) {
      if (c?.kind && c.installed !== false && c.authenticated !== false) {
        availableHarnesses.add(c.kind.toLowerCase());
      }
    }
    for (const cat of catalogs) {
      if (Array.isArray(cat.modelsJson) && cat.modelsJson.length > 0) {
        availableHarnesses.add(cat.harness.toLowerCase());
      }
    }

    if (availableHarnesses.size > 0) {
      for (const cand of preferenceOrder) {
        if (!availableHarnesses.has(cand)) continue;
        if (exhaustedHarnesses.has(cand)) continue;
        const base = defaultByHarness[cand];
        const reqModel = preferredModel || base.model;
        const live = await resolveLiveHarnessModel(
          db,
          sourceTask.hostId,
          cand,
          reqModel,
          base.effort,
        ).catch(() => ({ model: reqModel, effort: base.effort }));
        return { harness: cand, channelId: null, model: live.model, effort: live.effort };
      }
    }

    // Check custom enabled model channels on a different carrier or model if native CLIs weren't matched
    const crossChannel = channels.find((ch) => ch.id !== sourceTask.channelId && Array.isArray(ch.modelsJson) && ch.modelsJson.length > 0);
    if (crossChannel) {
      const firstModel = crossChannel.modelsJson.find((m) => m.isDefault) ?? crossChannel.modelsJson[0]!;
      return {
        harness: crossChannel.carrierHarness as HarnessKind,
        channelId: crossChannel.id,
        model: preferredModel || firstModel.id,
        effort: firstModel.defaultEffort || 'high',
      };
    }

    // Fallback when host has not yet reported live CLI catalog (e.g. fresh pairing / lightweight test host)
    const fallbackHarness = preferenceOrder[0]!;
    const fb = defaultByHarness[fallbackHarness];
    return {
      harness: fallbackHarness,
      channelId: null,
      model: preferredModel || fb.model,
      effort: fb.effort,
    };
  }

  private async resolveAutoReviewerExecutor(
    sourceTask: TaskRow,
    roleResolved: Awaited<ReturnType<TeamService['resolveTemplateRole']>>,
    opts: {
      reviewerHarness?: HarnessKind;
      reviewerChannelId?: string;
      reviewerModel?: string;
    },
  ): Promise<{
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
  }> {
    const explicitChannelId = opts.reviewerChannelId?.trim() || '';
    const explicitHarness = opts.reviewerHarness;
    const explicitModel = opts.reviewerModel?.trim() || '';

    // Honor explicit reviewer overrides without silently substituting the team binding.
    if (explicitChannelId) {
      const chRef = await this.resolveChannelReference(explicitChannelId);
      if (chRef.kind === 'channel') {
        const isFactorySub = chRef.row.wireProtocol === 'factory_subscription';
        const chosenHarness: HarnessKind = isFactorySub
          ? 'droid'
          : explicitHarness && SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(explicitHarness)
            ? explicitHarness
            : chRef.carrierHarness;
        return {
          harness: chosenHarness,
          channelId: chRef.row.id,
          model: explicitModel || chRef.defaultModel || 'default',
          effort: chRef.defaultEffort || 'high',
        };
      }
      const nativeHarness =
        explicitHarness ??
        (chRef.kind === 'native' ? chRef.nativeHarness : undefined) ??
        roleResolved.harness;
      const reqModel =
        explicitModel ||
        (nativeHarness === roleResolved.harness && !roleResolved.channelId
          ? roleResolved.model
          : '');
      const reqEffort =
        nativeHarness === roleResolved.harness ? roleResolved.effort : 'high';
      const live =
        nativeHarness === 'pty'
          ? { model: reqModel || '', effort: reqEffort }
          : await resolveLiveHarnessModel(
              this.deps.db,
              sourceTask.hostId,
              nativeHarness,
              reqModel,
              reqEffort,
            ).catch(() => ({ model: reqModel, effort: reqEffort }));
      return {
        harness: nativeHarness,
        channelId: null,
        model: live.model || reqModel || 'default',
        effort: live.effort || reqEffort,
      };
    }

    if (explicitHarness) {
      const reqModel =
        explicitModel ||
        (explicitHarness === roleResolved.harness && !roleResolved.channelId
          ? roleResolved.model
          : '');
      const reqEffort =
        explicitHarness === roleResolved.harness ? roleResolved.effort : 'high';
      if (explicitModel) {
        // Explicit model selection is preserved verbatim; never substitute a catalog default silently.
        return {
          harness: explicitHarness,
          channelId: null,
          model: explicitModel,
          effort: reqEffort,
        };
      }
      const live =
        explicitHarness === 'pty'
          ? { model: reqModel || '', effort: reqEffort }
          : await resolveLiveHarnessModel(
              this.deps.db,
              sourceTask.hostId,
              explicitHarness,
              reqModel,
              reqEffort,
            ).catch(() => ({ model: reqModel, effort: reqEffort }));
      return {
        harness: explicitHarness,
        channelId: null,
        model: live.model || reqModel || 'default',
        effort: live.effort || reqEffort,
      };
    }

    if (explicitModel) {
      const inferred = await this.inferSubscriptionFromModel(
        sourceTask.hostId,
        explicitModel,
      );
      if (inferred) {
        return {
          harness: inferred.harness,
          channelId: inferred.channelId,
          model: inferred.model,
          effort: inferred.effort,
        };
      }
      // Keep the requested model verbatim instead of replacing it with a catalog default.
      return {
        harness: roleResolved.harness,
        channelId: null,
        model: explicitModel,
        effort: roleResolved.effort || 'high',
      };
    }

    return {
      harness: roleResolved.harness,
      channelId: roleResolved.channelId ?? null,
      model: roleResolved.model,
      effort: roleResolved.effort,
    };
  }

  private async resolveOrCreateReviewerTask(
    sourceTask: TaskRow,
    reviewerTaskIdArg: string | undefined,
    opts: {
      reviewerHarness?: HarnessKind;
      reviewerChannelId?: string;
      reviewerModel?: string;
      actor: string;
    },
  ): Promise<{ reviewerTask: TaskRow; autoCreated: boolean }> {
    const cleaned = (reviewerTaskIdArg ?? '').trim();
    if (cleaned && cleaned.toLowerCase() !== 'auto' && cleaned.toLowerCase() !== 'new') {
      const resolved = await this.resolvePeerTargetTask(cleaned, sourceTask.hostId, opts.actor);
      if (resolved.id === sourceTask.id) {
        throw new Error('验收会话不能与被验收的源会话相同（禁止自审自批）');
      }
      return { reviewerTask: resolved, autoCreated: false };
    }

    // Auto-create an independent reviewer session bound to the source task's team reviewer role
    // (or the default team's reviewer binding when the source has no team affiliation).
    const templateRef = sourceTask.teamTemplateId?.trim() || null;
    const template = templateRef
      ? await this.deps.teamService.getTemplate(templateRef)
      : await this.deps.teamService.getTemplate(null);
    if (templateRef && !template) throw new TeamTemplateNotFoundError(templateRef);
    const resolvedRole = await this.deps.teamService.resolveTemplateRole(
      sourceTask.hostId,
      template,
      'reviewer',
    );
    const picked = await this.resolveAutoReviewerExecutor(sourceTask, resolvedRole, opts);
    const created = await this.deps.taskService.createTask({
      projectId: sourceTask.projectId,
      title: `验收 · ${sourceTask.title.slice(0, 120)}`,
      description: `独立验收处置会话（负责核验源任务 ${sourceTask.id}「${sourceTask.title}」并执行自动处置）。`,
      mode: 'main_dir',
      baseBranch: sourceTask.baseBranch,
      harness: picked.harness,
      channelId: picked.channelId,
      model: picked.model,
      effort: picked.effort,
      permissionLevel: resolvedRole.permissionLevel,
      role: 'reviewer',
      teamTemplateId: template?.id ?? null,
      autoStart: false,
      queueAutoStart: true,
      source: 'auto_reviewer',
      sourceRefJson: {
        autoReviewerForTaskId: sourceTask.id,
        sourceHarness: sourceTask.harness,
        reviewerRoleResolution: {
          via: resolvedRole.via,
          usedFallback: resolvedRole.usedFallback,
          teamTemplateId: template?.id ?? null,
        },
      },
      actor: opts.actor,
    });
    if (created.id === sourceTask.id) {
      throw new Error('验收会话不能与被验收的源会话相同（禁止自审自批）');
    }
    return { reviewerTask: created, autoCreated: true };
  }

  async sendPeerSessionMessage(opts: {
    fromTaskId: string | null;
    hostId?: string;
    fromSessionId?: string | null;
    targetTaskOrExtId: string;
    message: string;
    attachMyContext?: boolean;
    deliveryMode?: 'auto' | 'queue';
    kind?: CrossSessionMessageMeta['kind'];
    contractId?: string | null;
    correlationId?: string;
    roundNo?: number;
    maxRounds?: number;
    disposalPolicy?: string | null;
    disposalResult?: Record<string, unknown> | null;
    contextEnvelope?: Record<string, unknown>;
    /** Fires after the durable queue insert or the host's send receipt. */
    onAccepted?: (messageId: string) => Promise<void>;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const fromTask = opts.fromTaskId
      ? (await db.select().from(tasks).where(eq(tasks.id, opts.fromTaskId)).limit(1))[0] ?? null
      : null;
    const targetTask = await this.resolvePeerTargetTask(
      opts.targetTaskOrExtId,
      opts.hostId ?? fromTask?.hostId,
      opts.actor,
    );
    if (fromTask && targetTask.id === fromTask.id) {
      throw new Error('Cannot send cross-session message to the same task itself');
    }

    const messageId = `smsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const correlationId =
      opts.correlationId || `corr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const roundNo = opts.roundNo ?? 1;
    const kind = opts.kind ?? 'message';

    let envelopeData: Record<string, unknown> = { ...(opts.contextEnvelope ?? {}) };
    const headerLines: string[] = [];

    if (kind === 'message') {
      headerLines.push(
        `[CROSS_SESSION_MESSAGE id=${messageId}${fromTask ? ` fromTaskId=${fromTask.id}` : ''}]`,
      );
      if (fromTask) {
        headerLines.push(
          `- **发件会话**: 「${fromTask.title}」 (\`${fromTask.id}\`, 引擎: \`${fromTask.harness}/${fromTask.model}\`)`,
        );
        if (opts.attachMyContext !== false) {
          const diff = await this.deps.taskService
            .getDiff(fromTask)
            .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 }));
          envelopeData = {
            ...envelopeData,
            fromBranch: fromTask.branchName,
            fromWorktreePath: fromTask.worktreePath,
            diffAdditions: diff.totalAdditions,
            diffDeletions: diff.totalDeletions,
            changedFileCount: Array.isArray(diff.files) ? diff.files.length : 0,
          };
          headerLines.push(
            `- **发件分支 / 目录**: \`${fromTask.branchName ?? fromTask.baseBranch}\` (\`${fromTask.worktreePath ?? '—'}\`)`,
            `- **发件会话当前变更**: ${Array.isArray(diff.files) ? diff.files.length : 0} 个文件 (+${diff.totalAdditions} / -${diff.totalDeletions})`,
          );
        }
        headerLines.push(
          `- **回信方式**: 如需向发件会话回复或协作，请调用 \`cc_agent\` MCP 工具 \`send_session_message(targetTaskId="${fromTask.id}", message="...")\` 或 \`read_task_context(taskId="${fromTask.id}")\`。`,
        );
      }
      headerLines.push('', opts.message);
    } else {
      headerLines.push(opts.message);
    }

    const composedBody = headerLines.join('\n').trim();
    const crossMeta: CrossSessionMessageMeta = {
      messageId,
      contractId: opts.contractId ?? null,
      correlationId,
      roundNo,
      ...(opts.maxRounds ? { maxRounds: opts.maxRounds } : {}),
      kind,
      fromTaskId: fromTask?.id ?? opts.fromTaskId ?? null,
      fromTitle: fromTask?.title ?? null,
      fromHarness: fromTask?.harness ?? null,
      toTaskId: targetTask.id,
      toTitle: targetTask.title,
      disposalPolicy: opts.disposalPolicy ?? null,
      disposalResult: opts.disposalResult ?? null,
    };

    const hostOnline = this.deps.hub.isHostOnline(targetTask.hostId);
    const targetBusy = await this.deps.sessionService.isTaskActivelyBusy(targetTask.id);
    const targetDispatching = this.deps.taskService.isTaskDispatching(targetTask.id);
    const targetWorkspaceReady =
      Boolean(targetTask.worktreePath?.trim()) &&
      targetTask.status !== 'queued' &&
      !targetDispatching;
    const shouldQueue =
      opts.deliveryMode === 'queue' || !hostOnline || !targetWorkspaceReady || targetBusy;

    await db.insert(sessionMessages).values({
      id: messageId,
      hostId: targetTask.hostId,
      fromTaskId: fromTask?.id ?? null,
      fromSessionId: opts.fromSessionId ?? null,
      toTaskId: targetTask.id,
      toSessionId: null,
      contractId: opts.contractId ?? null,
      correlationId,
      roundNo,
      kind,
      body: opts.message,
      contextEnvelopeJson: envelopeData,
      deliveryStatus: 'sending',
    });

    if (opts.deliveryMode !== 'queue' && hostOnline && targetWorkspaceReady && targetBusy) {
      const latestTargetSes = await this.deps.sessionService.getLatestSession(targetTask.id);
      if (
        latestTargetSes &&
        latestTargetSes.endedAt == null &&
        latestTargetSes.status === 'running' &&
        latestTargetSes.harness === targetTask.harness
      ) {
        const steeredLive = await this.deps.sessionService
          .trySteerSystemEventInPlace(targetTask, latestTargetSes.id, composedBody, {
            crossSession: crossMeta,
          })
          .catch(() => false);
        if (steeredLive) {
          await opts.onAccepted?.(messageId);
          await db
            .update(sessionMessages)
            .set({
              deliveryStatus: 'delivered',
              toSessionId: latestTargetSes.id,
              deliveredAt: new Date(),
            })
            .where(eq(sessionMessages.id, messageId));

          await recordAudit(db, {
            actor: opts.actor,
            action: 'session.cross_message.delivered',
            targetType: 'task',
            targetId: targetTask.id,
            detail: {
              messageId,
              fromTaskId: fromTask?.id ?? null,
              toSessionId: latestTargetSes.id,
              kind,
              roundNo,
              mode: 'steered_live',
            },
          }).catch(() => {});

          return {
            ok: true,
            messageId,
            correlationId,
            fromTaskId: fromTask?.id ?? null,
            targetTaskId: targetTask.id,
            targetTitle: targetTask.title,
            targetHarness: targetTask.harness,
            delivery: 'steered',
            sessionId: latestTargetSes.id,
          };
        }
      }
    }

    if (shouldQueue) {
      const queueItemId = await this.deps.sessionService.enqueueMessage(
        targetTask.id,
        composedBody,
        undefined,
        undefined,
        {
          forceQueued: true,
          crossSession: crossMeta,
          ...(opts.deliveryMode === 'queue' ? { meta: { explicitQueue: true } } : {}),
        },
      ).then(queued => queued.item.id).catch(async err => {
        // enqueueMessage may fail while notifying clients after the insert.
        const rows = await db.select({ id: threadQueueItems.id, meta: threadQueueItems.metaJson })
          .from(threadQueueItems).where(and(eq(threadQueueItems.taskId, targetTask.id),
            inArray(threadQueueItems.status, ['queued', 'paused', 'dispatching', 'dispatched'])));
        const persisted = rows.find(({ meta }) =>
          (meta.crossSession as CrossSessionMessageMeta | undefined)?.messageId === messageId);
        if (persisted) return persisted.id;
        await db.update(sessionMessages).set({ deliveryStatus: 'failed' })
          .where(and(eq(sessionMessages.id, messageId), eq(sessionMessages.deliveryStatus, 'sending')))
          .catch(() => {});
        throw err;
      });
      await opts.onAccepted?.(messageId);
      await db
        .update(sessionMessages)
        .set({ queueItemId, deliveryStatus: 'queued' })
        .where(and(eq(sessionMessages.id, messageId), eq(sessionMessages.deliveryStatus, 'sending')));

      await recordAudit(db, {
        actor: opts.actor,
        action: 'session.cross_message.queued',
        targetType: 'task',
        targetId: targetTask.id,
        detail: {
          messageId,
          fromTaskId: fromTask?.id ?? null,
          kind,
          roundNo,
          queueItemId,
          reason: !hostOnline
            ? 'host_offline'
            : !targetWorkspaceReady
              ? targetDispatching
                ? 'target_dispatching'
                : targetTask.status === 'queued'
                  ? 'target_queued'
                  : 'target_workspace_not_ready'
              : targetBusy
                ? 'target_busy'
                : 'explicit_queue',
        },
      }).catch(() => {});

      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: targetTask.id,
          crossSessionQueued: true,
          messageId,
        }),
      );

      // Close the narrow race where the target finished worktree dispatch between our
      // initial readiness check and enqueueMessage (missing onTaskDispatched's drain).
      if (
        opts.deliveryMode !== 'queue' &&
        !targetWorkspaceReady &&
        this.deps.hub.isHostOnline(targetTask.hostId) &&
        !this.deps.taskService.isTaskDispatching(targetTask.id)
      ) {
        const [freshTarget] = await db
          .select({ status: tasks.status, worktreePath: tasks.worktreePath })
          .from(tasks)
          .where(eq(tasks.id, targetTask.id))
          .limit(1);
        if (
          freshTarget?.worktreePath?.trim() &&
          freshTarget.status !== 'queued' &&
          !(await this.deps.sessionService.isTaskActivelyBusy(targetTask.id).catch(() => true))
        ) {
          void this.deps.sessionService
            .drainNextQueuedItem(targetTask.id, 'system:queued_acceptance')
            .catch(() => {});
        }
      }

      return {
        ok: true,
        messageId,
        correlationId,
        fromTaskId: fromTask?.id ?? null,
        targetTaskId: targetTask.id,
        targetTitle: targetTask.title,
        targetHarness: targetTask.harness,
        delivery: 'queued',
        queueItemId,
      };
    }

    const sent = await this.deps.sessionService.sendMessage(
      targetTask,
      composedBody,
      undefined,
      opts.actor,
      undefined,
      undefined,
      undefined,
      undefined,
      crossMeta,
    ).catch(async err => {
      await db.update(sessionMessages).set({ deliveryStatus: 'failed' })
        .where(and(eq(sessionMessages.id, messageId), eq(sessionMessages.deliveryStatus, 'sending')))
        .catch(() => {});
      throw err;
    });
    await opts.onAccepted?.(messageId);
    await db
      .update(sessionMessages)
      .set({
        deliveryStatus: 'delivered',
        toSessionId: sent.sessionId,
        deliveredAt: new Date(),
      })
      .where(eq(sessionMessages.id, messageId));

    await recordAudit(db, {
      actor: opts.actor,
      action: 'session.cross_message.delivered',
      targetType: 'task',
      targetId: targetTask.id,
      detail: {
        messageId,
        fromTaskId: fromTask?.id ?? null,
        toSessionId: sent.sessionId,
        kind,
        roundNo,
      },
    }).catch(() => {});

    return {
      ok: true,
      messageId,
      correlationId,
      fromTaskId: fromTask?.id ?? null,
      targetTaskId: targetTask.id,
      targetTitle: targetTask.title,
      targetHarness: targetTask.harness,
      delivery: 'delivered',
      sessionId: sent.sessionId,
    };
  }

  private formatContractSummary(c: TaskHandoffContractRow): Record<string, unknown> {
    return {
      id: c.id,
      sourceTaskId: c.sourceTaskId,
      reviewerTaskId: c.reviewerTaskId,
      correlationId: c.correlationId,
      triggerMode: c.triggerMode,
      criteria: c.criteria,
      disposalPolicy: c.disposalPolicy,
      deployCommand: c.deployCommand ? redactSecrets(c.deployCommand) : null,
      reworkPolicy: c.reworkPolicy,
      maxRounds: c.maxRounds,
      currentRound: c.currentRound,
      autoCreatedReviewer: c.autoCreatedReviewer,
      status: c.status,
      deliveryError: c.status === 'delivery_failed' ? c.disposalResultJson?.deliveryError : undefined,
      disposalScope: {
        policy: c.disposalPolicy,
        onHumanApproval: c.disposalPolicy === 'require_human_approval' ? 'merge_push_deploy' : undefined,
        includesDeploy: ['merge_push_deploy', 'require_human_approval'].includes(c.disposalPolicy),
        hasDeployOverride: Boolean(c.deployCommand?.trim()),
      },
      lastSummary: c.lastSummary ?? null,
      verdictSummary: c.verdictSummary ?? null,
      findings: Array.isArray(c.findingsJson) ? c.findingsJson : [],
      disposalResult: c.disposalResultJson ?? {},
      pendingApprovalId: c.pendingApprovalId ?? null,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
    };
  }

  async requestTaskAcceptance(opts: {
    sourceTaskId: string;
    retryContractId?: string;
    sourceSessionId?: string | null;
    reviewerTaskId?: string;
    reviewerHarness?: HarnessKind;
    reviewerChannelId?: string;
    reviewerModel?: string;
    summary?: string;
    criteria?: string;
    disposalPolicy?: HandoffDisposalPolicy;
    deployCommand?: string | null;
    maxRounds?: number;
    triggerMode?: 'immediate' | 'on_turn_settle';
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [sourceTask] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, opts.sourceTaskId))
      .limit(1);
    if (!sourceTask) throw new Error(`Source task ${opts.sourceTaskId} not found`);

    // Reuse an existing active contract on sourceTask if present (e.g. rework round re-submitting explicitly)
    const existingContracts = await db
      .select()
      .from(taskHandoffContracts)
      .where(
        and(
          eq(taskHandoffContracts.sourceTaskId, sourceTask.id),
          or(isNotNull(taskHandoffContracts.pendingApprovalId), inArray(taskHandoffContracts.status, [
            'armed', 'dispatching', 'delivery_failed', 'in_review', 'changes_requested', 'escalated', 'approved',
          ])),
        ),
      )
      .orderBy(desc(taskHandoffContracts.updatedAt));

    if (existingContracts.some(c => c.pendingApprovalId || c.status === 'escalated' || c.status === 'approved')) {
      throw new Error('Acceptance is awaiting human approval; resolve the pending decision first');
    }
    if (existingContracts.length > 1) throw new Error('Multiple active acceptance contracts; resolve earlier decisions first');
    const existing: TaskHandoffContractRow | undefined = existingContracts[0];
    const requestedReviewer = (opts.reviewerTaskId ?? '').trim();
    const isAutoOrNew =
      !requestedReviewer ||
      requestedReviewer.toLowerCase() === 'auto' ||
      requestedReviewer.toLowerCase() === 'new';
    const wantsExistingReviewer = Boolean(
      existing && (isAutoOrNew || requestedReviewer === existing.reviewerTaskId),
    );
    const isExplicitReviewerSwitch = Boolean(
      existing && !wantsExistingReviewer && requestedReviewer,
    );

    if (opts.retryContractId && (existing?.id !== opts.retryContractId || existing.status !== 'delivery_failed')) {
      throw new Error('Acceptance delivery changed; refresh before retrying');
    }
    if (existing) {
      if (existing.status === 'dispatching' || (existing.status === 'in_review' && !isExplicitReviewerSwitch)) {
        throw new Error('Acceptance round already in progress');
      }
      if (existing.currentRound >= existing.maxRounds) throw new Error('Acceptance round limit reached');
      if (opts.disposalPolicy && (!(HANDOFF_DISPOSAL_POLICIES as readonly string[]).includes(existing.disposalPolicy) ||
          DISPOSAL_POLICY_PRIVILEGE[opts.disposalPolicy] >
          DISPOSAL_POLICY_PRIVILEGE[existing.disposalPolicy as HandoffDisposalPolicy])) {
        throw new Error('Cannot escalate disposalPolicy on an active contract');
      }
      if (opts.maxRounds !== undefined && (opts.maxRounds > existing.maxRounds || opts.maxRounds <= existing.currentRound)) {
        throw new Error('Cannot extend or exhaust maxRounds on an active contract');
      }
      if (opts.deployCommand !== undefined && opts.deployCommand !== existing.deployCommand) {
        throw new Error('Cannot override deployCommand on an active contract');
      }
    }

    let reviewerTask: TaskRow | undefined;
    let autoCreated = false;

    if (existing && wantsExistingReviewer) {
      const [rev] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, existing.reviewerTaskId))
        .limit(1);
      if (rev) {
        reviewerTask = rev;
        autoCreated = existing.autoCreatedReviewer;
      } else {
        throw new Error('Assigned reviewer no longer exists');
      }
    }
    if (!reviewerTask) {
      // Resolve or create the replacement reviewer BEFORE touching active contracts.
      // A failed resolution must leave the original reviewer/contract untouched.
      const resolved = await this.resolveOrCreateReviewerTask(sourceTask, opts.reviewerTaskId, {
        reviewerHarness: opts.reviewerHarness,
        reviewerChannelId: opts.reviewerChannelId,
        reviewerModel: opts.reviewerModel,
        actor: opts.actor,
      });
      reviewerTask = resolved.reviewerTask;
      autoCreated = resolved.autoCreated;
    }
    const activeReviewer = reviewerTask;
    if (!activeReviewer) {
      throw new Error('Failed to resolve acceptance reviewer task');
    }

    const now = nextVersion(existing?.updatedAt);
    const disposalPolicy = opts.disposalPolicy ?? existing?.disposalPolicy ?? DEFAULT_HANDOFF_DISPOSAL_POLICY;
    const maxRounds = opts.maxRounds ?? existing?.maxRounds ?? DEFAULT_HANDOFF_MAX_ROUNDS;
    const triggerMode = opts.triggerMode ?? 'immediate';
    const criteria = opts.criteria !== undefined ? opts.criteria : (existing?.criteria ?? '');
    const deployCommand =
      opts.deployCommand !== undefined ? opts.deployCommand : (existing?.deployCommand ?? null);

    let contract: TaskHandoffContractRow;
    if (existing) {
      const [refreshed] = await db.update(taskHandoffContracts).set({
        reviewerTaskId: activeReviewer.id, autoCreatedReviewer: autoCreated, triggerMode, criteria,
        disposalPolicy, deployCommand, maxRounds, status: 'armed', updatedAt: now,
        ...(opts.summary ? { lastSummary: opts.summary } : {}),
      }).where(and(
        eq(taskHandoffContracts.id, existing.id),
        eq(taskHandoffContracts.status, existing.status),
        eq(taskHandoffContracts.currentRound, existing.currentRound),
        eq(taskHandoffContracts.updatedAt, existing.updatedAt),
        isNull(taskHandoffContracts.pendingApprovalId),
      )).returning();
      if (!refreshed) throw new Error('Acceptance contract changed during resubmission');
      contract = refreshed;
    } else {
      const contractId = `hc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const correlationId = `corr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await db.transaction(async tx => {
        // Serialize first creation by source, including different reviewer choices.
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, sourceTask.id)).for('update');
        const [active] = await tx.select({ id: taskHandoffContracts.id }).from(taskHandoffContracts)
          .where(and(eq(taskHandoffContracts.sourceTaskId, sourceTask.id),
            or(isNotNull(taskHandoffContracts.pendingApprovalId), inArray(taskHandoffContracts.status, ['armed', 'dispatching', 'delivery_failed',
              'in_review', 'changes_requested', 'escalated', 'approved']))));
        if (active) throw new Error('Acceptance contract already active');
        await tx.insert(taskHandoffContracts).values({
          id: contractId,
          projectId: sourceTask.projectId,
          hostId: sourceTask.hostId,
          sourceTaskId: sourceTask.id,
          reviewerTaskId: activeReviewer.id,
          correlationId,
          triggerMode,
          criteria,
          disposalPolicy,
          deployCommand,
          reworkPolicy: 'auto_return',
          maxRounds,
          currentRound: 0,
          autoCreatedReviewer: autoCreated,
          status: 'armed',
          lastSummary: opts.summary ?? null,
          createdAt: now,
          updatedAt: now,
        });
      });
      const [inserted] = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.id, contractId))
        .limit(1);
      if (!inserted) throw new Error(`Failed to create handoff contract ${contractId}`);
      contract = inserted;
    }

    await recordAudit(db, {
      actor: opts.actor,
      action:
        triggerMode === 'on_turn_settle'
          ? 'task.handoff_contract.armed'
          : 'task.handoff_contract.requested',
      targetType: 'task',
      targetId: sourceTask.id,
      detail: {
        contractId: contract.id,
        reviewerTaskId: activeReviewer.id,
        reviewerHarness: activeReviewer.harness,
        autoCreatedReviewer: autoCreated,
        triggerMode,
        disposalPolicy,
        maxRounds,
      },
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: sourceTask.id,
        handoffContractId: contract.id,
        handoffStatus: contract.status,
        reviewerTaskId: activeReviewer.id,
      }),
    );

    if (triggerMode === 'on_turn_settle') {
      return {
        ok: true,
        contract: this.formatContractSummary(contract),
        reviewerTask: {
          taskId: activeReviewer.id,
          title: activeReviewer.title,
          harness: activeReviewer.harness,
          model: activeReviewer.model,
          autoCreated,
        },
        delivery: 'armed_on_turn_settle',
      };
    }

    const dispatched = await this.dispatchAcceptanceRound(
      contract,
      sourceTask,
      activeReviewer,
      opts.summary,
      opts.actor,
      opts.sourceSessionId,
    );
    return dispatched;
  }

  private async dispatchAcceptanceRound(
    contract: TaskHandoffContractRow,
    sourceTask: TaskRow,
    reviewerTask: TaskRow,
    explicitSummary: string | undefined,
    actor: string,
    sourceSessionId?: string | null,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const nextRound = contract.currentRound + 1;
    if (nextRound > contract.maxRounds) throw new Error('Acceptance round limit reached');

    const [diffOutcome, latestReply, ledgerFile] = await Promise.all([
      this.deps.taskService
        .getDiff(sourceTask)
        .then((value) => ({ ok: true as const, value }))
        .catch((err: unknown) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err ?? '读取 Diff 失败'),
        })),
      this.getLatestAssistantOutput(sourceTask.id, sourceTask.harness, 3500).catch(() => null),
      sourceTask.worktreePath
        ? this.deps.contextService
            .readTaskArtifact(sourceTask, 'ledger.md', false)
            .catch(() => ({ exists: false, content: '' }))
        : Promise.resolve({ exists: false, content: '' }),
    ]);
    const diffResult = diffOutcome.ok ? diffOutcome.value : null;
    const diffReadError = diffOutcome.ok
      ? null
      : redactSecrets(diffOutcome.error).slice(0, 400);
    const diff = diffResult ?? { files: [], totalAdditions: 0, totalDeletions: 0 };
    const noGitWorkspace = Boolean(diffResult && 'noGitWorkspace' in diffResult && diffResult.noGitWorkspace);

    const summaryText =
      explicitSummary?.trim() ||
      contract.lastSummary?.trim() ||
      latestReply ||
      '源会话已完成本轮开发，请基于最新 Git Diff 与代码进行独立验收。';

    const changedFiles = Array.isArray(diff.files)
      ? (diff.files as Array<{ path?: string; additions?: number; deletions?: number }>)
      : [];
    const diffStatus = diffReadError
      ? 'failed'
      : noGitWorkspace
        ? 'no_git_workspace'
        : changedFiles.length > 0
          ? 'files'
          : 'empty';
    const diffSummaryHeader = diffReadError
      ? '## ⚠ 当前变更文件读取失败'
      : noGitWorkspace
        ? '## 当前变更文件摘要（无 Git 工作区，无 Git Diff 可比对）'
        : `## 当前变更文件摘要 (+${diff.totalAdditions} / -${diff.totalDeletions})`;
    const fileLines = diffReadError
      ? [
          `- **Diff 读取失败**: ${diffReadError}`,
          `- **重要**: 读取失败不代表工作树干净或无变更。请先调用 \`get_diff(taskId="${sourceTask.id}")\` 重新核查，并确认宿主机在线与工作树路径有效后再作验收结论。`,
        ].join('\n')
      : noGitWorkspace
        ? `- 该任务绑定的是无 Git 工作区（${diffResult && 'noGitReason' in diffResult && diffResult.noGitReason === 'free_chat' ? '自由对话' : '非 Git 目录回退'}），不会产生 Git Diff；请通过 \`read_task_context(taskId="${sourceTask.id}", filePaths=[...])\` 直接核查工作目录文件。`
        : changedFiles.length > 0
          ? changedFiles
              .slice(0, 30)
              .map((f) => `- \`${f.path ?? 'unknown'}\` (+${f.additions ?? 0} / -${f.deletions ?? 0})`)
              .join('\n')
          : '- （当前工作树干净：Diff 读取成功且无未提交文件变更，请结合分支最近提交记录与源码核查）';

    const [claimed] = await db.update(taskHandoffContracts)
      .set({ status: 'dispatching', lastSummary: summaryText, updatedAt: nextVersion(contract.updatedAt) })
      .where(and(
        eq(taskHandoffContracts.id, contract.id),
        inArray(taskHandoffContracts.status, ['armed', 'delivery_failed']),
        eq(taskHandoffContracts.currentRound, contract.currentRound),
        eq(taskHandoffContracts.updatedAt, contract.updatedAt),
        isNull(taskHandoffContracts.pendingApprovalId),
      )).returning();
    if (!claimed) throw new Error('Acceptance round already claimed or contract changed');

    const promptLines = [
      `[ACCEPTANCE_REQUEST contractId=${contract.id} sourceTaskId=${sourceTask.id} round=${nextRound}/${contract.maxRounds}]`,
      `你正在作为独立验收官对会话「${sourceTask.title}」(\`${sourceTask.id}\`) 进行第 **${nextRound}/${contract.maxRounds}** 轮验收与处置。`,
      '',
      '## 被验收任务元数据',
      `- **源会话 ID**: \`${sourceTask.id}\` (${sourceTask.harness}/${sourceTask.model})`,
      `- **原始任务目标**: ${sourceTask.description?.trim() || sourceTask.title}`,
      `- **工作目录 / 分支**: \`${sourceTask.worktreePath ?? '—'}\` (分支 \`${sourceTask.branchName ?? sourceTask.baseBranch}\` → 基准 \`${sourceTask.baseBranch}\`)`,
      `- **通过后自动处置策略**: \`${contract.disposalPolicy}\`${contract.deployCommand ? '（含已配置的部署命令）' : ''}`,
      contract.criteria?.trim() ? `- **专项验收标准**: ${contract.criteria.trim()}` : '',
      '',
      '## 实施方交接说明 / 最新总结',
      summaryText,
      '',
      diffSummaryHeader,
      fileLines,
      ledgerFile.exists && ledgerFile.content.trim()
        ? `\n## 任务进度账本摘录 (.agents/task/ledger.md)\n${redactSecrets(ledgerFile.content).slice(0, 3500)}`
        : '',
      '',
      '## 你的验收与处置操作规程（必须调用 MCP 完成闭环）',
      `1. **审查代码**：调用 \`cc_agent\` MCP 工具 \`read_task_context(taskId="${sourceTask.id}", filePaths=[...])\` 或 \`get_diff(taskId="${sourceTask.id}")\` 检视真实代码变更（如启用延迟工具加载可先通过 \`ToolSearch\` 搜索 \`cc_agent\` 或 \`submit_acceptance_verdict\`）。`,
      `2. **实跑验证**：调用 \`run_acceptance_check(taskId="${sourceTask.id}", command="...")\` 在源任务 worktree 中执行单测 / 类型检查 / 构建，用真实命令输出说话。`,
      `3. **提交裁决与自动处置**（严禁仅输出文字不调工具）：`,
      `   - **验收通过**：调用 \`submit_acceptance_verdict(sourceTaskId="${sourceTask.id}", contractId="${contract.id}", verdict="approved", summary="...", commitMessage="...")\`，系统将按契约执行 \`${contract.disposalPolicy}\`。`,
      `   - **发现缺陷需返工**：调用 \`submit_acceptance_verdict(sourceTaskId="${sourceTask.id}", contractId="${contract.id}", verdict="changes_requested", summary="...", findings=[{file, line, severity, detail}])\`，系统将自动唤醒源会话返工并在修复后送回下一轮复验（上限 ${contract.maxRounds} 轮）。`,
    ].filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''));

    // Commit the round at the queue/host boundary, before any optional
    // notification or session bookkeeping can fail and trigger a duplicate.
    let acceptedId: string | undefined;
    const onAccepted = async (messageId: string) => {
      const { deliveryError: _previous, ...result } = contract.disposalResultJson;
      const [receipt] = await db.update(taskHandoffContracts).set({
        status: 'in_review', currentRound: nextRound, updatedAt: nextVersion(claimed.updatedAt),
        disposalResultJson: { ...result, deliveryMessageId: messageId },
      }).where(and(
        eq(taskHandoffContracts.id, contract.id), eq(taskHandoffContracts.status, 'dispatching'),
        eq(taskHandoffContracts.currentRound, contract.currentRound),
        eq(taskHandoffContracts.updatedAt, claimed.updatedAt),
      )).returning();
      if (!receipt) throw new Error('Acceptance contract changed during delivery');
      acceptedId = messageId;
    };

    let delivery: Record<string, unknown>;
    try {
      delivery = await this.sendPeerSessionMessage({
        onAccepted,
        fromTaskId: sourceTask.id,
        fromSessionId: sourceSessionId ?? null,
        targetTaskOrExtId: reviewerTask.id,
        message: promptLines.join('\n'),
        attachMyContext: false,
        kind: 'acceptance_request',
        contractId: contract.id,
        correlationId: contract.correlationId,
        roundNo: nextRound,
        maxRounds: contract.maxRounds,
        disposalPolicy: contract.disposalPolicy,
        contextEnvelope: {
          sourceTaskId: sourceTask.id,
          sourceBranch: sourceTask.branchName,
          sourceWorktreePath: sourceTask.worktreePath,
          diffAdditions: diff.totalAdditions,
          diffDeletions: diff.totalDeletions,
          changedFileCount: changedFiles.length,
          diffStatus,
          ...(diffReadError ? { diffError: diffReadError } : {}),
          ...(noGitWorkspace && diffResult && 'noGitReason' in diffResult && diffResult.noGitReason
            ? { noGitReason: diffResult.noGitReason }
            : {}),
        },
        actor,
      });
    } catch (err) {
      if (acceptedId) {
        delivery = { ok: true, messageId: acceptedId, delivery: 'accepted' };
      } else {
        const reason = redactSecrets((err as Error).message || 'Delivery failed').slice(0, 500);
        await db.update(taskHandoffContracts).set({
          status: 'delivery_failed', updatedAt: nextVersion(claimed.updatedAt),
          disposalResultJson: { ...contract.disposalResultJson, deliveryError: reason },
        }).where(and(eq(taskHandoffContracts.id, contract.id), eq(taskHandoffContracts.status, 'dispatching'),
          eq(taskHandoffContracts.currentRound, contract.currentRound), eq(taskHandoffContracts.updatedAt, claimed.updatedAt)));
        this.deps.hub.broadcastToClients(createWSFrame('task.updated', {
          taskId: sourceTask.id, handoffContractId: contract.id, handoffStatus: 'delivery_failed',
        }));
        throw new Error('Acceptance delivery failed: ' + reason);
      }
    }

    if (!acceptedId) throw new Error('Missing acceptance delivery receipt');

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: sourceTask.id,
        handoffContractId: contract.id,
        handoffStatus: 'in_review',
        currentRound: nextRound,
        reviewerTaskId: reviewerTask.id,
      }),
    );

    const [updatedContract] = await db
      .select()
      .from(taskHandoffContracts)
      .where(eq(taskHandoffContracts.id, contract.id))
      .limit(1);

    return {
      ok: true,
      contract: this.formatContractSummary(updatedContract ?? claimed),
      reviewerTask: {
        taskId: reviewerTask.id,
        title: reviewerTask.title,
        harness: reviewerTask.harness,
        model: reviewerTask.model,
        autoCreated: contract.autoCreatedReviewer,
      },
      ...delivery,
    };
  }

  private async handleHandoffContractTurnSettled(info: {
    hostId: string;
    taskId: string;
    sessionId?: string;
    sessionRole?: string | null;
    status: 'idle' | 'failed';
  }): Promise<void> {
    if (isSideChannelSessionRole(info.sessionRole)) return;
    if (info.status !== 'idle') return;

    const dedupKey = `hc:${info.taskId}:${info.sessionId ?? 'none'}:${Date.now() >> 9}`;
    const exactSessionKey = info.sessionId ? `hc_ses:${info.taskId}:${info.sessionId}` : dedupKey;
    const { db } = this.deps;

    const armedList = await db
      .select()
      .from(taskHandoffContracts)
      .where(
        and(
          eq(taskHandoffContracts.sourceTaskId, info.taskId),
          inArray(taskHandoffContracts.status, ['armed', 'delivery_failed']),
          or(eq(taskHandoffContracts.triggerMode, 'on_turn_settle'),
            eq(taskHandoffContracts.status, 'delivery_failed')),
        ),
      )
      .orderBy(desc(taskHandoffContracts.updatedAt))
      .limit(1);

    const contract = armedList[0];
    if (!contract) return;

    const roundSessionKey = `${exactSessionKey}:c${contract.id}:r${contract.currentRound}`;
    if (this.settledHandoffKeys.has(roundSessionKey)) return;
    this.settledHandoffKeys.add(roundSessionKey);

    // Do not hand off while sourceTask still has pending queued user/system turns waiting to drain
    const remainingQueue = await this.deps.sessionService
      .listQueue(info.taskId, { includeSystem: true })
      .catch(() => []);
    if (remainingQueue.some((q) => q.status === 'queued')) {
      this.settledHandoffKeys.delete(roundSessionKey);
      return;
    }

    const [[sourceTask], [reviewerTask]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, contract.sourceTaskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.id, contract.reviewerTaskId)).limit(1),
    ]);
    if (!sourceTask || !reviewerTask) {
      this.rememberSettledKey(this.settledHandoffKeys, roundSessionKey);
      return;
    }

    try {
      await this.dispatchAcceptanceRound(
        contract,
        sourceTask,
        reviewerTask,
        undefined,
        'handoff-turn-settled',
        info.sessionId ?? null,
      );
      this.rememberSettledKey(this.settledHandoffKeys, roundSessionKey);
    } catch {
      this.settledHandoffKeys.delete(roundSessionKey);
    }
  }

  async submitAcceptanceVerdict(opts: {
    reviewerTaskId: string | null;
    reviewerSessionId?: string | null;
    sourceTaskId?: string;
    contractId?: string;
    verdict: 'approved' | 'changes_requested' | 'escalate';
    summary: string;
    findings: AcceptanceFindingItem[];
    disposalAction?: HandoffDisposalPolicy;
    commitMessage?: string;
    prTitle?: string;
    prBody?: string;
    deployCommand?: string;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    let contract: TaskHandoffContractRow | undefined;

    if (opts.contractId) {
      const [found] = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.id, opts.contractId))
        .limit(1);
      contract = found;
    } else if (opts.sourceTaskId) {
      if (opts.reviewerTaskId && opts.reviewerTaskId === opts.sourceTaskId) {
        throw new Error(
          'Source task cannot submit acceptance verdict for its own handoff contract',
        );
      }
      const candidates = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.sourceTaskId, opts.sourceTaskId))
        .orderBy(desc(taskHandoffContracts.updatedAt));
      contract = candidates.find(
        (c) =>
          c.status === 'in_review' &&
          (!opts.reviewerTaskId || c.reviewerTaskId === opts.reviewerTaskId),
      );
      if (!contract && candidates.length > 0) {
        const activeOtherReviewer = opts.reviewerTaskId
          ? candidates.find(
              (c) => c.status === 'in_review' && c.reviewerTaskId !== opts.reviewerTaskId,
            )
          : undefined;
        if (activeOtherReviewer) {
          throw new Error(
            `Only assigned reviewer task ${activeOtherReviewer.reviewerTaskId} may submit acceptance verdicts for contract ${activeOtherReviewer.id}`,
          );
        }
        const matchedLatest = opts.reviewerTaskId
          ? candidates.find((c) => c.reviewerTaskId === opts.reviewerTaskId)
          : candidates[0];
        if (matchedLatest) {
          throw new Error(
            `Handoff contract ${matchedLatest.id} is not awaiting verdict (status=${matchedLatest.status})`,
          );
        }
        if (opts.reviewerTaskId) {
          throw new Error(
            `Only assigned reviewer task ${candidates[0]!.reviewerTaskId} may submit acceptance verdicts for contract ${candidates[0]!.id}`,
          );
        }
      }
    } else if (opts.reviewerTaskId) {
      const candidates = await db
        .select()
        .from(taskHandoffContracts)
        .where(
          and(
            eq(taskHandoffContracts.reviewerTaskId, opts.reviewerTaskId),
            eq(taskHandoffContracts.status, 'in_review'),
          ),
        )
        .orderBy(desc(taskHandoffContracts.updatedAt))
        .limit(1);
      contract = candidates[0];
    }

    if (!contract) {
      throw new Error(
        'No matching handoff acceptance contract found; specify sourceTaskId or contractId',
      );
    }

    if (opts.reviewerTaskId) {
      if (opts.reviewerTaskId === contract.sourceTaskId) {
        throw new Error(
          'Source task cannot submit acceptance verdict for its own handoff contract',
        );
      }
      if (opts.reviewerTaskId !== contract.reviewerTaskId) {
        throw new Error(
          `Only assigned reviewer task ${contract.reviewerTaskId} may submit acceptance verdicts for contract ${contract.id}`,
        );
      }
    }

    if (contract.status !== 'in_review') {
      throw new Error(
        `Handoff contract ${contract.id} is not awaiting verdict (status=${contract.status})`,
      );
    }

    if (this.activeVerdictContracts.has(contract.id)) {
      throw new Error(`Handoff contract ${contract.id} verdict is already being processed`);
    }
    this.activeVerdictContracts.add(contract.id);
    try {
      return await this.submitAcceptanceVerdictInner(contract, opts);
    } finally {
      this.activeVerdictContracts.delete(contract.id);
    }
  }

  private async submitAcceptanceVerdictInner(
    contract: TaskHandoffContractRow,
    opts: {
      reviewerTaskId: string | null;
      reviewerSessionId?: string | null;
      sourceTaskId?: string;
      contractId?: string;
      verdict: 'approved' | 'changes_requested' | 'escalate';
      summary: string;
      findings: AcceptanceFindingItem[];
      disposalAction?: HandoffDisposalPolicy;
      commitMessage?: string;
      prTitle?: string;
      prBody?: string;
      deployCommand?: string;
      actor: string;
    },
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;

    const [[sourceTask], [reviewerTask]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, contract.sourceTaskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.id, contract.reviewerTaskId)).limit(1),
    ]);
    if (!sourceTask) throw new Error(`Source task ${contract.sourceTaskId} not found`);

    const roundNo = Math.max(1, contract.currentRound);
    const findingsLines =
      opts.findings.length > 0
        ? [
            '',
            '## 问题与核查明细',
            ...opts.findings.map((f, idx) => {
              const loc = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
              return `${idx + 1}. **[${f.severity ?? 'P1'}]**${loc} ${f.detail}`;
            }),
          ]
        : [];

    const verdictLabel =
      opts.verdict === 'approved'
        ? 'APPROVED (验收通过)'
        : opts.verdict === 'changes_requested'
          ? 'CHANGES_REQUESTED (驳回返工)'
          : 'ESCALATE (升级人工裁决)';

    const reviewMarkdown = [
      `# 跨会话独立验收报告 (${sourceTask.id} · Round ${roundNo}/${contract.maxRounds})`,
      '',
      `- **验收结论**: **${verdictLabel}**`,
      `- **验收会话**: ${reviewerTask ? `「${reviewerTask.title}」 (\`${reviewerTask.id}\`, ${reviewerTask.harness}/${reviewerTask.model})` : (opts.reviewerTaskId ?? 'reviewer')}`,
      `- **生成时间**: ${new Date().toISOString()}`,
      '',
      '## 验收总结',
      opts.summary,
      ...findingsLines,
      '',
    ].join('\n');

    if (sourceTask.worktreePath && this.deps.hub.isHostOnline(sourceTask.hostId)) {
      await this.deps.contextService
        .writeTaskArtifact(sourceTask, {
          relPath: 'review.md',
          content: reviewMarkdown,
          kind: 'review',
          title: `跨会话验收报告 R${roundNo} (${opts.verdict})`,
          sessionId: opts.reviewerSessionId ?? undefined,
          metaJson: {
            contractId: contract.id,
            reviewerTaskId: contract.reviewerTaskId,
            roundNo,
            verdict: opts.verdict,
          },
        })
        .catch(() => {});
    }

    // Branch 1: CHANGES_REQUESTED -> Auto-rework up to maxRounds (default 5), then trip circuit breaker
    if (opts.verdict === 'changes_requested') {
      if (roundNo >= contract.maxRounds || contract.reworkPolicy === 'notify_human') {
        return this.escalateAcceptanceToHuman(
          contract,
          sourceTask,
          reviewerTask ?? null,
          `跨会话验收连续 ${roundNo}/${contract.maxRounds} 轮未通过（已触发防死循环熔断）：\n${opts.summary}`,
          opts.findings,
          opts.actor,
          opts.reviewerSessionId,
        );
      }

      // Re-arm contract for automatic re-review once sourceTask finishes fixing and settles its turn!
      const [rearmed] = await db
        .update(taskHandoffContracts)
        .set({
          status: 'armed',
          triggerMode: 'on_turn_settle',
          verdictSummary: opts.summary,
          findingsJson: opts.findings,
          updatedAt: new Date(),
        })
        .where(and(eq(taskHandoffContracts.id, contract.id), eq(taskHandoffContracts.status, 'in_review'),
          eq(taskHandoffContracts.currentRound, roundNo))).returning();
      if (!rearmed) throw new Error('Acceptance verdict already submitted');

      const reworkPrompt = [
        `[ACCEPTANCE_CHANGES_REQUESTED contractId=${contract.id} reviewerTaskId=${contract.reviewerTaskId} round=${roundNo}/${contract.maxRounds}]`,
        `独立验收会话${reviewerTask ? `「${reviewerTask.title}」(\`${reviewerTask.id}\`)` : ''} 对你的实现进行了第 **${roundNo}/${contract.maxRounds}** 轮验收，结论为 **需返工修复**（完整报告已写入 \`.agents/task/review.md\`）：`,
        '',
        opts.summary,
        ...findingsLines,
        '',
        `请逐项修复上述问题并在本地运行测试验证。修复完成并结束本回合后，系统将自动进入第 **${roundNo + 1}/${contract.maxRounds}** 轮复验（你也可在修复完成后主动调用 \`request_task_acceptance(contractId="${contract.id}")\` 附带修复说明立即送审）。`,
      ].join('\n');

      const delivery = await this.sendPeerSessionMessage({
        fromTaskId: contract.reviewerTaskId,
        fromSessionId: opts.reviewerSessionId ?? null,
        targetTaskOrExtId: sourceTask.id,
        message: reworkPrompt,
        attachMyContext: false,
        kind: 'verdict_changes_requested',
        contractId: contract.id,
        correlationId: contract.correlationId,
        roundNo,
        maxRounds: contract.maxRounds,
        disposalPolicy: contract.disposalPolicy,
        actor: opts.actor,
      });

      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: sourceTask.id,
          handoffContractId: contract.id,
          handoffStatus: 'armed',
          verdict: 'changes_requested',
          currentRound: roundNo,
        }),
      );

      return {
        ok: true,
        contractId: contract.id,
        sourceTaskId: sourceTask.id,
        verdict: 'changes_requested',
        roundNo,
        maxRounds: contract.maxRounds,
        nextRoundArmed: true,
        ...delivery,
      };
    }

    // Branch 2: ESCALATE -> Human arbitration
    if (opts.verdict === 'escalate') {
      return this.escalateAcceptanceToHuman(
        contract,
        sourceTask,
        reviewerTask ?? null,
        opts.summary,
        opts.findings,
        opts.actor,
        opts.reviewerSessionId,
      );
    }

    // Branch 3: APPROVED -> Execute disposal policy (default: merge_push_deploy!)
    const contractPolicy: HandoffDisposalPolicy = (
      HANDOFF_DISPOSAL_POLICIES as readonly string[]
    ).includes(contract.disposalPolicy)
      ? (contract.disposalPolicy as HandoffDisposalPolicy)
      : DEFAULT_HANDOFF_DISPOSAL_POLICY;
    if (
      opts.disposalAction &&
      DISPOSAL_POLICY_PRIVILEGE[opts.disposalAction] > DISPOSAL_POLICY_PRIVILEGE[contractPolicy]
    ) {
      throw new Error(
        `Cannot escalate disposalAction "${opts.disposalAction}" beyond contract policy "${contractPolicy}"`,
      );
    }
    const isAgentCaller = Boolean(opts.reviewerTaskId) || opts.actor.startsWith('host:');
    const trimmedDeployOverride = opts.deployCommand?.trim() || '';
    const configuredDeployCommand = contract.deployCommand?.trim() || '';
    if (
      isAgentCaller &&
      trimmedDeployOverride &&
      trimmedDeployOverride !== configuredDeployCommand
    ) {
      throw new Error(
        'Agent callers cannot override contract deployCommand; configure deployCommand on the project or handoff contract instead',
      );
    }
    const effectiveDisposal: HandoffDisposalPolicy = opts.disposalAction ?? contractPolicy;
    const commitMessage =
      opts.commitMessage ||
      `feat(cc-agent): ${sourceTask.title.slice(0, 72)} (verified by ${contract.reviewerTaskId})`;
    const deployCommand = isAgentCaller
      ? (contract.deployCommand ?? null)
      : (opts.deployCommand ?? contract.deployCommand ?? null);

    if (effectiveDisposal === 'require_human_approval') {
      const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const latestSes = await this.deps.sessionService.getLatestSession(sourceTask.id);
      await db.transaction(async tx => {
        await tx.insert(approvals).values({
          id: approvalId,
          taskId: sourceTask.id,
          sessionId: latestSes?.id ?? `mcp_${sourceTask.id}`,
          hostId: sourceTask.hostId,
          harness: sourceTask.harness,
          rpcRequestId: `mcp_disposal_${approvalId}`,
          category: 'acceptance_disposal',
          title: `跨会话验收已通过 · 确认提交合并推送部署 (${sourceTask.title})`,
          commandText: `${commitMessage}${deployCommand ? `\nDeploy: ${deployCommand}` : ''}`,
          rawInputJson: {
            source: 'mcp.acceptance_disposal',
            contractId: contract.id,
            sourceTaskId: sourceTask.id,
            reviewerTaskId: contract.reviewerTaskId,
            currentRound: roundNo,
            sourceBranch: sourceTask.branchName,
            targetBranch: sourceTask.baseBranch,
            disposalAction: 'merge_push_deploy',
            commitMessage,
            prTitle: opts.prTitle,
            prBody: opts.prBody,
            deployCommand,
            verdictSummary: opts.summary,
          },
          status: 'pending',
        });
        const [claimed] = await tx
          .update(taskHandoffContracts)
          .set({
            status: 'approved',
            verdictSummary: opts.summary,
            findingsJson: opts.findings,
            pendingApprovalId: approvalId,
            updatedAt: new Date(),
          })
          .where(and(eq(taskHandoffContracts.id, contract.id), eq(taskHandoffContracts.status, 'in_review'),
            eq(taskHandoffContracts.currentRound, roundNo), isNull(taskHandoffContracts.pendingApprovalId))).returning();
        if (!claimed) throw new Error('Acceptance approval already decided or pending');
        await tx
          .update(tasks)
          .set({ status: 'waiting_approval', updatedAt: new Date() })
          .where(eq(tasks.id, sourceTask.id));
      });

      this.deps.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId,
          taskId: sourceTask.id,
          status: 'pending',
          category: 'acceptance_disposal',
          title: `跨会话验收已通过 · 确认提交合并推送部署 (${sourceTask.title})`,
        }),
      );
      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: sourceTask.id,
          status: 'waiting_approval',
          handoffContractId: contract.id,
          handoffStatus: 'approved',
        }),
      );
      await this.deps.pushService
        .notifyOwner({
          title: 'CC-AGENT · 跨会话验收通过（待确认部署）',
          body: `「${sourceTask.title}」已通过验收，点击一键确认合并推送部署。`,
          url: `/?task=${encodeURIComponent(sourceTask.id)}&approval=${encodeURIComponent(approvalId)}`,
          urgent: true,
        })
        .catch(() => {});

      return {
        ok: true,
        contractId: contract.id,
        sourceTaskId: sourceTask.id,
        verdict: 'approved',
        status: 'waiting_human_disposal_approval',
        approvalId,
      };
    }

    const disposalRes = await this.executeAcceptanceDisposal({
      contract,
      sourceTask,
      reviewerTask: reviewerTask ?? null,
      disposalAction: effectiveDisposal,
      commitMessage,
      prTitle: opts.prTitle,
      prBody: opts.prBody || opts.summary,
      deployCommand,
      verdictSummary: opts.summary,
      findings: opts.findings,
      actor: opts.actor,
    });

    return disposalRes;
  }

  private async executeAcceptanceDisposal(opts: {
    contract: TaskHandoffContractRow;
    sourceTask: TaskRow;
    reviewerTask: TaskRow | null;
    disposalAction: Exclude<HandoffDisposalPolicy, 'require_human_approval'>;
    commitMessage: string;
    prTitle?: string;
    prBody?: string;
    deployCommand?: string | null;
    verdictSummary: string;
    findings: AcceptanceFindingItem[];
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const { contract, sourceTask, disposalAction } = opts;

    // 1. Turn off sourceTask watchdog & release idle session lock before git merge/cleanup
    if (this.deps.automationScheduler && sourceTask.watchdogEnabled) {
      await this.deps.automationScheduler
        .syncTaskWatchdog(sourceTask.id, { enabled: false, actor: opts.actor })
        .catch(() => {});
    }
    const disposesWorktree =
      sourceTask.mode === 'worktree' &&
      (disposalAction === 'merge' ||
        disposalAction === 'merge_and_push' ||
        disposalAction === 'merge_push_deploy');
    if (disposesWorktree) {
      await this.deps.sessionService
        .closeAllSessionsForTask(sourceTask.id, sourceTask.hostId, 'task_finished')
        .catch(() => {});
    } else {
      await this.deps.sessionService
        .releaseTaskSession(sourceTask, opts.actor, 'task_finished')
        .catch(() => {});
    }

    // 2. Execute Git / GitHub / Deploy disposal
    let disposalDetail: Record<string, unknown> = { action: disposalAction };
    if (disposalAction === 'create_pr') {
      if (!this.deps.githubService) {
        throw new Error('GitHub service is not configured for create_pr disposal');
      }
      const prRes = await this.deps.githubService.createPrForTask(sourceTask, {
        title: opts.prTitle || sourceTask.title,
        body: opts.prBody || opts.verdictSummary,
        commitMessage: opts.commitMessage,
        actor: opts.actor,
      });
      disposalDetail = { action: 'create_pr', ...(prRes as Record<string, unknown>) };
      await db
        .update(tasks)
        .set({ status: 'completed', lifecycleState: 'settled', updatedAt: new Date() })
        .where(eq(tasks.id, sourceTask.id));
    } else if (
      disposalAction === 'merge_push_deploy' ||
      disposalAction === 'merge_and_push' ||
      disposalAction === 'merge' ||
      disposalAction === 'commit'
    ) {
      const fin = await this.deps.taskService.finishTask(
        sourceTask,
        disposalAction,
        opts.commitMessage,
        opts.actor,
        undefined,
        undefined,
        {
          push: disposalAction === 'merge_and_push' || disposalAction === 'merge_push_deploy',
          deployCommand:
            disposalAction === 'merge_push_deploy' ? opts.deployCommand : undefined,
        },
      );
      disposalDetail = {
        action: disposalAction,
        taskStatus: fin.status,
        ...(fin.result ?? {}),
      };
      await db
        .update(tasks)
        .set({
          status: disposalAction === 'commit' ? 'completed' : fin.status,
          lifecycleState: 'settled',
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, sourceTask.id));
    } else {
      // report_only
      disposalDetail = { action: 'report_only', settled: true };
      await db
        .update(tasks)
        .set({ status: 'completed', lifecycleState: 'settled', updatedAt: new Date() })
        .where(eq(tasks.id, sourceTask.id));
    }

    const now = new Date();
    await db
      .update(taskHandoffContracts)
      .set({
        status: 'disposed',
        verdictSummary: opts.verdictSummary,
        findingsJson: opts.findings,
        disposalResultJson: disposalDetail,
        pendingApprovalId: null,
        updatedAt: now,
      })
      .where(eq(taskHandoffContracts.id, contract.id));

    // Record cross-session verdict receipt event on sourceTask timeline without re-waking settled sourceTask LLM!
    const receiptMsgId = `smsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const roundNo = Math.max(1, contract.currentRound);
    const receiptText = [
      `[ACCEPTANCE_APPROVED_AND_DISPOSED contractId=${contract.id} round=${roundNo}/${contract.maxRounds}]`,
      `独立验收会话${opts.reviewerTask ? `「${opts.reviewerTask.title}」(\`${opts.reviewerTask.id}\`)` : ''} 已验收通过并完成自动处置（\`${disposalAction}\`）。`,
      '',
      opts.verdictSummary,
    ].join('\n');

    await db.insert(sessionMessages).values({
      id: receiptMsgId,
      hostId: sourceTask.hostId,
      fromTaskId: contract.reviewerTaskId,
      toTaskId: sourceTask.id,
      contractId: contract.id,
      correlationId: contract.correlationId,
      roundNo,
      kind: 'verdict_approved',
      body: receiptText,
      contextEnvelopeJson: disposalDetail,
      deliveryStatus: 'delivered',
      deliveredAt: now,
    });

    const receiptSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const receiptCrossMeta: CrossSessionMessageMeta = {
      messageId: receiptMsgId,
      contractId: contract.id,
      correlationId: contract.correlationId,
      roundNo,
      maxRounds: contract.maxRounds,
      kind: 'verdict_approved',
      fromTaskId: contract.reviewerTaskId,
      fromTitle: opts.reviewerTask?.title ?? null,
      fromHarness: opts.reviewerTask?.harness ?? null,
      toTaskId: sourceTask.id,
      toTitle: sourceTask.title,
      disposalPolicy: disposalAction,
      disposalResult: disposalDetail,
    };
    const receiptEventId = `uev_acc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(hostEvents).values({
      id: receiptEventId,
      hostId: sourceTask.hostId,
      seq: receiptSeq,
      sessionId: null,
      taskId: sourceTask.id,
      eventType: 'message',
      payloadJson: {
        role: 'assistant',
        text: receiptText,
        crossSession: receiptCrossMeta,
      },
    });
    this.deps.hub.broadcastToClients(
      createWSFrame('host.event', {
        id: receiptEventId,
        seq: receiptSeq,
        hostId: sourceTask.hostId,
        sessionId: null,
        taskId: sourceTask.id,
        eventType: 'message',
        ts: now.toISOString(),
        payload: {
          role: 'assistant',
          text: receiptText,
          crossSession: receiptCrossMeta,
        },
      }),
    );

    if (contract.autoCreatedReviewer) {
      await db
        .update(tasks)
        .set({ lifecycleState: 'settled', updatedAt: now })
        .where(eq(tasks.id, contract.reviewerTaskId))
        .catch(() => {});
    }

    await recordAudit(db, {
      actor: opts.actor,
      action: 'task.acceptance.disposed',
      targetType: 'task',
      targetId: sourceTask.id,
      detail: {
        contractId: contract.id,
        reviewerTaskId: contract.reviewerTaskId,
        roundNo,
        disposalAction,
        disposalDetail,
      },
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: sourceTask.id,
        status: 'completed',
        lifecycleState: 'settled',
        handoffContractId: contract.id,
        handoffStatus: 'disposed',
        disposalResult: disposalDetail,
      }),
    );

    await this.deps.pushService
      .notifyOwner({
        title: 'CC-AGENT · 跨会话验收通过并完成处置',
        body: `「${sourceTask.title}」已通过验收并执行 ${disposalAction}。`,
        url: `/?task=${encodeURIComponent(sourceTask.id)}`,
        urgent: false,
      })
      .catch(() => {});

    return {
      ok: true,
      contractId: contract.id,
      sourceTaskId: sourceTask.id,
      reviewerTaskId: contract.reviewerTaskId,
      verdict: 'approved',
      status: 'disposed',
      roundNo,
      disposal: disposalDetail,
    };
  }

  private async escalateAcceptanceToHuman(
    contract: TaskHandoffContractRow,
    sourceTask: TaskRow,
    reviewerTask: TaskRow | null,
    summary: string,
    findings: AcceptanceFindingItem[],
    actor: string,
    reviewerSessionId?: string | null,
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const now = new Date();
    const roundNo = Math.max(1, contract.currentRound);
    const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const latestSes = await this.deps.sessionService.getLatestSession(sourceTask.id);

    await db.transaction(async tx => {
      await tx.insert(approvals).values({
        id: approvalId,
        taskId: sourceTask.id,
        sessionId: reviewerSessionId ?? latestSes?.id ?? `mcp_${sourceTask.id}`,
        hostId: sourceTask.hostId,
        harness: sourceTask.harness,
        rpcRequestId: `mcp_escalate_${approvalId}`,
        category: 'ask_human',
        title: `跨会话验收升级人工裁决 (Round ${roundNo}/${contract.maxRounds})`,
        commandText: summary.slice(0, 4000),
        rawInputJson: {
          source: 'mcp.acceptance_escalated',
          contractId: contract.id,
          sourceTaskId: sourceTask.id,
          reviewerTaskId: contract.reviewerTaskId,
          roundNo,
          maxRounds: contract.maxRounds,
          findings,
        },
        status: 'pending',
      });

      const [claimed] = await tx
        .update(taskHandoffContracts)
        .set({
          status: 'escalated',
          verdictSummary: summary,
          findingsJson: findings,
          pendingApprovalId: approvalId,
          updatedAt: now,
        })
        .where(and(eq(taskHandoffContracts.id, contract.id), eq(taskHandoffContracts.status, 'in_review'),
          eq(taskHandoffContracts.currentRound, roundNo), isNull(taskHandoffContracts.pendingApprovalId))).returning();
      if (!claimed) throw new Error('Acceptance escalation already decided or pending');

      await tx
        .update(tasks)
        .set({ status: 'waiting_approval', updatedAt: now })
        .where(eq(tasks.id, sourceTask.id));
    });

    await recordAudit(db, {
      actor,
      action: 'task.acceptance.escalated',
      targetType: 'task',
      targetId: sourceTask.id,
      detail: {
        contractId: contract.id,
        reviewerTaskId: contract.reviewerTaskId,
        roundNo,
        maxRounds: contract.maxRounds,
        approvalId,
      },
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('approval.updated', {
        approvalId,
        taskId: sourceTask.id,
        status: 'pending',
        category: 'ask_human',
      }),
    );
    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: sourceTask.id,
        status: 'waiting_approval',
        handoffContractId: contract.id,
        handoffStatus: 'escalated',
      }),
    );

    await this.deps.pushService
      .notifyOwner({
        title: `CC-AGENT · 跨会话验收需人工裁决 (${roundNo}/${contract.maxRounds} 轮)`,
        body: `「${sourceTask.title}」在${reviewerTask ? `「${reviewerTask.title}」` : '独立验收'}中触发升级：${summary.slice(0, 100)}`,
        url: `/?task=${encodeURIComponent(sourceTask.id)}&approval=${encodeURIComponent(approvalId)}`,
        urgent: true,
      })
      .catch(() => {});

    return {
      ok: true,
      contractId: contract.id,
      sourceTaskId: sourceTask.id,
      reviewerTaskId: contract.reviewerTaskId,
      verdict: 'escalate',
      status: 'escalated',
      escalatedToHuman: true,
      roundNo,
      maxRounds: contract.maxRounds,
      approvalId,
    };
  }

  private async handleAcceptanceDisposalApproval(info: {
    approval: typeof approvals.$inferSelect;
    decision: 'allow_once' | 'deny' | 'deny_with_note';
    note?: string;
    actor: string;
  }): Promise<boolean> {
    if (info.approval.category !== 'acceptance_disposal') {
      return false;
    }
    const { db } = this.deps;
    const raw =
      info.approval.rawInputJson && typeof info.approval.rawInputJson === 'object'
        ? (info.approval.rawInputJson as Record<string, unknown>)
        : {};
    const contractId = typeof raw.contractId === 'string' ? raw.contractId : '';
    if (!contractId) return true;

    const [contract] = await db
      .select()
      .from(taskHandoffContracts)
      .where(eq(taskHandoffContracts.id, contractId))
      .limit(1);
    if (!contract) return true;

    if (
      contract.status !== 'approved' ||
      contract.pendingApprovalId !== info.approval.id || contract.sourceTaskId !== info.approval.taskId
    ) {
      if (info.decision === 'allow_once') {
        const staleNote = `契约当前状态为 ${contract.status}，无法执行处置`;
        await db
          .update(approvals)
          .set({ status: 'denied', decisionNote: staleNote, resolvedAt: new Date() })
          .where(eq(approvals.id, info.approval.id))
          .catch(() => {});
        this.deps.hub.broadcastToClients(
          createWSFrame('approval.updated', {
            approvalId: info.approval.id,
            taskId: info.approval.taskId,
            status: 'denied',
            decision: 'deny',
            note: staleNote,
          }),
        );
        throw new Error(
          `Handoff contract ${contract.id} is not awaiting disposal approval (status=${contract.status})`,
        );
      }
      return true;
    }

    const [[sourceTask], [reviewerTask]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, contract.sourceTaskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.id, contract.reviewerTaskId)).limit(1),
    ]);
    if (!sourceTask) return true;

    if (info.decision !== 'allow_once') {
      await db
        .update(taskHandoffContracts)
        .set({
          status: 'cancelled',
          pendingApprovalId: null,
          disposalResultJson: { deniedByHuman: true, note: info.note ?? null },
          updatedAt: new Date(),
        })
        .where(eq(taskHandoffContracts.id, contract.id));
      await db
        .update(tasks)
        .set({ status: 'review', updatedAt: new Date() })
        .where(and(eq(tasks.id, sourceTask.id), eq(tasks.status, 'waiting_approval')));
      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: sourceTask.id,
          status: 'review',
          handoffContractId: contract.id,
          handoffStatus: 'cancelled',
        }),
      );
      return true;
    }

    const rawAction = typeof raw.disposalAction === 'string' ? raw.disposalAction : 'merge_push_deploy';
    const disposalAction: Exclude<HandoffDisposalPolicy, 'require_human_approval'> =
      rawAction === 'create_pr' ||
      rawAction === 'merge_and_push' ||
      rawAction === 'merge' ||
      rawAction === 'commit' ||
      rawAction === 'report_only'
        ? rawAction
        : 'merge_push_deploy';

    try {
      await this.executeAcceptanceDisposal({
        contract,
        sourceTask,
        reviewerTask: reviewerTask ?? null,
        disposalAction,
        commitMessage:
          typeof raw.commitMessage === 'string' && raw.commitMessage.trim()
            ? raw.commitMessage
            : `feat(cc-agent): ${sourceTask.title.slice(0, 72)}`,
        prTitle: typeof raw.prTitle === 'string' ? raw.prTitle : undefined,
        prBody: typeof raw.prBody === 'string' ? raw.prBody : undefined,
        deployCommand:
          typeof raw.deployCommand === 'string' ? raw.deployCommand : contract.deployCommand,
        verdictSummary:
          typeof raw.verdictSummary === 'string'
            ? raw.verdictSummary
            : contract.verdictSummary || '人工确认验收通过并执行处置',
        findings: Array.isArray(contract.findingsJson)
          ? (contract.findingsJson as AcceptanceFindingItem[])
          : [],
        actor: info.actor,
      });
    } catch (err) {
      // Transient host disconnect / merge conflict must NOT consume the pending approval!
      await db
        .update(approvals)
        .set({
          status: 'pending',
          decisionNote: null,
          resolvedAt: null,
        })
        .where(eq(approvals.id, info.approval.id))
        .catch(() => {});
      this.deps.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId: info.approval.id,
          taskId: info.approval.taskId,
          status: 'pending',
          category: info.approval.category,
        }),
      );
      throw err;
    }
    return true;
  }

  /**
   * Closes the human-gate loop for stateless MCP `ask_human` & `mcp_escalate_` approvals:
   * wakes/steers/queues the owner's decision onto the target task, rolls back to `pending`
   * on transient host failure, and cancels or re-arms escalated `task_handoff_contracts`.
   */
  private async handleAskHumanApproval(info: {
    approval: typeof approvals.$inferSelect;
    decision: 'allow_once' | 'deny' | 'deny_with_note';
    note?: string;
    actor: string;
    ip?: string;
    userAgent?: string;
  }): Promise<boolean> {
    if (info.approval.category !== 'ask_human' || !info.approval.rpcRequestId.startsWith('mcp_')) {
      return false;
    }
    const { db } = this.deps;
    const [targetTask] = await db.select().from(tasks).where(eq(tasks.id, info.approval.taskId)).limit(1);
    if (!targetTask) return true;

    const raw =
      info.approval.rawInputJson && typeof info.approval.rawInputJson === 'object'
        ? (info.approval.rawInputJson as Record<string, unknown>)
        : {};
    const contractId =
      raw.source === 'mcp.acceptance_escalated' && typeof raw.contractId === 'string'
        ? raw.contractId.trim()
        : '';
    const trimmedNote = info.note?.trim() ?? '';

    const remainingPending = await db
      .select({ id: approvals.id, category: approvals.category })
      .from(approvals)
      .where(and(eq(approvals.taskId, targetTask.id), eq(approvals.status, 'pending')));
    const hasOtherBlockingApproval = remainingPending.some(
      (a) => a.id !== info.approval.id && a.category !== 'optimization_review',
    );
    const [contract] = contractId
      ? await db.select().from(taskHandoffContracts).where(eq(taskHandoffContracts.id, contractId)).limit(1)
      : [];

    if (contractId && (!contract || contract.sourceTaskId !== info.approval.taskId ||
        contract.status !== 'escalated' || contract.pendingApprovalId !== info.approval.id)) {
      throw new Error('Acceptance escalation is no longer pending');
    }
    if (contractId && info.decision === 'deny' && !trimmedNote) {
      const now = new Date();
      if (contract && (contract.status === 'escalated' || contract.pendingApprovalId === info.approval.id)) {
        await db
          .update(taskHandoffContracts)
          .set({ status: 'cancelled', pendingApprovalId: null, disposalResultJson: { deniedByHuman: true, note: null }, updatedAt: now })
          .where(eq(taskHandoffContracts.id, contract.id));
      }
      if (!hasOtherBlockingApproval) {
        await db
          .update(tasks)
          .set({ status: 'review', updatedAt: now })
          .where(and(eq(tasks.id, targetTask.id), eq(tasks.status, 'waiting_approval')));
        this.deps.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: targetTask.id,
            status: 'review',
            ...(contract ? { handoffContractId: contract.id, handoffStatus: 'cancelled' } : {}),
          }),
        );
      }
      return true;
    }

    const questionOrSummary =
      (typeof raw.question === 'string' && raw.question.trim() ? raw.question.trim() : info.approval.commandText?.trim()) ||
      '人工确认请求';
    const decisionPrompt = contractId
      ? [
          `[人工裁决回执 · 跨会话验收升级${contract ? ` contractId=${contract.id}` : ''}]`,
          info.decision === 'allow_once'
            ? `用户已批准继续推进${trimmedNote ? `，补充说明：${trimmedNote}` : ''}。`
            : `用户给出返工与纠偏指示：${trimmedNote}`,
          `此前验收升级摘要：\n${questionOrSummary}`,
          '请严格结合上述人工裁决完成修复收敛与自测验证。',
        ].join('\n')
      : [
          '[人工确认回执 · ask_human]',
          `你此前发起的人工确认请求：「${questionOrSummary}」`,
          info.decision === 'allow_once'
            ? `用户裁决：已确认同意（允许继续）${trimmedNote ? `\n用户补充说明：${trimmedNote}` : ''}\n请继续执行后续任务步骤。`
            : info.decision === 'deny_with_note'
              ? `用户裁决：已拒绝，并附带指示：${trimmedNote}\n请严格遵循上述用户指示调整方案并继续。`
              : '用户裁决：已拒绝该操作。\n严禁执行被拒绝的操作，请按拒绝结论调整方案或总结当前状态等待下一步指令。',
        ].join('\n');

    const latestPrimary = await this.deps.sessionService.getLatestSession(targetTask.id);
    const hasActivePrimaryTurn = Boolean(
      latestPrimary && latestPrimary.endedAt == null && (latestPrimary.status === 'running' || latestPrimary.status === 'starting'),
    );
    const rollbackPendingApproval = async () => {
      await db
        .update(approvals)
        .set({ status: 'pending', decisionNote: null, resolvedAt: null })
        .where(eq(approvals.id, info.approval.id))
        .catch(() => {});
      await db
        .update(tasks)
        .set({ status: 'waiting_approval', updatedAt: new Date() })
        .where(and(eq(tasks.id, targetTask.id), inArray(tasks.status, ['review', 'running', 'waiting_approval', 'failed'])))
        .catch(() => {});
      this.deps.hub.broadcastToClients(
        createWSFrame('approval.updated', { approvalId: info.approval.id, taskId: info.approval.taskId, status: 'pending', category: info.approval.category }),
      );
      this.deps.hub.broadcastToClients(createWSFrame('task.updated', { taskId: targetTask.id, status: 'waiting_approval' }));
    };

    if (hasOtherBlockingApproval) {
      await this.deps.sessionService.enqueueMessage(targetTask.id, decisionPrompt, undefined, undefined, { forceQueued: true, systemEvent: true });
    } else if (hasActivePrimaryTurn && latestPrimary) {
      await db.update(tasks).set({ status: 'running', updatedAt: new Date() }).where(and(eq(tasks.id, targetTask.id), eq(tasks.status, 'waiting_approval')));
      this.deps.hub.broadcastToClients(createWSFrame('task.updated', { taskId: targetTask.id, status: 'running' }));
      const steered = await this.deps.sessionService
        .trySteerSystemEventInPlace(targetTask, latestPrimary.id, decisionPrompt, {
          excludeApprovalId: info.approval.id,
        })
        .catch(() => false);
      if (steered) {
        void this.deps.sessionService
          .flushSteerableSystemQueueItems(targetTask.id, latestPrimary.id, {
            excludeApprovalId: info.approval.id,
          })
          .catch(() => {});
      } else {
        await this.deps.sessionService.enqueueMessage(targetTask.id, decisionPrompt, undefined, undefined, { forceQueued: true, systemEvent: true });
      }
    } else {
      if (!this.deps.hub.isHostOnline(targetTask.hostId)) {
        await rollbackPendingApproval();
        throw new Error('宿主机当前离线，请确认 cc-host 在线后重试提交人工确认');
      }
      try {
        await this.deps.sessionService.sendMessage(
          targetTask,
          decisionPrompt,
          undefined,
          info.actor,
          info.ip,
          info.userAgent,
          undefined,
          undefined,
          undefined,
          { fromApprovalDecision: true, excludeApprovalId: info.approval.id },
        );
      } catch (err) {
        await rollbackPendingApproval();
        throw err;
      }
    }

    if (contract && (contract.status === 'escalated' && contract.pendingApprovalId === info.approval.id)) {
      const rearmed = contract.status === 'escalated';
      await db
        .update(taskHandoffContracts)
        .set({
          ...(rearmed ? { status: 'armed', maxRounds: Math.max(contract.maxRounds, contract.currentRound + 1) } : {}),
          pendingApprovalId: null,
          updatedAt: new Date(),
        })
        .where(eq(taskHandoffContracts.id, contract.id));
      if (rearmed) {
        this.deps.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: targetTask.id, handoffContractId: contract.id, handoffStatus: 'armed' }),
        );
      }
    }
    return true;
  }

  async getTaskHandoffOverview(taskId: string): Promise<{
    asSource: Array<Record<string, unknown>>;
    asReviewer: Array<Record<string, unknown>>;
    messages: Array<Record<string, unknown>>;
  }> {
    const { db } = this.deps;
    const [asSource, asReviewer, inbox, outbox] = await Promise.all([
      db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.sourceTaskId, taskId))
        .orderBy(desc(taskHandoffContracts.updatedAt))
        .limit(10),
      db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.reviewerTaskId, taskId))
        .orderBy(desc(taskHandoffContracts.updatedAt))
        .limit(10),
      db
        .select()
        .from(sessionMessages)
        .where(eq(sessionMessages.toTaskId, taskId))
        .orderBy(desc(sessionMessages.createdAt))
        .limit(20),
      db
        .select()
        .from(sessionMessages)
        .where(eq(sessionMessages.fromTaskId, taskId))
        .orderBy(desc(sessionMessages.createdAt))
        .limit(20),
    ]);

    const peerIds = new Set<string>();
    for (const c of asSource) peerIds.add(c.reviewerTaskId);
    for (const c of asReviewer) peerIds.add(c.sourceTaskId);
    for (const m of inbox) if (m.fromTaskId) peerIds.add(m.fromTaskId);
    for (const m of outbox) peerIds.add(m.toTaskId);

    const peerRows =
      peerIds.size > 0
        ? await db
            .select({
              id: tasks.id,
              title: tasks.title,
              harness: tasks.harness,
              model: tasks.model,
              status: tasks.status,
            })
            .from(tasks)
            .where(inArray(tasks.id, Array.from(peerIds)))
        : [];
    const peerMap = new Map(peerRows.map((r) => [r.id, r]));

    const enrichContract = (c: TaskHandoffContractRow) => {
      const src = peerMap.get(c.sourceTaskId);
      const rev = peerMap.get(c.reviewerTaskId);
      return {
        ...this.formatContractSummary(c),
        sourceTitle: src?.title ?? null,
        reviewerTitle: rev?.title ?? null,
        reviewerHarness: rev?.harness ?? null,
        reviewerModel: rev?.model ?? null,
        reviewerStatus: rev?.status ?? null,
      };
    };

    const mergedMsgs = [...inbox, ...outbox]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .filter((m, idx, arr) => arr.findIndex((x) => x.id === m.id) === idx)
      .slice(0, 25)
      .map((m: SessionMessageRow) => ({
        id: m.id,
        direction: m.toTaskId === taskId ? 'inbound' : 'outbound',
        fromTaskId: m.fromTaskId,
        fromTitle: m.fromTaskId ? (peerMap.get(m.fromTaskId)?.title ?? null) : null,
        toTaskId: m.toTaskId,
        toTitle: peerMap.get(m.toTaskId)?.title ?? null,
        contractId: m.contractId,
        correlationId: m.correlationId,
        roundNo: m.roundNo,
        kind: m.kind,
        body: m.body,
        deliveryStatus: m.deliveryStatus,
        createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
        deliveredAt:
          m.deliveredAt instanceof Date ? m.deliveredAt.toISOString() : (m.deliveredAt ?? null),
      }));

    return {
      asSource: asSource.map(enrichContract),
      asReviewer: asReviewer.map(enrichContract),
      messages: mergedMsgs,
    };
  }

  async cancelHandoffContract(
    taskId: string,
    contractId: string,
    actor: string,
  ): Promise<{ ok: true; contractId: string; status: 'cancelled' }> {
    const { db } = this.deps;
    const [contract] = await db
      .select()
      .from(taskHandoffContracts)
      .where(eq(taskHandoffContracts.id, contractId))
      .limit(1);
    if (!contract || (contract.sourceTaskId !== taskId && contract.reviewerTaskId !== taskId)) {
      throw new Error('Handoff contract not found for task');
    }
    if (contract.status === 'disposed') {
      throw new Error('Cannot cancel an already disposed handoff contract');
    }
    const now = new Date();
    await db
      .update(taskHandoffContracts)
      .set({ status: 'cancelled', pendingApprovalId: null, updatedAt: now })
      .where(eq(taskHandoffContracts.id, contractId));

    if (contract.pendingApprovalId) {
      const cancelNote = '验收契约已取消';
      const cancelledApprovals = await db
        .update(approvals)
        .set({ status: 'denied', decisionNote: cancelNote, resolvedAt: now })
        .where(and(eq(approvals.id, contract.pendingApprovalId), eq(approvals.status, 'pending')))
        .returning({ id: approvals.id });
      if (cancelledApprovals.length > 0) {
        this.deps.hub.broadcastToClients(
          createWSFrame('approval.updated', {
            approvalId: contract.pendingApprovalId,
            taskId: contract.sourceTaskId,
            status: 'denied',
            decision: 'deny',
            note: cancelNote,
          }),
        );
        const remaining = await db
          .select({ id: approvals.id })
          .from(approvals)
          .where(and(eq(approvals.taskId, contract.sourceTaskId), eq(approvals.status, 'pending')))
          .limit(1);
        if (remaining.length === 0) {
          const restored = await db
            .update(tasks)
            .set({ status: 'review', updatedAt: now })
            .where(and(eq(tasks.id, contract.sourceTaskId), eq(tasks.status, 'waiting_approval')))
            .returning({ id: tasks.id });
          if (restored.length > 0) {
            this.deps.hub.broadcastToClients(
              createWSFrame('task.updated', {
                taskId: contract.sourceTaskId,
                status: 'review',
                handoffContractId: contractId,
                handoffStatus: 'cancelled',
              }),
            );
          }
        }
      }
    }

    await recordAudit(db, {
      actor,
      action: 'task.handoff_contract.cancelled',
      targetType: 'task',
      targetId: taskId,
      detail: { contractId },
    });
    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: contract.sourceTaskId,
        handoffContractId: contractId,
        handoffStatus: 'cancelled',
      }),
    );
    return { ok: true, contractId, status: 'cancelled' };
  }
}
