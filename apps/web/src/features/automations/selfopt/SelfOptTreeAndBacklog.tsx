import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button } from '../../../components/ui/primitives';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import type {
  BacklogDrainMode,
  CcAgentSelfOptimizationStatus,
  OptimizationFindingSurface,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
} from '../../../lib/api';
import { FeatureTreePanel } from '../FeatureTreePipelinePanels';
import {
  formatFindingSeverityMeta,
  formatFindingSurfaceMeta,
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
    batchDismissConfirm.disarm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const backlogBlock = (
    <div
      ref={backlogRef}
      className="cc-so-panel"
      data-testid="optimization-findings-backlog"
    >
      {/* Header Row */}
      <div className="cc-so-flex-between">
        <div className="cc-so-flex-wrap">
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
            待优化问题池（扫修分离 Backlog）
          </span>
          <Badge tone={openTotal > 0 ? 'purple' : 'default'}>
            待修 {openTotal}
          </Badge>
          {(findingsSummary?.inProgress ?? 0) > 0 && (
            <Badge tone="amber">修复中 {findingsSummary!.inProgress}</Badge>
          )}
          {(findingsSummary?.resolved ?? 0) > 0 && (
            <Badge tone="green">已解决 {findingsSummary!.resolved}</Badge>
          )}
        </div>
        <div className="cc-so-flex-wrap">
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
              全仓深度扫描入池
            </Button>
          )}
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
      </div>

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
                <Badge tone="blue">
                  {drainState.mode === 'parallel'
                    ? `并行 ${effectiveRunningCount}/${drainState.maxConcurrency} 路（单 Worktree 文件互斥）`
                    : '串行 1 路（单 Worktree 稳健）'}
                </Badge>
                <Badge tone="default">
                  第 {drainState.currentBatchIndex ?? drainState.processedRunsCount + 1}/
                  {drainState.totalPlannedBatches ?? plannedDrainRounds} 轮 · 每批最多 {drainBatchSize} 项
                </Badge>
                <span style={{ fontSize: 12, color: 'var(--ink)' }}>
                  剩余可自动修 <strong>{eligibleOpenCount}</strong> 项 · 已调度{' '}
                  <strong>{drainState.processedRunsCount}</strong> 轮 · 已解决{' '}
                  <strong>{drainState.resolvedCount}</strong> 项
                  {drainState.reviewReadyCount > 0 && (
                    <> · 待确认合入 <strong>{drainState.reviewReadyCount}</strong> 项</>
                  )}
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
            <div className="cc-so-delegate-hint">
              {drainState.pausedNote
                ? drainState.pausedNote
                : drainState.mode === 'parallel'
                  ? `单 Worktree 串行轮巡（每轮合并最多 ${drainBatchSize} 项执行 1 次 6 角色）：同沙箱内并行 ${drainState.maxConcurrency} 路按文件互斥修复，共享文件自动波次排队，本轮完成后自动串行接力下一轮，你可随时离开页面。`
                  : `单 Worktree 串行轮巡（每轮合并最多 ${drainBatchSize} 项执行 1 次 6 角色）：同沙箱内串行 1 路稳健修复，零跨 Worktree 合入冲突，本轮完成后自动串行接力下一轮，你可随时离开页面。`}
            </div>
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
                    <span style={{ fontSize: 12, color: 'var(--ink)' }} className="cc-so-wrap">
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
              <div className="cc-so-delegate-bar" data-testid="findings-delegate-panel">
                <div className="cc-so-delegate-row">
                  <div className="cc-so-flex-wrap">
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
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
                      一键委托管家处理全部待修 ({eligibleOpenCount})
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

      {/* 3-Second Triage Summary: What's in the pool & how to handle it */}
      {openTotal > 0 && (
        <div className="cc-so-triage-banner" data-testid="findings-triage-summary">
          <div className="cc-so-triage-stats">
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
              当前拆解：
            </span>
            <button
              type="button"
              className={`cc-so-stat-chip${severityFilter === 'high' ? ' active' : ''}`}
              aria-pressed={severityFilter === 'high'}
              onClick={() => {
                onChangeFindingStatusFilter('open');
                setSeverityFilter((prev) => (prev === 'high' ? 'all' : 'high'));
              }}
            >
              <span className="cc-so-dot is-red" />
              高优 <strong>{openHighCount}</strong>
            </button>
            <button
              type="button"
              className={`cc-so-stat-chip${severityFilter === 'medium' ? ' active' : ''}`}
              aria-pressed={severityFilter === 'medium'}
              onClick={() => {
                onChangeFindingStatusFilter('open');
                setSeverityFilter((prev) => (prev === 'medium' ? 'all' : 'medium'));
              }}
            >
              <span className="cc-so-dot is-amber" />
              中优 <strong>{openMediumCount}</strong>
            </button>
            <button
              type="button"
              className={`cc-so-stat-chip${severityFilter === 'low' ? ' active' : ''}`}
              aria-pressed={severityFilter === 'low'}
              onClick={() => {
                onChangeFindingStatusFilter('open');
                setSeverityFilter((prev) => (prev === 'low' ? 'all' : 'low'));
              }}
            >
              <span className="cc-so-dot is-muted" />
              低优 <strong>{openLowCount}</strong>
            </button>
            {openPoisonedCount > 0 && (
              <button
                type="button"
                className={`cc-so-stat-chip is-warn${severityFilter === 'poisoned' ? ' active' : ''}`}
                aria-pressed={severityFilter === 'poisoned'}
                onClick={() => {
                  onChangeFindingStatusFilter('open');
                  setSeverityFilter((prev) => (prev === 'poisoned' ? 'all' : 'poisoned'));
                }}
              >
                卡住项（≥3次失败）<strong>{openPoisonedCount}</strong>
              </button>
            )}
            {(findingsSummary?.openBySurface?.ui_ux ?? 0) > 0 && (
              <Badge tone="purple">🎨 界面/交互 {findingsSummary!.openBySurface.ui_ux}</Badge>
            )}
          </div>
          <div className="cc-so-triage-guide">
            管家清池按<strong>单 Worktree 串行分轮、每批合并最多 {MAX_SANDBOX_BATCH_FINDINGS} 项</strong>执行 1 次 6 角色并在沙箱内并行修复；你也可<strong>批量忽略</strong>无需处理的条目、人工处理<strong>卡住项</strong>，或手动勾选 <strong>1–{MAX_SANDBOX_BATCH_FINDINGS} 项</strong>立即合并送入沙箱。
            {findingsSummary && findingsSummary.total > optimizationFindings.length && (
              <span style={{ color: 'var(--quiet)' }}>
                {' '}（当前已加载 {optimizationFindings.length}/{findingsSummary.total} 条，按状态与高优排序）
              </span>
            )}
          </div>
        </div>
      )}

      {nodeFilterKey && (
        <div className="cc-so-flex-between" style={{ padding: '5px 8px', borderRadius: 6, background: 'var(--well)' }}>
          <span style={{ fontSize: 11.5, color: 'var(--ink)' }}>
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

      {/* Multi-Facet Filter Bar + Search */}
      {optimizationFindings.length > 0 && (
        <div className="cc-so-stack" style={{ gap: 6 }}>
          <div className="cc-so-flex-wrap">
            {(
              [
                { key: 'open', label: `待修复 (${findingsSummary?.open ?? 0})` },
                { key: 'in_progress', label: `修复中 (${findingsSummary?.inProgress ?? 0})` },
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
                { key: 'ui_ux', label: '🎨 界面/交互' },
                { key: 'cloud', label: '☁️ Cloud' },
                { key: 'host', label: '⚙️ Go Host' },
                { key: 'boundary', label: '🛡️ 六维边界' },
                { key: 'tests', label: '🧪 测试缺口' },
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

          <div className="cc-so-tree-toolbar">
            <input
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
            <div className="cc-so-flex-wrap">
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
              {(severityFilter !== 'all' || searchQuery || nodeFilterKey || findingSurfaceFilter !== 'all') && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSeverityFilter('all');
                    setSearchQuery('');
                    setNodeFilterKey(null);
                    onChangeFindingSurfaceFilter('all');
                  }}
                >
                  重置筛选
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Quick-Select & Sticky Batch Action Bar */}
      {selectableFiltered.length > 0 && (
        <div
          className={`cc-so-batch-bar${selectedIds.size > 0 ? ' is-active' : ''}`}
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
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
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
        <div style={{ fontSize: 11.5, color: 'var(--dim)', padding: '4px 2px', lineHeight: 1.5 }}>
          {optimizationFindings.length === 0
            ? '问题池暂无沉淀条目。可通过顶部「一键启动巡检 ▾ → 全仓深度扫描入池」一次性扫描出带源码实证的待修问题，随后分批进隔离沙箱闭环修复。'
            : '当前筛选条件下暂无匹配问题条目。'}
        </div>
      ) : (
        <div className="cc-so-stack" style={{ gap: 6 }}>
          {visibleFindings.map((finding) => {
            const surfaceMeta = formatFindingSurfaceMeta(finding.surface);
            const sevMeta = formatFindingSeverityMeta(finding.severity);
            const isFindingBusy = busyScopes.findingOp === finding.id;
            const selectable = finding.status === 'open' || finding.status === 'dismissed';
            const checked = selectedIds.has(finding.id);
            return (
              <div
                key={finding.id}
                data-testid={`opt-finding-${finding.id}`}
                className={`cc-so-well cc-so-triage-card${checked ? ' is-selected' : ''}`}
              >
                {/* Row 1: Checkbox + Problem Title (Primary) + Quick Actions */}
                <div className="cc-so-triage-card-head">
                  <div className="cc-so-triage-title-wrap">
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
                  </div>
                  <div className="cc-so-flex-wrap" style={{ flexShrink: 0 }}>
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
                          立即沙箱修复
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

                {/* Row 2: Clear Problem Explanation & Failure Reason */}
                {finding.description && finding.description !== finding.title && (
                  <div className="cc-so-triage-desc cc-so-wrap">
                    {finding.description}
                  </div>
                )}
                {finding.lastError && finding.status === 'open' && (
                  <div className="cc-so-triage-error cc-so-wrap">
                    上次未合入原因：{finding.lastError}
                  </div>
                )}

                {/* Row 3: Affected Files & Evidence */}
                {finding.filePaths.length > 0 && (
                  <div className="cc-so-flex-wrap">
                    {finding.filePaths.slice(0, 6).map((fp) => (
                      <code key={fp} className="mono cc-so-code-chip-panel">
                        {fp}
                      </code>
                    ))}
                  </div>
                )}
                {finding.evidence && (
                  <div style={{ fontSize: 11, color: 'var(--dim)', lineHeight: 1.45 }} className="cc-so-wrap">
                    源码实证：{finding.evidence}
                  </div>
                )}

                {/* Row 4: Quiet Secondary Meta Strip (never competes with title) */}
                <div className="cc-so-meta-strip">
                  <Badge tone={sevMeta.tone}>{sevMeta.label}</Badge>
                  <Badge tone={surfaceMeta.tone}>{surfaceMeta.label}</Badge>
                  <Badge tone={finding.disposalTrack === 'ui_review_card' ? 'purple' : 'green'}>
                    {finding.disposalTrack === 'ui_review_card' ? '预览确认合入' : '全绿自动合入'}
                  </Badge>
                  {finding.status === 'in_progress' && <Badge tone="amber">沙箱修复中</Badge>}
                  {finding.status === 'resolved' && (
                    <Badge tone="green">
                      已解决{finding.resolvedCommitSha ? ` #${finding.resolvedCommitSha.slice(0, 8)}` : ''}
                    </Badge>
                  )}
                  {finding.status === 'dismissed' && <Badge tone="default">已忽略</Badge>}
                  {finding.attemptCount >= 3 && finding.status === 'open' && (
                    <Badge tone="red">多次门禁未过 · 建议人工审查</Badge>
                  )}
                </div>
              </div>
            );
          })}
          {filteredFindings.length > 12 && (
            <div className="cc-so-flex-between" style={{ paddingTop: 2 }}>
              <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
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
    <div className="cc-so-stack">
      {/* Backlog-first when items exist so user lands immediately on actionable triage; Feature Tree stays openly accessible right below */}
      {optimizationFindings.length > 0 ? (
        <>
          {backlogBlock}
          {featureTreeBlock}
        </>
      ) : (
        <>
          {featureTreeBlock}
          {backlogBlock}
        </>
      )}

      {/* Collapsible 6-Dimension Wheel */}
      {auditDimensions.length > 0 && (
        <details
          className="cc-so-panel"
          open={!(selfOptStatus?.featureTree?.domains?.length)}
        >
          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>
            全局 {auditDimensions.length} 维轮巡定向入口
            {nextDim ? `（下一轮重点：维度 ${nextDim.index + 1}/${auditDimensions.length} · ${nextDim.title}）` : ''}
          </summary>
          <div className="cc-so-grid-dims" style={{ marginTop: 8 }}>
            {auditDimensions.map((dim) => (
              <div
                key={dim.slug}
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: dim.isNext
                    ? 'color-mix(in srgb, var(--accent) 8%, var(--raised))'
                    : 'var(--well)',
                  border: dim.isNext ? '1px solid var(--accent)' : '1px solid var(--hair)',
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr)',
                  gap: 4,
                  minWidth: 0,
                }}
              >
                <div className="cc-so-flex-between">
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>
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
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>{dim.title}</strong>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
