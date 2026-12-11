import crypto from 'node:crypto';
import { HARNESS_KINDS, PERMISSION_LEVELS } from '@cc-agent/protocol';
import { asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { stepRuns, workflowRuns, workflows } from '../db/schema.js';
import type { WorkflowEngine } from './engine.js';

const stepDefSchema = z.object({
  name: z.string().min(1).max(80),
  role: z.string().max(60).optional(),
  harness: z.enum(HARNESS_KINDS),
  channelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).default(''),
  effort: z.string().max(40).default('high'),
  permissionLevel: z.enum(PERMISSION_LEVELS).default('auto_in_worktree'),
  promptTemplate: z.string().min(1).max(20_000),
  outputArtifact: z.string().max(120).optional(),
  reviewGate: z.boolean().optional(),
  loopBackToStep: z.number().int().min(0).optional(),
  maxLoops: z.number().int().min(1).nullable().optional(),
});

const createWorkflowSchema = z.object({
  slug: z.string().min(1).max(100),
  name: z.string().min(1).max(160),
  description: z.string().max(1000).default(''),
  steps: z.array(stepDefSchema).min(1),
});

const runWorkflowSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(200),
  description: z.string().max(20_000).optional(),
  teamTemplateId: z.string().max(80).nullable().optional(),
  autoSwitchEnabled: z.boolean().optional(),
  safeReturnEnabled: z.boolean().optional(),
});

export function createWorkflowRoutes(db: AppDb, engine: WorkflowEngine): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    await engine.seedBuiltins();
    const items = await db.select().from(workflows).orderBy(desc(workflows.isBuiltin), desc(workflows.updatedAt));
    return c.json({
      items: items.map((w) => ({
        id: w.id,
        slug: w.slug,
        name: w.name,
        description: w.description,
        steps: w.stepsJson,
        isBuiltin: w.isBuiltin,
        updatedAt: w.updatedAt instanceof Date ? w.updatedAt.toISOString() : String(w.updatedAt),
      })),
    });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createWorkflowSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid workflow payload', details: parsed.error.flatten() }, 400);
    }
    const id = `wf_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(workflows).values({
      id,
      slug: parsed.data.slug,
      name: parsed.data.name,
      description: parsed.data.description,
      stepsJson: parsed.data.steps,
      isBuiltin: false,
    });
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'workflow.created',
      targetType: 'workflow',
      targetId: id,
      detail: { slug: parsed.data.slug, stepsCount: parsed.data.steps.length },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    return c.json({ id, ...parsed.data }, 201);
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
    const runs = await db.select().from(workflowRuns).orderBy(desc(workflowRuns.startedAt)).limit(50);
    return c.json({ items: runs });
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

  return router;
}
