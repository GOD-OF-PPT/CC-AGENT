import type { HarnessKind, TaskStatus } from '@cc-agent/protocol';
import type { ExternalSessionItem, ProjectItem, TaskItem } from '../../lib/api';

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
  activeWriting?: boolean;
  isWorktree?: boolean;
  task?: TaskItem;
  external?: ExternalSessionItem;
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
  const hostProjects = projects.filter((p) => p.hostId === ext.hostId);
  const cwdNorm = normalizeComparePath(ext.cwd);
  if (!cwdNorm) return { project: null, isWorktree: false };

  const isWorktree = cwdNorm.includes('/.codex/worktrees/') || cwdNorm.includes('/.worktrees/');

  // 1. Exact or subdirectory path match
  const direct = hostProjects.find((p) => {
    const pk = normalizeComparePath(p.repoPath);
    return Boolean(pk) && (cwdNorm === pk || cwdNorm.startsWith(`${pk}/`));
  });
  if (direct) return { project: direct, isWorktree };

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

export function buildUnifiedSessions(
  tasks: TaskItem[],
  externalSessions: ExternalSessionItem[],
  projects: ProjectItem[],
): UnifiedSessionItem[] {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const taskIdSet = new Set(tasks.map((t) => t.id));
  const out: UnifiedSessionItem[] = [];

  for (const t of tasks) {
    const proj = projectMap.get(t.projectId) ?? null;
    out.push({
      key: `task:${t.id}`,
      kind: 'task',
      id: t.id,
      hostId: t.hostId,
      projectId: t.projectId,
      projectLabel: proj?.name ?? '未归类项目',
      harness: t.harness,
      title: t.title,
      subtitle: t.branchName || t.status,
      updatedAt: t.updatedAt || t.createdAt,
      status: t.status,
      isWorktree: t.mode === 'worktree',
      task: t,
    });
  }

  for (const ext of externalSessions) {
    // Skip duplicate external entry when already linked to an active task in the list
    if (ext.takenOverTaskId && taskIdSet.has(ext.takenOverTaskId)) {
      continue;
    }
    const { project, isWorktree } = matchExternalToProject(ext, projects);
    const fallbackLabel = project?.name || pathBasename(ext.cwd) || '默认工作区';
    out.push({
      key: `ext:${ext.id}`,
      kind: 'external',
      id: ext.id,
      hostId: ext.hostId,
      projectId: project?.id ?? null,
      projectLabel: fallbackLabel,
      harness: ext.harness,
      title: ext.title,
      subtitle: isWorktree ? 'worktree · 本地历史' : '本地历史',
      updatedAt: ext.updatedAt,
      status: 'external',
      activeWriting: ext.activeWriting,
      isWorktree,
      external: ext,
    });
  }

  out.sort((a, b) => {
    const ta = new Date(a.updatedAt).getTime() || 0;
    const tb = new Date(b.updatedAt).getTime() || 0;
    return tb - ta;
  });

  return out;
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
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}
