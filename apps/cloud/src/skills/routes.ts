import crypto from 'node:crypto';
import {
  createWSFrame,
  type HarnessKind,
  type SkillCatalogEntry,
  type SkillsPollCommand,
  type SkillsReportPayload,
  type WorktreeFileMatch,
  type WorktreeFilesCommand,
  type WorktreeReadFileCommand,
  type WorktreeSearchFilesCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth/middleware.js';
import type { AppDb } from '../db/index.js';
import { hostSkillsCatalog, hosts, projects } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import {
  WorkspaceFileNotFoundError,
  type WorkspaceFileAttempt,
} from '../lib/workspaceFilePath.js';
import { AUTHORITATIVE_HANDOFF_ARGUMENT_HINT } from './handoffSkill.js';
import { AUTHORITATIVE_LEARN_ARGUMENT_HINT } from './learnSkill.js';

const BUILTIN_SKILLS: SkillCatalogEntry[] = [
  {
    trigger: '/review',
    name: 'review',
    description: '审查当前仓库改动并按 P0/P1/P2 列出问题与修改建议',
    source: 'builtin',
  },
  {
    trigger: '/plan',
    name: 'plan',
    description: '先调研代码并输出分步技术方案与验收步骤',
    source: 'builtin',
  },
  {
    trigger: '/test',
    name: 'test',
    description: '运行测试套件与类型检查并定位修复失败用例',
    source: 'builtin',
  },
  {
    trigger: '/compact',
    name: 'compact',
    description: '压缩当前上下文并保留核心结论与任务进度',
    source: 'builtin',
  },
  {
    trigger: '/init',
    name: 'init',
    description: '检查项目目录结构与构建脚本并初始化协作规范',
    source: 'builtin',
  },
  {
    trigger: '/handoff',
    name: 'handoff',
    description: '按开源权威 mattpocock/skills@handoff 将当前会话浓缩为便携交接文档（保存至系统临时目录）',
    source: 'builtin',
    argumentHint: AUTHORITATIVE_HANDOFF_ARGUMENT_HINT,
    disableModelInvocation: true,
  },
  {
    trigger: '/learn',
    name: 'learn',
    description: '从近期交互纠偏、故障修复或成功方案中提炼可复用规范（Rule）或技能（Skill）并持久化',
    source: 'builtin',
    argumentHint: AUTHORITATIVE_LEARN_ARGUMENT_HINT,
    disableModelInvocation: false,
  },
];

const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'target',
  '.worktrees',
  '.venv',
  '__pycache__',
  'build',
]);

interface LegacyDirCacheEntry {
  files: string[];
  fetchedAt: number;
}

const legacyFileListCache = new Map<string, LegacyDirCacheEntry>();
const LEGACY_CACHE_TTL_MS = 10_000;

export function scoreFileMatch(relPath: string, queryLow: string): number {
  if (!queryLow) {
    const depth = (relPath.match(/\//g) ?? []).length;
    return Math.max(10, 60 - depth * 8);
  }
  const lowPath = relPath.toLowerCase();
  const base = lowPath.slice(lowPath.lastIndexOf('/') + 1);
  if (base === queryLow) return 100;
  if (base.startsWith(queryLow)) return 85;
  if (base.includes(queryLow)) return 70;
  if (lowPath.includes(queryLow)) return 55;
  let qi = 0;
  for (let i = 0; i < lowPath.length && qi < queryLow.length; i++) {
    if (lowPath[i] === queryLow[qi]) qi++;
  }
  return qi === queryLow.length ? 35 : 0;
}

/**
 * Unified `@` file fuzzy search: uses native Go `git.worktree.search_files` on v0.3.0+ hosts,
 * and falls back cleanly to a 2-level `git.worktree.files` scan + fuzzy rank on v0.1.0 hosts.
 */
export async function searchHostWorkspaceFiles(
  hub: HostHub,
  hostId: string,
  worktreePath: string,
  query: string,
  limit = 20,
): Promise<WorktreeFileMatch[]> {
  if (!hub.isHostOnline(hostId) || !worktreePath.trim()) {
    return [];
  }
  const boundedLimit = Math.min(60, Math.max(1, limit));

  if (hub.hasHostCapability(hostId, 'git.search_files')) {
    try {
      const matches = await hub.requestHost<WorktreeFileMatch[]>(
        hostId,
        createWSFrame<WorktreeSearchFilesCommand>('git.worktree.search_files', {
          worktreePath,
          query,
          limit: boundedLimit,
        }),
        8_000,
      );
      if (Array.isArray(matches)) {
        return matches.slice(0, boundedLimit);
      }
    } catch {
      // Fall through to legacy 2-level directory scan
    }
  }

  const cacheKey = `${hostId}::${worktreePath}`;
  let fileList: string[] | null = null;
  const cached = legacyFileListCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < LEGACY_CACHE_TTL_MS) {
    fileList = cached.files;
  }

  if (!fileList) {
    const collected: string[] = [];
    const topEntries = await hub
      .requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
        hostId,
        createWSFrame<WorktreeFilesCommand>('git.worktree.files', { worktreePath }),
        8_000,
      )
      .catch(() => []);

    const subDirs: string[] = [];
    for (const ent of Array.isArray(topEntries) ? topEntries : []) {
      const clean = String(ent.path ?? '').replace(/\\/g, '/');
      if (!clean) continue;
      if (ent.isDir) {
        const base = clean.slice(clean.lastIndexOf('/') + 1);
        if (!SEARCH_SKIP_DIRS.has(base) && !base.startsWith('.')) {
          subDirs.push(clean);
        }
      } else {
        collected.push(clean);
      }
    }

    // Expand up to 14 top-level directories in parallel (1 level deeper)
    await Promise.all(
      subDirs.slice(0, 14).map(async (dir) => {
        const children = await hub
          .requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
            hostId,
            createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
              worktreePath,
              subPath: dir,
            }),
            5_000,
          )
          .catch(() => []);
        for (const ch of Array.isArray(children) ? children : []) {
          const clean = String(ch.path ?? '').replace(/\\/g, '/');
          if (!clean) continue;
          if (!ch.isDir) {
            collected.push(clean);
          } else {
            const subBase = clean.slice(clean.lastIndexOf('/') + 1);
            if (!SEARCH_SKIP_DIRS.has(subBase) && subDirs.length < 24) {
              const grand = await hub
                .requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
                  hostId,
                  createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
                    worktreePath,
                    subPath: clean,
                  }),
                  4_000,
                )
                .catch(() => []);
              for (const g of Array.isArray(grand) ? grand : []) {
                if (!g.isDir && g.path) {
                  collected.push(String(g.path).replace(/\\/g, '/'));
                }
              }
            }
          }
        }
      }),
    );

    fileList = Array.from(new Set(collected));
    legacyFileListCache.set(cacheKey, { files: fileList, fetchedAt: Date.now() });
  }

  const qLow = query.trim().toLowerCase();
  const ranked: WorktreeFileMatch[] = [];
  for (const rel of fileList) {
    const score = scoreFileMatch(rel, qLow);
    if (score > 0) {
      ranked.push({ path: rel, isDir: false, score });
    }
  }
  ranked.sort((a, b) => {
    if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });
  return ranked.slice(0, boundedLimit);
}

export interface WorkspaceFileReadResult {
  rootPath: string;
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  isBase64?: boolean;
  mimeType?: string;
}

function isLikelyFileNotFoundError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err ?? '').toLowerCase();
  return (
    msg.includes('no such file') ||
    msg.includes('cannot find the file') ||
    msg.includes('cannot find the path') ||
    msg.includes('does not exist') ||
    msg.includes('not found') ||
    msg.includes('enoent')
  );
}

/**
 * Reads a workspace file across ordered `(rootPath, relPath)` attempts.
 * If direct relative lookup fails (e.g. a bare filename like `gateway.mjs` clicked
 * in chat that actually lives in a subdirectory), falls back to workspace file search
 * before returning a clear 404 `WorkspaceFileNotFoundError`.
 */
export async function readWorkspaceFileWithFallback(params: {
  hub: HostHub;
  hostId: string;
  requestedPath: string;
  attempts: WorkspaceFileAttempt[];
  allowSearchFallback: boolean;
  isWin: boolean;
  timeoutMs?: number;
}): Promise<WorkspaceFileReadResult> {
  const { hub, hostId, requestedPath, attempts, allowSearchFallback, isWin, timeoutMs = 15_000 } =
    params;

  let lastErr: Error | null = null;
  for (const attempt of attempts) {
    try {
      const res = await hub.requestHost<{
        path: string;
        content: string;
        size: number;
        truncated: boolean;
        isBase64?: boolean;
        mimeType?: string;
      }>(
        hostId,
        createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
          worktreePath: attempt.rootPath,
          relPath: attempt.relPath,
        }),
        timeoutMs,
      );
      return {
        rootPath: attempt.rootPath,
        ...res,
      };
    } catch (err) {
      lastErr = err as Error;
    }
  }

  if (allowSearchFallback && attempts.length > 0 && hub.isHostOnline(hostId)) {
    const rawRel = attempts[0]!.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const baseName = rawRel.slice(rawRel.lastIndexOf('/') + 1);
    const normRel = isWin ? rawRel.toLowerCase() : rawRel;
    const normBase = isWin ? baseName.toLowerCase() : baseName;

    if (baseName) {
      const seenRoots = new Set<string>();
      for (const attempt of attempts) {
        const rootKey = isWin ? attempt.rootPath.toLowerCase() : attempt.rootPath;
        if (seenRoots.has(rootKey)) continue;
        seenRoots.add(rootKey);

        const matches = await searchHostWorkspaceFiles(hub, hostId, attempt.rootPath, baseName, 30).catch(
          () => [],
        );
        const candidates = matches
          .filter((m) => !m.isDir && Boolean(m.path))
          .map((m) => m.path.replace(/\\/g, '/').replace(/^\/+/, ''))
          .filter((p) => {
            const cmp = isWin ? p.toLowerCase() : p;
            if (cmp === normRel || cmp.endsWith(`/${normRel}`)) return true;
            const candBase = cmp.slice(cmp.lastIndexOf('/') + 1);
            return candBase === normBase;
          })
          .sort((a, b) => {
            const aCmp = isWin ? a.toLowerCase() : a;
            const bCmp = isWin ? b.toLowerCase() : b;
            const aSuffix = aCmp === normRel || aCmp.endsWith(`/${normRel}`) ? 0 : 1;
            const bSuffix = bCmp === normRel || bCmp.endsWith(`/${normRel}`) ? 0 : 1;
            if (aSuffix !== bSuffix) return aSuffix - bSuffix;
            const aDepth = a.split('/').length;
            const bDepth = b.split('/').length;
            if (aDepth !== bDepth) return aDepth - bDepth;
            return a.length - b.length;
          });

        const bestMatch = candidates[0];
        if (bestMatch && bestMatch !== attempt.relPath) {
          try {
            const res = await hub.requestHost<{
              path: string;
              content: string;
              size: number;
              truncated: boolean;
              isBase64?: boolean;
              mimeType?: string;
            }>(
              hostId,
              createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
                worktreePath: attempt.rootPath,
                relPath: bestMatch,
              }),
              timeoutMs,
            );
            return {
              rootPath: attempt.rootPath,
              ...res,
            };
          } catch (err) {
            lastErr = err as Error;
          }
        }
      }
    }
  }

  if (!lastErr || isLikelyFileNotFoundError(lastErr)) {
    throw new WorkspaceFileNotFoundError(
      `未在当前工作区找到文件「${requestedPath}」（可能位于工作区外部或尚未创建）`,
    );
  }
  throw lastErr;
}

export function parseSkillFrontmatter(
  raw: string,
  fallbackName: string,
): {
  name: string;
  description: string;
  argumentHint?: string;
  disableModelInvocation?: boolean;
} {
  let name = fallbackName.trim();
  let description = '';
  let argumentHint = '';
  let disableModelInvocation = false;
  const trimmed = raw.replace(/\r\n/g, '\n').trim();

  if (trimmed.startsWith('---\n')) {
    const endIdx = trimmed.indexOf('\n---', 4);
    if (endIdx >= 0) {
      const fm = trimmed.slice(4, endIdx);
      for (const line of fm.split('\n')) {
        const ln = line.trim();
        if (!ln || ln.startsWith('#')) continue;
        const colon = ln.indexOf(':');
        if (colon <= 0) continue;
        const key = ln.slice(0, colon).trim().toLowerCase();
        const val = ln.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
        if (key === 'name' && val) name = val;
        if (key === 'description' && val && !description) description = val;
        if ((key === 'argument-hint' || key === 'argument_hint' || key === 'argumenthint') && val && !argumentHint) {
          argumentHint = val;
        }
        if (
          (key === 'disable-model-invocation' ||
            key === 'disable_model_invocation' ||
            key === 'disablemodelinvocation') &&
          val.toLowerCase() === 'true'
        ) {
          disableModelInvocation = true;
        }
      }
    }
  }

  if (!description) {
    let body = trimmed;
    if (body.startsWith('---\n')) {
      const endIdx = body.indexOf('\n---', 4);
      if (endIdx >= 0) body = body.slice(endIdx + 4).trim();
    }
    for (const line of body.split('\n')) {
      const ln = line.trim();
      if (!ln || ln.startsWith('#') || ln.startsWith('---')) continue;
      description = ln;
      break;
    }
  }
  if (description.length > 180) {
    description = `${description.slice(0, 180)}…`;
  }
  if (argumentHint.length > 160) {
    argumentHint = `${argumentHint.slice(0, 160)}…`;
  }
  return {
    name: name || fallbackName,
    description: description || '本地发现的自定义 Skill',
    ...(argumentHint ? { argumentHint } : {}),
    ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
  };
}

function inferHomeDirFromHost(hostRow: typeof hosts.$inferSelect): string | null {
  const clis = Array.isArray(hostRow.clisJson) ? hostRow.clisJson : [];
  for (const raw of clis) {
    const cli = raw as { credentialDir?: string };
    if (typeof cli?.credentialDir === 'string' && cli.credentialDir.trim()) {
      const cleaned = cli.credentialDir.trim().replace(/[\\/]+$/, '');
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini)$/i);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

function joinPathForHost(base: string, rel: string, isWin: boolean): string {
  const useBack = base.includes('\\') || (isWin && !base.includes('/'));
  const sep = useBack ? '\\' : '/';
  const cleanBase = base.replace(/[\\/]+$/, '');
  const cleanRel = rel.replace(/^[\\/]+/, '');
  return `${cleanBase}${sep}${useBack ? cleanRel.replace(/\//g, '\\') : cleanRel.replace(/\\/g, '/')}`;
}

function mergeSkillEntries(groups: SkillCatalogEntry[][]): SkillCatalogEntry[] {
  const byTrigger = new Map<string, SkillCatalogEntry>();
  for (const b of BUILTIN_SKILLS) {
    byTrigger.set(b.trigger.toLowerCase(), b);
  }
  for (const list of groups) {
    for (const item of list) {
      if (!item?.trigger) continue;
      const trig = item.trigger.startsWith('/') ? item.trigger : `/${item.trigger}`;
      byTrigger.set(trig.toLowerCase(), { ...item, trigger: trig });
    }
  }
  const rank = (src: string) => (src === 'project_skill' ? 0 : src === 'global_skill' ? 1 : 2);
  return Array.from(byTrigger.values()).sort((a, b) => {
    const ra = rank(a.source);
    const rb = rank(b.source);
    if (ra !== rb) return ra - rb;
    return a.trigger.toLowerCase().localeCompare(b.trigger.toLowerCase());
  });
}

export class SkillsCatalogService {
  private readonly db: AppDb;
  private readonly hub: HostHub;

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'skills.report') return;
    const payload = (frame.payload ?? {}) as Partial<SkillsReportPayload>;
    const items = Array.isArray(payload.items) ? payload.items : [];
    await this.upsertSkills(hostId, '__global__', null, 'all', items);
  }

  async upsertSkills(
    hostId: string,
    scopeKey: string,
    projectId: string | null,
    harness: string,
    items: SkillCatalogEntry[],
  ): Promise<void> {
    const now = new Date();
    const merged = mergeSkillEntries([items]);
    await this.db
      .insert(hostSkillsCatalog)
      .values({
        id: `skc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        hostId,
        scopeKey,
        projectId,
        harness,
        itemsJson: merged,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [hostSkillsCatalog.hostId, hostSkillsCatalog.scopeKey, hostSkillsCatalog.harness],
        set: {
          projectId,
          itemsJson: merged,
          updatedAt: now,
        },
      });
  }

  private async scanLegacySkillRoot(
    hostId: string,
    rootDir: string,
    source: 'global_skill' | 'project_skill',
    harnessHint: string,
  ): Promise<SkillCatalogEntry[]> {
    const entries = await this.hub
      .requestHost<Array<{ path: string; isDir: boolean; size: number }>>(
        hostId,
        createWSFrame<WorktreeFilesCommand>('git.worktree.files', { worktreePath: rootDir }),
        6_000,
      )
      .catch(() => []);
    if (!Array.isArray(entries) || entries.length === 0) return [];

    const dirs = entries
      .filter((e) => e.isDir && e.path && !String(e.path).startsWith('.'))
      .slice(0, 30);

    const out: SkillCatalogEntry[] = [];
    await Promise.all(
      dirs.map(async (dir) => {
        const slug = String(dir.path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!slug) return;
        const fileRes = await this.hub
          .requestHost<{ content?: string }>(
            hostId,
            createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
              worktreePath: rootDir,
              relPath: `${slug}/SKILL.md`,
            }),
            5_000,
          )
          .catch(() => null);
        if (!fileRes?.content) return;
        const parsed = parseSkillFrontmatter(fileRes.content.slice(0, 8192), slug);
        const triggerSlug = parsed.name.replace(/^\/+/, '').trim() || slug;
        out.push({
          trigger: `/${triggerSlug}`,
          name: parsed.name,
          description: parsed.description,
          source,
          harness: harnessHint,
          ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
          ...(parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
        });
      }),
    );
    return out;
  }

  async refreshSkills(
    hostId: string,
    opts: { projectId?: string | null; harness?: HarnessKind } = {},
  ): Promise<SkillCatalogEntry[]> {
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!hostRow) return [...BUILTIN_SKILLS];

    let repoPath = '';
    const scopeKey = opts.projectId ? opts.projectId : '__global__';
    if (opts.projectId) {
      const [proj] = await this.db
        .select()
        .from(projects)
        .where(eq(projects.id, opts.projectId))
        .limit(1);
      if (proj?.repoPath) repoPath = proj.repoPath;
    }

    if (!this.hub.isHostOnline(hostId)) {
      return this.listSkills(hostId, opts.projectId ?? null);
    }

    // Fast path: native Go Host v0.3.0+ skills.poll RPC
    if (this.hub.hasHostCapability(hostId, 'skills.catalog')) {
      try {
        const polled = await this.hub.requestHost<SkillsReportPayload>(
          hostId,
          createWSFrame<SkillsPollCommand>('skills.poll', {
            repoPath: repoPath || undefined,
            harness: opts.harness,
            force: true,
          }),
          10_000,
        );
        const items = Array.isArray(polled?.items) ? polled.items : [];
        await this.upsertSkills(hostId, scopeKey, opts.projectId ?? null, 'all', items);
        return mergeSkillEntries([items]);
      } catch {
        // Fall through to legacy file-based discovery
      }
    }

    // Legacy v0.1.0 Host fallback via git.worktree.files + git.worktree.read_file
    const isWin = hostRow.os.toLowerCase().includes('win');
    const homeDir = inferHomeDirFromHost(hostRow);
    const discoveredGroups: SkillCatalogEntry[][] = [];

    if (homeDir) {
      const globalRoots: Array<[string, string]> = [
        ['.agents/skills', 'all'],
        ['.cc-switch/skills', 'all'],
        ['.claude/skills', 'claude'],
        ['.codex/skills', 'codex'],
        ['.gemini/antigravity/skills', 'antigravity'],
        ['.dsh/skills', 'dsh'],
      ];
      const results = await Promise.all(
        globalRoots.map(([rel, h]) =>
          this.scanLegacySkillRoot(hostId, joinPathForHost(homeDir, rel, isWin), 'global_skill', h),
        ),
      );
      discoveredGroups.push(...results);
    }

    if (repoPath) {
      const projRoots: Array<[string, string]> = [
        ['.agents/skills', 'all'],
        ['.claude/skills', 'claude'],
        ['.codex/skills', 'codex'],
      ];
      const results = await Promise.all(
        projRoots.map(([rel, h]) =>
          this.scanLegacySkillRoot(hostId, joinPathForHost(repoPath, rel, isWin), 'project_skill', h),
        ),
      );
      discoveredGroups.push(...results);
    }

    const merged = mergeSkillEntries(discoveredGroups);
    await this.upsertSkills(hostId, scopeKey, opts.projectId ?? null, 'all', merged);
    return merged;
  }

  async listSkills(hostId?: string | null, projectId?: string | null): Promise<SkillCatalogEntry[]> {
    if (!hostId) {
      return [...BUILTIN_SKILLS];
    }
    const groups: SkillCatalogEntry[][] = [];
    const globalRows = await this.db
      .select()
      .from(hostSkillsCatalog)
      .where(and(eq(hostSkillsCatalog.hostId, hostId), eq(hostSkillsCatalog.scopeKey, '__global__')));
    for (const r of globalRows) {
      if (Array.isArray(r.itemsJson)) groups.push(r.itemsJson as SkillCatalogEntry[]);
    }

    if (projectId) {
      const projRows = await this.db
        .select()
        .from(hostSkillsCatalog)
        .where(and(eq(hostSkillsCatalog.hostId, hostId), eq(hostSkillsCatalog.scopeKey, projectId)));
      for (const r of projRows) {
        if (Array.isArray(r.itemsJson)) groups.push(r.itemsJson as SkillCatalogEntry[]);
      }
    }

    return mergeSkillEntries(groups);
  }
}

export function createSkillsRoutes(
  db: AppDb,
  hub: HostHub,
  skillsService: SkillsCatalogService,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const hostId = c.req.query('hostId')?.trim() || null;
    const projectId = c.req.query('projectId')?.trim() || null;
    const refresh = c.req.query('refresh') === '1';

    let items = await skillsService.listSkills(hostId, projectId);
    // Auto-populate on first access if only built-ins are cached and host is online
    const hasDiscovered = items.some((i) => i.source !== 'builtin');
    if (hostId && (refresh || !hasDiscovered) && hub.isHostOnline(hostId)) {
      items = await skillsService.refreshSkills(hostId, { projectId });
    }
    return c.json({ items });
  });

  router.post('/refresh', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      hostId?: string;
      projectId?: string;
      harness?: HarnessKind;
    };
    let targetHostId = body.hostId?.trim();
    if (!targetHostId) {
      const allHosts = await db.select().from(hosts);
      targetHostId = allHosts.find((h) => h.online && !h.revokedAt)?.id ?? allHosts[0]?.id;
    }
    if (!targetHostId) {
      return c.json({ items: BUILTIN_SKILLS });
    }
    const items = await skillsService.refreshSkills(targetHostId, {
      projectId: body.projectId ?? null,
      harness: body.harness,
    });
    return c.json({ items });
  });

  return router;
}
