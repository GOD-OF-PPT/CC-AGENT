import type { HarnessKind } from '@cc-agent/protocol';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  buildUnifiedSessions,
  formatShortTime,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import {
  projectsApi,
  type AuthUser,
  type ExternalSessionItem,
  type HostItem,
  type ProjectItem,
  type TaskItem,
} from '../../lib/api';
import { LogoutIcon, ServerIcon, SettingsIcon, ShieldIcon, TerminalIcon } from '../ui/icons';
import { Badge, Button, StatusDot, ThemeToggle } from '../ui/primitives';

export type NavTab =
  | 'workbench'
  | 'inbox'
  | 'board'
  | 'plan'
  | 'timeline'
  | 'diff'
  | 'workflows'
  | 'automations'
  | 'quotas'
  | 'terminal';

interface AppShellProps {
  user: AuthUser;
  theme: 'dark' | 'light';
  wsConnected: boolean;
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  externalSessions?: ExternalSessionItem[];
  pendingApprovalCount: number;
  selectedHostId: string | null;
  selection: WorkbenchSelection;
  activeTab: NavTab;
  syncing?: boolean;
  onSelectTab: (tab: NavTab) => void;
  onSelectHost: (hostId: string) => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenNewTask: () => void;
  onOpenSettings: () => void;
  onOpenSearch: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: ReactNode;
}

type RailFilter = 'all' | 'active' | 'approval' | 'cloud' | 'local';

const HARNESS_SHORT: Record<HarnessKind, { label: string; cls: string }> = {
  codex: { label: 'CODEX', cls: 'co' },
  claude: { label: 'CLAUDE', cls: 'cl' },
  droid: { label: 'DROID', cls: 'dr' },
  antigravity: { label: 'AGY', cls: 'an' },
  pty: { label: 'PTY', cls: 'co' },
};

function loadPinnedKeys(): string[] {
  try {
    const raw = localStorage.getItem('cc_pinned_sessions');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function AppShell({
  user,
  theme,
  wsConnected,
  hosts,
  projects,
  tasks,
  externalSessions = [],
  pendingApprovalCount,
  selectedHostId,
  selection,
  activeTab,
  syncing = false,
  onSelectTab,
  onSelectHost,
  onSelectSession,
  onFocusProject,
  onDiscoverProjects,
  onProjectCreated,
  onOpenNewTask,
  onOpenSettings,
  onOpenSearch,
  onToggleTheme,
  onLogout,
  children,
}: AppShellProps) {
  const [harnessFilter, setHarnessFilter] = useState<'all' | HarnessKind>('all');
  const [railQuery, setRailQuery] = useState('');
  const [railFilter, setRailFilter] = useState<RailFilter>('all');
  const [groupByProject, setGroupByProject] = useState(true);
  const [pinnedKeys, setPinnedKeys] = useState<string[]>(() => loadPinnedKeys());
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showAddProj, setShowAddProj] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjPath, setNewProjPath] = useState('');
  const [addProjBusy, setAddProjBusy] = useState(false);

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const currentHost =
    activeHosts.find((h) => h.id === selectedHostId) ??
    activeHosts.find((h) => h.online) ??
    activeHosts[0] ??
    null;

  const allUnified = useMemo(
    () => buildUnifiedSessions(tasks, externalSessions, projects),
    [tasks, externalSessions, projects],
  );

  // Global harness counts shown in Top Header Bar
  const harnessCounts = useMemo(() => {
    const counts = { all: allUnified.length, codex: 0, claude: 0, droid: 0, antigravity: 0 };
    for (const item of allUnified) {
      if (item.harness === 'codex') counts.codex++;
      else if (item.harness === 'claude') counts.claude++;
      else if (item.harness === 'droid') counts.droid++;
      else if (item.harness === 'antigravity') counts.antigravity++;
    }
    return counts;
  }, [allUnified]);

  const filteredSessions = useMemo(() => {
    const q = railQuery.trim().toLowerCase();
    return allUnified.filter((item) => {
      if (harnessFilter !== 'all' && item.harness !== harnessFilter) return false;
      if (railFilter === 'active' && item.status !== 'running' && !item.activeWriting) return false;
      if (
        railFilter === 'approval' &&
        item.status !== 'waiting_approval' &&
        item.status !== 'plan_review'
      ) {
        return false;
      }
      if (railFilter === 'cloud' && item.kind !== 'task') return false;
      if (railFilter === 'local' && item.kind !== 'external') return false;
      if (q) {
        const hay = `${item.title} ${item.projectLabel} ${item.id} ${item.external?.cwd ?? ''} ${item.subtitle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allUnified, harnessFilter, railFilter, railQuery]);

  const pinnedItems = useMemo(
    () => filteredSessions.filter((s) => pinnedKeys.includes(s.key)),
    [filteredSessions, pinnedKeys],
  );

  // Build project folder groups (registered projects + any unmatched group)
  const projectGroups = useMemo(() => {
    const groups: Array<{
      groupId: string;
      projectId: string | null;
      name: string;
      repoPath: string;
      items: UnifiedSessionItem[];
    }> = [];
    const byProjectId = new Map<string, (typeof groups)[number]>();

    const q = railQuery.trim().toLowerCase();
    for (const p of projects) {
      const g = {
        groupId: p.id,
        projectId: p.id,
        name: p.name,
        repoPath: p.repoPath,
        items: [] as UnifiedSessionItem[],
      };
      byProjectId.set(p.id, g);
      groups.push(g);
    }

    const unmatchedByName = new Map<string, (typeof groups)[number]>();

    for (const s of filteredSessions) {
      if (s.projectId && byProjectId.has(s.projectId)) {
        byProjectId.get(s.projectId)!.items.push(s);
      } else {
        const label = s.projectLabel || '默认工作区';
        let g = unmatchedByName.get(label);
        if (!g) {
          g = {
            groupId: `unmatched:${label}`,
            projectId: null,
            name: label,
            repoPath: s.external?.cwd || '',
            items: [],
          };
          unmatchedByName.set(label, g);
          groups.push(g);
        }
        g.items.push(s);
      }
    }

    // When filtering by search/harness/status, hide empty groups unless project name matches query
    const visible = groups.filter((g) => {
      if (g.items.length > 0) return true;
      if (harnessFilter !== 'all' || railFilter !== 'all') return false;
      if (q && !g.name.toLowerCase().includes(q) && !g.repoPath.toLowerCase().includes(q)) return false;
      return true;
    });

    // Sort groups by most recent session activity (or item count)
    visible.sort((a, b) => {
      const ta = a.items[0] ? new Date(a.items[0].updatedAt).getTime() : 0;
      const tb = b.items[0] ? new Date(b.items[0].updatedAt).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return b.items.length - a.items.length;
    });

    return visible;
  }, [projects, filteredSessions, harnessFilter, railFilter, railQuery]);

  function togglePin(key: string) {
    setPinnedKeys((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [key, ...prev];
      try {
        localStorage.setItem('cc_pinned_sessions', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

  function toggleGroup(groupId: string) {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }

  function isSelected(item: UnifiedSessionItem): boolean {
    if (activeTab !== 'workbench') return false;
    return selection.kind === item.kind && selection.id === item.id;
  }

  function handleClickSession(item: UnifiedSessionItem) {
    onSelectSession({ kind: item.kind, id: item.id });
    if (activeTab !== 'workbench') onSelectTab('workbench');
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
      onSelectSession({ kind: 'new', projectId: created.id });
      onSelectTab('workbench');
    } catch {
      // ignore
    } finally {
      setAddProjBusy(false);
    }
  }

  function renderSessionRow(item: UnifiedSessionItem, showProjectSub: boolean) {
    const hTag = HARNESS_SHORT[item.harness] ?? HARNESS_SHORT.codex;
    const pinned = pinnedKeys.includes(item.key);
    const active = isSelected(item);
    return (
      <div
        key={item.key}
        role="button"
        tabIndex={0}
        className={`cc-rail-item ${active ? 'active' : ''}`}
        onClick={() => handleClickSession(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleClickSession(item);
          }
        }}
        title={item.title}
      >
        <div className="cc-rail-item-top">
          <span className={`cc-htag ${hTag.cls}`}>{hTag.label}</span>
          <span className="cc-rail-item-title">{item.title}</span>
          <button
            type="button"
            className={`cc-pin-btn ${pinned ? 'pinned' : ''}`}
            title={pinned ? '取消置顶' : '置顶会话'}
            onClick={(e) => {
              e.stopPropagation();
              togglePin(item.key);
            }}
          >
            {pinned ? '★' : '☆'}
          </button>
        </div>
        <div className="cc-rail-item-meta">
          <span className="cc-rail-item-sub">
            {item.status === 'running' ? (
              <StatusDot status="online" />
            ) : item.status === 'waiting_approval' || item.status === 'plan_review' || item.activeWriting ? (
              <StatusDot status="amber" />
            ) : item.status === 'failed' ? (
              <StatusDot status="red" />
            ) : null}
            <span>{showProjectSub ? item.projectLabel : item.subtitle}</span>
          </span>
          <span className="mono cc-rail-time">{formatShortTime(item.updatedAt)}</span>
        </div>
      </div>
    );
  }

  const isWorkbenchEdgeToEdge = activeTab === 'workbench';

  return (
    <div className="cc-shell">
      {/* Top Global Command Header (matches ELMO WORKBENCH reference screenshot) */}
      <header className="cc-appbar">
        <div className="cc-appbar-left">
          <button
            type="button"
            className="cc-brand-btn"
            onClick={() => onSelectTab('workbench')}
            title="返回会话轨主工作台"
          >
            <div className="cc-brand-mark">CC</div>
            <strong style={{ color: 'var(--ink)', fontSize: 13, letterSpacing: '0.02em' }}>
              CC-AGENT
            </strong>
          </button>

          {/* Harness Filter Pills with Live Counts */}
          <div className="cc-harness-pills" role="group" aria-label="按执行器筛选会话">
            {(
              [
                ['all', 'ALL', harnessCounts.all],
                ['codex', 'CODEX', harnessCounts.codex],
                ['claude', 'CLAUDE', harnessCounts.claude],
                ['droid', 'DROID', harnessCounts.droid],
                ['antigravity', 'AGY', harnessCounts.antigravity],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                className={`cc-hpill ${harnessFilter === key ? 'active' : ''}`}
                onClick={() => {
                  setHarnessFilter(key);
                  if (activeTab !== 'workbench') onSelectTab('workbench');
                }}
              >
                <span>{label}</span>
                <span className="cc-hpill-count mono">{count}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="cc-appbar-right">
          {/* Host Status & Sync Pill */}
          <div className="cc-host-pill">
            <StatusDot status={currentHost?.online && wsConnected ? 'online' : 'offline'} />
            {activeHosts.length > 1 ? (
              <select
                className="cc-host-select"
                value={currentHost?.id ?? ''}
                onChange={(e) => onSelectHost(e.target.value)}
                aria-label="选择宿主机"
              >
                {activeHosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text)' }}>
                {currentHost ? currentHost.name : '未连接主机'}
              </span>
            )}
            {currentHost?.online && currentHost.version === '0.1.0' && (
              <button
                type="button"
                className="cc-sync-inline"
                style={{ color: 'var(--amber)' }}
                onClick={onOpenSettings}
                title="宿主机 cc-host v0.1.0 可一键升级至 v0.2.0（查看设置）"
              >
                ↑v0.2
              </button>
            )}
            {onDiscoverProjects && (
              <button
                type="button"
                className="cc-sync-inline"
                disabled={syncing || !currentHost?.online}
                onClick={onDiscoverProjects}
                title="扫描宿主机本地项目与 CLI 历史会话"
              >
                {syncing ? '同步中…' : '同步'}
              </button>
            )}
          </div>

          <Button type="button" variant="primary" size="sm" onClick={onOpenNewTask}>
            + 新建任务
          </Button>

          {/* Compact View Switchers (keeps left sidebar 100% clean + preserves Playwright selectors) */}
          <nav className="cc-top-views" aria-label="视图切换">
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'workbench' ? 'active' : ''}`}
              onClick={() => onSelectTab('workbench')}
            >
              会话轨
            </button>
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'board' ? 'active' : ''}`}
              onClick={() => onSelectTab('board')}
            >
              任务看板 (7列)
            </button>
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'inbox' ? 'active' : ''}`}
              onClick={() => onSelectTab('inbox')}
            >
              收件箱
              {pendingApprovalCount > 0 && <Badge tone="amber">{pendingApprovalCount}</Badge>}
            </button>
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'workflows' ? 'active' : ''}`}
              onClick={() => onSelectTab('workflows')}
            >
              工作流
            </button>
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'quotas' ? 'active' : ''}`}
              onClick={() => onSelectTab('quotas')}
            >
              额度与切换
            </button>
            <button
              type="button"
              className={`cc-view-btn ${activeTab === 'automations' ? 'active' : ''}`}
              onClick={() => onSelectTab('automations')}
            >
              自动化与用量
            </button>
          </nav>

          <Button type="button" variant="ghost" size="sm" onClick={onOpenSearch} title="全局搜索 (Cmd/Ctrl+K)">
            <span className="mono" style={{ fontSize: 11.5 }}>⌘K</span>
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onOpenSettings} title="系统设置、宿主机配对与手机端安装">
            <SettingsIcon size={14} /> 设置
          </Button>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <Button type="button" variant="ghost" size="sm" onClick={onLogout} title={`退出 (${user.displayName})`}>
            <LogoutIcon size={14} />
          </Button>
        </div>
      </header>

      <div className="cc-body">
        {/* Pure Left Session & Project Rail (NO settings/menu clutter!) */}
        <aside className="cc-sidebar cc-session-rail" aria-label="项目与会话列表">
          <div className="cc-rail-head">
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="cc-input cc-rail-search"
                value={railQuery}
                onChange={(e) => setRailQuery(e.target.value)}
                placeholder="搜索会话 / ID / 目录..."
              />
              <button
                type="button"
                className="cc-rail-add-btn"
                title="手动登记宿主机本地项目目录"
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

            <div className="cc-rail-filters">
              {(
                [
                  ['all', '全部'],
                  ['active', '进行中'],
                  ['approval', '待审批'],
                  ['cloud', '云端'],
                  ['local', '本地'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`cc-rfilter ${railFilter === key ? 'active' : ''}`}
                  onClick={() => setRailFilter(key)}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                className={`cc-rfilter ${groupByProject ? 'active' : ''}`}
                style={{ marginLeft: 'auto' }}
                onClick={() => setGroupByProject((v) => !v)}
                title="切换按项目目录分组 / 按时间平铺"
              >
                分组
              </button>
            </div>
          </div>

          <div className="cc-rail-scroll">
            {/* Pinned Sessions */}
            {pinnedItems.length > 0 && (
              <div className="cc-rail-section">
                <div className="cc-rail-section-label">PINNED · 已置顶</div>
                <div className="cc-rail-list">
                  {pinnedItems.map((item) => renderSessionRow(item, true))}
                </div>
              </div>
            )}

            {/* Project Accordion Tree OR Flat Chronological List */}
            {groupByProject ? (
              projectGroups.length === 0 ? (
                <div className="cc-rail-empty">
                  暂无匹配项目或会话。点击顶部「同步」扫描宿主机，或点击右上角「+」登记目录。
                </div>
              ) : (
                <div className="cc-rail-groups">
                  {projectGroups.map((group) => {
                    const isCollapsed = Boolean(collapsedGroups[group.groupId]);
                    const isNewFocused =
                      activeTab === 'workbench' &&
                      selection.kind === 'new' &&
                      selection.projectId === group.projectId;
                    return (
                      <div key={group.groupId} className="cc-proj-group">
                        <div className={`cc-proj-header ${isNewFocused ? 'active' : ''}`}>
                          <button
                            type="button"
                            className="cc-proj-toggle"
                            onClick={() => {
                              toggleGroup(group.groupId);
                              if (group.projectId) onFocusProject?.(group.projectId);
                            }}
                            title={group.repoPath || group.name}
                          >
                            <span className="cc-proj-chev">{isCollapsed ? '▸' : '▾'}</span>
                            <span className="cc-proj-name">{group.name}</span>
                            <span className="cc-proj-count mono">{group.items.length}</span>
                          </button>
                          <button
                            type="button"
                            className="cc-proj-plus"
                            title={`在 ${group.name} 新建会话`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectSession({ kind: 'new', projectId: group.projectId });
                              onSelectTab('workbench');
                            }}
                          >
                            +
                          </button>
                        </div>

                        {!isCollapsed && (
                          <div className="cc-rail-list cc-proj-items">
                            {group.items.length === 0 ? (
                              <button
                                type="button"
                                className="cc-proj-empty-cta"
                                onClick={() => {
                                  onSelectSession({ kind: 'new', projectId: group.projectId });
                                  onSelectTab('workbench');
                                }}
                              >
                                点击进入项目预览 / 发起首个会话
                              </button>
                            ) : (
                              group.items.slice(0, 40).map((item) => renderSessionRow(item, false))
                            )}
                            {group.items.length > 40 && (
                              <div className="cc-rail-more">
                                仅展示最近 40 条（共 {group.items.length} 条），可用顶部搜索框过滤
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            ) : filteredSessions.length === 0 ? (
              <div className="cc-rail-empty">无匹配会话。</div>
            ) : (
              <div className="cc-rail-list">
                {filteredSessions.slice(0, 80).map((item) => renderSessionRow(item, true))}
              </div>
            )}
          </div>
        </aside>

        <main className={`cc-main ${isWorkbenchEdgeToEdge ? 'cc-main-ide' : ''}`}>{children}</main>
      </div>

      {/* iOS Mobile 5-Tab Bar preserved for Mobile viewport & Playwright tests */}
      <nav className="cc-mobile-tabbar" aria-label="底部导航">
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'inbox' ? 'active' : ''}`}
          onClick={() => onSelectTab('inbox')}
        >
          <ShieldIcon size={18} />
          <span>收件箱{pendingApprovalCount > 0 ? `(${pendingApprovalCount})` : ''}</span>
        </button>
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'workbench' ? 'active' : ''}`}
          onClick={() => onSelectTab('workbench')}
        >
          <ServerIcon size={18} />
          <span>任务</span>
        </button>
        <button type="button" className="cc-mobile-tab" onClick={onOpenNewTask}>
          <span style={{ fontSize: 18, fontWeight: 700, color: 'var(--blue)' }}>+</span>
          <span>新建</span>
        </button>
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'quotas' ? 'active' : ''}`}
          onClick={() => onSelectTab('quotas')}
        >
          <TerminalIcon size={18} />
          <span>额度</span>
        </button>
        <button
          type="button"
          className="cc-mobile-tab"
          onClick={onOpenSettings}
        >
          <SettingsIcon size={18} />
          <span>我的</span>
        </button>
      </nav>
    </div>
  );
}
