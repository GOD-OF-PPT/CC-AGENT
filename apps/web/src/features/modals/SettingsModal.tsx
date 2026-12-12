import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CloseIcon } from '../../components/ui/icons';
import { ErrorBoundary } from '../../components/ui/ErrorBoundary';
import { Button } from '../../components/ui/primitives';
import { attachBackdropTouchLock, useBackDismiss } from '../../lib/mobileTouch';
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
}

const PHASE_LABEL: Record<WsPhaseSnapshot['phase'], string> = {
  connected: '已连接',
  connecting: '正在建立连接…',
  probing: '前台探活中 (≤8s)…',
  reconnecting: '断线重连中…',
  offline: '当前离线',
};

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
}: SettingsModalProps) {
  const [wtProjId, setWtProjId] = useState<string>('');
  const [wtConfig, setWtConfig] = useState<WorktreeConfigInspectionItem | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtMsg, setWtMsg] = useState<string | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(open, onClose, 'settings-modal');

  useEffect(() => {
    if (!open || !backdropRef.current) return;
    return attachBackdropTouchLock(backdropRef.current);
  }, [open]);

  const realProjects = projects.filter((p) => !isScratchChatProject(p));

  useEffect(() => {
    if (!open || tab !== 'hosts') return;
    const pid = wtProjId && realProjects.some((p) => p.id === wtProjId) ? wtProjId : (realProjects[0]?.id ?? '');
    if (pid !== wtProjId) setWtProjId(pid);
    if (!pid) {
      setWtConfig(null);
      return;
    }
    let cancelled = false;
    setWtBusy(true);
    projectsApi
      .inspectWorktreeConfig(pid)
      .then((res) => {
        if (!cancelled) setWtConfig(res);
      })
      .catch(() => {
        if (!cancelled) setWtConfig(null);
      })
      .finally(() => {
        if (!cancelled) setWtBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, wtProjId, projects]);

  if (!open) return null;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="设置与宿主机控制"
      className="v3-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="v3-modal-card wide">
        <div className="v3-modal-head">
          <strong style={{ fontSize: 14, color: 'var(--ink)' }}>设置与宿主机控制</strong>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-settings-layout">
          <nav className="v3-settings-nav" aria-label="设置分组">
            {(
              [
                ['hosts', '宿主机与连接自愈'],
                ['models', '模型渠道与实时目录'],
                ['quotas', '配额与用量监控'],
                ['security', '安全认证与审计'],
                ['appearance', '外观、PWA 与快捷键'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={tab === key ? 'active' : ''}
                onClick={() => onTabChange(key)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="v3-settings-content">
            <ErrorBoundary resetKey={tab} scopeLabel="设置面板">
            {tab === 'hosts' && (
              <>
                <div>
                  <div className="v3-settings-group-title">WebSocket 连接韧性（WsSupervisor）</div>
                  <div className="v3-settings-group">
                    <div className="v3-settings-row">
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--ink)' }}>
                          当前状态：{PHASE_LABEL[wsSnapshot.phase]}
                          {wsSnapshot.rttMs !== null ? ` · RTT ${wsSnapshot.rttMs}ms` : ''}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                          切回前台与恢复网络时自动触发 notifyForeground() 探活（≤8 秒裁决半开连接），未发草稿自动落盘保护。
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <Button type="button" size="sm" onClick={onProbeWs}>
                          立即探活
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={onForceReconnectWs}>
                          强制重连
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="v3-settings-group-title">
                    Worktree 兼容配置（cc-agent.yaml / orca.yaml / t3.json / .worktreeinclude）
                  </div>
                  <div className="v3-settings-group">
                    <div className="v3-settings-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 500, color: 'var(--ink)' }}>
                          项目配置探测与 Setup 脚本哈希门禁
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                          自动挂载共享忽略目录（Windows 使用免管理员权限 Directory Junction），私有文件受 2 GiB / 50k 上限保护，Setup 脚本变更 1 字节即需重审。
                        </div>
                      </div>
                      <select
                        className="cc-inline-select"
                        style={{ maxWidth: 190 }}
                        value={wtProjId}
                        onChange={(e) => {
                          setWtProjId(e.target.value);
                          setWtMsg(null);
                        }}
                        aria-label="选择要检查配置的项目"
                      >
                        {realProjects.length === 0 ? (
                          <option value="">暂无已登记项目</option>
                        ) : (
                          realProjects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                    {wtProjId && (
                      <div className="v3-settings-row" style={{ alignItems: 'flex-start' }}>
                        {wtBusy ? (
                          <span style={{ fontSize: 12, color: 'var(--dim)' }}>正在从宿主机探测 Worktree 配置…</span>
                        ) : wtConfig ? (
                          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, fontSize: 12, width: '100%', minWidth: 0, overflowWrap: 'anywhere' }}>
                            <div>
                              <span style={{ color: 'var(--dim)' }}>命中配置源：</span>
                              <span className="mono">{wtConfig.configSource || '（未配置，使用默认干净 Worktree）'}</span>
                            </div>
                            {(wtConfig.sharedDirectories ?? []).length > 0 && (
                              <div>
                                <span style={{ color: 'var(--dim)' }}>共享目录：</span>
                                <span className="mono">{(wtConfig.sharedDirectories ?? []).join(', ')}</span>
                              </div>
                            )}
                            {(wtConfig.includePatterns ?? []).length > 0 && (
                              <div>
                                <span style={{ color: 'var(--dim)' }}>私有复制 (.worktreeinclude)：</span>
                                <span className="mono">{(wtConfig.includePatterns ?? []).join(', ')}</span>
                              </div>
                            )}
                            {(wtConfig.setupCommands ?? []).length > 0 && (
                              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 }}>
                                <div>
                                  <span style={{ color: 'var(--dim)' }}>Setup 脚本：</span>
                                  <code className="mono">{(wtConfig.setupCommands ?? []).join(' && ')}</code>
                                </div>
                                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                  <span className="mono" style={{ fontSize: 10.5, color: wtConfig.setupApproved ? 'var(--green)' : 'var(--amber)' }}>
                                    SHA-256 {(wtConfig.setupHash || '').slice(0, 14)}… · {wtConfig.setupApproved ? '已批准' : '待人工批准'}
                                  </span>
                                  {!wtConfig.setupApproved && wtConfig.setupHash && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="primary"
                                      onClick={async () => {
                                        try {
                                          const updated = await projectsApi.approveWorktreeSetup(
                                            wtProjId,
                                            wtConfig.setupHash!,
                                          );
                                          setWtConfig(updated);
                                          setWtMsg('已记录该 SHA-256 哈希审批，后续新建 Worktree 将自动执行');
                                        } catch (err) {
                                          setWtMsg(err instanceof Error ? err.message : '审批失败');
                                        }
                                      }}
                                    >
                                      批准此脚本哈希
                                    </Button>
                                  )}
                                </div>
                              </div>
                            )}
                            {wtMsg && <div style={{ fontSize: 11.5, color: 'var(--green)' }}>{wtMsg}</div>}
                          </div>
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--quiet)' }}>暂无配置数据</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <SettingsPage
                  user={user}
                  hosts={hosts}
                  onRefreshHosts={onRefreshHosts}
                  onUserUpdated={onUserUpdated}
                />
              </>
            )}

            {tab === 'models' && (
              <div className="v3-settings-models-pane">
                <ModelChannelsPanel
                  hosts={hosts}
                  channels={modelChannels}
                  onChanged={() => onRefreshChannels?.()}
                />

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    marginBottom: 8,
                    minWidth: 0,
                  }}
                >
                  <div className="v3-settings-group-title" style={{ margin: 0 }}>
                    宿主机实时模型目录（ModelCatalog）
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={modelsRefreshing}
                    onClick={() => void onRefreshModels()}
                  >
                    {modelsRefreshing ? '刷新中…' : '刷新全部主机模型'}
                  </Button>
                </div>
                <div className="v3-settings-group">
                  {modelCatalogs.length === 0 ? (
                    <div className="v3-settings-row" style={{ color: 'var(--quiet)', fontSize: 12.5 }}>
                      暂未收到实时模型目录，请确保宿主机在线后点击上方「刷新全部主机模型」。
                    </div>
                  ) : (
                    modelCatalogs.map((cat) => {
                      const hostName = hosts.find((h) => h.id === cat.hostId)?.name ?? cat.hostId;
                      return (
                        <div key={`${cat.hostId}:${cat.harness}`} className="v3-settings-row">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 500, color: 'var(--ink)', overflowWrap: 'anywhere' }}>
                              {cat.harness.toUpperCase()} · <span className="mono">{hostName}</span>
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: 11.5,
                                color: 'var(--quiet)',
                                marginTop: 2,
                                overflow: 'hidden',
                                overflowWrap: 'anywhere',
                                wordBreak: 'break-word',
                              }}
                            >
                              {cat.models.length > 0
                                ? cat.models.map((m) => m.id).join(', ')
                                : cat.error || '未检测到可用模型'}
                            </div>
                          </div>
                          <span className="v3-origin-tag" style={{ flexShrink: 0 }}>
                            {cat.source || (cat.models.length > 0 ? 'live' : 'empty')}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {tab === 'quotas' && (
              <QuotaPage
                hosts={hosts}
                liveQuotas={quotas}
                modelChannels={modelChannels}
                modelCatalogs={modelCatalogs}
              />
            )}

            {tab === 'security' && (
              <SettingsPage
                user={user}
                hosts={hosts}
                onRefreshHosts={onRefreshHosts}
                onUserUpdated={onUserUpdated}
              />
            )}

            {tab === 'appearance' && (() => {
              const activePresetDef = getThemePresetDefinition(themePreset);
              return (
                <>
                  <div>
                    <div className="v3-settings-group-title">视觉主题风格（敦煌金泥 · 宋韵禅院 · 精密单色）</div>
                    <div className="v3-settings-group">
                      <div className="v6-theme-grid" role="radiogroup" aria-label="选择视觉主题风格">
                        {THEME_PRESETS.map((preset) => {
                          const isActive = preset.id === themePreset;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              role="radio"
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
                            当前主题「{activePresetDef.name}」支持浅色（{activePresetDef.lightLabel}）与深色（{activePresetDef.darkLabel}）双境切换。
                          </div>
                        </div>
                        <Button type="button" size="sm" onClick={onToggleTheme}>
                          当前：{theme === 'dark' ? activePresetDef.darkLabel : activePresetDef.lightLabel} · 切换
                        </Button>
                      </div>
                      <div className="v3-settings-row v3-kbd-only">
                        <div>
                          <div style={{ fontWeight: 500, color: 'var(--ink)' }}>全局跳转与搜索</div>
                          <div style={{ fontSize: 12, color: 'var(--quiet)' }}>冻结优先序，支持 ⌘1–6 秒切会话</div>
                        </div>
                        <span className="v3-kbd">⌘J / ⌘K</span>
                      </div>
                      <div className="v3-settings-row v3-kbd-only">
                        <div>
                          <div style={{ fontWeight: 500, color: 'var(--ink)' }}>独立设置弹窗</div>
                          <div style={{ fontSize: 12, color: 'var(--quiet)' }}>任意页面呼出设置与宿主机控制</div>
                        </div>
                        <span className="v3-kbd">⌘,</span>
                      </div>
                      <div className="v3-settings-row v3-kbd-only">
                        <div>
                          <div style={{ fontWeight: 500, color: 'var(--ink)' }}>撤销结案 / 置顶</div>
                          <div style={{ fontSize: 12, color: 'var(--quiet)' }}>操作后 5 秒内一键撤回</div>
                        </div>
                        <span className="v3-kbd">⌘Z</span>
                      </div>
                    </div>
                  </div>
                  <AddToHomeScreenGuide />
                </>
              );
            })()}
            </ErrorBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}
