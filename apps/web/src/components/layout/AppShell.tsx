import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type QuotaStateItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import { formatQuotaRemainingWithUsed, selectHostQuotaOverviewRows } from '../../lib/quotaDisplay';
import {
  THEME_PRESETS,
  getThemePresetDefinition,
  isDharmaLightTheme,
  type ThemePreset,
} from '../../lib/theme';
import {
  attachBackdropTouchLock,
  isCoarsePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { ConfirmModal, hasActiveConfirmArm } from '../ui/ConfirmArm';
import type { ModelTpsSnapshot } from '../../lib/modelTps';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { ThreadSidebar } from '../../features/workbench/ThreadSidebar';
import type {
  UnifiedSessionItem,
  WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import {
  ActivityIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CloseIcon,
  CommandIcon,
  ContrastIcon,
  FolderIcon,
  KanbanIcon,
  MenuIcon,
  MoonIcon,
  NewChatIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ShieldAlertIcon,
  SidebarIcon,
  SunIcon,
  WorkflowIcon,
  ZapIcon,
} from '../ui/icons';
import { DesktopTooltipLayer } from '../ui/IconFirst';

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
  themePreset?: ThemePreset;
  wsSnapshot: WsPhaseSnapshot;
  hosts: HostItem[];
  projects: ProjectItem[];
  unifiedSessions: UnifiedSessionItem[];
  quotas?: QuotaStateItem[];
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  sessionTpsByTaskId?: Record<string, ModelTpsSnapshot>;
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
  onRestartThread?: (item: UnifiedSessionItem) => void | Promise<void>;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenAddProject?: (hostId?: string | null) => void;
  onOpenNewTask: (projectId?: string | null) => void;
  onOpenSettings: (tab?: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => void;
  onOpenJumpPalette: () => void;
  onOpenShortcutsHelp?: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows' | 'subscriptions' | 'usage') => void;
  onProbeWs?: () => void;
  onProbeOrReconnect: () => void;
  onJumpToPendingApproval?: () => void;
  onToggleTheme: () => void;
  onToggleThemePreset?: () => void;
  onSelectThemePreset?: (preset: ThemePreset) => void;
  onLogout: () => void;
  children: ReactNode;
}

export function AppShell({
  user,
  theme,
  themePreset = 'song_zen',
  wsSnapshot,
  hosts,
  projects,
  unifiedSessions,
  quotas = [],
  worktreeProgressByTask = {},
  sessionTpsByTaskId,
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
  onOpenAddProject,
  onOpenNewTask,
  onOpenSettings,
  onOpenJumpPalette,
  onOpenShortcutsHelp,
  onOpenSecondaryView,
  onProbeWs,
  onProbeOrReconnect,
  onJumpToPendingApproval,
  onToggleTheme,
  onToggleThemePreset,
  onSelectThemePreset,
  onLogout,
  children,
}: AppShellProps) {
  const checkMobileDrawerMode = () =>
    typeof window !== 'undefined' &&
    (window.innerWidth <= 860 || (window.innerHeight <= 560 && isCoarsePointerDevice()));
  const [isMobileViewport, setIsMobileViewport] = useState(checkMobileDrawerMode);
  const [internalCollapsed, setInternalCollapsed] = useState(checkMobileDrawerMode);
  const sidebarCollapsed = controlledCollapsed ?? internalCollapsed;
  const toggleSidebar = () => {
    if (onToggleSidebarCollapsed) onToggleSidebarCollapsed();
    else setInternalCollapsed((v) => !v);
  };
  const closeMobileSidebarIfOpen = () => {
    if ((isMobileViewport || checkMobileDrawerMode()) && !sidebarCollapsed) {
      toggleSidebar();
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setIsMobileViewport(checkMobileDrawerMode());
    update();
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 860px)') : null;
    mq?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    return () => {
      mq?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSavedSidebarWidth);
  const [hostFilterId, setHostFilterId] = useState<string | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hostMenuRef = useRef<HTMLDivElement | null>(null);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const mobileScrimRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const railBarRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasMobileDrawerOpenRef = useRef(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Global Cmd/Ctrl+B toggles left thread sidebar (works even while focused in Composer textarea, matching T3 Code / Codex Desktop)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        if (document.querySelector('[role="dialog"]')) return;
        const active = document.activeElement instanceof Element ? document.activeElement : null;
        if (active?.closest('.xterm, [contenteditable="true"], [contenteditable=""]')) return;
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [controlledCollapsed, onToggleSidebarCollapsed]);

  // Passive capture-phase scroll tracker for auto-hiding optical scrollbars (zero React re-renders)
  useEffect(() => {
    const timers = new WeakMap<HTMLElement, number>();
    const onScroll = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      target.classList.add('is-scrolling');
      const prev = timers.get(target);
      if (prev !== undefined) window.clearTimeout(prev);
      const next = window.setTimeout(() => {
        target.classList.remove('is-scrolling');
        timers.delete(target);
      }, 900);
      timers.set(target, next);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, []);

  // Close header/footer popovers on outside click / Escape
  useEffect(() => {
    if (!hostMenuOpen && !themeMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (hostMenuOpen && hostMenuRef.current && !hostMenuRef.current.contains(e.target as Node)) {
        setHostMenuOpen(false);
      }
      if (themeMenuOpen && themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setHostMenuOpen(false);
        setThemeMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [hostMenuOpen, themeMenuOpen]);

  const mobileDrawerOpen = isMobileViewport && !sidebarCollapsed;

  useBackDismiss(mobileDrawerOpen, toggleSidebar, 'mobile-sidebar-drawer');
  useBackDismiss(hostMenuOpen, () => setHostMenuOpen(false), 'host-status-popover');
  useBackDismiss(themeMenuOpen, () => setThemeMenuOpen(false), 'theme-preset-popover');

  useEffect(() => {
    setHostMenuOpen(false);
    setThemeMenuOpen(false);
  }, [sidebarCollapsed]);

  // Lock background timeline touch scrolling, inert main content, & handle Escape while mobile drawer is open
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const mainEl = mainRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (!mobileDrawerOpen) {
      if (mainEl && 'inert' in mainEl) mainEl.inert = false;
      if (wasMobileDrawerOpenRef.current) {
        wasMobileDrawerOpenRef.current = false;
        window.requestAnimationFrame(() => expandBtnRef.current?.focus());
      }
      return;
    }
    wasMobileDrawerOpenRef.current = true;
    document.body.classList.add('v3-mobile-overlay-open');
    if (mainEl && 'inert' in mainEl) mainEl.inert = true;

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (
        e.key === 'Escape' &&
        !hostMenuOpen &&
        !themeMenuOpen &&
        !hasActiveConfirmArm() &&
        !document.documentElement.hasAttribute('data-overlay-open') &&
        !document.querySelector(
          '.v3-mobile-sheet-backdrop, .v3-modal-backdrop, .v3-approval-sheet-backdrop, .v3-model-sheet-backdrop, .v3-text-modal-backdrop, .v3-snooze-menu, .v3-thread-ctx-menu, .v3-terminal-shell.is-fullscreen',
        )
      ) {
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);

    const detachScrim = mobileScrimRef.current
      ? attachBackdropTouchLock(mobileScrimRef.current)
      : undefined;
    return () => {
      document.body.classList.remove('v3-mobile-overlay-open');
      if (mainEl && 'inert' in mainEl) mainEl.inert = false;
      window.removeEventListener('keydown', onKey);
      detachScrim?.();
    };
  }, [mobileDrawerOpen, hostMenuOpen, themeMenuOpen]);

  const mobileSwipeRef = useRef<{ x: number; y: number; active: boolean } | null>(null);

  // Mobile gesture: right-swipe from main content (avoiding iOS 0–20px left back-edge) opens drawer
  useEffect(() => {
    const mainEl = mainRef.current;
    if (!mainEl || !isMobileViewport || !sidebarCollapsed) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t || t.clientX <= 20 || t.clientX > 140) {
        mobileSwipeRef.current = null;
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('pre, code, table, .cc-file-code, .v3-diff-body, input, textarea, [data-no-drawer-swipe]')) {
        mobileSwipeRef.current = null;
        return;
      }
      mobileSwipeRef.current = { x: t.clientX, y: t.clientY, active: true };
    };

    const onTouchMove = (e: TouchEvent) => {
      const s = mobileSwipeRef.current;
      if (!s || !s.active || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - s.x;
      const dy = Math.abs(t.clientY - s.y);
      if (dy > 28 && dy > Math.abs(dx)) {
        s.active = false;
        return;
      }
      if (dx >= 56 && dy < 28) {
        s.active = false;
        toggleSidebar();
      }
    };

    const onTouchEnd = () => {
      mobileSwipeRef.current = null;
    };

    mainEl.addEventListener('touchstart', onTouchStart, { passive: true });
    mainEl.addEventListener('touchmove', onTouchMove, { passive: true });
    mainEl.addEventListener('touchend', onTouchEnd, { passive: true });
    mainEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      mainEl.removeEventListener('touchstart', onTouchStart);
      mainEl.removeEventListener('touchmove', onTouchMove);
      mainEl.removeEventListener('touchend', onTouchEnd);
      mainEl.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [isMobileViewport, sidebarCollapsed]);

  // Measure actual collapsed rail bar width on mobile so session header NEVER overlaps floating trigger
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (!sidebarCollapsed || !isMobileViewport || !railBarRef.current) {
      shell.style.removeProperty('--rail-bar-w');
      return;
    }
    const bar = railBarRef.current;
    const sync = () => {
      const w = Math.ceil(bar.getBoundingClientRect().width);
      if (w > 0) shell.style.setProperty('--rail-bar-w', `${w}px`);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [sidebarCollapsed, pendingApprovalCount, isMobileViewport]);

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

  const isDegraded = Boolean(wsSnapshot.degraded);

  const hostStatusLabel = isDegraded
    ? '连接中断 · 点击重连'
    : currentHost?.online
      ? wsSnapshot.rttMs !== null
        ? `在线 · ${wsSnapshot.rttMs}ms`
        : '在线'
      : currentHost?.stoppedAt
        ? '已手动停止'
        : '宿主机离线';

  const topQuotas = selectHostQuotaOverviewRows(quotas, currentHost?.id, nowMs).slice(0, 4);
  const warningQuotas = topQuotas.filter((q) => q.warning || q.exhausted);

  const shortHostName = (() => {
    if (!currentHost?.name) return '未配对';
    const raw = currentHost.name.trim();
    const cleaned = raw.replace(/^DESKTOP-/i, '').replace(/^LAPTOP-/i, '');
    return cleaned.length > 8 ? `${cleaned.slice(0, 7)}…` : cleaned || raw;
  })();

  const userInitial = (user.displayName || user.username || 'U').slice(0, 1).toUpperCase();
  const themePresetDef = getThemePresetDefinition(themePreset);

  const sidebarHeaderSlot = (
    <div className="v4-rail-header v5-rail-header-compact">
      <div className="v4-brand-row">
        <button
          type="button"
          className="v4-brand-btn"
          onClick={() => {
            onSelectSession({ kind: 'new', projectId: null });
            closeMobileSidebarIfOpen();
          }}
          data-tip="CC-AGENT 主工作台"
          aria-label="CC-AGENT 主工作台"
        >
          <span className="v4-brand-mark" data-brand-emblem="ru-kiln-lotus-seal">
            <img
              src="/icons/icon-192.v2.png"
              alt=""
              width={28}
              height={28}
              className="v4-brand-mark-img"
              draggable={false}
            />
          </span>
          <span className="v4-brand-title-wrap">
            <span className="v4-brand-title">CC-AGENT</span>
            {isDharmaLightTheme(theme, themePreset) && (
              <span className="dharma-brand-subtitle">
                {themePreset === 'song_zen' ? '宋韵禅院 · 素笺' : '敦煌金泥 · 写经'}
              </span>
            )}
          </span>
        </button>
        <div className="v4-brand-actions">
          <div ref={hostMenuRef} className="v3-header-popover-wrap v5-host-inline-wrap">
            <button
              type="button"
              className={`v5-host-chip ${isDegraded ? 'offline' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={hostMenuOpen}
              onClick={() => {
                if (isDegraded) {
                  onProbeOrReconnect();
                } else {
                  setHostMenuOpen((v) => !v);
                }
              }}
              data-tip={
                isDegraded
                  ? '连接中断 · 点击立即重连'
                  : `${currentHost?.name ?? '未配对主机'} · ${hostStatusLabel}`
              }
              aria-label={`宿主机状态：${currentHost?.name ?? '未配对主机'} ${hostStatusLabel}`}
            >
              <span
                className={`cc-dot ${
                  isDegraded ? 'red' : currentHost?.online ? 'online' : 'offline'
                }`}
              />
              {isMobileViewport && <ServerIcon size={11} className="v5-host-chip-ic" />}
              <span className="v5-host-chip-name">{shortHostName}</span>
              {!isMobileViewport && currentHost?.online && wsSnapshot.rttMs !== null && !isDegraded && (
                <span className="v5-host-chip-rtt mono">{wsSnapshot.rttMs}ms</span>
              )}
              <ChevronDownIcon size={10} />
            </button>

            {hostMenuOpen && (
              <div className="v3-header-popover v4-rail-popover" role="dialog" aria-label="宿主机状态与切换">
                <div className="v3-header-popover-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ServerIcon size={12} /> 宿主机 ({activeHosts.filter((h) => h.online).length}/{activeHosts.length})
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="探活"
                      data-tip="探活重连"
                      onClick={() => {
                        if (onProbeWs) onProbeWs();
                        else onProbeOrReconnect();
                      }}
                    >
                      <RefreshIcon size={11} />
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="管理宿主机"
                      data-tip="宿主机设置"
                      onClick={() => {
                        setHostMenuOpen(false);
                        closeMobileSidebarIfOpen();
                        onOpenSettings('hosts');
                      }}
                    >
                      <SettingsIcon size={11} />
                    </button>
                  </div>
                </div>
                <div className="v3-header-popover-list">
                  {activeHosts.length === 0 ? (
                    <div style={{ padding: 10, fontSize: 12, color: 'var(--quiet)' }}>
                      暂无已配对宿主机，点击右上角设置生成配对码。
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
                            setHostFilterId((prev) => (prev ? h.id : prev));
                            setHostMenuOpen(false);
                          }}
                        >
                          <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} style={{ flexShrink: 0 }} />
                          <div className="v5-host-row-body">
                            <div className="v5-host-row-top">
                              <strong className="v5-host-row-name">{h.name}</strong>
                              <span className="mono v5-host-row-meta">
                                {h.os}/{h.arch} · v{h.version}
                              </span>
                            </div>
                            <div className="mono v5-host-row-sub">
                              {memPct !== null ? `RAM ${memPct}% · ` : ''}
                              {!h.online && h.stoppedAt
                                ? '已手动停止'
                                : installedClis.length > 0
                                  ? installedClis.join(' / ')
                                  : h.online
                                    ? '在线'
                                    : '离线'}
                            </div>
                          </div>
                          {isCur && <CheckIcon size={12} style={{ color: 'var(--ink)', flexShrink: 0 }} />}
                        </button>
                      );
                    })
                  )}
                </div>
                {topQuotas.length > 0 && (
                  <div className="v5-host-popover-quotas">
                    <div className="v5-host-popover-q-head">
                      <span>配额余量</span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            setHostMenuOpen(false);
                            closeMobileSidebarIfOpen();
                            onOpenSecondaryView('subscriptions');
                          }}
                        >
                          额度看板
                        </button>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            setHostMenuOpen(false);
                            closeMobileSidebarIfOpen();
                            onOpenSettings('quotas');
                          }}
                        >
                          详情
                        </button>
                      </div>
                    </div>
                    {topQuotas.map((disp) => {
                      const toneCls = disp.exhausted ? 'danger' : disp.warning ? 'warn' : '';
                      const extraHintParts: string[] = [];
                      if (disp.codexMeta?.customProvider) {
                        extraHintParts.push(
                          `自定义通道 ${disp.codexMeta.customProvider.baseUrlHost || disp.codexMeta.customProvider.id}`,
                        );
                      } else if (disp.codexMeta?.accountEmail) {
                        extraHintParts.push(disp.codexMeta.accountEmail);
                      }
                      if (disp.codexMeta?.resetCredits) {
                        extraHintParts.push(`重置卡 ${disp.codexMeta.resetCredits.availableCount} 张`);
                      }
                      const extraHint = extraHintParts.length > 0 ? ` · ${extraHintParts.join(' · ')}` : '';
                      return (
                        <div
                          key={disp.quota.id}
                          className="v4-quota-row"
                          title={
                            disp.exhausted
                              ? `${disp.displayTargetLabel} ${disp.windowLabel}：已耗尽${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                              : `${disp.displayTargetLabel} ${disp.windowLabel}：${formatQuotaRemainingWithUsed(disp)}${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                          }
                        >
                          <span className="v4-quota-name">{disp.overviewLabel}</span>
                          <span className="v4-quota-track">
                            <span
                              className={`v4-quota-fill ${toneCls}`}
                              style={{ width: `${disp.barFillPct}%` }}
                            />
                          </span>
                          <span className={`v4-quota-pct mono ${toneCls}`}>
                            {disp.shortBadgeText}
                            {disp.resetText ? ` · ${disp.resetText}` : ''}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="v4-rail-icon-btn"
            onClick={toggleSidebar}
            data-tip={isMobileViewport ? '关闭抽屉' : '收起左侧会话轨'}
            data-kbd={isMobileViewport ? undefined : '⌘B'}
            aria-label="收起左侧会话轨"
          >
            {isMobileViewport ? <CloseIcon size={15} /> : <SidebarIcon size={14} />}
          </button>
        </div>
      </div>
    </div>
  );

  const renderThemePickerTrigger = (
    iconSize = 15,
    extraCls = '',
    microLabel?: string,
    activeSurface = true,
  ) =>
    (onSelectThemePreset || onToggleThemePreset) && (
      <div className="v4-rail-theme-picker" ref={activeSurface ? themeMenuRef : undefined}>
        <button
          type="button"
          className={`v4-rail-icon-btn ${extraCls} ${activeSurface && themeMenuOpen ? 'active' : ''}`}
          onClick={() => {
            if (onSelectThemePreset) {
              setThemeMenuOpen((v) => !v);
            } else {
              onToggleThemePreset?.();
            }
          }}
          aria-haspopup={onSelectThemePreset ? 'menu' : undefined}
          aria-expanded={onSelectThemePreset ? activeSurface && themeMenuOpen : undefined}
          data-tip={`视觉风格：${themePresetDef.name}`}
          aria-label="切换视觉主题风格"
        >
          <ContrastIcon size={iconSize} />
          {microLabel && <span className="cc-dock-micro-label">{microLabel}</span>}
        </button>
        {activeSurface && themeMenuOpen && onSelectThemePreset && (
          <div
            className="v4-theme-preset-popover"
            role="menu"
            aria-label="选择视觉主题风格"
            data-testid="theme-preset-popover"
          >
            <div className="v4-theme-preset-popover-head">
              <span>视觉风格</span>
              <div className="v4-theme-mode-seg" role="group" aria-label="明暗模式">
                <button
                  type="button"
                  className={`v4-theme-mode-btn ${theme === 'light' ? 'active' : ''}`}
                  aria-pressed={theme === 'light'}
                  aria-label="切换浅色"
                  onClick={() => {
                    if (theme !== 'light') onToggleTheme();
                  }}
                >
                  <SunIcon size={12} />
                  <span>浅色</span>
                </button>
                <button
                  type="button"
                  className={`v4-theme-mode-btn ${theme === 'dark' ? 'active' : ''}`}
                  aria-pressed={theme === 'dark'}
                  aria-label="切换深色"
                  onClick={() => {
                    if (theme !== 'dark') onToggleTheme();
                  }}
                >
                  <MoonIcon size={12} />
                  <span>深色</span>
                </button>
              </div>
            </div>
            {THEME_PRESETS.map((preset) => {
              const isActive = preset.id === themePreset;
              const swatches = theme === 'light' ? preset.swatches.light : preset.swatches.dark;
              const subLabel = theme === 'light' ? preset.lightLabel : preset.darkLabel;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  className={`v4-theme-preset-option ${isActive ? 'active' : ''}`}
                  onClick={() => {
                    onSelectThemePreset(preset.id);
                    setThemeMenuOpen(false);
                  }}
                >
                  <span
                    className="v4-theme-preset-swatch"
                    style={{
                      background: `linear-gradient(135deg, ${swatches[0]} 0%, ${swatches[1]} 50%, ${swatches[2]} 50%, ${swatches[2]} 100%)`,
                    }}
                    aria-hidden="true"
                  />
                  <span className="v4-theme-preset-meta">
                    <span className="v4-theme-preset-name">{preset.name}</span>
                    <span className="v4-theme-preset-sub">{subLabel}</span>
                  </span>
                  {isActive && <CheckIcon size={12} className="v4-theme-preset-check" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );

  const sidebarFooterSlot = (
    <div className="v4-rail-footer v5-icon-footer">
      {warningQuotas.length > 0 && (
        <button
          type="button"
          className="v5-quota-warn-strip"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSettings('quotas');
          }}
          data-tip="配额预警 · 点击查看详情"
        >
          {warningQuotas.slice(0, 2).map((disp) => (
            <span
              key={disp.quota.id}
              className={`v5-quota-warn-pill mono ${disp.exhausted ? 'danger' : 'warn'}`}
            >
              {disp.overviewLabel} {disp.shortBadgeText}
            </span>
          ))}
        </button>
      )}

      {isMobileViewport ? (
        /* Mobile 5-Item Labeled Dock: Kanban · Workflow · Automations · Theme · Settings (exact 5 children) */
        <div className="v5-mobile-icon-dock" role="toolbar" aria-label="快捷导航">
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('board');
            }}
            aria-label="任务看板"
          >
            <KanbanIcon size={17} />
            <span className="cc-dock-micro-label">看板</span>
          </button>
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('workflows');
            }}
            aria-label="多步骤工作流"
          >
            <WorkflowIcon size={17} />
            <span className="cc-dock-micro-label">工作流</span>
          </button>
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('automations');
            }}
            aria-label="定时自动化与用量"
          >
            <ClockIcon size={17} />
            <span className="cc-dock-micro-label">自动化</span>
          </button>
          {renderThemePickerTrigger(17, 'v5-dock-icon-btn', '风格')}
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSettings('hosts');
            }}
            aria-label="设置"
          >
            <SettingsIcon size={17} />
            <span className="cc-dock-micro-label">设置</span>
          </button>
        </div>
      ) : (
        /* Desktop 2-Tier Rail Footer: Subscription Quota Strip + Secondary Workspaces Row + System Controls Row */
        <div className="v5-desktop-rail-footer cc-layered-rail-footer" role="toolbar" aria-label="工作台工具栏">
          <button
            type="button"
            className={`cc-rail-sub-board-btn ${warningQuotas.length > 0 ? 'is-warn' : ''}`}
            onClick={() => onOpenSecondaryView('subscriptions')}
            data-tip="打开 5h / 周订阅额度与 TPS 吞吐看板"
            aria-label="订阅额度看板"
          >
            <span className="cc-rail-sub-board-left">
              <ZapIcon size={12} />
              <span>订阅额度看板</span>
            </span>
            <span className="cc-rail-sub-board-pill mono">
              {topQuotas[0] && topQuotas[0].effectiveRemainingPct !== null
                ? `${topQuotas[0].overviewLabel} 余 ${topQuotas[0].effectiveRemainingPct}%`
                : '5h · 周 · TPS'}
            </span>
          </button>
          <div className="cc-rail-views-grid">
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('board')}
              data-tip="任务看板"
              aria-label="任务看板"
            >
              <KanbanIcon size={13} />
              <span>看板</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('workflows')}
              data-tip="工作流"
              aria-label="工作流"
            >
              <WorkflowIcon size={13} />
              <span>工作流</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('automations')}
              data-tip="定时自动化"
              aria-label="自动化与用量"
            >
              <ClockIcon size={13} />
              <span>自动化</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('usage')}
              data-tip="Token 多维用量统计"
              aria-label="Token 用量统计"
            >
              <ActivityIcon size={13} />
              <span>用量</span>
            </button>
          </div>
          <div className="cc-rail-sys-bar">
            <button
              type="button"
              className="cc-rail-settings-btn"
              onClick={() => onOpenSettings('hosts')}
              data-tip="打开设置"
              data-kbd="⌘,"
              aria-label="设置"
            >
              <SettingsIcon size={13} />
              <span>设置</span>
              <span className="v3-kbd">⌘,</span>
            </button>
            <div className="v5-rail-foot-group">
              {onOpenShortcutsHelp && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  onClick={onOpenShortcutsHelp}
                  data-tip="快捷键与触发器"
                  data-kbd="⌘/"
                  aria-label="快捷键速查表"
                >
                  <CommandIcon size={14} />
                </button>
              )}
              {renderThemePickerTrigger(14, '', undefined, isMobileViewport || !sidebarCollapsed)}
              <button
                type="button"
                className="v4-rail-icon-btn"
                onClick={onToggleTheme}
                data-tip={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                aria-label={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
              >
                {theme === 'dark' ? <SunIcon size={14} /> : <MoonIcon size={14} />}
              </button>
              <button
                type="button"
                className="v5-user-avatar-btn"
                onClick={() => setLogoutConfirmOpen(true)}
                data-tip={`${user.displayName || user.username} · 点击退出登录`}
                aria-label="退出登录"
              >
                {userInitial}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const showMobileFloatingTrigger = sidebarCollapsed && isMobileViewport;

  return (
    <div
      ref={shellRef}
      className={`v3-shell ${sidebarCollapsed ? 'is-sidebar-collapsed' : ''} ${showMobileFloatingTrigger ? 'has-mobile-rail-trigger' : ''}`}
    >
      {/* Mobile collapsed single-icon drawer trigger with approval count & host status pip */}
      {showMobileFloatingTrigger && (
        <div
          ref={railBarRef}
          className={`v4-collapsed-rail-bar is-mobile-trigger ${pendingApprovalCount > 0 ? 'has-approval' : ''}`}
          role="toolbar"
          aria-label="展开侧栏与快捷操作"
        >
          <button
            ref={expandBtnRef}
            type="button"
            className="v4-rail-icon-btn v5-mobile-menu-btn"
            aria-label="展开左侧会话轨"
            onClick={toggleSidebar}
          >
            <MenuIcon size={19} />
            {pendingApprovalCount > 0 && (
              <span className="v5-menu-badge-num" aria-hidden="true">
                {pendingApprovalCount > 9 ? '9+' : pendingApprovalCount}
              </span>
            )}
            <span
              className={`v5-menu-host-pip ${isDegraded || !currentHost?.online ? 'offline' : 'online'}`}
              aria-hidden="true"
            />
          </button>
        </div>
      )}

      <div className="v3-body">
        {/* Desktop 52px Vertical Pure-Icon Mini Rail when sidebar is collapsed */}
        {sidebarCollapsed && !isMobileViewport && (
          <nav
            className={`v5-desktop-mini-rail ${pendingApprovalCount > 0 ? 'has-approval' : ''}`}
            aria-label="展开侧栏与快捷操作"
          >
            <div className="v5-mini-rail-stack">
              <button
                type="button"
                className="v5-mini-rail-brand"
                onClick={() => onSelectSession({ kind: 'new', projectId: null })}
                data-tip="CC-AGENT 主工作台"
                aria-label="CC-AGENT 主工作台"
              >
                <img
                  src="/icons/icon-192.v2.png"
                  alt=""
                  width={26}
                  height={26}
                  className="v4-brand-mark-img"
                  draggable={false}
                />
              </button>
              <button
                ref={expandBtnRef}
                type="button"
                className="v4-rail-icon-btn"
                data-tip="展开左侧会话轨"
                data-kbd="⌘B"
                aria-label="展开左侧会话轨"
                onClick={toggleSidebar}
              >
                <SidebarIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn is-accent"
                data-tip="新建会话"
                aria-label="新建会话"
                onClick={() => onOpenNewTask()}
              >
                <NewChatIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn v4-rail-jump-quick"
                data-tip="快速跳转会话、文件或命令"
                data-kbd="⌘J"
                aria-label="快速跳转"
                onClick={onOpenJumpPalette}
              >
                <SearchIcon size={15} />
              </button>
              {pendingApprovalCount > 0 && (
                <button
                  type="button"
                  className="v4-rail-icon-btn warning"
                  data-tip={`待审批 ${pendingApprovalCount} 项`}
                  aria-label={`待审批 ${pendingApprovalCount} 项`}
                  onClick={() => onJumpToPendingApproval?.()}
                >
                  <ShieldAlertIcon size={15} />
                  <span className="v5-mini-rail-badge">{pendingApprovalCount}</span>
                </button>
              )}
              <button
                type="button"
                className={`v4-rail-icon-btn v5-mini-rail-host-btn ${isDegraded || !currentHost?.online ? 'offline' : ''}`}
                data-tip={
                  warningQuotas.length > 0
                    ? `${currentHost?.name ?? '宿主机'} · ${hostStatusLabel} · 配额预警`
                    : `${currentHost?.name ?? '未配对主机'} · ${hostStatusLabel}`
                }
                aria-label={`宿主机状态：${currentHost?.name ?? '未配对主机'} ${hostStatusLabel}`}
                onClick={() => {
                  if (isDegraded) onProbeOrReconnect();
                  else onOpenSettings(warningQuotas.length > 0 ? 'quotas' : 'hosts');
                }}
              >
                <ServerIcon size={15} />
                <span
                  className={`v5-mini-host-dot ${
                    isDegraded || !currentHost?.online
                      ? 'offline'
                      : warningQuotas.length > 0
                        ? 'warn'
                        : 'online'
                  }`}
                  aria-hidden="true"
                />
              </button>
              {onOpenAddProject && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  data-tip="新建项目"
                  aria-label="新建项目"
                  onClick={() => onOpenAddProject(selectedHostId)}
                >
                  <FolderIcon size={15} />
                </button>
              )}
            </div>
            <div className="v5-mini-rail-stack">
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="任务看板"
                aria-label="任务看板"
                onClick={() => onOpenSecondaryView('board')}
              >
                <KanbanIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="工作流"
                aria-label="工作流"
                onClick={() => onOpenSecondaryView('workflows')}
              >
                <WorkflowIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="自动化与用量"
                aria-label="自动化与用量"
                onClick={() => onOpenSecondaryView('automations')}
              >
                <ClockIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="订阅额度与 TPS 看板"
                aria-label="订阅额度看板"
                onClick={() => onOpenSecondaryView('subscriptions')}
              >
                <ZapIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="Token 用量统计"
                aria-label="Token 用量统计"
                onClick={() => onOpenSecondaryView('usage')}
              >
                <ActivityIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="设置"
                data-kbd="⌘,"
                aria-label="设置"
                onClick={() => onOpenSettings('models')}
              >
                <SettingsIcon size={15} />
              </button>
              {renderThemePickerTrigger(15, '', undefined, true)}
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                aria-label={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                onClick={onToggleTheme}
              >
                {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
              </button>
              {onOpenShortcutsHelp && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  data-tip="快捷键与触发器"
                  data-kbd="⌘/"
                  aria-label="快捷键速查表"
                  onClick={onOpenShortcutsHelp}
                >
                  <CommandIcon size={15} />
                </button>
              )}
              <button
                type="button"
                className="v5-user-avatar-btn"
                data-tip={`${user.displayName || user.username} · 退出登录`}
                aria-label="退出登录"
                onClick={() => setLogoutConfirmOpen(true)}
              >
                {userInitial}
              </button>
            </div>
          </nav>
        )}

        {isMobileViewport && !sidebarCollapsed && (
          <div
            ref={mobileScrimRef}
            className="v4-mobile-drawer-scrim"
            aria-hidden="true"
            onClick={toggleSidebar}
          />
        )}
        <ThreadSidebar
          collapsed={sidebarCollapsed}
          width={isMobileViewport ? undefined : sidebarWidth}
          onWidthChange={isMobileViewport ? undefined : handleSidebarWidthChange}
          onCollapse={() => {
            if (!sidebarCollapsed) toggleSidebar();
          }}
          headerSlot={sidebarHeaderSlot}
          footerSlot={sidebarFooterSlot}
          hosts={hosts}
          currentHost={currentHost}
          hostFilterId={hostFilterId}
          onChangeHostFilter={(nextHostId) => {
            setHostFilterId(nextHostId);
            if (nextHostId) onSelectHost(nextHostId);
          }}
          projects={projects}
          unifiedSessions={unifiedSessions}
          worktreeProgressByTask={worktreeProgressByTask}
          sessionTpsByTaskId={sessionTpsByTaskId}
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
          onOpenAddProject={
            onOpenAddProject
              ? (hid) => {
                  closeMobileSidebarIfOpen();
                  onOpenAddProject(hid);
                }
              : undefined
          }
          onOpenNewTask={(pid) => {
            closeMobileSidebarIfOpen();
            onOpenNewTask(pid);
          }}
          onOpenJumpPalette={() => {
            closeMobileSidebarIfOpen();
            onOpenJumpPalette();
          }}
          onCloseMobileDrawer={closeMobileSidebarIfOpen}
        />

        <main ref={mainRef} className="v3-workspace-card">{children}</main>
      </div>

      <DesktopTooltipLayer />

      <ConfirmModal
        open={logoutConfirmOpen}
        title="确认退出登录"
        description={`将退出当前账号（${user.displayName || user.username}），移动端下次进入需重新通过 Passkey 或 TOTP 验证码登录。`}
        confirmLabel="退出登录"
        danger
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          onLogout();
        }}
      />
    </div>
  );
}
