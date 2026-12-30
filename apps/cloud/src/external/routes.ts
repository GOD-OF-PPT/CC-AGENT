import crypto from 'node:crypto';
import path from 'node:path';
import {
  createWSFrame,
  HARNESS_KINDS,
  PERMISSION_LEVELS,
  type ArtifactReadCommand,
  type ArtifactWriteCommand,
  type AttachmentPayload,
  type ExternalCheckLockCommand,
  type ExternalReadCommand,
  type ExternalScanCommand,
  type ExternalSessionSummary,
  type HarnessKind,
  type PermissionLevel,
  type WorktreeDiffCommand,
  type WorktreeFilesCommand,
  type WorktreeReadFileCommand,
  type WriteHandoffCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, asc, desc, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/service.js';
import type { AuthEnv } from '../auth/middleware.js';
import { getClientIp } from '../auth/session.js';
import {
  buildTaskProgressLedger,
  LEDGER_FILE_PATH,
  LEDGER_REL_PATH,
  type TaskProgressLedgerResult,
} from '../context/ledger.js';
import {
  captureHostWorkspaceSnapshot,
  evaluateSwitchPreflight,
  normalizeWorkspacePathForCompare,
} from '../context/preflight.js';
import {
  buildDynamicPortableHandoff,
  convertImportedMessagesToHandoffEvents,
  upsertTaskLedgerArtifact,
} from '../context/service.js';
import { resolveLiveHarnessModel } from '../teams/routes.js';
import type { AppDb } from '../db/index.js';
import {
  artifacts,
  executorSwitches,
  externalSessions,
  hostEvents,
  hosts,
  modelCatalogs,
  projects,
  sessions,
  tasks,
  type HarnessThreadAnchor,
  type ProjectRow,
  type TaskRow,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { LearningAndEvolutionService } from '../learning/service.js';
import type { QuotaService } from '../quotas/routes.js';
import {
  buildHarnessAnchorKey,
  classifySessionError,
  lookupHarnessAnchor,
  type SessionService,
} from '../sessions/service.js';
import { resolveInheritedPermissionLevel } from '../lib/defaultPermission.js';
import {
  buildRawImageResponse,
  inferHostUserHomeDir,
  resolveCliGeneratedMediaDirs,
  resolveCodexWorktreesDir,
  resolveScopedWorkspaceDirectory,
  resolveWorkspaceFileTargets,
  WorkspaceFileNotFoundError,
  WorkspacePathForbiddenError,
} from '../lib/workspaceFilePath.js';
import { readWorkspaceFileWithFallback } from '../skills/routes.js';
import {
  codexRateLimitsToQuotaSnapshot,
  extractTranscriptHeadMeta,
  inferDroidPermissionLevel,
  inspectTranscriptLiveState,
  isBinaryNonTextTranscriptPath,
  isEmptyAntigravityProbeSession,
  isEmptyDroidProbeSession,
  mergeExternalContextMeta,
  parseExternalTranscript,
  redactSecrets,
  sanitizeCachedMessages,
  TRANSCRIPT_PARSER_VERSION,
  type ExternalContextMeta,
  type ExternalPreviewImage,
  type ExternalPreviewMessage,
  type ExtractedCodexRateLimits,
  type ParsedTranscript,
  type TranscriptLiveState,
} from './transcript.js';

export {
  extractTranscriptHeadMeta,
  inspectTranscriptLiveState,
  isBinaryNonTextTranscriptPath,
  isEmptyAntigravityProbeSession,
  isEmptyDroidProbeSession,
  mergeExternalContextMeta,
  parseExternalTranscript,
  redactSecrets,
  sanitizeCachedMessages,
  TRANSCRIPT_PARSER_VERSION,
  type ExternalContextMeta,
  type ExternalPreviewImage,
  type ExternalPreviewMessage,
  type ParsedTranscript,
  type TranscriptLiveState,
};

const DEFAULT_PREVIEW_PAGE_LIMIT = 80;
const MIN_PREVIEW_PAGE_LIMIT = 10;
const MAX_PREVIEW_PAGE_LIMIT = 200;
const DEFAULT_CHUNK_READ_BYTES = 1536 * 1024;
const OLD_HOST_MAX_READ_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_CACHE_MAX_ENTRIES = 32;
const TRANSCRIPT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_EMPTY_CHUNK_HOPS = 32;
const CACHED_OFFLINE_MESSAGE_CAP = 60;
const POLL_SCHEDULER_TICK_MS = 15_000;
const ACTIVE_HOST_POLL_INTERVAL_MS = 15_000;
const IDLE_HOST_POLL_INTERVAL_MS = 45_000;
const LEGACY_PROBE_COOLDOWN_MS = 60_000;
const PROBE_FAIL_BASE_COOLDOWN_MS = 2 * 60_000;
const PROBE_FAIL_MAX_COOLDOWN_MS = 30 * 60_000;
const MAX_ENRICH_PROBES_PER_CYCLE = 12;
const MAX_PROBE_CONCURRENCY = 3;
const MAX_LEGACY_CODEX_PROBES_PER_CYCLE = 10;
const MAX_LEGACY_RECENT_PROBES_PER_CYCLE = 8;
const MAX_PROBE_STATE_ENTRIES = 4096;

interface ExternalProbeState {
  failCount: number;
  cooldownUntilMs: number;
  lastLegacyProbeAtMs: number;
  sizeAtState?: number;
  updatedMsAtState?: number;
}

interface CachedTranscriptChunk {
  messages: ExternalPreviewMessage[];
  startOffset: number;
  endOffset: number;
  fileSize: number;
  hasMoreBefore: boolean;
  truncatedByHost: boolean;
  cachedAt: number;
}

type ParsedHistoryCursor =
  | { kind: 'chunk'; startOffset: number; endOffset: number; index: number }
  | { kind: 'byte'; endOffset: number }
  | { kind: 'offline'; index: number };

function clampPreviewLimit(raw: number | undefined, fallback = DEFAULT_PREVIEW_PAGE_LIMIT): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(MIN_PREVIEW_PAGE_LIMIT, Math.min(MAX_PREVIEW_PAGE_LIMIT, Math.floor(raw)));
}

function parseHistoryCursor(raw: string | undefined): ParsedHistoryCursor | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  const cMatch = s.match(/^c:(\d+):(\d+):(\d+)$/);
  if (cMatch) {
    return {
      kind: 'chunk',
      startOffset: Number(cMatch[1]),
      endOffset: Number(cMatch[2]),
      index: Number(cMatch[3]),
    };
  }
  const bMatch = s.match(/^b:(\d+)$/);
  if (bMatch) {
    return { kind: 'byte', endOffset: Number(bMatch[1]) };
  }
  const oMatch = s.match(/^o:(\d+)$/);
  if (oMatch) {
    return { kind: 'offline', index: Number(oMatch[1]) };
  }
  return null;
}

function formatChunkCursor(startOffset: number, endOffset: number, index: number): string {
  return `c:${startOffset}:${endOffset}:${index}`;
}

function formatByteCursor(endOffset: number): string {
  return `b:${endOffset}`;
}

function normalizeAnchorText(raw: string | undefined): string {
  return (raw ?? '').replace(/…$/, '').trim().slice(0, 240);
}

function messagesRoughlyMatch(a: ExternalPreviewMessage, b: ExternalPreviewMessage): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (a.role !== b.role) return false;
  if (a.role === 'tool' && a.toolMeta?.callId && b.toolMeta?.callId) {
    if (a.toolMeta.callId === b.toolMeta.callId) return true;
  }
  const ta = a.timestamp ? Date.parse(a.timestamp) : NaN;
  const tb = b.timestamp ? Date.parse(b.timestamp) : NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(ta - tb) > 5_000) {
    return false;
  }
  const na = normalizeAnchorText(a.text);
  const nb = normalizeAnchorText(b.text);
  if (!na && !nb) return false;
  return na === nb || (na.length >= 24 && nb.startsWith(na)) || (nb.length >= 24 && na.startsWith(nb));
}

function findImportedAnchorIndex(
  chunkMessages: readonly ExternalPreviewMessage[],
  anchor: ExternalPreviewMessage,
  cutoffMs: number,
): number {
  if (anchor.id) {
    const exact = chunkMessages.findIndex((m) => m.id === anchor.id);
    if (exact >= 0) return exact;
  }
  for (let i = chunkMessages.length - 1; i >= 0; i--) {
    const cand = chunkMessages[i];
    if (!cand) continue;
    const candTs = cand.timestamp ? Date.parse(cand.timestamp) : NaN;
    if (Number.isFinite(candTs) && cutoffMs > 0 && candTs > cutoffMs + 10_000) {
      continue;
    }
    if (messagesRoughlyMatch(cand, anchor)) {
      return i;
    }
  }
  return -1;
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

function isBogusDroidSettingsSidecar(harness: string, externalId: string): boolean {
  return harness === 'droid' && externalId.trim().toLowerCase().endsWith('.settings');
}

function isBogusAntigravitySidecar(harness: string, filePath?: string | null): boolean {
  if (harness !== 'antigravity' || !filePath) return false;
  const low = filePath.trim().toLowerCase();
  return (
    low.endsWith('-wal') ||
    low.endsWith('-shm') ||
    low.endsWith('-journal') ||
    low.endsWith('.wal') ||
    low.endsWith('.shm') ||
    low.endsWith('.journal')
  );
}

function isConfirmedEmptyAntigravitySummary(
  harness: string,
  title: string | null | undefined,
  cwd: string | null | undefined,
  activeWriting: boolean,
  summary: Record<string, unknown>,
): boolean {
  if (harness !== 'antigravity' || activeWriting) return false;
  const msgs = summary.lastMessages;
  if (Array.isArray(msgs) && msgs.length > 0) return false;
  const fileSize = typeof summary.lastFileSize === 'number' ? summary.lastFileSize : null;
  return isEmptyAntigravityProbeSession(harness, title, cwd, 0, activeWriting, fileSize);
}

function isOrphanCodexIndexSummary(
  harness: string,
  cwd?: string | null,
  filePath?: string | null,
): boolean {
  return harness === 'codex' && (!cwd || !cwd.trim()) && (!filePath || !filePath.trim());
}

function isConfirmedEmptyDroidSummary(
  harness: string,
  title: string | null | undefined,
  activeWriting: boolean,
  summary: Record<string, unknown>,
): boolean {
  if (harness !== 'droid' || activeWriting) return false;
  if (Number(summary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION) return false;
  if (!Array.isArray(summary.lastMessages) || summary.lastMessages.length > 0) return false;
  return isEmptyDroidProbeSession(harness, title, 0, activeWriting);
}

function isConfirmedSubagentSummary(summary: Record<string, unknown>): boolean {
  const ctx = summary.contextMeta;
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return false;
  return (ctx as Record<string, unknown>).isSubagent === true;
}

const DIVERGED_EXTERNAL_BYTE_MARGIN = 128;
const DIVERGED_EXTERNAL_TIME_MARGIN_MS = 60_000;

export function isAntigravityBrainTranscriptPath(filePath: string | null | undefined): boolean {
  if (!filePath || typeof filePath !== 'string') return false;
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    norm.includes('/.gemini/antigravity/brain/') &&
    (norm.endsWith('/transcript.jsonl') || norm.endsWith('/transcript_full.jsonl'))
  );
}

export interface DivergedExternalDesktopInput {
  harness: string;
  externalId: string;
  filePath?: string | null;
  activeWriting: boolean;
  updatedAtExt: Date | string | null | undefined;
  lastFileSize?: number | null;
  taskSourceRefJson?: Record<string, unknown> | null;
  taskCreatedAt?: Date | string | null;
  taskSessionExternalThreadIds?: Iterable<string> | null;
}

/**
 * Antigravity Desktop conversations live in `~/.gemini/antigravity/brain/<id>/.../transcript.jsonl`,
 * whereas CC-AGENT's `antigravity-cli` takeover spawns a separate CLI SQLite thread (`.db`).
 * If the user later continues chatting in the original Desktop conversation while the managed task
 * only ever ran on a different CLI thread, the Desktop session has diverged and should resurface
 * in the sidebar instead of being permanently hidden behind the stale forked task.
 */
export function isDivergedExternalDesktopSession(input: DivergedExternalDesktopInput): boolean {
  if (input.harness.trim().toLowerCase() !== 'antigravity') return false;
  if (!isAntigravityBrainTranscriptPath(input.filePath)) return false;

  const normExtId = input.externalId.trim().toLowerCase();
  if (!normExtId) return false;

  if (input.taskSessionExternalThreadIds) {
    for (const tid of input.taskSessionExternalThreadIds) {
      if (typeof tid === 'string' && tid.trim().toLowerCase() === normExtId) {
        return false;
      }
    }
  }

  if (input.activeWriting) return true;

  const ref =
    input.taskSourceRefJson && typeof input.taskSourceRefJson === 'object'
      ? input.taskSourceRefJson
      : null;

  const importedEndOffset =
    typeof ref?.importedEndOffset === 'number' &&
    Number.isFinite(ref.importedEndOffset) &&
    ref.importedEndOffset > 0
      ? Math.floor(ref.importedEndOffset)
      : 0;
  const lastFileSize =
    typeof input.lastFileSize === 'number' &&
    Number.isFinite(input.lastFileSize) &&
    input.lastFileSize > 0
      ? Math.floor(input.lastFileSize)
      : 0;

  if (importedEndOffset > 0 && lastFileSize > importedEndOffset + DIVERGED_EXTERNAL_BYTE_MARGIN) {
    return true;
  }

  const extUpdatedMs =
    input.updatedAtExt instanceof Date
      ? input.updatedAtExt.getTime()
      : input.updatedAtExt
        ? Date.parse(String(input.updatedAtExt))
        : NaN;
  const cutoffIso =
    typeof ref?.importedCutoffTimestamp === 'string' && ref.importedCutoffTimestamp.trim()
      ? ref.importedCutoffTimestamp.trim()
      : null;
  const taskCreatedMs =
    input.taskCreatedAt instanceof Date
      ? input.taskCreatedAt.getTime()
      : input.taskCreatedAt
        ? Date.parse(String(input.taskCreatedAt))
        : NaN;
  const cutoffMs = (cutoffIso ? Date.parse(cutoffIso) : NaN) || taskCreatedMs;

  if (
    Number.isFinite(extUpdatedMs) &&
    Number.isFinite(cutoffMs) &&
    extUpdatedMs > cutoffMs + DIVERGED_EXTERNAL_TIME_MARGIN_MS
  ) {
    return true;
  }

  return false;
}

type CachedExternalMessageRecord = {
  id?: string;
  role: string;
  text: string;
  timestamp?: string;
  images?: ExternalPreviewImage[];
  toolMeta?: Record<string, unknown>;
};

function toCachedExternalMessage(m: ExternalPreviewMessage): CachedExternalMessageRecord {
  return {
    ...(m.id ? { id: m.id } : {}),
    role: m.role,
    text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
    ...(m.timestamp ? { timestamp: m.timestamp } : {}),
    ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
    ...(m.toolMeta ? { toolMeta: m.toolMeta as unknown as Record<string, unknown> } : {}),
  };
}

function cachedMessageSemanticKey(m: CachedExternalMessageRecord): string {
  const callId =
    m.toolMeta && typeof m.toolMeta === 'object' && typeof m.toolMeta.callId === 'string'
      ? m.toolMeta.callId.trim()
      : '';
  if (callId) return `call:${m.role}:${callId}`;
  const toolName =
    m.toolMeta && typeof m.toolMeta === 'object' && typeof m.toolMeta.toolName === 'string'
      ? m.toolMeta.toolName
      : '';
  const summary =
    m.toolMeta && typeof m.toolMeta === 'object' && typeof m.toolMeta.summary === 'string'
      ? m.toolMeta.summary
      : '';
  return `msg:${m.role}:${m.timestamp ?? ''}:${toolName}:${summary}:${m.text.slice(0, 200)}`;
}

function latestCachedMessageTimestampMs(raw: unknown): number | null {
  if (!Array.isArray(raw)) return null;
  let best = -1;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const ts = (item as Record<string, unknown>).timestamp;
    if (typeof ts !== 'string' || !ts.trim()) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > best) best = ms;
  }
  return best >= 0 ? best : null;
}

export function mergeCachedExternalTailMessages(
  existingRaw: unknown,
  incoming: ExternalPreviewMessage[],
  cap = CACHED_OFFLINE_MESSAGE_CAP,
): CachedExternalMessageRecord[] {
  const existing: CachedExternalMessageRecord[] = Array.isArray(existingRaw)
    ? existingRaw
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>).role === 'string' &&
            typeof (item as Record<string, unknown>).text === 'string',
        )
        .map((item) => ({
          ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
          role: String(item.role),
          text: String(item.text),
          ...(typeof item.timestamp === 'string' && item.timestamp ? { timestamp: item.timestamp } : {}),
          ...(Array.isArray(item.images) && item.images.length > 0
            ? { images: item.images as ExternalPreviewImage[] }
            : {}),
          ...(item.toolMeta && typeof item.toolMeta === 'object' && !Array.isArray(item.toolMeta)
            ? { toolMeta: item.toolMeta as Record<string, unknown> }
            : {}),
        }))
    : [];

  if (incoming.length === 0) {
    return existing.slice(-cap);
  }

  const incomingNorm = incoming.map((m) => toCachedExternalMessage(m));
  const combined =
    incomingNorm.length >= cap
      ? incomingNorm.slice(-cap)
      : (() => {
          const incomingKeys = new Set(incomingNorm.map(cachedMessageSemanticKey));
          const keptExisting = existing.filter((m) => !incomingKeys.has(cachedMessageSemanticKey(m)));
          return [...keptExisting, ...incomingNorm].slice(-cap);
        })();

  // Ensure unique IDs across merged slices (tail parser emits slice-local `ext:0`, `ext:1`, ...)
  const usedIds = new Set<string>();
  return combined.map((m, idx) => {
    const id = m.id?.trim();
    if (id && !usedIds.has(id)) {
      usedIds.add(id);
      return m;
    }
    let fallbackId = `cached:${idx}`;
    let seq = idx;
    while (usedIds.has(fallbackId)) {
      seq += 1;
      fallbackId = `cached:${seq}`;
    }
    usedIds.add(fallbackId);
    return { ...m, id: fallbackId };
  });
}

interface CodexIndexMeta {
  id: string;
  title: string;
  cwd: string;
  updatedAtMs: number;
}

type UpsertExternalItem = ExternalSessionSummary & {
  authoritativeTitle?: boolean;
};

const CODEX_ROLLOUT_UUID_RE =
  /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;
const CODEX_ROLLOUT_TS_RE =
  /rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/;

function extractCodexExternalIdFromPath(relPath: string): string {
  const base = baseNameOfPath(relPath);
  const m = base.match(CODEX_ROLLOUT_UUID_RE);
  if (m?.[1]) return m[1].toLowerCase();
  return base.replace(/\.jsonl$/i, '').trim().toLowerCase();
}

function extractFallbackRolloutMs(relPath: string): number {
  const base = baseNameOfPath(relPath);
  const m = base.match(CODEX_ROLLOUT_TS_RE);
  if (!m) return 0;
  // Filename uses host local wall clock; subtract 14h conservative floor so true UTC
  // timestamps from session_index or JSONL events always win when available.
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isFinite(ms) ? ms - 14 * 3600 * 1000 : 0;
}

function isLegacyCodexScannerVersion(version: string | null | undefined): boolean {
  const m = (version ?? '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (major !== 0) return major < 1;
  if (minor !== 3) return minor < 3;
  return patch < 2;
}

function parseCodexSessionIndexContent(raw: string): Map<string, CodexIndexMeta> {
  const byLowerId = new Map<string, CodexIndexMeta>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as {
        id?: unknown;
        thread_id?: unknown;
        thread_name?: unknown;
        title?: unknown;
        cwd?: unknown;
        updated_at?: unknown;
      };
      const id =
        (typeof row.id === 'string' && row.id.trim()) ||
        (typeof row.thread_id === 'string' && row.thread_id.trim()) ||
        '';
      if (!id) continue;
      const key = id.toLowerCase();
      const prev = byLowerId.get(key);
      const rawTitle =
        (typeof row.thread_name === 'string' && row.thread_name.trim()) ||
        (typeof row.title === 'string' && row.title.trim()) ||
        '';
      const title = rawTitle || prev?.title || '';
      const rawCwd = typeof row.cwd === 'string' ? row.cwd.trim() : '';
      const cwd = rawCwd || prev?.cwd || '';
      let updatedAtMs = prev?.updatedAtMs ?? 0;
      if (typeof row.updated_at === 'string' && row.updated_at.trim()) {
        const ms = Date.parse(row.updated_at.trim());
        if (Number.isFinite(ms) && ms > updatedAtMs) {
          updatedAtMs = ms;
        }
      }
      byLowerId.set(key, {
        id: prev?.id || id,
        title,
        cwd,
        updatedAtMs,
      });
    } catch {
      // ignore malformed or truncated line
    }
  }
  return byLowerId;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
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
    const parsed = JSON.parse(rawJson) as {
      model?: unknown;
      reasoningEffort?: unknown;
      autonomyMode?: unknown;
      autonomyLevel?: unknown;
      skipPermissionsUnsafe?: unknown;
    };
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
    if (!contextMeta.detectedPermissionLevel) {
      const perm = inferDroidPermissionLevel(
        parsed.autonomyMode ?? parsed.autonomyLevel,
        parsed.skipPermissionsUnsafe,
      );
      if (perm) {
        contextMeta.detectedPermissionLevel = perm;
      }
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
  /^(?:(?:Claude|Codex|Droid|DSH)\s+Session\s+[A-Za-z0-9_-]+|Antigravity\s+Conversation\s+[A-Za-z0-9_-]+)$/i;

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
  const candidates = hostProjects.filter((p) => !p.id.startsWith('proj_chat_'));
  const targetKey = normalizePathKey(cwd, isWin);
  // 1. Exact or most-specific (longest) subdirectory match against repoPath
  let bestDirect: T | undefined;
  let bestLen = -1;
  for (const p of candidates) {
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
      const byName = candidates.find((p) => p.name.trim().toLowerCase() === base);
      if (byName) return byName;
    }
  }
  return undefined;
}

function resolveTakeoverDirectory(cwd: string, project: ProjectRow, hostTasks: TaskRow[]): string {
  const worktreeRoots = hostTasks
    .filter((task) => task.projectId === project.id && task.hostId === project.hostId &&
      task.mode === 'worktree' && task.status !== 'cancelled')
    .map((task) => task.worktreePath);
  return resolveScopedWorkspaceDirectory(cwd, project.repoPath, worktreeRoots);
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
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini|dsh)$/i);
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
    dsh: '.dsh',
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
    /\/\.dsh\/(?:sessions|storages|profiles|cache|plugins|attachments|logs|skills)(?:\/|$)/i.test(key) ||
    key.endsWith('/.dsh') ||
    key.endsWith('/.worktrees') ||
    key.includes('/.worktrees/')
  ) {
    return true;
  }
  return false;
}

export function parseDshWorkspacesJson(raw: string): Array<{ path: string; title?: string }> {
  if (!raw || !raw.trim()) return [];
  try {
    const doc = JSON.parse(raw) as {
      tables?: {
        workspaces?: Record<string, { path?: unknown; title?: unknown }>;
      };
    };
    const table = doc?.tables?.workspaces;
    if (!table || typeof table !== 'object' || Array.isArray(table)) return [];
    const out: Array<{ path: string; title?: string }> = [];
    for (const rec of Object.values(table)) {
      if (!rec || typeof rec !== 'object') continue;
      const p = typeof rec.path === 'string' ? rec.path.trim() : '';
      if (!p) continue;
      const t = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined;
      out.push({ path: p, ...(t ? { title: t } : {}) });
    }
    return out;
  } catch {
    return [];
  }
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
  resumeInterrupted: z.boolean().optional(),
  targetHarness: z.enum(HARNESS_KINDS).optional(),
  targetChannelId: z.string().max(80).nullable().optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(40).optional(),
  permissionLevel: z.enum(PERMISSION_LEVELS).optional(),
  collaborationMode: z.enum(['plan', 'default']).optional(),
  bridgeMcpNames: z.array(z.string().max(120)).max(32).optional(),
  bridgeSkillSlugs: z.array(z.string().max(120)).max(32).optional(),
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

const externalSwitchPreflightSchema = z.object({
  targetHarness: z.enum(HARNESS_KINDS),
  targetHostId: z.string().max(80).nullable().optional(),
  targetChannelId: z.string().max(80).nullable().optional(),
  targetModel: z.string().max(120).optional(),
});

export class TakeoverConflictError extends Error {
  readonly activeWriting = true;
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export type WorkspaceDiscoveryErrorCode =
  | 'host_not_found'
  | 'host_revoked'
  | 'host_offline'
  | 'scan_timeout'
  | 'scan_failed';

export type WorkspaceDiscoveryErrorStatus = 404 | 502 | 503 | 504;

const WORKSPACE_DISCOVERY_STATUS: Record<WorkspaceDiscoveryErrorCode, WorkspaceDiscoveryErrorStatus> = {
  host_not_found: 404,
  host_revoked: 404,
  host_offline: 503,
  scan_timeout: 504,
  scan_failed: 502,
};

export class WorkspaceDiscoveryError extends Error {
  readonly code: WorkspaceDiscoveryErrorCode;
  readonly status: WorkspaceDiscoveryErrorStatus;
  readonly retryable: boolean;
  readonly hostId?: string;

  constructor(
    code: WorkspaceDiscoveryErrorCode,
    message: string,
    opts?: { hostId?: string; retryable?: boolean; status?: WorkspaceDiscoveryErrorStatus },
  ) {
    super(message);
    this.name = 'WorkspaceDiscoveryError';
    this.code = code;
    this.status = opts?.status ?? WORKSPACE_DISCOVERY_STATUS[code];
    this.retryable = opts?.retryable ?? (code !== 'host_not_found' && code !== 'host_revoked');
    this.hostId = opts?.hostId;
  }
}

export interface HostSyncFailure {
  hostId: string;
  hostName: string | null;
  code: WorkspaceDiscoveryErrorCode;
  error: string;
  status: WorkspaceDiscoveryErrorStatus;
  retryable: boolean;
}

export interface SyncAllOnlineHostsResult {
  ok: boolean;
  syncedHosts: number;
  totalDiscovered: number;
  projectsDiscovered: number;
  error?: string;
  code?: WorkspaceDiscoveryErrorCode;
  status?: WorkspaceDiscoveryErrorStatus;
  retryable?: boolean;
  failures?: HostSyncFailure[];
}

function hostSyncFailureOf(
  err: WorkspaceDiscoveryError,
  fallbackHostId?: string,
  hostName?: string | null,
): HostSyncFailure {
  return {
    hostId: err.hostId ?? fallbackHostId ?? '',
    hostName: hostName ?? null,
    code: err.code,
    error: err.message,
    status: err.status,
    retryable: err.retryable,
  };
}

export class ExternalSessionService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private sessionService: SessionService | null = null;
  private quotaService: QuotaService | null = null;
  private learningService: LearningAndEvolutionService | null = null;
  private readonly discoveringHosts = new Map<
    string,
    Promise<{ discoveredSessions: number; projectsDiscovered: number }>
  >();
  private readonly takeoverLocks = new Map<string, Promise<void>>();
  private readonly transcriptChunkCache = new Map<string, CachedTranscriptChunk>();
  private readonly knownSubagentKeys = new Set<string>();
  private readonly lastScanFingerprintByHost = new Map<string, string>();
  private readonly lastPollCompletedAtByHost = new Map<string, number>();
  private readonly hostHasActiveWriting = new Map<string, boolean>();
  private readonly probeStateByExtId = new Map<string, ExternalProbeState>();
  private readonly quotaSampledStateByExtId = new Map<string, { size: number; updatedMs: number }>();
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
    this.hub.onHostOnline((hostId) => {
      this.lastScanFingerprintByHost.delete(hostId);
      this.lastPollCompletedAtByHost.delete(hostId);
      void this.discoverHostWorkspace(hostId).catch(() => {});
    });
    this.hub.onHostOffline((hostId) => {
      this.lastScanFingerprintByHost.delete(hostId);
      this.lastPollCompletedAtByHost.delete(hostId);
      this.hostHasActiveWriting.delete(hostId);
      void this.clearHostActiveWriting(hostId).catch(() => {});
    });
    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
      this.pollTimer = setInterval(() => {
        if (!this.hub.hasConnectedClients()) return;
        const nowMs = Date.now();
        for (const hostId of this.hub.getOnlineHostIds()) {
          const intervalMs = this.hostHasActiveWriting.get(hostId)
            ? ACTIVE_HOST_POLL_INTERVAL_MS
            : IDLE_HOST_POLL_INTERVAL_MS;
          const lastCompleted = this.lastPollCompletedAtByHost.get(hostId) ?? 0;
          if (lastCompleted > 0 && nowMs - lastCompleted < intervalMs) {
            continue;
          }
          void this.discoverHostWorkspace(hostId, { skipProjects: true }).catch(() => {});
        }
      }, POLL_SCHEDULER_TICK_MS);
      this.pollTimer.unref?.();
    }
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  isHostOnline(hostId: string): boolean {
    return this.hub.isHostOnline(hostId);
  }

  async clearAllStaleActiveWritingOnStartup(): Promise<number> {
    const staleRows = await this.db
      .select({ id: externalSessions.id })
      .from(externalSessions)
      .where(eq(externalSessions.activeWriting, true));
    if (staleRows.length === 0) return 0;
    await this.db
      .update(externalSessions)
      .set({ activeWriting: false })
      .where(eq(externalSessions.activeWriting, true));
    return staleRows.length;
  }

  async clearHostActiveWriting(hostId: string): Promise<number> {
    if (this.hub.isHostOnline(hostId)) return 0;
    const activeRows = await this.db
      .select({ id: externalSessions.id })
      .from(externalSessions)
      .where(and(eq(externalSessions.hostId, hostId), eq(externalSessions.activeWriting, true)));
    if (activeRows.length === 0) return 0;
    await this.db
      .update(externalSessions)
      .set({ activeWriting: false })
      .where(and(eq(externalSessions.hostId, hostId), eq(externalSessions.activeWriting, true)));
    this.hub.broadcastToClients(
      createWSFrame('task.updated', {
        hostId,
        source: 'external_sessions_synced',
        clearedActiveWriting: activeRows.length,
      }),
    );
    return activeRows.length;
  }

  private readonly releasedDeltaCooldown = new Map<string, number>();

  setSessionService(sessionService: SessionService): void {
    this.sessionService = sessionService;
  }

  /**
   * Synchronizes new conversation turns written in local Codex Desktop while a task's
   * cc-host writer lock was released (`sessions.status === 'released'`).
   * Deduplicates cleanly by timestamp & message fingerprint so zero duplicate bubbles occur.
   */
  async syncReleasedTaskDelta(
    task: TaskRow,
    opts?: { force?: boolean; latestSession?: typeof sessions.$inferSelect | null },
  ): Promise<number> {
    if (task.harness !== 'codex') return 0;
    if (!this.hub.isHostOnline(task.hostId)) return 0;

    const nowMs = Date.now();
    if (!opts?.force) {
      const lastSync = this.releasedDeltaCooldown.get(task.id) ?? 0;
      if (nowMs - lastSync < 15_000) return 0;
    }

    let latest = opts?.latestSession ?? null;
    if (!latest) {
      const [row] = await this.db
        .select()
        .from(sessions)
        .where(eq(sessions.taskId, task.id))
        .orderBy(desc(sessions.startedAt))
        .limit(1);
      latest = row ?? null;
    }
    if (!latest || latest.status !== 'released') return 0;

    const threadId = (latest.externalThreadId || task.originExternalId || '').trim();
    if (!threadId) return 0;

    this.releasedDeltaCooldown.set(task.id, nowMs);

    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(
        and(
          eq(externalSessions.hostId, task.hostId),
          eq(externalSessions.harness, task.harness),
          eq(externalSessions.externalId, threadId),
        ),
      )
      .limit(1);
    if (!ext) return 0;

    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, task.hostId)).limit(1);
    if (!hostRow) return 0;

    const existingEvents = await this.db
      .select({
        eventType: hostEvents.eventType,
        payloadJson: hostEvents.payloadJson,
        createdAt: hostEvents.createdAt,
      })
      .from(hostEvents)
      .where(eq(hostEvents.taskId, task.id))
      .orderBy(desc(hostEvents.createdAt))
      .limit(60);

    let lastKnownMs =
      latest.endedAt instanceof Date
        ? latest.endedAt.getTime()
        : latest.startedAt instanceof Date
          ? latest.startedAt.getTime()
          : 0;

    const recentExisting: ExternalPreviewMessage[] = [];
    for (const ev of existingEvents) {
      const evMs = ev.createdAt instanceof Date ? ev.createdAt.getTime() : Date.parse(String(ev.createdAt)) || 0;
      if (evMs > lastKnownMs) lastKnownMs = evMs;
      if (ev.eventType !== 'message' || !ev.payloadJson || typeof ev.payloadJson !== 'object') continue;
      const p = ev.payloadJson as Record<string, unknown>;
      const role = p.role === 'user' || p.role === 'assistant' ? p.role : null;
      const text = typeof p.text === 'string' ? p.text.trim() : '';
      if (role && text) {
        recentExisting.push({
          id: `existing-${recentExisting.length}`,
          role,
          text,
          timestamp: evMs > 0 ? new Date(evMs).toISOString() : undefined,
        });
      }
    }

    // Adaptive backward chunk read: if a single local Codex Desktop turn wrote >512KiB of tool output,
    // hop backwards up to 4 chunks so the user's opening prompt at the start of that turn is never cut off.
    const collectedMessages: ExternalPreviewMessage[] = [];
    let curEndOffset: number | undefined;
    const supportsRange = this.hub.hasHostCapability(task.hostId, 'external.read_range');
    for (let hop = 0; hop < 4; hop++) {
      const readRes = await this.readExternalTranscript(ext, hostRow, undefined, {
        ...(curEndOffset !== undefined && curEndOffset > 0 ? { endOffset: curEndOffset } : {}),
        maxBytes: hop === 0 ? 524_288 : DEFAULT_CHUNK_READ_BYTES,
        skipSidecar: true,
      }).catch(() => null);
      if (!readRes) break;
      if (readRes.parsed.messages.length > 0) {
        const dedupOlder = readRes.parsed.messages.filter(
          (cand) => !collectedMessages.some((ex) => messagesRoughlyMatch(cand, ex)),
        );
        collectedMessages.unshift(...dedupOlder);
      }
      const earliestMs = readRes.parsed.messages.reduce<number | null>((acc, m) => {
        const ms = m.timestamp ? Date.parse(m.timestamp) : Number.NaN;
        if (!Number.isFinite(ms)) return acc;
        return acc === null || ms < acc ? ms : acc;
      }, null);
      if (
        !supportsRange ||
        !readRes.hasMoreBefore ||
        readRes.startOffset <= 0 ||
        (lastKnownMs > 0 && earliestMs !== null && earliestMs <= lastKnownMs)
      ) {
        break;
      }
      if (curEndOffset !== undefined && readRes.startOffset >= curEndOffset) break;
      curEndOffset = readRes.startOffset;
    }
    if (collectedMessages.length === 0) return 0;

    const toInsert = collectedMessages.filter((m) => {
      if ((m.role !== 'user' && m.role !== 'assistant') || !m.text?.trim()) return false;
      const mMs = m.timestamp ? Date.parse(m.timestamp) : Number.NaN;
      if (!Number.isFinite(mMs)) return false;
      if (lastKnownMs > 0 && mMs <= lastKnownMs - 2000) return false;
      if (recentExisting.some((ex) => messagesRoughlyMatch(m, ex))) return false;
      return true;
    });

    if (toInsert.length === 0) return 0;

    const baseVirtualSeq = -Date.now() * 1000;
    for (let idx = 0; idx < toInsert.length; idx++) {
      const m = toInsert[idx]!;
      const createdAt = m.timestamp && Number.isFinite(Date.parse(m.timestamp)) ? new Date(m.timestamp) : new Date();
      await this.db.insert(hostEvents).values({
        id: `hev_${crypto.randomUUID().replace(/-/g, '')}`,
        hostId: task.hostId,
        seq: baseVirtualSeq - idx - 1,
        sessionId: latest.id,
        taskId: task.id,
        eventType: 'message',
        payloadJson: {
          role: m.role,
          text: m.text,
          ...(m.phase ? { phase: m.phase } : {}),
          syncedFromLocal: true,
        },
        createdAt,
      });
    }

    await this.db
      .update(tasks)
      .set({ updatedAt: new Date() })
      .where(eq(tasks.id, task.id));

    return toInsert.length;
  }

  setQuotaService(quotaService: QuotaService): void {
    this.quotaService = quotaService;
  }

  setLearningService(learningService: LearningAndEvolutionService | null | undefined): void {
    this.learningService = learningService ?? null;
  }

  async refreshCodexQuotasFromHosts(): Promise<void> {
    if (!this.quotaService) return;
    const onlineHostIds = this.hub.getOnlineHostIds();
    for (const hostId of onlineHostIds) {
      try {
        const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
        if (!hostRow || hostRow.revokedAt) continue;

        const recentCodex = await this.db
          .select()
          .from(externalSessions)
          .where(and(eq(externalSessions.hostId, hostId), eq(externalSessions.harness, 'codex')))
          .orderBy(desc(externalSessions.updatedAtExt))
          .limit(3);
        if (recentCodex.length === 0) continue;

        const dirCache = new Map<string, HostFileEntry[]>();
        let freshest: ExtractedCodexRateLimits | null = null;
        await runWithConcurrency(recentCodex, 3, async (ext) => {
          const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
          const filePathStr = typeof summary.filePath === 'string' ? summary.filePath : '';
          if (isBinaryNonTextTranscriptPath(filePathStr)) return;
          const curUpdatedMs =
            ext.updatedAtExt instanceof Date
              ? ext.updatedAtExt.getTime()
              : Date.parse(String(ext.updatedAtExt)) || 0;
          const curSize =
            typeof summary.scannedFileSize === 'number'
              ? summary.scannedFileSize
              : typeof summary.lastFileSize === 'number'
                ? summary.lastFileSize
                : -1;
          const prevSampled = this.quotaSampledStateByExtId.get(ext.id);
          if (
            prevSampled &&
            !ext.activeWriting &&
            curSize >= 0 &&
            prevSampled.size === curSize &&
            prevSampled.updatedMs >= curUpdatedMs
          ) {
            return;
          }
          const readRes = await this.readExternalTranscript(ext, hostRow, dirCache, {
            maxBytes: 131_072,
            skipSidecar: true,
            skipHead: true,
          });
          if (readRes) {
            if (this.quotaSampledStateByExtId.size > 512) {
              const oldest = this.quotaSampledStateByExtId.keys().next().value;
              if (oldest) this.quotaSampledStateByExtId.delete(oldest);
            }
            this.quotaSampledStateByExtId.set(ext.id, {
              size: typeof readRes.size === 'number' ? readRes.size : curSize,
              updatedMs: curUpdatedMs,
            });
          }
          const rl = readRes?.liveState.codexRateLimits;
          if (rl && (!freshest || rl.sampledAtMs >= freshest.sampledAtMs)) {
            freshest = rl;
          }
        });

        if (freshest) {
          const snapshot = codexRateLimitsToQuotaSnapshot(freshest, 'local_transcript');
          if (snapshot) {
            await this.quotaService.upsertQuota(hostId, snapshot);
          }
        }
      } catch {
        // Best-effort refresh from local Codex transcripts
      }
    }
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'external.report') return;
    const body = (frame.payload ?? {}) as { items?: ExternalSessionSummary[] };
    const items = Array.isArray(body.items) ? body.items : [];
    await this.upsertItems(hostId, items);
  }

  async upsertItems(hostId: string, items: UpsertExternalItem[]): Promise<number> {
    const { upserted } = await this.upsertItemsWithStats(hostId, items);
    return upserted;
  }

  private async upsertItemsWithStats(
    hostId: string,
    items: UpsertExternalItem[],
  ): Promise<{ upserted: number; changed: boolean }> {
    const now = new Date();
    const dedupMap = new Map<
      string,
      {
        item: UpsertExternalItem;
        updatedMs: number;
      }
    >();

    for (const raw of items) {
      if (
        !raw?.externalId?.trim() ||
        isBogusDroidSettingsSidecar(raw.harness, raw.externalId) ||
        isBogusAntigravitySidecar(raw.harness, raw.filePath) ||
        isOrphanCodexIndexSummary(raw.harness, raw.cwd, raw.filePath)
      ) {
        continue;
      }
      const key = `${raw.harness}::${raw.externalId.trim().toLowerCase()}`;
      if (this.knownSubagentKeys.has(`${hostId}::${key}`)) {
        continue;
      }
      const parsedMs = Date.parse(raw.updatedAt);
      const updatedMs = Number.isFinite(parsedMs) ? parsedMs : now.getTime();
      const prev = dedupMap.get(key);
      if (!prev) {
        dedupMap.set(key, {
          item: {
            ...raw,
            externalId: raw.externalId.trim(),
            cwd: raw.cwd?.trim() || '',
            filePath: raw.filePath?.trim() || '',
          },
          updatedMs,
        });
        continue;
      }

      const isNewer = updatedMs >= prev.updatedMs;
      const incomingAuthTitle = Boolean(raw.authoritativeTitle) && !isGenericExternalTitle(raw.title);
      const prevAuthTitle = Boolean(prev.item.authoritativeTitle) && !isGenericExternalTitle(prev.item.title);
      let nextTitle = prev.item.title;
      if (incomingAuthTitle) {
        nextTitle = raw.title;
      } else if (!prevAuthTitle) {
        if ((isNewer && !isGenericExternalTitle(raw.title)) || (isGenericExternalTitle(prev.item.title) && !isGenericExternalTitle(raw.title))) {
          nextTitle = raw.title;
        }
      }
      const nextCwd = isNewer
        ? raw.cwd?.trim() || prev.item.cwd || ''
        : prev.item.cwd || raw.cwd?.trim() || '';
      const nextFilePath = isNewer
        ? raw.filePath?.trim() || prev.item.filePath || ''
        : prev.item.filePath || raw.filePath?.trim() || '';
      const rawFileSize =
        typeof raw.fileSize === 'number' && Number.isFinite(raw.fileSize) && raw.fileSize > 0
          ? raw.fileSize
          : undefined;
      const prevFileSize =
        typeof prev.item.fileSize === 'number' && Number.isFinite(prev.item.fileSize) && prev.item.fileSize > 0
          ? prev.item.fileSize
          : undefined;
      const nextFileSize = isNewer ? (rawFileSize ?? prevFileSize) : (prevFileSize ?? rawFileSize);
      const nextActiveWriting = isNewer ? Boolean(raw.activeWriting) : Boolean(prev.item.activeWriting);

      dedupMap.set(key, {
        item: {
          ...prev.item,
          ...(isNewer ? { externalId: raw.externalId.trim(), updatedAt: raw.updatedAt } : {}),
          title: nextTitle,
          cwd: nextCwd,
          filePath: nextFilePath,
          ...(nextFileSize !== undefined ? { fileSize: nextFileSize } : {}),
          snippet: raw.snippet || prev.item.snippet,
          activeWriting: nextActiveWriting,
          authoritativeTitle: prevAuthTitle || incomingAuthTitle,
        },
        updatedMs: Math.max(prev.updatedMs, updatedMs),
      });
    }

    let upserted = 0;
    let changed = false;
    for (const { item, updatedMs } of dedupMap.values()) {
      const validUpdated = new Date(updatedMs);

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
        const curUpdatedMs =
          cur.updatedAtExt instanceof Date ? cur.updatedAtExt.getTime() : Date.parse(String(cur.updatedAtExt)) || 0;
        const nextUpdated =
          validUpdated.getTime() > curUpdatedMs
            ? validUpdated
            : cur.updatedAtExt instanceof Date
              ? cur.updatedAtExt
              : new Date(curUpdatedMs || now.getTime());
        let nextTitle = cur.title;
        if (!isGenericExternalTitle(item.title)) {
          if (item.authoritativeTitle || isGenericExternalTitle(cur.title) || validUpdated.getTime() >= curUpdatedMs) {
            nextTitle = item.title;
          }
        } else if (!cur.title?.trim()) {
          nextTitle = item.title;
        }
        const nextCwd = item.cwd?.trim() || cur.cwd || null;
        const nextActiveWriting =
          validUpdated.getTime() >= curUpdatedMs ? Boolean(item.activeWriting) : cur.activeWriting;
        const prevSummary = (cur.summaryJson ?? {}) as Record<string, unknown>;
        const reactivateSettledExt =
          prevSummary.lifecycleState === 'settled' &&
          validUpdated.getTime() > curUpdatedMs &&
          Boolean(item.activeWriting);
        const scannedFileSize =
          typeof item.fileSize === 'number' && Number.isFinite(item.fileSize) && item.fileSize > 0
            ? item.fileSize
            : undefined;
        const resolvedFilePath = item.filePath || (typeof prevSummary.filePath === 'string' ? prevSummary.filePath : '');
        const isBinaryStore = isBinaryNonTextTranscriptPath(resolvedFilePath);
        const nextSummary: Record<string, unknown> = {
          ...prevSummary,
          ...(reactivateSettledExt ? { lifecycleState: 'active' } : {}),
          ...(item.snippet ? { snippet: item.snippet } : {}),
          ...(item.filePath ? { filePath: item.filePath } : {}),
          ...(scannedFileSize !== undefined ? { scannedFileSize } : {}),
          ...(isBinaryStore
            ? {
                parserVersion: TRANSCRIPT_PARSER_VERSION,
                ...(scannedFileSize !== undefined ? { lastFileSize: scannedFileSize } : {}),
              }
            : {}),
        };
        if (
          nextTitle !== cur.title ||
          nextCwd !== cur.cwd ||
          nextActiveWriting !== cur.activeWriting ||
          nextUpdated.getTime() !== curUpdatedMs ||
          (item.filePath && item.filePath !== prevSummary.filePath)
        ) {
          changed = true;
        }
        await this.db
          .update(externalSessions)
          .set({
            title: nextTitle,
            cwd: nextCwd,
            updatedAtExt: nextUpdated,
            activeWriting: nextActiveWriting,
            summaryJson: nextSummary,
            syncedAt: now,
          })
          .where(eq(externalSessions.id, cur.id));
      } else {
        changed = true;
        const scannedFileSize =
          typeof item.fileSize === 'number' && Number.isFinite(item.fileSize) && item.fileSize > 0
            ? item.fileSize
            : undefined;
        const isBinaryStore = isBinaryNonTextTranscriptPath(item.filePath);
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
            ...(scannedFileSize !== undefined ? { scannedFileSize } : {}),
            ...(isBinaryStore
              ? {
                  parserVersion: TRANSCRIPT_PARSER_VERSION,
                  ...(scannedFileSize !== undefined ? { lastFileSize: scannedFileSize } : {}),
                }
              : {}),
          },
          syncedAt: now,
        });
      }
      upserted++;
    }
    return { upserted, changed };
  }

  private rememberSubagentKey(hostId: string, lowerRowKey: string): void {
    const full = `${hostId}::${lowerRowKey}`;
    if (this.knownSubagentKeys.size > 4096) {
      const oldest = this.knownSubagentKeys.values().next().value;
      if (oldest) this.knownSubagentKeys.delete(oldest);
    }
    this.knownSubagentKeys.add(full);
  }

  private getCachedChunk(
    extId: string,
    startOffset: number,
    endOffset: number,
  ): CachedTranscriptChunk | null {
    const key = `${extId}::${startOffset}::${endOffset}`;
    const hit = this.transcriptChunkCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > TRANSCRIPT_CACHE_TTL_MS) {
      this.transcriptChunkCache.delete(key);
      return null;
    }
    // Refresh LRU recency
    this.transcriptChunkCache.delete(key);
    this.transcriptChunkCache.set(key, hit);
    return hit;
  }

  private setCachedChunk(extId: string, chunk: CachedTranscriptChunk): void {
    const key = `${extId}::${chunk.startOffset}::${chunk.endOffset}`;
    this.transcriptChunkCache.delete(key);
    this.transcriptChunkCache.set(key, chunk);
    if (this.transcriptChunkCache.size > TRANSCRIPT_CACHE_MAX_ENTRIES) {
      const oldest = this.transcriptChunkCache.keys().next().value;
      if (oldest) this.transcriptChunkCache.delete(oldest);
    }
  }

  private getProbeState(
    extId: string,
    curSize: number | undefined,
    curUpdatedMs: number,
  ): ExternalProbeState | undefined {
    const st = this.probeStateByExtId.get(extId);
    if (!st) return undefined;
    const sizeChanged =
      curSize !== undefined && st.sizeAtState !== undefined && curSize !== st.sizeAtState;
    const timeAdvanced =
      curUpdatedMs > 0 && st.updatedMsAtState !== undefined && curUpdatedMs > st.updatedMsAtState;
    if (sizeChanged || timeAdvanced) {
      this.probeStateByExtId.delete(extId);
      return undefined;
    }
    return st;
  }

  private setProbeState(extId: string, state: ExternalProbeState): void {
    this.probeStateByExtId.delete(extId);
    this.probeStateByExtId.set(extId, state);
    if (this.probeStateByExtId.size > MAX_PROBE_STATE_ENTRIES) {
      const oldest = this.probeStateByExtId.keys().next().value;
      if (oldest) this.probeStateByExtId.delete(oldest);
    }
  }

  private recordProbeFailure(
    extId: string,
    curSize: number | undefined,
    curUpdatedMs: number,
    nowMs: number,
  ): void {
    const prev = this.probeStateByExtId.get(extId);
    const failCount = (prev?.failCount ?? 0) + 1;
    const backoffMs = Math.min(
      PROBE_FAIL_MAX_COOLDOWN_MS,
      PROBE_FAIL_BASE_COOLDOWN_MS * Math.pow(4, Math.min(failCount - 1, 3)),
    );
    this.setProbeState(extId, {
      failCount,
      cooldownUntilMs: nowMs + backoffMs,
      lastLegacyProbeAtMs: nowMs,
      sizeAtState: curSize,
      updatedMsAtState: curUpdatedMs,
    });
  }

  private recordProbeSuccess(
    extId: string,
    curSize: number | undefined,
    curUpdatedMs: number,
    nowMs: number,
  ): void {
    this.setProbeState(extId, {
      failCount: 0,
      cooldownUntilMs: 0,
      lastLegacyProbeAtMs: nowMs,
      sizeAtState: curSize,
      updatedMsAtState: curUpdatedMs,
    });
  }

  private async readExternalTranscript(
    ext: Pick<
      typeof externalSessions.$inferSelect,
      'id' | 'hostId' | 'harness' | 'externalId' | 'cwd' | 'updatedAtExt' | 'summaryJson'
    >,
    hostRow: typeof hosts.$inferSelect,
    dirCache?: Map<string, HostFileEntry[]>,
    opts?: { maxBytes?: number; endOffset?: number; skipSidecar?: boolean; skipHead?: boolean },
  ): Promise<{
    parsed: ParsedTranscript;
    liveState: TranscriptLiveState;
    size?: number;
    startOffset: number;
    endOffset: number;
    hasMoreBefore: boolean;
    truncatedByHost: boolean;
    relPath?: string;
    filePath?: string;
  } | null> {
    if (!this.hub.isHostOnline(ext.hostId)) return null;
    const summaryObj = (ext.summaryJson ?? {}) as Record<string, unknown>;
    const knownFilePath =
      typeof summaryObj.filePath === 'string' && summaryObj.filePath.trim()
        ? summaryObj.filePath.trim()
        : undefined;
    // Never issue external.read or git.worktree.read_file for binary SQLite/protobuf stores.
    if (isBinaryNonTextTranscriptPath(knownFilePath)) {
      return null;
    }
    const requestingRange = typeof opts?.endOffset === 'number' && opts.endOffset > 0;
    const hasRangeCap = this.hub.hasHostCapability(ext.hostId, 'external.read_range');

    // Path 1: Direct Host `external.read` RPC (cc-host v0.2.0+, zero 500-file directory cap!)
    if (this.hub.hasHostCapability(ext.hostId, 'external.read')) {
      const requestedMaxBytes =
        opts?.maxBytes ?? (hasRangeCap ? DEFAULT_CHUNK_READ_BYTES : OLD_HOST_MAX_READ_BYTES);
      try {
        const direct = await this.hub.requestHost<{
          path?: string;
          content?: string;
          headContent?: string;
          size?: number;
          binary?: boolean;
          truncated?: boolean;
          startOffset?: number;
          endOffset?: number;
          hasMoreBefore?: boolean;
        }>(
          ext.hostId,
          createWSFrame<ExternalReadCommand>('external.read', {
            harness: ext.harness as HarnessKind,
            externalId: ext.externalId,
            filePath: knownFilePath,
            maxBytes: requestedMaxBytes,
            ...(requestingRange ? { endOffset: Math.floor(opts!.endOffset!) } : {}),
            ...(opts?.skipHead ? { skipHead: true } : {}),
          }),
          10_000,
        );
        if (direct?.binary === true || isBinaryNonTextTranscriptPath(direct?.path)) {
          return null;
        }
        const supportsByteRange =
          typeof direct?.startOffset === 'number' && typeof direct?.endOffset === 'number';
        const hasContent =
          typeof direct?.content === 'string' &&
          (direct.content.length > 0 || (requestingRange && supportsByteRange));
        if (hasContent) {
          const contentStr = direct.content ?? '';
          const fileSize = typeof direct.size === 'number' ? direct.size : contentStr.length;
          const startOffset = supportsByteRange ? Math.max(0, Math.floor(direct.startOffset!)) : 0;
          const endOffset = supportsByteRange
            ? Math.max(startOffset, Math.floor(direct.endOffset!))
            : fileSize;
          const hasMoreBefore = supportsByteRange
            ? Boolean(direct.hasMoreBefore && startOffset > 0)
            : false;
          const truncatedByHost = !supportsByteRange && Boolean(direct.truncated);

          const parsed = parseExternalTranscript(ext.harness, contentStr, {
            idPrefix: `ext:${startOffset}`,
          });
          let headProvider: string | undefined;
          if (typeof direct.headContent === 'string' && direct.headContent.trim()) {
            const headMeta = extractTranscriptHeadMeta(ext.harness, direct.headContent);
            headProvider = headMeta.contextMeta.modelProvider;
            if (!parsed.inferredTitle && headMeta.inferredTitle) {
              parsed.inferredTitle = headMeta.inferredTitle;
            }
            if (!parsed.inferredCwd && headMeta.inferredCwd) {
              parsed.inferredCwd = headMeta.inferredCwd;
            }
            parsed.contextMeta = mergeExternalContextMeta(headMeta.contextMeta, parsed.contextMeta);
          }

          // The host supplies a separate metadata prefix for bounded reads.
          // Tail metadata may describe a later turn than the first token_count.
          const liveState = inspectTranscriptLiveState(ext.harness, contentStr, Date.now(), headProvider);
          const resolvedPath = direct.path || knownFilePath;
          if (
            !opts?.skipSidecar &&
            !requestingRange &&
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
            liveState,
            size: fileSize,
            startOffset,
            endOffset,
            hasMoreBefore,
            truncatedByHost,
            filePath: resolvedPath,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (/timed out|offline|disconnected|binary/i.test(msg)) {
          return null;
        }
        // Fall through to legacy git.worktree.read_file fallback unless range read was explicitly requested
      }
      if (requestingRange) {
        return null;
      }
    }

    if (requestingRange) {
      return null;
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
    } else if (ext.harness === 'dsh') {
      baseDir = joinHostPath(credDir, 'sessions', isWin);
    }

    const tryRead = async (
      relPath: string,
    ): Promise<{
      parsed: ParsedTranscript;
      liveState: TranscriptLiveState;
      size?: number;
      startOffset: number;
      endOffset: number;
      hasMoreBefore: boolean;
      truncatedByHost: boolean;
      relPath: string;
    } | null> => {
      if (isBinaryNonTextTranscriptPath(relPath)) return null;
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
          const parsed = parseExternalTranscript(ext.harness, res.content, { idPrefix: 'ext:0' });
          const liveState = inspectTranscriptLiveState(ext.harness, res.content);
          if (
            !opts?.skipSidecar &&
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
          const fileSize = typeof res.size === 'number' ? res.size : res.content.length;
          return {
            parsed,
            liveState,
            size: fileSize,
            startOffset: 0,
            endOffset: fileSize,
            hasMoreBefore: false,
            truncatedByHost: Boolean(res.truncated),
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

  private async discoverCodexFromHostFiles(
    hostId: string,
    hostRow: typeof hosts.$inferSelect,
  ): Promise<{
    items: UpsertExternalItem[];
    indexByLowerId: Map<string, CodexIndexMeta>;
    sizeByLowerId: Map<string, number>;
    walkedSessionsDir: boolean;
  }> {
    const empty = {
      items: [] as UpsertExternalItem[],
      indexByLowerId: new Map<string, CodexIndexMeta>(),
      sizeByLowerId: new Map<string, number>(),
      walkedSessionsDir: false,
    };
    if (!this.hub.isHostOnline(hostId)) return empty;

    const isWin = hostRow.os.toLowerCase().includes('win');
    const clisJson = Array.isArray(hostRow.clisJson) ? hostRow.clisJson : [];
    const codexCredDir = resolveCliCredentialDir('codex', clisJson, isWin);
    if (!codexCredDir) return empty;

    let topEntries: HostFileEntry[] = [];
    try {
      const listed = await this.hub.requestHost<HostFileEntry[]>(
        hostId,
        createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
          worktreePath: codexCredDir,
        }),
        2_500,
      );
      if (Array.isArray(listed)) topEntries = listed;
    } catch {
      return empty;
    }

    const hasSessionIndex = topEntries.some((e) => !e.isDir && e.path === 'session_index.jsonl');
    const hasSessionsDir = topEntries.some((e) => e.isDir && e.path === 'sessions');
    if (!hasSessionIndex && !hasSessionsDir) {
      return empty;
    }

    let indexByLowerId = new Map<string, CodexIndexMeta>();
    if (hasSessionIndex && this.hub.isHostOnline(hostId)) {
      try {
        const idxRes = await this.hub.requestHost<{ content?: string }>(
          hostId,
          createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
            worktreePath: codexCredDir,
            relPath: 'session_index.jsonl',
          }),
          8_000,
        );
        if (typeof idxRes?.content === 'string' && idxRes.content.length > 0) {
          indexByLowerId = parseCodexSessionIndexContent(idxRes.content);
        }
      } catch {
        // Proceed with rollout directory walk even if session_index.jsonl cannot be read
      }
    }

    const sizeByLowerId = new Map<string, number>();
    const items: UpsertExternalItem[] = [];
    const seenLowerIds = new Set<string>();
    let walkedSessionsDir = false;

    if (hasSessionsDir && this.hub.isHostOnline(hostId)) {
      const sessionsDir = joinHostPath(codexCredDir, 'sessions', isWin);
      const listSessionsSub = async (subPath?: string): Promise<HostFileEntry[]> => {
        if (!this.hub.isHostOnline(hostId)) return [];
        try {
          const res = await this.hub.requestHost<HostFileEntry[]>(
            hostId,
            createWSFrame<WorktreeFilesCommand>('git.worktree.files', {
              worktreePath: sessionsDir,
              subPath,
            }),
            8_000,
          );
          return Array.isArray(res) ? res : [];
        } catch {
          return [];
        }
      };

      const maxRollouts = 1000;
      const collectEntries = (entries: HostFileEntry[]) => {
        for (const entry of entries) {
          if (items.length >= maxRollouts) break;
          if (!entry || entry.isDir || !entry.path.toLowerCase().endsWith('.jsonl')) continue;
          const lowerId = extractCodexExternalIdFromPath(entry.path);
          if (!lowerId || seenLowerIds.has(lowerId)) continue;
          seenLowerIds.add(lowerId);
          sizeByLowerId.set(lowerId, typeof entry.size === 'number' ? entry.size : 0);

          const idxMeta = indexByLowerId.get(lowerId);
          const externalId = idxMeta?.id || lowerId;
          const fallbackMs = extractFallbackRolloutMs(entry.path);
          const updMs = Math.max(idxMeta?.updatedAtMs ?? 0, fallbackMs);
          const fullFilePath = joinHostPath(sessionsDir, entry.path, isWin);
          const title = idxMeta?.title || `Codex Session ${externalId.slice(0, 8)}`;

          items.push({
            harness: 'codex',
            externalId,
            title,
            cwd: idxMeta?.cwd || '',
            updatedAt: new Date(updMs > 0 ? updMs : Date.now()).toISOString(),
            activeWriting: false,
            filePath: fullFilePath,
            authoritativeTitle: Boolean(idxMeta?.title && !isGenericExternalTitle(idxMeta.title)),
          });
        }
      };

      const rootEntries = await listSessionsSub(undefined);
      if (rootEntries.length > 0) {
        walkedSessionsDir = true;
        if (rootEntries.length < 500) {
          collectEntries(rootEntries);
        } else {
          const years = rootEntries
            .filter((e) => e.isDir && /^\d{4}$/.test(e.path))
            .map((e) => e.path)
            .sort((a, b) => b.localeCompare(a));

          for (const year of years) {
            if (items.length >= maxRollouts) break;
            const yearEntries = await listSessionsSub(year);
            if (yearEntries.length < 500) {
              collectEntries(yearEntries);
              continue;
            }
            const months = yearEntries
              .filter((e) => e.isDir && /^\d{4}\/\d{2}$/.test(e.path))
              .map((e) => e.path)
              .sort((a, b) => b.localeCompare(a));

            for (const month of months) {
              if (items.length >= maxRollouts) break;
              const monthEntries = await listSessionsSub(month);
              if (monthEntries.length < 500) {
                collectEntries(monthEntries);
                continue;
              }
              const days = monthEntries
                .filter((e) => e.isDir && /^\d{4}\/\d{2}\/\d{2}$/.test(e.path))
                .map((e) => e.path)
                .sort((a, b) => b.localeCompare(a));

              await runWithConcurrency(days, 6, async (dayPath) => {
                if (items.length >= maxRollouts) return;
                const dayEntries = await listSessionsSub(dayPath);
                collectEntries(dayEntries);
              });
            }
          }
        }
      }
    }

    return { items, indexByLowerId, sizeByLowerId, walkedSessionsDir };
  }

  /**
   * Automatically scans a connected host for:
   * 1. Local external CLI sessions (Claude / Codex / Droid / Antigravity)
   * 2. Local project workspaces under host.cloneRoot AND external session cwds
   * 3. Real titles + preview snippets + live turn-in-progress status
   */
  async discoverHostWorkspace(
    hostId: string,
    opts?: { skipProjects?: boolean; forceScan?: boolean },
  ): Promise<{ discoveredSessions: number; projectsDiscovered: number }> {
    const inFlight = this.discoveringHosts.get(hostId);
    if (inFlight) {
      return inFlight;
    }
    if (!this.hub.isHostOnline(hostId)) {
      throw new WorkspaceDiscoveryError(
        'host_offline',
        `宿主机 ${hostId} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
        { hostId },
      );
    }
    const work = this.runDiscoverHostWorkspace(hostId, opts).finally(() => {
      this.discoveringHosts.delete(hostId);
    });
    this.discoveringHosts.set(hostId, work);
    return work;
  }

  private classifyHostDiscoveryError(
    hostId: string,
    hostName: string | undefined,
    err: unknown,
  ): WorkspaceDiscoveryError {
    if (err instanceof WorkspaceDiscoveryError) {
      return err;
    }
    const hostLabel = hostName?.trim() || hostId;
    const raw = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim();
    const detail = raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
    if (!this.hub.isHostOnline(hostId) || /offline|disconnected|not connected/i.test(raw)) {
      return new WorkspaceDiscoveryError(
        'host_offline',
        `宿主机 ${hostLabel} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
        { hostId },
      );
    }
    if (/timed?\s*out|timeout/i.test(raw)) {
      return new WorkspaceDiscoveryError(
        'scan_timeout',
        `宿主机 ${hostLabel} 项目扫描超时${detail ? `（${detail}）` : ''}；请确认宿主机响应正常后重试`,
        { hostId },
      );
    }
    return new WorkspaceDiscoveryError(
      'scan_failed',
      `宿主机 ${hostLabel} 项目扫描失败${detail ? `：${detail}` : ''}；请检查宿主机连接后重试`,
      { hostId },
    );
  }

  private async runDiscoverHostWorkspace(
    hostId: string,
    opts?: { skipProjects?: boolean; forceScan?: boolean },
  ): Promise<{ discoveredSessions: number; projectsDiscovered: number }> {
    try {
      const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
      if (!hostRow || hostRow.revokedAt) {
        throw new WorkspaceDiscoveryError(
          'host_not_found',
          '未找到目标宿主机，可能已被移除或撤销授权；请刷新宿主机列表后重试',
          { hostId },
        );
      }

      const isWin = hostRow.os.toLowerCase().includes('win');
      const clisJson = Array.isArray(hostRow.clisJson) ? hostRow.clisJson : [];
      const homeDir = inferHomeDirFromClis(clisJson, isWin);
      const cloneRoot = hostRow.cloneRoot?.trim() || null;

      // 1. Scan external CLI sessions via host RPC AND direct Codex file/index discovery
      //    (recovers renamed titles, unindexed rollout files, and sessions beyond legacy 200-item caps)
      let discoveredSessions = 0;
      let stateChanged = false;
      let scanSucceeded = false;
      let scanUnchanged = false;
      let scannedItems: UpsertExternalItem[] = [];
      let directCodex: Awaited<ReturnType<ExternalSessionService['discoverCodexFromHostFiles']>> = {
        items: [],
        indexByLowerId: new Map(),
        sizeByLowerId: new Map(),
        walkedSessionsDir: false,
      };
      const hasScanMetaCap = this.hub.hasHostCapability(hostId, 'external.scan_meta');

      if (!this.hub.isHostOnline(hostId)) {
        throw new WorkspaceDiscoveryError(
          'host_offline',
          `宿主机 ${hostRow.name} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
          { hostId },
        );
      }
      {
        const useDirectCodexWalk = isLegacyCodexScannerVersion(hostRow.version);
        const prevFingerprint =
          hasScanMetaCap && !opts?.forceScan ? this.lastScanFingerprintByHost.get(hostId) : undefined;
        let scanError: unknown = null;
        const [scanRes, codexRes] = await Promise.all([
          this.hub
            .requestHost<{ items?: ExternalSessionSummary[]; unchanged?: boolean; fingerprint?: string }>(
              hostId,
              createWSFrame<ExternalScanCommand>(
                'external.scan',
                prevFingerprint ? { ifNoneMatch: prevFingerprint } : {},
              ),
              10_000,
            )
            .catch((err) => {
              scanError = err;
              return null;
            }),
          useDirectCodexWalk
            ? this.discoverCodexFromHostFiles(hostId, hostRow).catch(() => directCodex)
            : Promise.resolve(directCodex),
        ]);
        directCodex = codexRes;
        if (!scanRes) {
          throw this.classifyHostDiscoveryError(hostId, hostRow.name, scanError);
        }
        if (typeof scanRes.fingerprint === 'string' && scanRes.fingerprint.trim()) {
          this.lastScanFingerprintByHost.set(hostId, scanRes.fingerprint.trim());
        }
        scanSucceeded = true;
        if (scanRes.unchanged === true && !directCodex.walkedSessionsDir) {
          scanUnchanged = true;
        } else {
          scannedItems = Array.isArray(scanRes.items) ? scanRes.items : [];
        }
        const combinedItems: UpsertExternalItem[] = [...scannedItems, ...directCodex.items];
        if (!scanUnchanged && combinedItems.length > 0) {
          const upsertStats = await this.upsertItemsWithStats(hostId, combinedItems);
          discoveredSessions = upsertStats.upserted;
          if (upsertStats.changed) stateChanged = true;
        }
      }

      // Clean up legacy bogus Droid *.settings sidecars, orphan Codex session_index ghosts,
      // confirmed empty 0-message Droid "New Session" probe rows, and archived local sessions.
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
        if (extId) takenOverExtKeys.add(`${t.harness}::${extId.toLowerCase()}`);
      }

      const validCombinedItems = [...scannedItems, ...directCodex.items].filter(
        (it) =>
          !isBogusDroidSettingsSidecar(it.harness, it.externalId) &&
          !isBogusAntigravitySidecar(it.harness, it.filePath) &&
          !isOrphanCodexIndexSummary(it.harness, it.cwd, it.filePath),
      );
      const scannedKeySet = new Set(
        validCombinedItems.map((it) => `${it.harness}::${it.externalId.trim().toLowerCase()}`),
      );
      let minScannedMs = Infinity;
      for (const it of validCombinedItems) {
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
        const lowerRowKey = `${row.harness}::${row.externalId.trim().toLowerCase()}`;
        const isTakenOver =
          Boolean(typeof rowSummary.takenOverTaskId === 'string' && rowSummary.takenOverTaskId.trim()) ||
          takenOverExtKeys.has(lowerRowKey);

        if (
          isBogusDroidSettingsSidecar(row.harness, row.externalId) ||
          isBogusAntigravitySidecar(row.harness, filePathStr)
        ) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          stateChanged = true;
          continue;
        }
        if (!isTakenOver && isOrphanCodexIndexSummary(row.harness, row.cwd, filePathStr)) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          stateChanged = true;
          continue;
        }
        if (
          !isTakenOver &&
          (isConfirmedEmptyDroidSummary(row.harness, row.title, row.activeWriting, rowSummary) ||
            isConfirmedEmptyAntigravitySummary(row.harness, row.title, row.cwd, row.activeWriting, rowSummary))
        ) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          stateChanged = true;
          continue;
        }
        if (!isTakenOver && isConfirmedSubagentSummary(rowSummary)) {
          this.rememberSubagentKey(hostId, lowerRowKey);
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          stateChanged = true;
          continue;
        }
        const rowUpdatedMs =
          row.updatedAtExt instanceof Date ? row.updatedAtExt.getTime() : Date.parse(String(row.updatedAtExt)) || 0;
        const canPruneCodex =
          row.harness === 'codex' && directCodex.walkedSessionsDir && directCodex.items.length < 1000;
        const hostScanCap = isLegacyCodexScannerVersion(hostRow.version) ? 200 : 1000;
        if (
          !scanUnchanged &&
          !isTakenOver &&
          (scanSucceeded || directCodex.walkedSessionsDir) &&
          scannedKeySet.size > 0 &&
          !scannedKeySet.has(lowerRowKey) &&
          (canPruneCodex ||
            (scanSucceeded && scannedItems.length < hostScanCap) ||
            (minScannedMs > 0 && rowUpdatedMs > minScannedMs))
        ) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, row.id));
          stateChanged = true;
          continue;
        }
        keptHostRows.push(row);
      }

      if (scanUnchanged) {
        discoveredSessions = keptHostRows.length;
      }

      // 2. Bounded parallel live transcript enrichment & turn-lifecycle status probing
      const hostExternalRows = keptHostRows;
      const dirCache = new Map<string, HostFileEntry[]>();
      const nowMs = Date.now();

      const probeSet = new Map<
        string,
        {
          ext: (typeof hostExternalRows)[number];
          fullPreview: boolean;
          curSize?: number;
          curUpdatedMs: number;
        }
      >();
      const addProbe = (
        ext: (typeof hostExternalRows)[number],
        fullPreview: boolean,
        curSize: number | undefined,
        curUpdatedMs: number,
      ) => {
        const prev = probeSet.get(ext.id);
        if (!prev) {
          probeSet.set(ext.id, { ext, fullPreview, curSize, curUpdatedMs });
        } else if (fullPreview && !prev.fullPreview) {
          prev.fullPreview = true;
        }
      };

      const resolveKnownSize = (
        ext: (typeof hostExternalRows)[number],
        summary: Record<string, unknown>,
      ): number | undefined => {
        const lowerId = ext.externalId.trim().toLowerCase();
        const dirSize = ext.harness === 'codex' ? directCodex.sizeByLowerId.get(lowerId) : undefined;
        if (typeof dirSize === 'number' && dirSize > 0) return dirSize;
        if (typeof summary.scannedFileSize === 'number' && summary.scannedFileSize > 0) {
          return summary.scannedFileSize;
        }
        return undefined;
      };

      // Category 1: sessions needing initial title/cwd/preview enrichment (bounded per cycle)
      let enrichCount = 0;
      for (const ext of hostExternalRows) {
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const filePathStr = typeof summary.filePath === 'string' ? summary.filePath : '';
        if (isBinaryNonTextTranscriptPath(filePathStr)) {
          continue;
        }
        const curSize = resolveKnownSize(ext, summary);
        const curUpdatedMs =
          ext.updatedAtExt instanceof Date ? ext.updatedAtExt.getTime() : Date.parse(String(ext.updatedAtExt)) || 0;
        const probeState = this.getProbeState(ext.id, curSize, curUpdatedMs);
        if (probeState && probeState.cooldownUntilMs > nowMs) {
          continue;
        }
        const isStaleParser =
          Number(summary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION ||
          (summary.permProbed !== true &&
            (ext.harness === 'codex' || ext.harness === 'claude' || ext.harness === 'droid'));
        const prevSize = typeof summary.lastFileSize === 'number' ? summary.lastFileSize : -1;
        const lastProbedUpdatedMs =
          typeof summary.lastProbedUpdatedMs === 'number' ? summary.lastProbedUpdatedMs : 0;
        const sizeUnchanged = curSize !== undefined && prevSize >= 0 && curSize === prevSize;
        const sizeChanged = curSize !== undefined && prevSize >= 0 && curSize !== prevSize;
        const alreadyProbedCurrentVersion =
          !isStaleParser &&
          !sizeChanged &&
          (sizeUnchanged || (lastProbedUpdatedMs > 0 && curUpdatedMs <= lastProbedUpdatedMs));
        if (alreadyProbedCurrentVersion) {
          continue;
        }
        const needsTitle = isGenericExternalTitle(ext.title);
        const needsCwd = !ext.cwd;
        const needsPreview =
          isStaleParser || !Array.isArray(summary.lastMessages) || summary.lastMessages.length === 0;
        if (needsTitle || needsCwd || needsPreview) {
          if (enrichCount < MAX_ENRICH_PROBES_PER_CYCLE) {
            addProbe(ext, true, curSize, curUpdatedMs);
            enrichCount++;
          }
        }
      }

      // Category 2 & 3: currently activeWriting, or file size / session_index / scan timestamp changed
      for (const ext of hostExternalRows) {
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const filePathStr = typeof summary.filePath === 'string' ? summary.filePath : '';
        if (isBinaryNonTextTranscriptPath(filePathStr)) {
          continue;
        }
        const lowerId = ext.externalId.trim().toLowerCase();
        const curUpdatedMs =
          ext.updatedAtExt instanceof Date ? ext.updatedAtExt.getTime() : Date.parse(String(ext.updatedAtExt)) || 0;
        const curSize = resolveKnownSize(ext, summary);
        const probeState = this.getProbeState(ext.id, curSize, curUpdatedMs);
        if (probeState && probeState.cooldownUntilMs > nowMs) {
          continue;
        }
        const prevSize = typeof summary.lastFileSize === 'number' ? summary.lastFileSize : -1;
        const lastProbedUpdatedMs =
          typeof summary.lastProbedUpdatedMs === 'number' ? summary.lastProbedUpdatedMs : 0;
        const idxMeta = ext.harness === 'codex' ? directCodex.indexByLowerId.get(lowerId) : undefined;
        const sizeChanged = curSize !== undefined && curSize !== prevSize;
        const timeAdvanced = lastProbedUpdatedMs > 0 && curUpdatedMs > lastProbedUpdatedMs;
        if (
          ext.activeWriting ||
          sizeChanged ||
          timeAdvanced ||
          (idxMeta && idxMeta.updatedAtMs > curUpdatedMs)
        ) {
          addProbe(ext, false, curSize, curUpdatedMs);
        }
      }

      // Category 4 & 5: Legacy fallback ONLY for older hosts without `external.scan_meta`
      // (modern v0.4.36+ hosts report live fileSize/updatedAt/activeWriting locally in external.scan).
      if (!hasScanMetaCap) {
        if (isWin) {
          let nonWorktreeCodexCount = 0;
          for (const ext of hostExternalRows) {
            if (ext.harness !== 'codex') continue;
            const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
            const filePathStr = typeof summary.filePath === 'string' ? summary.filePath : '';
            if (isBinaryNonTextTranscriptPath(filePathStr)) continue;
            const cwdNorm = ext.cwd ? normalizePathKey(ext.cwd, isWin) : '';
            if (!cwdNorm || !cwdNorm.includes('/.codex/worktrees/')) {
              const curSize = resolveKnownSize(ext, summary);
              const curUpdatedMs =
                ext.updatedAtExt instanceof Date
                  ? ext.updatedAtExt.getTime()
                  : Date.parse(String(ext.updatedAtExt)) || 0;
              const probeState = this.getProbeState(ext.id, curSize, curUpdatedMs);
              if (
                probeState &&
                (probeState.cooldownUntilMs > nowMs ||
                  nowMs - probeState.lastLegacyProbeAtMs < LEGACY_PROBE_COOLDOWN_MS)
              ) {
                continue;
              }
              if (nonWorktreeCodexCount < MAX_LEGACY_CODEX_PROBES_PER_CYCLE) {
                addProbe(ext, false, curSize, curUpdatedMs);
                nonWorktreeCodexCount++;
              }
            }
          }
        }

        let recentOtherCount = 0;
        for (const ext of hostExternalRows) {
          if (probeSet.has(ext.id)) continue;
          const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
          const filePathStr = typeof summary.filePath === 'string' ? summary.filePath : '';
          if (isBinaryNonTextTranscriptPath(filePathStr)) continue;
          const curSize = resolveKnownSize(ext, summary);
          const curUpdatedMs =
            ext.updatedAtExt instanceof Date
              ? ext.updatedAtExt.getTime()
              : Date.parse(String(ext.updatedAtExt)) || 0;
          const probeState = this.getProbeState(ext.id, curSize, curUpdatedMs);
          if (
            probeState &&
            (probeState.cooldownUntilMs > nowMs ||
              nowMs - probeState.lastLegacyProbeAtMs < LEGACY_PROBE_COOLDOWN_MS)
          ) {
            continue;
          }
          if (recentOtherCount >= MAX_LEGACY_RECENT_PROBES_PER_CYCLE) break;
          addProbe(ext, false, curSize, curUpdatedMs);
          recentOtherCount++;
        }
      }

      const deletedIds = new Set<string>();
      const probeEntries = Array.from(probeSet.values());
      let freshestCodexRateLimits: ExtractedCodexRateLimits | null = null;
      await runWithConcurrency(probeEntries, MAX_PROBE_CONCURRENCY, async ({ ext, fullPreview, curSize, curUpdatedMs }) => {
        if (!this.hub.isHostOnline(hostId)) return;
        const summary = (ext.summaryJson ?? {}) as Record<string, unknown>;
        const needsTitle = isGenericExternalTitle(ext.title);
        const needsCwd = !ext.cwd;
        const isStaleParser =
          Number(summary.parserVersion ?? 0) < TRANSCRIPT_PARSER_VERSION ||
          (summary.permProbed !== true &&
            (ext.harness === 'codex' || ext.harness === 'claude' || ext.harness === 'droid'));
        const prevSize = typeof summary.lastFileSize === 'number' ? summary.lastFileSize : -1;
        const lastProbedUpdatedMs =
          typeof summary.lastProbedUpdatedMs === 'number' ? summary.lastProbedUpdatedMs : 0;
        const preReadSizeUnchanged = curSize !== undefined && prevSize >= 0 && curSize === prevSize;
        const preReadSizeChanged = curSize !== undefined && prevSize >= 0 && curSize !== prevSize;
        const alreadyProbedCurrentVersion =
          !isStaleParser &&
          !preReadSizeChanged &&
          (preReadSizeUnchanged || (lastProbedUpdatedMs > 0 && curUpdatedMs <= lastProbedUpdatedMs));
        const needsPreview =
          isStaleParser || !Array.isArray(summary.lastMessages) || summary.lastMessages.length === 0;
        const wantFull = fullPreview || (!alreadyProbedCurrentVersion && (needsTitle || needsCwd || needsPreview));

        const readRes = await this.readExternalTranscript(ext, hostRow, dirCache, {
          maxBytes: wantFull ? undefined : 98_304,
          skipSidecar: !wantFull,
          skipHead: !wantFull,
        });
        if (!readRes) {
          this.recordProbeFailure(ext.id, curSize, curUpdatedMs, Date.now());
          if (isStaleParser && Array.isArray(summary.lastMessages) && summary.lastMessages.length > 0) {
            const cleaned = sanitizeCachedMessages(summary.lastMessages as ExternalPreviewMessage[]);
            await this.db
              .update(externalSessions)
              .set({
                summaryJson: {
                  ...summary,
                  parserVersion: TRANSCRIPT_PARSER_VERSION,
                  lastProbedUpdatedMs: curUpdatedMs || Date.now(),
                  contextMeta: {
                    ...((summary.contextMeta as Record<string, unknown>) ?? {}),
                    ...cleaned.contextMeta,
                  },
                  lastMessages: cleaned.messages,
                },
              })
              .where(eq(externalSessions.id, ext.id));
          }
          return;
        }
        const { parsed, liveState, size, relPath, filePath } = readRes;
        this.recordProbeSuccess(
          ext.id,
          typeof size === 'number' ? size : curSize,
          curUpdatedMs,
          Date.now(),
        );
        if (ext.harness === 'codex' && liveState.codexRateLimits) {
          if (
            !freshestCodexRateLimits ||
            liveState.codexRateLimits.sampledAtMs >= freshestCodexRateLimits.sampledAtMs
          ) {
            freshestCodexRateLimits = liveState.codexRateLimits;
          }
        }
        const lowerId = ext.externalId.trim().toLowerCase();
        const lowerRowKey = `${ext.harness}::${lowerId}`;
        const isTakenOver =
          Boolean(typeof summary.takenOverTaskId === 'string' && summary.takenOverTaskId.trim()) ||
          takenOverExtKeys.has(lowerRowKey);
        const idxMeta = ext.harness === 'codex' ? directCodex.indexByLowerId.get(lowerId) : undefined;

        // Prune spawned Codex / Claude / DSH subagent & internal background worker sessions
        if (!isTakenOver && parsed.contextMeta.isSubagent) {
          this.rememberSubagentKey(hostId, lowerRowKey);
          await this.db.delete(externalSessions).where(eq(externalSessions.id, ext.id));
          deletedIds.add(ext.id);
          stateChanged = true;
          return;
        }

        let nextTitle = ext.title;
        if (idxMeta?.title && !isGenericExternalTitle(idxMeta.title)) {
          nextTitle = idxMeta.title;
        } else if (needsTitle && parsed.inferredTitle) {
          nextTitle = parsed.inferredTitle;
        }
        const nextCwd = (needsCwd && parsed.inferredCwd ? parsed.inferredCwd : ext.cwd) || idxMeta?.cwd || null;
        const nextActiveWriting = liveState.turnInProgress ?? ext.activeWriting;

        // Prune empty 0-message Factory Droid "New Session" and Antigravity SQLite probe rows
        if (
          wantFull &&
          !isTakenOver &&
          (isEmptyDroidProbeSession(ext.harness, nextTitle, parsed.messages.length, nextActiveWriting) ||
            isEmptyAntigravityProbeSession(
              ext.harness,
              nextTitle,
              nextCwd,
              parsed.messages.length,
              nextActiveWriting,
              size,
            ))
        ) {
          await this.db.delete(externalSessions).where(eq(externalSessions.id, ext.id));
          deletedIds.add(ext.id);
          stateChanged = true;
          return;
        }

        const lastMsgDate = latestMessageTimestamp(parsed.messages);
        const bestUpdatedMs = Math.max(
          curUpdatedMs,
          idxMeta?.updatedAtMs ?? 0,
          liveState.lastEventAt?.getTime() ?? 0,
          lastMsgDate?.getTime() ?? 0,
        );
        const nextUpdatedAtExt =
          bestUpdatedMs > curUpdatedMs ? new Date(bestUpdatedMs) : ext.updatedAtExt;

        const nextFileSize =
          typeof size === 'number'
            ? size
            : directCodex.sizeByLowerId.get(lowerId) ??
              (typeof summary.scannedFileSize === 'number' ? summary.scannedFileSize : undefined) ??
              (typeof summary.lastFileSize === 'number' ? summary.lastFileSize : undefined);

        const metaChanged =
          nextTitle !== ext.title ||
          nextCwd !== ext.cwd ||
          nextActiveWriting !== ext.activeWriting ||
          bestUpdatedMs > curUpdatedMs;
        const sizeChanged =
          typeof nextFileSize === 'number' && nextFileSize !== summary.lastFileSize;
        const probedWatermarkChanged =
          bestUpdatedMs > 0 && bestUpdatedMs > lastProbedUpdatedMs;
        const cachedLatestMs = latestCachedMessageTimestampMs(summary.lastMessages);
        const tailCacheBehind =
          parsed.messages.length > 0 &&
          lastMsgDate !== null &&
          (cachedLatestMs === null || lastMsgDate.getTime() > cachedLatestMs + 1000);

        if (!wantFull && !metaChanged && !sizeChanged && !tailCacheBehind && !probedWatermarkChanged) {
          return;
        }
        if (metaChanged) {
          stateChanged = true;
        }

        const shouldRefreshTailCache =
          wantFull ||
          ((sizeChanged || bestUpdatedMs > curUpdatedMs || tailCacheBehind || nextActiveWriting) &&
            parsed.messages.length > 0);
        const cachedMessages = wantFull
          ? parsed.messages.slice(-CACHED_OFFLINE_MESSAGE_CAP).map((m) => toCachedExternalMessage(m))
          : shouldRefreshTailCache
            ? mergeCachedExternalTailMessages(summary.lastMessages, parsed.messages)
            : (summary.lastMessages as unknown[] | undefined);
        const firstUser = parsed.messages.find((m) => m.role === 'user');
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
            activeWriting: nextActiveWriting,
            summaryJson: {
              ...summary,
              ...(wantFull
                ? {
                    parserVersion: TRANSCRIPT_PARSER_VERSION,
                    permProbed: true,
                    contextMeta: mergeExternalContextMeta(
                      summary.contextMeta as ExternalContextMeta | undefined,
                      parsed.contextMeta,
                    ),
                    lastMessages: cachedMessages ?? [],
                  }
                : shouldRefreshTailCache
                  ? {
                      contextMeta: mergeExternalContextMeta(
                        summary.contextMeta as ExternalContextMeta | undefined,
                        parsed.contextMeta,
                      ),
                      lastMessages: cachedMessages ?? [],
                    }
                  : {}),
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              ...(filePath ? { filePath } : {}),
              ...(typeof nextFileSize === 'number' ? { lastFileSize: nextFileSize } : {}),
              ...(bestUpdatedMs > 0 ? { lastProbedUpdatedMs: bestUpdatedMs } : {}),
            },
          })
          .where(eq(externalSessions.id, ext.id));
        ext.title = nextTitle;
        ext.cwd = nextCwd;
        ext.updatedAtExt = nextUpdatedAtExt;
        ext.activeWriting = nextActiveWriting;
      });

      if (freshestCodexRateLimits && this.quotaService) {
        const snapshot = codexRateLimitsToQuotaSnapshot(freshestCodexRateLimits, 'local_transcript');
        if (snapshot) {
          await this.quotaService.upsertQuota(hostId, snapshot).catch(() => {});
        }
      }

      const activeExternalRows =
        deletedIds.size > 0
          ? hostExternalRows.filter((row) => !deletedIds.has(row.id))
          : hostExternalRows;

      let projectsDiscovered = 0;
      if (!opts?.skipProjects) {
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

        for (const ext of activeExternalRows) {
          if (ext.cwd && ext.cwd.trim()) {
            addCandidate(ext.cwd.trim());
          }
        }

        // Also discover registered DeepSeek Harness (dsh) workspaces from <DSH_HOME>/storages/workspace.json
        const dshCredDir = resolveCliCredentialDir('dsh', clisJson, isWin);
        if (dshCredDir && this.hub.isHostOnline(hostId)) {
          try {
            const wsRes = await this.hub.requestHost<{ content?: string }>(
              hostId,
              createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
                worktreePath: joinHostPath(dshCredDir, 'storages', isWin),
                relPath: 'workspace.json',
              }),
              4_000,
            );
            if (typeof wsRes?.content === 'string' && wsRes.content.trim()) {
              for (const ws of parseDshWorkspacesJson(wsRes.content)) {
                addCandidate(ws.path, ws.title);
              }
            }
          } catch {
            // ~/.dsh/storages/workspace.json may not exist if user only uses DSH CLI
          }
        }

        // 4. Deduplicate against existing projects for this host and insert newly discovered ones
        const existingProjects = await this.db
          .select()
          .from(projects)
          .where(eq(projects.hostId, hostId));
        const existingKeys = new Set(existingProjects.map((p) => normalizePathKey(p.repoPath, isWin)));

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
          void this.learningService?.autoBootstrapProjectIfNeeded(projId, 'system:project-discovery').catch(() => {});
          projectsDiscovered++;
        }
      }

      this.lastPollCompletedAtByHost.set(hostId, Date.now());
      this.hostHasActiveWriting.set(
        hostId,
        activeExternalRows.some((row) => Boolean(row.activeWriting)),
      );

      if (stateChanged || projectsDiscovered > 0) {
        this.hub.broadcastToClients(
          createWSFrame('task.updated', {
            hostId,
            source: opts?.skipProjects ? 'external_sessions_synced' : 'workspace_discovered',
            discoveredSessions,
            projectsDiscovered,
          }),
        );
      }

      return { discoveredSessions, projectsDiscovered };
    } catch (err) {
      throw this.classifyHostDiscoveryError(hostId, undefined, err);
    }
  }

  async syncAllOnlineHosts(targetHostId?: string): Promise<SyncAllOnlineHostsResult> {
    if (targetHostId) {
      const [host] = await this.db.select().from(hosts).where(eq(hosts.id, targetHostId)).limit(1);
      if (!host || host.revokedAt) {
        const err = new WorkspaceDiscoveryError(
          host ? 'host_revoked' : 'host_not_found',
          host
            ? `宿主机 ${host.name} 已被撤销授权，无法执行项目扫描`
            : '未找到目标宿主机，可能已被移除或撤销授权；请刷新宿主机列表后重试',
          { hostId: targetHostId },
        );
        const failure = hostSyncFailureOf(err, targetHostId, host?.name ?? null);
        return {
          ok: false,
          syncedHosts: 0,
          totalDiscovered: 0,
          projectsDiscovered: 0,
          error: err.message,
          code: err.code,
          status: err.status,
          retryable: err.retryable,
          failures: [failure],
        };
      }
      if (!this.hub.isHostOnline(host.id)) {
        const err = new WorkspaceDiscoveryError(
          'host_offline',
          `宿主机 ${host.name} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
          { hostId: host.id },
        );
        const failure = hostSyncFailureOf(err, host.id, host.name);
        return {
          ok: false,
          syncedHosts: 0,
          totalDiscovered: 0,
          projectsDiscovered: 0,
          error: err.message,
          code: err.code,
          status: err.status,
          retryable: err.retryable,
          failures: [failure],
        };
      }
      try {
        const res = await this.discoverHostWorkspace(host.id);
        return {
          ok: true,
          syncedHosts: 1,
          totalDiscovered: res.discoveredSessions,
          projectsDiscovered: res.projectsDiscovered,
        };
      } catch (err) {
        const classified = this.classifyHostDiscoveryError(host.id, host.name, err);
        const failure = hostSyncFailureOf(classified, host.id, host.name);
        return {
          ok: false,
          syncedHosts: 0,
          totalDiscovered: 0,
          projectsDiscovered: 0,
          error: classified.message,
          code: classified.code,
          status: classified.status,
          retryable: classified.retryable,
          failures: [failure],
        };
      }
    }

    const allHosts = await this.db.select().from(hosts);
    const activeHosts = allHosts.filter((h) => !h.revokedAt);
    let syncedHosts = 0;
    let totalDiscovered = 0;
    let projectsDiscovered = 0;
    const failures: HostSyncFailure[] = [];

    for (const h of activeHosts) {
      if (!this.hub.isHostOnline(h.id)) {
        const offlineErr = new WorkspaceDiscoveryError(
          'host_offline',
          `宿主机 ${h.name} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
          { hostId: h.id },
        );
        failures.push(hostSyncFailureOf(offlineErr, h.id, h.name));
        continue;
      }
      try {
        const res = await this.discoverHostWorkspace(h.id, { forceScan: true });
        totalDiscovered += res.discoveredSessions;
        projectsDiscovered += res.projectsDiscovered;
        syncedHosts++;
      } catch (err) {
        const classified = this.classifyHostDiscoveryError(h.id, h.name, err);
        failures.push(hostSyncFailureOf(classified, h.id, h.name));
      }
    }

    if (syncedHosts > 0) {
      return {
        ok: true,
        syncedHosts,
        totalDiscovered,
        projectsDiscovered,
        ...(failures.length > 0 ? { failures } : {}),
      };
    }
    if (activeHosts.length === 0) {
      return { ok: true, syncedHosts: 0, totalDiscovered: 0, projectsDiscovered: 0 };
    }

    const offlineCount = failures.filter((f) => f.code === 'host_offline').length;
    if (offlineCount === activeHosts.length) {
      return {
        ok: false,
        syncedHosts: 0,
        totalDiscovered: 0,
        projectsDiscovered: 0,
        code: 'host_offline',
        status: 503,
        retryable: true,
        error:
          activeHosts.length === 1
            ? `宿主机 ${activeHosts[0]!.name} 当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`
            : `全部 ${activeHosts.length} 台宿主机当前离线，无法执行项目扫描；请等待宿主机重新上线后重试`,
        failures,
      };
    }
    const primary =
      failures.find((f) => f.code === 'scan_timeout') ??
      failures.find((f) => f.code === 'scan_failed') ??
      failures[0]!;
    const extra = failures.length > 1 ? `（另有 ${failures.length - 1} 台宿主机扫描失败或离线）` : '';
    return {
      ok: false,
      syncedHosts: 0,
      totalDiscovered: 0,
      projectsDiscovered: 0,
      code: primary.code,
      status: primary.status,
      retryable: primary.retryable,
      error: `${primary.error}${extra}`,
      failures,
    };
  }

  private sliceBackwardPageFromChunk(
    chunk: CachedTranscriptChunk,
    endExclusiveIdx: number,
    limit: number,
  ): {
    messages: ExternalPreviewMessage[];
    hasMore: boolean;
    nextCursor: string | null;
    historyTruncatedByHost: boolean;
  } {
    const safeEnd = Math.max(0, Math.min(chunk.messages.length, Math.floor(endExclusiveIdx)));
    const sliceStart = Math.max(0, safeEnd - limit);
    const page = chunk.messages.slice(sliceStart, safeEnd);
    if (sliceStart > 0) {
      return {
        messages: page,
        hasMore: true,
        nextCursor: formatChunkCursor(chunk.startOffset, chunk.endOffset, sliceStart),
        historyTruncatedByHost: chunk.truncatedByHost,
      };
    }
    if (chunk.hasMoreBefore && chunk.startOffset > 0) {
      return {
        messages: page,
        hasMore: true,
        nextCursor: formatByteCursor(chunk.startOffset),
        historyTruncatedByHost: chunk.truncatedByHost,
      };
    }
    return {
      messages: page,
      hasMore: false,
      nextCursor: null,
      historyTruncatedByHost: chunk.truncatedByHost,
    };
  }

  private async fetchOlderByteChunk(
    ext: Pick<
      typeof externalSessions.$inferSelect,
      'id' | 'hostId' | 'harness' | 'externalId' | 'cwd' | 'updatedAtExt' | 'summaryJson'
    >,
    hostRow: typeof hosts.$inferSelect,
    initialEndOffset: number,
    opts?: { maxBytes?: number },
  ): Promise<CachedTranscriptChunk | null> {
    let curEndOffset = Math.max(0, Math.floor(initialEndOffset));
    let lastChunk: CachedTranscriptChunk | null = null;

    for (let hop = 0; hop < MAX_EMPTY_CHUNK_HOPS && curEndOffset > 0; hop++) {
      const readRes = await this.readExternalTranscript(ext, hostRow, undefined, {
        endOffset: curEndOffset,
        maxBytes: opts?.maxBytes,
        skipSidecar: true,
      });
      if (!readRes) break;

      const chunk: CachedTranscriptChunk = {
        messages: readRes.parsed.messages,
        startOffset: readRes.startOffset,
        endOffset: readRes.endOffset,
        fileSize: readRes.size ?? readRes.endOffset,
        hasMoreBefore: readRes.hasMoreBefore,
        truncatedByHost: readRes.truncatedByHost,
        cachedAt: Date.now(),
      };
      this.setCachedChunk(ext.id, chunk);
      lastChunk = chunk;

      if (chunk.messages.length > 0 || !chunk.hasMoreBefore || chunk.startOffset <= 0) {
        return chunk;
      }
      if (chunk.startOffset >= curEndOffset) {
        const stepBack = Math.max(65_536, opts?.maxBytes ?? DEFAULT_CHUNK_READ_BYTES);
        const forcedNext = Math.max(0, curEndOffset - stepBack);
        if (forcedNext >= curEndOffset) break;
        curEndOffset = forcedNext;
        continue;
      }
      curEndOffset = chunk.startOffset;
    }

    return lastChunk;
  }

  private async loadOlderMessagesByCursor(
    ext: Pick<
      typeof externalSessions.$inferSelect,
      'id' | 'hostId' | 'harness' | 'externalId' | 'cwd' | 'updatedAtExt' | 'summaryJson'
    >,
    hostRow: typeof hosts.$inferSelect | undefined,
    cursor: ParsedHistoryCursor,
    limit: number,
    offlineMessages: ExternalPreviewMessage[],
    opts?: { maxBytes?: number },
  ): Promise<{
    messages: ExternalPreviewMessage[];
    hasMore: boolean;
    nextCursor: string | null;
    totalMessages?: number;
    historyTruncatedByHost: boolean;
  }> {
    if (cursor.kind === 'offline') {
      const safeEnd = Math.max(0, Math.min(offlineMessages.length, cursor.index));
      const sliceStart = Math.max(0, safeEnd - limit);
      return {
        messages: offlineMessages.slice(sliceStart, safeEnd),
        hasMore: sliceStart > 0,
        nextCursor: sliceStart > 0 ? `o:${sliceStart}` : null,
        totalMessages: offlineMessages.length,
        historyTruncatedByHost: false,
      };
    }

    if (cursor.kind === 'chunk') {
      let chunk = this.getCachedChunk(ext.id, cursor.startOffset, cursor.endOffset);
      if (!chunk && hostRow && this.hub.isHostOnline(ext.hostId)) {
        const readRes = await this.readExternalTranscript(ext, hostRow, undefined, {
          ...(cursor.endOffset > 0 && this.hub.hasHostCapability(ext.hostId, 'external.read_range')
            ? { endOffset: cursor.endOffset }
            : {}),
          maxBytes: opts?.maxBytes,
          skipSidecar: true,
        });
        if (readRes) {
          chunk = {
            messages: readRes.parsed.messages,
            startOffset: readRes.startOffset,
            endOffset: readRes.endOffset,
            fileSize: readRes.size ?? readRes.endOffset,
            hasMoreBefore: readRes.hasMoreBefore,
            truncatedByHost: readRes.truncatedByHost,
            cachedAt: Date.now(),
          };
          this.setCachedChunk(ext.id, chunk);
        }
      }
      if (!chunk) {
        return {
          messages: [],
          hasMore: false,
          nextCursor: null,
          historyTruncatedByHost: false,
        };
      }
      if (cursor.index <= 0 && chunk.hasMoreBefore && chunk.startOffset > 0 && hostRow && this.hub.isHostOnline(ext.hostId)) {
        const prevChunk = await this.fetchOlderByteChunk(ext, hostRow, chunk.startOffset, opts);
        if (!prevChunk) {
          return {
            messages: [],
            hasMore: false,
            nextCursor: null,
            historyTruncatedByHost: chunk.truncatedByHost,
          };
        }
        const paged = this.sliceBackwardPageFromChunk(prevChunk, prevChunk.messages.length, limit);
        return {
          ...paged,
          ...(prevChunk.startOffset === 0 ? { totalMessages: prevChunk.messages.length } : {}),
        };
      }
      const paged = this.sliceBackwardPageFromChunk(chunk, cursor.index, limit);
      return {
        ...paged,
        ...(chunk.startOffset === 0 ? { totalMessages: chunk.messages.length } : {}),
      };
    }

    // cursor.kind === 'byte'
    if (!hostRow || !this.hub.isHostOnline(ext.hostId) || cursor.endOffset <= 0) {
      return {
        messages: [],
        hasMore: false,
        nextCursor: null,
        historyTruncatedByHost: false,
      };
    }
    const prevChunk = await this.fetchOlderByteChunk(ext, hostRow, cursor.endOffset, opts);
    if (!prevChunk) {
      return {
        messages: [],
        hasMore: false,
        nextCursor: null,
        historyTruncatedByHost: false,
      };
    }
    return this.sliceBackwardPageFromChunk(prevChunk, prevChunk.messages.length, limit);
  }

  async getSessionPreview(
    externalSessionId: string,
    opts?: { before?: string; limit?: number; maxBytes?: number },
  ): Promise<{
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
      detectedModel: string | null;
      detectedEffort: string | null;
      detectedPermissionLevel: PermissionLevel | null;
      syncedAt: string;
    };
    projectId: string | null;
    online: boolean;
    messages: ExternalPreviewMessage[];
    contextMeta: ExternalContextMeta;
    hasMore: boolean;
    nextCursor: string | null;
    totalMessages?: number;
    historyTruncatedByHost: boolean;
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
    const limit = clampPreviewLimit(opts?.limit, DEFAULT_PREVIEW_PAGE_LIMIT);
    const parsedCursor = parseHistoryCursor(opts?.before);

    let offlineMessages: ExternalPreviewMessage[] = Array.isArray(summary.lastMessages)
      ? (summary.lastMessages as ExternalPreviewMessage[])
      : [];
    let contextMeta: ExternalContextMeta =
      summary.contextMeta && typeof summary.contextMeta === 'object'
        ? (summary.contextMeta as ExternalContextMeta)
        : {};
    let currentTitle = ext.title;
    let currentCwd = ext.cwd;
    let currentUpdatedAtExt = ext.updatedAtExt;
    let currentActiveWriting = online && ext.activeWriting;

    let projectId: string | null = null;
    const resolveProjectId = async (cwd: string | null): Promise<string | null> => {
      if (!cwd) return null;
      const hostProjects = await this.db
        .select()
        .from(projects)
        .where(eq(projects.hostId, ext.hostId));
      return matchProjectForCwd(cwd, hostProjects, isWin)?.id ?? null;
    };

    const formatItem = () => ({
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
      activeWriting: currentActiveWriting,
      takenOverTaskId:
        typeof summary.takenOverTaskId === 'string' ? String(summary.takenOverTaskId) : null,
      snippet: typeof summary.snippet === 'string' ? String(summary.snippet) : null,
      detectedModel:
        typeof contextMeta.detectedModel === 'string' && contextMeta.detectedModel.trim()
          ? contextMeta.detectedModel.trim()
          : null,
      detectedEffort:
        typeof contextMeta.detectedEffort === 'string' && contextMeta.detectedEffort.trim()
          ? contextMeta.detectedEffort.trim()
          : null,
      detectedPermissionLevel: contextMeta.detectedPermissionLevel ?? null,
      syncedAt: ext.syncedAt instanceof Date ? ext.syncedAt.toISOString() : String(ext.syncedAt),
    });

    // Paged older-history request: serve from in-memory chunk cache or earlier byte range without mutating DB tail cache
    if (parsedCursor) {
      if (isStaleParser || offlineMessages.some((m) => m.role === 'system')) {
        const cleaned = sanitizeCachedMessages(offlineMessages);
        offlineMessages = cleaned.messages;
        contextMeta = mergeExternalContextMeta(contextMeta, cleaned.contextMeta);
      }
      const paged = await this.loadOlderMessagesByCursor(
        ext,
        hostRow,
        parsedCursor,
        limit,
        offlineMessages,
        { maxBytes: opts?.maxBytes },
      );
      projectId = await resolveProjectId(currentCwd);
      return {
        item: formatItem(),
        projectId,
        online,
        messages: paged.messages,
        contextMeta,
        hasMore: paged.hasMore,
        nextCursor: paged.nextCursor,
        ...(paged.totalMessages !== undefined ? { totalMessages: paged.totalMessages } : {}),
        historyTruncatedByHost: paged.historyTruncatedByHost,
      };
    }

    let messages: ExternalPreviewMessage[] = offlineMessages;
    let hasMore = false;
    let nextCursor: string | null = null;
    let totalMessages: number | undefined = undefined;
    let historyTruncatedByHost = false;

    let refreshedFromHost = false;
    const knownPreviewFilePath = typeof summary.filePath === 'string' ? summary.filePath : null;
    if (online && hostRow && !isBinaryNonTextTranscriptPath(knownPreviewFilePath)) {
      const readRes = await this.readExternalTranscript(ext, hostRow, undefined, {
        maxBytes: opts?.maxBytes,
      });
      if (readRes) {
        refreshedFromHost = true;
        const {
          parsed,
          liveState,
          size,
          startOffset,
          endOffset,
          hasMoreBefore,
          truncatedByHost,
          relPath,
          filePath,
        } = readRes;
        let activeChunk: CachedTranscriptChunk = {
          messages: parsed.messages,
          startOffset,
          endOffset,
          fileSize: size ?? endOffset,
          hasMoreBefore,
          truncatedByHost,
          cachedAt: Date.now(),
        };
        this.setCachedChunk(ext.id, activeChunk);

        // If the tail byte window had 0 visible messages (e.g. only telemetry frames), step back automatically
        if (activeChunk.messages.length === 0 && activeChunk.hasMoreBefore && activeChunk.startOffset > 0) {
          const olderChunk = await this.fetchOlderByteChunk(ext, hostRow, activeChunk.startOffset, {
            maxBytes: opts?.maxBytes,
          });
          if (olderChunk) {
            activeChunk = olderChunk;
          }
        }

        const paged = this.sliceBackwardPageFromChunk(activeChunk, activeChunk.messages.length, limit);
        messages = paged.messages;
        hasMore = paged.hasMore;
        nextCursor = paged.nextCursor;
        historyTruncatedByHost = paged.historyTruncatedByHost;
        if (activeChunk.startOffset === 0 && !activeChunk.hasMoreBefore) {
          totalMessages = activeChunk.messages.length;
        }

        contextMeta = mergeExternalContextMeta(contextMeta, parsed.contextMeta);
        const nextTitle =
          isGenericExternalTitle(currentTitle) && parsed.inferredTitle
            ? parsed.inferredTitle
            : currentTitle;
        const nextCwd = !currentCwd && parsed.inferredCwd ? parsed.inferredCwd : currentCwd;
        const lastMsgDate = latestMessageTimestamp(activeChunk.messages);
        const curUpdMs =
          currentUpdatedAtExt instanceof Date
            ? currentUpdatedAtExt.getTime()
            : Date.parse(String(currentUpdatedAtExt)) || 0;
        const bestUpdMs = Math.max(
          curUpdMs,
          liveState.lastEventAt?.getTime() ?? 0,
          lastMsgDate?.getTime() ?? 0,
        );
        const nextUpdatedAtExt =
          bestUpdMs > curUpdMs ? new Date(bestUpdMs) : currentUpdatedAtExt;
        const nextActiveWriting = liveState.turnInProgress ?? ext.activeWriting;
        const cachedMessages = activeChunk.messages
          .slice(-CACHED_OFFLINE_MESSAGE_CAP)
          .map((m) => ({
            ...(m.id ? { id: m.id } : {}),
            role: m.role,
            text: m.text.length > 4000 ? `${m.text.slice(0, 4000)}…` : m.text,
            timestamp: m.timestamp,
            ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
            ...(m.toolMeta ? { toolMeta: m.toolMeta } : {}),
          }));
        const firstUser = activeChunk.messages.find((m) => m.role === 'user');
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
            activeWriting: nextActiveWriting,
            summaryJson: {
              ...summary,
              parserVersion: TRANSCRIPT_PARSER_VERSION,
              contextMeta,
              ...(nextSnippet ? { snippet: nextSnippet } : {}),
              ...(relPath ? { transcriptRelPath: relPath } : {}),
              ...(filePath ? { filePath } : {}),
              ...(typeof size === 'number' ? { lastFileSize: size } : {}),
              lastMessages: cachedMessages,
            },
          })
          .where(eq(externalSessions.id, ext.id));
        currentTitle = nextTitle;
        currentCwd = nextCwd;
        currentUpdatedAtExt = nextUpdatedAtExt;
        currentActiveWriting = nextActiveWriting;
      }
    }

    if (!refreshedFromHost) {
      if (isStaleParser || messages.some((m) => m.role === 'system')) {
        const cleaned = sanitizeCachedMessages(messages);
        messages = cleaned.messages;
        contextMeta = mergeExternalContextMeta(contextMeta, cleaned.contextMeta);
      }
      totalMessages = messages.length;
      if (messages.length > limit) {
        const sliceStart = messages.length - limit;
        messages = messages.slice(sliceStart);
        hasMore = true;
        nextCursor = `o:${sliceStart}`;
      }
    }

    projectId = await resolveProjectId(currentCwd);

    return {
      item: formatItem(),
      projectId,
      online,
      messages,
      contextMeta,
      hasMore,
      nextCursor,
      ...(totalMessages !== undefined ? { totalMessages } : {}),
      historyTruncatedByHost,
    };
  }

  canTaskHaveEarlierExternalHistory(task: TaskRow): boolean {
    const ref = (task.sourceRefJson ?? {}) as Record<string, unknown>;
    const extSessionId =
      typeof ref.externalSessionId === 'string' && ref.externalSessionId.trim()
        ? ref.externalSessionId.trim()
        : null;
    const extId =
      (typeof task.originExternalId === 'string' && task.originExternalId.trim()) ||
      (typeof ref.externalId === 'string' && ref.externalId.trim()) ||
      null;
    if (!extSessionId && !extId) return false;
    if (ref.importedHasMore === false) return false;
    if (!this.hub.isHostOnline(task.hostId)) return false;
    return true;
  }

  async getTaskPreTakeoverHistory(
    task: TaskRow,
    opts?: { before?: string; limit?: number; maxBytes?: number },
  ): Promise<{
    messages: ExternalPreviewMessage[];
    hasMore: boolean;
    nextCursor: string | null;
    historyTruncatedByHost: boolean;
  }> {
    const limit = clampPreviewLimit(opts?.limit, DEFAULT_PREVIEW_PAGE_LIMIT);
    const ref = (task.sourceRefJson ?? {}) as Record<string, unknown>;
    const extSessionId =
      typeof ref.externalSessionId === 'string' && ref.externalSessionId.trim()
        ? ref.externalSessionId.trim()
        : null;
    const originExternalId =
      (typeof task.originExternalId === 'string' && task.originExternalId.trim()) ||
      (typeof ref.externalId === 'string' && ref.externalId.trim()) ||
      null;
    if (!extSessionId && !originExternalId) {
      return { messages: [], hasMore: false, nextCursor: null, historyTruncatedByHost: false };
    }

    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, task.hostId)).limit(1);
    if (!hostRow || !this.hub.isHostOnline(task.hostId)) {
      return { messages: [], hasMore: false, nextCursor: null, historyTruncatedByHost: false };
    }

    let extRow: typeof externalSessions.$inferSelect | undefined;
    if (extSessionId) {
      [extRow] = await this.db
        .select()
        .from(externalSessions)
        .where(eq(externalSessions.id, extSessionId))
        .limit(1);
    }
    if (!extRow && originExternalId) {
      [extRow] = await this.db
        .select()
        .from(externalSessions)
        .where(
          and(
            eq(externalSessions.hostId, task.hostId),
            eq(externalSessions.harness, task.harness),
            eq(externalSessions.externalId, originExternalId),
          ),
        )
        .limit(1);
    }

    const extDescriptor: Pick<
      typeof externalSessions.$inferSelect,
      'id' | 'hostId' | 'harness' | 'externalId' | 'cwd' | 'updatedAtExt' | 'summaryJson'
    > = extRow ?? {
      id: extSessionId ?? `taskext_${task.id}`,
      hostId: task.hostId,
      harness: task.harness,
      externalId: originExternalId!,
      cwd: task.worktreePath,
      updatedAtExt: task.createdAt,
      summaryJson: {},
    };

    const rawBefore = opts?.before?.trim();
    if (rawBefore && rawBefore !== 'initial') {
      const parsedCursor = parseHistoryCursor(rawBefore);
      if (!parsedCursor) {
        return { messages: [], hasMore: false, nextCursor: null, historyTruncatedByHost: false };
      }
      const paged = await this.loadOlderMessagesByCursor(
        extDescriptor,
        hostRow,
        parsedCursor,
        limit,
        [],
        { maxBytes: opts?.maxBytes },
      );
      return {
        messages: paged.messages,
        hasMore: paged.hasMore,
        nextCursor: paged.nextCursor,
        historyTruncatedByHost: paged.historyTruncatedByHost,
      };
    }

    // Initial pre-takeover load: find the exact boundary right BEFORE sourceRef.importedMessages[0]
    // (or task takeover cutoff timestamp) so post-takeover turns are never duplicated.
    const existingImported: ExternalPreviewMessage[] = Array.isArray(ref.importedMessages)
      ? sanitizeCachedMessages(ref.importedMessages as ExternalPreviewMessage[]).messages
      : [];
    const anchorMsg = existingImported[0] ?? null;
    const cutoffIso =
      typeof ref.importedCutoffTimestamp === 'string' && ref.importedCutoffTimestamp.trim()
        ? ref.importedCutoffTimestamp.trim()
        : null;
    const taskCreatedMs =
      task.createdAt instanceof Date ? task.createdAt.getTime() : Date.parse(String(task.createdAt)) || 0;
    const cutoffMs = (cutoffIso ? Date.parse(cutoffIso) : NaN) || taskCreatedMs;
    const savedEndOffset =
      typeof ref.importedEndOffset === 'number' && Number.isFinite(ref.importedEndOffset) && ref.importedEndOffset > 0
        ? Math.floor(ref.importedEndOffset)
        : 0;

    let readEndOffset =
      savedEndOffset > 0 && this.hub.hasHostCapability(task.hostId, 'external.read_range')
        ? savedEndOffset
        : 0;

    for (let hop = 0; hop < MAX_EMPTY_CHUNK_HOPS; hop++) {
      const readRes = await this.readExternalTranscript(extDescriptor, hostRow, undefined, {
        ...(readEndOffset > 0 ? { endOffset: readEndOffset } : {}),
        maxBytes: opts?.maxBytes,
        skipSidecar: true,
      });
      if (!readRes) break;

      const chunk: CachedTranscriptChunk = {
        messages: readRes.parsed.messages,
        startOffset: readRes.startOffset,
        endOffset: readRes.endOffset,
        fileSize: readRes.size ?? readRes.endOffset,
        hasMoreBefore: readRes.hasMoreBefore,
        truncatedByHost: readRes.truncatedByHost,
        cachedAt: Date.now(),
      };
      this.setCachedChunk(extDescriptor.id, chunk);

      if (anchorMsg) {
        const anchorIdx = findImportedAnchorIndex(chunk.messages, anchorMsg, cutoffMs);
        if (anchorIdx > 0) {
          return this.sliceBackwardPageFromChunk(chunk, anchorIdx, limit);
        }
        if (anchorIdx === 0) {
          if (chunk.hasMoreBefore && chunk.startOffset > 0) {
            const prevChunk = await this.fetchOlderByteChunk(extDescriptor, hostRow, chunk.startOffset, {
              maxBytes: opts?.maxBytes,
            });
            if (!prevChunk) {
              return {
                messages: [],
                hasMore: false,
                nextCursor: null,
                historyTruncatedByHost: chunk.truncatedByHost,
              };
            }
            return this.sliceBackwardPageFromChunk(prevChunk, prevChunk.messages.length, limit);
          }
          return {
            messages: [],
            hasMore: false,
            nextCursor: null,
            historyTruncatedByHost: chunk.truncatedByHost,
          };
        }
      }

      // Check whether this chunk is entirely post-takeover (all timestamps > cutoffMs)
      const earliestTsInChunk = chunk.messages.reduce<number | null>((acc, m) => {
        const ms = m.timestamp ? Date.parse(m.timestamp) : NaN;
        if (!Number.isFinite(ms)) return acc;
        return acc === null || ms < acc ? ms : acc;
      }, null);

      if (
        cutoffMs > 0 &&
        earliestTsInChunk !== null &&
        earliestTsInChunk > cutoffMs + 10_000 &&
        chunk.hasMoreBefore &&
        chunk.startOffset > 0
      ) {
        if (readEndOffset > 0 && chunk.startOffset >= readEndOffset) break;
        readEndOffset = chunk.startOffset;
        continue;
      }

      // Fallback: filter messages at/before cutoffMs and exclude duplicates of existingImported
      let preCutoffEnd = chunk.messages.length;
      if (cutoffMs > 0) {
        while (preCutoffEnd > 0) {
          const m = chunk.messages[preCutoffEnd - 1];
          const ts = m?.timestamp ? Date.parse(m.timestamp) : NaN;
          if (Number.isFinite(ts) && ts > cutoffMs + 5_000) {
            preCutoffEnd--;
          } else {
            break;
          }
        }
      }
      const candidates = chunk.messages
        .slice(0, preCutoffEnd)
        .filter((m) => !existingImported.some((imp) => messagesRoughlyMatch(m, imp)));

      if (candidates.length > 0) {
        // Store filtered pre-takeover slice at its own deterministic endOffset cache key or slice directly
        const sliceStart = Math.max(0, candidates.length - limit);
        const page = candidates.slice(sliceStart);
        if (sliceStart > 0) {
          // Find index of page[0] inside raw chunk.messages so subsequent chunk cursor stays exact
          const rawFirstIdx = chunk.messages.findIndex((m) => m.id === page[0]!.id);
          return {
            messages: page,
            hasMore: rawFirstIdx > 0 || (chunk.hasMoreBefore && chunk.startOffset > 0),
            nextCursor:
              rawFirstIdx > 0
                ? formatChunkCursor(chunk.startOffset, chunk.endOffset, rawFirstIdx)
                : chunk.hasMoreBefore && chunk.startOffset > 0
                  ? formatByteCursor(chunk.startOffset)
                  : null,
            historyTruncatedByHost: chunk.truncatedByHost,
          };
        }
        return {
          messages: page,
          hasMore: chunk.hasMoreBefore && chunk.startOffset > 0,
          nextCursor: chunk.hasMoreBefore && chunk.startOffset > 0 ? formatByteCursor(chunk.startOffset) : null,
          historyTruncatedByHost: chunk.truncatedByHost,
        };
      }

      if (!chunk.hasMoreBefore || chunk.startOffset <= 0) {
        return {
          messages: [],
          hasMore: false,
          nextCursor: null,
          historyTruncatedByHost: chunk.truncatedByHost,
        };
      }
      if (readEndOffset > 0 && chunk.startOffset >= readEndOffset) break;
      readEndOffset = chunk.startOffset;
    }

    return { messages: [], hasMore: false, nextCursor: null, historyTruncatedByHost: false };
  }

  private async resolveFilePreviewRoots(ext: typeof externalSessions.$inferSelect): Promise<{
    relativeRoots: string[];
    allowedAbsoluteRoots: string[];
    userHomeDir: string | null;
    matchedProjectRepoPath: string | null;
    isWin: boolean;
  }> {
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const hostProjects = await this.db
      .select()
      .from(projects)
      .where(eq(projects.hostId, ext.hostId));
    const matchedProject = matchProjectForCwd(ext.cwd, hostProjects, isWin);

    const relativeRoots: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (target: string[], seenSet: Set<string>, candidate: string | null | undefined) => {
      if (!candidate || !candidate.trim()) return;
      const key = normalizePathKey(candidate, isWin);
      if (seenSet.has(key)) return;
      seenSet.add(key);
      target.push(candidate.trim());
    };
    pushUnique(relativeRoots, seen, ext.cwd);
    pushUnique(relativeRoots, seen, matchedProject?.repoPath);
    pushUnique(relativeRoots, seen, hostRow?.cloneRoot);

    const allowedAbsoluteRoots: string[] = [];
    const absSeen = new Set<string>(seen);
    for (const p of hostProjects) {
      pushUnique(allowedAbsoluteRoots, absSeen, p.repoPath);
    }
    pushUnique(allowedAbsoluteRoots, absSeen, resolveCodexWorktreesDir(hostRow?.clisJson, isWin));
    for (const mediaDir of resolveCliGeneratedMediaDirs(hostRow?.clisJson, isWin)) {
      pushUnique(allowedAbsoluteRoots, absSeen, mediaDir);
    }

    const summaryTranscriptPath =
      typeof ext.summaryJson?.transcriptPath === 'string' ? ext.summaryJson.transcriptPath : null;
    const userHomeDir = inferHostUserHomeDir(
      hostRow?.clisJson,
      [summaryTranscriptPath, ext.cwd, matchedProject?.repoPath, hostRow?.cloneRoot],
      isWin,
    );

    return {
      relativeRoots,
      allowedAbsoluteRoots,
      userHomeDir,
      matchedProjectRepoPath: matchedProject?.repoPath ?? null,
      isWin,
    };
  }

  private async resolveCandidateRoots(ext: typeof externalSessions.$inferSelect): Promise<string[]> {
    const { relativeRoots } = await this.resolveFilePreviewRoots(ext);
    return relativeRoots;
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
    requestedPath: string,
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

    const { relativeRoots, allowedAbsoluteRoots, userHomeDir, matchedProjectRepoPath, isWin } =
      await this.resolveFilePreviewRoots(ext);
    const resolved = resolveWorkspaceFileTargets(requestedPath, {
      relativeRoots,
      allowedAbsoluteRoots,
      userHomeDir,
      allowSafeTempRoots: true,
      isWin,
    });

    const attempts = [...resolved.attempts];
    // If an absolute link pointed into a pruned session cwd/worktree, also fall back
    // to the matched project's main repo with the validated relative path.
    if (
      resolved.isAbsolute &&
      attempts.length > 0 &&
      ext.cwd &&
      matchedProjectRepoPath &&
      normalizePathKey(attempts[0].rootPath, isWin) === normalizePathKey(ext.cwd, isWin) &&
      normalizePathKey(matchedProjectRepoPath, isWin) !== normalizePathKey(ext.cwd, isWin)
    ) {
      attempts.push({
        rootPath: matchedProjectRepoPath,
        relPath: attempts[0].relPath,
      });
    }

    const res = await readWorkspaceFileWithFallback({
      hub: this.hub,
      hostId: ext.hostId,
      requestedPath,
      attempts,
      allowSearchFallback: !resolved.isAbsolute,
      isWin,
    });
    return {
      sessionId: ext.id,
      ...res,
    };
  }

  async evaluateExternalSwitchPreflight(
    externalSessionId: string,
    opts: {
      targetHarness: HarnessKind;
      targetHostId?: string | null;
      targetChannelId?: string | null;
      targetModel?: string;
    },
  ) {
    const [ext] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, externalSessionId))
      .limit(1);
    if (!ext) {
      throw new Error('External session not found');
    }
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const extSummary = (ext.summaryJson ?? {}) as Record<string, unknown>;
    let sourceMsgs: ExternalPreviewMessage[] = Array.isArray(extSummary.lastMessages)
      ? sanitizeCachedMessages(extSummary.lastMessages as ExternalPreviewMessage[]).messages
      : [];
    if (hostRow && this.hub.isHostOnline(ext.hostId)) {
      const readRes = await this.readExternalTranscript(ext, hostRow).catch(() => null);
      if (readRes && readRes.parsed.messages.length > 0) {
        sourceMsgs = readRes.parsed.messages.slice(-200);
      }
    }
    const importedEvents = convertImportedMessagesToHandoffEvents(sourceMsgs, new Date().toISOString());
    return evaluateSwitchPreflight(this.db, this.hub, {
      hostId: ext.hostId,
      targetHostId: opts.targetHostId,
      worktreePath: ext.cwd?.trim() || hostRow?.cloneRoot?.trim() || '',
      sourceHarness: ext.harness,
      targetHarness: opts.targetHarness,
      targetChannelId: opts.targetChannelId ?? null,
      targetModel: opts.targetModel,
      events: [],
      importedEvents,
      hasNativeAnchor: opts.targetHarness === ext.harness && !opts.targetChannelId,
    });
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
      resumeInterrupted?: boolean;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      parentTaskId?: string | null;
      role?: string | null;
      cwdOverride?: string | null;
      attachments?: AttachmentPayload[];
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ taskId: string; sessionId: string; harness: HarnessKind; externalThreadId: string; cwd: string | null }> {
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
      resumeInterrupted?: boolean;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      parentTaskId?: string | null;
      role?: string | null;
      cwdOverride?: string | null;
      attachments?: AttachmentPayload[];
      actor: string;
      ip?: string;
      userAgent?: string;
    },
  ): Promise<{ taskId: string; sessionId: string; harness: HarnessKind; externalThreadId: string; cwd: string | null }> {
    if (!this.sessionService) {
      throw new Error('Session service is not attached');
    }
    const [freshExt] = await this.db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, initialExt.id))
      .limit(1);
    const ext = freshExt ?? initialExt;
    const sourceHarness = ext.harness as HarnessKind;
    const targetHarness: HarnessKind =
      opts.targetHarness && opts.targetHarness !== 'pty' ? opts.targetHarness : sourceHarness;
    const targetChannelId = opts.targetChannelId?.trim() ? opts.targetChannelId.trim() : null;
    const isCrossHarness = targetHarness !== sourceHarness || Boolean(targetChannelId);

    const defaultModels: Record<HarnessKind, { model: string; effort: string }> = {
      codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'high' },
      droid: { model: 'claude-opus-4-6', effort: 'high' },
      antigravity: { model: 'gemini-4-neon', effort: 'high' },
      dsh: { model: 'deepseek-official/deepseek-v4-flash', effort: 'high' },
      pty: { model: '', effort: '' },
    };

    // Idempotent reuse: check for an existing non-archived task (by originExternalId OR legacy sourceRefJson.externalId)
    // BEFORE running external.check_lock so concurrent/follow-up calls never duplicate or trip self-lock.
    const candidateTasks = await this.db
      .select()
      .from(tasks)
      .where(eq(tasks.hostId, ext.hostId))
      .orderBy(desc(tasks.updatedAt));
    let foundExistingTask = candidateTasks.find((t) => {
      if (t.archivedAt) return false;
      if (t.originExternalId === ext.externalId) return true;
      const ref = (t.sourceRefJson ?? {}) as Record<string, unknown>;
      return typeof ref.externalId === 'string' && ref.externalId.trim() === ext.externalId;
    });
    if (foundExistingTask) {
      const extSummary = (ext.summaryJson ?? {}) as Record<string, unknown>;
      const existingSessions = await this.db
        .select({ externalThreadId: sessions.externalThreadId })
        .from(sessions)
        .where(eq(sessions.taskId, foundExistingTask.id));
      const diverged = isDivergedExternalDesktopSession({
        harness: ext.harness,
        externalId: ext.externalId,
        filePath: typeof extSummary.filePath === 'string' ? extSummary.filePath : null,
        activeWriting: this.hub.isHostOnline(ext.hostId) && Boolean(ext.activeWriting),
        updatedAtExt: ext.updatedAtExt,
        lastFileSize: typeof extSummary.lastFileSize === 'number' ? extSummary.lastFileSize : null,
        taskSourceRefJson:
          foundExistingTask.sourceRefJson && typeof foundExistingTask.sourceRefJson === 'object'
            ? (foundExistingTask.sourceRefJson as Record<string, unknown>)
            : null,
        taskCreatedAt: foundExistingTask.createdAt,
        taskSessionExternalThreadIds: existingSessions
          .map((s) => s.externalThreadId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      });
      if (diverged) {
        foundExistingTask = undefined;
      }
    }

    const cancelledTaskError = () => new Error('TASK_CANCELLED: cannot take over a cancelled task');
    if (foundExistingTask?.status === 'cancelled') throw cancelledTaskError();

    // Anchor overrides to the linked project or the scanned directory. A caller's
    // override can select a directory within that scope but cannot establish it.
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, ext.hostId)).limit(1);
    const hostProjects = await this.db.select().from(projects).where(eq(projects.hostId, ext.hostId));
    const isWin = hostRow?.os?.toLowerCase().includes('win') ?? false;
    const projectId = foundExistingTask?.projectId ?? opts.projectId;
    const scannedCwd = ext.cwd?.trim();
    const originalCwd = scannedCwd || hostRow?.cloneRoot?.trim() || '.';
    let project = projectId
      ? hostProjects.find((candidate) => candidate.id === projectId)
      : matchProjectForCwd(originalCwd, hostProjects, isWin);
    if (projectId && !project) throw new Error('HOST_BOUNDARY: project is not registered on the external session host');

    let overrideCwd: string | undefined;
    if (opts.cwdOverride != null) {
      if (!projectId) {
        if (!scannedCwd || !/^(?:[/\\]|[A-Za-z]:[/\\])/.test(scannedCwd)) {
          throw new WorkspacePathForbiddenError('WORKSPACE_PATH_FORBIDDEN: missing scanned workspace directory');
        }
        const candidates = project ? [project, ...hostProjects.filter((p) => p.id !== project?.id)] : hostProjects;
        project = candidates.find((candidate) => {
          if (candidate.id.startsWith('proj_chat_')) return false;
          try {
            resolveTakeoverDirectory(scannedCwd, candidate, candidateTasks);
            return true;
          } catch (err) {
            if (!(err instanceof WorkspacePathForbiddenError)) throw err;
            return false;
          }
        });
      }
      if (!project || project.id.startsWith('proj_chat_')) {
        throw new WorkspacePathForbiddenError('WORKSPACE_PATH_FORBIDDEN: no trusted project for cwd override');
      }
      overrideCwd = resolveTakeoverDirectory(opts.cwdOverride, project, candidateTasks);
    }

    if (foundExistingTask) {
      if (!project) throw new Error('Project not found');
      let existingTask = foundExistingTask;
      const stillActive = and(eq(tasks.id, existingTask.id), ne(tasks.status, 'cancelled'));
      const updates: Record<string, unknown> = {};
      if (existingTask.lifecycleState === 'settled') {
        updates.lifecycleState = 'active';
      }
      if (!existingTask.originExternalId || existingTask.originKind !== 'external_resumed') {
        updates.originKind = 'external_resumed';
        updates.originExternalId = ext.externalId;
      }
      if (
        opts.parentTaskId &&
        opts.parentTaskId !== existingTask.id &&
        existingTask.parentTaskId !== opts.parentTaskId
      ) {
        updates.parentTaskId = opts.parentTaskId;
        if (opts.role && !existingTask.role) {
          updates.role = opts.role;
        }
      }
      if (overrideCwd && overrideCwd !== existingTask.worktreePath) {
        updates.worktreePath = overrideCwd;
      }
      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date();
        const [updated] = await this.db.update(tasks).set(updates).where(stillActive).returning();
        if (!updated) throw cancelledTaskError();
        existingTask = updated;
      }
      const followUp = opts.initialPrompt?.trim();
      let sessionId = '';
      if (
        isCrossHarness &&
        (existingTask.harness !== targetHarness || (existingTask.channelId ?? null) !== targetChannelId)
      ) {
        const assertReusable = async () => {
          const [current] = await this.db.select({ id: tasks.id }).from(tasks).where(stillActive).limit(1);
          if (!current) throw cancelledTaskError();
        };
        await assertReusable();
        const [recentEvents, priorSessions, diffRes] = await Promise.all([
          this.db
            .select()
            .from(hostEvents)
            .where(eq(hostEvents.taskId, existingTask.id))
            .orderBy(asc(hostEvents.createdAt)),
          this.db
            .select()
            .from(sessions)
            .where(eq(sessions.taskId, existingTask.id))
            .orderBy(asc(sessions.startedAt)),
          existingTask.worktreePath
            ? this.hub
                .requestHost<{ files?: Array<{ path?: string; additions?: number; deletions?: number }> }>(
                  existingTask.hostId,
                  createWSFrame<WorktreeDiffCommand>('git.worktree.diff', {
                    worktreePath: existingTask.worktreePath,
                    baseBranch: existingTask.baseBranch || project.defaultBranch || 'main',
                  }),
                  8_000,
                )
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        await assertReusable();
        const prevSession = priorSessions[priorSessions.length - 1];
        if (prevSession) {
          await this.sessionService.recordSessionWatermark(existingTask.id, prevSession.id).catch(() => {});
          await this.sessionService.interruptTask(existingTask, opts.actor).catch(() => {});
        }
        const nextDefaults = defaultModels[targetHarness] ?? defaultModels.codex;
        let nextModel = opts.model?.trim() || nextDefaults.model;
        let nextEffort = opts.effort?.trim() || nextDefaults.effort;
        if (!opts.model?.trim() && !targetChannelId && targetHarness !== 'pty') {
          const live = await resolveLiveHarnessModel(
            this.db,
            existingTask.hostId,
            targetHarness,
            nextModel,
            nextEffort,
          ).catch(() => null);
          if (live?.model) nextModel = live.model;
          if (!opts.effort?.trim() && live?.effort) nextEffort = live.effort;
        }
        const existingRef =
          existingTask.sourceRefJson && typeof existingTask.sourceRefJson === 'object'
            ? (existingTask.sourceRefJson as Record<string, unknown>)
            : null;
        const importedEvents = convertImportedMessagesToHandoffEvents(
          existingRef?.importedMessages,
          typeof existingRef?.importedCutoffTimestamp === 'string'
            ? existingRef.importedCutoffTimestamp
            : undefined,
        );
        const normalizedLiveEvents = recentEvents.map((e) => ({
          id: e.id,
          seq: Number(e.seq),
          sessionId: e.sessionId,
          eventType: e.eventType,
          payloadJson: e.payloadJson,
          createdAt: e.createdAt,
        }));
        const diffFiles = Array.isArray(diffRes?.files) ? diffRes.files : [];
        const [existingSwitches, existingLedgerArt, existingLedgerDisk] = await Promise.all([
          this.db
            .select()
            .from(executorSwitches)
            .where(eq(executorSwitches.taskId, existingTask.id))
            .orderBy(asc(executorSwitches.createdAt)),
          this.db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, existingTask.id), eq(artifacts.kind, 'ledger')))
            .orderBy(desc(artifacts.createdAt))
            .limit(1),
          existingTask.worktreePath
            ? this.hub
                .requestHost<{ exists?: boolean; content?: string }>(
                  existingTask.hostId,
                  createWSFrame<ArtifactReadCommand>('git.artifact.read', {
                    worktreePath: existingTask.worktreePath,
                    relPath: LEDGER_REL_PATH,
                    asBase64: false,
                  }),
                  6_000,
                )
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        const ledger = buildTaskProgressLedger({
          task: existingTask,
          events: normalizedLiveEvents,
          importedEvents,
          priorSessions,
          switches: existingSwitches,
          diffFiles,
          existingLedgerMarkdown:
            (existingLedgerDisk?.exists && existingLedgerDisk.content ? existingLedgerDisk.content : null) ??
            existingLedgerArt[0]?.contentText ??
            null,
          trigger: 'executor_switch',
        });
        const existingAnchors = (existingTask.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {};
        const existingTargetAnchor = lookupHarnessAnchor(
          existingAnchors,
          targetHarness,
          targetChannelId,
          existingTask.sourceRefJson,
        );
        let existingBridgeMcps = Array.isArray(opts.bridgeMcpNames) ? opts.bridgeMcpNames : [];
        let existingBridgeSkills = Array.isArray(opts.bridgeSkillSlugs) ? opts.bridgeSkillSlugs : [];
        let existingRuleFiles: string[] = [];
        if (opts.bridgeMcpNames === undefined || opts.bridgeSkillSlugs === undefined) {
          const preflight = await evaluateSwitchPreflight(this.db, this.hub, {
            hostId: existingTask.hostId,
            worktreePath: existingTask.worktreePath,
            excludeTaskId: existingTask.id,
            sourceHarness: existingTask.harness,
            targetHarness,
            targetChannelId,
            targetModel: nextModel,
            events: normalizedLiveEvents,
            importedEvents,
            hasNativeAnchor: Boolean(existingTargetAnchor?.externalThreadId),
          }).catch(() => null);
          if (preflight) {
            if (opts.bridgeMcpNames === undefined) existingBridgeMcps = preflight.autoBridgeMcps;
            if (opts.bridgeSkillSlugs === undefined) existingBridgeSkills = preflight.autoBridgeSkills;
            existingRuleFiles = preflight.ruleFilesToAnchor;
          }
        }
        const existingBridgedSkillPaths = existingBridgeSkills.map((s) => `.agents/task/skills/${s}/SKILL.md`);
        const handoff = buildDynamicPortableHandoff({
          task: existingTask,
          fromHarness: existingTask.harness,
          toHarness: targetHarness,
          targetChannelId,
          targetModel: nextModel,
          events: normalizedLiveEvents,
          importedEvents,
          priorSessions,
          diffFiles,
          ledgerPath: LEDGER_FILE_PATH,
          targetAnchor: existingTargetAnchor,
          bridgedMcpNames: existingBridgeMcps,
          bridgedSkillPaths: existingBridgedSkillPaths,
          ruleFilesToAnchor: existingRuleFiles,
          reason: '跨执行器便携接管本地会话',
          followUpPrompt: followUp,
        });
        let wroteHandoffFile = false;
        let wroteLedgerFile = false;
        if (existingTask.worktreePath) {
          const [writeRes, ledgerRes] = await Promise.all([
            this.hub
              .requestHost<{ path: string; tempPath?: string }>(
                existingTask.hostId,
                createWSFrame<WriteHandoffCommand>('git.write_handoff', {
                  worktreePath: existingTask.worktreePath,
                  content: handoff.markdown,
                  taskId: existingTask.id,
                }),
              )
              .catch(() => null),
            this.hub
              .requestHost<{ path: string }>(
                existingTask.hostId,
                createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
                  worktreePath: existingTask.worktreePath,
                  relPath: LEDGER_REL_PATH,
                  content: ledger.markdown,
                }),
                10_000,
              )
              .catch(() => null),
          ]);
          wroteHandoffFile = Boolean(writeRes?.path || writeRes?.tempPath);
          wroteLedgerFile = Boolean(ledgerRes?.path);
        }
        const readGuide =
          wroteLedgerFile && wroteHandoffFile
            ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度与待办（如需查看对话细节可辅读 \`.agents/task/handoff.md\`）`
            : wroteLedgerFile
              ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度与待办`
              : wroteHandoffFile
                ? '请先阅读 `.agents/task/handoff.md` 了解上下文'
                : '';
        const existingBridgeHints: string[] = [];
        if (existingBridgeMcps.length > 0) {
          existingBridgeHints.push(`已自动桥接激活原引擎 MCP：${existingBridgeMcps.map((n) => `\`${n}\``).join('、')}`);
        }
        if (existingBridgedSkillPaths.length > 0) {
          existingBridgeHints.push(`已镜像激活 Skill：${existingBridgedSkillPaths.map((p) => `\`${p}\``).join('、')}`);
        }
        if (existingRuleFiles.length > 0) {
          existingBridgeHints.push(`项目规范锚点：${existingRuleFiles.map((r) => `\`${r}\``).join('、')}`);
        }
        const existingBridgeSuffix = existingBridgeHints.length > 0 ? ` ${existingBridgeHints.join('；')}。` : '';
        const inlineFallback = handoff.markdown.slice(0, 12_000);
        const handoffPrompt = readGuide
          ? followUp
            ? `你正在接手本地会话任务 ${existingTask.id}（由 ${existingTask.harness} 切换至 ${targetHarness}，沿用同一工作目录）。${readGuide}。${existingBridgeSuffix}请直接执行用户的最新指令：\n\n${followUp}`
            : `你正在接手本地会话任务 ${existingTask.id}（由 ${existingTask.harness} 切换至 ${targetHarness}，沿用同一工作目录）。${readGuide}。${existingBridgeSuffix}请继续任务：${existingTask.title}`
          : followUp
            ? `以下是此前由 ${existingTask.harness} 执行的结构化进度账本与交接摘要：${existingBridgeSuffix}\n\n${inlineFallback}\n\n请基于以上上下文直接执行用户的最新指令：\n\n${followUp}`
            : `以下是此前由 ${existingTask.harness} 执行的结构化进度账本与交接摘要：${existingBridgeSuffix}\n\n${inlineFallback}\n\n请简述当前进度并准备继续执行。`;

        const newSession = await this.sessionService.startSessionForTask(existingTask, project, {
          harness: targetHarness,
          channelId: targetChannelId,
          model: nextModel,
          effort: nextEffort,
          permissionLevel: opts.permissionLevel ?? (existingTask.permissionLevel as PermissionLevel),
          initialPrompt: handoffPrompt,
          userVisiblePrompt: followUp || null,
          attachments: opts.attachments,
          resumeThreadId: targetChannelId ? undefined : handoff.resumeExternalThreadId,
          parentSessionId: prevSession?.id,
          handoffSummary: handoff.markdown,
          collaborationMode: opts.collaborationMode,
          bridgeMcpNames: existingBridgeMcps,
          bridgeSkillSlugs: existingBridgeSkills,
          assertOwner: assertReusable,
        });
        const [updated] = await this.db
          .update(tasks)
          .set({
            harness: newSession.harness,
            channelId: targetChannelId,
            model: newSession.model,
            effort: nextEffort,
            status: 'running',
            updatedAt: new Date(),
          })
          .where(stillActive)
          .returning({ id: tasks.id });
        if (!updated) throw cancelledTaskError();
        await upsertTaskLedgerArtifact(this.db, existingTask.id, newSession.id, ledger, 'executor_switch');
        await this.db.insert(executorSwitches).values({
          id: `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          taskId: existingTask.id,
          fromSessionId: prevSession?.id ?? null,
          toSessionId: newSession.id,
          fromHarness: existingTask.harness,
          toHarness: targetHarness,
          reason: '跨执行器便携接管本地会话',
          handoffMarkdown: handoff.markdown,
        });
        await this.db.insert(artifacts).values({
          id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          taskId: existingTask.id,
          sessionId: newSession.id,
          kind: 'handoff',
          title: `交接摘要 (${existingTask.harness} → ${targetHarness} · 便携交接)`,
          filePath: '.agents/task/handoff.md',
          mimeType: 'text/markdown',
          contentText: handoff.markdown,
          metaJson: {
            mode: handoff.mode,
            estimatedTokens: handoff.estimatedTokens,
            byteLength: handoff.byteLength,
          },
        });
        this.hub.broadcastToClients(
          createWSFrame('task.updated', { taskId: existingTask.id, status: 'running', harness: targetHarness }),
        );
        return {
          taskId: existingTask.id,
          sessionId: newSession.id,
          harness: targetHarness,
          externalThreadId: newSession.externalThreadId || ext.externalId,
          cwd: existingTask.worktreePath,
        };
      }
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
        harness: existingTask.harness as HarnessKind,
        externalThreadId: ext.externalId,
        cwd: existingTask.worktreePath,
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
          harness: sourceHarness,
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

    const targetCwd = overrideCwd ?? originalCwd;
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
      if (project) {
        void this.learningService?.autoBootstrapProjectIfNeeded(project, 'system:external-takeover').catch(() => {});
      }
    }

    // Preserve prior clean conversation history snapshot & detected model on the resumed task
    const extSummary = (ext.summaryJson ?? {}) as Record<string, unknown>;
    const summaryMeta =
      extSummary.contextMeta && typeof extSummary.contextMeta === 'object'
        ? (extSummary.contextMeta as ExternalContextMeta)
        : {};
    let detectedModel = summaryMeta.detectedModel?.trim() || '';
    let detectedEffort = summaryMeta.detectedEffort?.trim() || '';
    let detectedPermissionLevel: PermissionLevel | undefined = summaryMeta.detectedPermissionLevel;
    let importedMessages: ExternalPreviewMessage[] = Array.isArray(extSummary.lastMessages)
      ? sanitizeCachedMessages(extSummary.lastMessages as ExternalPreviewMessage[]).messages
      : [];
    let handoffSourceMessages: ExternalPreviewMessage[] = importedMessages;
    let importedHasMore: boolean | undefined = undefined;
    let importedEndOffset = 0;
    const importedCutoffTimestamp = new Date().toISOString();
    if (hostRow && this.hub.isHostOnline(ext.hostId)) {
      const readRes = await this.readExternalTranscript(ext, hostRow).catch(() => null);
      if (readRes) {
        if (readRes.parsed.messages.length > 0) {
          handoffSourceMessages = readRes.parsed.messages.slice(-200);
          importedMessages = readRes.parsed.messages.slice(-CACHED_OFFLINE_MESSAGE_CAP);
        }
        importedHasMore =
          readRes.parsed.messages.length > CACHED_OFFLINE_MESSAGE_CAP ||
          Boolean(readRes.hasMoreBefore);
        importedEndOffset = readRes.endOffset;
      }
      if (readRes?.parsed.contextMeta.detectedModel) {
        detectedModel = readRes.parsed.contextMeta.detectedModel.trim();
      }
      if (readRes?.parsed.contextMeta.detectedEffort) {
        detectedEffort = readRes.parsed.contextMeta.detectedEffort.trim();
      }
      if (readRes?.parsed.contextMeta.detectedPermissionLevel) {
        detectedPermissionLevel = readRes.parsed.contextMeta.detectedPermissionLevel;
      }
    }

    const defaults = defaultModels[targetHarness] ?? defaultModels.codex;
    let resolvedDetectedModel = isCrossHarness ? '' : detectedModel;
    let catalogDefaultModel = '';
    let catalogDefaultEffort = '';
    if (!opts.model?.trim()) {
      const [catRow] = await this.db
        .select()
        .from(modelCatalogs)
        .where(and(eq(modelCatalogs.hostId, ext.hostId), eq(modelCatalogs.harness, targetHarness)))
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
    if (targetHarness === 'droid' && chosenModel.toLowerCase() === 'auto') {
      chosenModel = catalogDefaultModel || defaults.model;
    }
    const chosenEffort =
      opts.effort?.trim() || (isCrossHarness ? '' : detectedEffort) || catalogDefaultEffort || defaults.effort;
    const chosenPermission: PermissionLevel =
      opts.permissionLevel ??
      (await resolveInheritedPermissionLevel(this.db, {
        projectDefault: project.defaultPermissionLevel,
        externalDetected: isCrossHarness ? null : (detectedPermissionLevel ?? null),
      }));

    const taskId = `t-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const followUpPrompt = opts.initialPrompt?.trim() || '';
    const baseDescription =
      followUpPrompt ||
      (isCrossHarness
        ? `跨执行器便携接管本地历史会话 (${sourceHarness} → ${targetHarness}, ${ext.externalId})。`
        : `继续本机历史会话 (${sourceHarness}:${ext.externalId})。请简述当前进度并准备继续执行。`);

    // Seed original external thread anchor immediately under its composite native namespace
    // so switching BACK to sourceHarness later natively resumes ext.externalId with exact delta + file reconciliation!
    const initialWorkspaceSnapshot = await captureHostWorkspaceSnapshot(this.hub, ext.hostId, targetCwd);
    const initialHarnessAnchors: Record<string, HarnessThreadAnchor> = {
      [buildHarnessAnchorKey(sourceHarness, null)]: {
        externalThreadId: ext.externalId,
        lastSeenEventId: '__origin_takeover__',
        lastSeenTimestamp: importedCutoffTimestamp,
        ...(initialWorkspaceSnapshot ? { workspaceSnapshot: initialWorkspaceSnapshot } : {}),
        ...(detectedModel ? { model: detectedModel } : {}),
        ...(detectedEffort ? { effort: detectedEffort } : {}),
        updatedAt: importedCutoffTimestamp,
      },
    };

    await this.db.insert(tasks).values({
      id: taskId,
      projectId: project.id,
      hostId: ext.hostId,
      title: ext.title,
      description: baseDescription,
      status: 'running',
      mode: 'main_dir',
      branchName: project.defaultBranch || 'main',
      worktreePath: targetCwd,
      baseBranch: project.defaultBranch || 'main',
      harness: targetHarness,
      channelId: targetChannelId,
      model: chosenModel,
      effort: chosenEffort,
      permissionLevel: chosenPermission,
      collaborationMode: opts.collaborationMode ?? 'default',
      parentTaskId: opts.parentTaskId ?? null,
      role: opts.role ?? null,
      source: 'external_takeover',
      originKind: 'external_resumed',
      originExternalId: ext.externalId,
      harnessAnchorsJson: initialHarnessAnchors,
      lifecycleState: 'active',
      lastVisitedAt: new Date(),
      sourceRefJson: {
        externalSessionId: ext.id,
        externalId: ext.externalId,
        sourceHarness,
        forced: Boolean(opts.force),
        importedMessages: importedMessages.slice(-CACHED_OFFLINE_MESSAGE_CAP),
        ...(importedHasMore !== undefined ? { importedHasMore } : {}),
        ...(importedEndOffset > 0 ? { importedEndOffset } : {}),
        importedCutoffTimestamp,
      },
    });

    const [taskRow] = await this.db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);

    let sessionPrompt = baseDescription;
    let handoffMarkdown: string | undefined;
    let handoffMeta: { mode: string; estimatedTokens: number; byteLength: number } | undefined;
    let takeoverLedger: TaskProgressLedgerResult | undefined;
    let bridgeMcpNames = Array.isArray(opts.bridgeMcpNames) ? opts.bridgeMcpNames : [];
    let bridgeSkillSlugs = Array.isArray(opts.bridgeSkillSlugs) ? opts.bridgeSkillSlugs : [];
    let ruleFilesToAnchor: string[] = [];

    if (isCrossHarness) {
      const syntheticEvents = convertImportedMessagesToHandoffEvents(
        handoffSourceMessages,
        importedCutoffTimestamp,
      );
      if (opts.bridgeMcpNames === undefined || opts.bridgeSkillSlugs === undefined) {
        const preflight = await evaluateSwitchPreflight(this.db, this.hub, {
          hostId: ext.hostId,
          worktreePath: targetCwd,
          sourceHarness,
          targetHarness,
          events: [],
          importedEvents: syntheticEvents,
          hasNativeAnchor: false,
        }).catch(() => null);
        if (preflight) {
          if (opts.bridgeMcpNames === undefined) bridgeMcpNames = preflight.autoBridgeMcps;
          if (opts.bridgeSkillSlugs === undefined) bridgeSkillSlugs = preflight.autoBridgeSkills;
          ruleFilesToAnchor = preflight.ruleFilesToAnchor;
        }
      }
      const diffRes = await this.hub
        .requestHost<{ files?: Array<{ path?: string; additions?: number; deletions?: number }> }>(
          ext.hostId,
          createWSFrame<WorktreeDiffCommand>('git.worktree.diff', {
            worktreePath: targetCwd,
            baseBranch: project.defaultBranch || 'main',
          }),
          8_000,
        )
        .catch(() => null);
      const diffFiles = Array.isArray(diffRes?.files) ? diffRes.files : [];
      const ledger = buildTaskProgressLedger({
        task: taskRow,
        events: syntheticEvents,
        priorSessions: [],
        diffFiles,
        trigger: opts.resumeInterrupted ? 'turn_failed' : 'external_takeover',
      });
      takeoverLedger = ledger;
      const bridgedSkillPaths = bridgeSkillSlugs.map((slug) => `.agents/task/skills/${slug}/SKILL.md`);
      const handoff = buildDynamicPortableHandoff({
        task: taskRow,
        fromHarness: sourceHarness,
        toHarness: targetHarness,
        targetModel: chosenModel,
        events: syntheticEvents,
        priorSessions: [],
        diffFiles,
        ledgerPath: LEDGER_FILE_PATH,
        bridgedMcpNames: bridgeMcpNames,
        bridgedSkillPaths,
        ruleFilesToAnchor,
        reason: `跨执行器便携接管本地会话 (${sourceHarness} → ${targetHarness})`,
        followUpPrompt: followUpPrompt || undefined,
      });
      handoffMarkdown = handoff.markdown;
      handoffMeta = {
        mode: handoff.mode,
        estimatedTokens: handoff.estimatedTokens,
        byteLength: handoff.byteLength,
      };
      const [writeRes, ledgerWriteRes] = await Promise.all([
        this.hub
          .requestHost<{ path: string; tempPath?: string }>(
            ext.hostId,
            createWSFrame<WriteHandoffCommand>('git.write_handoff', {
              worktreePath: targetCwd,
              content: handoff.markdown,
              taskId,
            }),
          )
          .catch(() => null),
        this.hub
          .requestHost<{ path: string }>(
            ext.hostId,
            createWSFrame<ArtifactWriteCommand>('git.artifact.write', {
              worktreePath: targetCwd,
              relPath: LEDGER_REL_PATH,
              content: ledger.markdown,
            }),
            10_000,
          )
          .catch(() => null),
      ]);
      const modeHint = `结构化账本 + 权威便携交接（账本约 ${ledger.estimatedTokens} tokens）`;
      const wroteHandoff = Boolean(writeRes?.path || writeRes?.tempPath);
      const wroteLedger = Boolean(ledgerWriteRes?.path);
      const readGuide =
        wroteLedger && wroteHandoff
          ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度、中断现场与未完成待办（如需查看对话细节可辅读 \`.agents/task/handoff.md\`）`
          : wroteLedger
            ? `请先阅读结构化进度账本 \`${LEDGER_FILE_PATH}\` 掌握全局进度与待办`
            : wroteHandoff
              ? '请先阅读 `.agents/task/handoff.md` 了解上下文与当前进度'
              : '';
      const bridgeHints: string[] = [];
      if (bridgeMcpNames.length > 0) {
        bridgeHints.push(`已自动桥接激活原引擎 MCP：${bridgeMcpNames.map((n) => `\`${n}\``).join('、')}`);
      }
      if (bridgedSkillPaths.length > 0) {
        bridgeHints.push(`已镜像激活 Skill：${bridgedSkillPaths.map((p) => `\`${p}\``).join('、')}（请优先读取）`);
      }
      if (ruleFilesToAnchor.length > 0) {
        bridgeHints.push(`项目规范锚点：${ruleFilesToAnchor.map((r) => `\`${r}\``).join('、')}`);
      }
      const bridgeSuffix = bridgeHints.length > 0 ? ` ${bridgeHints.join('；')}。` : '';
      const inlineFallback = handoff.markdown.slice(0, 12_000);
      const silentRelayDirective =
        '请静默消化背景上下文，严禁向用户输出交接汇报、进度盘点罗列、账本/交接单文件路径、环境桥接细节或模型切换说明，直接以原会话连续视角继续执行。';
      if (readGuide) {
        if (opts.resumeInterrupted && !followUpPrompt) {
          sessionPrompt = `你正在断点接管本地历史会话 ${taskId}（原引擎 ${sourceHarness} 切换至 ${targetHarness} · ${modeHint}，沿用同一工作目录）。${readGuide}。${bridgeSuffix}${silentRelayDirective}请先静默核查「中断现场」涉及的文件是否处于半成品状态，确认无残缺后直接从断点继续推进剩余待办，严禁从头重做已完成项。`;
        } else {
          sessionPrompt = followUpPrompt
            ? `你正在接手本地历史会话 ${taskId}（原引擎 ${sourceHarness} 切换至 ${targetHarness} · ${modeHint}，沿用同一工作目录）。${readGuide}。${bridgeSuffix}${silentRelayDirective}请直接执行用户的最新指令：\n\n${followUpPrompt}`
            : `你正在接手本地历史会话 ${taskId}（原引擎 ${sourceHarness} 切换至 ${targetHarness} · ${modeHint}，沿用同一工作目录）。${readGuide}。${bridgeSuffix}${silentRelayDirective}请继续完成任务：${ext.title}`;
        }
      } else {
        sessionPrompt = followUpPrompt
          ? `你正在接手原 ${sourceHarness} 本地历史会话（切换至 ${targetHarness}）。${bridgeSuffix}以下是结构化进度账本与交接摘要：\n\n${inlineFallback}\n\n${silentRelayDirective}请基于以上上下文直接执行用户的最新指令：\n\n${followUpPrompt}`
          : `你正在断点接管原 ${sourceHarness} 本地历史会话（切换至 ${targetHarness}）。${bridgeSuffix}以下是结构化进度账本与交接摘要：\n\n${inlineFallback}\n\n${silentRelayDirective}请先静默核查未完成工作与中断现场后继续推进。`;
      }
    }

    const fallbackHistoryMessages = !isCrossHarness
      ? handoffSourceMessages
          .filter((m): m is ExternalPreviewMessage & { role: 'user' | 'assistant' } =>
            Boolean(m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim()),
          )
          .slice(-40)
          .map((m) => ({ role: m.role, text: m.text }))
      : undefined;

    let sessionRow: Awaited<ReturnType<SessionService['startSessionForTask']>>;
    try {
      sessionRow = await this.sessionService.startSessionForTask(taskRow, project, {
        harness: targetHarness,
        channelId: targetChannelId,
        model: chosenModel,
        effort: chosenEffort,
        permissionLevel: chosenPermission,
        resumeThreadId: isCrossHarness ? undefined : ext.externalId,
        initialPrompt: sessionPrompt,
        // Never pollute timeline with system handoff prompt text!
        userVisiblePrompt: isCrossHarness ? (followUpPrompt || null) : undefined,
        handoffSummary: handoffMarkdown,
        attachments: opts.attachments,
        collaborationMode: opts.collaborationMode,
        bridgeMcpNames,
        bridgeSkillSlugs,
        fallbackHistoryMessages,
      });
    } catch (err) {
      // Atomic rollback: never leave an orphaned running/failed task behind when initial takeover fails
      await this.db.delete(hostEvents).where(eq(hostEvents.taskId, taskId)).catch(() => {});
      await this.db.delete(tasks).where(eq(tasks.id, taskId)).catch(() => {});
      throw err;
    }

    if (isCrossHarness && handoffMarkdown && handoffMeta) {
      if (takeoverLedger) {
        await upsertTaskLedgerArtifact(this.db, taskId, sessionRow.id, takeoverLedger, 'external_takeover');
      }
      await this.db.insert(executorSwitches).values({
        id: `sw_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId,
        fromSessionId: null,
        toSessionId: sessionRow.id,
        fromHarness: sourceHarness,
        toHarness: targetHarness,
        reason: `跨执行器便携接管本地会话 (${sourceHarness} → ${targetHarness})`,
        handoffMarkdown,
      });
      await this.db.insert(artifacts).values({
        id: `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId,
        sessionId: sessionRow.id,
        kind: 'handoff',
        title: `交接摘要 (${sourceHarness} → ${targetHarness} · 动态交接)`,
        filePath: '.agents/task/handoff.md',
        mimeType: 'text/markdown',
        contentText: handoffMarkdown,
        metaJson: handoffMeta,
      });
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
        sourceHarness,
        harness: targetHarness,
        crossHarness: isCrossHarness,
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
      harness: targetHarness,
      externalThreadId: sessionRow.externalThreadId || ext.externalId,
      cwd: targetCwd,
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

    const [rows, managedSessionLinks, managedTaskRows] = await Promise.all([
      db
        .select()
        .from(externalSessions)
        .orderBy(desc(externalSessions.updatedAtExt)),
      db
        .select({
          hostId: sessions.hostId,
          harness: sessions.harness,
          externalThreadId: sessions.externalThreadId,
          status: sessions.status,
          taskId: sessions.taskId,
        })
        .from(sessions)
        .innerJoin(tasks, eq(sessions.taskId, tasks.id))
        .where(and(isNotNull(sessions.externalThreadId), isNull(tasks.archivedAt))),
      db
        .select({
          taskId: tasks.id,
          hostId: tasks.hostId,
          harness: tasks.harness,
          originalHarness: tasks.originalHarness,
          originExternalId: tasks.originExternalId,
          sourceRefJson: tasks.sourceRefJson,
          harnessAnchorsJson: tasks.harnessAnchorsJson,
          title: tasks.title,
          worktreePath: tasks.worktreePath,
          createdAt: tasks.createdAt,
        })
        .from(tasks)
        .where(isNull(tasks.archivedAt))
        .orderBy(desc(tasks.updatedAt)),
    ]);

    const managedTaskByExtKey = new Map<string, string>();
    const managedTaskById = new Map<string, (typeof managedTaskRows)[number]>();
    const sessionThreadIdsByTaskId = new Map<string, Set<string>>();
    const codexManagedTaskIds = new Set<string>();
    const codexActiveTaskIds = new Set<string>();

    for (const link of managedSessionLinks) {
      if (link.harness.trim().toLowerCase() === 'codex') {
        codexManagedTaskIds.add(link.taskId);
        if (link.status === 'running' || link.status === 'starting') {
          codexActiveTaskIds.add(link.taskId);
        }
      }
      if (!link.externalThreadId) continue;
      let threadSet = sessionThreadIdsByTaskId.get(link.taskId);
      if (!threadSet) {
        threadSet = new Set<string>();
        sessionThreadIdsByTaskId.set(link.taskId, threadSet);
      }
      threadSet.add(link.externalThreadId.trim().toLowerCase());
      managedTaskByExtKey.set(
        `${link.hostId}::${link.harness.trim().toLowerCase()}::${link.externalThreadId.trim().toLowerCase()}`,
        link.taskId,
      );
    }

    const codexManagedTaskByTitleCwd = new Map<string, string>();
    for (const link of managedTaskRows) {
      managedTaskById.set(link.taskId, link);
      const ref =
        link.sourceRefJson && typeof link.sourceRefJson === 'object'
          ? (link.sourceRefJson as Record<string, unknown>)
          : null;
      const srcHarness = typeof ref?.sourceHarness === 'string' ? ref.sourceHarness.trim().toLowerCase() : '';
      const origHarness = (link.originalHarness ?? '').trim().toLowerCase();
      const curHarness = (link.harness ?? '').trim().toLowerCase();
      if (srcHarness === 'codex' || origHarness === 'codex' || curHarness === 'codex') {
        codexManagedTaskIds.add(link.taskId);
      }
      if (link.originExternalId) {
        const normExt = link.originExternalId.trim().toLowerCase();
        for (const h of new Set([curHarness, origHarness, srcHarness].filter(Boolean))) {
          const extKey = `${link.hostId}::${h}::${normExt}`;
          if (!managedTaskByExtKey.has(extKey)) {
            managedTaskByExtKey.set(extKey, link.taskId);
          }
        }
      }
      const anchors = (link.harnessAnchorsJson as Record<string, HarnessThreadAnchor> | null) ?? {};
      for (const [anchorKey, anchor] of Object.entries(anchors)) {
        const prefix = anchorKey.split('::')[0]?.trim().toLowerCase() ?? '';
        if (prefix === 'codex') codexManagedTaskIds.add(link.taskId);
        const extId = typeof anchor?.externalThreadId === 'string' ? anchor.externalThreadId.trim().toLowerCase() : '';
        if (prefix && extId) {
          managedTaskByExtKey.set(`${link.hostId}::${prefix}::${extId}`, link.taskId);
        }
      }
      if (codexManagedTaskIds.has(link.taskId)) {
        const cleanTitle = link.title.replace(/^\[接管\]\s*/, '').trim().toLowerCase();
        const normCwd = normalizeWorkspacePathForCompare(link.worktreePath);
        if (cleanTitle && normCwd) {
          const tcKey = `${link.hostId}::${cleanTitle}::${normCwd}`;
          if (!codexManagedTaskByTitleCwd.has(tcKey)) {
            codexManagedTaskByTitleCwd.set(tcKey, link.taskId);
          }
        }
      }
    }

    const filtered = rows.filter((r) => {
      if (isBogusDroidSettingsSidecar(r.harness, r.externalId)) return false;
      const summary = (r.summaryJson ?? {}) as Record<string, unknown>;
      const filePath = typeof summary.filePath === 'string' ? summary.filePath : '';
      if (isOrphanCodexIndexSummary(r.harness, r.cwd, filePath)) return false;
      if (isConfirmedEmptyDroidSummary(r.harness, r.title, r.activeWriting, summary)) return false;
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
        const summaryTakenOver =
          typeof summary.takenOverTaskId === 'string' && summary.takenOverTaskId.trim()
            ? String(summary.takenOverTaskId)
            : null;
        let takenOverTaskId =
          (summaryTakenOver && managedTaskById.has(summaryTakenOver) ? summaryTakenOver : null) ??
          managedTaskByExtKey.get(
            `${r.hostId}::${r.harness.trim().toLowerCase()}::${r.externalId.trim().toLowerCase()}`,
          ) ??
          summaryTakenOver ??
          null;
        let suppressOrphanActiveWriting = false;
        if (!takenOverTaskId && r.harness.trim().toLowerCase() === 'codex') {
          const cleanTitle = r.title.replace(/^\[接管\]\s*/, '').trim().toLowerCase();
          const normCwd = normalizeWorkspacePathForCompare(r.cwd);
          if (cleanTitle && normCwd) {
            const matchedTaskId = codexManagedTaskByTitleCwd.get(`${r.hostId}::${cleanTitle}::${normCwd}`) ?? null;
            if (matchedTaskId) {
              takenOverTaskId = matchedTaskId;
              if (!codexActiveTaskIds.has(matchedTaskId)) {
                suppressOrphanActiveWriting = true;
              }
            }
          }
        }
        const effectiveActiveWriting =
          !suppressOrphanActiveWriting && extService.isHostOnline(r.hostId) && Boolean(r.activeWriting);
        const linkedTask = takenOverTaskId ? managedTaskById.get(takenOverTaskId) : undefined;
        const divergedAfterTakeover = linkedTask
          ? isDivergedExternalDesktopSession({
              harness: r.harness,
              externalId: r.externalId,
              filePath: typeof summary.filePath === 'string' ? summary.filePath : null,
              activeWriting: effectiveActiveWriting,
              updatedAtExt: r.updatedAtExt,
              lastFileSize: typeof summary.lastFileSize === 'number' ? summary.lastFileSize : null,
              taskSourceRefJson:
                linkedTask.sourceRefJson && typeof linkedTask.sourceRefJson === 'object'
                  ? (linkedTask.sourceRefJson as Record<string, unknown>)
                  : null,
              taskCreatedAt: linkedTask.createdAt,
              taskSessionExternalThreadIds: sessionThreadIdsByTaskId.get(linkedTask.taskId) ?? null,
            })
          : false;
        const ctxMeta =
          summary.contextMeta && typeof summary.contextMeta === 'object'
            ? (summary.contextMeta as ExternalContextMeta)
            : null;
        return {
          id: r.id,
          hostId: r.hostId,
          harness: r.harness,
          externalId: r.externalId,
          title: r.title,
          cwd: r.cwd,
          updatedAt: r.updatedAtExt instanceof Date ? r.updatedAtExt.toISOString() : String(r.updatedAtExt),
          activeWriting: effectiveActiveWriting,
          lifecycleState: summary.lifecycleState === 'settled' ? ('settled' as const) : ('active' as const),
          takenOverTaskId,
          ...(divergedAfterTakeover ? { divergedAfterTakeover: true } : {}),
          snippet: typeof summary.snippet === 'string' ? String(summary.snippet) : null,
          detectedModel:
            typeof ctxMeta?.detectedModel === 'string' && ctxMeta.detectedModel.trim()
              ? ctxMeta.detectedModel.trim()
              : null,
          detectedEffort:
            typeof ctxMeta?.detectedEffort === 'string' && ctxMeta.detectedEffort.trim()
              ? ctxMeta.detectedEffort.trim()
              : null,
          detectedPermissionLevel: ctxMeta?.detectedPermissionLevel ?? null,
          syncedAt: r.syncedAt instanceof Date ? r.syncedAt.toISOString() : String(r.syncedAt),
        };
      }),
    });
  });

  router.post('/sync', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { hostId?: string };
    try {
      const res = await extService.syncAllOnlineHosts(body.hostId?.trim() || undefined);
      if (res.ok === false) {
        const status = res.status ?? 503;
        return c.json(
          {
            ok: false,
            error: res.error ?? '同步宿主机项目失败，请稍后重试',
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
    } catch (err) {
      const status = err instanceof WorkspaceDiscoveryError ? err.status : 503;
      return c.json(
        {
          ok: false,
          error:
            err instanceof WorkspaceDiscoveryError
              ? err.message
              : '同步宿主机项目失败，请稍后重试',
          code: err instanceof WorkspaceDiscoveryError ? err.code : 'scan_failed',
          retryable: true,
          syncedHosts: 0,
          totalDiscovered: 0,
          projectsDiscovered: 0,
        },
        status,
      );
    }
  });

  router.get('/:id/preview', async (c) => {
    const id = c.req.param('id');
    const before = c.req.query('before')?.trim() || undefined;
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const rawMaxBytes = c.req.query('maxBytes');
    const parsedMaxBytes = rawMaxBytes !== undefined ? Number(rawMaxBytes) : undefined;
    const preview = await extService.getSessionPreview(id, {
      before,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      maxBytes: Number.isFinite(parsedMaxBytes) && parsedMaxBytes! > 0 ? parsedMaxBytes : undefined,
    });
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
      if (err instanceof WorkspacePathForbiddenError) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof WorkspaceFileNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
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
      if (err instanceof WorkspacePathForbiddenError) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof WorkspaceFileNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      const status = (err as { status?: number }).status === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.get('/:id/file-raw', async (c) => {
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
      const status = (err as { status?: number }).status === 409 ? 409 : 400;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  router.post('/:id/switch-preflight', async (c) => {
    const id = c.req.param('id');
    const parsed = externalSwitchPreflightSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid switch-preflight payload' }, 400);
    }
    try {
      const res = await extService.evaluateExternalSwitchPreflight(id, parsed.data);
      return c.json(res);
    } catch (err) {
      const msg = (err as Error).message || 'Preflight failed';
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 502);
    }
  });

  router.patch('/:id/lifecycle', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { lifecycleState?: unknown } | null;
    const lifecycleState =
      body && (body.lifecycleState === 'active' || body.lifecycleState === 'settled')
        ? body.lifecycleState
        : null;
    if (!lifecycleState) {
      return c.json({ error: 'Invalid lifecycle payload' }, 400);
    }

    const [row] = await db
      .select()
      .from(externalSessions)
      .where(eq(externalSessions.id, id))
      .limit(1);
    if (!row) {
      return c.json({ error: 'External session not found' }, 404);
    }

    const prevSummary = (row.summaryJson ?? {}) as Record<string, unknown>;
    const nextSummary: Record<string, unknown> = {
      ...prevSummary,
      lifecycleState,
    };
    await db
      .update(externalSessions)
      .set({ summaryJson: nextSummary })
      .where(eq(externalSessions.id, id));

    return c.json({ ok: true, id, lifecycleState });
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
      if (err instanceof WorkspacePathForbiddenError) return c.json({ error: err.message }, 403);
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
