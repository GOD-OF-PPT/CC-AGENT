import { useEffect, useState, type ReactNode } from 'react';
import {
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type QuotaStateItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { formatQuotaCountdown } from '../../features/workbench/RightInspectorDock';
import {
  ThreadSidebar,
} from '../../features/workbench/ThreadSidebar';
import type {
  UnifiedSessionItem,
  WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import { LogoutIcon, SettingsIcon } from '../ui/icons';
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
  onSelectHost: (hostId: string) => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenNewTask: () => void;
  onOpenSettings: (tab?: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => void;
  onOpenJumpPalette: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows') => void;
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
  onSelectSession,
  onFocusProject,
  onTogglePin,
  onToggleSettle,
  onRestartThread,
  onDiscoverProjects,
  onProjectCreated,
  onOpenNewTask,
  onOpenSettings,
  onOpenJumpPalette,
  onOpenSecondaryView,
  onProbeOrReconnect,
  onJumpToPendingApproval,
  onToggleTheme,
  onLogout,
  children,
}: AppShellProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 860,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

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

  const topQuotas = quotas
    .filter((q) => typeof q.usedPercent === 'number')
    .slice(0, 2);

  return (
    <div className="v3-shell">
      <header className="v3-header">
        <div className="v3-header-left">
          <button
            type="button"
            className="v3-pill"
            style={{ width: 26, padding: 0, justifyContent: 'center' }}
            title="展开/收起左侧会话轨"
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            ☰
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

          <button
            type="button"
            className={`v3-pill v3-header-host-pill ${isDegraded ? 'offline' : isProbing ? 'warning' : ''}`}
            onClick={() => {
              if (isDegraded || isProbing) onProbeOrReconnect();
              else onOpenSettings('hosts');
            }}
            title={isDegraded ? '点击立即重置退避并重连' : '查看宿主机状态与 WS 探活'}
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
                    {cd && <span className="mono v3-quota-cd-tag">↻{cd}</span>}
                  </span>
                );
              })}
            </button>
          )}

          {pendingApprovalCount > 0 && (
            <button
              type="button"
              className="v3-pill warning"
              onClick={() => onJumpToPendingApproval?.()}
              title="跳转到待审批会话"
            >
              <span>⚠ 待审批 {pendingApprovalCount}</span>
            </button>
          )}
        </div>

        <div className="v3-header-right">
          <button
            type="button"
            className="v3-jump-trigger"
            onClick={onOpenJumpPalette}
            title="快速跳转会话、文件或二级视图 (⌘J / ⌘K)"
          >
            <span>跳转会话 / 命令…</span>
            <span className="v3-kbd">⌘J</span>
          </button>

          <button
            type="button"
            className="v3-pill v3-header-board-btn"
            onClick={() => onOpenSecondaryView('board')}
            title="二级视图：7 列看板 / 自动化 / 工作流"
          >
            看板 / 自动化
          </button>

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
            + 新建会话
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
          hosts={hosts}
          currentHost={currentHost}
          projects={projects}
          unifiedSessions={unifiedSessions}
          worktreeProgressByTask={worktreeProgressByTask}
          selection={selection}
          syncing={syncing}
          onSelectSession={onSelectSession}
          onFocusProject={onFocusProject}
          onTogglePin={onTogglePin}
          onToggleSettle={onToggleSettle}
          onRestartThread={onRestartThread}
          onDiscoverProjects={onDiscoverProjects}
          onProjectCreated={onProjectCreated}
          onCloseMobileDrawer={() => {
            if (typeof window !== 'undefined' && window.innerWidth <= 860) {
              setSidebarCollapsed(true);
            }
          }}
        />

        <main className="v3-workspace-card">{children}</main>
      </div>
    </div>
  );
}
