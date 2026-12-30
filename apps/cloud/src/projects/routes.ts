import crypto from 'node:crypto';
import {
  createWSFrame,
  isPermissionLevel,
  PERMISSION_LEVELS,
  type GitBranchesListCommand,
  type GitBranchesListResult,
  type GitBranchItem,
  type PermissionLevel,
  type WorktreeApproveSetupCommand,
  type WorktreeConfigInspection,
  type WorktreeFilesCommand,
  type WorktreeInspectConfigCommand,
  type WorktreeReadFileCommand,
} from '@cc-agent/protocol';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { ContextService } from '../context/service.js';
import type { AppDb } from '../db/index.js';
import { hosts, projects, tasks } from '../db/schema.js';
import type { ExternalSessionService } from '../external/routes.js';
import type { HostHub } from '../hosts/hub.js';
import type { LearningAndEvolutionService } from '../learning/service.js';
import {
  buildRawImageResponse,
  inferHostUserHomeDir,
  resolveCliGeneratedMediaDirs,
  resolveCodexWorktreesDir,
  resolveWorkspaceFileTargets,
  WorkspaceFileNotFoundError,
  WorkspacePathForbiddenError,
} from '../lib/workspaceFilePath.js';
import { readWorkspaceFileWithFallback, searchHostWorkspaceFiles } from '../skills/routes.js';

const createProjectSchema = z.object({
  hostId: z.string().min(1),
  name: z.string().min(1).max(120),
  repoPath: z.string().min(1).max(512),
  githubRepo: z.string().max(200).optional(),
  defaultBranch: z.string().min(1).max(120).default('main'),
  defaultPermissionLevel: z.enum(PERMISSION_LEVELS).nullable().optional(),
  safeCommands: z.array(z.string().min(1).max(200)).default([]),
  deployCommand: z.string().max(1000).nullable().optional(),
  maxConcurrentTasks: z.number().int().min(1).max(100).nullable().optional(),
});

const patchProjectSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  githubRepo: z.string().max(200).nullable().optional(),
  defaultBranch: z.string().min(1).max(120).optional(),
  defaultPermissionLevel: z.enum(PERMISSION_LEVELS).nullable().optional(),
  safeCommands: z.array(z.string().min(1).max(200)).optional(),
  deployCommand: z.string().max(1000).nullable().optional(),
  maxConcurrentTasks: z.number().int().min(1).max(100).nullable().optional(),
});

export function createProjectRoutes(
  db: AppDb,
  contextService?: ContextService,
  hub?: HostHub,
  externalService?: ExternalSessionService,
  learningService?: LearningAndEvolutionService,
): Hono<AuthEnv> {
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
        defaultPermissionLevel: isPermissionLevel(p.defaultPermissionLevel)
          ? (p.defaultPermissionLevel as PermissionLevel)
          : null,
        safeCommands: p.safeCommandsJson,
        deployCommand: p.deployCommand ?? null,
        maxConcurrentTasks: p.maxConcurrentTasks ?? null,
        createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      })),
    });
  });

  router.post('/discover', async (c) => {
    if (!externalService) {
      return c.json({ error: 'Discovery service not configured' }, 500);
    }
    const body = (await c.req.json().catch(() => ({}))) as { hostId?: string };
    const hostId = body.hostId?.trim() || undefined;
    try {
      const res = await externalService.syncAllOnlineHosts(hostId);
      if (res.ok === false) {
        const status = res.status ?? 503;
        return c.json(
          {
            ok: false,
            error: res.error ?? '扫描宿主机项目失败，请稍后重试',
            code: res.code ?? 'scan_failed',
            retryable: res.retryable ?? true,
            syncedHosts: res.syncedHosts,
            totalDiscovered: res.totalDiscovered,
            projectsDiscovered: res.projectsDiscovered,
            ...(res.failures && res.failures.length > 0 ? { failures: res.failures } : {}),
          },
          status,
        );
      }
      return c.json({
        ok: true,
        syncedHosts: res.syncedHosts,
        totalDiscovered: res.totalDiscovered,
        projectsDiscovered: res.projectsDiscovered,
      });
    } catch {
      return c.json(
        {
          ok: false,
          error: '扫描宿主机项目失败，请检查宿主机连接后重试',
          code: 'scan_failed',
          retryable: true,
          syncedHosts: 0,
          totalDiscovered: 0,
          projectsDiscovered: 0,
        },
        500,
      );
    }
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

    const isWin = host.os.toLowerCase().includes('win');
    const normRepoKey = (raw: string): string => {
      const trimmed = raw.trim();
      if (isWin) {
        const slashed = trimmed.replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
        const cleaned = /^[a-zA-Z]:\/?$/.test(slashed) ? `${slashed[0]}:/` : slashed.replace(/\/+$/, '');
        return cleaned.toLowerCase();
      }
      const collapsed = trimmed.replace(/\/{2,}/g, '/');
      return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
    };
    const targetPathKey = normRepoKey(parsed.data.repoPath);
    const existingOnHost = await db
      .select()
      .from(projects)
      .where(eq(projects.hostId, parsed.data.hostId));
    const dup = existingOnHost.find(
      (p) => !p.id.startsWith('proj_chat_') && normRepoKey(p.repoPath) === targetPathKey,
    );
    if (dup) {
      void learningService?.autoBootstrapProjectIfNeeded(dup, auth.user.username).catch(() => {});
      return c.json(
        {
          id: dup.id,
          hostId: dup.hostId,
          name: dup.name,
          repoPath: dup.repoPath,
          githubRepo: dup.githubRepo,
          defaultBranch: dup.defaultBranch,
          defaultPermissionLevel: isPermissionLevel(dup.defaultPermissionLevel)
            ? (dup.defaultPermissionLevel as PermissionLevel)
            : null,
          safeCommands: dup.safeCommandsJson,
          maxConcurrentTasks: dup.maxConcurrentTasks ?? null,
          createdAt: dup.createdAt instanceof Date ? dup.createdAt.toISOString() : String(dup.createdAt),
          alreadyExisted: true,
        },
        200,
      );
    }

    const id = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.insert(projects).values({
      id,
      hostId: parsed.data.hostId,
      name: parsed.data.name,
      repoPath: parsed.data.repoPath,
      githubRepo: parsed.data.githubRepo ?? null,
      defaultBranch: parsed.data.defaultBranch,
      defaultPermissionLevel: parsed.data.defaultPermissionLevel ?? null,
      safeCommandsJson: parsed.data.safeCommands,
      deployCommand: parsed.data.deployCommand?.trim() || null,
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

    void learningService?.autoBootstrapProjectIfNeeded(id, auth.user.username).catch(() => {});

    return c.json(
      {
        id,
        hostId: parsed.data.hostId,
        name: parsed.data.name,
        repoPath: parsed.data.repoPath,
        githubRepo: parsed.data.githubRepo ?? null,
        defaultBranch: parsed.data.defaultBranch,
        defaultPermissionLevel: parsed.data.defaultPermissionLevel ?? null,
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
    if (parsed.data.defaultPermissionLevel !== undefined) {
      updates.defaultPermissionLevel = parsed.data.defaultPermissionLevel;
    }
    if (parsed.data.safeCommands !== undefined) updates.safeCommandsJson = parsed.data.safeCommands;
    if (parsed.data.deployCommand !== undefined) {
      updates.deployCommand = parsed.data.deployCommand?.trim() || null;
    }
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

  // Read-only live project workspace directory listing (works against existing cc-host)
  router.get('/:id/files', async (c) => {
    const id = c.req.param('id');
    const subPath = c.req.query('subPath')?.trim() || undefined;
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) {
      return c.json({ error: 'Project not found' }, 404);
    }
    if (!hub || !hub.isHostOnline(project.hostId)) {
      return c.json({ error: '宿主机当前离线，无法读取实时目录' }, 409);
    }
    try {
      const files = await hub.requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
        project.hostId,
        createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
          worktreePath: project.repoPath,
          subPath,
        }),
        15_000,
      );
      return c.json({
        projectId: project.id,
        repoPath: project.repoPath,
        subPath: subPath ?? '',
        items: Array.isArray(files) ? files : [],
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Fast fuzzy file search for Composer @ mentions (supports v0.3.0+ native & v0.1.0 fallback)
  router.get('/:id/search-files', async (c) => {
    const id = c.req.param('id');
    const q = c.req.query('q')?.trim() ?? '';
    const limit = Number(c.req.query('limit') ?? 20);
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    if (!hub || !hub.isHostOnline(project.hostId)) {
      return c.json({ items: [] });
    }
    try {
      const items = await searchHostWorkspaceFiles(
        hub,
        project.hostId,
        project.repoPath,
        q,
        Number.isFinite(limit) ? limit : 20,
      );
      return c.json({ items });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // List live local/remote git branches (with fallback to project default + task branches for v0.1 hosts)
  router.get('/:id/branches', async (c) => {
    const id = c.req.param('id');
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) return c.json({ error: 'Project not found' }, 404);

    if (hub && hub.isHostOnline(project.hostId) && hub.hasHostCapability(project.hostId, 'git.branches')) {
      try {
        const res = await hub.requestHost<GitBranchesListResult>(
          project.hostId,
          createWSFrame<GitBranchesListCommand>('git.branches.list', {
            repoPath: project.repoPath,
            limit: 200,
          }),
          10_000,
        );
        if (res && Array.isArray(res.branches)) {
          return c.json({ branches: res.branches, source: 'live' as const });
        }
      } catch {
        // Fall through to DB fallback
      }
    }

    const projectTasks = await db
      .select({ baseBranch: tasks.baseBranch, branchName: tasks.branchName })
      .from(tasks)
      .where(eq(tasks.projectId, project.id));

    const seen = new Set<string>();
    const branches: GitBranchItem[] = [];
    const pushBranch = (name?: string | null, isCurrent = false) => {
      const clean = name?.trim();
      if (!clean || clean.startsWith('refs/') || seen.has(clean)) return;
      seen.add(clean);
      branches.push({
        name: clean,
        isRemote: clean.includes('/') && clean.startsWith('origin/'),
        ...(isCurrent ? { isCurrent: true } : {}),
      });
    };

    pushBranch(project.defaultBranch || 'main', true);
    for (const t of projectTasks) {
      pushBranch(t.baseBranch);
      pushBranch(t.branchName);
    }

    return c.json({ branches, source: 'fallback' as const });
  });

  // Read-only worktree compatibility config inspection (cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude)
  router.get('/:id/worktree-config', async (c) => {
    const id = c.req.param('id');
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    const fallback: WorktreeConfigInspection = {
      repoPath: project.repoPath,
      sharedDirectories: [],
      includePatterns: [],
      setupCommands: [],
      setupApproved: true,
    };
    if (!hub || !hub.isHostOnline(project.hostId) || !hub.hasHostCapability(project.hostId, 'worktree.config')) {
      return c.json(fallback);
    }
    try {
      const inspected = await hub.requestHost<WorktreeConfigInspection>(
        project.hostId,
        createWSFrame<WorktreeInspectConfigCommand>('git.worktree.inspect_config', {
          repoPath: project.repoPath,
        }),
        10_000,
      );
      return c.json(inspected ?? fallback);
    } catch {
      return c.json(fallback);
    }
  });

  // Record user approval for a specific SHA-256 hash of a repository's worktree setup script
  router.post('/:id/worktree-config/approve', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { setupHash?: string } | null;
    const setupHash = body?.setupHash?.trim();
    if (!setupHash) return c.json({ error: 'setupHash is required' }, 400);

    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    if (!hub || !hub.isHostOnline(project.hostId)) {
      return c.json({ error: '宿主机离线，无法写入审批哈希' }, 409);
    }
    if (!hub.hasHostCapability(project.hostId, 'worktree.config')) {
      return c.json({ error: '当前宿主机版本不支持 Worktree 初始化脚本审批，请升级 cc-host 至 v0.3.0+' }, 400);
    }
    try {
      const res = await hub.requestHost<WorktreeConfigInspection>(
        project.hostId,
        createWSFrame<WorktreeApproveSetupCommand>('git.worktree.approve_setup', {
          repoPath: project.repoPath,
          setupHash,
        }),
        10_000,
      );
      await recordAudit(db, {
        actor: auth.user.username,
        action: 'project.worktree_setup.approved',
        targetType: 'project',
        targetId: project.id,
        detail: { repoPath: project.repoPath, setupHash },
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(res);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Read-only live project file content preview (max 512KB per host gitops.ReadFile)
  router.get('/:id/file-content', async (c) => {
    const id = c.req.param('id');
    const filePath = c.req.query('path')?.trim();
    if (!filePath) {
      return c.json({ error: 'Missing path query parameter' }, 400);
    }
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) {
      return c.json({ error: 'Project not found' }, 404);
    }
    if (!hub || !hub.isHostOnline(project.hostId)) {
      return c.json({ error: '宿主机当前离线，无法预览文件内容' }, 409);
    }
    try {
      const [hostRow] = await db
        .select()
        .from(hosts)
        .where(eq(hosts.id, project.hostId))
        .limit(1);
      const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
      const hostProjects = await db
        .select()
        .from(projects)
        .where(eq(projects.hostId, project.hostId));
      const resolved = resolveWorkspaceFileTargets(filePath, {
        relativeRoots: [project.repoPath],
        allowedAbsoluteRoots: [
          ...hostProjects.map((p) => p.repoPath),
          hostRow?.cloneRoot,
          resolveCodexWorktreesDir(hostRow?.clisJson, isWin),
          ...resolveCliGeneratedMediaDirs(hostRow?.clisJson, isWin),
        ],
        userHomeDir: inferHostUserHomeDir(
          hostRow?.clisJson,
          [project.repoPath, hostRow?.cloneRoot],
          isWin,
        ),
        allowSafeTempRoots: true,
        isWin,
      });

      const res = await readWorkspaceFileWithFallback({
        hub,
        hostId: project.hostId,
        requestedPath: filePath,
        attempts: resolved.attempts,
        allowSearchFallback: !resolved.isAbsolute,
        isWin,
      });
      return c.json({
        projectId: project.id,
        ...res,
      });
    } catch (err) {
      if (err instanceof WorkspacePathForbiddenError) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof WorkspaceFileNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  router.get('/:id/file-raw', async (c) => {
    const id = c.req.param('id');
    const filePath = c.req.query('path')?.trim();
    if (!filePath) {
      return c.json({ error: 'Missing path query parameter' }, 400);
    }
    const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) {
      return c.json({ error: 'Project not found' }, 404);
    }
    if (!hub || !hub.isHostOnline(project.hostId)) {
      return c.json({ error: '宿主机当前离线，无法预览文件内容' }, 409);
    }
    try {
      const [hostRow] = await db
        .select()
        .from(hosts)
        .where(eq(hosts.id, project.hostId))
        .limit(1);
      const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
      const hostProjects = await db
        .select()
        .from(projects)
        .where(eq(projects.hostId, project.hostId));
      const resolved = resolveWorkspaceFileTargets(filePath, {
        relativeRoots: [project.repoPath],
        allowedAbsoluteRoots: [
          ...hostProjects.map((p) => p.repoPath),
          hostRow?.cloneRoot,
          resolveCodexWorktreesDir(hostRow?.clisJson, isWin),
          ...resolveCliGeneratedMediaDirs(hostRow?.clisJson, isWin),
        ],
        userHomeDir: inferHostUserHomeDir(
          hostRow?.clisJson,
          [project.repoPath, hostRow?.cloneRoot],
          isWin,
        ),
        allowSafeTempRoots: true,
        isWin,
      });
      const res = await readWorkspaceFileWithFallback({
        hub,
        hostId: project.hostId,
        requestedPath: filePath,
        attempts: resolved.attempts,
        allowSearchFallback: !resolved.isAbsolute,
        isWin,
      });
      const imgResp = buildRawImageResponse(res);
      if (!imgResp) {
        return c.json({ error: '仅支持图片文件预览' }, 415);
      }
      return imgResp;
    } catch (err) {
      if (err instanceof WorkspacePathForbiddenError) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof WorkspaceFileNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: (err as Error).message }, 400);
    }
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
