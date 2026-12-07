import type { ReactNode } from 'react';
import type { AuthUser, HostItem } from '../../lib/api';
import {
  LogoutIcon,
  PhoneIcon,
  ServerIcon,
  SettingsIcon,
  TerminalIcon,
} from '../ui/icons';
import { Badge, Button, StatusDot, ThemeToggle } from '../ui/primitives';

export type NavTab = 'terminal' | 'settings' | 'pwa';

interface AppShellProps {
  user: AuthUser;
  theme: 'dark' | 'light';
  wsConnected: boolean;
  hosts: HostItem[];
  selectedHostId: string | null;
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onSelectHost: (hostId: string) => void;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: ReactNode;
}

export function AppShell({
  user,
  theme,
  wsConnected,
  hosts,
  selectedHostId,
  activeTab,
  onSelectTab,
  onSelectHost,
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
            {wsConnected ? '实时通道在线' : '重连中'}
          </Badge>
          <Badge tone="default">
            主机 {onlineCount}/{activeHosts.length}
          </Badge>
        </div>

        <div className="cc-appbar-right">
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
            <div className="cc-nav-section-title">导航</div>
            <div style={{ display: 'grid', gap: 3 }}>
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

          <div style={{ flex: 1 }}>
            <div className="cc-nav-section-title">已配对主机</div>
            {activeHosts.length === 0 ? (
              <div style={{ padding: '6px 8px', fontSize: 12, color: 'var(--dim)' }}>
                暂无主机，请在「设置」生成配对码。
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 4 }}>
                {activeHosts.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className={`cc-nav-item ${selectedHostId === h.id ? 'active' : ''}`}
                    onClick={() => onSelectHost(h.id)}
                  >
                    <StatusDot status={h.online ? 'online' : 'offline'} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          color: 'var(--ink)',
                          fontSize: 12.5,
                        }}
                      >
                        {h.name}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--dim)' }}>
                        {h.os}/{h.arch} · {h.clis?.filter((c) => c.installed).length ?? 0} CLIs
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>

        <main className="cc-main">{children}</main>
      </div>

      <nav className="cc-mobile-tabbar" aria-label="主导航">
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'terminal' ? 'active' : ''}`}
          onClick={() => onSelectTab('terminal')}
        >
          <TerminalIcon size={18} />
          <span>终端</span>
        </button>
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'settings' ? 'active' : ''}`}
          onClick={() => onSelectTab('settings')}
        >
          <ServerIcon size={18} />
          <span>主机/设置</span>
        </button>
        <button
          type="button"
          className={`cc-mobile-tab ${activeTab === 'pwa' ? 'active' : ''}`}
          onClick={() => onSelectTab('pwa')}
        >
          <PhoneIcon size={18} />
          <span>主屏幕</span>
        </button>
      </nav>
    </div>
  );
}
