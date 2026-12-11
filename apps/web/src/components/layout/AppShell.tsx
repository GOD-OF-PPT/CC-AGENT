import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type QuotaStateItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import { selectHostQuotasByHarness } from '../../lib/quotaDisplay';
import {
  THEME_PRESETS,
  getThemePresetDefinition,
  isDharmaLightTheme,
  type ThemePreset,
} from '../../lib/theme';
import {
  attachBackdropTouchLock,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { ConfirmModal } from '../ui/ConfirmArm';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { ThreadSidebar } from '../../features/workbench/ThreadSidebar';
import type {
  UnifiedSessionItem,
  WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  ContrastIcon,
  KanbanIcon,
  LogoutIcon,
  MoonIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SidebarIcon,
  SunIcon,
  WorkflowIcon,
} from '../ui/icons';
import { Button } from '../ui/primitives';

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
  onRestartThread?: (item: UnifiedSessionItem) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenNewTask: () => void;
  onOpenSettings: (tab?: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => void;
  onOpenJumpPalette: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows') => void;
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
  onOpenNewTask,
  onOpenSettings,
  onOpenJumpPalette,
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
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 860,
  );
  const [internalCollapsed, setInternalCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 860,
  );
  const sidebarCollapsed = controlledCollapsed ?? internalCollapsed;
  const toggleSidebar = () => {
    if (onToggleSidebarCollapsed) onToggleSidebarCollapsed();
    else setInternalCollapsed((v) => !v);
  };
  const closeMobileSidebarIfOpen = () => {
    if ((isMobileViewport || (typeof window !== 'undefined' && window.innerWidth <= 860)) && !sidebarCollapsed) {
      toggleSidebar();
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setIsMobileViewport(window.innerWidth <= 860);
    update();
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(max-width: 860px)');
      const onChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onChange);
        return () => mq.removeEventListener('change', onChange);
      }
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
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

  // Global Cmd/Ctrl+B toggles left thread sidebar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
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
      if (e.key === 'Escape') {
        setHostMenuOpen(false);
        setThemeMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [hostMenuOpen, themeMenuOpen]);

  const mobileDrawerOpen = isMobileViewport && !sidebarCollapsed;

  useBackDismiss(mobileDrawerOpen, toggleSidebar, 'mobile-sidebar-drawer');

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
      if (
        e.key === 'Escape' &&
        !hostMenuOpen &&
        !themeMenuOpen &&
        !document.documentElement.hasAttribute('data-overlay-open') &&
        !document.querySelector(
          '.v3-mobile-sheet-backdrop, .v3-modal-backdrop, .v3-approval-backdrop, .v3-model-sheet-backdrop',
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

  // Measure actual collapsed rail bar width so session header NEVER overlaps floating buttons
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (!sidebarCollapsed || !railBarRef.current) {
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
      : '宿主机离线';

  const topQuotas = selectHostQuotasByHarness(quotas, currentHost?.id, nowMs).slice(0, 3);

  const sidebarHeaderSlot = (
    <div className="v4-rail-header">
      <div className="v4-brand-row">
        <button
          type="button"
          className="v4-brand-btn"
          onClick={() => {
            onSelectSession({ kind: 'new', projectId: null });
            closeMobileSidebarIfOpen();
          }}
          title="CC-AGENT 主工作台"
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
                {themePreset === 'song_zen' ? '宋韵禅院 · 水墨素笺' : '敦煌金泥 · 梵境写经'}
              </span>
            )}
          </span>
        </button>
        <div className="v4-brand-actions">
          <button
            type="button"
            className="v4-rail-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenNewTask();
            }}
            title="新建会话"
            aria-label="新建会话"
          >
            <PlusIcon size={14} />
          </button>
          <button
            type="button"
            className="v4-rail-icon-btn"
            onClick={toggleSidebar}
            title="收起左侧会话轨 (⌘B)"
            aria-label="收起左侧会话轨"
          >
            <SidebarIcon size={14} />
          </button>
        </div>
      </div>

      <div ref={hostMenuRef} className="v3-header-popover-wrap">
        <button
          type="button"
          className={`v4-host-pill ${isDegraded ? 'offline' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={hostMenuOpen}
          onClick={() => {
            if (isDegraded) {
              onProbeOrReconnect();
            } else {
              setHostMenuOpen((v) => !v);
            }
          }}
          title={isDegraded ? '点击立即重置退避并重连' : '查看在线宿主机状态、延迟并快速切换'}
        >
          <span className="v4-host-pill-left">
            <span
              className={`cc-dot ${
                isDegraded ? 'red' : currentHost?.online ? 'online' : 'offline'
              }`}
            />
            <span className="v4-host-name">{currentHost ? currentHost.name : '未配对主机'}</span>
          </span>
          <span className="v4-host-pill-right mono">
            <span>{hostStatusLabel}</span>
            <ChevronDownIcon size={11} />
          </span>
        </button>

        {hostMenuOpen && (
          <div className="v3-header-popover v4-rail-popover" role="dialog" aria-label="宿主机状态与切换">
            <div className="v3-header-popover-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <ServerIcon size={12} /> 宿主机 ({activeHosts.filter((h) => h.online).length}/{activeHosts.length} 在线)
              </span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => {
                    if (onProbeWs) onProbeWs();
                    else onProbeOrReconnect();
                  }}
                >
                  <RefreshIcon size={10} /> 探活
                </button>
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => {
                    setHostMenuOpen(false);
                    onOpenSettings('hosts');
                  }}
                >
                  管理…
                </button>
              </div>
            </div>
            <div className="v3-header-popover-list">
              {activeHosts.length === 0 ? (
                <div style={{ padding: 10, fontSize: 12, color: 'var(--quiet)' }}>
                  暂无已配对宿主机，点击右上角「管理…」生成配对码。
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
                        setHostMenuOpen(false);
                      }}
                    >
                      <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{h.name}</strong>
                          <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                            {h.os}/{h.arch} · v{h.version}
                          </span>
                        </div>
                        <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 2 }}>
                          {memPct !== null ? `RAM ${memPct}% · ` : ''}
                          {installedClis.length > 0 ? installedClis.join(' / ') : h.online ? '在线' : '离线'}
                        </div>
                      </div>
                      {isCur && <CheckIcon size={12} style={{ color: 'var(--ink)', flexShrink: 0 }} />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  const sidebarFooterSlot = (
    <div className="v4-rail-footer">
      {pendingApprovalCount > 0 && (
        <button
          type="button"
          className="v4-approval-banner"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onJumpToPendingApproval?.();
          }}
          title="跳转到待审批会话"
        >
          <AlertCircleIcon size={13} />
          <span>待审批 {pendingApprovalCount} 项</span>
          <span className="v4-approval-go">前往处理</span>
        </button>
      )}

      {topQuotas.length > 0 && (
        <button
          type="button"
          className="v4-quota-panel"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSettings('quotas');
          }}
          title="查看实时剩余配额与重置倒计时"
        >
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
                    ? `${disp.quota.harness} ${disp.windowLabel}：已耗尽${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                    : `${disp.quota.harness} ${disp.windowLabel}：剩余 ${disp.remainingPct}%（已用 ${disp.usedPct}%）${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                }
              >
                <span className="v4-quota-name">{disp.quota.harness}</span>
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
        </button>
      )}

      <div className="v4-rail-nav-grid">
        <button
          type="button"
          className="v4-rail-nav-btn"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSecondaryView('board');
          }}
          title="7 列任务看板"
        >
          <KanbanIcon size={13} />
          <span>看板</span>
        </button>
        <button
          type="button"
          className="v4-rail-nav-btn"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSecondaryView('workflows');
          }}
          title="多步骤工作流"
        >
          <WorkflowIcon size={13} />
          <span>工作流</span>
        </button>
        <button
          type="button"
          className="v4-rail-nav-btn"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSecondaryView('automations');
          }}
          title="定时自动化与用量"
        >
          <ClockIcon size={13} />
          <span>自动化</span>
        </button>
        <button
          type="button"
          className="v4-rail-nav-btn"
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSettings('hosts');
          }}
          title="设置 (⌘,)"
        >
          <SettingsIcon size={13} />
          <span>设置</span>
        </button>
      </div>

      <div className="v4-rail-util-row">
        <span className="v4-user-chip" title={`当前登录：${user.displayName}`}>
          <span className="v4-user-dot">{(user.displayName || user.username || 'U').slice(0, 1).toUpperCase()}</span>
          <span className="v4-user-name">{user.displayName || user.username}</span>
        </span>
        <div className="v4-rail-util-actions">
          {(onSelectThemePreset || onToggleThemePreset) && (
            <div className="v4-rail-theme-picker" ref={themeMenuRef}>
              <button
                type="button"
                className={`v4-rail-icon-btn ${themeMenuOpen ? 'active' : ''}`}
                onClick={() => {
                  if (onSelectThemePreset) {
                    setThemeMenuOpen((v) => !v);
                  } else {
                    onToggleThemePreset?.();
                  }
                }}
                aria-haspopup={onSelectThemePreset ? 'menu' : undefined}
                aria-expanded={onSelectThemePreset ? themeMenuOpen : undefined}
                title={`当前风格：${getThemePresetDefinition(themePreset).name} · 点击切换视觉主题风格`}
                aria-label="切换视觉主题风格"
              >
                <ContrastIcon size={13} />
              </button>
              {themeMenuOpen && onSelectThemePreset && (
                <div
                  className="v4-theme-preset-popover"
                  role="menu"
                  aria-label="选择视觉主题风格"
                  data-testid="theme-preset-popover"
                >
                  <div className="v4-theme-preset-popover-head">视觉主题风格</div>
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
          )}
          <button
            type="button"
            className="v4-rail-icon-btn"
            onClick={onToggleTheme}
            title={
              theme === 'dark'
                ? `切换为${getThemePresetDefinition(themePreset).lightLabel}（明亮）`
                : `切换为${getThemePresetDefinition(themePreset).darkLabel}（深色）`
            }
            aria-label={
              theme === 'dark'
                ? `切换${getThemePresetDefinition(themePreset).lightLabel}`
                : `切换${getThemePresetDefinition(themePreset).darkLabel}`
            }
          >
            {theme === 'dark' ? <SunIcon size={13} /> : <MoonIcon size={13} />}
          </button>
          <button
            type="button"
            className="v4-rail-icon-btn"
            onClick={() => setLogoutConfirmOpen(true)}
            title={`退出 (${user.displayName})`}
            aria-label="退出登录"
          >
            <LogoutIcon size={13} />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div ref={shellRef} className={`v3-shell ${sidebarCollapsed ? 'is-sidebar-collapsed' : ''}`}>
      {sidebarCollapsed && (
        <div
          ref={railBarRef}
          className={`v4-collapsed-rail-bar ${pendingApprovalCount > 0 ? 'has-approval' : ''}`}
          role="toolbar"
          aria-label="展开侧栏与快捷操作"
        >
          <button
            ref={expandBtnRef}
            type="button"
            className="v4-rail-icon-btn"
            title="展开左侧会话轨 (⌘B)"
            aria-label="展开左侧会话轨"
            onClick={toggleSidebar}
          >
            <SidebarIcon size={14} />
          </button>
          <button
            type="button"
            className="v4-rail-icon-btn"
            title="新建会话"
            aria-label="新建会话"
            onClick={onOpenNewTask}
          >
            <PlusIcon size={14} />
          </button>
          <button
            type="button"
            className="v4-rail-icon-btn v4-rail-jump-quick"
            title="快速跳转会话、文件或命令 (⌘J)"
            aria-label="快速跳转"
            onClick={onOpenJumpPalette}
          >
            <SearchIcon size={13} />
          </button>
          {pendingApprovalCount > 0 && (
            <button
              type="button"
              className="v4-rail-icon-btn warning"
              title={`待审批 ${pendingApprovalCount} 项`}
              aria-label={`待审批 ${pendingApprovalCount} 项`}
              onClick={() => onJumpToPendingApproval?.()}
            >
              <AlertCircleIcon size={13} />
            </button>
          )}
        </div>
      )}

      <div className="v3-body">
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
          onChangeHostFilter={setHostFilterId}
          projects={projects}
          unifiedSessions={unifiedSessions}
          worktreeProgressByTask={worktreeProgressByTask}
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
          onOpenJumpPalette={() => {
            closeMobileSidebarIfOpen();
            onOpenJumpPalette();
          }}
          onCloseMobileDrawer={() => {
            if (typeof window !== 'undefined' && window.innerWidth <= 860 && !sidebarCollapsed) {
              toggleSidebar();
            }
          }}
        />

        <main ref={mainRef} className="v3-workspace-card">{children}</main>
      </div>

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
