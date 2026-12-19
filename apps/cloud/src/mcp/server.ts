import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  HARNESS_KINDS,
  type AttachmentPayload,
  type HarnessKind,
  type McpToolCallCommand,
  type McpToolResultPayload,
  type PermissionLevel,
  type WorktreeMode,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { AutomationMode, AutomationScheduler } from '../automations/routes.js';
import type { ImageCapabilityService } from '../capabilities/image.js';
import { evaluateSwitchPreflight } from '../context/preflight.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
  executorSwitches,
  externalSessions,
  hostEvents,
  hosts,
  modelChannels,
  projects,
  quotaStates,
  sessions,
  supervisorNotes,
  taskPlans,
  tasks,
  threadQueueItems,
  type HarnessThreadAnchor,
  type TaskPlanRow,
  type TaskRow,
} from '../db/schema.js';
import type { ExternalSessionService } from '../external/routes.js';
import { redactSecrets } from '../external/transcript.js';
import type { HostHub } from '../hosts/hub.js';
import type { PushService } from '../push/service.js';
import { lookupHarnessAnchor, type SessionService } from '../sessions/service.js';
import { coalesceTaskEventsForWire, sortAndFilterTaskEvents } from '../sessions/wireProjection.js';
import type { TaskService } from '../tasks/service.js';
import {
  resolveLiveHarnessModel,
  STANDARD_ROLES,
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
  status?: 'pending' | 'dispatched' | 'completed' | 'failed';
}

export interface McpCallContext {
  hostId?: string;
  taskId?: string;
  sessionId?: string;
  actor?: string;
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

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'list_agents',
    description: '列出当前宿主机可用 CLI 执行器、实时额度状态及团队模板角色映射。',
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
    description: '在指定项目下创建一个新的隔离 worktree 任务。',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'title'],
      properties: {
        projectId: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        harness: { type: 'string' },
        model: { type: 'string' },
        role: { type: 'string' },
        teamTemplateId: { type: 'string' },
      },
    },
  },
  {
    name: 'dispatch',
    description:
      '按角色非阻塞派发子任务至隔离 worktree 或指定目录，若主控已跨引擎切换则自动沿用主控当前引擎（如 Antigravity）与已桥接的 MCP/Skill，立即返回 subtaskId。',
    inputSchema: {
      type: 'object',
      required: ['role', 'title', 'goal'],
      properties: {
        parentTaskId: { type: 'string' },
        role: { type: 'string', enum: [...STANDARD_ROLES] },
        title: { type: 'string' },
        goal: { type: 'string' },
        harness: { type: 'string', enum: [...HARNESS_KINDS] },
        channelId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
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
          enum: ['wake_task', 'watchdog_task', 'task'],
          description: 'wake_task（默认）：到点唤醒已有会话；watchdog_task：防停守护已有会话；task：到点新建独立任务。',
        },
        targetTaskId: {
          type: 'string',
          description: '目标会话 ID（wake_task/watchdog_task 默认取当前会话 taskId）。',
        },
        projectId: { type: 'string', description: 'mode=task 时的目标项目 ID。' },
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
        targetTaskId: { type: 'string', description: '按目标会话 ID 删除对应模式的定时器。' },
        mode: { type: 'string', enum: ['wake_task', 'watchdog_task', 'task'] },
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
  externalService?: ExternalSessionService;
  automationScheduler?: AutomationScheduler;
}

export class McpOrchestrationService {
  private readonly deps: McpOrchestrationDeps;
  private supervisorHandler: SupervisorToolHandler | null = null;
  private readonly settledSubtaskKeys = new Set<string>();
  private readonly parentWakeChains = new Map<string, Promise<unknown>>();

  constructor(deps: McpOrchestrationDeps) {
    this.deps = deps;
    this.deps.hub.setMcpCallHandler((hostId, cmd) => this.handleHostMcpCall(hostId, cmd));
    this.deps.sessionService.onTaskTurnSettled((info) => this.handleSubtaskTurnSettled(info));
  }

  setSupervisorHandler(handler: SupervisorToolHandler): void {
    this.supervisorHandler = handler;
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
          },
        };
      }

      if (method === 'notifications/initialized' || method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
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
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(out) }],
            structuredContent: out,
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

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: McpCallContext = {},
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const effectiveTaskId = (typeof args.taskId === 'string' && args.taskId) || ctx.taskId || undefined;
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
              clis: h.clisJson,
            })),
        };
      }

      case 'list_agents': {
        const hostId = (typeof args.hostId === 'string' && args.hostId) || ctx.hostId;
        const tplId = typeof args.teamTemplateId === 'string' ? args.teamTemplateId : undefined;
        const [quotas, tpl, channels] = await Promise.all([
          hostId
            ? db.select().from(quotaStates).where(eq(quotaStates.hostId, hostId))
            : db.select().from(quotaStates),
          this.deps.teamService.getTemplate(tplId),
          db.select().from(modelChannels),
        ]);
        return {
          harnesses: HARNESS_KINDS.filter((h) => h !== 'pty'),
          customChannels: channels
            .filter((ch) => ch.enabled)
            .map((ch) => ({
              id: ch.id,
              name: ch.name,
              carrierHarness: ch.carrierHarness,
              wireProtocol: ch.wireProtocol,
              models: Array.isArray(ch.modelsJson) ? ch.modelsJson : [],
            })),
          teamTemplate: tpl
            ? { id: tpl.id, name: tpl.name, roles: tpl.rolesJson }
            : null,
          quotas: quotas.map((q) => ({
            hostId: q.hostId,
            harness: q.harness,
            modelKey: q.modelKey,
            usedPercent: q.usedPercent,
            status: q.status,
            resetAt: q.resetAt instanceof Date ? q.resetAt.toISOString() : q.resetAt,
          })),
        };
      }

      case 'submit_plan': {
        if (!effectiveTaskId) throw new Error('submit_plan requires taskId');
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        if (rawSteps.length === 0) throw new Error('submit_plan requires at least one step');
        const requireApproval = args.requireApproval !== false;
        return this.submitPlan(effectiveTaskId, rawSteps as Partial<PlanStepItem>[], requireApproval, actor);
      }

      case 'create_task': {
        const projectId = typeof args.projectId === 'string' ? args.projectId : '';
        const title = typeof args.title === 'string' ? args.title : '';
        if (!projectId || !title) throw new Error('create_task requires projectId and title');
        let harnessArg = typeof args.harness === 'string' ? (args.harness as HarnessKind) : undefined;
        let modelArg = typeof args.model === 'string' ? args.model : undefined;
        let effortArg: string | undefined;
        let channelIdArg: string | null | undefined;
        let permissionLevelArg: PermissionLevel | undefined;
        if (effectiveTaskId) {
          const [parent] = await db.select().from(tasks).where(eq(tasks.id, effectiveTaskId)).limit(1);
          if (parent) {
            if (parent.permissionLevel === 'full_auto') {
              permissionLevelArg = 'full_auto';
            }
            const sw = await this.isParentCrossHarnessSwitched(parent);
            if ((!harnessArg && sw.switched) || harnessArg === parent.harness) {
              harnessArg = parent.harness as HarnessKind;
              channelIdArg = parent.channelId ?? null;
              if (!modelArg) modelArg = parent.model;
              effortArg = parent.effort;
            }
          }
        }
        const created = await this.deps.taskService.createTask({
          projectId,
          title,
          description: typeof args.description === 'string' ? args.description : '',
          harness: harnessArg,
          channelId: channelIdArg,
          model: modelArg,
          effort: effortArg,
          permissionLevel: permissionLevelArg,
          role: typeof args.role === 'string' ? args.role : undefined,
          teamTemplateId: typeof args.teamTemplateId === 'string' ? args.teamTemplateId : undefined,
          actor,
        });
        return {
          taskId: created.id,
          status: created.status,
          harness: created.harness,
          model: created.model,
          branchName: created.branchName,
        };
      }

      case 'dispatch': {
        const parentTaskId =
          (typeof args.parentTaskId === 'string' && args.parentTaskId) || effectiveTaskId;
        if (!parentTaskId) throw new Error('dispatch requires parentTaskId');
        const role = (typeof args.role === 'string' ? args.role : 'implementer') as StandardRole;
        const title = typeof args.title === 'string' ? args.title : `${role} subtask`;
        const goal = typeof args.goal === 'string' ? args.goal : title;
        const rawMode = typeof args.worktreeMode === 'string' ? args.worktreeMode.trim() : '';
        const worktreeMode: WorktreeMode | undefined =
          rawMode === 'main_dir' || rawMode === 'worktree' ? rawMode : undefined;
        return this.dispatchSubtask({
          parentTaskId,
          role,
          title,
          goal,
          harness: typeof args.harness === 'string' ? (args.harness as HarnessKind) : undefined,
          channelId: typeof args.channelId === 'string' ? args.channelId : undefined,
          model: typeof args.model === 'string' ? args.model : undefined,
          effort: typeof args.effort === 'string' ? args.effort : undefined,
          worktreeMode,
          cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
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
        if (!extRow) {
          throw new Error(
            `External session not found (${externalSessionIdArg || externalIdArg}); call list_external_sessions to inspect available sessions`,
          );
        }
        if (resolvedHostId && extRow.hostId !== resolvedHostId) {
          throw new Error('External session belongs to a different host');
        }
        if (parentTask) {
          const parentRef = (parentTask.sourceRefJson ?? {}) as Record<string, unknown>;
          if (
            parentTask.originExternalId === extRow.externalId ||
            (typeof parentRef.externalId === 'string' && parentRef.externalId === extRow.externalId)
          ) {
            throw new Error('Cannot takeover the current parent session itself');
          }
        }

        const targetHarness = (
          (typeof args.harness === 'string' && args.harness.trim()) ||
          parentTask?.harness ||
          'antigravity'
        ) as HarnessKind;
        const sameAsParent = Boolean(parentTask && parentTask.harness === targetHarness);
        const targetChannelId =
          args.channelId !== undefined
            ? String(args.channelId ?? '').trim() || null
            : sameAsParent
              ? (parentTask?.channelId ?? null)
              : null;
        const targetModel =
          typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : sameAsParent
              ? parentTask?.model
              : undefined;
        const targetEffort =
          typeof args.effort === 'string' && args.effort.trim()
            ? args.effort.trim()
            : sameAsParent
              ? parentTask?.effort
              : undefined;
        const role = (
          typeof args.role === 'string' && STANDARD_ROLES.includes(args.role as StandardRole)
            ? args.role
            : 'implementer'
        ) as StandardRole;
        const cwdOverride = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : null;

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
          cwd: cwdOverride ?? extRow.cwd ?? null,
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

        let desiredHarness = (
          typeof args.harness === 'string' && args.harness.trim() ? args.harness.trim() : ''
        ) as HarnessKind | '';
        if (!desiredHarness && sameHost && args.autoAlignHarness !== false && parentTask) {
          const sw = await this.isParentCrossHarnessSwitched(parentTask);
          if (sw.switched && targetTask.harness !== parentTask.harness) {
            desiredHarness = parentTask.harness as HarnessKind;
          }
        }
        const effectiveHarness = (desiredHarness || targetTask.harness) as HarnessKind;
        const alignWithParent = Boolean(sameHost && parentTask && parentTask.harness === effectiveHarness);
        const desiredModel =
          typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : alignWithParent
              ? parentTask?.model
              : undefined;
        const desiredEffort =
          typeof args.effort === 'string' && args.effort.trim()
            ? args.effort.trim()
            : alignWithParent
              ? parentTask?.effort
              : undefined;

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

        if (effectiveHarness !== effectiveTarget.harness) {
          const switched = await this.deps.sessionService.switchExecutor(effectiveTarget, this.deps.taskService, {
            targetHarness: effectiveHarness,
            targetChannelId: alignWithParent ? (parentTask?.channelId ?? null) : null,
            targetModel: desiredModel,
            targetEffort: desiredEffort,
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
            .set({ model: nextModel, effort: nextEffort, updatedAt: new Date() })
            .where(eq(tasks.id, effectiveTarget.id));
          await this.deps.sessionService.applyLiveSettings(effectiveTarget, {
            model: desiredModel,
            effort: desiredEffort,
          });
          effectiveTarget = { ...effectiveTarget, model: nextModel, effort: nextEffort };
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
        const targetId = typeof args.taskId === 'string' ? args.taskId : effectiveTaskId;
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
        const targetId = typeof args.taskId === 'string' ? args.taskId : effectiveTaskId;
        if (!targetId) throw new Error('get_diff requires taskId');
        const diff = await this.deps.taskService.getTaskDiff(targetId);
        return { taskId: targetId, ...diff };
      }

      case 'get_artifact': {
        const targetId = typeof args.taskId === 'string' ? args.taskId : effectiveTaskId;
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
          rawMode === 'watchdog_task' || rawMode === 'task' || rawMode === 'workflow'
            ? rawMode
            : 'wake_task';
        const targetTaskId =
          (typeof args.targetTaskId === 'string' && args.targetTaskId.trim()) ||
          effectiveTaskId ||
          null;
        const created = await this.deps.automationScheduler.createSchedule({
          mode,
          targetTaskId: mode === 'task' ? null : targetTaskId,
          projectId: typeof args.projectId === 'string' ? args.projectId.trim() : undefined,
          name: typeof args.name === 'string' ? args.name.trim() : undefined,
          cronExpr: typeof args.cronExpr === 'string' ? args.cronExpr.trim() : undefined,
          delaySeconds: typeof args.delaySeconds === 'number' ? args.delaySeconds : undefined,
          runAt: typeof args.runAt === 'string' ? args.runAt.trim() : undefined,
          maxRuns: typeof args.maxRuns === 'number' ? args.maxRuns : undefined,
          timezone: typeof args.timezone === 'string' ? args.timezone.trim() : 'Asia/Shanghai',
          prompt: typeof args.prompt === 'string' ? args.prompt : '',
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
        return {
          items: listed.items.map((a) => ({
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
          recentRuns: listed.recentRuns.slice(0, 20).map((r) => ({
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
          rawMode === 'wake_task' || rawMode === 'watchdog_task' || rawMode === 'task' || rawMode === 'workflow'
            ? rawMode
            : undefined;
        return this.deps.automationScheduler.deleteSchedule({
          scheduleId,
          targetTaskId,
          mode,
          actor,
        });
      }

      default:
        throw new Error(`Unknown MCP tool: ${toolName}`);
    }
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

  private async resolveChildExecutor(
    parent: TaskRow,
    role: StandardRole,
    explicit: {
      harness?: HarnessKind;
      channelId?: string | null;
      model?: string;
      effort?: string;
    },
  ): Promise<{
    harness: HarnessKind;
    channelId: string | null;
    model: string;
    effort: string;
    permissionLevel: PermissionLevel;
    originHarness: string | null;
  }> {
    const roleResolved = await this.deps.teamService.resolveRoleExecutor(
      parent.hostId,
      parent.teamTemplateId,
      role,
    );
    const sw = await this.isParentCrossHarnessSwitched(parent);
    const inheritedFullAuto = parent.permissionLevel === 'full_auto' && role !== 'supervisor';
    if ((!explicit.harness && sw.switched) || explicit.harness === parent.harness) {
      const inheritedHarness = parent.harness as HarnessKind;
      const inheritedChannelId =
        explicit.channelId !== undefined ? (explicit.channelId?.trim() || null) : (parent.channelId ?? null);
      const reqModel = explicit.model?.trim() || parent.model;
      const reqEffort = explicit.effort?.trim() || parent.effort || 'high';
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
      const perm: PermissionLevel = inheritedFullAuto
        ? 'full_auto'
        : role === 'reviewer' || role === 'supervisor'
          ? 'read_only'
          : (roleResolved.permissionLevel ?? (parent.permissionLevel as PermissionLevel) ?? 'auto_in_worktree');
      return {
        harness: inheritedHarness,
        channelId: inheritedChannelId,
        model: live.model,
        effort: live.effort,
        permissionLevel: perm,
        originHarness: sw.originHarness,
      };
    }

    return {
      harness: explicit.harness ?? roleResolved.harness,
      channelId:
        explicit.channelId !== undefined ? (explicit.channelId?.trim() || null) : roleResolved.channelId,
      model: explicit.model ?? roleResolved.model,
      effort: explicit.effort ?? roleResolved.effort,
      permissionLevel: inheritedFullAuto ? 'full_auto' : roleResolved.permissionLevel,
      originHarness: sw.originHarness,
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
  ): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) throw new Error('Task not found');

    const normalized: PlanStepItem[] = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const s = rawSteps[i] ?? {};
      const role = (STANDARD_ROLES.includes(s.role as StandardRole)
        ? s.role
        : 'implementer') as StandardRole;
      const resolved = await this.resolveChildExecutor(task, role, {
        harness: s.harness as HarnessKind | undefined,
        channelId: s.channelId,
        model: s.model,
        effort: s.effort,
      });
      normalized.push({
        stepNo: typeof s.stepNo === 'number' && s.stepNo > 0 ? Math.floor(s.stepNo) : i + 1,
        title: (s.title || `步骤 ${i + 1}`).trim(),
        role,
        goal: (s.goal || s.title || '').trim(),
        harness: resolved.harness,
        channelId: resolved.channelId,
        model: resolved.model,
        effort: resolved.effort,
        dependsOn: Array.isArray(s.dependsOn)
          ? s.dependsOn.map((d) => Number(d)).filter((n) => Number.isFinite(n) && n > 0)
          : [],
        designArtifactId: s.designArtifactId,
        subtaskId: null,
        status: 'pending',
      });
    }

    const planId = `pln_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();
    const initialStatus = requireApproval ? 'pending_review' : 'approved';

    const [existing] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1);
    if (existing) {
      await db
        .update(taskPlans)
        .set({
          status: initialStatus,
          stepsJson: normalized,
          feedbackNote: null,
          updatedAt: now,
        })
        .where(eq(taskPlans.id, existing.id));
    } else {
      await db.insert(taskPlans).values({
        id: planId,
        taskId,
        status: initialStatus,
        stepsJson: normalized,
        createdAt: now,
        updatedAt: now,
      });
    }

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
      await db
        .update(tasks)
        .set({ status: 'plan_review', updatedAt: now })
        .where(eq(tasks.id, taskId));
      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId, status: 'plan_review', planStatus: 'pending_review' }),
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
        planId: existing?.id ?? planId,
        taskId,
        status: 'pending_review',
        steps: normalized,
      };
    }

    const approvedRes = await this.approvePlan(taskId, actor);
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
    actor: string,
  ): Promise<{ plan: TaskPlanRow; steps: PlanStepItem[] }> {
    const { db } = this.deps;
    const [existing] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, taskId)).limit(1);
    if (!existing) throw new Error('Plan not found for task');

    const normalized: PlanStepItem[] = steps.map((s, idx) => ({
      stepNo: typeof s.stepNo === 'number' && s.stepNo > 0 ? Math.floor(s.stepNo) : idx + 1,
      title: (s.title || `步骤 ${idx + 1}`).trim(),
      role: (STANDARD_ROLES.includes(s.role as StandardRole) ? s.role : 'implementer') as StandardRole,
      goal: (s.goal || '').trim(),
      harness: s.harness,
      channelId: s.channelId ?? null,
      model: s.model,
      effort: s.effort,
      dependsOn: Array.isArray(s.dependsOn)
        ? s.dependsOn.map((d) => Number(d)).filter((n) => Number.isFinite(n) && n > 0)
        : [],
      designArtifactId: s.designArtifactId,
      subtaskId: s.subtaskId ?? null,
      status: s.status ?? 'pending',
    }));

    await db
      .update(taskPlans)
      .set({ stepsJson: normalized, updatedAt: new Date() })
      .where(eq(taskPlans.id, existing.id));

    await recordAudit(db, {
      actor,
      action: 'plan.updated',
      targetType: 'task',
      targetId: taskId,
      detail: { stepsCount: normalized.length },
    });

    const [fresh] = await db.select().from(taskPlans).where(eq(taskPlans.id, existing.id)).limit(1);
    return { plan: fresh, steps: normalized };
  }

  async approvePlan(
    taskId: string,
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

    const steps = [...((plan.stepsJson ?? []) as PlanStepItem[])];
    const now = new Date();
    await db
      .update(taskPlans)
      .set({ status: 'approved', updatedAt: now })
      .where(eq(taskPlans.id, plan.id));
    await db
      .update(tasks)
      .set({ status: 'running', updatedAt: now })
      .where(eq(tasks.id, taskId));

    const dispatchedSubtaskIds: string[] = [];
    for (const step of steps) {
      if ((step.status ?? 'pending') === 'pending' && step.dependsOn.length === 0) {
        const res = await this.dispatchSubtask({
          parentTaskId: taskId,
          role: step.role,
          title: step.title,
          goal: step.goal,
          harness: step.harness,
          channelId: step.channelId ?? undefined,
          model: step.model,
          effort: step.effort,
          designArtifactId: step.designArtifactId,
          stepNo: step.stepNo,
          actor,
        });
        step.subtaskId = String(res.subtaskId);
        step.status = 'dispatched';
        dispatchedSubtaskIds.push(step.subtaskId);
      }
    }

    await db
      .update(taskPlans)
      .set({ stepsJson: steps, updatedAt: new Date() })
      .where(eq(taskPlans.id, plan.id));

    await recordAudit(db, {
      actor,
      action: 'plan.approved',
      targetType: 'task',
      targetId: taskId,
      detail: { dispatchedSubtaskIds },
      ip,
      userAgent,
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        status: 'running',
        planStatus: 'approved',
        dispatchedSubtaskIds,
      }),
    );

    // Statelessly wake parent orchestrator (D39) if it already has an orchestrator session
    await this.wakeParentOrchestrator(
      task,
      `[PLAN_APPROVED] 用户已确认计划。已自动并行派发无前置依赖子任务：${dispatchedSubtaskIds.join(', ') || '无'}。后续子任务完成时系统将自动通过 resume 唤醒你。`,
      actor,
    ).catch(() => {});

    return {
      ok: true,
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

    const now = new Date();
    await db
      .update(taskPlans)
      .set({ status: 'rejected', feedbackNote, updatedAt: now })
      .where(eq(taskPlans.id, plan.id));
    await db
      .update(tasks)
      .set({ status: 'running', updatedAt: now })
      .where(eq(tasks.id, taskId));

    await recordAudit(db, {
      actor,
      action: 'plan.rejected',
      targetType: 'task',
      targetId: taskId,
      detail: { feedbackNote },
      ip,
      userAgent,
    });

    this.deps.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, status: 'running', planStatus: 'rejected' }),
    );

    await this.wakeParentOrchestrator(
      task,
      `[PLAN_REJECTED] 用户退回了执行计划并提出修改意见：\n${feedbackNote}\n请修订计划后再次调用 submit_plan。`,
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
    stepNo?: number;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const [parent] = await db.select().from(tasks).where(eq(tasks.id, opts.parentTaskId)).limit(1);
    if (!parent) throw new Error(`Parent task ${opts.parentTaskId} not found`);
    const [proj] = await db.select().from(projects).where(eq(projects.id, parent.projectId)).limit(1);
    if (!proj) throw new Error('Project not found');

    const resolved = await this.resolveChildExecutor(parent, opts.role, {
      harness: opts.harness,
      channelId: opts.channelId,
      model: opts.model,
      effort: opts.effort,
    });
    const chosenHarness = resolved.harness;
    const chosenChannelId = resolved.channelId;
    const chosenModel = resolved.model;
    const chosenEffort = resolved.effort;
    const chosenPerm = resolved.permissionLevel;
    const customCwd = opts.cwd?.trim() || '';
    const effectiveMode: WorktreeMode = customCwd ? 'main_dir' : (opts.worktreeMode ?? 'worktree');

    // Create child task without auto-starting default session so we can attach multimodal design images if needed
    let child = await this.deps.taskService.createTask({
      projectId: parent.projectId,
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
      teamTemplateId: parent.teamTemplateId,
      autoStart: false,
      actor: opts.actor,
    });

    if (customCwd && child.worktreePath !== customCwd) {
      await db
        .update(tasks)
        .set({ worktreePath: customCwd, updatedAt: new Date() })
        .where(eq(tasks.id, child.id));
      child = { ...child, worktreePath: customCwd };
    }

    let attachments: AttachmentPayload[] | undefined;
    let attachedImagePath: string | null = null;

    if (opts.role === 'implementer' || opts.designArtifactId) {
      const parentArts = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, parent.id), eq(artifacts.kind, 'image')))
        .orderBy(desc(artifacts.createdAt));

      const chosenArt = opts.designArtifactId
        ? parentArts.find((a) => a.id === opts.designArtifactId)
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

    let sessionId: string | null = null;
    if (child.worktreePath && child.status !== 'queued') {
      const inheritedBridge = await this.resolveInheritedBridgeCapabilities(
        parent,
        chosenHarness,
        chosenChannelId,
        child.worktreePath,
        resolved.originHarness,
      );
      const workspaceHint =
        effectiveMode === 'main_dir' ? `当前目录（${child.worktreePath}）` : '当前隔离 worktree';
      const prompt = attachedImagePath
        ? `[ROLE:${opts.role.toUpperCase()}] 请参照附带的设计稿图片（${attachedImagePath}）在${workspaceHint}中完成以下子任务：\n\n${opts.goal}`
        : `[ROLE:${opts.role.toUpperCase()}] 请在${workspaceHint}中完成以下子任务：\n\n${opts.goal}`;

      const ses = await this.deps.sessionService.startSessionForTask(child, proj, {
        harness: chosenHarness,
        channelId: chosenChannelId,
        role: opts.role,
        model: chosenModel,
        effort: chosenEffort,
        permissionLevel: chosenPerm,
        initialPrompt: prompt,
        attachments,
        bridgeMcpNames: inheritedBridge.bridgeMcpNames,
        bridgeSkillSlugs: inheritedBridge.bridgeSkillSlugs,
      });
      sessionId = ses.id;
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
    const isPrimary = (s: { role: string | null }) => s.role !== 'supervisor' && s.role !== 'cross_reviewer';
    const orchSession =
      parentSessions.find((s) => isPrimary(s) && s.harness === parentTask.harness) ??
      parentSessions.find((s) => s.role === 'orchestrator') ??
      parentSessions.find((s) => isPrimary(s));

    if (
      actor === 'subtask-wakeup' &&
      orchSession &&
      (orchSession.status === 'running' || orchSession.status === 'starting')
    ) {
      const [liveEv] = await db
        .select({ id: hostEvents.id })
        .from(hostEvents)
        .where(and(eq(hostEvents.sessionId, orchSession.id), gt(hostEvents.seq, 0)))
        .limit(1);
      if (liveEv) {
        const existingQueued = await db
          .select()
          .from(threadQueueItems)
          .where(
            and(
              eq(threadQueueItems.taskId, parentTask.id),
              inArray(threadQueueItems.status, ['queued', 'paused']),
            ),
          )
          .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));
        const existingSubtaskItem = existingQueued.find((it) =>
          it.prompt.startsWith('[SUBTASK_EVENT]'),
        );
        if (existingSubtaskItem) {
          const mergedPrompt = `${existingSubtaskItem.prompt}\n\n---\n\n${eventMessage}`;
          await this.deps.sessionService.updateQueueItem(parentTask.id, existingSubtaskItem.id, {
            prompt: mergedPrompt,
            status: 'queued',
          });
        } else {
          await this.deps.sessionService.enqueueMessage(
            parentTask.id,
            eventMessage,
            undefined,
            undefined,
            { forceQueued: true },
          );
        }
        await recordAudit(db, {
          actor,
          action: 'orchestrator.wakeup_queued',
          targetType: 'task',
          targetId: parentTask.id,
          detail: {
            sessionId: orchSession.id,
            coalesced: Boolean(existingSubtaskItem),
            reason: eventMessage.slice(0, 160),
          },
        });
        return { sessionId: orchSession.id };
      }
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

  private async handleSubtaskTurnSettled(info: {
    hostId: string;
    taskId: string;
    sessionId?: string;
    sessionRole?: string | null;
    status: 'idle' | 'failed';
  }): Promise<void> {
    if (info.sessionRole === 'supervisor') return;
    const dedupKey = `${info.taskId}:${info.sessionId ?? 'none'}:${info.status}`;
    if (this.settledSubtaskKeys.has(dedupKey)) return;
    this.settledSubtaskKeys.add(dedupKey);

    const { db } = this.deps;
    const [child] = await db.select().from(tasks).where(eq(tasks.id, info.taskId)).limit(1);
    if (!child || !child.parentTaskId) return;

    const [parent] = await db.select().from(tasks).where(eq(tasks.id, child.parentTaskId)).limit(1);
    if (!parent) return;

    // 1. Update parent plan step & auto-dispatch newly unblocked dependent steps
    const [plan] = await db.select().from(taskPlans).where(eq(taskPlans.taskId, parent.id)).limit(1);
    const newlyDispatched: string[] = [];
    if (plan && plan.status === 'approved') {
      const steps = [...((plan.stepsJson ?? []) as PlanStepItem[])];
      let touched = false;
      for (const st of steps) {
        if (st.subtaskId === child.id) {
          st.status = info.status === 'failed' ? 'failed' : 'completed';
          touched = true;
        }
      }

      if (info.status !== 'failed') {
        const completedNos = new Set(steps.filter((s) => s.status === 'completed').map((s) => s.stepNo));
        for (const st of steps) {
          if (
            (st.status ?? 'pending') === 'pending' &&
            st.dependsOn.length > 0 &&
            st.dependsOn.every((dep) => completedNos.has(dep))
          ) {
            const disp = await this.dispatchSubtask({
              parentTaskId: parent.id,
              role: st.role,
              title: st.title,
              goal: st.goal,
              harness: st.harness,
              channelId: st.channelId ?? undefined,
              model: st.model,
              effort: st.effort,
              designArtifactId: st.designArtifactId,
              stepNo: st.stepNo,
              actor: 'plan-dag-scheduler',
            }).catch(() => null);
            if (disp && typeof disp.subtaskId === 'string') {
              st.subtaskId = disp.subtaskId;
              st.status = 'dispatched';
              newlyDispatched.push(disp.subtaskId);
              touched = true;
            }
          }
        }
      }

      if (touched) {
        await db
          .update(taskPlans)
          .set({ stepsJson: steps, updatedAt: new Date() })
          .where(eq(taskPlans.id, plan.id));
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
    await this.wakeParentOrchestrator(parent, msg, 'subtask-wakeup').catch(() => {});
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
}
