import crypto from 'node:crypto';
import { createWSFrame, HARNESS_KINDS, type HarnessKind } from '@cc-agent/protocol';
import { and, desc, eq, gt, inArray, isNull, ne, notInArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  automationRuns,
  automations,
  hostEvents,
  projects,
  sessions,
  tasks,
  workflows,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import {
  FOUNDATION_AUTOMATION_ID,
  FOUNDATION_CARRIER_SOURCE,
  isResidentEvolutionTask,
  type LearningAndEvolutionService,
} from '../learning/service.js';
import type { SessionService } from '../sessions/service.js';
import type { TaskService } from '../tasks/service.js';
import type { WorkflowEngine } from '../workflows/engine.js';

export const AUTOMATION_MODES = ['task', 'workflow', 'watchdog_task', 'wake_task', 'backlog_drain'] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];
export type BacklogDrainScheduleMode = 'serial' | 'parallel';

const BACKLOG_DRAIN_MARKER_RE = /\s*\[drain:(serial|parallel)(?::(\d+))?\]\s*/gi;

export function parseBacklogDrainAutomationSpec(prompt?: string | null): {
  mode: BacklogDrainScheduleMode;
  maxConcurrency: number;
} {
  const raw = String(prompt ?? '').trim();
  if (raw) {
    const markerMatch = raw.match(/\[drain:(serial|parallel)(?::(\d+))?\]/i);
    if (markerMatch) {
      const m = markerMatch[1]!.toLowerCase() === 'serial' ? 'serial' : 'parallel';
      const c = markerMatch[2] ? Number(markerMatch[2]) : m === 'serial' ? 1 : 2;
      return m === 'serial'
        ? { mode: 'serial', maxConcurrency: 1 }
        : { mode: 'parallel', maxConcurrency: Math.max(2, Math.min(3, Number.isFinite(c) ? Math.floor(c) : 2)) };
    }
    if (/\bmode\s*=\s*serial\b/i.test(raw) || /串行/.test(raw)) {
      return { mode: 'serial', maxConcurrency: 1 };
    }
    const parMatch = raw.match(/(?:maxConcurrency\s*=\s*|并行\s*)([23])/i);
    if (parMatch) {
      return { mode: 'parallel', maxConcurrency: Number(parMatch[1]) };
    }
  }
  return { mode: 'parallel', maxConcurrency: 2 };
}

export function formatBacklogDrainAutomationPrompt(
  prompt: string | undefined,
  drainMode: BacklogDrainScheduleMode,
  maxConcurrency: number,
): string {
  const normMode: BacklogDrainScheduleMode = drainMode === 'serial' ? 'serial' : 'parallel';
  const normConcurrency =
    normMode === 'serial' ? 1 : Math.max(2, Math.min(3, Math.floor(Number.isFinite(maxConcurrency) ? maxConcurrency : 2)));
  const cleaned = String(prompt ?? '').replace(BACKLOG_DRAIN_MARKER_RE, ' ').trim();
  const baseText =
    cleaned ||
    (normMode === 'serial'
      ? '串行修复功能树与问题池中所有待修问题'
      : '并发修复功能树与问题池中所有待修问题');
  return `${baseText} [drain:${normMode}:${normConcurrency}]`;
}

function withBacklogDrainFields<T extends typeof automations.$inferSelect>(
  item: T,
): T & { drainMode?: BacklogDrainScheduleMode; maxConcurrency?: number } {
  if (item.mode !== 'backlog_drain') return item;
  const spec = parseBacklogDrainAutomationSpec(item.prompt);
  return {
    ...item,
    drainMode: spec.mode,
    maxConcurrency: spec.maxConcurrency,
  };
}

const DEFAULT_WATCHDOG_PROMPT =
  '【云端防停守护续跑】检测到当前任务已停在待复核/空闲状态。请立即从中断处继续调用工具推进执行，每完成一批验证即提交并推送。任务全量完成前严禁仅输出过渡文字结束回合，也不要在正文中提及或拼出完成标记词；仅在全部闭环后另起单独一行输出 `[WATCHDOG_DONE]`。';

const WATCHDOG_GOAL_SECTION_MARKER = '【锁定任务目标与完成标准】';

function isAutoManagedWatchdogPrompt(prompt?: string | null): boolean {
  const trimmed = prompt?.trim() ?? '';
  if (!trimmed) return true;
  return (
    trimmed === DEFAULT_WATCHDOG_PROMPT ||
    (trimmed.startsWith('【云端防停守护续跑】') && trimmed.includes(WATCHDOG_GOAL_SECTION_MARKER))
  );
}

/**
 * Builds the effective watchdog revival prompt for a task, automatically embedding
 * the task's locked goal (`description`) unless the user supplied a custom override prompt.
 */
export function buildWatchdogPromptForTask(
  task: { title: string; description?: string | null },
  customPrompt?: string | null,
): string {
  const trimmedCustom = customPrompt?.trim() ?? '';
  if (trimmedCustom && !isAutoManagedWatchdogPrompt(trimmedCustom)) {
    return trimmedCustom;
  }
  const goal = task.description?.trim() ?? '';
  if (!goal) {
    return DEFAULT_WATCHDOG_PROMPT;
  }
  const clippedGoal = goal.length > 2_000 ? `${goal.slice(0, 2_000)}…` : goal;
  return [
    DEFAULT_WATCHDOG_PROMPT,
    '',
    WATCHDOG_GOAL_SECTION_MARKER,
    clippedGoal,
    '请严格对照上述目标逐项核验，仅当全部要求均已闭环并验证通过后，再另起单独一行输出 `[WATCHDOG_DONE]`。',
  ].join('\n');
}

export function hasStandaloneWatchdogDoneMarker(text: string): boolean {
  return /^[ \t]*\[WATCHDOG_DONE\][ \t]*$/m.test(text);
}

function isSideChannelRole(role: string | null | undefined): boolean {
  return (
    role === 'supervisor' ||
    role === 'cross_reviewer' ||
    role === 'learning_distiller' ||
    role === 'project_optimizer'
  );
}

function summarizeEventPayload(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return String(payload ?? '').slice(0, 160);
  const p = payload as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof p.status === 'string') parts.push(`status=${p.status}`);
  if (typeof p.reason === 'string') parts.push(`reason=${p.reason}`);
  if (typeof p.toolName === 'string') parts.push(`tool=${p.toolName}`);
  if (typeof p.command === 'string') parts.push(p.command.slice(0, 120));
  else if (typeof p.summary === 'string') parts.push(p.summary.slice(0, 120));
  else if (typeof p.text === 'string') parts.push(p.text.replace(/\s+/g, ' ').slice(0, 140));
  return parts.length > 0 ? parts.join(' ') : JSON.stringify(p).slice(0, 140);
}

function matchCronPart(p: string, value: number, isDow: boolean): boolean {
  if (!p) return false;
  if (p === '*') return true;
  const slashIdx = p.indexOf('/');
  const rangePart = slashIdx >= 0 ? p.slice(0, slashIdx) : p;
  const stepStr = slashIdx >= 0 ? p.slice(slashIdx + 1) : '';
  let step = 1;
  if (slashIdx >= 0) {
    if (!stepStr) return false;
    step = Number(stepStr);
    if (!Number.isInteger(step) || step <= 0) return false;
  }
  if (rangePart === '*') {
    return value % step === 0;
  }
  if (rangePart.includes('-')) {
    const segs = rangePart.split('-');
    if (segs.length !== 2 || !segs[0] || !segs[1]) return false;
    const lo = Number(segs[0]);
    const hi = Number(segs[1]);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) return false;
    if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
    if (isDow && value === 0 && 7 >= lo && 7 <= hi && (7 - lo) % step === 0) return true;
    return false;
  }
  if (slashIdx >= 0) {
    if (!rangePart) return false;
    const start = Number(rangePart);
    if (!Number.isInteger(start)) return false;
    return value >= start && (value - start) % step === 0;
  }
  const exact = Number(rangePart);
  if (!Number.isInteger(exact)) return false;
  if (exact === value) return true;
  if (isDow && value === 0 && exact === 7) return true;
  return false;
}

function matchCronField(field: string, value: number, isDow = false): boolean {
  const trimmed = field.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    if (matchCronPart(part.trim(), value, isDow)) return true;
  }
  return false;
}

function isOneShotAutomation(
  auto: Pick<typeof automations.$inferSelect, 'cronExpr' | 'runAt'>,
): boolean {
  const trimmed = auto.cronExpr.trim();
  return trimmed === '@once' || (auto.runAt != null && !trimmed);
}

const CRON_FIELD_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (0 and 7 = Sunday)
];

function isValidCronFieldPart(rawPart: string, min: number, max: number): boolean {
  const p = rawPart.trim();
  if (!p) return false;
  if (p === '*') return true;
  const slashParts = p.split('/');
  if (slashParts.length > 2) return false;
  const rangePart = slashParts[0]!;
  if (!rangePart) return false;
  if (slashParts.length === 2) {
    const stepStr = slashParts[1]!;
    if (!/^[1-9]\d*$/.test(stepStr)) return false;
    const step = Number(stepStr);
    if (!Number.isInteger(step) || step <= 0) return false;
  }
  if (rangePart === '*') return true;
  if (rangePart.includes('-')) {
    const segs = rangePart.split('-');
    if (segs.length !== 2 || !/^\d+$/.test(segs[0]!) || !/^\d+$/.test(segs[1]!)) return false;
    const lo = Number(segs[0]);
    const hi = Number(segs[1]);
    return Number.isInteger(lo) && Number.isInteger(hi) && lo >= min && hi <= max && lo <= hi;
  }
  if (!/^\d+$/.test(rangePart)) return false;
  const exact = Number(rangePart);
  return Number.isInteger(exact) && exact >= min && exact <= max;
}

export function isValidFiveFieldCronExpr(cronExpr: string): boolean {
  const trimmed = cronExpr.trim();
  if (!trimmed || trimmed === '@once') return false;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((field, idx) => {
    const [min, max] = CRON_FIELD_BOUNDS[idx]!;
    return field.split(',').every((part) => isValidCronFieldPart(part, min, max));
  });
}

export function isValidCronExpr(cronExpr: string): boolean {
  const trimmed = cronExpr.trim();
  if (trimmed === '@once') return true;
  return isValidFiveFieldCronExpr(trimmed);
}

const COUNTED_EXECUTION_STATUSES = new Set([
  'dispatched',
  'queued_offline',
  'revived',
  'woken',
  'completed_target',
]);

function parseRunAtMs(runAt: Date | string | null | undefined): number | null {
  if (runAt == null) return null;
  const ms = runAt instanceof Date ? runAt.getTime() : new Date(runAt).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function isValidTimeZone(timezone: string): boolean {
  const tz = timezone.trim();
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedDateParts(
  date: Date,
  timezone?: string | null,
): { minute: number; hour: number; day: number; month: number; dow: number } {
  const tz = timezone?.trim();
  if (!tz) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      dow: date.getDay(),
    };
  }
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(date);
    let minute = date.getUTCMinutes();
    let hour = date.getUTCHours();
    let day = date.getUTCDate();
    let month = date.getUTCMonth() + 1;
    let dow = date.getUTCDay();
    for (const part of parts) {
      if (part.type === 'minute') minute = Number(part.value);
      else if (part.type === 'hour') hour = Number(part.value) % 24;
      else if (part.type === 'day') day = Number(part.value);
      else if (part.type === 'month') month = Number(part.value);
      else if (part.type === 'weekday' && part.value in WEEKDAY_MAP) dow = WEEKDAY_MAP[part.value]!;
    }
    return { minute, hour, day, month, dow };
  } catch {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      day: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
}

export function matchesCron(cronExpr: string, date: Date, timezone?: string | null): boolean {
  const trimmed = cronExpr.trim();
  if (trimmed === '@once') return false;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts;
  const z = getZonedDateParts(date, timezone);
  return (
    matchCronField(min, z.minute) &&
    matchCronField(hour, z.hour) &&
    matchCronField(dom, z.day) &&
    matchCronField(mon, z.month) &&
    matchCronField(dow, z.dow, true)
  );
}

export interface CreateScheduleInput {
  projectId?: string;
  name?: string;
  cronExpr?: string;
  delaySeconds?: number;
  runAt?: string | Date | null;
  maxRuns?: number | null;
  timezone?: string;
  mode?: AutomationMode;
  workflowId?: string;
  targetTaskId?: string | null;
  prompt?: string;
  drainMode?: BacklogDrainScheduleMode;
  maxConcurrency?: number;
  harness?: HarnessKind;
  channelId?: string | null;
  model?: string;
  effort?: string;
  offlinePolicy?: 'queue' | 'skip';
  enabled?: boolean;
  actor: string;
  ip?: string;
  userAgent?: string;
}

const createAutomationSchema = z.object({
  projectId: z.string().min(1).optional(),
  name: z.string().min(1).max(160),
  cronExpr: z.string().max(80).optional(),
  delaySeconds: z.number().int().min(1).max(365 * 24 * 3600).optional(),
  runAt: z.string().datetime().nullable().optional(),
  maxRuns: z.number().int().min(1).nullable().optional(),
  timezone: z.string().max(60).default('Asia/Shanghai'),
  mode: z.enum(AUTOMATION_MODES).default('task'),
  workflowId: z.string().max(120).optional(),
  targetTaskId: z.string().max(120).nullable().optional(),
  prompt: z.string().max(20_000).default(''),
  drainMode: z.enum(['serial', 'parallel']).optional(),
  maxConcurrency: z.number().int().min(1).max(3).optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  offlinePolicy: z.enum(['queue', 'skip']).default('queue'),
  enabled: z.boolean().default(true),
});

const patchAutomationSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  cronExpr: z.string().min(5).max(80).optional(),
  timezone: z.string().max(60).optional(),
  mode: z.enum(AUTOMATION_MODES).optional(),
  workflowId: z.string().max(120).nullable().optional(),
  targetTaskId: z.string().max(120).nullable().optional(),
  runAt: z.string().datetime().nullable().optional(),
  maxRuns: z.number().int().min(1).nullable().optional(),
  offlinePolicy: z.enum(['queue', 'skip']).optional(),
  enabled: z.boolean().optional(),
  prompt: z.string().max(20_000).optional(),
  drainMode: z.enum(['serial', 'parallel']).optional(),
  maxConcurrency: z.number().int().min(1).max(3).optional(),
});

export class AutomationScheduler {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService: TaskService;
  private readonly workflowEngine: WorkflowEngine;
  private readonly sessionService?: SessionService;
  private learningService?: LearningAndEvolutionService;
  private timer: NodeJS.Timeout | null = null;
  private lastTickMinute = '';
  private readonly activeTriggers = new Set<string>();

  constructor(
    db: AppDb,
    hub: HostHub,
    taskService: TaskService,
    workflowEngine: WorkflowEngine,
    sessionService?: SessionService,
  ) {
    this.db = db;
    this.hub = hub;
    this.taskService = taskService;
    this.workflowEngine = workflowEngine;
    this.sessionService = sessionService;
  }

  setLearningService(service: LearningAndEvolutionService): void {
    this.learningService = service;
  }

  async syncFoundationAutoToggle(enabled: boolean): Promise<void> {
    await this.learningService?.syncFoundationAutoRefineEnabled(enabled);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date()).catch(() => {});
    }, 10_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now: Date): Promise<number> {
    const minuteKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}-${now.getUTCMinutes()}`;
    const checkCrons = minuteKey !== this.lastTickMinute;
    if (checkCrons) {
      this.lastTickMinute = minuteKey;
    }

    const all = await this.db.select().from(automations).where(eq(automations.enabled, true));
    let triggered = 0;
    for (const auto of all) {
      if (this.activeTriggers.has(auto.id)) continue;
      // Case 1: One-shot / delayed runAt timer (checked every tick, not gated by lastTickMinute)
      const runAtMs = parseRunAtMs(auto.runAt);
      if (runAtMs !== null) {
        if (now.getTime() >= runAtMs) {
          await this.trigger(auto.id, 'system:cron', undefined, undefined, now).catch(() => {});
          triggered++;
        }
        continue;
      }
      // Case 2: Standard 5-field periodic cron (checked once per UTC minute, evaluated in auto.timezone)
      if (checkCrons && auto.cronExpr.trim() !== '@once') {
        const lastRunMs = parseRunAtMs(auto.lastRunAt);
        if (
          lastRunMs !== null &&
          Math.floor(lastRunMs / 60_000) === Math.floor(now.getTime() / 60_000)
        ) {
          continue;
        }
        if (matchesCron(auto.cronExpr, now, auto.timezone || 'Asia/Shanghai')) {
          await this.trigger(auto.id, 'system:cron', undefined, undefined, now).catch(() => {});
          triggered++;
        }
      }
    }
    return triggered;
  }

  private async finalizeExecutionAccounting(
    auto: typeof automations.$inferSelect,
    now: Date,
    status: string,
  ): Promise<void> {
    if (!COUNTED_EXECUTION_STATUSES.has(status)) return;
    const nextRunCount = (auto.runCount ?? 0) + 1;
    const isOneShot = isOneShotAutomation(auto);
    const reachedMax = isOneShot || (auto.maxRuns != null && nextRunCount >= auto.maxRuns);
    await this.db
      .update(automations)
      .set({
        runCount: nextRunCount,
        lastRunAt: now,
        ...(reachedMax ? { enabled: false, runAt: null } : auto.runAt != null ? { runAt: null } : {}),
      })
      .where(eq(automations.id, auto.id));
  }

  /**
   * Prevents due `runAt` / `@once` automations from spinning every 10-second tick forever
   * on terminal targets, offline hosts, or repeated execution errors.
   */
  private async settleDueRunAtOnNonCountedStatus(
    auto: typeof automations.$inferSelect,
    now: Date,
    status:
      | 'skipped_missing_target'
      | 'skipped_terminal'
      | 'skipped_offline'
      | 'skipped_empty'
      | 'skipped_busy'
      | 'skipped_waiting_human'
      | 'failed',
  ): Promise<void> {
    const runAtMs = parseRunAtMs(auto.runAt);
    if (runAtMs === null || now.getTime() < runAtMs) return;

    const isOneShot = isOneShotAutomation(auto);
    if (
      status === 'skipped_missing_target' ||
      status === 'skipped_terminal' ||
      status === 'skipped_empty'
    ) {
      await this.db
        .update(automations)
        .set(isOneShot ? { enabled: false, runAt: null, lastRunAt: now } : { runAt: null, lastRunAt: now })
        .where(eq(automations.id, auto.id));
      return;
    }

    if (status === 'skipped_busy' || status === 'skipped_waiting_human') {
      await this.db
        .update(automations)
        .set({ runAt: new Date(now.getTime() + 60_000), lastRunAt: now })
        .where(eq(automations.id, auto.id));
      return;
    }

    if (status === 'skipped_offline') {
      if (isOneShot && auto.offlinePolicy === 'skip') {
        await this.db
          .update(automations)
          .set({ enabled: false, runAt: null, lastRunAt: now })
          .where(eq(automations.id, auto.id));
      } else {
        await this.db
          .update(automations)
          .set({ runAt: new Date(now.getTime() + 60_000), lastRunAt: now })
          .where(eq(automations.id, auto.id));
      }
      return;
    }

    // status === 'failed'
    if (!isOneShot) {
      await this.db
        .update(automations)
        .set({ runAt: null, lastRunAt: now })
        .where(eq(automations.id, auto.id));
      return;
    }
    const recentRuns = await this.db
      .select({ status: automationRuns.status })
      .from(automationRuns)
      .where(eq(automationRuns.automationId, auto.id))
      .orderBy(desc(automationRuns.triggeredAt))
      .limit(3);
    const exhaustedRetries =
      recentRuns.length >= 3 && recentRuns.every((r) => r.status === 'failed');
    await this.db
      .update(automations)
      .set(
        exhaustedRetries
          ? { enabled: false, runAt: null, lastRunAt: now }
          : { runAt: new Date(now.getTime() + 60_000), lastRunAt: now },
      )
      .where(eq(automations.id, auto.id));
  }

  async syncTaskWatchdog(
    taskId: string,
    opts: {
      enabled: boolean;
      prompt?: string;
      cronExpr?: string;
      reviveIfStopped?: boolean;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ ok: true; taskId: string; watchdogEnabled: boolean; automationId: string | null }> {
    const [targetTask] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!targetTask) {
      throw new Error('Target task not found');
    }

    const existing = await this.db
      .select()
      .from(automations)
      .where(and(eq(automations.mode, 'watchdog_task'), eq(automations.targetTaskId, taskId)))
      .orderBy(desc(automations.createdAt));

    await this.db
      .update(tasks)
      .set({ watchdogEnabled: opts.enabled, updatedAt: new Date() })
      .where(eq(tasks.id, taskId));

    let watchdogAutoId: string | null = existing[0]?.id ?? null;

    if (existing.length > 0) {
      const updates: Partial<typeof automations.$inferInsert> = {
        enabled: opts.enabled,
        runAt: null,
      };
      if (opts.prompt !== undefined) {
        updates.prompt = opts.prompt.trim()
          ? opts.prompt.trim()
          : buildWatchdogPromptForTask(targetTask);
      } else if (isAutoManagedWatchdogPrompt(existing[0]?.prompt)) {
        updates.prompt = buildWatchdogPromptForTask(targetTask);
      }
      if (opts.cronExpr !== undefined && opts.cronExpr.trim()) {
        const trimmedCron = opts.cronExpr.trim();
        if (!isValidFiveFieldCronExpr(trimmedCron)) {
          throw new Error('cronExpr must be a valid 5-field cron expression');
        }
        updates.cronExpr = trimmedCron;
      }
      await this.db.update(automations).set(updates).where(eq(automations.id, existing[0]!.id));
      // Disable any duplicate watchdog automations targeting the same task
      if (existing.length > 1) {
        const dupIds = existing.slice(1).map((r) => r.id);
        await this.db.update(automations).set({ enabled: false }).where(inArray(automations.id, dupIds));
      }
    } else if (opts.enabled) {
      const cronExpr = opts.cronExpr?.trim() || '*/3 * * * *';
      if (!isValidFiveFieldCronExpr(cronExpr)) {
        throw new Error('cronExpr must be a valid 5-field cron expression');
      }
      const id = `auto_wd_${taskId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      await this.db.insert(automations).values({
        id,
        projectId: targetTask.projectId,
        hostId: targetTask.hostId,
        name: `${targetTask.title.slice(0, 48)} · 防停守护`,
        cronExpr,
        timezone: 'Asia/Shanghai',
        mode: 'watchdog_task',
        targetTaskId: taskId,
        prompt: buildWatchdogPromptForTask(targetTask, opts.prompt),
        harness: targetTask.harness,
        channelId: targetTask.channelId ?? null,
        model: targetTask.model,
        effort: targetTask.effort,
        offlinePolicy: 'skip',
        enabled: true,
      });
      watchdogAutoId = id;
    }

    this.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, watchdogEnabled: opts.enabled }),
    );

    await recordAudit(this.db, {
      actor: opts.actor,
      action: opts.enabled ? 'task.watchdog_enabled' : 'task.watchdog_disabled',
      targetType: 'task',
      targetId: taskId,
      detail: { automationId: watchdogAutoId, enabled: opts.enabled },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    if (
      opts.enabled &&
      opts.reviveIfStopped &&
      watchdogAutoId &&
      (targetTask.status === 'review' || targetTask.status === 'failed')
    ) {
      await this.trigger(watchdogAutoId, opts.actor, opts.ip, opts.userAgent).catch(() => null);
    }

    return { ok: true, taskId, watchdogEnabled: opts.enabled, automationId: watchdogAutoId };
  }

  async reconcileTaskWatchdogFlag(
    taskId: string,
    opts?: {
      preferredAutomationId?: string;
      actor?: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<boolean> {
    const [targetTask] = await this.db
      .select({ id: tasks.id, watchdogEnabled: tasks.watchdogEnabled })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!targetTask) return false;

    const activeRows = await this.db
      .select({ id: automations.id })
      .from(automations)
      .where(
        and(
          eq(automations.mode, 'watchdog_task'),
          eq(automations.targetTaskId, taskId),
          eq(automations.enabled, true),
        ),
      )
      .orderBy(desc(automations.createdAt));

    if (activeRows.length > 1) {
      const keepId =
        opts?.preferredAutomationId && activeRows.some((r) => r.id === opts.preferredAutomationId)
          ? opts.preferredAutomationId
          : activeRows[0]!.id;
      const dupIds = activeRows.filter((r) => r.id !== keepId).map((r) => r.id);
      if (dupIds.length > 0) {
        await this.db
          .update(automations)
          .set({ enabled: false })
          .where(inArray(automations.id, dupIds));
      }
    }

    const nextEnabled = activeRows.length > 0;
    if (Boolean(targetTask.watchdogEnabled) !== nextEnabled) {
      await this.db
        .update(tasks)
        .set({ watchdogEnabled: nextEnabled, updatedAt: new Date() })
        .where(eq(tasks.id, taskId));
      this.hub.broadcastToClients(
        createWSFrame('task.updated', { taskId, watchdogEnabled: nextEnabled }),
      );
      if (opts?.actor) {
        await recordAudit(this.db, {
          actor: opts.actor,
          action: nextEnabled ? 'task.watchdog_enabled' : 'task.watchdog_disabled',
          targetType: 'task',
          targetId: taskId,
          detail: {
            automationId: opts?.preferredAutomationId ?? activeRows[0]?.id ?? null,
            enabled: nextEnabled,
          },
          ip: opts.ip,
          userAgent: opts.userAgent,
        });
      }
    }
    return nextEnabled;
  }

  async ensureWorkflowExists(workflowId: string): Promise<void> {
    if (typeof this.workflowEngine?.seedBuiltins === 'function') {
      await this.workflowEngine.seedBuiltins();
    }
    const [wf] = await this.db
      .select({ id: workflows.id })
      .from(workflows)
      .where(eq(workflows.id, workflowId))
      .limit(1);
    if (!wf) {
      throw new Error('Workflow not found');
    }
  }

  async createSchedule(input: CreateScheduleInput): Promise<typeof automations.$inferSelect> {
    const mode: AutomationMode = input.mode ?? 'task';
    const targetTaskId = input.targetTaskId?.trim() || null;

    if (mode === 'watchdog_task' && targetTaskId) {
      const res = await this.syncTaskWatchdog(targetTaskId, {
        enabled: input.enabled ?? true,
        prompt: input.prompt,
        cronExpr: input.cronExpr,
        reviveIfStopped: false,
        actor: input.actor,
        ip: input.ip,
        userAgent: input.userAgent,
      });
      if (!res.automationId) {
        throw new Error('Failed to create watchdog automation');
      }
      const [row] = await this.db
        .select()
        .from(automations)
        .where(eq(automations.id, res.automationId))
        .limit(1);
      if (!row) throw new Error('Watchdog automation not found');
      return row;
    }

    let effectiveRunAt: Date | null = null;
    if (typeof input.delaySeconds === 'number' && Number.isFinite(input.delaySeconds)) {
      if (input.delaySeconds <= 0) {
        throw new Error('delaySeconds must be greater than 0');
      }
      effectiveRunAt = new Date(Date.now() + input.delaySeconds * 1000);
    } else if (input.runAt) {
      const parsedDate = input.runAt instanceof Date ? input.runAt : new Date(input.runAt);
      if (!Number.isFinite(parsedDate.getTime())) {
        throw new Error('Invalid runAt timestamp');
      }
      effectiveRunAt = parsedDate;
    }

    const rawCron = input.cronExpr?.trim() ?? '';
    const effectiveCronExpr = rawCron || (effectiveRunAt ? '@once' : '');
    if (!effectiveCronExpr) {
      throw new Error('Either cronExpr (5-field) or delaySeconds/runAt is required');
    }
    if (!isValidCronExpr(effectiveCronExpr)) {
      throw new Error('cronExpr must be a valid 5-field cron expression or @once');
    }
    if (effectiveCronExpr === '@once' && !effectiveRunAt) {
      throw new Error('One-shot schedule (@once) requires delaySeconds or runAt');
    }

    const effectiveTimezone = input.timezone?.trim() || 'Asia/Shanghai';
    if (!isValidTimeZone(effectiveTimezone)) {
      throw new Error(`Invalid IANA timezone: ${effectiveTimezone}`);
    }

    const effectiveMaxRuns =
      input.maxRuns !== undefined
        ? input.maxRuns
        : effectiveCronExpr === '@once'
          ? 1
          : null;

    let projectId = input.projectId?.trim() || '';
    let hostId = '';
    let harness: HarnessKind = input.harness ?? 'codex';
    let channelId: string | null = input.channelId !== undefined ? input.channelId : null;
    let model = input.model ?? 'gpt-6.2-sol';
    let effort = input.effort ?? 'high';
    let resolvedTargetTaskId: string | null = null;
    const resolvedWorkflowId = input.workflowId?.trim() || null;

    if (mode === 'workflow') {
      if (!resolvedWorkflowId) {
        throw new Error('workflowId is required for workflow mode');
      }
      await this.ensureWorkflowExists(resolvedWorkflowId);
    }

    if (mode === 'wake_task' || mode === 'watchdog_task') {
      if (!targetTaskId) {
        throw new Error('targetTaskId is required for watchdog_task and wake_task modes');
      }
      const [targetTask] = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, targetTaskId))
        .limit(1);
      if (!targetTask) {
        throw new Error('Target task not found');
      }
      projectId = targetTask.projectId;
      hostId = targetTask.hostId;
      resolvedTargetTaskId = targetTask.id;
      harness = input.harness ?? (targetTask.harness as HarnessKind);
      channelId = input.channelId !== undefined ? input.channelId : (targetTask.channelId ?? null);
      model = input.model ?? targetTask.model;
      effort = input.effort ?? targetTask.effort;
    } else {
      if (!projectId) {
        throw new Error('projectId is required');
      }
      if (mode === 'backlog_drain' && projectId.startsWith('proj_chat_')) {
        throw new Error('backlog_drain requires a code repository project');
      }
      const [proj] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!proj) {
        throw new Error('Project not found');
      }
      projectId = proj.id;
      hostId = proj.hostId;
    }

    const drainSpec =
      mode === 'backlog_drain'
        ? (() => {
            const parsed = parseBacklogDrainAutomationSpec(input.prompt);
            const effMode = input.drainMode ?? parsed.mode;
            const effConc =
              effMode === 'serial'
                ? 1
                : Math.max(2, Math.min(3, input.maxConcurrency ?? parsed.maxConcurrency ?? 2));
            return { mode: effMode, maxConcurrency: effConc };
          })()
        : null;
    const effectivePrompt =
      mode === 'backlog_drain' && drainSpec
        ? formatBacklogDrainAutomationPrompt(input.prompt, drainSpec.mode, drainSpec.maxConcurrency)
        : (input.prompt ?? '');

    const id = `auto_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const defaultName =
      mode === 'wake_task'
        ? `定时唤醒 ${resolvedTargetTaskId}`
        : mode === 'backlog_drain'
          ? drainSpec?.mode === 'serial'
            ? '定时串行修复问题池全部待修'
            : '定时并发修复问题池全部待修'
          : effectiveCronExpr === '@once'
            ? '单次延时任务'
            : '定时任务';

    await this.db.insert(automations).values({
      id,
      projectId,
      hostId,
      name: input.name?.trim() || defaultName,
      cronExpr: effectiveCronExpr,
      timezone: effectiveTimezone,
      mode,
      workflowId: mode === 'workflow' ? resolvedWorkflowId : (resolvedWorkflowId ?? null),
      targetTaskId: resolvedTargetTaskId,
      prompt: effectivePrompt,
      harness,
      channelId,
      model,
      effort,
      offlinePolicy: input.offlinePolicy ?? (mode === 'wake_task' ? 'skip' : 'queue'),
      enabled: input.enabled ?? true,
      runAt: effectiveRunAt,
      maxRuns: effectiveMaxRuns,
      runCount: 0,
    });

    await recordAudit(this.db, {
      actor: input.actor,
      action: 'automation.created',
      targetType: 'automation',
      targetId: id,
      detail: {
        name: input.name?.trim() || defaultName,
        mode,
        targetTaskId: resolvedTargetTaskId,
        cronExpr: effectiveCronExpr,
        runAt: effectiveRunAt ? effectiveRunAt.toISOString() : null,
        maxRuns: effectiveMaxRuns,
        timezone: input.timezone?.trim() || 'Asia/Shanghai',
        offlinePolicy: input.offlinePolicy ?? (mode === 'wake_task' ? 'skip' : 'queue'),
      },
      ip: input.ip,
      userAgent: input.userAgent,
    });

    const [created] = await this.db
      .select()
      .from(automations)
      .where(eq(automations.id, id))
      .limit(1);
    return created!;
  }

  async listSchedules(filter?: { targetTaskId?: string; projectId?: string }) {
    const all = await this.db.select().from(automations).orderBy(desc(automations.createdAt));
    const items = all
      .filter((a) => {
        if (filter?.targetTaskId && a.targetTaskId !== filter.targetTaskId) return false;
        if (filter?.projectId && a.projectId !== filter.projectId) return false;
        return true;
      })
      .map(withBacklogDrainFields);
    const runs = await this.db
      .select()
      .from(automationRuns)
      .orderBy(desc(automationRuns.triggeredAt))
      .limit(50);
    const itemIds = new Set(items.map((i) => i.id));
    const recentRuns =
      filter?.targetTaskId || filter?.projectId
        ? runs.filter((r) => itemIds.has(r.automationId))
        : runs;
    return { items, recentRuns };
  }

  async deleteSchedule(opts: {
    scheduleId?: string;
    targetTaskId?: string;
    mode?: AutomationMode;
    actor: string;
  }): Promise<{ ok: true; deletedIds: string[] }> {
    let targets: Array<typeof automations.$inferSelect> = [];
    if (opts.scheduleId?.trim()) {
      const [row] = await this.db
        .select()
        .from(automations)
        .where(eq(automations.id, opts.scheduleId.trim()))
        .limit(1);
      if (row) targets = [row];
    } else if (opts.targetTaskId?.trim()) {
      const targetMode = opts.mode ?? 'watchdog_task';
      targets = await this.db
        .select()
        .from(automations)
        .where(
          and(
            eq(automations.targetTaskId, opts.targetTaskId.trim()),
            eq(automations.mode, targetMode),
          ),
        );
    }

    const deletedIds: string[] = [];
    for (const row of targets) {
      await this.db.delete(automations).where(eq(automations.id, row.id));
      deletedIds.push(row.id);
      if (row.mode === 'watchdog_task' && row.targetTaskId) {
        const remaining = await this.db
          .select({ id: automations.id })
          .from(automations)
          .where(
            and(
              eq(automations.mode, 'watchdog_task'),
              eq(automations.targetTaskId, row.targetTaskId),
              eq(automations.enabled, true),
            ),
          )
          .limit(1);
        if (remaining.length === 0) {
          await this.db
            .update(tasks)
            .set({ watchdogEnabled: false, updatedAt: new Date() })
            .where(eq(tasks.id, row.targetTaskId));
          this.hub.broadcastToClients(
            createWSFrame('task.updated', {
              taskId: row.targetTaskId,
              watchdogEnabled: false,
            }),
          );
        }
      }
    }

    return { ok: true, deletedIds };
  }

  private async expandPromptMacros(
    rawPrompt: string,
    autoCtx?: { projectId?: string | null; runCount?: number | null },
  ): Promise<string> {
    let rendered = rawPrompt;

    if (this.learningService && rendered.includes('{{SELF_EVOLUTION_DIGEST}}')) {
      const digest = await this.learningService
        .buildSelfEvolutionDigestMarkdown(autoCtx?.projectId ?? null, autoCtx?.runCount ?? 0)
        .catch(() => '[自进化遥测摘要暂不可用]');
      rendered = rendered.replaceAll('{{SELF_EVOLUTION_DIGEST}}', digest);
    }

    if (this.learningService) {
      const sigMatches = Array.from(rendered.matchAll(/\{\{LEARNING_SIGNALS:([a-zA-Z0-9_-]+)\}\}/g));
      for (const pid of Array.from(new Set(sigMatches.map((m) => m[1]!)))) {
        const digest = await this.learningService
          .buildSelfEvolutionDigestMarkdown(pid, autoCtx?.runCount ?? 0)
          .catch(() => `[项目 ${pid} 自进化遥测摘要暂不可用]`);
        rendered = rendered.replaceAll(`{{LEARNING_SIGNALS:${pid}}}`, digest);
      }
    }

    const pattern = /\{\{TASK_SNAPSHOT:([a-zA-Z0-9_-]+)\}\}/g;
    const matches = Array.from(rendered.matchAll(pattern));
    if (matches.length === 0) return rendered;

    const uniqueIds = Array.from(new Set(matches.map((m) => m[1])));
    for (const targetId of uniqueIds) {
      const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, targetId)).limit(1);
      if (!taskRow) {
        rendered = rendered.replaceAll(
          `{{TASK_SNAPSHOT:${targetId}}}`,
          `[任务快照 ${targetId}]: 未找到该任务`,
        );
        continue;
      }

      const [taskSessions, childTasks, recentEvents] = await Promise.all([
        this.db
          .select()
          .from(sessions)
          .where(eq(sessions.taskId, targetId))
          .orderBy(desc(sessions.startedAt))
          .limit(10),
        this.db
          .select({ id: tasks.id, status: tasks.status })
          .from(tasks)
          .where(eq(tasks.parentTaskId, targetId)),
        this.db
          .select({
            createdAt: hostEvents.createdAt,
            eventType: hostEvents.eventType,
            payloadJson: hostEvents.payloadJson,
          })
          .from(hostEvents)
          .where(
            and(
              eq(hostEvents.taskId, targetId),
              notInArray(hostEvents.eventType, ['token_delta', 'thinking_delta', 'reasoning']),
            ),
          )
          .orderBy(desc(hostEvents.createdAt))
          .limit(6),
      ]);

      const latestPrimary = taskSessions.find((s) => !isSideChannelRole(s.role)) ?? null;
      const childCounts = new Map<string, number>();
      for (const ch of childTasks) {
        childCounts.set(ch.status, (childCounts.get(ch.status) ?? 0) + 1);
      }
      const childSummary =
        childTasks.length > 0
          ? Array.from(childCounts.entries())
              .map(([st, cnt]) => `${st}:${cnt}`)
              .join(', ')
          : '无子任务';

      const eventLines = recentEvents
        .map(
          (ev) =>
            `  - [${ev.createdAt instanceof Date ? ev.createdAt.toISOString() : String(ev.createdAt)}] ${ev.eventType}: ${summarizeEventPayload(ev.payloadJson)}`,
        )
        .join('\n');

      const snapshot = [
        `[任务快照 ${taskRow.id}] ${taskRow.title}`,
        `- 状态: ${taskRow.status} (lifecycle=${taskRow.lifecycleState})`,
        `- 执行器: ${taskRow.harness}/${taskRow.model} (effort=${taskRow.effort})`,
        `- 最近更新: ${taskRow.updatedAt instanceof Date ? taskRow.updatedAt.toISOString() : String(taskRow.updatedAt)}`,
        `- 主会话: ${
          latestPrimary
            ? `${latestPrimary.id} (${latestPrimary.status}, started=${latestPrimary.startedAt.toISOString()}, ended=${latestPrimary.endedAt ? latestPrimary.endedAt.toISOString() : 'active'})`
            : '无'
        }`,
        `- 子任务分布 (${childTasks.length}): ${childSummary}`,
        `- 最近 6 条关键事件:\n${eventLines || '  - 无近期事件'}`,
      ].join('\n');

      rendered = rendered.replaceAll(`{{TASK_SNAPSHOT:${targetId}}}`, snapshot);
    }

    return rendered;
  }

  private async recordRunAndTouch(
    autoId: string,
    now: Date,
    status: string,
    taskId: string | null,
    note: string,
    persistRun: boolean,
  ): Promise<string> {
    const runId = `arun_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (persistRun) {
      await this.db.insert(automationRuns).values({
        id: runId,
        automationId: autoId,
        taskId,
        status,
        note,
        triggeredAt: now,
      });
    }
    await this.db.update(automations).set({ lastRunAt: now }).where(eq(automations.id, autoId));
    return runId;
  }

  private async triggerExistingTask(
    auto: typeof automations.$inferSelect,
    now: Date,
    actor: string,
    ip?: string,
    userAgent?: string,
  ) {
    const isCron = actor === 'system:cron';
    if (!this.sessionService) {
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'failed',
        auto.targetTaskId ?? null,
        'SessionService unavailable for existing-task automation',
        true,
      );
      await this.settleDueRunAtOnNonCountedStatus(auto, now, 'failed');
      return { ok: false, runId, status: 'failed', taskId: auto.targetTaskId ?? null };
    }

    const targetTaskId = auto.targetTaskId?.trim();
    if (!targetTaskId) {
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'skipped_missing_target',
        null,
        'Missing targetTaskId',
        true,
      );
      await this.settleDueRunAtOnNonCountedStatus(auto, now, 'skipped_missing_target');
      return { ok: true, runId, status: 'skipped_missing_target', taskId: null };
    }

    const [targetTask] = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, targetTaskId))
      .limit(1);

    // System 1 (Self-Evolution Foundation) scheduled automation runs through its dedicated
    // incremental external-transcript harvester & quota-aware AI refinement pipeline.
    if (
      this.learningService &&
      (auto.id === FOUNDATION_AUTOMATION_ID || targetTask?.source === FOUNDATION_CARRIER_SOURCE)
    ) {
      const res = await this.learningService.runScheduledFoundationAutomation(auto, now, actor);
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        res.status,
        res.taskId,
        res.note,
        res.persistRun,
      );
      await this.finalizeExecutionAccounting(auto, now, res.status);
      await recordAudit(this.db, {
        actor,
        action: 'automation.triggered',
        targetType: 'automation',
        targetId: auto.id,
        detail: { runId, mode: auto.mode, taskId: res.taskId, status: res.status },
        ip,
        userAgent,
      });
      return { ok: true, runId, status: res.status, taskId: res.taskId };
    }
    if (!targetTask) {
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'skipped_missing_target',
        targetTaskId,
        `Target task ${targetTaskId} not found`,
        true,
      );
      await this.settleDueRunAtOnNonCountedStatus(auto, now, 'skipped_missing_target');
      return { ok: true, runId, status: 'skipped_missing_target', taskId: targetTaskId };
    }

    const isResident = isResidentEvolutionTask(targetTask);
    if (
      (!isResident && targetTask.status === 'completed') ||
      targetTask.status === 'cancelled' ||
      targetTask.archivedAt != null
    ) {
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'skipped_terminal',
        targetTask.id,
        `Target task is terminal (${targetTask.status})`,
        !isCron,
      );
      await this.settleDueRunAtOnNonCountedStatus(auto, now, 'skipped_terminal');
      return { ok: true, runId, status: 'skipped_terminal', taskId: targetTask.id };
    }

    const [pendingApprovalRows, taskSessions] = await Promise.all([
      this.db
        .select({ id: approvals.id, category: approvals.category })
        .from(approvals)
        .where(and(eq(approvals.taskId, targetTask.id), eq(approvals.status, 'pending')))
        .limit(10),
      this.db
        .select()
        .from(sessions)
        .where(eq(sessions.taskId, targetTask.id))
        .orderBy(desc(sessions.startedAt))
        .limit(15),
    ]);
    // Async `optimization_review` proposals belong to completed isolated sandboxes, not a
    // suspended CLI tool turn, so they must not block subsequent scheduled/manual scans.
    const pendingApproval =
      pendingApprovalRows.find((a) => a.category !== 'optimization_review') ?? null;
    const latestPrimary = taskSessions.find((s) => !isSideChannelRole(s.role)) ?? null;

    if (auto.mode === 'watchdog_task') {
      const dueWatchdogRunAtMs = parseRunAtMs(auto.runAt);
      if (dueWatchdogRunAtMs !== null && now.getTime() >= dueWatchdogRunAtMs) {
        await this.db
          .update(automations)
          .set({ runAt: null })
          .where(eq(automations.id, auto.id));
        auto = { ...auto, runAt: null };
      }

      // 1. Human gate safety
      if (
        pendingApproval ||
        targetTask.status === 'waiting_approval' ||
        targetTask.status === 'plan_review'
      ) {
        const runId = await this.recordRunAndTouch(
          auto.id,
          now,
          'skipped_waiting_human',
          targetTask.id,
          `Waiting for human input (${targetTask.status})`,
          !isCron,
        );
        return { ok: true, runId, status: 'skipped_waiting_human', taskId: targetTask.id };
      }

      // 2. Manual user interrupt safety
      if (latestPrimary?.status === 'interrupted') {
        const [latestStatusEv] = await this.db
          .select({ payloadJson: hostEvents.payloadJson })
          .from(hostEvents)
          .where(
            and(
              eq(hostEvents.taskId, targetTask.id),
              eq(hostEvents.sessionId, latestPrimary.id),
              eq(hostEvents.eventType, 'status'),
            ),
          )
          .orderBy(desc(hostEvents.createdAt))
          .limit(1);
        const statusPayload = (latestStatusEv?.payloadJson ?? {}) as Record<string, unknown>;
        const isInfraInterrupt =
          statusPayload.kind === 'host_interrupted' ||
          statusPayload.reason === 'host_process_restarted' ||
          statusPayload.reason === 'host_disconnected';
        if (!isInfraInterrupt) {
          const runId = await this.recordRunAndTouch(
            auto.id,
            now,
            'skipped_user_interrupted',
            targetTask.id,
            'Latest primary session was manually interrupted by user',
            !isCron,
          );
          return { ok: true, runId, status: 'skipped_user_interrupted', taskId: targetTask.id };
        }
      }

      // 3. Completion marker auto-stop (standalone `[WATCHDOG_DONE]` line only)
      const msgWhere = latestPrimary
        ? and(
            eq(hostEvents.taskId, targetTask.id),
            eq(hostEvents.sessionId, latestPrimary.id),
            eq(hostEvents.eventType, 'message'),
          )
        : and(eq(hostEvents.taskId, targetTask.id), eq(hostEvents.eventType, 'message'));
      const recentMsgs = await this.db
        .select({ payloadJson: hostEvents.payloadJson })
        .from(hostEvents)
        .where(msgWhere)
        .orderBy(desc(hostEvents.createdAt), desc(hostEvents.seq))
        .limit(25);
      const assistantText = recentMsgs
        .reverse()
        .map((m) => {
          const p = (m.payloadJson ?? {}) as Record<string, unknown>;
          return p.role === 'assistant' && typeof p.text === 'string' ? p.text : '';
        })
        .join('');
      if (hasStandaloneWatchdogDoneMarker(assistantText)) {
        const runId = `arun_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await this.db.insert(automationRuns).values({
          id: runId,
          automationId: auto.id,
          taskId: targetTask.id,
          status: 'completed_target',
          note: 'Target task emitted [WATCHDOG_DONE]; watchdog auto-disabled',
          triggeredAt: now,
        });
        await this.db
          .update(automations)
          .set({ enabled: false, lastRunAt: now, runCount: (auto.runCount ?? 0) + 1 })
          .where(eq(automations.id, auto.id));
        await this.db
          .update(tasks)
          .set({ watchdogEnabled: false, updatedAt: now })
          .where(eq(tasks.id, targetTask.id));
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            taskId: targetTask.id,
            watchdogEnabled: false,
          }),
        );
        return { ok: true, runId, status: 'completed_target', taskId: targetTask.id };
      }

      // 4. Healthy running check
      const [latestEv] = await this.db
        .select({ createdAt: hostEvents.createdAt })
        .from(hostEvents)
        .where(eq(hostEvents.taskId, targetTask.id))
        .orderBy(desc(hostEvents.createdAt))
        .limit(1);
      const hasLiveSession =
        latestPrimary != null &&
        ['starting', 'running', 'waiting_approval'].includes(latestPrimary.status);
      const latestEventMs =
        latestEv?.createdAt instanceof Date
          ? latestEv.createdAt.getTime()
          : targetTask.updatedAt.getTime();
      const idleMs = Date.now() - latestEventMs;
      if (
        (targetTask.status === 'running' || targetTask.status === 'queued') &&
        hasLiveSession &&
        idleMs < 15 * 60_000
      ) {
        const runId = await this.recordRunAndTouch(
          auto.id,
          now,
          'healthy_running',
          targetTask.id,
          `Healthy running (last event ${Math.round(idleMs / 1000)}s ago)`,
          !isCron,
        );
        return { ok: true, runId, status: 'healthy_running', taskId: targetTask.id };
      }

      // 4b. Subtask-aware orchestrator check (do not nag parent while dispatched subtasks are running)
      const childTasks = await this.db
        .select({ id: tasks.id, status: tasks.status, updatedAt: tasks.updatedAt })
        .from(tasks)
        .where(and(eq(tasks.parentTaskId, targetTask.id), isNull(tasks.archivedAt)));
      const activeChildren = childTasks.filter((c) =>
        ['queued', 'running', 'waiting_approval', 'plan_review'].includes(c.status),
      );
      if (activeChildren.length > 0) {
        const activeChildIds = activeChildren.map((c) => c.id);
        const [latestChildEv] = await this.db
          .select({ createdAt: hostEvents.createdAt })
          .from(hostEvents)
          .where(inArray(hostEvents.taskId, activeChildIds))
          .orderBy(desc(hostEvents.createdAt))
          .limit(1);
        const latestChildUpdateMs = Math.max(
          ...activeChildren.map((c) => (c.updatedAt instanceof Date ? c.updatedAt.getTime() : 0)),
        );
        const childActiveMs = Math.max(
          latestChildEv?.createdAt instanceof Date ? latestChildEv.createdAt.getTime() : 0,
          latestChildUpdateMs,
        );
        const childIdleMs = childActiveMs > 0 ? Date.now() - childActiveMs : 0;
        if (childIdleMs < 20 * 60_000) {
          const runId = await this.recordRunAndTouch(
            auto.id,
            now,
            'healthy_waiting_subtasks',
            targetTask.id,
            `Waiting for ${activeChildren.length} active subtask(s) (last child activity ${Math.round(childIdleMs / 1000)}s ago)`,
            !isCron,
          );
          return { ok: true, runId, status: 'healthy_waiting_subtasks', taskId: targetTask.id };
        }
      } else if (childTasks.length > 0) {
        const latestSettledMs = Math.max(
          ...childTasks.map((c) => (c.updatedAt instanceof Date ? c.updatedAt.getTime() : 0)),
        );
        if (latestSettledMs > 0 && Date.now() - latestSettledMs < 60_000) {
          const runId = await this.recordRunAndTouch(
            auto.id,
            now,
            'healthy_waiting_subtasks',
            targetTask.id,
            'Grace window (<60s) for [SUBTASK_EVENT] parent resume callback',
            !isCron,
          );
          return { ok: true, runId, status: 'healthy_waiting_subtasks', taskId: targetTask.id };
        }
      }

      // 5. Host online check
      if (!this.hub.isHostOnline(targetTask.hostId)) {
        const runId = await this.recordRunAndTouch(
          auto.id,
          now,
          'skipped_offline',
          targetTask.id,
          'Target host offline during watchdog revival',
          true,
        );
        return { ok: true, runId, status: 'skipped_offline', taskId: targetTask.id };
      }

      // 6. Failure backoff
      if (targetTask.status === 'failed') {
        const recentRuns = await this.db
          .select({ status: automationRuns.status, triggeredAt: automationRuns.triggeredAt })
          .from(automationRuns)
          .where(eq(automationRuns.automationId, auto.id))
          .orderBy(desc(automationRuns.triggeredAt))
          .limit(3);
        const cutoffMs = now.getTime() - 45 * 60_000;
        const threeRecentRevivals =
          recentRuns.length === 3 &&
          recentRuns.every(
            (r) =>
              r.status === 'revived' &&
              r.triggeredAt instanceof Date &&
              r.triggeredAt.getTime() >= cutoffMs,
          );
        let hitBackoff = false;
        if (threeRecentRevivals && recentRuns[0]?.triggeredAt instanceof Date) {
          const [progressEv] = await this.db
            .select({ id: hostEvents.id })
            .from(hostEvents)
            .where(
              and(
                eq(hostEvents.taskId, targetTask.id),
                eq(hostEvents.eventType, 'tool_call'),
                gt(hostEvents.createdAt, recentRuns[0].triggeredAt),
              ),
            )
            .limit(1);
          hitBackoff = !progressEv;
        }
        if (hitBackoff) {
          const runId = await this.recordRunAndTouch(
            auto.id,
            now,
            'skipped_backoff',
            targetTask.id,
            'Backed off after 3 consecutive revivals with zero tool_call progress since last revival',
            true,
          );
          return { ok: true, runId, status: 'skipped_backoff', taskId: targetTask.id };
        }
      }

      // 7. Revive target task (if a live session stalled >= 15m, interrupt it first to release turnMu)
      let status = 'revived';
      let note = hasLiveSession
        ? `Interrupted stalled live session (idle ${Math.round(idleMs / 60_000)}m) and revived`
        : `Revived task from status=${targetTask.status}`;
      try {
        let taskForRevive = targetTask;
        if (hasLiveSession && typeof this.sessionService.interruptTask === 'function') {
          await this.sessionService.interruptTask(targetTask, actor).catch(() => {});
          const [freshTask] = await this.db
            .select()
            .from(tasks)
            .where(eq(tasks.id, targetTask.id))
            .limit(1);
          taskForRevive = freshTask ?? { ...targetTask, status: 'review' };
        }
        const renderedPrompt = await this.expandPromptMacros(
          buildWatchdogPromptForTask(targetTask, auto.prompt),
          { projectId: auto.projectId, runCount: auto.runCount },
        );
        await this.sessionService.sendMessage(
          taskForRevive,
          renderedPrompt,
          undefined,
          actor,
          ip,
          userAgent,
        );
      } catch (err) {
        status = 'failed';
        note = (err as Error).message;
      }

      const runId = await this.recordRunAndTouch(auto.id, now, status, targetTask.id, note, true);
      await this.finalizeExecutionAccounting(auto, now, status);
      await recordAudit(this.db, {
        actor,
        action: 'automation.triggered',
        targetType: 'automation',
        targetId: auto.id,
        detail: { runId, mode: auto.mode, taskId: targetTask.id, status },
        ip,
        userAgent,
      });
      return { ok: true, runId, status, taskId: targetTask.id };
    }

    // mode === 'wake_task'
    if (
      pendingApproval ||
      targetTask.status === 'running' ||
      targetTask.status === 'waiting_approval' ||
      targetTask.status === 'plan_review' ||
      (latestPrimary != null && ['starting', 'running'].includes(latestPrimary.status))
    ) {
      // Postpone due one-shot wake_task timer by 30s so it never gets lost mid-turn
      const dueWakeRunAtMs = parseRunAtMs(auto.runAt);
      if (dueWakeRunAtMs !== null && now.getTime() >= dueWakeRunAtMs) {
        await this.db
          .update(automations)
          .set({ runAt: new Date(now.getTime() + 30_000), lastRunAt: now })
          .where(eq(automations.id, auto.id));
      }
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'skipped_busy',
        targetTask.id,
        `Target task is currently active (${targetTask.status})`,
        !isCron,
      );
      return { ok: true, runId, status: 'skipped_busy', taskId: targetTask.id };
    }

    if (!this.hub.isHostOnline(targetTask.hostId)) {
      const runId = await this.recordRunAndTouch(
        auto.id,
        now,
        'skipped_offline',
        targetTask.id,
        'Target host offline',
        true,
      );
      await this.settleDueRunAtOnNonCountedStatus(auto, now, 'skipped_offline');
      return { ok: true, runId, status: 'skipped_offline', taskId: targetTask.id };
    }

    const priorTaskStatus = targetTask.status;
    let status = 'woken';
    let note = `Woke existing task ${targetTask.id}`;
    let optimizationRunId: string | undefined;
    let disposalPolicy: 'auto_merge_low_risk' | 'review_card' | undefined;
    try {
      const renderedPrompt = await this.expandPromptMacros(auto.prompt || auto.name, {
        projectId: auto.projectId,
        runCount: auto.runCount,
      });
      if (isResident && this.learningService) {
        const woke = await this.learningService.wakeResidentForScheduledScan(
          targetTask,
          renderedPrompt,
          actor,
          ip,
          userAgent,
        );
        optimizationRunId = woke.optimizationRunId;
        disposalPolicy = woke.disposalPolicy;
        if (woke.skippedReason) {
          status =
            woke.skippedReason === 'review_backlog_cap'
              ? 'skipped_waiting_human'
              : 'skipped_busy';
          note =
            woke.skippedNote ||
            (woke.skippedReason === 'review_backlog_cap'
              ? '待确认自优化提案已达上限，暂缓定时自动巡检'
              : '管家清池运行中，定时巡检已合并调度');
        } else if (woke.optimizationRunId) {
          note = `Started isolated optimization run ${woke.optimizationRunId} (${woke.disposalPolicy === 'review_card' ? '门禁通过后待人工确认' : '门禁全绿自动合入'})`;
        } else if (woke.executor.usedFallback && woke.executor.fallbackReason) {
          note = `Woke existing task ${targetTask.id} (${woke.executor.fallbackReason})`;
        }
      } else {
        await this.sessionService.sendMessage(
          targetTask,
          renderedPrompt,
          undefined,
          actor,
          ip,
          userAgent,
        );
      }
    } catch (err) {
      const errMsg = (err as Error).message || String(err);
      const isTransientHostDisconnect =
        isResident &&
        (!this.hub.isHostOnline(targetTask.hostId) ||
          /disconnected|socket_close|宿主机当前离线|host.*offline|not connected/i.test(errMsg));
      if (isTransientHostDisconnect) {
        // Brief grace window: a host that closed its WSS socket mid-handshake often reconnects
        // within 1–2s while the launched subprocess is already running cleanly on the host.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        const [latestSes] = await this.db
          .select({ status: sessions.status, role: sessions.role, startedAt: sessions.startedAt })
          .from(sessions)
          .where(eq(sessions.taskId, targetTask.id))
          .orderBy(desc(sessions.startedAt))
          .limit(1);
        const revivedLive =
          latestSes &&
          !isSideChannelRole(latestSes.role) &&
          (latestSes.status === 'running' || latestSes.status === 'idle');
        if (revivedLive) {
          status = 'woken';
          note = `Woke existing task ${targetTask.id} (recovered after transient reconnect)`;
        } else {
          status = 'skipped_offline';
          note = `Target host disconnected during wake handshake (${errMsg.slice(0, 120)})`;
          if (priorTaskStatus === 'review' || priorTaskStatus === 'completed') {
            await this.db
              .update(tasks)
              .set({ status: 'review', updatedAt: new Date() })
              .where(and(eq(tasks.id, targetTask.id), eq(tasks.status, 'failed')));
            this.hub.broadcastToClients(
              createWSFrame('task.updated', { taskId: targetTask.id, status: 'review' }),
            );
          }
        }
      } else {
        status = 'failed';
        note = errMsg;
      }
    }

    const runId = await this.recordRunAndTouch(auto.id, now, status, targetTask.id, note, true);
    if (
      status === 'failed' ||
      status === 'skipped_offline' ||
      status === 'skipped_waiting_human' ||
      status === 'skipped_busy'
    ) {
      await this.settleDueRunAtOnNonCountedStatus(auto, now, status);
    } else {
      await this.finalizeExecutionAccounting(auto, now, status);
    }
    await recordAudit(this.db, {
      actor,
      action: 'automation.triggered',
      targetType: 'automation',
      targetId: auto.id,
      detail: { runId, mode: auto.mode, taskId: targetTask.id, status },
      ip,
      userAgent,
    });
    return {
      ok: true,
      runId,
      status,
      taskId: targetTask.id,
      ...(optimizationRunId ? { optimizationRunId } : {}),
      ...(disposalPolicy ? { disposalPolicy } : {}),
    };
  }

  async trigger(
    automationId: string,
    actor: string,
    ip?: string,
    userAgent?: string,
    overrideNow?: Date,
  ) {
    if (this.activeTriggers.has(automationId)) {
      return { ok: true, runId: '', status: 'skipped_busy', taskId: null };
    }
    this.activeTriggers.add(automationId);
    try {
      const [auto] = await this.db
        .select()
        .from(automations)
        .where(eq(automations.id, automationId))
        .limit(1);
      if (!auto) throw new Error('Automation not found');

      const now = overrideNow ?? new Date();
      if (auto.mode === 'watchdog_task' || auto.mode === 'wake_task') {
        return await this.triggerExistingTask(auto, now, actor, ip, userAgent);
      }

      const hostOnline = this.hub.isHostOnline(auto.hostId);

      // Offline policy handling (FR-SCH-02)
      if (!hostOnline && auto.offlinePolicy === 'skip') {
        const runId = `arun_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await this.db.insert(automationRuns).values({
          id: runId,
          automationId: auto.id,
          taskId: null,
          status: 'skipped_offline',
          note: 'Target host offline and offlinePolicy=skip',
          triggeredAt: now,
        });
        await this.db.update(automations).set({ lastRunAt: now }).where(eq(automations.id, auto.id));
        await this.settleDueRunAtOnNonCountedStatus(auto, now, 'skipped_offline');
        return { ok: true, runId, status: 'skipped_offline', taskId: null };
      }

      let taskId: string | null = null;
      let status = hostOnline ? 'dispatched' : 'queued_offline';
      let note = hostOnline ? 'Dispatched immediately' : 'Queued offline pending host reconnect';

      try {
        if (auto.mode === 'backlog_drain') {
          if (!this.learningService) {
            throw new Error('Learning service unavailable for backlog_drain automation');
          }
          const spec = parseBacklogDrainAutomationSpec(auto.prompt);
          try {
            const drained = await this.learningService.startProjectBacklogDrain({
              projectId: auto.projectId,
              mode: spec.mode,
              maxConcurrency: spec.maxConcurrency,
              actor,
              ip,
              userAgent,
            });
            taskId = drained.startedRun?.candidateTaskId ?? null;
            if (!hostOnline || drained.drainState.pausedReason === 'host_offline_waiting') {
              status = 'queued_offline';
            } else if (!drained.startedRun && drained.alreadyRunning) {
              status = 'skipped_busy';
            } else if (!drained.startedRun && drained.drainState.pausedReason === 'review_backlog_cap') {
              status = 'skipped_waiting_human';
            } else if (!drained.startedRun && drained.drainState.pausedReason === 'completed') {
              status = 'skipped_empty';
            } else if (!drained.startedRun && drained.drainState.pausedReason === 'circuit_breaker') {
              status = 'failed';
            } else {
              status = 'dispatched';
            }
            note = drained.message;
          } catch (drainErr) {
            const errMsg = (drainErr as Error).message || String(drainErr);
            if (
              errMsg.includes('当前没有待修复的问题条目') ||
              errMsg.includes('均为多次门禁失败卡住项')
            ) {
              status = 'skipped_empty';
              note = errMsg;
            } else {
              throw drainErr;
            }
          }
        } else if (auto.mode === 'workflow') {
          const wfId = auto.workflowId?.trim() || '';
          if (!wfId) {
            throw new Error('Missing workflowId for workflow automation');
          }
          const wfRun = await this.workflowEngine.startWorkflowRun({
            workflowId: wfId,
            projectId: auto.projectId,
            title: `[定时] ${auto.name}`,
            description: auto.prompt || auto.name,
            allowOfflineQueue: auto.offlinePolicy === 'queue',
            actor,
            ip,
            userAgent,
          });
          taskId = wfRun.taskId;
          status = wfRun.status === 'queued' && !hostOnline ? 'queued_offline' : 'dispatched';
          note =
            status === 'queued_offline'
              ? 'Queued workflow offline pending host reconnect'
              : 'Dispatched workflow immediately';
        } else {
          const task = await this.taskService.createTask({
            projectId: auto.projectId,
            title: `[定时] ${auto.name}`,
            description: auto.prompt || auto.name,
            harness: auto.harness as HarnessKind,
            channelId: auto.channelId ?? null,
            model: auto.model,
            effort: auto.effort,
            source: 'cron',
            sourceRefJson: { automationId: auto.id, cronExpr: auto.cronExpr },
            actor,
            ip,
            userAgent,
          });
          taskId = task.id;
          status = task.queuedOffline ? 'queued_offline' : 'dispatched';
        }
      } catch (err) {
        status = 'failed';
        note = (err as Error).message;
      }

      const runId = `arun_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await this.db.insert(automationRuns).values({
        id: runId,
        automationId: auto.id,
        taskId,
        status,
        note,
        triggeredAt: now,
      });
      await this.db.update(automations).set({ lastRunAt: now }).where(eq(automations.id, auto.id));
      if (
        status === 'failed' ||
        status === 'skipped_empty' ||
        status === 'skipped_busy' ||
        status === 'skipped_waiting_human'
      ) {
        await this.settleDueRunAtOnNonCountedStatus(auto, now, status);
      } else {
        await this.finalizeExecutionAccounting(auto, now, status);
      }

      await recordAudit(this.db, {
        actor,
        action: 'automation.triggered',
        targetType: 'automation',
        targetId: auto.id,
        detail: { runId, taskId, status },
        ip,
        userAgent,
      });

      return { ok: true, runId, status, taskId };
    } finally {
      this.activeTriggers.delete(automationId);
    }
  }
}

export function createAutomationRoutes(db: AppDb, scheduler: AutomationScheduler): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const rawItems = await db.select().from(automations).orderBy(desc(automations.createdAt));
    const items = rawItems.map(withBacklogDrainFields);
    const runs = await db.select().from(automationRuns).orderBy(desc(automationRuns.triggeredAt)).limit(50);
    return c.json({ items, recentRuns: runs });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createAutomationSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid automation payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const created = await scheduler.createSchedule({
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(withBacklogDrainFields(created), 201);
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg.includes('not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  router.patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = patchAutomationSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid update payload' }, 400);

    const [existing] = await db.select().from(automations).where(eq(automations.id, id)).limit(1);
    if (!existing) return c.json({ error: 'Automation not found' }, 404);

    const nextMode = parsed.data.mode ?? existing.mode;
    if (nextMode === 'backlog_drain' && existing.projectId.startsWith('proj_chat_')) {
      return c.json({ error: 'backlog_drain requires a code repository project' }, 400);
    }
    const nextCron = (parsed.data.cronExpr ?? existing.cronExpr).trim();
    if (nextMode === 'watchdog_task' && !isValidFiveFieldCronExpr(nextCron)) {
      return c.json({ error: 'watchdog_task cronExpr must be a valid 5-field cron expression' }, 400);
    }
    if (parsed.data.cronExpr !== undefined && !isValidCronExpr(parsed.data.cronExpr)) {
      return c.json({ error: 'cronExpr must be a valid 5-field cron expression or @once' }, 400);
    }
    if (parsed.data.timezone !== undefined) {
      const trimmedTz = parsed.data.timezone.trim();
      if (!isValidTimeZone(trimmedTz)) {
        return c.json({ error: `Invalid IANA timezone: ${parsed.data.timezone}` }, 400);
      }
    }

    const nextEnabled = parsed.data.enabled ?? existing.enabled;
    const nextRunAt =
      nextMode === 'watchdog_task'
        ? null
        : parsed.data.runAt !== undefined
          ? parsed.data.runAt
            ? new Date(parsed.data.runAt)
            : null
          : existing.runAt;
    if (nextCron === '@once' && nextEnabled && nextRunAt == null) {
      return c.json(
        { error: 'One-shot schedule (@once) requires a valid runAt timestamp when enabled' },
        400,
      );
    }

    const nextWorkflowId =
      (parsed.data.workflowId !== undefined ? parsed.data.workflowId : existing.workflowId)?.trim() ||
      null;
    if (nextMode === 'workflow') {
      if (!nextWorkflowId) {
        return c.json({ error: 'workflowId is required for workflow mode' }, 400);
      }
      try {
        await scheduler.ensureWorkflowExists(nextWorkflowId);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }
    }

    const nextTargetTaskId =
      (parsed.data.targetTaskId !== undefined ? parsed.data.targetTaskId : existing.targetTaskId)?.trim() ||
      null;
    let resolvedTargetTask: typeof tasks.$inferSelect | null = null;
    if (nextMode === 'watchdog_task' || nextMode === 'wake_task') {
      if (!nextTargetTaskId) {
        return c.json(
          { error: 'targetTaskId is required for watchdog_task and wake_task modes' },
          400,
        );
      }
      const [foundTarget] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, nextTargetTaskId))
        .limit(1);
      if (!foundTarget) {
        return c.json({ error: 'Target task not found' }, 404);
      }
      resolvedTargetTask = foundTarget;
    }

    let nextPrompt: string | undefined = parsed.data.prompt;
    if (
      nextMode === 'backlog_drain' &&
      (parsed.data.drainMode !== undefined ||
        parsed.data.maxConcurrency !== undefined ||
        parsed.data.prompt !== undefined ||
        existing.mode !== 'backlog_drain')
    ) {
      const baseSpec = parseBacklogDrainAutomationSpec(parsed.data.prompt ?? existing.prompt);
      const effMode = parsed.data.drainMode ?? baseSpec.mode;
      const effConc =
        effMode === 'serial'
          ? 1
          : Math.max(2, Math.min(3, parsed.data.maxConcurrency ?? baseSpec.maxConcurrency ?? 2));
      nextPrompt = formatBacklogDrainAutomationPrompt(
        parsed.data.prompt ?? existing.prompt,
        effMode,
        effConc,
      );
    } else if (nextMode === 'watchdog_task' && resolvedTargetTask) {
      if (parsed.data.prompt !== undefined) {
        nextPrompt = parsed.data.prompt.trim()
          ? parsed.data.prompt.trim()
          : buildWatchdogPromptForTask(resolvedTargetTask);
      } else if (
        (existing.mode !== 'watchdog_task' && !existing.prompt.trim()) ||
        isAutoManagedWatchdogPrompt(existing.prompt)
      ) {
        nextPrompt = buildWatchdogPromptForTask(resolvedTargetTask);
      }
    }

    const updates: Partial<typeof automations.$inferInsert> = {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.cronExpr !== undefined ? { cronExpr: nextCron } : {}),
      ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone.trim() } : {}),
      ...(parsed.data.mode !== undefined ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.workflowId !== undefined ? { workflowId: nextWorkflowId } : {}),
      ...(parsed.data.targetTaskId !== undefined || nextMode === 'watchdog_task' || nextMode === 'wake_task'
        ? { targetTaskId: nextTargetTaskId }
        : nextMode === 'backlog_drain' && existing.targetTaskId !== null
          ? { targetTaskId: null }
          : {}),
      ...(resolvedTargetTask
        ? { projectId: resolvedTargetTask.projectId, hostId: resolvedTargetTask.hostId }
        : {}),
      ...(nextMode === 'watchdog_task'
        ? { runAt: null }
        : parsed.data.runAt !== undefined
          ? { runAt: nextRunAt }
          : {}),
      ...(parsed.data.maxRuns !== undefined ? { maxRuns: parsed.data.maxRuns } : {}),
      ...(parsed.data.offlinePolicy !== undefined ? { offlinePolicy: parsed.data.offlinePolicy } : {}),
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
    };
    await db.update(automations).set(updates).where(eq(automations.id, id));

    const affectedWatchdogTaskIds = new Set<string>();
    if (existing.mode === 'watchdog_task' && existing.targetTaskId) {
      affectedWatchdogTaskIds.add(existing.targetTaskId);
    }
    if (nextMode === 'watchdog_task' && nextTargetTaskId) {
      affectedWatchdogTaskIds.add(nextTargetTaskId);
    }
    for (const tid of affectedWatchdogTaskIds) {
      await scheduler.reconcileTaskWatchdogFlag(tid, {
        preferredAutomationId: nextMode === 'watchdog_task' && nextTargetTaskId === tid ? id : undefined,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
    }

    if (id === FOUNDATION_AUTOMATION_ID && typeof parsed.data.enabled === 'boolean') {
      await scheduler.syncFoundationAutoToggle(parsed.data.enabled).catch(() => {});
    }
    return c.json({ ok: true, id });
  });

  router.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    await scheduler.deleteSchedule({ scheduleId: id, actor: auth.user.username });
    return c.json({ ok: true });
  });

  router.post('/:id/trigger', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    try {
      const res = await scheduler.trigger(
        id,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/:id/runs', async (c) => {
    const id = c.req.param('id');
    const items = await db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, id))
      .orderBy(desc(automationRuns.triggeredAt))
      .limit(50);
    return c.json({ items });
  });

  return router;
}
