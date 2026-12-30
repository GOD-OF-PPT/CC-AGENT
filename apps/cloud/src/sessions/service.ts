import crypto from 'node:crypto';
import {
  createWSFrame,
  type ArtifactReadCommand,
  type ArtifactWriteCommand,
  type AttachmentPayload,
  type ComposerChipPayload,
  type GitCheckpointCaptureCommand,
  type GitCheckpointDiffCommand,
  type GitCheckpointRewindCommand,
  type GitCheckpointSnapshot,
  type HarnessKind,
  type HarnessModelCatalog,
  type ModelCatalogEntry,
  type ModelsReportPayload,
  type PermissionLevel,
  type RuntimeChannelConfig,
  type SequencedEventEnvelope,
  type SessionCloseCommand,
  type SessionInterruptCommand,
  type SessionSendCommand,
  type SessionSetModelCommand,
  type SessionSetPermissionCommand,
  type SessionStartCommand,
  type SessionSteerCommand,
  type ThreadCheckpointCreatedEvent,
  type ThreadCheckpointPayload,
  type ThreadQueueItemPayload,
  type ThreadQueueUpdatedEvent,
  type WorktreeDiffCommand,
  type WorktreeFileMatch,
  type WriteHandoffCommand,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, notExists, sql } from 'drizzle-orm';
import { expirePendingCliApprovals, settleWaitingApprovalTask } from '../approvals/routes.js';
import { recordAudit } from '../audit/service.js';
import type { ModelChannelService } from '../channels/service.js';
import {
  buildTaskProgressLedger,
  type LedgerStopCause,
  isExhaustedRateLimitEventPayload,
  LEDGER_FILE_PATH,
  LEDGER_REL_PATH,
} from '../context/ledger.js';
import {
  captureHostWorkspaceSnapshot,
  clampEffortForModel,
  diffWorkspaceSnapshots,
  evaluateSwitchPreflight,
  findConflictingDirectoryTasks,
  isHarnessInternalBuiltinSkillSlug,
  normalizeWorkspacePathForCompare,
} from '../context/preflight.js';
import {
  buildDynamicPortableHandoff,
  convertImportedMessagesToHandoffEvents,
  upsertTaskLedgerArtifact,
} from '../context/service.js';
import {
  buildGoalContractWireAppendix,
  extractGoalSlashCommand,
  type TaskGoalContract,
} from '../goals/types.js';
import {
  buildAuthoritativeHandoffSkillPrompt,
  extractHandoffSkillInvocation,
} from '../skills/handoffSkill.js';
import {
  buildAuthoritativeLearnSkillPrompt,
  extractLearnSkillInvocation,
} from '../skills/learnSkill.js';
import {
  isResidentEvolutionTask,
  type LearningAndEvolutionService,
} from '../learning/service.js';
import {
  buildTeamOrchestratorInitialPrompt,
  resolveLiveHarnessModel,
  type OrchestratorWorkflowBlueprint,
  type TeamService,
} from '../teams/routes.js';
import type { AppDb } from '../db/index.js';
import { isInternalSystemUserPrompt, sliceUtf8Bytes } from './wireProjection.js';
import {
  approvals,
  artifacts,
  automationRuns,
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
  taskHandoffContracts,
  tasks,
  threadCheckpoints,
  threadQueueItems,
  type CrossSessionMessageMeta,
  type HarnessThreadAnchor,
  type PreparedHandoffRecord,
  type ProjectRow,
  type SessionRow,
  type StagedSwitchState,
  type TaskRow,
  type ThreadCheckpointRow,
  type ThreadQueueItemRow,
} from '../db/schema.js';
import { HostRpcError, type HostHub } from '../hosts/hub.js';
import { serializeCatalog } from '../models/routes.js';
import { searchHostWorkspaceFiles } from '../skills/routes.js';
import type { TaskService } from '../tasks/service.js';
import type { UsageService } from '../usage/service.js';

const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|md|log|json|csv|ts|tsx|js|py|go)$/i;
const MAX_SAVED_TEXT_ATTACHMENT_BYTES = 64 * 1024;
const SUPPORTED_CHANNEL_CARRIER_HARNESSES = new Set<HarnessKind>(['codex', 'claude', 'droid', 'dsh']);
const PLACEHOLDER_CHAT_TITLES = new Set(['自由对话', '新对话', '新会话']);

export function isSideChannelSessionRole(role?: string | null): boolean {
  return (
    role === 'supervisor' ||
    role === 'cross_reviewer' ||
    role === 'learning_distiller' ||
    role === 'project_optimizer' ||
    role === 'project_discovery_scanner' ||
    (typeof role === 'string' && role.startsWith('project_opt_'))
  );
}

export function buildHarnessAnchorKey(harness: string, channelId?: string | null): string {
  const h = harness.trim().toLowerCase();
  const ch = channelId?.trim();
  return ch ? `${h}::ch_${ch}` : `${h}::native`;
}

export function lookupHarnessAnchor(
  anchors: Record<string, HarnessThreadAnchor> | null | undefined,
  harness: string,
  channelId?: string | null,
  sourceRefJson?: unknown,
): HarnessThreadAnchor | null {
  const bareKey = harness.trim().toLowerCase();
  if (anchors && typeof anchors === 'object') {
    const compositeKey = buildHarnessAnchorKey(harness, channelId);
    if (anchors[compositeKey]) return anchors[compositeKey]!;
    // Backward-compatible fallback to legacy bare harness key ONLY for native subscriptions
    if (!channelId?.trim() && anchors[bareKey]) {
      return anchors[bareKey]!;
    }
  }
  // Pre-v0.4.14 external takeover fallback: synthesize __origin_takeover__ anchor from sourceRefJson
  if (!channelId?.trim() && sourceRefJson && typeof sourceRefJson === 'object') {
    const sr = sourceRefJson as Record<string, unknown>;
    const srcHarness = typeof sr.sourceHarness === 'string' ? sr.sourceHarness.trim().toLowerCase() : '';
    const extId = typeof sr.externalId === 'string' ? sr.externalId.trim() : '';
    if (srcHarness === bareKey && extId) {
      const cutoff =
        typeof sr.importedCutoffTimestamp === 'string' && sr.importedCutoffTimestamp.trim()
          ? sr.importedCutoffTimestamp.trim()
          : new Date(0).toISOString();
      return {
        externalThreadId: extId,
        lastSeenEventId: '__origin_takeover__',
        lastSeenTimestamp: cutoff,
        updatedAt: cutoff,
      };
    }
  }
  return null;
}

export function lookupSharedDroidAnchor(
  anchors: Record<string, HarnessThreadAnchor> | null | undefined,
  channelId: string | null | undefined,
  sourceRefJson: unknown,
  factorySubChannelIds: ReadonlySet<string>,
): HarnessThreadAnchor | null {
  let best: HarnessThreadAnchor | null = null;
  let bestTs = -1;
  const consider = (cand: HarnessThreadAnchor | null | undefined) => {
    if (!cand?.externalThreadId?.trim()) return;
    const rawTs = cand.updatedAt || cand.lastSeenTimestamp || '';
    const ts = rawTs ? Date.parse(rawTs) : 0;
    const normTs = Number.isFinite(ts) ? ts : 0;
    if (!best || normTs >= bestTs) {
      best = cand;
      bestTs = normTs;
    }
  };

  if (anchors && typeof anchors === 'object') {
    consider(anchors['droid::native']);
    consider(anchors['droid']);
    if (channelId?.trim()) {
      consider(anchors[buildHarnessAnchorKey('droid', channelId)]);
    }
    for (const cid of factorySubChannelIds) {
      consider(anchors[buildHarnessAnchorKey('droid', cid)]);
    }
  }
  if (best) return best;
  return lookupHarnessAnchor(anchors, 'droid', channelId, sourceRefJson);
}

export interface TerminalUpstreamErrorInfo {
  kind: 'location_unsupported' | 'rate_limit' | 'auth_failed' | 'upstream_error';
  summary: string;
  harnessWide: boolean;
}

/**
 * Detects standalone terminal upstream API error banners emitted as normal assistant
 * messages (e.g. Antigravity ACP emitting `⚠ FAILED_PRECONDITION (code 400): User location
 * is not supported for the API use.` followed by `turn: completed`), while ignoring normal
 * multi-paragraph assistant replies that merely discuss error codes in prose.
 */
export function detectTerminalUpstreamErrorText(rawText: string): TerminalUpstreamErrorInfo | null {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || trimmed.length > 800) return null;
  const compact = trimmed.replace(/\s+/g, ' ').slice(0, 260);
  if (
    /^(?:⚠\s*)?(?:error:\s*)?(?:FAILED_PRECONDITION\s*(?:\(code\s*400\))?\s*:?\s*)?.*user location is not supported for the api use/i.test(
      compact,
    ) ||
    /^(?:⚠\s*)?FAILED_PRECONDITION\s*\(code\s*400\)\s*:/i.test(compact)
  ) {
    return {
      kind: 'location_unsupported',
      summary: compact.replace(/^⚠\s*/, ''),
      harnessWide: true,
    };
  }
  if (
    /^(?:⚠\s*)?(?:error:\s*)?(?:429\s+rate\s+limit\s+exceeded|RESOURCE_EXHAUSTED\s*\(code\s*429\)|too\s+many\s+requests)/i.test(
      compact,
    )
  ) {
    return {
      kind: 'rate_limit',
      summary: compact.replace(/^⚠\s*/, ''),
      harnessWide: false,
    };
  }
  if (/^(?:⚠\s*)?(?:UNAUTHENTICATED|PERMISSION_DENIED)\s*\(code\s*40[13]\)\s*:/i.test(compact)) {
    return {
      kind: 'auth_failed',
      summary: compact.replace(/^⚠\s*/, ''),
      harnessWide: true,
    };
  }
  if (/^(?:⚠\s*)?(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\s*\(code\s*50[0234]\)\s*:/i.test(compact)) {
    return {
      kind: 'upstream_error',
      summary: compact.replace(/^⚠\s*/, ''),
      harnessWide: false,
    };
  }
  return null;
}

export function isCodexActiveWriterError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return /already has an active writer/i.test(raw);
}

export function classifySessionError(err: unknown): {
  status: 400 | 422 | 502 | 503;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const trimmed = raw.trim() || '宿主机执行失败';
  if (/\b(?:offline|not connected)\b|host .* disconnected|cannot reach host/i.test(trimmed)) {
    return {
      status: 503,
      message: '宿主机当前离线，请确认 cc-host 在线后重试。',
    };
  }
  const invalidModelMatch = trimmed.match(/invalid model:\s*([^\s|)]+)/i);
  if (invalidModelMatch) {
    const badModel = invalidModelMatch[1];
    return {
      status: 422,
      message: `宿主机 CLI 不支持模型 "${badModel}"（可能因宿主机 CLI 版本较旧，请在模型选择器切换模型或升级宿主机 CLI）。`,
    };
  }
  if (/available built-in models:/i.test(trimmed)) {
    return {
      status: 422,
      message: '宿主机 Droid CLI 版本较旧，不支持所选模型，请在模型选择器切换模型或升级宿主机 droid CLI。',
    };
  }
  if (/authentication required|not logged in|api[_ -]?key/i.test(trimmed)) {
    return {
      status: 422,
      message: `宿主机 CLI 未登录或缺少认证凭据：${trimmed}`,
    };
  }
  if (isCodexActiveWriterError(trimmed)) {
    return {
      status: 422,
      message: '原 Codex 会话正被桌面端或其他进程占用写入锁，自动派生续聊失败，请稍后重试。',
    };
  }
  if (
    /unknown model|unsupported model|\bacp\b|rpc error for |process exited while waiting|droid exited|binary not found/i.test(
      trimmed,
    )
  ) {
    return {
      status: 422,
      message: trimmed,
    };
  }
  return {
    status: 502,
    message: trimmed,
  };
}

export function pickFallbackDroidModelFromError(
  rejectedModel: string,
  errMsg: string,
): { fallbackModel: string; parsedModels: string[] } | null {
  if (!/invalid model|unknown model|unsupported model|available built-in models:/i.test(errMsg)) {
    return null;
  }
  const rejectedLow = rejectedModel.trim().toLowerCase();
  const listMatch = errMsg.match(/available built-in models:\s*(?:\|\s*)?([^\n)]+)/i);
  const parsedModels: string[] = [];
  if (listMatch) {
    const rawSegment = listMatch[1].split('|')[0] ?? '';
    for (const part of rawSegment.split(',')) {
      const token = part.trim();
      if (
        token &&
        /^[a-z0-9][a-z0-9._-]*$/i.test(token) &&
        !token.toLowerCase().startsWith('custom:')
      ) {
        parsedModels.push(token);
      }
    }
  }

  // `droid exec -m auto` is rejected by Droid CLI even though `auto` appears in its built-in list.
  const candidates = parsedModels.filter(
    (m) => m.toLowerCase() !== 'auto' && m.toLowerCase() !== rejectedLow,
  );
  if (candidates.length > 0) {
    const stripDateSuffix = (id: string) =>
      id.trim().toLowerCase().replace(/-(?:20\d{6}|\d{4})$/, '');
    const rejectedBase = stripDateSuffix(rejectedLow);
    let picked: string | undefined = candidates.find(
      (m) => stripDateSuffix(m) === rejectedBase,
    );
    if (!picked) {
      if (rejectedLow.includes('deepseek')) {
        picked = candidates.find((m) => m.toLowerCase().includes('deepseek'));
      } else if (rejectedLow.includes('gemini')) {
        picked = candidates.find((m) => m.toLowerCase().includes('gemini'));
      } else if (rejectedLow.includes('opus')) {
        picked = candidates.find((m) => m.toLowerCase().startsWith('claude-opus-'));
      } else if (rejectedLow.includes('sonnet')) {
        picked = candidates.find((m) => m.toLowerCase().startsWith('claude-sonnet-'));
      } else if (rejectedLow.includes('fable')) {
        picked = candidates.find((m) => m.toLowerCase().startsWith('claude-fable-'));
      } else if (rejectedLow.includes('gpt')) {
        picked = candidates.find((m) => m.toLowerCase().startsWith('gpt-'));
      }
    }
    if (!picked) {
      picked = candidates[0];
    }
    if (picked) {
      return { fallbackModel: picked, parsedModels };
    }
  }

  if (rejectedLow !== 'claude-opus-4-6') {
    return { fallbackModel: 'claude-opus-4-6', parsedModels };
  }
  return null;
}

export function formatPromptWithChips(
  prompt: string,
  chips?: ComposerChipPayload[],
  harness?: HarnessKind,
): string {
  const cleanPrompt = prompt.trim();
  if (!Array.isArray(chips) || chips.length === 0) return cleanPrompt;

  const skillTokens: string[] = [];
  const contextLines: string[] = [];
  for (const ch of chips) {
    if (!ch || !ch.label) continue;
    if (ch.kind === 'skill') {
      const rawName = (ch.value || ch.label).trim().replace(/^[/\$]+/, '');
      if (rawName) {
        skillTokens.push(harness === 'codex' ? `$${rawName}` : `/${rawName}`);
      }
    } else if (ch.kind === 'file') {
      const target = ch.value || ch.label.replace(/^@/, '');
      contextLines.push(`- 引用文件: \`${target}\``);
    } else if (ch.kind === 'folder') {
      const target = ch.value || ch.label.replace(/^@/, '');
      contextLines.push(`- 引用目录: \`${target}\``);
    } else if (ch.kind === 'thread') {
      const tid = (ch.value || '').trim();
      if (ch.snippet === 'handoff:accept') {
        const targetDesc =
          !tid || tid === 'auto'
            ? '自动新建独立交叉模型验收会话'
            : `「${ch.label}」 (taskId: \`${tid}\`)`;
        contextLines.push(
          `- 完工移交验收目标: ${targetDesc}（本轮完成后将自动移交独立验收，通过即提交合并推送部署，最多 5 轮自动返工）`,
        );
      } else {
        const idSuffix = tid && tid !== ch.label ? ` (taskId: \`${tid}\`)` : '';
        contextLines.push(
          `- 关联会话: 「${ch.label}」${idSuffix}${ch.snippet ? ` — ${ch.snippet}` : ''}` +
            (tid
              ? '（可通过 cc_agent MCP 工具 read_task_context / send_session_message / request_task_acceptance 与该会话通信或移交验收）'
              : ''),
        );
      }
    } else if (ch.kind === 'reply') {
      const body = (ch.snippet || ch.value || ch.label).trim();
      contextLines.push(`> 回复此前消息：\n> ${body.replace(/\r?\n/g, '\n> ')}`);
    } else if (ch.kind === 'review_comment') {
      const body = (ch.value || ch.snippet || '').trim();
      if (body) {
        contextLines.push(`- 代码批注 ${ch.label}:\n  ${body.replace(/\r?\n/g, '\n  ')}`);
      } else {
        contextLines.push(`- 代码批注 ${ch.label}`);
      }
    } else if (ch.kind === 'quote' || ch.kind === 'cite') {
      const body = (ch.snippet || ch.value || ch.label).trim();
      contextLines.push(`> ${body.replace(/\r?\n/g, '\n> ')}`);
    } else {
      contextLines.push(`- 上下文: ${ch.label}`);
    }
  }

  const sections: string[] = [];
  if (skillTokens.length > 0) {
    sections.push(skillTokens.join(' '));
  }
  if (contextLines.length > 0) {
    sections.push(contextLines.join('\n'));
  }
  if (cleanPrompt) {
    sections.push(cleanPrompt);
  }
  if (sections.length === 0) return cleanPrompt;
  if (skillTokens.length > 0 && contextLines.length === 0 && cleanPrompt) {
    return `${skillTokens.join(' ')}\n${cleanPrompt}`.trim();
  }
  return sections.join('\n\n').trim();
}

export function isSystemWakeupQueueRow(row: { prompt: string; metaJson?: unknown }): boolean {
  const hasSystemMeta = Boolean(
    row.metaJson &&
      typeof row.metaJson === 'object' &&
      ((row.metaJson as Record<string, unknown>).crossSession ||
        (row.metaJson as Record<string, unknown>).systemEvent === true),
  );
  return hasSystemMeta;
}

export type SteerIntent = 'native_only' | 'interrupt_and_resume';
export type QueuePromotionIntent = SteerIntent | 'send_when_idle';

export class QueueDispatchError extends Error {
  constructor(readonly code: 'dispatch_rejected' | 'delivery_unconfirmed', message: string) {
    super(message);
  }
}

function unconfirmedSteer(): QueueDispatchError {
  return new QueueDispatchError('delivery_unconfirmed', '宿主机接收状态待核对，请先查阅队列与时间线');
}

export function requiresQueuedSteer(prompt: string, chips?: ComposerChipPayload[]): boolean {
  const goal = extractGoalSlashCommand(prompt);
  return [prompt, goal.objective].some((text) =>
    extractHandoffSkillInvocation(text, chips).invoked ||
    /^[/／](?:compact|clear|fork|review|context|init)(?:\s|$)/i.test(text.trimStart()),
  );
}

function explicitRpcError(error: unknown): QueueDispatchError {
  return error instanceof HostRpcError && !error.delivered
    ? new QueueDispatchError('dispatch_rejected', '宿主机未接收请求，请检查连接后重试')
    : unconfirmedSteer();
}

const QUEUE_UNDO_WINDOW_MS = 5500;

type QueueRemovalReceipt = { id: string; expiresAt: number; remainingMs: number; count: number };
type QueueRemovalMarker = { id: string; expiresAt: number; priorStatus: 'queued' | 'paused'; clear: boolean };

type QueueItemContent = { prompt: string; chips: ComposerChipPayload[] };

function queueContentMatches(row: ThreadQueueItemRow, expected: QueueItemContent): boolean {
  const chips = (list: ComposerChipPayload[]) =>
    list.map(({ id, kind, label, value, snippet }) => [id, kind, label, value, snippet]);
  return row.prompt === expected.prompt &&
    JSON.stringify(chips(Array.isArray(row.chipsJson) ? row.chipsJson as ComposerChipPayload[] : [])) === JSON.stringify(chips(expected.chips));
}

function formatQueueRow(row: ThreadQueueItemRow, canCloseUnconfirmed = false): ThreadQueueItemPayload {
  const chips = Array.isArray(row.chipsJson) ? (row.chipsJson as ComposerChipPayload[]) : undefined;
  const atts = Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [];
  return {
    id: row.id,
    taskId: row.taskId,
    position: row.position,
    prompt: row.prompt,
    status: row.status === 'promoted' && row.metaJson.promotionPending ? 'promotion_pending' : row.status,
    ...(canCloseUnconfirmed ? { canCloseUnconfirmed: true } : {}),
    ...(chips && chips.length > 0 ? { chips } : {}),
    attachmentCount: atts.length,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

export interface TaskTurnSettledInfo {
  hostId: string;
  taskId: string;
  sessionId?: string;
  sessionRole?: string | null;
  status: 'idle' | 'failed';
  stopCause?: LedgerStopCause;
}

export type TaskTurnSettledListener = (info: TaskTurnSettledInfo) => Promise<void> | void;

export interface SessionServiceOptions {
  offlineTaskGraceMs?: number;
  acpExtendedQuietAfterMessageMs?: number;
  acpExtendedQuietDefaultMs?: number;
  acpExtendedMaxMs?: number;
  acpIdleReleaseMs?: number;
}

const LIVE_ACTIVITY_EVENT_TYPES = new Set([
  'reasoning',
  'message',
  'tool_call',
  'tool_result',
  'usage',
  'approval_request',
]);

const AUTONOMOUS_WAKEUP_EVENT_TYPES = new Set([
  'reasoning',
  'message',
  'tool_call',
  'tool_result',
  'approval_request',
]);

function isLegacyAcpPromptTimeoutMessage(text: string): boolean {
  const low = text.toLowerCase();
  return (
    low.includes('timeout waiting for session/prompt') &&
    low.includes('context deadline exceeded')
  );
}

function isAcpManagedHarness(harness: string | null | undefined): boolean {
  return harness === 'antigravity' || harness === 'droid';
}

export function isTerminalHostErrorPayload(
  eventType: string,
  payload: Record<string, unknown> | null | undefined,
): boolean {
  const p = payload ?? {};
  if (p.blocked === true) return false;
  if (p.willRetry === true || p.will_retry === true) return false;
  if (eventType === 'error') return true;
  if (eventType === 'rate_limit') {
    if (p.turnFailed === true) return true;
    const msg = typeof p.message === 'string' ? p.message : '';
    // Legacy cc-host <= 0.4.3 ACP `session/prompt` 429 errors emit only `rate_limit` without a trailing `status` frame.
    if (msg.includes('rpc error for session/prompt')) return true;
  }
  return false;
}

function isMissingResumeSessionError(errMsg: string): boolean {
  const low = errMsg.toLowerCase();
  return (
    low.includes('session not found') ||
    low.includes('unknown session') ||
    low.includes('no such session') ||
    low.includes('thread not found') ||
    low.includes('conversation not found') ||
    /session\/(?:load|resume)[^\n]*(?:not found|does not exist)/i.test(errMsg)
  );
}

export function isCodexResumeOrForkTimeoutError(errMsg: string): boolean {
  return /codex thread start\/resume:.*(?:timeout waiting for thread\/(?:fork|resume)|context deadline exceeded)/i.test(
    errMsg,
  );
}

export { isExhaustedRateLimitEventPayload };

export class SessionHandoffAbortedError extends Error {
  constructor(reason = 'SESSION_HANDOFF_ABORTED') {
    super(reason);
    this.name = 'SessionHandoffAbortedError';
  }
}

export class SessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private channelService: ModelChannelService | null = null;
  private usageService: UsageService | null = null;
  private teamService: TeamService | null = null;
  private learningService: LearningAndEvolutionService | null = null;
  private readonly turnSettledListeners: TaskTurnSettledListener[] = [];
  private beforeReattachReleasedTask: ((task: TaskRow) => Promise<void>) | null = null;
  private readonly softBudgetExceededListeners: Array<(info: { hostId: string; taskId: string; sessionId: string; channelId: string }) => Promise<void> | void> = [];
  private readonly offlineTaskGraceMs: number;
  private readonly acpExtendedQuietAfterMessageMs: number;
  private readonly acpExtendedQuietDefaultMs: number;
  private readonly acpExtendedMaxMs: number;
  private readonly acpIdleReleaseMs: number;
  private readonly offlineReconcileTimers = new Map<string, NodeJS.Timeout>();
  private readonly hostEventChains = new Map<string, Promise<void>>();
  private readonly anchorUpdateLocks = new Map<string, Promise<void>>();
  private readonly queueOpLocks = new Map<string, Promise<void>>();
  private readonly inFlightQueuePromotions = new Set<string>();
  private readonly queueRevisionByTask = new Map<string, number>();
  private readonly lastSessionActivity = new Map<
    string,
    {
      lastAt: number;
      lastEventType: string;
      pendingCallIds: Set<string>;
      idleSinceAt?: number;
      postIdleLiveEvents?: number;
    }
  >();
  private readonly midTurnIdleRecoveryHistory = new Map<string, number[]>();
  private readonly extendedAcpTurnWatchers = new Map<
    string,
    {
      hostId: string;
      taskId: string;
      sessionRole: string | null;
      startedAt: number;
      quietTimer: NodeJS.Timeout | null;
      maxTimer: NodeJS.Timeout | null;
    }
  >();
  private readonly idleAcpReleaseTimers = new Map<string, NodeJS.Timeout>();

  constructor(db: AppDb, hub: HostHub, options: SessionServiceOptions = {}) {
    this.db = db;
    this.hub = hub;
    this.offlineTaskGraceMs = options.offlineTaskGraceMs ?? 60_000;
    this.acpExtendedQuietAfterMessageMs = options.acpExtendedQuietAfterMessageMs ?? 25_000;
    this.acpExtendedQuietDefaultMs = options.acpExtendedQuietDefaultMs ?? 120_000;
    this.acpExtendedMaxMs = options.acpExtendedMaxMs ?? 30 * 60_000;
    this.acpIdleReleaseMs = options.acpIdleReleaseMs ?? 90_000;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
    this.hub.onHostOnline((hostId, meta) => {
      this.cancelOfflineHostReconcile(hostId);
      const processRestarted = Boolean(meta?.processRestarted);
      const restartBoundary = new Date();
      void (async () => {
        await this.reconcileZombieTasks(hostId, {
          hostProcessRestarted: processRestarted,
          restartBoundary,
        });
        if (!processRestarted) {
          await this.reconcileLiveHostSessions(hostId);
        }
        await this.resumeHostWakeups(hostId);
      })().catch(() => {});
    });
    this.hub.onHostOffline((hostId, meta) => {
      if (meta.reason === 'token_revoked' || meta.reason === 'token_rotated') {
        this.cancelOfflineHostReconcile(hostId);
        void this.reconcileOfflineHostTasks(hostId, meta.reason).catch(() => {});
      } else {
        this.scheduleOfflineHostReconcile(hostId, meta.reason);
      }
    });
  }

  setBeforeReattachReleasedTask(fn: (task: TaskRow) => Promise<void>): void {
    this.beforeReattachReleasedTask = fn;
  }

  stop(): void {
    for (const timer of this.offlineReconcileTimers.values()) {
      clearTimeout(timer);
    }
    this.offlineReconcileTimers.clear();
    for (const watcher of this.extendedAcpTurnWatchers.values()) {
      if (watcher.quietTimer) clearTimeout(watcher.quietTimer);
      if (watcher.maxTimer) clearTimeout(watcher.maxTimer);
    }
    this.extendedAcpTurnWatchers.clear();
    for (const timer of this.idleAcpReleaseTimers.values()) {
      clearTimeout(timer);
    }
    this.idleAcpReleaseTimers.clear();
    this.lastSessionActivity.clear();
    this.midTurnIdleRecoveryHistory.clear();
    this.queueRevisionByTask.clear();
  }

  private cancelIdleAcpReleaseTimer(sessionId: string): void {
    const timer = this.idleAcpReleaseTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.idleAcpReleaseTimers.delete(sessionId);
    }
  }

  private cancelExtendedAcpTurnWatcher(sessionId: string): void {
    const watcher = this.extendedAcpTurnWatchers.get(sessionId);
    if (watcher) {
      if (watcher.quietTimer) clearTimeout(watcher.quietTimer);
      if (watcher.maxTimer) clearTimeout(watcher.maxTimer);
      this.extendedAcpTurnWatchers.delete(sessionId);
    }
  }

  private clearSessionTimers(sessionId: string): void {
    this.cancelIdleAcpReleaseTimer(sessionId);
    this.cancelExtendedAcpTurnWatcher(sessionId);
    this.lastSessionActivity.delete(sessionId);
  }

  private armIdleAcpReleaseTimer(hostId: string, taskId: string, sessionId: string): void {
    this.cancelIdleAcpReleaseTimer(sessionId);
    if (this.acpIdleReleaseMs <= 0) return;
    const timer = setTimeout(() => {
      this.idleAcpReleaseTimers.delete(sessionId);
      void this.releaseIdleAcpSession(hostId, taskId, sessionId).catch(() => {});
    }, this.acpIdleReleaseMs);
    timer.unref?.();
    this.idleAcpReleaseTimers.set(sessionId, timer);
  }

  private async releaseIdleAcpSession(
    hostId: string,
    taskId: string,
    sessionId: string,
  ): Promise<void> {
    const [row] = await this.db
      .select({
        id: sessions.id,
        status: sessions.status,
        endedAt: sessions.endedAt,
        harness: sessions.harness,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row || row.status !== 'idle' || row.endedAt != null || !isAcpManagedHarness(row.harness)) {
      return;
    }

    const [pendingApproval] = await this.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.taskId, taskId), eq(approvals.status, 'pending')))
      .limit(1);
    if (pendingApproval) {
      return;
    }

    if (this.hub.isHostOnline(hostId) && this.hub.hasHostCapability(hostId, 'session.release_lock')) {
      await this.hub
        .requestHost(
          hostId,
          createWSFrame<SessionCloseCommand>('session.close', {
            sessionId,
            taskId,
            reason: 'idle_timeout',
          }),
          5_000,
        )
        .catch(() => {});
    }

    const now = new Date();
    const released = await this.db
      .update(sessions)
      .set({ status: 'released', endedAt: now })
      .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'idle'), isNull(sessions.endedAt)))
      .returning({ id: sessions.id });
    if (!released.length) return;
    await this.expireReleasedSessionApprovals(taskId, sessionId, now);

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        sessionId,
        sessionStatus: 'released',
        releaseReason: 'idle_timeout',
      }),
    );
  }

  private rescheduleExtendedAcpQuietTimer(sessionId: string): void {
    const watcher = this.extendedAcpTurnWatchers.get(sessionId);
    if (!watcher) return;
    if (watcher.quietTimer) {
      clearTimeout(watcher.quietTimer);
      watcher.quietTimer = null;
    }
    const act = this.lastSessionActivity.get(sessionId);
    const quietMs =
      act && act.lastEventType === 'message' && act.pendingCallIds.size === 0
        ? this.acpExtendedQuietAfterMessageMs
        : this.acpExtendedQuietDefaultMs;
    const delayMs = Math.max(10, quietMs);
    const quietTimer = setTimeout(() => {
      void this.finishExtendedAcpTurn(sessionId, 'extended_turn_completed').catch(() => {});
    }, delayMs);
    quietTimer.unref?.();
    watcher.quietTimer = quietTimer;
  }

  private armExtendedAcpTurnWatcher(
    hostId: string,
    taskId: string,
    sessionId: string,
    sessionRole: string | null,
  ): void {
    const existing = this.extendedAcpTurnWatchers.get(sessionId);
    if (existing) {
      this.rescheduleExtendedAcpQuietTimer(sessionId);
      return;
    }
    const maxTimer =
      this.acpExtendedMaxMs > 0
        ? setTimeout(() => {
            void this.finishExtendedAcpTurn(sessionId, 'extended_turn_max_duration').catch(() => {});
          }, this.acpExtendedMaxMs)
        : null;
    maxTimer?.unref?.();
    this.extendedAcpTurnWatchers.set(sessionId, {
      hostId,
      taskId,
      sessionRole,
      startedAt: Date.now(),
      quietTimer: null,
      maxTimer,
    });
    this.rescheduleExtendedAcpQuietTimer(sessionId);
  }

  private async finishExtendedAcpTurn(sessionId: string, reason: string): Promise<void> {
    const watcher = this.extendedAcpTurnWatchers.get(sessionId);
    if (!watcher) return;
    this.clearSessionTimers(sessionId);

    const [row] = await this.db
      .select({
        id: sessions.id,
        status: sessions.status,
        endedAt: sessions.endedAt,
        role: sessions.role,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (
      !row ||
      row.endedAt != null ||
      row.status === 'released' ||
      row.status === 'interrupted' ||
      row.status === 'completed' ||
      row.status === 'failed'
    ) {
      return;
    }

    const { hostId, taskId } = watcher;
    const sessionRole = row.role ?? watcher.sessionRole;

    if (this.hub.isHostOnline(hostId) && this.hub.hasHostCapability(hostId, 'session.release_lock')) {
      await this.hub
        .requestHost(
          hostId,
          createWSFrame<SessionCloseCommand>('session.close', {
            sessionId,
            taskId,
            reason,
          }),
          5_000,
        )
        .catch(() => {});
    }

    const now = new Date();
    await this.db
      .update(sessions)
      .set({ status: 'released', endedAt: now })
      .where(eq(sessions.id, sessionId));

    await expirePendingCliApprovals(
      this.db, this.hub, { taskId, sessionId }, '已失效（宿主机会话已释放）', now,
    );
    await this.recordSessionWatermark(taskId, sessionId).catch(() => {});

    if (!isSideChannelSessionRole(sessionRole)) {
      const isLatest = await this.isLatestPrimarySession(taskId, sessionId);
      if (isLatest) {
        const [currentTask] = await this.db
          .select({ status: tasks.status })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .limit(1);
        if (
          currentTask &&
          currentTask.status !== 'plan_review' &&
          currentTask.status !== 'completed' &&
          currentTask.status !== 'cancelled' &&
          !(await this.hasPendingBlockingApproval(taskId))
        ) {
          await this.db
            .update(tasks)
            .set({ status: 'review', updatedAt: now })
            .where(eq(tasks.id, taskId));
          this.hub.broadcastToClients(
            createWSFrame('task.updated', {
              taskId,
              status: 'review',
              sessionId,
              sessionStatus: 'released',
              releaseReason: reason,
            }),
          );
        }

        if (this.hub.hasHostCapability(hostId, 'git.checkpoints')) {
          const [fullTask] = await this.db
            .select()
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .limit(1);
          if (fullTask) {
            void this.captureCheckpoint(fullTask, {
              sessionId,
            }).catch(() => null);
          }
        }
        await this.unpauseSubtaskEventQueueItems(taskId).catch(() => {});
        void this.drainNextQueuedItem(taskId).catch(() => {});
      }
    }

    for (const listener of this.turnSettledListeners) {
      void Promise.resolve(
        listener({
          hostId,
          taskId,
          sessionId,
          sessionRole,
          status: 'idle',
        }),
      ).catch(() => {});
    }
  }

  private async hasRecentLiveSessionActivity(sessionId: string): Promise<boolean> {
    if (this.extendedAcpTurnWatchers.has(sessionId)) return true;
    const cutoff = Date.now() - this.acpExtendedQuietDefaultMs;
    const mem = this.lastSessionActivity.get(sessionId);
    if (mem && mem.lastAt >= cutoff) {
      return true;
    }
    const [latestEv] = await this.db
      .select({ createdAt: hostEvents.createdAt, eventType: hostEvents.eventType })
      .from(hostEvents)
      .where(
        and(
          eq(hostEvents.sessionId, sessionId),
          inArray(hostEvents.eventType, Array.from(LIVE_ACTIVITY_EVENT_TYPES)),
        ),
      )
      .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
      .limit(1);
    if (!latestEv) return false;
    const evMs =
      latestEv.createdAt instanceof Date
        ? latestEv.createdAt.getTime()
        : Date.parse(String(latestEv.createdAt));
    if (!Number.isFinite(evMs) || evMs < cutoff) return false;
    this.lastSessionActivity.set(sessionId, {
      lastAt: evMs,
      lastEventType: latestEv.eventType,
      pendingCallIds: new Set(),
    });
    return true;
  }

  private async maybeHandleLegacyAcpPromptTimeout(
    hostId: string,
    env: SequencedEventEnvelope,
    sessionRow: { role: string | null; harness: string | null; status: string } | null,
    msg: string,
  ): Promise<'suppressed' | 'closed_stale' | 'not_applicable'> {
    if (!env.sessionId || !env.taskId || !isLegacyAcpPromptTimeoutMessage(msg)) {
      return 'not_applicable';
    }
    if (!isAcpManagedHarness(sessionRow?.harness)) {
      return 'not_applicable';
    }
    if (
      sessionRow &&
      (sessionRow.status === 'failed' ||
        sessionRow.status === 'interrupted' ||
        sessionRow.status === 'released' ||
        sessionRow.status === 'completed')
    ) {
      return 'not_applicable';
    }

    const isActivelyStreaming = await this.hasRecentLiveSessionActivity(env.sessionId);
    if (isActivelyStreaming) {
      if (typeof env.seq === 'number' && env.seq > 0) {
        await this.db
          .delete(hostEvents)
          .where(and(eq(hostEvents.hostId, hostId), eq(hostEvents.seq, env.seq)))
          .catch(() => {});
      }
      if (env.payload && typeof env.payload === 'object') {
        (env.payload as Record<string, unknown>).__suppressWireBroadcast = true;
      }
      this.armExtendedAcpTurnWatcher(hostId, env.taskId, env.sessionId, sessionRow?.role ?? null);
      return 'suppressed';
    }

    // Genuine stall after >= quiet window: actively terminate the ACP subprocess so it never lingers.
    this.clearSessionTimers(env.sessionId);
    if (this.hub.isHostOnline(hostId) && this.hub.hasHostCapability(hostId, 'session.release_lock')) {
      await this.hub
        .requestHost(
          hostId,
          createWSFrame<SessionCloseCommand>('session.close', {
            sessionId: env.sessionId,
            taskId: env.taskId,
            reason: 'prompt_timeout_cleanup',
          }),
          5_000,
        )
        .catch(() => {});
    }
    await this.db
      .update(sessions)
      .set({ endedAt: new Date() })
      .where(and(eq(sessions.id, env.sessionId), isNull(sessions.endedAt)));
    return 'closed_stale';
  }

  /**
   * Reconciles leaked unended sessions when an existing cc-host process reconnects
   * (e.g. after Cloud restart without host process restart):
   * 1. Closes and stamps endedAt on unended failed/interrupted/completed/released ghost sessions.
   * 2. Closes and releases unended idle Antigravity/Droid ACP sessions.
   * 3. Deduplicates tasks that accidentally accumulated >1 running/starting primary session.
   * 4. Repairs tasks with a surviving primary session, preserving pending approval gates.
   */
  async reconcileLiveHostSessions(hostId: string): Promise<{
    closedGhosts: number;
    closedIdleAcp: number;
    dedupedRunning: number;
    repairedTasks: number;
  }> {
    if (!this.hub.isHostOnline(hostId)) {
      return { closedGhosts: 0, closedIdleAcp: 0, dedupedRunning: 0, repairedTasks: 0 };
    }
    const unended = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.hostId, hostId), isNull(sessions.endedAt)))
      .orderBy(desc(sessions.startedAt));
    if (unended.length === 0) {
      return { closedGhosts: 0, closedIdleAcp: 0, dedupedRunning: 0, repairedTasks: 0 };
    }

    const supportsClose = this.hub.hasHostCapability(hostId, 'session.release_lock');
    const now = new Date();
    let closedGhosts = 0;
    let closedIdleAcp = 0;
    let dedupedRunning = 0;
    let repairedTasks = 0;

    const closeOnHost = async (s: SessionRow, reason: string) => {
      this.clearSessionTimers(s.id);
      if (supportsClose && this.hub.isHostOnline(hostId)) {
        await this.hub
          .requestHost(
            hostId,
            createWSFrame<SessionCloseCommand>('session.close', {
              sessionId: s.id,
              taskId: s.taskId,
              reason,
            }),
            5_000,
          )
          .catch(() => {});
      }
    };

    const runningPrimaryByTask = new Map<string, SessionRow[]>();

    for (const s of unended) {
      if (
        s.status === 'failed' ||
        s.status === 'interrupted' ||
        s.status === 'completed' ||
        s.status === 'released'
      ) {
        await closeOnHost(s, 'reconnect_ghost_cleanup');
        await this.db
          .update(sessions)
          .set({ endedAt: now })
          .where(eq(sessions.id, s.id));
        await this.expireReleasedSessionApprovals(s.taskId, s.id, now);
        closedGhosts += 1;
        continue;
      }

      if (s.status === 'idle' && isAcpManagedHarness(s.harness)) {
        await closeOnHost(s, 'reconnect_idle_cleanup');
        await this.db
          .update(sessions)
          .set({ status: 'released', endedAt: now })
          .where(eq(sessions.id, s.id));
        await this.expireReleasedSessionApprovals(s.taskId, s.id, now);
        closedIdleAcp += 1;
        continue;
      }

      if (
        (s.status === 'running' || s.status === 'starting') &&
        !isSideChannelSessionRole(s.role)
      ) {
        const arr = runningPrimaryByTask.get(s.taskId) ?? [];
        arr.push(s);
        runningPrimaryByTask.set(s.taskId, arr);
      }
    }

    for (const [taskId, list] of runningPrimaryByTask.entries()) {
      // `unended` is already ordered by startedAt DESC, so list[0] is the newest surviving session.
      for (let i = 1; i < list.length; i += 1) {
        const dup = list[i]!;
        await closeOnHost(dup, 'duplicate_session_cleanup');
        await this.db
          .update(sessions)
          .set({ status: 'interrupted', endedAt: now })
          .where(eq(sessions.id, dup.id));
        await expirePendingCliApprovals(
          this.db, this.hub, { sessionId: dup.id }, '已失效（宿主机会话已结束）', now,
        );
        dedupedRunning += 1;
      }

      const [t] = await this.db
        .select({ id: tasks.id, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), isNull(tasks.archivedAt)))
        .limit(1);
      if (t?.status === 'waiting_approval' && list.length > 1) {
        repairedTasks += await settleWaitingApprovalTask(this.db, this.hub, taskId, 'running', now);
      } else if (t && (t.status === 'review' || t.status === 'failed')) {
        await this.db
          .update(tasks)
          .set({ status: 'running', updatedAt: now })
          .where(eq(tasks.id, taskId));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId, status: 'running' }),
        );
        repairedTasks += 1;
      }
    }

    return { closedGhosts, closedIdleAcp, dedupedRunning, repairedTasks };
  }

  // Failed deliveries return to queued. Scan after both live and restarted host
  // reconciliation, including idle parents without a surviving session.
  private async resumeHostWakeups(hostId: string): Promise<void> {
    if (!this.hub.isHostOnline(hostId)) return;
    const rows = await this.db
      .select({ taskId: tasks.id, status: tasks.status, prompt: threadQueueItems.prompt, metaJson: threadQueueItems.metaJson })
      .from(threadQueueItems)
      .innerJoin(tasks, eq(tasks.id, threadQueueItems.taskId))
      .where(and(eq(tasks.hostId, hostId), isNull(tasks.archivedAt),
        inArray(threadQueueItems.status, ['paused', 'queued', 'dispatching', 'mcp_claimed'])));
    const parents = new Map(rows.filter(isSystemWakeupQueueRow).map((row) => [row.taskId, row.status]));
    for (const [taskId, status] of parents) {
      await this.unpauseSubtaskEventQueueItems(taskId).catch(() => 0);
      if (status === 'running') {
        void this.flushSteerableSystemQueueItems(taskId).catch(() => {});
      } else if (status !== 'waiting_approval') {
        void this.drainNextQueuedItem(taskId, 'queue-auto-drain', undefined, undefined, true).catch(() => {});
      }
    }
  }

  private cancelOfflineHostReconcile(hostId: string): void {
    const timer = this.offlineReconcileTimers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      this.offlineReconcileTimers.delete(hostId);
    }
  }

  private scheduleOfflineHostReconcile(hostId: string, reason: string): void {
    this.cancelOfflineHostReconcile(hostId);
    const delayMs = Math.max(0, this.offlineTaskGraceMs);
    const timer = setTimeout(() => {
      this.offlineReconcileTimers.delete(hostId);
      if (this.hub.isHostOnline(hostId)) return;
      void this.reconcileOfflineHostTasks(hostId, reason).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.offlineReconcileTimers.set(hostId, timer);
  }

  async scheduleStartupOfflineReconcile(): Promise<void> {
    const [activeTaskRows, liveSessionRows, pendingApprovalRows] = await Promise.all([
      this.db
        .select({ hostId: tasks.hostId })
        .from(tasks)
        .where(
          and(
            inArray(tasks.status, ['running', 'waiting_approval']),
            isNull(tasks.archivedAt),
          ),
        ),
      this.db
        .select({ hostId: sessions.hostId })
        .from(sessions)
        .where(inArray(sessions.status, ['starting', 'running', 'waiting_approval'])),
      this.db
        .select({ hostId: approvals.hostId, rpcRequestId: approvals.rpcRequestId })
        .from(approvals)
        .where(eq(approvals.status, 'pending')),
    ]);
    const hostIds = new Set<string>();
    for (const r of activeTaskRows) hostIds.add(r.hostId);
    for (const r of liveSessionRows) hostIds.add(r.hostId);
    for (const r of pendingApprovalRows) {
      if (!r.rpcRequestId.startsWith('mcp_')) {
        hostIds.add(r.hostId);
      }
    }
    for (const hostId of hostIds) {
      if (!this.hub.isHostOnline(hostId)) {
        this.scheduleOfflineHostReconcile(hostId, 'startup_host_offline');
      }
    }
  }

  async reconcileOfflineHostTasks(
    hostId: string,
    reason = 'host_offline',
  ): Promise<{ interruptedSessions: number; reconciledTasks: number }> {
    if (this.hub.isHostOnline(hostId)) {
      return { interruptedSessions: 0, reconciledTasks: 0 };
    }
    const now = new Date();
    const liveSessions = await this.db
      .select({ id: sessions.id, taskId: sessions.taskId })
      .from(sessions)
      .where(
        and(
          eq(sessions.hostId, hostId),
          lt(sessions.startedAt, now), isNull(sessions.endedAt),
          inArray(sessions.status, ['starting', 'running', 'waiting_approval']),
        ),
      );
    if (liveSessions.length > 0) {
      for (const s of liveSessions) {
        this.clearSessionTimers(s.id);
      }
      if (this.hub.isHostOnline(hostId)) return { interruptedSessions: 0, reconciledTasks: 0 };
      await this.db.update(sessions)
        .set({ status: 'interrupted', endedAt: now })
        .where(and(inArray(sessions.id, liveSessions.map(s => s.id)), isNull(sessions.endedAt),
          inArray(sessions.status, ['starting', 'running', 'waiting_approval'])));
    }

    if (this.hub.isHostOnline(hostId)) return { interruptedSessions: 0, reconciledTasks: 0 };
    const { affectedTaskIds: expiredApprovalTasks } = await expirePendingCliApprovals(
      this.db, this.hub,
      { hostId },
      '已失效（宿主机中断）',
      now,
    );

    const candidateTasks = await this.db
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(
        and(
          eq(tasks.hostId, hostId),
          inArray(tasks.status, ['running', 'waiting_approval']),
          isNull(tasks.archivedAt),
        ),
      );
    let reconciledTasks = 0;
    for (const t of candidateTasks) {
      if (t.status === 'waiting_approval' && (await this.hasPendingBlockingApproval(t.id))) {
        continue;
      }
      if (this.hub.isHostOnline(hostId)) break;
      const latest = await this.getLatestSession(t.id);
      if (latest && (latest.status !== 'interrupted' || latest.startedAt >= now)) continue;
      const [changed] = await this.db.update(tasks).set({ status: 'review', updatedAt: now })
        .where(and(eq(tasks.id, t.id), eq(tasks.status, t.status),
          notExists(this.db.select().from(sessions).where(and(eq(sessions.taskId, t.id),
            isNull(sessions.endedAt), inArray(sessions.status, ['running', 'starting', 'waiting_approval'])))))).returning();
      if (!changed) continue;
      await this.recordExecutorMilestoneEvent(hostId, t.id, latest?.id ?? null, {
        kind: 'host_interrupted',
        reason,
        text: expiredApprovalTasks.has(t.id)
          ? '宿主机离线断连，待处理的终端审批/提问已失效；待宿主机恢复在线后发送消息可继续恢复'
          : '宿主机离线断连，本轮执行已中断；待宿主机恢复在线后发送消息可继续恢复',
      }).catch(() => {});
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: t.id,
          hostId,
          status: 'review',
          reason,
        }),
      );
      this.notifyInterruptedTurn(hostId, t.id, latest?.id, reason);
      reconciledTasks += 1;
    }

    return {
      interruptedSessions: liveSessions.length,
      reconciledTasks,
    };
  }

  /**
   * Reconciles orphaned/zombie sessions and duplicate external takeover tasks:
   * 1. When cc-host restarts as a fresh OS process (lastSeq=0 while lastAckSeq>0), marks
   *    orphaned starting/running sessions for that host as interrupted.
   * 2. Backfills legacy external_takeover rows whose origin_external_id was null.
   * 3. Prunes dead 0-turn failed external takeover shells and clears stale takenOverTaskId pointers.
   * 4. Deduplicates multiple surviving resumed tasks sharing the same (hostId, harness, externalId).
   * 5. Reconciles tasks stuck at status='running' whose sessions have all ended.
   */
  async reconcileZombieTasks(
    hostId?: string,
    opts?: { hostProcessRestarted?: boolean; restartBoundary?: Date },
  ): Promise<{
    interruptedOrphans: number;
    prunedZombies: number;
    dedupedTasks: number;
    reconciledStatuses: number;
  }> {
    const LIVE_SESSION_STATUSES = new Set(['starting', 'running', 'waiting_approval']);
    let interruptedOrphans = 0;
    const restartedSessionByTask = new Set<string>();
    const restartedApprovalTaskIds = new Set<string>();

    if (opts?.hostProcessRestarted && hostId) {
      const now = new Date();
      // A process restart also drops idle handles. Release them for normal
      // thread reattachment without reporting an interrupted turn.
      const retired = await this.db.update(sessions)
        .set({
          status: sql`case when ${sessions.status} = 'idle' then 'released' else 'interrupted' end`,
          endedAt: now,
        })
        .where(and(
          eq(sessions.hostId, hostId),
          lt(sessions.startedAt, opts.restartBoundary ?? now),
          isNull(sessions.endedAt),
          inArray(sessions.status, [...LIVE_SESSION_STATUSES, 'idle']),
        ))
        .returning({ id: sessions.id, taskId: sessions.taskId, role: sessions.role, status: sessions.status });
      for (const r of retired) {
        this.clearSessionTimers(r.id);
        if (r.status === 'interrupted') interruptedOrphans++;
        if (!isSideChannelSessionRole(r.role)) restartedSessionByTask.add(r.taskId);
        const { affectedTaskIds } = await expirePendingCliApprovals(
          this.db, this.hub, { sessionId: r.id }, '已失效（宿主机进程已重启）', now,
        );
        for (const id of affectedTaskIds) restartedApprovalTaskIds.add(id);
      }
    }

    const taskRows = await this.db
      .select()
      .from(tasks)
      .where(
        hostId
          ? and(eq(tasks.hostId, hostId), isNull(tasks.archivedAt))
          : isNull(tasks.archivedAt),
      );
    if (taskRows.length === 0) {
      return { interruptedOrphans, prunedZombies: 0, dedupedTasks: 0, reconciledStatuses: 0 };
    }

    const taskIds = taskRows.map((t) => t.id);
    const sessionRows = await this.db
      .select()
      .from(sessions)
      .where(inArray(sessions.taskId, taskIds));
    const sessionsByTask = new Map<string, SessionRow[]>();
    for (const s of sessionRows) {
      const arr = sessionsByTask.get(s.taskId) ?? [];
      arr.push(s);
      sessionsByTask.set(s.taskId, arr);
    }

    const posEventRows = await this.db
      .select({ taskId: hostEvents.taskId })
      .from(hostEvents)
      .where(and(inArray(hostEvents.taskId, taskIds), gt(hostEvents.seq, 0)));
    const positiveEventCountByTask = new Map<string, number>();
    for (const ev of posEventRows) {
      if (!ev.taskId) continue;
      positiveEventCountByTask.set(ev.taskId, (positiveEventCountByTask.get(ev.taskId) ?? 0) + 1);
    }

    const extractExternalId = (t: TaskRow): string => {
      if (t.originExternalId && t.originExternalId.trim()) return t.originExternalId.trim();
      const ref = (t.sourceRefJson ?? {}) as Record<string, unknown>;
      return typeof ref.externalId === 'string' ? ref.externalId.trim() : '';
    };

    // Backfill legacy takeover provenance (origin_kind / origin_external_id)
    for (const t of taskRows) {
      if (t.source !== 'external_takeover') continue;
      const extId = extractExternalId(t);
      if (extId && (!t.originExternalId || t.originKind !== 'external_resumed')) {
        await this.db
          .update(tasks)
          .set({ originKind: 'external_resumed', originExternalId: extId })
          .where(eq(tasks.id, t.id));
        t.originKind = 'external_resumed';
        t.originExternalId = extId;
      }
    }

    const nowMs = Date.now();
    const replacementByRemovedTaskId = new Map<string, string | null>();
    const affectedHostsForExtCleanup = new Set<string>();

    // Prune dead 0-turn failed external takeover shells
    let prunedZombies = 0;
    const survivingTasks: TaskRow[] = [];
    for (const t of taskRows) {
      const taskSessions = sessionsByTask.get(t.id) ?? [];
      const hasLiveSession = taskSessions.some((s) => LIVE_SESSION_STATUSES.has(s.status));
      const posEvents = positiveEventCountByTask.get(t.id) ?? 0;
      const isExternalTakeover =
        t.source === 'external_takeover' || t.originKind === 'external_resumed';
      const createdAtMs =
        t.createdAt instanceof Date ? t.createdAt.getTime() : Date.parse(String(t.createdAt)) || 0;
      const allSessionsFailedOrStaleEmpty =
        taskSessions.length > 0
          ? taskSessions.every((s) => s.status === 'failed')
          : nowMs - createdAtMs > 15_000;

      if (isExternalTakeover && !hasLiveSession && posEvents === 0 && allSessionsFailedOrStaleEmpty) {
        await this.db.delete(hostEvents).where(eq(hostEvents.taskId, t.id));
        await this.db.delete(tasks).where(eq(tasks.id, t.id));
        replacementByRemovedTaskId.set(t.id, null);
        affectedHostsForExtCleanup.add(t.hostId);
        prunedZombies++;
        continue;
      }
      survivingTasks.push(t);
    }

    // Deduplicate surviving resumed tasks sharing the same (hostId, harness, externalId)
    let dedupedTasks = 0;
    const groupsByExtKey = new Map<string, TaskRow[]>();
    for (const t of survivingTasks) {
      const extId = extractExternalId(t);
      if (!extId) continue;
      const key = `${t.hostId}::${t.harness}::${extId}`;
      const arr = groupsByExtKey.get(key) ?? [];
      arr.push(t);
      groupsByExtKey.set(key, arr);
    }

    const droppedTaskIds = new Set<string>();
    for (const group of groupsByExtKey.values()) {
      if (group.length <= 1) continue;
      const sorted = [...group].sort((a, b) => {
        const aLive = (sessionsByTask.get(a.id) ?? []).some((s) => LIVE_SESSION_STATUSES.has(s.status)) ? 1 : 0;
        const bLive = (sessionsByTask.get(b.id) ?? []).some((s) => LIVE_SESSION_STATUSES.has(s.status)) ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        const aPos = positiveEventCountByTask.get(a.id) ?? 0;
        const bPos = positiveEventCountByTask.get(b.id) ?? 0;
        if (aPos !== bPos) return bPos - aPos;
        const aUpd = a.updatedAt instanceof Date ? a.updatedAt.getTime() : Date.parse(String(a.updatedAt)) || 0;
        const bUpd = b.updatedAt instanceof Date ? b.updatedAt.getTime() : Date.parse(String(b.updatedAt)) || 0;
        return bUpd - aUpd;
      });
      const winner = sorted[0];
      for (const loser of sorted.slice(1)) {
        const loserSessions = sessionsByTask.get(loser.id) ?? [];
        const loserLive = loserSessions.some((s) => LIVE_SESSION_STATUSES.has(s.status));
        const loserPos = positiveEventCountByTask.get(loser.id) ?? 0;
        if (!loserLive && loserPos === 0) {
          await this.db.delete(hostEvents).where(eq(hostEvents.taskId, loser.id));
          await this.db.delete(tasks).where(eq(tasks.id, loser.id));
        } else {
          const nextStatus = loser.status === 'running' ? 'review' : loser.status;
          await this.db
            .update(tasks)
            .set({ archivedAt: new Date(), status: nextStatus, updatedAt: new Date() })
            .where(eq(tasks.id, loser.id));
        }
        droppedTaskIds.add(loser.id);
        replacementByRemovedTaskId.set(loser.id, winner.id);
        affectedHostsForExtCleanup.add(loser.hostId);
        dedupedTasks++;
      }
    }

    if (replacementByRemovedTaskId.size > 0 && affectedHostsForExtCleanup.size > 0) {
      const extRows = await this.db
        .select()
        .from(externalSessions)
        .where(inArray(externalSessions.hostId, Array.from(affectedHostsForExtCleanup)));
      for (const ext of extRows) {
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const refTaskId = typeof summary.takenOverTaskId === 'string' ? summary.takenOverTaskId : '';
        if (!refTaskId || !replacementByRemovedTaskId.has(refTaskId)) continue;
        const replacement = replacementByRemovedTaskId.get(refTaskId);
        const nextSummary = { ...summary };
        if (replacement) {
          nextSummary.takenOverTaskId = replacement;
        } else {
          delete nextSummary.takenOverTaskId;
          delete nextSummary.takenOverAt;
        }
        await this.db
          .update(externalSessions)
          .set({ summaryJson: nextSummary })
          .where(eq(externalSessions.id, ext.id));
      }
    }

    // Reconcile surviving tasks stuck at 'running' or 'waiting_approval' whose sessions have all ended
    // or whose latest live session ended with an unhandled terminal error event (e.g. legacy ACP 503),
    // and expire any orphaned non-mcp_ pending CLI approvals whose sessions are no longer live.
    let reconciledStatuses = 0;
    for (const t of survivingTasks) {
      if (droppedTaskIds.has(t.id)) continue;
      const taskSessions = sessionsByTask.get(t.id) ?? [];

      if (t.status === 'running' || t.status === 'waiting_approval') {
        for (const s of taskSessions) {
          if (isSideChannelSessionRole(s.role) || !LIVE_SESSION_STATUSES.has(s.status)) continue;
          const sesEvents = await this.db
            .select({
              seq: hostEvents.seq,
              eventType: hostEvents.eventType,
              payloadJson: hostEvents.payloadJson,
              createdAt: hostEvents.createdAt,
            })
            .from(hostEvents)
            .where(eq(hostEvents.sessionId, s.id));
          if (sesEvents.length === 0) continue;
          sesEvents.sort((a, b) => {
            const aMs = a.createdAt instanceof Date ? a.createdAt.getTime() : Date.parse(String(a.createdAt)) || 0;
            const bMs = b.createdAt instanceof Date ? b.createdAt.getTime() : Date.parse(String(b.createdAt)) || 0;
            if (aMs !== bMs) return aMs - bMs;
            // Synthetic user messages have negative seq; positive host events on the same ms come after
            return a.seq - b.seq;
          });
          const lastEv = sesEvents[sesEvents.length - 1];
          if (
            lastEv &&
            isTerminalHostErrorPayload(
              lastEv.eventType,
              (lastEv.payloadJson ?? {}) as Record<string, unknown>,
            )
          ) {
            await this.db
              .update(sessions)
              .set({ status: 'failed' })
              .where(eq(sessions.id, s.id));
            s.status = 'failed';
            await expirePendingCliApprovals(
              this.db, this.hub,
              { taskId: t.id, sessionId: s.id },
              '已失效（会话异常终止）',
            );
          }
        }
      }

      const primarySessions = taskSessions.filter((s) => !isSideChannelSessionRole(s.role));
      const inspectSessions = primarySessions.length > 0 ? primarySessions : taskSessions;
      const hasLiveSession = inspectSessions.some((s) => LIVE_SESSION_STATUSES.has(s.status));
      if (!hasLiveSession && (!opts?.hostProcessRestarted || restartedSessionByTask.has(t.id))) {
        await expirePendingCliApprovals(
          this.db, this.hub,
          { taskId: t.id },
          opts?.hostProcessRestarted ? '已失效（宿主机中断）' : '已失效（宿主机会话已结束）',
        );
      }

      if (t.status !== 'running' && t.status !== 'waiting_approval') continue;
      if (hasLiveSession) continue;
      if (t.status === 'waiting_approval' && (await this.hasPendingBlockingApproval(t.id))) {
        continue;
      }

      const sortedSessions = [...inspectSessions].sort((a, b) => {
        const aMs = a.startedAt instanceof Date ? a.startedAt.getTime() : Date.parse(String(a.startedAt)) || 0;
        const bMs = b.startedAt instanceof Date ? b.startedAt.getTime() : Date.parse(String(b.startedAt)) || 0;
        return bMs - aMs;
      });
      const latest = sortedSessions[0];
      if (opts?.restartBoundary && latest && latest.startedAt >= opts.restartBoundary) continue;
      const nextStatus = latest?.status === 'failed' ? 'failed' : 'review';
      if (latest && !await this.isLatestPrimarySession(t.id, latest.id)) continue;
      if (opts?.hostProcessRestarted && latest?.status === 'interrupted' &&
          !restartedSessionByTask.has(t.id)) continue;
      const [changed] = await this.db
        .update(tasks)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(and(eq(tasks.id, t.id), eq(tasks.status, t.status),
          notExists(this.db.select().from(sessions).where(and(eq(sessions.taskId, t.id),
            isNull(sessions.endedAt), inArray(sessions.status, [...LIVE_SESSION_STATUSES])))))).returning();
      if (!changed) continue;
      if (
        opts?.hostProcessRestarted &&
        hostId &&
        latest && restartedSessionByTask.has(t.id) && latest.status === 'interrupted'
      ) {
        await this.recordExecutorMilestoneEvent(
          hostId,
          t.id,
          latest?.id ?? null,
          {
            kind: 'host_interrupted',
            reason: 'host_process_restarted',
            text: restartedApprovalTaskIds.has(t.id)
              ? '宿主机 cc-host 已重启，待处理的终端审批/提问已失效；发送任意消息可继续恢复'
              : '宿主机 cc-host 已重启，本轮执行已中断；发送任意消息可继续恢复',
          },
        ).catch(() => {});
        this.notifyInterruptedTurn(t.hostId, t.id, latest?.id, 'host_process_restarted');
      }
      this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: t.id, status: nextStatus }));
      reconciledStatuses++;
    }

    return { interruptedOrphans, prunedZombies, dedupedTasks, reconciledStatuses };
  }

  private notifyInterruptedTurn(hostId: string, taskId: string, sessionId: string | undefined, reason: string) {
    if (!sessionId) return;
    for (const listener of this.turnSettledListeners) {
      void Promise.resolve().then(() => listener({
        hostId, taskId, sessionId, status: 'failed',
        stopCause: { kind: 'host_interrupted', reason, sessionId },
      })).catch(() => {});
    }
  }

  onTaskTurnSettled(listener: TaskTurnSettledListener): void {
    this.turnSettledListeners.push(listener);
  }

  setChannelService(channelService: ModelChannelService): void {
    this.channelService = channelService;
  }

  setUsageService(usageService: UsageService): void {
    this.usageService = usageService;
  }

  setTeamService(teamService: TeamService): void {
    this.teamService = teamService;
  }

  setLearningService(learningService: LearningAndEvolutionService): void {
    this.learningService = learningService;
  }

  onSoftBudgetExceeded(
    listener: (info: { hostId: string; taskId: string; sessionId: string; channelId: string }) => Promise<void> | void,
  ): void {
    this.softBudgetExceededListeners.push(listener);
  }

  async startSessionForTask(
    task: TaskRow,
    project: ProjectRow,
    opts: {
      sessionId?: string;
      beforeStart?: (sessionId: string) => Promise<void>;
      assertOwner?: (sessionId: string) => Promise<void>;
      harness?: HarnessKind;
      channelId?: string | null;
      role?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      initialPrompt?: string;
      /** Optional clean user-visible text to record in host_events (null suppresses user bubble). */
      userVisiblePrompt?: string | null;
      attachments?: AttachmentPayload[];
      resumeThreadId?: string;
      parentSessionId?: string;
      handoffSummary?: string;
      preserveTaskStatus?: boolean;
      steer?: boolean;
      chips?: ComposerChipPayload[];
      skipInitialUserEvent?: boolean;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      crossSession?: CrossSessionMessageMeta;
      systemEvent?: boolean;
      deferPrompt?: boolean;
      excludeApprovalId?: string;
      /** Optional richer dialogue history (e.g. from external takeover transcript) for missing-session hydration fallback. */
      fallbackHistoryMessages?: Array<{ role: 'user' | 'assistant'; text: string }>;
      /** Internal marker when an explicit `/handoff [focus]` turn is being launched on this session. */
      explicitHandoffFocusArgs?: string | null;
      /** When true, failed resumeThreadId throws directly to caller instead of running cross-session hydration fallback. */
      disableInternalResumeFallback?: boolean;
    } = {},
  ): Promise<SessionRow> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }
    const worktreePath = task.worktreePath;

    const sessionId = opts.sessionId ?? `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const channelId = opts.channelId !== undefined ? opts.channelId : (task.channelId ?? null);
    let harness = (opts.harness ?? task.harness) as HarnessKind;
    const systemEvent = Boolean(opts.systemEvent || opts.crossSession || opts.role === 'learning_distiller' ||
      (opts.role === 'orchestrator' && opts.parentSessionId && opts.userVisiblePrompt === undefined));
    const role = opts.role !== undefined ? opts.role : (task.role ?? null);
    let model = opts.model !== undefined ? opts.model : task.model;
    const effort = opts.effort ?? task.effort;
    const permissionLevel = (opts.permissionLevel ?? task.permissionLevel) as PermissionLevel;

    let runtimeChannel: RuntimeChannelConfig | undefined;
    let isFactorySubChannel = false;
    if (channelId) {
      if (!this.channelService) {
        throw new Error('Model channel service is not configured');
      }
      const resolved = await this.channelService.resolveRuntimeConfig(channelId, model, harness);
      this.channelService.assertHostSupportsCustomChannels(task.hostId, resolved.row.wireProtocol);
      isFactorySubChannel = resolved.row.wireProtocol === 'factory_subscription';
      // Respect user-selected landing harness (codex / claude / droid) for BYOK channels;
      // Factory official subscription channels (fk-...) always execute on Droid CLI.
      harness = isFactorySubChannel
        ? 'droid'
        : SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(harness)
          ? harness
          : (resolved.row.carrierHarness as HarnessKind);
      model = resolved.effectiveModel;
      runtimeChannel = resolved.runtime;
    }

    await opts.beforeStart?.(sessionId);
    await opts.assertOwner?.(sessionId);
    if (!isSideChannelSessionRole(role)) {
      await this.teardownPriorTaskSessions(task, 'system', {
        excludeSessionId: sessionId,
        reason: 'session_replaced',
      }).catch(() => {});
    }

    await opts.assertOwner?.(sessionId);
    await this.db.insert(sessions).values({
      id: sessionId,
      taskId: task.id,
      hostId: task.hostId,
      harness,
      channelId,
      role,
      model,
      effort,
      permissionLevel,
      externalThreadId: opts.resumeThreadId ?? null,
      status: 'starting',
      parentSessionId: opts.parentSessionId ?? null,
      handoffSummary: opts.handoffSummary ?? null,
    });

    // Persist initial user prompt (including image/file attachment previews) into host_events
    const rawPrompt = opts.initialPrompt ?? task.description;
    const handoffInv =
      !systemEvent && opts.userVisiblePrompt !== null
        ? extractHandoffSkillInvocation(rawPrompt, opts.chips)
        : { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
    const learnInv =
      !systemEvent && !handoffInv.invoked && opts.userVisiblePrompt !== null
        ? extractLearnSkillInvocation(rawPrompt, opts.chips)
        : { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
    const goalSlash =
      !systemEvent && !handoffInv.invoked && !learnInv.invoked && opts.userVisiblePrompt !== null
        ? extractGoalSlashCommand(rawPrompt)
        : { invoked: false, objective: '' };
    const baseWirePrompt = handoffInv.invoked
      ? buildAuthoritativeHandoffSkillPrompt({
          focusArgs: handoffInv.focusArgs,
          taskId: task.id,
          ledgerPath: task.worktreePath ? LEDGER_FILE_PATH : undefined,
        })
      : learnInv.invoked
        ? buildAuthoritativeLearnSkillPrompt({
            focusArgs: learnInv.focusArgs,
            taskId: task.id,
            projectId: task.projectId,
            isResidentEvolution: isResidentEvolutionTask(task),
          })
        : goalSlash.invoked && goalSlash.objective
          ? goalSlash.objective
          : rawPrompt;
    const activeGoalContract = task.goalJson as TaskGoalContract | null | undefined;
    const prompt =
      !handoffInv.invoked &&
      !learnInv.invoked &&
      !isSideChannelSessionRole(role) &&
      activeGoalContract?.status === 'active' &&
      baseWirePrompt &&
      !baseWirePrompt.includes('[GOAL_MODE_CONTRACT')
        ? `${baseWirePrompt}${buildGoalContractWireAppendix(activeGoalContract, {
            hasWorktree: Boolean(task.worktreePath),
          })}`
        : baseWirePrompt;
    if (!opts.preserveTaskStatus && !isSideChannelSessionRole(role) && prompt) {
      await opts.assertOwner?.(sessionId);
      await this.db
        .update(tasks)
        .set({ status: 'running', updatedAt: new Date() })
        .where(eq(tasks.id, task.id))
        .catch(() => {});
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: task.id,
          status: 'running',
          harness,
          channelId,
          model,
          effort,
        }),
      );
      await this.recordExecutorMilestoneEvent(task.hostId, task.id, sessionId, {
        status: 'starting',
        harness,
        model,
        resumingThread: Boolean(opts.resumeThreadId),
      }).catch(() => {});
    }
    const visiblePrompt =
      opts.userVisiblePrompt !== undefined
        ? opts.userVisiblePrompt
        : handoffInv.invoked
          ? handoffInv.displayPrompt
          : learnInv.invoked
            ? learnInv.displayPrompt
            : prompt;
    if (
      !systemEvent && !opts.deferPrompt && !opts.skipInitialUserEvent &&
      opts.userVisiblePrompt !== null &&
      ((visiblePrompt && visiblePrompt.trim() !== '') || (opts.attachments && opts.attachments.length > 0))
    ) {
      await this.recordUserMessageEvent(
        task.hostId,
        task.id,
        sessionId,
        visiblePrompt || '（附件消息）',
        opts.attachments,
        {
          steer: opts.steer,
          chips: opts.chips,
          worktreePath: task.worktreePath,
          crossSession: opts.crossSession,
          systemEvent: Boolean(systemEvent),
        },
      );
    }

    let effectiveBridgeMcps = Array.isArray(opts.bridgeMcpNames) ? opts.bridgeMcpNames : undefined;
    let effectiveBridgeSkills = Array.isArray(opts.bridgeSkillSlugs) ? opts.bridgeSkillSlugs : undefined;
    if (effectiveBridgeMcps === undefined || effectiveBridgeSkills === undefined) {
      const existingAnchor =
        harness === 'droid' && (!channelId || isFactorySubChannel)
          ? lookupSharedDroidAnchor(
              task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
              channelId,
              task.sourceRefJson,
              await this.listFactorySubscriptionChannelIds(),
            )
          : lookupHarnessAnchor(
              task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
              harness,
              channelId,
              task.sourceRefJson,
            );
      if (effectiveBridgeMcps === undefined && Array.isArray(existingAnchor?.bridgedMcps)) {
        effectiveBridgeMcps = existingAnchor.bridgedMcps;
      }
      if (effectiveBridgeSkills === undefined && Array.isArray(existingAnchor?.bridgedSkills)) {
        effectiveBridgeSkills = existingAnchor.bridgedSkills;
      }
    }
    if (effectiveBridgeMcps === undefined || effectiveBridgeSkills === undefined) {
      const sourceRef =
        task.sourceRefJson && typeof task.sourceRefJson === 'object'
          ? (task.sourceRefJson as Record<string, unknown>)
          : null;
      const originSourceHarness =
        task.originalHarness?.trim() ||
        (typeof sourceRef?.sourceHarness === 'string' ? sourceRef.sourceHarness.trim() : '');
      if (
        originSourceHarness &&
        originSourceHarness.toLowerCase() !== harness.toLowerCase() &&
        this.hub.isHostOnline(task.hostId)
      ) {
        const preflight = await evaluateSwitchPreflight(this.db, this.hub, {
          hostId: task.hostId,
          worktreePath: task.worktreePath,
          excludeTaskId: task.id,
          sourceHarness: originSourceHarness,
          targetHarness: harness,
          targetChannelId: channelId,
          targetModel: model,
          events: [],
          importedEvents: [],
        }).catch(() => null);
        if (preflight) {
          if (effectiveBridgeMcps === undefined) effectiveBridgeMcps = preflight.autoBridgeMcps;
          if (effectiveBridgeSkills === undefined) effectiveBridgeSkills = preflight.autoBridgeSkills;
        }
      }
    }

    if (effectiveBridgeSkills) {
      effectiveBridgeSkills = effectiveBridgeSkills.filter((s) => !isHarnessInternalBuiltinSkillSlug(s));
    }

    const requestSessionStart = async (
      chosenModel: string,
      resumeThreadId: string | undefined,
      wireInitialPrompt: string | undefined,
    ) => {
      await opts.assertOwner?.(sessionId);
      if (opts.assertOwner && !await this.isLatestPrimarySession(task.id, sessionId)) {
        throw new Error('执行器已被后续会话接替');
      }
      return this.hub.requestHost<{
        sessionId: string;
        externalThreadId?: string;
      }>(
        task.hostId,
        createWSFrame<SessionStartCommand>('session.start', {
          sessionId,
          taskId: task.id,
          harness,
          worktreePath: task.worktreePath!,
          model: chosenModel,
          effort,
          permissionLevel,
          safeCommands: project.safeCommandsJson ?? [],
          resumeThreadId,
          initialPrompt: wireInitialPrompt,
          attachments: opts.attachments,
          ...(opts.collaborationMode ? { collaborationMode: opts.collaborationMode } : {}),
          ...(runtimeChannel ? { channel: runtimeChannel } : {}),
          ...(effectiveBridgeMcps && effectiveBridgeMcps.length > 0
            ? { bridgeMcpNames: effectiveBridgeMcps }
            : {}),
          ...(effectiveBridgeSkills && effectiveBridgeSkills.length > 0
            ? { bridgeSkillSlugs: effectiveBridgeSkills }
            : {}),
        }),
        90_000,
      );
    };

    if (
      !isSideChannelSessionRole(role) &&
      (handoffInv.invoked || opts.explicitHandoffFocusArgs !== undefined)
    ) {
      await this.markPendingExplicitHandoff(
        task.id,
        sessionId,
        harness,
        handoffInv.invoked ? handoffInv.focusArgs : (opts.explicitHandoffFocusArgs ?? undefined),
      ).catch(() => {});
    }

    const personalPreamble =
      !systemEvent &&
      !opts.resumeThreadId &&
      !handoffInv.invoked &&
      !learnInv.invoked &&
      !isSideChannelSessionRole(role) &&
      !isResidentEvolutionTask(task) &&
      prompt &&
      !prompt.includes('[CC-AGENT PERSONAL ASSISTANT PROFILE') &&
      !/^\s*\[(?:ROLE:|SUBTASK_|SUPERVISOR_|CROSS_SESSION|ACCEPTANCE_)/i.test(prompt)
        ? await this.learningService
            ?.prepareTurn1AssistantPreamble({
              sessionId,
              taskId: task.id,
              projectId: task.projectId,
              projectName: project.name,
              hostId: task.hostId,
              harness,
              channelId: opts.channelId ?? task.channelId ?? null,
              model,
              effort,
              prompt,
            })
            .catch(() => '')
        : '';
    const wireStartPrompt =
      prompt && personalPreamble ? `${personalPreamble}\n\n${prompt}` : prompt;

    if (!isSideChannelSessionRole(role) && !isResidentEvolutionTask(task)) {
      void this.learningService
        ?.autoBootstrapProjectIfNeeded(project, 'system:session-autoinject')
        .catch(() => {});
    }

    try {
      let effectiveModel = model;
      let effectiveResumeThreadId = opts.resumeThreadId;
      let resp: { sessionId: string; externalThreadId?: string };
      try {
        resp = await requestSessionStart(effectiveModel, effectiveResumeThreadId, wireStartPrompt || undefined);
      } catch (firstErr) {
        const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr ?? '');
        const isForkTimeout = isCodexResumeOrForkTimeoutError(errMsg);
        const allowInternalResumeFallback =
          !opts.disableInternalResumeFallback && !isSideChannelSessionRole(role);
        if (
          allowInternalResumeFallback &&
          harness === 'codex' &&
          effectiveResumeThreadId &&
          (isCodexActiveWriterError(errMsg) || isForkTimeout)
        ) {
          // Legacy cc-host (<= 0.4.15) or locked/oversized desktop Codex thread whose thread/fork
          // timed out on Windows NTFS: mark any freshly created orphan fork rollout as taken over
          // and seamlessly start a fresh unlocked Codex thread hydrated with prior conversation context.
          if (isForkTimeout) {
            await this.markOrphanCodexForkRolloutsTakenOver(task).catch(() => {});
          }
          const fallbackWirePrompt = await this.buildFallbackHydrationPrompt(
            task,
            effectiveResumeThreadId,
            sessionId,
            prompt || '',
            {
              reason: 'codex_locked',
              harness,
              extraHistoryMessages: opts.fallbackHistoryMessages,
            },
          );
          effectiveResumeThreadId = undefined;
          resp = await requestSessionStart(effectiveModel, undefined, fallbackWirePrompt);
        } else if (
          allowInternalResumeFallback &&
          effectiveResumeThreadId &&
          isMissingResumeSessionError(errMsg)
        ) {
          // Session ID may live in an isolated local store (e.g. Antigravity Desktop/IDE
          // `~/.gemini/antigravity/` vs headless `agy` CLI `~/.gemini/antigravity-cli/`) or
          // have never been persisted after a Turn-1 upstream 503. Start a fresh session and
          // seamlessly hydrate prior imported/live dialogue context so memory is never lost.
          const fallbackWirePrompt = await this.buildFallbackHydrationPrompt(
            task,
            effectiveResumeThreadId,
            sessionId,
            prompt || '',
            {
              reason: 'missing_session',
              harness,
              extraHistoryMessages: opts.fallbackHistoryMessages,
            },
          );
          effectiveResumeThreadId = undefined;
          resp = await requestSessionStart(effectiveModel, undefined, fallbackWirePrompt || undefined);
        } else {
          const fallback =
            harness === 'droid' ? pickFallbackDroidModelFromError(effectiveModel, errMsg) : null;
          if (!fallback || fallback.fallbackModel === effectiveModel) {
            throw firstErr;
          }
          // Self-heal model_catalogs with actual supported models reported by this host's droid CLI
          if (fallback.parsedModels.length > 0) {
            await this.selfHealDroidModelCatalog(task.hostId, fallback.parsedModels, fallback.fallbackModel).catch(
              () => {},
            );
          }
          effectiveModel = fallback.fallbackModel;
          resp = await requestSessionStart(effectiveModel, effectiveResumeThreadId, prompt || undefined);
        }
      }

      if (
        !isSideChannelSessionRole(role) &&
        !opts.skipInitialUserEvent &&
        !systemEvent &&
        opts.userVisiblePrompt !== null &&
        visiblePrompt?.trim()
      ) {
        void this.learningService
          ?.ingestLiveOperationSignal({
            projectId: task.projectId,
            projectName: project.name,
            hostId: task.hostId,
            taskId: task.id,
            sessionId,
            harness,
            model: effectiveModel,
            text: visiblePrompt,
            ...(opts.steer ? { signalTypeOverride: 'mid_turn_steer' as const } : {}),
          })
          .catch(() => {});
      }

      if ((systemEvent || opts.deferPrompt) && !opts.skipInitialUserEvent && opts.userVisiblePrompt !== null && visiblePrompt?.trim()) {
        await this.recordUserMessageEvent(task.hostId, task.id, sessionId, visiblePrompt, opts.attachments, {
          systemEvent, crossSession: opts.crossSession, worktreePath: task.worktreePath,
        }).catch(() => {});
      }
      const resolvedExtThreadId = resp.externalThreadId || effectiveResumeThreadId || null;
      const [started] = await this.db
        .update(sessions)
        .set({
          model: effectiveModel,
          externalThreadId: resolvedExtThreadId,
          status: prompt ? 'running' : 'idle',
        })
        .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'starting'), isNull(sessions.endedAt)))
        .returning({ id: sessions.id });

      if (!started || (!isSideChannelSessionRole(role) && !await this.isLatestPrimarySession(task.id, sessionId))) {
        const [settled] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        if (!settled) throw new Error('会话已失效');
        return settled;
      }
      if (resolvedExtThreadId && !isSideChannelSessionRole(role)) {
        await this.updateTaskHarnessAnchor(task.id, harness, {
          channelId,
          role,
          externalThreadId: resolvedExtThreadId,
          model: effectiveModel,
          effort,
          bridgedMcps: effectiveBridgeMcps,
          bridgedSkills: effectiveBridgeSkills,
          captureSnapshot: false,
        }).catch(() => {});
      }

      if (!opts.preserveTaskStatus && !isSideChannelSessionRole(role) &&
          await this.isLatestPrimarySession(task.id, sessionId)) {
        if (opts.assertOwner) {
          try {
            await opts.assertOwner(sessionId);
          } catch {
            // The host can respond after cancellation. Close only this attempt.
            await this.hub.requestHost(task.hostId, createWSFrame<SessionCloseCommand>('session.close', {
              taskId: task.id, sessionId, reason: 'workflow_cancelled',
            }), 5_000).catch(() => {});
            await this.db.update(sessions).set({ status: 'interrupted', endedAt: new Date() })
              .where(and(eq(sessions.id, sessionId), isNull(sessions.endedAt)));
            return (await this.db.select().from(sessions).where(eq(sessions.id, sessionId)))[0]!;
          }
        }
        const nextTaskStatus = prompt ? 'running' : 'review';
        const reactivateSettled = nextTaskStatus === 'running' && task.lifecycleState === 'settled';
        const [updatedTask] = await this.db
          .update(tasks)
          .set({
            harness,
            channelId,
            model: effectiveModel,
            effort,
            permissionLevel,
            ...(opts.collaborationMode ? { collaborationMode: opts.collaborationMode } : {}),
            ...(reactivateSettled ? { lifecycleState: 'active' } : {}),
            stagedSwitchJson: null,
            // A blocking request can arrive before session.start returns. Check in the write itself.
            status: sql`case when exists (${this.pendingBlockingApprovalQuery(task.id, opts.excludeApprovalId)})
              then 'waiting_approval' else ${nextTaskStatus} end`,
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id))
          .returning({ status: tasks.status });
        if (updatedTask) {
          this.hub.broadcastToClients(
            createWSFrame('task.updated', {
              taskId: task.id,
              sessionId,
              status: updatedTask.status,
              ...(reactivateSettled ? { lifecycleState: 'active' } : {}),
              harness,
              channelId,
              model: effectiveModel,
              effort,
            }),
          );
        }
      }
      if (prompt && !isSideChannelSessionRole(role)) {
        void this.flushSteerableSystemQueueItems(task.id, sessionId, {
          excludeApprovalId: opts.excludeApprovalId,
        }).catch(() => {});
      }
    } catch (err) {
      const classified = classifySessionError(err);
      const failure = Object.assign(new Error(classified.message, { cause: err }), {
        sessionId, reason: classified.message, classification: classified, status: classified.status,
      });
      const [failedStart] = await this.db
        .update(sessions)
        .set({ status: 'failed', endedAt: new Date() })
        .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'starting'), isNull(sessions.endedAt))).returning();
      if (!failedStart) {
        const [existing] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        if (existing && ['running', 'idle'].includes(existing.status)) return existing;
        throw failure;
      }
      await expirePendingCliApprovals(
        this.db, this.hub, { taskId: task.id, sessionId }, '已失效（会话异常终止）',
      );
      await this.recordSessionErrorEvent(task.hostId, task.id, sessionId, classified.message).catch(() => {});
      if (role === 'learning_distiller') throw failure;
      if (opts.assertOwner) {
        try {
          await opts.assertOwner(sessionId);
        } catch {
          throw failure;
        }
      }
      if (!opts.preserveTaskStatus && !isSideChannelSessionRole(role) &&
          await this.isLatestPrimarySession(task.id, sessionId)) {
        await this.db.update(tasks).set({ status: 'failed', updatedAt: new Date() })
          .where(and(eq(tasks.id, task.id), inArray(tasks.status, ['starting', 'running', 'review'])));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: task.id, status: 'failed' }),
        );
      }
      throw err;
    }

    const [row] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!isSideChannelSessionRole(role) && task.worktreePath && this.hub.hasHostCapability(task.hostId, 'git.checkpoints')) {
      void this.ensureBaselineCheckpoint(task, sessionId).catch(() => null);
    }
    return row;
  }

  async sendMessage(
    task: TaskRow,
    prompt: string,
    attachments: AttachmentPayload[] | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
    chips?: ComposerChipPayload[],
    collaborationMode?: 'plan' | 'default',
    crossSession?: CrossSessionMessageMeta,
    internalOpts?: {
      wirePromptOverride?: string;
      fromApprovalDecision?: boolean;
      excludeApprovalId?: string;
      fromQueue?: boolean;
      systemEvent?: boolean;
    },
  ): Promise<{ sessionId: string }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const systemEvent = Boolean(internalOpts?.systemEvent || internalOpts?.fromApprovalDecision || internalOpts?.wirePromptOverride || crossSession ||
      ['subtask-wakeup', 'system-wakeup', 'acceptance-decision', 'system:subtask_wakeup'].includes(actor));
    await this.unpauseSubtaskEventQueueItems(task.id).catch(() => {});

    const handoffInv = extractHandoffSkillInvocation(systemEvent ? '' : prompt, systemEvent ? undefined : chips);
    const learnInv = !systemEvent && !handoffInv.invoked
      ? extractLearnSkillInvocation(prompt, chips)
      : { invoked: false, focusArgs: '', displayPrompt: prompt };
    const goalSlash =
      !systemEvent && !handoffInv.invoked && !learnInv.invoked
        ? extractGoalSlashCommand(prompt)
        : { invoked: false, objective: '' };
    const activeGoalContract = task.goalJson as TaskGoalContract | null | undefined;
    let wirePrompt: string;
    if (internalOpts?.wirePromptOverride) {
      wirePrompt = internalOpts.wirePromptOverride;
    } else if (handoffInv.invoked) {
      wirePrompt = buildAuthoritativeHandoffSkillPrompt({
        focusArgs: handoffInv.focusArgs,
        taskId: task.id,
        ledgerPath: task.worktreePath ? LEDGER_FILE_PATH : undefined,
      });
    } else if (learnInv.invoked) {
      wirePrompt = buildAuthoritativeLearnSkillPrompt({
        focusArgs: learnInv.focusArgs,
        taskId: task.id,
        projectId: task.projectId,
        isResidentEvolution: isResidentEvolutionTask(task),
      });
    } else {
      const stripped = goalSlash.invoked && goalSlash.objective ? goalSlash.objective : prompt;
      wirePrompt =
        activeGoalContract?.status === 'active' && !stripped.includes('[GOAL_MODE_CONTRACT')
          ? `${stripped}${buildGoalContractWireAppendix(activeGoalContract, {
              hasWorktree: Boolean(task.worktreePath),
            })}`
          : stripped;
    }
    const visiblePrompt = handoffInv.invoked
      ? handoffInv.displayPrompt
      : learnInv.invoked
        ? learnInv.displayPrompt
        : prompt;

    // Auto-title placeholder free-chat & blank-started orchestrator sessions from the user's first message
    const trimmedPrompt = visiblePrompt.trim();
    if (
      !systemEvent && trimmedPrompt &&
      (task.title === '自由对话' ||
        task.title === '新对话' ||
        task.title === '新会话' ||
        task.title === '团队协同编码任务' ||
        task.title === '总控编排会话' ||
        task.title.endsWith(' · 总控编排'))
    ) {
      const firstLine = trimmedPrompt
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (firstLine) {
        const autoTitle = firstLine.slice(0, 48);
        await this.db
          .update(tasks)
          .set({ title: autoTitle, updatedAt: new Date() })
          .where(eq(tasks.id, task.id));
        task = { ...task, title: autoTitle };
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: task.id, title: autoTitle }),
        );
      }
    }

    // If a cross-harness switch was staged in standby mode (待命模式), consume it now with the user's message!
    const staged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    if (staged && staged.targetHarness) {
      const switched = await this.switchExecutor(task, undefined, {
        targetHarness: staged.targetHarness as HarnessKind,
        targetChannelId: staged.targetChannelId ?? null,
        targetModel: staged.targetModel || undefined,
        targetEffort: staged.targetEffort || undefined,
        executionMode: 'execute',
        forceFreshSession: staged.forceFreshSession ?? true,
        followUpPrompt: prompt,
        systemEvent,
        attachments,
        chips,
        collaborationMode: collaborationMode ?? staged.collaborationMode,
        bridgeMcpNames: staged.bridgeMcpNames,
        bridgeSkillSlugs: staged.bridgeSkillSlugs,
        reason: staged.reason || '待命切换后发送新指令',
        actor,
        ip,
        userAgent,
      });
      return { sessionId: switched.sessionId };
    }

    if (!handoffInv.invoked) {
      await this.clearPreparedHandoffIfAny(task).catch(() => {});
    }

    const latest = await this.getLatestSession(task.id);
    if (
      !latest ||
      latest.status === 'failed' ||
      latest.status === 'completed' ||
      latest.status === 'interrupted' ||
      latest.status === 'released'
    ) {
      if (latest?.status === 'released' && this.beforeReattachReleasedTask) {
        await this.beforeReattachReleasedTask(task).catch(() => {});
      }
      const isFirstEverOrchestratorTurn =
        !latest &&
        Boolean(task.teamTemplateId) &&
        task.role === 'orchestrator' &&
        !task.parentTaskId &&
        !handoffInv.invoked &&
        !internalOpts?.wirePromptOverride;
      let effectiveInitialPrompt = wirePrompt;
      if (isFirstEverOrchestratorTurn) {
        const ref =
          task.sourceRefJson && typeof task.sourceRefJson === 'object'
            ? (task.sourceRefJson as Record<string, unknown>)
            : null;
        const bp =
          ref?.workflowBlueprint && typeof ref.workflowBlueprint === 'object'
            ? (ref.workflowBlueprint as OrchestratorWorkflowBlueprint)
            : null;
        effectiveInitialPrompt = await buildTeamOrchestratorInitialPrompt(
          this.teamService,
          task,
          wirePrompt,
          bp,
        );
      }
      const created = await this.startSessionForTask(task, project, {
        initialPrompt: effectiveInitialPrompt,
        deferPrompt: internalOpts?.fromQueue,
        userVisiblePrompt: visiblePrompt,
        attachments,
        resumeThreadId: latest?.externalThreadId ?? undefined,
        parentSessionId: latest?.id,
        chips,
        collaborationMode,
        crossSession,
        systemEvent,
        excludeApprovalId: internalOpts?.excludeApprovalId,
        explicitHandoffFocusArgs: handoffInv.invoked ? handoffInv.focusArgs : undefined,
      });
      return { sessionId: created.id };
    }

    this.cancelIdleAcpReleaseTimer(latest.id);
    this.cancelExtendedAcpTurnWatcher(latest.id);
    const prevAct = this.lastSessionActivity.get(latest.id);
    if (prevAct) {
      prevAct.idleSinceAt = undefined;
      prevAct.postIdleLiveEvents = 0;
    }
    const recordPrompt = () => this.recordUserMessageEvent(task.hostId, task.id, latest.id, visiblePrompt, attachments, {
      chips, worktreePath: task.worktreePath, crossSession, systemEvent,
    });
    if (!systemEvent && !internalOpts?.fromQueue) await recordPrompt();
    if (handoffInv.invoked) {
      await this.markPendingExplicitHandoff(task.id, latest.id, task.harness, handoffInv.focusArgs).catch(() => {});
    }

    try {
      await this.hub.requestHost(
        task.hostId,
        createWSFrame<SessionSendCommand>('session.send', {
          sessionId: latest.id,
          taskId: task.id,
          prompt: wirePrompt,
          attachments,
          ...(collaborationMode ? { collaborationMode } : {}),
        }),
        30_000,
      );
    } catch (sendError) {
      if (systemEvent || internalOpts?.fromQueue) throw sendError;
      // Session process may have exited after Host restart -> stateless resume (FR-HOST-04 / D39)
      const resumed = await this.startSessionForTask(task, project, {
        initialPrompt: wirePrompt,
        userVisiblePrompt: visiblePrompt,
        attachments,
        resumeThreadId: latest.externalThreadId ?? undefined,
        parentSessionId: latest.id,
        chips,
        skipInitialUserEvent: true,
        collaborationMode,
        crossSession,
        systemEvent,
        excludeApprovalId: internalOpts?.excludeApprovalId,
        explicitHandoffFocusArgs: handoffInv.invoked ? handoffInv.focusArgs : undefined,
      });
      return { sessionId: resumed.id };
    }

    if (systemEvent || internalOpts?.fromQueue) await recordPrompt().catch(() => {});
    if (!(await this.isLatestPrimarySession(task.id, latest.id))) return { sessionId: latest.id };
    const [advanced] = await this.db
      .update(sessions)
      .set({ status: 'running' })
      .where(and(eq(sessions.id, latest.id), isNull(sessions.endedAt), eq(sessions.status, latest.status)))
      .returning({ id: sessions.id });
    if (!advanced) return { sessionId: latest.id };
    const reactivateSettled = task.lifecycleState === 'settled';
    await this.db
      .update(tasks)
      .set({
        status: 'running',
        ...(reactivateSettled ? { lifecycleState: 'active' } : {}),
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        status: 'running',
        ...(reactivateSettled ? { lifecycleState: 'active' } : {}),
      }),
    );
    void this.flushSteerableSystemQueueItems(task.id, latest.id, {
      excludeApprovalId: internalOpts?.excludeApprovalId,
    }).catch(() => {});

    await recordAudit(this.db, {
      actor,
      action: 'session.message.sent',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id, length: prompt.length, attachments: attachments?.length ?? 0 },
      ip,
      userAgent,
    }).catch(() => {});

    if (!systemEvent && visiblePrompt?.trim() && !internalOpts?.wirePromptOverride) {
      void this.learningService
        ?.ingestLiveOperationSignal({
          projectId: task.projectId,
          projectName: project.name,
          hostId: task.hostId,
          taskId: task.id,
          sessionId: latest.id,
          harness: task.harness,
          model: task.model,
          text: visiblePrompt,
        })
        .catch(() => {});
    }

    return { sessionId: latest.id };
  }

  async interruptTask(task: TaskRow, actor: string, expectedSessionId?: string): Promise<void> {
    const latest = await this.getLatestSession(task.id);
    if (expectedSessionId && latest?.id !== expectedSessionId) return;
    if (!latest) {
      const now = new Date();
      await expirePendingCliApprovals(this.db, this.hub, { taskId: task.id }, '已失效（任务已手动中断）', now);
      if (
        (task.status === 'running' || task.status === 'waiting_approval') &&
        !(await this.hasPendingBlockingApproval(task.id))
      ) {
        await this.db
          .update(tasks)
          .set({ status: 'review', updatedAt: now })
          .where(eq(tasks.id, task.id));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: task.id, status: 'review' }),
        );
      }
      return;
    }

    this.clearSessionTimers(latest.id);

    await this.hub
      .requestHost(
        task.hostId,
        createWSFrame<SessionInterruptCommand>('session.interrupt', {
          sessionId: latest.id,
          taskId: task.id,
        }),
        10_000,
      )
      .catch(() => {});

    if (actor && !actor.startsWith('system')) {
      void this.learningService
        ?.ingestLiveOperationSignal({
          projectId: task.projectId,
          hostId: task.hostId,
          taskId: task.id,
          sessionId: latest.id,
          harness: task.harness,
          model: task.model,
          text: '用户主动中断当前运行中的任务以调整方向',
          signalTypeOverride: 'interrupt_redirect',
        })
        .catch(() => {});
    }

    const hostOnline = this.hub.isHostOnline(task.hostId);
    const closedOnHost =
      hostOnline && this.hub.hasHostCapability(task.hostId, 'session.release_lock');
    if (closedOnHost) {
      await this.hub
        .requestHost(
          task.hostId,
          createWSFrame<SessionCloseCommand>('session.close', {
            sessionId: latest.id,
            taskId: task.id,
            reason: 'user_interrupted',
          }),
          5_000,
        )
        .catch(() => {});
    }

    const now = new Date();
    await this.db
      .update(sessions)
      .set(closedOnHost ? { status: 'interrupted', endedAt: now } : { status: 'interrupted' })
      .where(eq(sessions.id, latest.id));
    await expirePendingCliApprovals(this.db, this.hub, { taskId: task.id }, '已失效（任务已手动中断）', now);
    if (!await this.isLatestPrimarySession(task.id, latest.id)) return;
    const keepWaitingMcpGate =
      task.status === 'waiting_approval' && (await this.hasPendingBlockingApproval(task.id));
    if (!keepWaitingMcpGate) {
      await this.db
        .update(tasks)
        .set({ status: 'review', updatedAt: now })
        .where(eq(tasks.id, task.id));
      this.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId: task.id, status: 'review' }),
      );
    }
    await this.recordSessionWatermark(task.id, latest.id);
    await this.usageService?.recordEstimatedTurnIfMissing(task.hostId, task.id, latest.id).catch(() => {});
    await this.pauseQueuedItems(task.id);

    await recordAudit(this.db, {
      actor,
      action: 'session.interrupted',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id },
    });
  }

  async releaseTaskSession(
    task: TaskRow,
    actor: string,
    reason:
      | 'user_requested'
      | 'task_settled'
      | 'task_cancelled'
      | 'task_finished'
      | 'task_archived' = 'user_requested',
    ip?: string,
    userAgent?: string,
  ): Promise<{
    ok: true;
    released: boolean;
    alreadyReleased?: boolean;
    sessionId?: string;
    releasedCount?: number;
  }> {
    if (reason === 'task_cancelled') {
      // Task cancellation owns every pending approval for the task,
      // regardless of session or category, or whether a latest session still exists.
      await this.expireCancelledTaskApprovals(task.id);
    }

    const latest = await this.getLatestSession(task.id);
    if (!latest || latest.status === 'released' || latest.endedAt != null) {
      if (reason === 'task_cancelled') {
        await this.expireCancelledTaskApprovals(task.id);
      } else if (latest) {
        await this.expireReleasedSessionApprovals(task.id, latest.id);
      }
      return { ok: true, released: false, alreadyReleased: true, sessionId: latest?.id };
    }

    if (reason === 'user_requested' && (latest.status === 'running' || latest.status === 'starting')) {
      throw Object.assign(new Error('当前回复正在生成中，请先点击「中断」后再释放本地会话锁。'), {
        status: 409,
      });
    }

    const hostOnline = this.hub.isHostOnline(task.hostId);
    if (!hostOnline) {
      if (reason === 'user_requested') {
        throw Object.assign(new Error('宿主机当前离线，无法远程释放本地会话锁。'), { status: 503 });
      }
      const now = new Date();
      await this.db
        .update(sessions)
        .set({ status: 'released', endedAt: now })
        .where(eq(sessions.id, latest.id));
      if (reason === 'task_cancelled') {
        await this.expireCancelledTaskApprovals(task.id, now);
      } else {
        await this.expireReleasedSessionApprovals(task.id, latest.id, now);
      }
      return { ok: true, released: false, sessionId: latest.id };
    }

    if (!this.hub.hasHostCapability(task.hostId, 'session.release_lock')) {
      if (reason === 'user_requested') {
        throw Object.assign(
          new Error(
            '当前宿主机运行的 cc-host 版本较旧，不支持远程释放会话锁；请升级宿主机 cc-host 至 v0.3.9+（或重启 cc-host）后即可一键交还本地 Codex。',
          ),
          { status: 409 },
        );
      }
      if (reason === 'task_cancelled') {
        const now = new Date();
        await this.db
          .update(sessions)
          .set({ status: 'released', endedAt: now })
          .where(eq(sessions.id, latest.id));
        await this.expireCancelledTaskApprovals(task.id, now);
        return { ok: true, released: false, sessionId: latest.id };
      }
      return { ok: true, released: false, sessionId: latest.id };
    }

    this.clearSessionTimers(latest.id);
    let resp: {
      released?: boolean;
      alreadyClosed?: boolean;
      releasedCount?: number;
    };
    try {
      resp = await this.hub.requestHost<{
        released?: boolean;
        alreadyClosed?: boolean;
        releasedCount?: number;
      }>(
        task.hostId,
        createWSFrame<SessionCloseCommand>('session.close', {
          sessionId: latest.id,
          taskId: task.id,
          reason,
        }),
        10_000,
      );
    } catch (err) {
      if (reason !== 'task_cancelled') throw err;
      resp = { released: false, alreadyClosed: false, releasedCount: 0 };
    }

    const now = new Date();
    await this.db
      .update(sessions)
      .set({ status: 'released', endedAt: now })
      .where(eq(sessions.id, latest.id));
    if (reason === 'task_cancelled') {
      await this.expireCancelledTaskApprovals(task.id, now);
    } else {
      await this.expireReleasedSessionApprovals(task.id, latest.id, now);
    }

    const releasedCount = resp.releasedCount ?? (resp.alreadyClosed ? 0 : 1);
    if (releasedCount > 0) {
      await this.updateHostActiveSessionsHint(task.hostId, (prev) => Math.max(0, prev - releasedCount));
    }

    await recordAudit(this.db, {
      actor,
      action: 'session.lock.released',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id, reason, releasedCount },
      ip,
      userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        sessionId: latest.id,
        sessionStatus: 'released',
        releaseReason: reason,
      }),
    );

    return {
      ok: true,
      released: Boolean(resp.released || !resp.alreadyClosed),
      alreadyReleased: Boolean(resp.alreadyClosed),
      sessionId: latest.id,
      releasedCount,
    };
  }

  /**
   * Closes EVERY open session for a task — including side-channel roles such as
   * `project_optimizer` that `getLatestSession` filters out — before worktree
   * verification or disposal. On Windows NTFS this is essential so live CLI
   * processes (`agy.exe` / `codex` / `droid`) release their `cwd` handle on the
   * worktree directory prior to `git worktree remove --force`.
   */
  async closeAllSessionsForTask(
    taskId: string,
    hostId: string,
    reason = 'task_finished',
  ): Promise<number> {
    const openSessions = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.taskId, taskId), isNull(sessions.endedAt)))
      .orderBy(desc(sessions.startedAt));
    if (openSessions.length === 0) {
      await this.expireReleasedSessionApprovals(taskId);
      return 0;
    }

    const hostOnline = this.hub.isHostOnline(hostId);
    const supportsSessionClose =
      hostOnline && this.hub.hasHostCapability(hostId, 'session.release_lock');
    const now = new Date();
    let closedCount = 0;

    for (const s of openSessions) {
      this.clearSessionTimers(s.id);
      if (!isSideChannelSessionRole(s.role)) {
        await this.recordSessionWatermark(taskId, s.id).catch(() => {});
      }
      const isAlreadyTerminal =
        s.status === 'failed' ||
        s.status === 'interrupted' ||
        s.status === 'completed' ||
        s.status === 'released';
      if (supportsSessionClose) {
        await this.hub
          .requestHost(
            hostId,
            createWSFrame<SessionCloseCommand>('session.close', {
              sessionId: s.id,
              taskId,
              reason,
            }),
            8_000,
          )
          .catch(() => {});
        closedCount++;
      } else if (hostOnline && !isAlreadyTerminal && s.status !== 'idle') {
        await this.hub
          .requestHost(
            hostId,
            createWSFrame<SessionInterruptCommand>('session.interrupt', {
              sessionId: s.id,
              taskId,
            }),
            4_000,
          )
          .catch(() => {});
      }
      const nextStatus = isAlreadyTerminal
        ? s.status
        : s.status === 'idle'
          ? 'released'
          : 'interrupted';
      await this.db
        .update(sessions)
        .set({
          status: nextStatus,
          endedAt: now,
        })
        .where(eq(sessions.id, s.id));
      await expirePendingCliApprovals(
        this.db, this.hub, { taskId, sessionId: s.id }, '已失效（宿主机会话已释放）', now,
      );
    }
    await settleWaitingApprovalTask(this.db, this.hub, taskId, 'review', now);
    if (closedCount > 0) {
      await this.updateHostActiveSessionsHint(hostId, (prev) => Math.max(0, prev - closedCount));
    }
    return closedCount;
  }

  private async updateHostActiveSessionsHint(
    hostId: string,
    computeNext: (prev: number) => number,
  ): Promise<void> {
    try {
      const [h] = await this.db
        .select({ metricsJson: hosts.metricsJson })
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      if (!h) return;
      const metrics = { ...((h.metricsJson ?? {}) as Record<string, unknown>) };
      const prev = typeof metrics.activeSessions === 'number' ? metrics.activeSessions : 0;
      const next = Math.max(0, computeNext(prev));
      if (next === prev) return;
      metrics.activeSessions = next;
      await this.db.update(hosts).set({ metricsJson: metrics }).where(eq(hosts.id, hostId));
    } catch {
      // Best-effort UI hint; next host.heartbeat restores ground truth.
    }
  }

  async releaseIdleHostSessions(
    hostId: string,
    actor: string,
    harness?: HarnessKind,
    ip?: string,
    userAgent?: string,
  ): Promise<{
    ok: true;
    releasedCount: number;
    releasedSessionIds: string[];
    skippedBusyCount: number;
  }> {
    if (!this.hub.isHostOnline(hostId)) {
      throw Object.assign(new Error('宿主机当前离线，无法释放空闲会话锁。'), { status: 503 });
    }
    if (!this.hub.hasHostCapability(hostId, 'session.release_lock')) {
      throw Object.assign(
        new Error(
          '当前宿主机运行的 cc-host 版本较旧，不支持远程释放空闲会话锁；请升级至 v0.3.9+ 或重启 cc-host。',
        ),
        { status: 409 },
      );
    }

    const resp = await this.hub.requestHost<{
      releasedCount?: number;
      releasedSessionIds?: string[];
      skippedBusyCount?: number;
    }>(
      hostId,
      createWSFrame<SessionCloseCommand>('session.close', {
        idleOnly: true,
        ...(harness ? { harness } : {}),
        reason: 'idle_cleanup',
      }),
      12_000,
    );

    const releasedSessionIds = Array.isArray(resp.releasedSessionIds) ? resp.releasedSessionIds : [];
    for (const sid of releasedSessionIds) {
      this.clearSessionTimers(sid);
    }
    const now = new Date();
    const affectedTaskIds = new Set<string>();
    if (releasedSessionIds.length > 0) {
      const rows = await this.db
        .select({ id: sessions.id, taskId: sessions.taskId })
        .from(sessions)
        .where(inArray(sessions.id, releasedSessionIds));
      for (const r of rows) affectedTaskIds.add(r.taskId);
      await this.db
        .update(sessions)
        .set({ status: 'released', endedAt: now })
        .where(inArray(sessions.id, releasedSessionIds));
      await expirePendingCliApprovals(
        this.db, this.hub, { sessionIds: releasedSessionIds }, '已失效（宿主机会话已释放）', now,
      );
      for (const taskId of affectedTaskIds) {
        await settleWaitingApprovalTask(this.db, this.hub, taskId, 'review', now);
      }
    }

    const releasedCount = resp.releasedCount ?? releasedSessionIds.length;
    const skippedBusyCount = resp.skippedBusyCount ?? 0;
    if (releasedCount > 0) {
      await this.updateHostActiveSessionsHint(hostId, (prev) =>
        harness ? Math.max(0, prev - releasedCount) : skippedBusyCount,
      );
    }

    await recordAudit(this.db, {
      actor,
      action: 'host.idle_sessions.released',
      targetType: 'host',
      targetId: hostId,
      detail: {
        harness: harness ?? 'all',
        releasedCount,
        skippedBusyCount,
      },
      ip,
      userAgent,
    });

    for (const taskId of affectedTaskIds) {
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId,
          sessionStatus: 'released',
          releaseReason: 'idle_cleanup',
        }),
      );
    }

    return {
      ok: true,
      releasedCount,
      releasedSessionIds,
      skippedBusyCount,
    };
  }

  async searchFiles(task: TaskRow, query: string, limit = 20): Promise<WorktreeFileMatch[]> {
    let root = task.worktreePath?.trim() || '';
    if (!root) {
      const [proj] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .limit(1);
      root = proj?.repoPath?.trim() || '';
    }
    if (!root) return [];
    return searchHostWorkspaceFiles(this.hub, task.hostId, root, query, limit);
  }

  async recordSessionWatermark(taskId: string, sessionId: string): Promise<void> {
    const [evs, sesRows] = await Promise.all([
      this.db
        .select({ id: hostEvents.id, createdAt: hostEvents.createdAt })
        .from(hostEvents)
        .where(eq(hostEvents.taskId, taskId))
        .orderBy(asc(hostEvents.createdAt)),
      this.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1),
    ]);
    await this.db
      .update(sessions)
      .set({ lastSeenEventSeq: evs.length })
      .where(eq(sessions.id, sessionId));

    const ses = sesRows[0];
    if (ses && !isSideChannelSessionRole(ses.role) && ses.externalThreadId) {
      const lastEv = evs[evs.length - 1];
      await this.updateTaskHarnessAnchor(taskId, ses.harness, {
        channelId: ses.channelId,
        role: ses.role,
        externalThreadId: ses.externalThreadId,
        lastSeenEventId: lastEv?.id ?? null,
        captureSnapshot: true,
        model: ses.model,
        effort: ses.effort,
      }).catch(() => {});
    }
  }

  private async listFactorySubscriptionChannelIds(): Promise<Set<string>> {
    try {
      const rows = await this.db
        .select({ id: modelChannels.id })
        .from(modelChannels)
        .where(eq(modelChannels.wireProtocol, 'factory_subscription'));
      return new Set(rows.map((r) => r.id));
    } catch {
      return new Set();
    }
  }

  async updateTaskHarnessAnchor(
    taskId: string,
    harness: string,
    patch: {
      channelId?: string | null;
      role?: string | null;
      externalThreadId?: string | null;
      lastSeenEventId?: string | null;
      captureSnapshot?: boolean;
      model?: string;
      effort?: string;
      bridgedMcps?: string[];
      bridgedSkills?: string[];
    },
  ): Promise<void> {
    if (isSideChannelSessionRole(patch.role)) return;
    const bareKey = harness.trim().toLowerCase();
    if (!bareKey) return;

    const prevChain = this.anchorUpdateLocks.get(taskId) ?? Promise.resolve();
    const run = prevChain
      .catch(() => {})
      .then(() => this.applyTaskHarnessAnchorUpdate(taskId, harness, patch));
    this.anchorUpdateLocks.set(taskId, run);
    try {
      await run;
    } finally {
      if (this.anchorUpdateLocks.get(taskId) === run) {
        this.anchorUpdateLocks.delete(taskId);
      }
    }
  }

  private async applyTaskHarnessAnchorUpdate(
    taskId: string,
    harness: string,
    patch: {
      channelId?: string | null;
      role?: string | null;
      externalThreadId?: string | null;
      lastSeenEventId?: string | null;
      captureSnapshot?: boolean;
      model?: string;
      effort?: string;
      bridgedMcps?: string[];
      bridgedSkills?: string[];
    },
  ): Promise<void> {
    const bareKey = harness.trim().toLowerCase();
    const compositeKey = buildHarnessAnchorKey(harness, patch.channelId);
    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!taskRow) return;

    const anchors: Record<string, HarnessThreadAnchor> = {
      ...((taskRow.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {}),
    };
    const prev = lookupHarnessAnchor(anchors, harness, patch.channelId) ?? undefined;
    const extId = patch.externalThreadId?.trim() || prev?.externalThreadId || '';
    if (!extId) return;

    const nowIso = new Date().toISOString();
    let lastSeenEventId = prev?.lastSeenEventId ?? null;
    if (patch.lastSeenEventId !== undefined) {
      lastSeenEventId = patch.lastSeenEventId;
    } else if (!prev) {
      const [latestEv] = await this.db
        .select({ id: hostEvents.id })
        .from(hostEvents)
        .where(eq(hostEvents.taskId, taskId))
        .orderBy(desc(hostEvents.createdAt))
        .limit(1);
      if (latestEv) lastSeenEventId = latestEv.id;
    }

    let workspaceSnapshot = prev?.workspaceSnapshot;
    if (patch.captureSnapshot && taskRow.worktreePath) {
      const freshSnap = await captureHostWorkspaceSnapshot(this.hub, taskRow.hostId, taskRow.worktreePath);
      if (freshSnap) workspaceSnapshot = freshSnap;
    }

    // Seamlessly upgrade legacy bare native key to `${harness}::native`
    if (!patch.channelId?.trim() && bareKey !== compositeKey && bareKey in anchors) {
      delete anchors[bareKey];
    }

    const nextBridgedMcps = patch.bridgedMcps !== undefined ? patch.bridgedMcps : prev?.bridgedMcps;
    const nextBridgedSkills = patch.bridgedSkills !== undefined ? patch.bridgedSkills : prev?.bridgedSkills;

    anchors[compositeKey] = {
      externalThreadId: extId,
      lastSeenEventId,
      lastSeenTimestamp: nowIso,
      ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
      ...(patch.model ? { model: patch.model } : prev?.model ? { model: prev.model } : {}),
      ...(patch.effort ? { effort: patch.effort } : prev?.effort ? { effort: prev.effort } : {}),
      ...(nextBridgedMcps && nextBridgedMcps.length > 0 ? { bridgedMcps: nextBridgedMcps } : {}),
      ...(nextBridgedSkills && nextBridgedSkills.length > 0 ? { bridgedSkills: nextBridgedSkills } : {}),
      updatedAt: nowIso,
    };

    await this.db
      .update(tasks)
      .set({ harnessAnchorsJson: anchors, updatedAt: new Date() })
      .where(eq(tasks.id, taskId));
  }

  /**
   * Explicitly closes all open/idle primary CLI sessions for a task (via `session.close`,
   * falling back to `session.interrupt` on legacy hosts) after persisting watermarks and
   * workspace snapshots. Prevents Codex active-writer lock collisions and stateful MCP
   * single-instance lock leaks across rapid cross-harness switches and rewinds.
   */
  private async teardownPriorTaskSessions(
    task: TaskRow,
    _actor: string,
    opts?: { excludeSessionId?: string; reason?: string },
  ): Promise<void> {
    const openSessions = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.taskId, task.id), isNull(sessions.endedAt)))
      .orderBy(desc(sessions.startedAt));

    const targets = openSessions.filter(
      (s) => !isSideChannelSessionRole(s.role) && s.id !== opts?.excludeSessionId,
    );
    if (targets.length === 0) return;

    const hostOnline = this.hub.isHostOnline(task.hostId);
    const supportsSessionClose = hostOnline && this.hub.hasHostCapability(task.hostId, 'session.release_lock');
    const now = new Date();

    for (const s of targets) {
      this.clearSessionTimers(s.id);
      await this.recordSessionWatermark(task.id, s.id).catch(() => {});
      const isAlreadyTerminal =
        s.status === 'failed' ||
        s.status === 'interrupted' ||
        s.status === 'completed' ||
        s.status === 'released';
      if (supportsSessionClose) {
        try {
          await this.hub.requestHost(
            task.hostId,
            createWSFrame<SessionCloseCommand>('session.close', {
              sessionId: s.id,
              taskId: task.id,
              reason: opts?.reason || 'executor_switch',
            }),
            5_000,
          );
        } catch {
          if (!isAlreadyTerminal && s.status !== 'idle') {
            await this.hub
              .requestHost(
                task.hostId,
                createWSFrame<SessionInterruptCommand>('session.interrupt', {
                  sessionId: s.id,
                  taskId: task.id,
                }),
                3_000,
              )
              .catch(() => {});
          }
        }
      } else if (hostOnline && !isAlreadyTerminal && s.status !== 'idle') {
        await this.hub
          .requestHost(
            task.hostId,
            createWSFrame<SessionInterruptCommand>('session.interrupt', {
              sessionId: s.id,
              taskId: task.id,
            }),
            3_000,
          )
          .catch(() => {});
      }
      const nextStatus = isAlreadyTerminal
        ? s.status
        : s.status === 'idle'
          ? 'released'
          : 'interrupted';
      await this.db
        .update(sessions)
        .set({
          status: nextStatus,
          endedAt: now,
        })
        .where(eq(sessions.id, s.id));
      await expirePendingCliApprovals(
        this.db, this.hub, { taskId: task.id, sessionId: s.id },
        opts?.reason === 'executor_switch' ? 'superseded_by_executor_switch' : '已失效（宿主机会话已释放）',
        now,
      );
    }
  }

  private async expireReleasedSessionApprovals(taskId: string, sessionId?: string, now = new Date()) {
    await expirePendingCliApprovals(
      this.db,
      this.hub,
      sessionId ? { taskId, sessionId } : { taskId },
      '已失效（宿主机会话已释放）',
      now,
    );
    await settleWaitingApprovalTask(this.db, this.hub, taskId, 'review', now);
  }

  private async expireCancelledTaskApprovals(taskId: string, now = new Date()) {
    const note = '已失效（宿主机会话已释放）';
    const expired = await this.db
      .update(approvals)
      .set({ status: 'denied', decisionNote: note, resolvedAt: now })
      .where(and(eq(approvals.taskId, taskId), eq(approvals.status, 'pending')))
      .returning({
        id: approvals.id,
        taskId: approvals.taskId,
        sessionId: approvals.sessionId,
      });
    for (const row of expired) {
      this.hub.broadcastToClients(
        createWSFrame('approval.updated', {
          approvalId: row.id,
          taskId: row.taskId,
          sessionId: row.sessionId,
          status: 'denied',
          decision: 'deny',
          note,
          decisionNote: note,
        }),
      );
    }
    await settleWaitingApprovalTask(this.db, this.hub, taskId, 'review', now);
  }

  private async supersedePendingApprovals(taskId: string): Promise<void> {
    await expirePendingCliApprovals(this.db, this.hub, { taskId }, 'superseded_by_executor_switch');
  }

  private async recordExecutorMilestoneEvent(
    hostId: string,
    taskId: string,
    sessionId: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const evId = `sev_${crypto.randomUUID().replace(/-/g, '')}`;
    await this.db.insert(hostEvents).values({
      id: evId,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'status',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        id: evId,
        seq: virtualSeq,
        hostId,
        sessionId,
        taskId,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload,
      }),
    );
  }

  private async withTaskQueueLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queueOpLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.queueOpLocks.set(taskId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.queueOpLocks.get(taskId) === chained) {
        this.queueOpLocks.delete(taskId);
      }
    }
  }

  private async ensureQueueRevisionLocked(taskId: string): Promise<number> {
    const cached = this.queueRevisionByTask.get(taskId);
    if (cached !== undefined) return cached;
    const rows = await this.db
      .select({ updatedAt: threadQueueItems.updatedAt })
      .from(threadQueueItems)
      .where(eq(threadQueueItems.taskId, taskId))
      .orderBy(desc(threadQueueItems.updatedAt))
      .limit(1);
    const rawUpdatedAt = rows[0]?.updatedAt;
    const latestMs =
      rawUpdatedAt instanceof Date
        ? rawUpdatedAt.getTime()
        : rawUpdatedAt
          ? Date.parse(String(rawUpdatedAt))
          : 0;
    const initial = Number.isFinite(latestMs) && latestMs > 0 ? Math.floor(latestMs) : 0;
    this.queueRevisionByTask.set(taskId, initial);
    return initial;
  }

  private async advanceQueueRevisionLocked(taskId: string): Promise<{ revision: number; now: Date }> {
    const current = await this.ensureQueueRevisionLocked(taskId);
    const next = Math.max(current + 1, Date.now());
    this.queueRevisionByTask.set(taskId, next);
    return { revision: next, now: new Date(next) };
  }

  private async listQueueLocked(
    taskId: string,
    opts?: { includeSystem?: boolean },
  ): Promise<ThreadQueueItemPayload[]> {
    const rows = await this.db
      .select()
      .from(threadQueueItems)
      .where(
        and(
          eq(threadQueueItems.taskId, taskId),
          sql`(${threadQueueItems.status} in ('queued', 'paused') or
            (${threadQueueItems.status} = 'promoted' and jsonb_exists(${threadQueueItems.metaJson}, 'promotionPending')))`,
        ),
      )
      .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));
    const filtered = opts?.includeSystem ? rows : rows.filter((r) => !isSystemWakeupQueueRow(r));
    return filtered.map((row) => formatQueueRow(row, this.canCloseUnconfirmedPromotion(row)));
  }

  private async readQueueSnapshotLocked(
    taskId: string,
    opts?: { includeSystem?: boolean },
  ): Promise<{ items: ThreadQueueItemPayload[]; paused: boolean; queueRevision: number }> {
    const [items, queueRevision] = await Promise.all([
      this.listQueueLocked(taskId, opts),
      this.ensureQueueRevisionLocked(taskId),
    ]);
    return {
      items,
      paused: items.some((i) => i.status === 'paused'),
      queueRevision,
    };
  }

  private async broadcastQueueUpdateLocked(
    taskId: string,
    revision: number,
  ): Promise<{ items: ThreadQueueItemPayload[]; paused: boolean; queueRevision: number }> {
    const items = await this.listQueueLocked(taskId);
    const paused = items.some((i) => i.status === 'paused');
    this.hub.broadcastToClients(
      createWSFrame<ThreadQueueUpdatedEvent & { revision: number }>('thread.queue.updated', {
        taskId,
        revision,
        paused,
        items,
      }),
    );
    return { items, paused, queueRevision: revision };
  }

  async getQueueSnapshot(
    taskId: string,
    opts?: { includeSystem?: boolean },
  ): Promise<{ items: ThreadQueueItemPayload[]; paused: boolean; queueRevision: number }> {
    return this.withTaskQueueLock(taskId, () => this.readQueueSnapshotLocked(taskId, opts));
  }

  async listQueue(
    taskId: string,
    opts?: { includeSystem?: boolean },
  ): Promise<ThreadQueueItemPayload[]> {
    return this.withTaskQueueLock(taskId, () => this.listQueueLocked(taskId, opts));
  }

  async hasQueuedAcceptanceRequest(taskId: string): Promise<boolean> {
    return this.withTaskQueueLock(taskId, async () => {
      const rows = await this.db
        .select({ metaJson: threadQueueItems.metaJson })
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')));
      return rows.some((row) => {
        const meta =
          row.metaJson && typeof row.metaJson === 'object'
            ? (row.metaJson as Record<string, unknown>)
            : null;
        const cross = meta?.crossSession;
        return (
          Boolean(cross) &&
          typeof cross === 'object' &&
          (cross as Record<string, unknown>).kind === 'acceptance_request'
        );
      });
    });
  }

  private pendingBlockingApprovalQuery(taskId: string, excludeApprovalId?: string) {
    return this.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.taskId, taskId),
          eq(approvals.status, 'pending'),
          ne(approvals.category, 'optimization_review'),
          excludeApprovalId ? ne(approvals.id, excludeApprovalId) : undefined,
        ),
      )
      .limit(1);
  }

  async hasPendingBlockingApproval(taskId: string, excludeApprovalId?: string): Promise<boolean> {
    const [row] = await this.pendingBlockingApprovalQuery(taskId, excludeApprovalId);
    return Boolean(row);
  }

  async isTaskActivelyBusy(taskId: string): Promise<boolean> {
    const [[task], taskSessions, [pendingApproval]] = await Promise.all([
      this.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).limit(1),
      this.db
        .select({ status: sessions.status, role: sessions.role, endedAt: sessions.endedAt })
        .from(sessions)
        .where(eq(sessions.taskId, taskId))
        .orderBy(desc(sessions.startedAt))
        .limit(10),
      this.db
        .select({ id: approvals.id })
        .from(approvals)
        .where(
          and(
            eq(approvals.taskId, taskId),
            eq(approvals.status, 'pending'),
            ne(approvals.category, 'optimization_review'),
          ),
        )
        .limit(1),
    ]);
    if (pendingApproval) return true;
    if (task && (task.status === 'waiting_approval' || task.status === 'plan_review')) {
      return true;
    }
    const latestPrimary = taskSessions.find((s) => !isSideChannelSessionRole(s.role));
    if (
      latestPrimary &&
      latestPrimary.endedAt == null &&
      (latestPrimary.status === 'running' ||
        latestPrimary.status === 'starting' ||
        latestPrimary.status === 'waiting_approval')
    ) {
      return true;
    }
    return false;
  }

  async enqueueMessage(
    taskId: string,
    prompt: string,
    attachments?: AttachmentPayload[],
    chips?: ComposerChipPayload[],
    opts?: {
      forceQueued?: boolean;
      crossSession?: CrossSessionMessageMeta;
      systemEvent?: boolean;
      meta?: Record<string, unknown>;
    },
  ): Promise<{
    queued: true;
    item: ThreadQueueItemPayload;
    items: ThreadQueueItemPayload[];
    queueRevision: number;
  }> {
    return this.withTaskQueueLock(taskId, async () => {
      const existingRows = await this.db
        .select({
          id: threadQueueItems.id,
          position: threadQueueItems.position,
          prompt: threadQueueItems.prompt,
          metaJson: threadQueueItems.metaJson,
          status: threadQueueItems.status,
        })
        .from(threadQueueItems)
        .where(
          and(
            eq(threadQueueItems.taskId, taskId),
            inArray(threadQueueItems.status, ['queued', 'paused']),
          ),
        );
      const maxPos = existingRows.reduce((acc, it) => Math.max(acc, it.position), 0);
      const isPaused = opts?.forceQueued
        ? false
        : existingRows.some((it) => !isSystemWakeupQueueRow(it) && it.status === 'paused');
      const id = `tqi_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      // Only aggregate trusted callbacks that have never been leased to a transport.
      // If MCP has already offered this ID, a new child needs its own receipt.
      const system = Boolean(opts?.systemEvent || opts?.forceQueued);
      const metaJson: Record<string, unknown> = {
        ...(opts?.meta ?? {}),
        ...(system ? { systemEvent: true } : {}),
        ...(opts?.crossSession ? { crossSession: opts.crossSession } : {}),
      };
      if (system && !opts?.crossSession && prompt.trimStart().startsWith('[SUBTASK_EVENT]')) {
        const candidate = existingRows.find(row =>
          row.status === 'queued' && row.metaJson.systemEvent === true && !row.metaJson.claimId &&
          !row.metaJson.crossSession && row.prompt.startsWith('[SUBTASK_EVENT]') &&
          row.prompt.length + prompt.length < 16_000,
        );
        if (candidate) {
          const [merged] = await this.db.update(threadQueueItems)
            .set({ prompt: `${candidate.prompt}\n\n${prompt.trim()}`, updatedAt: now })
            .where(and(eq(threadQueueItems.id, candidate.id), eq(threadQueueItems.taskId, taskId),
              eq(threadQueueItems.status, 'queued'), eq(threadQueueItems.prompt, candidate.prompt),
              sql`${threadQueueItems.metaJson}->>'claimId' IS NULL`)).returning();
          if (merged) {
            const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
            return { queued: true, item: formatQueueRow(merged), items: snapshot.items, queueRevision: snapshot.queueRevision };
          }
        }
      }

      await this.db.insert(threadQueueItems).values({
        id,
        taskId,
        position: maxPos + 1,
        prompt: prompt.trim(),
        attachmentsJson: attachments ?? [],
        chipsJson: chips ?? [],
        metaJson,
        status: isPaused ? 'paused' : 'queued',
        createdAt: now,
        updatedAt: now,
      });

      const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
      const item = snapshot.items.find((x) => x.id === id) ?? {
        id,
        taskId,
        position: maxPos + 1,
        prompt: prompt.trim(),
        status: isPaused ? 'paused' : 'queued',
        chips,
        attachmentCount: attachments?.length ?? 0,
        createdAt: now.toISOString(),
      };
      return { queued: true, item, items: snapshot.items, queueRevision: snapshot.queueRevision };
    });
  }

  async updateQueueItem(
    taskId: string,
    itemId: string,
    patch: {
      prompt?: string;
      position?: number;
      chips?: ComposerChipPayload[];
      status?: 'queued' | 'paused';
      expectedContent?: QueueItemContent;
    },
  ): Promise<{
    item: ThreadQueueItemPayload | null;
    conflict?: 'changed' | 'left_queue';
    items: ThreadQueueItemPayload[];
    queueRevision: number;
  }> {
    return this.withTaskQueueLock(taskId, async () => {
      const target = and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, taskId));
      const pending = inArray(threadQueueItems.status, ['queued', 'paused']);
      const [existing] = await this.db
        .select()
        .from(threadQueueItems)
        .where(and(target, pending))
        .limit(1);
      const editable = existing && !isSystemWakeupQueueRow(existing) &&
        (existing.status === 'queued' || existing.status === 'paused');
      if (!editable || (patch.expectedContent && !queueContentMatches(existing, patch.expectedContent))) {
        const snap = await this.readQueueSnapshotLocked(taskId);
        return {
          item: null,
          items: snap.items,
          queueRevision: snap.queueRevision,
          ...(patch.expectedContent ? { conflict: editable ? 'changed' as const : 'left_queue' as const } : {}),
        };
      }

      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      const updates: Partial<typeof threadQueueItems.$inferInsert> = { updatedAt: now };
      if (typeof patch.prompt === 'string' && patch.prompt.trim()) {
        updates.prompt = patch.prompt.trim();
      }
      if (typeof patch.position === 'number' && Number.isFinite(patch.position)) {
        updates.position = Math.max(1, Math.floor(patch.position));
      }
      if (Array.isArray(patch.chips)) {
        updates.chipsJson = patch.chips;
      }
      if (patch.status === 'queued' || patch.status === 'paused') {
        updates.status = patch.status;
      }

      const [updated] = await this.db
        .update(threadQueueItems)
        .set(updates)
        .where(and(
          target,
          eq(threadQueueItems.status, existing.status),
          patch.expectedContent ? eq(threadQueueItems.prompt, existing.prompt) : undefined,
          patch.expectedContent ? eq(threadQueueItems.chipsJson, existing.chipsJson) : undefined,
        ))
        .returning({ id: threadQueueItems.id });
      if (!updated && patch.expectedContent) {
        const snap = await this.readQueueSnapshotLocked(taskId);
        return {
          item: null,
          items: snap.items,
          queueRevision: snap.queueRevision,
          conflict: snap.items.some((item) => item.id === itemId) ? 'changed' : 'left_queue',
        };
      }

      const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
      return {
        item: snapshot.items.find((x) => x.id === itemId) ?? null,
        items: snapshot.items,
        queueRevision: snapshot.queueRevision,
      };
    });
  }

  async unpauseSubtaskEventQueueItems(taskId: string): Promise<number> {
    return this.withTaskQueueLock(taskId, async () => {
      const paused = await this.db
        .select({
          id: threadQueueItems.id,
          prompt: threadQueueItems.prompt,
          metaJson: threadQueueItems.metaJson,
        })
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'paused')));
      const ids = paused.filter((r) => isSystemWakeupQueueRow(r)).map((r) => r.id);
      if (ids.length === 0) return 0;
      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      await this.db
        .update(threadQueueItems)
        .set({ status: 'queued', updatedAt: now })
        .where(and(inArray(threadQueueItems.id, ids), eq(threadQueueItems.status, 'paused')));
      await this.broadcastQueueUpdateLocked(taskId, revision);
      return ids.length;
    });
  }

  private async hasQueuedSystemWakeupItems(taskId: string): Promise<boolean> {
    const queued = await this.db
      .select({
        id: threadQueueItems.id,
        prompt: threadQueueItems.prompt,
        metaJson: threadQueueItems.metaJson,
      })
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')));
    return queued.some((r) => isSystemWakeupQueueRow(r));
  }

  async deleteQueueItem(taskId: string, itemId: string) {
    return this.removeUserQueueItems(taskId, itemId);
  }

  async clearUserQueueItems(taskId: string) {
    return this.removeUserQueueItems(taskId);
  }

  private async removeUserQueueItems(
    taskId: string,
    itemId?: string,
  ): Promise<{ items: ThreadQueueItemPayload[]; queueRevision: number; undo?: QueueRemovalReceipt }> {
    return this.withTaskQueueLock(taskId, async () => {
      const pending = and(
        eq(threadQueueItems.taskId, taskId),
        inArray(threadQueueItems.status, ['queued', 'paused']),
      );
      const rows = await this.db.select({
        id: threadQueueItems.id, prompt: threadQueueItems.prompt, metaJson: threadQueueItems.metaJson,
      }).from(threadQueueItems)
        .where(and(pending, itemId === undefined ? undefined : eq(threadQueueItems.id, itemId)));
      const userIds = rows.filter((row) => !isSystemWakeupQueueRow(row)).map((row) => row.id);
      if (!userIds.length) return this.readQueueSnapshotLocked(taskId);
      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      const id = crypto.randomUUID();
      const expiresAt = Date.now() + QUEUE_UNDO_WINDOW_MS;
      const changed = await this.db.update(threadQueueItems)
        .set({
          status: 'cancelled',
          updatedAt: now,
          metaJson: sql`${threadQueueItems.metaJson} || jsonb_build_object('queueRemoval', jsonb_build_object(
            'id', ${id}::text, 'expiresAt', ${expiresAt}::bigint, 'priorStatus', ${threadQueueItems.status},
            'clear', ${itemId === undefined}::boolean
          ))`,
        })
        .where(and(pending, inArray(threadQueueItems.id, userIds)))
        .returning({ id: threadQueueItems.id });
      if (!changed.length) return this.readQueueSnapshotLocked(taskId);
      const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
      return {
        ...snapshot,
        undo: { id, expiresAt, remainingMs: Math.max(0, expiresAt - Date.now()), count: changed.length },
      };
    });
  }

  async undoQueueRemoval(
    taskId: string,
    removalId: string,
  ): Promise<{ items: ThreadQueueItemPayload[]; queueRevision: number; restored: number }> {
    return this.withTaskQueueLock(taskId, async () => {
      const batch = and(
        eq(threadQueueItems.taskId, taskId),
        sql`${threadQueueItems.metaJson}->'queueRemoval'->>'id' = ${removalId}`,
      );
      const restored = await this.db.transaction(async (tx) => {
        const columns = {
          id: threadQueueItems.id,
          prompt: threadQueueItems.prompt,
          position: threadQueueItems.position,
          status: threadQueueItems.status,
          metaJson: threadQueueItems.metaJson,
        };
        const rows = await tx.select(columns).from(threadQueueItems).where(batch)
          .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt), asc(threadQueueItems.id))
          .for('update');
        const removed = rows.map((row) => ({
          ...row, removal: row.metaJson.queueRemoval as QueueRemovalMarker,
        }));
        if (!removed.length || removed.some((row) => row.status !== 'cancelled' ||
            isSystemWakeupQueueRow(row) || row.removal.expiresAt <= Date.now() ||
            !['queued', 'paused'].includes(row.removal.priorStatus))) return 0;

        const active = (await tx.select(columns).from(threadQueueItems).where(and(
          eq(threadQueueItems.taskId, taskId),
          inArray(threadQueueItems.status, ['queued', 'paused']),
        )).orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt), asc(threadQueueItems.id))
          .for('update')).filter((row) => !isSystemWakeupQueueRow(row));
        const paused = active.some((row) => row.status === 'paused');
        const removedById = new Map(removed.map((row) => [row.id, row]));
        // Insert into the latest order without reverting changes to surviving items.
        const ordered = [...active];
        for (const row of removed) {
          const at = row.removal.clear
            ? ordered.findIndex((entry) => !removedById.has(entry.id))
            : ordered.findIndex((entry) => entry.position >= row.position);
          ordered.splice(at === -1 ? ordered.length : at, 0, row);
        }
        const { now } = await this.advanceQueueRevisionLocked(taskId);
        for (const [index, row] of ordered.entries()) {
          const position = index + 1;
          const original = removedById.get(row.id);
          if (original) {
            const { queueRemoval: _, ...metaJson } = original.metaJson;
            await tx.update(threadQueueItems).set({
              status: paused ? 'paused' : original.removal.priorStatus,
              position, updatedAt: now, metaJson,
            }).where(and(batch, eq(threadQueueItems.id, row.id), eq(threadQueueItems.status, 'cancelled')));
          } else if (row.position !== position) {
            await tx.update(threadQueueItems).set({ position, updatedAt: now }).where(and(
              eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.id, row.id),
              inArray(threadQueueItems.status, ['queued', 'paused']),
            ));
          }
        }
        return removed.length;
      });
      const snapshot = restored
        ? await this.broadcastQueueUpdateLocked(taskId, await this.ensureQueueRevisionLocked(taskId))
        : await this.readQueueSnapshotLocked(taskId);
      return { ...snapshot, restored };
    });
  }

  async markQueueItemDispatched(
    taskId: string,
    itemId: string,
  ): Promise<{ items: ThreadQueueItemPayload[]; queueRevision: number }> {
    return this.withTaskQueueLock(taskId, async () => {
      const [existing] = await this.db
        .select({ id: threadQueueItems.id, status: threadQueueItems.status })
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, taskId)))
        .limit(1);
      if (!existing || existing.status === 'dispatched' || existing.status === 'cancelled') {
        const snap = await this.readQueueSnapshotLocked(taskId);
        return { items: snap.items, queueRevision: snap.queueRevision };
      }
      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      await this.db
        .update(threadQueueItems)
        .set({ status: 'dispatched', updatedAt: now })
        .where(and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, taskId)));
      const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
      return { items: snapshot.items, queueRevision: snapshot.queueRevision };
    });
  }

  async reorderQueueItems(
    taskId: string,
    orderedIds: string[],
    expectedRevision?: number,
  ): Promise<{ items: ThreadQueueItemPayload[]; queueRevision: number; conflict?: true }> {
    return this.withTaskQueueLock(taskId, async () => {
      if (expectedRevision !== undefined && expectedRevision !== await this.ensureQueueRevisionLocked(taskId)) {
        return { ...await this.readQueueSnapshotLocked(taskId), conflict: true };
      }
      const activeRows = await this.db
        .select()
        .from(threadQueueItems)
        .where(
          and(
            eq(threadQueueItems.taskId, taskId),
            inArray(threadQueueItems.status, ['queued', 'paused']),
          ),
        )
        .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));

      const userRows = activeRows.filter((r) => !isSystemWakeupQueueRow(r));
      if (userRows.length === 0) {
        const snap = await this.readQueueSnapshotLocked(taskId);
        return { items: snap.items, queueRevision: snap.queueRevision };
      }

      const byId = new Map(userRows.map((r) => [r.id, r]));
      const ordered: ThreadQueueItemRow[] = [];
      const seen = new Set<string>();
      for (const id of orderedIds) {
        const hit = byId.get(id);
        if (hit && !seen.has(id)) {
          seen.add(id);
          ordered.push(hit);
        }
      }
      for (const r of userRows) {
        if (!seen.has(r.id)) {
          ordered.push(r);
        }
      }

      const changedRows = ordered
        .map((row, idx) => ({ row, nextPos: idx + 1 }))
        .filter(({ row, nextPos }) => row.position !== nextPos);
      if (changedRows.length === 0) {
        const snap = await this.readQueueSnapshotLocked(taskId);
        return { items: snap.items, queueRevision: snap.queueRevision };
      }

      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      for (const { row, nextPos } of changedRows) {
        await this.db
          .update(threadQueueItems)
          .set({ position: nextPos, updatedAt: now })
          .where(and(eq(threadQueueItems.id, row.id), eq(threadQueueItems.taskId, taskId)));
      }
      const snapshot = await this.broadcastQueueUpdateLocked(taskId, revision);
      return { items: snapshot.items, queueRevision: snapshot.queueRevision };
    });
  }

  async pauseQueuedItems(taskId: string, opts?: { includeSystem?: boolean }): Promise<void> {
    await this.withTaskQueueLock(taskId, async () => {
      const queued = await this.db
        .select({
          id: threadQueueItems.id,
          prompt: threadQueueItems.prompt,
          metaJson: threadQueueItems.metaJson,
        })
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')));
      const ids = (opts?.includeSystem ? queued : queued.filter((r) => !isSystemWakeupQueueRow(r))).map(
        (r) => r.id,
      );
      if (ids.length === 0) return;

      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      await this.db
        .update(threadQueueItems)
        .set({ status: 'paused', updatedAt: now })
        .where(and(inArray(threadQueueItems.id, ids), eq(threadQueueItems.status, 'queued')));
      await this.broadcastQueueUpdateLocked(taskId, revision);
    });
  }

  async resumePausedQueue(
    task: TaskRow,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ dispatched: boolean; items: ThreadQueueItemPayload[]; queueRevision: number }> {
    await this.withTaskQueueLock(task.id, async () => {
      const pausedRows = await this.db
        .select({ id: threadQueueItems.id })
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, task.id), eq(threadQueueItems.status, 'paused')));
      if (pausedRows.length === 0) return;
      const { revision, now } = await this.advanceQueueRevisionLocked(task.id);
      await this.db
        .update(threadQueueItems)
        .set({ status: 'queued', updatedAt: now })
        .where(and(eq(threadQueueItems.taskId, task.id), eq(threadQueueItems.status, 'paused')));
      await this.broadcastQueueUpdateLocked(task.id, revision);
    });

    let dispatched = false;
    if (task.status !== 'running' && task.status !== 'waiting_approval') {
      dispatched = await this.drainNextQueuedItem(task.id, actor, ip, userAgent);
    }
    const snap = await this.getQueueSnapshot(task.id);
    return { dispatched, items: snap.items, queueRevision: snap.queueRevision };
  }

  private readonly drainingQueues = new Set<string>();

  async drainNextQueuedItem(
    taskId: string,
    actor = 'queue-auto-drain',
    ip?: string,
    userAgent?: string,
    systemOnly = false,
  ): Promise<boolean> {
    if (this.drainingQueues.has(taskId)) return false;
    this.drainingQueues.add(taskId);
    try {
      return await this.dispatchQueuedItem(taskId, actor, ip, userAgent, systemOnly);
    } finally {
      this.drainingQueues.delete(taskId);
    }
  }

  private async dispatchQueuedItem(
    taskId: string,
    actor = 'queue-auto-drain',
    ip?: string,
    userAgent?: string,
    systemOnly = false,
  ): Promise<boolean> {
    if (await this.hasPendingBlockingApproval(taskId)) {
      return false;
    }
    const claimed = await this.withTaskQueueLock(taskId, async () => {
      const queuedRows = await this.db
        .select()
        .from(threadQueueItems)
        .where(and(eq(threadQueueItems.taskId, taskId), inArray(threadQueueItems.status, ['queued', 'dispatching', 'mcp_claimed'])))
        .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));
      // Prioritize completed system/subtask wakeup callbacks before user premoves so the agent sees latest child state first.
      const eligible = queuedRows.filter(row => row.status === 'queued' ||
        (row.status === 'mcp_claimed' && Date.now() - row.updatedAt.getTime() > 60_000) ||
        (row.status === 'dispatching' && Date.now() - row.updatedAt.getTime() > 180_000));
      if (queuedRows.some(row => row.status === 'dispatching' && !eligible.includes(row))) return null;
      const nextItem = eligible.find(isSystemWakeupQueueRow) ?? (systemOnly ? undefined : eligible[0]);
      if (!nextItem) return null;

      const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!task || task.archivedAt || task.status === 'cancelled' || task.status === 'completed' ||
          await this.isTaskActivelyBusy(taskId)) return null;

      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      const claimId = crypto.randomUUID();
      const [owned] = await this.db.update(threadQueueItems)
        .set({ status: 'dispatching', updatedAt: now, metaJson: { ...nextItem.metaJson, claimId } })
        .where(and(eq(threadQueueItems.id, nextItem.id), eq(threadQueueItems.status, nextItem.status),
          eq(threadQueueItems.updatedAt, nextItem.updatedAt)))
        .returning({ id: threadQueueItems.id });
      if (!owned) return null;
      await this.broadcastQueueUpdateLocked(taskId, revision).catch(() => {});
      return { nextItem, task, claimTime: now, claimId };
    });
    if (!claimed) return false;
    const { nextItem, task, claimTime, claimId } = claimed;
    const ownsClaim = and(
      eq(threadQueueItems.id, nextItem.id), eq(threadQueueItems.taskId, taskId),
      eq(threadQueueItems.status, 'dispatching'), eq(threadQueueItems.updatedAt, claimTime),
      sql`${threadQueueItems.metaJson}->>'claimId' = ${claimId}`,
    );

    const chips = Array.isArray(nextItem.chipsJson)
      ? (nextItem.chipsJson as ComposerChipPayload[])
      : undefined;
    const attachments = Array.isArray(nextItem.attachmentsJson)
      ? (nextItem.attachmentsJson as AttachmentPayload[])
      : undefined;
    const crossSession =
      nextItem.metaJson &&
      typeof nextItem.metaJson === 'object' &&
      (nextItem.metaJson as Record<string, unknown>).crossSession
        ? ((nextItem.metaJson as Record<string, unknown>).crossSession as CrossSessionMessageMeta)
        : undefined;
    const composedPrompt = formatPromptWithChips(nextItem.prompt, chips, task.harness as HarnessKind);

    let sent: { sessionId: string };
    try {
      if (await this.isTaskActivelyBusy(taskId) || await this.hasPendingBlockingApproval(taskId)) {
        throw new Error('任务已进入新回合或正在等待审批，保留排队消息');
      }
      sent = await this.sendMessage(
        task, composedPrompt, attachments, actor, ip, userAgent, chips, undefined, crossSession,
        { fromQueue: true, systemEvent: isSystemWakeupQueueRow(nextItem) },
      );
    } catch (err) {
      await this.withTaskQueueLock(taskId, async () => {
        const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
        await this.db.update(threadQueueItems).set({ status: 'queued', updatedAt: now })
          .where(ownsClaim);
        await this.broadcastQueueUpdateLocked(taskId, revision).catch(() => {});
      });
      throw err;
    }
    await this.db.transaction(async tx => {
      const [confirmed] = await tx.update(threadQueueItems).set({ status: 'dispatched', updatedAt: new Date() })
        .where(ownsClaim)
        .returning({ id: threadQueueItems.id });
      if (!confirmed) throw new Error('队列领取已失效');
      if (crossSession?.messageId) {
        await tx.update(sessionMessages).set({
          deliveryStatus: 'delivered', queueItemId: nextItem.id, toSessionId: sent.sessionId, deliveredAt: new Date(),
        }).where(and(eq(sessionMessages.id, crossSession.messageId),
          eq(sessionMessages.toTaskId, taskId), inArray(sessionMessages.deliveryStatus, ['sending', 'queued']),
        ));
      }
    });
    void this.learningService
      ?.onResidentQueueItemDispatched(nextItem.id, task.id, sent.sessionId)
      .catch(() => {});
    return true;
  }

  private async harnessSupportsActiveSteer(hostId: string, harness: string): Promise<boolean> {
    if (!this.hub.hasHostCapability(hostId, 'session.steer')) return false;
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    const clis = Array.isArray(hostRow?.clisJson) ? hostRow.clisJson : [];
    const hit = clis.find((c) => (c as { kind?: string }).kind === harness) as
      | { capabilities?: { activeSteer?: boolean } }
      | undefined;
    if (hit?.capabilities && typeof hit.capabilities.activeSteer === 'boolean') {
      return hit.capabilities.activeSteer;
    }
    return harness === 'codex';
  }

  async trySteerSystemEventInPlace(
    task: TaskRow,
    sessionId: string,
    prompt: string,
    opts?: {
      crossSession?: CrossSessionMessageMeta;
      ignoreBlockingApproval?: boolean;
      excludeApprovalId?: string;
    },
  ): Promise<boolean> {
    if (!this.hub.isHostOnline(task.hostId)) return false;
    if (
      !opts?.ignoreBlockingApproval &&
      (await this.hasPendingBlockingApproval(task.id, opts?.excludeApprovalId))
    ) {
      return false;
    }
    if (!(await this.harnessSupportsActiveSteer(task.hostId, task.harness))) return false;
    const [ses] = await this.db
      .select({
        id: sessions.id,
        harness: sessions.harness,
        status: sessions.status,
        endedAt: sessions.endedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!ses || ses.endedAt != null || ses.status !== 'running') {
      return false;
    }
    if (ses.harness && ses.harness !== task.harness) {
      return false;
    }
    try {
      await this.hub.requestHost(
        task.hostId,
        createWSFrame<SessionSteerCommand>('session.steer', {
          sessionId,
          taskId: task.id,
          prompt,
        }),
        3_500,
      );
      this.cancelIdleAcpReleaseTimer(sessionId);
      this.cancelExtendedAcpTurnWatcher(sessionId);
      const prevAct = this.lastSessionActivity.get(sessionId);
      if (prevAct) {
        prevAct.idleSinceAt = undefined;
        prevAct.postIdleLiveEvents = 0;
      }
      await this.recordUserMessageEvent(task.hostId, task.id, sessionId, prompt, undefined, {
        steer: true,
        systemEvent: true,
        worktreePath: task.worktreePath,
        crossSession: opts?.crossSession,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async flushSteerableSystemQueueItems(
    taskId: string,
    preferredSessionId?: string,
    opts?: { excludeApprovalId?: string },
  ): Promise<number> {
    const [initialTask] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!initialTask || !this.hub.isHostOnline(initialTask.hostId)) return 0;
    if (await this.hasPendingBlockingApproval(taskId, opts?.excludeApprovalId)) return 0;
    if (!(await this.harnessSupportsActiveSteer(initialTask.hostId, initialTask.harness))) return 0;

    const latest = await this.getLatestSession(taskId);
    const targetSessionId =
      preferredSessionId && latest?.id === preferredSessionId ? preferredSessionId : latest?.id;
    if (
      !latest ||
      !targetSessionId ||
      latest.endedAt != null ||
      latest.status !== 'running' ||
      (latest.harness && latest.harness !== initialTask.harness)
    ) {
      return 0;
    }

    let flushed = 0;
    while (true) {
      if (await this.hasPendingBlockingApproval(taskId, opts?.excludeApprovalId)) break;
      const claimed = await this.withTaskQueueLock(taskId, async () => {
        const queuedRows = await this.db
          .select()
          .from(threadQueueItems)
          .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')))
          .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));
        const candidate = queuedRows.find((r) => {
          if (!isSystemWakeupQueueRow(r)) return false;
          const meta =
            r.metaJson && typeof r.metaJson === 'object'
              ? (r.metaJson as Record<string, unknown>)
              : null;
          return meta?.explicitQueue !== true;
        });
        if (!candidate) return null;

        const [freshTask] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
        if (!freshTask) return null;

        const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
        await this.db
          .update(threadQueueItems)
          .set({ status: 'dispatched', updatedAt: now })
          .where(eq(threadQueueItems.id, candidate.id));
        await this.broadcastQueueUpdateLocked(taskId, revision);
        return { candidate, task: freshTask };
      });
      if (!claimed) break;

      const { candidate, task } = claimed;
      const chips = Array.isArray(candidate.chipsJson)
        ? (candidate.chipsJson as ComposerChipPayload[])
        : undefined;
      const crossSession =
        candidate.metaJson &&
        typeof candidate.metaJson === 'object' &&
        (candidate.metaJson as Record<string, unknown>).crossSession
          ? ((candidate.metaJson as Record<string, unknown>).crossSession as CrossSessionMessageMeta)
          : undefined;
      const composedPrompt = formatPromptWithChips(
        candidate.prompt,
        chips,
        task.harness as HarnessKind,
      );

      const steered = await this.trySteerSystemEventInPlace(task, targetSessionId, composedPrompt, {
        crossSession,
        excludeApprovalId: opts?.excludeApprovalId,
      });
      if (!steered) {
        await this.withTaskQueueLock(taskId, async () => {
          const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
          await this.db
            .update(threadQueueItems)
            .set({ status: 'queued', updatedAt: now })
            .where(and(eq(threadQueueItems.id, candidate.id), eq(threadQueueItems.status, 'dispatched')));
          await this.broadcastQueueUpdateLocked(taskId, revision);
        });
        break;
      }

      if (crossSession?.messageId) {
        await this.db
          .update(sessionMessages)
          .set({
            deliveryStatus: 'delivered',
            toSessionId: targetSessionId,
            deliveredAt: new Date(),
          })
          .where(eq(sessionMessages.id, crossSession.messageId))
          .catch(() => {});
      }
      flushed += 1;
    }
    return flushed;
  }

  async claimSystemEventsForMcpPiggyback(
    taskId: string,
    callerSessionId?: string | null,
    opts?: { excludeSubtaskEvents?: boolean },
  ): Promise<Array<{ id: string; prompt: string }>> {
    const claimed = await this.withTaskQueueLock(taskId, async () => {
      const rows = await this.db
        .select()
        .from(threadQueueItems)
        .where(
          and(
            eq(threadQueueItems.taskId, taskId),
            inArray(threadQueueItems.status, ['queued', 'paused']),
          ),
        )
        .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt));

      const eligible = rows.filter((r) => {
        if (!isSystemWakeupQueueRow(r)) return false;
        if (opts?.excludeSubtaskEvents && r.prompt.trimStart().startsWith('[SUBTASK_EVENT]')) {
          return false;
        }
        const meta =
          r.metaJson && typeof r.metaJson === 'object'
            ? (r.metaJson as Record<string, unknown>)
            : null;
        return meta?.explicitQueue !== true;
      });
      if (eligible.length === 0) return [];

      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      await this.db
        .update(threadQueueItems)
        .set({ status: 'dispatched', updatedAt: now })
        .where(
          inArray(
            threadQueueItems.id,
            eligible.map((r) => r.id),
          ),
        );
      await this.broadcastQueueUpdateLocked(taskId, revision);
      return eligible;
    });
    if (claimed.length === 0) return [];

    let resolvedSessionId = callerSessionId ?? null;
    if (!resolvedSessionId) {
      const latest = await this.getLatestSession(taskId).catch(() => null);
      resolvedSessionId = latest?.id ?? null;
    }

    const crossMsgIds = claimed
      .map((r) =>
        r.metaJson && typeof r.metaJson === 'object'
          ? ((r.metaJson as Record<string, unknown>).crossSession as CrossSessionMessageMeta | undefined)
              ?.messageId
          : undefined,
      )
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (crossMsgIds.length > 0) {
      await this.db
        .update(sessionMessages)
        .set({
          deliveryStatus: 'delivered',
          toSessionId: resolvedSessionId,
          deliveredAt: new Date(),
        })
        .where(
          and(
            inArray(sessionMessages.id, crossMsgIds),
            inArray(sessionMessages.deliveryStatus, ['sending', 'queued']),
          ),
        )
        .catch(() => {});
    }

    return claimed.map((r) => ({ id: r.id, prompt: r.prompt }));
  }

  async checkExplicitSteer(task: TaskRow, intent: SteerIntent, sessionId?: string) {
    const [[current], latest] = await Promise.all([
      this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1),
      this.getLatestSession(task.id),
    ]);
    if (current?.status === 'waiting_approval' || current?.status === 'plan_review' ||
        latest?.status === 'waiting_approval') {
      throw new QueueDispatchError('dispatch_rejected', '当前会话等待审批，请处理后再操作');
    }
    if (!current || current.status !== 'running' || current.archivedAt ||
        current.hostId !== task.hostId || current.harness !== task.harness ||
        (current.channelId ?? null) !== (task.channelId ?? null) ||
        !latest || latest.status !== 'running' || latest.endedAt ||
        latest.hostId !== current.hostId || latest.harness !== current.harness ||
        (latest.channelId ?? null) !== (current.channelId ?? null) ||
        (sessionId && latest.id !== sessionId)) {
      throw new QueueDispatchError('dispatch_rejected', '当前回合已结束或切换，请核对会话后重试');
    }
    if ((current.stagedSwitchJson as StagedSwitchState | null)?.targetHarness) {
      throw new QueueDispatchError('dispatch_rejected', '会话已有待命切换，请先处理切换');
    }
    const native = await this.harnessSupportsActiveSteer(current.hostId, current.harness);
    if (await this.hasPendingBlockingApproval(task.id)) {
      throw new QueueDispatchError('dispatch_rejected', '当前会话等待审批，请处理后再操作');
    }
    if (intent === 'native_only' && (!native || !this.hub.hasHostCapability(current.hostId, 'session.steer.native_only'))) {
      throw new QueueDispatchError('dispatch_rejected', '当前宿主机或执行器不支持无损插队，请先核对能力');
    }
    if (intent === 'interrupt_and_resume' && native) {
      throw new QueueDispatchError('dispatch_rejected', '执行器能力已变更，请重新选择发送方式');
    }
    return latest;
  }

  async steerMessage(
    task: TaskRow,
    prompt: string,
    attachments: AttachmentPayload[] | undefined,
    chips: ComposerChipPayload[] | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
    collaborationMode?: 'plan' | 'default',
    intent?: SteerIntent,
    expectedSessionId?: string,
  ): Promise<{ sessionId: string; steered: true; mode: 'native' | 'interrupt_and_resume'; recordingIncomplete?: boolean }> {
    const explicitSession = intent ? await this.checkExplicitSteer(task, intent, expectedSessionId) : null;
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    if (!intent) await this.unpauseSubtaskEventQueueItems(task.id).catch(() => {});

    // If a cross-harness switch was staged in standby mode (待命模式), consume it via Steer too!
    const staged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    if (!intent && staged && staged.targetHarness) {
      const switched = await this.switchExecutor(task, undefined, {
        targetHarness: staged.targetHarness as HarnessKind,
        targetChannelId: staged.targetChannelId ?? null,
        targetModel: staged.targetModel || undefined,
        targetEffort: staged.targetEffort || undefined,
        executionMode: 'execute',
        forceFreshSession: staged.forceFreshSession ?? true,
        followUpPrompt: prompt,
        attachments,
        chips,
        collaborationMode: collaborationMode ?? staged.collaborationMode,
        bridgeMcpNames: staged.bridgeMcpNames,
        bridgeSkillSlugs: staged.bridgeSkillSlugs,
        reason: staged.reason || '待命切换后通过 Steer 发送新指令',
        actor,
        ip,
        userAgent,
      });
      await recordAudit(this.db, {
        actor,
        action: 'session.steered',
        targetType: 'task',
        targetId: task.id,
        detail: { sessionId: switched.sessionId, mode: 'interrupt_and_resume', consumedStagedSwitch: true },
        ip,
        userAgent,
      });
      return { sessionId: switched.sessionId, steered: true, mode: 'interrupt_and_resume' };
    }

    const composedPrompt = formatPromptWithChips(prompt, chips, task.harness as HarnessKind);
    const steerHandoffInv = extractHandoffSkillInvocation(composedPrompt, chips);
    const steerLearnInv = !steerHandoffInv.invoked
      ? extractLearnSkillInvocation(composedPrompt, chips)
      : { invoked: false, focusArgs: '', displayPrompt: composedPrompt };
    if (intent && (requiresQueuedSteer(prompt, chips) || requiresQueuedSteer(composedPrompt, chips))) {
      throw new QueueDispatchError('dispatch_rejected', '该命令需要排队或等当前回合结束后发送');
    }
    if (!intent && !steerHandoffInv.invoked) {
      await this.clearPreparedHandoffIfAny(task).catch(() => {});
    }
    const steerGoalSlash =
      !steerHandoffInv.invoked && !steerLearnInv.invoked
        ? extractGoalSlashCommand(composedPrompt)
        : { invoked: false, objective: '' };
    const steerGoal = task.goalJson as TaskGoalContract | null | undefined;
    const baseSteerWire = steerHandoffInv.invoked
      ? buildAuthoritativeHandoffSkillPrompt({
          focusArgs: steerHandoffInv.focusArgs,
          taskId: task.id,
          ledgerPath: task.worktreePath ? LEDGER_FILE_PATH : undefined,
        })
      : steerLearnInv.invoked
        ? buildAuthoritativeLearnSkillPrompt({
            focusArgs: steerLearnInv.focusArgs,
            taskId: task.id,
            projectId: task.projectId,
            isResidentEvolution: isResidentEvolutionTask(task),
          })
        : steerGoalSlash.invoked && steerGoalSlash.objective
          ? steerGoalSlash.objective
          : composedPrompt;
    const wireSteerPrompt =
      !steerHandoffInv.invoked &&
      !steerLearnInv.invoked &&
      steerGoal?.status === 'active' &&
      !baseSteerWire.includes('[GOAL_MODE_CONTRACT')
        ? `${baseSteerWire}${buildGoalContractWireAppendix(steerGoal, {
            hasWorktree: Boolean(task.worktreePath),
          })}`
        : baseSteerWire;
    const visibleSteerPrompt = steerHandoffInv.invoked
      ? steerHandoffInv.displayPrompt
      : steerLearnInv.invoked
        ? steerLearnInv.displayPrompt
        : composedPrompt;
    const latest = intent
      ? await this.checkExplicitSteer(task, intent, explicitSession?.id)
      : await this.getLatestSession(task.id);

    if (latest && (intent === 'native_only' || (!intent &&
        (latest.status === 'running' || latest.status === 'starting' || latest.status === 'idle') &&
        await this.harnessSupportsActiveSteer(task.hostId, task.harness)))) {
      let accepted = false;
      try {
        if (steerHandoffInv.invoked) {
          await this.markPendingExplicitHandoff(task.id, latest.id, task.harness, steerHandoffInv.focusArgs).catch(
            () => {},
          );
        }
        const receipt = await this.hub.requestHost<{ steered?: boolean; outcome?: string }>(
          task.hostId,
          createWSFrame<SessionSteerCommand>('session.steer', {
            sessionId: latest.id,
            taskId: task.id,
            prompt: wireSteerPrompt,
            attachments,
            ...(collaborationMode ? { collaborationMode } : {}),
            ...(intent === 'native_only' ? { nativeOnly: true } : {}),
          }),
          20_000,
        );
        if (intent === 'native_only' && receipt?.steered !== true) {
          if (receipt?.outcome === 'rejected') {
            throw new QueueDispatchError('dispatch_rejected', '宿主机拒绝无损插队，消息仍可保留');
          }
          throw unconfirmedSteer();
        }
        accepted = true;
      } catch (err) {
        if (err instanceof QueueDispatchError) throw err;
        if (intent || (err instanceof HostRpcError && err.delivered)) throw explicitRpcError(err);
      }

      if (accepted) {
        this.cancelIdleAcpReleaseTimer(latest.id);
        this.cancelExtendedAcpTurnWatcher(latest.id);
        const prevSteerAct = this.lastSessionActivity.get(latest.id);
        if (prevSteerAct) {
          prevSteerAct.idleSinceAt = undefined;
          prevSteerAct.postIdleLiveEvents = 0;
        }
        try {
          await this.recordUserMessageEvent(task.hostId, task.id, latest.id, visibleSteerPrompt, attachments, {
            steer: true,
            chips,
            worktreePath: task.worktreePath,
          });
          if (!intent) {
            await this.db
              .update(sessions)
              .set({ status: 'running' })
              .where(eq(sessions.id, latest.id));
            await this.db
              .update(tasks)
              .set({ status: 'running', updatedAt: new Date() })
              .where(eq(tasks.id, task.id));
            this.hub.broadcastToClients(
              createWSFrame('task.updated', { taskId: task.id, status: 'running' }),
            );
          }
          await recordAudit(this.db, {
            actor,
            action: 'session.steered',
            targetType: 'task',
            targetId: task.id,
            detail: { sessionId: latest.id, mode: 'native' },
            ip,
            userAgent,
          });
          if (visibleSteerPrompt?.trim()) {
            void this.learningService
              ?.ingestLiveOperationSignal({
                projectId: task.projectId,
                projectName: project.name,
                hostId: task.hostId,
                taskId: task.id,
                sessionId: latest.id,
                harness: task.harness,
                model: task.model,
                text: visibleSteerPrompt,
                signalTypeOverride: 'mid_turn_steer',
              })
              .catch(() => {});
          }
        } catch {
          return { sessionId: latest.id, steered: true, mode: 'native', recordingIncomplete: true };
        }
        return { sessionId: latest.id, steered: true, mode: 'native' };
      }
    }

    if (intent === 'native_only') throw new QueueDispatchError('dispatch_rejected', '当前回合无法无损插队');

    // Standard interrupt_and_resume fallback chain (<= 5s interrupt settle)
    if (latest && (latest.status === 'running' || latest.status === 'starting' || latest.status === 'waiting_approval')) {
      try {
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionInterruptCommand>('session.interrupt', {
            sessionId: latest.id,
            taskId: task.id,
          }),
          5_000,
        );
      } catch (err) {
        if (intent) throw explicitRpcError(err);
      }
      await this.db
        .update(sessions)
        .set({ status: 'interrupted', endedAt: new Date() })
        .where(eq(sessions.id, latest.id));
      if (!intent) {
        await expirePendingCliApprovals(
          this.db, this.hub, { taskId: task.id, sessionId: latest.id }, '已失效（会话已中断）',
        );
      }
      await this.recordSessionWatermark(task.id, latest.id);
    }

    if (intent) {
      const [[current], blockingApproval] = await Promise.all([
        this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1),
        this.hasPendingBlockingApproval(task.id),
      ]);
      if (blockingApproval || current?.status === 'waiting_approval' || current?.status === 'plan_review') {
        throw new QueueDispatchError('dispatch_rejected', '回合已中断，当前会话等待审批。消息已保留。');
      }
      if (!current || current.archivedAt || current.status === 'cancelled' || current.harness !== task.harness ||
          (current.channelId ?? null) !== (task.channelId ?? null) ||
          (current.stagedSwitchJson as StagedSwitchState | null)?.targetHarness) {
        throw new QueueDispatchError('dispatch_rejected', '回合已中断，会话配置已有变化。消息已保留。');
      }
    }

    const resumed = await this.startSessionForTask(task, project, {
      initialPrompt: wireSteerPrompt,
      userVisiblePrompt: visibleSteerPrompt,
      attachments,
      resumeThreadId: latest?.externalThreadId ?? undefined,
      parentSessionId: latest?.id,
      steer: true,
      chips,
      collaborationMode,
      explicitHandoffFocusArgs: steerHandoffInv.invoked ? steerHandoffInv.focusArgs : undefined,
    }).catch((err) => {
      if (intent) throw explicitRpcError(err);
      throw err;
    });

    try {
      await recordAudit(this.db, {
        actor,
        action: 'session.steered',
        targetType: 'task',
        targetId: task.id,
        detail: { sessionId: resumed.id, mode: 'interrupt_and_resume' },
        ip,
        userAgent,
      });
    } catch (err) {
      if (!intent) throw err;
      return { sessionId: resumed.id, steered: true, mode: 'interrupt_and_resume', recordingIncomplete: true };
    }

    return { sessionId: resumed.id, steered: true, mode: 'interrupt_and_resume' };
  }

  private canCloseUnconfirmedPromotion(row: ThreadQueueItemRow): boolean {
    const claimId = row.metaJson.promotionPending;
    return row.status === 'promoted' && typeof claimId === 'string' &&
      !this.inFlightQueuePromotions.has(claimId) && !isSystemWakeupQueueRow(row);
  }

  async closeUnconfirmedPromotion(taskId: string, itemId: string, actor: string) {
    return this.withTaskQueueLock(taskId, async () => {
      const target = and(
        eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.id, itemId),
        eq(threadQueueItems.status, 'promoted'),
      );
      const [row] = await this.db.select().from(threadQueueItems).where(target).limit(1);
      if (!row || !this.canCloseUnconfirmedPromotion(row)) {
        return { ...await this.readQueueSnapshotLocked(taskId), closed: false };
      }
      const { promotionPending, ...metaJson } = row.metaJson;
      const { revision, now } = await this.advanceQueueRevisionLocked(taskId);
      const [updated] = await this.db.update(threadQueueItems)
        .set({
          status: 'promotion_closed',
          updatedAt: now,
          metaJson: {
            ...metaJson,
            promotionReview: { id: promotionPending, closedBy: actor, closedAt: now.toISOString(), delivery: 'unknown' },
          },
        })
        .where(and(target, sql`${threadQueueItems.metaJson}->>'promotionPending' = ${promotionPending}`))
        .returning({ id: threadQueueItems.id });
      const closed = Boolean(updated);
      return {
        ...(closed ? await this.broadcastQueueUpdateLocked(taskId, revision) : await this.readQueueSnapshotLocked(taskId)),
        closed,
      };
    });
  }

  async promoteQueueItem(
    task: TaskRow,
    itemId: string,
    actor: string,
    ip?: string,
    userAgent?: string,
    expectedContent?: QueueItemContent,
    intent?: QueuePromotionIntent,
  ): Promise<{
    sessionId: string;
    steered: boolean;
    mode: 'native' | 'interrupt_and_resume' | 'send';
    items?: ThreadQueueItemPayload[];
    queueRevision?: number;
    recordingIncomplete?: boolean;
  }> {
    const promotionId = intent ? crypto.randomUUID() : undefined;
    const promoted = await this.withTaskQueueLock(task.id, async () => {
      const target = and(
        eq(threadQueueItems.id, itemId),
        eq(threadQueueItems.taskId, task.id),
        inArray(threadQueueItems.status, ['queued', 'paused']),
      );
      const [row] = await this.db
        .select()
        .from(threadQueueItems)
        .where(target)
        .limit(1);
      if (!row || isSystemWakeupQueueRow(row)) {
        throw new Error('队列项已被领取或由系统管理');
      }
      if (expectedContent && !queueContentMatches(row, expectedContent)) throw new Error('Queue item has changed');

      const priorStatus = row.status;
      const { revision, now } = await this.advanceQueueRevisionLocked(task.id);
      const [claimed] = await this.db
        .update(threadQueueItems)
        .set({
          status: 'promoted',
          updatedAt: now,
          ...(promotionId ? { metaJson: { ...row.metaJson, promotionPending: promotionId } } : {}),
        })
        .where(and(
          target,
          eq(threadQueueItems.status, row.status),
          expectedContent ? eq(threadQueueItems.prompt, row.prompt) : undefined,
          expectedContent ? eq(threadQueueItems.chipsJson, row.chipsJson) : undefined,
        ))
        .returning({ id: threadQueueItems.id });
      if (!claimed) throw new Error('队列项已被领取或内容已有更新');
      if (promotionId) this.inFlightQueuePromotions.add(promotionId);
      await this.broadcastQueueUpdateLocked(task.id, revision).catch(() => {});
      return { row, priorStatus };
    });

    const { row, priorStatus } = promoted;
    const chips = Array.isArray(row.chipsJson) ? (row.chipsJson as ComposerChipPayload[]) : undefined;
    const attachments = Array.isArray(row.attachmentsJson)
      ? (row.attachmentsJson as AttachmentPayload[])
      : undefined;

    const ownsClaim = and(
      eq(threadQueueItems.id, row.id),
      eq(threadQueueItems.taskId, task.id),
      eq(threadQueueItems.status, 'promoted'),
      promotionId ? sql`${threadQueueItems.metaJson}->>'promotionPending' = ${promotionId}` : undefined,
    );

    let delivery: {
      sessionId: string;
      steered: boolean;
      mode: 'native' | 'interrupt_and_resume' | 'send';
      recordingIncomplete?: boolean;
    };
    try {
      const [effectiveTask] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
      if (!effectiveTask || effectiveTask.archivedAt || effectiveTask.status === 'cancelled') {
        throw new QueueDispatchError('dispatch_rejected', '会话已归档、取消或不存在，消息已保留');
      }
      const isActiveTurn = effectiveTask.status === 'running' || effectiveTask.status === 'waiting_approval';
      if (intent || expectedContent) {
        if (effectiveTask.status === 'waiting_approval' || effectiveTask.status === 'plan_review' ||
            await this.hasPendingBlockingApproval(task.id)) {
          throw new QueueDispatchError('dispatch_rejected', '当前会话等待审批，请处理后再操作');
        }
      }

      if (intent === 'send_when_idle') {
        if (isActiveTurn || await this.isTaskActivelyBusy(task.id)) {
          throw new QueueDispatchError('dispatch_rejected', '会话已开始新回合，请重新选择发送方式');
        }
      }

      if ((intent && intent !== 'send_when_idle') || (!intent && isActiveTurn)) {
        delivery = await this.steerMessage(
          effectiveTask, row.prompt, attachments, chips, actor, ip, userAgent, undefined, intent,
        );
      } else {
        const sent = await this.sendMessage(effectiveTask, row.prompt, attachments, actor, ip, userAgent, chips)
          .catch((err) => {
            if (intent) throw explicitRpcError(err);
            throw err;
          });
        delivery = { sessionId: sent.sessionId ?? '', steered: false, mode: 'send' };
      }
    } catch (err) {
      // The original claim is the durable receipt for any delivery that may have reached the Host.
      const unconfirmed = err instanceof QueueDispatchError && err.code === 'delivery_unconfirmed';
      await this.withTaskQueueLock(task.id, async () => {
        if (promotionId) this.inFlightQueuePromotions.delete(promotionId);
        if (unconfirmed && !promotionId) return;
        const { revision, now } = await this.advanceQueueRevisionLocked(task.id);
        await this.db.update(threadQueueItems)
          .set(unconfirmed ? { updatedAt: now } : { status: priorStatus, updatedAt: now, metaJson: row.metaJson })
          .where(ownsClaim);
        await this.broadcastQueueUpdateLocked(task.id, revision);
      }).catch(() => {});
      throw err;
    }

    // Failures after acceptance must never reopen the item for a second delivery.
    try {
      const snapshot = promotionId
        ? await this.withTaskQueueLock(task.id, async () => {
            const { revision, now } = await this.advanceQueueRevisionLocked(task.id);
            await this.db.update(threadQueueItems)
              .set({ status: 'dispatched', updatedAt: now, metaJson: row.metaJson })
              .where(ownsClaim);
            return this.broadcastQueueUpdateLocked(task.id, revision);
          })
        : await this.getQueueSnapshot(task.id);
      return { ...delivery, items: snapshot.items, queueRevision: snapshot.queueRevision };
    } catch {
      return { ...delivery, recordingIncomplete: true };
    } finally {
      if (promotionId) this.inFlightQueuePromotions.delete(promotionId);
    }
  }

  private formatCheckpointRow(row: ThreadCheckpointRow): ThreadCheckpointPayload {
    return {
      id: row.id,
      taskId: row.taskId,
      sessionId: row.sessionId ?? undefined,
      turnSeq: row.turnSeq,
      refName: row.refName,
      baseCommit: row.baseCommit,
      treeSha: row.treeSha || undefined,
      authoredFiles: Array.isArray(row.authoredFilesJson) ? row.authoredFilesJson : [],
      additions: row.additions,
      deletions: row.deletions,
      status: row.status,
      label: row.label || undefined,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    };
  }

  async listCheckpoints(taskId: string): Promise<ThreadCheckpointPayload[]> {
    const rows = await this.db
      .select()
      .from(threadCheckpoints)
      .where(eq(threadCheckpoints.taskId, taskId))
      .orderBy(asc(threadCheckpoints.turnSeq));
    return rows.map((r) => this.formatCheckpointRow(r));
  }

  private async ensureBaselineCheckpoint(task: TaskRow, sessionId: string): Promise<void> {
    const existing = await this.db
      .select({ id: threadCheckpoints.id })
      .from(threadCheckpoints)
      .where(eq(threadCheckpoints.taskId, task.id))
      .limit(1);
    if (existing.length > 0) return;
    await this.captureCheckpoint(task, { sessionId, turnSeq: 0, label: '初始基线' });
  }

  async captureCheckpoint(
    task: TaskRow,
    opts: { sessionId?: string | null; turnSeq?: number; label?: string } = {},
  ): Promise<ThreadCheckpointPayload | null> {
    const ref =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    if (ref?.freeChat === true || ref?.nonGitFallback === true) {
      return null;
    }
    if (!task.worktreePath || !this.hub.isHostOnline(task.hostId)) {
      return null;
    }
    if (!this.hub.hasHostCapability(task.hostId, 'git.checkpoints')) {
      return null;
    }

    let turnSeq = opts.turnSeq;
    if (typeof turnSeq !== 'number') {
      const existing = await this.db
        .select({ turnSeq: threadCheckpoints.turnSeq })
        .from(threadCheckpoints)
        .where(eq(threadCheckpoints.taskId, task.id));
      turnSeq = existing.length === 0 ? 0 : Math.max(...existing.map((r) => r.turnSeq)) + 1;
    }

    const label = opts.label?.trim() || (turnSeq === 0 ? '初始基线' : `第 ${turnSeq} 轮完成`);
    const snap = await this.hub.requestHost<GitCheckpointSnapshot>(
      task.hostId,
      createWSFrame<GitCheckpointCaptureCommand>('git.checkpoint.capture', {
        worktreePath: task.worktreePath,
        taskId: task.id,
        turnSeq,
        label,
      }),
      15_000,
    );

    const id = `chk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();
    await this.db
      .insert(threadCheckpoints)
      .values({
        id,
        taskId: task.id,
        sessionId: opts.sessionId ?? null,
        turnSeq,
        refName: snap.refName,
        baseCommit: snap.baseCommit ?? '',
        treeSha: snap.treeSha ?? '',
        authoredFilesJson: Array.isArray(snap.authoredFiles) ? snap.authoredFiles : [],
        additions: Number(snap.additions ?? 0),
        deletions: Number(snap.deletions ?? 0),
        status: 'ready',
        label,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [threadCheckpoints.taskId, threadCheckpoints.turnSeq],
        set: {
          sessionId: opts.sessionId ?? null,
          refName: snap.refName,
          baseCommit: snap.baseCommit ?? '',
          treeSha: snap.treeSha ?? '',
          authoredFilesJson: Array.isArray(snap.authoredFiles) ? snap.authoredFiles : [],
          additions: Number(snap.additions ?? 0),
          deletions: Number(snap.deletions ?? 0),
          status: 'ready',
          label,
          createdAt: now,
        },
      });

    const [saved] = await this.db
      .select()
      .from(threadCheckpoints)
      .where(and(eq(threadCheckpoints.taskId, task.id), eq(threadCheckpoints.turnSeq, turnSeq)))
      .limit(1);
    if (!saved) return null;

    const payload = this.formatCheckpointRow(saved);
    this.hub.broadcastToClients(
      createWSFrame<ThreadCheckpointCreatedEvent>('thread.checkpoint.created', {
        taskId: task.id,
        checkpoint: payload,
      }),
    );
    return payload;
  }

  async diffCheckpoint(
    task: TaskRow,
    turnSeq: number,
    scope: 'turn' | 'working' = 'turn',
  ): Promise<{ files: unknown[]; totalAdditions: number; totalDeletions: number }> {
    if (!task.worktreePath) {
      return { files: [], totalAdditions: 0, totalDeletions: 0 };
    }
    const all = await this.db
      .select()
      .from(threadCheckpoints)
      .where(eq(threadCheckpoints.taskId, task.id))
      .orderBy(asc(threadCheckpoints.turnSeq));
    const target = all.find((c) => c.turnSeq === turnSeq);
    if (!target) {
      throw new Error('Checkpoint not found');
    }

    let fromRef = target.refName;
    let toRef: string | undefined;
    if (scope === 'turn') {
      const prev = [...all].reverse().find((c) => c.turnSeq < turnSeq);
      fromRef = prev?.refName || target.baseCommit || task.baseBranch || 'HEAD';
      toRef = target.refName;
    }

    return this.hub.requestHost<{ files: unknown[]; totalAdditions: number; totalDeletions: number }>(
      task.hostId,
      createWSFrame<GitCheckpointDiffCommand>('git.checkpoint.diff', {
        worktreePath: task.worktreePath,
        fromRef,
        ...(toRef ? { toRef } : {}),
      }),
      15_000,
    );
  }

  private async harnessSupportsNativeRollback(hostId: string, harness: string): Promise<boolean> {
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    const clis = Array.isArray(hostRow?.clisJson) ? hostRow.clisJson : [];
    const hit = clis.find((c) => (c as { kind?: string }).kind === harness) as
      | { capabilities?: { conversationRollback?: boolean } }
      | undefined;
    return Boolean(hit?.capabilities?.conversationRollback);
  }

  async rewindToCheckpoint(
    task: TaskRow,
    opts: {
      turnSeq: number;
      restoreFiles: boolean;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    ok: true;
    turnSeq: number;
    restoreFiles: boolean;
    restoredFiles: number;
    refName: string;
    conversationMode: 'native_rollback' | 'portable_handoff_reset';
  }> {
    const [checkpointRow] = await this.db
      .select()
      .from(threadCheckpoints)
      .where(and(eq(threadCheckpoints.taskId, task.id), eq(threadCheckpoints.turnSeq, opts.turnSeq)))
      .limit(1);
    if (!checkpointRow) {
      throw new Error('Checkpoint not found');
    }

    // Safety Gate 1: File restoration requires isolated worktree mode + exclusive occupancy + checkpoint capability
    if (opts.restoreFiles) {
      if (task.mode !== 'worktree') {
        throw new Error(
          '主目录直写模式（main_dir）为保护本地工作区安全禁止回滚文件，请改用「仅回退对话上下文」模式',
        );
      }
      if (!task.worktreePath) {
        throw new Error('Task worktree is not initialized');
      }
      const concurrent = await this.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.worktreePath, task.worktreePath),
            ne(tasks.id, task.id),
            eq(tasks.status, 'running'),
          ),
        )
        .limit(1);
      if (concurrent.length > 0) {
        throw new Error('检测到同一 Worktree 存在其他运行中任务，已阻止文件回滚');
      }
      if (!this.hub.isHostOnline(task.hostId) || !this.hub.hasHostCapability(task.hostId, 'git.checkpoints')) {
        throw new Error('宿主机离线或版本不支持隐藏 Ref 文件回滚（需升级 cc-host 至 v0.3.0+）');
      }
    }

    // Close any open/idle primary CLI processes cleanly before mutating history or files
    await this.teardownPriorTaskSessions(task, opts.actor, { reason: 'checkpoint_rewind' });
    await this.pauseQueuedItems(task.id).catch(() => {});

    // Identify the primary session that owned this checkpoint so we can align task harness/model back
    const allTaskSessions = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, task.id))
      .orderBy(desc(sessions.startedAt));
    const cutoffMs =
      checkpointRow.createdAt instanceof Date
        ? checkpointRow.createdAt.getTime()
        : Date.parse(String(checkpointRow.createdAt));
    const cpSession =
      (checkpointRow.sessionId
        ? allTaskSessions.find((s) => s.id === checkpointRow.sessionId && !isSideChannelSessionRole(s.role))
        : undefined) ??
      allTaskSessions.find((s) => {
        if (isSideChannelSessionRole(s.role)) return false;
        const ms = s.startedAt instanceof Date ? s.startedAt.getTime() : Date.parse(String(s.startedAt));
        return Number.isFinite(ms) && ms <= cutoffMs + 50;
      }) ??
      null;

    // Safety Gate 2: Reconcile conversation context state BEFORE checking out files
    await this.db
      .delete(hostEvents)
      .where(and(eq(hostEvents.taskId, task.id), gt(hostEvents.createdAt, checkpointRow.createdAt)));
    await this.db
      .delete(threadCheckpoints)
      .where(and(eq(threadCheckpoints.taskId, task.id), gt(threadCheckpoints.turnSeq, opts.turnSeq)));

    const [remainingLatestEv] = await this.db
      .select({ id: hostEvents.id })
      .from(hostEvents)
      .where(eq(hostEvents.taskId, task.id))
      .orderBy(desc(hostEvents.createdAt))
      .limit(1);

    const alignedHarness = (cpSession?.harness ?? task.harness) as HarnessKind;
    const nativeRollback = await this.harnessSupportsNativeRollback(task.hostId, alignedHarness);

    // Prune any harnessAnchorsJson entries that ran after the checkpoint or lack native rollback,
    // preventing future-turn memory hallucinations on subsequent cross-harness round-trips.
    const existingAnchors = (task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {};
    const prunedAnchors: Record<string, HarnessThreadAnchor> = {};
    for (const [anchorKey, anchor] of Object.entries(existingAnchors)) {
      const harnessName = anchorKey.split('::')[0] || anchorKey;
      const supportsRb = await this.harnessSupportsNativeRollback(task.hostId, harnessName);
      const updatedMs = Date.parse(anchor.updatedAt || anchor.lastSeenTimestamp || '');
      const ranAfterCheckpoint = Number.isFinite(updatedMs) && updatedMs > cutoffMs + 50;
      if (!supportsRb || ranAfterCheckpoint) {
        continue;
      }
      prunedAnchors[anchorKey] = {
        ...anchor,
        ...(remainingLatestEv?.id ? { lastSeenEventId: remainingLatestEv.id } : {}),
      };
    }

    const nowEnded = new Date();
    for (const s of allTaskSessions) {
      if (isSideChannelSessionRole(s.role)) continue;
      const sStartedMs = s.startedAt instanceof Date ? s.startedAt.getTime() : Date.parse(String(s.startedAt));
      const sSupportsRb = await this.harnessSupportsNativeRollback(task.hostId, s.harness);
      const invalidateThread = !sSupportsRb || (Number.isFinite(sStartedMs) && sStartedMs > cutoffMs + 50);
      await this.db
        .update(sessions)
        .set({
          status: 'interrupted',
          lastSeenEventSeq: null,
          ...(invalidateThread ? { externalThreadId: null } : {}),
          endedAt: s.endedAt ?? nowEnded,
        })
        .where(eq(sessions.id, s.id));
    }

    let restoredFiles = 0;
    if (opts.restoreFiles && task.worktreePath) {
      const rwRes = await this.hub.requestHost<{ ok?: boolean; restoredFiles?: number }>(
        task.hostId,
        createWSFrame<GitCheckpointRewindCommand>('git.checkpoint.rewind', {
          worktreePath: task.worktreePath,
          targetRef: checkpointRow.refName,
        }),
        20_000,
      );
      restoredFiles = Number(rwRes?.restoredFiles ?? 0);

      // Re-anchor surviving workspace snapshots to post-rewind disk state
      if (Object.keys(prunedAnchors).length > 0) {
        const postRewindSnap = await captureHostWorkspaceSnapshot(this.hub, task.hostId, task.worktreePath);
        if (postRewindSnap) {
          for (const k of Object.keys(prunedAnchors)) {
            prunedAnchors[k] = { ...prunedAnchors[k]!, workspaceSnapshot: postRewindSnap };
          }
        }
      }
    }

    await this.db
      .update(tasks)
      .set({
        harness: alignedHarness,
        channelId: cpSession ? (cpSession.channelId ?? null) : (task.channelId ?? null),
        model: cpSession?.model || task.model,
        effort: cpSession?.effort || task.effort,
        harnessAnchorsJson: prunedAnchors,
        stagedSwitchJson: null,
        status: 'review',
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));

    void this.learningService
      ?.ingestLiveOperationSignal({
        projectId: task.projectId,
        hostId: task.hostId,
        taskId: task.id,
        sessionId: cpSession?.id ?? null,
        harness: alignedHarness,
        model: cpSession?.model || task.model,
        text: `用户回滚会话至检查点 Turn #${opts.turnSeq}（恢复文件=${opts.restoreFiles ? '是' : '否'}）`,
        signalTypeOverride: 'checkpoint_rewind',
      })
      .catch(() => {});

    // Refresh task ledger (DB + disk) so `.agents/task/ledger.md` reflects the rewound timeline
    try {
      const [rewoundTask] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
      if (rewoundTask) {
        const [remEvents, remSessions, remSwitches, existingLedgerArt] = await Promise.all([
          this.db
            .select()
            .from(hostEvents)
            .where(eq(hostEvents.taskId, task.id))
            .orderBy(asc(hostEvents.createdAt)),
          this.db
            .select()
            .from(sessions)
            .where(eq(sessions.taskId, task.id))
            .orderBy(asc(sessions.startedAt)),
          this.db
            .select()
            .from(executorSwitches)
            .where(eq(executorSwitches.taskId, task.id))
            .orderBy(asc(executorSwitches.createdAt)),
          this.db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'ledger')))
            .orderBy(desc(artifacts.createdAt))
            .limit(1),
        ]);
        const sourceRef =
          rewoundTask.sourceRefJson && typeof rewoundTask.sourceRefJson === 'object'
            ? (rewoundTask.sourceRefJson as Record<string, unknown>)
            : null;
        const importedEvents = convertImportedMessagesToHandoffEvents(
          sourceRef?.importedMessages,
          typeof sourceRef?.importedCutoffTimestamp === 'string'
            ? sourceRef.importedCutoffTimestamp
            : undefined,
        );
        const rewoundLedger = buildTaskProgressLedger({
          task: rewoundTask,
          events: remEvents.map((e) => ({
            id: e.id,
            seq: Number(e.seq),
            sessionId: e.sessionId,
            eventType: e.eventType,
            payloadJson: e.payloadJson,
            createdAt: e.createdAt,
          })),
          importedEvents,
          priorSessions: remSessions,
          switches: remSwitches,
          diffFiles: [],
          existingLedgerMarkdown: existingLedgerArt[0]?.contentText ?? null,
          trigger: 'manual_refresh',
        });
        await upsertTaskLedgerArtifact(
          this.db,
          task.id,
          cpSession?.id ?? null,
          rewoundLedger,
          'manual_refresh',
        ).catch(() => {});
        if (rewoundTask.worktreePath && this.hub.isHostOnline(rewoundTask.hostId)) {
          const writeLedgerPromise = this.hub
            .requestHost(
              rewoundTask.hostId,
              createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                worktreePath: rewoundTask.worktreePath,
                relPath: LEDGER_REL_PATH,
                content: rewoundLedger.markdown,
              }),
              2_500,
            )
            .catch(() => {});
          if (this.hub.hasHostCapability(rewoundTask.hostId, 'git.workspace.snapshot')) {
            await writeLedgerPromise;
          } else {
            void writeLedgerPromise;
          }
        }
      }
    } catch {
      // Best-effort ledger sync after rewind
    }

    const conversationMode: 'native_rollback' | 'portable_handoff_reset' = nativeRollback
      ? 'native_rollback'
      : 'portable_handoff_reset';

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.checkpoint.rewound',
      targetType: 'task',
      targetId: task.id,
      detail: {
        turnSeq: opts.turnSeq,
        refName: checkpointRow.refName,
        restoreFiles: opts.restoreFiles,
        restoredFiles,
        conversationMode,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        status: 'review',
        rewoundToTurnSeq: opts.turnSeq,
        restoreFiles: opts.restoreFiles,
      }),
    );

    return {
      ok: true,
      turnSeq: opts.turnSeq,
      restoreFiles: opts.restoreFiles,
      restoredFiles,
      refName: checkpointRow.refName,
      conversationMode,
    };
  }

  async getLatestSession(taskId: string): Promise<SessionRow | null> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
      .orderBy(desc(sessions.startedAt), desc(sessions.id));
    return rows.find((r) => !isSideChannelSessionRole(r.role)) ?? null;
  }

  /**
   * Persist live model / effort / permission changes to the active session row and
   * forward `session.set_model` / `session.set_permission` over WSS to the running Host adapter.
   */
  async applyLiveSettings(
    task: TaskRow,
    patch: { model?: string; effort?: string; permissionLevel?: PermissionLevel },
  ): Promise<{ forwarded: boolean }> {
    const staged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    if (staged && staged.targetHarness && (patch.model || patch.effort)) {
      const nextStaged: StagedSwitchState = {
        ...staged,
        ...(patch.model ? { targetModel: patch.model } : {}),
        ...(patch.effort ? { targetEffort: patch.effort } : {}),
      };
      await this.db
        .update(tasks)
        .set({ stagedSwitchJson: nextStaged, updatedAt: new Date() })
        .where(eq(tasks.id, task.id));
    }

    const latest = await this.getLatestSession(task.id);
    const prevPerm = (latest?.permissionLevel ?? task.permissionLevel) as PermissionLevel;
    const permChanged = Boolean(patch.permissionLevel && patch.permissionLevel !== prevPerm);
    if (!latest) {
      if (permChanged && patch.permissionLevel) {
        await this.recordExecutorMilestoneEvent(task.hostId, task.id, null, {
          kind: 'permission_updated',
          from: prevPerm,
          to: patch.permissionLevel,
          fromPermissionLevel: prevPerm,
          permissionLevel: patch.permissionLevel,
          forwarded: false,
        }).catch(() => {});
      }
      return { forwarded: false };
    }

    const sesUpd: Record<string, unknown> = {};
    if (patch.model) sesUpd.model = patch.model;
    if (patch.effort) sesUpd.effort = patch.effort;
    if (patch.permissionLevel) sesUpd.permissionLevel = patch.permissionLevel;
    if (Object.keys(sesUpd).length > 0) {
      await this.db.update(sessions).set(sesUpd).where(eq(sessions.id, latest.id));
    }

    const isLive =
      this.hub.isHostOnline(task.hostId) &&
      (latest.status === 'running' || latest.status === 'idle' || latest.status === 'starting' || latest.status === 'waiting_approval');
    if (!isLive) {
      if (permChanged && patch.permissionLevel) {
        await this.recordExecutorMilestoneEvent(task.hostId, task.id, latest.id, {
          kind: 'permission_updated',
          from: prevPerm,
          to: patch.permissionLevel,
          fromPermissionLevel: prevPerm,
          permissionLevel: patch.permissionLevel,
          forwarded: false,
        }).catch(() => {});
      }
      return { forwarded: false };
    }

    let forwarded = false;
    if (patch.model || patch.effort) {
      try {
        let runtimeChannel: RuntimeChannelConfig | undefined;
        const activeChannelId = latest.channelId ?? task.channelId ?? null;
        if (activeChannelId && this.channelService) {
          const resolved = await this.channelService.resolveRuntimeConfig(
            activeChannelId,
            patch.model ?? latest.model,
            latest.harness,
          );
          this.channelService.assertHostSupportsCustomChannels(task.hostId, resolved.row.wireProtocol);
          runtimeChannel = resolved.runtime;
        }
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionSetModelCommand>('session.set_model', {
            sessionId: latest.id,
            taskId: task.id,
            model: patch.model ?? latest.model,
            effort: patch.effort ?? latest.effort,
            ...(runtimeChannel ? { channel: runtimeChannel } : {}),
          }),
          5_000,
        );
        forwarded = true;
      } catch {
        // Legacy host or exited process will pick up DB values on next stateless resume
      }
    }
    if (patch.permissionLevel) {
      let permForwarded = false;
      try {
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionSetPermissionCommand>('session.set_permission', {
            sessionId: latest.id,
            taskId: task.id,
            permissionLevel: patch.permissionLevel,
          }),
          5_000,
        );
        forwarded = true;
        permForwarded = true;
      } catch {
        // Ignore on legacy host or exited process
      }
      if (permChanged) {
        await this.recordExecutorMilestoneEvent(task.hostId, task.id, latest.id, {
          kind: 'permission_updated',
          from: prevPerm,
          to: patch.permissionLevel,
          fromPermissionLevel: prevPerm,
          permissionLevel: patch.permissionLevel,
          forwarded: permForwarded,
        }).catch(() => {});
      }
    }
    return { forwarded };
  }

  private async markOrphanCodexForkRolloutsTakenOver(task: TaskRow): Promise<void> {
    const targetTitle = task.title.replace(/^\[接管\]\s*/, '').trim();
    const targetCwd = normalizeWorkspacePathForCompare(task.worktreePath);
    if (!targetTitle && !targetCwd) return;
    const cutoff = new Date(Date.now() - 5 * 60_000);
    const candidates = await this.db
      .select()
      .from(externalSessions)
      .where(
        and(
          eq(externalSessions.hostId, task.hostId),
          eq(externalSessions.harness, 'codex'),
          gt(externalSessions.updatedAtExt, cutoff),
        ),
      );
    for (const row of candidates) {
      const rowTitle = row.title.replace(/^\[接管\]\s*/, '').trim();
      const rowCwd = normalizeWorkspacePathForCompare(row.cwd);
      const titleMatch = Boolean(targetTitle && rowTitle === targetTitle);
      const cwdMatch = Boolean(targetCwd && rowCwd === targetCwd);
      if (!titleMatch && !cwdMatch) continue;
      const prevSummary =
        row.summaryJson && typeof row.summaryJson === 'object'
          ? (row.summaryJson as Record<string, unknown>)
          : {};
      if (prevSummary.takenOverTaskId === task.id && !row.activeWriting) continue;
      await this.db
        .update(externalSessions)
        .set({
          activeWriting: false,
          summaryJson: { ...prevSummary, takenOverTaskId: task.id },
        })
        .where(eq(externalSessions.id, row.id))
        .catch(() => {});
    }
  }

  private collectTaskBridgeLineage(
    task: TaskRow,
    targetHarness?: HarnessKind,
  ): {
    additionalSourceHarnesses: string[];
    inheritedBridgeMcps: string[];
    inheritedBridgeSkills: string[];
    returningToOriginHarness: boolean;
  } {
    const additionalSourceHarnesses = new Set<string>();
    const inheritedBridgeMcps = new Set<string>();
    const inheritedBridgeSkills = new Set<string>();

    const addHarness = (raw?: string | null) => {
      const h = (raw ?? '').trim().toLowerCase();
      if (h) additionalSourceHarnesses.add(h);
    };

    const sourceRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const originHarness = (
      task.originalHarness?.trim() ||
      (typeof sourceRef?.sourceHarness === 'string' ? sourceRef.sourceHarness.trim() : '')
    ).toLowerCase();

    if (targetHarness && originHarness && targetHarness.toLowerCase() === originHarness) {
      return {
        additionalSourceHarnesses: [],
        inheritedBridgeMcps: [],
        inheritedBridgeSkills: [],
        returningToOriginHarness: true,
      };
    }

    addHarness(task.originalHarness);
    if (typeof sourceRef?.sourceHarness === 'string') {
      addHarness(sourceRef.sourceHarness);
    }

    const prevStaged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    if (prevStaged?.fromHarness && (!originHarness || prevStaged.fromHarness.toLowerCase() === originHarness)) {
      addHarness(prevStaged.fromHarness);
    }
    for (const m of prevStaged?.bridgeMcpNames ?? []) {
      if (typeof m === 'string' && m.trim()) inheritedBridgeMcps.add(m.trim());
    }
    for (const s of prevStaged?.bridgeSkillSlugs ?? []) {
      if (typeof s === 'string' && s.trim() && !isHarnessInternalBuiltinSkillSlug(s)) {
        inheritedBridgeSkills.add(s.trim());
      }
    }

    const anchors = (task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {};
    for (const [, anchor] of Object.entries(anchors)) {
      for (const m of anchor?.bridgedMcps ?? []) {
        if (typeof m === 'string' && m.trim()) inheritedBridgeMcps.add(m.trim());
      }
      for (const s of anchor?.bridgedSkills ?? []) {
        if (typeof s === 'string' && s.trim() && !isHarnessInternalBuiltinSkillSlug(s)) {
          inheritedBridgeSkills.add(s.trim());
        }
      }
    }

    return {
      additionalSourceHarnesses: Array.from(additionalSourceHarnesses),
      inheritedBridgeMcps: Array.from(inheritedBridgeMcps),
      inheritedBridgeSkills: Array.from(inheritedBridgeSkills),
      returningToOriginHarness: false,
    };
  }

  async evaluateTaskSwitchPreflight(
    task: TaskRow,
    opts: {
      targetHarness: HarnessKind;
      targetHostId?: string | null;
      targetChannelId?: string | null;
      targetModel?: string;
    },
  ) {
    const [recentEvents, imageArtRows] = await Promise.all([
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt)),
      this.db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'image')))
        .limit(1),
    ]);
    const sourceRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const importedEvents = convertImportedMessagesToHandoffEvents(
      sourceRef?.importedMessages,
      typeof sourceRef?.importedCutoffTimestamp === 'string'
        ? sourceRef.importedCutoffTimestamp
        : undefined,
    );
    const prevStaged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    const sourceHarness = prevStaged?.fromHarness || task.harness;
    const anchors = (task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {};
    const targetAnchor = lookupHarnessAnchor(
      anchors,
      opts.targetHarness,
      opts.targetChannelId ?? null,
      task.sourceRefJson,
    );
    const lineage = this.collectTaskBridgeLineage(task, opts.targetHarness);
    return evaluateSwitchPreflight(this.db, this.hub, {
      hostId: task.hostId,
      targetHostId: opts.targetHostId,
      worktreePath: task.worktreePath,
      excludeTaskId: task.id,
      sourceHarness,
      ...lineage,
      targetHarness: opts.targetHarness,
      targetChannelId: opts.targetChannelId ?? null,
      targetModel: opts.targetModel,
      events: recentEvents.map((e) => ({
        id: e.id,
        seq: Number(e.seq),
        sessionId: e.sessionId,
        eventType: e.eventType,
        payloadJson: e.payloadJson,
        createdAt: e.createdAt,
      })),
      importedEvents,
      hasImageArtifacts: imageArtRows.length > 0,
      hasNativeAnchor: Boolean(targetAnchor?.externalThreadId),
    });
  }

  /**
   * One-click cross-executor handoff inside the SAME worktree (FR-QUO-04, FR-QUO-08).
   * Supports 3 orthogonal modes:
   * - `stage`: Standby mode (待命模式) — interrupts/anchors source session & prepares bridge metadata without burning tokens.
   * - `resume_interrupted`: Breakpoint continuation — inspects `## 中断现场` / offline file delta without duplicating user bubbles.
   * - `execute`: Switch & send a clean follow-up prompt (or consume a staged switch).
   */
  async switchExecutor(
    task: TaskRow,
    taskService: TaskService | undefined,
    opts: {
      targetHarness: HarnessKind;
      targetChannelId?: string | null;
      targetModel?: string;
      targetEffort?: string;
      executionMode?: 'stage' | 'resume_interrupted' | 'execute';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      reason?: string;
      followUpPrompt?: string;
      attachments?: AttachmentPayload[];
      chips?: ComposerChipPayload[];
      collaborationMode?: 'plan' | 'default';
      targetContextWindowTokens?: number;
      forceFreshSession?: boolean;
      recordSwitchHistory?: boolean;
      /** Bind replacement ownership before the Host can emit the first token. */
      expectedSessionId?: string;
      systemEvent?: boolean;
      beforeStart?: (sessionId: string) => Promise<void>;
      assertOwner?: (sessionId: string) => Promise<void>;
      interruptConflictingTasks?: boolean;
      /** Re-checked immediately before launching the new session; returns true to abort without starting it. */
      shouldAbortSessionStart?: () => Promise<boolean> | boolean;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    sessionId: string;
    staged?: boolean;
    ledgerWritten?: boolean;
    ledgerStored?: boolean;
    warnings?: string[];
    handoffPath: string;
    handoffTempPath?: string;
    handoffSource?: 'explicit_skill' | 'auto_snapshot';
    handoffMarkdown: string;
    handoffMode: 'full_portable_handoff' | 'delta_since_target_last_seen';
    estimatedTokens: number;
    wasPausedFromRunning?: boolean;
    bridgedMcps?: string[];
    bridgedSkills?: string[];
  }> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }
    if (opts.shouldAbortSessionStart && (await opts.shouldAbortSessionStart())) {
      throw new SessionHandoffAbortedError('SESSION_HANDOFF_ABORTED: workflow run cancelled before handoff');
    }
    const worktreePath = task.worktreePath;
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const prevStaged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    const fromHarnessLabel = prevStaged?.fromHarness || task.harness;
    const executionMode: 'stage' | 'resume_interrupted' | 'execute' =
      opts.executionMode ?? (opts.followUpPrompt?.trim() ? 'execute' : 'resume_interrupted');
    if (opts.actor && !opts.actor.startsWith('system:') && executionMode !== 'stage') {
      void this.learningService
        ?.ingestLiveOperationSignal({
          projectId: task.projectId,
          projectName: project.name,
          hostId: task.hostId,
          taskId: task.id,
          harness: opts.targetHarness,
          model: opts.targetModel || task.model,
          text: `手动切换执行器 ${fromHarnessLabel}/${task.model} -> ${opts.targetHarness}/${opts.targetModel || task.model}${opts.reason ? `（${opts.reason}）` : ''}`,
          signalTypeOverride: 'executor_override',
        })
        .catch(() => {});
    }
    const nextCollaborationMode: 'plan' | 'default' =
      opts.collaborationMode ??
      prevStaged?.collaborationMode ??
      (task.collaborationMode === 'plan' ? 'plan' : 'default');

    const prevSession = await this.getLatestSession(task.id);
    if (opts.expectedSessionId && prevSession?.id !== opts.expectedSessionId) {
      throw new Error('执行器已变更，本次切换已失效');
    }
    const wasPausedFromRunning =
      task.status === 'running' ||
      prevSession?.status === 'running' ||
      prevSession?.status === 'starting' ||
      prevSession?.status === 'waiting_approval';
    await this.teardownPriorTaskSessions(task, opts.actor, { reason: 'executor_switch' });
    await this.supersedePendingApprovals(task.id).catch(() => {});

    // If caller confirmed taking over a concurrently occupied directory, cleanly close conflicting task sessions first
    if (opts.interruptConflictingTasks) {
      const conflicts = await findConflictingDirectoryTasks(this.db, task.hostId, worktreePath, task.id);
      for (const c of conflicts) {
        const [conflictTask] = await this.db.select().from(tasks).where(eq(tasks.id, c.taskId)).limit(1);
        if (!conflictTask) continue;
        await this.teardownPriorTaskSessions(conflictTask, opts.actor, { reason: 'directory_handoff' });
        await this.db
          .update(tasks)
          .set({ status: 'review', updatedAt: new Date() })
          .where(eq(tasks.id, conflictTask.id));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: conflictTask.id,
            status: 'review',
            interruptedByDirectoryHandoff: task.id,
          }),
        );
      }
    }

    // Re-read fresh task row so harnessAnchorsJson includes the watermark just recorded above
    const [freshTaskRow] = await this.db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
    if (freshTaskRow) task = freshTaskRow;

    const getDiffFallback = async () => {
      if (taskService) {
        return taskService.getDiff(task).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 }));
      }
      const res = await this.hub
        .requestHost<{ files?: Array<{ path?: string; additions?: number; deletions?: number }> }>(
          task.hostId,
          createWSFrame<WorktreeDiffCommand>('git.worktree.diff', {
            worktreePath: task.worktreePath!,
            baseBranch: task.baseBranch || project.defaultBranch || 'main',
          }),
          8_000,
        )
        .catch(() => null);
      return { files: res?.files ?? [], totalAdditions: 0, totalDeletions: 0 };
    };

    // Gather persisted events, prior sessions, live worktree diff, and workspace snapshot
    const [recentEvents, priorSessions, diffSummary, currentSnapshot] = await Promise.all([
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt)),
      this.db
        .select()
        .from(sessions)
        .where(eq(sessions.taskId, task.id))
        .orderBy(asc(sessions.startedAt)),
      getDiffFallback(),
      captureHostWorkspaceSnapshot(this.hub, task.hostId, task.worktreePath),
    ]);

    const sourceRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const importedEvents = convertImportedMessagesToHandoffEvents(
      sourceRef?.importedMessages,
      typeof sourceRef?.importedCutoffTimestamp === 'string'
        ? sourceRef.importedCutoffTimestamp
        : undefined,
    );

    const normalizedLiveEvents = recentEvents.map((e) => ({
      id: e.id,
      seq: Number(e.seq),
      sessionId: e.sessionId,
      eventType: e.eventType,
      payloadJson: e.payloadJson,
      createdAt: e.createdAt,
    }));

    // Auto-resolve capability bridge plan whenever caller did not pass explicit lists
    let bridgeMcpNames = Array.isArray(opts.bridgeMcpNames) ? opts.bridgeMcpNames : [];
    let bridgeSkillSlugs = Array.isArray(opts.bridgeSkillSlugs)
      ? opts.bridgeSkillSlugs.filter((s) => !isHarnessInternalBuiltinSkillSlug(s))
      : [];
    let ruleFilesToAnchor: string[] = prevStaged?.ruleFilesToAnchor ?? [];

    const prevChannelId = task.channelId ?? null;
    const nextChannelId = opts.targetChannelId ?? null;
    const fromChannelId =
      prevStaged?.fromChannelId !== undefined ? prevStaged.fromChannelId : prevChannelId;
    const fromModel = prevStaged?.fromModel || task.model;
    const fromEffort = prevStaged?.fromEffort || task.effort;

    const rawPreparedHandoff =
      sourceRef?.preparedHandoff && typeof sourceRef.preparedHandoff === 'object'
        ? (sourceRef.preparedHandoff as PreparedHandoffRecord)
        : null;
    const latestMsgIdForHandoff = await this.getLatestTaskMessageEventId(task.id);
    const hasFreshExplicitHandoff = Boolean(
      rawPreparedHandoff &&
        rawPreparedHandoff.source === 'explicit_skill' &&
        typeof rawPreparedHandoff.markdown === 'string' &&
        rawPreparedHandoff.markdown.trim().length > 0 &&
        rawPreparedHandoff.atMessageEventId === latestMsgIdForHandoff,
    );

    const factorySubChannelIds = await this.listFactorySubscriptionChannelIds();
    const targetChannelIsFactorySub = Boolean(
      nextChannelId && factorySubChannelIds.has(nextChannelId),
    );
    const resolvedTargetHarness: HarnessKind = targetChannelIsFactorySub
      ? 'droid'
      : opts.targetHarness;
    const isSameExecutorSwitch =
      resolvedTargetHarness === fromHarnessLabel && nextChannelId === (fromChannelId ?? null);
    // Cross-harness switches launch a clean fresh session carrying Worktree + Handoff unless caller
    // explicitly passes `forceFreshSession: false`; same-executor model switches hot-resume the native thread.
    const effectiveForceFresh = opts.forceFreshSession ?? !isSameExecutorSwitch;
    const sourceIsSharedDroidSub =
      fromHarnessLabel === 'droid' && (!fromChannelId || factorySubChannelIds.has(fromChannelId));
    const targetIsSharedDroidSub =
      resolvedTargetHarness === 'droid' && (!nextChannelId || targetChannelIsFactorySub);
    const findTargetAnchor = () =>
      targetIsSharedDroidSub
        ? lookupSharedDroidAnchor(
            task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
            nextChannelId,
            task.sourceRefJson,
            factorySubChannelIds,
          )
        : lookupHarnessAnchor(
            task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
            resolvedTargetHarness,
            nextChannelId,
            task.sourceRefJson,
          );

    const lineage = this.collectTaskBridgeLineage(task, resolvedTargetHarness);
    const shouldRecomputeBridges =
      lineage.returningToOriginHarness ||
      opts.bridgeMcpNames === undefined ||
      opts.bridgeSkillSlugs === undefined ||
      ruleFilesToAnchor.length === 0;
    if (shouldRecomputeBridges) {
      const preflight = await evaluateSwitchPreflight(this.db, this.hub, {
        hostId: task.hostId,
        worktreePath: task.worktreePath,
        excludeTaskId: task.id,
        sourceHarness: fromHarnessLabel,
        ...lineage,
        targetHarness: resolvedTargetHarness,
        targetChannelId: nextChannelId,
        targetModel: opts.targetModel,
        events: normalizedLiveEvents,
        importedEvents,
        hasNativeAnchor: Boolean(!effectiveForceFresh && findTargetAnchor()?.externalThreadId),
      }).catch(() => null);
      if (preflight) {
        if (lineage.returningToOriginHarness || opts.bridgeMcpNames === undefined) {
          bridgeMcpNames = preflight.autoBridgeMcps;
        }
        if (lineage.returningToOriginHarness || opts.bridgeSkillSlugs === undefined) {
          bridgeSkillSlugs = preflight.autoBridgeSkills;
        }
        if (ruleFilesToAnchor.length === 0) ruleFilesToAnchor = preflight.ruleFilesToAnchor;
      } else if (lineage.returningToOriginHarness) {
        bridgeMcpNames = [];
        bridgeSkillSlugs = [];
      }
    }

    const reason = opts.reason?.trim() || 'Manual or quota-triggered cross-executor switch';
    const cleanFollowUp = opts.followUpPrompt?.trim() || '';
    const followUp = cleanFollowUp
      ? formatPromptWithChips(cleanFollowUp, opts.chips, opts.targetHarness)
      : undefined;

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    const isStageRevertCandidate =
      executionMode === 'stage' &&
      Boolean(prevStaged) &&
      opts.targetHarness === (fromHarnessLabel as HarnessKind) &&
      nextChannelId === (fromChannelId ?? null);
    const explicitModel =
      opts.targetModel?.trim() || (isStageRevertCandidate ? prevStaged?.fromModel?.trim() || '' : '');
    const explicitEffort =
      opts.targetEffort?.trim() || (isStageRevertCandidate ? prevStaged?.fromEffort?.trim() || '' : '');
    let nextModel = explicitModel || defaultModels[opts.targetHarness].model;
    let nextEffort = explicitEffort || defaultModels[opts.targetHarness].effort;
    if (!nextChannelId && opts.targetHarness !== 'pty') {
      const live = await resolveLiveHarnessModel(
        this.db,
        task.hostId,
        opts.targetHarness,
        nextModel,
        nextEffort,
      ).catch(() => null);
      if (!explicitModel && live?.model) nextModel = live.model;
      if (live?.effort) nextEffort = live.effort;
    } else if (nextChannelId && this.channelService) {
      const resolvedCh = await this.channelService
        .resolveRuntimeConfig(nextChannelId, nextModel, opts.targetHarness)
        .catch(() => null);
      if (resolvedCh) {
        const matchedDef = (resolvedCh.row.modelsJson ?? []).find(
          (m) => m.id.trim().toLowerCase() === resolvedCh.effectiveModel.trim().toLowerCase(),
        );
        if (matchedDef?.efforts && matchedDef.efforts.length > 0) {
          nextEffort = clampEffortForModel(nextEffort, matchedDef.efforts, matchedDef.defaultEffort);
        }
      }
    }

    // Mode 1: Staged Switch (待命模式) — immediately pause running work & active Goal Mode,
    // snapshot/preserve the portable Handoff + Ledger (<0.5s), and enter clean Standby waiting for next task!
    if (executionMode === 'stage') {
      let effectiveHarness: HarnessKind = resolvedTargetHarness;
      let effectiveModel = nextModel;
      if (nextChannelId && this.channelService) {
        const resolved = await this.channelService.resolveRuntimeConfig(
          nextChannelId,
          nextModel,
          resolvedTargetHarness,
        );
        effectiveHarness =
          resolved.row.wireProtocol === 'factory_subscription'
            ? 'droid'
            : SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(resolvedTargetHarness)
              ? resolvedTargetHarness
              : (resolved.row.carrierHarness as HarnessKind);
        effectiveModel = resolved.effectiveModel;
      }

      const isBlankTask = !prevSession && recentEvents.length === 0 && importedEvents.length === 0;
      const isRevertingToSource =
        Boolean(prevStaged) &&
        effectiveHarness === (fromHarnessLabel as HarnessKind) &&
        nextChannelId === (fromChannelId ?? null);

      const stagedHasNativeAnchor = Boolean(
        !effectiveForceFresh &&
          (effectiveHarness === 'droid' && (!nextChannelId || targetChannelIsFactorySub)
            ? lookupSharedDroidAnchor(
                task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
                nextChannelId,
                task.sourceRefJson,
                factorySubChannelIds,
              )?.externalThreadId
            : lookupHarnessAnchor(
                task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
                effectiveHarness,
                nextChannelId,
                task.sourceRefJson,
              )?.externalThreadId),
      );

      const currentGoal = task.goalJson as TaskGoalContract | null | undefined;
      const pausedGoalContract: TaskGoalContract | null =
        ((!isBlankTask && !isRevertingToSource) || wasPausedFromRunning) &&
        currentGoal &&
        (currentGoal.status === 'active' || currentGoal.status === 'verifying')
          ? {
              ...currentGoal,
              status: 'paused',
              updatedAt: new Date().toISOString(),
            }
          : null;

      let stageHandoffSource: 'explicit_skill' | 'auto_snapshot' | undefined;
      let stageHandoffMarkdown = '';
      let stageHandoffPath = '';
      let stageLedgerWritten = false;
      let stageLedgerStored = false;
      let stageHandoffTempPath = '';
      let stageEstimatedTokens = 0;

      if (!isBlankTask && !isRevertingToSource) {
        const diffFiles = Array.isArray(diffSummary.files)
          ? (diffSummary.files as Array<{ path?: string; additions?: number; deletions?: number }>)
          : [];
        const [taskSwitches, existingLedgerArt, imageArtList, disk] = await Promise.all([
          this.db
            .select()
            .from(executorSwitches)
            .where(eq(executorSwitches.taskId, task.id))
            .orderBy(asc(executorSwitches.createdAt)),
          this.db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'ledger')))
            .orderBy(desc(artifacts.createdAt))
            .limit(1),
          this.db
            .select({ filePath: artifacts.filePath, title: artifacts.title })
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'image')))
            .orderBy(desc(artifacts.createdAt))
            .limit(12),
          this.hub.requestHost<{ exists: boolean; content: string }>(
            task.hostId,
            createWSFrame<ArtifactReadCommand>('git.artifact.read', {
              worktreePath, relPath: LEDGER_REL_PATH, asBase64: false,
            }),
            5_000,
          ).catch(() => null),
        ]);

        const ledger = buildTaskProgressLedger({
          task,
          events: normalizedLiveEvents,
          importedEvents,
          priorSessions,
          switches: taskSwitches,
          diffFiles,
          existingLedgerMarkdown: disk?.exists ? disk.content : existingLedgerArt[0]?.contentText ?? null,
          trigger: 'executor_switch',
        });

        const bridgedSkillPaths = bridgeSkillSlugs.map((slug) => `.agents/task/skills/${slug}/SKILL.md`);
        if (hasFreshExplicitHandoff && rawPreparedHandoff) {
          stageHandoffSource = 'explicit_skill';
          stageHandoffMarkdown = rawPreparedHandoff.markdown;
          stageEstimatedTokens = Math.ceil(Buffer.byteLength(stageHandoffMarkdown, 'utf8') / 4);
        } else {
          stageHandoffSource = 'auto_snapshot';
          const targetAnchorForStage = !effectiveForceFresh ? findTargetAnchor() : null;
          const workspaceDeltaForStage = targetAnchorForStage
            ? diffWorkspaceSnapshots(targetAnchorForStage.workspaceSnapshot, currentSnapshot)
            : null;
          const autoStageHandoff = buildDynamicPortableHandoff({
            task,
            fromHarness: fromHarnessLabel,
            toHarness: effectiveHarness,
            targetChannelId: nextChannelId,
            targetModel: effectiveModel,
            targetContextWindowTokens: opts.targetContextWindowTokens,
            events: normalizedLiveEvents,
            importedEvents,
            priorSessions: effectiveForceFresh ? [] : priorSessions,
            diffFiles,
            ledgerPath: LEDGER_FILE_PATH,
            targetAnchor: targetAnchorForStage,
            workspaceDelta: workspaceDeltaForStage,
            bridgedMcpNames: bridgeMcpNames,
            bridgedSkillPaths,
            ruleFilesToAnchor,
            imageAssetPaths: imageArtList
              .filter((a) => Boolean(a.filePath))
              .map((a) => ({ path: a.filePath!, label: a.title })),
            reason,
          });
          stageHandoffMarkdown = autoStageHandoff.markdown;
          stageEstimatedTokens = autoStageHandoff.estimatedTokens;
        }

        // A failed read leaves ownership of the notes unknown. Never overwrite that file.
        const ledgerWrite = disk && await this.hub.requestHost<{ path: string }>(
          task.hostId,
          createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
            worktreePath, relPath: LEDGER_REL_PATH, content: ledger.markdown,
          }),
          5_000,
        ).catch(() => null);
        stageLedgerWritten = Boolean(ledgerWrite?.path?.trim());
        stageLedgerStored = await upsertTaskLedgerArtifact(
          this.db, task.id, prevSession?.id ?? null, ledger, 'executor_switch', stageLedgerWritten,
        ).then(() => true, () => false);
        if (!stageLedgerWritten && stageHandoffSource === 'auto_snapshot') {
          stageHandoffMarkdown = stageHandoffMarkdown.replaceAll(LEDGER_FILE_PATH, '账本（磁盘写入失败）');
        }
        const stageWriteRes = await this.hub
            .requestHost<{ path: string; tempPath?: string }>(
              task.hostId,
              createWSFrame<WriteHandoffCommand>('git.write_handoff', {
                worktreePath,
                content: stageHandoffMarkdown,
                taskId: task.id,
              }),
              5_000,
            )
            .catch(() => null);
        stageHandoffPath = stageWriteRes?.path?.trim() ?? '';
        stageHandoffTempPath = stageWriteRes?.tempPath?.trim() ?? '';
      }

      const stagedState: StagedSwitchState | null =
        isBlankTask || isRevertingToSource
          ? null
          : {
              fromHarness: fromHarnessLabel,
              fromChannelId,
              fromModel,
              fromEffort,
              targetHarness: effectiveHarness,
              targetChannelId: nextChannelId,
              targetModel: effectiveModel,
              targetEffort: nextEffort,
              collaborationMode: nextCollaborationMode,
              bridgeMcpNames,
              bridgeSkillSlugs,
              ruleFilesToAnchor,
              handoffSource: stageHandoffSource,
              handoffPath: stageHandoffPath || undefined,
              handoffTempPath: stageHandoffTempPath || undefined,
              wasPausedFromRunning,
              forceFreshSession: effectiveForceFresh,
              reason,
              stagedAt: new Date().toISOString(),
            };

      const shouldSetReviewStatus = wasPausedFromRunning || task.status === 'running';
      await this.db
        .update(tasks)
        .set({
          harness: effectiveHarness,
          channelId: nextChannelId,
          model: effectiveModel,
          effort: nextEffort,
          collaborationMode: nextCollaborationMode,
          stagedSwitchJson: stagedState,
          ...(shouldSetReviewStatus ? { status: 'review' } : {}),
          ...(pausedGoalContract ? { goalJson: pausedGoalContract } : {}),
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, task.id));

      if (isResidentEvolutionTask(task)) {
        void this.learningService
          ?.syncResidentAutomationExecutor({
            ...task,
            harness: effectiveHarness,
            channelId: nextChannelId,
            model: effectiveModel,
            effort: nextEffort,
            stagedSwitchJson: stagedState,
          })
          .catch(() => {});
      }

      if (isRevertingToSource) {
        const recentTail = await this.db
          .select({
            id: hostEvents.id,
            eventType: hostEvents.eventType,
            payloadJson: hostEvents.payloadJson,
          })
          .from(hostEvents)
          .where(eq(hostEvents.taskId, task.id))
          .orderBy(desc(hostEvents.createdAt))
          .limit(10);
        const staleStagedIds: string[] = [];
        for (const ev of recentTail) {
          const payload = ev.payloadJson as Record<string, unknown> | null | undefined;
          if (ev.eventType === 'status' && payload?.kind === 'executor_staged') {
            staleStagedIds.push(ev.id);
          } else {
            break;
          }
        }
        if (staleStagedIds.length > 0) {
          await this.db
            .delete(hostEvents)
            .where(inArray(hostEvents.id, staleStagedIds))
            .catch(() => {});
        }
      }

      if (!isBlankTask && !isRevertingToSource) {
        const shouldRecordStagedMilestone =
          !prevStaged ||
          prevStaged.targetHarness !== effectiveHarness ||
          (prevStaged.targetChannelId ?? null) !== nextChannelId;
        if (shouldRecordStagedMilestone) {
          await this.recordExecutorMilestoneEvent(task.hostId, task.id, prevSession?.id ?? null, {
            kind: 'executor_staged',
            fromHarness: fromHarnessLabel,
            toHarness: effectiveHarness,
            model: effectiveModel,
            bridgedMcps: bridgeMcpNames,
            bridgedSkills: bridgeSkillSlugs,
            handoffSource: stageHandoffSource,
            wasPausedFromRunning,
            willResumeNativeThread: stagedHasNativeAnchor,
          });
        }
        if (opts.recordSwitchHistory) {
          await this.db.insert(executorSwitches).values({
            id: `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            taskId: task.id,
            fromSessionId: prevSession?.id ?? null,
            toSessionId: null,
            fromHarness: fromHarnessLabel,
            toHarness: effectiveHarness,
            fromChannelId: prevChannelId,
            toChannelId: nextChannelId,
            reason,
            handoffMarkdown:
              stageHandoffMarkdown || `# 待命切回 (${fromHarnessLabel} → ${effectiveHarness})\n\n${reason}`,
          });
        }
      }

      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: task.id,
          ...(shouldSetReviewStatus ? { status: 'review' } : {}),
          ...(pausedGoalContract ? { goal: pausedGoalContract } : {}),
          harness: effectiveHarness,
          channelId: nextChannelId,
          model: effectiveModel,
          effort: nextEffort,
          switchedFrom: fromHarnessLabel,
          stagedSwitch: stagedState,
        }),
      );

      return {
        sessionId: '',
        staged: !isRevertingToSource,
        ledgerWritten: stageLedgerWritten,
        ledgerStored: stageLedgerStored,
        handoffPath: stageHandoffPath,
        ...(stageHandoffTempPath ? { handoffTempPath: stageHandoffTempPath } : {}),
        ...(stageHandoffSource ? { handoffSource: stageHandoffSource } : {}),
        handoffMarkdown: stageHandoffMarkdown,
        handoffMode: stagedHasNativeAnchor
          ? 'delta_since_target_last_seen'
          : 'full_portable_handoff',
        estimatedTokens: stageEstimatedTokens,
        wasPausedFromRunning,
        bridgedMcps: bridgeMcpNames,
        bridgedSkills: bridgeSkillSlugs,
      };
    }

    // Fast path: blank chat session with zero turns and zero imported external turns yet —
    // no handoff file or handoff wrapper needed!
    if (!prevSession && recentEvents.length === 0 && importedEvents.length === 0) {
      let resolvedNextTitle = task.title;
      if (followUp && PLACEHOLDER_CHAT_TITLES.has(task.title)) {
        const firstLine = followUp
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (firstLine) resolvedNextTitle = firstLine.slice(0, 48);
      }

      if (!followUp) {
        let effectiveHarness: HarnessKind = resolvedTargetHarness;
        let effectiveModel = nextModel;
        if (nextChannelId && this.channelService) {
          const resolved = await this.channelService.resolveRuntimeConfig(
            nextChannelId,
            nextModel,
            resolvedTargetHarness,
          );
          effectiveHarness =
            resolved.row.wireProtocol === 'factory_subscription'
              ? 'droid'
              : SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(resolvedTargetHarness)
                ? resolvedTargetHarness
                : (resolved.row.carrierHarness as HarnessKind);
          effectiveModel = resolved.effectiveModel;
        }
        await this.db
          .update(tasks)
          .set({
            harness: effectiveHarness,
            channelId: nextChannelId,
            model: effectiveModel,
            effort: nextEffort,
            collaborationMode: nextCollaborationMode,
            stagedSwitchJson: null,
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: task.id,
            harness: effectiveHarness,
            channelId: nextChannelId,
            model: effectiveModel,
            switchedFrom: fromHarnessLabel,
          }),
        );
        return {
          sessionId: '',
          handoffPath: '',
          handoffMarkdown: '',
          handoffMode: 'full_portable_handoff',
          estimatedTokens: 0,
        };
      }

      if (resolvedNextTitle !== task.title) {
        await this.db
          .update(tasks)
          .set({ title: resolvedNextTitle, updatedAt: new Date() })
          .where(eq(tasks.id, task.id));
        task = { ...task, title: resolvedNextTitle };
      }

      const freshSession = await this.startSessionForTask(task, project, {
        harness: opts.targetHarness,
        channelId: nextChannelId,
        model: nextModel,
        effort: nextEffort,
        initialPrompt: followUp,
        userVisiblePrompt: cleanFollowUp,
        attachments: opts.attachments,
        chips: opts.chips,
        collaborationMode: nextCollaborationMode,
        bridgeMcpNames,
        bridgeSkillSlugs,
      });

      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: task.id,
          title: task.title,
          harness: freshSession.harness,
          channelId: nextChannelId,
          model: freshSession.model,
          switchedFrom: fromHarnessLabel,
        }),
      );
      return {
        sessionId: freshSession.id,
        handoffPath: '',
        handoffMarkdown: '',
        handoffMode: 'full_portable_handoff',
        estimatedTokens: 0,
        bridgedMcps: bridgeMcpNames,
        bridgedSkills: bridgeSkillSlugs,
      };
    }

    const diffFiles = Array.isArray(diffSummary.files)
      ? (diffSummary.files as Array<{ path?: string; additions?: number; deletions?: number }>)
      : [];

    const [taskSwitches, existingLedgerArt, existingLedgerDisk, imageArtList] = await Promise.all([
      this.db
        .select()
        .from(executorSwitches)
        .where(eq(executorSwitches.taskId, task.id))
        .orderBy(asc(executorSwitches.createdAt)),
      this.db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'ledger')))
        .orderBy(desc(artifacts.createdAt))
        .limit(1),
      this.hub
        .requestHost<{ exists?: boolean; content?: string }>(
          task.hostId,
          createWSFrame<ArtifactReadCommand>('git.artifact.read', {
            worktreePath,
            relPath: LEDGER_REL_PATH,
            asBase64: false,
          }),
          6_000,
        )
        .catch(() => null),
      this.db
        .select({ filePath: artifacts.filePath, title: artifacts.title })
        .from(artifacts)
        .where(and(eq(artifacts.taskId, task.id), eq(artifacts.kind, 'image')))
        .orderBy(desc(artifacts.createdAt))
        .limit(12),
    ]);

    const ledger = buildTaskProgressLedger({
      task,
      events: normalizedLiveEvents,
      importedEvents,
      priorSessions,
      switches: taskSwitches,
      diffFiles,
      existingLedgerMarkdown:
        (existingLedgerDisk?.exists ? existingLedgerDisk.content : null) ??
        existingLedgerArt[0]?.contentText ??
        null,
      trigger: executionMode === 'resume_interrupted' ? 'turn_failed' : 'executor_switch',
    });

    const targetAnchor = !effectiveForceFresh ? findTargetAnchor() : null;
    const workspaceDelta = targetAnchor
      ? diffWorkspaceSnapshots(targetAnchor.workspaceSnapshot, currentSnapshot)
      : null;
    const bridgedSkillPaths = bridgeSkillSlugs.map((slug) => `.agents/task/skills/${slug}/SKILL.md`);

    const autoHandoff = buildDynamicPortableHandoff({
      task,
      fromHarness: fromHarnessLabel,
      toHarness: resolvedTargetHarness,
      targetChannelId: nextChannelId,
      targetModel: nextModel,
      targetContextWindowTokens: opts.targetContextWindowTokens,
      events: normalizedLiveEvents,
      importedEvents,
      priorSessions: effectiveForceFresh ? [] : priorSessions,
      diffFiles,
      ledgerPath: LEDGER_FILE_PATH,
      targetAnchor,
      workspaceDelta,
      bridgedMcpNames: bridgeMcpNames,
      bridgedSkillPaths,
      ruleFilesToAnchor,
      imageAssetPaths: imageArtList
        .filter((a) => Boolean(a.filePath))
        .map((a) => ({ path: a.filePath!, label: a.title })),
      reason,
      followUpPrompt: followUp,
    });
    const handoffSource: 'explicit_skill' | 'auto_snapshot' = hasFreshExplicitHandoff
      ? 'explicit_skill'
      : 'auto_snapshot';
    let handoffMarkdown =
      hasFreshExplicitHandoff && rawPreparedHandoff ? rawPreparedHandoff.markdown : autoHandoff.markdown;
    const handoff =
      hasFreshExplicitHandoff && rawPreparedHandoff
        ? {
            mode: 'full_portable_handoff' as const,
            markdown: handoffMarkdown,
            estimatedTokens: Math.ceil(Buffer.byteLength(handoffMarkdown, 'utf8') / 4),
            byteLength: Buffer.byteLength(handoffMarkdown, 'utf8'),
            includedEventCount: autoHandoff.includedEventCount,
            resumeExternalThreadId: undefined,
          }
        : autoHandoff;

    // Zero-Handoff Native Thread Hot Resume:
    // Applies to same-executor live model switches and opted-in Droid multi-account swaps on the same native thread.
    const isZeroHandoffNativeResume =
      !hasFreshExplicitHandoff &&
      !effectiveForceFresh &&
      (isSameExecutorSwitch ||
        (opts.forceFreshSession === false && sourceIsSharedDroidSub && targetIsSharedDroidSub)) &&
      Boolean(targetAnchor?.externalThreadId) &&
      handoff.mode === 'delta_since_target_last_seen' &&
      handoff.includedEventCount === 0 &&
      !workspaceDelta?.hasChanges;

    const ledgerWriteRes =
      !isZeroHandoffNativeResume && existingLedgerDisk
        ? await this.hub
            .requestHost<{ path: string }>(
              task.hostId,
              createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                worktreePath,
                relPath: LEDGER_REL_PATH,
                content: ledger.markdown,
              }),
              10_000,
            )
            .catch(() => null)
        : null;
    const ledgerWritten = Boolean(ledgerWriteRes?.path?.trim());
    if (!ledgerWritten && !isZeroHandoffNativeResume && handoffSource === 'auto_snapshot') {
      handoffMarkdown = handoffMarkdown.replaceAll(LEDGER_FILE_PATH, '账本（磁盘写入失败）');
    }
    const handoffWriteRes = isZeroHandoffNativeResume
      ? null
      : await this.hub
            .requestHost<{ path: string; tempPath?: string }>(
              task.hostId,
              createWSFrame<WriteHandoffCommand>('git.write_handoff', {
                worktreePath,
                content: handoffMarkdown,
                taskId: task.id,
              }),
            )
            .catch(() => null);
    const handoffPath = handoffWriteRes?.path?.trim() ?? '';
    const handoffTempPath = handoffWriteRes?.tempPath?.trim() ?? '';
    const handoffDisplayRef = handoffTempPath
      ? `\`${handoffTempPath}\`${handoffPath ? '（工作区副本：`' + handoffPath + '`）' : ''}`
      : handoffPath ? `\`${handoffPath}\`` : '';
    const modeHint =
      handoffSource === 'explicit_skill'
        ? '/handoff 权威技能交接单（已保留原稿，全新干净会话）'
        : handoff.mode === 'delta_since_target_last_seen'
          ? `增量回切（原生线程热恢复，仅补发离开后的 ${handoff.includedEventCount} 条增量事件，约 ${handoff.estimatedTokens} tokens）`
          : `结构化账本 + 权威便携交接（账本约 ${ledger.estimatedTokens} tokens）`;

    const bridgeHints: string[] = [];
    if (bridgeMcpNames.length > 0) {
      bridgeHints.push(`已自动桥接激活原引擎 MCP：${bridgeMcpNames.map((n) => `\`${n}\``).join('、')}`);
    }
    if (bridgedSkillPaths.length > 0) {
      bridgeHints.push(`已镜像激活 Skill：${bridgedSkillPaths.map((p) => `\`${p}\``).join('、')}（请优先读取）`);
    }
    if (ruleFilesToAnchor.length > 0) {
      bridgeHints.push(`项目规范锚点：${ruleFilesToAnchor.map((r) => `\`${r}\``).join('、')}`);
    }
    if (handoff.mode === 'delta_since_target_last_seen' && workspaceDelta?.hasChanges) {
      const touched = [...workspaceDelta.modified, ...workspaceDelta.added, ...workspaceDelta.deleted].slice(0, 15);
      bridgeHints.push(
        `离线期间其他引擎修改了 ${touched.length} 个文件（${touched.map((f) => `\`${f}\``).join('、')}），编辑前必须先重新读取最新磁盘内容！`,
      );
    }
    const bridgeSuffix = bridgeHints.length > 0 ? ` ${bridgeHints.join('；')}。` : '';

    const hasHandoffFile = Boolean(handoffPath || handoffTempPath);
    const fileReadInstruction =
      handoff.mode === 'delta_since_target_last_seen' && hasHandoffFile && ledgerWritten
        ? `请先阅读 ${handoffDisplayRef} 中的离线增量变更与磁盘对账清单（全局进度见 \`.agents/task/ledger.md\`）`
        : ledgerWritten && hasHandoffFile
          ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度、中断现场与待办（权威交接详情见 ${handoffDisplayRef}）`
          : ledgerWritten
            ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度、中断现场与待办`
            : hasHandoffFile
              ? `请先阅读 ${handoffDisplayRef} 了解上下文与当前改动`
              : '';

    // Avoid duplicating ledger.markdown inline when handoffMarkdown already references it cleanly
    const inlineFallbackBody = handoffMarkdown.slice(0, 12_000);
    const silentRelayDirective =
      '请静默消化背景上下文，严禁向用户输出交接汇报、进度盘点罗列、账本/交接单文件路径、环境桥接细节或模型切换说明，直接以原会话连续视角继续执行。';

    let handoffPrompt: string;
    if (isZeroHandoffNativeResume) {
      if (followUp) {
        handoffPrompt = followUp;
      } else if (executionMode === 'resume_interrupted') {
        handoffPrompt =
          `当前线程完整上下文与工具记忆已保留。${silentRelayDirective}请直接从上一轮中断处继续推进剩余未完成的步骤，严禁重复已完成工作。`;
      } else {
        handoffPrompt =
          `当前线程完整上下文与工具记忆已保留。${silentRelayDirective}请基于当前进度直接继续推进。`;
      }
    } else if (executionMode === 'resume_interrupted' && !followUp) {
      handoffPrompt = fileReadInstruction
        ? `你正在断点接管会话 ${task.id}（由 ${fromHarnessLabel} 切换至 ${resolvedTargetHarness} · ${modeHint}）。${fileReadInstruction}。${bridgeSuffix}${silentRelayDirective}请先静默核查账本中「中断现场 (Interrupted Turn State)」涉及的文件是否处于半成品状态，确认无残缺后直接从断点继续推进剩余待办，严禁从头重做已完成步骤。`
        : `你正在断点接管原 ${fromHarnessLabel} 会话（切换至 ${resolvedTargetHarness}）。${bridgeSuffix}\n\n${inlineFallbackBody}\n\n${silentRelayDirective}请先静默核查上述中断现场涉及的文件状态，随后从断点继续推进剩余待办，严禁重做已完成步骤。`;
    } else if (fileReadInstruction) {
      handoffPrompt = followUp
        ? `你正在接手会话 ${task.id}（由 ${fromHarnessLabel} 切换至 ${resolvedTargetHarness} · ${modeHint}）。${fileReadInstruction}。${bridgeSuffix}${silentRelayDirective}请直接执行用户的最新指令：\n\n${followUp}`
        : `你正在接手会话 ${task.id}（由 ${fromHarnessLabel} 切换至 ${resolvedTargetHarness} · ${modeHint}）。${fileReadInstruction}。${bridgeSuffix}${silentRelayDirective}请基于当前进度继续处理：${task.title}`;
    } else {
      handoffPrompt = followUp
        ? `以下是此前任务的结构化进度账本与交接摘要（由 ${fromHarnessLabel} 切换至 ${resolvedTargetHarness}）：${bridgeSuffix}\n\n${inlineFallbackBody}\n\n${silentRelayDirective}请基于以上上下文直接回复用户最新消息：\n\n${followUp}`
        : `以下是此前任务的结构化进度账本与交接摘要（由 ${fromHarnessLabel} 切换至 ${resolvedTargetHarness}）：${bridgeSuffix}\n\n${inlineFallbackBody}\n\n${silentRelayDirective}请基于以上上下文继续处理：${task.title}`;
    }

    // Record original preferred executor on manual/auto breakpoint recovery switches so
    // the UI & safe-point return can offer a 1-click return once original quota recovers.
    if (
      executionMode === 'resume_interrupted' &&
      !task.originalHarness &&
      (opts.targetHarness !== fromHarnessLabel || nextChannelId !== (fromChannelId ?? null))
    ) {
      let shouldRememberOriginal = task.status === 'failed';
      if (!shouldRememberOriginal) {
        const srcQuotas = await this.db
          .select({ status: quotaStates.status, modelKey: quotaStates.modelKey, harness: quotaStates.harness })
          .from(quotaStates)
          .where(eq(quotaStates.hostId, task.hostId));
        shouldRememberOriginal = fromChannelId
          ? srcQuotas.some((q) => q.modelKey === `channel:${fromChannelId}` && q.status === 'exhausted')
          : srcQuotas.some(
              (q) => q.harness === fromHarnessLabel && !q.modelKey.startsWith('channel:') && q.status === 'exhausted',
            );
      }
      if (shouldRememberOriginal) {
        const resolvedOriginalModel =
          prevStaged?.fromModel ||
          (task.harness === fromHarnessLabel
            ? task.model
            : lookupHarnessAnchor(
                task.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null,
                fromHarnessLabel,
                fromChannelId ?? null,
                task.sourceRefJson,
              )?.model || '');
        await this.db
          .update(tasks)
          .set({
            originalHarness: fromHarnessLabel,
            originalChannelId: fromChannelId ?? null,
            originalModel: resolvedOriginalModel || null,
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id))
          .catch(() => {});
      }
    }

    if (opts.shouldAbortSessionStart && (await opts.shouldAbortSessionStart())) {
      throw new SessionHandoffAbortedError('SESSION_HANDOFF_ABORTED: workflow run cancelled before session start');
    }

    let newSession: SessionRow;
    try {
      if (opts.expectedSessionId && (await this.getLatestSession(task.id))?.id !== opts.expectedSessionId) {
        throw new Error('执行器已变更，本次切换已失效');
      }
      newSession = await this.startSessionForTask(task, project, {
        systemEvent: opts.systemEvent,
        beforeStart: opts.beforeStart,
        assertOwner: opts.assertOwner,
        harness: resolvedTargetHarness,
        channelId: nextChannelId,
        model: nextModel,
        effort: nextEffort,
        initialPrompt: handoffPrompt,
        // Zero timeline pollution: only record user's clean text (or null on breakpoint auto-resume)
        userVisiblePrompt: cleanFollowUp ? cleanFollowUp : null,
        attachments: opts.attachments,
        resumeThreadId: effectiveForceFresh
          ? undefined
          : (handoff.resumeExternalThreadId ||
            (isZeroHandoffNativeResume ? targetAnchor?.externalThreadId : undefined)),
        parentSessionId: prevSession?.id,
        handoffSummary: isZeroHandoffNativeResume ? '' : handoffMarkdown,
        chips: opts.chips,
        collaborationMode: nextCollaborationMode,
        bridgeMcpNames,
        bridgeSkillSlugs,
      });
    } catch (startErr) {
      // Atomic failure recovery: keep harnessAnchorsJson intact and preserve/write stagedSwitchJson
      // so the user can retry or switch to another engine cleanly without losing handoff context.
      const isCrossExecutor =
        opts.targetHarness !== fromHarnessLabel || nextChannelId !== prevChannelId;
      if ((prevStaged || isCrossExecutor) && !opts.expectedSessionId) {
        const recoveryStaged: StagedSwitchState = {
          fromHarness: fromHarnessLabel,
          fromChannelId,
          fromModel,
          fromEffort,
          targetHarness: opts.targetHarness,
          targetChannelId: nextChannelId,
          targetModel: nextModel,
          targetEffort: nextEffort,
          collaborationMode: nextCollaborationMode,
          bridgeMcpNames,
          bridgeSkillSlugs,
          ruleFilesToAnchor,
          reason,
          stagedAt: prevStaged?.stagedAt ?? new Date().toISOString(),
        };
        await this.db
          .update(tasks)
          .set({
            stagedSwitchJson: recoveryStaged,
            status: 'failed',
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id))
          .catch(() => {});
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: task.id,
            status: 'failed',
            stagedSwitch: recoveryStaged,
          }),
        );
      }
      throw startErr;
    }

    // Once session.start is acknowledged, no ancillary failure may masquerade as a failed start.
    const warnings: string[] = [];
    const bestEffort = async (name: string, action: () => Promise<unknown>) => {
      try {
        await action();
      } catch {
        warnings.push(name);
      }
    };
    await bestEffort('milestone', () => this.recordExecutorMilestoneEvent(task.hostId, task.id, newSession.id, {
      kind: 'executor_switched',
      fromHarness: fromHarnessLabel,
      toHarness: newSession.harness,
      model: newSession.model,
      handoffMode: handoff.mode,
      handoffSource,
      executionMode,
      resumedNativeThread: Boolean(!effectiveForceFresh && handoff.resumeExternalThreadId),
      bridgedMcps: bridgeMcpNames,
      bridgedSkills: bridgeSkillSlugs,
      offlineChangedFilesCount: workspaceDelta?.hasChanges
        ? workspaceDelta.modified.length + workspaceDelta.added.length + workspaceDelta.deleted.length
        : 0,
    }));

    // Clear consumed preparedHandoff / pendingExplicitHandoff from sourceRefJson now that the new session owns it
    if (sourceRef && ('preparedHandoff' in sourceRef || 'pendingExplicitHandoff' in sourceRef)) {
      const cleanedRef = { ...sourceRef };
      delete cleanedRef.preparedHandoff;
      delete cleanedRef.pendingExplicitHandoff;
      await this.db
        .update(tasks)
        .set({ sourceRefJson: cleanedRef, updatedAt: new Date() })
        .where(eq(tasks.id, task.id))
        .catch(() => {});
    }

    const swId = `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const writeSwitch = () => this.db.insert(executorSwitches).values({
      id: swId,
      taskId: task.id,
      fromSessionId: prevSession?.id ?? null,
      toSessionId: newSession.id,
      fromHarness: fromHarnessLabel,
      toHarness: newSession.harness,
      fromChannelId: prevChannelId,
      toChannelId: nextChannelId,
      reason,
      handoffMarkdown,
    }).onConflictDoNothing({ target: executorSwitches.id });
    await bestEffort('switch_history', () => writeSwitch().catch(() => writeSwitch()));

    if (!isZeroHandoffNativeResume) {
      await bestEffort('handoff_artifact', () => this.db.insert(artifacts).values({
        id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: task.id,
        sessionId: newSession.id,
        kind: 'handoff',
        title: `交接摘要 (${fromHarnessLabel} → ${newSession.harness} · ${handoffSource === 'explicit_skill' ? '/handoff 技能原稿' : handoff.mode === 'delta_since_target_last_seen' ? '增量回切' : '自动快照'})`,
        filePath: handoffPath || null,
        mimeType: 'text/markdown',
        contentText: handoffMarkdown,
        metaJson: {
          mode: handoff.mode,
          source: handoffSource,
          ...(handoffTempPath ? { tempPath: handoffTempPath } : {}),
          estimatedTokens: handoff.estimatedTokens,
          byteLength: handoff.byteLength,
          bridgedMcps: bridgeMcpNames,
          bridgedSkills: bridgeSkillSlugs,
        },
      }));
    }

    if (isResidentEvolutionTask(task)) {
      void this.learningService
        ?.syncResidentAutomationExecutor({
          ...task,
          harness: newSession.harness,
          channelId: nextChannelId,
          model: newSession.model,
          effort: nextEffort,
          stagedSwitchJson: null,
        })
        .catch(() => {});
    }

    const ledgerStored = await upsertTaskLedgerArtifact(
      this.db, task.id, newSession.id, ledger, 'executor_switch', ledgerWritten,
    ).then(() => true, () => false);
    if (!ledgerStored) warnings.push('ledger_artifact');
    if (!ledgerWritten) warnings.push('ledger_disk');
    await bestEffort('audit', () => recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.executor.switched',
      targetType: 'task',
      targetId: task.id,
      detail: {
        fromHarness: fromHarnessLabel,
        toHarness: newSession.harness,
        toChannelId: nextChannelId,
        toModel: newSession.model,
        executionMode,
        reason,
        warnings,
        ledgerStored,
        ledgerWritten,
        handoffPath,
        ...(handoffTempPath ? { handoffTempPath } : {}),
        handoffSource,
        handoffMode: handoff.mode,
        estimatedTokens: handoff.estimatedTokens,
        bridgedMcps: bridgeMcpNames,
        bridgedSkills: bridgeSkillSlugs,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    }));

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        harness: newSession.harness,
        channelId: nextChannelId,
        model: newSession.model,
        switchedFrom: fromHarnessLabel,
        handoffMode: handoff.mode,
        handoffSource,
        stagedSwitch: null,
        preparedHandoff: null,
      }),
    );

    return {
      sessionId: newSession.id,
      staged: false,
      warnings,
      ledgerStored,
      ledgerWritten,
      handoffPath,
      ...(handoffTempPath ? { handoffTempPath } : {}),
      handoffSource,
      handoffMarkdown,
      handoffMode: handoff.mode,
      estimatedTokens: handoff.estimatedTokens,
      bridgedMcps: bridgeMcpNames,
      bridgedSkills: bridgeSkillSlugs,
    };
  }

  async resetContext(
    task: TaskRow,
    taskService: TaskService,
    opts: {
      action: 'compact' | 'clear';
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    ok: true;
    action: 'compact' | 'clear';
    sessionId?: string;
    estimatedTokens?: number;
  }> {
    let sessionId: string | undefined;
    let estimatedTokens: number | undefined;

    if (opts.action === 'compact') {
      const switched = await this.switchExecutor(task, taskService, {
        targetHarness: task.harness as HarnessKind,
        targetChannelId: task.channelId ?? null,
        targetModel: task.model,
        targetEffort: task.effort,
        forceFreshSession: true,
        reason: '上下文压缩 (/compact)',
        actor: opts.actor,
        ip: opts.ip,
        userAgent: opts.userAgent,
      });
      sessionId = switched.sessionId;
      estimatedTokens = switched.estimatedTokens;
    } else {
      await this.interruptTask(task, opts.actor);
      await this.db
        .update(sessions)
        .set({
          status: 'completed',
          externalThreadId: null,
          endedAt: new Date(),
        })
        .where(eq(sessions.taskId, task.id));
      await this.db
        .update(tasks)
        .set({ status: 'review', updatedAt: new Date() })
        .where(eq(tasks.id, task.id));
    }

    const boundaryText =
      opts.action === 'compact'
        ? '上下文已压缩为 16k 便携摘要'
        : '上下文已清空，下一条消息将开启全新会话';
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const boundaryPayload: Record<string, unknown> = {
      kind: 'context_boundary',
      action: opts.action,
      text: boundaryText,
    };
    const evId = `cev_${crypto.randomUUID().replace(/-/g, '')}`;
    await this.db.insert(hostEvents).values({
      id: evId,
      hostId: task.hostId,
      seq: virtualSeq,
      sessionId: sessionId ?? null,
      taskId: task.id,
      eventType: 'status',
      payloadJson: boundaryPayload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        id: evId,
        seq: virtualSeq,
        hostId: task.hostId,
        sessionId: sessionId ?? undefined,
        taskId: task.id,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: boundaryPayload,
      }),
    );
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        contextAction: opts.action,
      }),
    );

    await recordAudit(this.db, {
      actor: opts.actor,
      action: `task.context.${opts.action}`,
      targetType: 'task',
      targetId: task.id,
      detail: { action: opts.action, sessionId, estimatedTokens },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return { ok: true, action: opts.action, sessionId, estimatedTokens };
  }

  async forkTask(
    task: TaskRow,
    taskService: TaskService,
    opts: {
      fromEventId?: string;
      fromSeq?: number;
      title?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<TaskRow> {
    const [taskSessions, rawAllEvents] = await Promise.all([
      this.db.select().from(sessions).where(eq(sessions.taskId, task.id)),
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq)),
    ]);

    const supervisorSessionIds =
      task.role === 'supervisor'
        ? new Set<string>()
        : new Set(taskSessions.filter((s) => s.role === 'supervisor').map((s) => s.id));
    const allEvents =
      supervisorSessionIds.size > 0
        ? rawAllEvents.filter((e) => !e.sessionId || !supervisorSessionIds.has(e.sessionId))
        : rawAllEvents;

    const rawImported =
      task.sourceRefJson &&
      typeof task.sourceRefJson === 'object' &&
      Array.isArray((task.sourceRefJson as Record<string, unknown>).importedMessages)
        ? ((task.sourceRefJson as Record<string, unknown>).importedMessages as Array<{
            id?: string;
            role: 'user' | 'assistant' | 'tool' | 'system' | 'reasoning';
            text: string;
            timestamp?: string;
          }>)
        : [];

    let slice = allEvents;
    let importedSlice = rawImported;

    if (opts.fromEventId) {
      const requestedId = opts.fromEventId.trim();
      const wsSeqMatch = requestedId.match(/^ws_(-?\d+)(?:_.*)?$/);
      const targetSeq =
        typeof opts.fromSeq === 'number' && Number.isFinite(opts.fromSeq)
          ? opts.fromSeq
          : wsSeqMatch
            ? Number(wsSeqMatch[1])
            : undefined;

      if (requestedId.startsWith('hist-m-') && rawImported.length > 0) {
        const impKey = requestedId.slice('hist-m-'.length);
        const impIdx = rawImported.findIndex(
          (m, idx) => (m.id && m.id.trim() === impKey) || String(idx) === impKey,
        );
        if (impIdx < 0) {
          throw new Error('未找到目标历史分叉消息锚点，请先加载该段历史后重试');
        }
        let impEnd = impIdx + 1;
        while (impEnd < rawImported.length) {
          const m = rawImported[impEnd];
          if (m?.role === 'user' && !isInternalSystemUserPrompt(m.text)) {
            break;
          }
          impEnd++;
        }
        importedSlice = rawImported.slice(0, impEnd);
        slice = [];
      } else {
        let startIdx = allEvents.findIndex((e) => e.id === requestedId);
        if (startIdx < 0 && targetSeq !== undefined) {
          startIdx = allEvents.findIndex((e) => Number(e.seq) === targetSeq);
        }
        if (startIdx < 0) {
          throw new Error('未找到目标分叉消息锚点，请刷新当前会话后重试');
        }
        let endIdx = startIdx + 1;
        while (endIdx < allEvents.length) {
          const ev = allEvents[endIdx];
          const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
          if (
            ev.eventType === 'message' &&
            p.role === 'user' &&
            !isInternalSystemUserPrompt(typeof p.text === 'string' ? p.text : '')
          ) {
            break;
          }
          endIdx++;
        }
        slice = allEvents.slice(0, endIdx);
      }
    }

    const lastSliceEvent = slice[slice.length - 1];
    const lastImportedMsg = slice.length === 0 ? importedSlice[importedSlice.length - 1] : undefined;
    const cutoffMs = lastSliceEvent
      ? lastSliceEvent.createdAt instanceof Date
        ? lastSliceEvent.createdAt.getTime()
        : Date.parse(String(lastSliceEvent.createdAt))
      : lastImportedMsg?.timestamp
        ? Date.parse(lastImportedMsg.timestamp)
        : Number.POSITIVE_INFINITY;

    const allCheckpoints = await this.db
      .select()
      .from(threadCheckpoints)
      .where(eq(threadCheckpoints.taskId, task.id))
      .orderBy(desc(threadCheckpoints.turnSeq));
    const matchedCheckpoint = allCheckpoints.find((cp) => {
      const ts = cp.createdAt instanceof Date ? cp.createdAt.getTime() : Date.parse(String(cp.createdAt));
      return Number.isFinite(ts) && ts <= cutoffMs;
    });

    const baseBranch = matchedCheckpoint?.refName || task.branchName || task.baseBranch || 'main';
    const importedHandoffEvents =
      importedSlice.length > 0 ? convertImportedMessagesToHandoffEvents(importedSlice) : [];
    const handoff = buildDynamicPortableHandoff({
      task,
      fromHarness: task.harness,
      toHarness: task.harness,
      events: [
        ...importedHandoffEvents,
        ...slice.map((e) => ({
          id: e.id,
          seq: Number(e.seq),
          sessionId: e.sessionId,
          eventType: e.eventType,
          payloadJson: e.payloadJson,
          createdAt: e.createdAt,
        })),
      ],
      priorSessions: [],
      diffFiles: [],
      reason: 'Fork',
    });

    const baseTitle = (opts.title?.trim() || task.title).replace(/\s*·\s*Fork$/i, '').slice(0, 180);
    const description = [
      `你正在从历史会话「${task.title}」（${task.id}）分叉出的全新独立 Worktree 中继续工作。`,
      '',
      handoff.markdown,
      '',
      '请复述当前进展与下一步，然后等待新指令。',
    ].join('\n');

    const forked = await taskService.createTask({
      projectId: task.projectId,
      title: `${baseTitle} · Fork`,
      description,
      mode: 'worktree',
      baseBranch,
      harness: task.harness as HarnessKind,
      model: task.model,
      effort: task.effort,
      permissionLevel: task.permissionLevel as PermissionLevel,
      source: 'fork',
      sourceRefJson: {
        forkedFrom: {
          taskId: task.id,
          title: task.title,
          eventId: opts.fromEventId ?? null,
          checkpointTurnSeq: matchedCheckpoint?.turnSeq ?? null,
        },
      },
      actor: opts.actor,
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.forked',
      targetType: 'task',
      targetId: forked.id,
      detail: {
        sourceTaskId: task.id,
        fromEventId: opts.fromEventId ?? null,
        baseBranch,
        checkpointTurnSeq: matchedCheckpoint?.turnSeq ?? null,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    return forked;
  }

  private async buildFallbackHydrationPrompt(
    task: TaskRow,
    originalThreadId: string,
    currentSessionId: string,
    userPrompt: string,
    opts: {
      reason: 'codex_locked' | 'missing_session';
      harness: HarnessKind;
      extraHistoryMessages?: Array<{ role: 'user' | 'assistant'; text: string }>;
    },
  ): Promise<string> {
    const turns: Array<{ role: 'User' | 'Assistant'; text: string }> = [];
    const stripInlineImages = (raw: string) =>
      raw
        .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image-attachment]')
        .trim();

    const ref = (task.sourceRefJson ?? {}) as {
      importedMessages?: Array<{ role?: string; text?: string }>;
    };
    const seedMessages =
      Array.isArray(opts.extraHistoryMessages) && opts.extraHistoryMessages.length > 0
        ? opts.extraHistoryMessages
        : Array.isArray(ref.importedMessages)
          ? ref.importedMessages
          : [];

    for (const m of seedMessages) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const clean = stripInlineImages(typeof m.text === 'string' ? m.text : '');
      if (!clean) continue;
      turns.push({
        role: m.role === 'user' ? 'User' : 'Assistant',
        text: clean.length > 3000 ? `${clean.slice(0, 3000)}…` : clean,
      });
    }

    const priorEvents = await this.db
      .select()
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, task.id), ne(hostEvents.sessionId, currentSessionId)))
      .orderBy(asc(hostEvents.createdAt));

    for (const ev of priorEvents) {
      if (ev.eventType !== 'message') continue;
      const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<
        string,
        unknown
      >;
      const clean = stripInlineImages(typeof p.text === 'string' ? p.text : '');
      if (!clean) continue;
      const who: 'User' | 'Assistant' = p.role === 'user' ? 'User' : 'Assistant';
      const prev = turns[turns.length - 1];
      if (who === 'Assistant' && p.delta && prev && prev.role === 'Assistant') {
        const merged = prev.text + clean;
        prev.text = merged.length > 3000 ? `${merged.slice(0, 3000)}…` : merged;
      } else {
        turns.push({
          role: who,
          text: clean.length > 3000 ? `${clean.slice(0, 3000)}…` : clean,
        });
      }
    }

    const maxBytes = 24_000;
    const selected: Array<{ role: 'User' | 'Assistant'; text: string }> = [];
    let usedBytes = 0;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i]!;
      const block = `[${turn.role}]:\n${turn.text}`;
      const blockBytes = Buffer.byteLength(block, 'utf8') + 2;
      if (selected.length > 0 && usedBytes + blockBytes > maxBytes) {
        break;
      }
      if (blockBytes > maxBytes) {
        const sliced = sliceUtf8Bytes(turn.text, maxBytes - 64);
        selected.push({ role: turn.role, text: sliced.text });
        break;
      }
      selected.push(turn);
      usedBytes += blockBytes;
    }
    selected.reverse();

    const cleanRequest = userPrompt.trim();
    const isOnlyDuplicateTurn1UserPrompt =
      opts.reason === 'missing_session' &&
      selected.length === 1 &&
      selected[0]?.role === 'User' &&
      selected[0]?.text === cleanRequest;
    if (selected.length === 0 || isOnlyDuplicateTurn1UserPrompt) {
      return opts.reason === 'codex_locked'
        ? cleanRequest || '请继续执行当前工作区任务。'
        : cleanRequest;
    }

    const titleLine = task.title?.trim() ? `原会话标题：${task.title.trim()}\n\n` : '';
    const historyText = selected.map((t) => `[${t.role}]:\n${t.text}`).join('\n\n');
    const header =
      opts.reason === 'codex_locked'
        ? `[系统上下文承接：原 Codex 线程 ${originalThreadId} 当前正被本机另一客户端占用写入锁，已在同一工作目录自动派生新线程继续对话。以下是原会话的上下文记录，请直接无缝承接并响应用户的最新请求，无需提及线程派生。]`
        : `[系统上下文承接：原 ${opts.harness} 本地会话 ${originalThreadId} 无法由当前 CLI 进程直接原生恢复（如桌面端/IDE 与 headless CLI 本地存储隔离，或原线程尚未落盘），已在同一工作目录自动开启新线程并注入历史上下文。请直接无缝承接以下上下文并响应用户的最新请求，无需提及线程切换。]`;
    return [
      header,
      '',
      '<prior_conversation>',
      `${titleLine}${historyText}`,
      '</prior_conversation>',
      '',
      '<current_user_request>',
      cleanRequest || '请基于上述上下文简述当前进度并准备继续执行。',
      '</current_user_request>',
    ].join('\n');
  }

  private async getLatestTaskMessageEventId(taskId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: hostEvents.id })
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, taskId), eq(hostEvents.eventType, 'message')))
      .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
      .limit(1);
    return row?.id ?? null;
  }

  private async markPendingExplicitHandoff(
    taskId: string,
    sessionId: string,
    fromHarness: string,
    focusArgs?: string,
  ): Promise<void> {
    const [row] = await this.db
      .select({ sourceRefJson: tasks.sourceRefJson })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!row) return;
    const ref =
      row.sourceRefJson && typeof row.sourceRefJson === 'object'
        ? { ...(row.sourceRefJson as Record<string, unknown>) }
        : {};
    ref.pendingExplicitHandoff = {
      sessionId,
      fromHarness,
      ...(focusArgs?.trim() ? { focusArgs: focusArgs.trim() } : {}),
      requestedAt: new Date().toISOString(),
    };
    await this.db
      .update(tasks)
      .set({ sourceRefJson: ref, updatedAt: new Date() })
      .where(eq(tasks.id, taskId));
  }

  private async clearPreparedHandoffIfAny(task: TaskRow): Promise<void> {
    const currentRef =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    if (!currentRef || (!('preparedHandoff' in currentRef) && !('pendingExplicitHandoff' in currentRef))) {
      return;
    }
    const [fresh] = await this.db
      .select({ sourceRefJson: tasks.sourceRefJson })
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .limit(1);
    const ref =
      fresh?.sourceRefJson && typeof fresh.sourceRefJson === 'object'
        ? { ...(fresh.sourceRefJson as Record<string, unknown>) }
        : {};
    const hadPrepared = Boolean(ref.preparedHandoff);
    delete ref.preparedHandoff;
    delete ref.pendingExplicitHandoff;
    await this.db
      .update(tasks)
      .set({ sourceRefJson: ref, updatedAt: new Date() })
      .where(eq(tasks.id, task.id));
    if (hadPrepared) {
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: task.id,
          preparedHandoff: null,
        }),
      );
    }
  }

  private async capturePendingExplicitHandoffIfAny(
    hostId: string,
    taskId: string,
    sessionId?: string,
  ): Promise<void> {
    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!taskRow) return;
    const ref =
      taskRow.sourceRefJson && typeof taskRow.sourceRefJson === 'object'
        ? { ...(taskRow.sourceRefJson as Record<string, unknown>) }
        : {};
    const pending = ref.pendingExplicitHandoff as
      | { sessionId?: string; fromHarness?: string; focusArgs?: string; requestedAt?: string }
      | null
      | undefined;
    if (!pending || typeof pending !== 'object') return;
    if (sessionId && pending.sessionId && pending.sessionId !== sessionId) return;

    const targetSessionId = sessionId || pending.sessionId;
    const msgEvents = await this.db
      .select()
      .from(hostEvents)
      .where(
        targetSessionId
          ? and(
              eq(hostEvents.taskId, taskId),
              eq(hostEvents.sessionId, targetSessionId),
              eq(hostEvents.eventType, 'message'),
            )
          : and(eq(hostEvents.taskId, taskId), eq(hostEvents.eventType, 'message')),
      )
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));

    let lastUserIdx = -1;
    for (let i = msgEvents.length - 1; i >= 0; i -= 1) {
      const p = (msgEvents[i]?.payloadJson ?? {}) as Record<string, unknown>;
      if (p.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const turnAssistantChunks: string[] = [];
    for (const ev of msgEvents.slice(lastUserIdx + 1)) {
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      if (p.role === 'user') continue;
      const text = typeof p.text === 'string' ? p.text : '';
      if (!text) continue;
      if (p.delta && turnAssistantChunks.length > 0) {
        turnAssistantChunks[turnAssistantChunks.length - 1] += text;
      } else {
        turnAssistantChunks.push(text);
      }
    }
    const assistantMarkdown = turnAssistantChunks.join('\n\n').trim();

    let diskContent = '';
    if (taskRow.worktreePath && this.hub.isHostOnline(hostId)) {
      const diskRes = await this.hub
        .requestHost<{ exists?: boolean; content?: string }>(
          hostId,
          createWSFrame<ArtifactReadCommand>('git.artifact.read', {
            worktreePath: taskRow.worktreePath,
            relPath: 'handoff.md',
            asBase64: false,
          }),
          4_000,
        )
        .catch(() => null);
      if (diskRes?.exists && typeof diskRes.content === 'string') {
        diskContent = diskRes.content.trim();
      }
    }

    const diskIsStaleAutoSnapshot =
      diskContent.startsWith('# Cross-Harness Portable Handoff') && assistantMarkdown.length >= 40;
    const capturedMarkdown = (
      diskContent && !diskIsStaleAutoSnapshot ? diskContent : assistantMarkdown
    ).trim();

    delete ref.pendingExplicitHandoff;
    if (!capturedMarkdown) {
      await this.db
        .update(tasks)
        .set({ sourceRefJson: ref, updatedAt: new Date() })
        .where(eq(tasks.id, taskId));
      return;
    }

    let handoffPath = '.agents/task/handoff.md';
    let handoffTempPath: string | undefined;
    if (taskRow.worktreePath && this.hub.isHostOnline(hostId)) {
      const writeRes = await this.hub
        .requestHost<{ path: string; tempPath?: string }>(
          hostId,
          createWSFrame<WriteHandoffCommand>('git.write_handoff', {
            worktreePath: taskRow.worktreePath,
            content: capturedMarkdown,
            taskId,
          }),
          5_000,
        )
        .catch(() => null);
      if (writeRes?.path) handoffPath = writeRes.path;
      if (writeRes?.tempPath) handoffTempPath = writeRes.tempPath;
    }

    const atMessageEventId = await this.getLatestTaskMessageEventId(taskId);
    const prepared: PreparedHandoffRecord = {
      source: 'explicit_skill',
      markdown: capturedMarkdown,
      path: handoffPath,
      ...(handoffTempPath ? { tempPath: handoffTempPath } : {}),
      ...(pending.focusArgs ? { focusArgs: pending.focusArgs } : {}),
      fromHarness: pending.fromHarness || taskRow.harness,
      atMessageEventId,
      capturedAt: new Date().toISOString(),
    };
    ref.preparedHandoff = prepared;

    await this.db
      .update(tasks)
      .set({ sourceRefJson: ref, updatedAt: new Date() })
      .where(eq(tasks.id, taskId));

    await this.db
      .insert(artifacts)
      .values({
        id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId,
        sessionId: targetSessionId ?? null,
        kind: 'handoff',
        title: '/handoff 技能交接单',
        filePath: handoffPath,
        mimeType: 'text/markdown',
        contentText: capturedMarkdown,
        metaJson: {
          source: 'explicit_skill',
          ...(pending.focusArgs ? { focusArgs: pending.focusArgs } : {}),
          ...(handoffTempPath ? { tempPath: handoffTempPath } : {}),
        },
      })
      .catch(() => {});

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId,
        preparedHandoff: {
          source: prepared.source,
          path: prepared.path,
          ...(prepared.tempPath ? { tempPath: prepared.tempPath } : {}),
          ...(prepared.focusArgs ? { focusArgs: prepared.focusArgs } : {}),
          fromHarness: prepared.fromHarness,
          atMessageEventId: prepared.atMessageEventId,
          capturedAt: prepared.capturedAt,
        },
      }),
    );
  }

  private async recordUserMessageEvent(
    hostId: string,
    taskId: string,
    sessionId: string,
    text: string,
    attachments?: AttachmentPayload[],
    extra?: {
      steer?: boolean;
      systemEvent?: boolean;
      chips?: ComposerChipPayload[];
      worktreePath?: string | null;
      crossSession?: CrossSessionMessageMeta;
    },
  ): Promise<void> {
    // Use negative monotonic timestamp-based seq so user messages never collide with positive host seqs
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const canWriteAttachmentToDisk = Boolean(extra?.worktreePath && this.hub.isHostOnline(hostId));
    const savedAttachments =
      Array.isArray(attachments) && attachments.length > 0
        ? await Promise.all(
            attachments.slice(0, 8).map(async (att, idx) => {
              const lowMime = att.mimeType.toLowerCase();
              const isImg = lowMime.startsWith('image/');
              if (isImg && att.dataBase64 && att.dataBase64.length <= 5_500_000) {
                let savedRelPath: string | undefined;
                if (canWriteAttachmentToDisk && extra?.worktreePath) {
                  const extMatch = att.name.match(/\.(png|jpe?g|webp|gif)$/i);
                  const ext = extMatch ? extMatch[1]!.toLowerCase() : lowMime.includes('jpeg') ? 'jpg' : 'png';
                  const baseClean = att.name
                    .replace(/\.[^.]+$/, '')
                    .replace(/[^a-zA-Z0-9._-]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 40) || 'image';
                  const safeFileName = `img_${Date.now().toString(36)}_${idx}_${baseClean}.${ext}`;
                  const relPath = `attachments/${safeFileName}`;
                  const written = await this.hub
                    .requestHost<{ path?: string }>(
                      hostId,
                      createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                        worktreePath: extra.worktreePath,
                        relPath,
                        content: att.dataBase64,
                        isBase64: true,
                      }),
                      2_500,
                    )
                    .catch(() => null);
                  if (written?.path) {
                    savedRelPath = `.agents/task/${relPath}`;
                  }
                }
                return {
                  name: att.name,
                  mimeType: att.mimeType,
                  dataUrl: `data:${att.mimeType};base64,${att.dataBase64}`,
                  ...(savedRelPath ? { savedRelPath } : {}),
                };
              }
              const isText = lowMime.startsWith('text/') || TEXT_ATTACHMENT_EXT_RE.test(att.name);
              if (isText && att.dataBase64) {
                try {
                  const decoded = Buffer.from(att.dataBase64, 'base64').toString('utf8');
                  const sliced = sliceUtf8Bytes(decoded, MAX_SAVED_TEXT_ATTACHMENT_BYTES);
                  return {
                    name: att.name,
                    mimeType: att.mimeType,
                    textContent: sliced.text,
                    ...(sliced.truncated ? { textTruncated: true } : {}),
                  };
                } catch {
                  // fall through to metadata-only
                }
              }
              return {
                name: att.name,
                mimeType: att.mimeType,
              };
            }),
          )
        : undefined;

    const payload: Record<string, unknown> = {
      role: 'user',
      text,
      ...(savedAttachments ? { attachments: savedAttachments } : {}),
      ...(extra?.steer ? { steer: true } : {}),
      ...(extra?.systemEvent || extra?.crossSession ? { systemEvent: true, origin: 'system' } : {}),
      ...(extra?.chips && extra.chips.length > 0 ? { chips: extra.chips } : {}),
      ...(extra?.crossSession ? { crossSession: extra.crossSession } : {}),
    };

    const evId = `uev_${crypto.randomUUID().replace(/-/g, '')}`;
    await this.db.insert(hostEvents).values({
      id: evId,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'message',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        id: evId,
        seq: virtualSeq,
        hostId,
        sessionId,
        taskId,
        eventType: 'message',
        ts: new Date().toISOString(),
        payload,
      }),
    );
  }

  private async recordSessionErrorEvent(
    hostId: string,
    taskId: string,
    sessionId: string,
    message: string,
  ): Promise<void> {
    const virtualSeq = -Date.now() * 1000 - (Math.floor(Math.random() * 899) + 100);
    const payload = { message };
    const evId = `eev_${crypto.randomUUID().replace(/-/g, '')}`;
    await this.db.insert(hostEvents).values({
      id: evId,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'error',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
        id: evId,
        seq: virtualSeq,
        hostId,
        sessionId,
        taskId,
        eventType: 'error',
        ts: new Date().toISOString(),
        payload,
      }),
    );
  }

  private async selfHealDroidModelCatalog(
    hostId: string,
    parsedModels: string[],
    defaultModel: string,
  ): Promise<void> {
    const cleanIds = parsedModels.filter((m) => m.toLowerCase() !== 'auto');
    if (cleanIds.length === 0) return;

    const existing = await this.db
      .select()
      .from(modelCatalogs)
      .where(and(eq(modelCatalogs.hostId, hostId), eq(modelCatalogs.harness, 'droid')))
      .limit(1);
    const existingItems = Array.isArray(existing[0]?.modelsJson) ? existing[0].modelsJson : [];
    let existingSource = '';
    let hasRealModels = false;
    for (const item of existingItems) {
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if ('__catalogMeta' in obj && obj.__catalogMeta && typeof obj.__catalogMeta === 'object') {
          existingSource = String((obj.__catalogMeta as Record<string, unknown>).source ?? '');
        } else if ('id' in obj) {
          hasRealModels = true;
        }
      }
    }
    // Always overwrite non-live_rpc fallback/error catalogs with authoritative CLI built-in models
    if (existingSource === 'live_rpc' && hasRealModels) return;

    const now = new Date();
    const entries: ModelCatalogEntry[] = cleanIds.map((id) => ({
      id,
      displayName: id,
      provider: id.startsWith('claude-')
        ? 'anthropic'
        : id.startsWith('gpt-')
          ? 'openai'
          : id.startsWith('gemini-')
            ? 'google'
            : 'factory',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      supportsImageInput: true,
      isDefault: id.toLowerCase() === defaultModel.toLowerCase(),
    }));
    const catalog: HarnessModelCatalog = {
      harness: 'droid',
      installed: true,
      authenticated: true,
      source: 'local_config',
      defaultModel: entries.find((e) => e.isDefault)?.id ?? entries[0].id,
      defaultEffort: 'high',
      models: entries,
      probedAt: now.toISOString(),
    };
    const serialized = serializeCatalog(catalog);
    await this.db
      .insert(modelCatalogs)
      .values({
        id: `mcat_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        hostId,
        harness: 'droid',
        modelsJson: serialized,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [modelCatalogs.hostId, modelCatalogs.harness],
        set: {
          modelsJson: serialized,
          updatedAt: now,
        },
      });
    this.hub.broadcastToClients(
      createWSFrame<ModelsReportPayload>('models.report', {
        hostId,
        catalogs: [catalog],
      }),
    );
  }

  private async isLatestPrimarySession(taskId: string, sessionId?: string): Promise<boolean> {
    if (!sessionId) return true;
    const rows = await this.db
      .select({ id: sessions.id, role: sessions.role })
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
      .orderBy(desc(sessions.startedAt), desc(sessions.id));
    const latestPrimary = rows.find((r) => !isSideChannelSessionRole(r.role));
    return latestPrimary?.id === sessionId;
  }

  private async settleFailedTurn(
    hostId: string,
    env: SequencedEventEnvelope,
    sessionRow: { role: string | null; harness: string | null; status: string } | null,
    opts?: { reason?: string },
  ): Promise<void> {
    // Idempotent guard: never overwrite an already interrupted/released/failed session or fire duplicate listeners.
    if (
      sessionRow &&
      (sessionRow.status === 'failed' ||
        sessionRow.status === 'interrupted' ||
        sessionRow.status === 'released')
    ) {
      return;
    }

    if (env.sessionId) {
      this.clearSessionTimers(env.sessionId);
      const [settled] = await this.db.update(sessions).set({ status: 'failed' })
        .where(and(eq(sessions.id, env.sessionId), eq(sessions.hostId, hostId),
          env.taskId ? eq(sessions.taskId, env.taskId) : undefined,
          inArray(sessions.status, ['starting', 'running', 'waiting_approval', 'idle']))).returning();
      if (!settled) return;
    }

    if (!env.taskId) return;

    const sessionRole = sessionRow?.role ?? null;
    if (env.sessionId || !isSideChannelSessionRole(sessionRole)) {
      await expirePendingCliApprovals(
        this.db, this.hub,
        env.sessionId ? { taskId: env.taskId, sessionId: env.sessionId } : { taskId: env.taskId },
        opts?.reason === 'rate_limit'
          ? '已失效（会话配额耗尽已终止）'
          : '已失效（会话异常终止）',
      ).catch(() => {});
    }

    if (env.sessionId) {
      await this.recordSessionWatermark(env.taskId, env.sessionId).catch(() => {});
      await this.usageService?.recordEstimatedTurnIfMissing(hostId, env.taskId, env.sessionId).catch(() => {});
    }

    if (!isSideChannelSessionRole(sessionRole)) {
      const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
      if (!isLatest) return;
      {
        const [currentTask] = await this.db
          .select({ status: tasks.status, autoSwitchEnabled: tasks.autoSwitchEnabled })
          .from(tasks)
          .where(eq(tasks.id, env.taskId))
          .limit(1);

        if (!sessionRow && currentTask?.status === 'failed') {
          return;
        }

        if (
          currentTask &&
          currentTask.status !== 'plan_review' &&
          currentTask.status !== 'completed' &&
          currentTask.status !== 'cancelled'
        ) {
          if (currentTask.status !== 'failed') {
            await this.db
              .update(tasks)
              .set({ status: 'failed', updatedAt: new Date() })
              .where(and(eq(tasks.id, env.taskId), eq(tasks.status, currentTask.status)));
            this.hub.broadcastToClients(
              createWSFrame('task.updated', { taskId: env.taskId, status: 'failed' }),
            );
          }

          if (await this.isLatestPrimarySession(env.taskId, env.sessionId) && !(opts?.reason === 'rate_limit' && currentTask.autoSwitchEnabled)) {
            await this.pauseQueuedItems(env.taskId, { includeSystem: true }).catch(() => {});
          }
        }
      }
    }

    if (!isSideChannelSessionRole(sessionRole) && !await this.isLatestPrimarySession(env.taskId, env.sessionId)) return;
    const reason = typeof opts?.reason === 'string' && /^[a-z][a-z0-9_-]{0,80}$/i.test(opts.reason)
      ? opts.reason : 'failed';
    if (env.sessionId && !isSideChannelSessionRole(sessionRole)) {
      await this.recordExecutorMilestoneEvent(hostId, env.taskId, env.sessionId, {
        kind: 'turn_failed', status: 'failed', reason,
      }).catch(() => {});
    }
    for (const listener of this.turnSettledListeners) {
      void Promise.resolve(
        listener({
          hostId,
          taskId: env.taskId,
          sessionId: env.sessionId,
          sessionRole,
          status: 'failed',
          stopCause: {
            kind: reason === 'rate_limit' ? 'rate_limit' : 'failed',
            reason,
            sessionId: env.sessionId,
          },
        }),
      ).catch(() => {});
    }
  }

  /**
   * Self-heals a session that was prematurely marked `failed` during a transient WSS `socket_close`
   * in `session.start`, when the host reconnects seconds later and streams live events (`ready`,
   * `tool_call`, assistant `message`, or `turn: completed`) proving the subprocess actually ran.
   */
  private async revivePrematurelyFailedSession(
    env: SequencedEventEnvelope,
    sessionRow: {
      role: string | null;
      harness: string | null;
      channelId: string | null;
      status: string;
      externalThreadId: string | null;
    },
  ): Promise<void> {
    if (!env.sessionId || sessionRow.status !== 'failed') return;
    const now = new Date();
    await this.db
      .update(sessions)
      .set({ status: 'running', endedAt: null })
      .where(and(eq(sessions.id, env.sessionId), eq(sessions.status, 'failed')));
    sessionRow.status = 'running';

    const payload = (env.payload ?? {}) as Record<string, unknown>;
    const isSettlingIdle = env.eventType === 'status' && payload.status === 'idle';
    if (env.taskId && !isSideChannelSessionRole(sessionRow.role) && !isSettlingIdle) {
      const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
      if (isLatest) {
        const [curTask] = await this.db
          .select({ status: tasks.status })
          .from(tasks)
          .where(eq(tasks.id, env.taskId))
          .limit(1);
        if (curTask && curTask.status === 'failed') {
          await this.db
            .update(tasks)
            .set({ status: 'running', updatedAt: now })
            .where(eq(tasks.id, env.taskId));
          this.hub.broadcastToClients(
            createWSFrame('task.updated', { taskId: env.taskId, status: 'running' }),
          );
        }
      }
    }

    // Heal any just-failed wake_task automation run caused by the transient socket_close so
    // rotating schedules (e.g. 4-dimension self-optimization audit) advance runCount accurately.
    if (env.taskId) {
      const recentCutoff = new Date(Date.now() - 5 * 60_000);
      const recentFailedRuns = await this.db
        .select()
        .from(automationRuns)
        .where(
          and(
            eq(automationRuns.taskId, env.taskId),
            eq(automationRuns.status, 'failed'),
            gte(automationRuns.triggeredAt, recentCutoff),
          ),
        )
        .orderBy(desc(automationRuns.triggeredAt))
        .limit(1);
      const failedRun = recentFailedRuns[0];
      if (
        failedRun &&
        /disconnected|socket_close|offline|not connected/i.test(failedRun.note ?? '')
      ) {
        await this.db
          .update(automationRuns)
          .set({
            status: 'woken',
            note: `Woke existing task ${env.taskId} (recovered after transient reconnect)`,
          })
          .where(and(eq(automationRuns.id, failedRun.id), eq(automationRuns.status, 'failed')));
        const [autoRow] = await this.db
          .select({ id: automations.id, runCount: automations.runCount })
          .from(automations)
          .where(eq(automations.id, failedRun.automationId))
          .limit(1);
        if (autoRow) {
          await this.db
            .update(automations)
            .set({ runCount: (autoRow.runCount ?? 0) + 1 })
            .where(eq(automations.id, autoRow.id));
        }
      }
    }
  }

  private handleHostEvent(hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (!env.sessionId && !env.taskId) return Promise.resolve();
    const chainKey = env.sessionId ? `ses:${env.sessionId}` : `task:${env.taskId}`;
    const prev = this.hostEventChains.get(chainKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.processHostEvent(hostId, env));
    this.hostEventChains.set(chainKey, next);
    void next.finally(() => {
      if (this.hostEventChains.get(chainKey) === next) {
        this.hostEventChains.delete(chainKey);
      }
    });
    return next;
  }

  private async processHostEvent(hostId: string, env: SequencedEventEnvelope): Promise<void> {
    if (!env.sessionId && !env.taskId) return;
    const payload = (env.payload ?? {}) as Record<string, unknown>;

    if (env.sessionId && LIVE_ACTIVITY_EVENT_TYPES.has(env.eventType)) {
      this.cancelIdleAcpReleaseTimer(env.sessionId);
      const hadActivityEntry = this.lastSessionActivity.has(env.sessionId);
      let act = this.lastSessionActivity.get(env.sessionId);
      if (!act) {
        act = { lastAt: Date.now(), lastEventType: env.eventType, pendingCallIds: new Set() };
        this.lastSessionActivity.set(env.sessionId, act);
      } else {
        act.lastAt = Date.now();
        act.lastEventType = env.eventType;
      }
      const isWakeupEvent = AUTONOMOUS_WAKEUP_EVENT_TYPES.has(env.eventType);
      if (isWakeupEvent && act.idleSinceAt !== undefined) {
        act.postIdleLiveEvents = (act.postIdleLiveEvents ?? 0) + 1;
      }
      const callId =
        typeof payload.callId === 'string' && payload.callId.trim()
          ? payload.callId.trim()
          : typeof payload.toolCallId === 'string' && payload.toolCallId.trim()
            ? payload.toolCallId.trim()
            : '';
      if (env.eventType === 'tool_call' && callId) {
        act.pendingCallIds.add(callId);
      } else if (env.eventType === 'tool_result' && callId) {
        act.pendingCallIds.delete(callId);
      }

      // Detect autonomous post-idle background-job wakeups (e.g. Droid ACP streaming
      // background task results after returning `status: idle` without a client `Send()`),
      // as well as live execution resuming after a premature `socket_close` failure during `session.start`.
      const isProofOfAliveExecution =
        env.eventType === 'tool_call' ||
        env.eventType === 'reasoning' ||
        (env.eventType === 'message' && payload.role === 'assistant');
      const shouldCheckAutonomousWakeup =
        (isWakeupEvent &&
          (!hadActivityEntry ||
            act.postIdleLiveEvents === 1 ||
            (act.idleSinceAt !== undefined && !this.extendedAcpTurnWatchers.has(env.sessionId)))) ||
        (isProofOfAliveExecution && !hadActivityEntry);
      if (shouldCheckAutonomousWakeup) {
        const [liveSes] = await this.db
          .select({
            status: sessions.status,
            endedAt: sessions.endedAt,
            role: sessions.role,
            harness: sessions.harness,
            channelId: sessions.channelId,
            externalThreadId: sessions.externalThreadId,
          })
          .from(sessions)
          .where(eq(sessions.id, env.sessionId))
          .limit(1);
        if (liveSes && liveSes.status === 'failed' && isProofOfAliveExecution) {
          await this.revivePrematurelyFailedSession(env, liveSes).catch(() => {});
        } else if (liveSes && liveSes.status === 'idle' && liveSes.endedAt == null) {
          if (act.idleSinceAt === undefined) {
            act.idleSinceAt = Date.now();
          }
          act.postIdleLiveEvents = Math.max(1, act.postIdleLiveEvents ?? 0);
          await this.db
            .update(sessions)
            .set({ status: 'running' })
            .where(eq(sessions.id, env.sessionId));
          if (env.taskId && isAcpManagedHarness(liveSes.harness)) {
            this.armExtendedAcpTurnWatcher(hostId, env.taskId, env.sessionId, liveSes.role);
          }
          if (env.taskId && !isSideChannelSessionRole(liveSes.role)) {
            const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
            if (isLatest) {
              const [curTask] = await this.db
                .select({ status: tasks.status })
                .from(tasks)
                .where(eq(tasks.id, env.taskId))
                .limit(1);
              if (curTask && curTask.status === 'review') {
                await this.db
                  .update(tasks)
                  .set({ status: 'running', updatedAt: new Date() })
                  .where(eq(tasks.id, env.taskId));
                this.hub.broadcastToClients(
                  createWSFrame('task.updated', { taskId: env.taskId, status: 'running' }),
                );
              }
            }
          }
        }
      }

      if (this.extendedAcpTurnWatchers.has(env.sessionId)) {
        this.rescheduleExtendedAcpQuietTimer(env.sessionId);
      }
    }

    const needsSessionMeta =
      env.eventType === 'status' || isTerminalHostErrorPayload(env.eventType, payload);
    let sessionRow: {
      role: string | null;
      harness: string | null;
      channelId: string | null;
      status: string;
      externalThreadId: string | null;
    } | null = null;
    if (needsSessionMeta && env.sessionId) {
      const [row] = await this.db
        .select({
          taskId: sessions.taskId,
          hostId: sessions.hostId,
          role: sessions.role,
          harness: sessions.harness,
          channelId: sessions.channelId,
          status: sessions.status,
          externalThreadId: sessions.externalThreadId,
        })
        .from(sessions)
        .where(eq(sessions.id, env.sessionId))
        .limit(1);
      if (!row || row.hostId !== hostId || (env.taskId && env.taskId !== row.taskId)) return;
      if (!env.taskId) env = { ...env, taskId: row.taskId };
      if (!isSideChannelSessionRole(row.role) && !await this.isLatestPrimarySession(row.taskId, env.sessionId)) return;
      sessionRow = row ?? null;
    }

    if (env.eventType === 'status') {
      const extThread = typeof payload.externalThreadId === 'string' ? payload.externalThreadId : undefined;
      const statusStr = typeof payload.status === 'string' ? payload.status : undefined;
      const sessionRole = sessionRow?.role ?? null;
      const sessionHarness = sessionRow?.harness ?? null;

      if (statusStr === 'failed') {
        if (env.sessionId && extThread) {
          await this.db
            .update(sessions)
            .set({ externalThreadId: extThread })
            .where(eq(sessions.id, env.sessionId));
        }
        const errMsg =
          typeof payload.error === 'string'
            ? payload.error
            : typeof payload.message === 'string'
              ? payload.message
              : '';
        const legacyOutcome = await this.maybeHandleLegacyAcpPromptTimeout(
          hostId,
          env,
          sessionRow,
          errMsg,
        );
        if (legacyOutcome === 'suppressed') {
          return;
        }
        await this.settleFailedTurn(hostId, env, sessionRow, {
          reason: typeof payload.reason === 'string' ? payload.reason : errMsg || undefined,
        });
        return;
      }

      // Revive a session that was prematurely marked `failed` by a transient `socket_close`
      // during `session.start` once the host proves the subprocess actually started/completed.
      if (sessionRow && sessionRow.status === 'failed' && env.sessionId) {
        if (statusStr === 'ready' || statusStr === 'running') {
          await this.revivePrematurelyFailedSession(env, sessionRow).catch(() => {});
        } else if (statusStr === 'idle' && payload.turn === 'completed') {
          const [workEv] = await this.db
            .select({ id: hostEvents.id, eventType: hostEvents.eventType, payloadJson: hostEvents.payloadJson })
            .from(hostEvents)
            .where(
              and(
                eq(hostEvents.sessionId, env.sessionId),
                inArray(hostEvents.eventType, ['tool_call', 'message']),
              ),
            )
            .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
            .limit(8)
            .then((rows) =>
              rows.filter(
                (r) =>
                  r.eventType === 'tool_call' ||
                  ((r.payloadJson as Record<string, unknown> | null)?.role === 'assistant'),
              ),
            );
          if (workEv) {
            await this.revivePrematurelyFailedSession(env, sessionRow).catch(() => {});
          }
        }
      }

      // If this session already ended in failed/interrupted/released, ignore a trailing legacy
      // `status: idle` (e.g. Claude CLI emitting `error` followed immediately by `status: idle`)
      // so we don't flip a failed turn back to `review` and drain queued follow-ups.
      if (
        statusStr === 'idle' &&
        sessionRow &&
        (sessionRow.status === 'failed' ||
          sessionRow.status === 'interrupted' ||
          sessionRow.status === 'released')
      ) {
        if (env.sessionId && extThread) {
          await this.db
            .update(sessions)
            .set({ externalThreadId: extThread })
            .where(eq(sessions.id, env.sessionId));
        }
        return;
      }

      // Some ACP CLIs (notably Antigravity) report fatal upstream API rejections such as
      // `⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.`
      // as a lone assistant text message followed by `status: idle, turn: completed` rather
      // than an `error` event. Settle those turns as failed so queues pause and optimizer
      // failover advances cleanly instead of misclassifying them as malformed output.
      if (statusStr === 'idle' && payload.turn === 'completed' && env.sessionId) {
        const recentTurnEvents = await this.db
          .select({
            eventType: hostEvents.eventType,
            payloadJson: hostEvents.payloadJson,
          })
          .from(hostEvents)
          .where(
            and(
              eq(hostEvents.sessionId, env.sessionId),
              inArray(hostEvents.eventType, ['message', 'tool_call']),
            ),
          )
          .orderBy(desc(hostEvents.seq))
          .limit(20);
        let sawToolInTurn = false;
        const turnAssistantChunks: string[] = [];
        for (const ev of recentTurnEvents) {
          if (ev.eventType === 'tool_call') {
            sawToolInTurn = true;
            break;
          }
          const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
          if (p.role === 'user') break;
          if (p.role === 'assistant' && typeof p.text === 'string' && p.text.trim()) {
            turnAssistantChunks.unshift(p.text);
          }
        }
        if (!sawToolInTurn && turnAssistantChunks.length > 0) {
          const detectedUpstream = detectTerminalUpstreamErrorText(turnAssistantChunks.join(''));
          if (detectedUpstream) {
            await this.settleFailedTurn(hostId, env, sessionRow, {
              reason: detectedUpstream.kind,
            });
            return;
          }
        }
      }

      if (statusStr === 'idle' && payload.turn === 'completed' && sessionHarness) {
        const staleRows = await this.db
          .select()
          .from(quotaStates)
          .where(
            and(
              eq(quotaStates.hostId, hostId),
              eq(quotaStates.harness, sessionHarness),
              eq(quotaStates.source, 'passive_event'),
              eq(quotaStates.status, 'exhausted'),
            ),
          );
        const cutoffMs = Date.now() - 15_000;
        let cleared = false;
        for (const row of staleRows) {
          const updMs = row.updatedAt instanceof Date ? row.updatedAt.getTime() : Date.parse(String(row.updatedAt));
          if (Number.isFinite(updMs) && updMs < cutoffMs) {
            await this.db.delete(quotaStates).where(eq(quotaStates.id, row.id));
            cleared = true;
          }
        }
        if (cleared) {
          this.hub.broadcastToClients(createWSFrame('quota.report', { hostId, clearedHarness: sessionHarness }));
        }
      }

      if (env.sessionId && (extThread || statusStr)) {
        const upd: Record<string, unknown> = {};
        if (extThread) upd.externalThreadId = extThread;
        if (statusStr === 'idle') upd.status = 'idle';
        if (statusStr === 'released') {
          upd.status = 'released';
          upd.endedAt = new Date();
        }
        if (Object.keys(upd).length > 0) {
          await this.db.update(sessions).set(upd).where(eq(sessions.id, env.sessionId));
        }
      }

      // Immediately sync newly created or forked externalThreadId (e.g. Codex active-writer fork)
      // into tasks.harnessAnchorsJson under its composite (harness, channelId) namespace so future
      // round-trips resume the exact live unlocked thread without cross-channel collision!
      if (env.taskId && extThread && sessionHarness && !isSideChannelSessionRole(sessionRole)) {
        await this.updateTaskHarnessAnchor(env.taskId, sessionHarness, {
          channelId: sessionRow?.channelId ?? null,
          role: sessionRole,
          externalThreadId: extThread,
          captureSnapshot: false,
        }).catch(() => {});
      }

      if (env.taskId && env.sessionId && statusStr === 'ready' && !isSideChannelSessionRole(sessionRole)) {
        void this.flushSteerableSystemQueueItems(env.taskId, env.sessionId).catch(() => {});
      }

      if (env.taskId && statusStr === 'released') {
        const priorAct = env.sessionId ? this.lastSessionActivity.get(env.sessionId) : undefined;
        const hadExtendedWatcher = Boolean(
          env.sessionId && this.extendedAcpTurnWatchers.has(env.sessionId),
        );
        const releaseReason = typeof payload.reason === 'string' ? payload.reason : 'idle_timeout';
        if (env.sessionId) {
          this.clearSessionTimers(env.sessionId);
          await expirePendingCliApprovals(
            this.db, this.hub,
            { taskId: env.taskId, sessionId: env.sessionId },
            '已失效（宿主机会话已释放）',
          ).catch(() => {});
        }

        const wasInterruptedMidAutonomousTurn =
          releaseReason === 'idle_timeout' &&
          Boolean(env.sessionId) &&
          isAcpManagedHarness(sessionHarness) &&
          !isSideChannelSessionRole(sessionRole) &&
          (hadExtendedWatcher || (priorAct?.postIdleLiveEvents ?? 0) > 0) &&
          priorAct != null &&
          (Date.now() - priorAct.lastAt < 45_000 || priorAct.pendingCallIds.size > 0);

        if (wasInterruptedMidAutonomousTurn && this.hub.isHostOnline(hostId)) {
          const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
          if (isLatest) {
            const nowMs = Date.now();
            const recentRecoveries = (this.midTurnIdleRecoveryHistory.get(env.taskId) ?? []).filter(
              (ts) => nowMs - ts < 30 * 60_000,
            );
            if (recentRecoveries.length < 3) {
              const [taskRow] = await this.db
                .select()
                .from(tasks)
                .where(eq(tasks.id, env.taskId))
                .limit(1);
              if (
                taskRow &&
                taskRow.status !== 'completed' &&
                taskRow.status !== 'cancelled' &&
                taskRow.status !== 'plan_review'
              ) {
                const [projectRow] = await this.db
                  .select()
                  .from(projects)
                  .where(eq(projects.id, taskRow.projectId))
                  .limit(1);
                if (projectRow) {
                  recentRecoveries.push(nowMs);
                  this.midTurnIdleRecoveryHistory.set(env.taskId, recentRecoveries);
                  const resumeThreadId = extThread || sessionRow?.externalThreadId || undefined;
                  try {
                    await this.startSessionForTask(taskRow, projectRow, {
                      initialPrompt:
                        '[系统自动续接：检测到后台异步任务回执处理中途触发宿主机空闲锁释放，已自动重连同一线程，请直接从刚才未完成的步骤继续执行，无需重复已落盘的工作。]',
                      resumeThreadId,
                      parentSessionId: env.sessionId,
                      skipInitialUserEvent: true,
                    });
                    this.hub.broadcastToClients(
                      createWSFrame('task.updated', { taskId: env.taskId, status: 'running' }),
                    );
                    return;
                  } catch {
                    // Fall through to normal released handling if auto-reattach fails.
                  }
                }
              }
            }
          }
        }

        if (!isSideChannelSessionRole(sessionRole)) {
          const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
          if (isLatest) {
            const [currentTaskRows, hasPendingApproval] = await Promise.all([
              this.db
                .select({ status: tasks.status })
                .from(tasks)
                .where(eq(tasks.id, env.taskId))
                .limit(1),
              this.hasPendingBlockingApproval(env.taskId),
            ]);
            const currentTask = currentTaskRows[0];
            const wasRunning = currentTask?.status === 'running';
            const shouldSettleToReview =
              currentTask &&
              (wasRunning ||
                (currentTask.status === 'waiting_approval' && !hasPendingApproval));
            if (shouldSettleToReview) {
              await this.db
                .update(tasks)
                .set({ status: 'review', updatedAt: new Date() })
                .where(eq(tasks.id, env.taskId));
            }
            this.hub.broadcastToClients(
              createWSFrame('task.updated', {
                taskId: env.taskId,
                sessionId: env.sessionId,
                ...(shouldSettleToReview ? { status: 'review' } : {}),
                sessionStatus: 'released',
                releaseReason,
              }),
            );
            await this.unpauseSubtaskEventQueueItems(env.taskId).catch(() => {});
            if ((shouldSettleToReview || currentTask?.status === 'review') && !hasPendingApproval) {
              void this.drainNextQueuedItem(env.taskId).catch(() => {});
            }
            if (wasRunning) {
              for (const listener of this.turnSettledListeners) {
                void Promise.resolve(
                  listener({
                    hostId,
                    taskId: env.taskId,
                    sessionId: env.sessionId,
                    sessionRole,
                    status: 'idle',
                  }),
                ).catch(() => {});
              }
            }
          }
        }
      }

      if (env.taskId && statusStr === 'idle') {
        if (env.sessionId) {
          await expirePendingCliApprovals(
            this.db, this.hub,
            { taskId: env.taskId, sessionId: env.sessionId },
            '已失效（本轮对话已结束）',
          ).catch(() => {});
          this.cancelExtendedAcpTurnWatcher(env.sessionId);
          const nowMs = Date.now();
          this.lastSessionActivity.set(env.sessionId, {
            lastAt: nowMs,
            lastEventType: 'status',
            pendingCallIds: new Set(),
            idleSinceAt: nowMs,
            postIdleLiveEvents: 0,
          });
          await this.recordSessionWatermark(env.taskId, env.sessionId).catch(() => {});
          if (isAcpManagedHarness(sessionHarness)) {
            this.armIdleAcpReleaseTimer(hostId, env.taskId, env.sessionId);
          }
        }
        // Never overwrite task status when an independent read-only supervisor/cross-reviewer session finishes,
        // or if the task has already transitioned to plan_review / completed / cancelled.
        // Preserve `waiting_approval` and hold queued items when a stateless MCP human gate (`ask_human`) is pending.
        if (!isSideChannelSessionRole(sessionRole)) {
          if (!await this.isLatestPrimarySession(env.taskId, env.sessionId)) return;
          {
            const [currentTaskRows, hasPendingApproval] = await Promise.all([
              this.db
                .select({ status: tasks.status })
                .from(tasks)
                .where(eq(tasks.id, env.taskId))
                .limit(1),
              this.hasPendingBlockingApproval(env.taskId),
            ]);
            const currentTask = currentTaskRows[0];
            if (
              currentTask &&
              currentTask.status !== 'plan_review' &&
              currentTask.status !== 'completed' &&
              currentTask.status !== 'cancelled'
            ) {
              const nextStatus = hasPendingApproval ? 'waiting_approval' : 'review';
              if (!hasPendingApproval || currentTask.status !== 'waiting_approval') {
                await this.db
                  .update(tasks)
                  .set({ status: nextStatus, updatedAt: new Date() })
                  .where(and(eq(tasks.id, env.taskId), eq(tasks.status, currentTask.status)));
                this.hub.broadcastToClients(
                  createWSFrame('task.updated', { taskId: env.taskId, status: nextStatus }),
                );
              }
            }

            if (this.hub.hasHostCapability(hostId, 'git.checkpoints')) {
              const [fullTask] = await this.db
                .select()
                .from(tasks)
                .where(eq(tasks.id, env.taskId))
                .limit(1);
              if (fullTask) {
                void this.captureCheckpoint(fullTask, {
                  sessionId: env.sessionId ?? null,
                }).catch(() => null);
              }
            }
            await this.capturePendingExplicitHandoffIfAny(hostId, env.taskId, env.sessionId).catch(() => {});
            if (!await this.isLatestPrimarySession(env.taskId, env.sessionId)) return;
            await this.unpauseSubtaskEventQueueItems(env.taskId).catch(() => {});
            if (!hasPendingApproval) {
              void this.drainNextQueuedItem(env.taskId).catch(() => {});
            }
          }
        }

        await this.usageService?.recordEstimatedTurnIfMissing(hostId, env.taskId, env.sessionId).catch(() => {});
        if (!isSideChannelSessionRole(sessionRole) && !await this.isLatestPrimarySession(env.taskId, env.sessionId)) return;
        for (const listener of this.turnSettledListeners) {
          void Promise.resolve(
            listener({
              hostId,
              taskId: env.taskId,
              sessionId: env.sessionId,
              sessionRole,
              status: 'idle',
            }),
          ).catch(() => {});
        }
      }
      return;
    }

    if (isTerminalHostErrorPayload(env.eventType, payload)) {
      const errMsg =
        typeof payload.message === 'string'
          ? payload.message
          : typeof payload.error === 'string'
            ? payload.error
            : '';
      const legacyOutcome = await this.maybeHandleLegacyAcpPromptTimeout(
        hostId,
        env,
        sessionRow,
        errMsg,
      );
      if (legacyOutcome === 'suppressed') {
        return;
      }
      await this.settleFailedTurn(hostId, env, sessionRow, {
        reason: env.eventType === 'rate_limit' ? 'rate_limit' : 'error',
      });
      return;
    }

    if (env.eventType === 'usage' && env.sessionId) {
      if (this.usageService) {
        await this.usageService.recordLiveUsageEvent(hostId, env).catch(async () => {
          await this.db
            .update(sessions)
            .set({ tokenUsageJson: payload })
            .where(eq(sessions.id, env.sessionId!));
        });
      } else {
        await this.db
          .update(sessions)
          .set({ tokenUsageJson: payload })
          .where(eq(sessions.id, env.sessionId));
      }

      if (this.channelService) {
        const [ses] = await this.db
          .select({ id: sessions.id, taskId: sessions.taskId, channelId: sessions.channelId })
          .from(sessions)
          .where(eq(sessions.id, env.sessionId))
          .limit(1);
        if (ses?.channelId) {
          const budgetRes = await this.channelService
            .evaluateSoftBudget(ses.channelId, hostId)
            .catch(() => null);
          if (budgetRes?.shouldAutoSwitch && ses.taskId) {
            for (const fn of this.softBudgetExceededListeners) {
              void Promise.resolve(
                fn({
                  hostId,
                  taskId: ses.taskId,
                  sessionId: ses.id,
                  channelId: ses.channelId,
                }),
              ).catch(() => {});
            }
          }
        }
      }
    }
  }
}
