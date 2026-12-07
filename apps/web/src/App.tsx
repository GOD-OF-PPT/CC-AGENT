import { PROTOCOL_VERSION } from '@cc-agent/protocol';
import { useEffect, useState } from 'react';
import { authApi, type AuthUser } from './lib/api';
import { LoginPage } from './features/auth/LoginPage';
import { Badge, Button, Card, HarnessBadge, ThemeToggle } from './components/ui/primitives';

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('cc_theme') : null;
    return saved === 'light' ? 'light' : 'dark';
  });
  const [loading, setLoading] = useState(true);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('cc_theme', theme);
    } catch {
      // ignore storage errors in restricted contexts
    }
  }, [theme]);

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
      .catch(() => {
        // leave unauthenticated
      })
      .finally(() => setLoading(false));
  }, []);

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
    <div className="cc-shell">
      <header className="cc-appbar">
        <div className="cc-appbar-left">
          <div className="cc-brand-mark">CC</div>
          <strong style={{ color: 'var(--ink)' }}>CC-AGENT</strong>
          <Badge tone="blue">Protocol v{PROTOCOL_VERSION}</Badge>
        </div>
        <div className="cc-appbar-right">
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
          <Button size="sm" onClick={handleLogout}>
            退出登录
          </Button>
        </div>
      </header>
      <main className="cc-main">
        <Card title={`欢迎回来，${user.displayName}`} subtitle="认证与设计系统基座已就绪">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <HarnessBadge kind="codex" />
            <HarnessBadge kind="claude" />
            <HarnessBadge kind="droid" />
            <HarnessBadge kind="antigravity" />
          </div>
        </Card>
      </main>
    </div>
  );
}
