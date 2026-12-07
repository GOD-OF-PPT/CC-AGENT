import crypto from 'node:crypto';
import { createWSFrame, type ExternalSessionSummary, type WSFrame } from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth/middleware.js';
import type { AppDb } from '../db/index.js';
import { externalSessions, hosts } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';

export class ExternalSessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'external.report') return;
    const body = (frame.payload ?? {}) as { items?: ExternalSessionSummary[] };
    const items = Array.isArray(body.items) ? body.items : [];
    await this.upsertItems(hostId, items);
  }

  async upsertItems(hostId: string, items: ExternalSessionSummary[]): Promise<number> {
    const now = new Date();
    for (const item of items) {
      const updated = new Date(item.updatedAt);
      const validUpdated = Number.isNaN(updated.getTime()) ? now : updated;

      const existing = await this.db
        .select()
        .from(externalSessions)
        .where(
          and(
            eq(externalSessions.hostId, hostId),
            eq(externalSessions.harness, item.harness),
            eq(externalSessions.externalId, item.externalId),
          ),
        )
        .limit(1);

      if (existing.length > 0) {
        await this.db
          .update(externalSessions)
          .set({
            title: item.title,
            cwd: item.cwd ?? null,
            updatedAtExt: validUpdated,
            activeWriting: Boolean(item.activeWriting),
            summaryJson: item.snippet ? { snippet: item.snippet } : existing[0].summaryJson,
            syncedAt: now,
          })
          .where(eq(externalSessions.id, existing[0].id));
      } else {
        await this.db.insert(externalSessions).values({
          id: `ext_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          hostId,
          harness: item.harness,
          externalId: item.externalId,
          title: item.title,
          cwd: item.cwd ?? null,
          updatedAtExt: validUpdated,
          activeWriting: Boolean(item.activeWriting),
          summaryJson: item.snippet ? { snippet: item.snippet } : {},
          syncedAt: now,
        });
      }
    }
    return items.length;
  }

  async syncAllOnlineHosts(): Promise<{ syncedHosts: number; totalDiscovered: number }> {
    const allHosts = await this.db.select().from(hosts);
    let syncedHosts = 0;
    let totalDiscovered = 0;
    for (const h of allHosts) {
      if (h.revokedAt || !this.hub.isHostOnline(h.id)) continue;
      try {
        const res = await this.hub.requestHost<{ items?: ExternalSessionSummary[] }>(
          h.id,
          createWSFrame('external.scan', {}),
          15_000,
        );
        const items = Array.isArray(res?.items) ? res.items : [];
        totalDiscovered += await this.upsertItems(h.id, items);
        syncedHosts++;
      } catch {
        // ignore offline/timed-out host
      }
    }
    return { syncedHosts, totalDiscovered };
  }
}

export function createExternalSessionRoutes(
  db: AppDb,
  extService: ExternalSessionService,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const q = c.req.query('q')?.trim().toLowerCase();
    const hostId = c.req.query('hostId')?.trim();
    const harness = c.req.query('harness')?.trim();

    const rows = await db
      .select()
      .from(externalSessions)
      .orderBy(desc(externalSessions.updatedAtExt));

    const filtered = rows.filter((r) => {
      if (hostId && r.hostId !== hostId) return false;
      if (harness && r.harness !== harness) return false;
      if (q) {
        const hay = `${r.title} ${r.cwd ?? ''} ${r.externalId}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return c.json({
      items: filtered.map((r) => ({
        id: r.id,
        hostId: r.hostId,
        harness: r.harness,
        externalId: r.externalId,
        title: r.title,
        cwd: r.cwd,
        updatedAt: r.updatedAtExt instanceof Date ? r.updatedAtExt.toISOString() : String(r.updatedAtExt),
        activeWriting: r.activeWriting,
        syncedAt: r.syncedAt instanceof Date ? r.syncedAt.toISOString() : String(r.syncedAt),
      })),
    });
  });

  router.post('/sync', async (c) => {
    const res = await extService.syncAllOnlineHosts();
    return c.json({ ok: true, ...res });
  });

  return router;
}
