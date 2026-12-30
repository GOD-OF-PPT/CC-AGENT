import type { PermissionLevel } from '@cc-agent/protocol';
import { startRegistration } from '@simplewebauthn/browser';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  apiFetch,
  authApi,
  buildHostResumeCommand,
  hostsApi,
  isWindowsOs,
  pushApi,
  type AuditLogItem,
  type AuthUser,
  type CredentialItem,
  type HostItem,
  type PairingCodeResponse,
} from '../../lib/api';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  KeyIcon,
  LogoutIcon,
  PlusIcon,
  RefreshIcon,
  StopSquareIcon,
  UnlockIcon,
} from '../../components/ui/icons';
import {
  Badge,
  Banner,
  Button,
  Card,
  DisabledHint,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StatusDot,
  StudioSelect,
} from '../../components/ui/primitives';
import {
  getLocalPermissionMeta,
  LOCAL_PERMISSION_MENU_ORDER,
} from '../../lib/localPermissions';
import { ConfirmModal, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { copyTextToClipboard } from '../../lib/mobileTouch';
import { formatUiError, formatWebAuthnUiError } from '../../lib/uiError';

// Must stay in sync with HostVersion in host/cmd/cc-host/main.go (enforced by INV-6).
const LATEST_HOST_VERSION = '0.4.39';

type PairingStatus = 'ready' | 'already_used' | 'expired' | 'pairing_retryable';

function buildHostUpgradeCommand(h: Pick<HostItem, 'os' | 'arch'>, origin: string): string {
  if (isWindowsOs(h.os)) {
    return `$svc = Get-Service -Name 'CC-AGENT-Host' -ErrorAction SilentlyContinue; $hpids = @(Get-Process cc-host -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id); $exe = (Get-Process cc-host -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path); if (-not $exe) { $exe = "$env:LOCALAPPDATA\\cc-agent\\cc-host.exe" }; $kids = if ($hpids.Count -gt 0) { @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $hpids -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId) } else { @() }; if ($svc) { Stop-Service -Name 'CC-AGENT-Host' -Force -ErrorAction SilentlyContinue }; Stop-Process -Name cc-host -Force -ErrorAction SilentlyContinue; foreach ($k in $kids) { taskkill /F /T /PID $k 2>$null | Out-Null }; Start-Sleep -Seconds 1; New-Item -ItemType Directory -Force -Path (Split-Path $exe) | Out-Null; Invoke-WebRequest "${origin}/downloads/cc-host-windows-amd64.exe" -OutFile $exe; if ($svc) { Start-Service -Name 'CC-AGENT-Host' } else { Start-Process $exe -ArgumentList "run" -WindowStyle Hidden }`;
  }
  const osLow = (h.os ?? '').trim().toLowerCase();
  const arch = h.arch === 'arm64' ? 'arm64' : 'amd64';
  if (osLow === 'linux') {
    return `EXE="$(command -v cc-host 2>/dev/null || echo "$HOME/.local/bin/cc-host")"; mkdir -p "$(dirname "$EXE")"; "$EXE" service stop 2>/dev/null || true; curl -fsSL "${origin}/downloads/cc-host-linux-${arch}" -o "$EXE.tmp" && chmod +x "$EXE.tmp" && mv "$EXE.tmp" "$EXE" && ("$EXE" service start || nohup "$EXE" run >/tmp/cc-host.log 2>&1 &)`;
  }
  return `EXE="$(command -v cc-host 2>/dev/null || ([ -x "$HOME/.local/bin/cc-host" ] && echo "$HOME/.local/bin/cc-host") || echo "/usr/local/bin/cc-host")"; mkdir -p "$(dirname "$EXE")"; "$EXE" service stop 2>/dev/null || true; curl -fsSL "${origin}/downloads/cc-host-darwin-${arch}" -o "$EXE.tmp" && chmod +x "$EXE.tmp" && mv "$EXE.tmp" "$EXE" && ("$EXE" service start || nohup "$EXE" run >/tmp/cc-host.log 2>&1 &)`;
}

function formatRelativeSeen(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '未知';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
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
  onLogout?: () => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  onToast?: (msg: string) => void;
}

export function SettingsPage({
  user,
  hosts,
  section = 'all',
  embedded = false,
  onRefreshHosts,
  onUserUpdated,
  onLogout,
  onDirtyChange,
  onToast,
}: SettingsPageProps) {
  const [labelHint, setLabelHint] = useState('');
  const [pairingCode, setPairingCode] = useState<PairingCodeResponse | null>(null);
  const [pairingStatus, setPairingStatus] = useState<PairingStatus>('ready');
  const [pairingStatusError, setPairingStatusError] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(() => hosts.length === 0);
  const [pairingNowMs, setPairingNowMs] = useState(() => Date.now());
  const [credentials, setCredentials] = useState<CredentialItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [auditLoadingMore, setAuditLoadingMore] = useState(false);
  const [auditVisibleCount, setAuditVisibleCount] = useState(8);
  const [expandedAuditIds, setExpandedAuditIds] = useState<Record<string, boolean>>({});
  const [securityLoading, setSecurityLoading] = useState(false);
  const [securityError, setSecurityError] = useState<string | null>(null);
  const [securityLoadedOnce, setSecurityLoadedOnce] = useState(false);
  const [passkeyLabel, setPasskeyLabel] = useState('');
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const resolvedUserDefaultPerm: PermissionLevel =
    user.preferences.defaultPermissionLevel ?? 'auto_in_worktree';
  const [defaultPerm, setDefaultPerm] = useState<PermissionLevel>(resolvedUserDefaultPerm);
  const [winClone, setWinClone] = useState(user.preferences.defaultCloneRootWindows);
  const [macClone, setMacClone] = useState(user.preferences.defaultCloneRootMac);
  const [dndEnabled, setDndEnabled] = useState(user.preferences.dndEnabled);
  const [dndStart, setDndStart] = useState(user.preferences.dndStart);
  const [dndEnd, setDndEnd] = useState(user.preferences.dndEnd);
  const [prefsSaving, setPrefsSaving] = useState(false);
  const [pushState, setPushState] = useState<'unsupported' | 'default' | 'granted' | 'denied'>(() => {
    if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
      return 'unsupported';
    }
    return Notification.permission as 'default' | 'granted' | 'denied';
  });
  const [pushBusy, setPushBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshingHosts, setRefreshingHosts] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [busyHostActionKeys, setBusyHostActionKeys] = useState<Record<string, boolean>>({});
  const [deletingPasskeyIds, setDeletingPasskeyIds] = useState<Record<string, boolean>>({});
  const [seenNowMs, setSeenNowMs] = useState(() => Date.now());
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [stopTarget, setStopTarget] = useState<HostItem | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<HostItem | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [auditQuery, setAuditQuery] = useState('');
  const [auditSearchFocused, setAuditSearchFocused] = useState(false);
  const passkeyDeleteConfirm = useKeyedConfirmArm(3500);
  const mountedRef = useRef(true);
  const refreshingHostsRef = useRef(false);
  const pairingBusyRef = useRef(false);
  const busyHostActionKeysRef = useRef(new Set<string>());
  const deletingPasskeyIdsRef = useRef(new Set<string>());
  const prefsSavingRef = useRef(false);
  const pushBusyRef = useRef(false);
  const passkeyBusyRef = useRef(false);
  const logoutBusyRef = useRef(false);
  const auditLoadingMoreRef = useRef(false);
  const securityReqSeqRef = useRef(0);
  const auditSearchInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const lastSyncedPrefsRef = useRef({
    defaultPerm: resolvedUserDefaultPerm,
    winClone: user.preferences.defaultCloneRootWindows,
    macClone: user.preferences.defaultCloneRootMac,
    dndEnabled: user.preferences.dndEnabled,
    dndStart: user.preferences.dndStart,
    dndEnd: user.preferences.dndEnd,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function setHostActionBusy(key: string, busy: boolean) {
    if (busy) {
      busyHostActionKeysRef.current.add(key);
    } else {
      busyHostActionKeysRef.current.delete(key);
    }
    if (mountedRef.current) {
      setBusyHostActionKeys((prev) => {
        if (busy) return prev[key] ? prev : { ...prev, [key]: true };
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  function setPasskeyDeleting(id: string, busy: boolean) {
    if (busy) {
      deletingPasskeyIdsRef.current.add(id);
    } else {
      deletingPasskeyIdsRef.current.delete(id);
    }
    if (mountedRef.current) {
      setDeletingPasskeyIds((prev) => {
        if (busy) return prev[id] ? prev : { ...prev, [id]: true };
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }

  function guardImeFormEnter(e: ReactKeyboardEvent<HTMLFormElement>) {
    if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
      e.preventDefault();
    }
  }

  const isPrefsDirty =
    defaultPerm !== resolvedUserDefaultPerm ||
    winClone !== user.preferences.defaultCloneRootWindows ||
    macClone !== user.preferences.defaultCloneRootMac ||
    dndEnabled !== user.preferences.dndEnabled ||
    dndStart !== user.preferences.dndStart ||
    dndEnd !== user.preferences.dndEnd;

  const pairingRemainingSec = pairingCode
    ? Math.max(0, Math.ceil((Date.parse(pairingCode.expiresAt) - pairingNowMs) / 1000))
    : 0;
  const pairingUsed = pairingStatus === 'already_used';
  const pairingExpired = pairingStatus === 'expired' || Boolean(pairingCode && pairingRemainingSec <= 0);
  const pairingActive = Boolean(pairingCode && !pairingUsed && !pairingExpired);

  // Sync external preference updates when form hasn't been edited locally
  useEffect(() => {
    const prev = lastSyncedPrefsRef.current;
    const wasClean =
      defaultPerm === prev.defaultPerm &&
      winClone === prev.winClone &&
      macClone === prev.macClone &&
      dndEnabled === prev.dndEnabled &&
      dndStart === prev.dndStart &&
      dndEnd === prev.dndEnd;
    if (wasClean) {
      setDefaultPerm(resolvedUserDefaultPerm);
      setWinClone(user.preferences.defaultCloneRootWindows);
      setMacClone(user.preferences.defaultCloneRootMac);
      setDndEnabled(user.preferences.dndEnabled);
      setDndStart(user.preferences.dndStart);
      setDndEnd(user.preferences.dndEnd);
    }
    lastSyncedPrefsRef.current = {
      defaultPerm: resolvedUserDefaultPerm,
      winClone: user.preferences.defaultCloneRootWindows,
      macClone: user.preferences.defaultCloneRootMac,
      dndEnabled: user.preferences.dndEnabled,
      dndStart: user.preferences.dndStart,
      dndEnd: user.preferences.dndEnd,
    };
  }, [
    resolvedUserDefaultPerm,
    user.preferences.defaultCloneRootWindows,
    user.preferences.defaultCloneRootMac,
    user.preferences.dndEnabled,
    user.preferences.dndStart,
    user.preferences.dndEnd,
  ]);

  // Report unsaved preferences or active pairing code to SettingsModal
  useEffect(() => {
    const dirty =
      (section === 'all' || section === 'hosts') &&
      (isPrefsDirty || pairingActive);
    onDirtyChange?.(dirty);
  }, [section, isPrefsDirty, pairingActive, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [onDirtyChange]);

  // 30s tick so relative "上次活跃 X 分钟前" labels stay fresh while modal is open
  useEffect(() => {
    const id = window.setInterval(() => setSeenNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // 1s live countdown while pairing code is active (stops automatically on use/expiry)
  useEffect(() => {
    if (!pairingCode || !pairingActive) return;
    const expiresAtMs = Date.parse(pairingCode.expiresAt);
    const now = Date.now();
    setPairingNowMs(now);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= now) return;
    const id = window.setInterval(() => {
      const tickNow = Date.now();
      setPairingNowMs(tickNow);
      if (expiresAtMs <= tickNow) {
        window.clearInterval(id);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [pairingCode, pairingActive]);

  const refreshPairedHostsRef = useRef(onRefreshHosts);
  useEffect(() => {
    refreshPairedHostsRef.current = onRefreshHosts;
  }, [onRefreshHosts]);

  useEffect(() => {
    if (!pairingCode || section === 'security') return;
    const controller = new AbortController();
    let timer: number | undefined;
    const checkStatus = async () => {
      try {
        const { status } = await apiFetch<{ status: PairingStatus }>(
          `/api/hosts/pairing-codes/${encodeURIComponent(pairingCode.id)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPairingStatus(status);
        setPairingStatusError(false);
        if (status === 'already_used') {
          void refreshPairedHostsRef.current().catch(() => {});
          return;
        }
        if (status === 'expired') return;
      } catch {
        if (controller.signal.aborted) return;
        setPairingStatusError(true);
      }
      timer = window.setTimeout(() => void checkStatus(), 2000);
    };
    void checkStatus();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [pairingCode, section]);

  useEffect(() => {
    if (error && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  function markCopied(key: string, successMsg: string) {
    setCopiedKey(key);
    setError(null);
    setNotice(successMsg);
    onToast?.(successMsg);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      copyTimerRef.current = null;
    }, 1800);
  }

  async function loadSecurityData() {
    if (section === 'hosts') return;
    const reqSeq = ++securityReqSeqRef.current;
    setSecurityLoading(true);
    setSecurityError(null);
    setError(null);
    try {
      const [credsRes, auditRes] = await Promise.all([
        authApi.listCredentials(),
        authApi.listAuditLogs(40, 0),
      ]);
      if (!mountedRef.current || securityReqSeqRef.current !== reqSeq) return;
      setCredentials(credsRes.items);
      setAuditLogs(auditRes.items);
      setAuditHasMore(auditRes.items.length >= 40);
      setSecurityLoadedOnce(true);
      setSecurityError(null);
    } catch (err) {
      if (!mountedRef.current || securityReqSeqRef.current !== reqSeq) return;
      const msg = formatUiError(err, '加载安全数据失败');
      setSecurityError(msg);
      setError(msg);
    } finally {
      if (mountedRef.current && securityReqSeqRef.current === reqSeq) {
        setSecurityLoading(false);
      }
    }
  }

  async function handleRefreshHostsClick() {
    if (refreshingHostsRef.current) return;
    refreshingHostsRef.current = true;
    setRefreshingHosts(true);
    setError(null);
    try {
      await onRefreshHosts();
      if (!mountedRef.current) return;
      setNotice('宿主机列表已刷新');
      onToast?.('宿主机列表已刷新');
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '刷新宿主机列表失败'));
    } finally {
      refreshingHostsRef.current = false;
      if (mountedRef.current) {
        setRefreshingHosts(false);
      }
    }
  }

  async function handleStandaloneRefresh() {
    await Promise.all([
      handleRefreshHostsClick().catch((err) => {
        if (mountedRef.current) {
          setError(formatUiError(err, '刷新宿主机列表失败'));
        }
      }),
      loadSecurityData(),
    ]);
  }

  async function loadMoreAuditLogs() {
    if (auditLoadingMoreRef.current || !auditHasMore) return;
    const baseSeq = securityReqSeqRef.current;
    auditLoadingMoreRef.current = true;
    setAuditLoadingMore(true);
    setError(null);
    try {
      const res = await authApi.listAuditLogs(40, auditLogs.length);
      if (!mountedRef.current || securityReqSeqRef.current !== baseSeq) return;
      if (res.items.length === 0) {
        setAuditHasMore(false);
      } else {
        setAuditLogs((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          const merged = [...prev];
          for (const item of res.items) {
            if (!seen.has(item.id)) merged.push(item);
          }
          return merged;
        });
        setAuditVisibleCount((c) => c + res.items.length);
        setAuditHasMore(res.items.length >= 40);
      }
    } catch (err) {
      if (!mountedRef.current || securityReqSeqRef.current !== baseSeq) return;
      setError(formatUiError(err, '加载更早审计日志失败'));
    } finally {
      auditLoadingMoreRef.current = false;
      if (mountedRef.current) {
        setAuditLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    if (section === 'hosts') {
      securityReqSeqRef.current += 1;
      setSecurityLoading(false);
      return;
    }
    void loadSecurityData();
    return () => {
      securityReqSeqRef.current += 1;
    };
  }, [section]);

  async function handleGeneratePairingCode(e?: FormEvent) {
    e?.preventDefault();
    if (pairingBusyRef.current) return;
    pairingBusyRef.current = true;
    setError(null);
    setNotice(null);
    setPairingBusy(true);
    try {
      const res = await hostsApi.createPairingCode(labelHint.trim() || undefined);
      if (!mountedRef.current) return;
      setPairingNowMs(Date.now());
      setPairingStatus('ready');
      setPairingStatusError(false);
      setPairingCode(res);
      setPairingOpen(true);
      setLabelHint('');
      const msg = '已生成 10 分钟一次性配对码';
      setNotice(msg);
      onToast?.(msg);
      void loadSecurityData();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '生成配对码失败'));
    } finally {
      pairingBusyRef.current = false;
      if (mountedRef.current) {
        setPairingBusy(false);
      }
    }
  }

  async function handleStopHost(host: HostItem) {
    const k = `stop:${host.id}`;
    if (busyHostActionKeysRef.current.has(k) || busyHostActionKeysRef.current.has(`revoke:${host.id}`)) {
      return;
    }
    setError(null);
    setNotice(null);
    setHostActionBusy(k, true);
    try {
      const res = await hostsApi.stop(host.id);
      await onRefreshHosts();
      await loadSecurityData();
      if (!mountedRef.current) return;
      const resumeCmd = buildHostResumeCommand(host);
      const msg = res.rpcAcked
        ? `已显式停止主机「${host.name}」的 cc-host 守护进程（配对凭证保留，随时可执行 ${resumeCmd} 恢复）`
        : `已标记主机「${host.name}」为手动停止并断开连接（配对凭证保留，恢复命令：${resumeCmd}）`;
      setNotice(msg);
      onToast?.(`已停止主机「${host.name}」连接`);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '停止主机连接失败'));
    } finally {
      setHostActionBusy(k, false);
    }
  }

  async function handleRevokeHost(host: HostItem) {
    const k = `revoke:${host.id}`;
    if (busyHostActionKeysRef.current.has(k) || busyHostActionKeysRef.current.has(`stop:${host.id}`)) {
      return;
    }
    setError(null);
    setNotice(null);
    setHostActionBusy(k, true);
    try {
      await hostsApi.revoke(host.id);
      await onRefreshHosts();
      await loadSecurityData();
      if (!mountedRef.current) return;
      const msg = `已立即吊销主机「${host.name}」的设备令牌并断开连接`;
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '吊销主机失败'));
    } finally {
      setHostActionBusy(k, false);
    }
  }

  async function handleReleaseIdleSessions(host: HostItem) {
    const k = `release:${host.id}`;
    if (
      busyHostActionKeysRef.current.has(k) ||
      busyHostActionKeysRef.current.has(`stop:${host.id}`) ||
      busyHostActionKeysRef.current.has(`revoke:${host.id}`)
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setHostActionBusy(k, true);
    try {
      const res = await hostsApi.releaseIdleSessions(host.id);
      await onRefreshHosts();
      if (!mountedRef.current) return;
      const msg =
        res.releasedCount > 0
          ? `已释放主机「${host.name}」上 ${res.releasedCount} 个空闲会话锁${
              res.skippedBusyCount > 0 ? `（保留 ${res.skippedBusyCount} 个运行中会话）` : ''
            }，本地 Codex Desktop 可直接续聊`
          : res.skippedBusyCount > 0
            ? `主机「${host.name}」上的 ${res.skippedBusyCount} 个会话均在运行中，暂无可释放的空闲会话`
            : `主机「${host.name}」当前无占锁的空闲会话`;
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '释放空闲会话锁失败'));
    } finally {
      setHostActionBusy(k, false);
    }
  }

  async function handleSavePreferences(e: FormEvent) {
    e.preventDefault();
    if (prefsSavingRef.current) return;
    setError(null);
    setNotice(null);
    const trimmedWin = winClone.trim();
    const trimmedMac = macClone.trim();
    if (!trimmedWin || !trimmedMac) {
      setError('Windows 与 macOS 默认 Clone 根目录均不能为空');
      return;
    }
    const timeRe = /^\d{2}:\d{2}$/;
    if (!timeRe.test(dndStart) || !timeRe.test(dndEnd)) {
      setError('请填写有效的免打扰时间（格式 HH:MM，例如 23:00）');
      return;
    }
    prefsSavingRef.current = true;
    setPrefsSaving(true);
    try {
      const res = await authApi.updatePreferences({
        defaultPermissionLevel: defaultPerm,
        defaultCloneRootWindows: trimmedWin,
        defaultCloneRootMac: trimmedMac,
        dndEnabled,
        dndStart,
        dndEnd,
      });
      if (!mountedRef.current) return;
      onUserUpdated({ ...user, preferences: res.preferences });
      const msg = '默认本地权限、目录与免打扰设置已保存';
      setNotice(msg);
      onToast?.(msg);
      void loadSecurityData();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '保存偏好设置失败'));
    } finally {
      prefsSavingRef.current = false;
      if (mountedRef.current) {
        setPrefsSaving(false);
      }
    }
  }

  async function handleSubscribePush() {
    if (pushBusyRef.current) return;
    if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
      setError('当前浏览器不支持 Web Push 通知');
      return;
    }
    pushBusyRef.current = true;
    setPushBusy(true);
    setError(null);
    try {
      const perm = await Notification.requestPermission();
      if (!mountedRef.current) return;
      setPushState(perm as 'default' | 'granted' | 'denied');
      if (perm === 'denied') {
        setError('浏览器已拒绝通知权限，请在地址栏站点权限中手动改为「允许」后刷新重试');
        return;
      }
      if (perm !== 'granted') {
        setNotice('已取消本次通知授权弹窗，后续可随时再次点击开启');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      if (!mountedRef.current) return;
      if (!reg.pushManager) {
        setNotice('浏览器通知权限已开启（当前环境不支持 PushManager 后台推送）');
        return;
      }
      const { publicKey } = await pushApi.vapidPublicKey();
      if (!mountedRef.current) return;
      const existing = await reg.pushManager.getSubscription();
      const sub =
        existing ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        }));
      const subJson = sub.toJSON();
      if (subJson.endpoint && subJson.keys?.p256dh && subJson.keys?.auth) {
        await pushApi.subscribe({
          endpoint: subJson.endpoint,
          keys: { p256dh: subJson.keys.p256dh, auth: subJson.keys.auth },
        });
      }
      if (!mountedRef.current) return;
      const msg = '浏览器实时审批推送通知已开启并同步至服务器';
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '开启 Web Push 推送失败'));
    } finally {
      pushBusyRef.current = false;
      if (mountedRef.current) {
        setPushBusy(false);
      }
    }
  }

  async function handleAddPasskey(e?: FormEvent) {
    e?.preventDefault();
    if (passkeyBusyRef.current) return;
    if (typeof window === 'undefined' || typeof window.PublicKeyCredential === 'undefined') {
      setError('当前浏览器或环境不支持 Passkey（需在 HTTPS / localhost 下的现代浏览器中绑定）');
      return;
    }
    passkeyBusyRef.current = true;
    setError(null);
    setNotice(null);
    setPasskeyBusy(true);
    try {
      const { challengeId, options } = await authApi.addPasskeyOptions();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reg = await startRegistration({ optionsJSON: options as any });
      await authApi.addPasskeyVerify(challengeId, reg, passkeyLabel.trim() || undefined);
      if (!mountedRef.current) return;
      setPasskeyLabel('');
      const msg = '新设备 Passkey 绑定成功';
      setNotice(msg);
      onToast?.(msg);
      await loadSecurityData();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatWebAuthnUiError(err, '添加 Passkey 失败'));
    } finally {
      passkeyBusyRef.current = false;
      if (mountedRef.current) {
        setPasskeyBusy(false);
      }
    }
  }

  async function handleDeletePasskey(id: string) {
    if (deletingPasskeyIdsRef.current.has(id) || passkeyBusyRef.current) return;
    setError(null);
    setNotice(null);
    setPasskeyDeleting(id, true);
    try {
      await authApi.deletePasskey(id);
      if (!mountedRef.current) return;
      const msg = 'Passkey 已移除';
      setNotice(msg);
      onToast?.(msg);
      await loadSecurityData();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUiError(err, '移除 Passkey 失败'));
    } finally {
      setPasskeyDeleting(id, false);
    }
  }

  const loginFactorCount = credentials.filter((c) => c.kind === 'passkey' || c.kind === 'totp').length;
  const anyPasskeyDeleting = Object.keys(deletingPasskeyIds).length > 0;

  // Auto-disarm Passkey delete confirmation when context changes or credential disappears
  useEffect(() => {
    if (!passkeyDeleteConfirm.armedKey) return;
    const armedStillExists = credentials.some(
      (c) => c.id === passkeyDeleteConfirm.armedKey && c.kind === 'passkey',
    );
    if (
      section === 'hosts' ||
      passkeyBusy ||
      anyPasskeyDeleting ||
      loginFactorCount <= 1 ||
      !armedStillExists
    ) {
      passkeyDeleteConfirm.disarm();
    }
  }, [
    passkeyDeleteConfirm.armedKey,
    passkeyDeleteConfirm.disarm,
    section,
    passkeyBusy,
    anyPasskeyDeleting,
    loginFactorCount,
    credentials,
  ]);
  const showHostsSection = section === 'all' || section === 'hosts';
  const showSecuritySection = section === 'all' || section === 'security';
  const localTz =
    typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC';
  const isCrossMidnightDnd = Boolean(dndStart && dndEnd && dndStart > dndEnd);

  const filteredAuditLogs = auditQuery.trim()
    ? auditLogs.filter((log) => {
        const q = auditQuery.trim().toLowerCase();
        const detailStr = log.detail ? JSON.stringify(log.detail).toLowerCase() : '';
        return (
          log.action.toLowerCase().includes(q) ||
          log.actor.toLowerCase().includes(q) ||
          log.targetType.toLowerCase().includes(q) ||
          (log.targetId ?? '').toLowerCase().includes(q) ||
          (log.ip ?? '').toLowerCase().includes(q) ||
          detailStr.includes(q)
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
            disabled={refreshingHosts || securityLoading}
            onClick={() => void handleStandaloneRefresh()}
          >
            <RefreshIcon size={14} className={refreshingHosts || securityLoading ? 'v3-spin-icon' : ''} />{' '}
            {refreshingHosts || securityLoading ? '刷新中…' : '刷新'}
          </Button>
        </div>
      )}

      {error && (
        <div ref={errorBannerRef}>
          <Banner tone="error" onDismiss={() => setError(null)}>
            {error}
          </Banner>
        </div>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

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
                disabled={refreshingHosts}
                onClick={() => void handleRefreshHostsClick()}
              >
                <RefreshIcon size={12} className={refreshingHosts ? 'v3-spin-icon' : ''} />{' '}
                {refreshingHosts ? '刷新中…' : '刷新'}
              </Button>
              {hosts.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant={pairingOpen ? 'default' : 'primary'}
                  onClick={() => setPairingOpen((v) => !v)}
                >
                  <PlusIcon size={12} />{' '}
                  {pairingOpen
                    ? '收起配对'
                    : pairingActive
                      ? '配对新主机（有活跃码）'
                      : '配对新主机'}
                </Button>
              )}
            </div>
          }
        >
          <div className="cc-host-list">
            {hosts.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12.5 }}>尚未配对任何宿主机，请在下方生成一次性配对码。</div>
            ) : (
              hosts.map((h) => {
                const needsUpgrade = !h.revokedAt && isHostVersionBelow(h.version, LATEST_HOST_VERSION);
                const installedClis = (h.clis ?? []).filter((c) => c.installed);
                const upgradeCopyKey = `upgrade:${h.id}`;
                const resumeCopyKey = `resume:${h.id}`;
                const handleCopyUpgrade = async () => {
                  const cmd = buildHostUpgradeCommand(h, window.location.origin);
                  const ok = await copyTextToClipboard(cmd);
                  if (ok) {
                    markCopied(upgradeCopyKey, '已复制一键升级命令到剪贴板');
                  } else {
                    setError('复制失败，请检查浏览器剪贴板权限或手动复制升级命令');
                  }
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
                      {!h.revokedAt && !h.online && !h.stoppedAt && h.lastSeenAt && (
                        <span style={{ fontSize: 11, color: 'var(--dim)' }} title={new Date(h.lastSeenAt).toLocaleString()}>
                          离线 · 上次活跃 {formatRelativeSeen(h.lastSeenAt, seenNowMs)}
                        </span>
                      )}
                      {h.revokedAt && <Badge tone="red">已吊销</Badge>}
                    </div>
                  </div>
                  {installedClis.length > 0 && (
                    <div className="cc-host-card-clis">
                      {installedClis.map((c) => (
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
                        {copiedKey === upgradeCopyKey ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                        {copiedKey === upgradeCopyKey ? '已复制' : '复制一键升级命令'}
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
                          {copiedKey === upgradeCopyKey ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                          {copiedKey === upgradeCopyKey ? '已复制' : '复制升级命令'}
                        </Button>
                      )}
                      {h.online && (h.metrics?.activeSessions ?? 0) > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={Boolean(
                            busyHostActionKeys[`release:${h.id}`] ||
                              busyHostActionKeys[`stop:${h.id}`] ||
                              busyHostActionKeys[`revoke:${h.id}`],
                          )}
                          title="释放该宿主机上全部空闲会话的写入锁（运行中的会话不受影响）"
                          onClick={() => void handleReleaseIdleSessions(h)}
                        >
                          <UnlockIcon size={12} />{' '}
                          {busyHostActionKeys[`release:${h.id}`] ? '释放中…' : `释放空闲锁 (${h.metrics?.activeSessions})`}
                        </Button>
                      )}
                      {h.online && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={Boolean(busyHostActionKeys[`stop:${h.id}`] || busyHostActionKeys[`revoke:${h.id}`])}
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
                            const resumeCmd = buildHostResumeCommand(h);
                            const ok = await copyTextToClipboard(resumeCmd);
                            if (ok) {
                              markCopied(
                                resumeCopyKey,
                                '已复制宿主机恢复启动命令（在宿主机终端执行即可重新连接）',
                              );
                            } else {
                              setError(`复制失败，请在宿主机终端执行：${resumeCmd}`);
                            }
                          }}
                        >
                          {copiedKey === resumeCopyKey ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                          {copiedKey === resumeCopyKey ? '已复制' : '复制恢复命令'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        style={{ marginLeft: 'auto' }}
                        disabled={Boolean(busyHostActionKeys[`revoke:${h.id}`] || busyHostActionKeys[`stop:${h.id}`])}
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

          {(pairingOpen || hosts.length === 0) && (
            <div className="cc-host-pair-section" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--hair)' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)', marginBottom: 8 }}>
                配对新宿主机
              </div>
              <form
                noValidate
                onKeyDown={guardImeFormEnter}
                onSubmit={handleGeneratePairingCode}
                className="cc-inline-form-row"
                style={{ marginBottom: pairingCode ? 12 : 0 }}
              >
                <input
                  className="cc-input"
                  aria-label="主机别名"
                  value={labelHint}
                  onChange={(e) => setLabelHint(e.target.value)}
                  placeholder="主机别名（如 Win11-PC / Mac-Dev）"
                />
                <Button type="submit" variant="primary" loading={pairingBusy} loadingLabel="生成中…" disabled={pairingBusy}>
                  生成配对码
                </Button>
              </form>

              {pairingCode && (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 8 }}>
                  {pairingUsed ? (
                    <Banner tone="green">配对码已使用，设备已登记。配对另一台设备请生成新配对码。</Banner>
                  ) : pairingExpired ? (
                    <Banner tone="error">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <span>配对码已过期，请重新生成新配对码。</span>
                        <Button type="button" size="sm" variant="primary" disabled={pairingBusy} onClick={() => void handleGeneratePairingCode()}>
                          重新生成
                        </Button>
                      </div>
                    </Banner>
                  ) : (
                    <>
                      {pairingStatusError ? (
                        <Banner tone="error">暂时无法确认配对码状态，正在重试查询。</Banner>
                      ) : pairingStatus === 'pairing_retryable' && (
                        <Banner tone="amber">上次配对失败，配对码仍可用。请在宿主机重试下方命令。</Banner>
                      )}
                      <Banner tone={pairingRemainingSec < 60 ? 'error' : 'amber'}>
                        一次性配对码：<strong className="mono">{pairingCode.code}</strong>（剩余{' '}
                        <strong className="mono">
                          {String(Math.floor(pairingRemainingSec / 60)).padStart(2, '0')}:
                          {String(pairingRemainingSec % 60).padStart(2, '0')}
                        </strong>
                        {pairingRemainingSec < 60 ? ' · 即将过期' : ''} · 配对成功后自动刷新设备列表）
                      </Banner>
                      <div className="cc-code-block">{pairingCode.cliCommand}</div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Button
                          type="button"
                          size="sm"
                          disabled={pairingStatusError}
                          onClick={async () => {
                            const ok = await copyTextToClipboard(pairingCode.cliCommand);
                            if (ok) {
                              markCopied('pairing-cmd', '已复制配对命令到剪贴板');
                            } else {
                              setError('复制失败，请长按上方命令手动选择');
                            }
                          }}
                        >
                          {copiedKey === 'pairing-cmd' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}{' '}
                          {copiedKey === 'pairing-cmd' ? '已复制' : '复制配对命令'}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={pairingStatusError}
                          onClick={async () => {
                            const ok = await copyTextToClipboard(pairingCode.code);
                            if (ok) {
                              markCopied('pairing-code', '已复制短配对码');
                            } else {
                              setError('复制短配对码失败，请手动输入上方配对码');
                            }
                          }}
                        >
                          {copiedKey === 'pairing-code' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}{' '}
                          {copiedKey === 'pairing-code' ? '已复制短码' : '仅复制短码'}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </Card>

        <Card
          title="默认本地权限、Clone 目录与通知免打扰"
          subtitle="新建与接管会话默认权限档位、GitHub 托管克隆默认根目录与静默时段"
          action={isPrefsDirty ? <Badge tone="amber">有未保存更改</Badge> : undefined}
        >
          <form
            noValidate
            onKeyDown={guardImeFormEnter}
            onSubmit={handleSavePreferences}
            style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 12 }}
          >
            <div className="cc-field">
              <span className="cc-label">默认本地权限（所有 Harness 新建与接管默认档位）</span>
              <StudioSelect
                ariaLabel="默认本地权限"
                value={defaultPerm}
                onChange={(val) => setDefaultPerm(val as PermissionLevel)}
                options={LOCAL_PERMISSION_MENU_ORDER.map((lvl) => ({
                  value: lvl,
                  label: getLocalPermissionMeta(lvl).settingOptionLabel,
                }))}
              />
              <FieldHint tone={defaultPerm === 'full_auto' ? 'warn' : undefined}>
                {getLocalPermissionMeta(defaultPerm).description}
              </FieldHint>
            </div>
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--hair)', background: 'var(--well)' }}>
              <div style={{ minWidth: 0, flex: '1 1 180px' }}>
                <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink)' }}>
                  浏览器实时通知（Web Push）
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 2 }}>
                  {pushState === 'granted'
                    ? '已开启通知权限，可接收任务审批与完成提醒'
                    : pushState === 'denied'
                      ? '浏览器已拦截通知，请在地址栏站点权限中手动改为「允许」'
                      : pushState === 'unsupported'
                        ? '当前浏览器环境不支持 Web Push（iOS 请先添加到主屏幕）'
                        : '开启后可在后台及时收到高危审批与完工推送'}
                </div>
              </div>
              {pushState !== 'unsupported' && (
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <Button
                    type="button"
                    size="sm"
                    variant={pushState === 'granted' ? 'ghost' : 'default'}
                    disabled={pushBusy || pushState === 'denied'}
                    onClick={() => void handleSubscribePush()}
                  >
                    {pushBusy ? '同步中…' : pushState === 'granted' ? '重新同步订阅' : '开启推送通知'}
                  </Button>
                </div>
              )}
            </div>
            <label
              htmlFor="dnd-toggle"
              className="cc-settings-toggle-row"
            >
              <input
                id="dnd-toggle"
                type="checkbox"
                checked={dndEnabled}
                onChange={(e) => setDndEnabled(e.target.checked)}
              />
              <span style={{ color: 'var(--ink)', fontSize: 13 }}>
                启用夜间免打扰（DND，仅普通通知静默，审批请求保持可见）
              </span>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(130px, 100%), 1fr))', gap: 10 }}>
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
            {dndEnabled && (
              dndStart === dndEnd ? (
                <FieldHint tone="warn">
                  开始与结束时间相同（{dndStart}），免打扰区间长度为 0；请错开起止时间。
                </FieldHint>
              ) : (
                <div style={{ fontSize: 11.5, color: 'var(--dim)' }} className="mono">
                  静默区间：{dndStart} – {isCrossMidnightDnd ? `次日 ${dndEnd}` : dndEnd}（本机时区 {localTz} · 服务端按部署时区评估）
                </div>
              )
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Button type="submit" variant="primary" disabled={prefsSaving || !isPrefsDirty}>
                {prefsSaving ? '保存中…' : '保存偏好设置'}
              </Button>
              {isPrefsDirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={prefsSaving}
                  onClick={() => {
                    setDefaultPerm(resolvedUserDefaultPerm);
                    setWinClone(user.preferences.defaultCloneRootWindows);
                    setMacClone(user.preferences.defaultCloneRootMac);
                    setDndEnabled(user.preferences.dndEnabled);
                    setDndStart(user.preferences.dndStart);
                    setDndEnd(user.preferences.dndEnd);
                    setError(null);
                  }}
                >
                  还原修改
                </Button>
              )}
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
          <form
            noValidate
            onKeyDown={guardImeFormEnter}
            onSubmit={handleAddPasskey}
            className="cc-inline-form-row"
            style={{ marginBottom: 12 }}
          >
            <input
              className="cc-input"
              aria-label="新设备名称"
              value={passkeyLabel}
              onChange={(e) => setPasskeyLabel(e.target.value)}
              placeholder="新设备名称（如 iPhone Face ID）"
            />
            <Button type="submit" variant="primary" loading={passkeyBusy} loadingLabel="绑定中…" disabled={passkeyBusy}>
              <KeyIcon size={14} /> 添加 Passkey
            </Button>
          </form>

          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 8 }}>
            {securityLoading && credentials.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>正在加载认证凭证…</div>
            ) : securityError && !securityLoadedOnce && credentials.length === 0 ? (
              <StatePanel
                compact
                variant="error"
                title="加载认证凭证失败"
                description={securityError}
                actionLabel="重试加载"
                onAction={() => void loadSecurityData()}
              />
            ) : credentials.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>暂无已绑定的认证凭证。</div>
            ) : null}
            {credentials.map((cr) => {
              const isLastLoginFactor = loginFactorCount <= 1;
              const isDeleting = Boolean(deletingPasskeyIds[cr.id]);
              return (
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
                  <DisabledHint
                    disabled={isLastLoginFactor}
                    reason="至少保留一种登录凭证（Passkey 或 TOTP）"
                  >
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={isDeleting || isLastLoginFactor || passkeyBusy}
                      title={isLastLoginFactor ? undefined : '移除此设备 Passkey'}
                      onClick={() => passkeyDeleteConfirm.trigger(cr.id, () => handleDeletePasskey(cr.id))}
                    >
                      {isDeleting
                        ? '移除中…'
                        : passkeyDeleteConfirm.armedKey === cr.id
                          ? '确认移除？'
                          : '移除'}
                    </Button>
                  </DisabledHint>
                )}
              </div>
              );
            })}
            {credentials.some((c) => c.kind === 'passkey') && loginFactorCount <= 1 && (
              <FieldHint>
                至少需保留一种登录凭证（Passkey 或 TOTP），绑定新凭证后才可移除当前 Passkey。
              </FieldHint>
            )}
          </div>
        </Card>

        <Card
          title="不可篡改安全审计日志（只读）"
          subtitle="记录认证、主机配对、令牌吊销与远程会话操作"
          action={
            <Button
              type="button"
              size="sm"
              disabled={securityLoading}
              onClick={() => void loadSecurityData()}
            >
              <RefreshIcon size={12} className={securityLoading ? 'v3-spin-icon' : ''} />{' '}
              {securityLoading ? '刷新中…' : '刷新'}
            </Button>
          }
        >
          {auditLogs.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 4, marginBottom: 10 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  ref={auditSearchInputRef}
                  className="cc-input"
                  style={{ flex: 1, minWidth: 0 }}
                  aria-label="筛选审计日志"
                  placeholder="筛选操作、目标、详情或 IP…"
                  value={auditQuery}
                  data-escape-trap={auditSearchFocused && Boolean(auditQuery) ? 'true' : undefined}
                  onFocus={() => setAuditSearchFocused(true)}
                  onBlur={() => setAuditSearchFocused(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Escape' && auditQuery) {
                      e.preventDefault();
                      e.stopPropagation();
                      setAuditQuery('');
                      setAuditVisibleCount(8);
                    }
                  }}
                  onChange={(e) => {
                    setAuditQuery(e.target.value);
                    setAuditVisibleCount(8);
                  }}
                />
                {auditQuery && (
                  <button
                    type="button"
                    className="cc-mini-btn cc-audit-clear-btn"
                    aria-label="清空审计日志筛选"
                    onClick={() => {
                      setAuditQuery('');
                      setAuditVisibleCount(8);
                      auditSearchInputRef.current?.focus();
                    }}
                  >
                    <CloseIcon size={11} />
                  </button>
                )}
                {auditQuery.trim() && (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}>
                    {filteredAuditLogs.length} / {auditLogs.length} 条
                  </span>
                )}
              </div>
              {auditQuery.trim() && auditHasMore && (
                <FieldHint>
                  当前仅在已加载的最近 {auditLogs.length} 条记录中检索；可点击底部「加载更早记录」扩大搜索范围。
                </FieldHint>
              )}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 6 }}>
            {securityLoading && auditLogs.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>正在加载审计记录…</div>
            ) : securityError && !securityLoadedOnce && auditLogs.length === 0 ? (
              <StatePanel
                compact
                variant="error"
                title="加载审计日志失败"
                description={securityError}
                actionLabel="重试加载"
                onAction={() => void loadSecurityData()}
              />
            ) : auditLogs.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>暂无审计记录。</div>
            ) : filteredAuditLogs.length === 0 ? (
              <StatePanel
                compact
                variant="filtered-empty"
                title="未找到匹配的审计记录"
                description={`当前筛选「${auditQuery.trim()}」未命中已加载的 ${auditLogs.length} 条记录。`}
                actionLabel="清空筛选"
                onAction={() => {
                  setAuditQuery('');
                  setAuditVisibleCount(8);
                  auditSearchInputRef.current?.focus();
                }}
              />
            ) : (
              <>
                {filteredAuditLogs.slice(0, auditVisibleCount).map((log) => {
                  const hasDetail = Boolean(log.detail && Object.keys(log.detail).length > 0);
                  const isDetailOpen = Boolean(expandedAuditIds[log.id]);
                  return (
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
                        <span style={{ color: 'var(--dim)', fontSize: 11 }}>
                          {new Date(log.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, color: 'var(--dim)', fontSize: 11.5, marginTop: 2 }}>
                        <span>
                          actor={log.actor} · target={log.targetType}
                          {log.targetId ? (
                            <span title={log.targetId}>/{log.targetId.slice(0, 12)}</span>
                          ) : (
                            ''
                          )}{' '}
                          · ip={log.ip || '—'}
                        </span>
                        {hasDetail && (
                          <button
                            type="button"
                            className="cc-mini-btn cc-audit-action-btn"
                            aria-expanded={isDetailOpen}
                            onClick={() =>
                              setExpandedAuditIds((prev) => ({ ...prev, [log.id]: !prev[log.id] }))
                            }
                          >
                            {isDetailOpen ? '收起详情' : '详情'}
                          </button>
                        )}
                      </div>
                      {hasDetail && isDetailOpen && (
                        <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 4 }}>
                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="cc-mini-btn cc-audit-action-btn"
                              onClick={async () => {
                                const json = JSON.stringify(log.detail, null, 2);
                                const ok = await copyTextToClipboard(json);
                                if (ok) {
                                  markCopied(`audit:${log.id}`, '已复制审计详情 JSON');
                                } else {
                                  setError('复制审计详情失败，请手动选中复制');
                                }
                              }}
                            >
                              {copiedKey === `audit:${log.id}` ? '已复制 JSON' : '复制 JSON'}
                            </button>
                          </div>
                          <pre
                            className="cc-code-block mono"
                            style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}
                          >
                            {JSON.stringify(log.detail, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                })}
                <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                  {filteredAuditLogs.length > auditVisibleCount && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setAuditVisibleCount((c) => c + 12)}
                    >
                      显示更多（剩余 {filteredAuditLogs.length - auditVisibleCount} 条）
                    </Button>
                  )}
                  {auditHasMore && filteredAuditLogs.length <= auditVisibleCount && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={auditLoadingMore}
                      onClick={() => void loadMoreAuditLogs()}
                    >
                      {auditLoadingMore ? '加载中…' : '加载更早记录'}
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </Card>

        {onLogout && (
          <Card
            className="cc-settings-span-full"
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
                disabled={logoutBusy}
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
          busy={logoutBusy}
          onCancel={() => {
            if (!logoutBusy) setLogoutConfirmOpen(false);
          }}
          onConfirm={async () => {
            if (logoutBusyRef.current) return;
            logoutBusyRef.current = true;
            setLogoutBusy(true);
            setError(null);
            try {
              await onLogout();
              if (mountedRef.current) setLogoutConfirmOpen(false);
            } catch (err) {
              if (mountedRef.current) {
                setLogoutConfirmOpen(false);
                setError(formatUiError(err, '退出登录失败，请稍后重试'));
              }
            } finally {
              logoutBusyRef.current = false;
              if (mountedRef.current) setLogoutBusy(false);
            }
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
        busy={Boolean(stopTarget && busyHostActionKeys[`stop:${stopTarget.id}`])}
        onCancel={() => {
          if (!(stopTarget && busyHostActionKeys[`stop:${stopTarget.id}`])) setStopTarget(null);
        }}
        onConfirm={async () => {
          const target = stopTarget;
          if (!target) return;
          try {
            await handleStopHost(target);
          } finally {
            if (mountedRef.current) setStopTarget(null);
          }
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
        busy={Boolean(revokeTarget && busyHostActionKeys[`revoke:${revokeTarget.id}`])}
        onCancel={() => {
          if (!(revokeTarget && busyHostActionKeys[`revoke:${revokeTarget.id}`])) setRevokeTarget(null);
        }}
        onConfirm={async () => {
          const target = revokeTarget;
          if (!target) return;
          try {
            await handleRevokeHost(target);
          } finally {
            if (mountedRef.current) setRevokeTarget(null);
          }
        }}
      />
      </>
      )}
    </div>
  );
}
