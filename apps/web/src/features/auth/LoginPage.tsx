import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useState, type FormEvent } from 'react';
import { ApiError, authApi, type AuthUser } from '../../lib/api';
import { CopyIcon, KeyIcon, ShieldIcon } from '../../components/ui/icons';
import { Banner, Button, ThemeToggle } from '../../components/ui/primitives';
import { copyTextToClipboard } from '../../lib/mobileTouch';

interface LoginPageProps {
  bootstrapped: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onAuthenticated: (user: AuthUser) => void;
}

export function LoginPage({
  bootstrapped,
  theme,
  onToggleTheme,
  onAuthenticated,
}: LoginPageProps) {
  const [mode, setMode] = useState<'passkey' | 'totp'>('passkey');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Bootstrap wizard state
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [username, setUsername] = useState('owner');
  const [displayName, setDisplayName] = useState('');
  const [bootstrapData, setBootstrapData] = useState<{
    userId: string;
    totpSecret: string;
    otpauthUri: string;
    challengeId: string;
    webauthnOptions: unknown;
  } | null>(null);
  const [passkeyResponse, setPasskeyResponse] = useState<unknown>(null);
  const [passkeyLabel, setPasskeyLabel] = useState('Primary Passkey');
  const [totpCode, setTotpCode] = useState('');
  const [secretCopied, setSecretCopied] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [pendingUser, setPendingUser] = useState<AuthUser | null>(null);

  async function handlePasskeyLogin() {
    setError(null);
    setBusy(true);
    try {
      const { challengeId, options } = await authApi.loginPasskeyOptions();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const assertion = await startAuthentication({ optionsJSON: options as any });
      const res = await authApi.loginPasskeyVerify(challengeId, assertion);
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError((err as Error)?.message || 'Passkey 验证已取消或当前设备不支持');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTotpLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.loginTotp(code.trim());
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : '验证码校验失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleBootstrapStart(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.bootstrapStart({
        bootstrapToken: bootstrapToken.trim(),
        username: username.trim() || 'owner',
        displayName: displayName.trim() || 'Owner',
      });
      setBootstrapData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化验证失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleBindBootstrapPasskey() {
    if (!bootstrapData) return;
    setError(null);
    setBusy(true);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reg = await startRegistration({ optionsJSON: bootstrapData.webauthnOptions as any });
      setPasskeyResponse(reg);
    } catch (err) {
      setError((err as Error)?.message || 'Passkey 绑定失败（可跳过先用 TOTP 完成初始化）');
    } finally {
      setBusy(false);
    }
  }

  async function handleBootstrapComplete(e: FormEvent) {
    e.preventDefault();
    if (!bootstrapData) return;
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.bootstrapComplete({
        bootstrapToken: bootstrapToken.trim(),
        userId: bootstrapData.userId,
        username: username.trim() || 'owner',
        displayName: displayName.trim() || 'Owner',
        totpSecret: bootstrapData.totpSecret,
        totpCode: totpCode.trim(),
        passkeyLabel: passkeyLabel.trim() || 'Primary Passkey',
        challengeId: passkeyResponse ? bootstrapData.challengeId : undefined,
        passkeyResponse: passkeyResponse ?? undefined,
      });
      setRecoveryCodes(res.recoveryCodes);
      setPendingUser(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : '完成初始化失败');
    } finally {
      setBusy(false);
    }
  }

  if (recoveryCodes && pendingUser) {
    return (
      <div className="cc-login-wrap">
        <div
          style={{
            position: 'fixed',
            top: 'max(14px, env(safe-area-inset-top, 0px))',
            right: 'max(16px, env(safe-area-inset-right, 0px))',
            zIndex: 10,
          }}
        >
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
        <div className="cc-login-box" style={{ maxWidth: 440 }}>
          <div className="cc-login-brand">
            <div className="cc-brand-mark" data-brand-emblem="ru-kiln-lotus-seal">
              <img
                src="/icons/icon-192.v2.png"
                alt=""
                width={34}
                height={34}
                className="cc-brand-mark-img"
                draggable={false}
              />
            </div>
            <div>
              <h1 className="cc-login-title">保存一次性恢复码</h1>
              <p className="cc-login-sub" style={{ margin: 0 }}>
                单用户注册已永久锁定。恢复码仅显示这一次，请离线妥善保存。
              </p>
            </div>
          </div>

          <div className="cc-recovery-grid">
            {recoveryCodes.map((rc) => (
              <div key={rc} className="cc-recovery-item">
                {rc}
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14 }}>
            <Button
              type="button"
              style={{ flexShrink: 0 }}
              onClick={async () => {
                const ok = await copyTextToClipboard(recoveryCodes.join('\n'));
                if (ok) {
                  setRecoveryCopied(true);
                  window.setTimeout(() => setRecoveryCopied(false), 1800);
                }
              }}
            >
              <CopyIcon size={14} /> {recoveryCopied ? '已复制' : '复制全部'}
            </Button>
            <Button
              type="button"
              variant="primary"
              style={{ flex: 1 }}
              onClick={() => onAuthenticated(pendingUser)}
            >
              已保存，进入工作台
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="cc-login-wrap">
      <div
        style={{
          position: 'fixed',
          top: 'max(14px, env(safe-area-inset-top, 0px))',
          right: 'max(16px, env(safe-area-inset-right, 0px))',
          zIndex: 10,
        }}
      >
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      </div>

      <div className="cc-login-box" style={{ maxWidth: bootstrapped ? 380 : 440 }}>
        <div className="cc-login-brand">
          <div className="cc-brand-mark" data-brand-emblem="ru-kiln-lotus-seal">
            <img
              src="/icons/icon-192.v2.png"
              alt=""
              width={34}
              height={34}
              className="cc-brand-mark-img"
              draggable={false}
            />
          </div>
          <div>
            <h1 className="cc-login-title">CC-AGENT</h1>
            <p className="cc-login-sub" style={{ margin: 0 }}>
              {bootstrapped ? '单用户安全控制台 · Passkey / TOTP' : '首次启动初始化（单用户绑定）'}
            </p>
          </div>
        </div>

        {error && (
          <div style={{ marginBottom: 14 }}>
            <Banner tone="error">{error}</Banner>
          </div>
        )}

        {!bootstrapped ? (
          !bootstrapData ? (
            <form onSubmit={handleBootstrapStart} style={{ display: 'grid', gap: 12 }}>
              <Banner tone="info">
                请输入服务端启动日志中的一次性 <code>BOOTSTRAP_TOKEN</code>，完成后将永久关闭注册入口。
              </Banner>
              <label className="cc-field">
                <span className="cc-label">Bootstrap Token</span>
                <input
                  className="cc-input mono"
                  type="password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  value={bootstrapToken}
                  onChange={(e) => setBootstrapToken(e.target.value)}
                  placeholder="粘贴服务端初始化令牌"
                />
              </label>
              <div className="cc-nt-grid-2">
                <label className="cc-field">
                  <span className="cc-label">用户名</span>
                  <input
                    className="cc-input"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </label>
                <label className="cc-field">
                  <span className="cc-label">显示名</span>
                  <input
                    className="cc-input"
                    value={displayName}
                    placeholder="Owner"
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </label>
              </div>
              <Button type="submit" variant="primary" block disabled={busy}>
                <ShieldIcon size={15} /> {busy ? '验证中…' : '下一步：配置 TOTP 与 Passkey'}
              </Button>
            </form>
          ) : (
            <form onSubmit={handleBootstrapComplete} style={{ display: 'grid', gap: 12 }}>
              <div className="cc-field">
                <div className="cc-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>1. 在验证器（1Password / Apple 密码 / Google Auth）添加 TOTP 密钥</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {bootstrapData.otpauthUri && (
                      <a
                        href={bootstrapData.otpauthUri}
                        className="cc-mini-btn"
                        style={{ textDecoration: 'none' }}
                      >
                        在验证器中打开
                      </a>
                    )}
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={async () => {
                        const ok = await copyTextToClipboard(bootstrapData.totpSecret);
                        if (ok) {
                          setSecretCopied(true);
                          window.setTimeout(() => setSecretCopied(false), 1800);
                        }
                      }}
                    >
                      <CopyIcon size={12} /> {secretCopied ? '已复制' : '复制密钥'}
                    </button>
                  </div>
                </div>
                <div className="cc-code-block">{bootstrapData.totpSecret}</div>
              </div>

              <div className="cc-field">
                <span className="cc-label">2. （可选）立即绑定当前设备 Passkey</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <input
                    className="cc-input"
                    style={{ flex: '1 1 150px', minWidth: 0 }}
                    value={passkeyLabel}
                    onChange={(e) => setPasskeyLabel(e.target.value)}
                    placeholder="设备名称（如 MacBook Touch ID）"
                  />
                  <Button type="button" onClick={handleBindBootstrapPasskey} disabled={busy}>
                    <KeyIcon size={14} /> {passkeyResponse ? '已绑定' : '绑定 Passkey'}
                  </Button>
                </div>
              </div>

              <label className="cc-field">
                <span className="cc-label">3. 输入当前 6 位 TOTP 验证码确认激活</span>
                <input
                  className="cc-input mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="000000"
                />
              </label>

              <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setBootstrapData(null);
                    setError(null);
                  }}
                >
                  上一步
                </Button>
                <Button type="submit" variant="primary" style={{ flex: 1 }} disabled={busy}>
                  {busy ? '正在激活…' : '完成初始化并锁定注册'}
                </Button>
              </div>
            </form>
          )
        ) : mode === 'passkey' ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <Button
              type="button"
              variant="primary"
              block
              onClick={handlePasskeyLogin}
              disabled={busy}
            >
              <KeyIcon size={15} /> {busy ? '正在验证 Passkey…' : '使用 Passkey 登录（Face ID / Touch ID）'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              block
              onClick={() => {
                setError(null);
                setMode('totp');
              }}
            >
              改用 TOTP 验证码或恢复码登录
            </Button>
          </div>
        ) : (
          <form onSubmit={handleTotpLogin} style={{ display: 'grid', gap: 12 }}>
            <label className="cc-field">
              <span className="cc-label">6 位 TOTP 动态码或 8 位一次性恢复码</span>
              <input
                className="cc-input mono"
                autoFocus
                autoComplete="one-time-code"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="123456 或 ABCD-EFGH"
              />
            </label>
            <Button type="submit" variant="primary" block disabled={busy}>
              <ShieldIcon size={15} /> {busy ? '验证中…' : '验证并登录'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              block
              onClick={() => {
                setError(null);
                setMode('passkey');
              }}
            >
              返回 Passkey 登录
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}
