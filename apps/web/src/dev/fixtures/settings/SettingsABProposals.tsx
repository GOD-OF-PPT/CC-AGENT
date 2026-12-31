import { useMemo, useState, type ReactNode } from 'react';
import {
  BrainIcon,
  CheckIcon,
  CloseIcon,
  ContrastIcon,
  CopyIcon,
  InfoIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  ZapIcon,
} from '../../../components/ui/icons';
import { Banner, Button, DisabledHint, StatePanel, StudioSelect } from '../../../components/ui/primitives';
import {
  CHANNEL_PRESETS,
  WIRE_PROTOCOL_SHORT,
  describeChannelRouting,
} from '../../../features/channels/ModelChannelsPanel';
import { resolveQuotaDisplay } from '../../../lib/quotaDisplay';
import type {
  HostItem,
  ModelChannelItem,
  ModelGroupItem,
  QuotaStateItem,
  StoredHarnessCatalogItem,
} from '../../../lib/api';
import type { SettingsModalTab } from '../../../features/modals/SettingsModal';
import {
  baseGroups,
  stressGroups,
} from './settingsFixtureData';
import type { SettingsFixtureRenderProps } from './SettingsModalFixtureHarness';
import './settings-ab.css';

type VariantKind = 'A' | 'B';
type ModelsSubTab = 'channels' | 'quotas' | 'catalogs';
type ChannelFilterKind = 'all' | 'enabled' | 'alert' | 'droid';

const HARNESS_SHORT: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  droid: 'Droid',
  antigravity: 'Antigravity',
  dsh: 'DSH',
};

const PAGE_SIZE = 10;
const RAW_MACHINE_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;

function summarizeDiagnostic(raw?: string | null): { headline: string; raw: string | null } {
  if (!raw || !raw.trim()) return { headline: '状态异常，请展开查看诊断', raw: null };
  const clean = raw.trim();
  if (/ECONNREFUSED|127\.0\.0\.1/.test(clean)) {
    return { headline: '本地网关连接被拒绝，请确认服务已启动', raw: clean };
  }
  if (RAW_MACHINE_RE.test(clean)) {
    return { headline: '探测命令执行异常或节点超时，已保留原始诊断', raw: clean };
  }
  if (clean.length > 42) {
    return { headline: `${clean.slice(0, 40)}…`, raw: clean };
  }
  return { headline: clean, raw: null };
}

function compactUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const shortPath = u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 12) : '';
    const combined = `${u.host}${shortPath}`;
    return combined.length > 34 ? `${combined.slice(0, 33)}…` : combined;
  } catch {
    return rawUrl.length > 34 ? `${rawUrl.slice(0, 33)}…` : rawUrl;
  }
}

function shortTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function channelHealthTone(ch: ModelChannelItem): 'ok' | 'warn' | 'alert' | 'soft' {
  if (!ch.enabled) return 'soft';
  if (ch.lastProbeOk === false || ch.usageSummary?.status === 'exhausted') return 'alert';
  if (ch.usageSummary?.factoryPools?.standard.exhausted) return 'alert';
  if (
    ch.usageSummary?.status === 'warning' ||
    ch.usageSummary?.factoryPools?.standard.warning
  ) {
    return 'warn';
  }
  return 'ok';
}

function channelSummaryMetric(ch: ModelChannelItem): string {
  const fp = ch.usageSummary?.factoryPools;
  if (ch.wireProtocol === 'factory_subscription' && fp) {
    const std = fp.standard.exhausted ? 'Std 耗尽' : `Std 余 ${fp.standard.effectiveRemainingPct}%`;
    const core = fp.core.exhausted ? 'Core 耗尽' : `Core 余 ${fp.core.effectiveRemainingPct}%`;
    return `${std} · ${core}`;
  }
  if (ch.usageSummary?.budgetUsedPercent != null) {
    return `预算已用 ${Math.round(ch.usageSummary.budgetUsedPercent)}%`;
  }
  return `${ch.models.length} 模型`;
}

export function SettingsModalProposal({
  variant,
  props,
}: {
  variant: VariantKind;
  props: SettingsFixtureRenderProps;
}) {
  const { scenario, hosts, quotas, modelCatalogs, modelChannels } = props;
  const activePrimary: 'models' | 'hosts' | 'appearance' | 'security' =
    props.tab === 'quotas' ? 'models' : props.tab;
  const [subTab, setSubTab] = useState<ModelsSubTab>(
    scenario.initialSubTab ?? (props.tab === 'quotas' ? 'quotas' : 'channels'),
  );
  const [channelsState, setChannelsState] = useState<ModelChannelItem[]>(modelChannels);
  const [search, setSearch] = useState('');
  const [filterKind, setFilterKind] = useState<ChannelFilterKind>('all');
  const [visibleChannelsCount, setVisibleChannelsCount] = useState(PAGE_SIZE);
  const [selectedChannelId, setSelectedChannelId] = useState<string>(modelChannels[0]?.id ?? '');
  const [editingChannel, setEditingChannel] = useState<ModelChannelItem | null>(() =>
    scenario.openChannelForm ? (modelChannels.find((c) => c.id === 'ch_openrouter') ?? modelChannels[0] ?? null) : null,
  );
  const [formSlotOpen, setFormSlotOpen] = useState(false);
  const [formBudgetOpen, setFormBudgetOpen] = useState(false);
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [hostFilterId, setHostFilterId] = useState<string>('all');
  const [catalogSearch, setCatalogSearch] = useState('');
  const [visibleCatalogsCount, setVisibleCatalogsCount] = useState(PAGE_SIZE);
  const [expandedCatalogs, setExpandedCatalogs] = useState<Record<string, boolean>>({});
  const [visibleQuotaHostsCount, setVisibleQuotaHostsCount] = useState(4);
  const [addingGroupSlug, setAddingGroupSlug] = useState<string | null>(null);
  const [addModelInput, setAddModelInput] = useState('gpt-5.4');
  const [groupsState, setGroupsState] = useState<ModelGroupItem[]>(
    scenario.stress ? stressGroups : baseGroups,
  );
  const [codexInfoOpenId, setCodexInfoOpenId] = useState<string | null>(null);
  const [legacyBannerOpen, setLegacyBannerOpen] = useState(false);
  const [collapsedHostIds, setCollapsedHostIds] = useState<Record<string, boolean>>({});

  const nowMs = Date.parse('2026-12-31T01:30:00.000Z');
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const onlineHosts = useMemo(() => activeHosts.filter((h) => h.online), [activeHosts]);
  const legacyHosts = useMemo(
    () =>
      onlineHosts.filter(
        (h) =>
          Array.isArray(h.capabilities) &&
          (!h.capabilities.includes('channels.custom') ||
            !h.capabilities.includes('channels.factory_subscription')),
      ),
    [onlineHosts],
  );
  const channelById = useMemo(
    () => new Map(channelsState.map((c) => [c.id, c])),
    [channelsState],
  );

  const quotaWarnCount = useMemo(
    () =>
      (quotas ?? []).filter((q) => {
        const d = resolveQuotaDisplay(q, nowMs);
        return d.warning || d.exhausted;
      }).length,
    [quotas, nowMs],
  );

  const filteredChannels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return channelsState.filter((ch) => {
      if (filterKind === 'enabled' && !ch.enabled) return false;
      if (filterKind === 'alert' && channelHealthTone(ch) !== 'alert' && channelHealthTone(ch) !== 'warn') {
        return false;
      }
      if (filterKind === 'droid' && ch.wireProtocol !== 'factory_subscription') return false;
      if (!q) return true;
      return (
        ch.name.toLowerCase().includes(q) ||
        ch.baseUrl.toLowerCase().includes(q) ||
        ch.models.some((m) => m.id.toLowerCase().includes(q))
      );
    });
  }, [channelsState, search, filterKind]);

  const selectedChannel =
    filteredChannels.find((c) => c.id === selectedChannelId) ?? filteredChannels[0] ?? null;

  const filteredCatalogs = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return modelCatalogs.filter((cat) => {
      if (hostFilterId !== 'all' && cat.hostId !== hostFilterId) return false;
      if (!q) return true;
      const hostName = hosts.find((h) => h.id === cat.hostId)?.name ?? cat.hostId;
      return (
        hostName.toLowerCase().includes(q) ||
        cat.harness.toLowerCase().includes(q) ||
        cat.models.some((m) => m.id.toLowerCase().includes(q))
      );
    });
  }, [modelCatalogs, hostFilterId, catalogSearch, hosts]);

  const navItems: ReadonlyArray<{
    key: 'models' | 'hosts' | 'appearance' | 'security';
    label: string;
    icon: ReactNode;
    badge?: string | null;
    warn?: boolean;
  }> = [
    {
      key: 'models',
      label: '模型与配额',
      icon: <BrainIcon size={15} />,
      badge: quotaWarnCount > 0 ? `${quotaWarnCount}` : `${channelsState.filter((c) => c.enabled).length}`,
      warn: quotaWarnCount > 0,
    },
    {
      key: 'hosts',
      label: '宿主机与连接',
      icon: <ServerIcon size={15} />,
      badge: `${onlineHosts.length}/${activeHosts.length}`,
    },
    {
      key: 'appearance',
      label: '外观与偏好',
      icon: <ContrastIcon size={15} />,
    },
    {
      key: 'security',
      label: '安全与审计',
      icon: <ShieldIcon size={15} />,
    },
  ];

  function renderSubTabsToolbar() {
    let rightActions: ReactNode = null;
    if (subTab === 'channels' && !editingChannel) {
      rightActions = (
        <>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-channel-opener="factory-droid"
            onClick={() => setEditingChannel(channelsState[0] ?? null)}
          >
            + Droid 账号
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-channel-opener="create"
            onClick={() => setEditingChannel(channelsState[1] ?? channelsState[0] ?? null)}
          >
            + 添加渠道
          </Button>
        </>
      );
    } else if (subTab === 'quotas') {
      rightActions = (
        <>
          <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
            <ZapIcon size={12} /> 订阅看板
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={scenario.quotasMode === 'loading'}
            onClick={() => {}}
          >
            <RefreshIcon size={12} /> 刷新额度
          </Button>
        </>
      );
    } else if (subTab === 'catalogs') {
      rightActions = (
        <DisabledHint disabled={onlineHosts.length === 0} reason="当前无在线宿主机，重连后可刷新目录">
          <Button type="button" size="sm" variant="primary" disabled={onlineHosts.length === 0} onClick={() => {}}>
            <RefreshIcon size={12} /> 刷新目录
          </Button>
        </DisabledHint>
      );
    }

    return (
      <div className="cc-sab-toolbar">
        <div className="cc-sab-subtabs" role="tablist" aria-label="模型与配额子页面">
          <button
            type="button"
            role="tab"
            id="cc-models-tab-channels"
            aria-controls="cc-models-panel-channels"
            aria-selected={subTab === 'channels'}
            className={`cc-sab-subtab${subTab === 'channels' ? ' is-active' : ''}`}
            onClick={() => {
              setSubTab('channels');
              setEditingChannel(null);
            }}
          >
            <span className="cc-sab-subtab-label">自定义渠道</span>
            <span className="cc-sab-subtab-num mono">{channelsState.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="cc-models-tab-quotas"
            aria-controls="cc-models-panel-quotas"
            aria-selected={subTab === 'quotas'}
            className={`cc-sab-subtab${subTab === 'quotas' ? ' is-active' : ''}`}
            onClick={() => setSubTab('quotas')}
          >
            <span className="cc-sab-subtab-label">实时额度</span>
            {quotaWarnCount > 0 && (
              <span className="cc-sab-subtab-num is-warn mono">{quotaWarnCount}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            id="cc-models-tab-catalogs"
            aria-controls="cc-models-panel-catalogs"
            aria-selected={subTab === 'catalogs'}
            className={`cc-sab-subtab${subTab === 'catalogs' ? ' is-active' : ''}`}
            onClick={() => setSubTab('catalogs')}
          >
            <span className="cc-sab-subtab-label">主机目录</span>
            <span className="cc-sab-subtab-num mono">{modelCatalogs.length}</span>
          </button>
        </div>
        {rightActions && <div className="cc-sab-toolbar-actions">{rightActions}</div>}
      </div>
    );
  }

  function renderLegacyNotice() {
    if (legacyHosts.length === 0) return null;
    return (
      <div className="cc-sab-quiet-notice">
        <div className="cc-sab-quiet-notice-head">
          <div className="cc-sab-notice-lead">
            <span className="cc-sab-sig is-warn" aria-hidden="true">▲</span>
            <span>
              {legacyHosts.length} 台在线主机（{legacyHosts[0]!.name}）版本低于 v0.4.15，升级后支持自定义渠道与双池派发
            </span>
          </div>
          <button
            type="button"
            className="cc-sab-inline-link-btn"
            aria-expanded={legacyBannerOpen}
            onClick={() => setLegacyBannerOpen((v) => !v)}
          >
            {legacyBannerOpen ? '收起说明' : '升级说明'}
          </button>
        </div>
        {legacyBannerOpen && (
          <div className="cc-sab-dir-meta">
            前往「宿主机与连接」复制一键升级命令；密钥保存与双池监控当前已立即可用，升级后即可直接派发。
          </div>
        )}
      </div>
    );
  }

  function renderChannelForm(ch: ModelChannelItem) {
    const routing = describeChannelRouting(
      ch.wireProtocol,
      ch.carrierHarness,
      ch.authMode,
      ch.customHeaderKeys.length > 0,
    );
    return (
      <form className="cc-sab-form v3-channel-form-card" noValidate onSubmit={(e) => { e.preventDefault(); setEditingChannel(null); }}>
        <div className="cc-sab-detail-head">
          <div>
            <h3 className="cc-sab-detail-title">编辑渠道 · {ch.name}</h3>
            <div className="cc-sab-dir-meta">
              <span>密钥经云端 AES-256-GCM 加密存储 · {routing.label}</span>
            </div>
          </div>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditingChannel(null)}>
            返回列表
          </Button>
        </div>

        <div className="cc-sab-form-grid-2">
          <label className="cc-field">
            <span className="cc-label">渠道显示名称</span>
            <input className="cc-input" defaultValue={ch.name} />
          </label>
          <label className="cc-field">
            <span className="cc-label">Base URL</span>
            <input className="cc-input mono" defaultValue={ch.baseUrl} />
          </label>
        </div>

        <div className="cc-sab-form-grid-3">
          <div className="cc-field">
            <span className="cc-label">上游接口协议</span>
            <StudioSelect
              ariaLabel="上游接口协议"
              value={ch.wireProtocol}
              onChange={() => {}}
              options={[
                { value: ch.wireProtocol, label: WIRE_PROTOCOL_SHORT[ch.wireProtocol] },
                { value: 'auto', label: '全协议自动' },
              ]}
            />
          </div>
          <div className="cc-field">
            <span className="cc-label">承载引擎</span>
            <StudioSelect
              ariaLabel="承载引擎"
              value={ch.carrierHarness}
              onChange={() => {}}
              options={[
                { value: 'claude', label: 'Claude Code' },
                { value: 'codex', label: 'Codex CLI' },
                { value: 'droid', label: 'Factory Droid' },
              ]}
            />
          </div>
          <div className="cc-field">
            <span className="cc-label">鉴权模式</span>
            <StudioSelect
              ariaLabel="鉴权模式"
              value={ch.authMode}
              onChange={() => {}}
              options={[
                { value: 'bearer', label: 'Bearer Token' },
                { value: 'x_api_key', label: 'x-api-key' },
                { value: 'none', label: '免鉴权' },
              ]}
            />
          </div>
        </div>

        <div className="cc-sab-form-grid-2">
          <label className="cc-field">
            <span className="cc-label">API Key（已加密保存 {ch.apiKeyMasked || '未设置'}）</span>
            <input type="password" className="cc-input mono" placeholder="留空保持不变，输入新密钥覆盖" />
          </label>
          <div className="cc-field" style={{ justifyContent: 'flex-end' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Button type="button" size="sm" variant="default" onClick={() => {}}>
                <RefreshIcon size={12} /> 探测并拉取模型
              </Button>
            </div>
          </div>
        </div>

        <div className="cc-sab-form-section">
          <button
            type="button"
            className="cc-sab-collapse-btn"
            aria-expanded={formSlotOpen}
            onClick={() => setFormSlotOpen((v) => !v)}
          >
            <span>Claude Code 槽位映射（可选 · 默认跟随主模型）</span>
            <span className="cc-sab-collapse-toggle mono">{formSlotOpen ? '收起' : '展开'}</span>
          </button>
          {formSlotOpen && (
            <div className="cc-sab-form-grid-3">
              <label className="cc-field">
                <span className="cc-label">Opus 槽位</span>
                <input className="cc-input mono" defaultValue={ch.slotMapping.opusModel ?? ''} placeholder="留空跟随主模型" />
              </label>
              <label className="cc-field">
                <span className="cc-label">Sonnet 槽位</span>
                <input className="cc-input mono" defaultValue={ch.slotMapping.sonnetModel ?? ''} placeholder="留空跟随主模型" />
              </label>
              <label className="cc-field">
                <span className="cc-label">Haiku 槽位</span>
                <input className="cc-input mono" defaultValue={ch.slotMapping.haikuModel ?? ''} placeholder="轻量高速模型" />
              </label>
            </div>
          )}
        </div>

        <div className="cc-sab-form-section">
          <button
            type="button"
            className="cc-sab-collapse-btn"
            aria-expanded={formBudgetOpen}
            onClick={() => setFormBudgetOpen((v) => !v)}
          >
            <span>软预算与限流自动切换（可选）</span>
            <span className="cc-sab-collapse-toggle mono">{formBudgetOpen ? '收起' : '展开'}</span>
          </button>
          {formBudgetOpen && (
            <div className="cc-sab-form-grid-2">
              <label className="cc-field">
                <span className="cc-label">周期金额上限 (USD)</span>
                <input type="number" step="any" className="cc-input mono" defaultValue={ch.budget.maxCostUsd ?? ''} />
              </label>
              <label className="cc-field">
                <span className="cc-label">预警百分比 (%)</span>
                <input type="number" className="cc-input mono" defaultValue={ch.budget.warnAtPercent ?? 80} />
              </label>
            </div>
          )}
        </div>

        <div className="cc-sab-form-footer">
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditingChannel(null)}>
            取消
          </Button>
          <Button type="submit" size="sm" variant="primary">
            保存渠道配置
          </Button>
        </div>
      </form>
    );
  }

  function renderChannelDetailsPanel(ch: ModelChannelItem) {
    const tone = channelHealthTone(ch);
    const routing = describeChannelRouting(
      ch.wireProtocol,
      ch.carrierHarness,
      ch.authMode,
      ch.customHeaderKeys.length > 0,
    );
    const diag = ch.lastProbeOk === false ? summarizeDiagnostic(ch.lastProbeError) : null;
    const fp = ch.usageSummary?.factoryPools;
    const budgetPct = ch.usageSummary?.budgetUsedPercent;

    return (
      <div className="cc-sab-detail-pane">
        <div className="cc-sab-detail-head">
          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
            <h3 className="cc-sab-detail-title">{ch.name}</h3>
            <div className="cc-sab-dir-meta" style={{ marginTop: 4 }}>
              <span className={`cc-sab-status-word is-${tone}`}>
                {!ch.enabled ? '已停用' : tone === 'alert' ? '需处理' : tone === 'warn' ? '额度偏紧' : '连通正常'}
              </span>
              <span>·</span>
              <span>{HARNESS_SHORT[ch.carrierHarness] ?? ch.carrierHarness}</span>
              <span>·</span>
              <span>{WIRE_PROTOCOL_SHORT[ch.wireProtocol]}</span>
              <span>·</span>
              <span>{routing.label}</span>
            </div>
          </div>
          <div className="cc-sab-row-actions">
            <button type="button" className="cc-sab-act-btn" onClick={() => {}}>
              测试连通
            </button>
            <button
              type="button"
              className="cc-sab-act-btn"
              data-channel-opener={`edit:${ch.id}`}
              onClick={() => setEditingChannel(ch)}
            >
              编辑
            </button>
            <button
              type="button"
              className="cc-sab-act-btn"
              onClick={() =>
                setChannelsState((prev) =>
                  prev.map((item) => (item.id === ch.id ? { ...item, enabled: !item.enabled } : item)),
                )
              }
            >
              {ch.enabled ? '停用' : '启用'}
            </button>
            <button
              type="button"
              className={`cc-sab-act-btn ${armedDeleteId === ch.id ? 'is-armed' : 'is-danger'}`}
              onClick={() => setArmedDeleteId((cur) => (cur === ch.id ? null : ch.id))}
            >
              {armedDeleteId === ch.id ? '确认删除？' : '删除'}
            </button>
          </div>
        </div>

        <div className="cc-sab-kv-grid">
          <div className="cc-sab-kv-cell">
            <span className="cc-sab-kv-label">接入端点</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <span className="cc-sab-kv-val mono" style={{ fontSize: 'var(--fs-meta)' }}>{ch.baseUrl}</span>
              <button
                type="button"
                className="cc-sab-act-btn"
                aria-label={`复制 ${ch.name} Base URL`}
                onClick={() => setCopiedId(ch.id)}
              >
                {copiedId === ch.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </button>
            </div>
          </div>
          <div className="cc-sab-kv-cell">
            <span className="cc-sab-kv-label">凭证与模型</span>
            <span className="cc-sab-kv-val mono" style={{ fontSize: 'var(--fs-meta)' }}>
              {ch.authMode === 'none' ? '免鉴权' : ch.apiKeyMasked || '未设置'} · {ch.models.length} 个模型
              {ch.lastProbedAt ? ` · ${shortTime(ch.lastProbedAt)} 探测` : ''}
            </span>
          </div>
        </div>

        {ch.wireProtocol === 'factory_subscription' && fp && (
          <div className="cc-sab-section-block">
            <div className="cc-sab-section-head">
              <span className="cc-sab-kv-label">
                官方订阅双池{fp.accountEmail ? ` · ${fp.accountEmail}` : ''}
              </span>
              <span className="cc-sab-dir-meta-num mono">{shortTime(fp.sampledAt)} 同步</span>
            </div>
            {[
              { label: 'Standard 池 (Claude/GPT)', p: fp.standard },
              { label: 'Droid Core 池 (DeepSeek/Qwen)', p: fp.core },
            ].map(({ label, p }) => {
              const fillTone = p.exhausted ? 'is-alert' : p.warning ? 'is-warn' : '';
              return (
                <div key={label} style={{ display: 'grid', gap: 4 }}>
                  <div className="cc-sab-meter-row">
                    <span className="cc-sab-kv-label">{label}</span>
                    <span className={`cc-sab-status-word ${p.exhausted ? 'is-alert' : p.warning ? 'is-warn' : 'is-ok'} mono`}>
                      {p.exhausted ? '已耗尽' : `剩余 ${p.effectiveRemainingPct}%`}
                    </span>
                  </div>
                  <div
                    className="cc-sab-meter-track"
                    role="progressbar"
                    aria-label={`${label} 剩余配额`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={p.exhausted ? 0 : p.effectiveRemainingPct}
                  >
                    {!p.exhausted && (
                      <div
                        className={`cc-sab-meter-fill ${fillTone}`}
                        style={{ width: `${Math.max(2, p.effectiveRemainingPct)}%` }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {budgetPct != null && (
          <div className="cc-sab-section-block">
            <div className="cc-sab-meter-row">
              <span className="cc-sab-kv-label mono">
                月用量 {ch.usageSummary.sessions} 会话 · {ch.usageSummary.totalTokens.toLocaleString()} tokens · ${ch.usageSummary.estimatedCostUsd.toFixed(2)}
              </span>
              <span className={`cc-sab-status-word ${budgetPct >= 100 ? 'is-alert' : budgetPct >= 80 ? 'is-warn' : 'is-ok'} mono`}>
                已用 {Math.round(budgetPct)}%
              </span>
            </div>
            <div
              className="cc-sab-meter-track"
              role="progressbar"
              aria-label={`${ch.name} 软预算已用比例`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, Math.round(budgetPct))}
            >
              <div
                className={`cc-sab-meter-fill ${budgetPct >= 100 ? 'is-alert' : budgetPct >= 80 ? 'is-warn' : ''}`}
                style={{ width: `${Math.min(100, Math.max(2, budgetPct))}%` }}
              />
            </div>
          </div>
        )}

        {diag && (
          <div className="cc-sab-quiet-notice">
            <div className="cc-sab-notice-lead">
              <span className="cc-sab-sig is-alert" aria-hidden="true">!</span>
              <span>{diag.headline}</span>
            </div>
            {diag.raw && (
              <details data-visual-diagnostic="1">
                <summary className="cc-sab-inline-link-btn">查看原始诊断</summary>
                <pre className="cc-sab-diag-pre mono">{diag.raw}</pre>
              </details>
            )}
          </div>
        )}

        <div className="cc-sab-section-block">
          <span className="cc-sab-kv-label">已配置模型（默认：{ch.models.find((m) => m.isDefault)?.id ?? ch.models[0]?.id}）</span>
          <div className="cc-sab-catalog-preview mono">
            {ch.models.map((m) => m.id).join('  ·  ')}
          </div>
        </div>
      </div>
    );
  }

  function renderChannelsSubTab() {
    if (editingChannel) {
      return renderChannelForm(editingChannel);
    }

    if (channelsState.length === 0) {
      return (
        <div className="cc-sab-section-block">
          <StatePanel
            compact
            variant="empty"
            title="尚未添加自定义模型渠道"
            description="选择常用预设模板一键带入协议配置，密钥仅 AES-256-GCM 加密存储且零污染本机 CLI 配置。"
          />
          <div className="cc-sab-preset-grid">
            {CHANNEL_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="cc-sab-preset-card"
                data-channel-opener={`preset:${p.id}`}
                onClick={() => {}}
              >
                <strong style={{ fontSize: 'var(--fs-body)', color: 'var(--text-1)' }}>{p.label}</strong>
                <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--text-2)' }}>{p.subtitle}</span>
              </button>
            ))}
          </div>
        </div>
      );
    }

    const filterRow = (
      <div className="cc-sab-filter-bar">
        <input
          className="cc-sab-search-input"
          aria-label="筛选自定义模型渠道"
          placeholder={`搜索 ${channelsState.length} 个渠道（名称、域名或模型）…`}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setVisibleChannelsCount(PAGE_SIZE);
          }}
        />
        <div className="cc-sab-filter-pills" role="group" aria-label="渠道状态筛选">
          {(
            [
              ['all', '全部'],
              ['enabled', '已启用'],
              ['alert', '异常/预警'],
              ['droid', 'Droid 双池'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={`cc-sab-pill-btn${filterKind === k ? ' is-active' : ''}`}
              aria-pressed={filterKind === k}
              onClick={() => {
                setFilterKind(k);
                setVisibleChannelsCount(PAGE_SIZE);
              }}
            >
              {lbl}
            </button>
          ))}
        </div>
        {search.trim() || filterKind !== 'all' ? (
          <button
            type="button"
            className="cc-sab-inline-link-btn"
            onClick={() => {
              setSearch('');
              setFilterKind('all');
            }}
          >
            重置筛选
          </button>
        ) : (
          <span className="cc-sab-count-meta mono" aria-live="polite">
            {filteredChannels.length} 项
          </span>
        )}
      </div>
    );

    const visibleItems = filteredChannels.slice(0, visibleChannelsCount);
    const remaining = filteredChannels.length - visibleItems.length;

    if (variant === 'B') {
      return (
        <div className="cc-sab-section-block">
          {renderLegacyNotice()}
          {filterRow}
          {filteredChannels.length === 0 ? (
            <StatePanel
              compact
              variant="filtered-empty"
              title="未找到匹配的渠道"
              description="调整关键词或筛选条件后重试。"
              actionLabel="重置筛选"
              onAction={() => {
                setSearch('');
                setFilterKind('all');
              }}
            />
          ) : (
            <div className="cc-sab-split-b">
              <div className="cc-sab-master-rail" role="listbox" aria-label="自定义渠道目录">
                {visibleItems.map((ch) => {
                  const tone = channelHealthTone(ch);
                  const isSel = selectedChannel?.id === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      role="option"
                      aria-selected={isSel}
                      data-testid={`channel-card-${ch.slug}`}
                      className={`cc-sab-master-item${isSel ? ' is-selected' : ''}`}
                      onClick={() => setSelectedChannelId(ch.id)}
                    >
                      <span className={`cc-sab-sig is-${tone}`} aria-hidden="true">
                        {tone === 'alert' ? '!' : tone === 'warn' ? '▲' : tone === 'soft' ? '○' : '●'}
                      </span>
                      <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                        <span className="cc-sab-master-name">{ch.name}</span>
                        <span className="cc-sab-master-sub mono">
                          {HARNESS_SHORT[ch.carrierHarness] ?? ch.carrierHarness} · {channelSummaryMetric(ch)}
                        </span>
                      </span>
                    </button>
                  );
                })}
                {remaining > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setVisibleChannelsCount((c) => c + PAGE_SIZE)}
                  >
                    显示更多 (+{remaining})
                  </Button>
                )}
              </div>
              {selectedChannel && renderChannelDetailsPanel(selectedChannel)}
            </div>
          )}
        </div>
      );
    }

    // Plan A: Calm single-column directory list (2–3 lines per row, details folded on demand)
    return (
      <div className="cc-sab-section-block">
        {renderLegacyNotice()}
        {filterRow}
        {filteredChannels.length === 0 ? (
          <StatePanel
            compact
            variant="filtered-empty"
            title="未找到匹配的渠道"
            description="调整关键词或筛选条件后重试。"
            actionLabel="重置筛选"
            onAction={() => {
              setSearch('');
              setFilterKind('all');
            }}
          />
        ) : (
          <>
            <div className="cc-sab-dir-surface">
              {visibleItems.map((ch) => {
                const tone = channelHealthTone(ch);
                const diag = ch.lastProbeOk === false ? summarizeDiagnostic(ch.lastProbeError) : null;
                const fp = ch.usageSummary?.factoryPools;
                const hasExpandableDetails = Boolean(diag || fp || ch.usageSummary?.budgetUsedPercent != null);
                return (
                  <div
                    key={ch.id}
                    data-testid={`channel-card-${ch.slug}`}
                    className={`cc-sab-dir-row${!ch.enabled ? ' is-disabled' : ''}`}
                  >
                    <div className="cc-sab-dir-row-top">
                      <div className="cc-sab-dir-lead">
                        <span className={`cc-sab-sig is-${tone}`} aria-hidden="true">
                          {tone === 'alert' ? '!' : tone === 'warn' ? '▲' : tone === 'soft' ? '○' : '●'}
                        </span>
                        <div className="cc-sab-dir-body">
                          <div className="cc-sab-dir-title-line">
                            <span className="cc-sab-dir-title">{ch.name}</span>
                            <span className="cc-sab-dir-identity">
                              {HARNESS_SHORT[ch.carrierHarness] ?? ch.carrierHarness} · {WIRE_PROTOCOL_SHORT[ch.wireProtocol]}
                            </span>
                            {tone === 'alert' && <span className="cc-sab-status-word is-alert">异常</span>}
                            {tone === 'warn' && <span className="cc-sab-status-word is-warn">预警</span>}
                            {!ch.enabled && <span className="cc-sab-status-word is-soft">已停用</span>}
                          </div>
                          <div className="cc-sab-dir-meta">
                            <span className="mono">{compactUrl(ch.baseUrl)}</span>
                            <span>·</span>
                            <span className="cc-sab-dir-meta-num mono">{channelSummaryMetric(ch)}</span>
                            {diag && (
                              <>
                                <span>·</span>
                                <span className="cc-sab-diag-headline">
                                  {diag.headline}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="cc-sab-row-actions">
                        <button
                          type="button"
                          className="cc-sab-act-btn"
                          aria-label={`复制 ${ch.name} Base URL`}
                          onClick={() => setCopiedId(ch.id)}
                        >
                          {copiedId === ch.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        </button>
                        <button type="button" className="cc-sab-act-btn" onClick={() => {}}>
                          测试
                        </button>
                        <button
                          type="button"
                          className="cc-sab-act-btn"
                          data-channel-opener={`edit:${ch.id}`}
                          onClick={() => setEditingChannel(ch)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="cc-sab-act-btn"
                          onClick={() =>
                            setChannelsState((prev) =>
                              prev.map((item) => (item.id === ch.id ? { ...item, enabled: !item.enabled } : item)),
                            )
                          }
                        >
                          {ch.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          className={`cc-sab-act-btn ${armedDeleteId === ch.id ? 'is-armed' : 'is-danger'}`}
                          onClick={() => setArmedDeleteId((cur) => (cur === ch.id ? null : ch.id))}
                        >
                          {armedDeleteId === ch.id ? '确认？' : '删除'}
                        </button>
                      </div>
                    </div>

                    {hasExpandableDetails && (
                      <details className="cc-sab-details-inline" data-visual-diagnostic="1">
                        <summary>
                          {diag ? '诊断与双池明细' : fp ? '展开双池进度' : '展开用量明细'}
                        </summary>
                        <div className="cc-sab-details-body">
                          <div className="cc-sab-dir-meta mono">
                            <span>完整地址：{ch.baseUrl}</span>
                            <span>· 密钥 {ch.authMode === 'none' ? '免鉴权' : ch.apiKeyMasked || '未设置'}</span>
                          </div>
                          {fp && (
                            <div className="cc-sab-dir-meta mono">
                              <span>Standard 余 {fp.standard.effectiveRemainingPct}% · Core 余 {fp.core.effectiveRemainingPct}%</span>
                            </div>
                          )}
                          {diag?.raw && <pre className="cc-sab-diag-pre mono">{diag.raw}</pre>}
                        </div>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
            {remaining > 0 && (
              <div className="cc-sab-pager">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setVisibleChannelsCount((c) => c + PAGE_SIZE)}
                >
                  显示更多（剩余 {remaining} 条）
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  function renderQuotasSubTab() {
    if (scenario.quotasMode === 'loading') {
      return (
        <StatePanel
          compact
          variant="loading"
          title="正在加载额度与切换策略…"
          description="同步各宿主机实时窗口额度与跨引擎等价模型组。"
        />
      );
    }

    if (scenario.quotasMode === 'error') {
      return (
        <StatePanel
          compact
          variant="error"
          title="加载额度配置失败"
          description="无法连接配额采样服务（503 Service Unavailable），且当前无在线宿主机。"
          actionLabel="重试加载"
          onAction={() => {}}
        />
      );
    }

    const allQuotas = quotas ?? [];
    const filteredHosts =
      hostFilterId === 'all'
        ? activeHosts
        : activeHosts.filter((h) => h.id === hostFilterId);
    const displayedHosts = filteredHosts.slice(0, visibleQuotaHostsCount);
    const equivGroups = groupsState.filter((g) => g.slug !== 'default-fallback');
    const fallbackGroup = groupsState.find((g) => g.slug === 'default-fallback');

    const hostsQuotaColumn = (
      <div className="cc-sab-section-block">
        <div className="cc-sab-section-head">
          <h3 className="cc-sab-section-title">宿主机实时额度</h3>
          {activeHosts.length > 1 && (
            <div className="cc-sab-filter-pills" role="group" aria-label="按宿主机筛选额度">
              <button
                type="button"
                className={`cc-sab-pill-btn${hostFilterId === 'all' ? ' is-active' : ''}`}
                onClick={() => setHostFilterId('all')}
              >
                全部主机
              </button>
              {activeHosts.slice(0, 3).map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`cc-sab-pill-btn${hostFilterId === h.id ? ' is-active' : ''}`}
                  onClick={() => setHostFilterId(h.id)}
                >
                  {h.name.slice(0, 12)}
                </button>
              ))}
            </div>
          )}
        </div>

        {displayedHosts.map((h) => {
          const hostQs = allQuotas.filter((q) => q.hostId === h.id).slice(0, 6);
          const isHostOpen = !collapsedHostIds[h.id];
          return (
            <section key={h.id} className="cc-sab-dir-surface">
              <button
                type="button"
                className="cc-sab-host-toggle"
                aria-expanded={isHostOpen}
                onClick={() =>
                  setCollapsedHostIds((prev) => ({ ...prev, [h.id]: !prev[h.id] }))
                }
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  width: '100%',
                  padding: '10px 16px',
                  border: 0,
                  borderBottom: isHostOpen ? '1px solid var(--hair)' : 0,
                  background: 'transparent',
                  cursor: 'pointer',
                  textAlign: 'left',
                  font: 'inherit',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <span className={`cc-sab-sig ${h.online ? 'is-ok' : 'is-soft'}`} aria-hidden="true">●</span>
                  <strong style={{ fontSize: 'var(--fs-body)', color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                    {h.name}
                  </strong>
                  <span className="cc-sab-dir-meta-num mono">{h.os}/{h.arch} · {hostQs.length} 项</span>
                </span>
                <span className={`cc-sab-status-word ${h.online ? 'is-ok' : 'is-soft'}`}>
                  {h.online ? '在线' : '离线'}
                </span>
              </button>

              {isHostOpen && (hostQs.length === 0 ? (
                <div className="cc-sab-quota-row">
                  <div className="cc-sab-quota-row-top">
                    <span className="cc-sab-dir-meta">暂无额度快照，采集或运行一次会话后自动上报。</span>
                    {h.online && (
                      <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
                        立即采集
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                hostQs.map((q) => {
                  const disp = resolveQuotaDisplay(q, nowMs);
                  const exhausted = disp.remainingPct !== null ? disp.remainingPct <= 0 : disp.exhausted;
                  const warning = !exhausted && (disp.warning || (disp.remainingPct !== null && disp.remainingPct <= 20));
                  const tone = exhausted ? 'alert' : warning ? 'warn' : 'ok';
                  const targetName = q.modelKey.startsWith('channel:')
                    ? channelById.get(q.modelKey.slice('channel:'.length))?.name ?? q.modelKey.slice('channel:'.length)
                    : disp.displayTargetLabel;
                  return (
                    <div key={q.id} className="cc-sab-quota-row">
                      <div className="cc-sab-quota-row-top">
                        <div className="cc-sab-quota-target">
                          <span className="cc-sab-dir-identity">
                            {HARNESS_SHORT[q.harness] ?? q.harness}
                          </span>
                          <span className="cc-sab-quota-name">{targetName}</span>
                          {q.harness === 'codex' && !q.modelKey.startsWith('channel:') && disp.codexMeta && (
                            <button
                              type="button"
                              className="cc-sab-act-btn v4-quota-info-btn"
                              aria-label="查看 Codex 订阅账户与重置卡详情"
                              aria-expanded={codexInfoOpenId === q.id}
                              onClick={() => setCodexInfoOpenId((cur) => (cur === q.id ? null : q.id))}
                            >
                              <InfoIcon size={13} />
                              {disp.codexMeta.resetCredits?.availableCount
                                ? `重置卡×${disp.codexMeta.resetCredits.availableCount}`
                                : '详情'}
                            </button>
                          )}
                        </div>
                        <div className="cc-sab-quota-metric">
                          <span className={`cc-sab-status-word is-${tone} mono`}>
                            {exhausted
                              ? `${disp.windowLabel} 已耗尽`
                              : disp.remainingPct !== null
                                ? `${disp.windowLabel} 余 ${disp.remainingPct}%`
                                : q.status}
                          </span>
                          {(q.source === 'passive_event' || q.source === 'soft_budget') && exhausted && (
                            <button type="button" className="cc-sab-act-btn" onClick={() => {}}>
                              清除标记
                            </button>
                          )}
                        </div>
                      </div>
                      <div
                        className="cc-sab-meter-track"
                        role="progressbar"
                        aria-label={`${targetName} 剩余额度`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={exhausted ? 0 : (disp.remainingPct ?? 0)}
                      >
                        {!exhausted && disp.remainingPct !== null && (
                          <div
                            className={`cc-sab-meter-fill ${warning ? 'is-warn' : ''}`}
                            style={{ width: `${Math.max(2, disp.remainingPct)}%` }}
                          />
                        )}
                      </div>
                      <div className="cc-sab-dir-meta mono">
                        <span>{disp.sourceLabel}</span>
                        {disp.weeklyRemainingPct !== null && (
                          <span>· 周余 {disp.weeklyRemainingPct}%</span>
                        )}
                        {disp.resetText && <span>· {disp.resetText}后重置</span>}
                      </div>
                      {codexInfoOpenId === q.id && disp.codexMeta && (
                        <div className="cc-sab-details-body">
                          <div className="cc-sab-dir-meta mono">
                            <span>账户：{disp.codexMeta.accountEmail || '未采集'}</span>
                            <span>· 方案：{disp.codexMeta.planLabel}</span>
                            <span>· 可用重置卡：{disp.codexMeta.resetCredits?.availableCount ?? 0} 张</span>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              ))}
            </section>
          );
        })}

        {filteredHosts.length > visibleQuotaHostsCount && (
          <div className="cc-sab-pager">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setVisibleQuotaHostsCount((c) => c + 4)}
            >
              展开其余宿主机 ({filteredHosts.length - visibleQuotaHostsCount})
            </Button>
          </div>
        )}
      </div>
    );

    const groupsColumn = (
      <div className="cc-sab-section-block">
        <div className="cc-sab-section-head">
          <h3 className="cc-sab-section-title">等价切换组与备选链</h3>
          <span className="cc-sab-section-sub">限流时按序无损接管</span>
        </div>

        {[...equivGroups, ...(fallbackGroup ? [fallbackGroup] : [])].map((group) => {
          const isFallback = group.slug === 'default-fallback';
          return (
            <div key={group.slug} className="cc-sab-dir-surface">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '10px 16px',
                  borderBottom: '1px solid var(--hair)',
                  flexWrap: 'wrap',
                }}
              >
                <strong style={{ fontSize: 'var(--fs-body)', color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                  {group.name}
                </strong>
                <button
                  type="button"
                  className="cc-sab-act-btn"
                  onClick={() => setAddingGroupSlug((cur) => (cur === group.slug ? null : group.slug))}
                >
                  {addingGroupSlug === group.slug ? '收起添加' : '+ 添加成员'}
                </button>
              </div>

              <div>
                {group.members.map((m, idx) => {
                  const ch = m.channelId ? channelById.get(m.channelId) : undefined;
                  const missing = Boolean(m.channelId && !ch);
                  return (
                    <div key={`${group.slug}-${idx}-${m.model}`} className="cc-sab-member-row">
                      <div className="cc-sab-member-info">
                        <span className="cc-sab-dir-meta-num mono">{String(idx + 1).padStart(2, '0')}</span>
                        <span className="cc-sab-dir-identity">{HARNESS_SHORT[m.harness] ?? m.harness}</span>
                        <span className="cc-sab-member-model mono">{m.model}</span>
                        {m.channelId && (
                          <span className={`cc-sab-member-tag${missing ? ' is-alert' : ''}`}>
                            {ch ? ch.name : '已删除渠道'}
                          </span>
                        )}
                      </div>
                      <div className="cc-sab-row-actions">
                        <span className="cc-sab-dir-meta-num mono">{m.effort}</span>
                        {isFallback && (
                          <>
                            <button
                              type="button"
                              className="cc-sab-act-btn"
                              aria-label={`上移 ${m.model}`}
                              disabled={idx === 0}
                              onClick={() => {}}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="cc-sab-act-btn"
                              aria-label={`下移 ${m.model}`}
                              disabled={idx === group.members.length - 1}
                              onClick={() => {}}
                            >
                              ↓
                            </button>
                          </>
                        )}
                        {group.members.length > 1 && (
                          <button
                            type="button"
                            className="cc-sab-act-btn is-danger"
                            aria-label={`移除 ${m.model}`}
                            onClick={() =>
                              setGroupsState((prev) =>
                                prev.map((g) =>
                                  g.slug === group.slug
                                    ? { ...g, members: g.members.filter((_, i) => i !== idx) }
                                    : g,
                                ),
                              )
                            }
                          >
                            ×
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {addingGroupSlug === group.slug && (
                <div style={{ padding: '10px 16px', background: 'var(--well)', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    className="cc-sab-search-input mono"
                    aria-label={`为「${group.name}」输入模型 ID`}
                    value={addModelInput}
                    onChange={(e) => setAddModelInput(e.target.value)}
                  />
                  <Button type="button" size="sm" variant="default" onClick={() => setAddingGroupSlug(null)}>
                    确认添加
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );

    return (
      <div className={variant === 'B' ? 'cc-sab-quotas-split-b' : 'cc-sab-quotas-stack-a'}>
        {hostsQuotaColumn}
        {groupsColumn}
      </div>
    );
  }

  function renderCatalogsSubTab() {
    const visibleCatalogs = filteredCatalogs.slice(0, visibleCatalogsCount);
    const remaining = filteredCatalogs.length - visibleCatalogs.length;

    return (
      <div className="cc-sab-section-block">
        <div className="cc-sab-filter-bar">
          <input
            className="cc-sab-search-input"
            aria-label="搜索主机或模型 ID"
            placeholder={`搜索 ${modelCatalogs.length} 组目录（主机名、引擎或模型 ID）…`}
            value={catalogSearch}
            onChange={(e) => {
              setCatalogSearch(e.target.value);
              setVisibleCatalogsCount(PAGE_SIZE);
            }}
          />
          {variant === 'B' && (
            <div className="cc-sab-filter-pills" role="group" aria-label="按宿主机筛选目录">
              <button
                type="button"
                className={`cc-sab-pill-btn${hostFilterId === 'all' ? ' is-active' : ''}`}
                onClick={() => setHostFilterId('all')}
              >
                全部主机
              </button>
              {activeHosts.slice(0, 3).map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`cc-sab-pill-btn${hostFilterId === h.id ? ' is-active' : ''}`}
                  onClick={() => setHostFilterId(h.id)}
                >
                  {h.name.slice(0, 12)}
                </button>
              ))}
            </div>
          )}
          <span className="cc-sab-count-meta mono">{filteredCatalogs.length} 组</span>
        </div>

        <div className="cc-sab-dir-surface">
          {visibleCatalogs.map((cat: StoredHarnessCatalogItem) => {
            const key = `${cat.hostId}:${cat.harness}`;
            const hostObj: HostItem | undefined = hosts.find((h) => h.id === cat.hostId);
            const hostName = hostObj?.name ?? cat.hostId;
            const hostOffline = Boolean(hostObj && !hostObj.online);
            const isExpanded = Boolean(expandedCatalogs[key]);
            const hasErr = Boolean(cat.error);
            const diag = hasErr ? summarizeDiagnostic(cat.error) : null;
            const previewText =
              cat.models.length > 0
                ? `${cat.models.slice(0, 3).map((m) => m.id).join(' · ')}${cat.models.length > 3 ? ` 等 ${cat.models.length} 个模型` : ''}`
                : diag?.headline ?? '未检测到可用模型';

            return (
              <div key={key} className="cc-sab-dir-row">
                <div className="cc-sab-dir-row-top">
                  <div className="cc-sab-dir-lead">
                    <span
                      className={`cc-sab-sig ${hasErr ? 'is-alert' : hostOffline ? 'is-soft' : 'is-ok'}`}
                      aria-hidden="true"
                    >
                      {hasErr ? '!' : hostOffline ? '○' : '●'}
                    </span>
                    <div className="cc-sab-dir-body">
                      <div className="cc-sab-dir-title-line">
                        <span className="cc-sab-dir-title">
                          {HARNESS_SHORT[cat.harness] ?? cat.harness} · {hostName}
                        </span>
                        <span className="cc-sab-dir-meta-num mono">
                          {cat.models.length > 0 ? `${cat.models.length} 模型` : '无模型'} · {shortTime(cat.updatedAt) || '未知'}
                        </span>
                      </div>
                      <div className="cc-sab-catalog-preview mono">{previewText}</div>
                    </div>
                  </div>
                  <div className="cc-sab-row-actions">
                    {cat.models.length > 0 && (
                      <button
                        type="button"
                        className="cc-sab-act-btn"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedCatalogs((prev) => ({ ...prev, [key]: !prev[key] }))}
                      >
                        {isExpanded ? '收起' : `查看全部 (${cat.models.length})`}
                      </button>
                    )}
                    <DisabledHint disabled={hostOffline} reason={`宿主机「${hostName}」当前离线`}>
                      <button
                        type="button"
                        className="cc-sab-act-btn"
                        disabled={hostOffline}
                        onClick={() => {}}
                      >
                        刷新
                      </button>
                    </DisabledHint>
                  </div>
                </div>

                {isExpanded && cat.models.length > 0 && (
                  <div className="cc-sab-details-inline">
                    <div className="cc-sab-details-body">
                      <div className="cc-sab-catalog-model-grid">
                        {cat.models.map((m) => (
                          <div key={m.id} className="cc-sab-catalog-model-item mono">
                            {m.id}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {diag?.raw && (
                  <details className="cc-sab-details-inline" data-visual-diagnostic="1">
                    <summary>查看原始诊断</summary>
                    <div className="cc-sab-details-body">
                      <pre className="cc-sab-diag-pre mono">{diag.raw}</pre>
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>

        {remaining > 0 && (
          <div className="cc-sab-pager">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setVisibleCatalogsCount((c) => c + PAGE_SIZE)}
            >
              显示更多（剩余 {remaining} 组）
            </Button>
          </div>
        )}
      </div>
    );
  }

  function renderMainContent() {
    if (activePrimary !== 'models') {
      const label = navItems.find((n) => n.key === activePrimary)?.label ?? '';
      return (
        <Banner tone="info">
          当前展示 Batch 1（Slice 0 公共骨架 + 模型与配额）方案 {variant}；同级「{label}」已排入 Batch 2–4，并受共用导航骨架保护。
        </Banner>
      );
    }

    return (
      <>
        {renderSubTabsToolbar()}
        {subTab === 'channels' && (
          <div id="cc-models-panel-channels" role="tabpanel" aria-labelledby="cc-models-tab-channels">
            {renderChannelsSubTab()}
          </div>
        )}
        {subTab === 'quotas' && (
          <div id="cc-models-panel-quotas" role="tabpanel" aria-labelledby="cc-models-tab-quotas">
            {renderQuotasSubTab()}
          </div>
        )}
        {subTab === 'catalogs' && (
          <div id="cc-models-panel-catalogs" role="tabpanel" aria-labelledby="cc-models-tab-catalogs">
            {renderCatalogsSubTab()}
          </div>
        )}
      </>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`设置中心方案 ${variant}`}
      className="v3-modal-backdrop v3-settings-backdrop"
    >
      <div className="v3-modal-card wide cc-sab-modal">
        <div className="cc-sab-head">
          <div className="cc-sab-head-brand">
            <h2 className="cc-sab-head-title">设置中心</h2>
            <span className="cc-sab-head-variant-tag mono">
              {variant === 'A' ? '方案 A · 左导航单列' : '方案 B · 顶栏主从'}
            </span>
          </div>

          {variant === 'B' && (
            <nav className="cc-sab-top-nav-b" aria-label="设置分组">
              {navItems.map((item) => {
                const isAct = activePrimary === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={isAct ? 'page' : undefined}
                    className={`cc-sab-top-tab${isAct ? ' is-active' : ''}`}
                    onClick={() => props.onTabChange(item.key as SettingsModalTab)}
                  >
                    <span className="cc-sab-top-tab-label">{item.label}</span>
                    {item.badge && (
                      <>
                        <span className={`cc-sab-nav-count mono${item.warn ? ' is-warn' : ''}`}>
                          {item.badge}
                        </span>
                        {item.warn && (
                          <>
                            <span className="cc-sab-warn-dot" aria-hidden="true" />
                            <span className="cc-sr-only">{item.badge} 项告警</span>
                          </>
                        )}
                      </>
                    )}
                  </button>
                );
              })}
            </nav>
          )}

          <button
            type="button"
            className="cc-sab-close-btn"
            aria-label="关闭"
            onClick={() => {}}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        {variant === 'A' ? (
          <div className="cc-sab-layout-a">
            <nav className="cc-sab-rail-a" aria-label="设置分组">
              {navItems.map((item) => {
                const isAct = activePrimary === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={isAct ? 'page' : undefined}
                    className={`cc-sab-rail-item${isAct ? ' is-active' : ''}`}
                    onClick={() => props.onTabChange(item.key as SettingsModalTab)}
                  >
                    <span className="cc-sab-rail-ic">{item.icon}</span>
                    <span className="cc-sab-rail-label">{item.label}</span>
                    {item.badge && (
                      <>
                        <span className={`cc-sab-nav-count mono${item.warn ? ' is-warn' : ''}`}>
                          {item.badge}
                        </span>
                        {item.warn && (
                          <>
                            <span className="cc-sab-warn-dot" aria-hidden="true" />
                            <span className="cc-sr-only">{item.badge} 项告警</span>
                          </>
                        )}
                      </>
                    )}
                  </button>
                );
              })}
            </nav>
            <div className="cc-sab-main">{renderMainContent()}</div>
          </div>
        ) : (
          <div className="cc-sab-main">{renderMainContent()}</div>
        )}
      </div>
    </div>
  );
}
