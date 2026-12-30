import crypto from 'node:crypto';
import { HARNESS_KINDS, PERMISSION_LEVELS, WORKTREE_MODES, type HarnessKind } from '@cc-agent/protocol';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AutomationScheduler } from '../automations/routes.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
  diffComments,
  executorSwitches,
  hostEvents,
  projects,
  sessions,
  supervisorNotes,
  taskHandoffContracts,
  tasks,
  type PreparedHandoffRecord,
  type StagedSwitchState,
  type TaskRow,
} from '../db/schema.js';
import type { ImageCapabilityService } from '../capabilities/image.js';
import type { ContextService } from '../context/service.js';
import type { ExternalSessionService } from '../external/routes.js';
import type { GithubService } from '../github/routes.js';
import { buildRawImageResponse } from '../lib/workspaceFilePath.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import { handoffContractInputSchema, mountPlanRoutes } from '../mcp/routes.js';
import type { McpOrchestrationService } from '../mcp/server.js';
import {
  classifySessionError,
  QueueDispatchError,
  requiresQueuedSteer,
  formatPromptWithChips,
  type SessionService,
} from '../sessions/service.js';
import {
  buildLazyEventDetail,
  coalesceTaskEventsForWire,
  collectCodexQuestionReplySecretAnswers,
  sanitizeCodexQuestionReplySecrets,
  sortAndFilterTaskEvents,
  unwrapRealUserPromptText,
  type WireTaskEvent,
} from '../sessions/wireProjection.js';
import type { GoalEngine } from '../goals/engine.js';
import {
  createInitialGoalContract,
  extractGoalSlashCommand,
  type TaskGoalContract,
} from '../goals/types.js';
import { extractHandoffSkillInvocation } from '../skills/handoffSkill.js';
import {
  getResidentKind,
  isResidentEvolutionTask,
  type LearningAndEvolutionService,
} from '../learning/service.js';
import { mountSupervisorRoutes, type SupervisorEngine } from '../supervisor/engine.js';
import type { TaskService } from './service.js';

type AcceptanceSummary = {
  id: string;
  sourceTaskId: string;
  reviewerTaskId: string;
  reviewerTitle: string | null;
  reviewerHarness: string | null;
  reviewerModel: string | null;
  reviewerStatus: string | null;
  correlationId: string;
  triggerMode: string;
  criteria: string;
  disposalPolicy: string;
  deployCommand: string | null;
  reworkPolicy: string;
  maxRounds: number;
  currentRound: number;
  autoCreatedReviewer: boolean;
  status: string;
  lastSummary: string | null;
  verdictSummary: string | null;
  findings: unknown[];
  disposalResult: Record<string, unknown>;
  pendingApprovalId: string | null;
  escalationReason: string | null;
  createdAt: string;
  updatedAt: string;
};

type TaskLite = {
  id: string;
  title: string;
  harness: string;
  model: string;
  status: string;
};

function acceptanceEscalationReason(status: string, verdictSummary: string | null, lastSummary: string | null): string | null {
  if (status !== 'escalated') return null;
  return verdictSummary || lastSummary || null;
}

function acceptanceSummaryFromHandoffOverview(
  raw: Record<string, unknown>,
): AcceptanceSummary | null {
  const id = typeof raw.id === 'string' ? raw.id : '';
  const sourceTaskId = typeof raw.sourceTaskId === 'string' ? raw.sourceTaskId : '';
  const reviewerTaskId = typeof raw.reviewerTaskId === 'string' ? raw.reviewerTaskId : '';
  if (!id || !sourceTaskId || !reviewerTaskId) return null;
  const status = typeof raw.status === 'string' ? raw.status : 'armed';
  const verdictSummary = typeof raw.verdictSummary === 'string' ? raw.verdictSummary : null;
  const lastSummary = typeof raw.lastSummary === 'string' ? raw.lastSummary : null;
  const rawEscalation =
    typeof raw.escalationReason === 'string' ? raw.escalationReason : null;
  return {
    id,
    sourceTaskId,
    reviewerTaskId,
    reviewerTitle: typeof raw.reviewerTitle === 'string' ? raw.reviewerTitle : null,
    reviewerHarness: typeof raw.reviewerHarness === 'string' ? raw.reviewerHarness : null,
    reviewerModel: typeof raw.reviewerModel === 'string' ? raw.reviewerModel : null,
    reviewerStatus: typeof raw.reviewerStatus === 'string' ? raw.reviewerStatus : null,
    correlationId: typeof raw.correlationId === 'string' ? raw.correlationId : '',
    triggerMode: typeof raw.triggerMode === 'string' ? raw.triggerMode : 'on_turn_settle',
    criteria: typeof raw.criteria === 'string' ? raw.criteria : '',
    disposalPolicy: typeof raw.disposalPolicy === 'string' ? raw.disposalPolicy : 'merge_push_deploy',
    deployCommand: typeof raw.deployCommand === 'string' ? raw.deployCommand : null,
    reworkPolicy: typeof raw.reworkPolicy === 'string' ? raw.reworkPolicy : 'auto_return',
    maxRounds: typeof raw.maxRounds === 'number' ? raw.maxRounds : 5,
    currentRound: typeof raw.currentRound === 'number' ? raw.currentRound : 0,
    autoCreatedReviewer: raw.autoCreatedReviewer === true,
    status,
    lastSummary,
    verdictSummary,
    findings: Array.isArray(raw.findings) ? raw.findings : [],
    disposalResult:
      raw.disposalResult && typeof raw.disposalResult === 'object' && !Array.isArray(raw.disposalResult)
        ? (raw.disposalResult as Record<string, unknown>)
        : {},
    pendingApprovalId: typeof raw.pendingApprovalId === 'string' ? raw.pendingApprovalId : null,
    escalationReason:
      rawEscalation ?? acceptanceEscalationReason(status, verdictSummary, lastSummary),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

async function loadAcceptanceSummariesByTaskIds(
  db: AppDb,
  taskRows: ReadonlyArray<TaskLite>,
): Promise<Map<string, AcceptanceSummary>> {
  const result = new Map<string, AcceptanceSummary>();
  if (taskRows.length === 0) return result;
  const ids = taskRows.map((t) => t.id);
  const contracts = await db
    .select()
    .from(taskHandoffContracts)
    .where(inArray(taskHandoffContracts.sourceTaskId, ids))
    .orderBy(desc(taskHandoffContracts.updatedAt));
  if (contracts.length === 0) return result;

  // latest contract per source task (ordered by updatedAt DESC)
  const latestBySource = new Map<string, (typeof contracts)[number]>();
  for (const contract of contracts) {
    if (!latestBySource.has(contract.sourceTaskId)) {
      latestBySource.set(contract.sourceTaskId, contract);
    }
  }

  const taskById = new Map<string, TaskLite>();
  for (const row of taskRows) {
    taskById.set(row.id, {
      id: row.id,
      title: row.title,
      harness: row.harness,
      model: row.model,
      status: row.status,
    });
  }
  const missingReviewerIds = Array.from(
    new Set(
      Array.from(latestBySource.values())
        .map((c) => c.reviewerTaskId)
        .filter((rid) => !taskById.has(rid)),
    ),
  );
  if (missingReviewerIds.length > 0) {
    const extraReviewers = await db
      .select({
        id: tasks.id,
        title: tasks.title,
        harness: tasks.harness,
        model: tasks.model,
        status: tasks.status,
      })
      .from(tasks)
      .where(inArray(tasks.id, missingReviewerIds));
    for (const reviewer of extraReviewers) {
      taskById.set(reviewer.id, reviewer);
    }
  }

  for (const [sourceTaskId, c] of latestBySource) {
    const reviewer = taskById.get(c.reviewerTaskId);
    result.set(sourceTaskId, {
      id: c.id,
      sourceTaskId: c.sourceTaskId,
      reviewerTaskId: c.reviewerTaskId,
      reviewerTitle: reviewer?.title ?? null,
      reviewerHarness: reviewer?.harness ?? null,
      reviewerModel: reviewer?.model ?? null,
      reviewerStatus: reviewer?.status ?? null,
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
      disposalResult:
        c.disposalResultJson && typeof c.disposalResultJson === 'object' && !Array.isArray(c.disposalResultJson)
          ? (c.disposalResultJson as Record<string, unknown>)
          : {},
      pendingApprovalId: c.pendingApprovalId ?? null,
      escalationReason: acceptanceEscalationReason(c.status, c.verdictSummary ?? null, c.lastSummary ?? null),
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
    });
  }
  return result;
}

interface TaskEventCursorKey {
  createdAt: Date | string;
  seq: number | bigint;
}

const WIRE_FULL_TOTAL_COALESCE_LIMIT = 4000;
const EVENT_KEYSET_BATCH_SIZE = 4500;
const EVENT_KEYSET_MAX_BATCHES = 12;
const INITIAL_MIN_DIALOGUE_TURNS = 12;
const INITIAL_MIN_WIRE_EVENTS = 160;
const INITIAL_MAX_WIRE_EVENTS = 900;
const MOBILE_INITIAL_MIN_DIALOGUE_TURNS = 5;
const MOBILE_INITIAL_MIN_WIRE_EVENTS = 72;
const MOBILE_INITIAL_MAX_WIRE_EVENTS = 220;
const INLINE_ATTACHMENT_DATA_URL_LIMIT = 32_768;

function externalizeTaskEventAttachments(
  taskId: string,
  events: readonly WireTaskEvent[],
): WireTaskEvent[] {
  let anyChanged = false;
  const mapped = events.map((ev) => {
    if (ev.eventType !== 'message' || !ev.payload || typeof ev.payload !== 'object') {
      return ev;
    }
    const payload = ev.payload as Record<string, unknown>;
    if (!Array.isArray(payload.attachments) || payload.attachments.length === 0) {
      return ev;
    }
    let attChanged = false;
    const nextAttachments = payload.attachments.map((rawAtt, idx) => {
      if (!rawAtt || typeof rawAtt !== 'object') return rawAtt;
      const att = rawAtt as Record<string, unknown>;
      const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl : '';
      if (
        dataUrl.length > INLINE_ATTACHMENT_DATA_URL_LIMIT &&
        /^data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,/i.test(dataUrl)
      ) {
        attChanged = true;
        return {
          ...att,
          dataUrl: `/api/tasks/${encodeURIComponent(taskId)}/events/${encodeURIComponent(ev.id)}/attachments/${idx}`,
        };
      }
      return rawAtt;
    });
    if (!attChanged) return ev;
    anyChanged = true;
    return {
      ...ev,
      payload: {
        ...payload,
        attachments: nextAttachments,
      },
    };
  });
  return anyChanged ? mapped : (events as WireTaskEvent[]);
}

function hostEventTsMs(value: Date | string): number {
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildTaskEventBeforeCondition(
  taskId: string,
  anchor: TaskEventCursorKey,
): SQL | undefined {
  const anchorMs = hostEventTsMs(anchor.createdAt);
  const floorDate = new Date(anchorMs);
  const ceilDate = new Date(anchorMs + 1);
  return and(
    eq(hostEvents.taskId, taskId),
    lt(hostEvents.createdAt, ceilDate),
    or(lt(hostEvents.createdAt, floorDate), lt(hostEvents.seq, Number(anchor.seq))),
  );
}

export interface TaskTurnIndexItem {
  id: string;
  seq: number;
  turnNumber: number;
  preview: string;
  text: string;
  timestamp: string;
  source: 'live' | 'imported';
}

export interface TaskSupervisorSummary {
  sessionCount: number;
  wakeCount: number;
}

export interface TaskSearchHitItem {
  id: string;
  role: 'user' | 'assistant';
  snippet: string;
  timestamp: string;
  turnId: string | null;
  turnNumber: number | null;
  source: 'live' | 'imported';
}

function cleanUserPromptDisplayText(raw: string): string {
  return raw
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, ' ')
    .replace(/<\/?image\b[^>]*>/gi, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isRealUserWireEvent(ev: WireTaskEvent): boolean {
  if (ev.eventType !== 'message' || !ev.payload || typeof ev.payload !== 'object') return false;
  const p = ev.payload as Record<string, unknown>;
  if (p.role !== 'user') return false;
  const text = typeof p.text === 'string' ? p.text : '';
  if (unwrapRealUserPromptText(text) !== null) return true;
  if (!text.trim() && Array.isArray(p.attachments) && p.attachments.length > 0) return true;
  return false;
}

function hasRealUserBoundaryBefore(events: readonly WireTaskEvent[], endExclusive: number): boolean {
  const cap = Math.min(events.length, Math.max(0, endExclusive));
  for (let i = cap - 1; i >= 0; i--) {
    if (isRealUserWireEvent(events[i]!)) return true;
  }
  return false;
}

function resolveTaskSupervisorFilter(
  task: TaskRow,
  taskSessions: ReadonlyArray<typeof sessions.$inferSelect>,
  includeSupervisor?: boolean,
): {
  supervisorSessions: Array<typeof sessions.$inferSelect>;
  supervisorSessionIds: Set<string>;
  excludeSessionIds: Set<string>;
  keepErrorSessionIds: Set<string>;
} {
  const supervisorSessions = taskSessions.filter((s) => s.role === 'supervisor');
  const supervisorSessionIds = new Set(supervisorSessions.map((s) => s.id));
  if (task.role === 'supervisor' || includeSupervisor) {
    return {
      supervisorSessions,
      supervisorSessionIds,
      excludeSessionIds: new Set<string>(),
      keepErrorSessionIds: new Set<string>(),
    };
  }
  const latestSup = supervisorSessions[supervisorSessions.length - 1];
  const keepErrorSessionIds =
    latestSup && latestSup.status === 'failed'
      ? new Set<string>([latestSup.id])
      : new Set<string>();
  return {
    supervisorSessions,
    supervisorSessionIds,
    excludeSessionIds: supervisorSessionIds,
    keepErrorSessionIds,
  };
}

async function fetchTaskReadySeqMap(
  db: AppDb,
  taskId: string,
  taskHarness: string,
): Promise<Map<string, number>> {
  const statusRows = await db
    .select({
      sessionId: hostEvents.sessionId,
      seq: hostEvents.seq,
      payloadJson: hostEvents.payloadJson,
    })
    .from(hostEvents)
    .where(and(eq(hostEvents.taskId, taskId), eq(hostEvents.eventType, 'status')));

  const readySeqBySession = new Map<string, number>();
  for (const row of statusRows) {
    const seqNum = Number(row.seq);
    if (seqNum <= 0 || !row.sessionId) continue;
    const p =
      row.payloadJson && typeof row.payloadJson === 'object'
        ? (row.payloadJson as Record<string, unknown>)
        : null;
    if (!p || p.status !== 'ready') continue;
    const h = typeof p.harness === 'string' ? p.harness.toLowerCase() : taskHarness.toLowerCase();
    if (h !== 'droid' && h !== 'antigravity' && h !== 'dsh') continue;
    const prev = readySeqBySession.get(row.sessionId);
    if (prev === undefined || seqNum < prev) {
      readySeqBySession.set(row.sessionId, seqNum);
    }
  }
  return readySeqBySession;
}

async function getBoundedTotalWireEvents(
  db: AppDb,
  taskId: string,
  harness: string,
  opts?: {
    excludeSessionIds?: ReadonlySet<string>;
    keepErrorSessionIds?: ReadonlySet<string>;
  },
  fullScanLimit = WIRE_FULL_TOTAL_COALESCE_LIMIT,
): Promise<number | null> {
  const [countRow] = await db
    .select({ count: sql<number | string>`count(*)` })
    .from(hostEvents)
    .where(eq(hostEvents.taskId, taskId))
    .limit(1);
  const rawCount = Number(countRow?.count ?? 0);
  if (!Number.isFinite(rawCount)) return null;
  if (rawCount === 0) return 0;
  if (rawCount > fullScanLimit) return null;
  const rows = await db
    .select()
    .from(hostEvents)
    .where(eq(hostEvents.taskId, taskId))
    .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq))
    .limit(fullScanLimit);
  const ordered = sortAndFilterTaskEvents(rows, harness, {
    excludeSessionIds: opts?.excludeSessionIds,
    keepErrorSessionIds: opts?.keepErrorSessionIds,
  });
  return coalesceTaskEventsForWire(ordered, { compactUsage: true }).length;
}

function computeDynamicDialogueStartIdx(
  coalesced: readonly WireTaskEvent[],
  minTurns: number,
  minWireEvents: number,
  maxWireEvents: number,
  endExclusive: number = coalesced.length,
): { startIdx: number; turnCount: number } {
  if (endExclusive <= 0) return { startIdx: 0, turnCount: 0 };
  let turnCount = 0;
  let wireCount = 0;
  let idx = endExclusive;
  while (idx > 0) {
    idx--;
    wireCount++;
    if (isRealUserWireEvent(coalesced[idx]!)) {
      turnCount++;
    }
    if (wireCount >= maxWireEvents) {
      break;
    }
    if (turnCount >= minTurns && wireCount >= minWireEvents) {
      // Snap backward up to 40 events if we haven't landed cleanly on the turn's opening user prompt
      if (!isRealUserWireEvent(coalesced[idx]!)) {
        const snapLimit = Math.max(0, idx - Math.min(40, maxWireEvents - wireCount));
        for (let s = idx - 1; s >= snapLimit; s--) {
          if (isRealUserWireEvent(coalesced[s]!)) {
            turnCount++;
            idx = s;
            break;
          }
        }
      }
      break;
    }
  }
  return { startIdx: idx, turnCount };
}

async function loadTaskDetailWireEvents(
  db: AppDb,
  taskId: string,
  harness: string,
  opts: {
    eventsLimit: number;
    dynamicDialogueTail: boolean;
    mobileCompact?: boolean;
    excludeSessionIds?: ReadonlySet<string>;
    keepErrorSessionIds?: ReadonlySet<string>;
  },
): Promise<{
  pageEvents: WireTaskEvent[];
  hasMoreEvents: boolean;
  totalEvents: number;
}> {
  const { eventsLimit, dynamicDialogueTail, mobileCompact, excludeSessionIds, keepErrorSessionIds } = opts;
  const minDialogueTurns = mobileCompact ? MOBILE_INITIAL_MIN_DIALOGUE_TURNS : INITIAL_MIN_DIALOGUE_TURNS;
  const minWireEvents = mobileCompact ? MOBILE_INITIAL_MIN_WIRE_EVENTS : INITIAL_MIN_WIRE_EVENTS;
  const maxWireEvents = mobileCompact ? MOBILE_INITIAL_MAX_WIRE_EVENTS : INITIAL_MAX_WIRE_EVENTS;

  if (!dynamicDialogueTail && eventsLimit <= 0) {
    const events = await db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
    const orderedEvents = sortAndFilterTaskEvents(events, harness, {
      excludeSessionIds,
      keepErrorSessionIds,
    });
    const allWireEvents = coalesceTaskEventsForWire(orderedEvents, { compactUsage: true });
    return {
      pageEvents: allWireEvents,
      hasMoreEvents: false,
      totalEvents: allWireEvents.length,
    };
  }

  let rawAsc: Array<typeof hostEvents.$inferSelect> = [];
  let oldestRow: TaskEventCursorKey | null = null;
  let hasMoreDbBefore = true;
  let readySeqMap: Map<string, number> | undefined;
  let coalesced: WireTaskEvent[] = [];
  let hasAnyUserPromptInTask: boolean | undefined;
  const boundedTailCap = Math.max(4000, eventsLimit * 60);
  const boundedMaxRawRows = boundedTailCap * 2;
  const dialogueMaxRawRows = EVENT_KEYSET_BATCH_SIZE * EVENT_KEYSET_MAX_BATCHES;

  for (let batch = 0; batch < EVENT_KEYSET_MAX_BATCHES && hasMoreDbBefore; batch++) {
    const currentCap =
      dynamicDialogueTail && hasAnyUserPromptInTask !== false
        ? dialogueMaxRawRows
        : boundedMaxRawRows;
    const remainingBudget = currentCap - rawAsc.length;
    if (remainingBudget <= 0) {
      break;
    }
    const batchLimit = Math.min(
      remainingBudget,
      dynamicDialogueTail && hasAnyUserPromptInTask !== false
        ? EVENT_KEYSET_BATCH_SIZE
        : batch === 0
          ? boundedTailCap
          : Math.max(1000, Math.min(boundedTailCap, eventsLimit * 20)),
    );
    const whereClause: SQL | undefined = oldestRow
      ? buildTaskEventBeforeCondition(taskId, oldestRow)
      : eq(hostEvents.taskId, taskId);

    const rowsDesc: Array<typeof hostEvents.$inferSelect> = await db
      .select()
      .from(hostEvents)
      .where(whereClause)
      .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
      .limit(batchLimit);

    if (rowsDesc.length < batchLimit) {
      hasMoreDbBefore = false;
    }
    if (rowsDesc.length > 0) {
      oldestRow = rowsDesc[rowsDesc.length - 1]!;
      const batchAsc = rowsDesc.reverse();
      rawAsc = rawAsc.length === 0 ? batchAsc : [...batchAsc, ...rawAsc];
    }

    if (hasMoreDbBefore && !readySeqMap) {
      readySeqMap = await fetchTaskReadySeqMap(db, taskId, harness);
    }

    const ordered = sortAndFilterTaskEvents(rawAsc, harness, {
      excludeSessionIds,
      keepErrorSessionIds,
      readySeqBySessionOverride: readySeqMap,
    });
    coalesced = coalesceTaskEventsForWire(ordered, { compactUsage: true });

    if (!hasMoreDbBefore) break;

    let useDialogueExpansion = dynamicDialogueTail;
    if (useDialogueExpansion && !coalesced.some(isRealUserWireEvent)) {
      if (hasAnyUserPromptInTask === undefined) {
        const [userProbe] = await db
          .select({ id: hostEvents.id })
          .from(hostEvents)
          .where(
            and(
              eq(hostEvents.taskId, taskId),
              eq(hostEvents.eventType, 'message'),
              sql`${hostEvents.payloadJson}->>'role' = 'user'`,
            ),
          )
          .limit(1);
        hasAnyUserPromptInTask = Boolean(userProbe);
      }
      if (!hasAnyUserPromptInTask) {
        useDialogueExpansion = false;
      }
    }

    if (!useDialogueExpansion) {
      if (rawAsc.length >= boundedMaxRawRows) {
        break;
      }
      const tentativeStart = Math.max(0, coalesced.length - eventsLimit);
      if (
        coalesced.length > eventsLimit + 1 &&
        (hasRealUserBoundaryBefore(coalesced, tentativeStart) || coalesced.length >= eventsLimit + 24)
      ) {
        break;
      }
    } else {
      const { startIdx, turnCount } = computeDynamicDialogueStartIdx(
        coalesced,
        minDialogueTurns,
        minWireEvents,
        maxWireEvents,
      );
      const satisfied =
        (turnCount >= minDialogueTurns &&
          coalesced.length - startIdx >= minWireEvents) ||
        coalesced.length - startIdx >= maxWireEvents;
      if (
        satisfied &&
        startIdx > 0 &&
        (hasRealUserBoundaryBefore(coalesced, startIdx) || startIdx >= 12)
      ) {
        break;
      }
    }
  }

  let olderExistsBeyondBudget = false;
  if (hasMoreDbBefore && oldestRow) {
    const olderProbe = await db
      .select({ id: hostEvents.id })
      .from(hostEvents)
      .where(buildTaskEventBeforeCondition(taskId, oldestRow))
      .limit(1);
    olderExistsBeyondBudget = olderProbe.length > 0;
  } else {
    hasMoreDbBefore = false;
  }

  const effectiveDialogueTail =
    dynamicDialogueTail && (coalesced.some(isRealUserWireEvent) || Boolean(hasAnyUserPromptInTask));
  const startIdx = effectiveDialogueTail
    ? computeDynamicDialogueStartIdx(
        coalesced,
        minDialogueTurns,
        minWireEvents,
        maxWireEvents,
      ).startIdx
    : Math.max(0, coalesced.length - eventsLimit);

  const pageEvents = coalesced.slice(startIdx);
  const hasMoreEvents = olderExistsBeyondBudget || startIdx > 0;
  const totalEvents = olderExistsBeyondBudget
    ? Math.max(coalesced.length, pageEvents.length + 1)
    : coalesced.length;

  return {
    pageEvents,
    hasMoreEvents,
    totalEvents,
  };
}

async function buildTaskTurnIndexAndSupervisorSummary(
  db: AppDb,
  task: TaskRow,
  supervisorSessions: ReadonlyArray<typeof sessions.$inferSelect>,
  supervisorSessionIds: ReadonlySet<string>,
): Promise<{
  turnIndex: TaskTurnIndexItem[];
  supervisorSummary: TaskSupervisorSummary;
}> {
  const userRows = await db
    .select({
      id: hostEvents.id,
      seq: hostEvents.seq,
      sessionId: hostEvents.sessionId,
      createdAt: hostEvents.createdAt,
      text: sql<string | null>`LEFT(${hostEvents.payloadJson}->>'text', 4000)`,
      hasAttachments: sql<boolean>`jsonb_typeof(${hostEvents.payloadJson}->'attachments') = 'array' AND jsonb_array_length(${hostEvents.payloadJson}->'attachments') > 0`,
    })
    .from(hostEvents)
    .where(
      and(
        eq(hostEvents.taskId, task.id),
        eq(hostEvents.eventType, 'message'),
        sql`${hostEvents.payloadJson}->>'role' = 'user'`,
      ),
    )
    .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));

  const items: TaskTurnIndexItem[] = [];
  let wakeCount = 0;

  // Include pre-takeover imported real user turns when present in sourceRefJson
  const sr =
    task.sourceRefJson && typeof task.sourceRefJson === 'object'
      ? (task.sourceRefJson as Record<string, unknown>)
      : null;
  const importedRaw = Array.isArray(sr?.importedMessages) ? sr!.importedMessages : [];
  for (let i = 0; i < importedRaw.length; i++) {
    const m = importedRaw[i];
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    if (rec.role !== 'user') continue;
    const rawText = typeof rec.text === 'string' ? rec.text : '';
    const unwrapped = unwrapRealUserPromptText(rawText);
    if (!unwrapped) continue;
    const cleaned = cleanUserPromptDisplayText(unwrapped);
    const display = cleaned || '[图片附件]';
    const oneLine = display.replace(/\s+/g, ' ').trim();
    const rawImpId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : String(i);
    const canonicalImpId = rawImpId.startsWith('hist-m-') ? rawImpId : `hist-m-${rawImpId}`;
    items.push({
      id: canonicalImpId,
      seq: -(importedRaw.length - i),
      turnNumber: items.length + 1,
      preview: oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine,
      text: cleaned.slice(0, 2000),
      timestamp:
        typeof rec.timestamp === 'string' && rec.timestamp
          ? rec.timestamp
          : task.createdAt instanceof Date
            ? task.createdAt.toISOString()
            : String(task.createdAt),
      source: 'imported',
    });
  }

  for (const row of userRows) {
    const rawText = row.text ?? '';
    const isSupSession = Boolean(row.sessionId && supervisorSessionIds.has(row.sessionId));
    if (isSupSession || /^\s*\[SUPERVISOR_WAKE\]/i.test(rawText)) {
      wakeCount++;
      if (task.role !== 'supervisor') continue;
    }
    const unwrapped = unwrapRealUserPromptText(rawText);
    if (!unwrapped && !row.hasAttachments) continue;
    const cleaned = unwrapped ? cleanUserPromptDisplayText(unwrapped) : '';
    const display = cleaned || '[图片附件]';
    const oneLine = display.replace(/\s+/g, ' ').trim();
    items.push({
      id: row.id,
      seq: Number(row.seq),
      turnNumber: items.length + 1,
      preview: oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine,
      text: cleaned.slice(0, 2000),
      timestamp: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      source: 'live',
    });
  }

  return {
    turnIndex: items,
    supervisorSummary: {
      sessionCount: supervisorSessions.length,
      wakeCount,
    },
  };
}

const composerChipSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.string().min(1).max(40),
  label: z.string().min(1).max(300),
  value: z.string().max(4000).optional(),
  snippet: z.string().max(4000).optional(),
});

const goalCriterionInputSchema = z.object({
  id: z.string().max(40).optional(),
  title: z.string().min(1).max(280),
  passes: z.boolean().optional(),
  evidence: z.string().max(500).optional(),
  locked: z.boolean().optional(),
});

const goalConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  objective: z.string().max(20_000).optional(),
  acceptanceCriteria: z.array(goalCriterionInputSchema).max(24).optional(),
  verifyCommand: z.string().max(600).nullable().optional(),
  maxIterations: z.number().int().min(1).max(100).optional(),
  autoRotateContext: z.boolean().optional(),
  contextRotatePercent: z.number().int().min(50).max(95).optional(),
  completionPromise: z.string().max(64).optional(),
});

const putGoalSchema = z.object({
  action: z.enum(['arm', 'update', 'pause', 'resume', 'stop', 'verify_now']).optional(),
  objective: z.string().max(20_000).optional(),
  acceptanceCriteria: z.array(goalCriterionInputSchema).max(24).optional(),
  verifyCommand: z.string().max(600).nullable().optional(),
  maxIterations: z.number().int().min(1).max(100).optional(),
  autoRotateContext: z.boolean().optional(),
  contextRotatePercent: z.number().int().min(50).max(95).optional(),
  completionPromise: z.string().max(64).optional(),
  reviveNow: z.boolean().optional(),
});

const steerIntentSchema = z.enum(['native_only', 'interrupt_and_resume']);

const sendMessageSchema = z.object({
  prompt: z.string().min(1).max(200_000),
  /** Raw Host wire prompt when `prompt` is a redacted visible event (e.g. Codex secret question replies). */
  wirePromptOverride: z.string().min(1).max(200_000).optional(),
  dispatchMode: z.enum(['auto', 'queue', 'steer']).optional(),
  steerIntent: steerIntentSchema.optional(),
  chips: z.array(composerChipSchema).max(24).optional(),
  targetHarness: z.enum(HARNESS_KINDS).optional(),
  targetChannelId: z.string().max(80).nullable().optional(),
  targetModel: z.string().max(120).optional(),
  targetEffort: z.string().max(40).optional(),
  collaborationMode: z.enum(['plan', 'default']).optional(),
  handoffContract: handoffContractInputSchema.optional(),
  goal: goalConfigInputSchema.optional(),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        mimeType: z.string().min(1).max(120),
        dataBase64: z.string().min(1),
      }),
    )
    .optional(),
});

const queueItemContentSchema = z.object({
  prompt: z.string().max(200_000),
  chips: z.array(composerChipSchema).max(24),
});

const patchQueueItemSchema = z.object({
  expectedContent: queueItemContentSchema.optional(),
  prompt: z.string().min(1).max(200_000).optional(),
  position: z.number().int().min(1).optional(),
  chips: z.array(composerChipSchema).max(24).optional(),
});

const patchTaskSettingsSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(200_000).optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
  autoSwitchEnabled: z.boolean().optional(),
  safeReturnEnabled: z.boolean().optional(),
  watchdogEnabled: z.boolean().optional(),
  imageBudgetLimit: z.number().int().min(1).nullable().optional(),
  parentTaskId: z.string().max(80).nullable().optional(),
  role: z.enum(['orchestrator', 'designer', 'implementer', 'reviewer', 'supervisor']).nullable().optional(),
  teamTemplateId: z.string().max(80).nullable().optional(),
  approveSetupHash: z.string().max(128).optional(),
  skipSetupScript: z.boolean().optional(),
});

const patchTaskLifecycleSchema = z.object({
  lifecycleState: z.enum(['active', 'settled']).optional(),
  pinned: z.boolean().optional(),
  pinOrder: z.number().int().nullable().optional(),
  markVisited: z.boolean().optional(),
  forceResidentOverride: z.boolean().optional(),
});

const addCommentSchema = z.object({
  filePath: z.string().min(1).max(512),
  lineNumber: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  side: z.enum(['old', 'new']).default('new'),
  body: z.string().min(1).max(4000),
});

const patchCommentSchema = z.object({
  resolved: z.boolean(),
});

const captureCheckpointSchema = z.object({
  label: z.string().max(120).optional(),
});

const rewindSchema = z.object({
  turnSeq: z.number().int().min(0),
  restoreFiles: z.boolean().default(false),
});

const resetContextSchema = z.object({
  action: z.enum(['compact', 'clear']),
});

const forkTaskSchema = z.object({
  fromEventId: z.string().min(1).max(120).optional(),
  fromSeq: z.number().int().optional(),
  title: z.string().min(1).max(200).optional(),
});

const switchExecutorSchema = z.object({
  targetHarness: z.enum(HARNESS_KINDS),
  targetChannelId: z.string().max(80).nullable().optional(),
  targetModel: z.string().max(120).optional(),
  targetEffort: z.string().max(40).optional(),
  executionMode: z.enum(['stage', 'resume_interrupted', 'execute']).optional(),
  collaborationMode: z.enum(['plan', 'default']).optional(),
  bridgeMcpNames: z.array(z.string().max(120)).max(32).optional(),
  bridgeSkillSlugs: z.array(z.string().max(120)).max(32).optional(),
  interruptConflictingTasks: z.boolean().optional(),
  forceFreshSession: z.boolean().optional(),
  followUpPrompt: z.string().max(200_000).optional(),
  reason: z.string().max(400).optional(),
});

const switchPreflightSchema = z.object({
  targetHarness: z.enum(HARNESS_KINDS),
  targetHostId: z.string().max(80).nullable().optional(),
  targetChannelId: z.string().max(80).nullable().optional(),
  targetModel: z.string().max(120).optional(),
});

const createTaskSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  hostId: z.string().min(1).nullable().optional(),
  title: z.string().max(200).optional(),
  description: z.string().max(200_000).optional(),
  chatOnly: z.boolean().optional(),
  mode: z.enum(WORKTREE_MODES).optional(),
  baseBranch: z.string().max(120).optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
  autoStart: z.boolean().optional(),
  asyncStart: z.boolean().optional(),
  autoSwitchEnabled: z.boolean().optional(),
  safeReturnEnabled: z.boolean().optional(),
  watchdogEnabled: z.boolean().optional(),
  imageBudgetLimit: z.number().int().min(1).nullable().optional(),
  parentTaskId: z.string().max(80).nullable().optional(),
  role: z.enum(['orchestrator', 'designer', 'implementer', 'reviewer', 'supervisor']).nullable().optional(),
  teamTemplateId: z.string().max(80).nullable().optional(),
  approveSetupHash: z.string().max(128).optional(),
  skipSetupScript: z.boolean().optional(),
  collaborationMode: z.enum(['plan', 'default']).optional(),
  handoffContract: handoffContractInputSchema.optional(),
  goal: goalConfigInputSchema.optional(),
  workflowBlueprint: z
    .object({
      id: z.string().max(80).optional(),
      name: z.string().min(1).max(160),
      steps: z
        .array(z.object({ name: z.string().min(1).max(80), role: z.string().max(60).optional() }))
        .max(12)
        .optional(),
    })
    .optional(),
});

const patchWatchdogSchema = z.object({
  enabled: z.boolean(),
  prompt: z.string().max(20_000).optional(),
  cronExpr: z.string().max(80).optional(),
  reviveNow: z.boolean().optional(),
});

const reorderSchema = z.object({
  taskIds: z.array(z.string().min(1)).min(1),
});

const finishSchema = z.object({
  action: z.enum([
    'commit',
    'commit_and_push',
    'merge',
    'merge_and_push',
    'merge_push_deploy',
    'discard',
  ]),
  commitMessage: z.string().max(500).optional(),
  deployCommand: z.string().max(1000).nullable().optional(),
});

const createPrSchema = z.object({
  title: z.string().min(1).max(300),
  body: z.string().max(50_000).default(''),
  commitMessage: z.string().max(500).optional(),
});

const crossReviewSchema = z.object({
  reviewerHarness: z.enum(HARNESS_KINDS),
  reviewerModel: z.string().max(120).optional(),
  reviewerEffort: z.string().max(40).optional(),
  focusNote: z.string().max(2000).optional(),
});

const manualHandoffSchema = z.object({
  targetHarness: z.enum(HARNESS_KINDS),
  targetModel: z.string().max(120).optional(),
  targetEffort: z.string().max(40).optional(),
  note: z.string().max(2000).optional(),
});

const writeArtifactSchema = z.object({
  relPath: z.string().min(1).max(200),
  content: z.string(),
  kind: z.string().max(40).optional(),
  title: z.string().max(200).optional(),
  isBase64: z.boolean().optional(),
});

const generateImageSchema = z.object({
  prompt: z.string().min(1).max(4000),
  refs: z.array(z.string()).optional(),
  size: z.string().max(40).optional(),
  n: z.number().int().min(1).max(4).optional(),
});

const editImageSchema = z.object({
  imagePath: z.string().min(1).max(400),
  prompt: z.string().min(1).max(4000),
  maskPath: z.string().max(400).optional(),
});

const implementImageSchema = z.object({
  targetHarness: z.enum(HARNESS_KINDS).optional(),
  targetChannelId: z.string().max(80).nullable().optional(),
  targetModel: z.string().max(120).optional(),
  targetEffort: z.string().max(40).optional(),
  prompt: z.string().max(10_000).optional(),
});

function slimSourceRefForList(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (!('importedMessages' in rec)) return raw;
  const { importedMessages: _omitted, ...rest } = rec;
  return rest;
}

function formatTask(
  t: TaskRow,
  acceptance?: AcceptanceSummary | null,
  opts?: { slimList?: boolean },
) {
  return {
    id: t.id,
    projectId: t.projectId,
    hostId: t.hostId,
    title: t.title,
    description: t.description,
    status: t.status,
    ...(acceptance
      ? {
          acceptance,
          handoffContractId: acceptance.id,
          handoffStatus: acceptance.status,
          currentRound: acceptance.currentRound,
          maxRounds: acceptance.maxRounds,
          reviewerTaskId: acceptance.reviewerTaskId,
          verdictSummary: acceptance.verdictSummary,
          escalationReason: acceptance.escalationReason,
        }
      : {}),
    mode: t.mode,
    branchName: t.branchName,
    worktreePath: t.worktreePath,
    baseBranch: t.baseBranch,
    harness: t.harness,
    channelId: t.channelId ?? null,
    model: t.model,
    effort: t.effort,
    permissionLevel: t.permissionLevel,
    queueOrder: t.queueOrder,
    queuedOffline: t.queuedOffline,
    source: t.source,
    sourceRef: opts?.slimList ? slimSourceRefForList(t.sourceRefJson) : t.sourceRefJson,
    prUrl: t.prUrl,
    prNumber: t.prNumber,
    autoSwitchEnabled: t.autoSwitchEnabled,
    safeReturnEnabled: t.safeReturnEnabled,
    watchdogEnabled: Boolean(t.watchdogEnabled),
    goal: (t.goalJson as TaskGoalContract | null | undefined) ?? null,
    originalHarness: t.originalHarness,
    originalChannelId: t.originalChannelId ?? null,
    originalModel: t.originalModel,
    imageBudgetLimit: t.imageBudgetLimit,
    parentTaskId: t.parentTaskId ?? null,
    role: t.role ?? null,
    teamTemplateId: t.teamTemplateId ?? null,
    lifecycleState: (t.lifecycleState === 'settled' ? 'settled' : 'active') as 'active' | 'settled',
    isResident: isResidentEvolutionTask(t),
    residentKind: getResidentKind(t),
    pinnedAt: t.pinnedAt instanceof Date ? t.pinnedAt.toISOString() : (t.pinnedAt ?? null),
    pinOrder: t.pinOrder ?? null,
    lastVisitedAt:
      t.lastVisitedAt instanceof Date ? t.lastVisitedAt.toISOString() : (t.lastVisitedAt ?? null),
    originKind: (t.originKind === 'external_resumed' || t.source === 'external_takeover'
      ? 'external_resumed'
      : 'managed') as 'managed' | 'external_resumed',
    originExternalId:
      t.originExternalId ??
      (typeof (t.sourceRefJson as Record<string, unknown> | null)?.externalId === 'string'
        ? String((t.sourceRefJson as Record<string, unknown>).externalId)
        : null),
    stagedSwitch: t.stagedSwitchJson ?? null,
    preparedHandoff: (() => {
      const sr =
        t.sourceRefJson && typeof t.sourceRefJson === 'object'
          ? (t.sourceRefJson as Record<string, unknown>)
          : null;
      const raw = sr?.preparedHandoff as PreparedHandoffRecord | null | undefined;
      if (!raw || typeof raw !== 'object' || typeof raw.source !== 'string') return null;
      return {
        source: raw.source,
        path: raw.path,
        tempPath: raw.tempPath,
        focusArgs: raw.focusArgs,
        fromHarness: raw.fromHarness,
        atMessageEventId: raw.atMessageEventId ?? null,
        capturedAt: raw.capturedAt,
      };
    })(),
    collaborationMode: (t.collaborationMode === 'plan' ? 'plan' : 'default') as 'plan' | 'default',
    anchoredHarnesses: (() => {
      const rawKeys = Object.keys(
        (t.harnessAnchorsJson && typeof t.harnessAnchorsJson === 'object' ? t.harnessAnchorsJson : {}) as Record<
          string,
          unknown
        >,
      );
      const out = new Set<string>(rawKeys);
      for (const k of rawKeys) {
        if (k.endsWith('::native')) {
          out.add(k.slice(0, -'::native'.length));
        }
      }
      const sr =
        t.sourceRefJson && typeof t.sourceRefJson === 'object'
          ? (t.sourceRefJson as Record<string, unknown>)
          : null;
      if (
        sr &&
        typeof sr.sourceHarness === 'string' &&
        sr.sourceHarness.trim() &&
        typeof sr.externalId === 'string' &&
        sr.externalId.trim()
      ) {
        const sh = sr.sourceHarness.trim().toLowerCase();
        out.add(`${sh}::native`);
        out.add(sh);
      }
      return Array.from(out);
    })(),
    archivedAt: t.archivedAt instanceof Date ? t.archivedAt.toISOString() : t.archivedAt,
    createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : String(t.createdAt),
    updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : String(t.updatedAt),
  };
}

export function createTaskRoutes(
  db: AppDb,
  taskService: TaskService,
  sessionService?: SessionService,
  githubService?: GithubService,
  contextService?: ContextService,
  imageService?: ImageCapabilityService,
  mcpService?: McpOrchestrationService,
  supervisorEngine?: SupervisorEngine,
  externalService?: ExternalSessionService,
  automationScheduler?: AutomationScheduler,
  goalEngine?: GoalEngine,
  learningService?: LearningAndEvolutionService,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  if (mcpService) {
    mountPlanRoutes(router, mcpService);
  }
  if (supervisorEngine) {
    mountSupervisorRoutes(router, supervisorEngine);
  }

  router.get('/', async (c) => {
    const q = c.req.query('q')?.trim().toLowerCase();
    const projectId = c.req.query('projectId')?.trim();
    const hostId = c.req.query('hostId')?.trim();
    const harness = c.req.query('harness')?.trim();
    const status = c.req.query('status')?.trim();
    const role = c.req.query('role')?.trim();
    const parentTaskId = c.req.query('parentTaskId')?.trim();

    const rows = await db.select().from(tasks).orderBy(desc(tasks.updatedAt));
    const filtered = rows.filter((t) => {
      if (t.archivedAt) return false;
      if (projectId && t.projectId !== projectId) return false;
      if (hostId && t.hostId !== hostId) return false;
      if (harness && t.harness !== harness) return false;
      if (status && t.status !== status) return false;
      if (role && t.role !== role) return false;
      if (parentTaskId && t.parentTaskId !== parentTaskId) return false;
      if (q) {
        const hay = `${t.id} ${t.title} ${t.description} ${t.branchName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const includePayloads = c.req.query('includePayloads') === '1';
    const acceptanceByTaskId = await loadAcceptanceSummariesByTaskIds(db, filtered);
    return c.json({
      items: filtered.map((t) =>
        formatTask(t, acceptanceByTaskId.get(t.id) ?? null, { slimList: !includePayloads }),
      ),
    });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createTaskSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid task payload', details: parsed.error.flatten() }, 400);
    }

    try {
      const rawDesc = parsed.data.description ?? '';
      const goalSlash = extractGoalSlashCommand(rawDesc);
      const wantsGoal = Boolean(parsed.data.goal?.enabled || (goalSlash.invoked && goalSlash.objective));
      const cleanDescription = goalSlash.invoked && goalSlash.objective ? goalSlash.objective : rawDesc;
      const initialGoalContract = wantsGoal
        ? createInitialGoalContract({
            objective:
              parsed.data.goal?.objective?.trim() ||
              goalSlash.objective ||
              cleanDescription.trim() ||
              parsed.data.title?.trim() ||
              '完成当前任务目标',
            acceptanceCriteria: parsed.data.goal?.acceptanceCriteria,
            verifyCommand: parsed.data.goal?.verifyCommand ?? null,
            maxIterations: parsed.data.goal?.maxIterations,
            autoRotateContext: parsed.data.goal?.autoRotateContext,
            contextRotatePercent: parsed.data.goal?.contextRotatePercent,
            completionPromise: parsed.data.goal?.completionPromise,
          })
        : null;

      const hasInitialContract = Boolean(parsed.data.handoffContract && mcpService);
      const shouldDeferAutoStart =
        hasInitialContract &&
        parsed.data.autoStart !== false &&
        Boolean(cleanDescription.trim());

      const task = await taskService.createTask({
        ...parsed.data,
        description: cleanDescription,
        ...(parsed.data.workflowBlueprint
          ? { sourceRefJson: { workflowBlueprint: parsed.data.workflowBlueprint } }
          : {}),
        ...(initialGoalContract ? { goalJson: initialGoalContract } : {}),
        ...(shouldDeferAutoStart ? { autoStart: false } : {}),
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });

      if (initialGoalContract && goalEngine) {
        await goalEngine.syncGoalArtifactToWorktree(task, initialGoalContract).catch(() => {});
      }

      if (parsed.data.handoffContract && mcpService) {
        try {
          await mcpService.requestTaskAcceptance({
            sourceTaskId: task.id,
            reviewerTaskId: parsed.data.handoffContract.reviewerTaskId ?? undefined,
            reviewerHarness: parsed.data.handoffContract.reviewerHarness,
            reviewerModel: parsed.data.handoffContract.reviewerModel,
            summary: parsed.data.handoffContract.summary,
            criteria: parsed.data.handoffContract.criteria,
            disposalPolicy: parsed.data.handoffContract.disposalPolicy,
            deployCommand: parsed.data.handoffContract.deployCommand ?? undefined,
            maxRounds: parsed.data.handoffContract.maxRounds,
            triggerMode: 'on_turn_settle',
            actor: auth.user.username,
          });
        } catch (contractErr) {
          const contractError =
            contractErr instanceof Error ? contractErr.message : String(contractErr ?? '契约登记失败');
          const [current] = await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
          const prevSourceRef =
            current?.sourceRefJson && typeof current.sourceRefJson === 'object'
              ? (current.sourceRefJson as Record<string, unknown>)
              : task.sourceRefJson && typeof task.sourceRefJson === 'object'
                ? (task.sourceRefJson as Record<string, unknown>)
                : {};
          const failedAt = new Date().toISOString();
          const contractFailure = {
            error: contractError.slice(0, 500),
            message: contractError.slice(0, 500),
            reviewerTaskId: parsed.data.handoffContract.reviewerTaskId ?? null,
            reviewerHarness: parsed.data.handoffContract.reviewerHarness ?? null,
            reviewerModel: parsed.data.handoffContract.reviewerModel ?? null,
            failedAt,
          };
          if (
            sessionService &&
            current &&
            (current.status === 'running' || current.status === 'waiting_approval')
          ) {
            // interruptTask may flip the row back to `review`; mark it failed afterwards.
            await sessionService.interruptTask(current, auth.user.username).catch(() => {});
          }
          // Remove the freshly inserted task from the dispatchable queue so a reconnect or
          // freed concurrency slot can never auto-dispatch a task whose contract failed.
          await db
            .update(tasks)
            .set({
              status: 'failed',
              queuedOffline: false,
              sourceRefJson: sanitizePgValue({
                ...prevSourceRef,
                contractRegistrationError: contractFailure,
              }) as Record<string, unknown>,
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, task.id));
          if (sessionService && current) {
            void sessionService
              .releaseTaskSession(
                current,
                auth.user.username,
                'task_cancelled',
                getClientIp(c),
                c.req.header('user-agent'),
              )
              .catch(() => {});
          }
          await recordAudit(db, {
            actor: auth.user.username,
            action: 'task.handoff_contract.registration_failed',
            targetType: 'task',
            targetId: task.id,
            detail: {
              ...contractFailure,
              previousStatus: current?.status ?? task.status,
              status: 'failed',
            },
            ip: getClientIp(c),
            userAgent: c.req.header('user-agent'),
          }).catch(() => {});
          taskService.notifyTaskUpdated(task.id, {
            status: 'failed',
            queuedOffline: false,
            contractRegistrationFailed: true,
            contractRegistrationError: contractError.slice(0, 500),
          });
          return c.json(
            {
              error: contractError,
              taskId: task.id,
              status: 'failed',
              contractRegistrationFailed: true,
            },
            400,
          );
        }
      }

      if (shouldDeferAutoStart && sessionService && task.worktreePath && task.status !== 'queued') {
        const [proj] = await db
          .select()
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .limit(1);
        if (proj) {
          const startRun = () =>
            sessionService.startSessionForTask(task, proj, {
              ...(parsed.data.collaborationMode
                ? { collaborationMode: parsed.data.collaborationMode }
                : {}),
            });
          if (parsed.data.asyncStart) {
            void startRun().catch(() => {});
          } else {
            await startRun();
          }
        }
      }

      if (parsed.data.watchdogEnabled && automationScheduler) {
        await automationScheduler
          .syncTaskWatchdog(task.id, {
            enabled: true,
            reviveIfStopped: false,
            actor: auth.user.username,
            ip: getClientIp(c),
            userAgent: c.req.header('user-agent'),
          })
          .catch(() => {});
      }
      const [refreshed] = await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
      return c.json(formatTask(refreshed ?? task), 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/queue/reorder', async (c) => {
    const parsed = reorderSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid reorder payload' }, 400);
    }
    await taskService.reorderQueue(parsed.data.taskIds);
    return c.json({ ok: true });
  });

  router.get('/:id', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) {
      return c.json({ error: 'Task not found' }, 404);
    }

    // Best-effort bidirectional delta sync for released Codex tasks so turns written in
    // Codex Desktop while unlocked show up seamlessly when returning to cc-agent.
    if (externalService && task.harness === 'codex') {
      await Promise.race([
        externalService.syncReleasedTaskDelta(task).catch(() => 0),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }

    const rawEventsLimit = c.req.query('eventsLimit');
    const includeSupervisor = c.req.query('includeSupervisor') === '1';
    const includePayloads = c.req.query('includePayloads') === '1';
    const mobileCompact = c.req.query('mobile') === '1';
    const dynamicDialogueTail = rawEventsLimit === undefined;
    let eventsLimit = 120;
    if (rawEventsLimit !== undefined) {
      const parsedLimit = Number(rawEventsLimit);
      if (Number.isFinite(parsedLimit)) {
        eventsLimit = parsedLimit <= 0 ? 0 : Math.max(10, Math.min(500, Math.floor(parsedLimit)));
      }
    }

    const taskSessions = await db
      .select({
        id: sessions.id,
        taskId: sessions.taskId,
        hostId: sessions.hostId,
        harness: sessions.harness,
        channelId: sessions.channelId,
        role: sessions.role,
        model: sessions.model,
        effort: sessions.effort,
        permissionLevel: sessions.permissionLevel,
        externalThreadId: sessions.externalThreadId,
        status: sessions.status,
        parentSessionId: sessions.parentSessionId,
        handoffSummary: includePayloads
          ? sessions.handoffSummary
          : sql<string | null>`NULL`,
        lastSeenEventSeq: sessions.lastSeenEventSeq,
        tokenUsageJson: sessions.tokenUsageJson,
        startedAt: sessions.startedAt,
        endedAt: sessions.endedAt,
      })
      .from(sessions)
      .where(eq(sessions.taskId, id))
      .orderBy(asc(sessions.startedAt));
    const supFilter = resolveTaskSupervisorFilter(task, taskSessions, includeSupervisor);

    const [
      wireEventsRes,
      turnIndexRes,
      taskApprovals,
      comments,
      taskArtifacts,
      switches,
      queueSnapshot,
      checkpoints,
      handoffOverview,
    ] = await Promise.all([
      loadTaskDetailWireEvents(db, id, task.harness, {
        eventsLimit,
        dynamicDialogueTail,
        mobileCompact,
        excludeSessionIds: supFilter.excludeSessionIds,
        keepErrorSessionIds: supFilter.keepErrorSessionIds,
      }),
      buildTaskTurnIndexAndSupervisorSummary(
        db,
        task,
        supFilter.supervisorSessions,
        supFilter.supervisorSessionIds,
      ),
      db.select().from(approvals).where(eq(approvals.taskId, id)).orderBy(desc(approvals.requestedAt)),
      db.select().from(diffComments).where(eq(diffComments.taskId, id)).orderBy(asc(diffComments.createdAt)),
      db
        .select({
          id: artifacts.id,
          taskId: artifacts.taskId,
          sessionId: artifacts.sessionId,
          kind: artifacts.kind,
          title: artifacts.title,
          filePath: artifacts.filePath,
          mimeType: artifacts.mimeType,
          contentText: includePayloads
            ? artifacts.contentText
            : sql<string | null>`CASE WHEN ${artifacts.kind} = 'image' THEN ${artifacts.contentText} ELSE NULL END`,
          metaJson: artifacts.metaJson,
          createdAt: artifacts.createdAt,
        })
        .from(artifacts)
        .where(eq(artifacts.taskId, id))
        .orderBy(desc(artifacts.createdAt)),
      db
        .select({
          id: executorSwitches.id,
          taskId: executorSwitches.taskId,
          fromSessionId: executorSwitches.fromSessionId,
          toSessionId: executorSwitches.toSessionId,
          fromHarness: executorSwitches.fromHarness,
          toHarness: executorSwitches.toHarness,
          fromChannelId: executorSwitches.fromChannelId,
          toChannelId: executorSwitches.toChannelId,
          reason: executorSwitches.reason,
          handoffMarkdown: includePayloads
            ? executorSwitches.handoffMarkdown
            : sql<string>`''`,
          createdAt: executorSwitches.createdAt,
        })
        .from(executorSwitches)
        .where(eq(executorSwitches.taskId, id))
        .orderBy(asc(executorSwitches.createdAt)),
      sessionService
        ? sessionService.getQueueSnapshot(id)
        : Promise.resolve({ items: [], paused: false, queueRevision: 0 }),
      sessionService ? sessionService.listCheckpoints(id) : Promise.resolve([]),
      mcpService ? mcpService.getTaskHandoffOverview(id) : Promise.resolve(null),
    ]);

    const { pageEvents, hasMoreEvents, totalEvents } = wireEventsRes;
    const canLoadExternalHistory = Boolean(externalService?.canTaskHaveEarlierExternalHistory(task));
    const nextCursor =
      hasMoreEvents && pageEvents.length > 0
        ? `ev:${pageEvents[0]!.id}`
        : canLoadExternalHistory
          ? 'ext:initial'
          : null;
    const overviewFirst =
      handoffOverview &&
      Array.isArray(handoffOverview.asSource) &&
      handoffOverview.asSource[0] &&
      typeof handoffOverview.asSource[0] === 'object'
        ? (handoffOverview.asSource[0] as Record<string, unknown>)
        : null;
    let acceptance = overviewFirst ? acceptanceSummaryFromHandoffOverview(overviewFirst) : null;
    if (!acceptance) {
      const fallbackMap = await loadAcceptanceSummariesByTaskIds(db, [task]);
      acceptance = fallbackMap.get(task.id) ?? null;
    }

    const wirePageEvents = includePayloads
      ? pageEvents
      : externalizeTaskEventAttachments(id, pageEvents);

    return c.json({
      task: formatTask(task, acceptance),
      sessions: taskSessions,
      events: wirePageEvents,
      eventsPagination: {
        hasMore: Boolean(nextCursor),
        nextCursor,
        totalEvents,
        historyTruncatedByHost: false,
      },
      turnIndex: turnIndexRes.turnIndex,
      supervisorSummary: turnIndexRes.supervisorSummary,
      approvals: taskApprovals,
      comments,
      artifacts: taskArtifacts,
      switches,
      queueItems: queueSnapshot.items,
      queueRevision: queueSnapshot.queueRevision,
      checkpoints,
      ...(handoffOverview ? { handoffOverview } : {}),
    });
  });

  router.get('/:id/history', async (c) => {
    const id = c.req.param('id');
    const before = c.req.query('before')?.trim() || '';
    const after = c.req.query('after')?.trim() || '';
    const anchor = c.req.query('anchor')?.trim() || '';
    const includeSupervisor = c.req.query('includeSupervisor') === '1';
    const rawLimit = Number(c.req.query('limit') ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(10, Math.min(320, Math.floor(rawLimit))) : 80;
    const rawMinTurns = Number(c.req.query('minTurns') ?? 0);
    const minTurns =
      Number.isFinite(rawMinTurns) && rawMinTurns > 0 ? Math.min(20, Math.floor(rawMinTurns)) : 0;
    const rawMaxBytes = c.req.query('maxBytes');
    const parsedMaxBytes = rawMaxBytes !== undefined ? Number(rawMaxBytes) : undefined;
    const maxBytes =
      Number.isFinite(parsedMaxBytes) && parsedMaxBytes! > 0 ? Math.floor(parsedMaxBytes!) : undefined;

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) {
      return c.json({ error: 'Task not found' }, 404);
    }

    if (before.startsWith('ext:')) {
      if (!externalService) {
        return c.json({
          kind: 'imported' as const,
          messages: [],
          hasMore: false,
          nextCursor: null,
          historyTruncatedByHost: false,
        });
      }
      const extCursor = before.slice(4) || 'initial';
      const extRes = await externalService.getTaskPreTakeoverHistory(task, {
        before: extCursor,
        limit,
        maxBytes,
      });
      return c.json({
        kind: 'imported' as const,
        messages: extRes.messages,
        hasMore: extRes.hasMore,
        nextCursor: extRes.nextCursor ? `ext:${extRes.nextCursor}` : null,
        historyTruncatedByHost: extRes.historyTruncatedByHost,
      });
    }

    const taskSessions = await db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, id))
      .orderBy(asc(sessions.startedAt));
    const supFilter = resolveTaskSupervisorFilter(task, taskSessions, includeSupervisor);
    const canLoadExternalHistory = Boolean(externalService?.canTaskHaveEarlierExternalHistory(task));

    // Anchor jump mode (`anchor=ev:<eventId>` or `anchor=<eventId>`) for instant turn-directory jump
    if (anchor) {
      const targetId = anchor.startsWith('ev:') ? anchor.slice(3) : anchor;
      const [targetRow] = await db
        .select({
          id: hostEvents.id,
          seq: hostEvents.seq,
          createdAt: hostEvents.createdAt,
        })
        .from(hostEvents)
        .where(and(eq(hostEvents.taskId, id), eq(hostEvents.id, targetId)))
        .limit(1);

      if (!targetRow) {
        return c.json({ error: 'Anchor event not found' }, 404);
      }

      const targetTs =
        targetRow.createdAt instanceof Date
          ? targetRow.createdAt
          : new Date(String(targetRow.createdAt));
      const windowStart = new Date(targetTs.getTime() - 5_000);

      const [forwardRows, earlierProbe, readySeqMap] = await Promise.all([
        db
          .select()
          .from(hostEvents)
          .where(and(eq(hostEvents.taskId, id), gte(hostEvents.createdAt, windowStart)))
          .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq))
          .limit(EVENT_KEYSET_BATCH_SIZE),
        db
          .select({ id: hostEvents.id })
          .from(hostEvents)
          .where(and(eq(hostEvents.taskId, id), lt(hostEvents.createdAt, windowStart)))
          .limit(1),
        fetchTaskReadySeqMap(db, id, task.harness),
      ]);

      const ordered = sortAndFilterTaskEvents(forwardRows, task.harness, {
        excludeSessionIds: supFilter.excludeSessionIds,
        keepErrorSessionIds: supFilter.keepErrorSessionIds,
        readySeqBySessionOverride: readySeqMap,
      });
      const coalesced = coalesceTaskEventsForWire(ordered, { compactUsage: true });
      const targetSeq = Number(targetRow.seq);
      let targetIdx = coalesced.findIndex((e) => e.id === targetId);
      if (targetIdx < 0 && targetSeq > 0) {
        targetIdx = coalesced.findIndex((e) => e.seq >= targetSeq);
      }
      if (targetIdx < 0) targetIdx = 0;

      // Slice forward covering ~4 user turns (min `limit` wire events, max 280 wire events)
      const desiredTurns = Math.max(3, minTurns || 4);
      let sliceEnd = targetIdx;
      let seenTurns = 0;
      while (sliceEnd < coalesced.length && sliceEnd - targetIdx < 280) {
        const ev = coalesced[sliceEnd]!;
        if (sliceEnd > targetIdx && isRealUserWireEvent(ev)) {
          seenTurns++;
          if (seenTurns >= desiredTurns && sliceEnd - targetIdx >= Math.min(limit, 40)) {
            break;
          }
        }
        sliceEnd++;
      }
      if (sliceEnd <= targetIdx) {
        sliceEnd = Math.min(coalesced.length, targetIdx + Math.max(20, limit));
      }

      const page = coalesced.slice(targetIdx, sliceEnd);
      const hasMoreLiveBefore = targetIdx > 0 || earlierProbe.length > 0;
      const hasGapAfter =
        sliceEnd < coalesced.length || forwardRows.length === EVENT_KEYSET_BATCH_SIZE;
      const gapAfterCursor =
        sliceEnd < coalesced.length
          ? `ev:${coalesced[sliceEnd]!.id}`
          : page.length > 0
            ? `ev:${page[page.length - 1]!.id}`
            : null;
      const nextCursor =
        hasMoreLiveBefore && page.length > 0
          ? `ev:${page[0]!.id}`
          : canLoadExternalHistory
            ? 'ext:initial'
            : null;

      return c.json({
        kind: 'events' as const,
        mode: 'anchor' as const,
        anchorEventId: coalesced[targetIdx]?.id ?? targetId,
        events: externalizeTaskEventAttachments(id, page),
        hasMore: Boolean(nextCursor),
        nextCursor,
        hasGapAfter,
        gapAfterCursor: hasGapAfter ? gapAfterCursor : null,
        totalEvents: coalesced.length,
        historyTruncatedByHost: false,
      });
    }

    const anchorId = before.startsWith('ev:') ? before.slice(3) : before;
    const afterId = after.startsWith('ev:') ? after.slice(3) : after;

    let anchorRow: (TaskEventCursorKey & { id: string }) | null = null;
    if (anchorId) {
      const [found] = await db
        .select({
          id: hostEvents.id,
          createdAt: hostEvents.createdAt,
          seq: hostEvents.seq,
        })
        .from(hostEvents)
        .where(and(eq(hostEvents.taskId, id), eq(hostEvents.id, anchorId)))
        .limit(1);
      if (found) anchorRow = found;
    }

    if (anchorId && !anchorRow) {
      // Unknown cursor must never be mistaken for reaching the start (which would jump to external history).
      const totalEvents = await getBoundedTotalWireEvents(db, id, task.harness, {
        excludeSessionIds: supFilter.excludeSessionIds,
        keepErrorSessionIds: supFilter.keepErrorSessionIds,
      });
      return c.json({
        kind: 'events' as const,
        events: [],
        hasMore: false,
        nextCursor: null,
        totalEvents: totalEvents ?? 0,
        historyTruncatedByHost: false,
      });
    }

    if (!anchorRow && !afterId && minTurns === 0) {
      const tailRes = await loadTaskDetailWireEvents(db, id, task.harness, {
        eventsLimit: limit,
        dynamicDialogueTail: false,
        excludeSessionIds: supFilter.excludeSessionIds,
        keepErrorSessionIds: supFilter.keepErrorSessionIds,
      });
      const nextCursor =
        tailRes.hasMoreEvents && tailRes.pageEvents.length > 0
          ? `ev:${tailRes.pageEvents[0]!.id}`
          : canLoadExternalHistory
            ? 'ext:initial'
            : null;
      return c.json({
        kind: 'events' as const,
        events: externalizeTaskEventAttachments(id, tailRes.pageEvents),
        hasMore: Boolean(nextCursor),
        nextCursor,
        gapFilled: false,
        totalEvents: tailRes.totalEvents,
        historyTruncatedByHost: false,
      });
    }

    const rawBudget =
      minTurns > 0 || Boolean(afterId)
        ? EVENT_KEYSET_BATCH_SIZE * 8
        : Math.min(12_000, Math.max(4_000, limit * 60));

    let rawAsc: Array<typeof hostEvents.$inferSelect> = [];
    let cursorKey: TaskEventCursorKey | null = anchorRow;
    let reachedBeginning = false;
    let readySeqMap: Map<string, number> | undefined;
    let allWireEvents: WireTaskEvent[] = [];
    let rawIdToWireIndex = new Map<string, number>();

    while (rawAsc.length < rawBudget && !reachedBeginning) {
      const chunkLimit = Math.min(
        rawBudget - rawAsc.length,
        minTurns > 0 || Boolean(afterId)
          ? EVENT_KEYSET_BATCH_SIZE
          : Math.max(1000, limit * 20),
      );
      const whereClause: SQL | undefined = cursorKey
        ? buildTaskEventBeforeCondition(id, cursorKey)
        : eq(hostEvents.taskId, id);

      const rowsDesc: Array<typeof hostEvents.$inferSelect> = await db
        .select()
        .from(hostEvents)
        .where(whereClause)
        .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
        .limit(chunkLimit);

      if (rowsDesc.length === 0) {
        reachedBeginning = true;
        break;
      }
      if (rowsDesc.length < chunkLimit) {
        reachedBeginning = true;
      }
      const batchAsc = rowsDesc.reverse();
      rawAsc = rawAsc.length === 0 ? batchAsc : [...batchAsc, ...rawAsc];
      cursorKey = rawAsc[0]!;

      if (!reachedBeginning && !readySeqMap) {
        readySeqMap = await fetchTaskReadySeqMap(db, id, task.harness);
      }

      const ordered = sortAndFilterTaskEvents(rawAsc, task.harness, {
        excludeSessionIds: supFilter.excludeSessionIds,
        keepErrorSessionIds: supFilter.keepErrorSessionIds,
        readySeqBySessionOverride: readySeqMap,
      });
      rawIdToWireIndex = new Map<string, number>();
      allWireEvents = coalesceTaskEventsForWire(ordered, {
        compactUsage: true,
        rawIdToWireIndex,
      });

      if (reachedBeginning) break;

      const curEnd = allWireEvents.length;
      if (afterId) {
        const afterFoundIdx =
          allWireEvents.findIndex((e) => e.id === afterId) >= 0
            ? allWireEvents.findIndex((e) => e.id === afterId)
            : (rawIdToWireIndex.get(afterId) ?? -1);
        if (afterFoundIdx >= 0 && afterFoundIdx < curEnd && curEnd - afterFoundIdx <= 480) {
          break;
        }
      }

      if (minTurns > 0) {
        const { startIdx, turnCount } = computeDynamicDialogueStartIdx(
          allWireEvents,
          minTurns,
          limit,
          480,
          curEnd,
        );
        const satisfied =
          (turnCount >= minTurns && curEnd - startIdx >= limit) ||
          curEnd - startIdx >= 480;
        if (
          satisfied &&
          startIdx > 0 &&
          (hasRealUserBoundaryBefore(allWireEvents, startIdx) || startIdx >= 12)
        ) {
          break;
        }
      } else {
        const tentativeStart = Math.max(0, curEnd - limit);
        if (
          curEnd > limit + 1 &&
          (hasRealUserBoundaryBefore(allWireEvents, tentativeStart) || tentativeStart >= 24)
        ) {
          break;
        }
      }
    }

    let olderBeyondBudget = false;
    if (!reachedBeginning && rawAsc[0]) {
      const olderProbe = await db
        .select({ id: hostEvents.id })
        .from(hostEvents)
        .where(buildTaskEventBeforeCondition(id, rawAsc[0]))
        .limit(1);
      olderBeyondBudget = olderProbe.length > 0;
    }

    const safeAnchorEnd = allWireEvents.length;
    let sliceStart =
      minTurns > 0
        ? computeDynamicDialogueStartIdx(allWireEvents, minTurns, limit, 480, safeAnchorEnd).startIdx
        : Math.max(0, safeAnchorEnd - limit);

    let gapFilled = false;
    if (afterId) {
      let afterIdx = allWireEvents.findIndex((e) => e.id === afterId);
      if (afterIdx < 0) {
        afterIdx = rawIdToWireIndex.get(afterId) ?? -1;
      }
      if (afterIdx >= 0 && afterIdx < safeAnchorEnd && sliceStart <= afterIdx + 1) {
        sliceStart = afterIdx + 1;
        gapFilled = true;
      }
    }

    const page = allWireEvents.slice(sliceStart, safeAnchorEnd);
    const hasMoreLive = olderBeyondBudget || sliceStart > 0;
    const nextCursorEventId =
      page.length > 0 ? page[0]!.id : hasMoreLive ? (rawAsc[0]?.id ?? null) : null;
    const nextCursor =
      hasMoreLive && nextCursorEventId
        ? `ev:${nextCursorEventId}`
        : canLoadExternalHistory
          ? 'ext:initial'
          : null;
    const exactTotal = await getBoundedTotalWireEvents(db, id, task.harness, {
      excludeSessionIds: supFilter.excludeSessionIds,
      keepErrorSessionIds: supFilter.keepErrorSessionIds,
    });

    return c.json({
      kind: 'events' as const,
      events: externalizeTaskEventAttachments(id, page),
      hasMore: Boolean(nextCursor),
      nextCursor,
      gapFilled,
      totalEvents:
        exactTotal ??
        (olderBeyondBudget
          ? Math.max(allWireEvents.length, page.length + 1)
          : allWireEvents.length),
      historyTruncatedByHost: false,
    });
  });

  router.get('/:id/events/:eventId/attachments/:attIdx', async (c) => {
    const id = c.req.param('id');
    const eventId = c.req.param('eventId');
    const attIdx = Number(c.req.param('attIdx'));
    if (!Number.isInteger(attIdx) || attIdx < 0) {
      return c.json({ error: 'Invalid attachment index' }, 400);
    }
    const [row] = await db
      .select({ payloadJson: hostEvents.payloadJson })
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, id), eq(hostEvents.id, eventId)))
      .limit(1);
    if (!row || !row.payloadJson || typeof row.payloadJson !== 'object') {
      return c.json({ error: 'Event attachment not found' }, 404);
    }
    const payload = row.payloadJson as Record<string, unknown>;
    const list = Array.isArray(payload.attachments) ? payload.attachments : [];
    const att = list[attIdx];
    if (!att || typeof att !== 'object') {
      return c.json({ error: 'Event attachment not found' }, 404);
    }
    const attRec = att as Record<string, unknown>;
    const dataUrl = typeof attRec.dataUrl === 'string' ? attRec.dataUrl : '';
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl);
    if (!match) {
      return c.json({ error: 'Attachment is not an inline image' }, 404);
    }
    const fileName =
      typeof attRec.name === 'string' && attRec.name.trim() ? attRec.name.trim() : 'attachment.png';
    const resp = buildRawImageResponse({
      path: fileName,
      content: match[2]!,
      isBase64: true,
      mimeType: match[1]!,
    });
    if (!resp) {
      return c.json({ error: 'Unsupported image attachment type' }, 415);
    }
    return resp;
  });

  router.get('/:id/search', async (c) => {
    const id = c.req.param('id');
    const q = c.req.query('q')?.trim() ?? '';
    const rawLimit = Number(c.req.query('limit') ?? 40);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 40;
    const includeSupervisor = c.req.query('includeSupervisor') === '1';

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) {
      return c.json({ error: 'Task not found' }, 404);
    }
    if (!q) {
      return c.json({ items: [] as TaskSearchHitItem[], totalMatches: 0 });
    }

    const taskSessions = await db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, id))
      .orderBy(asc(sessions.startedAt));
    const supFilter = resolveTaskSupervisorFilter(task, taskSessions, includeSupervisor);

    const [msgRows, readySeqMap] = await Promise.all([
      db
        .select({
          id: hostEvents.id,
          seq: hostEvents.seq,
          sessionId: hostEvents.sessionId,
          createdAt: hostEvents.createdAt,
          role: sql<string | null>`${hostEvents.payloadJson}->>'role'`,
          delta: sql<string | null>`${hostEvents.payloadJson}->>'delta'`,
          itemId: sql<string | null>`${hostEvents.payloadJson}->>'itemId'`,
          phase: sql<string | null>`${hostEvents.payloadJson}->>'phase'`,
          text: sql<string | null>`LEFT(${hostEvents.payloadJson}->>'text', 32000)`,
        })
        .from(hostEvents)
        .where(and(eq(hostEvents.taskId, id), eq(hostEvents.eventType, 'message')))
        .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq)),
      fetchTaskReadySeqMap(db, id, task.harness),
    ]);

    interface SearchableDialogueMsg {
      id: string;
      role: 'user' | 'assistant';
      text: string;
      timestamp: string;
      turnId: string | null;
      turnNumber: number | null;
      source: 'live' | 'imported';
      sessionId: string | null;
      seq: number;
      delta: boolean;
      itemId: string | null;
      phase: string | null;
    }

    const dialogue: SearchableDialogueMsg[] = [];
    let currentTurnId: string | null = null;
    let currentTurnNumber = 0;

    const sr =
      task.sourceRefJson && typeof task.sourceRefJson === 'object'
        ? (task.sourceRefJson as Record<string, unknown>)
        : null;
    const importedRaw = Array.isArray(sr?.importedMessages) ? sr!.importedMessages : [];
    for (let i = 0; i < importedRaw.length; i++) {
      const m = importedRaw[i];
      if (!m || typeof m !== 'object') continue;
      const rec = m as Record<string, unknown>;
      const role = rec.role === 'user' ? 'user' : 'assistant';
      const rawText = typeof rec.text === 'string' ? rec.text : '';
      const rawImpId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : String(i);
      const msgId = rawImpId.startsWith('hist-m-') ? rawImpId : `hist-m-${rawImpId}`;
      const ts =
        typeof rec.timestamp === 'string' && rec.timestamp
          ? rec.timestamp
          : task.createdAt instanceof Date
            ? task.createdAt.toISOString()
            : String(task.createdAt);
      if (role === 'user') {
        const unwrapped = unwrapRealUserPromptText(rawText);
        if (!unwrapped) continue;
        const cleaned = cleanUserPromptDisplayText(unwrapped);
        currentTurnNumber++;
        currentTurnId = msgId;
        dialogue.push({
          id: msgId,
          role: 'user',
          text: cleaned,
          timestamp: ts,
          turnId: currentTurnId,
          turnNumber: currentTurnNumber,
          source: 'imported',
          sessionId: null,
          seq: -(importedRaw.length - i),
          delta: false,
          itemId: null,
          phase: null,
        });
      } else if (rawText.trim()) {
        dialogue.push({
          id: msgId,
          role: 'assistant',
          text: rawText,
          timestamp: ts,
          turnId: currentTurnId,
          turnNumber: currentTurnNumber > 0 ? currentTurnNumber : null,
          source: 'imported',
          sessionId: null,
          seq: -(importedRaw.length - i),
          delta: false,
          itemId: null,
          phase: null,
        });
      }
    }

    for (const row of msgRows) {
      if (row.sessionId && supFilter.excludeSessionIds.has(row.sessionId)) continue;
      const seqNum = Number(row.seq);
      if (seqNum > 0 && row.sessionId) {
        const readySeq = readySeqMap.get(row.sessionId);
        if (readySeq !== undefined && seqNum < readySeq) continue;
      }
      const role = row.role === 'user' ? 'user' : 'assistant';
      const rawText = row.text ?? '';
      const ts = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
      const isDelta = row.delta === 'true';

      if (role === 'user') {
        const unwrapped = unwrapRealUserPromptText(rawText);
        if (!unwrapped) continue;
        const cleaned = cleanUserPromptDisplayText(unwrapped);
        currentTurnNumber++;
        currentTurnId = row.id;
        dialogue.push({
          id: row.id,
          role: 'user',
          text: cleaned,
          timestamp: ts,
          turnId: currentTurnId,
          turnNumber: currentTurnNumber,
          source: 'live',
          sessionId: row.sessionId,
          seq: seqNum,
          delta: false,
          itemId: null,
          phase: null,
        });
        continue;
      }

      const prev = dialogue[dialogue.length - 1];
      const itemId = row.itemId?.trim() || null;
      const phase = row.phase?.trim() || null;
      if (
        prev &&
        prev.source === 'live' &&
        prev.role === 'assistant' &&
        prev.sessionId === row.sessionId &&
        ((prev.seq > 0 && seqNum > 0) || (prev.seq <= 0 && seqNum <= 0)) &&
        isDelta &&
        (!prev.itemId || !itemId || prev.itemId === itemId) &&
        (!prev.phase || !phase || prev.phase === phase)
      ) {
        if (prev.text.length < 64_000) {
          prev.text += rawText;
        }
        prev.seq = seqNum;
        if (itemId) prev.itemId = itemId;
        if (phase) prev.phase = phase;
        continue;
      }

      dialogue.push({
        id: row.id,
        role: 'assistant',
        text: rawText,
        timestamp: ts,
        turnId: currentTurnId,
        turnNumber: currentTurnNumber > 0 ? currentTurnNumber : null,
        source: 'live',
        sessionId: row.sessionId,
        seq: seqNum,
        delta: isDelta,
        itemId,
        phase,
      });
    }

    const needle = q.toLowerCase();
    const hits: TaskSearchHitItem[] = [];
    let totalMatches = 0;

    for (const msg of dialogue) {
      if (!msg.text) continue;
      const hay = msg.text.toLowerCase();
      const hitPos = hay.indexOf(needle);
      if (hitPos < 0) continue;
      totalMatches++;
      if (hits.length >= limit) continue;

      const compact = msg.text.replace(/\s+/g, ' ');
      const compactLower = compact.toLowerCase();
      const cIdx = Math.max(0, compactLower.indexOf(needle));
      const start = Math.max(0, cIdx - 42);
      const end = Math.min(compact.length, cIdx + needle.length + 78);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < compact.length ? '…' : '';

      hits.push({
        id: msg.id,
        role: msg.role,
        snippet: `${prefix}${compact.slice(start, end)}${suffix}`,
        timestamp: msg.timestamp,
        turnId: msg.turnId,
        turnNumber: msg.turnNumber,
        source: msg.source,
      });
    }

    return c.json({ items: hits, totalMatches });
  });

  router.get('/:id/supervisor-events', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) {
      return c.json({ error: 'Task not found' }, 404);
    }

    const [taskSessions, notes] = await Promise.all([
      db.select().from(sessions).where(eq(sessions.taskId, id)).orderBy(asc(sessions.startedAt)),
      db.select().from(supervisorNotes).where(eq(supervisorNotes.taskId, id)).orderBy(desc(supervisorNotes.createdAt)),
    ]);

    const supSessions = taskSessions.filter((s) => s.role === 'supervisor');
    if (supSessions.length === 0) {
      return c.json({ sessions: [], items: [], notes });
    }

    const supById = new Map(supSessions.map((s) => [s.id, s]));
    const supIds = supSessions.map((s) => s.id);
    const rawEvents = await db
      .select()
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, id), inArray(hostEvents.sessionId, supIds)))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));

    const ordered = sortAndFilterTaskEvents(rawEvents, task.harness);
    const coalesced = coalesceTaskEventsForWire(ordered, { compactUsage: true });

    interface SupervisorInspectionEntry {
      id: string;
      sessionId: string;
      wakeAt: string;
      reason: string;
      note?: string;
      replyText: string;
      toolCount: number;
      errorMessage?: string;
      harness: string;
      model: string;
      status: string;
    }

    const entries: SupervisorInspectionEntry[] = [];
    let current: SupervisorInspectionEntry | null = null;

    const ensureEntry = (ev: WireTaskEvent): SupervisorInspectionEntry => {
      if (current && current.sessionId === (ev.sessionId ?? '')) {
        return current;
      }
      const ses = ev.sessionId ? supById.get(ev.sessionId) : undefined;
      const created: SupervisorInspectionEntry = {
        id: ev.id,
        sessionId: ev.sessionId ?? '',
        wakeAt: ev.createdAt,
        reason: 'periodic',
        replyText: '',
        toolCount: 0,
        harness: ses?.harness ?? task.harness,
        model: ses?.model ?? task.model,
        status: ses?.status ?? 'ended',
      };
      entries.push(created);
      current = created;
      return created;
    };

    for (const ev of coalesced) {
      const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : {};
      if (ev.eventType === 'message' && p.role === 'user') {
        const rawText = typeof p.text === 'string' ? p.text : '';
        const reasonMatch = rawText.match(/\[SUPERVISOR_WAKE\]\s*reason=([a-z0-9_-]+)/i);
        const noteMatch = rawText.match(/\bnote="([^"]+)"/i);
        const ses = ev.sessionId ? supById.get(ev.sessionId) : undefined;
        current = {
          id: ev.id,
          sessionId: ev.sessionId ?? '',
          wakeAt: ev.createdAt,
          reason: reasonMatch?.[1] ?? 'periodic',
          ...(noteMatch?.[1] ? { note: noteMatch[1] } : {}),
          replyText: '',
          toolCount: 0,
          harness: ses?.harness ?? task.harness,
          model: ses?.model ?? task.model,
          status: ses?.status ?? 'ended',
        };
        entries.push(current);
      } else if (ev.eventType === 'message' && p.role !== 'user') {
        const text = typeof p.text === 'string' ? p.text.trim() : '';
        if (!text) continue;
        const entry = ensureEntry(ev);
        entry.replyText = entry.replyText ? `${entry.replyText}\n\n${text}` : text;
      } else if (ev.eventType === 'tool_call') {
        const entry = ensureEntry(ev);
        entry.toolCount++;
      } else if (ev.eventType === 'error' && p.willRetry !== true && p.will_retry !== true) {
        const entry = ensureEntry(ev);
        const errMsg =
          typeof p.message === 'string'
            ? p.message
            : typeof p.error === 'string'
              ? p.error
              : '督导巡检执行异常';
        entry.errorMessage = errMsg;
      }
    }

    return c.json({
      sessions: supSessions,
      items: entries.reverse(),
      notes,
    });
  });

  router.get('/:id/events/:seq/detail', async (c) => {
    const id = c.req.param('id');
    const seqNum = Number(c.req.param('seq'));
    if (!Number.isFinite(seqNum)) {
      return c.json({ error: 'Invalid event sequence number' }, 400);
    }

    const [row] = await db
      .select()
      .from(hostEvents)
      .where(and(eq(hostEvents.taskId, id), eq(hostEvents.seq, seqNum)))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Event not found' }, 404);
    }
    return c.json(buildLazyEventDetail(row));
  });

  router.patch('/:id/lifecycle', async (c) => {
    const id = c.req.param('id');
    const parsed = patchTaskLifecycleSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid lifecycle payload', details: parsed.error.flatten() }, 400);
    }

    const receipt = await db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).for('update');
      if (!task) return null;

      const updates: Partial<typeof tasks.$inferInsert> = {};
      const protectResident = isResidentEvolutionTask(task) && !parsed.data.forceResidentOverride;
      const lifecycle = parsed.data.lifecycleState;
      const lifecycleChanged = lifecycle !== undefined && lifecycle !== task.lifecycleState
        && !(protectResident && lifecycle === 'settled');
      const settled = lifecycleChanged && lifecycle === 'settled';
      if (lifecycleChanged) updates.lifecycleState = lifecycle;
      const restoring = lifecycle === 'active' && (lifecycleChanged || task.archivedAt !== null);
      if (restoring) {
        updates.archivedAt = null;
        updates.updatedAt = new Date();
      }

      const pinned = parsed.data.pinned;
      const canUnpin = pinned === false && !protectResident;
      if (pinned === true && !task.pinnedAt) updates.pinnedAt = new Date();
      if (canUnpin && task.pinnedAt) updates.pinnedAt = null;
      const pinOrder = parsed.data.pinOrder !== undefined ? parsed.data.pinOrder : canUnpin ? null : undefined;
      if (pinOrder !== undefined && pinOrder !== task.pinOrder) updates.pinOrder = pinOrder;

      const shouldNotify = Object.keys(updates).length > 0;
      if (parsed.data.markVisited) {
        // Marking a thread read clears unread without reordering it.
        updates.lastVisitedAt = new Date();
      }
      if (!Object.keys(updates).length) return { task, updated: task, settled, shouldNotify };
      const [updated] = await tx.update(tasks).set(updates).where(eq(tasks.id, id)).returning();
      return { task, updated, settled, shouldNotify };
    });
    if (!receipt) return c.json({ error: 'Task not found' }, 404);
    const { task, updated, settled, shouldNotify } = receipt;

    if (settled && sessionService) {
      if (task.status === 'running') {
        await sessionService.interruptTask(task, c.get('auth').user.username).catch(() => {});
      }
      void sessionService
        .releaseTaskSession(task, c.get('auth').user.username, 'task_settled', getClientIp(c), c.req.header('user-agent'))
        .catch(() => {});
    }
    if (settled && automationScheduler && task.watchdogEnabled) {
      await automationScheduler
        .syncTaskWatchdog(id, {
          enabled: false,
          actor: c.get('auth').user.username,
          ip: getClientIp(c),
          userAgent: c.req.header('user-agent'),
        })
        .catch(() => {});
    }
    if (settled && learningService) {
      void learningService
        .scheduleAutoDistillationIfReady(id, { immediate: true, notifyResident: false })
        .catch(() => {});
    }

    // Settlement can also interrupt a turn or turn off its watchdog.
    const current = settled
      ? (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0] ?? updated
      : updated;
    if (shouldNotify) {
      taskService.notifyTaskUpdated(id, {
        lifecycleState: current.lifecycleState,
        pinnedAt: current.pinnedAt instanceof Date ? current.pinnedAt.toISOString() : current.pinnedAt,
        pinOrder: current.pinOrder,
      });
    }
    return c.json(formatTask(current));
  });

  router.patch('/:id/watchdog', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!automationScheduler) {
      return c.json({ error: 'AutomationScheduler is not configured' }, 503);
    }
    const parsed = patchWatchdogSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid watchdog payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await automationScheduler.syncTaskWatchdog(id, {
        enabled: parsed.data.enabled,
        prompt: parsed.data.prompt,
        cronExpr: parsed.data.cronExpr,
        reviveIfStopped: parsed.data.reviveNow ?? parsed.data.enabled,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      const [updated] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
      return c.json({ ...res, task: updated ? formatTask(updated) : null });
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 400);
    }
  });

  router.post('/:id/cancel', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    await db
      .update(tasks)
      .set({ status: 'cancelled', queuedOffline: false, updatedAt: new Date() })
      .where(eq(tasks.id, id));

    if (automationScheduler && task.watchdogEnabled) {
      await automationScheduler
        .syncTaskWatchdog(id, {
          enabled: false,
          actor: auth.user.username,
          ip: getClientIp(c),
          userAgent: c.req.header('user-agent'),
        })
        .catch(() => {});
    }

    if (sessionService) {
      void sessionService
        .releaseTaskSession(task, auth.user.username, 'task_cancelled', getClientIp(c), c.req.header('user-agent'))
        .catch(() => {});
    }

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'task.cancelled',
      targetType: 'task',
      targetId: id,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    void taskService.drainConcurrencyQueue(task.hostId).catch(() => {});

    return c.json({ ok: true, id, status: 'cancelled' });
  });

  router.get('/:id/diff', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const diff = await taskService.getDiff(task);
      return c.json(diff);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.get('/:id/files', async (c) => {
    const id = c.req.param('id');
    const subPath = c.req.query('path')?.trim();
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const items = await taskService.listFiles(task, subPath);
      return c.json({ items });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.get('/:id/file-content', async (c) => {
    const id = c.req.param('id');
    const relPath = c.req.query('path')?.trim();
    if (!relPath) return c.json({ error: 'path query param required' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const file = await taskService.readFile(task, relPath);
      return c.json(file);
    } catch (err) {
      const code = (err as { status?: number }).status;
      const status = code === 403 ? 403 : code === 404 ? 404 : code === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.get('/:id/file-raw', async (c) => {
    const id = c.req.param('id');
    const relPath = c.req.query('path')?.trim();
    if (!relPath) return c.json({ error: 'path query param required' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const file = await taskService.readFile(task, relPath);
      const imgResp = buildRawImageResponse(file);
      if (!imgResp) return c.json({ error: '仅支持图片文件预览' }, 415);
      return imgResp;
    } catch (err) {
      const code = (err as { status?: number }).status;
      const status = code === 403 ? 403 : code === 404 ? 404 : code === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.post('/:id/finish', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = finishSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid finish payload' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      const disposesWorktree =
        task.mode === 'worktree' &&
        (parsed.data.action === 'merge' ||
          parsed.data.action === 'merge_and_push' ||
          parsed.data.action === 'merge_push_deploy' ||
          parsed.data.action === 'discard');
      if (sessionService && disposesWorktree) {
        await sessionService
          .closeAllSessionsForTask(task.id, task.hostId, 'task_finished')
          .catch(() => {});
      }
      const res = await taskService.finishTask(
        task,
        parsed.data.action,
        parsed.data.commitMessage,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
        { deployCommand: parsed.data.deployCommand },
      );
      if (sessionService && !disposesWorktree) {
        void sessionService
          .releaseTaskSession(task, auth.user.username, 'task_finished', getClientIp(c), c.req.header('user-agent'))
          .catch(() => {});
      }
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/release-lock', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await sessionService.releaseTaskSession(
        task,
        auth.user.username,
        'user_requested',
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      const code = (err as { status?: number }).status;
      const status = code === 409 ? 409 : code === 503 ? 503 : 502;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.get('/:id/search-files', async (c) => {
    if (!sessionService) return c.json({ items: [] });
    const id = c.req.param('id');
    const q = c.req.query('q')?.trim() ?? '';
    const limit = Number(c.req.query('limit') ?? 20);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const items = await sessionService.searchFiles(task, q, Number.isFinite(limit) ? limit : 20);
      return c.json({ items });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.post('/:id/messages', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = sendMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid message payload' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      // Codex async secret replies separate the redacted visible prompt persisted/broadcast to clients
      // from the raw Host wire prompt (`wirePromptOverride`). Older clients that still send raw
      // `<send_user_message_question_reply>` XML are sanitized here as well.
      const sanitizedIncomingPrompt = sanitizeCodexQuestionReplySecrets(parsed.data.prompt);
      let visiblePromptBase = sanitizedIncomingPrompt.text;
      const wirePromptOverride =
        parsed.data.wirePromptOverride?.trim() ||
        (sanitizedIncomingPrompt.changed ? parsed.data.prompt : undefined);
      if (wirePromptOverride && visiblePromptBase !== wirePromptOverride) {
        for (const secret of collectCodexQuestionReplySecretAnswers(wirePromptOverride)) {
          if (secret) visiblePromptBase = visiblePromptBase.split(secret).join('••••••');
        }
      }

      const { steerIntent } = parsed.data;
      const msgGoalSlash = extractGoalSlashCommand(visiblePromptBase);
      const strippedPrompt =
        msgGoalSlash.invoked && msgGoalSlash.objective ? msgGoalSlash.objective : visiblePromptBase;
      if (steerIntent && (parsed.data.dispatchMode !== 'steer' || wirePromptOverride ||
          (parsed.data.targetHarness !== undefined && parsed.data.targetHarness !== task.harness) ||
          (parsed.data.targetChannelId !== undefined && parsed.data.targetChannelId !== (task.channelId ?? null)) ||
          requiresQueuedSteer(strippedPrompt, parsed.data.chips) ||
          requiresQueuedSteer(formatPromptWithChips(strippedPrompt, parsed.data.chips, task.harness as HarnessKind), parsed.data.chips))) {
        throw new QueueDispatchError('dispatch_rejected', '该消息不能按指定插队方式发送，草稿已保留');
      }

      const wantsMsgGoal = Boolean(
        parsed.data.goal?.enabled || (msgGoalSlash.invoked && msgGoalSlash.objective),
      );
      // Reject stale steering before registering a goal or review contract, then pin the same session for delivery.
      const steerSessionId = steerIntent && ((wantsMsgGoal && goalEngine) || (parsed.data.handoffContract && mcpService))
        ? (await sessionService.checkExplicitSteer(task, steerIntent)).id
        : undefined;

      let contractPromptSuffix = '';
      if (parsed.data.handoffContract && mcpService) {
        const armed = await mcpService.requestTaskAcceptance({
          sourceTaskId: task.id,
          reviewerTaskId: parsed.data.handoffContract.reviewerTaskId ?? undefined,
          reviewerHarness: parsed.data.handoffContract.reviewerHarness,
          reviewerModel: parsed.data.handoffContract.reviewerModel,
          summary: parsed.data.handoffContract.summary,
          criteria: parsed.data.handoffContract.criteria,
          disposalPolicy: parsed.data.handoffContract.disposalPolicy,
          deployCommand: parsed.data.handoffContract.deployCommand ?? undefined,
          maxRounds: parsed.data.handoffContract.maxRounds,
          triggerMode: 'on_turn_settle',
          actor: auth.user.username,
        });
        const revInfo = armed.reviewerTask as
          | { taskId?: string; title?: string; harness?: string }
          | undefined;
        const cInfo = armed.contract as
          | { id?: string; disposalPolicy?: string; maxRounds?: number }
          | undefined;
        if (revInfo?.taskId && cInfo?.id) {
          contractPromptSuffix =
            `\n\n[系统已登记完工验收契约 ${cInfo.id}：当你完成本轮任务并结束回合时，平台将自动把你的改动移交会话「${revInfo.title ?? revInfo.taskId}」(${revInfo.taskId}) 进行独立验收；通过后自动执行 ${cInfo.disposalPolicy ?? 'merge_push_deploy'}（未通过最多自动打回 ${cInfo.maxRounds ?? 5} 轮返工）。请专注完成实施与自测。]`;
        }
      }

      let activeTask = task;
      if (wantsMsgGoal && goalEngine) {
        const objectiveText =
          parsed.data.goal?.objective?.trim() ||
          msgGoalSlash.objective ||
          visiblePromptBase.trim();
        await goalEngine.configureGoal(activeTask.id, {
          action: 'arm',
          objective: objectiveText,
          acceptanceCriteria: parsed.data.goal?.acceptanceCriteria,
          verifyCommand: parsed.data.goal?.verifyCommand,
          maxIterations: parsed.data.goal?.maxIterations,
          autoRotateContext: parsed.data.goal?.autoRotateContext,
          contextRotatePercent: parsed.data.goal?.contextRotatePercent,
          completionPromise: parsed.data.goal?.completionPromise,
          reviveNow: false,
          actor: auth.user.username,
          ip: getClientIp(c),
          userAgent: c.req.header('user-agent'),
        });
        const [reloaded] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
        if (reloaded) activeTask = reloaded;
      }

      const effectiveRawPrompt = `${strippedPrompt}${contractPromptSuffix}`;
      if (steerIntent) {
        if (requiresQueuedSteer(effectiveRawPrompt, parsed.data.chips)) {
          throw new QueueDispatchError('dispatch_rejected', '该消息不能按指定插队方式发送，草稿已保留');
        }
        if (activeTask.harness !== task.harness || (activeTask.channelId ?? null) !== (task.channelId ?? null) ||
            activeTask.hostId !== task.hostId) {
          throw new QueueDispatchError('dispatch_rejected', '当前会话已切换，请核对后重试');
        }
        return c.json(await sessionService.steerMessage(
          activeTask,
          effectiveRawPrompt,
          parsed.data.attachments,
          parsed.data.chips,
          auth.user.username,
          getClientIp(c),
          c.req.header('user-agent'),
          parsed.data.collaborationMode,
          steerIntent,
          steerSessionId,
        ));
      }

      // Timing ①: explicit `/handoff [focus]` while running interrupts the active session & pauses Goal Mode first
      const explicitHandoffInv = extractHandoffSkillInvocation(effectiveRawPrompt, parsed.data.chips);
      let interruptedRunningForExplicitHandoff = false;
      if (
        explicitHandoffInv.invoked &&
        parsed.data.dispatchMode !== 'queue' &&
        activeTask.status === 'running'
      ) {
        const curGoal = activeTask.goalJson as TaskGoalContract | null | undefined;
        if (goalEngine && curGoal && (curGoal.status === 'active' || curGoal.status === 'verifying')) {
          await goalEngine
            .configureGoal(activeTask.id, {
              action: 'pause',
              actor: auth.user.username,
              ip: getClientIp(c),
              userAgent: c.req.header('user-agent'),
            })
            .catch(() => {});
        }
        await sessionService.interruptTask(activeTask, auth.user.username);
        const [reloadedAfterInterrupt] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
        if (reloadedAfterInterrupt) activeTask = reloadedAfterInterrupt;
        interruptedRunningForExplicitHandoff = true;
      }

      // Mid-thread cross-harness or cross-channel switch with 16k dynamic Portable Handoff + follow-up prompt
      const channelChanged =
        parsed.data.targetChannelId !== undefined &&
        (parsed.data.targetChannelId ?? null) !== (activeTask.channelId ?? null);
      const harnessChanged = Boolean(parsed.data.targetHarness && parsed.data.targetHarness !== activeTask.harness);
      if (harnessChanged || channelChanged) {
        const switched = await sessionService.switchExecutor(activeTask, taskService, {
          targetHarness: (parsed.data.targetHarness ?? activeTask.harness) as HarnessKind,
          targetChannelId:
            parsed.data.targetChannelId !== undefined ? parsed.data.targetChannelId : null,
          targetModel: parsed.data.targetModel,
          targetEffort: parsed.data.targetEffort,
          followUpPrompt: effectiveRawPrompt,
          attachments: parsed.data.attachments,
          chips: parsed.data.chips,
          collaborationMode: parsed.data.collaborationMode,
          reason: channelChanged ? '会话中途切换模型渠道' : '会话中途切换执行器',
          actor: auth.user.username,
          ip: getClientIp(c),
          userAgent: c.req.header('user-agent'),
        });
        return c.json({ ...switched, switched: true });
      }

      if (parsed.data.dispatchMode === 'queue') {
        if (wirePromptOverride) {
          return c.json(
            { error: '包含敏感回答的消息必须立即投递给 Host，不支持排队发送' },
            400,
          );
        }
        const queued = await sessionService.enqueueMessage(
          activeTask.id,
          effectiveRawPrompt,
          parsed.data.attachments,
          parsed.data.chips,
        );
        return c.json(queued, 202);
      }

      if (
        parsed.data.dispatchMode === 'steer' &&
        !interruptedRunningForExplicitHandoff &&
        !wirePromptOverride
      ) {
        const steered = await sessionService.steerMessage(
          activeTask,
          effectiveRawPrompt,
          parsed.data.attachments,
          parsed.data.chips,
          auth.user.username,
          getClientIp(c),
          c.req.header('user-agent'),
          parsed.data.collaborationMode,
        );
        return c.json(steered);
      }

      const composedPrompt = formatPromptWithChips(
        effectiveRawPrompt,
        parsed.data.chips,
        activeTask.harness as HarnessKind,
      );
      const wireOverrideWithSuffix = wirePromptOverride
        ? contractPromptSuffix && !wirePromptOverride.endsWith(contractPromptSuffix)
          ? `${wirePromptOverride}${contractPromptSuffix}`
          : wirePromptOverride
        : undefined;
      const res = await sessionService.sendMessage(
        activeTask,
        composedPrompt,
        parsed.data.attachments,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
        parsed.data.chips,
        parsed.data.collaborationMode,
        undefined,
        wireOverrideWithSuffix ? { wirePromptOverride: wireOverrideWithSuffix } : undefined,
      );
      return c.json(res);
    } catch (err) {
      if (err instanceof QueueDispatchError) {
        return c.json({ error: err.message, code: err.code }, err.code === 'delivery_unconfirmed' ? 504 : 409);
      }
      const classified = classifySessionError(err);
      return c.json({ error: classified.message }, classified.status);
    }
  });

  // Persistent follow-up queue management (M3 Section 3.3)
  router.get('/:id/queue', async (c) => {
    if (!sessionService) return c.json({ items: [], paused: false, queueRevision: 0 });
    const id = c.req.param('id');
    const snapshot = await sessionService.getQueueSnapshot(id);
    return c.json({
      items: snapshot.items,
      paused: snapshot.paused,
      queueRevision: snapshot.queueRevision,
    });
  });

  router.post('/:id/queue/reorder', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const parsed = z
      .object({
        orderedIds: z.array(z.string().min(1)).min(1).max(100),
        expectedRevision: z.number().int().nonnegative().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid queue reorder payload' }, 400);
    const res = await sessionService.reorderQueueItems(id, parsed.data.orderedIds, parsed.data.expectedRevision);
    if (res.conflict) return c.json({ ...res, error: '队列已有更新，请核对最新顺序' }, 409);
    return c.json(res);
  });

  router.post('/:id/queue/undo-remove', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const parsed = z.object({ removalId: z.string().uuid() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid queue removal receipt' }, 400);
    const result = await sessionService.undoQueueRemoval(c.req.param('id'), parsed.data.removalId);
    if (!result.restored) return c.json({ ...result, error: '该次移除已撤销、过期或不属于当前会话' }, 409);
    return c.json(result);
  });

  router.delete('/:id/queue', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const res = await sessionService.clearUserQueueItems(id);
    return c.json(res);
  });

  router.patch('/:id/queue/:itemId', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const itemId = c.req.param('itemId');
    const parsed = patchQueueItemSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid queue item update' }, 400);
    const res = await sessionService.updateQueueItem(id, itemId, parsed.data);
    if (res.conflict) return c.json({ ...res, error: res.conflict }, 409);
    return c.json(res);
  });

  router.delete('/:id/queue/:itemId', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const itemId = c.req.param('itemId');
    const res = await sessionService.deleteQueueItem(id, itemId);
    return c.json(res);
  });

  router.post('/:id/queue/:itemId/promote', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const itemId = c.req.param('itemId');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const parsed = z.object({
      expectedContent: queueItemContentSchema.optional(),
      intent: z.enum(['native_only', 'interrupt_and_resume', 'send_when_idle']).optional(),
    })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid queue item comparison' }, 400);
    try {
      const res = await sessionService.promoteQueueItem(
        task,
        itemId,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
        parsed.data.expectedContent,
        parsed.data.intent,
      );
      return c.json(res);
    } catch (err) {
      if (err instanceof QueueDispatchError) {
        return c.json({ error: err.message, code: err.code }, err.code === 'delivery_unconfirmed' ? 504 : 409);
      }
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/queue/:itemId/close-unconfirmed', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const result = await sessionService.closeUnconfirmedPromotion(
      c.req.param('id'), c.req.param('itemId'), c.get('auth').user.username,
    );
    if (!result.closed) return c.json({ ...result, error: '该条消息当前无法关闭待核对记录' }, 409);
    return c.json(result);
  });

  router.post('/:id/queue/resume', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await sessionService.resumePausedQueue(
        task,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      const classified = classifySessionError(err);
      return c.json({ error: classified.message }, classified.status);
    }
  });

  router.post('/:id/interrupt', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const curGoal = task.goalJson as TaskGoalContract | null | undefined;
    if (goalEngine && curGoal && (curGoal.status === 'active' || curGoal.status === 'verifying')) {
      await goalEngine
        .configureGoal(task.id, {
          action: 'pause',
          actor: auth.user.username,
          ip: getClientIp(c),
          userAgent: c.req.header('user-agent'),
        })
        .catch(() => {});
    }
    await sessionService.interruptTask(task, auth.user.username);
    return c.json({ ok: true });
  });

  // Goal Mode 2.0 contract inspection, live control & deterministic verify gate
  router.get('/:id/goal', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const suggestedVerifyCommands = goalEngine
      ? await goalEngine.suggestVerifyCommands(task).catch(() => [])
      : [];
    return c.json({
      goal: (task.goalJson as TaskGoalContract | null | undefined) ?? null,
      suggestedVerifyCommands,
    });
  });

  router.put('/:id/goal', async (c) => {
    if (!goalEngine) return c.json({ error: 'Goal engine not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = putGoalSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid goal payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await goalEngine.configureGoal(id, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update goal';
      return c.json({ error: msg }, msg === 'Task not found' ? 404 : 400);
    }
  });

  router.patch('/:id/settings', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = patchTaskSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid settings update' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.title) updates.title = parsed.data.title;
    if (parsed.data.description !== undefined) updates.description = parsed.data.description.trim();
    if (parsed.data.harness) updates.harness = parsed.data.harness;
    if (parsed.data.channelId !== undefined) updates.channelId = parsed.data.channelId;
    if (parsed.data.model) updates.model = parsed.data.model;
    if (parsed.data.effort) updates.effort = parsed.data.effort;
    if (parsed.data.permissionLevel) updates.permissionLevel = parsed.data.permissionLevel;
    if (parsed.data.autoSwitchEnabled !== undefined) updates.autoSwitchEnabled = parsed.data.autoSwitchEnabled;
    if (parsed.data.safeReturnEnabled !== undefined) updates.safeReturnEnabled = parsed.data.safeReturnEnabled;
    if (parsed.data.imageBudgetLimit !== undefined) updates.imageBudgetLimit = parsed.data.imageBudgetLimit;

    const existingStaged = task.stagedSwitchJson as StagedSwitchState | null | undefined;
    if (
      existingStaged &&
      (!parsed.data.harness || parsed.data.harness === existingStaged.targetHarness) &&
      (parsed.data.model || parsed.data.effort)
    ) {
      updates.stagedSwitchJson = {
        ...existingStaged,
        ...(parsed.data.model ? { targetModel: parsed.data.model } : {}),
        ...(parsed.data.effort ? { targetEffort: parsed.data.effort } : {}),
      };
    }

    await db.update(tasks).set(updates).where(eq(tasks.id, id));
    const broadcastPatch: Record<string, unknown> = {};
    const changedProfileFields: string[] = [];
    if (parsed.data.title) {
      broadcastPatch.title = parsed.data.title;
      if (parsed.data.title !== task.title) changedProfileFields.push('title');
    }
    if (parsed.data.description !== undefined) broadcastPatch.description = updates.description;
    if (parsed.data.harness) {
      broadcastPatch.harness = parsed.data.harness;
      if (parsed.data.harness !== task.harness) changedProfileFields.push('harness');
    }
    if (parsed.data.channelId !== undefined) broadcastPatch.channelId = parsed.data.channelId;
    if (parsed.data.model) {
      broadcastPatch.model = parsed.data.model;
      if (parsed.data.model !== task.model) changedProfileFields.push('model');
    }
    if (parsed.data.effort) broadcastPatch.effort = parsed.data.effort;
    if (parsed.data.permissionLevel) broadcastPatch.permissionLevel = parsed.data.permissionLevel;
    if (parsed.data.autoSwitchEnabled !== undefined) {
      broadcastPatch.autoSwitchEnabled = parsed.data.autoSwitchEnabled;
    }
    if (parsed.data.safeReturnEnabled !== undefined) {
      broadcastPatch.safeReturnEnabled = parsed.data.safeReturnEnabled;
    }
    if (parsed.data.imageBudgetLimit !== undefined) {
      broadcastPatch.imageBudgetLimit = parsed.data.imageBudgetLimit;
    }
    if (updates.stagedSwitchJson !== undefined) {
      broadcastPatch.stagedSwitch = updates.stagedSwitchJson;
    }
    if (Object.keys(broadcastPatch).length > 0) {
      taskService.notifyTaskUpdated(id, broadcastPatch);
    }

    if (changedProfileFields.length > 0) {
      // Handoff overview summaries are re-aggregated from peer task rows; notify every peer
      // linked through task_handoff_contracts so open source/reviewer views refresh promptly.
      const linkedContracts = await db
        .select({
          sourceTaskId: taskHandoffContracts.sourceTaskId,
          reviewerTaskId: taskHandoffContracts.reviewerTaskId,
        })
        .from(taskHandoffContracts)
        .where(
          or(
            eq(taskHandoffContracts.sourceTaskId, id),
            eq(taskHandoffContracts.reviewerTaskId, id),
          ),
        );
      const peerTaskIds = new Set<string>();
      for (const contract of linkedContracts) {
        if (contract.sourceTaskId === id) peerTaskIds.add(contract.reviewerTaskId);
        if (contract.reviewerTaskId === id) peerTaskIds.add(contract.sourceTaskId);
      }
      peerTaskIds.delete(id);
      for (const peerTaskId of peerTaskIds) {
        taskService.notifyTaskUpdated(peerTaskId, {
          relatedTaskId: id,
          handoffPeerUpdated: true,
          handoffPeerChangedFields: changedProfileFields,
        });
      }
    }

    if (parsed.data.description !== undefined) {
      const [updatedTask] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
      if (updatedTask) {
        if (contextService && updatedTask.worktreePath) {
          await contextService
            .refreshTaskLedger(updatedTask, { trigger: 'manual_refresh' })
            .catch(() => {});
        }
        if (updatedTask.watchdogEnabled && automationScheduler) {
          await automationScheduler
            .syncTaskWatchdog(id, {
              enabled: true,
              reviveIfStopped: false,
              actor: auth.user.username,
              ip: getClientIp(c),
              userAgent: c.req.header('user-agent'),
            })
            .catch(() => {});
        }
      }
    }

    let forwarded = false;
    if (sessionService && (parsed.data.model || parsed.data.effort || parsed.data.permissionLevel)) {
      const liveRes = await sessionService.applyLiveSettings(task, {
        model: parsed.data.model,
        effort: parsed.data.effort,
        permissionLevel: parsed.data.permissionLevel,
      });
      forwarded = liveRes.forwarded;
    }
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'task.settings.updated',
      targetType: 'task',
      targetId: id,
      detail: { ...parsed.data, forwarded },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    const handoffOverview = mcpService
      ? await mcpService.getTaskHandoffOverview(id).catch(() => null)
      : null;
    return c.json({
      ok: true,
      id,
      forwarded,
      ...parsed.data,
      ...(parsed.data.description !== undefined ? { description: updates.description } : {}),
      ...(handoffOverview ? { handoffOverview } : {}),
    });
  });

  // Inline diff comments & bundle-send to active agent (FR-REV-02)
  router.get('/:id/comments', async (c) => {
    const id = c.req.param('id');
    const rows = await db
      .select()
      .from(diffComments)
      .where(eq(diffComments.taskId, id))
      .orderBy(asc(diffComments.createdAt));
    return c.json({ items: rows });
  });

  router.post('/:id/comments', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const parsed = addCommentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid diff comment payload' }, 400);

    const cid = `cmt_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const startLine = parsed.data.endLine
      ? Math.min(parsed.data.lineNumber, parsed.data.endLine)
      : parsed.data.lineNumber;
    const endLine =
      parsed.data.endLine && parsed.data.endLine !== parsed.data.lineNumber
        ? Math.max(parsed.data.lineNumber, parsed.data.endLine)
        : null;
    await db.insert(diffComments).values({
      id: cid,
      taskId: id,
      filePath: parsed.data.filePath,
      lineNumber: startLine,
      endLine,
      side: parsed.data.side,
      body: parsed.data.body,
      sentToAgent: false,
    });

    const [created] = await db.select().from(diffComments).where(eq(diffComments.id, cid)).limit(1);
    return c.json(created, 201);
  });

  router.patch('/:id/comments/:commentId', async (c) => {
    const id = c.req.param('id');
    const commentId = c.req.param('commentId');
    const parsed = patchCommentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid comment update payload' }, 400);
    await db
      .update(diffComments)
      .set({ resolvedAt: parsed.data.resolved ? new Date() : null })
      .where(and(eq(diffComments.id, commentId), eq(diffComments.taskId, id)));
    const [updated] = await db.select().from(diffComments).where(eq(diffComments.id, commentId)).limit(1);
    if (!updated) return c.json({ error: 'Comment not found' }, 404);
    return c.json(updated);
  });

  router.delete('/:id/comments/:commentId', async (c) => {
    const commentId = c.req.param('commentId');
    await db.delete(diffComments).where(eq(diffComments.id, commentId));
    return c.json({ ok: true });
  });

  router.post('/:id/comments/send', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const pending = await db
      .select()
      .from(diffComments)
      .where(
        and(
          eq(diffComments.taskId, id),
          eq(diffComments.sentToAgent, false),
          isNull(diffComments.resolvedAt),
        ),
      )
      .orderBy(asc(diffComments.createdAt));

    if (pending.length === 0) {
      return c.json({ error: 'No pending inline diff comments to send' }, 400);
    }

    const lines = [
      '请根据以下 Diff 行内审查意见逐条修改代码，并在完成后重新运行测试验证：',
      '',
      ...pending.map((cm, idx) => {
        const range =
          cm.endLine && cm.endLine > cm.lineNumber
            ? `L${cm.lineNumber}-L${cm.endLine}`
            : `L${cm.lineNumber}`;
        return `${idx + 1}. \`${cm.filePath}:${range}\` (${cm.side}): ${cm.body}`;
      }),
    ];
    const prompt = lines.join('\n');

    await sessionService.sendMessage(
      task,
      prompt,
      undefined,
      auth.user.username,
      getClientIp(c),
      c.req.header('user-agent'),
    );

    await db
      .update(diffComments)
      .set({ sentToAgent: true })
      .where(
        and(
          eq(diffComments.taskId, id),
          eq(diffComments.sentToAgent, false),
          isNull(diffComments.resolvedAt),
        ),
      );

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'task.comments.sent',
      targetType: 'task',
      targetId: id,
      detail: { sentCount: pending.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, sentCount: pending.length, prompt });
  });

  // Hidden-Ref Turn Checkpoints & Atomic Rewind (M4 Section 3.6)
  router.get('/:id/checkpoints', async (c) => {
    if (!sessionService) return c.json({ items: [] });
    const id = c.req.param('id');
    const items = await sessionService.listCheckpoints(id);
    return c.json({ items });
  });

  router.post('/:id/checkpoints', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const parsed = captureCheckpointSchema.safeParse(await c.req.json().catch(() => ({})));
    try {
      const created = await sessionService.captureCheckpoint(task, {
        label: parsed.success ? parsed.data.label : undefined,
      });
      if (!created) {
        return c.json({ error: '宿主机离线或不支持隐藏 Ref 检查点（需 cc-host v0.3.0+）' }, 400);
      }
      return c.json(created, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/:id/checkpoints/:turnSeq/diff', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const turnSeq = Number(c.req.param('turnSeq'));
    const scope = c.req.query('scope') === 'working' ? 'working' : 'turn';
    if (!Number.isFinite(turnSeq)) return c.json({ error: 'Invalid turnSeq' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const diff = await sessionService.diffCheckpoint(task, turnSeq, scope);
      return c.json(diff);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/rewind', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const parsed = rewindSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid rewind payload' }, 400);
    try {
      const res = await sessionService.rewindToCheckpoint(task, {
        turnSeq: parsed.data.turnSeq,
        restoreFiles: parsed.data.restoreFiles,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg === 'Checkpoint not found' ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  router.post('/:id/context', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const parsed = resetContextSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid context action payload' }, 400);
    try {
      const res = await sessionService.resetContext(task, taskService, {
        action: parsed.data.action,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const classified = classifySessionError(err);
      return c.json({ error: classified.message }, classified.status);
    }
  });

  router.post('/:id/fork', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    const parsed = forkTaskSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid fork payload' }, 400);
    try {
      const forked = await sessionService.forkTask(task, taskService, {
        fromEventId: parsed.data.fromEventId,
        fromSeq: parsed.data.fromSeq,
        title: parsed.data.title,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(formatTask(forked), 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Markdown session export (FR-SES-05)
  router.get('/:id/export.md', async (c) => {
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const [events, switches] = await Promise.all([
      db.select().from(hostEvents).where(eq(hostEvents.taskId, id)).orderBy(asc(hostEvents.createdAt)),
      db.select().from(executorSwitches).where(eq(executorSwitches.taskId, id)).orderBy(asc(executorSwitches.createdAt)),
    ]);

    const md: string[] = [
      `# ${task.title} (${task.id})`,
      '',
      `- **Status**: ${task.status}`,
      `- **Harness**: ${task.harness} (${task.model} / ${task.effort})`,
      `- **Branch**: \`${task.branchName ?? '—'}\` → \`${task.baseBranch}\``,
      `- **Permission**: \`${task.permissionLevel}\``,
      '',
      '## Conversation & Event Log',
      '',
    ];

    for (const ev of sortAndFilterTaskEvents(events, task.harness)) {
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      const ts = ev.createdAt instanceof Date ? ev.createdAt.toISOString() : String(ev.createdAt);
      if (ev.eventType === 'message') {
        const role = p.role === 'user' ? 'User' : 'Assistant';
        md.push(`### ${role} (${ts})`, '', String(p.text ?? ''), '');
      } else if (ev.eventType === 'tool_call' || ev.eventType === 'approval_request') {
        md.push(`- **[${ev.eventType}]** (${ts}): \`${JSON.stringify(p).slice(0, 300)}\``);
      }
    }

    if (switches.length > 0) {
      md.push('', '## Executor Switches', '');
      for (const sw of switches) {
        md.push(`- ${sw.fromHarness} → ${sw.toHarness}: ${sw.reason}`);
      }
    }

    return new Response(md.join('\n'), {
      status: 200,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="${task.id}.md"`,
      },
    });
  });

  // Pre-flight capability parity check before cross-harness switch
  router.post('/:id/switch-preflight', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const id = c.req.param('id');
    const parsed = switchPreflightSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid switch-preflight payload' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      const res = await sessionService.evaluateTaskSwitchPreflight(task, parsed.data);
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  // One-click cross-executor handoff inside same worktree (FR-QUO-04, FR-QUO-08)
  router.post('/:id/switch-executor', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = switchExecutorSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid switch-executor payload' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      const res = await sessionService.switchExecutor(task, taskService, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ ok: true, ...res });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  // Auto-draft and create GitHub Pull Request (FR-GH-03)
  router.post('/:id/pr/draft', async (c) => {
    if (!githubService) return c.json({ error: 'GitHub service not configured' }, 500);
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const draft = await githubService.draftPrForTask(task);
      return c.json(draft);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.post('/:id/pr', async (c) => {
    if (!githubService) return c.json({ error: 'GitHub service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = createPrSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid PR payload' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    try {
      const res = await githubService.createPrForTask(task, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  // Shared .agents/task/ artifacts, Cross-Review & Manual Handoff (S16: FR-CTX-01..04, FR-ORC-03..04)
  router.get('/:id/artifacts/read', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const relPath = c.req.query('path')?.trim();
    const asBase64 = c.req.query('base64') === 'true';
    if (!relPath) return c.json({ error: 'path query param required' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.readTaskArtifact(task, relPath, asBase64);
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/artifacts/write', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const parsed = writeArtifactSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid artifact write payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.writeTaskArtifact(task, parsed.data);
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Structured Task Progress Ledger (.agents/task/ledger.md) — durable cross-harness state
  router.get('/:id/ledger', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.getTaskLedger(task);
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/ledger/refresh', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.refreshTaskLedger(task, { trigger: 'manual_refresh' });
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.put('/:id/ledger/notes', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { notes?: unknown } | null;
    if (!body || typeof body.notes !== 'string') {
      return c.json({ error: 'notes string is required' }, 400);
    }
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.updateTaskLedgerNotes(task, body.notes.slice(0, 6_000));
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/cross-review', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = crossReviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid cross-review payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.startCrossReview(task, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.post('/:id/cross-review/apply', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { targetHarness?: HarnessKind };
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.applyCrossReviewFeedback(task, {
        targetHarness: body.targetHarness,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/handoff', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = manualHandoffSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid handoff payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await contextService.manualHandoff(task, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const classified = classifySessionError(err);
      return c.json({ error: classified.message }, classified.status);
    }
  });

  // Codex Built-in Image Generation & Multimodal Design Handoff (S18: FR-CAP-01..05)
  router.post('/:id/capabilities/generate-image', async (c) => {
    if (!imageService) return c.json({ error: 'Image capability service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = generateImageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid generate-image payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await imageService.generateImage(task, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/capabilities/edit-image', async (c) => {
    if (!imageService) return c.json({ error: 'Image capability service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = editImageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid edit-image payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await imageService.editImage(task, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/artifacts/:artifactId/adopt', async (c) => {
    if (!imageService) return c.json({ error: 'Image capability service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const artifactId = c.req.param('artifactId');
    try {
      const res = await imageService.adoptArtifact(
        id,
        artifactId,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  router.post('/:id/artifacts/:artifactId/implement', async (c) => {
    if (!imageService) return c.json({ error: 'Image capability service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const artifactId = c.req.param('artifactId');
    const parsed = implementImageSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid implement-image payload' }, 400);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    try {
      const res = await imageService.dispatchImageToImplementer(task, artifactId, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
