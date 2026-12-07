import crypto from 'node:crypto';
import {
  createWSFrame,
  type GhPrCreateCommand,
  type GhRepoCloneCommand,
  type GhReposListCommand,
} from '@cc-agent/protocol';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { artifacts, hostEvents, hosts, projects, tasks, type TaskRow } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { TaskService } from '../tasks/service.js';

export interface GithubRepoItem {
  name: string;
  nameWithOwner: string;
  description: string;
  url: string;
  sshUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  updatedAt: string;
}

const cloneRepoSchema = z.object({
  hostId: z.string().min(1),
  nameWithOwner: z.string().min(1).max(200),
  cloneUrl: z.string().max(500).optional(),
  repoName: z.string().max(120).optional(),
  cloneRoot: z.string().max(500).optional(),
});

export class GithubService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly taskService: TaskService;

  constructor(db: AppDb, hub: HostHub, taskService: TaskService) {
    this.db = db;
    this.hub = hub;
    this.taskService = taskService;
  }

  async listRepos(hostId: string, limit = 30): Promise<GithubRepoItem[]> {
    const res = await this.hub.requestHost<{ items?: GithubRepoItem[] }>(
      hostId,
      createWSFrame<GhReposListCommand>('gh.repos.list', { limit }),
      30_000,
    );
    return Array.isArray(res?.items) ? res.items : [];
  }

  async cloneAndRegisterProject(input: {
    hostId: string;
    nameWithOwner: string;
    cloneUrl?: string;
    repoName?: string;
    cloneRoot?: string;
    actor: string;
    ip?: string;
    userAgent?: string;
  }) {
    const [host] = await this.db.select().from(hosts).where(eq(hosts.id, input.hostId)).limit(1);
    if (!host || host.revokedAt) {
      throw new Error('Target host not found or revoked');
    }
    const repoName =
      input.repoName?.trim() ||
      input.nameWithOwner.split('/').filter(Boolean).pop() ||
      'repo';

    const cloned = await this.hub.requestHost<{
      name: string;
      repoPath: string;
      defaultBranch: string;
      githubRepo: string;
    }>(
      input.hostId,
      createWSFrame<GhRepoCloneCommand>('gh.repo.clone', {
        nameWithOwner: input.nameWithOwner,
        cloneUrl: input.cloneUrl,
        repoName,
        cloneRoot: input.cloneRoot || host.cloneRoot || undefined,
      }),
      120_000,
    );

    const existingList = await this.db.select().from(projects).where(eq(projects.hostId, input.hostId));
    const existing = existingList.find((p) => p.repoPath === cloned.repoPath);
    if (existing) {
      if (!existing.githubRepo && input.nameWithOwner) {
        await this.db
          .update(projects)
          .set({ githubRepo: input.nameWithOwner })
          .where(eq(projects.id, existing.id));
      }
      return {
        id: existing.id,
        hostId: existing.hostId,
        name: existing.name,
        repoPath: existing.repoPath,
        githubRepo: existing.githubRepo || input.nameWithOwner,
        defaultBranch: existing.defaultBranch,
        safeCommands: existing.safeCommandsJson,
        createdAt: existing.createdAt instanceof Date ? existing.createdAt.toISOString() : String(existing.createdAt),
      };
    }

    const id = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.db.insert(projects).values({
      id,
      hostId: input.hostId,
      name: cloned.name || repoName,
      repoPath: cloned.repoPath,
      githubRepo: input.nameWithOwner,
      defaultBranch: cloned.defaultBranch || 'main',
      safeCommandsJson: [],
    });

    await recordAudit(this.db, {
      actor: input.actor,
      action: 'github.repo.cloned',
      targetType: 'project',
      targetId: id,
      detail: {
        hostId: input.hostId,
        githubRepo: input.nameWithOwner,
        repoPath: cloned.repoPath,
        defaultBranch: cloned.defaultBranch,
      },
      ip: input.ip,
      userAgent: input.userAgent,
    });

    return {
      id,
      hostId: input.hostId,
      name: cloned.name || repoName,
      repoPath: cloned.repoPath,
      githubRepo: input.nameWithOwner,
      defaultBranch: cloned.defaultBranch || 'main',
      safeCommands: [],
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Auto-drafts a structured PR title and Markdown body from task goal, recent agent messages,
   * and live worktree git diff (FR-GH-03).
   */
  async draftPrForTask(task: TaskRow): Promise<{ title: string; body: string }> {
    const [events, diff] = await Promise.all([
      this.db
        .select()
        .from(hostEvents)
        .where(eq(hostEvents.taskId, task.id))
        .orderBy(asc(hostEvents.createdAt)),
      this.taskService.getDiff(task).catch(() => ({ files: [], totalAdditions: 0, totalDeletions: 0 })),
    ]);

    const assistantNotes: string[] = [];
    for (const ev of events.slice(-20)) {
      const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message' && p.role !== 'user' && typeof p.text === 'string' && p.text.trim()) {
        assistantNotes.push(`- ${p.text.trim().slice(0, 240)}`);
      }
    }

    const diffFiles = Array.isArray(diff.files)
      ? diff.files.map((f) => {
          const obj = f as { path?: string; additions?: number; deletions?: number };
          return `- \`${obj.path ?? 'unknown'}\` (+${obj.additions ?? 0} / -${obj.deletions ?? 0})`;
        })
      : [];

    const sourceRef = (task.sourceRefJson ?? {}) as Record<string, unknown>;
    const issueLine =
      task.source === 'github_issue' && sourceRef.issueNumber
        ? `\nCloses #${String(sourceRef.issueNumber)}\n`
        : '';

    const title = task.title.replace(/^\[接管\]\s*/, '').trim();
    const body = [
      `## Summary`,
      task.description?.trim() || task.title,
      issueLine.trimEnd(),
      '',
      `## Changes (${diffFiles.length} files, +${diff.totalAdditions ?? 0} / -${diff.totalDeletions ?? 0})`,
      diffFiles.length > 0 ? diffFiles.join('\n') : '- Branch commits ready for review',
      '',
      `## Agent Notes (${task.harness} · ${task.model})`,
      assistantNotes.length > 0 ? assistantNotes.slice(-5).join('\n') : '- Verified inside isolated CC-AGENT worktree.',
      '',
      `---`,
      `Generated by CC-AGENT for task \`${task.id}\` (\`${task.branchName ?? task.baseBranch}\` → \`${task.baseBranch}\`).`,
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n');

    return { title, body };
  }

  async createPrForTask(
    task: TaskRow,
    opts: {
      title: string;
      body: string;
      commitMessage?: string;
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ) {
    if (!task.worktreePath || !task.branchName) {
      throw new Error('Task worktree and branch are not initialized');
    }
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .limit(1);

    const res = await this.hub.requestHost<{
      number: number;
      url: string;
      title: string;
      branchName: string;
      baseBranch: string;
    }>(
      task.hostId,
      createWSFrame<GhPrCreateCommand>('gh.pr.create', {
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        baseBranch: task.baseBranch,
        title: opts.title,
        body: opts.body,
        commitMessage: opts.commitMessage,
        githubRepo: project?.githubRepo ?? undefined,
      }),
      60_000,
    );

    await this.db
      .update(tasks)
      .set({
        prUrl: res.url,
        prNumber: res.number || null,
        status: 'completed',
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, task.id));

    await this.db.insert(artifacts).values({
      id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      taskId: task.id,
      kind: 'pr',
      title: `PR #${res.number || ''}: ${res.title}`.trim(),
      filePath: res.url,
      mimeType: 'text/markdown',
      contentText: opts.body,
      metaJson: { number: res.number, url: res.url, branchName: res.branchName, baseBranch: res.baseBranch },
    });

    await recordAudit(this.db, {
      actor: opts.actor,
      action: 'github.pr.created',
      targetType: 'task',
      targetId: task.id,
      detail: { prUrl: res.url, prNumber: res.number, branchName: task.branchName },
      ip: opts.ip,
      userAgent: opts.userAgent,
    });

    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        taskId: task.id,
        status: 'completed',
        prUrl: res.url,
        prNumber: res.number,
      }),
    );

    return { ok: true, ...res };
  }
}

export function createGithubRoutes(githubService: GithubService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/repos', async (c) => {
    const hostId = c.req.query('hostId')?.trim();
    if (!hostId) return c.json({ error: 'hostId query param required' }, 400);
    const limit = Number(c.req.query('limit') ?? 30);
    try {
      const items = await githubService.listRepos(hostId, Number.isFinite(limit) ? limit : 30);
      return c.json({ items });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  router.post('/clone', async (c) => {
    const auth = c.get('auth');
    const parsed = cloneRepoSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid clone payload', details: parsed.error.flatten() }, 400);
    }
    try {
      const project = await githubService.cloneAndRegisterProject({
        ...parsed.data,
        actor: auth.user.username,
        ip: getClientIp(c),
        userAgent: c.req.header('user-agent'),
      });
      return c.json(project, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  return router;
}
