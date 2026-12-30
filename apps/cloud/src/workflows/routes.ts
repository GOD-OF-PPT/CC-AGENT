import crypto from 'node:crypto';
import { HARNESS_KINDS, PERMISSION_LEVELS } from '@cc-agent/protocol';
import { and, asc, desc, eq, inArray, notExists } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { stepRuns, tasks, workflowRuns, workflows } from '../db/schema.js';
import {
  getBuiltinWorkflowTemplateSteps,
  validateWorkflowSteps,
  type WorkflowEngine,
  type WorkflowStepDef,
} from './engine.js';

const stepFallbackSchema = z.object({
  hostId: z.string().max(80).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().min(1).max(120),
  effort: z.string().max(40).optional(),
});

const stepDefSchema = z.object({
  name: z.string().min(1).max(80),
  role: z.string().max(60).optional(),
  hostId: z.string().max(80).nullable().optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).default(''),
  effort: z.string().max(40).default('high'),
  permissionLevel: z.enum(PERMISSION_LEVELS).default('auto_in_worktree'),
  promptTemplate: z.string().min(1).max(20_000),
  outputArtifact: z.string().max(120).optional(),
  reviewGate: z.boolean().optional(),
  loopBackToStep: z.number().int().min(0).optional(),
  maxLoops: z.number().int().min(1).max(50).nullable().optional(),
  fallbacks: z.array(stepFallbackSchema).max(6).optional(),
  pinnedExecutor: z.boolean().optional(),
});

const saveWorkflowStepsSchema = z.object({
  steps: z.array(stepDefSchema).min(1).max(12),
});

const createWorkflowSchema = z.object({
  slug: z.string().min(1).max(100),
  name: z.string().min(1).max(160),
  description: z.string().max(1000).default(''),
  steps: z.array(stepDefSchema).min(1).max(12),
});

const updateWorkflowSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(1000).optional(),
  steps: z.array(stepDefSchema).min(1).max(12).optional(),
});

const runWorkflowSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(200),
  description: z.string().max(20_000).optional(),
  teamTemplateId: z.string().max(80).nullable().optional(),
  mode: z.enum(['worktree', 'main_dir']).optional(),
  maxLoops: z.number().int().min(1).max(50).nullable().optional(),
  stepsOverride: z.array(stepDefSchema).min(1).max(12).optional(),
  autoSwitchEnabled: z.boolean().optional(),
  safeReturnEnabled: z.boolean().optional(),
});

const resumeWorkflowRunSchema = z.object({
  overrideHarness: z.enum(HARNESS_KINDS).optional(),
  overrideChannelId: z.string().max(80).nullable().optional(),
  overrideModel: z.string().max(120).optional(),
  overrideEffort: z.string().max(40).optional(),
  autoSwitchEnabled: z.boolean().optional(),
});

function formatWorkflowRow(w: typeof workflows.$inferSelect) {
  return {
    id: w.id,
    slug: w.slug,
    name: w.name,
    description: w.description,
    steps: (w.stepsJson ?? []) as WorkflowStepDef[],
    isBuiltin: w.isBuiltin,
    updatedAt: w.updatedAt instanceof Date ? w.updatedAt.toISOString() : String(w.updatedAt),
  };
}

export function createWorkflowRoutes(db: AppDb, engine: WorkflowEngine): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    await engine.seedBuiltins();
    const items = await db
      .select()
      .from(workflows)
      .orderBy(desc(workflows.isBuiltin), asc(workflows.createdAt), desc(workflows.updatedAt));
    const used = await db.selectDistinct({ id: workflowRuns.workflowId }).from(workflowRuns);
    const referenced = new Set(used.map(row => row.id));
    return c.json({
      items: items.map(row => ({ ...formatWorkflowRow(row), hasRuns: referenced.has(row.id) })),
    });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createWorkflowSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid workflow payload', details: parsed.error.flatten() }, 400);
    }
    const topoErr = validateWorkflowSteps(parsed.data.steps as WorkflowStepDef[]);
    if (topoErr) {
      return c.json({ error: topoErr }, 400);
    }
    const id = `wf_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date();
    const persistedSteps = parsed.data.steps.map((s) => ({
      ...s,
      pinnedExecutor: s.pinnedExecutor ?? true,
    }));
    try {
      await db.insert(workflows).values({
        id,
        slug: parsed.data.slug,
        name: parsed.data.name,
        description: parsed.data.description,
        stepsJson: persistedSteps,
        isBuiltin: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.created',
      targetType: 'workflow',
      targetId: id,
      detail: { slug: parsed.data.slug, stepsCount: parsed.data.steps.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    const [created] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    return c.json(created ? formatWorkflowRow(created) : { id, ...parsed.data, isBuiltin: false, updatedAt: now.toISOString() }, 201);
  });

  router.put('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = updateWorkflowSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid workflow update payload', details: parsed.error.flatten() }, 400);
    }
    const [existing] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Workflow not found' }, 404);
    }
    if (existing.isBuiltin) {
      return c.json({ error: '内置工作流模板不可直接修改，请复制为自定义工作流' }, 400);
    }
    if (parsed.data.steps) {
      const topoErr = validateWorkflowSteps(parsed.data.steps as WorkflowStepDef[]);
      if (topoErr) {
        return c.json({ error: topoErr }, 400);
      }
    }
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.description !== undefined) updates.description = parsed.data.description;
    if (parsed.data.steps !== undefined) {
      updates.stepsJson = parsed.data.steps.map((s) => ({
        ...s,
        pinnedExecutor: s.pinnedExecutor ?? true,
      }));
    }
    await db.update(workflows).set(updates).where(eq(workflows.id, id));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.updated',
      targetType: 'workflow',
      targetId: id,
      detail: { name: parsed.data.name, stepsCount: parsed.data.steps?.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    const [updated] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    return c.json(formatWorkflowRow(updated));
  });

  router.put('/:id/steps', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    await engine.seedBuiltins();
    const parsed = saveWorkflowStepsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid workflow steps payload', details: parsed.error.flatten() }, 400);
    }
    const [existing] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Workflow not found' }, 404);
    }
    const topoErr = validateWorkflowSteps(parsed.data.steps as WorkflowStepDef[]);
    if (topoErr) {
      return c.json({ error: topoErr }, 400);
    }
    const pinnedSteps: WorkflowStepDef[] = parsed.data.steps.map((s) => ({
      ...(s as WorkflowStepDef),
      fallbacks: Array.isArray(s.fallbacks) ? s.fallbacks.map((f) => ({ ...f })) : [],
      pinnedExecutor: true,
    }));
    await db
      .update(workflows)
      .set({ stepsJson: pinnedSteps, updatedAt: new Date() })
      .where(eq(workflows.id, id));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.steps_saved',
      targetType: 'workflow',
      targetId: id,
      detail: { isBuiltin: existing.isBuiltin, stepsCount: pinnedSteps.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    const [updated] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    return c.json(formatWorkflowRow(updated));
  });

  router.delete('/:id/steps', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    await engine.seedBuiltins();
    const [existing] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Workflow not found' }, 404);
    }
    const builtinDefaults = existing.isBuiltin ? getBuiltinWorkflowTemplateSteps(id) : null;
    const restoredSteps: WorkflowStepDef[] = builtinDefaults
      ? builtinDefaults
      : ((existing.stepsJson ?? []) as WorkflowStepDef[]).map(({ pinnedExecutor: _pin, ...rest }) => ({
          ...rest,
        }));
    await db
      .update(workflows)
      .set({ stepsJson: restoredSteps, updatedAt: new Date() })
      .where(eq(workflows.id, id));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.steps_reset',
      targetType: 'workflow',
      targetId: id,
      detail: { isBuiltin: existing.isBuiltin, stepsCount: restoredSteps.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    const [updated] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    return c.json(formatWorkflowRow(updated));
  });

  router.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [existing] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Workflow not found' }, 404);
    }
    if (existing.isBuiltin) {
      return c.json({ error: '内置工作流模板不可删除' }, 400);
    }
    const deleted = await db.transaction(async tx => {
      // Serialize with FK key-share locks taken by concurrent run creation.
      await tx.select({ id: workflows.id }).from(workflows).where(eq(workflows.id, id)).for('update');
      return tx.delete(workflows).where(and(eq(workflows.id, id),
        notExists(tx.select().from(workflowRuns).where(eq(workflowRuns.workflowId, id))),
      )).returning({ id: workflows.id });
    });
    if (!deleted.length) return c.json({ error: '模板已有运行记录，保留模板以便查看历史和控制运行' }, 409);
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.deleted',
      targetType: 'workflow',
      targetId: id,
      detail: { slug: existing.slug, name: existing.name },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    return c.json({ ok: true });
  });

  router.post('/:id/run', async (c) => {
    const auth = c.get('auth');
    const workflowId = c.req.param('id');
    const parsed = runWorkflowSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid workflow run payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await engine.startWorkflowRun({
        workflowId,
        ...parsed.data,
        stepsOverride: parsed.data.stepsOverride as WorkflowStepDef[] | undefined,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/runs', async (c) => {
    // Recent history is bounded, but every controllable instance must remain reachable.
    const [active, recent] = await Promise.all([
      db.select().from(workflowRuns).where(inArray(workflowRuns.status, ['queued', 'running', 'paused']))
        .orderBy(desc(workflowRuns.startedAt)),
      db.select().from(workflowRuns).orderBy(desc(workflowRuns.startedAt)).limit(50),
    ]);
    const activeIds = new Set(active.map(row => row.id));
    const runs = [...active, ...recent.filter(row => !activeIds.has(row.id))];
    if (runs.length === 0) {
      return c.json({ items: [] });
    }
    const runIds = runs.map((r) => r.id);
    const taskIds = Array.from(new Set(runs.map((r) => r.taskId)));
    const wfIds = Array.from(new Set(runs.map((r) => r.workflowId)));

    const [taskRows, wfRows, stepRows] = await Promise.all([
      db
        .select({
          id: tasks.id,
          title: tasks.title,
          projectId: tasks.projectId,
          status: tasks.status,
          sourceRefJson: tasks.sourceRefJson,
        })
        .from(tasks)
        .where(inArray(tasks.id, taskIds)),
      db
        .select({
          id: workflows.id,
          name: workflows.name,
          stepsJson: workflows.stepsJson,
        })
        .from(workflows)
        .where(inArray(workflows.id, wfIds)),
      db
        .select()
        .from(stepRuns)
        .where(inArray(stepRuns.workflowRunId, runIds))
        .orderBy(asc(stepRuns.startedAt)),
    ]);

    const taskById = new Map(taskRows.map((t) => [t.id, t]));
    const wfById = new Map(wfRows.map((w) => [w.id, w]));
    const stepsByRunId = new Map<string, typeof stepRows>();
    for (const s of stepRows) {
      const list = stepsByRunId.get(s.workflowRunId);
      if (list) list.push(s);
      else stepsByRunId.set(s.workflowRunId, [s]);
    }

    return c.json({
      items: runs.map((r) => {
        const task = taskById.get(r.taskId);
        const wf = wfById.get(r.workflowId);
        const ref =
          task?.sourceRefJson && typeof task.sourceRefJson === 'object'
            ? (task.sourceRefJson as Record<string, unknown>)
            : null;
        const snapshotSteps = Array.isArray(ref?.stepsSnapshot) ? ref!.stepsSnapshot : null;
        const totalSteps = snapshotSteps?.length ?? (Array.isArray(wf?.stepsJson) ? wf!.stepsJson.length : 0);
        const steps = (stepsByRunId.get(r.id) ?? []).map((s) => ({
          id: s.id,
          stepIndex: s.stepIndex,
          stepName: s.stepName,
          harness: s.harness,
          channelId: s.channelId ?? null,
          role: s.role ?? null,
          model: s.model,
          status: s.status,
          iteration: s.iteration,
          verdict: s.verdict ?? null,
          outputArtifactPath: s.outputArtifactPath ?? null,
          startedAt: s.startedAt instanceof Date ? s.startedAt.toISOString() : String(s.startedAt),
          endedAt: s.endedAt ? (s.endedAt instanceof Date ? s.endedAt.toISOString() : String(s.endedAt)) : null,
        }));
        return {
          ...r,
          startedAt: r.startedAt instanceof Date ? r.startedAt.toISOString() : String(r.startedAt),
          endedAt: r.endedAt ? (r.endedAt instanceof Date ? r.endedAt.toISOString() : String(r.endedAt)) : null,
          workflowName: wf?.name ?? '工作流',
          totalSteps,
          taskTitle: task?.title ?? null,
          projectId: task?.projectId ?? null,
          taskStatus: task?.status ?? null,
          steps,
        };
      }),
    });
  });

  router.get('/runs/:runId', async (c) => {
    const runId = c.req.param('runId');
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
    if (!run) return c.json({ error: 'Workflow run not found' }, 404);
    const steps = await db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.workflowRunId, runId))
      .orderBy(asc(stepRuns.startedAt));
    return c.json({ run, steps });
  });

  router.post('/runs/:runId/cancel', async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('runId');
    try {
      const res = await engine.cancelWorkflowRun(runId, {
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg === 'Workflow run not found' ? 404 : 400);
    }
  });

  router.post('/runs/:runId/approve', async (c) => {
    const parsed = z.object({ stepRunId: z.string().min(1).max(120) }).strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '请指定待复核步骤' }, 400);
    try {
      return c.json(await engine.approveWorkflowRun(c.req.param('runId'), parsed.data.stepRunId, {
        actor: c.get('auth').user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      }));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  router.post('/runs/:runId/resume', async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('runId');
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = resumeWorkflowRunSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return c.json({ error: 'Invalid resume workflow payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const res = await engine.resumeWorkflowRun(runId, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message;
      return c.json({ error: msg }, msg === 'Workflow run not found' ? 404 : 400);
    }
  });

  return router;
}
