import type { HarnessKind } from '@cc-agent/protocol';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import './self-optimize.css';
import './automations-workspace.css';
import {
  approvalsApi,
  automationsApi,
  learningsApi,
  modelChannelsApi,
  modelsApi,
  usageApi,
  type AutomationItem,
  type BacklogDrainMode,
  type CcAgentSelfOptimizationStatus,
  type DistillationExecutorSpec,
  type ExecutorFallbackSlot,
  type ExecutorRotationChainView,
  type FoundationStatus,
  type HostItem,
  type LearningEpisodeItem,
  type LearningItem,
  type LearningRevisionItem,
  type ModelChannelItem,
  type OptimizationFindingSurface,
  type ProjectFeatureDomainItem,
  type ProjectFeatureNodeItem,
  type ProjectItem,
  type ProjectOptimizationFindingItem,
  type ProjectOptimizationFindingsSummaryItem,
  type ProjectOptimizationRunDiffResponse,
  type ProjectOptimizationRunItem,
  type QuotaStateItem,
  type ResidentEvolutionStatus,
  type RoleExecutorOverrides,
  type StoredHarnessCatalogItem,
  type SubscriptionQuotaCardItem,
  type TaskItem,
  type UsageSummaryResponse,
} from '../../lib/api';
import { EvolutionFoundationPanel } from './EvolutionFoundationPanel';
import {
  SchedulesWorkspace,
  type CreateAutomationMode,
  type ScheduleDraft,
} from './SchedulesWorkspace';
import { FeatureModuleExpansionContext } from './FeatureTreePipelinePanels';
import { SelfOptimizeWorkspace } from './selfopt/SelfOptimizeWorkspace';
import { getOptimizationMergeBlock, getOptimizationReviewGates, OptimizationReviewDiffContext } from './selfopt/learningHelpers';
import {
  EMPTY_SELF_OPT_BUSY,
  deriveRunEpicSliceReceipts,
  doesDiffFileMatchEpicSlice,
  formatDateTimeSafe,
  getRotationSlotQuotaPoolKey,
  inspectRotationSlotConflict,
  scrollSecondaryModalBodyToTop,
  type SelfOptBusyScopes,
  type SelfOptSubView,
} from './selfopt/types';
import type { ModelTpsSnapshot } from '../../lib/modelTps';
import { SubscriptionQuotaDashboard } from '../quotas/SubscriptionQuotaDashboard';
import { UsageAnalyticsPage } from '../usage/UsageAnalyticsPage';
import { formatUiError } from '../../lib/uiError';
import { Badge, Banner, Button, StatePanel, StudioSelect } from '../../components/ui/primitives';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';

interface AutomationsUsagePageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  tasks?: TaskItem[];
  quotas?: QuotaStateItem[];
  sessionTpsByTaskId?: Record<string, ModelTpsSnapshot>;
  modelChannels?: ModelChannelItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  initialTab?: 'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize';
  embeddedInSecondaryModal?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onProbeChannelModels?: (channelId: string) => Promise<void>;
  onRefreshChannels?: () => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

type OptimizationDiffRead = {
  loading?: boolean;
  data?: ProjectOptimizationRunDiffResponse;
  error?: string;
  statusError?: string;
};

function getOptimizationDiffBlock(read?: OptimizationDiffRead): string | undefined {
  if (read?.loading) return '正在重读 Diff 或刷新门禁回执。';
  if (read?.error) return read.error;
  if (read?.statusError) return read.statusError;
  const diff = read?.data;
  if (diff?.offlineHost) return '宿主机离线，暂时无法读取沙箱 Diff。';
  if (diff && (diff.cleaned || diff.source === 'snapshot' || diff.source === 'commit' || !diff.files.length)) {
    return '当前缺少可供合入审查的实时沙箱 Diff。';
  }
}

const DEFAULT_CRON_BY_MODE: Record<CreateAutomationMode, string> = {
  task: '0 9 * * *',
  watchdog_task: '*/3 * * * *',
  wake_task: '*/30 * * * *',
  backlog_drain: '30 0 * * *',
};

function parseBacklogDrainSpecClient(
  item: Pick<AutomationItem, 'prompt' | 'drainMode' | 'maxConcurrency'>,
): { mode: 'serial' | 'parallel'; maxConcurrency: number } {
  if (item.drainMode === 'serial') return { mode: 'serial', maxConcurrency: 1 };
  if (item.drainMode === 'parallel') {
    return { mode: 'parallel', maxConcurrency: Math.max(2, Math.min(3, item.maxConcurrency ?? 2)) };
  }
  const m = String(item.prompt ?? '').match(/\[drain:(serial|parallel)(?::(\d+))?\]/i);
  if (m) {
    if (m[1]!.toLowerCase() === 'serial') return { mode: 'serial', maxConcurrency: 1 };
    const c = m[2] ? Number(m[2]) : 2;
    return { mode: 'parallel', maxConcurrency: Math.max(2, Math.min(3, Number.isFinite(c) ? c : 2)) };
  }
  return { mode: 'parallel', maxConcurrency: 2 };
}

function summaryCountForStatus(
  summary: ProjectOptimizationFindingsSummaryItem | null | undefined,
  status: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all',
): number | undefined {
  if (!summary) return undefined;
  if (status === 'open') return summary.open;
  if (status === 'in_progress') return summary.inProgress;
  if (status === 'resolved') return summary.resolved;
  if (status === 'dismissed') return summary.dismissed;
  return summary.total;
}

function readClaimedFindingIdsFromRun(run: ProjectOptimizationRunItem): string[] {
  const report =
    run.gateReport && typeof run.gateReport === 'object'
      ? (run.gateReport as Record<string, unknown>)
      : {};
  const raw = report.claimedFindingIds;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

const FIVE_FIELD_CRON_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

export function isValidFiveFieldCron(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed || trimmed === '@once') return false;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((field, idx) => {
    const [min, max] = FIVE_FIELD_CRON_BOUNDS[idx]!;
    return field.split(',').every((rawPart) => {
      const p = rawPart.trim();
      if (!p) return false;
      if (p === '*') return true;
      const slashParts = p.split('/');
      if (slashParts.length > 2 || !slashParts[0]) return false;
      if (slashParts.length === 2) {
        const stepStr = slashParts[1]!;
        if (!/^[1-9]\d*$/.test(stepStr) || Number(stepStr) <= 0) return false;
      }
      const rangePart = slashParts[0]!;
      if (rangePart === '*') return true;
      if (rangePart.includes('-')) {
        const segs = rangePart.split('-');
        if (segs.length !== 2 || !/^\d+$/.test(segs[0]!) || !/^\d+$/.test(segs[1]!)) return false;
        const lo = Number(segs[0]);
        const hi = Number(segs[1]);
        return lo >= min && hi <= max && lo <= hi;
      }
      if (!/^\d+$/.test(rangePart)) return false;
      const exact = Number(rangePart);
      return exact >= min && exact <= max;
    });
  });
}

export function formatAutomationRunStatus(status: string): string {
  if (status === 'dispatched') return '已派发';
  if (status === 'revived') return '已自动续跑';
  if (status === 'woken') return '已唤醒';
  if (status === 'completed_target') return '目标已完结停用';
  if (status === 'healthy_running') return '健康运行中';
  if (status === 'healthy_waiting_subtasks') return '等待子任务推进中';
  if (status === 'skipped_busy') return '运行中已跳过';
  if (status === 'queued_offline') return '离线排队';
  if (status === 'skipped_offline') return '离线跳过';
  if (status === 'skipped_backoff') return '连续无进展熔断退避';
  if (status === 'skipped_waiting_human') return '等待人工审批跳过';
  if (status === 'skipped_user_interrupted') return '人工中断保护跳过';
  if (status === 'skipped_terminal') return '目标已终态跳过';
  if (status === 'skipped_missing_target') return '目标不存在跳过';
  if (status === 'skipped_empty') return '问题池暂无待修已跳过';
  if (status === 'failed' || status === 'error') return '执行失败';
  return `状态：${status}`;
}

const HARNESS_SUBSCRIPTION_ORDER: HarnessKind[] = ['claude', 'codex', 'antigravity', 'droid', 'dsh'];

const HARNESS_SUBSCRIPTION_LABELS: Record<HarnessKind, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Google Antigravity',
  droid: 'Factory Droid',
  dsh: 'DeepSeek (dsh)',
  pty: 'Terminal',
};

function formatHostOsShort(os?: string | null): string {
  const low = (os ?? '').trim().toLowerCase();
  if (low === 'windows' || low === 'win32') return 'Windows';
  if (low === 'darwin' || low === 'macos') return 'macOS';
  if (low === 'linux') return 'Linux';
  return '';
}

function canonicalRepoSlugFrontend(project: {
  name?: string | null;
  repoPath?: string | null;
}): string {
  const normalize = (raw: string) =>
    raw
      .trim()
      .replace(/\.git$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const byName = normalize(project.name ?? '');
  if (byName) return byName;
  const cleanPath = (project.repoPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalize(cleanPath.slice(cleanPath.lastIndexOf('/') + 1));
}

function parseExecutorSelectValue(
  raw: string,
  fallbackHostId: string | null,
):
  | { kind: 'channel'; channelId: string }
  | { kind: 'native'; hostId: string | null; harness: HarnessKind } {
  if (raw.startsWith('channel:')) {
    return { kind: 'channel', channelId: raw.slice('channel:'.length) };
  }
  if (raw.startsWith('host:')) {
    const marker = '::builtin:';
    const idx = raw.indexOf(marker);
    if (idx > 'host:'.length) {
      const hostId = raw.slice('host:'.length, idx) || fallbackHostId;
      const harness = (raw.slice(idx + marker.length) || 'codex') as HarnessKind;
      return { kind: 'native', hostId, harness };
    }
  }
  return {
    kind: 'native',
    hostId: fallbackHostId,
    harness: (raw.replace(/^builtin:/, '') || 'codex') as HarnessKind,
  };
}

function formatSubscriptionCardQuotaHint(card: SubscriptionQuotaCardItem): string {
  const pools = Array.isArray(card.pools) ? card.pools : [];
  if (pools.length > 1) {
    const parts: string[] = [];
    for (const p of pools) {
      const pct =
        p.window5h?.usedPercent ??
        p.windowWeekly?.usedPercent ??
        p.windowMonthly?.usedPercent ??
        null;
      const shortName =
        p.key === 'gemini-models'
          ? 'Gemini'
          : p.key === 'claude-gpt-models'
            ? 'C·G'
            : p.key === 'standard'
              ? '主池'
              : p.key === 'core'
                ? 'Core'
                : p.label.replace(/模型池$/, '');
      if (p.status === 'exhausted') {
        parts.push(`${shortName} 满`);
      } else if (typeof pct === 'number' && Number.isFinite(pct)) {
        parts.push(`${shortName} ${Math.round(pct)}%`);
      }
    }
    if (parts.length > 0) return parts.join(' / ');
  }
  const tightestPct =
    card.window5h?.usedPercent ?? card.windowWeekly?.usedPercent ?? null;
  if (card.window5h?.status === 'exhausted' || card.windowWeekly?.status === 'exhausted') {
    return '已耗尽 100%';
  }
  if (typeof tightestPct === 'number' && Number.isFinite(tightestPct)) {
    return `已用 ${Math.round(tightestPct)}%`;
  }
  return '';
}

function formatRawQuotaHint(
  hostId: string | null,
  harness: string,
  quotas: ReadonlyArray<QuotaStateItem>,
  channelId: string | null,
): string {
  if (channelId) {
    const q = quotas.find((r) => r.modelKey === `channel:${channelId}`);
    if (!q) return '';
    if (q.status === 'exhausted') return '已耗尽 100%';
    if (typeof q.usedPercent === 'number' && Number.isFinite(q.usedPercent)) {
      return `已用 ${Math.round(q.usedPercent)}%`;
    }
    return '';
  }
  if (!hostId) return '';
  if (harness === 'antigravity') {
    const agRows = quotas.filter((r) => r.hostId === hostId && r.harness === 'antigravity');
    const parts: string[] = [];
    const gem = agRows.find((r) => r.modelKey === 'gemini-models');
    const cg = agRows.find((r) => r.modelKey === 'claude-gpt-models');
    if (gem && (gem.status === 'exhausted' || typeof gem.usedPercent === 'number')) {
      parts.push(
        gem.status === 'exhausted' ? 'Gemini 满' : `Gemini ${Math.round(gem.usedPercent ?? 0)}%`,
      );
    }
    if (cg && (cg.status === 'exhausted' || typeof cg.usedPercent === 'number')) {
      parts.push(
        cg.status === 'exhausted' ? 'C·G 满' : `C·G ${Math.round(cg.usedPercent ?? 0)}%`,
      );
    }
    if (parts.length > 0) return parts.join(' / ');
  }
  const rows = quotas.filter(
    (r) => r.hostId === hostId && r.harness === harness && !r.modelKey.startsWith('channel:'),
  );
  if (rows.length === 0) return '';
  const worst = rows.reduce((a, b) =>
    (b.usedPercent ?? (b.status === 'exhausted' ? 100 : -1)) >
    (a.usedPercent ?? (a.status === 'exhausted' ? 100 : -1))
      ? b
      : a,
  );
  if (worst.status === 'exhausted') return '已耗尽 100%';
  if (typeof worst.usedPercent === 'number' && Number.isFinite(worst.usedPercent)) {
    return `已用 ${Math.round(worst.usedPercent)}%`;
  }
  return '';
}

function buildSubscriptionSelectOptions(params: {
  activeHosts: ReadonlyArray<HostItem>;
  subscriptionCards: ReadonlyArray<SubscriptionQuotaCardItem>;
  catalogs: ReadonlyArray<StoredHarnessCatalogItem>;
  quotas: ReadonlyArray<QuotaStateItem>;
  enabledChannels: ReadonlyArray<ModelChannelItem>;
  currentHostId: string | null;
  currentHarness: HarnessKind;
  currentChannelId: string | null;
  projectHostIdsForRepo?: ReadonlySet<string> | null;
}): {
  usePerHostNative: boolean;
  options: Array<{ value: string; label: string; group: string }>;
} {
  const {
    activeHosts,
    subscriptionCards,
    catalogs,
    quotas,
    enabledChannels,
    currentHostId,
    currentHarness,
    currentChannelId,
    projectHostIdsForRepo,
  } = params;

  if (activeHosts.length === 0 && subscriptionCards.length === 0) {
    return {
      usePerHostNative: false,
      options: [
        { value: 'builtin:codex', label: 'Codex', group: '内置订阅 CLI' },
        { value: 'builtin:claude', label: 'Claude Code', group: '内置订阅 CLI' },
        { value: 'builtin:droid', label: 'Factory Droid', group: '内置订阅 CLI' },
        { value: 'builtin:antigravity', label: 'Antigravity', group: '内置订阅 CLI' },
        { value: 'builtin:dsh', label: 'DeepSeek (dsh)', group: '内置订阅 CLI' },
        ...enabledChannels.map((ch) => ({
          value: `channel:${ch.id}`,
          label: `${ch.name} (${ch.carrierHarness})`,
          group: '自定义模型渠道',
        })),
      ],
    };
  }

  const hostById = new Map(activeHosts.map((h) => [h.id, h]));
  const nativeCardByKey = new Map<string, SubscriptionQuotaCardItem>();
  const channelCardById = new Map<string, SubscriptionQuotaCardItem>();
  const cardHostNameById = new Map<string, string>();
  const hostIdSet = new Set<string>();

  for (const h of activeHosts) hostIdSet.add(h.id);
  for (const card of subscriptionCards) {
    if (card.channelId) {
      channelCardById.set(card.channelId, card);
    } else if (card.hostId) {
      hostIdSet.add(card.hostId);
      nativeCardByKey.set(`${card.hostId}::${card.harness}`, card);
      if (card.hostName) cardHostNameById.set(card.hostId, card.hostName);
    }
  }
  if (currentHostId) hostIdSet.add(currentHostId);

  const orderedHostIds = Array.from(hostIdSet).sort((a, b) => {
    const aCur = a === currentHostId ? 1 : 0;
    const bCur = b === currentHostId ? 1 : 0;
    if (aCur !== bCur) return bCur - aCur;
    const aOn = hostById.get(a)?.online ? 1 : 0;
    const bOn = hostById.get(b)?.online ? 1 : 0;
    if (aOn !== bOn) return bOn - aOn;
    const aName = hostById.get(a)?.name || cardHostNameById.get(a) || a;
    const bName = hostById.get(b)?.name || cardHostNameById.get(b) || b;
    return aName.localeCompare(bName);
  });

  const hasFactorySubChannels = enabledChannels.some(
    (c) => c.wireProtocol === 'factory_subscription',
  );
  const options: Array<{ value: string; label: string; group: string }> = [];

  for (const hid of orderedHostIds) {
    const hostObj = hostById.get(hid);
    const hostName = hostObj?.name || cardHostNameById.get(hid) || hid;
    const osShort = formatHostOsShort(hostObj?.os);
    const groupLabel = `本机原生订阅 · ${hostName}${osShort ? ` (${osShort})` : ''}${hostObj && !hostObj.online ? ' · 离线' : ''}`;
    const missingRepoHint =
      projectHostIdsForRepo && projectHostIdsForRepo.size > 0 && !projectHostIdsForRepo.has(hid)
        ? ' · 未登记本仓'
        : '';

    for (const h of HARNESS_SUBSCRIPTION_ORDER) {
      const card = nativeCardByKey.get(`${hid}::${h}`);
      const hasQuota = quotas.some(
        (q) => q.hostId === hid && q.harness === h && !q.modelKey.startsWith('channel:'),
      );
      const cliEntry = hostObj?.clis?.find((c) => c.kind === h);
      const catEntry = catalogs.find((c) => c.hostId === hid && c.harness === h);
      const isCurrent = !currentChannelId && currentHostId === hid && currentHarness === h;
      const isInstalled = cliEntry ? cliEntry.installed !== false : Boolean(catEntry?.installed);
      const isGhostDroid = h === 'droid' && hasFactorySubChannels && !card && !isCurrent;

      if (!card && !hasQuota && !isCurrent && (!isInstalled || isGhostDroid)) {
        continue;
      }

      const quotaHint = card
        ? formatSubscriptionCardQuotaHint(card)
        : formatRawQuotaHint(hid, h, quotas, null);
      const title = HARNESS_SUBSCRIPTION_LABELS[h] || h;
      options.push({
        value: `host:${hid}::builtin:${h}`,
        label: `${title} · ${hostName}${quotaHint ? ` (${quotaHint})` : ''}${missingRepoHint}`,
        group: groupLabel,
      });
    }
  }

  const factoryChannels = enabledChannels.filter(
    (ch) => ch.wireProtocol === 'factory_subscription',
  );
  const otherChannels = enabledChannels.filter(
    (ch) => ch.wireProtocol !== 'factory_subscription',
  );

  for (const ch of factoryChannels) {
    const card = channelCardById.get(ch.id);
    const quotaHint = card
      ? formatSubscriptionCardQuotaHint(card)
      : formatRawQuotaHint(null, ch.carrierHarness, quotas, ch.id);
    options.push({
      value: `channel:${ch.id}`,
      label: `Factory Droid · ${ch.name}${quotaHint ? ` (${quotaHint})` : ''}`,
      group: '跨主机共享订阅渠道',
    });
  }

  for (const ch of otherChannels) {
    const card = channelCardById.get(ch.id);
    const quotaHint = card
      ? formatSubscriptionCardQuotaHint(card)
      : formatRawQuotaHint(null, ch.carrierHarness, quotas, ch.id);
    options.push({
      value: `channel:${ch.id}`,
      label: `${ch.name} (${ch.carrierHarness})${quotaHint ? ` · ${quotaHint}` : ''}`,
      group: '自定义模型渠道',
    });
  }

  // Ensure the active selection always has a matching option so StudioSelect never blanks out
  const currentVal = currentChannelId
    ? `channel:${currentChannelId}`
    : currentHostId
      ? `host:${currentHostId}::builtin:${currentHarness}`
      : `builtin:${currentHarness}`;
  if (!options.some((o) => o.value === currentVal)) {
    const fallbackHostName = currentHostId
      ? hostById.get(currentHostId)?.name || cardHostNameById.get(currentHostId) || currentHostId
      : null;
    options.unshift({
      value: currentVal,
      label: currentChannelId
        ? `渠道 ${currentChannelId}`
        : `${HARNESS_SUBSCRIPTION_LABELS[currentHarness] || currentHarness}${fallbackHostName ? ` · ${fallbackHostName}` : ''}`,
      group: currentChannelId ? '自定义模型渠道' : '当前已选订阅',
    });
  }

  return { usePerHostNative: true, options };
}

export function AutomationsUsagePage({
  projects,
  hosts = [],
  tasks = [],
  quotas = [],
  sessionTpsByTaskId = {},
  modelChannels = [],
  modelCatalogs = [],
  initialTab = 'schedules',
  embeddedInSecondaryModal = false,
  onDirtyChange,
  onRefreshModels,
  onProbeChannelModels,
  onRefreshChannels,
  onOpenTask,
}: AutomationsUsagePageProps) {
  const [autos, setAutos] = useState<AutomationItem[]>([]);
  const [runs, setRuns] = useState<Array<{ id: string; automationId: string; taskId: string | null; status: string; note: string | null; triggeredAt: string }>>([]);
  const [usage, setUsage] = useState<UsageSummaryResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeTab, setActiveTab] = useState<'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize'>(initialTab);
  const sectionTabIdPrefix = useId();
  const sectionTabRefs = useRef<
    Partial<
      Record<'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize', HTMLButtonElement | null>
    >
  >({});
  const visibleSectionTabs = useMemo<
    Array<'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize'>
  >(
    () =>
      embeddedInSecondaryModal
        ? ['schedules', 'evolution', 'self_optimize']
        : ['schedules', 'subscriptions', 'usage', 'evolution', 'self_optimize'],
    [embeddedInSecondaryModal],
  );
  const [selfOptSubView, setSelfOptSubView] = useState<SelfOptSubView>('overview');
  const [roleDraftDirty, setRoleDraftDirty] = useState(false);
  const [pollErrorCount, setPollErrorCount] = useState(0);
  const [selfOptBusy, setSelfOptBusy] = useState<SelfOptBusyScopes>(EMPTY_SELF_OPT_BUSY);
  const selfOptFetchSeqRef = useRef(0);

  const patchSelfOptBusy = useCallback((patch: Partial<SelfOptBusyScopes>) => {
    setSelfOptBusy((prev) => ({ ...prev, ...patch }));
  }, []);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const handleSelectSectionTab = useCallback(
    (next: 'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize') => {
      setActiveTab(next);
      scrollSecondaryModalBodyToTop();
    },
    [],
  );
  const [learnings, setLearnings] = useState<LearningItem[]>([]);
  const [episodes, setEpisodes] = useState<LearningEpisodeItem[]>([]);
  const [episodeCounts, setEpisodeCounts] = useState<{
    pending: number;
    distilled: number;
    skipped: number;
    total: number;
  }>({ pending: 0, distilled: 0, skipped: 0, total: 0 });
  const [foundationStatus, setFoundationStatus] = useState<FoundationStatus | null>(null);
  const [selfOptStatusRaw, setSelfOptStatusRaw] = useState<CcAgentSelfOptimizationStatus | null>(null);
  const [optSnapshotProjectIdState, setOptSnapshotProjectIdState] = useState<string | null>(null);
  const [optStatusLoading, setOptStatusLoading] = useState(false);
  const [optStatusError, setOptStatusError] = useState<{
    projectId: string;
    message: string;
  } | null>(null);
  const [residentStatus, setResidentStatus] = useState<ResidentEvolutionStatus | null>(null);
  const [selectedOptProjectId, setSelectedOptProjectId] = useState<string>('');
  const selectedOptProjectIdRef = useRef<string>('');
  const optSnapshotProjectId = optSnapshotProjectIdState || selfOptStatusRaw?.project?.id || null;
  const requestedOptProjectId = (selectedOptProjectId || '').trim();
  const optSnapshotMatches = Boolean(
    selfOptStatusRaw &&
      (!requestedOptProjectId ||
        !optSnapshotProjectId ||
        optSnapshotProjectId === requestedOptProjectId),
  );
  const optSelectedError =
    optStatusError &&
    (!requestedOptProjectId || optStatusError.projectId === requestedOptProjectId)
      ? optStatusError
      : null;
  const optProjectAvailable = Boolean(selfOptStatusRaw && optSnapshotMatches && !optSelectedError);
  const selfOptStatus = optProjectAvailable ? selfOptStatusRaw : null;
  const activeOptProjectId = optProjectAvailable
    ? (requestedOptProjectId || optSnapshotProjectId || '').trim()
    : '';
  const [expandedDiffRunId, setExpandedDiffRunId] = useState<string | null>(null);
  const [diffSliceFilterByRunId, setDiffSliceFilterByRunId] = useState<Record<string, string>>({});
  const [diffReadsByRunId, setDiffReadsByRunId] = useState<Record<string, OptimizationDiffRead>>({});
  const diffRequestsRef = useRef(new Set<string>());
  const reviewRefreshesRef = useRef(new Map<string, Promise<boolean>>());
  const loadingDiffRunId = expandedDiffRunId && diffReadsByRunId[expandedDiffRunId]?.loading
    ? expandedDiffRunId
    : null;
  const moduleExpansion = useState<Record<string, Record<string, boolean>>>({});
  const [rejectNoteByRunId, setRejectNoteByRunId] = useState<Record<string, string>>({});
  const [showRejectNoteRunId, setShowRejectNoteRunId] = useState<string | null>(null);
  const [showHistoryRejectNoteRunId, setShowHistoryRejectNoteRunId] = useState<string | null>(null);
  const [findingStatusFilter, setFindingStatusFilter] = useState<
    'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all'
  >('open');
  const [findingSurfaceFilter, setFindingSurfaceFilter] = useState<'all' | OptimizationFindingSurface>('all');
  const [findingsPage, setFindingsPage] = useState<{
    projectId: string;
    status: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all';
    surface: 'all' | OptimizationFindingSurface;
    items: ProjectOptimizationFindingItem[];
    summary: ProjectOptimizationFindingsSummaryItem | null;
    total: number;
    hasMore: boolean;
  } | null>(null);
  const [findingsPageLoading, setFindingsPageLoading] = useState(false);
  const [findingsPageLoadingMore, setFindingsPageLoadingMore] = useState(false);
  const [findingsPageError, setFindingsPageError] = useState<string | null>(null);
  const findingsPageSeqRef = useRef(0);
  const [showAllFindings, setShowAllFindings] = useState(false);
  const [optRunFilter, setOptRunFilter] = useState<'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed'>('all');
  const [showAllOptRuns, setShowAllOptRuns] = useState(false);
  const [revisionsByLearningId, setRevisionsByLearningId] = useState<Record<string, LearningRevisionItem[]>>({});
  const [loadingRevisionsById, setLoadingRevisionsById] = useState<Record<string, boolean>>({});
  const [revisionErrorByLearningId, setRevisionErrorByLearningId] = useState<Record<string, string>>({});
  const loadingRevisionsRef = useRef<Set<string>>(new Set());
  const [fetchedCatalogs, setFetchedCatalogs] = useState<StoredHarnessCatalogItem[]>([]);
  const [fetchedChannels, setFetchedChannels] = useState<ModelChannelItem[]>([]);
  const [subscriptionCards, setSubscriptionCards] = useState<SubscriptionQuotaCardItem[]>([]);
  // System 1: Self-Evolution Foundation independent refinement model state
  const [foundExecMode, setFoundExecMode] = useState<'bind' | 'override'>('bind');
  const [foundHarness, setFoundHarness] = useState<HarnessKind>('codex');
  const [foundChannelId, setFoundChannelId] = useState<string | null>(null);
  const [foundModel, setFoundModel] = useState<string>('gpt-5.4');
  const [foundEffort, setFoundEffort] = useState<string>('high');
  // System 2: CC-AGENT Self-Optimization independent resident optimizer model state
  const [optHostId, setOptHostId] = useState<string | null>(null);
  const [optHarness, setOptHarness] = useState<HarnessKind>('codex');
  const [optChannelId, setOptChannelId] = useState<string | null>(null);
  const [optModel, setOptModel] = useState<string>('gpt-5.4');
  const [optEffort, setOptEffort] = useState<string>('high');
  const [quickFeedback, setQuickFeedback] = useState('');
  const [foundationFilter, setFoundationFilter] = useState<
    'all' | 'proposed' | 'persona_style' | 'expression_defect' | 'defect_guardrail' | 'portable_skill'
  >('all');
  const [selfOptFilter, setSelfOptFilter] = useState<'all' | 'proposed' | 'project_rule' | 'project_skill'>('all');
  const [evolutionBusy, setEvolutionBusy] = useState<string | null>(null);
  const optPrimarySavingRef = useRef(false);
  const createSubmittingRef = useRef(false);
  const anyLearningOpBusy = Boolean(evolutionBusy) || Boolean(selfOptBusy.learningOp);
  const effectiveSelfOptBusy = useMemo<SelfOptBusyScopes>(
    () => ({
      ...selfOptBusy,
      learningOp:
        selfOptBusy.learningOp ?? (evolutionBusy ? `evolution:${evolutionBusy}` : null),
    }),
    [selfOptBusy, evolutionBusy],
  );
  const isInlineExecSaveBusy =
    evolutionBusy === 'update-optimizer-primary' ||
    evolutionBusy === 'update-optimizer-chain' ||
    evolutionBusy === 'update-foundation-primary' ||
    evolutionBusy === 'update-foundation-chain';
  const isGlobalActionBusy = Boolean(evolutionBusy && !isInlineExecSaveBusy);
  const [createOpen, setCreateOpen] = useState(false);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [mode, setMode] = useState<CreateAutomationMode>('task');
  const [drainPreset, setDrainPreset] = useState<'parallel:2' | 'parallel:3' | 'serial:1'>('parallel:2');
  const [targetTaskId, setTargetTaskId] = useState('');
  const [name, setName] = useState('');
  const [triggerKind, setTriggerKind] = useState<'cron' | 'delay'>('cron');
  const [delayMinutes, setDelayMinutes] = useState('15');
  const [cronExpr, setCronExpr] = useState(DEFAULT_CRON_BY_MODE.task);
  const [prompt, setPrompt] = useState('');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [autoModel, setAutoModel] = useState<string>('');
  const [autoEffort, setAutoEffort] = useState<string>('high');
  const [offlinePolicy, setOfflinePolicy] = useState<'queue' | 'skip'>('queue');
  const effectiveCatalogs = fetchedCatalogs.length > 0 ? fetchedCatalogs : modelCatalogs;
  const effectiveChannels = fetchedChannels.length > 0 ? fetchedChannels : modelChannels;
  const enabledChannels = effectiveChannels.filter((c) => c.enabled);
  const channelById = new Map(effectiveChannels.map((c) => [c.id, c]));
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const hostById = useMemo(() => new Map(activeHosts.map((h) => [h.id, h])), [activeHosts]);
  const autoById = useMemo(() => new Map(autos.map((a) => [a.id, a])), [autos]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft | null>(null);
  const [scheduleEditError, setScheduleEditError] = useState<string | null>(null);
  const [savingScheduleId, setSavingScheduleId] = useState<string | null>(null);
  const scheduleSaveInFlight = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const deleteConfirm = useKeyedConfirmArm(3500);
  const archiveConfirm = useKeyedConfirmArm(3500);

  // Auto-disarm stale ConfirmArm timers when leaving tab/subview, starting busy op, or target disappears
  useEffect(() => {
    if (deleteConfirm.armedKey === null) return;
    if (
      activeTab !== 'schedules' ||
      busyKey !== null ||
      !autos.some((a) => a.id === deleteConfirm.armedKey)
    ) {
      deleteConfirm.disarm();
    }
  }, [activeTab, busyKey, autos, deleteConfirm.armedKey, deleteConfirm.disarm]);

  useEffect(() => {
    archiveConfirm.disarm();
  }, [
    activeTab,
    selfOptSubView,
    foundationFilter,
    selfOptFilter,
    selectedOptProjectId,
    archiveConfirm.disarm,
  ]);

  useEffect(() => {
    if (archiveConfirm.armedKey === null) return;
    const matchesActiveScope = (l: LearningItem): boolean =>
      activeTab === 'evolution'
        ? l.scope === 'global'
        : activeTab === 'self_optimize' && selfOptSubView === 'learnings' && l.scope !== 'global';
    if (
      anyLearningOpBusy ||
      !learnings.some(
        (l) => l.status !== 'archived' && matchesActiveScope(l) && l.id === archiveConfirm.armedKey,
      )
    ) {
      archiveConfirm.disarm();
    }
  }, [
    activeTab,
    selfOptSubView,
    anyLearningOpBusy,
    learnings,
    archiveConfirm.armedKey,
    archiveConfirm.disarm,
  ]);

  // Report unsaved self-optimization drafts upward so App.tsx protects modal close / view switch
  const hasUnsavedSelfOptDraft = useMemo(() => {
    if (roleDraftDirty) return true;
    if (quickFeedback.trim().length > 0) return true;
    return Object.values(rejectNoteByRunId).some((v) => v.trim().length > 0);
  }, [roleDraftDirty, quickFeedback, rejectNoteByRunId]);
  const scheduleDirty = Boolean(scheduleDraft && (
    scheduleDraft.cronExpr.trim() !== scheduleDraft.original.cronExpr.trim() ||
    scheduleDraft.prompt.trim() !== scheduleDraft.original.prompt.trim()
  ));

  useEffect(() => {
    onDirtyChange?.(hasUnsavedSelfOptDraft || scheduleDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [hasUnsavedSelfOptDraft, onDirtyChange, scheduleDirty]);

  function requireOptProjectId(): string | null {
    if (!optProjectAvailable || !activeOptProjectId) return null;
    return activeOptProjectId;
  }

  async function refresh(isManual = false, overrideOptProjectId?: string) {
    if (isManual) setRefreshing(true);
    setError(null);
    const selectedBefore = (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim();
    const targetOptPid = (overrideOptProjectId ?? selectedBefore).trim() || undefined;
    const reqSeq = ++selfOptFetchSeqRef.current;
    setOptStatusLoading(true);
    if (!targetOptPid || targetOptPid === selectedBefore) {
      setOptStatusError((prev) =>
        prev && (!targetOptPid || prev.projectId === targetOptPid) ? null : prev,
      );
    }
    const optOutcomePromise = learningsApi
      .getSelfOptimization(targetOptPid)
      .then((data) => ({ ok: true as const, data }))
      .catch((error) => ({ ok: false as const, error }));
    try {
      const [aRes, uRes, lRes, epRes, mRes, chRes, optOutcome, subRes] = await Promise.all([
        automationsApi.list(),
        usageApi.summary(30),
        learningsApi.list({ scope: 'all' }).catch(() => null),
        learningsApi.episodes({ limit: 30 }).catch(() => null),
        modelsApi.list().catch(() => null),
        modelChannelsApi.list().catch(() => null),
        optOutcomePromise,
        typeof usageApi.subscriptions === 'function'
          ? usageApi
              .subscriptions({ tzOffsetMinutes: new Date().getTimezoneOffset() })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      setAutos(aRes.items);
      setRuns(aRes.recentRuns ?? []);
      setUsage(uRes);
      if (lRes) {
        setLearnings(lRes.items ?? []);
        if (lRes.foundation) setFoundationStatus(lRes.foundation);
        setResidentStatus(lRes.resident ?? null);
      }
      const selectedNow = (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim();
      const optStillRelevant =
        reqSeq === selfOptFetchSeqRef.current && selectedNow === selectedBefore;
      if (optStillRelevant) {
        if (optOutcome.ok && optOutcome.data && typeof optOutcome.data === 'object') {
          const soRes = optOutcome.data;
          const responsePid = (soRes.project?.id || targetOptPid || '').trim();
          if (targetOptPid && soRes.project?.id && soRes.project.id !== targetOptPid) {
            setOptStatusError({
              projectId: targetOptPid,
              message: `服务端返回了其他项目的自优化数据（${soRes.project.id}），请重试`,
            });
          } else if (
            targetOptPid &&
            soRes.projectConfig === null &&
            soRes.featureTree === null &&
            soRes.findingsSummary === null &&
            (soRes.optimizationRuns?.length ?? 0) === 0 &&
            (soRes.optimizationFindings?.length ?? 0) === 0
          ) {
            setOptStatusError({
              projectId: targetOptPid,
              message: '加载该项目自优化数据失败（服务端返回空结果），未展示旧项目卡片，请重试。',
            });
          } else {
            if (!selectedOptProjectIdRef.current && !overrideOptProjectId && responsePid) {
              selectedOptProjectIdRef.current = responsePid;
              setSelectedOptProjectId(responsePid);
            }
            setSelfOptStatusRaw(soRes);
            setOptSnapshotProjectIdState(responsePid || targetOptPid || null);
            setOptStatusError((prev) =>
              prev && prev.projectId === (targetOptPid || responsePid) ? null : prev,
            );
            setPollErrorCount(0);
          }
        } else {
          const errorPid = targetOptPid || selectedNow || '__default__';
          setOptStatusError({
            projectId: errorPid,
            message: optOutcome.ok
              ? '加载项目自优化数据失败（服务端返回空响应），未展示旧项目卡片，请重试。'
              : formatUiError(optOutcome.error, '加载项目自优化数据失败'),
          });
        }
      }
      if (epRes) {
        setEpisodes(epRes.items ?? []);
        setEpisodeCounts(epRes.counts ?? { pending: 0, distilled: 0, skipped: 0, total: 0 });
      }
      if (mRes?.items && mRes.items.length > 0) {
        setFetchedCatalogs(mRes.items);
      }
      if (chRes?.items && chRes.items.length > 0) {
        setFetchedChannels(chRes.items);
      }
      if (subRes?.items) {
        setSubscriptionCards(subRes.items);
      }
      setLoadFailed(false);
      if (aRes.items.length === 0) {
        setCreateOpen(true);
      }
    } catch (err) {
      setLoadFailed(true);
      setError(formatUiError(err, '加载自动化与用量数据失败'));
    } finally {
      if (reqSeq === selfOptFetchSeqRef.current) setOptStatusLoading(false);
      setInitialLoading(false);
      if (isManual) setRefreshing(false);
    }
  }

  async function handleSyncLiveModels(opts?: {
    hostId?: string | null;
    channelId?: string | null;
  }) {
    setEvolutionBusy('sync-live-models');
    patchSelfOptBusy({ syncModels: true });
    setError(null);
    setNotice(null);
    try {
      const probeIds = opts?.channelId
        ? [opts.channelId]
        : enabledChannels.map((c) => c.id);
      const [refreshRes, probeResults] = await Promise.all([
        modelsApi.refresh({}).catch(() => null),
        Promise.allSettled(
          probeIds.map((cid) =>
            modelChannelsApi.probe({
              channelId: cid,
              preferredHostId: opts?.hostId ?? undefined,
              verifyInference: false,
            }),
          ),
        ),
      ]);
      const [freshModels, freshChannels, freshSubs] = await Promise.all([
        modelsApi.list().catch(() => null),
        modelChannelsApi.list().catch(() => null),
        typeof usageApi.subscriptions === 'function'
          ? usageApi
              .subscriptions({ tzOffsetMinutes: new Date().getTimezoneOffset() })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (freshModels?.items && freshModels.items.length > 0) {
        setFetchedCatalogs(freshModels.items);
      } else if (refreshRes?.items && refreshRes.items.length > 0) {
        setFetchedCatalogs(refreshRes.items);
      }
      if (freshChannels?.items && freshChannels.items.length > 0) {
        setFetchedChannels(freshChannels.items);
      }
      if (freshSubs?.items) {
        setSubscriptionCards(freshSubs.items);
      }
      if (onRefreshChannels) {
        void onRefreshChannels().catch(() => {});
      } else if (onRefreshModels && !refreshRes) {
        void onRefreshModels(opts?.hostId ?? undefined).catch(() => {});
      }
      if (onProbeChannelModels && opts?.channelId && probeResults.length === 0) {
        void onProbeChannelModels(opts.channelId).catch(() => {});
      }

      const probedOkCount = probeResults.filter(
        (r) => r.status === 'fulfilled' && r.value?.ok,
      ).length;
      const totalCatalogModels = (freshModels?.items ?? refreshRes?.items ?? []).reduce(
        (acc, c) => acc + (Array.isArray(c.models) ? c.models.length : 0),
        0,
      );
      setNotice(
        `已实时同步宿主机与订阅模型目录（宿主机目录共 ${totalCatalogModels} 项${probeIds.length > 0 ? `，已探测 ${probedOkCount}/${probeIds.length} 个订阅渠道` : ''}）`,
      );
    } catch (err) {
      setError(formatUiError(err, '同步实时模型目录失败'));
    } finally {
      setEvolutionBusy(null);
      patchSelfOptBusy({ syncModels: false });
    }
  }

  useEffect(() => {
    selectedOptProjectIdRef.current = selectedOptProjectId;
  }, [selectedOptProjectId]);

  useEffect(() => {
    void refresh(false);
  }, []);

  const optimizationRuns = selfOptStatus?.optimizationRuns ?? [];
  const optimizationFindings = selfOptStatus?.optimizationFindings ?? [];
  const pendingReviewRuns = useMemo(
    () => optimizationRuns.filter((r) => r.status === 'review_ready'),
    [optimizationRuns],
  );
  const pendingApprovalRuns = useMemo(
    () => optimizationRuns.filter((r) => Boolean(r.pendingToolApproval)),
    [optimizationRuns],
  );
  const hasActiveOptRun = useMemo(
    () => optimizationRuns.some((r) => r.status === 'running' || r.status === 'verifying'),
    [optimizationRuns],
  );
  const localFilteredFindings = useMemo(() => {
    return optimizationFindings.filter((f) => {
      if (findingStatusFilter !== 'all' && f.status !== findingStatusFilter) return false;
      if (findingSurfaceFilter !== 'all' && f.surface !== findingSurfaceFilter) return false;
      return true;
    });
  }, [optimizationFindings, findingStatusFilter, findingSurfaceFilter]);
  const findingsPageForCurrent = useMemo(() => {
    if (!findingsPage || !activeOptProjectId) return null;
    if (findingsPage.projectId !== activeOptProjectId) return null;
    if (findingsPage.status !== findingStatusFilter) return null;
    if (findingsPage.surface !== findingSurfaceFilter) return null;
    return findingsPage;
  }, [findingsPage, activeOptProjectId, findingStatusFilter, findingSurfaceFilter]);
  const filteredFindings = findingsPageForCurrent
    ? findingsPageForCurrent.items
    : localFilteredFindings;
  const effectiveOptimizationFindings = findingsPageForCurrent
    ? findingsPageForCurrent.items
    : optimizationFindings;
  const findingsSummary =
    findingsPageForCurrent?.summary ??
    selfOptStatus?.findingsSummary ??
    findingsPage?.summary ??
    null;
  const effectiveSelfOptStatus = useMemo(() => {
    if (!selfOptStatus) return null;
    if (!findingsPageForCurrent?.summary) return selfOptStatus;
    return { ...selfOptStatus, findingsSummary: findingsPageForCurrent.summary };
  }, [selfOptStatus, findingsPageForCurrent]);
  const findingsFilterTotal = (() => {
    if (findingsPageForCurrent) return findingsPageForCurrent.total;
    if (!findingsSummary || findingSurfaceFilter !== 'all') return filteredFindings.length;
    if (findingStatusFilter === 'open') return findingsSummary.open;
    if (findingStatusFilter === 'in_progress') return findingsSummary.inProgress;
    if (findingStatusFilter === 'resolved') return findingsSummary.resolved;
    if (findingStatusFilter === 'dismissed') return findingsSummary.dismissed;
    return findingsSummary.total;
  })();
  const findingsHasMore = findingsPageForCurrent
    ? findingsPageForCurrent.hasMore
    : findingsFilterTotal > filteredFindings.length;

  async function loadFindingsPage(
    pid: string,
    nextStatus: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all',
    nextSurface: 'all' | OptimizationFindingSurface,
    opts?: { append?: boolean; fallbackItems?: ProjectOptimizationFindingItem[] },
  ) {
    if (!pid || typeof learningsApi.listProjectFindings !== 'function') return;
    const seq = ++findingsPageSeqRef.current;
    const existing =
      findingsPage &&
      findingsPage.projectId === pid &&
      findingsPage.status === nextStatus &&
      findingsPage.surface === nextSurface
        ? findingsPage
        : null;
    const appendBase = opts?.append
      ? (existing?.items ?? opts.fallbackItems ?? [])
      : [];
    if (opts?.append) setFindingsPageLoadingMore(true);
    else setFindingsPageLoading(true);
    setFindingsPageError(null);
    try {
      const params: {
        status?: 'open' | 'in_progress' | 'resolved' | 'dismissed';
        surface?: OptimizationFindingSurface;
        limit?: number;
        offset?: number;
      } = {
        limit: Math.min(200, Math.max(80, appendBase.length + 80)),
        offset: appendBase.length,
      };
      if (nextStatus !== 'all') params.status = nextStatus;
      if (nextSurface !== 'all') params.surface = nextSurface;
      const res = (await learningsApi.listProjectFindings(
        pid,
        params as Parameters<typeof learningsApi.listProjectFindings>[1],
      )) as {
        items?: ProjectOptimizationFindingItem[];
        summary?: ProjectOptimizationFindingsSummaryItem;
        total?: number;
        allTotal?: number;
        hasMore?: boolean;
      };
      if (seq !== findingsPageSeqRef.current) return;
      const currentPid = (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim();
      if (currentPid && currentPid !== pid) return;
      const incoming = Array.isArray(res?.items) ? res.items : [];
      let mergedItems = incoming;
      if (opts?.append && appendBase.length > 0) {
        const seen = new Set(appendBase.map((f) => f.id));
        mergedItems = [...appendBase, ...incoming.filter((f) => !seen.has(f.id))];
      }
      const summary =
        res?.summary ??
        existing?.summary ??
        selfOptStatusRaw?.findingsSummary ??
        null;
      const summaryCount = summaryCountForStatus(summary, nextStatus);
      const total =
        typeof res?.total === 'number' && Number.isFinite(res.total)
          ? res.total
          : nextSurface === 'all' && typeof summaryCount === 'number'
            ? summaryCount
            : mergedItems.length;
      const hasMore =
        typeof res?.hasMore === 'boolean'
          ? res.hasMore
          : typeof res?.total === 'number'
            ? mergedItems.length < res.total
            : mergedItems.length < total;
      setFindingsPage({
        projectId: pid,
        status: nextStatus,
        surface: nextSurface,
        items: mergedItems,
        summary,
        total,
        hasMore,
      });
    } catch (err) {
      if (seq !== findingsPageSeqRef.current) return;
      setFindingsPageError(formatUiError(err, '加载问题池筛选结果失败'));
    } finally {
      if (seq === findingsPageSeqRef.current) {
        setFindingsPageLoading(false);
        setFindingsPageLoadingMore(false);
      }
    }
  }

  function handleSelectFindingStatus(
    nextStatus: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all',
  ) {
    setFindingStatusFilter(nextStatus);
    setShowAllFindings(false);
    setFindingsPage(null);
    setFindingsPageError(null);
    const pid = activeOptProjectId;
    if (pid) void loadFindingsPage(pid, nextStatus, findingSurfaceFilter);
  }

  function handleSelectFindingSurface(nextSurface: 'all' | OptimizationFindingSurface) {
    setFindingSurfaceFilter(nextSurface);
    setShowAllFindings(false);
    setFindingsPage(null);
    setFindingsPageError(null);
    const pid = activeOptProjectId;
    if (pid) void loadFindingsPage(pid, findingStatusFilter, nextSurface);
  }

  function handleRetryFindings() {
    const pid = activeOptProjectId;
    if (!pid) return;
    const append = Boolean(findingsPageForCurrent && findingsPageForCurrent.items.length > 0);
    void loadFindingsPage(pid, findingStatusFilter, findingSurfaceFilter, {
      append,
      fallbackItems: filteredFindings,
    });
  }

  function handleLoadMoreFindings() {
    const pid = activeOptProjectId;
    if (!pid) return;
    void loadFindingsPage(pid, findingStatusFilter, findingSurfaceFilter, {
      append: true,
      fallbackItems: filteredFindings,
    });
  }

  function handleSelectOptProject(nextPid: string) {
    const trimmed = nextPid.trim();
    if (!trimmed || trimmed === (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim()) {
      return;
    }
    selectedOptProjectIdRef.current = trimmed;
    setSelectedOptProjectId(trimmed);
    setOptSnapshotProjectIdState((prev) =>
      prev && prev !== trimmed ? prev : prev || '__stale_prev__',
    );
    setOptStatusError(null);
    setOptStatusLoading(true);
    setExpandedDiffRunId(null);
    setShowRejectNoteRunId(null);
    setShowHistoryRejectNoteRunId(null);
    setPollErrorCount(0);
    setShowAllFindings(false);
    setFindingStatusFilter('open');
    setFindingSurfaceFilter('all');
    setFindingsPage(null);
    setFindingsPageError(null);
    findingsPageSeqRef.current++;
    void refresh(false, trimmed);
  }

  const refreshOptimizationSnapshot = useCallback(async (isCurrent: () => boolean = () => true) => {
    const targetPid = (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim();
    const reqSeq = ++selfOptFetchSeqRef.current;
    const snapshot = await learningsApi.getSelfOptimization(targetPid || undefined);
    const selectedNow = (selectedOptProjectIdRef.current || selectedOptProjectId || '').trim();
    if (!isCurrent() || reqSeq !== selfOptFetchSeqRef.current || selectedNow !== targetPid) return false;
    if (!snapshot || (targetPid && snapshot.project?.id && snapshot.project.id !== targetPid)) {
      throw new Error('未收到当前项目的自优化回执');
    }
    setSelfOptStatusRaw(snapshot);
    setOptSnapshotProjectIdState(snapshot.project?.id || targetPid || null);
    setOptStatusError(null);
    setPollErrorCount(0);
    return true;
  }, [selectedOptProjectId]);

  // Bounded live progress polling while an isolated optimization sandbox is running or verifying
  // Uses monotonic selfOptFetchSeqRef + surfaces degraded state after >= 2 consecutive errors
  useEffect(() => {
    if (activeTab !== 'self_optimize' || !hasActiveOptRun || !optProjectAvailable) {
      setPollErrorCount(0);
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (cancelled || inFlight || reviewRefreshesRef.current.has(selectedOptProjectIdRef.current)) return;
      inFlight = true;
      void refreshOptimizationSnapshot(() => !cancelled)
        .catch(() => {
          if (!cancelled) {
            setPollErrorCount((prev) => prev + 1);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTab, hasActiveOptRun, refreshOptimizationSnapshot, optProjectAvailable]);

  async function toggleOptimizationRunDiff(runId: string, forceReload = false) {
    if (!forceReload && expandedDiffRunId === runId) {
      setExpandedDiffRunId(null);
      return;
    }
    setExpandedDiffRunId(runId);
    const previous = diffReadsByRunId[runId];
    const run = optimizationRuns.find((item) => item.id === runId);
    const isReview = run?.status === 'review_ready';
    const pid = selectedOptProjectIdRef.current;
    if (!forceReload && previous?.data && !previous.data.offlineHost && !previous.error &&
        !previous.statusError && (!isReview || !getOptimizationDiffBlock(previous))) return;
    if (diffRequestsRef.current.has(runId)) return;
    diffRequestsRef.current.add(runId);
    setDiffReadsByRunId((prev) => ({ ...prev, [runId]: { loading: true } }));
    let read: OptimizationDiffRead;
    try {
      const diff = await learningsApi.getOptimizationRunDiff(runId);
      if (diff.runId !== runId || (run?.projectId && diff.projectId !== run.projectId)) {
        throw new Error('服务端返回了其他运行的 Diff');
      }
      read = { data: diff };
      if (isReview && !getOptimizationDiffBlock(read)) {
        try {
          if (selectedOptProjectIdRef.current !== pid) {
            read.statusError = '门禁回执刷新未完成，请重试。';
          } else {
            let refreshRequest = reviewRefreshesRef.current.get(pid);
            if (!refreshRequest) {
              refreshRequest = refreshOptimizationSnapshot().finally(() => reviewRefreshesRef.current.delete(pid));
              reviewRefreshesRef.current.set(pid, refreshRequest);
            }
            if (!(await refreshRequest)) read.statusError = '门禁回执刷新未完成，请重试。';
          }
        } catch (err) {
          read.statusError = formatUiError(err, '刷新门禁回执失败');
        }
      }
    } catch (err) {
      read = { error: formatUiError(err, '加载沙箱代码 Diff 失败') };
    } finally {
      diffRequestsRef.current.delete(runId);
    }
    setDiffReadsByRunId((prev) => ({ ...prev, [runId]: read }));
  }

  function focusOptimizationRunDiffSlice(runId: string, sliceId: string) {
    setDiffSliceFilterByRunId((prev) => ({ ...prev, [runId]: sliceId }));
    if (expandedDiffRunId !== runId) {
      void toggleOptimizationRunDiff(runId, true);
    } else if (!diffReadsByRunId[runId]?.data && !diffRequestsRef.current.has(runId)) {
      void toggleOptimizationRunDiff(runId, true);
    }
  }

  async function handleSandboxToolApproval(
    approvalId: string,
    decision: 'allow_once' | 'deny',
    runId: string,
  ) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    patchSelfOptBusy({ toolApproval: `${runId}:${decision}` });
    setError(null);
    setNotice(null);
    try {
      await approvalsApi.decide(approvalId, decision);
      setNotice(
        decision === 'allow_once'
          ? '已批准隔离沙箱继续执行该工具命令，本页将自动同步最新进度'
          : '已拒绝该工具权限请求，沙箱会话已收到反馈',
      );
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '处理沙箱工具权限审批失败'));
    } finally {
      patchSelfOptBusy({ toolApproval: null });
    }
  }

  async function handleRunFeatureTree(opts?: {
    node?: ProjectFeatureNodeItem;
    domain?: ProjectFeatureDomainItem;
  }) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    const busyId = opts?.node
      ? `feature-node:${opts.node.nodeKey}`
      : opts?.domain
        ? `feature-domain:${opts.domain.domainKey}`
        : 'feature-tree-auto';
    patchSelfOptBusy({ sandboxRun: busyId });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.runFeatureTreeOptimization(pid, {
        ...(opts?.node ? { nodeKey: opts.node.nodeKey } : {}),
        ...(opts?.domain ? { domainKey: opts.domain.domainKey } : {}),
      });
      const targetLabel =
        res.run.featureNodeTitle ||
        opts?.node?.title ||
        opts?.domain?.domainTitle ||
        '功能树冷区推荐节点';
      const claimedIds = readClaimedFindingIdsFromRun(res.run);
      const wasExisting = optimizationRuns.some((r) => r.id === res.run.id);
      setNotice(
        wasExisting
          ? `已有 6 角色流水线运行 ${res.run.id}（${res.run.status} · 目标「${targetLabel}」）正在执行，未重复启动${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项（${claimedIds.join(', ')}）` : ''}`
          : `已启动 6 角色多 Agent 流水线 ${res.run.id} · 目标「${targetLabel}」（分支 ${res.run.branchName || res.run.id}${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项（${claimedIds.join(', ')}）` : ''} · ① 扫描中，健康将秒停并置入冷却期）`,
      );
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '启动功能树 6 角色自优化流水线失败'));
    } finally {
      patchSelfOptBusy({ sandboxRun: null });
    }
  }

  async function handleSyncFeatureTree() {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    patchSelfOptBusy({ sandboxRun: 'sync-feature-tree' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.syncProjectFeatureTree(pid);
      setNotice(
        `已同步项目功能树（${res.featureTree.summary.totalDomains} 大域 · ${res.featureTree.summary.totalNodes} 节点 · 覆盖率 ${res.featureTree.summary.coveragePercent}%）`,
      );
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '同步项目功能树失败'));
    } finally {
      patchSelfOptBusy({ sandboxRun: null });
    }
  }

  async function handleSaveRoleExecutors(next: RoleExecutorOverrides) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    patchSelfOptBusy({ roleExecutors: true });
    setError(null);
    setNotice(null);
    try {
      const normalized = Object.fromEntries(
        Object.entries(next).map(([role, slot]) => [
          role,
          slot
            ? {
                hostId: slot.hostId ?? null,
                harness: slot.harness,
                channelId: slot.channelId ?? null,
                model: slot.model,
                effort: slot.effort || 'high',
              }
            : null,
        ]),
      ) as Partial<
        Record<
          keyof RoleExecutorOverrides,
          { hostId?: string | null; harness: HarnessKind; channelId?: string | null; model: string; effort?: string } | null
        >
      >;
      await learningsApi.upsertProjectOptimizer(pid, { roleExecutors: normalized });
      setRoleDraftDirty(false);
      const customCount = Object.values(normalized).filter((v) => Boolean(v?.model)).length;
      setNotice(
        customCount > 0
          ? `已保存 6 角色独立模型分配（已自定义 ${customCount}/6 角色，未指定角色继续继承主/备轮转链并在 429 时自动兜底）`
          : '已恢复全部 6 个角色继承自优化主模型与轮转备选链',
      );
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '保存 6 角色模型配置失败'));
    } finally {
      patchSelfOptBusy({ roleExecutors: false });
    }
  }

  async function handleTriggerBroadDiscovery() {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    patchSelfOptBusy({ sandboxRun: 'broad-discovery' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.discoverProjectFindings(pid);
      const wasExisting = optimizationRuns.some((r) => r.id === res.run.id);
      setNotice(
        wasExisting
          ? `已有自优化运行 ${res.run.id}（${res.run.status} · 分支 ${res.run.branchName || res.run.id}）正在执行，未重复启动全仓扫描`
          : `已启动全仓深度广度扫描 ${res.run.id}（只读模式 · ${res.run.harness}/${res.run.model}），完成后将把界面/交互、Cloud、Host 与边界发现批量写入「功能树与问题池」`,
      );
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '启动全仓深度扫描入池失败'));
    } finally {
      patchSelfOptBusy({ sandboxRun: null });
    }
  }

  async function handleRepairFindings(findingIds: string[], auditDimensionSlug?: string | null) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    if (findingIds.length === 0) return;
    patchSelfOptBusy({ sandboxRun: `repair-finding:${findingIds[0]}` });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.triggerProjectOptimizationRun(pid, {
        findingIds,
        ...(auditDimensionSlug ? { auditDimensionSlug } : {}),
      });
      const claimedIds = readClaimedFindingIdsFromRun(res.run);
      const runIdentity = res.run.branchName || res.run.id;
      const missingRequested = findingIds.filter((id) => !claimedIds.includes(id));
      const receiptError =
        claimedIds.length === 0 || missingRequested.length > 0
          ? `运行 ${runIdentity}（${res.run.id} · ${res.run.status}）实际认领 ${claimedIds.length} 项${claimedIds.length > 0 ? `：${claimedIds.join(', ')}` : ''}，本次未重复认领所选问题（可能已有活动运行或条目已被认领/关闭）。`
          : null;
      const receiptNotice = receiptError
        ? null
        : res.run.disposalPolicy === 'review_card'
          ? `已认领 ${claimedIds.length} 项问题（${claimedIds.join(', ')}）启动隔离沙箱 ${res.run.id}/${runIdentity}，通过四重门禁后将生成可视化 Diff 预览确认卡`
          : `已认领 ${claimedIds.length} 项问题（${claimedIds.join(', ')}）启动隔离沙箱 ${res.run.id}/${runIdentity}，四重门禁全绿后自动合入`;
      await refresh(false, pid);
      if (receiptError) setError(receiptError);
      else if (receiptNotice) setNotice(receiptNotice);
    } catch (err) {
      setError(formatUiError(err, '启动问题池定向沙箱修复失败'));
    } finally {
      patchSelfOptBusy({ sandboxRun: null });
    }
  }

  async function handleUpdateFindingStatus(
    finding: ProjectOptimizationFindingItem,
    nextStatus: 'open' | 'dismissed',
  ) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    patchSelfOptBusy({ findingOp: finding.id });
    setError(null);
    setNotice(null);
    try {
      await learningsApi.updateOptimizationFinding(finding.id, nextStatus);
      setNotice(nextStatus === 'dismissed' ? `已忽略问题「${finding.title}」` : `已重新打开问题「${finding.title}」`);
      await refresh(false, pid);
      if (findingsPageForCurrent || findingsPage) {
        void loadFindingsPage(pid, findingStatusFilter, findingSurfaceFilter);
      }
    } catch (err) {
      setError(formatUiError(err, '更新问题池条目状态失败'));
    } finally {
      patchSelfOptBusy({ findingOp: null });
    }
  }

  async function handleBatchUpdateFindingsStatus(
    findingIds: string[],
    nextStatus: 'open' | 'dismissed',
  ): Promise<boolean> {
    const pid = requireOptProjectId();
    if (!pid || findingIds.length === 0) return false;
    patchSelfOptBusy({ findingOp: `batch:${nextStatus}` });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.batchUpdateOptimizationFindings(pid, findingIds, nextStatus);
      const verb = nextStatus === 'dismissed' ? '批量忽略' : '批量重新打开';
      const skipSuffix = res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 项修复中/不可变更条目）` : '';
      setNotice(`已${verb} ${res.updatedCount} 项问题${skipSuffix}`);
      await refresh(false, pid);
      if (findingsPageForCurrent || findingsPage) {
        void loadFindingsPage(pid, findingStatusFilter, findingSurfaceFilter);
      }
      return true;
    } catch (err) {
      setError(formatUiError(err, nextStatus === 'dismissed' ? '批量忽略问题失败' : '批量重新打开问题失败'));
      return false;
    } finally {
      patchSelfOptBusy({ findingOp: null });
    }
  }

  async function handleDelegateAllFindings(opts: {
    mode: BacklogDrainMode;
    maxConcurrency: number;
  }) {
    const pid = requireOptProjectId();
    if (!pid) return;
    patchSelfOptBusy({ findingOp: 'delegate-all' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.delegateAllFindings(pid, opts);
      setNotice(res.message);
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '一键委托管家持续清池失败'));
    } finally {
      patchSelfOptBusy({ findingOp: null });
    }
  }

  async function handlePauseDelegateAllFindings() {
    const pid = requireOptProjectId();
    if (!pid) return;
    patchSelfOptBusy({ findingOp: 'pause-delegate' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.pauseDelegateAllFindings(pid);
      setNotice(res.drainState.pausedNote || '已暂停管家持续清池委托');
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '暂停管家持续清池失败'));
    } finally {
      patchSelfOptBusy({ findingOp: null });
    }
  }

  async function handleDedupeFindings() {
    const pid = requireOptProjectId();
    if (!pid) return;
    patchSelfOptBusy({ findingOp: 'dedupe' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.dedupeOptimizationFindings(pid);
      setNotice(res.message);
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '去重压缩问题池失败'));
    } finally {
      patchSelfOptBusy({ findingOp: null });
    }
  }

  async function handleBatchLearningAction(
    ids: string[],
    action: 'apply' | 'archive',
    scope: 'project' | 'global',
  ): Promise<boolean> {
    if (ids.length === 0) return false;
    if (scope === 'project') {
      patchSelfOptBusy({ learningOp: `batch:${action}` });
    } else {
      setEvolutionBusy(`batch:${action}`);
    }
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.batchAction(ids, action);
      const verb = action === 'apply' ? (scope === 'global' ? '批量全局生效' : '批量应用到仓库') : '批量归档';
      const parts: string[] = [`${verb}完成：成功 ${res.succeededCount} 条`];
      if (res.offlinePendingCount > 0) {
        parts.push(`其中 ${res.offlinePendingCount} 条因宿主机离线已云端生效（重连后同步）`);
      }
      if (res.skippedCount > 0) {
        parts.push(`跳过 ${res.skippedCount} 条`);
      }
      if (res.failedCount > 0) {
        const firstErr = res.failed[0]?.error;
        parts.push(`失败 ${res.failedCount} 条${firstErr ? `（${firstErr}）` : ''}`);
      }
      if (res.failedCount > 0 && res.succeededCount === 0) {
        setError(parts.join('，'));
      } else {
        setNotice(parts.join('，'));
      }
      await refresh(false, scope === 'project' ? selectedOptProjectId || selfOptStatus?.project?.id || undefined : undefined);
      return res.failedCount === 0;
    } catch (err) {
      setError(formatUiError(err, action === 'apply' ? '批量应用规范失败' : '批量归档规范失败'));
      return false;
    } finally {
      if (scope === 'project') {
        patchSelfOptBusy({ learningOp: null });
      } else {
        setEvolutionBusy(null);
      }
    }
  }

  function renderOptimizationDiffBox(runId: string) {
    const read = diffReadsByRunId[runId];
    const diffData = read?.data;
    const diffErr = read?.error;
    const matchedRun = optimizationRuns.find((r) => r.id === runId) ?? null;
    const needsReviewRetry = matchedRun?.status === 'review_ready' && !read?.loading && !diffErr &&
      !diffData?.offlineHost && getOptimizationMergeBlock(getOptimizationReviewGates(matchedRun), getOptimizationDiffBlock(read));
    const epicSlices = deriveRunEpicSliceReceipts(matchedRun);
    const activeSliceId = diffSliceFilterByRunId[runId] || 'all';
    const activeSliceObj =
      epicSlices.length >= 2 && activeSliceId !== 'all'
        ? epicSlices.find((s) => s.sliceId === activeSliceId) ?? null
        : null;
    const visibleDiffFiles =
      diffData && activeSliceObj
        ? diffData.files.filter((f) => doesDiffFileMatchEpicSlice(f.path, activeSliceObj))
        : diffData?.files ?? [];
    const sourceLabel =
      diffData?.source === 'worktree'
        ? '实时沙箱 Worktree'
        : diffData?.source === 'snapshot'
          ? '持久化变更快照（离线可查）'
          : diffData?.source === 'commit'
            ? '宿主机已合入 Commit'
            : null;
    return (
      <div
        data-testid={`opt-run-diff-${runId}`}
        style={{
          display: 'grid',
          gap: 8,
          padding: '8px 10px',
          borderRadius: 6,
          background: 'var(--well)',
          border: '1px solid var(--hair)',
          minWidth: 0,
          overflow: 'hidden',
        }}
      >
        {needsReviewRetry && (
          <div>
            <Button type="button" size="sm" onClick={() => void toggleOptimizationRunDiff(runId, true)}>
              重读 Diff 并刷新状态
            </Button>
          </div>
        )}
        {read?.loading ? (
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            正在加载变更 Unified Diff…
          </span>
        ) : diffErr ? (
          <Banner
            tone="error"
            action={
              <Button
                type="button"
                size="sm"
                onClick={() => void toggleOptimizationRunDiff(runId, true)}
              >
                重试加载 Diff
              </Button>
            }
          >
            {diffErr}
          </Banner>
        ) : !diffData || diffData.cleaned ? (
          diffData?.offlineHost ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                宿主机当前离线，暂无法拉取该历史 Commit 的实时 Diff；本次离线结果不会长期缓存，宿主机上线后点击重试即可加载。
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => void toggleOptimizationRunDiff(runId, true)}
              >
                重试加载 Diff
              </Button>
            </div>
          ) : (
            <span style={{ fontSize: 12, color: 'var(--dim)' }}>
              该沙箱工作区已回收清理且无可用变更快照。
            </span>
          )
        ) : diffData.files.length === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            当前记录暂无文件差异。
          </span>
        ) : (
          <>
            {sourceLabel && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--quiet)' }}>
                <span>数据源：{sourceLabel}</span>
                <span>
                  共 {diffData.files.length} 个文件 ·{' '}
                  <span style={{ color: 'var(--green)' }}>+{diffData.totalAdditions}</span> /{' '}
                  <span style={{ color: 'var(--red)' }}>-{diffData.totalDeletions}</span>
                </span>
              </div>
            )}
            {epicSlices.length >= 2 && (
              <div
                data-testid={`opt-diff-slice-filter-${runId}`}
                className="cc-so-flex-wrap"
                role="group"
                aria-label="按子功能筛选 Diff"
                style={{ paddingBottom: 2 }}
              >
                <span style={{ fontSize: 11, color: 'var(--quiet)' }}>按子功能筛选：</span>
                <Button
                  type="button"
                  size="sm"
                  variant={activeSliceId === 'all' ? 'primary' : 'ghost'}
                  aria-pressed={activeSliceId === 'all'}
                  onClick={() =>
                    setDiffSliceFilterByRunId((prev) => ({ ...prev, [runId]: 'all' }))
                  }
                >
                  全部文件 ({diffData.files.length})
                </Button>
                {epicSlices.map((sl) => {
                  const count = diffData.files.filter((f) =>
                    doesDiffFileMatchEpicSlice(f.path, sl),
                  ).length;
                  return (
                    <Button
                      key={sl.sliceId}
                      type="button"
                      size="sm"
                      variant={activeSliceId === sl.sliceId ? 'primary' : 'ghost'}
                      aria-pressed={activeSliceId === sl.sliceId}
                      onClick={() =>
                        setDiffSliceFilterByRunId((prev) => ({
                          ...prev,
                          [runId]: sl.sliceId,
                        }))
                      }
                    >
                      {sl.sliceId} · {sl.title.slice(0, 18)} ({count})
                    </Button>
                  );
                })}
              </div>
            )}
            {visibleDiffFiles.length === 0 ? (
              <div className="cc-so-flex-between" style={{ fontSize: 12, color: 'var(--dim)' }}>
                <span>该子功能切片暂无匹配的独立差异文件。</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setDiffSliceFilterByRunId((prev) => ({ ...prev, [runId]: 'all' }))
                  }
                >
                  显示全部文件
                </Button>
              </div>
            ) : (
              visibleDiffFiles.map((file) => (
              <div
                key={file.path}
                style={{
                  display: 'grid',
                  gap: 4,
                  borderRadius: 6,
                  border: '1px solid var(--hair)',
                  background: 'var(--raised)',
                  minWidth: 0,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '5px 8px',
                    borderBottom: '1px solid var(--hair)',
                    fontSize: 11.5,
                  }}
                >
                  <code
                    className="mono"
                    style={{
                      color: 'var(--ink)',
                      fontWeight: 600,
                      overflowWrap: 'anywhere',
                      minWidth: 0,
                    }}
                  >
                    {file.path}
                  </code>
                  <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                    <span style={{ color: 'var(--green)' }}>+{file.additions}</span>{' '}
                    <span style={{ color: 'var(--red)' }}>-{file.deletions}</span>
                  </span>
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    fontSize: 11,
                    lineHeight: 1.45,
                    overflowX: 'auto',
                    maxHeight: 280,
                    whiteSpace: 'pre',
                  }}
                >
                  {(file.patch || '(无文本补丁内容)')
                    .split('\n')
                    .slice(0, 160)
                    .map((line, lineIdx) => {
                      const isAdd = line.startsWith('+') && !line.startsWith('+++');
                      const isDel = line.startsWith('-') && !line.startsWith('---');
                      const isHunk = line.startsWith('@@');
                      return (
                        <span
                          key={lineIdx}
                          style={{
                            display: 'block',
                            color: isAdd
                              ? 'var(--green)'
                              : isDel
                                ? 'var(--red)'
                                : isHunk
                                  ? 'var(--accent)'
                                  : 'var(--text)',
                          }}
                        >
                          {line || ' '}
                        </span>
                      );
                    })}
                </pre>
              </div>
              ))
            )}
          </>
        )}
      </div>
    );
  }

  async function handleDisposeOptimizationRun(
    run: ProjectOptimizationRunItem,
    action: 'merge' | 'discard',
    note?: string,
  ) {
    const pid = requireOptProjectId();
    if (!pid) {
      setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
      return;
    }
    if (action === 'merge') {
      const latestRun = optimizationRuns.find((item) => item.id === run.id);
      const block = latestRun?.status === 'review_ready'
        ? getOptimizationMergeBlock(getOptimizationReviewGates(latestRun), getOptimizationDiffBlock(diffReadsByRunId[run.id]))
        : '该运行当前不在待审查状态，请刷新后重试。';
      if (block || diffRequestsRef.current.has(run.id)) {
        setError(block || '正在刷新 Diff 与门禁回执，请稍候。');
        return;
      }
    }
    patchSelfOptBusy({ disposeRun: run.id });
    setError(null);
    setNotice(null);
    try {
      const trimmedNote = note?.trim() || undefined;
      await learningsApi.disposeOptimizationRun(run.id, action, trimmedNote);
      setNotice(
        action === 'merge'
          ? `已批准并合入优化分支 ${run.branchName || run.id} 至主分支，临时沙箱已自动回收`
          : trimmedNote
            ? '已驳回并清理隔离沙箱，驳回原因已写入防重复黑名单并反哺自进化记忆'
            : '已驳回并清理隔离沙箱',
      );
      if (expandedDiffRunId === run.id) setExpandedDiffRunId(null);
      if (showRejectNoteRunId === run.id) setShowRejectNoteRunId(null);
      if (showHistoryRejectNoteRunId === run.id) setShowHistoryRejectNoteRunId(null);
      setRejectNoteByRunId((prev) => {
        const next = { ...prev };
        delete next[run.id];
        return next;
      });
      await refresh(false, pid);
    } catch (err) {
      setError(
        formatUiError(
          err,
          action === 'merge' ? '合入隔离沙箱分支失败' : '丢弃隔离沙箱失败',
        ),
      );
    } finally {
      patchSelfOptBusy({ disposeRun: null });
    }
  }

  async function handleBatchDiscardPendingReviews() {
    const pid = requireOptProjectId();
    if (!pid) return;
    patchSelfOptBusy({ disposeRun: 'batch-discard' });
    setError(null);
    setNotice(null);
    try {
      const res = await learningsApi.batchDiscardPendingReviewRuns(pid);
      setNotice(res.message);
      setExpandedDiffRunId(null);
      setShowRejectNoteRunId(null);
      setShowHistoryRejectNoteRunId(null);
      setRejectNoteByRunId({});
      await refresh(false, pid);
    } catch (err) {
      setError(formatUiError(err, '批量清空待确认提案失败'));
    } finally {
      patchSelfOptBusy({ disposeRun: null });
    }
  }

  async function loadLearningRevisions(learningId: string, force = false) {
    if (loadingRevisionsRef.current.has(learningId)) {
      return;
    }
    if (
      !force &&
      (revisionsByLearningId[learningId] !== undefined || loadingRevisionsById[learningId])
    ) {
      return;
    }
    loadingRevisionsRef.current.add(learningId);
    setLoadingRevisionsById((prev) => ({ ...prev, [learningId]: true }));
    setRevisionErrorByLearningId((prev) => {
      if (!(learningId in prev)) return prev;
      const next = { ...prev };
      delete next[learningId];
      return next;
    });
    try {
      const res = await learningsApi.listRevisions(learningId);
      setRevisionsByLearningId((prev) => ({ ...prev, [learningId]: res.items ?? [] }));
    } catch (err) {
      setRevisionErrorByLearningId((prev) => ({
        ...prev,
        [learningId]: formatUiError(err, '加载版本谱系失败'),
      }));
    } finally {
      loadingRevisionsRef.current.delete(learningId);
      setLoadingRevisionsById((prev) => {
        const next = { ...prev };
        delete next[learningId];
        return next;
      });
    }
  }

  function renderLearningArchiveButton(item: LearningItem) {
    const isArmed = archiveConfirm.armedKey === item.id;
    return (
      <Button
        type="button"
        size="sm"
        variant={isArmed ? 'danger' : 'ghost'}
        aria-label={isArmed ? `确认归档 ${item.title}` : `归档 ${item.title}`}
        data-tip={isArmed ? '3.5 秒内再次点击确认归档，按 Esc 取消' : undefined}
        loading={evolutionBusy === `archive:${item.id}`}
        loadingLabel="归档中…"
        disabled={anyLearningOpBusy}
        onClick={() => {
          if (anyLearningOpBusy) return;
          archiveConfirm.trigger(item.id, async () => {
            setEvolutionBusy(`archive:${item.id}`);
            setError(null);
            setNotice(null);
            try {
              await learningsApi.archive(item.id);
              setNotice(`已归档记忆条目「${item.title}」`);
              await refresh(false);
            } catch (err) {
              setError(formatUiError(err, '归档学习条目失败'));
            } finally {
              setEvolutionBusy(null);
            }
          });
        }}
      >
        {isArmed ? '确认归档？' : '归档'}
      </Button>
    );
  }

  function renderLearningRevisionsSection(item: LearningItem) {
    const isLoading = Boolean(loadingRevisionsById[item.id]);
    const revError = revisionErrorByLearningId[item.id];
    const revisions = revisionsByLearningId[item.id];
    return (
      <details
        className="cc-so-inline-disclosure"
        onToggle={(e) => {
          if (!e.currentTarget.open) return;
          void loadLearningRevisions(item.id, false);
        }}
      >
        <summary>版本谱系与一键回滚</summary>
        <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
          {isLoading ? (
            <span>正在加载版本树…</span>
          ) : revError ? (
            <Banner
              tone="error"
              action={
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void loadLearningRevisions(item.id, true)}
                >
                  重试加载
                </Button>
              }
            >
              {revError}
            </Banner>
          ) : (revisions?.length ?? 0) === 0 ? (
            <span>当前为初始版本（修订后自动保留完整快照树）。</span>
          ) : (
            revisions!.slice(0, 6).map((rev) => (
              <div
                key={rev.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 6,
                  padding: '5px 8px',
                  borderRadius: 6,
                  background: 'var(--raised)',
                  border: '1px solid var(--hair)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <Badge tone={rev.id === item.currentRevisionId ? 'green' : 'default'}>
                    v{rev.versionNo} · {rev.mutationKind}
                  </Badge>
                  <span style={{ color: 'var(--text)' }}>{rev.title}</span>
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                    {formatDateTimeSafe(rev.createdAt)}
                  </span>
                </div>
                {rev.id !== item.currentRevisionId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    loading={evolutionBusy === `rollback:${rev.id}`}
                    loadingLabel="回滚中…"
                    disabled={anyLearningOpBusy}
                    onClick={async () => {
                      if (anyLearningOpBusy) return;
                      setEvolutionBusy(`rollback:${rev.id}`);
                      setError(null);
                      setNotice(null);
                      try {
                        await learningsApi.rollbackRevision(item.id, rev.id);
                        const refreshedRevs = await learningsApi.listRevisions(item.id);
                        setRevisionsByLearningId((prev) => ({
                          ...prev,
                          [item.id]: refreshedRevs.items ?? [],
                        }));
                        setNotice(`已将「${item.title}」回滚至 v${rev.versionNo} 并同步宿主机`);
                        await refresh(false);
                      } catch (err) {
                        setError(formatUiError(err, '回滚记忆版本失败'));
                      } finally {
                        setEvolutionBusy(null);
                      }
                    }}
                  >
                    回滚至此版
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </details>
    );
  }

  // System 1: sync Self-Evolution Foundation refinement model from persisted self_evolution_config
  const boundFoundHarness = (foundationStatus?.config?.harness || 'codex') as HarnessKind;
  const boundFoundChannelId = foundationStatus?.config?.channelId ?? null;
  const boundFoundModel = foundationStatus?.config?.model || '';
  const boundFoundEffort = foundationStatus?.config?.effort || 'high';

  useEffect(() => {
    if (foundExecMode !== 'bind') return;
    if (!foundationStatus?.config) return;
    setFoundHarness(boundFoundHarness);
    setFoundChannelId(boundFoundChannelId);
    if (boundFoundModel) setFoundModel(boundFoundModel);
    if (boundFoundEffort) setFoundEffort(boundFoundEffort);
  }, [
    foundExecMode,
    boundFoundHarness,
    boundFoundChannelId,
    boundFoundModel,
    boundFoundEffort,
    foundationStatus?.config,
  ]);

  // System 2: bidirectionally sync CC-AGENT Self-Optimization optimizer model with resident task (`t-evo-*`)
  const optTaskMeta = selfOptStatus?.task ?? residentStatus?.task ?? null;
  const liveResidentTask = optTaskMeta?.id
    ? tasks.find((t) => t.id === optTaskMeta.id)
    : undefined;
  const liveTaskMs = liveResidentTask?.updatedAt ? Date.parse(liveResidentTask.updatedAt) : 0;
  const optMetaMs = optTaskMeta?.updatedAt ? Date.parse(optTaskMeta.updatedAt) : 0;
  const preferOptMeta = Boolean(
    optTaskMeta &&
      (!liveResidentTask ||
        (Number.isFinite(optMetaMs) && (!Number.isFinite(liveTaskMs) || optMetaMs >= liveTaskMs))),
  );
  const boundOptHarness = (
    preferOptMeta
      ? optTaskMeta?.effectiveHarness || optTaskMeta?.harness || 'codex'
      : liveResidentTask?.stagedSwitch?.targetHarness ||
        liveResidentTask?.harness ||
        optTaskMeta?.effectiveHarness ||
        optTaskMeta?.harness ||
        'codex'
  ) as HarnessKind;
  const boundOptChannelId = preferOptMeta
    ? (optTaskMeta?.effectiveChannelId ?? optTaskMeta?.channelId ?? null)
    : liveResidentTask?.stagedSwitch !== undefined && liveResidentTask?.stagedSwitch !== null
      ? (liveResidentTask.stagedSwitch.targetChannelId ?? null)
      : liveResidentTask
        ? (liveResidentTask.channelId ?? null)
        : (optTaskMeta?.effectiveChannelId ?? optTaskMeta?.channelId ?? null);
  const boundOptModel = preferOptMeta
    ? optTaskMeta?.effectiveModel || optTaskMeta?.model || ''
    : liveResidentTask?.stagedSwitch?.targetModel ||
      liveResidentTask?.model ||
      optTaskMeta?.effectiveModel ||
      optTaskMeta?.model ||
      '';
  const boundOptEffort = preferOptMeta
    ? optTaskMeta?.effectiveEffort || optTaskMeta?.effort || 'high'
    : liveResidentTask?.stagedSwitch?.targetEffort ||
      liveResidentTask?.effort ||
      optTaskMeta?.effectiveEffort ||
      optTaskMeta?.effort ||
      'high';

  function applyResidentUpdateToLocalState(updated: ResidentEvolutionStatus) {
    setResidentStatus(updated);
    setSelfOptStatusRaw((prev) => {
      if (!prev) return prev;
      const sameProject =
        Boolean(prev.projectConfig) &&
        Boolean(updated.project?.id) &&
        prev.project?.id === updated.project?.id;
      return {
        ...prev,
        provisioned: updated.provisioned,
        project: updated.project ?? prev.project,
        task: updated.task,
        automation: updated.automation ?? prev.automation,
        rotationChain: updated.rotationChain,
        nextAuditDimension: updated.nextAuditDimension,
        projectConfig:
          sameProject && prev.projectConfig
            ? {
                ...prev.projectConfig,
                primaryExecutor: updated.task
                  ? {
                      harness: (updated.task.effectiveHarness || updated.task.harness || 'codex') as HarnessKind,
                      channelId: updated.task.effectiveChannelId ?? updated.task.channelId ?? null,
                      channelName: updated.task.channelName ?? null,
                      model: updated.task.effectiveModel || updated.task.model || '',
                      effort: updated.task.effectiveEffort || updated.task.effort || 'high',
                    }
                  : prev.projectConfig.primaryExecutor,
                fallbackExecutors:
                  updated.rotationChain?.fallbackExecutors ?? prev.projectConfig.fallbackExecutors,
                autoPoolFallbackEnabled:
                  updated.rotationChain?.autoPoolFallbackEnabled ??
                  prev.projectConfig.autoPoolFallbackEnabled,
              }
            : prev.projectConfig,
      };
    });
  }

  const managedProjectOptions = useMemo(() => {
    const selectedId = selectedOptProjectId || selfOptStatusRaw?.project?.id || '';
    const showHost = activeHosts.length > 1;
    if (selfOptStatusRaw?.managedProjects?.length) {
      return selfOptStatusRaw.managedProjects
        .filter(
          (mp) =>
            mp.projectId === selectedId ||
            mp.enabled ||
            !/[\\/]\.cc-worktrees[\\/]/i.test(mp.repoPath || ''),
        )
        .map((mp) => {
          const hName = mp.hostName || hostById.get(mp.hostId)?.name || null;
          return {
            value: mp.projectId,
            label: `${mp.projectName}${showHost && hName ? ` (${hName})` : ''}${mp.enabled ? ' · 已启用' : ''}`,
          };
        });
    }
    return projects
      .filter(
        (p) =>
          !p.id.startsWith('proj_chat_') &&
          (p.id === selectedId || !/[\\/]\.cc-worktrees[\\/]/i.test(p.repoPath || '')),
      )
      .map((p) => {
        const hName = hostById.get(p.hostId)?.name || null;
        return {
          value: p.id,
          label: `${p.name}${showHost && hName ? ` (${hName})` : ''}`,
        };
      });
  }, [selfOptStatusRaw?.managedProjects, selfOptStatusRaw?.project?.id, selectedOptProjectId, projects, activeHosts.length, hostById]);

  const boundOptHostId =
    optTaskMeta?.hostId ?? (selfOptStatus?.project ?? residentStatus?.project)?.hostId ?? null;

  useEffect(() => {
    if (optPrimarySavingRef.current) return;
    if (!optTaskMeta && !liveResidentTask) return;
    setOptHostId((prev) => (prev === boundOptHostId ? prev : boundOptHostId));
    setOptHarness((prev) => (prev === boundOptHarness ? prev : boundOptHarness));
    setOptChannelId((prev) => (prev === boundOptChannelId ? prev : boundOptChannelId));
    if (boundOptModel) {
      setOptModel((prev) => (prev === boundOptModel ? prev : boundOptModel));
    }
    if (boundOptEffort) {
      setOptEffort((prev) => (prev === boundOptEffort ? prev : boundOptEffort));
    }
  }, [boundOptHostId, boundOptHarness, boundOptChannelId, boundOptModel, boundOptEffort, optTaskMeta, liveResidentTask]);

  // Bounded status refresh ONLY while System 1 AI refinement is actively running
  const aiRefiningActive = Boolean(
    foundationStatus?.aiRefinement?.running || residentStatus?.aiDistillation?.running,
  );
  useEffect(() => {
    if (!aiRefiningActive) return;
    const timer = window.setInterval(() => {
      void refresh(false);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [aiRefiningActive]);

  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id);
  }, [projects, projectId]);

  async function handleCreate() {
    if (createSubmittingRef.current) return;
    const isExistingTaskMode = mode === 'watchdog_task' || mode === 'wake_task';
    const isBacklogDrainMode = mode === 'backlog_drain';
    const pid = isBacklogDrainMode
      ? projectId || selectedOptProjectId || selfOptStatus?.project?.id || projects[0]?.id
      : projectId || projects[0]?.id;
    const trimmedTarget = targetTaskId.trim();
    const parsedDelayMins = Number(delayMinutes);
    setFormError(null);
    setError(null);
    setNotice(null);
    if (!name.trim()) {
      setFormError('请填写自动化任务名称');
      return;
    }
    if (triggerKind === 'cron') {
      if (!cronExpr.trim()) {
        setFormError('请填写 5 段 Cron 表达式（例如 0 9 * * * 表示每天 09:00）');
        return;
      }
      if (!isValidFiveFieldCron(cronExpr)) {
        setFormError('Cron 表达式需为标准 5 段格式（分 时 日 月 周），例如 0 9 * * * 或 */15 * * * *');
        return;
      }
    }
    if (triggerKind === 'delay' && (!Number.isFinite(parsedDelayMins) || parsedDelayMins <= 0)) {
      setFormError('请填写大于 0 的倒计时分钟数');
      return;
    }
    if (isExistingTaskMode && !trimmedTarget) {
      setFormError('请填写目标会话 ID（例如 t-d1694dd2）');
      return;
    }
    if (!isExistingTaskMode && !pid) {
      setFormError('暂无已登记项目，请先在侧栏新建项目后再创建定时任务');
      return;
    }
    createSubmittingRef.current = true;
    setBusyKey('create');
    try {
      const executor = mode === 'task' ? (() => {
        const selectedCh = channelId ? channelById.get(channelId) : undefined;
        const targetProjHostId = projects.find((p) => p.id === pid)?.hostId ?? null;
        const catalog = selectedCh
          ? resolveChannelModels(selectedCh, autoModel || undefined, effectiveCatalogs, targetProjHostId)
          : resolveHarnessModels(effectiveCatalogs, targetProjHostId, harness, autoModel || undefined);
        const model = autoModel.trim() || catalog.defaultModel;
        const effort = autoEffort.trim() || catalog.defaultEffort || 'high';
        return { harness, ...(channelId ? { channelId } : {}), ...(model ? { model, effort } : {}) };
      })() : {};
      const delaySec = Math.max(1, Math.round(parsedDelayMins * 60));
      const parsedDrain =
        drainPreset === 'serial:1'
          ? { drainMode: 'serial' as const, maxConcurrency: 1 }
          : drainPreset === 'parallel:3'
            ? { drainMode: 'parallel' as const, maxConcurrency: 3 }
            : { drainMode: 'parallel' as const, maxConcurrency: 2 };
      await automationsApi.create({
        ...(isExistingTaskMode ? { targetTaskId: trimmedTarget } : { projectId: pid }),
        mode,
        name: name.trim(),
        ...(triggerKind === 'delay'
          ? {
              cronExpr: '@once',
              delaySeconds: delaySec,
              maxRuns: 1,
            }
          : {
              cronExpr: cronExpr.trim(),
            }),
        timezone: 'Asia/Shanghai',
        prompt: prompt.trim() || name.trim(),
        ...(isBacklogDrainMode ? parsedDrain : executor),
        offlinePolicy,
      });
      setName('');
      setPrompt('');
      setTargetTaskId('');
      setNotice(
        mode === 'watchdog_task'
          ? '已创建云端防停守护规则'
          : isBacklogDrainMode
            ? `已创建定时问题池清池任务（${parsedDrain.drainMode === 'parallel' ? `并行 ${parsedDrain.maxConcurrency} 路` : '串行 1 路'}）`
            : triggerKind === 'delay'
              ? `已创建单次倒计时唤醒（约 ${parsedDelayMins} 分钟 / ${delaySec} 秒后触发一次）`
              : mode === 'wake_task'
                ? '已创建定时唤醒规则'
                : '已创建 Cron 定时自动化任务',
      );
      await refresh(false);
    } catch (err) {
      setFormError(formatUiError(err, '创建定时任务失败'));
    } finally {
      createSubmittingRef.current = false;
      setBusyKey(null);
    }
  }

  function handleOpenBacklogForProject(targetProjectId: string) {
    const cleanPid = targetProjectId.trim();
    if (cleanPid && cleanPid !== selectedOptProjectId) {
      setSelectedOptProjectId(cleanPid);
      void refresh(false, cleanPid);
    }
    setSelfOptSubView('explore');
    handleSelectSectionTab('self_optimize');
  }

  function startScheduleEdit(automation: AutomationItem) {
    deleteConfirm.disarm();
    const original = {
      cronExpr: automation.cronExpr,
      prompt: automation.mode === 'backlog_drain'
        ? automation.prompt.replace(/\s*\[drain:(?:serial|parallel)(?::\d+)?\]\s*/gi, ' ').trim()
        : automation.prompt,
    };
    setScheduleDraft({ id: automation.id, ...original, original });
    setScheduleEditError(null);
  }

  async function saveScheduleEdit(automation: AutomationItem, draft: ScheduleDraft) {
    if (scheduleSaveInFlight.current || !scheduleDirty || draft.id !== automation.id) return;
    const nextCron = draft.cronExpr.trim();
    const nextPrompt = draft.prompt.trim();
    const isRecurring = draft.original.cronExpr !== '@once';
    const cronChanged = isRecurring && nextCron !== draft.original.cronExpr.trim();
    const promptChanged = nextPrompt !== draft.original.prompt.trim();
    if (cronChanged && (nextCron.length > 80 || !isValidFiveFieldCron(nextCron))) {
      setScheduleEditError('请输入有效的 5 段 Cron 表达式，例如 0 9 * * *。');
      return;
    }
    if (nextPrompt.length > 20_000) {
      setScheduleEditError('触发指令最多可填写 20,000 个字符。');
      return;
    }
    const drain = promptChanged && automation.mode === 'backlog_drain' ? parseBacklogDrainSpecClient(automation) : null;
    scheduleSaveInFlight.current = true;
    setSavingScheduleId(automation.id);
    setScheduleEditError(null);
    setError(null);
    setNotice(null);
    try {
      await automationsApi.update(automation.id, {
        ...(cronChanged ? { cronExpr: nextCron } : {}),
        ...(promptChanged ? { prompt: nextPrompt } : {}),
        ...(drain ? { drainMode: drain.mode, maxConcurrency: drain.maxConcurrency } : {}),
      });
      setScheduleDraft(null);
      setNotice(`已更新「${automation.name}」的定时规则`);
      await refresh(false);
    } catch (err) {
      setScheduleEditError(formatUiError(err, '保存定时规则失败'));
    } finally {
      scheduleSaveInFlight.current = false;
      setSavingScheduleId(null);
    }
  }

  function formatRunStatus(status: string): string {
    return formatAutomationRunStatus(status);
  }

  function pickDefaultBackupSlot(
    targetHostId: string | null,
    primary: { hostId?: string | null; harness: HarnessKind; channelId: string | null; model: string },
    existingFallbacks: ExecutorFallbackSlot[],
    projectHostIdsForRepo?: ReadonlySet<string> | null,
  ): ExecutorFallbackSlot {
    const primHost = primary.channelId ? '' : (primary.hostId || targetHostId || '');
    const usedKeys = new Set<string>([
      `${primHost}::${primary.harness}::${primary.channelId ?? ''}::${primary.model}`,
      ...existingFallbacks.map(
        (f) => `${f.channelId ? '' : (f.hostId || targetHostId || '')}::${f.harness}::${f.channelId ?? ''}::${f.model}`,
      ),
    ]);
    const usedChannelIds = new Set<string>([
      ...(primary.channelId ? [primary.channelId] : []),
      ...existingFallbacks.map((f) => f.channelId).filter((id): id is string => Boolean(id)),
    ]);
    const usedPoolKeys = new Set<string>([
      getRotationSlotQuotaPoolKey(primary, targetHostId),
      ...existingFallbacks.map((f) => getRotationSlotQuotaPoolKey(f, targetHostId)),
    ]);

    for (const ch of enabledChannels) {
      if (usedChannelIds.has(ch.id)) continue;
      const cat = resolveChannelModels(ch, undefined, effectiveCatalogs, targetHostId);
      const model = cat.defaultModel || ch.models?.[0]?.id || 'gpt-5.4';
      const key = `::${ch.carrierHarness}::${ch.id}::${model}`;
      if (!usedKeys.has(key)) {
        return {
          harness: ch.carrierHarness,
          channelId: ch.id,
          channelName: ch.name,
          model,
          effort: cat.defaultEffort || 'high',
        };
      }
    }

    // Prefer healthy native subscriptions in a DIFFERENT quota pool from primary & existing fallbacks
    for (const card of subscriptionCards) {
      if (card.channelId || !card.hostId) continue;
      if (projectHostIdsForRepo && projectHostIdsForRepo.size > 0 && !projectHostIdsForRepo.has(card.hostId)) {
        continue;
      }
      const cardH = card.harness as HarnessKind;
      if (!HARNESS_SUBSCRIPTION_ORDER.includes(cardH)) continue;
      if (card.window5h?.status === 'exhausted' || card.windowWeekly?.status === 'exhausted') continue;
      const cat = resolveHarnessModels(effectiveCatalogs, card.hostId, cardH);
      const model = cat.defaultModel || 'gpt-5.4';
      const candSlot = { hostId: card.hostId, harness: cardH, channelId: null, model };
      const key = `${card.hostId}::${cardH}::::${model}`;
      if (!usedKeys.has(key) && !usedPoolKeys.has(getRotationSlotQuotaPoolKey(candSlot, targetHostId))) {
        return {
          ...(card.hostId !== targetHostId
            ? { hostId: card.hostId, hostName: card.hostName ?? hostById.get(card.hostId)?.name ?? null }
            : {}),
          harness: cardH,
          channelId: null,
          channelName: null,
          model,
          effort: cat.defaultEffort || 'high',
        };
      }
    }

    const builtinOrder: HarnessKind[] = ['codex', 'claude', 'droid', 'antigravity', 'dsh'];
    for (const h of builtinOrder) {
      if (h === primary.harness && !primary.channelId) continue;
      const cat = resolveHarnessModels(effectiveCatalogs, targetHostId, h);
      const model = cat.defaultModel || 'gpt-5.4';
      const key = `${targetHostId ?? ''}::${h}::::${model}`;
      if (!usedKeys.has(key)) {
        return {
          harness: h,
          channelId: null,
          channelName: null,
          model,
          effort: cat.defaultEffort || 'high',
        };
      }
    }

    const fallbackH: HarnessKind = primary.harness === 'codex' ? 'claude' : 'codex';
    const cat = resolveHarnessModels(effectiveCatalogs, targetHostId, fallbackH);
    return {
      harness: fallbackH,
      channelId: null,
      channelName: null,
      model: cat.defaultModel || 'opus',
      effort: cat.defaultEffort || 'high',
    };
  }

  function renderRotationChainSection(params: {
    systemKey: 'foundation' | 'resident';
    systemLabel: string;
    hostId: string | null;
    primary: { hostId?: string | null; harness: HarnessKind; channelId: string | null; model: string };
    chain: ExecutorRotationChainView | undefined;
    busy: boolean;
    projectHostIdsForRepo?: ReadonlySet<string> | null;
    onSaveChain: (next: {
      fallbackExecutors: Array<{
        hostId?: string | null;
        harness: HarnessKind;
        channelId?: string | null;
        model: string;
        effort?: string;
      }>;
      autoPoolFallbackEnabled: boolean;
    }) => Promise<void>;
  }) {
    const {
      systemKey,
      systemLabel,
      hostId: targetHostId,
      primary,
      chain,
      busy,
      projectHostIdsForRepo,
      onSaveChain,
    } = params;
    const fallbacks = chain?.fallbackExecutors ?? [];
    const autoPoolEnabled = chain?.autoPoolFallbackEnabled ?? true;
    const primarySlot = chain?.slots?.[0];
    const effectiveNext = chain?.effectiveNext ?? null;
    const duplicateFallbackCount = fallbacks.filter(
      (slot) => inspectRotationSlotConflict(slot, primary, targetHostId) === 'duplicate_primary',
    ).length;

    const persistFallbacks = (nextList: ExecutorFallbackSlot[], nextAutoPool = autoPoolEnabled) => {
      void onSaveChain({
        fallbackExecutors: nextList.map((item) => ({
          ...(!item.channelId && item.hostId && item.hostId !== targetHostId
            ? { hostId: item.hostId }
            : {}),
          harness: item.harness,
          channelId: item.channelId ?? null,
          model: item.model,
          effort: item.effort || 'high',
        })),
        autoPoolFallbackEnabled: nextAutoPool,
      });
    };

    return (
      <div className="cc-auto-rotation-wrap">
        <div className="cc-auto-rotation-head">
          <div className="cc-auto-rotation-slot-meta">
            <strong style={{ color: 'var(--text-1)' }}>
              额度耗尽轮转备选链 ({fallbacks.length}/5)
            </strong>
            {primarySlot && (
              <span
                className="cc-auto-signal-text"
                data-tone={primarySlot.healthy ? 'ok' : 'ask'}
              >
                {primarySlot.healthy
                  ? primarySlot.usedPercent > 0
                    ? `主模型健康 · 已用 ${Math.round(primarySlot.usedPercent)}%`
                    : '主模型额度正常'
                  : `主模型额度告急 (${Math.round(primarySlot.usedPercent)}%)`}
              </span>
            )}
            {effectiveNext?.usedFallback && (
              <span className="cc-auto-signal-text" data-tone="live">
                下次自动轮转：
                {effectiveNext.channelName
                  ? `${effectiveNext.channelName} · `
                  : effectiveNext.hostName && effectiveNext.hostId && effectiveNext.hostId !== targetHostId
                    ? `[${effectiveNext.hostName}] `
                    : ''}
                {effectiveNext.harness}/{effectiveNext.model}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {duplicateFallbackCount > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  const cleaned = fallbacks.filter(
                    (slot) =>
                      inspectRotationSlotConflict(slot, primary, targetHostId) !== 'duplicate_primary',
                  );
                  persistFallbacks(cleaned, autoPoolEnabled);
                }}
              >
                清理重复顺位 ({duplicateFallbackCount})
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={autoPoolEnabled}
              disabled={busy}
              onClick={() => persistFallbacks(fallbacks, !autoPoolEnabled)}
            >
              自动富余池兜底：{autoPoolEnabled ? '已开启' : '已关闭'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy || fallbacks.length >= 5}
              onClick={() => {
                const candidate = pickDefaultBackupSlot(
                  targetHostId,
                  primary,
                  fallbacks,
                  projectHostIdsForRepo,
                );
                persistFallbacks([...fallbacks, candidate], autoPoolEnabled);
              }}
            >
              + 添加轮转备选模型
            </Button>
          </div>
        </div>

        {fallbacks.length > 0 && (
          <div className="cc-auto-rotation-list">
            {fallbacks.map((slot, idx) => {
              const slotHealth = chain?.slots?.[idx + 1];
              const slotHostId = !slot.channelId && slot.hostId ? slot.hostId : targetHostId;
              const slotHostName =
                !slot.channelId
                  ? slotHealth?.hostName ||
                    slot.hostName ||
                    (slotHostId ? hostById.get(slotHostId)?.name ?? null : null)
                  : null;
              const slotSelectMeta = buildSubscriptionSelectOptions({
                activeHosts,
                subscriptionCards,
                catalogs: effectiveCatalogs,
                quotas,
                enabledChannels,
                currentHostId: slotHostId,
                currentHarness: slot.harness,
                currentChannelId: slot.channelId ?? null,
                projectHostIdsForRepo,
              });
              const slotSelectValue = slot.channelId
                ? `channel:${slot.channelId}`
                : slotSelectMeta.usePerHostNative && slotHostId
                  ? `host:${slotHostId}::builtin:${slot.harness}`
                  : `builtin:${slot.harness}`;
              const slotCh = slot.channelId ? channelById.get(slot.channelId) : undefined;
              const slotCat = slotCh
                ? resolveChannelModels(slotCh, slot.model, effectiveCatalogs, targetHostId)
                : resolveHarnessModels(effectiveCatalogs, slotHostId, slot.harness, slot.model);
              const slotModelOptions = slotCat.models.map((m) => ({
                value: m.id,
                label: formatModelOptionLabel(m),
              }));
              if (slot.model && !slotModelOptions.some((o) => o.value === slot.model)) {
                slotModelOptions.unshift({ value: slot.model, label: `◎ ${slot.model}` });
              }
              const slotEffortsRaw = slotCat.effortsForModel(slot.model || slotCat.defaultModel);
              const slotEfforts = slotEffortsRaw.length > 0 ? slotEffortsRaw : ['low', 'medium', 'high'];
              const singleFixed = slotEfforts.length === 1;
              const slotEffortOptions = slotEfforts.map((e) => ({
                value: e,
                label: singleFixed ? `${EFFORT_LABELS[e] || e} (固定)` : EFFORT_LABELS[e] || e,
              }));

              const updateSlot = (patch: Partial<ExecutorFallbackSlot>) => {
                const next = fallbacks.map((item, i) => (i === idx ? { ...item, ...patch } : item));
                persistFallbacks(next, autoPoolEnabled);
              };

              const moveSlot = (delta: -1 | 1) => {
                const targetIdx = idx + delta;
                if (targetIdx < 0 || targetIdx >= fallbacks.length) return;
                const next = [...fallbacks];
                const [moved] = next.splice(idx, 1);
                if (!moved) return;
                next.splice(targetIdx, 0, moved);
                persistFallbacks(next, autoPoolEnabled);
              };

              const pickSmartSlotModel = (
                cat: ReturnType<typeof resolveHarnessModels>,
                nextHarness: HarnessKind,
                nextChannelId: string | null,
                nextHostId: string | null,
              ): { model: string; effort: string } => {
                const primHostKey = primary.channelId ? '' : (primary.hostId || targetHostId || '');
                const nextHostKey = nextChannelId ? '' : (nextHostId || targetHostId || '');
                const taken = new Set<string>([
                  `${primHostKey}::${primary.harness}::${primary.channelId ?? ''}::${primary.model.trim().toLowerCase()}`,
                  ...fallbacks
                    .filter((_, i) => i !== idx)
                    .map(
                      (f) =>
                        `${f.channelId ? '' : (f.hostId || targetHostId || '')}::${f.harness}::${f.channelId ?? ''}::${f.model.trim().toLowerCase()}`,
                    ),
                ]);
                const candidates = [
                  ...(cat.defaultModel ? [cat.defaultModel] : []),
                  ...cat.models.map((m) => m.id),
                ].filter((id, i, arr) => Boolean(id) && arr.indexOf(id) === i);
                const chosenModel =
                  candidates.find(
                    (id) =>
                      !taken.has(
                        `${nextHostKey}::${nextHarness}::${nextChannelId ?? ''}::${id.trim().toLowerCase()}`,
                      ),
                  ) ||
                  cat.defaultModel ||
                  slot.model;
                const effs = cat.effortsForModel(chosenModel);
                const chosenEffort =
                  effs.includes(cat.defaultEffort)
                    ? cat.defaultEffort
                    : effs.includes('high')
                      ? 'high'
                      : effs[effs.length - 1] || cat.defaultEffort || 'high';
                return { model: chosenModel, effort: chosenEffort };
              };

              const slotConflict = inspectRotationSlotConflict(slot, primary, targetHostId);
              const isDupPrimary = slotConflict === 'duplicate_primary';
              const isSamePool = slotConflict === 'same_quota_pool';

              return (
                <div
                  key={`${systemKey}_fb_${idx}`}
                  data-testid={`rotation-slot-${systemKey}-${idx}`}
                  className={`cc-auto-rotation-slot${isDupPrimary ? ' is-warn' : slotHealth?.isActiveCandidate ? ' is-active' : ''}`}
                >
                  <div className="cc-auto-rotation-slot-head">
                    <div className="cc-auto-rotation-slot-meta">
                      <strong style={{ color: 'var(--text-1)' }}>顺位 #{idx + 2}</strong>
                      {slotHostName && (activeHosts.length > 1 || slot.hostId) && (
                        <span className="cc-auto-num">主机 {slotHostName}</span>
                      )}
                      {isDupPrimary ? (
                        <span className="cc-auto-signal-text" data-tone="ask">
                          与主模型重复 · 轮转将跳过
                        </span>
                      ) : (
                        <>
                          {slotHealth && (
                            <span
                              className="cc-auto-signal-text"
                              data-tone={slotHealth.healthy ? 'ok' : 'ask'}
                            >
                              {slotHealth.healthy
                                ? slotHealth.usedPercent > 0
                                  ? `健康 · 已用 ${Math.round(slotHealth.usedPercent)}%`
                                  : '健康可用'
                                : slotHealth.reason || `额度已满 (${Math.round(slotHealth.usedPercent)}%)`}
                            </span>
                          )}
                          {isSamePool && (
                            <span className="cc-auto-signal-text" data-tone="ask">
                              同配额池 · 主模型耗尽时联动受限
                            </span>
                          )}
                        </>
                      )}
                      {!isDupPrimary && slotHealth?.isActiveCandidate && (
                        <span className="cc-auto-signal-text" data-tone="live">
                          当前接管顺位
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`上移 ${systemLabel} 顺位 #${idx + 2}`}
                        disabled={busy || idx === 0}
                        onClick={() => moveSlot(-1)}
                      >
                        ↑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`下移 ${systemLabel} 顺位 #${idx + 2}`}
                        disabled={busy || idx === fallbacks.length - 1}
                        onClick={() => moveSlot(1)}
                      >
                        ↓
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`移除 ${systemLabel} 顺位 #${idx + 2}`}
                        disabled={busy}
                        onClick={() => persistFallbacks(fallbacks.filter((_, i) => i !== idx), autoPoolEnabled)}
                      >
                        移除
                      </Button>
                    </div>
                  </div>
                  <div className="cc-auto-rotation-selects">
                    <StudioSelect
                      ariaLabel={`${systemLabel} 轮转备选 #${idx + 2} 执行器`}
                      value={slotSelectValue}
                      disabled={busy}
                      searchable
                      searchPlaceholder="搜索主机、Antigravity、Codex、Droid 订阅…"
                      onChange={(raw) => {
                        const parsed = parseExecutorSelectValue(raw, targetHostId);
                        if (parsed.kind === 'channel') {
                          const ch = channelById.get(parsed.channelId);
                          if (ch) {
                            const cat = resolveChannelModels(ch, undefined, effectiveCatalogs, targetHostId);
                            const picked = pickSmartSlotModel(cat, ch.carrierHarness, ch.id, null);
                            updateSlot({
                              hostId: null,
                              hostName: null,
                              harness: ch.carrierHarness,
                              channelId: ch.id,
                              channelName: ch.name,
                              model: picked.model,
                              effort: picked.effort,
                            });
                          }
                        } else {
                          const nextH = parsed.harness;
                          const nextHostId = parsed.hostId ?? targetHostId;
                          const cat = resolveHarnessModels(effectiveCatalogs, nextHostId, nextH);
                          const picked = pickSmartSlotModel(cat, nextH, null, nextHostId);
                          updateSlot({
                            hostId: nextHostId && nextHostId !== targetHostId ? nextHostId : null,
                            hostName:
                              nextHostId && nextHostId !== targetHostId
                                ? (hostById.get(nextHostId)?.name ?? null)
                                : null,
                            harness: nextH,
                            channelId: null,
                            channelName: null,
                            model: picked.model,
                            effort: picked.effort,
                          });
                        }
                      }}
                      options={slotSelectMeta.options}
                    />
                    <StudioSelect
                      ariaLabel={`${systemLabel} 轮转备选 #${idx + 2} 模型`}
                      value={slot.model || slotCat.defaultModel}
                      disabled={busy || slotModelOptions.length === 0}
                      searchable
                      allowCustomValue
                      searchPlaceholder="搜索模型 ID 或直接输入新模型…"
                      onChange={(nextModel) => {
                        const effList = slotCat.effortsForModel(nextModel);
                        const nextEff = effList.includes(slot.effort)
                          ? slot.effort
                          : effList.includes('high')
                            ? 'high'
                            : effList[effList.length - 1] || 'high';
                        updateSlot({ model: nextModel, effort: nextEff });
                      }}
                      options={slotModelOptions}
                    />
                    <StudioSelect
                      ariaLabel={`${systemLabel} 轮转备选 #${idx + 2} 思考档位`}
                      value={
                        slotEffortOptions.some((o) => o.value === slot.effort)
                          ? slot.effort
                          : slotEffortOptions[0]?.value || 'high'
                      }
                      disabled={busy || singleFixed}
                      onChange={(nextEffort) => updateSlot({ effort: nextEffort })}
                      options={slotEffortOptions}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="cc-auto-num">
          顺位策略：主模型 → 备选顺位 #2…#{Math.max(2, fallbacks.length + 1)} →{' '}
          {autoPoolEnabled ? '同宿主机富余订阅自动兜底' : '已关闭富余池自动兜底'}；备选接管不改动主绑定，主模型额度恢复后下次自动回切。
        </div>
      </div>
    );
  }

  const handleSectionTabKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    current: 'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize',
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const idx = visibleSectionTabs.indexOf(current);
    if (idx === -1) return;
    let next: 'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize' | null = null;
    if (e.key === 'ArrowRight') {
      next = visibleSectionTabs[(idx + 1) % visibleSectionTabs.length]!;
    } else if (e.key === 'ArrowLeft') {
      next = visibleSectionTabs[(idx - 1 + visibleSectionTabs.length) % visibleSectionTabs.length]!;
    } else if (e.key === 'Home') {
      next = visibleSectionTabs[0]!;
    } else if (e.key === 'End') {
      next = visibleSectionTabs[visibleSectionTabs.length - 1]!;
    }
    if (!next) return;
    e.preventDefault();
    handleSelectSectionTab(next);
    sectionTabRefs.current[next]?.focus();
  };

  return (
    <div className="cc-auto-shell">
      <div className="cc-so-root">
        <header className="cc-auto-header">
          <div className="cc-auto-title-wrap">
            <h1 className="cc-auto-title">
              {embeddedInSecondaryModal ? '定时自动化与自优化' : '定时自动化与用量统计'}
            </h1>
            <p className="cc-auto-subtitle">
              {embeddedInSecondaryModal
                ? '定时调度 · 个人记忆底座 · 沙箱自优化'
                : 'Cron 与倒计时调度 · 订阅额度与用量统计'}
            </p>
          </div>
          <div className="cc-auto-header-controls">
            <div className="cc-so-subtabs" style={{ minWidth: 0 }}>
              <div
                className="v3-segmented cc-auto-section-tabs"
                role="tablist"
                aria-label="自动化与用量分区"
              >
                <button
                  ref={(el) => {
                    sectionTabRefs.current.schedules = el;
                  }}
                  id={`${sectionTabIdPrefix}-tab-schedules`}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'schedules'}
                  aria-controls={`${sectionTabIdPrefix}-panel-schedules`}
                  tabIndex={activeTab === 'schedules' ? 0 : -1}
                  className={activeTab === 'schedules' ? 'active' : ''}
                  onKeyDown={(e) => handleSectionTabKeyDown(e, 'schedules')}
                  onClick={() => handleSelectSectionTab('schedules')}
                >
                  定时任务 ({autos.length})
                </button>
                {!embeddedInSecondaryModal && (
                  <>
                    <button
                      ref={(el) => {
                        sectionTabRefs.current.subscriptions = el;
                      }}
                      id={`${sectionTabIdPrefix}-tab-subscriptions`}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'subscriptions'}
                      aria-controls={`${sectionTabIdPrefix}-panel-subscriptions`}
                      tabIndex={activeTab === 'subscriptions' ? 0 : -1}
                      className={activeTab === 'subscriptions' ? 'active' : ''}
                      onKeyDown={(e) => handleSectionTabKeyDown(e, 'subscriptions')}
                      onClick={() => handleSelectSectionTab('subscriptions')}
                    >
                      订阅额度
                    </button>
                    <button
                      ref={(el) => {
                        sectionTabRefs.current.usage = el;
                      }}
                      id={`${sectionTabIdPrefix}-tab-usage`}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'usage'}
                      aria-controls={`${sectionTabIdPrefix}-panel-usage`}
                      tabIndex={activeTab === 'usage' ? 0 : -1}
                      className={activeTab === 'usage' ? 'active' : ''}
                      onKeyDown={(e) => handleSectionTabKeyDown(e, 'usage')}
                      onClick={() => handleSelectSectionTab('usage')}
                    >
                      用量统计
                    </button>
                  </>
                )}
                <button
                  ref={(el) => {
                    sectionTabRefs.current.evolution = el;
                  }}
                  id={`${sectionTabIdPrefix}-tab-evolution`}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'evolution'}
                  aria-controls={`${sectionTabIdPrefix}-panel-evolution`}
                  tabIndex={activeTab === 'evolution' ? 0 : -1}
                  className={activeTab === 'evolution' ? 'active' : ''}
                  onKeyDown={(e) => handleSectionTabKeyDown(e, 'evolution')}
                  onClick={() => handleSelectSectionTab('evolution')}
                >
                  自进化记忆 ({learnings.filter((l) => l.status !== 'archived' && l.scope === 'global').length})
                </button>
                <button
                  ref={(el) => {
                    sectionTabRefs.current.self_optimize = el;
                  }}
                  id={`${sectionTabIdPrefix}-tab-self_optimize`}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'self_optimize'}
                  aria-controls={`${sectionTabIdPrefix}-panel-self_optimize`}
                  tabIndex={activeTab === 'self_optimize' ? 0 : -1}
                  className={activeTab === 'self_optimize' ? 'active' : ''}
                  onKeyDown={(e) => handleSectionTabKeyDown(e, 'self_optimize')}
                  onClick={() => handleSelectSectionTab('self_optimize')}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    columnGap: 6,
                    rowGap: 2,
                    maxWidth: '100%',
                  }}
                >
                  <span>
                    CC-AGENT 自优化 ({learnings.filter((l) => l.status !== 'archived' && l.scope !== 'global').length})
                  </span>
                  {pendingApprovalRuns.length > 0 && (
                    <Badge tone="amber">待审批 {pendingApprovalRuns.length}</Badge>
                  )}
                  {pendingReviewRuns.length > 0 && (
                    <Badge tone="purple">待确认 {pendingReviewRuns.length}</Badge>
                  )}
                </button>
              </div>
            </div>
            {activeTab === 'schedules' && autos.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant={createOpen ? 'default' : 'primary'}
                aria-expanded={createOpen}
                onClick={() => {
                  setCreateOpen((v) => !v);
                  if (!createOpen && scheduleDraft) setScheduleDraft(null);
                }}
              >
                {createOpen ? '返回列表' : '+ 新建任务'}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              loading={refreshing}
              loadingLabel="刷新中…"
              disabled={refreshing || initialLoading}
              onClick={() => void refresh(true)}
            >
              刷新数据
            </Button>
          </div>
        </header>
      </div>

      {error && (
        <Banner
          tone="error"
          onDismiss={() => setError(null)}
          action={
            <Button type="button" size="sm" onClick={() => void refresh(true)}>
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

      <div
        role="tabpanel"
        id={`${sectionTabIdPrefix}-panel-${activeTab}`}
        aria-labelledby={`${sectionTabIdPrefix}-tab-${activeTab}`}
        style={{ minWidth: 0 }}
      >
      {activeTab === 'subscriptions' && (
        <SubscriptionQuotaDashboard
          embedded
          hosts={hosts}
          quotas={quotas}
          modelChannels={effectiveChannels}
          sessionTpsByTaskId={sessionTpsByTaskId}
          onOpenUsageAnalytics={() => setActiveTab('usage')}
        />
      )}

      {activeTab === 'usage' && (
        <UsageAnalyticsPage
          embedded
          projects={projects}
          hosts={hosts}
          modelChannels={effectiveChannels}
          onOpenSubscriptionBoard={() => setActiveTab('subscriptions')}
          onOpenTask={onOpenTask}
        />
      )}

      {activeTab === 'evolution' && (() => {
        const foundationHostId =
          foundationStatus?.config?.hostId ??
          activeHosts.find((h) => h.online)?.id ??
          activeHosts[0]?.id ??
          null;
        const foundSubSelect = buildSubscriptionSelectOptions({
          activeHosts,
          subscriptionCards,
          catalogs: effectiveCatalogs,
          quotas,
          enabledChannels,
          currentHostId: foundationHostId,
          currentHarness: foundHarness,
          currentChannelId: foundChannelId,
        });
        const foundExecSelectValue = foundChannelId
          ? `channel:${foundChannelId}`
          : foundSubSelect.usePerHostNative && foundationHostId
            ? `host:${foundationHostId}::builtin:${foundHarness}`
            : `builtin:${foundHarness}`;
        const activeCh = foundChannelId ? channelById.get(foundChannelId) : undefined;
        const resolvedCat = activeCh
          ? resolveChannelModels(activeCh, foundModel, effectiveCatalogs, foundationHostId)
          : resolveHarnessModels(effectiveCatalogs, foundationHostId, foundHarness, foundModel);

        const applyFoundationExecChange = async (
          nextHarness: HarnessKind,
          nextChannelId: string | null,
          nextModel: string,
          nextEffort: string,
          overrideHostId?: string | null,
        ) => {
          const targetHost = overrideHostId !== undefined ? overrideHostId : foundationHostId;
          setFoundHarness(nextHarness);
          setFoundChannelId(nextChannelId);
          setFoundModel(nextModel);
          setFoundEffort(nextEffort);
          if (foundExecMode === 'override' && overrideHostId === undefined) return;
          setEvolutionBusy('update-foundation-primary');
          setError(null);
          setNotice(null);
          try {
            const updated = await learningsApi.updateFoundationExecutor({
              hostId: targetHost,
              harness: nextHarness,
              channelId: nextChannelId,
              model: nextModel,
              effort: nextEffort,
            });
            setFoundationStatus(updated);
            const chLabel = nextChannelId ? channelById.get(nextChannelId)?.name : null;
            const hostLabel = targetHost
              ? activeHosts.find((h) => h.id === targetHost)?.name
              : null;
            setNotice(
              `已保存自进化底座洗炼模型：${hostLabel ? `[${hostLabel}] ` : ''}${chLabel ? `${chLabel} · ` : ''}${nextHarness}/${nextModel} (${nextEffort})（独立于 CC-AGENT 自优化管家）`,
            );
          } catch (err) {
            setError(formatUiError(err, '保存自进化底座洗炼模型失败'));
          } finally {
            setEvolutionBusy(null);
          }
        };

        return (
          <EvolutionFoundationPanel
            learnings={learnings}
            episodes={episodes}
            episodeCounts={episodeCounts}
            foundationStatus={foundationStatus}
            residentStatus={residentStatus}
            projects={projects}
            activeHosts={activeHosts}
            quotas={quotas}
            effectiveCatalogs={effectiveCatalogs}
            channelById={channelById}
            aiRefiningActive={aiRefiningActive}
            evolutionBusy={evolutionBusy}
            selfOptLearningOpBusy={selfOptBusy.learningOp}
            foundationFilter={foundationFilter}
            onChangeFoundationFilter={setFoundationFilter}
            foundExecMode={foundExecMode}
            onChangeFoundExecMode={setFoundExecMode}
            foundHarness={foundHarness}
            foundChannelId={foundChannelId}
            foundModel={foundModel}
            foundEffort={foundEffort}
            foundSubSelectOptions={foundSubSelect.options}
            foundExecSelectValue={foundExecSelectValue}
            foundationHostId={foundationHostId}
            onToggleAutoRefine={async () => {
              const nextEnabled = !(foundationStatus?.config?.autoRefineEnabled ?? true);
              setEvolutionBusy('toggle-auto-refine');
              setError(null);
              setNotice(null);
              try {
                const updated = await learningsApi.updateFoundationExecutor({
                  autoRefineEnabled: nextEnabled,
                });
                setFoundationStatus(updated);
                setNotice(
                  nextEnabled
                    ? '已开启底座定时增量 AI 洗炼（宿主机上线及每小时自动增量采集并洗炼高信号经验）'
                    : '已暂停底座定时增量 AI 洗炼（仍可手动点击「AI 模型洗炼」）',
                );
              } catch (err) {
                setError(formatUiError(err, '切换自动后台洗炼状态失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onRefineWithAi={async () => {
              setEvolutionBusy('refine-ai');
              setError(null);
              setNotice(null);
              try {
                const overrideSpec: DistillationExecutorSpec | undefined =
                  foundExecMode === 'override' && foundModel.trim()
                    ? {
                        harness: foundHarness,
                        channelId: foundChannelId,
                        model: foundModel.trim(),
                        effort: foundEffort,
                      }
                    : undefined;
                const res = await learningsApi.refineFoundationWithAi({
                  maxBatches: 2,
                  ...(overrideSpec ? { executorOverride: overrideSpec } : {}),
                });
                if (res.foundation) setFoundationStatus(res.foundation);
                if (res.triggered) {
                  setNotice(
                    `已启动底座 AI 语义洗炼（${res.executor?.channelName ? `${res.executor.channelName} · ` : ''}${res.executor?.harness}/${res.executor?.model}，本批 ${res.candidateCount} 条经验与表达物料${res.executor?.usedFallback && res.executor.fallbackReason ? ` · ${res.executor.fallbackReason}` : ''}）`,
                  );
                } else if (res.reason === 'no_pending_episodes') {
                  setNotice('当前没有待 AI 洗炼的高信号物料（所有有效物料已转化完毕）');
                } else if (res.reason === 'already_running') {
                  setNotice('底座 AI 洗炼会话正在后台运行，完成后自动刷新记忆库');
                } else if (res.reason === 'host_offline') {
                  setError('当前无在线宿主机，无法启动底座 AI 洗炼');
                }
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, '触发底座 AI 语义洗炼失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onRunPipeline={async () => {
              setEvolutionBusy('run-pipeline');
              setError(null);
              setNotice(null);
              try {
                const overrideSpec: DistillationExecutorSpec | undefined =
                  foundExecMode === 'override' && foundModel.trim()
                    ? {
                        harness: foundHarness,
                        channelId: foundChannelId,
                        model: foundModel.trim(),
                        effort: foundEffort,
                      }
                    : undefined;
                const res = await learningsApi.runPipeline({
                  includeExternalTranscripts: true,
                  triggerAiDistill: true,
                  ...(overrideSpec ? { executorOverride: overrideSpec } : {}),
                });
                const aiNote = res.aiDistillation?.triggered
                  ? `；已启动底座 AI 语义洗炼（${res.aiDistillation.executor?.harness}/${res.aiDistillation.executor?.model}${res.aiDistillation.executor?.usedFallback ? ' · 备用订阅兜底' : ''}，批次 ${res.aiDistillation.candidateCount} 条）`
                  : '';
                setNotice(
                  `历史清洗关联完成：清洗 ${res.stats.cleanedTurnCount} 条对话（剔除噪声 ${res.stats.droppedNoiseCount}、脱敏 ${res.stats.secretsRedactedCount}），关联 ${res.stats.correlatedArcCount} 条因果弧，强化 ${res.updatedLearningCount} 条记忆${aiNote}`,
                );
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, '执行历史对话清洗洗炼失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onSyncLiveModels={(hostId, chId) =>
              void handleSyncLiveModels({ hostId, channelId: chId })
            }
            onSelectFoundationExecutorRaw={(raw) => {
              const parsed = parseExecutorSelectValue(raw, foundationHostId);
              if (parsed.kind === 'channel') {
                const ch = channelById.get(parsed.channelId);
                if (ch) {
                  const cat = resolveChannelModels(ch, undefined, effectiveCatalogs, foundationHostId);
                  void applyFoundationExecChange(
                    ch.carrierHarness,
                    ch.id,
                    cat.defaultModel || foundModel,
                    cat.defaultEffort || 'high',
                  );
                }
              } else {
                const nextH = parsed.harness;
                const nextHostId = parsed.hostId ?? foundationHostId;
                const cat = resolveHarnessModels(effectiveCatalogs, nextHostId, nextH);
                void applyFoundationExecChange(
                  nextH,
                  null,
                  cat.defaultModel || foundModel,
                  cat.defaultEffort || 'high',
                  nextHostId && nextHostId !== foundationHostId ? nextHostId : undefined,
                );
              }
            }}
            onApplyFoundationExecChange={(h, c, m, e, overrideHostId) =>
              void applyFoundationExecChange(h, c, m, e, overrideHostId)
            }
            onPromoteCrossProject={async () => {
              setEvolutionBusy('promote-cross');
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.promoteCrossProject();
                setNotice(
                  res.promotedCount > 0
                    ? `已跨项目晋升 ${res.promotedCount} 条同构经验至全局自进化底座并同步至宿主机 ~/.agents/`
                    : '当前暂无新增跨 ≥2 个项目验证同构的待晋升规则',
                );
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, '执行跨项目共性晋升失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onRecomputeRoutingPriors={async () => {
              setEvolutionBusy('recompute-routing');
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.recomputeRoutingPriors(
                  foundationStatus?.config?.hostId ?? undefined,
                );
                setNotice(
                  `已重算个人跨引擎胜率（采集跨引擎救场 ${res.harvested.rescueHarvested} 条、黄金一次过 ${res.harvested.goldenHarvested} 条，共 ${res.priors.length} 项路由先验）`,
                );
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, '重算跨引擎路由先验失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onDistillNow={async () => {
              setEvolutionBusy('distill-now');
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.distillNow({ notifyResident: false });
                setNotice(
                  `已归并 ${res.processedCount} 条待处理操作物料，强化 ${res.updatedLearningCount} 条记忆`,
                );
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, '归并待处理物料失败'));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onApplySingleLearning={async (item) => {
              setEvolutionBusy(`apply:${item.id}`);
              setError(null);
              setNotice(null);
              try {
                const applied = await learningsApi.apply(item.id);
                if (applied.sync && applied.sync.writtenToHost === false) {
                  setNotice(
                    `已批准云端生效「${item.title}」，当前宿主机离线（重连后自动同步至 ~/.agents/）`,
                  );
                } else {
                  setNotice(`已全局生效「${item.title}」并同步至宿主机 ~/.agents/`);
                }
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, `应用「${item.title}」失败`));
              } finally {
                setEvolutionBusy(null);
              }
            }}
            onBatchLearningAction={(ids, action) => handleBatchLearningAction(ids, action, 'global')}
            renderRotationChain={() =>
              renderRotationChainSection({
                systemKey: 'foundation',
                systemLabel: '自进化底座',
                hostId: foundationHostId,
                primary: {
                  hostId: foundationHostId,
                  harness: foundHarness,
                  channelId: foundChannelId,
                  model: foundModel || resolvedCat.defaultModel,
                },
                chain: foundationStatus?.rotationChain,
                busy: evolutionBusy === 'update-foundation-chain',
                onSaveChain: async ({ fallbackExecutors, autoPoolFallbackEnabled }) => {
                  const optimisticSlots: ExecutorFallbackSlot[] = fallbackExecutors.map((item) => ({
                    ...(item.hostId
                      ? { hostId: item.hostId, hostName: hostById.get(item.hostId)?.name ?? null }
                      : {}),
                    harness: item.harness,
                    channelId: item.channelId ?? null,
                    channelName: item.channelId ? (channelById.get(item.channelId)?.name ?? null) : null,
                    model: item.model,
                    effort: item.effort || 'high',
                  }));
                  setFoundationStatus((prev) =>
                    prev && prev.rotationChain
                      ? {
                          ...prev,
                          rotationChain: {
                            ...prev.rotationChain,
                            fallbackExecutors: optimisticSlots,
                            autoPoolFallbackEnabled,
                          },
                        }
                      : prev,
                  );
                  setEvolutionBusy('update-foundation-chain');
                  setError(null);
                  setNotice(null);
                  try {
                    const updated = await learningsApi.updateFoundationExecutor({
                      fallbackExecutors,
                      autoPoolFallbackEnabled,
                    });
                    setFoundationStatus(updated);
                    setNotice(
                      `已更新自进化底座轮转备选链（${updated.rotationChain?.fallbackExecutors.length ?? fallbackExecutors.length} 个备选模型，富余池兜底：${autoPoolFallbackEnabled ? '开' : '关'}）`,
                    );
                  } catch (err) {
                    setError(formatUiError(err, '保存自进化底座轮转备选链失败'));
                  } finally {
                    setEvolutionBusy(null);
                  }
                },
              })
            }
            renderArchiveButton={renderLearningArchiveButton}
            renderRevisionsSection={renderLearningRevisionsSection}
            formatRunStatus={formatRunStatus}
          />
        );
      })()}

      {activeTab === 'self_optimize' && (() => {
        if (!optProjectAvailable) {
          const activeError = optSelectedError ?? optStatusError;
          return (
            <div className="cc-so-root" style={{ display: 'grid', gap: 10 }}>
              {managedProjectOptions.length > 0 && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))',
                    gap: 8,
                  }}
                >
                  <StudioSelect
                    ariaLabel="选择自优化目标项目"
                    value={selectedOptProjectId || selfOptStatusRaw?.project?.id || ''}
                    disabled={isGlobalActionBusy}
                    searchable
                    searchPlaceholder="搜索项目名称…"
                    onChange={(nextPid) => handleSelectOptProject(nextPid)}
                    options={managedProjectOptions}
                  />
                </div>
              )}
              {activeError && !optStatusLoading ? (
                <StatePanel
                  variant="error"
                  compact
                  title="项目自优化数据加载失败"
                  description={(() => {
                    const failedPid = activeError.projectId || '';
                    const failedLabel =
                      managedProjectOptions.find((o) => o.value === failedPid)?.label ||
                      (failedPid && failedPid !== '__default__' ? failedPid : '当前项目');
                    return `${failedLabel}：${activeError.message || '请重试加载该项目自优化数据'}（未展示旧项目的审批与问题卡）`;
                  })()}
                  actionLabel="重试加载自优化数据"
                  onAction={() => {
                    const errPid = activeError.projectId;
                    const retryPid =
                      errPid && errPid !== '__default__'
                        ? errPid
                        : selectedOptProjectIdRef.current || selectedOptProjectId || undefined;
                    setOptStatusError(null);
                    void refresh(false, retryPid);
                  }}
                />
              ) : (
                <StatePanel
                  variant="loading"
                  compact
                  title="正在加载项目自优化数据…"
                  description="切换项目期间已锁定旧项目的审批与问题卡，待新项目快照返回后自动解锁。"
                />
              )}
            </div>
          );
        }

        const activeOptProject = selfOptStatus?.project ?? residentStatus?.project ?? null;
        const activeProjectId = activeOptProjectId || selectedOptProjectId || activeOptProject?.id || null;
        const residentProjectId = residentStatus?.project?.id ?? null;
        const isResidentProject =
          !activeProjectId ||
          !residentProjectId ||
          activeProjectId === residentProjectId ||
          (activeOptProject?.name ?? '').toLowerCase() === 'cc-agent';
        const projectName = activeOptProject?.name ?? 'CC-AGENT';
        const residentHostId = optTaskMeta?.hostId ?? activeOptProject?.hostId ?? null;
        const effectiveOptHostId = optHostId ?? residentHostId;
        const activeHostObj = activeOptProject?.hostId ? hostById.get(activeOptProject.hostId) : undefined;
        const hostName =
          activeOptProject?.hostName ||
          optTaskMeta?.hostName ||
          activeHostObj?.name ||
          null;
        const selfOptHostOffline =
          activeOptProject?.hostOnline === false ||
          selfOptStatus?.projectConfig?.hostOnline === false ||
          (activeHostObj !== undefined && activeHostObj.online === false);

        // Compute effective executor spec (projectConfig.primaryExecutor for non-resident projects)
        const projPrim = !isResidentProject ? selfOptStatus?.projectConfig?.primaryExecutor ?? null : null;
        const displayOptHostId = projPrim ? (projPrim.hostId ?? activeOptProject?.hostId ?? null) : effectiveOptHostId;
        const displayOptHarness = (projPrim?.harness || optHarness) as HarnessKind;
        const displayOptChannelId = projPrim ? (projPrim.channelId ?? null) : optChannelId;
        const displayOptModel = projPrim?.model || optModel;
        const displayOptEffort = projPrim?.effort || optEffort;

        const currentRepoSlug = activeOptProject ? canonicalRepoSlugFrontend(activeOptProject) : '';
        const projectHostIdsForRepo = (() => {
          if (!currentRepoSlug) return null;
          const ids = new Set<string>();
          if (activeOptProject?.hostId) ids.add(activeOptProject.hostId);
          for (const mp of selfOptStatus?.managedProjects ?? []) {
            if (/[\\/]\.cc-worktrees(?:[\\/]|$)/i.test(mp.repoPath || '')) continue;
            if (
              canonicalRepoSlugFrontend({ name: mp.projectName, repoPath: mp.repoPath }) ===
              currentRepoSlug
            ) {
              ids.add(mp.hostId);
            }
          }
          for (const p of projects) {
            if (p.id.startsWith('proj_chat_') || /[\\/]\.cc-worktrees(?:[\\/]|$)/i.test(p.repoPath || '')) {
              continue;
            }
            if (canonicalRepoSlugFrontend(p) === currentRepoSlug) {
              ids.add(p.hostId);
            }
          }
          return ids;
        })();

        const optSubSelect = buildSubscriptionSelectOptions({
          activeHosts,
          subscriptionCards,
          catalogs: effectiveCatalogs,
          quotas,
          enabledChannels,
          currentHostId: displayOptHostId,
          currentHarness: displayOptHarness,
          currentChannelId: displayOptChannelId,
          projectHostIdsForRepo,
        });
        const optExecSelectValue = displayOptChannelId
          ? `channel:${displayOptChannelId}`
          : optSubSelect.usePerHostNative && displayOptHostId
            ? `host:${displayOptHostId}::builtin:${displayOptHarness}`
            : `builtin:${displayOptHarness}`;
        const activeCh = displayOptChannelId ? channelById.get(displayOptChannelId) : undefined;
        const resolvedCat = activeCh
          ? resolveChannelModels(activeCh, displayOptModel, effectiveCatalogs, displayOptHostId)
          : resolveHarnessModels(effectiveCatalogs, displayOptHostId, displayOptHarness, displayOptModel);
        const modelOptions = resolvedCat.models.map((m) => ({
          value: m.id,
          label: formatModelOptionLabel(m),
        }));
        if (displayOptModel && !modelOptions.some((o) => o.value === displayOptModel)) {
          modelOptions.unshift({ value: displayOptModel, label: `◎ ${displayOptModel}` });
        }
        const availableEfforts = resolvedCat.effortsForModel(displayOptModel || resolvedCat.defaultModel);
        const resolvedEfforts = availableEfforts.length > 0 ? availableEfforts : ['low', 'medium', 'high'];
        const singleFixedEffort = resolvedEfforts.length === 1;
        const effortOptions = resolvedEfforts.map((e) => {
          const baseLabel = EFFORT_LABELS[e] || e;
          return {
            value: e,
            label: singleFixedEffort ? `${baseLabel} (固定)` : baseLabel,
          };
        });

        const applyOptimizerExecChange = async (
          nextHarness: HarnessKind,
          nextChannelId: string | null,
          nextModel: string,
          nextEffort: string,
          nextHostId?: string | null,
        ) => {
          const resolvedNextHostId = nextHostId !== undefined ? nextHostId : displayOptHostId;
          patchSelfOptBusy({ primaryModel: true });
          setError(null);
          setNotice(null);

          if (!isResidentProject && activeProjectId) {
            try {
              await learningsApi.upsertProjectOptimizer(activeProjectId, {
                primaryExecutor: {
                  hostId: nextChannelId ? null : (resolvedNextHostId ?? null),
                  harness: nextHarness,
                  channelId: nextChannelId,
                  model: nextModel,
                  effort: nextEffort,
                },
              });
              setNotice(
                `已更新项目「${projectName}」自优化执行模型：${nextHarness}/${nextModel} (${nextEffort})（不影响 CC-AGENT 常驻管家）`,
              );
              await refresh(false, activeProjectId);
            } catch (err) {
              setError(formatUiError(err, `更新项目「${projectName}」自优化模型失败`));
            } finally {
              patchSelfOptBusy({ primaryModel: false });
            }
            return;
          }

          const crossHostSwitch = Boolean(
            !nextChannelId &&
              resolvedNextHostId &&
              residentHostId &&
              resolvedNextHostId !== residentHostId,
          );
          optPrimarySavingRef.current = true;
          if (resolvedNextHostId) setOptHostId(resolvedNextHostId);
          setOptHarness(nextHarness);
          setOptChannelId(nextChannelId);
          setOptModel(nextModel);
          setOptEffort(nextEffort);
          try {
            const updated = await learningsApi.updateResidentExecutor({
              ...(crossHostSwitch
                ? {
                    projectId: activeProjectId,
                    hostId: resolvedNextHostId,
                  }
                : {}),
              harness: nextHarness,
              channelId: nextChannelId,
              model: nextModel,
              effort: nextEffort,
            });
            applyResidentUpdateToLocalState(updated);
            if (updated.task) {
              setOptHostId(updated.task.hostId ?? resolvedNextHostId ?? null);
              setOptHarness(
                (updated.task.effectiveHarness || updated.task.harness || nextHarness) as HarnessKind,
              );
              setOptChannelId(
                updated.task.effectiveChannelId !== undefined
                  ? updated.task.effectiveChannelId
                  : (updated.task.channelId ?? nextChannelId),
              );
              setOptModel(updated.task.effectiveModel || updated.task.model || nextModel);
              setOptEffort(updated.task.effectiveEffort || updated.task.effort || nextEffort);
            }
            if (updated.project?.id && updated.project.id !== activeProjectId) {
              selectedOptProjectIdRef.current = updated.project.id;
              setSelectedOptProjectId(updated.project.id);
              setFindingsPage(null);
              findingsPageSeqRef.current++;
              const reqSeq = ++selfOptFetchSeqRef.current;
              setOptStatusLoading(true);
              const freshSo = await learningsApi
                .getSelfOptimization(updated.project.id)
                .catch(() => null);
              if (reqSeq === selfOptFetchSeqRef.current) {
                setOptStatusLoading(false);
                if (freshSo) {
                  setSelfOptStatusRaw(freshSo);
                  setOptSnapshotProjectIdState(freshSo.project?.id || updated.project.id);
                  setOptStatusError(null);
                } else {
                  setOptStatusError({
                    projectId: updated.project.id,
                    message: '加载切换后项目的自优化数据失败，请重试',
                  });
                }
              }
            }
            const chLabel = nextChannelId ? channelById.get(nextChannelId)?.name : null;
            const hostLabel =
              !nextChannelId && (updated.task?.hostId || resolvedNextHostId)
                ? updated.task?.hostName ||
                  hostById.get(updated.task?.hostId || resolvedNextHostId || '')?.name ||
                  null
                : null;
            setNotice(
              `已同步 CC-AGENT 自优化管家模型：${hostLabel && activeHosts.length > 1 ? `[主机 ${hostLabel}] ` : ''}${chLabel ? `${chLabel} · ` : ''}${updated.task?.effectiveHarness ?? nextHarness}/${updated.task?.effectiveModel ?? nextModel} (${updated.task?.effectiveEffort ?? nextEffort})（与工作台常驻会话双向同步，独立于底座洗炼模型）`,
            );
          } catch (err) {
            setOptHostId(boundOptHostId);
            setOptHarness(boundOptHarness);
            setOptChannelId(boundOptChannelId);
            if (boundOptModel) setOptModel(boundOptModel);
            if (boundOptEffort) setOptEffort(boundOptEffort);
            setError(formatUiError(err, '更新 CC-AGENT 自优化管家模型失败'));
          } finally {
            optPrimarySavingRef.current = false;
            patchSelfOptBusy({ primaryModel: false });
          }
        };

        const effectiveRotationChain: ExecutorRotationChainView | undefined = !isResidentProject && selfOptStatus?.projectConfig
          ? {
              fallbackExecutors: selfOptStatus.projectConfig.fallbackExecutors,
              autoPoolFallbackEnabled: selfOptStatus.projectConfig.autoPoolFallbackEnabled,
              slots: selfOptStatus.rotationChain?.slots ?? [],
              effectiveNext: selfOptStatus.rotationChain?.effectiveNext ?? null,
            }
          : selfOptStatus?.rotationChain ?? residentStatus?.rotationChain;

        return (
          <>
            {selfOptSubView === 'explore' && findingsPageError && (
              <Banner
                tone="error"
                action={
                  <Button type="button" size="sm" onClick={handleRetryFindings}>
                    重试加载问题池
                  </Button>
                }
              >
                {findingsPageError}
              </Banner>
            )}
            <FeatureModuleExpansionContext.Provider value={moduleExpansion}>
            <OptimizationReviewDiffContext.Provider value={{
              getBlock: (runId) => getOptimizationDiffBlock(diffReadsByRunId[runId]),
              retry: (runId) => void toggleOptimizationRunDiff(runId, true),
            }}>
            <SelfOptimizeWorkspace
            selfOptStatus={effectiveSelfOptStatus}
            residentStatus={residentStatus}
            foundationStatus={foundationStatus}
            learnings={learnings}
            selectedOptProjectId={selectedOptProjectId}
            managedProjectOptions={managedProjectOptions}
            projectName={projectName}
            hostName={hostName}
            hostOffline={selfOptHostOffline}
            showHostInMeta={activeHosts.length > 1}
            isResidentProject={isResidentProject}
            optTaskMeta={optTaskMeta}
            boundOptHarness={displayOptHarness}
            boundOptModel={displayOptModel || resolvedCat.defaultModel}
            boundOptEffort={displayOptEffort}
            hasActiveOptRun={hasActiveOptRun}
            pollDegraded={pollErrorCount >= 2}
            pendingReviewRuns={pendingReviewRuns}
            pendingApprovalRuns={pendingApprovalRuns}
            optimizationRuns={optimizationRuns}
            optimizationFindings={effectiveOptimizationFindings}
            subView={selfOptSubView}
            onChangeSubView={setSelfOptSubView}
            findingStatusFilter={findingStatusFilter}
            findingSurfaceFilter={findingSurfaceFilter}
            showAllFindings={showAllFindings}
            optRunFilter={optRunFilter}
            showAllOptRuns={showAllOptRuns}
            selfOptFilter={selfOptFilter}
            expandedDiffRunId={expandedDiffRunId}
            loadingDiffRunId={loadingDiffRunId}
            activeDiffSliceByRunId={diffSliceFilterByRunId}
            rejectNoteByRunId={rejectNoteByRunId}
            showRejectNoteRunId={showRejectNoteRunId}
            showHistoryRejectNoteRunId={showHistoryRejectNoteRunId}
            quickFeedback={quickFeedback}
            roleDraftDirty={roleDraftDirty}
            busyScopes={effectiveSelfOptBusy}
            optExecSelectValue={optExecSelectValue}
            optExecOptions={optSubSelect.options}
            optModelValue={displayOptModel || resolvedCat.defaultModel}
            optModelOptions={modelOptions}
            optEffortValue={
              effortOptions.some((o) => o.value === displayOptEffort)
                ? displayOptEffort
                : effortOptions[0]?.value || 'high'
            }
            optEffortOptions={effortOptions}
            singleFixedEffort={singleFixedEffort}
            effectiveCatalogs={effectiveCatalogs}
            channelById={channelById}
            effectiveOptHostId={displayOptHostId}
            formatRunStatus={formatRunStatus}
            renderDiffBox={renderOptimizationDiffBox}
            renderRotationChain={() =>
              renderRotationChainSection({
                systemKey: 'resident',
                systemLabel: 'CC-AGENT 自优化管家',
                hostId: displayOptHostId,
                primary: {
                  hostId: displayOptHostId,
                  harness: displayOptHarness,
                  channelId: displayOptChannelId,
                  model: displayOptModel || resolvedCat.defaultModel,
                },
                chain: effectiveRotationChain,
                busy: selfOptBusy.rotationChain,
                projectHostIdsForRepo,
                onSaveChain: async ({ fallbackExecutors, autoPoolFallbackEnabled }) => {
                  const optimisticSlots: ExecutorFallbackSlot[] = fallbackExecutors.map((item) => ({
                    ...(item.hostId
                      ? { hostId: item.hostId, hostName: hostById.get(item.hostId)?.name ?? null }
                      : {}),
                    harness: item.harness,
                    channelId: item.channelId ?? null,
                    channelName: item.channelId ? (channelById.get(item.channelId)?.name ?? null) : null,
                    model: item.model,
                    effort: item.effort || 'high',
                  }));
                  patchSelfOptBusy({ rotationChain: true });
                  setError(null);
                  setNotice(null);

                  if (!isResidentProject && activeProjectId) {
                    try {
                      await learningsApi.upsertProjectOptimizer(activeProjectId, {
                        fallbackExecutors,
                        autoPoolFallbackEnabled,
                      });
                      setNotice(
                        `已更新项目「${projectName}」轮转备选链（${fallbackExecutors.length} 个备选模型，富余池兜底：${autoPoolFallbackEnabled ? '开' : '关'}）`,
                      );
                      await refresh(false, activeProjectId);
                    } catch (err) {
                      setError(formatUiError(err, `保存项目「${projectName}」轮转备选链失败`));
                    } finally {
                      patchSelfOptBusy({ rotationChain: false });
                    }
                    return;
                  }

                  setResidentStatus((prev) =>
                    prev && prev.rotationChain
                      ? {
                          ...prev,
                          rotationChain: {
                            ...prev.rotationChain,
                            fallbackExecutors: optimisticSlots,
                            autoPoolFallbackEnabled,
                          },
                        }
                      : prev,
                  );
                  setSelfOptStatusRaw((prev) =>
                    prev && prev.rotationChain
                      ? {
                          ...prev,
                          rotationChain: {
                            ...prev.rotationChain,
                            fallbackExecutors: optimisticSlots,
                            autoPoolFallbackEnabled,
                          },
                        }
                      : prev,
                  );
                  try {
                    const updated = await learningsApi.updateResidentExecutor({
                      fallbackExecutors,
                      autoPoolFallbackEnabled,
                    });
                    applyResidentUpdateToLocalState(updated);
                    setNotice(
                      `已更新 CC-AGENT 自优化管家轮转备选链（${updated.rotationChain?.fallbackExecutors.length ?? fallbackExecutors.length} 个备选模型，富余池兜底：${autoPoolFallbackEnabled ? '开' : '关'}）`,
                    );
                  } catch (err) {
                    setError(formatUiError(err, '保存 CC-AGENT 自优化管家轮转备选链失败'));
                  } finally {
                    patchSelfOptBusy({ rotationChain: false });
                  }
                },
              })
            }
            renderArchiveButton={renderLearningArchiveButton}
            renderRevisionsSection={renderLearningRevisionsSection}
            onSelectProject={handleSelectOptProject}
            onRetryPoll={() => {
              setPollErrorCount(0);
              void refresh(false, activeProjectId ?? undefined);
            }}
            onOpenResidentSession={async () => {
              patchSelfOptBusy({ openResident: true });
              setError(null);
              try {
                const ensured = optTaskMeta
                  ? { task: optTaskMeta }
                  : await learningsApi.ensureResident();
                if ('provisioned' in ensured) setResidentStatus(ensured as ResidentEvolutionStatus);
                if (ensured.task?.id) {
                  onOpenTask(ensured.task.id);
                } else {
                  await refresh(false, activeProjectId ?? undefined);
                }
              } catch (err) {
                setError(formatUiError(err, '进入常驻自优化会话失败'));
              } finally {
                patchSelfOptBusy({ openResident: false });
              }
            }}
            onRunPrimarySmartScan={async () => {
              const pid = requireOptProjectId();
              if (!pid) {
                setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
                return;
              }
              if (selfOptStatus?.featureTree?.domains?.length) {
                await handleRunFeatureTree();
                return;
              }
              patchSelfOptBusy({ sandboxRun: 'isolated-run' });
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.triggerProjectOptimizationRun(pid);
                const claimedIds = readClaimedFindingIdsFromRun(res.run);
                const wasExisting = optimizationRuns.some((r) => r.id === res.run.id);
                setNotice(
                  wasExisting
                    ? `已有隔离 Worktree 沙箱运行 ${res.run.id}（${res.run.status} · 分支 ${res.run.branchName || res.run.id}）正在执行，未重复启动${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项（${claimedIds.join(', ')}）` : ''}`
                    : `已启动隔离 Worktree 自优化沙箱 ${res.run.id}（分支 ${res.run.branchName || res.run.id} · ${res.run.harness}/${res.run.model}${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项（${claimedIds.join(', ')}）` : ''}，完成后自动运行四重门禁）`,
                );
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, '启动隔离 Worktree 巡检失败'));
              } finally {
                patchSelfOptBusy({ sandboxRun: null });
              }
            }}
            onTriggerGlobalScan={async () => {
              const targetPid = requireOptProjectId();
              if (!targetPid) {
                setError('当前自优化项目数据尚未加载完成，请等待切换完成或重试加载后再操作');
                return;
              }
              patchSelfOptBusy({ sandboxRun: 'trigger-scan' });
              setError(null);
              setNotice(null);
              try {
                const res = (await learningsApi.triggerScan(targetPid)) as {
                  ok: boolean;
                  runId: string;
                  status: string;
                  taskId: string | null;
                  optimizationRunId?: string;
                  disposalPolicy?: 'auto_merge_low_risk' | 'review_card';
                  claimedFindingIds?: string[];
                  runStatus?: string;
                  run?: ProjectOptimizationRunItem;
                };
                const claimedIds = res.run
                  ? readClaimedFindingIdsFromRun(res.run)
                  : Array.isArray(res.claimedFindingIds)
                    ? res.claimedFindingIds
                    : [];
                let receiptError: string | null = null;
                let receiptNotice: string | null = null;
                if (res.status === 'failed') {
                  receiptError = '重新发起自优化失败，请检查常驻管家状态后重试';
                } else if (
                  res.status === 'skipped_busy' ||
                  res.status === 'skipped_offline'
                ) {
                  receiptError = `重新发起自优化未执行（状态：${formatRunStatus(res.status)}），请稍后重试`;
                } else if (res.optimizationRunId || res.disposalPolicy === 'review_card') {
                  const runLabel = res.optimizationRunId
                    ? `运行 ${res.optimizationRunId}${res.runStatus ? `（${res.runStatus}）` : ''}`
                    : '隔离 Worktree 自优化沙箱';
                  receiptNotice = `${runLabel}${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项问题（${claimedIds.join(', ')}）` : ''}${
                    res.disposalPolicy === 'review_card'
                      ? '：完成修复并通过四重门禁后将生成「待人工确认合入提案」'
                      : '：四重门禁全绿后将自动合入主分支，本页将自动轮询更新进度'
                  }`;
                } else {
                  receiptNotice = `已触发 CC-AGENT ${selfOptStatus?.auditDimensions?.length ?? 6} 维全局自优化扫描（状态：${formatRunStatus(res.status)}）`;
                }
                await refresh(false, targetPid);
                if (receiptError) setError(receiptError);
                else if (receiptNotice) setNotice(receiptNotice);
              } catch (err) {
                setError(formatUiError(err, '触发全局自优化扫描失败'));
              } finally {
                patchSelfOptBusy({ sandboxRun: null });
              }
            }}
            onTriggerBroadDiscovery={handleTriggerBroadDiscovery}
            onRunFeatureTree={handleRunFeatureTree}
            onSyncFeatureTree={handleSyncFeatureTree}
            onRepairFindings={handleRepairFindings}
            onUpdateFindingStatus={handleUpdateFindingStatus}
            onBatchUpdateFindingsStatus={handleBatchUpdateFindingsStatus}
            onDedupeFindings={handleDedupeFindings}
            onDelegateAllFindings={handleDelegateAllFindings}
            onPauseDelegateAllFindings={handlePauseDelegateAllFindings}
            onTriggerDimensionScan={async (slug, title, index, total) => {
              const pid = requireOptProjectId();
              if (!pid) return;
              patchSelfOptBusy({ sandboxRun: `dim-scan:${slug}` });
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.triggerProjectOptimizationRun(pid, {
                  auditDimensionSlug: slug,
                });
                const wasExisting = optimizationRuns.some((r) => r.id === res.run.id);
                const claimedIds = readClaimedFindingIdsFromRun(res.run);
                setNotice(
                  wasExisting
                    ? `已有隔离沙箱运行 ${res.run.id}（${res.run.status}）正在执行，未重复启动「${title}」`
                    : `已定向启动「维度 ${index + 1}/${total} · ${title}」隔离沙箱 ${res.run.id}（分支 ${res.run.branchName || res.run.id} · ${res.run.harness}/${res.run.model}${claimedIds.length > 0 ? ` · 已认领 ${claimedIds.length} 项（${claimedIds.join(', ')}）` : ''}）`,
                );
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, `定向启动维度「${title}」巡检失败`));
              } finally {
                patchSelfOptBusy({ sandboxRun: null });
              }
            }}
            onSandboxToolApproval={(approvalId, decision, runId) =>
              void handleSandboxToolApproval(approvalId, decision, runId)
            }
            onDisposeRun={(run, action, note) => void handleDisposeOptimizationRun(run, action, note)}
            onBatchDiscardPendingReviews={handleBatchDiscardPendingReviews}
            onToggleDiff={(runId) => void toggleOptimizationRunDiff(runId)}
            onFocusDiffSlice={(runId, sliceId) => focusOptimizationRunDiffSlice(runId, sliceId)}
            onSetShowRejectNoteRunId={setShowRejectNoteRunId}
            onSetShowHistoryRejectNoteRunId={setShowHistoryRejectNoteRunId}
            onChangeRejectNote={(runId, val) =>
              setRejectNoteByRunId((prev) => ({ ...prev, [runId]: val }))
            }
            onChangeFindingStatusFilter={handleSelectFindingStatus}
            onChangeFindingSurfaceFilter={handleSelectFindingSurface}
            onToggleShowAllFindings={() => setShowAllFindings((prev) => !prev)}
            onChangeOptRunFilter={setOptRunFilter}
            onToggleShowAllOptRuns={() => setShowAllOptRuns((prev) => !prev)}
            onChangeSelfOptFilter={setSelfOptFilter}
            onUpdateDisposalPolicy={async (val) => {
              const pid = requireOptProjectId();
              if (!pid) return;
              patchSelfOptBusy({ policySave: 'update-proj-policy' });
              setError(null);
              setNotice(null);
              try {
                await learningsApi.upsertProjectOptimizer(pid, {
                  disposalPolicy: val,
                  enabled: true,
                });
                setNotice(
                  val === 'auto_merge_low_risk'
                    ? '已设为「全绿自动合入」：四重门禁全绿即自动合入主分支'
                    : '已设为「待确认提案卡」：四重门禁通过后等待你一键合入',
                );
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, '更新项目自优化合入策略失败'));
              } finally {
                patchSelfOptBusy({ policySave: null });
              }
            }}
            onUpdateUiDisposalPolicy={async (val) => {
              const pid = requireOptProjectId();
              if (!pid) return;
              patchSelfOptBusy({ policySave: 'update-ui-policy' });
              setError(null);
              setNotice(null);
              try {
                await learningsApi.upsertProjectOptimizer(pid, {
                  uiDisposalPolicy: val,
                  enabled: true,
                });
                setNotice(
                  val === 'review_card'
                    ? '已设为「显性 UI 变更生成预览确认卡」：前端界面/交互升级过门禁后等你一眼审查 Diff 再合入'
                    : '已设为「显性 UI 变更全绿自动合入」：显性界面与交互升级通过四重门禁后将直接自动合入主分支',
                );
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, '更新显性 UI 变更策略失败'));
              } finally {
                patchSelfOptBusy({ policySave: null });
              }
            }}
            onToggleProjectEnabled={async () => {
              const pid = requireOptProjectId();
              if (!pid) return;
              const nextEnabled = !(selfOptStatus?.projectConfig?.enabled ?? true);
              patchSelfOptBusy({ policySave: 'toggle-proj-opt' });
              setError(null);
              setNotice(null);
              try {
                await learningsApi.upsertProjectOptimizer(pid, { enabled: nextEnabled });
                setNotice(nextEnabled ? '已为当前项目启用定时自优化管家' : '已暂停当前项目的定时自优化');
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, '切换项目自优化开关失败'));
              } finally {
                patchSelfOptBusy({ policySave: null });
              }
            }}
            onSynthesizeBench={async () => {
              const pid = requireOptProjectId();
              if (!pid) return;
              patchSelfOptBusy({ policySave: 'synth-bench' });
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.synthesizeProjectBench(pid);
                setNotice(
                  `已合成项目热力图与不变量基准（分析 ${res.config.hotspotSummary.commitsAnalyzed} 次提交，验证命令 ${res.config.verifyCommands.length} 条）`,
                );
                await refresh(false, pid);
              } catch (err) {
                setError(formatUiError(err, '合成项目历史基准失败'));
              } finally {
                patchSelfOptBusy({ policySave: null });
              }
            }}
            onSelectExecutorRaw={(raw) => {
              const parsed = parseExecutorSelectValue(raw, displayOptHostId);
              if (parsed.kind === 'channel') {
                const ch = channelById.get(parsed.channelId);
                if (ch) {
                  const cat = resolveChannelModels(
                    ch,
                    undefined,
                    effectiveCatalogs,
                    displayOptHostId,
                  );
                  void applyOptimizerExecChange(
                    ch.carrierHarness,
                    ch.id,
                    cat.defaultModel || displayOptModel,
                    cat.defaultEffort || 'high',
                    displayOptHostId,
                  );
                }
              } else {
                const nextH = parsed.harness;
                const nextHostId = parsed.hostId ?? displayOptHostId;
                const cat = resolveHarnessModels(effectiveCatalogs, nextHostId, nextH);
                void applyOptimizerExecChange(
                  nextH,
                  null,
                  cat.defaultModel || displayOptModel,
                  cat.defaultEffort || 'high',
                  nextHostId,
                );
              }
            }}
            onSelectModel={(nextModel) => {
              const effList = resolvedCat.effortsForModel(nextModel);
              const nextEff = effList.includes(displayOptEffort)
                ? displayOptEffort
                : effList.includes('high')
                  ? 'high'
                  : effList[effList.length - 1] || 'high';
              void applyOptimizerExecChange(displayOptHarness, displayOptChannelId, nextModel, nextEff);
            }}
            onSelectEffort={(nextEffort) => {
              void applyOptimizerExecChange(
                displayOptHarness,
                displayOptChannelId,
                displayOptModel || resolvedCat.defaultModel,
                nextEffort,
              );
            }}
            onSyncLiveModels={() =>
              void handleSyncLiveModels({
                hostId: displayOptHostId,
                channelId: displayOptChannelId,
              })
            }
            onSaveRoleExecutors={handleSaveRoleExecutors}
            onRoleDraftDirtyChange={setRoleDraftDirty}
            onChangeQuickFeedback={setQuickFeedback}
            onSubmitQuickFeedback={async () => {
              const msg = quickFeedback.trim();
              if (!msg) return;
              patchSelfOptBusy({ feedback: true });
              setError(null);
              setNotice(null);
              try {
                const res = await learningsApi.sendFeedback({
                  message: msg,
                  ...(activeProjectId ? { projectId: activeProjectId } : {}),
                });
                setQuickFeedback('');
                setNotice(
                  res.delivery === 'queued'
                    ? '已将问题反馈入队至 CC-AGENT 常驻自优化管家（当前会话空闲后自动结合底座意图转译修复）'
                    : '已派发至 CC-AGENT 常驻自优化管家（自动结合底座意图转译定位根因）',
                );
                await refresh(false, activeProjectId ?? undefined);
              } catch (err) {
                setError(formatUiError(err, '提交 CC-AGENT 使用反馈失败'));
              } finally {
                patchSelfOptBusy({ feedback: false });
              }
            }}
            onApplyLearning={async (item) => {
              patchSelfOptBusy({ learningOp: `apply:${item.id}` });
              setError(null);
              setNotice(null);
              try {
                const applied = await learningsApi.apply(item.id);
                if (applied.sync && applied.sync.writtenToHost === false) {
                  setNotice(
                    `已批准云端生效「${item.title}」，当前宿主机离线（重连后可重新应用同步至仓库）`,
                  );
                } else {
                  setNotice(`已应用项目规范「${item.title}」并同步 CLAUDE.md / GEMINI.md`);
                }
                await refresh(false, activeProjectId ?? undefined);
              } catch (err) {
                setError(formatUiError(err, `应用「${item.title}」失败`));
              } finally {
                patchSelfOptBusy({ learningOp: null });
              }
            }}
            onBatchLearningAction={(ids, action) =>
              handleBatchLearningAction(ids, action, 'project')
            }
            onOpenFoundationTab={() => handleSelectSectionTab('evolution')}
            onOpenTask={onOpenTask}
          />
            </OptimizationReviewDiffContext.Provider>
            </FeatureModuleExpansionContext.Provider>
            {selfOptSubView === 'explore' && (findingsPageLoading || findingsHasMore) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--well)',
                  border: '1px solid var(--hair)',
                }}
              >
                <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {findingsPageLoading
                    ? '正在从服务端按当前状态与维度筛选问题条目…'
                    : `当前已加载 ${filteredFindings.length} / 共 ${findingsFilterTotal} 条匹配问题`}
                </span>
                {findingsHasMore && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="findings-load-more"
                    loading={findingsPageLoadingMore}
                    loadingLabel="加载中…"
                    onClick={handleLoadMoreFindings}
                  >
                    继续加载（已加载 {filteredFindings.length} / 共 {findingsFilterTotal} 条）
                  </Button>
                )}
              </div>
            )}
          </>
        );
      })()}

      {activeTab === 'schedules' && (
        <SchedulesWorkspace
          autos={autos}
          runs={runs}
          projects={projects}
          tasks={tasks}
          hostById={hostById}
          autoById={autoById}
          enabledChannels={enabledChannels}
          channelById={channelById}
          effectiveCatalogs={effectiveCatalogs}
          selfOptStatus={selfOptStatus}
          selectedOptProjectId={selectedOptProjectId}
          initialLoading={initialLoading}
          loadFailed={loadFailed}
          error={error}
          busyKey={busyKey}
          createOpen={createOpen}
          onChangeCreateOpen={setCreateOpen}
          showAllRuns={showAllRuns}
          onToggleShowAllRuns={() => setShowAllRuns((v) => !v)}
          mode={mode}
          onChangeMode={(next) => {
            const wasDefaultCron = Object.values(DEFAULT_CRON_BY_MODE).includes(cronExpr.trim());
            setMode(next);
            setFormError(null);
            if (next === 'watchdog_task') {
              setTriggerKind('cron');
              if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.watchdog_task);
              setOfflinePolicy('skip');
            } else if (next === 'wake_task') {
              if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.wake_task);
              setOfflinePolicy('skip');
            } else if (next === 'backlog_drain') {
              setTriggerKind('cron');
              if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.backlog_drain);
              setOfflinePolicy('queue');
              const nonChatFallback = projects.find((p) => !p.id.startsWith('proj_chat_'))?.id;
              const defaultOptPid =
                (selectedOptProjectId && !selectedOptProjectId.startsWith('proj_chat_')
                  ? selectedOptProjectId
                  : null) ||
                (selfOptStatus?.project?.id && !selfOptStatus.project.id.startsWith('proj_chat_')
                  ? selfOptStatus.project.id
                  : null) ||
                nonChatFallback;
              if (defaultOptPid) setProjectId(defaultOptPid);
              if (!name.trim()) setName('每日凌晨并发修复功能树与问题池全部待修');
            } else {
              if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.task);
              setOfflinePolicy('queue');
            }
          }}
          projectId={projectId}
          onChangeProjectId={setProjectId}
          targetTaskId={targetTaskId}
          onChangeTargetTaskId={setTargetTaskId}
          name={name}
          onChangeName={setName}
          triggerKind={triggerKind}
          onChangeTriggerKind={setTriggerKind}
          delayMinutes={delayMinutes}
          onChangeDelayMinutes={setDelayMinutes}
          cronExpr={cronExpr}
          onChangeCronExpr={setCronExpr}
          drainPreset={drainPreset}
          onChangeDrainPreset={setDrainPreset}
          harness={harness}
          channelId={channelId}
          autoModel={autoModel}
          autoEffort={autoEffort}
          onSelectCreateExecutor={(raw, createHostId) => {
            if (raw.startsWith('channel:')) {
              const cid = raw.slice('channel:'.length);
              const ch = channelById.get(cid);
              if (ch) {
                const cat = resolveChannelModels(ch, undefined, effectiveCatalogs, createHostId);
                setChannelId(ch.id);
                setHarness(ch.carrierHarness);
                setAutoModel(cat.defaultModel || '');
                setAutoEffort(cat.defaultEffort || 'high');
              }
            } else {
              const nextH = (raw.replace(/^builtin:/, '') || 'codex') as HarnessKind;
              const cat = resolveHarnessModels(effectiveCatalogs, createHostId, nextH);
              setChannelId(null);
              setHarness(nextH);
              setAutoModel(cat.defaultModel || '');
              setAutoEffort(cat.defaultEffort || 'high');
            }
          }}
          onSelectCreateModel={(nextModel, effs) => {
            setAutoModel(nextModel);
            if (effs.length > 0 && !effs.includes(autoEffort)) {
              setAutoEffort(effs.includes('high') ? 'high' : effs[effs.length - 1] || 'high');
            }
          }}
          onChangeAutoEffort={setAutoEffort}
          offlinePolicy={offlinePolicy}
          onChangeOfflinePolicy={setOfflinePolicy}
          prompt={prompt}
          onChangePrompt={setPrompt}
          formError={formError}
          onClearFormError={() => setFormError(null)}
          onCreate={() => void handleCreate()}
          scheduleDraft={scheduleDraft}
          scheduleDirty={scheduleDirty}
          scheduleEditError={scheduleEditError}
          savingScheduleId={savingScheduleId}
          onStartEdit={startScheduleEdit}
          onUpdateDraft={(next) => {
            setScheduleDraft(next);
            setScheduleEditError(null);
          }}
          onCancelEdit={() => setScheduleDraft(null)}
          onSaveEdit={(item, draft) => void saveScheduleEdit(item, draft)}
          onToggleEnabled={async (a) => {
            const toggleKey = `toggle:${a.id}`;
            setBusyKey(toggleKey);
            setError(null);
            setNotice(null);
            try {
              await automationsApi.update(a.id, { enabled: !a.enabled });
              setNotice(a.enabled ? `已暂停「${a.name}」` : `已启用「${a.name}」`);
              await refresh(false);
            } catch (err) {
              setError(formatUiError(err, '更新状态失败'));
            } finally {
              setBusyKey(null);
            }
          }}
          onTriggerNow={async (a) => {
            const triggerKey = `trigger:${a.id}`;
            setBusyKey(triggerKey);
            setError(null);
            setNotice(null);
            try {
              const r = await automationsApi.trigger(a.id);
              setNotice(`已触发「${a.name}」（状态：${formatRunStatus(r.status)}）`);
              await refresh(false);
            } catch (err) {
              setError(formatUiError(err, '手动触发失败'));
            } finally {
              setBusyKey(null);
            }
          }}
          armedDeleteId={deleteConfirm.armedKey}
          onRequestDelete={(a) =>
            deleteConfirm.trigger(a.id, async () => {
              const delKey = `delete:${a.id}`;
              setBusyKey(delKey);
              setError(null);
              setNotice(null);
              try {
                await automationsApi.delete(a.id);
                setNotice(`已删除定时任务「${a.name}」`);
                await refresh(false);
              } catch (err) {
                setError(formatUiError(err, `删除定时任务「${a.name}」失败`));
              } finally {
                setBusyKey(null);
              }
            })
          }
          onOpenTask={onOpenTask}
          onOpenBacklogForProject={handleOpenBacklogForProject}
          onRefresh={() => void refresh(true)}
          formatRunStatus={formatRunStatus}
          parseBacklogDrainSpec={parseBacklogDrainSpecClient}
        />
      )}
      </div>
    </div>
  );
}
