import type { HarnessKind } from '@cc-agent/protocol';
import { useMemo, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/primitives';
import {
  projectsApi,
  type HostItem,
  type ProjectItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import {
  formatShortTime,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from './sessionGrouping';

const HARNESS_SHORT: Record<HarnessKind, { label: string; cls: string }> = {
  codex: { label: 'CODEX', cls: 'co' },
  claude: { label: 'CLAUDE', cls: 'cl' },
  droid: { label: 'DROID', cls: 'dr' },
  antigravity: { label: 'AGY', cls: 'an' },
  pty: { label: 'PTY', cls: 'co' },
};

export interface ThreadSidebarProps {
  collapsed: boolean;
  hosts: HostItem[];
  currentHost: HostItem | null;
  projects: ProjectItem[];
  unifiedSessions: UnifiedSessionItem[];
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  selection: WorkbenchSelection;
  syncing?: boolean;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onCloseMobileDrawer?: () => void;
}

export function ThreadSidebar({
  collapsed,
  currentHost,
  projects,
  unifiedSessions,
  worktreeProgressByTask = {},
  selection,
  syncing = false,
  onSelectSession,
  onFocusProject,
  onTogglePin,
  onToggleSettle,
  onRestartThread,
  onDiscoverProjects,
  onProjectCreated,
  onCloseMobileDrawer,
}: ThreadSidebarProps) {
  const [mode, setMode] = useState<'lifecycle' | 'project'>('lifecycle');
  const [query, setQuery] = useState('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({
    settled: true,
  });
  const [showAddProj, setShowAddProj] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjPath, setNewProjPath] = useState('');
  const [addProjBusy, setAddProjBusy] = useState(false);
  const [pressureOpen, setPressureOpen] = useState(false);
  const [pressureDismissedUntil, setPressureDismissedUntil] = useState(0);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return unifiedSessions;
    return unifiedSessions.filter((item) => {
      const hay = `${item.title} ${item.projectLabel} ${item.subtitle} ${item.harness} ${item.external?.cwd ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [unifiedSessions, query]);

  const lifecycleGroups = useMemo(() => {
    const pinned = filtered.filter((i) => i.pinned && i.lifecycleState !== 'settled');
    const working = filtered.filter(
      (i) =>
        !i.pinned &&
        i.lifecycleState !== 'settled' &&
        (i.status === 'running' ||
          i.status === 'waiting_approval' ||
          i.status === 'plan_review' ||
          i.activeWriting),
    );
    const active = filtered.filter(
      (i) =>
        !i.pinned &&
        i.lifecycleState !== 'settled' &&
        i.status !== 'running' &&
        i.status !== 'waiting_approval' &&
        i.status !== 'plan_review' &&
        !i.activeWriting,
    );
    const settled = filtered.filter((i) => i.lifecycleState === 'settled');
    return [
      { key: 'pinned', label: 'Pinned · 置顶', rows: pinned },
      { key: 'active', label: 'Active · 活跃', rows: active },
      { key: 'working', label: 'Working · 运行与待处理', rows: working },
      { key: 'settled', label: 'Settled · 已结案', rows: settled },
    ].filter((g) => g.rows.length > 0);
  }, [filtered]);

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { groupId: string; projectId: string | null; name: string; repoPath?: string; rows: UnifiedSessionItem[] }
    >();
    const q = query.trim().toLowerCase();

    for (const p of projects) {
      if (q && !p.name.toLowerCase().includes(q) && !p.repoPath.toLowerCase().includes(q)) {
        // Still allow project to show if it has matching threads below
      }
      map.set(p.id, {
        groupId: p.id,
        projectId: p.id,
        name: p.name,
        repoPath: p.repoPath,
        rows: [],
      });
    }

    for (const item of filtered) {
      const gid = item.projectId ?? `label:${item.projectLabel}`;
      let grp = map.get(gid);
      if (!grp) {
        grp = {
          groupId: gid,
          projectId: item.projectId,
          name: item.projectLabel,
          repoPath: item.external?.cwd ?? undefined,
          rows: [],
        };
        map.set(gid, grp);
      }
      grp.rows.push(item);
    }

    const list = Array.from(map.values()).filter((g) => {
      if (!q) return true;
      return g.rows.length > 0 || g.name.toLowerCase().includes(q);
    });
    const latestMsOf = (rows: UnifiedSessionItem[]) => {
      let max = 0;
      for (const r of rows) {
        const t = Date.parse(r.updatedAt);
        if (Number.isFinite(t) && t > max) max = t;
      }
      return max;
    };
    list.sort((a, b) => {
      const aHas = a.rows.length > 0;
      const bHas = b.rows.length > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) {
        const aFallback = a.groupId === 'label:默认工作区';
        const bFallback = b.groupId === 'label:默认工作区';
        if (aFallback !== bFallback) return aFallback ? 1 : -1;
        const aLatest = latestMsOf(a.rows);
        const bLatest = latestMsOf(b.rows);
        if (bLatest !== aLatest) return bLatest - aLatest;
        if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
      }
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [projects, filtered, query]);

  // Host resource pressure check (>= 88% RAM or < 10 GiB free disk)
  const hostPressure = useMemo(() => {
    if (!currentHost?.online || !currentHost.metrics) return null;
    if (Date.now() < pressureDismissedUntil) return null;
    const m = currentHost.metrics;
    const memPct =
      m.memTotalBytes && m.memUsedBytes && m.memTotalBytes > 0
        ? Math.round((m.memUsedBytes / m.memTotalBytes) * 100)
        : null;
    const freeGb =
      typeof m.diskFreeBytes === 'number' && m.diskFreeBytes >= 0
        ? +(m.diskFreeBytes / (1024 ** 3)).toFixed(1)
        : null;
    const highMem = memPct !== null && memPct >= 88;
    const lowDisk = freeGb !== null && freeGb < 10;
    if (!highMem && !lowDisk) return null;
    return {
      hostName: currentHost.name,
      memPct,
      freeGb,
      summary: highMem
        ? `${currentHost.name} 内存吃紧 (${memPct}%)`
        : `${currentHost.name} 磁盘空间不足 (${freeGb} GB)`,
    };
  }, [currentHost, pressureDismissedUntil]);

  function toggleSection(key: string) {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function isSelected(item: UnifiedSessionItem): boolean {
    if (item.kind === 'task' && selection.kind === 'task') return selection.id === item.id;
    if (item.kind === 'external' && selection.kind === 'external') return selection.id === item.id;
    return false;
  }

  function handleSelect(item: UnifiedSessionItem) {
    onSelectSession(item.kind === 'task' ? { kind: 'task', id: item.id } : { kind: 'external', id: item.id });
    onCloseMobileDrawer?.();
  }

  async function handleQuickAddProject(e: FormEvent) {
    e.preventDefault();
    if (!currentHost || !newProjName.trim() || !newProjPath.trim()) return;
    setAddProjBusy(true);
    try {
      const created = await projectsApi.create({
        hostId: currentHost.id,
        name: newProjName.trim(),
        repoPath: newProjPath.trim(),
      });
      onProjectCreated?.(created);
      setNewProjName('');
      setNewProjPath('');
      setShowAddProj(false);
    } catch {
      // ignore inline failure
    } finally {
      setAddProjBusy(false);
    }
  }

  function renderGlyph(item: UnifiedSessionItem) {
    if (item.status === 'running' || item.activeWriting) {
      return <span className="v3-spinner" title="运行中" />;
    }
    if (item.status === 'waiting_approval' || item.status === 'plan_review') {
      return (
        <span className="v3-glyph-q" title="待确认 / 待审批">
          ?
        </span>
      );
    }
    if (item.status === 'failed') {
      return <span className="cc-dot red" title="失败" />;
    }
    if (item.status === 'completed' || item.status === 'review') {
      return <span className="cc-dot online" title="已完成" />;
    }
    return <span className="cc-dot offline" title="空闲" />;
  }

  function renderRow(item: UnifiedSessionItem) {
    const selected = isSelected(item);
    const hTag = HARNESS_SHORT[item.harness] ?? HARNESS_SHORT.codex;
    const isSettled = item.lifecycleState === 'settled';
    const wtProg = item.kind === 'task' ? worktreeProgressByTask[item.id] : undefined;
    const showWtProgress = Boolean(wtProg && wtProg.phase !== 'ready');
    const showRestart =
      item.kind === 'task' && (item.status === 'failed' || item.status === 'cancelled');

    return (
      <div
        key={item.key}
        role="button"
        tabIndex={0}
        className={`v3-thread-row ${selected ? 'selected' : ''} ${item.unread ? 'unread' : ''} ${isSettled ? 'receded' : ''}`}
        onClick={() => handleSelect(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelect(item);
          }
        }}
        title={item.title}
      >
        <div className="v3-thread-glyph">{renderGlyph(item)}</div>
        <div className="v3-thread-body">
          <div className="v3-thread-top">
            <span className="v3-thread-title">{item.title}</span>
            <span className="v3-thread-time">{formatShortTime(item.updatedAt)}</span>
          </div>
          <div className="v3-thread-sub">
            <span className={`cc-htag ${hTag.cls}`}>{hTag.label}</span>
            <span className="v3-thread-project">
              {item.projectLabel}
              {item.task?.branchName ? ` · ${item.task.branchName}` : ''}
            </span>
            {item.originKind === 'external_local' && (
              <span className="v3-origin-tag">本地续聊</span>
            )}
            {showRestart && onRestartThread && (
              <button
                type="button"
                className="v3-restart-chip"
                onClick={(e) => {
                  e.stopPropagation();
                  onRestartThread(item);
                }}
              >
                Restart
              </button>
            )}
          </div>
          {showWtProgress && wtProg && (
            <div className="v3-wt-progress">
              <div className="v3-wt-progress-text">
                {wtProg.requiresApproval ? '⚠ 需确认 Setup 脚本' : wtProg.message}
              </div>
              <div className="v3-wt-progress-track">
                <div
                  className={`v3-wt-progress-bar ${wtProg.requiresApproval ? 'warn' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(12, wtProg.percent ?? 40))}%` }}
                />
              </div>
            </div>
          )}
        </div>
        <div className="v3-thread-actions">
          <button
            type="button"
            className="v3-thread-action-btn"
            title={item.pinned ? '取消置顶' : '置顶会话'}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin(item);
            }}
          >
            {item.pinned ? '★' : '☆'}
          </button>
          <button
            type="button"
            className="v3-thread-action-btn"
            title={isSettled ? '恢复到 Active' : '结案 Settle (5s 可 ⌘Z 撤销)'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSettle(item);
            }}
          >
            {isSettled ? '↩' : '✓'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <aside className={`v3-sidebar ${collapsed ? 'collapsed' : ''}`} aria-label="会话列表">
      <div className="v3-sidebar-controls">
        <div style={{ display: 'flex', gap: 5 }}>
          <div className="v3-search-box" style={{ flex: 1 }}>
            <span style={{ color: 'var(--quiet)', fontSize: 12 }}>⌕</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选会话、项目或分支…"
            />
          </div>
          <button
            type="button"
            className="v3-pill"
            style={{ width: 28, height: 28, padding: 0, justifyContent: 'center' }}
            title="登记宿主机本地项目目录"
            onClick={() => setShowAddProj((v) => !v)}
          >
            +
          </button>
        </div>

        {showAddProj && (
          <form onSubmit={handleQuickAddProject} className="cc-rail-add-form">
            <input
              className="cc-input"
              style={{ height: 28, fontSize: 12 }}
              required
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
              placeholder="项目名称（如 my-app）"
            />
            <input
              className="cc-input mono"
              style={{ height: 28, fontSize: 11.5 }}
              required
              value={newProjPath}
              onChange={(e) => setNewProjPath(e.target.value)}
              placeholder={currentHost?.cloneRoot ? `${currentHost.cloneRoot}/my-app` : 'E:/githome/my-app'}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowAddProj(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={addProjBusy}>
                登记
              </Button>
            </div>
          </form>
        )}

        <div className="v3-seg-row">
          <div className="v3-segmented" role="tablist">
            <button
              type="button"
              className={mode === 'lifecycle' ? 'active' : ''}
              onClick={() => setMode('lifecycle')}
            >
              生命周期
            </button>
            <button
              type="button"
              className={mode === 'project' ? 'active' : ''}
              onClick={() => setMode('project')}
            >
              按项目分组
            </button>
          </div>
          {onDiscoverProjects && (
            <button
              type="button"
              className="v3-pill"
              style={{ height: 24, padding: '0 7px', fontSize: 11 }}
              disabled={syncing || !currentHost?.online}
              onClick={onDiscoverProjects}
              title="同步宿主机项目与本地 CLI 历史"
            >
              {syncing ? '同步中…' : '↻ 同步'}
            </button>
          )}
        </div>
      </div>

      <div className="v3-sidebar-scroll">
        {mode === 'lifecycle' ? (
          lifecycleGroups.length === 0 ? (
            <div style={{ padding: '16px 8px', color: 'var(--quiet)', fontSize: 12 }}>
              暂无匹配会话。点击右上角「+ 新建会话」或点击「↻ 同步」扫描宿主机。
            </div>
          ) : (
            lifecycleGroups.map((sec) => {
              const isClosed = Boolean(collapsedSections[sec.key]);
              return (
                <div key={sec.key} className="v3-rail-section">
                  <button
                    type="button"
                    className="v3-rail-section-head"
                    onClick={() => toggleSection(sec.key)}
                  >
                    <span>{isClosed ? '▸' : '▾'}</span>
                    <span>{sec.label}</span>
                    <span className="v3-rail-section-count">{sec.rows.length}</span>
                  </button>
                  {!isClosed && sec.rows.slice(0, 60).map(renderRow)}
                </div>
              );
            })
          )
        ) : projectGroups.length === 0 ? (
          <div style={{ padding: '16px 8px', color: 'var(--quiet)', fontSize: 12 }}>
            暂无项目。点击上方「+」登记目录或点击「↻ 同步」。
          </div>
        ) : (
          projectGroups.map((grp) => {
            const key = `p:${grp.groupId}`;
            const isClosed = Boolean(collapsedSections[key]);
            return (
              <div key={key} className="v3-rail-section">
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <button
                    type="button"
                    className="v3-rail-section-head"
                    style={{ flex: 1 }}
                    onClick={() => {
                      toggleSection(key);
                      if (grp.projectId) onFocusProject?.(grp.projectId);
                    }}
                    title={grp.repoPath || grp.name}
                  >
                    <span>{isClosed ? '▸' : '▾'}</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {grp.name}
                    </span>
                    <span className="v3-rail-section-count">{grp.rows.length}</span>
                  </button>
                  <button
                    type="button"
                    className="v3-thread-action-btn"
                    title={`在 ${grp.name} 新建会话`}
                    onClick={() => {
                      onSelectSession({ kind: 'new', projectId: grp.projectId });
                      onCloseMobileDrawer?.();
                    }}
                  >
                    +
                  </button>
                </div>
                {!isClosed &&
                  (grp.rows.length === 0 ? (
                    <button
                      type="button"
                      className="cc-proj-empty-cta"
                      onClick={() => {
                        onSelectSession({ kind: 'new', projectId: grp.projectId });
                        onCloseMobileDrawer?.();
                      }}
                    >
                      发起此项目的首个会话
                    </button>
                  ) : (
                    grp.rows.slice(0, 40).map(renderRow)
                  ))}
              </div>
            );
          })
        )}
      </div>

      {hostPressure && (
        <button
          type="button"
          className="v3-pressure-pill"
          onClick={() => setPressureOpen(true)}
        >
          <span>⚠ {hostPressure.summary}</span>
          <span style={{ textDecoration: 'underline', fontSize: 11 }}>详情</span>
        </button>
      )}

      {pressureOpen && hostPressure && (
        <div
          className="v3-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPressureOpen(false);
          }}
        >
          <div className="v3-modal-card" style={{ maxWidth: 460 }}>
            <div className="v3-modal-head">
              <strong style={{ fontSize: 13.5 }}>宿主机资源告警 · {hostPressure.hostName}</strong>
              <Button size="sm" variant="ghost" onClick={() => setPressureOpen(false)}>
                关闭
              </Button>
            </div>
            <div style={{ padding: 16, display: 'grid', gap: 12 }}>
              <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>
                {hostPressure.memPct !== null && `内存占用 ${hostPressure.memPct}%`}
                {hostPressure.memPct !== null && hostPressure.freeGb !== null ? ' · ' : ''}
                {hostPressure.freeGb !== null && `可用磁盘 ${hostPressure.freeGb} GB`}
                。建议结案闲置会话或清理旧 Worktree 以避免宿主机卡顿。
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPressureDismissedUntil(Date.now() + 60 * 60 * 1000);
                    setPressureOpen(false);
                  }}
                >
                  1 小时内忽略
                </Button>
                <Button size="sm" variant="primary" onClick={() => setPressureOpen(false)}>
                  知道了
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
