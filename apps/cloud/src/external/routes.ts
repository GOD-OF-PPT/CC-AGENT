import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  PERMISSION_LEVELS,
  type AttachmentPayload,
  type ExternalCheckLockCommand,
  type ExternalReadCommand,
  type ExternalSessionSummary,
  type HarnessKind,
  type PermissionLevel,
  type WorktreeFilesCommand,
  type WorktreeReadFileCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { externalSessions, hostEvents, hosts, modelCatalogs, projects, tasks } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import { classifySessionError, type SessionService } from '../sessions/service.js';
import {
  parseExternalTranscript,
  redactSecrets,
  sanitizeCachedMessages,
  TRANSCRIPT_PARSER_VERSION,
  type ExternalContextMeta,
  type ExternalPreviewImage,
  type ExternalPreviewMessage,
  type ParsedTranscript,
} from './transcript.js';

export {
  parseExternalTranscript,
  redactSecrets,
  sanitizeCachedMessages,
  TRANSCRIPT_PARSER_VERSION,
  type ExternalContextMeta,
  type ExternalPreviewImage,
  type ExternalPreviewMessage,
  type ParsedTranscript,
};

interface HostFileEntry {
  path: string;
  isDir: boolean;
  size: number;
}

interface HostCliInfo {
  kind?: string;
  harness?: string;
  credentialDir?: string;
}

function isBogusDroidSettingsSidecar(harness: string, externalId: string): boolean {
  return harness === 'droid' && externalId.trim().toLowerCase().endsWith('.settings');
}

function isOrphanCodexIndexSummary(
  harness: string,
  cwd?: string | null,
  filePath?: string | null,
): boolean {
  return harness === 'codex' && (!cwd || !cwd.trim()) && (!filePath || !filePath.trim());
}

function latestMessageTimestamp(messages: ExternalPreviewMessage[]): Date | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const ts = messages[i]?.timestamp;
    if (!ts) continue;
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      return d;
    }
  }
  return null;
}

function applyDroidSettingsMeta(rawJson: string, contextMeta: ExternalContextMeta): void {
  try {
    const parsed = JSON.parse(rawJson) as { model?: unknown; reasoningEffort?: unknown };
    if (
      !contextMeta.detectedModel &&
      typeof parsed.model === 'string' &&
      parsed.model.trim() &&
      !parsed.model.trim().toLowerCase().startsWith('custom:')
    ) {
      contextMeta.detectedModel = parsed.model.trim();
    }
    if (
      !contextMeta.detectedEffort &&
      typeof parsed.reasoningEffort === 'string' &&
      parsed.reasoningEffort.trim()
    ) {
      contextMeta.detectedEffort = parsed.reasoningEffort.trim();
    }
  } catch {
    // ignore malformed settings sidecar
  }
}

const IGNORED_PROJECT_DIRS = new Set([
  '.git',
  '.worktrees',
  'node_modules',
  'dist',
  '.next',
  '$recycle.bin',
  'system volume information',
]);

const GENERIC_TITLE_RE =
  /^(?:(?:Claude|Codex|Droid)\s+Session\s+[A-Za-z0-9_-]+|Antigravity\s+Conversation\s+[A-Za-z0-9_-]+)$/i;

export function isGenericExternalTitle(title: string | null | undefined): boolean {
  if (!title || !title.trim()) return true;
  return GENERIC_TITLE_RE.test(title.trim());
}

export function matchProjectForCwd<T extends { id: string; name: string; repoPath: string }>(
  cwd: string | null | undefined,
  hostProjects: T[],
  isWin: boolean,
): T | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const targetKey = normalizePathKey(cwd, isWin);
  // 1. Exact or most-specific (longest) subdirectory match against repoPath
  let bestDirect: T | undefined;
  let bestLen = -1;
  for (const p of hostProjects) {
    const pk = normalizePathKey(p.repoPath, isWin);
    if (pk && (targetKey === pk || targetKey.startsWith(`${pk}/`))) {
      if (pk.length > bestLen) {
        bestLen = pk.length;
        bestDirect = p;
      }
    }
  }
  if (bestDirect) return bestDirect;

  // 2. Codex / CC-Agent worktree path match (e.g. C:\Users\KSG\.codex\worktrees\6270\tuilan-demo -> tuilan-demo)
  if (targetKey.includes('/.codex/worktrees/') || targetKey.includes('/.worktrees/')) {
    const base = baseNameOfPath(cwd).toLowerCase();
    if (base) {
      const byName = hostProjects.find((p) => p.name.trim().toLowerCase() === base);
      if (byName) return byName;
    }
  }
  return undefined;
}

export function normalizePathKey(rawPath: string, isWin: boolean): string {
  let s = rawPath.trim().replace(/\\/g, '/');
  if (s.length > 1) {
    s = s.replace(/\/+$/, '');
  }
  if (isWin || /^[a-zA-Z]:/.test(s)) {
    s = s.toLowerCase();
  }
  return s;
}

function joinHostPath(base: string, child: string, isWin: boolean): string {
  const cleanChild = child.replace(/^[\\/]+/, '');
  const useBackslash = base.includes('\\') || (isWin && !base.includes('/'));
  const sep = useBackslash ? '\\' : '/';
  const cleanBase = base.replace(/[\\/]+$/, '');
  const normalizedChild = useBackslash ? cleanChild.replace(/\//g, '\\') : cleanChild.replace(/\\/g, '/');
  return `${cleanBase}${sep}${normalizedChild}`;
}

function baseNameOfPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function inferHomeDirFromClis(clisJson: unknown[], isWin: boolean): string | null {
  for (const raw of clisJson) {
    const cli = raw as HostCliInfo;
    if (typeof cli?.credentialDir === 'string' && cli.credentialDir.trim()) {
      const cleaned = cli.credentialDir.trim().replace(/[\\/]+$/, '');
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini)$/i);
      if (m && m[1]) {
        return m[1];
      }
      const sep = isWin && cleaned.includes('\\') ? '\\' : '/';
      const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
      if (idx > 0) return cleaned.slice(0, idx) || sep;
    }
  }
  return null;
}

function resolveCliCredentialDir(
  harness: string,
  clisJson: unknown[],
  isWin: boolean,
): string | null {
  for (const raw of clisJson) {
    const cli = raw as HostCliInfo;
    const cliKind = cli?.kind ?? cli?.harness;
    if (cliKind === harness && typeof cli.credentialDir === 'string' && cli.credentialDir.trim()) {
      return cli.credentialDir.trim();
    }
  }
  const home = inferHomeDirFromClis(clisJson, isWin);
  if (!home) return null;
  const folderMap: Record<string, string> = {
    claude: '.claude',
    codex: '.codex',
    droid: '.factory',
    antigravity: '.gemini',
  };
  const folder = folderMap[harness];
  return folder ? joinHostPath(home, folder, isWin) : null;
}

function isExcludedWorkspacePath(
  candidatePath: string,
  homeDir: string | null,
  cloneRoot: string | null,
  isWin: boolean,
): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed === '.' || trimmed === '/') return true;
  const key = normalizePathKey(trimmed, isWin);
  if (!key || key === '/' || /^[a-z]:$/.test(key)) return true;
  if (homeDir && key === normalizePathKey(homeDir, isWin)) return true;
  if (cloneRoot && key === normalizePathKey(cloneRoot, isWin)) return true;
  if (
    /\/(?:\.claude|\.codex|\.factory|\.gemini|appdata|temp|tmp)(?:\/|$)/i.test(key) ||
    key.endsWith('/.worktrees') ||
    key.includes('/.worktrees/')
  ) {
    return true;
  }
  return false;
}

function encodeClaudeProjectDirCandidates(cwd: string): string[] {
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return [];
  const primary = trimmed.replace(/[:\\/ _ .]/g, '-');
  const slashColonOnly = trimmed.replace(/[:\\/]/g, '-');
  const candidates = new Set<string>([primary, slashColonOnly]);
  if (/^[A-Za-z]:/.test(trimmed)) {
    const lowerDrive = trimmed[0].toLowerCase() + trimmed.slice(1);
    const upperDrive = trimmed[0].toUpperCase() + trimmed.slice(1);
    candidates.add(lowerDrive.replace(/[:\\/ _ .]/g, '-'));
    candidates.add(upperDrive.replace(/[:\\/ _ .]/g, '-'));
    candidates.add(lowerDrive.replace(/[:\\/]/g, '-'));
    candidates.add(upperDrive.replace(/[:\\/]/g, '-'));
  }
  return Array.from(candidates);
}

const takeoverSchema = z.object({
  force: z.boolean().optional(),
  projectId: z.string().min(1).optional(),
  initialPrompt: z.string().max(200_000).optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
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
  private readonly discoveringHosts = new Map<
    string,
    Promise<{ discoveredSessions: number; projectsDiscovered: number }>
  >();
  private readonly takeoverLocks = new Map<string, Promise<void>>();

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
    this.hub.onHostOnline((hostId) => {
      void this.discoverHostWorkspace(hostId).catch(() => {});
    });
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
    let upserted = 0;
    for (const item of items) {
      if (
        isBogusDroidSettingsSidecar(item.harness, item.externalId) ||
        isOrphanCodexIndexSummary(item.harness, item.cwd, item.filePath)
      ) {
        continue;
      }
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
        const cur = existing[0];
        const nextTitle =
          isGenericExternalTitle(item.title) && !isGenericExternalTitle(cur.title)
            ? cur.title
            : item.title;
        const nextCwd = item.cwd?.trim() || cur.cwd || null;
        const nextSummary: Record<string, unknown> = {
          ...(cur.summaryJson ?? {}),
          ...(item.snippet ? { snippet: item.snippet } : {}),
          ...(item.filePath ? { filePath: item.filePath } : {}),
        };
        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            updatedAtExt: validUpdated,
            activeWriting: Boolean(item.activeWriting),
            summaryJson: nextSummary,
            syncedAt: now,
          })
          .where(eq(externalSessions.id, cur.id));
      } else {
        await this.db.insert(externalSessions).values({
          id: `ext_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          hostId,
          harness: item.harness,
          externalId: item.externalId,
          title: item.title,
          cwd: item.cwd?.trim() || null,
          updatedAtExt: validUpdated,
          activeWriting: Boolean(item.activeWriting),
          summaryJson: {
            ...(item.snippet ? { snippet: item.snippet } : {}),
            ...(item.filePath ? { filePath: item.filePath } : {}),
          },
          syncedAt: now,
        });
      }
      upserted++;
    }
    return upserted;
  }

  private async readExternalTranscript(
    ext: typeof externalSessions.$inferSelect,
    hostRow: typeof hosts.$inferSelect,
    dirCache?: Map<string, HostFileEntry[]>,
  ): Promise<{ parsed: ParsedTranscript; relPath?: string; filePath?: string } | null> {
    if (!this.hub.isHostOnline(ext.hostId)) return null;
    const summaryObj = (ext.summaryJson ?? {}) as Record<string, unknown>;
    const knownFilePath =
      typeof summaryObj.filePath === 'string' && summaryObj.filePath.trim()
        ? summaryObj.filePath.trim()
        : undefined;

    // Path 1: Direct Host `external.read` RPC (cc-host v0.2.0+, zero 500-file directory cap!)
    if (this.hub.hasHostCapability(ext.hostId, 'external.read')) {
      try {
        const direct = await this.hub.requestHost<{
          path?: string;
          content?: string;
          size?: number;
          truncated?: boolean;
        }>(
          ext.hostId,
          createWSFrame<ExternalReadCommand>('external.read', {
            harness: ext.harness as HarnessKind,
            externalId: ext.externalId,
            filePath: knownFilePath,
          }),
          8_000,
        );
        if (typeof direct?.content === 'string' && direct.content.length > 0) {
          const parsed = parseExternalTranscript(ext.harness, direct.content);
          const resolvedPath = direct.path || knownFilePath;
          if (
            ext.harness === 'droid' &&
            !parsed.contextMeta.detectedModel &&
            resolvedPath &&
            /\.jsonl$/i.test(resolvedPath)
          ) {
            try {
              const sidecar = await this.hub.requestHost<{ content?: string }>(
                ext.hostId,
                createWSFrame<ExternalReadCommand>('external.read', {
                  harness: 'droid',
                  externalId: ext.externalId,
                  filePath: resolvedPath.replace(/\.jsonl$/i, '.settings.json'),
                }),
                4_000,
              );
              if (typeof sidecar?.content === 'string' && sidecar.content.trim()) {
                applyDroidSettingsMeta(sidecar.content, parsed.contextMeta);
              }
            } catch {
              // Sibling settings sidecar is optional
            }
          }
          return {
            parsed,
            filePath: resolvedPath,
          };
        }
      } catch {
        // Fall through to legacy git.worktree.read_file fallback
      }
    }

    const isWin = hostRow.os.toLowerCase().includes('win');
    const clisJson = Array.isArray(hostRow.clisJson) ? hostRow.clisJson : [];
    const credDir = resolveCliCredentialDir(ext.harness, clisJson, isWin);
    if (!credDir) return null;

    let baseDir = credDir;
    if (ext.harness === 'claude') {
      baseDir = joinHostPath(credDir, 'projects', isWin);
    } else if (ext.harness === 'codex') {
      baseDir = joinHostPath(credDir, 'sessions', isWin);
    } else if (ext.harness === 'droid') {
      baseDir = joinHostPath(credDir, 'sessions', isWin);
    } else if (ext.harness === 'antigravity') {
      baseDir = joinHostPath(credDir, 'antigravity-cli/conversations', isWin);
    }

    const tryRead = async (relPath: string): Promise<{ parsed: ParsedTranscript; relPath: string } | null> => {
      try {
        const res = await this.hub.requestHost<{
          path?: string;
          content?: string;
          size?: number;
          truncated?: boolean;
        }>(
          ext.hostId,
          createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
            worktreePath: baseDir,
            relPath,
          }),
          6_000,
        );
        if (typeof res?.content === 'string' && res.content.length > 0) {
          const parsed = parseExternalTranscript(ext.harness, res.content);
          if (
            ext.harness === 'droid' &&
            !parsed.contextMeta.detectedModel &&
            /\.jsonl$/i.test(relPath)
          ) {
            try {
              const sidecar = await this.hub.requestHost<{ content?: string }>(
                ext.hostId,
                createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
                  worktreePath: baseDir,
                  relPath: relPath.replace(/\.jsonl$/i, '.settings.json'),
                }),
                4_000,
              );
              if (typeof sidecar?.content === 'string' && sidecar.content.trim()) {
                applyDroidSettingsMeta(sidecar.content, parsed.contextMeta);
              }
            } catch {
              // Sibling settings sidecar is optional
            }
          }
          return {
            parsed,
            relPath,
          };
        }
      } catch {
        // Not at this candidate path
      }
      return null;
    };

    const cachedRelPath =
      typeof (ext.summaryJson as Record<string, unknown>)?.transcriptRelPath === 'string'
        ? String((ext.summaryJson as Record<string, unknown>).transcriptRelPath)
        : null;
    if (cachedRelPath) {
      const hit = await tryRead(cachedRelPath);
      if (hit) return hit;
    }

    // Fast direct-path guess for Claude Code based on ext.cwd
    if (ext.harness === 'claude' && ext.cwd) {
      for (const encodedDir of encodeClaudeProjectDirCandidates(ext.cwd)) {
        const hit = await tryRead(`${encodedDir}/${ext.externalId}.jsonl`);
        if (hit) return hit;
      }
    }

    // Fast date-subfolder lookup for Codex rollout files
    const listCached = async (subPath?: string): Promise<HostFileEntry[]> => {
      const cacheKey = `${baseDir}::${subPath ?? ''}`;
      if (dirCache?.has(cacheKey)) {
        return dirCache.get(cacheKey)!;
      }
      try {
        const entries = await this.hub.requestHost<HostFileEntry[]>(
          ext.hostId,
          createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
            worktreePath: baseDir,
            subPath,
          }),
          8_000,
        );
        const arr = Array.isArray(entries) ? entries : [];
        dirCache?.set(cacheKey, arr);
        return arr;
      } catch {
        dirCache?.set(cacheKey, []);
        return [];
      }
    };

    if (ext.harness === 'codex') {
      const updDate = ext.updatedAtExt instanceof Date ? ext.updatedAtExt : new Date(ext.updatedAtExt);
      if (!Number.isNaN(updDate.getTime())) {
        const dayOffsets = [0, -1, 1];
        for (const offset of dayOffsets) {
          const d = new Date(updDate.getTime() + offset * 86_400_000);
          const yyyy = String(d.getUTCFullYear());
          const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
          const dd = String(d.getUTCDate()).padStart(2, '0');
          const sub = `${yyyy}/${mm}/${dd}`;
          const dayFiles = await listCached(sub);
          const match = dayFiles.find(
            (f) => !f.isDir && f.path.includes(ext.externalId) && f.path.endsWith('.jsonl'),
          );
          if (match) {
            const hit = await tryRead(match.path);
            if (hit) return hit;
          }
        }
      }
    }

    // General directory listing fallback
    const allFiles = await listCached(undefined);
    const matched = allFiles.find((f) => {
      if (f.isDir) return false;
      const p = f.path;
      if (ext.harness === 'claude') {
        return p === `${ext.externalId}.jsonl` || p.endsWith(`/${ext.externalId}.jsonl`);
      }
      if (ext.harness === 'codex') {
        return p.includes(ext.externalId) && p.endsWith('.jsonl');
      }
      if (ext.harness === 'droid') {
        return (
          p === `${ext.externalId}.jsonl` ||
          p.endsWith(`/${ext.externalId}.jsonl`) ||
          p === `${ext.externalId}.json` ||
          p.endsWith(`/${ext.externalId}.json`)
        );
      }
      return p.includes(ext.externalId);
    });

    if (matched) {
      return tryRead(matched.path);
    }

    return null;
  }

  /**
   * Automatically scans a connected host for:
   * 1. Local external CLI sessions (Claude / Codex / Droid / Antigravity)
   * 2. Local project workspaces under host.cloneRoot AND external session cwds
   * 3. Real titles + preview snippets for recent external sessions
   */
  async discoverHostWorkspace(
    hostId: string,
  ): Promise<{ discoveredSessions: number; projectsDiscovered: number }> {
    const inFlight = this.discoveringHosts.get(hostId);
    if (inFlight) {
      return inFlight;
    }
    if (!this.hub.isHostOnline(hostId)) {
      return { discoveredSessions: 0, projectsDiscovered: 0 };
    }
    const work = this.runDiscoverHostWorkspace(hostId).finally(() => {
      this.discoveringHosts.delete(hostId);
    });
    this.discoveringHosts.set(hostId, work);
    return work;
  }

  private async runDiscoverHostWorkspace(
    hostId: string,
  ): Promise<{ discoveredSessions: number; projectsDiscovered: number }> {
    try {
      const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
      if (!hostRow || hostRow.revokedAt) {
        return { discoveredSessions: 0, projectsDiscovered: 0 };
      }

      const isWin = hostRow.os.toLowerCase().includes('win');
      const clisJson = Array.isArray(hostRow.clisJson) ? hostRow.clisJson : [];
      const homeDir = inferHomeDirFromClis(clisJson, isWin);
      const cloneRoot = hostRow.cloneRoot?.trim() || null;

      // 1. Scan external CLI sessions
      let discoveredSessions = 0;
      let scanSucceeded = false;
      let scannedItems: ExternalSessionSummary[] = [];
      if (this.hub.isHostOnline(hostId)) {
        try {
          const res = await this.hub.requestHost<{ items?: ExternalSessionSummary[] }>(
            hostId,
            createWSFrame('external.scan', {}),
            10_000,
          );
          scannedItems = Array.isArray(res?.items) ? res.items : [];
          scanSucceeded = true;
          discoveredSessions = await this.upsertItems(hostId, scannedItems);
        } catch {
          // Host may not respond or timed out
        }
      }

      // Clean up legacy bogus Droid *.settings sidecars, orphan Codex session_index ghosts
      // (cwd=null & filePath=null), and deleted/archived local sessions within the scan window.
      const existingHostRows = await this.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.hostId, hostId))
        .orderBy(desc(externalSessions.updatedAtExt));

      const hostTasks = await this.db
        .select({
          harness: tasks.harness,
          originExternalId: tasks.originExternalId,
          sourceRefJson: tasks.sourceRefJson,
        })
        .from(tasks)
        .where(eq(tasks.hostId, hostId));
      const takenOverExtKeys = new Set<string>();
      for (const t of hostTasks) {
        const extId =
          t.originExternalId ||
          (typeof (t.sourceRefJson as Record<string, unknown> | undefined)?.externalId === 'string'
            ? String((t.sourceRefJson as Record<string, unknown>).externalId)
            : null);
        if (extId) takenOverExtKeys.add(`${t.harness}::${extId}`);
      }

      const validScannedItems = scannedItems.filter(
        (it) =>
          !isBogusDroidSettingsSidecar(it.harness, it.externalId) &&
          !isOrphanCodexIndexSummary(it.harness, it.cwd, it.filePath),
      );
      const scannedKeySet = new Set(validScannedItems.map((it) => `${it.harness}::${it.externalId}`));
      let minScannedMs = Infinity;
      for (const it of validScannedItems) {
        const ms = Date.parse(it.updatedAt);
        if (Number.isFinite(ms) && ms < minScannedMs) {
          minScannedMs = ms;
        }
      }
      if (!Number.isFinite(minScannedMs)) minScannedMs = 0;

      const keptHostRows: typeof existingHostRows = [];
      for (const row of existingHostRows) {
        const rowSummary = (row.summaryJson ?? {}) as Record<string, unknown>;
        const filePathStr = typeof rowSummary.filePath === 'string' ? rowSummary.filePath : '';
        const isTakenOver =
          Boolean(typeof rowSummary.takenOverTaskId === 'string' && rowSummary.takenOverTaskId.trim()) ||
          takenOverExtKeys.has(`${row.harness}::${row.externalId}`);

        if (isBogusDroidSettingsSidecar(row.harness, row.externalId)) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          continue;
        }
        if (!isTakenOver && isOrphanCodexIndexSummary(row.harness, row.cwd, filePathStr)) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          continue;
        }
        const rowUpdatedMs =
          row.updatedAtExt instanceof Date ? row.updatedAtExt.getTime() : Date.parse(String(row.updatedAtExt)) || 0;
        if (
          !isTakenOver &&
          scanSucceeded &&
          scannedItems.length > 0 &&
          !scannedKeySet.has(`${row.harness}::${row.externalId}`) &&
          (scannedItems.length < 200 || (minScannedMs > 0 && rowUpdatedMs > minScannedMs))
        ) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          continue;
        }
        keptHostRows.push(row);
      }

      // 2. Enrich generic titles, missing cwds, and stale parserVersion transcripts (up to 40 recent sessions)
      const hostExternalRows = keptHostRows;

      const dirCache = new Map<string, HostFileEntry[]>();
      const enrichTargets = hostExternalRows.slice(0, 40);
      for (const ext of enrichTargets) {
        if (!this.hub.isHostOnline(hostId)) break;
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const needsTitle = isGenericExternalTitle(ext.title);
        const needsCwd = !ext.cwd;
        const isStaleParser = Number(summary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION;
        const needsPreview =
          isStaleParser || !Array.isArray(summary.lastMessages) || summary.lastMessages.length === 0;
        if (!needsTitle && !needsCwd && !needsPreview) continue;

        const readRes = await this.readExternalTranscript(ext, hostRow, dirCache);
        if (!readRes) {
          if (isStaleParser && Array.isArray(summary.lastMessages) && summary.lastMessages.length > 0) {
            const cleaned = sanitizeCachedMessages(summary.lastMessages as ExternalPreviewMessage[]);
            await this.db
              .update(externalSessions)
              .set({
                summaryJson: {
                  ...summary,
                  parserVersion: TRANSCRIPT_PARSER_VERSION,
                  contextMeta: {
                    ...((summary.contextMeta as Record<string, unknown>) ?? {}),
                    ...cleaned.contextMeta,
                  },
                  lastMessages: cleaned.messages,
                },
              })
              .where(eq(externalSessions.id, ext.id));
          }
          continue;
        }
        const { parsed, relPath, filePath } = readRes;

        const nextTitle =
          needsTitle && parsed.inferredTitle ? parsed.inferredTitle : ext.title;
        const nextCwd = needsCwd && parsed.inferredCwd ? parsed.inferredCwd : ext.cwd;
        const cachedMessages = parsed.messages.slice(-30).map((m) => ({
          role: m.role,
          text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
          timestamp: m.timestamp,
          ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
          ...(m.toolMeta ? { toolMeta: m.toolMeta } : {}),
        }));
        const firstUser = parsed.messages.find((m) => m.role === 'user');
        const nextSnippet = firstUser
          ? firstUser.text.replace(/\s+/g, ' ').slice(0, 140)
          : typeof summary.snippet === 'string' && summary.snippet
            ? summary.snippet
            : undefined;

        const lastMsgDate = latestMessageTimestamp(parsed.messages);
        const curUpdatedMs =
          ext.updatedAtExt instanceof Date ? ext.updatedAtExt.getTime() : Date.parse(String(ext.updatedAtExt)) || 0;
        const nextUpdatedAtExt =
          lastMsgDate && lastMsgDate.getTime() > curUpdatedMs ? lastMsgDate : ext.updatedAtExt;

        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            updatedAtExt: nextUpdatedAtExt,
            summaryJson: {
              ...summary,
              parserVersion: TRANSCRIPT_PARSER_VERSION,
              contextMeta: parsed.contextMeta,
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              ...(filePath ? { filePath } : {}),
              lastMessages: cachedMessages,
            },
          })
          .where(eq(externalSessions.id, ext.id));
        ext.title = nextTitle;
        ext.cwd = nextCwd;
        ext.updatedAtExt = nextUpdatedAtExt;
      }

      // 3. Collect local project candidates from cloneRoot and external session cwds
      const candidateMap = new Map<string, { name: string; repoPath: string }>();
      const addCandidate = (repoPath: string, preferredName?: string) => {
        if (isExcludedWorkspacePath(repoPath, homeDir, cloneRoot, isWin)) return;
        const key = normalizePathKey(repoPath, isWin);
        if (candidateMap.has(key)) return;
        const name = (preferredName || baseNameOfPath(repoPath)).trim();
        if (!name || name.startsWith('.') || IGNORED_PROJECT_DIRS.has(name.toLowerCase())) return;
        candidateMap.set(key, { name: name.slice(0, 120), repoPath: repoPath.trim() });
      };

      if (cloneRoot && this.hub.isHostOnline(hostId)) {
        try {
          const entries = await this.hub.requestHost<HostFileEntry[]>(
            hostId,
            createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
              worktreePath: cloneRoot,
            }),
            8_000,
          );
          if (Array.isArray(entries)) {
            const topDirs = new Set<string>();
            for (const entry of entries) {
              if (!entry?.path) continue;
              const normalized = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
              const slashIdx = normalized.indexOf('/');
              if (slashIdx > 0) {
                topDirs.add(normalized.slice(0, slashIdx));
              } else if (entry.isDir) {
                topDirs.add(normalized);
              }
            }
            for (const dirName of topDirs) {
              if (!dirName || dirName.startsWith('.') || IGNORED_PROJECT_DIRS.has(dirName.toLowerCase())) {
                continue;
              }
              addCandidate(joinHostPath(cloneRoot, dirName, isWin), dirName);
            }
          }
        } catch {
          // cloneRoot may not exist yet on this host
        }
      }

      for (const ext of hostExternalRows) {
        if (ext.cwd && ext.cwd.trim()) {
          addCandidate(ext.cwd.trim());
        }
      }

      // 4. Deduplicate against existing projects for this host and insert newly discovered ones
      const existingProjects = await this.db
        .select()
        .from(projects)
        .where(eq(projects.hostId, hostId));
      const existingKeys = new Set(existingProjects.map((p) => normalizePathKey(p.repoPath, isWin)));

      let projectsDiscovered = 0;
      for (const [key, cand] of candidateMap.entries()) {
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        const projId = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await this.db.insert(projects).values({
          id: projId,
          hostId,
          name: cand.name,
          repoPath: cand.repoPath,
          defaultBranch: 'main',
          safeCommandsJson: [],
        });
        projectsDiscovered++;
      }

      if (discoveredSessions > 0 || projectsDiscovered > 0) {
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            hostId,
            source: 'workspace_discovered',
            discoveredSessions,
            projectsDiscovered,
          }),
        );
      }

      return { discoveredSessions, projectsDiscovered };
    } catch {
      return { discoveredSessions: 0, projectsDiscovered: 0 };
    }
  }

  async syncAllOnlineHosts(targetHostId?: string): Promise<{
    syncedHosts: number;
    totalDiscovered: number;
    projectsDiscovered: number;
  }> {
    const allHosts = targetHostId
      ? await this.db.select().from(hosts).where(eq(hosts.id, targetHostId))
      : await this.db.select().from(hosts);
    let syncedHosts = 0;
    let totalDiscovered = 0;
    let projectsDiscovered = 0;
    for (const h of allHosts) {
      if (h.revokedAt || !this.hub.isHostOnline(h.id)) continue;
      try {
        const res = await this.discoverHostWorkspace(h.id);
        totalDiscovered += res.discoveredSessions;
        projectsDiscovered += res.projectsDiscovered;
        syncedHosts++;
      } catch {
        // ignore offline/timed-out host
      }
    }
    return { syncedHosts, totalDiscovered, projectsDiscovered };
  }

  async getSessionPreview(externalSessionId: string): Promise<{
    item: {
      id: string;
      hostId: string;
      harness: string;
      externalId: string;
      title: string;
      cwd: string | null;
      updatedAt: string;
      activeWriting: boolean;
      takenOverTaskId: string | null;
      snippet: string | null;
      syncedAt: string;
    };
    projectId: string | null;
    online: boolean;
    messages: ExternalPreviewMessage[];
    contextMeta: ExternalContextMeta;
  } | null> {
    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, externalSessionId))
      .limit(1);
    if (!ext) return null;

    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const online = this.hub.isHostOnline(ext.hostId);
    const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
    const isStaleParser = Number(summary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION;

    let messages: ExternalPreviewMessage[] = Array.isArray(summary.lastMessages)
      ? (summary.lastMessages as ExternalPreviewMessage[])
      : [];
    let contextMeta: ExternalContextMeta =
      summary.contextMeta && typeof summary.contextMeta === 'object'
        ? (summary.contextMeta as ExternalContextMeta)
        : {};
    let currentTitle = ext.title;
    let currentCwd = ext.cwd;
    let currentUpdatedAtExt = ext.updatedAtExt;

    let refreshedFromHost = false;
    if (online && hostRow) {
      const readRes = await this.readExternalTranscript(ext, hostRow);
      if (readRes) {
        refreshedFromHost = true;
        const { parsed, relPath, filePath } = readRes;
        messages = parsed.messages;
        contextMeta = parsed.contextMeta;
        const nextTitle =
          isGenericExternalTitle(currentTitle) && parsed.inferredTitle
            ? parsed.inferredTitle
            : currentTitle;
        const nextCwd = !currentCwd && parsed.inferredCwd ? parsed.inferredCwd : currentCwd;
        const lastMsgDate = latestMessageTimestamp(messages);
        const curUpdMs =
          currentUpdatedAtExt instanceof Date
            ? currentUpdatedAtExt.getTime()
            : Date.parse(String(currentUpdatedAtExt)) || 0;
        const nextUpdatedAtExt =
          lastMsgDate && lastMsgDate.getTime() > curUpdMs ? lastMsgDate : currentUpdatedAtExt;
        const cachedMessages = messages.slice(-30).map((m) => ({
          role: m.role,
          text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
          timestamp: m.timestamp,
          ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
          ...(m.toolMeta ? { toolMeta: m.toolMeta } : {}),
        }));
        const firstUser = messages.find((m) => m.role === 'user');
        const nextSnippet = firstUser
          ? firstUser.text.replace(/\s+/g, ' ').slice(0, 140)
          : typeof summary.snippet === 'string' && summary.snippet
            ? summary.snippet
            : undefined;

        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            updatedAtExt: nextUpdatedAtExt,
            summaryJson: {
              ...summary,
              parserVersion: TRANSCRIPT_PARSER_VERSION,
              contextMeta,
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              ...(filePath ? { filePath } : {}),
              lastMessages: cachedMessages,
            },
          })
          .where(eq(externalSessions.id, ext.id));
        currentTitle = nextTitle;
        currentCwd = nextCwd;
        currentUpdatedAtExt = nextUpdatedAtExt;
      }
    }

    if (!refreshedFromHost && (isStaleParser || messages.some((m) => m.role === 'system'))) {
      const cleaned = sanitizeCachedMessages(messages);
      messages = cleaned.messages;
      contextMeta = { ...contextMeta, ...cleaned.contextMeta };
    }

    let projectId: string | null = null;
    if (currentCwd) {
      const hostProjects = await this.db
        .select()
        .from(projects)
        .where(eq(projects.hostId, ext.hostId));
      const matched = matchProjectForCwd(currentCwd, hostProjects, isWin);
      if (matched) projectId = matched.id;
    }

    return {
      item: {
        id: ext.id,
        hostId: ext.hostId,
        harness: ext.harness,
        externalId: ext.externalId,
        title: currentTitle,
        cwd: currentCwd,
        updatedAt:
          currentUpdatedAtExt instanceof Date
            ? currentUpdatedAtExt.toISOString()
            : String(currentUpdatedAtExt),
        activeWriting: ext.activeWriting,
        takenOverTaskId:
          typeof summary.takenOverTaskId === 'string' ? String(summary.takenOverTaskId) : null,
        snippet: typeof summary.snippet === 'string' ? String(summary.snippet) : null,
        syncedAt: ext.syncedAt instanceof Date ? ext.syncedAt.toISOString() : String(ext.syncedAt),
      },
      projectId,
      online,
      messages,
      contextMeta,
    };
  }

  private async resolveCandidateRoots(ext: typeof externalSessions.$inferSelect): Promise<string[]> {
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const hostProjects = await this.db
      .select()
      .from(projects)
      .where(eq(projects.hostId, ext.hostId));
    const matchedProject = matchProjectForCwd(ext.cwd, hostProjects, isWin);

    const roots: string[] = [];
    const seen = new Set<string>();
    const pushRoot = (candidate: string | null | undefined) => {
      if (!candidate || !candidate.trim()) return;
      const key = normalizePathKey(candidate, isWin);
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(candidate.trim());
    };
    pushRoot(ext.cwd);
    pushRoot(matchedProject?.repoPath);
    pushRoot(hostRow?.cloneRoot);
    return roots;
  }

  async listSessionFiles(
    externalSessionId: string,
    subPath?: string,
  ): Promise<{ sessionId: string; rootPath: string; subPath: string; items: HostFileEntry[] } | null> {
    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, externalSessionId))
      .limit(1);
    if (!ext) return null;
    if (!this.hub.isHostOnline(ext.hostId)) {
      throw Object.assign(new Error('宿主机当前离线，无法读取实时目录'), { status: 409 });
    }

    const roots = await this.resolveCandidateRoots(ext);
    if (roots.length === 0) {
      return { sessionId: ext.id, rootPath: '', subPath: subPath ?? '', items: [] };
    }

    let lastErr: Error | null = null;
    for (const rootPath of roots) {
      try {
        const files = await this.hub.requestHost<HostFileEntry[]>(
          ext.hostId,
          createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
            worktreePath: rootPath,
            subPath: subPath || undefined,
          }),
          15_000,
        );
        return {
          sessionId: ext.id,
          rootPath,
          subPath: subPath ?? '',
          items: Array.isArray(files) ? files : [],
        };
      } catch (err) {
        lastErr = err as Error;
      }
    }
    throw lastErr ?? new Error('无法读取该会话目录');
  }

  async readSessionFile(
    externalSessionId: string,
    relPath: string,
  ): Promise<{
    sessionId: string;
    rootPath: string;
    path: string;
    content: string;
    size: number;
    truncated: boolean;
    isBase64?: boolean;
    mimeType?: string;
  } | null> {
    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, externalSessionId))
      .limit(1);
    if (!ext) return null;
    if (!this.hub.isHostOnline(ext.hostId)) {
      throw Object.assign(new Error('宿主机当前离线，无法预览文件内容'), { status: 409 });
    }

    const roots = await this.resolveCandidateRoots(ext);
    let lastErr: Error | null = null;
    for (const rootPath of roots) {
      try {
        const res = await this.hub.requestHost<{
          path: string;
          content: string;
          size: number;
          truncated: boolean;
          isBase64?: boolean;
          mimeType?: string;
        }>(
          ext.hostId,
          createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
            worktreePath: rootPath,
            relPath,
          }),
          15_000,
        );
        return {
          sessionId: ext.id,
          rootPath,
          ...res,
        };
      } catch (err) {
        lastErr = err as Error;
      }
    }
    throw lastErr ?? new Error('无法读取该文件内容');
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
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      attachments?: AttachmentPayload[];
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

    // Serialize concurrent takeover requests for the same (hostId, harness, externalId)
    const lockKey = `${ext.hostId}::${ext.harness}::${ext.externalId}`;
    const prevLock = this.takeoverLocks.get(lockKey) ?? Promise.resolve();
    let releaseLock!: () => void;
    const currentLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const queuedLock = prevLock.then(() => currentLock);
    this.takeoverLocks.set(lockKey, queuedLock);

    await prevLock;
    try {
      return await this.executeTakeover(ext, opts);
    } finally {
      releaseLock();
      if (this.takeoverLocks.get(lockKey) === queuedLock) {
        this.takeoverLocks.delete(lockKey);
      }
    }
  }

  private async executeTakeover(
    initialExt: typeof externalSessions.$inferSelect,
    opts: {
      force?: boolean;
      projectId?: string;
      initialPrompt?: string;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      attachments?: AttachmentPayload[];
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ taskId: string; sessionId: string; harness: HarnessKind; externalThreadId: string }> {
    if (!this.sessionService) {
      throw new Error('Session service is not attached');
    }
    const [freshExt] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, initialExt.id))
      .limit(1);
    const ext = freshExt ?? initialExt;
    const harness = ext.harness as HarnessKind;

    // Idempotent reuse: check for an existing non-archived task (by originExternalId OR legacy sourceRefJson.externalId)
    // BEFORE running external.check_lock so concurrent/follow-up calls never duplicate or trip self-lock.
    const candidateTasks = await this.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.hostId, ext.hostId), eq(tasks.harness, harness)))
      .orderBy(desc(tasks.updatedAt));
    const existingTask = candidateTasks.find((t) => {
      if (t.archivedAt) return false;
      if (t.originExternalId === ext.externalId) return true;
      const ref = (t.sourceRefJson ?? {}) as Record<string, unknown>;
      return typeof ref.externalId === 'string' && ref.externalId.trim() === ext.externalId;
    });
    if (existingTask) {
      const updates: Record<string, unknown> = {};
      if (existingTask.lifecycleState === 'settled') {
        updates.lifecycleState = 'active';
      }
      if (!existingTask.originExternalId || existingTask.originKind !== 'external_resumed') {
        updates.originKind = 'external_resumed';
        updates.originExternalId = ext.externalId;
      }
      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date();
        await this.db.update(tasks).set(updates).where(eq(tasks.id, existingTask.id));
      }
      const followUp = opts.initialPrompt?.trim();
      let sessionId = '';
      if (followUp) {
        const sent = await this.sessionService.sendMessage(
          existingTask,
          followUp,
          opts.attachments,
          opts.actor,
          opts.ip,
          opts.userAgent,
        );
        sessionId = sent.sessionId;
      } else {
        const latest = await this.sessionService.getLatestSession(existingTask.id);
        sessionId = latest?.id ?? '';
      }
      return {
        taskId: existingTask.id,
        sessionId,
        harness,
        externalThreadId: ext.externalId,
      };
    }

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
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const targetCwd = ext.cwd?.trim() || hostRow?.cloneRoot?.trim() || '.';

    let project = opts.projectId
      ? (await this.db.select().from(projects).where(eq(projects.id, opts.projectId)).limit(1))[0]
      : undefined;

    if (!project) {
      const hostProjects = await this.db.select().from(projects).where(eq(projects.hostId, ext.hostId));
      project = matchProjectForCwd(targetCwd, hostProjects, isWin);
    }

    if (!project) {
      const projId = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const baseName = baseNameOfPath(targetCwd) || path.basename(targetCwd.replace(/[\\/]+$/, '')) || 'external-workspace';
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

    // Preserve prior clean conversation history snapshot & detected model on the resumed task
    const extSummary = (ext.summaryJson ?? {}) as Record<string, unknown>;
    const summaryMeta =
      extSummary.contextMeta && typeof extSummary.contextMeta === 'object'
        ? (extSummary.contextMeta as ExternalContextMeta)
        : {};
    let detectedModel = summaryMeta.detectedModel?.trim() || '';
    let detectedEffort = summaryMeta.detectedEffort?.trim() || '';
    let importedMessages: ExternalPreviewMessage[] = Array.isArray(extSummary.lastMessages)
      ? sanitizeCachedMessages(extSummary.lastMessages as ExternalPreviewMessage[]).messages
      : [];
    if (
      (importedMessages.length === 0 ||
        Number(extSummary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION ||
        (harness === 'droid' && !detectedModel)) &&
      hostRow
    ) {
      const readRes = await this.readExternalTranscript(ext, hostRow).catch(() => null);
      if (readRes?.parsed.messages.length) {
        importedMessages = readRes.parsed.messages.slice(-30);
      }
      if (!detectedModel && readRes?.parsed.contextMeta.detectedModel) {
        detectedModel = readRes.parsed.contextMeta.detectedModel.trim();
      }
      if (!detectedEffort && readRes?.parsed.contextMeta.detectedEffort) {
        detectedEffort = readRes.parsed.contextMeta.detectedEffort.trim();
      }
    }

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-4-6', effort: 'high' },
      antigravity: { model: 'gemini4-carbon', effort: 'high' },
      pty: { model: '', effort: '' },
    };
    const defaults = defaultModels[harness] ?? defaultModels.codex;
    let resolvedDetectedModel = detectedModel;
    let catalogDefaultModel = '';
    let catalogDefaultEffort = '';
    if (!opts.model?.trim()) {
      const [catRow] = await this.db
        .select()
        .from(modelCatalogs)
        .where(and(eq(modelCatalogs.hostId, ext.hostId), eq(modelCatalogs.harness, harness)))
        .limit(1);
      const rawCat = Array.isArray(catRow?.modelsJson) ? catRow.modelsJson : [];
      for (const item of rawCat) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        if (obj.__catalogMeta && typeof obj.__catalogMeta === 'object') {
          const meta = obj.__catalogMeta as Record<string, unknown>;
          if (typeof meta.defaultModel === 'string' && meta.defaultModel.trim()) {
            catalogDefaultModel = meta.defaultModel.trim();
          }
          if (typeof meta.defaultEffort === 'string' && meta.defaultEffort.trim()) {
            catalogDefaultEffort = meta.defaultEffort.trim();
          }
        }
      }
      const entries = rawCat.filter(
        (m): m is { id: string; isDefault?: boolean } =>
          Boolean(
            m &&
              typeof m === 'object' &&
              typeof (m as { id?: unknown }).id === 'string' &&
              String((m as { id: string }).id).trim(),
          ),
      );
      const knownIds = entries
        .map((m) => m.id.trim())
        .filter((id) => id && id.toLowerCase() !== 'auto');
      if (!catalogDefaultModel || catalogDefaultModel.toLowerCase() === 'auto') {
        const defEntry = entries.find((m) => m.isDefault && m.id.trim().toLowerCase() !== 'auto');
        catalogDefaultModel = defEntry?.id.trim() || knownIds[0] || '';
      }
      if (
        resolvedDetectedModel &&
        knownIds.length > 0 &&
        !knownIds.some((id) => id.toLowerCase() === resolvedDetectedModel.toLowerCase())
      ) {
        const detLow = resolvedDetectedModel.toLowerCase();
        resolvedDetectedModel =
          (detLow.includes('opus') && knownIds.find((id) => id.toLowerCase().startsWith('claude-opus-'))) ||
          (detLow.includes('sonnet') && knownIds.find((id) => id.toLowerCase().startsWith('claude-sonnet-'))) ||
          (detLow.includes('fable') && knownIds.find((id) => id.toLowerCase().startsWith('claude-fable-'))) ||
          (detLow.includes('gpt') && knownIds.find((id) => id.toLowerCase().startsWith('gpt-'))) ||
          catalogDefaultModel ||
          knownIds[0];
      }
    }
    let chosenModel = opts.model?.trim() || resolvedDetectedModel || catalogDefaultModel || defaults.model;
    if (harness === 'droid' && chosenModel.toLowerCase() === 'auto') {
      chosenModel = catalogDefaultModel || defaults.model;
    }
    const chosenEffort = opts.effort?.trim() || detectedEffort || catalogDefaultEffort || defaults.effort;
    const chosenPermission: PermissionLevel = opts.permissionLevel ?? 'auto_in_worktree';

    const taskId = `t-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const prompt =
      opts.initialPrompt?.trim() ||
      `继续本机历史会话 (${harness}:${ext.externalId})。请简述当前进度并准备继续执行。`;

    await this.db.insert(tasks).values({
      id: taskId,
      projectId: project.id,
      hostId: ext.hostId,
      title: ext.title,
      description: prompt,
      status: 'running',
      mode: 'main_dir',
      branchName: project.defaultBranch || 'main',
      worktreePath: targetCwd,
      baseBranch: project.defaultBranch || 'main',
      harness,
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: chosenPermission,
      source: 'external_takeover',
      originKind: 'external_resumed',
      originExternalId: ext.externalId,
      lifecycleState: 'active',
      lastVisitedAt: new Date(),
      sourceRefJson: {
        externalSessionId: ext.id,
        externalId: ext.externalId,
        forced: Boolean(opts.force),
        importedMessages: importedMessages.slice(-30),
      },
    });

    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);

    let sessionRow: Awaited<ReturnType<SessionService['startSessionForTask']>>;
    try {
      sessionRow = await this.sessionService.startSessionForTask(taskRow, project, {
        harness,
        model: chosenModel,
        effort: chosenEffort,
        permissionLevel: chosenPermission,
        resumeThreadId: ext.externalId,
        initialPrompt: prompt,
        attachments: opts.attachments,
      });
    } catch (err) {
      // Atomic rollback: never leave an orphaned running/failed task behind when initial takeover fails
      await this.db.delete(hostEvents).where(eq(hostEvents.taskId, taskId)).catch(() => {});
      await this.db.delete(tasks).where(eq(tasks.id, taskId)).catch(() => {});
      throw err;
    }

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
      if (isBogusDroidSettingsSidecar(r.harness, r.externalId)) return false;
      const summary = (r.summaryJson ?? {}) as Record<string, unknown>;
      const filePath = typeof summary.filePath === 'string' ? summary.filePath : '';
      if (isOrphanCodexIndexSummary(r.harness, r.cwd, filePath)) return false;
      if (hostId && r.hostId !== hostId) return false;
      if (harness && r.harness !== harness) return false;
      if (q) {
        const hay = `${r.title} ${r.cwd ?? ''} ${r.externalId}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return c.json({
      items: filtered.map((r) => {
        const summary = (r.summaryJson ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          hostId: r.hostId,
          harness: r.harness,
          externalId: r.externalId,
          title: r.title,
          cwd: r.cwd,
          updatedAt: r.updatedAtExt instanceof Date ? r.updatedAtExt.toISOString() : String(r.updatedAtExt),
          activeWriting: r.activeWriting,
          takenOverTaskId:
            typeof summary.takenOverTaskId === 'string' ? String(summary.takenOverTaskId) : null,
          snippet: typeof summary.snippet === 'string' ? String(summary.snippet) : null,
          syncedAt: r.syncedAt instanceof Date ? r.syncedAt.toISOString() : String(r.syncedAt),
        };
      }),
    });
  });

  router.post('/sync', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { hostId?: string };
    const res = await extService.syncAllOnlineHosts(body.hostId?.trim() || undefined);
    return c.json({ ok: true, ...res });
  });

  router.get('/:id/preview', async (c) => {
    const id = c.req.param('id');
    const preview = await extService.getSessionPreview(id);
    if (!preview) {
      return c.json({ error: 'External session not found' }, 404);
    }
    return c.json(preview);
  });

  router.get('/:id/files', async (c) => {
    const id = c.req.param('id');
    const subPath = c.req.query('subPath')?.trim() || undefined;
    try {
      const res = await extService.listSessionFiles(id, subPath);
      if (!res) {
        return c.json({ error: 'External session not found' }, 404);
      }
      return c.json(res);
    } catch (err) {
      const status = (err as { status?: number }).status === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.get('/:id/file-content', async (c) => {
    const id = c.req.param('id');
    const filePath = c.req.query('path')?.trim();
    if (!filePath) {
      return c.json({ error: 'Missing path query parameter' }, 400);
    }
    try {
      const res = await extService.readSessionFile(id, filePath);
      if (!res) {
        return c.json({ error: 'External session not found' }, 404);
      }
      return c.json(res);
    } catch (err) {
      const status = (err as { status?: number }).status === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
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
      const classified = classifySessionError(err);
      const status = classified.status === 502 ? 400 : classified.status;
      return c.json({ error: classified.message }, status);
    }
  });

  return router;
}
