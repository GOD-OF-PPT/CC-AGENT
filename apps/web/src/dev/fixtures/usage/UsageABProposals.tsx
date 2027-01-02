import type { HarnessKind } from '@cc-agent/protocol';
import { useMemo, useState } from 'react';
import { CloseIcon, DownloadIcon, RefreshIcon, SlidersIcon, ZapIcon } from '../../../components/ui/icons';
import { HarnessBadge, StatePanel, StudioSelect } from '../../../components/ui/primitives';
import type {
  ModelPricingCatalogResponse,
  UsageAnalyticsResponse,
  UsageAnalyticsSeriesPoint,
} from '../../../lib/api';
import {
  fixturePricingCatalog,
  usageFixtureChannels,
  usageFixtureHosts,
  usageFixtureProjects,
} from './usageFixtureData';

export type UsageProposalBreakdownTab =
  | 'harness_channel'
  | 'model_effort'
  | 'project_host'
  | 'orchestration_role'
  | 'top_tasks';

export interface UsageProposalProps {
  variant: 'a' | 'b';
  data: UsageAnalyticsResponse;
  initialTab?: UsageProposalBreakdownTab;
  initialPricingOpen?: boolean;
  initialCustomReversed?: boolean;
  pricingCatalog?: ModelPricingCatalogResponse;
}

const ORCH_LABELS: Record<string, string> = {
  manual: '手动交互会话',
  goal: 'Goal Mode 自动推进',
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

const TOKEN_COLORS = {
  cacheRead: 'var(--chart-s1)',
  uncachedInput: 'var(--chart-s2)',
  cacheWrite: 'var(--chart-s3)',
  output: 'var(--chart-s4)',
} as const;

const HARNESS_COLORS: Record<string, string> = {
  codex: 'var(--chart-s2)',
  claude: 'var(--chart-s4)',
  droid: 'var(--chart-s1)',
  antigravity: 'var(--chart-s3)',
  dsh: 'var(--chart-s5)',
  pty: 'var(--chart-s7)',
};

const ORCH_COLORS: Record<string, string> = {
  manual: 'var(--chart-s2)',
  goal: 'var(--chart-s4)',
  automation: 'var(--chart-s3)',
  watchdog: 'var(--chart-s6)',
  workflow: 'var(--chart-s1)',
  team: 'var(--chart-s5)',
  external_takeover: 'var(--chart-s7)',
};

const PAGE_SIZE = 10;

const MACHINE_TOKEN_RE =
  /(command_error:|NEEDS_OPTIMIZATION|HEALTHY_NOOP|INFRA_ERROR|REWORK_LIMIT|TOUCHED_\d+_FILES|bug_boundary:|allowedFiles|cc-ckpt-)/;

function summarizeUsageDiagnostic(raw: string | null | undefined, fallbackLabel: string): {
  headline: string;
  rawDetail: string | null;
} {
  const clean = (raw ?? '').trim();
  if (!clean) return { headline: '', rawDetail: null };
  if (MACHINE_TOKEN_RE.test(clean)) {
    const summary = clean.includes('allowedFiles')
      ? `${fallbackLabel}（触发范围门禁异常，已保留详情）`
      : clean.includes('command_error:')
        ? `${fallbackLabel}（验证命令执行异常，已保留详情）`
        : `${fallbackLabel}（含诊断记录，可展开查看原文）`;
    return { headline: summary, rawDetail: clean };
  }
  return { headline: clean, rawDetail: null };
}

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

function fmtSharePct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function resolveChannelType(row: UsageAnalyticsResponse['byChannel'][number]): string {
  const kind =
    row.channelKind ??
    (row.channelId.startsWith('__sub_')
      ? 'native_cli'
      : row.wireProtocol === 'factory_subscription'
        ? 'subscription_channel'
        : row.billingKind === 'byok_api'
          ? 'byok_api'
          : 'native_cli');
  if (kind === 'byok_api') return '自定义 API';
  if (kind === 'subscription_channel') return '订阅账号';
  return '官方 CLI';
}

function DualCost({ actual, sub }: { actual: number; sub: number }) {
  if (actual <= 0 && sub <= 0) {
    return <span className="cc-uab-cost-zero">$0.00</span>;
  }
  return (
    <>
      {actual > 0 && <span className="cc-uab-cost-main">实付 {fmtUsd(actual)}</span>}
      {sub > 0 && <span className="cc-uab-cost-sub">等价 {fmtUsd(sub)}</span>}
    </>
  );
}

export function UsageABProposal({
  variant,
  data,
  initialTab = 'harness_channel',
  initialPricingOpen = false,
  initialCustomReversed = false,
  pricingCatalog = fixturePricingCatalog,
}: UsageProposalProps) {
  const [period, setPeriod] = useState<'1' | '7' | '30' | '90' | 'custom'>(
    initialCustomReversed ? 'custom' : '30',
  );
  const [customFrom, setCustomFrom] = useState(initialCustomReversed ? '2026-12-28' : '2026-12-01');
  const [customTo, setCustomTo] = useState(initialCustomReversed ? '2026-12-10' : '2026-12-30');
  const [granularity, setGranularity] = useState('auto');
  const [projectId, setProjectId] = useState('');
  const [hostId, setHostId] = useState('');
  const [harness, setHarness] = useState('');
  const [billingFilter, setBillingFilter] = useState('');
  const [orchestrationSource, setOrchestrationSource] = useState('');
  const [stackMode, setStackMode] = useState<'token_kind' | 'harness' | 'orchestration'>('token_kind');
  const [activeTab, setActiveTab] = useState<UsageProposalBreakdownTab>(initialTab);
  const [pricingOpen, setPricingOpen] = useState(initialPricingOpen);
  const [hoveredBucket, setHoveredBucket] = useState<string | null>(null);
  const [pageLimits, setPageLimits] = useState<Record<string, number>>({});

  const getLimit = (key: string) => pageLimits[key] ?? PAGE_SIZE;
  const expandPage = (key: string, total: number) =>
    setPageLimits((prev) => ({ ...prev, [key]: Math.min(total, (prev[key] ?? PAGE_SIZE) + PAGE_SIZE) }));
  const collapsePage = (key: string) =>
    setPageLimits((prev) => ({ ...prev, [key]: PAGE_SIZE }));

  const isCustomReversed = Boolean(period === 'custom' && customFrom && customTo && customFrom > customTo);
  const activeFilterCount = [
    granularity !== 'auto',
    Boolean(projectId),
    Boolean(hostId),
    Boolean(harness),
    Boolean(billingFilter),
    Boolean(orchestrationSource),
    period === 'custom',
  ].filter(Boolean).length;

  const maxBucketTotal = useMemo(
    () => Math.max(1, ...data.series.map((s) => s.totalTokens)),
    [data.series],
  );

  const activePoint: UsageAnalyticsSeriesPoint | null = useMemo(() => {
    if (data.series.length === 0) return null;
    if (hoveredBucket) {
      return data.series.find((s) => s.bucket === hoveredBucket) ?? data.series[data.series.length - 1] ?? null;
    }
    return data.series[data.series.length - 1] ?? null;
  }, [data.series, hoveredBucket]);

  const labelStep = data.series.length > 16 ? Math.ceil(data.series.length / 7) : 1;

  const getStackSegments = (pt: UsageAnalyticsSeriesPoint) => {
    if (stackMode === 'harness') {
      return Object.entries(pt.byHarness)
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => ({ key: k, value: v, color: HARNESS_COLORS[k] ?? 'var(--chart-s7)' }));
    }
    if (stackMode === 'orchestration') {
      return Object.entries(pt.byOrchestration)
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => ({ key: k, value: v, color: ORCH_COLORS[k] ?? 'var(--chart-s7)' }));
    }
    return [
      { key: 'cacheRead', value: pt.cacheReadTokens, color: TOKEN_COLORS.cacheRead },
      { key: 'uncachedInput', value: pt.uncachedInputTokens, color: TOKEN_COLORS.uncachedInput },
      { key: 'cacheWrite', value: pt.cacheWriteTokens, color: TOKEN_COLORS.cacheWrite },
      { key: 'output', value: pt.outputTokens, color: TOKEN_COLORS.output },
    ].filter((s) => s.value > 0);
  };

  const tabItems: Array<{ key: UsageProposalBreakdownTab; label: string; count: number }> = [
    { key: 'harness_channel', label: '引擎与渠道', count: data.byChannel.length },
    { key: 'model_effort', label: '模型与强度', count: data.byModel.length },
    { key: 'project_host', label: '项目与主机', count: data.byProject.length },
    { key: 'orchestration_role', label: '编排与角色', count: data.byOrchestration.length },
    { key: 'top_tasks', label: 'Top 高消耗', count: data.topTasks.length },
  ];

  const resetAllFilters = () => {
    setGranularity('auto');
    setProjectId('');
    setHostId('');
    setHarness('');
    setBillingFilter('');
    setOrchestrationSource('');
    setPeriod('30');
  };

  const filterSelectNodes = (
    <>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">聚合粒度</span>
        <StudioSelect
          ariaLabel="聚合粒度"
          className="cc-uab-select"
          value={granularity}
          onChange={setGranularity}
          options={[
            { value: 'auto', label: '粒度：自动' },
            { value: 'hour', label: '按小时' },
            { value: 'day', label: '按天' },
            { value: 'week', label: '按周' },
            { value: 'month', label: '按月' },
          ]}
        />
      </div>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">项目</span>
        <StudioSelect
          ariaLabel="按项目筛选"
          className="cc-uab-select"
          value={projectId}
          onChange={setProjectId}
          options={[
            { value: '', label: '全部项目' },
            ...usageFixtureProjects.map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
      </div>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">宿主机</span>
        <StudioSelect
          ariaLabel="按宿主机筛选"
          className="cc-uab-select"
          value={hostId}
          onChange={setHostId}
          options={[
            { value: '', label: '全部主机' },
            ...usageFixtureHosts.map((h) => ({ value: h.id, label: h.name })),
          ]}
        />
      </div>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">引擎</span>
        <StudioSelect
          ariaLabel="按引擎筛选"
          className="cc-uab-select"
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
      </div>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">计费渠道</span>
        <StudioSelect
          ariaLabel="按计费渠道筛选"
          className="cc-uab-select"
          value={billingFilter}
          onChange={setBillingFilter}
          options={[
            { value: '', label: '全部渠道与订阅' },
            { value: '__subscription__', label: '仅官方订阅 / 账号' },
            { value: '__byok__', label: '仅自定义 API (BYOK)' },
            ...usageFixtureChannels.map((c) => ({ value: c.id, label: c.name })),
          ]}
        />
      </div>
      <div className="cc-uab-filter-field">
        <span className="cc-uab-filter-label">编排来源</span>
        <StudioSelect
          ariaLabel="按编排来源筛选"
          className="cc-uab-select"
          value={orchestrationSource}
          onChange={setOrchestrationSource}
          options={[
            { value: '', label: '全部编排来源' },
            { value: 'manual', label: '手动交互' },
            { value: 'goal', label: 'Goal Mode' },
            { value: 'automation', label: '定时自动化' },
            { value: 'watchdog', label: '防停守护' },
            { value: 'workflow', label: '多步工作流' },
            { value: 'team', label: '多智能体团队' },
          ]}
        />
      </div>
    </>
  );

  const periodControl = (
    <div className="cc-uab-seg-group" role="group" aria-label="时间区间">
      {(
        [
          ['1', '今日'],
          ['7', '7天'],
          ['30', '30天'],
          ['90', '90天'],
          ['custom', '自定义'],
        ] as const
      ).map(([val, lbl]) => (
        <button
          key={val}
          type="button"
          aria-pressed={period === val}
          className={`cc-uab-seg-btn${period === val ? ' is-active' : ''}`}
          onClick={() => setPeriod(val)}
        >
          {lbl}
        </button>
      ))}
    </div>
  );

  const customDateBar = period === 'custom' && (
    <div className="cc-uab-date-bar">
      <input
        type="date"
        aria-label="开始日期"
        aria-invalid={isCustomReversed || undefined}
        className="cc-uab-date-input"
        value={customFrom}
        onChange={(e) => setCustomFrom(e.target.value)}
      />
      <span>至</span>
      <input
        type="date"
        aria-label="结束日期"
        aria-invalid={isCustomReversed || undefined}
        className="cc-uab-date-input"
        value={customTo}
        onChange={(e) => setCustomTo(e.target.value)}
      />
      {isCustomReversed && (
        <span className="cc-uab-date-alert" role="alert">
          <span>起止日期反序</span>
          <button
            type="button"
            className="cc-uab-inline-btn"
            onClick={() => {
              setCustomFrom(customTo);
              setCustomTo(customFrom);
            }}
          >
            一键互换
          </button>
        </span>
      )}
    </div>
  );

  const pricingPanel = pricingOpen && (
    <div className="cc-uab-pricing-panel" role="region" aria-label="模型单价与订阅折算配置">
      <div className="cc-uab-section-head">
        <div className="cc-uab-section-title-col">
          <h2 className="cc-uab-section-title">模型单价与订阅折算 ($/1M Tokens)</h2>
          <p className="cc-uab-section-sub">自定义规则优先于渠道与内置公开参考价，保存后实时重算双轨费用</p>
        </div>
        <button
          type="button"
          className="cc-uab-inline-btn is-ghost"
          aria-label="关闭单价配置"
          onClick={() => setPricingOpen(false)}
        >
          <CloseIcon size={14} />
        </button>
      </div>
      <form
        className="cc-uab-pricing-form"
        noValidate
        onSubmit={(e) => e.preventDefault()}
      >
        <label className="cc-uab-pricing-field">
          <span>模型 ID / 前缀 *</span>
          <input className="cc-uab-pricing-input" placeholder="如 gpt-6.2-sol" />
        </label>
        <label className="cc-uab-pricing-field">
          <span>显示名</span>
          <input className="cc-uab-pricing-input" placeholder="选填" />
        </label>
        <label className="cc-uab-pricing-field">
          <span>输入 ($/1M) *</span>
          <input className="cc-uab-pricing-input mono" type="number" min="0" step="any" placeholder="2.5" />
        </label>
        <label className="cc-uab-pricing-field">
          <span>缓存写 ($/1M)</span>
          <input className="cc-uab-pricing-input mono" type="number" min="0" step="any" placeholder="默认 1.25x" />
        </label>
        <label className="cc-uab-pricing-field">
          <span>缓存读 ($/1M)</span>
          <input className="cc-uab-pricing-input mono" type="number" min="0" step="any" placeholder="默认 0.1x" />
        </label>
        <label className="cc-uab-pricing-field">
          <span>输出 ($/1M) *</span>
          <input className="cc-uab-pricing-input mono" type="number" min="0" step="any" placeholder="10.0" />
        </label>
        <button type="submit" className="cc-uab-inline-btn is-primary">
          保存单价
        </button>
      </form>
      <div className="cc-uab-pricing-list">
        {pricingCatalog.overrides.map((ov) => (
          <div key={ov.id} className="cc-uab-pricing-row">
            <div className="cc-uab-pricing-name">
              <strong className="mono">{ov.modelPattern}</strong>
              {ov.displayName && ov.displayName !== ov.modelPattern ? ` · ${ov.displayName}` : ''}
            </div>
            <span className="cc-uab-pricing-rates mono">
              In ${ov.inputPricePer1M} · CW ${ov.cacheWritePricePer1M} · CR ${ov.cacheReadPricePer1M} · Out ${ov.outputPricePer1M}
            </span>
            <button type="button" className="cc-uab-inline-btn is-ghost">
              删除
            </button>
          </div>
        ))}
      </div>
      <details>
        <summary className="cc-uab-presets-summary">
          查看内置公开 API 参考价表（{pricingCatalog.publicPresets.length} 组主流模型）
        </summary>
        <div className="cc-uab-pricing-list">
          {pricingCatalog.publicPresets.map((p) => (
            <div key={p.pattern} className="cc-uab-pricing-row">
              <div className="cc-uab-pricing-name">
                <strong>{p.displayName}</strong> <span className="mono">({p.pattern})</span>
              </div>
              <span className="cc-uab-pricing-rates mono">
                In ${p.inputPricePer1M} / CW ${p.cacheWritePricePer1M} / CR ${p.cacheReadPricePer1M} / Out ${p.outputPricePer1M}
              </span>
            </div>
          ))}
        </div>
      </details>
    </div>
  );

  const kpiRibbon = (
    <div className="cc-uab-kpi-ribbon" aria-label="核心用量指标">
      <div className="cc-uab-kpi-cell">
        <div className="cc-uab-kpi-head">
          <span className="cc-uab-kpi-label">总消耗 Token</span>
          <span className="cc-uab-kpi-side mono">
            {data.totals.tasks} 会话 · {data.totals.turns} 轮
          </span>
        </div>
        <strong className="cc-uab-kpi-value mono">{fmtCompactTokens(data.totals.totalTokens)}</strong>
        <div className="cc-uab-kpi-foot mono">
          <span>精确 {data.totals.totalTokens.toLocaleString()}</span>
          <span>均 {fmtCompactTokens(data.totals.avgTokensPerTurn)}/轮</span>
        </div>
      </div>

      <div className="cc-uab-kpi-cell">
        <div className="cc-uab-kpi-head">
          <span className="cc-uab-kpi-label">提示词缓存命中率</span>
          <span className="cc-uab-kpi-side mono">缓读 {fmtCompactTokens(data.totals.cacheReadTokens)}</span>
        </div>
        <strong className="cc-uab-kpi-value mono">{data.totals.cacheHitRate.toFixed(1)}%</strong>
        <div className="cc-uab-kpi-bar" aria-hidden="true">
          <div
            className="cc-uab-kpi-bar-fill"
            style={{ width: `${Math.min(100, Math.max(0, data.totals.cacheHitRate))}%` }}
          />
        </div>
        <div className="cc-uab-kpi-foot mono">
          <span>未缓 {fmtCompactTokens(data.totals.uncachedInputTokens)}</span>
          <span>缓写 {fmtCompactTokens(data.totals.cacheWriteTokens)}</span>
        </div>
      </div>

      <div className="cc-uab-kpi-cell">
        <div className="cc-uab-kpi-head">
          <span className="cc-uab-kpi-label">实付 API 费用 (BYOK)</span>
          <span className="cc-uab-kpi-side mono">
            {data.byChannel.filter((c) => c.billingKind === 'byok_api').length} 渠道
          </span>
        </div>
        <strong className="cc-uab-kpi-value mono">{fmtUsd(data.totals.actualCostUsd)}</strong>
        <div className="cc-uab-kpi-foot">
          <span>自定义 API 渠道实付账单</span>
        </div>
      </div>

      <div className="cc-uab-kpi-cell">
        <div className="cc-uab-kpi-head">
          <span className="cc-uab-kpi-label">官方订阅等价价值</span>
          <span className={`cc-uab-kpi-side mono${data.totals.rateLimits > 0 ? ' is-warn' : ''}`}>
            限流 {data.totals.rateLimits}
          </span>
        </div>
        <strong className="cc-uab-kpi-value mono">{fmtUsd(data.totals.subscriptionEquivalentUsd)}</strong>
        <div className="cc-uab-kpi-foot">
          <span>按公开 API 单价折算</span>
          <span className="mono">{data.totals.sessions} 子会话</span>
        </div>
      </div>
    </div>
  );

  const isEmpty = data.totals.totalTokens === 0 && data.series.length === 0;

  const trendSection = (
    <section className="cc-uab-section" aria-label="五维 Token 构成与趋势">
      <div className="cc-uab-section-head">
        <div className="cc-uab-section-title-col">
          <h2 className="cc-uab-section-title">五维 Token 构成与趋势</h2>
          <p className="cc-uab-section-sub">
            精确 {data.totals.exactTurns} 轮
            {data.totals.estimatedTurns > 0 ? ` · 估算 ${data.totals.estimatedTurns} 轮` : ''} · {data.disclaimer}
          </p>
        </div>
        <div className="cc-uab-seg-group" role="group" aria-label="图表堆叠方式">
          {(
            [
              ['token_kind', '按 Token 构成'],
              ['harness', '按执行引擎'],
              ['orchestration', '按编排来源'],
            ] as const
          ).map(([mode, lbl]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={stackMode === mode}
              className={`cc-uab-seg-btn${stackMode === mode ? ' is-active' : ''}`}
              onClick={() => setStackMode(mode)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {data.totals.totalTokens > 0 && (
        <>
          <div className="cc-uab-prop-track" aria-label="Token 五维占比条">
            {[
              { k: 'cr', v: data.totals.cacheReadTokens, c: TOKEN_COLORS.cacheRead },
              { k: 'ui', v: data.totals.uncachedInputTokens, c: TOKEN_COLORS.uncachedInput },
              { k: 'cw', v: data.totals.cacheWriteTokens, c: TOKEN_COLORS.cacheWrite },
              { k: 'out', v: data.totals.outputTokens, c: TOKEN_COLORS.output },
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
          <div className="cc-uab-legend mono">
            <span className="cc-uab-legend-item">
              <i className="cc-uab-swatch" style={{ background: TOKEN_COLORS.cacheRead }} />
              缓存命中 {fmtCompactTokens(data.totals.cacheReadTokens)}
            </span>
            <span className="cc-uab-legend-item">
              <i className="cc-uab-swatch" style={{ background: TOKEN_COLORS.uncachedInput }} />
              未缓存输入 {fmtCompactTokens(data.totals.uncachedInputTokens)}
            </span>
            <span className="cc-uab-legend-item">
              <i className="cc-uab-swatch" style={{ background: TOKEN_COLORS.cacheWrite }} />
              缓存写入 {fmtCompactTokens(data.totals.cacheWriteTokens)}
            </span>
            <span className="cc-uab-legend-item">
              <i className="cc-uab-swatch" style={{ background: TOKEN_COLORS.output }} />
              总输出 {fmtCompactTokens(data.totals.outputTokens)}
              {data.totals.reasoningTokens > 0 ? `（含推理 ${fmtCompactTokens(data.totals.reasoningTokens)}）` : ''}
            </span>
          </div>
        </>
      )}

      {data.series.length > 0 ? (
        <>
          <div
            role="group"
            aria-label="Token 消耗时间趋势图"
            className={`cc-uab-bars-stage${variant === 'b' ? ' is-compact' : ''}`}
          >
            {data.series.map((pt, idx) => {
              const barHeightPct = Math.max(6, Math.round((pt.totalTokens / maxBucketTotal) * 100));
              const segs = getStackSegments(pt);
              const isFocused = activePoint?.bucket === pt.bucket;
              const showTick =
                isFocused || idx === 0 || idx === data.series.length - 1 || idx % labelStep === 0;
              return (
                <button
                  key={pt.bucket}
                  type="button"
                  aria-pressed={isFocused}
                  aria-label={`${pt.label}，总计 ${pt.totalTokens.toLocaleString()} tokens，${pt.turns} 轮`}
                  onClick={() => setHoveredBucket(pt.bucket)}
                  onMouseEnter={() => setHoveredBucket(pt.bucket)}
                  onFocus={() => setHoveredBucket(pt.bucket)}
                  className={`cc-uab-bar-col${isFocused ? ' is-focused' : hoveredBucket ? ' is-dimmed' : ''}`}
                >
                  <div className="cc-uab-bar-stack" style={{ height: `${barHeightPct}%` }}>
                    {segs.map((seg) => (
                      <div
                        key={seg.key}
                        style={{
                          height: `${Math.max(3, (seg.value / Math.max(1, pt.totalTokens)) * 100)}%`,
                          background: seg.color,
                        }}
                      />
                    ))}
                  </div>
                  <span className="cc-uab-bar-label mono">{showTick ? pt.label : ''}</span>
                </button>
              );
            })}
          </div>

          {activePoint && (
            <div className="cc-uab-bucket-readout mono" aria-live="polite">
              <strong>{activePoint.label}</strong>
              <div className="cc-uab-bucket-metrics">
                <span>总计 {fmtCompactTokens(activePoint.totalTokens)}</span>
                <span>未缓 {fmtCompactTokens(activePoint.uncachedInputTokens)}</span>
                <span>缓读 {fmtCompactTokens(activePoint.cacheReadTokens)}</span>
                <span>输出 {fmtCompactTokens(activePoint.outputTokens)}</span>
              </div>
              <span>
                {activePoint.turns} 轮 · 实付 {fmtUsd(activePoint.actualCostUsd)} · 等价{' '}
                {fmtUsd(activePoint.subscriptionEquivalentUsd)}
              </span>
            </div>
          )}
        </>
      ) : (
        <StatePanel
          variant="empty"
          title="当前筛选条件下暂无 Token 消耗数据"
          description="可切换更宽时间范围，或一键重置当前筛选条件。"
          actionLabel="重置筛选"
          onAction={resetAllFilters}
        />
      )}
    </section>
  );

  const renderPager = (key: string, total: number, visibleCount: number) => {
    if (total <= PAGE_SIZE) return null;
    const remaining = total - visibleCount;
    return (
      <div className="cc-uab-pager">
        <span className="mono">
          已显示 {visibleCount} / {total} 项
        </span>
        {remaining > 0 ? (
          <button type="button" className="cc-uab-inline-btn" onClick={() => expandPage(key, total)}>
            显示更多（剩余 {remaining} 项）
          </button>
        ) : (
          <button type="button" className="cc-uab-inline-btn is-ghost" onClick={() => collapsePage(key)}>
            收起至前 {PAGE_SIZE} 项
          </button>
        )}
      </div>
    );
  };

  const breakdownPanel = (
    <div role="tabpanel" className="cc-uab-table-wrap">
      {activeTab === 'harness_channel' && (
        <>
          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按计费渠道与订阅账号 ({data.byChannel.length})</span>
              <span className="cc-uab-subhead-note">含已配置渠道、官方 CLI 通道与历史已删记录</span>
            </div>
            {data.byChannel.length > 0 ? (
              <div className="cc-uab-rows">
                <div className="cc-uab-thead cc-uab-grid-channel">
                  <span>渠道与计费身份</span>
                  <span>会话 / 轮次</span>
                  <span>总消耗与占比</span>
                  <span>输入 / 输出 / 缓存</span>
                  <span className="cc-uab-right">实付 / 等价</span>
                </div>
                {data.byChannel.slice(0, getLimit('byChannel')).map((row) => {
                  const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                  const isZero = row.totalTokens <= 0;
                  const hintInfo = summarizeUsageDiagnostic(row.providerHint, '渠道网关诊断');
                  return (
                    <div
                      key={row.channelId}
                      className={`cc-uab-row cc-uab-grid-channel${isZero ? ' is-zero' : ''}`}
                    >
                      <div className="cc-uab-ident">
                        <div className="cc-uab-ident-line">
                          <span className="cc-uab-name" title={row.channelName}>
                            {row.channelName}
                          </span>
                          {row.isDeleted ? (
                            <span className="cc-uab-tag">历史已删</span>
                          ) : row.enabled === false ? (
                            <span className="cc-uab-tag is-warn">已停用</span>
                          ) : null}
                        </div>
                        <div className="cc-uab-meta-line">
                          <HarnessBadge kind={(row.carrierHarness as HarnessKind) || 'codex'} />
                          <span>{resolveChannelType(row)}</span>
                          {hintInfo.headline && (
                            <span className="cc-uab-hint-text mono" title={hintInfo.headline}>
                              {hintInfo.headline}
                            </span>
                          )}
                          {hintInfo.rawDetail && (
                            <details className="cc-uab-diag-details">
                              <summary className="cc-uab-diag-summary">诊断详情</summary>
                              <div className="cc-uab-diag-raw mono">{hintInfo.rawDetail}</div>
                            </details>
                          )}
                        </div>
                      </div>

                      <div className="cc-uab-metrics mono">
                        <span>
                          {row.sessions} 会话 / {row.turns} 轮
                        </span>
                        {row.rateLimits > 0 && <span className="cc-uab-tag is-warn">限流 {row.rateLimits}</span>}
                      </div>

                      <div className="cc-uab-share">
                        {isZero ? (
                          <span className="cc-uab-cost-zero">本期无消耗</span>
                        ) : (
                          <>
                            <div className="cc-uab-share-top mono">
                              <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                              <span className="cc-uab-share-pct">{share}%</span>
                            </div>
                            <div className="cc-uab-share-track">
                              <div
                                className={`cc-uab-share-fill${row.billingKind === 'byok_api' ? '' : ' is-sub'}`}
                                style={{ width: `${Math.max(2, share)}%` }}
                              />
                            </div>
                          </>
                        )}
                      </div>

                      <div className="cc-uab-metrics mono">
                        {isZero ? (
                          <span>—</span>
                        ) : (
                          <>
                            <span>In {fmtCompactTokens(row.inputTokens)}</span>
                            <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                            <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                          </>
                        )}
                      </div>

                      <div className="cc-uab-cost mono">
                        {isZero ? (
                          <span className="cc-uab-cost-zero">$0.00</span>
                        ) : row.billingKind === 'byok_api' ? (
                          <span className="cc-uab-cost-main">实付 {fmtUsd(row.actualCostUsd)}</span>
                        ) : (
                          <span className="cc-uab-cost-sub">等价 {fmtUsd(row.subscriptionEquivalentUsd)}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
                {renderPager('byChannel', data.byChannel.length, Math.min(getLimit('byChannel'), data.byChannel.length))}
              </div>
            ) : (
              <div className="cc-uab-subhead-note">暂无计费渠道明细</div>
            )}
          </div>

          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按执行引擎 ({data.byHarness.length})</span>
              <span className="cc-uab-subhead-note">汇总官方 CLI 与挂载于该引擎的自定义渠道</span>
            </div>
            {data.byHarness.length > 0 ? (
              <div className="cc-uab-rows">
                <div className="cc-uab-thead cc-uab-grid-entity">
                  <span>执行引擎</span>
                  <span>会话 / 轮次</span>
                  <span>总消耗与占比</span>
                  <span>五维拆分</span>
                  <span className="cc-uab-right">实付 / 等价</span>
                </div>
                {data.byHarness.map((row) => {
                  const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                  const isZero = row.totalTokens <= 0;
                  return (
                    <div key={row.harness} className={`cc-uab-row cc-uab-grid-entity${isZero ? ' is-zero' : ''}`}>
                      <div className="cc-uab-ident-line">
                        <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                        {row.rateLimits > 0 && <span className="cc-uab-tag is-warn">限流 {row.rateLimits}</span>}
                      </div>
                      <span className="cc-uab-metrics mono">
                        {row.sessions} 会话 / {row.turns} 轮
                      </span>
                      <div className="cc-uab-share">
                        {isZero ? (
                          <span className="cc-uab-cost-zero">本期无消耗</span>
                        ) : (
                          <>
                            <div className="cc-uab-share-top mono">
                              <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                              <span className="cc-uab-share-pct">{share}%</span>
                            </div>
                            <div className="cc-uab-share-track">
                              <div
                                className="cc-uab-share-fill"
                                style={{
                                  width: `${Math.max(2, share)}%`,
                                  background: HARNESS_COLORS[row.harness] ?? 'var(--chart-s2)',
                                }}
                              />
                            </div>
                          </>
                        )}
                      </div>
                      <div className="cc-uab-metrics mono">
                        {isZero ? (
                          <span>—</span>
                        ) : (
                          <>
                            <span>未缓 {fmtCompactTokens(row.uncachedInputTokens)}</span>
                            <span>缓读 {fmtCompactTokens(row.cacheReadTokens)}</span>
                            <span>出 {fmtCompactTokens(row.outputTokens)}</span>
                          </>
                        )}
                      </div>
                      <div className="cc-uab-cost mono">
                        <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="cc-uab-subhead-note">暂无执行引擎明细</div>
            )}
          </div>
        </>
      )}

      {activeTab === 'model_effort' && (
        <div className="cc-uab-subblock">
          <div className="cc-uab-subhead">
            <span className="cc-uab-subhead-title">按模型与推理强度 ({data.byModel.length})</span>
            <span className="cc-uab-subhead-note">展示各模型轮均消耗、缓存率与思考输出占比</span>
          </div>
          {data.byModel.length > 0 ? (
            <div className="cc-uab-rows">
              <div className="cc-uab-thead cc-uab-grid-model">
                <span>模型与推理强度</span>
                <span>轮次 / 均耗</span>
                <span>总消耗与占比</span>
                <span>缓存与思考占比</span>
                <span className="cc-uab-right">实付 / 等价</span>
              </div>
              {data.byModel.slice(0, getLimit('byModel')).map((row) => {
                const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                return (
                  <div
                    key={`${row.harness}-${row.model}-${row.effort}`}
                    className="cc-uab-row cc-uab-grid-model"
                  >
                    <div className="cc-uab-ident">
                      <span className="cc-uab-name mono" title={row.model}>
                        {row.model}
                      </span>
                      <div className="cc-uab-meta-line">
                        <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                        <span className="cc-uab-tag">{row.effort}</span>
                      </div>
                    </div>
                    <span className="cc-uab-metrics mono">
                      {row.turns} 轮 · 均 {fmtCompactTokens(row.avgTokensPerTurn)}
                    </span>
                    <div className="cc-uab-share">
                      <div className="cc-uab-share-top mono">
                        <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                        <span className="cc-uab-share-pct">{share}%</span>
                      </div>
                      <div className="cc-uab-share-track">
                        <div className="cc-uab-share-fill" style={{ width: `${Math.max(2, share)}%` }} />
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                      <span>未缓 {fmtCompactTokens(row.uncachedInputTokens)}</span>
                      {row.reasoningTokens > 0 && <span>思 {row.reasoningSharePercent.toFixed(0)}%</span>}
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                  </div>
                );
              })}
              {renderPager('byModel', data.byModel.length, Math.min(getLimit('byModel'), data.byModel.length))}
            </div>
          ) : (
            <div className="cc-uab-subhead-note">暂无模型维度数据</div>
          )}
        </div>
      )}

      {activeTab === 'project_host' && (
        <>
          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按项目 ({data.byProject.length})</span>
            </div>
            <div className="cc-uab-rows">
              <div className="cc-uab-thead cc-uab-grid-entity">
                <span>项目与归属宿主机</span>
                <span>会话 / 轮次</span>
                <span>总消耗与占比</span>
                <span>输入 / 输出 / 缓存</span>
                <span className="cc-uab-right">实付 / 等价</span>
              </div>
              {data.byProject.slice(0, getLimit('byProject')).map((row) => {
                const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                return (
                  <div key={row.projectId} className="cc-uab-row cc-uab-grid-entity">
                    <div className="cc-uab-ident">
                      <span className="cc-uab-name">{row.projectName}</span>
                      <span className="cc-uab-meta-line mono">@{row.hostName}</span>
                    </div>
                    <span className="cc-uab-metrics mono">
                      {row.tasks} 会话 / {row.turns} 轮
                    </span>
                    <div className="cc-uab-share">
                      <div className="cc-uab-share-top mono">
                        <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                        <span className="cc-uab-share-pct">{share}%</span>
                      </div>
                      <div className="cc-uab-share-track">
                        <div className="cc-uab-share-fill is-cache" style={{ width: `${Math.max(2, share)}%` }} />
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <span>In {fmtCompactTokens(row.inputTokens)}</span>
                      <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                      <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                  </div>
                );
              })}
              {renderPager('byProject', data.byProject.length, Math.min(getLimit('byProject'), data.byProject.length))}
            </div>
          </div>

          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按宿主机 ({data.byHost.length})</span>
            </div>
            <div className="cc-uab-rows">
              <div className="cc-uab-thead cc-uab-grid-entity">
                <span>宿主机</span>
                <span>会话 / 轮次</span>
                <span>总消耗与占比</span>
                <span>缓存命中</span>
                <span className="cc-uab-right">实付 / 等价</span>
              </div>
              {data.byHost.slice(0, getLimit('byHost')).map((row) => {
                const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                return (
                  <div key={row.hostId} className="cc-uab-row cc-uab-grid-entity">
                    <div className="cc-uab-ident-line">
                      <span className="cc-uab-name mono">{row.hostName}</span>
                      <span className={`cc-uab-tag${row.online ? ' is-live' : ''}`}>
                        {row.online ? '在线' : '离线'}
                      </span>
                    </div>
                    <span className="cc-uab-metrics mono">
                      {row.tasks} 会话 / {row.turns} 轮
                    </span>
                    <div className="cc-uab-share">
                      <div className="cc-uab-share-top mono">
                        <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                        <span className="cc-uab-share-pct">{share}%</span>
                      </div>
                      <div className="cc-uab-share-track">
                        <div className="cc-uab-share-fill" style={{ width: `${Math.max(2, share)}%` }} />
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <span>缓读 {fmtCompactTokens(row.cacheReadTokens)}</span>
                      <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                  </div>
                );
              })}
              {renderPager('byHost', data.byHost.length, Math.min(getLimit('byHost'), data.byHost.length))}
            </div>
          </div>
        </>
      )}

      {activeTab === 'orchestration_role' && (
        <>
          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按编排驱动来源 ({data.byOrchestration.length})</span>
              <span className="cc-uab-subhead-note">对比 Goal Mode / 守护 / 工作流与手动交互投入产出</span>
            </div>
            <div className="cc-uab-rows">
              {data.byOrchestration.map((row) => {
                const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                return (
                  <div key={row.source} className="cc-uab-row cc-uab-grid-entity">
                    <div className="cc-uab-ident-line">
                      <i
                        className="cc-uab-swatch"
                        style={{ background: ORCH_COLORS[row.source] ?? 'var(--chart-s7)' }}
                      />
                      <span className="cc-uab-name">{ORCH_LABELS[row.source] ?? row.source}</span>
                    </div>
                    <span className="cc-uab-metrics mono">
                      {row.tasks} 会话 / {row.turns} 轮
                    </span>
                    <div className="cc-uab-share">
                      <div className="cc-uab-share-top mono">
                        <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                        <span className="cc-uab-share-pct">{share}%</span>
                      </div>
                      <div className="cc-uab-share-track">
                        <div
                          className="cc-uab-share-fill"
                          style={{
                            width: `${Math.max(2, share)}%`,
                            background: ORCH_COLORS[row.source] ?? 'var(--chart-s2)',
                          }}
                        />
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                      <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="cc-uab-subblock">
            <div className="cc-uab-subhead">
              <span className="cc-uab-subhead-title">按会话职责角色 ({data.byRole.length})</span>
            </div>
            <div className="cc-uab-rows">
              {data.byRole.map((row) => {
                const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                return (
                  <div key={row.role} className="cc-uab-row cc-uab-grid-entity">
                    <span className="cc-uab-name">{ROLE_LABELS[row.role] ?? row.role}</span>
                    <span className="cc-uab-metrics mono">
                      {row.sessions} 会话 / {row.turns} 轮
                    </span>
                    <div className="cc-uab-share">
                      <div className="cc-uab-share-top mono">
                        <span className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</span>
                        <span className="cc-uab-share-pct">{share}%</span>
                      </div>
                      <div className="cc-uab-share-track">
                        <div className="cc-uab-share-fill is-sub" style={{ width: `${Math.max(2, share)}%` }} />
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                      <span>缓 {row.cacheHitRate.toFixed(1)}%</span>
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {activeTab === 'top_tasks' && (
        <div className="cc-uab-subblock">
          <div className="cc-uab-subhead">
            <span className="cc-uab-subhead-title">Top 高消耗会话 ({data.topTasks.length})</span>
            <span className="cc-uab-subhead-note">按周期总消耗降序，支持一键打开原会话复盘</span>
          </div>
          {data.topTasks.length > 0 ? (
            <div className="cc-uab-rows">
              <div className="cc-uab-thead cc-uab-grid-task">
                <span>#</span>
                <span>会话与接力引擎</span>
                <span>总消耗与效率</span>
                <span className="cc-uab-right">实付 / 等价</span>
                <span className="cc-uab-right">操作</span>
              </div>
              {data.topTasks.slice(0, getLimit('topTasks')).map((row, idx) => {
                const titleInfo = summarizeUsageDiagnostic(row.title, `高消耗会话 #${idx + 1}`);
                return (
                  <div key={row.taskId} className="cc-uab-row cc-uab-grid-task">
                    <span className="cc-uab-kpi-side mono">#{idx + 1}</span>
                    <div className="cc-uab-ident">
                      <div className="cc-uab-ident-line">
                        <span className="cc-uab-name" title={titleInfo.headline}>
                          {titleInfo.headline}
                        </span>
                      </div>
                      <div className="cc-uab-meta-line">
                        <span>{row.projectName}</span>
                        <span>{ORCH_LABELS[row.orchestrationSource] ?? row.orchestrationSource}</span>
                        {row.harnesses.slice(0, 2).map((h) => (
                          <HarnessBadge key={h} kind={(h as HarnessKind) || 'codex'} />
                        ))}
                        {row.harnesses.length > 2 && (
                          <span className="cc-uab-tag mono">+{row.harnesses.length - 2} 引擎</span>
                        )}
                        {titleInfo.rawDetail && (
                          <details className="cc-uab-diag-details">
                            <summary className="cc-uab-diag-summary">原始标题</summary>
                            <div className="cc-uab-diag-raw mono">{titleInfo.rawDetail}</div>
                          </details>
                        )}
                      </div>
                    </div>
                    <div className="cc-uab-metrics mono">
                      <strong className="cc-uab-share-val">{fmtCompactTokens(row.totalTokens)}</strong>
                      <span>{row.turns} 轮</span>
                      <span>缓 {row.cacheHitRate.toFixed(0)}%</span>
                    </div>
                    <div className="cc-uab-cost mono">
                      <DualCost actual={row.actualCostUsd} sub={row.subscriptionEquivalentUsd} />
                    </div>
                    <div className="cc-uab-right">
                      <button type="button" className="cc-uab-inline-btn">
                        打开
                      </button>
                    </div>
                  </div>
                );
              })}
              {renderPager('topTasks', data.topTasks.length, Math.min(getLimit('topTasks'), data.topTasks.length))}
            </div>
          ) : (
            <div className="cc-uab-subhead-note">暂无会话消耗记录</div>
          )}
        </div>
      )}
    </div>
  );

  const headerActions = (
    <div className="cc-uab-actions">
      <button type="button" className="cc-uab-inline-btn is-ghost">
        <ZapIcon size={12} />
        <span>5h / 周订阅额度</span>
      </button>
      <button
        type="button"
        className="cc-uab-inline-btn"
        aria-expanded={pricingOpen}
        onClick={() => setPricingOpen((v) => !v)}
      >
        <SlidersIcon size={13} />
        <span>单价配置</span>
      </button>
      <button type="button" className="cc-uab-inline-btn" disabled={isEmpty}>
        <DownloadIcon size={13} />
        <span>导出 CSV</span>
      </button>
      <button type="button" className="cc-uab-inline-btn" disabled={isEmpty}>
        <span>JSON</span>
      </button>
      <button
        type="button"
        className={`cc-uab-inline-btn${pricingOpen ? '' : ' is-primary'}`}
      >
        <RefreshIcon size={12} />
        <span>刷新</span>
      </button>
    </div>
  );

  /* ── Plan A: Editorial Single-Column Stream ── */
  if (variant === 'a') {
    return (
      <div className="cc-uab-root" data-proposal="a">
        <div className="cc-uab-header">
          <div className="cc-uab-heading">
            <h1 className="cc-uab-title">Token 多维用量统计</h1>
            <span className="cc-uab-range-meta mono">
              {data.range.from.slice(0, 10)} ~ {data.range.to.slice(0, 10)}
            </span>
          </div>
          {headerActions}
        </div>

        <div className="cc-uab-control-band" role="region" aria-label="用量筛选条件">
          <div className="cc-uab-control-row">
            <div className="cc-uab-control-left">
              {periodControl}
              <details className="cc-uab-filter-disclosure">
                <summary className="cc-uab-filter-summary">
                  <SlidersIcon size={12} />
                  <span>多维筛选</span>
                  {activeFilterCount > 0 && <span className="cc-uab-count-pill">{activeFilterCount}</span>}
                </summary>
                <div className="cc-uab-filter-grid">{filterSelectNodes}</div>
              </details>
            </div>
            <div className="cc-uab-filter-inline">
              {activeFilterCount > 0 ? (
                <button type="button" className="cc-uab-inline-btn is-ghost" onClick={resetAllFilters}>
                  重置筛选
                </button>
              ) : (
                <span className="cc-uab-range-meta mono" aria-live="polite">
                  共 {data.byChannel.length} 渠道 · {data.byModel.length} 模型
                </span>
              )}
            </div>
          </div>

          {customDateBar}
        </div>

        {pricingPanel}
        {kpiRibbon}
        {trendSection}

        {!isEmpty && (
          <section className="cc-uab-section" aria-label="多维明细下钻">
            <div className="cc-uab-section-head">
              <h2 className="cc-uab-section-title">多维明细下钻</h2>
              <div className="cc-uab-tablist" role="tablist" aria-label="用量分析维度">
                {tabItems.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === t.key}
                    tabIndex={activeTab === t.key ? 0 : -1}
                    className={`cc-uab-tab${activeTab === t.key ? ' is-active' : ''}`}
                    onClick={() => setActiveTab(t.key)}
                  >
                    <span>{t.label}</span>
                    <span className="cc-uab-count-pill">{t.count}</span>
                  </button>
                ))}
              </div>
            </div>
            {breakdownPanel}
          </section>
        )}
      </div>
    );
  }

  /* ── Plan B: Split Analytics Workbench (Left 248px Sticky Rail + Right Wide Canvas) ── */
  return (
    <div className="cc-uab-root" data-proposal="b">
      <div className="cc-uab-header">
        <div className="cc-uab-heading">
          <h1 className="cc-uab-title">Token 多维用量统计</h1>
          <span className="cc-uab-range-meta mono">
            {data.range.from.slice(0, 10)} ~ {data.range.to.slice(0, 10)}
          </span>
        </div>
        {headerActions}
      </div>

      <div className="cc-uab-b-shell">
        <aside className="cc-uab-b-rail" aria-label="分析维度与筛选导航">
          <div className="cc-uab-b-rail-group">
            <span className="cc-uab-b-rail-label">分析维度</span>
            <div className="cc-uab-b-nav" role="tablist" aria-label="用量分析维度">
              {tabItems.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === t.key}
                  tabIndex={activeTab === t.key ? 0 : -1}
                  className={`cc-uab-b-nav-item${activeTab === t.key ? ' is-active' : ''}`}
                  onClick={() => setActiveTab(t.key)}
                >
                  <span>{t.label}</span>
                  <span className="cc-uab-count-pill">{t.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="cc-uab-b-rail-group">
            <span className="cc-uab-b-rail-label">时间区间</span>
            {periodControl}
            {customDateBar}
          </div>

          <details className="cc-uab-filter-disclosure">
            <summary className="cc-uab-filter-summary">
              <SlidersIcon size={12} />
              <span>维度筛选</span>
              {activeFilterCount > 0 && <span className="cc-uab-count-pill">{activeFilterCount}</span>}
            </summary>
            <div className="cc-uab-b-rail-filters">{filterSelectNodes}</div>
          </details>

          {activeFilterCount > 0 && (
            <button type="button" className="cc-uab-inline-btn is-ghost" onClick={resetAllFilters}>
              重置筛选
            </button>
          )}
        </aside>

        <div className="cc-uab-b-main">
          {pricingPanel}
          {kpiRibbon}
          {trendSection}
          {!isEmpty && (
            <section className="cc-uab-section" aria-label="当前维度明细">
              {breakdownPanel}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
