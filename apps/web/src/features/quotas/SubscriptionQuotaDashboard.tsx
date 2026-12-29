import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  quotasApi,
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type QuotaStateItem,
  type SubscriptionModelTpsItem,
  type SubscriptionQuotaCardItem,
  type SubscriptionQuotaDashboardResponse,
  type SubscriptionQuotaPoolItem,
  type SubscriptionTimelineBucket,
  type SubscriptionWindowGauge,
} from '../../lib/api';
import { formatTpsNumber, type ModelTpsSnapshot } from '../../lib/modelTps';
import { formatQuotaCountdown } from '../../lib/quotaDisplay';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import { hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import {
  ActivityIcon,
  ClockIcon,
  RefreshIcon,
  SettingsIcon,
  SlidersIcon,
  ZapIcon,
} from '../../components/ui/icons';
import {
  Badge,
  Banner,
  Button,
  Card,
  HarnessBadge,
  StatePanel,
  StudioSelect,
} from '../../components/ui/primitives';

export interface SubscriptionQuotaDashboardProps {
  hosts?: HostItem[];
  quotas?: QuotaStateItem[];
  modelChannels?: ModelChannelItem[];
  sessionTpsByTaskId?: Record<string, ModelTpsSnapshot>;
  selectedHostId?: string | null;
  embedded?: boolean;
  onOpenUsageAnalytics?: () => void;
  onOpenQuotaSettings?: () => void;
  onToast?: (msg: string) => void;
}

const HARNESS_COLORS: Record<string, string> = {
  claude: 'var(--purple)',
  codex: 'var(--blue)',
  antigravity: 'var(--amber)',
  droid: 'var(--green)',
  dsh: 'var(--harness-ds-fg)',
};

function calcRemainingPctSafe(usedPct: number): number {
  if (!Number.isFinite(usedPct)) return 100;
  if (usedPct <= 0) return 100;
  if (usedPct >= 100) return 0;
  const roundedUsed = Math.min(99, Math.max(1, Math.round(usedPct)));
  return 100 - roundedUsed;
}

const STANDALONE_HIGHER_OVERLAY_SELECTOR =
  '[aria-modal="true"], .v3-modal-backdrop, .v3-shortcuts-backdrop, .v3-jump-backdrop, .v3-approval-sheet-backdrop, .v3-confirm-modal-backdrop, .v3-takeover-backdrop';

function isCustomEditorTopmost(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  const ownLayer = el.closest('.v3-settings-backdrop, .v3-modal-backdrop, [aria-modal="true"]');
  if (ownLayer) {
    if (!isTopmostModalContainer(el)) return false;
    const foreignModals = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).filter(
      (node) => {
        if (node === ownLayer || node.contains(el) || el.contains(node)) return false;
        const st = window.getComputedStyle(node);
        return st.display !== 'none' && st.visibility !== 'hidden';
      },
    );
    if (foreignModals.length > 0) {
      const ownZ = Number.parseInt(window.getComputedStyle(ownLayer).zIndex, 10) || 0;
      const hasHigher = foreignModals.some((m) => {
        const z = Number.parseInt(window.getComputedStyle(m).zIndex, 10) || 0;
        if (z > ownZ) return true;
        if (z === ownZ) {
          return Boolean(ownLayer.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        return false;
      });
      if (hasHigher) return false;
    }
    return true;
  }
  const openOverlays = Array.from(
    document.querySelectorAll<HTMLElement>(STANDALONE_HIGHER_OVERLAY_SELECTOR),
  ).filter((node) => {
    if (node.contains(el) || el.contains(node)) return false;
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
  return openOverlays.length === 0;
}

const SOURCE_LABELS: Record<SubscriptionWindowGauge['source'], string> = {
  official_telemetry: '官方实时遥测',
  calibrated_hybrid: '官方实时遥测',
  local_transcript: '本地日志估算 (无官方遥测)',
  ledger_estimate: '自定义预算 / 账本估算',
  unsupported: '无此窗口限制',
};

const PLAN_SOURCE_LABELS: Record<SubscriptionQuotaCardItem['planSource'], string> = {
  telemetry_detected: '遥测自动识别',
  auto_inferred: '账本估算档位',
  user_configured: '已指定套餐',
  unconfigured: '待选本机套餐',
};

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

function fmtMinutes(mins: number | null | undefined): string {
  if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 0) return '—';
  if (mins >= 600) return `${Math.round(mins / 60)}h+`;
  if (mins >= 90) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${mins}m`;
}

function resolvePacingBadge(
  gauge: SubscriptionWindowGauge,
  nowMs: number,
): { label: string; tone: 'green' | 'amber' | 'red' | 'default' } | null {
  if (!gauge.supported) return null;
  if (gauge.status === 'exhausted') return { label: '已触顶', tone: 'red' };
  if (gauge.willLastUntilReset === false && gauge.projectedExhaustionAt) {
    const cd = formatQuotaCountdown(gauge.projectedExhaustionAt, nowMs);
    if (cd && cd !== '即将重置') {
      return { label: `预计 ${cd} 后耗尽`, tone: 'red' };
    }
  }
  if (gauge.paceStage && gauge.paceDeltaPercent !== null) {
    const absDelta = Math.round(Math.abs(gauge.paceDeltaPercent) * 10) / 10;
    if (gauge.paceStage === 'critical_deficit') {
      return { label: `透支 ${absDelta}%`, tone: 'red' };
    }
    if (gauge.paceStage === 'deficit') {
      return { label: `超前 ${absDelta}%`, tone: 'amber' };
    }
    if (gauge.paceStage === 'reserve') {
      return { label: `储备 +${absDelta}%`, tone: 'green' };
    }
    return { label: '配速均衡', tone: 'green' };
  }
  if (gauge.pacingRatio !== null) {
    if (gauge.pacingRatio >= 1.5) return { label: `消耗偏快 ${gauge.pacingRatio}×`, tone: 'amber' };
    if (gauge.pacingRatio >= 1.25) return { label: `略快 ${gauge.pacingRatio}×`, tone: 'amber' };
    return { label: '配速均衡', tone: 'green' };
  }
  return null;
}

export function SubscriptionQuotaDashboard({
  hosts = [],
  quotas = [],
  sessionTpsByTaskId = {},
  selectedHostId = null,
  embedded = false,
  onOpenUsageAnalytics,
  onOpenQuotaSettings,
  onToast,
}: SubscriptionQuotaDashboardProps) {
  const [hostFilter, setHostFilter] = useState<string>('');
  const [data, setData] = useState<SubscriptionQuotaDashboardResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [syncingQuotas, setSyncingQuotas] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [savingScopeKey, setSavingScopeKey] = useState<string | null>(null);
  const [customEditingKey, setCustomEditingKey] = useState<string | null>(null);
  const [custom5hUsdInput, setCustom5hUsdInput] = useState('');
  const [customWeeklyUsdInput, setCustomWeeklyUsdInput] = useState('');
  const [customInlineError, setCustomInlineError] = useState<string | null>(null);
  const [hovered5hBucket, setHovered5hBucket] = useState<string | null>(null);
  const [hovered7dBucket, setHovered7dBucket] = useState<string | null>(null);

  const customEditorRef = useRef<HTMLDivElement | null>(null);
  const savingScopeRef = useRef<string | null>(null);
  const prevHostFilterRef = useRef(hostFilter);
  const pollTimerRef = useRef<number | null>(null);
  const fetchSeqRef = useRef(0);

  const closeCustomEditorAndRestoreFocus = useCallback(() => {
    const planTrigger = customEditorRef.current
      ?.closest('.cc-sub-card')
      ?.querySelector<HTMLButtonElement>('.cc-sub-plan-picker .cc-sub-plan-select');
    setCustomEditingKey(null);
    setCustomInlineError(null);
    if (planTrigger && planTrigger.isConnected && !planTrigger.disabled) {
      planTrigger.focus();
    }
  }, []);

  useEffect(() => {
    if (!customEditingKey) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (
        document.querySelector(
          '.cc-studio-select-menu, .cc-disabled-touch-tip, .v4-quota-info-popover',
        )
      ) {
        return;
      }
      if (!isCustomEditorTopmost(customEditorRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (savingScopeKey !== null || savingScopeRef.current !== null) return;
      closeCustomEditorAndRestoreFocus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [customEditingKey, savingScopeKey, closeCustomEditorAndRestoreFocus]);

  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const quotaRefreshSig = useMemo(
    () =>
      quotas
        .map((q) => `${q.id}:${q.usedPercent ?? ''}:${q.status}:${q.updatedAt}`)
        .sort()
        .join('|'),
    [quotas],
  );

  // Live streaming TPS aggregated from active WebSocket sessions (`useLiveModelTps`)
  const liveTpsSummary = useMemo(() => {
    const byHarness = new Map<
      string,
      { tps: number; model: string; outputTokens: number; count: number }
    >();
    let totalLiveTps = 0;
    let activeStreamCount = 0;
    for (const snap of Object.values(sessionTpsByTaskId)) {
      if (snap.phase !== 'streaming' || typeof snap.currentTps !== 'number' || snap.currentTps <= 0) {
        continue;
      }
      activeStreamCount += 1;
      totalLiveTps += snap.currentTps;
      const prev = byHarness.get(snap.harness);
      if (!prev || snap.currentTps > prev.tps) {
        byHarness.set(snap.harness, {
          tps: snap.currentTps,
          model: snap.model || snap.harness,
          outputTokens: snap.outputTokens,
          count: (prev?.count ?? 0) + 1,
        });
      } else {
        prev.count += 1;
      }
    }
    return {
      activeStreamCount,
      totalLiveTps: activeStreamCount > 0 ? Math.round(totalLiveTps * 10) / 10 : null,
      byHarness,
    };
  }, [sessionTpsByTaskId]);

  const fetchDashboard = useCallback(
    async (mode: 'initial' | 'manual' | 'filter' | 'silent' = 'silent') => {
      const reqSeq = ++fetchSeqRef.current;
      if (mode === 'manual') setRefreshing(true);
      if (mode === 'filter') setFiltering(true);
      setError(null);
      try {
        const res = await usageApi.subscriptions({
          ...(hostFilter ? { hostId: hostFilter } : {}),
          tzOffsetMinutes: new Date().getTimezoneOffset(),
        });
        if (reqSeq !== fetchSeqRef.current) return;
        setData(res);
      } catch (err) {
        if (reqSeq !== fetchSeqRef.current) return;
        setError(formatUiError(err, '加载订阅额度看板失败'));
      } finally {
        if (reqSeq === fetchSeqRef.current) {
          setInitialLoading(false);
          setRefreshing(false);
          setFiltering(false);
        }
      }
    },
    [hostFilter],
  );

  useEffect(() => {
    if (prevHostFilterRef.current !== hostFilter) {
      prevHostFilterRef.current = hostFilter;
      void fetchDashboard('filter');
      return;
    }
    void fetchDashboard('initial');
  }, [fetchDashboard, hostFilter]);

  // React to live WS `quota.report` updates
  const prevSigRef = useRef<string>(quotaRefreshSig);
  useEffect(() => {
    if (quotaRefreshSig !== prevSigRef.current) {
      prevSigRef.current = quotaRefreshSig;
      void fetchDashboard('silent');
    }
  }, [quotaRefreshSig, fetchDashboard]);

  // 30s clock tick so reset & exhaustion countdowns stay fresh
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      window.clearInterval(id);
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    };
  }, []);

  async function handleSyncLiveQuotas() {
    setSyncingQuotas(true);
    setError(null);
    setNotice(null);
    try {
      const res = await quotasApi.refresh();
      await fetchDashboard('manual');
      if (res.polledHosts > 0) {
        const msg = `已向 ${res.polledHosts} 台在线宿主机触发实时额度采集，正在同步各模型池最新 5h / 周额度…`;
        setNotice(msg);
        onToast?.(msg);
        if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = window.setTimeout(() => {
          void fetchDashboard('silent');
        }, 3500);
      } else {
        setNotice('已刷新云端订阅额度与历史 TPS 统计（当前无在线宿主机执行主动探活）');
      }
    } catch (err) {
      setError(formatUiError(err, '同步实时额度失败'));
    } finally {
      setSyncingQuotas(false);
    }
  }

  async function handleSelectPlan(item: SubscriptionQuotaCardItem, nextPlanId: string) {
    if (savingScopeKey !== null || savingScopeRef.current !== null) return;
    if (nextPlanId === 'custom') {
      setCustomInlineError(null);
      setCustomEditingKey(item.key);
      setCustom5hUsdInput(
        item.custom5hCostUsd !== null
          ? String(item.custom5hCostUsd)
          : item.window5h.budgetUsd !== null
            ? String(Math.round(item.window5h.budgetUsd))
            : item.valueTrack?.plan5hCapacityUsd !== null &&
                item.valueTrack?.plan5hCapacityUsd !== undefined
              ? String(Math.round(item.valueTrack.plan5hCapacityUsd))
              : '50',
      );
      setCustomWeeklyUsdInput(
        item.customWeeklyCostUsd !== null
          ? String(item.customWeeklyCostUsd)
          : item.windowWeekly.budgetUsd !== null
            ? String(Math.round(item.windowWeekly.budgetUsd))
            : item.valueTrack?.planWeeklyCapacityUsd !== null &&
                item.valueTrack?.planWeeklyCapacityUsd !== undefined
              ? String(Math.round(item.valueTrack.planWeeklyCapacityUsd))
              : '300',
      );
      return;
    }

    setCustomEditingKey((cur) => (cur === item.key ? null : cur));
    setCustomInlineError(null);
    savingScopeRef.current = item.scopeKey;
    setSavingScopeKey(item.scopeKey);
    setError(null);
    try {
      await usageApi.upsertSubscriptionPlan({
        scopeKey: item.scopeKey,
        hostId: item.hostId,
        harness: item.harness,
        channelId: item.channelId,
        planId: nextPlanId,
        custom5hCostUsd: null,
        customWeeklyCostUsd: null,
      });
      await fetchDashboard('silent');
      const chosen = item.availablePlans.find((p) => p.id === nextPlanId);
      const targetLabel = item.hostName ? `${item.title} (${item.hostName})` : item.title;
      const msg = `已将「${targetLabel}」切换为 ${chosen?.shortLabel ?? nextPlanId} 并重算额度`;
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      setError(formatUiError(err, '保存订阅档位失败'));
    } finally {
      savingScopeRef.current = null;
      setSavingScopeKey(null);
    }
  }

  async function handleSaveCustomBudget(item: SubscriptionQuotaCardItem) {
    if (savingScopeKey !== null || savingScopeRef.current !== null) return;
    const v5h = custom5hUsdInput.trim() === '' ? null : Number(custom5hUsdInput);
    const vWk = customWeeklyUsdInput.trim() === '' ? null : Number(customWeeklyUsdInput);
    if (
      (v5h !== null && (!Number.isFinite(v5h) || v5h <= 0)) ||
      (vWk !== null && (!Number.isFinite(vWk) || vWk <= 0)) ||
      (v5h === null && vWk === null)
    ) {
      setCustomInlineError('请至少填写大于 0 的 5h 或 7天周 USD 等价预算上限');
      return;
    }
    savingScopeRef.current = item.scopeKey;
    setSavingScopeKey(item.scopeKey);
    setCustomInlineError(null);
    setError(null);
    try {
      await usageApi.upsertSubscriptionPlan({
        scopeKey: item.scopeKey,
        hostId: item.hostId,
        harness: item.harness,
        channelId: item.channelId,
        planId: 'custom',
        custom5hCostUsd: v5h && v5h > 0 ? v5h : null,
        customWeeklyCostUsd: vWk && vWk > 0 ? vWk : null,
      });
      setCustomEditingKey(null);
      setCustomInlineError(null);
      await fetchDashboard('silent');
      const targetLabel = item.hostName ? `${item.title} (${item.hostName})` : item.title;
      const msg = `已保存「${targetLabel}」自定义 5h / 周额度预算`;
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      setCustomInlineError(formatUiError(err, '保存自定义预算失败'));
    } finally {
      savingScopeRef.current = null;
      setSavingScopeKey(null);
    }
  }

  const max5hTokens = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.hourly5hTimeline.map((b) => b.totalTokens));
  }, [data]);

  const max7dTokens = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.daily7dTimeline.map((b) => b.totalTokens));
  }, [data]);

  const active5hPoint = useMemo<SubscriptionTimelineBucket | null>(() => {
    if (!data || data.hourly5hTimeline.length === 0) return null;
    if (hovered5hBucket) {
      return data.hourly5hTimeline.find((b) => b.bucket === hovered5hBucket) ?? null;
    }
    for (let i = data.hourly5hTimeline.length - 1; i >= 0; i--) {
      if (data.hourly5hTimeline[i]!.totalTokens > 0) return data.hourly5hTimeline[i]!;
    }
    return data.hourly5hTimeline[data.hourly5hTimeline.length - 1] ?? null;
  }, [data, hovered5hBucket]);

  const active7dPoint = useMemo<SubscriptionTimelineBucket | null>(() => {
    if (!data || data.daily7dTimeline.length === 0) return null;
    if (hovered7dBucket) {
      return data.daily7dTimeline.find((b) => b.bucket === hovered7dBucket) ?? null;
    }
    return data.daily7dTimeline[data.daily7dTimeline.length - 1] ?? null;
  }, [data, hovered7dBucket]);

  const renderModelChips = (models: SubscriptionModelTpsItem[]) => {
    if (models.length === 0) return null;
    return (
      <div className="cc-sub-model-chips">
        {models.slice(0, 6).map((m) => (
          <div key={m.model} className="cc-sub-model-chip mono">
            <span className="cc-sub-model-id">{m.model}</span>
            {m.avgDecodeTps !== null && <span>{formatTpsNumber(m.avgDecodeTps)} t/s</span>}
            {m.outputTokens7d > 0 && <span>出 {fmtCompactTokens(m.outputTokens7d)}</span>}
            {m.equivalentCostUsd7d > 0 && <span>{fmtUsd(m.equivalentCostUsd7d)}</span>}
          </div>
        ))}
      </div>
    );
  };

  const renderWindowGaugePanel = (
    label: string,
    gauge: SubscriptionWindowGauge,
    kind: '5h' | 'weekly' | 'monthly',
  ) => {
    const resetCd = formatQuotaCountdown(gauge.resetAt, nowMs);
    const pacing = resolvePacingBadge(gauge, nowMs);

    if (!gauge.supported) {
      const spanText = kind === '5h' ? '5h' : kind === 'weekly' ? '7天' : '30天';
      return (
        <div className="cc-sub-gauge-box is-unsupported" data-window={kind}>
          <div className="cc-sub-gauge-head">
            <span className="cc-sub-gauge-title">
              <ClockIcon size={12} />
              <span>{label}</span>
            </span>
            <Badge tone="default">
              {kind === '5h' ? '无 5h 窗口限制' : '不适用此周期'}
            </Badge>
          </div>
          <p className="cc-sub-unsupported-note">
            {gauge.unsupportedReason ?? '当前订阅档位不适用该时间窗口限制'}
          </p>
          <div className="cc-sub-gauge-foot mono">
            <span>
              近 {spanText}托管 {fmtCompactTokens(gauge.metrics.totalTokens)} tok
            </span>
            <span>折算 {fmtUsd(gauge.metrics.equivalentCostUsd)}</span>
          </div>
        </div>
      );
    }

    const remPct = gauge.remainingPercent;
    const usedPct = gauge.usedPercent;
    const fillPct =
      gauge.status === 'exhausted'
        ? 0
        : Math.min(100, Math.max(remPct ?? 0, remPct && remPct > 0 ? 2 : 0));
    const barColor =
      gauge.status === 'exhausted'
        ? 'var(--red)'
        : gauge.status === 'warning'
          ? 'var(--amber)'
          : kind === '5h'
            ? 'var(--green)'
            : kind === 'monthly'
              ? 'var(--purple)'
              : 'var(--blue)';

    const isUntouchedOfficial =
      gauge.officialUsedPercent !== null &&
      gauge.officialUsedPercent === 0 &&
      gauge.metrics.turns === 0;
    const showPaceTick =
      !gauge.hasExplicitBudgetCeiling &&
      gauge.expectedRemainingPercent !== null &&
      gauge.expectedRemainingPercent > 1 &&
      gauge.expectedRemainingPercent < 99;
    const projCd =
      gauge.willLastUntilReset === false && gauge.projectedExhaustionAt
        ? formatQuotaCountdown(gauge.projectedExhaustionAt, nowMs)
        : null;

    return (
      <div
        className={`cc-sub-gauge-box ${gauge.status === 'exhausted' ? 'is-danger' : gauge.status === 'warning' ? 'is-warn' : ''}`}
        data-window={kind}
      >
        <div className="cc-sub-gauge-head">
          <span className="cc-sub-gauge-title">
            <ClockIcon size={12} />
            <span>{label}</span>
          </span>
          <div className="cc-sub-gauge-badges">
            {pacing && <Badge tone={pacing.tone}>{pacing.label}</Badge>}
            <Badge
              tone={
                gauge.status === 'exhausted'
                  ? 'red'
                  : gauge.status === 'warning'
                    ? 'amber'
                    : kind === '5h'
                      ? 'green'
                      : kind === 'monthly'
                        ? 'purple'
                        : 'blue'
              }
            >
              {gauge.status === 'exhausted'
                ? '已耗尽'
                : remPct !== null
                  ? `余 ${remPct}% · 用 ${usedPct}%`
                  : '待统计'}
            </Badge>
          </div>
        </div>

        <div
          className="cc-sub-progress-track"
          role="progressbar"
          aria-label={`${label}剩余额度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={gauge.status === 'exhausted' ? 0 : (remPct ?? undefined)}
        >
          <div
            className="cc-sub-progress-fill"
            style={{ width: `${fillPct}%`, background: barColor }}
          />
          {showPaceTick && (
            <span
              className="cc-sub-progress-pace-tick"
              style={{ left: `${gauge.expectedRemainingPercent}%` }}
              aria-hidden="true"
            />
          )}
        </div>

        <div className="cc-sub-gauge-metrics mono">
          {gauge.hasExplicitBudgetCeiling ? (
            <span>
              {fmtUsd(gauge.metrics.equivalentCostUsd)}
              {gauge.budgetUsd !== null ? ` / ${fmtUsd(gauge.budgetUsd)}` : ''}
            </span>
          ) : gauge.planReferenceUsd !== null ? (
            <span>
              档位基准 ~<strong>{fmtUsd(gauge.planReferenceUsd)}</strong>
              {gauge.estimatedRemainingUsd !== null ? (
                <>
                  {' '}
                  · 约余 <strong>~{fmtUsd(gauge.estimatedRemainingUsd)}</strong>
                </>
              ) : null}
            </span>
          ) : gauge.empiricalLowerBoundUsd !== null ? (
            <span>
              实测容量下限 ≥<strong>~{fmtUsd(gauge.empiricalLowerBoundUsd)}</strong>
            </span>
          ) : gauge.status === 'exhausted' ? (
            <span className="cc-sub-ext-note">已达窗口配额上限</span>
          ) : isUntouchedOfficial ? (
            <span className="cc-sub-ext-note">官方额度 100% 满载</span>
          ) : projCd && projCd !== '即将重置' ? (
            <span>按当前均速约 {projCd} 后提前耗尽</span>
          ) : gauge.willLastUntilReset === true && gauge.elapsedPercent !== null ? (
            <span>时间已过 {gauge.elapsedPercent}% · 可平稳撑到重置</span>
          ) : gauge.elapsedPercent !== null ? (
            <span>窗口时间已过 {gauge.elapsedPercent}%</span>
          ) : (
            <span className="cc-sub-ext-note">{SOURCE_LABELS[gauge.source]}</span>
          )}
          <span>
            {resetCd
              ? resetCd === '即将重置'
                ? '即将重置'
                : `${resetCd} 后重置`
              : isUntouchedOfficial
                ? '未触发计时'
                : '等待激活'}
          </span>
        </div>

        <div className="cc-sub-gauge-foot mono">
          {gauge.hasExplicitBudgetCeiling ? (
            <>
              <span>
                {fmtCompactTokens(gauge.metrics.totalTokens)} tok
                {gauge.metrics.turns > 0 ? ` (${gauge.metrics.turns} 轮)` : ''}
                {gauge.metrics.cacheHitRate > 0 ? ` · 缓存 ${gauge.metrics.cacheHitRate}%` : ''}
              </span>
              <span>
                {gauge.estimatedRemainingTurns !== null
                  ? `余 ~${gauge.estimatedRemainingTurns} 轮`
                  : SOURCE_LABELS[gauge.source]}
                {gauge.estimatedRemainingDecodeMinutes !== null
                  ? ` · 满速 ${fmtMinutes(gauge.estimatedRemainingDecodeMinutes)}`
                  : ''}
              </span>
            </>
          ) : (
            <>
              <span>
                {projCd && projCd !== '即将重置' ? (
                  <>
                    按均速约 {projCd} 后耗尽
                    {(kind === 'weekly' || kind === 'monthly') && gauge.dailyTargetPercent !== null
                      ? ` · 日均可用 ${gauge.dailyTargetPercent}%/天`
                      : ''}
                  </>
                ) : (kind === 'weekly' || kind === 'monthly') && gauge.dailyTargetPercent !== null ? (
                  <>
                    日均可用 {gauge.dailyTargetPercent}%/天
                    {gauge.elapsedPercent !== null ? ` · 时间已过 ${gauge.elapsedPercent}%` : ''}
                  </>
                ) : gauge.externalUsageDetected ? (
                  `已用 ${gauge.officialUsedPercent}% 来自同账号外部 CLI/IDE`
                ) : gauge.willLastUntilReset === true && gauge.elapsedPercent !== null ? (
                  `时间已过 ${gauge.elapsedPercent}% · 可平稳撑到重置`
                ) : gauge.expectedRemainingPercent !== null ? (
                  `匀速基准余 ${gauge.expectedRemainingPercent}%`
                ) : (
                  SOURCE_LABELS[gauge.source]
                )}
              </span>
              <span>
                {gauge.empiricalWindowCapacityUsd !== null ? (
                  <>
                    本轮实测 ~{fmtUsd(gauge.empiricalWindowCapacityUsd)}
                    {!gauge.partialCoverageDetected &&
                    gauge.estimatedRemainingTurns !== null &&
                    gauge.metrics.turns >= 3
                      ? ` · 余 ~${gauge.estimatedRemainingTurns} 轮`
                      : ''}
                  </>
                ) : !gauge.partialCoverageDetected &&
                  gauge.estimatedRemainingTurns !== null &&
                  gauge.metrics.turns >= 3 ? (
                  `约可再跑 ~${gauge.estimatedRemainingTurns} 轮`
                ) : (
                  SOURCE_LABELS[gauge.source]
                )}
              </span>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderPoolValueStrip = (
    w5: SubscriptionWindowGauge,
    wk: SubscriptionWindowGauge,
  ) => {
    const show5h = w5.metrics.totalTokens > 0 || w5.metrics.equivalentCostUsd > 0;
    let provenanceText = '本周期暂无 Token 消耗';
    if (wk.localExternalEquivalentCostUsd > 0 && wk.managedEquivalentCostUsd > 0) {
      provenanceText = `托管 ${fmtUsd(wk.managedEquivalentCostUsd)} + 本机 CLI/桌面端 ${fmtUsd(wk.localExternalEquivalentCostUsd)}`;
    } else if (wk.localExternalEquivalentCostUsd > 0) {
      provenanceText = `本机 CLI/桌面端实测 (${wk.metrics.turns} 轮)`;
    } else if (wk.metrics.turns > 0) {
      provenanceText = `CC-AGENT 托管实测 (${wk.metrics.turns} 轮)`;
    } else if (wk.externalUsageDetected || wk.partialCoverageDetected) {
      provenanceText = '本周期暂无本机已捕获日志（消耗来自其他客户端）';
    }

    return (
      <div className="cc-sub-value-strip mono">
        <span className="cc-sub-value-tag">实测 API 等价产出</span>
        <div className="cc-sub-value-items">
          {show5h && (
            <span>
              5h 产出 <strong>{fmtUsd(w5.metrics.equivalentCostUsd)}</strong> (
              {fmtCompactTokens(w5.metrics.totalTokens)} tok)
            </span>
          )}
          <span>
            本周期产出 <strong>{fmtUsd(wk.metrics.equivalentCostUsd)}</strong> (
            {fmtCompactTokens(wk.metrics.totalTokens)} tok
            {wk.metrics.cacheHitRate > 0 ? ` · 缓存 ${wk.metrics.cacheHitRate}%` : ''})
          </span>
          <span className="cc-sub-value-provenance">{provenanceText}</span>
        </div>
      </div>
    );
  };

  const renderPlanValuationBanner = (
    item: SubscriptionQuotaCardItem,
    pools: SubscriptionQuotaPoolItem[],
    hasMultiPools: boolean,
  ) => {
    const vt = item.valueTrack;
    const hasValuation =
      vt && (vt.planWeeklyCapacityUsd !== null || vt.planMonthlyCapacityUsd !== null);

    if (hasValuation) {
      return (
        <div className="cc-sub-plan-valuation mono">
          <span className="cc-sub-plan-val-tag">套餐档位基准价值</span>
          <div className="cc-sub-plan-val-items">
            {item.planPriceMonthlyUsd !== null && item.planPriceMonthlyUsd > 0 && (
              <span>
                月费 <strong>{fmtUsd(item.planPriceMonthlyUsd)}</strong>
              </span>
            )}
            {hasMultiPools ? (
              pools.map((p) => {
                const shortPoolName = p.label.replace(/模型池$/, '池');
                const has5h = p.window5h.supported && p.window5h.planReferenceUsd !== null;
                const hasWk = p.windowWeekly.supported && p.windowWeekly.planReferenceUsd !== null;
                const hasMo =
                  Boolean(p.windowMonthly?.supported) &&
                  p.windowMonthly?.planReferenceUsd !== null &&
                  p.windowMonthly?.planReferenceUsd !== undefined;
                if (!has5h && !hasWk && !hasMo) return null;
                return (
                  <span key={p.key}>
                    {shortPoolName}：
                    {has5h ? `5h ~${fmtUsd(p.window5h.planReferenceUsd)} · ` : ''}
                    {hasWk ? (
                      <>
                        周 <strong>~{fmtUsd(p.windowWeekly.planReferenceUsd)}</strong>
                      </>
                    ) : null}
                    {hasMo ? ` · 月 ~${fmtUsd(p.windowMonthly!.planReferenceUsd)}` : ''}
                  </span>
                );
              })
            ) : (
              <>
                {vt.plan5hCapacityUsd !== null && (
                  <span>
                    5h 等价额度 <strong>~{fmtUsd(vt.plan5hCapacityUsd)}</strong>
                  </span>
                )}
                {vt.planWeeklyCapacityUsd !== null && (
                  <span>
                    7天周等价额度 <strong>~{fmtUsd(vt.planWeeklyCapacityUsd)}</strong>
                  </span>
                )}
              </>
            )}
            {vt.planMonthlyCapacityUsd !== null && (
              <span>
                满载月价值 <strong>~{fmtUsd(vt.planMonthlyCapacityUsd)}</strong>
                {vt.planCapacityMultiplier !== null ? ` (${vt.planCapacityMultiplier}× 月费)` : ''}
              </span>
            )}
            {vt.planWeeklyRemainingUsd !== null && (
              <span className="cc-sub-plan-val-rem">
                本周期约余 <strong>~{fmtUsd(vt.planWeeklyRemainingUsd)}</strong>
              </span>
            )}
          </div>
        </div>
      );
    }

    if (item.planSource === 'unconfigured') {
      return (
        <div className="cc-sub-plan-valuation is-unconfigured mono">
          <span className="cc-sub-plan-val-tag">待选套餐档位</span>
          <span>
            请在右上角选择该账号实际订阅套餐，即可换算 5h / 周 / 月对应的美元额度价值与当前剩余美元额度
          </span>
        </div>
      );
    }

    return null;
  };

  const renderPoolSection = (pool: SubscriptionQuotaPoolItem) => {
    // For Factory Droid pools with no 5h cap (`fiveHourResetAt: null`) and an active 30d monthly limit,
    // render the real Weekly + Monthly dual gauges cleanly instead of an empty 5h box!
    const showMonthly = Boolean(pool.windowMonthly?.supported);
    const hideUnused5hForMonthly = !pool.window5h.supported && showMonthly;
    const isTriple = pool.window5h.supported && showMonthly;

    return (
      <div
        key={pool.key}
        className={`cc-sub-pool-section ${pool.status === 'exhausted' ? 'is-danger' : pool.status === 'warning' ? 'is-warn' : ''}`}
        data-pool-key={pool.key}
      >
        <div className="cc-sub-pool-head">
          <div className="cc-sub-pool-title-group">
            <div className="cc-sub-pool-title-row">
              <strong className="cc-sub-pool-name-lg">{pool.label}</strong>
              <Badge
                tone={
                  pool.status === 'exhausted'
                    ? 'red'
                    : pool.status === 'warning'
                      ? 'amber'
                      : 'green'
                }
              >
                {pool.status === 'exhausted'
                  ? '池已耗尽'
                  : pool.status === 'warning'
                    ? '池余量偏紧'
                    : '池充裕'}
              </Badge>
              {pool.bindingNote && (
                <Badge tone={pool.status === 'exhausted' ? 'red' : 'amber'}>
                  {pool.bindingNote}
                </Badge>
              )}
            </div>
            {pool.modelsHint && <span className="cc-sub-pool-hint mono">{pool.modelsHint}</span>}
          </div>
        </div>

        <div className={`cc-sub-gauges-grid ${isTriple ? 'is-triple' : ''}`}>
          {!hideUnused5hForMonthly && renderWindowGaugePanel('5h 窗口额度', pool.window5h, '5h')}
          {renderWindowGaugePanel('7天周额度', pool.windowWeekly, 'weekly')}
          {showMonthly &&
            pool.windowMonthly &&
            renderWindowGaugePanel('30天月额度', pool.windowMonthly, 'monthly')}
        </div>

        {renderPoolValueStrip(pool.window5h, pool.windowWeekly)}

        {pool.models.length > 0 && (
          <div className="cc-sub-pool-models">{renderModelChips(pool.models)}</div>
        )}
      </div>
    );
  };

  const renderTimelineBars = (
    buckets: SubscriptionTimelineBucket[],
    maxVal: number,
    hoveredKey: string | null,
    onHover: (k: string | null) => void,
    ariaLabel: string,
  ) => (
    <div
      className={`cc-sub-chart-bars${buckets.length > 10 ? ' is-dense' : ''}`}
      role="group"
      aria-label={ariaLabel}
    >
      {buckets.map((b) => {
        const hPct = b.totalTokens > 0 ? Math.max(5, Math.round((b.totalTokens / maxVal) * 100)) : 0;
        const segments = Object.entries(b.byHarness)
          .filter(([, v]) => v > 0)
          .sort((a, b2) => b2[1] - a[1]);
        const isActive = hoveredKey === b.bucket;
        return (
          <button
            key={b.bucket}
            type="button"
            className={`cc-sub-bar-col ${isActive ? 'is-active' : ''}`}
            aria-pressed={isActive}
            onClick={() => onHover(b.bucket)}
            onMouseEnter={() => onHover(b.bucket)}
            onFocus={() => onHover(b.bucket)}
            aria-label={`${b.label}: ${fmtCompactTokens(b.totalTokens)} tokens, ${fmtUsd(b.equivalentCostUsd)}`}
          >
            <div className="cc-sub-bar-well">
              {hPct > 0 && (
                <div className="cc-sub-bar-stack" style={{ height: `${hPct}%` }}>
                  {segments.map(([h, v]) => (
                    <span
                      key={h}
                      className="cc-sub-bar-seg"
                      style={{
                        flexGrow: v,
                        background: HARNESS_COLORS[h] ?? 'var(--dim)',
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
            <span className="cc-sub-bar-lbl mono">{b.label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="cc-sub-shell">
      {/* Header & Controls */}
      <div className="cc-sub-topbar">
        {!embedded && (
          <div className="cc-sub-head-copy">
            <h1 className="cc-sub-title">订阅额度与吞吐看板（分机 · 分池 · 5h / 周 / TPS）</h1>
            <p className="cc-sub-subtitle">
              按宿主机与独立模型池隔离核算，严格对齐官方重置周期与多模型成本权重
            </p>
          </div>
        )}
        <div className="cc-sub-toolbar">
          {activeHosts.length > 0 && (
            <StudioSelect
              ariaLabel="按宿主机筛选订阅额度"
              className="cc-sub-host-select"
              value={hostFilter}
              onChange={setHostFilter}
              options={[
                { value: '', label: '全部宿主机' },
                ...activeHosts.map((h) => ({
                  value: h.id,
                  label: h.id === selectedHostId ? `${h.name} (当前)` : h.name,
                })),
              ]}
            />
          )}
          {filtering && (
            <span className="cc-sub-filter-loading mono" role="status" aria-live="polite">
              <span className="cc-btn-spinner" aria-hidden="true" />
              切换主机中…
            </span>
          )}
          {onOpenUsageAnalytics && (
            <Button type="button" size="sm" onClick={onOpenUsageAnalytics}>
              <ActivityIcon size={13} />
              <span>Token 明细</span>
            </Button>
          )}
          {onOpenQuotaSettings && (
            <Button type="button" size="sm" onClick={onOpenQuotaSettings}>
              <SettingsIcon size={13} />
              <span>备选链设置</span>
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={syncingQuotas || refreshing}
            loadingLabel="采集中…"
            onClick={() => void handleSyncLiveQuotas()}
          >
            <RefreshIcon size={12} />
            <span>同步实时额度</span>
          </Button>
        </div>
      </div>

      {error && (
        <Banner
          tone="error"
          onDismiss={() => setError(null)}
          action={
            <Button type="button" size="sm" onClick={() => void fetchDashboard('manual')}>
              重试
            </Button>
          }
        >
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {initialLoading && !data ? (
        <StatePanel variant="loading" title="正在聚合多机分池 5h / 周订阅额度与 TPS 数据…" />
      ) : !data ? (
        <StatePanel
          variant="error"
          title="订阅额度看板加载失败"
          description={error || '无法连接服务端拉取订阅额度数据，请重试。'}
          actionLabel="重新加载"
          onAction={() => void fetchDashboard('manual')}
        />
      ) : (
        <div
          className={`cc-sub-content${filtering ? ' is-filtering' : ''}`}
          aria-busy={filtering || undefined}
        >
          {/* 4-Card Executive Summary KPI Strip */}
          <div className="cc-sub-kpi-grid" aria-label="订阅额度核心概览">
            <div className="cc-sub-kpi-card">
              <div className="cc-sub-kpi-top">
                <span className="cc-sub-kpi-eyebrow">5h 窗口托管折算</span>
                <span className="mono cc-sub-kpi-meta">
                  {fmtCompactTokens(data.summary.window5hTotalTokens)} tok
                </span>
              </div>
              <strong className="cc-sub-kpi-val mono">
                {fmtUsd(data.summary.window5hTotalEquivalentUsd)}
              </strong>
              <div className="cc-sub-kpi-sub mono">
                {data.summary.tightest5h ? (
                  <>
                    最紧：{data.summary.tightest5h.title} 余{' '}
                    <strong>{data.summary.tightest5h.remainingPercent}%</strong>
                    {(() => {
                      const cd = formatQuotaCountdown(data.summary.tightest5h.resetAt, nowMs);
                      if (!cd) return null;
                      return cd === '即将重置' ? ' · 即将重置' : ` · ${cd} 后重置`;
                    })()}
                  </>
                ) : (
                  '当前无 5h 窗口受限订阅'
                )}
              </div>
            </div>

            <div className="cc-sub-kpi-card">
              <div className="cc-sub-kpi-top">
                <span className="cc-sub-kpi-eyebrow">
                  {data.summary.totalPlanWeeklyCapacityUsd > 0
                    ? '已选套餐周等价总价值'
                    : '活跃周周期折算与回本率'}
                </span>
                <span className="mono cc-sub-kpi-meta">
                  {data.summary.estimatedMonthlySubscriptionFeeUsd > 0
                    ? `月费合计 ${fmtUsd(data.summary.estimatedMonthlySubscriptionFeeUsd)}`
                    : `${fmtCompactTokens(data.summary.weeklyTotalTokens)} tok`}
                </span>
              </div>
              <strong className="cc-sub-kpi-val mono">
                {data.summary.totalPlanWeeklyCapacityUsd > 0
                  ? `~${fmtUsd(data.summary.totalPlanWeeklyCapacityUsd)}`
                  : fmtUsd(data.summary.weeklyTotalEquivalentUsd)}
              </strong>
              <div className="cc-sub-kpi-sub mono">
                {data.summary.totalPlanWeeklyCapacityUsd > 0 ? (
                  <>
                    当前约余 <strong>~{fmtUsd(data.summary.totalPlanWeeklyRemainingUsd)}</strong> ·
                    本周已捕获 {fmtUsd(data.summary.weeklyTotalEquivalentUsd)}
                    {data.summary.valueRoiMultiplier !== null ? (
                      <>
                        {' '}
                        · 回本 <strong>{data.summary.valueRoiMultiplier}×</strong>
                      </>
                    ) : null}
                  </>
                ) : data.summary.valueRoiMultiplier !== null ? (
                  <>
                    已选套餐月费 {fmtUsd(data.summary.estimatedMonthlySubscriptionFeeUsd)} · 价值倍率{' '}
                    <strong>{data.summary.valueRoiMultiplier}×</strong>
                  </>
                ) : data.summary.tightestWeekly ? (
                  <>
                    周余量最低：{data.summary.tightestWeekly.title}{' '}
                    <strong>{data.summary.tightestWeekly.remainingPercent}%</strong>
                  </>
                ) : (
                  '按多模型公开 API 权重折算等价价值'
                )}
              </div>
            </div>

            <div className="cc-sub-kpi-card">
              <div className="cc-sub-kpi-top">
                <span className="cc-sub-kpi-eyebrow">
                  {liveTpsSummary.activeStreamCount > 0 ? '实时流式解码 TPS' : '7天托管流式纯解码均速'}
                </span>
                {liveTpsSummary.activeStreamCount > 0 ? (
                  <Badge tone="green">
                    <ZapIcon size={10} /> {liveTpsSummary.activeStreamCount} 会话输出中
                  </Badge>
                ) : (
                  <span className="mono cc-sub-kpi-meta">
                    TTFT {fmtTtft(data.summary.overallAvgTtftMs)}
                  </span>
                )}
              </div>
              <strong className="cc-sub-kpi-val mono">
                {liveTpsSummary.totalLiveTps !== null
                  ? `${formatTpsNumber(liveTpsSummary.totalLiveTps)} tok/s`
                  : data.summary.overallAvgDecodeTps !== null
                    ? `${formatTpsNumber(data.summary.overallAvgDecodeTps)} tok/s`
                    : '—'}
              </strong>
              <div className="cc-sub-kpi-sub mono">
                {data.summary.overallAvgDecodeTps !== null
                  ? `7天均速 ${formatTpsNumber(data.summary.overallAvgDecodeTps)} · 峰值 ${formatTpsNumber(data.summary.overallPeakDecodeTps)} tok/s`
                  : '仅统计 CC-AGENT 托管实时流式回合（已排除外部回放）'}
              </div>
            </div>

            <div className="cc-sub-kpi-card">
              <div className="cc-sub-kpi-top">
                <span className="cc-sub-kpi-eyebrow">配速健康与限流预警</span>
                <span className="mono cc-sub-kpi-meta">
                  {data.summary.activeSubscriptions} 个活跃订阅
                </span>
              </div>
              <strong className="cc-sub-kpi-val mono">
                {data.summary.constrainedCount > 0
                  ? `${data.summary.constrainedCount} 项预警`
                  : data.summary.fastBurnCount > 0
                    ? `${data.summary.fastBurnCount} 项偏快`
                    : '全部充裕'}
              </strong>
              <div className="cc-sub-kpi-sub mono">
                {data.summary.earliestProjectedExhaustion ? (() => {
                  const cd = formatQuotaCountdown(data.summary.earliestProjectedExhaustion.at, nowMs);
                  const suffix = !cd || cd === '即将重置' ? '即将触顶' : `约 ${cd} 后触顶`;
                  return (
                    <>
                      预警：{data.summary.earliestProjectedExhaustion.title}{' '}
                      {data.summary.earliestProjectedExhaustion.window === '5h' ? '5h' : '周'}额度
                      {suffix}
                    </>
                  );
                })() : (
                  '按当前燃尽速度均可在重置前平稳运行'
                )}
              </div>
            </div>
          </div>

          {/* Dual Burn Timeline Charts (5h Rolling + 7d Weekly) */}
          <div className="cc-sub-charts-grid">
            <Card
              title="近 5 小时托管消耗轨迹"
              subtitle="按 15 分钟分桶 · 展示 CC-AGENT 托管任务消耗"
              action={
                active5hPoint && (
                  <span className="mono cc-sub-chart-readout">
                    {active5hPoint.label} · {fmtCompactTokens(active5hPoint.totalTokens)} tok ·{' '}
                    {fmtUsd(active5hPoint.equivalentCostUsd)}
                  </span>
                )
              }
            >
              {renderTimelineBars(
                data.hourly5hTimeline,
                max5hTokens,
                hovered5hBucket,
                setHovered5hBucket,
                '近 5 小时滚动消耗柱状图',
              )}
            </Card>

            <Card
              title="近 7 天托管日消耗趋势"
              subtitle="按日聚合 · 评估 7 天周配额燃尽配速"
              action={
                active7dPoint && (
                  <span className="mono cc-sub-chart-readout">
                    {active7dPoint.label} · {fmtCompactTokens(active7dPoint.totalTokens)} tok ·{' '}
                    {fmtUsd(active7dPoint.equivalentCostUsd)}
                  </span>
                )
              }
            >
              {renderTimelineBars(
                data.daily7dTimeline,
                max7dTokens,
                hovered7dBucket,
                setHovered7dBucket,
                '近 7 天周额度日消耗趋势图',
              )}
            </Card>
          </div>

          {/* Per-Host / Per-Account Subscription Cards with First-Class Independent Model Pools */}
          {data.items.length === 0 ? (
            <StatePanel
              variant="empty"
              title="暂未检测到已激活的订阅额度"
              description="仅展示具备真实订阅遥测或有效订阅账本记录的宿主机与渠道；已自动排除未订阅的本机 CLI 安装或纯第三方 API 转发。"
              actionLabel="立即同步宿主机额度"
              onAction={() => void handleSyncLiveQuotas()}
            />
          ) : (
            <div className="cc-sub-cards-list">
              {data.items.map((item) => {
                const liveHarness = liveTpsSummary.byHarness.get(item.harness);
                const isSaving = savingScopeKey === item.scopeKey;
                const isEditingCustom = customEditingKey === item.key;
                const pools =
                  Array.isArray(item.pools) && item.pools.length > 0
                    ? item.pools
                    : [
                        {
                          key: 'default',
                          label: '主账号共享额度池',
                          modelsHint: null,
                          status:
                            item.window5h.status === 'exhausted' ||
                            item.windowWeekly.status === 'exhausted'
                              ? ('exhausted' as const)
                              : item.window5h.status === 'warning' ||
                                  item.windowWeekly.status === 'warning'
                                ? ('warning' as const)
                                : ('normal' as const),
                          bindingWindow: null,
                          bindingNote: null,
                          window5h: item.window5h,
                          windowWeekly: item.windowWeekly,
                          windowMonthly: null,
                          models: item.tpsAndLatency.byModel,
                        },
                      ];
                const hasMultiPools = pools.length > 1;
                const singlePool = pools[0]!;

                return (
                  <section
                    key={item.key}
                    className="cc-card cc-sub-card"
                    aria-label={`${item.hostName ? `${item.title} (${item.hostName})` : item.title}订阅额度卡片`}
                  >
                    <div className="cc-sub-card-head">
                      <div className="cc-sub-card-identity">
                        <HarnessBadge kind={item.harness as HarnessKind} />
                        <div className="cc-sub-card-titles">
                          <div className="cc-sub-card-title-row">
                            <strong className="cc-sub-card-name">{item.title}</strong>
                            {item.hostName ? (
                              <Badge tone="blue">主机 {item.hostName}</Badge>
                            ) : (
                              <Badge tone="default">跨主机共享订阅渠道</Badge>
                            )}
                            <Badge
                              tone={
                                item.planSource === 'user_configured'
                                  ? 'blue'
                                  : item.planSource === 'unconfigured'
                                    ? 'amber'
                                    : 'default'
                              }
                            >
                              {PLAN_SOURCE_LABELS[item.planSource]}
                            </Badge>
                            {item.providerNote && <Badge tone="default">{item.providerNote}</Badge>}
                            {item.resetCreditsAvailable !== null &&
                              item.resetCreditsAvailable > 0 && (
                                <Badge tone="purple">重置卡 {item.resetCreditsAvailable} 张</Badge>
                              )}
                            {item.valueTrack && item.valueTrack.roiMultiplier !== null && (
                              <Badge tone="green">月费回本 {item.valueTrack.roiMultiplier}×</Badge>
                            )}
                            {!hasMultiPools && singlePool.bindingNote && (
                              <Badge tone={singlePool.status === 'exhausted' ? 'red' : 'amber'}>
                                {singlePool.bindingNote}
                              </Badge>
                            )}
                            {liveHarness && (
                              <Badge tone="green">
                                <ZapIcon size={10} /> 实时 {formatTpsNumber(liveHarness.tps)} tok/s
                              </Badge>
                            )}
                          </div>
                          <div className="cc-sub-card-meta mono">
                            {item.accountEmail && <span>{item.accountEmail}</span>}
                            {item.valueTrack &&
                              item.valueTrack.monthlyPlanFeeUsd !== null &&
                              item.valueTrack.weeklyEquivalentUsd > 0 && (
                                <span>
                                  按周折算月产出 {fmtUsd(item.valueTrack.projectedMonthlyEquivalentUsd)}
                                </span>
                              )}
                            {hasMultiPools ? (
                              <span>含 {pools.length} 个独立计费模型池</span>
                            ) : (
                              <>
                                {singlePool.window5h.supported && (
                                  <span>5h 口径：{SOURCE_LABELS[singlePool.window5h.source]}</span>
                                )}
                                {!singlePool.window5h.supported &&
                                  singlePool.windowWeekly.supported && (
                                    <span>
                                      周口径：{SOURCE_LABELS[singlePool.windowWeekly.source]}
                                    </span>
                                  )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="cc-sub-plan-picker">
                        <StudioSelect
                          ariaLabel={`选择 ${item.hostName ? `${item.title} (${item.hostName})` : item.title} 订阅档位`}
                          className="cc-sub-plan-select"
                          disabled={savingScopeKey !== null}
                          value={isEditingCustom ? 'custom' : item.planId}
                          onChange={(nextVal) => void handleSelectPlan(item, nextVal)}
                          options={item.availablePlans.map((p) => ({
                            value: p.id,
                            label: p.label,
                          }))}
                        />
                        {item.planId === 'custom' && !isEditingCustom && (
                          <Button
                            type="button"
                            size="sm"
                            disabled={savingScopeKey !== null}
                            onClick={() => void handleSelectPlan(item, 'custom')}
                          >
                            <SlidersIcon size={12} />
                            <span>调预算</span>
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* Plan-Level USD Valuation Strip (shows per-pool 5h/weekly/monthly plan USD value & remaining USD) */}
                    {renderPlanValuationBanner(item, pools, hasMultiPools)}

                    {/* Inline Custom 5h / Weekly Budget Editor */}
                    {isEditingCustom && (
                      <div
                        ref={customEditorRef}
                        data-escape-trap="true"
                        className="cc-sub-custom-editor"
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === 'Enter') {
                            if (e.target instanceof HTMLButtonElement) return;
                            e.preventDefault();
                            e.stopPropagation();
                            void handleSaveCustomBudget(item);
                          }
                        }}
                      >
                        <label className="cc-sub-custom-field">
                          <span>5h 窗口预算 ($ USD 等价，留空表示无 5h 限制)</span>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            className="cc-input mono"
                            placeholder="如 90"
                            disabled={isSaving}
                            aria-invalid={Boolean(customInlineError) || undefined}
                            value={custom5hUsdInput}
                            onChange={(e) => {
                              setCustom5hUsdInput(e.target.value);
                              if (customInlineError) setCustomInlineError(null);
                            }}
                          />
                        </label>
                        <label className="cc-sub-custom-field">
                          <span>7天周额度预算 ($ USD 等价)</span>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            className="cc-input mono"
                            placeholder="如 625"
                            disabled={isSaving}
                            aria-invalid={Boolean(customInlineError) || undefined}
                            value={customWeeklyUsdInput}
                            onChange={(e) => {
                              setCustomWeeklyUsdInput(e.target.value);
                              if (customInlineError) setCustomInlineError(null);
                            }}
                          />
                        </label>
                        <div className="cc-sub-custom-actions">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isSaving}
                            onClick={closeCustomEditorAndRestoreFocus}
                          >
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={savingScopeKey !== null && !isSaving}
                            loading={isSaving}
                            onClick={() => void handleSaveCustomBudget(item)}
                          >
                            保存自定义额度
                          </Button>
                        </div>
                        {customInlineError && (
                          <div className="cc-sub-custom-error" role="alert">
                            {customInlineError}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Independent Multi-Pool Layout OR Single-Pool Dual Gauges */}
                    {hasMultiPools ? (
                      <div className="cc-sub-pools-stack">
                        {pools.map((pool) => renderPoolSection(pool))}
                      </div>
                    ) : (
                      <>
                        <div className="cc-sub-gauges-grid">
                          {renderWindowGaugePanel('5h 窗口额度', singlePool.window5h, '5h')}
                          {renderWindowGaugePanel('7天周额度', singlePool.windowWeekly, 'weekly')}
                        </div>
                        {renderPoolValueStrip(singlePool.window5h, singlePool.windowWeekly)}
                        {item.subPools.length > 0 && (
                          <div className="cc-sub-pools-strip">
                            {item.subPools.map((pool) => (
                              <div key={pool.key} className="cc-sub-pool-chip mono">
                                <span className="cc-sub-pool-name">{pool.label}</span>
                                {pool.fiveHourUsedPct !== null && (
                                  <span className="cc-sub-pool-val">
                                    5h 余 {calcRemainingPctSafe(pool.fiveHourUsedPct)}%
                                  </span>
                                )}
                                {pool.weeklyUsedPct !== null && (
                                  <span className="cc-sub-pool-val">
                                    周余 {calcRemainingPctSafe(pool.weeklyUsedPct)}%
                                  </span>
                                )}
                                {typeof pool.equivalentCostUsd7d === 'number' &&
                                  pool.equivalentCostUsd7d > 0 && (
                                    <span className="cc-sub-pool-val">
                                      {fmtUsd(pool.equivalentCostUsd7d)} ({pool.sharePct7d ?? 0}%)
                                    </span>
                                  )}
                              </div>
                            ))}
                          </div>
                        )}
                      </>
                    )}

                    {/* Card-Level TPS & Latency Summary (single-pool cards also render model chips here) */}
                    <div className="cc-sub-tps-strip">
                      <div className="cc-sub-tps-summary mono">
                        <span className="cc-sub-tps-label">
                          <ZapIcon size={12} /> 托管流式吞吐与延迟
                        </span>
                        <span>
                          解码均速{' '}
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
                      {!hasMultiPools && renderModelChips(item.tpsAndLatency.byModel)}
                    </div>
                  </section>
                );
              })}
            </div>
          )}

          {/* Collapsible Researched Platform Quota Rules Reference */}
          <details className="cc-card cc-sub-rules-details">
            <summary className="cc-sub-rules-summary">
              <span>订阅额度分池口径与多机核算说明（Antigravity · Factory Droid · Codex · Claude）</span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                展开 / 收起
              </span>
            </summary>
            <div className="cc-sub-rules-grid">
              <div className="cc-sub-rule-item">
                <strong>Google Antigravity（按宿主机独立账号 + 双独立模型池）</strong>
                <p>
                  每台宿主机的 Antigravity 订阅按主机隔离展示并可独立配置套餐（如主机 A 为 AI Pro、主机 B 为 AI Ultra）。账号内严格区分{' '}
                  <strong>Gemini 模型池</strong>（Neon / Carbon / Helium / Hydrogen / Orchestrator）与{' '}
                  <strong>Claude / GPT 模型池</strong>（Opus / Sonnet），两池各自拥有独立的 5h 窗口与 7 天周上限，且池内按模型 Token 成本权重比例扣减。
                </p>
              </div>
              <div className="cc-sub-rule-item">
                <strong>Factory Droid（Standard 主池 + Droid Core 兜底池）</strong>
                <p>
                  每个 Factory 订阅渠道独立展示 <strong>Standard 主池</strong>（Claude / GPT / Gemini）与{' '}
                  <strong>Droid Core 兜底池</strong>（DeepSeek / Qwen / Kimi / GLM）各自的 7 天周与 30 天月进度条及对应模型账本，互不混算。
                </p>
              </div>
              <div className="cc-sub-rule-item">
                <strong>OpenAI Codex CLI（ChatGPT Plus / Pro Lite / Pro / Team）</strong>
                <p>
                  <strong>Plus / Team</strong> 同时受 5h 窗口与 7 天周额度约束；<strong>Pro / Pro Lite</strong> 取消 5h 限制，仅受 7 天周额度约束。仅在存在真实配额遥测或原生订阅消耗时展示，纯自定义中转不会虚报。
                </p>
              </div>
              <div className="cc-sub-rule-item">
                <strong>双轨解耦：官方百分比配速轨 vs 实测等价产出轨</strong>
                <p>
                  额度条仅以官方实时百分比与周期重置时间驱动：进度条上的竖线刻度表示「匀速基准余量」，用于直接判定 <strong>储备 / 配速均衡 / 超前透支</strong> 以及周/月 <strong>日均可用 %/天</strong>，绝不强行叠加猜测的美元上限分母；美元金额独立汇总在「实测 API 等价产出」与月费回本倍率中。
                </p>
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
