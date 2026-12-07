import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  type ExternalCheckLockCommand,
  type ExternalSessionSummary,
  type HarnessKind,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { externalSessions, hosts, projects, tasks } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { SessionService } from '../sessions/service.js';

const takeoverSchema = z.object({
  force: z.boolean().optional(),
  projectId: z.string().min(1).optional(),
  initialPrompt: z.string().max(10_000).optional(),
});

export class TakeoverConflictError extends Error {
  readonly activeWriting = true;
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export class ExternalSessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private sessionService: SessionService | null = null;

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
  }

  setSessionService(sessionService: SessionService): void {
    this.sessionService = sessionService;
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
            summaryJson: item.snippet
              ? { ...existing[0].summaryJson, snippet: item.snippet }
              : existing[0].summaryJson,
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

  /**
   * One-click external session takeover (FR-EXT-02, FR-EXT-03).
   * Verifies live lock state before invoking native resume (`thread/resume`, `--resume`, or ACP `session/load`).
   */
  async takeover(
    externalSessionId: string,
    opts: {
      force?: boolean;
      projectId?: string;
      initialPrompt?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ taskId: string; sessionId: string; harness: HarnessKind; externalThreadId: string }> {
    if (!this.sessionService) {
      throw new Error('Session service is not attached');
    }

    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, externalSessionId))
      .limit(1);
    if (!ext) {
      throw new Error('External session not found');
    }
    if (!this.hub.isHostOnline(ext.hostId)) {
      throw new Error('Target host is offline; cannot take over external session');
    }

    const harness = ext.harness as HarnessKind;
    let liveActive = ext.activeWriting;
    let lockReason = '该外部会话近期有活跃写入，桌面端或本地终端 CLI 可能仍在使用中';

    try {
      const lockRes = await this.hub.requestHost<{
        found?: boolean;
        activeWriting?: boolean;
        reason?: string;
        cwd?: string;
      }>(
        ext.hostId,
        createWSFrame<ExternalCheckLockCommand>('external.check_lock', {
          harness,
          externalId: ext.externalId,
          cwd: ext.cwd ?? undefined,
        }),
        10_000,
      );
      if (lockRes?.found) {
        liveActive = Boolean(lockRes.activeWriting);
        if (lockRes.reason) lockReason = lockRes.reason;
      }
    } catch {
      // Fallback to last scanned activeWriting state
    }

    if (liveActive && !opts.force) {
      throw new TakeoverConflictError(lockReason);
    }

    // Resolve or auto-register project for this host + cwd
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const targetCwd = ext.cwd?.trim() || hostRow?.cloneRoot?.trim() || '.';

    let project = opts.projectId
      ? (await this.db.select().from(projects).where(eq(projects.id, opts.projectId)).limit(1))[0]
      : undefined;

    if (!project) {
      const hostProjects = await this.db.select().from(projects).where(eq(projects.hostId, ext.hostId));
      project = hostProjects.find((p) => p.repoPath === targetCwd);
    }

    if (!project) {
      const projId = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const baseName = path.basename(targetCwd.replace(/[\\/]+$/, '')) || 'external-workspace';
      await this.db.insert(projects).values({
        id: projId,
        hostId: ext.hostId,
        name: baseName,
        repoPath: targetCwd,
        defaultBranch: 'main',
        safeCommandsJson: [],
      });
      [project] = await this.db.select().from(projects).where(eq(projects.id, projId)).limit(1);
    }

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini4-carbon', effort: 'high' },
      pty: { model: '', effort: '' },
    };
    const defaults = defaultModels[harness] ?? defaultModels.codex;

    const taskId = `t-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const prompt =
      opts.initialPrompt?.trim() ||
      `已从本机外部会话 (${harness}:${ext.externalId}) 接管。请简述当前进度并准备继续执行。`;

    await this.db.insert(tasks).values({
      id: taskId,
      projectId: project.id,
      hostId: ext.hostId,
      title: `[接管] ${ext.title}`,
      description: prompt,
      status: 'running',
      mode: 'main_dir',
      branchName: project.defaultBranch || 'main',
      worktreePath: targetCwd,
      baseBranch: project.defaultBranch || 'main',
      harness,
      model: defaults.model,
      effort: defaults.effort,
      permissionLevel: 'auto_in_worktree',
      source: 'external_takeover',
      sourceRefJson: {
        externalSessionId: ext.id,
        externalId: ext.externalId,
        forced: Boolean(opts.force),
      },
    });

    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);

    const sessionRow = await this.sessionService.startSessionForTask(taskRow, project, {
      harness,
      model: defaults.model,
      effort: defaults.effort,
      resumeThreadId: ext.externalId,
      initialPrompt: prompt,
    });

    await this.db
      .update(externalSessions)
      .set({
        activeWriting: false,
        summaryJson: {
          ...ext.summaryJson,
          takenOverTaskId: taskId,
          takenOverAt: new Date().toISOString(),
        },
      })
      .where(eq(externalSessions.id, ext.id));

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'external.session.taken_over',
      targetType: 'external_session',
      targetId: ext.id,
      detail: {
        taskId,
        sessionId: sessionRow.id,
        harness,
        externalId: ext.externalId,
        forced: Boolean(opts.force),
      },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', { taskId, status: 'running', source: 'external_takeover' }),
    );

    return {
      taskId,
      sessionId: sessionRow.id,
      harness,
      externalThreadId: sessionRow.externalThreadId || ext.externalId,
    };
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
        takenOverTaskId:
          typeof (r.summaryJson as Record<string, unknown>)?.takenOverTaskId === 'string'
            ? String((r.summaryJson as Record<string, unknown>).takenOverTaskId)
            : null,
        syncedAt: r.syncedAt instanceof Date ? r.syncedAt.toISOString() : String(r.syncedAt),
      })),
    });
  });

  router.post('/sync', async (c) => {
    const res = await extService.syncAllOnlineHosts();
    return c.json({ ok: true, ...res });
  });

  router.post('/:id/takeover', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const parsed = takeoverSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid takeover payload' }, 400);
    }

    try {
      const res = await extService.takeover(id, {
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ ok: true, ...res }, 201);
    } catch (err) {
      if (err instanceof TakeoverConflictError) {
        return c.json(
          {
            error: err.message,
            activeWriting: true,
            requireConfirm: true,
          },
          409,
        );
      }
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
