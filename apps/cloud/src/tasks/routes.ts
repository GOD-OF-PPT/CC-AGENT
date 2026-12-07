import { HARNESS_KINDS, PERMISSION_LEVELS, WORKTREE_MODES } from '@cc-agent/protocol';
import { asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import {
  approvals,
  artifacts,
  diffComments,
  executorSwitches,
  hostEvents,
  sessions,
  tasks,
  type TaskRow,
} from '../db/schema.js';
import type { SessionService } from '../sessions/service.js';
import type { TaskService } from './service.js';

const sendMessageSchema = z.object({
  prompt: z.string().min(1).max(100_000),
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

const patchTaskSettingsSchema = z.object({
  harness: z.enum(HARNESS_KINDS).optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
});

const createTaskSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(200),
  description: z.string().max(20_000).optional(),
  mode: z.enum(WORKTREE_MODES).optional(),
  baseBranch: z.string().max(120).optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
  autoStart: z.boolean().optional(),
});

const reorderSchema = z.object({
  taskIds: z.array(z.string().min(1)).min(1),
});

const finishSchema = z.object({
  action: z.enum(['commit', 'merge', 'discard']),
  commitMessage: z.string().max(500).optional(),
});

function formatTask(t: TaskRow) {
  return {
    id: t.id,
    projectId: t.projectId,
    hostId: t.hostId,
    title: t.title,
    description: t.description,
    status: t.status,
    mode: t.mode,
    branchName: t.branchName,
    worktreePath: t.worktreePath,
    baseBranch: t.baseBranch,
    harness: t.harness,
    model: t.model,
    effort: t.effort,
    permissionLevel: t.permissionLevel,
    queueOrder: t.queueOrder,
    queuedOffline: t.queuedOffline,
    archivedAt: t.archivedAt instanceof Date ? t.archivedAt.toISOString() : t.archivedAt,
    createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : String(t.createdAt),
    updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : String(t.updatedAt),
  };
}

export function createTaskRoutes(
  db: AppDb,
  taskService: TaskService,
  sessionService?: SessionService,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const q = c.req.query('q')?.trim().toLowerCase();
    const projectId = c.req.query('projectId')?.trim();
    const hostId = c.req.query('hostId')?.trim();
    const harness = c.req.query('harness')?.trim();
    const status = c.req.query('status')?.trim();

    const rows = await db.select().from(tasks).orderBy(desc(tasks.updatedAt));
    const filtered = rows.filter((t) => {
      if (projectId && t.projectId !== projectId) return false;
      if (hostId && t.hostId !== hostId) return false;
      if (harness && t.harness !== harness) return false;
      if (status && t.status !== status) return false;
      if (q) {
        const hay = `${t.id} ${t.title} ${t.description} ${t.branchName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return c.json({ items: filtered.map(formatTask) });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createTaskSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid task payload', details: parsed.error.flatten() }, 400);
    }

    try {
      const task = await taskService.createTask({
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(formatTask(task), 201);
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

    const [taskSessions, events, taskApprovals, comments, taskArtifacts, switches] = await Promise.all([
      db.select().from(sessions).where(eq(sessions.taskId, id)).orderBy(asc(sessions.startedAt)),
      db.select().from(hostEvents).where(eq(hostEvents.taskId, id)).orderBy(asc(hostEvents.seq)),
      db.select().from(approvals).where(eq(approvals.taskId, id)).orderBy(desc(approvals.requestedAt)),
      db.select().from(diffComments).where(eq(diffComments.taskId, id)).orderBy(asc(diffComments.createdAt)),
      db.select().from(artifacts).where(eq(artifacts.taskId, id)).orderBy(desc(artifacts.createdAt)),
      db.select().from(executorSwitches).where(eq(executorSwitches.taskId, id)).orderBy(asc(executorSwitches.createdAt)),
    ]);

    return c.json({
      task: formatTask(task),
      sessions: taskSessions,
      events: events.map((e) => ({
        id: e.id,
        seq: Number(e.seq),
        sessionId: e.sessionId,
        eventType: e.eventType,
        payload: e.payloadJson,
        createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : String(e.createdAt),
      })),
      approvals: taskApprovals,
      comments,
      artifacts: taskArtifacts,
      switches,
    });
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

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'task.cancelled',
      targetType: 'task',
      targetId: id,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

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
      return c.json({ error: (err as Error).message }, 400);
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
      const res = await taskService.finishTask(
        task,
        parsed.data.action,
        parsed.data.commitMessage,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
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
      const res = await sessionService.sendMessage(
        task,
        parsed.data.prompt,
        parsed.data.attachments,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.post('/:id/interrupt', async (c) => {
    if (!sessionService) return c.json({ error: 'Session service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);
    await sessionService.interruptTask(task, auth.user.username);
    return c.json({ ok: true });
  });

  router.patch('/:id/settings', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = patchTaskSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid settings update' }, 400);

    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return c.json({ error: 'Task not found' }, 404);

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.harness) updates.harness = parsed.data.harness;
    if (parsed.data.model) updates.model = parsed.data.model;
    if (parsed.data.effort) updates.effort = parsed.data.effort;
    if (parsed.data.permissionLevel) updates.permissionLevel = parsed.data.permissionLevel;

    await db.update(tasks).set(updates).where(eq(tasks.id, id));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'task.settings.updated',
      targetType: 'task',
      targetId: id,
      detail: parsed.data,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    return c.json({ ok: true, id, ...parsed.data });
  });

  return router;
}
