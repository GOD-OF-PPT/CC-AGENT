import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type ModelPricingCatalogResponse,
  type ProjectItem,
  type UsageAnalyticsResponse,
  type UsageAnalyticsSeriesPoint,
} from '../../lib/api';
import { formatUiError } from '../../lib/uiError';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StudioSelect,
} from '../../components/ui/primitives';
import { CloseIcon, DownloadIcon, RefreshIcon, SlidersIcon } from '../../components/ui/icons';

export interface UsageAnalyticsPageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  modelChannels?: ModelChannelItem[];
  embedded?: boolean;
  onOpenTask: (taskId: string) => void;
}

type PeriodPreset = '1' | '7' | '30' | '90' | 'custom';
type GranularityOption = 'auto' | 'hour' | 'day' | 'week' | 'month';
type ChartStackMode = 'token_kind' | 'harness' | 'orchestration';
type BreakdownTab = 'harness_channel' | 'model_effort' | 'project_host' | 'orchestration_role' | 'top_tasks';

const ORCHESTRATION_LABELS: Record<string, string> = {
  manual: '手动交互对话',
  goal: '🎯 Goal Mode 自动推进',
  automation: '定时自动化任务',
  watchdog: '防停守护 (Watchdog)',
  workflow: '多步骤工作流',
  team: '多智能体团队协作',
  external_takeover: '本机外部会话接管',
};

const ROLE_LABELS: Record<string, string> = {
  primary: '主执行会话',
  supervisor: '旁路监督 (Supervisor)',
  cross_reviewer: '独立交叉审查',
  orchestrator: '编排经理 (Orchestrator)',
  designer: '架构/设计师',
  implementer: '编码实现者',
  reviewer: '验收审查员',
};

const HARNESS_COLORS: Record<string, string> = {
  codex: 'var(--blue)',
  claude: 'var(--purple)',
  droid: 'var(--green)',
  antigravity: 'var(--amber)',
  dsh: '#14b8a6',
  pty: 'var(--dim)',
};

const ORCH_COLORS: Record<string, string> = {
  manual: 'var(--blue)',
  goal: 'var(--purple)',
  automation: 'var(--amber)',
  watchdog: '#f97316',
  workflow: 'var(--green)',
  team: '#06b6d4',
  external_takeover: 'var(--dim)',
};

function fmtCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtUsd(v: number): string {
  if (v <= 0) return '$0.00';
  if (v < 1) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function triggerFileDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toCsvCell(val: unknown): string {
  const s = String(val ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function UsageAnalyticsPage({
  projects,
  hosts = [],
  modelChannels = [],
  embedded = false,
  onOpenTask,
}: UsageAnalyticsPageProps) {
  const [period, setPeriod] = useState<PeriodPreset>('30');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [granularity, setGranularity] = useState<GranularityOption>('auto');
  const [projectId, setProjectId] = useState('');
  const [hostId, setHostId] = useState('');
  const [harness, setHarness] = useState('');
  const [billingFilter, setBillingFilter] = useState('');
  const [orchestrationSource, setOrchestrationSource] = useState('');

  const [stackMode, setStackMode] = useState<ChartStackMode>('token_kind');
  const [activeTab, setActiveTab] = useState<BreakdownTab>('harness_channel');
  const [hoveredBucket, setHoveredBucket] = useState<string | null>(null);

  const [data, setData] = useState<UsageAnalyticsResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Pricing override panel state
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingCatalog, setPricingCatalog] = useState<ModelPricingCatalogResponse | null>(null);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [pricingNotice, setPricingNotice] = useState<string | null>(null);
  const [pricingPattern, setPricingPattern] = useState('');
  const [pricingDisplayName, setPricingDisplayName] = useState('');
  const [pricingInput, setPricingInput] = useState('');
  const [pricingCacheWrite, setPricingCacheWrite] = useState('');
  const [pricingCacheRead, setPricingCacheRead] = useState('');
  const [pricingOutput, setPricingOutput] = useState('');

  const fetchAnalytics = useCallback(
    async (isManual = false) => {
      if (isManual) setRefreshing(true);
      setError(null);
      try {
        const tzOffsetMinutes = new Date().getTimezoneOffset();
        const isCustom = period === 'custom' && customFrom;
        const res = await usageApi.analytics({
          ...(isCustom
            ? {
                from: new Date(`${customFrom}T00:00:00`).toISOString(),
                to: customTo
                  ? new Date(`${customTo}T23:59:59.999`).toISOString()
                  : new Date().toISOString(),
              }
            : { days: Number(period === 'custom' ? 30 : period) }),
          ...(granularity !== 'auto' ? { granularity } : {}),
          tzOffsetMinutes,
          ...(projectId ? { projectId } : {}),
          ...(hostId ? { hostId } : {}),
          ...(harness ? { harness } : {}),
          ...(billingFilter === '__subscription__'
            ? { billingKind: 'subscription' as const }
            : billingFilter === '__byok__'
              ? { billingKind: 'byok_api' as const }
              : billingFilter
                ? { channelId: billingFilter }
                : {}),
          ...(orchestrationSource ? { orchestrationSource } : {}),
        });
        setData(res);
      } catch (err) {
        setError(formatUiError(err, '加载 Token 多维用量统计失败'));
      } finally {
        setInitialLoading(false);
        if (isManual) setRefreshing(false);
      }
    },
    [period, customFrom, customTo, granularity, projectId, hostId, harness, billingFilter, orchestrationSource],
  );

  useEffect(() => {
    void fetchAnalytics(false);
  }, [fetchAnalytics]);

  const loadPricing = useCallback(async () => {
    setPricingBusy(true);
    try {
      const cat = await usageApi.pricing();
      setPricingCatalog(cat);
    } catch (err) {
      setError(formatUiError(err, '加载单价配置失败'));
    } finally {
      setPricingBusy(false);
    }
  }, []);

  useEffect(() => {
    if (pricingOpen && !pricingCatalog) {
      void loadPricing();
    }
  }, [pricingOpen, pricingCatalog, loadPricing]);

  async function handleSavePricingOverride() {
    const pat = pricingPattern.trim();
    const inP = Number(pricingInput);
    const outP = Number(pricingOutput);
    if (!pat || !Number.isFinite(inP) || inP < 0 || !Number.isFinite(outP) || outP < 0) {
      setPricingNotice('请填写模型匹配名以及有效的输入/输出单价（$/1M tokens）');
      return;
    }
    setPricingBusy(true);
    setPricingNotice(null);
    try {
      await usageApi.upsertPricing({
        modelPattern: pat,
        displayName: pricingDisplayName.trim() || pat,
        inputPricePer1M: inP,
        ...(pricingCacheWrite.trim() !== '' ? { cacheWritePricePer1M: Number(pricingCacheWrite) } : {}),
        ...(pricingCacheRead.trim() !== '' ? { cacheReadPricePer1M: Number(pricingCacheRead) } : {}),
        outputPricePer1M: outP,
      });
      setPricingPattern('');
      setPricingDisplayName('');
      setPricingInput('');
      setPricingCacheWrite('');
      setPricingCacheRead('');
      setPricingOutput('');
      setPricingNotice(`已保存「${pat}」自定义单价并刷新统计`);
      await Promise.all([loadPricing(), fetchAnalytics(false)]);
    } catch (err) {
      setPricingNotice(formatUiError(err, '保存自定义单价失败'));
    } finally {
      setPricingBusy(false);
    }
  }

  async function handleDeletePricingOverride(id: string) {
    setPricingBusy(true);
    try {
      await usageApi.deletePricing(id);
      setPricingNotice('已删除自定义单价覆盖');
      await Promise.all([loadPricing(), fetchAnalytics(false)]);
    } catch (err) {
      setPricingNotice(formatUiError(err, '删除失败'));
    } finally {
      setPricingBusy(false);
    }
  }

  function handleExportJson() {
    if (!data) return;
    triggerFileDownload(
      `cc-agent-token-usage-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(data, null, 2),
      'application/json;charset=utf-8',
    );
  }

  function handleExportCsv() {
    if (!data) return;
    const headers = [
      'bucket',
      'label',
      'turns',
      'uncached_input_tokens',
      'cache_write_tokens',
      'cache_read_tokens',
      'output_tokens',
      'reasoning_tokens',
      'total_tokens',
      'actual_cost_usd',
      'subscription_equivalent_usd',
    ];
    const lines = [
      headers.join(','),
      ...data.series.map((s) =>
        [
          s.bucket,
          s.label,
          s.turns,
          s.uncachedInputTokens,
          s.cacheWriteTokens,
          s.cacheReadTokens,
          s.outputTokens,
          s.reasoningTokens,
          s.totalTokens,
          s.actualCostUsd,
          s.subscriptionEquivalentUsd,
        ]
          .map(toCsvCell)
          .join(','),
      ),
    ];
    triggerFileDownload(
      `cc-agent-token-usage-${new Date().toISOString().slice(0, 10)}.csv`,
      lines.join('\n'),
      'text/csv;charset=utf-8',
    );
  }

  const maxBucketTotal = useMemo(() => {
    if (!data || data.series.length === 0) return 1;
    return Math.max(1, ...data.series.map((s) => s.totalTokens));
  }, [data]);

  const activePoint: UsageAnalyticsSeriesPoint | null = useMemo(() => {
    if (!data || data.series.length === 0) return null;
    if (hoveredBucket) {
      return data.series.find((s) => s.bucket === hoveredBucket) ?? data.series[data.series.length - 1] ?? null;
    }
    return data.series[data.series.length - 1] ?? null;
  }, [data, hoveredBucket]);

  const getStackSegments = useCallback(
    (pt: UsageAnalyticsSeriesPoint): Array<{ key: string; label: string; value: number; color: string }> => {
      if (stackMode === 'harness') {
        return Object.entries(pt.byHarness)
          .filter(([, v]) => v > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => ({
            key: k,
            label: k,
            value: v,
            color: HARNESS_COLORS[k] ?? 'var(--dim)',
          }));
      }
      if (stackMode === 'orchestration') {
        return Object.entries(pt.byOrchestration)
          .filter(([, v]) => v > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => ({
            key: k,
            label: ORCHESTRATION_LABELS[k] ?? k,
            value: v,
            color: ORCH_COLORS[k] ?? 'var(--dim)',
          }));
      }
      return [
        { key: 'cacheRead', label: '缓存命中', value: pt.cacheReadTokens, color: 'var(--green)' },
        { key: 'uncachedInput', label: '未缓存输入', value: pt.uncachedInputTokens, color: 'var(--blue)' },
        { key: 'cacheWrite', label: '缓存写入', value: pt.cacheWriteTokens, color: 'var(--amber)' },
        { key: 'output', label: '输出(含推理)', value: pt.outputTokens, color: 'var(--purple)' },
      ].filter((seg) => seg.value > 0);
    },
    [stackMode],
  );

  const hasActiveFilters = Boolean(projectId || hostId || harness || billingFilter || orchestrationSource);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      {!embedded && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 240px' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>Token 多维用量统计</h1>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
              五维 Token 解构（未缓存 / 缓存命中 / 缓存写入 / 输出 / 推理）· 双轨成本（实付 API + 订阅等价价值）
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Button
              type="button"
              size="sm"
              onClick={() => setPricingOpen((v) => !v)}
              aria-expanded={pricingOpen}
            >
              <SlidersIcon size={13} />
              <span>单价配置</span>
            </Button>
            <Button type="button" size="sm" disabled={!data} onClick={handleExportCsv}>
              <DownloadIcon size={13} />
              <span>导出 CSV</span>
            </Button>
            <Button type="button" size="sm" disabled={!data} onClick={handleExportJson}>
              <span>JSON</span>
            </Button>
            <Button
              type="button"
              size="sm"
              loading={refreshing}
              loadingLabel="刷新中…"
              disabled={refreshing || initialLoading}
              onClick={() => void fetchAnalytics(true)}
            >
              <RefreshIcon size={12} />
              <span>刷新</span>
            </Button>
          </div>
        </div>
      )}

      {/* Multi-Dimensional Filter Bar */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 10,
          border: '1px solid var(--hair)',
          background: 'var(--surface)',
        }}
      >
        <div className="v3-segmented" role="group" aria-label="时间区间">
          {(
            [
              ['1', '今日'],
              ['7', '7天'],
              ['30', '30天'],
              ['90', '90天'],
              ['custom', '自定义'],
            ] as Array<[PeriodPreset, string]>
          ).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              aria-pressed={period === val}
              className={period === val ? 'active' : ''}
              onClick={() => setPeriod(val)}
            >
              {lbl}
            </button>
          ))}
        </div>

        {period === 'custom' && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <input
              type="date"
              aria-label="开始日期"
              className="cc-input"
              style={{ height: 28, padding: '0 6px', fontSize: 12 }}
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
            />
            <span style={{ color: 'var(--dim)' }}>至</span>
            <input
              type="date"
              aria-label="结束日期"
              className="cc-input"
              style={{ height: 28, padding: '0 6px', fontSize: 12 }}
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
            />
          </div>
        )}

        <StudioSelect
          aria-label="聚合粒度"
          value={granularity}
          onChange={(v) => setGranularity(v as GranularityOption)}
          options={[
            { value: 'auto', label: '粒度：自动' },
            { value: 'hour', label: '按小时' },
            { value: 'day', label: '按天' },
            { value: 'week', label: '按周' },
            { value: 'month', label: '按月' },
          ]}
        />

        <StudioSelect
          aria-label="按项目筛选"
          value={projectId}
          onChange={setProjectId}
          options={[
            { value: '', label: '全部项目' },
            ...projects.map((p) => ({ value: p.id, label: p.name })),
          ]}
        />

        {hosts.length > 0 && (
          <StudioSelect
            aria-label="按宿主机筛选"
            value={hostId}
            onChange={setHostId}
            options={[
              { value: '', label: '全部主机' },
              ...hosts.map((h) => ({ value: h.id, label: h.name })),
            ]}
          />
        )}

        <StudioSelect
          aria-label="按引擎筛选"
          value={harness}
          onChange={setHarness}
          options={[
            { value: '', label: '全部引擎' },
            { value: 'codex', label: 'Codex' },
            { value: 'claude', label: 'Claude Code' },
            { value: 'droid', label: 'Factory Droid' },
            { value: 'antigravity', label: 'Antigravity' },
            { value: 'dsh', label: 'DeepSeek (dsh)' },
          ]}
        />

        <StudioSelect
          aria-label="按计费渠道筛选"
          value={billingFilter}
          onChange={setBillingFilter}
          options={[
            { value: '', label: '全部计费来源' },
            { value: '__subscription__', label: '仅官方订阅制' },
            { value: '__byok__', label: '仅自定义 API (BYOK)' },
            ...modelChannels.map((c) => ({ value: c.id, label: `渠道：${c.name}` })),
          ]}
        />

        <StudioSelect
          aria-label="按编排来源筛选"
          value={orchestrationSource}
          onChange={setOrchestrationSource}
          options={[
            { value: '', label: '全部编排来源' },
            { value: 'manual', label: '手动交互' },
            { value: 'goal', label: '🎯 Goal Mode' },
            { value: 'automation', label: '定时自动化' },
            { value: 'watchdog', label: '防停守护' },
            { value: 'workflow', label: '多步工作流' },
            { value: 'team', label: '多智能体团队' },
            { value: 'external_takeover', label: '外部会话接管' },
          ]}
        />

        {hasActiveFilters && (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setProjectId('');
              setHostId('');
              setHarness('');
              setBillingFilter('');
              setOrchestrationSource('');
            }}
          >
            重置筛选
          </Button>
        )}

        {embedded && (
          <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
            <Button type="button" size="sm" onClick={() => setPricingOpen((v) => !v)}>
              <SlidersIcon size={12} />
              <span>单价</span>
            </Button>
            <Button type="button" size="sm" disabled={!data} onClick={handleExportCsv}>
              <span>CSV</span>
            </Button>
            <Button
              type="button"
              size="sm"
              loading={refreshing}
              disabled={refreshing || initialLoading}
              onClick={() => void fetchAnalytics(true)}
            >
              <span>刷新</span>
            </Button>
          </div>
        )}
      </div>

      {error && (
        <Banner
          tone="error"
          onDismiss={() => setError(null)}
          action={
            <Button type="button" size="sm" onClick={() => void fetchAnalytics(true)}>
              重试
            </Button>
          }
        >
          {error}
        </Banner>
      )}

      {/* Custom Model Pricing Overrides Panel */}
      {pricingOpen && (
        <Card
          title="模型单价与订阅折算配置 ($ USD / 1M Tokens)"
          subtitle="自定义规则优先于渠道与内置公开参考价，保存后立即重算全部历史与当前统计"
          action={
            <button
              type="button"
              className="cc-mini-btn"
              aria-label="关闭单价配置"
              onClick={() => setPricingOpen(false)}
            >
              <CloseIcon size={12} />
            </button>
          }
        >
          {pricingNotice && (
            <Banner tone="green" onDismiss={() => setPricingNotice(null)}>
              {pricingNotice}
            </Banner>
          )}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
              gap: 8,
              alignItems: 'end',
            }}
          >
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              模型 ID / 前缀 *
              <input
                className="cc-input"
                placeholder="如 gpt-6.2-sol"
                value={pricingPattern}
                onChange={(e) => setPricingPattern(e.target.value)}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              显示名
              <input
                className="cc-input"
                placeholder="选填"
                value={pricingDisplayName}
                onChange={(e) => setPricingDisplayName(e.target.value)}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              输入 ($/1M) *
              <input
                className="cc-input mono"
                type="number"
                step="0.01"
                placeholder="2.5"
                value={pricingInput}
                onChange={(e) => setPricingInput(e.target.value)}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              缓存写 ($/1M)
              <input
                className="cc-input mono"
                type="number"
                step="0.01"
                placeholder="默认 1.25x"
                value={pricingCacheWrite}
                onChange={(e) => setPricingCacheWrite(e.target.value)}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              缓存读 ($/1M)
              <input
                className="cc-input mono"
                type="number"
                step="0.01"
                placeholder="默认 0.1x"
                value={pricingCacheRead}
                onChange={(e) => setPricingCacheRead(e.target.value)}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--dim)' }}>
              输出 ($/1M) *
              <input
                className="cc-input mono"
                type="number"
                step="0.01"
                placeholder="10.0"
                value={pricingOutput}
                onChange={(e) => setPricingOutput(e.target.value)}
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={pricingBusy}
              onClick={() => void handleSavePricingOverride()}
            >
              保存单价
            </Button>
          </div>

          {pricingCatalog && pricingCatalog.overrides.length > 0 && (
            <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dim)' }}>已生效的自定义覆盖</div>
              {pricingCatalog.overrides.map((ov) => (
                <div
                  key={ov.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--hair)',
                    fontSize: 12,
                  }}
                >
                  <div>
                    <strong className="mono">{ov.modelPattern}</strong>
                    {ov.displayName && ov.displayName !== ov.modelPattern && (
                      <span style={{ color: 'var(--dim)', marginLeft: 6 }}>({ov.displayName})</span>
                    )}
                  </div>
                  <div className="mono" style={{ color: 'var(--dim)' }}>
                    In ${ov.inputPricePer1M} · CW ${ov.cacheWritePricePer1M} · CR ${ov.cacheReadPricePer1M} · Out ${ov.outputPricePer1M}
                  </div>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    disabled={pricingBusy}
                    onClick={() => void handleDeletePricingOverride(ov.id)}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}

          {pricingCatalog && (
            <details style={{ marginTop: 10 }}>
              <summary style={{ fontSize: 11.5, color: 'var(--dim)', cursor: 'pointer' }}>
                查看内置公开 API 参考价表 ({pricingCatalog.publicPresets.length} 组主流模型)
              </summary>
              <div style={{ display: 'grid', gap: 4, marginTop: 6, fontSize: 11.5 }}>
                {pricingCatalog.publicPresets.map((p) => (
                  <div
                    key={p.pattern}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '4px 8px',
                      borderRadius: 6,
                      background: 'var(--bg)',
                    }}
                  >
                    <span>
                      <strong>{p.displayName}</strong> <span className="mono" style={{ color: 'var(--dim)' }}>({p.pattern})</span>
                    </span>
                    <span className="mono" style={{ color: 'var(--dim)' }}>
                      In ${p.inputPricePer1M} / CW ${p.cacheWritePricePer1M} / CR ${p.cacheReadPricePer1M} / Out ${p.outputPricePer1M}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </Card>
      )}

      {initialLoading && !data ? (
        <StatePanel variant="loading" title="正在加载多维 Token 用量统计…" />
      ) : !data ? (
        <StatePanel
          variant="error"
          title="加载失败"
          description={error || '无法连接服务端拉取多维用量数据，请重试。'}
          actionLabel="重新加载"
          onAction={() => void fetchAnalytics(true)}
        />
      ) : (
        <>
          {/* 5-Card KPI Overview */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
              gap: 10,
            }}
          >
            <div className="cc-kpi-tile" style={{ gridColumn: 'span 1' }}>
              <div className="cc-kpi-label">总消耗 Token</div>
              <strong className="cc-kpi-value mono">{fmtCompactTokens(data.totals.totalTokens)}</strong>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }} className="mono">
                精确 {data.totals.totalTokens.toLocaleString()}
              </div>
            </div>

            <div className="cc-kpi-tile">
              <div className="cc-kpi-label">提示词缓存命中率</div>
              <strong className="cc-kpi-value mono" style={{ color: 'var(--green)' }}>
                {data.totals.cacheHitRate.toFixed(1)}%
              </strong>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }} className="mono">
                命中 {fmtCompactTokens(data.totals.cacheReadTokens)} · 写入 {fmtCompactTokens(data.totals.cacheWriteTokens)}
              </div>
            </div>

            <div className="cc-kpi-tile">
              <div className="cc-kpi-label">实付 API 费用 (BYOK)</div>
              <strong className="cc-kpi-value mono" style={{ color: 'var(--blue)' }}>
                {fmtUsd(data.totals.actualCostUsd)}
              </strong>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>自定义 API 渠道实付</div>
            </div>

            <div className="cc-kpi-tile">
              <div className="cc-kpi-label">官方订阅等价价值</div>
              <strong className="cc-kpi-value mono" style={{ color: 'var(--purple)' }}>
                {fmtUsd(data.totals.subscriptionEquivalentUsd)}
              </strong>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>订阅制按 API 单价折算</div>
            </div>

            <div className="cc-kpi-tile">
              <div className="cc-kpi-label">活跃会话 · 回合 · 限流</div>
              <strong className="cc-kpi-value mono">
                {data.totals.tasks} / {data.totals.turns}
              </strong>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }} className="mono">
                均 {fmtCompactTokens(data.totals.avgTokensPerTurn)}/轮 · 限流{' '}
                <span style={{ color: data.totals.rateLimits > 0 ? 'var(--amber)' : 'var(--green)' }}>
                  {data.totals.rateLimits}
                </span>
              </div>
            </div>
          </div>

          {/* 5-Part Token Proportion Bar */}
          <Card
            title="五维 Token 构成与趋势"
            subtitle={data.disclaimer}
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Badge tone="default">
                  精确 {data.totals.exactTurns} 轮
                  {data.totals.estimatedTurns > 0 ? ` · 估算 ${data.totals.estimatedTurns} 轮` : ''}
                </Badge>
                <div className="v3-segmented" role="group" aria-label="图表堆叠方式">
                  <button
                    type="button"
                    className={stackMode === 'token_kind' ? 'active' : ''}
                    onClick={() => setStackMode('token_kind')}
                  >
                    按 Token 构成
                  </button>
                  <button
                    type="button"
                    className={stackMode === 'harness' ? 'active' : ''}
                    onClick={() => setStackMode('harness')}
                  >
                    按执行引擎
                  </button>
                  <button
                    type="button"
                    className={stackMode === 'orchestration' ? 'active' : ''}
                    onClick={() => setStackMode('orchestration')}
                  >
                    按编排来源
                  </button>
                </div>
              </div>
            }
          >
            {/* 5-segment horizontal proportion strip */}
            {data.totals.totalTokens > 0 && (
              <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
                <div
                  aria-label="Token 五维占比条"
                  style={{
                    display: 'flex',
                    height: 10,
                    borderRadius: 999,
                    overflow: 'hidden',
                    background: 'var(--bg)',
                    border: '1px solid var(--hair)',
                  }}
                >
                  {[
                    { k: 'cr', v: data.totals.cacheReadTokens, c: 'var(--green)' },
                    { k: 'ui', v: data.totals.uncachedInputTokens, c: 'var(--blue)' },
                    { k: 'cw', v: data.totals.cacheWriteTokens, c: 'var(--amber)' },
                    { k: 'out', v: data.totals.outputTokens, c: 'var(--purple)' },
                  ].map((seg) =>
                    seg.v > 0 ? (
                      <div
                        key={seg.k}
                        style={{
                          width: `${Math.max(0.5, (seg.v / data.totals.totalTokens) * 100)}%`,
                          background: seg.c,
                        }}
                      />
                    ) : null,
                  )}
                </div>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '6px 14px',
                    fontSize: 11.5,
                    color: 'var(--dim)',
                  }}
                  className="mono"
                >
                  <span>
                    <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--green)', marginRight: 5 }} />
                    缓存命中 {fmtCompactTokens(data.totals.cacheReadTokens)}
                  </span>
                  <span>
                    <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--blue)', marginRight: 5 }} />
                    未缓存输入 {fmtCompactTokens(data.totals.uncachedInputTokens)}
                  </span>
                  <span>
                    <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--amber)', marginRight: 5 }} />
                    缓存写入 {fmtCompactTokens(data.totals.cacheWriteTokens)}
                  </span>
                  <span>
                    <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: 'var(--purple)', marginRight: 5 }} />
                    总输出 {fmtCompactTokens(data.totals.outputTokens)}
                    {data.totals.reasoningTokens > 0
                      ? `（含推理 ${fmtCompactTokens(data.totals.reasoningTokens)}）`
                      : ''}
                  </span>
                </div>
              </div>
            )}

            {/* Stacked Bar Time-Series Chart */}
            {data.series.length > 0 ? (
              <div style={{ display: 'grid', gap: 10 }}>
                <div
                  role="img"
                  aria-label="Token 消耗时间趋势图"
                  style={{
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: data.series.length > 24 ? 3 : 6,
                    height: 156,
                    padding: '10px 8px 4px',
                    borderRadius: 8,
                    background: 'var(--bg)',
                    border: '1px solid var(--hair)',
                    overflowX: 'auto',
                  }}
                >
                  {data.series.map((pt) => {
                    const barHeightPct = Math.max(4, Math.round((pt.totalTokens / maxBucketTotal) * 100));
                    const segs = getStackSegments(pt);
                    const isFocused = activePoint?.bucket === pt.bucket;
                    return (
                      <button
                        key={pt.bucket}
                        type="button"
                        onMouseEnter={() => setHoveredBucket(pt.bucket)}
                        onFocus={() => setHoveredBucket(pt.bucket)}
                        title={`${pt.label} · 总计 ${pt.totalTokens.toLocaleString()} tok · ${pt.turns} 轮`}
                        style={{
                          flex: '1 0 18px',
                          maxWidth: 42,
                          height: '100%',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'flex-end',
                          alignItems: 'center',
                          gap: 4,
                          padding: 0,
                          border: 'none',
                          background: 'transparent',
                          cursor: 'pointer',
                          opacity: hoveredBucket && !isFocused ? 0.65 : 1,
                        }}
                      >
                        <div
                          style={{
                            width: '100%',
                            height: `${barHeightPct}%`,
                            minHeight: 4,
                            borderRadius: '4px 4px 2px 2px',
                            overflow: 'hidden',
                            display: 'flex',
                            flexDirection: 'column-reverse',
                            outline: isFocused ? '1.5px solid var(--ink)' : 'none',
                          }}
                        >
                          {segs.map((seg) => (
                            <div
                              key={seg.key}
                              style={{
                                height: `${Math.max(2, (seg.value / Math.max(1, pt.totalTokens)) * 100)}%`,
                                background: seg.color,
                              }}
                            />
                          ))}
                        </div>
                        <span
                          className="mono"
                          style={{
                            fontSize: 9.5,
                            color: isFocused ? 'var(--ink)' : 'var(--dim)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            maxWidth: '100%',
                          }}
                        >
                          {pt.label}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {activePoint && (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '7px 10px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      border: '1px solid var(--hair)',
                      fontSize: 12,
                    }}
                    className="mono"
                  >
                    <strong>{activePoint.label}</strong>
                    <span>
                      总计 {fmtCompactTokens(activePoint.totalTokens)}（未缓 {fmtCompactTokens(activePoint.uncachedInputTokens)} · 缓读 {fmtCompactTokens(activePoint.cacheReadTokens)} · 缓写 {fmtCompactTokens(activePoint.cacheWriteTokens)} · 输出 {fmtCompactTokens(activePoint.outputTokens)}）
                    </span>
                    <span>
                      {activePoint.turns} 轮 · 实付 {fmtUsd(activePoint.actualCostUsd)} · 订阅等价{' '}
                      {fmtUsd(activePoint.subscriptionEquivalentUsd)}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <FieldHint>当前筛选条件下暂无 Token 消耗趋势数据</FieldHint>
            )}
          </Card>

          {/* 5-Tab Multi-Dimensional Breakdown */}
          <Card
            title="多维明细下钻"
            action={
              <div className="v3-segmented" role="tablist" aria-label="用量分析维度">
                {(
                  [
                    ['harness_channel', '引擎与渠道'],
                    ['model_effort', '模型与强度'],
                    ['project_host', '项目与主机'],
                    ['orchestration_role', '编排与角色'],
                    ['top_tasks', `Top 高消耗 (${data.topTasks.length})`],
                  ] as Array<[BreakdownTab, string]>
                ).map(([tabKey, tabLabel]) => (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tabKey}
                    className={activeTab === tabKey ? 'active' : ''}
                    onClick={() => setActiveTab(tabKey)}
                  >
                    {tabLabel}
                  </button>
                ))}
              </div>
            }
          >
            {activeTab === 'harness_channel' && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>按执行引擎 (Harness)</div>
                  {data.byHarness.length > 0 ? (
                    data.byHarness.map((row) => (
                      <div key={row.harness} className="cc-usage-table-row" style={{ gridTemplateColumns: '130px 90px 1fr 90px 150px 72px' }}>
                        <div>
                          <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                        </div>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {row.sessions}会话 / {row.turns}轮
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          总 {fmtCompactTokens(row.totalTokens)}（未缓 {fmtCompactTokens(row.uncachedInputTokens)} · 缓读{' '}
                          {fmtCompactTokens(row.cacheReadTokens)} · 出 {fmtCompactTokens(row.outputTokens)}）
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: 'var(--green)' }}>
                          命中 {row.cacheHitRate.toFixed(1)}%
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {row.actualCostUsd > 0 ? `实付 ${fmtUsd(row.actualCostUsd)}` : ''}
                          {row.actualCostUsd > 0 && row.subscriptionEquivalentUsd > 0 ? ' · ' : ''}
                          {row.subscriptionEquivalentUsd > 0 ? `等价 ${fmtUsd(row.subscriptionEquivalentUsd)}` : row.actualCostUsd === 0 ? '$0.00' : ''}
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: row.rateLimits > 0 ? 'var(--amber)' : 'var(--dim)' }}>
                          限流 {row.rateLimits}
                        </span>
                      </div>
                    ))
                  ) : (
                    <FieldHint>暂无执行引擎明细</FieldHint>
                  )}
                </div>

                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>按计费渠道与官方订阅</div>
                  {data.byChannel.length > 0 ? (
                    data.byChannel.map((row) => (
                      <div key={row.channelId} className="cc-usage-table-row is-channel" style={{ gridTemplateColumns: '1.2fr 84px 1fr 86px 140px 64px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                          <Badge tone={row.billingKind === 'byok_api' ? 'blue' : 'purple'}>
                            {row.billingKind === 'byok_api' ? 'BYOK API' : '官方订阅'}
                          </Badge>
                          <strong style={{ fontSize: 12.5 }}>{row.channelName}</strong>
                        </div>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {row.turns} 轮
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          总 {fmtCompactTokens(row.totalTokens)}（In {fmtCompactTokens(row.inputTokens)} / Out {fmtCompactTokens(row.outputTokens)}）
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: 'var(--green)' }}>
                          缓 {row.cacheHitRate.toFixed(1)}%
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: row.billingKind === 'byok_api' ? 'var(--blue)' : 'var(--purple)' }}>
                          {row.billingKind === 'byok_api'
                            ? `实付 ${fmtUsd(row.actualCostUsd)}`
                            : `等价 ${fmtUsd(row.subscriptionEquivalentUsd)}`}
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: row.rateLimits > 0 ? 'var(--amber)' : 'var(--dim)' }}>
                          限流 {row.rateLimits}
                        </span>
                      </div>
                    ))
                  ) : (
                    <FieldHint>暂无计费渠道明细</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'model_effort' && (
              <div style={{ display: 'grid', gap: 6 }}>
                {data.byModel.length > 0 ? (
                  data.byModel.map((row) => (
                    <div
                      key={`${row.harness}-${row.model}-${row.effort}`}
                      className="cc-usage-table-row"
                      style={{ gridTemplateColumns: '1.3fr 100px 1fr 110px 140px' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                        <strong className="mono" style={{ fontSize: 12.5 }}>{row.model}</strong>
                        <Badge tone="default">{row.effort}</Badge>
                      </div>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {row.turns} 轮 · 均 {fmtCompactTokens(row.avgTokensPerTurn)}
                      </span>
                      <span className="mono" style={{ fontSize: 12 }}>
                        总 {fmtCompactTokens(row.totalTokens)}（未缓 {fmtCompactTokens(row.uncachedInputTokens)} · 缓读{' '}
                        {fmtCompactTokens(row.cacheReadTokens)} · 出 {fmtCompactTokens(row.outputTokens)}）
                      </span>
                      <span className="mono" style={{ fontSize: 12, color: 'var(--dim)' }}>
                        缓 {row.cacheHitRate.toFixed(1)}%
                        {row.reasoningTokens > 0 ? ` · 思 ${row.reasoningSharePercent.toFixed(0)}%` : ''}
                      </span>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {row.actualCostUsd > 0 ? `实付 ${fmtUsd(row.actualCostUsd)}` : `等价 ${fmtUsd(row.subscriptionEquivalentUsd)}`}
                      </span>
                    </div>
                  ))
                ) : (
                  <FieldHint>暂无模型维度数据</FieldHint>
                )}
              </div>
            )}

            {activeTab === 'project_host' && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>按代码项目 (Project)</div>
                  {data.byProject.length > 0 ? (
                    data.byProject.map((row) => (
                      <div key={row.projectId} className="cc-usage-table-row" style={{ gridTemplateColumns: '1.2fr 95px 1fr 90px 140px' }}>
                        <div>
                          <strong style={{ fontSize: 12.5 }}>{row.projectName}</strong>
                          <span style={{ fontSize: 11, color: 'var(--dim)', marginLeft: 6 }}>@{row.hostName}</span>
                        </div>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {row.tasks} 会话 / {row.turns} 轮
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          总 {fmtCompactTokens(row.totalTokens)}（In {fmtCompactTokens(row.inputTokens)} / Out {fmtCompactTokens(row.outputTokens)}）
                        </span>
                        <span className="mono" style={{ fontSize: 12, color: 'var(--green)' }}>
                          缓 {row.cacheHitRate.toFixed(1)}%
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          实付 {fmtUsd(row.actualCostUsd)} / 等价 {fmtUsd(row.subscriptionEquivalentUsd)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <FieldHint>暂无项目消耗记录</FieldHint>
                  )}
                </div>

                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>按宿主机 (Host)</div>
                  {data.byHost.length > 0 ? (
                    data.byHost.map((row) => (
                      <div key={row.hostId} className="cc-usage-table-row" style={{ gridTemplateColumns: '1.2fr 95px 1fr 140px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: 12.5 }}>{row.hostName}</strong>
                          <Badge tone={row.online ? 'green' : 'default'}>{row.online ? '在线' : '离线'}</Badge>
                        </div>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {row.tasks} 会话 / {row.turns} 轮
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          总 {fmtCompactTokens(row.totalTokens)}（缓读 {fmtCompactTokens(row.cacheReadTokens)}）
                        </span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          实付 {fmtUsd(row.actualCostUsd)} / 等价 {fmtUsd(row.subscriptionEquivalentUsd)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <FieldHint>暂无主机消耗记录</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'orchestration_role' && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>
                    按编排驱动来源（监控 Goal Mode / 守护 / 工作流 ROI）
                  </div>
                  {data.byOrchestration.length > 0 ? (
                    data.byOrchestration.map((row) => {
                      const sharePct =
                        data.totals.totalTokens > 0
                          ? Math.round((row.totalTokens / data.totals.totalTokens) * 1000) / 10
                          : 0;
                      return (
                        <div key={row.source} className="cc-usage-table-row" style={{ gridTemplateColumns: '1.2fr 100px 1fr 80px 140px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <i
                              style={{
                                display: 'inline-block',
                                width: 8,
                                height: 8,
                                borderRadius: 2,
                                background: ORCH_COLORS[row.source] ?? 'var(--dim)',
                              }}
                            />
                            <strong style={{ fontSize: 12.5 }}>{ORCHESTRATION_LABELS[row.source] ?? row.source}</strong>
                          </div>
                          <span className="mono" style={{ fontSize: 12 }}>
                            {row.tasks} 任务 / {row.turns} 轮
                          </span>
                          <span className="mono" style={{ fontSize: 12 }}>
                            总 {fmtCompactTokens(row.totalTokens)}（缓 {row.cacheHitRate.toFixed(1)}%）
                          </span>
                          <span className="mono" style={{ fontSize: 12, color: 'var(--blue)' }}>
                            占 {sharePct}%
                          </span>
                          <span className="mono" style={{ fontSize: 12 }}>
                            实付 {fmtUsd(row.actualCostUsd)} / 等价 {fmtUsd(row.subscriptionEquivalentUsd)}
                          </span>
                        </div>
                      );
                    })
                  ) : (
                    <FieldHint>暂无编排来源数据</FieldHint>
                  )}
                </div>

                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--dim)' }}>
                    按会话职责角色（主会话 vs 旁路监督 / 交叉审查 / 团队角色）
                  </div>
                  {data.byRole.length > 0 ? (
                    data.byRole.map((row) => {
                      const sharePct =
                        data.totals.totalTokens > 0
                          ? Math.round((row.totalTokens / data.totals.totalTokens) * 1000) / 10
                          : 0;
                      return (
                        <div key={row.role} className="cc-usage-table-row" style={{ gridTemplateColumns: '1.2fr 100px 1fr 80px 140px' }}>
                          <strong style={{ fontSize: 12.5 }}>{ROLE_LABELS[row.role] ?? row.role}</strong>
                          <span className="mono" style={{ fontSize: 12 }}>
                            {row.sessions} 会话 / {row.turns} 轮
                          </span>
                          <span className="mono" style={{ fontSize: 12 }}>
                            总 {fmtCompactTokens(row.totalTokens)}（Out {fmtCompactTokens(row.outputTokens)}）
                          </span>
                          <span className="mono" style={{ fontSize: 12, color: 'var(--purple)' }}>
                            占 {sharePct}%
                          </span>
                          <span className="mono" style={{ fontSize: 12 }}>
                            实付 {fmtUsd(row.actualCostUsd)} / 等价 {fmtUsd(row.subscriptionEquivalentUsd)}
                          </span>
                        </div>
                      );
                    })
                  ) : (
                    <FieldHint>暂无角色分布数据</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'top_tasks' && (
              <div style={{ display: 'grid', gap: 6 }}>
                {data.topTasks.length > 0 ? (
                  data.topTasks.map((row, idx) => (
                    <div
                      key={row.taskId}
                      className="cc-usage-table-row"
                      style={{ gridTemplateColumns: '28px 1.4fr 1fr 120px 80px' }}
                    >
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                        #{idx + 1}
                      </span>
                      <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong
                            style={{
                              fontSize: 12.5,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: 260,
                            }}
                            title={row.title}
                          >
                            {row.title}
                          </strong>
                          <Badge tone="default">
                            {ORCHESTRATION_LABELS[row.orchestrationSource] ?? row.orchestrationSource}
                          </Badge>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 11, color: 'var(--dim)' }}>
                          <span>{row.projectName}</span>
                          {row.harnesses.map((h) => (
                            <HarnessBadge key={h} kind={(h as HarnessKind) || 'codex'} />
                          ))}
                        </div>
                      </div>
                      <span className="mono" style={{ fontSize: 12 }}>
                        总 {fmtCompactTokens(row.totalTokens)}（{row.turns} 轮 · 缓 {row.cacheHitRate.toFixed(0)}%）
                      </span>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {row.actualCostUsd > 0 ? `实付 ${fmtUsd(row.actualCostUsd)}` : `等价 ${fmtUsd(row.subscriptionEquivalentUsd)}`}
                      </span>
                      <Button type="button" size="sm" onClick={() => onOpenTask(row.taskId)}>
                        打开
                      </Button>
                    </div>
                  ))
                ) : (
                  <FieldHint>暂无会话消耗记录</FieldHint>
                )}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
