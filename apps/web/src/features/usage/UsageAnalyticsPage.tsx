import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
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
import { CHILD_DISMISSIBLE_POPOVER_SELECTOR, isTopmostModalContainer } from '../../lib/useModalFocus';
import { hasActiveConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  Badge,
  Banner,
  Button,
  Card,
  FieldHint,
  HarnessBadge,
  StatePanel,
  StudioSelect,
  type StudioSelectOption,
} from '../../components/ui/primitives';
import { CloseIcon, DownloadIcon, RefreshIcon, SlidersIcon, ZapIcon } from '../../components/ui/icons';

export interface UsageAnalyticsPageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  modelChannels?: ModelChannelItem[];
  embedded?: boolean;
  onOpenSubscriptionBoard?: () => void;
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

const TOKEN_KIND_COLORS = {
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

const BREAKDOWN_TAB_ORDER: readonly BreakdownTab[] = [
  'harness_channel',
  'model_effort',
  'project_host',
  'orchestration_role',
  'top_tasks',
];

function renderDualTrackCost(actualCostUsd: number, subscriptionEquivalentUsd: number) {
  const hasActual = actualCostUsd > 0;
  const hasSub = subscriptionEquivalentUsd > 0;
  if (!hasActual && !hasSub) {
    return <span className="cc-usage-cost-zero">$0.00</span>;
  }
  return (
    <>
      {hasActual && <span className="cc-usage-cost-byok">实付 {fmtUsd(actualCostUsd)}</span>}
      {hasSub && <span className="cc-usage-cost-sub">等价 {fmtUsd(subscriptionEquivalentUsd)}</span>}
    </>
  );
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

function resolveChannelTypeBadge(row: UsageAnalyticsResponse['byChannel'][number]): {
  label: string;
  tone: 'blue' | 'purple' | 'default';
} {
  const kind =
    row.channelKind ??
    (row.channelId.startsWith('__sub_')
      ? 'native_cli'
      : row.wireProtocol === 'factory_subscription'
        ? 'subscription_channel'
        : row.billingKind === 'byok_api'
          ? 'byok_api'
          : 'native_cli');
  if (kind === 'byok_api') return { label: '自定义 API', tone: 'blue' };
  if (kind === 'subscription_channel') return { label: '订阅账号', tone: 'purple' };
  return { label: '官方 CLI', tone: 'default' };
}

function formatLocalDateInput(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildDefaultCustomDateRange(
  basePreset: PeriodPreset,
  now = new Date(),
): { from: string; to: string } {
  const spanDays =
    basePreset === '1' ? 1 : basePreset === '7' ? 7 : basePreset === '90' ? 90 : 30;
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  start.setDate(start.getDate() - (spanDays - 1));
  return {
    from: formatLocalDateInput(start),
    to: formatLocalDateInput(end),
  };
}

export function UsageAnalyticsPage({
  projects,
  hosts = [],
  modelChannels = [],
  embedded = false,
  onOpenSubscriptionBoard,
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
  const [filtering, setFiltering] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const analyticsSeqRef = useRef(0);
  const pricingSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const pricingBusyRef = useRef(false);
  const pricingPanelRef = useRef<HTMLDivElement | null>(null);
  const pricingToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabRefs = useRef<Partial<Record<BreakdownTab, HTMLButtonElement | null>>>({});
  const tabsBaseId = useId();
  const deletePricingConfirm = useKeyedConfirmArm(3500);

  // Pricing override panel state
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingCatalog, setPricingCatalog] = useState<ModelPricingCatalogResponse | null>(null);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [pricingNotice, setPricingNotice] = useState<{
    tone: 'green' | 'error';
    text: string;
    retryable?: boolean;
  } | null>(null);
  const [pricingPattern, setPricingPattern] = useState('');
  const [pricingDisplayName, setPricingDisplayName] = useState('');
  const [pricingInput, setPricingInput] = useState('');
  const [pricingCacheWrite, setPricingCacheWrite] = useState('');
  const [pricingCacheRead, setPricingCacheRead] = useState('');
  const [pricingOutput, setPricingOutput] = useState('');

  const isCustomMissingStart = period === 'custom' && !customFrom;
  const isCustomReversed = Boolean(
    period === 'custom' && customFrom && customTo && customFrom > customTo,
  );

  useEffect(() => {
    return () => {
      analyticsSeqRef.current += 1;
      pricingSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setHoveredBucket(null);
  }, [period, customFrom, customTo, granularity, projectId, hostId, harness, billingFilter, orchestrationSource]);

  const fetchAnalytics = useCallback(
    async (isManual = false) => {
      const seq = ++analyticsSeqRef.current;
      if (period === 'custom' && (!customFrom || (customTo && customFrom > customTo))) {
        setInitialLoading(false);
        setFiltering(false);
        setRefreshing(false);
        return;
      }
      if (isManual) {
        setRefreshing(true);
      } else if (hasLoadedRef.current) {
        setFiltering(true);
      }
      setError(null);
      try {
        const tzOffsetMinutes = new Date().getTimezoneOffset();
        const isCustom = period === 'custom' && Boolean(customFrom);
        const res = await usageApi.analytics({
          ...(isCustom
            ? {
                from: new Date(`${customFrom}T00:00:00`).toISOString(),
                to: customTo
                  ? new Date(`${customTo}T23:59:59.999`).toISOString()
                  : new Date().toISOString(),
              }
            : { days: Number(period) }),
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
        if (seq !== analyticsSeqRef.current) return;
        hasLoadedRef.current = true;
        setData(res);
      } catch (err) {
        if (seq !== analyticsSeqRef.current) return;
        setError(formatUiError(err, '加载 Token 多维用量统计失败'));
      } finally {
        if (seq === analyticsSeqRef.current) {
          setInitialLoading(false);
          setFiltering(false);
          setRefreshing(false);
        }
      }
    },
    [period, customFrom, customTo, granularity, projectId, hostId, harness, billingFilter, orchestrationSource],
  );

  useEffect(() => {
    void fetchAnalytics(false);
  }, [fetchAnalytics]);

  const loadPricing = useCallback(async (opts?: { manageBusy?: boolean }) => {
    const manageBusy = opts?.manageBusy ?? true;
    const seq = ++pricingSeqRef.current;
    if (manageBusy) {
      pricingBusyRef.current = true;
      setPricingBusy(true);
      setPricingNotice((prev) => (prev?.retryable ? null : prev));
    }
    try {
      const cat = await usageApi.pricing();
      if (seq !== pricingSeqRef.current) return;
      setPricingCatalog(cat);
    } catch (err) {
      if (seq !== pricingSeqRef.current) return;
      setPricingNotice({
        tone: 'error',
        text: formatUiError(err, '加载单价配置失败'),
        retryable: true,
      });
    } finally {
      if (manageBusy && seq === pricingSeqRef.current) {
        pricingBusyRef.current = false;
        setPricingBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    if (pricingOpen && !pricingCatalog) {
      void loadPricing();
    }
  }, [pricingOpen, pricingCatalog, loadPricing]);

  useEffect(() => {
    if (!pricingOpen) {
      deletePricingConfirm.disarm();
    }
  }, [pricingOpen, deletePricingConfirm.disarm]);

  const restorePricingTriggerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      if (pricingToggleBtnRef.current?.isConnected) {
        pricingToggleBtnRef.current.focus();
      }
    });
  }, []);

  useEffect(() => {
    if (!pricingOpen) return;
    const isVisibleEl = (el: HTMLElement | null): boolean => {
      if (!el || !el.isConnected) return false;
      let cur: HTMLElement | null = el;
      while (cur) {
        if (cur.hidden) return false;
        const st = window.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    };
    const isPricingPanelTopmost = (panel: HTMLElement | null): boolean => {
      if (!panel || !isVisibleEl(panel) || typeof document === 'undefined') return false;
      const ownLayer = panel.closest<HTMLElement>('.v3-modal-backdrop, [aria-modal="true"]');
      if (ownLayer) {
        if (!isTopmostModalContainer(panel)) return false;
        const ownZ = Number.parseInt(window.getComputedStyle(ownLayer).zIndex, 10) || 0;
        const hasHigherForeign = Array.from(
          document.querySelectorAll<HTMLElement>('[aria-modal="true"], .cc-feedback-backdrop'),
        ).some((el) => {
          if (el === ownLayer || el === panel || el.contains(panel) || panel.contains(el)) return false;
          if (!isVisibleEl(el)) return false;
          const elZ = Number.parseInt(window.getComputedStyle(el).zIndex, 10) || 0;
          if (elZ > ownZ) return true;
          if (elZ === ownZ) {
            return Boolean(ownLayer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
          }
          return false;
        });
        return !hasHigherForeign;
      }
      if (!isTopmostModalContainer(panel)) return false;
      const hasAnyHigherModal = Array.from(
        document.querySelectorAll<HTMLElement>('[aria-modal="true"], .cc-feedback-backdrop'),
      ).some((el) => {
        if (el === panel || el.contains(panel) || panel.contains(el)) return false;
        return isVisibleEl(el);
      });
      return !hasAnyHigherModal;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      const panel = pricingPanelRef.current;
      if (!isPricingPanelTopmost(panel)) return;
      const hasVisibleChildPopover = Array.from(
        document.querySelectorAll<HTMLElement>(CHILD_DISMISSIBLE_POPOVER_SELECTOR),
      ).some((pop) => isVisibleEl(pop));
      if (hasVisibleChildPopover) return;
      e.preventDefault();
      e.stopPropagation();
      if (pricingBusyRef.current) return;
      deletePricingConfirm.disarm();
      setPricingOpen(false);
      restorePricingTriggerFocus();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pricingOpen, deletePricingConfirm.disarm, restorePricingTriggerFocus]);

  async function handleSavePricingOverride() {
    if (pricingBusyRef.current) return;
    const pat = pricingPattern.trim();
    const inRaw = pricingInput.trim();
    const outRaw = pricingOutput.trim();
    const cwRaw = pricingCacheWrite.trim();
    const crRaw = pricingCacheRead.trim();
    const inP = Number(inRaw);
    const outP = Number(outRaw);
    const cwP = cwRaw !== '' ? Number(cwRaw) : undefined;
    const crP = crRaw !== '' ? Number(crRaw) : undefined;
    if (
      !pat ||
      inRaw === '' ||
      outRaw === '' ||
      !Number.isFinite(inP) ||
      inP < 0 ||
      !Number.isFinite(outP) ||
      outP < 0 ||
      (cwP !== undefined && (!Number.isFinite(cwP) || cwP < 0)) ||
      (crP !== undefined && (!Number.isFinite(crP) || crP < 0))
    ) {
      setPricingNotice({
        tone: 'error',
        text: '请填写模型匹配名以及有效的非负单价（$/1M tokens，支持微精度小数）',
      });
      return;
    }
    pricingBusyRef.current = true;
    setPricingBusy(true);
    setPricingNotice(null);
    try {
      await usageApi.upsertPricing({
        modelPattern: pat,
        displayName: pricingDisplayName.trim() || pat,
        inputPricePer1M: inP,
        ...(cwP !== undefined ? { cacheWritePricePer1M: cwP } : {}),
        ...(crP !== undefined ? { cacheReadPricePer1M: crP } : {}),
        outputPricePer1M: outP,
      });
      setPricingPattern('');
      setPricingDisplayName('');
      setPricingInput('');
      setPricingCacheWrite('');
      setPricingCacheRead('');
      setPricingOutput('');
      setPricingNotice({ tone: 'green', text: `已保存「${pat}」自定义单价并刷新统计` });
      await Promise.all([loadPricing({ manageBusy: false }), fetchAnalytics(false)]);
    } catch (err) {
      setPricingNotice({ tone: 'error', text: formatUiError(err, '保存自定义单价失败') });
    } finally {
      pricingBusyRef.current = false;
      setPricingBusy(false);
    }
  }

  async function handleDeletePricingOverride(id: string) {
    if (pricingBusyRef.current) return;
    pricingBusyRef.current = true;
    setPricingBusy(true);
    try {
      await usageApi.deletePricing(id);
      setPricingNotice({ tone: 'green', text: '已删除自定义单价覆盖' });
      await Promise.all([loadPricing({ manageBusy: false }), fetchAnalytics(false)]);
    } catch (err) {
      setPricingNotice({ tone: 'error', text: formatUiError(err, '删除失败') });
    } finally {
      pricingBusyRef.current = false;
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

  // Merge configured `modelChannels` + discovered native CLI / deleted historical channels for the filter dropdown
  const channelFilterOptions = useMemo<StudioSelectOption[]>(() => {
    const opts: StudioSelectOption[] = [
      { value: '', label: '全部渠道与订阅' },
      { value: '__subscription__', label: '仅官方订阅 / 账号', group: '计费模式' },
      { value: '__byok__', label: '仅自定义 API (BYOK)', group: '计费模式' },
    ];
    const seen = new Set<string>(['', '__subscription__', '__byok__']);
    for (const ch of modelChannels) {
      if (seen.has(ch.id)) continue;
      seen.add(ch.id);
      opts.push({
        value: ch.id,
        label: ch.enabled ? ch.name : `${ch.name}（已停用）`,
        group: '已配置模型渠道',
      });
    }
    for (const row of data?.byChannel ?? []) {
      if (seen.has(row.channelId)) continue;
      seen.add(row.channelId);
      opts.push({
        value: row.channelId,
        label: row.channelName,
        group: row.channelId.startsWith('__sub_')
          ? '内置 CLI 默认通道'
          : row.isDeleted
            ? '历史已删除渠道'
            : '已配置模型渠道',
      });
    }
    return opts;
  }, [modelChannels, data?.byChannel]);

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
            color: HARNESS_COLORS[k] ?? 'var(--chart-s7)',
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
            color: ORCH_COLORS[k] ?? 'var(--chart-s7)',
          }));
      }
      return [
        { key: 'cacheRead', label: '缓存命中', value: pt.cacheReadTokens, color: TOKEN_KIND_COLORS.cacheRead },
        { key: 'uncachedInput', label: '未缓存输入', value: pt.uncachedInputTokens, color: TOKEN_KIND_COLORS.uncachedInput },
        { key: 'cacheWrite', label: '缓存写入', value: pt.cacheWriteTokens, color: TOKEN_KIND_COLORS.cacheWrite },
        { key: 'output', label: '输出(含推理)', value: pt.outputTokens, color: TOKEN_KIND_COLORS.output },
      ].filter((seg) => seg.value > 0);
    },
    [stackMode],
  );

  const activeStackLegend = useMemo(() => {
    if (!data || stackMode === 'token_kind') return [];
    const sums = new Map<string, number>();
    for (const pt of data.series) {
      const map = stackMode === 'harness' ? pt.byHarness : pt.byOrchestration;
      for (const [k, v] of Object.entries(map)) {
        if (v > 0) {
          sums.set(k, (sums.get(k) ?? 0) + v);
        }
      }
    }
    return Array.from(sums.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k, value]) => ({
        key: k,
        label: stackMode === 'harness' ? k : (ORCHESTRATION_LABELS[k] ?? k),
        value,
        color:
          stackMode === 'harness'
            ? (HARNESS_COLORS[k] ?? 'var(--chart-s7)')
            : (ORCH_COLORS[k] ?? 'var(--chart-s7)'),
      }));
  }, [data, stackMode]);

  const handleBreakdownTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, current: BreakdownTab) => {
    const idx = BREAKDOWN_TAB_ORDER.indexOf(current);
    if (idx < 0) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % BREAKDOWN_TAB_ORDER.length;
    } else if (e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + BREAKDOWN_TAB_ORDER.length) % BREAKDOWN_TAB_ORDER.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = BREAKDOWN_TAB_ORDER.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextKey = BREAKDOWN_TAB_ORDER[nextIdx]!;
      setActiveTab(nextKey);
      tabRefs.current[nextKey]?.focus();
    }
  };

  const hasCustomDateFilter = period === 'custom';
  const hasActiveFilters = Boolean(
    projectId || hostId || harness || billingFilter || orchestrationSource || hasCustomDateFilter,
  );
  const activeChannelCount = data?.byChannel.length ?? 0;

  return (
    <div className="cc-usage-shell">
      {/* Header & Compact Filter Toolbar */}
      <div className="cc-usage-topbar">
        {!embedded && (
          <div className="cc-usage-head-row">
            <div className="cc-usage-heading">
              <h1 className="cc-usage-title">Token 多维用量统计</h1>
              <p className="cc-usage-sub">
                五维 Token 解构（未缓存 / 缓存命中 / 缓存写入 / 输出 / 推理）· 实付 BYOK 与官方订阅双轨核价
              </p>
            </div>
            <div className="cc-usage-actions">
              {onOpenSubscriptionBoard && (
                <Button type="button" size="sm" variant="primary" onClick={onOpenSubscriptionBoard}>
                  <ZapIcon size={12} />
                  <span>5h / 周订阅额度</span>
                </Button>
              )}
              <button
                ref={pricingToggleBtnRef}
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={pricingOpen && pricingBusy}
                onClick={() => {
                  if (pricingOpen && pricingBusyRef.current) return;
                  setPricingOpen((v) => !v);
                }}
                aria-expanded={pricingOpen}
              >
                <SlidersIcon size={13} />
                <span>单价配置</span>
              </button>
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

        <div className="cc-usage-filter-bar" role="region" aria-label="用量筛选条件">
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
                onClick={() => {
                  if (val === 'custom') {
                    if (!customFrom && !customTo) {
                      const def = buildDefaultCustomDateRange(period);
                      setCustomFrom(def.from);
                      setCustomTo(def.to);
                    } else if (!customFrom && customTo) {
                      setCustomFrom(customTo);
                    } else if (customFrom && !customTo) {
                      const today = formatLocalDateInput(new Date());
                      setCustomTo(customFrom > today ? customFrom : today);
                    }
                  }
                  setPeriod(val);
                }}
              >
                {lbl}
              </button>
            ))}
          </div>

          {period === 'custom' && (
            <div className="cc-usage-date-range">
              <input
                type="date"
                aria-label="开始日期"
                aria-invalid={isCustomMissingStart || isCustomReversed || undefined}
                max={customTo || undefined}
                className="cc-input cc-usage-date-input"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
              <span>至</span>
              <input
                type="date"
                aria-label="结束日期"
                aria-invalid={isCustomReversed || undefined}
                min={customFrom || undefined}
                className="cc-input cc-usage-date-input"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
              {isCustomReversed && (
                <span className="cc-usage-date-alert" role="alert">
                  <span>起止日期反序</span>
                  <button
                    type="button"
                    className="cc-mini-btn cc-usage-date-fix-btn"
                    onClick={() => {
                      setCustomFrom(customTo);
                      setCustomTo(customFrom);
                    }}
                  >
                    一键互换
                  </button>
                </span>
              )}
              {isCustomMissingStart && (
                <span className="cc-usage-date-alert" role="status">
                  <span>请选择开始日期</span>
                  <button
                    type="button"
                    className="cc-mini-btn cc-usage-date-fix-btn"
                    onClick={() => {
                      const def = buildDefaultCustomDateRange('30');
                      setCustomFrom(def.from);
                      if (!customTo || def.from > customTo) {
                        setCustomTo(def.to);
                      }
                    }}
                  >
                    填入近 30 天
                  </button>
                </span>
              )}
            </div>
          )}

          <StudioSelect
            ariaLabel="聚合粒度"
            className="v4-kanban-select cc-usage-filter-select"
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
            ariaLabel="按项目筛选"
            className="v4-kanban-select cc-usage-filter-select"
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: '', label: '全部项目' },
              ...projects.map((p) => ({ value: p.id, label: p.name })),
            ]}
          />

          {hosts.length > 0 && (
            <StudioSelect
              ariaLabel="按宿主机筛选"
              className="v4-kanban-select cc-usage-filter-select"
              value={hostId}
              onChange={setHostId}
              options={[
                { value: '', label: '全部主机' },
                ...hosts.filter((h) => !h.revokedAt).map((h) => ({ value: h.id, label: h.name })),
              ]}
            />
          )}

          <StudioSelect
            ariaLabel="按引擎筛选"
            className="v4-kanban-select cc-usage-filter-select"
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
            ariaLabel="按计费渠道筛选"
            className="v4-kanban-select cc-usage-filter-select"
            value={billingFilter}
            onChange={setBillingFilter}
            options={channelFilterOptions}
          />

          <StudioSelect
            ariaLabel="按编排来源筛选"
            className="v4-kanban-select cc-usage-filter-select"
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
              variant="ghost"
              onClick={() => {
                setProjectId('');
                setHostId('');
                setHarness('');
                setBillingFilter('');
                setOrchestrationSource('');
                if (period === 'custom') {
                  setPeriod('30');
                }
                setCustomFrom('');
                setCustomTo('');
              }}
            >
              重置筛选
            </Button>
          )}

          {filtering && (
            <span className="cc-usage-filtering-pill" role="status" aria-live="polite">
              <span className="cc-btn-spinner" aria-hidden="true" />
              <span>更新筛选中…</span>
            </span>
          )}

          {embedded && (
            <div className="cc-usage-actions" style={{ marginLeft: 'auto' }}>
              <button
                ref={pricingToggleBtnRef}
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={pricingOpen && pricingBusy}
                aria-expanded={pricingOpen}
                onClick={() => {
                  if (pricingOpen && pricingBusyRef.current) return;
                  setPricingOpen((v) => !v);
                }}
              >
                <SlidersIcon size={12} />
                <span>单价</span>
              </button>
              <Button type="button" size="sm" disabled={!data} onClick={handleExportCsv}>
                <span>CSV</span>
              </Button>
              <Button type="button" size="sm" disabled={!data} onClick={handleExportJson}>
                <span>JSON</span>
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
        <div
          ref={pricingPanelRef}
          className="cc-usage-pricing-panel"
          data-escape-trap={pricingOpen ? 'true' : undefined}
        >
          <Card
            title="模型单价与订阅折算配置 ($ USD / 1M Tokens)"
            subtitle="自定义规则优先于渠道与内置公开参考价，保存后立即重算全部历史与当前统计"
            action={
              <button
                type="button"
                className="cc-mini-btn"
                aria-label="关闭单价配置"
                disabled={pricingBusy}
                onClick={() => {
                  if (pricingBusyRef.current) return;
                  deletePricingConfirm.disarm();
                  setPricingOpen(false);
                  restorePricingTriggerFocus();
                }}
              >
                <CloseIcon size={12} />
              </button>
            }
          >
            {pricingNotice && (
              <Banner
                tone={pricingNotice.tone}
                onDismiss={() => setPricingNotice(null)}
                action={
                  pricingNotice.retryable ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={pricingBusy}
                      onClick={() => void loadPricing()}
                    >
                      重试
                    </Button>
                  ) : undefined
                }
              >
                {pricingNotice.text}
              </Banner>
            )}
            <form
              className="cc-usage-pricing-grid"
              noValidate
              onKeyDown={(e) => {
                if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                  e.preventDefault();
                }
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSavePricingOverride();
              }}
            >
              <label className="cc-usage-pricing-field">
                模型 ID / 前缀 *
                <input
                  className="cc-input"
                  placeholder="如 gpt-6.2-sol"
                  value={pricingPattern}
                  onChange={(e) => setPricingPattern(e.target.value)}
                />
              </label>
              <label className="cc-usage-pricing-field">
                显示名
                <input
                  className="cc-input"
                  placeholder="选填"
                  value={pricingDisplayName}
                  onChange={(e) => setPricingDisplayName(e.target.value)}
                />
              </label>
              <label className="cc-usage-pricing-field">
                输入 ($/1M) *
                <input
                  className="cc-input mono"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="2.5"
                  value={pricingInput}
                  onChange={(e) => setPricingInput(e.target.value)}
                />
              </label>
              <label className="cc-usage-pricing-field">
                缓存写 ($/1M)
                <input
                  className="cc-input mono"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="默认 1.25x"
                  value={pricingCacheWrite}
                  onChange={(e) => setPricingCacheWrite(e.target.value)}
                />
              </label>
              <label className="cc-usage-pricing-field">
                缓存读 ($/1M)
                <input
                  className="cc-input mono"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="默认 0.1x"
                  value={pricingCacheRead}
                  onChange={(e) => setPricingCacheRead(e.target.value)}
                />
              </label>
              <label className="cc-usage-pricing-field">
                输出 ($/1M) *
                <input
                  className="cc-input mono"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="10.0"
                  value={pricingOutput}
                  onChange={(e) => setPricingOutput(e.target.value)}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={pricingBusy}
              >
                保存单价
              </Button>
            </form>

            {pricingCatalog && pricingCatalog.overrides.length > 0 && (
              <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dim)' }}>已生效的自定义覆盖</div>
                {pricingCatalog.overrides.map((ov) => {
                  const isArmed = deletePricingConfirm.armedKey === ov.id;
                  return (
                    <div key={ov.id} className="cc-usage-pricing-row">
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
                        className={`cc-mini-btn${isArmed ? ' cc-usage-danger-armed' : ''}`}
                        disabled={pricingBusy}
                        onClick={() =>
                          deletePricingConfirm.trigger(ov.id, () => void handleDeletePricingOverride(ov.id))
                        }
                      >
                        {isArmed ? '确认删除？' : '删除'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {pricingCatalog && (
              <details style={{ marginTop: 10 }}>
                <summary style={{ fontSize: 11.5, color: 'var(--dim)', cursor: 'pointer' }}>
                  查看内置公开 API 参考价表 ({pricingCatalog.publicPresets.length} 组主流模型)
                </summary>
                <div style={{ display: 'grid', gap: 4, marginTop: 6, fontSize: 11.5 }}>
                  {pricingCatalog.publicPresets.map((p) => (
                    <div key={p.pattern} className="cc-usage-pricing-row">
                      <span>
                        <strong>{p.displayName}</strong>{' '}
                        <span className="mono" style={{ color: 'var(--dim)' }}>
                          ({p.pattern})
                        </span>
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
        </div>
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
        <div className={`cc-usage-content${filtering ? ' is-filtering' : ''}`} aria-busy={filtering || undefined}>
          {/* 4-Card Balanced KPI Grid (Zero Orphan Card on Desktop & Tablet) */}
          <div className="cc-usage-kpi-grid" aria-label="核心用量指标">
            <div className="cc-usage-kpi-card">
              <div className="cc-usage-kpi-top">
                <span className="cc-usage-kpi-eyebrow">总消耗 Token</span>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                  {data.totals.tasks} 会话 · {data.totals.turns} 轮
                </span>
              </div>
              <strong className="cc-usage-kpi-val mono">{fmtCompactTokens(data.totals.totalTokens)}</strong>
              <div className="cc-usage-kpi-meta mono">
                <span>精确 {data.totals.totalTokens.toLocaleString()}</span>
                <span>均 {fmtCompactTokens(data.totals.avgTokensPerTurn)}/轮</span>
              </div>
            </div>

            <div className="cc-usage-kpi-card">
              <div className="cc-usage-kpi-top">
                <span className="cc-usage-kpi-eyebrow">提示词缓存命中率</span>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--green)' }}>
                  缓读 {fmtCompactTokens(data.totals.cacheReadTokens)}
                </span>
              </div>
              <strong className="cc-usage-kpi-val is-green mono">{data.totals.cacheHitRate.toFixed(1)}%</strong>
              <div className="cc-usage-kpi-meter" aria-hidden="true">
                <div
                  className="cc-usage-kpi-meter-fill"
                  style={{ width: `${Math.min(100, Math.max(0, data.totals.cacheHitRate))}%` }}
                />
              </div>
              <div className="cc-usage-kpi-meta mono">
                <span>未缓 {fmtCompactTokens(data.totals.uncachedInputTokens)}</span>
                <span>缓写 {fmtCompactTokens(data.totals.cacheWriteTokens)}</span>
              </div>
            </div>

            <div className="cc-usage-kpi-card">
              <div className="cc-usage-kpi-top">
                <span className="cc-usage-kpi-eyebrow">实付 API 费用 (BYOK)</span>
                <Badge tone="blue">API 实付</Badge>
              </div>
              <strong className="cc-usage-kpi-val is-blue mono">{fmtUsd(data.totals.actualCostUsd)}</strong>
              <div className="cc-usage-kpi-meta">
                <span>自定义 API 渠道实付账单</span>
                <span className="mono">{data.byChannel.filter((c) => c.billingKind === 'byok_api').length} 渠道</span>
              </div>
            </div>

            <div className="cc-usage-kpi-card">
              <div className="cc-usage-kpi-top">
                <span className="cc-usage-kpi-eyebrow">官方订阅等价价值</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    color: data.totals.rateLimits > 0 ? 'var(--amber)' : 'var(--quiet)',
                  }}
                >
                  限流 {data.totals.rateLimits}
                </span>
              </div>
              <strong className="cc-usage-kpi-val is-purple mono">
                {fmtUsd(data.totals.subscriptionEquivalentUsd)}
              </strong>
              <div className="cc-usage-kpi-meta">
                <span>订阅制按公开 API 单价折算</span>
                <span className="mono">{data.totals.sessions} 子会话</span>
              </div>
            </div>
          </div>

          {/* 5-Part Token Proportion Bar & Stacked Time-Series Chart */}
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
                    aria-pressed={stackMode === 'token_kind'}
                    className={stackMode === 'token_kind' ? 'active' : ''}
                    onClick={() => setStackMode('token_kind')}
                  >
                    按 Token 构成
                  </button>
                  <button
                    type="button"
                    aria-pressed={stackMode === 'harness'}
                    className={stackMode === 'harness' ? 'active' : ''}
                    onClick={() => setStackMode('harness')}
                  >
                    按执行引擎
                  </button>
                  <button
                    type="button"
                    aria-pressed={stackMode === 'orchestration'}
                    className={stackMode === 'orchestration' ? 'active' : ''}
                    onClick={() => setStackMode('orchestration')}
                  >
                    按编排来源
                  </button>
                </div>
              </div>
            }
          >
            {data.totals.totalTokens > 0 && (
              <div className="cc-usage-prop-wrap">
                <div className="cc-usage-prop-track" aria-label="Token 五维占比条">
                  {[
                    { k: 'cr', v: data.totals.cacheReadTokens, c: TOKEN_KIND_COLORS.cacheRead },
                    { k: 'ui', v: data.totals.uncachedInputTokens, c: TOKEN_KIND_COLORS.uncachedInput },
                    { k: 'cw', v: data.totals.cacheWriteTokens, c: TOKEN_KIND_COLORS.cacheWrite },
                    { k: 'out', v: data.totals.outputTokens, c: TOKEN_KIND_COLORS.output },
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
                <div className="cc-usage-legend mono">
                  <span className="cc-usage-legend-item">
                    <i className="cc-usage-swatch" style={{ background: TOKEN_KIND_COLORS.cacheRead }} />
                    缓存命中 {fmtCompactTokens(data.totals.cacheReadTokens)}
                  </span>
                  <span className="cc-usage-legend-item">
                    <i className="cc-usage-swatch" style={{ background: TOKEN_KIND_COLORS.uncachedInput }} />
                    未缓存输入 {fmtCompactTokens(data.totals.uncachedInputTokens)}
                  </span>
                  <span className="cc-usage-legend-item">
                    <i className="cc-usage-swatch" style={{ background: TOKEN_KIND_COLORS.cacheWrite }} />
                    缓存写入 {fmtCompactTokens(data.totals.cacheWriteTokens)}
                  </span>
                  <span className="cc-usage-legend-item">
                    <i className="cc-usage-swatch" style={{ background: TOKEN_KIND_COLORS.output }} />
                    总输出 {fmtCompactTokens(data.totals.outputTokens)}
                    {data.totals.reasoningTokens > 0
                      ? `（含推理 ${fmtCompactTokens(data.totals.reasoningTokens)}）`
                      : ''}
                  </span>
                </div>
              </div>
            )}

            {data.series.length > 0 ? (
              <div style={{ display: 'grid', gap: 9 }}>
                {stackMode !== 'token_kind' && activeStackLegend.length > 0 && (
                  <div className="cc-usage-legend cc-usage-stack-legend mono" aria-label="堆叠序列图例">
                    {activeStackLegend.map((item) => (
                      <span key={item.key} className="cc-usage-legend-item">
                        <i className="cc-usage-swatch" style={{ background: item.color }} />
                        {item.label} {fmtCompactTokens(item.value)}
                      </span>
                    ))}
                  </div>
                )}

                <div
                  role="group"
                  aria-label="Token 消耗时间趋势图"
                  className={`cc-usage-bars-stage ${data.series.length > 24 ? 'is-dense' : ''}`}
                >
                  {data.series.map((pt) => {
                    const barHeightPct = Math.max(4, Math.round((pt.totalTokens / maxBucketTotal) * 100));
                    const segs = getStackSegments(pt);
                    const isFocused = activePoint?.bucket === pt.bucket;
                    return (
                      <button
                        key={pt.bucket}
                        type="button"
                        aria-pressed={isFocused}
                        aria-label={`${pt.label}，总计 ${pt.totalTokens.toLocaleString()} tokens，${pt.turns} 轮`}
                        onClick={() => setHoveredBucket(pt.bucket)}
                        onMouseEnter={() => setHoveredBucket(pt.bucket)}
                        onFocus={() => setHoveredBucket(pt.bucket)}
                        className={`cc-usage-bar-col ${isFocused ? 'is-focused' : hoveredBucket ? 'is-dimmed' : ''}`}
                      >
                        <div className="cc-usage-bar-stack" style={{ height: `${barHeightPct}%` }}>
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
                        <span className="cc-usage-bar-label mono">{pt.label}</span>
                      </button>
                    );
                  })}
                </div>

                {activePoint && (
                  <div className="cc-usage-bucket-bar mono" aria-live="polite">
                    <strong style={{ color: 'var(--ink)' }}>{activePoint.label}</strong>
                    <div className="cc-usage-bucket-chips">
                      <span>总计 {fmtCompactTokens(activePoint.totalTokens)}</span>
                      <span>未缓 {fmtCompactTokens(activePoint.uncachedInputTokens)}</span>
                      <span>缓读 {fmtCompactTokens(activePoint.cacheReadTokens)}</span>
                      <span>缓写 {fmtCompactTokens(activePoint.cacheWriteTokens)}</span>
                      <span>输出 {fmtCompactTokens(activePoint.outputTokens)}</span>
                    </div>
                    <span style={{ color: 'var(--text)' }}>
                      {activePoint.turns} 轮 · 实付 {fmtUsd(activePoint.actualCostUsd)} · 等价{' '}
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
          <Card>
            <div className="cc-usage-dim-head">
              <div className="cc-usage-dim-title-row">
                <h2 className="cc-card-title">多维明细下钻</h2>
                <span className="cc-usage-section-note mono">
                  共 {activeChannelCount} 渠道 · {data.byHarness.length} 引擎 · {data.byModel.length} 模型
                </span>
              </div>
              <div className="cc-usage-dim-tabs" role="tablist" aria-label="用量分析维度">
                {(
                  [
                    ['harness_channel', '引擎与渠道', activeChannelCount],
                    ['model_effort', '模型与强度', data.byModel.length],
                    ['project_host', '项目与主机', data.byProject.length],
                    ['orchestration_role', '编排与角色', data.byOrchestration.length],
                    ['top_tasks', `Top 高消耗 (${data.topTasks.length})`, null],
                  ] as Array<[BreakdownTab, string, number | null]>
                ).map(([tabKey, tabLabel, count]) => (
                  <button
                    key={tabKey}
                    ref={(el) => {
                      tabRefs.current[tabKey] = el;
                    }}
                    id={`${tabsBaseId}-tab-${tabKey}`}
                    type="button"
                    role="tab"
                    tabIndex={activeTab === tabKey ? 0 : -1}
                    aria-selected={activeTab === tabKey}
                    aria-controls={`${tabsBaseId}-panel-${tabKey}`}
                    className={`cc-usage-dim-tab ${activeTab === tabKey ? 'active' : ''}`}
                    onClick={() => setActiveTab(tabKey)}
                    onKeyDown={(e) => handleBreakdownTabKeyDown(e, tabKey)}
                  >
                    <span>{tabLabel}</span>
                    {count !== null && <span className="cc-usage-dim-tab-count mono">{count}</span>}
                  </button>
                ))}
              </div>
            </div>

            <div
              role="tabpanel"
              id={`${tabsBaseId}-panel-${activeTab}`}
              aria-labelledby={`${tabsBaseId}-tab-${activeTab}`}
              className="cc-usage-tabpanel"
            >

            {activeTab === 'harness_channel' && (
              <div className="cc-usage-section-stack">
                {/* Channels First so every configured / native / historical channel is immediately visible */}
                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">
                      按计费渠道与订阅账号 ({data.byChannel.length})
                    </span>
                    <span className="cc-usage-section-note">包含全部已配置渠道、本机 CLI 默认通道与历史已删渠道</span>
                  </div>
                  {data.byChannel.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-channel-grid">
                        <span>渠道名称</span>
                        <span>计费类型与载体</span>
                        <span>会话 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>输入 / 缓存 / 输出</span>
                        <span className="cc-usage-cell-right">实付 / 等价</span>
                      </div>
                      {data.byChannel.map((row) => {
                        const badge = resolveChannelTypeBadge(row);
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        const isZero = row.totalTokens <= 0;
                        return (
                          <div
                            key={row.channelId}
                            className={`cc-usage-trow is-channel-grid ${isZero ? 'is-zero' : ''}`}
                          >
                            <div className="cc-usage-ident">
                              <div className="cc-usage-ident-main">
                                <span className="cc-usage-ident-name" title={row.channelName}>
                                  {row.channelName}
                                </span>
                                {row.isDeleted ? (
                                  <Badge tone="default">历史已删</Badge>
                                ) : row.enabled === false ? (
                                  <Badge tone="amber">已停用</Badge>
                                ) : null}
                              </div>
                              {row.providerHint && (
                                <span className="cc-usage-ident-sub mono" title={row.providerHint}>
                                  {row.providerHint}
                                </span>
                              )}
                            </div>

                            <div className="cc-usage-badges-cell">
                              <Badge tone={badge.tone}>{badge.label}</Badge>
                              <HarnessBadge kind={(row.carrierHarness as HarnessKind) || 'codex'} />
                            </div>

                            <div className="mono" style={{ fontSize: 11.5, color: 'var(--text)' }}>
                              {row.sessions} 会话 / {row.turns} 轮
                              {row.rateLimits > 0 && (
                                <div style={{ fontSize: 10.5, color: 'var(--amber)' }}>限流 {row.rateLimits}</div>
                              )}
                            </div>

                            <div className="cc-usage-share-cell">
                              {isZero ? (
                                <span style={{ fontSize: 11.5, color: 'var(--quiet)' }}>本期无消耗</span>
                              ) : (
                                <>
                                  <div className="cc-usage-share-head mono">
                                    <strong style={{ color: 'var(--ink)' }}>{fmtCompactTokens(row.totalTokens)}</strong>
                                    <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{share}%</span>
                                  </div>
                                  <div className="cc-usage-share-track">
                                    <div
                                      className={`cc-usage-share-fill ${row.billingKind === 'byok_api' ? '' : 'is-purple'}`}
                                      style={{ width: `${Math.max(2, share)}%` }}
                                    />
                                  </div>
                                </>
                              )}
                            </div>

                            <div className="cc-usage-sub-metrics mono">
                              {isZero ? (
                                <span>—</span>
                              ) : (
                                <>
                                  <span>In {fmtCompactTokens(row.inputTokens)}</span>
                                  <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                                  <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                                </>
                              )}
                            </div>

                            <div className="cc-usage-cost-stack mono">
                              {isZero ? (
                                <span className="cc-usage-cost-zero">$0.00</span>
                              ) : row.billingKind === 'byok_api' ? (
                                <span className="cc-usage-cost-byok">
                                  实付 {fmtUsd(row.actualCostUsd)}
                                </span>
                              ) : (
                                <span className="cc-usage-cost-sub">
                                  等价 {fmtUsd(row.subscriptionEquivalentUsd)}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无计费渠道明细</FieldHint>
                  )}
                </div>

                {/* By Harness */}
                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">按执行引擎 (Harness · {data.byHarness.length})</span>
                    <span className="cc-usage-section-note">汇总官方 CLI 与挂载于该载体引擎的自定义渠道</span>
                  </div>
                  {data.byHarness.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-harness-grid">
                        <span>执行引擎</span>
                        <span>会话 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>五维拆分</span>
                        <span className="cc-usage-cell-right">费用 / 等价</span>
                        <span className="cc-usage-cell-right">限流</span>
                      </div>
                      {data.byHarness.map((row) => {
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        const isZero = row.totalTokens <= 0;
                        return (
                          <div key={row.harness} className={`cc-usage-trow is-harness-grid ${isZero ? 'is-zero' : ''}`}>
                            <div>
                              <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                            </div>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              {row.sessions} 会话 / {row.turns} 轮
                            </span>
                            <div className="cc-usage-share-cell">
                              {isZero ? (
                                <span style={{ fontSize: 11.5, color: 'var(--quiet)' }}>本期无消耗</span>
                              ) : (
                                <>
                                  <div className="cc-usage-share-head mono">
                                    <strong style={{ color: 'var(--ink)' }}>{fmtCompactTokens(row.totalTokens)}</strong>
                                    <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{share}%</span>
                                  </div>
                                  <div className="cc-usage-share-track">
                                    <div
                                      className="cc-usage-share-fill"
                                      style={{
                                        width: `${Math.max(2, share)}%`,
                                        background: HARNESS_COLORS[row.harness] ?? 'var(--chart-s2)',
                                      }}
                                    />
                                  </div>
                                </>
                              )}
                            </div>
                            <div className="cc-usage-sub-metrics mono">
                              {isZero ? (
                                <span>—</span>
                              ) : (
                                <>
                                  <span>未缓 {fmtCompactTokens(row.uncachedInputTokens)}</span>
                                  <span style={{ color: 'var(--green)' }}>
                                    缓读 {fmtCompactTokens(row.cacheReadTokens)} ({row.cacheHitRate.toFixed(0)}%)
                                  </span>
                                  <span>出 {fmtCompactTokens(row.outputTokens)}</span>
                                </>
                              )}
                            </div>
                            <div className="cc-usage-cost-stack mono">
                              {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                            </div>
                            <span
                              className="cc-usage-cell-right mono"
                              style={{ fontSize: 11.5, color: row.rateLimits > 0 ? 'var(--amber)' : 'var(--quiet)' }}
                            >
                              {row.rateLimits}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无执行引擎明细</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'model_effort' && (
              <div className="cc-usage-section-block">
                {data.byModel.length > 0 ? (
                  <div className="cc-usage-table">
                    <div className="cc-usage-thead is-model-grid">
                      <span>模型与推理强度</span>
                      <span>轮次 / 均耗</span>
                      <span>总消耗与占比</span>
                      <span>缓存与思考占比</span>
                      <span className="cc-usage-cell-right">费用 / 等价</span>
                    </div>
                    {data.byModel.map((row) => {
                      const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                      return (
                        <div key={`${row.harness}-${row.model}-${row.effort}`} className="cc-usage-trow is-model-grid">
                          <div className="cc-usage-ident">
                            <div className="cc-usage-ident-main">
                              <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                              <span className="cc-usage-ident-name mono" title={row.model}>
                                {row.model}
                              </span>
                              <Badge tone="default">{row.effort}</Badge>
                            </div>
                          </div>
                          <span className="mono" style={{ fontSize: 11.5 }}>
                            {row.turns} 轮 · 均 {fmtCompactTokens(row.avgTokensPerTurn)}
                          </span>
                          <div className="cc-usage-share-cell">
                            <div className="cc-usage-share-head mono">
                              <strong style={{ color: 'var(--ink)' }}>{fmtCompactTokens(row.totalTokens)}</strong>
                              <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{share}%</span>
                            </div>
                            <div className="cc-usage-share-track">
                              <div className="cc-usage-share-fill" style={{ width: `${Math.max(2, share)}%` }} />
                            </div>
                          </div>
                          <div className="cc-usage-sub-metrics mono">
                            <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                            <span>未缓 {fmtCompactTokens(row.uncachedInputTokens)}</span>
                            <span>出 {fmtCompactTokens(row.outputTokens)}</span>
                            {row.reasoningTokens > 0 && <span>思 {row.reasoningSharePercent.toFixed(0)}%</span>}
                          </div>
                          <div className="cc-usage-cost-stack mono">
                            {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <FieldHint>暂无模型维度数据</FieldHint>
                )}
              </div>
            )}

            {activeTab === 'project_host' && (
              <div className="cc-usage-section-stack">
                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">按代码项目 ({data.byProject.length})</span>
                  </div>
                  {data.byProject.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-entity-grid">
                        <span>项目名称</span>
                        <span>会话 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>输入 / 输出 / 缓存</span>
                        <span className="cc-usage-cell-right">实付 / 等价</span>
                      </div>
                      {data.byProject.map((row) => {
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        return (
                          <div key={row.projectId} className="cc-usage-trow is-entity-grid">
                            <div className="cc-usage-ident">
                              <span className="cc-usage-ident-name">{row.projectName}</span>
                              <span className="cc-usage-ident-sub mono">@{row.hostName}</span>
                            </div>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              {row.tasks} 会话 / {row.turns} 轮
                            </span>
                            <div className="cc-usage-share-cell">
                              <div className="cc-usage-share-head mono">
                                <strong>{fmtCompactTokens(row.totalTokens)}</strong>
                                <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{share}%</span>
                              </div>
                              <div className="cc-usage-share-track">
                                <div className="cc-usage-share-fill is-green" style={{ width: `${Math.max(2, share)}%` }} />
                              </div>
                            </div>
                            <div className="cc-usage-sub-metrics mono">
                              <span>In {fmtCompactTokens(row.inputTokens)}</span>
                              <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                              <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                            </div>
                            <div className="cc-usage-cost-stack mono">
                              {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无项目消耗记录</FieldHint>
                  )}
                </div>

                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">按宿主机 ({data.byHost.length})</span>
                  </div>
                  {data.byHost.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-entity-grid">
                        <span>宿主机</span>
                        <span>会话 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>缓存命中</span>
                        <span className="cc-usage-cell-right">实付 / 等价</span>
                      </div>
                      {data.byHost.map((row) => {
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        return (
                          <div key={row.hostId} className="cc-usage-trow is-entity-grid">
                            <div className="cc-usage-ident-main">
                              <span className="cc-usage-ident-name">{row.hostName}</span>
                              <Badge tone={row.online ? 'green' : 'default'}>{row.online ? '在线' : '离线'}</Badge>
                            </div>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              {row.tasks} 会话 / {row.turns} 轮
                            </span>
                            <div className="cc-usage-share-cell">
                              <div className="cc-usage-share-head mono">
                                <strong>{fmtCompactTokens(row.totalTokens)}</strong>
                                <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{share}%</span>
                              </div>
                              <div className="cc-usage-share-track">
                                <div className="cc-usage-share-fill" style={{ width: `${Math.max(2, share)}%` }} />
                              </div>
                            </div>
                            <div className="cc-usage-sub-metrics mono">
                              <span>缓读 {fmtCompactTokens(row.cacheReadTokens)}</span>
                              <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                            </div>
                            <div className="cc-usage-cost-stack mono">
                              {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无主机消耗记录</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'orchestration_role' && (
              <div className="cc-usage-section-stack">
                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">按编排驱动来源</span>
                    <span className="cc-usage-section-note">监控 Goal Mode / 守护 / 工作流与手动交互 ROI</span>
                  </div>
                  {data.byOrchestration.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-entity-grid">
                        <span>编排来源</span>
                        <span>任务 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>缓存效率</span>
                        <span className="cc-usage-cell-right">实付 / 等价</span>
                      </div>
                      {data.byOrchestration.map((row) => {
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        return (
                          <div key={row.source} className="cc-usage-trow is-entity-grid">
                            <div className="cc-usage-ident-main">
                              <i
                                className="cc-usage-swatch"
                                style={{ background: ORCH_COLORS[row.source] ?? 'var(--chart-s7)' }}
                              />
                              <span className="cc-usage-ident-name">
                                {ORCHESTRATION_LABELS[row.source] ?? row.source}
                              </span>
                            </div>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              {row.tasks} 任务 / {row.turns} 轮
                            </span>
                            <div className="cc-usage-share-cell">
                              <div className="cc-usage-share-head mono">
                                <strong>{fmtCompactTokens(row.totalTokens)}</strong>
                                <span style={{ fontSize: 10.5, color: 'var(--blue)' }}>{share}%</span>
                              </div>
                              <div className="cc-usage-share-track">
                                <div
                                  className="cc-usage-share-fill"
                                  style={{
                                    width: `${Math.max(2, share)}%`,
                                    background: ORCH_COLORS[row.source] ?? 'var(--chart-s2)',
                                  }}
                                />
                              </div>
                            </div>
                            <div className="cc-usage-sub-metrics mono">
                              <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                              <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                            </div>
                            <div className="cc-usage-cost-stack mono">
                              {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无编排来源数据</FieldHint>
                  )}
                </div>

                <div className="cc-usage-section-block">
                  <div className="cc-usage-section-head">
                    <span className="cc-usage-section-title">按会话职责角色</span>
                    <span className="cc-usage-section-note">主执行会话 vs 旁路监督 / 交叉审查 / 团队角色</span>
                  </div>
                  {data.byRole.length > 0 ? (
                    <div className="cc-usage-table">
                      <div className="cc-usage-thead is-entity-grid">
                        <span>职责角色</span>
                        <span>会话 / 轮次</span>
                        <span>总消耗与占比</span>
                        <span>输出规模</span>
                        <span className="cc-usage-cell-right">实付 / 等价</span>
                      </div>
                      {data.byRole.map((row) => {
                        const share = fmtSharePct(row.totalTokens, data.totals.totalTokens);
                        return (
                          <div key={row.role} className="cc-usage-trow is-entity-grid">
                            <span className="cc-usage-ident-name">{ROLE_LABELS[row.role] ?? row.role}</span>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              {row.sessions} 会话 / {row.turns} 轮
                            </span>
                            <div className="cc-usage-share-cell">
                              <div className="cc-usage-share-head mono">
                                <strong>{fmtCompactTokens(row.totalTokens)}</strong>
                                <span style={{ fontSize: 10.5, color: 'var(--purple)' }}>{share}%</span>
                              </div>
                              <div className="cc-usage-share-track">
                                <div className="cc-usage-share-fill is-purple" style={{ width: `${Math.max(2, share)}%` }} />
                              </div>
                            </div>
                            <div className="cc-usage-sub-metrics mono">
                              <span>Out {fmtCompactTokens(row.outputTokens)}</span>
                              <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(1)}%</span>
                            </div>
                            <div className="cc-usage-cost-stack mono">
                              {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <FieldHint>暂无角色分布数据</FieldHint>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'top_tasks' && (
              <div className="cc-usage-section-block">
                {data.topTasks.length > 0 ? (
                  <div className="cc-usage-table">
                    <div className="cc-usage-thead is-top-task-grid">
                      <span>#</span>
                      <span>会话与接力引擎</span>
                      <span>总消耗与轮次</span>
                      <span className="cc-usage-cell-right">费用 / 等价</span>
                      <span className="cc-usage-cell-right">操作</span>
                    </div>
                    {data.topTasks.map((row, idx) => (
                      <div key={row.taskId} className="cc-usage-trow is-top-task-grid">
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--quiet)' }}>
                          #{idx + 1}
                        </span>
                        <div className="cc-usage-ident">
                          <div className="cc-usage-ident-main">
                            <span className="cc-usage-ident-name" title={row.title}>
                              {row.title}
                            </span>
                            <Badge tone="default">
                              {ORCHESTRATION_LABELS[row.orchestrationSource] ?? row.orchestrationSource}
                            </Badge>
                          </div>
                          <div className="cc-usage-ident-sub">
                            <span>{row.projectName}</span>
                            {row.harnesses.map((h) => (
                              <HarnessBadge key={h} kind={(h as HarnessKind) || 'codex'} />
                            ))}
                          </div>
                        </div>
                        <div className="cc-usage-sub-metrics mono">
                          <strong style={{ color: 'var(--ink)' }}>{fmtCompactTokens(row.totalTokens)}</strong>
                          <span>{row.turns} 轮</span>
                          <span style={{ color: 'var(--green)' }}>缓 {row.cacheHitRate.toFixed(0)}%</span>
                        </div>
                        <div className="cc-usage-cost-stack mono">
                          {renderDualTrackCost(row.actualCostUsd, row.subscriptionEquivalentUsd)}
                        </div>
                        <div className="cc-usage-cell-right">
                          <Button type="button" size="sm" onClick={() => onOpenTask(row.taskId)}>
                            打开
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <FieldHint>暂无会话消耗记录</FieldHint>
                )}
              </div>
            )}
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
