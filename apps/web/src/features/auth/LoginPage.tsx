import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useState, type FormEvent } from 'react';
import { authApi, type AuthUser } from '../../lib/api';
import { formatUiError, formatWebAuthnUiError } from '../../lib/uiError';
import { useCopyFeedback } from '../../lib/shortcuts';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import { CopyIcon, DownloadIcon, KeyIcon, ShieldIcon } from '../../components/ui/icons';
import { Banner, Button, FieldHint, ThemeToggle } from '../../components/ui/primitives';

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
  const [bindingPasskey, setBindingPasskey] = useState(false);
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
  const [recoverySavedAck, setRecoverySavedAck] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [pendingUser, setPendingUser] = useState<AuthUser | null>(null);

  const secretCopy = useCopyFeedback(2000);
  const recoveryCopy = useCopyFeedback(2000);
  const stepBackConfirm = useConfirmArm(4000);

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
      setError(formatWebAuthnUiError(err, 'Passkey 验证已取消或当前设备不支持'));
    } finally {
      setBusy(false);
    }
  }

  async function handleTotpLogin(e: FormEvent) {
    e.preventDefault();
    const clean = code.trim();
    if (!clean) {
      setError('请输入 6 位 TOTP 验证码或 8 位恢复码');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.loginTotp(clean);
      onAuthenticated(res.user);
    } catch (err) {
      setError(formatUiError(err, '验证码校验失败'));
    } finally {
      setBusy(false);
    }
  }

  async function handleBootstrapStart(e: FormEvent) {
    e.preventDefault();
    const cleanToken = bootstrapToken.trim();
    if (!cleanToken) {
      setError('请输入服务端启动日志中的 Bootstrap Token');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.bootstrapStart({
        bootstrapToken: cleanToken,
        username: username.trim() || 'owner',
        displayName: displayName.trim() || 'Owner',
      });
      setPasskeyResponse(null);
      setTotpCode('');
      secretCopy.reset();
      stepBackConfirm.disarm();
      setBootstrapData(res);
    } catch (err) {
      setError(formatUiError(err, '初始化验证失败'));
    } finally {
      setBusy(false);
    }
  }

  async function handleBindBootstrapPasskey() {
    if (!bootstrapData) return;
    setError(null);
    setBindingPasskey(true);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reg = await startRegistration({ optionsJSON: bootstrapData.webauthnOptions as any });
      setPasskeyResponse(reg);
    } catch (err) {
      setError(formatWebAuthnUiError(err, 'Passkey 绑定失败（可跳过先用 TOTP 完成初始化）'));
    } finally {
      setBindingPasskey(false);
    }
  }

  async function handleBootstrapComplete(e: FormEvent) {
    e.preventDefault();
    if (!bootstrapData) return;
    const cleanTotp = totpCode.trim();
    if (!cleanTotp) {
      setError('请输入验证器中的 6 位 TOTP 动态码');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await authApi.bootstrapComplete({
        bootstrapToken: bootstrapToken.trim(),
        userId: bootstrapData.userId,
        username: username.trim() || 'owner',
        displayName: displayName.trim() || 'Owner',
        totpSecret: bootstrapData.totpSecret,
        totpCode: cleanTotp,
        passkeyLabel: passkeyLabel.trim() || 'Primary Passkey',
        challengeId: passkeyResponse ? bootstrapData.challengeId : undefined,
        passkeyResponse: passkeyResponse ?? undefined,
      });
      setRecoveryCodes(res.recoveryCodes);
      setRecoverySavedAck(false);
      setPendingUser(res.user);
    } catch (err) {
      setError(formatUiError(err, '完成初始化失败'));
    } finally {
      setBusy(false);
    }
  }

  function handleStepBackFromBootstrap() {
    const resetStep = () => {
      setBootstrapData(null);
      setPasskeyResponse(null);
      setTotpCode('');
      secretCopy.reset();
      setError(null);
    };
    if (passkeyResponse) {
      stepBackConfirm.trigger(resetStep);
      return;
    }
    resetStep();
  }

  function handleDownloadRecoveryCodes(codes: string[]) {
    try {
      const blob = new Blob(
        [`CC-AGENT 一次性恢复码（请离线妥善保存）\n\n${codes.join('\n')}\n`],
        { type: 'text/plain;charset=utf-8' },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cc-agent-recovery-codes.txt';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setRecoverySavedAck(true);
    } catch {
      setError('下载恢复码文件失败，请手动复制或截屏保存');
    }
  }

  const anyBusy = busy || bindingPasskey;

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
        <div className="cc-login-box" style={{ maxWidth: 460 }}>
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

          {recoveryCopy.state === 'fail' && (
            <div style={{ marginTop: 10 }}>
              <Banner tone="amber">
                剪贴板写入失败（可能受 HTTP 局域网权限限制），请点击「下载 .txt」或手动选中上方恢复码保存。
              </Banner>
            </div>
          )}

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginTop: 12,
              fontSize: 12.5,
              color: 'var(--ink)',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={recoverySavedAck}
              onChange={(e) => setRecoverySavedAck(e.target.checked)}
            />
            <span>我已离线保存上述一次性恢复码（关闭后不可再次查看）</span>
          </label>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 }}>
            <Button
              type="button"
              style={{ flexShrink: 0 }}
              onClick={async () => {
                const ok = await recoveryCopy.copy(recoveryCodes.join('\n'));
                if (ok) setRecoverySavedAck(true);
              }}
            >
              <CopyIcon size={14} />{' '}
              {recoveryCopy.state === 'ok'
                ? '已复制'
                : recoveryCopy.state === 'fail'
                  ? '复制失败'
                  : '复制全部'}
            </Button>
            <Button
              type="button"
              style={{ flexShrink: 0 }}
              onClick={() => handleDownloadRecoveryCodes(recoveryCodes)}
            >
              <DownloadIcon size={14} /> 下载 .txt
            </Button>
            <Button
              type="button"
              variant="primary"
              style={{ flex: 1, minWidth: 140 }}
              disabled={!recoverySavedAck}
              onClick={() => onAuthenticated(pendingUser)}
            >
              进入工作台
            </Button>
          </div>
          {!recoverySavedAck && (
            <FieldHint>请先复制/下载或勾选确认已保存恢复码后进入工作台</FieldHint>
          )}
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
            <Banner tone="error" onDismiss={() => setError(null)}>
              {error}
            </Banner>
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
                  <span className="cc-label">用户名（留空默认 owner）</span>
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
              <Button
                type="submit"
                variant="primary"
                block
                loading={busy}
                loadingLabel="验证中…"
                disabled={busy || !bootstrapToken.trim()}
              >
                <ShieldIcon size={15} /> 下一步：配置 TOTP 与 Passkey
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
                      onClick={() => void secretCopy.copy(bootstrapData.totpSecret)}
                    >
                      <CopyIcon size={12} />{' '}
                      {secretCopy.state === 'ok'
                        ? '已复制'
                        : secretCopy.state === 'fail'
                          ? '复制失败'
                          : '复制密钥'}
                    </button>
                  </div>
                </div>
                <div className="cc-code-block">{bootstrapData.totpSecret}</div>
                {secretCopy.state === 'fail' && (
                  <FieldHint tone="warn">剪贴板复制失败，请手动选中上方密钥复制</FieldHint>
                )}
              </div>

              <div className="cc-field">
                <span className="cc-label">2. （可选）立即绑定当前设备 Passkey</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <input
                    className="cc-input"
                    aria-label="Passkey 设备名称"
                    style={{ flex: '1 1 150px', minWidth: 0 }}
                    value={passkeyLabel}
                    onChange={(e) => setPasskeyLabel(e.target.value)}
                    placeholder="设备名称（如 MacBook Touch ID）"
                  />
                  <Button
                    type="button"
                    loading={bindingPasskey}
                    loadingLabel="绑定中…"
                    onClick={handleBindBootstrapPasskey}
                    disabled={anyBusy}
                  >
                    <KeyIcon size={14} /> {passkeyResponse ? '已绑定 · 重新绑定' : '绑定 Passkey'}
                  </Button>
                </div>
                {Boolean(passkeyResponse) && (
                  <FieldHint>已捕获当前设备 Passkey 凭证，完成下方 TOTP 激活后生效</FieldHint>
                )}
              </div>

              <label className="cc-field">
                <span className="cc-label">3. 输入当前 6 位 TOTP 验证码确认激活</span>
                <input
                  className="cc-input mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="000000"
                />
                <FieldHint>请输入验证器中正在刷新的 6 位数字</FieldHint>
              </label>

              <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  type="button"
                  variant={stepBackConfirm.armed ? 'danger' : 'ghost'}
                  disabled={anyBusy}
                  onClick={handleStepBackFromBootstrap}
                >
                  {stepBackConfirm.armed ? '确认放弃已绑 Passkey？' : '上一步'}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  style={{ flex: 1 }}
                  loading={busy}
                  loadingLabel="正在激活…"
                  disabled={anyBusy || !totpCode.trim()}
                >
                  完成初始化并锁定注册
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
              loading={busy}
              loadingLabel="正在验证 Passkey…"
              onClick={handlePasskeyLogin}
              disabled={busy}
            >
              <KeyIcon size={15} /> 使用 Passkey 登录（Face ID / Touch ID）
            </Button>
            <Button
              type="button"
              variant="ghost"
              block
              disabled={busy}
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
              <FieldHint>输入 6 位动态数字，或 8 位恢复码（如 ABCD-EFGH）</FieldHint>
            </label>
            <Button
              type="submit"
              variant="primary"
              block
              loading={busy}
              loadingLabel="验证中…"
              disabled={busy || !code.trim()}
            >
              <ShieldIcon size={15} /> 验证并登录
            </Button>
            <Button
              type="button"
              variant="ghost"
              block
              disabled={busy}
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
