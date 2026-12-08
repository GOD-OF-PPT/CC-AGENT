import type { HarnessKind } from '@cc-agent/protocol';
import { Button } from '../../components/ui/primitives';
import type {
  AuthUser,
  HostItem,
  StoredHarnessCatalogItem,
} from '../../lib/api';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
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
  modelCatalogs: StoredHarnessCatalogItem[];
  modelsRefreshing: boolean;
  wsSnapshot: WsPhaseSnapshot;
  theme: 'dark' | 'light';
  onProbeWs: () => void;
  onForceReconnectWs: () => void;
  onRefreshHosts: () => Promise<void>;
  onRefreshModels: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onUserUpdated: (user: AuthUser) => void;
  onToggleTheme: () => void;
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
  modelCatalogs,
  modelsRefreshing,
  wsSnapshot,
  theme,
  onProbeWs,
  onForceReconnectWs,
  onRefreshHosts,
  onRefreshModels,
  onUserUpdated,
  onToggleTheme,
}: SettingsModalProps) {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label="设置与宿主机控制"
      className="v3-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="v3-modal-card wide">
        <div className="v3-modal-head">
          <strong style={{ fontSize: 14, color: 'var(--ink)' }}>设置与宿主机控制</strong>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            关闭 (Esc)
          </Button>
        </div>

        <div className="v3-settings-layout">
          <nav className="v3-settings-nav" aria-label="设置分组">
            {(
              [
                ['hosts', '宿主机与连接自愈'],
                ['models', '引擎与实时模型目录'],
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

                <SettingsPage
                  user={user}
                  hosts={hosts}
                  onRefreshHosts={onRefreshHosts}
                  onUserUpdated={onUserUpdated}
                />
              </>
            )}

            {tab === 'models' && (
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 8,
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
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 500, color: 'var(--ink)' }}>
                              {cat.harness.toUpperCase()} · <span className="mono">{hostName}</span>
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: 11.5,
                                color: 'var(--quiet)',
                                marginTop: 2,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {cat.models.length > 0
                                ? cat.models.map((m) => m.id).join(', ')
                                : cat.error || '未检测到可用模型'}
                            </div>
                          </div>
                          <span className="v3-origin-tag">
                            {cat.source || (cat.models.length > 0 ? 'live' : 'empty')}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {tab === 'quotas' && <QuotaPage hosts={hosts} />}

            {tab === 'security' && (
              <SettingsPage
                user={user}
                hosts={hosts}
                onRefreshHosts={onRefreshHosts}
                onUserUpdated={onUserUpdated}
              />
            )}

            {tab === 'appearance' && (
              <>
                <div>
                  <div className="v3-settings-group-title">外观与快捷键（Monochrome &amp; Quiet）</div>
                  <div className="v3-settings-group">
                    <div className="v3-settings-row">
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--ink)' }}>单色克制主题</div>
                        <div style={{ fontSize: 12, color: 'var(--quiet)', marginTop: 2 }}>
                          石墨深色与锌白浅色双主题同级打磨，彩色仅用于状态与 Diff 增删。
                        </div>
                      </div>
                      <Button type="button" size="sm" onClick={onToggleTheme}>
                        当前：{theme === 'dark' ? '深色' : '浅色'} · 切换
                      </Button>
                    </div>
                    <div className="v3-settings-row">
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--ink)' }}>全局跳转与搜索</div>
                        <div style={{ fontSize: 12, color: 'var(--quiet)' }}>冻结优先序，支持 ⌘1–6 秒切会话</div>
                      </div>
                      <span className="v3-kbd">⌘J / ⌘K</span>
                    </div>
                    <div className="v3-settings-row">
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--ink)' }}>独立设置弹窗</div>
                        <div style={{ fontSize: 12, color: 'var(--quiet)' }}>任意页面呼出设置与宿主机控制</div>
                      </div>
                      <span className="v3-kbd">⌘,</span>
                    </div>
                    <div className="v3-settings-row">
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
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
