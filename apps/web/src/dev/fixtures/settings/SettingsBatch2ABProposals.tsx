import { useMemo, useState } from 'react';
import type { PermissionLevel } from '@cc-agent/protocol';
import type { HostItem, PairingCodeResponse, ProjectItem, WorktreeConfigInspectionItem } from '../../../lib/api';
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ContrastIcon,
  CopyIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  StopSquareIcon,
  UnlockIcon,
} from '../../../components/ui/icons';
import { Banner, Button, StudioSelect } from '../../../components/ui/primitives';
import { getLocalPermissionLabel, getLocalPermissionMeta, LOCAL_PERMISSION_MENU_ORDER } from '../../../lib/localPermissions';
import type { WsPhaseSnapshot } from '../../../lib/wsSupervisor';
import {
  fixturePairingCode,
  fixtureProjects,
  fixtureUser,
  fixtureWorktreeInspection,
  wsConnected,
  wsOffline,
} from './settingsFixtureData';
import '../../../features/modals/settings-modal.css';
import './settings-batch2-ab.css';

const LATEST_HOST_VERSION = '0.4.40';

const CLI_LABEL: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  droid: 'Droid',
  antigravity: 'Antigravity',
  dsh: 'DSH',
};

function isBelowLatest(version: string): boolean {
  const p = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('.')
      .slice(0, 3)
      .map((x) => Number.parseInt(x, 10) || 0);
  const a = p(version);
  const b = p(LATEST_HOST_VERSION);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

function hostStatusMeta(h: HostItem): { tone: 'ok' | 'warn' | 'alert' | 'soft'; glyph: string; label: string; needsUpgrade: boolean } {
  if (h.revokedAt) return { tone: 'alert', glyph: '×', label: '已吊销', needsUpgrade: false };
  const needsUpgrade = isBelowLatest(h.version);
  if (!h.online && h.stoppedAt) return { tone: 'warn', glyph: '○', label: '已手动停止', needsUpgrade };
  if (!h.online) return { tone: 'soft', glyph: '○', label: '离线 · 3 小时前', needsUpgrade };
  if (needsUpgrade) return { tone: 'warn', glyph: '▲', label: `可升级 v${LATEST_HOST_VERSION}`, needsUpgrade: true };
  return { tone: 'ok', glyph: '●', label: '在线', needsUpgrade: false };
}

function shortPath(p: string | null | undefined): string {
  if (!p) return '未设目录';
  if (p.length <= 32) return p;
  return `${p.slice(0, 14)}…${p.slice(-15)}`;
}

export interface Batch2ProposalProps {
  hosts: HostItem[];
  offline?: boolean;
  openPairingWithCode?: boolean;
  openWorktreePanel?: boolean;
  projects?: ProjectItem[];
  worktreeConfig?: WorktreeConfigInspectionItem;
  wsSnapshot?: WsPhaseSnapshot;
}

function Batch2Shell({
  hosts,
  children,
}: {
  hosts: HostItem[];
  children: React.ReactNode;
}) {
  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const onlineCount = activeHosts.filter((h) => h.online).length;
  return (
    <div className="v3-modal-card wide cc-set-modal" role="dialog" aria-label="设置中心">
      <div className="v3-modal-head">
        <h3 className="cc-set-head-title">设置中心</h3>
        <button type="button" className="v3-modal-close-btn" aria-label="关闭设置中心">
          <CloseIcon size={15} />
        </button>
      </div>
      <div className="v3-settings-layout">
        <nav className="v3-settings-nav cc-settings-nav" aria-label="设置分组">
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><BrainIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">模型与配额</span>
                <span className="cc-set-nav-count mono">3 启用</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item active" aria-current="page">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ServerIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">宿主机与连接</span>
                <span className="cc-set-nav-count mono">{onlineCount}/{activeHosts.length}</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ContrastIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">外观与偏好</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ShieldIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">安全与审计</span>
              </span>
            </span>
          </button>
        </nav>
        <div className="v3-settings-content" data-visual-overflow-boundary="1">
          {children}
        </div>
      </div>
    </div>
  );
}

function PairingInlinePanel({
  initialCode,
  onGenerated,
}: {
  initialCode: PairingCodeResponse | null;
  onGenerated?: () => void;
}) {
  const [alias, setAlias] = useState('');
  const [code, setCode] = useState<PairingCodeResponse | null>(initialCode);
  const [copied, setCopied] = useState<string | null>(null);

  return (
    <div className="b2-inline-panel">
      <div className="cc-set-section-head">
        <strong className="cc-set-section-title" style={{ fontSize: 14 }}>配对新宿主机</strong>
        <span className="cc-set-section-sub">宿主机主动出站 WSS 连接，无需公网入站端口</span>
      </div>
      <form
        className="b2-form-row-inline"
        onSubmit={(e) => {
          e.preventDefault();
          setCode(fixturePairingCode);
          onGenerated?.();
        }}
      >
        <input
          className="cc-set-search-input"
          aria-label="主机别名"
          value={alias}
          onChange={(e) => setAlias(e.target.value)}
          placeholder="主机别名（如 Win11-PC / Mac-Dev）"
        />
        <Button type="submit" size="sm" variant="primary">
          生成配对码
        </Button>
      </form>
      {code && (
        <div className="cc-set-section-stack" style={{ gap: 8 }}>
          <Banner tone="amber">
            一次性配对码：<strong className="mono">{code.code}</strong>（剩余{' '}
            <strong className="mono">08:42</strong> · 配对成功后自动刷新设备列表）
          </Banner>
          <div className="b2-code-line mono">{code.cliCommand}</div>
          <div className="cc-set-toolbar-actions">
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => setCopied('cmd')}
            >
              {copied === 'cmd' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
              {copied === 'cmd' ? '已复制' : '复制配对命令'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setCopied('code')}
            >
              {copied === 'code' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
              {copied === 'code' ? '已复制短码' : '仅复制短码'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function PrefsSurface({
  primarySave = false,
}: {
  primarySave?: boolean;
}) {
  const [defaultPerm, setDefaultPerm] = useState<PermissionLevel>(
    fixtureUser.preferences.defaultPermissionLevel ?? 'auto_in_worktree',
  );
  const [winClone, setWinClone] = useState(fixtureUser.preferences.defaultCloneRootWindows);
  const [macClone, setMacClone] = useState(fixtureUser.preferences.defaultCloneRootMac);
  const [dndEnabled, setDndEnabled] = useState(fixtureUser.preferences.dndEnabled);
  const [dndStart, setDndStart] = useState(fixtureUser.preferences.dndStart);
  const [dndEnd, setDndEnd] = useState(fixtureUser.preferences.dndEnd);
  const isDirty =
    defaultPerm !== (fixtureUser.preferences.defaultPermissionLevel ?? 'auto_in_worktree') ||
    winClone !== fixtureUser.preferences.defaultCloneRootWindows ||
    macClone !== fixtureUser.preferences.defaultCloneRootMac ||
    dndEnabled !== fixtureUser.preferences.dndEnabled ||
    dndStart !== fixtureUser.preferences.dndStart ||
    dndEnd !== fixtureUser.preferences.dndEnd;

  return (
    <form
      className="b2-inline-panel"
      onSubmit={(e) => e.preventDefault()}
    >
      <div className="cc-set-section-head">
        <div>
          <h4 className="cc-set-section-title" style={{ fontSize: 15 }}>默认权限、Clone 目录与免打扰</h4>
          <span className="cc-set-section-sub">新建/接管默认权限档位、托管克隆根目录与静默通知时段</span>
        </div>
        {isDirty && <span className="cc-set-status-word is-warn">有未保存更改</span>}
      </div>

      <div className="b2-prefs-grid">
        <div className="b2-field b2-prefs-full">
          <span className="b2-label">默认本地权限</span>
          <StudioSelect
            ariaLabel="默认本地权限"
            value={defaultPerm}
            onChange={(v) => setDefaultPerm(v as PermissionLevel)}
            options={LOCAL_PERMISSION_MENU_ORDER.map((lvl) => ({
              value: lvl,
              label: getLocalPermissionMeta(lvl).settingOptionLabel,
            }))}
          />
          <span className={`b2-hint${defaultPerm === 'full_auto' ? ' is-warn' : ''}`}>
            {getLocalPermissionMeta(defaultPerm).description}
          </span>
        </div>

        <label className="b2-field">
          <span className="b2-label">Windows 默认 Clone 根目录</span>
          <input
            className="cc-set-search-input mono"
            value={winClone}
            onChange={(e) => setWinClone(e.target.value)}
          />
        </label>

        <label className="b2-field">
          <span className="b2-label">macOS 默认 Clone 根目录</span>
          <input
            className="cc-set-search-input mono"
            value={macClone}
            onChange={(e) => setMacClone(e.target.value)}
          />
        </label>

        <div className="b2-push-strip b2-prefs-full">
          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-1)' }}>
              浏览器实时通知（Web Push）
            </div>
            <div className="b2-hint">开启后可在后台及时收到高危审批与完工推送</div>
          </div>
          <Button type="button" size="sm" variant="default">
            开启推送通知
          </Button>
        </div>

        <label htmlFor="b2-dnd-toggle" className="b2-toggle-line b2-prefs-full">
          <input
            id="b2-dnd-toggle"
            type="checkbox"
            checked={dndEnabled}
            onChange={(e) => setDndEnabled(e.target.checked)}
          />
          <span>启用夜间免打扰（仅普通通知静默，审批请求保持可见）</span>
        </label>

        <label className="b2-field">
          <span className="b2-label">开始时间</span>
          <input
            className="cc-set-search-input mono"
            type="time"
            disabled={!dndEnabled}
            value={dndStart}
            onChange={(e) => setDndStart(e.target.value)}
          />
        </label>

        <label className="b2-field">
          <span className="b2-label">结束时间</span>
          <input
            className="cc-set-search-input mono"
            type="time"
            disabled={!dndEnabled}
            value={dndEnd}
            onChange={(e) => setDndEnd(e.target.value)}
          />
        </label>
      </div>

      <div className="b2-prefs-footer">
        <span className="b2-hint mono">
          {dndEnabled ? `静默区间：${dndStart} – 次日 ${dndEnd}（按部署时区评估）` : '已关闭夜间免打扰'}
        </span>
        <div className="cc-set-toolbar-actions">
          {isDirty && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setDefaultPerm(fixtureUser.preferences.defaultPermissionLevel ?? 'auto_in_worktree');
                setWinClone(fixtureUser.preferences.defaultCloneRootWindows);
                setMacClone(fixtureUser.preferences.defaultCloneRootMac);
                setDndEnabled(fixtureUser.preferences.dndEnabled);
                setDndStart(fixtureUser.preferences.dndStart);
                setDndEnd(fixtureUser.preferences.dndEnd);
              }}
            >
              还原修改
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            variant={primarySave || isDirty ? 'primary' : 'default'}
            disabled={!isDirty}
          >
            保存偏好设置
          </Button>
        </div>
      </div>
    </form>
  );
}

function WorktreePanelBody({
  projects,
  wtConfig,
  primaryApprove = false,
}: {
  projects: ProjectItem[];
  wtConfig: WorktreeConfigInspectionItem;
  primaryApprove?: boolean;
}) {
  const [projId, setProjId] = useState(projects[0]?.id ?? '');
  const [approved, setApproved] = useState(Boolean(wtConfig.setupApproved));
  const [projPerm, setProjPerm] = useState<string>(projects[0]?.defaultPermissionLevel ?? '');
  const globalPermLabel = getLocalPermissionLabel(fixtureUser.preferences.defaultPermissionLevel);

  return (
    <div className="b2-wt-kv-grid">
      <div className="b2-prefs-grid">
        <div className="b2-field">
          <span className="b2-label">检查项目</span>
          <StudioSelect
            ariaLabel="选择要检查配置的项目"
            value={projId}
            onChange={setProjId}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
        <div className="b2-field">
          <span className="b2-label">项目默认本地权限</span>
          <StudioSelect
            ariaLabel="设置项目默认本地权限"
            value={projPerm}
            onChange={setProjPerm}
            options={[
              { value: '', label: `跟随全局（${globalPermLabel}）` },
              ...LOCAL_PERMISSION_MENU_ORDER.map((lvl) => ({
                value: lvl,
                label: getLocalPermissionLabel(lvl),
              })),
            ]}
          />
        </div>
      </div>

      <div className="b2-wt-kv-row">
        <span className="b2-wt-kv-key">配置源</span>
        <span className="b2-wt-kv-val mono">{wtConfig.configSource || '默认干净 Worktree'}</span>
        <span className="b2-wt-kv-key">· 共享目录</span>
        <span className="b2-wt-kv-val mono">{(wtConfig.sharedDirectories ?? []).join(', ') || '无'}</span>
        <span className="b2-wt-kv-key">· 私有复制</span>
        <span className="b2-wt-kv-val mono">{(wtConfig.includePatterns ?? []).join(', ') || '无'}</span>
      </div>

      {(wtConfig.setupCommands ?? []).length > 0 && (
        <div className="b2-wt-approval-bar">
          <div style={{ minWidth: 0, flex: '1 1 220px', display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
              {(wtConfig.setupCommands ?? []).join(' && ')}
            </span>
            <span className={`cc-set-status-word ${approved ? 'is-ok' : 'is-warn'} mono`}>
              SHA-256 {(wtConfig.setupHash ?? '').slice(0, 14)}… · {approved ? '已批准' : '待人工批准'}
            </span>
          </div>
          {!approved && (
            <Button
              type="button"
              size="sm"
              variant={primaryApprove ? 'primary' : 'default'}
              onClick={() => setApproved(true)}
            >
              批准脚本哈希
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 方案 A：单列呼吸目录流 + 顶部 WS 摘要条 + 分段压平表单（延续 Batch 1 语汇）
 * ============================================================================ */
export function Batch2PlanAModal({
  hosts,
  offline = false,
  openPairingWithCode = false,
  openWorktreePanel = false,
  projects = fixtureProjects,
  worktreeConfig = fixtureWorktreeInspection,
  wsSnapshot = offline ? wsOffline : wsConnected,
}: Batch2ProposalProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'upgrade' | 'inactive'>('all');
  const [visibleCount, setVisibleCount] = useState(10);
  const [pairingOpen, setPairingOpen] = useState(openPairingWithCode || hosts.length === 0);
  const [wtOpen, setWtOpen] = useState(openWorktreePanel);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filteredHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hosts.filter((h) => {
      const st = hostStatusMeta(h);
      if (statusFilter === 'online' && !h.online) return false;
      if (statusFilter === 'upgrade' && !st.needsUpgrade) return false;
      if (statusFilter === 'inactive' && h.online) return false;
      if (!q) return true;
      return (
        h.name.toLowerCase().includes(q) ||
        h.os.toLowerCase().includes(q) ||
        (h.cloneRoot ?? '').toLowerCase().includes(q)
      );
    });
  }, [hosts, query, statusFilter]);

  const visibleHosts = filteredHosts.slice(0, visibleCount);
  const remaining = filteredHosts.length - visibleHosts.length;
  const upgradeCount = hosts.filter((h) => !h.revokedAt && isBelowLatest(h.version)).length;

  return (
    <Batch2Shell hosts={hosts}>
      <div className="b2-pane">
        {/* Compact Unified Header + WS Strip */}
        <div className="cc-set-toolbar">
          <div style={{ minWidth: 0 }}>
            <h2 className="cc-set-section-title">宿主机与连接</h2>
            <span className="cc-set-section-sub">
              出站 WSS 通道 · 开发机生命周期 · 目录与免打扰
            </span>
          </div>
          <div className="cc-set-toolbar-actions">
            <Button type="button" size="sm" variant="ghost">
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
        </div>

        {/* Quiet Single-Line WS Live Status Strip */}
        <div className="b2-ws-bar">
          <div className="b2-ws-lead">
            <span
              className={`cc-set-sig ${wsSnapshot.connected ? 'is-ok' : 'is-alert'}`}
              aria-hidden="true"
            >
              {wsSnapshot.connected ? '●' : '!'}
            </span>
            <span className="mono">
              WS {wsSnapshot.connected ? '已连接' : '已离线'}
              {wsSnapshot.rttMs != null ? ` · ${wsSnapshot.rttMs}ms` : ' · 等待重连'}
            </span>
            {upgradeCount > 0 && (
              <span className="cc-set-status-word is-warn">· {upgradeCount} 台可升级</span>
            )}
          </div>
          <div className="b2-ws-actions">
            <button type="button" className="cc-set-act-btn">探活</button>
            <button type="button" className="cc-set-act-btn">重连</button>
          </div>
        </div>

        {pairingOpen && (
          <PairingInlinePanel initialCode={openPairingWithCode ? fixturePairingCode : null} />
        )}

        {/* Search & Status Filter Bar */}
        {hosts.length >= 4 && (
          <div className="cc-set-filter-bar">
            <input
              className="cc-set-search-input"
              aria-label="筛选宿主机"
              placeholder={`搜索 ${hosts.length} 台宿主机（名称、系统或目录）…`}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setVisibleCount(10);
              }}
            />
            <div className="cc-set-filter-pills" role="group" aria-label="按宿主机状态筛选">
              {(
                [
                  ['all', '全部'],
                  ['online', '在线'],
                  ['upgrade', '待升级'],
                  ['inactive', '离线/已停'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={`cc-set-pill-btn${statusFilter === k ? ' is-active' : ''}`}
                  aria-pressed={statusFilter === k}
                  onClick={() => {
                    setStatusFilter(k);
                    setVisibleCount(10);
                  }}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <span className="cc-set-count-meta mono">{filteredHosts.length} 台</span>
          </div>
        )}

        {/* Tier 1: Calm Directory Surface for Hosts (Zero Nested Cards, Zero Rainbow Badge Soup) */}
        <div className="cc-set-dir-surface">
          {hosts.length === 0 ? (
            <div className="cc-set-dir-row">
              <span className="cc-set-dir-meta">
                尚未配对任何宿主机，请在上方生成一次性配对码并运行 CLI 完成连接。
              </span>
            </div>
          ) : (
            visibleHosts.map((h) => {
              const st = hostStatusMeta(h);
              const clis = (h.clis ?? []).filter((c) => c.installed);
              const cliText = clis.map((c) => CLI_LABEL[c.kind] ?? c.kind).join(' · ') || '未检出 CLI';
              return (
                <div
                  key={h.id}
                  className={`cc-set-dir-row${h.revokedAt || !h.online ? ' is-disabled' : ''}`}
                >
                  <div className="cc-set-dir-row-top">
                    <div className="cc-set-dir-lead">
                      <span className={`cc-set-sig is-${st.tone}`} aria-hidden="true">
                        {st.glyph}
                      </span>
                      <div className="cc-set-dir-body">
                        <div className="cc-set-dir-title-line">
                          <strong className="cc-set-dir-title">{h.name}</strong>
                          <span className="cc-set-dir-identity mono">
                            {h.os}/{h.arch} · v{h.version}
                          </span>
                          {st.tone !== 'ok' && (
                            <span className={`cc-set-status-word is-${st.tone}`}>{st.label}</span>
                          )}
                        </div>
                        <div className="cc-set-dir-meta">
                          <span>{cliText}</span>
                          <span>·</span>
                          <span className="cc-set-dir-meta-num mono">
                            {h.metrics?.activeSessions ?? 0} 活跃会话
                          </span>
                          <span>·</span>
                          <span className="cc-set-dir-meta-url mono" title={h.cloneRoot ?? ''}>
                            {shortPath(h.cloneRoot)}
                          </span>
                        </div>
                      </div>
                    </div>

                    {!h.revokedAt && (
                      <div className="cc-set-row-actions">
                        <button
                          type="button"
                          className="cc-set-act-btn"
                          onClick={() => setCopiedId(`up:${h.id}`)}
                        >
                          {copiedId === `up:${h.id}` ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                          {st.needsUpgrade ? '升级命令' : '升级'}
                        </button>
                        {h.online && (h.metrics?.activeSessions ?? 0) > 0 && (
                          <button type="button" className="cc-set-act-btn">
                            <UnlockIcon size={12} /> 释放锁 ({h.metrics?.activeSessions})
                          </button>
                        )}
                        {h.online && (
                          <button type="button" className="cc-set-act-btn">
                            <StopSquareIcon size={11} /> 停止
                          </button>
                        )}
                        {!h.online && h.stoppedAt && (
                          <button type="button" className="cc-set-act-btn">
                            <CopyIcon size={12} /> 恢复命令
                          </button>
                        )}
                        <button type="button" className="cc-set-act-btn is-danger">
                          吊销
                        </button>
                      </div>
                    )}
                  </div>

                  <details className="cc-set-details-inline">
                    <summary>连接详情与路径</summary>
                    <div className="cc-set-details-body mono" style={{ fontSize: 11.5 }}>
                      ID: {h.id} · v{h.version} · ack_seq={h.lastAckSeq} · clone={h.cloneRoot || '—'}
                    </div>
                  </details>
                </div>
              );
            })
          )}
        </div>

        {remaining > 0 && (
          <div className="cc-set-pager">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setVisibleCount((c) => c + 10)}
            >
              显示更多（剩余 {remaining} 台）
            </Button>
          </div>
        )}

        {/* Tier 2: Flattened Full-Width Preferences & DND */}
        <PrefsSurface />

        {/* Tier 3: Collapsible Worktree & Setup Hash Gate */}
        <section className="cc-set-dir-surface">
          <button
            type="button"
            className="b2-wt-disclosure-head"
            aria-expanded={wtOpen}
            onClick={() => setWtOpen((v) => !v)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <ChevronRightIcon size={13} className={`v3-chev-svg ${wtOpen ? 'open' : ''}`} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <strong style={{ fontSize: 14, color: 'var(--text-1)' }}>
                  项目 Worktree 配置与 Setup 哈希门禁
                </strong>
                <span className="cc-set-section-sub">
                  按项目覆盖默认本地权限 · 脚本变更 1 字节需重新审批
                </span>
              </span>
            </span>
            <span className={`cc-set-status-word ${!worktreeConfig.setupApproved ? 'is-warn' : 'is-soft'}`}>
              {!worktreeConfig.setupApproved ? '待审批' : `${projects.length} 项目`}
            </span>
          </button>
          {wtOpen && (
            <div style={{ borderTop: '1px solid var(--hair)' }}>
              <WorktreePanelBody projects={projects} wtConfig={worktreeConfig} />
            </div>
          )}
        </section>
      </div>
    </Batch2Shell>
  );
}

/* ============================================================================
 * 方案 B：三子页签分治控制台 + 桌面主从双栏主机检视（与 Tab 1 子页签对称）
 * ============================================================================ */
export function Batch2PlanBModal({
  hosts,
  offline = false,
  openPairingWithCode = false,
  openWorktreePanel = false,
  projects = fixtureProjects,
  worktreeConfig = fixtureWorktreeInspection,
  wsSnapshot = offline ? wsOffline : wsConnected,
}: Batch2ProposalProps) {
  const [subTab, setSubTab] = useState<'devices' | 'prefs' | 'worktree'>(
    openWorktreePanel ? 'worktree' : 'devices',
  );
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'upgrade' | 'inactive'>('all');
  const [visibleCount, setVisibleCount] = useState(10);
  const [selectedId, setSelectedId] = useState<string>(hosts[0]?.id ?? '');
  const [pairingOpen, setPairingOpen] = useState(openPairingWithCode || hosts.length === 0);

  const filteredHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hosts.filter((h) => {
      const st = hostStatusMeta(h);
      if (statusFilter === 'online' && !h.online) return false;
      if (statusFilter === 'upgrade' && !st.needsUpgrade) return false;
      if (statusFilter === 'inactive' && h.online) return false;
      if (!q) return true;
      return h.name.toLowerCase().includes(q) || h.os.toLowerCase().includes(q);
    });
  }, [hosts, query, statusFilter]);

  const visibleHosts = filteredHosts.slice(0, visibleCount);
  const remaining = filteredHosts.length - visibleHosts.length;
  const selectedHost =
    filteredHosts.find((h) => h.id === selectedId) ?? filteredHosts[0] ?? hosts[0] ?? null;

  return (
    <Batch2Shell hosts={hosts}>
      <div className="b2-pane">
        {/* Unified 3-Subtab Toolbar (Symmetric with Tab 1 Models & Quotas) */}
        <div className="cc-set-toolbar">
          <div className="cc-settings-subtabs" role="tablist" aria-label="宿主机与连接子视图">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'devices'}
              className={`cc-settings-subtab${subTab === 'devices' ? ' active' : ''}`}
              onClick={() => setSubTab('devices')}
            >
              <span>设备与连接</span>
              <span className="cc-set-subtab-num mono">{hosts.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'prefs'}
              className={`cc-settings-subtab${subTab === 'prefs' ? ' active' : ''}`}
              onClick={() => setSubTab('prefs')}
            >
              <span>权限与免打扰</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'worktree'}
              className={`cc-settings-subtab${subTab === 'worktree' ? ' active' : ''}`}
              onClick={() => setSubTab('worktree')}
            >
              <span>Worktree 门禁</span>
              {!worktreeConfig.setupApproved && (
                <span className="cc-set-subtab-num is-warn mono">待审</span>
              )}
            </button>
          </div>

          <div className="cc-set-toolbar-actions">
            {subTab === 'devices' && (
              <>
                <Button type="button" size="sm" variant="ghost">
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
              </>
            )}
          </div>
        </div>

        {subTab === 'devices' && (
          <>
            <div className="b2-ws-bar">
              <div className="b2-ws-lead">
                <span
                  className={`cc-set-sig ${wsSnapshot.connected ? 'is-ok' : 'is-alert'}`}
                  aria-hidden="true"
                >
                  {wsSnapshot.connected ? '●' : '!'}
                </span>
                <span className="mono">
                  云端 WSS {wsSnapshot.connected ? '已连接' : '已离线'}
                  {wsSnapshot.rttMs != null ? ` · ${wsSnapshot.rttMs}ms` : ' · 通道降级'}
                </span>
              </div>
              <div className="b2-ws-actions">
                <button type="button" className="cc-set-act-btn">探活</button>
                <button type="button" className="cc-set-act-btn">重连</button>
              </div>
            </div>

            {pairingOpen && (
              <PairingInlinePanel initialCode={openPairingWithCode ? fixturePairingCode : null} />
            )}

            {hosts.length === 0 ? (
              <div className="b2-inline-panel">
                <span className="cc-set-dir-meta">
                  尚未配对任何宿主机，请在上方输入别名生成一次性配对码。
                </span>
              </div>
            ) : (
              <>
                {hosts.length >= 4 && (
                  <div className="cc-set-filter-bar">
                    <input
                      className="cc-set-search-input"
                      aria-label="筛选宿主机"
                      placeholder={`筛选 ${hosts.length} 台宿主机…`}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setVisibleCount(10);
                      }}
                    />
                    <div className="cc-set-filter-pills" role="group" aria-label="按宿主机状态筛选">
                      {(
                        [
                          ['all', '全部'],
                          ['online', '在线'],
                          ['upgrade', '待升级'],
                          ['inactive', '离线/已停'],
                        ] as const
                      ).map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          className={`cc-set-pill-btn${statusFilter === k ? ' is-active' : ''}`}
                          aria-pressed={statusFilter === k}
                          onClick={() => {
                            setStatusFilter(k);
                            setVisibleCount(10);
                          }}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Master-Detail Console: Bounded <=520px Left Directory Rail + Instant Right Inspector */}
                <div className="b2b-split">
                  <aside className="b2b-rail" aria-label="宿主机列表">
                    <div className="b2b-rail-list">
                      {visibleHosts.map((h) => {
                        const st = hostStatusMeta(h);
                        const isSel = selectedHost?.id === h.id;
                        return (
                          <button
                            key={h.id}
                            type="button"
                            className={`b2b-rail-item${isSel ? ' is-selected' : ''}`}
                            aria-current={isSel ? 'true' : undefined}
                            onClick={() => setSelectedId(h.id)}
                          >
                            <span className={`cc-set-sig is-${st.tone}`} aria-hidden="true">
                              {st.glyph}
                            </span>
                            <span className="b2b-rail-copy">
                              <span className="b2b-rail-name">{h.name}</span>
                              <span className="b2b-rail-meta mono">
                                <span>{h.os}/{h.arch} · v{h.version}</span>
                                <span className={`cc-set-status-word is-${st.tone}`}>
                                  {st.needsUpgrade ? '升级' : h.revokedAt ? '吊销' : h.online ? '在线' : '离线'}
                                </span>
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {remaining > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setVisibleCount((c) => c + 10)}
                      >
                        显示更多（余 {remaining} 台）
                      </Button>
                    )}
                  </aside>

                  {selectedHost && (() => {
                    const st = hostStatusMeta(selectedHost);
                    const clis = (selectedHost.clis ?? []).filter((c) => c.installed);
                    return (
                      <section className="b2b-inspector" aria-label="选中宿主机详情">
                        <div className="b2b-inspector-head">
                          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span className={`cc-set-sig is-${st.tone}`} aria-hidden="true">
                                {st.glyph}
                              </span>
                              <strong style={{ fontSize: 15, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                                {selectedHost.name}
                              </strong>
                            </div>
                            <div className="cc-set-dir-meta mono" style={{ marginTop: 4 }}>
                              <span>{selectedHost.os}/{selectedHost.arch}</span>
                              <span>·</span>
                              <span>v{selectedHost.version}</span>
                              <span>·</span>
                              <span className={`cc-set-status-word is-${st.tone}`}>{st.label}</span>
                            </div>
                          </div>
                          {!selectedHost.revokedAt && (
                            <Button type="button" size="sm" variant="default">
                              <CopyIcon size={12} /> {st.needsUpgrade ? '复制一键升级命令' : '复制升级命令'}
                            </Button>
                          )}
                        </div>

                        <div className="b2b-inspector-body">
                          <div className="b2b-inspector-grid">
                            <div className="b2b-stat-cell">
                              <span className="b2b-stat-label">活跃托管会话</span>
                              <span className="b2b-stat-val mono">
                                {selectedHost.metrics?.activeSessions ?? 0} 个运行中
                              </span>
                            </div>
                            <div className="b2b-stat-cell">
                              <span className="b2b-stat-label">心跳序与主机 ID</span>
                              <span className="b2b-stat-val mono">
                                ack={selectedHost.lastAckSeq} · {selectedHost.id}
                              </span>
                            </div>
                            <div className="b2b-stat-cell b2-prefs-full">
                              <span className="b2b-stat-label">Clone 根目录</span>
                              <span className="b2b-stat-val mono">
                                {selectedHost.cloneRoot || '未设置'}
                              </span>
                            </div>
                          </div>

                          <div>
                            <div className="b2-label" style={{ marginBottom: 4 }}>已检出执行器 CLI</div>
                            <div className="b2b-cli-strip mono">
                              {clis.length > 0
                                ? clis.map((c) => (
                                    <span key={c.kind}>
                                      {CLI_LABEL[c.kind] ?? c.kind} {c.version ?? ''}
                                    </span>
                                  ))
                                : '未检测到本地执行器 CLI'}
                            </div>
                          </div>
                        </div>

                        {!selectedHost.revokedAt && (
                          <div className="b2b-inspector-actions">
                            <div className="cc-set-toolbar-actions">
                              {selectedHost.online && (selectedHost.metrics?.activeSessions ?? 0) > 0 && (
                                <Button type="button" size="sm" variant="ghost">
                                  <UnlockIcon size={12} /> 释放空闲锁 ({selectedHost.metrics?.activeSessions})
                                </Button>
                              )}
                              {selectedHost.online && (
                                <Button type="button" size="sm" variant="ghost">
                                  <StopSquareIcon size={11} /> 停止连接
                                </Button>
                              )}
                              {!selectedHost.online && selectedHost.stoppedAt && (
                                <Button type="button" size="sm" variant="ghost">
                                  <CopyIcon size={12} /> 复制恢复命令
                                </Button>
                              )}
                            </div>
                            <Button type="button" size="sm" variant="danger">
                              吊销令牌
                            </Button>
                          </div>
                        )}
                      </section>
                    );
                  })()}
                </div>
              </>
            )}
          </>
        )}

        {subTab === 'prefs' && <PrefsSurface primarySave />}

        {subTab === 'worktree' && (
          <section className="cc-set-dir-surface">
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--hair)' }}>
              <h4 className="cc-set-section-title" style={{ fontSize: 15 }}>
                项目 Worktree 配置与 Setup 哈希门禁
              </h4>
              <span className="cc-set-section-sub">
                按项目覆盖默认本地权限，自动识别 cc-agent.yaml / .worktreeinclude（变更 1 字节重审）
              </span>
            </div>
            <WorktreePanelBody projects={projects} wtConfig={worktreeConfig} primaryApprove />
          </section>
        )}
      </div>
    </Batch2Shell>
  );
}
