import type { HarnessKind, PermissionLevel } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import {
  getLocalPermissionLabel,
  LOCAL_PERMISSION_MENU_ORDER,
  LOCAL_PERMISSION_META,
} from '../../lib/localPermissions';
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ContrastIcon,
  MoonIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  SunIcon,
} from '../../components/ui/icons';
import { ConfirmModal } from '../../components/ui/ConfirmArm';
import { ErrorBoundary } from '../../components/ui/ErrorBoundary';
import { Banner, Button, DisabledHint, StudioSelect } from '../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';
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
import {
  SETTINGS_HARNESS_LABELS,
  summarizeSettingsDiagnostic,
} from './settingsDiagnostics';
import './settings-modal.css';

export type SettingsModalTab = 'hosts' | 'models' | 'quotas' | 'security' | 'appearance';
type PrimarySettingsMenu = 'hosts' | 'models' | 'security' | 'appearance';
type ModelsSubTab = 'channels' | 'quotas' | 'catalogs';
type HostsSubTab = 'devices' | 'prefs' | 'worktree';
type AppearanceSubTab = 'theme' | 'pwa';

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
  onProjectUpdated?: (project: ProjectItem) => void;
  onUserUpdated: (user: AuthUser) => void;
  onToggleTheme: () => void;
  onSelectThemePreset?: (preset: ThemePreset) => void;
  onOpenShortcutsHelp?: () => void;
  onOpenSubscriptionBoard?: () => void;
  onLogout?: () => Promise<void> | void;
  onToast?: (msg: string) => void;
  /** Lets global shortcuts delegate close requests through the dirty-state guard. */
  closeRequestRef?: MutableRefObject<(() => void) | null>;
  /** Optional initial sub-tab when opening tab="security" (e.g. direct deep-link or visual fixture). */
  initialSecuritySubTab?: 'creds' | 'audit';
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
  onProjectUpdated,
  onUserUpdated,
  onToggleTheme,
  onSelectThemePreset,
  onOpenShortcutsHelp,
  onOpenSubscriptionBoard,
  onLogout,
  onToast,
  closeRequestRef,
  initialSecuritySubTab,
}: SettingsModalProps) {
  const isMobileTouch = useIsMobileTouch();
  const [wtProjId, setWtProjId] = useState<string>('');
  const [wtConfig, setWtConfig] = useState<WorktreeConfigInspectionItem | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtApprovingProjId, setWtApprovingProjId] = useState<string | null>(null);
  const [wtReloadSeq, setWtReloadSeq] = useState(0);
  const [wtMsg, setWtMsg] = useState<{ tone: 'green' | 'error'; text: string } | null>(null);
  const [projPermSavingId, setProjPermSavingId] = useState<string | null>(null);
  const [projPermMsg, setProjPermMsg] = useState<{ tone: 'green' | 'error'; text: string } | null>(null);
  const [wtAdvancedOpen, setWtAdvancedOpen] = useState(false);
  const [pwaGuideOpen, setPwaGuideOpen] = useState(false);
  const [appearanceSubTab, setAppearanceSubTab] = useState<AppearanceSubTab>('theme');
  const [modelsSubTab, setModelsSubTab] = useState<ModelsSubTab>(() =>
    tab === 'quotas' ? 'quotas' : 'channels',
  );
  const [hostsSubTab, setHostsSubTab] = useState<HostsSubTab>('devices');
  const [hostsPairingOpen, setHostsPairingOpen] = useState(() => hosts.length === 0);
  const [hostsPairingActive, setHostsPairingActive] = useState(false);
  const [hostsRefreshing, setHostsRefreshing] = useState(false);
  const [expandedCatalogKeys, setExpandedCatalogKeys] = useState<Record<string, boolean>>({});
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogVisibleCount, setCatalogVisibleCount] = useState(10);
  const [refreshingCatalogKey, setRefreshingCatalogKey] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [pageDirty, setPageDirty] = useState(false);
  const [channelDirty, setChannelDirty] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const subtabsRef = useRef<HTMLDivElement | null>(null);
  const hostsSubtabsRef = useRef<HTMLDivElement | null>(null);
  const appearanceSubtabsRef = useRef<HTMLDivElement | null>(null);
  const themeGridRef = useRef<HTMLDivElement | null>(null);
  const wtProjIdRef = useRef(wtProjId);
  wtProjIdRef.current = wtProjId;
  const wtApproveInFlightRef = useRef<string | null>(null);
  const wtApproveSeqRef = useRef(0);
  const wtInspectSeqRef = useRef(0);
  const refreshModelsInFlightRef = useRef(false);
  const refreshModelsSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRefreshModels = useCallback(
    async (key: string, hostId?: string | null, harness?: HarnessKind) => {
      if (refreshModelsInFlightRef.current) return;
      const reqSeq = ++refreshModelsSeqRef.current;
      refreshModelsInFlightRef.current = true;
      setCatalogError(null);
      setRefreshingCatalogKey(key);
      try {
        if (hostId === undefined && harness === undefined) {
          await onRefreshModels();
        } else {
          await onRefreshModels(hostId, harness);
        }
      } catch (err) {
        if (mountedRef.current && refreshModelsSeqRef.current === reqSeq) {
          setCatalogError(formatUiError(err, '刷新宿主机模型目录失败，请确认宿主机在线后重试'));
        }
      } finally {
        if (refreshModelsSeqRef.current === reqSeq) {
          refreshModelsInFlightRef.current = false;
          if (mountedRef.current) {
            setRefreshingCatalogKey((cur) => (cur === key ? null : cur));
          }
        }
      }
    },
    [onRefreshModels],
  );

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

  const handleBackDismiss = useCallback(() => {
    if (hasUnsavedChanges) {
      requestClose();
      return false;
    }
    onClose();
    return true;
  }, [hasUnsavedChanges, requestClose, onClose]);

  useBackDismiss(open, handleBackDismiss, 'settings-modal');

  // Reset subtab & ephemeral state when reopening modal or changing deep-link tab
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      wtInspectSeqRef.current += 1;
      wtApproveSeqRef.current += 1;
      setWtMsg(null);
      setProjPermMsg(null);
      setProjPermSavingId(null);
      setWtApprovingProjId(null);
      wtApproveInFlightRef.current = null;
      setWtBusy(false);
      refreshModelsSeqRef.current += 1;
      setCatalogError(null);
      setRefreshingCatalogKey(null);
      refreshModelsInFlightRef.current = false;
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

  // Ref-counted mobile body scroll lock while SettingsModal is open
  useEffect(() => {
    if (!open) return;
    return acquireModelSheetBodyLock();
  }, [open]);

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
  }, [open, activePrimaryMenu, modelsSubTab, hostsSubTab, appearanceSubTab]);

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
            '.cc-code-block',
            '.cc-set-b2-rail',
            '.v3-settings-nav',
            '.v3-settings-content',
          ],
          horizontalScrollSelectors: isMobileTouch
            ? ['.cc-code-block', '.cc-settings-subtabs']
            : ['.cc-code-block', '.v3-settings-nav', '.cc-settings-subtabs'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open, isMobileTouch]);

  // Unified accessible modal focus & capture-phase Escape lifecycle (yields to nested forms/modals/popovers)
  const handleModalEscape = useCallback(() => {
    if (cardRef.current?.querySelector('.v3-channel-form-card')) return;
    requestClose();
  }, [requestClose]);

  useModalFocus({
    open,
    containerRef: cardRef,
    onClose: handleModalEscape,
    initialFocusSelector: '.cc-settings-nav-item.active',
    trapTab: true,
    handleEscape: true,
    restoreFocus: true,
  });

  const realProjects = useMemo(
    () => projects.filter((p) => !isScratchChatProject(p)),
    [projects],
  );
  const realProjectIdsKey = useMemo(
    () => realProjects.map((p) => p.id).join(','),
    [realProjects],
  );

  useEffect(() => {
    if (!open || activePrimaryMenu !== 'hosts') {
      wtInspectSeqRef.current += 1;
      setWtBusy(false);
      return;
    }
    const pid = wtProjId && realProjects.some((p) => p.id === wtProjId) ? wtProjId : (realProjects[0]?.id ?? '');
    if (pid !== wtProjId) {
      wtInspectSeqRef.current += 1;
      wtApproveSeqRef.current += 1;
      wtApproveInFlightRef.current = null;
      setWtProjId(pid);
      setWtConfig(null);
      setWtError(null);
      setWtMsg(null);
      setWtBusy(false);
      setWtApprovingProjId(null);
      return;
    }
    if (!pid) {
      wtInspectSeqRef.current += 1;
      setWtConfig(null);
      setWtError(null);
      setWtMsg(null);
      setWtBusy(false);
      return;
    }
    const reqSeq = ++wtInspectSeqRef.current;
    setWtBusy(true);
    setWtError(null);
    projectsApi
      .inspectWorktreeConfig(pid)
      .then((res) => {
        if (mountedRef.current && wtInspectSeqRef.current === reqSeq) {
          setWtConfig(res);
        }
      })
      .catch((err) => {
        if (mountedRef.current && wtInspectSeqRef.current === reqSeq) {
          setWtConfig(null);
          setWtError(formatUiError(err, '探测 Worktree 配置失败（请确认宿主机在线）'));
        }
      })
      .finally(() => {
        if (mountedRef.current && wtInspectSeqRef.current === reqSeq) {
          setWtBusy(false);
        }
      });
    return () => {
      wtInspectSeqRef.current += 1;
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
    orientation: 'vertical' | 'horizontal' | 'both',
    activateOnFocus = true,
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const isPrev =
      orientation === 'vertical'
        ? e.key === 'ArrowUp'
        : orientation === 'horizontal'
          ? e.key === 'ArrowLeft'
          : e.key === 'ArrowUp' || e.key === 'ArrowLeft';
    const isNext =
      orientation === 'vertical'
        ? e.key === 'ArrowDown'
        : orientation === 'horizontal'
          ? e.key === 'ArrowRight'
          : e.key === 'ArrowDown' || e.key === 'ArrowRight';
    if (!isPrev && !isNext && e.key !== 'Home' && e.key !== 'End') return;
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
          : (curIdx + (isNext ? 1 : -1) + buttons.length) % buttons.length;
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
      className="v3-modal-backdrop v3-settings-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div ref={cardRef} tabIndex={-1} className="v3-modal-card wide cc-set-modal">
        <div className="v3-modal-head">
          <h2 className="cc-set-head-title">设置中心</h2>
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
                'both',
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
                        <>
                          <span
                            className={`cc-set-nav-count mono${
                              item.badgeTone === 'warn' ? ' is-warn' : ''
                            }`}
                          >
                            {item.badge}
                          </span>
                          {item.badgeTone === 'warn' && (
                            <span className="cc-set-nav-warn-dot" aria-hidden="true" />
                          )}
                        </>
                      )}
                    </span>
                    <span className="cc-settings-nav-sub cc-sr-only">{item.sub}</span>
                  </span>
                </button>
              );
            })}
          </nav>

          <div ref={contentRef} className="v3-settings-content">
            <ErrorBoundary resetKey={activePrimaryMenu} scopeLabel="设置面板">
              {activePrimaryMenu === 'hosts' && (
                <div className="cc-set-b2-pane">
                  {/* Plan B: 3-Subtab Symmetric Toolbar + Unique Primary CTA */}
                  <div className="cc-set-toolbar">
                    <div
                      ref={hostsSubtabsRef}
                      className="cc-settings-subtabs"
                      role="tablist"
                      aria-label="宿主机与连接子页面"
                      onKeyDown={(e) =>
                        handleRovingNavKeyDown(e, hostsSubtabsRef.current, '.cc-settings-subtab', 'horizontal', true)
                      }
                    >
                      <button
                        type="button"
                        role="tab"
                        id="cc-hosts-tab-devices"
                        aria-selected={hostsSubTab === 'devices'}
                        aria-controls="cc-hosts-panel-devices"
                        tabIndex={hostsSubTab === 'devices' ? 0 : -1}
                        className={`cc-settings-subtab${hostsSubTab === 'devices' ? ' active' : ''}`}
                        onClick={() => setHostsSubTab('devices')}
                      >
                        <span>
                          设备与连接<span className="cc-sr-only"> · 主机配对与设备令牌</span>
                        </span>
                        <span className="cc-set-subtab-num mono">{hosts.length}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        id="cc-hosts-tab-prefs"
                        aria-selected={hostsSubTab === 'prefs'}
                        aria-controls="cc-hosts-panel-prefs"
                        tabIndex={hostsSubTab === 'prefs' ? 0 : -1}
                        className={`cc-settings-subtab${hostsSubTab === 'prefs' ? ' active' : ''}`}
                        onClick={() => setHostsSubTab('prefs')}
                      >
                        <span>权限与免打扰</span>
                        {pageDirty && !hostsPairingActive && (
                          <span className="cc-set-subtab-num is-warn mono">未存</span>
                        )}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        id="cc-hosts-tab-worktree"
                        aria-selected={hostsSubTab === 'worktree'}
                        aria-expanded={hostsSubTab === 'worktree' && wtAdvancedOpen}
                        aria-controls="cc-settings-worktree-panel"
                        tabIndex={hostsSubTab === 'worktree' ? 0 : -1}
                        className={`cc-settings-subtab cc-settings-disclosure-head${hostsSubTab === 'worktree' ? ' active' : ''}`}
                        onClick={() => {
                          setWtAdvancedOpen(true);
                          setHostsSubTab('worktree');
                        }}
                      >
                        <span>
                          Worktree 门禁
                          <span className="cc-sr-only"> · 高级：项目 Worktree 配置与 Setup 哈希门禁</span>
                        </span>
                        {hasPendingWorktreeApproval ? (
                          <span className="cc-set-subtab-num is-warn mono">待审</span>
                        ) : (
                          <span className="cc-set-subtab-num mono">{realProjects.length}</span>
                        )}
                      </button>
                    </div>

                    <div className="cc-set-toolbar-actions" hidden={hostsSubTab !== 'devices'}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={hostsRefreshing}
                        onClick={async () => {
                          if (hostsRefreshing) return;
                          setHostsRefreshing(true);
                          try {
                            await onRefreshHosts();
                            onToast?.('宿主机列表已刷新');
                          } finally {
                            if (mountedRef.current) setHostsRefreshing(false);
                          }
                        }}
                      >
                        <RefreshIcon size={12} className={hostsRefreshing ? 'v3-spin-icon' : ''} />{' '}
                        {hostsRefreshing ? '刷新中…' : '刷新'}
                      </Button>
                      {hosts.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          className="cc-set-b2-pair-toggle"
                          variant={hostsPairingOpen ? 'default' : 'primary'}
                          onClick={() => setHostsPairingOpen((v) => !v)}
                        >
                          <PlusIcon size={12} />{' '}
                          {hostsPairingOpen
                            ? '收起配对'
                            : hostsPairingActive
                              ? '配对新主机（有活跃码）'
                              : '配对新主机'}
                        </Button>
                      )}
                    </div>
                  </div>

                  <SettingsPage
                    user={user}
                    hosts={hosts}
                    section="hosts"
                    embedded
                    hostsSubTab={hostsSubTab}
                    pairingOpenExternal={hostsPairingOpen}
                    onPairingOpenChange={setHostsPairingOpen}
                    onPairingActiveChange={setHostsPairingActive}
                    wsBar={
                      <div className="cc-set-b2-ws-bar">
                        <div className="cc-set-b2-ws-lead">
                          <span
                            className={`cc-set-sig ${
                              wsSnapshot.phase === 'connected'
                                ? 'is-ok'
                                : wsSnapshot.degraded || wsSnapshot.phase === 'offline'
                                  ? 'is-alert'
                                  : 'is-warn'
                            }`}
                            aria-hidden="true"
                          >
                            {wsSnapshot.phase === 'connected'
                              ? '●'
                              : wsSnapshot.degraded || wsSnapshot.phase === 'offline'
                                ? '!'
                                : '▲'}
                          </span>
                          <span className="mono">
                            WS {PHASE_LABEL[wsSnapshot.phase]}
                            {wsSnapshot.rttMs != null ? ` · ${wsSnapshot.rttMs}ms` : ''}
                          </span>
                        </div>
                        <div className="cc-set-b2-ws-actions">
                          <button
                            type="button"
                            className="cc-set-act-btn"
                            disabled={wsSnapshot.phase === 'probing'}
                            title="发送实时心跳探测当前 WebSocket 通道是否健康"
                            onClick={onProbeWs}
                          >
                            {wsSnapshot.phase === 'probing' ? '探活中…' : '探活'}
                          </button>
                          <button
                            type="button"
                            className="cc-set-act-btn"
                            title="立即断开并重建云端 WebSocket 实时通道"
                            onClick={onForceReconnectWs}
                          >
                            重连
                          </button>
                        </div>
                      </div>
                    }
                    onRefreshHosts={onRefreshHosts}
                    onUserUpdated={onUserUpdated}
                    onDirtyChange={setPageDirty}
                    onToast={onToast}
                  />

                  {wtAdvancedOpen && (
                    <section
                      id="cc-settings-worktree-panel"
                      role="tabpanel"
                      aria-labelledby="cc-hosts-tab-worktree"
                      hidden={hostsSubTab !== 'worktree'}
                      className="cc-set-dir-surface cc-set-b2-wt-panel"
                    >
                      <div className="cc-set-b2-wt-head">
                        <h3 className="cc-set-section-title" style={{ fontSize: 15 }}>
                          项目 Worktree 配置与 Setup 哈希门禁
                        </h3>
                        <span className="cc-set-section-sub">
                          按项目覆盖默认本地权限，自动检测 cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude（脚本变更 1 字节需重新审批）
                        </span>
                      </div>

                      <div className="cc-set-b2-wt-body">
                        <div className="cc-set-b2-prefs-grid">
                          <div className="cc-set-b2-field">
                            <span className="cc-set-b2-label">选择要检查配置的项目</span>
                            <StudioSelect
                              disabled={realProjects.length === 0}
                              value={wtProjId}
                              onChange={(val) => {
                                if (val === wtProjId) return;
                                wtInspectSeqRef.current += 1;
                                wtApproveSeqRef.current += 1;
                                wtApproveInFlightRef.current = null;
                                setWtProjId(val);
                                setWtConfig(null);
                                setWtError(null);
                                setWtMsg(null);
                                setProjPermMsg(null);
                                setWtBusy(false);
                                setWtApprovingProjId(null);
                              }}
                              ariaLabel="选择要检查配置的项目"
                              placeholder="暂无已登记项目"
                              options={realProjects.map((p) => ({ value: p.id, label: p.name }))}
                            />
                            <span className="cc-set-section-sub">
                              自动挂载共享忽略目录，私有复制文件受 2 GiB / 50k 上限保护。
                            </span>
                          </div>

                          {wtProjId && (() => {
                            const selectedWtProj = realProjects.find((p) => p.id === wtProjId) ?? null;
                            const globalPermLabel = getLocalPermissionLabel(
                              user.preferences?.defaultPermissionLevel,
                            );
                            return (
                              <div className="cc-set-b2-field">
                                <span className="cc-set-b2-label">项目默认本地权限</span>
                                <StudioSelect
                                  disabled={!selectedWtProj || projPermSavingId === wtProjId}
                                  value={selectedWtProj?.defaultPermissionLevel ?? ''}
                                  ariaLabel="设置项目默认本地权限"
                                  options={[
                                    {
                                      value: '',
                                      label: `跟随全局设置（${globalPermLabel}）`,
                                    },
                                    ...LOCAL_PERMISSION_MENU_ORDER.map((lvl) => ({
                                      value: lvl,
                                      label: LOCAL_PERMISSION_META[lvl].label,
                                    })),
                                  ]}
                                  onChange={async (val) => {
                                    if (!selectedWtProj || projPermSavingId === wtProjId) return;
                                    const nextPerm = val ? (val as PermissionLevel) : null;
                                    if ((selectedWtProj.defaultPermissionLevel ?? null) === nextPerm) return;
                                    const reqProjId = selectedWtProj.id;
                                    setProjPermSavingId(reqProjId);
                                    setProjPermMsg(null);
                                    try {
                                      await projectsApi.update(reqProjId, {
                                        defaultPermissionLevel: nextPerm,
                                      });
                                      const nextProject: ProjectItem = {
                                        ...selectedWtProj,
                                        defaultPermissionLevel: nextPerm,
                                      };
                                      onProjectUpdated?.(nextProject);
                                      if (!mountedRef.current || wtProjIdRef.current !== reqProjId) return;
                                      const msgText = nextPerm
                                        ? `已将项目「${nextProject.name}」默认本地权限设为「${getLocalPermissionLabel(nextPerm)}」`
                                        : `项目「${nextProject.name}」已恢复跟随全局默认本地权限（${globalPermLabel}）`;
                                      setProjPermMsg({ tone: 'green', text: msgText });
                                      onToast?.(msgText);
                                    } catch (err) {
                                      if (!mountedRef.current || wtProjIdRef.current !== reqProjId) return;
                                      setProjPermMsg({
                                        tone: 'error',
                                        text: formatUiError(err, '更新项目默认本地权限失败'),
                                      });
                                    } finally {
                                      if (mountedRef.current) {
                                        setProjPermSavingId((cur) => (cur === reqProjId ? null : cur));
                                      }
                                    }
                                  }}
                                />
                                <span className="cc-set-section-sub">
                                  覆盖该项目新建会话的默认本地权限；未单独设置时跟随全局设置（当前全局：{globalPermLabel}）。
                                </span>
                                {projPermMsg && (
                                  <div
                                    role={projPermMsg.tone === 'error' ? 'alert' : 'status'}
                                    style={{
                                      fontSize: 11.5,
                                      color: projPermMsg.tone === 'error' ? 'var(--signal-alert)' : 'var(--signal-live)',
                                    }}
                                  >
                                    {projPermMsg.text}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>

                        {wtProjId && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                            {wtBusy ? (
                              <span className="cc-set-section-sub">
                                正在从宿主机探测 Worktree 配置…
                              </span>
                            ) : wtConfig ? (
                              <>
                                <div className="cc-set-b2-wt-kv-row">
                                  <span className="cc-set-section-sub">命中配置源：</span>
                                  <span className="mono">
                                    {wtConfig.configSource || '（未配置，使用默认干净 Worktree）'}
                                  </span>
                                  {(wtConfig.sharedDirectories ?? []).length > 0 && (
                                    <>
                                      <span className="cc-set-section-sub">· 共享目录：</span>
                                      <span className="mono">
                                        {(wtConfig.sharedDirectories ?? []).join(', ')}
                                      </span>
                                    </>
                                  )}
                                  {(wtConfig.includePatterns ?? []).length > 0 && (
                                    <>
                                      <span className="cc-set-section-sub">· 私有复制 (.worktreeinclude)：</span>
                                      <span className="mono">
                                        {(wtConfig.includePatterns ?? []).join(', ')}
                                      </span>
                                    </>
                                  )}
                                </div>
                                {(wtConfig.setupCommands ?? []).length > 0 && (
                                  <div className="cc-set-b2-wt-approval-bar">
                                    <div style={{ minWidth: 0, flex: '1 1 220px', display: 'flex', flexDirection: 'column', gap: 3 }}>
                                      <code className="mono" style={{ fontSize: 12, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                                        {(wtConfig.setupCommands ?? []).join(' && ')}
                                      </code>
                                      <span
                                        className={`mono cc-wt-setup-status cc-set-status-word ${
                                          wtConfig.setupApproved ? 'is-approved is-ok' : 'is-pending is-warn'
                                        }`}
                                      >
                                        SHA-256 {(wtConfig.setupHash || '').slice(0, 14)}… ·{' '}
                                        {wtConfig.setupApproved ? '已批准' : '待人工批准'}
                                      </span>
                                    </div>
                                    {!wtConfig.setupApproved && wtConfig.setupHash && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        disabled={wtApprovingProjId === wtProjId}
                                        onClick={async () => {
                                          const reqProjId = wtProjId;
                                          const reqHash = wtConfig.setupHash!;
                                          if (wtApproveInFlightRef.current === reqProjId) return;
                                          const approveSeq = ++wtApproveSeqRef.current;
                                          wtApproveInFlightRef.current = reqProjId;
                                          setWtApprovingProjId(reqProjId);
                                          setWtMsg(null);
                                          try {
                                            const updated = await projectsApi.approveWorktreeSetup(
                                              reqProjId,
                                              reqHash,
                                            );
                                            if (
                                              !mountedRef.current ||
                                              wtProjIdRef.current !== reqProjId ||
                                              wtApproveSeqRef.current !== approveSeq
                                            ) {
                                              return;
                                            }
                                            wtInspectSeqRef.current += 1;
                                            setWtBusy(false);
                                            setWtError(null);
                                            setWtConfig(updated);
                                            const okText =
                                              '已记录该 SHA-256 哈希审批，后续新建 Worktree 将自动执行';
                                            setWtMsg({ tone: 'green', text: okText });
                                            onToast?.('已批准该 Worktree Setup 脚本哈希');
                                          } catch (err) {
                                            if (
                                              !mountedRef.current ||
                                              wtProjIdRef.current !== reqProjId ||
                                              wtApproveSeqRef.current !== approveSeq
                                            ) {
                                              return;
                                            }
                                            setWtMsg({
                                              tone: 'error',
                                              text: formatUiError(err, '审批失败'),
                                            });
                                          } finally {
                                            if (
                                              wtApproveSeqRef.current === approveSeq &&
                                              wtApproveInFlightRef.current === reqProjId
                                            ) {
                                              wtApproveInFlightRef.current = null;
                                            }
                                            if (mountedRef.current && wtApproveSeqRef.current === approveSeq) {
                                              setWtApprovingProjId((cur) => (cur === reqProjId ? null : cur));
                                            }
                                          }
                                        }}
                                      >
                                        {wtApprovingProjId === wtProjId ? '审批中…' : '批准此脚本哈希'}
                                      </Button>
                                    )}
                                  </div>
                                )}
                                {wtMsg && (
                                  <div
                                    role={wtMsg.tone === 'error' ? 'alert' : 'status'}
                                    style={{
                                      fontSize: 11.5,
                                      color: wtMsg.tone === 'error' ? 'var(--signal-alert)' : 'var(--signal-live)',
                                    }}
                                  >
                                    {wtMsg.text}
                                  </div>
                                )}
                              </>
                            ) : wtError ? (
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', flexWrap: 'wrap' }}>
                                <span style={{ fontSize: 12, color: 'var(--signal-alert)' }} role="alert">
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
                              <span className="cc-set-section-sub">暂无配置数据</span>
                            )}
                          </div>
                        )}
                      </div>
                    </section>
                  )}
                </div>
              )}

              {activePrimaryMenu === 'models' && (
                <div className="v3-settings-models-pane cc-set-models-pane">
                  <div className="cc-set-toolbar">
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
                        <span className="cc-set-subtab-num mono">{modelChannels.length}</span>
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
                          <span className="cc-set-subtab-num is-warn mono">{quotaWarnCount}</span>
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
                        <span className="cc-set-subtab-num mono">{modelCatalogs.length}</span>
                      </button>
                    </div>

                    {modelsSubTab === 'catalogs' && (
                      <div className="cc-set-toolbar-actions">
                        <DisabledHint
                          disabled={onlineHostCount === 0}
                          reason="当前无在线宿主机，重连后可刷新实时模型目录"
                        >
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={modelsRefreshing || refreshingCatalogKey !== null || onlineHostCount === 0}
                            onClick={() => void runRefreshModels('all')}
                          >
                            <RefreshIcon size={12} className={modelsRefreshing || refreshingCatalogKey === 'all' ? 'v3-spin-icon' : ''} />{' '}
                            {modelsRefreshing || refreshingCatalogKey === 'all' ? (
                              '刷新中…'
                            ) : (
                              <span>
                                刷新<span className="cc-sr-only">全部主机</span>模型
                              </span>
                            )}
                          </Button>
                        </DisabledHint>
                      </div>
                    )}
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

                  {modelsSubTab === 'catalogs' && (() => {
                    const q = catalogQuery.trim().toLowerCase();
                    const filteredCats = q
                      ? modelCatalogs.filter((cat) => {
                          const hName = hosts.find((h) => h.id === cat.hostId)?.name ?? cat.hostId;
                          return (
                            hName.toLowerCase().includes(q) ||
                            cat.harness.toLowerCase().includes(q) ||
                            cat.models.some((m) => m.id.toLowerCase().includes(q))
                          );
                        })
                      : modelCatalogs;
                    const visibleCats = filteredCats.slice(0, catalogVisibleCount);
                    const remainingCats = filteredCats.length - visibleCats.length;

                    return (
                      <div
                        id="cc-models-panel-catalogs"
                        role="tabpanel"
                        aria-labelledby="cc-models-tab-catalogs"
                        className="cc-set-section-stack"
                      >
                        {modelCatalogs.length >= 4 && (
                          <div className="cc-set-filter-bar">
                            <input
                              className="cc-set-search-input"
                              aria-label="筛选主机模型目录"
                              placeholder={`搜索 ${modelCatalogs.length} 组目录（主机名、引擎或模型 ID）…`}
                              value={catalogQuery}
                              onChange={(e) => {
                                setCatalogQuery(e.target.value);
                                setCatalogVisibleCount(10);
                              }}
                            />
                            {catalogQuery.trim() ? (
                              <button
                                type="button"
                                className="cc-set-act-btn"
                                onClick={() => {
                                  setCatalogQuery('');
                                  setCatalogVisibleCount(10);
                                }}
                              >
                                重置筛选
                              </button>
                            ) : (
                              <span className="cc-set-count-meta mono" aria-live="polite">
                                {filteredCats.length} 组
                              </span>
                            )}
                          </div>
                        )}

                        {catalogError && (
                          <Banner tone="error" onDismiss={() => setCatalogError(null)}>
                            {catalogError}
                          </Banner>
                        )}

                        <div className="cc-set-dir-surface">
                          {modelCatalogs.length === 0 ? (
                            <div className="cc-set-dir-row">
                              <span className="cc-set-dir-meta">
                                暂未收到实时模型目录，请确保宿主机在线后点击上方「刷新模型」。
                              </span>
                            </div>
                          ) : filteredCats.length === 0 ? (
                            <div className="cc-set-dir-row">
                              <span className="cc-set-dir-meta">
                                未找到匹配「{catalogQuery.trim()}」的主机模型目录。
                              </span>
                            </div>
                          ) : (
                            visibleCats.map((cat) => {
                              const key = `${cat.hostId}:${cat.harness}`;
                              const hostObj = hosts.find((h) => h.id === cat.hostId);
                              const hostName = hostObj?.name ?? cat.hostId;
                              const isExpanded = Boolean(expandedCatalogKeys[key]);
                              const updatedTime = formatCatalogUpdatedAt(cat.updatedAt);
                              const rowRefreshing = refreshingCatalogKey === key || refreshingCatalogKey === 'all';
                              const hostOffline = Boolean(hostObj && !hostObj.online);
                              const hasErr = Boolean(cat.error);
                              const diag = hasErr ? summarizeSettingsDiagnostic(cat.error) : null;
                              const previewText =
                                cat.models.length > 0
                                  ? `${cat.models.slice(0, 3).map((m) => m.id).join(' · ')}${cat.models.length > 3 ? ` 等 ${cat.models.length} 个模型` : ''}`
                                  : diag?.headline || '未检测到可用模型';
                              const legacyExtraCount = cat.models.length > 14 ? cat.models.length - 14 : 0;

                              return (
                                <div key={key} className="cc-set-dir-row cc-catalog-row">
                                  <div className="cc-set-dir-row-top">
                                    <div className="cc-set-dir-lead">
                                      <span
                                        className={`cc-set-sig ${hasErr ? 'is-alert' : hostOffline ? 'is-soft' : 'is-ok'}`}
                                        aria-hidden="true"
                                      >
                                        {hasErr ? '!' : hostOffline ? '○' : '●'}
                                      </span>
                                      <div className="cc-set-dir-body">
                                        <div className="cc-set-dir-title-line">
                                          <span className="cc-set-dir-title">
                                            {SETTINGS_HARNESS_LABELS[cat.harness] ?? cat.harness.toUpperCase()} · <span className="mono">{hostName}</span>
                                          </span>
                                          <span className="cc-set-dir-meta-num mono">
                                            {cat.models.length > 0 ? `${cat.models.length} 模型` : '无模型'}
                                            {updatedTime ? ` · ${updatedTime}` : ''}
                                          </span>
                                        </div>
                                        <div className="cc-set-catalog-preview mono">
                                          {previewText}
                                        </div>
                                      </div>
                                    </div>
                                    <div className="cc-set-row-actions">
                                      {cat.models.length > 3 && (
                                        <button
                                          type="button"
                                          className="cc-set-act-btn cc-catalog-more-btn"
                                          aria-expanded={isExpanded}
                                          aria-label={
                                            !isExpanded && legacyExtraCount > 0
                                              ? `+${legacyExtraCount} 展开全部`
                                              : undefined
                                          }
                                          onClick={() =>
                                            setExpandedCatalogKeys((prev) => ({
                                              ...prev,
                                              [key]: !prev[key],
                                            }))
                                          }
                                        >
                                          {isExpanded ? '收起' : `查看全部 (${cat.models.length})`}
                                        </button>
                                      )}
                                      <DisabledHint
                                        disabled={hostOffline}
                                        reason={`宿主机「${hostName}」当前离线，上线后可刷新 ${cat.harness} 模型目录`}
                                      >
                                        <button
                                          type="button"
                                          className="cc-mini-btn cc-set-act-btn"
                                          disabled={rowRefreshing || refreshingCatalogKey !== null || modelsRefreshing || hostOffline}
                                          title={hostOffline ? undefined : `单独刷新 ${hostName} 的 ${cat.harness} 模型目录`}
                                          onClick={() => void runRefreshModels(key, cat.hostId, cat.harness)}
                                        >
                                          <RefreshIcon size={11} className={rowRefreshing ? 'v3-spin-icon' : ''} />{' '}
                                          {rowRefreshing ? '刷新中…' : '刷新'}
                                        </button>
                                      </DisabledHint>
                                    </div>
                                  </div>

                                  {isExpanded && cat.models.length > 0 && (
                                    <div className="cc-set-details-inline">
                                      <div className="cc-set-details-body">
                                        <div className="cc-set-catalog-grid">
                                          {cat.models.map((m) => (
                                            <div key={m.id} className="cc-set-catalog-item mono">
                                              {m.id}
                                            </div>
                                          ))}
                                        </div>
                                      </div>
                                    </div>
                                  )}

                                  {diag?.hasRawPayload && diag.raw && (
                                    <details className="cc-set-details-inline" data-visual-diagnostic="1">
                                      <summary>查看原始诊断</summary>
                                      <div className="cc-set-details-body">
                                        <pre className="cc-set-diag-raw mono">{diag.raw}</pre>
                                      </div>
                                    </details>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>

                        {remainingCats > 0 && (
                          <div className="cc-set-pager">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => setCatalogVisibleCount((c) => c + 10)}
                            >
                              显示更多（剩余 {remainingCats} 组）
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}

              {activePrimaryMenu === 'security' && (
                <SettingsPage
                  user={user}
                  hosts={hosts}
                  section="security"
                  embedded
                  initialSecuritySubTab={initialSecuritySubTab}
                  onRefreshHosts={onRefreshHosts}
                  onUserUpdated={onUserUpdated}
                  onLogout={onLogout}
                  onToast={onToast}
                />
              )}

              {activePrimaryMenu === 'appearance' &&
                (() => {
                  const activePresetDef = getThemePresetDefinition(themePreset);
                  return (
                    <div className="cc-set-b3-pane">
                      {/* Hybrid (A+B): Plan B Symmetric 2-Subtab Toolbar + Persistent Day/Night Segmented Toggle */}
                      <div className="cc-set-toolbar">
                        <div
                          ref={appearanceSubtabsRef}
                          className="cc-settings-subtabs"
                          role="tablist"
                          aria-label="外观与偏好子页面"
                          onKeyDown={(e) =>
                            handleRovingNavKeyDown(e, appearanceSubtabsRef.current, '.cc-settings-subtab', 'horizontal', true)
                          }
                        >
                          <button
                            type="button"
                            role="tab"
                            id="cc-appearance-tab-theme"
                            aria-selected={appearanceSubTab === 'theme'}
                            aria-controls="cc-appearance-panel-theme"
                            tabIndex={appearanceSubTab === 'theme' ? 0 : -1}
                            className={`cc-settings-subtab${appearanceSubTab === 'theme' ? ' active' : ''}`}
                            onClick={() => setAppearanceSubTab('theme')}
                          >
                            <span>主题与快捷键</span>
                          </button>
                          <button
                            type="button"
                            role="tab"
                            id="cc-appearance-tab-pwa"
                            aria-selected={appearanceSubTab === 'pwa'}
                            aria-expanded={appearanceSubTab === 'pwa' && pwaGuideOpen}
                            aria-controls="cc-settings-pwa-panel"
                            tabIndex={appearanceSubTab === 'pwa' ? 0 : -1}
                            className={`cc-settings-subtab cc-settings-disclosure-head${appearanceSubTab === 'pwa' ? ' active' : ''}`}
                            onClick={() => {
                              setPwaGuideOpen(true);
                              setAppearanceSubTab('pwa');
                            }}
                          >
                            <span>
                              安装为应用 (PWA)
                              <span className="cc-sr-only"> · 安装为手机 / 桌面应用（PWA 主屏幕）</span>
                            </span>
                          </button>
                        </div>

                        <div
                          className="v3-segmented cc-theme-mode-seg cc-set-b3-mode-seg"
                          role="group"
                          aria-label="日夜明暗切换"
                        >
                          <button
                            type="button"
                            aria-pressed={theme === 'light'}
                            className={theme === 'light' ? 'active' : ''}
                            onClick={() => {
                              if (theme !== 'light') onToggleTheme();
                            }}
                          >
                            <SunIcon size={13} />
                            <span>
                              浅色<span className="cc-set-b3-mode-sub"> · {activePresetDef.lightLabel}</span>
                            </span>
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
                            <span>
                              深色<span className="cc-set-b3-mode-sub"> · {activePresetDef.darkLabel}</span>
                            </span>
                          </button>
                        </div>
                      </div>

                      {/* Sub-tab 1: Plan A 3-Column Miniature UI Canvas Theme Cards + Flattened Shortcuts */}
                      <div
                        role="tabpanel"
                        id="cc-appearance-panel-theme"
                        aria-labelledby="cc-appearance-tab-theme"
                        className="cc-set-b3-tabpanel"
                        hidden={appearanceSubTab !== 'theme'}
                      >
                        <div
                          ref={themeGridRef}
                          className="v6-theme-grid cc-set-b3-theme-grid"
                          role="radiogroup"
                          aria-label="选择视觉主题风格"
                          onKeyDown={(e) =>
                            handleRovingNavKeyDown(e, themeGridRef.current, '.v6-theme-card', 'both')
                          }
                        >
                          {THEME_PRESETS.map((preset) => {
                            const isActive = preset.id === activePresetDef.id;
                            const sw = theme === 'light' ? preset.swatches.light : preset.swatches.dark;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                role="radio"
                                tabIndex={isActive ? 0 : -1}
                                aria-checked={isActive}
                                className={`v6-theme-card cc-set-b3-theme-card ${isActive ? 'active' : ''}`}
                                onClick={() => onSelectThemePreset?.(preset.id)}
                              >
                                <div className="cc-set-b3-mini-canvas" aria-hidden="true">
                                  <div className="cc-set-b3-mini-rail" style={{ background: sw[0] }}>
                                    <span className="cc-set-b3-mini-bar" style={{ background: sw[2] }} />
                                    <span className="cc-set-b3-mini-bar is-short" style={{ background: sw[3] }} />
                                    <span className="cc-set-b3-mini-bar is-short" style={{ background: sw[3] }} />
                                  </div>
                                  <div className="cc-set-b3-mini-main" style={{ background: sw[1] }}>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                      <span
                                        className="cc-set-b3-mini-bar"
                                        style={{ background: sw[3], width: '74%' }}
                                      />
                                      <span className="cc-set-b3-mini-bar is-short" style={{ background: sw[3] }} />
                                    </div>
                                    <span className="cc-set-b3-mini-pill" style={{ background: sw[2] }} />
                                  </div>
                                </div>

                                <div className="cc-set-b3-card-head">
                                  <span className="cc-set-b3-card-name">
                                    {preset.name}
                                    <span className="cc-sr-only">{preset.englishName}</span>
                                  </span>
                                  {isActive && (
                                    <span className="v6-theme-active-badge">
                                      <CheckIcon size={12} /> 使用中
                                    </span>
                                  )}
                                </div>

                                <div className="cc-set-b3-card-desc">{preset.tagline}</div>

                                <div className="cc-set-b3-swatch-row" aria-hidden="true">
                                  <span>
                                    {preset.lightLabel} / {preset.darkLabel}
                                  </span>
                                  <span className="cc-set-b3-dots">
                                    <span className="cc-set-b3-dot" style={{ background: preset.swatches.light[1] }} />
                                    <span className="cc-set-b3-dot" style={{ background: preset.swatches.light[2] }} />
                                    <span className="cc-set-b3-dot" style={{ background: preset.swatches.dark[1] }} />
                                    <span className="cc-set-b3-dot" style={{ background: preset.swatches.dark[2] }} />
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>

                        <div className="v3-kbd-only cc-set-section-stack" style={{ gap: 8 }}>
                          <div className="cc-set-section-head">
                            <h3 className="cc-set-section-title" style={{ fontSize: 14 }}>
                              高频全局快捷键
                            </h3>
                            {onOpenShortcutsHelp && (
                              <button
                                type="button"
                                className="cc-set-act-btn"
                                onClick={onOpenShortcutsHelp}
                              >
                                查看完整快捷键表 ({formatShortcutForOs('⌘/')})
                              </button>
                            )}
                          </div>
                          <div className="cc-set-b3-kbd-surface">
                            {SHORTCUT_ITEMS.map((sc) => (
                              <div key={sc.kbd} className="cc-set-b3-kbd-cell">
                                <div className="cc-set-b3-kbd-copy">
                                  <span className="cc-set-b3-kbd-title">{sc.title}</span>
                                  <span className="cc-set-b3-kbd-desc">{sc.desc}</span>
                                </div>
                                <span className="cc-set-b3-kbd-chip mono">
                                  {formatShortcutForOs(sc.kbd)}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* Sub-tab 2: Direct Flattened PWA Install Guide (Preserves lazy-mount aria-controls contract) */}
                      {pwaGuideOpen && (
                        <section
                          id="cc-settings-pwa-panel"
                          role="tabpanel"
                          aria-labelledby="cc-appearance-tab-pwa"
                          hidden={appearanceSubTab !== 'pwa'}
                          className="cc-set-b3-pwa-panel"
                        >
                          <div className="cc-set-b3-pwa-head">
                            <h3 className="cc-set-section-title" style={{ fontSize: 15 }}>
                              安装为手机 / 桌面独立应用 (PWA)
                            </h3>
                            <span className="cc-set-section-sub">
                              {isMobileTouch
                                ? '添加到主屏幕后可全屏无地址栏使用，支持手势与原生通知'
                                : `当前主题「${activePresetDef.name}」自动同步独立窗口状态栏配色`}
                            </span>
                          </div>
                          <div className="cc-set-b3-pwa-body">
                            <AddToHomeScreenGuide embedded />
                          </div>
                        </section>
                      )}
                    </div>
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
