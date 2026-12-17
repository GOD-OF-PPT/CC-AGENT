import crypto from 'node:crypto';
import { asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp, sha256Hex } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hostEvents, hosts, pairingCodes } from '../db/schema.js';
import type { HarnessKind } from '@cc-agent/protocol';
import type { SessionService } from '../sessions/service.js';
import type { HostHub } from './hub.js';

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const createPairingCodeSchema = z.object({
  labelHint: z.string().max(80).optional(),
});

const redeemPairSchema = z.object({
  code: z.string().min(4).max(32),
  name: z.string().min(1).max(120),
  os: z.string().min(1).max(40),
  arch: z.string().min(1).max(40),
  version: z.string().min(1).max(40),
  cloneRoot: z.string().max(260).optional(),
  clis: z.array(z.unknown()).optional(),
});

const patchHostSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  cloneRoot: z.string().min(1).max(260).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(100).nullable().optional(),
});

function generatePairingCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rnd = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += chars[rnd[i] % chars.length];
  }
  return out;
}

function normalizeCode(code: string): string {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return code.trim().toUpperCase();
}

export function createPublicHostPairRoute(db: AppDb): Hono {
  const router = new Hono();

  router.post('/pair', async (c) => {
    const parsed = redeemPairSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid pairing request', details: parsed.error.flatten() }, 400);
    }

    const code = normalizeCode(parsed.data.code);
    const rows = await db
      .select()
      .from(pairingCodes)
      .where(eq(pairingCodes.code, code))
      .limit(1);

    if (rows.length === 0) {
      await recordAudit(db, {
        actor: 'host-pairing',
        action: 'host.pair.rejected',
        targetType: 'pairing_code',
        detail: { reason: 'not_found' },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: 'Invalid pairing code' }, 401);
    }

    const pc = rows[0];
    if (pc.usedAt || pc.expiresAt.getTime() <= Date.now()) {
      await recordAudit(db, {
        actor: 'host-pairing',
        action: 'host.pair.rejected',
        targetType: 'pairing_code',
        targetId: pc.id,
        detail: { reason: pc.usedAt ? 'already_used' : 'expired' },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: 'Pairing code expired or already used' }, 401);
    }

    const hostId = `hst_${crypto.randomUUID().replace(/-/g, '')}`;
    const deviceToken = `cch_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = sha256Hex(deviceToken);
    const now = new Date();

    await db.update(pairingCodes).set({ usedAt: now }).where(eq(pairingCodes.id, pc.id));
    await db.insert(hosts).values({
      id: hostId,
      name: pc.labelHint?.trim() || parsed.data.name,
      os: parsed.data.os,
      arch: parsed.data.arch,
      version: parsed.data.version,
      tokenHash,
      online: false,
      lastAckSeq: 0,
      metricsJson: {},
      clisJson: parsed.data.clis ?? [],
      cloneRoot: parsed.data.cloneRoot ?? null,
    });

    await recordAudit(db, {
      actor: 'host-pairing',
      action: 'host.paired',
      targetType: 'host',
      targetId: hostId,
      detail: { name: pc.labelHint?.trim() || parsed.data.name, os: parsed.data.os, arch: parsed.data.arch },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json(
      {
        hostId,
        deviceToken,
        name: pc.labelHint?.trim() || parsed.data.name,
      },
      201,
    );
  });

  return router;
}

export function createHostRoutes(
  db: AppDb,
  hub: HostHub,
  publicOrigin?: string,
  sessionService?: SessionService,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.post('/pairing-codes', async (c) => {
    const auth = c.get('auth');
    const body = await c.req.json().catch(() => ({}));
    const parsed = createPairingCodeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid request' }, 400);
    }

    const id = `prc_${crypto.randomUUID().replace(/-/g, '')}`;
    const code = generatePairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

    await db.insert(pairingCodes).values({
      id,
      code,
      labelHint: parsed.data.labelHint?.trim() || null,
      expiresAt,
    });

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'host.pairing_code.created',
      targetType: 'pairing_code',
      targetId: id,
      detail: { labelHint: parsed.data.labelHint ?? null, expiresAt: expiresAt.toISOString() },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    const origin = publicOrigin || new URL(c.req.url).origin;
    const nameArg = parsed.data.labelHint?.trim() ? ` --name "${parsed.data.labelHint.trim()}"` : '';
    return c.json(
      {
        id,
        code,
        expiresAt: expiresAt.toISOString(),
        cliCommand: `cc-host pair --cloud ${origin} --code ${code}${nameArg}`,
      },
      201,
    );
  });

  router.get('/', async (c) => {
    const rows = await db.select().from(hosts).orderBy(desc(hosts.createdAt));
    return c.json({
      items: rows.map((h) => ({
        id: h.id,
        name: h.name,
        os: h.os,
        arch: h.arch,
        version: h.version,
        capabilities: hub.getHostCapabilities(h.id),
        online: !h.revokedAt && hub.isHostOnline(h.id),
        lastSeenAt: h.lastSeenAt instanceof Date ? h.lastSeenAt.toISOString() : h.lastSeenAt,
        lastAckSeq: Number(h.lastAckSeq ?? 0),
        metrics: h.metricsJson,
        clis: h.clisJson,
        cloneRoot: h.cloneRoot,
        maxConcurrentTasks: h.maxConcurrentTasks ?? null,
        stoppedAt: h.stoppedAt instanceof Date ? h.stoppedAt.toISOString() : (h.stoppedAt ?? null),
        revokedAt: h.revokedAt instanceof Date ? h.revokedAt.toISOString() : h.revokedAt,
        createdAt: h.createdAt instanceof Date ? h.createdAt.toISOString() : String(h.createdAt),
      })),
    });
  });

  router.patch('/:id', async (c) => {
    const auth = c.get('auth');
    const hostId = c.req.param('id');
    const parsed = patchHostSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid host update', details: parsed.error.flatten() }, 400);
    }

    const [existing] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!existing) {
      return c.json({ error: 'Host not found' }, 404);
    }

    const updates: Record<string, unknown> = {};
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.cloneRoot !== undefined) updates.cloneRoot = parsed.data.cloneRoot;
    if (parsed.data.maxConcurrentTasks !== undefined) updates.maxConcurrentTasks = parsed.data.maxConcurrentTasks;

    if (Object.keys(updates).length > 0) {
      await db.update(hosts).set(updates).where(eq(hosts.id, hostId));
    }

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'host.updated',
      targetType: 'host',
      targetId: hostId,
      detail: updates,
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, id: hostId, ...updates });
  });

  router.post('/:id/stop', async (c) => {
    const auth = c.get('auth');
    const hostId = c.req.param('id');
    const [existing] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!existing) {
      return c.json({ error: 'Host not found' }, 404);
    }
    if (existing.revokedAt) {
      return c.json({ error: 'Host token is already revoked' }, 400);
    }

    const { rpcAcked, stoppedAt } = await hub.stopHost(hostId, 'manual_stop');

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'host.stopped',
      targetType: 'host',
      targetId: hostId,
      detail: { name: existing.name, rpcAcked },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, id: hostId, stoppedAt, rpcAcked });
  });

  router.post('/:id/revoke', async (c) => {
    const auth = c.get('auth');
    const hostId = c.req.param('id');
    const [existing] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!existing) {
      return c.json({ error: 'Host not found' }, 404);
    }

    const now = new Date();
    await db
      .update(hosts)
      .set({ revokedAt: now, online: false })
      .where(eq(hosts.id, hostId));

    await hub.disconnectHost(hostId, 'token_revoked');

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'host.revoked',
      targetType: 'host',
      targetId: hostId,
      detail: { name: existing.name },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, id: hostId, revokedAt: now.toISOString() });
  });

  router.post('/:id/rotate-token', async (c) => {
    const auth = c.get('auth');
    const hostId = c.req.param('id');
    const [existing] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!existing) {
      return c.json({ error: 'Host not found' }, 404);
    }

    const deviceToken = `cch_${crypto.randomBytes(32).toString('hex')}`;
    await db
      .update(hosts)
      .set({ tokenHash: sha256Hex(deviceToken), revokedAt: null, online: false })
      .where(eq(hosts.id, hostId));

    await hub.disconnectHost(hostId, 'token_rotated');

    await recordAudit(db, {
      actor: auth.user.username,
      action: 'host.token_rotated',
      targetType: 'host',
      targetId: hostId,
      detail: { name: existing.name },
      ip: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    });

    return c.json({ ok: true, hostId, deviceToken });
  });

  router.post('/:id/release-idle-sessions', async (c) => {
    if (!sessionService) {
      return c.json({ error: 'Session service not configured' }, 500);
    }
    const auth = c.get('auth');
    const hostId = c.req.param('id');
    const [existing] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!existing) {
      return c.json({ error: 'Host not found' }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { harness?: HarnessKind };
    try {
      const res = await sessionService.releaseIdleHostSessions(
        hostId,
        auth.user.username,
        body.harness,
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

  router.get('/:id/events', async (c) => {
    const hostId = c.req.param('id');
    const rows = await db
      .select()
      .from(hostEvents)
      .where(eq(hostEvents.hostId, hostId))
      .orderBy(asc(hostEvents.seq));

    return c.json({
      items: rows.map((r) => ({
        id: r.id,
        hostId: r.hostId,
        seq: Number(r.seq),
        sessionId: r.sessionId,
        taskId: r.taskId,
        eventType: r.eventType,
        payload: r.payloadJson,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
      })),
    });
  });

  return router;
}
