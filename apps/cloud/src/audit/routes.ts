import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppDb } from '../db/index.js';
import { auditLogs } from '../db/schema.js';
import type { AuthEnv } from '../auth/middleware.js';

export function createAuditRoutes(db: AppDb): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  // Read-only audit log listing (FR-SEC-06: strictly no PUT/PATCH/DELETE endpoints)
  router.get('/', async (c) => {
    const action = c.req.query('action')?.trim();
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const offsetRaw = Number(c.req.query('offset') ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 200) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

    const rows = action
      ? await db
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.action, action))
          .orderBy(desc(auditLogs.createdAt))
          .limit(limit)
          .offset(offset)
      : await db
          .select()
          .from(auditLogs)
          .orderBy(desc(auditLogs.createdAt))
          .limit(limit)
          .offset(offset);

    return c.json({
      items: rows.map((row) => ({
        id: row.id,
        actor: row.actor,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        detail: row.detailJson,
        ip: row.ip,
        userAgent: row.userAgent,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      })),
      limit,
      offset,
    });
  });

  return router;
}
