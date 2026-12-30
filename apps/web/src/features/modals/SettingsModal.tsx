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
  const [modelsSubTab, setModelsSubTab] = useState<ModelsSubTab>(() =>
    tab === 'quotas' ? 'quotas' : 'channels',
  );
  const [expandedCatalogKeys, setExpandedCatalogKeys] = useState<Record<string, boolean>>({});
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
            '.cc-code-block',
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
                      aria-controls="cc-settings-worktree-panel"
                      onClick={() => setWtAdvancedOpen((v) => !v)}
                    >
                      <ChevronRightIcon
                        size={13}
                        className={`v3-chev-svg ${wtAdvancedOpen ? 'open' : ''}`}
                      />
                      <span className="cc-settings-disclosure-copy">
                        <strong>高级：项目 Worktree 配置与 Setup 哈希门禁</strong>
                        <span>
                          支持按项目覆盖默认本地权限，自动检测 cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude（脚本变更 1 字节需重新审批）
                        </span>
                      </span>
                      {hasPendingWorktreeApproval ? (
                        <span className="cc-settings-nav-badge is-warn">待审批</span>
                      ) : (() => {
                        const curWtProj = realProjects.find((p) => p.id === wtProjId);
                        return curWtProj?.defaultPermissionLevel ? (
                          <span className="v3-origin-tag mono">
                            项目默认：{getLocalPermissionLabel(curWtProj.defaultPermissionLevel)}
                          </span>
                        ) : (
                          <span className="v3-origin-tag mono">{realProjects.length} 项目</span>
                        );
                      })()}
                    </button>

                    {wtAdvancedOpen && (
                      <div id="cc-settings-worktree-panel" className="v3-settings-group" style={{ marginTop: 8 }}>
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
                        </div>
                        {wtProjId && (() => {
                          const selectedWtProj = realProjects.find((p) => p.id === wtProjId) ?? null;
                          const globalPermLabel = getLocalPermissionLabel(
                            user.preferences?.defaultPermissionLevel,
                          );
                          return (
                            <div className="v3-settings-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                              <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                                <div style={{ fontWeight: 500, color: 'var(--ink)' }}>
                                  项目默认本地权限
                                </div>
                                <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                                  覆盖该项目新建会话的默认本地权限；未单独设置时跟随全局设置（当前全局：{globalPermLabel}）。
                                </div>
                                {projPermMsg && (
                                  <div
                                    role={projPermMsg.tone === 'error' ? 'alert' : 'status'}
                                    style={{
                                      fontSize: 11.5,
                                      marginTop: 4,
                                      color: projPermMsg.tone === 'error' ? 'var(--red)' : 'var(--green)',
                                    }}
                                  >
                                    {projPermMsg.text}
                                  </div>
                                )}
                              </div>
                              <StudioSelect
                                variant="inline"
                                style={{ maxWidth: 220 }}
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
                            </div>
                          );
                        })()}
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
                                        className={`mono cc-wt-setup-status ${
                                          wtConfig.setupApproved ? 'is-approved' : 'is-pending'
                                        }`}
                                      >
                                        SHA-256 {(wtConfig.setupHash || '').slice(0, 14)}… ·{' '}
                                        {wtConfig.setupApproved ? '已批准' : '待人工批准'}
                                      </span>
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
                    <div
                      id="cc-models-panel-catalogs"
                      role="tabpanel"
                      aria-labelledby="cc-models-tab-catalogs"
                      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 10 }}
                    >
                      <div className="cc-embedded-action-bar">
                        <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                          {onlineHostCount === 0
                            ? '当前无在线宿主机，重连后可刷新实时模型目录'
                            : `来自各在线宿主机的实时可用模型目录（共 ${modelCatalogs.length} 条快照）`}
                        </span>
                        <DisabledHint
                          disabled={onlineHostCount === 0}
                          reason="当前无在线宿主机，重连后可刷新实时模型目录"
                        >
                          <Button
                            type="button"
                            size="sm"
                            disabled={modelsRefreshing || refreshingCatalogKey !== null || onlineHostCount === 0}
                            onClick={() => void runRefreshModels('all')}
                          >
                            <RefreshIcon size={12} className={modelsRefreshing || refreshingCatalogKey === 'all' ? 'v3-spin-icon' : ''} />{' '}
                            {modelsRefreshing || refreshingCatalogKey === 'all' ? '刷新中…' : '刷新全部主机模型'}
                          </Button>
                        </DisabledHint>
                      </div>
                      {catalogError && (
                        <Banner tone="error" onDismiss={() => setCatalogError(null)}>
                          {catalogError}
                        </Banner>
                      )}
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
                            const hostOffline = Boolean(hostObj && !hostObj.online);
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
                                    <DisabledHint
                                      disabled={hostOffline}
                                      reason={`宿主机「${hostName}」当前离线，上线后可刷新 ${cat.harness} 模型目录`}
                                    >
                                      <button
                                        type="button"
                                        className="cc-mini-btn"
                                        disabled={rowRefreshing || refreshingCatalogKey !== null || modelsRefreshing || hostOffline}
                                        title={hostOffline ? undefined : `单独刷新 ${hostName} 的 ${cat.harness} 模型目录`}
                                        onClick={() => void runRefreshModels(key, cat.hostId, cat.harness)}
                                      >
                                        <RefreshIcon size={11} className={rowRefreshing ? 'v3-spin-icon' : ''} />{' '}
                                        {rowRefreshing ? '刷新中…' : '刷新'}
                                      </button>
                                    </DisabledHint>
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
                              handleRovingNavKeyDown(e, themeGridRef.current, '.v6-theme-card', 'both')
                            }
                          >
                            {THEME_PRESETS.map((preset) => {
                              const isActive = preset.id === activePresetDef.id;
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
                          aria-controls="cc-settings-pwa-panel"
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
                          <div id="cc-settings-pwa-panel" style={{ marginTop: 8 }}>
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
