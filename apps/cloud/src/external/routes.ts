import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  PERMISSION_LEVELS,
  type AttachmentPayload,
  type ExternalCheckLockCommand,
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
import { externalSessions, hosts, projects, tasks } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { SessionService } from '../sessions/service.js';

export interface ExternalPreviewImage {
  mimeType: string;
  dataUrl: string;
}

export interface ExternalPreviewMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  timestamp?: string;
  images?: ExternalPreviewImage[];
}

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

interface ParsedTranscript {
  messages: ExternalPreviewMessage[];
  inferredTitle?: string;
  inferredCwd?: string;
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

export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bAIza[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[A-Za-z0-9._+/=-]{16,}["']?/gi,
      '$1=[REDACTED]',
    );
}

export function matchProjectForCwd<T extends { id: string; name: string; repoPath: string }>(
  cwd: string | null | undefined,
  hostProjects: T[],
  isWin: boolean,
): T | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const targetKey = normalizePathKey(cwd, isWin);
  // 1. Exact or subdirectory match against repoPath
  const direct = hostProjects.find((p) => {
    const pk = normalizePathKey(p.repoPath, isWin);
    return targetKey === pk || targetKey.startsWith(`${pk}/`);
  });
  if (direct) return direct;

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

function stripWrapperTags(raw: string): string {
  return raw
    .replace(
      /<(?:ide_opened_file|ide_selection|system-reminder|local-command-caveat|command-name|command-message|command-args|environment_context|instructions|user_instructions)[^>]*>[\s\S]*?<\/(?:ide_opened_file|ide_selection|system-reminder|local-command-caveat|command-name|command-message|command-args|environment_context|instructions|user_instructions)>/gi,
      ' ',
    )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTitleCandidate(raw: string): string {
  const cleaned = stripWrapperTags(raw);
  if (!cleaned) return '';
  if (/^(?:Caveat:|# AGENTS\.md instructions|\[工具调用\]|\[工具结果\])/i.test(cleaned)) {
    return '';
  }
  const redacted = redactSecrets(cleaned);
  return redacted.length > 100 ? `${redacted.slice(0, 100)}…` : redacted;
}

function extractContentParts(content: unknown): {
  text: string;
  toolOnly: boolean;
  images: ExternalPreviewImage[];
} {
  if (typeof content === 'string') {
    return { text: content.trim(), toolOnly: false, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', toolOnly: false, images: [] };
  }

  const textParts: string[] = [];
  const toolParts: string[] = [];
  const images: ExternalPreviewImage[] = [];

  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) textParts.push(item.trim());
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';

    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const t =
        typeof block.text === 'string'
          ? block.text
          : typeof block.content === 'string'
            ? block.content
            : '';
      if (t.trim()) textParts.push(t.trim());
    } else if (type === 'image' && block.source && typeof block.source === 'object') {
      // Claude Code base64 image block
      const src = block.source as Record<string, unknown>;
      const mediaType = typeof src.media_type === 'string' ? src.media_type : 'image/png';
      const data = typeof src.data === 'string' ? src.data : '';
      if (data && data.length <= 5_500_000) {
        images.push({ mimeType: mediaType, dataUrl: `data:${mediaType};base64,${data}` });
      }
    } else if (type === 'input_image' || type === 'image_url') {
      // Codex rollout / OpenAI input_image block
      const rawUrl =
        typeof block.image_url === 'string'
          ? block.image_url
          : block.image_url && typeof block.image_url === 'object' && typeof (block.image_url as Record<string, unknown>).url === 'string'
            ? String((block.image_url as Record<string, unknown>).url)
            : '';
      if (rawUrl && (rawUrl.startsWith('data:image/') || rawUrl.startsWith('https://')) && rawUrl.length <= 5_500_000) {
        const mimeMatch = rawUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);/);
        images.push({ mimeType: mimeMatch?.[1] ?? 'image/png', dataUrl: rawUrl });
      }
    } else if (type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : 'tool';
      toolParts.push(`[工具调用] ${name}`);
    } else if (type === 'tool_result') {
      const rawRes =
        typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .map((sub) =>
                  sub && typeof sub === 'object' && typeof (sub as Record<string, unknown>).text === 'string'
                    ? String((sub as Record<string, unknown>).text)
                    : '',
                )
                .filter(Boolean)
                .join(' ')
            : '';
      const compact = rawRes.replace(/\s+/g, ' ').trim();
      if (compact) {
        toolParts.push(`[工具结果] ${compact.length > 260 ? `${compact.slice(0, 260)}…` : compact}`);
      }
    }
  }

  if (textParts.length > 0) {
    const combined = toolParts.length > 0 ? `${textParts.join('\n')}\n${toolParts.join('\n')}` : textParts.join('\n');
    return { text: combined.trim(), toolOnly: false, images };
  }
  if (toolParts.length > 0) {
    return { text: toolParts.join('\n').trim(), toolOnly: true, images };
  }
  return { text: '', toolOnly: false, images };
}

export function parseExternalTranscript(harness: string, rawText: string): ParsedTranscript {
  const messages: ExternalPreviewMessage[] = [];
  let inferredTitle: string | undefined;
  let inferredCwd: string | undefined;

  const pushMsg = (
    role: ExternalPreviewMessage['role'],
    rawContent: string,
    timestamp?: string,
    images?: ExternalPreviewImage[],
  ) => {
    const trimmed = rawContent.trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!trimmed && !hasImages) return;
    const redacted = trimmed ? redactSecrets(trimmed) : '';
    const bounded = redacted.length > 32_000 ? `${redacted.slice(0, 32_000)}\n…(已截断)` : redacted;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role && prev.text === bounded) {
      if (hasImages && (!prev.images || prev.images.length === 0)) {
        prev.images = images;
      }
      return;
    }
    messages.push({
      role,
      text: bounded,
      timestamp,
      ...(hasImages ? { images } : {}),
    });
    if (role === 'user' && !inferredTitle && trimmed) {
      const cand = cleanTitleCandidate(trimmed);
      if (cand) inferredTitle = cand;
    }
  };

  const processRecord = (obj: Record<string, unknown>) => {
    if (!inferredCwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      inferredCwd = obj.cwd.trim();
    }
    const ts =
      typeof obj.timestamp === 'string'
        ? obj.timestamp
        : typeof obj.createdAt === 'string'
          ? obj.createdAt
          : undefined;
    const type = typeof obj.type === 'string' ? obj.type : '';

    // Summary metadata lines (Claude / Droid)
    if (type === 'summary' && typeof obj.summary === 'string' && !inferredTitle) {
      const cand = cleanTitleCandidate(obj.summary);
      if (cand) inferredTitle = cand;
      return;
    }
    if (type === 'session_start') {
      if (!inferredTitle && typeof obj.title === 'string') {
        const cand = cleanTitleCandidate(obj.title);
        if (cand) inferredTitle = cand;
      }
      return;
    }

    // Codex rollout format
    if (type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      if (!inferredCwd && typeof payload.cwd === 'string' && payload.cwd.trim()) {
        inferredCwd = payload.cwd.trim();
      }
      return;
    }
    if (type === 'response_item' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'message') {
        const rawRole = typeof payload.role === 'string' ? payload.role : '';
        const { text, toolOnly, images } = extractContentParts(payload.content);
        if (!text && images.length === 0) return;
        if (rawRole === 'user') {
          const cleaned = stripWrapperTags(text);
          if ((!cleaned || /^# AGENTS\.md instructions/i.test(cleaned)) && images.length === 0) {
            pushMsg('system', text, ts);
          } else {
            pushMsg(toolOnly ? 'tool' : 'user', text, ts, images);
          }
        } else if (rawRole === 'assistant') {
          pushMsg(toolOnly ? 'tool' : 'assistant', text, ts, images);
        } else if (rawRole === 'developer' || rawRole === 'system') {
          pushMsg('system', text, ts);
        }
      } else if (pType === 'function_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'function';
        pushMsg('tool', `[工具调用] ${name}`, ts);
      }
      return;
    }
    if (type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'user_message' && typeof payload.message === 'string') {
        pushMsg('user', payload.message, ts);
      } else if (pType === 'agent_message' && typeof payload.message === 'string') {
        pushMsg('assistant', payload.message, ts);
      }
      return;
    }

    // Skip noise frames
    if (type === 'file-history-snapshot' || type === 'progress' || type === 'queue-operation') {
      return;
    }

    // Claude Code v2.1+ and Droid JSONL message lines
    if (obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      const roleStr =
        typeof msg.role === 'string'
          ? msg.role
          : type === 'user' || type === 'assistant'
            ? type
            : '';
      const { text, toolOnly, images } = extractContentParts(msg.content);
      if (!text && images.length === 0) return;
      if (roleStr === 'user') {
        if (obj.isMeta === true) {
          pushMsg('system', text, ts);
        } else {
          pushMsg(toolOnly ? 'tool' : 'user', text, ts, images);
        }
      } else if (roleStr === 'assistant') {
        pushMsg(toolOnly ? 'tool' : 'assistant', text, ts, images);
      } else if (roleStr === 'system') {
        pushMsg('system', text, ts);
      }
      return;
    }

    // Generic message format
    const roleStr = typeof obj.role === 'string' ? obj.role : type;
    if (roleStr === 'user' || roleStr === 'assistant' || roleStr === 'system' || roleStr === 'tool') {
      const contentSource = obj.content ?? obj.text ?? obj.prompt ?? obj.message;
      const { text, toolOnly, images } = extractContentParts(contentSource);
      if (text || images.length > 0) {
        pushMsg(toolOnly ? 'tool' : (roleStr as ExternalPreviewMessage['role']), text, ts, images);
      }
    }
  };

  const trimmedAll = rawText.trim();
  if (!trimmedAll) {
    return { messages: [] };
  }

  // Handle single JSON object files (e.g. Droid .json)
  if (trimmedAll.startsWith('{') && trimmedAll.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedAll) as Record<string, unknown>;
      if (typeof parsed.cwd === 'string' && parsed.cwd.trim()) {
        inferredCwd = parsed.cwd.trim();
      }
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        const cand = cleanTitleCandidate(parsed.title);
        if (cand) inferredTitle = cand;
      }
      if (Array.isArray(parsed.messages)) {
        for (const item of parsed.messages) {
          if (item && typeof item === 'object') {
            processRecord(item as Record<string, unknown>);
          }
        }
        return {
          messages: messages.slice(-80),
          inferredTitle,
          inferredCwd,
        };
      }
    } catch {
      // Fall through to JSONL parsing
    }
  }

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        processRecord(obj as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed/partial lines (e.g., if truncated at 512KB)
    }
  }

  // Unused harness parameter kept for future harness-specific heuristics
  void harness;

  return {
    messages: messages.slice(-80),
    inferredTitle,
    inferredCwd,
  };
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
  private readonly discoveringHosts = new Set<string>();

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
        const cur = existing[0];
        const nextTitle =
          isGenericExternalTitle(item.title) && !isGenericExternalTitle(cur.title)
            ? cur.title
            : item.title;
        const nextCwd = item.cwd?.trim() || cur.cwd || null;
        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            updatedAtExt: validUpdated,
            activeWriting: Boolean(item.activeWriting),
            summaryJson: item.snippet
              ? { ...cur.summaryJson, snippet: item.snippet }
              : cur.summaryJson,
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
          summaryJson: item.snippet ? { snippet: item.snippet } : {},
          syncedAt: now,
        });
      }
    }
    return items.length;
  }

  private async readExternalTranscript(
    ext: typeof externalSessions.$inferSelect,
    hostRow: typeof hosts.$inferSelect,
    dirCache?: Map<string, HostFileEntry[]>,
  ): Promise<{ parsed: ParsedTranscript; relPath?: string } | null> {
    if (!this.hub.isHostOnline(ext.hostId)) return null;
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
          return {
            parsed: parseExternalTranscript(ext.harness, res.content),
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
    if (this.discoveringHosts.has(hostId) || !this.hub.isHostOnline(hostId)) {
      return { discoveredSessions: 0, projectsDiscovered: 0 };
    }
    this.discoveringHosts.add(hostId);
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
      if (this.hub.isHostOnline(hostId)) {
        try {
          const res = await this.hub.requestHost<{ items?: ExternalSessionSummary[] }>(
            hostId,
            createWSFrame('external.scan', {}),
            10_000,
          );
          const items = Array.isArray(res?.items) ? res.items : [];
          discoveredSessions = await this.upsertItems(hostId, items);
        } catch {
          // Host may not respond or timed out
        }
      }

      // 2. Enrich generic titles + discover missing cwds for up to 20 most recent external sessions
      const hostExternalRows = await this.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.hostId, hostId))
        .orderBy(desc(externalSessions.updatedAtExt));

      const dirCache = new Map<string, HostFileEntry[]>();
      const enrichTargets = hostExternalRows.slice(0, 20);
      for (const ext of enrichTargets) {
        if (!this.hub.isHostOnline(hostId)) break;
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const needsTitle = isGenericExternalTitle(ext.title);
        const needsCwd = !ext.cwd;
        const needsPreview = !Array.isArray(summary.lastMessages) || summary.lastMessages.length === 0;
        if (!needsTitle && !needsCwd && !needsPreview) continue;

        const readRes = await this.readExternalTranscript(ext, hostRow, dirCache);
        if (!readRes) continue;
        const { parsed, relPath } = readRes;

        const nextTitle =
          needsTitle && parsed.inferredTitle ? parsed.inferredTitle : ext.title;
        const nextCwd = needsCwd && parsed.inferredCwd ? parsed.inferredCwd : ext.cwd;
        const cachedMessages = parsed.messages.slice(-25).map((m) => ({
          role: m.role,
          text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
          timestamp: m.timestamp,
          ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
        }));
        const firstUser = parsed.messages.find((m) => m.role === 'user');
        const nextSnippet =
          typeof summary.snippet === 'string' && summary.snippet
            ? summary.snippet
            : firstUser
              ? firstUser.text.replace(/\s+/g, ' ').slice(0, 140)
              : undefined;

        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            summaryJson: {
              ...summary,
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              lastMessages: cachedMessages,
            },
          })
          .where(eq(externalSessions.id, ext.id));
        ext.title = nextTitle;
        ext.cwd = nextCwd;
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
    } finally {
      this.discoveringHosts.delete(hostId);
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

    let messages: ExternalPreviewMessage[] = Array.isArray(summary.lastMessages)
      ? (summary.lastMessages as ExternalPreviewMessage[])
      : [];
    let currentTitle = ext.title;
    let currentCwd = ext.cwd;

    if (online && hostRow) {
      const readRes = await this.readExternalTranscript(ext, hostRow);
      if (readRes) {
        const { parsed, relPath } = readRes;
        if (parsed.messages.length > 0) {
          messages = parsed.messages;
        }
        const nextTitle =
          isGenericExternalTitle(currentTitle) && parsed.inferredTitle
            ? parsed.inferredTitle
            : currentTitle;
        const nextCwd = !currentCwd && parsed.inferredCwd ? parsed.inferredCwd : currentCwd;
        const cachedMessages = messages.slice(-25).map((m) => ({
          role: m.role,
          text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
          timestamp: m.timestamp,
          ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
        }));
        const firstUser = messages.find((m) => m.role === 'user');
        const nextSnippet =
          typeof summary.snippet === 'string' && summary.snippet
            ? summary.snippet
            : firstUser
              ? firstUser.text.replace(/\s+/g, ' ').slice(0, 140)
              : undefined;

        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            summaryJson: {
              ...summary,
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              lastMessages: cachedMessages,
            },
          })
          .where(eq(externalSessions.id, ext.id));
        currentTitle = nextTitle;
        currentCwd = nextCwd;
      }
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
          ext.updatedAtExt instanceof Date ? ext.updatedAtExt.toISOString() : String(ext.updatedAtExt),
        activeWriting: ext.activeWriting,
        takenOverTaskId:
          typeof summary.takenOverTaskId === 'string' ? String(summary.takenOverTaskId) : null,
        snippet: typeof summary.snippet === 'string' ? String(summary.snippet) : null,
        syncedAt: ext.syncedAt instanceof Date ? ext.syncedAt.toISOString() : String(ext.syncedAt),
      },
      projectId,
      online,
      messages,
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

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-5-5', effort: 'high' },
      antigravity: { model: 'gemini4-carbon', effort: 'high' },
      pty: { model: '', effort: '' },
    };
    const defaults = defaultModels[harness] ?? defaultModels.codex;
    const chosenModel = opts.model?.trim() || defaults.model;
    const chosenEffort = opts.effort?.trim() || defaults.effort;
    const chosenPermission: PermissionLevel = opts.permissionLevel ?? 'auto_in_worktree';

    // Preserve prior conversation history snapshot on the resumed task so chat history never disappears on takeover
    let importedMessages: ExternalPreviewMessage[] = Array.isArray(
      (ext.summaryJson as Record<string, unknown>)?.lastMessages,
    )
      ? ((ext.summaryJson as Record<string, unknown>).lastMessages as ExternalPreviewMessage[])
      : [];
    if (importedMessages.length === 0 && hostRow) {
      const readRes = await this.readExternalTranscript(ext, hostRow).catch(() => null);
      if (readRes?.parsed.messages.length) {
        importedMessages = readRes.parsed.messages.slice(-30);
      }
    }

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
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: chosenPermission,
      source: 'external_takeover',
      sourceRefJson: {
        externalSessionId: ext.id,
        externalId: ext.externalId,
        forced: Boolean(opts.force),
        importedMessages: importedMessages.slice(-30),
      },
    });

    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);

    const sessionRow = await this.sessionService.startSessionForTask(taskRow, project, {
      harness,
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: chosenPermission,
      resumeThreadId: ext.externalId,
      initialPrompt: prompt,
      attachments: opts.attachments,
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
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  return router;
}
