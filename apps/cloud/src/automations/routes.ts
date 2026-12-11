import crypto from 'node:crypto';
import { HARNESS_KINDS, type HarnessKind } from '@cc-agent/protocol';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { automationRuns, automations, projects } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { TaskService } from '../tasks/service.js';
import type { WorkflowEngine } from '../workflows/engine.js';

function matchCronField(field: string, value: number): boolean {
  const trimmed = field.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    const p = part.trim();
    if (p === '*') return true;
    if (p.startsWith('*/')) {
      const step = Number(p.slice(2));
      if (Number.isInteger(step) && step > 0 && value % step === 0) return true;
      continue;
    }
    if (p.includes('-')) {
      const [loStr, hiStr] = p.split('-');
      const lo = Number(loStr);
      const hi = Number(hiStr);
      if (Number.isInteger(lo) && Number.isInteger(hi) && value >= lo && value <= hi) return true;
      continue;
    }
    const exact = Number(p);
    if (Number.isInteger(exact) && exact === value) return true;
  }
  return false;
}

export function matchesCron(cronExpr: string, date: Date): boolean {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts;
  return (
    matchCronField(min, date.getMinutes()) &&
    matchCronField(hour, date.getHours()) &&
    matchCronField(dom, date.getDate()) &&
    matchCronField(mon, date.getMonth() + 1) &&
    matchCronField(dow, date.getDay())
  );
}

const createAutomationSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1).max(160),
  cronExpr: z.string().min(5).max(80),
  timezone: z.string().max(60).default('Asia/Shanghai'),
  mode: z.enum(['task', 'workflow']).default('task'),
  workflowId: z.string().max(120).optional(),
  prompt: z.string().max(20_000).default(''),
  harness: z.enum(HARNESS_KINDS).default('codex'),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).default('gpt-6.2-sol'),
  effort: z.string().max(40).default('high'),
  offlinePolicy: z.enum(['queue', 'skip']).default('queue'),
  enabled: z.boolean().default(true),
});

const patchAutomationSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  cronExpr: z.string().min(5).max(80).optional(),
  offlinePolicy: z.enum(['queue', 'skip']).optional(),
  enabled: z.boolean().optional(),
  prompt: z.string().max(20_000).optional(),
});

export class AutomationScheduler {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService: TaskService;
  private readonly workflowEngine: WorkflowEngine;
  private timer: NodeJS.Timeout | null = null;
  private lastTickMinute = '';

  constructor(db: AppDb, hub: HostHub, taskService: TaskService, workflowEngine: WorkflowEngine) {
    this.db = db;
    this.hub = hub;
    this.taskService = taskService;
    this.workflowEngine = workflowEngine;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date()).catch(() => {});
    }, 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now: Date): Promise<number> {
    const key = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}-${now.getUTCMinutes()}`;
    if (key === this.lastTickMinute) return 0;
    this.lastTickMinute = key;

    const all = await this.db.select().from(automations).where(eq(automations.enabled, true));
    let triggered = 0;
    for (const auto of all) {
      if (matchesCron(auto.cronExpr, now)) {
        await this.trigger(auto.id, 'system:cron').catch(() => {});
        triggered++;
      }
    }
    return triggered;
  }

  async trigger(automationId: string, actor: string, ip?: string, userAgent?: string) {
    const [auto] = await this.db
      .select()
      .from(automations)
      .where(eq(automations.id, automationId))
      .limit(1);
    if (!auto) throw new Error('Automation not found');

    const now = new Date();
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
      return { ok: true, runId, status: 'skipped_offline', taskId: null };
    }

    let taskId: string | null = null;
    let status = hostOnline ? 'dispatched' : 'queued_offline';
    let note = hostOnline ? 'Dispatched immediately' : 'Queued offline pending host reconnect';

    try {
      if (auto.mode === 'workflow' && auto.workflowId && hostOnline) {
        const wfRun = await this.workflowEngine.startWorkflowRun({
          workflowId: auto.workflowId,
          projectId: auto.projectId,
          title: `[定时] ${auto.name}`,
          description: auto.prompt || auto.name,
          actor,
          ip,
          userAgent,
        });
        taskId = wfRun.taskId;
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
  }
}

export function createAutomationRoutes(db: AppDb, scheduler: AutomationScheduler): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const items = await db.select().from(automations).orderBy(desc(automations.createdAt));
    const runs = await db.select().from(automationRuns).orderBy(desc(automationRuns.triggeredAt)).limit(50);
    return c.json({ items, recentRuns: runs });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createAutomationSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid automation payload', details: parsed.error.flatten() }, 400);
    }
    if (parsed.data.cronExpr.trim().split(/\s+/).length !== 5) {
      return c.json({ error: 'cronExpr must be a standard 5-field cron expression' }, 400);
    }
    const [proj] = await db.select().from(projects).where(eq(projects.id, parsed.data.projectId)).limit(1);
    if (!proj) return c.json({ error: 'Project not found' }, 404);

    const id = `auto_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(automations).values({
      id,
      projectId: proj.id,
      hostId: proj.hostId,
      name: parsed.data.name,
      cronExpr: parsed.data.cronExpr,
      timezone: parsed.data.timezone,
      mode: parsed.data.mode,
      workflowId: parsed.data.workflowId ?? null,
      prompt: parsed.data.prompt,
      harness: parsed.data.harness,
      channelId: parsed.data.channelId ?? null,
      model: parsed.data.model,
      effort: parsed.data.effort,
      offlinePolicy: parsed.data.offlinePolicy,
      enabled: parsed.data.enabled,
    });

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'automation.created',
      targetType: 'automation',
      targetId: id,
      detail: { name: parsed.data.name, cronExpr: parsed.data.cronExpr, offlinePolicy: parsed.data.offlinePolicy },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    const [created] = await db.select().from(automations).where(eq(automations.id, id)).limit(1);
    return c.json(created, 201);
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const parsed = patchAutomationSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid update payload' }, 400);
    await db.update(automations).set(parsed.data).where(eq(automations.id, id));
    return c.json({ ok: true, id });
  });

  router.delete('/:id', async (c) => {
    const id = c.req.param('id');
    await db.delete(automations).where(eq(automations.id, id));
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
