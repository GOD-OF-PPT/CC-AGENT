import type { HarnessKind, TaskStatus } from '@cc-agent/protocol';
import {
  isScratchChatProject,
  SCRATCH_CHAT_PROJECT_PREFIX,
  type ExternalSessionItem,
  type ProjectItem,
  type TaskItem,
} from '../../lib/api';

export const INDEFINITE_SNOOZE = 0;

export type WorkbenchSelection =
  | { kind: 'task'; id: string }
  | { kind: 'external'; id: string }
  | { kind: 'new'; projectId: string | null };

export interface UnifiedSessionItem {
  key: string; // 'task:<id>' | 'ext:<id>'
  kind: 'task' | 'external';
  id: string;
  hostId: string;
  projectId: string | null;
  projectLabel: string;
  harness: HarnessKind;
  title: string;
  subtitle: string;
  updatedAt: string;
  status: TaskStatus | 'external';
  lifecycleState: 'active' | 'settled';
  isResident?: boolean;
  pinned: boolean;
  pinOrder: number | null;
  unread: boolean;
  originKind: 'managed' | 'external_resumed' | 'external_local';
  activeWriting?: boolean;
  isWorktree?: boolean;
  parentTaskId?: string | null;
  parentTitle?: string | null;
  supersededAttempts?: number;
  role?: string | null;
  snoozedUntil?: number | null;
  task?: TaskItem;
  external?: ExternalSessionItem;
}

export interface LocalThreadMeta {
  pinnedKeys?: readonly string[];
  settledKeys?: readonly string[];
  visitedAtByKey?: Readonly<Record<string, number>>;
  snoozedUntilByKey?: Readonly<Record<string, number>>;
  customTitlesByKey?: Readonly<Record<string, string>>;
  offlineHostIds?: ReadonlySet<string>;
}

export function normalizeComparePath(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = raw.trim().replace(/\\/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

export function pathBasename(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function matchExternalToProject(
  ext: ExternalSessionItem,
  projects: ProjectItem[],
): { project: ProjectItem | null; isWorktree: boolean } {
  const hostProjects = projects.filter((p) => p.hostId === ext.hostId && !isScratchChatProject(p));
  const cwdNorm = normalizeComparePath(ext.cwd);
  if (!cwdNorm) return { project: null, isWorktree: false };

  const isWorktree = cwdNorm.includes('/.codex/worktrees/') || cwdNorm.includes('/.worktrees/');

  // 1. Exact or most-specific (longest) subdirectory path match
  let bestDirect: ProjectItem | null = null;
  let bestLen = -1;
  for (const p of hostProjects) {
    const pk = normalizeComparePath(p.repoPath);
    if (pk && (cwdNorm === pk || cwdNorm.startsWith(`${pk}/`))) {
      if (pk.length > bestLen) {
        bestLen = pk.length;
        bestDirect = p;
      }
    }
  }
  if (bestDirect) return { project: bestDirect, isWorktree };

  // 2. Worktree basename match (e.g. C:\Users\KSG\.codex\worktrees\6270\tuilan-demo -> tuilan-demo)
  if (isWorktree) {
    const base = pathBasename(ext.cwd).toLowerCase();
    if (base) {
      const byName = hostProjects.find((p) => p.name.trim().toLowerCase() === base);
      if (byName) return { project: byName, isWorktree: true };
    }
  }

  return { project: null, isWorktree };
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function extractTaskExternalId(t: TaskItem): string | null {
  const fromOrigin = typeof t.originExternalId === 'string' ? t.originExternalId.trim() : '';
  if (fromOrigin) return fromOrigin;
  const ref = t.sourceRef as Record<string, unknown> | undefined;
  const fromRef = typeof ref?.externalId === 'string' ? ref.externalId.trim() : '';
  return fromRef || null;
}

function resumedTaskCanonicalScore(t: TaskItem): number {
  let base = 20;
  switch (t.status) {
    case 'waiting_approval':
    case 'plan_review':
      base = 50;
      break;
    case 'running':
      base = 45;
      break;
    case 'review':
    case 'completed':
      base = 40;
      break;
    case 'queued':
      base = 30;
      break;
    case 'failed':
      base = 10;
      break;
    case 'cancelled':
      base = 5;
      break;
  }
  return base + (t.originKind === 'external_resumed' ? 2 : 0);
}

export function buildUnifiedSessions(
  tasks: TaskItem[],
  externalSessions: ExternalSessionItem[],
  projects: ProjectItem[],
  localMeta?: LocalThreadMeta,
): UnifiedSessionItem[] {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const taskIdSet = new Set(tasks.map((t) => t.id));
  const taskTitleById = new Map(tasks.map((t) => [t.id, t.title.replace(/^\[接管\]\s*/, '')]));
  const resumedExtKeys = new Set<string>();
  const winnerByExtKey = new Map<string, TaskItem>();
  const attemptCountByExtKey = new Map<string, number>();
  const extractTaskOriginHarnesses = (t: TaskItem): string[] => {
    const ref = t.sourceRef as Record<string, unknown> | undefined;
    const srcH = typeof ref?.sourceHarness === 'string' ? ref.sourceHarness.trim().toLowerCase() : '';
    const origH = (t.originalHarness ?? '').trim().toLowerCase();
    const curH = (t.harness ?? '').trim().toLowerCase();
    return Array.from(new Set([srcH, origH, curH].filter(Boolean)));
  };
  const canonicalTaskExtKey = (t: TaskItem, extId: string): string => {
    const harnesses = extractTaskOriginHarnesses(t);
    const originH = harnesses[0] || (t.harness ?? '').trim().toLowerCase();
    return `${t.hostId}::${originH}::${extId}`;
  };

  for (const t of tasks) {
    const extId = extractTaskExternalId(t);
    if (!extId) continue;
    for (const h of extractTaskOriginHarnesses(t)) {
      resumedExtKeys.add(`${t.hostId}::${h}::${extId}`);
    }
    const extKey = canonicalTaskExtKey(t, extId);
    attemptCountByExtKey.set(extKey, (attemptCountByExtKey.get(extKey) ?? 0) + 1);
    const prev = winnerByExtKey.get(extKey);
    if (!prev) {
      winnerByExtKey.set(extKey, t);
      continue;
    }
    const curScore = resumedTaskCanonicalScore(t);
    const prevScore = resumedTaskCanonicalScore(prev);
    if (
      curScore > prevScore ||
      (curScore === prevScore && parseMs(t.updatedAt || t.createdAt) > parseMs(prev.updatedAt || prev.createdAt))
    ) {
      winnerByExtKey.set(extKey, t);
    }
  }
  const pinnedLocalSet = new Set(localMeta?.pinnedKeys ?? []);
  const settledLocalSet = new Set(localMeta?.settledKeys ?? []);
  const visitedMap = localMeta?.visitedAtByKey ?? {};
  const snoozedMap = localMeta?.snoozedUntilByKey ?? {};
  const customTitleMap = localMeta?.customTitlesByKey ?? {};
  const offlineHostIds = localMeta?.offlineHostIds;
  const out: UnifiedSessionItem[] = [];
  const seenTaskIds = new Set<string>();

  for (const t of tasks) {
    if (seenTaskIds.has(t.id)) {
      continue;
    }
    seenTaskIds.add(t.id);
    const extId = extractTaskExternalId(t);
    let supersededAttempts = 0;
    if (extId) {
      const extKey = canonicalTaskExtKey(t, extId);
      if (winnerByExtKey.get(extKey)?.id !== t.id) {
        continue;
      }
      supersededAttempts = Math.max(0, (attemptCountByExtKey.get(extKey) ?? 1) - 1);
    }

    const proj = projectMap.get(t.projectId) ?? null;
    const key = `task:${t.id}`;
    const updatedIso = t.updatedAt || t.createdAt;
    const updatedMs = parseMs(updatedIso);
    const serverVisitedMs = parseMs(t.lastVisitedAt);
    const localVisitedMs = visitedMap[key] ?? 0;
    const visitedMs = Math.max(serverVisitedMs, localVisitedMs);
    const isManagedOrigin =
      t.originKind !== 'external_resumed' && t.source !== 'external_takeover';
    const unread =
      t.lifecycleState !== 'settled' &&
      updatedMs > 0 &&
      (visitedMs === 0
        ? t.status === 'waiting_approval' ||
          t.status === 'plan_review' ||
          t.status === 'review' ||
          t.status === 'failed' ||
          (t.status === 'completed' && isManagedOrigin)
        : updatedMs > visitedMs + 1000);
    const autoWake =
      t.status === 'waiting_approval' || t.status === 'plan_review' || t.status === 'failed';
    const rawSnooze = snoozedMap[key];
    const snoozedUntil =
      !autoWake && typeof rawSnooze === 'number' ? rawSnooze : null;
    const customTitle = customTitleMap[key]?.trim();
    const parentTitle = t.parentTaskId ? taskTitleById.get(t.parentTaskId) ?? null : null;

    out.push({
      key,
      kind: 'task',
      id: t.id,
      hostId: t.hostId,
      projectId: t.projectId,
      projectLabel:
        proj?.name ??
        (t.projectId.startsWith(SCRATCH_CHAT_PROJECT_PREFIX) ? '自由对话' : '未归类项目'),
      harness: t.harness,
      title: customTitle || t.title.replace(/^\[接管\]\s*/, ''),
      subtitle: t.branchName || (t.source === 'chat' ? '自由对话' : t.status),
      updatedAt: updatedIso,
      status: t.status,
      lifecycleState: t.lifecycleState === 'settled' ? 'settled' : 'active',
      isResident: Boolean(
        t.isResident ||
          t.source === 'resident_evolution' ||
          (t.sourceRef as Record<string, unknown> | undefined)?.residentKind,
      ),
      pinned: Boolean(t.pinnedAt) || pinnedLocalSet.has(key),
      pinOrder: t.pinOrder ?? null,
      unread,
      originKind:
        t.originKind === 'external_resumed' || t.source === 'external_takeover'
          ? 'external_resumed'
          : 'managed',
      isWorktree: t.mode === 'worktree',
      parentTaskId: t.parentTaskId ?? null,
      parentTitle,
      supersededAttempts: supersededAttempts > 0 ? supersededAttempts : undefined,
      role: t.role ?? null,
      snoozedUntil,
      task: t,
    });
  }

  for (const ext of externalSessions) {
    // Defensively skip empty Droid "New Session" and empty Antigravity ACP probe transcripts
    if (
      ext.harness === 'droid' &&
      !ext.activeWriting &&
      !ext.snippet &&
      ext.title.trim().toLowerCase() === 'new session'
    ) {
      continue;
    }
    if (
      ext.harness === 'antigravity' &&
      !ext.activeWriting &&
      !ext.snippet &&
      !ext.cwd &&
      (/^Antigravity\s+Conversation\s+[A-Za-z0-9_-]+$/i.test(ext.title.trim()) ||
        ext.title.trim().toLowerCase() === '(untitled)')
    ) {
      continue;
    }
    // Deduplicate against tasks via either explicit takenOverTaskId OR (hostId, harness, originExternalId),
    // UNLESS the original Desktop session diverged and continued receiving new messages after a CLI fork.
    if (!ext.divergedAfterTakeover) {
      if (ext.takenOverTaskId && taskIdSet.has(ext.takenOverTaskId)) {
        continue;
      }
      if (resumedExtKeys.has(`${ext.hostId}::${ext.harness}::${ext.externalId}`)) {
        continue;
      }
    }
    const { project, isWorktree } = matchExternalToProject(ext, projects);
    const fallbackLabel = project?.name || pathBasename(ext.cwd) || '默认工作区';
    const key = `ext:${ext.id}`;
    const updatedMs = parseMs(ext.updatedAt);
    const localVisitedMs = visitedMap[key] ?? 0;
    const unread = localVisitedMs > 0 && updatedMs > localVisitedMs + 1000;
    const rawSnooze = snoozedMap[key];
    const snoozedUntil = typeof rawSnooze === 'number' ? rawSnooze : null;
    const customTitle = customTitleMap[key]?.trim();

    out.push({
      key,
      kind: 'external',
      id: ext.id,
      hostId: ext.hostId,
      projectId: project?.id ?? null,
      projectLabel: fallbackLabel,
      harness: ext.harness,
      title: customTitle || ext.title,
      subtitle: ext.divergedAfterTakeover
        ? '桌面会话 · 新进展'
        : isWorktree
          ? 'worktree · 本地续聊'
          : '本地续聊',
      updatedAt: ext.updatedAt,
      status: 'external',
      lifecycleState:
        ext.lifecycleState === 'settled' || settledLocalSet.has(key) ? 'settled' : 'active',
      pinned: pinnedLocalSet.has(key),
      pinOrder: null,
      unread,
      originKind: 'external_local',
      activeWriting: offlineHostIds?.has(ext.hostId) ? false : ext.activeWriting,
      isWorktree,
      parentTaskId: null,
      role: null,
      snoozedUntil,
      external: ext,
    });
  }

  out.sort((a, b) => {
    const ta = parseMs(a.updatedAt);
    const tb = parseMs(b.updatedAt);
    return tb - ta;
  });

  return out;
}

/**
 * Computes priority rank for Cmd+J Jump Palette (frozen on modal open so rows never jump under cursor):
 * 0: Needs you (approval / plan_review)
 * 1: Working (running / activeWriting)
 * 2: Failed or unread review/completed
 * 3: Active idle / local external
 * 4: Settled
 */
export function threadAttentionRank(item: UnifiedSessionItem): number {
  if (item.lifecycleState === 'settled') return 4;
  if (item.status === 'waiting_approval' || item.status === 'plan_review') return 0;
  if (item.status === 'running' || item.activeWriting) return 1;
  if (item.status === 'failed' || item.unread || item.status === 'review') return 2;
  return 3;
}

export function rankThreadsForJumpPalette(items: readonly UnifiedSessionItem[]): UnifiedSessionItem[] {
  return [...items].sort((a, b) => {
    const ra = threadAttentionRank(a);
    const rb = threadAttentionRank(b);
    if (ra !== rb) return ra - rb;
    return parseMs(b.updatedAt) - parseMs(a.updatedAt);
  });
}

export type LifecycleBucketKey =
  | 'needs_you'
  | 'pinned'
  | 'active'
  | 'working'
  | 'snoozed'
  | 'settled';

export interface LifecycleBucket {
  key: LifecycleBucketKey;
  label: string;
  rows: UnifiedSessionItem[];
}

export interface NestedSessionNode {
  root: UnifiedSessionItem;
  children: UnifiedSessionItem[];
}

/**
 * Attention-first lifecycle partitioning modeled after T3 Code & Orca:
 * 1. `needs_you`: waiting_approval / plan_review (ALWAYS surfaced at top, auto-waking even if snoozed/pinned)
 * 2. `pinned`: pinned active threads sorted by `pinOrder ASC`, then `updatedAt DESC`
 * 3. `active`: active idle/completed/failed threads (`failed` & `unread` surfaced first)
 * 4. `working`: collapsible background running/activeWriting threads
 * 5. `snoozed`: intentionally deferred threads (auto-woken when `waiting_approval | plan_review | failed`)
 * 6. `settled`: collapsed completed/archived threads
 */
export function partitionLifecycleBuckets(
  items: readonly UnifiedSessionItem[],
  nowMs = Date.now(),
): LifecycleBucket[] {
  const needsYou: UnifiedSessionItem[] = [];
  const pinned: UnifiedSessionItem[] = [];
  const active: UnifiedSessionItem[] = [];
  const working: UnifiedSessionItem[] = [];
  const snoozed: UnifiedSessionItem[] = [];
  const settled: UnifiedSessionItem[] = [];

  for (const item of items) {
    if (item.lifecycleState === 'settled') {
      settled.push(item);
      continue;
    }
    if (item.status === 'waiting_approval' || item.status === 'plan_review') {
      needsYou.push(item);
      continue;
    }
    if (item.pinned) {
      pinned.push(item);
      continue;
    }
    const isSnoozed =
      item.status !== 'failed' &&
      item.snoozedUntil != null &&
      (item.snoozedUntil === INDEFINITE_SNOOZE || item.snoozedUntil > nowMs);
    if (isSnoozed) {
      snoozed.push(item);
      continue;
    }
    if (item.status === 'running' || item.activeWriting) {
      working.push(item);
      continue;
    }
    active.push(item);
  }

  pinned.sort((a, b) => {
    const pa = a.pinOrder ?? Number.MAX_SAFE_INTEGER;
    const pb = b.pinOrder ?? Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return parseMs(b.updatedAt) - parseMs(a.updatedAt);
  });

  working.sort((a, b) => parseMs(b.updatedAt) - parseMs(a.updatedAt));

  active.sort((a, b) => {
    const aPri = a.status === 'failed' ? 0 : a.unread ? 1 : 2;
    const bPri = b.status === 'failed' ? 0 : b.unread ? 1 : 2;
    if (aPri !== bPri) return aPri - bPri;
    return parseMs(b.updatedAt) - parseMs(a.updatedAt);
  });

  const sections: LifecycleBucket[] = [
    { key: 'needs_you', label: '待你处理', rows: needsYou },
    { key: 'pinned', label: '置顶', rows: pinned },
    { key: 'working', label: '运行中', rows: working },
    { key: 'active', label: '活跃', rows: active },
    { key: 'snoozed', label: '已延后', rows: snoozed },
    { key: 'settled', label: '已结案', rows: settled },
  ];
  return sections.filter((s) => s.rows.length > 0);
}

/**
 * Nests child subagent tasks under their `parentTaskId` root within a row list.
 * Orphan children (whose parent is in another bucket, e.g. settled) stay top-level so they are never hidden.
 */
export function nestChildSessions(rows: readonly UnifiedSessionItem[]): NestedSessionNode[] {
  const nodeByTaskId = new Map<string, NestedSessionNode>();
  const ordered: NestedSessionNode[] = [];

  for (const item of rows) {
    const node: NestedSessionNode = { root: item, children: [] };
    if (item.kind === 'task') {
      nodeByTaskId.set(item.id, node);
    }
    ordered.push(node);
  }

  const topLevel: NestedSessionNode[] = [];
  for (const node of ordered) {
    const pid = node.root.parentTaskId;
    if (pid && pid !== node.root.id && nodeByTaskId.has(pid)) {
      nodeByTaskId.get(pid)!.children.push(node.root);
    } else {
      topLevel.push(node);
    }
  }
  return topLevel;
}

export const SIDEBAR_HARNESS_OPTIONS: ReadonlyArray<{
  harness: HarnessKind;
  label: string;
  cls: string;
  alwaysShow: boolean;
}> = [
  { harness: 'codex', label: 'Codex', cls: 'co', alwaysShow: true },
  { harness: 'droid', label: 'Droid', cls: 'dr', alwaysShow: true },
  { harness: 'claude', label: 'Claude Code', cls: 'cl', alwaysShow: true },
  { harness: 'antigravity', label: 'Antigravity', cls: 'an', alwaysShow: true },
  { harness: 'dsh', label: 'DSH', cls: 'ds', alwaysShow: true },
  { harness: 'pty', label: 'PTY', cls: 'co', alwaysShow: false },
];

export function formatSessionCountBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  const n = Math.floor(count);
  return n > 99 ? '99+' : String(n);
}

export function countSessionsByHarness(
  items: ReadonlyArray<{ harness: HarnessKind }>,
): { total: number; byHarness: Record<HarnessKind, number>; other: number } {
  const byHarness: Record<HarnessKind, number> = {
    codex: 0,
    droid: 0,
    claude: 0,
    antigravity: 0,
    dsh: 0,
    pty: 0,
  };
  let other = 0;
  for (const item of items) {
    if (item.harness in byHarness) {
      byHarness[item.harness] += 1;
    } else {
      other += 1;
    }
  }
  return { total: items.length, byHarness, other };
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (d.getFullYear() !== now.getFullYear()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

export function formatFullTimestamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}
