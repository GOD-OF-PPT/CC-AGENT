import { startRegistration } from '@simplewebauthn/browser';
import { useEffect, useState, type FormEvent } from 'react';
import {
  authApi,
  buildHostResumeCommand,
  hostsApi,
  isWindowsOs,
  type AuditLogItem,
  type AuthUser,
  type CredentialItem,
  type HostItem,
  type PairingCodeResponse,
} from '../../lib/api';
import { CopyIcon, KeyIcon, LogoutIcon, PlusIcon, RefreshIcon, StopSquareIcon, UnlockIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import { ConfirmModal, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { copyTextToClipboard } from '../../lib/mobileTouch';

const LATEST_HOST_VERSION = '0.4.19';

function buildHostUpgradeCommand(h: Pick<HostItem, 'os' | 'arch'>, origin: string): string {
  return isWindowsOs(h.os)
    ? `$svc = Get-Service -Name 'CC-AGENT-Host' -ErrorAction SilentlyContinue; $hpids = @(Get-Process cc-host -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id); $exe = (Get-Process cc-host -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path); if (-not $exe) { $exe = "$env:LOCALAPPDATA\\cc-agent\\cc-host.exe" }; $kids = if ($hpids.Count -gt 0) { @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $hpids -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId) } else { @() }; if ($svc) { Stop-Service -Name 'CC-AGENT-Host' -Force -ErrorAction SilentlyContinue }; Stop-Process -Name cc-host -Force -ErrorAction SilentlyContinue; foreach ($k in $kids) { taskkill /F /T /PID $k 2>$null | Out-Null }; Start-Sleep -Seconds 1; New-Item -ItemType Directory -Force -Path (Split-Path $exe) | Out-Null; Invoke-WebRequest "${origin}/downloads/cc-host-windows-amd64.exe" -OutFile $exe; if ($svc) { Start-Service -Name 'CC-AGENT-Host' } else { Start-Process $exe -ArgumentList "run" -WindowStyle Hidden }`
    : `curl -fsSL "${origin}/downloads/cc-host-darwin-${h.arch === 'arm64' ? 'arm64' : 'amd64'}" -o /usr/local/bin/cc-host && chmod +x /usr/local/bin/cc-host`;
}

function isHostVersionBelow(current: string, target: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('.')
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(current);
  const b = parse(target);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) < (b[i] ?? 0);
    }
  }
  return false;
}

interface SettingsPageProps {
  user: AuthUser;
  hosts: HostItem[];
  section?: 'all' | 'hosts' | 'security';
  embedded?: boolean;
  onRefreshHosts: () => Promise<void>;
  onUserUpdated: (user: AuthUser) => void;
  onLogout?: () => void;
}

export function SettingsPage({
  user,
  hosts,
  section = 'all',
  embedded = false,
  onRefreshHosts,
  onUserUpdated,
  onLogout,
}: SettingsPageProps) {
  const [labelHint, setLabelHint] = useState('');
  const [pairingCode, setPairingCode] = useState<PairingCodeResponse | null>(null);
  const [pairingOpen, setPairingOpen] = useState(() => hosts.length === 0);
  const [credentials, setCredentials] = useState<CredentialItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditVisibleCount, setAuditVisibleCount] = useState(8);
  const [passkeyLabel, setPasskeyLabel] = useState('');
  const [winClone, setWinClone] = useState(user.preferences.defaultCloneRootWindows);
  const [macClone, setMacClone] = useState(user.preferences.defaultCloneRootMac);
  const [dndEnabled, setDndEnabled] = useState(user.preferences.dndEnabled);
  const [dndStart, setDndStart] = useState(user.preferences.dndStart);
  const [dndEnd, setDndEnd] = useState(user.preferences.dndEnd);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopTarget, setStopTarget] = useState<HostItem | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<HostItem | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [auditQuery, setAuditQuery] = useState('');
  const passkeyDeleteConfirm = useKeyedConfirmArm(3500);

  async function loadSecurityData() {
    if (section === 'hosts') return;
    try {
      const [credsRes, auditRes] = await Promise.all([
        authApi.listCredentials(),
        authApi.listAuditLogs(40),
      ]);
      setCredentials(credsRes.items);
      setAuditLogs(auditRes.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载安全数据失败');
    }
  }

  useEffect(() => {
    if (section === 'hosts') return;
    void loadSecurityData();
  }, [section]);

  async function handleGeneratePairingCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await hostsApi.createPairingCode(labelHint.trim() || undefined);
      setPairingCode(res);
      setLabelHint('');
      setNotice('已生成 10 分钟一次性配对码');
      void loadSecurityData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成配对码失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleStopHost(host: HostItem) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await hostsApi.stop(host.id);
      await onRefreshHosts();
      await loadSecurityData();
      setNotice(
        res.rpcAcked
          ? `已显式停止主机「${host.name}」的 cc-host 守护进程（配对凭证保留，随时可执行 cc-host service start 恢复）`
          : `已标记主机「${host.name}」为手动停止并断开连接（若本机进程仍在，可执行 cc-host service stop；配对凭证保留）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '停止主机连接失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeHost(host: HostItem) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await hostsApi.revoke(host.id);
      await onRefreshHosts();
      await loadSecurityData();
      setNotice(`已立即吊销主机「${host.name}」的设备令牌并断开连接`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '吊销主机失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleReleaseIdleSessions(host: HostItem) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await hostsApi.releaseIdleSessions(host.id);
      await onRefreshHosts();
      if (res.releasedCount > 0) {
        setNotice(
          `已释放主机「${host.name}」上 ${res.releasedCount} 个空闲会话锁${
            res.skippedBusyCount > 0 ? `（保留 ${res.skippedBusyCount} 个运行中会话）` : ''
          }，本地 Codex Desktop 可直接续聊`,
        );
      } else if (res.skippedBusyCount > 0) {
        setNotice(`主机「${host.name}」上的 ${res.skippedBusyCount} 个会话均在运行中，暂无可释放的空闲会话`);
      } else {
        setNotice(`主机「${host.name}」当前无占锁的空闲会话`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '释放空闲会话锁失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePreferences(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await authApi.updatePreferences({
        defaultCloneRootWindows: winClone.trim(),
        defaultCloneRootMac: macClone.trim(),
        dndEnabled,
        dndStart,
        dndEnd,
      });
      onUserUpdated({ ...user, preferences: res.preferences });
      setNotice('默认目录与免打扰设置已保存');
      void loadSecurityData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddPasskey() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const { challengeId, options } = await authApi.addPasskeyOptions();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reg = await startRegistration({ optionsJSON: options as any });
      await authApi.addPasskeyVerify(challengeId, reg, passkeyLabel.trim() || undefined);
      setPasskeyLabel('');
      setNotice('新设备 Passkey 绑定成功');
      await loadSecurityData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加 Passkey 失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeletePasskey(id: string) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await authApi.deletePasskey(id);
      setNotice('Passkey 已移除');
      await loadSecurityData();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除 Passkey 失败');
    } finally {
      setBusy(false);
    }
  }

  const loginFactorCount = credentials.filter((c) => c.kind === 'passkey' || c.kind === 'totp').length;
  const showHostsSection = section === 'all' || section === 'hosts';
  const showSecuritySection = section === 'all' || section === 'security';
  const filteredAuditLogs = auditQuery.trim()
    ? auditLogs.filter((log) => {
        const q = auditQuery.trim().toLowerCase();
        return (
          log.action.toLowerCase().includes(q) ||
          log.actor.toLowerCase().includes(q) ||
          log.targetType.toLowerCase().includes(q) ||
          (log.targetId ?? '').toLowerCase().includes(q) ||
          (log.ip ?? '').toLowerCase().includes(q)
        );
      })
    : auditLogs;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 1120 }}>
      {section !== 'hosts' && !embedded && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>
              {section === 'security' ? '安全认证与只读审计日志' : '设置与安全中心'}
            </h1>
            <p style={{ margin: '2px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
              {section === 'security'
                ? '管理 Passkey 多设备安全凭证与不可篡改安全审计日志'
                : '管理宿主机配对、默认代码仓库根目录、Passkey 凭证、免打扰时段与只读审计日志'}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              void onRefreshHosts();
              void loadSecurityData();
            }}
          >
            <RefreshIcon size={14} /> 刷新
          </Button>
        </div>
      )}

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      <div className="cc-settings-grid">
        {showHostsSection && (
        <>
        <Card
          title="主机配对与设备令牌"
          subtitle="宿主机主动出站 WSS 连接 Cloud，无需内网穿透或公网入站端口"
          action={
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void onRefreshHosts()}
              >
                <RefreshIcon size={12} /> 刷新
              </Button>
              <Button
                type="button"
                size="sm"
                variant={pairingOpen ? 'default' : 'primary'}
                onClick={() => setPairingOpen((v) => !v)}
              >
                <PlusIcon size={12} /> {pairingOpen ? '收起配对' : '配对新主机'}
              </Button>
            </div>
          }
        >
          <div className="cc-host-list">
            {hosts.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12.5 }}>尚未配对任何宿主机，请在下方生成一次性配对码。</div>
            ) : (
              hosts.map((h) => {
                const needsUpgrade = !h.revokedAt && isHostVersionBelow(h.version, LATEST_HOST_VERSION);
                const handleCopyUpgrade = async () => {
                  const cmd = buildHostUpgradeCommand(h, window.location.origin);
                  const ok = await copyTextToClipboard(cmd);
                  setNotice(ok ? '已复制一键升级命令到剪贴板' : '复制失败，请手动复制升级命令');
                };
                return (
                <div key={h.id} className="cc-host-card">
                  <div className="cc-host-card-head">
                    <div className="cc-host-card-identity">
                      <StatusDot status={h.revokedAt ? 'red' : h.online ? 'online' : 'offline'} />
                      <strong className="cc-host-card-name">{h.name}</strong>
                      <Badge>{h.os}/{h.arch}</Badge>
                      <Badge>v{h.version}</Badge>
                      {!h.revokedAt && !h.online && h.stoppedAt && <Badge tone="amber">已手动停止</Badge>}
                      {h.revokedAt && <Badge tone="red">已吊销</Badge>}
                    </div>
                  </div>
                  {h.clis && h.clis.length > 0 && (
                    <div className="cc-host-card-clis">
                      {h.clis
                        .filter((c) => c.installed)
                        .map((c) => (
                          <HarnessBadge key={c.kind} kind={c.kind} />
                        ))}
                    </div>
                  )}
                  {needsUpgrade && (
                    <div className="cc-host-upgrade-banner">
                      <span className="cc-host-upgrade-text">
                        宿主机 Agent 可升级至 v{LATEST_HOST_VERSION}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        style={{ flexShrink: 0 }}
                        onClick={() => void handleCopyUpgrade()}
                      >
                        <CopyIcon size={12} /> 复制一键升级命令
                      </Button>
                    </div>
                  )}
                  {!h.revokedAt && (
                    <div className="cc-host-card-actions">
                      {!needsUpgrade && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          title={`复制最新 v${LATEST_HOST_VERSION} 宿主机一键升级/重装命令`}
                          onClick={() => void handleCopyUpgrade()}
                        >
                          <CopyIcon size={12} /> 复制升级命令
                        </Button>
                      )}
                      {h.online && (h.metrics?.activeSessions ?? 0) > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          title="释放该宿主机上全部空闲会话的写入锁（运行中的会话不受影响）"
                          onClick={() => void handleReleaseIdleSessions(h)}
                        >
                          <UnlockIcon size={12} /> 释放空闲锁 ({h.metrics?.activeSessions})
                        </Button>
                      )}
                      {h.online && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          title="显式停止宿主机 cc-host 守护进程以释放资源（保留配对凭证，不触发掉线告警）"
                          onClick={() => setStopTarget(h)}
                        >
                          <StopSquareIcon size={11} /> 停止连接
                        </Button>
                      )}
                      {!h.online && h.stoppedAt && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          title="复制宿主机恢复启动命令（保留原配对凭证）"
                          onClick={async () => {
                            const ok = await copyTextToClipboard(buildHostResumeCommand(h));
                            setNotice(
                              ok
                                ? '已复制宿主机恢复启动命令（在宿主机终端执行即可重新连接）'
                                : '复制失败，请在宿主机终端执行 cc-host service start',
                            );
                          }}
                        >
                          <CopyIcon size={12} /> 复制恢复命令
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        style={{ marginLeft: 'auto' }}
                        disabled={busy}
                        onClick={() => setRevokeTarget(h)}
                      >
                        吊销令牌
                      </Button>
                    </div>
                  )}
                  <details className="cc-host-tech-details">
                    <summary>连接详情 · {h.metrics?.activeSessions ?? 0} 活跃会话 · {h.cloneRoot || '未设目录'}</summary>
                    <div className="cc-host-card-meta mono">
                      ID: {h.id} · v{h.version} · ack_seq={h.lastAckSeq} · clone={h.cloneRoot || '—'}
                    </div>
                  </details>
                </div>
                );
              })
            )}
          </div>

          {(pairingOpen || pairingCode || hosts.length === 0) && (
            <div className="cc-host-pair-section" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--hair)' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)', marginBottom: 8 }}>
                配对新宿主机
              </div>
              <form onSubmit={handleGeneratePairingCode} className="cc-inline-form-row" style={{ marginBottom: pairingCode ? 12 : 0 }}>
                <input
                  className="cc-input"
                  value={labelHint}
                  onChange={(e) => setLabelHint(e.target.value)}
                  placeholder="主机别名（如 Win11-PC / Mac-Dev）"
                />
                <Button type="submit" variant="primary" disabled={busy}>
                  生成配对码
                </Button>
              </form>

              {pairingCode && (
                <div style={{ display: 'grid', gap: 8 }}>
                  <Banner tone="amber">
                    一次性配对码：<strong className="mono">{pairingCode.code}</strong>（有效期至{' '}
                    {new Date(pairingCode.expiresAt).toLocaleTimeString()}）
                  </Banner>
                  <div className="cc-code-block">{pairingCode.cliCommand}</div>
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={async () => {
                        const ok = await copyTextToClipboard(pairingCode.cliCommand);
                        setNotice(ok ? '已复制配对命令到剪贴板' : '复制失败，请长按上方命令手动选择');
                      }}
                    >
                      <CopyIcon size={13} /> 复制配对命令
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </Card>

        <Card
          title="默认 Clone 目录与通知免打扰"
          subtitle="GitHub 托管克隆默认根目录与推送静默时段"
        >
          <form onSubmit={handleSavePreferences} style={{ display: 'grid', gap: 12 }}>
            <label className="cc-field">
              <span className="cc-label">Windows 默认 Clone 根目录</span>
              <input
                className="cc-input mono"
                value={winClone}
                onChange={(e) => setWinClone(e.target.value)}
              />
            </label>
            <label className="cc-field">
              <span className="cc-label">macOS 默认 Clone 根目录</span>
              <input
                className="cc-input mono"
                value={macClone}
                onChange={(e) => setMacClone(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                id="dnd-toggle"
                type="checkbox"
                checked={dndEnabled}
                onChange={(e) => setDndEnabled(e.target.checked)}
              />
              <label htmlFor="dnd-toggle" style={{ color: 'var(--ink)', fontSize: 13 }}>
                启用夜间免打扰（DND，仅普通通知静默，审批请求保持可见）
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 10 }}>
              <label className="cc-field">
                <span className="cc-label">开始时间</span>
                <input
                  className="cc-input mono"
                  type="time"
                  disabled={!dndEnabled}
                  value={dndStart}
                  onChange={(e) => setDndStart(e.target.value)}
                />
              </label>
              <label className="cc-field">
                <span className="cc-label">结束时间</span>
                <input
                  className="cc-input mono"
                  type="time"
                  disabled={!dndEnabled}
                  value={dndEnd}
                  onChange={(e) => setDndEnd(e.target.value)}
                />
              </label>
            </div>
            <div>
              <Button type="submit" variant="primary" disabled={busy}>
                保存偏好设置
              </Button>
            </div>
          </form>
        </Card>
        </>
        )}

        {showSecuritySection && (
        <>
        <Card
          title="Passkey 与认证凭证"
          subtitle="支持在 iPhone / MacBook / Windows 等多设备分别绑定 Passkey"
        >
          <div className="cc-inline-form-row" style={{ marginBottom: 12 }}>
            <input
              className="cc-input"
              value={passkeyLabel}
              onChange={(e) => setPasskeyLabel(e.target.value)}
              placeholder="新设备名称（如 iPhone Face ID）"
            />
            <Button type="button" variant="primary" onClick={handleAddPasskey} disabled={busy}>
              <KeyIcon size={14} /> 添加 Passkey
            </Button>
          </div>

          <div style={{ display: 'grid', gap: 8 }}>
            {credentials.map((cr) => (
              <div
                key={cr.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--hair)',
                  background: 'var(--well)',
                  minWidth: 0,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 160px' }}>
                  <div style={{ color: 'var(--ink)', fontWeight: 500, overflowWrap: 'anywhere' }}>
                    {cr.label}{' '}
                    <Badge tone={cr.kind === 'passkey' ? 'blue' : 'default'}>{cr.kind}</Badge>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    {cr.kind === 'recovery_codes'
                      ? `剩余可用一次性恢复码：${cr.remainingRecoveryCodes ?? 0} 个`
                      : `创建于 ${new Date(cr.createdAt).toLocaleString()}`}
                  </div>
                </div>
                {cr.kind === 'passkey' && (
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    disabled={busy || loginFactorCount <= 1}
                    onClick={() => passkeyDeleteConfirm.trigger(cr.id, () => handleDeletePasskey(cr.id))}
                  >
                    {passkeyDeleteConfirm.armedKey === cr.id ? '确认移除？' : '移除'}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </Card>

        <Card
          title="不可篡改安全审计日志（只读）"
          subtitle="记录认证、主机配对、令牌吊销与远程会话操作"
          action={
            <Button
              type="button"
              size="sm"
              onClick={() => void loadSecurityData()}
            >
              <RefreshIcon size={12} /> 刷新
            </Button>
          }
        >
          {auditLogs.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <input
                className="cc-input"
                aria-label="筛选审计日志"
                placeholder="筛选操作、目标或 IP…"
                value={auditQuery}
                onChange={(e) => {
                  setAuditQuery(e.target.value);
                  setAuditVisibleCount(8);
                }}
              />
            </div>
          )}
          <div style={{ display: 'grid', gap: 6 }}>
            {filteredAuditLogs.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>
                {auditLogs.length === 0 ? '暂无审计记录。' : '未找到匹配的审计记录。'}
              </div>
            ) : (
              <>
                {filteredAuditLogs.slice(0, auditVisibleCount).map((log) => (
                  <div
                    key={log.id}
                    style={{
                      padding: '7px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--hair)',
                      background: 'var(--well)',
                      fontSize: 12,
                      minWidth: 0,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '2px 8px' }}>
                      <span className="mono" style={{ color: 'var(--blue)' }}>
                        {log.action}
                      </span>
                      <span style={{ color: 'var(--quiet)', fontSize: 11 }}>
                        {new Date(log.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <div style={{ color: 'var(--dim)', fontSize: 11.5, marginTop: 2 }}>
                      actor={log.actor} · target={log.targetType}
                      {log.targetId ? `/${log.targetId.slice(0, 12)}` : ''} · ip={log.ip || '—'}
                    </div>
                  </div>
                ))}
                {filteredAuditLogs.length > auditVisibleCount && (
                  <div style={{ display: 'flex', justifyContent: 'center', marginTop: 4 }}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setAuditVisibleCount((c) => c + 12)}
                    >
                      显示更多（剩余 {filteredAuditLogs.length - auditVisibleCount} 条）
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </Card>

        {onLogout && (
          <Card
            title="当前登录会话"
            subtitle={`已登录账户：${user.displayName || user.username}（@${user.username}）`}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                退出后需重新使用 Passkey 或 TOTP 验证码登录。
              </span>
              <Button
                type="button"
                variant="danger"
                size="sm"
                onClick={() => setLogoutConfirmOpen(true)}
              >
                <LogoutIcon size={13} /> 退出登录
              </Button>
            </div>
          </Card>
        )}
        </>
        )}
      </div>
      {showSecuritySection && onLogout && (
        <ConfirmModal
          open={logoutConfirmOpen}
          title="退出当前登录"
          description="确定要退出当前设备的 CC-AGENT 登录状态吗？运行中的宿主机任务不受影响。"
          confirmLabel="确认退出登录"
          danger
          onCancel={() => setLogoutConfirmOpen(false)}
          onConfirm={() => {
            setLogoutConfirmOpen(false);
            onLogout();
          }}
        />
      )}
      {showHostsSection && (
      <>
      <ConfirmModal
        open={Boolean(stopTarget)}
        title="停止宿主机 cc-host 连接"
        description={
          stopTarget
            ? `将通知宿主机「${stopTarget.name}」优雅关闭后台 cc-host 守护进程以释放 CPU/内存资源。设备配对凭证将保留，不会触发掉线告警，后续随时可在该宿主机终端运行 cc-host service start 恢复连接。`
            : ''
        }
        warning={
          stopTarget && (stopTarget.metrics?.activeSessions ?? 0) > 0
            ? `该宿主机当前有 ${stopTarget.metrics?.activeSessions} 个活跃托管会话，停止连接将中止它们。`
            : undefined
        }
        confirmLabel="确认停止连接"
        busy={busy}
        onCancel={() => setStopTarget(null)}
        onConfirm={async () => {
          const target = stopTarget;
          setStopTarget(null);
          if (target) await handleStopHost(target);
        }}
      />
      <ConfirmModal
        open={Boolean(revokeTarget)}
        title="确认吊销宿主机令牌"
        description={
          revokeTarget
            ? `将立即吊销宿主机「${revokeTarget.name}」的设备认证令牌并断开当前连接。`
            : ''
        }
        warning="吊销后无法通过远程恢复连接，必须在该宿主机本机重新运行 cc-host pair 完成配对。"
        confirmLabel="确认吊销令牌"
        danger
        busy={busy}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={async () => {
          const target = revokeTarget;
          setRevokeTarget(null);
          if (target) await handleRevokeHost(target);
        }}
      />
      </>
      )}
    </div>
  );
}
