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
  type WorktreeFileMatch,
  type WriteHandoffCommand,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { recordAudit } from '../audit/service.js';
import type { ModelChannelService } from '../channels/service.js';
import {
  buildTaskProgressLedger,
  LEDGER_FILE_PATH,
  LEDGER_REL_PATH,
} from '../context/ledger.js';
import {
  buildDynamicPortableHandoff,
  convertImportedMessagesToHandoffEvents,
  upsertTaskLedgerArtifact,
} from '../context/service.js';
import { resolveLiveHarnessModel } from '../teams/routes.js';
import type { AppDb } from '../db/index.js';
import { sliceUtf8Bytes } from './wireProjection.js';
import {
  artifacts,
  executorSwitches,
  externalSessions,
  hostEvents,
  hosts,
  modelCatalogs,
  projects,
  quotaStates,
  sessions,
  tasks,
  threadCheckpoints,
  threadQueueItems,
  type ProjectRow,
  type SessionRow,
  type TaskRow,
  type ThreadCheckpointRow,
  type ThreadQueueItemRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import { serializeCatalog } from '../models/routes.js';
import { searchHostWorkspaceFiles } from '../skills/routes.js';
import type { TaskService } from '../tasks/service.js';

const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|md|log|json|csv|ts|tsx|js|py|go)$/i;
const MAX_SAVED_TEXT_ATTACHMENT_BYTES = 64 * 1024;
const SUPPORTED_CHANNEL_CARRIER_HARNESSES = new Set<HarnessKind>(['codex', 'claude', 'droid', 'dsh']);
const PLACEHOLDER_CHAT_TITLES = new Set(['自由对话', '新对话', '新会话']);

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
    let picked: string | undefined;
    if (rejectedLow.includes('opus')) {
      picked = candidates.find((m) => m.toLowerCase().startsWith('claude-opus-'));
    } else if (rejectedLow.includes('sonnet')) {
      picked = candidates.find((m) => m.toLowerCase().startsWith('claude-sonnet-'));
    } else if (rejectedLow.includes('fable')) {
      picked = candidates.find((m) => m.toLowerCase().startsWith('claude-fable-'));
    } else if (rejectedLow.includes('gpt')) {
      picked = candidates.find((m) => m.toLowerCase().startsWith('gpt-'));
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
      contextLines.push(`- 关联会话: ${ch.label}${ch.snippet ? ` — ${ch.snippet}` : ''}`);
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

function formatQueueRow(row: ThreadQueueItemRow): ThreadQueueItemPayload {
  const chips = Array.isArray(row.chipsJson) ? (row.chipsJson as ComposerChipPayload[]) : undefined;
  const atts = Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [];
  return {
    id: row.id,
    taskId: row.taskId,
    position: row.position,
    prompt: row.prompt,
    status: row.status,
    ...(chips && chips.length > 0 ? { chips } : {}),
    attachmentCount: atts.length,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

export type TaskTurnSettledListener = (info: {
  hostId: string;
  taskId: string;
  sessionId?: string;
  sessionRole?: string | null;
  status: 'idle' | 'failed';
}) => Promise<void> | void;

export interface SessionServiceOptions {
  offlineTaskGraceMs?: number;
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
    low.includes('thread not found')
  );
}

export class SessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private channelService: ModelChannelService | null = null;
  private readonly turnSettledListeners: TaskTurnSettledListener[] = [];
  private beforeReattachReleasedTask: ((task: TaskRow) => Promise<void>) | null = null;
  private readonly softBudgetExceededListeners: Array<(info: { hostId: string; taskId: string; sessionId: string; channelId: string }) => Promise<void> | void> = [];
  private readonly offlineTaskGraceMs: number;
  private readonly offlineReconcileTimers = new Map<string, NodeJS.Timeout>();
  private readonly hostEventChains = new Map<string, Promise<void>>();

  constructor(db: AppDb, hub: HostHub, options: SessionServiceOptions = {}) {
    this.db = db;
    this.hub = hub;
    this.offlineTaskGraceMs = options.offlineTaskGraceMs ?? 60_000;
    this.hub.onHostEvent((hostId, env) => this.handleHostEvent(hostId, env));
    this.hub.onHostOnline((hostId, meta) => {
      this.cancelOfflineHostReconcile(hostId);
      void this.reconcileZombieTasks(hostId, {
        hostProcessRestarted: Boolean(meta?.processRestarted),
      }).catch(() => {});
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
    const [runningTaskRows, liveSessionRows] = await Promise.all([
      this.db
        .select({ hostId: tasks.hostId })
        .from(tasks)
        .where(and(eq(tasks.status, 'running'), isNull(tasks.archivedAt))),
      this.db
        .select({ hostId: sessions.hostId })
        .from(sessions)
        .where(inArray(sessions.status, ['starting', 'running'])),
    ]);
    const hostIds = new Set<string>();
    for (const r of runningTaskRows) hostIds.add(r.hostId);
    for (const r of liveSessionRows) hostIds.add(r.hostId);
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
          inArray(sessions.status, ['starting', 'running']),
        ),
      );
    if (liveSessions.length > 0) {
      await this.db
        .update(sessions)
        .set({ status: 'interrupted', endedAt: now })
        .where(
          inArray(
            sessions.id,
            liveSessions.map((s) => s.id),
          ),
        );
    }

    const runningTasks = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.hostId, hostId),
          eq(tasks.status, 'running'),
          isNull(tasks.archivedAt),
        ),
      );
    for (const t of runningTasks) {
      await this.db
        .update(tasks)
        .set({ status: 'review', updatedAt: now })
        .where(eq(tasks.id, t.id));
      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: t.id,
          hostId,
          status: 'review',
          reason,
        }),
      );
    }

    return {
      interruptedSessions: liveSessions.length,
      reconciledTasks: runningTasks.length,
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
    opts?: { hostProcessRestarted?: boolean },
  ): Promise<{
    interruptedOrphans: number;
    prunedZombies: number;
    dedupedTasks: number;
    reconciledStatuses: number;
  }> {
    const LIVE_SESSION_STATUSES = new Set(['starting', 'running', 'waiting_approval']);
    let interruptedOrphans = 0;

    if (opts?.hostProcessRestarted && hostId) {
      const liveRows = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.hostId, hostId),
            inArray(sessions.status, ['starting', 'running']),
          ),
        );
      if (liveRows.length > 0) {
        const now = new Date();
        await this.db
          .update(sessions)
          .set({ status: 'interrupted', endedAt: now })
          .where(
            inArray(
              sessions.id,
              liveRows.map((r) => r.id),
            ),
          );
        interruptedOrphans = liveRows.length;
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

    // Reconcile surviving tasks stuck at 'running' whose sessions have all ended
    // or whose latest live session ended with an unhandled terminal error event (e.g. legacy ACP 503).
    let reconciledStatuses = 0;
    for (const t of survivingTasks) {
      if (droppedTaskIds.has(t.id)) continue;
      if (t.status !== 'running') continue;
      const taskSessions = sessionsByTask.get(t.id) ?? [];
      if (taskSessions.length === 0) continue;

      for (const s of taskSessions) {
        if (s.role === 'supervisor' || !LIVE_SESSION_STATUSES.has(s.status)) continue;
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
        }
      }

      const primarySessions = taskSessions.filter((s) => s.role !== 'supervisor');
      const inspectSessions = primarySessions.length > 0 ? primarySessions : taskSessions;
      const hasLiveSession = inspectSessions.some((s) => LIVE_SESSION_STATUSES.has(s.status));
      if (hasLiveSession) continue;

      const sortedSessions = [...inspectSessions].sort((a, b) => {
        const aMs = a.startedAt instanceof Date ? a.startedAt.getTime() : Date.parse(String(a.startedAt)) || 0;
        const bMs = b.startedAt instanceof Date ? b.startedAt.getTime() : Date.parse(String(b.startedAt)) || 0;
        return bMs - aMs;
      });
      const latest = sortedSessions[0];
      const nextStatus = latest?.status === 'failed' ? 'failed' : 'review';
      await this.db
        .update(tasks)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(eq(tasks.id, t.id));
      this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: t.id, status: nextStatus }));
      reconciledStatuses++;
    }

    return { interruptedOrphans, prunedZombies, dedupedTasks, reconciledStatuses };
  }

  onTaskTurnSettled(listener: TaskTurnSettledListener): void {
    this.turnSettledListeners.push(listener);
  }

  setChannelService(channelService: ModelChannelService): void {
    this.channelService = channelService;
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
      harness?: HarnessKind;
      channelId?: string | null;
      role?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      initialPrompt?: string;
      attachments?: AttachmentPayload[];
      resumeThreadId?: string;
      parentSessionId?: string;
      handoffSummary?: string;
      preserveTaskStatus?: boolean;
      steer?: boolean;
      chips?: ComposerChipPayload[];
      skipInitialUserEvent?: boolean;
      collaborationMode?: 'plan' | 'default';
    } = {},
  ): Promise<SessionRow> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }

    const sessionId = opts.sessionId ?? `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const channelId = opts.channelId !== undefined ? opts.channelId : (task.channelId ?? null);
    let harness = (opts.harness ?? task.harness) as HarnessKind;
    const role = opts.role !== undefined ? opts.role : (task.role ?? null);
    let model = opts.model !== undefined ? opts.model : task.model;
    const effort = opts.effort ?? task.effort;
    const permissionLevel = (opts.permissionLevel ?? task.permissionLevel) as PermissionLevel;

    let runtimeChannel: RuntimeChannelConfig | undefined;
    if (channelId) {
      if (!this.channelService) {
        throw new Error('Model channel service is not configured');
      }
      this.channelService.assertHostSupportsCustomChannels(task.hostId);
      const resolved = await this.channelService.resolveRuntimeConfig(channelId, model, harness);
      // Respect user-selected landing harness (codex / claude / droid) since host PrepareLaunch
      // supports local protocol bridging across all three; fall back to channel default otherwise.
      harness = SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(harness)
        ? harness
        : (resolved.row.carrierHarness as HarnessKind);
      model = resolved.effectiveModel;
      runtimeChannel = resolved.runtime;
    }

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
    const prompt = opts.initialPrompt ?? task.description;
    if (
      !opts.skipInitialUserEvent &&
      ((prompt && prompt.trim() !== '') || (opts.attachments && opts.attachments.length > 0))
    ) {
      await this.recordUserMessageEvent(
        task.hostId,
        task.id,
        sessionId,
        prompt || '（附件消息）',
        opts.attachments,
        { steer: opts.steer, chips: opts.chips },
      );
    }

    const requestSessionStart = (
      chosenModel: string,
      resumeThreadId: string | undefined,
      wireInitialPrompt: string | undefined,
    ) =>
      this.hub.requestHost<{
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
        }),
        45_000,
      );

    try {
      let effectiveModel = model;
      let effectiveResumeThreadId = opts.resumeThreadId;
      let resp: { sessionId: string; externalThreadId?: string };
      try {
        resp = await requestSessionStart(effectiveModel, effectiveResumeThreadId, prompt || undefined);
      } catch (firstErr) {
        const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr ?? '');
        if (harness === 'codex' && effectiveResumeThreadId && isCodexActiveWriterError(errMsg)) {
          // Legacy cc-host (<= 0.3.4) or locked desktop Codex thread: seamlessly start a fresh
          // unlocked Codex thread in the same workspace hydrated with prior conversation context,
          // while keeping the UI user message bubble clean.
          const fallbackWirePrompt = await this.buildCodexLockedThreadFallbackPrompt(
            task,
            effectiveResumeThreadId,
            sessionId,
            prompt || '',
          );
          effectiveResumeThreadId = undefined;
          resp = await requestSessionStart(effectiveModel, undefined, fallbackWirePrompt);
        } else if (effectiveResumeThreadId && isMissingResumeSessionError(errMsg)) {
          // Turn-1 upstream failure (e.g. 503) may leave an ACP/CLI session ID unpersisted on disk;
          // start a fresh session cleanly so "Retry last message" succeeds seamlessly.
          effectiveResumeThreadId = undefined;
          resp = await requestSessionStart(effectiveModel, undefined, prompt || undefined);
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

      await this.db
        .update(sessions)
        .set({
          model: effectiveModel,
          externalThreadId: resp.externalThreadId || effectiveResumeThreadId || null,
          status: prompt ? 'running' : 'idle',
        })
        .where(eq(sessions.id, sessionId));

      if (!opts.preserveTaskStatus && role !== 'supervisor') {
        await this.db
          .update(tasks)
          .set({
            harness,
            channelId,
            model: effectiveModel,
            effort,
            permissionLevel,
            status: prompt ? 'running' : 'review',
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id));
      }
    } catch (err) {
      await this.db
        .update(sessions)
        .set({ status: 'failed', endedAt: new Date() })
        .where(eq(sessions.id, sessionId));
      if (!opts.preserveTaskStatus && role !== 'supervisor') {
        const classified = classifySessionError(err);
        await this.db
          .update(tasks)
          .set({ status: 'failed', updatedAt: new Date() })
          .where(eq(tasks.id, task.id));
        await this.recordSessionErrorEvent(task.hostId, task.id, sessionId, classified.message).catch(() => {});
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: task.id, status: 'failed' }),
        );
      }
      throw err;
    }

    const [row] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (role !== 'supervisor' && task.worktreePath && this.hub.hasHostCapability(task.hostId, 'git.checkpoints')) {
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
  ): Promise<{ sessionId: string }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    // Auto-title placeholder free-chat sessions from the user's first message
    const trimmedPrompt = prompt.trim();
    if (
      trimmedPrompt &&
      (task.title === '自由对话' || task.title === '新对话' || task.title === '新会话')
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
      const created = await this.startSessionForTask(task, project, {
        initialPrompt: prompt,
        attachments,
        resumeThreadId: latest?.externalThreadId ?? undefined,
        parentSessionId: latest?.id,
        chips,
        collaborationMode,
      });
      return { sessionId: created.id };
    }

    await this.recordUserMessageEvent(task.hostId, task.id, latest.id, prompt, attachments, { chips });

    try {
      await this.hub.requestHost(
        task.hostId,
        createWSFrame<SessionSendCommand>('session.send', {
          sessionId: latest.id,
          taskId: task.id,
          prompt,
          attachments,
          ...(collaborationMode ? { collaborationMode } : {}),
        }),
        30_000,
      );
    } catch {
      // Session process may have exited after Host restart -> stateless resume (FR-HOST-04 / D39)
      const resumed = await this.startSessionForTask(task, project, {
        initialPrompt: prompt,
        attachments,
        resumeThreadId: latest.externalThreadId ?? undefined,
        parentSessionId: latest.id,
        chips,
        skipInitialUserEvent: true,
        collaborationMode,
      });
      return { sessionId: resumed.id };
    }

    await this.db
      .update(tasks)
      .set({ status: 'running', updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

    await recordAudit(this.db, {
      actor,
      action: 'session.message.sent',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: latest.id, length: prompt.length, attachments: attachments?.length ?? 0 },
      ip,
      userAgent,
    });

    return { sessionId: latest.id };
  }

  async interruptTask(task: TaskRow, actor: string): Promise<void> {
    const latest = await this.getLatestSession(task.id);
    if (!latest) return;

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

    await this.db
      .update(sessions)
      .set({ status: 'interrupted' })
      .where(eq(sessions.id, latest.id));
    await this.db
      .update(tasks)
      .set({ status: 'review', updatedAt: new Date() })
      .where(eq(tasks.id, task.id));
    await this.recordSessionWatermark(task.id, latest.id);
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
    const latest = await this.getLatestSession(task.id);
    if (!latest || latest.status === 'released' || latest.endedAt != null) {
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
      await this.db
        .update(sessions)
        .set({ status: 'released', endedAt: new Date() })
        .where(eq(sessions.id, latest.id));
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
      return { ok: true, released: false, sessionId: latest.id };
    }

    const resp = await this.hub.requestHost<{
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

    const now = new Date();
    await this.db
      .update(sessions)
      .set({ status: 'released', endedAt: now })
      .where(eq(sessions.id, latest.id));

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
    const evs = await this.db
      .select({ id: hostEvents.id })
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId));
    await this.db
      .update(sessions)
      .set({ lastSeenEventSeq: evs.length })
      .where(eq(sessions.id, sessionId));
  }

  private async broadcastQueueUpdate(taskId: string): Promise<ThreadQueueItemPayload[]> {
    const items = await this.listQueue(taskId);
    const paused = items.some((i) => i.status === 'paused');
    this.hub.broadcastToClients(
      createWSFrame<ThreadQueueUpdatedEvent>('thread.queue.updated', {
        taskId,
        paused,
        items,
      }),
    );
    return items;
  }

  async listQueue(taskId: string): Promise<ThreadQueueItemPayload[]> {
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
    return rows.map(formatQueueRow);
  }

  async enqueueMessage(
    taskId: string,
    prompt: string,
    attachments?: AttachmentPayload[],
    chips?: ComposerChipPayload[],
  ): Promise<{ queued: true; item: ThreadQueueItemPayload; items: ThreadQueueItemPayload[] }> {
    const existing = await this.listQueue(taskId);
    const maxPos = existing.reduce((acc, it) => Math.max(acc, it.position), 0);
    const isPaused = existing.some((it) => it.status === 'paused');
    const id = `tqi_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();

    await this.db.insert(threadQueueItems).values({
      id,
      taskId,
      position: maxPos + 1,
      prompt: prompt.trim(),
      attachmentsJson: attachments ?? [],
      chipsJson: chips ?? [],
      status: isPaused ? 'paused' : 'queued',
      createdAt: now,
      updatedAt: now,
    });

    const items = await this.broadcastQueueUpdate(taskId);
    const item = items.find((x) => x.id === id) ?? {
      id,
      taskId,
      position: maxPos + 1,
      prompt: prompt.trim(),
      status: isPaused ? 'paused' : 'queued',
      chips,
      attachmentCount: attachments?.length ?? 0,
      createdAt: now.toISOString(),
    };
    return { queued: true, item, items };
  }

  async updateQueueItem(
    taskId: string,
    itemId: string,
    patch: { prompt?: string; position?: number; chips?: ComposerChipPayload[] },
  ): Promise<{ item: ThreadQueueItemPayload | null; items: ThreadQueueItemPayload[] }> {
    const updates: Partial<typeof threadQueueItems.$inferInsert> = { updatedAt: new Date() };
    if (typeof patch.prompt === 'string' && patch.prompt.trim()) {
      updates.prompt = patch.prompt.trim();
    }
    if (typeof patch.position === 'number' && Number.isFinite(patch.position)) {
      updates.position = Math.max(1, Math.floor(patch.position));
    }
    if (Array.isArray(patch.chips)) {
      updates.chipsJson = patch.chips;
    }

    await this.db
      .update(threadQueueItems)
      .set(updates)
      .where(and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, taskId)));

    const items = await this.broadcastQueueUpdate(taskId);
    return { item: items.find((x) => x.id === itemId) ?? null, items };
  }

  async deleteQueueItem(taskId: string, itemId: string): Promise<{ items: ThreadQueueItemPayload[] }> {
    await this.db
      .update(threadQueueItems)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, taskId)));
    const items = await this.broadcastQueueUpdate(taskId);
    return { items };
  }

  async pauseQueuedItems(taskId: string): Promise<void> {
    const queued = await this.db
      .select({ id: threadQueueItems.id })
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')));
    if (queued.length === 0) return;

    await this.db
      .update(threadQueueItems)
      .set({ status: 'paused', updatedAt: new Date() })
      .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')));
    await this.broadcastQueueUpdate(taskId);
  }

  async resumePausedQueue(
    task: TaskRow,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ dispatched: boolean; items: ThreadQueueItemPayload[] }> {
    await this.db
      .update(threadQueueItems)
      .set({ status: 'queued', updatedAt: new Date() })
      .where(and(eq(threadQueueItems.taskId, task.id), eq(threadQueueItems.status, 'paused')));
    await this.broadcastQueueUpdate(task.id);

    let dispatched = false;
    if (task.status !== 'running' && task.status !== 'waiting_approval') {
      dispatched = await this.drainNextQueuedItem(task.id, actor, ip, userAgent);
    }
    const items = await this.listQueue(task.id);
    return { dispatched, items };
  }

  async drainNextQueuedItem(
    taskId: string,
    actor = 'queue-auto-drain',
    ip?: string,
    userAgent?: string,
  ): Promise<boolean> {
    const nextRows = await this.db
      .select()
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.taskId, taskId), eq(threadQueueItems.status, 'queued')))
      .orderBy(asc(threadQueueItems.position), asc(threadQueueItems.createdAt))
      .limit(1);
    const nextItem = nextRows[0];
    if (!nextItem) return false;

    const [task] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) return false;

    await this.db
      .update(threadQueueItems)
      .set({ status: 'dispatched', updatedAt: new Date() })
      .where(eq(threadQueueItems.id, nextItem.id));
    await this.broadcastQueueUpdate(taskId);

    const chips = Array.isArray(nextItem.chipsJson)
      ? (nextItem.chipsJson as ComposerChipPayload[])
      : undefined;
    const attachments = Array.isArray(nextItem.attachmentsJson)
      ? (nextItem.attachmentsJson as AttachmentPayload[])
      : undefined;
    const composedPrompt = formatPromptWithChips(nextItem.prompt, chips, task.harness as HarnessKind);

    await this.sendMessage(task, composedPrompt, attachments, actor, ip, userAgent, chips);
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

  async steerMessage(
    task: TaskRow,
    prompt: string,
    attachments: AttachmentPayload[] | undefined,
    chips: ComposerChipPayload[] | undefined,
    actor: string,
    ip?: string,
    userAgent?: string,
    collaborationMode?: 'plan' | 'default',
  ): Promise<{ sessionId: string; steered: true; mode: 'native' | 'interrupt_and_resume' }> {
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const composedPrompt = formatPromptWithChips(prompt, chips, task.harness as HarnessKind);
    const latest = await this.getLatestSession(task.id);

    if (
      latest &&
      (latest.status === 'running' || latest.status === 'starting' || latest.status === 'idle') &&
      (await this.harnessSupportsActiveSteer(task.hostId, task.harness))
    ) {
      try {
        await this.hub.requestHost(
          task.hostId,
          createWSFrame<SessionSteerCommand>('session.steer', {
            sessionId: latest.id,
            taskId: task.id,
            prompt: composedPrompt,
            attachments,
            ...(collaborationMode ? { collaborationMode } : {}),
          }),
          20_000,
        );
        await this.recordUserMessageEvent(task.hostId, task.id, latest.id, composedPrompt, attachments, {
          steer: true,
          chips,
        });
        await this.db
          .update(tasks)
          .set({ status: 'running', updatedAt: new Date() })
          .where(eq(tasks.id, task.id));
        await recordAudit(this.db, {
          actor,
          action: 'session.steered',
          targetType: 'task',
          targetId: task.id,
          detail: { sessionId: latest.id, mode: 'native' },
          ip,
          userAgent,
        });
        return { sessionId: latest.id, steered: true, mode: 'native' };
      } catch {
        // Fall through to standard interrupt_and_resume chain
      }
    }

    // Standard interrupt_and_resume fallback chain (<= 5s interrupt settle)
    if (latest && (latest.status === 'running' || latest.status === 'starting' || latest.status === 'waiting_approval')) {
      await this.hub
        .requestHost(
          task.hostId,
          createWSFrame<SessionInterruptCommand>('session.interrupt', {
            sessionId: latest.id,
            taskId: task.id,
          }),
          5_000,
        )
        .catch(() => {});
      await this.db
        .update(sessions)
        .set({ status: 'interrupted', endedAt: new Date() })
        .where(eq(sessions.id, latest.id));
      await this.recordSessionWatermark(task.id, latest.id);
    }

    const resumed = await this.startSessionForTask(task, project, {
      initialPrompt: composedPrompt,
      attachments,
      resumeThreadId: latest?.externalThreadId ?? undefined,
      parentSessionId: latest?.id,
      steer: true,
      chips,
      collaborationMode,
    });

    await recordAudit(this.db, {
      actor,
      action: 'session.steered',
      targetType: 'task',
      targetId: task.id,
      detail: { sessionId: resumed.id, mode: 'interrupt_and_resume' },
      ip,
      userAgent,
    });

    return { sessionId: resumed.id, steered: true, mode: 'interrupt_and_resume' };
  }

  async promoteQueueItem(
    task: TaskRow,
    itemId: string,
    actor: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ sessionId: string; steered: true; mode: 'native' | 'interrupt_and_resume'; items: ThreadQueueItemPayload[] }> {
    const [row] = await this.db
      .select()
      .from(threadQueueItems)
      .where(and(eq(threadQueueItems.id, itemId), eq(threadQueueItems.taskId, task.id)))
      .limit(1);
    if (!row) throw new Error('Queue item not found');

    await this.db
      .update(threadQueueItems)
      .set({ status: 'promoted', updatedAt: new Date() })
      .where(eq(threadQueueItems.id, row.id));
    const items = await this.broadcastQueueUpdate(task.id);

    const chips = Array.isArray(row.chipsJson) ? (row.chipsJson as ComposerChipPayload[]) : undefined;
    const attachments = Array.isArray(row.attachmentsJson)
      ? (row.attachmentsJson as AttachmentPayload[])
      : undefined;
    const steered = await this.steerMessage(task, row.prompt, attachments, chips, actor, ip, userAgent);
    return { ...steered, items };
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

    // Stop any running session cleanly before mutating history or files
    await this.interruptTask(task, opts.actor);

    // Safety Gate 2: Reconcile conversation context state BEFORE checking out files
    await this.db
      .delete(hostEvents)
      .where(and(eq(hostEvents.taskId, task.id), gt(hostEvents.createdAt, checkpointRow.createdAt)));
    await this.db
      .delete(threadCheckpoints)
      .where(and(eq(threadCheckpoints.taskId, task.id), gt(threadCheckpoints.turnSeq, opts.turnSeq)));

    const nativeRollback = await this.harnessSupportsNativeRollback(task.hostId, task.harness);
    await this.db
      .update(sessions)
      .set({
        status: 'interrupted',
        lastSeenEventSeq: null,
        ...(!nativeRollback ? { externalThreadId: null } : {}),
        endedAt: new Date(),
      })
      .where(eq(sessions.taskId, task.id));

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
    }

    await this.db
      .update(tasks)
      .set({ status: 'review', updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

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
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Persist live model / effort / permission changes to the active session row and
   * forward `session.set_model` / `session.set_permission` over WSS to the running Host adapter.
   */
  async applyLiveSettings(
    task: TaskRow,
    patch: { model?: string; effort?: string; permissionLevel?: PermissionLevel },
  ): Promise<{ forwarded: boolean }> {
    const latest = await this.getLatestSession(task.id);
    if (!latest) return { forwarded: false };

    const sesUpd: Record<string, unknown> = {};
    if (patch.model) sesUpd.model = patch.model;
    if (patch.effort) sesUpd.effort = patch.effort;
    if (patch.permissionLevel) sesUpd.permissionLevel = patch.permissionLevel;
    if (Object.keys(sesUpd).length > 0) {
      await this.db.update(sessions).set(sesUpd).where(eq(sessions.id, latest.id));
    }

    const isLive =
      this.hub.isHostOnline(task.hostId) &&
      (latest.status === 'running' || latest.status === 'idle' || latest.status === 'starting');
    if (!isLive) return { forwarded: false };

    let forwarded = false;
    if (patch.model || patch.effort) {
      try {
        let runtimeChannel: RuntimeChannelConfig | undefined;
        const activeChannelId = latest.channelId ?? task.channelId ?? null;
        if (activeChannelId && this.channelService) {
          this.channelService.assertHostSupportsCustomChannels(task.hostId);
          runtimeChannel = (
            await this.channelService.resolveRuntimeConfig(
              activeChannelId,
              patch.model ?? latest.model,
              latest.harness,
            )
          ).runtime;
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
      } catch {
        // Ignore on legacy host or exited process
      }
    }
    return { forwarded };
  }

  /**
   * One-click cross-executor handoff inside the SAME worktree (FR-QUO-04, FR-QUO-08).
   * Synthesizes `.agents/task/handoff.md` from Cloud persisted events + live git diff
   * so switching succeeds even when the source harness is completely rate-limited.
   */
  async switchExecutor(
    task: TaskRow,
    taskService: TaskService,
    opts: {
      targetHarness: HarnessKind;
      targetChannelId?: string | null;
      targetModel?: string;
      targetEffort?: string;
      reason?: string;
      followUpPrompt?: string;
      attachments?: AttachmentPayload[];
      chips?: ComposerChipPayload[];
      collaborationMode?: 'plan' | 'default';
      targetContextWindowTokens?: number;
      forceFreshSession?: boolean;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{
    sessionId: string;
    handoffPath: string;
    handoffMarkdown: string;
    handoffMode: 'full_portable_handoff' | 'delta_since_target_last_seen';
    estimatedTokens: number;
  }> {
    if (!task.worktreePath) {
      throw new Error('Task worktree is not initialized');
    }
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);
    if (!project) throw new Error('Project not found');

    const prevSession = await this.getLatestSession(task.id);
    if (prevSession) {
      await this.recordSessionWatermark(task.id, prevSession.id);
      await this.interruptTask(task, opts.actor);
    }

    // Gather persisted events, prior sessions (for delta_since_target_last_seen), & live worktree diff
    const [recentEvents, priorSessions, diffSummary] = await Promise.all([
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
      taskService.getDiff(task).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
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

    const reason = opts.reason?.trim() || 'Manual or quota-triggered cross-executor switch';
    const followUp = opts.followUpPrompt
      ? formatPromptWithChips(opts.followUpPrompt, opts.chips, opts.targetHarness)
      : undefined;

    const prevChannelId = task.channelId ?? null;
    const nextChannelId = opts.targetChannelId ?? null;
    const crossChannel = nextChannelId !== prevChannelId;
    const effectiveForceFresh = Boolean(opts.forceFreshSession || crossChannel);

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    let nextModel = opts.targetModel?.trim() || defaultModels[opts.targetHarness].model;
    let nextEffort = opts.targetEffort?.trim() || defaultModels[opts.targetHarness].effort;
    if (!opts.targetModel?.trim() && !nextChannelId && opts.targetHarness !== 'pty') {
      const live = await resolveLiveHarnessModel(
        this.db,
        task.hostId,
        opts.targetHarness,
        nextModel,
        nextEffort,
      ).catch(() => null);
      if (live?.model) nextModel = live.model;
      if (!opts.targetEffort?.trim() && live?.effort) nextEffort = live.effort;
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
        let effectiveHarness: HarnessKind = opts.targetHarness;
        let effectiveModel = nextModel;
        if (nextChannelId && this.channelService) {
          const resolved = await this.channelService.resolveRuntimeConfig(
            nextChannelId,
            nextModel,
            opts.targetHarness,
          );
          effectiveHarness = SUPPORTED_CHANNEL_CARRIER_HARNESSES.has(opts.targetHarness)
            ? opts.targetHarness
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
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, task.id));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: task.id,
            harness: effectiveHarness,
            channelId: nextChannelId,
            model: effectiveModel,
            switchedFrom: task.harness,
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
        attachments: opts.attachments,
        chips: opts.chips,
        collaborationMode: opts.collaborationMode,
      });

      this.hub.broadcastToClients(
        createWSFrame('task.updated', {
          taskId: task.id,
          title: task.title,
          harness: freshSession.harness,
          channelId: nextChannelId,
          model: freshSession.model,
          switchedFrom: task.harness,
        }),
      );
      return {
        sessionId: freshSession.id,
        handoffPath: '',
        handoffMarkdown: '',
        handoffMode: 'full_portable_handoff',
        estimatedTokens: 0,
      };
    }

    const normalizedLiveEvents = recentEvents.map((e) => ({
      id: e.id,
      seq: Number(e.seq),
      sessionId: e.sessionId,
      eventType: e.eventType,
      payloadJson: e.payloadJson,
      createdAt: e.createdAt,
    }));
    const diffFiles = Array.isArray(diffSummary.files)
      ? (diffSummary.files as Array<{ path?: string; additions?: number; deletions?: number }>)
      : [];

    const [taskSwitches, existingLedgerArt, existingLedgerDisk] = await Promise.all([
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
            worktreePath: task.worktreePath,
            relPath: LEDGER_REL_PATH,
            asBase64: false,
          }),
          6_000,
        )
        .catch(() => null),
    ]);

    const ledger = buildTaskProgressLedger({
      task,
      events: normalizedLiveEvents,
      importedEvents,
      priorSessions,
      switches: taskSwitches,
      diffFiles,
      existingLedgerMarkdown:
        (existingLedgerDisk?.exists && existingLedgerDisk.content ? existingLedgerDisk.content : null) ??
        existingLedgerArt[0]?.contentText ??
        null,
      trigger: 'executor_switch',
    });

    const handoff = buildDynamicPortableHandoff({
      task,
      fromHarness: task.harness,
      toHarness: opts.targetHarness,
      targetModel: nextModel,
      targetContextWindowTokens: opts.targetContextWindowTokens,
      events: normalizedLiveEvents,
      importedEvents,
      priorSessions: effectiveForceFresh ? [] : priorSessions,
      diffFiles,
      ledgerPath: LEDGER_FILE_PATH,
      reason,
      followUpPrompt: followUp,
    });
    const handoffMarkdown = handoff.markdown;

    const [handoffWriteRes, ledgerWriteRes] = await Promise.all([
      this.hub
        .requestHost<{ path: string }>(
          task.hostId,
          createWSFrame<WriteHandoffCommand>('git.write_handoff', {
            worktreePath: task.worktreePath,
            content: handoffMarkdown,
          }),
        )
        .catch(() => null),
      this.hub
        .requestHost<{ path: string }>(
          task.hostId,
          createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
            worktreePath: task.worktreePath,
            relPath: LEDGER_REL_PATH,
            content: ledger.markdown,
          }),
          10_000,
        )
        .catch(() => null),
    ]);
    const handoffPath = handoffWriteRes?.path ?? '';
    const ledgerWritten = Boolean(ledgerWriteRes?.path);

    const modeHint =
      handoff.mode === 'delta_since_target_last_seen'
        ? `增量回切（仅补发自上次离开后的 ${handoff.includedEventCount} 条增量事件，约 ${handoff.estimatedTokens} tokens）`
        : `结构化账本 + 动态交接（账本约 ${ledger.estimatedTokens} tokens）`;

    const fileReadInstruction =
      ledgerWritten && handoffPath
        ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度、已完成项与未完成待办（如需查看近期对话细节可辅读 \`.agents/task/handoff.md\`）`
        : ledgerWritten
          ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度、已完成项与未完成待办`
          : handoffPath
            ? '请先阅读 `.agents/task/handoff.md` 了解上下文与当前改动'
            : '';

    const inlineFallbackBody = `${ledger.markdown}\n\n---\n\n${handoffMarkdown}`.slice(0, 12_000);

    const handoffPrompt = fileReadInstruction
      ? followUp
        ? `你正在接手会话 ${task.id}（由 ${task.harness} 切换至 ${opts.targetHarness} · ${modeHint}）。${fileReadInstruction}，并直接执行用户的最新指令：\n\n${followUp}`
        : `你正在接手会话 ${task.id}（由 ${task.harness} 切换至 ${opts.targetHarness} · ${modeHint}）。${fileReadInstruction}，并继续处理：${task.title}`
      : followUp
        ? `以下是此前任务的结构化进度账本与交接摘要（由 ${task.harness} 切换至 ${opts.targetHarness}）：\n\n${inlineFallbackBody}\n\n请基于以上上下文直接回复用户最新消息：\n\n${followUp}`
        : `以下是此前任务的结构化进度账本与交接摘要（由 ${task.harness} 切换至 ${opts.targetHarness}）：\n\n${inlineFallbackBody}\n\n请基于以上上下文继续处理：${task.title}`;

    const newSession = await this.startSessionForTask(task, project, {
      harness: opts.targetHarness,
      channelId: nextChannelId,
      model: nextModel,
      effort: nextEffort,
      initialPrompt: handoffPrompt,
      attachments: opts.attachments,
      resumeThreadId: effectiveForceFresh ? undefined : handoff.resumeExternalThreadId,
      parentSessionId: prevSession?.id,
      handoffSummary: handoffMarkdown,
      chips: opts.chips,
      collaborationMode: opts.collaborationMode,
    });

    await upsertTaskLedgerArtifact(this.db, task.id, newSession.id, ledger, 'executor_switch');

    const swId = `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(executorSwitches).values({
      id: swId,
      taskId: task.id,
      fromSessionId: prevSession?.id ?? null,
      toSessionId: newSession.id,
      fromHarness: task.harness,
      toHarness: newSession.harness,
      fromChannelId: prevChannelId,
      toChannelId: nextChannelId,
      reason,
      handoffMarkdown,
    });

    await this.db.insert(artifacts).values({
      id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      taskId: task.id,
      sessionId: newSession.id,
      kind: 'handoff',
      title: `交接摘要 (${task.harness} → ${newSession.harness} · ${handoff.mode === 'delta_since_target_last_seen' ? '增量回切' : '动态交接'})`,
      filePath: handoffPath || '.agents/task/handoff.md',
      mimeType: 'text/markdown',
      contentText: handoffMarkdown,
      metaJson: {
        mode: handoff.mode,
        estimatedTokens: handoff.estimatedTokens,
        byteLength: handoff.byteLength,
      },
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'task.executor.switched',
      targetType: 'task',
      targetId: task.id,
      detail: {
        fromHarness: task.harness,
        toHarness: newSession.harness,
        toChannelId: nextChannelId,
        toModel: newSession.model,
        reason,
        handoffPath,
        handoffMode: handoff.mode,
        estimatedTokens: handoff.estimatedTokens,
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        harness: newSession.harness,
        channelId: nextChannelId,
        model: newSession.model,
        switchedFrom: task.harness,
        handoffMode: handoff.mode,
      }),
    );

    return {
      sessionId: newSession.id,
      handoffPath,
      handoffMarkdown,
      handoffMode: handoff.mode,
      estimatedTokens: handoff.estimatedTokens,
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
    await this.db.insert(hostEvents).values({
      id: `cev_${crypto.randomUUID().replace(/-/g, '')}`,
      hostId: task.hostId,
      seq: virtualSeq,
      sessionId: sessionId ?? null,
      taskId: task.id,
      eventType: 'status',
      payloadJson: boundaryPayload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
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
      title?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<TaskRow> {
    const allEvents = await this.db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, task.id))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));

    let slice = allEvents;
    if (opts.fromEventId) {
      const startIdx = allEvents.findIndex((e) => e.id === opts.fromEventId);
      if (startIdx >= 0) {
        let endIdx = startIdx + 1;
        while (endIdx < allEvents.length) {
          const ev = allEvents[endIdx];
          const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
          if (ev.eventType === 'message' && p.role === 'user') {
            break;
          }
          endIdx++;
        }
        slice = allEvents.slice(0, endIdx);
      }
    }

    const lastSliceEvent = slice[slice.length - 1];
    const cutoffMs = lastSliceEvent
      ? lastSliceEvent.createdAt instanceof Date
        ? lastSliceEvent.createdAt.getTime()
        : Date.parse(String(lastSliceEvent.createdAt))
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
    const handoff = buildDynamicPortableHandoff({
      task,
      fromHarness: task.harness,
      toHarness: task.harness,
      events: slice.map((e) => ({
        id: e.id,
        seq: Number(e.seq),
        sessionId: e.sessionId,
        eventType: e.eventType,
        payloadJson: e.payloadJson,
        createdAt: e.createdAt,
      })),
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

  private async buildCodexLockedThreadFallbackPrompt(
    task: TaskRow,
    lockedThreadId: string,
    currentSessionId: string,
    userPrompt: string,
  ): Promise<string> {
    const turns: Array<{ role: 'User' | 'Assistant'; text: string }> = [];
    const stripInlineImages = (raw: string) =>
      raw
        .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[image-attachment]')
        .trim();

    const ref = (task.sourceRefJson ?? {}) as {
      importedMessages?: Array<{ role?: string; text?: string }>;
    };
    if (Array.isArray(ref.importedMessages)) {
      for (const m of ref.importedMessages) {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
        const clean = stripInlineImages(typeof m.text === 'string' ? m.text : '');
        if (!clean) continue;
        turns.push({
          role: m.role === 'user' ? 'User' : 'Assistant',
          text: clean.length > 3000 ? `${clean.slice(0, 3000)}…` : clean,
        });
      }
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
    if (selected.length === 0) {
      return cleanRequest || '请继续执行当前工作区任务。';
    }

    const historyText = selected.map((t) => `[${t.role}]:\n${t.text}`).join('\n\n');
    return [
      `[系统上下文承接：原 Codex 线程 ${lockedThreadId} 当前正被本机另一客户端占用写入锁，已在同一工作目录自动派生新线程继续对话。以下是原会话的上下文记录，请直接无缝承接并响应用户的最新请求，无需提及线程派生。]`,
      '',
      '<prior_conversation>',
      historyText,
      '</prior_conversation>',
      '',
      '<current_user_request>',
      cleanRequest || '请基于上述上下文简述当前进度并准备继续执行。',
      '</current_user_request>',
    ].join('\n');
  }

  private async recordUserMessageEvent(
    hostId: string,
    taskId: string,
    sessionId: string,
    text: string,
    attachments?: AttachmentPayload[],
    extra?: { steer?: boolean; chips?: ComposerChipPayload[] },
  ): Promise<void> {
    // Use negative monotonic timestamp-based seq so user messages never collide with positive host seqs
    const virtualSeq = -Date.now() * 1000 - Math.floor(Math.random() * 999);
    const savedAttachments =
      Array.isArray(attachments) && attachments.length > 0
        ? attachments.slice(0, 8).map((att) => {
            const lowMime = att.mimeType.toLowerCase();
            const isImg = lowMime.startsWith('image/');
            if (isImg && att.dataBase64 && att.dataBase64.length <= 5_500_000) {
              return {
                name: att.name,
                mimeType: att.mimeType,
                dataUrl: `data:${att.mimeType};base64,${att.dataBase64}`,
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
          })
        : undefined;

    const payload: Record<string, unknown> = {
      role: 'user',
      text,
      ...(savedAttachments ? { attachments: savedAttachments } : {}),
      ...(extra?.steer ? { steer: true } : {}),
      ...(extra?.chips && extra.chips.length > 0 ? { chips: extra.chips } : {}),
    };

    await this.db.insert(hostEvents).values({
      id: `uev_${crypto.randomUUID().replace(/-/g, '')}`,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'message',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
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
    await this.db.insert(hostEvents).values({
      id: `eev_${crypto.randomUUID().replace(/-/g, '')}`,
      hostId,
      seq: virtualSeq,
      sessionId,
      taskId,
      eventType: 'error',
      payloadJson: payload,
    });
    this.hub.broadcastToClients(
      createWSFrame('host.event', {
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
    const latestPrimary = rows.find((r) => r.role !== 'supervisor');
    if (!latestPrimary) return true;
    return latestPrimary.id === sessionId;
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
      await this.db
        .update(sessions)
        .set({ status: 'failed' })
        .where(eq(sessions.id, env.sessionId));
    }

    if (!env.taskId) return;

    if (env.sessionId) {
      await this.recordSessionWatermark(env.taskId, env.sessionId).catch(() => {});
    }

    const sessionRole = sessionRow?.role ?? null;
    if (sessionRole !== 'supervisor') {
      const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
      if (isLatest) {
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
              .where(eq(tasks.id, env.taskId));
            this.hub.broadcastToClients(
              createWSFrame('task.updated', { taskId: env.taskId, status: 'failed' }),
            );
          }

          if (!(opts?.reason === 'rate_limit' && currentTask.autoSwitchEnabled)) {
            await this.pauseQueuedItems(env.taskId).catch(() => {});
          }
        }
      }
    }

    for (const listener of this.turnSettledListeners) {
      void Promise.resolve(
        listener({
          hostId,
          taskId: env.taskId,
          sessionId: env.sessionId,
          sessionRole,
          status: 'failed',
        }),
      ).catch(() => {});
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

    const needsSessionMeta =
      env.eventType === 'status' || isTerminalHostErrorPayload(env.eventType, payload);
    let sessionRow: { role: string | null; harness: string | null; status: string } | null = null;
    if (needsSessionMeta && env.sessionId) {
      const [row] = await this.db
        .select({ role: sessions.role, harness: sessions.harness, status: sessions.status })
        .from(sessions)
        .where(eq(sessions.id, env.sessionId))
        .limit(1);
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
        await this.settleFailedTurn(hostId, env, sessionRow, {
          reason: typeof payload.reason === 'string' ? payload.reason : undefined,
        });
        return;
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

      if (env.taskId && statusStr === 'released') {
        if (sessionRole !== 'supervisor') {
          const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
          if (isLatest) {
            const [currentTask] = await this.db
              .select({ status: tasks.status })
              .from(tasks)
              .where(eq(tasks.id, env.taskId))
              .limit(1);
            if (currentTask && currentTask.status === 'running') {
              await this.db
                .update(tasks)
                .set({ status: 'review', updatedAt: new Date() })
                .where(eq(tasks.id, env.taskId));
            }
          }
          this.hub.broadcastToClients(
            createWSFrame('task.updated', {
              taskId: env.taskId,
              sessionId: env.sessionId,
              sessionStatus: 'released',
              releaseReason: typeof payload.reason === 'string' ? payload.reason : 'idle_timeout',
            }),
          );
        }
      }

      if (env.taskId && statusStr === 'idle') {
        if (env.sessionId) {
          await this.recordSessionWatermark(env.taskId, env.sessionId).catch(() => {});
        }
        // Never overwrite task status when an independent read-only supervisor session finishes,
        // or if the task has already transitioned to plan_review / completed / cancelled.
        if (sessionRole !== 'supervisor') {
          const isLatest = await this.isLatestPrimarySession(env.taskId, env.sessionId);
          if (isLatest) {
            const [currentTask] = await this.db
              .select({ status: tasks.status })
              .from(tasks)
              .where(eq(tasks.id, env.taskId))
              .limit(1);
            if (
              currentTask &&
              currentTask.status !== 'plan_review' &&
              currentTask.status !== 'completed' &&
              currentTask.status !== 'cancelled'
            ) {
              await this.db
                .update(tasks)
                .set({ status: 'review', updatedAt: new Date() })
                .where(eq(tasks.id, env.taskId));
              this.hub.broadcastToClients(createWSFrame('task.updated', { taskId: env.taskId, status: 'review' }));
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
            void this.drainNextQueuedItem(env.taskId).catch(() => {});
          }
        }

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
      await this.settleFailedTurn(hostId, env, sessionRow, {
        reason: env.eventType === 'rate_limit' ? 'rate_limit' : 'error',
      });
      return;
    }

    if (env.eventType === 'usage' && env.sessionId) {
      await this.db
        .update(sessions)
        .set({ tokenUsageJson: payload })
        .where(eq(sessions.id, env.sessionId));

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
