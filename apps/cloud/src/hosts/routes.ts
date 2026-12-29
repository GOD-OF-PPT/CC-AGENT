import crypto from 'node:crypto';
import { createWSFrame, type HarnessKind, type WorktreeFilesCommand } from '@cc-agent/protocol';
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp, sha256Hex } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hostEvents, hosts, pairingCodes, projects } from '../db/schema.js';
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

    // Atomic single-use claim prevents concurrent requests from minting two hosts from one code
    const claimed = await db
      .update(pairingCodes)
      .set({ usedAt: now })
      .where(
        and(
          eq(pairingCodes.id, pc.id),
          isNull(pairingCodes.usedAt),
          gt(pairingCodes.expiresAt, now),
        ),
      )
      .returning({ id: pairingCodes.id });
    if (claimed.length === 0) {
      await recordAudit(db, {
        actor: 'host-pairing',
        action: 'host.pair.rejected',
        targetType: 'pairing_code',
        targetId: pc.id,
        detail: { reason: 'already_used_concurrent' },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json({ error: 'Pairing code expired or already used' }, 401);
    }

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

  router.get('/:id/dirs', async (c) => {
    const hostId = c.req.param('id');
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host || host.revokedAt) {
      return c.json({ error: 'Host not found' }, 404);
    }

    const isWin = host.os.toLowerCase().includes('win');
    const normalizePath = (raw: string): string => {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      if (isWin) {
        const slashed = trimmed.replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
        if (/^[a-zA-Z]:\/?$/.test(slashed)) return `${slashed[0]!.toUpperCase()}:/`;
        return slashed.replace(/\/+$/, '');
      }
      const collapsed = trimmed.replace(/\/{2,}/g, '/');
      return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
    };
    const compareKey = (raw: string): string => {
      const n = normalizePath(raw);
      return isWin ? n.toLowerCase() : n;
    };
    const parentOf = (normalized: string): string | null => {
      if (!normalized) return null;
      if (isWin) {
        if (/^[a-zA-Z]:\/?$/.test(normalized)) return null;
        const idx = normalized.lastIndexOf('/');
        if (idx <= 0) return null;
        const p = normalized.slice(0, idx);
        return /^[a-zA-Z]:$/.test(p) ? `${p}/` : p;
      }
      if (normalized === '/') return null;
      const idx = normalized.lastIndexOf('/');
      if (idx < 0) return null;
      return idx === 0 ? '/' : normalized.slice(0, idx);
    };
    const basenameOf = (normalized: string): string => {
      const stripped = normalized.replace(/\/+$/, '');
      const idx = stripped.lastIndexOf('/');
      return idx >= 0 ? stripped.slice(idx + 1) : stripped;
    };
    const joinChild = (base: string, child: string): string =>
      base.endsWith('/') ? `${base}${child}` : `${base}/${child}`;

    const hostProjects = await db
      .select()
      .from(projects)
      .where(eq(projects.hostId, hostId))
      .orderBy(desc(projects.createdAt));
    const realProjects = hostProjects.filter((p) => !p.id.startsWith('proj_chat_'));
    const registeredByPath = new Map<string, { id: string; name: string }>();
    for (const p of realProjects) {
      registeredByPath.set(compareKey(p.repoPath), { id: p.id, name: p.name });
    }

    const quickRoots: Array<{ label: string; path: string }> = [];
    const seenRoots = new Set<string>();
    const pushRoot = (label: string, rawPath?: string | null) => {
      if (!rawPath) return;
      const norm = normalizePath(rawPath);
      if (!norm) return;
      const key = compareKey(norm);
      if (seenRoots.has(key)) return;
      seenRoots.add(key);
      quickRoots.push({ label, path: norm });
    };

    if (host.cloneRoot?.trim()) {
      pushRoot('托管根目录', host.cloneRoot);
    }
    for (const p of realProjects) {
      const parent = parentOf(normalizePath(p.repoPath));
      if (parent) {
        pushRoot(basenameOf(parent) || parent, parent);
      }
      if (quickRoots.length >= 5) break;
    }
    if (isWin) {
      for (const p of realProjects) {
        const m = normalizePath(p.repoPath).match(/^([a-zA-Z]:)/);
        if (m?.[1]) pushRoot(`${m[1].toUpperCase()}/`, `${m[1].toUpperCase()}/`);
      }
      pushRoot('C:/', 'C:/');
    } else if (host.os.toLowerCase().includes('darwin')) {
      pushRoot('/Users', '/Users');
    } else {
      pushRoot('/home', '/home');
    }

    const requestedRaw = c.req.query('path')?.trim() || '';
    const currentPath = requestedRaw
      ? normalizePath(requestedRaw)
      : quickRoots[0]?.path || (isWin ? 'C:/' : '/Users');
    const parentPath = parentOf(currentPath);

    if (!hub.isHostOnline(hostId)) {
      return c.json(
        {
          error: '宿主机当前离线，无法浏览本机目录（仍可手动输入路径登记）',
          hostId: host.id,
          hostName: host.name,
          os: host.os,
          currentPath,
          parentPath,
          quickRoots,
          entries: [],
        },
        409,
      );
    }

    const MARKER_LABELS: Record<string, string> = {
      'package.json': 'Node',
      'pnpm-workspace.yaml': 'Monorepo',
      'go.mod': 'Go',
      'cargo.toml': 'Rust',
      'pyproject.toml': 'Python',
      'requirements.txt': 'Python',
      'pom.xml': 'Java',
      'build.gradle': 'Gradle',
      'composer.json': 'PHP',
      'gemfile': 'Ruby',
      'dockerfile': 'Docker',
    };

    try {
      const files = await hub.requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
        hostId,
        createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
          worktreePath: currentPath,
        }),
        15_000,
      );
      const list = Array.isArray(files) ? files : [];
      const childDirs = new Map<string, { name: string; markers: Set<string> }>();
      const currentMarkers = new Set<string>();

      for (const item of list) {
        const cleanRel = String(item.path ?? '').replace(/\\+/g, '/').replace(/^\/+|\/+$/g, '');
        if (!cleanRel) continue;
        const slashIdx = cleanRel.indexOf('/');
        if (slashIdx < 0) {
          if (item.isDir) {
            if (!childDirs.has(cleanRel)) {
              childDirs.set(cleanRel, { name: cleanRel, markers: new Set() });
            }
          } else {
            const label = MARKER_LABELS[cleanRel.toLowerCase()];
            if (label) currentMarkers.add(label);
          }
        } else {
          const topDir = cleanRel.slice(0, slashIdx);
          const rest = cleanRel.slice(slashIdx + 1);
          if (!rest.includes('/') && !item.isDir) {
            const label = MARKER_LABELS[rest.toLowerCase()];
            if (label && childDirs.has(topDir)) {
              childDirs.get(topDir)!.markers.add(label);
            }
          }
        }
      }

      const entries = Array.from(childDirs.values())
        .map((d) => {
          const fullPath = joinChild(currentPath, d.name);
          const reg = registeredByPath.get(compareKey(fullPath));
          return {
            name: d.name,
            path: fullPath,
            hidden: d.name.startsWith('.'),
            alreadyRegistered: Boolean(reg),
            ...(reg ? { projectId: reg.id, registeredName: reg.name } : {}),
            markers: Array.from(d.markers).slice(0, 3),
          };
        })
        .sort((a, b) => {
          if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
          if (a.alreadyRegistered !== b.alreadyRegistered) return a.alreadyRegistered ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });

      const curReg = registeredByPath.get(compareKey(currentPath));
      return c.json({
        hostId: host.id,
        hostName: host.name,
        os: host.os,
        currentPath,
        parentPath,
        currentRegisteredProjectId: curReg?.id ?? null,
        currentMarkers: Array.from(currentMarkers).slice(0, 4),
        quickRoots,
        entries,
      });
    } catch (err) {
      return c.json(
        {
          error: (err as Error).message || '无法读取该目录',
          hostId: host.id,
          hostName: host.name,
          os: host.os,
          currentPath,
          parentPath,
          quickRoots,
          entries: [],
        },
        400,
      );
    }
  });

  router.get('/:id/events', async (c) => {
    const hostId = c.req.param('id');
    const rawLimit = Number(c.req.query('limit') ?? 200);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.floor(rawLimit))) : 200;
    const rawAfterSeq = c.req.query('afterSeq');
    const parsedAfterSeq = rawAfterSeq !== undefined ? Number(rawAfterSeq) : Number.NaN;
    const hasAfterSeq = Number.isFinite(parsedAfterSeq) && parsedAfterSeq >= 0;

    const rows = await db
      .select()
      .from(hostEvents)
      .where(
        hasAfterSeq
          ? and(eq(hostEvents.hostId, hostId), gt(hostEvents.seq, Math.floor(parsedAfterSeq)))
          : eq(hostEvents.hostId, hostId),
      )
      .orderBy(asc(hostEvents.seq))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];

    return c.json({
      items: pageRows.map((r) => ({
        id: r.id,
        hostId: r.hostId,
        seq: Number(r.seq),
        sessionId: r.sessionId,
        taskId: r.taskId,
        eventType: r.eventType,
        payload: r.payloadJson,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
      })),
      hasMore,
      nextAfterSeq: lastRow ? Number(lastRow.seq) : null,
    });
  });

  return router;
}
