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
import type { ApprovalService } from '../approvals/routes.js';
import { recordAudit } from '../audit/service.js';
import type { AutomationMode, AutomationScheduler } from '../automations/routes.js';
import type { ImageCapabilityService } from '../capabilities/image.js';
import { evaluateSwitchPreflight, normalizeWorkspacePathForCompare } from '../context/preflight.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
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
  type CrossSessionMessageMeta,
  type HarnessThreadAnchor,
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
        targetTaskId: { type: 'string', description: '按目标会话 ID 筛选并删除对应模式的定时器。' },
        mode: { type: 'string', enum: ['wake_task', 'watchdog_task', 'task'] },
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
}

export class McpOrchestrationService {
  private readonly deps: McpOrchestrationDeps;
  private supervisorHandler: SupervisorToolHandler | null = null;
  private goalEngine: GoalEngine | null = null;
  private readonly settledSubtaskKeys = new Set<string>();
  private readonly settledHandoffKeys = new Set<string>();
  private readonly parentWakeChains = new Map<string, Promise<unknown>>();

  constructor(deps: McpOrchestrationDeps) {
    this.deps = deps;
    this.deps.hub.setMcpCallHandler((hostId, cmd) => this.handleHostMcpCall(hostId, cmd));
    this.deps.sessionService.onTaskTurnSettled((info) => this.handleSubtaskTurnSettled(info));
    this.deps.sessionService.onTaskTurnSettled((info) => this.handleHandoffContractTurnSettled(info));
    if (this.deps.approvalService) {
      this.deps.approvalService.onCustomApprovalDecided((info) =>
        this.handleAcceptanceDisposalApproval(info),
      );
    }
  }

  setSupervisorHandler(handler: SupervisorToolHandler): void {
    this.supervisorHandler = handler;
  }

  setGoalEngine(engine: GoalEngine): void {
    this.goalEngine = engine;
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

        const explicitChannelId =
          args.channelId !== undefined
            ? typeof args.channelId === 'string' && args.channelId.trim()
              ? args.channelId.trim()
              : null
            : undefined;

        if (effectiveHarness !== effectiveTarget.harness) {
          const switched = await this.deps.sessionService.switchExecutor(effectiveTarget, this.deps.taskService, {
            targetHarness: effectiveHarness,
            targetChannelId:
              explicitChannelId !== undefined
                ? explicitChannelId
                : alignWithParent
                  ? (parentTask?.channelId ?? null)
                  : null,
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

        const channelChanged =
          explicitChannelId !== undefined && explicitChannelId !== (effectiveTarget.channelId ?? null);
        if (
          (desiredModel && desiredModel !== effectiveTarget.model) ||
          (desiredEffort && desiredEffort !== effectiveTarget.effort) ||
          channelChanged
        ) {
          const nextModel = desiredModel || effectiveTarget.model;
          const nextEffort = desiredEffort || effectiveTarget.effort;
          const nextChannelId =
            explicitChannelId !== undefined ? explicitChannelId : effectiveTarget.channelId;
          await db
            .update(tasks)
            .set({
              channelId: nextChannelId,
              model: nextModel,
              effort: nextEffort,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, effectiveTarget.id));
          if (
            (desiredModel && desiredModel !== effectiveTarget.model) ||
            (desiredEffort && desiredEffort !== effectiveTarget.effort)
          ) {
            await this.deps.sessionService.applyLiveSettings(effectiveTarget, {
              model: desiredModel,
              effort: desiredEffort,
            });
          }
          effectiveTarget = {
            ...effectiveTarget,
            channelId: nextChannelId,
            model: nextModel,
            effort: nextEffort,
          };
        }

        if (await this.deps.sessionService.isTaskActivelyBusy(effectiveTarget.id)) {
          const queued = await this.deps.sessionService.enqueueMessage(
            effectiveTarget.id,
            prompt,
            undefined,
            undefined,
            { forceQueued: true },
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
        const disposalPolicy: HandoffDisposalPolicy = (
          HANDOFF_DISPOSAL_POLICIES as readonly string[]
        ).includes(rawPolicy)
          ? (rawPolicy as HandoffDisposalPolicy)
          : DEFAULT_HANDOFF_DISPOSAL_POLICY;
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
          reviewerModel:
            typeof args.reviewerModel === 'string' && args.reviewerModel.trim()
              ? args.reviewerModel.trim()
              : undefined,
          summary: typeof args.summary === 'string' ? args.summary.trim() : undefined,
          criteria: typeof args.criteria === 'string' ? args.criteria.trim() : undefined,
          disposalPolicy,
          deployCommand:
            typeof args.deployCommand === 'string' && args.deployCommand.trim()
              ? args.deployCommand.trim()
              : undefined,
          maxRounds:
            typeof args.maxRounds === 'number' && Number.isFinite(args.maxRounds)
              ? Math.max(1, Math.min(20, Math.floor(args.maxRounds)))
              : DEFAULT_HANDOFF_MAX_ROUNDS,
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
            .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 }))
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
            diff: {
              totalAdditions: diffRes.totalAdditions,
              totalDeletions: diffRes.totalDeletions,
              files: Array.isArray(diffRes.files) ? diffRes.files.slice(0, 40) : [],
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

  private async resolvePeerTargetTask(
    targetIdOrExtId: string,
    callerHostId?: string,
    actor = 'mcp-peer',
  ): Promise<TaskRow> {
    const { db } = this.deps;
    const cleaned = targetIdOrExtId.trim();
    const [directTask] = await db.select().from(tasks).where(eq(tasks.id, cleaned)).limit(1);
    if (directTask) return directTask;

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
    if (!extRow) {
      throw new Error(
        `Target session "${cleaned}" not found; call list_tasks (or list_external_sessions) to inspect available sessions`,
      );
    }

    const sum = (extRow.summaryJson ?? {}) as Record<string, unknown>;
    if (typeof sum.takenOverTaskId === 'string' && sum.takenOverTaskId.trim()) {
      const [alreadyTaken] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, sum.takenOverTaskId.trim()))
        .limit(1);
      if (alreadyTaken) return alreadyTaken;
    }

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

  private async resolveOrCreateReviewerTask(
    sourceTask: TaskRow,
    reviewerTaskIdArg: string | undefined,
    opts: {
      reviewerHarness?: HarnessKind;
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

    // Auto-create an independent cross-family reviewer session (User Policy #3: Allowed)
    const picked = await this.pickCrossFamilyReviewerExecutor(
      sourceTask,
      opts.reviewerHarness,
      opts.reviewerModel,
    );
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
      permissionLevel: sourceTask.permissionLevel === 'full_auto' ? 'full_auto' : 'auto_in_worktree',
      role: 'reviewer',
      autoStart: false,
      source: 'auto_reviewer',
      sourceRefJson: {
        autoReviewerForTaskId: sourceTask.id,
        sourceHarness: sourceTask.harness,
      },
      actor: opts.actor,
    });
    return { reviewerTask: created, autoCreated: true };
  }

  async sendPeerSessionMessage(opts: {
    fromTaskId: string | null;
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
    actor: string;
  }): Promise<Record<string, unknown>> {
    const { db } = this.deps;
    const fromTask = opts.fromTaskId
      ? (await db.select().from(tasks).where(eq(tasks.id, opts.fromTaskId)).limit(1))[0] ?? null
      : null;
    const targetTask = await this.resolvePeerTargetTask(
      opts.targetTaskOrExtId,
      fromTask?.hostId,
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
    const shouldQueue = opts.deliveryMode === 'queue' || !hostOnline || targetBusy;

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
      deliveryStatus: 'queued',
    });

    if (shouldQueue) {
      const queued = await this.deps.sessionService.enqueueMessage(
        targetTask.id,
        composedBody,
        undefined,
        undefined,
        { forceQueued: true, crossSession: crossMeta },
      );
      await db
        .update(sessionMessages)
        .set({ queueItemId: queued.item.id })
        .where(eq(sessionMessages.id, messageId));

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
          queueItemId: queued.item.id,
          reason: !hostOnline ? 'host_offline' : targetBusy ? 'target_busy' : 'explicit_queue',
        },
      });

      this.deps.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: targetTask.id,
          crossSessionQueued: true,
          messageId,
        }),
      );

      return {
        ok: true,
        messageId,
        correlationId,
        fromTaskId: fromTask?.id ?? null,
        targetTaskId: targetTask.id,
        targetTitle: targetTask.title,
        targetHarness: targetTask.harness,
        delivery: 'queued',
        queueItemId: queued.item.id,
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
    );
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
    });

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
      deployCommand: c.deployCommand ?? null,
      reworkPolicy: c.reworkPolicy,
      maxRounds: c.maxRounds,
      currentRound: c.currentRound,
      autoCreatedReviewer: c.autoCreatedReviewer,
      status: c.status,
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
    sourceSessionId?: string | null;
    reviewerTaskId?: string;
    reviewerHarness?: HarnessKind;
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
          inArray(taskHandoffContracts.status, ['armed', 'in_review', 'changes_requested']),
        ),
      )
      .orderBy(desc(taskHandoffContracts.updatedAt));

    let existing: TaskHandoffContractRow | undefined = existingContracts[0];
    let reviewerTask: TaskRow;
    let autoCreated = false;

    if (
      existing &&
      (!opts.reviewerTaskId ||
        opts.reviewerTaskId === 'auto' ||
        opts.reviewerTaskId === existing.reviewerTaskId)
    ) {
      const [rev] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, existing.reviewerTaskId))
        .limit(1);
      if (rev) {
        reviewerTask = rev;
        autoCreated = existing.autoCreatedReviewer;
      } else {
        const resolved = await this.resolveOrCreateReviewerTask(sourceTask, opts.reviewerTaskId, {
          reviewerHarness: opts.reviewerHarness,
          reviewerModel: opts.reviewerModel,
          actor: opts.actor,
        });
        reviewerTask = resolved.reviewerTask;
        autoCreated = resolved.autoCreated;
        existing = undefined;
      }
    } else {
      // Cancel older uncompleted contracts if switching to a new reviewer
      for (const old of existingContracts) {
        await db
          .update(taskHandoffContracts)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(taskHandoffContracts.id, old.id));
      }
      const resolved = await this.resolveOrCreateReviewerTask(sourceTask, opts.reviewerTaskId, {
        reviewerHarness: opts.reviewerHarness,
        reviewerModel: opts.reviewerModel,
        actor: opts.actor,
      });
      reviewerTask = resolved.reviewerTask;
      autoCreated = resolved.autoCreated;
      existing = undefined;
    }

    const now = new Date();
    const disposalPolicy = opts.disposalPolicy ?? existing?.disposalPolicy ?? DEFAULT_HANDOFF_DISPOSAL_POLICY;
    const maxRounds = opts.maxRounds ?? existing?.maxRounds ?? DEFAULT_HANDOFF_MAX_ROUNDS;
    const triggerMode = opts.triggerMode ?? 'immediate';
    const criteria = opts.criteria !== undefined ? opts.criteria : (existing?.criteria ?? '');
    const deployCommand =
      opts.deployCommand !== undefined ? opts.deployCommand : (existing?.deployCommand ?? null);

    let contract: TaskHandoffContractRow;
    if (existing) {
      await db
        .update(taskHandoffContracts)
        .set({
          reviewerTaskId: reviewerTask.id,
          triggerMode,
          criteria,
          disposalPolicy,
          deployCommand,
          maxRounds,
          ...(opts.summary ? { lastSummary: opts.summary } : {}),
          ...(triggerMode === 'on_turn_settle' ? { status: 'armed' } : {}),
          updatedAt: now,
        })
        .where(eq(taskHandoffContracts.id, existing.id));
      const [refreshed] = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.id, existing.id))
        .limit(1);
      contract = refreshed!;
    } else {
      const contractId = `hc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const correlationId = `corr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await db.insert(taskHandoffContracts).values({
        id: contractId,
        projectId: sourceTask.projectId,
        hostId: sourceTask.hostId,
        sourceTaskId: sourceTask.id,
        reviewerTaskId: reviewerTask.id,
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
      const [inserted] = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.id, contractId))
        .limit(1);
      contract = inserted!;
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
        reviewerTaskId: reviewerTask.id,
        reviewerHarness: reviewerTask.harness,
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
        reviewerTaskId: reviewerTask.id,
      }),
    );

    if (triggerMode === 'on_turn_settle') {
      return {
        ok: true,
        contract: this.formatContractSummary(contract),
        reviewerTask: {
          taskId: reviewerTask.id,
          title: reviewerTask.title,
          harness: reviewerTask.harness,
          model: reviewerTask.model,
          autoCreated,
        },
        delivery: 'armed_on_turn_settle',
      };
    }

    const dispatched = await this.dispatchAcceptanceRound(
      contract,
      sourceTask,
      reviewerTask,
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
    const now = new Date();

    const [diff, latestReply, ledgerFile] = await Promise.all([
      this.deps.taskService
        .getDiff(sourceTask)
        .catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
      this.getLatestAssistantOutput(sourceTask.id, sourceTask.harness, 3500).catch(() => null),
      sourceTask.worktreePath
        ? this.deps.contextService
            .readTaskArtifact(sourceTask, 'ledger.md', false)
            .catch(() => ({ exists: false, content: '' }))
        : Promise.resolve({ exists: false, content: '' }),
    ]);

    const summaryText =
      explicitSummary?.trim() ||
      contract.lastSummary?.trim() ||
      latestReply ||
      '源会话已完成本轮开发，请基于最新 Git Diff 与代码进行独立验收。';

    const changedFiles = Array.isArray(diff.files)
      ? (diff.files as Array<{ path?: string; additions?: number; deletions?: number }>)
      : [];
    const fileLines =
      changedFiles.length > 0
        ? changedFiles
            .slice(0, 30)
            .map((f) => `- \`${f.path ?? 'unknown'}\` (+${f.additions ?? 0} / -${f.deletions ?? 0})`)
            .join('\n')
        : '- （当前未检测到未提交文件变更，请结合分支最近提交记录与源码核查）';

    await db
      .update(taskHandoffContracts)
      .set({
        status: 'in_review',
        currentRound: nextRound,
        lastSummary: summaryText,
        updatedAt: now,
      })
      .where(eq(taskHandoffContracts.id, contract.id));

    const promptLines = [
      `[ACCEPTANCE_REQUEST contractId=${contract.id} sourceTaskId=${sourceTask.id} round=${nextRound}/${contract.maxRounds}]`,
      `你正在作为独立验收官对会话「${sourceTask.title}」(\`${sourceTask.id}\`) 进行第 **${nextRound}/${contract.maxRounds}** 轮验收与处置。`,
      '',
      '## 被验收任务元数据',
      `- **源会话 ID**: \`${sourceTask.id}\` (${sourceTask.harness}/${sourceTask.model})`,
      `- **原始任务目标**: ${sourceTask.description?.trim() || sourceTask.title}`,
      `- **工作目录 / 分支**: \`${sourceTask.worktreePath ?? '—'}\` (分支 \`${sourceTask.branchName ?? sourceTask.baseBranch}\` → 基准 \`${sourceTask.baseBranch}\`)`,
      `- **通过后自动处置策略**: \`${contract.disposalPolicy}\`${contract.deployCommand ? ` (部署命令: \`${contract.deployCommand}\`)` : ''}`,
      contract.criteria?.trim() ? `- **专项验收标准**: ${contract.criteria.trim()}` : '',
      '',
      '## 实施方交接说明 / 最新总结',
      summaryText,
      '',
      `## 当前变更文件摘要 (+${diff.totalAdditions} / -${diff.totalDeletions})`,
      fileLines,
      ledgerFile.exists && ledgerFile.content.trim()
        ? `\n## 任务进度账本摘录 (.agents/task/ledger.md)\n${redactSecrets(ledgerFile.content).slice(0, 3500)}`
        : '',
      '',
      '## 你的验收与处置操作规程（必须调用 MCP 完成闭环）',
      `1. **审查代码**：调用 \`cc_agent\` MCP 工具 \`read_task_context(taskId="${sourceTask.id}", filePaths=[...])\` 或 \`get_diff(taskId="${sourceTask.id}")\` 检视真实代码变更（如启用延迟工具加载可先通过 \`ToolSearch\` 搜索 \`cc_agent\` 或 \`submit_acceptance_verdict\`）。`,
      `2. **实跑验证**：调用 \`run_acceptance_check(taskId="${sourceTask.id}", command="...")\` 在源任务 worktree 中执行单测 / 类型检查 / 构建，用真实命令输出说话。`,
      `3. **提交裁决与自动处置**（严禁仅输出文字不调工具）：`,
      `   - **验收通过**：调用 \`submit_acceptance_verdict(sourceTaskId="${sourceTask.id}", contractId="${contract.id}", verdict="approved", summary="...", commitMessage="...")\`，系统将自动执行 \`${contract.disposalPolicy}\`（提交、合并、推送部署或建 PR）。`,
      `   - **发现缺陷需返工**：调用 \`submit_acceptance_verdict(sourceTaskId="${sourceTask.id}", contractId="${contract.id}", verdict="changes_requested", summary="...", findings=[{file, line, severity, detail}])\`，系统将自动唤醒源会话返工并在修复后送回下一轮复验（上限 ${contract.maxRounds} 轮）。`,
    ].filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''));

    const delivery = await this.sendPeerSessionMessage({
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
      },
      actor,
    });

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
      contract: this.formatContractSummary(updatedContract ?? { ...contract, status: 'in_review', currentRound: nextRound }),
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
    if (info.sessionRole === 'supervisor' || info.sessionRole === 'cross_reviewer') return;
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
          eq(taskHandoffContracts.status, 'armed'),
          eq(taskHandoffContracts.triggerMode, 'on_turn_settle'),
        ),
      )
      .orderBy(desc(taskHandoffContracts.updatedAt))
      .limit(1);

    const contract = armedList[0];
    if (!contract) return;

    const roundSessionKey = `${exactSessionKey}:r${contract.currentRound}`;
    if (this.settledHandoffKeys.has(roundSessionKey)) return;
    this.settledHandoffKeys.add(roundSessionKey);

    // Do not hand off while sourceTask still has pending queued user turns waiting to drain
    const remainingQueue = await this.deps.sessionService.listQueue(info.taskId).catch(() => []);
    if (remainingQueue.some((q) => q.status === 'queued')) {
      this.settledHandoffKeys.delete(roundSessionKey);
      return;
    }

    const [[sourceTask], [reviewerTask]] = await Promise.all([
      db.select().from(tasks).where(eq(tasks.id, contract.sourceTaskId)).limit(1),
      db.select().from(tasks).where(eq(tasks.id, contract.reviewerTaskId)).limit(1),
    ]);
    if (!sourceTask || !reviewerTask) return;

    await this.dispatchAcceptanceRound(
      contract,
      sourceTask,
      reviewerTask,
      undefined,
      'handoff-turn-settled',
      info.sessionId ?? null,
    ).catch(() => {
      this.settledHandoffKeys.delete(roundSessionKey);
    });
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
      const candidates = await db
        .select()
        .from(taskHandoffContracts)
        .where(eq(taskHandoffContracts.sourceTaskId, opts.sourceTaskId))
        .orderBy(desc(taskHandoffContracts.updatedAt));
      contract =
        candidates.find(
          (c) =>
            (c.status === 'in_review' || c.status === 'armed') &&
            (!opts.reviewerTaskId || c.reviewerTaskId === opts.reviewerTaskId),
        ) ?? candidates[0];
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
      await db
        .update(taskHandoffContracts)
        .set({
          status: 'armed',
          triggerMode: 'on_turn_settle',
          verdictSummary: opts.summary,
          findingsJson: opts.findings,
          updatedAt: new Date(),
        })
        .where(eq(taskHandoffContracts.id, contract.id));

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
    const effectiveDisposal: HandoffDisposalPolicy =
      opts.disposalAction ??
      ((HANDOFF_DISPOSAL_POLICIES as readonly string[]).includes(contract.disposalPolicy)
        ? (contract.disposalPolicy as HandoffDisposalPolicy)
        : DEFAULT_HANDOFF_DISPOSAL_POLICY);
    const commitMessage =
      opts.commitMessage ||
      `feat(cc-agent): ${sourceTask.title.slice(0, 72)} (verified by ${contract.reviewerTaskId})`;
    const deployCommand = opts.deployCommand ?? contract.deployCommand ?? null;

    if (effectiveDisposal === 'require_human_approval') {
      const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const latestSes = await this.deps.sessionService.getLatestSession(sourceTask.id);
      await db.insert(approvals).values({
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
          disposalAction: 'merge_push_deploy',
          commitMessage,
          prTitle: opts.prTitle,
          prBody: opts.prBody,
          deployCommand,
          verdictSummary: opts.summary,
        },
        status: 'pending',
      });
      await db
        .update(taskHandoffContracts)
        .set({
          status: 'approved',
          verdictSummary: opts.summary,
          findingsJson: opts.findings,
          pendingApprovalId: approvalId,
          updatedAt: new Date(),
        })
        .where(eq(taskHandoffContracts.id, contract.id));
      await db
        .update(tasks)
        .set({ status: 'waiting_approval', updatedAt: new Date() })
        .where(eq(tasks.id, sourceTask.id));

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
    await this.deps.sessionService
      .releaseTaskSession(sourceTask, opts.actor, 'task_finished')
      .catch(() => {});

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
    await db.insert(hostEvents).values({
      id: `uev_acc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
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

    await db.insert(approvals).values({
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

    await db
      .update(taskHandoffContracts)
      .set({
        status: 'escalated',
        verdictSummary: summary,
        findingsJson: findings,
        pendingApprovalId: approvalId,
        updatedAt: now,
      })
      .where(eq(taskHandoffContracts.id, contract.id));

    await db
      .update(tasks)
      .set({ status: 'waiting_approval', updatedAt: now })
      .where(eq(tasks.id, sourceTask.id));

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
        .where(eq(tasks.id, sourceTask.id));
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
      deployCommand: typeof raw.deployCommand === 'string' ? raw.deployCommand : contract.deployCommand,
      verdictSummary:
        typeof raw.verdictSummary === 'string'
          ? raw.verdictSummary
          : contract.verdictSummary || '人工确认验收通过并执行处置',
      findings: Array.isArray(contract.findingsJson)
        ? (contract.findingsJson as AcceptanceFindingItem[])
        : [],
      actor: info.actor,
    });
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
    await db
      .update(taskHandoffContracts)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(taskHandoffContracts.id, contractId));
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
