import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  ActivityIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  InfoIcon,
  RefreshIcon,
  SettingsIcon,
  SlidersIcon,
  ZapIcon,
} from '../../../components/ui/icons';
import { Banner, Button, StatePanel, StudioSelect } from '../../../components/ui/primitives';
import { AutomationsUsagePage } from '../../../features/automations/AutomationsUsagePage';
import type {
  HostItem,
  QuotaStateItem,
  SubscriptionModelTpsItem,
  SubscriptionQuotaCardItem,
  SubscriptionQuotaDashboardResponse,
  SubscriptionQuotaPoolItem,
  SubscriptionTimelineBucket,
  SubscriptionWindowGauge,
} from '../../../lib/api';
import { formatTpsNumber, type ModelTpsSnapshot } from '../../../lib/modelTps';
import { formatQuotaCountdown, resolveQuotaDisplay } from '../../../lib/quotaDisplay';
import {
  fixtureCatalogs,
  fixtureChannels,
  fixtureHosts as autoFixtureHosts,
  fixtureProjects,
  fixtureTasks,
} from '../automations/automationsFixtureData';
import { installQuotasFetchMock } from './QuotasBaseline.fixtures';
import { QUOTA_FIXTURE_NOW_MS } from './quotasFixtureData';
import './quotas-ab.css';

export type SecondaryProposalTab = 'automations' | 'workflows' | 'subscriptions' | 'usage';

const HARNESS_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
  droid: 'Factory Droid',
  dsh: 'DeepSeek',
};

const HARNESS_COLORS: Record<string, string> = {
  claude: 'var(--purple)',
  codex: 'var(--blue)',
  antigravity: 'var(--amber)',
  droid: 'var(--green)',
  dsh: 'var(--harness-ds-fg)',
};

const SOURCE_LABELS: Record<SubscriptionWindowGauge['source'], string> = {
  official_telemetry: '官方遥测',
  calibrated_hybrid: '官方遥测',
  local_transcript: '本地日志估算',
  ledger_estimate: '自定义预算',
  unsupported: '无此窗口限制',
};

const PLAN_SOURCE_LABELS: Record<SubscriptionQuotaCardItem['planSource'], string> = {
  telemetry_detected: '遥测识别',
  auto_inferred: '账本估算',
  user_configured: '已指定套餐',
  unconfigured: '待选套餐',
};

const MACHINE_DIAG_RE =
  /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;

function summarizeProviderNote(raw: string | null | undefined): {
  headline: string;
  rawDiagnostic: string | null;
} | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (MACHINE_DIAG_RE.test(trimmed)) {
    return {
      headline: '通道探活存在诊断异常（已保留真实额度）',
      rawDiagnostic: trimmed,
    };
  }
  if (trimmed.length > 44) {
    return {
      headline: `${trimmed.slice(0, 42)}…`,
      rawDiagnostic: trimmed,
    };
  }
  return { headline: trimmed, rawDiagnostic: null };
}

function fmtCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtUsd(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '$0.00';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  if (v < 10) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(1)}`;
}

function fmtTtft(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  return `${(ms / 1000).toFixed(2)}s`;
}

function resolvePools(item: SubscriptionQuotaCardItem): SubscriptionQuotaPoolItem[] {
  if (Array.isArray(item.pools) && item.pools.length > 0) return item.pools;
  return [
    {
      key: 'default',
      label: '主账号共享额度池',
      modelsHint: null,
      status:
        item.window5h.status === 'exhausted' || item.windowWeekly.status === 'exhausted'
          ? 'exhausted'
          : item.window5h.status === 'warning' || item.windowWeekly.status === 'warning'
            ? 'warning'
            : 'normal',
      bindingWindow: null,
      bindingNote: null,
      window5h: item.window5h,
      windowWeekly: item.windowWeekly,
      windowMonthly: null,
      models: item.tpsAndLatency.byModel,
    },
  ];
}

function computeTightestSignal(item: SubscriptionQuotaCardItem): {
  tone: 'ok' | 'warn' | 'alert';
  glyph: string;
  pct: number | null;
  label: string;
} {
  const pools = resolvePools(item);
  let worstPct: number | null = null;
  let worstWindow = '周';
  let hasExhausted = false;
  let hasWarning = false;

  for (const p of pools) {
    if (p.status === 'exhausted') hasExhausted = true;
    if (p.status === 'warning') hasWarning = true;
    const checks: Array<[SubscriptionWindowGauge | null, string]> = [
      [p.window5h, '5h'],
      [p.windowWeekly, '周'],
      [p.windowMonthly, '月'],
    ];
    for (const [g, w] of checks) {
      if (!g || !g.supported) continue;
      if (g.status === 'exhausted') {
        hasExhausted = true;
        worstPct = 0;
        worstWindow = w;
      } else if (g.remainingPercent !== null) {
        if (g.status === 'warning') hasWarning = true;
        if (worstPct === null || g.remainingPercent < worstPct) {
          worstPct = g.remainingPercent;
          worstWindow = w;
        }
      }
    }
  }

  if (hasExhausted || worstPct === 0) {
    return { tone: 'alert', glyph: '!', pct: 0, label: `${worstWindow}已耗尽` };
  }
  if (hasWarning || (worstPct !== null && worstPct <= 20)) {
    return {
      tone: 'warn',
      glyph: '▲',
      pct: worstPct,
      label: worstPct !== null ? `${worstWindow}余 ${worstPct}%` : '偏紧',
    };
  }
  return {
    tone: 'ok',
    glyph: '●',
    pct: worstPct,
    label: worstPct !== null ? `${worstWindow}余 ${worstPct}%` : '充裕',
  };
}

function resolvePacingSummary(
  gauge: SubscriptionWindowGauge,
  nowMs: number,
): { label: string; tone: 'ok' | 'warn' | 'alert' } | null {
  if (!gauge.supported) return null;
  if (gauge.status === 'exhausted') return { label: '已触顶', tone: 'alert' };
  if (gauge.willLastUntilReset === false && gauge.projectedExhaustionAt) {
    const cd = formatQuotaCountdown(gauge.projectedExhaustionAt, nowMs);
    if (cd && cd !== '即将重置') return { label: `约 ${cd} 后耗尽`, tone: 'alert' };
  }
  if (gauge.paceStage && gauge.paceDeltaPercent !== null) {
    const d = Math.round(Math.abs(gauge.paceDeltaPercent) * 10) / 10;
    if (gauge.paceStage === 'critical_deficit') return { label: `透支 ${d}%`, tone: 'alert' };
    if (gauge.paceStage === 'deficit') return { label: `超前 ${d}%`, tone: 'warn' };
    if (gauge.paceStage === 'reserve') return { label: `储备 +${d}%`, tone: 'ok' };
    return { label: '配速均衡', tone: 'ok' };
  }
  return null;
}

/* ---------- Slice 0: Upgraded Secondary Views Modal Shell ---------- */
export function QuotasProposalShell({
  initialTab,
  constrained = false,
  renderSubscriptions,
}: {
  initialTab: SecondaryProposalTab;
  constrained?: boolean;
  renderSubscriptions: (onOpenUsage: () => void) => ReactNode;
}) {
  installQuotasFetchMock('ready');
  const [tab, setTab] = useState<SecondaryProposalTab>(initialTab);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const order: SecondaryProposalTab[] = ['automations', 'workflows', 'subscriptions', 'usage'];
  const labels: Record<SecondaryProposalTab, string> = {
    automations: '定时自动化',
    workflows: '工作流',
    subscriptions: '订阅额度',
    usage: '用量统计',
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = tabsRef.current
      ? Array.from(tabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
    setTab(order[nextIdx]!);
  };

  return (
    <div className={`quotas-fixture-stage${constrained ? ' is-constrained' : ''}`}>
      <div className="v3-modal-backdrop" role="dialog" aria-modal="true" aria-label="二级视图">
        <div className="v3-modal-card xl cc-qab-modal">
          <div className="cc-qab-modal-head">
            <div className="cc-qab-tabs-scroll">
              <div
                ref={tabsRef}
                className="cc-qab-sec-tabs"
                role="tablist"
                aria-label="工作台视图"
                onKeyDown={handleKeyDown}
              >
                {order.map((k) => {
                  const active = tab === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      className={`cc-qab-sec-tab${active ? ' is-active' : ''}`}
                      onClick={() => setTab(k)}
                    >
                      {labels[k]}
                    </button>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              className="cc-qab-close-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              onClick={() => {}}
            >
              <CloseIcon size={15} />
            </button>
          </div>
          <div className="v3-secondary-modal-body cc-qab-body">
            {tab === 'subscriptions' ? (
              renderSubscriptions(() => setTab('usage'))
            ) : tab === 'automations' ? (
              <AutomationsUsagePage
                projects={fixtureProjects}
                hosts={autoFixtureHosts}
                tasks={fixtureTasks}
                modelChannels={fixtureChannels}
                modelCatalogs={fixtureCatalogs}
                initialTab="schedules"
                embeddedInSecondaryModal
                onOpenTask={() => {}}
              />
            ) : (
              <StatePanel
                compact
                variant="empty"
                title={tab === 'usage' ? '用量统计（Batch 2 排期）' : '工作流（Batch 3 排期）'}
                description="二级视图顶栏与键盘漫游已按 Slice 0 统一，内容页将在对应批次按同等 v0.5 标准改造。"
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- Shared Sub-Components for Both A & B ---------- */
function KpiRibbon({
  data,
  liveStreamCount,
  totalLiveTps,
  nowMs,
}: {
  data: SubscriptionQuotaDashboardResponse;
  liveStreamCount: number;
  totalLiveTps: number | null;
  nowMs: number;
}) {
  const s = data.summary;
  const alertTone = s.constrainedCount > 0 ? 'is-alert' : s.fastBurnCount > 0 ? 'is-warn' : '';
  return (
    <div className="cc-qab-kpi-ribbon" aria-label="订阅额度核心概览">
      <div className="cc-qab-kpi-cell">
        <div className="cc-qab-kpi-head">
          <span className="cc-qab-kpi-label">5h 窗口折算</span>
          <span className="cc-qab-kpi-meta mono">{fmtCompactTokens(s.window5hTotalTokens)} tok</span>
        </div>
        <strong className="cc-qab-kpi-val mono">{fmtUsd(s.window5hTotalEquivalentUsd)}</strong>
        <span className="cc-qab-kpi-sub mono">
          {s.tightest5h
            ? `最紧余 ${s.tightest5h.remainingPercent}% · ${s.tightest5h.title}`
            : '无 5h 受限订阅'}
        </span>
      </div>

      <div className="cc-qab-kpi-cell">
        <div className="cc-qab-kpi-head">
          <span className="cc-qab-kpi-label">
            {s.totalPlanWeeklyCapacityUsd > 0 ? '周套餐等价容量' : '周周期折算与回本'}
          </span>
          <span className="cc-qab-kpi-meta mono">
            {s.estimatedMonthlySubscriptionFeeUsd > 0
              ? `月费 ${fmtUsd(s.estimatedMonthlySubscriptionFeeUsd)}`
              : `${fmtCompactTokens(s.weeklyTotalTokens)} tok`}
          </span>
        </div>
        <strong className="cc-qab-kpi-val mono">
          {s.totalPlanWeeklyCapacityUsd > 0
            ? `~${fmtUsd(s.totalPlanWeeklyCapacityUsd)}`
            : fmtUsd(s.weeklyTotalEquivalentUsd)}
        </strong>
        <span className="cc-qab-kpi-sub mono">
          {s.totalPlanWeeklyCapacityUsd > 0
            ? `约余 ~${fmtUsd(s.totalPlanWeeklyRemainingUsd)}${s.valueRoiMultiplier !== null ? ` · 回本 ${s.valueRoiMultiplier}×` : ''}`
            : '按公开 API 权重折算'}
        </span>
      </div>

      <div className="cc-qab-kpi-cell">
        <div className="cc-qab-kpi-head">
          <span className="cc-qab-kpi-label">
            {liveStreamCount > 0 ? '实时流式解码 TPS' : '7 天流式均速'}
          </span>
          <span className="cc-qab-kpi-meta mono">
            {liveStreamCount > 0 ? `${liveStreamCount} 路输出中` : `TTFT ${fmtTtft(s.overallAvgTtftMs)}`}
          </span>
        </div>
        <strong className="cc-qab-kpi-val mono">
          {totalLiveTps !== null
            ? `${formatTpsNumber(totalLiveTps)} tok/s`
            : s.overallAvgDecodeTps !== null
              ? `${formatTpsNumber(s.overallAvgDecodeTps)} tok/s`
              : '—'}
        </strong>
        <span className="cc-qab-kpi-sub mono">
          {s.overallAvgDecodeTps !== null
            ? `7天均速 ${formatTpsNumber(s.overallAvgDecodeTps)} · 峰值 ${formatTpsNumber(s.overallPeakDecodeTps)} tok/s`
            : '仅统计托管实时流式回合'}
        </span>
      </div>

      <div className="cc-qab-kpi-cell">
        <div className="cc-qab-kpi-head">
          <span className="cc-qab-kpi-label">配速与预警</span>
          <span className="cc-qab-kpi-meta mono">{s.activeSubscriptions} 个活跃订阅</span>
        </div>
        <strong className={`cc-qab-kpi-val mono ${alertTone}`}>
          {s.constrainedCount > 0
            ? `${s.constrainedCount} 项预警`
            : s.fastBurnCount > 0
              ? `${s.fastBurnCount} 项偏快`
              : '全部充裕'}
        </strong>
        <span className="cc-qab-kpi-sub mono">
          {s.earliestProjectedExhaustion
            ? (() => {
                const cd = formatQuotaCountdown(s.earliestProjectedExhaustion.at, nowMs);
                return `最快 ${cd || '即将'} 触顶 · ${s.earliestProjectedExhaustion.title}`;
              })()
            : '按当前燃尽速度均可平稳撑到重置'}
        </span>
      </div>
    </div>
  );
}

function DualBurnCharts({
  hourly5h,
  daily7d,
  hovered5h,
  onHover5h,
  hovered7d,
  onHover7d,
}: {
  hourly5h: SubscriptionTimelineBucket[];
  daily7d: SubscriptionTimelineBucket[];
  hovered5h: string | null;
  onHover5h: (k: string) => void;
  hovered7d: string | null;
  onHover7d: (k: string) => void;
}) {
  const max5h = Math.max(1, ...hourly5h.map((b) => b.totalTokens));
  const max7d = Math.max(1, ...daily7d.map((b) => b.totalTokens));
  const active5h =
    (hovered5h ? hourly5h.find((b) => b.bucket === hovered5h) : null) ??
    hourly5h[hourly5h.length - 1] ??
    null;
  const active7d =
    (hovered7d ? daily7d.find((b) => b.bucket === hovered7d) : null) ??
    daily7d[daily7d.length - 1] ??
    null;

  const renderBars = (
    buckets: SubscriptionTimelineBucket[],
    maxVal: number,
    activeKey: string | null,
    onSelect: (k: string) => void,
    sparseTicks: boolean,
    ariaLabel: string,
  ) => (
    <div className="cc-qab-chart-scroll">
      <div className="cc-qab-chart-bars" role="group" aria-label={ariaLabel}>
        {buckets.map((b, idx) => {
          const hPct = b.totalTokens > 0 ? Math.max(5, Math.round((b.totalTokens / maxVal) * 100)) : 0;
          const segments = Object.entries(b.byHarness)
            .filter(([, v]) => v > 0)
            .sort((a, b2) => b2[1] - a[1]);
          const isActive = activeKey === b.bucket;
          const showTick =
            !sparseTicks || idx === 0 || idx === buckets.length - 1 || idx % 5 === 0;
          return (
            <button
              key={b.bucket}
              type="button"
              className={`cc-qab-bar-col${isActive ? ' is-active' : ''}`}
              aria-pressed={isActive}
              aria-label={`${b.label}: ${fmtCompactTokens(b.totalTokens)} tokens, ${fmtUsd(b.equivalentCostUsd)}`}
              onClick={() => onSelect(b.bucket)}
              onMouseEnter={() => onSelect(b.bucket)}
              onFocus={() => onSelect(b.bucket)}
            >
              <div className="cc-qab-bar-well">
                {hPct > 0 && (
                  <div className="cc-qab-bar-stack" style={{ height: `${hPct}%` }}>
                    {segments.map(([h, v]) => (
                      <span
                        key={h}
                        className="cc-qab-bar-seg"
                        style={{ flexGrow: v, background: HARNESS_COLORS[h] ?? 'var(--dim)' }}
                      />
                    ))}
                  </div>
                )}
              </div>
              <span
                className={`cc-qab-bar-lbl mono${showTick ? '' : ' is-tick-hidden'}${idx === 0 ? ' is-tick-first' : idx === buckets.length - 1 ? ' is-tick-last' : ''}`}
              >
                {b.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="cc-qab-charts-grid">
      <div className="cc-qab-chart-panel">
        <div className="cc-qab-chart-head">
          <span className="cc-qab-chart-title">近 5 小时消耗轨迹（15 分钟桶）</span>
          {active5h && (
            <span className="cc-qab-chart-readout mono">
              {active5h.label} · {fmtCompactTokens(active5h.totalTokens)} tok ·{' '}
              {fmtUsd(active5h.equivalentCostUsd)}
            </span>
          )}
        </div>
        {renderBars(hourly5h, max5h, hovered5h, onHover5h, true, '近 5 小时滚动消耗柱状图')}
      </div>

      <div className="cc-qab-chart-panel">
        <div className="cc-qab-chart-head">
          <span className="cc-qab-chart-title">近 7 天日消耗趋势</span>
          {active7d && (
            <span className="cc-qab-chart-readout mono">
              {active7d.label} · {fmtCompactTokens(active7d.totalTokens)} tok ·{' '}
              {fmtUsd(active7d.equivalentCostUsd)}
            </span>
          )}
        </div>
        {renderBars(daily7d, max7d, hovered7d, onHover7d, false, '近 7 天周额度日消耗趋势图')}
      </div>
    </div>
  );
}

function GaugeWell({
  label,
  gauge,
  kind,
  nowMs,
}: {
  label: string;
  gauge: SubscriptionWindowGauge;
  kind: '5h' | 'weekly' | 'monthly';
  nowMs: number;
}) {
  if (!gauge.supported) {
    return (
      <div className="cc-qab-gauge-well" data-window={kind}>
        <div className="cc-qab-gauge-head">
          <span className="cc-qab-gauge-title">
            <ClockIcon size={12} /> {label}
          </span>
          <span className="cc-qab-status-word is-soft">无此窗口限制</span>
        </div>
        <div className="cc-qab-gauge-line">
          <span>{gauge.unsupportedReason ?? '当前订阅档位不适用该时间窗口'}</span>
        </div>
        <div className="cc-qab-gauge-line mono">
          <span>托管 {fmtCompactTokens(gauge.metrics.totalTokens)} tok</span>
          <span>折算 {fmtUsd(gauge.metrics.equivalentCostUsd)}</span>
        </div>
      </div>
    );
  }

  const remPct = gauge.remainingPercent;
  const usedPct = gauge.usedPercent;
  const isAlert = gauge.status === 'exhausted' || remPct === 0;
  const isWarn = !isAlert && (gauge.status === 'warning' || (remPct !== null && remPct <= 20));
  const toneCls = isAlert ? 'is-alert' : isWarn ? 'is-warn' : 'is-ok';
  const fillPct = isAlert ? 0 : Math.min(100, Math.max(remPct ?? 0, remPct && remPct > 0 ? 2 : 0));
  const pacing = resolvePacingSummary(gauge, nowMs);
  const resetCd = formatQuotaCountdown(gauge.resetAt, nowMs);
  const showPaceTick =
    !gauge.hasExplicitBudgetCeiling &&
    gauge.expectedRemainingPercent !== null &&
    gauge.expectedRemainingPercent > 1 &&
    gauge.expectedRemainingPercent < 99;

  return (
    <div className="cc-qab-gauge-well" data-window={kind}>
      <div className="cc-qab-gauge-head">
        <span className="cc-qab-gauge-title">
          <ClockIcon size={12} /> {label}
        </span>
        <div className="cc-qab-gauge-nums mono">
          {pacing && (
            <span className={`cc-qab-status-word is-${pacing.tone}`}>{pacing.label}</span>
          )}
          <span className={`cc-qab-status-word ${toneCls}`}>
            {isAlert ? '已耗尽' : remPct !== null ? `余 ${remPct}% · 用 ${usedPct}%` : '待统计'}
          </span>
        </div>
      </div>

      <div
        className="cc-qab-meter-track"
        role="progressbar"
        aria-label={`${label}剩余额度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={isAlert ? 0 : (remPct ?? undefined)}
      >
        <div
          className={`cc-qab-meter-fill ${isAlert ? 'is-alert' : isWarn ? 'is-warn' : ''}`}
          style={{ width: `${fillPct}%` }}
        />
        {showPaceTick && (
          <span
            className="cc-qab-pace-tick"
            style={{ left: `${gauge.expectedRemainingPercent}%` }}
            aria-hidden="true"
          />
        )}
      </div>

      <div className="cc-qab-gauge-line mono">
        <span>
          {gauge.hasExplicitBudgetCeiling
            ? `${fmtUsd(gauge.metrics.equivalentCostUsd)}${gauge.budgetUsd !== null ? ` / ${fmtUsd(gauge.budgetUsd)}` : ''}`
            : gauge.planReferenceUsd !== null
              ? `档位基准 ~${fmtUsd(gauge.planReferenceUsd)}${gauge.estimatedRemainingUsd !== null ? ` · 约余 ~${fmtUsd(gauge.estimatedRemainingUsd)}` : ''}`
              : gauge.externalUsageDetected
                ? `外部 CLI/IDE 已用 ${gauge.officialUsedPercent}%`
                : gauge.elapsedPercent !== null
                  ? `时间已过 ${gauge.elapsedPercent}%`
                  : SOURCE_LABELS[gauge.source]}
        </span>
        <span>
          {resetCd ? (resetCd === '即将重置' ? '即将重置' : `${resetCd} 后重置`) : '等待激活'}
        </span>
      </div>

      <div className="cc-qab-gauge-line mono">
        <span>
          {(kind === 'weekly' || kind === 'monthly') && gauge.dailyTargetPercent !== null
            ? `日均可用 ${gauge.dailyTargetPercent}%/天`
            : `${fmtCompactTokens(gauge.metrics.totalTokens)} tok`}
        </span>
        <span>
          {gauge.empiricalWindowCapacityUsd !== null
            ? `本轮实测 ~${fmtUsd(gauge.empiricalWindowCapacityUsd)}`
            : SOURCE_LABELS[gauge.source]}
        </span>
      </div>
    </div>
  );
}

function SubscriptionDetailBody({
  item,
  nowMs,
  isEditingCustom,
  custom5h,
  customWk,
  customErr,
  onChange5h,
  onChangeWk,
  onCancelCustom,
  onSaveCustom,
}: {
  item: SubscriptionQuotaCardItem;
  nowMs: number;
  isEditingCustom: boolean;
  custom5h: string;
  customWk: string;
  customErr: string | null;
  onChange5h: (v: string) => void;
  onChangeWk: (v: string) => void;
  onCancelCustom: () => void;
  onSaveCustom: () => void;
}) {
  const pools = resolvePools(item);
  const hasMultiPools = pools.length > 1;
  const vt = item.valueTrack;
  const hasValuation =
    vt && (vt.planWeeklyCapacityUsd !== null || vt.planMonthlyCapacityUsd !== null);

  const renderModels = (models: SubscriptionModelTpsItem[]) => {
    if (models.length === 0) return null;
    return (
      <div className="cc-qab-model-list">
        {models.slice(0, 6).map((m) => (
          <div key={m.model} className="cc-qab-model-row mono">
            <span className="cc-qab-model-id">{m.model}</span>
            <span>
              {[
                m.avgDecodeTps !== null ? `${formatTpsNumber(m.avgDecodeTps)} t/s` : '',
                m.outputTokens7d > 0 ? `出 ${fmtCompactTokens(m.outputTokens7d)}` : '',
                m.equivalentCostUsd7d > 0 ? fmtUsd(m.equivalentCostUsd7d) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
        ))}
      </div>
    );
  };

  return (
    <>
      {isEditingCustom && (
        <div className="cc-qab-custom-editor" data-escape-trap="true">
          <label className="cc-qab-custom-field">
            <span>5h 窗口预算 ($ USD，留空无 5h 限制)</span>
            <input
              type="number"
              step="any"
              min="0"
              className="cc-input mono"
              placeholder="如 90"
              value={custom5h}
              onChange={(e) => onChange5h(e.target.value)}
            />
          </label>
          <label className="cc-qab-custom-field">
            <span>7 天周额度预算 ($ USD 等价)</span>
            <input
              type="number"
              step="any"
              min="0"
              className="cc-input mono"
              placeholder="如 625"
              value={customWk}
              onChange={(e) => onChangeWk(e.target.value)}
            />
          </label>
          <div className="cc-qab-custom-actions">
            <Button type="button" size="sm" variant="ghost" onClick={onCancelCustom}>
              取消
            </Button>
            <Button type="button" size="sm" variant="primary" onClick={onSaveCustom}>
              保存预算
            </Button>
          </div>
          {customErr && (
            <div className="cc-qab-custom-error" role="alert">
              {customErr}
            </div>
          )}
        </div>
      )}

      {hasValuation ? (
        <div className="cc-qab-valuation-bar mono">
          <span className="cc-qab-valuation-tag">套餐档位基准价值</span>
          <div className="cc-qab-valuation-items">
            {item.planPriceMonthlyUsd !== null && item.planPriceMonthlyUsd > 0 && (
              <span>
                月费 <strong>{fmtUsd(item.planPriceMonthlyUsd)}</strong>
              </span>
            )}
            {vt.planWeeklyCapacityUsd !== null && (
              <span>
                周容量 <strong>~{fmtUsd(vt.planWeeklyCapacityUsd)}</strong>
              </span>
            )}
            {vt.planMonthlyCapacityUsd !== null && (
              <span>
                月价值 <strong>~{fmtUsd(vt.planMonthlyCapacityUsd)}</strong>
                {vt.planCapacityMultiplier !== null ? ` (${vt.planCapacityMultiplier}×)` : ''}
              </span>
            )}
            {vt.planWeeklyRemainingUsd !== null && (
              <span className="cc-qab-status-word is-ok">
                本周期约余 ~{fmtUsd(vt.planWeeklyRemainingUsd)}
              </span>
            )}
          </div>
        </div>
      ) : item.planSource === 'unconfigured' ? (
        <div className="cc-qab-valuation-bar">
          <span className="cc-qab-valuation-tag">待选套餐档位</span>
          <span>选择实际订阅档位后即可换算 5h / 周 / 月美元价值与剩余额度</span>
        </div>
      ) : null}

      <div className="cc-qab-pools-stack">
        {pools.map((pool) => {
          const showMonthly = Boolean(pool.windowMonthly?.supported);
          const hideUnused5h = !pool.window5h.supported && showMonthly;
          const isTriple = pool.window5h.supported && showMonthly;
          const poolTone =
            pool.status === 'exhausted' ? 'is-alert' : pool.status === 'warning' ? 'is-warn' : 'is-ok';
          const wk = pool.windowWeekly;
          const provenance =
            wk.localExternalEquivalentCostUsd > 0 && wk.managedEquivalentCostUsd > 0
              ? `托管 ${fmtUsd(wk.managedEquivalentCostUsd)} + 本机 CLI ${fmtUsd(wk.localExternalEquivalentCostUsd)}`
              : wk.metrics.turns > 0
                ? `托管实测 (${wk.metrics.turns} 轮)`
                : '本周期暂无捕获日志';
          return (
            <div key={pool.key} className="cc-qab-pool-block">
              {hasMultiPools && (
                <div className="cc-qab-pool-head">
                  <div className="cc-qab-pool-title-wrap">
                    <span className={`cc-qab-sig ${poolTone}`} aria-hidden="true">
                      {pool.status === 'exhausted' ? '!' : pool.status === 'warning' ? '▲' : '●'}
                    </span>
                    <strong className="cc-qab-pool-name">{pool.label}</strong>
                    {pool.bindingNote && (
                      <span className={`cc-qab-status-word ${poolTone}`}>{pool.bindingNote}</span>
                    )}
                  </div>
                  {pool.modelsHint && (
                    <span className="cc-qab-pool-hint mono">{pool.modelsHint}</span>
                  )}
                </div>
              )}

              <div className={`cc-qab-gauges-grid${isTriple ? ' is-triple' : ''}`}>
                {!hideUnused5h && (
                  <GaugeWell label="5h 窗口额度" gauge={pool.window5h} kind="5h" nowMs={nowMs} />
                )}
                <GaugeWell label="7天周额度" gauge={pool.windowWeekly} kind="weekly" nowMs={nowMs} />
                {showMonthly && pool.windowMonthly && (
                  <GaugeWell
                    label="30天月额度"
                    gauge={pool.windowMonthly}
                    kind="monthly"
                    nowMs={nowMs}
                  />
                )}
              </div>

              <div className="cc-qab-value-line mono">
                <span>
                  实测 API 等价产出 · 本周期{' '}
                  <strong>{fmtUsd(wk.metrics.equivalentCostUsd)}</strong> (
                  {fmtCompactTokens(wk.metrics.totalTokens)} tok
                  {wk.metrics.cacheHitRate > 0 ? ` · 缓存 ${wk.metrics.cacheHitRate}%` : ''})
                </span>
                <span>{provenance}</span>
              </div>

              {renderModels(pool.models)}
            </div>
          );
        })}
      </div>

      <div className="cc-qab-tps-footer mono">
        <span>
          <ZapIcon size={12} /> 托管流式吞吐：解码均速{' '}
          <strong>
            {item.tpsAndLatency.avgDecodeTps !== null
              ? `${formatTpsNumber(item.tpsAndLatency.avgDecodeTps)} tok/s`
              : '—'}
          </strong>
        </span>
        <span>
          峰值{' '}
          <strong>
            {item.tpsAndLatency.peakDecodeTps !== null
              ? `${formatTpsNumber(item.tpsAndLatency.peakDecodeTps)} tok/s`
              : '—'}
          </strong>
        </span>
        <span>
          均 TTFT <strong>{fmtTtft(item.tpsAndLatency.avgTtftMs)}</strong>
        </span>
        {item.tpsAndLatency.sampledTurns > 0 && (
          <span>样本 {item.tpsAndLatency.sampledTurns} 轮</span>
        )}
      </div>
    </>
  );
}

function PlatformRulesDisclosure() {
  return (
    <details className="cc-qab-rules-details">
      <summary className="cc-qab-rules-summary">
        <span>订阅额度分池口径与多机核算说明（Antigravity · Factory Droid · Codex · Claude）</span>
        <span className="cc-qab-rules-toggle-lbl mono">展开 / 收起</span>
      </summary>
      <div className="cc-qab-rules-grid">
        <div className="cc-qab-rule-item">
          <strong>Google Antigravity（分宿主机 + 双独立池）</strong>
          <p>按宿主机隔离账号与套餐，池内严格区分 Gemini 模型池与 Claude / GPT 模型池各自的 5h 与 7 天周上限。</p>
        </div>
        <div className="cc-qab-rule-item">
          <strong>Factory Droid（Standard + Core 双池）</strong>
          <p>独立展示 Standard 主池与 Droid Core 兜底池各自的 7 天周与 30 天月配额及模型账本。</p>
        </div>
        <div className="cc-qab-rule-item">
          <strong>OpenAI Codex CLI（Plus / Pro / Team）</strong>
          <p>Plus / Team 同时受 5h 与 7 天周约束；Pro 仅受 7 天周约束，纯自定义中转不虚报官方额度。</p>
        </div>
        <div className="cc-qab-rule-item">
          <strong>双轨解耦（官方配速轨 vs 实测等价产出）</strong>
          <p>进度条由官方实时百分比与重置时间驱动，竖线刻度表示匀速基准余量；美元产出与回本倍率独立汇总。</p>
        </div>
      </div>
    </details>
  );
}

/* ============================================================================
 * PLAN A: Full-Width Progressive Directory List
 * ============================================================================ */
export interface QuotasProposalDashboardProps {
  hosts: HostItem[];
  data: SubscriptionQuotaDashboardResponse | null;
  mode: 'ready' | 'stress' | 'empty' | 'loading' | 'error';
  liveTpsByTaskId?: Record<string, ModelTpsSnapshot>;
  openCustomEditor?: boolean;
  onOpenUsage?: () => void;
}

export function QuotasPlanADashboard({
  hosts,
  data,
  mode,
  liveTpsByTaskId = {},
  openCustomEditor = false,
  onOpenUsage,
}: QuotasProposalDashboardProps) {
  const [hostFilter, setHostFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'warn' | 'unconfigured'>('all');
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(10);
  const [chartsOpen, setChartsOpen] = useState(() => mode !== 'stress');
  const [hovered5h, setHovered5h] = useState<string | null>(null);
  const [hovered7d, setHovered7d] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>(() => {
    if (openCustomEditor && data?.items[3]) return { [data.items[3].key]: true };
    if (mode === 'ready' && data?.items[0]) return { [data.items[0].key]: true };
    return {};
  });
  const [editingCustomKey, setEditingCustomKey] = useState<string | null>(() =>
    openCustomEditor && data?.items[3] ? data.items[3].key : null,
  );
  const [custom5h, setCustom5h] = useState('90');
  const [customWk, setCustomWk] = useState('625');
  const [customErr, setCustomErr] = useState<string | null>(null);

  const liveTpsEntries = Object.values(liveTpsByTaskId).filter((s) => s.phase === 'streaming');
  const totalLiveTps =
    liveTpsEntries.length > 0
      ? Math.round(liveTpsEntries.reduce((a, b) => a + (b.currentTps ?? 0), 0) * 10) / 10
      : null;

  const filteredItems = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.items.filter((it) => {
      if (hostFilter && it.hostId !== hostFilter) return false;
      if (statusFilter === 'unconfigured' && it.planSource !== 'unconfigured') return false;
      if (statusFilter === 'warn') {
        const sig = computeTightestSignal(it);
        if (sig.tone === 'ok') return false;
      }
      if (q) {
        const hay = `${it.title} ${it.hostName ?? ''} ${it.harness} ${it.accountEmail ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, hostFilter, statusFilter, search]);

  const visibleItems = filteredItems.slice(0, visibleCount);
  const remaining = filteredItems.length - visibleItems.length;
  const warnCount = useMemo(
    () => (data ? data.items.filter((it) => computeTightestSignal(it).tone !== 'ok').length : 0),
    [data],
  );
  const unconfiguredCount = useMemo(
    () => (data ? data.items.filter((it) => it.planSource === 'unconfigured').length : 0),
    [data],
  );

  return (
    <div className="cc-qab-shell">
      <div className="cc-qab-topbar">
        <div className="cc-qab-topbar-left">
          <StudioSelect
            ariaLabel="按宿主机筛选订阅额度"
            className="cc-qab-host-select"
            value={hostFilter}
            onChange={setHostFilter}
            options={[
              { value: '', label: '全部宿主机' },
              ...hosts.map((h) => ({ value: h.id, label: h.name })),
            ]}
          />
          {data && data.items.length > 0 && (
            <div className="cc-qab-filter-pills" role="group" aria-label="按健康状态筛选">
              <button
                type="button"
                className={`cc-qab-pill-btn${statusFilter === 'all' ? ' is-active' : ''}`}
                aria-pressed={statusFilter === 'all'}
                onClick={() => setStatusFilter('all')}
              >
                全部 ({data.items.length})
              </button>
              <button
                type="button"
                className={`cc-qab-pill-btn${statusFilter === 'warn' ? ' is-active' : ''}`}
                aria-pressed={statusFilter === 'warn'}
                onClick={() => setStatusFilter('warn')}
              >
                预警 ({warnCount})
              </button>
              {unconfiguredCount > 0 && (
                <button
                  type="button"
                  className={`cc-qab-pill-btn${statusFilter === 'unconfigured' ? ' is-active' : ''}`}
                  aria-pressed={statusFilter === 'unconfigured'}
                  onClick={() => setStatusFilter('unconfigured')}
                >
                  待配 ({unconfiguredCount})
                </button>
              )}
            </div>
          )}
          {data && data.items.length >= 6 && (
            <input
              type="search"
              className="cc-qab-search-input"
              aria-label="搜索订阅、主机或邮箱"
              placeholder="搜索订阅、主机或邮箱…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
        </div>

        <div className="cc-qab-topbar-actions">
          <Button type="button" size="sm" variant="ghost" onClick={onOpenUsage}>
            <ActivityIcon size={13} /> Token 明细
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
            <SettingsIcon size={13} /> 备选链设置
          </Button>
          <Button type="button" size="sm" variant="primary" onClick={() => {}}>
            <RefreshIcon size={12} /> 同步实时额度
          </Button>
        </div>
      </div>

      {mode === 'error' && (
        <Banner
          tone="error"
          onDismiss={() => {}}
          action={
            <Button type="button" size="sm" onClick={() => {}}>
              重试
            </Button>
          }
        >
          后端订阅配额聚合服务暂不可用（HTTP 503），请稍后重试。
        </Banner>
      )}

      {mode === 'loading' ? (
        <StatePanel variant="loading" compact title="正在聚合多机分池 5h / 周订阅额度与 TPS 数据…" />
      ) : mode === 'error' || !data ? (
        <StatePanel
          variant="error"
          title="订阅额度看板加载失败"
          description="无法连接服务端拉取订阅额度数据，请稍后重试。"
          actionLabel="重新加载"
          onAction={() => {}}
        />
      ) : (
        <>
          <KpiRibbon
            data={data}
            liveStreamCount={liveTpsEntries.length}
            totalLiveTps={totalLiveTps}
            nowMs={QUOTA_FIXTURE_NOW_MS}
          />

          {data.hourly5hTimeline.length > 0 && (
            <div className="cc-qab-charts-disclosure">
              <div className="cc-qab-charts-summary-bar">
                <div className="cc-qab-charts-summary-copy">
                  <span className="cc-qab-charts-summary-title">消耗趋势曲线</span>
                  <span className="mono">
                    近 5h {fmtUsd(data.summary.window5hTotalEquivalentUsd)} (
                    {fmtCompactTokens(data.summary.window5hTotalTokens)}) · 近 7天{' '}
                    {fmtUsd(data.summary.weeklyTotalEquivalentUsd)} (
                    {fmtCompactTokens(data.summary.weeklyTotalTokens)})
                  </span>
                </div>
                <button
                  type="button"
                  className="cc-qab-act-btn"
                  aria-expanded={chartsOpen}
                  onClick={() => setChartsOpen((v) => !v)}
                >
                  {chartsOpen ? '收起趋势图' : '展开趋势图'}
                </button>
              </div>
              {chartsOpen && (
                <DualBurnCharts
                  hourly5h={data.hourly5hTimeline}
                  daily7d={data.daily7dTimeline}
                  hovered5h={hovered5h}
                  onHover5h={setHovered5h}
                  hovered7d={hovered7d}
                  onHover7d={setHovered7d}
                />
              )}
            </div>
          )}

          {filteredItems.length === 0 ? (
            <StatePanel
              variant="empty"
              title={data.items.length === 0 ? '暂未检测到已激活的订阅额度' : '当前筛选无匹配订阅'}
              description={
                data.items.length === 0
                  ? '仅展示具备真实订阅遥测或有效订阅账本记录的宿主机与渠道。'
                  : '调整宿主机或健康状态筛选条件以查看其余订阅。'
              }
              actionLabel={data.items.length === 0 ? '立即同步宿主机额度' : '重置筛选'}
              onAction={() => {
                setHostFilter('');
                setStatusFilter('all');
                setSearch('');
              }}
            />
          ) : (
            <div className="cc-qab-a-list">
              {visibleItems.map((item) => {
                const sig = computeTightestSignal(item);
                const pools = resolvePools(item);
                const primaryPool = pools[0]!;
                const isExpanded = Boolean(expandedKeys[item.key]);
                const noteSummary = summarizeProviderNote(item.providerNote);
                const isEditing = editingCustomKey === item.key;

                const rowMeterA = primaryPool.window5h.supported
                  ? { label: '5h', gauge: primaryPool.window5h }
                  : primaryPool.windowMonthly?.supported
                    ? { label: '30天月', gauge: primaryPool.windowMonthly }
                    : null;
                const rowMeterB = primaryPool.windowWeekly.supported
                  ? { label: '7天周', gauge: primaryPool.windowWeekly }
                  : null;

                return (
                  <article key={item.key} className="cc-qab-a-row">
                    <div className="cc-qab-a-row-top">
                      <div className="cc-qab-a-lead">
                        <span className={`cc-qab-sig is-${sig.tone}`} aria-hidden="true">
                          {sig.glyph}
                        </span>
                        <div className="cc-qab-a-copy">
                          <div className="cc-qab-a-title-line">
                            <span className="cc-qab-harness-tag">
                              {HARNESS_LABELS[item.harness] ?? item.harness}
                            </span>
                            <span className="cc-qab-a-title">{item.title}</span>
                            {sig.tone !== 'ok' && (
                              <span className={`cc-qab-status-word is-${sig.tone}`}>{sig.label}</span>
                            )}
                          </div>
                          <div className="cc-qab-a-meta mono">
                            <span>{item.hostName ? `主机 ${item.hostName}` : '跨主机共享渠道'}</span>
                            <span>· {PLAN_SOURCE_LABELS[item.planSource]}</span>
                            {pools.length > 1 && <span>· {pools.length} 独立池</span>}
                            {item.resetCreditsAvailable ? (
                              <span>· 重置卡 {item.resetCreditsAvailable} 张</span>
                            ) : null}
                            {item.valueTrack.roiMultiplier !== null && (
                              <span>· 回本 {item.valueTrack.roiMultiplier}×</span>
                            )}
                            {item.tpsAndLatency.avgDecodeTps !== null && (
                              <span>· {formatTpsNumber(item.tpsAndLatency.avgDecodeTps)} tok/s</span>
                            )}
                          </div>
                          {noteSummary && (
                            <div className="cc-qab-diag-row">
                              <span>{noteSummary.headline}</span>
                              {noteSummary.rawDiagnostic && (
                                <details className="cc-qab-diag-details" data-visual-diagnostic="1">
                                  <summary>诊断详情</summary>
                                  <pre className="cc-qab-diag-raw mono">
                                    {noteSummary.rawDiagnostic}
                                  </pre>
                                </details>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="cc-qab-a-controls">
                        <StudioSelect
                          ariaLabel={`选择 ${item.hostName ? `${item.title} (${item.hostName})` : item.title} 订阅档位`}
                          className="cc-qab-plan-select"
                          value={isEditing ? 'custom' : item.planId}
                          onChange={(val) => {
                            if (val === 'custom') {
                              setExpandedKeys((p) => ({ ...p, [item.key]: true }));
                              setEditingCustomKey(item.key);
                            }
                          }}
                          options={item.availablePlans.map((p) => ({ value: p.id, label: p.shortLabel }))}
                        />
                        {item.planId === 'custom' && !isEditing && (
                          <button
                            type="button"
                            className="cc-qab-act-btn"
                            onClick={() => {
                              setExpandedKeys((p) => ({ ...p, [item.key]: true }));
                              setEditingCustomKey(item.key);
                            }}
                          >
                            <SlidersIcon size={12} /> 调预算
                          </button>
                        )}
                        <button
                          type="button"
                          className="cc-qab-act-btn"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedKeys((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                          }
                        >
                          {isExpanded ? '收起明细' : '分池明细'}
                        </button>
                      </div>
                    </div>

                    {!isExpanded && (
                      <div className="cc-qab-a-meters">
                        {[rowMeterA, rowMeterB].filter(Boolean).map((m) => {
                          const g = m!.gauge;
                          const rem = g.remainingPercent;
                          const isA = g.status === 'exhausted' || rem === 0;
                          const isW = !isA && (g.status === 'warning' || (rem !== null && rem <= 20));
                          const cd = formatQuotaCountdown(g.resetAt, QUOTA_FIXTURE_NOW_MS);
                          return (
                            <div key={m!.label} className="cc-qab-a-mini-gauge">
                              <div className="cc-qab-a-mini-head mono">
                                <span>
                                  {m!.label} {isA ? '已耗尽' : rem !== null ? `余 ${rem}%` : '待统计'}
                                </span>
                                <span>{cd ? `${cd} 重置` : '未激活'}</span>
                              </div>
                              <div className="cc-qab-meter-track">
                                <div
                                  className={`cc-qab-meter-fill ${isA ? 'is-alert' : isW ? 'is-warn' : ''}`}
                                  style={{ width: `${isA ? 0 : Math.min(100, Math.max(rem ?? 0, 2))}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {isExpanded && (
                      <div className="cc-qab-a-expanded">
                        <SubscriptionDetailBody
                          item={item}
                          nowMs={QUOTA_FIXTURE_NOW_MS}
                          isEditingCustom={isEditing}
                          custom5h={custom5h}
                          customWk={customWk}
                          customErr={customErr}
                          onChange5h={setCustom5h}
                          onChangeWk={setCustomWk}
                          onCancelCustom={() => {
                            setEditingCustomKey(null);
                            setCustomErr(null);
                          }}
                          onSaveCustom={() => {
                            if (Number(custom5h) <= 0 && Number(customWk) <= 0) {
                              setCustomErr('请填写大于 0 的美元预算上限');
                              return;
                            }
                            setEditingCustomKey(null);
                            setCustomErr(null);
                          }}
                        />
                      </div>
                    )}
                  </article>
                );
              })}

              {remaining > 0 && (
                <div className="cc-qab-pager">
                  <button
                    type="button"
                    className="cc-qab-act-btn"
                    onClick={() => setVisibleCount((c) => c + 10)}
                  >
                    显示更多（剩余 {remaining} 项）
                  </button>
                </div>
              )}
            </div>
          )}

          <PlatformRulesDisclosure />
        </>
      )}
    </div>
  );
}

/* ============================================================================
 * PLAN B: Master-Detail Split Console (H16 Sticky Bounded Rail + Live Inspector)
 * ============================================================================ */
export function QuotasPlanBDashboard({
  hosts,
  data,
  mode,
  liveTpsByTaskId = {},
  openCustomEditor = false,
  onOpenUsage,
}: QuotasProposalDashboardProps) {
  const [hostFilter, setHostFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'warn' | 'unconfigured'>('all');
  const [search, setSearch] = useState('');
  const [railLimit, setRailLimit] = useState(12);
  const [mobilePane, setMobilePane] = useState<'list' | 'detail'>(() =>
    openCustomEditor ? 'detail' : 'detail',
  );
  const [inspectorTab, setInspectorTab] = useState<'pools' | 'trends'>('pools');
  const [hovered5h, setHovered5h] = useState<string | null>(null);
  const [hovered7d, setHovered7d] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>(() => {
    if (openCustomEditor && data?.items[3]) return data.items[3].key;
    return data?.items[0]?.key ?? '';
  });
  const [editingCustomKey, setEditingCustomKey] = useState<string | null>(() =>
    openCustomEditor && data?.items[3] ? data.items[3].key : null,
  );
  const [custom5h, setCustom5h] = useState('90');
  const [customWk, setCustomWk] = useState('625');
  const [customErr, setCustomErr] = useState<string | null>(null);

  const liveTpsEntries = Object.values(liveTpsByTaskId).filter((s) => s.phase === 'streaming');
  const totalLiveTps =
    liveTpsEntries.length > 0
      ? Math.round(liveTpsEntries.reduce((a, b) => a + (b.currentTps ?? 0), 0) * 10) / 10
      : null;

  const filteredItems = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.items.filter((it) => {
      if (hostFilter && it.hostId !== hostFilter) return false;
      if (statusFilter === 'unconfigured' && it.planSource !== 'unconfigured') return false;
      if (statusFilter === 'warn' && computeTightestSignal(it).tone === 'ok') return false;
      if (q) {
        const hay = `${it.title} ${it.hostName ?? ''} ${it.harness} ${it.accountEmail ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, hostFilter, statusFilter, search]);

  const selectedItem =
    filteredItems.find((it) => it.key === selectedKey) ?? filteredItems[0] ?? null;

  const visibleRailItems = useMemo(() => {
    const slice = filteredItems.slice(0, railLimit);
    if (selectedItem && !slice.some((it) => it.key === selectedItem.key)) {
      return [...slice, selectedItem];
    }
    return slice;
  }, [filteredItems, railLimit, selectedItem]);

  const remainingRail = Math.max(0, filteredItems.length - visibleRailItems.length);
  const warnCount = useMemo(
    () => (data ? data.items.filter((it) => computeTightestSignal(it).tone !== 'ok').length : 0),
    [data],
  );

  return (
    <div className="cc-qab-shell">
      <div className="cc-qab-topbar">
        <div className="cc-qab-topbar-left">
          <StudioSelect
            ariaLabel="按宿主机筛选订阅额度"
            className="cc-qab-host-select"
            value={hostFilter}
            onChange={setHostFilter}
            options={[
              { value: '', label: '全部宿主机' },
              ...hosts.map((h) => ({ value: h.id, label: h.name })),
            ]}
          />
          {data && data.items.length > 0 && (
            <div className="cc-qab-filter-pills" role="group" aria-label="按健康状态筛选">
              <button
                type="button"
                className={`cc-qab-pill-btn${statusFilter === 'all' ? ' is-active' : ''}`}
                aria-pressed={statusFilter === 'all'}
                onClick={() => setStatusFilter('all')}
              >
                全部 ({data.items.length})
              </button>
              <button
                type="button"
                className={`cc-qab-pill-btn${statusFilter === 'warn' ? ' is-active' : ''}`}
                aria-pressed={statusFilter === 'warn'}
                onClick={() => setStatusFilter('warn')}
              >
                预警 ({warnCount})
              </button>
            </div>
          )}
        </div>

        <div className="cc-qab-topbar-actions">
          <Button type="button" size="sm" variant="ghost" onClick={onOpenUsage}>
            <ActivityIcon size={13} /> Token 明细
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => {}}>
            <SettingsIcon size={13} /> 备选链设置
          </Button>
          <Button type="button" size="sm" variant="primary" onClick={() => {}}>
            <RefreshIcon size={12} /> 同步实时额度
          </Button>
        </div>
      </div>

      {mode === 'error' && (
        <Banner
          tone="error"
          onDismiss={() => {}}
          action={
            <Button type="button" size="sm" onClick={() => {}}>
              重试
            </Button>
          }
        >
          后端订阅配额聚合服务暂不可用（HTTP 503），请稍后重试。
        </Banner>
      )}

      {mode === 'loading' ? (
        <StatePanel variant="loading" compact title="正在聚合多机分池 5h / 周订阅额度与 TPS 数据…" />
      ) : mode === 'error' || !data ? (
        <StatePanel
          variant="error"
          title="订阅额度看板加载失败"
          description="无法连接服务端拉取订阅额度数据，请稍后重试。"
          actionLabel="重新加载"
          onAction={() => {}}
        />
      ) : filteredItems.length === 0 ? (
        <>
          <KpiRibbon
            data={data}
            liveStreamCount={liveTpsEntries.length}
            totalLiveTps={totalLiveTps}
            nowMs={QUOTA_FIXTURE_NOW_MS}
          />
          <StatePanel
            variant="empty"
            title={data.items.length === 0 ? '暂未检测到已激活的订阅额度' : '当前筛选无匹配订阅'}
            description="仅展示具备真实订阅遥测或有效订阅账本记录的宿主机与渠道。"
            actionLabel={data.items.length === 0 ? '立即同步宿主机额度' : '重置筛选'}
            onAction={() => {
              setHostFilter('');
              setStatusFilter('all');
              setSearch('');
            }}
          />
        </>
      ) : (
        <>
          <KpiRibbon
            data={data}
            liveStreamCount={liveTpsEntries.length}
            totalLiveTps={totalLiveTps}
            nowMs={QUOTA_FIXTURE_NOW_MS}
          />

          <div className="cc-qab-b-mobile-switch" role="group" aria-label="移动视图切换">
            <button
              type="button"
              className={`cc-qab-sec-tab${mobilePane === 'list' ? ' is-active' : ''}`}
              aria-pressed={mobilePane === 'list'}
              onClick={() => setMobilePane('list')}
            >
              订阅目录 ({filteredItems.length})
            </button>
            <button
              type="button"
              className={`cc-qab-sec-tab${mobilePane === 'detail' ? ' is-active' : ''}`}
              aria-pressed={mobilePane === 'detail'}
              onClick={() => setMobilePane('detail')}
            >
              当前详情
            </button>
          </div>

          <div className="cc-qab-b-split" data-mobile-pane={mobilePane}>
            {/* Left Bounded Sticky Rail (H16 + H17) */}
            <aside className="cc-qab-b-rail" aria-label="订阅账号目录">
              <div className="cc-qab-b-rail-head">
                <input
                  type="search"
                  className="cc-qab-b-rail-search"
                  aria-label="筛选订阅账号"
                  placeholder={`筛选 ${filteredItems.length} 项订阅…`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <div className="cc-qab-b-rail-list">
                {visibleRailItems.map((it) => {
                  const sig = computeTightestSignal(it);
                  const isSel = selectedItem?.key === it.key;
                  const pctNum = sig.pct ?? 100;
                  return (
                    <button
                      key={it.key}
                      type="button"
                      className={`cc-qab-b-rail-item${isSel ? ' is-selected' : ''}`}
                      aria-current={isSel ? 'true' : undefined}
                      onClick={() => {
                        setSelectedKey(it.key);
                        setMobilePane('detail');
                      }}
                    >
                      <div className="cc-qab-b-rail-row1">
                        <span className={`cc-qab-sig is-${sig.tone}`} aria-hidden="true">
                          {sig.glyph}
                        </span>
                        <span className="cc-qab-b-rail-name">{it.title}</span>
                        <span className={`cc-qab-b-rail-pct is-${sig.tone} mono`}>
                          {sig.pct !== null ? `${sig.pct}%` : '—'}
                        </span>
                      </div>
                      <div className="cc-qab-b-rail-row2 mono">
                        <span className="cc-qab-b-rail-host">
                          {it.hostName ?? '跨主机共享'}
                        </span>
                        <span className="cc-qab-b-rail-harness">
                          {HARNESS_LABELS[it.harness] ?? it.harness}
                        </span>
                      </div>
                      <div className="cc-qab-b-rail-bar">
                        <div
                          className={`cc-qab-b-rail-bar-fill ${sig.tone === 'alert' ? 'is-alert' : sig.tone === 'warn' ? 'is-warn' : ''}`}
                          style={{ width: `${Math.min(100, Math.max(pctNum, pctNum > 0 ? 4 : 0))}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
              {remainingRail > 0 && (
                <button
                  type="button"
                  className="cc-qab-act-btn"
                  onClick={() => setRailLimit((n) => n + 12)}
                >
                  显示更多（+{remainingRail}）
                </button>
              )}
            </aside>

            {/* Right Focused Live Pool & Trends Inspector */}
            {selectedItem && (() => {
              const noteSummary = summarizeProviderNote(selectedItem.providerNote);
              const isEditing = editingCustomKey === selectedItem.key;
              return (
                <section className="cc-qab-b-inspector" aria-label="当前订阅检视器">
                  <div className="cc-qab-b-inspector-head">
                    <div className="cc-qab-b-inspector-id">
                      <div className="cc-qab-a-title-line">
                        <span className="cc-qab-harness-tag">
                          {HARNESS_LABELS[selectedItem.harness] ?? selectedItem.harness}
                        </span>
                        <h2 className="cc-qab-b-inspector-title">{selectedItem.title}</h2>
                      </div>
                      <div className="cc-qab-a-meta mono">
                        <span>
                          {selectedItem.hostName ? `主机 ${selectedItem.hostName}` : '跨主机共享渠道'}
                        </span>
                        {selectedItem.accountEmail && <span>· {selectedItem.accountEmail}</span>}
                        <span>· {PLAN_SOURCE_LABELS[selectedItem.planSource]}</span>
                        {selectedItem.resetCreditsAvailable ? (
                          <span>· 重置卡 {selectedItem.resetCreditsAvailable} 张</span>
                        ) : null}
                        {selectedItem.valueTrack.roiMultiplier !== null && (
                          <span>· 月费回本 {selectedItem.valueTrack.roiMultiplier}×</span>
                        )}
                      </div>
                      {noteSummary && (
                        <div className="cc-qab-diag-row">
                          <span>{noteSummary.headline}</span>
                          {noteSummary.rawDiagnostic && (
                            <details className="cc-qab-diag-details" data-visual-diagnostic="1">
                              <summary>诊断详情</summary>
                              <pre className="cc-qab-diag-raw mono">
                                {noteSummary.rawDiagnostic}
                              </pre>
                            </details>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="cc-qab-a-controls">
                      <StudioSelect
                        ariaLabel={`选择 ${selectedItem.hostName ? `${selectedItem.title} (${selectedItem.hostName})` : selectedItem.title} 订阅档位`}
                        className="cc-qab-plan-select"
                        value={isEditing ? 'custom' : selectedItem.planId}
                        onChange={(val) => {
                          if (val === 'custom') setEditingCustomKey(selectedItem.key);
                        }}
                        options={selectedItem.availablePlans.map((p) => ({
                          value: p.id,
                          label: p.shortLabel,
                        }))}
                      />
                      {selectedItem.planId === 'custom' && !isEditing && (
                        <button
                          type="button"
                          className="cc-qab-act-btn"
                          onClick={() => setEditingCustomKey(selectedItem.key)}
                        >
                          <SlidersIcon size={12} /> 调预算
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="cc-qab-b-subview-bar">
                    <div className="cc-qab-sec-tabs" role="group" aria-label="检视区视图切换">
                      <button
                        type="button"
                        className={`cc-qab-sec-tab${inspectorTab === 'pools' ? ' is-active' : ''}`}
                        aria-pressed={inspectorTab === 'pools'}
                        onClick={() => setInspectorTab('pools')}
                      >
                        分池配额与产出
                      </button>
                      <button
                        type="button"
                        className={`cc-qab-sec-tab${inspectorTab === 'trends' ? ' is-active' : ''}`}
                        aria-pressed={inspectorTab === 'trends'}
                        onClick={() => setInspectorTab('trends')}
                      >
                        5h / 7 天消耗趋势
                      </button>
                    </div>
                  </div>

                  {inspectorTab === 'pools' ? (
                    <SubscriptionDetailBody
                      item={selectedItem}
                      nowMs={QUOTA_FIXTURE_NOW_MS}
                      isEditingCustom={isEditing}
                      custom5h={custom5h}
                      customWk={customWk}
                      customErr={customErr}
                      onChange5h={setCustom5h}
                      onChangeWk={setCustomWk}
                      onCancelCustom={() => {
                        setEditingCustomKey(null);
                        setCustomErr(null);
                      }}
                      onSaveCustom={() => {
                        if (Number(custom5h) <= 0 && Number(customWk) <= 0) {
                          setCustomErr('请填写大于 0 的美元预算上限');
                          return;
                        }
                        setEditingCustomKey(null);
                        setCustomErr(null);
                      }}
                    />
                  ) : (
                    <DualBurnCharts
                      hourly5h={data.hourly5hTimeline}
                      daily7d={data.daily7dTimeline}
                      hovered5h={hovered5h}
                      onHover5h={setHovered5h}
                      hovered7d={hovered7d}
                      onHover7d={setHovered7d}
                    />
                  )}
                </section>
              );
            })()}
          </div>

          <PlatformRulesDisclosure />
        </>
      )}
    </div>
  );
}

/* ============================================================================
 * Upgraded Codex Subscription & Reset Credits Popover Proposal (S-2.4.1)
 * ============================================================================ */
export function CodexQuotaPopoverProposal({
  item,
  hostName,
}: {
  item: QuotaStateItem;
  hostName: string;
}) {
  const disp = resolveQuotaDisplay(item, QUOTA_FIXTURE_NOW_MS);
  const meta = disp.codexMeta;
  const [copied, setCopied] = useState(false);

  if (!meta) return null;
  const isCustom = Boolean(meta.customProvider || meta.providerMode === 'custom');

  return (
    <div
      className="cc-qab-popover"
      role="dialog"
      aria-label="Codex 订阅与额度详情"
    >
      <div className="cc-qab-pop-head">
        <div className="cc-qab-pop-head-copy">
          <span className="cc-qab-pop-title">
            <InfoIcon size={14} /> Codex 订阅详情
          </span>
          <span className="cc-qab-pop-host mono">{hostName}</span>
        </div>
        <button
          type="button"
          className="cc-qab-close-btn"
          aria-label="关闭详情"
          title="关闭 (Esc)"
          onClick={() => {}}
        >
          <CloseIcon size={14} />
        </button>
      </div>

      <div className="cc-qab-pop-body">
        {meta.rpcMismatch && (
          <div className="cc-qab-pop-warn" role="status">
            <strong>已拦截不一致的 Free 账户上报</strong>
            <span>
              宿主机官方接口返回了 {meta.rpcMismatch.ignoredPlanLabel}，与当前活跃的{' '}
              {meta.planLabel} 会话冲突，系统已自动保留真实付费配额。
            </span>
          </div>
        )}

        {meta.customProvider && (
          <section className="cc-qab-pop-sec">
            <div className="cc-qab-pop-sec-head">
              <span className="cc-qab-pop-sec-title">自定义通道</span>
              <span className="cc-qab-pop-id-code mono">{meta.customProvider.id}</span>
            </div>
            {meta.customProvider.baseUrlHost && (
              <div className="cc-qab-pop-kv">
                <span className="cc-qab-pop-k">网关域名</span>
                <span className="cc-qab-pop-v mono">{meta.customProvider.baseUrlHost}</span>
              </div>
            )}
            {meta.customProvider.wireApi && (
              <div className="cc-qab-pop-kv">
                <span className="cc-qab-pop-k">接口协议</span>
                <span className="cc-qab-pop-v mono">{meta.customProvider.wireApi}</span>
              </div>
            )}
          </section>
        )}

        <section className="cc-qab-pop-sec">
          <div className="cc-qab-pop-sec-title">订阅账户</div>
          {!isCustom && (
            <div className="cc-qab-pop-kv">
              <span className="cc-qab-pop-k">账户邮箱</span>
              <span className="cc-qab-pop-v">
                {meta.accountEmail ? (
                  <span className="cc-qab-pop-email-row">
                    <span className="cc-qab-pop-email-text mono">{meta.accountEmail}</span>
                    <button
                      type="button"
                      className="cc-qab-pop-copy"
                      aria-label="复制订阅账户邮箱"
                      title={copied ? '已复制' : '复制邮箱'}
                      onClick={() => setCopied(true)}
                    >
                      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    </button>
                  </span>
                ) : (
                  '暂未采集'
                )}
              </span>
            </div>
          )}
          <div className="cc-qab-pop-kv">
            <span className="cc-qab-pop-k">订阅方案</span>
            <span className="cc-qab-pop-v">
              {meta.planLabel}
              {meta.planType ? <span className="mono"> ({meta.planType})</span> : null}
            </span>
          </div>
          {meta.workspaceName && (
            <div className="cc-qab-pop-kv">
              <span className="cc-qab-pop-k">工作区</span>
              <span className="cc-qab-pop-v">{meta.workspaceName}</span>
            </div>
          )}
          {meta.subscriptionActiveUntil && (
            <div className="cc-qab-pop-kv">
              <span className="cc-qab-pop-k">订阅有效期</span>
              <span className="cc-qab-pop-v mono cc-qab-status-word is-warn">
                至 2027-01-03{meta.subscriptionCountdownText ? `（余 ${meta.subscriptionCountdownText}）` : ''}
              </span>
            </div>
          )}
          {isCustom && meta.localChatgptAuth?.email && (
            <div className="cc-qab-pop-kv">
              <span className="cc-qab-pop-k">本机 ChatGPT 登录</span>
              <span className="cc-qab-pop-v mono">
                {meta.localChatgptAuth.email}（未用于当前通道）
              </span>
            </div>
          )}
        </section>

        <section className="cc-qab-pop-sec">
          <div className="cc-qab-pop-sec-head">
            <span className="cc-qab-pop-sec-title">重置卡（Reset Credits）</span>
            <span
              className={`cc-qab-status-word ${
                meta.resetCredits && meta.resetCredits.availableCount > 0 ? 'is-ok' : 'is-soft'
              }`}
            >
              {isCustom
                ? '自定义通道不适用'
                : meta.resetCredits !== null
                  ? `可用 ${meta.resetCredits.availableCount} 张`
                  : '未采集'}
            </span>
          </div>
          {!isCustom &&
            meta.resetCredits &&
            meta.resetCredits.credits.map((c) => (
              <div key={c.id} className="cc-qab-pop-reset-card">
                <div className="cc-qab-pop-reset-top">
                  <strong>{c.title}</strong>
                  <span
                    className={`cc-qab-status-word ${
                      c.status === 'available'
                        ? 'is-ok'
                        : c.status === 'redeeming'
                          ? 'is-warn'
                          : 'is-soft'
                    }`}
                  >
                    {c.statusLabel}
                  </span>
                </div>
                {c.description && <span className="cc-qab-page-sub">{c.description}</span>}
              </div>
            ))}
        </section>

        {(meta.credits || meta.individualLimit || meta.extraBuckets.length > 0) && (
          <section className="cc-qab-pop-sec">
            <div className="cc-qab-pop-sec-title">积分与限额明细</div>
            {meta.credits && (
              <div className="cc-qab-pop-kv">
                <span className="cc-qab-pop-k">额外积分</span>
                <span className="cc-qab-pop-v mono">余额 {meta.credits.balance ?? '—'}</span>
              </div>
            )}
            {meta.individualLimit && (
              <div className="cc-qab-pop-kv">
                <span className="cc-qab-pop-k">个人消费限额</span>
                <span className="cc-qab-pop-v mono">
                  已用 {meta.individualLimit.used} / {meta.individualLimit.limit}（余{' '}
                  {meta.individualLimit.remainingPercent}%）
                </span>
              </div>
            )}
            {meta.extraBuckets.map((b) => (
              <div key={b.limitId} className="cc-qab-pop-kv">
                <span className="cc-qab-pop-k">{b.label}</span>
                <span className="cc-qab-pop-v mono">
                  {b.primaryWindowLabel} 余 {b.primaryRemainingPct ?? '—'}%
                </span>
              </div>
            ))}
          </section>
        )}
      </div>

      <div className="cc-qab-pop-foot">
        <span className="mono">账户同步于 10:30</span>
        <button type="button" className="cc-qab-act-btn" onClick={() => {}}>
          <RefreshIcon size={12} /> 刷新
        </button>
      </div>
    </div>
  );
}
