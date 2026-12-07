import type { HostStatusEvent } from '@cc-agent/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppShell, type NavTab } from './components/layout/AppShell';
import { Card } from './components/ui/primitives';
import { LoginPage } from './features/auth/LoginPage';
import { SettingsPage } from './features/settings/SettingsPage';
import { authApi, hostsApi, type AuthUser, type HostItem } from './lib/api';
import { CloudWSClient } from './lib/ws';

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('cc_theme') : null;
    return saved === 'light' ? 'light' : 'dark';
  });
  const [loading, setLoading] = useState(true);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [hosts, setHosts] = useState<HostItem[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('settings');
  const [wsConnected, setWsConnected] = useState(false);
  const wsRef = useRef<CloudWSClient | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('cc_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const refreshHosts = useCallback(async () => {
    try {
      const res = await hostsApi.list();
      setHosts(res.items);
      setSelectedHostId((prev) => {
        if (prev && res.items.some((h) => h.id === prev && !h.revokedAt)) return prev;
        const online = res.items.find((h) => h.online && !h.revokedAt);
        return online?.id ?? res.items.find((h) => !h.revokedAt)?.id ?? null;
      });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    authApi
      .status()
      .then((res) => {
        setBootstrapped(res.bootstrapped);
        setUser(res.user);
        if (res.user?.preferences?.theme) {
          setTheme(res.user.preferences.theme);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!user) {
      wsRef.current?.disconnect();
      wsRef.current = null;
      return;
    }

    void refreshHosts();
    const ws = new CloudWSClient();
    wsRef.current = ws;
    const unsubStatus = ws.onStatus(setWsConnected);
    const unsubFrame = ws.onFrame((frame) => {
      if (frame.type === 'host.status' && frame.payload) {
        const ev = frame.payload as HostStatusEvent;
        setHosts((prev) => {
          const exists = prev.some((h) => h.id === ev.hostId);
          if (!exists) {
            void refreshHosts();
            return prev;
          }
          return prev.map((h) =>
            h.id === ev.hostId
              ? {
                  ...h,
                  online: ev.online,
                  lastSeenAt: ev.lastSeenAt ?? h.lastSeenAt,
                  metrics: ev.metrics ?? h.metrics,
                  clis: ev.clis ?? h.clis,
                }
              : h,
          );
        });
      }
    });
    ws.connect();

    return () => {
      unsubStatus();
      unsubFrame();
      ws.disconnect();
    };
  }, [user, refreshHosts]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (user) {
      authApi.updatePreferences({ theme: next }).catch(() => {});
    }
  }

  async function handleLogout() {
    await authApi.logout();
    setUser(null);
    setHosts([]);
  }

  if (loading) {
    return (
      <div className="cc-login-wrap">
        <div style={{ color: 'var(--dim)' }}>正在加载 CC-AGENT…</div>
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        bootstrapped={bootstrapped}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(u) => {
          setBootstrapped(true);
          setUser(u);
        }}
      />
    );
  }

  return (
    <AppShell
      user={user}
      theme={theme}
      wsConnected={wsConnected}
      hosts={hosts}
      selectedHostId={selectedHostId}
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      onSelectHost={setSelectedHostId}
      onToggleTheme={toggleTheme}
      onLogout={handleLogout}
    >
      {activeTab === 'settings' ? (
        <SettingsPage
          user={user}
          hosts={hosts}
          onRefreshHosts={refreshHosts}
          onUserUpdated={setUser}
        />
      ) : activeTab === 'terminal' ? (
        <Card title="远程终端 (PTY)" subtitle="将在 S04 中挂载跨平台 ConPTY / Unix PTY 与 xterm.js">
          <p style={{ color: 'var(--dim)', margin: 0 }}>
            当前选中主机：{selectedHostId || '未选择'}
          </p>
        </Card>
      ) : (
        <Card title="添加到主屏幕 (PWA)" subtitle="将在 S04 中启用完整 iOS PWA 引导与离线壳">
          <p style={{ color: 'var(--dim)', margin: 0 }}>敬请期待下一切片 S04。</p>
        </Card>
      )}
    </AppShell>
  );
}
