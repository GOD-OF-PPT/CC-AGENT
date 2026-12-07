import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import { hosts, projects } from '../db/schema.js';

const createProjectSchema = z.object({
  hostId: z.string().min(1),
  name: z.string().min(1).max(120),
  repoPath: z.string().min(1).max(512),
  githubRepo: z.string().max(200).optional(),
  defaultBranch: z.string().min(1).max(120).default('main'),
  safeCommands: z.array(z.string().min(1).max(200)).default([]),
  maxConcurrentTasks: z.number().int().min(1).max(100).nullable().optional(),
});

const patchProjectSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  githubRepo: z.string().max(200).nullable().optional(),
  defaultBranch: z.string().min(1).max(120).optional(),
  safeCommands: z.array(z.string().min(1).max(200)).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(100).nullable().optional(),
});

export function createProjectRoutes(db: AppDb, contextService?: ContextService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const hostId = c.req.query('hostId')?.trim();
    const rows = hostId
      ? await db.select().from(projects).where(eq(projects.hostId, hostId)).orderBy(desc(projects.createdAt))
      : await db.select().from(projects).orderBy(desc(projects.createdAt));

    return c.json({
      items: rows.map((p) => ({
        id: p.id,
        hostId: p.hostId,
        name: p.name,
        repoPath: p.repoPath,
        githubRepo: p.githubRepo,
        defaultBranch: p.defaultBranch,
        safeCommands: p.safeCommandsJson,
        maxConcurrentTasks: p.maxConcurrentTasks ?? null,
        createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      })),
    });
  });

  router.post('/', async (c) => {
    const auth = c.get('auth');
    const parsed = createProjectSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid project payload', details: parsed.error.flatten() }, 400);
    }

    const [host] = await db.select().from(hosts).where(eq(hosts.id, parsed.data.hostId)).limit(1);
    if (!host || host.revokedAt) {
      return c.json({ error: 'Target host not found or revoked' }, 404);
    }

    const id = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(projects).values({
      id,
      hostId: parsed.data.hostId,
      name: parsed.data.name,
      repoPath: parsed.data.repoPath,
      githubRepo: parsed.data.githubRepo ?? null,
      defaultBranch: parsed.data.defaultBranch,
      safeCommandsJson: parsed.data.safeCommands,
      maxConcurrentTasks: parsed.data.maxConcurrentTasks ?? null,
    });

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'project.created',
      targetType: 'project',
      targetId: id,
      detail: { hostId: parsed.data.hostId, name: parsed.data.name, repoPath: parsed.data.repoPath },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json(
      {
        id,
        hostId: parsed.data.hostId,
        name: parsed.data.name,
        repoPath: parsed.data.repoPath,
        githubRepo: parsed.data.githubRepo ?? null,
        defaultBranch: parsed.data.defaultBranch,
        safeCommands: parsed.data.safeCommands,
        maxConcurrentTasks: parsed.data.maxConcurrentTasks ?? null,
      },
      201,
    );
  });

  router.patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = patchProjectSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid project update' }, 400);
    }

    const [existing] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Project not found' }, 404);
    }

    const updates: Record<string, unknown> = {};
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.githubRepo !== undefined) updates.githubRepo = parsed.data.githubRepo;
    if (parsed.data.defaultBranch !== undefined) updates.defaultBranch = parsed.data.defaultBranch;
    if (parsed.data.safeCommands !== undefined) updates.safeCommandsJson = parsed.data.safeCommands;
    if (parsed.data.maxConcurrentTasks !== undefined) updates.maxConcurrentTasks = parsed.data.maxConcurrentTasks;

    if (Object.keys(updates).length > 0) {
      await db.update(projects).set(updates).where(eq(projects.id, id));
    }

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'project.updated',
      targetType: 'project',
      targetId: id,
      detail: updates,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, id });
  });

  router.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [existing] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!existing) {
      return c.json({ error: 'Project not found' }, 404);
    }

    await db.delete(projects).where(eq(projects.id, id));
    await recordAudit(db, {
      actor: auth.user.username,
      action: 'project.deleted',
      targetType: 'project',
      targetId: id,
      detail: { name: existing.name },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });
    return c.json({ ok: true });
  });

  // AGENTS.md -> CLAUDE.md rule synchronization with preview diff (FR-CTX-03)
  router.post('/:id/sync-rules/preview', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { targetFiles?: string[] };
    try {
      const res = await contextService.previewAgentsMdSync(id, body.targetFiles);
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.post('/:id/sync-rules/apply', async (c) => {
    if (!contextService) return c.json({ error: 'Context service not configured' }, 500);
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { targetFiles?: string[] };
    try {
      const res = await contextService.applyAgentsMdSync(
        id,
        body.targetFiles,
        auth.user.username,
        getClientIp(c),
        c.req.header('user-agent'),
      );
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
