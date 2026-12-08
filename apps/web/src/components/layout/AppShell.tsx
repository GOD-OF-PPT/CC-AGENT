import type { ReactNode } from 'react';
import type { AuthUser, ExternalSessionItem, HostItem, ProjectItem, TaskItem } from '../../lib/api';
import {
  LogoutIcon,
  PhoneIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  TerminalIcon,
} from '../ui/icons';
import { Badge, Button, HarnessBadge, StatusDot, ThemeToggle } from '../ui/primitives';

export type NavTab =
  | 'inbox'
  | 'board'
  | 'workbench'
  | 'host'
  | 'project'
  | 'external'
  | 'plan'
  | 'timeline'
  | 'diff'
  | 'workflows'
  | 'automations'
  | 'quotas'
  | 'terminal'
  | 'settings'
  | 'pwa';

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
  selectedProjectId?: string | null;
  selectedExternalId?: string | null;
  selectedTaskId: string | null;
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onSelectHost: (hostId: string) => void;
  onSelectProject?: (projectId: string) => void;
  onSelectExternal?: (externalId: string) => void;
  onSelectTask: (taskId: string) => void;
  onDiscoverProjects?: () => void;
  onSyncExternal?: () => void;
  onTakeoverExternal?: (ext: ExternalSessionItem) => void;
  onOpenNewTask: () => void;
  onOpenSearch: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: ReactNode;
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
  selectedProjectId,
  selectedExternalId,
  selectedTaskId,
  activeTab,
  onSelectTab,
  onSelectHost,
  onSelectProject,
  onSelectExternal,
  onSelectTask,
  onDiscoverProjects,
  onSyncExternal,
  onTakeoverExternal,
  onOpenNewTask,
  onOpenSearch,
  onToggleTheme,
  onLogout,
  children,
}: AppShellProps) {
  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const onlineCount = activeHosts.filter((h) => h.online).length;

  return (
    <div className="cc-shell">
      <header className="cc-appbar">
        <div className="cc-appbar-left">
          <div className="cc-brand-mark">CC</div>
          <strong style={{ color: 'var(--ink)', fontSize: 13.5 }}>CC-AGENT</strong>
          <Badge tone={wsConnected ? 'green' : 'amber'}>
            <StatusDot status={wsConnected ? 'online' : 'amber'} />
            {wsConnected ? '在线' : '重连中'}
          </Badge>
          <Badge tone="default">
            主机 {onlineCount}/{activeHosts.length}
          </Badge>
        </div>

        <div className="cc-appbar-right">
          <Button type="button" variant="ghost" size="sm" onClick={onOpenSearch}>
            搜索 <span className="mono" style={{ opacity: 0.7 }}>⌘K</span>
          </Button>
          <Button type="button" variant="primary" size="sm" onClick={onOpenNewTask}>
            + 新建任务
          </Button>
          <span style={{ color: 'var(--dim)', fontSize: 12 }}>{user.displayName}</span>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <Button type="button" variant="ghost" size="sm" onClick={onLogout}>
            <LogoutIcon size={14} /> 退出
          </Button>
        </div>
      </header>

      <div className="cc-body">
        <aside className="cc-sidebar">
          <div>
            <div className="cc-nav-section-title">工作区</div>
            <div style={{ display: 'grid', gap: 3 }}>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'inbox' ? 'active' : ''}`}
                onClick={() => onSelectTab('inbox')}
              >
                <ShieldIcon size={15} />
                <span style={{ flex: 1 }}>收件箱</span>
                {pendingApprovalCount > 0 && <Badge tone="amber">{pendingApprovalCount}</Badge>}
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'board' ? 'active' : ''}`}
                onClick={() => onSelectTab('board')}
              >
                <span>任务看板 (7列)</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'workbench' ? 'active' : ''}`}
                onClick={() => onSelectTab('workbench')}
              >
                <ServerIcon size={15} />
                <span>主工作台</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'workflows' ? 'active' : ''}`}
                onClick={() => onSelectTab('workflows')}
              >
                <span>工作流</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'automations' ? 'active' : ''}`}
                onClick={() => onSelectTab('automations')}
              >
                <span>自动化与用量</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'quotas' ? 'active' : ''}`}
                onClick={() => onSelectTab('quotas')}
              >
                <span>额度与切换</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'terminal' ? 'active' : ''}`}
                onClick={() => onSelectTab('terminal')}
              >
                <TerminalIcon size={15} />
                <span>远程终端 (PTY)</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'settings' ? 'active' : ''}`}
                onClick={() => onSelectTab('settings')}
              >
                <SettingsIcon size={15} />
                <span>设置与主机</span>
              </button>
              <button
                type="button"
                className={`cc-nav-item ${activeTab === 'pwa' ? 'active' : ''}`}
                onClick={() => onSelectTab('pwa')}
              >
                <PhoneIcon size={15} />
                <span>添加到主屏幕</span>
              </button>
            </div>
          </div>

          <div>
            <div className="cc-nav-section-title">宿主机</div>
            <div style={{ display: 'grid', gap: 3 }}>
              {activeHosts.map((h) => {
                const hostProjCount = projects.filter((p) => p.hostId === h.id).length;
                return (
                  <button
                    key={h.id}
                    type="button"
                    className={`cc-nav-item ${selectedHostId === h.id && activeTab === 'host' ? 'active' : ''}`}
                    onClick={() => onSelectHost(h.id)}
                    title={`点击浏览 ${h.name} 的本地项目与历史会话`}
                  >
                    <StatusDot status={h.online ? 'online' : 'offline'} />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {h.name}
                    </span>
                    {hostProjCount > 0 && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                        {hostProjCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="cc-nav-section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>项目与任务 ({projects.length}/{tasks.length})</span>
              {onDiscoverProjects && (
                <button
                  type="button"
                  onClick={onDiscoverProjects}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--blue)',
                    fontSize: 10.5,
                    cursor: 'pointer',
                    padding: 0,
                  }}
                >
                  扫描
                </button>
              )}
            </div>
            {projects.length === 0 && tasks.length === 0 ? (
              <div style={{ padding: '4px 8px', fontSize: 12, color: 'var(--dim)' }}>
                点击上方宿主机或「扫描」发现本地项目，或点「+ 新建任务」手动登记。
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6, overflowY: 'auto', maxHeight: 280, paddingRight: 2 }}>
                {projects.slice(0, 20).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`cc-nav-item ${selectedProjectId === p.id && activeTab === 'project' ? 'active' : ''}`}
                    onClick={() => onSelectProject?.(p.id)}
                    title={p.repoPath}
                    style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 2 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                      <span style={{ fontSize: 12 }}>📁</span>
                      <span
                        style={{
                          fontSize: 12,
                          color: 'var(--ink)',
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          flex: 1,
                        }}
                      >
                        {p.name}
                      </span>
                    </div>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color: 'var(--quiet)',
                        width: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {p.repoPath}
                    </span>
                  </button>
                ))}
                {tasks.slice(0, 12).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`cc-nav-item ${selectedTaskId === t.id && activeTab === 'workbench' ? 'active' : ''}`}
                    onClick={() => {
                      onSelectTask(t.id);
                      onSelectTab('workbench');
                    }}
                    style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 3 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                      <HarnessBadge kind={t.harness} />
                      <span style={{ fontSize: 12, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                        {t.title}
                      </span>
                      <StatusDot
                        status={
                          t.status === 'waiting_approval'
                            ? 'amber'
                            : t.status === 'running'
                              ? 'online'
                              : t.status === 'failed'
                                ? 'red'
                                : 'offline'
                        }
                      />
                    </div>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                      {t.branchName || t.status}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <details open style={{ borderTop: '1px solid var(--hair)', paddingTop: 10 }}>
            <summary className="cc-nav-section-title" style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between' }}>
              <span>外部会话只读 ({externalSessions.length})</span>
              {onSyncExternal && (
                <span
                  role="button"
                  onClick={(e) => {
                    e.preventDefault();
                    onSyncExternal();
                  }}
                  style={{ color: 'var(--blue)', fontSize: 10.5 }}
                >
                  同步
                </span>
              )}
            </summary>
            <div style={{ display: 'grid', gap: 4, marginTop: 6, maxHeight: 260, overflowY: 'auto', paddingRight: 2 }}>
              {externalSessions.slice(0, 30).map((ext) => {
                const isSelected = activeTab === 'external' && selectedExternalId === ext.id;
                return (
                  <div
                    key={ext.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectExternal?.(ext.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectExternal?.(ext.id);
                      }
                    }}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 6,
                      background: isSelected ? 'var(--bluewash)' : 'var(--well)',
                      border: `1px solid ${isSelected ? 'var(--blueborder)' : 'var(--hair)'}`,
                      fontSize: 11.5,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <HarnessBadge kind={ext.harness} />
                      {ext.activeWriting && <Badge tone="amber">活跃</Badge>}
                      <span style={{ flex: 1 }} />
                      {ext.takenOverTaskId ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectTask(ext.takenOverTaskId!);
                            onSelectTab('workbench');
                          }}
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: 'var(--green)',
                            fontSize: 10.5,
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          已接管 →
                        </button>
                      ) : (
                        onTakeoverExternal && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onTakeoverExternal(ext);
                            }}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: 'var(--blue)',
                              fontSize: 10.5,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            一键接管
                          </button>
                        )
                      )}
                    </div>
                    <div
                      title={ext.title}
                      style={{
                        color: 'var(--ink)',
                        marginTop: 3,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {ext.title}
                    </div>
                    {ext.cwd && (
                      <div
                        className="mono"
                        title={ext.cwd}
                        style={{
                          color: 'var(--quiet)',
                          fontSize: 10,
                          marginTop: 1,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {ext.cwd}
                      </div>
                    )}
                  </div>
                );
              })}
              {externalSessions.length === 0 && (
                <div style={{ fontSize: 11.5, color: 'var(--quiet)', padding: '2px 6px' }}>点击「同步」扫描四平台本地会话</div>
              )}
            </div>
          </details>
        </aside>

        <main className="cc-main">{children}</main>
      </div>

      {/* iOS Mobile 5-Tab Bar aligned with design/CC-AGENT.html */}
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
          className={`cc-mobile-tab ${activeTab === 'settings' || activeTab === 'pwa' ? 'active' : ''}`}
          onClick={() => onSelectTab('settings')}
        >
          <SettingsIcon size={18} />
          <span>我的</span>
        </button>
      </nav>
    </div>
  );
}
