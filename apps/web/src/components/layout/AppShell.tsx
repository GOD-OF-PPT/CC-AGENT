import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type QuotaStateItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { formatQuotaCountdown } from '../../features/workbench/RightInspectorDock';
import { ThreadSidebar } from '../../features/workbench/ThreadSidebar';
import type {
  UnifiedSessionItem,
  WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  LogoutIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SidebarIcon,
} from '../ui/icons';
import { Button, ThemeToggle } from '../ui/primitives';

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

const SIDEBAR_WIDTH_KEY = 'cc_sidebar_w_v3';

function loadSavedSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 220 && n <= 420) return Math.round(n);
  } catch {
    // ignore
  }
  return 268;
}

interface AppShellProps {
  user: AuthUser;
  theme: 'dark' | 'light';
  wsSnapshot: WsPhaseSnapshot;
  hosts: HostItem[];
  projects: ProjectItem[];
  unifiedSessions: UnifiedSessionItem[];
  quotas?: QuotaStateItem[];
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  pendingApprovalCount: number;
  selectedHostId: string | null;
  selection: WorkbenchSelection;
  syncing?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebarCollapsed?: () => void;
  onSelectHost: (hostId: string) => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void;
  onRenameSession?: (item: UnifiedSessionItem, nextTitle: string) => void;
  onSnoozeSession?: (item: UnifiedSessionItem, untilMs: number | null) => void;
  onBatchSettleCompleted?: (items: UnifiedSessionItem[]) => void;
  onDropFilesOnSession?: (item: UnifiedSessionItem, files: File[]) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenNewTask: () => void;
  onOpenSettings: (tab?: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => void;
  onOpenJumpPalette: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows') => void;
  onProbeWs?: () => void;
  onProbeOrReconnect: () => void;
  onJumpToPendingApproval?: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: ReactNode;
}

export function AppShell({
  user,
  theme,
  wsSnapshot,
  hosts,
  projects,
  unifiedSessions,
  quotas = [],
  worktreeProgressByTask = {},
  pendingApprovalCount,
  selectedHostId,
  selection,
  syncing = false,
  sidebarCollapsed: controlledCollapsed,
  onToggleSidebarCollapsed,
  onSelectHost,
  onSelectSession,
  onFocusProject,
  onTogglePin,
  onToggleSettle,
  onRenameSession,
  onSnoozeSession,
  onBatchSettleCompleted,
  onDropFilesOnSession,
  onRestartThread,
  onDiscoverProjects,
  onProjectCreated,
  onOpenNewTask,
  onOpenSettings,
  onOpenJumpPalette,
  onOpenSecondaryView,
  onProbeWs,
  onProbeOrReconnect,
  onJumpToPendingApproval,
  onToggleTheme,
  onLogout,
  children,
}: AppShellProps) {
  const [internalCollapsed, setInternalCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 860,
  );
  const sidebarCollapsed = controlledCollapsed ?? internalCollapsed;
  const toggleSidebar = () => {
    if (onToggleSidebarCollapsed) onToggleSidebarCollapsed();
    else setInternalCollapsed((v) => !v);
  };

  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSavedSidebarWidth);
  const [hostFilterId, setHostFilterId] = useState<string | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [viewsMenuOpen, setViewsMenuOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hostMenuRef = useRef<HTMLDivElement | null>(null);
  const viewsMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Global Cmd/Ctrl+B toggles left thread sidebar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [controlledCollapsed, onToggleSidebarCollapsed]);

  // Close header popovers on outside click / Escape
  useEffect(() => {
    if (!hostMenuOpen && !viewsMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (hostMenuOpen && hostMenuRef.current && !hostMenuRef.current.contains(e.target as Node)) {
        setHostMenuOpen(false);
      }
      if (viewsMenuOpen && viewsMenuRef.current && !viewsMenuRef.current.contains(e.target as Node)) {
        setViewsMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHostMenuOpen(false);
        setViewsMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [hostMenuOpen, viewsMenuOpen]);

  function handleSidebarWidthChange(nextW: number) {
    setSidebarWidth(nextW);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(nextW));
    } catch {
      // ignore
    }
  }

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const currentHost =
    activeHosts.find((h) => h.id === selectedHostId) ??
    activeHosts.find((h) => h.online) ??
    activeHosts[0] ??
    null;

  const isDegraded = wsSnapshot.phase === 'reconnecting' || wsSnapshot.phase === 'offline';
  const isProbing = wsSnapshot.phase === 'probing' || wsSnapshot.phase === 'connecting';

  const hostStatusLabel = isDegraded
    ? '离线 · 点击重连'
    : isProbing
      ? '探活中…'
      : currentHost?.online
        ? wsSnapshot.rttMs !== null
          ? `在线 · ${wsSnapshot.rttMs}ms`
          : '在线'
        : '宿主机离线';

  const sortedQuotas = [...quotas]
    .filter((q) => typeof q.usedPercent === 'number')
    .sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0));
  const topQuotas = sortedQuotas.slice(0, 2);
  const hiddenQuotaCount = Math.max(0, sortedQuotas.length - topQuotas.length);

  return (
    <div className="v3-shell">
      <header className="v3-header">
        <div className="v3-header-left">
          <button
            type="button"
            className="v3-pill"
            style={{ width: 28, padding: 0, justifyContent: 'center' }}
            title="展开/收起左侧会话轨 (⌘B)"
            aria-label="展开或收起左侧会话轨"
            onClick={toggleSidebar}
          >
            <SidebarIcon size={14} />
          </button>

          <button
            type="button"
            className="v3-brand"
            onClick={() => onSelectSession({ kind: 'new', projectId: null })}
            title="CC-AGENT 主工作台"
          >
            <span className="v3-brand-badge">CC</span>
            <span className="v3-brand-text">CC-AGENT</span>
          </button>

          {/* Host Health & Switcher Popover */}
          <div ref={hostMenuRef} className="v3-header-popover-wrap">
            <button
              type="button"
              className={`v3-pill v3-header-host-pill ${isDegraded ? 'offline' : isProbing ? 'warning' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={hostMenuOpen}
              onClick={() => {
                if (isDegraded) {
                  onProbeOrReconnect();
                } else {
                  setHostMenuOpen((v) => !v);
                  setViewsMenuOpen(false);
                }
              }}
              title={isDegraded ? '点击立即重置退避并重连' : '查看在线宿主机状态、延迟并快速切换'}
            >
              <span
                className={`cc-dot ${
                  isDegraded ? 'red' : isProbing ? 'amber' : currentHost?.online ? 'online' : 'offline'
                }`}
              />
              <span className="mono" style={{ fontSize: 11 }}>
                {currentHost ? currentHost.name : '未配对主机'}
              </span>
              <span>{hostStatusLabel}</span>
            </button>

            {hostMenuOpen && (
              <div className="v3-header-popover" role="dialog" aria-label="宿主机状态与切换">
                <div className="v3-header-popover-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ServerIcon size={12} /> 宿主机 ({activeHosts.filter((h) => h.online).length}/{activeHosts.length} 在线)
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        if (onProbeWs) onProbeWs();
                        else onProbeOrReconnect();
                      }}
                    >
                      <RefreshIcon size={10} /> 探活
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        setHostMenuOpen(false);
                        onOpenSettings('hosts');
                      }}
                    >
                      管理…
                    </button>
                  </div>
                </div>
                <div className="v3-header-popover-list">
                  {activeHosts.length === 0 ? (
                    <div style={{ padding: 10, fontSize: 12, color: 'var(--quiet)' }}>
                      暂无已配对宿主机，点击右上角「管理…」生成配对码。
                    </div>
                  ) : (
                    activeHosts.map((h) => {
                      const isCur = h.id === currentHost?.id;
                      const memPct =
                        h.metrics?.memTotalBytes && h.metrics?.memUsedBytes
                          ? Math.round((h.metrics.memUsedBytes / h.metrics.memTotalBytes) * 100)
                          : null;
                      const installedClis = (h.clis ?? []).filter((c) => c.installed).map((c) => c.kind);
                      return (
                        <button
                          key={h.id}
                          type="button"
                          className={`v3-header-popover-row ${isCur ? 'active' : ''}`}
                          onClick={() => {
                            onSelectHost(h.id);
                            setHostMenuOpen(false);
                          }}
                        >
                          <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{h.name}</strong>
                              <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                                {h.os}/{h.arch} · v{h.version}
                              </span>
                            </div>
                            <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 2 }}>
                              {memPct !== null ? `RAM ${memPct}% · ` : ''}
                              {installedClis.length > 0 ? installedClis.join(' / ') : h.online ? '在线' : '离线'}
                            </div>
                          </div>
                          {isCur && <CheckIcon size={12} style={{ color: 'var(--ink)', flexShrink: 0 }} />}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {topQuotas.length > 0 && (
            <button
              type="button"
              className={`v3-pill v3-header-quota-pill ${topQuotas.some((q) => (q.usedPercent ?? 0) >= 80 || q.status === 'warning' || q.status === 'exhausted') ? 'warning' : ''}`}
              onClick={() => onOpenSettings('quotas')}
              title="查看实时 5h / 周配额与重置倒计时"
            >
              {topQuotas.map((q, idx) => {
                const pct5h =
                  typeof q.detail?.window5hPercent === 'number'
                    ? q.detail.window5hPercent
                    : (q.usedPercent ?? 0);
                const cd = formatQuotaCountdown(
                  (q.detail?.window5hResetAt as string | undefined) ?? q.resetAt,
                  nowMs,
                );
                return (
                  <span key={q.id} className="v3-quota-countdown">
                    {idx > 0 && <span style={{ opacity: 0.35 }}>|</span>}
                    <span>{q.harness}</span>
                    <strong style={{ color: pct5h >= 80 ? 'var(--amber)' : 'var(--ink)' }}>
                      {Math.round(pct5h)}%
                    </strong>
                    {cd && <span className="mono v3-quota-cd-tag">{cd}</span>}
                  </span>
                );
              })}
              {hiddenQuotaCount > 0 && (
                <span className="mono v3-quota-cd-tag">+{hiddenQuotaCount}</span>
              )}
            </button>
          )}

          {pendingApprovalCount > 0 && (
            <button
              type="button"
              className="v3-pill warning"
              onClick={() => onJumpToPendingApproval?.()}
              title="跳转到待审批会话"
            >
              <AlertCircleIcon size={12} />
              <span>待审批 {pendingApprovalCount}</span>
            </button>
          )}
        </div>

        <div className="v3-header-right">
          <button
            type="button"
            className="v3-jump-trigger"
            onClick={onOpenJumpPalette}
            title="快速跳转会话、工作区文件 (⌘P) 或命令 (⌘J / ⌘K)"
          >
            <SearchIcon size={12} />
            <span>跳转会话 / 文件 / 命令…</span>
            <span className="v3-kbd">⌘J</span>
          </button>

          {/* Secondary Views Quick Popover */}
          <div ref={viewsMenuRef} className="v3-header-popover-wrap v3-header-board-btn">
            <button
              type="button"
              className="v3-pill"
              aria-haspopup="menu"
              aria-expanded={viewsMenuOpen}
              onClick={() => {
                setViewsMenuOpen((v) => !v);
                setHostMenuOpen(false);
              }}
              title="打开 7 列任务看板、定时自动化或工作流"
            >
              <span>视图</span>
              <ChevronRightIcon size={11} className={`v3-chev-svg ${viewsMenuOpen ? 'open' : ''}`} />
            </button>
            {viewsMenuOpen && (
              <div className="v3-header-popover narrow" role="menu">
                <button
                  type="button"
                  className="v3-header-popover-row"
                  onClick={() => {
                    setViewsMenuOpen(false);
                    onOpenSecondaryView('board');
                  }}
                >
                  <span>7 列任务看板</span>
                </button>
                <button
                  type="button"
                  className="v3-header-popover-row"
                  onClick={() => {
                    setViewsMenuOpen(false);
                    onOpenSecondaryView('automations');
                  }}
                >
                  <span>定时自动化与用量</span>
                </button>
                <button
                  type="button"
                  className="v3-header-popover-row"
                  onClick={() => {
                    setViewsMenuOpen(false);
                    onOpenSecondaryView('workflows');
                  }}
                >
                  <span>多步骤工作流</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className="v3-pill v3-header-settings-btn"
            onClick={() => onOpenSettings('hosts')}
            title="独立设置弹窗 (⌘,)"
          >
            <SettingsIcon size={13} />
            <span>设置</span>
            <span className="v3-kbd">⌘,</span>
          </button>

          <ThemeToggle theme={theme} onToggle={onToggleTheme} />

          <Button
            type="button"
            variant="primary"
            size="sm"
            className="v3-header-new-btn"
            onClick={onOpenNewTask}
          >
            <PlusIcon size={12} /> 新建会话
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onLogout}
            title={`退出 (${user.displayName})`}
          >
            <LogoutIcon size={14} />
          </Button>
        </div>
      </header>

      <div className="v3-body">
        <ThreadSidebar
          collapsed={sidebarCollapsed}
          width={sidebarWidth}
          onWidthChange={handleSidebarWidthChange}
          onCollapse={() => {
            if (!sidebarCollapsed) toggleSidebar();
          }}
          hosts={hosts}
          currentHost={currentHost}
          hostFilterId={hostFilterId}
          onChangeHostFilter={setHostFilterId}
          projects={projects}
          unifiedSessions={unifiedSessions}
          worktreeProgressByTask={worktreeProgressByTask}
          selection={selection}
          syncing={syncing}
          onSelectSession={onSelectSession}
          onFocusProject={onFocusProject}
          onTogglePin={onTogglePin}
          onToggleSettle={onToggleSettle}
          onRenameSession={onRenameSession}
          onSnoozeSession={onSnoozeSession}
          onBatchSettleCompleted={onBatchSettleCompleted}
          onDropFilesOnSession={onDropFilesOnSession}
          onRestartThread={onRestartThread}
          onDiscoverProjects={onDiscoverProjects}
          onProjectCreated={onProjectCreated}
          onCloseMobileDrawer={() => {
            if (typeof window !== 'undefined' && window.innerWidth <= 860 && !sidebarCollapsed) {
              toggleSidebar();
            }
          }}
        />

        <main className="v3-workspace-card">{children}</main>
      </div>
    </div>
  );
}
