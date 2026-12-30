import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ContrastIcon,
  MoonIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  SunIcon,
} from '../../components/ui/icons';
import { ConfirmModal } from '../../components/ui/ConfirmArm';
import { ErrorBoundary } from '../../components/ui/ErrorBoundary';
import { Button, StudioSelect } from '../../components/ui/primitives';
import { attachBackdropTouchLock, attachTouchScrollGuard, useBackDismiss, useIsMobileTouch } from '../../lib/mobileTouch';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import {
  getThemePresetDefinition,
  THEME_PRESETS,
  type ThemePreset,
} from '../../lib/theme';
import {
  isScratchChatProject,
  projectsApi,
  type AuthUser,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
  type WorktreeConfigInspectionItem,
} from '../../lib/api';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { ModelChannelsPanel } from '../channels/ModelChannelsPanel';
import { AddToHomeScreenGuide } from '../pwa/AddToHomeScreenGuide';
import { QuotaPage } from '../quotas/QuotaPage';
import { SettingsPage } from '../settings/SettingsPage';

export type SettingsModalTab = 'hosts' | 'models' | 'quotas' | 'security' | 'appearance';
type PrimarySettingsMenu = 'hosts' | 'models' | 'security' | 'appearance';
type ModelsSubTab = 'channels' | 'quotas' | 'catalogs';

export interface SettingsModalProps {
  open: boolean;
  tab: SettingsModalTab;
  onTabChange: (tab: SettingsModalTab) => void;
  onClose: () => void;
  user: AuthUser;
  hosts: HostItem[];
  quotas?: QuotaStateItem[];
  projects?: ProjectItem[];
  modelCatalogs: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing: boolean;
  wsSnapshot: WsPhaseSnapshot;
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  onProbeWs: () => void;
  onForceReconnectWs: () => void;
  onRefreshHosts: () => Promise<void>;
  onRefreshModels: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onRefreshChannels?: () => Promise<void> | void;
  onUserUpdated: (user: AuthUser) => void;
  onToggleTheme: () => void;
  onSelectThemePreset?: (preset: ThemePreset) => void;
  onOpenShortcutsHelp?: () => void;
  onOpenSubscriptionBoard?: () => void;
  onLogout?: () => Promise<void> | void;
  onToast?: (msg: string) => void;
  /** Lets global shortcuts delegate close requests through the dirty-state guard. */
  closeRequestRef?: MutableRefObject<(() => void) | null>;
}

const PHASE_LABEL: Record<WsPhaseSnapshot['phase'], string> = {
  connected: '已连接',
  connecting: '正在建立连接…',
  probing: '探活中 (≤8s)',
  reconnecting: '断线重连中…',
  offline: '当前离线',
};

function formatCatalogUpdatedAt(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

const SHORTCUT_ITEMS: ReadonlyArray<{ title: string; desc: string; kbd: string }> = [
  { title: '全局跳转与搜索', desc: '速切会话、打开文件或动作', kbd: '⌘J / ⌘K' },
  { title: '收起 / 展开会话侧栏', desc: '快速切换聚焦与浏览空间', kbd: '⌘B' },
  { title: '独立设置弹窗', desc: '任意工作区呼出设置控制台', kbd: '⌘,' },
  { title: '快捷键与触发器全表', desc: '查看所有编辑与导航快捷键', kbd: '⌘/' },
  { title: '暂存 / 恢复输入框草稿', desc: '多槽位暂存当前提示词与引用', kbd: '⌘S' },
  { title: '撤销结案或置顶', desc: '操作后 5 秒内一键撤回', kbd: '⌘Z' },
];

export function SettingsModal({
  open,
  tab,
  onTabChange,
  onClose,
  user,
  hosts,
  quotas,
  projects = [],
  modelCatalogs,
  modelChannels = [],
  modelsRefreshing,
  wsSnapshot,
  theme,
  themePreset = 'song_zen',
  onProbeWs,
  onForceReconnectWs,
  onRefreshHosts,
  onRefreshModels,
  onRefreshChannels,
  onUserUpdated,
  onToggleTheme,
  onSelectThemePreset,
  onOpenShortcutsHelp,
  onOpenSubscriptionBoard,
  onLogout,
  onToast,
  closeRequestRef,
}: SettingsModalProps) {
  const isMobileTouch = useIsMobileTouch();
  const [wtProjId, setWtProjId] = useState<string>('');
  const [wtConfig, setWtConfig] = useState<WorktreeConfigInspectionItem | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtApproving, setWtApproving] = useState(false);
  const [wtReloadSeq, setWtReloadSeq] = useState(0);
  const [wtMsg, setWtMsg] = useState<{ tone: 'green' | 'error'; text: string } | null>(null);
  const [wtAdvancedOpen, setWtAdvancedOpen] = useState(false);
  const [pwaGuideOpen, setPwaGuideOpen] = useState(false);
  const [modelsSubTab, setModelsSubTab] = useState<ModelsSubTab>(() =>
    tab === 'quotas' ? 'quotas' : 'channels',
  );
  const [expandedCatalogKeys, setExpandedCatalogKeys] = useState<Record<string, boolean>>({});
  const [refreshingCatalogKey, setRefreshingCatalogKey] = useState<string | null>(null);
  const [pageDirty, setPageDirty] = useState(false);
  const [channelDirty, setChannelDirty] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const subtabsRef = useRef<HTMLDivElement | null>(null);
  const themeGridRef = useRef<HTMLDivElement | null>(null);
  const wtProjIdRef = useRef(wtProjId);
  wtProjIdRef.current = wtProjId;
  const wasOpenRef = useRef(false);

  const activePrimaryMenu: PrimarySettingsMenu = tab === 'quotas' ? 'models' : tab;
  const hasUnsavedChanges = pageDirty || channelDirty;

  const requestActionWithDirtyGuard = useCallback(
    (action: () => void) => {
      if (hasUnsavedChanges) {
        setPendingLeaveAction(() => action);
        return;
      }
      action();
    },
    [hasUnsavedChanges],
  );

  const requestClose = useCallback(() => {
    requestActionWithDirtyGuard(onClose);
  }, [requestActionWithDirtyGuard, onClose]);

  useEffect(() => {
    if (!closeRequestRef) return;
    if (!open) {
      closeRequestRef.current = null;
      return;
    }
    closeRequestRef.current = requestClose;
    return () => {
      if (closeRequestRef.current === requestClose) {
        closeRequestRef.current = null;
      }
    };
  }, [open, requestClose, closeRequestRef]);

  useBackDismiss(open, requestClose, 'settings-modal');

  // Reset subtab & ephemeral state when reopening modal or changing deep-link tab
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      setWtMsg(null);
      setPageDirty(false);
      setChannelDirty(false);
      setPendingLeaveAction(null);
      return;
    }
    if (!prevOpen) {
      if (tab === 'quotas') setModelsSubTab('quotas');
      else if (tab === 'models') setModelsSubTab('channels');
    }
  }, [open, tab]);

  useEffect(() => {
    if (tab === 'quotas') {
      setModelsSubTab('quotas');
    } else if (tab === 'models' && modelsSubTab === 'quotas') {
      setModelsSubTab('channels');
    }
  }, [tab]);

  // Reset content scroll position whenever switching primary menu, subtab, or reopening modal
  useEffect(() => {
    if (!open) return;
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [open, activePrimaryMenu, modelsSubTab]);

  // Touch scroll guard (order inner vertical scroll regions before `.v3-settings-content`)
  useEffect(() => {
    if (!open) return;
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (cardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: [
            '.v3-channel-discovered-chips',
            '.v3-channel-probe-error',
            '.v3-settings-content',
          ],
          horizontalScrollSelectors: isMobileTouch ? [] : ['.v3-settings-nav', '.cc-settings-subtabs'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open, isMobileTouch]);

  // Focus management (capture opener, initial focus inside card, Tab trap yielding to nested modals, restore on close)
  // + IME-guarded Escape ownership
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusRaf = window.requestAnimationFrame(() => {
      const activeNav = cardRef.current?.querySelector<HTMLElement>('.cc-settings-nav-item.active');
      if (activeNav) activeNav.focus();
      else cardRef.current?.focus();
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // Yield to any higher-priority nested modal/popover (JumpPalette, ShortcutsHelp, ConfirmModal, QuotaInfoPopover, StudioSelect)
      const hasHigherOverlay = Boolean(
        document.querySelector(
          '.v3-confirm-modal-backdrop, .v3-approval-sheet-backdrop, .v4-quota-info-popover, .cc-studio-select-menu, .v3-jump-backdrop, .v3-shortcuts-backdrop',
        ),
      );
      if (hasHigherOverlay) return;
      if (cardRef.current && !isTopmostModalContainer(cardRef.current)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        requestCloseRef.current();
        return;
      }

      if (e.key === 'Tab' && cardRef.current) {
        const focusables = Array.from(
          cardRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
        if (focusables.length === 0) {
          e.preventDefault();
          cardRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!active || !cardRef.current.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.cancelAnimationFrame(focusRaf);
      window.removeEventListener('keydown', onKey);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [open]);

  const realProjects = useMemo(
    () => projects.filter((p) => !isScratchChatProject(p)),
    [projects],
  );
  const realProjectIdsKey = useMemo(
    () => realProjects.map((p) => p.id).join(','),
    [realProjects],
  );

  useEffect(() => {
    if (!open || activePrimaryMenu !== 'hosts') return;
    const pid = wtProjId && realProjects.some((p) => p.id === wtProjId) ? wtProjId : (realProjects[0]?.id ?? '');
    if (pid !== wtProjId) {
      setWtProjId(pid);
      return;
    }
    if (!pid) {
      setWtConfig(null);
      setWtError(null);
      return;
    }
    let cancelled = false;
    setWtBusy(true);
    setWtError(null);
    projectsApi
      .inspectWorktreeConfig(pid)
      .then((res) => {
        if (!cancelled) setWtConfig(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setWtConfig(null);
          setWtError(err instanceof Error ? err.message : '探测 Worktree 配置失败（请确认宿主机在线）');
        }
      })
      .finally(() => {
        if (!cancelled) setWtBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activePrimaryMenu, wtProjId, realProjectIdsKey, wtReloadSeq]);

  const hasPendingWorktreeApproval = Boolean(
    wtConfig && (wtConfig.setupCommands?.length ?? 0) > 0 && !wtConfig.setupApproved,
  );

  useEffect(() => {
    if (hasPendingWorktreeApproval) {
      setWtAdvancedOpen(true);
    }
  }, [hasPendingWorktreeApproval]);

  if (!open) return null;

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const onlineHostCount = activeHosts.filter((h) => h.online).length;
  const enabledChannelCount = modelChannels.filter((c) => c.enabled).length;
  const nowMs = Date.now();
  const quotaWarnCount = (quotas ?? []).filter((q) => {
    const disp = resolveQuotaDisplay(q, nowMs);
    return disp.warning || disp.exhausted;
  }).length;

  const navItems: ReadonlyArray<{
    key: PrimarySettingsMenu;
    label: string;
    sub: string;
    icon: ReactNode;
    badge?: string | null;
    badgeTone?: 'neutral' | 'warn';
    onSelect: () => void;
  }> = [
    {
      key: 'models',
      label: '模型与配额',
      sub: '渠道、额度与切换备选链',
      icon: <BrainIcon size={15} />,
      badge:
        quotaWarnCount > 0
          ? `${quotaWarnCount} 告警`
          : enabledChannelCount > 0
            ? `${enabledChannelCount} 启用`
            : null,
      badgeTone: quotaWarnCount > 0 ? 'warn' : 'neutral',
      onSelect: () =>
        requestActionWithDirtyGuard(() => {
          if (quotaWarnCount > 0) {
            setModelsSubTab('quotas');
            onTabChange('quotas');
          } else {
            setModelsSubTab('channels');
            onTabChange('models');
          }
        }),
    },
    {
      key: 'hosts',
      label: '宿主机与连接',
      sub: '主机配对、目录与连接',
      icon: <ServerIcon size={15} />,
      badge: `${onlineHostCount}/${activeHosts.length}`,
      badgeTone: 'neutral',
      onSelect: () => requestActionWithDirtyGuard(() => onTabChange('hosts')),
    },
    {
      key: 'appearance',
      label: '外观与偏好',
      sub: '主题风格、明暗与快捷键',
      icon: <ContrastIcon size={15} />,
      onSelect: () => requestActionWithDirtyGuard(() => onTabChange('appearance')),
    },
    {
      key: 'security',
      label: '安全与审计',
      sub: 'Passkey 凭证、审计与登出',
      icon: <ShieldIcon size={15} />,
      onSelect: () => requestActionWithDirtyGuard(() => onTabChange('security')),
    },
  ];

  const handleRovingNavKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    container: HTMLElement | null,
    selector: string,
    orientation: 'vertical' | 'horizontal',
    activateOnFocus = true,
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
    const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
    if (e.key !== prevKey && e.key !== nextKey && e.key !== 'Home' && e.key !== 'End') return;
    const buttons = container ? Array.from(container.querySelectorAll<HTMLButtonElement>(selector)) : [];
    if (buttons.length === 0) return;
    const curIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (curIdx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (curIdx + (e.key === nextKey ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    if (activateOnFocus) {
      buttons[nextIdx]?.click();
    }
  };

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="设置与宿主机控制"
      className="v3-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div ref={cardRef} tabIndex={-1} className="v3-modal-card wide">
        <div className="v3-modal-head">
          <strong style={{ fontSize: 14, color: 'var(--ink)' }}>设置中心</strong>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={requestClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-settings-layout">
          <nav
            ref={navRef}
            className="v3-settings-nav cc-settings-nav"
            aria-label="设置分组"
            onKeyDown={(e) =>
              handleRovingNavKeyDown(
                e,
                navRef.current,
                '.cc-settings-nav-item',
                isMobileTouch ? 'horizontal' : 'vertical',
                !hasUnsavedChanges,
              )
            }
          >
            {navItems.map((item) => {
              const isActive = activePrimaryMenu === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  className={`cc-settings-nav-item ${isActive ? 'active' : ''}`}
                  onClick={item.onSelect}
                >
                  <span className="cc-settings-nav-ic">{item.icon}</span>
                  <span className="cc-settings-nav-copy">
                    <span className="cc-settings-nav-title-row">
                      <span className="cc-settings-nav-title">{item.label}</span>
                      {item.badge && (
                        <span
                          className={`cc-settings-nav-badge mono ${
                            item.badgeTone === 'warn' ? 'is-warn' : ''
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </span>
                    <span className="cc-settings-nav-sub">{item.sub}</span>
                  </span>
                </button>
              );
            })}
          </nav>

          <div ref={contentRef} className="v3-settings-content">
            <ErrorBoundary resetKey={activePrimaryMenu} scopeLabel="设置面板">
              {activePrimaryMenu === 'hosts' && (
                <>
                  <div className="cc-settings-pane-head">
                    <div className="cc-settings-pane-copy">
                      <h2 className="cc-settings-pane-title">宿主机与连接</h2>
                      <p className="cc-settings-pane-sub">
                        配对开发机、配置默认 Clone 目录与免打扰时段
                      </p>
                    </div>
                    <div className="cc-ws-live-pill">
                      <span
                        className={`cc-dot ${
                          wsSnapshot.phase === 'connected'
                            ? 'online'
                            : wsSnapshot.degraded || wsSnapshot.phase === 'offline'
                              ? 'red'
                              : 'amber'
                        }`}
                      />
                      <span className="cc-ws-live-text mono">
                        WS {PHASE_LABEL[wsSnapshot.phase]}
                        {wsSnapshot.rttMs != null ? ` · ${wsSnapshot.rttMs}ms` : ''}
                      </span>
                      <div className="cc-ws-live-actions">
                        <Button
                          type="button"
                          size="sm"
                          disabled={wsSnapshot.phase === 'probing'}
                          title="发送实时心跳探测当前 WebSocket 通道是否健康"
                          onClick={onProbeWs}
                        >
                          {wsSnapshot.phase === 'probing' ? '探活中…' : '探活'}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          title="立即断开并重建云端 WebSocket 实时通道"
                          onClick={onForceReconnectWs}
                        >
                          重连
                        </Button>
                      </div>
                    </div>
                  </div>

                  <SettingsPage
                    user={user}
                    hosts={hosts}
                    section="hosts"
                    onRefreshHosts={onRefreshHosts}
                    onUserUpdated={onUserUpdated}
                    onDirtyChange={setPageDirty}
                    onToast={onToast}
                  />

                  <div className="cc-settings-disclosure">
                    <button
                      type="button"
                      className="cc-settings-disclosure-head"
                      aria-expanded={wtAdvancedOpen}
                      onClick={() => setWtAdvancedOpen((v) => !v)}
                    >
                      <ChevronRightIcon
                        size={13}
                        className={`v3-chev-svg ${wtAdvancedOpen ? 'open' : ''}`}
                      />
                      <span className="cc-settings-disclosure-copy">
                        <strong>高级：项目 Worktree 配置与 Setup 哈希门禁</strong>
                        <span>
                          自动检测 cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude，脚本变更 1 字节需重新审批
                        </span>
                      </span>
                      {hasPendingWorktreeApproval ? (
                        <span className="cc-settings-nav-badge is-warn">待审批</span>
                      ) : (
                        <span className="v3-origin-tag mono">{realProjects.length} 项目</span>
                      )}
                    </button>

                    {wtAdvancedOpen && (
                      <div className="v3-settings-group" style={{ marginTop: 8 }}>
                        <div className="v3-settings-row">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 500, color: 'var(--ink)' }}>
                              选择要检查配置的项目
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                              自动挂载共享忽略目录，私有复制文件受 2 GiB / 50k 上限保护。
                            </div>
                          </div>
                          <StudioSelect
                            variant="inline"
                            style={{ maxWidth: 190 }}
                            disabled={realProjects.length === 0}
                            value={wtProjId}
                            onChange={(val) => {
                              setWtProjId(val);
                              setWtMsg(null);
                            }}
                            ariaLabel="选择要检查配置的项目"
                            placeholder="暂无已登记项目"
                            options={realProjects.map((p) => ({ value: p.id, label: p.name }))}
                          />
                        </div>
                        {wtProjId && (
                          <div className="v3-settings-row" style={{ alignItems: 'flex-start' }}>
                            {wtBusy ? (
                              <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                                正在从宿主机探测 Worktree 配置…
                              </span>
                            ) : wtConfig ? (
                              <div
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: 'minmax(0, 1fr)',
                                  gap: 5,
                                  fontSize: 12,
                                  width: '100%',
                                  minWidth: 0,
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                <div>
                                  <span style={{ color: 'var(--dim)' }}>命中配置源：</span>
                                  <span className="mono">
                                    {wtConfig.configSource || '（未配置，使用默认干净 Worktree）'}
                                  </span>
                                </div>
                                {(wtConfig.sharedDirectories ?? []).length > 0 && (
                                  <div>
                                    <span style={{ color: 'var(--dim)' }}>共享目录：</span>
                                    <span className="mono">
                                      {(wtConfig.sharedDirectories ?? []).join(', ')}
                                    </span>
                                  </div>
                                )}
                                {(wtConfig.includePatterns ?? []).length > 0 && (
                                  <div>
                                    <span style={{ color: 'var(--dim)' }}>
                                      私有复制 (.worktreeinclude)：
                                    </span>
                                    <span className="mono">
                                      {(wtConfig.includePatterns ?? []).join(', ')}
                                    </span>
                                  </div>
                                )}
                                {(wtConfig.setupCommands ?? []).length > 0 && (
                                  <div
                                    style={{
                                      display: 'grid',
                                      gridTemplateColumns: 'minmax(0, 1fr)',
                                      gap: 4,
                                      minWidth: 0,
                                    }}
                                  >
                                    <div>
                                      <span style={{ color: 'var(--dim)' }}>Setup 脚本：</span>
                                      <code className="mono">
                                        {(wtConfig.setupCommands ?? []).join(' && ')}
                                      </code>
                                    </div>
                                    <div
                                      style={{
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: 8,
                                      }}
                                    >
                                      <span
                                        className="mono"
                                        style={{
                                          fontSize: 10.5,
                                          color: wtConfig.setupApproved ? 'var(--green)' : 'var(--amber)',
                                        }}
                                      >
                                        SHA-256 {(wtConfig.setupHash || '').slice(0, 14)}… ·{' '}
                                        {wtConfig.setupApproved ? '已批准' : '待人工批准'}
                                      </span>
                                      {!wtConfig.setupApproved && wtConfig.setupHash && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="primary"
                                          disabled={wtApproving}
                                          onClick={async () => {
                                            const reqProjId = wtProjId;
                                            const reqHash = wtConfig.setupHash!;
                                            setWtApproving(true);
                                            setWtMsg(null);
                                            try {
                                              const updated = await projectsApi.approveWorktreeSetup(
                                                reqProjId,
                                                reqHash,
                                              );
                                              if (wtProjIdRef.current !== reqProjId) return;
                                              setWtConfig(updated);
                                              const okText =
                                                '已记录该 SHA-256 哈希审批，后续新建 Worktree 将自动执行';
                                              setWtMsg({ tone: 'green', text: okText });
                                              onToast?.('已批准该 Worktree Setup 脚本哈希');
                                            } catch (err) {
                                              if (wtProjIdRef.current !== reqProjId) return;
                                              setWtMsg({
                                                tone: 'error',
                                                text: formatUiError(err, '审批失败'),
                                              });
                                            } finally {
                                              if (wtProjIdRef.current === reqProjId) {
                                                setWtApproving(false);
                                              }
                                            }
                                          }}
                                        >
                                          {wtApproving ? '审批中…' : '批准此脚本哈希'}
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                )}
                                {wtMsg && (
                                  <div
                                    role={wtMsg.tone === 'error' ? 'alert' : 'status'}
                                    style={{
                                      fontSize: 11.5,
                                      color: wtMsg.tone === 'error' ? 'var(--red)' : 'var(--green)',
                                    }}
                                  >
                                    {wtMsg.text}
                                  </div>
                                )}
                              </div>
                            ) : wtError ? (
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', flexWrap: 'wrap' }}>
                                <span style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
                                  {wtError}
                                </span>
                                <Button
                                  type="button"
                                  size="sm"
                                  onClick={() => setWtReloadSeq((n) => n + 1)}
                                >
                                  重试探测
                                </Button>
                              </div>
                            ) : (
                              <span style={{ fontSize: 12, color: 'var(--quiet)' }}>暂无配置数据</span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}

              {activePrimaryMenu === 'models' && (
                <div className="v3-settings-models-pane">
                  <div className="cc-settings-pane-head">
                    <div className="cc-settings-pane-copy">
                      <h2 className="cc-settings-pane-title">模型与配额</h2>
                      <p className="cc-settings-pane-sub">
                        管理 BYOK 自定义渠道、实时额度监控、跨引擎等价组与宿主机模型目录
                      </p>
                    </div>
                  </div>

                  <div
                    ref={subtabsRef}
                    className="cc-settings-subtabs"
                    role="tablist"
                    aria-label="模型与配额子页面"
                    onKeyDown={(e) =>
                      handleRovingNavKeyDown(e, subtabsRef.current, '.cc-settings-subtab', 'horizontal', !hasUnsavedChanges)
                    }
                  >
                    <button
                      type="button"
                      role="tab"
                      id="cc-models-tab-channels"
                      aria-controls="cc-models-panel-channels"
                      tabIndex={modelsSubTab === 'channels' ? 0 : -1}
                      aria-selected={modelsSubTab === 'channels'}
                      className={`cc-settings-subtab ${modelsSubTab === 'channels' ? 'active' : ''}`}
                      onClick={() =>
                        requestActionWithDirtyGuard(() => {
                          setModelsSubTab('channels');
                          if (tab !== 'models') onTabChange('models');
                        })
                      }
                    >
                      <span className="cc-settings-subtab-label">自定义渠道</span>
                      <span className="cc-settings-subtab-count mono">{modelChannels.length}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="cc-models-tab-quotas"
                      aria-controls="cc-models-panel-quotas"
                      tabIndex={modelsSubTab === 'quotas' ? 0 : -1}
                      aria-selected={modelsSubTab === 'quotas'}
                      className={`cc-settings-subtab ${modelsSubTab === 'quotas' ? 'active' : ''}`}
                      onClick={() =>
                        requestActionWithDirtyGuard(() => {
                          setModelsSubTab('quotas');
                          if (tab !== 'quotas') onTabChange('quotas');
                        })
                      }
                    >
                      <span className="cc-settings-subtab-label">实时额度与切换</span>
                      {quotaWarnCount > 0 && (
                        <span className="cc-settings-nav-badge is-warn mono">{quotaWarnCount}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="cc-models-tab-catalogs"
                      aria-controls="cc-models-panel-catalogs"
                      tabIndex={modelsSubTab === 'catalogs' ? 0 : -1}
                      aria-selected={modelsSubTab === 'catalogs'}
                      className={`cc-settings-subtab ${modelsSubTab === 'catalogs' ? 'active' : ''}`}
                      onClick={() =>
                        requestActionWithDirtyGuard(() => {
                          setModelsSubTab('catalogs');
                          if (tab !== 'models') onTabChange('models');
                        })
                      }
                    >
                      <span className="cc-settings-subtab-label">主机模型目录</span>
                      <span className="cc-settings-subtab-count mono">{modelCatalogs.length}</span>
                    </button>
                  </div>

                  {modelsSubTab === 'channels' && (
                    <div id="cc-models-panel-channels" role="tabpanel" aria-labelledby="cc-models-tab-channels">
                    <ModelChannelsPanel
                      hosts={hosts}
                      channels={modelChannels}
                      onChanged={() => onRefreshChannels?.()}
                      onDirtyChange={setChannelDirty}
                      onToast={onToast}
                    />
                    </div>
                  )}

                  {modelsSubTab === 'quotas' && (
                    <div id="cc-models-panel-quotas" role="tabpanel" aria-labelledby="cc-models-tab-quotas">
                    <QuotaPage
                      embedded
                      hosts={hosts}
                      liveQuotas={quotas}
                      modelChannels={modelChannels}
                      modelCatalogs={modelCatalogs}
                      onNavigateHosts={() => requestActionWithDirtyGuard(() => onTabChange('hosts'))}
                      onOpenSubscriptionBoard={
                        onOpenSubscriptionBoard
                          ? () => requestActionWithDirtyGuard(onOpenSubscriptionBoard)
                          : undefined
                      }
                      onToast={onToast}
                    />
                    </div>
                  )}

                  {modelsSubTab === 'catalogs' && (
                    <div id="cc-models-panel-catalogs" role="tabpanel" aria-labelledby="cc-models-tab-catalogs" style={{ display: 'grid', gap: 10 }}>
                      <div className="cc-embedded-action-bar">
                        <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                          {onlineHostCount === 0
                            ? '当前无在线宿主机，重连后可刷新实时模型目录'
                            : `来自各在线宿主机的实时可用模型目录（共 ${modelCatalogs.length} 条快照）`}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          disabled={modelsRefreshing || refreshingCatalogKey !== null || onlineHostCount === 0}
                          onClick={async () => {
                            setRefreshingCatalogKey('all');
                            try {
                              await onRefreshModels();
                            } catch {
                              // App handler already surfaced a friendly toast for the failure.
                            } finally {
                              setRefreshingCatalogKey(null);
                            }
                          }}
                        >
                          <RefreshIcon size={12} className={modelsRefreshing || refreshingCatalogKey === 'all' ? 'v3-spin-icon' : ''} />{' '}
                          {modelsRefreshing || refreshingCatalogKey === 'all' ? '刷新中…' : '刷新全部主机模型'}
                        </Button>
                      </div>
                      <div className="v3-settings-group">
                        {modelCatalogs.length === 0 ? (
                          <div className="v3-settings-row" style={{ color: 'var(--quiet)', fontSize: 12.5 }}>
                            暂未收到实时模型目录，请确保宿主机在线后点击上方「刷新全部主机模型」。
                          </div>
                        ) : (
                          modelCatalogs.map((cat) => {
                            const key = `${cat.hostId}:${cat.harness}`;
                            const hostObj = hosts.find((h) => h.id === cat.hostId);
                            const hostName = hostObj?.name ?? cat.hostId;
                            const isExpanded = Boolean(expandedCatalogKeys[key]);
                            const visibleModels = isExpanded ? cat.models : cat.models.slice(0, 14);
                            const remainingCount = cat.models.length - visibleModels.length;
                            const updatedTime = formatCatalogUpdatedAt(cat.updatedAt);
                            const rowRefreshing = refreshingCatalogKey === key || refreshingCatalogKey === 'all';
                            return (
                              <div key={key} className="v3-settings-row cc-catalog-row">
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div className="cc-catalog-row-head">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                                      <strong style={{ color: 'var(--ink)', fontSize: 13 }}>
                                        {cat.harness.toUpperCase()} · <span className="mono">{hostName}</span>
                                      </strong>
                                      <span className="v3-origin-tag">
                                        {cat.source || (cat.models.length > 0 ? 'live' : 'empty')}
                                      </span>
                                      {updatedTime && (
                                        <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                                          {updatedTime} 更新
                                        </span>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      className="cc-mini-btn"
                                      disabled={rowRefreshing || modelsRefreshing || (hostObj ? !hostObj.online : false)}
                                      title={`单独刷新 ${hostName} 的 ${cat.harness} 模型目录`}
                                      onClick={async () => {
                                        setRefreshingCatalogKey(key);
                                        try {
                                          await onRefreshModels(cat.hostId, cat.harness);
                                        } catch {
                                          // App handler already surfaced a friendly toast for the failure.
                                        } finally {
                                          setRefreshingCatalogKey((cur) => (cur === key ? null : cur));
                                        }
                                      }}
                                    >
                                      <RefreshIcon size={11} className={rowRefreshing ? 'v3-spin-icon' : ''} />{' '}
                                      {rowRefreshing ? '刷新中…' : '刷新'}
                                    </button>
                                  </div>
                                  {cat.models.length > 0 ? (
                                    <div className="cc-catalog-model-pills">
                                      {visibleModels.map((m) => (
                                        <span key={m.id} className="cc-catalog-model-pill mono">
                                          {m.id}
                                        </span>
                                      ))}
                                      {cat.models.length > 14 && (
                                        <button
                                          type="button"
                                          className="cc-catalog-more-btn"
                                          aria-expanded={isExpanded}
                                          onClick={() =>
                                            setExpandedCatalogKeys((prev) => ({
                                              ...prev,
                                              [key]: !prev[key],
                                            }))
                                          }
                                        >
                                          {isExpanded ? '收起' : `+${remainingCount} 展开全部`}
                                        </button>
                                      )}
                                    </div>
                                  ) : (
                                    <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 4 }}>
                                      {cat.error || '未检测到可用模型'}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {activePrimaryMenu === 'security' && (
                <>
                  <div className="cc-settings-pane-head">
                    <div className="cc-settings-pane-copy">
                      <h2 className="cc-settings-pane-title">安全与审计</h2>
                      <p className="cc-settings-pane-sub">
                        管理多设备 Passkey 登录凭证与不可篡改安全审计记录
                      </p>
                    </div>
                  </div>
                  <SettingsPage
                    user={user}
                    hosts={hosts}
                    section="security"
                    embedded
                    onRefreshHosts={onRefreshHosts}
                    onUserUpdated={onUserUpdated}
                    onLogout={onLogout}
                    onToast={onToast}
                  />
                </>
              )}

              {activePrimaryMenu === 'appearance' &&
                (() => {
                  const activePresetDef = getThemePresetDefinition(themePreset);
                  return (
                    <>
                      <div className="cc-settings-pane-head">
                        <div className="cc-settings-pane-copy">
                          <h2 className="cc-settings-pane-title">外观与偏好</h2>
                          <p className="cc-settings-pane-sub">
                            切换视觉主题预设、日夜明暗双境、查看常用快捷键与安装桌面/手机应用
                          </p>
                        </div>
                      </div>

                      <div>
                        <div className="v3-settings-group-title">视觉主题与明暗模式</div>
                        <div className="v3-settings-group">
                          <div
                            ref={themeGridRef}
                            className="v6-theme-grid"
                            role="radiogroup"
                            aria-label="选择视觉主题风格"
                            onKeyDown={(e) =>
                              handleRovingNavKeyDown(e, themeGridRef.current, '.v6-theme-card', 'horizontal')
                            }
                          >
                            {THEME_PRESETS.map((preset) => {
                              const isActive = preset.id === themePreset;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  role="radio"
                                  tabIndex={isActive ? 0 : -1}
                                  aria-checked={isActive}
                                  className={`v6-theme-card ${isActive ? 'active' : ''}`}
                                  onClick={() => onSelectThemePreset?.(preset.id)}
                                >
                                  <div className="v6-theme-card-top">
                                    <div>
                                      <div className="v6-theme-card-name">{preset.name}</div>
                                      <div className="v6-theme-card-en">{preset.englishName}</div>
                                    </div>
                                    {isActive && (
                                      <span className="v6-theme-active-badge">
                                        <CheckIcon size={12} /> 使用中
                                      </span>
                                    )}
                                  </div>
                                  <div className="v6-theme-card-desc">{preset.tagline}</div>
                                  <div className="v6-theme-swatches-pair">
                                    <span className="v6-theme-swatch-group">
                                      <span>浅</span>
                                      <span className="v6-theme-swatch-bar" aria-hidden="true">
                                        {preset.swatches.light.map((hex) => (
                                          <span key={hex} style={{ background: hex }} />
                                        ))}
                                      </span>
                                    </span>
                                    <span className="v6-theme-swatch-group">
                                      <span>深</span>
                                      <span className="v6-theme-swatch-bar" aria-hidden="true">
                                        {preset.swatches.dark.map((hex) => (
                                          <span key={hex} style={{ background: hex }} />
                                        ))}
                                      </span>
                                    </span>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                          <div className="v3-settings-row">
                            <div>
                              <div style={{ fontWeight: 500, color: 'var(--ink)' }}>日夜明暗模式</div>
                              <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                                当前主题「{activePresetDef.name}」支持双境明暗直接切换。
                              </div>
                            </div>
                            <div className="v3-segmented cc-theme-mode-seg" role="group" aria-label="日夜明暗切换">
                              <button
                                type="button"
                                aria-pressed={theme === 'light'}
                                className={theme === 'light' ? 'active' : ''}
                                onClick={() => {
                                  if (theme !== 'light') onToggleTheme();
                                }}
                              >
                                <SunIcon size={13} />
                                <span>浅色 · {activePresetDef.lightLabel}</span>
                              </button>
                              <button
                                type="button"
                                aria-pressed={theme === 'dark'}
                                className={theme === 'dark' ? 'active' : ''}
                                onClick={() => {
                                  if (theme !== 'dark') onToggleTheme();
                                }}
                              >
                                <MoonIcon size={13} />
                                <span>深色 · {activePresetDef.darkLabel}</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="v3-kbd-only">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
                          <div className="v3-settings-group-title" style={{ margin: 0 }}>高频全局快捷键</div>
                          {onOpenShortcutsHelp && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={onOpenShortcutsHelp}
                            >
                              查看完整快捷键表 ({formatShortcutForOs('⌘/')})
                            </Button>
                          )}
                        </div>
                        <div className="cc-settings-kbd-grid">
                          {SHORTCUT_ITEMS.map((sc) => (
                            <div key={sc.kbd} className="cc-settings-kbd-card">
                              <div className="cc-settings-kbd-copy">
                                <strong>{sc.title}</strong>
                                <span>{sc.desc}</span>
                              </div>
                              <span className="v3-kbd">{formatShortcutForOs(sc.kbd)}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="cc-settings-disclosure">
                        <button
                          type="button"
                          className="cc-settings-disclosure-head"
                          aria-expanded={pwaGuideOpen}
                          onClick={() => setPwaGuideOpen((v) => !v)}
                        >
                          <ChevronRightIcon
                            size={13}
                            className={`v3-chev-svg ${pwaGuideOpen ? 'open' : ''}`}
                          />
                          <span className="cc-settings-disclosure-copy">
                            <strong>安装为手机 / 桌面应用（PWA 主屏幕）</strong>
                            <span>
                              {isMobileTouch
                                ? '添加到主屏幕后可全屏无地址栏使用，支持手势与原生通知'
                                : '在手机浏览器或桌面 Chrome 安装 PWA 独立应用窗口'}
                            </span>
                          </span>
                        </button>
                        {pwaGuideOpen && (
                          <div style={{ marginTop: 8 }}>
                            <AddToHomeScreenGuide />
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
            </ErrorBoundary>
          </div>
        </div>
      </div>

      <ConfirmModal
        open={Boolean(pendingLeaveAction)}
        title="放弃当前未保存的设置？"
        description={
          channelDirty
            ? '自定义模型渠道表单中有未保存的编辑内容，离开后将丢失这些修改。'
            : '当前页面有尚未保存的偏好设置或活跃中的一次性配对码，确定离开吗？'
        }
        confirmLabel="放弃并离开"
        cancelLabel="留在此页"
        danger={false}
        onCancel={() => setPendingLeaveAction(null)}
        onConfirm={() => {
          const act = pendingLeaveAction;
          setPendingLeaveAction(null);
          setPageDirty(false);
          setChannelDirty(false);
          act?.();
        }}
      />
    </div>
  );
}
