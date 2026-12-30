import crypto from 'node:crypto';
import { HARNESS_KINDS, PERMISSION_LEVELS, WORKTREE_MODES, type HarnessKind } from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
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
import { handoffContractInputSchema, mountPlanRoutes } from '../mcp/routes.js';
import type { McpOrchestrationService } from '../mcp/server.js';
import {
  classifySessionError,
  formatPromptWithChips,
  type SessionService,
} from '../sessions/service.js';
import {
  buildLazyEventDetail,
  coalesceTaskEventsForWire,
  collectCodexQuestionReplySecretAnswers,
  sanitizeCodexQuestionReplySecrets,
  sortAndFilterTaskEvents,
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

async function loadTaskDetailWireEvents(
  db: AppDb,
  taskId: string,
  harness: string,
  eventsLimit: number,
): Promise<{
  pageEvents: WireTaskEvent[];
  hasMoreEvents: boolean;
  totalEvents: number;
}> {
  if (eventsLimit <= 0) {
    const events = await db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, taskId))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
    const orderedEvents = sortAndFilterTaskEvents(events, harness);
    const allWireEvents = coalesceTaskEventsForWire(orderedEvents);
    return {
      pageEvents: allWireEvents,
      hasMoreEvents: false,
      totalEvents: allWireEvents.length,
    };
  }

  const tailCap = Math.max(4000, eventsLimit * 60);
  const tailDesc = await db
    .select()
    .from(hostEvents)
    .where(eq(hostEvents.taskId, taskId))
    .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
    .limit(tailCap);

  if (tailDesc.length < tailCap) {
    const eventsAsc = tailDesc.reverse();
    const orderedEvents = sortAndFilterTaskEvents(eventsAsc, harness);
    const allWireEvents = coalesceTaskEventsForWire(orderedEvents);
    const startIdx = Math.max(0, allWireEvents.length - eventsLimit);
    return {
      pageEvents: allWireEvents.slice(startIdx),
      hasMoreEvents: startIdx > 0,
      totalEvents: allWireEvents.length,
    };
  }

  // Tail window reached cap: fetch lightweight status events across the task for exact ACP pre-ready filtering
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
    const h = typeof p.harness === 'string' ? p.harness.toLowerCase() : harness.toLowerCase();
    if (h !== 'droid' && h !== 'antigravity' && h !== 'dsh') continue;
    const prev = readySeqBySession.get(row.sessionId);
    if (prev === undefined || seqNum < prev) {
      readySeqBySession.set(row.sessionId, seqNum);
    }
  }

  const tailAsc = tailDesc.reverse();
  const filteredTail =
    readySeqBySession.size === 0
      ? tailAsc
      : tailAsc.filter((row) => {
          const seqNum = Number(row.seq);
          if (seqNum <= 0 || !row.sessionId) return true;
          const readySeq = readySeqBySession.get(row.sessionId);
          return readySeq === undefined || seqNum >= readySeq;
        });

  const orderedTail = sortAndFilterTaskEvents(filteredTail, harness);
  const coalescedTail = coalesceTaskEventsForWire(orderedTail);

  if (coalescedTail.length > eventsLimit) {
    const startIdx = coalescedTail.length - eventsLimit;
    return {
      pageEvents: coalescedTail.slice(startIdx),
      hasMoreEvents: true,
      totalEvents: coalescedTail.length,
    };
  }

  // Fallback for extreme single-message delta runs exceeding tailCap
  const events = await db
    .select()
    .from(hostEvents)
    .where(eq(hostEvents.taskId, taskId))
    .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
  const orderedEvents = sortAndFilterTaskEvents(events, harness);
  const allWireEvents = coalesceTaskEventsForWire(orderedEvents);
  const startIdx = Math.max(0, allWireEvents.length - eventsLimit);
  return {
    pageEvents: allWireEvents.slice(startIdx),
    hasMoreEvents: startIdx > 0,
    totalEvents: allWireEvents.length,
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

const sendMessageSchema = z.object({
  prompt: z.string().min(1).max(200_000),
  /** Raw Host wire prompt when `prompt` is a redacted visible event (e.g. Codex secret question replies). */
  wirePromptOverride: z.string().min(1).max(200_000).optional(),
  dispatchMode: z.enum(['auto', 'queue', 'steer']).optional(),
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

const patchQueueItemSchema = z.object({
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

function formatTask(t: TaskRow, acceptance?: AcceptanceSummary | null) {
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
    sourceRef: t.sourceRefJson,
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

    const acceptanceByTaskId = await loadAcceptanceSummariesByTaskIds(db, filtered);
    return c.json({
      items: filtered.map((t) => formatTask(t, acceptanceByTaskId.get(t.id) ?? null)),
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
    let eventsLimit = 120;
    if (rawEventsLimit !== undefined) {
      const parsedLimit = Number(rawEventsLimit);
      if (Number.isFinite(parsedLimit)) {
        eventsLimit = parsedLimit <= 0 ? 0 : Math.max(10, Math.min(500, Math.floor(parsedLimit)));
      }
    }

    const [
      taskSessions,
      wireEventsRes,
      taskApprovals,
      comments,
      taskArtifacts,
      switches,
      queueSnapshot,
      checkpoints,
      handoffOverview,
    ] = await Promise.all([
      db.select().from(sessions).where(eq(sessions.taskId, id)).orderBy(asc(sessions.startedAt)),
      loadTaskDetailWireEvents(db, id, task.harness, eventsLimit),
      db.select().from(approvals).where(eq(approvals.taskId, id)).orderBy(desc(approvals.requestedAt)),
      db.select().from(diffComments).where(eq(diffComments.taskId, id)).orderBy(asc(diffComments.createdAt)),
      db.select().from(artifacts).where(eq(artifacts.taskId, id)).orderBy(desc(artifacts.createdAt)),
      db.select().from(executorSwitches).where(eq(executorSwitches.taskId, id)).orderBy(asc(executorSwitches.createdAt)),
      sessionService
        ? sessionService.getQueueSnapshot(id)
        : Promise.resolve({ items: [], paused: false, queueRevision: 0 }),
      sessionService ? sessionService.listCheckpoints(id) : Promise.resolve([]),
      mcpService ? mcpService.getTaskHandoffOverview(id) : Promise.resolve(null),
    ]);

    const { pageEvents, hasMoreEvents, totalEvents } = wireEventsRes;
    const canLoadExternalHistory = Boolean(externalService?.canTaskHaveEarlierExternalHistory(task));
    const nextCursor = hasMoreEvents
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

    return c.json({
      task: formatTask(task, acceptance),
      sessions: taskSessions,
      events: pageEvents,
      eventsPagination: {
        hasMore: hasMoreEvents || canLoadExternalHistory,
        nextCursor,
        totalEvents,
        historyTruncatedByHost: false,
      },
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
    const rawLimit = Number(c.req.query('limit') ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(10, Math.min(200, Math.floor(rawLimit))) : 80;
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

    const events = await db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.taskId, id))
      .orderBy(asc(hostEvents.createdAt), asc(hostEvents.seq));
    const orderedEvents = sortAndFilterTaskEvents(events, task.harness);
    const rawIdToWireIndex = new Map<string, number>();
    const allWireEvents = coalesceTaskEventsForWire(orderedEvents, rawIdToWireIndex);
    const canLoadExternalHistory = Boolean(externalService?.canTaskHaveEarlierExternalHistory(task));

    const anchorId = before.startsWith('ev:') ? before.slice(3) : '';
    let anchorIdx = anchorId
      ? allWireEvents.findIndex((e) => e.id === anchorId)
      : allWireEvents.length;
    if (anchorId && anchorIdx < 0) {
      // Tail windows may expose a coalesced event whose first raw chunk differs from the full-history
      // run first id; resolve the raw event id to the wire event that absorbed it.
      const mapped = rawIdToWireIndex.get(anchorId);
      if (mapped !== undefined) anchorIdx = mapped;
    }
    if (anchorId && anchorIdx < 0) {
      // Unknown cursor must never be mistaken for reaching the start (which would jump to external history).
      return c.json({
        kind: 'events' as const,
        events: [],
        hasMore: false,
        nextCursor: null,
        totalEvents: allWireEvents.length,
        historyTruncatedByHost: false,
      });
    }

    if (anchorIdx <= 0) {
      if (canLoadExternalHistory && externalService) {
        const extRes = await externalService.getTaskPreTakeoverHistory(task, {
          before: 'initial',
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
      return c.json({
        kind: 'events' as const,
        events: [],
        hasMore: false,
        nextCursor: null,
        totalEvents: allWireEvents.length,
        historyTruncatedByHost: false,
      });
    }

    const sliceStart = Math.max(0, anchorIdx - limit);
    const page = allWireEvents.slice(sliceStart, anchorIdx);
    const hasMoreLive = sliceStart > 0;
    const nextCursor = hasMoreLive
      ? `ev:${page[0]!.id}`
      : canLoadExternalHistory
        ? 'ext:initial'
        : null;

    return c.json({
      kind: 'events' as const,
      events: page,
      hasMore: hasMoreLive || canLoadExternalHistory,
      nextCursor,
      totalEvents: allWireEvents.length,
      historyTruncatedByHost: false,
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
      const msgGoalSlash = extractGoalSlashCommand(visiblePromptBase);
      const wantsMsgGoal = Boolean(
        parsed.data.goal?.enabled || (msgGoalSlash.invoked && msgGoalSlash.objective),
      );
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

      const strippedPrompt =
        msgGoalSlash.invoked && msgGoalSlash.objective ? msgGoalSlash.objective : visiblePromptBase;
      const effectiveRawPrompt = `${strippedPrompt}${contractPromptSuffix}`;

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
      .object({ orderedIds: z.array(z.string().min(1)).min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid queue reorder payload' }, 400);
    const res = await sessionService.reorderQueueItems(id, parsed.data.orderedIds);
    return c.json(res);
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
    try {
      const res = await sessionService.promoteQueueItem(
        task,
        itemId,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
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
    if (parsed.data.title) broadcastPatch.title = parsed.data.title;
    if (parsed.data.description !== undefined) broadcastPatch.description = updates.description;
    if (parsed.data.harness) broadcastPatch.harness = parsed.data.harness;
    if (parsed.data.channelId !== undefined) broadcastPatch.channelId = parsed.data.channelId;
    if (parsed.data.model) broadcastPatch.model = parsed.data.model;
    if (parsed.data.effort) broadcastPatch.effort = parsed.data.effort;
    if (parsed.data.permissionLevel) broadcastPatch.permissionLevel = parsed.data.permissionLevel;
    if (Object.keys(broadcastPatch).length > 0) {
      taskService.notifyTaskUpdated(id, broadcastPatch);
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
    return c.json({
      ok: true,
      id,
      forwarded,
      ...parsed.data,
      ...(parsed.data.description !== undefined ? { description: updates.description } : {}),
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
