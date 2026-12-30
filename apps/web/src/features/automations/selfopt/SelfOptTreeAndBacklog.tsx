import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react';
import { AlertCircleIcon, ChevronDownIcon, FilterFunnelIcon, MoreHorizontalIcon, SearchIcon, WorkflowIcon } from '../../../components/ui/icons';
import { Badge, Button } from '../../../components/ui/primitives';
import { hasActiveConfirmArm, useConfirmArm } from '../../../components/ui/ConfirmArm';
import type {
  BacklogDrainMode,
  CcAgentSelfOptimizationStatus,
  OptimizationFindingSurface,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
} from '../../../lib/api';
import { hasVisibleChildPopover } from '../../../lib/useModalFocus';
import { FeatureTreePanel } from '../FeatureTreePipelinePanels';
import { SelfOptFindingSheet } from './SelfOptFindingSheet';
import {
  formatFindingSeverityMeta,
  type SelfOptBusyScopes,
} from './types';

export type FindingSeverityFilter = 'all' | 'high' | 'medium' | 'low' | 'poisoned';
export type DelegateModePreset = 'serial_1' | 'parallel_2' | 'parallel_3';

function presetToPayload(preset: DelegateModePreset): { mode: BacklogDrainMode; maxConcurrency: number } {
  if (preset === 'parallel_2') return { mode: 'parallel', maxConcurrency: 2 };
  if (preset === 'parallel_3') return { mode: 'parallel', maxConcurrency: 3 };
  return { mode: 'serial', maxConcurrency: 1 };
}

function stateToPreset(mode?: BacklogDrainMode, maxConcurrency?: number): DelegateModePreset {
  if (mode === 'parallel') {
    return (maxConcurrency ?? 2) >= 3 ? 'parallel_3' : 'parallel_2';
  }
  return 'serial_1';
}

export interface SelfOptTreeAndBacklogProps {
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  latestRun: ProjectOptimizationRunItem | null;
  optimizationFindings: ProjectOptimizationFindingItem[];
  findingStatusFilter: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all';
  findingSurfaceFilter: 'all' | OptimizationFindingSurface;
  showAllFindings: boolean;
  hasActiveOptRun: boolean;
  activeRunningCount?: number;
  hostOffline: boolean;
  activeProjectId: string | null;
  busyScopes: SelfOptBusyScopes;
  onChangeFindingStatusFilter: (next: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all') => void;
  onChangeFindingSurfaceFilter: (next: 'all' | OptimizationFindingSurface) => void;
  onToggleShowAllFindings: () => void;
  onRunFeatureTree: (opts?: { node?: ProjectFeatureNodeItem; domain?: ProjectFeatureDomainItem }) => Promise<void>;
  onSyncFeatureTree: () => Promise<void>;
  onTriggerBroadDiscovery: () => Promise<void>;
  onRepairFindings: (findingIds: string[], auditDimensionSlug?: string | null) => Promise<void>;
  onUpdateFindingStatus: (finding: ProjectOptimizationFindingItem, nextStatus: 'open' | 'dismissed') => Promise<void>;
  onBatchUpdateFindingsStatus?: (findingIds: string[], nextStatus: 'open' | 'dismissed') => Promise<boolean>;
  onDedupeFindings?: () => Promise<void>;
  onDelegateAllFindings?: (opts: { mode: BacklogDrainMode; maxConcurrency: number }) => Promise<void>;
  onPauseDelegateAllFindings?: () => Promise<void>;
  onOpenReviewInbox?: () => void;
  onTriggerDimensionScan: (slug: string, title: string, index: number, total: number) => Promise<void>;
}

const MAX_SANDBOX_BATCH_FINDINGS = 50;
const SURFACE_LABELS = {
  ui_ux: '界面与交互',
  cloud: '云端',
  host: '宿主机',
  boundary: '六维边界',
  tests: '测试缺口',
} satisfies Record<OptimizationFindingSurface, string>;

export function SelfOptTreeAndBacklog({
  selfOptStatus,
  latestRun,
  optimizationFindings,
  findingStatusFilter,
  findingSurfaceFilter,
  showAllFindings,
  hasActiveOptRun,
  activeRunningCount = 0,
  hostOffline,
  activeProjectId,
  busyScopes,
  onChangeFindingStatusFilter,
  onChangeFindingSurfaceFilter,
  onToggleShowAllFindings,
  onRunFeatureTree,
  onSyncFeatureTree,
  onTriggerBroadDiscovery,
  onRepairFindings,
  onUpdateFindingStatus,
  onBatchUpdateFindingsStatus,
  onDedupeFindings,
  onDelegateAllFindings,
  onPauseDelegateAllFindings,
  onOpenReviewInbox,
  onTriggerDimensionScan,
}: SelfOptTreeAndBacklogProps) {
  const [nodeFilterKey, setNodeFilterKey] = useState<string | null>(null);
  const [severityFilter, setSeverityFilter] = useState<FindingSeverityFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [disclosureFocus, setDisclosureFocus] = useState<string | null>(null);
  const [detailFindingId, setDetailFindingId] = useState<string | null>(null);
  const filterId = useId();
  const treeId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const treeButtonRef = useRef<HTMLButtonElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  const holdRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const backlogRef = useRef<HTMLDivElement | null>(null);
  const dedupeInFlightRef = useRef(false);
  const batchDismissConfirm = useConfirmArm(3500);

  const findingsSummary = selfOptStatus?.findingsSummary ?? null;
  const drainState = selfOptStatus?.projectConfig?.backlogDrainState ?? null;
  const drainActive = Boolean(drainState?.active);
  const [delegatePreset, setDelegatePreset] = useState<DelegateModePreset>(() =>
    drainState ? stateToPreset(drainState.mode, drainState.maxConcurrency) : 'parallel_2',
  );

  // Keep preset aligned when switching projects or when server drain state updates
  useEffect(() => {
    if (drainState) {
      setDelegatePreset(stateToPreset(drainState.mode, drainState.maxConcurrency));
    }
  }, [activeProjectId, drainState?.mode, drainState?.maxConcurrency]);

  // Reset transient filters & selections when switching project
  useEffect(() => {
    setSelectedIds(new Set());
    setNodeFilterKey(null);
    setSeverityFilter('all');
    setSearchQuery('');
    setSearchFocused(false);
    setFiltersOpen(false);
    setTreeOpen(false);
    setDetailFindingId(null);
    batchDismissConfirm.disarm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId]);

  useEffect(() => () => {
    if (holdRef.current) window.clearTimeout(holdRef.current.timer);
    holdRef.current = null;
  }, [activeProjectId]);

  // Prune stale / non-selectable IDs whenever findings refresh
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const selectableSet = new Set(
        optimizationFindings
          .filter((f) => f.status === 'open' || f.status === 'dismissed')
          .map((f) => f.id),
      );
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (selectableSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [optimizationFindings]);

  const openPoolAll = useMemo(
    () => optimizationFindings.filter((f) => f.status === 'open'),
    [optimizationFindings],
  );

  const openTotal = findingsSummary?.open ?? openPoolAll.length;
  const openHighCount =
    findingsSummary?.openBySeverity?.high ??
    openPoolAll.filter((f) => f.severity === 'high').length;
  const openMediumCount =
    findingsSummary?.openBySeverity?.medium ??
    openPoolAll.filter((f) => f.severity === 'medium').length;
  const openLowCount =
    findingsSummary?.openBySeverity?.low ??
    openPoolAll.filter((f) => f.severity === 'low').length;
  const openPoisonedCount =
    findingsSummary?.openPoisonedCount ??
    openPoolAll.filter((f) => f.attemptCount >= 3).length;
  const eligibleOpenCount = Math.max(0, openTotal - openPoisonedCount);
  const activeMegaShards =
    latestRun && (latestRun.status === 'running' || latestRun.status === 'verifying')
      ? Array.isArray(latestRun.megaBatchShards) && latestRun.megaBatchShards.length > 0
        ? latestRun.megaBatchShards
        : Array.isArray(latestRun.gateReport?.megaBatchShards)
          ? (latestRun.gateReport!.megaBatchShards as NonNullable<
              ProjectOptimizationRunItem['megaBatchShards']
            >)
          : []
      : [];
  const activeMegaShardsCount = activeMegaShards.filter((s) => s.status === 'running').length;
  const effectiveRunningCount =
    activeMegaShardsCount > 0
      ? activeMegaShardsCount
      : activeRunningCount > 0
        ? activeRunningCount
        : hasActiveOptRun
          ? 1
          : 0;
  const activeSandboxFindingsCount =
    findingsSummary?.activeInProgress ??
    (hasActiveOptRun ? (findingsSummary?.inProgress ?? 0) : 0);
  const reviewReadyRunIds = useMemo(
    () =>
      new Set(
        (selfOptStatus?.optimizationRuns ?? [])
          .filter((r) => r.status === 'review_ready')
          .map((r) => r.id),
      ),
    [selfOptStatus?.optimizationRuns],
  );

  const trimmedQuery = searchQuery.trim().toLowerCase();

  const filteredFindings = useMemo(() => {
    return optimizationFindings.filter((f) => {
      if (findingStatusFilter !== 'all' && f.status !== findingStatusFilter) return false;
      if (findingSurfaceFilter !== 'all' && f.surface !== findingSurfaceFilter) return false;
      if (nodeFilterKey && f.featureNodeKey !== nodeFilterKey) return false;
      if (severityFilter === 'poisoned') {
        if (f.attemptCount < 3 || f.status !== 'open') return false;
      } else if (severityFilter !== 'all' && f.severity !== severityFilter) {
        return false;
      }
      if (trimmedQuery) {
        const hay = [
          f.title,
          f.description,
          f.evidence,
          f.lastError || '',
          f.featureNodeKey || '',
          ...f.filePaths,
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(trimmedQuery)) return false;
      }
      return true;
    });
  }, [
    optimizationFindings,
    findingStatusFilter,
    findingSurfaceFilter,
    nodeFilterKey,
    severityFilter,
    trimmedQuery,
  ]);

  const selectableFiltered = useMemo(
    () => filteredFindings.filter((f) => f.status === 'open' || f.status === 'dismissed'),
    [filteredFindings],
  );

  const lowSelectableIds = useMemo(
    () => selectableFiltered.filter((f) => f.status === 'open' && f.severity === 'low').map((f) => f.id),
    [selectableFiltered],
  );

  const poisonedSelectableIds = useMemo(
    () => selectableFiltered.filter((f) => f.status === 'open' && f.attemptCount >= 3).map((f) => f.id),
    [selectableFiltered],
  );

  const visibleFindings = useMemo(
    () => (showAllFindings ? filteredFindings : filteredFindings.slice(0, 12)),
    [filteredFindings, showAllFindings],
  );

  const findingById = useMemo(
    () => new Map(optimizationFindings.map((f) => [f.id, f])),
    [optimizationFindings],
  );

  const selectedOpenItems = useMemo(
    () =>
      Array.from(selectedIds)
        .map((id) => findingById.get(id))
        .filter((f): f is ProjectOptimizationFindingItem => Boolean(f && f.status === 'open')),
    [selectedIds, findingById],
  );

  const selectedDismissedItems = useMemo(
    () =>
      Array.from(selectedIds)
        .map((id) => findingById.get(id))
        .filter((f): f is ProjectOptimizationFindingItem => Boolean(f && f.status === 'dismissed')),
    [selectedIds, findingById],
  );

  const visibleIdSet = useMemo(() => new Set(visibleFindings.map((f) => f.id)), [visibleFindings]);
  const hiddenSelectedCount = useMemo(() => {
    if (showAllFindings) return 0;
    let count = 0;
    for (const id of selectedIds) {
      if (!visibleIdSet.has(id)) count++;
    }
    return count;
  }, [selectedIds, visibleIdSet, showAllFindings]);

  const allFilteredSelected =
    selectableFiltered.length > 0 && selectableFiltered.every((f) => selectedIds.has(f.id));

  const sandboxBlocked = Boolean(busyScopes.sandboxRun) || hasActiveOptRun || hostOffline || !activeProjectId;
  const sandboxBlockedTip = hostOffline
    ? '宿主机当前离线，暂不可启动沙箱修复'
    : hasActiveOptRun
      ? '单飞保护：已有隔离沙箱运行中，完成后可再次启动'
      : busyScopes.sandboxRun
        ? '操作处理中，请稍候…'
        : !activeProjectId
          ? '请先选择目标项目'
          : undefined;

  const isBatchBusy = busyScopes.findingOp === 'batch:dismissed' || busyScopes.findingOp === 'batch:open';
  const anyFindingBusy = Boolean(busyScopes.findingOp);

  // Next auto-batch preview (transparent 50-finding single-worktree Mega-Batch)
  const drainBatchSize = Math.max(
    1,
    Math.min(MAX_SANDBOX_BATCH_FINDINGS, drainState?.batchSize ?? MAX_SANDBOX_BATCH_FINDINGS),
  );
  const plannedDrainRounds = Math.max(1, Math.ceil(Math.max(1, eligibleOpenCount) / drainBatchSize));
  const nextAutoBatch = useMemo(() => {
    const eligible = openPoolAll.filter((f) => f.attemptCount < 3);
    const pool = eligible.length > 0 ? eligible : openPoolAll;
    return pool.slice(0, drainBatchSize);
  }, [openPoolAll, drainBatchSize]);

  const nextAutoBatchTip = sandboxBlocked
    ? sandboxBlockedTip
    : nextAutoBatch.length > 0
      ? `将合并认领前 ${nextAutoBatch.length} 项（最多 ${drainBatchSize} 项/批）：${nextAutoBatch.slice(0, 3).map((f) => f.title).join('；')}${nextAutoBatch.length > 3 ? ` 等共 ${nextAutoBatch.length} 项` : ''}`
      : undefined;

  function toggleSelectOne(id: string) {
    batchDismissConfirm.disarm();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllFiltered() {
    batchDismissConfirm.disarm();
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const f of selectableFiltered) next.delete(f.id);
        return next;
      });
    } else {
      setSelectedIds(new Set(selectableFiltered.map((f) => f.id)));
    }
  }

  function selectSpecificIds(ids: string[]) {
    batchDismissConfirm.disarm();
    setSelectedIds(new Set(ids));
  }

  function clearSelection() {
    batchDismissConfirm.disarm();
    setSelectedIds(new Set());
  }

  async function handleBatchStatus(ids: string[], nextStatus: 'open' | 'dismissed') {
    if (ids.length === 0) return;
    if (onBatchUpdateFindingsStatus) {
      const ok = await onBatchUpdateFindingsStatus(ids, nextStatus);
      if (ok) clearSelection();
      return;
    }
    // Fallback if parent did not wire batch handler
    for (const id of ids) {
      const item = findingById.get(id);
      if (item) await onUpdateFindingStatus(item, nextStatus);
    }
    clearSelection();
  }

  const auditDimensions = selfOptStatus?.auditDimensions ?? [];
  const nextDim = auditDimensions.find((d) => d.isNext) ?? auditDimensions[0] ?? null;

  const selectedOpenCount = selectedOpenItems.length;
  const selectedDismissedCount = selectedDismissedItems.length;

  useEffect(() => {
    if (
      batchDismissConfirm.armed &&
      (selectedOpenCount === 0 || selectableFiltered.length === 0 || anyFindingBusy)
    ) {
      batchDismissConfirm.disarm();
    }
  }, [
    batchDismissConfirm.armed,
    batchDismissConfirm.disarm,
    selectedOpenCount,
    selectableFiltered.length,
    anyFindingBusy,
  ]);
  const batchRepairOverLimit = selectedOpenCount > MAX_SANDBOX_BATCH_FINDINGS;
  const batchRepairTip = batchRepairOverLimit
    ? `单次沙箱最多认领 ${MAX_SANDBOX_BATCH_FINDINGS} 项，当前已选 ${selectedOpenCount} 项，请精简勾选`
    : sandboxBlocked
      ? sandboxBlockedTip
      : undefined;

  const hasFilters = severityFilter !== 'all' || searchQuery.length > 0 || Boolean(nodeFilterKey) ||
    findingSurfaceFilter !== 'all' || findingStatusFilter !== 'open';
  const detailFinding = detailFindingId ? findingById.get(detailFindingId) : undefined;
  const isDisclosureFocused = (filtersOpen && disclosureFocus === 'filters') || (treeOpen && disclosureFocus === 'tree');

  function resetFilters() {
    setSeverityFilter('all');
    setSearchQuery('');
    setNodeFilterKey(null);
    onChangeFindingSurfaceFilter('all');
    onChangeFindingStatusFilter('open');
  }

  function closeFindingDetails() {
    setDetailFindingId(null);
    window.requestAnimationFrame(() => {
      const trigger = detailTriggerRef.current;
      if (trigger?.isConnected) trigger.focus();
      else searchRef.current?.focus();
    });
  }

  function openFindingDetails(id: string, trigger: HTMLElement | null) {
    detailTriggerRef.current = trigger;
    setDetailFindingId(id);
  }

  function cancelHold(event?: PointerEvent) {
    const hold = holdRef.current;
    if (!hold || (event?.type === 'pointermove' && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) <= 10)) return;
    window.clearTimeout(hold.timer);
    holdRef.current = null;
  }

  function startHold(event: PointerEvent<HTMLDivElement>, id: string) {
    if (event.pointerType !== 'touch' || !event.isPrimary || (event.target as HTMLElement).closest('button, input, label')) return;
    cancelHold();
    const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.cc-so-finding-more');
    holdRef.current = {
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        holdRef.current = null;
        openFindingDetails(id, trigger);
      }, 480),
    };
  }

  const featureTreeBlock =
    selfOptStatus?.featureTree && selfOptStatus.featureTree.domains.length > 0 ? (
      <FeatureTreePanel
        featureTree={selfOptStatus.featureTree}
        latestRun={latestRun}
        busyKey={busyScopes.sandboxRun}
        hasActiveRun={hasActiveOptRun}
        hostOffline={hostOffline}
        onRunNextAuto={() => onRunFeatureTree()}
        onRunDomain={(dom) => onRunFeatureTree({ domain: dom })}
        onRunNode={(node) => onRunFeatureTree({ node })}
        onSyncTree={onSyncFeatureTree}
        onJumpToFindings={(nodeKey) => {
          setNodeFilterKey(nodeKey);
          setSeverityFilter('all');
          onChangeFindingStatusFilter('open');
          onChangeFindingSurfaceFilter('all');
          backlogRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }}
      />
    ) : null;

  const priorityOptions = [
    { key: 'high', label: '高优', count: openHighCount, dot: 'is-red' },
    { key: 'medium', label: '中优', count: openMediumCount, dot: 'is-amber' },
    { key: 'low', label: '低优', count: openLowCount, dot: 'is-muted' },
    { key: 'poisoned', label: '卡住项', count: openPoisonedCount, dot: 'is-red' },
  ] as const;
  const priorityRail = openTotal > 0 && (
    <div className="cc-so-triage-banner cc-so-priority-rail" data-testid="findings-triage-summary">
      <div className="cc-so-triage-stats">
        <h3>优先级</h3>
        {priorityOptions.map(({ key, label, count, dot }) => (key !== 'poisoned' || count > 0) && (
          <button
            key={key}
            type="button"
            className={`cc-so-stat-chip${key === 'poisoned' ? ' is-warn' : ''}${severityFilter === key ? ' active' : ''}`}
            aria-label={key === 'poisoned' ? `卡住项（≥3次失败） ${count}` : undefined}
            aria-pressed={severityFilter === key}
            onClick={() => {
              onChangeFindingStatusFilter('open');
              setSeverityFilter((prev) => prev === key ? 'all' : key);
            }}
          >
            <span className={`cc-so-dot ${dot}`} aria-hidden="true" />
            {label} <strong>{count}</strong>
          </button>
        ))}
        {(findingsSummary?.openBySurface?.ui_ux ?? 0) > 0 && (
          <span className="cc-so-priority-detail">界面与交互 {findingsSummary!.openBySurface.ui_ux}</span>
        )}
      </div>
      <div className="cc-so-triage-guide cc-sr-only">
        清池按单 Worktree 分轮执行 6 角色修复，每批最多 {MAX_SANDBOX_BATCH_FINDINGS} 项。可批量忽略、手动勾选送修或人工处理卡住项。
        {findingsSummary && findingsSummary.total > optimizationFindings.length && (
          <>（当前已加载 {optimizationFindings.length}/{findingsSummary.total} 条，按状态与高优排序）</>
        )}
      </div>
    </div>
  );

  const backlogBlock = (
    <div
      ref={backlogRef}
      className="cc-so-panel cc-so-backlog"
      data-filters-open={filtersOpen}
      data-testid="optimization-findings-backlog"
    >
      <div className="cc-so-flex-between cc-so-backlog-head">
        <div className="cc-so-flex-wrap">
          <h3>问题池</h3>
          {activeSandboxFindingsCount > 0 && (
            <Badge tone="amber">沙箱修复中 {activeSandboxFindingsCount}</Badge>
          )}
        </div>
        {optimizationFindings.length === 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
              loading={busyScopes.sandboxRun === 'broad-discovery'}
              loadingLabel="扫描入池中…"
              disabled={sandboxBlocked}
              onClick={() => void onTriggerBroadDiscovery()}
            >
              全仓扫描入池
            </Button>
          )}
      </div>

      {(optimizationFindings.length > 0 || openTotal > 0) && (
        <>
          <div className="cc-so-backlog-toolbar" data-visual-overflow-boundary="">
            <SearchIcon size={16} className="cc-so-search-glyph" aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              className="cc-input cc-so-tree-search"
              aria-label="搜索问题池条目"
              data-escape-trap={searchFocused && Boolean(searchQuery) ? 'true' : undefined}
              placeholder="搜索问题标题、原因或文件路径…"
              value={searchQuery}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && searchQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery('');
                }
              }}
            />
            <div className="cc-so-filter-bar">
              <button
                type="button"
                ref={filterButtonRef}
                className="cc-btn cc-btn-sm cc-btn-ghost cc-so-filter-toggle"
                aria-expanded={filtersOpen}
                aria-controls={filterId}
                data-so-disclosure="filters"
                onClick={() => setFiltersOpen(!filtersOpen)}
              >
                <FilterFunnelIcon size={16} /> 筛选 <ChevronDownIcon size={14} />
              </button>
              {featureTreeBlock && (
                <button
                  type="button"
                  ref={treeButtonRef}
                  className="cc-btn cc-btn-sm cc-btn-ghost cc-so-tree-toggle"
                  aria-expanded={treeOpen}
                  aria-controls={treeId}
                  data-so-disclosure="tree"
                  onClick={() => {
                    setTreeOpen(!treeOpen);
                    if (!treeOpen) window.requestAnimationFrame(() => treeRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
                  }}
                >
                  <WorkflowIcon size={16} /> 功能树
                </button>
              )}
              <div className="cc-so-filter-count">
                {hasFilters
                  ? <Button size="sm" variant="ghost" onClick={resetFilters}>重置筛选</Button>
                  : <span aria-live="polite">{openTotal} 条待修</span>}
              </div>
            </div>
          </div>
          <div id={filterId} className="cc-so-filter-panel" data-so-disclosure="filters" hidden={!filtersOpen}>
            <div className="cc-so-flex-wrap">
              {(
                [
                  { key: 'open', label: `待修复 (${findingsSummary?.open ?? 0})` },
                  {
                    key: 'in_progress',
                    label:
                      activeSandboxFindingsCount > 0
                        ? `修复中 (${findingsSummary?.inProgress ?? 0})`
                        : `提案锁定 (${findingsSummary?.inProgress ?? 0})`,
                  },
                  { key: 'resolved', label: `已解决 (${findingsSummary?.resolved ?? 0})` },
                  { key: 'dismissed', label: `已忽略 (${findingsSummary?.dismissed ?? 0})` },
                  { key: 'all', label: `全部 (${findingsSummary?.total ?? optimizationFindings.length})` },
                ] as const
              ).map((st) => (
                <Button
                  key={st.key}
                  type="button"
                  size="sm"
                  variant={findingStatusFilter === st.key ? 'primary' : 'ghost'}
                  aria-pressed={findingStatusFilter === st.key}
                  onClick={() => onChangeFindingStatusFilter(st.key)}
                >
                  {st.label}
                </Button>
              ))}
              <span className="cc-so-filter-sep" aria-hidden="true" />
              {(
                [
                  { key: 'all', label: '全维度' },
                  { key: 'ui_ux', label: '界面与交互' },
                  { key: 'cloud', label: '云端' },
                  { key: 'host', label: '宿主机' },
                  { key: 'boundary', label: '六维边界' },
                  { key: 'tests', label: '测试缺口' },
                ] as const
              ).map((sf) => (
                <Button
                  key={sf.key}
                  type="button"
                  size="sm"
                  variant={findingSurfaceFilter === sf.key ? 'primary' : 'ghost'}
                  aria-pressed={findingSurfaceFilter === sf.key}
                  onClick={() => onChangeFindingSurfaceFilter(sf.key)}
                >
                  {sf.label}
                </Button>
              ))}
            </div>
            <div className="cc-so-flex-wrap" role="group" aria-label="优先级筛选">
              {(
                [
                  { key: 'all', label: '全优先级' },
                  { key: 'high', label: '高优' },
                  { key: 'medium', label: '中优' },
                  { key: 'low', label: '低优' },
                  ...(openPoisonedCount > 0 ? [{ key: 'poisoned' as const, label: `卡住项 (${openPoisonedCount})` }] : []),
                ] as const
              ).map((sev) => (
                <Button
                  key={sev.key}
                  type="button"
                  size="sm"
                  variant={severityFilter === sev.key ? 'primary' : 'ghost'}
                  aria-pressed={severityFilter === sev.key}
                  onClick={() => setSeverityFilter(sev.key)}
                >
                  {sev.label}
                </Button>
              ))}
            </div>
            <div className="cc-so-flex-wrap">
              {onDedupeFindings && openTotal > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="findings-dedupe-btn"
                  data-tip="全量扫描问题池（突破 200 条上限），自动合并重复待修项并清理近 30 天已解决或已忽略同类项"
                  loading={busyScopes.findingOp === 'dedupe'}
                  loadingLabel="去重压缩中…"
                  disabled={anyFindingBusy || !activeProjectId}
                  onClick={() => {
                    if (dedupeInFlightRef.current) return;
                    dedupeInFlightRef.current = true;
                    Promise.resolve(onDedupeFindings()).finally(() => {
                      dedupeInFlightRef.current = false;
                    });
                  }}
                >
                  去重压缩问题池
                </Button>
              )}
              {openTotal > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-tip={nextAutoBatchTip}
                  loading={Boolean(busyScopes.sandboxRun && busyScopes.sandboxRun.startsWith('repair-finding:'))}
                  loadingLabel="沙箱启动中…"
                  disabled={sandboxBlocked || nextAutoBatch.length === 0}
                  onClick={() => {
                    const lead = nextAutoBatch[0];
                    if (!lead) return;
                    void onRepairFindings(
                      nextAutoBatch.map((f) => f.id),
                      lead.auditDimension,
                    );
                  }}
                >
                  仅试跑下一批
                </Button>
              )}
            </div>
            {!featureTreeBlock && priorityRail}
          </div>
        </>
      )}

      {/* Hero One-Click Butler Auto-Drain Delegation Panel (Serial 1-way / Parallel 2-3-way with Conflict Isolation) */}
      {onDelegateAllFindings && (drainActive || openTotal > 0 || drainState?.pausedReason === 'completed' || drainState?.pausedReason === 'circuit_breaker') && (
        drainActive && drainState ? (
          <div
            className={`cc-so-delegate-bar is-running${
              drainState.pausedReason === 'review_backlog_cap' ||
              drainState.pausedReason === 'host_offline_waiting'
                ? ' is-waiting'
                : ''
            }`}
            data-testid="findings-drain-banner"
            data-visual-overflow-boundary=""
          >
            <div className="cc-so-delegate-row">
              <div className="cc-so-flex-wrap">
                <Badge
                  tone={
                    drainState.pausedReason === 'review_backlog_cap' ||
                    drainState.pausedReason === 'host_offline_waiting'
                      ? 'amber'
                      : 'purple'
                  }
                >
                  {drainState.pausedReason === 'review_backlog_cap'
                    ? '待确认提案达上限 (3 项) · 自动等待审查'
                    : drainState.pausedReason === 'host_offline_waiting'
                      ? '宿主机离线 · 上线后自动继续'
                      : '管家持续清池调度中'}
                </Badge>
                <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--text-2)' }}>
                  {drainState.mode === 'parallel'
                    ? `并行 ${effectiveRunningCount}/${drainState.maxConcurrency} 路`
                    : '串行 1 路'}
                  {' · '}已调度 <strong style={{ color: 'var(--ink)' }}>{drainState.processedRunsCount}</strong> 轮
                  {' · '}剩余待修 <strong style={{ color: 'var(--ink)' }}>{eligibleOpenCount}</strong> 项
                </span>
              </div>
              <div className="cc-so-flex-wrap">
                <div className="v3-segmented" role="group" aria-label="实时切换管家并发模式">
                  {(
                    [
                      { key: 'serial_1', label: '串行 1路' },
                      { key: 'parallel_2', label: '并行 2路' },
                      { key: 'parallel_3', label: '并行 3路' },
                    ] as const
                  ).map((opt) => {
                    const activeOpt = stateToPreset(drainState.mode, drainState.maxConcurrency) === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        className={activeOpt ? 'active' : ''}
                        aria-pressed={activeOpt}
                        disabled={anyFindingBusy || activeOpt}
                        onClick={() => {
                          setDelegatePreset(opt.key);
                          void onDelegateAllFindings(presetToPayload(opt.key));
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {drainState.pausedReason === 'review_backlog_cap' && onOpenReviewInbox && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    data-testid="drain-cap-open-reviews-btn"
                    onClick={onOpenReviewInbox}
                  >
                    去审查待确认提案 →
                  </Button>
                )}
                {onPauseDelegateAllFindings && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    loading={busyScopes.findingOp === 'pause-delegate'}
                    loadingLabel="暂停中…"
                    disabled={anyFindingBusy}
                    onClick={() => void onPauseDelegateAllFindings()}
                  >
                    暂停委托
                  </Button>
                )}
              </div>
            </div>
            {(drainState.pausedReason === 'review_backlog_cap' ||
              drainState.pausedReason === 'host_offline_waiting') && (
              <div className="cc-so-delegate-hint">
                {drainState.pausedReason === 'review_backlog_cap'
                  ? '请先在「运行与流水线」合入或驳回任一待确认提案，管家将自动恢复清池。'
                  : drainState.pausedNote || '宿主机恢复在线后将自动接续清池。'}
              </div>
            )}
          </div>
        ) : (
          <div className="cc-so-stack" style={{ gap: 6 }}>
            {(drainState?.pausedReason === 'completed' || drainState?.pausedReason === 'circuit_breaker') && (
              <div
                className={`cc-so-delegate-bar ${
                  drainState.pausedReason === 'completed' ? 'is-completed' : 'is-breaker'
                }`}
                data-testid="findings-drain-receipt"
              >
                <div className="cc-so-delegate-row">
                  <div className="cc-so-flex-wrap" style={{ flex: '1 1 220px' }}>
                    <Badge tone={drainState.pausedReason === 'completed' ? 'green' : 'red'}>
                      {drainState.pausedReason === 'completed' ? '上次委托清池已完成' : '上次委托已自动熔断'}
                    </Badge>
                    <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }} className="cc-so-wrap">
                      {drainState.pausedNote}
                    </span>
                  </div>
                  {drainState.pausedReason === 'circuit_breaker' && (
                    <div className="cc-so-flex-wrap cc-so-delegate-recovery">
                      {openPoisonedCount > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid="drain-breaker-filter-poisoned-btn"
                          onClick={() => {
                            onChangeFindingStatusFilter('open');
                            setSeverityFilter('poisoned');
                          }}
                        >
                          筛查卡住项 ({openPoisonedCount})
                        </Button>
                      )}
                      {eligibleOpenCount > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          data-testid="drain-breaker-retry-btn"
                          loading={busyScopes.findingOp === 'delegate-all'}
                          loadingLabel="重启中…"
                          disabled={anyFindingBusy || !activeProjectId}
                          onClick={() => void onDelegateAllFindings(presetToPayload(delegatePreset))}
                        >
                          重新启动清池 ({eligibleOpenCount})
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {openTotal > 0 && (
              <div
                className="cc-so-delegate-bar"
                data-testid="findings-delegate-panel"
                data-so-disclosure={filtersOpen ? 'filters' : undefined}
              >
                <div className="cc-so-delegate-row">
                  <div className="cc-so-flex-wrap">
                    <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                      同沙箱并发：
                    </span>
                    <div className="v3-segmented" role="group" aria-label="选择管家调度并发模式">
                      <button
                        type="button"
                        className={delegatePreset === 'serial_1' ? 'active' : ''}
                        aria-pressed={delegatePreset === 'serial_1'}
                        onClick={() => setDelegatePreset('serial_1')}
                      >
                        串行 (1路稳健)
                      </button>
                      <button
                        type="button"
                        className={delegatePreset === 'parallel_2' ? 'active' : ''}
                        aria-pressed={delegatePreset === 'parallel_2'}
                        onClick={() => setDelegatePreset('parallel_2')}
                      >
                        并行 (2路加速)
                      </button>
                      <button
                        type="button"
                        className={delegatePreset === 'parallel_3' ? 'active' : ''}
                        aria-pressed={delegatePreset === 'parallel_3'}
                        onClick={() => setDelegatePreset('parallel_3')}
                      >
                        并行 (3路极速)
                      </button>
                    </div>
                    <Badge tone="blue">
                      分 {plannedDrainRounds} 轮串行 · 每轮 {drainBatchSize} 项
                    </Badge>
                  </div>
                  {eligibleOpenCount === 0 && openPoisonedCount > 0 ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      data-testid="drain-all-poisoned-filter-btn"
                      onClick={() => {
                        onChangeFindingStatusFilter('open');
                        setSeverityFilter('poisoned');
                      }}
                    >
                      筛选全部卡住项 ({openPoisonedCount}) →
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      aria-label={`委托清池，可修复 ${eligibleOpenCount} 项`}
                      data-tip={
                        eligibleOpenCount === 0
                          ? '当前仅剩多次门禁失败卡住项，请先勾选「批量重新打开」重置或人工审查'
                          : undefined
                      }
                      loading={busyScopes.findingOp === 'delegate-all'}
                      loadingLabel="委托启动中…"
                      disabled={anyFindingBusy || !activeProjectId || eligibleOpenCount === 0}
                      onClick={() => void onDelegateAllFindings(presetToPayload(delegatePreset))}
                    >
                      委托清池
                    </Button>
                  )}
                </div>
                <div className="cc-so-delegate-hint">
                  {eligibleOpenCount === 0 && openPoisonedCount > 0
                    ? `当前剩余的 ${openPoisonedCount} 项待修均为连续 ≥3 次门禁失败卡住项，已自动跳过空耗调度；请点击「筛选全部卡住项」人工审查、忽略或勾选后「批量重新打开」重置计数。`
                    : delegatePreset === 'serial_1'
                    ? `单 Worktree 串行分 ${plannedDrainRounds} 轮（每轮合并最多 ${drainBatchSize} 项执行 1 次 6 角色），同沙箱内串行 1 路稳健修复，零合入冲突；每轮结束后自动串行接力下一轮。`
                    : `单 Worktree 串行分 ${plannedDrainRounds} 轮（每轮合并最多 ${drainBatchSize} 项执行 1 次 6 角色），同沙箱内并行 ${delegatePreset === 'parallel_3' ? 3 : 2} 路按文件互斥提速修复（同文件自动波次排队防覆盖），每轮统一盲审测试并收口，结束后自动串行接力下一轮。`}
                </div>
              </div>
            )}
          </div>
        )
      )}


      {nodeFilterKey && (
        <div className="cc-so-flex-between" style={{ padding: '5px 8px', borderRadius: 6, background: 'var(--well)' }}>
          <span style={{ fontSize: 'var(--fs-num)', color: 'var(--ink)' }}>
            已联动筛选节点：<code className="mono">{nodeFilterKey}</code>
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setNodeFilterKey(null)}
          >
            清除节点筛选
          </Button>
        </div>
      )}

      {/* Quick-Select & Sticky Batch Action Bar */}
      {selectableFiltered.length > 0 && (
        <div
          className={`cc-so-batch-bar${selectedIds.size > 0 ? ' is-active' : ''}`}
          data-so-disclosure={filtersOpen ? 'filters' : undefined}
          data-testid="findings-batch-bar"
        >
          <div className="cc-so-batch-select-strip">
            <label className="cc-so-check-label">
              <input
                type="checkbox"
                className="cc-so-checkbox"
                aria-label="全选当前筛选问题"
                checked={allFilteredSelected}
                onChange={toggleSelectAllFiltered}
              />
              <span>
                {allFilteredSelected
                  ? `已全选 (${selectableFiltered.length})`
                  : `全选当前筛选 (${selectableFiltered.length})`}
              </span>
            </label>
            {selectableFiltered.filter((f) => f.status === 'open' && f.attemptCount < 3).length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() =>
                  selectSpecificIds(
                    selectableFiltered
                      .filter((f) => f.status === 'open' && f.attemptCount < 3)
                      .slice(0, MAX_SANDBOX_BATCH_FINDINGS)
                      .map((f) => f.id),
                  )
                }
              >
                选前 {Math.min(MAX_SANDBOX_BATCH_FINDINGS, selectableFiltered.filter((f) => f.status === 'open' && f.attemptCount < 3).length)} 项合并修
              </Button>
            )}
            {lowSelectableIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => selectSpecificIds(lowSelectableIds)}
              >
                选全部低优 ({lowSelectableIds.length})
              </Button>
            )}
            {poisonedSelectableIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => selectSpecificIds(poisonedSelectableIds)}
              >
                选卡住项 ({poisonedSelectableIds.length})
              </Button>
            )}
            {selectedIds.size > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={clearSelection}
              >
                清空选择
              </Button>
            )}
          </div>

          {selectedIds.size > 0 && (
            <div className="cc-so-batch-actions">
              <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                已选 {selectedIds.size} 项
                {hiddenSelectedCount > 0 ? `（含折叠 ${hiddenSelectedCount} 项）` : ''}
              </span>
              {selectedOpenCount > 0 && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    data-tip={batchRepairTip}
                    loading={Boolean(busyScopes.sandboxRun && busyScopes.sandboxRun.startsWith('repair-finding:'))}
                    loadingLabel="沙箱启动中…"
                    disabled={sandboxBlocked || batchRepairOverLimit}
                    onClick={async () => {
                      const ids = selectedOpenItems.map((f) => f.id);
                      const leadDim = selectedOpenItems[0]?.auditDimension ?? null;
                      await onRepairFindings(ids, leadDim);
                      clearSelection();
                    }}
                  >
                    批量沙箱修复 ({selectedOpenCount})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={batchDismissConfirm.armed ? 'danger' : 'ghost'}
                    data-tip={
                      batchDismissConfirm.armed
                        ? '3.5 秒内再次点击确认批量忽略，按 Esc 取消'
                        : undefined
                    }
                    loading={busyScopes.findingOp === 'batch:dismissed'}
                    loadingLabel="批量忽略中…"
                    disabled={anyFindingBusy}
                    onClick={() =>
                      batchDismissConfirm.trigger(() =>
                        handleBatchStatus(
                          selectedOpenItems.map((f) => f.id),
                          'dismissed',
                        ),
                      )
                    }
                  >
                    {batchDismissConfirm.armed
                      ? `确认忽略 ${selectedOpenCount} 项？`
                      : `批量忽略 (${selectedOpenCount})`}
                  </Button>
                </>
              )}
              {selectedDismissedCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  loading={busyScopes.findingOp === 'batch:open'}
                  loadingLabel="恢复中…"
                  disabled={anyFindingBusy || isBatchBusy}
                  onClick={() =>
                    void handleBatchStatus(
                      selectedDismissedItems.map((f) => f.id),
                      'open',
                    )
                  }
                >
                  批量重新打开 ({selectedDismissedCount})
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Findings Cards — Problem-First Hierarchy */}
      {filteredFindings.length === 0 ? (
        <div style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)', padding: '4px 2px', lineHeight: 1.5 }}>
          {optimizationFindings.length === 0
            ? '问题池暂无沉淀条目。可通过顶部「一键启动巡检 ▾ → 全仓深度扫描入池」一次性扫描出带源码实证的待修问题，随后分批进隔离沙箱闭环修复。'
            : '当前筛选条件下暂无匹配问题条目。'}
        </div>
      ) : (
        <div className="cc-so-stack cc-so-findings-list">
          {visibleFindings.map((finding) => {
            const sevMeta = formatFindingSeverityMeta(finding.severity);
            const isFindingBusy = busyScopes.findingOp === finding.id;
            const selectable = finding.status === 'open' || finding.status === 'dismissed';
            const checked = selectedIds.has(finding.id);
            return (
              <div
                key={finding.id}
                data-testid={`opt-finding-${finding.id}`}
                className={`cc-so-well cc-so-triage-card${checked ? ' is-selected' : ''}`}
                onPointerDown={(event) => startHold(event, finding.id)}
                onPointerMove={cancelHold}
                onPointerUp={cancelHold}
                onPointerCancel={cancelHold}
                onContextMenu={(event) => {
                  if ((event.target as HTMLElement).closest('button, input, label')) return;
                  event.preventDefault();
                  cancelHold();
                  openFindingDetails(finding.id, event.currentTarget.querySelector('.cc-so-finding-more'));
                }}
              >
                {/* Row 1: Checkbox + Problem Title (Primary) + Quick Actions */}
                <div className="cc-so-triage-card-head">
                  <div className="cc-so-triage-title-wrap">
                    <span className="cc-so-finding-signal" data-severity={finding.severity} aria-label={sevMeta.label}>
                      {finding.severity === 'high' ? <AlertCircleIcon size={15} /> : <span aria-hidden="true" />}
                    </span>
                    {selectable && (
                      <label className="cc-so-check-hit">
                        <input
                          type="checkbox"
                          className="cc-so-checkbox"
                          aria-label={`选择问题 ${finding.title}`}
                          checked={checked}
                          onChange={() => toggleSelectOne(finding.id)}
                        />
                      </label>
                    )}
                    <div className="cc-so-triage-title cc-so-wrap">
                      {finding.title}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="cc-so-finding-more"
                      aria-label={`问题详情：${finding.title}`}
                      aria-haspopup="dialog"
                      onClick={(event) => openFindingDetails(finding.id, event.currentTarget)}
                    >
                      <MoreHorizontalIcon size={16} />
                    </Button>
                    <div className="cc-so-finding-meta">
                      <span>
                        {SURFACE_LABELS[finding.surface]} · {finding.disposalTrack === 'ui_review_card'
                          ? <>预览确认<span className="cc-sr-only">合入</span></>
                          : <><span className="cc-sr-only">全绿</span>自动合入</>}
                      </span>
                      {finding.status === 'in_progress' &&
                        ((finding.claimedRunId && reviewReadyRunIds.has(finding.claimedRunId)) || !hasActiveOptRun ? (
                          <span className="cc-so-finding-ask">提案待确认</span>
                        ) : (
                          <span className="cc-so-finding-live">修复中</span>
                        ))}
                      {finding.status === 'open' && finding.attemptCount >= 3 && <span className="cc-so-finding-alert">需人工审查</span>}
                      {finding.status === 'resolved' && <span className="cc-sr-only">已解决</span>}
                      {finding.status === 'dismissed' && <span className="cc-sr-only">已忽略</span>}
                    </div>
                  </div>
                  <div className="cc-so-flex-wrap cc-so-finding-actions">
                    {finding.status === 'open' && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                          loading={busyScopes.sandboxRun === `repair-finding:${finding.id}`}
                          loadingLabel="启动沙箱…"
                          disabled={sandboxBlocked}
                          onClick={() => void onRepairFindings([finding.id], finding.auditDimension)}
                        >
                          沙箱修复
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          loading={isFindingBusy}
                          disabled={anyFindingBusy}
                          onClick={() => void onUpdateFindingStatus(finding, 'dismissed')}
                        >
                          忽略
                        </Button>
                      </>
                    )}
                    {finding.status === 'dismissed' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={isFindingBusy}
                        disabled={anyFindingBusy}
                        onClick={() => void onUpdateFindingStatus(finding, 'open')}
                      >
                        重新打开
                      </Button>
                    )}
                  </div>
                </div>


              </div>
            );
          })}
          {filteredFindings.length > 12 && (
            <div className="cc-so-flex-between" style={{ paddingTop: 2 }}>
              <span style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)' }}>
                {showAllFindings
                  ? `已显示全部 ${filteredFindings.length} 条问题`
                  : `当前显示前 12 条（共 ${filteredFindings.length} 条匹配问题）`}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={showAllFindings}
                onClick={onToggleShowAllFindings}
              >
                {showAllFindings ? '收起问题列表' : `展开全部 (${filteredFindings.length})`}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="cc-so-stack cc-so-explore"
      data-has-tree={Boolean(featureTreeBlock)}
      data-tree-open={treeOpen}
      data-escape-trap={isDisclosureFocused ? 'true' : undefined}
      onFocus={(event) => setDisclosureFocus(event.target.closest<HTMLElement>('[data-so-disclosure]')?.dataset.soDisclosure ?? null)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDisclosureFocus(null); }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.key !== 'Escape' || event.nativeEvent.isComposing ||
            event.keyCode === 229 || !isDisclosureFocused || detailFinding ||
            hasActiveConfirmArm() || hasVisibleChildPopover({ container: event.currentTarget })) return;
        event.preventDefault();
        event.stopPropagation();
        if (disclosureFocus === 'tree') {
          setTreeOpen(false);
          const toggle = treeButtonRef.current;
          if (toggle?.getClientRects().length) toggle.focus();
          else searchRef.current?.focus();
        } else {
          setFiltersOpen(false);
          filterButtonRef.current?.focus();
        }
      }}
    >
      {backlogBlock}
      {featureTreeBlock && (
        <aside
          ref={treeRef}
          id={treeId}
          className="cc-so-tree-rail"
          data-so-disclosure="tree"
          data-visual-overflow-boundary=""
          aria-label="功能树与问题分拣"
        >
          {featureTreeBlock}
          {priorityRail}
        </aside>
      )}
      {detailFinding && (
        <SelfOptFindingSheet
          finding={detailFinding}
          repairDisabledReason={sandboxBlockedTip}
          findingBusy={anyFindingBusy}
          onClose={closeFindingDetails}
          onRepair={() => {
            closeFindingDetails();
            void onRepairFindings([detailFinding.id], detailFinding.auditDimension);
          }}
          onChangeStatus={(status) => {
            closeFindingDetails();
            void onUpdateFindingStatus(detailFinding, status);
          }}
          onToggleSelection={detailFinding.status === 'open' || detailFinding.status === 'dismissed'
            ? () => { toggleSelectOne(detailFinding.id); closeFindingDetails(); }
            : undefined}
        />
      )}

      {/* Collapsible 6-Dimension Wheel */}
      {auditDimensions.length > 0 && (
        <details
          className="cc-so-panel cc-so-dimensions"
          open={!(selfOptStatus?.featureTree?.domains?.length)}
        >
          <summary className="cc-so-dimensions-title">
            全局 {auditDimensions.length} 维轮巡定向入口
            {nextDim ? `（下一轮重点：维度 ${nextDim.index + 1}/${auditDimensions.length} · ${nextDim.title}）` : ''}
          </summary>
          <div className="cc-so-grid-dims" style={{ marginTop: 8 }}>
            {auditDimensions.map((dim) => (
              <div
                key={dim.slug}
                className="cc-so-dimension"
                data-next={dim.isNext}
              >
                <div className="cc-so-flex-between">
                  <span style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)' }}>
                    维度 {dim.index + 1}/{auditDimensions.length}
                  </span>
                  <div className="cc-so-flex-wrap">
                    {dim.isNext && <Badge tone="purple">下一轮重点</Badge>}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-tip={sandboxBlocked ? sandboxBlockedTip : undefined}
                      loading={busyScopes.sandboxRun === `dim-scan:${dim.slug}`}
                      loadingLabel="启动中…"
                      disabled={sandboxBlocked}
                      onClick={() =>
                        void onTriggerDimensionScan(dim.slug, dim.title, dim.index, auditDimensions.length)
                      }
                    >
                      定向扫描
                    </Button>
                  </div>
                </div>
                <strong style={{ fontSize: 'var(--fs-body)', color: 'var(--ink)' }}>{dim.title}</strong>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
